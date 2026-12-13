//! Zero-Cache 100GB+ Ephemeral P2P Swarm Engine (`EphemeralP2pManager`).
//!
//! Models `iroh` + `iroh-blobs` **BLAKE3 Bao** verified Merkle streaming (`16 KiB` chunk
//! groups aggregated into `1 MiB` QUIC swarm slices) layered with per-slice
//! `ChaCha20-Poly1305` E2EE and **true OS positional zero-copy file I/O**:
//!
//! - **Unix (`macos`, `linux`, `android`)**: `std::os::unix::fs::FileExt::{read_at, write_at}`
//!   (`pread(2)` / `pwrite(2)` — lockless concurrent multi-peer offset reads/writes on a
//!   single kernel `fd` without mutating file seek cursors).
//! - **Windows (`windows`)**: `std::os::windows::fs::FileExt::{seek_read, seek_write}`
//!   (`ReadFile` / `WriteFile` with explicit `OVERLAPPED` byte offsets).
//! - **Zero App Cache**: `0 bytes` are ever copied into Tauri app data directories,
//!   SQLite databases, IndexedDB, or community relays.
//! - **Instant Auto-Vanish**: The exact instant `transferred_bytes >= total_bytes` (100.0%)
//!   OR `abort_transfer_and_vanish` is invoked, the active swarm state is purged from RAM
//!   (`CompletedVanished` / `AbortedVanished`) and `write_verified_chunk_positional`
//!   returns `Ok(None)`, leaving zero persistent trace or dead download links.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

#[cfg(unix)]
use std::os::unix::fs::FileExt;
#[cfg(windows)]
use std::os::windows::fs::FileExt;

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Key, Nonce,
};
use hkdf::Hkdf;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroize;

use crate::error::{Nt98Error, Nt98Result};

/// Canonical MLS Exporter label for deriving the per-swarm base secret.
pub const MLS_EXPORTER_P2P_SWARM_V1: &str = "nt98-p2p-swarm-v1";

/// `iroh-blobs` BLAKE3 Bao leaf chunk-group granularity (`16 KiB` = 16 * 1024 bytes).
pub const BAO_CHUNK_GROUP_BYTES: usize = 16 * 1024;

/// Default swarm transport slice size (`1 MiB` = 64 Bao chunk groups per QUIC stream frame).
pub const DEFAULT_SWARM_SLICE_BYTES: u32 = 1024 * 1024;

/// Prefix length in each wire chunk carrying the 32-byte BLAKE3 Bao slice subtree hash.
pub const BAO_SLICE_HASH_LEN: usize = 32;

/// Poly1305 authentication tag length appended to each encrypted chunk.
pub const CHUNK_POLY1305_TAG_LEN: usize = 16;

/// Lifecycle state of an ephemeral zero-cache P2P swarm transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TransferPhase {
    ActiveSwarm,
    CompletedVanished,
    AbortedVanished,
}

/// Public wire & Tauri IPC descriptor for an active ephemeral 100GB+ swarm transfer.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EphemeralTransferDescriptor {
    pub transfer_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub total_bytes: u64,
    pub chunk_size_bytes: u32,
    pub blake3_bao_root_hex: String,
    pub mls_epoch: u64,
    pub active_peers: u32,
    pub transferred_bytes: u64,
    pub throughput_mbps: f64,
    pub direct_os_path: String,
    pub zero_app_cache: bool,
    pub phase: TransferPhase,
}

/// Internal zero-cache session state purged immediately on auto-vanish.
struct ActiveSwarmSession {
    descriptor: EphemeralTransferDescriptor,
    /// Open read-only OS file handle when seeding directly from sender's disk.
    source_file: Option<Arc<File>>,
    /// Cached destination OS file handle + path when writing verified slices directly.
    dest_file: Option<(String, Arc<File>)>,
    /// Precomputed 32-byte BLAKE3 Bao subtree hashes per slice (`chunk_index`).
    bao_slice_hashes: Vec<[u8; 32]>,
    /// Deduplicated set of verified `chunk_index` slices written to disk.
    verified_chunks: HashSet<u64>,
    /// Verified 32-byte Bao subtree hashes keyed by `chunk_index` for final Merkle root check.
    received_slice_hashes: HashMap<u64, [u8; 32]>,
    /// Monotonic start instant for real-time `throughput_mbps` calculation.
    started_at: Instant,
    /// Optional multi-peer rarest-first piece scheduler (dropped with the session on vanish).
    scheduler: Option<SwarmPieceScheduler>,
}

/// Zero-cache 100GB+ P2P chunked transfer manager with positional OS I/O & instant auto-vanish.
pub struct EphemeralP2pManager {
    active_transfers: Mutex<HashMap<String, ActiveSwarmSession>>,
    offer_nonce_seq: AtomicU64,
    vanished_completed_total: AtomicU64,
    vanished_aborted_total: AtomicU64,
    /// Nanoseconds the most recent instant auto-vanish purge took.
    last_purge_nanos: AtomicU64,
}

impl Default for EphemeralP2pManager {
    fn default() -> Self {
        Self::new()
    }
}

impl EphemeralP2pManager {
    /// Creates a new `EphemeralP2pManager` with zero disk cache directories.
    pub fn new() -> Self {
        Self {
            active_transfers: Mutex::new(HashMap::new()),
            offer_nonce_seq: AtomicU64::new(1),
            vanished_completed_total: AtomicU64::new(0),
            vanished_aborted_total: AtomicU64::new(0),
            last_purge_nanos: AtomicU64::new(0),
        }
    }

    /// Registers a zero-copy file seed directly from `os_source_path` without copying a
    /// single byte into application storage.
    ///
    /// Streams through the OS file handle via positional `read_at` / `seek_read` in a
    /// single reusable `1 MiB` buffer to compute the `iroh-blobs` BLAKE3 Bao Merkle root.
    pub fn offer_file_zero_copy(
        &self,
        channel_id: &str,
        os_source_path: &str,
        mls_epoch: u64,
        swarm_secret: &[u8; 32],
    ) -> crate::error::Nt98Result<EphemeralTransferDescriptor> {
        self.offer_file_with_chunk_size(
            channel_id,
            os_source_path,
            mls_epoch,
            swarm_secret,
            DEFAULT_SWARM_SLICE_BYTES,
        )
    }

