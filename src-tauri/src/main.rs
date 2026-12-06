// Prevents an extra Win32 console host window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

#[cfg(feature = "tauri-shell")]
fn main() {
    nt98_console_lib::run();
}

/// Headless (no `tauri-shell`) build: pure-Rust core only, used by `cargo test --workspace`.
#[cfg(not(feature = "tauri-shell"))]
fn main() {
    let state = nt98_console_lib::state::Nt98AppState::new().expect("NT98 core init");
    let t = state.runtime_telemetry();
    println!("nt98-console headless core ready (platform={}, rss={} MB); enable `--features tauri-shell` for the GUI.", t.platform, t.rss_memory_mb);
}
