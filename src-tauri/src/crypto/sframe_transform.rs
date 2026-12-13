//! IETF SFrame (RFC 9605) End-to-End Media Frame Encryption for NT98 (`nt98-console`).
//!
//! Protects Opus fullband audio (up to 510 kbps) and hardware-encoded AV1/HEVC/VP9
//! video frames end-to-end above WebRTC DTLS 1.3 so untrusted SFUs (LiveKit or
//! community blind Rust SFUs) route only authenticated ciphertext.
//!
//! ### Wire Format (RFC 9605 §4.2)
//! ```text
//!  0 1 2 3 4 5 6 7
//! +-+-+-+-+-+-+-+-+
//! |X|  K  |Y|  C  |   Configuration Byte (1 B)
//! +-+-+-+-+-+-+-+-+
//! |   KID ...     |   0 B if X=0 (KID=K in 0..=7), else (K+1) B big-endian
//! +-+-+-+-+-+-+-+-+
//! |   CTR ...     |   0 B if Y=0 (CTR=C in 0..=7), else (C+1) B big-endian
//! +-+-+-+-+-+-+-+-+
//! | Ciphertext... |   AEAD encrypted media payload + 16-byte authentication tag
//! +-+-+-+-+-+-+-+-+
//! ```

use std::collections::HashMap;
use std::time::{Duration, Instant};

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes128Gcm, Nonce as AesNonce,
};
use chacha20poly1305::{ChaCha20Poly1305, Nonce as ChaChaNonce};
use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroize;

use crate::error::{Nt98Error, Nt98Result};

/// Number of concurrent MLS epochs retained in the SFrame key ring (`[E, E-1, E-2]`)
/// to guarantee glitch-free audio/video transitions while an MLS `Commit` propagates.
pub const SFRAME_EPOCH_RING_SIZE: usize = 3;

/// Maximum retention duration for superseded SFrame epoch slots (`E-1` / `E-2`)
/// before forward-secrecy zeroization (`2,500 ms`).
pub const SFRAME_OLD_EPOCH_TTL_MS: u64 = 2_500;

/// Maximum encoded byte length of an RFC 9605 SFrame header (`1 + 8 + 8`).
pub const MAX_SFRAME_HEADER_LEN: usize = 17;

/// AEAD authentication tag size in bytes (`128` bits) for NT98 SFrame suites.
pub const SFRAME_TAG_LEN: usize = 16;

/// Supported AEAD cipher suites for NT98 SFrame transforms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[repr(u16)]
pub enum SFrameCipherSuite {
    /// RFC 9605 `AES_128_GCM_SHA256_128` (`0x0003`).
    Aes128GcmSha256_128 = 0x0003,
    /// ChaCha20-Poly1305 (`256`-bit key, `128`-bit tag, SHA-256 HKDF) for SIMD-lean CPUs.
    ChaCha20Poly1305Sha256 = 0x0098,
}

impl Default for SFrameCipherSuite {
    fn default() -> Self {
        Self::ChaCha20Poly1305Sha256
    }
}

/// Decoded RFC 9605 §4.2 SFrame header (`KID` + monotonic frame `CTR`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SFrameHeader {
    pub kid: u64,
    pub ctr: u64,
}

impl SFrameHeader {
    /// Packs `(sender_leaf_index, mls_epoch)` into an RFC 9605 §5.2 MLS `KID`.
    ///
    /// Lower 8 bits carry `mls_epoch & 0xFF`; bits `8..40` carry `sender_leaf_index`.
    #[inline]
    pub const fn compose_mls_kid(sender_leaf_index: u32, mls_epoch: u64) -> u64 {
        ((sender_leaf_index as u64) << 8) | (mls_epoch & 0xFF)
    }

    /// Extracts `(sender_leaf_index, epoch_low8)` from an MLS-derived `KID`.
    #[inline]
    pub const fn decompose_mls_kid(kid: u64) -> (u32, u8) {
        let sender_leaf = (kid >> 8) as u32;
        let epoch_tag = (kid & 0xFF) as u8;
        (sender_leaf, epoch_tag)
    }

    /// Encodes this header in canonical minimal-length RFC 9605 §4.2 wire format.
    pub fn encode(&self, out: &mut [u8; MAX_SFRAME_HEADER_LEN]) -> usize {
        let (x_bit, k_bits, kid_len) = if self.kid <= 7 {
            (0u8, self.kid as u8, 0usize)
        } else {
            let len = minimal_u64_be_len(self.kid);
            (0x80u8, (len - 1) as u8, len)
        };

        let (y_bit, c_bits, ctr_len) = if self.ctr <= 7 {
            (0u8, self.ctr as u8, 0usize)
        } else {
            let len = minimal_u64_be_len(self.ctr);
            (0x08u8, (len - 1) as u8, len)
        };

        out[0] = x_bit | (k_bits << 4) | y_bit | c_bits;
        let mut cursor = 1usize;

        if kid_len > 0 {
            let be = self.kid.to_be_bytes();
            out[cursor..cursor + kid_len].copy_from_slice(&be[8 - kid_len..]);
            cursor += kid_len;
        }
        if ctr_len > 0 {
            let be = self.ctr.to_be_bytes();
            out[cursor..cursor + ctr_len].copy_from_slice(&be[8 - ctr_len..]);
            cursor += ctr_len;
        }

        cursor
    }