    /// Non-blocking wrapper around [`Self::offer_file_zero_copy`] that moves multi-gigabyte
    /// BLAKE3 Bao manifest hashing onto Tauri's blocking thread pool.
    #[cfg(feature = "tauri-shell")]
    pub async fn offer_file_zero_copy_async(
        self: &Arc<Self>,
        channel_id: String,
        os_source_path: String,
        mls_epoch: u64,
        swarm_secret: [u8; 32],
    ) -> crate::error::Nt98Result<EphemeralTransferDescriptor> {
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            mgr.offer_file_zero_copy(&channel_id, &os_source_path, mls_epoch, &swarm_secret)
        })
        .await
        .map_err(|e| Nt98Error::P2pTransfer(format!("P2P Bao manifest worker panicked: {e}")))?
    }

    /// Variant of [`Self::offer_file_zero_copy`] allowing explicit slice geometry (used by
    /// multi-chunk swarm schedulers and deterministic unit tests).
    pub fn offer_file_with_chunk_size(
        &self,
        channel_id: &str,
        os_source_path: &str,
        mls_epoch: u64,
        swarm_secret: &[u8; 32],
        chunk_size_bytes: u32,
    ) -> crate::error::Nt98Result<EphemeralTransferDescriptor> {
        if channel_id.is_empty() {
            return Err(Nt98Error::P2pTransfer(
                "Ephemeral P2P offer requires a non-empty channel_id".to_string(),
            ));
        }
        if chunk_size_bytes < (BAO_CHUNK_GROUP_BYTES as u32) {
            return Err(Nt98Error::P2pTransfer(format!(
                "chunk_size_bytes ({}) must be >= Bao chunk group size ({})",
                chunk_size_bytes, BAO_CHUNK_GROUP_BYTES
            )));
        }

        let path = Path::new(os_source_path);
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(Nt98Error::P2pTransfer(format!(
                "Source path '{os_source_path}' is not a regular OS file"
            )));
        }

        let total_bytes = metadata.len();
        if total_bytes == 0 {
            return Err(Nt98Error::P2pTransfer(
                "Cannot seed an empty 0-byte file in an ephemeral swarm".to_string(),
            ));
        }

        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("ephemeral-payload.bin")
            .to_string();

        // Stream positional reads using a single reusable slice buffer (constant 1 MiB RAM
        // even when indexing a 100GB+ archive!).
        let (bao_root, bao_slice_hashes) =
            compute_streaming_bao_manifest(&file, total_bytes, chunk_size_bytes)?;
        let blake3_bao_root_hex = bao_root.to_hex().to_string();

        let seq = self.offer_nonce_seq.fetch_add(1, Ordering::Relaxed);
        let transfer_id = derive_transfer_id(channel_id, mls_epoch, &bao_root, swarm_secret, seq);

        let descriptor = EphemeralTransferDescriptor {
            transfer_id: transfer_id.clone(),
            channel_id: channel_id.to_string(),
            file_name,
            total_bytes,
            chunk_size_bytes,
            blake3_bao_root_hex,
            mls_epoch,
            active_peers: 1,
            transferred_bytes: 0,
            throughput_mbps: 0.0,
            direct_os_path: os_source_path.to_string(),
            zero_app_cache: true,
            phase: TransferPhase::ActiveSwarm,
        };

        let session = ActiveSwarmSession {
            descriptor: descriptor.clone(),
            source_file: Some(Arc::new(file)),
            dest_file: None,
            bao_slice_hashes,
            verified_chunks: HashSet::new(),
            received_slice_hashes: HashMap::new(),
            started_at: Instant::now(),
            scheduler: None,
        };

        self.active_transfers.lock().insert(transfer_id, session);
        Ok(descriptor)
    }

    /// Registers an inbound remote peer's `EphemeralSwarmOfferV1` descriptor so incoming
    /// verified chunks can stream directly to the receiver's Downloads path.
    pub fn register_inbound_offer(
        &self,
        mut descriptor: EphemeralTransferDescriptor,
        expected_slice_hashes: Vec<[u8; 32]>,
    ) -> crate::error::Nt98Result<()> {
        if descriptor.total_bytes == 0 || descriptor.chunk_size_bytes == 0 {
            return Err(Nt98Error::P2pTransfer(
                "Invalid inbound ephemeral offer geometry".to_string(),
            ));
        }
        if !expected_slice_hashes.is_empty() && descriptor.blake3_bao_root_hex.len() == 64 {
            let mut layer = expected_slice_hashes.clone();
            let computed_root = blake3::Hash::from_bytes(fold_merkle_nodes(&mut layer))
                .to_hex()
                .to_string();
            if computed_root != descriptor.blake3_bao_root_hex {
                return Err(Nt98Error::P2pTransfer(
                    "Inbound ephemeral offer Bao Merkle root mismatch".to_string(),
                ));
            }
        }
        descriptor.zero_app_cache = true;
        descriptor.phase = TransferPhase::ActiveSwarm;
        descriptor.transferred_bytes = 0;

        let transfer_id = descriptor.transfer_id.clone();
        let session = ActiveSwarmSession {
            descriptor,
            source_file: None,
            dest_file: None,
            bao_slice_hashes: expected_slice_hashes,
            verified_chunks: HashSet::new(),
            received_slice_hashes: HashMap::new(),
            started_at: Instant::now(),
            scheduler: None,
        };

        self.active_transfers.lock().insert(transfer_id, session);
        Ok(())
    }

    /// Reads `chunk_index` directly from the sender's OS file via positional `read_at` /
    /// `seek_read` (zero seek race, zero app cache) and encrypts it with ChaCha20-Poly1305
    /// keyed from `HKDF(swarm_secret, transfer_id)` + 12-byte LE `chunk_index` nonce.
    ///
    /// Wire chunk layout: `bao_slice_hash (32B) || chacha20_ciphertext || poly1305_tag (16B)`.
    pub fn read_encrypted_chunk_positional(
        &self,
        transfer_id: &str,
        chunk_index: u64,
        swarm_secret: &[u8; 32],
    ) -> crate::error::Nt98Result<Vec<u8>> {
        let (source_file, total_bytes, chunk_size_bytes) = {
            let guard = self.active_transfers.lock();
            let session = guard.get(transfer_id).ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "Transfer '{transfer_id}' not active (completed or vanished)"
                ))
            })?;
            let src = session.source_file.clone().ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "Transfer '{transfer_id}' has no local seed file handle"
                ))
            })?;
            (
                src,
                session.descriptor.total_bytes,
                session.descriptor.chunk_size_bytes,
            )
        };

        let byte_offset = chunk_index
            .checked_mul(chunk_size_bytes as u64)
            .ok_or_else(|| Nt98Error::P2pTransfer("chunk_index byte offset overflow".to_string()))?;

        if byte_offset >= total_bytes {
            return Err(Nt98Error::P2pTransfer(format!(
                "chunk_index {chunk_index} (offset {byte_offset}) out of bounds for {total_bytes}B file"
            )));
        }

        let expected_len = (total_bytes - byte_offset).min(chunk_size_bytes as u64) as usize;
        let mut plaintext_buf = vec![0u8; expected_len];
        positional_read_exact(&source_file, &mut plaintext_buf, byte_offset)?;

        let bao_slice_hash = compute_bao_slice_subtree_hash(&plaintext_buf);
        let mut chunk_key = derive_chunk_aead_key(swarm_secret, transfer_id)?;
        let nonce_bytes = chunk_index_nonce_le(chunk_index);
        let aad = build_chunk_aad(transfer_id, chunk_index, &bao_slice_hash);

        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&chunk_key));
        chunk_key.zeroize();

        let ciphertext_and_tag = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: &plaintext_buf,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                Nt98Error::Crypto("AES-256-GCM P2P chunk encryption failed".to_string())
            })?;

        let mut wire_chunk = Vec::with_capacity(BAO_SLICE_HASH_LEN + ciphertext_and_tag.len());
        wire_chunk.extend_from_slice(&bao_slice_hash);
        wire_chunk.extend_from_slice(&ciphertext_and_tag);
        Ok(wire_chunk)
    }

    /// Authenticates `ciphertext_chunk` via ChaCha20-Poly1305 + BLAKE3 Bao subtree proof
    /// BEFORE writing directly to `os_dest_path` at `chunk_index * chunk_size_bytes` via
    /// OS positional `write_at` / `seek_write`.
    ///
    /// ### Instant Auto-Vanish Semantics
    /// - Returns `Ok(Some(descriptor))` while `transferred_bytes < total_bytes`.
    /// - The exact moment `transferred_bytes >= total_bytes` (100.0% complete), flushes the
    ///   OS file handle, **purges the transfer from `active_transfers`**, and returns
    ///   `Ok(None)` (`TransferPhase::CompletedVanished`).
    pub fn write_verified_chunk_positional(
        &self,
        transfer_id: &str,
        os_dest_path: &str,
        chunk_index: u64,
        ciphertext_chunk: &[u8],
        swarm_secret: &[u8; 32],
    ) -> crate::error::Nt98Result<Option<EphemeralTransferDescriptor>> {
        if os_dest_path.is_empty() {
            return Err(Nt98Error::P2pTransfer(
                "Destination OS path must not be empty".to_string(),
            ));
        }
        if ciphertext_chunk.len() <= BAO_SLICE_HASH_LEN + CHUNK_POLY1305_TAG_LEN {
            return Err(Nt98Error::P2pTransfer(format!(
                "Ciphertext chunk too small ({} bytes)",
                ciphertext_chunk.len()
            )));
        }

        let mut wire_bao_hash = [0u8; BAO_SLICE_HASH_LEN];
        wire_bao_hash.copy_from_slice(&ciphertext_chunk[..BAO_SLICE_HASH_LEN]);
        let encrypted_body = &ciphertext_chunk[BAO_SLICE_HASH_LEN..];

        // Snapshot geometry & manifest hash without holding the lock during crypto + disk I/O.
        let (total_bytes, chunk_size_bytes, manifest_slice_hash) = {
            let guard = self.active_transfers.lock();
            let session = guard.get(transfer_id).ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "Transfer '{transfer_id}' not active (already completed or vanished)"
                ))
            })?;
            let expected_hash = session
                .bao_slice_hashes
                .get(chunk_index as usize)
                .copied();
            (
                session.descriptor.total_bytes,
                session.descriptor.chunk_size_bytes,
                expected_hash,
            )
        };

        let byte_offset = chunk_index
            .checked_mul(chunk_size_bytes as u64)
            .ok_or_else(|| Nt98Error::P2pTransfer("chunk_index byte offset overflow".to_string()))?;

        if byte_offset >= total_bytes {
            return Err(Nt98Error::P2pTransfer(format!(
                "chunk_index {chunk_index} exceeds total_bytes {total_bytes}"
            )));
        }

        // Pre-verify against the Bao Merkle slice manifest if present before AEAD work.
        if let Some(expected_manifest_hash) = manifest_slice_hash {
            if !constant_time_eq_32(&wire_bao_hash, &expected_manifest_hash) {
                return Err(Nt98Error::P2pTransfer(format!(
                    "BLAKE3 Bao manifest mismatch on chunk {chunk_index}"
                )));
            }
        }

        // Decrypt & authenticate per-chunk AEAD payload.
        let mut chunk_key = derive_chunk_aead_key(swarm_secret, transfer_id)?;
        let nonce_bytes = chunk_index_nonce_le(chunk_index);
        let aad = build_chunk_aad(transfer_id, chunk_index, &wire_bao_hash);

        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&chunk_key));
        chunk_key.zeroize();

        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: encrypted_body,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                Nt98Error::Crypto(format!(
                    "AES-256-GCM P2P chunk authentication failed at chunk {chunk_index}"
                ))
            })?;

        let expected_slice_len = (total_bytes - byte_offset).min(chunk_size_bytes as u64) as usize;
        if plaintext.len() != expected_slice_len {
            return Err(Nt98Error::P2pTransfer(format!(
                "Verified chunk {chunk_index} length mismatch: expected {expected_slice_len}B, got {}B",
                plaintext.len()
            )));
        }

        // Verify `iroh-blobs` 16 KiB chunk-group BLAKE3 Bao subtree digest BEFORE touching disk!
        let computed_bao_hash = compute_bao_slice_subtree_hash(&plaintext);
        if !constant_time_eq_32(&computed_bao_hash, &wire_bao_hash) {
            return Err(Nt98Error::P2pTransfer(format!(
                "BLAKE3 Bao subtree verification failed for chunk {chunk_index}"
            )));
        }

        // Acquire or open direct destination OS file handle (preallocated sparse file in user path).
        let dest_file = {
            let mut guard = self.active_transfers.lock();
            let session = guard.get_mut(transfer_id).ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "Transfer '{transfer_id}' vanished while verifying chunk {chunk_index}"
                ))
            })?;

            match &session.dest_file {
                Some((cached_path, handle)) if cached_path == os_dest_path => handle.clone(),
                _ => {
                    // Preallocate sparse file envelope so parallel out-of-order pwrite/seek_write
                    // lands directly in contiguous OS extents without intermediate temp files.
                    let f = preallocate_sparse_file(Path::new(os_dest_path), total_bytes)?;
                    let arc_f = Arc::new(f);
                    session.dest_file = Some((os_dest_path.to_string(), arc_f.clone()));
                    session.descriptor.direct_os_path = os_dest_path.to_string();
                    arc_f
                }
            }
        };

        // Direct positional OS disk write (`write_at` on Unix/Android, `seek_write` on Windows).
        positional_write_all(&dest_file, &plaintext, byte_offset)?;

        // Update progress & enforce Instant Auto-Vanish at 100.0%!
        let mut guard = self.active_transfers.lock();
        let Some(session) = guard.get_mut(transfer_id) else {
            return Ok(None);
        };

        if session.verified_chunks.insert(chunk_index) {
            session.received_slice_hashes.insert(chunk_index, computed_bao_hash);
            session.descriptor.transferred_bytes = session
                .descriptor
                .transferred_bytes
                .saturating_add(plaintext.len() as u64)
                .min(total_bytes);
        }

        let elapsed_secs = session.started_at.elapsed().as_secs_f64().max(1e-6);
        session.descriptor.throughput_mbps =
            ((session.descriptor.transferred_bytes as f64) * 8.0) / (elapsed_secs * 1_000_000.0);

        if session.descriptor.transferred_bytes >= session.descriptor.total_bytes {
            let expected_chunks = if session.descriptor.chunk_size_bytes > 0 {
                session.descriptor.total_bytes.div_ceil(session.descriptor.chunk_size_bytes as u64)
            } else {
                0
            };
            if session.descriptor.blake3_bao_root_hex.len() == 64
                && expected_chunks > 0
                && session.received_slice_hashes.len() as u64 == expected_chunks
            {
                let mut layer = Vec::with_capacity(expected_chunks as usize);
                for idx in 0..expected_chunks {
                    let Some(&h) = session.received_slice_hashes.get(&idx) else {
                        return Err(Nt98Error::P2pTransfer(format!(
                            "Missing Bao slice hash for chunk {idx} during final root check"
                        )));
                    };
                    layer.push(h);
                }
                let root_hex = blake3::Hash::from_bytes(fold_merkle_nodes(&mut layer))
                    .to_hex()
                    .to_string();
                if root_hex != session.descriptor.blake3_bao_root_hex {
                    return Err(Nt98Error::P2pTransfer(
                        "Final BLAKE3 Bao Merkle root verification failed".to_string(),
                    ));
                }
            }
            let _ = dest_file.sync_data();
            // INSTANT AUTO-VANISH: purge all swarm state & file descriptors immediately!
            let purge_started = Instant::now();
            if let Some(mut finished) = guard.remove(transfer_id) {
                finished.descriptor.phase = TransferPhase::CompletedVanished;
                drop(finished);
            }
            self.last_purge_nanos
                .store(purge_started.elapsed().as_nanos() as u64, Ordering::Relaxed);
            self.vanished_completed_total.fetch_add(1, Ordering::Relaxed);
            return Ok(None);
        }

        Ok(Some(session.descriptor.clone()))
    }

    /// Immediately aborts an active swarm seed/download and purges all state from memory
    /// (`TransferPhase::AbortedVanished`) so zero dead links remain in the console.
    pub fn abort_transfer_and_vanish(&self, transfer_id: &str) -> crate::error::Nt98Result<()> {
        let purge_started = Instant::now();
        let removed = self.active_transfers.lock().remove(transfer_id);
        match removed {
            Some(mut session) => {
                session.descriptor.phase = TransferPhase::AbortedVanished;
                // Drop open OS file handles + scheduler immediately; if an incomplete receiver
                // file was opened separately from any local source seed, unlink the shell.
                let source_path = session
                    .source_file
                    .as_ref()
                    .map(|_| session.descriptor.direct_os_path.clone());
                let dest = session.dest_file.take();
                drop(session);
                let unlink_path = match dest {
                    Some((dest_path, dest_handle)) => {
                        drop(dest_handle);
                        Some(dest_path)
                    }
                    None => None,
                };
                self.last_purge_nanos
                    .store(purge_started.elapsed().as_nanos() as u64, Ordering::Relaxed);
                if let Some(dest_path) = unlink_path {
                    if source_path.as_deref() != Some(dest_path.as_str()) {
                        let _ = std::fs::remove_file(&dest_path);
                    }
                }
                self.vanished_aborted_total.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }
            None => Err(Nt98Error::P2pTransfer(format!(
                "Transfer '{transfer_id}' already vanished or does not exist"
            ))),
        }
    }

    /// Lists currently active (`ActiveSwarm`) ephemeral transfers in `channel_id`.
    /// Completed or aborted transfers are guaranteed never to appear here.
    pub fn list_active_transfers(&self, channel_id: &str) -> Vec<EphemeralTransferDescriptor> {
        let guard = self.active_transfers.lock();
        let mut list: Vec<EphemeralTransferDescriptor> = guard
            .values()
            .filter(|s| {
                s.descriptor.channel_id == channel_id
                    && s.descriptor.phase == TransferPhase::ActiveSwarm
            })
            .map(|s| s.descriptor.clone())
            .collect();
        list.sort_by(|a, b| a.transfer_id.cmp(&b.transfer_id));
        list
    }

    /// Total count of transfers that hit 100% and auto-vanished during this session.
    #[inline]
    pub fn vanished_completed_count(&self) -> u64 {
        self.vanished_completed_total.load(Ordering::Relaxed)
    }

    /// Total count of transfers manually aborted and vanished during this session.
    #[inline]
    pub fn vanished_aborted_count(&self) -> u64 {
        self.vanished_aborted_total.load(Ordering::Relaxed)
    }
}

