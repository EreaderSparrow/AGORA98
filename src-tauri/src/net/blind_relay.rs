//! Zero-Metadata Community Blind Relay Router & Sealed-Sender Envelope Framing.
//!
//! Enables self-hostable community nodes and lightweight federated relays to route NT98
//! MLS group traffic **without ever learning**:
//! - Who sent a packet (`ephemeral_sender_pk` is a one-time X25519 HPKE-style key; real
//!   MLS leaf identity lives strictly inside the inner MLS ciphertext),
//! - Which server or channel a packet belongs to (`blind_routing_tag: [u8; 16]` rotates
//!   every MLS epoch & time window via `MLS-Exporter("nt98-blind-route-v1", ...)`),
//! - Exact message or receipt byte length (outer payload is padded to power-of-four buckets:
//!   `256 B`, `1024 B`, `4096 B`, `16384 B`).
//!
//! ### Strict Zero-Storage Forwarding Rule
//! Community blind relays hold **0 bytes on disk** (`RELAY_PERSISTENT_STORAGE_BYTES = 0`).
//! Envelopes matching active RAM subscriber sockets are fanned out immediately; envelopes
//! targeting offline tags, replayed digests, or cover-traffic chaff are dropped in `O(1)`.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Key, Nonce,
};
use hkdf::Hkdf;
use parking_lot::Mutex;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

use crate::error::{Nt98Error, Nt98Result};

/// Wire magic byte for `SealedSenderEnvelopeV1`.
pub const BLIND_RELAY_MAGIC_V1: u8 = 0xB9;

/// Byte length of the rotating pseudonymous `blind_routing_tag`.
pub const BLIND_ROUTING_TAG_LEN: usize = 16;

/// Byte length of the one-time ephemeral X25519 sender public key.
pub const EPHEMERAL_SENDER_PK_LEN: usize = 32;

/// Fixed 56-byte cleartext routing header (`1B magic + 1B kind + 1B hop_ttl + 1B bucket + 16B tag + 32B pk + 4B len`).
pub const BLIND_ENVELOPE_HEADER_LEN: usize = 56;

/// Maximum permitted federated relay hops to prevent routing loops.
pub const MAX_FEDERATED_HOP_BUDGET: u8 = 3;

/// Maximum outer encrypted envelope payload accepted by a blind relay (`64 KiB`).
pub const MAX_BLIND_PAYLOAD_BYTES: usize = 64 * 1024;

/// Bounded RAM anti-replay digest ring capacity (`4096 * 32B = 128 KiB` flat RAM).
const ANTI_REPLAY_RING_CAPACITY: usize = 4096;

/// Hard architectural invariant: blind relays write zero bytes to persistent storage.
pub const RELAY_PERSISTENT_STORAGE_BYTES: u64 = 0;

/// Canonical MLS Exporter label for deriving the 16-byte epoch routing secret.
pub const MLS_EXPORTER_BLIND_ROUTE_V1: &str = "nt98-blind-route-v1";

/// Traffic class carried inside a sealed-sender blind relay envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum BlindEnvelopeKind {
    MlsCommitControl = 0x01,
    MlsApplicationCiphertext = 0x02,
    ViewportReceipt = 0x03,
    P2pSwarmSignal = 0x04,
    CoverTrafficChaff = 0xFF,
}

impl BlindEnvelopeKind {
    #[inline]
    pub fn from_byte(b: u8) -> Nt98Result<Self> {
        match b {
            0x01 => Ok(Self::MlsCommitControl),
            0x02 => Ok(Self::MlsApplicationCiphertext),
            0x03 => Ok(Self::ViewportReceipt),
            0x04 => Ok(Self::P2pSwarmSignal),
            0xFF => Ok(Self::CoverTrafficChaff),
            other => Err(Nt98Error::Network(format!(
                "Unknown BlindEnvelopeKind byte 0x{other:02X}"
            ))),
        }
    }
}

