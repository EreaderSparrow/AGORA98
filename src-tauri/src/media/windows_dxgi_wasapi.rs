//! Windows zero-copy GPU capture, NVENC/AMF/QSV hardware encoder planner and WASAPI
//! per-process audio loopback isolator.
//!
//! * **Capture**: `IDXGIOutputDuplication` (desktop duplication) or `Windows.Graphics.Capture`
//!   frame pools delivering `ID3D11Texture2D` surfaces that are shared (`NT handle` + keyed
//!   mutex) straight into the vendor encoder — pixels never transit system RAM.
//! * **Encode**: NVIDIA NVENC SDK 12+ (AV1 on Ada+, HEVC 4:4:4), AMD AMF (AV1/HEVC), Intel
//!   QSV (AV1/HEVC/VP9) with ultra-low-latency CBR / capped-VBR and a YUV 4:4:4 planner.
//! * **Audio**: `AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` with
//!   `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` to capture only the shared game's
//!   process tree (or `EXCLUDE_TARGET_PROCESS_TREE` of NT98 itself) so voice never echoes.
//!
//! Everything here is a *portable planner*: plain descriptors compile and pass unit tests on
//! every supported OS; raw Win32 probes live in the `#[cfg(target_os = "windows")]` `native`
//! submodule below (std-only, so the default build needs no extra FFI crates).

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use serde::{Deserialize, Serialize};

use crate::error::{Nt98Error, Nt98Result};
use crate::media::uncapped_pipeline::{
    backend_label, effective_fps, plan_rate_control, resolve_codec_chroma, surface_bytes,
    AudioLoopbackPlan, EncoderCaps, PlatformBackendPlan, PlatformMediaBackend,
    PlatformMediaCapabilities, RateControlPlan, SystemAudioLoopbackMode, TargetOsKind,
    UncappedScreenShareConfig, VideoCodecHw,
};

// ---------------------------------------------------------------------------
// Win32 / DXGI constants (values match the SDK headers)
// ---------------------------------------------------------------------------

/// `DXGI_FORMAT_R16G16B16A16_FLOAT`.
pub const DXGI_FORMAT_R16G16B16A16_FLOAT: u32 = 10;
/// `DXGI_FORMAT_R10G10B10A2_UNORM`.
pub const DXGI_FORMAT_R10G10B10A2_UNORM: u32 = 24;
/// `DXGI_FORMAT_B8G8R8A8_UNORM` (desktop duplication native format).
pub const DXGI_FORMAT_B8G8R8A8_UNORM: u32 = 87;
/// `DXGI_FORMAT_AYUV` (packed 8-bit YUV 4:4:4).
pub const DXGI_FORMAT_AYUV: u32 = 100;
/// `DXGI_FORMAT_NV12` (planar 8-bit YUV 4:2:0).
pub const DXGI_FORMAT_NV12: u32 = 103;

/// `D3D11_BIND_SHADER_RESOURCE`.
pub const D3D11_BIND_SHADER_RESOURCE: u32 = 0x8;
/// `D3D11_BIND_RENDER_TARGET`.
pub const D3D11_BIND_RENDER_TARGET: u32 = 0x20;
/// `D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX`.
pub const D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX: u32 = 0x100;
/// `D3D11_RESOURCE_MISC_SHARED_NTHANDLE`.
pub const D3D11_RESOURCE_MISC_SHARED_NTHANDLE: u32 = 0x800;

/// `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`.
pub const PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE: u32 = 0;
/// `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`.
pub const PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE: u32 = 1;
/// `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`.
pub const AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK: u32 = 1;
/// Virtual audio device id passed to `ActivateAudioInterfaceAsync`.
pub const VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK: &str = "VAD\\Process_Loopback";
/// First Windows build exposing process loopback (Windows 10 21H1 / Server 2022).
pub const MIN_WINDOWS_BUILD_PROCESS_LOOPBACK: u32 = 20348;
/// First Windows build exposing `Windows.Graphics.Capture` (Windows 10 1903).
pub const MIN_WINDOWS_BUILD_WGC: u32 = 18362;
/// Minimum NVENC SDK major version required (AV1 + 4:4:4 HEVC + split-frame encode).
pub const NVENC_SDK_MAJOR_MIN: u32 = 12;

