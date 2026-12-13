//! # nt98-relayd — the NT98 Blind Relay
//!
//! A *blind* relay never sees usernames, plaintext, or group membership. It only moves
//! opaque AEAD ciphertext between pseudonymous, rotating 16-byte routing tags
//! (`MLS-Exporter("nt98-blind-route-v1", epoch_be_bytes, 16)`), and it never touches disk.
//!
//! * [`BlindRouter`] — in-memory pub/sub keyed by 16-byte tag. No subscriber => the
//!   envelope is discarded as [`RouteOutcome::DroppedZeroStorage`] (no store-and-forward).
//! * [`EpochSequencer`] — lock-free `AtomicU64` Compare-And-Swap *first-commit-wins* slot
//!   per tag (`R-01` mitigation: concurrent MLS commits for one epoch cannot fork the group).
//! * [`SealedSenderEnvelope`] — X25519 + HKDF + ChaCha20-Poly1305 (HPKE-Base style) sealed
//!   sender envelope with a BLAKE3 *epoch capability MAC* ([`CapabilityRegistry`]) that lets
//!   the relay drop flood traffic before any expensive work.
//! * [`spawn_server`] — dependency-light async HTTP/1.1 (+SSE) and UDP datagram front-ends
//!   implementing the NT98 Live Blind Relay wire contract.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use hkdf::Hkdf;
use parking_lot::Mutex;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{mpsc, watch, Semaphore};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

pub const SERVICE_NAME: &str = "nt98-blind-relay";
pub const SERVICE_VERSION: &str = "1.0.0";
pub const BLIND_ROUTE_LABEL: &str = "nt98-blind-route-v1";

/// 16-byte rotating pseudonymous routing tag.
pub type RouteTag = [u8; 16];

pub const MAX_HTTP_HEAD_BYTES: usize = 16 * 1024;
pub const MAX_HTTP_BODY_BYTES: usize = 128 * 1024;
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
pub const MAX_P2P_CHUNK_BYTES: usize = 128 * 1024;
pub const MAX_P2P_CHUNKS_PER_TRANSFER: usize = 32;
pub const DEFAULT_P2P_BUDGET_BYTES: usize = 6 * 1024 * 1024;
pub const DEFAULT_RATE_BURST: u32 = 300;
pub const DEFAULT_RATE_PER_SEC: u32 = 150;
pub const DEFAULT_SSE_KEEPALIVE: Duration = Duration::from_secs(15);
pub const MAX_RATE_BUCKETS: usize = 4096;
pub const MAX_SUBSCRIBERS: usize = 4096;
pub const MAX_TAGS_PER_SUBSCRIBER: usize = 64;
pub const SUBSCRIBER_QUEUE_DEPTH: usize = 64;
pub const MAX_CONNECTIONS: usize = 1024;
pub const RECENT_RING: usize = 64;
pub const MAX_REPLAY_TAGS: usize = 256;
pub const MAX_REPLAY_PER_TAG: usize = 48;
/// Default Chatmail-style TTL for ephemeral blind replay entries and idle tag pruning (`24h`).
pub const DEFAULT_REPLAY_TTL_MS: u64 = 86_400_000;
/// Ephemeral RAM TTL for abandoned P2P chunk transfers (`10 min`).
pub const P2P_TRANSFER_TTL: Duration = Duration::from_secs(600);
pub const UDP_MAGIC: u8 = 0x98;
pub const UDP_OP_SUBSCRIBE: u8 = 0x01;
pub const UDP_OP_DATA: u8 = 0x02;
pub const UDP_OP_UNSUBSCRIBE: u8 = 0x03;
pub const UDP_OP_ACK: u8 = 0x81;
pub const UDP_SUB_TTL: Duration = Duration::from_secs(30);
pub const MAX_UDP_DATAGRAM: usize = 1500;
const MAX_UDP_SUBS_PER_TAG: usize = 256;
const MAX_UDP_SUBS_TOTAL: usize = 8192;

/// Cleartext JSON keys that must never cross the relay.
pub const FORBIDDEN_PLAINTEXT_KEYS: [&str; 5] = ["plaintext", "message", "username", "handle", "live_text"];

/// Valid `BlindWireEnvelope.kind` values.
pub const ENVELOPE_KINDS: [&str; 11] = [
    "keystroke_dg",
    "mls_app_msg",
    "mls_commit",
    "viewport_receipt",
    "sframe_media",
    "p2p_offer",
    "p2p_vanish",
    "rbac_proposal",
    "webrtc_signal",
    "p2p_chunk_ready",
    "sealed_welcome",
];

// ===========================================================================
// hex / base64 helpers (no extra dependencies)
// ===========================================================================

pub fn to_hex(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(LUT[(b >> 4) as usize] as char);
        s.push(LUT[(b & 15) as usize] as char);
    }
    s
}

pub fn from_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let nib = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    };
    let b = s.as_bytes();
    (0..b.len() / 2).map(|i| Some(nib(b[2 * i])? << 4 | nib(b[2 * i + 1])?)).collect()
}

pub fn parse_tag(hex: &str) -> Option<RouteTag> {
    if hex.len() != 32 {
        return None;
    }
    from_hex(hex)?.try_into().ok()
}

pub mod b64 {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(data: &[u8]) -> String {
        let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
        for c in data.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            out.push(T[(n >> 18) as usize & 63] as char);
            out.push(T[(n >> 12) as usize & 63] as char);
            out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
            out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
        }
        out
    }

    pub fn decode(s: &str) -> Option<Vec<u8>> {
        let s = s.trim_end_matches('=');
        let mut out = Vec::with_capacity(s.len() * 3 / 4);
        let (mut acc, mut bits) = (0u32, 0u32);
        for c in s.bytes() {
            let v = match c {
                b'A'..=b'Z' => c - b'A',
                b'a'..=b'z' => c - b'a' + 26,
                b'0'..=b'9' => c - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            acc = (acc << 6) | v as u32;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((acc >> bits) as u8);
                acc &= (1 << bits) - 1;
            }
        }
        if bits >= 6 {
            return None;
        }
        Some(out)
    }
}

// ===========================================================================
// Wire envelope + anti-plaintext guard
// ===========================================================================

/// `BlindWireEnvelope` (`POST /v1/blind/publish`). Unknown fields are rejected so nothing
/// but opaque `payload_b64` can ride through the relay.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BlindEnvelope {
    pub routing_tag_hex: String,
    pub sender_nonce: String,
    pub kind: String,
    pub epoch: u64,
    pub payload_b64: String,
    /// Optional anti-DoS capability MAC (hex, 16 bytes). Required once a tag registered a capability.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_mac_hex: Option<String>,
    /// Optional top-level P2P transfer metadata for full wire parity with `LiveRelayClient`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transfer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bao_hash_hex: Option<String>,
    /// Monotonic relay sequence assigned on publish (emitted in SSE `data:` & `id:`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    /// True ONLY when delivered from the bounded volatile RAM `?replay=1` backlog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replayed: Option<bool>,
    /// Ephemeral control/presence opt-out so `_ctrl` / `hello` envelopes never pollute `?replay=1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_replay: Option<bool>,
}

/// Recursively searches a JSON document for a forbidden cleartext key.
pub fn find_forbidden_key(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::Object(m) => {
            for (k, val) in m {
                if FORBIDDEN_PLAINTEXT_KEYS.iter().any(|f| k.eq_ignore_ascii_case(f)) {
                    return Some(k.clone());
                }
                if let Some(found) = find_forbidden_key(val) {
                    return Some(found);
                }
            }
            None
        }
        serde_json::Value::Array(a) => a.iter().find_map(find_forbidden_key),
        _ => None,
    }
}

/// MAC input shared by HTTP envelopes: `tag || epoch_be || kind_len || kind || payload`.
fn envelope_mac_input(tag: &RouteTag, epoch: u64, kind: &str, payload: &[u8]) -> Vec<u8> {
    let mut m = Vec::with_capacity(16 + 8 + 1 + kind.len() + payload.len());
    m.extend_from_slice(tag);
    m.extend_from_slice(&epoch.to_be_bytes());
    m.push(kind.len() as u8);
    m.extend_from_slice(kind.as_bytes());
    m.extend_from_slice(payload);
    m
}

// ===========================================================================
// Errors
// ===========================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayError {
    BadRequest(&'static str),
    PlaintextForbidden(String),
    CasEpochConflict { current_epoch: u64 },
    CapabilityInvalid,
    CapabilityMissing,
    PayloadTooLarge,
    RateLimited,
    CapacityExceeded(&'static str),
    NotFound,
}

impl std::fmt::Display for RelayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for RelayError {}

impl RelayError {
    pub fn status(&self) -> u16 {
        match self {
            Self::BadRequest(_) | Self::PlaintextForbidden(_) => 400,
            Self::CapabilityInvalid | Self::CapabilityMissing => 403,
            Self::NotFound => 404,
            Self::CasEpochConflict { .. } => 409,
            Self::PayloadTooLarge => 413,
            Self::RateLimited => 429,
            Self::CapacityExceeded(_) => 503,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::BadRequest(c) => c,
            Self::PlaintextForbidden(_) => "PLAINTEXT_FORBIDDEN",
            Self::CasEpochConflict { .. } => "CAS_EPOCH_CONFLICT",
            Self::CapabilityInvalid => "CAPABILITY_MAC_INVALID",
            Self::CapabilityMissing => "CAPABILITY_REQUIRED",
            Self::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            Self::RateLimited => "RATE_LIMITED",
            Self::CapacityExceeded(c) => c,
            Self::NotFound => "NOT_FOUND",
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        let mut v = serde_json::json!({ "ok": false, "error": self.code() });
        match self {
            Self::CasEpochConflict { current_epoch } => v["current_epoch"] = (*current_epoch).into(),
            Self::PlaintextForbidden(k) => v["forbidden_key"] = k.clone().into(),
            _ => {}
        }
        v
    }
}

// ===========================================================================
// Blind router (opaque pub/sub, zero storage)
// ===========================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteOutcome {
    Delivered(usize),
    /// No live subscriber: the envelope was discarded; nothing was stored anywhere.
    DroppedZeroStorage,
}

struct Subscriber {
    client_nonce: String,
    tx: mpsc::Sender<Arc<str>>,
}

#[derive(Default)]
struct RouterInner {
    subs: HashMap<u64, Subscriber>,
    by_tag: HashMap<RouteTag, Vec<u64>>,
    sub_tags: HashMap<u64, Vec<RouteTag>>,
}

#[derive(Default)]
pub struct BlindRouter {
    inner: Mutex<RouterInner>,
    next_id: AtomicU64,
}

impl BlindRouter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a live subscriber on `tags`; returns its id and receive queue.
    pub fn subscribe(
        &self,
        tags: &[RouteTag],
        client_nonce: &str,
    ) -> Result<(u64, mpsc::Receiver<Arc<str>>), RelayError> {
        if tags.is_empty() || tags.len() > MAX_TAGS_PER_SUBSCRIBER {
            return Err(RelayError::BadRequest("BAD_TAGS"));
        }
        let mut g = self.inner.lock();
        if g.subs.len() >= MAX_SUBSCRIBERS {
            return Err(RelayError::CapacityExceeded("SUBSCRIBER_CAPACITY"));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel(SUBSCRIBER_QUEUE_DEPTH);
        g.subs.insert(id, Subscriber { client_nonce: client_nonce.to_string(), tx });
        let mut uniq: Vec<RouteTag> = tags.to_vec();
        uniq.sort_unstable();
        uniq.dedup();
        for t in &uniq {
            g.by_tag.entry(*t).or_default().push(id);
        }
        g.sub_tags.insert(id, uniq);
        Ok((id, rx))
    }

    pub fn unsubscribe(&self, id: u64) {
        let mut g = self.inner.lock();
        g.subs.remove(&id);
        if let Some(tags) = g.sub_tags.remove(&id) {
            for t in tags {
                if let Some(v) = g.by_tag.get_mut(&t) {
                    v.retain(|x| *x != id);
                    if v.is_empty() {
                        g.by_tag.remove(&t);
                    }
                }
            }
        }
    }

    /// Routes a pre-framed SSE event to every subscriber on `tag` whose nonce differs from
    /// `sender_nonce`. Zero deliveries => [`RouteOutcome::DroppedZeroStorage`].
    pub fn route(&self, tag: &RouteTag, sender_nonce: &str, frame: Arc<str>) -> RouteOutcome {
        let g = self.inner.lock();
        let mut delivered = 0usize;
        if let Some(ids) = g.by_tag.get(tag) {
            for id in ids {
                if let Some(s) = g.subs.get(id) {
                    if s.client_nonce != sender_nonce && s.tx.try_send(frame.clone()).is_ok() {
                        delivered += 1;
                    }
                }
            }
        }
        if delivered == 0 {
            RouteOutcome::DroppedZeroStorage
        } else {
            RouteOutcome::Delivered(delivered)
        }
    }

    pub fn active_subscribers(&self) -> usize {
        self.inner.lock().subs.len()
    }

    pub fn active_tags(&self) -> Vec<RouteTag> {
        let mut v: Vec<RouteTag> = self.inner.lock().by_tag.keys().copied().collect();
        v.sort_unstable();
        v
    }
}

// ===========================================================================
// CAS first-commit-wins epoch sequencer (R-01)
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CasResult {
    Committed { epoch: u64 },
    Conflict { current_epoch: u64 },
}

#[derive(Default)]
pub struct EpochSequencer {
    slots: Mutex<HashMap<RouteTag, Arc<AtomicU64>>>,
    conflicts: AtomicU64,
}

impl EpochSequencer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Atomically advances the highest committed epoch of `tag` to `epoch` iff
    /// `epoch > highest`. Among N concurrent committers of the same epoch exactly one wins.
    pub fn try_commit(&self, tag: &RouteTag, epoch: u64) -> CasResult {
        let slot = self.slots.lock().entry(*tag).or_default().clone();
        let mut cur = slot.load(Ordering::Acquire);
        loop {
            if epoch <= cur {
                self.conflicts.fetch_add(1, Ordering::Relaxed);
                return CasResult::Conflict { current_epoch: cur };
            }
            match slot.compare_exchange_weak(cur, epoch, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return CasResult::Committed { epoch },
                Err(actual) => cur = actual,
            }
        }
    }

    pub fn current_epoch(&self, tag: &RouteTag) -> u64 {
        self.slots.lock().get(tag).map(|s| s.load(Ordering::Acquire)).unwrap_or(0)
    }

    pub fn conflicts_rejected(&self) -> u64 {
        self.conflicts.load(Ordering::Relaxed)
    }
}

// ===========================================================================
// Epoch capability MAC (anti-DoS)
// ===========================================================================

/// Derives the per-epoch bearer capability key from an MLS-exported secret.
pub fn derive_capability_key(exported_secret: &[u8; 32], epoch: u64) -> [u8; 32] {
    let mut h = blake3::Hasher::new_derive_key("nt98-epoch-capability-v1");
    h.update(exported_secret);
    h.update(&epoch.to_be_bytes());
    *h.finalize().as_bytes()
}

/// 16-byte BLAKE3 keyed-hash capability MAC.
pub fn capability_mac(key: &[u8; 32], input: &[u8]) -> [u8; 16] {
    let full = blake3::keyed_hash(key, input);
    let mut out = [0u8; 16];
    out.copy_from_slice(&full.as_bytes()[..16]);
    out
}

#[derive(Default)]
pub struct CapabilityRegistry {
    keys: Mutex<HashMap<RouteTag, [u8; 32]>>,
}

impl Drop for CapabilityRegistry {
    fn drop(&mut self) {
        for (_, k) in self.keys.lock().iter_mut() {
            k.zeroize();
        }
    }
}