    /// Decodes a canonical RFC 9605 §4.2 SFrame header, returning `(header, header_byte_len)`.
    pub fn decode(packet: &[u8]) -> Nt98Result<(Self, usize)> {
        if packet.is_empty() {
            return Err(Nt98Error::SFrameAuthFailed("Empty SFrame packet".into()));
        }

        let cfg = packet[0];
        let x_extended = (cfg & 0x80) != 0;
        let k_field = (cfg >> 4) & 0x07;
        let y_extended = (cfg & 0x08) != 0;
        let c_field = cfg & 0x07;

        let mut cursor = 1usize;

        let kid = if !x_extended {
            k_field as u64
        } else {
            let kid_len = (k_field as usize) + 1;
            if packet.len() < cursor + kid_len {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Truncated SFrame extended KID field".into(),
                ));
            }
            if packet[cursor] == 0 {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Non-canonical leading zero byte in SFrame KID".into(),
                ));
            }
            let val = read_be_uint(&packet[cursor..cursor + kid_len]);
            if val <= 7 {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Non-canonical extended KID encoding for value <= 7".into(),
                ));
            }
            cursor += kid_len;
            val
        };

        let ctr = if !y_extended {
            c_field as u64
        } else {
            let ctr_len = (c_field as usize) + 1;
            if packet.len() < cursor + ctr_len {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Truncated SFrame extended CTR field".into(),
                ));
            }
            if packet[cursor] == 0 {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Non-canonical leading zero byte in SFrame CTR".into(),
                ));
            }
            let val = read_be_uint(&packet[cursor..cursor + ctr_len]);
            if val <= 7 {
                return Err(Nt98Error::SFrameAuthFailed(
                    "Non-canonical extended CTR encoding for value <= 7".into(),
                ));
            }
            cursor += ctr_len;
            val
        };

        Ok((Self { kid, ctr }, cursor))
    }
}

/// Per-sender HKDF-derived SFrame subkeys + 64-frame sliding anti-replay window.
struct SenderKeyState {
    aead_key: [u8; 32],
    base_salt: [u8; 12],
    outbound_ctr: u64,
    highest_recv_ctr: Option<u64>,
    replay_window_bits: u64,
}

impl Drop for SenderKeyState {
    fn drop(&mut self) {
        self.aead_key.zeroize();
        self.base_salt.zeroize();
    }
}

impl SenderKeyState {
    fn derive(
        suite: SFrameCipherSuite,
        sframe_base_secret: &[u8; 32],
        kid: u64,
    ) -> Nt98Result<Self> {
        let mut salt_input = [0u8; 20];
        salt_input[..10].copy_from_slice(b"SFrame 1.0");
        salt_input[10..12].copy_from_slice(&(suite as u16).to_be_bytes());
        salt_input[12..20].copy_from_slice(&kid.to_be_bytes());

        let (_, hk) = Hkdf::<Sha256>::extract(Some(&salt_input), sframe_base_secret);

        let mut aead_key = [0u8; 32];
        hk.expand(b"SFrame 1.0 Secret key", &mut aead_key)
            .map_err(|e| Nt98Error::Crypto(format!("SFrame HKDF key expand failed: {e}")))?;

        let mut base_salt = [0u8; 12];
        hk.expand(b"SFrame 1.0 Secret salt", &mut base_salt)
            .map_err(|e| Nt98Error::Crypto(format!("SFrame HKDF salt expand failed: {e}")))?;

        Ok(Self {
            aead_key,
            base_salt,
            outbound_ctr: 0,
            highest_recv_ctr: None,
            replay_window_bits: 0,
        })
    }

    /// RFC 9605 §4.3 nonce construction: `base_salt XOR big_endian_96(ctr)`.
    #[inline]
    fn compute_nonce(&self, ctr: u64) -> [u8; 12] {
        let mut nonce = self.base_salt;
        let ctr_be = ctr.to_be_bytes();
        for i in 0..8 {
            nonce[4 + i] ^= ctr_be[i];
        }
        nonce
    }

    /// Checks whether `ctr` is fresh inside the 64-packet sliding window before decryption.
    fn check_replay(&self, ctr: u64) -> Nt98Result<()> {
        if let Some(highest) = self.highest_recv_ctr {
            if ctr <= highest {
                let delta = highest - ctr;
                if delta >= 64 {
                    return Err(Nt98Error::SFrameAuthFailed(format!(
                        "SFrame packet ctr {ctr} outside 64-frame replay window (max {highest})"
                    )));
                }
                if (self.replay_window_bits & (1u64 << delta)) != 0 {
                    return Err(Nt98Error::SFrameAuthFailed(format!(
                        "Duplicate replayed SFrame packet ctr {ctr} rejected"
                    )));
                }
            }
        }
        Ok(())
    }

    /// Commits `ctr` into the 64-packet sliding window ONLY after AEAD authentication succeeds.
    fn record_authenticated_ctr(&mut self, ctr: u64) {
        match self.highest_recv_ctr {
            None => {
                self.highest_recv_ctr = Some(ctr);
                self.replay_window_bits = 1;
            }
            Some(highest) if ctr > highest => {
                let shift = ctr - highest;
                if shift >= 64 {
                    self.replay_window_bits = 1;
                } else {
                    self.replay_window_bits = (self.replay_window_bits << shift) | 1;
                }
                self.highest_recv_ctr = Some(ctr);
            }
            Some(highest) => {
                let delta = highest - ctr;
                if delta < 64 {
                    self.replay_window_bits |= 1u64 << delta;
                }
            }
        }
    }
}

/// Single MLS epoch slot inside the 3-epoch `[E, E-1, E-2]` SFrame ring buffer.
struct EpochKeySlot {
    mls_epoch: u64,
    sframe_base_secret: [u8; 32],
    senders: HashMap<u32, SenderKeyState>,
    installed_at: Instant,
    superseded_at: Option<Instant>,
}

impl EpochKeySlot {
    fn is_expired(&self, now: Instant, ttl: Duration) -> bool {
        self.superseded_at
            .map(|ts| now.saturating_duration_since(ts) > ttl)
            .unwrap_or(false)
    }
}

impl Drop for EpochKeySlot {
    fn drop(&mut self) {
        self.sframe_base_secret.zeroize();
    }
}

/// Stateful RFC 9605 SFrame media encryptor/decryptor with a 3-epoch key ring.
pub struct SFrameContext {
    cipher_suite: SFrameCipherSuite,
    local_leaf_index: u32,
    /// Ordered `[newest (E), prev (E-1), oldest (E-2)]`.
    epoch_ring: [Option<EpochKeySlot>; SFRAME_EPOCH_RING_SIZE],
    encrypted_frames: u64,
    decrypted_frames: u64,
}