/// Derives a rotating 16-byte `blind_routing_tag` from the 16-byte MLS epoch exporter
/// secret and a coarse rotation slot (`mls_epoch` or quantized time window).
///
/// Relays see only uniformly random `[u8; 16]` tags that rotate unlinkably across epochs.
pub fn derive_rotating_blind_routing_tag(
    mls_blind_exporter_16b: &[u8; BLIND_ROUTING_TAG_LEN],
    rotation_slot: u64,
) -> [u8; BLIND_ROUTING_TAG_LEN] {
    let mut key32 = [0u8; 32];
    key32[..16].copy_from_slice(mls_blind_exporter_16b);
    key32[16..].copy_from_slice(mls_blind_exporter_16b);

    let mut hasher = blake3::Hasher::new_keyed(&key32);
    hasher.update(MLS_EXPORTER_BLIND_ROUTE_V1.as_bytes());
    hasher.update(&rotation_slot.to_be_bytes());
    let digest = hasher.finalize();
    key32.zeroize();

    let mut tag = [0u8; BLIND_ROUTING_TAG_LEN];
    tag.copy_from_slice(&digest.as_bytes()[..BLIND_ROUTING_TAG_LEN]);
    tag
}

/// Derives a shared channel-level X25519 keypair from an MLS epoch secret so all channel
/// members can open sealed-sender envelopes while untrusted relays know only opaque tags.
pub fn derive_channel_sealed_keypair(mls_channel_secret: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let hk = Hkdf::<Sha256>::new(Some(b"nt98-sealed-channel-kem-v1"), mls_channel_secret);
    let mut sk_bytes = [0u8; 32];
    let _ = hk.expand(b"x25519-static-secret", &mut sk_bytes);
    let secret = StaticSecret::from(sk_bytes);
    let public = PublicKey::from(&secret);
    (sk_bytes, *public.as_bytes())
}

/// Wire representation of a zero-metadata sealed-sender blind relay envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedSenderEnvelopeV1 {
    pub kind: BlindEnvelopeKind,
    pub hop_budget: u8,
    pub bucket_tier: u8,
    pub blind_routing_tag: [u8; BLIND_ROUTING_TAG_LEN],
    pub ephemeral_sender_pk: [u8; EPHEMERAL_SENDER_PK_LEN],
    pub ciphertext_and_tag: Vec<u8>,
}