// ---------------------------------------------------------------------------
// Zero-copy capture descriptors
// ---------------------------------------------------------------------------

/// Which Windows capture API feeds the encoder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WindowsCaptureApi {
    DxgiOutputDuplication,
    WindowsGraphicsCapture,
}

impl WindowsCaptureApi {
    /// Picks the lowest-latency API: Output Duplication for high-refresh fullscreen capture
    /// (`> 144 FPS`) or pre-WGC Windows builds, otherwise `Windows.Graphics.Capture`.
    pub fn select(effective_fps: u32, windows_build: u32) -> Self {
        if windows_build >= MIN_WINDOWS_BUILD_WGC && effective_fps <= 144 {
            Self::WindowsGraphicsCapture
        } else {
            Self::DxgiOutputDuplication
        }
    }

    fn short_name(self) -> &'static str {
        match self {
            Self::DxgiOutputDuplication => "Win32 DXGI",
            Self::WindowsGraphicsCapture => "Win32 WGC",
        }
    }

    fn long_name(self) -> &'static str {
        match self {
            Self::DxgiOutputDuplication => "IDXGIOutputDuplication (D3D11 shared NT handle)",
            Self::WindowsGraphicsCapture => {
                "Windows.Graphics.Capture Direct3D11CaptureFramePool (ID3D11Texture2D)"
            }
        }
    }
}

/// `ID3D11Texture2D` ring descriptor shared with the vendor encoder (zero system-RAM copy).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct D3d11TextureDescriptor {
    pub width: u32,
    pub height: u32,
    pub dxgi_format: u32,
    pub bind_flags: u32,
    pub misc_flags: u32,
    pub ring_depth: u32,
    pub bits_per_pixel: u32,
}

impl D3d11TextureDescriptor {
    /// Encoder-input texture ring for the resolved chroma format (`AYUV` 4:4:4 / `NV12` 4:2:0).
    pub fn encoder_input(width: u32, height: u32, chroma_444: bool, ring_depth: u32) -> Self {
        let (dxgi_format, bits_per_pixel) = if chroma_444 {
            (DXGI_FORMAT_AYUV, 32)
        } else {
            (DXGI_FORMAT_NV12, 12)
        };
        Self {
            width,
            height,
            dxgi_format,
            bind_flags: D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET,
            misc_flags: D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX,
            ring_depth,
            bits_per_pixel,
        }
    }

    /// Total VRAM held by the texture ring.
    pub fn ring_bytes(&self) -> u64 {
        surface_bytes(self.width, self.height, self.bits_per_pixel) * self.ring_depth as u64
    }

    /// Whether the ring is shareable across D3D11 devices (NT handle).
    pub fn is_shared_nt_handle(&self) -> bool {
        self.misc_flags & D3D11_RESOURCE_MISC_SHARED_NTHANDLE != 0
    }
}

/// `IDXGIOutputDuplication::AcquireNextFrame` pacing descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DxgiDuplicationDescriptor {
    pub adapter_index: u32,
    pub output_index: u32,
    pub acquire_timeout_ms: u32,
    pub dirty_rects: bool,
    pub move_rects: bool,
    pub source_format: u32,
}

impl DxgiDuplicationDescriptor {
    /// Acquire timeout of ~2 frame intervals so a stalled desktop never blocks the pump.
    pub fn for_fps(fps: u32) -> Self {
        let interval_ms = 1_000u32.div_ceil(fps.max(1));
        Self {
            adapter_index: 0,
            output_index: 0,
            acquire_timeout_ms: (interval_ms * 2).max(2),
            dirty_rects: true,
            move_rects: true,
            source_format: DXGI_FORMAT_B8G8R8A8_UNORM,
        }
    }
}

/// `Windows.Graphics.Capture` frame-pool descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WgcFramePoolDescriptor {
    /// `DirectXPixelFormat::B8G8R8A8UIntNormalized` (= DXGI 87).
    pub pixel_format: u32,
    pub buffer_count: u32,
    pub cursor_capture_enabled: bool,
    /// `GraphicsCaptureSession.IsBorderRequired = false` (Windows 11, no yellow border).
    pub border_required: bool,
    pub minimum_update_interval_us: u32,
}

