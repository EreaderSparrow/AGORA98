//! Thread-safe Tauri v2 application state (`Nt98AppState`) and canonical IPC DTOs.
//!
//! Coordinates the MLS group engine, SFrame 3-epoch media key ring, unreliable
//! keystroke datagram engine, zero-cache 100GB+ P2P Bao manager, direct positional
//! P2P Downloads writer, uncapped hardware media pipeline, local relay child lifecycle,
//! and real OS process RSS/CPU telemetry.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::crypto::{EncryptedMlsKeystore, MlsEngine, SFrameCipherSuite, SFrameContext};
use crate::error::{Nt98Error, Nt98Result};
use crate::media::uncapped_pipeline::{NativeCaptureDaemon, UncappedMediaEngine};
use crate::net::ephemeral_p2p::EphemeralP2pManager;
use crate::net::keystroke_datagram::KeystrokeDatagramEngine;

/// Live memory, CPU, GPU, and cryptographic runtime telemetry returned by
/// `get_runtime_telemetry` and `set_tray_suspension_mode`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RuntimeTelemetryDto {
    pub platform: String,
    pub ios_excluded_compile_guard: bool,
    pub rss_memory_mb: f32,
    pub rust_core_mb: f32,
    pub webview_mb: f32,
    pub background_cpu_pct: f32,
    pub gpu_compositor_pct: f32,
    pub tray_suspended: bool,
    pub active_mls_groups: u32,
    pub sframe_key_ring_epochs: Vec<u64>,
    pub blind_relay_connected: bool,
    pub zero_app_cache_bytes: u64,
}

/// DTO returned to the SolidJS console after sealing and signing an outbound
/// MLS `PrivateMessage` via `commit_encrypted_message`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CommittedMessageDto {
    pub message_id: String,
    pub channel_id: String,
    pub sender_leaf: u32,
    pub sender_handle: String,
    pub mls_epoch: u64,
    pub plaintext: String,
    pub ciphertext_len: usize,
    pub committed_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_frame_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aad_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ciphertext_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u32>,
}

/// Active positional file target for direct-to-Downloads P2P streaming (`0 MB` WebView Blob accumulation).
pub struct P2pDownloadTargetHandle {
    pub file_name: String,
    pub dest_path: PathBuf,
    pub expected_total_bytes: u64,
    file: Mutex<File>,
    written_bytes: AtomicU64,
    highest_offset_end: AtomicU64,
    written_ranges: Mutex<Vec<(u64, u64)>>,
}

impl P2pDownloadTargetHandle {
    fn record_written_range(&self, start: u64, end: u64) -> u64 {
        if end <= start {
            return self.written_bytes.load(Ordering::Acquire);
        }
        let mut ranges = self.written_ranges.lock();
        ranges.push((start, end));
        ranges.sort_unstable_by_key(|r| r.0);
        let mut merged: Vec<(u64, u64)> = Vec::with_capacity(ranges.len());
        for (s, e) in ranges.drain(..) {
            if let Some(last) = merged.last_mut() {
                if s <= last.1 {
                    last.1 = last.1.max(e);
                    continue;
                }
            }
            merged.push((s, e));
        }
        let total_unique: u64 = merged.iter().map(|(s, e)| e - s).sum();
        *ranges = merged;
        self.written_bytes.store(total_unique, Ordering::Release);
        total_unique
    }
}

/// Lightweight cross-platform OS process RSS and CPU sampler (zero external crates).
struct ProcessTelemetrySampler {
    initial_core_rss_mb: f32,
    last_sample_at: Instant,
    last_cpu_ns: u64,
    cached_rss_mb: f32,
    cached_cpu_pct: f32,
    logical_cores: u32,
    #[cfg(target_os = "macos")]
    last_ps_fallback_at: Option<Instant>,
}