impl SFrameContext {
    /// Creates a new [`SFrameContext`] bound to `local_leaf_index`.
    pub fn new(local_leaf_index: u32, cipher_suite: SFrameCipherSuite) -> Self {
        Self {
            cipher_suite,
            local_leaf_index,
            epoch_ring: [None, None, None],
            encrypted_frames: 0,
            decrypted_frames: 0,
        }
    }

    #[inline]
    pub fn encrypted_frames(&self) -> u64 {
        self.encrypted_frames
    }

    #[inline]
    pub fn decrypted_frames(&self) -> u64 {
        self.decrypted_frames
    }

    #[inline]
    pub fn active_epoch(&self) -> Option<u64> {
        self.epoch_ring[0].as_ref().map(|slot| slot.mls_epoch)
    }

    /// Returns the currently active `[E, E-1, E-2]` MLS epochs in the SFrame key ring.
    pub fn active_ring_epochs(&self) -> Vec<u64> {
        self.epoch_ring
            .iter()
            .flatten()
            .map(|slot| slot.mls_epoch)
            .collect()
    }

    /// Evicts any superseded (`E-1` / `E-2`) SFrame epoch slots whose `2,500 ms` TTL elapsed.
    pub fn evict_expired_slots(&mut self) {
        self.evict_expired_slots_at(Instant::now());
    }

    fn evict_expired_slots_at(&mut self, now: Instant) {
        let ttl = Duration::from_millis(SFRAME_OLD_EPOCH_TTL_MS);
        for slot_opt in self.epoch_ring.iter_mut().skip(1) {
            if let Some(slot) = slot_opt.as_ref() {
                if slot.is_expired(now, ttl) {
                    // Dropping `EpochKeySlot` runs `Zeroize` on `sframe_base_secret` and sender keys.
                    *slot_opt = None;
                }
            }
        }
    }

    /// Installs an `MLS-Exporter("nt98-sframe-v1", group_context_hash, 32)` base secret
    /// into `[E, E-1, E-2]`, evicting and zeroizing `E-3` (and expired slots) for Forward Secrecy.
    pub fn install_epoch_secret(&mut self, mls_epoch: u64, sframe_base_secret: [u8; 32]) {
        self.install_epoch_secret_at(mls_epoch, sframe_base_secret, Instant::now());
    }

    fn install_epoch_secret_at(
        &mut self,
        mls_epoch: u64,
        sframe_base_secret: [u8; 32],
        now: Instant,
    ) {
        self.evict_expired_slots_at(now);

        if let Some(existing) = self
            .epoch_ring
            .iter_mut()
            .flatten()
            .find(|s| s.mls_epoch == mls_epoch)
        {
            existing.sframe_base_secret.zeroize();
            existing.sframe_base_secret = sframe_base_secret;
            existing.senders.clear();
            existing.installed_at = now;
            return;
        }

        // Shift `[E, E-1, E-2]` -> `[new_E, E, E-1]`; dropped `E-2` zeroizes automatically.
        let prev_1 = self.epoch_ring[1].take();
        let mut prev_0 = self.epoch_ring[0].take();
        if let Some(ref mut slot) = prev_0 {
            if slot.superseded_at.is_none() {
                slot.superseded_at = Some(now);
            }
        }
        self.epoch_ring[2] = prev_1;
        self.epoch_ring[1] = prev_0;
        self.epoch_ring[0] = Some(EpochKeySlot {
            mls_epoch,
            sframe_base_secret,
            senders: HashMap::new(),
            installed_at: now,
            superseded_at: None,
        });
    }

    /// Encrypts an outbound Opus or AV1/HEVC/VP9 media frame under the latest installed epoch `E`.
    pub fn encrypt_frame(
        &mut self,
        metadata_aad: &[u8],
        media_payload: &[u8],
    ) -> Nt98Result<Vec<u8>> {
        let suite = self.cipher_suite;
        let local_leaf = self.local_leaf_index;

        let slot = self.epoch_ring[0].as_mut().ok_or_else(|| {
            Nt98Error::SFrameAuthFailed("No MLS epoch secret installed in SFrameContext".into())
        })?;
        let epoch = slot.mls_epoch;
        let kid = SFrameHeader::compose_mls_kid(local_leaf, epoch);

        if !slot.senders.contains_key(&local_leaf) {
            let state = SenderKeyState::derive(suite, &slot.sframe_base_secret, kid)?;
            slot.senders.insert(local_leaf, state);
        }
        let sender_state = slot.senders.get_mut(&local_leaf).ok_or_else(|| {
            Nt98Error::Crypto("Failed to access local SFrame sender state".into())
        })?;

        let ctr = sender_state.outbound_ctr;
        sender_state.outbound_ctr = sender_state.outbound_ctr.checked_add(1).ok_or_else(|| {
            Nt98Error::Crypto("SFrame counter exhausted; MLS epoch rotation required".into())
        })?;

        let header = SFrameHeader { kid, ctr };
        let mut hdr_buf = [0u8; MAX_SFRAME_HEADER_LEN];
        let hdr_len = header.encode(&mut hdr_buf);
        let hdr_slice = &hdr_buf[..hdr_len];

        let mut aad = Vec::with_capacity(metadata_aad.len() + hdr_len);
        aad.extend_from_slice(metadata_aad);
        aad.extend_from_slice(hdr_slice);

        let nonce = sender_state.compute_nonce(ctr);
        let ciphertext = seal_sframe_aead(suite, &sender_state.aead_key, &nonce, &aad, media_payload)?;

        let mut frame = Vec::with_capacity(hdr_len + ciphertext.len());
        frame.extend_from_slice(hdr_slice);
        frame.extend_from_slice(&ciphertext);

        self.encrypted_frames = self.encrypted_frames.saturating_add(1);
        Ok(frame)
    }

    /// Authenticates and decrypts an inbound SFrame media packet across the `[E, E-1, E-2]`
    /// ring buffer, returning `(sender_leaf_index, mls_epoch, plaintext_media)`.
    pub fn decrypt_frame(
        &mut self,
        metadata_aad: &[u8],
        sframe_packet: &[u8],
    ) -> Nt98Result<(u32, u64, Vec<u8>)> {
        self.decrypt_frame_at(metadata_aad, sframe_packet, Instant::now())
    }