impl WgcFramePoolDescriptor {
    /// Frame pool sized for `fps` (`2..=4` buffers, interval capped to one frame time).
    pub fn for_fps(fps: u32) -> Self {
        let fps = fps.max(1);
        Self {
            pixel_format: DXGI_FORMAT_B8G8R8A8_UNORM,
            buffer_count: if fps > 144 { 4 } else { 3 },
            cursor_capture_enabled: true,
            border_required: false,
            minimum_update_interval_us: 1_000_000 / fps,
        }
    }
}

// ---------------------------------------------------------------------------
// Vendor hardware encoder planner (NVENC SDK 12+, AMD AMF, Intel QSV)
// ---------------------------------------------------------------------------

/// GPU vendor present on the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WinGpuVendor {
    Nvidia,
    Amd,
    Intel,
}

impl WinGpuVendor {
    /// Default probing priority.
    pub const PRIORITY: [WinGpuVendor; 3] = [Self::Nvidia, Self::Amd, Self::Intel];

    /// Encoder SDK short name used in the backend label.
    pub fn encoder_short(self) -> &'static str {
        match self {
            Self::Nvidia => "NVENC",
            Self::Amd => "AMF",
            Self::Intel => "QSV",
        }
    }

    /// Full encoder SDK name.
    pub fn encoder_api(self) -> &'static str {
        match self {
            Self::Nvidia => "NVIDIA NVENC SDK 12+",
            Self::Amd => "AMD AMF (Advanced Media Framework)",
            Self::Intel => "Intel QuickSync QSV (oneVPL)",
        }
    }

    /// Hardware encode capability matrix for this vendor.
    pub fn caps(self) -> EncoderCaps {
        match self {
            // NVENC: AV1 (Ada+) 4:2:0 only, HEVC 4:4:4, no VP9 encode.
            Self::Nvidia => EncoderCaps {
                av1: true,
                hevc: true,
                vp9: false,
                av1_444: false,
                hevc_444: true,
                vp9_444: false,
                max_fps: 360,
            },
            // AMF: AV1 (RDNA3+) / HEVC 4:2:0 only.
            Self::Amd => EncoderCaps {
                av1: true,
                hevc: true,
                vp9: false,
                av1_444: false,
                hevc_444: false,
                vp9_444: false,
                max_fps: 360,
            },
            // QSV: AV1 / HEVC / VP9, HEVC + VP9 4:4:4 on Xe-class silicon.
            Self::Intel => EncoderCaps {
                av1: true,
                hevc: true,
                vp9: true,
                av1_444: false,
                hevc_444: true,
                vp9_444: true,
                max_fps: 240,
            },
        }
    }
}

/// Resolved vendor encoder session configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsEncoderPlan {
    pub vendor: WinGpuVendor,
    pub codec: VideoCodecHw,
    pub chroma_444: bool,
    pub rate_control: RateControlPlan,
    /// Vendor preset (`NV_ENC_PRESET_P1` fastest ... `P7`).
    pub preset: String,
    /// Vendor tuning (`ULTRA_LOW_LATENCY`, `lowlatency`, `speed`).
    pub tuning: String,
    pub lookahead_frames: u32,
    pub fallbacks: Vec<String>,
}

/// Resolves the encoder session for one specific `vendor`.
pub fn plan_vendor_encoder(
    vendor: WinGpuVendor,
    cfg: &UncappedScreenShareConfig,
    fps: u32,
) -> Nt98Result<WindowsEncoderPlan> {
    let choice = resolve_codec_chroma(cfg.codec, cfg.chroma_444, &vendor.caps())?;
    let (preset, tuning) = match vendor {
        WinGpuVendor::Nvidia => ("NV_ENC_PRESET_P1", "NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY"),
        WinGpuVendor::Amd => ("AMF_USAGE_ULTRA_LOW_LATENCY", "AMF_PA_DISABLED"),
        WinGpuVendor::Intel => ("MFX_TARGETUSAGE_BEST_SPEED", "MFX_LOOKAHEAD_OFF"),
    };
    Ok(WindowsEncoderPlan {
        vendor,
        codec: choice.codec,
        chroma_444: choice.chroma_444,
        rate_control: plan_rate_control(cfg, fps),
        preset: preset.to_string(),
        tuning: tuning.to_string(),
        lookahead_frames: 0,
        fallbacks: choice.fallbacks,
    })
}

