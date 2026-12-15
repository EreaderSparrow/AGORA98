//! Canonical Tauri v2 IPC command handlers (`src-tauri/src/ipc/commands.rs`).
//!
//! Aligned 1-to-1 with `INTERFACE_CONTRACTS.md` Section 6, `PHASE_8_CONTRACTS.md`,
//! and `src/bridge/tauriIpc.ts`.
//!
//! - [`direct`]: pure-Rust handlers taking `&Nt98AppState` (always compiled; unit-tested
//!   under plain `cargo test` with zero Tauri/cmake/pkg-config dependency).
//! - `feature = "tauri-shell"`: `#[tauri::command]` adapters with `State<'_, Nt98AppState>`
//!   using the exact same names the frontend invokes.
//! - Without the feature, `direct::*` is re-exported at this level.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

/// Result of checking GitHub Releases for a newer AGORA98 (`NT98`) release.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateCheckResult {
    pub checked_at_ms: u64,
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub release_notes: String,
    pub recommended_asset_name: Option<String>,
    pub recommended_asset_url: Option<String>,
    pub sha256_expected: Option<String>,
    pub platform_label: String,
    pub error: Option<String>,
}

/// Result of downloading, SHA-256 verifying, and launching an installer update.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub ok: bool,
    pub path_or_action: String,
}

/// Status returned by the 1-click local private blind relay launcher.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRelaySetupStatus {
    pub supported_in_tauri: bool,
    pub running: bool,
    pub local_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_endpoint: Option<String>,
    pub detail: String,
}

/// Descriptor returned when opening a direct-to-Downloads positional P2P file target.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pDownloadTargetDto {
    pub transfer_id: String,
    pub file_name: String,
    pub dest_path: String,
    pub total_bytes: u64,
}

/// Progress snapshot returned after writing a decrypted P2P chunk at an explicit byte offset.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pDownloadChunkResultDto {
    pub transfer_id: String,
    pub dest_path: String,
    pub written_bytes: u64,
    pub offset: u64,
    pub chunk_bytes: usize,
}

/// Final completion or abort summary returned by `p2p_finish_download`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct P2pDownloadFinishDto {
    pub transfer_id: String,
    pub dest_path: String,
    pub total_written_bytes: u64,
    pub aborted: bool,
}

/// Summary returned by `append_call_telemetry_log`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CallTelemetryLogWriteDto {
    pub ok: bool,
    pub path: String,
    pub appended_lines: usize,
    pub bytes_written: u64,
    pub total_bytes: u64,
    pub rotated: bool,
}

/// Tail snapshot returned by `read_call_telemetry_log`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CallTelemetryLogReadDto {
    pub path: String,
    pub lines: Vec<String>,
    pub total_bytes: u64,
    pub truncated: bool,
}

pub mod direct {
    use std::collections::HashMap;
    #[cfg(not(target_os = "android"))]
    use std::io::BufReader;
    use std::io::{Read, Write};
    use std::net::{IpAddr, SocketAddr, TcpStream, UdpSocket};
    use std::path::{Component, Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[cfg(not(target_os = "android"))]
    use sha2::{Digest, Sha256};
    use zeroize::Zeroize;

    use super::{
        AppUpdateCheckResult, CallTelemetryLogReadDto, CallTelemetryLogWriteDto,
        LocalRelaySetupStatus, P2pDownloadChunkResultDto, P2pDownloadFinishDto,
        P2pDownloadTargetDto, UpdateInstallResult,
    };
    use crate::crypto::keystore::{MasterSecret, SealedPage};
    use crate::crypto::mls_engine::{MIN_VIEWPORT_INTERSECTION_BP, ViewportRenderReceipt};
    use crate::error::{Nt98Error, Nt98Result};
    use crate::media::uncapped_pipeline::{
        detect_hardware_eco_profile, HardwareEcoProfile, MediaTelemetrySnapshot,
        NativeCapturePacket, NativeCaptureSessionInfo, NativeCaptureSessionRequest,
        NativeCaptureTargetDescriptor, PlatformMediaCapabilities, UncappedMediaEngine,
        UncappedScreenShareConfig,
    };
    use crate::net::ephemeral_p2p::EphemeralTransferDescriptor;
    use crate::net::keystroke_datagram::KeystrokeTransportStats;
    use crate::state::{CommittedMessageDto, Nt98AppState, RuntimeTelemetryDto};

    pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
    pub const GITHUB_LATEST_RELEASE_URL: &str =
        "https://github.com/EreaderSparrow/AGORA98/releases/latest";
    pub const GITHUB_RELEASES_API_URL: &str =
        "https://api.github.com/repos/EreaderSparrow/AGORA98/releases/latest";
    const LOCAL_RELAY_ENDPOINT: &str = "http://127.0.0.1:4198";
    const LEGACY_LOCAL_RELAY_ENDPOINT: &str = "http://127.0.0.1:8798";

    #[cfg(target_os = "windows")]
    fn configure_hidden_cmd(cmd: &mut Command) -> &mut Command {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW)
    }

    #[cfg(not(target_os = "windows"))]
    fn configure_hidden_cmd(cmd: &mut Command) -> &mut Command {
        cmd
    }

    #[inline]
    fn now_unix_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    pub fn normalize_semver(v: &str) -> (u64, u64, u64) {
        let trimmed = v
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(['-', '+'])
            .next()
            .unwrap_or("");
        let mut parts = trimmed.split('.');
        let parse_part = |s: Option<&str>| -> u64 {
            s.and_then(|p| p.trim().parse::<u64>().ok()).unwrap_or(0)
        };
        (
            parse_part(parts.next()),
            parse_part(parts.next()),
            parse_part(parts.next()),
        )
    }

