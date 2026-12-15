//! NT98 (`nt98-console`) — Zero-Trust E2EE Console & Voice Core Library.
//!
//! Targets **Windows, macOS, Linux, and Android** exclusively.
//! Combines IETF MLS (RFC 9420), SFrame (RFC 9605), unreliable `KeystrokeDatagramV1`
//! live previews, zero-cache 100GB+ P2P Bao streaming, and uncapped hardware AV1/HEVC/VP9
//! media capture within a `<45 MB` RAM / `<0.5%` CPU gaming resource envelope.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

#[cfg(any(target_os = "tvos", target_os = "watchos", target_os = "visionos"))]
compile_error!("NT98 explicitly excludes Apple embedded targets; supported targets are Windows, macOS, Linux, and Android only.");

pub mod crypto;
pub mod error;
pub mod ipc;
pub mod media;
pub mod net;
pub mod state;

#[cfg(all(feature = "tauri-shell", not(target_os = "android")))]
use tauri::Emitter;
#[cfg(feature = "tauri-shell")]
use tauri::{Manager, RunEvent, WindowEvent};

#[cfg(feature = "tauri-shell")]
use crate::ipc::commands::tauri_adapters::{
    abort_ephemeral_p2p_transfer, acknowledge_viewport_render, append_call_telemetry_log,
    capture_native_target_thumbnail_bin, check_app_update, clear_call_telemetry_log,
    commit_encrypted_message, configure_uncapped_screenshare, download_and_install_update,
    get_close_to_tray_enabled, get_hardware_eco_profile, get_platform_media_capabilities,
    get_runtime_telemetry, list_ephemeral_transfers, list_native_capture_targets,
    one_click_setup_local_relay, p2p_finish_download, p2p_open_download_target,
    p2p_write_download_chunk, poll_native_audio_packet_bin, poll_native_capture_frame_bin,
    poll_native_capture_packet, quit_application, read_call_telemetry_log,
    read_native_identity_vault, rotate_channel_mls_epoch, send_keystroke_datagram,
    set_close_to_tray_enabled, set_relay_connection_state, set_tray_suspension_mode,
    set_window_click_through, start_ephemeral_p2p_offer, start_native_capture_session,
    stop_all_native_capture_sessions, stop_native_capture_session, stop_uncapped_screenshare,
    write_native_identity_vault,
};
#[cfg(feature = "tauri-shell")]
use crate::state::Nt98AppState;

/// Configures the desktop Gaming System Tray (`windows`, `macos`, `linux`) on the single
/// `"nt98-gaming-tray"` icon declared in `tauri.conf.json` so closing or minimizing the console
/// window suspends/hides the WebView (`0.0%` GPU) while keeping active E2EE transports alive.
#[cfg(all(feature = "tauri-shell", not(target_os = "android")))]
fn setup_desktop_gaming_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let restore_item = MenuItem::with_id(
        app,
        "restore_console",
        "Restore NT98 Console",
        true,
        None::<&str>,
    )?;
    let suspend_item = MenuItem::with_id(
        app,
        "suspend_gaming",
        "Suspend WebView (Gaming Mode <22 MB RAM)",
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(
        app,
        "quit_nt98",
        "Disconnect & Exit NT98",
        true,
        None::<&str>,
    )?;

    let menu = Menu::with_items(app, &[&restore_item, &suspend_item, &quit_item])?;

    let handle_menu_event = |app_handle: &tauri::AppHandle, event: tauri::menu::MenuEvent| match event.id().as_ref() {
        "restore_console" => {
            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                state.set_tray_suspended(false);
            }
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = app_handle.emit("nt98://tray-suspension-changed", false);
        }
        "suspend_gaming" => {
            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                state.set_tray_suspended(true);
            }
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.hide();
            }
            let _ = app_handle.emit("nt98://tray-suspension-changed", true);
        }
        "quit_nt98" => {
            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                state.stop_all_native_capture_sessions();
                state.terminate_local_relay_child();
            }
            app_handle.exit(0);
        }
        _ => {}
    };

    let handle_tray_click = |tray_icon: &tauri::tray::TrayIcon, event: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            let app_handle = tray_icon.app_handle();
            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                state.set_tray_suspended(false);
            }
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = app_handle.emit("nt98://tray-suspension-changed", false);
        }
    };

    // Attach directly to the `nt98-gaming-tray` icon created by `tauri.conf.json` so we never
    // spawn a duplicate iconless tray entry in the macOS menu bar / Windows notification area.
    if let Some(existing_tray) = app.tray_by_id("nt98-gaming-tray") {
        existing_tray.set_menu(Some(menu))?;
        let _ = existing_tray.set_show_menu_on_left_click(false);
        let _ = existing_tray.set_tooltip(Some(
            "NT98 Console — Zero-Trust E2EE (Gaming Low-Power Ready)",
        ));
        existing_tray.on_menu_event(handle_menu_event);
        existing_tray.on_tray_icon_event(handle_tray_click);
    } else {
        let mut builder = TrayIconBuilder::with_id("nt98-gaming-tray")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .tooltip("NT98 Console — Zero-Trust E2EE (Gaming Low-Power Ready)")
            .on_menu_event(handle_menu_event)
            .on_tray_icon_event(handle_tray_click);
        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
        let _tray = builder.build(app)?;
    }

    Ok(())
}