/// Picks the best vendor from `inventory` (fewest fallbacks wins; ties follow list order).
pub fn plan_best_encoder(
    inventory: &[WinGpuVendor],
    cfg: &UncappedScreenShareConfig,
    fps: u32,
) -> Nt98Result<WindowsEncoderPlan> {
    let mut best: Option<WindowsEncoderPlan> = None;
    for vendor in inventory {
        let plan = plan_vendor_encoder(*vendor, cfg, fps)?;
        let better = match &best {
            None => true,
            Some(b) => plan.fallbacks.len() < b.fallbacks.len(),
        };
        if better {
            best = Some(plan);
        }
    }
    best.ok_or_else(|| Nt98Error::MediaPipeline("no NVENC/AMF/QSV GPU in inventory".to_string()))
}

// ---------------------------------------------------------------------------
// WASAPI per-process audio loopback isolator
// ---------------------------------------------------------------------------

/// Mirror of the Win32 `AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` structure.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioClientProcessLoopbackParams {
    pub target_process_id: u32,
    pub process_loopback_mode: u32,
}

impl AudioClientProcessLoopbackParams {
    /// Capture ONLY `pid`'s process tree (the shared game).
    pub fn include_target_process_tree(pid: u32) -> Nt98Result<Self> {
        if pid == 0 {
            return Err(Nt98Error::MediaPipeline(
                "WASAPI process loopback target_pid cannot be PID 0 (System Idle)".to_string(),
            ));
        }
        Ok(Self {
            target_process_id: pid,
            process_loopback_mode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
        })
    }

    /// Capture everything EXCEPT `pid`'s tree (pass NT98's own PID to prevent voice echo).
    pub fn exclude_target_process_tree(pid: u32) -> Nt98Result<Self> {
        if pid == 0 {
            return Err(Nt98Error::MediaPipeline(
                "WASAPI process loopback exclusion PID cannot be PID 0 (System Idle)".to_string(),
            ));
        }
        Ok(Self {
            target_process_id: pid,
            process_loopback_mode: PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        })
    }

    /// Whether this isolates a single target tree (`include`) instead of excluding one.
    pub fn is_include_mode(&self) -> bool {
        self.process_loopback_mode == PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
    }
}

/// `WAVEFORMATEX` descriptor for the process-loopback client (48 kHz stereo IEEE float).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoopbackWaveFormat {
    pub format_tag: u16,
    pub channels: u16,
    pub samples_per_sec: u32,
    pub avg_bytes_per_sec: u32,
    pub block_align: u16,
    pub bits_per_sample: u16,
}

impl LoopbackWaveFormat {
    /// `WAVE_FORMAT_IEEE_FLOAT` 48 kHz stereo 32-bit (matches the Opus DSP input).
    pub const fn float_48k_stereo() -> Self {
        Self {
            format_tag: 3,
            channels: 2,
            samples_per_sec: 48_000,
            avg_bytes_per_sec: 48_000 * 8,
            block_align: 8,
            bits_per_sample: 32,
        }
    }
}

/// PID audio isolator resolving a [`SystemAudioLoopbackMode`] into WASAPI activation params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WasapiProcessIsolator {
    pub params: Option<AudioClientProcessLoopbackParams>,
    pub wave_format: LoopbackWaveFormat,
    pub fallbacks: Vec<String>,
}

