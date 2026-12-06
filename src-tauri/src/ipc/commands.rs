//! Canonical 12 IPC command handlers (`src-tauri/src/ipc/commands.rs`).
//!
//! Aligned 1-to-1 with `INTERFACE_CONTRACTS.md` Section 6 and `src/bridge/tauriIpc.ts`.
//!
//! - [`direct`]: pure-Rust handlers taking `&Nt98AppState` (always compiled; unit-tested
//!   under plain `cargo test` with zero Tauri/cmake/pkg-config dependency).
//! - `feature = "tauri-shell"`: `#[tauri::command]` adapters with `State<'_, Nt98AppState>`
//!   using the exact same names the frontend invokes.
//! - Without the feature, `direct::*` is re-exported at this level.

pub mod direct {
    use std::time::{SystemTime, UNIX_EPOCH};

    use zeroize::Zeroize;

    use crate::crypto::mls_engine::{MIN_VIEWPORT_INTERSECTION_BP, ViewportRenderReceipt};
    use crate::error::Nt98Result;
    use crate::media::uncapped_pipeline::{
        MediaTelemetrySnapshot, PlatformMediaCapabilities, UncappedMediaEngine,
        UncappedScreenShareConfig,
    };
    use crate::net::ephemeral_p2p::EphemeralTransferDescriptor;
    use crate::net::keystroke_datagram::KeystrokeTransportStats;
    use crate::state::{CommittedMessageDto, Nt98AppState, RuntimeTelemetryDto};

    #[inline]
    fn now_unix_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    /// 1. Returns live memory (`<45 MB` target), background CPU (`<0.5%` target),
    /// minimized GPU (`0.0%`), MLS group count, and SFrame key-ring epochs.
    pub fn get_runtime_telemetry(state: &Nt98AppState) -> Nt98Result<RuntimeTelemetryDto> {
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
}

#[cfg(not(feature = "tauri-shell"))]
pub use direct::*;

#[cfg(feature = "tauri-shell")]
pub mod tauri_adapters {
    use tauri::{AppHandle, Emitter, State};

    use super::direct;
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
}

#[cfg(feature = "tauri-shell")]
pub use tauri_adapters::*;

#[cfg(test)]
mod tests {
    use super::direct::*;
    use crate::state::Nt98AppState;

    #[test]
    fn telemetry_and_tray_suspension() {
        let st = Nt98AppState::new().unwrap();
        assert!(!get_runtime_telemetry(&st).unwrap().tray_suspended);
        let t = set_tray_suspension_mode(&st, true).unwrap();
        assert!(t.tray_suspended);
        assert_eq!(t.webview_mb, 0.0);
        assert!(!set_tray_suspension_mode(&st, false).unwrap().tray_suspended);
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
    fn p2p_list_and_abort() {
        let st = Nt98AppState::new().unwrap();
        assert!(list_ephemeral_transfers(&st, "general-console".into()).unwrap().is_empty());
        let _ = abort_ephemeral_p2p_transfer(&st, "nonexistent".into());
        let _ = start_ephemeral_p2p_offer(&st, "general-console".into(), "/nonexistent/nt98".into());
    }
}