/// Required WebView2 GPU hardware encoding & autoplay arguments applied uniformly across main
/// and popout Windows WebView2 environments before WebView2 initialization.
#[cfg(all(feature = "tauri-shell", target_os = "windows"))]
const NT98_WEBVIEW2_BROWSER_ARGS: &str = "--autoplay-policy=no-user-gesture-required --enable-gpu-rasterization --enable-zero-copy --ignore-gpu-blocklist --disable-background-timer-throttling --disable-renderer-backgrounding --enable-features=MediaFoundationD3D11VideoCapture,PlatformHEVCEncoderSupport,WebRtcAllowH265Send,WebRtcAllowH265Receive";

#[cfg(all(feature = "tauri-shell", target_os = "windows"))]
fn configure_windows_webview2_gpu_env() {
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    let trimmed = existing.trim();
    if trimmed.is_empty() {
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            NT98_WEBVIEW2_BROWSER_ARGS,
        );
        return;
    }
    let mut merged = trimmed.to_string();
    for flag in NT98_WEBVIEW2_BROWSER_ARGS.split_whitespace() {
        if !merged.split_whitespace().any(|tok| tok == flag) {
            merged.push(' ');
            merged.push_str(flag);
        }
    }
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
}

/// Safely reinforces `WKAudiovisualMediaTypeNone` (`0`) and unlocks 120Hz ProMotion
/// (`PreferPageRenderingUpdatesNear60FPSEnabled = false`) on macOS `WKWebView.configuration`
/// guarded by `respondsToSelector:` so gestureless WebRTC autoplay never blocks and 120Hz
/// streams render/capture at full 120fps on main and popout windows.
#[cfg(all(feature = "tauri-shell", target_os = "macos"))]
fn configure_macos_wkwebview_autoplay(webview: &tauri::Webview) {
    use core::ffi::{c_char, c_void};

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    let _ = webview.with_webview(|platform_wv| {
        let wk_webview = platform_wv.inner();
        if wk_webview.is_null() {
            return;
        }
        type FnResponds = unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i8;
        type FnMsgSendObj = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
        type FnMsgSendUsize = unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize;
        type FnMsgSendObjAt = unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void;
        type FnMsgSendCStr = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *const c_char;
        type FnMsgSendSetUsize = unsafe extern "C" fn(*mut c_void, *mut c_void, usize);
        type FnMsgSendSetFeat = unsafe extern "C" fn(*mut c_void, *mut c_void, i8, *mut c_void);

        // SAFETY: Every message send is guarded by null checks and `respondsToSelector:`.
        unsafe {
            let msg_responds: FnResponds = core::mem::transmute(objc_msgSend as *const ());
            let msg_obj: FnMsgSendObj = core::mem::transmute(objc_msgSend as *const ());
            let msg_usize: FnMsgSendUsize = core::mem::transmute(objc_msgSend as *const ());
            let msg_obj_at: FnMsgSendObjAt = core::mem::transmute(objc_msgSend as *const ());
            let msg_cstr: FnMsgSendCStr = core::mem::transmute(objc_msgSend as *const ());
            let msg_set_usize: FnMsgSendSetUsize = core::mem::transmute(objc_msgSend as *const ());
            let msg_set_feat: FnMsgSendSetFeat = core::mem::transmute(objc_msgSend as *const ());

            let sel_responds = sel_registerName(b"respondsToSelector:\0".as_ptr() as *const c_char);
            let sel_config = sel_registerName(b"configuration\0".as_ptr() as *const c_char);
            let sel_set_media = sel_registerName(
                b"setMediaTypesRequiringUserActionForPlayback:\0".as_ptr() as *const c_char,
            );
            if msg_responds(wk_webview, sel_responds, sel_config) == 0 {
                return;
            }
            let cfg = msg_obj(wk_webview, sel_config);
            if cfg.is_null() {
                return;
            }
            if msg_responds(cfg, sel_responds, sel_set_media) != 0 {
                // WKAudiovisualMediaTypeNone = 0
                msg_set_usize(cfg, sel_set_media, 0);
            }

            // Unlock 120Hz ProMotion on WKPreferences (`PreferPageRenderingUpdatesNear60FPSEnabled = NO`)
            let sel_prefs = sel_registerName(b"preferences\0".as_ptr() as *const c_char);
            let sel_set_feat =
                sel_registerName(b"_setEnabled:forFeature:\0".as_ptr() as *const c_char);
            let sel_features = sel_registerName(b"_features\0".as_ptr() as *const c_char);
            let sel_count = sel_registerName(b"count\0".as_ptr() as *const c_char);
            let sel_obj_at = sel_registerName(b"objectAtIndex:\0".as_ptr() as *const c_char);
            let sel_key = sel_registerName(b"key\0".as_ptr() as *const c_char);
            let sel_utf8 = sel_registerName(b"UTF8String\0".as_ptr() as *const c_char);
            let wk_prefs_cls = objc_getClass(b"WKPreferences\0".as_ptr() as *const c_char);

            if !wk_prefs_cls.is_null()
                && msg_responds(cfg, sel_responds, sel_prefs) != 0
                && msg_responds(wk_prefs_cls, sel_responds, sel_features) != 0
            {
                let prefs = msg_obj(cfg, sel_prefs);
                if !prefs.is_null() && msg_responds(prefs, sel_responds, sel_set_feat) != 0 {
                    let feats = msg_obj(wk_prefs_cls, sel_features);
                    if !feats.is_null()
                        && msg_responds(feats, sel_responds, sel_count) != 0
                        && msg_responds(feats, sel_responds, sel_obj_at) != 0
                    {
                        let n = msg_usize(feats, sel_count);
                        for idx in 0..n {
                            let feat = msg_obj_at(feats, sel_obj_at, idx);
                            if feat.is_null() || msg_responds(feat, sel_responds, sel_key) == 0 {
                                continue;
                            }
                            let key_ns = msg_obj(feat, sel_key);
                            if key_ns.is_null() || msg_responds(key_ns, sel_responds, sel_utf8) == 0
                            {
                                continue;
                            }
                            let c_ptr = msg_cstr(key_ns, sel_utf8);
                            if !c_ptr.is_null()
                                && core::ffi::CStr::from_ptr(c_ptr).to_bytes()
                                    == b"PreferPageRenderingUpdatesNear60FPSEnabled"
                            {
                                msg_set_feat(prefs, sel_set_feat, 0, feat);
                            }
                        }
                    }
                }
            }
        }
    });
}