impl WasapiProcessIsolator {
    /// Resolves `mode` using `own_pid` as the exclusion root when no target PID is chosen.
    pub fn resolve(mode: &SystemAudioLoopbackMode, own_pid: u32) -> Nt98Result<Self> {
        let wave_format = LoopbackWaveFormat::float_48k_stereo();
        let mut fallbacks = Vec::new();
        let params = match mode {
            SystemAudioLoopbackMode::Disabled => None,
            SystemAudioLoopbackMode::WindowsWasapiProcessLoopback {
                target_pid: Some(pid),
            } => Some(AudioClientProcessLoopbackParams::include_target_process_tree(*pid)?),
            SystemAudioLoopbackMode::WindowsWasapiProcessLoopback { target_pid: None } => Some(
                AudioClientProcessLoopbackParams::exclude_target_process_tree(own_pid)?,
            ),
            other => {
                fallbacks.push(format!(
                    "foreign loopback preset {other:?} mapped to WASAPI exclude-self loopback"
                ));
                Some(AudioClientProcessLoopbackParams::exclude_target_process_tree(own_pid)?)
            }
        };
        Ok(Self {
            params,
            wave_format,
            fallbacks,
        })
    }

    /// Converts the isolator into the portable cross-OS [`AudioLoopbackPlan`].
    pub fn to_plan(&self) -> AudioLoopbackPlan {
        const API: &str = "WASAPI Process Loopback (AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS)";
        match self.params {
            None => AudioLoopbackPlan::disabled(API),
            Some(p) => AudioLoopbackPlan {
                enabled: true,
                api: API.to_string(),
                isolation: if p.is_include_mode() {
                    "PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE".to_string()
                } else {
                    "PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE".to_string()
                },
                target: Some(format!("pid:{}", p.target_process_id)),
                excludes_self: !p.is_include_mode(),
                sample_rate_hz: self.wave_format.samples_per_sec,
                channels: self.wave_format.channels as u8,
            },
        }
    }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

/// Windows DXGI/WGC + NVENC/AMF/QSV + WASAPI backend planner.
#[derive(Debug, Clone)]
pub struct WindowsDxgiWasapiBackend {
    /// GPUs available for encoding (defaults to the full vendor priority list).
    pub inventory: Vec<WinGpuVendor>,
    /// Windows build number used to choose the capture API.
    pub windows_build: u32,
    /// PID treated as "self" for audio exclusion.
    pub own_pid: u32,
}

impl Default for WindowsDxgiWasapiBackend {
    fn default() -> Self {
        let probe = native::probe_host();
        Self {
            inventory: WinGpuVendor::PRIORITY.to_vec(),
            windows_build: probe.windows_build,
            own_pid: probe.own_pid,
        }
    }
}

impl PlatformMediaBackend for WindowsDxgiWasapiBackend {
    fn os(&self) -> TargetOsKind {
        TargetOsKind::Windows
    }

    fn capabilities(&self) -> PlatformMediaCapabilities {
        PlatformMediaCapabilities {
            os_name: "windows".to_string(),
            hw_encoders: vec![
                "NVIDIA NVENC AV1 / HEVC 4:4:4 (D3D11Texture2D Zero-Copy)".to_string(),
                "AMD AMF AV1 / HEVC Low-Latency".to_string(),
                "Intel QuickSync QSV AV1 / HEVC / VP9".to_string(),
            ],
            zero_copy_capture_api:
                "DXGI Desktop Duplication + Windows.Graphics.Capture (D3D11 Shared Handle)"
                    .to_string(),
            audio_loopback_api: "WASAPI Process Loopback (AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS)"
                .to_string(),
            max_supported_fps: 360,
            supports_av1_hw: true,
            supports_opus_510k: true,
        }
    }

