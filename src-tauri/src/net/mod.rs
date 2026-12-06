//! NT98 Zero-Trust Networking, Unreliable Keystroke Datagrams, Zero-Cache P2P Swarms,
//! and Zero-Metadata Blind Relay Routing.
//!
//! Architectural guarantees:
//! - **Strict Non-iOS Gating**: Targets Windows, macOS, Linux, and Android exclusively.
//! - **Zero HOL Blocking (`keystroke_datagram`)**: `ordered: false, max_retransmits: 0`
//!   over `str0m` SCTP DataChannels / `quinn` RFC 9221 QUIC unreliable datagrams with
//!   26-byte big-endian AAD headers, stateless 12-byte nonces (`leaf || seq`), and O(1)
//!   per-sender monotonic watermark drops.
//! - **Zero App Storage Bloat (`ephemeral_p2p`)**: 100GB+ P2P chunked streaming modeled
//!   on `iroh-blobs` BLAKE3 Bao Merkle verification + ChaCha20-Poly1305 AEAD using direct
//!   OS positional `read_at`/`write_at` (`#[cfg(unix)]`) and `seek_read`/`seek_write`
//!   (`#[cfg(windows)]`), with instant auto-vanish upon 100% completion or abort.
//! - **Sans-I/O WebRTC (`webrtc_transport`)**: `str0m`-shaped single-thread pinned UDP loop,
//!   `DirectP2pMesh` (`<= 4`) <-> `BlindSfuRelay` (`<= 250`) topology switching, SCTP
//!   `ordered: false, max_retransmits: 0` DataChannel framing, `recvmmsg`/`sendmmsg` batches of
//!   up to 64 datagrams, and `< 120 ms` Wi-Fi -> 5G make-before-break path migration.
//! - **Zero Metadata Persistence (`blind_relay`)**: Community relay envelope router keyed
//!   solely on rotating 16-byte MLS-Exporter `blind_routing_tag` slots and X25519
//!   sealed-sender envelopes with traffic-analysis bucket padding.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

pub mod blind_relay;
pub mod ephemeral_p2p;
pub mod keystroke_datagram;
pub mod webrtc_transport;