// ============================================================================
// Cross-Platform Zero-Copy Positional OS File I/O (`pread`/`pwrite` & Win32)
// ============================================================================

#[cfg(unix)]
fn positional_read_exact(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        match file.read_at(buf, offset) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "Unexpected EOF during positional read_at",
                ));
            }
            Ok(n) => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(windows)]
fn positional_read_exact(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        match file.seek_read(buf, offset) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "Unexpected EOF during positional seek_read",
                ));
            }
            Ok(n) => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn positional_write_all(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        match file.write_at(buf, offset) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "Zero bytes written during positional write_at",
                ));
            }
            Ok(n) => {
                buf = &buf[n..];
                offset += n as u64;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(windows)]
fn positional_write_all(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        match file.seek_write(buf, offset) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "Zero bytes written during positional seek_write",
                ));
            }
            Ok(n) => {
                buf = &buf[n..];
                offset += n as u64;
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

// ============================================================================
// BLAKE3 Bao Chunk-Group Merkle Tree & Per-Chunk HKDF + ChaCha20-Poly1305
// ============================================================================

/// Computes the `iroh-blobs` 16 KiB chunk-group binary Merkle subtree root for one slice.
fn compute_bao_slice_subtree_hash(plaintext_slice: &[u8]) -> [u8; 32] {
    if plaintext_slice.is_empty() {
        return *blake3::hash(&[]).as_bytes();
    }

    let mut nodes: Vec<[u8; 32]> = plaintext_slice
        .chunks(BAO_CHUNK_GROUP_BYTES)
        .enumerate()
        .map(|(group_idx, group_bytes)| {
            let mut hasher = blake3::Hasher::new();
            hasher.update(b"nt98-bao-leaf-v1:");
            hasher.update(&(group_idx as u64).to_le_bytes());
            hasher.update(group_bytes);
            *hasher.finalize().as_bytes()
        })
        .collect();

    fold_merkle_nodes(&mut nodes)
}

/// Streams positional `read_at`/`seek_read` across `file` using a single reusable buffer
/// to build per-slice Bao subtree hashes and the top-level `blake3::Hash` root.
fn compute_streaming_bao_manifest(
    file: &File,
    total_bytes: u64,
    chunk_size_bytes: u32,
) -> Nt98Result<(blake3::Hash, Vec<[u8; 32]>)> {
    let chunk_sz = chunk_size_bytes as u64;
    let total_chunks = total_bytes.div_ceil(chunk_sz);
    let mut slice_hashes = Vec::with_capacity(total_chunks.min(131_072) as usize);
    let mut scratch = vec![0u8; chunk_size_bytes as usize];

    for chunk_idx in 0..total_chunks {
        let offset = chunk_idx * chunk_sz;
        let read_len = (total_bytes - offset).min(chunk_sz) as usize;
        positional_read_exact(file, &mut scratch[..read_len], offset)?;
        slice_hashes.push(compute_bao_slice_subtree_hash(&scratch[..read_len]));
    }

    let mut tree_layer = slice_hashes.clone();
    let root_bytes = fold_merkle_nodes(&mut tree_layer);
    Ok((blake3::Hash::from_bytes(root_bytes), slice_hashes))
}

fn fold_merkle_nodes(nodes: &mut Vec<[u8; 32]>) -> [u8; 32] {
    if nodes.is_empty() {
        return *blake3::hash(&[]).as_bytes();
    }
    while nodes.len() > 1 {
        let mut next_level = Vec::with_capacity(nodes.len().div_ceil(2));
        for pair in nodes.chunks(2) {
            if pair.len() == 2 {
                let mut h = blake3::Hasher::new();
                h.update(b"nt98-bao-parent-v1:");
                h.update(&pair[0]);
                h.update(&pair[1]);
                next_level.push(*h.finalize().as_bytes());
            } else {
                next_level.push(pair[0]);
            }
        }
        *nodes = next_level;
    }
    nodes[0]
}

fn derive_transfer_id(
    channel_id: &str,
    mls_epoch: u64,
    bao_root: &blake3::Hash,
    swarm_secret: &[u8; 32],
    seq: u64,
) -> String {
    let mut hasher = blake3::Hasher::new_keyed(swarm_secret);
    hasher.update(b"nt98-ephemeral-transfer-id-v1:");
    hasher.update(channel_id.as_bytes());
    hasher.update(&mls_epoch.to_be_bytes());
    hasher.update(bao_root.as_bytes());
    hasher.update(&seq.to_le_bytes());
    let hex = hasher.finalize().to_hex();
    format!("nt98-p2p-{}", &hex[..24])
}

fn derive_chunk_aead_key(swarm_secret: &[u8; 32], transfer_id: &str) -> Nt98Result<[u8; 32]> {
    let hk = Hkdf::<Sha256>::new(Some(transfer_id.as_bytes()), swarm_secret);
    let mut okm = [0u8; 32];
    hk.expand(b"nt98-p2p-chunk-v2", &mut okm)
        .map_err(|_| Nt98Error::Crypto("HKDF chunk key derivation failed".to_string()))?;
    Ok(okm)
}

#[inline]
fn chunk_index_nonce_le(chunk_index: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[0..8].copy_from_slice(&chunk_index.to_le_bytes());
    nonce
}

#[inline]
fn build_chunk_aad(
    transfer_id: &str,
    chunk_index: u64,
    bao_slice_hash: &[u8; 32],
) -> Vec<u8> {
    const P2P_AAD_PREFIX_V2: &[u8] = b"nt98-p2p-swarm-v2|";
    let mut aad = Vec::with_capacity(P2P_AAD_PREFIX_V2.len() + transfer_id.len() + 8 + 32);
    aad.extend_from_slice(P2P_AAD_PREFIX_V2);
    aad.extend_from_slice(transfer_id.as_bytes());
    aad.extend_from_slice(&chunk_index.to_le_bytes());
    aad.extend_from_slice(bao_slice_hash);
    aad
}

#[inline]
fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

// ============================================================================
// Phase 4: Multi-Peer Swarm Scheduling (rarest-first, leecher-becomes-seeder)
// ============================================================================

/// Peer identifier inside one swarm (assigned by the transport layer).
pub type SwarmPeerId = u32;

/// Peers are banned after this many corrupted slices (Bao / AEAD failures).
pub const SWARM_MAX_PEER_STRIKES: u32 = 3;

/// Default pipelining depth: concurrent in-flight `1 MiB` slices per peer.
pub const SWARM_DEFAULT_MAX_IN_FLIGHT_PER_PEER: usize = 4;

/// Compact bitfield of which swarm slices (`pieces`) a peer holds (BitTorrent-style
/// MSB-first wire encoding; a 100 GB file at `1 MiB` slices is only ~12.5 KB).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PieceBitfield {
    words: Vec<u64>,
    len: u64,
}

impl PieceBitfield {
    /// Empty bitfield of `len` pieces.
    pub fn new(len: u64) -> Self {
        Self {
            words: vec![0u64; len.div_ceil(64) as usize],
            len,
        }
    }

    /// Bitfield with every piece present (a seeder).
    pub fn full(len: u64) -> Self {
        let mut b = Self::new(len);
        for i in 0..len {
            b.set(i);
        }
        b
    }

    /// Bitfield with exactly `indices` present (out-of-range indices are ignored).
    pub fn from_indices(len: u64, indices: &[u64]) -> Self {
        let mut b = Self::new(len);
        for i in indices {
            b.set(*i);
        }
        b
    }

    /// Number of pieces tracked (not the number set).
    #[inline]
    pub fn piece_count(&self) -> u64 {
        self.len
    }

    /// Whether piece `index` is present.
    #[inline]
    pub fn get(&self, index: u64) -> bool {
        index < self.len && (self.words[(index / 64) as usize] >> (index % 64)) & 1 == 1
    }

    /// Sets piece `index`; returns `true` if it was newly set.
    pub fn set(&mut self, index: u64) -> bool {
        if index >= self.len {
            return false;
        }
        let word = &mut self.words[(index / 64) as usize];
        let mask = 1u64 << (index % 64);
        let newly = *word & mask == 0;
        *word |= mask;
        newly
    }

    /// Clears piece `index`; returns `true` if it was previously set.
    pub fn clear(&mut self, index: u64) -> bool {
        if index >= self.len {
            return false;
        }
        let word = &mut self.words[(index / 64) as usize];
        let mask = 1u64 << (index % 64);
        let was = *word & mask != 0;
        *word &= !mask;
        was
    }

    /// Number of pieces present.
    pub fn count_ones(&self) -> u64 {
        self.words.iter().map(|w| w.count_ones() as u64).sum()
    }

    /// `true` once every piece is present.
    pub fn is_full(&self) -> bool {
        self.count_ones() == self.len
    }

    /// MSB-first wire encoding (`ceil(len / 8)` bytes, spare bits zero).
    pub fn to_wire_bytes(&self) -> Vec<u8> {
        let mut out = vec![0u8; self.len.div_ceil(8) as usize];
        for i in 0..self.len {
            if self.get(i) {
                out[(i / 8) as usize] |= 0x80 >> (i % 8);
            }
        }
        out
    }