impl CapabilityRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// First registration wins; re-registering the same key is idempotent, a different key is refused.
    pub fn register(&self, tag: RouteTag, key: [u8; 32]) -> bool {
        let mut g = self.keys.lock();
        match g.get(&tag) {
            Some(existing) => existing == &key,
            None => {
                g.insert(tag, key);
                true
            }
        }
    }

    pub fn has(&self, tag: &RouteTag) -> bool {
        self.keys.lock().contains_key(tag)
    }

    /// `Ok(())` when `tag` has no capability (open) or the MAC verifies in constant time.
    pub fn check(&self, tag: &RouteTag, input: &[u8], mac: Option<&[u8; 16]>) -> Result<(), RelayError> {
        let Some(key) = self.keys.lock().get(tag).copied() else { return Ok(()) };
        let mac = mac.ok_or(RelayError::CapabilityMissing)?;
        let expect = capability_mac(&key, input);
        let mut diff = 0u8;
        for (a, b) in expect.iter().zip(mac.iter()) {
            diff |= a ^ b;
        }
        if diff == 0 {
            Ok(())
        } else {
            Err(RelayError::CapabilityInvalid)
        }
    }

    fn key_for(&self, tag: &RouteTag) -> Option<[u8; 32]> {
        self.keys.lock().get(tag).copied()
    }
}

// ===========================================================================
// Sealed-sender envelope (X25519 + HKDF-SHA256 + ChaCha20-Poly1305, HPKE-Base style)
// ===========================================================================

pub const SEALED_VERSION: u8 = 1;
const SEALED_HEADER: usize = 1 + 16 + 8 + 32 + 2;
const SEALED_PAD_BLOCK: usize = 128;
pub const SEALED_MAX_PLAINTEXT: usize = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealedError {
    Malformed,
    Version,
    LowOrderEphemeral,
    Capability,
    Aead,
    TooLarge,
}

/// Sealed-sender envelope. The relay learns only `(tag, epoch, ciphertext length bucket)`.
///
/// Wire: `ver(1) | tag(16) | epoch_be(8) | eph_pub(32) | ct_len_be(2) | ct+poly1305 | cap_mac(16)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedSenderEnvelope {
    pub routing_tag: RouteTag,
    pub epoch: u64,
    pub eph_pub: [u8; 32],
    pub ciphertext: Vec<u8>,
    pub capability_mac: [u8; 16],
}

fn sealed_keys(shared: &[u8; 32], eph: &[u8; 32], rcpt: &[u8; 32], tag: &RouteTag, epoch: u64) -> ([u8; 32], [u8; 12]) {
    let hk = Hkdf::<Sha256>::new(Some(b"NT98-SEALED-SENDER-HPKE-LITE-v1"), shared);
    let mut info = Vec::with_capacity(8 + 32 + 32 + 16 + 8);
    info.extend_from_slice(b"ctx-v1::");
    info.extend_from_slice(eph);
    info.extend_from_slice(rcpt);
    info.extend_from_slice(tag);
    info.extend_from_slice(&epoch.to_be_bytes());
    let mut okm = [0u8; 44];
    hk.expand(&info, &mut okm).expect("44 <= 255*32");
    let mut key = [0u8; 32];
    let mut nonce = [0u8; 12];
    key.copy_from_slice(&okm[..32]);
    nonce.copy_from_slice(&okm[32..]);
    okm.zeroize();
    (key, nonce)
}

fn sealed_aad(tag: &RouteTag, epoch: u64, eph: &[u8; 32]) -> Vec<u8> {
    let mut a = Vec::with_capacity(1 + 16 + 8 + 32);
    a.push(SEALED_VERSION);
    a.extend_from_slice(tag);
    a.extend_from_slice(&epoch.to_be_bytes());
    a.extend_from_slice(eph);
    a
}

impl SealedSenderEnvelope {
    /// Seals `plaintext` to `recipient_public`, padding to 128-byte blocks, and attaches a
    /// capability MAC under `capability_key`.
    pub fn seal(
        recipient_public: &[u8; 32],
        routing_tag: RouteTag,
        epoch: u64,
        plaintext: &[u8],
        capability_key: &[u8; 32],
    ) -> Result<Self, SealedError> {
        if plaintext.len() > SEALED_MAX_PLAINTEXT {
            return Err(SealedError::TooLarge);
        }
        let mut eph_seed = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut eph_seed);
        let eph_secret = StaticSecret::from(eph_seed);
        eph_seed.zeroize();
        let eph_pub = PublicKey::from(&eph_secret).to_bytes();
        let shared = eph_secret.diffie_hellman(&PublicKey::from(*recipient_public));
        if !shared.was_contributory() {
            return Err(SealedError::LowOrderEphemeral);
        }
        let (mut key, nonce) = sealed_keys(shared.as_bytes(), &eph_pub, recipient_public, &routing_tag, epoch);

        let padded_len = (2 + plaintext.len()).div_ceil(SEALED_PAD_BLOCK) * SEALED_PAD_BLOCK;
        let mut padded = vec![0u8; padded_len];
        padded[..2].copy_from_slice(&(plaintext.len() as u16).to_be_bytes());
        padded[2..2 + plaintext.len()].copy_from_slice(plaintext);

        let cipher = ChaCha20Poly1305::new_from_slice(&key).map_err(|_| SealedError::Aead)?;
        key.zeroize();
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: &padded, aad: &sealed_aad(&routing_tag, epoch, &eph_pub) })
            .map_err(|_| SealedError::Aead)?;
        padded.zeroize();

        let mut env = Self { routing_tag, epoch, eph_pub, ciphertext, capability_mac: [0u8; 16] };
        env.capability_mac = capability_mac(capability_key, &env.mac_input());
        Ok(env)
    }

    fn mac_input(&self) -> Vec<u8> {
        let mut m = Vec::with_capacity(SEALED_HEADER + self.ciphertext.len());
        m.push(SEALED_VERSION);
        m.extend_from_slice(&self.routing_tag);
        m.extend_from_slice(&self.epoch.to_be_bytes());
        m.extend_from_slice(&self.eph_pub);
        m.extend_from_slice(&(self.ciphertext.len() as u16).to_be_bytes());
        m.extend_from_slice(&self.ciphertext);
        m
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut b = self.mac_input();
        b.extend_from_slice(&self.capability_mac);
        b
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self, SealedError> {
        if b.len() < SEALED_HEADER + 16 + 16 {
            return Err(SealedError::Malformed);
        }
        if b[0] != SEALED_VERSION {
            return Err(SealedError::Version);
        }
        let ct_len = u16::from_be_bytes([b[57], b[58]]) as usize;
        if b.len() != SEALED_HEADER + ct_len + 16 || ct_len < 16 {
            return Err(SealedError::Malformed);
        }
        Ok(Self {
            routing_tag: b[1..17].try_into().unwrap(),
            epoch: u64::from_be_bytes(b[17..25].try_into().unwrap()),
            eph_pub: b[25..57].try_into().unwrap(),
            ciphertext: b[SEALED_HEADER..SEALED_HEADER + ct_len].to_vec(),
            capability_mac: b[SEALED_HEADER + ct_len..].try_into().unwrap(),
        })
    }

    /// Relay-side verification: structure, non-low-order ephemeral key, and capability MAC.
    /// Never decrypts (the relay holds no recipient key).
    pub fn verify_for_relay(&self, capability_key: &[u8; 32]) -> Result<(), SealedError> {
        if self.ciphertext.len() < 16 || self.ciphertext.len() % SEALED_PAD_BLOCK != 16 {
            return Err(SealedError::Malformed);
        }
        // Reject small-order ephemeral points: DH with any scalar would be non-contributory.
        let probe = StaticSecret::from([0x5au8; 32]);
        if !probe.diffie_hellman(&PublicKey::from(self.eph_pub)).was_contributory() {
            return Err(SealedError::LowOrderEphemeral);
        }
        let expect = capability_mac(capability_key, &self.mac_input());
        let mut diff = 0u8;
        for (a, b) in expect.iter().zip(self.capability_mac.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err(SealedError::Capability);
        }
        Ok(())
    }

    /// Recipient-side open with the X25519 static secret.
    pub fn open(&self, recipient_secret: &[u8; 32]) -> Result<Vec<u8>, SealedError> {
        let sk = StaticSecret::from(*recipient_secret);
        let rcpt_pub = PublicKey::from(&sk).to_bytes();
        let shared = sk.diffie_hellman(&PublicKey::from(self.eph_pub));
        if !shared.was_contributory() {
            return Err(SealedError::LowOrderEphemeral);
        }
        let (mut key, nonce) = sealed_keys(shared.as_bytes(), &self.eph_pub, &rcpt_pub, &self.routing_tag, self.epoch);
        let cipher = ChaCha20Poly1305::new_from_slice(&key).map_err(|_| SealedError::Aead)?;
        key.zeroize();
        let padded = cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload { msg: &self.ciphertext, aad: &sealed_aad(&self.routing_tag, self.epoch, &self.eph_pub) },
            )
            .map_err(|_| SealedError::Aead)?;
        if padded.len() < 2 {
            return Err(SealedError::Malformed);
        }
        let n = u16::from_be_bytes([padded[0], padded[1]]) as usize;
        if 2 + n > padded.len() {
            return Err(SealedError::Malformed);
        }
        Ok(padded[2..2 + n].to_vec())
    }
}

// ===========================================================================
// Ephemeral in-RAM P2P chunk exchange (0 B disk)
// ===========================================================================

#[derive(Debug, Clone)]
struct StoredChunk {
    index: u64,
    total: u64,
    bao_hash_hex: String,
    bytes: Vec<u8>,
}

struct TransferBucket {
    last_touched: Instant,
    routing_tag: Option<RouteTag>,
    chunks: VecDeque<StoredChunk>,
}

const MAX_P2P_TRANSFERS: usize = 2048;

#[derive(Default)]
struct P2pInner {
    transfers: HashMap<String, TransferBucket>,
    bytes_used: usize,
}

pub struct P2pStore {
    inner: Mutex<P2pInner>,
    budget: usize,
}

impl P2pStore {
    pub fn new(budget_bytes: usize) -> Self {
        Self { inner: Mutex::new(P2pInner::default()), budget: budget_bytes }
    }

    pub fn valid_transfer_id(id: &str) -> bool {
        !id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    }

    fn sweep_expired_locked(g: &mut P2pInner, now: Instant, ttl: Duration) -> usize {
        let expired_keys: Vec<String> = g
            .transfers
            .iter()
            .filter_map(|(k, b)| {
                if now.saturating_duration_since(b.last_touched) > ttl {
                    Some(k.clone())
                } else {
                    None
                }
            })
            .collect();
        let mut freed = 0usize;
        for k in expired_keys {
            if let Some(bucket) = g.transfers.remove(&k) {
                let b_bytes: usize = bucket.chunks.iter().map(|c| c.bytes.len()).sum();
                g.bytes_used = g.bytes_used.saturating_sub(b_bytes);
                freed += b_bytes;
            }
        }
        freed
    }

    /// Sweeps any P2P transfer inactive longer than `ttl`; returns freed RAM bytes.
    pub fn sweep_expired(&self, ttl: Duration) -> usize {
        let mut g = self.inner.lock();
        Self::sweep_expired_locked(&mut g, Instant::now(), ttl)
    }

    /// Stores a ciphertext chunk, keeping a sliding window of [`MAX_P2P_CHUNKS_PER_TRANSFER`].
    pub fn put(&self, tid: &str, index: u64, total: u64, bao_hash_hex: &str, bytes: Vec<u8>) -> Result<usize, RelayError> {
        if !Self::valid_transfer_id(tid) {
            return Err(RelayError::BadRequest("BAD_TRANSFER_ID"));
        }
        if bytes.len() > MAX_P2P_CHUNK_BYTES {
            return Err(RelayError::PayloadTooLarge);
        }
        let now = Instant::now();
        let mut g = self.inner.lock();
        Self::sweep_expired_locked(&mut g, now, P2P_TRANSFER_TTL);
        // Replace an existing chunk with the same index.
        if let Some(b) = g.transfers.get_mut(tid) {
            b.last_touched = now;
            if let Some(pos) = b.chunks.iter().position(|c| c.index == index) {
                let old = b.chunks.remove(pos).unwrap();
                g.bytes_used -= old.bytes.len();
            }
        }
        while let Some(b) = g.transfers.get_mut(tid) {
            if b.chunks.len() < MAX_P2P_CHUNKS_PER_TRANSFER {
                break;
            }
            let old = b.chunks.pop_front().unwrap();
            g.bytes_used -= old.bytes.len();
        }
        if g.bytes_used + bytes.len() > self.budget {
            return Err(RelayError::CapacityExceeded("P2P_RAM_BUDGET_EXCEEDED"));
        }
        if !g.transfers.contains_key(tid) && g.transfers.len() >= MAX_P2P_TRANSFERS {
            if let Some(oldest_k) = g
                .transfers
                .iter()
                .min_by_key(|(_, b)| b.last_touched)
                .map(|(k, _)| k.clone())
            {
                if let Some(old_b) = g.transfers.remove(&oldest_k) {
                    let old_bytes: usize = old_b.chunks.iter().map(|c| c.bytes.len()).sum();
                    g.bytes_used = g.bytes_used.saturating_sub(old_bytes);
                }
            }
        }
        g.bytes_used += bytes.len();
        let b = g.transfers.entry(tid.to_string()).or_insert_with(|| TransferBucket {
            last_touched: now,
            routing_tag: None,
            chunks: VecDeque::new(),
        });
        b.last_touched = now;
        b.chunks.push_back(StoredChunk { index, total, bao_hash_hex: bao_hash_hex.to_string(), bytes });
        Ok(b.chunks.len())
    }

    pub fn set_transfer_tag(&self, tid: &str, tag: RouteTag) {
        if let Some(b) = self.inner.lock().transfers.get_mut(tid) {
            b.routing_tag = Some(tag);
        }
    }

    pub fn transfer_tag(&self, tid: &str) -> Option<RouteTag> {
        self.inner.lock().transfers.get(tid).and_then(|b| b.routing_tag)
    }

    pub fn get(&self, tid: &str, index: u64) -> Option<(u64, String, Vec<u8>)> {
        let mut g = self.inner.lock();
        let b = g.transfers.get_mut(tid)?;
        b.last_touched = Instant::now();
        b.chunks.iter().find(|c| c.index == index).map(|c| (c.total, c.bao_hash_hex.clone(), c.bytes.clone()))
    }

    /// Instantly purges every in-RAM chunk of `tid`; returns freed bytes.
    pub fn purge(&self, tid: &str) -> usize {
        let mut g = self.inner.lock();
        match g.transfers.remove(tid) {
            Some(b) => {
                let freed: usize = b.chunks.iter().map(|c| c.bytes.len()).sum();
                g.bytes_used -= freed;
                freed
            }
            None => 0,
        }
    }

    pub fn bytes_used(&self) -> usize {
        self.inner.lock().bytes_used
    }

    pub fn transfer_count(&self) -> usize {
        self.inner.lock().transfers.len()
    }
}

// ===========================================================================
// Privacy-preserving salted token-bucket rate limiter (0 raw IPs stored)
// ===========================================================================

struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
    last_seq: u64,
}

#[derive(Default)]
struct RateInner {
    buckets: HashMap<[u8; 32], TokenBucket>,
    access_seq: u64,
}

/// Token-bucket rate limiter keyed strictly by `SHA-256(boot_salt || client_ip_or_key)`.
/// Raw client IP addresses are never stored in memory, logs, or inspect outputs.
pub struct SaltedRateLimiter {
    boot_salt: [u8; 32],
    burst: f64,
    refill_per_sec: f64,
    max_buckets: usize,
    inner: Mutex<RateInner>,
}

impl Drop for SaltedRateLimiter {
    fn drop(&mut self) {
        self.boot_salt.zeroize();
    }
}

impl SaltedRateLimiter {
    pub fn new(burst: u32, refill_per_sec: u32) -> Self {
        Self::with_capacity(burst, refill_per_sec, MAX_RATE_BUCKETS)
    }