    fn plan(&self, cfg: &UncappedScreenShareConfig) -> Nt98Result<PlatformBackendPlan> {
        let requested_fps = effective_fps(cfg);
        let encoder = plan_best_encoder(&self.inventory, cfg, requested_fps)?;
        let caps = encoder.vendor.caps();
        let mut fallbacks = encoder.fallbacks.clone();

        let fps = requested_fps.min(caps.max_fps);
        if fps < requested_fps {
            fallbacks.push(format!(
                "{} encoder clamps {requested_fps} FPS to {fps} FPS",
                encoder.vendor.encoder_short()
            ));
        }

        let capture = WindowsCaptureApi::select(fps, self.windows_build);
        let texture = D3d11TextureDescriptor::encoder_input(
            cfg.width,
            cfg.height,
            encoder.chroma_444,
            if fps > 144 { 6 } else { 4 },
        );

        let isolator = WasapiProcessIsolator::resolve(&cfg.audio_loopback, self.own_pid)?;
        fallbacks.extend(isolator.fallbacks.iter().cloned());
        if isolator.params.is_some() && self.windows_build < MIN_WINDOWS_BUILD_PROCESS_LOOPBACK {
            fallbacks.push(format!(
                "Windows build {} < {MIN_WINDOWS_BUILD_PROCESS_LOOPBACK}: per-process loopback unavailable, using endpoint loopback",
                self.windows_build
            ));
        }

        Ok(PlatformBackendPlan {
            os: TargetOsKind::Windows,
            backend_label: backend_label(
                capture.short_name(),
                encoder.vendor.encoder_short(),
                encoder.codec,
                encoder.chroma_444,
                cfg.zero_copy_gpu_capture,
            ),
            capture_api: capture.long_name().to_string(),
            encoder_api: encoder.vendor.encoder_api().to_string(),
            encoder_device: format!("{} / {} / {}", encoder.preset, encoder.tuning, "D3D11 device"),
            surface_format: format!("DXGI_FORMAT {}", texture.dxgi_format),
            zero_copy: cfg.zero_copy_gpu_capture,
            codec: encoder.codec,
            chroma_444: encoder.chroma_444,
            width: cfg.width,
            height: cfg.height,
            effective_fps: fps,
            rate_control: encoder.rate_control,
            surface_ring_bytes: texture.ring_bytes(),
            audio: isolator.to_plan(),
            fallbacks,
        })
    }
}

// ---------------------------------------------------------------------------
// Raw OS probes (cfg-gated; std-only so no extra FFI crate is required)
// ---------------------------------------------------------------------------

/// Host facts used by the planner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowsHostProbe {
    pub windows_build: u32,
    pub own_pid: u32,
}

mod native {
    use super::WindowsHostProbe;

    /// Conservative Windows 11 baseline build used when the real build is not probed.
    pub const ASSUMED_WINDOWS_BUILD: u32 = 22_631;