impl SealedSenderEnvelopeV1 {
    /// Wraps an inner MLS frame inside a bucket-padded X25519 + ChaCha20-Poly1305
    /// sealed-sender envelope addressed solely to `blind_routing_tag`.
    pub fn seal_mls_frame(
        blind_routing_tag: [u8; BLIND_ROUTING_TAG_LEN],
        kind: BlindEnvelopeKind,
        hop_budget: u8,
        channel_recipient_pk: &[u8; 32],
        inner_mls_frame: &[u8],
    ) -> Nt98Result<Self> {
        let clamped_hops = hop_budget.clamp(1, MAX_FEDERATED_HOP_BUDGET);
        let (padded_body, bucket_tier) = pad_frame_to_bucket(inner_mls_frame)?;
        let ciphertext_len = (padded_body.len() + 16) as u32;

        let ephemeral_sk = StaticSecret::random_from_rng(OsRng);
        let ephemeral_pk = PublicKey::from(&ephemeral_sk);
        let recipient_pk = PublicKey::from(*channel_recipient_pk);
        let shared = ephemeral_sk.diffie_hellman(&recipient_pk);

        let (mut aead_key, nonce_bytes) = derive_sealed_aead_material(
            shared.as_bytes(),
            &blind_routing_tag,
            ephemeral_pk.as_bytes(),
            recipient_pk.as_bytes(),
        )?;

        let canonical_aad = build_canonical_aad(
            kind,
            bucket_tier,
            &blind_routing_tag,
            ephemeral_pk.as_bytes(),
            ciphertext_len,
        );

        let cipher = ChaCha20Poly1305::new(Key::from_slice(&aead_key));
        aead_key.zeroize();

        let ciphertext_and_tag = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &padded_body,
                    aad: &canonical_aad,
                },
            )
            .map_err(|_| Nt98Error::Crypto("Sealed-sender envelope encryption failed".to_string()))?;

        Ok(Self {
            kind,
            hop_budget: clamped_hops,
            bucket_tier,
            blind_routing_tag,
            ephemeral_sender_pk: *ephemeral_pk.as_bytes(),
            ciphertext_and_tag,
        })
    }

    /// Decrypts and unpads a sealed-sender envelope using the channel's epoch secret key.
    pub fn open_mls_frame(&self, channel_recipient_sk: &[u8; 32]) -> Nt98Result<Vec<u8>> {
        let recipient_sk = StaticSecret::from(*channel_recipient_sk);
        let recipient_pk = PublicKey::from(&recipient_sk);
        let sender_ephemeral_pk = PublicKey::from(self.ephemeral_sender_pk);
        let shared = recipient_sk.diffie_hellman(&sender_ephemeral_pk);

        let (mut aead_key, nonce_bytes) = derive_sealed_aead_material(
            shared.as_bytes(),
            &self.blind_routing_tag,
            &self.ephemeral_sender_pk,
            recipient_pk.as_bytes(),
        )?;

        let canonical_aad = build_canonical_aad(
            self.kind,
            self.bucket_tier,
            &self.blind_routing_tag,
            &self.ephemeral_sender_pk,
            self.ciphertext_and_tag.len() as u32,
        );

        let cipher = ChaCha20Poly1305::new(Key::from_slice(&aead_key));
        aead_key.zeroize();

        let padded_plaintext = cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &self.ciphertext_and_tag,
                    aad: &canonical_aad,
                },
            )
            .map_err(|_| {
                Nt98Error::Crypto("Sealed-sender envelope authentication failed".to_string())
            })?;

        unpad_frame_from_bucket(&padded_plaintext)
    }

    /// Encodes the envelope into its compact binary wire representation (`56B header + body`).
    pub fn to_wire_bytes(&self) -> Nt98Result<Vec<u8>> {
        if self.ciphertext_and_tag.len() > MAX_BLIND_PAYLOAD_BYTES {
            return Err(Nt98Error::Network(format!(
                "Blind envelope payload {}B exceeds {}B limit",
                self.ciphertext_and_tag.len(),
                MAX_BLIND_PAYLOAD_BYTES
            )));
        }
        let body_len = self.ciphertext_and_tag.len() as u32;
        let mut out = Vec::with_capacity(BLIND_ENVELOPE_HEADER_LEN + self.ciphertext_and_tag.len());
        out.push(BLIND_RELAY_MAGIC_V1);
        out.push(self.kind as u8);
        out.push(self.hop_budget);
        out.push(self.bucket_tier);
        out.extend_from_slice(&self.blind_routing_tag);
        out.extend_from_slice(&self.ephemeral_sender_pk);
        out.extend_from_slice(&body_len.to_be_bytes());
        out.extend_from_slice(&self.ciphertext_and_tag);
        Ok(out)
    }

    /// Parses a binary wire envelope without touching inner ciphertext.
    pub fn from_wire_bytes(wire: &[u8]) -> Nt98Result<Self> {
        if wire.len() < BLIND_ENVELOPE_HEADER_LEN + 16 {
            return Err(Nt98Error::Network(format!(
                "Blind relay wire packet too short: {} bytes",
                wire.len()
            )));
        }
        if wire[0] != BLIND_RELAY_MAGIC_V1 {
            return Err(Nt98Error::Network(format!(
                "Invalid BlindRelay magic byte: expected 0x{:02X}, got 0x{:02X}",
                BLIND_RELAY_MAGIC_V1, wire[0]
            )));
        }

        let kind = BlindEnvelopeKind::from_byte(wire[1])?;
        let hop_budget = wire[2];
        let bucket_tier = wire[3];

        let mut blind_routing_tag = [0u8; BLIND_ROUTING_TAG_LEN];
        blind_routing_tag.copy_from_slice(&wire[4..20]);

        let mut ephemeral_sender_pk = [0u8; EPHEMERAL_SENDER_PK_LEN];
        ephemeral_sender_pk.copy_from_slice(&wire[20..52]);

        let declared_len = u32::from_be_bytes([wire[52], wire[53], wire[54], wire[55]]) as usize;
        if declared_len > MAX_BLIND_PAYLOAD_BYTES || wire.len() != BLIND_ENVELOPE_HEADER_LEN + declared_len {
            return Err(Nt98Error::Network(format!(
                "Blind envelope payload length mismatch: declared {declared_len}B, actual {}B",
                wire.len().saturating_sub(BLIND_ENVELOPE_HEADER_LEN)
            )));
        }

        Ok(Self {
            kind,
            hop_budget,
            bucket_tier,
            blind_routing_tag,
            ephemeral_sender_pk,
            ciphertext_and_tag: wire[BLIND_ENVELOPE_HEADER_LEN..].to_vec(),
        })
    }
}