    fn decrypt_frame_at(
        &mut self,
        metadata_aad: &[u8],
        sframe_packet: &[u8],
        now: Instant,
    ) -> Nt98Result<(u32, u64, Vec<u8>)> {
        self.evict_expired_slots_at(now);

        let (header, hdr_len) = SFrameHeader::decode(sframe_packet)?;
        if sframe_packet.len() < hdr_len + SFRAME_TAG_LEN {
            return Err(Nt98Error::SFrameAuthFailed(
                "SFrame ciphertext shorter than 128-bit authentication tag".into(),
            ));
        }

        let (sender_leaf, epoch_tag) = SFrameHeader::decompose_mls_kid(header.kid);
        let suite = self.cipher_suite;

        let slot = self
            .epoch_ring
            .iter_mut()
            .flatten()
            .find(|s| (s.mls_epoch & 0xFF) as u8 == epoch_tag)
            .ok_or_else(|| {
                Nt98Error::SFrameAuthFailed(format!(
                    "SFrame epoch tag 0x{epoch_tag:02x} evicted or unknown outside [E, E-1, E-2] ring"
                ))
            })?;

        let resolved_epoch = slot.mls_epoch;
        if !slot.senders.contains_key(&sender_leaf) {
            let state = SenderKeyState::derive(suite, &slot.sframe_base_secret, header.kid)?;
            slot.senders.insert(sender_leaf, state);
        }
        let sender_state = slot.senders.get_mut(&sender_leaf).ok_or_else(|| {
            Nt98Error::Crypto("Failed to resolve SFrame sender key state".into())
        })?;

        sender_state.check_replay(header.ctr)?;

        let hdr_slice = &sframe_packet[..hdr_len];
        let ciphertext = &sframe_packet[hdr_len..];

        let mut aad = Vec::with_capacity(metadata_aad.len() + hdr_len);
        aad.extend_from_slice(metadata_aad);
        aad.extend_from_slice(hdr_slice);

        let nonce = sender_state.compute_nonce(header.ctr);
        let plaintext = open_sframe_aead(suite, &sender_state.aead_key, &nonce, &aad, ciphertext)?;

        sender_state.record_authenticated_ctr(header.ctr);
        self.decrypted_frames = self.decrypted_frames.saturating_add(1);

        Ok((sender_leaf, resolved_epoch, plaintext))
    }
}