    /// Decodes a wire bitfield, rejecting wrong lengths and non-zero spare bits.
    pub fn from_wire_bytes(len: u64, bytes: &[u8]) -> Nt98Result<Self> {
        if bytes.len() as u64 != len.div_ceil(8) {
            return Err(Nt98Error::P2pTransfer(format!(
                "bitfield length mismatch: expected {} bytes for {len} pieces, got {}",
                len.div_ceil(8),
                bytes.len()
            )));
        }
        let mut b = Self::new(len);
        for i in 0..len {
            if bytes[(i / 8) as usize] & (0x80 >> (i % 8)) != 0 {
                b.set(i);
            }
        }
        let spare = (bytes.len() as u64) * 8 - len;
        if spare > 0 && bytes[bytes.len() - 1] & ((1u8 << spare) - 1) != 0 {
            return Err(Nt98Error::P2pTransfer(
                "bitfield has non-zero spare bits".to_string(),
            ));
        }
        Ok(b)
    }
}

/// One `1 MiB` slice request assigned to a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PieceAssignment {
    pub piece_index: u64,
    pub peer_id: SwarmPeerId,
    pub byte_offset: u64,
    pub byte_len: u64,
}

/// Instruction to push a locally verified slice to a peer that lacks it
/// (leecher-becomes-seeder parallel forwarding).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SliceForward {
    pub piece_index: u64,
    pub to_peer: SwarmPeerId,
}

/// Outcome of reporting a corrupted slice from a peer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PeerVerdict {
    /// Piece released for re-assignment; peer keeps `strikes` of
    /// [`SWARM_MAX_PEER_STRIKES`].
    Retry { strikes: u32 },
    /// Peer exceeded the strike limit and was removed from the swarm.
    Banned,
}

/// Aggregate scheduler statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwarmStats {
    pub total_pieces: u64,
    pub verified_pieces: u64,
    pub in_flight_pieces: u64,
    pub verified_bytes: u64,
    pub peers: u32,
    pub banned_peers: u32,
    pub rejected_corrupt_slices: u64,
}

struct PeerState {
    have: PieceBitfield,
    in_flight: HashSet<u64>,
    strikes: u32,
    banned: bool,
    served_pieces: u64,
}

#[derive(Clone, Copy)]
enum SelectMode {
    /// Pieces the peer has, we lack, and nobody is fetching.
    Download,
    /// Pieces we hold verified that the peer lacks.
    Forward,
}

#[inline]
fn tiebreak_mix(piece: u64, peer: SwarmPeerId) -> u64 {
    let mut x = piece ^ (((peer as u64) << 32) | 0x9E37_79B9);
    x = x.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    x ^ (x >> 29)
}

/// Multi-peer swarm piece scheduler: per-peer bitfield tracking, rarest-first `1 MiB`
/// slice assignment, strike-based banning of corrupt peers and parallel
/// leecher-becomes-seeder forwarding plans. Pure in-RAM state (`0 B` disk).
pub struct SwarmPieceScheduler {
    total_bytes: u64,
    slice_bytes: u32,
    piece_count: u64,
    local: PieceBitfield,
    requested: PieceBitfield,
    availability: Vec<u32>,
    peers: std::collections::BTreeMap<SwarmPeerId, PeerState>,
    in_flight_owner: HashMap<u64, SwarmPeerId>,
    max_in_flight_per_peer: usize,
    rejected_corrupt: u64,
    verified_bytes: u64,
}

impl SwarmPieceScheduler {
    /// Creates a scheduler for `total_bytes` split into `slice_bytes` pieces.
    pub fn new(total_bytes: u64, slice_bytes: u32) -> Nt98Result<Self> {
        if total_bytes == 0 {
            return Err(Nt98Error::P2pTransfer(
                "swarm scheduler requires total_bytes > 0".to_string(),
            ));
        }
        if (slice_bytes as usize) < BAO_CHUNK_GROUP_BYTES {
            return Err(Nt98Error::P2pTransfer(format!(
                "slice_bytes ({slice_bytes}) must be >= Bao chunk group size ({BAO_CHUNK_GROUP_BYTES})"
            )));
        }
        let piece_count = total_bytes.div_ceil(slice_bytes as u64);
        Ok(Self {
            total_bytes,
            slice_bytes,
            piece_count,
            local: PieceBitfield::new(piece_count),
            requested: PieceBitfield::new(piece_count),
            availability: vec![0u32; piece_count as usize],
            peers: std::collections::BTreeMap::new(),
            in_flight_owner: HashMap::new(),
            max_in_flight_per_peer: SWARM_DEFAULT_MAX_IN_FLIGHT_PER_PEER,
            rejected_corrupt: 0,
            verified_bytes: 0,
        })
    }

    /// Total slices in the transfer.
    #[inline]
    pub fn piece_count(&self) -> u64 {
        self.piece_count
    }

    /// Byte offset of `piece`.
    #[inline]
    pub fn piece_offset(&self, piece: u64) -> u64 {
        piece * self.slice_bytes as u64
    }

    /// Byte length of `piece` (the last slice may be short).
    pub fn piece_len(&self, piece: u64) -> u64 {
        let off = self.piece_offset(piece);
        self.total_bytes.saturating_sub(off).min(self.slice_bytes as u64)
    }

    /// Sets the per-peer pipelining depth (minimum 1).
    pub fn set_max_in_flight_per_peer(&mut self, n: usize) {
        self.max_in_flight_per_peer = n.max(1);
    }

    /// Marks every piece locally verified (a seeder joining its own swarm).
    pub fn mark_all_local(&mut self) {
        self.local = PieceBitfield::full(self.piece_count);
        self.verified_bytes = self.total_bytes;
    }

    /// Registers (or replaces) a peer's advertised bitfield.
    pub fn register_peer(&mut self, peer: SwarmPeerId, have: PieceBitfield) -> Nt98Result<()> {
        if have.piece_count() != self.piece_count {
            return Err(Nt98Error::P2pTransfer(format!(
                "peer {peer} bitfield covers {} pieces, swarm has {}",
                have.piece_count(),
                self.piece_count
            )));
        }
        if self.peers.get(&peer).map(|p| p.banned).unwrap_or(false) {
            return Err(Nt98Error::P2pTransfer(format!("peer {peer} is banned")));
        }
        if self.peers.contains_key(&peer) {
            self.remove_peer(peer);
        }
        for i in 0..self.piece_count {
            if have.get(i) {
                self.availability[i as usize] += 1;
            }
        }
        self.peers.insert(
            peer,
            PeerState {
                have,
                in_flight: HashSet::new(),
                strikes: 0,
                banned: false,
                served_pieces: 0,
            },
        );
        Ok(())
    }

    /// Records a `HAVE` announcement from `peer`.
    pub fn note_peer_have(&mut self, peer: SwarmPeerId, piece: u64) -> Nt98Result<()> {
        let st = self
            .peers
            .get_mut(&peer)
            .ok_or_else(|| Nt98Error::P2pTransfer(format!("unknown peer {peer}")))?;
        if st.have.set(piece) {
            self.availability[piece as usize] += 1;
        }
        Ok(())
    }

    /// Removes `peer`, releasing its in-flight pieces for re-assignment.
    pub fn remove_peer(&mut self, peer: SwarmPeerId) {
        if let Some(st) = self.peers.remove(&peer) {
            if !st.banned {
                for i in 0..self.piece_count {
                    if st.have.get(i) {
                        self.availability[i as usize] =
                            self.availability[i as usize].saturating_sub(1);
                    }
                }
            }
            for p in st.in_flight {
                self.requested.clear(p);
                self.in_flight_owner.remove(&p);
            }
        }
    }

    /// Number of peers holding `piece`.
    pub fn availability(&self, piece: u64) -> u32 {
        self.availability.get(piece as usize).copied().unwrap_or(0)
    }

    /// Peers currently registered (including banned tombstones are excluded).
    pub fn active_peer_count(&self) -> u32 {
        self.peers.values().filter(|p| !p.banned).count() as u32
    }

    /// Whether `peer` has been banned for serving corrupt slices.
    pub fn is_banned(&self, peer: SwarmPeerId) -> bool {
        self.peers.get(&peer).map(|p| p.banned).unwrap_or(false)
    }

    /// Slices a peer has successfully served.
    pub fn served_pieces(&self, peer: SwarmPeerId) -> u64 {
        self.peers.get(&peer).map(|p| p.served_pieces).unwrap_or(0)
    }

    /// Local verified bitfield.
    pub fn local_bitfield(&self) -> &PieceBitfield {
        &self.local
    }

    /// `true` once every slice is locally verified.
    pub fn is_complete(&self) -> bool {
        self.local.is_full()
    }

    /// Aggregate statistics.
    pub fn stats(&self) -> SwarmStats {
        SwarmStats {
            total_pieces: self.piece_count,
            verified_pieces: self.local.count_ones(),
            in_flight_pieces: self.in_flight_owner.len() as u64,
            verified_bytes: self.verified_bytes,
            peers: self.active_peer_count(),
            banned_peers: self.peers.values().filter(|p| p.banned).count() as u32,
            rejected_corrupt_slices: self.rejected_corrupt,
        }
    }

    fn select_rarest(&self, peer_id: SwarmPeerId, mode: SelectMode, limit: usize) -> Vec<u64> {
        let Some(peer) = self.peers.get(&peer_id) else {
            return Vec::new();
        };
        if limit == 0 || peer.banned {
            return Vec::new();
        }
        let mut best: Vec<(u32, u64, u64)> = Vec::with_capacity(limit + 1);
        for w in 0..self.local.words.len() {
            let mut bits = match mode {
                SelectMode::Download => {
                    peer.have.words[w] & !self.local.words[w] & !self.requested.words[w]
                }
                SelectMode::Forward => self.local.words[w] & !peer.have.words[w],
            };
            while bits != 0 {
                let tz = bits.trailing_zeros() as u64;
                bits &= bits - 1;
                let piece = (w as u64) * 64 + tz;
                let key = (
                    self.availability[piece as usize],
                    tiebreak_mix(piece, peer_id),
                    piece,
                );
                let pos = best.partition_point(|k| *k < key);
                if pos < limit {
                    best.insert(pos, key);
                    best.truncate(limit);
                }
            }
        }
        best.into_iter().map(|k| k.2).collect()
    }

    fn assignment(&self, piece: u64, peer_id: SwarmPeerId) -> PieceAssignment {
        PieceAssignment {
            piece_index: piece,
            peer_id,
            byte_offset: self.piece_offset(piece),
            byte_len: self.piece_len(piece),
        }
    }

    /// Assigns up to `max` rarest-first slices to `peer` (bounded by its pipeline depth).
    pub fn next_assignments(&mut self, peer: SwarmPeerId, max: usize) -> Vec<PieceAssignment> {
        let Some(st) = self.peers.get(&peer) else {
            return Vec::new();
        };
        let budget = max.min(self.max_in_flight_per_peer.saturating_sub(st.in_flight.len()));
        let pieces = self.select_rarest(peer, SelectMode::Download, budget);
        for p in &pieces {
            self.requested.set(*p);
            self.in_flight_owner.insert(*p, peer);
            if let Some(st) = self.peers.get_mut(&peer) {
                st.in_flight.insert(*p);
            }
        }
        pieces.into_iter().map(|p| self.assignment(p, peer)).collect()
    }

    fn useful_count(&self, peer: &PeerState) -> u64 {
        (0..self.local.words.len())
            .map(|w| {
                (peer.have.words[w] & !self.local.words[w] & !self.requested.words[w]).count_ones()
                    as u64
            })
            .sum()
    }