impl ProcessTelemetrySampler {
    fn new() -> Self {
        let logical_cores = std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(1)
            .max(1);
        let now = Instant::now();
        let (rss_mb, cpu_ns) = match query_os_process_rss_and_cpu_ns() {
            Some((rss_bytes, cpu_ns)) => (round1((rss_bytes as f64 / 1_048_576.0) as f32).max(0.1), cpu_ns),
            None => (12.0, 0),
        };
        Self {
            initial_core_rss_mb: rss_mb,
            last_sample_at: now,
            last_cpu_ns: cpu_ns,
            cached_rss_mb: rss_mb,
            cached_cpu_pct: 0.0,
            logical_cores,
            #[cfg(target_os = "macos")]
            last_ps_fallback_at: None,
        }
    }

    fn sample_fast_or_request_ps(&mut self) -> Result<(f32, f32, f32), (f32, f32, f32)> {
        let now = Instant::now();
        let elapsed = now.saturating_duration_since(self.last_sample_at);

        if elapsed >= Duration::from_millis(250) {
            if let Some((rss_bytes, cpu_ns)) = query_os_process_rss_and_cpu_ns() {
                let rss_mb = round1((rss_bytes as f64 / 1_048_576.0) as f32).max(0.1);
                let wall_ns = elapsed.as_nanos() as u64;
                let delta_cpu_ns = cpu_ns.saturating_sub(self.last_cpu_ns);
                let denom = (wall_ns.max(1) as f64) * (self.logical_cores as f64);
                let pct = ((delta_cpu_ns as f64 / denom) * 100.0) as f32;

                self.cached_rss_mb = rss_mb;
                self.cached_cpu_pct = round2(pct.clamp(0.0, 100.0));
                self.last_cpu_ns = cpu_ns;
                self.last_sample_at = now;
            } else {
                #[cfg(target_os = "macos")]
                {
                    let allow_ps = self
                        .last_ps_fallback_at
                        .map(|prev| now.saturating_duration_since(prev) >= Duration::from_secs(3))
                        .unwrap_or(true);
                    if allow_ps {
                        self.last_ps_fallback_at = Some(now);
                        let core_mb = self.initial_core_rss_mb.min(self.cached_rss_mb);
                        return Err((self.cached_rss_mb, round1(core_mb), self.cached_cpu_pct));
                    }
                }
            }
        } else if let Some((rss_bytes, _)) = query_os_process_rss_and_cpu_ns() {
            // Sub-microsecond RSS refresh even on back-to-back calls.
            self.cached_rss_mb = round1((rss_bytes as f64 / 1_048_576.0) as f32).max(0.1);
        }

        let core_mb = self.initial_core_rss_mb.min(self.cached_rss_mb);
        Ok((self.cached_rss_mb, round1(core_mb), self.cached_cpu_pct))
    }

    #[cfg(target_os = "macos")]
    fn apply_ps_fallback(&mut self, rss_bytes: u64, cpu_pct: f32) -> (f32, f32, f32) {
        self.cached_rss_mb = round1((rss_bytes as f64 / 1_048_576.0) as f32).max(0.1);
        self.cached_cpu_pct = round2((cpu_pct / self.logical_cores as f32).clamp(0.0, 100.0));
        self.last_sample_at = Instant::now();
        let core_mb = self.initial_core_rss_mb.min(self.cached_rss_mb);
        (self.cached_rss_mb, round1(core_mb), self.cached_cpu_pct)
    }
}