    fn split_semver_prerelease(v: &str) -> ((u64, u64, u64), Option<Vec<String>>) {
        let no_build = v.trim().trim_start_matches(['v', 'V']).split('+').next().unwrap_or("");
        let (core_str, pre_str) = match no_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (no_build, None),
        };
        let core = normalize_semver(core_str);
        let pre = pre_str
            .map(|p| p.split('.').map(|s| s.trim().to_string()).collect::<Vec<_>>())
            .filter(|parts| !parts.is_empty() && parts.iter().any(|s| !s.is_empty()));
        (core, pre)
    }

    pub fn compare_semver(a: &str, b: &str) -> i8 {
        let (va, pre_a) = split_semver_prerelease(a);
        let (vb, pre_b) = split_semver_prerelease(b);
        match va.cmp(&vb) {
            std::cmp::Ordering::Greater => return 1,
            std::cmp::Ordering::Less => return -1,
            std::cmp::Ordering::Equal => {}
        }
        match (pre_a, pre_b) {
            (None, None) => 0,
            (None, Some(_)) => 1,
            (Some(_), None) => -1,
            (Some(pa), Some(pb)) => {
                for (ia, ib) in pa.iter().zip(pb.iter()) {
                    let ord = match (ia.parse::<u64>(), ib.parse::<u64>()) {
                        (Ok(na), Ok(nb)) => na.cmp(&nb),
                        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
                        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
                        (Err(_), Err(_)) => ia.cmp(ib),
                    };
                    if ord != std::cmp::Ordering::Equal {
                        return if ord == std::cmp::Ordering::Greater { 1 } else { -1 };
                    }
                }
                match pa.len().cmp(&pb.len()) {
                    std::cmp::Ordering::Greater => 1,
                    std::cmp::Ordering::Less => -1,
                    std::cmp::Ordering::Equal => 0,
                }
            }
        }
    }

    pub fn parse_sha256_sums(text: &str) -> HashMap<String, String> {
        let mut map = HashMap::new();
        for raw_line in text.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut split = line.split_whitespace();
            let Some(hash) = split.next() else { continue };
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            let rest = line[hash.len()..].trim().trim_start_matches('*').trim_start_matches("./");
            if rest.is_empty() {
                continue;
            }
            let lower_hash = hash.to_ascii_lowercase();
            map.insert(rest.to_string(), lower_hash.clone());
            if let Some(base) = Path::new(rest).file_name().and_then(|n| n.to_str()) {
                if base != rest {
                    map.insert(base.to_string(), lower_hash);
                }
            }
        }
        map
    }

    fn native_installer_target() -> (&'static str, &'static str) {
        #[cfg(target_os = "windows")]
        {
            ("Windows (x64 Installer)", "_windows_x64-setup.exe")
        }
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            ("macOS (M-Series ARM64)", "_macos_aarch64.dmg")
        }
        #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
        {
            ("macOS (Intel x64)", "_macos_x64.dmg")
        }
        #[cfg(target_os = "android")]
        {
            ("Android (Universal APK)", "_android_universal.apk")
        }
        #[cfg(not(any(
            target_os = "windows",
            target_os = "macos",
            target_os = "android",
            target_os = "ios"
        )))]
        {
            ("Linux (x86_64 AppImage)", "_linux_amd64.AppImage")
        }
    }

    fn is_allowed_release_url(url: &str) -> bool {
        url.starts_with("https://github.com/EreaderSparrow/AGORA98/")
            || url.starts_with("https://objects.githubusercontent.com/")
            || url.starts_with("https://release-assets.githubusercontent.com/")
    }

    fn sanitize_asset_filename(asset_name: &str) -> Option<String> {
        let base = Path::new(asset_name.trim()).file_name()?.to_str()?.trim();
        if base.is_empty() || base == "." || base == ".." || base.contains('/') || base.contains('\\') || base.contains('\0') {
            return None;
        }
        Some(base.to_string())
    }

    fn sanitize_download_filename(file_name: &str) -> String {
        let cleaned: String = file_name
            .trim()
            .chars()
            .map(|c| {
                if matches!(c, '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let trimmed = cleaned.trim().trim_matches('.');
        if trimmed.is_empty() {
            "agora98-transfer.bin".to_string()
        } else {
            trimmed.to_string()
        }
    }

    fn default_agora98_downloads_dir() -> PathBuf {
        if let Some(override_dir) = std::env::var_os("AGORA98_DOWNLOAD_DIR") {
            let p = PathBuf::from(override_dir);
            if !p.as_os_str().is_empty() {
                return p;
            }
        }
        if let Some(xdg) = std::env::var_os("XDG_DOWNLOAD_DIR") {
            let p = PathBuf::from(xdg);
            if !p.as_os_str().is_empty() {
                return p.join("AGORA98");
            }
        }
        #[cfg(target_os = "windows")]
        {
            if let Some(profile) = std::env::var_os("USERPROFILE") {
                let p = PathBuf::from(profile);
                if !p.as_os_str().is_empty() {
                    return p.join("Downloads").join("AGORA98");
                }
            }
        }
        #[cfg(target_os = "android")]
        {
            let shared_dl = PathBuf::from("/storage/emulated/0/Download/AGORA98");
            if std::fs::create_dir_all(&shared_dl).is_ok() {
                // Verify POSIX write access (Android 11+ Scoped Storage may deny writes inside shared Download/)
                let probe = shared_dl.join(".nt98_write_probe");
                if std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&probe)
                    .is_ok()
                {
                    let _ = std::fs::remove_file(&probe);
                    return shared_dl;
                }
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            let p = PathBuf::from(home);
            if !p.as_os_str().is_empty() {
                return p.join("Downloads").join("AGORA98");
            }
        }
        std::env::temp_dir().join("AGORA98-Downloads")
    }

    fn unique_download_path(target: PathBuf) -> PathBuf {
        if !target.exists() {
            return target;
        }
        let parent = target.parent().map(Path::to_path_buf).unwrap_or_default();
        let file_name = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("agora98-transfer.bin");
        let (stem, ext) = match file_name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
            _ => (file_name, None),
        };
        for idx in 1..10_000u32 {
            let candidate_name = match ext {
                Some(e) => format!("{stem} ({idx}).{e}"),
                None => format!("{stem} ({idx})"),
            };
            let candidate = parent.join(candidate_name);
            if !candidate.exists() {
                return candidate;
            }
        }
        let seq = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let fallback_name = match ext {
            Some(e) => format!("{stem} ({seq}).{e}"),
            None => format!("{stem} ({seq})"),
        };
        parent.join(fallback_name)
    }

    fn resolve_download_dest_path(safe_name: &str, explicit_dest: Option<&str>) -> Nt98Result<PathBuf> {
        let base_dir = default_agora98_downloads_dir();
        std::fs::create_dir_all(&base_dir)?;
        let canonical_base = base_dir.canonicalize().unwrap_or_else(|_| base_dir.clone());

        let chosen = if let Some(raw) = explicit_dest.map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = PathBuf::from(raw);
            if candidate
                .components()
                .any(|c| matches!(c, Component::ParentDir))
            {
                return Err(Nt98Error::P2pTransfer(
                    "Rejected download path containing parent traversal ('..')".to_string(),
                ));
            }
            if candidate.is_absolute() {
                let parent = candidate.parent().ok_or_else(|| {
                    Nt98Error::P2pTransfer("Rejected download path without parent directory".to_string())
                })?;
                if !parent.exists() {
                    return Err(Nt98Error::P2pTransfer(format!(
                        "Rejected download path outside AGORA98 downloads directory: {}",
                        candidate.display()
                    )));
                }
                let canonical_parent = parent.canonicalize().map_err(|e| {
                    Nt98Error::P2pTransfer(format!("Failed to verify download parent directory: {e}"))
                })?;
                if !canonical_parent.starts_with(&canonical_base) {
                    return Err(Nt98Error::P2pTransfer(format!(
                        "Rejected download path escaping downloads directory: {}",
                        candidate.display()
                    )));
                }
                if candidate.is_dir() {
                    let canonical_dir = candidate.canonicalize().unwrap_or(candidate);
                    if !canonical_dir.starts_with(&canonical_base) {
                        return Err(Nt98Error::P2pTransfer(
                            "Rejected download directory escaping downloads directory".to_string(),
                        ));
                    }
                    canonical_dir.join(safe_name)
                } else {
                    let fname = candidate
                        .file_name()
                        .and_then(|s| s.to_str())
                        .map(sanitize_download_filename)
                        .unwrap_or_else(|| safe_name.to_string());
                    canonical_parent.join(fname)
                }
            } else {
                let joined = canonical_base.join(&candidate);
                if let Some(parent) = joined.parent() {
                    std::fs::create_dir_all(parent)?;
                    let canonical_parent = parent.canonicalize().map_err(|e| {
                        Nt98Error::P2pTransfer(format!("Failed to verify download subdirectory: {e}"))
                    })?;
                    if !canonical_parent.starts_with(&canonical_base) {
                        return Err(Nt98Error::P2pTransfer(
                            "Rejected download path escaping downloads directory".to_string(),
                        ));
                    }
                }
                if joined.is_dir() {
                    joined.join(safe_name)
                } else {
                    joined
                }
            }
        } else {
            canonical_base.join(safe_name)
        };

        Ok(unique_download_path(chosen))
    }

    pub(crate) fn encode_base64_standard(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
        let mut i = 0;
        while i < bytes.len() {
            let b0 = bytes[i] as u32;
            let b1 = if i + 1 < bytes.len() { bytes[i + 1] as u32 } else { 0 };
            let b2 = if i + 2 < bytes.len() { bytes[i + 2] as u32 } else { 0 };
            let triple = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
            out.push(if i + 1 < bytes.len() {
                TABLE[((triple >> 6) & 0x3f) as usize] as char
            } else {
                '='
            });
            out.push(if i + 2 < bytes.len() {
                TABLE[(triple & 0x3f) as usize] as char
            } else {
                '='
            });
            i += 3;
        }
        out
    }

    pub(crate) fn decode_base64_flexible(input: &str) -> Nt98Result<Vec<u8>> {
        let mut out = Vec::with_capacity((input.len() * 3) / 4);
        let mut buf: u32 = 0;
        let mut bits: u8 = 0;

        for b in input.bytes() {
            if b.is_ascii_whitespace() || b == b'=' {
                continue;
            }
            let val: u32 = match b {
                b'A'..=b'Z' => (b - b'A') as u32,
                b'a'..=b'z' => (b - b'a' + 26) as u32,
                b'0'..=b'9' => (b - b'0' + 52) as u32,
                b'+' | b'-' => 62,
                b'/' | b'_' => 63,
                _ => {
                    return Err(Nt98Error::P2pTransfer(format!(
                        "Invalid base64 byte 0x{b:02x} in P2P chunk"
                    )));
                }
            };
            buf = (buf << 6) | val;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push(((buf >> bits) & 0xff) as u8);
            }
        }
        Ok(out)
    }

    #[cfg(not(target_os = "android"))]
    fn bytes_to_hex_lower(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }

    #[cfg(not(target_os = "android"))]
    fn sha256_file_streaming(path: &Path) -> std::io::Result<String> {
        let file = std::fs::File::open(path)?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(bytes_to_hex_lower(&hasher.finalize()))
    }

    fn is_relay_port_healthy(port: u16) -> bool {
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
            return false;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
        let req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        if stream.write_all(req.as_bytes()).is_err() {
            return false;
        }
        let mut resp = [0u8; 512];
        match stream.read(&mut resp) {
            Ok(n) if n > 0 => {
                let text = String::from_utf8_lossy(&resp[..n]);
                text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200")
            }
            _ => false,
        }
    }

    fn probe_active_local_relay_endpoint() -> Option<&'static str> {
        if is_relay_port_healthy(4198) {
            Some(LOCAL_RELAY_ENDPOINT)
        } else if is_relay_port_healthy(8798) {
            Some(LEGACY_LOCAL_RELAY_ENDPOINT)
        } else {
            None
        }
    }

    fn is_node_runnable(path: &Path) -> bool {
        let mut cmd = Command::new(path);
        cmd.arg("-v")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_hidden_cmd(&mut cmd)
            .status()
            .map(|st| st.success())
            .unwrap_or(false)
    }

    fn resolve_node_binary() -> PathBuf {
        if let Some(env_bin) = std::env::var_os("NT98_NODE_BIN") {
            let p = PathBuf::from(env_bin);
            if p.is_file() && is_node_runnable(&p) {
                return p;
            }
        }
        for candidate in [
            "/opt/homebrew/opt/node@24/bin/node",
            "/usr/local/opt/node@24/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
        ] {
            let p = Path::new(candidate);
            if p.is_file() && is_node_runnable(p) {
                return p.to_path_buf();
            }
        }
        PathBuf::from("node")
    }

    fn detect_local_lan_ipv4_endpoint(port: u16) -> Option<String> {
        for probe_target in ["1.1.1.1:80", "192.168.1.1:80", "10.0.0.1:80"] {
            let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
                continue;
            };
            if sock.connect(probe_target).is_err() {
                continue;
            }
            if let Ok(local_addr) = sock.local_addr() {
                if let IpAddr::V4(v4) = local_addr.ip() {
                    if !v4.is_loopback() && !v4.is_unspecified() && !v4.is_link_local() {
                        return Some(format!("http://{v4}:{port}"));
                    }
                }
            }
        }
        None
    }

    fn locate_nt98_relayd_binary() -> Option<PathBuf> {
        let bin_name = if cfg!(target_os = "windows") {
            "nt98-relayd.exe"
        } else {
            "nt98-relayd"
        };
        if let Some(env_bin) = std::env::var_os("NT98_RELAYD_BIN") {
            let p = PathBuf::from(env_bin);
            if p.is_file() {
                return Some(p);
            }
        }
        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join(bin_name));
            }
            let mut cur = exe.parent();
            for _ in 0..6 {
                if let Some(dir) = cur {
                    candidates.push(dir.join("target/release").join(bin_name));
                    candidates.push(dir.join("target/debug").join(bin_name));
                    cur = dir.parent();
                }
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("target/release").join(bin_name));
            candidates.push(cwd.join("target/debug").join(bin_name));
            if let Some(parent) = cwd.parent() {
                candidates.push(parent.join("target/release").join(bin_name));
                candidates.push(parent.join("target/debug").join(bin_name));
            }
        }
        candidates.into_iter().find(|p| p.is_file())
    }

    fn locate_relay_script() -> Option<PathBuf> {
        let mut candidates = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("server/nt98-blind-relay.mjs"));
            if let Some(parent) = cwd.parent() {
                candidates.push(parent.join("server/nt98-blind-relay.mjs"));
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            let mut cur = exe.parent();
            for _ in 0..6 {
                if let Some(dir) = cur {
                    candidates.push(dir.join("server/nt98-blind-relay.mjs"));
                    cur = dir.parent();
                }
            }
        }
        candidates.into_iter().find(|p| p.is_file())
    }

    /// 1. Returns live OS process RSS memory, CPU usage, minimized GPU (`0.0%`),
    /// MLS group count, and SFrame key-ring epochs.
    pub fn get_runtime_telemetry(state: &Nt98AppState) -> Nt98Result<RuntimeTelemetryDto> {
        #[cfg(target_os = "android")]
        if let Some((running, screen_off, pss_mb)) = crate::android_jni::take_android_fgs_status() {
            state.set_android_foreground_service(running, screen_off, pss_mb);
        }
        Ok(state.runtime_telemetry())
    }

    /// 2. Toggles Gaming Tray WebView Suspension Mode, pausing/tearing down UI rendering
    /// overhead while keeping Sans-I/O voice and encrypted datagram sockets alive in Rust.
    pub fn set_tray_suspension_mode(
        state: &Nt98AppState,
        suspended: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        Ok(state.set_tray_suspended(suspended))
    }

    /// 3. Seals and dispatches an unreliable, unordered (`ordered: false, maxRetransmits: 0`)
    /// `KeystrokeDatagramV1` packet keyed via `MLS-Exporter("nt98-keystroke-dg-v1", ...)`.
    pub fn send_keystroke_datagram(
        state: &Nt98AppState,
        channel_id: String,
        live_text: String,
        cursor_pos: u16,
        is_backspace: bool,
        is_committed: bool,
    ) -> Nt98Result<KeystrokeTransportStats> {
        let (epoch, mut dg_key) = {
            let mut mls = state.mls.lock();
            mls.ensure_channel_group(&channel_id)?;
            mls.export_keystroke_datagram_key(&channel_id)?
        };

        let encode_res = state.keystroke.encode_outbound(
            &channel_id,
            epoch,
            &dg_key,
            &live_text,
            cursor_pos,
            is_backspace,
            is_committed,
        );
        dg_key.zeroize();
        let wire_datagram = encode_res?;

        let mut stats = state.keystroke.stats();
        stats.wire_datagram_b64 = Some(encode_base64_standard(&wire_datagram));
        Ok(stats)
    }

    /// 4. Seals and Ed25519-signs a committed message inside an MLS `PrivateMessage`
    /// application frame (`SecretTree` per-generation forward secrecy) and emits a
    /// `FLAG_COMMIT_CLEAR` datagram to transition peers' Live Preview Deck upward.
    pub fn commit_encrypted_message(
        state: &Nt98AppState,
        channel_id: String,
        plaintext: String,
    ) -> Nt98Result<CommittedMessageDto> {
        let committed_at_ms = now_unix_ms();

        let (frame, mut dg_key) = {
            let mut mls = state.mls.lock();
            mls.ensure_channel_group(&channel_id)?;
            let frame = mls.encrypt_application_message(&channel_id, &plaintext, committed_at_ms)?;
            let (_, key) = mls.export_keystroke_datagram_key(&channel_id)?;
            (frame, key)
        };

        // Signal active peers to clear the sender's Live Preview Deck slot immediately.
        let _ = state.keystroke.encode_outbound(
            &channel_id,
            frame.mls_epoch,
            &dg_key,
            "",
            0,
            false,
            true,
        );
        dg_key.zeroize();

        let sealed_frame_bytes = serde_json::to_vec(&frame)?;
        let sealed_frame_b64 = encode_base64_standard(&sealed_frame_bytes);

        Ok(CommittedMessageDto {
            message_id: frame.message_id,
            channel_id: frame.channel_id,
            sender_leaf: frame.sender_leaf,
            sender_handle: frame.sender_handle,
            mls_epoch: frame.mls_epoch,
            plaintext,
            ciphertext_len: frame.ciphertext_hex.len() / 2,
            committed_at_ms,
            sealed_frame_b64: Some(sealed_frame_b64),
            aad_hex: Some(frame.aad_hex),
            ciphertext_hex: Some(frame.ciphertext_hex),
            signature_hex: Some(frame.signature_hex),
            generation: Some(frame.generation),
        })
    }

    /// 5. Emits an Ed25519-authenticated single-checkmark (`✓ HH:MM:SS`) [`ViewportRenderReceipt`]
    /// ONLY after MLS decryption succeeds, the window is active (`!tray_suspended`),
    /// and the message element intersects the visible scrollport (`>= 0.85`).
    pub fn acknowledge_viewport_render(
        state: &Nt98AppState,
        channel_id: String,
        message_id: String,
        rendered_at_ms: u64,
        intersection_ratio_bp: Option<u16>,
    ) -> Nt98Result<ViewportRenderReceipt> {
        let ratio_bp = intersection_ratio_bp.unwrap_or(0);
        if ratio_bp < MIN_VIEWPORT_INTERSECTION_BP {
            return Err(Nt98Error::Crypto(format!(
                "Viewport intersection ratio {ratio_bp}bp below minimum {MIN_VIEWPORT_INTERSECTION_BP}bp"
            )));
        }
        let suspended = state.is_tray_suspended();
        let mut mls = state.mls.lock();
        mls.ensure_channel_group(&channel_id)?;
        mls.sign_viewport_render_receipt(
            &channel_id,
            &message_id,
            rendered_at_ms,
            true,
            suspended,
            ratio_bp,
        )
    }

    /// 6. Advances `channel_id`'s MLS group epoch (`O(log N)` `TreeKEM` Commit) and
    /// pushes the newly exported `nt98-sframe-v1` base secret into the 3-epoch SFrame ring.
    pub fn rotate_channel_mls_epoch(
        state: &Nt98AppState,
        channel_id: String,
    ) -> Nt98Result<u64> {
        let (next_epoch, sframe_secret) = {
            let mut mls = state.mls.lock();
            mls.ensure_channel_group(&channel_id)?;
            let next_epoch = mls.rotate_epoch(&channel_id)?;
            let (_, sframe_secret) = mls.export_sframe_base_secret(&channel_id)?;
            (next_epoch, sframe_secret)
        };

        state
            .sframe
            .lock()
            .install_epoch_secret(next_epoch, sframe_secret);

        Ok(next_epoch)
    }

    /// 7. Queries native OS hardware encoders (NVENC/AMF/QSV, VideoToolbox, VAAPI/Vulkan Video,
    /// MediaCodec), zero-copy GPU capture APIs, and per-app audio loopback support.
    pub fn get_platform_media_capabilities() -> Nt98Result<PlatformMediaCapabilities> {
        Ok(UncappedMediaEngine::detect_platform_capabilities())
    }

    /// 8. Starts or reconfigures uncapped hardware screen sharing (up to 4K/ultrawide @ 240+ FPS)
    /// and 510 kbps fullband stereo Opus voice protected end-to-end with SFrame (RFC 9605).
    pub fn configure_uncapped_screenshare(
        state: &Nt98AppState,
        config: UncappedScreenShareConfig,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        let mut snapshot = state.media.start_uncapped_share(config)?;
        let sframe_count = state.sframe.lock().encrypted_frames();
        if sframe_count > snapshot.sframe_encrypted_frames {
            snapshot.sframe_encrypted_frames = sframe_count;
        }
        Ok(snapshot)
    }

    /// 9. Stops active hardware screen share capture and all native capture sessions,
    /// returning updated idle media telemetry.
    pub fn stop_uncapped_screenshare(
        state: &Nt98AppState,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        let _ = state.stop_all_native_capture_sessions();
        state.media.stop_uncapped_share()?;
        Ok(state.media.telemetry())
    }

    /// 9b. Enumerates live native OS display and window capture targets.
    pub fn list_native_capture_targets() -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        crate::media::uncapped_pipeline::NativeCaptureDaemon::new().list_targets()
    }

    /// 9c. Starts a live native OS display/window + isolated audio capture session.
    pub fn start_native_capture_session(
        state: &Nt98AppState,
        config: NativeCaptureSessionRequest,
    ) -> Result<NativeCaptureSessionInfo, String> {
        state.native_capture.start_session(config)
    }

    /// 9d. Polls the next 64x64 perceptual tile-delta video frame + bounded 48kHz stereo PCM audio packet.
    pub fn poll_native_capture_packet(
        state: &Nt98AppState,
        session_id: String,
        last_frame_seq: u64,
    ) -> Result<NativeCapturePacket, String> {
        state.native_capture.poll_packet(&session_id, last_frame_seq)
    }

    /// 9d-bin. Zero-Base64 binary video frame poll (`32-byte` LE header + raw `RGBA8` pixels).
    pub fn poll_native_capture_frame_bin(
        state: &Nt98AppState,
        session_id: String,
        last_frame_seq: u64,
    ) -> Result<Vec<u8>, String> {
        state
            .native_capture
            .poll_frame_binary(&session_id, last_frame_seq)
    }

    /// 9d-audio. Lock-free zero-Base64 binary 48kHz stereo `s16le` audio packet poll (`16-byte` LE header + PCM).
    pub fn poll_native_audio_packet_bin(
        state: &Nt98AppState,
        session_id: String,
    ) -> Result<Vec<u8>, String> {
        state.native_capture.poll_audio_binary(&session_id)
    }

    /// 9e. Stops and tears down a native OS capture session and its audio loopback workers.
    pub fn stop_native_capture_session(
        state: &Nt98AppState,
        session_id: String,
    ) -> Result<bool, String> {
        state.native_capture.stop_session(&session_id)
    }

    /// 9e-all. Stops all active native OS capture sessions and returns the count stopped.
    pub fn stop_all_native_capture_sessions(state: &Nt98AppState) -> Result<u32, String> {
        Ok(state.stop_all_native_capture_sessions() as u32)
    }

    /// 9e-thumb. Captures a single downscaled RGBA thumbnail (`<= 320x180`) with a 16-byte `"NTTH"` header.
    pub fn capture_native_target_thumbnail_bin(
        state: &Nt98AppState,
        target_id: String,
        max_width: u32,
        max_height: u32,
    ) -> Result<Vec<u8>, String> {
        state
            .native_capture
            .capture_target_thumbnail_binary(&target_id, max_width, max_height)
    }

    /// 9f. Queries physical OS RAM and logical cores for 2010 8 GB-RAM Eco Mode profiling.
    pub fn get_hardware_eco_profile(_state: &Nt98AppState) -> Result<HardwareEcoProfile, String> {
        Ok(detect_hardware_eco_profile())
    }

    /// 10. Initiates a zero-cache 100GB+ P2P transfer directly from `os_source_path` using
    /// positional OS file reads (`read_at`/`seek_read`), BLAKE3 Bao streaming verification,
    /// and per-chunk ChaCha20-Poly1305 keyed via `MLS-Exporter("nt98-p2p-swarm-v1", ...)`.
    pub fn start_ephemeral_p2p_offer(
        state: &Nt98AppState,
        channel_id: String,
        os_source_path: String,
    ) -> Nt98Result<EphemeralTransferDescriptor> {
        let (epoch, mut swarm_secret) = {
            let mut mls = state.mls.lock();
            mls.ensure_channel_group(&channel_id)?;
            mls.export_p2p_swarm_secret(&channel_id, &os_source_path)?
        };

        let res = state
            .p2p
            .offer_file_zero_copy(&channel_id, &os_source_path, epoch, &swarm_secret);
        swarm_secret.zeroize();
        res
    }

    /// 11. Aborts an active P2P swarm seed and enforces the Instant Auto-Vanish rule,
    /// immediately purging all in-memory transfer state so zero dead links persist.
    pub fn abort_ephemeral_p2p_transfer(
        state: &Nt98AppState,
        transfer_id: String,
    ) -> Nt98Result<()> {
        state.p2p.abort_transfer_and_vanish(&transfer_id)
    }

    /// 12. Lists currently active ephemeral P2P swarm transfers in `channel_id`
    /// (completed or aborted transfers have already auto-vanished).
    pub fn list_ephemeral_transfers(
        state: &Nt98AppState,
        channel_id: String,
    ) -> Nt98Result<Vec<EphemeralTransferDescriptor>> {
        Ok(state.p2p.list_active_transfers(&channel_id))
    }

    #[cfg(not(target_os = "android"))]
    fn http_get_bytes(
        url: &str,
        max_secs: u64,
        extra_headers: &[(&str, &str)],
    ) -> Result<Vec<u8>, String> {
        let timeout_str = max_secs.to_string();
        let curl_bin = if cfg!(target_os = "windows") { "curl.exe" } else { "curl" };
        let mut cmd = Command::new(curl_bin);
        cmd.args(["-fsSL", "--max-time", &timeout_str]);
        for (k, v) in extra_headers {
            cmd.arg("-H").arg(format!("{k}: {v}"));
        }
        cmd.arg(url);
        let curl_res = configure_hidden_cmd(&mut cmd).output();
        match curl_res {
            Ok(out) if out.status.success() => return Ok(out.stdout),
            Ok(out) => {
                #[cfg(not(target_os = "windows"))]
                {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        format!("GitHub Releases fetch exited with status {}", out.status)
                    } else {
                        stderr
                    });
                }
                #[cfg(target_os = "windows")]
                let _ = out;
            }
            Err(err) => {
                #[cfg(not(target_os = "windows"))]
                return Err(format!("Unable to invoke updater HTTP client: {err}"));
                #[cfg(target_os = "windows")]
                let _ = err;
            }
        }

        #[cfg(target_os = "windows")]
        {
            let mut hdr_entries = Vec::new();
            for (k, v) in extra_headers {
                let ek = k.replace('\'', "''");
                let ev = v.replace('\'', "''");
                hdr_entries.push(format!("'{ek}'='{ev}'"));
            }
            let ps_url = url.replace('\'', "''");
            let hdrs = hdr_entries.join(";");
            let tmp_seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp_path = std::env::temp_dir().join(format!(
                "nt98-http-get-{}-{tmp_seq}.bin",
                std::process::id()
            ));
            let ps_dest = tmp_path.display().to_string().replace('\'', "''");
            let ps_script = format!(
                "$ProgressPreference='SilentlyContinue'; $h=@{{{hdrs}}}; Invoke-WebRequest -UseBasicParsing -TimeoutSec {max_secs} -Headers $h -Uri '{ps_url}' -OutFile '{ps_dest}'"
            );
            let mut ps = Command::new("powershell.exe");
            ps.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script]);
            match configure_hidden_cmd(&mut ps).output() {
                Ok(out) if out.status.success() => {
                    let bytes = std::fs::read(&tmp_path);
                    let _ = std::fs::remove_file(&tmp_path);
                    return bytes.map_err(|e| format!("Failed reading downloaded payload: {e}"));
                }
                Ok(out) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        format!("PowerShell HTTP fetch exited with status {}", out.status)
                    } else {
                        stderr
                    });
                }
                Err(err) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(format!("Unable to invoke Windows HTTP client: {err}"));
                }
            }
        }
        #[allow(unreachable_code)]
        Err("Updater HTTP fetch unavailable".to_string())
    }

    #[cfg(not(target_os = "android"))]
    fn http_download_to_file(url: &str, dest_path: &Path, max_secs: u64) -> Result<(), String> {
        let timeout_str = max_secs.to_string();
        let curl_bin = if cfg!(target_os = "windows") { "curl.exe" } else { "curl" };
        let mut cmd = Command::new(curl_bin);
        cmd.args(["-fsSL", "--max-time", &timeout_str, "-o"])
            .arg(dest_path)
            .arg(url);
        match configure_hidden_cmd(&mut cmd).status() {
            Ok(st) if st.success() => return Ok(()),
            Ok(st) => {
                #[cfg(not(target_os = "windows"))]
                return Err(format!("Installer download failed with exit status {st}"));
                #[cfg(target_os = "windows")]
                let _ = st;
            }
            Err(err) => {
                #[cfg(not(target_os = "windows"))]
                return Err(format!("Unable to invoke download tool: {err}"));
                #[cfg(target_os = "windows")]
                let _ = err;
            }
        }

        #[cfg(target_os = "windows")]
        {
            let ps_url = url.replace('\'', "''");
            let ps_dest = dest_path.display().to_string().replace('\'', "''");
            let ps_script = format!(
                "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -TimeoutSec {max_secs} -Uri '{ps_url}' -OutFile '{ps_dest}'"
            );
            let mut ps = Command::new("powershell.exe");
            ps.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script]);
            match configure_hidden_cmd(&mut ps).status() {
                Ok(st) if st.success() => return Ok(()),
                Ok(st) => return Err(format!("PowerShell download failed with exit status {st}")),
                Err(err) => return Err(format!("Unable to invoke download tool: {err}")),
            }
        }
        #[allow(unreachable_code)]
        Err("Installer download unavailable".to_string())
    }

    /// 13. Checks GitHub Releases (`EreaderSparrow/AGORA98`) for a newer release,
    /// matches the native OS/arch installer asset, and optionally extracts the expected
    /// SHA-256 digest from `SHA256SUMS.txt`. Never fails hard when offline.
    pub fn check_app_update(current_version: Option<String>) -> Nt98Result<AppUpdateCheckResult> {
        let checked_at_ms = now_unix_ms();
        let current = current_version
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| APP_VERSION.to_string());
        let (platform_label, _asset_suffix) = native_installer_target();

        if std::env::var_os("AGORA98_OFFLINE_UPDATE_CHECK").is_some() {
            return Ok(AppUpdateCheckResult {
                checked_at_ms,
                current_version: current.clone(),
                latest_version: current,
                update_available: false,
                release_url: GITHUB_LATEST_RELEASE_URL.to_string(),
                release_notes: String::new(),
                recommended_asset_name: None,
                recommended_asset_url: None,
                sha256_expected: None,
                platform_label: platform_label.to_string(),
                error: Some("Offline update check mode active".to_string()),
            });
        }

        #[cfg(target_os = "android")]
        {
            return Ok(AppUpdateCheckResult {
                checked_at_ms,
                current_version: current.clone(),
                latest_version: current,
                update_available: false,
                release_url: GITHUB_LATEST_RELEASE_URL.to_string(),
                release_notes: String::new(),
                recommended_asset_name: None,
                recommended_asset_url: None,
                sha256_expected: None,
                platform_label: platform_label.to_string(),
                error: Some("ANDROID_USE_FETCH_UPDATER: delegate to JS/Android release check".to_string()),
            });
        }

        #[cfg(not(target_os = "android"))]
        let body_bytes = match http_get_bytes(
            GITHUB_RELEASES_API_URL,
            6,
            &[
                ("Accept", "application/vnd.github+json"),
                ("User-Agent", concat!("AGORA98/", env!("CARGO_PKG_VERSION"))),
            ],
        ) {
            Ok(bytes) => bytes,
            Err(err_msg) => {
                return Ok(AppUpdateCheckResult {
                    checked_at_ms,
                    current_version: current.clone(),
                    latest_version: current,
                    update_available: false,
                    release_url: GITHUB_LATEST_RELEASE_URL.to_string(),
                    release_notes: String::new(),
                    recommended_asset_name: None,
                    recommended_asset_url: None,
                    sha256_expected: None,
                    platform_label: platform_label.to_string(),
                    error: Some(err_msg),
                });
            }
        };

        #[cfg(not(target_os = "android"))]
        {
        let json: serde_json::Value = match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(err) => {
                return Ok(AppUpdateCheckResult {
                    checked_at_ms,
                    current_version: current.clone(),
                    latest_version: current,
                    update_available: false,
                    release_url: GITHUB_LATEST_RELEASE_URL.to_string(),
                    release_notes: String::new(),
                    recommended_asset_name: None,
                    recommended_asset_url: None,
                    sha256_expected: None,
                    platform_label: platform_label.to_string(),
                    error: Some(format!("Invalid GitHub Releases JSON: {err}")),
                });
            }
        };

        let latest_version = json
            .get("tag_name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().trim_start_matches(['v', 'V']).to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| current.clone());
        let release_url = json
            .get("html_url")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(GITHUB_LATEST_RELEASE_URL)
            .to_string();
        let release_notes = json
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let suffix_lower = _asset_suffix.to_ascii_lowercase();
        let mut recommended_asset_name: Option<String> = None;
        let mut recommended_asset_url: Option<String> = None;
        let mut sums_url: Option<String> = None;

        if let Some(assets) = json.get("assets").and_then(|v| v.as_array()) {
            for asset in assets {
                let Some(name) = asset.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) else {
                    continue;
                };
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(&suffix_lower) && recommended_asset_name.is_none() {
                    recommended_asset_name = Some(name.to_string());
                    recommended_asset_url = Some(url.to_string());
                } else if (lower == "sha256sums.txt" || lower == "sha256sums") && sums_url.is_none() {
                    sums_url = Some(url.to_string());
                }
            }
        }

        let mut sha256_expected: Option<String> = None;
        if let (Some(url), Some(asset_name)) = (sums_url.as_deref(), recommended_asset_name.as_deref()) {
            if is_allowed_release_url(url) {
                if let Ok(sums_bytes) = http_get_bytes(url, 6, &[]) {
                    let sums_text = String::from_utf8_lossy(&sums_bytes);
                    let parsed = parse_sha256_sums(&sums_text);
                    sha256_expected = parsed.get(asset_name).cloned();
                }
            }
        }
        if sha256_expected.is_none() {
            if let Some(asset_name) = recommended_asset_name.as_deref() {
                let parsed_notes = parse_sha256_sums(&release_notes);
                sha256_expected = parsed_notes.get(asset_name).cloned().or_else(|| {
                    release_notes.lines().find_map(|line| {
                        if !line.contains(asset_name) {
                            return None;
                        }
                        line.split(|c: char| !c.is_ascii_hexdigit())
                            .find(|tok| tok.len() == 64)
                            .map(|h| h.to_ascii_lowercase())
                    })
                });
            }
        }

        let update_available = compare_semver(&latest_version, &current) > 0;

        Ok(AppUpdateCheckResult {
            checked_at_ms,
            current_version: current,
            latest_version,
            update_available,
            release_url,
            release_notes,
            recommended_asset_name,
            recommended_asset_url,
            sha256_expected,
            platform_label: platform_label.to_string(),
            error: None,
        })
        }
    }

    #[cfg(not(target_os = "android"))]
    static UPDATE_STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

    #[cfg(not(target_os = "android"))]
    fn default_private_updates_dir() -> PathBuf {
        #[cfg(not(target_os = "windows"))]
        if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME") {
            let p = PathBuf::from(xdg);
            if !p.as_os_str().is_empty() {
                return p.join("nt98").join("updates");
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local);
            if !p.as_os_str().is_empty() {
                return p.join("NT98").join("Cache").join("updates");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            let p = PathBuf::from(home);
            if !p.as_os_str().is_empty() {
                return p.join(".cache").join("nt98").join("updates");
            }
        }
        std::env::temp_dir().join(format!("agora98-updates-{}", std::process::id()))
    }

    fn is_valid_sha256_hex(s: &str) -> bool {
        s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
    }

    /// 14. Downloads a release installer asset from the allowlisted GitHub repository,
    /// requires and stream-verifies a mandatory 64-hex SHA-256 digest inside a private
    /// `0700` staging directory, and hands it off to the OS installer.
    pub fn download_and_install_update(
        asset_url: String,
        asset_name: String,
        expected_sha256: Option<String>,
    ) -> Nt98Result<UpdateInstallResult> {
        download_and_install_update_in_dir(asset_url, asset_name, expected_sha256, None)
    }

    pub fn download_and_install_update_in_dir(
        asset_url: String,
        asset_name: String,
        expected_sha256: Option<String>,
        app_cache_dir: Option<PathBuf>,
    ) -> Nt98Result<UpdateInstallResult> {
        let trimmed_url = asset_url.trim();
        if !is_allowed_release_url(trimmed_url) {
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: "Rejected untrusted update URL (must match official AGORA98 GitHub Releases)".to_string(),
            });
        }

        let Some(safe_name) = sanitize_asset_filename(&asset_name) else {
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: "Rejected invalid installer filename".to_string(),
            });
        };

        let Some(expected) = expected_sha256
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| is_valid_sha256_hex(s))
        else {
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: "Rejected update: mandatory 64-hex SHA-256 checksum missing or malformed".to_string(),
            });
        };

        #[cfg(target_os = "android")]
        {
            let _ = (trimmed_url, safe_name, expected, app_cache_dir);
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: "ANDROID_OTA_DELEGATE_NATIVE_BRIDGE: use window.__NT98_ANDROID__.downloadAndInstallApk".to_string(),
            });
        }

        #[cfg(not(target_os = "android"))]
        {
            let update_dir = match app_cache_dir {
                Some(dir) if !dir.as_os_str().is_empty() => dir.join("updates"),
                _ => default_private_updates_dir(),
            };
            std::fs::create_dir_all(&update_dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&update_dir, std::fs::Permissions::from_mode(0o700));
            }
            let seq = UPDATE_STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
            let stage_path = update_dir.join(format!("{safe_name}.part.{}.{seq}", std::process::id()));
            let dest_path = update_dir.join(&safe_name);

            if let Err(err_msg) = http_download_to_file(trimmed_url, &stage_path, 120) {
                let _ = std::fs::remove_file(&stage_path);
                return Ok(UpdateInstallResult {
                    ok: false,
                    path_or_action: err_msg,
                });
            }

            let actual = sha256_file_streaming(&stage_path)?;
            if actual != expected {
                let _ = std::fs::remove_file(&stage_path);
                return Ok(UpdateInstallResult {
                    ok: false,
                    path_or_action: format!(
                        "SHA-256 verification failed for {safe_name}; staged download removed"
                    ),
                });
            }

            #[cfg(target_os = "windows")]
            if dest_path.exists() {
                let _ = std::fs::remove_file(&dest_path);
            }
            std::fs::rename(&stage_path, &dest_path)?;

            #[cfg(target_os = "macos")]
            {
                let _ = Command::new("open")
                    .arg(&dest_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
            #[cfg(target_os = "windows")]
            {
                let mut cmd = Command::new("cmd");
                cmd.args(["/C", "start", ""])
                    .arg(&dest_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                let _ = configure_hidden_cmd(&mut cmd).spawn();
            }
            #[cfg(target_os = "linux")]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&dest_path) {
                    let mut perms = meta.permissions();
                    perms.set_mode(0o755);
                    let _ = std::fs::set_permissions(&dest_path, perms);
                }
                let lower = safe_name.to_ascii_lowercase();
                if lower.ends_with(".appimage") {
                    let _ = Command::new(&dest_path)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn();
                } else {
                    let _ = Command::new("xdg-open")
                        .arg(&dest_path)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn();
                }
            }

            Ok(UpdateInstallResult {
                ok: true,
                path_or_action: dest_path.display().to_string(),
            })
        }
    }

    /// 15. Detects or launches the local zero-trust blind relay (`nt98-relayd` or Node blind relay)
    /// bound on `0.0.0.0:4198` (returning `http://127.0.0.1:4198` plus any detected LAN IPv4 endpoint
    /// `http://<LAN-IP>:4198`) so users can self-host an instant private LAN/community server.
    /// Stores any spawned child daemon handle in [`Nt98AppState`] for clean shutdown on `RunEvent::Exit`.
    pub fn one_click_setup_local_relay(state: &Nt98AppState) -> Nt98Result<LocalRelaySetupStatus> {
        let detected_lan = detect_local_lan_ipv4_endpoint(4198);
        if let Some(active_endpoint) = probe_active_local_relay_endpoint() {
            let active_port = if active_endpoint.ends_with(":8798") { 8798 } else { 4198 };
            let lan_for_port = detect_local_lan_ipv4_endpoint(active_port);
            state.set_blind_relay_connected(true);
            let lan_suffix = lan_for_port
                .as_deref()
                .map(|u| format!(" (LAN invite URL: {u})"))
                .unwrap_or_default();
            return Ok(LocalRelaySetupStatus {
                supported_in_tauri: true,
                running: true,
                local_endpoint: active_endpoint.to_string(),
                lan_endpoint: lan_for_port,
                detail: format!(
                    "Local zero-trust blind relay is already active on {active_endpoint}{lan_suffix}"
                ),
            });
        }

        if std::env::var_os("AGORA98_NO_SPAWN_RELAY").is_some() {
            return Ok(LocalRelaySetupStatus {
                supported_in_tauri: true,
                running: false,
                local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                lan_endpoint: detected_lan,
                detail: "Local relay probe complete (auto-spawn skipped by environment guard)"
                    .to_string(),
            });
        }

        // Prefer native Rust `nt98-relayd --bind 0.0.0.0:4198` when available, then fall back to Node blind relay.
        let (spawn_res, daemon_label) = if let Some(relayd_bin) = locate_nt98_relayd_binary() {
            let mut cmd = Command::new(&relayd_bin);
            cmd.args(["--bind", "0.0.0.0:4198"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            (configure_hidden_cmd(&mut cmd).spawn(), "nt98-relayd")
        } else if let Some(script_path) = locate_relay_script() {
            let mut cmd = Command::new(resolve_node_binary());
            #[cfg(target_os = "macos")]
            {
                let existing_path = std::env::var("PATH").unwrap_or_default();
                let node_prefix = "/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin";
                let augmented_path = if existing_path.is_empty() {
                    format!("{node_prefix}:/usr/bin:/bin")
                } else {
                    format!("{node_prefix}:{existing_path}")
                };
                cmd.env("PATH", augmented_path);
            }
            cmd.arg(&script_path)
                .env("NT98_HOST", "0.0.0.0")
                .env("NT98_PORT", "4198")
                .env("HOST", "0.0.0.0")
                .env("PORT", "4198")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            (configure_hidden_cmd(&mut cmd).spawn(), "nt98-blind-relay")
        } else {
            return Ok(LocalRelaySetupStatus {
                supported_in_tauri: true,
                running: false,
                local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                lan_endpoint: detected_lan,
                detail: "Relay daemon not bundled alongside binary; run `nt98-relayd --bind 0.0.0.0:4198` or `npm run relay`."
                    .to_string(),
            });
        };

        match spawn_res {
            Ok(child) => {
                state.store_local_relay_child(child);
                for _ in 0..25 {
                    if let Some(exit_code) = state.local_relay_child_exited() {
                        state.set_blind_relay_connected(false);
                        return Ok(LocalRelaySetupStatus {
                            supported_in_tauri: true,
                            running: false,
                            local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                            lan_endpoint: detected_lan,
                            detail: format!(
                                "{daemon_label} exited prematurely during startup (code {exit_code})"
                            ),
                        });
                    }
                    if is_relay_port_healthy(4198) {
                        state.set_blind_relay_connected(true);
                        let lan_suffix = detected_lan
                            .as_deref()
                            .map(|u| format!(" (LAN invite URL: {u})"))
                            .unwrap_or_default();
                        return Ok(LocalRelaySetupStatus {
                            supported_in_tauri: true,
                            running: true,
                            local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                            lan_endpoint: detected_lan,
                            detail: format!(
                                "Started {daemon_label} on http://127.0.0.1:4198{lan_suffix}"
                            ),
                        });
                    }
                    std::thread::sleep(Duration::from_millis(60));
                }
                Ok(LocalRelaySetupStatus {
                    supported_in_tauri: true,
                    running: false,
                    local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                    lan_endpoint: detected_lan,
                    detail: format!(
                        "Launched {daemon_label}, waiting for http://127.0.0.1:4198/health to respond."
                    ),
                })
            }
            Err(err) => Ok(LocalRelaySetupStatus {
                supported_in_tauri: true,
                running: false,
                local_endpoint: LOCAL_RELAY_ENDPOINT.to_string(),
                lan_endpoint: detected_lan,
                detail: format!(
                    "Could not start local relay ({err}); run `nt98-relayd --bind 0.0.0.0:4198` or `npm run relay`."
                ),
            }),
        }
    }

    /// 16. Configures whether clicking the main OS window close button minimizes to the
    /// gaming system tray (`true`) or exits AGORA98 immediately (`false`, the default).
    pub fn set_close_to_tray_enabled(state: &Nt98AppState, enabled: bool) -> bool {
        state.set_close_to_tray_enabled(enabled);
        state.is_close_to_tray_enabled()
    }

    /// 17. Queries whether close-to-tray mode is currently enabled (`false` by default).
    pub fn get_close_to_tray_enabled(state: &Nt98AppState) -> bool {
        state.is_close_to_tray_enabled()
    }

    /// 18. Cleanly requests application shutdown (pure-Rust counterpart; `tauri_adapters::quit_application`
    /// terminates any local relay child and calls `app_handle.exit(0)`).
    pub fn quit_application() {}

    /// 19. Synchronizes live blind relay connection status (`LIVE` vs offline/degraded) into Rust state.
    pub fn set_relay_connection_state(
        state: &Nt98AppState,
        connected: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        state.set_blind_relay_connected(connected);
        Ok(state.runtime_telemetry())
    }

    /// 20. Opens a direct positional download file target in the user's Downloads (`AGORA98`) folder
    /// (or an explicit path) so decrypted P2P chunks stream straight to disk with `0 MB` WebView Blob memory.
    pub fn p2p_open_download_target(
        state: &Nt98AppState,
        transfer_id: String,
        file_name: String,
        total_bytes: Option<u64>,
        dest_path: Option<String>,
    ) -> Nt98Result<P2pDownloadTargetDto> {
        let safe_name = sanitize_download_filename(&file_name);
        let resolved_path = resolve_download_dest_path(&safe_name, dest_path.as_deref())?;
        let total = total_bytes.unwrap_or(0);
        state.open_p2p_download_target(&transfer_id, &safe_name, resolved_path.clone(), total)?;
        Ok(P2pDownloadTargetDto {
            transfer_id,
            file_name: safe_name,
            dest_path: resolved_path.display().to_string(),
            total_bytes: total,
        })
    }

    /// 21. Writes a verified decrypted P2P chunk directly at `SeekFrom::Start(offset)` into the open
    /// native download file target. Accepts either `chunk_b64` (compact over Tauri IPC) or `chunk_bytes`.
    pub fn p2p_write_download_chunk(
        state: &Nt98AppState,
        transfer_id: String,
        offset: u64,
        chunk_b64: Option<String>,
        chunk_bytes: Option<Vec<u8>>,
    ) -> Nt98Result<P2pDownloadChunkResultDto> {
        let decoded: Vec<u8> = if let Some(b64) = chunk_b64.as_deref() {
            decode_base64_flexible(b64)?
        } else if let Some(raw) = chunk_bytes {
            raw
        } else {
            return Err(Nt98Error::P2pTransfer(
                "p2p_write_download_chunk requires chunk_b64 or chunk_bytes".to_string(),
            ));
        };

        let chunk_len = decoded.len();
        let (dest_path, written_bytes) =
            state.write_p2p_download_chunk(&transfer_id, offset, &decoded)?;

        Ok(P2pDownloadChunkResultDto {
            transfer_id,
            dest_path,
            written_bytes,
            offset,
            chunk_bytes: chunk_len,
        })
    }

    /// 22. Flushes, syncs, and closes an active positional P2P download target (or unlinks partial
    /// bytes when `abort == Some(true)`).
    pub fn p2p_finish_download(
        state: &Nt98AppState,
        transfer_id: String,
        abort: Option<bool>,
    ) -> Nt98Result<P2pDownloadFinishDto> {
        let is_abort = abort.unwrap_or(false);
        let (dest_path, total_written_bytes) =
            state.finish_p2p_download_target(&transfer_id, is_abort)?;
        Ok(P2pDownloadFinishDto {
            transfer_id,
            dest_path,
            total_written_bytes,
            aborted: is_abort,
        })
    }

    const NATIVE_VAULT_FILENAME: &str = "nt98-identity-vault.v1.json";
    const NATIVE_VAULT_BAK_FILENAME: &str = "nt98-identity-vault.v1.json.bak";
    const NATIVE_VAULT_KEY_FILENAME: &str = ".nt98-vault.master";
    const SEALED_VAULT_FORMAT: &str = "agora98-sealed-vault-v1";
    const SEALED_VAULT_PAGE_ID: &str = "native-identity-vault-v1";

    static VAULT_IO_LOCK: Mutex<()> = Mutex::new(());
    static VAULT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    #[derive(serde::Serialize, serde::Deserialize)]
    struct SealedVaultEnvelope {
        format: String,
        kdf: String,
        page: SealedPage,
    }

    fn valid_vault_json_bytes(raw: &str) -> bool {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return false;
        }
        serde_json::from_str::<serde_json::Value>(trimmed)
            .map(|v| v.is_object())
            .unwrap_or(false)
    }

    #[cfg(target_os = "windows")]
    fn dpapi_protect(raw: &[u8]) -> Option<Vec<u8>> {
        #[repr(C)]
        struct DataBlob {
            cb_data: u32,
            pb_data: *mut u8,
        }
        #[link(name = "crypt32")]
        extern "system" {
            fn CryptProtectData(
                p_data_in: *const DataBlob,
                sz_data_descr: *const u16,
                p_optional_entropy: *const DataBlob,
                pv_reserved: *mut core::ffi::c_void,
                p_prompt_struct: *mut core::ffi::c_void,
                dw_flags: u32,
                p_data_out: *mut DataBlob,
            ) -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        }
        const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;
        let in_blob = DataBlob {
            cb_data: raw.len() as u32,
            pb_data: raw.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                core::ptr::null(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() || out_blob.cb_data == 0 {
            return None;
        }
        let slice = unsafe {
            core::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize).to_vec()
        };
        unsafe {
            LocalFree(out_blob.pb_data as *mut core::ffi::c_void);
        }
        Some(slice)
    }

    #[cfg(target_os = "windows")]
    fn dpapi_unprotect(protected: &[u8]) -> Option<Vec<u8>> {
        #[repr(C)]
        struct DataBlob {
            cb_data: u32,
            pb_data: *mut u8,
        }
        #[link(name = "crypt32")]
        extern "system" {
            fn CryptUnprotectData(
                p_data_in: *const DataBlob,
                ppsz_data_descr: *mut *mut u16,
                p_optional_entropy: *const DataBlob,
                pv_reserved: *mut core::ffi::c_void,
                p_prompt_struct: *mut core::ffi::c_void,
                dw_flags: u32,
                p_data_out: *mut DataBlob,
            ) -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
        }
        const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;
        let in_blob = DataBlob {
            cb_data: protected.len() as u32,
            pb_data: protected.as_ptr() as *mut u8,
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: core::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                core::ptr::null_mut(),
                core::ptr::null(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() || out_blob.cb_data == 0 {
            return None;
        }
        let slice = unsafe {
            core::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize).to_vec()
        };
        unsafe {
            LocalFree(out_blob.pb_data as *mut core::ffi::c_void);
        }
        Some(slice)
    }

    #[cfg(not(target_os = "windows"))]
    fn vault_dir_account_tag(vault_dir: &Path) -> String {
        use sha2::{Digest, Sha256};
        let canon = std::fs::canonicalize(vault_dir).unwrap_or_else(|_| vault_dir.to_path_buf());
        let digest = Sha256::digest(canon.to_string_lossy().as_bytes());
        let mut s = String::with_capacity(32);
        for b in &digest[..16] {
            use std::fmt::Write;
            let _ = write!(s, "{b:02x}");
        }
        s
    }

    #[cfg(not(target_os = "windows"))]
    fn hkdf_machine_wrap_key(vault_dir: &Path) -> [u8; 32] {
        use hkdf::Hkdf;
        use sha2::Sha256;
        let canon = std::fs::canonicalize(vault_dir).unwrap_or_else(|_| vault_dir.to_path_buf());
        let mut ikm = Vec::new();
        #[cfg(target_os = "linux")]
        if let Ok(mid) = std::fs::read("/etc/machine-id") {
            ikm.extend_from_slice(&mid);
        }
        #[cfg(target_os = "macos")]
        if let Ok(user) = std::env::var("USER") {
            ikm.extend_from_slice(user.as_bytes());
        }
        ikm.extend_from_slice(canon.to_string_lossy().as_bytes());
        let hk = Hkdf::<Sha256>::new(Some(b"nt98-vault-wrap-v1"), &ikm);
        let mut out = [0u8; 32];
        let _ = hk.expand(b"nt98-vault-master-wrap", &mut out);
        ikm.zeroize();
        out
    }

    #[cfg(not(target_os = "windows"))]
    fn decode_hex_32(s: &str) -> Option<[u8; 32]> {
        let trimmed = s.trim();
        if trimmed.len() != 64 {
            return None;
        }
        let mut out = [0u8; 32];
        for (i, chunk) in trimmed.as_bytes().chunks_exact(2).enumerate() {
            let hi = (chunk[0] as char).to_digit(16)? as u8;
            let lo = (chunk[1] as char).to_digit(16)? as u8;
            out[i] = (hi << 4) | lo;
        }
        Some(out)
    }

    #[cfg(not(target_os = "windows"))]
    fn get_or_create_os_wrap_key(vault_dir: &Path, create_if_missing: bool) -> [u8; 32] {
        let account = vault_dir_account_tag(vault_dir);
        #[cfg(target_os = "macos")]
        {
            if let Ok(out) = Command::new("/usr/bin/security")
                .args(["find-generic-password", "-a", &account, "-s", "io.nt98.console.vault", "-w"])
                .output()
            {
                if out.status.success() {
                    let mut txt = String::from_utf8_lossy(&out.stdout).to_string();
                    let parsed = decode_hex_32(&txt);
                    unsafe { txt.as_bytes_mut().zeroize(); }
                    if let Some(k) = parsed {
                        return k;
                    }
                }
            }
            if create_if_missing {
                let mut k = [0u8; 32];
                use rand::RngCore as _;
                rand::rngs::OsRng.fill_bytes(&mut k);
                let mut hex = String::with_capacity(64);
                for b in &k {
                    use std::fmt::Write;
                    let _ = write!(hex, "{b:02x}");
                }
                let ok = Command::new("/usr/bin/security")
                    .args(["add-generic-password", "-U", "-a", &account, "-s", "io.nt98.console.vault", "-w", &hex])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                unsafe { hex.as_bytes_mut().zeroize(); }
                if ok {
                    return k;
                }
                k.zeroize();
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(out) = Command::new("secret-tool")
                .args(["lookup", "application", "io.nt98.console.vault", "account", &account])
                .output()
            {
                if out.status.success() {
                    let mut txt = String::from_utf8_lossy(&out.stdout).to_string();
                    let parsed = decode_hex_32(&txt);
                    unsafe { txt.as_bytes_mut().zeroize(); }
                    if let Some(k) = parsed {
                        return k;
                    }
                }
            }
            if create_if_missing {
                let mut k = [0u8; 32];
                use rand::RngCore as _;
                rand::rngs::OsRng.fill_bytes(&mut k);
                let mut hex = String::with_capacity(64);
                for b in &k {
                    use std::fmt::Write;
                    let _ = write!(hex, "{b:02x}");
                }
                if let Ok(mut child) = Command::new("secret-tool")
                    .args(["store", "--label=NT98 Vault Key", "application", "io.nt98.console.vault", "account", &account])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(hex.as_bytes());
                    }
                    let ok = child.wait().map(|s| s.success()).unwrap_or(false);
                    unsafe { hex.as_bytes_mut().zeroize(); }
                    if ok {
                        return k;
                    }
                } else {
                    unsafe { hex.as_bytes_mut().zeroize(); }
                }
                k.zeroize();
            }
        }
        let _ = account;
        hkdf_machine_wrap_key(vault_dir)
    }

    #[cfg(not(target_os = "windows"))]
    fn wrap_master_for_disk(vault_dir: &Path, raw_key: &[u8; 32]) -> Nt98Result<Vec<u8>> {
        use aes_gcm::{aead::{Aead, KeyInit, Payload}, Aes256Gcm, Nonce};
        use rand::RngCore as _;
        let mut wrap_key = get_or_create_os_wrap_key(vault_dir, true);
        let cipher = Aes256Gcm::new_from_slice(&wrap_key)
            .map_err(|e| crate::error::Nt98Error::Crypto(format!("Vault wrap key init: {e}")))?;
        wrap_key.zeroize();
        let mut nonce_bytes = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload { msg: raw_key, aad: b"nt98-vault-master-v1" },
            )
            .map_err(|e| crate::error::Nt98Error::Crypto(format!("Vault master wrap failed: {e}")))?;
        let mut out = Vec::with_capacity(8 + 12 + ct.len());
        out.extend_from_slice(b"NT98VW01");
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    #[cfg(not(target_os = "windows"))]
    fn unwrap_master_from_disk(vault_dir: &Path, raw: &[u8]) -> Option<[u8; 32]> {
        use aes_gcm::{aead::{Aead, KeyInit, Payload}, Aes256Gcm, Nonce};
        if !raw.starts_with(b"NT98VW01") || raw.len() != 8 + 12 + 48 {
            return None;
        }
        let mut wrap_key = get_or_create_os_wrap_key(vault_dir, false);
        let cipher = Aes256Gcm::new_from_slice(&wrap_key).ok()?;
        wrap_key.zeroize();
        let mut pt = cipher
            .decrypt(
                Nonce::from_slice(&raw[8..20]),
                Payload { msg: &raw[20..], aad: b"nt98-vault-master-v1" },
            )
            .ok()?;
        if pt.len() != 32 {
            pt.zeroize();
            return None;
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&pt);
        pt.zeroize();
        Some(arr)
    }

    fn load_or_create_vault_master(vault_dir: &Path, create_if_missing: bool) -> Nt98Result<Option<MasterSecret>> {
        let key_path = vault_dir.join(NATIVE_VAULT_KEY_FILENAME);
        if key_path.is_file() {
            let mut raw = std::fs::read(&key_path)?;
            #[cfg(target_os = "windows")]
            if let Some(mut unwrapped) = dpapi_unprotect(&raw) {
                raw.zeroize();
                if unwrapped.len() == 32 {
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(&unwrapped);
                    unwrapped.zeroize();
                    return Ok(Some(MasterSecret::from_bytes(arr)));
                }
                unwrapped.zeroize();
            }
            #[cfg(not(target_os = "windows"))]
            if let Some(arr) = unwrap_master_from_disk(vault_dir, &raw) {
                raw.zeroize();
                return Ok(Some(MasterSecret::from_bytes(arr)));
            }
            if raw.len() == 32 {
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&raw);
                raw.zeroize();
                return Ok(Some(MasterSecret::from_bytes(arr)));
            }
            raw.zeroize();
        }
        if !create_if_missing {
            return Ok(None);
        }
        std::fs::create_dir_all(vault_dir)?;
        let mut raw_key = [0u8; 32];
        use rand::RngCore as _;
        rand::rngs::OsRng.fill_bytes(&mut raw_key);

        #[cfg(target_os = "windows")]
        let mut to_store: Vec<u8> = dpapi_protect(&raw_key).ok_or_else(|| {
            raw_key.zeroize();
            crate::error::Nt98Error::Crypto("Windows DPAPI CryptProtectData failed".to_string())
        })?;
        #[cfg(not(target_os = "windows"))]
        let mut to_store: Vec<u8> = wrap_master_for_disk(vault_dir, &raw_key)?;

        let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let key_tmp = vault_dir.join(format!("{NATIVE_VAULT_KEY_FILENAME}.tmp.{}.{seq}", std::process::id()));
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).truncate(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&key_tmp)?;
            f.write_all(&to_store)?;
            f.flush()?;
            f.sync_all()?;
        }
        to_store.zeroize();
        #[cfg(target_os = "windows")]
        if key_path.exists() {
            let _ = std::fs::remove_file(&key_path);
        }
        std::fs::rename(&key_tmp, &key_path)?;
        let secret = MasterSecret::from_bytes(raw_key);
        raw_key.zeroize();
        Ok(Some(secret))
    }

    fn try_open_vault_content(
        raw: &str,
        master: Option<&MasterSecret>,
    ) -> Option<(String, bool)> {
        if !valid_vault_json_bytes(raw) {
            return None;
        }
        if let Ok(env) = serde_json::from_str::<SealedVaultEnvelope>(raw.trim()) {
            if env.format == SEALED_VAULT_FORMAT {
                let m = master?;
                let plain = m.open_vault_blob(SEALED_VAULT_PAGE_ID, &env.page).ok()?;
                let text = String::from_utf8(plain.to_vec()).ok()?;
                if valid_vault_json_bytes(&text) {
                    return Some((text, false));
                }
                return None;
            }
        }
        // Legacy plaintext vault JSON -> migrate to sealed AEAD on disk.
        Some((raw.to_string(), true))
    }

    fn write_vault_bytes_atomic(vault_dir: &Path, sealed_bytes: &[u8]) -> Nt98Result<()> {
        std::fs::create_dir_all(vault_dir)?;
        let primary = vault_dir.join(NATIVE_VAULT_FILENAME);
        let bak = vault_dir.join(NATIVE_VAULT_BAK_FILENAME);
        let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = vault_dir.join(format!(
            "{NATIVE_VAULT_FILENAME}.tmp.{}.{seq}",
            std::process::id()
        ));

        {
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).truncate(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&tmp)?;
            file.write_all(sealed_bytes)?;
            file.flush()?;
            file.sync_all()?;
        }

        if primary.is_file() {
            if let Ok(existing) = std::fs::read(&primary) {
                let bak_seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let bak_tmp = vault_dir.join(format!(
                    "{NATIVE_VAULT_BAK_FILENAME}.tmp.{}.{bak_seq}",
                    std::process::id()
                ));
                let mut wrote_bak = false;
                if let Ok(mut bf) = {
                    let mut opts = std::fs::OpenOptions::new();
                    opts.create(true).truncate(true).write(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        opts.mode(0o600);
                    }
                    opts.open(&bak_tmp)
                } {
                    if bf.write_all(&existing).is_ok() && bf.flush().is_ok() && bf.sync_all().is_ok() {
                        wrote_bak = true;
                    }
                }
                if wrote_bak {
                    #[cfg(target_os = "windows")]
                    if bak.exists() {
                        let _ = std::fs::remove_file(&bak);
                    }
                    let _ = std::fs::rename(&bak_tmp, &bak);
                } else {
                    let _ = std::fs::remove_file(&bak_tmp);
                }
            }
        }
        #[cfg(target_os = "windows")]
        if primary.exists() {
            let _ = std::fs::remove_file(&primary);
        }
        std::fs::rename(&tmp, &primary)?;
        Ok(())
    }

    /// Reads persisted identity vault JSON from `vault_dir`, decrypting `agora98-sealed-vault-v1`
    /// envelopes via `MasterSecret`, falling back to `.bak` on corruption, and automatically
    /// migrating legacy plaintext vaults to encrypted at-rest storage.
    pub fn read_native_identity_vault_from_dir(vault_dir: &Path) -> Nt98Result<Option<String>> {
        let _guard = VAULT_IO_LOCK
            .lock()
            .map_err(|_| Nt98Error::Io("Vault I/O lock poisoned".to_string()))?;
        let master = load_or_create_vault_master(vault_dir, false)?;

        let primary = vault_dir.join(NATIVE_VAULT_FILENAME);
        let mut found: Option<(String, bool)> = None;
        if let Ok(raw) = std::fs::read_to_string(&primary) {
            found = try_open_vault_content(&raw, master.as_ref());
        }
        if found.is_none() {
            let bak = vault_dir.join(NATIVE_VAULT_BAK_FILENAME);
            if let Ok(raw_bak) = std::fs::read_to_string(&bak) {
                found = try_open_vault_content(&raw_bak, master.as_ref());
            }
        }

        let Some((plaintext, needs_migration)) = found else {
            return Ok(None);
        };
        if needs_migration {
            if let Some(m) = load_or_create_vault_master(vault_dir, true)? {
                let page = m.seal_vault_blob(SEALED_VAULT_PAGE_ID, plaintext.as_bytes())?;
                let env = SealedVaultEnvelope {
                    format: SEALED_VAULT_FORMAT.to_string(),
                    kdf: "nt98-keystore-v1".to_string(),
                    page,
                };
                if let Ok(sealed) = serde_json::to_vec(&env) {
                    let _ = write_vault_bytes_atomic(vault_dir, &sealed);
                }
            }
        }
        Ok(Some(plaintext))
    }

    /// Atomically encrypts (`MasterSecret` AEAD) and writes `payload_json` into
    /// `vault_dir/nt98-identity-vault.v1.json` via unique `.tmp` + `sync_all()` + `.bak` rotation
    /// so plaintext `secretSeedHex` never touches disk unencrypted.
    pub fn write_native_identity_vault_to_dir(
        vault_dir: &Path,
        payload_json: &str,
    ) -> Nt98Result<bool> {
        if !valid_vault_json_bytes(payload_json) {
            return Ok(false);
        }
        let _guard = VAULT_IO_LOCK
            .lock()
            .map_err(|_| Nt98Error::Io("Vault I/O lock poisoned".to_string()))?;
        let master = load_or_create_vault_master(vault_dir, true)?.ok_or_else(|| {
            Nt98Error::Crypto("Failed to initialize vault MasterSecret".to_string())
        })?;
        let page = master.seal_vault_blob(SEALED_VAULT_PAGE_ID, payload_json.as_bytes())?;
        let env = SealedVaultEnvelope {
            format: SEALED_VAULT_FORMAT.to_string(),
            kdf: "nt98-keystore-v1".to_string(),
            page,
        };
        let sealed_bytes = serde_json::to_vec(&env)?;
        write_vault_bytes_atomic(vault_dir, &sealed_bytes)?;
        Ok(true)
    }

    const CALL_TELEMETRY_LOG_FILENAME: &str = "nt98-call-telemetry.jsonl";
    const CALL_TELEMETRY_LOG_PREV_FILENAME: &str = "nt98-call-telemetry.prev.jsonl";
    pub const CALL_TELEMETRY_LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
    const CALL_TELEMETRY_MAX_LINE_BYTES: usize = 64 * 1024;

    static CALL_TELEMETRY_LOG_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn append_call_telemetry_log_in_dir_with_limit(
        logs_dir: &Path,
        lines: &[String],
        rotate_bytes: u64,
    ) -> Result<CallTelemetryLogWriteDto, String> {
        let _guard = CALL_TELEMETRY_LOG_LOCK
            .lock()
            .map_err(|_| "Call telemetry log lock poisoned".to_string())?;

        std::fs::create_dir_all(logs_dir)
            .map_err(|e| format!("Failed creating telemetry logs dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(logs_dir, std::fs::Permissions::from_mode(0o700));
        }

        let active_path = logs_dir.join(CALL_TELEMETRY_LOG_FILENAME);
        let prev_path = logs_dir.join(CALL_TELEMETRY_LOG_PREV_FILENAME);

        let mut payload = Vec::new();
        let mut appended_lines = 0usize;
        for raw in lines {
            let clean = raw.replace(['\r', '\n'], " ");
            let trimmed = clean.trim();
            if trimmed.is_empty() {
                continue;
            }
            let capped = if trimmed.len() > CALL_TELEMETRY_MAX_LINE_BYTES {
                let mut end = CALL_TELEMETRY_MAX_LINE_BYTES;
                while end > 0 && !trimmed.is_char_boundary(end) {
                    end -= 1;
                }
                &trimmed[..end]
            } else {
                trimmed
            };
            payload.extend_from_slice(capped.as_bytes());
            payload.push(b'\n');
            appended_lines += 1;
        }

        let current_size = std::fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
        let mut rotated = false;
        if current_size > 0 && current_size.saturating_add(payload.len() as u64) > rotate_bytes {
            #[cfg(target_os = "windows")]
            if prev_path.exists() {
                let _ = std::fs::remove_file(&prev_path);
            }
            let _ = std::fs::rename(&active_path, &prev_path);
            rotated = true;
        }

        let bytes_written = payload.len() as u64;
        if !payload.is_empty() {
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts
                .open(&active_path)
                .map_err(|e| format!("Failed opening call telemetry log: {e}"))?;
            f.write_all(&payload)
                .map_err(|e| format!("Failed writing call telemetry log: {e}"))?;
            f.flush()
                .map_err(|e| format!("Failed flushing call telemetry log: {e}"))?;
        }

        let active_len = std::fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
        let prev_len = std::fs::metadata(&prev_path).map(|m| m.len()).unwrap_or(0);

        Ok(CallTelemetryLogWriteDto {
            ok: true,
            path: active_path.display().to_string(),
            appended_lines,
            bytes_written,
            total_bytes: active_len.saturating_add(prev_len),
            rotated,
        })
    }

    pub fn append_call_telemetry_log_in_dir(
        logs_dir: &Path,
        lines: &[String],
    ) -> Result<CallTelemetryLogWriteDto, String> {
        append_call_telemetry_log_in_dir_with_limit(logs_dir, lines, CALL_TELEMETRY_LOG_ROTATE_BYTES)
    }

    pub fn read_call_telemetry_log_in_dir(
        logs_dir: &Path,
        max_lines: Option<u32>,
    ) -> Result<CallTelemetryLogReadDto, String> {
        let _guard = CALL_TELEMETRY_LOG_LOCK
            .lock()
            .map_err(|_| "Call telemetry log lock poisoned".to_string())?;

        let limit = max_lines.unwrap_or(500).clamp(1, 10_000) as usize;
        let active_path = logs_dir.join(CALL_TELEMETRY_LOG_FILENAME);
        let prev_path = logs_dir.join(CALL_TELEMETRY_LOG_PREV_FILENAME);

        let active_len = std::fs::metadata(&active_path).map(|m| m.len()).unwrap_or(0);
        let prev_len = std::fs::metadata(&prev_path).map(|m| m.len()).unwrap_or(0);
        let total_bytes = active_len.saturating_add(prev_len);

        let mut all_lines: Vec<String> = Vec::new();
        if active_path.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&active_path) {
                for l in raw.lines() {
                    if !l.trim().is_empty() {
                        all_lines.push(l.to_string());
                    }
                }
            }
        }

        // If current active file has fewer lines than requested, prepend tail of rotated `.prev.jsonl`.
        let mut truncated = false;
        if all_lines.len() < limit && prev_path.is_file() {
            if let Ok(raw_prev) = std::fs::read_to_string(&prev_path) {
                let prev_lines: Vec<String> = raw_prev
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .map(str::to_string)
                    .collect();
                let need = limit - all_lines.len();
                if prev_lines.len() > need {
                    truncated = true;
                }
                let start = prev_lines.len().saturating_sub(need);
                let mut combined = Vec::with_capacity(limit);
                combined.extend_from_slice(&prev_lines[start..]);
                combined.extend(all_lines);
                all_lines = combined;
            }
        } else if all_lines.len() > limit {
            truncated = true;
            let start = all_lines.len() - limit;
            all_lines = all_lines.split_off(start);
        }

        Ok(CallTelemetryLogReadDto {
            path: active_path.display().to_string(),
            lines: all_lines,
            total_bytes,
            truncated,
        })
    }

    pub fn clear_call_telemetry_log_in_dir(logs_dir: &Path) -> Result<bool, String> {
        let _guard = CALL_TELEMETRY_LOG_LOCK
            .lock()
            .map_err(|_| "Call telemetry log lock poisoned".to_string())?;

        let active_path = logs_dir.join(CALL_TELEMETRY_LOG_FILENAME);
        let prev_path = logs_dir.join(CALL_TELEMETRY_LOG_PREV_FILENAME);

        for p in [&active_path, &prev_path] {
            if p.exists() {
                std::fs::remove_file(p)
                    .map_err(|e| format!("Failed removing {}: {e}", p.display()))?;
            }
        }
        Ok(true)
    }
}

