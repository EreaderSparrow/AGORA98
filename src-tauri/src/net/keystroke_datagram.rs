//! `KeystrokeDatagramV1` — Zero-HOL-Blocking Unreliable Live Keystroke Transport.
//!
//! Powers NT98's split-viewport **Live Preview Deck** (`UserA: I hat...`) over
//! unreliable, unordered WebRTC SCTP DataChannels (`str0m` with `ordered: false`,
//! `max_retransmits: Some(0)`) or QUIC Unreliable Datagrams (RFC 9221 via `quinn`).
//!
//! ### Wire Layout (`42 + utf8_len` bytes total)
//! ```text
//!  0                   1                   2                   3
//!  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! | magic (0x98)  |     flags     |       mls_epoch (hi 16)       |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |                     mls_epoch (mid 32)                        |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |       mls_epoch (lo 16)       |     sender_leaf (hi 16)       |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |     sender_leaf (lo 16)       |     monotonic_seq (hi 16)     |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |                   monotonic_seq (mid 32)                      |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |     monotonic_seq (lo 16)     |          cursor_pos           |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |           utf8_len            |  ChaCha20 Ciphertext (0..512) |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! |              Poly1305 Authentication Tag (16B)                |
//! +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
//! ```
//!
//! ### Cryptographic & Anti-Jitter Properties
//! - **Key Derivation**: `MLS-Exporter("nt98-keystroke-dg-v1", epoch_be_bytes, 32)`.
//! - **Deterministic Stateless Nonce (12B)**: `sender_leaf (4B BE) || monotonic_seq (8B BE)`.
//!   Arbitrary UDP packet loss or network reordering never desynchronizes the cipher.
//! - **Two-Phase Anti-DoS Watermark Filter**:
//!   1. *Pre-Auth Fast Filter*: If `monotonic_seq <= high_watermark`, drop in `O(1)`
//!      before touching AEAD or the SolidJS DOM (`Nt98Error::StaleDatagramDropped`).
//!   2. *Post-Auth Commit*: `high_watermark` only advances *after* Poly1305 verifies
//!      both the 26-byte AAD header and payload, preventing spoofed sequence DoS.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Key, Nonce,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{Nt98Error, Nt98Result};

/// Wire magic & protocol version byte (`0x98` = NT98 v1).
pub const KEYSTROKE_MAGIC_V1: u8 = 0x98;

/// Sender is actively composing text in the Live Preview Deck.
pub const FLAG_ACTIVE_TYPING: u8 = 0x01;

/// Keystroke delta reflects a destructive backspace / character deletion.
pub const FLAG_BACKSPACE_DELTA: u8 = 0x02;

/// Sender pressed `Enter` to commit the line; clear the Live Preview Deck slot.
pub const FLAG_COMMIT_CLEAR: u8 = 0x04;

/// Sender stopped typing past the idle TTL; expire the Live Preview Deck slot.
pub const FLAG_IDLE_EXPIRE: u8 = 0x08;

/// Fixed byte length of the cleartext AEAD-authenticated header (AAD).
pub const KEYSTROKE_HEADER_LEN: usize = 26;

/// Fixed byte length of the Poly1305 authentication tag.
pub const KEYSTROKE_POLY1305_TAG_LEN: usize = 16;

/// Minimum valid wire datagram size (`26B AAD + 0B body + 16B Poly1305 tag = 42B`).
pub const KEYSTROKE_MIN_WIRE_LEN: usize = KEYSTROKE_HEADER_LEN + KEYSTROKE_POLY1305_TAG_LEN;

/// Maximum UTF-8 live buffer length per datagram (`512` bytes fits safely inside
/// a single 1200-byte QUIC/DTLS IPv6 MTU alongside SCTP/QUIC framing headers).
pub const KEYSTROKE_MAX_UTF8_BYTES: usize = 512;

/// Canonical MLS Exporter label for deriving the per-epoch keystroke AEAD key.
pub const MLS_EXPORTER_KEYSTROKE_DG_V1: &str = "nt98-keystroke-dg-v1";