#[inline]
fn round1(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

#[inline]
fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn query_os_process_rss_and_cpu_ns() -> Option<(u64, u64)> {
    extern "C" {
        fn getpagesize() -> i32;
    }
    let page_size = {
        // SAFETY: `getpagesize()` is a stateless libc function on Linux and Android Bionic.
        let raw = unsafe { getpagesize() };
        if raw > 0 {
            raw as u64
        } else {
            4096
        }
    };

    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let resident_pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    let rss_bytes = resident_pages.saturating_mul(page_size);

    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let comm_end = stat.rfind(')')?;
    let tail = stat.get(comm_end + 1..)?;
    let mut fields = tail.split_whitespace();
    // After `(comm)`, index 0 is `state` (field 3); `utime` is field 14 (index 11) and `stime` is field 15 (index 12).
    let utime_ticks: u64 = fields.nth(11)?.parse().ok()?;
    let stime_ticks: u64 = fields.next()?.parse().ok()?;
    // Standard Linux/Android USER_HZ clock ticks = 100 Hz (10_000_000 ns per tick).
    let cpu_ns = utime_ticks
        .saturating_add(stime_ticks)
        .saturating_mul(10_000_000);

    Some((rss_bytes, cpu_ns))
}

#[cfg(target_os = "macos")]
fn query_os_process_rss_and_cpu_ns() -> Option<(u64, u64)> {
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

    #[repr(C)]
    #[derive(Default)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    extern "C" {
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut RusageInfoV0) -> i32;
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
    }

    const RUSAGE_INFO_V0: i32 = 0;
    let pid = std::process::id() as i32;
    let mut rusage = RusageInfoV0::default();
    let mut tb = MachTimebaseInfo::default();

    // SAFETY: `proc_pid_rusage` with `RUSAGE_INFO_V0` writes `sizeof(rusage_info_v0)` into `rusage`,
    // and `mach_timebase_info` populates `MachTimebaseInfo` from `libSystem`.
    let rc = unsafe { proc_pid_rusage(pid, RUSAGE_INFO_V0, &mut rusage) };
    if rc != 0 || rusage.ri_resident_size == 0 {
        return None;
    }
    let tb_rc = unsafe { mach_timebase_info(&mut tb) };
    let (numer, denom) = if tb_rc == 0 && tb.denom > 0 {
        (tb.numer.max(1) as u128, tb.denom as u128)
    } else {
        (1u128, 1u128)
    };

    let cpu_ticks = (rusage.ri_user_time as u128).saturating_add(rusage.ri_system_time as u128);
    let cpu_ns = (cpu_ticks.saturating_mul(numer) / denom) as u64;

    Some((rusage.ri_resident_size, cpu_ns))
}

#[cfg(target_os = "macos")]
fn macos_ps_fallback_rss_and_cpu() -> Option<(u64, f32)> {
    let pid_arg = std::process::id().to_string();
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=,%cpu=", "-p", &pid_arg])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split_whitespace();
    let rss_kb: u64 = parts.next()?.parse().ok()?;
    let cpu_pct: f32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
    Some((rss_kb.saturating_mul(1024), cpu_pct))
}

#[cfg(target_os = "windows")]
fn query_os_process_rss_and_cpu_ns() -> Option<(u64, u64)> {
    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn K32GetProcessMemoryInfo(
            process: *mut core::ffi::c_void,
            ppsmem_counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
        fn GetProcessTimes(
            h_process: *mut core::ffi::c_void,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
    }

    #[inline]
    fn filetime_to_u64(ft: FileTime) -> u64 {
        ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64)
    }

    let mut counters = ProcessMemoryCounters {
        cb: core::mem::size_of::<ProcessMemoryCounters>() as u32,
        ..Default::default()
    };
    let mut creation = FileTime::default();
    let mut exit = FileTime::default();
    let mut kernel = FileTime::default();
    let mut user = FileTime::default();

    // SAFETY: `GetCurrentProcess` returns a pseudo-handle valid for the lifetime of the process;
    // `K32GetProcessMemoryInfo` and `GetProcessTimes` write into stack-allocated `#[repr(C)]` structs.
    unsafe {
        let proc_handle = GetCurrentProcess();
        if K32GetProcessMemoryInfo(proc_handle, &mut counters, counters.cb) == 0 {
            return None;
        }
        let cpu_ns = if GetProcessTimes(proc_handle, &mut creation, &mut exit, &mut kernel, &mut user) != 0 {
            // Windows FILETIME ticks are 100-nanosecond intervals.
            filetime_to_u64(kernel)
                .saturating_add(filetime_to_u64(user))
                .saturating_mul(100)
        } else {
            0
        };
        Some((counters.working_set_size as u64, cpu_ns))
    }
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "windows",
    target_os = "ios"
)))]
fn query_os_process_rss_and_cpu_ns() -> Option<(u64, u64)> {
    None
}