    #[cfg(target_os = "windows")]
    pub fn probe_host() -> WindowsHostProbe {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct OsVersionInfoW {
            dwOSVersionInfoSize: u32,
            dwMajorVersion: u32,
            dwMinorVersion: u32,
            dwBuildNumber: u32,
            dwPlatformId: u32,
            szCSDVersion: [u16; 128],
        }
        #[link(name = "ntdll")]
        extern "system" {
            fn RtlGetVersion(lp_version_information: *mut OsVersionInfoW) -> i32;
        }
        let mut info = OsVersionInfoW {
            dwOSVersionInfoSize: std::mem::size_of::<OsVersionInfoW>() as u32,
            dwMajorVersion: 0,
            dwMinorVersion: 0,
            dwBuildNumber: 0,
            dwPlatformId: 0,
            szCSDVersion: [0u16; 128],
        };
        let build = unsafe {
            if RtlGetVersion(&mut info) == 0 && info.dwBuildNumber > 0 {
                info.dwBuildNumber
            } else {
                ASSUMED_WINDOWS_BUILD
            }
        };
        WindowsHostProbe {
            windows_build: build,
            own_pid: std::process::id(),
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn probe_host() -> WindowsHostProbe {
        WindowsHostProbe {
            windows_build: ASSUMED_WINDOWS_BUILD,
            own_pid: std::process::id().max(1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg_4k240(codec: VideoCodecHw, chroma_444: bool) -> UncappedScreenShareConfig {
        UncappedScreenShareConfig {
            width: 3840,
            height: 2160,
            fps: 240,
            uncapped_vrr: true,
            codec,
            target_bitrate_kbps: 45_000,
            max_bitrate_kbps: 80_000,
            keyframe_interval_ms: 2_000,
            chroma_444,
            zero_copy_gpu_capture: true,
            audio_loopback: SystemAudioLoopbackMode::WindowsWasapiProcessLoopback {
                target_pid: Some(4242),
            },
            opus: crate::media::uncapped_pipeline::OpusProConfig::default(),
        }
    }

    #[test]
    fn loopback_params_layout_and_modes() {
        assert_eq!(std::mem::size_of::<AudioClientProcessLoopbackParams>(), 8);
        let inc = AudioClientProcessLoopbackParams::include_target_process_tree(77).unwrap();
        assert_eq!(inc.process_loopback_mode, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE);
        assert!(inc.is_include_mode());
        let exc = AudioClientProcessLoopbackParams::exclude_target_process_tree(5).unwrap();
        assert!(!exc.is_include_mode());
        assert!(AudioClientProcessLoopbackParams::include_target_process_tree(0).is_err());
    }

    #[test]
    fn pid_isolator_includes_target_or_excludes_self() {
        let inc = WasapiProcessIsolator::resolve(
            &SystemAudioLoopbackMode::WindowsWasapiProcessLoopback { target_pid: Some(4242) },
            100,
        )
        .unwrap()
        .to_plan();
        assert!(inc.enabled && !inc.excludes_self);
        assert_eq!(inc.target.as_deref(), Some("pid:4242"));

        let exc = WasapiProcessIsolator::resolve(
            &SystemAudioLoopbackMode::WindowsWasapiProcessLoopback { target_pid: None },
            100,
        )
        .unwrap()
        .to_plan();
        assert!(exc.excludes_self);
        assert_eq!(exc.target.as_deref(), Some("pid:100"));

        let off = WasapiProcessIsolator::resolve(&SystemAudioLoopbackMode::Disabled, 100)
            .unwrap()
            .to_plan();
        assert!(!off.enabled);
    }

    #[test]
    fn nvenc_keeps_444_by_switching_av1_to_hevc() {
        let plan = plan_vendor_encoder(WinGpuVendor::Nvidia, &cfg_4k240(VideoCodecHw::Av1Hw, true), 240)
            .unwrap();
        assert_eq!(plan.codec, VideoCodecHw::HevcHw);
        assert!(plan.chroma_444);
        assert!(!plan.fallbacks.is_empty());
        assert_eq!(plan.rate_control.b_frames, 0);
    }

    #[test]
    fn amd_downgrades_444_and_qsv_supports_vp9_444() {
        let amd = plan_vendor_encoder(WinGpuVendor::Amd, &cfg_4k240(VideoCodecHw::HevcHw, true), 240)
            .unwrap();
        assert!(!amd.chroma_444);
        let qsv = plan_vendor_encoder(WinGpuVendor::Intel, &cfg_4k240(VideoCodecHw::Vp9Hw, true), 240)
            .unwrap();
        assert_eq!(qsv.codec, VideoCodecHw::Vp9Hw);
        assert!(qsv.chroma_444 && qsv.fallbacks.is_empty());
    }

    #[test]
    fn full_4k240_444_plan_and_texture_ring() {
        let backend = WindowsDxgiWasapiBackend::default();
        let plan = backend.plan(&cfg_4k240(VideoCodecHw::Av1Hw, true)).unwrap();
        assert_eq!(plan.os, TargetOsKind::Windows);
        assert_eq!(plan.effective_fps, 240);
        assert!(plan.chroma_444);
        assert!(plan.zero_copy);
        assert_eq!(plan.rate_control.average_kbps, 45_000);
        assert!(plan.backend_label.contains("Zero-Copy"));
        // 6 AYUV 4K textures.
        assert_eq!(plan.surface_ring_bytes, 3840u64 * 2160 * 4 * 6);
        assert!(plan.audio.enabled);
    }

    #[test]
    fn capture_api_selection_and_descriptors() {
        assert_eq!(WindowsCaptureApi::select(60, 22_631), WindowsCaptureApi::WindowsGraphicsCapture);
        assert_eq!(WindowsCaptureApi::select(240, 22_631), WindowsCaptureApi::DxgiOutputDuplication);
        assert_eq!(WindowsCaptureApi::select(60, 17_000), WindowsCaptureApi::DxgiOutputDuplication);
        let tex = D3d11TextureDescriptor::encoder_input(1920, 1080, false, 4);
        assert!(tex.is_shared_nt_handle());
        assert_eq!(tex.dxgi_format, DXGI_FORMAT_NV12);
        assert!(DxgiDuplicationDescriptor::for_fps(240).acquire_timeout_ms >= 2);
        assert_eq!(WgcFramePoolDescriptor::for_fps(240).buffer_count, 4);
    }
}