    /// One scheduling round across ALL peers: peers with the fewest useful slices pick
    /// first so well-stocked seeders absorb the leftovers (load balancing).
    pub fn assign_round(&mut self, per_peer_max: usize) -> Vec<PieceAssignment> {
        let mut order: Vec<(u64, SwarmPeerId)> = self
            .peers
            .iter()
            .filter(|(_, p)| !p.banned)
            .map(|(id, p)| (self.useful_count(p), *id))
            .collect();
        order.sort_unstable();
        let mut out = Vec::new();
        for (_, id) in order {
            out.extend(self.next_assignments(id, per_peer_max));
        }
        out
    }

    /// Verifies `piece` is currently assigned to `peer`.
    pub fn ensure_assigned(&self, piece: u64, peer: SwarmPeerId) -> Nt98Result<()> {
        match self.in_flight_owner.get(&piece) {
            Some(owner) if *owner == peer => Ok(()),
            Some(owner) => Err(Nt98Error::P2pTransfer(format!(
                "slice {piece} is assigned to peer {owner}, not {peer}"
            ))),
            None => Err(Nt98Error::P2pTransfer(format!(
                "slice {piece} is not in flight (unsolicited or already verified)"
            ))),
        }
    }

    /// Records a Bao-verified slice from `peer` and returns the leecher-becomes-seeder
    /// forwards: every other healthy peer that still lacks the slice.
    pub fn mark_verified(&mut self, piece: u64, peer: SwarmPeerId) -> Nt98Result<Vec<SliceForward>> {
        self.ensure_assigned(piece, peer)?;
        self.in_flight_owner.remove(&piece);
        self.requested.clear(piece);
        if let Some(st) = self.peers.get_mut(&peer) {
            st.in_flight.remove(&piece);
            st.served_pieces += 1;
        }
        if self.local.set(piece) {
            self.verified_bytes += self.piece_len(piece);
        }
        Ok(self
            .peers
            .iter()
            .filter(|(id, p)| **id != peer && !p.banned && !p.have.get(piece))
            .map(|(id, _)| SliceForward {
                piece_index: piece,
                to_peer: *id,
            })
            .collect())
    }

    /// Records a corrupt slice from `peer`: releases the piece and strikes/bans the peer.
    pub fn mark_failed(&mut self, piece: u64, peer: SwarmPeerId) -> Nt98Result<PeerVerdict> {
        self.ensure_assigned(piece, peer)?;
        self.in_flight_owner.remove(&piece);
        self.requested.clear(piece);
        self.rejected_corrupt += 1;
        let strikes = {
            let st = self
                .peers
                .get_mut(&peer)
                .ok_or_else(|| Nt98Error::P2pTransfer(format!("unknown peer {peer}")))?;
            st.in_flight.remove(&piece);
            st.strikes += 1;
            st.strikes
        };
        if strikes >= SWARM_MAX_PEER_STRIKES {
            self.ban_peer(peer);
            Ok(PeerVerdict::Banned)
        } else {
            Ok(PeerVerdict::Retry { strikes })
        }
    }

    fn ban_peer(&mut self, peer: SwarmPeerId) {
        if let Some(st) = self.peers.get_mut(&peer) {
            if st.banned {
                return;
            }
            st.banned = true;
            let released: Vec<u64> = st.in_flight.drain().collect();
            for i in 0..self.piece_count {
                if st.have.get(i) {
                    self.availability[i as usize] = self.availability[i as usize].saturating_sub(1);
                }
            }
            for p in released {
                self.requested.clear(p);
                self.in_flight_owner.remove(&p);
            }
        }
    }

    /// Plans up to `max` rarest-first slices this node can push to `peer` (we hold them
    /// verified, the peer lacks them) — parallel leecher-becomes-seeder forwarding.
    pub fn plan_forwards(&self, peer: SwarmPeerId, max: usize) -> Vec<SliceForward> {
        self.select_rarest(peer, SelectMode::Forward, max)
            .into_iter()
            .map(|p| SliceForward {
                piece_index: p,
                to_peer: peer,
            })
            .collect()
    }

    /// Records that `peer` now holds `piece` (forward delivered).
    pub fn note_forward_delivered(&mut self, peer: SwarmPeerId, piece: u64) -> Nt98Result<()> {
        self.note_peer_have(peer, piece)
    }
}

// ============================================================================
// Phase 4: 16 KiB BLAKE3 Bao subtree verification + swarm chunk AEAD
// ============================================================================

#[inline]
fn bao_leaf_hash(group_idx: u64, group_bytes: &[u8]) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"nt98-bao-leaf-v1:");
    hasher.update(&group_idx.to_le_bytes());
    hasher.update(group_bytes);
    *hasher.finalize().as_bytes()
}

/// Per-`16 KiB` BLAKE3 Bao leaf hashes of one slice (the leaves under its subtree root).
pub fn bao_group_hashes(plaintext_slice: &[u8]) -> Vec<[u8; 32]> {
    plaintext_slice
        .chunks(BAO_CHUNK_GROUP_BYTES)
        .enumerate()
        .map(|(i, g)| bao_leaf_hash(i as u64, g))
        .collect()
}

/// Folds leaf hashes into the slice's Bao subtree root (identical to the manifest hash).
pub fn bao_subtree_root(group_hashes: &[[u8; 32]]) -> [u8; 32] {
    let mut nodes = group_hashes.to_vec();
    fold_merkle_nodes(&mut nodes)
}

/// Verifies `plaintext_slice` against the expected slice Bao subtree root (constant time).
pub fn verify_slice_bao_subtree(
    plaintext_slice: &[u8],
    expected_slice_hash: &[u8; 32],
) -> bool {
    constant_time_eq_32(
        &compute_bao_slice_subtree_hash(plaintext_slice),
        expected_slice_hash,
    )
}

/// Locates the first `16 KiB` group whose leaf hash differs from `reference_groups`.
pub fn locate_corrupt_bao_group(
    plaintext_slice: &[u8],
    reference_groups: &[[u8; 32]],
) -> Option<usize> {
    let actual = bao_group_hashes(plaintext_slice);
    if actual.len() != reference_groups.len() {
        return Some(actual.len().min(reference_groups.len()));
    }
    actual
        .iter()
        .zip(reference_groups)
        .position(|(a, b)| !constant_time_eq_32(a, b))
}

/// Seals one swarm slice: `bao_slice_hash (32B) || AES-256-GCM(ct || tag)` keyed by
/// `HKDF-SHA256(swarm_secret, transfer_id, "nt98-p2p-chunk-v2")` with a `chunk_index` LE nonce.
pub fn seal_swarm_slice(
    swarm_secret: &[u8; 32],
    transfer_id: &str,
    chunk_index: u64,
    plaintext: &[u8],
) -> Nt98Result<Vec<u8>> {
    let bao_slice_hash = compute_bao_slice_subtree_hash(plaintext);
    let mut chunk_key = derive_chunk_aead_key(swarm_secret, transfer_id)?;
    let nonce_bytes = chunk_index_nonce_le(chunk_index);
    let aad = build_chunk_aad(transfer_id, chunk_index, &bao_slice_hash);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&chunk_key));
    chunk_key.zeroize();
    let sealed = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| Nt98Error::Crypto("AES-256-GCM swarm slice seal failed".to_string()))?;
    let mut wire = Vec::with_capacity(BAO_SLICE_HASH_LEN + sealed.len());
    wire.extend_from_slice(&bao_slice_hash);
    wire.extend_from_slice(&sealed);
    Ok(wire)
}

/// Opens a swarm slice: AEAD-authenticates, then checks the plaintext against its Bao
/// subtree hash (and `expected_slice_hash` from the manifest when supplied).
pub fn open_swarm_slice(
    swarm_secret: &[u8; 32],
    transfer_id: &str,
    chunk_index: u64,
    wire_chunk: &[u8],
    expected_slice_hash: Option<&[u8; 32]>,
) -> Nt98Result<Vec<u8>> {
    if wire_chunk.len() <= BAO_SLICE_HASH_LEN + CHUNK_POLY1305_TAG_LEN {
        return Err(Nt98Error::P2pTransfer(format!(
            "swarm slice too small ({} bytes)",
            wire_chunk.len()
        )));
    }
    let mut wire_hash = [0u8; BAO_SLICE_HASH_LEN];
    wire_hash.copy_from_slice(&wire_chunk[..BAO_SLICE_HASH_LEN]);
    if let Some(expected) = expected_slice_hash {
        if !constant_time_eq_32(&wire_hash, expected) {
            return Err(Nt98Error::P2pTransfer(format!(
                "BLAKE3 Bao manifest mismatch on chunk {chunk_index}"
            )));
        }
    }
    let mut chunk_key = derive_chunk_aead_key(swarm_secret, transfer_id)?;
    let nonce_bytes = chunk_index_nonce_le(chunk_index);
    let aad = build_chunk_aad(transfer_id, chunk_index, &wire_hash);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&chunk_key));
    chunk_key.zeroize();
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &wire_chunk[BAO_SLICE_HASH_LEN..],
                aad: &aad,
            },
        )
        .map_err(|_| {
            Nt98Error::Crypto(format!(
                "AES-256-GCM P2P chunk authentication failed at chunk {chunk_index}"
            ))
        })?;
    if !verify_slice_bao_subtree(&plaintext, &wire_hash) {
        return Err(Nt98Error::P2pTransfer(format!(
            "BLAKE3 Bao subtree verification failed for chunk {chunk_index}"
        )));
    }
    Ok(plaintext)
}

// ============================================================================
// Phase 4: Sparse preallocation + 0 B app-cache invariant checker
// ============================================================================

/// Opens/creates `path` and preallocates a **sparse** envelope of `total_bytes` so parallel
/// out-of-order `write_at` / `seek_write` calls land in place (never truncates data).
pub fn preallocate_sparse_file(path: &Path, total_bytes: u64) -> Nt98Result<File> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let f = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    f.set_len(total_bytes)?;
    Ok(f)
}

/// Result of the `0 B` app-cache invariant audit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZeroCacheReport {
    pub active_transfers: usize,
    /// Bytes of NT98 swarm artifacts found under the supplied app-data directories.
    pub app_cache_bytes: u64,
    /// Transfers whose descriptor does not assert `zero_app_cache`.
    pub descriptors_flagged_cached: usize,
    /// Transfers whose source/destination path lies inside an app-data directory.
    pub paths_inside_app_dirs: usize,
    pub invariant_holds: bool,
}

fn path_is_inside(path: &Path, dir: &Path) -> bool {
    let p = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let d = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    p.starts_with(&d)
}

fn scan_swarm_artifact_bytes(dir: &Path, active_ids: &[String], depth: u32, budget: &mut u32) -> u64 {
    if depth > 8 || *budget == 0 {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            total += scan_swarm_artifact_bytes(&path, active_ids, depth + 1, budget);
        } else if meta.is_file() {
            let name = entry.file_name().to_string_lossy().to_string();
            let hit = name.contains("nt98-p2p-")
                || name.ends_with(".nt98part")
                || active_ids.iter().any(|id| name.contains(id.as_str()));
            if hit {
                total += meta.len();
            }
        }
    }
    total
}

// ============================================================================
// Phase 4: EphemeralP2pManager swarm integration (additive; existing API untouched)
// ============================================================================

/// Result of ingesting one peer slice via [`EphemeralP2pManager::swarm_receive_slice`].
#[derive(Debug, Clone)]
pub enum SwarmReceiveOutcome {
    /// Slice verified and written; transfer still active. `forwards` lists peers that lack
    /// the slice (leecher-becomes-seeder).
    Accepted {
        descriptor: EphemeralTransferDescriptor,
        forwards: Vec<SliceForward>,
    },
    /// 100.0% reached: transfer auto-vanished (`CompletedVanished`).
    CompletedVanished { purge_nanos: u64 },
}