/// Transport policy matching WebRTC PR-SCTP (`str0m`) and QUIC RFC 9221 (`quinn`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnreliableDatagramChannelConfig {
    /// Strictly `false` — never stall newer keystrokes behind lost packets.
    pub ordered: bool,
    /// Strictly `0` — fire-and-forget UDP semantics (`maxRetransmits: 0`).
    pub max_retransmits: u16,
    /// Prefer QUIC RFC 9221 `DATAGRAM` frames when a `quinn` session is active.
    pub prefer_quic_rfc9221: bool,
    /// Path MTU budget preventing IP-layer fragmentation during gaming traffic.
    pub max_udp_payload_bytes: u16,
}

impl Default for UnreliableDatagramChannelConfig {
    fn default() -> Self {
        Self {
            ordered: false,
            max_retransmits: 0,
            prefer_quic_rfc9221: true,
            max_udp_payload_bytes: 1200,
        }
    }
}

///Parsed 26-byte big-endian cleartext header authenticated as AEAD AAD.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeystrokeHeaderV1 {
    pub magic_ver: u8,
    pub flags: u8,
    pub mls_epoch: u64,
    pub sender_leaf: u32,
    pub monotonic_seq: u64,
    pub cursor_pos: u16,
    pub utf8_len: u16,
}

impl KeystrokeHeaderV1 {
    /// Serializes this header into its exact 26-byte big-endian wire representation.
    #[inline]
    pub fn to_wire_bytes(self) -> [u8; KEYSTROKE_HEADER_LEN] {
        let mut buf = [0u8; KEYSTROKE_HEADER_LEN];
        buf[0] = self.magic_ver;
        buf[1] = self.flags;
        buf[2..10].copy_from_slice(&self.mls_epoch.to_be_bytes());
        buf[10..14].copy_from_slice(&self.sender_leaf.to_be_bytes());
        buf[14..22].copy_from_slice(&self.monotonic_seq.to_be_bytes());
        buf[22..24].copy_from_slice(&self.cursor_pos.to_be_bytes());
        buf[24..26].copy_from_slice(&self.utf8_len.to_be_bytes());
        buf
    }

    /// Parses a 26-byte big-endian header slice without allocating.
    #[inline]
    pub fn from_wire_bytes(header: &[u8]) -> Nt98Result<Self> {
        if header.len() < KEYSTROKE_HEADER_LEN {
            return Err(Nt98Error::Network(format!(
                "KeystrokeDatagramV1 truncated: got {} bytes, need at least {}",
                header.len(),
                KEYSTROKE_HEADER_LEN
            )));
        }

        let magic_ver = header[0];
        if magic_ver != KEYSTROKE_MAGIC_V1 {
            return Err(Nt98Error::Network(format!(
                "Invalid KeystrokeDatagramV1 magic byte: expected 0x{:02X}, got 0x{:02X}",
                KEYSTROKE_MAGIC_V1, magic_ver
            )));
        }

        let flags = header[1];
        let mls_epoch = u64::from_be_bytes([
            header[2], header[3], header[4], header[5], header[6], header[7], header[8], header[9],
        ]);
        let sender_leaf = u32::from_be_bytes([header[10], header[11], header[12], header[13]]);
        let monotonic_seq = u64::from_be_bytes([
            header[14], header[15], header[16], header[17], header[18], header[19], header[20],
            header[21],
        ]);
        let cursor_pos = u16::from_be_bytes([header[22], header[23]]);
        let utf8_len = u16::from_be_bytes([header[24], header[25]]);

        if (utf8_len as usize) > KEYSTROKE_MAX_UTF8_BYTES {
            return Err(Nt98Error::Network(format!(
                "KeystrokeDatagramV1 utf8_len {} exceeds {} byte cap",
                utf8_len, KEYSTROKE_MAX_UTF8_BYTES
            )));
        }

        Ok(Self {
            magic_ver,
            flags,
            mls_epoch,
            sender_leaf,
            monotonic_seq,
            cursor_pos,
            utf8_len,
        })
    }

    /// Deterministic 12-byte stateless AEAD nonce: `sender_leaf (4B BE) || monotonic_seq (8B BE)`.
    #[inline]
    pub fn stateless_nonce(&self) -> [u8; 12] {
        let mut nonce = [0u8; 12];
        nonce[0..4].copy_from_slice(&self.sender_leaf.to_be_bytes());
        nonce[4..12].copy_from_slice(&self.monotonic_seq.to_be_bytes());
        nonce
    }
}

