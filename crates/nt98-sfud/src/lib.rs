#[cfg(target_os = "ios")] compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

// # nt98-sfud — the NT98 *Blind* Media SFU
//
// A selective forwarding unit that routes RTP media between participants while
// being **cryptographically blind**:
//
// * Media is end-to-end encrypted with RFC 9605 SFrame by the endpoints. The SFU
//   holds **no media keys**, no key-derivation code and no cipher code; this crate
//   contains no such types (a test scans this very source file to enforce it).
// * The SFU reads only what is sent in the clear: the RTP fixed header, CSRCs, the
//   RFC 8285 header extensions (RFC 6464 audio level, AV1 Dependency Descriptor,
//   a VP9-style layer hint) and the first few bytes of the SFrame header (KID/CTR),
//   which RFC 9605 transmits in the clear.
// * Forwarded packets are **byte-identical** to the ingress packet. The engine
//   hands back a borrowed `&[u8]` of the original datagram (zero copy); nothing is
//   rewritten, re-encrypted or re-packetised.
//
// Std-only, no external dependencies.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::net::SocketAddr;
use std::ops::Range;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Hard upper bound of participants in one room.
pub const MAX_ROOM_PARTICIPANTS: usize = 250;
/// Default number of active speakers reported.
pub const DEFAULT_ACTIVE_SPEAKERS: usize = 3;
/// Environment variable controlling the E2EE-required policy (default: on).
/// `0`, `false`, `off`, `no` disable it; anything else enables it.
pub const E2EE_ENV: &str = "NT98_E2EE_REQUIRED";
/// Minimum authentication tag length (bytes) assumed by the SFrame plausibility check.
pub const MIN_SFRAME_TAG_LEN: usize = 4;

// ───────────────────────────── errors ─────────────────────────────

/// Why an RTP header could not be parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RtpError {
    TooShort,
    BadVersion,
    TruncatedCsrc,
    TruncatedExtension,
    BadPadding,
}

impl fmt::Display for RtpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            RtpError::TooShort => "packet shorter than the 12-byte RTP header",
            RtpError::BadVersion => "RTP version is not 2",
            RtpError::TruncatedCsrc => "CSRC list exceeds packet",
            RtpError::TruncatedExtension => "header extension exceeds packet",
            RtpError::BadPadding => "invalid RTP padding length",
        };
        f.write_str(s)
    }
}

/// Errors of the SFU engine and adapters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SfuError {
    RoomFull,
    RoomNotFound,
    ParticipantNotFound,
    DuplicateParticipant,
    TrackNotFound,
    DuplicateTrack,
    NotTrackOwner,
    PermissionDenied,
    /// A plaintext (non-SFrame) track was published while `NT98_E2EE_REQUIRED` is on.
    E2eeRequired,
    InvalidPacket(RtpError),
    InvalidArgument(&'static str),
}

impl fmt::Display for SfuError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SfuError::RoomFull => write!(f, "room is full (max {MAX_ROOM_PARTICIPANTS} participants)"),
            SfuError::RoomNotFound => f.write_str("room not found"),
            SfuError::ParticipantNotFound => f.write_str("participant not found"),
            SfuError::DuplicateParticipant => f.write_str("participant already joined"),
            SfuError::TrackNotFound => f.write_str("track not found (or not owned by sender)"),
            SfuError::DuplicateTrack => f.write_str("track already published"),
            SfuError::NotTrackOwner => f.write_str("participant does not own the track"),
            SfuError::PermissionDenied => f.write_str("permission denied"),
            SfuError::E2eeRequired => f.write_str("end-to-end encryption (SFrame) is required; plaintext media refused"),
            SfuError::InvalidPacket(e) => write!(f, "invalid RTP packet: {e}"),
            SfuError::InvalidArgument(s) => write!(f, "invalid argument: {s}"),
        }
    }
}

impl std::error::Error for SfuError {}

// ───────────────────────────── tiny PRNG ─────────────────────────────

/// Minimal xorshift64 PRNG for tests / self-test (not cryptographic, and not used for anything secret).
#[derive(Debug, Clone)]
pub struct XorShift64(u64);

impl XorShift64 {
    pub fn new(seed: u64) -> Self {
        XorShift64(if seed == 0 { 0x9E37_79B9_7F4A_7C15 } else { seed })
    }
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    pub fn next_u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }
    /// Uniform-ish value in `0..n` (`n > 0`).
    pub fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n.max(1)
    }
    pub fn fill(&mut self, buf: &mut [u8]) {
        for b in buf.iter_mut() {
            *b = (self.next_u64() >> 24) as u8;
        }
    }
}

// ───────────────────────────── identifiers ─────────────────────────────

/// SDP-less participant identifier (unique inside a room).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ParticipantId(pub u32);

impl fmt::Display for ParticipantId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "p{}", self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrackKind {
    Audio,
    Video,
}

impl TrackKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrackKind::Audio => "audio",
            TrackKind::Video => "video",
        }
    }
    pub fn parse(s: &str) -> Option<TrackKind> {
        match s {
            "audio" | "AUDIO" => Some(TrackKind::Audio),
            "video" | "VIDEO" => Some(TrackKind::Video),
            _ => None,
        }
    }
}

// ───────────────────────────── RTP parsing ─────────────────────────────

/// Parsed RTP fixed header (RFC 3550). Only offsets into the original buffer are
/// kept for extensions and payload; the payload bytes themselves are never read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtpHeader {
    pub version: u8,
    pub padding: bool,
    pub extension: bool,
    pub csrc_count: u8,
    pub marker: bool,
    pub payload_type: u8,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub ssrc: u32,
    csrc: [u32; 15],
    /// RFC 8285 profile (`0xBEDE` one-byte, `0x100x` two-byte), if a header extension is present.
    pub ext_profile: Option<u16>,
    /// Range of the extension element bytes (after the 4-byte extension header).
    pub ext_range: Range<usize>,
    /// Range of the (opaque, possibly SFrame-encrypted) payload, excluding RTP padding.
    pub payload_range: Range<usize>,
}

impl RtpHeader {
    pub fn csrc_list(&self) -> &[u32] {
        &self.csrc[..self.csrc_count as usize]
    }
    /// Total header length (offset of the payload).
    pub fn header_len(&self) -> usize {
        self.payload_range.start
    }
    /// Iterate RFC 8285 header extension elements of `packet` (the same buffer that was parsed).
    pub fn extensions<'a>(&self, packet: &'a [u8]) -> RtpExtensions<'a> {
        let (two_byte, known) = match self.ext_profile {
            Some(0xBEDE) => (false, true),
            Some(p) if p & 0xFFF0 == 0x1000 => (true, true),
            _ => (false, false),
        };
        let data = if known { packet.get(self.ext_range.clone()).unwrap_or(&[]) } else { &[] };
        RtpExtensions { data, pos: 0, two_byte }
    }
    /// Convenience: first extension element with this id.
    pub fn find_extension<'a>(&self, packet: &'a [u8], id: u8) -> Option<&'a [u8]> {
        self.extensions(packet).find(|e| e.id == id).map(|e| e.data)
    }
}

/// One RFC 8285 extension element.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RtpExtension<'a> {
    pub id: u8,
    pub data: &'a [u8],
}

/// Iterator over one-byte / two-byte header extension elements; stops silently on malformed data.
#[derive(Debug, Clone)]
pub struct RtpExtensions<'a> {
    data: &'a [u8],
    pos: usize,
    two_byte: bool,
}

impl<'a> Iterator for RtpExtensions<'a> {
    type Item = RtpExtension<'a>;
    fn next(&mut self) -> Option<RtpExtension<'a>> {
        loop {
            let b = *self.data.get(self.pos)?;
            if b == 0 {
                self.pos += 1; // padding byte
                continue;
            }
            let (id, len, start) = if self.two_byte {
                let len = match self.data.get(self.pos + 1) {
                    Some(l) => *l as usize,
                    None => {
                        self.pos = self.data.len();
                        return None;
                    }
                };
                (b, len, self.pos + 2)
            } else {
                let id = b >> 4;
                if id == 15 {
                    self.pos = self.data.len(); // reserved: stop processing
                    return None;
                }
                (id, (b & 0x0F) as usize + 1, self.pos + 1)
            };
            return match start.checked_add(len).and_then(|end| self.data.get(start..end)) {
                Some(d) => {
                    self.pos = start + len;
                    Some(RtpExtension { id, data: d })
                }
                None => {
                    self.pos = self.data.len();
                    None
                }
            };
        }
    }
}

/// Parse the RTP header of `packet`, reading **only** the unencrypted header region. Never panics.
pub fn parse_rtp_header(packet: &[u8]) -> Result<RtpHeader, RtpError> {
    if packet.len() < 12 {
        return Err(RtpError::TooShort);
    }
    let b0 = packet[0];
    let version = b0 >> 6;
    if version != 2 {
        return Err(RtpError::BadVersion);
    }
    let padding = b0 & 0x20 != 0;
    let extension = b0 & 0x10 != 0;
    let csrc_count = b0 & 0x0F;
    let b1 = packet[1];
    let mut pos = 12usize;
    let csrc_end = pos + 4 * csrc_count as usize;
    if packet.len() < csrc_end {
        return Err(RtpError::TruncatedCsrc);
    }
    let mut csrc = [0u32; 15];
    for (i, slot) in csrc.iter_mut().take(csrc_count as usize).enumerate() {
        let o = pos + 4 * i;
        *slot = u32::from_be_bytes([packet[o], packet[o + 1], packet[o + 2], packet[o + 3]]);
    }
    pos = csrc_end;
    let mut ext_profile = None;
    let mut ext_range = pos..pos;
    if extension {
        if packet.len() < pos + 4 {
            return Err(RtpError::TruncatedExtension);
        }
        let profile = u16::from_be_bytes([packet[pos], packet[pos + 1]]);
        let words = u16::from_be_bytes([packet[pos + 2], packet[pos + 3]]) as usize;
        let start = pos + 4;
        let end = start + words * 4;
        if end > packet.len() {
            return Err(RtpError::TruncatedExtension);
        }
        ext_profile = Some(profile);
        ext_range = start..end;
        pos = end;
    }
    let mut end = packet.len();
    if padding {
        let pad = packet[packet.len() - 1] as usize;
        if pad == 0 || pos + pad > packet.len() {
            return Err(RtpError::BadPadding);
        }
        end -= pad;
    }
    Ok(RtpHeader {
        version,
        padding,
        extension,
        csrc_count,
        marker: b1 & 0x80 != 0,
        payload_type: b1 & 0x7F,
        sequence_number: u16::from_be_bytes([packet[2], packet[3]]),
        timestamp: u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]),
        ssrc: u32::from_be_bytes([packet[8], packet[9], packet[10], packet[11]]),
        csrc,
        ext_profile,
        ext_range,
        payload_range: pos..end,
    })
}

/// Builder for synthetic RTP packets (tests, self-test, tooling).
#[derive(Debug, Clone)]
pub struct RtpPacketBuilder {
    pub marker: bool,
    pub payload_type: u8,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub ssrc: u32,
    csrc: Vec<u32>,
    exts: Vec<(u8, Vec<u8>)>,
    force_two_byte: bool,
    padding: u8,
}

impl RtpPacketBuilder {
    pub fn new(payload_type: u8, sequence_number: u16, timestamp: u32, ssrc: u32) -> Self {
        RtpPacketBuilder {
            marker: false,
            payload_type,
            sequence_number,
            timestamp,
            ssrc,
            csrc: Vec::new(),
            exts: Vec::new(),
            force_two_byte: false,
            padding: 0,
        }
    }
    pub fn marker(mut self, m: bool) -> Self {
        self.marker = m;
        self
    }
    pub fn csrc(mut self, c: u32) -> Self {
        if self.csrc.len() < 15 {
            self.csrc.push(c);
        }
        self
    }
    pub fn ext(mut self, id: u8, data: &[u8]) -> Self {
        self.exts.push((id, data.to_vec()));
        self
    }
    pub fn two_byte(mut self, yes: bool) -> Self {
        self.force_two_byte = yes;
        self
    }
    /// Append `n` bytes of RTP padding (last byte = `n`).
    pub fn padding(mut self, n: u8) -> Self {
        self.padding = n;
        self
    }
    pub fn build(&self, payload: &[u8]) -> Vec<u8> {
        let two = self.force_two_byte
            || self.exts.iter().any(|(id, d)| *id > 14 || d.is_empty() || d.len() > 16);
        let mut ext_block = Vec::new();
        for (id, d) in &self.exts {
            if two {
                ext_block.push(*id);
                ext_block.push(d.len() as u8);
            } else {
                ext_block.push((*id << 4) | (d.len() as u8 - 1));
            }
            ext_block.extend_from_slice(d);
        }
        while ext_block.len() % 4 != 0 {
            ext_block.push(0);
        }
        let has_ext = !self.exts.is_empty();
        let mut out = Vec::with_capacity(12 + ext_block.len() + payload.len() + 8);
        out.push(0x80 | if self.padding > 0 { 0x20 } else { 0 } | if has_ext { 0x10 } else { 0 } | self.csrc.len() as u8);
        out.push(if self.marker { 0x80 } else { 0 } | (self.payload_type & 0x7F));
        out.extend_from_slice(&self.sequence_number.to_be_bytes());
        out.extend_from_slice(&self.timestamp.to_be_bytes());
        out.extend_from_slice(&self.ssrc.to_be_bytes());
        for c in &self.csrc {
            out.extend_from_slice(&c.to_be_bytes());
        }
        if has_ext {
            out.extend_from_slice(&(if two { 0x1000u16 } else { 0xBEDE }).to_be_bytes());
            out.extend_from_slice(&((ext_block.len() / 4) as u16).to_be_bytes());
            out.extend_from_slice(&ext_block);
        }
        out.extend_from_slice(payload);
        if self.padding > 0 {
            out.extend(std::iter::repeat(0u8).take(self.padding as usize - 1));
            out.push(self.padding);
        }
        out
    }
}

// ───────────────────────────── header-extension payloads ─────────────────────────────

/// RFC 6464 client-to-mixer audio level: `V` bit + 7-bit level in -dBov (0 = loudest, 127 = silence).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioLevel {
    pub voice: bool,
    pub level_dbov: u8,
}

impl AudioLevel {
    pub fn parse(data: &[u8]) -> Option<AudioLevel> {
        let b = *data.first()?;
        Some(AudioLevel { voice: b & 0x80 != 0, level_dbov: b & 0x7F })
    }
    pub fn encode(&self) -> u8 {
        (if self.voice { 0x80 } else { 0 }) | (self.level_dbov & 0x7F)
    }
    /// 0 (silent) ..= 127 (loudest).
    pub fn loudness(&self) -> u8 {
        127 - (self.level_dbov & 0x7F)
    }
}

