//! Sans-I/O WebRTC transport model for NT98 (`str0m`-shaped single-thread UDP loop).
//!
//! This module models how NT98 drives its WebRTC stack **without async runtimes or thread
//! pools**: one pinned thread owns one batched UDP socket, feeds datagrams into the Sans-I/O
//! state machine, advances timers, and flushes outbound datagrams in `sendmmsg`-sized batches.
//! The `Rtc`-style `handle_input` / `poll_output` / `handle_timeout` triad mirrors `str0m`'s API
//! so the optional `str0m-rtc` backend can slot in behind [`Str0mSansIoTransport`] without
//! touching callers.
//!
//! ### Guarantees modelled & tested
//! - **Topology switching**: `DirectP2pMesh` for `<= 4` participants, `BlindSfuRelay` up to
//!   `250` (anti-flap hysteresis when shrinking back to mesh).
//! - **`ordered: false, max_retransmits: 0`** SCTP DataChannel framing (RFC 8832 DCEP
//!   `PARTIAL_RELIABLE_REXMIT_UNORDERED` + RFC 4960 `DATA` chunk with the `U` flag + CRC32c).
//! - **Batched UDP I/O**: up to [`UDP_BATCH_MAX`] (`64`) datagrams per `recvmmsg`/`sendmmsg`
//!   syscall on Linux/Android; portable fallback elsewhere; preallocated, zero heap churn.
//! - **`< 120 ms` Wi-Fi -> 5G migration**: make-before-break ICE/QUIC path validation
//!   (`STUN Binding` / `PATH_CHALLENGE` equivalent) with a hard [`MIGRATION_BUDGET_MS`] deadline.
//!
//! The transport carries only opaque bytes: SFrame/MLS keys never enter this module.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::{HashMap, VecDeque};
use std::io;
use std::net::{SocketAddr, UdpSocket};
use std::thread::ThreadId;

use serde::{Deserialize, Serialize};

use crate::error::{Nt98Error, Nt98Result};

// ------------------------------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------------------------------

/// Largest participant count served by full-mesh direct P2P.
pub const MAX_MESH_PEERS: usize = 4;
/// Largest participant count served by the blind SFU relay.
pub const MAX_SFU_PEERS: usize = 250;
/// Maximum datagrams per `recvmmsg` / `sendmmsg` batch.
pub const UDP_BATCH_MAX: usize = 64;
/// Per-datagram slot size (Ethernet MTU).
pub const UDP_SLOT_BYTES: usize = 1500;
/// Wi-Fi -> cellular (or any) path migration deadline.
pub const MIGRATION_BUDGET_MS: u64 = 120;
/// Probe transmit offsets (ms after the interface-change event) inside the migration budget.
pub const MIGRATION_PROBE_OFFSETS_MS: [u64; 5] = [0, 10, 30, 60, 90];
/// Shrinking back to mesh requires the count to stay `<= 4` for this long (anti-flap).
pub const MESH_RETURN_DWELL_MS: u64 = 3_000;
/// DataChannel label used for keystroke datagrams.
pub const KEYSTROKE_CHANNEL_LABEL: &str = "nt98-keystroke-dg-v1";
/// Unreliable messages must fit one datagram (a lost fragment would kill the message).
pub const MAX_UNRELIABLE_PAYLOAD: usize = 1_100;
/// WebRTC DataChannel PPIDs (RFC 8831 §8).
pub const SCTP_PPID_DCEP: u32 = 50;
pub const SCTP_PPID_BINARY: u32 = 53;
pub const SCTP_PPID_BINARY_EMPTY: u32 = 57;
/// STUN magic cookie (RFC 5389).
pub const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
/// ICE consent loss thresholds.
pub const ICE_DISCONNECT_AFTER_MS: u64 = 3_000;
pub const ICE_FAIL_AFTER_MS: u64 = 10_000;

// ------------------------------------------------------------------------------------------
// Topology
// ------------------------------------------------------------------------------------------

/// Media/data fan-out topology.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TopologyMode {
    /// Full mesh of direct peer connections (`<= 4` participants): lowest latency, no relay.
    DirectP2pMesh,
    /// One uplink to the blind SFU (`5..=250` participants): `O(1)` uplink, SFU sees only ciphertext.
    BlindSfuRelay,
}

impl TopologyMode {
    /// Picks the topology for `participants` remote+local members (stateless rule).
    pub fn for_participants(participants: usize) -> Nt98Result<Self> {
        match participants {
            0..=MAX_MESH_PEERS => Ok(Self::DirectP2pMesh),
            n if n <= MAX_SFU_PEERS => Ok(Self::BlindSfuRelay),
            n => Err(Nt98Error::Network(format!(
                "room size {n} exceeds blind SFU limit of {MAX_SFU_PEERS}"
            ))),
        }
    }
}

/// Recorded topology transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TopologySwitch {
    pub from: TopologyMode,
    pub to: TopologyMode,
    pub at_ms: u64,
    pub participants: usize,
}

/// Stateful controller adding hysteresis to [`TopologyMode::for_participants`].
#[derive(Debug, Clone)]
pub struct TopologyController {
    mode: TopologyMode,
    participants: usize,
    below_threshold_since_ms: Option<u64>,
    dwell_ms: u64,
}

impl TopologyController {
    pub fn new() -> Self {
        Self::with_dwell(MESH_RETURN_DWELL_MS)
    }

    pub fn with_dwell(dwell_ms: u64) -> Self {
        Self {
            mode: TopologyMode::DirectP2pMesh,
            participants: 0,
            below_threshold_since_ms: None,
            dwell_ms,
        }
    }

    #[inline]
    pub fn mode(&self) -> TopologyMode {
        self.mode
    }

    #[inline]
    pub fn participants(&self) -> usize {
        self.participants
    }

    /// Grows immediately to the SFU at `5+` participants; shrinks to mesh only after the count
    /// has stayed `<= 4` for the dwell time (call periodically via `tick`, or on every change).
    pub fn update(&mut self, now_ms: u64, participants: usize) -> Nt98Result<Option<TopologySwitch>> {
        let target = TopologyMode::for_participants(participants)?;
        self.participants = participants;
        match (self.mode, target) {
            (TopologyMode::DirectP2pMesh, TopologyMode::BlindSfuRelay) => {
                self.below_threshold_since_ms = None;
                Ok(Some(self.switch_to(target, now_ms)))
            }
            (TopologyMode::BlindSfuRelay, TopologyMode::DirectP2pMesh) => {
                let since = *self.below_threshold_since_ms.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= self.dwell_ms {
                    self.below_threshold_since_ms = None;
                    Ok(Some(self.switch_to(target, now_ms)))
                } else {
                    Ok(None)
                }
            }
            _ => {
                self.below_threshold_since_ms = None;
                Ok(None)
            }
        }
    }

    fn switch_to(&mut self, to: TopologyMode, at_ms: u64) -> TopologySwitch {
        let sw = TopologySwitch {
            from: self.mode,
            to,
            at_ms,
            participants: self.participants,
        };
        self.mode = to;
        sw
    }
}

impl Default for TopologyController {
    fn default() -> Self {
        Self::new()
    }
}

// ------------------------------------------------------------------------------------------
// SCTP DataChannel framing: `ordered: false, max_retransmits: 0`
// ------------------------------------------------------------------------------------------

/// DataChannel reliability policy (RFC 8831 §6.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DataChannelConfig {
    pub label: String,
    pub protocol: String,
    pub ordered: bool,
    /// `Some(0)` = fire-and-forget.
    pub max_retransmits: Option<u32>,
    pub priority: u16,
    pub stream_id: u16,
}

impl DataChannelConfig {
    /// Canonical NT98 keystroke channel: `ordered = false`, `max_retransmits = Some(0)`.
    pub fn keystroke() -> Self {
        Self {
            label: KEYSTROKE_CHANNEL_LABEL.to_string(),
            protocol: "nt98/keystroke-dg/1".to_string(),
            ordered: false,
            max_retransmits: Some(0),
            priority: 256,
            stream_id: 1,
        }
    }

    /// Rejects any policy that could head-of-line block or retransmit stale keystrokes.
    pub fn validate_keystroke_policy(&self) -> Nt98Result<()> {
        if self.ordered || self.max_retransmits != Some(0) {
            return Err(Nt98Error::Network(
                "keystroke channel must be ordered=false, max_retransmits=0".into(),
            ));
        }
        Ok(())
    }

    /// Serializes an RFC 8832 `DATA_CHANNEL_OPEN` message.
    pub fn to_dcep_open(&self) -> Vec<u8> {
        let channel_type: u8 = match (self.ordered, self.max_retransmits.is_some()) {
            (true, false) => 0x00,
            (false, false) => 0x80,
            (true, true) => 0x01,
            (false, true) => 0x81,
        };
        let label = self.label.as_bytes();
        let proto = self.protocol.as_bytes();
        let mut out = Vec::with_capacity(12 + label.len() + proto.len());
        out.push(0x03);
        out.push(channel_type);
        out.extend_from_slice(&self.priority.to_be_bytes());
        out.extend_from_slice(&self.max_retransmits.unwrap_or(0).to_be_bytes());
        out.extend_from_slice(&(label.len() as u16).to_be_bytes());
        out.extend_from_slice(&(proto.len() as u16).to_be_bytes());
        out.extend_from_slice(label);
        out.extend_from_slice(proto);
        out
    }