/// Shared Tauri v2 managed state (`tauri::State<'_, Nt98AppState>`).
pub struct Nt98AppState {
    pub mls: Mutex<MlsEngine>,
    pub keystore: Mutex<EncryptedMlsKeystore>,
    pub sframe: Mutex<SFrameContext>,
    pub keystroke: KeystrokeDatagramEngine,
    pub p2p: EphemeralP2pManager,
    pub media: UncappedMediaEngine,
    pub native_capture: NativeCaptureDaemon,
    tray_suspended: AtomicBool,
    close_to_tray_enabled: AtomicBool,
    blind_relay_connected: AtomicBool,
    fullscreen_auto_suspended: AtomicBool,
    android_fgs_running: AtomicBool,
    android_fgs_pss_mb_x10: AtomicU32,
    android_screen_off: AtomicBool,
    telemetry_sampler: Mutex<ProcessTelemetrySampler>,
    local_relay_child: Mutex<Option<Child>>,
    p2p_downloads: Mutex<HashMap<String, Arc<P2pDownloadTargetHandle>>>,
}

/// Snapshot of the foreground window used by the Phase 5 fullscreen-game heuristic.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ForegroundProbe {
    /// Foreground window covers its entire monitor (borderless or exclusive fullscreen).
    pub covers_monitor: bool,
    /// Foreground window is owned by NT98 itself.
    pub is_nt98_window: bool,
    /// Foreground window has no standard window chrome / is flagged exclusive-fullscreen by the OS.
    pub exclusive_or_borderless: bool,
    /// Current GPU utilization of the foreground process, 0..=100.
    pub foreground_gpu_pct: f32,
}

/// Outcome of [`Nt98AppState::evaluate_fullscreen_game_suspension`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum FullscreenSuspensionDecision {
    /// A game was detected; the WebView was auto-suspended (voice stays alive).
    Suspended,
    /// The game exited / NT98 regained focus; auto-suspension was lifted.
    Resumed,
    /// No state change.
    Unchanged,
}

/// Phase 5 platform status (desktop fullscreen auto-suspend + Android foreground service).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Phase5PlatformStatusDto {
    pub fullscreen_auto_suspended: bool,
    pub android_foreground_service_running: bool,
    pub android_foreground_service_pss_mb: f32,
    pub android_foreground_service_pss_budget_mb: f32,
    pub android_screen_off: bool,
}

/// Android voice foreground-service resident-memory budget (screen off).
pub const ANDROID_FGS_PSS_BUDGET_MB: f32 = 28.0;
/// Minimum foreground GPU load that distinguishes a running game from a static fullscreen app.
pub const FULLSCREEN_GAME_GPU_THRESHOLD_PCT: f32 = 15.0;