#[cfg(not(feature = "tauri-shell"))]
pub use direct::*;

#[cfg(feature = "tauri-shell")]
pub mod tauri_adapters {
    use tauri::{AppHandle, Emitter, Manager, State};

    use super::{
        direct, AppUpdateCheckResult, CallTelemetryLogReadDto, CallTelemetryLogWriteDto,
        LocalRelaySetupStatus, P2pDownloadChunkResultDto, P2pDownloadFinishDto,
        P2pDownloadTargetDto, UpdateInstallResult,
    };
    use crate::crypto::mls_engine::ViewportRenderReceipt;
    use crate::error::Nt98Result;
    use crate::media::uncapped_pipeline::{
        HardwareEcoProfile, MediaTelemetrySnapshot, NativeCapturePacket, NativeCaptureSessionInfo,
        NativeCaptureSessionRequest, NativeCaptureTargetDescriptor, PlatformMediaCapabilities,
        UncappedScreenShareConfig,
    };
    use crate::net::ephemeral_p2p::EphemeralTransferDescriptor;
    use crate::net::keystroke_datagram::KeystrokeTransportStats;
    use crate::state::{CommittedMessageDto, Nt98AppState, RuntimeTelemetryDto};

    #[inline]
    fn ensure_main_window(window: &tauri::WebviewWindow) -> Nt98Result<()> {
        if window.label() != "main" {
            return Err(crate::error::Nt98Error::PermissionDenied(format!(
                "Command restricted to main window (called from '{}')",
                window.label()
            )));
        }
        Ok(())
    }

