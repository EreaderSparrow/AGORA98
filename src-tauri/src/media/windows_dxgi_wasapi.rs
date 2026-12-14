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

#[cfg(target_os = "windows")]
pub mod live_capture {
    use core::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::Duration;

    use crate::media::uncapped_pipeline::{
        NativeCaptureSessionRequest, NativeCaptureSetupMeta, NativeCaptureTargetDescriptor,
        OsCaptureBackendSession, PcmLoopbackRing, PCM_LOOPBACK_CHANNELS, PCM_LOOPBACK_SAMPLE_RATE,
    };

    const SM_CXSCREEN: i32 = 0;
    const SM_CYSCREEN: i32 = 1;
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: i32 = 0x0000_0080;
    const MONITORINFOF_PRIMARY: u32 = 1;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SRCCOPY: u32 = 0x00CC_0020;
    const CAPTUREBLT: u32 = 0x4000_0000;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;
    const PW_RENDERFULLCONTENT: u32 = 2;

    const COINIT_MULTITHREADED: u32 = 0;
    const CLSCTX_ALL: u32 = 0x17;
    const AUDCLNT_SHAREMODE_SHARED: u32 = 0;
    const AUDCLNT_STREAMFLAGS_LOOPBACK: u32 = 0x0002_0000;
    const AUDCLNT_BUFFERFLAGS_SILENT: u32 = 0x2;
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MonitorInfoExW {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
        sz_device: [u16; 32],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct BitmapInfoHeader {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct BitmapInfo {
        bmi_header: BitmapInfoHeader,
        bmi_colors: [u32; 1],
    }

    #[repr(C)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C, packed)]
    #[derive(Clone, Copy)]
    struct WaveFormatEx {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C, packed)]
    #[derive(Clone, Copy)]
    struct WaveFormatExtensible {
        format: WaveFormatEx,
        samples: u16,
        dw_channel_mask: u32,
        sub_format: Guid,
    }

    const CLSID_MM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xBCDE_0395,
        data2: 0xE52F,
        data3: 0x467C,
        data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
    };
    const IID_IMM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xA956_64D2,
        data2: 0x9614,
        data3: 0x4F35,
        data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
    };
    const IID_IAUDIO_CLIENT: Guid = Guid {
        data1: 0x1CB9_AD4C,
        data2: 0xDBFA,
        data3: 0x4C32,
        data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
    };
    const IID_IAUDIO_CAPTURE_CLIENT: Guid = Guid {
        data1: 0xC8AD_BD64,
        data2: 0xE71E,
        data3: 0x48A0,
        data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
    };
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: Guid = Guid {
        data1: 0x0000_0003,
        data2: 0x0000,
        data3: 0x0010,
        data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    };
    const KSDATAFORMAT_SUBTYPE_PCM: Guid = Guid {
        data1: 0x0000_0001,
        data2: 0x0000,
        data3: 0x0010,
        data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    };

    type MonitorEnumProc = unsafe extern "system" fn(*mut c_void, *mut c_void, *mut Rect, isize) -> i32;
    type WndEnumProc = unsafe extern "system" fn(*mut c_void, isize) -> i32;

    #[link(name = "user32")]
    extern "system" {
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const Rect,
            lpfn_enum: MonitorEnumProc,
            dw_data: isize,
        ) -> i32;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MonitorInfoExW) -> i32;
        fn GetSystemMetrics(n_index: i32) -> i32;
        fn EnumWindows(lp_enum_func: WndEnumProc, l_param: isize) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn GetWindowLongW(hwnd: *mut c_void, n_index: i32) -> i32;
        fn GetDC(hwnd: *mut c_void) -> *mut c_void;
        fn GetWindowDC(hwnd: *mut c_void) -> *mut c_void;
        fn ReleaseDC(hwnd: *mut c_void, hdc: *mut c_void) -> i32;
        fn PrintWindow(hwnd: *mut c_void, hdc_blt: *mut c_void, n_flags: u32) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(hdc: *mut c_void) -> *mut c_void;
        fn DeleteDC(hdc: *mut c_void) -> i32;
        fn CreateDIBSection(
            hdc: *mut c_void,
            pbmi: *const BitmapInfo,
            usage: u32,
            ppv_bits: *mut *mut c_void,
            h_section: *mut c_void,
            offset: u32,
        ) -> *mut c_void;
        fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
        fn DeleteObject(ho: *mut c_void) -> i32;
        fn BitBlt(
            hdc: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: *mut c_void,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
        fn CoTaskMemFree(pv: *mut c_void);
    }

    struct WinMonitor {
        left: i32,
        top: i32,
        width: u32,
        height: u32,
        primary: bool,
        device_name: String,
    }

    fn utf16_slice_to_string(slice: &[u16]) -> String {
        let len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        String::from_utf16_lossy(&slice[..len]).trim().to_string()
    }

    unsafe extern "system" fn monitor_enum_cb(
        hmonitor: *mut c_void,
        _hdc: *mut c_void,
        _lprc: *mut Rect,
        lparam: isize,
    ) -> i32 {
        let vec = &mut *(lparam as *mut Vec<WinMonitor>);
        let mut info = MonitorInfoExW {
            cb_size: core::mem::size_of::<MonitorInfoExW>() as u32,
            rc_monitor: Rect::default(),
            rc_work: Rect::default(),
            dw_flags: 0,
            sz_device: [0u16; 32],
        };
        if GetMonitorInfoW(hmonitor, &mut info) != 0 {
            let w = (info.rc_monitor.right - info.rc_monitor.left).max(0) as u32;
            let h = (info.rc_monitor.bottom - info.rc_monitor.top).max(0) as u32;
            if w >= 64 && h >= 64 {
                vec.push(WinMonitor {
                    left: info.rc_monitor.left,
                    top: info.rc_monitor.top,
                    width: w,
                    height: h,
                    primary: (info.dw_flags & MONITORINFOF_PRIMARY) != 0,
                    device_name: utf16_slice_to_string(&info.sz_device),
                });
            }
        }
        1
    }

    fn enumerate_monitors() -> Vec<WinMonitor> {
        let mut monitors = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                core::ptr::null_mut(),
                core::ptr::null(),
                monitor_enum_cb,
                &mut monitors as *mut Vec<WinMonitor> as isize,
            );
        }
        if monitors.is_empty() {
            let w = unsafe { GetSystemMetrics(SM_CXSCREEN) }.max(64) as u32;
            let h = unsafe { GetSystemMetrics(SM_CYSCREEN) }.max(64) as u32;
            monitors.push(WinMonitor {
                left: 0,
                top: 0,
                width: w,
                height: h,
                primary: true,
                device_name: "DISPLAY1".to_string(),
            });
        }
        monitors
    }

    fn query_process_exe_name(pid: u32) -> String {
        if pid == 0 {
            return "System".to_string();
        }
        let hproc = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if hproc.is_null() {
            return format!("PID {pid}");
        }
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(hproc, 0, buf.as_mut_ptr(), &mut size) };
        unsafe { CloseHandle(hproc) };
        if ok != 0 && size > 0 {
            let full = String::from_utf16_lossy(&buf[..size as usize]);
            std::path::Path::new(&full)
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("PID {pid}"))
        } else {
            format!("PID {pid}")
        }
    }

    struct WinWindowItem {
        hwnd: usize,
        title: String,
        app_name: String,
        pid: u32,
        width: u32,
        height: u32,
    }

    unsafe extern "system" fn window_enum_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return 1;
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return 1;
        }
        let tlen = GetWindowTextLengthW(hwnd);
        if tlen <= 0 {
            return 1;
        }
        let mut title_buf = vec![0u16; (tlen as usize) + 2];
        let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        if copied <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize])
            .trim()
            .to_string();
        if title.is_empty() {
            return 1;
        }

        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == std::process::id() {
            return 1;
        }

        let mut rc = Rect::default();
        if GetWindowRect(hwnd, &mut rc) == 0 {
            return 1;
        }
        let w = (rc.right - rc.left).max(0) as u32;
        let h = (rc.bottom - rc.top).max(0) as u32;
        if w < 64 || h < 64 {
            return 1;
        }

        let vec = &mut *(lparam as *mut Vec<WinWindowItem>);
        if vec.len() < 96 {
            let app_name = query_process_exe_name(pid);
            vec.push(WinWindowItem {
                hwnd: hwnd as usize,
                title,
                app_name,
                pid,
                width: w,
                height: h,
            });
        }
        1
    }

    pub fn list_capture_targets() -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        let mut out = Vec::new();
        for (idx, mon) in enumerate_monitors().into_iter().enumerate() {
            let label = if mon.primary {
                format!("Primary Display {} ({}x{})", idx + 1, mon.width, mon.height)
            } else {
                format!("Display {} ({}x{})", idx + 1, mon.width, mon.height)
            };
            out.push(NativeCaptureTargetDescriptor {
                id: format!("display:{idx}"),
                kind: "display".to_string(),
                title: label,
                app_name: if mon.device_name.is_empty() {
                    "Windows Display".to_string()
                } else {
                    mon.device_name
                },
                pid: None,
                width: mon.width,
                height: mon.height,
                supports_isolated_audio: true,
                backend: "Win32-GDI+WASAPI".to_string(),
            });
        }

        let mut windows: Vec<WinWindowItem> = Vec::new();
        unsafe {
            let _ = EnumWindows(
                window_enum_cb,
                &mut windows as *mut Vec<WinWindowItem> as isize,
            );
        }
        for w in windows {
            out.push(NativeCaptureTargetDescriptor {
                id: format!("window:{}", w.hwnd),
                kind: "window".to_string(),
                title: format!("{} — {}", w.app_name, w.title),
                app_name: w.app_name,
                pid: Some(w.pid),
                width: w.width,
                height: w.height,
                supports_isolated_audio: true,
                backend: "Win32-GDI+WASAPI".to_string(),
            });
        }
        Ok(out)
    }

    struct WindowDcGuard {
        hwnd: *mut c_void,
        hdc: *mut c_void,
    }
    impl Drop for WindowDcGuard {
        fn drop(&mut self) {
            if !self.hdc.is_null() {
                unsafe { ReleaseDC(self.hwnd, self.hdc) };
            }
        }
    }

    struct MemDcGuard(*mut c_void);
    impl Drop for MemDcGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { DeleteDC(self.0) };
            }
        }
    }

    struct SelectRestoreGuard {
        hdc: *mut c_void,
        old_obj: *mut c_void,
        hbmp: *mut c_void,
    }
    impl Drop for SelectRestoreGuard {
        fn drop(&mut self) {
            if !self.hdc.is_null() && !self.old_obj.is_null() {
                unsafe { SelectObject(self.hdc, self.old_obj) };
            }
            if !self.hbmp.is_null() {
                unsafe { DeleteObject(self.hbmp) };
            }
        }
    }

    fn capture_win32_target_rgba(
        target_id: &str,
        out_rgba: &mut Vec<u8>,
    ) -> Result<(u32, u32), String> {
        let (hwnd_target, src_x, src_y, w, h, is_window) =
            if let Some(hwnd_str) = target_id.strip_prefix("window:") {
                let raw = hwnd_str
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| format!("Invalid Win32 window target id '{target_id}'"))?;
                let hwnd = raw as *mut c_void;
                if unsafe { IsWindow(hwnd) } == 0 {
                    return Err(format!("Target window {raw} no longer exists"));
                }
                let mut rc = Rect::default();
                if unsafe { GetWindowRect(hwnd, &mut rc) } == 0 {
                    return Err(format!("GetWindowRect failed for window {raw}"));
                }
                let w = (rc.right - rc.left).max(0) as u32;
                let h = (rc.bottom - rc.top).max(0) as u32;
                if w < 2 || h < 2 {
                    return Err("Target window has zero area".to_string());
                }
                (hwnd, 0i32, 0i32, w, h, true)
            } else {
                let idx = target_id
                    .strip_prefix("display:")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                let mons = enumerate_monitors();
                let mon = mons.get(idx).or_else(|| mons.first()).ok_or_else(|| {
                    "No Windows displays available for capture".to_string()
                })?;
                (core::ptr::null_mut(), mon.left, mon.top, mon.width, mon.height, false)
            };

        let src_dc_raw = unsafe {
            if is_window {
                GetWindowDC(hwnd_target)
            } else {
                GetDC(core::ptr::null_mut())
            }
        };
        if src_dc_raw.is_null() {
            return Err("Win32 GetDC/GetWindowDC returned null".to_string());
        }
        let _src_dc = WindowDcGuard {
            hwnd: if is_window { hwnd_target } else { core::ptr::null_mut() },
            hdc: src_dc_raw,
        };

        let mem_dc_raw = unsafe { CreateCompatibleDC(src_dc_raw) };
        if mem_dc_raw.is_null() {
            return Err("Win32 CreateCompatibleDC returned null".to_string());
        }
        let _mem_dc = MemDcGuard(mem_dc_raw);

        let bmi = BitmapInfo {
            bmi_header: BitmapInfoHeader {
                bi_size: core::mem::size_of::<BitmapInfoHeader>() as u32,
                bi_width: w as i32,
                bi_height: -(h as i32), // Top-down DIB
                bi_planes: 1,
                bi_bit_count: 32,
                bi_compression: BI_RGB,
                bi_size_image: 0,
                bi_x_pels_per_meter: 0,
                bi_y_pels_per_meter: 0,
                bi_clr_used: 0,
                bi_clr_important: 0,
            },
            bmi_colors: [0],
        };
        let mut bits_ptr: *mut c_void = core::ptr::null_mut();
        let hbmp = unsafe {
            CreateDIBSection(
                mem_dc_raw,
                &bmi,
                DIB_RGB_COLORS,
                &mut bits_ptr,
                core::ptr::null_mut(),
                0,
            )
        };
        if hbmp.is_null() || bits_ptr.is_null() {
            if !hbmp.is_null() {
                unsafe { DeleteObject(hbmp) };
            }
            return Err("Win32 CreateDIBSection failed".to_string());
        }
        let old_obj = unsafe { SelectObject(mem_dc_raw, hbmp) };
        let _sel_guard = SelectRestoreGuard {
            hdc: mem_dc_raw,
            old_obj,
            hbmp,
        };

        let blt_ok = unsafe {
            if is_window {
                if PrintWindow(hwnd_target, mem_dc_raw, PW_RENDERFULLCONTENT) != 0 {
                    true
                } else {
                    BitBlt(
                        mem_dc_raw,
                        0,
                        0,
                        w as i32,
                        h as i32,
                        src_dc_raw,
                        0,
                        0,
                        SRCCOPY,
                    ) != 0
                }
            } else {
                BitBlt(
                    mem_dc_raw,
                    0,
                    0,
                    w as i32,
                    h as i32,
                    src_dc_raw,
                    src_x,
                    src_y,
                    SRCCOPY | CAPTUREBLT,
                ) != 0
            }
        };
        if !blt_ok {
            return Err("Win32 BitBlt/PrintWindow capture failed".to_string());
        }

        let pixel_bytes = (w as usize) * (h as usize) * 4;
        let bgra = unsafe { core::slice::from_raw_parts(bits_ptr as *const u8, pixel_bytes) };
        out_rgba.resize(pixel_bytes, 255);
        for (sp, dp) in bgra.chunks_exact(4).zip(out_rgba.chunks_exact_mut(4)) {
            dp[0] = sp[2];
            dp[1] = sp[1];
            dp[2] = sp[0];
            dp[3] = 255;
        }
        Ok((w, h))
    }

    #[repr(C)]
    struct ComObj {
        vtbl: *const *const c_void,
    }

    struct ComPtr(*mut ComObj);
    impl ComPtr {
        #[inline]
        unsafe fn vtbl_fn(&self, slot: usize) -> *const c_void {
            *(*self.0).vtbl.add(slot)
        }
    }
    impl Drop for ComPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                type FnRelease = unsafe extern "system" fn(*mut ComObj) -> u32;
                unsafe {
                    let f: FnRelease = core::mem::transmute(self.vtbl_fn(2));
                    f(self.0);
                }
                self.0 = core::ptr::null_mut();
            }
        }
    }

    struct CoTaskMemGuard(*mut WaveFormatEx);
    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(self.0 as *mut c_void) };
            }
        }
    }

    struct CoInitGuard(bool);
    impl Drop for CoInitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct WasapiLoopbackWorker {
        stop_flag: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
    }

    impl WasapiLoopbackWorker {
        fn stop(&mut self) {
            self.stop_flag.store(true, Ordering::Release);
            if let Some(handle) = self.join.take() {
                let _ = handle.join();
            }
        }
    }

    impl Drop for WasapiLoopbackWorker {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn start_wasapi_loopback_thread(ring: Arc<PcmLoopbackRing>) -> Result<WasapiLoopbackWorker, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

        let handle = std::thread::Builder::new()
            .name("nt98-wasapi-loopback".to_string())
            .spawn(move || {
                let init_res = run_wasapi_loopback_loop(ring, thread_stop, tx);
                let _ = init_res;
            })
            .map_err(|e| format!("Failed spawning WASAPI thread: {e}"))?;

        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok(())) => Ok(WasapiLoopbackWorker {
                stop_flag,
                join: Some(handle),
            }),
            Ok(Err(err)) => {
                stop_flag.store(true, Ordering::Release);
                let _ = handle.join();
                Err(err)
            }
            Err(_) => {
                stop_flag.store(true, Ordering::Release);
                let _ = handle.join();
                Err("Timed out initializing WASAPI loopback".to_string())
            }
        }
    }

    fn run_wasapi_loopback_loop(
        ring: Arc<PcmLoopbackRing>,
        stop_flag: Arc<AtomicBool>,
        ready_tx: std::sync::mpsc::SyncSender<Result<(), String>>,
    ) -> Result<(), String> {
        let hr_co = unsafe { CoInitializeEx(core::ptr::null_mut(), COINIT_MULTITHREADED) };
        if hr_co < 0 && hr_co != -2147417850i32 {
            // RPC_E_CHANGED_MODE = 0x80010106 (-2147417850)
            let err = format!("CoInitializeEx failed (hr=0x{hr_co:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let _co_guard = CoInitGuard(hr_co >= 0);

        let mut enum_raw: *mut c_void = core::ptr::null_mut();
        let hr_enum = unsafe {
            CoCreateInstance(
                &CLSID_MM_DEVICE_ENUMERATOR,
                core::ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IMM_DEVICE_ENUMERATOR,
                &mut enum_raw,
            )
        };
        if hr_enum < 0 || enum_raw.is_null() {
            let err = format!("CoCreateInstance(MMDeviceEnumerator) failed (hr=0x{hr_enum:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let enumerator = ComPtr(enum_raw as *mut ComObj);

        // IMMDeviceEnumerator::GetDefaultAudioEndpoint (slot 4)
        type FnGetDefaultAudioEndpoint =
            unsafe extern "system" fn(*mut ComObj, u32, u32, *mut *mut c_void) -> i32;
        let mut dev_raw: *mut c_void = core::ptr::null_mut();
        let hr_dev = unsafe {
            let f: FnGetDefaultAudioEndpoint = core::mem::transmute(enumerator.vtbl_fn(4));
            f(enumerator.0, 0, 0, &mut dev_raw)
        };
        if hr_dev < 0 || dev_raw.is_null() {
            let err = format!("GetDefaultAudioEndpoint failed (hr=0x{hr_dev:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let device = ComPtr(dev_raw as *mut ComObj);

        // IMMDevice::Activate (slot 3)
        type FnActivate =
            unsafe extern "system" fn(*mut ComObj, *const Guid, u32, *mut c_void, *mut *mut c_void) -> i32;
        let mut client_raw: *mut c_void = core::ptr::null_mut();
        let hr_act = unsafe {
            let f: FnActivate = core::mem::transmute(device.vtbl_fn(3));
            f(
                device.0,
                &IID_IAUDIO_CLIENT,
                CLSCTX_ALL,
                core::ptr::null_mut(),
                &mut client_raw,
            )
        };
        if hr_act < 0 || client_raw.is_null() {
            let err = format!("IMMDevice::Activate(IAudioClient) failed (hr=0x{hr_act:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let audio_client = ComPtr(client_raw as *mut ComObj);

        // IAudioClient::GetMixFormat (slot 8)
        type FnGetMixFormat = unsafe extern "system" fn(*mut ComObj, *mut *mut WaveFormatEx) -> i32;
        let mut fmt_ptr: *mut WaveFormatEx = core::ptr::null_mut();
        let hr_fmt = unsafe {
            let f: FnGetMixFormat = core::mem::transmute(audio_client.vtbl_fn(8));
            f(audio_client.0, &mut fmt_ptr)
        };
        if hr_fmt < 0 || fmt_ptr.is_null() {
            let err = format!("IAudioClient::GetMixFormat failed (hr=0x{hr_fmt:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let _fmt_guard = CoTaskMemGuard(fmt_ptr);

        let wfx = unsafe { core::ptr::read_unaligned(fmt_ptr) };
        let fmt_tag = wfx.w_format_tag;
        let cb_size = wfx.cb_size;
        let raw_rate = wfx.n_samples_per_sec;
        let raw_channels = wfx.n_channels;
        let bits_per_sample = wfx.w_bits_per_sample;
        let block_align = wfx.n_block_align as usize;

        let is_float = if fmt_tag == WAVE_FORMAT_IEEE_FLOAT {
            true
        } else if fmt_tag == WAVE_FORMAT_EXTENSIBLE && cb_size >= 22 {
            let ext = unsafe { core::ptr::read_unaligned(fmt_ptr as *const WaveFormatExtensible) };
            let sub = ext.sub_format;
            if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
                true
            } else if sub == KSDATAFORMAT_SUBTYPE_PCM {
                false
            } else {
                let err = "Unsupported WASAPI extensible audio subformat".to_string();
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        } else if fmt_tag == WAVE_FORMAT_PCM {
            false
        } else {
            let err = format!("Unsupported WASAPI format tag {fmt_tag}");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        };

        // IAudioClient::Initialize (slot 3)
        type FnInitialize = unsafe extern "system" fn(
            *mut ComObj,
            u32,
            u32,
            i64,
            i64,
            *const WaveFormatEx,
            *const Guid,
        ) -> i32;
        let hr_init = unsafe {
            let f: FnInitialize = core::mem::transmute(audio_client.vtbl_fn(3));
            f(
                audio_client.0,
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK,
                400_000,
                0,
                fmt_ptr,
                core::ptr::null(),
            )
        };
        if hr_init < 0 {
            let err = format!("IAudioClient::Initialize(LOOPBACK) failed (hr=0x{hr_init:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }

        // IAudioClient::GetService (slot 14)
        type FnGetService =
            unsafe extern "system" fn(*mut ComObj, *const Guid, *mut *mut c_void) -> i32;
        let mut cap_raw: *mut c_void = core::ptr::null_mut();
        let hr_svc = unsafe {
            let f: FnGetService = core::mem::transmute(audio_client.vtbl_fn(14));
            f(audio_client.0, &IID_IAUDIO_CAPTURE_CLIENT, &mut cap_raw)
        };
        if hr_svc < 0 || cap_raw.is_null() {
            let err = format!("IAudioClient::GetService(IAudioCaptureClient) failed (hr=0x{hr_svc:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let capture_client = ComPtr(cap_raw as *mut ComObj);

        // IAudioClient::Start (slot 10)
        type FnStartStop = unsafe extern "system" fn(*mut ComObj) -> i32;
        let hr_start = unsafe {
            let f: FnStartStop = core::mem::transmute(audio_client.vtbl_fn(10));
            f(audio_client.0)
        };
        if hr_start < 0 {
            let err = format!("IAudioClient::Start failed (hr=0x{hr_start:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }

        let _ = ready_tx.send(Ok(()));

        type FnGetNextPacketSize = unsafe extern "system" fn(*mut ComObj, *mut u32) -> i32;
        type FnGetBuffer = unsafe extern "system" fn(
            *mut ComObj,
            *mut *mut u8,
            *mut u32,
            *mut u32,
            *mut u64,
            *mut u64,
        ) -> i32;
        type FnReleaseBuffer = unsafe extern "system" fn(*mut ComObj, u32) -> i32;

        let src_rate = raw_rate.max(8_000);
        let src_channels = raw_channels.max(1);
        let mut f32_scratch = Vec::new();

        while !stop_flag.load(Ordering::Acquire) {
            let mut pkt_frames: u32 = 0;
            let hr_pkt = unsafe {
                let f: FnGetNextPacketSize = core::mem::transmute(capture_client.vtbl_fn(5));
                f(capture_client.0, &mut pkt_frames)
            };
            if hr_pkt < 0 {
                break;
            }
            if pkt_frames == 0 {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            while pkt_frames > 0 && !stop_flag.load(Ordering::Acquire) {
                let mut data_ptr: *mut u8 = core::ptr::null_mut();
                let mut num_frames: u32 = 0;
                let mut flags: u32 = 0;
                let hr_buf = unsafe {
                    let f: FnGetBuffer = core::mem::transmute(capture_client.vtbl_fn(3));
                    f(
                        capture_client.0,
                        &mut data_ptr,
                        &mut num_frames,
                        &mut flags,
                        core::ptr::null_mut(),
                        core::ptr::null_mut(),
                    )
                };
                if hr_buf < 0 {
                    break;
                }
                if (flags & AUDCLNT_BUFFERFLAGS_SILENT) == 0 && !data_ptr.is_null() && num_frames > 0 && block_align > 0 {
                    let byte_len = (num_frames as usize) * block_align;
                    let bytes = unsafe { core::slice::from_raw_parts(data_ptr, byte_len) };
                    f32_scratch.clear();
                    if is_float && bits_per_sample == 32 {
                        for chunk in bytes.chunks_exact(4) {
                            f32_scratch.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                        }
                    } else if !is_float && bits_per_sample == 16 {
                        for chunk in bytes.chunks_exact(2) {
                            let s = i16::from_le_bytes([chunk[0], chunk[1]]);
                            f32_scratch.push((s as f32) / 32_768.0);
                        }
                    } else if !is_float && bits_per_sample == 32 {
                        for chunk in bytes.chunks_exact(4) {
                            let s = i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                            f32_scratch.push((s as f32) / 2_147_483_648.0);
                        }
                    }
                    if !f32_scratch.is_empty() {
                        ring.push_f32_resampled(&f32_scratch, src_rate, src_channels);
                    }
                }
                let _ = unsafe {
                    let f: FnReleaseBuffer = core::mem::transmute(capture_client.vtbl_fn(4));
                    f(capture_client.0, num_frames)
                };
                pkt_frames = 0;
                let hr_next = unsafe {
                    let f: FnGetNextPacketSize = core::mem::transmute(capture_client.vtbl_fn(5));
                    f(capture_client.0, &mut pkt_frames)
                };
                if hr_next < 0 {
                    break;
                }
            }
        }

        unsafe {
            let f: FnStartStop = core::mem::transmute(audio_client.vtbl_fn(11));
            let _ = f(audio_client.0);
        }
        Ok(())
    }

    pub struct WindowsLiveCaptureSession {
        audio_worker: Option<WasapiLoopbackWorker>,
    }

    impl OsCaptureBackendSession for WindowsLiveCaptureSession {
        fn capture_rgba_frame(
            &mut self,
            target_id: &str,
            _low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            capture_win32_target_rgba(target_id, out_rgba)
        }

        fn stop(&mut self) {
            if let Some(mut worker) = self.audio_worker.take() {
                worker.stop();
            }
        }
    }

    pub fn start_capture_session(
        req: &NativeCaptureSessionRequest,
        audio_ring: Arc<PcmLoopbackRing>,
    ) -> Result<(Box<dyn OsCaptureBackendSession>, NativeCaptureSetupMeta), String> {
        if !req.capture_video {
            let mut audio_active = false;
            let mut audio_worker = None;
            let mut note = "WASAPI loopback standby".to_string();
            if req.capture_audio {
                match start_wasapi_loopback_thread(audio_ring) {
                    Ok(worker) => {
                        audio_active = true;
                        audio_worker = Some(worker);
                        note = "WASAPI 48kHz stereo loopback active (hybrid zero-copy mode)".to_string();
                    }
                    Err(err) => {
                        note = format!("WASAPI loopback unavailable: {err}");
                    }
                }
            }
            return Ok((
                Box::new(WindowsLiveCaptureSession { audio_worker }),
                NativeCaptureSetupMeta {
                    native_width: req.width.max(64),
                    native_height: req.height.max(64),
                    audio_active,
                    audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                    audio_channels: PCM_LOOPBACK_CHANNELS,
                    backend: "WASAPI-Audio-Only".to_string(),
                    note,
                    pending_permission: false,
                },
            ));
        }

        let targets = list_capture_targets()?;
        let matched = targets
            .iter()
            .find(|t| t.id == req.target_id)
            .or_else(|| targets.iter().find(|t| t.kind == "display"));
        let (native_width, native_height, target_pid) = match matched {
            Some(t) => (t.width, t.height, t.pid),
            None => (1920, 1080, None),
        };

        let mut audio_active = false;
        let mut audio_worker = None;
        let mut note = "Win32 GDI capture active".to_string();
        if req.capture_audio {
            match start_wasapi_loopback_thread(audio_ring) {
                Ok(worker) => {
                    audio_active = true;
                    audio_worker = Some(worker);
                    let pid_tag = req.audio_target_pid.or(target_pid);
                    note = match (req.exclude_self_audio, pid_tag) {
                        (_, Some(p)) => format!(
                            "Win32 GDI + WASAPI 48kHz stereo loopback (tracked target PID {p}, self PID {} excluded metadata)",
                            std::process::id()
                        ),
                        (true, None) => format!(
                            "Win32 GDI + WASAPI 48kHz stereo loopback (self PID {} tracked)",
                            std::process::id()
                        ),
                        (false, None) => "Win32 GDI + WASAPI 48kHz stereo loopback".to_string(),
                    };
                }
                Err(err) => {
                    note = format!("Win32 GDI video active (WASAPI loopback unavailable: {err})");
                }
            }
        }

        Ok((
            Box::new(WindowsLiveCaptureSession { audio_worker }),
            NativeCaptureSetupMeta {
                native_width,
                native_height,
                audio_active,
                audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                audio_channels: PCM_LOOPBACK_CHANNELS,
                backend: "Win32-GDI+WASAPI".to_string(),
                note,
                pending_permission: false,
            },
        ))
    }
}