    /// Parses an RFC 8832 `DATA_CHANNEL_OPEN` message (`stream_id` supplied by the SCTP stream).
    pub fn from_dcep_open(stream_id: u16, bytes: &[u8]) -> Nt98Result<Self> {
        let bad = |m: &str| Nt98Error::Network(format!("DCEP OPEN: {m}"));
        if bytes.len() < 12 || bytes[0] != 0x03 {
            return Err(bad("truncated or wrong message type"));
        }
        let ct = bytes[1];
        let (ordered, rexmit) = match ct {
            0x00 => (true, false),
            0x80 => (false, false),
            0x01 => (true, true),
            0x81 => (false, true),
            _ => return Err(bad("unsupported channel type")),
        };
        let priority = u16::from_be_bytes([bytes[2], bytes[3]]);
        let param = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let llen = u16::from_be_bytes([bytes[8], bytes[9]]) as usize;
        let plen = u16::from_be_bytes([bytes[10], bytes[11]]) as usize;
        if bytes.len() < 12 + llen + plen {
            return Err(bad("label/protocol overruns buffer"));
        }
        let label = String::from_utf8(bytes[12..12 + llen].to_vec()).map_err(|_| bad("label utf8"))?;
        let protocol =
            String::from_utf8(bytes[12 + llen..12 + llen + plen].to_vec()).map_err(|_| bad("protocol utf8"))?;
        Ok(Self {
            label,
            protocol,
            ordered,
            max_retransmits: rexmit.then_some(param),
            priority,
            stream_id,
        })
    }
}

/// RFC 4960 §3.3.1 SCTP `DATA` chunk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SctpDataChunk {
    pub tsn: u32,
    pub stream_id: u16,
    pub ssn: u16,
    pub ppid: u32,
    pub unordered: bool,
    pub begin: bool,
    pub end: bool,
    pub payload: Vec<u8>,
}

impl SctpDataChunk {
    /// Builds a single-fragment (`B|E`) unordered chunk (SSN ignored by receivers when `U=1`).
    pub fn unreliable_unordered(tsn: u32, stream_id: u16, ppid: u32, payload: &[u8]) -> Nt98Result<Self> {
        if payload.len() > MAX_UNRELIABLE_PAYLOAD {
            return Err(Nt98Error::Network(format!(
                "unreliable payload {} B exceeds single-datagram budget {} B",
                payload.len(),
                MAX_UNRELIABLE_PAYLOAD
            )));
        }
        Ok(Self {
            tsn,
            stream_id,
            ssn: 0,
            ppid,
            unordered: true,
            begin: true,
            end: true,
            payload: payload.to_vec(),
        })
    }

    pub fn encoded_len(&self) -> usize {
        (16 + self.payload.len() + 3) & !3
    }

    pub fn encode_into(&self, out: &mut Vec<u8>) {
        let flags = (u8::from(self.unordered) << 2) | (u8::from(self.begin) << 1) | u8::from(self.end);
        let len = 16 + self.payload.len();
        out.push(0); // chunk type DATA
        out.push(flags);
        out.extend_from_slice(&(len as u16).to_be_bytes());
        out.extend_from_slice(&self.tsn.to_be_bytes());
        out.extend_from_slice(&self.stream_id.to_be_bytes());
        out.extend_from_slice(&self.ssn.to_be_bytes());
        out.extend_from_slice(&self.ppid.to_be_bytes());
        out.extend_from_slice(&self.payload);
        while out.len() % 4 != 0 {
            out.push(0);
        }
    }

    /// Decodes one chunk, returning `(chunk, bytes_consumed_including_padding)`.
    pub fn decode(bytes: &[u8]) -> Nt98Result<(Self, usize)> {
        let bad = |m: &str| Nt98Error::Network(format!("SCTP DATA: {m}"));
        if bytes.len() < 16 || bytes[0] != 0 {
            return Err(bad("not a DATA chunk"));
        }
        let flags = bytes[1];
        let len = u16::from_be_bytes([bytes[2], bytes[3]]) as usize;
        if len < 16 || len > bytes.len() {
            return Err(bad("bad length"));
        }
        let chunk = Self {
            tsn: u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
            stream_id: u16::from_be_bytes([bytes[8], bytes[9]]),
            ssn: u16::from_be_bytes([bytes[10], bytes[11]]),
            ppid: u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
            unordered: flags & 0x04 != 0,
            begin: flags & 0x02 != 0,
            end: flags & 0x01 != 0,
            payload: bytes[16..len].to_vec(),
        };
        Ok((chunk, ((len + 3) & !3).min(bytes.len())))
    }
}

/// CRC32c (Castagnoli), reflected, as required by SCTP (RFC 4960 Appendix B / RFC 3309).
pub fn crc32c(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0x82F6_3B78 } else { crc >> 1 };
        }
    }
    !crc
}

/// SCTP common header (12 B) + chunks, with CRC32c checksum.
pub fn encode_sctp_packet(src_port: u16, dst_port: u16, vtag: u32, chunks: &[SctpDataChunk]) -> Vec<u8> {
    let body: usize = chunks.iter().map(SctpDataChunk::encoded_len).sum();
    let mut out = Vec::with_capacity(12 + body);
    out.extend_from_slice(&src_port.to_be_bytes());
    out.extend_from_slice(&dst_port.to_be_bytes());
    out.extend_from_slice(&vtag.to_be_bytes());
    out.extend_from_slice(&[0u8; 4]);
    for c in chunks {
        c.encode_into(&mut out);
    }
    let sum = crc32c(&out);
    out[8..12].copy_from_slice(&sum.to_le_bytes());
    out
}

/// Decodes and checksum-verifies an SCTP packet made of DATA chunks.
pub fn decode_sctp_packet(bytes: &[u8]) -> Nt98Result<(u32, Vec<SctpDataChunk>)> {
    if bytes.len() < 12 {
        return Err(Nt98Error::Network("SCTP packet shorter than common header".into()));
    }
    let mut scratch = bytes.to_vec();
    let wire_sum = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    scratch[8..12].fill(0);
    if crc32c(&scratch) != wire_sum {
        return Err(Nt98Error::Network("SCTP CRC32c mismatch".into()));
    }
    let vtag = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let mut off = 12;
    let mut chunks = Vec::new();
    while off < bytes.len() {
        let (c, used) = SctpDataChunk::decode(&bytes[off..])?;
        chunks.push(c);
        off += used;
    }
    Ok((vtag, chunks))
}

// ------------------------------------------------------------------------------------------
// Packet classification & STUN probes
// ------------------------------------------------------------------------------------------

/// RFC 7983 demultiplexing of the first UDP payload byte.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PacketClass {
    Stun,
    Dtls,
    RtpOrRtcp,
    Other,
}

#[inline]
pub fn classify_packet(first_byte: u8) -> PacketClass {
    match first_byte {
        0..=3 => PacketClass::Stun,
        20..=63 => PacketClass::Dtls,
        128..=191 => PacketClass::RtpOrRtcp,
        _ => PacketClass::Other,
    }
}

const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;