/// Entrypoint invoked by `src-tauri/src/main.rs` (desktop) and Android JNI glue.
#[cfg(feature = "tauri-shell")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    configure_windows_webview2_gpu_env();

    let app_state = Nt98AppState::new().expect("Failed to initialize NT98 zero-trust core state");

    let app = tauri::Builder::default()
        .manage(app_state)
        .on_page_load(|webview, _payload| {
            #[cfg(target_os = "macos")]
            configure_macos_wkwebview_autoplay(webview);
            #[cfg(not(target_os = "macos"))]
            let _ = webview;
        })
        .setup(|app| {
            #[cfg(not(target_os = "android"))]
            {
                #[cfg(target_os = "linux")]
                if let Err(err) = setup_desktop_gaming_tray(app) {
                    eprintln!("[nt98] non-fatal Linux tray init failure: {err}");
                }
                #[cfg(not(target_os = "linux"))]
                setup_desktop_gaming_tray(app)?;
                if let Some(main_win) = app.get_webview_window("main") {
                    const DESKTOP_MIN_W: f64 = 960.0;
                    const DESKTOP_MIN_H: f64 = 600.0;
                    let _ = main_win.set_min_size(Some(tauri::LogicalSize::new(
                        DESKTOP_MIN_W,
                        DESKTOP_MIN_H,
                    )));
                    if let (Ok(phys_size), Ok(scale)) =
                        (main_win.inner_size(), main_win.scale_factor())
                    {
                        let log_size = phys_size.to_logical::<f64>(scale);
                        if log_size.width < DESKTOP_MIN_W || log_size.height < DESKTOP_MIN_H {
                            let _ = main_win.set_size(tauri::LogicalSize::new(
                                log_size.width.max(DESKTOP_MIN_W),
                                log_size.height.max(DESKTOP_MIN_H),
                            ));
                        }
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.set_decorations(true);
                let _ = main_win.set_title_bar_style(tauri::TitleBarStyle::Overlay);
                let _ = main_win.set_title("");
                let _ = main_win.set_shadow(true);
                configure_macos_wkwebview_autoplay(main_win.as_ref());
            }
            #[cfg(target_os = "android")]
            let _ = app;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                #[cfg(not(target_os = "android"))]
                {
                    // Pop-out OS windows (`window.label() != "main"`) close normally without
                    // hiding the main window to tray or terminating the application.
                    if window.label() == "main" {
                        let app_handle = window.app_handle();
                        let close_to_tray = app_handle
                            .try_state::<Nt98AppState>()
                            .map(|s| s.is_close_to_tray_enabled())
                            .unwrap_or(false);
                        if close_to_tray {
                            api.prevent_close();
                            let _ = window.hide();
                            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                                state.set_tray_suspended(true);
                            }
                            let _ = app_handle.emit("nt98://tray-suspension-changed", true);
                        } else {
                            app_handle.exit(0);
                        }
                    }
                }
                #[cfg(target_os = "android")]
                let _ = (window, api);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_telemetry,
            set_tray_suspension_mode,
            send_keystroke_datagram,
            commit_encrypted_message,
            acknowledge_viewport_render,
            rotate_channel_mls_epoch,
            get_platform_media_capabilities,
            configure_uncapped_screenshare,
            stop_uncapped_screenshare,
            list_native_capture_targets,
            start_native_capture_session,
            poll_native_capture_packet,
            poll_native_capture_frame_bin,
            poll_native_audio_packet_bin,
            stop_native_capture_session,
            stop_all_native_capture_sessions,
            capture_native_target_thumbnail_bin,
            get_hardware_eco_profile,
            start_ephemeral_p2p_offer,
            abort_ephemeral_p2p_transfer,
            list_ephemeral_transfers,
            check_app_update,
            download_and_install_update,
            one_click_setup_local_relay,
            set_close_to_tray_enabled,
            get_close_to_tray_enabled,
            quit_application,
            set_relay_connection_state,
            p2p_open_download_target,
            p2p_write_download_chunk,
            p2p_finish_download,
            read_native_identity_vault,
            write_native_identity_vault,
            set_window_click_through,
            append_call_telemetry_log,
            read_call_telemetry_log,
            clear_call_telemetry_log,
        ])
        .build(tauri::generate_context!())
        .expect("Fatal error while building NT98 Tauri v2 application");

    app.run(|app_handle, event| match event {
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                state.stop_all_native_capture_sessions();
                state.terminate_local_relay_child();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                if let Some(state) = app_handle.try_state::<Nt98AppState>() {
                    state.set_tray_suspended(false);
                }
                if let Some(win) = app_handle.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
                let _ = app_handle.emit("nt98://tray-suspension-changed", false);
            }
        }
        _ => {}
    });
}

