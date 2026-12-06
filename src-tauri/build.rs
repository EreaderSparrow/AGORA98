//! NT98 (`nt98-console`) Tauri v2 build script.
//!
//! Enforces the strict non-iOS target mandate at both host compile-time and
//! cross-compilation target resolution (`CARGO_CFG_TARGET_OS`).

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

#[cfg(any(target_os = "tvos", target_os = "watchos", target_os = "visionos"))]
compile_error!("NT98 explicitly excludes Apple mobile/embedded targets; supported targets are Windows, macOS, Linux, and Android only.");

fn main() {
    println!("cargo:rerun-if-env-changed=CARGO_CFG_TARGET_OS");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    match target_os.as_str() {
        "ios" | "tvos" | "watchos" | "visionos" => {
            panic!(
                "NT98 build aborted: target_os `{target_os}` is explicitly unsupported. \
                 NT98 targets Windows, macOS, Linux, and Android exclusively."
            );
        }
        "windows" | "macos" | "linux" | "android" | "" => {}
        other => {
            println!(
                "cargo:warning=NT98 unverified target_os `{other}`; officially supported targets are windows, macos, linux, android."
            );
        }
    }

    #[cfg(feature = "tauri-shell")]
    tauri_build::build();
}