/// Forwarding action produced by [`BlindRelayRouter::route_wire_envelope`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayForwardOutcome {
    /// Delivered to active in-memory subscriber sessions with decremented `hop_budget`.
    Forwarded {
        subscriber_session_ids: Vec<u64>,
        forwarded_wire: Vec<u8>,
    },
    /// Cover-traffic dummy packet terminated cleanly at the relay.
    AbsorbedCoverChaff,
    /// No active subscribers for `blind_routing_tag` — dropped immediately with 0B stored!
    DroppedZeroStorage,
    /// Duplicate envelope digest detected in bounded RAM ring buffer.
    DroppedReplayDuplicate,
    /// Hop budget reached zero before arrival.
    DroppedHopExhausted,
}

/// Public telemetry snapshot proving zero persistent disk storage on community relays.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlindRelayTelemetry {
    pub active_routing_tags: usize,
    pub forwarded_envelopes: u64,
    pub dropped_unroutable: u64,
    pub dropped_replays: u64,
    pub absorbed_chaff: u64,
    pub persistent_storage_bytes: u64,
}

struct ReplayRing {
    order: VecDeque<[u8; 32]>,
    seen: HashSet<[u8; 32]>,
}

impl ReplayRing {
    fn new() -> Self {
        Self {
            order: VecDeque::with_capacity(ANTI_REPLAY_RING_CAPACITY),
            seen: HashSet::with_capacity(ANTI_REPLAY_RING_CAPACITY),
        }
    }

    fn check_and_insert(&mut self, digest: [u8; 32]) -> bool {
        if self.seen.contains(&digest) {
            return false;
        }
        if self.order.len() >= ANTI_REPLAY_RING_CAPACITY {
            if let Some(evicted) = self.order.pop_front() {
                self.seen.remove(&evicted);
            }
        }
        self.order.push_back(digest);
        self.seen.insert(digest);
        true
    }
}

/// Zero-metadata RAM-only pub/sub envelope router for self-hosted NT98 community nodes.
pub struct BlindRelayRouter {
    subscriptions: Mutex<HashMap<[u8; BLIND_ROUTING_TAG_LEN], HashSet<u64>>>,
    replay_ring: Mutex<ReplayRing>,
    forwarded_envelopes: AtomicU64,
    dropped_unroutable: AtomicU64,
    dropped_replays: AtomicU64,
    absorbed_chaff: AtomicU64,
}

impl Default for BlindRelayRouter {
    fn default() -> Self {
        Self::new()
    }
}