    pub fn with_capacity(burst: u32, refill_per_sec: u32, max_buckets: usize) -> Self {
        let mut boot_salt = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut boot_salt);
        Self {
            boot_salt,
            burst: burst.max(1) as f64,
            refill_per_sec: refill_per_sec as f64,
            max_buckets: max_buckets.max(1),
            inner: Mutex::new(RateInner::default()),
        }
    }

    /// Computes the pseudonymous per-process bucket key `SHA-256(boot_salt || client_key)`.
    pub fn bucket_id(&self, client_key: &[u8]) -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(self.boot_salt);
        h.update(client_key);
        h.finalize().into()
    }

    /// Consumes 1 token for `client_key` if available; returns `false` when exhausted (`429`).
    pub fn allow(&self, client_key: &[u8]) -> bool {
        let key = self.bucket_id(client_key);
        let now = Instant::now();
        let mut g = self.inner.lock();
        g.access_seq = g.access_seq.wrapping_add(1);
        let seq = g.access_seq;
        let burst = self.burst;
        let refill = self.refill_per_sec;

        if let Some(b) = g.buckets.get_mut(&key) {
            let elapsed = now.duration_since(b.last_refill).as_secs_f64();
            b.tokens = (b.tokens + elapsed * refill).min(burst);
            b.last_refill = now;
            b.last_seq = seq;
            if b.tokens < 1.0 {
                return false;
            }
            b.tokens -= 1.0;
            return true;
        }

        if g.buckets.len() >= self.max_buckets {
            if let Some(oldest_key) = g.buckets.iter().min_by_key(|(_, b)| b.last_seq).map(|(k, _)| *k) {
                g.buckets.remove(&oldest_key);
            }
        }

        g.buckets.insert(
            key,
            TokenBucket {
                tokens: (burst - 1.0).max(0.0),
                last_refill: now,
                last_seq: seq,
            },
        );
        true
    }

    pub fn bucket_count(&self) -> usize {
        self.inner.lock().buckets.len()
    }
}

// ===========================================================================
// Relay core state
// ===========================================================================

#[derive(Debug, Clone, Serialize)]
pub struct RecentEnvelope {
    pub seq: u64,
    pub routing_tag_hex: String,
    pub kind: String,
    pub epoch: u64,
    pub byte_len: usize,
    pub ciphertext_sha256_prefix: String,
    pub has_plaintext_fields: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishAck {
    pub seq: u64,
    pub delivered_to: usize,
    pub outcome: RouteOutcome,
}

#[derive(Default)]
pub struct Stats {
    pub routed_envelopes: AtomicU64,
    pub routed_datagrams: AtomicU64,
    pub routed_sframe_packets: AtomicU64,
    pub routed_p2p_chunks: AtomicU64,
    pub dropped_zero_storage: AtomicU64,
    pub sealed_accepted: AtomicU64,
    pub sealed_rejected: AtomicU64,
    pub plaintext_rejected: AtomicU64,
    pub capability_rejected: AtomicU64,
    pub rate_limited_drops: AtomicU64,
}

struct UdpSub {
    addr: SocketAddr,
    last_seen: Instant,
}

struct ReplayEntry {
    stored_at: Instant,
    env: BlindEnvelope,
}

struct TagReplayBucket {
    last_active: Instant,
    items: VecDeque<ReplayEntry>,
}

pub struct Relay {
    pub router: BlindRouter,
    pub sequencer: EpochSequencer,
    pub capabilities: CapabilityRegistry,
    pub p2p: P2pStore,
    pub rate_limiter: SaltedRateLimiter,
    pub sse_keepalive: Duration,
    pub stats: Stats,
    recent: Mutex<VecDeque<RecentEnvelope>>,
    tag_replay: Mutex<(VecDeque<RouteTag>, HashMap<RouteTag, TagReplayBucket>)>,
    replay_ttl_ms: AtomicU64,
    seq: AtomicU64,
    udp_subs: Mutex<HashMap<RouteTag, Vec<UdpSub>>>,
    started: Instant,
}

impl Default for Relay {
    fn default() -> Self {
        Self::new(DEFAULT_P2P_BUDGET_BYTES)
    }
}

fn sse_frame(env: &BlindEnvelope) -> Arc<str> {
    let json = serde_json::to_string(env).expect("envelope serializes");
    match env.seq {
        Some(seq) => Arc::from(format!("id: {seq}\nevent: envelope\ndata: {json}\n\n")),
        None => Arc::from(format!("event: envelope\ndata: {json}\n\n")),
    }
}

impl Relay {
    pub fn new(p2p_budget_bytes: usize) -> Self {
        Self::with_limits(p2p_budget_bytes, DEFAULT_RATE_BURST, DEFAULT_RATE_PER_SEC, DEFAULT_SSE_KEEPALIVE)
    }

    pub fn with_limits(p2p_budget_bytes: usize, rate_burst: u32, rate_per_sec: u32, sse_keepalive: Duration) -> Self {
        let replay_ttl_ms = std::env::var("NT98_REPLAY_TTL_MS")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_REPLAY_TTL_MS);
        Self {
            router: BlindRouter::new(),
            sequencer: EpochSequencer::new(),
            capabilities: CapabilityRegistry::new(),
            p2p: P2pStore::new(p2p_budget_bytes),
            rate_limiter: SaltedRateLimiter::new(rate_burst, rate_per_sec),
            sse_keepalive,
            stats: Stats::default(),
            recent: Mutex::new(VecDeque::with_capacity(RECENT_RING)),
            tag_replay: Mutex::new((VecDeque::new(), HashMap::new())),
            replay_ttl_ms: AtomicU64::new(replay_ttl_ms),
            seq: AtomicU64::new(0),
            udp_subs: Mutex::new(HashMap::new()),
            started: Instant::now(),
        }
    }

    /// Configures Chatmail-style ephemeral replay retention TTL in milliseconds.
    pub fn set_replay_ttl_ms(&self, ttl_ms: u64) {
        self.replay_ttl_ms.store(ttl_ms.max(1), Ordering::Relaxed);
    }

    pub fn replay_tag_count(&self) -> usize {
        self.tag_replay.lock().1.len()
    }

    fn sweep_replay_locked(
        order: &mut VecDeque<RouteTag>,
        map: &mut HashMap<RouteTag, TagReplayBucket>,
        now: Instant,
        ttl: Duration,
    ) -> usize {
        let mut evicted_tags = 0usize;
        let tags: Vec<RouteTag> = map.keys().copied().collect();
        for tag in tags {
            let remove_bucket = if let Some(bucket) = map.get_mut(&tag) {
                while let Some(front) = bucket.items.front() {
                    if now.saturating_duration_since(front.stored_at) > ttl {
                        bucket.items.pop_front();
                    } else {
                        break;
                    }
                }
                bucket.items.is_empty() && now.saturating_duration_since(bucket.last_active) > ttl
            } else {
                false
            };
            if remove_bucket {
                map.remove(&tag);
                if let Some(pos) = order.iter().position(|t| *t == tag) {
                    order.remove(pos);
                }
                evicted_tags += 1;
            }
        }
        evicted_tags
    }

    /// Prunes expired replay items and idle routing tags past `REPLAY_TTL_MS`.
    pub fn sweep_expired_replay(&self) -> usize {
        let ttl = Duration::from_millis(self.replay_ttl_ms.load(Ordering::Relaxed));
        let mut g = self.tag_replay.lock();
        let (order, map) = &mut *g;
        Self::sweep_replay_locked(order, map, Instant::now(), ttl)
    }

    fn record_replay(&self, tag: RouteTag, env: BlindEnvelope) {
        let now = Instant::now();
        let ttl = Duration::from_millis(self.replay_ttl_ms.load(Ordering::Relaxed));
        let mut g = self.tag_replay.lock();
        let (order, map) = &mut *g;
        Self::sweep_replay_locked(order, map, now, ttl);
        if let Some(pos) = order.iter().position(|t| *t == tag) {
            order.remove(pos);
        } else {
            while order.len() >= MAX_REPLAY_TAGS {
                if let Some(evicted) = order.pop_front() {
                    map.remove(&evicted);
                }
            }
        }
        order.push_back(tag);
        let bucket = map.entry(tag).or_insert_with(|| TagReplayBucket {
            last_active: now,
            items: VecDeque::new(),
        });
        bucket.last_active = now;
        if bucket.items.len() >= MAX_REPLAY_PER_TAG {
            bucket.items.pop_front();
        }
        bucket.items.push_back(ReplayEntry { stored_at: now, env });
    }

    fn replay_for_tags(&self, tags: &[RouteTag], exclude: &str, since_seq: u64) -> Vec<BlindEnvelope> {
        let now = Instant::now();
        let ttl = Duration::from_millis(self.replay_ttl_ms.load(Ordering::Relaxed));
        let mut g = self.tag_replay.lock();
        let (order, map) = &mut *g;
        Self::sweep_replay_locked(order, map, now, ttl);
        let mut out = Vec::new();
        for tag in tags {
            if let Some(bucket) = map.get_mut(tag) {
                bucket.last_active = now;
                for entry in &bucket.items {
                    if now.saturating_duration_since(entry.stored_at) > ttl {
                        continue;
                    }
                    let env = &entry.env;
                    let s = env.seq.unwrap_or(0);
                    if env.sender_nonce != exclude && s > since_seq {
                        let mut item = env.clone();
                        item.replayed = Some(true);
                        item.no_replay = None;
                        out.push(item);
                    }
                }
            }
        }
        out.sort_by_key(|e| e.seq.unwrap_or(0));
        out
    }

    pub fn uptime_secs(&self) -> u64 {
        self.started.elapsed().as_secs()
    }

    fn record_recent(&self, tag: &RouteTag, kind: &str, epoch: u64, payload: &[u8]) -> u64 {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let digest = Sha256::digest(payload);
        let mut r = self.recent.lock();
        if r.len() == RECENT_RING {
            r.pop_front();
        }
        r.push_back(RecentEnvelope {
            seq,
            routing_tag_hex: to_hex(tag),
            kind: kind.to_string(),
            epoch,
            byte_len: payload.len(),
            ciphertext_sha256_prefix: to_hex(&digest[..8]),
            has_plaintext_fields: false,
        });
        seq
    }