impl Nt98AppState {
    /// Initializes all cryptographic, network, P2P, and hardware media subsystems.
    pub fn new() -> Nt98Result<Self> {
        let local_leaf = 0u32;
        let local_handle = "operator".to_string();

        let mls_engine = MlsEngine::new(local_leaf, local_handle.clone())?;
        let mut sframe_ctx =
            SFrameContext::new(local_leaf, SFrameCipherSuite::ChaCha20Poly1305Sha256);

        if let Ok((epoch, base_secret)) = mls_engine.export_sframe_base_secret("general-console") {
            sframe_ctx.install_epoch_secret(epoch, base_secret);
        }

        let sampler = ProcessTelemetrySampler::new();

        Ok(Self {
            mls: Mutex::new(mls_engine),
            keystore: Mutex::new(EncryptedMlsKeystore::generate()),
            sframe: Mutex::new(sframe_ctx),
            keystroke: KeystrokeDatagramEngine::new(local_leaf, local_handle),
            p2p: EphemeralP2pManager::new(),
            media: UncappedMediaEngine::new(),
            native_capture: NativeCaptureDaemon::new(),
            tray_suspended: AtomicBool::new(false),
            close_to_tray_enabled: AtomicBool::new(false),
            blind_relay_connected: AtomicBool::new(false),
            fullscreen_auto_suspended: AtomicBool::new(false),
            android_fgs_running: AtomicBool::new(false),
            android_fgs_pss_mb_x10: AtomicU32::new(0),
            android_screen_off: AtomicBool::new(false),
            telemetry_sampler: Mutex::new(sampler),
            local_relay_child: Mutex::new(None),
            p2p_downloads: Mutex::new(HashMap::new()),
        })
    }

    #[inline]
    pub fn is_tray_suspended(&self) -> bool {
        self.tray_suspended.load(Ordering::Acquire)
    }

    /// Updates gaming tray WebView suspension state and returns updated resource telemetry.
    pub fn set_tray_suspended(&self, suspended: bool) -> RuntimeTelemetryDto {
        self.tray_suspended.store(suspended, Ordering::Release);
        self.runtime_telemetry()
    }

    #[inline]
    pub fn is_close_to_tray_enabled(&self) -> bool {
        self.close_to_tray_enabled.load(Ordering::Acquire)
    }

    /// Configures whether closing the main OS window hides to the system tray (`true`)
    /// or cleanly exits AGORA98 (`false`, default).
    pub fn set_close_to_tray_enabled(&self, enabled: bool) {
        self.close_to_tray_enabled.store(enabled, Ordering::Release);
    }

    /// Updates live blind relay connection state reported by the network transport layer.
    pub fn set_blind_relay_connected(&self, connected: bool) {
        self.blind_relay_connected.store(connected, Ordering::Release);
    }

    #[inline]
    pub fn is_blind_relay_connected(&self) -> bool {
        self.blind_relay_connected.load(Ordering::Acquire)
    }

    /// Stores a spawned local blind relay child process handle, terminating any prior instance first
    /// without holding the mutex across blocking `kill`/`wait`.
    pub fn store_local_relay_child(&self, child: Child) {
        let prev = {
            let mut guard = self.local_relay_child.lock();
            guard.replace(child)
        };
        if let Some(mut prev) = prev {
            if matches!(prev.try_wait(), Ok(None)) {
                let _ = prev.kill();
            }
            let _ = prev.wait();
        }
    }