/// Decoded live-typing event dispatched to the SolidJS Live Preview Deck.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeystrokeDeltaEvent {
    pub channel_id: String,
    pub sender_leaf: u32,
    pub sender_handle: String,
    pub mls_epoch: u64,
    pub monotonic_seq: u64,
    pub live_text: String,
    pub cursor_pos: u16,
    pub is_backspace: bool,
    pub is_committed: bool,
}

/// Telemetry counters & transport parameters reported over Tauri v2 IPC.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeystrokeTransportStats {
    pub sent_datagrams: u64,
    pub received_datagrams: u64,
    pub dropped_stale_datagrams: u64,
    pub ordered: bool,
    pub max_retransmits: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_datagram_b64: Option<String>,
}

/// Composite key `(channel_id, mls_epoch, sender_leaf)` for O(1) monotonic watermark lookup.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WatermarkSlot {
    channel_id: String,
    mls_epoch: u64,
    sender_leaf: u32,
}

/// Stateless-nonce AEAD encoder/decoder & anti-jitter watermark filter for `KeystrokeDatagramV1`.
pub struct KeystrokeDatagramEngine {
    local_leaf: u32,
    local_handle: String,
    transport_config: UnreliableDatagramChannelConfig,
    /// Strictly increasing outbound sequence counter (`1, 2, 3, ...`).
    next_outbound_seq: AtomicU64,
    /// Per-sender highest authenticated sequence number (`high_watermark`).
    high_watermarks: Mutex<HashMap<WatermarkSlot, u64>>,
    sent_datagrams: AtomicU64,
    received_datagrams: AtomicU64,
    dropped_stale_datagrams: AtomicU64,
}

impl KeystrokeDatagramEngine {
    /// Creates a new `KeystrokeDatagramEngine` pinned to `ordered: false, max_retransmits: 0`.
    pub fn new(local_leaf: u32, local_handle: String) -> Self {
        Self {
            local_leaf,
            local_handle,
            transport_config: UnreliableDatagramChannelConfig::default(),
            next_outbound_seq: AtomicU64::new(1),
            high_watermarks: Mutex::new(HashMap::with_capacity(64)),
            sent_datagrams: AtomicU64::new(0),
            received_datagrams: AtomicU64::new(0),
            dropped_stale_datagrams: AtomicU64::new(0),
        }
    }

    /// Returns the local MLS leaf index associated with outbound keystroke datagrams.
    #[inline]
    pub fn local_leaf(&self) -> u32 {
        self.local_leaf
    }

    /// Returns the local display handle associated with this engine.
    #[inline]
    pub fn local_handle(&self) -> &str {
        &self.local_handle
    }

    /// Returns the active unreliable SCTP / QUIC RFC 9221 transport parameters.
    #[inline]
    pub fn transport_config(&self) -> UnreliableDatagramChannelConfig {
        self.transport_config
    }

    /// Encodes and encrypts an outbound `KeystrokeDatagramV1` wire packet.
    ///
    /// Uses `ChaCha20Poly1305` with the 26-byte cleartext header bound as AAD and
    /// deterministic 12-byte nonce `local_leaf (4B BE) || monotonic_seq (8B BE)`.
    pub fn encode_outbound(
        &self,
        channel_id: &str,
        mls_epoch: u64,
        aead_key: &[u8; 32],
        live_text: &str,
        cursor_pos: u16,
        is_backspace: bool,
        is_committed: bool,
    ) -> crate::error::Nt98Result<Vec<u8>> {
        if channel_id.is_empty() {
            return Err(Nt98Error::Network(
                "KeystrokeDatagramV1 channel_id must not be empty".to_string(),
            ));
        }

        let mut flags = if is_committed {
            FLAG_COMMIT_CLEAR
        } else {
            FLAG_ACTIVE_TYPING
        };
        if is_backspace {
            flags |= FLAG_BACKSPACE_DELTA;
        }

        // If `is_committed` is set, clear payload on wire so committed lines leave zero
        // residual preview buffer; otherwise clamp safely at a valid UTF-8 boundary <= 512B.
        let effective_slice = if is_committed && live_text.is_empty() {
            ""
        } else {
            truncate_utf8_boundary(live_text, KEYSTROKE_MAX_UTF8_BYTES)
        };
        let utf8_bytes = effective_slice.as_bytes();
        let utf8_len = utf8_bytes.len() as u16;
        let clamped_cursor = cursor_pos.min(utf8_len);

        let monotonic_seq = self.next_outbound_seq.fetch_add(1, Ordering::Relaxed);

        let header = KeystrokeHeaderV1 {
            magic_ver: KEYSTROKE_MAGIC_V1,
            flags,
            mls_epoch,
            sender_leaf: self.local_leaf,
            monotonic_seq,
            cursor_pos: clamped_cursor,
            utf8_len,
        };

        let wire_packet = encrypt_with_header(&header, aead_key, utf8_bytes)?;
        self.sent_datagrams.fetch_add(1, Ordering::Relaxed);
        Ok(wire_packet)
    }