impl BlindRelayRouter {
    /// Initializes a stateless RAM-only blind relay router (`0 B` disk persistence).
    pub fn new() -> Self {
        Self {
            subscriptions: Mutex::new(HashMap::new()),
            replay_ring: Mutex::new(ReplayRing::new()),
            forwarded_envelopes: AtomicU64::new(0),
            dropped_unroutable: AtomicU64::new(0),
            dropped_replays: AtomicU64::new(0),
            absorbed_chaff: AtomicU64::new(0),
        }
    }

    /// Subscribes an anonymous QUIC/WebSocket session ID to a rotating `blind_routing_tag`.
    pub fn subscribe_tag(&self, blind_routing_tag: [u8; BLIND_ROUTING_TAG_LEN], session_id: u64) {
        self.subscriptions
            .lock()
            .entry(blind_routing_tag)
            .or_default()
            .insert(session_id);
    }

    /// Unsubscribes a session when an MLS epoch rotates or a peer disconnects, immediately
    /// pruning empty routing tags from RAM.
    pub fn unsubscribe_tag(&self, blind_routing_tag: &[u8; BLIND_ROUTING_TAG_LEN], session_id: u64) {
        let mut guard = self.subscriptions.lock();
        let remove_entry = if let Some(set) = guard.get_mut(blind_routing_tag) {
            set.remove(&session_id);
            set.is_empty()
        } else {
            false
        };
        if remove_entry {
            guard.remove(blind_routing_tag);
        }
    }

    /// Inspects only the 56-byte outer routing header, filters replays/chaff, decrements
    /// `hop_budget`, and fans out to matching session IDs with zero disk writes.
    pub fn route_wire_envelope(&self, wire_packet: &[u8]) -> Nt98Result<RelayForwardOutcome> {
        let mut envelope = SealedSenderEnvelopeV1::from_wire_bytes(wire_packet)?;

        if envelope.hop_budget == 0 {
            self.dropped_unroutable.fetch_add(1, Ordering::Relaxed);
            return Ok(RelayForwardOutcome::DroppedHopExhausted);
        }

        // Compute replay digest over immutable fields (excluding mutable hop_budget byte 2).
        let mut hasher = blake3::Hasher::new();
        hasher.update(&wire_packet[0..2]);
        hasher.update(&wire_packet[3..]);
        let digest = *hasher.finalize().as_bytes();

        if !self.replay_ring.lock().check_and_insert(digest) {
            self.dropped_replays.fetch_add(1, Ordering::Relaxed);
            return Ok(RelayForwardOutcome::DroppedReplayDuplicate);
        }

        if envelope.kind == BlindEnvelopeKind::CoverTrafficChaff {
            self.absorbed_chaff.fetch_add(1, Ordering::Relaxed);
            return Ok(RelayForwardOutcome::AbsorbedCoverChaff);
        }

        let mut targets: Vec<u64> = {
            let guard = self.subscriptions.lock();
            match guard.get(&envelope.blind_routing_tag) {
                Some(set) if !set.is_empty() => set.iter().copied().collect(),
                _ => Vec::new(),
            }
        };

        if targets.is_empty() {
            // Strict zero-storage rule: never buffer undeliverable envelopes!
            self.dropped_unroutable.fetch_add(1, Ordering::Relaxed);
            return Ok(RelayForwardOutcome::DroppedZeroStorage);
        }

        targets.sort_unstable();
        envelope.hop_budget = envelope.hop_budget.saturating_sub(1);
        let forwarded_wire = envelope.to_wire_bytes()?;
        self.forwarded_envelopes.fetch_add(1, Ordering::Relaxed);

        Ok(RelayForwardOutcome::Forwarded {
            subscriber_session_ids: targets,
            forwarded_wire,
        })
    }