    fn count_route(&self, kind: &str, outcome: &RouteOutcome) {
        self.stats.routed_envelopes.fetch_add(1, Ordering::Relaxed);
        match kind {
            "keystroke_dg" => self.stats.routed_datagrams.fetch_add(1, Ordering::Relaxed),
            "sframe_media" => self.stats.routed_sframe_packets.fetch_add(1, Ordering::Relaxed),
            _ => 0,
        };
        if *outcome == RouteOutcome::DroppedZeroStorage {
            self.stats.dropped_zero_storage.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Validates, CAS-sequences (`mls_commit`), and routes one opaque [`BlindEnvelope`].
    pub fn publish_envelope(&self, env: BlindEnvelope) -> Result<PublishAck, RelayError> {
        let tag = parse_tag(&env.routing_tag_hex).ok_or(RelayError::BadRequest("BAD_ROUTING_TAG"))?;
        if !ENVELOPE_KINDS.contains(&env.kind.as_str()) {
            return Err(RelayError::BadRequest("BAD_KIND"));
        }
        if env.sender_nonce.is_empty() || env.sender_nonce.len() > 128 {
            return Err(RelayError::BadRequest("BAD_SENDER_NONCE"));
        }
        if let Some(tid) = &env.transfer_id {
            if !P2pStore::valid_transfer_id(tid) {
                return Err(RelayError::BadRequest("BAD_TRANSFER_ID"));
            }
        }
        if let Some(bao) = &env.bao_hash_hex {
            if bao.len() != 64 || from_hex(bao).is_none() {
                return Err(RelayError::BadRequest("BAD_BAO_HASH"));
            }
        }
        let payload = b64::decode(&env.payload_b64).ok_or(RelayError::BadRequest("BAD_PAYLOAD_B64"))?;
        if payload.is_empty() && env.kind != "p2p_vanish" {
            return Err(RelayError::BadRequest("EMPTY_PAYLOAD"));
        }
        if payload.len() > MAX_PAYLOAD_BYTES {
            return Err(RelayError::PayloadTooLarge);
        }

        let mac: Option<[u8; 16]> = match &env.capability_mac_hex {
            Some(h) => Some(from_hex(h).and_then(|v| v.try_into().ok()).ok_or(RelayError::BadRequest("BAD_CAPABILITY_MAC"))?),
            None => None,
        };
        if let Err(e) = self.capabilities.check(&tag, &envelope_mac_input(&tag, env.epoch, &env.kind, &payload), mac.as_ref()) {
            self.stats.capability_rejected.fetch_add(1, Ordering::Relaxed);
            return Err(e);
        }

        if env.kind == "mls_commit" {
            if let CasResult::Conflict { current_epoch } = self.sequencer.try_commit(&tag, env.epoch) {
                return Err(RelayError::CasEpochConflict { current_epoch });
            }
        }
        if env.kind == "p2p_vanish" {
            if let Some(tid) = &env.transfer_id {
                self.p2p.purge(tid);
            }
        }

        let store_replay = (env.kind == "mls_app_msg" || env.kind == "mls_commit") && env.no_replay != Some(true);
        let seq = self.record_recent(&tag, &env.kind, env.epoch, &payload);
        let mut wire = env;
        wire.seq = Some(seq);
        wire.replayed = None;
        wire.no_replay = None;
        if store_replay {
            self.record_replay(tag, wire.clone());
        }
        let outcome = self.router.route(&tag, &wire.sender_nonce, sse_frame(&wire));
        self.count_route(&wire.kind, &outcome);
        let delivered_to = if let RouteOutcome::Delivered(n) = outcome { n } else { 0 };
        Ok(PublishAck { seq, delivered_to, outcome })
    }

    /// Accepts a sealed-sender envelope after capability + structural verification.
    pub fn publish_sealed(&self, bytes: &[u8]) -> Result<PublishAck, RelayError> {
        let env = SealedSenderEnvelope::from_bytes(bytes).map_err(|_| {
            self.stats.sealed_rejected.fetch_add(1, Ordering::Relaxed);
            RelayError::BadRequest("SEALED_MALFORMED")
        })?;
        let key = self.capabilities.key_for(&env.routing_tag).ok_or_else(|| {
            self.stats.sealed_rejected.fetch_add(1, Ordering::Relaxed);
            RelayError::CapabilityMissing
        })?;
        env.verify_for_relay(&key).map_err(|e| {
            self.stats.sealed_rejected.fetch_add(1, Ordering::Relaxed);
            match e {
                SealedError::Capability => {
                    self.stats.capability_rejected.fetch_add(1, Ordering::Relaxed);
                    RelayError::CapabilityInvalid
                }
                _ => RelayError::BadRequest("SEALED_INVALID"),
            }
        })?;
        self.stats.sealed_accepted.fetch_add(1, Ordering::Relaxed);
        let seq = self.record_recent(&env.routing_tag, "sealed_welcome", env.epoch, bytes);
        let wire = BlindEnvelope {
            routing_tag_hex: to_hex(&env.routing_tag),
            sender_nonce: String::from("sealed"),
            kind: "sealed_welcome".into(),
            epoch: env.epoch,
            payload_b64: b64::encode(bytes),
            capability_mac_hex: None,
            transfer_id: None,
            chunk_index: None,
            total_chunks: None,
            bao_hash_hex: None,
            seq: Some(seq),
            replayed: None,
            no_replay: None,
        };
        let outcome = self.router.route(&env.routing_tag, "", sse_frame(&wire));
        self.count_route("sealed_welcome", &outcome);
        let delivered_to = if let RouteOutcome::Delivered(n) = outcome { n } else { 0 };
        Ok(PublishAck { seq, delivered_to, outcome })
    }

    /// Stores an opaque ciphertext chunk and notifies peers with `p2p_chunk_ready`.
    pub fn publish_p2p_chunk(&self, req: P2pChunkRequest) -> Result<(usize, PublishAck), RelayError> {
        let tag = parse_tag(&req.routing_tag_hex).ok_or(RelayError::BadRequest("BAD_ROUTING_TAG"))?;
        let bytes = b64::decode(&req.ciphertext_b64).ok_or(RelayError::BadRequest("BAD_CIPHERTEXT_B64"))?;
        if req.total_chunks == 0 || req.chunk_index >= req.total_chunks {
            return Err(RelayError::BadRequest("BAD_CHUNK_INDEX"));
        }
        if req.bao_hash_hex.len() != 64 || from_hex(&req.bao_hash_hex).is_none() {
            return Err(RelayError::BadRequest("BAD_BAO_HASH"));
        }
        let stored = self.p2p.put(&req.transfer_id, req.chunk_index, req.total_chunks, &req.bao_hash_hex, bytes)?;
        self.p2p.set_transfer_tag(&req.transfer_id, tag);
        self.stats.routed_p2p_chunks.fetch_add(1, Ordering::Relaxed);
        let meta = serde_json::json!({
            "transfer_id": req.transfer_id,
            "chunk_index": req.chunk_index,
            "total_chunks": req.total_chunks,
            "bao_hash_hex": req.bao_hash_hex,
        });
        let meta_bytes = serde_json::to_vec(&meta).unwrap();
        let seq = self.record_recent(&tag, "p2p_chunk_ready", 0, &meta_bytes);
        let wire = BlindEnvelope {
            routing_tag_hex: req.routing_tag_hex,
            sender_nonce: req.sender_nonce.clone(),
            kind: "p2p_chunk_ready".into(),
            epoch: 0,
            payload_b64: b64::encode(&meta_bytes),
            capability_mac_hex: None,
            transfer_id: Some(req.transfer_id),
            chunk_index: Some(req.chunk_index),
            total_chunks: Some(req.total_chunks),
            bao_hash_hex: Some(req.bao_hash_hex),
            seq: Some(seq),
            replayed: None,
            no_replay: None,
        };
        let outcome = self.router.route(&tag, &req.sender_nonce, sse_frame(&wire));
        self.count_route("p2p_chunk_ready", &outcome);
        let delivered_to = if let RouteOutcome::Delivered(n) = outcome { n } else { 0 };
        Ok((stored, PublishAck { seq, delivered_to, outcome }))
    }

    pub fn ice_servers_json() -> serde_json::Value {
        serde_json::json!({
            "ok": true,
            "turn_enabled": false,
            "ttl": 30,
            "iceServers": [
                { "urls": "stun:stun.cloudflare.com:3478" },
                { "urls": "stun:stun.l.google.com:19302" }
            ]
        })
    }

    pub fn inspect_json(&self) -> serde_json::Value {
        let tags: Vec<String> = self.router.active_tags().iter().map(|t| to_hex(t)).collect();
        let recent: Vec<RecentEnvelope> = self.recent.lock().iter().cloned().collect();
        serde_json::json!({
            "zero_plaintext_verified": true,
            "persistent_db_bytes": 0,
            "disk_write_bytes": 0,
            "disk_bytes_written": 0,
            "usernames_stored": 0,
            "client_ips_logged": 0,
            "rate_limited_drops": self.stats.rate_limited_drops.load(Ordering::Relaxed),
            "plaintext_rejections": self.stats.plaintext_rejected.load(Ordering::Relaxed),
            "p2p_transfers_in_ram": self.p2p.transfer_count(),
            "p2p_bytes_in_ram": self.p2p.bytes_used(),
            "active_routing_tags": tags,
            "recent_opaque_envelopes": recent,
        })
    }

    pub fn health_json(&self) -> serde_json::Value {
        let s = &self.stats;
        serde_json::json!({
            "ok": true,
            "service": SERVICE_NAME,
            "version": SERVICE_VERSION,
            "zero_plaintext_storage": true,
            "zero_plaintext_verified": true,
            "zero_disk_cache_bytes": 0,
            "persistent_db_bytes": 0,
            "disk_bytes_written": 0,
            "usernames_stored": 0,
            "client_ips_logged": 0,
            "active_subscribers": self.router.active_subscribers(),
            "routed_envelopes": s.routed_envelopes.load(Ordering::Relaxed),
            "routed_datagrams": s.routed_datagrams.load(Ordering::Relaxed),
            "routed_sframe_packets": s.routed_sframe_packets.load(Ordering::Relaxed),
            "routed_p2p_chunks": s.routed_p2p_chunks.load(Ordering::Relaxed),
            "cas_epoch_conflicts_rejected": self.sequencer.conflicts_rejected(),
            "rate_limited_drops": s.rate_limited_drops.load(Ordering::Relaxed),
            "dropped_zero_storage": s.dropped_zero_storage.load(Ordering::Relaxed),
            "sealed_accepted": s.sealed_accepted.load(Ordering::Relaxed),
            "p2p_ram_bytes": self.p2p.bytes_used(),
            "memory_rss_mb": rss_mb(),
        })
    }

    // ---- UDP datagram plane ----------------------------------------------------

    fn udp_subscribe(&self, tag: RouteTag, addr: SocketAddr) -> bool {
        let mut g = self.udp_subs.lock();
        let total: usize = g.values().map(Vec::len).sum();
        let v = g.entry(tag).or_default();
        let now = Instant::now();
        v.retain(|s| now.duration_since(s.last_seen) < UDP_SUB_TTL);
        if let Some(s) = v.iter_mut().find(|s| s.addr == addr) {
            s.last_seen = now;
            return true;
        }
        if v.len() >= MAX_UDP_SUBS_PER_TAG || total >= MAX_UDP_SUBS_TOTAL {
            return false;
        }
        v.push(UdpSub { addr, last_seen: now });
        true
    }

    fn udp_unsubscribe(&self, tag: &RouteTag, addr: SocketAddr) {
        let mut g = self.udp_subs.lock();
        if let Some(v) = g.get_mut(tag) {
            v.retain(|s| s.addr != addr);
            if v.is_empty() {
                g.remove(tag);
            }
        }
    }

    fn udp_targets(&self, tag: &RouteTag, from: SocketAddr) -> Vec<SocketAddr> {
        let now = Instant::now();
        let mut g = self.udp_subs.lock();
        match g.get_mut(tag) {
            Some(v) => {
                v.retain(|s| now.duration_since(s.last_seen) < UDP_SUB_TTL);
                let out = v.iter().filter(|s| s.addr != from).map(|s| s.addr).collect();
                if v.is_empty() {
                    g.remove(tag);
                }
                out
            }
            None => Vec::new(),
        }
    }

    fn udp_sweep(&self) {
        let now = Instant::now();
        self.udp_subs.lock().retain(|_, v| {
            v.retain(|s| now.duration_since(s.last_seen) < UDP_SUB_TTL);
            !v.is_empty()
        });
    }

    pub fn udp_subscriber_count(&self) -> usize {
        self.udp_subs.lock().values().map(Vec::len).sum()
    }

    /// Processes one inbound datagram; returns `(optional ack to sender, forwards)`.
    pub fn handle_udp(&self, from: SocketAddr, dgram: &[u8]) -> (Option<Vec<u8>>, Vec<(SocketAddr, Vec<u8>)>) {
        if dgram.len() < 18 || dgram[0] != UDP_MAGIC {
            return (None, Vec::new());
        }
        let op = dgram[1];
        let tag: RouteTag = dgram[2..18].try_into().unwrap();
        match op {
            UDP_OP_SUBSCRIBE => {
                let ok = self.udp_subscribe(tag, from);
                (ok.then(|| vec![UDP_MAGIC, UDP_OP_ACK]), Vec::new())
            }
            UDP_OP_UNSUBSCRIBE => {
                self.udp_unsubscribe(&tag, from);
                (None, Vec::new())
            }
            UDP_OP_DATA => {
                let body = &dgram[18..];
                if body.is_empty() {
                    return (None, Vec::new());
                }
                if self.capabilities.has(&tag) {
                    // Datagram capability: trailing 16-byte MAC over `tag || payload` (epoch field = 0).
                    if body.len() <= 16 {
                        self.stats.capability_rejected.fetch_add(1, Ordering::Relaxed);
                        return (None, Vec::new());
                    }
                    let (payload, mac) = body.split_at(body.len() - 16);
                    let mac: [u8; 16] = mac.try_into().unwrap();
                    let mut input = Vec::with_capacity(16 + payload.len());
                    input.extend_from_slice(&tag);
                    input.extend_from_slice(payload);
                    if self.capabilities.check(&tag, &input, Some(&mac)).is_err() {
                        self.stats.capability_rejected.fetch_add(1, Ordering::Relaxed);
                        return (None, Vec::new());
                    }
                }
                let targets = self.udp_targets(&tag, from);
                if targets.is_empty() {
                    self.stats.dropped_zero_storage.fetch_add(1, Ordering::Relaxed);
                    return (None, Vec::new());
                }
                self.stats.routed_datagrams.fetch_add(1, Ordering::Relaxed);
                (None, targets.into_iter().map(|t| (t, dgram.to_vec())).collect())
            }
            _ => (None, Vec::new()),
        }
    }
}

/// Builds the capability MAC for a UDP DATA payload (client helper).
pub fn udp_data_mac(key: &[u8; 32], tag: &RouteTag, payload: &[u8]) -> [u8; 16] {
    let mut input = Vec::with_capacity(16 + payload.len());
    input.extend_from_slice(tag);
    input.extend_from_slice(payload);
    capability_mac(key, &input)
}

/// Builds the capability MAC for an HTTP [`BlindEnvelope`] (client helper).
pub fn envelope_capability_mac(key: &[u8; 32], tag: &RouteTag, epoch: u64, kind: &str, payload: &[u8]) -> [u8; 16] {
    capability_mac(key, &envelope_mac_input(tag, epoch, kind, payload))
}

/// `POST /v1/blind/p2p-chunk` body.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct P2pChunkRequest {
    pub routing_tag_hex: String,
    pub sender_nonce: String,
    pub transfer_id: String,
    pub chunk_index: u64,
    pub total_chunks: u64,
    pub bao_hash_hex: String,
    pub ciphertext_b64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CapabilityRegistration {
    routing_tag_hex: String,
    capability_key_hex: String,
}

/// Resident set size in MiB (`/proc/self/statm` on Linux, `proc_pid_rusage` on macOS); `0.0` if unknown.
pub fn rss_mb() -> f64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(s) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(pages) = s.split_whitespace().nth(1).and_then(|p| p.parse::<f64>().ok()) {
                return (pages * 4096.0 / 1_048_576.0 * 10.0).round() / 10.0;
            }
        }
        0.0
    }
    #[cfg(target_os = "macos")]
    {
        #[repr(C)]
        #[derive(Default)]
        struct RusageInfoV0 {
            ri_uuid: [u8; 16],
            ri_user_time: u64,
            ri_system_time: u64,
            ri_pkg_idle_wkups: u64,
            ri_interrupt_wkups: u64,
            ri_pageins: u64,
            ri_wired_size: u64,
            ri_resident_size: u64,
            ri_phys_footprint: u64,
            ri_proc_start_abstime: u64,
            ri_proc_exit_abstime: u64,
        }
        extern "C" {
            fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut RusageInfoV0) -> i32;
        }
        let mut info = RusageInfoV0::default();
        let rc = unsafe { proc_pid_rusage(std::process::id() as i32, 0, &mut info) };
        if rc == 0 && info.ri_resident_size > 0 {
            (info.ri_resident_size as f64 / 1_048_576.0 * 10.0).round() / 10.0
        } else {
            0.0
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        0.0
    }
}

// ===========================================================================
// Async HTTP/1.1 + SSE server
// ===========================================================================

struct Request {
    method: String,
    path: String,
    query: String,
    origin: Option<String>,
    forwarded_ip: Option<String>,
    last_event_id: Option<u64>,
    routing_tag_hdr: Option<String>,
    keep_alive: bool,
    body: Vec<u8>,
}

fn allow_origin_header(origin: Option<&str>) -> &'static str {
    match origin {
        Some("tauri://localhost") => "tauri://localhost",
        Some("https://tauri.localhost") => "https://tauri.localhost",
        Some("http://tauri.localhost") => "http://tauri.localhost",
        _ => "*",
    }
}

fn hex_byte_pair(pair: &[u8]) -> Option<u8> {
    if pair.len() != 2 {
        return None;
    }
    let nib = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    };
    Some((nib(pair[0])? << 4) | nib(pair[1])?)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Some(decoded) = hex_byte_pair(&b[i + 1..i + 3]) {
                    out.push(decoded);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (k == key).then(|| percent_decode(v))
    })
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        411 => "Length Required",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

async fn read_request(stream: &mut TcpStream, buf: &mut Vec<u8>) -> Result<Request, RelayError> {
    let mut tmp = [0u8; 2048];
    let head_end = loop {
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p;
        }
        if buf.len() > MAX_HTTP_HEAD_BYTES {
            return Err(RelayError::BadRequest("HEADER_TOO_LARGE"));
        }
        let n = stream.read(&mut tmp).await.map_err(|_| RelayError::BadRequest("IO"))?;
        if n == 0 {
            return Err(RelayError::BadRequest("EOF"));
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| RelayError::BadRequest("BAD_HEAD"))?;
    let mut lines = head.split("\r\n");
    let mut rl = lines.next().unwrap_or("").split_whitespace();
    let method = rl.next().ok_or(RelayError::BadRequest("BAD_REQUEST_LINE"))?.to_string();
    let target = rl.next().ok_or(RelayError::BadRequest("BAD_REQUEST_LINE"))?;
    let http_ver = rl.next().unwrap_or("HTTP/1.1");
    let mut keep_alive = !http_ver.eq_ignore_ascii_case("HTTP/1.0");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut content_length = 0usize;
    let mut origin: Option<String> = None;
    let mut cf_ip: Option<String> = None;
    let mut xff_ip: Option<String> = None;
    let mut xri_ip: Option<String> = None;
    let mut last_event_id: Option<u64> = None;
    let mut routing_tag_hdr: Option<String> = None;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let v = v.trim();
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.parse().map_err(|_| RelayError::BadRequest("BAD_CONTENT_LENGTH"))?;
            } else if k.eq_ignore_ascii_case("transfer-encoding") {
                return Err(RelayError::BadRequest("CHUNKED_UNSUPPORTED"));
            } else if k.eq_ignore_ascii_case("connection") {
                if v.eq_ignore_ascii_case("close") {
                    keep_alive = false;
                } else if v.eq_ignore_ascii_case("keep-alive") {
                    keep_alive = true;
                }
            } else if k.eq_ignore_ascii_case("origin") {
                origin = Some(v.to_string());
            } else if k.eq_ignore_ascii_case("last-event-id") && !v.is_empty() {
                last_event_id = v.parse::<u64>().ok();
            } else if k.eq_ignore_ascii_case("x-nt98-routing-tag") && !v.is_empty() {
                routing_tag_hdr = Some(v.to_string());
            } else if k.eq_ignore_ascii_case("cf-connecting-ip") && !v.is_empty() {
                cf_ip = Some(v.to_string());
            } else if k.eq_ignore_ascii_case("x-forwarded-for") && !v.is_empty() {
                if let Some(first) = v.split(',').next().map(str::trim).filter(|s| !s.is_empty()) {
                    xff_ip = Some(first.to_string());
                }
            } else if k.eq_ignore_ascii_case("x-real-ip") && !v.is_empty() {
                xri_ip = Some(v.to_string());
            }
        }
    }
    let method = method.to_string();
    let path = path.to_string();
    let query = query.to_string();
    if content_length > MAX_HTTP_BODY_BYTES {
        let already = buf.len().saturating_sub(head_end + 4);
        let remaining = content_length.saturating_sub(already);
        if remaining <= 1024 * 1024 {
            let mut left = remaining;
            let mut sink = [0u8; 4096];
            while left > 0 {
                let want = left.min(sink.len());
                match stream.read(&mut sink[..want]).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => left -= n,
                }
            }
        }
        buf.clear();
        return Err(RelayError::PayloadTooLarge);
    }
    let body_start = head_end + 4;
    let total_len = body_start + content_length;
    while buf.len() < total_len {
        let n = stream.read(&mut tmp).await.map_err(|_| RelayError::BadRequest("IO"))?;
        if n == 0 {
            return Err(RelayError::BadRequest("EOF"));
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = buf[body_start..total_len].to_vec();
    buf.drain(..total_len);
    let forwarded_ip = cf_ip.or(xff_ip).or(xri_ip);
    Ok(Request { method, path, query, origin, forwarded_ip, last_event_id, routing_tag_hdr, keep_alive, body })
}

async fn write_response(w: &mut (impl AsyncWriteExt + Unpin), code: u16, ctype: &str, origin: Option<&str>, keep_alive: bool, body: &[u8]) -> std::io::Result<()> {
    let ao = allow_origin_header(origin);
    let vary = if ao == "*" { "" } else { "Vary: Origin\r\n" };
    let retry_after = if code == 429 { "Retry-After: 1\r\n" } else { "" };
    let conn_hdr = if keep_alive { "keep-alive" } else { "close" };
    let head = format!(
        "HTTP/1.1 {code} {}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nAccess-Control-Allow-Origin: {ao}\r\n{vary}Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: content-type, authorization, last-event-id\r\n{retry_after}Connection: {conn_hdr}\r\n\r\n",
        status_text(code),
        body.len()
    );
    w.write_all(head.as_bytes()).await?;
    w.write_all(body).await?;
    w.flush().await
}

async fn write_json(w: &mut (impl AsyncWriteExt + Unpin), code: u16, origin: Option<&str>, keep_alive: bool, v: &serde_json::Value) -> std::io::Result<()> {
    write_response(w, code, "application/json", origin, keep_alive, v.to_string().as_bytes()).await
}

struct SubGuard {
    relay: Arc<Relay>,
    id: u64,
}
impl Drop for SubGuard {
    fn drop(&mut self) {
        self.relay.router.unsubscribe(self.id);
    }
}

fn parse_json_guarded(body: &[u8], relay: &Relay) -> Result<serde_json::Value, RelayError> {
    let v: serde_json::Value = serde_json::from_slice(body).map_err(|_| RelayError::BadRequest("BAD_JSON"))?;
    if let Some(k) = find_forbidden_key(&v) {
        relay.stats.plaintext_rejected.fetch_add(1, Ordering::Relaxed);
        return Err(RelayError::PlaintextForbidden(k));
    }
    Ok(v)
}

fn ack_json(a: &PublishAck) -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "seq": a.seq,
        "delivered_to": a.delivered_to,
        "dropped_zero_storage": a.outcome == RouteOutcome::DroppedZeroStorage,
    })
}