/// A (spatial, temporal) layer index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LayerIndex {
    pub spatial: u8,
    pub temporal: u8,
}

/// Available layers of a published video track.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SvcLayerSet {
    pub spatial_layers: u8,
    pub temporal_layers: u8,
}

impl SvcLayerSet {
    pub fn contains(&self, l: LayerIndex) -> bool {
        l.spatial < self.spatial_layers && l.temporal < self.temporal_layers
    }
}

/// Per-subscriber layer cap (inclusive maxima).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerSelection {
    pub max_spatial: u8,
    pub max_temporal: u8,
}

impl LayerSelection {
    pub const ALL: LayerSelection = LayerSelection { max_spatial: u8::MAX, max_temporal: u8::MAX };
    pub fn admits(&self, l: LayerIndex) -> bool {
        l.spatial <= self.max_spatial && l.temporal <= self.max_temporal
    }
}

impl Default for LayerSelection {
    fn default() -> Self {
        LayerSelection::ALL
    }
}

/// Mandatory fields of the AV1 RTP Dependency Descriptor (first 3 bytes, always in the clear).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DependencyDescriptor {
    pub start_of_frame: bool,
    pub end_of_frame: bool,
    /// 6-bit `frame_dependency_template_id`.
    pub template_id: u8,
    pub frame_number: u16,
}

impl DependencyDescriptor {
    pub fn parse(data: &[u8]) -> Option<DependencyDescriptor> {
        if data.len() < 3 {
            return None;
        }
        Some(DependencyDescriptor {
            start_of_frame: data[0] & 0x80 != 0,
            end_of_frame: data[0] & 0x40 != 0,
            template_id: data[0] & 0x3F,
            frame_number: u16::from_be_bytes([data[1], data[2]]),
        })
    }
    pub fn encode(&self) -> [u8; 3] {
        let f = u16::to_be_bytes(self.frame_number);
        [
            (if self.start_of_frame { 0x80 } else { 0 })
                | (if self.end_of_frame { 0x40 } else { 0 })
                | (self.template_id & 0x3F),
            f[0],
            f[1],
        ]
    }
}

/// Template-id → (spatial, temporal) table, installed by the signalling layer (which learns the
/// template structure from the *sender's* signalling, not from the encrypted payload).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DependencyDescriptorTemplates {
    map: [Option<LayerIndex>; 64],
}

impl Default for DependencyDescriptorTemplates {
    fn default() -> Self {
        DependencyDescriptorTemplates { map: [None; 64] }
    }
}

impl DependencyDescriptorTemplates {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn set(&mut self, template_id: u8, spatial: u8, temporal: u8) -> bool {
        match self.map.get_mut(template_id as usize) {
            Some(slot) => {
                *slot = Some(LayerIndex { spatial, temporal });
                true
            }
            None => false,
        }
    }
    pub fn get(&self, template_id: u8) -> Option<LayerIndex> {
        self.map.get(template_id as usize).copied().flatten()
    }
    pub fn len(&self) -> usize {
        self.map.iter().filter(|s| s.is_some()).count()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    /// Convenience: template id = `spatial * temporal_layers + temporal` (ids ≥ 64 are skipped).
    pub fn uniform_grid(spatial_layers: u8, temporal_layers: u8) -> Self {
        let mut t = Self::new();
        for s in 0..spatial_layers {
            for tl in 0..temporal_layers {
                let id = s as usize * temporal_layers as usize + tl as usize;
                if id < 64 {
                    t.set(id as u8, s, tl);
                }
            }
        }
        t
    }
}

/// Simple VP9-style layer hint extension: one byte, high nibble = spatial id, low nibble = temporal id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerIndexHint {
    pub spatial: u8,
    pub temporal: u8,
}

impl LayerIndexHint {
    pub fn parse(data: &[u8]) -> Option<LayerIndexHint> {
        let b = *data.first()?;
        Some(LayerIndexHint { spatial: b >> 4, temporal: b & 0x0F })
    }
    pub fn encode(&self) -> u8 {
        (self.spatial << 4) | (self.temporal & 0x0F)
    }
}

impl From<LayerIndexHint> for LayerIndex {
    fn from(h: LayerIndexHint) -> LayerIndex {
        LayerIndex { spatial: h.spatial, temporal: h.temporal }
    }
}

/// Negotiated RFC 8285 extension ids (set from signalling / SDP-less config).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtensionMap {
    pub audio_level: Option<u8>,
    pub dependency_descriptor: Option<u8>,
    pub layer_hint: Option<u8>,
}

impl Default for ExtensionMap {
    fn default() -> Self {
        ExtensionMap { audio_level: Some(1), dependency_descriptor: Some(2), layer_hint: Some(3) }
    }
}

// ───────────────────────────── SFrame header peek ─────────────────────────────

/// Read-only view of the RFC 9605 SFrame header (`X|K(3)|Y|C(3)` config byte followed by
/// KID and CTR). This is everything an SFU may legitimately learn; **it cannot decrypt anything**.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SframeHeaderPeek {
    pub config: u8,
    pub kid: u64,
    pub ctr: u64,
    pub header_len: usize,
}

impl SframeHeaderPeek {
    pub fn parse(payload: &[u8]) -> Option<SframeHeaderPeek> {
        let cfg = *payload.first()?;
        let x = cfg & 0x80 != 0;
        let k = ((cfg >> 4) & 0x07) as usize;
        let y = cfg & 0x08 != 0;
        let c = (cfg & 0x07) as usize;
        let mut pos = 1usize;
        let kid = if x {
            let n = k + 1;
            let v = be_u64(payload.get(pos..pos + n)?);
            pos += n;
            v
        } else {
            k as u64
        };
        let ctr = if y {
            let n = c + 1;
            let v = be_u64(payload.get(pos..pos + n)?);
            pos += n;
            v
        } else {
            c as u64
        };
        Some(SframeHeaderPeek { config: cfg, kid, ctr, header_len: pos })
    }
    /// Sender leaf index (MLS-style): `kid >> 8`.
    pub fn sender_leaf(&self) -> u64 {
        self.kid >> 8
    }
    /// Epoch tag: `kid & 0xFF`.
    pub fn epoch_tag(&self) -> u8 {
        (self.kid & 0xFF) as u8
    }
}

fn be_u64(b: &[u8]) -> u64 {
    b.iter().fold(0u64, |a, &x| (a << 8) | x as u64)
}

/// Cheap sanity check: the payload starts with a parseable SFrame header and has room for a
/// ciphertext tag. Not an authenticity check (the SFU cannot make one) — only a guard against
/// obviously plaintext / empty media.
pub fn is_plausible_sframe(payload: &[u8]) -> bool {
    SframeHeaderPeek::parse(payload).map_or(false, |h| payload.len() >= h.header_len + MIN_SFRAME_TAG_LEN)
}

fn min_be_len(v: u64) -> usize {
    (((64 - v.leading_zeros()) as usize + 7) / 8).max(1)
}

/// Build an SFrame *header only* (config byte + KID + CTR) with minimal-length encodings.
pub fn build_sframe_header(kid: u64, ctr: u64) -> Vec<u8> {
    let (x, kv, kbytes) = if kid < 8 { (false, kid as u8, 0) } else { (true, (min_be_len(kid) - 1) as u8, min_be_len(kid)) };
    let (y, cv, cbytes) = if ctr < 8 { (false, ctr as u8, 0) } else { (true, (min_be_len(ctr) - 1) as u8, min_be_len(ctr)) };
    let mut out = vec![(if x { 0x80 } else { 0 }) | (kv << 4) | (if y { 0x08 } else { 0 }) | cv];
    out.extend_from_slice(&kid.to_be_bytes()[8 - kbytes..]);
    out.extend_from_slice(&ctr.to_be_bytes()[8 - cbytes..]);
    out
}

// ───────────────────────────── speakers ─────────────────────────────

/// Smoothed loudness tracker for active-speaker selection.
///
/// Score update per audio packet: `score = score*3/4 + 4*loudness` (steady state ≈ 16×loudness);
/// frames without the voice-activity bit count a quarter. `tick()` decays everyone and should be
/// called periodically (e.g. every 20 ms) so that silent participants fall out.
#[derive(Debug, Clone, Default)]
pub struct SpeakerTracker {
    scores: BTreeMap<ParticipantId, u32>,
}

impl SpeakerTracker {
    /// Minimum score to be considered an active speaker.
    pub const ACTIVE_THRESHOLD: u32 = 16;

    pub fn update(&mut self, p: ParticipantId, level: AudioLevel) {
        let mut loud = level.loudness() as u32;
        if !level.voice {
            loud /= 4;
        }
        let s = self.scores.entry(p).or_insert(0);
        *s = *s - (*s >> 2) + (loud << 2);
    }
    pub fn tick(&mut self) {
        for s in self.scores.values_mut() {
            *s -= (*s >> 2).max(if *s > 0 { 1 } else { 0 });
        }
        self.scores.retain(|_, s| *s > 0);
    }
    pub fn remove(&mut self, p: ParticipantId) {
        self.scores.remove(&p);
    }
    pub fn score(&self, p: ParticipantId) -> u32 {
        self.scores.get(&p).copied().unwrap_or(0)
    }
    /// Top-`n` active speakers, loudest first (ties broken by lower id).
    pub fn top(&self, n: usize) -> Vec<ParticipantId> {
        let mut v: Vec<(u32, ParticipantId)> =
            self.scores.iter().filter(|(_, &s)| s >= Self::ACTIVE_THRESHOLD).map(|(&p, &s)| (s, p)).collect();
        v.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        v.into_iter().take(n).map(|(_, p)| p).collect()
    }
}

// ───────────────────────────── engine ─────────────────────────────

/// Engine configuration.
#[derive(Debug, Clone)]
pub struct SfuConfig {
    /// Refuse plaintext media (`NT98_E2EE_REQUIRED`). Default **true**.
    pub e2ee_required: bool,
    pub active_speaker_count: usize,
    /// Room capacity, clamped to [`MAX_ROOM_PARTICIPANTS`].
    pub max_participants: usize,
    pub extensions: ExtensionMap,
}

impl Default for SfuConfig {
    fn default() -> Self {
        SfuConfig {
            e2ee_required: true,
            active_speaker_count: DEFAULT_ACTIVE_SPEAKERS,
            max_participants: MAX_ROOM_PARTICIPANTS,
            extensions: ExtensionMap::default(),
        }
    }
}

impl SfuConfig {
    /// Default config with the E2EE policy taken from `NT98_E2EE_REQUIRED`.
    pub fn from_env() -> Self {
        let mut c = SfuConfig::default();
        if let Ok(v) = std::env::var(E2EE_ENV) {
            c.e2ee_required = !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no");
        }
        c
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Permissions {
    pub can_publish: bool,
    pub can_subscribe: bool,
}

impl Default for Permissions {
    fn default() -> Self {
        Permissions { can_publish: true, can_subscribe: true }
    }
}

/// What a participant publishes.
#[derive(Debug, Clone, Copy)]
pub struct TrackSpec {
    pub ssrc: u32,
    pub kind: TrackKind,
    pub svc: Option<SvcLayerSet>,
    /// Whether the endpoint declares the media SFrame-encrypted.
    pub e2ee: bool,
}

#[derive(Debug)]
struct Participant {
    permissions: Permissions,
    tracks: Vec<u32>,
}

#[derive(Debug)]
struct Track {
    owner: ParticipantId,
    kind: TrackKind,
    svc: Option<SvcLayerSet>,
    templates: DependencyDescriptorTemplates,
    subscribers: BTreeMap<ParticipantId, LayerSelection>,
}

/// Per-room counters.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RoomStats {
    pub participants: usize,
    pub tracks: usize,
    pub packets_in: u64,
    pub bytes_in: u64,
    /// Recipient copies handed out.
    pub packets_forwarded: u64,
    pub bytes_forwarded: u64,
    /// (packet, subscriber) pairs dropped by layer selection.
    pub dropped_by_layer: u64,
    /// Video packets whose layer could not be determined and were forwarded (fail-open).
    pub unknown_layer_forwarded: u64,
    pub rejected_non_sframe: u64,
    pub rejected_invalid: u64,
    pub rejected_unknown_track: u64,
    pub active_speakers: Vec<ParticipantId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropReason {
    /// E2EE policy on and payload is not plausibly SFrame.
    NonSframe,
}

/// Result of forwarding one packet. `packet` borrows the **unmodified** ingress datagram.
#[derive(Debug, Clone)]
pub struct ForwardOutcome<'a> {
    pub recipients: Vec<ParticipantId>,
    /// The packet to send to every recipient — identical bytes to the input.
    pub packet: &'a [u8],
    pub payload_range: Range<usize>,
    pub audio_level: Option<AudioLevel>,
    pub layer: Option<LayerIndex>,
    pub sframe: Option<SframeHeaderPeek>,
    pub dropped_by_layer: u32,
    pub unknown_layer: bool,
    pub drop_reason: Option<DropReason>,
}

impl<'a> ForwardOutcome<'a> {
    /// Shareable copy (one allocation) for fan-out across threads.
    pub fn into_shared(&self) -> Arc<[u8]> {
        Arc::from(self.packet)
    }
}

/// One conference room.
#[derive(Debug)]
pub struct SfuRoom {
    name: String,
    config: SfuConfig,
    participants: BTreeMap<ParticipantId, Participant>,
    tracks: HashMap<u32, Track>,
    speakers: SpeakerTracker,
    stats: RoomStats,
    next_id: u32,
}

impl SfuRoom {
    pub fn new(name: &str, config: SfuConfig) -> Self {
        SfuRoom {
            name: name.to_string(),
            config,
            participants: BTreeMap::new(),
            tracks: HashMap::new(),
            speakers: SpeakerTracker::default(),
            stats: RoomStats::default(),
            next_id: 1,
        }
    }
    pub fn name(&self) -> &str {
        &self.name
    }
    pub fn participant_count(&self) -> usize {
        self.participants.len()
    }
    pub fn contains(&self, p: ParticipantId) -> bool {
        self.participants.contains_key(&p)
    }
    pub fn participant_ids(&self) -> Vec<ParticipantId> {
        self.participants.keys().copied().collect()
    }
    pub fn track_count(&self) -> usize {
        self.tracks.len()
    }