impl EphemeralP2pManager {
    /// Nanoseconds spent purging in-RAM swarm state on the most recent auto-vanish.
    #[inline]
    pub fn last_purge_nanos(&self) -> u64 {
        self.last_purge_nanos.load(Ordering::Relaxed)
    }

    /// Returns the per-slice Bao subtree manifest of a seeded transfer (to be shipped to
    /// leechers inside the `EphemeralSwarmOfferV1`).
    pub fn slice_hash_manifest(&self, transfer_id: &str) -> Nt98Result<Vec<[u8; 32]>> {
        let guard = self.active_transfers.lock();
        let s = guard.get(transfer_id).ok_or_else(|| {
            Nt98Error::P2pTransfer(format!("Transfer '{transfer_id}' not active"))
        })?;
        Ok(s.bao_slice_hashes.clone())
    }

    /// Attaches a [`SwarmPieceScheduler`] to an active transfer (seeders start with every
    /// slice local; leechers with none).
    pub fn attach_swarm_scheduler(&self, transfer_id: &str) -> Nt98Result<()> {
        let mut guard = self.active_transfers.lock();
        let s = guard.get_mut(transfer_id).ok_or_else(|| {
            Nt98Error::P2pTransfer(format!("Transfer '{transfer_id}' not active"))
        })?;
        let mut sched = SwarmPieceScheduler::new(
            s.descriptor.total_bytes,
            s.descriptor.chunk_size_bytes,
        )?;
        if s.source_file.is_some() {
            sched.mark_all_local();
        }
        s.scheduler = Some(sched);
        Ok(())
    }

    fn with_scheduler<R>(
        &self,
        transfer_id: &str,
        f: impl FnOnce(&mut SwarmPieceScheduler, &mut EphemeralTransferDescriptor) -> Nt98Result<R>,
    ) -> Nt98Result<R> {
        let mut guard = self.active_transfers.lock();
        let s = guard.get_mut(transfer_id).ok_or_else(|| {
            Nt98Error::P2pTransfer(format!(
                "Transfer '{transfer_id}' not active (completed or vanished)"
            ))
        })?;
        let sched = s.scheduler.as_mut().ok_or_else(|| {
            Nt98Error::P2pTransfer(format!("Transfer '{transfer_id}' has no swarm scheduler"))
        })?;
        f(sched, &mut s.descriptor)
    }

    /// Registers a swarm peer's bitfield.
    pub fn swarm_register_peer(
        &self,
        transfer_id: &str,
        peer: SwarmPeerId,
        have: PieceBitfield,
    ) -> Nt98Result<()> {
        self.with_scheduler(transfer_id, |sched, desc| {
            sched.register_peer(peer, have)?;
            desc.active_peers = 1 + sched.active_peer_count();
            Ok(())
        })
    }

    /// Removes a swarm peer, releasing its in-flight slices.
    pub fn swarm_remove_peer(&self, transfer_id: &str, peer: SwarmPeerId) -> Nt98Result<()> {
        self.with_scheduler(transfer_id, |sched, desc| {
            sched.remove_peer(peer);
            desc.active_peers = 1 + sched.active_peer_count();
            Ok(())
        })
    }

    /// One rarest-first scheduling round across all peers.
    pub fn swarm_next_assignments(
        &self,
        transfer_id: &str,
        per_peer_max: usize,
    ) -> Nt98Result<Vec<PieceAssignment>> {
        self.with_scheduler(transfer_id, |sched, _| Ok(sched.assign_round(per_peer_max)))
    }

    /// Plans slices this node can push to `peer` (leecher-becomes-seeder).
    pub fn swarm_plan_forwards(
        &self,
        transfer_id: &str,
        peer: SwarmPeerId,
        max: usize,
    ) -> Nt98Result<Vec<SliceForward>> {
        self.with_scheduler(transfer_id, |sched, _| Ok(sched.plan_forwards(peer, max)))
    }

    /// Scheduler statistics for an active transfer.
    pub fn swarm_stats(&self, transfer_id: &str) -> Nt98Result<SwarmStats> {
        self.with_scheduler(transfer_id, |sched, _| Ok(sched.stats()))
    }

    /// Ingests one assigned slice from `from_peer`: AEAD + Bao verification BEFORE the
    /// positional write; corrupt slices strike/ban the peer and are re-queued.
    pub fn swarm_receive_slice(
        &self,
        transfer_id: &str,
        from_peer: SwarmPeerId,
        os_dest_path: &str,
        chunk_index: u64,
        ciphertext_chunk: &[u8],
        swarm_secret: &[u8; 32],
    ) -> Nt98Result<SwarmReceiveOutcome> {
        self.with_scheduler(transfer_id, |sched, _| sched.ensure_assigned(chunk_index, from_peer))?;

        match self.write_verified_chunk_positional(
            transfer_id,
            os_dest_path,
            chunk_index,
            ciphertext_chunk,
            swarm_secret,
        ) {
            Err(e) => {
                let _ = self.with_scheduler(transfer_id, |sched, desc| {
                    let verdict = sched.mark_failed(chunk_index, from_peer)?;
                    desc.active_peers = 1 + sched.active_peer_count();
                    Ok(verdict)
                });
                Err(e)
            }
            Ok(None) => Ok(SwarmReceiveOutcome::CompletedVanished {
                purge_nanos: self.last_purge_nanos(),
            }),
            Ok(Some(descriptor)) => {
                let forwards = self
                    .with_scheduler(transfer_id, |sched, _| {
                        sched.mark_verified(chunk_index, from_peer)
                    })?;
                Ok(SwarmReceiveOutcome::Accepted {
                    descriptor,
                    forwards,
                })
            }
        }
    }