/// Android JNI bridge for `io.nt98.console.Nt98VoiceForegroundService`
/// (`nativeOnServiceStarted` / `nativeOnServiceStopped`, plus legacy `dev.nt98.console` aliases).
/// Records foreground-service status into [`FGS_STATUS`]; `get_runtime_telemetry()` folds it into
/// [`Nt98AppState`] via [`take_android_fgs_status`].
#[cfg(target_os = "android")]
pub mod android_jni {
    use core::ffi::c_void;
    use parking_lot::Mutex;

    pub static FGS_STATUS: Mutex<Option<(bool, bool, f32)>> = Mutex::new(None);

    #[inline]
    fn record_started(screen_off: u8, pss_mb: f32) {
        *FGS_STATUS.lock() = Some((true, screen_off != 0, pss_mb));
    }

    #[inline]
    fn record_stopped() {
        *FGS_STATUS.lock() = Some((false, false, 0.0));
    }

    #[no_mangle]
    pub extern "system" fn Java_io_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStarted(
        _env: *mut c_void,
        _this: *mut c_void,
        screen_off: u8,
        pss_mb: f32,
    ) {
        record_started(screen_off, pss_mb);
    }

    #[no_mangle]
    pub extern "system" fn Java_io_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStopped(
        _env: *mut c_void,
        _this: *mut c_void,
    ) {
        record_stopped();
    }

    #[no_mangle]
    pub extern "system" fn Java_dev_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStarted(
        _env: *mut c_void,
        _this: *mut c_void,
        screen_off: u8,
        pss_mb: f32,
    ) {
        record_started(screen_off, pss_mb);
    }

    #[no_mangle]
    pub extern "system" fn Java_dev_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStopped(
        _env: *mut c_void,
        _this: *mut c_void,
    ) {
        record_stopped();
    }

    /// Returns the latest `(running, screen_off, pss_mb)` reported by the service.
    pub fn take_android_fgs_status() -> Option<(bool, bool, f32)> {
        FGS_STATUS.lock().take()
    }
}