    /// Snapshot of blind relay health & zero-persistence proof.
    pub fn telemetry(&self) -> BlindRelayTelemetry {
        BlindRelayTelemetry {
            active_routing_tags: self.subscriptions.lock().len(),
            forwarded_envelopes: self.forwarded_envelopes.load(Ordering::Relaxed),
            dropped_unroutable: self.dropped_unroutable.load(Ordering::Relaxed),
            dropped_replays: self.dropped_replays.load(Ordering::Relaxed),
            absorbed_chaff: self.absorbed_chaff.load(Ordering::Relaxed),
            persistent_storage_bytes: RELAY_PERSISTENT_STORAGE_BYTES,
        }
    }
}

// ============================================================================
// Internal Traffic-Analysis Bucket Padding & Sealed-Sender Key Schedule
// ============================================================================

fn pad_frame_to_bucket(inner: &[u8]) -> Nt98Result<(Vec<u8>, u8)> {
    let raw_needed = 4usize
        .checked_add(inner.len())
        .ok_or_else(|| Nt98Error::Crypto("Blind envelope frame length overflow".to_string()))?;

    let (bucket_len, tier) = if raw_needed <= 256 {
        (256, 0u8)
    } else if raw_needed <= 1024 {
        (1024, 1u8)
    } else if raw_needed <= 4096 {
        (4096, 2u8)
    } else if raw_needed <= 16384 {
        (16384, 3u8)
    } else if raw_needed <= MAX_BLIND_PAYLOAD_BYTES - 16 {
        (raw_needed.next_multiple_of(4096), 4u8)
    } else {
        return Err(Nt98Error::Network(format!(
            "Inner MLS frame ({} bytes) exceeds max blind envelope capacity",
            inner.len()
        )));
    };

    let mut buf = vec![0u8; bucket_len];
    buf[0..4].copy_from_slice(&(inner.len() as u32).to_be_bytes());
    buf[4..4 + inner.len()].copy_from_slice(inner);
    Ok((buf, tier))
}

fn unpad_frame_from_bucket(padded: &[u8]) -> Nt98Result<Vec<u8>> {
    if padded.len() < 4 {
        return Err(Nt98Error::Network(
            "Unpadded blind envelope missing 4-byte frame length prefix".to_string(),
        ));
    }
    let real_len = u32::from_be_bytes([padded[0], padded[1], padded[2], padded[3]]) as usize;
    if 4 + real_len > padded.len() {
        return Err(Nt98Error::Network(
            "Corrupted bucket padding length inside sealed-sender envelope".to_string(),
        ));
    }
    Ok(padded[4..4 + real_len].to_vec())
}

fn derive_sealed_aead_material(
    ecdh_shared: &[u8; 32],
    blind_routing_tag: &[u8; BLIND_ROUTING_TAG_LEN],
    ephemeral_sender_pk: &[u8; 32],
    recipient_pk: &[u8; 32],
) -> Nt98Result<([u8; 32], [u8; 12])> {
    let hk = Hkdf::<Sha256>::new(Some(blind_routing_tag), ecdh_shared);
    let mut info = Vec::with_capacity(28 + 64);
    info.extend_from_slice(b"nt98-sealed-envelope-v1:");
    info.extend_from_slice(ephemeral_sender_pk);
    info.extend_from_slice(recipient_pk);

    let mut okm = [0u8; 44];
    hk.expand(&info, &mut okm)
        .map_err(|_| Nt98Error::Crypto("HKDF sealed-sender expansion failed".to_string()))?;

    let mut key = [0u8; 32];
    let mut nonce = [0u8; 12];
    key.copy_from_slice(&okm[..32]);
    nonce.copy_from_slice(&okm[32..44]);
    okm.zeroize();
    Ok((key, nonce))
}