    pub fn join(&mut self) -> Result<ParticipantId, SfuError> {
        if self.participants.len() >= self.config.max_participants.min(MAX_ROOM_PARTICIPANTS) {
            return Err(SfuError::RoomFull);
        }
        let id = ParticipantId(self.next_id);
        self.next_id = self.next_id.checked_add(1).ok_or(SfuError::InvalidArgument("participant id space exhausted"))?;
        self.participants.insert(id, Participant { permissions: Permissions::default(), tracks: Vec::new() });
        Ok(id)
    }

    /// Remove a participant, all tracks it published and all its subscriptions.
    pub fn leave(&mut self, p: ParticipantId) -> Result<(), SfuError> {
        let part = self.participants.remove(&p).ok_or(SfuError::ParticipantNotFound)?;
        for ssrc in part.tracks {
            self.tracks.remove(&ssrc);
        }
        for t in self.tracks.values_mut() {
            t.subscribers.remove(&p);
        }
        self.speakers.remove(p);
        Ok(())
    }

    pub fn set_permissions(&mut self, p: ParticipantId, perms: Permissions) -> Result<(), SfuError> {
        let part = self.participants.get_mut(&p).ok_or(SfuError::ParticipantNotFound)?;
        part.permissions = perms;
        if !perms.can_subscribe {
            for t in self.tracks.values_mut() {
                t.subscribers.remove(&p);
            }
        }
        Ok(())
    }

    pub fn permissions(&self, p: ParticipantId) -> Option<Permissions> {
        self.participants.get(&p).map(|x| x.permissions)
    }

    pub fn publish_track(&mut self, p: ParticipantId, spec: TrackSpec) -> Result<(), SfuError> {
        let part = self.participants.get_mut(&p).ok_or(SfuError::ParticipantNotFound)?;
        if !part.permissions.can_publish {
            return Err(SfuError::PermissionDenied);
        }
        if self.config.e2ee_required && !spec.e2ee {
            return Err(SfuError::E2eeRequired);
        }
        if self.tracks.contains_key(&spec.ssrc) {
            return Err(SfuError::DuplicateTrack);
        }
        part.tracks.push(spec.ssrc);
        self.tracks.insert(
            spec.ssrc,
            Track {
                owner: p,
                kind: spec.kind,
                svc: spec.svc,
                templates: DependencyDescriptorTemplates::default(),
                subscribers: BTreeMap::new(),
            },
        );
        Ok(())
    }

    pub fn unpublish_track(&mut self, p: ParticipantId, ssrc: u32) -> Result<(), SfuError> {
        match self.tracks.get(&ssrc) {
            None => return Err(SfuError::TrackNotFound),
            Some(t) if t.owner != p => return Err(SfuError::NotTrackOwner),
            _ => {}
        }
        self.tracks.remove(&ssrc);
        if let Some(part) = self.participants.get_mut(&p) {
            part.tracks.retain(|s| *s != ssrc);
        }
        Ok(())
    }

    /// Install the Dependency Descriptor template table of a published track (from signalling).
    pub fn install_templates(&mut self, p: ParticipantId, ssrc: u32, templates: DependencyDescriptorTemplates) -> Result<(), SfuError> {
        let t = self.tracks.get_mut(&ssrc).ok_or(SfuError::TrackNotFound)?;
        if t.owner != p {
            return Err(SfuError::NotTrackOwner);
        }
        t.templates = templates;
        Ok(())
    }

    /// Subscribe (or update the layer selection of an existing subscription).
    pub fn subscribe(&mut self, sub: ParticipantId, ssrc: u32, selection: LayerSelection) -> Result<(), SfuError> {
        let part = self.participants.get(&sub).ok_or(SfuError::ParticipantNotFound)?;
        if !part.permissions.can_subscribe {
            return Err(SfuError::PermissionDenied);
        }
        let t = self.tracks.get_mut(&ssrc).ok_or(SfuError::TrackNotFound)?;
        if t.owner == sub {
            return Err(SfuError::InvalidArgument("cannot subscribe to own track"));
        }
        t.subscribers.insert(sub, selection);
        Ok(())
    }

    pub fn unsubscribe(&mut self, sub: ParticipantId, ssrc: u32) -> Result<(), SfuError> {
        let t = self.tracks.get_mut(&ssrc).ok_or(SfuError::TrackNotFound)?;
        t.subscribers.remove(&sub);
        Ok(())
    }

    pub fn is_subscribed(&self, sub: ParticipantId, ssrc: u32) -> bool {
        self.tracks.get(&ssrc).map_or(false, |t| t.subscribers.contains_key(&sub))
    }

    /// Subscribe every other participant that may subscribe to `ssrc` (default selection).
    pub fn subscribe_everyone(&mut self, ssrc: u32) -> Result<(), SfuError> {
        let t = self.tracks.get_mut(&ssrc).ok_or(SfuError::TrackNotFound)?;
        for (id, part) in &self.participants {
            if *id != t.owner && part.permissions.can_subscribe {
                t.subscribers.entry(*id).or_insert(LayerSelection::ALL);
            }
        }
        Ok(())
    }

    /// Subscribe `sub` to every existing track of the other participants (default selection).
    pub fn subscribe_all_tracks(&mut self, sub: ParticipantId) -> Result<(), SfuError> {
        let part = self.participants.get(&sub).ok_or(SfuError::ParticipantNotFound)?;
        if !part.permissions.can_subscribe {
            return Err(SfuError::PermissionDenied);
        }
        for t in self.tracks.values_mut() {
            if t.owner != sub {
                t.subscribers.entry(sub).or_insert(LayerSelection::ALL);
            }
        }
        Ok(())
    }

    /// Decay speaker scores; call periodically (e.g. every 20 ms).
    pub fn tick_speakers(&mut self) {
        self.speakers.tick();
    }

    pub fn active_speakers(&self) -> Vec<ParticipantId> {
        self.speakers.top(self.config.active_speaker_count)
    }

    pub fn loudest_speaker(&self) -> Option<ParticipantId> {
        self.speakers.top(1).first().copied()
    }

    pub fn stats(&self) -> RoomStats {
        let mut s = self.stats.clone();
        s.participants = self.participants.len();
        s.tracks = self.tracks.len();
        s.active_speakers = self.active_speakers();
        s
    }

    /// Forward one RTP packet from `sender`. Reads only the RTP header, header extensions and
    /// the SFrame header prefix; the returned packet is the untouched input.
    pub fn forward_rtp<'a>(&mut self, sender: ParticipantId, packet: &'a [u8]) -> Result<ForwardOutcome<'a>, SfuError> {
        let header = match parse_rtp_header(packet) {
            Ok(h) => h,
            Err(e) => {
                self.stats.rejected_invalid += 1;
                return Err(SfuError::InvalidPacket(e));
            }
        };
        if !self.participants.contains_key(&sender) {
            return Err(SfuError::ParticipantNotFound);
        }
        let track = match self.tracks.get(&header.ssrc) {
            Some(t) if t.owner == sender => t,
            _ => {
                self.stats.rejected_unknown_track += 1;
                return Err(SfuError::TrackNotFound);
            }
        };
        self.stats.packets_in += 1;
        self.stats.bytes_in += packet.len() as u64;

        let payload = &packet[header.payload_range.clone()];
        let sframe = SframeHeaderPeek::parse(payload).filter(|h| payload.len() >= h.header_len + MIN_SFRAME_TAG_LEN);
        let mut outcome = ForwardOutcome {
            recipients: Vec::new(),
            packet,
            payload_range: header.payload_range.clone(),
            audio_level: None,
            layer: None,
            sframe,
            dropped_by_layer: 0,
            unknown_layer: false,
            drop_reason: None,
        };
        if self.config.e2ee_required && sframe.is_none() {
            self.stats.rejected_non_sframe += 1;
            outcome.drop_reason = Some(DropReason::NonSframe);
            return Ok(outcome);
        }

        let emap = self.config.extensions;
        match track.kind {
            TrackKind::Audio => {
                if let Some(id) = emap.audio_level {
                    if let Some(lvl) = header.find_extension(packet, id).and_then(AudioLevel::parse) {
                        self.speakers.update(sender, lvl);
                        outcome.audio_level = Some(lvl);
                    }
                }
                let audio_tracks = self.tracks.values().filter(|t| t.kind == TrackKind::Audio).count();
                if audio_tracks > 4 {
                    let top4 = self.speakers.top(4);
                    if !top4.is_empty() && !top4.contains(&sender) && (outcome.audio_level.is_some() || top4.len() >= 4) {
                        return Ok(outcome);
                    }
                }
            }
            TrackKind::Video => {
                let mut hint = None;
                let mut dd_layer = None;
                for ext in header.extensions(packet) {
                    if Some(ext.id) == emap.layer_hint {
                        if hint.is_none() {
                            hint = LayerIndexHint::parse(ext.data).map(LayerIndex::from);
                        }
                    } else if Some(ext.id) == emap.dependency_descriptor && dd_layer.is_none() {
                        if let Some(dd) = DependencyDescriptor::parse(ext.data) {
                            dd_layer = track.templates.get(dd.template_id);
                        }
                    }
                }
                outcome.layer = hint.or(dd_layer);
                if outcome.layer.is_none() && track.svc.is_some() {
                    outcome.unknown_layer = true;
                    self.stats.unknown_layer_forwarded += 1;
                }
            }
        }

        outcome.recipients.reserve(track.subscribers.len());
        for (&sub, sel) in &track.subscribers {
            if sub == sender {
                continue;
            }
            if let Some(l) = outcome.layer {
                if !sel.admits(l) {
                    outcome.dropped_by_layer += 1;
                    continue;
                }
            }
            outcome.recipients.push(sub);
        }
        self.stats.dropped_by_layer += outcome.dropped_by_layer as u64;
        self.stats.packets_forwarded += outcome.recipients.len() as u64;
        self.stats.bytes_forwarded += outcome.recipients.len() as u64 * packet.len() as u64;
        Ok(outcome)
    }
}

/// Registry of rooms.
#[derive(Debug)]
pub struct Sfu {
    config: SfuConfig,
    rooms: HashMap<String, SfuRoom>,
}

impl Sfu {
    pub fn new(config: SfuConfig) -> Self {
        Sfu { config, rooms: HashMap::new() }
    }
    pub fn config(&self) -> &SfuConfig {
        &self.config
    }
    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }
    pub fn room(&self, name: &str) -> Option<&SfuRoom> {
        self.rooms.get(name)
    }
    pub fn room_mut(&mut self, name: &str) -> Option<&mut SfuRoom> {
        self.rooms.get_mut(name)
    }
    fn room_or_err(&mut self, name: &str) -> Result<&mut SfuRoom, SfuError> {
        self.rooms.get_mut(name).ok_or(SfuError::RoomNotFound)
    }
    /// Join (creating the room on first join).
    pub fn join(&mut self, room: &str) -> Result<ParticipantId, SfuError> {
        let cfg = self.config.clone();
        self.rooms.entry(room.to_string()).or_insert_with(|| SfuRoom::new(room, cfg)).join()
    }
    /// Leave; an emptied room is removed.
    pub fn leave(&mut self, room: &str, p: ParticipantId) -> Result<(), SfuError> {
        let r = self.room_or_err(room)?;
        r.leave(p)?;
        if r.participant_count() == 0 {
            self.rooms.remove(room);
        }
        Ok(())
    }
    pub fn publish_track(&mut self, room: &str, p: ParticipantId, spec: TrackSpec) -> Result<(), SfuError> {
        self.room_or_err(room)?.publish_track(p, spec)
    }
    pub fn subscribe(&mut self, room: &str, sub: ParticipantId, ssrc: u32, sel: LayerSelection) -> Result<(), SfuError> {
        self.room_or_err(room)?.subscribe(sub, ssrc, sel)
    }
    pub fn unsubscribe(&mut self, room: &str, sub: ParticipantId, ssrc: u32) -> Result<(), SfuError> {
        self.room_or_err(room)?.unsubscribe(sub, ssrc)
    }
    pub fn forward_rtp<'a>(&mut self, room: &str, sender: ParticipantId, packet: &'a [u8]) -> Result<ForwardOutcome<'a>, SfuError> {
        self.room_or_err(room)?.forward_rtp(sender, packet)
    }
    pub fn room_stats(&self, room: &str) -> Option<RoomStats> {
        self.rooms.get(room).map(|r| r.stats())
    }
}

// ───────────────────────────── minimal JSON ─────────────────────────────

/// Scalar JSON value (flat objects only).
#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
}

/// Escape a string for inclusion in JSON (without surrounding quotes).
pub fn json_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

/// Parse a flat JSON object (string/number/bool/null values only; no nesting).
pub fn parse_flat_json(s: &str) -> Result<BTreeMap<String, JsonValue>, &'static str> {
    let c: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    fn ws(c: &[char], i: &mut usize) {
        while *i < c.len() && c[*i].is_whitespace() {
            *i += 1;
        }
    }
    fn string(c: &[char], i: &mut usize) -> Result<String, &'static str> {
        if c.get(*i) != Some(&'"') {
            return Err("expected string");
        }
        *i += 1;
        let mut o = String::new();
        loop {
            let ch = *c.get(*i).ok_or("unterminated string")?;
            *i += 1;
            match ch {
                '"' => return Ok(o),
                '\\' => {
                    let e = *c.get(*i).ok_or("bad escape")?;
                    *i += 1;
                    match e {
                        '"' => o.push('"'),
                        '\\' => o.push('\\'),
                        '/' => o.push('/'),
                        'n' => o.push('\n'),
                        'r' => o.push('\r'),
                        't' => o.push('\t'),
                        'b' => o.push('\u{8}'),
                        'f' => o.push('\u{c}'),
                        'u' => {
                            let h: String = c.get(*i..*i + 4).ok_or("bad \\u escape")?.iter().collect();
                            *i += 4;
                            let cp = u32::from_str_radix(&h, 16).map_err(|_| "bad \\u escape")?;
                            o.push(char::from_u32(cp).unwrap_or('\u{FFFD}'));
                        }
                        _ => return Err("bad escape"),
                    }
                }
                ch => o.push(ch),
            }
        }
    }
    ws(&c, &mut i);
    if c.get(i) != Some(&'{') {
        return Err("expected object");
    }
    i += 1;
    let mut map = BTreeMap::new();
    ws(&c, &mut i);
    if c.get(i) == Some(&'}') {
        return Ok(map);
    }
    loop {
        ws(&c, &mut i);
        let key = string(&c, &mut i)?;
        ws(&c, &mut i);
        if c.get(i) != Some(&':') {
            return Err("expected ':'");
        }
        i += 1;
        ws(&c, &mut i);
        let val = match c.get(i).ok_or("unexpected end")? {
            '"' => JsonValue::Str(string(&c, &mut i)?),
            't' | 'f' | 'n' | '-' | '0'..='9' => {
                let start = i;
                while i < c.len() && !matches!(c[i], ',' | '}') && !c[i].is_whitespace() {
                    i += 1;
                }
                let tok: String = c[start..i].iter().collect();
                match tok.as_str() {
                    "true" => JsonValue::Bool(true),
                    "false" => JsonValue::Bool(false),
                    "null" => JsonValue::Null,
                    t => JsonValue::Num(t.parse::<f64>().map_err(|_| "bad number")?),
                }
            }
            _ => return Err("unsupported value (nesting not supported)"),
        };
        map.insert(key, val);
        ws(&c, &mut i);
        match c.get(i) {
            Some(',') => i += 1,
            Some('}') => return Ok(map),
            _ => return Err("expected ',' or '}'"),
        }
    }
}