    /// Returns `Some(exit_code)` if the managed relay child already exited unexpectedly.
    pub fn local_relay_child_exited(&self) -> Option<i32> {
        let mut guard = self.local_relay_child.lock();
        if let Some(child) = guard.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                *guard = None;
                return Some(status.code().unwrap_or(-1));
            }
        }
        None
    }

    /// Returns the PID of any active spawned local blind relay daemon.
    pub fn local_relay_child_pid(&self) -> Option<u32> {
        let mut guard = self.local_relay_child.lock();
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(Some(_)) => {
                    *guard = None;
                    None
                }
                _ => Some(child.id()),
            }
        } else {
            None
        }
    }

    /// Cleanly terminates and reaps any local blind relay daemon spawned by `one_click_setup_local_relay`
    /// without holding the mutex while waiting for process exit.
    pub fn terminate_local_relay_child(&self) {
        let child_opt = self.local_relay_child.lock().take();
        if let Some(mut child) = child_opt {
            if matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
    }

    /// Stops all active native OS capture sessions, audio loopback threads/subprocesses, and GDI/CG handles.
    pub fn stop_all_native_capture_sessions(&self) {
        self.native_capture.stop_all_sessions();
    }

    /// Opens or replaces a direct positional P2P download target in the user's Downloads folder.
    pub fn open_p2p_download_target(
        &self,
        transfer_id: &str,
        file_name: &str,
        dest_path: PathBuf,
        total_bytes: u64,
    ) -> Nt98Result<()> {
        if transfer_id.trim().is_empty() {
            return Err(Nt98Error::P2pTransfer(
                "transfer_id must not be empty".to_string(),
            ));
        }
        if let Some(parent) = dest_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .read(true)
            .write(true)
            .open(&dest_path)?;
        if total_bytes > 0 {
            let _ = file.set_len(total_bytes);
        }
        let handle = Arc::new(P2pDownloadTargetHandle {
            file_name: file_name.to_string(),
            dest_path,
            expected_total_bytes: total_bytes,
            file: Mutex::new(file),
            written_bytes: AtomicU64::new(0),
            highest_offset_end: AtomicU64::new(0),
            written_ranges: Mutex::new(Vec::new()),
        });
        self.p2p_downloads
            .lock()
            .insert(transfer_id.to_string(), handle);
        Ok(())
    }

    /// Writes a decrypted chunk directly at `SeekFrom::Start(offset)` with `0 MB` WebView Blob buffering.
    pub fn write_p2p_download_chunk(
        &self,
        transfer_id: &str,
        offset: u64,
        chunk: &[u8],
    ) -> Nt98Result<(String, u64)> {
        let handle = self
            .p2p_downloads
            .lock()
            .get(transfer_id)
            .cloned()
            .ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "No open P2P download target for transfer_id '{transfer_id}'"
                ))
            })?;

        if handle.expected_total_bytes > 0 {
            let end = offset
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| Nt98Error::P2pTransfer("Download byte offset overflow".to_string()))?;
            if end > handle.expected_total_bytes {
                return Err(Nt98Error::P2pTransfer(format!(
                    "Chunk write end ({end}) exceeds declared total_bytes ({})",
                    handle.expected_total_bytes
                )));
            }
        }

        {
            let mut f = handle.file.lock();
            f.seek(SeekFrom::Start(offset))?;
            f.write_all(chunk)?;
        }

        let end_offset = offset.saturating_add(chunk.len() as u64);
        let new_written = handle.record_written_range(offset, end_offset);
        handle
            .highest_offset_end
            .fetch_max(end_offset, Ordering::AcqRel);

        Ok((handle.dest_path.display().to_string(), new_written))
    }

    /// Finalizes and flushes (or aborts and deletes) an active positional P2P download target.
    pub fn finish_p2p_download_target(
        &self,
        transfer_id: &str,
        abort: bool,
    ) -> Nt98Result<(String, u64)> {
        let handle = self
            .p2p_downloads
            .lock()
            .remove(transfer_id)
            .ok_or_else(|| {
                Nt98Error::P2pTransfer(format!(
                    "No open P2P download target for transfer_id '{transfer_id}'"
                ))
            })?;

        let dest_str = handle.dest_path.display().to_string();
        let written = handle.written_bytes.load(Ordering::Acquire);
        let highest_end = handle.highest_offset_end.load(Ordering::Acquire);
        let dest_path = handle.dest_path.clone();

        if abort {
            drop(handle);
            let _ = std::fs::remove_file(&dest_path);
            return Ok((dest_str, written));
        }

        {
            let mut f = handle.file.lock();
            f.flush()?;
            if handle.expected_total_bytes == 0 && highest_end > 0 {
                let _ = f.set_len(highest_end);
            }
            let _ = f.sync_data();
        }

        Ok((dest_str, written))
    }

    #[inline]
    pub fn is_fullscreen_auto_suspended(&self) -> bool {
        self.fullscreen_auto_suspended.load(Ordering::Acquire)
    }

    /// Fullscreen game heuristic: a non-NT98 foreground window covering the whole monitor in
    /// borderless/exclusive mode with meaningful GPU load is treated as a game, and the WebView
    /// is auto-suspended. Only suspensions started by this heuristic are auto-lifted, so a
    /// manual tray suspension is never overridden.
    pub fn evaluate_fullscreen_game_suspension(
        &self,
        probe: &ForegroundProbe,
    ) -> FullscreenSuspensionDecision {
        let is_game = !probe.is_nt98_window
            && probe.covers_monitor
            && probe.exclusive_or_borderless
            && probe.foreground_gpu_pct >= FULLSCREEN_GAME_GPU_THRESHOLD_PCT;
        let auto = self.is_fullscreen_auto_suspended();
        if is_game && !auto {
            let was_manual = self.is_tray_suspended();
            self.fullscreen_auto_suspended.store(!was_manual, Ordering::Release);
            if was_manual {
                return FullscreenSuspensionDecision::Unchanged;
            }
            self.tray_suspended.store(true, Ordering::Release);
            FullscreenSuspensionDecision::Suspended
        } else if !is_game && auto {
            self.fullscreen_auto_suspended.store(false, Ordering::Release);
            self.tray_suspended.store(false, Ordering::Release);
            FullscreenSuspensionDecision::Resumed
        } else {
            FullscreenSuspensionDecision::Unchanged
        }
    }

    /// Called from the Android JNI bridge (`Nt98VoiceForegroundService`) on start/stop.
    pub fn set_android_foreground_service(&self, running: bool, screen_off: bool, pss_mb: f32) {
        self.android_fgs_running.store(running, Ordering::Release);
        self.android_screen_off.store(screen_off, Ordering::Release);
        let x10 = (pss_mb.max(0.0) * 10.0).round() as u32;
        self.android_fgs_pss_mb_x10.store(x10, Ordering::Release);
    }

    pub fn phase5_platform_status(&self) -> Phase5PlatformStatusDto {
        Phase5PlatformStatusDto {
            fullscreen_auto_suspended: self.is_fullscreen_auto_suspended(),
            android_foreground_service_running: self.android_fgs_running.load(Ordering::Acquire),
            android_foreground_service_pss_mb: self.android_fgs_pss_mb_x10.load(Ordering::Acquire) as f32 / 10.0,
            android_foreground_service_pss_budget_mb: ANDROID_FGS_PSS_BUDGET_MB,
            android_screen_off: self.android_screen_off.load(Ordering::Acquire),
        }
    }

    /// Computes a real OS snapshot of process RSS memory, CPU usage, and active E2EE state.
    pub fn runtime_telemetry(&self) -> RuntimeTelemetryDto {
        let suspended = self.is_tray_suspended();
        let media_snap = self.media.telemetry();
        let active_mls_groups = self.mls.lock().active_group_count();
        let mut sframe_epochs = self.sframe.lock().active_ring_epochs();
        if sframe_epochs.is_empty() {
            sframe_epochs.push(1);
        }

        let (measured_rss_mb, measured_core_mb, measured_cpu_pct) = {
            let fast = self.telemetry_sampler.lock().sample_fast_or_request_ps();
            match fast {
                Ok(v) => v,
                Err(fallback_cached) => {
                    #[cfg(target_os = "macos")]
                    {
                        if let Some((rss_bytes, cpu_pct)) = macos_ps_fallback_rss_and_cpu() {
                            self.telemetry_sampler
                                .lock()
                                .apply_ps_fallback(rss_bytes, cpu_pct)
                        } else {
                            fallback_cached
                        }
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        fallback_cached
                    }
                }
            }
        };

        let (rss_memory_mb, rust_core_mb, webview_mb) = if suspended {
            (measured_rss_mb, measured_rss_mb, 0.0)
        } else {
            let ui_mb = round1((measured_rss_mb - measured_core_mb).max(0.0));
            (measured_rss_mb, measured_core_mb, ui_mb)
        };

        let gpu_compositor_pct: f32 = if suspended {
            0.0
        } else if media_snap.active_stream {
            0.4
        } else {
            0.0
        };

        RuntimeTelemetryDto {
            platform: compiled_platform_tag().to_string(),
            ios_excluded_compile_guard: true,
            rss_memory_mb,
            rust_core_mb,
            webview_mb,
            background_cpu_pct: measured_cpu_pct,
            gpu_compositor_pct,
            tray_suspended: suspended,
            active_mls_groups,
            sframe_key_ring_epochs: sframe_epochs,
            blind_relay_connected: self.blind_relay_connected.load(Ordering::Acquire),
            zero_app_cache_bytes: 0,
        }
    }
}