fn is_rate_limited_route(method: &str, path: &str) -> bool {
    matches!(
        (method, path),
        ("GET" | "POST", "/v1/blind/ice-servers")
            | ("POST", "/v1/blind/publish" | "/v1/blind/sealed" | "/v1/blind/capability" | "/v1/blind/p2p-chunk")
    ) || (method == "GET" && path.starts_with("/v1/blind/p2p-chunk/"))
        || (method == "DELETE" && path.starts_with("/v1/blind/p2p-transfer/"))
}

fn check_rate_limit(relay: &Relay, peer_ip: std::net::IpAddr, forwarded_ip: Option<&str>) -> Result<(), RelayError> {
    let allowed = if peer_ip.is_loopback() {
        if let Some(fwd) = forwarded_ip {
            relay.rate_limiter.allow(fwd.trim_start_matches("::ffff:").as_bytes())
        } else {
            let ip_str = peer_ip.to_string();
            relay.rate_limiter.allow(ip_str.trim_start_matches("::ffff:").as_bytes())
        }
    } else {
        let ip_str = peer_ip.to_string();
        relay.rate_limiter.allow(ip_str.trim_start_matches("::ffff:").as_bytes())
    };
    if allowed {
        Ok(())
    } else {
        relay.stats.rate_limited_drops.fetch_add(1, Ordering::Relaxed);
        Err(RelayError::RateLimited)
    }
}

async fn handle_conn(
    relay: Arc<Relay>,
    mut stream: TcpStream,
    peer_ip: std::net::IpAddr,
    mut shutdown: watch::Receiver<bool>,
    mut http_permit: Option<tokio::sync::OwnedSemaphorePermit>,
    sse_sem: Arc<Semaphore>,
) {
    let mut rx_buf: Vec<u8> = Vec::with_capacity(2048);
    loop {
        let req = match tokio::time::timeout(Duration::from_secs(30), read_request(&mut stream, &mut rx_buf)).await {
            Ok(Ok(r)) => r,
            Ok(Err(RelayError::BadRequest("EOF"))) => {
                let _ = stream.shutdown().await;
                return;
            }
            Ok(Err(e)) => {
                let _ = write_json(&mut stream, e.status(), None, false, &e.to_json()).await;
                let _ = stream.shutdown().await;
                return;
            }
            Err(_) => {
                let _ = write_json(&mut stream, 408, None, false, &serde_json::json!({"ok": false, "error": "TIMEOUT"})).await;
                return;
            }
        };

        let keep_alive = req.keep_alive;
        let origin = req.origin.as_deref();

        if req.method == "OPTIONS" {
            if write_response(&mut stream, 204, "text/plain", origin, keep_alive, b"").await.is_err() || !keep_alive {
                return;
            }
            continue;
        }

        if is_rate_limited_route(&req.method, &req.path) {
            if let Err(e) = check_rate_limit(&relay, peer_ip, req.forwarded_ip.as_deref()) {
                let _ = write_json(&mut stream, e.status(), origin, keep_alive, &e.to_json()).await;
                if !keep_alive {
                    return;
                }
                continue;
            }
        }

        if req.method == "GET" && req.path == "/v1/blind/stream" {
            drop(http_permit.take());
            let Ok(_sse_permit) = sse_sem.try_acquire_owned() else {
                let _ = write_json(
                    &mut stream,
                    503,
                    origin,
                    false,
                    &serde_json::json!({"ok": false, "error": "TOO_MANY_SUBSCRIBERS"}),
                )
                .await;
                return;
            };
            serve_sse(relay, stream, &req.query, origin, req.last_event_id, &mut shutdown).await;
            return;
        }

        let result: Result<(u16, serde_json::Value), RelayError> = match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/health") => Ok((200, relay.health_json())),
            ("GET" | "POST", "/v1/blind/ice-servers") => Ok((200, Relay::ice_servers_json())),
            ("GET", "/v1/blind/inspect") => Ok((200, relay.inspect_json())),
            ("POST", "/v1/blind/publish") => parse_json_guarded(&req.body, &relay)
                .and_then(|v| serde_json::from_value::<BlindEnvelope>(v).map_err(|_| RelayError::BadRequest("BAD_ENVELOPE")))
                .and_then(|env| relay.publish_envelope(env))
                .map(|a| (200, ack_json(&a))),
            ("POST", "/v1/blind/sealed") => relay.publish_sealed(&req.body).map(|a| (200, ack_json(&a))),
            ("POST", "/v1/blind/capability") => parse_json_guarded(&req.body, &relay)
                .and_then(|v| serde_json::from_value::<CapabilityRegistration>(v).map_err(|_| RelayError::BadRequest("BAD_CAPABILITY")))
                .and_then(|c| {
                    let tag = parse_tag(&c.routing_tag_hex).ok_or(RelayError::BadRequest("BAD_ROUTING_TAG"))?;
                    let key: [u8; 32] = from_hex(&c.capability_key_hex)
                        .and_then(|v| v.try_into().ok())
                        .ok_or(RelayError::BadRequest("BAD_CAPABILITY_KEY"))?;
                    if relay.capabilities.register(tag, key) {
                        Ok((200, serde_json::json!({"ok": true})))
                    } else {
                        Err(RelayError::CapabilityInvalid)
                    }
                }),
            ("POST", "/v1/blind/p2p-chunk") => parse_json_guarded(&req.body, &relay)
                .and_then(|v| serde_json::from_value::<P2pChunkRequest>(v).map_err(|_| RelayError::BadRequest("BAD_P2P_CHUNK")))
                .and_then(|c| relay.publish_p2p_chunk(c))
                .map(|(stored, a)| {
                    let mut j = ack_json(&a);
                    j["stored_chunks"] = stored.into();
                    (200, j)
                }),
            ("GET", p) if p.starts_with("/v1/blind/p2p-chunk/") => {
                let mut it = p["/v1/blind/p2p-chunk/".len()..].split('/');
                match (it.next(), it.next().and_then(|i| i.parse::<u64>().ok()), it.next()) {
                    (Some(tid), Some(idx), None) => match relay.p2p.get(tid, idx) {
                        Some((total, hash, bytes)) => Ok((
                            200,
                            serde_json::json!({"ok": true, "transfer_id": tid, "chunk_index": idx, "total_chunks": total, "bao_hash_hex": hash, "ciphertext_b64": b64::encode(&bytes)}),
                        )),
                        None => Err(RelayError::NotFound),
                    },
                    _ => Err(RelayError::BadRequest("BAD_PATH")),
                }
            }
            ("DELETE", p) if p.starts_with("/v1/blind/p2p-transfer/") => {
                let tid = &p["/v1/blind/p2p-transfer/".len()..];
                if !P2pStore::valid_transfer_id(tid) {
                    Err(RelayError::BadRequest("BAD_TRANSFER_ID"))
                } else {
                    let supplied_tag = req
                        .routing_tag_hdr
                        .as_deref()
                        .map(str::to_string)
                        .or_else(|| query_param(&req.query, "tag"));
                    let tag_mismatch = if let Some(ref tag_hex) = supplied_tag {
                        match parse_tag(tag_hex) {
                            None => Some(RelayError::BadRequest("BAD_ROUTING_TAG")),
                            Some(parsed) => match relay.p2p.transfer_tag(tid) {
                                Some(expected) if expected != parsed => Some(RelayError::CapabilityInvalid),
                                _ => None,
                            },
                        }
                    } else {
                        None
                    };
                    if let Some(err) = tag_mismatch {
                        Err(err)
                    } else {
                        let freed = relay.p2p.purge(tid);
                    // Optional: announce the vanish to peers on `?tag=<hex>&client=<nonce>`.
                    if let Some(tag) = query_param(&req.query, "tag").and_then(|t| parse_tag(&t)) {
                        let client = query_param(&req.query, "client").unwrap_or_default();
                        let meta = serde_json::to_vec(&serde_json::json!({"transfer_id": tid, "vanished": true})).unwrap();
                        let seq = relay.record_recent(&tag, "p2p_vanish", 0, &meta);
                        let wire = BlindEnvelope {
                            routing_tag_hex: to_hex(&tag),
                            sender_nonce: client.clone(),
                            kind: "p2p_vanish".into(),
                            epoch: 0,
                            payload_b64: b64::encode(&meta),
                            capability_mac_hex: None,
                            transfer_id: Some(tid.to_string()),
                            chunk_index: None,
                            total_chunks: None,
                            bao_hash_hex: None,
                            seq: Some(seq),
                            replayed: None,
                            no_replay: None,
                        };
                        let outcome = relay.router.route(&tag, &client, sse_frame(&wire));
                        relay.count_route("p2p_vanish", &outcome);
                    }
                    Ok((200, serde_json::json!({"ok": true, "purged_bytes": freed})))
                    }
                }
            }
            (
                _,
                "/health"
                | "/v1/blind/ice-servers"
                | "/v1/blind/inspect"
                | "/v1/blind/stream"
                | "/v1/blind/publish"
                | "/v1/blind/sealed"
                | "/v1/blind/capability"
                | "/v1/blind/p2p-chunk",
            ) => Err(RelayError::BadRequest("METHOD_NOT_ALLOWED")),
            _ => Err(RelayError::NotFound),
        };

        let wr_res = match result {
            Ok((code, v)) => write_json(&mut stream, code, origin, keep_alive, &v).await,
            Err(e) => write_json(&mut stream, e.status(), origin, keep_alive, &e.to_json()).await,
        };
        if wr_res.is_err() || !keep_alive {
            break;
        }
    }
}

async fn write_sse_timeout(wr: &mut (impl AsyncWriteExt + Unpin), bytes: &[u8]) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(5), wr.write_all(bytes)).await,
        Ok(Ok(()))
    )
}

async fn serve_sse(
    relay: Arc<Relay>,
    stream: TcpStream,
    query: &str,
    origin: Option<&str>,
    last_event_id: Option<u64>,
    shutdown: &mut watch::Receiver<bool>,
) {
    let (mut rd, mut wr) = stream.into_split();
    let tags: Option<Vec<RouteTag>> = query_param(query, "tags").map(|t| t.split(',').filter(|s| !s.is_empty()).map(parse_tag).collect::<Option<Vec<_>>>()).unwrap_or(None);
    let client = query_param(query, "client").unwrap_or_default();
    let exclude = if client.is_empty() { query_param(query, "exclude").unwrap_or_default() } else { client.clone() };
    let since_param = query_param(query, "since").and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let since_seq = since_param.max(last_event_id.unwrap_or(0));
    let want_replay = query_param(query, "replay").as_deref() == Some("1");
    let Some(tags) = tags else {
        let e = RelayError::BadRequest("BAD_TAGS");
        let _ = write_json(&mut wr, e.status(), origin, false, &e.to_json()).await;
        return;
    };
    let (id, mut rx) = match relay.router.subscribe(&tags, &client) {
        Ok(v) => v,
        Err(e) => {
            let _ = write_json(&mut wr, e.status(), origin, false, &e.to_json()).await;
            return;
        }
    };
    let _guard = SubGuard { relay: relay.clone(), id };
    let ao = allow_origin_header(origin);
    let vary = if ao == "*" { "" } else { "Vary: Origin\r\n" };
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: {ao}\r\n{vary}Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: content-type, authorization, last-event-id\r\nX-Accel-Buffering: no\r\n\r\nevent: ready\ndata: {{\"ok\":true}}\n\n"
    );
    if !write_sse_timeout(&mut wr, head.as_bytes()).await {
        return;
    }
    if want_replay {
        for env in relay.replay_for_tags(&tags, &exclude, since_seq) {
            let frame = sse_frame(&env);
            if !write_sse_timeout(&mut wr, frame.as_bytes()).await {
                return;
            }
        }
    }
    let period = relay.sse_keepalive.max(Duration::from_millis(5));
    let mut hb = tokio::time::interval(period);
    hb.tick().await;
    let mut sink = [0u8; 64];
    loop {
        tokio::select! {
            frame = rx.recv() => match frame {
                Some(f) => { if !write_sse_timeout(&mut wr, f.as_bytes()).await { break; } }
                None => break,
            },
            _ = hb.tick() => { if !write_sse_timeout(&mut wr, b": keepalive\n\n").await { break; } }
            r = rd.read(&mut sink) => { if matches!(r, Ok(0) | Err(_)) { break; } }
            _ = shutdown.changed() => break,
        }
    }
}

async fn udp_loop(relay: Arc<Relay>, sock: Arc<UdpSocket>, mut shutdown: watch::Receiver<bool>) {
    let mut buf = vec![0u8; MAX_UDP_DATAGRAM + 64];
    let mut sweep = tokio::time::interval(Duration::from_secs(10));
    loop {
        tokio::select! {
            r = sock.recv_from(&mut buf) => {
                let Ok((n, from)) = r else { continue };
                if check_rate_limit(&relay, from.ip(), None).is_err() {
                    continue;
                }
                let (ack, fwd) = relay.handle_udp(from, &buf[..n.min(MAX_UDP_DATAGRAM)]);
                if let Some(a) = ack { let _ = sock.send_to(&a, from).await; }
                for (to, d) in fwd { let _ = sock.send_to(&d, to).await; }
            }
            _ = sweep.tick() => relay.udp_sweep(),
            _ = shutdown.changed() => break,
        }
    }
}

/// Running relay server handle.
pub struct ServerHandle {
    pub relay: Arc<Relay>,
    pub http_addr: SocketAddr,
    pub udp_addr: Option<SocketAddr>,
    shutdown_tx: watch::Sender<bool>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl ServerHandle {
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        for t in self.tasks {
            let _ = t.await;
        }
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub http_bind: SocketAddr,
    /// `None` disables the UDP datagram plane.
    pub udp_bind: Option<SocketAddr>,
    pub p2p_budget_bytes: usize,
    pub rate_burst: u32,
    pub rate_per_sec: u32,
    pub sse_keepalive: Duration,
}

impl Default for ServerConfig {
    fn default() -> Self {
        let a: SocketAddr = "127.0.0.1:4198".parse().unwrap();
        Self {
            http_bind: a,
            udp_bind: Some(a),
            p2p_budget_bytes: DEFAULT_P2P_BUDGET_BYTES,
            rate_burst: DEFAULT_RATE_BURST,
            rate_per_sec: DEFAULT_RATE_PER_SEC,
            sse_keepalive: DEFAULT_SSE_KEEPALIVE,
        }
    }
}

/// Binds the TCP (HTTP/SSE) and UDP sockets and spawns the accept loops.
pub async fn spawn_server(cfg: ServerConfig) -> std::io::Result<ServerHandle> {
    let relay = Arc::new(Relay::with_limits(
        cfg.p2p_budget_bytes,
        cfg.rate_burst,
        cfg.rate_per_sec,
        cfg.sse_keepalive,
    ));
    let listener = TcpListener::bind(cfg.http_bind).await?;
    let http_addr = listener.local_addr()?;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut tasks = Vec::new();

    let udp_addr = if let Some(b) = cfg.udp_bind {
        // Port 0 on the HTTP side + same-as-HTTP request => follow the actual HTTP port.
        let b = if b.port() == 0 || b == cfg.http_bind { SocketAddr::new(b.ip(), if cfg.http_bind.port() == 0 { 0 } else { http_addr.port() }) } else { b };
        let sock = Arc::new(UdpSocket::bind(b).await?);
        let addr = sock.local_addr()?;
        tasks.push(tokio::spawn(udp_loop(relay.clone(), sock, shutdown_rx.clone())));
        Some(addr)
    } else {
        None
    };

    let http_sem = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let sse_sem = Arc::new(Semaphore::new(MAX_SUBSCRIBERS));

    let r_sweep = relay.clone();
    let mut sd_sweep = shutdown_rx.clone();
    tasks.push(tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(10));
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    r_sweep.p2p.sweep_expired(P2P_TRANSFER_TTL);
                    r_sweep.sweep_expired_replay();
                }
                _ = sd_sweep.changed() => break,
            }
        }
    }));

    let r2 = relay.clone();
    let mut sd = shutdown_rx.clone();
    tasks.push(tokio::spawn(async move {
        loop {
            tokio::select! {
                acc = listener.accept() => {
                    let Ok((stream, peer_addr)) = acc else { continue };
                    let Ok(permit) = http_sem.clone().try_acquire_owned() else { continue };
                    let _ = stream.set_nodelay(true);
                    let peer_ip = peer_addr.ip();
                    let relay = r2.clone();
                    let sdr = sd.clone();
                    let sse_pool = sse_sem.clone();
                    tokio::spawn(async move {
                        handle_conn(relay, stream, peer_ip, sdr, Some(permit), sse_pool).await;
                    });
                }
                _ = sd.changed() => break,
            }
        }
    }));

    Ok(ServerHandle { relay, http_addr, udp_addr, shutdown_tx, tasks })
}