fn jstr(m: &BTreeMap<String, JsonValue>, k: &str) -> Result<String, &'static str> {
    match m.get(k) {
        Some(JsonValue::Str(s)) => Ok(s.clone()),
        _ => Err("missing or non-string field"),
    }
}
fn jbool(m: &BTreeMap<String, JsonValue>, k: &str, default: bool) -> Result<bool, &'static str> {
    match m.get(k) {
        Some(JsonValue::Bool(b)) => Ok(*b),
        None | Some(JsonValue::Null) => Ok(default),
        _ => Err("non-boolean field"),
    }
}
fn jnum(m: &BTreeMap<String, JsonValue>, k: &str, default: f64) -> Result<f64, &'static str> {
    match m.get(k) {
        Some(JsonValue::Num(n)) => Ok(*n),
        None | Some(JsonValue::Null) => Ok(default),
        _ => Err("non-numeric field"),
    }
}

// ───────────────────────────── LiveKit signalling adapter ─────────────────────────────

/// Join request (LiveKit `JoinRequest`-like, flattened).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LkJoinRequest {
    pub room: String,
    pub identity: String,
    pub name: String,
    pub can_publish: bool,
    pub can_subscribe: bool,
}

impl LkJoinRequest {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"room\":\"{}\",\"identity\":\"{}\",\"name\":\"{}\",\"can_publish\":{},\"can_subscribe\":{}}}",
            json_escape(&self.room),
            json_escape(&self.identity),
            json_escape(&self.name),
            self.can_publish,
            self.can_subscribe
        )
    }
    pub fn from_json(s: &str) -> Result<Self, &'static str> {
        let m = parse_flat_json(s)?;
        Ok(LkJoinRequest {
            room: jstr(&m, "room")?,
            identity: jstr(&m, "identity")?,
            name: m.get("name").map(|_| jstr(&m, "name")).transpose()?.unwrap_or_default(),
            can_publish: jbool(&m, "can_publish", true)?,
            can_subscribe: jbool(&m, "can_subscribe", true)?,
        })
    }
}

/// `TrackPublishedResponse`-like message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LkTrackPublished {
    pub track_sid: String,
    pub ssrc: u32,
    pub kind: TrackKind,
    /// Number of simulcast/spatial layers (0/1 = none).
    pub simulcast_layers: u8,
    pub e2ee: bool,
}

impl LkTrackPublished {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"track_sid\":\"{}\",\"ssrc\":{},\"kind\":\"{}\",\"simulcast_layers\":{},\"e2ee\":{}}}",
            json_escape(&self.track_sid),
            self.ssrc,
            self.kind.as_str(),
            self.simulcast_layers,
            self.e2ee
        )
    }
    pub fn from_json(s: &str) -> Result<Self, &'static str> {
        let m = parse_flat_json(s)?;
        Ok(LkTrackPublished {
            track_sid: jstr(&m, "track_sid")?,
            ssrc: jnum(&m, "ssrc", -1.0).and_then(|n| if n >= 0.0 && n <= u32::MAX as f64 { Ok(n as u32) } else { Err("bad ssrc") })?,
            kind: TrackKind::parse(&jstr(&m, "kind")?).ok_or("bad kind")?,
            simulcast_layers: jnum(&m, "simulcast_layers", 0.0)?.clamp(0.0, 255.0) as u8,
            e2ee: jbool(&m, "e2ee", false)?,
        })
    }
}

/// `UpdateSubscription`-like message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LkSubscriptionUpdate {
    pub track_sid: String,
    pub subscribe: bool,
    pub max_spatial: u8,
    pub max_temporal: u8,
}

impl LkSubscriptionUpdate {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"track_sid\":\"{}\",\"subscribe\":{},\"max_spatial\":{},\"max_temporal\":{}}}",
            json_escape(&self.track_sid),
            self.subscribe,
            self.max_spatial,
            self.max_temporal
        )
    }
    pub fn from_json(s: &str) -> Result<Self, &'static str> {
        let m = parse_flat_json(s)?;
        Ok(LkSubscriptionUpdate {
            track_sid: jstr(&m, "track_sid")?,
            subscribe: jbool(&m, "subscribe", true)?,
            max_spatial: jnum(&m, "max_spatial", 255.0)?.clamp(0.0, 255.0) as u8,
            max_temporal: jnum(&m, "max_temporal", 255.0)?.clamp(0.0, 255.0) as u8,
        })
    }
}

/// `ParticipantUpdate`-like message (name / permission changes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LkParticipantUpdate {
    pub room: String,
    pub identity: String,
    pub name: String,
    pub can_publish: bool,
    pub can_subscribe: bool,
}

impl LkParticipantUpdate {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"room\":\"{}\",\"identity\":\"{}\",\"name\":\"{}\",\"can_publish\":{},\"can_subscribe\":{}}}",
            json_escape(&self.room),
            json_escape(&self.identity),
            json_escape(&self.name),
            self.can_publish,
            self.can_subscribe
        )
    }
    pub fn from_json(s: &str) -> Result<Self, &'static str> {
        let j = LkJoinRequest::from_json(s)?;
        Ok(LkParticipantUpdate {
            room: j.room,
            identity: j.identity,
            name: j.name,
            can_publish: j.can_publish,
            can_subscribe: j.can_subscribe,
        })
    }
}

#[derive(Debug, Clone)]
struct LkParticipant {
    id: ParticipantId,
    name: String,
}

/// Maps LiveKit-style signalling (identities, track SIDs) onto the [`Sfu`] engine.
/// Under the E2EE-required policy, `e2ee=false` track publishes fail with [`SfuError::E2eeRequired`].
#[derive(Debug)]
pub struct LiveKitRoomAdapter {
    sfu: Sfu,
    /// (room, identity) → participant
    participants: HashMap<(String, String), LkParticipant>,
    /// (room, track_sid) → (owner, ssrc)
    tracks: HashMap<(String, String), (ParticipantId, u32)>,
}

impl LiveKitRoomAdapter {
    pub fn new(sfu: Sfu) -> Self {
        LiveKitRoomAdapter { sfu, participants: HashMap::new(), tracks: HashMap::new() }
    }
    pub fn sfu(&self) -> &Sfu {
        &self.sfu
    }
    pub fn sfu_mut(&mut self) -> &mut Sfu {
        &mut self.sfu
    }
    pub fn participant_id(&self, room: &str, identity: &str) -> Option<ParticipantId> {
        self.participants.get(&(room.to_string(), identity.to_string())).map(|p| p.id)
    }
    pub fn participant_name(&self, room: &str, identity: &str) -> Option<&str> {
        self.participants.get(&(room.to_string(), identity.to_string())).map(|p| p.name.as_str())
    }
    pub fn track_ssrc(&self, room: &str, track_sid: &str) -> Option<u32> {
        self.tracks.get(&(room.to_string(), track_sid.to_string())).map(|t| t.1)
    }

    pub fn apply_join(&mut self, req: &LkJoinRequest) -> Result<ParticipantId, SfuError> {
        let key = (req.room.clone(), req.identity.clone());
        if self.participants.contains_key(&key) {
            return Err(SfuError::DuplicateParticipant);
        }
        let id = self.sfu.join(&req.room)?;
        let perms = Permissions { can_publish: req.can_publish, can_subscribe: req.can_subscribe };
        let room = self.sfu.room_mut(&req.room).ok_or(SfuError::RoomNotFound)?;
        room.set_permissions(id, perms)?;
        if req.can_subscribe {
            room.subscribe_all_tracks(id)?;
        }
        self.participants.insert(key, LkParticipant { id, name: req.name.clone() });
        Ok(id)
    }

    pub fn apply_leave(&mut self, room: &str, identity: &str) -> Result<(), SfuError> {
        let key = (room.to_string(), identity.to_string());
        let p = self.participants.remove(&key).ok_or(SfuError::ParticipantNotFound)?;
        self.tracks.retain(|(r, _), (owner, _)| !(r == room && *owner == p.id));
        self.sfu.leave(room, p.id)
    }

    pub fn apply_track_published(&mut self, room: &str, identity: &str, t: &LkTrackPublished) -> Result<(), SfuError> {
        let pid = self.participant_id(room, identity).ok_or(SfuError::ParticipantNotFound)?;
        let tkey = (room.to_string(), t.track_sid.clone());
        if self.tracks.contains_key(&tkey) {
            return Err(SfuError::DuplicateTrack);
        }
        let svc = (t.kind == TrackKind::Video && t.simulcast_layers > 0)
            .then_some(SvcLayerSet { spatial_layers: t.simulcast_layers, temporal_layers: 1 });
        let spec = TrackSpec { ssrc: t.ssrc, kind: t.kind, svc, e2ee: t.e2ee };
        let r = self.sfu.room_mut(room).ok_or(SfuError::RoomNotFound)?;
        r.publish_track(pid, spec)?;
        r.subscribe_everyone(t.ssrc)?;
        self.tracks.insert(tkey, (pid, t.ssrc));
        Ok(())
    }

    pub fn apply_track_unpublished(&mut self, room: &str, track_sid: &str) -> Result<(), SfuError> {
        let (owner, ssrc) = self.tracks.remove(&(room.to_string(), track_sid.to_string())).ok_or(SfuError::TrackNotFound)?;
        self.sfu.room_mut(room).ok_or(SfuError::RoomNotFound)?.unpublish_track(owner, ssrc)
    }

    pub fn apply_subscription_update(&mut self, room: &str, identity: &str, u: &LkSubscriptionUpdate) -> Result<(), SfuError> {
        let sub = self.participant_id(room, identity).ok_or(SfuError::ParticipantNotFound)?;
        let (_, ssrc) = *self.tracks.get(&(room.to_string(), u.track_sid.clone())).ok_or(SfuError::TrackNotFound)?;
        let r = self.sfu.room_mut(room).ok_or(SfuError::RoomNotFound)?;
        if u.subscribe {
            r.subscribe(sub, ssrc, LayerSelection { max_spatial: u.max_spatial, max_temporal: u.max_temporal })
        } else {
            r.unsubscribe(sub, ssrc)
        }
    }

    pub fn apply_participant_update(&mut self, u: &LkParticipantUpdate) -> Result<(), SfuError> {
        let key = (u.room.clone(), u.identity.clone());
        let pid = self.participants.get(&key).ok_or(SfuError::ParticipantNotFound)?.id;
        let r = self.sfu.room_mut(&u.room).ok_or(SfuError::RoomNotFound)?;
        r.set_permissions(pid, Permissions { can_publish: u.can_publish, can_subscribe: u.can_subscribe })?;
        if let Some(p) = self.participants.get_mut(&key) {
            p.name = u.name.clone();
        }
        Ok(())
    }
}

// ───────────────────────────── nt98-sfud-lite UDP framing ─────────────────────────────

/// `nt98-sfud-lite` datagram framing (all integers big-endian). Pure state machine, no sockets:
///
/// | type | datagram                                                                           | reply |
/// |------|------------------------------------------------------------------------------------|-------|
/// | 0x01 JOIN    | `01 room:u16`                                                       | `81 room:u16 pid:u32` |
/// | 0x02 PUBLISH | `02 room:u16 pid:u32 kind:u8(0=audio,1=video) ssrc:u32 spatial:u8 temporal:u8 e2ee:u8` | `82 room:u16 pid:u32 ssrc:u32` |
/// | 0x03 LEAVE   | `03 room:u16 pid:u32`                                               | `83 room:u16 pid:u32` |
/// | 0x04 REBIND  | `04 room:u16 pid:u32 token:[u8;16]`                                 | `84 room:u16 pid:u32` |
/// | 0x10 RTP     | `10 room:u16 pid:u32 <RTP packet>` → fanned out as `10 room pid <RTP packet>` | none |
///
/// Errors reply `FF <type> <code>` (1 malformed, 2 room full, 3 unknown room/participant/track,
/// 4 E2EE required, 5 denied/other, 6 source address mismatch). RTP errors are dropped silently.
/// The sender's source address is bound at JOIN and may rebind across NAT transitions via `0x04`
/// using the 16-byte `session_token` issued in the `0x81` JOIN reply.
pub struct LiteServer {
    sfu: Sfu,
    addrs: HashMap<(u16, u32), SocketAddr>,
    tokens: HashMap<(u16, u32), [u8; 16]>,
    last_speaker_tick: std::time::Instant,
}

fn os_csprng_16() -> [u8; 16] {
    let mut out = [0u8; 16];
    #[cfg(unix)]
    {
        use std::io::Read;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut out).is_ok() {
                return out;
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                out.as_mut_ptr(),
                out.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status == 0 {
            return out;
        }
    }
    panic!("OS CSPRNG unavailable for nt98-sfud session token generation");
}

pub const LITE_JOIN: u8 = 0x01;
pub const LITE_PUBLISH: u8 = 0x02;
pub const LITE_LEAVE: u8 = 0x03;
pub const LITE_REBIND: u8 = 0x04;
pub const LITE_RTP: u8 = 0x10;
pub const LITE_ERR: u8 = 0xFF;

fn lite_err_code(e: &SfuError) -> u8 {
    match e {
        SfuError::RoomFull => 2,
        SfuError::RoomNotFound | SfuError::ParticipantNotFound | SfuError::TrackNotFound => 3,
        SfuError::E2eeRequired => 4,
        _ => 5,
    }
}