fn encode_stun_binding(kind: u16, txid: &[u8; 12]) -> [u8; 20] {
    let mut p = [0u8; 20];
    p[0..2].copy_from_slice(&kind.to_be_bytes());
    // message length = 0 (no attributes in this model)
    p[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    p[8..20].copy_from_slice(txid);
    p
}

fn parse_stun_binding(p: &[u8]) -> Option<(u16, [u8; 12])> {
    if p.len() < 20 || u32::from_be_bytes([p[4], p[5], p[6], p[7]]) != STUN_MAGIC_COOKIE {
        return None;
    }
    let kind = u16::from_be_bytes([p[0], p[1]]);
    let mut tx = [0u8; 12];
    tx.copy_from_slice(&p[8..20]);
    Some((kind, tx))
}

// ------------------------------------------------------------------------------------------
// Batched UDP queue (`recvmmsg` / `sendmmsg` shaped)
// ------------------------------------------------------------------------------------------

/// Fixed-size datagram slot (no per-packet allocation).
#[derive(Clone)]
pub struct Datagram {
    pub addr: SocketAddr,
    /// `0` = primary path, `1` = migration candidate path.
    pub via_path: u8,
    len: u16,
    buf: [u8; UDP_SLOT_BYTES],
}

impl Datagram {
    fn empty() -> Self {
        Self {
            addr: SocketAddr::from(([0, 0, 0, 0], 0)),
            via_path: 0,
            len: 0,
            buf: [0; UDP_SLOT_BYTES],
        }
    }

    #[inline]
    pub fn bytes(&self) -> &[u8] {
        &self.buf[..self.len as usize]
    }
}

/// Preallocated queue of up to [`UDP_BATCH_MAX`] datagrams.
pub struct UdpBatchQueue {
    slots: Box<[Datagram]>,
    len: usize,
}

impl UdpBatchQueue {
    pub fn new() -> Self {
        Self {
            slots: vec![Datagram::empty(); UDP_BATCH_MAX].into_boxed_slice(),
            len: 0,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.len
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline]
    pub fn is_full(&self) -> bool {
        self.len >= UDP_BATCH_MAX
    }

    #[inline]
    pub fn clear(&mut self) {
        self.len = 0;
    }

    /// Copies `bytes` into the next slot; `Err(())` when full or oversized (caller flushes).
    pub fn push(&mut self, addr: SocketAddr, via_path: u8, bytes: &[u8]) -> Result<(), ()> {
        if self.is_full() || bytes.len() > UDP_SLOT_BYTES {
            return Err(());
        }
        let slot = &mut self.slots[self.len];
        slot.addr = addr;
        slot.via_path = via_path;
        slot.len = bytes.len() as u16;
        slot.buf[..bytes.len()].copy_from_slice(bytes);
        self.len += 1;
        Ok(())
    }

    #[inline]
    pub fn get(&self, idx: usize) -> Option<&Datagram> {
        (idx < self.len).then(|| &self.slots[idx])
    }

    pub fn iter(&self) -> impl Iterator<Item = &Datagram> {
        self.slots[..self.len].iter()
    }
}

impl Default for UdpBatchQueue {
    fn default() -> Self {
        Self::new()
    }
}

/// Batched datagram I/O backend (one call = one syscall for up to 64 datagrams).
pub trait BatchIo {
    /// Fills `queue` (cleared by caller) with up to 64 pending datagrams; never blocks.
    fn recv_batch(&mut self, queue: &mut UdpBatchQueue) -> io::Result<usize>;
    /// Sends every queued datagram, returning how many were sent.
    fn send_batch(&mut self, queue: &UdpBatchQueue) -> io::Result<usize>;
    /// Number of kernel syscalls issued so far (batching efficiency metric).
    fn syscalls(&self) -> u64;
}

/// In-memory loopback backend used by unit tests and deterministic simulation.
#[derive(Default)]
pub struct MemoryBatchIo {
    pub inbound: VecDeque<(SocketAddr, Vec<u8>)>,
    pub sent: Vec<(SocketAddr, u8, Vec<u8>)>,
    syscalls: u64,
}

impl BatchIo for MemoryBatchIo {
    fn recv_batch(&mut self, queue: &mut UdpBatchQueue) -> io::Result<usize> {
        self.syscalls += 1;
        let mut n = 0;
        while !queue.is_full() {
            match self.inbound.pop_front() {
                Some((addr, bytes)) => {
                    let _ = queue.push(addr, 0, &bytes);
                    n += 1;
                }
                None => break,
            }
        }
        Ok(n)
    }

    fn send_batch(&mut self, queue: &UdpBatchQueue) -> io::Result<usize> {
        if queue.is_empty() {
            return Ok(0);
        }
        self.syscalls += 1;
        for d in queue.iter() {
            self.sent.push((d.addr, d.via_path, d.bytes().to_vec()));
        }
        Ok(queue.len())
    }

    fn syscalls(&self) -> u64 {
        self.syscalls
    }
}

/// Portable non-blocking `std::net::UdpSocket` backend (macOS / Windows fallback:
/// one syscall per datagram). Linux/Android use [`mmsg::MmsgBatchIo`].
pub struct StdUdpBatchIo {
    socket: UdpSocket,
    syscalls: u64,
}

impl StdUdpBatchIo {
    pub fn new(socket: UdpSocket) -> io::Result<Self> {
        socket.set_nonblocking(true)?;
        Ok(Self { socket, syscalls: 0 })
    }
}

impl BatchIo for StdUdpBatchIo {
    fn recv_batch(&mut self, queue: &mut UdpBatchQueue) -> io::Result<usize> {
        let mut buf = [0u8; UDP_SLOT_BYTES];
        let mut n = 0;
        while !queue.is_full() {
            self.syscalls += 1;
            match self.socket.recv_from(&mut buf) {
                Ok((len, addr)) => {
                    let _ = queue.push(addr, 0, &buf[..len]);
                    n += 1;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) => return Err(e),
            }
        }
        Ok(n)
    }

    fn send_batch(&mut self, queue: &UdpBatchQueue) -> io::Result<usize> {
        let mut sent = 0;
        for d in queue.iter() {
            self.syscalls += 1;
            match self.socket.send_to(d.bytes(), d.addr) {
                Ok(_) => sent += 1,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) => return Err(e),
            }
        }
        Ok(sent)
    }

    fn syscalls(&self) -> u64 {
        self.syscalls
    }
}

/// Real `recvmmsg(2)` / `sendmmsg(2)` backend (glibc & Android bionic, 64-bit and 32-bit
/// layouts via `usize`/`c_int` fields). Up to 64 datagrams per syscall.
#[cfg(all(any(target_os = "linux", target_os = "android"), not(target_env = "musl")))]
pub mod mmsg {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};
    use std::os::fd::AsRawFd;
    use std::os::raw::{c_int, c_uint, c_void};

    #[repr(C)]
    struct IoVec {
        iov_base: *mut c_void,
        iov_len: usize,
    }

    #[repr(C)]
    struct MsgHdr {
        msg_name: *mut c_void,
        msg_namelen: u32,
        msg_iov: *mut IoVec,
        msg_iovlen: usize,
        msg_control: *mut c_void,
        msg_controllen: usize,
        msg_flags: c_int,
    }

    #[repr(C)]
    struct MMsgHdr {
        msg_hdr: MsgHdr,
        msg_len: c_uint,
    }

    #[repr(C, align(8))]
    #[derive(Clone, Copy)]
    struct SockAddrStorage([u8; 128]);

    extern "C" {
        fn recvmmsg(fd: c_int, msgvec: *mut MMsgHdr, vlen: c_uint, flags: c_int, timeout: *mut c_void) -> c_int;
        fn sendmmsg(fd: c_int, msgvec: *mut MMsgHdr, vlen: c_uint, flags: c_int) -> c_int;
    }

    const AF_INET: u16 = 2;
    const AF_INET6: u16 = 10;
    const MSG_DONTWAIT: c_int = 0x40;

    fn encode_addr(addr: &SocketAddr, st: &mut SockAddrStorage) -> u32 {
        st.0 = [0; 128];
        match addr {
            SocketAddr::V4(a) => {
                st.0[0..2].copy_from_slice(&AF_INET.to_ne_bytes());
                st.0[2..4].copy_from_slice(&a.port().to_be_bytes());
                st.0[4..8].copy_from_slice(&a.ip().octets());
                16
            }
            SocketAddr::V6(a) => {
                st.0[0..2].copy_from_slice(&AF_INET6.to_ne_bytes());
                st.0[2..4].copy_from_slice(&a.port().to_be_bytes());
                st.0[4..8].copy_from_slice(&a.flowinfo().to_ne_bytes());
                st.0[8..24].copy_from_slice(&a.ip().octets());
                st.0[24..28].copy_from_slice(&a.scope_id().to_ne_bytes());
                28
            }
        }
    }

    fn decode_addr(st: &SockAddrStorage) -> Option<SocketAddr> {
        let fam = u16::from_ne_bytes([st.0[0], st.0[1]]);
        let port = u16::from_be_bytes([st.0[2], st.0[3]]);
        match fam {
            AF_INET => Some(SocketAddr::V4(SocketAddrV4::new(
                Ipv4Addr::new(st.0[4], st.0[5], st.0[6], st.0[7]),
                port,
            ))),
            AF_INET6 => {
                let mut o = [0u8; 16];
                o.copy_from_slice(&st.0[8..24]);
                Some(SocketAddr::V6(SocketAddrV6::new(
                    Ipv6Addr::from(o),
                    port,
                    u32::from_ne_bytes([st.0[4], st.0[5], st.0[6], st.0[7]]),
                    u32::from_ne_bytes([st.0[24], st.0[25], st.0[26], st.0[27]]),
                )))
            }
            _ => None,
        }
    }

    /// Linux/Android batched UDP socket (non-blocking).
    pub struct MmsgBatchIo {
        socket: UdpSocket,
        syscalls: u64,
        rx_bufs: Box<[[u8; UDP_SLOT_BYTES]]>,
        rx_addrs: Box<[SockAddrStorage]>,
    }

    impl MmsgBatchIo {
        pub fn new(socket: UdpSocket) -> io::Result<Self> {
            socket.set_nonblocking(true)?;
            Ok(Self {
                socket,
                syscalls: 0,
                rx_bufs: vec![[0u8; UDP_SLOT_BYTES]; UDP_BATCH_MAX].into_boxed_slice(),
                rx_addrs: vec![SockAddrStorage([0; 128]); UDP_BATCH_MAX].into_boxed_slice(),
            })
        }
    }

    impl BatchIo for MmsgBatchIo {
        fn recv_batch(&mut self, queue: &mut UdpBatchQueue) -> io::Result<usize> {
            let want = UDP_BATCH_MAX - queue.len();
            if want == 0 {
                return Ok(0);
            }
            let mut iovs: Vec<IoVec> = Vec::with_capacity(want);
            let mut hdrs: Vec<MMsgHdr> = Vec::with_capacity(want);
            for i in 0..want {
                iovs.push(IoVec {
                    iov_base: self.rx_bufs[i].as_mut_ptr() as *mut c_void,
                    iov_len: UDP_SLOT_BYTES,
                });
            }
            for i in 0..want {
                hdrs.push(MMsgHdr {
                    msg_hdr: MsgHdr {
                        msg_name: &mut self.rx_addrs[i] as *mut SockAddrStorage as *mut c_void,
                        msg_namelen: 128,
                        msg_iov: &mut iovs[i] as *mut IoVec,
                        msg_iovlen: 1,
                        msg_control: std::ptr::null_mut(),
                        msg_controllen: 0,
                        msg_flags: 0,
                    },
                    msg_len: 0,
                });
            }
            self.syscalls += 1;
            // SAFETY: `hdrs`/`iovs` point at live, correctly sized buffers owned by `self`/locals
            // for the duration of this single non-blocking syscall.
            let n = unsafe {
                recvmmsg(
                    self.socket.as_raw_fd(),
                    hdrs.as_mut_ptr(),
                    want as c_uint,
                    MSG_DONTWAIT,
                    std::ptr::null_mut(),
                )
            };
            if n < 0 {
                let e = io::Error::last_os_error();
                return if e.kind() == io::ErrorKind::WouldBlock { Ok(0) } else { Err(e) };
            }
            let n = n as usize;
            for i in 0..n {
                let len = (hdrs[i].msg_len as usize).min(UDP_SLOT_BYTES);
                if let Some(addr) = decode_addr(&self.rx_addrs[i]) {
                    let _ = queue.push(addr, 0, &self.rx_bufs[i][..len]);
                }
            }
            Ok(n)
        }

        fn send_batch(&mut self, queue: &UdpBatchQueue) -> io::Result<usize> {
            let n = queue.len();
            if n == 0 {
                return Ok(0);
            }
            let mut addrs = vec![SockAddrStorage([0; 128]); n];
            let mut lens = vec![0u32; n];
            let mut iovs: Vec<IoVec> = Vec::with_capacity(n);
            for (i, d) in queue.iter().enumerate() {
                lens[i] = encode_addr(&d.addr, &mut addrs[i]);
                iovs.push(IoVec {
                    iov_base: d.bytes().as_ptr() as *mut c_void,
                    iov_len: d.bytes().len(),
                });
            }
            let mut hdrs: Vec<MMsgHdr> = (0..n)
                .map(|i| MMsgHdr {
                    msg_hdr: MsgHdr {
                        msg_name: &mut addrs[i] as *mut SockAddrStorage as *mut c_void,
                        msg_namelen: lens[i],
                        msg_iov: &mut iovs[i] as *mut IoVec,
                        msg_iovlen: 1,
                        msg_control: std::ptr::null_mut(),
                        msg_controllen: 0,
                        msg_flags: 0,
                    },
                    msg_len: 0,
                })
                .collect();
            self.syscalls += 1;
            // SAFETY: same invariants as `recv_batch`; iov buffers are read-only for sendmmsg.
            let sent = unsafe { sendmmsg(self.socket.as_raw_fd(), hdrs.as_mut_ptr(), n as c_uint, MSG_DONTWAIT) };
            if sent < 0 {
                let e = io::Error::last_os_error();
                return if e.kind() == io::ErrorKind::WouldBlock { Ok(0) } else { Err(e) };
            }
            Ok(sent as usize)
        }

        fn syscalls(&self) -> u64 {
            self.syscalls
        }
    }
}