    /// Encodes an explicit `FLAG_IDLE_EXPIRE` control datagram when the user pauses typing.
    pub fn encode_idle_expire(
        &self,
        channel_id: &str,
        mls_epoch: u64,
        aead_key: &[u8; 32],
    ) -> crate::error::Nt98Result<Vec<u8>> {
        if channel_id.is_empty() {
            return Err(Nt98Error::Network(
                "KeystrokeDatagramV1 channel_id must not be empty".to_string(),
            ));
        }

        let monotonic_seq = self.next_outbound_seq.fetch_add(1, Ordering::Relaxed);
        let header = KeystrokeHeaderV1 {
            magic_ver: KEYSTROKE_MAGIC_V1,
            flags: FLAG_IDLE_EXPIRE,
            mls_epoch,
            sender_leaf: self.local_leaf,
            monotonic_seq,
            cursor_pos: 0,
            utf8_len: 0,
        };

        let wire_packet = encrypt_with_header(&header, aead_key, &[])?;
        self.sent_datagrams.fetch_add(1, Ordering::Relaxed);
        Ok(wire_packet)
    }

    /// Authenticates, decrypts, and enforces O(1) monotonic watermark filtering on an
    /// inbound `KeystrokeDatagramV1` packet.
    ///
    /// Stale or reordered packets (`monotonic_seq <= high_watermark`) immediately return
    /// `Err(Nt98Error::StaleDatagramDropped)` with zero Head-of-Line blocking.
    pub fn decode_inbound(
        &self,
        channel_id: &str,
        sender_handle: &str,
        expected_epoch: u64,
        aead_key: &[u8; 32],
        wire_packet: &[u8],
    ) -> crate::error::Nt98Result<KeystrokeDeltaEvent> {
        if wire_packet.len() < KEYSTROKE_MIN_WIRE_LEN {
            return Err(Nt98Error::Network(format!(
                "KeystrokeDatagramV1 packet too short: {} bytes (minimum {} bytes)",
                wire_packet.len(),
                KEYSTROKE_MIN_WIRE_LEN
            )));
        }

        let header = KeystrokeHeaderV1::from_wire_bytes(&wire_packet[..KEYSTROKE_HEADER_LEN])?;

        if header.mls_epoch != expected_epoch {
            return Err(Nt98Error::MlsEpochMismatch {
                expected: expected_epoch,
                received: header.mls_epoch,
            });
        }

        let expected_wire_len =
            KEYSTROKE_HEADER_LEN + (header.utf8_len as usize) + KEYSTROKE_POLY1305_TAG_LEN;
        if wire_packet.len() != expected_wire_len {
            return Err(Nt98Error::Network(format!(
                "KeystrokeDatagramV1 length mismatch: header declared {}B UTF-8 ({}B wire), got {}B",
                header.utf8_len,
                expected_wire_len,
                wire_packet.len()
            )));
        }

        if header.monotonic_seq == 0 {
            return Err(Nt98Error::Network(
                "KeystrokeDatagramV1 monotonic_seq must be >= 1".to_string(),
            ));
        }

        let slot = WatermarkSlot {
            channel_id: channel_id.to_string(),
            mls_epoch: header.mls_epoch,
            sender_leaf: header.sender_leaf,
        };

        // Phase 1: Fast O(1) pre-AEAD watermark check to drop network jitter cheaply.
        {
            let guard = self.high_watermarks.lock();
            if let Some(&watermark) = guard.get(&slot) {
                if header.monotonic_seq <= watermark {
                    self.dropped_stale_datagrams.fetch_add(1, Ordering::Relaxed);
                    return Err(Nt98Error::StaleDatagramDropped {
                        sender_leaf: header.sender_leaf,
                        seq: header.monotonic_seq,
                        high_watermark: watermark,
                    });
                }
            }
        }

        // Phase 2: ChaCha20-Poly1305 AEAD verification of 26B AAD header + ciphertext + 16B tag.
        // Crucially performed BEFORE mutating `high_watermarks` so unauthenticated spoofed
        // sequence numbers can never poison a sender's watermark!
        let cipher = ChaCha20Poly1305::new(Key::from_slice(aead_key));
        let nonce_bytes = header.stateless_nonce();
        let aad_slice = &wire_packet[..KEYSTROKE_HEADER_LEN];
        let ciphertext_and_tag = &wire_packet[KEYSTROKE_HEADER_LEN..];

        let plaintext_bytes = cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: ciphertext_and_tag,
                    aad: aad_slice,
                },
            )
            .map_err(|_| {
                Nt98Error::Crypto(format!(
                    "KeystrokeDatagramV1 ChaCha20-Poly1305 authentication failed (leaf={}, seq={})",
                    header.sender_leaf, header.monotonic_seq
                ))
            })?;

        let live_text = String::from_utf8(plaintext_bytes).map_err(|err| {
            Nt98Error::Network(format!("KeystrokeDatagramV1 invalid UTF-8 payload: {err}"))
        })?;

        // Phase 3: Atomic check-and-advance of `high_watermark` + bounded old-epoch cleanup.
        {
            let mut guard = self.high_watermarks.lock();
            if let Some(&watermark) = guard.get(&slot) {
                if header.monotonic_seq <= watermark {
                    self.dropped_stale_datagrams.fetch_add(1, Ordering::Relaxed);
                    return Err(Nt98Error::StaleDatagramDropped {
                        sender_leaf: header.sender_leaf,
                        seq: header.monotonic_seq,
                        high_watermark: watermark,
                    });
                }
            }

            // Retain only recent epochs for this channel so memory stays flat (<1 KiB) forever.
            if guard.len() > 256 {
                let min_keep_epoch = expected_epoch.saturating_sub(2);
                guard.retain(|k, _| k.channel_id != channel_id || k.mls_epoch >= min_keep_epoch);
            }

            guard.insert(slot, header.monotonic_seq);
        }

        self.received_datagrams.fetch_add(1, Ordering::Relaxed);

        let is_backspace = (header.flags & FLAG_BACKSPACE_DELTA) != 0;
        let is_committed = (header.flags & (FLAG_COMMIT_CLEAR | FLAG_IDLE_EXPIRE)) != 0;

        Ok(KeystrokeDeltaEvent {
            channel_id: channel_id.to_string(),
            sender_leaf: header.sender_leaf,
            sender_handle: sender_handle.to_string(),
            mls_epoch: header.mls_epoch,
            monotonic_seq: header.monotonic_seq,
            live_text,
            cursor_pos: header.cursor_pos,
            is_backspace,
            is_committed,
        })
    }

    /// Returns a lock-free snapshot of keystroke datagram telemetry and PR-SCTP/QUIC config.
    pub fn stats(&self) -> KeystrokeTransportStats {
        KeystrokeTransportStats {
            sent_datagrams: self.sent_datagrams.load(Ordering::Relaxed),
            received_datagrams: self.received_datagrams.load(Ordering::Relaxed),
            dropped_stale_datagrams: self.dropped_stale_datagrams.load(Ordering::Relaxed),
            ordered: self.transport_config.ordered,
            max_retransmits: self.transport_config.max_retransmits,
            wire_datagram_b64: None,
        }
    }
}