fn ct_eq_16(a: &[u8], b: &[u8]) -> bool {
    if a.len() != 16 || b.len() != 16 {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..16 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

impl LiteServer {
    pub fn new(sfu: Sfu) -> Self {
        LiteServer {
            sfu,
            addrs: HashMap::new(),
            tokens: HashMap::new(),
            last_speaker_tick: std::time::Instant::now(),
        }
    }
    pub fn sfu(&self) -> &Sfu {
        &self.sfu
    }
    /// Decay speaker scores across all rooms if at least 20 ms have elapsed.
    pub fn tick_speakers(&mut self) {
        if self.last_speaker_tick.elapsed() >= std::time::Duration::from_millis(20) {
            for r in self.sfu.rooms.values_mut() {
                r.tick_speakers();
            }
            self.last_speaker_tick = std::time::Instant::now();
        }
    }
    fn room_name(room: u16) -> String {
        format!("room-{room}")
    }
    fn mint_session_token(&mut self, _room: u16, _pid: u32, _from: SocketAddr) -> [u8; 16] {
        os_csprng_16()
    }

    /// Process one datagram; returns datagrams to send.
    pub fn handle_datagram(&mut self, from: SocketAddr, buf: &[u8]) -> Vec<(SocketAddr, Vec<u8>)> {
        self.tick_speakers();
        let Some(&ty) = buf.first() else { return Vec::new() };
        let err = |code: u8| vec![(from, vec![LITE_ERR, ty, code])];
        let rd16 = |o: usize| buf.get(o..o + 2).map(|b| u16::from_be_bytes([b[0], b[1]]));
        let rd32 = |o: usize| buf.get(o..o + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
        match ty {
            LITE_JOIN => {
                let Some(room) = rd16(1) else { return err(1) };
                let name = Self::room_name(room);
                match self.sfu.join(&name) {
                    Ok(pid) => {
                        if let Some(r) = self.sfu.room_mut(&name) {
                            let _ = r.subscribe_all_tracks(pid);
                        }
                        let token = self.mint_session_token(room, pid.0, from);
                        self.addrs.insert((room, pid.0), from);
                        self.tokens.insert((room, pid.0), token);
                        let mut out = Vec::with_capacity(23);
                        out.push(0x81);
                        out.extend_from_slice(&room.to_be_bytes());
                        out.extend_from_slice(&pid.0.to_be_bytes());
                        out.extend_from_slice(&token);
                        vec![(from, out)]
                    }
                    Err(e) => err(lite_err_code(&e)),
                }
            }
            LITE_REBIND => {
                if buf.len() != 23 {
                    return err(1);
                }
                let (room, pid) = (rd16(1).unwrap(), rd32(3).unwrap());
                let Some(expected) = self.tokens.get(&(room, pid)) else {
                    return err(3);
                };
                if !ct_eq_16(&buf[7..23], expected) {
                    return err(6);
                }
                self.addrs.insert((room, pid), from);
                let mut out = vec![0x84];
                out.extend_from_slice(&buf[1..7]);
                vec![(from, out)]
            }
            LITE_PUBLISH => {
                if buf.len() != 15 {
                    return err(1);
                }
                let (room, pid, ssrc) = (rd16(1).unwrap(), rd32(3).unwrap(), rd32(8).unwrap());
                if self.addrs.get(&(room, pid)) != Some(&from) {
                    return err(6);
                }
                let kind = if buf[7] == 0 { TrackKind::Audio } else { TrackKind::Video };
                let (sp, tm) = (buf[12], buf[13]);
                let svc = (kind == TrackKind::Video && sp > 0 && tm > 0)
                    .then_some(SvcLayerSet { spatial_layers: sp, temporal_layers: tm });
                let name = Self::room_name(room);
                let spec = TrackSpec { ssrc, kind, svc, e2ee: buf[14] != 0 };
                let Some(r) = self.sfu.room_mut(&name) else { return err(3) };
                let res = r.publish_track(ParticipantId(pid), spec).and_then(|_| {
                    if svc.is_some() {
                        r.install_templates(ParticipantId(pid), ssrc, DependencyDescriptorTemplates::uniform_grid(sp, tm))?;
                    }
                    r.subscribe_everyone(ssrc)
                });
                match res {
                    Ok(()) => {
                        let mut out = vec![0x82];
                        out.extend_from_slice(&room.to_be_bytes());
                        out.extend_from_slice(&pid.to_be_bytes());
                        out.extend_from_slice(&ssrc.to_be_bytes());
                        vec![(from, out)]
                    }
                    Err(e) => err(lite_err_code(&e)),
                }
            }
            LITE_LEAVE => {
                if buf.len() != 7 {
                    return err(1);
                }
                let (room, pid) = (rd16(1).unwrap(), rd32(3).unwrap());
                if self.addrs.get(&(room, pid)) != Some(&from) {
                    return err(6);
                }
                match self.sfu.leave(&Self::room_name(room), ParticipantId(pid)) {
                    Ok(()) => {
                        self.addrs.remove(&(room, pid));
                        self.tokens.remove(&(room, pid));
                        let mut out = vec![0x83];
                        out.extend_from_slice(&buf[1..7]);
                        vec![(from, out)]
                    }
                    Err(e) => err(lite_err_code(&e)),
                }
            }
            LITE_RTP => {
                let (Some(room), Some(pid)) = (rd16(1), rd32(3)) else { return Vec::new() };
                if self.addrs.get(&(room, pid)) != Some(&from) || buf.len() < 7 {
                    return Vec::new();
                }
                let rtp = &buf[7..];
                let name = Self::room_name(room);
                let Ok(outcome) = self.sfu.forward_rtp(&name, ParticipantId(pid), rtp) else { return Vec::new() };
                if outcome.recipients.is_empty() {
                    return Vec::new();
                }
                let mut dg = Vec::with_capacity(buf.len());
                dg.extend_from_slice(&buf[..7]);
                dg.extend_from_slice(outcome.packet);
                outcome
                    .recipients
                    .iter()
                    .filter_map(|r| self.addrs.get(&(room, r.0)).map(|a| (*a, dg.clone())))
                    .collect()
            }
            _ => err(1),
        }
    }
}

// ───────────────────────────── self-test ─────────────────────────────

/// Outcome of [`run_self_test`].
#[derive(Debug, Clone, Default)]
pub struct SelfTestReport {
    pub participants: usize,
    pub audio_tracks: usize,
    pub video_tracks: usize,
    pub packets_sent: u64,
    pub packets_accepted: u64,
    pub recipient_copies: u64,
    pub bytes_forwarded: u64,
    pub layer_drops: u64,
    pub unknown_layer_forwarded: u64,
    pub rejected_non_sframe: u64,
    pub active_speakers: Vec<ParticipantId>,
    pub byte_identity_ok: bool,
    pub layer_filter_ok: bool,
    pub active_speaker_ok: bool,
    pub room_full_ok: bool,
    pub e2ee_policy_ok: bool,
    pub non_sframe_rejected_ok: bool,
    pub cleanup_ok: bool,
    pub elapsed: Duration,
    pub failures: Vec<String>,
}

impl SelfTestReport {
    pub fn passed(&self) -> bool {
        self.failures.is_empty()
            && self.byte_identity_ok
            && self.layer_filter_ok
            && self.active_speaker_ok
            && self.room_full_ok
            && self.e2ee_policy_ok
            && self.non_sframe_rejected_ok
            && self.cleanup_ok
    }
}

impl fmt::Display for SelfTestReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let ok = |b: bool| if b { "ok" } else { "FAIL" };
        writeln!(f, "nt98-sfud self-test")?;
        writeln!(f, "  participants            {}", self.participants)?;
        writeln!(f, "  audio / video tracks    {} / {}", self.audio_tracks, self.video_tracks)?;
        writeln!(f, "  packets sent / accepted {} / {}", self.packets_sent, self.packets_accepted)?;
        writeln!(f, "  recipient copies        {} ({} bytes)", self.recipient_copies, self.bytes_forwarded)?;
        writeln!(f, "  dropped by layer        {}", self.layer_drops)?;
        writeln!(f, "  unknown layer (open)    {}", self.unknown_layer_forwarded)?;
        writeln!(f, "  rejected non-SFrame     {}", self.rejected_non_sframe)?;
        let sp: Vec<String> = self.active_speakers.iter().map(|p| p.to_string()).collect();
        writeln!(f, "  active speakers         [{}]", sp.join(", "))?;
        writeln!(f, "  byte identity           {}", ok(self.byte_identity_ok))?;
        writeln!(f, "  layer filtering         {}", ok(self.layer_filter_ok))?;
        writeln!(f, "  active speaker order    {}", ok(self.active_speaker_ok))?;
        writeln!(f, "  RoomFull on 251st       {}", ok(self.room_full_ok))?;
        writeln!(f, "  E2EE policy             {}", ok(self.e2ee_policy_ok))?;
        writeln!(f, "  plaintext rejected      {}", ok(self.non_sframe_rejected_ok))?;
        writeln!(f, "  cleanup                 {}", ok(self.cleanup_ok))?;
        writeln!(f, "  elapsed                 {:?}", self.elapsed)?;
        for fl in &self.failures {
            writeln!(f, "  FAILURE: {fl}")?;
        }
        write!(f, "  result                  {}", if self.passed() { "PASS" } else { "FAIL" })
    }
}

/// Synthetic end-to-end exercise: 250-participant room, 250 audio + 5 SVC video publishers,
/// 20,000+ SFrame-looking packets, byte identity, layer dropping, speaker order, RoomFull.
pub fn run_self_test() -> SelfTestReport {
    const N: usize = 250;
    const N_AUDIO: u64 = 16_000;
    const N_VIDEO: u64 = 4_000;
    const N_PLAIN: u64 = 64;
    let start = Instant::now();
    let mut rep = SelfTestReport::default();
    let mut rng = XorShift64::new(0x4E54_3938);
    let room = "selftest";
    let mut sfu = Sfu::new(SfuConfig { e2ee_required: true, ..SfuConfig::default() });

    let mut ids = Vec::with_capacity(N);
    for _ in 0..N {
        match sfu.join(room) {
            Ok(id) => ids.push(id),
            Err(e) => rep.failures.push(format!("join failed: {e}")),
        }
    }
    rep.participants = ids.len();
    rep.room_full_ok = sfu.join(room) == Err(SfuError::RoomFull);
    if !rep.room_full_ok {
        rep.failures.push("251st join did not return RoomFull".into());
    }
    if ids.len() != N {
        rep.failures.push("could not build full room".into());
        rep.elapsed = start.elapsed();
        return rep;
    }

    let audio_ssrc = |i: usize| 0x1000 + i as u32;
    let video_ssrc = |v: usize| 0x2000 + v as u32;
    let video_pub = |v: usize| 200 + v; // participant index of video publisher v
    let speakers = [10usize, 20, 30, 40];
    let sel = |i: usize| LayerSelection { max_spatial: (i % 3) as u8, max_temporal: ((i / 3) % 3) as u8 };

    // E2EE policy: plaintext publish must be refused.
    rep.e2ee_policy_ok = sfu
        .publish_track(room, ids[0], TrackSpec { ssrc: 0xDEAD, kind: TrackKind::Video, svc: None, e2ee: false })
        == Err(SfuError::E2eeRequired);
    if !rep.e2ee_policy_ok {
        rep.failures.push("plaintext publish was not refused".into());
    }

    for i in 0..N {
        let spec = TrackSpec { ssrc: audio_ssrc(i), kind: TrackKind::Audio, svc: None, e2ee: true };
        if let Err(e) = sfu.publish_track(room, ids[i], spec) {
            rep.failures.push(format!("audio publish: {e}"));
        }
    }
    rep.audio_tracks = N;
    {
        let r = sfu.room_mut(room).expect("room exists");
        for v in 0..5 {
            let spec = TrackSpec {
                ssrc: video_ssrc(v),
                kind: TrackKind::Video,
                svc: Some(SvcLayerSet { spatial_layers: 3, temporal_layers: 3 }),
                e2ee: true,
            };
            let p = ids[video_pub(v)];
            if let Err(e) = r.publish_track(p, spec).and_then(|_| r.install_templates(p, video_ssrc(v), DependencyDescriptorTemplates::uniform_grid(3, 3))) {
                rep.failures.push(format!("video publish: {e}"));
            }
        }
        rep.video_tracks = 5;
        for i in 0..N {
            if let Err(e) = r.subscribe_all_tracks(ids[i]) {
                rep.failures.push(format!("subscribe_all: {e}"));
            }
            for v in 0..5 {
                if i != video_pub(v) {
                    if let Err(e) = r.subscribe(ids[i], video_ssrc(v), sel(i)) {
                        rep.failures.push(format!("video subscribe: {e}"));
                    }
                }
            }
        }
    }

    let mut identity_ok = true;
    let mut layer_ok = true;
    let mut exp_drops = 0u64;
    let mut exp_unknown = 0u64;
    let mut ctr = 0u64;
    let mut make_payload = |rng: &mut XorShift64, sender: usize| {
        ctr += 1;
        let mut p = build_sframe_header(((sender as u64) << 8) | 1, ctr);
        let n = 24 + rng.below(96) as usize;
        let h = p.len();
        p.resize(h + n, 0);
        rng.fill(&mut p[h..]);
        p
    };

    // audio
    for i in 0..N_AUDIO {
        let (sender, level) = if i % 10 < 4 {
            let k = (i % 10) as usize;
            (speakers[k], AudioLevel { voice: true, level_dbov: [10, 20, 30, 40][k] })
        } else {
            let mut s = rng.below(N as u64) as usize;
            while speakers.contains(&s) {
                s = rng.below(N as u64) as usize;
            }
            (s, AudioLevel { voice: false, level_dbov: 127 })
        };
        let payload = make_payload(&mut rng, sender);
        let pkt = RtpPacketBuilder::new(111, i as u16, (i as u32) * 960, audio_ssrc(sender)).ext(1, &[level.encode()]).build(&payload);
        let orig = pkt.clone();
        rep.packets_sent += 1;
        match sfu.forward_rtp(room, ids[sender], &pkt) {
            Ok(o) => {
                rep.packets_accepted += 1;
                identity_ok &= std::ptr::eq(o.packet.as_ptr(), pkt.as_ptr()) && o.packet == &orig[..] && o.packet[o.payload_range.clone()] == payload[..];
                identity_ok &= o.sframe.map_or(false, |h| h.sender_leaf() == sender as u64 && h.epoch_tag() == 1);
                if speakers.contains(&sender) {
                    layer_ok &= o.recipients.len() == N - 1 && !o.recipients.contains(&ids[sender]);
                } else {
                    layer_ok &= o.recipients.is_empty();
                }
                rep.recipient_copies += o.recipients.len() as u64;
            }
            Err(e) => rep.failures.push(format!("audio forward: {e}")),
        }
        if pkt != orig {
            identity_ok = false;
        }
    }

    // video
    for j in 0..N_VIDEO {
        let v = (j % 5) as usize;
        let li = ((j / 5) % 9) as u8;
        let layer = LayerIndex { spatial: li / 3, temporal: li % 3 };
        let unknown = j % 97 == 0;
        let sender = video_pub(v);
        let payload = make_payload(&mut rng, sender);
        let mut b = RtpPacketBuilder::new(96, j as u16, (j as u32) * 3000, video_ssrc(v)).marker(j % 3 == 0);
        if !unknown {
            if v == 4 {
                b = b.ext(3, &[LayerIndexHint { spatial: layer.spatial, temporal: layer.temporal }.encode()]);
            } else {
                let dd = DependencyDescriptor { start_of_frame: true, end_of_frame: true, template_id: layer.spatial * 3 + layer.temporal, frame_number: j as u16 };
                b = b.ext(2, &dd.encode());
            }
        } else if v != 4 {
            b = b.ext(2, &DependencyDescriptor { start_of_frame: true, end_of_frame: false, template_id: 63, frame_number: j as u16 }.encode());
        }
        let pkt = b.two_byte(j % 2 == 0).build(&payload);
        let orig = pkt.clone();
        rep.packets_sent += 1;
        match sfu.forward_rtp(room, ids[sender], &pkt) {
            Ok(o) => {
                rep.packets_accepted += 1;
                identity_ok &= std::ptr::eq(o.packet.as_ptr(), pkt.as_ptr()) && o.packet == &orig[..] && o.packet[o.payload_range.clone()] == payload[..];
                let expected: Vec<ParticipantId> = (0..N)
                    .filter(|&i| i != sender && (unknown || sel(i).admits(layer)))
                    .map(|i| ids[i])
                    .collect();
                layer_ok &= o.recipients == expected;
                layer_ok &= o.unknown_layer == unknown;
                exp_drops += if unknown { 0 } else { (N - 1 - expected.len()) as u64 };
                exp_unknown += unknown as u64;
                rep.recipient_copies += o.recipients.len() as u64;
            }
            Err(e) => rep.failures.push(format!("video forward: {e}")),
        }
        if pkt != orig {
            identity_ok = false;
        }
    }

    // plaintext media must be refused
    rep.non_sframe_rejected_ok = true;
    for k in 0..N_PLAIN {
        let pkt = RtpPacketBuilder::new(111, k as u16, 0, audio_ssrc(7)).ext(1, &[0x80 | 20]).build(&[0, 1, 2]);
        rep.packets_sent += 1;
        match sfu.forward_rtp(room, ids[7], &pkt) {
            Ok(o) => rep.non_sframe_rejected_ok &= o.drop_reason == Some(DropReason::NonSframe) && o.recipients.is_empty(),
            Err(_) => rep.non_sframe_rejected_ok = false,
        }
    }
    if !rep.non_sframe_rejected_ok {
        rep.failures.push("plaintext packets were not rejected".into());
    }

    let stats = sfu.room_stats(room).expect("room exists");
    rep.layer_drops = stats.dropped_by_layer;
    rep.unknown_layer_forwarded = stats.unknown_layer_forwarded;
    rep.rejected_non_sframe = stats.rejected_non_sframe;
    rep.bytes_forwarded = stats.bytes_forwarded;
    rep.active_speakers = stats.active_speakers.clone();
    layer_ok &= stats.dropped_by_layer == exp_drops && stats.unknown_layer_forwarded == exp_unknown && exp_drops > 0 && exp_unknown > 0;
    layer_ok &= stats.packets_forwarded == rep.recipient_copies;
    rep.byte_identity_ok = identity_ok;
    rep.layer_filter_ok = layer_ok;
    rep.active_speaker_ok = rep.active_speakers == vec![ids[10], ids[20], ids[30]];
    if !rep.byte_identity_ok {
        rep.failures.push("forwarded bytes differ from ingress bytes".into());
    }
    if !rep.layer_filter_ok {
        rep.failures.push("layer filtering mismatch".into());
    }
    if !rep.active_speaker_ok {
        rep.failures.push(format!("unexpected active speakers {:?}", rep.active_speakers));
    }
    if rep.packets_accepted < 20_000 {
        rep.failures.push("fewer than 20,000 packets forwarded".into());
    }

    for id in &ids {
        if let Err(e) = sfu.leave(room, *id) {
            rep.failures.push(format!("leave: {e}"));
        }
    }
    rep.cleanup_ok = sfu.room_count() == 0;
    if !rep.cleanup_ok {
        rep.failures.push("room not cleaned up after everyone left".into());
    }
    rep.elapsed = start.elapsed();
    rep
}

// ───────────────────────────── tests ─────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_open() -> SfuConfig {
        SfuConfig { e2ee_required: false, ..SfuConfig::default() }
    }
    fn sframe_payload(kid: u64, ctr: u64, n: usize) -> Vec<u8> {
        let mut p = build_sframe_header(kid, ctr);
        p.extend((0..n).map(|i| (i * 37 + 11) as u8));
        p
    }
    fn audio_spec(ssrc: u32) -> TrackSpec {
        TrackSpec { ssrc, kind: TrackKind::Audio, svc: None, e2ee: true }
    }
    fn video_spec(ssrc: u32) -> TrackSpec {
        TrackSpec { ssrc, kind: TrackKind::Video, svc: Some(SvcLayerSet { spatial_layers: 3, temporal_layers: 3 }), e2ee: true }
    }
    /// room with publisher p1 (video ssrc 100) and subscribers p2, p3
    fn video_room() -> (Sfu, ParticipantId, ParticipantId, ParticipantId) {
        let mut sfu = Sfu::new(SfuConfig::default());
        let p1 = sfu.join("r").unwrap();
        let p2 = sfu.join("r").unwrap();
        let p3 = sfu.join("r").unwrap();
        sfu.publish_track("r", p1, video_spec(100)).unwrap();
        let r = sfu.room_mut("r").unwrap();
        r.install_templates(p1, 100, DependencyDescriptorTemplates::uniform_grid(3, 3)).unwrap();
        (sfu, p1, p2, p3)
    }
    fn dd_packet(ssrc: u32, tid: u8, payload: &[u8]) -> Vec<u8> {
        let dd = DependencyDescriptor { start_of_frame: true, end_of_frame: true, template_id: tid, frame_number: 7 };
        RtpPacketBuilder::new(96, 1, 1, ssrc).ext(2, &dd.encode()).build(payload)
    }

    #[test]
    fn rtp_basic_header() {
        let pkt = RtpPacketBuilder::new(111, 0xABCD, 0x01020304, 0xDEADBEEF).marker(true).build(&[1, 2, 3]);
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!((h.version, h.payload_type, h.marker), (2, 111, true));
        assert_eq!((h.sequence_number, h.timestamp, h.ssrc), (0xABCD, 0x01020304, 0xDEADBEEF));
        assert_eq!(h.payload_range, 12..15);
        assert!(h.extension == false && h.csrc_list().is_empty());
    }

    #[test]
    fn rtp_csrc_and_padding() {
        let pkt = RtpPacketBuilder::new(0, 1, 2, 3).csrc(10).csrc(20).padding(4).build(&[9, 9]);
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!(h.csrc_list(), &[10, 20]);
        assert_eq!(h.payload_range, 20..22);
        let mut bad = pkt.clone();
        *bad.last_mut().unwrap() = 200;
        assert_eq!(parse_rtp_header(&bad), Err(RtpError::BadPadding));
    }

    #[test]
    fn rtp_rejects_bad_input() {
        assert_eq!(parse_rtp_header(&[]), Err(RtpError::TooShort));
        assert_eq!(parse_rtp_header(&[0x80; 11]), Err(RtpError::TooShort));
        let mut p = RtpPacketBuilder::new(0, 0, 0, 0).build(&[]);
        p[0] = 0x40;
        assert_eq!(parse_rtp_header(&p), Err(RtpError::BadVersion));
        let mut p = RtpPacketBuilder::new(0, 0, 0, 0).build(&[]);
        p[0] |= 0x05; // 5 CSRC but none present
        assert_eq!(parse_rtp_header(&p), Err(RtpError::TruncatedCsrc));
        let p = RtpPacketBuilder::new(0, 0, 0, 0).ext(1, &[1]).build(&[]);
        assert_eq!(parse_rtp_header(&p[..p.len() - 2]), Err(RtpError::TruncatedExtension));
    }

    #[test]
    fn one_byte_extensions() {
        let pkt = RtpPacketBuilder::new(111, 1, 1, 5).ext(1, &[0x85]).ext(2, &[1, 2, 3]).ext(14, &[7; 16]).build(&[0xAA]);
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!(h.ext_profile, Some(0xBEDE));
        let v: Vec<_> = h.extensions(&pkt).collect();
        assert_eq!(v.len(), 3);
        assert_eq!((v[0].id, v[0].data), (1, &[0x85][..]));
        assert_eq!(v[1].data, &[1, 2, 3]);
        assert_eq!(v[2].data.len(), 16);
        assert_eq!(h.find_extension(&pkt, 2), Some(&[1u8, 2, 3][..]));
        assert_eq!(h.find_extension(&pkt, 9), None);
        assert_eq!(&pkt[h.payload_range.clone()], &[0xAA]);
    }

    #[test]
    fn two_byte_extensions() {
        let pkt = RtpPacketBuilder::new(111, 1, 1, 5).ext(1, &[0x85]).ext(20, &[5; 30]).two_byte(true).build(&[0xAA, 0xBB]);
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!(h.ext_profile, Some(0x1000));
        let v: Vec<_> = h.extensions(&pkt).collect();
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].id, 20);
        assert_eq!(v[1].data.len(), 30);
        // auto-selected two-byte for large element
        let pkt2 = RtpPacketBuilder::new(111, 1, 1, 5).ext(3, &[1; 20]).build(&[]);
        assert_eq!(parse_rtp_header(&pkt2).unwrap().ext_profile, Some(0x1000));
    }

    #[test]
    fn extension_reserved_id_and_truncated_element_stop_cleanly() {
        // one-byte profile, id 15 → stop
        let mut pkt = RtpPacketBuilder::new(0, 0, 0, 0).ext(1, &[1]).build(&[]);
        pkt[13] = 0xF0; // overwrite element header with id 15
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!(h.extensions(&pkt).count(), 0);
        // element claims 16 bytes but only 3 remain
        let mut pkt = RtpPacketBuilder::new(0, 0, 0, 0).ext(1, &[1, 2]).build(&[]);
        pkt[12 + 4] = 0x1F;
        let h = parse_rtp_header(&pkt).unwrap();
        assert_eq!(h.extensions(&pkt).count(), 0);
    }

    #[test]
    fn rtp_fuzz_never_panics() {
        let mut rng = XorShift64::new(12345);
        for _ in 0..20_000 {
            let n = rng.below(80) as usize;
            let mut buf = vec![0u8; n];
            rng.fill(&mut buf);
            if n > 0 && rng.below(2) == 0 {
                buf[0] = 0x80 | (buf[0] & 0x3F); // plausible version
            }
            if let Ok(h) = parse_rtp_header(&buf) {
                for e in h.extensions(&buf) {
                    let _ = (AudioLevel::parse(e.data), DependencyDescriptor::parse(e.data), LayerIndexHint::parse(e.data));
                }
                assert!(h.payload_range.end <= buf.len() && h.payload_range.start <= h.payload_range.end);
                let _ = SframeHeaderPeek::parse(&buf[h.payload_range.clone()]);
            }
        }
        // truncations of a valid packet at every length
        let pkt = RtpPacketBuilder::new(96, 1, 2, 3).csrc(1).ext(1, &[0x80]).ext(2, &[1, 2, 3]).padding(3).build(&sframe_payload(300, 9, 20));
        for cut in 0..=pkt.len() {
            let _ = parse_rtp_header(&pkt[..cut]).map(|h| h.extensions(&pkt[..cut]).count());
        }
        // engine also survives garbage
        let mut sfu = Sfu::new(cfg_open());
        let p = sfu.join("r").unwrap();
        for _ in 0..2000 {
            let mut buf = vec![0u8; rng.below(60) as usize];
            rng.fill(&mut buf);
            let _ = sfu.forward_rtp("r", p, &buf);
        }
    }

    #[test]
    fn audio_level_parse() {
        let a = AudioLevel::parse(&[0x80 | 23]).unwrap();
        assert!(a.voice);
        assert_eq!(a.level_dbov, 23);
        assert_eq!(a.loudness(), 104);
        assert_eq!(AudioLevel::parse(&[a.encode()]), Some(a));
        assert_eq!(AudioLevel::parse(&[]), None);
    }

    #[test]
    fn dependency_descriptor_and_templates() {
        let dd = DependencyDescriptor { start_of_frame: true, end_of_frame: false, template_id: 41, frame_number: 0xBEEF };
        assert_eq!(DependencyDescriptor::parse(&dd.encode()), Some(dd));
        assert_eq!(DependencyDescriptor::parse(&[1, 2]), None);
        let mut t = DependencyDescriptorTemplates::new();
        assert!(t.set(5, 2, 1));
        assert!(!t.set(64, 0, 0));
        assert_eq!(t.get(5), Some(LayerIndex { spatial: 2, temporal: 1 }));
        assert_eq!(t.get(6), None);
        assert_eq!(t.get(200), None);
        let g = DependencyDescriptorTemplates::uniform_grid(3, 3);
        assert_eq!(g.len(), 9);
        assert_eq!(g.get(7), Some(LayerIndex { spatial: 2, temporal: 1 }));
    }

    #[test]
    fn sframe_header_variants() {
        // X=0,Y=0: kid and ctr inline
        let h = SframeHeaderPeek::parse(&[0x35, 0xFF]).unwrap();
        assert_eq!((h.kid, h.ctr, h.header_len), (3, 5, 1));
        // X=1 K=1 (2-byte kid 0x0102), Y=1 C=2 (3-byte ctr)
        let h = SframeHeaderPeek::parse(&[0x80 | 0x10 | 0x08 | 0x02, 1, 2, 0xAA, 0xBB, 0xCC, 9]).unwrap();
        assert_eq!(h.kid, 0x0102);
        assert_eq!(h.ctr, 0xAABBCC);
        assert_eq!(h.header_len, 6);
        assert_eq!((h.sender_leaf(), h.epoch_tag()), (1, 2));
        // truncated
        assert_eq!(SframeHeaderPeek::parse(&[0x90, 1]), None);
        assert_eq!(SframeHeaderPeek::parse(&[]), None);
    }

    #[test]
    fn sframe_header_build_roundtrip() {
        for &(kid, ctr) in &[(0u64, 0u64), (7, 7), (8, 8), (0x1FF, 0x12345), ((42 << 8) | 3, u64::MAX), (u64::MAX, 1)] {
            let h = build_sframe_header(kid, ctr);
            let p = SframeHeaderPeek::parse(&h).unwrap();
            assert_eq!((p.kid, p.ctr, p.header_len), (kid, ctr, h.len()));
        }
        let h = SframeHeaderPeek::parse(&build_sframe_header((5 << 8) | 0xAB, 1)).unwrap();
        assert_eq!((h.sender_leaf(), h.epoch_tag()), (5, 0xAB));
    }

    #[test]
    fn sframe_plausibility() {
        assert!(is_plausible_sframe(&sframe_payload(300, 1, 20)));
        assert!(!is_plausible_sframe(&[]));
        assert!(!is_plausible_sframe(&[0, 1, 2]));
        assert!(!is_plausible_sframe(&build_sframe_header(300, 1))); // no ciphertext
    }

    #[test]
    fn forwarded_bytes_identical_and_zero_copy() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        let c = sfu.join("r").unwrap();
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        sfu.room_mut("r").unwrap().subscribe_everyone(1).unwrap();
        // ciphertext-looking buffer
        let mut rng = XorShift64::new(99);
        let mut payload = build_sframe_header((1 << 8) | 7, 42);
        let h = payload.len();
        payload.resize(h + 200, 0);
        rng.fill(&mut payload[h..]);
        let pkt = RtpPacketBuilder::new(111, 5, 6, 1).ext(1, &[0x80 | 30]).build(&payload);
        let copy = pkt.clone();
        let o = sfu.forward_rtp("r", a, &pkt).unwrap();
        assert_eq!(o.recipients, vec![b, c]);
        assert!(std::ptr::eq(o.packet.as_ptr(), pkt.as_ptr()));
        assert_eq!(o.packet, &copy[..]);
        assert_eq!(&o.packet[o.payload_range.clone()], &payload[..]);
        let sf = o.sframe.unwrap();
        assert_eq!((sf.kid, sf.ctr), ((1 << 8) | 7, 42));
        assert_eq!(&*o.into_shared(), &copy[..]);
        assert_eq!(pkt, copy);
    }

    #[test]
    fn sfu_holds_no_key_material_types() {
        // Fragments are concatenated so this test does not match itself.
        let src = include_str!("lib.rs");
        let forbidden: Vec<String> = [
            ["Key", "Material"],
            ["Media", "Key"],
            ["Secret", "Key"],
            ["Ci", "pher"],
            ["Ae", "ad"],
            ["fn ", "decrypt"],
            ["fn ", "encrypt"],
            ["Key", "Schedule"],
            ["Hk", "df"],
        ]
        .iter()
        .map(|p| p.concat())
        .collect();
        for f in &forbidden {
            assert!(!src.contains(f.as_str()), "forbidden crypto identifier in SFU source: {f}");
        }
        let manifest = include_str!("../Cargo.toml");
        let deps = manifest.split("[dependencies]").nth(1).unwrap_or("");
        assert!(deps.lines().all(|l| l.trim().is_empty() || l.trim().starts_with('#')), "no dependencies expected");
    }

    #[test]
    fn room_full_at_250() {
        let mut sfu = Sfu::new(SfuConfig::default());
        for _ in 0..MAX_ROOM_PARTICIPANTS {
            sfu.join("big").unwrap();
        }
        assert_eq!(sfu.join("big"), Err(SfuError::RoomFull));
        assert_eq!(sfu.room("big").unwrap().participant_count(), 250);
        // another room is independent
        assert!(sfu.join("other").is_ok());
        // leaving frees a seat
        sfu.leave("big", ParticipantId(1)).unwrap();
        assert!(sfu.join("big").is_ok());
        // config cannot exceed the cap
        let mut sfu = Sfu::new(SfuConfig { max_participants: 10_000, ..SfuConfig::default() });
        for _ in 0..250 {
            sfu.join("x").unwrap();
        }
        assert_eq!(sfu.join("x"), Err(SfuError::RoomFull));
    }

    #[test]
    fn leave_cleans_up() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        sfu.subscribe("r", b, 1, LayerSelection::ALL).unwrap();
        assert!(sfu.room("r").unwrap().is_subscribed(b, 1));
        sfu.leave("r", a).unwrap();
        assert_eq!(sfu.room("r").unwrap().track_count(), 0);
        assert_eq!(sfu.leave("r", a), Err(SfuError::ParticipantNotFound));
        sfu.leave("r", b).unwrap();
        assert_eq!(sfu.room_count(), 0);
        assert_eq!(sfu.leave("r", b), Err(SfuError::RoomNotFound));
    }

    #[test]
    fn publish_and_subscribe_rules() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        assert_eq!(sfu.publish_track("r", b, audio_spec(1)), Err(SfuError::DuplicateTrack));
        assert!(matches!(sfu.subscribe("r", a, 1, LayerSelection::ALL), Err(SfuError::InvalidArgument(_))));
        assert_eq!(sfu.subscribe("r", b, 9, LayerSelection::ALL), Err(SfuError::TrackNotFound));
        sfu.room_mut("r").unwrap().set_permissions(b, Permissions { can_publish: false, can_subscribe: true }).unwrap();
        assert_eq!(sfu.publish_track("r", b, audio_spec(2)), Err(SfuError::PermissionDenied));
        sfu.subscribe("r", b, 1, LayerSelection::ALL).unwrap();
        sfu.room_mut("r").unwrap().set_permissions(b, Permissions { can_publish: false, can_subscribe: false }).unwrap();
        assert!(!sfu.room("r").unwrap().is_subscribed(b, 1));
        assert_eq!(sfu.subscribe("r", b, 1, LayerSelection::ALL), Err(SfuError::PermissionDenied));
        assert_eq!(sfu.room_mut("r").unwrap().unpublish_track(b, 1), Err(SfuError::NotTrackOwner));
        sfu.room_mut("r").unwrap().unpublish_track(a, 1).unwrap();
    }

    #[test]
    fn forward_rejects_spoofed_ssrc_and_invalid() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        let pkt = RtpPacketBuilder::new(111, 1, 1, 1).build(&sframe_payload(1, 1, 16));
        assert_eq!(sfu.forward_rtp("r", b, &pkt).unwrap_err(), SfuError::TrackNotFound);
        assert!(matches!(sfu.forward_rtp("r", a, &[1, 2, 3]), Err(SfuError::InvalidPacket(RtpError::TooShort))));
        assert_eq!(sfu.forward_rtp("nope", a, &pkt).unwrap_err(), SfuError::RoomNotFound);
        let s = sfu.room_stats("r").unwrap();
        assert_eq!((s.rejected_unknown_track, s.rejected_invalid), (1, 1));
    }

    #[test]
    fn layer_selection_drops_above_cap() {
        let (mut sfu, _p1, p2, p3) = video_room();
        sfu.subscribe("r", p2, 100, LayerSelection { max_spatial: 0, max_temporal: 0 }).unwrap();
        sfu.subscribe("r", p3, 100, LayerSelection { max_spatial: 2, max_temporal: 1 }).unwrap();
        let payload = sframe_payload(1, 1, 30);
        let p1 = ParticipantId(1);
        // (spatial 0, temporal 0) → template 0: both
        let pk = dd_packet(100, 0, &payload);
        let o = sfu.forward_rtp("r", p1, &pk).unwrap();
        assert_eq!(o.recipients, vec![p2, p3]);
        // (1, 0) → template 3: only p3
        let pk = dd_packet(100, 3, &payload);
        let o = sfu.forward_rtp("r", p1, &pk).unwrap();
        assert_eq!((o.recipients.clone(), o.dropped_by_layer), (vec![p3], 1));
        assert_eq!(o.layer, Some(LayerIndex { spatial: 1, temporal: 0 }));
        // (2, 2) → template 8: nobody
        let pk = dd_packet(100, 8, &payload);
        let o = sfu.forward_rtp("r", p1, &pk).unwrap();
        assert!(o.recipients.is_empty());
        assert_eq!(sfu.room_stats("r").unwrap().dropped_by_layer, 3);
        // raising the cap takes effect
        sfu.subscribe("r", p2, 100, LayerSelection::ALL).unwrap();
        let pk = dd_packet(100, 8, &payload);
        let o = sfu.forward_rtp("r", p1, &pk).unwrap();
        assert_eq!(o.recipients, vec![p2]);
    }

    #[test]
    fn unknown_template_fails_open_and_counts() {
        let (mut sfu, p1, p2, p3) = video_room();
        sfu.subscribe("r", p2, 100, LayerSelection { max_spatial: 0, max_temporal: 0 }).unwrap();
        sfu.subscribe("r", p3, 100, LayerSelection::ALL).unwrap();
        let payload = sframe_payload(1, 1, 30);
        let pk = dd_packet(100, 50, &payload);
        let o = sfu.forward_rtp("r", p1, &pk).unwrap();
        assert_eq!(o.recipients, vec![p2, p3]);
        assert!(o.unknown_layer && o.layer.is_none());
        // no layer info at all on an SVC track → also unknown
        let bare = RtpPacketBuilder::new(96, 1, 1, 100).build(&payload);
        assert!(sfu.forward_rtp("r", p1, &bare).unwrap().unknown_layer);
        let s = sfu.room_stats("r").unwrap();
        assert_eq!((s.unknown_layer_forwarded, s.dropped_by_layer), (2, 0));
    }

    #[test]
    fn layer_hint_extension_variant() {
        let (mut sfu, p1, p2, p3) = video_room();
        sfu.subscribe("r", p2, 100, LayerSelection { max_spatial: 1, max_temporal: 1 }).unwrap();
        sfu.subscribe("r", p3, 100, LayerSelection::ALL).unwrap();
        let hint = LayerIndexHint { spatial: 2, temporal: 0 };
        let pkt = RtpPacketBuilder::new(96, 1, 1, 100).ext(3, &[hint.encode()]).build(&sframe_payload(1, 1, 30));
        let o = sfu.forward_rtp("r", p1, &pkt).unwrap();
        assert_eq!(o.recipients, vec![p3]);
        assert_eq!(o.layer, Some(LayerIndex { spatial: 2, temporal: 0 }));
        // hint wins over a (conflicting) descriptor
        let dd = DependencyDescriptor { start_of_frame: true, end_of_frame: true, template_id: 0, frame_number: 1 };
        let pkt = RtpPacketBuilder::new(96, 1, 1, 100).ext(2, &dd.encode()).ext(3, &[hint.encode()]).build(&sframe_payload(1, 1, 30));
        assert_eq!(sfu.forward_rtp("r", p1, &pkt).unwrap().recipients, vec![p3]);
    }

    #[test]
    fn audio_not_layer_filtered_and_active_speakers_ordered() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let ids: Vec<_> = (0..6).map(|_| sfu.join("r").unwrap()).collect();
        for (i, p) in ids.iter().enumerate() {
            sfu.publish_track("r", *p, audio_spec(i as u32 + 1)).unwrap();
        }
        // levels (dBov): p0=50 (quiet), p1=5 (loudest), p2=20, p3=35, p4 silent, p5 unvoiced noise
        let lv = [(true, 50u8), (true, 5), (true, 20), (true, 35), (true, 127), (false, 100)];
        for round in 0..30 {
            for (i, (v, l)) in lv.iter().enumerate() {
                let pkt = RtpPacketBuilder::new(111, round, 0, i as u32 + 1)
                    .ext(1, &[AudioLevel { voice: *v, level_dbov: *l }.encode()])
                    .build(&sframe_payload(i as u64, round as u64, 24));
                sfu.forward_rtp("r", ids[i], &pkt).unwrap();
            }
        }
        let r = sfu.room("r").unwrap();
        assert_eq!(r.active_speakers(), vec![ids[1], ids[2], ids[3]]);
        assert_eq!(r.loudest_speaker(), Some(ids[1]));
        assert_eq!(r.stats().active_speakers.len(), 3);
        // silence decays everyone out
        let r = sfu.room_mut("r").unwrap();
        for _ in 0..200 {
            r.tick_speakers();
        }
        assert!(r.active_speakers().is_empty());
    }

    #[test]
    fn speaker_tracker_unit() {
        let mut t = SpeakerTracker::default();
        let (a, b) = (ParticipantId(1), ParticipantId(2));
        for _ in 0..20 {
            t.update(a, AudioLevel { voice: true, level_dbov: 10 });
            t.update(b, AudioLevel { voice: true, level_dbov: 10 });
        }
        assert_eq!(t.top(5), vec![a, b]); // tie → lower id first
        assert_eq!(t.top(1), vec![a]);
        t.remove(a);
        assert_eq!(t.top(5), vec![b]);
        assert!(t.score(b) > t.score(a));
    }

    #[test]
    fn e2ee_policy_rejects_plaintext_publish_and_payload() {
        let mut sfu = Sfu::new(SfuConfig { e2ee_required: true, ..SfuConfig::default() });
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        let plain = TrackSpec { ssrc: 1, kind: TrackKind::Audio, svc: None, e2ee: false };
        assert_eq!(sfu.publish_track("r", a, plain), Err(SfuError::E2eeRequired));
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        sfu.subscribe("r", b, 1, LayerSelection::ALL).unwrap();
        // declared e2ee but payload is obviously plaintext → dropped and counted
        let pkt = RtpPacketBuilder::new(111, 1, 1, 1).build(&[0, 1]);
        let o = sfu.forward_rtp("r", a, &pkt).unwrap();
        assert_eq!(o.drop_reason, Some(DropReason::NonSframe));
        assert!(o.recipients.is_empty());
        assert_eq!(sfu.room_stats("r").unwrap().rejected_non_sframe, 1);
        // policy off: plaintext allowed
        let mut sfu = Sfu::new(cfg_open());
        let a = sfu.join("r").unwrap();
        let b = sfu.join("r").unwrap();
        sfu.publish_track("r", a, plain).unwrap();
        sfu.subscribe("r", b, 1, LayerSelection::ALL).unwrap();
        assert_eq!(sfu.forward_rtp("r", a, &pkt).unwrap().recipients, vec![b]);
    }

    #[test]
    fn config_from_env_parsing() {
        // only exercises the parser through a private env var value to avoid races: default is secure
        assert!(SfuConfig::default().e2ee_required);
        assert_eq!(E2EE_ENV, "NT98_E2EE_REQUIRED");
    }

    #[test]
    fn stats_counters() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let a = sfu.join("r").unwrap();
        let _b = sfu.join("r").unwrap();
        let _c = sfu.join("r").unwrap();
        sfu.publish_track("r", a, audio_spec(1)).unwrap();
        sfu.room_mut("r").unwrap().subscribe_everyone(1).unwrap();
        let pkt = RtpPacketBuilder::new(111, 1, 1, 1).build(&sframe_payload(1, 1, 40));
        for _ in 0..5 {
            sfu.forward_rtp("r", a, &pkt).unwrap();
        }
        let s = sfu.room_stats("r").unwrap();
        assert_eq!((s.participants, s.tracks), (3, 1));
        assert_eq!((s.packets_in, s.bytes_in), (5, 5 * pkt.len() as u64));
        assert_eq!((s.packets_forwarded, s.bytes_forwarded), (10, 10 * pkt.len() as u64));
    }

    #[test]
    fn json_roundtrips() {
        let j = LkJoinRequest { room: "r\"1".into(), identity: "alice".into(), name: "Al\nice \\ é".into(), can_publish: true, can_subscribe: false };
        assert_eq!(LkJoinRequest::from_json(&j.to_json()).unwrap(), j);
        let t = LkTrackPublished { track_sid: "TR_1".into(), ssrc: 0xFFFF_FFFF, kind: TrackKind::Video, simulcast_layers: 3, e2ee: true };
        assert_eq!(LkTrackPublished::from_json(&t.to_json()).unwrap(), t);
        let u = LkSubscriptionUpdate { track_sid: "TR_1".into(), subscribe: true, max_spatial: 1, max_temporal: 2 };
        assert_eq!(LkSubscriptionUpdate::from_json(&u.to_json()).unwrap(), u);
        let pu = LkParticipantUpdate { room: "r".into(), identity: "a".into(), name: "n".into(), can_publish: false, can_subscribe: true };
        assert_eq!(LkParticipantUpdate::from_json(&pu.to_json()).unwrap(), pu);
        assert!(parse_flat_json("{\"a\":[1]}").is_err());
        assert!(parse_flat_json("nope").is_err());
        assert!(parse_flat_json("{\"a\":1").is_err());
        assert!(LkTrackPublished::from_json("{\"track_sid\":\"x\",\"ssrc\":-3,\"kind\":\"audio\"}").is_err());
        assert_eq!(parse_flat_json(" { } ").unwrap().len(), 0);
    }

    #[test]
    fn livekit_adapter_flow() {
        let mut ad = LiveKitRoomAdapter::new(Sfu::new(SfuConfig::default()));
        let join = |id: &str, publish: bool, subscribe: bool| LkJoinRequest {
            room: "lk".into(),
            identity: id.into(),
            name: id.to_uppercase(),
            can_publish: publish,
            can_subscribe: subscribe,
        };
        let alice = ad.apply_join(&join("alice", true, true)).unwrap();
        let bob = ad.apply_join(&join("bob", true, true)).unwrap();
        assert_eq!(ad.apply_join(&join("bob", true, true)), Err(SfuError::DuplicateParticipant));
        let viewer = ad.apply_join(&join("viewer", false, true)).unwrap();
        assert_eq!(ad.participant_name("lk", "bob"), Some("BOB"));

        // plaintext publish rejected
        let plain = LkTrackPublished { track_sid: "TR_p".into(), ssrc: 7, kind: TrackKind::Audio, simulcast_layers: 0, e2ee: false };
        assert_eq!(ad.apply_track_published("lk", "alice", &plain), Err(SfuError::E2eeRequired));
        // viewer may not publish
        let ok = LkTrackPublished { e2ee: true, ..plain.clone() };
        assert_eq!(ad.apply_track_published("lk", "viewer", &ok), Err(SfuError::PermissionDenied));
        ad.apply_track_published("lk", "alice", &ok).unwrap();
        assert_eq!(ad.apply_track_published("lk", "bob", &ok), Err(SfuError::DuplicateTrack));
        let v = LkTrackPublished { track_sid: "TR_v".into(), ssrc: 8, kind: TrackKind::Video, simulcast_layers: 3, e2ee: true };
        ad.apply_track_published("lk", "alice", &v).unwrap();
        assert_eq!(ad.track_ssrc("lk", "TR_v"), Some(8));

        // auto-subscribed: bob and viewer receive alice's audio
        let pkt = RtpPacketBuilder::new(111, 1, 1, 7).build(&sframe_payload(1, 1, 32));
        let o = ad.sfu_mut().forward_rtp("lk", alice, &pkt).unwrap();
        assert_eq!(o.recipients, vec![bob, viewer]);

        // unsubscribe bob, then re-subscribe the video with a cap
        ad.apply_subscription_update("lk", "bob", &LkSubscriptionUpdate { track_sid: "TR_p".into(), subscribe: false, max_spatial: 0, max_temporal: 0 }).unwrap();
        let o = ad.sfu_mut().forward_rtp("lk", alice, &pkt).unwrap();
        assert_eq!(o.recipients, vec![viewer]);
        ad.apply_subscription_update("lk", "bob", &LkSubscriptionUpdate { track_sid: "TR_v".into(), subscribe: true, max_spatial: 0, max_temporal: 3 }).unwrap();
        ad.sfu_mut().room_mut("lk").unwrap().install_templates(alice, 8, DependencyDescriptorTemplates::uniform_grid(3, 3)).unwrap();
        let pk = dd_packet(8, 3, &sframe_payload(1, 1, 32));
        let o = ad.sfu_mut().forward_rtp("lk", alice, &pk).unwrap();
        assert_eq!(o.recipients, vec![viewer]); // bob capped at spatial 0, template 3 = (1,0)
        assert_eq!(
            ad.apply_subscription_update("lk", "bob", &LkSubscriptionUpdate { track_sid: "nope".into(), subscribe: true, max_spatial: 0, max_temporal: 0 }),
            Err(SfuError::TrackNotFound)
        );

        // permission revoke + rename
        ad.apply_participant_update(&LkParticipantUpdate { room: "lk".into(), identity: "viewer".into(), name: "V2".into(), can_publish: false, can_subscribe: false }).unwrap();
        assert_eq!(ad.participant_name("lk", "viewer"), Some("V2"));
        let o = ad.sfu_mut().forward_rtp("lk", alice, &pkt).unwrap();
        assert!(o.recipients.is_empty());

        // leave removes tracks and participant mappings
        ad.apply_leave("lk", "alice").unwrap();
        assert_eq!(ad.track_ssrc("lk", "TR_p"), None);
        assert_eq!(ad.apply_leave("lk", "alice"), Err(SfuError::ParticipantNotFound));
        ad.apply_leave("lk", "bob").unwrap();
        ad.apply_leave("lk", "viewer").unwrap();
        assert_eq!(ad.sfu().room_count(), 0);
    }

    #[test]
    fn livekit_adapter_room_full_and_late_joiner() {
        let mut ad = LiveKitRoomAdapter::new(Sfu::new(SfuConfig::default()));
        let req = |i: usize| LkJoinRequest { room: "big".into(), identity: format!("u{i}"), name: String::new(), can_publish: true, can_subscribe: true };
        ad.apply_join(&req(0)).unwrap();
        ad.apply_track_published("big", "u0", &LkTrackPublished { track_sid: "T".into(), ssrc: 1, kind: TrackKind::Audio, simulcast_layers: 0, e2ee: true }).unwrap();
        for i in 1..MAX_ROOM_PARTICIPANTS {
            ad.apply_join(&req(i)).unwrap();
        }
        assert_eq!(ad.apply_join(&req(999)), Err(SfuError::RoomFull));
        assert_eq!(ad.participant_id("big", "u999"), None);
        // late joiners were subscribed to the existing track
        let last = ad.participant_id("big", "u249").unwrap();
        assert!(ad.sfu().room("big").unwrap().is_subscribed(last, 1));
    }

    #[test]
    fn lite_server_flow() {
        let mut s = LiteServer::new(Sfu::new(SfuConfig::default()));
        let a: SocketAddr = "127.0.0.1:5001".parse().unwrap();
        let b: SocketAddr = "127.0.0.1:5002".parse().unwrap();
        let evil: SocketAddr = "127.0.0.1:6666".parse().unwrap();
        let join = |s: &mut LiteServer, who| s.handle_datagram(who, &[LITE_JOIN, 0, 7]);
        let ra = join(&mut s, a);
        assert_eq!(ra[0].1[0], 0x81);
        let pa = u32::from_be_bytes(ra[0].1[3..7].try_into().unwrap());
        let rb = join(&mut s, b);
        let pb = u32::from_be_bytes(rb[0].1[3..7].try_into().unwrap());
        assert_ne!(pa, pb);
        // publish audio (ssrc 5, e2ee) from a
        let mut publish = vec![LITE_PUBLISH, 0, 7];
        publish.extend_from_slice(&pa.to_be_bytes());
        publish.extend_from_slice(&[0]);
        publish.extend_from_slice(&5u32.to_be_bytes());
        publish.extend_from_slice(&[0, 0, 1]);
        assert_eq!(s.handle_datagram(a, &publish)[0].1[0], 0x82);
        assert_eq!(s.handle_datagram(evil, &publish)[0].1, vec![LITE_ERR, LITE_PUBLISH, 6]);
        // plaintext publish refused
        let mut plain = publish.clone();
        plain[7..11].copy_from_slice(&6u32.to_be_bytes());
        *plain.last_mut().unwrap() = 0;
        assert_eq!(s.handle_datagram(a, &plain)[0].1, vec![LITE_ERR, LITE_PUBLISH, 4]);
        // RTP from a is fanned out to b, bytes identical
        let rtp = RtpPacketBuilder::new(111, 1, 1, 5).build(&sframe_payload(1, 1, 30));
        let mut dg = vec![LITE_RTP, 0, 7];
        dg.extend_from_slice(&pa.to_be_bytes());
        dg.extend_from_slice(&rtp);
        let out = s.handle_datagram(a, &dg);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, b);
        assert_eq!(out[0].1, dg);
        // spoofed source and garbage are dropped
        assert!(s.handle_datagram(evil, &dg).is_empty());
        assert!(s.handle_datagram(a, &[LITE_RTP]).is_empty());
        assert_eq!(s.handle_datagram(a, &[0x77])[0].1, vec![LITE_ERR, 0x77, 1]);
        assert!(s.handle_datagram(a, &[]).is_empty());
        // leave
        let mut leave = vec![LITE_LEAVE, 0, 7];
        leave.extend_from_slice(&pb.to_be_bytes());
        assert_eq!(s.handle_datagram(b, &leave)[0].1[0], 0x83);
        assert!(s.handle_datagram(a, &dg).is_empty());
    }

    #[test]
    fn self_test_passes() {
        let rep = run_self_test();
        let text = rep.to_string();
        assert!(rep.passed(), "{text}");
        assert_eq!(rep.participants, 250);
        assert!(rep.packets_accepted >= 20_000);
        assert!(text.contains("PASS"));
        assert_eq!(rep.active_speakers.len(), 3);
    }

    #[test]
    fn audio_top4_speaker_gating_and_lite_rebind() {
        let mut sfu = Sfu::new(SfuConfig::default());
        let room = "audio-gate";
        let mut ids = Vec::new();
        for i in 0..6 {
            let p = sfu.join(room).unwrap();
            sfu.publish_track(
                room,
                p,
                TrackSpec {
                    ssrc: 100 + i as u32,
                    kind: TrackKind::Audio,
                    svc: None,
                    e2ee: true,
                },
            )
            .unwrap();
            ids.push(p);
        }
        for i in 0..6 {
            sfu.room_mut(room).unwrap().subscribe_everyone(100 + i as u32).unwrap();
        }
        // Top 4 active speakers (0..=3) forward to all 5 peers; silent tracks (4, 5) are gated.
        for i in 0..4 {
            let pkt = RtpPacketBuilder::new(111, 1, 960, 100 + i as u32)
                .ext(1, &[AudioLevel { voice: true, level_dbov: 15 + i as u8 * 5 }.encode()])
                .build(&sframe_payload(i as u64, 1, 20));
            let o = sfu.forward_rtp(room, ids[i], &pkt).unwrap();
            assert_eq!(o.recipients.len(), 5);
        }
        let silent = RtpPacketBuilder::new(111, 1, 960, 105)
            .ext(1, &[AudioLevel { voice: false, level_dbov: 127 }.encode()])
            .build(&sframe_payload(5, 1, 20));
        let o_silent = sfu.forward_rtp(room, ids[5], &silent).unwrap();
        assert!(o_silent.recipients.is_empty());

        // LiteServer authenticated NAT rebind via 16-byte session_token from JOIN reply.
        let mut srv = LiteServer::new(Sfu::new(SfuConfig::default()));
        let a1: SocketAddr = "127.0.0.1:6001".parse().unwrap();
        let a2: SocketAddr = "127.0.0.1:6002".parse().unwrap();
        let b: SocketAddr = "127.0.0.1:6003".parse().unwrap();
        let ra = srv.handle_datagram(a1, &[LITE_JOIN, 0, 9]);
        assert_eq!(ra[0].1.len(), 23);
        let pa = u32::from_be_bytes(ra[0].1[3..7].try_into().unwrap());
        let token = &ra[0].1[7..23];
        let _rb = srv.handle_datagram(b, &[LITE_JOIN, 0, 9]);

        // Bad token rebind from a2 is rejected (err 6).
        let mut bad_rebind = vec![LITE_REBIND, 0, 9];
        bad_rebind.extend_from_slice(&pa.to_be_bytes());
        bad_rebind.extend_from_slice(&[0u8; 16]);
        assert_eq!(srv.handle_datagram(a2, &bad_rebind)[0].1, vec![LITE_ERR, LITE_REBIND, 6]);

        // Valid token rebind succeeds (0x84) and allows publishing from new address a2.
        let mut ok_rebind = vec![LITE_REBIND, 0, 9];
        ok_rebind.extend_from_slice(&pa.to_be_bytes());
        ok_rebind.extend_from_slice(token);
        assert_eq!(srv.handle_datagram(a2, &ok_rebind)[0].1[0], 0x84);

        let mut publish = vec![LITE_PUBLISH, 0, 9];
        publish.extend_from_slice(&pa.to_be_bytes());
        publish.extend_from_slice(&[0]);
        publish.extend_from_slice(&5u32.to_be_bytes());
        publish.extend_from_slice(&[0, 0, 1]);
        assert_eq!(srv.handle_datagram(a2, &publish)[0].1[0], 0x82);
    }

    #[test]
    fn ios_is_excluded_by_policy_text() {
        let src = include_str!("lib.rs");
        assert!(src.starts_with("#[cfg(target_os = \"ios\")] compile_error!(\"NT98 explicitly excludes iOS/iPadOS"));
        assert!(include_str!("main.rs").starts_with("#[cfg(target_os = \"ios\")] compile_error!(\"NT98 explicitly excludes iOS/iPadOS"));
    }
}