    #[tauri::command]
    pub async fn get_runtime_telemetry(app_handle: AppHandle) -> Nt98Result<RuntimeTelemetryDto> {
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::get_runtime_telemetry(&state)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Telemetry task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn set_tray_suspension_mode(
        window: tauri::WebviewWindow,
        app: AppHandle,
        suspended: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<Nt98AppState>();
            let snapshot = direct::set_tray_suspension_mode(&state, suspended)?;
            let _ = app.emit("nt98://tray-suspension-changed", suspended);
            Ok(snapshot)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Tray suspension task panicked: {e}")))?
    }

    #[tauri::command]
    pub fn send_keystroke_datagram(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        channel_id: String,
        live_text: String,
        cursor_pos: u16,
        is_backspace: bool,
        is_committed: bool,
    ) -> Nt98Result<KeystrokeTransportStats> {
        ensure_main_window(&window)?;
        direct::send_keystroke_datagram(&state, channel_id, live_text, cursor_pos, is_backspace, is_committed)
    }

    #[tauri::command]
    pub fn commit_encrypted_message(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        channel_id: String,
        plaintext: String,
    ) -> Nt98Result<CommittedMessageDto> {
        ensure_main_window(&window)?;
        direct::commit_encrypted_message(&state, channel_id, plaintext)
    }

    #[tauri::command]
    pub fn acknowledge_viewport_render(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        channel_id: String,
        message_id: String,
        rendered_at_ms: u64,
        intersection_ratio_bp: Option<u16>,
    ) -> Nt98Result<ViewportRenderReceipt> {
        ensure_main_window(&window)?;
        direct::acknowledge_viewport_render(
            &state,
            channel_id,
            message_id,
            rendered_at_ms,
            intersection_ratio_bp,
        )
    }

    #[tauri::command]
    pub fn rotate_channel_mls_epoch(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        channel_id: String,
    ) -> Nt98Result<u64> {
        ensure_main_window(&window)?;
        direct::rotate_channel_mls_epoch(&state, channel_id)
    }

    #[tauri::command]
    pub async fn get_platform_media_capabilities() -> Nt98Result<PlatformMediaCapabilities> {
        tauri::async_runtime::spawn_blocking(direct::get_platform_media_capabilities)
            .await
            .map_err(|e| crate::error::Nt98Error::Io(format!("Media probe task panicked: {e}")))?
    }

    #[tauri::command]
    pub fn configure_uncapped_screenshare(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        config: UncappedScreenShareConfig,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        ensure_main_window(&window)?;
        direct::configure_uncapped_screenshare(&state, config)
    }

    #[tauri::command]
    pub async fn stop_uncapped_screenshare(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::stop_uncapped_screenshare(&state)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Stop screenshare task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn list_native_capture_targets(
        window: tauri::WebviewWindow,
    ) -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        tauri::async_runtime::spawn_blocking(direct::list_native_capture_targets)
            .await
            .map_err(|e| format!("Native capture target probe task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn start_native_capture_session(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        config: NativeCaptureSessionRequest,
    ) -> Result<NativeCaptureSessionInfo, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::start_native_capture_session(&state, config)
        })
        .await
        .map_err(|e| format!("Native capture start task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn poll_native_capture_packet(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        session_id: String,
        last_frame_seq: u64,
    ) -> Result<NativeCapturePacket, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::poll_native_capture_packet(&state, session_id, last_frame_seq)
        })
        .await
        .map_err(|e| format!("Native capture poll task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn poll_native_capture_frame_bin(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        session_id: String,
        last_frame_seq: u64,
    ) -> Result<tauri::ipc::Response, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::poll_native_capture_frame_bin(&state, session_id, last_frame_seq)
        })
        .await
        .map_err(|e| format!("Native capture frame bin task panicked: {e}"))??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    #[tauri::command]
    pub async fn poll_native_audio_packet_bin(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        session_id: String,
    ) -> Result<tauri::ipc::Response, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::poll_native_audio_packet_bin(&state, session_id)
        })
        .await
        .map_err(|e| format!("Native capture audio bin task panicked: {e}"))??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    #[tauri::command]
    pub async fn stop_native_capture_session(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        session_id: String,
    ) -> Result<bool, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::stop_native_capture_session(&state, session_id)
        })
        .await
        .map_err(|e| format!("Native capture stop task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn stop_all_native_capture_sessions(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
    ) -> Result<u32, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::stop_all_native_capture_sessions(&state)
        })
        .await
        .map_err(|e| format!("Native capture stop-all task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn capture_native_target_thumbnail_bin(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        target_id: String,
        max_width: u32,
        max_height: u32,
    ) -> Result<tauri::ipc::Response, String> {
        #[cfg(not(target_os = "android"))]
        ensure_main_window(&window).map_err(|e| e.to_string())?;
        #[cfg(target_os = "android")]
        let _ = &window;
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::capture_native_target_thumbnail_bin(&state, target_id, max_width, max_height)
        })
        .await
        .map_err(|e| format!("Native thumbnail capture task panicked: {e}"))??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    #[tauri::command]
    pub fn get_hardware_eco_profile(
        state: State<'_, Nt98AppState>,
    ) -> Result<HardwareEcoProfile, String> {
        direct::get_hardware_eco_profile(&state)
    }

    #[tauri::command]
    pub async fn start_ephemeral_p2p_offer(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        channel_id: String,
        os_source_path: String,
    ) -> Nt98Result<EphemeralTransferDescriptor> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::start_ephemeral_p2p_offer(&state, channel_id, os_source_path)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::P2pTransfer(format!("P2P offer task panicked: {e}")))?
    }

    #[tauri::command]
    pub fn abort_ephemeral_p2p_transfer(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        transfer_id: String,
    ) -> Nt98Result<()> {
        ensure_main_window(&window)?;
        direct::abort_ephemeral_p2p_transfer(&state, transfer_id)
    }

    #[tauri::command]
    pub fn list_ephemeral_transfers(
        state: State<'_, Nt98AppState>,
        channel_id: String,
    ) -> Nt98Result<Vec<EphemeralTransferDescriptor>> {
        direct::list_ephemeral_transfers(&state, channel_id)
    }

    #[tauri::command]
    pub async fn check_app_update(
        window: tauri::WebviewWindow,
        current_version: Option<String>,
    ) -> Nt98Result<AppUpdateCheckResult> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || direct::check_app_update(current_version))
            .await
            .map_err(|e| crate::error::Nt98Error::Io(format!("Update check task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn download_and_install_update(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        asset_url: String,
        asset_name: String,
        expected_sha256: Option<String>,
    ) -> Nt98Result<UpdateInstallResult> {
        ensure_main_window(&window)?;
        let cache_dir = app_handle.path().app_cache_dir().ok();
        tauri::async_runtime::spawn_blocking(move || {
            direct::download_and_install_update_in_dir(
                asset_url,
                asset_name,
                expected_sha256,
                cache_dir,
            )
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Updater download task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn one_click_setup_local_relay(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
    ) -> Nt98Result<LocalRelaySetupStatus> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::one_click_setup_local_relay(&state)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Local relay setup task panicked: {e}")))?
    }

    #[tauri::command]
    pub fn set_close_to_tray_enabled(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        enabled: bool,
    ) -> Nt98Result<bool> {
        ensure_main_window(&window)?;
        Ok(direct::set_close_to_tray_enabled(&state, enabled))
    }

    #[tauri::command]
    pub fn get_close_to_tray_enabled(state: State<'_, Nt98AppState>) -> bool {
        direct::get_close_to_tray_enabled(&state)
    }

    #[tauri::command]
    pub fn quit_application(
        window: tauri::WebviewWindow,
        state: State<'_, Nt98AppState>,
        app_handle: AppHandle,
    ) -> Nt98Result<()> {
        ensure_main_window(&window)?;
        direct::quit_application();
        state.stop_all_native_capture_sessions();
        state.terminate_local_relay_child();
        app_handle.exit(0);
        Ok(())
    }

    #[tauri::command]
    pub async fn set_relay_connection_state(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        connected: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::set_relay_connection_state(&state, connected)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Relay state task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn p2p_open_download_target(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        transfer_id: String,
        file_name: String,
        total_bytes: Option<u64>,
        dest_path: Option<String>,
    ) -> Nt98Result<P2pDownloadTargetDto> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::p2p_open_download_target(&state, transfer_id, file_name, total_bytes, dest_path)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::P2pTransfer(format!("P2P open task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn p2p_write_download_chunk(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        transfer_id: String,
        offset: u64,
        chunk_b64: Option<String>,
        chunk_bytes: Option<Vec<u8>>,
    ) -> Nt98Result<P2pDownloadChunkResultDto> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::p2p_write_download_chunk(&state, transfer_id, offset, chunk_b64, chunk_bytes)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::P2pTransfer(format!("P2P write task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn p2p_finish_download(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        transfer_id: String,
        abort: Option<bool>,
    ) -> Nt98Result<P2pDownloadFinishDto> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let state = app_handle.state::<Nt98AppState>();
            direct::p2p_finish_download(&state, transfer_id, abort)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::P2pTransfer(format!("P2P finish task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn read_native_identity_vault(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
    ) -> Nt98Result<Option<String>> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let Ok(app_dir) = app_handle.path().app_data_dir() else {
                return Ok(None);
            };
            direct::read_native_identity_vault_from_dir(&app_dir.join("vault"))
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Vault read task panicked: {e}")))?
    }

    #[tauri::command]
    pub async fn write_native_identity_vault(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        payload_json: String,
    ) -> Nt98Result<bool> {
        ensure_main_window(&window)?;
        tauri::async_runtime::spawn_blocking(move || {
            let app_dir = app_handle.path().app_data_dir().map_err(|e| {
                crate::error::Nt98Error::Io(format!("app_data_dir unavailable: {e}"))
            })?;
            direct::write_native_identity_vault_to_dir(&app_dir.join("vault"), &payload_json)
        })
        .await
        .map_err(|e| crate::error::Nt98Error::Io(format!("Vault write task panicked: {e}")))?
    }

    #[tauri::command]
    pub fn set_window_click_through(
        window: tauri::WebviewWindow,
        app_handle: AppHandle,
        window_label: Option<String>,
        ignore: bool,
        always_on_top: Option<bool>,
    ) -> Nt98Result<bool> {
        #[cfg(not(target_os = "android"))]
        {
            let label = window_label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("main");
            if window.label() != "main" && window.label() != label {
                return Err(crate::error::Nt98Error::PermissionDenied(format!(
                    "Window '{}' cannot modify click-through state for '{}'",
                    window.label(),
                    label
                )));
            }
            let Some(win) = app_handle.get_webview_window(label) else {
                return Ok(false);
            };
            win.set_ignore_cursor_events(ignore).map_err(|e| {
                crate::error::Nt98Error::Io(format!("set_ignore_cursor_events failed: {e}"))
            })?;
            win.set_always_on_top(always_on_top.unwrap_or(ignore)).map_err(|e| {
                crate::error::Nt98Error::Io(format!("set_always_on_top failed: {e}"))
            })?;
            #[cfg(target_os = "macos")]
            win.set_visible_on_all_workspaces(ignore).map_err(|e| {
                crate::error::Nt98Error::Io(format!("set_visible_on_all_workspaces failed: {e}"))
            })?;
            return Ok(true);
        }
        #[cfg(target_os = "android")]
        {
            let _ = (app_handle, window_label, ignore, always_on_top);
            Ok(false)
        }
    }

    #[tauri::command]
    pub async fn append_call_telemetry_log(
        app: AppHandle,
        lines: Vec<String>,
    ) -> Result<CallTelemetryLogWriteDto, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("app_data_dir unavailable: {e}"))?;
            direct::append_call_telemetry_log_in_dir(&app_dir.join("logs"), &lines)
        })
        .await
        .map_err(|e| format!("Append call telemetry log task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn read_call_telemetry_log(
        app: AppHandle,
        max_lines: Option<u32>,
    ) -> Result<CallTelemetryLogReadDto, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("app_data_dir unavailable: {e}"))?;
            direct::read_call_telemetry_log_in_dir(&app_dir.join("logs"), max_lines)
        })
        .await
        .map_err(|e| format!("Read call telemetry log task panicked: {e}"))?
    }

    #[tauri::command]
    pub async fn clear_call_telemetry_log(app: AppHandle) -> Result<bool, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("app_data_dir unavailable: {e}"))?;
            direct::clear_call_telemetry_log_in_dir(&app_dir.join("logs"))
        })
        .await
        .map_err(|e| format!("Clear call telemetry log task panicked: {e}"))?
    }
}