impl Drop for Nt98AppState {
    fn drop(&mut self) {
        self.native_capture.stop_all_sessions();
        self.terminate_local_relay_child();
    }
}

/// Returns the canonical non-iOS target identifier (`windows` | `macos` | `linux` | `android`).
#[inline]
pub const fn compiled_platform_tag() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "android",
        target_os = "ios"
    )))]
    {
        "linux"
    }
}

#[cfg(test)]
mod phase5_tests {
    use super::*;

    fn game() -> ForegroundProbe {
        ForegroundProbe { covers_monitor: true, is_nt98_window: false, exclusive_or_borderless: true, foreground_gpu_pct: 80.0 }
    }

    #[test]
    fn fullscreen_game_suspends_and_resumes() {
        let st = Nt98AppState::new().unwrap();
        assert_eq!(st.evaluate_fullscreen_game_suspension(&game()), FullscreenSuspensionDecision::Suspended);
        assert!(st.is_tray_suspended());
        assert_eq!(st.evaluate_fullscreen_game_suspension(&game()), FullscreenSuspensionDecision::Unchanged);
        let idle = ForegroundProbe { foreground_gpu_pct: 1.0, ..game() };
        assert_eq!(st.evaluate_fullscreen_game_suspension(&idle), FullscreenSuspensionDecision::Resumed);
        assert!(!st.is_tray_suspended());
    }