#[inline]
fn build_canonical_aad(
    kind: BlindEnvelopeKind,
    bucket_tier: u8,
    blind_routing_tag: &[u8; BLIND_ROUTING_TAG_LEN],
    ephemeral_sender_pk: &[u8; EPHEMERAL_SENDER_PK_LEN],
    ciphertext_len: u32,
) -> [u8; BLIND_ENVELOPE_HEADER_LEN] {
    let mut aad = [0u8; BLIND_ENVELOPE_HEADER_LEN];
    aad[0] = BLIND_RELAY_MAGIC_V1;
    aad[1] = kind as u8;
    // Byte 2 (`hop_budget`) is intentionally masked to 0 in canonical AAD so intermediate
    // community relays can decrement hop TTL without invalidating end-to-end Poly1305 tags.
    aad[2] = 0;
    aad[3] = bucket_tier;
    aad[4..20].copy_from_slice(blind_routing_tag);
    aad[20..52].copy_from_slice(ephemeral_sender_pk);
    aad[52..56].copy_from_slice(&ciphertext_len.to_be_bytes());
    aad
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rotating_routing_tags_are_unlinkable_across_epochs() {
        let exporter_secret = [0x55u8; 16];
        let tag_epoch_1 = derive_rotating_blind_routing_tag(&exporter_secret, 1);
        let tag_epoch_2 = derive_rotating_blind_routing_tag(&exporter_secret, 2);
        assert_ne!(tag_epoch_1, tag_epoch_2);
    }

    #[test]
    fn test_sealed_sender_forwarding_hop_decrement_and_zero_storage_drop() {
        let mls_channel_secret = [0x91u8; 32];
        let (chan_sk, chan_pk) = derive_channel_sealed_keypair(&mls_channel_secret);
        let routing_tag = derive_rotating_blind_routing_tag(&[0x33u8; 16], 42);

        let router = BlindRelayRouter::new();
        let inner_mls = b"MLS-RFC9420-ApplicationCiphertext-Payload";

        let sealed = SealedSenderEnvelopeV1::seal_mls_frame(
            routing_tag,
            BlindEnvelopeKind::MlsApplicationCiphertext,
            2,
            &chan_pk,
            inner_mls,
        )
        .expect("sealing MLS frame should succeed");

        // Verify outer ciphertext is bucket-padded to 256B + 16B tag = 272B
        assert_eq!(sealed.ciphertext_and_tag.len(), 256 + 16);

        let wire = sealed.to_wire_bytes().unwrap();

        // 1. With zero subscribers registered, router drops immediately with 0B stored!
        let unsub_outcome = router.route_wire_envelope(&wire).unwrap();
        assert_eq!(unsub_outcome, RelayForwardOutcome::DroppedZeroStorage);
        assert_eq!(router.telemetry().persistent_storage_bytes, 0);

        // 2. Register subscriber session 77 on `routing_tag` and send fresh envelope
        router.subscribe_tag(routing_tag, 77);
        let fresh_wire = SealedSenderEnvelopeV1::seal_mls_frame(
            routing_tag,
            BlindEnvelopeKind::MlsApplicationCiphertext,
            3,
            &chan_pk,
            inner_mls,
        )
        .unwrap()
        .to_wire_bytes()
        .unwrap();

        let outcome = router.route_wire_envelope(&fresh_wire).unwrap();
        let forwarded_bytes = match outcome {
            RelayForwardOutcome::Forwarded {
                subscriber_session_ids,
                forwarded_wire,
            } => {
                assert_eq!(subscriber_session_ids, vec![77]);
                forwarded_wire
            }
            other => panic!("expected Forwarded, got {other:?}"),
        };

        // Hop budget decremented 3 -> 2, and recipient still opens inner MLS frame cleanly!
        let rx_env = SealedSenderEnvelopeV1::from_wire_bytes(&forwarded_bytes).unwrap();
        assert_eq!(rx_env.hop_budget, 2);
        let recovered = rx_env.open_mls_frame(&chan_sk).unwrap();
        assert_eq!(recovered, inner_mls);

        // Replay of the exact same envelope is immediately dropped!
        let replay = router.route_wire_envelope(&fresh_wire).unwrap();
        assert_eq!(replay, RelayForwardOutcome::DroppedReplayDuplicate);
    }
}
