//! NT98 Uncapped Zero-Copy Hardware Media Pipeline & Lock-Free Real-Time Audio DSP.
//!
//! Architectural guarantees:
//! - **Strict Non-iOS Gating**: Targets Windows, macOS, Linux, and Android exclusively;
//!   `ios` fails at compile time via `compile_error!`.
//! - **Zero-Tiering Uncapped Video (`uncapped_pipeline`)**: Native 1080p, 1440p, UWQHD,
//!   4K, and custom resolutions up to 240+ FPS / uncapped VRR using direct GPU capture
//!   and hardware AV1 / HEVC / VP9 encoders (NVENC/AMF/QSV, VideoToolbox, VAAPI/Vulkan
//!   Video, Android MediaCodec) encrypted end-to-end with RFC 9605 SFrame.
//! - **Per-OS Zero-Copy Backends**: every backend module is a *portable planner* (pure Rust
//!   descriptors, rate-control / chroma planners, audio-isolation filters) that compiles and
//!   passes unit tests on ALL four supported operating systems; raw OS probes live behind
//!   `#[cfg(target_os = ...)]` inside each module's `native` submodule:
//!   - `windows_dxgi_wasapi`: DXGI Output Duplication / `Windows.Graphics.Capture`
//!     `ID3D11Texture2D` -> NVENC SDK 12+ / AMF / QSV + WASAPI process loopback.
//!   - `macos_sckit`: ScreenCaptureKit `SCStream` `IOSurfaceRef` -> VideoToolbox +
//!     `excludesCurrentProcessAudio` / bundle-id audio filter.
//!   - `linux_pipewire_vaapi`: xdg-desktop-portal ScreenCast + PipeWire `SPA_DATA_DmaBuf`
//!     explicit DRM modifier negotiation -> VAAPI / Vulkan Video + PipeWire `node.id` audio.
//!   - `android_mediacodec_oboe`: `MediaProjection` `AHardwareBuffer` -> NDK `AMediaCodec`
//!     surface encoder + Oboe/AAudio voice + `AudioPlaybackCaptureConfiguration` UID filter.
//! - **Sub-0.5% Gaming CPU Audio (`audio_dsp`)**: Lock-free `rtrb` SPSC ring buffers,
//!   `nnnoiseless` 48 kHz RNNoise neural denoising, AEC3 reference delay alignment,
//!   soft-knee AGC brickwall limiting, and `5ms`/`10ms` fullband stereo Opus up to
//!   **510,000 bps**.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

pub mod android_mediacodec_oboe;
pub mod audio_dsp;
pub mod linux_pipewire_vaapi;
pub mod macos_sckit;
pub mod uncapped_pipeline;
pub mod windows_dxgi_wasapi;