fn seal_sframe_aead(
    suite: SFrameCipherSuite,
    key_32: &[u8; 32],
    nonce_12: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Nt98Result<Vec<u8>> {
    match suite {
        SFrameCipherSuite::ChaCha20Poly1305Sha256 => {
            let cipher = ChaCha20Poly1305::new_from_slice(key_32)
                .map_err(|e| Nt98Error::Crypto(format!("SFrame ChaCha20 key error: {e}")))?;
            cipher
                .encrypt(
                    ChaChaNonce::from_slice(nonce_12),
                    Payload {
                        msg: plaintext,
                        aad,
                    },
                )
                .map_err(|_| Nt98Error::SFrameAuthFailed("SFrame AEAD seal failed".into()))
        }
        SFrameCipherSuite::Aes128GcmSha256_128 => {
            let cipher = Aes128Gcm::new_from_slice(&key_32[..16])
                .map_err(|e| Nt98Error::Crypto(format!("SFrame AES-128-GCM key error: {e}")))?;
            cipher
                .encrypt(
                    AesNonce::from_slice(nonce_12),
                    Payload {
                        msg: plaintext,
                        aad,
                    },
                )
                .map_err(|_| Nt98Error::SFrameAuthFailed("SFrame AES-GCM seal failed".into()))
        }
    }
}

fn open_sframe_aead(
    suite: SFrameCipherSuite,
    key_32: &[u8; 32],
    nonce_12: &[u8; 12],
    aad: &[u8],
    ciphertext: &[u8],
) -> Nt98Result<Vec<u8>> {
    match suite {
        SFrameCipherSuite::ChaCha20Poly1305Sha256 => {
            let cipher = ChaCha20Poly1305::new_from_slice(key_32)
                .map_err(|e| Nt98Error::Crypto(format!("SFrame ChaCha20 key error: {e}")))?;
            cipher
                .decrypt(
                    ChaChaNonce::from_slice(nonce_12),
                    Payload {
                        msg: ciphertext,
                        aad,
                    },
                )
                .map_err(|_| {
                    Nt98Error::SFrameAuthFailed(
                        "SFrame Poly1305 authentication tag mismatch".into(),
                    )
                })
        }
        SFrameCipherSuite::Aes128GcmSha256_128 => {
            let cipher = Aes128Gcm::new_from_slice(&key_32[..16])
                .map_err(|e| Nt98Error::Crypto(format!("SFrame AES-128-GCM key error: {e}")))?;
            cipher
                .decrypt(
                    AesNonce::from_slice(nonce_12),
                    Payload {
                        msg: ciphertext,
                        aad,
                    },
                )
                .map_err(|_| {
                    Nt98Error::SFrameAuthFailed("SFrame AES-GCM GHASH tag mismatch".into())
                })
        }
    }
}

#[inline]
const fn minimal_u64_be_len(val: u64) -> usize {
    if val == 0 {
        1
    } else {
        ((64 - val.leading_zeros() + 7) / 8) as usize
    }
}

#[inline]
fn read_be_uint(bytes: &[u8]) -> u64 {
    let mut acc = 0u64;
    for &b in bytes {
        acc = (acc << 8) | (b as u64);
    }
    acc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rfc9605_compact_and_extended_headers() {
        let mut buf = [0u8; MAX_SFRAME_HEADER_LEN];

        // KID <= 7 and CTR <= 7 -> single-byte SFrame header!
        let h_compact = SFrameHeader { kid: 3, ctr: 7 };
        let len = h_compact.encode(&mut buf);
        assert_eq!(len, 1);
        let (decoded, used) = SFrameHeader::decode(&buf[..len]).unwrap();
        assert_eq!(used, 1);
        assert_eq!(decoded, h_compact);

        // Multi-byte boundary values up to u64::MAX.
        for &(kid, ctr) in &[
            (0, 8),
            (8, 0),
            (255, 256),
            (65_535, 1_000_000),
            (u64::MAX, u64::MAX - 1),
        ] {
            let hdr = SFrameHeader { kid, ctr };
            let n = hdr.encode(&mut buf);
            let (dec, dec_n) = SFrameHeader::decode(&buf[..n]).unwrap();
            assert_eq!(n, dec_n);
            assert_eq!(dec, hdr);
        }
    }

    #[test]
    fn test_sframe_three_epoch_ring_and_tamper_rejection() {
        let mut alice = SFrameContext::new(0, SFrameCipherSuite::ChaCha20Poly1305Sha256);
        let mut bob = SFrameContext::new(1, SFrameCipherSuite::ChaCha20Poly1305Sha256);

        let sec_e1 = [0x11u8; 32];
        let sec_e2 = [0x22u8; 32];
        let sec_e3 = [0x33u8; 32];
        let sec_e4 = [0x44u8; 32];

        alice.install_epoch_secret(1, sec_e1);
        let pkt_e1 = alice.encrypt_frame(b"opus-510k", b"frame-epoch-1").unwrap();

        // Bob rotates all the way to epoch 3 (`[3, 2, 1]` in ring): epoch 1 still decrypts glitch-free!
        bob.install_epoch_secret(1, sec_e1);
        bob.install_epoch_secret(2, sec_e2);
        bob.install_epoch_secret(3, sec_e3);

        let (leaf, ep, plain) = bob.decrypt_frame(b"opus-510k", &pkt_e1).unwrap();
        assert_eq!(leaf, 0);
        assert_eq!(ep, 1);
        assert_eq!(plain, b"frame-epoch-1");

        // Exact replay of pkt_e1 MUST be rejected by the 64-frame sliding window.
        assert!(matches!(
            bob.decrypt_frame(b"opus-510k", &pkt_e1),
            Err(Nt98Error::SFrameAuthFailed(_))
        ));

        // Tampering with ciphertext or header AAD MUST fail Poly1305 verification.
        let mut pkt_e3 = {
            alice.install_epoch_secret(3, sec_e3);
            alice.encrypt_frame(b"av1-4k240", b"keyframe-nalu").unwrap()
        };
        let last = pkt_e3.len() - 1;
        pkt_e3[last] ^= 0x01;
        assert!(matches!(
            bob.decrypt_frame(b"av1-4k240", &pkt_e3),
            Err(Nt98Error::SFrameAuthFailed(_))
        ));

        // Installing epoch 4 evicts epoch 1 (`[4, 3, 2]` remains).
        let pkt_e1_fresh = {
            let mut late_sender = SFrameContext::new(2, SFrameCipherSuite::ChaCha20Poly1305Sha256);
            late_sender.install_epoch_secret(1, sec_e1);
            late_sender.encrypt_frame(b"opus-510k", b"too-late").unwrap()
        };
        bob.install_epoch_secret(4, sec_e4);
        assert!(matches!(
            bob.decrypt_frame(b"opus-510k", &pkt_e1_fresh),
            Err(Nt98Error::SFrameAuthFailed(_))
        ));
    }
}

/// Live epoch-rotation soak + statistical SFU-blindness tests (RFC 9605 over an untrusted SFU).
#[cfg(test)]
mod soak_and_blindness_tests {
    use super::*;
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;

    /// Deterministic splitmix64 PRNG (tests must be reproducible).
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
        fn range(&mut self, lo: u64, hi_inclusive: u64) -> u64 {
            lo + self.next() % (hi_inclusive - lo + 1)
        }
    }

    fn epoch_secret(epoch: u64) -> [u8; 32] {
        // Stand-in for `MLS-Exporter("nt98-sframe-v1", group_context_hash, 32)`.
        let hk = Hkdf::<Sha256>::new(Some(b"nt98-soak"), &epoch.to_be_bytes());
        let mut out = [0u8; 32];
        hk.expand(b"nt98-sframe-v1", &mut out).unwrap();
        out
    }

    // ---------------------------------------------------------------- statistics
    fn shannon_entropy_bits_per_byte(data: &[u8]) -> f64 {
        let mut hist = [0u64; 256];
        for &b in data {
            hist[b as usize] += 1;
        }
        let n = data.len() as f64;
        hist.iter()
            .filter(|&&c| c > 0)
            .map(|&c| {
                let p = c as f64 / n;
                -p * p.log2()
            })
            .sum()
    }

    fn chi_square_uniform_bytes(data: &[u8]) -> f64 {
        let mut hist = [0u64; 256];
        for &b in data {
            hist[b as usize] += 1;
        }
        let expected = data.len() as f64 / 256.0;
        hist.iter()
            .map(|&c| {
                let d = c as f64 - expected;
                d * d / expected
            })
            .sum()
    }

    /// Lag-1 serial byte correlation coefficient (0 for i.i.d. uniform bytes).
    fn serial_correlation(data: &[u8]) -> f64 {
        let n = data.len();
        let (mut sum, mut sum_sq, mut sum_prod) = (0f64, 0f64, 0f64);
        for i in 0..n {
            let a = data[i] as f64;
            let b = data[(i + 1) % n] as f64;
            sum += a;
            sum_sq += a * a;
            sum_prod += a * b;
        }
        let nf = n as f64;
        let denom = nf * sum_sq - sum * sum;
        if denom == 0.0 {
            1.0
        } else {
            (nf * sum_prod - sum * sum) / denom
        }
    }

    fn monobit_ones_ratio(data: &[u8]) -> f64 {
        let ones: u64 = data.iter().map(|b| b.count_ones() as u64).sum();
        ones as f64 / (data.len() as f64 * 8.0)
    }

    /// Structured media-like plaintexts an SFU would trivially fingerprint if SFrame leaked.
    fn structured_plaintext(kind: usize, i: usize, len: usize) -> Vec<u8> {
        let mut v = vec![0u8; len];
        match kind {
            // All-zero keyframe slab (worst-case low entropy).
            0 => {}
            // Opus fullband stereo CELT 20ms (TOC 0xFC) + slowly varying bytes.
            1 => {
                v[0] = 0xFC;
                for (j, b) in v.iter_mut().enumerate().skip(1) {
                    *b = ((j / 16) & 0x0F) as u8;
                }
            }
            // VP9 uncompressed header prefix + repeated NAL-ish start codes.
            2 => {
                v[..4].copy_from_slice(&[0x82, 0x49, 0x83, 0x42]);
                for (j, b) in v.iter_mut().enumerate().skip(4) {
                    *b = if j % 64 < 4 { [0, 0, 0, 1][j % 4] } else { b'A' + (i % 3) as u8 };
                }
            }
            // ASCII repeating text.
            _ => {
                let pat = b"NT98 SFU MUST NOT SEE THIS ";
                for (j, b) in v.iter_mut().enumerate() {
                    *b = pat[(j + i) % pat.len()];
                }
            }
        }
        v
    }

    fn assert_ciphertext_blind(label: &str, ct: &[u8]) {
        let h = shannon_entropy_bits_per_byte(ct);
        let chi = chi_square_uniform_bytes(ct);
        let corr = serial_correlation(ct).abs();
        let ones = monobit_ones_ratio(ct);
        // df = 255: chi^2 in [p=0.0005 .. p=0.9995] ~ [170, 345] for truly uniform bytes.
        assert!(h > 7.999, "{label}: Shannon entropy {h:.5} bits/byte too low");
        assert!((170.0..=345.0).contains(&chi), "{label}: chi-square {chi:.1} outside uniform band");
        assert!(corr < 0.01, "{label}: serial correlation {corr:.5}");
        assert!((ones - 0.5).abs() < 0.002, "{label}: monobit ratio {ones:.5}");
    }

    #[test]
    fn test_statistical_control_detects_plaintext_structure() {
        // Power check: the statistics MUST flag unencrypted structured media.
        let mut plain = Vec::new();
        for i in 0..64 {
            plain.extend_from_slice(&structured_plaintext(i % 4, i, 4096));
        }
        assert!(shannon_entropy_bits_per_byte(&plain) < 5.0);
        assert!(chi_square_uniform_bytes(&plain) > 10_000.0);
    }

    #[test]
    fn test_forwarded_sframe_payloads_leak_zero_media_structure_to_sfu() {
        for suite in [SFrameCipherSuite::ChaCha20Poly1305Sha256, SFrameCipherSuite::Aes128GcmSha256_128] {
            let mut sender = SFrameContext::new(7, suite);
            sender.install_epoch_secret(42, epoch_secret(42));

            // 1.25 MiB of ciphertext+tag across 4 structured plaintext families.
            let mut ct_all = Vec::with_capacity(1 << 21);
            let mut per_kind: Vec<Vec<u8>> = vec![Vec::new(); 4];
            let mut sizes = std::collections::BTreeSet::new();
            let mut i = 0usize;
            while ct_all.len() < 1_310_720 {
                let kind = i % 4;
                let pt = structured_plaintext(kind, i, 4096);
                let pkt = sender.encrypt_frame(b"sfu-visible-metadata", &pt).unwrap();
                let (_hdr, hl) = SFrameHeader::decode(&pkt).unwrap();
                // The SFU sees header + (ciphertext||tag); header carries only KID/CTR.
                let body = &pkt[hl..];
                assert_eq!(body.len(), pt.len() + SFRAME_TAG_LEN);
                per_kind[kind].extend_from_slice(body);
                ct_all.extend_from_slice(body);
                sizes.insert(pkt.len());
                i += 1;
            }
            assert_ciphertext_blind(&format!("{suite:?}/all"), &ct_all);
            for (k, buf) in per_kind.iter().enumerate() {
                if buf.len() >= 262_144 {
                    assert_ciphertext_blind(&format!("{suite:?}/kind{k}"), buf);
                }
            }
            // Same plaintext twice -> unrelated ciphertexts (nonce uniqueness): Hamming ~ 50%.
            let pt = structured_plaintext(0, 0, 4096);
            let a = sender.encrypt_frame(b"m", &pt).unwrap();
            let b = sender.encrypt_frame(b"m", &pt).unwrap();
            let (_, ha) = SFrameHeader::decode(&a).unwrap();
            let (_, hb) = SFrameHeader::decode(&b).unwrap();
            let (ba, bb) = (&a[ha..], &b[hb..]);
            let diff: u32 = ba.iter().zip(bb).map(|(x, y)| (x ^ y).count_ones()).sum();
            let ratio = diff as f64 / (ba.len() as f64 * 8.0);
            assert!((ratio - 0.5).abs() < 0.02, "identical plaintexts correlated: {ratio:.4}");
            // Only inherent leak is frame length + KID/CTR header (documented); body length is exact.
            assert!(sizes.iter().all(|&s| (4096 + 16 + 1..=4096 + 16 + MAX_SFRAME_HEADER_LEN).contains(&s)));
        }
    }

    #[test]
    fn test_sfu_cannot_forge_or_decrypt_with_wrong_epoch_secret() {
        let mut alice = SFrameContext::new(1, SFrameCipherSuite::default());
        alice.install_epoch_secret(5, epoch_secret(5));
        let pkt = alice.encrypt_frame(b"m", b"secret-opus").unwrap();
        // An SFU (or evicted-epoch attacker) holding a different secret for the same epoch tag.
        let mut sfu = SFrameContext::new(99, SFrameCipherSuite::default());
        sfu.install_epoch_secret(5, [0xAB; 32]);
        assert!(matches!(sfu.decrypt_frame(b"m", &pkt), Err(Nt98Error::SFrameAuthFailed(_))));
    }

    // -------------------------------------------------------------------- soak
    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    struct Delivery {
        arrival_us: u64,
        seq: u64,
    }

    struct Pending {
        sender: usize,
        video: bool,
        packet: Vec<u8>,
    }

    #[derive(Default, Debug)]
    struct SoakStats {
        sent_video: u64,
        sent_audio: u64,
        delivered: u64,
        drops: u64,
        max_ring_depth_used: usize,
        epochs_seen_by_receivers: u64,
    }

    /// Simulates `epochs` MLS commits at 5 s cadence while 3 senders stream
    /// 240 fps video + 510 kbps / 5 ms stereo Opus (200 fps) through a jittering SFU to 2 receivers.
    ///
    /// Protocol under test (matches `docs/02`): every member installs `E+1` as soon as the
    /// commit is processed (receivers within `0..=200 ms`), senders switch their *sending* epoch
    /// after a `250 ms` grace so no receiver ever sees an unknown epoch, and in-flight `E` frames
    /// remain decryptable from the `[E, E-1, E-2]` ring.
    fn run_soak(epochs: u64, video_bytes: usize, jitter_ms: (u64, u64), seed: u64, sender_grace_ms: u64) -> SoakStats {
        const SENDERS: usize = 3;
        const RECEIVERS: usize = 2;
        const COMMIT_PERIOD_US: u64 = 5_000_000;
        const VIDEO_PERIOD_US: u64 = 1_000_000 / 240; // 4166 us
        const AUDIO_PERIOD_US: u64 = 5_000; // 5 ms frames = 510 kbps stereo fullband
        let suite = SFrameCipherSuite::ChaCha20Poly1305Sha256;
        let mut rng = Rng(seed);

        let mut senders: Vec<SFrameContext> = (0..SENDERS).map(|i| SFrameContext::new(i as u32, suite)).collect();
        // receivers[r] decrypts all senders (single context keyed by KID derivation).
        let mut receivers: Vec<SFrameContext> = (0..RECEIVERS).map(|i| SFrameContext::new(100 + i as u32, suite)).collect();
        for e in [1u64] {
            for s in senders.iter_mut() {
                s.install_epoch_secret(e, epoch_secret(e));
            }
            for r in receivers.iter_mut() {
                r.install_epoch_secret(e, epoch_secret(e));
            }
        }

        let total_us = epochs * COMMIT_PERIOD_US;
        let audio_payload = 319usize; // 510_000 bps * 5 ms / 8
        let video_payload: Vec<u8> = (0..video_bytes).map(|i| (i % 251) as u8).collect();
        let audio_pt: Vec<u8> = (0..audio_payload).map(|i| (i % 13) as u8).collect();

        // Scheduled installs: (time_us, who(0..S sender, S.. receiver), epoch)
        let mut installs: Vec<(u64, usize, u64)> = Vec::new();
        for e in 1..epochs {
            let t = e * COMMIT_PERIOD_US;
            let next = e + 1;
            for r in 0..RECEIVERS {
                installs.push((t + rng.range(0, 200) * 1000, SENDERS + r, next));
            }
            for s in 0..SENDERS {
                installs.push((t + sender_grace_ms * 1000 + rng.range(0, 5) * 1000, s, next));
            }
        }
        installs.sort();
        let mut install_idx = 0usize;

        let mut stats = SoakStats::default();
        let mut heap: BinaryHeap<Reverse<Delivery>> = BinaryHeap::new();
        let mut store: std::collections::HashMap<u64, Pending> = std::collections::HashMap::new();
        let mut seq = 0u64;
        let mut next_video = [0u64; SENDERS];
        let mut next_audio = [0u64; SENDERS];
        for s in 0..SENDERS {
            next_video[s] = rng.range(0, VIDEO_PERIOD_US);
            next_audio[s] = rng.range(0, AUDIO_PERIOD_US);
        }

        let mut now = 0u64;
        let tick = 1_000u64;
        while now < total_us + 400_000 {
            // 1) installs due
            while install_idx < installs.len() && installs[install_idx].0 <= now {
                let (_, who, ep) = installs[install_idx];
                if who < SENDERS {
                    senders[who].install_epoch_secret(ep, epoch_secret(ep));
                } else {
                    receivers[who - SENDERS].install_epoch_secret(ep, epoch_secret(ep));
                    stats.epochs_seen_by_receivers += 1;
                    stats.max_ring_depth_used = stats.max_ring_depth_used.max(receivers[who - SENDERS].active_ring_epochs().len());
                }
                install_idx += 1;
            }
            // 2) emit frames due this tick (stop producing after total_us)
            if now < total_us {
                for s in 0..SENDERS {
                    while next_video[s] < now + tick {
                        let pkt = senders[s].encrypt_frame(b"vp9-svc", &video_payload).unwrap();
                        let arrive = now + rng.range(jitter_ms.0, jitter_ms.1) * 1000;
                        store.insert(seq, Pending { sender: s, video: true, packet: pkt });
                        heap.push(Reverse(Delivery { arrival_us: arrive, seq }));
                        seq += 1;
                        stats.sent_video += 1;
                        next_video[s] += VIDEO_PERIOD_US;
                    }
                    while next_audio[s] < now + tick {
                        let pkt = senders[s].encrypt_frame(b"opus-510k-5ms", &audio_pt).unwrap();
                        let arrive = now + rng.range(jitter_ms.0, jitter_ms.1) * 1000;
                        store.insert(seq, Pending { sender: s, video: false, packet: pkt });
                        heap.push(Reverse(Delivery { arrival_us: arrive, seq }));
                        seq += 1;
                        stats.sent_audio += 1;
                        next_audio[s] += AUDIO_PERIOD_US;
                    }
                }
            }
            // 3) deliver arrivals due (SFU forwards opaque bytes, possibly reordered)
            while let Some(Reverse(top)) = heap.peek() {
                if top.arrival_us > now {
                    break;
                }
                let Reverse(d) = heap.pop().unwrap();
                let p = store.remove(&d.seq).unwrap();
                let aad: &[u8] = if p.video { b"vp9-svc" } else { b"opus-510k-5ms" };
                for r in receivers.iter_mut() {
                    match r.decrypt_frame(aad, &p.packet) {
                        Ok((leaf, _ep, pt)) => {
                            assert_eq!(leaf as usize, p.sender);
                            assert_eq!(pt.len(), if p.video { video_bytes } else { audio_payload });
                            stats.delivered += 1;
                        }
                        Err(_) => stats.drops += 1,
                    }
                }
            }
            now += tick;
        }
        assert!(heap.is_empty());
        stats
    }

    #[test]
    fn test_live_three_epoch_rotation_soak_240fps_video_510kbps_audio_zero_drops() {
        // 8 commits x 5 s = 40 simulated seconds, 3 senders x (240 fps video + 200 fps Opus 510 kbps).
        let st = run_soak(8, 1024, (5, 80), 0x98_98_98, 250);
        let expected_frames = st.sent_video + st.sent_audio;
        assert!(st.sent_video >= 3 * 240 * 39, "video frames emitted: {}", st.sent_video);
        assert!(st.sent_audio >= 3 * 200 * 39, "audio frames emitted: {}", st.sent_audio);
        assert_eq!(st.drops, 0, "dropped frames during epoch rotation: {st:?}");
        assert_eq!(st.delivered, expected_frames * 2, "every frame decrypts at both receivers");
        assert_eq!(st.max_ring_depth_used, SFRAME_EPOCH_RING_SIZE);
        assert_eq!(st.epochs_seen_by_receivers, 7 * 2);
    }

    #[test]
    fn test_soak_detects_drops_when_sender_switches_before_receivers() {
        // Negative control: with ZERO sender grace, frames sent at E+1 reach receivers still
        // on E (installs up to 200 ms late) and must be reported as drops (harness has power).
        let st = run_soak(3, 512, (5, 80), 7, 0);
        assert!(st.drops > 0, "negative control should observe drops: {st:?}");
    }

    #[test]
    fn test_epoch_tag_wraparound_300_commits_ring_stays_glitch_free() {
        // KID carries only `epoch & 0xFF`; ring of 3 consecutive epochs must disambiguate across wrap.
        let suite = SFrameCipherSuite::Aes128GcmSha256_128;
        let mut tx = SFrameContext::new(3, suite);
        let mut rx = SFrameContext::new(4, suite);
        let mut in_flight: Vec<Vec<u8>> = Vec::new();
        for e in 1u64..=300 {
            rx.install_epoch_secret(e, epoch_secret(e));
            // sender trails by one commit (grace), so in-flight frames straddle the boundary
            tx.install_epoch_secret(e, epoch_secret(e));
            for _ in 0..8 {
                in_flight.push(tx.encrypt_frame(b"a", &[0x5Au8; 64]).unwrap());
            }
            // deliver frames from E-1 and E (reordered: newest first)
            if in_flight.len() > 8 {
                let keep = in_flight.split_off(in_flight.len() - 8);
                for pkt in in_flight.drain(..).rev().chain(keep.into_iter().rev()) {
                    rx.decrypt_frame(b"a", &pkt).expect("glitch-free across epoch tag wrap");
                }
            } else {
                for pkt in in_flight.drain(..).rev() {
                    rx.decrypt_frame(b"a", &pkt).unwrap();
                }
            }
            assert_eq!(rx.active_epoch(), Some(e));
            assert!(rx.active_ring_epochs().len() <= SFRAME_EPOCH_RING_SIZE);
        }
        assert_eq!(rx.decrypted_frames(), 300 * 8);
    }

    #[test]
    fn test_rapid_triple_commit_burst_keeps_e_minus_2_then_evicts_e_minus_3() {
        let suite = SFrameCipherSuite::ChaCha20Poly1305Sha256;
        let mut tx = SFrameContext::new(0, suite);
        let mut rx = SFrameContext::new(1, suite);
        let mut frames: Vec<(u64, Vec<u8>)> = Vec::new();
        for e in 10u64..=13 {
            tx.install_epoch_secret(e, epoch_secret(e));
            frames.push((e, tx.encrypt_frame(b"x", b"opus").unwrap()));
        }
        for e in 10u64..=12 {
            rx.install_epoch_secret(e, epoch_secret(e));
        }
        // ring [12, 11, 10]: all three decrypt, in any order
        for (_, pkt) in frames.iter().take(3).rev() {
            assert!(rx.decrypt_frame(b"x", pkt).is_ok());
        }
        rx.install_epoch_secret(13, epoch_secret(13));
        assert_eq!(rx.active_ring_epochs(), vec![13, 12, 11]);
        // Evicted E-3 (epoch 10) frame from a fresh sender replay is rejected.
        let mut late = SFrameContext::new(5, suite);
        late.install_epoch_secret(10, epoch_secret(10));
        let stale = late.encrypt_frame(b"x", b"opus").unwrap();
        assert!(rx.decrypt_frame(b"x", &stale).is_err());
        assert!(rx.decrypt_frame(b"x", &frames[3].1).is_ok());
    }

    #[test]
    fn test_superseded_epoch_slots_evict_after_2500ms_ttl() {
        let suite = SFrameCipherSuite::ChaCha20Poly1305Sha256;
        let mut tx = SFrameContext::new(0, suite);
        let mut rx = SFrameContext::new(1, suite);

        let t0 = Instant::now();
        tx.install_epoch_secret_at(1, epoch_secret(1), t0);
        let pkt_old = tx.encrypt_frame(b"x", b"old-epoch-media").unwrap();
        tx.install_epoch_secret_at(2, epoch_secret(2), t0 + Duration::from_millis(10));
        let pkt_new = tx.encrypt_frame(b"x", b"new-epoch-media").unwrap();

        rx.install_epoch_secret_at(1, epoch_secret(1), t0);
        rx.install_epoch_secret_at(2, epoch_secret(2), t0 + Duration::from_millis(10));
        // Within 2,500ms grace window, E-1 still decrypts.
        assert!(rx
            .decrypt_frame_at(b"x", &pkt_old, t0 + Duration::from_millis(2_000))
            .is_ok());
        // After 2,500ms TTL, E-1 is zeroized & evicted; E remains active.
        assert!(rx
            .decrypt_frame_at(b"x", &pkt_old, t0 + Duration::from_millis(2_520))
            .is_err());
        assert_eq!(rx.active_ring_epochs(), vec![2]);
        assert!(rx
            .decrypt_frame_at(b"x", &pkt_new, t0 + Duration::from_millis(2_520))
            .is_ok());
    }
}