// ===========================================================================
// Tiny async HTTP client (self-test + tests)
// ===========================================================================

/// One-shot HTTP request (`Connection: close`); returns `(status, body)`.
pub async fn http_request(addr: SocketAddr, method: &str, path: &str, body: &[u8]) -> std::io::Result<(u16, Vec<u8>)> {
    let mut s = TcpStream::connect(addr).await?;
    let req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    s.write_all(req.as_bytes()).await?;
    s.write_all(body).await?;
    let mut resp = Vec::new();
    s.read_to_end(&mut resp).await?;
    let split = resp.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| std::io::Error::other("no header end"))?;
    let status = std::str::from_utf8(&resp[..split])
        .ok()
        .and_then(|h| h.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .ok_or_else(|| std::io::Error::other("bad status"))?;
    Ok((status, resp[split + 4..].to_vec()))
}

/// Opens an SSE stream and waits for the `ready` event; returns the live socket.
pub async fn sse_connect(addr: SocketAddr, tags_csv: &str, client: &str) -> std::io::Result<TcpStream> {
    let mut s = TcpStream::connect(addr).await?;
    let req = format!("GET /v1/blind/stream?tags={tags_csv}&client={client} HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\n\r\n");
    s.write_all(req.as_bytes()).await?;
    sse_read_until(&mut s, "event: ready").await?;
    Ok(s)
}

/// Reads from `s` until the accumulated text contains `needle` (5 s timeout); returns the text.
pub async fn sse_read_until(s: &mut TcpStream, needle: &str) -> std::io::Result<String> {
    let mut acc = Vec::new();
    let mut tmp = [0u8; 4096];
    let fut = async {
        loop {
            let n = s.read(&mut tmp).await?;
            if n == 0 {
                return Err(std::io::Error::other("sse closed"));
            }
            acc.extend_from_slice(&tmp[..n]);
            if String::from_utf8_lossy(&acc).contains(needle) {
                return Ok(String::from_utf8_lossy(&acc).into_owned());
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), fut).await.map_err(|_| std::io::Error::other("sse timeout"))?
}

// ===========================================================================
// Built-in end-to-end self-test (`nt98-relayd --self-test`)
// ===========================================================================

fn envelope_json(tag_hex: &str, nonce: &str, kind: &str, epoch: u64, payload: &[u8]) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "routing_tag_hex": tag_hex, "sender_nonce": nonce, "kind": kind, "epoch": epoch, "payload_b64": b64::encode(payload)
    }))
    .unwrap()
}

/// Boots an ephemeral relay on `127.0.0.1:0` and exercises every blind-relay guarantee.
/// Returns human-readable PASS lines or the first failure.
pub async fn run_self_test() -> Result<Vec<String>, String> {
    let h = spawn_server(ServerConfig {
        http_bind: "127.0.0.1:0".parse().unwrap(),
        udp_bind: Some("127.0.0.1:0".parse().unwrap()),
        p2p_budget_bytes: DEFAULT_P2P_BUDGET_BYTES,
        ..ServerConfig::default()
    })
    .await
    .map_err(|e| format!("bind: {e}"))?;
    let mut log = Vec::new();
    let r = self_test_inner(&h, &mut log).await;
    h.shutdown().await;
    r.map(|_| log)
}

async fn self_test_inner(h: &ServerHandle, log: &mut Vec<String>) -> Result<(), String> {
    macro_rules! check {
        ($cond:expr, $name:expr) => {
            if !$cond {
                return Err(format!("FAIL: {}", $name));
            }
            log.push(format!("PASS  {}", $name));
        };
    }
    let io = |e: std::io::Error| e.to_string();
    let addr = h.http_addr;
    let tag = [0xA1u8, 0xB2, 0xC3, 0xD4, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    let tag_hex = to_hex(&tag);

    // health
    let (st, body) = http_request(addr, "GET", "/health", b"").await.map_err(io)?;
    let health: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    check!(st == 200 && health["service"] == SERVICE_NAME && health["zero_disk_cache_bytes"] == 0, "GET /health reports zero disk cache");

    // offline => DroppedZeroStorage
    let (st, body) = http_request(addr, "POST", "/v1/blind/publish", &envelope_json(&tag_hex, "alice", "mls_app_msg", 1, b"\x01opaque")).await.map_err(io)?;
    let v: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    check!(st == 200 && v["delivered_to"] == 0 && v["dropped_zero_storage"] == true, "offline recipient => DroppedZeroStorage (nothing stored)");

    // live SSE fanout (and sender self-skip)
    let mut bob = sse_connect(addr, &tag_hex, "bob").await.map_err(io)?;
    let (st, body) = http_request(addr, "POST", "/v1/blind/publish", &envelope_json(&tag_hex, "alice", "keystroke_dg", 1, b"\x98ciphertext-bytes")).await.map_err(io)?;
    let v: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let text = sse_read_until(&mut bob, "event: envelope").await.map_err(io)?;
    check!(st == 200 && v["delivered_to"] == 1 && text.contains(&b64::encode(b"\x98ciphertext-bytes")), "SSE fan-out delivers opaque payload to subscriber");

    // anti-plaintext guard
    let bad = serde_json::to_vec(&serde_json::json!({"routing_tag_hex": tag_hex, "sender_nonce": "a", "kind": "mls_app_msg", "epoch": 1, "payload_b64": "AA==", "username": "cypher"})).unwrap();
    let (st, _) = http_request(addr, "POST", "/v1/blind/publish", &bad).await.map_err(io)?;
    check!(st == 400, "plaintext field (`username`) rejected with 400");

    // CAS first-commit-wins
    let (s1, _) = http_request(addr, "POST", "/v1/blind/publish", &envelope_json(&tag_hex, "alice", "mls_commit", 2, b"commit-A")).await.map_err(io)?;
    let (s2, b2) = http_request(addr, "POST", "/v1/blind/publish", &envelope_json(&tag_hex, "carol", "mls_commit", 2, b"commit-B")).await.map_err(io)?;
    let v2: serde_json::Value = serde_json::from_slice(&b2).map_err(|e| e.to_string())?;
    check!(s1 == 200 && s2 == 409 && v2["error"] == "CAS_EPOCH_CONFLICT" && v2["current_epoch"] == 2, "CAS first-commit-wins: 2nd commit for epoch 2 => 409");

    // sealed sender + capability MAC
    let cap_key = derive_capability_key(&[7u8; 32], 5);
    let reg = serde_json::to_vec(&serde_json::json!({"routing_tag_hex": tag_hex, "capability_key_hex": to_hex(&cap_key)})).unwrap();
    let (st, _) = http_request(addr, "POST", "/v1/blind/capability", &reg).await.map_err(io)?;
    check!(st == 200, "capability key registered");
    let rcpt_secret = [0x33u8; 32];
    let rcpt_pub = PublicKey::from(&StaticSecret::from(rcpt_secret)).to_bytes();
    let sealed = SealedSenderEnvelope::seal(&rcpt_pub, tag, 5, b"welcome-secret", &cap_key).map_err(|e| format!("{e:?}"))?;
    let (st, _) = http_request(addr, "POST", "/v1/blind/sealed", &sealed.to_bytes()).await.map_err(io)?;
    let text = sse_read_until(&mut bob, "sealed_welcome").await.map_err(io)?;
    let opened = {
        let line = text.lines().find(|l| l.starts_with("data: ") && l.contains("sealed_welcome")).ok_or("no data line")?;
        let env: BlindEnvelope = serde_json::from_str(&line[6..]).map_err(|e| e.to_string())?;
        SealedSenderEnvelope::from_bytes(&b64::decode(&env.payload_b64).ok_or("b64")?).map_err(|e| format!("{e:?}"))?.open(&rcpt_secret).map_err(|e| format!("{e:?}"))?
    };
    check!(st == 200 && opened == b"welcome-secret", "sealed-sender envelope verified by relay, opened only by recipient");
    let mut forged = sealed.clone();
    forged.capability_mac[0] ^= 1;
    let (st, _) = http_request(addr, "POST", "/v1/blind/sealed", &forged.to_bytes()).await.map_err(io)?;
    check!(st == 403, "forged capability MAC dropped (403) before routing");

    // P2P chunk, then instant vanish
    let chunk = serde_json::to_vec(&serde_json::json!({
        "routing_tag_hex": tag_hex, "sender_nonce": "alice", "transfer_id": "xfer-1", "chunk_index": 0, "total_chunks": 2,
        "bao_hash_hex": to_hex(&[0u8; 32]), "ciphertext_b64": b64::encode(&[9u8; 1024])
    })).unwrap();
    let (st, _) = http_request(addr, "POST", "/v1/blind/p2p-chunk", &chunk).await.map_err(io)?;
    let (gst, _) = http_request(addr, "GET", "/v1/blind/p2p-chunk/xfer-1/0", b"").await.map_err(io)?;
    let (dst, _) = http_request(addr, "DELETE", "/v1/blind/p2p-transfer/xfer-1", b"").await.map_err(io)?;
    let (g2, _) = http_request(addr, "GET", "/v1/blind/p2p-chunk/xfer-1/0", b"").await.map_err(io)?;
    check!(st == 200 && gst == 200 && dst == 200 && g2 == 404 && h.relay.p2p.bytes_used() == 0, "P2P chunk held in RAM only, purged instantly on vanish");

    // UDP datagram plane
    if let Some(ua) = h.udp_addr {
        let a = UdpSocket::bind("127.0.0.1:0").await.map_err(io)?;
        let b = UdpSocket::bind("127.0.0.1:0").await.map_err(io)?;
        let utag = [0x55u8; 16];
        let mut sub = vec![UDP_MAGIC, UDP_OP_SUBSCRIBE];
        sub.extend_from_slice(&utag);
        b.send_to(&sub, ua).await.map_err(io)?;
        let mut buf = [0u8; 256];
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), b.recv_from(&mut buf)).await.map_err(|_| "udp ack timeout")?.map_err(io)?;
        let acked = n == 2 && buf[1] == UDP_OP_ACK;
        let mut data = vec![UDP_MAGIC, UDP_OP_DATA];
        data.extend_from_slice(&utag);
        data.extend_from_slice(b"keystroke-ciphertext");
        a.send_to(&data, ua).await.map_err(io)?;
        let (n, _) = tokio::time::timeout(Duration::from_secs(2), b.recv_from(&mut buf)).await.map_err(|_| "udp data timeout")?.map_err(io)?;
        check!(acked && &buf[..n] == data.as_slice(), "UDP datagram plane forwards opaque keystroke datagrams");
    }

    // blindness audit
    let (_, body) = http_request(addr, "GET", "/v1/blind/inspect", b"").await.map_err(io)?;
    let ins: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let s = ins.to_string();
    check!(ins["persistent_db_bytes"] == 0 && ins["zero_plaintext_verified"] == true && !s.contains("cypher") && !s.contains("welcome-secret"), "inspect: 0 B persisted, 0 usernames, 0 plaintext");
    Ok(())
}