#[cfg(feature = "tauri-shell")]
pub use tauri_adapters::*;

#[cfg(test)]
mod tests {
    use super::direct::*;
    use crate::state::Nt98AppState;

    #[test]
    fn app_version_matches_cargo_pkg_version() {
        assert_eq!(APP_VERSION, env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn telemetry_tray_suspension_and_relay_state() {
        let st = Nt98AppState::new().unwrap();
        assert!(!get_runtime_telemetry(&st).unwrap().tray_suspended);
        let t = set_tray_suspension_mode(&st, true).unwrap();
        assert!(t.tray_suspended);
        assert_eq!(t.webview_mb, 0.0);
        assert!(!set_tray_suspension_mode(&st, false).unwrap().tray_suspended);

        let connected = set_relay_connection_state(&st, true).unwrap();
        assert!(connected.blind_relay_connected);
        let disconnected = set_relay_connection_state(&st, false).unwrap();
        assert!(!disconnected.blind_relay_connected);
    }

    #[test]
    fn message_epoch_keystroke_receipt_flow() {
        let st = Nt98AppState::new().unwrap();
        let ch = "general-console".to_string();
        let dg = send_keystroke_datagram(&st, ch.clone(), "hel".into(), 3, false, false).unwrap();
        assert!(dg.wire_datagram_b64.as_deref().map(|s| !s.is_empty()).unwrap_or(false));
        let m = commit_encrypted_message(&st, ch.clone(), "hello".into()).unwrap();
        assert_eq!(m.plaintext, "hello");
        assert!(m.sealed_frame_b64.as_deref().map(|s| !s.is_empty()).unwrap_or(false));
        assert!(m.ciphertext_hex.as_deref().map(|s| !s.is_empty()).unwrap_or(false));
        assert!(m.signature_hex.as_deref().map(|s| !s.is_empty()).unwrap_or(false));
        let e = rotate_channel_mls_epoch(&st, ch.clone()).unwrap();
        assert!(e >= m.mls_epoch);
        // Fail closed when visibility ratio is absent or < 8500bp.
        assert!(acknowledge_viewport_render(&st, ch.clone(), m.message_id.clone(), 1, None).is_err());
        assert!(acknowledge_viewport_render(&st, ch.clone(), m.message_id.clone(), 1, Some(8499)).is_err());
        let receipt = acknowledge_viewport_render(&st, ch, m.message_id, 1, Some(8500)).unwrap();
        assert!(receipt.display_badge.starts_with("✓ "));
    }

    #[test]
    fn media_capabilities_and_stop() {
        let st = Nt98AppState::new().unwrap();
        let _ = get_platform_media_capabilities().unwrap();
        let _ = stop_uncapped_screenshare(&st);
    }

    #[test]
    fn p2p_list_abort_and_positional_download_target() {
        let st = Nt98AppState::new().unwrap();
        assert!(list_ephemeral_transfers(&st, "general-console".into()).unwrap().is_empty());
        let _ = abort_ephemeral_p2p_transfer(&st, "nonexistent".into());
        let _ = start_ephemeral_p2p_offer(&st, "general-console".into(), "/nonexistent/nt98".into());

        // Test zero-Blob direct positional P2P download commands confined strictly to AGORA98 downloads dir.
        let tmp_dir = std::env::temp_dir().join(format!("nt98-p2p-dl-test-{}", std::process::id()));
        let outside_dir = std::env::temp_dir().join(format!("nt98-p2p-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let _ = std::fs::remove_dir_all(&outside_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::env::set_var("AGORA98_DOWNLOAD_DIR", &tmp_dir);

        // Paths escaping the confined downloads dir MUST be rejected.
        let escaped = outside_dir.join("arbitrary_overwrite.txt");
        assert!(p2p_open_download_target(
            &st,
            "xfer-escape".into(),
            "safe.bin".into(),
            Some(10),
            Some(escaped.display().to_string()),
        )
        .is_err());
        assert!(p2p_open_download_target(
            &st,
            "xfer-trav".into(),
            "safe.bin".into(),
            Some(10),
            Some("../escape.bin".into()),
        )
        .is_err());

        let explicit_file = tmp_dir.join("out_of_order_capture.bin");
        let target = p2p_open_download_target(
            &st,
            "xfer-pos-1".into(),
            "../evil/out_of_order_capture.bin".into(),
            Some(10),
            Some(explicit_file.display().to_string()),
        )
        .unwrap();
        assert_eq!(target.total_bytes, 10);

        // Write second slice ("WORLD" at offset 5) via base64 BEFORE first slice ("HELLO" at offset 0).
        let w2 = p2p_write_download_chunk(
            &st,
            "xfer-pos-1".into(),
            5,
            Some("V09STEQ=".into()), // "WORLD"
            None,
        )
        .unwrap();
        assert_eq!(w2.written_bytes, 5);
        assert_eq!(w2.chunk_bytes, 5);

        let w1 = p2p_write_download_chunk(
            &st,
            "xfer-pos-1".into(),
            0,
            None,
            Some(b"HELLO".to_vec()),
        )
        .unwrap();
        assert_eq!(w1.written_bytes, 10);

        // Retry chunk 0: unique written_bytes MUST stay 10 (never inflated by retries).
        let w1_retry = p2p_write_download_chunk(
            &st,
            "xfer-pos-1".into(),
            0,
            None,
            Some(b"HELLO".to_vec()),
        )
        .unwrap();
        assert_eq!(w1_retry.written_bytes, 10);

        let done = p2p_finish_download(&st, "xfer-pos-1".into(), Some(false)).unwrap();
        assert!(!done.aborted);
        assert_eq!(done.total_written_bytes, 10);
        assert_eq!(std::fs::read(&target.dest_path).unwrap(), b"HELLOWORLD");

        // Collision-safe naming: opening same target name chooses a non-overwriting sibling path.
        let target_dup = p2p_open_download_target(
            &st,
            "xfer-pos-dup".into(),
            "out_of_order_capture.bin".into(),
            Some(4),
            Some(explicit_file.display().to_string()),
        )
        .unwrap();
        assert_ne!(target_dup.dest_path, target.dest_path);
        assert!(target_dup.dest_path.contains("out_of_order_capture (1).bin"));
        let _ = p2p_finish_download(&st, "xfer-pos-dup".into(), Some(true)).unwrap();

        // Verify abort unlinks partial file cleanly.
        let aborted_file = tmp_dir.join("partial_abort.bin");
        let ab_target = p2p_open_download_target(
            &st,
            "xfer-abort-2".into(),
            "partial_abort.bin".into(),
            Some(64),
            Some(aborted_file.display().to_string()),
        )
        .unwrap();
        assert!(std::path::Path::new(&ab_target.dest_path).exists());
        let ab = p2p_finish_download(&st, "xfer-abort-2".into(), Some(true)).unwrap();
        assert!(ab.aborted);
        assert!(!std::path::Path::new(&ab_target.dest_path).exists());

        std::env::remove_var("AGORA98_DOWNLOAD_DIR");
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn semver_and_sha256_parsing() {
        assert_eq!(normalize_semver("v0.3.0"), (0, 3, 0));
        assert_eq!(normalize_semver("1.12.4-beta.1+build"), (1, 12, 4));
        assert_eq!(compare_semver("0.3.1", "0.3.0"), 1);
        assert_eq!(compare_semver("v0.3.0", "0.3.0"), 0);
        assert_eq!(compare_semver("0.2.9", "0.3.0"), -1);
        assert_eq!(compare_semver("0.5.4-rc.1", "0.5.4"), -1);
        assert_eq!(compare_semver("0.5.4", "0.5.4-rc.1"), 1);
        assert_eq!(compare_semver("0.5.4-rc.2", "0.5.4-rc.1"), 1);
        assert_eq!(compare_semver("0.5.4-alpha", "0.5.4-beta"), -1);

        let hash = "a".repeat(64);
        let text = format!("# checksums\n{hash}  AGORA98_0.3.0_macos_aarch64.dmg\n{hash} *./dist/AGORA98_0.3.0_windows_x64-setup.exe\n");
        let parsed = parse_sha256_sums(&text);
        assert_eq!(parsed.get("AGORA98_0.3.0_macos_aarch64.dmg").map(String::as_str), Some(hash.as_str()));
        assert_eq!(parsed.get("AGORA98_0.3.0_windows_x64-setup.exe").map(String::as_str), Some(hash.as_str()));
    }

    #[test]
    fn updater_ipc_allowlist_and_dto_camel_case() {
        std::env::set_var("AGORA98_OFFLINE_UPDATE_CHECK", "1");
        let res = check_app_update(Some("0.4.0".to_string())).unwrap();
        std::env::remove_var("AGORA98_OFFLINE_UPDATE_CHECK");

        assert_eq!(res.current_version, "0.4.0");
        assert!(!res.update_available);
        let json = serde_json::to_value(&res).unwrap();
        assert!(json.get("checkedAtMs").is_some());
        assert!(json.get("currentVersion").is_some());
        assert!(json.get("latestVersion").is_some());
        assert!(json.get("updateAvailable").is_some());
        assert!(json.get("platformLabel").is_some());

        let valid_sha = "b".repeat(64);
        let bad_url = download_and_install_update(
            "https://evil.example.com/payload.exe".into(),
            "payload.exe".into(),
            Some(valid_sha.clone()),
        )
        .unwrap();
        assert!(!bad_url.ok);
        let bad_json = serde_json::to_value(&bad_url).unwrap();
        assert!(bad_json.get("pathOrAction").is_some());

        let bad_name = download_and_install_update(
            "https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/app.dmg".into(),
            "..".into(),
            Some(valid_sha),
        )
        .unwrap();
        assert!(!bad_name.ok);

        // Missing or malformed SHA-256 fails closed even for official URL + valid asset name.
        let missing_sha = download_and_install_update(
            "https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/app.dmg".into(),
            "app.dmg".into(),
            None,
        )
        .unwrap();
        assert!(!missing_sha.ok);
        assert!(missing_sha.path_or_action.contains("SHA-256"));

        let short_sha = download_and_install_update(
            "https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/app.dmg".into(),
            "app.dmg".into(),
            Some("deadbeef".into()),
        )
        .unwrap();
        assert!(!short_sha.ok);
    }

    #[test]
    fn local_relay_setup_dto_and_guard() {
        let st = Nt98AppState::new().unwrap();
        std::env::set_var("AGORA98_NO_SPAWN_RELAY", "1");
        let status = one_click_setup_local_relay(&st).unwrap();
        std::env::remove_var("AGORA98_NO_SPAWN_RELAY");

        assert!(status.supported_in_tauri);
        assert_eq!(status.local_endpoint, "http://127.0.0.1:4198");
        let json = serde_json::to_value(&status).unwrap();
        assert!(json.get("supportedInTauri").is_some());
        assert!(json.get("localEndpoint").is_some());
    }

    #[test]
    fn native_identity_vault_atomic_write_and_bak_recovery() {
        let vault_dir = std::env::temp_dir().join(format!(
            "nt98-vault-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert!(read_native_identity_vault_from_dir(&vault_dir).unwrap().is_none());

        assert!(!write_native_identity_vault_to_dir(&vault_dir, "not-json").unwrap());
        let v1 = r#"{"format":"agora98-identity-backup-v4","profile":{"handle":"alice","secretSeedHex":"deadbeef0123"}}"#;
        assert!(write_native_identity_vault_to_dir(&vault_dir, v1).unwrap());
        // Disk file MUST be AEAD-sealed and never contain plaintext secrets.
        let on_disk = std::fs::read_to_string(vault_dir.join("nt98-identity-vault.v1.json")).unwrap();
        assert!(on_disk.contains("agora98-sealed-vault-v1"));
        assert!(!on_disk.contains("deadbeef0123"));
        assert!(!on_disk.contains("alice"));

        assert_eq!(
            read_native_identity_vault_from_dir(&vault_dir).unwrap().as_deref(),
            Some(v1)
        );

        let v2 = r#"{"format":"agora98-identity-backup-v4","profile":{"handle":"alice2","secretSeedHex":"cafebabe4567"}}"#;
        assert!(write_native_identity_vault_to_dir(&vault_dir, v2).unwrap());
        assert_eq!(
            read_native_identity_vault_from_dir(&vault_dir).unwrap().as_deref(),
            Some(v2)
        );

        // Corrupt primary vault file and verify automatic recovery from `.bak` (`v1`)
        std::fs::write(vault_dir.join("nt98-identity-vault.v1.json"), b"{corrupt").unwrap();
        assert_eq!(
            read_native_identity_vault_from_dir(&vault_dir).unwrap().as_deref(),
            Some(v1)
        );

        // Verify legacy plaintext vault auto-migrates to sealed AEAD on first read.
        let legacy = r#"{"format":"agora98-identity-backup-v3","secretSeedHex":"legacyplaintext"}"#;
        std::fs::write(vault_dir.join("nt98-identity-vault.v1.json"), legacy).unwrap();
        assert_eq!(
            read_native_identity_vault_from_dir(&vault_dir).unwrap().as_deref(),
            Some(legacy)
        );
        let migrated_disk = std::fs::read_to_string(vault_dir.join("nt98-identity-vault.v1.json")).unwrap();
        assert!(migrated_disk.contains("agora98-sealed-vault-v1"));
        assert!(!migrated_disk.contains("legacyplaintext"));

        let _ = std::fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn close_to_tray_and_quit_ipc_commands() {
        let st = Nt98AppState::new().unwrap();
        assert!(!get_close_to_tray_enabled(&st));
        assert!(set_close_to_tray_enabled(&st, true));
        assert!(get_close_to_tray_enabled(&st));
        assert!(!set_close_to_tray_enabled(&st, false));
        assert!(!get_close_to_tray_enabled(&st));
        quit_application();
    }

    #[test]
    fn native_capture_ipc_and_eco_profile_contracts() {
        let st = Nt98AppState::new().unwrap();
        let eco = get_hardware_eco_profile(&st).unwrap();
        assert!(eco.total_ram_mb > 0 && eco.logical_cores >= 1);
        let targets = list_native_capture_targets().unwrap();
        #[cfg(target_os = "macos")]
        assert!(!targets.is_empty());
        let _ = targets;

        // Stopping an unknown session returns Ok(false) cleanly.
        assert!(!stop_native_capture_session(&st, "nonexistent-session".to_string()).unwrap());
        assert_eq!(stop_all_native_capture_sessions(&st).unwrap(), 0);

        // Polling an unknown session reports stopped cleanly.
        let pkt = poll_native_capture_packet(&st, "nonexistent-session".to_string(), 7).unwrap();
        assert_eq!(pkt.status, "stopped");
        assert_eq!(pkt.frame_seq, 7);
        let pj = serde_json::to_value(&pkt).unwrap();
        assert!(pj.get("frameSeq").is_some());
        assert!(pj.get("dirtyRatioBp").is_some());
        assert!(pj.get("skippedStaticFrames").is_some());
        assert!(pj.get("captureCpuUs").is_some());
        assert!(pj.get("audioFrames").is_some());
    }

    #[test]
    fn call_telemetry_log_append_rotate_read_and_clear() {
        let logs_dir = std::env::temp_dir().join(format!(
            "nt98-telemetry-log-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&logs_dir);

        // Empty read returns 0 lines cleanly.
        let empty = read_call_telemetry_log_in_dir(&logs_dir, Some(10)).unwrap();
        assert!(empty.lines.is_empty());
        assert_eq!(empty.total_bytes, 0);

        // Append initial lines and verify snake_case JSON contract (`ok`, `path`, `total_bytes`).
        let batch1: Vec<String> = (1..=6)
            .map(|i| format!(r#"{{"seq":{i},"event":"rtc_tick","bitrateKbps":12000}}"#))
            .collect();
        let w1 = append_call_telemetry_log_in_dir_with_limit(&logs_dir, &batch1, 256).unwrap();
        assert!(w1.ok);
        assert_eq!(w1.appended_lines, 6);
        assert!(!w1.rotated);
        let w1_json = serde_json::to_value(&w1).unwrap();
        assert_eq!(w1_json.get("ok").and_then(|v| v.as_bool()), Some(true));
        assert!(w1_json.get("total_bytes").is_some());
        assert!(w1_json.get("path").is_some());

        // Second batch exceeds 256-byte rotate limit -> rotates active file to `.prev.jsonl`.
        let batch2: Vec<String> = (7..=10)
            .map(|i| format!(r#"{{"seq":{i},"event":"rtc_tick","bitrateKbps":14000}}"#))
            .collect();
        let w2 = append_call_telemetry_log_in_dir_with_limit(&logs_dir, &batch2, 256).unwrap();
        assert!(w2.ok && w2.rotated);
        assert!(logs_dir.join("nt98-call-telemetry.prev.jsonl").is_file());
        assert!(logs_dir.join("nt98-call-telemetry.jsonl").is_file());

        // Tail read spanning active + rotated `.prev.jsonl` preserves exact chronological order.
        let read6 = read_call_telemetry_log_in_dir(&logs_dir, Some(6)).unwrap();
        assert_eq!(read6.lines.len(), 6);
        assert!(read6.lines[0].contains(r#""seq":5"#));
        assert!(read6.lines[5].contains(r#""seq":10"#));
        assert!(read6.truncated);
        let r_json = serde_json::to_value(&read6).unwrap();
        assert!(r_json.get("total_bytes").is_some());
        assert!(r_json.get("lines").is_some());

        // Clear removes both active and rotated log files.
        assert!(clear_call_telemetry_log_in_dir(&logs_dir).unwrap());
        let after_clear = read_call_telemetry_log_in_dir(&logs_dir, Some(50)).unwrap();
        assert!(after_clear.lines.is_empty());
        assert_eq!(after_clear.total_bytes, 0);

        let _ = std::fs::remove_dir_all(&logs_dir);
    }
}
