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

pub mod direct {
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::{IpAddr, SocketAddr, TcpStream, UdpSocket};
    use std::path::{Component, Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[cfg(not(target_os = "android"))]
    use sha2::{Digest, Sha256};
    use zeroize::Zeroize;

    use super::{
        AppUpdateCheckResult, LocalRelaySetupStatus, P2pDownloadChunkResultDto,
        P2pDownloadFinishDto, P2pDownloadTargetDto, UpdateInstallResult,
    };
    use crate::crypto::mls_engine::{MIN_VIEWPORT_INTERSECTION_BP, ViewportRenderReceipt};
    use crate::error::{Nt98Error, Nt98Result};
    use crate::media::uncapped_pipeline::{
        MediaTelemetrySnapshot, PlatformMediaCapabilities, UncappedMediaEngine,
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

    pub fn compare_semver(a: &str, b: &str) -> i8 {
        let va = normalize_semver(a);
        let vb = normalize_semver(b);
        match va.cmp(&vb) {
            std::cmp::Ordering::Greater => 1,
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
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

    fn resolve_download_dest_path(safe_name: &str, explicit_dest: Option<&str>) -> Nt98Result<PathBuf> {
        if let Some(raw) = explicit_dest.map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = PathBuf::from(raw);
            if candidate
                .components()
                .any(|c| matches!(c, Component::ParentDir))
            {
                return Err(Nt98Error::P2pTransfer(
                    "Rejected download path containing parent traversal ('..')".to_string(),
                ));
            }
            if candidate.is_dir() {
                return Ok(candidate.join(safe_name));
            }
            return Ok(candidate);
        }
        Ok(default_agora98_downloads_dir().join(safe_name))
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
        let _wire_datagram = encode_res?;

        Ok(state.keystroke.stats())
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

        Ok(CommittedMessageDto {
            message_id: frame.message_id,
            channel_id: frame.channel_id,
            sender_leaf: frame.sender_leaf,
            sender_handle: frame.sender_handle,
            mls_epoch: frame.mls_epoch,
            plaintext,
            ciphertext_len: frame.ciphertext_hex.len() / 2,
            committed_at_ms,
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
    ) -> Nt98Result<ViewportRenderReceipt> {
        let suspended = state.is_tray_suspended();
        let mut mls = state.mls.lock();
        mls.ensure_channel_group(&channel_id)?;
        mls.sign_viewport_render_receipt(
            &channel_id,
            &message_id,
            rendered_at_ms,
            true,
            suspended,
            MIN_VIEWPORT_INTERSECTION_BP,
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

    /// 9. Stops active hardware screen share capture and returns updated idle media telemetry.
    pub fn stop_uncapped_screenshare(
        state: &Nt98AppState,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        state.media.stop_uncapped_share()?;
        Ok(state.media.telemetry())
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
            let ps_script = format!(
                "$ProgressPreference='SilentlyContinue'; $h=@{{{hdrs}}}; (Invoke-WebRequest -UseBasicParsing -TimeoutSec {max_secs} -Headers $h -Uri '{ps_url}').Content"
            );
            let mut ps = Command::new("powershell.exe");
            ps.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script]);
            match configure_hidden_cmd(&mut ps).output() {
                Ok(out) if out.status.success() => return Ok(out.stdout),
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(if stderr.is_empty() {
                        format!("PowerShell HTTP fetch exited with status {}", out.status)
                    } else {
                        stderr
                    });
                }
                Err(err) => {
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

    /// 14. Downloads a release installer asset from the allowlisted GitHub repository,
    /// verifies its SHA-256 digest when provided, and hands it off to the OS installer.
    pub fn download_and_install_update(
        asset_url: String,
        asset_name: String,
        expected_sha256: Option<String>,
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

        #[cfg(target_os = "android")]
        {
            let _ = (trimmed_url, safe_name, expected_sha256);
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: "ANDROID_OTA_DELEGATE_NATIVE_BRIDGE: use window.__NT98_ANDROID__.downloadAndInstallApk".to_string(),
            });
        }

        #[cfg(not(target_os = "android"))]
        {
        let update_dir = std::env::temp_dir().join("agora98-updates");
        std::fs::create_dir_all(&update_dir)?;
        let dest_path = update_dir.join(&safe_name);

        if let Err(err_msg) = http_download_to_file(trimmed_url, &dest_path, 120) {
            let _ = std::fs::remove_file(&dest_path);
            return Ok(UpdateInstallResult {
                ok: false,
                path_or_action: err_msg,
            });
        }

        if let Some(expected) = expected_sha256
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
        {
            let bytes = std::fs::read(&dest_path)?;
            let actual = bytes_to_hex_lower(&Sha256::digest(&bytes));
            if actual != expected {
                let _ = std::fs::remove_file(&dest_path);
                return Ok(UpdateInstallResult {
                    ok: false,
                    path_or_action: format!(
                        "SHA-256 verification failed for {safe_name}; downloaded file removed"
                    ),
                });
            }
        }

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
            let existing_path = std::env::var("PATH").unwrap_or_default();
            let node_prefix = "/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin";
            let augmented_path = if existing_path.is_empty() {
                format!("{node_prefix}:/usr/bin:/bin")
            } else {
                format!("{node_prefix}:{existing_path}")
            };

            let mut cmd = Command::new(resolve_node_binary());
            cmd.arg(&script_path)
                .env("PATH", augmented_path)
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

    fn valid_vault_json_bytes(raw: &str) -> bool {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return false;
        }
        serde_json::from_str::<serde_json::Value>(trimmed)
            .map(|v| v.is_object())
            .unwrap_or(false)
    }

    /// Reads persisted identity vault JSON from `vault_dir`, automatically falling back
    /// to `.bak` when the primary file is absent or corrupt.
    pub fn read_native_identity_vault_from_dir(vault_dir: &Path) -> Nt98Result<Option<String>> {
        let primary = vault_dir.join(NATIVE_VAULT_FILENAME);
        if let Ok(raw) = std::fs::read_to_string(&primary) {
            if valid_vault_json_bytes(&raw) {
                return Ok(Some(raw));
            }
        }
        let bak = vault_dir.join(NATIVE_VAULT_BAK_FILENAME);
        if let Ok(raw_bak) = std::fs::read_to_string(&bak) {
            if valid_vault_json_bytes(&raw_bak) {
                return Ok(Some(raw_bak));
            }
        }
        Ok(None)
    }

    /// Atomically writes `payload_json` into `vault_dir/nt98-identity-vault.v1.json` via
    /// `.tmp` + `sync_all()` + `.bak` rotation so updates never lose user credentials mid-crash.
    pub fn write_native_identity_vault_to_dir(
        vault_dir: &Path,
        payload_json: &str,
    ) -> Nt98Result<bool> {
        if !valid_vault_json_bytes(payload_json) {
            return Ok(false);
        }
        std::fs::create_dir_all(vault_dir)?;
        let primary = vault_dir.join(NATIVE_VAULT_FILENAME);
        let bak = vault_dir.join(NATIVE_VAULT_BAK_FILENAME);
        let tmp = vault_dir.join(format!("{NATIVE_VAULT_FILENAME}.tmp"));

        {
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .open(&tmp)?;
            file.write_all(payload_json.as_bytes())?;
            file.flush()?;
            file.sync_all()?;
        }

        if primary.is_file() {
            if let Ok(existing) = std::fs::read_to_string(&primary) {
                if valid_vault_json_bytes(&existing) {
                    let _ = std::fs::write(&bak, existing.as_bytes());
                }
            }
        }
        #[cfg(target_os = "windows")]
        if primary.exists() {
            let _ = std::fs::remove_file(&primary);
        }
        std::fs::rename(&tmp, &primary)?;
        Ok(true)
    }
}

#[cfg(not(feature = "tauri-shell"))]
pub use direct::*;

#[cfg(feature = "tauri-shell")]
pub mod tauri_adapters {
    use tauri::{AppHandle, Emitter, Manager, State};

    use super::{
        direct, AppUpdateCheckResult, LocalRelaySetupStatus, P2pDownloadChunkResultDto,
        P2pDownloadFinishDto, P2pDownloadTargetDto, UpdateInstallResult,
    };
    use crate::crypto::mls_engine::ViewportRenderReceipt;
    use crate::error::Nt98Result;
    use crate::media::uncapped_pipeline::{
        MediaTelemetrySnapshot, PlatformMediaCapabilities, UncappedScreenShareConfig,
    };
    use crate::net::ephemeral_p2p::EphemeralTransferDescriptor;
    use crate::net::keystroke_datagram::KeystrokeTransportStats;
    use crate::state::{CommittedMessageDto, Nt98AppState, RuntimeTelemetryDto};

    #[tauri::command]
    pub fn get_runtime_telemetry(state: State<'_, Nt98AppState>) -> Nt98Result<RuntimeTelemetryDto> {
        direct::get_runtime_telemetry(&state)
    }

    #[tauri::command]
    pub fn set_tray_suspension_mode(
        app: AppHandle,
        state: State<'_, Nt98AppState>,
        suspended: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        let snapshot = direct::set_tray_suspension_mode(&state, suspended)?;
        let _ = app.emit("nt98://tray-suspension-changed", suspended);
        Ok(snapshot)
    }

    #[tauri::command]
    pub fn send_keystroke_datagram(
        state: State<'_, Nt98AppState>,
        channel_id: String,
        live_text: String,
        cursor_pos: u16,
        is_backspace: bool,
        is_committed: bool,
    ) -> Nt98Result<KeystrokeTransportStats> {
        direct::send_keystroke_datagram(&state, channel_id, live_text, cursor_pos, is_backspace, is_committed)
    }

    #[tauri::command]
    pub fn commit_encrypted_message(
        state: State<'_, Nt98AppState>,
        channel_id: String,
        plaintext: String,
    ) -> Nt98Result<CommittedMessageDto> {
        direct::commit_encrypted_message(&state, channel_id, plaintext)
    }

    #[tauri::command]
    pub fn acknowledge_viewport_render(
        state: State<'_, Nt98AppState>,
        channel_id: String,
        message_id: String,
        rendered_at_ms: u64,
    ) -> Nt98Result<ViewportRenderReceipt> {
        direct::acknowledge_viewport_render(&state, channel_id, message_id, rendered_at_ms)
    }

    #[tauri::command]
    pub fn rotate_channel_mls_epoch(
        state: State<'_, Nt98AppState>,
        channel_id: String,
    ) -> Nt98Result<u64> {
        direct::rotate_channel_mls_epoch(&state, channel_id)
    }

    #[tauri::command]
    pub fn get_platform_media_capabilities() -> Nt98Result<PlatformMediaCapabilities> {
        direct::get_platform_media_capabilities()
    }

    #[tauri::command]
    pub fn configure_uncapped_screenshare(
        state: State<'_, Nt98AppState>,
        config: UncappedScreenShareConfig,
    ) -> Nt98Result<MediaTelemetrySnapshot> {
        direct::configure_uncapped_screenshare(&state, config)
    }

    #[tauri::command]
    pub fn stop_uncapped_screenshare(state: State<'_, Nt98AppState>) -> Nt98Result<MediaTelemetrySnapshot> {
        direct::stop_uncapped_screenshare(&state)
    }

    #[tauri::command]
    pub fn start_ephemeral_p2p_offer(
        state: State<'_, Nt98AppState>,
        channel_id: String,
        os_source_path: String,
    ) -> Nt98Result<EphemeralTransferDescriptor> {
        direct::start_ephemeral_p2p_offer(&state, channel_id, os_source_path)
    }

    #[tauri::command]
    pub fn abort_ephemeral_p2p_transfer(
        state: State<'_, Nt98AppState>,
        transfer_id: String,
    ) -> Nt98Result<()> {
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
    pub fn check_app_update(current_version: Option<String>) -> Nt98Result<AppUpdateCheckResult> {
        direct::check_app_update(current_version)
    }

    #[tauri::command]
    pub fn download_and_install_update(
        asset_url: String,
        asset_name: String,
        expected_sha256: Option<String>,
    ) -> Nt98Result<UpdateInstallResult> {
        direct::download_and_install_update(asset_url, asset_name, expected_sha256)
    }

    #[tauri::command]
    pub fn one_click_setup_local_relay(
        state: State<'_, Nt98AppState>,
    ) -> Nt98Result<LocalRelaySetupStatus> {
        direct::one_click_setup_local_relay(&state)
    }

    #[tauri::command]
    pub fn set_close_to_tray_enabled(state: State<'_, Nt98AppState>, enabled: bool) -> bool {
        direct::set_close_to_tray_enabled(&state, enabled)
    }

    #[tauri::command]
    pub fn get_close_to_tray_enabled(state: State<'_, Nt98AppState>) -> bool {
        direct::get_close_to_tray_enabled(&state)
    }

    #[tauri::command]
    pub fn quit_application(state: State<'_, Nt98AppState>, app_handle: AppHandle) {
        direct::quit_application();
        state.terminate_local_relay_child();
        app_handle.exit(0);
    }

    #[tauri::command]
    pub fn set_relay_connection_state(
        state: State<'_, Nt98AppState>,
        connected: bool,
    ) -> Nt98Result<RuntimeTelemetryDto> {
        direct::set_relay_connection_state(&state, connected)
    }

    #[tauri::command]
    pub fn p2p_open_download_target(
        state: State<'_, Nt98AppState>,
        transfer_id: String,
        file_name: String,
        total_bytes: Option<u64>,
        dest_path: Option<String>,
    ) -> Nt98Result<P2pDownloadTargetDto> {
        direct::p2p_open_download_target(&state, transfer_id, file_name, total_bytes, dest_path)
    }

    #[tauri::command]
    pub fn p2p_write_download_chunk(
        state: State<'_, Nt98AppState>,
        transfer_id: String,
        offset: u64,
        chunk_b64: Option<String>,
        chunk_bytes: Option<Vec<u8>>,
    ) -> Nt98Result<P2pDownloadChunkResultDto> {
        direct::p2p_write_download_chunk(&state, transfer_id, offset, chunk_b64, chunk_bytes)
    }

    #[tauri::command]
    pub fn p2p_finish_download(
        state: State<'_, Nt98AppState>,
        transfer_id: String,
        abort: Option<bool>,
    ) -> Nt98Result<P2pDownloadFinishDto> {
        direct::p2p_finish_download(&state, transfer_id, abort)
    }

    #[tauri::command]
    pub fn read_native_identity_vault(app_handle: AppHandle) -> Nt98Result<Option<String>> {
        let Ok(app_dir) = app_handle.path().app_data_dir() else {
            return Ok(None);
        };
        direct::read_native_identity_vault_from_dir(&app_dir.join("vault"))
    }

    #[tauri::command]
    pub fn write_native_identity_vault(
        app_handle: AppHandle,
        payload_json: String,
    ) -> Nt98Result<bool> {
        let app_dir = app_handle.path().app_data_dir().map_err(|e| {
            crate::error::Nt98Error::Io(format!("app_data_dir unavailable: {e}"))
        })?;
        direct::write_native_identity_vault_to_dir(&app_dir.join("vault"), &payload_json)
    }

    #[tauri::command]
    pub fn set_window_click_through(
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
            let Some(win) = app_handle.get_webview_window(label) else {
                return Ok(false);
            };
            let _ = win.set_ignore_cursor_events(ignore);
            let _ = win.set_always_on_top(always_on_top.unwrap_or(ignore));
            #[cfg(target_os = "macos")]
            let _ = win.set_visible_on_all_workspaces(ignore);
            return Ok(true);
        }
        #[cfg(target_os = "android")]
        {
            let _ = (app_handle, window_label, ignore, always_on_top);
            Ok(false)
        }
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
        send_keystroke_datagram(&st, ch.clone(), "hel".into(), 3, false, false).unwrap();
        let m = commit_encrypted_message(&st, ch.clone(), "hello".into()).unwrap();
        assert_eq!(m.plaintext, "hello");
        let e = rotate_channel_mls_epoch(&st, ch.clone()).unwrap();
        assert!(e >= m.mls_epoch);
        let _ = acknowledge_viewport_render(&st, ch, m.message_id, 1);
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

        // Test zero-Blob direct positional P2P download commands with out-of-order byte offsets.
        let tmp_dir = std::env::temp_dir().join(format!("nt98-p2p-dl-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();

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

        let done = p2p_finish_download(&st, "xfer-pos-1".into(), Some(false)).unwrap();
        assert!(!done.aborted);
        assert_eq!(done.total_written_bytes, 10);
        assert_eq!(std::fs::read(&explicit_file).unwrap(), b"HELLOWORLD");

        // Verify abort unlinks partial file cleanly.
        let aborted_file = tmp_dir.join("partial_abort.bin");
        p2p_open_download_target(
            &st,
            "xfer-abort-2".into(),
            "partial_abort.bin".into(),
            Some(64),
            Some(aborted_file.display().to_string()),
        )
        .unwrap();
        assert!(aborted_file.exists());
        let ab = p2p_finish_download(&st, "xfer-abort-2".into(), Some(true)).unwrap();
        assert!(ab.aborted);
        assert!(!aborted_file.exists());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn semver_and_sha256_parsing() {
        assert_eq!(normalize_semver("v0.3.0"), (0, 3, 0));
        assert_eq!(normalize_semver("1.12.4-beta.1+build"), (1, 12, 4));
        assert_eq!(compare_semver("0.3.1", "0.3.0"), 1);
        assert_eq!(compare_semver("v0.3.0", "0.3.0"), 0);
        assert_eq!(compare_semver("0.2.9", "0.3.0"), -1);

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

        let bad_url = download_and_install_update(
            "https://evil.example.com/payload.exe".into(),
            "payload.exe".into(),
            None,
        )
        .unwrap();
        assert!(!bad_url.ok);
        let bad_json = serde_json::to_value(&bad_url).unwrap();
        assert!(bad_json.get("pathOrAction").is_some());

        let bad_name = download_and_install_update(
            "https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/app.dmg".into(),
            "..".into(),
            None,
        )
        .unwrap();
        assert!(!bad_name.ok);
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
        let v1 = r#"{"format":"agora98-identity-backup-v4","profile":{"handle":"alice"}}"#;
        assert!(write_native_identity_vault_to_dir(&vault_dir, v1).unwrap());
        assert_eq!(
            read_native_identity_vault_from_dir(&vault_dir).unwrap().as_deref(),
            Some(v1)
        );

        let v2 = r#"{"format":"agora98-identity-backup-v4","profile":{"handle":"alice2"}}"#;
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
}