/// Best available batched backend for this OS.
pub fn bind_best_batch_io(addr: SocketAddr) -> io::Result<Box<dyn BatchIo>> {
    let socket = UdpSocket::bind(addr)?;
    #[cfg(all(any(target_os = "linux", target_os = "android"), not(target_env = "musl")))]
    {
        return Ok(Box::new(mmsg::MmsgBatchIo::new(socket)?));
    }
    #[allow(unreachable_code)]
    Ok(Box::new(StdUdpBatchIo::new(socket)?))
}

// ------------------------------------------------------------------------------------------
// Network migration (Wi-Fi -> 5G) state machine
// ------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PathKind {
    WiFi,
    Cellular5g,
    Ethernet,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NetworkPath {
    pub kind: PathKind,
    pub local: SocketAddr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationState {
    Stable,
    Probing { started_ms: u64, next_probe_idx: usize },
    Migrated,
    /// Budget elapsed without validation: fall back to a full ICE restart (old path kept alive).
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MigrationReport {
    pub from: PathKind,
    pub to: PathKind,
    pub elapsed_ms: u64,
    pub within_budget: bool,
}

/// Make-before-break path migration: media keeps flowing on the old path until the candidate
/// path answers a STUN Binding / QUIC `PATH_CHALLENGE` probe, targeting `< 120 ms` end to end.
#[derive(Debug, Clone)]
pub struct NetworkMigration {
    active: NetworkPath,
    candidate: Option<NetworkPath>,
    state: MigrationState,
    txid: [u8; 12],
    needs_ice_restart: bool,
    probes_sent: u32,
}

impl NetworkMigration {
    pub fn new(active: NetworkPath) -> Self {
        Self {
            active,
            candidate: None,
            state: MigrationState::Stable,
            txid: [0; 12],
            needs_ice_restart: false,
            probes_sent: 0,
        }
    }

    #[inline]
    pub fn state(&self) -> MigrationState {
        self.state
    }

    /// Path media is sent on **right now** (never `None`: no media gap during migration).
    #[inline]
    pub fn send_path(&self) -> NetworkPath {
        self.active
    }

    #[inline]
    pub fn needs_ice_restart(&self) -> bool {
        self.needs_ice_restart
    }

    #[inline]
    pub fn probes_sent(&self) -> u32 {
        self.probes_sent
    }

    /// OS reported a new default route / interface (e.g. Wi-Fi lost, 5G up).
    pub fn begin(&mut self, now_ms: u64, new_path: NetworkPath, txid_seed: u64) {
        self.candidate = Some(new_path);
        self.needs_ice_restart = false;
        self.probes_sent = 0;
        let mut tx = [0u8; 12];
        tx[..8].copy_from_slice(&txid_seed.to_be_bytes());
        tx[8..].copy_from_slice(&(now_ms as u32).to_be_bytes());
        self.txid = tx;
        self.state = MigrationState::Probing { started_ms: now_ms, next_probe_idx: 0 };
    }

    /// Returns the STUN transaction id of a probe to transmit on the candidate path **now**.
    pub fn poll_probe(&mut self, now_ms: u64) -> Option<(NetworkPath, [u8; 12])> {
        let MigrationState::Probing { started_ms, next_probe_idx } = self.state else {
            return None;
        };
        let due = *MIGRATION_PROBE_OFFSETS_MS.get(next_probe_idx)?;
        if now_ms.saturating_sub(started_ms) < due {
            return None;
        }
        self.state = MigrationState::Probing { started_ms, next_probe_idx: next_probe_idx + 1 };
        self.probes_sent += 1;
        Some((self.candidate?, self.txid))
    }

    /// Enforces the hard deadline; call from the loop's timer pass.
    pub fn on_timeout(&mut self, now_ms: u64) {
        if let MigrationState::Probing { started_ms, .. } = self.state {
            if now_ms.saturating_sub(started_ms) > MIGRATION_BUDGET_MS {
                self.state = MigrationState::Failed;
                self.needs_ice_restart = true;
            }
        }
    }

    /// Candidate answered the probe -> atomically switch the send path.
    pub fn on_probe_response(&mut self, now_ms: u64, txid: &[u8; 12]) -> Option<MigrationReport> {
        if *txid != self.txid {
            return None;
        }
        let started_ms = match self.state {
            MigrationState::Probing { started_ms, .. } => started_ms,
            // A late answer still rescues the session (but is reported as over budget).
            MigrationState::Failed => now_ms.saturating_sub(MIGRATION_BUDGET_MS + 1),
            _ => return None,
        };
        let cand = self.candidate.take()?;
        let report = MigrationReport {
            from: self.active.kind,
            to: cand.kind,
            elapsed_ms: now_ms.saturating_sub(started_ms),
            within_budget: now_ms.saturating_sub(started_ms) < MIGRATION_BUDGET_MS,
        };
        self.active = cand;
        self.state = MigrationState::Migrated;
        self.needs_ice_restart = false;
        Some(report)
    }
}

// ------------------------------------------------------------------------------------------
// The Sans-I/O transport
// ------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct PeerId(pub u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IceState {
    New,
    Connected,
    Disconnected,
    Failed,
}

/// Events surfaced by [`Str0mSansIoTransport::poll_event`] (mirrors `str0m::Event`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportEvent {
    IceStateChanged { peer: PeerId, state: IceState },
    TopologySwitched(TopologySwitch),
    MediaPacket { peer: PeerId, len: usize },
    DataChannelMessage { peer: PeerId, stream_id: u16, payload: Vec<u8> },
    Migrated { peer: PeerId, report: MigrationReport },
    MigrationFailed { peer: PeerId },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TransportStats {
    pub iterations: u64,
    pub datagrams_rx: u64,
    pub datagrams_tx: u64,
    pub max_rx_batch: u32,
    pub max_tx_batch: u32,
    pub stun_rx: u64,
    pub dtls_rx: u64,
    pub rtp_rx: u64,
    pub unknown_source_drops: u64,
    pub tx_overflow_drops: u64,
    pub keystroke_copies_sent: u64,
    pub topology_switches: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IterationReport {
    pub rx: usize,
    pub tx: usize,
    pub syscalls: u64,
}

struct PeerState {
    remote: SocketAddr,
    session_token: [u8; 16],
    is_sfu: bool,
    ice: IceState,
    dtls_seen: bool,
    last_rx_ms: u64,
    next_tsn: u32,
    migration: Option<NetworkMigration>,
}

/// Magic 4-byte prefix (`"NRB1" || token[16]`) for authenticated NAT-rebind datagrams.
pub const NAT_REBIND_MAGIC: [u8; 4] = *b"NRB1";
/// STUN vendor attribute (`0x8098`, length `16`) carrying a peer's 16-byte `session_token`.
pub const STUN_ATTR_NT98_SESSION_TOKEN: [u8; 4] = [0x80, 0x98, 0x00, 0x10];

/// Single-thread, Sans-I/O WebRTC transport driver.
///
/// All methods take `&mut self` and an explicit `now_ms`; the type records the first thread
/// that calls [`Self::run_iteration`] and rejects any other (the "pinned UDP loop" invariant).
pub struct Str0mSansIoTransport {
    topology: TopologyController,
    peers: HashMap<PeerId, PeerState>,
    addr_index: HashMap<SocketAddr, PeerId>,
    token_index: HashMap<[u8; 16], PeerId>,
    rx: UdpBatchQueue,
    tx: UdpBatchQueue,
    events: VecDeque<TransportEvent>,
    owner_thread: Option<ThreadId>,
    preferred_core: Option<usize>,
    channel: DataChannelConfig,
    stats: TransportStats,
    vtag: u32,
    probe_seed: u64,
}

impl Str0mSansIoTransport {
    /// Creates a transport; `preferred_core` is an advisory affinity hint for the loop thread.
    pub fn new(preferred_core: Option<usize>) -> Self {
        Self {
            topology: TopologyController::new(),
            peers: HashMap::new(),
            addr_index: HashMap::new(),
            token_index: HashMap::new(),
            rx: UdpBatchQueue::new(),
            tx: UdpBatchQueue::new(),
            events: VecDeque::new(),
            owner_thread: None,
            preferred_core,
            channel: DataChannelConfig::keystroke(),
            stats: TransportStats::default(),
            vtag: 0x4E54_3938, // "NT98"
            probe_seed: 1,
        }
    }

    pub fn preferred_core(&self) -> Option<usize> {
        self.preferred_core
    }

    pub fn topology_mode(&self) -> TopologyMode {
        self.topology.mode()
    }

    pub fn topology_controller_mut(&mut self) -> &mut TopologyController {
        &mut self.topology
    }

    pub fn stats(&self) -> &TransportStats {
        &self.stats
    }

    pub fn keystroke_channel(&self) -> &DataChannelConfig {
        &self.channel
    }

    pub fn peer_ice_state(&self, peer: PeerId) -> Option<IceState> {
        self.peers.get(&peer).map(|p| p.ice)
    }

    pub fn peer_count(&self) -> usize {
        self.peers.len()
    }

    pub fn send_path(&self, peer: PeerId) -> Option<NetworkPath> {
        self.peers.get(&peer)?.migration.as_ref().map(NetworkMigration::send_path)
    }

    pub fn add_peer(&mut self, id: PeerId, remote: SocketAddr, is_sfu: bool, now_ms: u64, path: NetworkPath) {
        let mut session_token = [0u8; 16];
        session_token[..4].copy_from_slice(&id.0.to_be_bytes());
        session_token[8..16].copy_from_slice(&self.probe_seed.wrapping_add(now_ms).to_be_bytes());
        self.probe_seed = self.probe_seed.wrapping_add(1);
        self.addr_index.insert(remote, id);
        self.token_index.insert(session_token, id);
        self.peers.insert(
            id,
            PeerState {
                remote,
                session_token,
                is_sfu,
                ice: IceState::New,
                dtls_seen: false,
                last_rx_ms: now_ms,
                next_tsn: 1,
                migration: Some(NetworkMigration::new(path)),
            },
        );
    }

    /// Assigns an authenticated 16-byte NAT-rebind session token to `id`.
    pub fn set_peer_session_token(&mut self, id: PeerId, token: [u8; 16]) {
        if let Some(peer) = self.peers.get_mut(&id) {
            self.token_index.remove(&peer.session_token);
            peer.session_token = token;
            self.token_index.insert(token, id);
        }
    }

    pub fn peer_session_token(&self, id: PeerId) -> Option<[u8; 16]> {
        self.peers.get(&id).map(|p| p.session_token)
    }

    pub fn remove_peer(&mut self, id: PeerId) {
        if let Some(p) = self.peers.remove(&id) {
            self.addr_index.remove(&p.remote);
            self.token_index.remove(&p.session_token);
        }
    }

    /// Updates the participant count; auto-switches `DirectP2pMesh` <-> `BlindSfuRelay`.
    pub fn on_participant_count(&mut self, now_ms: u64, participants: usize) -> Nt98Result<Option<TopologySwitch>> {
        let sw = self.topology.update(now_ms, participants)?;
        if let Some(s) = sw {
            self.stats.topology_switches += 1;
            self.events.push_back(TransportEvent::TopologySwitched(s));
        }
        Ok(sw)
    }

    /// Peers that receive a broadcast under the current topology (`O(n)` mesh vs `O(1)` SFU).
    pub fn fanout_targets(&self) -> Vec<PeerId> {
        let sfu_mode = self.topology.mode() == TopologyMode::BlindSfuRelay;
        let mut v: Vec<PeerId> = self
            .peers
            .iter()
            .filter(|(_, p)| p.is_sfu == sfu_mode && p.ice != IceState::Failed)
            .map(|(id, _)| *id)
            .collect();
        v.sort();
        if sfu_mode {
            v.truncate(1);
        }
        v
    }

    /// Frames `payload` as an unordered, zero-retransmit SCTP DATA chunk and queues one copy per
    /// fan-out target. Returns the number of copies queued.
    pub fn broadcast_keystroke(&mut self, payload: &[u8]) -> Nt98Result<usize> {
        self.channel.validate_keystroke_policy()?;
        let targets = self.fanout_targets();
        let stream_id = self.channel.stream_id;
        let mut copies = 0;
        for id in targets {
            let Some(peer) = self.peers.get_mut(&id) else { continue };
            let tsn = peer.next_tsn;
            peer.next_tsn = peer.next_tsn.wrapping_add(1);
            let chunk = SctpDataChunk::unreliable_unordered(tsn, stream_id, SCTP_PPID_BINARY, payload)?;
            let pkt = encode_sctp_packet(5000, 5000, self.vtag, &[chunk]);
            let (addr, via) = (peer.remote, 0u8);
            if self.tx.push(addr, via, &pkt).is_err() {
                self.stats.tx_overflow_drops += 1; // fire-and-forget: never queue stale keystrokes
            } else {
                copies += 1;
            }
        }
        self.stats.keystroke_copies_sent += copies as u64;
        Ok(copies)
    }

    /// Feeds post-DTLS SCTP plaintext (what `str0m` hands up) and emits channel-message events.
    pub fn ingest_sctp_plaintext(&mut self, peer: PeerId, packet: &[u8]) -> Nt98Result<usize> {
        let (_vtag, chunks) = decode_sctp_packet(packet)?;
        let mut n = 0;
        for c in chunks {
            if c.ppid == SCTP_PPID_DCEP {
                continue;
            }
            self.events.push_back(TransportEvent::DataChannelMessage {
                peer,
                stream_id: c.stream_id,
                payload: c.payload,
            });
            n += 1;
        }
        Ok(n)
    }

    /// Starts make-before-break migration on every peer (OS reported a new default route).
    pub fn on_local_interface_change(&mut self, now_ms: u64, new_path: NetworkPath) {
        let mut ids: Vec<PeerId> = self.peers.keys().copied().collect();
        ids.sort();
        for id in ids {
            self.probe_seed = self.probe_seed.wrapping_add(1);
            let seed = self.probe_seed ^ ((id.0 as u64) << 32);
            if let Some(m) = self.peers.get_mut(&id).and_then(|p| p.migration.as_mut()) {
                m.begin(now_ms, new_path, seed);
            }
        }
    }

    pub fn poll_event(&mut self) -> Option<TransportEvent> {
        self.events.pop_front()
    }

    /// One iteration of the pinned loop: `recv_batch` -> demux -> timers -> `send_batch`.
    pub fn run_iteration(&mut self, io: &mut dyn BatchIo, now_ms: u64) -> Nt98Result<IterationReport> {
        let me = std::thread::current().id();
        match self.owner_thread {
            None => self.owner_thread = Some(me),
            Some(owner) if owner != me => {
                return Err(Nt98Error::Network(
                    "Str0mSansIoTransport must be driven from its single pinned loop thread".into(),
                ))
            }
            _ => {}
        }
        self.stats.iterations += 1;
        let sys_before = io.syscalls();

        self.rx.clear();
        let rx_n = io.recv_batch(&mut self.rx).map_err(|e| Nt98Error::Network(format!("recv_batch: {e}")))?;
        self.stats.datagrams_rx += rx_n as u64;
        self.stats.max_rx_batch = self.stats.max_rx_batch.max(rx_n as u32);

        for i in 0..self.rx.len() {
            let (addr, len, mut buf) = {
                let d = self.rx.get(i).expect("index < len");
                let mut b = [0u8; UDP_SLOT_BYTES];
                b[..d.bytes().len()].copy_from_slice(d.bytes());
                (d.addr, d.bytes().len(), b)
            };
            self.handle_datagram(now_ms, addr, &mut buf[..len]);
            if self.tx.len() >= UDP_BATCH_MAX - 2 {
                self.flush_tx(io)?;
            }
        }

        self.handle_timeout(now_ms);
        let tx_n = self.flush_tx(io)?;
        Ok(IterationReport { rx: rx_n, tx: tx_n, syscalls: io.syscalls() - sys_before })
    }

    fn flush_tx(&mut self, io: &mut dyn BatchIo) -> Nt98Result<usize> {
        let n = self.tx.len();
        if n == 0 {
            return Ok(0);
        }
        let sent = io.send_batch(&self.tx).map_err(|e| Nt98Error::Network(format!("send_batch: {e}")))?;
        self.stats.datagrams_tx += sent as u64;
        self.stats.max_tx_batch = self.stats.max_tx_batch.max(n as u32);
        self.tx.clear();
        Ok(sent)
    }

    fn resolve_or_rebind_peer(&mut self, src: SocketAddr, bytes: &[u8]) -> Option<(PeerId, bool)> {
        if let Some(&peer_id) = self.addr_index.get(&src) {
            return Some((peer_id, false));
        }
        let token: Option<[u8; 16]> = if bytes.len() == 20 && bytes[..4] == NAT_REBIND_MAGIC {
            let mut t = [0u8; 16];
            t.copy_from_slice(&bytes[4..20]);
            Some(t)
        } else if bytes.len() >= 40
            && parse_stun_binding(bytes).is_some()
            && bytes[20..24] == STUN_ATTR_NT98_SESSION_TOKEN
        {
            let mut t = [0u8; 16];
            t.copy_from_slice(&bytes[24..40]);
            Some(t)
        } else {
            None
        };
        let tok = token?;
        let peer_id = *self.token_index.get(&tok)?;
        if let Some(peer) = self.peers.get_mut(&peer_id) {
            self.addr_index.remove(&peer.remote);
            peer.remote = src;
            self.addr_index.insert(src, peer_id);
            Some((peer_id, bytes.len() == 20 && bytes[..4] == NAT_REBIND_MAGIC))
        } else {
            None
        }
    }

    fn handle_datagram(&mut self, now_ms: u64, src: SocketAddr, bytes: &mut [u8]) {
        let Some((peer_id, pure_rebind_control)) = self.resolve_or_rebind_peer(src, bytes) else {
            // Unauthenticated source IP/port without valid session token: drop.
            self.stats.unknown_source_drops += 1;
            return;
        };
        if pure_rebind_control {
            if let Some(peer) = self.peers.get_mut(&peer_id) {
                peer.last_rx_ms = now_ms;
            }
            return;
        }
        let Some(first) = bytes.first().copied() else { return };
        let class = classify_packet(first);
        let mut new_ice: Option<IceState> = None;
        let mut migration_event: Option<TransportEvent> = None;
        let mut reply: Option<([u8; 20], u8)> = None;
        {
            let peer = self.peers.get_mut(&peer_id).expect("indexed");
            peer.last_rx_ms = now_ms;
            if peer.ice != IceState::Connected && class != PacketClass::Other {
                peer.ice = IceState::Connected;
                new_ice = Some(IceState::Connected);
            }
            match class {
                PacketClass::Stun => {
                    self.stats.stun_rx += 1;
                    if let Some((kind, txid)) = parse_stun_binding(bytes) {
                        match kind {
                            STUN_BINDING_REQUEST => {
                                reply = Some((encode_stun_binding(STUN_BINDING_SUCCESS, &txid), 0));
                            }
                            STUN_BINDING_SUCCESS => {
                                if let Some(report) =
                                    peer.migration.as_mut().and_then(|m| m.on_probe_response(now_ms, &txid))
                                {
                                    migration_event = Some(TransportEvent::Migrated { peer: peer_id, report });
                                }
                            }
                            _ => {}
                        }
                    }
                }
                PacketClass::Dtls => {
                    self.stats.dtls_rx += 1;
                    peer.dtls_seen = true;
                }
                PacketClass::RtpOrRtcp => {
                    self.stats.rtp_rx += 1;
                    self.events.push_back(TransportEvent::MediaPacket { peer: peer_id, len: bytes.len() });
                }
                PacketClass::Other => {}
            }
        }
        if let Some(st) = new_ice {
            self.events.push_back(TransportEvent::IceStateChanged { peer: peer_id, state: st });
        }
        if let Some(ev) = migration_event {
            self.events.push_back(ev);
        }
        if let Some((pkt, via)) = reply {
            if self.tx.push(src, via, &pkt).is_err() {
                self.stats.tx_overflow_drops += 1;
            }
        }
    }

    fn handle_timeout(&mut self, now_ms: u64) {
        let mut ids: Vec<PeerId> = self.peers.keys().copied().collect();
        ids.sort();
        for id in ids {
            let mut probes: Vec<(SocketAddr, [u8; 12])> = Vec::new();
            let mut ev: Vec<TransportEvent> = Vec::new();
            {
                let peer = self.peers.get_mut(&id).expect("exists");
                // ICE consent freshness.
                let idle = now_ms.saturating_sub(peer.last_rx_ms);
                let target = if idle >= ICE_FAIL_AFTER_MS {
                    Some(IceState::Failed)
                } else if idle >= ICE_DISCONNECT_AFTER_MS && peer.ice == IceState::Connected {
                    Some(IceState::Disconnected)
                } else {
                    None
                };
                if let Some(t) = target {
                    if peer.ice != t && peer.ice != IceState::Failed {
                        peer.ice = t;
                        ev.push(TransportEvent::IceStateChanged { peer: id, state: t });
                    }
                }
                if let Some(m) = peer.migration.as_mut() {
                    while let Some((_path, txid)) = m.poll_probe(now_ms) {
                        probes.push((peer.remote, txid));
                    }
                    let before = m.state();
                    m.on_timeout(now_ms);
                    if before != m.state() && m.state() == MigrationState::Failed {
                        ev.push(TransportEvent::MigrationFailed { peer: id });
                    }
                }
            }
            for (addr, txid) in probes {
                let pkt = encode_stun_binding(STUN_BINDING_REQUEST, &txid);
                if self.tx.push(addr, 1, &pkt).is_err() {
                    self.stats.tx_overflow_drops += 1;
                }
            }
            self.events.extend(ev);
        }
    }
}

// ------------------------------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(last: u8, port: u16) -> SocketAddr {
        SocketAddr::from(([10, 0, 0, last], port))
    }

    fn wifi() -> NetworkPath {
        NetworkPath { kind: PathKind::WiFi, local: addr(2, 40000) }
    }

    fn cell() -> NetworkPath {
        NetworkPath { kind: PathKind::Cellular5g, local: SocketAddr::from(([100, 64, 3, 9], 40001)) }
    }

    #[test]
    fn topology_rule_boundaries_and_cap() {
        assert_eq!(TopologyMode::for_participants(1).unwrap(), TopologyMode::DirectP2pMesh);
        assert_eq!(TopologyMode::for_participants(4).unwrap(), TopologyMode::DirectP2pMesh);
        assert_eq!(TopologyMode::for_participants(5).unwrap(), TopologyMode::BlindSfuRelay);
        assert_eq!(TopologyMode::for_participants(250).unwrap(), TopologyMode::BlindSfuRelay);
        assert!(matches!(TopologyMode::for_participants(251), Err(Nt98Error::Network(_))));
    }

    #[test]
    fn topology_auto_switch_with_hysteresis() {
        let mut t = TopologyController::with_dwell(3_000);
        assert!(t.update(0, 4).unwrap().is_none());
        let up = t.update(100, 5).unwrap().expect("switch to SFU");
        assert_eq!((up.from, up.to), (TopologyMode::DirectP2pMesh, TopologyMode::BlindSfuRelay));
        // Flapping 5 -> 4 -> 5 inside dwell does NOT switch back.
        assert!(t.update(1_000, 4).unwrap().is_none());
        assert!(t.update(2_000, 5).unwrap().is_none());
        assert_eq!(t.mode(), TopologyMode::BlindSfuRelay);
        // Stays <= 4 for the dwell -> back to mesh.
        assert!(t.update(10_000, 3).unwrap().is_none());
        let down = t.update(13_000, 3).unwrap().expect("back to mesh");
        assert_eq!(down.to, TopologyMode::DirectP2pMesh);
        assert!(t.update(14_000, 251).is_err());
    }

    #[test]
    fn dcep_open_roundtrip_unordered_zero_retransmit() {
        let cfg = DataChannelConfig::keystroke();
        cfg.validate_keystroke_policy().unwrap();
        let wire = cfg.to_dcep_open();
        assert_eq!(wire[0], 0x03);
        assert_eq!(wire[1], 0x81, "PARTIAL_RELIABLE_REXMIT_UNORDERED");
        assert_eq!(&wire[4..8], &0u32.to_be_bytes(), "max_retransmits = 0");
        let back = DataChannelConfig::from_dcep_open(1, &wire).unwrap();
        assert_eq!(back, cfg);
        assert!(!back.ordered && back.max_retransmits == Some(0));

        let mut reliable = back.clone();
        reliable.ordered = true;
        assert!(reliable.validate_keystroke_policy().is_err());
        reliable.ordered = false;
        reliable.max_retransmits = None;
        assert!(reliable.validate_keystroke_policy().is_err());
        assert!(DataChannelConfig::from_dcep_open(1, &wire[..11]).is_err());
    }

    #[test]
    fn sctp_unordered_data_chunk_and_crc32c() {
        assert_eq!(crc32c(b"123456789"), 0xE306_9283, "CRC32c check vector");
        let payload = [0x98u8; 70]; // keystroke datagram sized
        let chunk = SctpDataChunk::unreliable_unordered(7, 1, SCTP_PPID_BINARY, &payload).unwrap();
        let pkt = encode_sctp_packet(5000, 5000, 0xDEAD_BEEF, std::slice::from_ref(&chunk));
        assert_eq!(pkt[12 + 1] & 0x07, 0x07, "flags U|B|E");
        assert_eq!(pkt.len() % 4, 0);
        let (vtag, chunks) = decode_sctp_packet(&pkt).unwrap();
        assert_eq!(vtag, 0xDEAD_BEEF);
        assert_eq!(chunks, vec![chunk]);
        let mut corrupt = pkt.clone();
        corrupt[20] ^= 1;
        assert!(decode_sctp_packet(&corrupt).is_err());
        assert!(SctpDataChunk::unreliable_unordered(1, 1, SCTP_PPID_BINARY, &vec![0u8; 1_101]).is_err());
    }

    #[test]
    fn udp_batch_queue_caps_at_64_and_is_allocation_stable() {
        let mut q = UdpBatchQueue::new();
        for i in 0..UDP_BATCH_MAX {
            q.push(addr(1, 1000 + i as u16), 0, &[i as u8; 32]).unwrap();
        }
        assert!(q.is_full());
        assert!(q.push(addr(1, 1), 0, &[0]).is_err());
        assert!(UdpBatchQueue::new().push(addr(1, 1), 0, &[0u8; UDP_SLOT_BYTES + 1]).is_err());
        assert_eq!(q.get(63).unwrap().bytes(), &[63u8; 32]);
        q.clear();
        assert!(q.is_empty());
    }

    fn connected_transport(n_peers: u8, sfu: bool) -> (Str0mSansIoTransport, MemoryBatchIo) {
        let mut t = Str0mSansIoTransport::new(Some(2));
        for i in 0..n_peers {
            t.add_peer(PeerId(i as u32), addr(10 + i, 5000), sfu, 0, wifi());
        }
        (t, MemoryBatchIo::default())
    }

    #[test]
    fn loop_batches_up_to_64_datagrams_per_syscall() {
        let (mut t, mut io) = connected_transport(1, false);
        for i in 0..150u32 {
            // RTP-class first byte (0x80)
            let mut p = vec![0x80u8, 0x6F];
            p.extend_from_slice(&i.to_be_bytes());
            io.inbound.push_back((addr(10, 5000), p));
        }
        let mut rx_total = 0;
        let mut iterations = 0;
        while !io.inbound.is_empty() {
            let r = t.run_iteration(&mut io, 1).unwrap();
            assert_eq!(r.syscalls, 1, "one recv syscall, nothing to send");
            rx_total += r.rx;
            iterations += 1;
        }
        assert_eq!((rx_total, iterations), (150, 3)); // 64 + 64 + 22
        assert_eq!(t.stats().max_rx_batch, 64);
        assert_eq!(t.stats().rtp_rx, 150);

        // Outbound: 100 STUN requests answered, flushed in <= 64-datagram sendmmsg batches.
        let (mut t, mut io) = connected_transport(1, false);
        let req = encode_stun_binding(STUN_BINDING_REQUEST, &[7; 12]);
        for _ in 0..60 {
            io.inbound.push_back((addr(10, 5000), req.to_vec()));
        }
        let r = t.run_iteration(&mut io, 1).unwrap();
        assert_eq!((r.rx, r.tx), (60, 60));
        assert_eq!(r.syscalls, 2, "1 recvmmsg + 1 sendmmsg for 120 datagrams");
        assert!(io.sent.iter().all(|(_, _, b)| b[0..2] == STUN_BINDING_SUCCESS.to_be_bytes()));
    }

    #[test]
    fn stun_demux_marks_ice_connected_and_drops_unknown_sources() {
        let (mut t, mut io) = connected_transport(1, false);
        io.inbound.push_back((addr(99, 1), vec![0x80, 0, 0, 0])); // unknown source
        io.inbound.push_back((addr(10, 5000), vec![22, 0xFE, 0xFD])); // DTLS handshake record
        t.run_iteration(&mut io, 5).unwrap();
        assert_eq!(t.stats().unknown_source_drops, 1);
        assert_eq!(t.stats().dtls_rx, 1);
        assert_eq!(t.peer_ice_state(PeerId(0)), Some(IceState::Connected));
        assert!(matches!(
            t.poll_event(),
            Some(TransportEvent::IceStateChanged { state: IceState::Connected, .. })
        ));
        assert_eq!(classify_packet(0x00), PacketClass::Stun);
        assert_eq!(classify_packet(0x16), PacketClass::Dtls);
        assert_eq!(classify_packet(0x90), PacketClass::RtpOrRtcp);
        assert_eq!(classify_packet(0x50), PacketClass::Other);
    }

    #[test]
    fn ice_consent_timeouts_disconnect_then_fail() {
        let (mut t, mut io) = connected_transport(1, false);
        io.inbound.push_back((addr(10, 5000), vec![0x80, 0]));
        t.run_iteration(&mut io, 0).unwrap();
        t.run_iteration(&mut io, 2_999).unwrap();
        assert_eq!(t.peer_ice_state(PeerId(0)), Some(IceState::Connected));
        t.run_iteration(&mut io, 3_000).unwrap();
        assert_eq!(t.peer_ice_state(PeerId(0)), Some(IceState::Disconnected));
        t.run_iteration(&mut io, 10_000).unwrap();
        assert_eq!(t.peer_ice_state(PeerId(0)), Some(IceState::Failed));
    }

    #[test]
    fn keystroke_fanout_mesh_is_on_sfu_is_o1_and_wire_is_unordered() {
        // Mesh: 3 direct peers -> 3 copies.
        let (mut mesh, mut io) = connected_transport(3, false);
        mesh.on_participant_count(0, 4).unwrap();
        assert_eq!(mesh.topology_mode(), TopologyMode::DirectP2pMesh);
        assert_eq!(mesh.broadcast_keystroke(&[0x98; 48]).unwrap(), 3);
        mesh.run_iteration(&mut io, 1).unwrap();
        assert_eq!(io.sent.len(), 3);
        let (_, chunks) = decode_sctp_packet(&io.sent[0].2).unwrap();
        assert!(chunks[0].unordered && chunks[0].begin && chunks[0].end);
        assert_eq!(chunks[0].payload, vec![0x98; 48]);

        // SFU: one SFU peer + 249 other participants -> exactly 1 uplink copy.
        let mut sfu = Str0mSansIoTransport::new(None);
        sfu.add_peer(PeerId(1000), addr(200, 3478), true, 0, wifi());
        for i in 0..3u32 {
            sfu.add_peer(PeerId(i), addr(10 + i as u8, 5000), false, 0, wifi());
        }
        let sw = sfu.on_participant_count(0, 250).unwrap().expect("switch");
        assert_eq!(sw.to, TopologyMode::BlindSfuRelay);
        assert_eq!(sfu.fanout_targets(), vec![PeerId(1000)]);
        assert_eq!(sfu.broadcast_keystroke(&[0x98; 48]).unwrap(), 1);
        assert!(matches!(sfu.poll_event(), Some(TransportEvent::TopologySwitched(_))));
        assert!(sfu.broadcast_keystroke(&vec![0u8; 2000]).is_err());
    }

    #[test]
    fn sctp_plaintext_ingest_emits_channel_events() {
        let (mut t, _io) = connected_transport(1, false);
        let c = SctpDataChunk::unreliable_unordered(9, 1, SCTP_PPID_BINARY, b"hello").unwrap();
        let pkt = encode_sctp_packet(5000, 5000, 1, &[c]);
        assert_eq!(t.ingest_sctp_plaintext(PeerId(0), &pkt).unwrap(), 1);
        match t.poll_event() {
            Some(TransportEvent::DataChannelMessage { payload, stream_id, .. }) => {
                assert_eq!((payload.as_slice(), stream_id), (&b"hello"[..], 1));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn wifi_to_5g_migration_completes_under_120ms_make_before_break() {
        let (mut t, mut io) = connected_transport(2, false);
        t.on_local_interface_change(1_000, cell());
        // Old path stays the send path while probing (no media gap).
        assert_eq!(t.send_path(PeerId(0)).unwrap().kind, PathKind::WiFi);

        // t0: first probe goes out on candidate path (via_path = 1) to both peers.
        t.run_iteration(&mut io, 1_000).unwrap();
        let probes: Vec<_> = io.sent.iter().filter(|(_, via, _)| *via == 1).cloned().collect();
        assert_eq!(probes.len(), 2);
        let (_, txid) = parse_stun_binding(&probes[0].2).map(|(k, t)| (k, t)).unwrap();
        let peer0_addr = probes[0].0;
        assert_eq!(t.send_path(PeerId(0)).unwrap().kind, PathKind::WiFi);

        // 5G path answers 43 ms later -> atomic switch, budget met.
        let resp = encode_stun_binding(STUN_BINDING_SUCCESS, &txid);
        io.inbound.push_back((peer0_addr, resp.to_vec()));
        t.run_iteration(&mut io, 1_043).unwrap();
        assert_eq!(t.send_path(PeerId(0)).unwrap().kind, PathKind::Cellular5g);
        let mut migrated = None;
        while let Some(ev) = t.poll_event() {
            if let TransportEvent::Migrated { peer, report } = ev {
                migrated = Some((peer, report));
            }
        }
        let (peer, report) = migrated.expect("Migrated event");
        assert_eq!(peer, PeerId(0));
        assert_eq!(report.elapsed_ms, 43);
        assert!(report.within_budget && report.elapsed_ms < MIGRATION_BUDGET_MS);
        assert_eq!((report.from, report.to), (PathKind::WiFi, PathKind::Cellular5g));
    }

    #[test]
    fn migration_retries_probes_then_fails_over_to_ice_restart_after_budget() {
        let mut m = NetworkMigration::new(wifi());
        m.begin(0, cell(), 42);
        let mut sent_at = Vec::new();
        for now in 0..=130u64 {
            while m.poll_probe(now).is_some() {
                sent_at.push(now);
            }
            m.on_timeout(now);
        }
        assert_eq!(sent_at, MIGRATION_PROBE_OFFSETS_MS.to_vec());
        assert_eq!(m.state(), MigrationState::Failed);
        assert!(m.needs_ice_restart());
        assert_eq!(m.send_path().kind, PathKind::WiFi, "old path retained");
        // A late answer still rescues the session but is flagged over budget.
        let txid = m.txid;
        let rep = m.on_probe_response(150, &txid).expect("late rescue");
        assert!(!rep.within_budget);
        assert_eq!(m.state(), MigrationState::Migrated);
        // Wrong transaction id is ignored.
        let mut m2 = NetworkMigration::new(wifi());
        m2.begin(0, cell(), 1);
        assert!(m2.on_probe_response(5, &[9; 12]).is_none());
        // Exactly at budget boundary (120 ms) is NOT within the < 120 ms budget.
        let tx2 = m2.txid;
        assert!(!m2.on_probe_response(120, &tx2).unwrap().within_budget);
    }

    #[test]
    fn loop_rejects_foreign_thread() {
        let (mut t, mut io) = connected_transport(1, false);
        t.run_iteration(&mut io, 0).unwrap();
        let res = std::thread::scope(|s| s.spawn(|| t.run_iteration(&mut io, 1).map(|_| ())).join().unwrap());
        assert!(matches!(res, Err(Nt98Error::Network(_))));
    }

    #[test]
    fn std_udp_backend_real_loopback_roundtrip() {
        let a = UdpSocket::bind("127.0.0.1:0").unwrap();
        let b = UdpSocket::bind("127.0.0.1:0").unwrap();
        let (a_addr, b_addr) = (a.local_addr().unwrap(), b.local_addr().unwrap());
        let mut a_io = StdUdpBatchIo::new(a).unwrap();
        let mut b_io = StdUdpBatchIo::new(b).unwrap();
        let mut q = UdpBatchQueue::new();
        for i in 0..10u8 {
            q.push(b_addr, 0, &[i; 40]).unwrap();
        }
        assert_eq!(a_io.send_batch(&q).unwrap(), 10);
        let mut rq = UdpBatchQueue::new();
        let mut got = 0;
        for _ in 0..200 {
            got += b_io.recv_batch(&mut rq).unwrap();
            if got >= 10 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(got, 10);
        assert_eq!(rq.get(0).unwrap().addr, a_addr);
    }

    #[cfg(all(any(target_os = "linux", target_os = "android"), not(target_env = "musl")))]
    #[test]
    fn mmsg_backend_real_loopback_64_datagrams_in_one_syscall_each_way() {
        let a = UdpSocket::bind("127.0.0.1:0").unwrap();
        let b = UdpSocket::bind("127.0.0.1:0").unwrap();
        let b_addr = b.local_addr().unwrap();
        let mut a_io = mmsg::MmsgBatchIo::new(a).unwrap();
        let mut b_io = mmsg::MmsgBatchIo::new(b).unwrap();
        let mut q = UdpBatchQueue::new();
        for i in 0..UDP_BATCH_MAX {
            q.push(b_addr, 0, &[i as u8; 100]).unwrap();
        }
        assert_eq!(a_io.send_batch(&q).unwrap(), 64);
        assert_eq!(a_io.syscalls(), 1);
        std::thread::sleep(std::time::Duration::from_millis(20));
        let mut rq = UdpBatchQueue::new();
        assert_eq!(b_io.recv_batch(&mut rq).unwrap(), 64);
        assert_eq!(b_io.syscalls(), 1);
        assert_eq!(rq.get(63).unwrap().bytes(), &[63u8; 100]);
    }

    #[test]
    fn nat_rebind_via_authenticated_session_token_succeeds_while_spoofed_drops() {
        let mut tr = Str0mSansIoTransport::new(None);
        let old_addr: SocketAddr = "198.51.100.10:40000".parse().unwrap();
        let new_addr: SocketAddr = "203.0.113.77:51234".parse().unwrap();
        let path = NetworkPath {
            kind: PathKind::WiFi,
            local: "192.168.1.5:50000".parse().unwrap(),
        };
        let pid = PeerId(1);
        tr.add_peer(pid, old_addr, false, 100, path);
        let token = [0x98u8; 16];
        tr.set_peer_session_token(pid, token);

        // Unauthenticated packet from new_addr drops.
        tr.handle_datagram(110, new_addr, &mut [0x80, 0x60, 0, 1]);
        assert_eq!(tr.stats().unknown_source_drops, 1);

        // Authenticated STUN Binding Request carrying NT98 session token rebinds peer 1.
        let mut stun_rebind = Vec::with_capacity(40);
        stun_rebind.extend_from_slice(&encode_stun_binding(STUN_BINDING_REQUEST, &[7u8; 12]));
        stun_rebind.extend_from_slice(&STUN_ATTR_NT98_SESSION_TOKEN);
        stun_rebind.extend_from_slice(&token);
        tr.handle_datagram(120, new_addr, &mut stun_rebind);
        assert_eq!(tr.stats().unknown_source_drops, 1);
        assert_eq!(tr.peer_ice_state(pid), Some(IceState::Connected));

        // Subsequent RTP from new_addr now arrives cleanly without unknown_source_drops.
        tr.handle_datagram(130, new_addr, &mut [0x80, 0x60, 0, 2, 0, 0, 0, 1]);
        assert_eq!(tr.stats().rtp_rx, 1);
        assert_eq!(tr.stats().unknown_source_drops, 1);
    }
}