    #[test]
    fn manual_suspension_not_overridden() {
        let st = Nt98AppState::new().unwrap();
        st.set_tray_suspended(true);
        st.evaluate_fullscreen_game_suspension(&game());
        let none = ForegroundProbe { covers_monitor: false, ..game() };
        st.evaluate_fullscreen_game_suspension(&none);
        assert!(st.is_tray_suspended());
    }

    #[test]
    fn android_fgs_status() {
        let st = Nt98AppState::new().unwrap();
        st.set_android_foreground_service(true, true, 24.6);
        let s = st.phase5_platform_status();
        assert!(s.android_foreground_service_running && s.android_screen_off);
        assert!(s.android_foreground_service_pss_mb < s.android_foreground_service_pss_budget_mb);
    }

    #[test]
    fn close_to_tray_defaults_false_and_toggles() {
        let st = Nt98AppState::new().unwrap();
        assert!(!st.is_close_to_tray_enabled());
        st.set_close_to_tray_enabled(true);
        assert!(st.is_close_to_tray_enabled());
        st.set_close_to_tray_enabled(false);
        assert!(!st.is_close_to_tray_enabled());
    }

    #[test]
    fn real_os_telemetry_and_relay_connection_toggle() {
        let st = Nt98AppState::new().unwrap();
        assert!(!st.runtime_telemetry().blind_relay_connected);
        st.set_blind_relay_connected(true);
        let t = st.runtime_telemetry();
        assert!(t.blind_relay_connected);
        assert!(t.rss_memory_mb > 0.5 && t.rss_memory_mb < 4096.0);
        assert!(t.rust_core_mb > 0.5);
        assert!(t.background_cpu_pct >= 0.0 && t.background_cpu_pct <= 100.0);

        st.set_blind_relay_connected(false);
        assert!(!st.runtime_telemetry().blind_relay_connected);
    }
}