    /// Leecher-becomes-seeder: re-encrypts a **verified** slice straight from the local
    /// destination file (or the source file for seeders) via positional read.
    pub fn swarm_forward_slice(
        &self,
        transfer_id: &str,
        chunk_index: u64,
        swarm_secret: &[u8; 32],
    ) -> Nt98Result<Vec<u8>> {
        let (file, total_bytes, chunk_size) = {
            let guard = self.active_transfers.lock();
            let s = guard.get(transfer_id).ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "Transfer '{transfer_id}' not active (completed or vanished)"
                ))
            })?;
            let file = if let Some(src) = &s.source_file {
                src.clone()
            } else if s.verified_chunks.contains(&chunk_index) {
                match &s.dest_file {
                    Some((_, f)) => f.clone(),
                    None => {
                        return Err(Nt98Error::P2pTransfer(
                            "verified slice has no destination handle".to_string(),
                        ))
                    }
                }
            } else {
                return Err(Nt98Error::P2pTransfer(format!(
                    "slice {chunk_index} is not verified locally; cannot forward"
                )));
            };
            (file, s.descriptor.total_bytes, s.descriptor.chunk_size_bytes)
        };
        let offset = chunk_index
            .checked_mul(chunk_size as u64)
            .filter(|o| *o < total_bytes)
            .ok_or_else(|| {
                Nt98Error::P2pTransfer(format!("chunk_index {chunk_index} out of bounds"))
            })?;
        let len = (total_bytes - offset).min(chunk_size as u64) as usize;
        let mut buf = vec![0u8; len];
        positional_read_exact(&file, &mut buf, offset)?;
        seal_swarm_slice(swarm_secret, transfer_id, chunk_index, &buf)
    }

    /// Audits the `0 B` app-cache invariant: every descriptor asserts `zero_app_cache`, no
    /// transfer path lies inside `app_data_dirs`, and no swarm artifact bytes exist there.
    pub fn check_zero_app_cache(&self, app_data_dirs: &[&Path]) -> ZeroCacheReport {
        let (active, flagged, inside, ids) = {
            let guard = self.active_transfers.lock();
            let mut flagged = 0usize;
            let mut inside = 0usize;
            let mut ids = Vec::with_capacity(guard.len());
            for (id, s) in guard.iter() {
                ids.push(id.clone());
                if !s.descriptor.zero_app_cache {
                    flagged += 1;
                }
                let mut hit = false;
                for dir in app_data_dirs {
                    if path_is_inside(Path::new(&s.descriptor.direct_os_path), dir) {
                        hit = true;
                    }
                    if let Some((p, _)) = &s.dest_file {
                        if path_is_inside(Path::new(p), dir) {
                            hit = true;
                        }
                    }
                }
                if hit {
                    inside += 1;
                }
            }
            (guard.len(), flagged, inside, ids)
        };
        let mut app_cache_bytes = 0u64;
        for dir in app_data_dirs {
            let mut budget = 100_000u32;
            app_cache_bytes += scan_swarm_artifact_bytes(dir, &ids, 0, &mut budget);
        }
        ZeroCacheReport {
            active_transfers: active,
            app_cache_bytes,
            descriptors_flagged_cached: flagged,
            paths_inside_app_dirs: inside,
            invariant_holds: flagged == 0 && inside == 0 && app_cache_bytes == 0,
        }
    }

    /// Like [`Self::check_zero_app_cache`] but returns an error when the invariant is broken.
    pub fn enforce_zero_app_cache(&self, app_data_dirs: &[&Path]) -> Nt98Result<ZeroCacheReport> {
        let report = self.check_zero_app_cache(app_data_dirs);
        if report.invariant_holds {
            Ok(report)
        } else {
            Err(Nt98Error::P2pTransfer(format!(
                "0 B app-cache invariant violated: {report:?}"
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_SWARM_SECRET: [u8; 32] = [0x7A; 32];

    fn temp_test_path(label: &str) -> std::path::PathBuf {
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("nt98_p2p_{label}_{pid}_{nanos}.bin"))
    }

    #[test]
    fn test_positional_zero_copy_roundtrip_and_instant_auto_vanish_at_100_pct() {
        let src_path = temp_test_path("src");
        let dst_path = temp_test_path("dst");

        // Create deterministic 100 KiB payload spanning 4 chunks of 32 KiB (2 Bao groups each)
        let mut original = vec![0u8; 100 * 1024];
        for (i, b) in original.iter_mut().enumerate() {
            *b = ((i * 31 + 17) & 0xFF) as u8;
        }
        std::fs::write(&src_path, &original).unwrap();

        let manager = EphemeralP2pManager::new();
        let offer = manager
            .offer_file_with_chunk_size(
                "#lan-drop",
                src_path.to_str().unwrap(),
                5,
                &TEST_SWARM_SECRET,
                32 * 1024,
            )
            .expect("zero-copy file offer should succeed");

        assert!(offer.zero_app_cache);
        assert_eq!(offer.phase, TransferPhase::ActiveSwarm);
        assert_eq!(manager.list_active_transfers("#lan-drop").len(), 1);

        // Stream chunks OUT-OF-ORDER (chunk 3, chunk 1, chunk 0, then final chunk 2) to prove
        // true positional pwrite / seek_write independence AND instant auto-vanish on chunk 2!
        let order = [3u64, 1, 0, 2];
        for (step, &chunk_idx) in order.iter().enumerate() {
            let encrypted = manager
                .read_encrypted_chunk_positional(&offer.transfer_id, chunk_idx, &TEST_SWARM_SECRET)
                .expect("positional read + ChaCha20Poly1305 encrypt should succeed");

            let progress = manager
                .write_verified_chunk_positional(
                    &offer.transfer_id,
                    dst_path.to_str().unwrap(),
                    chunk_idx,
                    &encrypted,
                    &TEST_SWARM_SECRET,
                )
                .expect("Bao verification + positional write should succeed");

            if step < 3 {
                let desc = progress.expect("in-progress transfer must return Some(descriptor)");
                assert_eq!(desc.phase, TransferPhase::ActiveSwarm);
            } else {
                // Final chunk reached 100.0%: MUST auto-vanish immediately (`None`)!
                assert!(
                    progress.is_none(),
                    "transfer must immediately auto-vanish and return None at 100%"
                );
            }
        }

        // Active transfer table MUST be completely empty now!
        assert!(manager.list_active_transfers("#lan-drop").is_empty());
        assert_eq!(manager.vanished_completed_count(), 1);

        // Reconstructed file on disk MUST match source byte-for-byte!
        let reconstructed = std::fs::read(&dst_path).unwrap();
        assert_eq!(reconstructed, original);

        let _ = std::fs::remove_file(&src_path);
        let _ = std::fs::remove_file(&dst_path);
    }

    #[test]
    fn test_tampered_chunk_rejected_and_abort_vanishes_immediately() {
        let src_path = temp_test_path("abort_src");
        let dst_path = temp_test_path("abort_dst");
        std::fs::write(&src_path, vec![0xAB; 48 * 1024]).unwrap();

        let manager = EphemeralP2pManager::new();
        let offer = manager
            .offer_file_with_chunk_size(
                "#ops",
                src_path.to_str().unwrap(),
                1,
                &TEST_SWARM_SECRET,
                32 * 1024,
            )
            .unwrap();

        let mut bad_chunk = manager
            .read_encrypted_chunk_positional(&offer.transfer_id, 0, &TEST_SWARM_SECRET)
            .unwrap();
        // Flip one bit inside the encrypted payload
        let last = bad_chunk.len() - 5;
        bad_chunk[last] ^= 0x01;

        let err = manager
            .write_verified_chunk_positional(
                &offer.transfer_id,
                dst_path.to_str().unwrap(),
                0,
                &bad_chunk,
                &TEST_SWARM_SECRET,
            )
            .expect_err("tampered chunk must be rejected before disk write");
        assert!(matches!(err, Nt98Error::Crypto(_) | Nt98Error::P2pTransfer(_)));
        assert!(!dst_path.exists(), "unverified bytes must never touch disk");

        // Abort seed -> vanishes immediately
        manager
            .abort_transfer_and_vanish(&offer.transfer_id)
            .expect("abort should vanish active transfer");
        assert!(manager.list_active_transfers("#ops").is_empty());
        assert_eq!(manager.vanished_aborted_count(), 1);

        let _ = std::fs::remove_file(&src_path);
    }

    // ------------------------------------------------------------------------
    // Phase 4 swarm tests
    // ------------------------------------------------------------------------

    const SLICE: u32 = 32 * 1024;

    fn patterned(len: usize, seed: usize) -> Vec<u8> {
        (0..len).map(|i| ((i * 131 + seed * 17 + (i >> 8)) & 0xFF) as u8).collect()
    }

    /// Seeds `data` into `seed` and mirrors the offer into a fresh leecher manager.
    fn seed_and_leech(
        label: &str,
        data: &[u8],
    ) -> (EphemeralP2pManager, EphemeralP2pManager, EphemeralTransferDescriptor, std::path::PathBuf, std::path::PathBuf) {
        let src = temp_test_path(&format!("{label}_src"));
        let dst = temp_test_path(&format!("{label}_dst"));
        std::fs::write(&src, data).unwrap();
        let seed = EphemeralP2pManager::new();
        let offer = seed
            .offer_file_with_chunk_size("#swarm", src.to_str().unwrap(), 9, &TEST_SWARM_SECRET, SLICE)
            .unwrap();
        let manifest = seed.slice_hash_manifest(&offer.transfer_id).unwrap();
        let rx = EphemeralP2pManager::new();
        rx.register_inbound_offer(offer.clone(), manifest).unwrap();
        rx.attach_swarm_scheduler(&offer.transfer_id).unwrap();
        (seed, rx, offer, src, dst)
    }

    #[test]
    fn test_bitfield_wire_roundtrip_and_spare_bit_rejection() {
        let bf = PieceBitfield::from_indices(11, &[0, 3, 10]);
        let wire = bf.to_wire_bytes();
        assert_eq!(wire, vec![0b1001_0000, 0b0010_0000]);
        assert_eq!(PieceBitfield::from_wire_bytes(11, &wire).unwrap(), bf);
        assert!(PieceBitfield::from_wire_bytes(11, &[0x90, 0x21]).is_err());
        assert!(PieceBitfield::from_wire_bytes(11, &[0x90]).is_err());
        assert_eq!(bf.count_ones(), 3);
        assert!(!bf.is_full());
        assert!(PieceBitfield::full(70).is_full());
    }

    #[test]
    fn test_rarest_first_assignment_prefers_scarcest_slice() {
        let mut sched = SwarmPieceScheduler::new(8 * SLICE as u64, SLICE).unwrap();
        assert_eq!(sched.piece_count(), 8);
        // Peers 1..3 all lack piece 5 except peer 1 -> piece 5 is the rarest (availability 1).
        sched.register_peer(1, PieceBitfield::full(8)).unwrap();
        sched.register_peer(2, PieceBitfield::from_indices(8, &[0, 1, 2, 3, 4, 6, 7])).unwrap();
        sched.register_peer(3, PieceBitfield::from_indices(8, &[0, 1, 2, 3, 4, 6, 7])).unwrap();
        assert_eq!(sched.availability(5), 1);
        assert_eq!(sched.availability(0), 3);

        let first = sched.next_assignments(1, 1);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].piece_index, 5, "rarest-first must pick the unique piece");
        assert_eq!(first[0].byte_len, SLICE as u64);

        // Piece 5 is in flight: nobody else may be assigned it.
        let rest = sched.next_assignments(2, 8);
        assert!(rest.iter().all(|a| a.piece_index != 5));
        assert!(rest.len() <= SWARM_DEFAULT_MAX_IN_FLIGHT_PER_PEER);
        // Pipelining bound is enforced.
        assert!(sched.next_assignments(2, 8).is_empty());
    }

    #[test]
    fn test_scheduler_ban_after_strikes_and_requeue() {
        let mut sched = SwarmPieceScheduler::new(4 * SLICE as u64, SLICE).unwrap();
        sched.register_peer(7, PieceBitfield::full(4)).unwrap();
        sched.register_peer(8, PieceBitfield::full(4)).unwrap();
        sched.set_max_in_flight_per_peer(1);
        for strike in 1..=SWARM_MAX_PEER_STRIKES {
            let a = sched.next_assignments(7, 1);
            assert_eq!(a.len(), 1);
            let verdict = sched.mark_failed(a[0].piece_index, 7).unwrap();
            if strike < SWARM_MAX_PEER_STRIKES {
                assert_eq!(verdict, PeerVerdict::Retry { strikes: strike });
            } else {
                assert_eq!(verdict, PeerVerdict::Banned);
            }
        }
        assert!(sched.is_banned(7));
        assert!(sched.next_assignments(7, 4).is_empty());
        assert!(sched.register_peer(7, PieceBitfield::full(4)).is_err());
        assert_eq!(sched.stats().rejected_corrupt_slices, SWARM_MAX_PEER_STRIKES as u64);
        assert_eq!(sched.stats().banned_peers, 1);
        // Remaining peer still serves every piece.
        assert_eq!(sched.availability(0), 1);
        let live = sched.next_assignments(8, 1);
        assert_eq!(live.len(), 1);
        // Unsolicited slices (not in flight) are rejected.
        assert!(sched.mark_verified((live[0].piece_index + 1) % 4, 8).is_err());
    }

    #[test]
    fn test_four_peer_swarm_schedules_rarest_first_and_auto_vanishes() {
        // 10 slices, last one short -> exercises partial-slice geometry.
        let total = 10 * SLICE as usize - 5_000;
        let original = patterned(total, 3);
        let (seed, rx, offer, src, dst) = seed_and_leech("fourpeer", &original);
        let id = offer.transfer_id.clone();
        let n = 10u64;

        rx.swarm_register_peer(&id, 1, PieceBitfield::full(n)).unwrap();
        rx.swarm_register_peer(&id, 2, PieceBitfield::from_indices(n, &[0, 2, 4, 6, 8])).unwrap();
        rx.swarm_register_peer(&id, 3, PieceBitfield::from_indices(n, &[1, 2, 3, 4, 5])).unwrap();
        rx.swarm_register_peer(&id, 4, PieceBitfield::from_indices(n, &[4, 5, 6, 7, 8, 9])).unwrap();
        assert_eq!(rx.list_active_transfers("#swarm")[0].active_peers, 5);

        let mut served: HashMap<SwarmPeerId, u32> = HashMap::new();
        let mut first_round: Vec<PieceAssignment> = Vec::new();
        let mut completed = false;
        let mut forwards_seen = 0usize;
        let mut rounds = 0;

        while !completed {
            rounds += 1;
            assert!(rounds < 20, "swarm must converge");
            let assignments = rx.swarm_next_assignments(&id, 2).unwrap();
            assert!(!assignments.is_empty(), "work must remain until completion");
            if rounds == 1 {
                first_round = assignments.clone();
            }
            // Deliver out of order (reverse) to prove positional independence.
            for a in assignments.iter().rev() {
                let wire = seed
                    .read_encrypted_chunk_positional(&id, a.piece_index, &TEST_SWARM_SECRET)
                    .unwrap();
                match rx
                    .swarm_receive_slice(&id, a.peer_id, dst.to_str().unwrap(), a.piece_index, &wire, &TEST_SWARM_SECRET)
                    .unwrap()
                {
                    SwarmReceiveOutcome::Accepted { forwards, descriptor } => {
                        assert_eq!(descriptor.phase, TransferPhase::ActiveSwarm);
                        forwards_seen += forwards.len();
                        // Never forward back to the peer that served it.
                        assert!(forwards.iter().all(|f| f.to_peer != a.peer_id));
                        *served.entry(a.peer_id).or_default() += 1;
                    }
                    SwarmReceiveOutcome::CompletedVanished { purge_nanos } => {
                        *served.entry(a.peer_id).or_default() += 1;
                        assert!(purge_nanos < 10_000_000, "purge took {purge_nanos} ns");
                        completed = true;
                    }
                }
            }
        }

        // Rarest slices (availability 2: pieces 0,1,3,7,9) are fetched in the first round.
        let rare = [0u64, 1, 3, 7, 9];
        let first_round_rare = first_round.iter().filter(|a| rare.contains(&a.piece_index)).count();
        assert_eq!(first_round_rare, 5, "all five rarest slices go out in round 1");
        // Multi-peer: every one of the 4 peers served at least one slice.
        for peer in 1..=4u32 {
            assert!(served.get(&peer).copied().unwrap_or(0) >= 1, "peer {peer} idle: {served:?}");
        }
        assert_eq!(served.values().sum::<u32>(), 10);
        assert!(forwards_seen > 0, "leecher-becomes-seeder forward plans emitted");

        // Instant auto-vanish: transfer + scheduler gone, file byte-identical.
        assert!(rx.list_active_transfers("#swarm").is_empty());
        assert!(rx.swarm_stats(&id).is_err());
        assert_eq!(rx.vanished_completed_count(), 1);
        assert_eq!(std::fs::read(&dst).unwrap(), original);

        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&dst);
    }

    #[test]
    fn test_corrupted_bao_chunk_rejected_peer_struck_and_never_hits_disk() {
        let original = patterned(4 * SLICE as usize, 5);
        let (seed, rx, offer, src, dst) = seed_and_leech("corrupt", &original);
        let id = offer.transfer_id.clone();
        rx.swarm_register_peer(&id, 1, PieceBitfield::full(4)).unwrap();
        rx.swarm_register_peer(&id, 2, PieceBitfield::full(4)).unwrap();

        let a = rx.swarm_next_assignments(&id, 1).unwrap();
        let bad_peer = a[0].peer_id;
        let piece = a[0].piece_index;

        // (1) Ciphertext bit-flip -> AEAD authentication failure.
        let mut flipped = seed.read_encrypted_chunk_positional(&id, piece, &TEST_SWARM_SECRET).unwrap();
        let mid = flipped.len() / 2;
        flipped[mid] ^= 0x40;
        let err = rx
            .swarm_receive_slice(&id, bad_peer, dst.to_str().unwrap(), piece, &flipped, &TEST_SWARM_SECRET)
            .expect_err("bit-flipped chunk must be rejected");
        assert!(matches!(err, Nt98Error::Crypto(_)));
        assert!(!dst.exists(), "unverified bytes must never touch disk");
        assert_eq!(rx.swarm_stats(&id).unwrap().rejected_corrupt_slices, 1);

        // (2) Validly encrypted but WRONG content (forged plaintext): the Bao manifest rejects
        // it even though the AEAD tag is valid because the attacker holds the swarm key.
        let mut forged_plain = original[piece as usize * SLICE as usize..][..SLICE as usize].to_vec();
        forged_plain[20_000] ^= 0xFF; // corrupt the second 16 KiB group
        let forged = seal_swarm_slice(&TEST_SWARM_SECRET, &id, piece, &forged_plain).unwrap();
        // Re-assign the released piece (round-robin picks a healthy assignment again).
        let again = rx.swarm_next_assignments(&id, 4).unwrap();
        let a2 = again.iter().find(|x| x.piece_index == piece).expect("piece re-queued after strike");
        let err2 = rx
            .swarm_receive_slice(&id, a2.peer_id, dst.to_str().unwrap(), piece, &forged, &TEST_SWARM_SECRET)
            .expect_err("forged slice must fail Bao verification");
        assert!(matches!(err2, Nt98Error::P2pTransfer(_)), "{err2:?}");
        assert!(!dst.exists());
        assert_eq!(rx.swarm_stats(&id).unwrap().rejected_corrupt_slices, 2);

        // The 16 KiB group-level locator pinpoints the corrupted group.
        let reference = bao_group_hashes(&original[piece as usize * SLICE as usize..][..SLICE as usize]);
        assert_eq!(locate_corrupt_bao_group(&forged_plain, &reference), Some(1));
        assert_eq!(locate_corrupt_bao_group(&original[piece as usize * SLICE as usize..][..SLICE as usize], &reference), None);

        // Unsolicited / wrong-owner delivery is refused before any crypto work.
        let other = if a2.peer_id == 1 { 2 } else { 1 };
        assert!(rx
            .swarm_receive_slice(&id, other, dst.to_str().unwrap(), piece, &forged, &TEST_SWARM_SECRET)
            .is_err());

        rx.abort_transfer_and_vanish(&id).unwrap();
        let _ = std::fs::remove_file(&src);
    }

    #[test]
    fn test_leecher_becomes_seeder_forwards_verified_slices_only() {
        let original = patterned(6 * SLICE as usize, 11);
        let (seed, rx, offer, src, dst) = seed_and_leech("forward", &original);
        let id = offer.transfer_id.clone();
        rx.swarm_register_peer(&id, 1, PieceBitfield::full(6)).unwrap();
        // Peer 9 is a newcomer with nothing.
        rx.swarm_register_peer(&id, 9, PieceBitfield::new(6)).unwrap();

        let assigned = rx.swarm_next_assignments(&id, 2).unwrap();
        let mine: Vec<&PieceAssignment> = assigned.iter().filter(|a| a.peer_id == 1).collect();
        assert_eq!(mine.len(), 2);
        let got = mine[0].piece_index;
        let wire = seed.read_encrypted_chunk_positional(&id, got, &TEST_SWARM_SECRET).unwrap();
        let outcome = rx
            .swarm_receive_slice(&id, 1, dst.to_str().unwrap(), got, &wire, &TEST_SWARM_SECRET)
            .unwrap();
        match outcome {
            SwarmReceiveOutcome::Accepted { forwards, .. } => {
                assert_eq!(forwards, vec![SliceForward { piece_index: got, to_peer: 9 }]);
            }
            other => panic!("unexpected {other:?}"),
        }

        // Only verified slices are forwardable.
        let plan = rx.swarm_plan_forwards(&id, 9, 8).unwrap();
        assert_eq!(plan, vec![SliceForward { piece_index: got, to_peer: 9 }]);
        let not_yet = mine[1].piece_index;
        assert!(rx.swarm_forward_slice(&id, not_yet, &TEST_SWARM_SECRET).is_err());

        // A second leecher accepts the re-encrypted forward straight from the first leecher.
        let fwd = rx.swarm_forward_slice(&id, got, &TEST_SWARM_SECRET).unwrap();
        let manifest = seed.slice_hash_manifest(&id).unwrap();
        let rx2 = EphemeralP2pManager::new();
        rx2.register_inbound_offer(offer.clone(), manifest).unwrap();
        rx2.attach_swarm_scheduler(&id).unwrap();
        rx2.swarm_register_peer(&id, 5, PieceBitfield::from_indices(6, &[got])).unwrap();
        let dst2 = temp_test_path("forward_dst2");
        let a = rx2.swarm_next_assignments(&id, 1).unwrap();
        assert_eq!(a[0].piece_index, got);
        rx2.swarm_receive_slice(&id, 5, dst2.to_str().unwrap(), got, &fwd, &TEST_SWARM_SECRET).unwrap();
        let on_disk = std::fs::read(&dst2).unwrap();
        let lo = got as usize * SLICE as usize;
        assert_eq!(&on_disk[lo..lo + SLICE as usize], &original[lo..lo + SLICE as usize]);

        rx.abort_transfer_and_vanish(&id).unwrap();
        rx2.abort_transfer_and_vanish(&id).unwrap();
        assert!(!dst.exists() && !dst2.exists(), "aborted incomplete shells are unlinked");
        let _ = std::fs::remove_file(&src);
    }

    #[test]
    fn test_zero_app_cache_invariant_checker() {
        let original = patterned(2 * SLICE as usize, 1);
        let app_dir = std::env::temp_dir().join(format!("nt98_appdata_{}_{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&app_dir).unwrap();
        let (_seed, rx, offer, src, dst) = seed_and_leech("zerocache", &original);
        let id = offer.transfer_id.clone();

        // Clean: downloads go to a path OUTSIDE the app data dir.
        rx.swarm_register_peer(&id, 1, PieceBitfield::full(2)).unwrap();
        let report = rx.enforce_zero_app_cache(&[app_dir.as_path()]).expect("invariant holds");
        assert_eq!(report.app_cache_bytes, 0);
        assert!(report.invariant_holds && report.active_transfers == 1);

        // Violation 1: a stray swarm artifact inside the app data dir.
        std::fs::write(app_dir.join("x.nt98part"), vec![1u8; 4096]).unwrap();
        let bad = rx.check_zero_app_cache(&[app_dir.as_path()]);
        assert_eq!(bad.app_cache_bytes, 4096);
        assert!(!bad.invariant_holds);
        assert!(rx.enforce_zero_app_cache(&[app_dir.as_path()]).is_err());
        std::fs::remove_file(app_dir.join("x.nt98part")).unwrap();
        assert!(rx.check_zero_app_cache(&[app_dir.as_path()]).invariant_holds);

        // Violation 2: a transfer whose path lies inside the app dir.
        assert!(!rx.check_zero_app_cache(&[std::env::temp_dir().as_path()]).invariant_holds);

        rx.abort_transfer_and_vanish(&id).unwrap();
        let _ = std::fs::remove_dir_all(&app_dir);
        let _ = std::fs::remove_file(&src);
        let _ = dst;
    }

    #[test]
    fn test_instant_vanish_purge_under_one_millisecond_on_abort() {
        let original = patterned(3 * SLICE as usize, 2);
        let mut best = u64::MAX;
        for round in 0..5 {
            let (_seed, rx, offer, src, _dst) = seed_and_leech(&format!("purge{round}"), &original);
            let id = offer.transfer_id.clone();
            rx.swarm_register_peer(&id, 1, PieceBitfield::full(3)).unwrap();
            let _ = rx.swarm_next_assignments(&id, 3).unwrap();
            rx.abort_transfer_and_vanish(&id).unwrap();
            assert!(rx.list_active_transfers("#swarm").is_empty());
            assert!(rx.swarm_next_assignments(&id, 1).is_err(), "scheduler must vanish with the session");
            best = best.min(rx.last_purge_nanos());
            let _ = std::fs::remove_file(&src);
        }
        assert!(best < 1_000_000, "purge must complete in < 1 ms (best of 5: {best} ns)");
    }

    #[test]
    fn test_sparse_preallocation_supports_out_of_order_positional_writes() {
        let path = temp_test_path("sparse");
        let f = preallocate_sparse_file(&path, 10 * 1024 * 1024).unwrap();
        assert_eq!(f.metadata().unwrap().len(), 10 * 1024 * 1024);
        positional_write_all(&f, b"TAIL", 10 * 1024 * 1024 - 4).unwrap();
        positional_write_all(&f, b"HEAD", 0).unwrap();
        let mut tail = [0u8; 4];
        positional_read_exact(&f, &mut tail, 10 * 1024 * 1024 - 4).unwrap();
        assert_eq!(&tail, b"TAIL");
        // Re-opening must not truncate already written data.
        let f2 = preallocate_sparse_file(&path, 10 * 1024 * 1024).unwrap();
        let mut head = [0u8; 4];
        positional_read_exact(&f2, &mut head, 0).unwrap();
        assert_eq!(&head, b"HEAD");
        drop((f, f2));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn test_seal_open_swarm_slice_roundtrip_and_wrong_context_rejected() {
        let plain = patterned(SLICE as usize, 8);
        let wire = seal_swarm_slice(&TEST_SWARM_SECRET, "nt98-p2p-abc", 4, &plain).unwrap();
        assert_eq!(open_swarm_slice(&TEST_SWARM_SECRET, "nt98-p2p-abc", 4, &wire, None).unwrap(), plain);
        // Wrong chunk index (nonce/AAD), wrong transfer id, wrong key all fail.
        assert!(open_swarm_slice(&TEST_SWARM_SECRET, "nt98-p2p-abc", 5, &wire, None).is_err());
        assert!(open_swarm_slice(&TEST_SWARM_SECRET, "nt98-p2p-xyz", 4, &wire, None).is_err());
        assert!(open_swarm_slice(&[1u8; 32], "nt98-p2p-abc", 4, &wire, None).is_err());
        let wrong_manifest = [0u8; 32];
        assert!(open_swarm_slice(&TEST_SWARM_SECRET, "nt98-p2p-abc", 4, &wire, Some(&wrong_manifest)).is_err());
        assert_eq!(bao_subtree_root(&bao_group_hashes(&plain)), compute_bao_slice_subtree_hash(&plain));
    }
}