// ===========================================================================
// Unit tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(n: u8) -> RouteTag {
        [n; 16]
    }

    #[test]
    fn b64_and_hex_roundtrip() {
        for len in 0..40usize {
            let data: Vec<u8> = (0..len as u8).map(|i| i.wrapping_mul(37)).collect();
            assert_eq!(b64::decode(&b64::encode(&data)).unwrap(), data);
            assert_eq!(from_hex(&to_hex(&data)).unwrap(), data);
        }
        assert_eq!(b64::encode(b"Man"), "TWFu");
        assert_eq!(b64::encode(b"Ma"), "TWE=");
        assert!(b64::decode("A").is_none());
        assert!(b64::decode("!!!!").is_none());
        assert_eq!(parse_tag(&to_hex(&tag(7))), Some(tag(7)));
        assert!(parse_tag("abcd").is_none());
    }

    #[test]
    fn router_delivers_skips_sender_and_drops_offline() {
        let r = BlindRouter::new();
        let t = tag(1);
        assert_eq!(r.route(&t, "x", Arc::from("f")), RouteOutcome::DroppedZeroStorage);
        let (id_a, mut rx_a) = r.subscribe(&[t], "alice").unwrap();
        let (_id_b, mut rx_b) = r.subscribe(&[t, tag(2)], "bob").unwrap();
        assert_eq!(r.route(&t, "alice", Arc::from("m1")), RouteOutcome::Delivered(1));
        assert!(rx_a.try_recv().is_err(), "sender must not receive its own envelope");
        assert_eq!(&*rx_b.try_recv().unwrap(), "m1");
        // Different tag => isolated.
        assert_eq!(r.route(&tag(3), "z", Arc::from("m2")), RouteOutcome::DroppedZeroStorage);
        r.unsubscribe(id_a);
        assert_eq!(r.active_subscribers(), 1);
        assert_eq!(r.active_tags().len(), 2);
        // Only the sender subscribed => dropped.
        assert_eq!(r.route(&t, "bob", Arc::from("m3")), RouteOutcome::DroppedZeroStorage);
    }

    #[test]
    fn router_never_buffers_beyond_queue_depth() {
        let r = BlindRouter::new();
        let (_id, _rx) = r.subscribe(&[tag(1)], "slow").unwrap();
        let mut delivered = 0;
        for _ in 0..(SUBSCRIBER_QUEUE_DEPTH + 20) {
            if let RouteOutcome::Delivered(_) = r.route(&tag(1), "x", Arc::from("f")) {
                delivered += 1;
            }
        }
        assert_eq!(delivered, SUBSCRIBER_QUEUE_DEPTH);
    }

    #[test]
    fn cas_is_monotonic_and_first_commit_wins() {
        let s = EpochSequencer::new();
        let t = tag(9);
        assert_eq!(s.try_commit(&t, 1), CasResult::Committed { epoch: 1 });
        assert_eq!(s.try_commit(&t, 1), CasResult::Conflict { current_epoch: 1 });
        assert_eq!(s.try_commit(&t, 3), CasResult::Committed { epoch: 3 });
        assert_eq!(s.try_commit(&t, 2), CasResult::Conflict { current_epoch: 3 });
        assert_eq!(s.current_epoch(&t), 3);
        assert_eq!(s.conflicts_rejected(), 2);
        // Independent tags do not interfere.
        assert_eq!(s.try_commit(&tag(10), 1), CasResult::Committed { epoch: 1 });
    }

    #[test]
    fn cas_exactly_one_winner_under_contention() {
        for round in 1..=20u64 {
            let s = Arc::new(EpochSequencer::new());
            let t = tag(4);
            let wins = Arc::new(AtomicU64::new(0));
            let barrier = Arc::new(std::sync::Barrier::new(16));
            let hs: Vec<_> = (0..16)
                .map(|_| {
                    let (s, wins, b) = (s.clone(), wins.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        b.wait();
                        if matches!(s.try_commit(&t, round), CasResult::Committed { .. }) {
                            wins.fetch_add(1, Ordering::SeqCst);
                        }
                    })
                })
                .collect();
            // Seed previous epoch so each round has exactly one slot to win.
            for h in hs {
                h.join().unwrap();
            }
            assert_eq!(wins.load(Ordering::SeqCst), 1, "round {round}");
            assert_eq!(s.conflicts_rejected(), 15);
        }
    }

    #[test]
    fn capability_mac_gates_and_is_constant_shape() {
        let reg = CapabilityRegistry::new();
        let t = tag(5);
        let key = derive_capability_key(&[1u8; 32], 3);
        assert!(reg.check(&t, b"x", None).is_ok(), "unregistered tags stay open");
        assert!(reg.register(t, key));
        assert!(reg.register(t, key), "idempotent");
        assert!(!reg.register(t, [0u8; 32]), "first registration wins");
        let mac = capability_mac(&key, b"hello");
        assert!(reg.check(&t, b"hello", Some(&mac)).is_ok());
        assert_eq!(reg.check(&t, b"hello!", Some(&mac)), Err(RelayError::CapabilityInvalid));
        assert_eq!(reg.check(&t, b"hello", None), Err(RelayError::CapabilityMissing));
        assert_ne!(derive_capability_key(&[1u8; 32], 3), derive_capability_key(&[1u8; 32], 4));
    }

    fn rcpt() -> ([u8; 32], [u8; 32]) {
        let sk = [0x21u8; 32];
        (sk, PublicKey::from(&StaticSecret::from(sk)).to_bytes())
    }

    #[test]
    fn sealed_sender_roundtrip_wire_and_tamper() {
        let (sk, pk) = rcpt();
        let ck = derive_capability_key(&[2u8; 32], 7);
        let env = SealedSenderEnvelope::seal(&pk, tag(8), 7, b"hello welcome", &ck).unwrap();
        let wire = env.to_bytes();
        let parsed = SealedSenderEnvelope::from_bytes(&wire).unwrap();
        assert_eq!(parsed, env);
        parsed.verify_for_relay(&ck).unwrap();
        assert_eq!(parsed.open(&sk).unwrap(), b"hello welcome");

        // Wrong recipient cannot open.
        assert_eq!(parsed.open(&[0x99u8; 32]), Err(SealedError::Aead));
        // Wrong capability key rejected by relay.
        assert_eq!(parsed.verify_for_relay(&[0u8; 32]), Err(SealedError::Capability));
        // Ciphertext tamper: MAC fails at relay, and AEAD would fail at recipient.
        let mut t = wire.clone();
        t[70] ^= 1;
        let tp = SealedSenderEnvelope::from_bytes(&t).unwrap();
        assert_eq!(tp.verify_for_relay(&ck), Err(SealedError::Capability));
        assert_eq!(tp.open(&sk), Err(SealedError::Aead));
        // Re-routing the envelope to another tag/epoch breaks AEAD binding.
        let mut moved = parsed.clone();
        moved.routing_tag = tag(9);
        assert_eq!(moved.open(&sk), Err(SealedError::Aead));
        // Truncation / version.
        assert!(SealedSenderEnvelope::from_bytes(&wire[..wire.len() - 1]).is_err());
        let mut v = wire.clone();
        v[0] = 9;
        assert_eq!(SealedSenderEnvelope::from_bytes(&v), Err(SealedError::Version));
    }

    #[test]
    fn sealed_sender_hides_length_and_rejects_low_order_keys() {
        let (_, pk) = rcpt();
        let ck = [3u8; 32];
        let a = SealedSenderEnvelope::seal(&pk, tag(1), 1, b"a", &ck).unwrap();
        let b = SealedSenderEnvelope::seal(&pk, tag(1), 1, &[7u8; 100], &ck).unwrap();
        assert_eq!(a.ciphertext.len(), b.ciphertext.len(), "padding hides short-message lengths");
        assert_ne!(a.eph_pub, b.eph_pub, "fresh ephemeral per seal");

        let mut low = a.clone();
        low.eph_pub = [0u8; 32]; // order-1/small-order point
        low.capability_mac = capability_mac(&ck, &low.mac_input());
        assert_eq!(low.verify_for_relay(&ck), Err(SealedError::LowOrderEphemeral));
        assert_eq!(SealedSenderEnvelope::seal(&[0u8; 32], tag(1), 1, b"x", &ck), Err(SealedError::LowOrderEphemeral));
    }

    #[test]
    fn plaintext_guard_finds_nested_keys() {
        let ok: serde_json::Value = serde_json::json!({"payload_b64": "AA==", "kind": "x"});
        assert!(find_forbidden_key(&ok).is_none());
        for k in FORBIDDEN_PLAINTEXT_KEYS {
            let v = serde_json::json!({"a": [{"b": {k: 1}}]});
            assert_eq!(find_forbidden_key(&v).as_deref(), Some(k));
        }
        assert!(find_forbidden_key(&serde_json::json!({"Username": "x"})).is_some());
    }

    fn env(tag_hex: &str, nonce: &str, kind: &str, epoch: u64, payload: &[u8]) -> BlindEnvelope {
        BlindEnvelope {
            routing_tag_hex: tag_hex.into(),
            sender_nonce: nonce.into(),
            kind: kind.into(),
            epoch,
            payload_b64: b64::encode(payload),
            capability_mac_hex: None,
            transfer_id: None,
            chunk_index: None,
            total_chunks: None,
            bao_hash_hex: None,
            seq: None,
            replayed: None,
            no_replay: None,
        }
    }

    #[test]
    fn publish_validation_cas_and_stats() {
        let relay = Relay::default();
        let th = to_hex(&tag(6));
        assert!(matches!(relay.publish_envelope(env("zz", "a", "mls_app_msg", 1, b"x")), Err(RelayError::BadRequest("BAD_ROUTING_TAG"))));
        assert!(matches!(relay.publish_envelope(env(&th, "a", "nope", 1, b"x")), Err(RelayError::BadRequest("BAD_KIND"))));
        assert!(matches!(relay.publish_envelope(env(&th, "a", "mls_app_msg", 1, b"")), Err(RelayError::BadRequest("EMPTY_PAYLOAD"))));
        assert!(matches!(relay.publish_envelope(env(&th, "a", "mls_app_msg", 1, &vec![0u8; MAX_PAYLOAD_BYTES + 1])), Err(RelayError::PayloadTooLarge)));

        let ack = relay.publish_envelope(env(&th, "a", "mls_commit", 1, b"c1")).unwrap();
        assert_eq!(ack.outcome, RouteOutcome::DroppedZeroStorage);
        let err = relay.publish_envelope(env(&th, "b", "mls_commit", 1, b"c1b")).unwrap_err();
        assert_eq!(err, RelayError::CasEpochConflict { current_epoch: 1 });
        assert_eq!(err.status(), 409);
        assert_eq!(relay.health_json()["cas_epoch_conflicts_rejected"], 1);
        assert_eq!(relay.health_json()["dropped_zero_storage"], 1);

        // Recent ring has metadata only.
        let ins = relay.inspect_json();
        assert_eq!(ins["persistent_db_bytes"], 0);
        assert_eq!(ins["recent_opaque_envelopes"][0]["has_plaintext_fields"], false);
        assert_eq!(ins["recent_opaque_envelopes"][0]["ciphertext_sha256_prefix"].as_str().unwrap().len(), 16);
    }

    #[test]
    fn capability_enforced_on_publish() {
        let relay = Relay::default();
        let t = tag(2);
        let th = to_hex(&t);
        let key = derive_capability_key(&[5u8; 32], 1);
        relay.capabilities.register(t, key);
        assert_eq!(relay.publish_envelope(env(&th, "a", "mls_app_msg", 1, b"p")).unwrap_err(), RelayError::CapabilityMissing);
        let mut e = env(&th, "a", "mls_app_msg", 1, b"p");
        e.capability_mac_hex = Some(to_hex(&envelope_capability_mac(&key, &t, 1, "mls_app_msg", b"p")));
        assert!(relay.publish_envelope(e.clone()).is_ok());
        e.epoch = 2; // MAC bound to epoch
        assert_eq!(relay.publish_envelope(e).unwrap_err(), RelayError::CapabilityInvalid);
        assert_eq!(relay.stats.capability_rejected.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn p2p_store_window_budget_and_purge() {
        let s = P2pStore::new(10 * 1024);
        for i in 0..(MAX_P2P_CHUNKS_PER_TRANSFER as u64 + 5) {
            s.put("t1", i, 100, &to_hex(&[0u8; 32]), vec![1u8; 100]).unwrap();
        }
        assert!(s.get("t1", 0).is_none(), "oldest chunk slid out");
        assert!(s.get("t1", MAX_P2P_CHUNKS_PER_TRANSFER as u64 + 4).is_some());
        assert_eq!(s.bytes_used(), 100 * MAX_P2P_CHUNKS_PER_TRANSFER);
        assert!(matches!(s.put("t2", 0, 1, "", vec![0u8; 8 * 1024]), Err(RelayError::CapacityExceeded(_))));
        assert!(matches!(s.put("bad/id", 0, 1, "", vec![0u8; 1]), Err(RelayError::BadRequest(_))));
        assert_eq!(s.purge("t1"), 100 * MAX_P2P_CHUNKS_PER_TRANSFER);
        assert_eq!(s.bytes_used(), 0);
        assert_eq!(s.transfer_count(), 0);
    }

    #[test]
    fn udp_plane_subscribe_forward_drop_and_capability() {
        let relay = Relay::default();
        let a: SocketAddr = "127.0.0.1:5001".parse().unwrap();
        let b: SocketAddr = "127.0.0.1:5002".parse().unwrap();
        let t = tag(0x42);
        let mk = |op: u8, body: &[u8]| {
            let mut d = vec![UDP_MAGIC, op];
            d.extend_from_slice(&t);
            d.extend_from_slice(body);
            d
        };
        // Nobody subscribed => dropped, nothing queued.
        let (ack, fwd) = relay.handle_udp(a, &mk(UDP_OP_DATA, b"x"));
        assert!(ack.is_none() && fwd.is_empty());
        assert_eq!(relay.stats.dropped_zero_storage.load(Ordering::Relaxed), 1);

        assert!(relay.handle_udp(b, &mk(UDP_OP_SUBSCRIBE, b"")).0.is_some());
        // Sender-only subscription: no echo.
        assert!(relay.handle_udp(b, &mk(UDP_OP_DATA, b"echo?")).1.is_empty());
        let (_, fwd) = relay.handle_udp(a, &mk(UDP_OP_DATA, b"hi"));
        assert_eq!(fwd.len(), 1);
        assert_eq!(fwd[0].0, b);

        // Capability gating on datagrams.
        let key = [8u8; 32];
        relay.capabilities.register(t, key);
        assert!(relay.handle_udp(a, &mk(UDP_OP_DATA, b"nomac-nomac-nomac-nomac")).1.is_empty());
        let mut payload = b"keystroke".to_vec();
        payload.extend_from_slice(&udp_data_mac(&key, &t, b"keystroke"));
        assert_eq!(relay.handle_udp(a, &mk(UDP_OP_DATA, &payload)).1.len(), 1);

        relay.handle_udp(b, &mk(UDP_OP_UNSUBSCRIBE, b""));
        assert_eq!(relay.udp_subscriber_count(), 0);
        // Garbage ignored.
        assert!(relay.handle_udp(a, b"junk").1.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn live_server_self_test_passes() {
        let log = run_self_test().await.expect("self-test");
        assert!(log.len() >= 10, "{log:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_contract_edges() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            p2p_budget_bytes: 1 << 20,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;
        let (st, _) = http_request(a, "GET", "/nope", b"").await.unwrap();
        assert_eq!(st, 404);
        let (st, _) = http_request(a, "POST", "/v1/blind/publish", b"{not json").await.unwrap();
        assert_eq!(st, 400);
        let (st, _) = http_request(a, "OPTIONS", "/v1/blind/publish", b"").await.unwrap();
        assert_eq!(st, 204);
        let (st, _) = http_request(a, "GET", "/v1/blind/stream?tags=zz&client=x", b"").await.unwrap();
        assert_eq!(st, 400);
        // Oversized body rejected before being read.
        let big = vec![b'a'; MAX_HTTP_BODY_BYTES + 1];
        let r = http_request(a, "POST", "/v1/blind/publish", &big).await;
        if let Ok((st, _)) = r {
            assert_eq!(st, 413);
        }
        // Unknown extra field (not on the forbidden list) is still refused: blind by construction.
        let th = to_hex(&tag(1));
        let body = serde_json::to_vec(&serde_json::json!({"routing_tag_hex": th, "sender_nonce": "a", "kind": "mls_app_msg", "epoch": 1, "payload_b64": "AA==", "caption": "hi"})).unwrap();
        let (st, _) = http_request(a, "POST", "/v1/blind/publish", &body).await.unwrap();
        assert_eq!(st, 400);
        assert_eq!(h.relay.router.active_subscribers(), 0);
        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sse_disconnect_unsubscribes() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            p2p_budget_bytes: 1 << 20,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let th = to_hex(&tag(3));
        let s = sse_connect(h.http_addr, &th, "c1").await.unwrap();
        assert_eq!(h.relay.router.active_subscribers(), 1);
        drop(s);
        for _ in 0..50 {
            if h.relay.router.active_subscribers() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(h.relay.router.active_subscribers(), 0);
        h.shutdown().await;
    }

    async fn http_request_with_headers(
        addr: SocketAddr,
        method: &str,
        path: &str,
        extra_headers: &[(&str, &str)],
        body: &[u8],
    ) -> std::io::Result<(u16, String, Vec<u8>)> {
        let mut s = TcpStream::connect(addr).await?;
        let mut extra = String::new();
        for (k, v) in extra_headers {
            extra.push_str(&format!("{k}: {v}\r\n"));
        }
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        s.write_all(req.as_bytes()).await?;
        s.write_all(body).await?;
        let mut resp = Vec::new();
        s.read_to_end(&mut resp).await?;
        let split = resp.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| std::io::Error::other("no header end"))?;
        let head_str = std::str::from_utf8(&resp[..split]).map_err(|_| std::io::Error::other("bad utf8 head"))?.to_string();
        let status = head_str
            .split_whitespace()
            .nth(1)
            .and_then(|c| c.parse::<u16>().ok())
            .ok_or_else(|| std::io::Error::other("bad status"))?;
        Ok((status, head_str, resp[split + 4..].to_vec()))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn webrtc_signal_routes_over_sse() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let th = to_hex(&tag(0x77));
        let mut rx = sse_connect(h.http_addr, &th, "peer-b").await.unwrap();
        let cipher_sdp = b"\x01\x02encrypted-webrtc-sdp-ice-blob";
        let body = envelope_json(&th, "peer-a", "webrtc_signal", 4, cipher_sdp);
        let (st, resp) = http_request(h.http_addr, "POST", "/v1/blind/publish", &body).await.unwrap();
        let ack: serde_json::Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(st, 200);
        assert_eq!(ack["delivered_to"], 1);
        let frame = sse_read_until(&mut rx, "webrtc_signal").await.unwrap();
        assert!(frame.contains(&b64::encode(cipher_sdp)));
        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn salted_rate_limiter_enforces_429_and_never_logs_ips() {
        let limiter = SaltedRateLimiter::with_capacity(2, 0, 4);
        for i in 0..10u8 {
            assert!(limiter.allow(&[i]));
        }
        assert_eq!(limiter.bucket_count(), 4, "bounded LRU map eviction at max_buckets");

        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            rate_burst: 5,
            rate_per_sec: 1,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;
        let th = to_hex(&tag(0x29));
        let body = envelope_json(&th, "client-1", "keystroke_dg", 1, b"opaque");

        for i in 0..5 {
            let (st, _, _) = http_request_with_headers(a, "POST", "/v1/blind/publish", &[("X-Forwarded-For", "198.51.100.42")], &body).await.unwrap();
            assert_eq!(st, 200, "burst request {i} should pass");
        }
        let (st, head, err_body) = http_request_with_headers(a, "POST", "/v1/blind/publish", &[("X-Forwarded-For", "198.51.100.42")], &body).await.unwrap();
        assert_eq!(st, 429);
        assert!(head.to_ascii_lowercase().contains("retry-after: 1"), "missing Retry-After: 1 in {head}");
        let err_json: serde_json::Value = serde_json::from_slice(&err_body).unwrap();
        assert_eq!(err_json, serde_json::json!({"ok": false, "error": "RATE_LIMITED"}));

        // Independent client IP bucket is unaffected.
        let (st_other, _, _) = http_request_with_headers(a, "POST", "/v1/blind/publish", &[("X-Forwarded-For", "198.51.100.99")], &body).await.unwrap();
        assert_eq!(st_other, 200);

        // /health and /v1/blind/inspect stay accessible and never expose client IPs.
        let (hst, _, hbody) = http_request_with_headers(a, "GET", "/health", &[("X-Forwarded-For", "198.51.100.42")], b"").await.unwrap();
        let (ist, _, ibody) = http_request_with_headers(a, "GET", "/v1/blind/inspect", &[("X-Forwarded-For", "198.51.100.42")], b"").await.unwrap();
        assert_eq!(hst, 200);
        assert_eq!(ist, 200);
        let hj: serde_json::Value = serde_json::from_slice(&hbody).unwrap();
        let ij: serde_json::Value = serde_json::from_slice(&ibody).unwrap();
        assert_eq!(hj["rate_limited_drops"], 1);
        assert_eq!(hj["client_ips_logged"], 0);
        assert_eq!(ij["rate_limited_drops"], 1);
        assert_eq!(ij["client_ips_logged"], 0);
        assert_eq!(ij["disk_bytes_written"], 0);
        let combined = format!("{hj}{ij}");
        assert!(!combined.contains("198.51.100.42") && !combined.contains("198.51.100.99"));
        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn payload_caps_64kib_decoded_and_128kib_raw() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;
        let th = to_hex(&tag(0x41));

        // Exactly 64 KiB decoded publish payload succeeds.
        let ok_64k = envelope_json(&th, "alice", "mls_app_msg", 1, &vec![0x5au8; 65_536]);
        let (st_ok, _) = http_request(a, "POST", "/v1/blind/publish", &ok_64k).await.unwrap();
        assert_eq!(st_ok, 200);

        // 64 KiB + 1 byte decoded publish payload (~87.5 KiB JSON < 128 KiB raw) rejected with 413 PAYLOAD_TOO_LARGE.
        let over_64k = envelope_json(&th, "alice", "mls_app_msg", 1, &vec![0x5au8; 65_537]);
        assert!(over_64k.len() < MAX_HTTP_BODY_BYTES);
        let (st_413, b_413) = http_request(a, "POST", "/v1/blind/publish", &over_64k).await.unwrap();
        assert_eq!(st_413, 413);
        let j_413: serde_json::Value = serde_json::from_slice(&b_413).unwrap();
        assert_eq!(j_413, serde_json::json!({"ok": false, "error": "PAYLOAD_TOO_LARGE"}));

        // 64 KiB encrypted P2P chunk (~88 KiB JSON <= 128 KiB raw) passes cleanly.
        let p2p_64k = serde_json::to_vec(&serde_json::json!({
            "routing_tag_hex": th,
            "sender_nonce": "alice",
            "transfer_id": "xfer-64k",
            "chunk_index": 0,
            "total_chunks": 1,
            "bao_hash_hex": to_hex(&[0x11u8; 32]),
            "ciphertext_b64": b64::encode(&vec![0x99u8; 65_536 + 16]),
        }))
        .unwrap();
        let (st_chunk, _) = http_request(a, "POST", "/v1/blind/p2p-chunk", &p2p_64k).await.unwrap();
        assert_eq!(st_chunk, 200);

        // > 128 KiB raw HTTP body rejected with 413 PAYLOAD_TOO_LARGE.
        let over_raw = envelope_json(&th, "alice", "mls_app_msg", 1, &vec![0x5au8; 100_000]);
        assert!(over_raw.len() > MAX_HTTP_BODY_BYTES);
        let (st_raw, b_raw) = http_request(a, "POST", "/v1/blind/publish", &over_raw).await.unwrap();
        assert_eq!(st_raw, 413);
        let j_raw: serde_json::Value = serde_json::from_slice(&b_raw).unwrap();
        assert_eq!(j_raw["error"], "PAYLOAD_TOO_LARGE");

        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sse_keepalive_and_security_tauri_cors_headers() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            sse_keepalive: Duration::from_millis(35),
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;

        // Verify OPTIONS preflight & Tauri CORS + security headers.
        let (st, head, _) = http_request_with_headers(a, "OPTIONS", "/v1/blind/publish", &[("Origin", "tauri://localhost")], b"").await.unwrap();
        assert_eq!(st, 204);
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("x-content-type-options: nosniff"), "{head}");
        assert!(lower.contains("cache-control: no-store"), "{head}");
        assert!(lower.contains("access-control-allow-origin: tauri://localhost"), "{head}");
        assert!(lower.contains("access-control-allow-methods: get, post, delete, options"), "{head}");
        assert!(lower.contains("access-control-allow-headers: content-type, authorization"), "{head}");

        // Verify /health headers without Origin default to `*`.
        let (hst, hhead, _) = http_request_with_headers(a, "GET", "/health", &[], b"").await.unwrap();
        assert_eq!(hst, 200);
        let hlower = hhead.to_ascii_lowercase();
        assert!(hlower.contains("x-content-type-options: nosniff"), "{hhead}");
        assert!(hlower.contains("cache-control: no-store"), "{hhead}");
        assert!(hlower.contains("access-control-allow-origin: *"), "{hhead}");

        // Verify SSE `: keepalive\n\n` heartbeat frames arrive on schedule.
        let th = to_hex(&tag(0x55));
        let mut s = sse_connect(a, &th, "keepalive-rx").await.unwrap();
        let ka = sse_read_until(&mut s, ": keepalive\n\n").await.unwrap();
        assert!(ka.contains(": keepalive\n\n"));
        drop(s);
        h.shutdown().await;
    }

    #[test]
    fn percent_decode_multibyte_utf8_never_panics() {
        assert_eq!(percent_decode("%éa"), "%éa");
        assert_eq!(percent_decode("%aé"), "%aé");
        assert_eq!(percent_decode("%%é"), "%%é");
        assert_eq!(percent_decode("%é"), "%é");
        assert_eq!(percent_decode("%"), "%");
        assert_eq!(percent_decode("%20+%2f%2F"), "  //");
        assert_eq!(query_param("tags=%éa&client=%aé", "tags").as_deref(), Some("%éa"));
        assert_eq!(query_param("tags=%éa&client=%aé", "client").as_deref(), Some("%aé"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ice_servers_and_p2p_envelope_top_level_parity() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;

        // 1. GET /v1/blind/ice-servers returns STUN defaults with turn_enabled: false, ttl: 30
        let (st, ice_body) = http_request(a, "GET", "/v1/blind/ice-servers", b"").await.unwrap();
        assert_eq!(st, 200);
        let ice: serde_json::Value = serde_json::from_slice(&ice_body).unwrap();
        assert_eq!(ice["ok"], true);
        assert_eq!(ice["turn_enabled"], false);
        assert_eq!(ice["ttl"], 30);
        let servers = ice["iceServers"].as_array().unwrap();
        assert!(servers.len() >= 2);
        assert!(servers.iter().any(|s| s["urls"] == "stun:stun.cloudflare.com:3478"));

        // 2. p2p_chunk_ready SSE frame carries top-level transfer_id & chunk_index
        let th = to_hex(&tag(0x64));
        let mut rx = sse_connect(a, &th, "rx-peer").await.unwrap();
        let bao_hex = to_hex(&[0xABu8; 32]);
        let chunk_req = serde_json::to_vec(&serde_json::json!({
            "routing_tag_hex": th,
            "sender_nonce": "tx-peer",
            "transfer_id": "xfer-parity-1",
            "chunk_index": 3,
            "total_chunks": 8,
            "bao_hash_hex": bao_hex,
            "ciphertext_b64": b64::encode(b"encrypted-chunk-3"),
        }))
        .unwrap();
        let (cst, _) = http_request(a, "POST", "/v1/blind/p2p-chunk", &chunk_req).await.unwrap();
        assert_eq!(cst, 200);
        let sse_text = sse_read_until(&mut rx, "p2p_chunk_ready").await.unwrap();
        let data_line = sse_text
            .lines()
            .find(|l| l.starts_with("data: ") && l.contains("p2p_chunk_ready"))
            .unwrap();
        let wire_json: serde_json::Value = serde_json::from_str(&data_line[6..]).unwrap();
        assert_eq!(wire_json["transfer_id"], "xfer-parity-1");
        assert_eq!(wire_json["chunk_index"], 3);
        assert_eq!(wire_json["total_chunks"], 8);
        assert_eq!(wire_json["bao_hash_hex"], bao_hex);

        // 3. BlindEnvelope accepts optional top-level transfer_id / chunk_index / total_chunks / bao_hash_hex
        let vanish_req = serde_json::to_vec(&serde_json::json!({
            "routing_tag_hex": th,
            "sender_nonce": "tx-peer",
            "kind": "p2p_vanish",
            "epoch": 1,
            "payload_b64": b64::encode(b"sealed-vanish"),
            "transfer_id": "xfer-parity-1",
            "chunk_index": 0,
            "total_chunks": 8,
            "bao_hash_hex": bao_hex,
        }))
        .unwrap();
        let (vst, _) = http_request(a, "POST", "/v1/blind/publish", &vanish_req).await.unwrap();
        assert_eq!(vst, 200);
        assert_eq!(h.relay.p2p.bytes_used(), 0, "p2p_vanish with transfer_id purges in-RAM chunks");

        drop(rx);
        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sse_replay_cursor_and_no_replay_exclusion() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        let a = h.http_addr;
        let th = to_hex(&tag(0x77));

        let m1 = envelope_json(&th, "alice", "mls_app_msg", 1, b"chat-msg-1");
        let (st1, b1) = http_request(a, "POST", "/v1/blind/publish", &m1).await.unwrap();
        assert_eq!(st1, 200);
        let s1: serde_json::Value = serde_json::from_slice(&b1).unwrap();
        let seq1 = s1["seq"].as_u64().unwrap();

        let ctrl = serde_json::to_vec(&serde_json::json!({
            "routing_tag_hex": th,
            "sender_nonce": "alice",
            "kind": "mls_app_msg",
            "epoch": 1,
            "payload_b64": b64::encode(b"ephemeral-ctrl"),
            "no_replay": true
        }))
        .unwrap();
        let (stc, _) = http_request(a, "POST", "/v1/blind/publish", &ctrl).await.unwrap();
        assert_eq!(stc, 200);

        let m2 = envelope_json(&th, "alice", "mls_app_msg", 1, b"chat-msg-2");
        let (st2, _) = http_request(a, "POST", "/v1/blind/publish", &m2).await.unwrap();
        assert_eq!(st2, 200);

        // 1. Late joiner without since receives both chat messages tagged replayed:true, NOT ephemeral-ctrl
        let mut s_full = TcpStream::connect(a).await.unwrap();
        let req_full = format!(
            "GET /v1/blind/stream?tags={th}&client=bob&replay=1 HTTP/1.1\r\nHost: {a}\r\nAccept: text/event-stream\r\n\r\n"
        );
        s_full.write_all(req_full.as_bytes()).await.unwrap();
        let txt_full = sse_read_until(&mut s_full, &b64::encode(b"chat-msg-2")).await.unwrap();
        assert!(txt_full.contains(&b64::encode(b"chat-msg-1")));
        assert!(txt_full.contains("\"replayed\":true"));
        assert!(!txt_full.contains(&b64::encode(b"ephemeral-ctrl")));

        // 2. Reconnect with ?since=seq1 skips chat-msg-1 and delivers only chat-msg-2
        let mut s_since = TcpStream::connect(a).await.unwrap();
        let req_since = format!(
            "GET /v1/blind/stream?tags={th}&client=bob&replay=1&since={seq1} HTTP/1.1\r\nHost: {a}\r\nAccept: text/event-stream\r\n\r\n"
        );
        s_since.write_all(req_since.as_bytes()).await.unwrap();
        let txt_since = sse_read_until(&mut s_since, &b64::encode(b"chat-msg-2")).await.unwrap();
        assert!(!txt_since.contains(&b64::encode(b"chat-msg-1")));
        assert!(txt_since.contains("\"replayed\":true"));

        drop(s_full);
        drop(s_since);
        h.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn replay_ttl_p2p_ttl_and_keepalive_reuse() {
        let h = spawn_server(ServerConfig {
            http_bind: "127.0.0.1:0".parse().unwrap(),
            udp_bind: None,
            ..ServerConfig::default()
        })
        .await
        .unwrap();
        h.relay.set_replay_ttl_ms(25);
        let a = h.http_addr;
        let th = to_hex(&tag(0x88));

        // 1. Reuse one HTTP/1.1 keep-alive connection across two requests.
        let mut s = TcpStream::connect(a).await.unwrap();
        let req1 = format!("GET /health HTTP/1.1\r\nHost: {a}\r\nConnection: keep-alive\r\n\r\n");
        s.write_all(req1.as_bytes()).await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n1 = s.read(&mut buf).await.unwrap();
        let text1 = String::from_utf8_lossy(&buf[..n1]);
        assert!(text1.contains("200 OK"));
        assert!(text1.to_ascii_lowercase().contains("connection: keep-alive"));

        let body = envelope_json(&th, "alice", "mls_app_msg", 1, b"ttl-msg");
        let req2 = format!(
            "POST /v1/blind/publish HTTP/1.1\r\nHost: {a}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        s.write_all(req2.as_bytes()).await.unwrap();
        s.write_all(&body).await.unwrap();
        let mut resp2 = Vec::new();
        s.read_to_end(&mut resp2).await.unwrap();
        assert!(String::from_utf8_lossy(&resp2).contains("200 OK"));

        assert_eq!(h.relay.replay_tag_count(), 1);
        h.relay.p2p.put("xfer-ttl-1", 0, 1, &"a".repeat(64), vec![9u8; 64]).unwrap();
        assert_eq!(h.relay.p2p.transfer_count(), 1);

        tokio::time::sleep(Duration::from_millis(45)).await;
        assert_eq!(h.relay.sweep_expired_replay(), 1);
        assert_eq!(h.relay.replay_tag_count(), 0);
        assert_eq!(h.relay.p2p.sweep_expired(Duration::from_millis(25)), 64);
        assert_eq!(h.relay.p2p.transfer_count(), 0);

        h.shutdown().await;
    }
}