#[inline]
fn encrypt_with_header(
    header: &KeystrokeHeaderV1,
    aead_key: &[u8; 32],
    utf8_bytes: &[u8],
) -> Nt98Result<Vec<u8>> {
    let aad = header.to_wire_bytes();
    let nonce_bytes = header.stateless_nonce();
    let cipher = ChaCha20Poly1305::new(Key::from_slice(aead_key));

    let ciphertext_and_tag = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: utf8_bytes,
                aad: &aad,
            },
        )
        .map_err(|_| Nt98Error::Crypto("ChaCha20-Poly1305 keystroke encrypt failure".to_string()))?;

    let mut wire = Vec::with_capacity(KEYSTROKE_HEADER_LEN + ciphertext_and_tag.len());
    wire.extend_from_slice(&aad);
    wire.extend_from_slice(&ciphertext_and_tag);
    Ok(wire)
}

#[inline]
fn truncate_utf8_boundary(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_EPOCH_KEY: [u8; 32] = [0x42; 32];

    #[test]
    fn test_wire_header_layout_and_roundtrip() {
        let sender = KeystrokeDatagramEngine::new(7, "ZeroCool".to_string());
        let receiver = KeystrokeDatagramEngine::new(12, "AcidBurn".to_string());

        let wire = sender
            .encode_outbound("#frag-lobby", 9, &TEST_EPOCH_KEY, "I hat", 5, false, false)
            .expect("outbound datagram should encode");

        // 26B AAD + 5B UTF-8 + 16B Poly1305 tag = 47 bytes exact
        assert_eq!(wire.len(), 42 + 5);
        assert_eq!(wire[0], KEYSTROKE_MAGIC_V1);
        assert_eq!(wire[1], FLAG_ACTIVE_TYPING);
        assert_eq!(u64::from_be_bytes(wire[2..10].try_into().unwrap()), 9);
        assert_eq!(u32::from_be_bytes(wire[10..14].try_into().unwrap()), 7);
        assert_eq!(u64::from_be_bytes(wire[14..22].try_into().unwrap()), 1);
        assert_eq!(u16::from_be_bytes(wire[22..24].try_into().unwrap()), 5);
        assert_eq!(u16::from_be_bytes(wire[24..26].try_into().unwrap()), 5);

        let evt = receiver
            .decode_inbound("#frag-lobby", "ZeroCool", 9, &TEST_EPOCH_KEY, &wire)
            .expect("inbound datagram should authenticate and decode");

        assert_eq!(evt.sender_leaf, 7);
        assert_eq!(evt.sender_handle, "ZeroCool");
        assert_eq!(evt.mls_epoch, 9);
        assert_eq!(evt.monotonic_seq, 1);
        assert_eq!(evt.live_text, "I hat");
        assert_eq!(evt.cursor_pos, 5);
        assert!(!evt.is_backspace);
        assert!(!evt.is_committed);

        let stats = sender.stats();
        assert!(!stats.ordered);
        assert_eq!(stats.max_retransmits, 0);
        assert_eq!(stats.sent_datagrams, 1);
    }

    #[test]
    fn test_out_of_order_and_duplicate_packets_dropped_zero_hol() {
        let sender = KeystrokeDatagramEngine::new(3, "CrashOverride".to_string());
        let receiver = KeystrokeDatagramEngine::new(4, "CerealKiller".to_string());

        let pkt_seq1 = sender
            .encode_outbound("#raid", 2, &TEST_EPOCH_KEY, "r", 1, false, false)
            .unwrap();
        let pkt_seq2 = sender
            .encode_outbound("#raid", 2, &TEST_EPOCH_KEY, "ru", 2, false, false)
            .unwrap();
        let pkt_seq3 = sender
            .encode_outbound("#raid", 2, &TEST_EPOCH_KEY, "rus", 3, false, false)
            .unwrap();

        // Simulate UDP reordering: seq 1 arrives, seq 3 arrives ahead of seq 2, then seq 2 arrives late.
        let ev1 = receiver
            .decode_inbound("#raid", "CrashOverride", 2, &TEST_EPOCH_KEY, &pkt_seq1)
            .unwrap();
        assert_eq!(ev1.monotonic_seq, 1);

        let ev3 = receiver
            .decode_inbound("#raid", "CrashOverride", 2, &TEST_EPOCH_KEY, &pkt_seq3)
            .unwrap();
        assert_eq!(ev3.monotonic_seq, 3);
        assert_eq!(ev3.live_text, "rus");

        // Delayed seq 2 MUST be dropped immediately without reverting "rus" -> "ru"!
        let stale_err = receiver
            .decode_inbound("#raid", "CrashOverride", 2, &TEST_EPOCH_KEY, &pkt_seq2)
            .expect_err("delayed packet must be dropped");
        assert_eq!(
            stale_err,
            Nt98Error::StaleDatagramDropped {
                sender_leaf: 3,
                seq: 2,
                high_watermark: 3,
            }
        );

        // Duplicate seq 3 MUST also be dropped immediately!
        let dup_err = receiver
            .decode_inbound("#raid", "CrashOverride", 2, &TEST_EPOCH_KEY, &pkt_seq3)
            .expect_err("duplicate packet must be dropped");
        assert_eq!(
            dup_err,
            Nt98Error::StaleDatagramDropped {
                sender_leaf: 3,
                seq: 3,
                high_watermark: 3,
            }
        );

        let rx_stats = receiver.stats();
        assert_eq!(rx_stats.received_datagrams, 2);
        assert_eq!(rx_stats.dropped_stale_datagrams, 2);
    }

    #[test]
    fn test_backspace_delta_and_commit_clear_flags() {
        let sender = KeystrokeDatagramEngine::new(1, "PhantomPhreak".to_string());
        let receiver = KeystrokeDatagramEngine::new(2, "LordNikon".to_string());

        let bs_wire = sender
            .encode_outbound("#dev", 11, &TEST_EPOCH_KEY, "I ha", 4, true, false)
            .unwrap();
        assert_eq!(bs_wire[1], FLAG_ACTIVE_TYPING | FLAG_BACKSPACE_DELTA);

        let bs_evt = receiver
            .decode_inbound("#dev", "PhantomPhreak", 11, &TEST_EPOCH_KEY, &bs_wire)
            .unwrap();
        assert!(bs_evt.is_backspace);
        assert!(!bs_evt.is_committed);
        assert_eq!(bs_evt.live_text, "I ha");

        let commit_wire = sender
            .encode_outbound("#dev", 11, &TEST_EPOCH_KEY, "", 0, false, true)
            .unwrap();
        assert_eq!(commit_wire[1], FLAG_COMMIT_CLEAR);

        let commit_evt = receiver
            .decode_inbound("#dev", "PhantomPhreak", 11, &TEST_EPOCH_KEY, &commit_wire)
            .unwrap();
        assert!(!commit_evt.is_backspace);
        assert!(commit_evt.is_committed);
        assert_eq!(commit_evt.live_text, "");
    }

    #[test]
    fn test_aad_tamper_rejected_without_poisoning_high_watermark() {
        let sender = KeystrokeDatagramEngine::new(9, "Trinity".to_string());
        let receiver = KeystrokeDatagramEngine::new(10, "Neo".to_string());

        let valid_seq1 = sender
            .encode_outbound("#matrix", 1, &TEST_EPOCH_KEY, "wake", 4, false, false)
            .unwrap();
        let valid_seq2 = sender
            .encode_outbound("#matrix", 1, &TEST_EPOCH_KEY, "wake u", 6, false, false)
            .unwrap();

        receiver
            .decode_inbound("#matrix", "Trinity", 1, &TEST_EPOCH_KEY, &valid_seq1)
            .unwrap();

        // Attacker intercepts valid_seq2 and forges monotonic_seq = 999_999 in AAD header
        // attempting to poison Trinity's high_watermark or tamper with cursor_pos.
        let mut forged = valid_seq2.clone();
        forged[14..22].copy_from_slice(&999_999u64.to_be_bytes());

        let tamper_res =
            receiver.decode_inbound("#matrix", "Trinity", 1, &TEST_EPOCH_KEY, &forged);
        assert!(matches!(tamper_res, Err(Nt98Error::Crypto(_))));

        // Legitimate valid_seq2 MUST still succeed because watermark stayed at 1!
        let ok_seq2 = receiver
            .decode_inbound("#matrix", "Trinity", 1, &TEST_EPOCH_KEY, &valid_seq2)
            .expect("legitimate seq 2 must succeed after forged packet failed AEAD");
        assert_eq!(ok_seq2.monotonic_seq, 2);
        assert_eq!(ok_seq2.live_text, "wake u");
    }
}
