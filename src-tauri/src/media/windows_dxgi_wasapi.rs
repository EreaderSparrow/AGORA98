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
/// `DXGI_FORMAT_R8G8B8A8_UNORM`.
pub const DXGI_FORMAT_R8G8B8A8_UNORM: u32 = 28;
/// `DXGI_FORMAT_B8G8R8A8_UNORM` (desktop duplication native format).
pub const DXGI_FORMAT_B8G8R8A8_UNORM: u32 = 87;
/// `DXGI_FORMAT_B8G8R8X8_UNORM` (opaque desktop duplication variant).
pub const DXGI_FORMAT_B8G8R8X8_UNORM: u32 = 88;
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
            // NVENC: H.264 4:4:4, AV1 (Ada+) 4:2:0 only, HEVC 4:4:4, no VP9 encode.
            Self::Nvidia => EncoderCaps {
                h264: true,
                av1: true,
                hevc: true,
                vp9: false,
                h264_444: true,
                av1_444: false,
                hevc_444: true,
                vp9_444: false,
                max_fps: 360,
            },
            // AMF: H.264 / AV1 (RDNA3+) / HEVC 4:2:0 only.
            Self::Amd => EncoderCaps {
                h264: true,
                av1: true,
                hevc: true,
                vp9: false,
                h264_444: false,
                av1_444: false,
                hevc_444: false,
                vp9_444: false,
                max_fps: 360,
            },
            // QSV: H.264 / AV1 / HEVC / VP9, HEVC + VP9 4:4:4 on Xe-class silicon.
            Self::Intel => EncoderCaps {
                h264: true,
                av1: true,
                hevc: true,
                vp9: true,
                h264_444: false,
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

/// Converts a mapped `D3D11_USAGE_STAGING` (or top-down 32-bpp DIB) pitched pixel buffer into
/// tightly-packed `RGBA8` (`dst_w * dst_h * 4`), performing a 4-pixel-unrolled SIMD-friendly
/// swizzle when `dst_w == src_w && dst_h == src_h` or a single-pass direct 2x2 bilinear/box
/// downscale when `dst_w != src_w || dst_h != src_h` (zero intermediate full-resolution copy).
pub fn convert_dxgi_pitched_to_rgba_scaled(
    src: &[u8],
    src_pitch: usize,
    src_w: u32,
    src_h: u32,
    dxgi_format: u32,
    dst_w: u32,
    dst_h: u32,
    out_rgba: &mut Vec<u8>,
) -> Result<(), String> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return Err("Zero dimensions in DXGI pitched surface conversion".to_string());
    }
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let min_row_bytes = sw * 4;
    if src_pitch < min_row_bytes {
        return Err(format!(
            "DXGI mapped row_pitch ({src_pitch}) smaller than width*4 ({min_row_bytes})"
        ));
    }
    let min_src_len = (sh - 1)
        .checked_mul(src_pitch)
        .and_then(|v| v.checked_add(min_row_bytes))
        .ok_or_else(|| "DXGI mapped surface byte size overflow".to_string())?;
    if src.len() < min_src_len {
        return Err(format!(
            "DXGI mapped slice ({}) smaller than required ({min_src_len})",
            src.len()
        ));
    }
    if !matches!(
        dxgi_format,
        DXGI_FORMAT_B8G8R8A8_UNORM
            | DXGI_FORMAT_B8G8R8X8_UNORM
            | DXGI_FORMAT_R8G8B8A8_UNORM
            | DXGI_FORMAT_R10G10B10A2_UNORM
    ) {
        return Err(format!("Unsupported DXGI desktop format {dxgi_format}"));
    }

    out_rgba.resize(dw * dh * 4, 255);

    #[inline(always)]
    fn decode_rgb(px: &[u8], fmt: u32) -> (u8, u8, u8) {
        match fmt {
            DXGI_FORMAT_R8G8B8A8_UNORM => (px[0], px[1], px[2]),
            DXGI_FORMAT_R10G10B10A2_UNORM => {
                let v = u32::from_le_bytes([px[0], px[1], px[2], px[3]]);
                let r = ((v >> 2) & 0xFF) as u8;
                let g = ((v >> 12) & 0xFF) as u8;
                let b = ((v >> 22) & 0xFF) as u8;
                (r, g, b)
            }
            _ => (px[2], px[1], px[0]), // BGRA8 / BGRX8
        }
    }

    if sw == dw && sh == dh {
        let is_bgra8 = matches!(
            dxgi_format,
            DXGI_FORMAT_B8G8R8A8_UNORM | DXGI_FORMAT_B8G8R8X8_UNORM
        );
        let is_rgba8 = dxgi_format == DXGI_FORMAT_R8G8B8A8_UNORM;
        for y in 0..sh {
            let row_start = y * src_pitch;
            let src_row = &src[row_start..row_start + min_row_bytes];
            let dst_row = &mut out_rgba[y * min_row_bytes..(y + 1) * min_row_bytes];
            if is_bgra8 {
                for (s16, d16) in src_row.chunks_exact(16).zip(dst_row.chunks_exact_mut(16)) {
                    d16[0] = s16[2];
                    d16[1] = s16[1];
                    d16[2] = s16[0];
                    d16[3] = 255;
                    d16[4] = s16[6];
                    d16[5] = s16[5];
                    d16[6] = s16[4];
                    d16[7] = 255;
                    d16[8] = s16[10];
                    d16[9] = s16[9];
                    d16[10] = s16[8];
                    d16[11] = 255;
                    d16[12] = s16[14];
                    d16[13] = s16[13];
                    d16[14] = s16[12];
                    d16[15] = 255;
                }
                let rem = (sw / 4) * 16;
                for (sp, dp) in src_row[rem..]
                    .chunks_exact(4)
                    .zip(dst_row[rem..].chunks_exact_mut(4))
                {
                    dp[0] = sp[2];
                    dp[1] = sp[1];
                    dp[2] = sp[0];
                    dp[3] = 255;
                }
            } else if is_rgba8 {
                dst_row.copy_from_slice(src_row);
                for dp in dst_row.chunks_exact_mut(4) {
                    dp[3] = 255;
                }
            } else {
                for (sp, dp) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    let (r, g, b) = decode_rgb(sp, dxgi_format);
                    dp[0] = r;
                    dp[1] = g;
                    dp[2] = b;
                    dp[3] = 255;
                }
            }
        }
        return Ok(());
    }

    // Single-pass direct fixed-point 2x2 bilinear/box resample directly from pitched source into out_rgba!
    let mut x_lut: Vec<(usize, usize, u32)> = Vec::with_capacity(dw);
    for dx in 0..dw {
        let fx = if dw > 1 && sw > 1 {
            (((dx * 2 + 1) as u64) * (sw as u64) * 128) / (dw as u64)
        } else {
            0
        };
        let centered = fx.saturating_sub(128);
        let x0 = ((centered >> 8) as usize).min(sw - 1);
        let x1 = (x0 + 1).min(sw - 1);
        let wx = (centered & 0xFF) as u32;
        x_lut.push((x0 * 4, x1 * 4, wx));
    }

    let is_bgra8 = matches!(
        dxgi_format,
        DXGI_FORMAT_B8G8R8A8_UNORM | DXGI_FORMAT_B8G8R8X8_UNORM
    );

    for dy in 0..dh {
        let fy = if dh > 1 && sh > 1 {
            (((dy * 2 + 1) as u64) * (sh as u64) * 128) / (dh as u64)
        } else {
            0
        };
        let centered_y = fy.saturating_sub(128);
        let y0 = ((centered_y >> 8) as usize).min(sh - 1);
        let y1 = (y0 + 1).min(sh - 1);
        let wy = (centered_y & 0xFF) as u32;
        let inv_wy = 256 - wy;

        let r0_off = y0 * src_pitch;
        let r1_off = y1 * src_pitch;
        let row0 = &src[r0_off..r0_off + min_row_bytes];
        let row1 = &src[r1_off..r1_off + min_row_bytes];
        let out_row = &mut out_rgba[dy * dw * 4..(dy + 1) * dw * 4];

        if is_bgra8 {
            for (dx, &(ox0, ox1, wx)) in x_lut.iter().enumerate() {
                let inv_wx = 256 - wx;
                let w00 = inv_wx * inv_wy;
                let w01 = wx * inv_wy;
                let w10 = inv_wx * wy;
                let w11 = wx * wy;
                let out_off = dx * 4;
                let b = (row0[ox0] as u32) * w00
                    + (row0[ox1] as u32) * w01
                    + (row1[ox0] as u32) * w10
                    + (row1[ox1] as u32) * w11;
                let g = (row0[ox0 + 1] as u32) * w00
                    + (row0[ox1 + 1] as u32) * w01
                    + (row1[ox0 + 1] as u32) * w10
                    + (row1[ox1 + 1] as u32) * w11;
                let r = (row0[ox0 + 2] as u32) * w00
                    + (row0[ox1 + 2] as u32) * w01
                    + (row1[ox0 + 2] as u32) * w10
                    + (row1[ox1 + 2] as u32) * w11;
                out_row[out_off] = (r >> 16) as u8;
                out_row[out_off + 1] = (g >> 16) as u8;
                out_row[out_off + 2] = (b >> 16) as u8;
                out_row[out_off + 3] = 255;
            }
        } else {
            for (dx, &(ox0, ox1, wx)) in x_lut.iter().enumerate() {
                let inv_wx = 256 - wx;
                let w00 = inv_wx * inv_wy;
                let w01 = wx * inv_wy;
                let w10 = inv_wx * wy;
                let w11 = wx * wy;
                let (r00, g00, b00) = decode_rgb(&row0[ox0..ox0 + 4], dxgi_format);
                let (r01, g01, b01) = decode_rgb(&row0[ox1..ox1 + 4], dxgi_format);
                let (r10, g10, b10) = decode_rgb(&row1[ox0..ox0 + 4], dxgi_format);
                let (r11, g11, b11) = decode_rgb(&row1[ox1..ox1 + 4], dxgi_format);
                let out_off = dx * 4;
                out_row[out_off] =
                    (((r00 as u32) * w00 + (r01 as u32) * w01 + (r10 as u32) * w10 + (r11 as u32) * w11)
                        >> 16) as u8;
                out_row[out_off + 1] =
                    (((g00 as u32) * w00 + (g01 as u32) * w01 + (g10 as u32) * w10 + (g11 as u32) * w11)
                        >> 16) as u8;
                out_row[out_off + 2] =
                    (((b00 as u32) * w00 + (b01 as u32) * w01 + (b10 as u32) * w10 + (b11 as u32) * w11)
                        >> 16) as u8;
                out_row[out_off + 3] = 255;
            }
        }
    }

    Ok(())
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

    #[test]
    fn pitched_dxgi_bgra_unrolled_swizzle_and_single_pass_downscale() {
        // 7x4 pitched BGRA surface (tests 4-pixel unrolled loop + 3-pixel remainder + row padding)
        let src_w = 7u32;
        let src_h = 4u32;
        let pitch = 64usize;
        let mut pitched = vec![0u8; pitch * (src_h as usize)];
        for y in 0..src_h as usize {
            for x in 0..src_w as usize {
                let off = y * pitch + x * 4;
                pitched[off] = 0x11; // B
                pitched[off + 1] = 0x55; // G
                pitched[off + 2] = 0xCC; // R
                pitched[off + 3] = 0x00; // X/A
            }
        }

        let mut out_1to1 = Vec::new();
        convert_dxgi_pitched_to_rgba_scaled(
            &pitched,
            pitch,
            src_w,
            src_h,
            DXGI_FORMAT_B8G8R8A8_UNORM,
            src_w,
            src_h,
            &mut out_1to1,
        )
        .unwrap();
        assert_eq!(out_1to1.len(), (src_w * src_h * 4) as usize);
        for px in out_1to1.chunks_exact(4) {
            assert_eq!(px, &[0xCC, 0x55, 0x11, 255]);
        }

        // Single-pass downscale 7x4 -> 3x2 directly from pitched BGRA without intermediate copy
        let mut out_scaled = Vec::new();
        convert_dxgi_pitched_to_rgba_scaled(
            &pitched,
            pitch,
            src_w,
            src_h,
            DXGI_FORMAT_B8G8R8A8_UNORM,
            3,
            2,
            &mut out_scaled,
        )
        .unwrap();
        assert_eq!(out_scaled.len(), 3 * 2 * 4);
        for px in out_scaled.chunks_exact(4) {
            assert_eq!(px, &[0xCC, 0x55, 0x11, 255]);
        }
    }
}

#[cfg(target_os = "windows")]
pub mod live_capture {
    use core::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    use super::{
        convert_dxgi_pitched_to_rgba_scaled, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_B8G8R8X8_UNORM, DXGI_FORMAT_R10G10B10A2_UNORM,
        DXGI_FORMAT_R8G8B8A8_UNORM, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
    };
    use crate::media::uncapped_pipeline::{
        fit_thumbnail_dimensions, NativeCaptureSessionRequest, NativeCaptureSetupMeta,
        NativeCaptureTargetDescriptor, OsCaptureBackendSession, PcmLoopbackRing,
        PCM_LOOPBACK_CHANNELS, PCM_LOOPBACK_SAMPLE_RATE,
    };

    const SM_CXSCREEN: i32 = 0;
    const SM_CYSCREEN: i32 = 1;
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: i32 = 0x0000_0080;
    const MONITORINFOF_PRIMARY: u32 = 1;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SRCCOPY: u32 = 0x00CC_0020;
    const COLORONCOLOR: i32 = 3;
    const DIB_RGB_COLORS: u32 = 0;
    const BI_RGB: u32 = 0;
    const PW_RENDERFULLCONTENT: u32 = 2;

    const D3D_DRIVER_TYPE_UNKNOWN: u32 = 0;
    const D3D11_CREATE_DEVICE_BGRA_SUPPORT: u32 = 0x20;
    const D3D11_SDK_VERSION: u32 = 7;
    const D3D11_USAGE_STAGING: u32 = 3;
    const D3D11_CPU_ACCESS_READ: u32 = 0x0002_0000;
    const D3D11_MAP_READ: u32 = 1;
    const DXGI_ERROR_NOT_FOUND: i32 = 0x887A_0002u32 as i32;
    const DXGI_ERROR_ACCESS_LOST: i32 = 0x887A_0026u32 as i32;
    const DXGI_ERROR_WAIT_TIMEOUT: i32 = 0x887A_0027u32 as i32;
    const DXGI_ERROR_INVALID_CALL: i32 = 0x887A_0001u32 as i32;
    const DXGI_ERROR_SESSION_DISCONNECTED: i32 = 0x887A_0028u32 as i32;
    const MONITOR_CACHE_TTL: Duration = Duration::from_secs(2);

    const COINIT_MULTITHREADED: u32 = 0;
    const CLSCTX_ALL: u32 = 0x17;
    const AUDCLNT_SHAREMODE_SHARED: u32 = 0;
    const AUDCLNT_STREAMFLAGS_LOOPBACK: u32 = 0x0002_0000;
    const AUDCLNT_BUFFERFLAGS_SILENT: u32 = 0x2;
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
    const VT_BLOB: u16 = 65;
    const E_NOINTERFACE: i32 = 0x8000_4002u32 as i32;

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

    #[repr(C)]
    struct AudioClientActivationParams {
        activation_type: u32,
        target_process_id: u32,
        process_loopback_mode: u32,
    }

    #[repr(C)]
    struct Blob {
        cb_size: u32,
        p_blob_data: *mut u8,
    }

    #[repr(C)]
    struct PropVariantBlob {
        vt: u16,
        w_reserved1: u16,
        w_reserved2: u16,
        w_reserved3: u16,
        blob: Blob,
    }

    const IID_IUNKNOWN: Guid = Guid {
        data1: 0x0000_0000,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };
    const IID_IAGILE_OBJECT: Guid = Guid {
        data1: 0x94EA_2B94,
        data2: 0xE9CC,
        data3: 0x49E0,
        data4: [0xC0, 0xFF, 0xEE, 0x64, 0xCA, 0x8F, 0x5B, 0x90],
    };
    const IID_IACTIVATE_AUDIO_INTERFACE_COMPLETION_HANDLER: Guid = Guid {
        data1: 0x41D9_49AB,
        data2: 0x9862,
        data3: 0x444A,
        data4: [0x80, 0xF6, 0xC2, 0x61, 0x33, 0x4D, 0xA5, 0xEB],
    };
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
        fn SetStretchBltMode(hdc: *mut c_void, mode: i32) -> i32;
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
        fn StretchBlt(
            hdc_dest: *mut c_void,
            x_dest: i32,
            y_dest: i32,
            w_dest: i32,
            h_dest: i32,
            hdc_src: *mut c_void,
            x_src: i32,
            y_src: i32,
            w_src: i32,
            h_src: i32,
            rop: u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcessId() -> u32;
        fn LoadLibraryA(lp_lib_file_name: *const u8) -> *mut c_void;
        fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const u8) -> *mut c_void;
        fn FreeLibrary(h_lib_module: *mut c_void) -> i32;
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

    #[derive(Clone)]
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
                backend: "DXGI-OutputDuplication+WASAPI".to_string(),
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

    struct CachedGdiSurface {
        mem_dc: *mut c_void,
        hbmp: *mut c_void,
        old_obj: *mut c_void,
        bits_ptr: *mut c_void,
        width: u32,
        height: u32,
    }

    // SAFETY: Each `CachedGdiSurface` is owned exclusively by a single capture session / thread
    // and never aliased across threads.
    unsafe impl Send for CachedGdiSurface {}

    impl Default for CachedGdiSurface {
        fn default() -> Self {
            Self {
                mem_dc: core::ptr::null_mut(),
                hbmp: core::ptr::null_mut(),
                old_obj: core::ptr::null_mut(),
                bits_ptr: core::ptr::null_mut(),
                width: 0,
                height: 0,
            }
        }
    }

    impl CachedGdiSurface {
        fn release(&mut self) {
            if !self.mem_dc.is_null() && !self.old_obj.is_null() {
                unsafe { SelectObject(self.mem_dc, self.old_obj) };
                self.old_obj = core::ptr::null_mut();
            }
            if !self.hbmp.is_null() {
                unsafe { DeleteObject(self.hbmp) };
                self.hbmp = core::ptr::null_mut();
            }
            if !self.mem_dc.is_null() {
                unsafe { DeleteDC(self.mem_dc) };
                self.mem_dc = core::ptr::null_mut();
            }
            self.bits_ptr = core::ptr::null_mut();
            self.width = 0;
            self.height = 0;
        }

        fn ensure(
            &mut self,
            src_dc: *mut c_void,
            width: u32,
            height: u32,
        ) -> Result<(*mut c_void, *mut c_void), String> {
            if self.width == width
                && self.height == height
                && !self.mem_dc.is_null()
                && !self.hbmp.is_null()
                && !self.bits_ptr.is_null()
            {
                return Ok((self.mem_dc, self.bits_ptr));
            }
            self.release();

            let mem_dc = unsafe { CreateCompatibleDC(src_dc) };
            if mem_dc.is_null() {
                return Err("Win32 CreateCompatibleDC returned null".to_string());
            }

            let bmi = BitmapInfo {
                bmi_header: BitmapInfoHeader {
                    bi_size: core::mem::size_of::<BitmapInfoHeader>() as u32,
                    bi_width: width as i32,
                    bi_height: -(height as i32), // Top-down DIB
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
                    mem_dc,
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
                unsafe { DeleteDC(mem_dc) };
                return Err("Win32 CreateDIBSection failed".to_string());
            }
            let old_obj = unsafe { SelectObject(mem_dc, hbmp) };
            self.mem_dc = mem_dc;
            self.hbmp = hbmp;
            self.old_obj = old_obj;
            self.bits_ptr = bits_ptr;
            self.width = width;
            self.height = height;
            Ok((mem_dc, bits_ptr))
        }
    }

    impl Drop for CachedGdiSurface {
        fn drop(&mut self) {
            self.release();
        }
    }

    fn capture_win32_target_rgba_scaled(
        target_id: &str,
        target_dims: Option<(u32, u32)>,
        fit_aspect: bool,
        cached_monitors: Option<&[WinMonitor]>,
        capture_surface: &mut CachedGdiSurface,
        window_stage: &mut CachedGdiSurface,
        out_rgba: &mut Vec<u8>,
    ) -> Result<(u32, u32), String> {
        let (hwnd_target, src_x, src_y, src_w, src_h, is_window) =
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
                let owned_mons;
                let mons: &[WinMonitor] = match cached_monitors {
                    Some(m) if !m.is_empty() => m,
                    _ => {
                        owned_mons = enumerate_monitors();
                        &owned_mons
                    }
                };
                let mon = mons.get(idx).or_else(|| mons.first()).ok_or_else(|| {
                    "No Windows displays available for capture".to_string()
                })?;
                (core::ptr::null_mut(), mon.left, mon.top, mon.width, mon.height, false)
            };

        let (dst_w, dst_h) = match target_dims {
            Some((tw, th)) if fit_aspect => fit_thumbnail_dimensions(src_w, src_h, tw, th),
            Some((tw, th)) if tw >= 2 && th >= 2 => (tw, th),
            _ => (src_w, src_h),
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

        let (mem_dc_raw, bits_ptr) = capture_surface.ensure(src_dc_raw, dst_w, dst_h)?;
        let needs_scale = dst_w != src_w || dst_h != src_h;

        // Fast GDI path:
        // - Uses COLORONCOLOR (3) instead of HALFTONE (4) (<1.5ms vs 35ms in win32kfull.sys).
        // - Uses SRCCOPY ONLY (NEVER CAPTUREBLT) so DirectX 11/12 flip-model games (Rocket League, etc.)
        //   never suffer a forced synchronous DWM composition stall.
        let blt_ok = unsafe {
            if is_window {
                if !needs_scale {
                    if PrintWindow(hwnd_target, mem_dc_raw, PW_RENDERFULLCONTENT) != 0 {
                        true
                    } else {
                        BitBlt(
                            mem_dc_raw,
                            0,
                            0,
                            dst_w as i32,
                            dst_h as i32,
                            src_dc_raw,
                            0,
                            0,
                            SRCCOPY,
                        ) != 0
                    }
                } else {
                    let (stage_dc, _) = window_stage.ensure(src_dc_raw, src_w, src_h)?;
                    let captured = if PrintWindow(hwnd_target, stage_dc, PW_RENDERFULLCONTENT) != 0 {
                        true
                    } else {
                        BitBlt(
                            stage_dc,
                            0,
                            0,
                            src_w as i32,
                            src_h as i32,
                            src_dc_raw,
                            0,
                            0,
                            SRCCOPY,
                        ) != 0
                    };
                    if captured {
                        let _ = SetStretchBltMode(mem_dc_raw, COLORONCOLOR);
                        StretchBlt(
                            mem_dc_raw,
                            0,
                            0,
                            dst_w as i32,
                            dst_h as i32,
                            stage_dc,
                            0,
                            0,
                            src_w as i32,
                            src_h as i32,
                            SRCCOPY,
                        ) != 0
                    } else {
                        false
                    }
                }
            } else if !needs_scale {
                BitBlt(
                    mem_dc_raw,
                    0,
                    0,
                    dst_w as i32,
                    dst_h as i32,
                    src_dc_raw,
                    src_x,
                    src_y,
                    SRCCOPY,
                ) != 0
            } else {
                let _ = SetStretchBltMode(mem_dc_raw, COLORONCOLOR);
                StretchBlt(
                    mem_dc_raw,
                    0,
                    0,
                    dst_w as i32,
                    dst_h as i32,
                    src_dc_raw,
                    src_x,
                    src_y,
                    src_w as i32,
                    src_h as i32,
                    SRCCOPY,
                ) != 0
            }
        };
        if !blt_ok {
            return Err("Win32 BitBlt/StretchBlt/PrintWindow capture failed".to_string());
        }

        let row_pitch = (dst_w as usize) * 4;
        let pixel_bytes = row_pitch * (dst_h as usize);
        let bgra = unsafe { core::slice::from_raw_parts(bits_ptr as *const u8, pixel_bytes) };
        convert_dxgi_pitched_to_rgba_scaled(
            bgra,
            row_pitch,
            dst_w,
            dst_h,
            DXGI_FORMAT_B8G8R8A8_UNORM,
            dst_w,
            dst_h,
            out_rgba,
        )?;
        Ok((dst_w, dst_h))
    }

    pub fn capture_thumbnail_rgba(
        target_id: &str,
        max_width: u32,
        max_height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let mut capture_surface = CachedGdiSurface::default();
        let mut window_stage = CachedGdiSurface::default();
        let mut out = Vec::new();
        let (w, h) = capture_win32_target_rgba_scaled(
            target_id,
            Some((max_width, max_height)),
            true,
            None,
            &mut capture_surface,
            &mut window_stage,
            &mut out,
        )?;
        Ok((w, h, out))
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

    struct HModuleGuard(*mut c_void);
    impl Drop for HModuleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FreeLibrary(self.0) };
                self.0 = core::ptr::null_mut();
            }
        }
    }

    struct CompletionSlot {
        result: Option<(i32, usize)>,
        cancelled: bool,
    }

    #[repr(C)]
    struct CompletionHandlerVtbl {
        query_interface:
            unsafe extern "system" fn(*mut ProcessLoopbackHandler, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut ProcessLoopbackHandler) -> u32,
        release: unsafe extern "system" fn(*mut ProcessLoopbackHandler) -> u32,
        activate_completed: unsafe extern "system" fn(*mut ProcessLoopbackHandler, *mut ComObj) -> i32,
    }

    #[repr(C)]
    struct ProcessLoopbackHandler {
        vtbl: *const CompletionHandlerVtbl,
        ref_count: AtomicU32,
        signal: Arc<(parking_lot::Mutex<CompletionSlot>, parking_lot::Condvar)>,
    }

    unsafe extern "system" fn plh_query_interface(
        this: *mut ProcessLoopbackHandler,
        riid: *const Guid,
        ppv: *mut *mut c_void,
    ) -> i32 {
        if ppv.is_null() {
            return -2147467261; // E_POINTER
        }
        *ppv = core::ptr::null_mut();
        if riid.is_null() {
            return E_NOINTERFACE;
        }
        let iid = *riid;
        if iid == IID_IUNKNOWN
            || iid == IID_IAGILE_OBJECT
            || iid == IID_IACTIVATE_AUDIO_INTERFACE_COMPLETION_HANDLER
        {
            (*this).ref_count.fetch_add(1, Ordering::Relaxed);
            *ppv = this as *mut c_void;
            0 // S_OK
        } else {
            E_NOINTERFACE
        }
    }

    unsafe extern "system" fn plh_add_ref(this: *mut ProcessLoopbackHandler) -> u32 {
        (*this).ref_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    unsafe extern "system" fn plh_release(this: *mut ProcessLoopbackHandler) -> u32 {
        let prev = (*this).ref_count.fetch_sub(1, Ordering::AcqRel);
        let next = prev.saturating_sub(1);
        if next == 0 {
            drop(Box::from_raw(this));
        }
        next
    }

    unsafe extern "system" fn plh_activate_completed(
        this: *mut ProcessLoopbackHandler,
        operation: *mut ComObj,
    ) -> i32 {
        let mut act_hr: i32 = -1;
        let mut unk_ptr: *mut c_void = core::ptr::null_mut();
        if !operation.is_null() {
            // IActivateAudioInterfaceAsyncOperation::GetActivateResult (slot 3)
            type FnGetActivateResult =
                unsafe extern "system" fn(*mut ComObj, *mut i32, *mut *mut c_void) -> i32;
            let get_res: FnGetActivateResult = core::mem::transmute(*(*operation).vtbl.add(3));
            let call_hr = get_res(operation, &mut act_hr, &mut unk_ptr);
            if call_hr < 0 {
                act_hr = call_hr;
                unk_ptr = core::ptr::null_mut();
            }
        }

        let (lock, cvar) = &*(*this).signal;
        let mut slot = lock.lock();
        if slot.cancelled {
            if !unk_ptr.is_null() {
                drop(ComPtr(unk_ptr as *mut ComObj));
            }
        } else {
            slot.result = Some((act_hr, unk_ptr as usize));
            cvar.notify_all();
        }
        0 // S_OK
    }

    static PROCESS_LOOPBACK_HANDLER_VTBL: CompletionHandlerVtbl = CompletionHandlerVtbl {
        query_interface: plh_query_interface,
        add_ref: plh_add_ref,
        release: plh_release,
        activate_completed: plh_activate_completed,
    };

    /// Attempts Windows 10 2004+ / Win11 WASAPI Process Loopback activation via
    /// `ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ...)` so NT98's own voice playback
    /// is excluded at the OS mixer level (or a single target game PID tree is isolated).
    fn try_activate_process_loopback_client(
        target_pid: u32,
        loopback_mode: u32,
    ) -> Result<(ComPtr, HModuleGuard), String> {
        let mmdevapi = unsafe { LoadLibraryA(b"mmdevapi.dll\0".as_ptr()) };
        if mmdevapi.is_null() {
            return Err("LoadLibraryA(mmdevapi.dll) failed".to_string());
        }
        let mod_guard = HModuleGuard(mmdevapi);

        let proc_ptr = unsafe {
            GetProcAddress(mmdevapi, b"ActivateAudioInterfaceAsync\0".as_ptr())
        };
        if proc_ptr.is_null() {
            return Err("ActivateAudioInterfaceAsync unavailable on this Windows version".to_string());
        }

        type FnActivateAudioInterfaceAsync = unsafe extern "system" fn(
            *const u16,
            *const Guid,
            *mut c_void,
            *mut c_void,
            *mut *mut c_void,
        ) -> i32;
        let activate_async: FnActivateAudioInterfaceAsync = unsafe { core::mem::transmute(proc_ptr) };

        let mut activation_params = AudioClientActivationParams {
            activation_type: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            target_process_id: target_pid,
            process_loopback_mode: loopback_mode,
        };
        let mut prop_variant = PropVariantBlob {
            vt: VT_BLOB,
            w_reserved1: 0,
            w_reserved2: 0,
            w_reserved3: 0,
            blob: Blob {
                cb_size: core::mem::size_of::<AudioClientActivationParams>() as u32,
                p_blob_data: &mut activation_params as *mut AudioClientActivationParams as *mut u8,
            },
        };

        let signal = Arc::new((
            parking_lot::Mutex::new(CompletionSlot {
                result: None,
                cancelled: false,
            }),
            parking_lot::Condvar::new(),
        ));
        let handler_raw = Box::into_raw(Box::new(ProcessLoopbackHandler {
            vtbl: &PROCESS_LOOPBACK_HANDLER_VTBL,
            ref_count: AtomicU32::new(1),
            signal: Arc::clone(&signal),
        }));
        let _handler_guard = ComPtr(handler_raw as *mut ComObj);

        // UTF-16 null-terminated "VAD\\Process_Loopback"
        let vad_utf16: Vec<u16> = super::VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
            .encode_utf16()
            .chain(core::iter::once(0u16))
            .collect();

        let mut async_op_raw: *mut c_void = core::ptr::null_mut();
        let hr = unsafe {
            activate_async(
                vad_utf16.as_ptr(),
                &IID_IAUDIO_CLIENT,
                &mut prop_variant as *mut PropVariantBlob as *mut c_void,
                handler_raw as *mut c_void,
                &mut async_op_raw,
            )
        };
        if hr < 0 {
            let mut slot = signal.0.lock();
            slot.cancelled = true;
            return Err(format!("ActivateAudioInterfaceAsync failed (hr=0x{hr:08x})"));
        }
        let _async_op_guard = ComPtr(async_op_raw as *mut ComObj);

        let (lock, cvar) = &*signal;
        let mut slot = lock.lock();
        if slot.result.is_none() {
            let _ = cvar.wait_for(&mut slot, Duration::from_millis(1500));
        }
        let Some((act_hr, unk_addr)) = slot.result.take() else {
            slot.cancelled = true;
            return Err("Timed out waiting for WASAPI Process Loopback activation".to_string());
        };
        drop(slot);

        if act_hr < 0 || unk_addr == 0 {
            if unk_addr != 0 {
                drop(ComPtr(unk_addr as *mut ComObj));
            }
            return Err(format!("Process Loopback activation failed (hr=0x{act_hr:08x})"));
        }

        let unk = ComPtr(unk_addr as *mut ComObj);
        // QueryInterface(&IID_IAUDIO_CLIENT) (slot 0) to guarantee exact IAudioClient pointer.
        type FnQueryInterface =
            unsafe extern "system" fn(*mut ComObj, *const Guid, *mut *mut c_void) -> i32;
        let mut client_raw: *mut c_void = core::ptr::null_mut();
        let hr_qi = unsafe {
            let qi: FnQueryInterface = core::mem::transmute(unk.vtbl_fn(0));
            qi(unk.0, &IID_IAUDIO_CLIENT, &mut client_raw)
        };
        if hr_qi < 0 || client_raw.is_null() {
            return Err(format!("QueryInterface(IAudioClient) failed (hr=0x{hr_qi:08x})"));
        }

        Ok((ComPtr(client_raw as *mut ComObj), mod_guard))
    }

    #[derive(Clone, Debug)]
    enum WasapiLoopbackMode {
        ProcessExcludeSelf(u32),
        ProcessIncludeTarget(u32),
        DefaultEndpointFallback,
    }

    struct WasapiLoopbackWorker {
        stop_flag: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
        mode: WasapiLoopbackMode,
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

    fn start_wasapi_loopback_thread(
        ring: Arc<PcmLoopbackRing>,
        exclude_self_audio: bool,
        target_pid: Option<u32>,
    ) -> Result<WasapiLoopbackWorker, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<WasapiLoopbackMode, String>>(1);

        let handle = std::thread::Builder::new()
            .name("nt98-wasapi-loopback".to_string())
            .spawn(move || {
                let init_res = run_wasapi_loopback_loop(
                    ring,
                    exclude_self_audio,
                    target_pid,
                    thread_stop,
                    tx,
                );
                let _ = init_res;
            })
            .map_err(|e| format!("Failed spawning WASAPI thread: {e}"))?;

        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(mode)) => Ok(WasapiLoopbackWorker {
                stop_flag,
                join: Some(handle),
                mode,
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
        exclude_self_audio: bool,
        target_pid: Option<u32>,
        stop_flag: Arc<AtomicBool>,
        ready_tx: std::sync::mpsc::SyncSender<Result<WasapiLoopbackMode, String>>,
    ) -> Result<(), String> {
        let hr_co = unsafe { CoInitializeEx(core::ptr::null_mut(), COINIT_MULTITHREADED) };
        if hr_co < 0 && hr_co != -2147417850i32 {
            // RPC_E_CHANGED_MODE = 0x80010106 (-2147417850)
            let err = format!("CoInitializeEx failed (hr=0x{hr_co:08x})");
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
        let _co_guard = CoInitGuard(hr_co >= 0);

        type FnInitialize = unsafe extern "system" fn(
            *mut ComObj,
            u32,
            u32,
            i64,
            i64,
            *const WaveFormatEx,
            *const Guid,
        ) -> i32;

        // First attempt Windows 10 2004+ / Win11 WASAPI Process Loopback so NT98's own voice
        // output is excluded at the OS mixer level (or a specific target game PID tree is isolated).
        let self_pid = unsafe { GetCurrentProcessId() };
        let mut _mmdevapi_guard: Option<HModuleGuard> = None;
        let mut _fmt_guard: Option<CoTaskMemGuard> = None;
        let mut chosen_client: Option<(ComPtr, WasapiLoopbackMode, u32, u16, u16, usize, bool)> = None;

        let process_loopback_attempts: Vec<(u32, u32, WasapiLoopbackMode)> = {
            let mut v = Vec::new();
            if let Some(pid) = target_pid.filter(|&p| p != 0 && p != self_pid) {
                v.push((
                    pid,
                    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                    WasapiLoopbackMode::ProcessIncludeTarget(pid),
                ));
            }
            if exclude_self_audio && self_pid != 0 {
                v.push((
                    self_pid,
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                    WasapiLoopbackMode::ProcessExcludeSelf(self_pid),
                ));
            }
            v
        };

        for (pid, mode_flag, mode_tag) in process_loopback_attempts {
            if let Ok((client, mod_guard)) = try_activate_process_loopback_client(pid, mode_flag) {
                // Process Loopback clients do not support GetMixFormat; supply 48kHz stereo float
                // directly (falling back to 48kHz stereo s16 PCM if float is rejected).
                let float_wfx = WaveFormatEx {
                    w_format_tag: WAVE_FORMAT_IEEE_FLOAT,
                    n_channels: 2,
                    n_samples_per_sec: PCM_LOOPBACK_SAMPLE_RATE,
                    n_avg_bytes_per_sec: PCM_LOOPBACK_SAMPLE_RATE * 8,
                    n_block_align: 8,
                    w_bits_per_sample: 32,
                    cb_size: 0,
                };
                let hr_float = unsafe {
                    let f: FnInitialize = core::mem::transmute(client.vtbl_fn(3));
                    f(
                        client.0,
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        400_000,
                        0,
                        &float_wfx,
                        core::ptr::null(),
                    )
                };
                if hr_float >= 0 {
                    _mmdevapi_guard = Some(mod_guard);
                    chosen_client = Some((
                        client,
                        mode_tag,
                        PCM_LOOPBACK_SAMPLE_RATE,
                        2,
                        32,
                        8,
                        true,
                    ));
                    break;
                }
                let pcm_wfx = WaveFormatEx {
                    w_format_tag: WAVE_FORMAT_PCM,
                    n_channels: 2,
                    n_samples_per_sec: PCM_LOOPBACK_SAMPLE_RATE,
                    n_avg_bytes_per_sec: PCM_LOOPBACK_SAMPLE_RATE * 4,
                    n_block_align: 4,
                    w_bits_per_sample: 16,
                    cb_size: 0,
                };
                let hr_pcm = unsafe {
                    let f: FnInitialize = core::mem::transmute(client.vtbl_fn(3));
                    f(
                        client.0,
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        400_000,
                        0,
                        &pcm_wfx,
                        core::ptr::null(),
                    )
                };
                if hr_pcm >= 0 {
                    _mmdevapi_guard = Some(mod_guard);
                    chosen_client = Some((
                        client,
                        mode_tag,
                        PCM_LOOPBACK_SAMPLE_RATE,
                        2,
                        16,
                        4,
                        false,
                    ));
                    break;
                }
            }
        }

        // Fallback to classic default render endpoint loopback on older Windows or if Process Loopback failed.
        let (audio_client, active_mode, raw_rate, raw_channels, bits_per_sample, block_align, is_float) =
            if let Some(ok) = chosen_client {
                ok
            } else {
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
                _fmt_guard = Some(CoTaskMemGuard(fmt_ptr));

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
                (
                    audio_client,
                    WasapiLoopbackMode::DefaultEndpointFallback,
                    raw_rate,
                    raw_channels,
                    bits_per_sample,
                    block_align,
                    is_float,
                )
            };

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

        let _ = ready_tx.send(Ok(active_mode));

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

    // -----------------------------------------------------------------------
    // Real GPU D3D11 + IDXGIOutputDuplication Capture (raw FFI, zero crates)
    // -----------------------------------------------------------------------

    const IID_IDXGI_FACTORY1: Guid = Guid {
        data1: 0x770A_AE78,
        data2: 0xF26F,
        data3: 0x4DBA,
        data4: [0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87],
    };
    const IID_IDXGI_OUTPUT1: Guid = Guid {
        data1: 0x00CD_DEA8,
        data2: 0x939B,
        data3: 0x4B83,
        data4: [0xA3, 0x40, 0xA6, 0x85, 0x22, 0x66, 0x66, 0xCC],
    };
    const IID_ID3D11_RESOURCE: Guid = Guid {
        data1: 0xDC8E_63F3,
        data2: 0xD12B,
        data3: 0x4952,
        data4: [0xB4, 0x7B, 0x5E, 0x45, 0x02, 0x6A, 0x86, 0x2D],
    };
    const IID_ID3D11_TEXTURE2D: Guid = Guid {
        data1: 0x6F15_AAF2,
        data2: 0xD208,
        data3: 0x4E89,
        data4: [0x9A, 0xB4, 0x48, 0x95, 0x35, 0xD3, 0x4F, 0x9C],
    };

    #[repr(C)]
    struct DxgiOutputDesc {
        device_name: [u16; 32],
        desktop_coordinates: Rect,
        attached_to_desktop: i32,
        rotation: u32,
        monitor: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct DxgiOutduplPointerPosition {
        x: i32,
        y: i32,
        visible: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct DxgiOutduplFrameInfo {
        last_present_time: i64,
        last_mouse_update_time: i64,
        accumulated_frames: u32,
        rects_coalesced: i32,
        protected_content_masked_out: i32,
        pointer_position: DxgiOutduplPointerPosition,
        total_metadata_buffer_size: u32,
        pointer_shape_buffer_size: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct DxgiSampleDesc {
        count: u32,
        quality: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct D3d11Texture2dDesc {
        width: u32,
        height: u32,
        mip_levels: u32,
        array_size: u32,
        format: u32,
        sample_desc: DxgiSampleDesc,
        usage: u32,
        bind_flags: u32,
        cpu_access_flags: u32,
        misc_flags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct D3d11MappedSubresource {
        p_data: *mut c_void,
        row_pitch: u32,
        depth_pitch: u32,
    }

    struct DuplReleaseFrameGuard(*mut ComObj);
    impl DuplReleaseFrameGuard {
        fn release_now(&mut self) {
            if !self.0.is_null() {
                // IDXGIOutputDuplication::ReleaseFrame = slot 14
                type FnReleaseFrame = unsafe extern "system" fn(*mut ComObj) -> i32;
                unsafe {
                    let f: FnReleaseFrame = core::mem::transmute(*(*self.0).vtbl.add(14));
                    let _ = f(self.0);
                }
                self.0 = core::ptr::null_mut();
            }
        }
    }
    impl Drop for DuplReleaseFrameGuard {
        fn drop(&mut self) {
            self.release_now();
        }
    }

    struct D3d11UnmapGuard {
        ctx: *mut ComObj,
        res: *mut ComObj,
    }
    impl Drop for D3d11UnmapGuard {
        fn drop(&mut self) {
            if !self.ctx.is_null() && !self.res.is_null() {
                // ID3D11DeviceContext::Unmap = slot 15
                type FnUnmap = unsafe extern "system" fn(*mut ComObj, *mut ComObj, u32);
                unsafe {
                    let f: FnUnmap = core::mem::transmute(*(*self.ctx).vtbl.add(15));
                    f(self.ctx, self.res, 0);
                }
            }
        }
    }

    enum DxgiCaptureOutcome {
        FrameReady(u32, u32),
        FallbackToGdi,
        AccessLost,
    }

    /// Hardware `IDXGIOutputDuplication` + `D3D11_USAGE_STAGING` desktop capturer.
    ///
    /// Note field order: COM interfaces MUST drop BEFORE `_d3d11_mod` and `_dxgi_mod`
    /// call `FreeLibrary`.
    struct DxgiOutputDuplicator {
        staging_tex: Option<ComPtr>,
        staging_width: u32,
        staging_height: u32,
        staging_format: u32,
        dupl: ComPtr,
        context: ComPtr,
        device: ComPtr,
        src_width: u32,
        src_height: u32,
        has_staged_frame: bool,
        last_written_dims: Option<(u32, u32)>,
        _d3d11_mod: HModuleGuard,
        _dxgi_mod: HModuleGuard,
    }

    // SAFETY: Owned exclusively by a single capture session / worker thread (`OsCaptureBackendSession: Send`).
    unsafe impl Send for DxgiOutputDuplicator {}

    impl DxgiOutputDuplicator {
        fn open(display_idx: usize, target_mon: &WinMonitor) -> Result<Self, String> {
            let dxgi_handle = unsafe { LoadLibraryA(b"dxgi.dll\0".as_ptr()) };
            if dxgi_handle.is_null() {
                return Err("LoadLibraryA(dxgi.dll) failed".to_string());
            }
            let dxgi_mod = HModuleGuard(dxgi_handle);

            let d3d11_handle = unsafe { LoadLibraryA(b"d3d11.dll\0".as_ptr()) };
            if d3d11_handle.is_null() {
                return Err("LoadLibraryA(d3d11.dll) failed".to_string());
            }
            let d3d11_mod = HModuleGuard(d3d11_handle);

            let create_factory_ptr =
                unsafe { GetProcAddress(dxgi_handle, b"CreateDXGIFactory1\0".as_ptr()) };
            if create_factory_ptr.is_null() {
                return Err("GetProcAddress(CreateDXGIFactory1) failed".to_string());
            }
            let d3d11_create_ptr =
                unsafe { GetProcAddress(d3d11_handle, b"D3D11CreateDevice\0".as_ptr()) };
            if d3d11_create_ptr.is_null() {
                return Err("GetProcAddress(D3D11CreateDevice) failed".to_string());
            }

            type FnCreateDxgiFactory1 =
                unsafe extern "system" fn(*const Guid, *mut *mut ComObj) -> i32;
            type FnD3d11CreateDevice = unsafe extern "system" fn(
                *mut ComObj,
                u32,
                *mut c_void,
                u32,
                *const u32,
                u32,
                u32,
                *mut *mut ComObj,
                *mut u32,
                *mut *mut ComObj,
            ) -> i32;

            let create_factory: FnCreateDxgiFactory1 =
                unsafe { core::mem::transmute(create_factory_ptr) };
            let d3d11_create: FnD3d11CreateDevice =
                unsafe { core::mem::transmute(d3d11_create_ptr) };

            let mut factory_raw: *mut ComObj = core::ptr::null_mut();
            let hr_fac = unsafe { create_factory(&IID_IDXGI_FACTORY1, &mut factory_raw) };
            if hr_fac < 0 || factory_raw.is_null() {
                return Err(format!("CreateDXGIFactory1 failed (hr=0x{:08x})", hr_fac as u32));
            }
            let factory = ComPtr(factory_raw);

            // IDXGIFactory1::EnumAdapters1 = slot 12
            type FnEnumAdapters1 =
                unsafe extern "system" fn(*mut ComObj, u32, *mut *mut ComObj) -> i32;
            // IDXGIAdapter::EnumOutputs = slot 7
            type FnEnumOutputs =
                unsafe extern "system" fn(*mut ComObj, u32, *mut *mut ComObj) -> i32;
            // IDXGIOutput::GetDesc = slot 7
            type FnGetOutputDesc =
                unsafe extern "system" fn(*mut ComObj, *mut DxgiOutputDesc) -> i32;

            let mut exact_match: Option<(ComPtr, ComPtr, u32, u32)> = None;
            let mut index_match: Option<(ComPtr, ComPtr, u32, u32)> = None;
            let mut first_attached: Option<(ComPtr, ComPtr, u32, u32)> = None;
            let mut attached_seen = 0usize;

            'adapter_loop: for adapter_i in 0..16u32 {
                let mut adapter_raw: *mut ComObj = core::ptr::null_mut();
                let hr_ad = unsafe {
                    let f: FnEnumAdapters1 = core::mem::transmute(factory.vtbl_fn(12));
                    f(factory.0, adapter_i, &mut adapter_raw)
                };
                if hr_ad == DXGI_ERROR_NOT_FOUND || hr_ad < 0 || adapter_raw.is_null() {
                    break;
                }
                let adapter = ComPtr(adapter_raw);

                for output_i in 0..16u32 {
                    let mut output_raw: *mut ComObj = core::ptr::null_mut();
                    let hr_out = unsafe {
                        let f: FnEnumOutputs = core::mem::transmute(adapter.vtbl_fn(7));
                        f(adapter.0, output_i, &mut output_raw)
                    };
                    if hr_out == DXGI_ERROR_NOT_FOUND || hr_out < 0 || output_raw.is_null() {
                        break;
                    }
                    let output = ComPtr(output_raw);

                    let mut desc = DxgiOutputDesc {
                        device_name: [0u16; 32],
                        desktop_coordinates: Rect::default(),
                        attached_to_desktop: 0,
                        rotation: 0,
                        monitor: core::ptr::null_mut(),
                    };
                    let hr_desc = unsafe {
                        let f: FnGetOutputDesc = core::mem::transmute(output.vtbl_fn(7));
                        f(output.0, &mut desc)
                    };
                    if hr_desc < 0 || desc.attached_to_desktop == 0 {
                        continue;
                    }

                    let ow = (desc.desktop_coordinates.right - desc.desktop_coordinates.left)
                        .max(64) as u32;
                    let oh = (desc.desktop_coordinates.bottom - desc.desktop_coordinates.top)
                        .max(64) as u32;
                    let dev_name = utf16_slice_to_string(&desc.device_name);

                    let add_ref_clone = |p: &ComPtr| -> ComPtr {
                        type FnAddRef = unsafe extern "system" fn(*mut ComObj) -> u32;
                        unsafe {
                            let add: FnAddRef = core::mem::transmute(p.vtbl_fn(1));
                            add(p.0);
                        }
                        ComPtr(p.0)
                    };

                    if first_attached.is_none() {
                        first_attached =
                            Some((add_ref_clone(&adapter), add_ref_clone(&output), ow, oh));
                    }
                    if attached_seen == display_idx {
                        index_match =
                            Some((add_ref_clone(&adapter), add_ref_clone(&output), ow, oh));
                    }
                    attached_seen += 1;

                    let coords_match = desc.desktop_coordinates.left == target_mon.left
                        && desc.desktop_coordinates.top == target_mon.top;
                    let name_match = !target_mon.device_name.is_empty()
                        && !dev_name.is_empty()
                        && dev_name.eq_ignore_ascii_case(&target_mon.device_name);
                    if coords_match || name_match {
                        exact_match = Some((add_ref_clone(&adapter), output, ow, oh));
                        break 'adapter_loop;
                    }
                }
            }

            let Some((chosen_adapter, chosen_output, src_w, src_h)) =
                exact_match.or(index_match).or(first_attached)
            else {
                return Err("No attached IDXGIOutput found for desktop duplication".to_string());
            };

            // Note: when pAdapter != NULL, D3D11CreateDevice requires D3D_DRIVER_TYPE_UNKNOWN (0).
            let feature_levels: [u32; 3] = [0xB000, 0xA100, 0xA000]; // 11_0, 10_1, 10_0
            let mut dev_raw: *mut ComObj = core::ptr::null_mut();
            let mut ctx_raw: *mut ComObj = core::ptr::null_mut();
            let mut actual_fl: u32 = 0;

            let mut hr_dev = unsafe {
                d3d11_create(
                    chosen_adapter.0,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    core::ptr::null_mut(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    feature_levels.as_ptr(),
                    feature_levels.len() as u32,
                    D3D11_SDK_VERSION,
                    &mut dev_raw,
                    &mut actual_fl,
                    &mut ctx_raw,
                )
            };
            if hr_dev < 0 || dev_raw.is_null() {
                dev_raw = core::ptr::null_mut();
                ctx_raw = core::ptr::null_mut();
                hr_dev = unsafe {
                    d3d11_create(
                        chosen_adapter.0,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        core::ptr::null_mut(),
                        0,
                        feature_levels.as_ptr(),
                        feature_levels.len() as u32,
                        D3D11_SDK_VERSION,
                        &mut dev_raw,
                        &mut actual_fl,
                        &mut ctx_raw,
                    )
                };
            }
            if hr_dev < 0 || dev_raw.is_null() {
                return Err(format!("D3D11CreateDevice failed (hr=0x{:08x})", hr_dev as u32));
            }
            let device = ComPtr(dev_raw);
            if ctx_raw.is_null() {
                // ID3D11Device::GetImmediateContext = slot 40
                type FnGetImmediateContext =
                    unsafe extern "system" fn(*mut ComObj, *mut *mut ComObj);
                unsafe {
                    let f: FnGetImmediateContext = core::mem::transmute(device.vtbl_fn(40));
                    f(device.0, &mut ctx_raw);
                }
            }
            if ctx_raw.is_null() {
                return Err("ID3D11Device::GetImmediateContext returned null".to_string());
            }
            let context = ComPtr(ctx_raw);

            // QueryInterface IDXGIOutput -> IDXGIOutput1 (slot 0)
            type FnQueryInterface =
                unsafe extern "system" fn(*mut ComObj, *const Guid, *mut *mut ComObj) -> i32;
            let mut output1_raw: *mut ComObj = core::ptr::null_mut();
            let hr_qi = unsafe {
                let qi: FnQueryInterface = core::mem::transmute(chosen_output.vtbl_fn(0));
                qi(chosen_output.0, &IID_IDXGI_OUTPUT1, &mut output1_raw)
            };
            if hr_qi < 0 || output1_raw.is_null() {
                return Err(format!(
                    "QueryInterface(IDXGIOutput1) failed (hr=0x{:08x})",
                    hr_qi as u32
                ));
            }
            let output1 = ComPtr(output1_raw);

            // IDXGIOutput1::DuplicateOutput = slot 22
            type FnDuplicateOutput =
                unsafe extern "system" fn(*mut ComObj, *mut ComObj, *mut *mut ComObj) -> i32;
            let mut dupl_raw: *mut ComObj = core::ptr::null_mut();
            let hr_dupl = unsafe {
                let dup: FnDuplicateOutput = core::mem::transmute(output1.vtbl_fn(22));
                dup(output1.0, device.0, &mut dupl_raw)
            };
            if hr_dupl < 0 || dupl_raw.is_null() {
                return Err(format!(
                    "IDXGIOutput1::DuplicateOutput failed (hr=0x{:08x})",
                    hr_dupl as u32
                ));
            }
            let dupl = ComPtr(dupl_raw);

            Ok(Self {
                staging_tex: None,
                staging_width: 0,
                staging_height: 0,
                staging_format: 0,
                dupl,
                context,
                device,
                src_width: src_w,
                src_height: src_h,
                has_staged_frame: false,
                last_written_dims: None,
                _d3d11_mod: d3d11_mod,
                _dxgi_mod: dxgi_mod,
            })
        }

        fn ensure_staging_texture(
            &mut self,
            width: u32,
            height: u32,
            format: u32,
        ) -> Result<*mut ComObj, String> {
            if let Some(ref tex) = self.staging_tex {
                if self.staging_width == width
                    && self.staging_height == height
                    && self.staging_format == format
                    && !tex.0.is_null()
                {
                    return Ok(tex.0);
                }
            }
            self.staging_tex = None;

            let desc = D3d11Texture2dDesc {
                width,
                height,
                mip_levels: 1,
                array_size: 1,
                format,
                sample_desc: DxgiSampleDesc {
                    count: 1,
                    quality: 0,
                },
                usage: D3D11_USAGE_STAGING,
                bind_flags: 0,
                cpu_access_flags: D3D11_CPU_ACCESS_READ,
                misc_flags: 0,
            };

            // ID3D11Device::CreateTexture2D = slot 5
            type FnCreateTexture2D = unsafe extern "system" fn(
                *mut ComObj,
                *const D3d11Texture2dDesc,
                *const c_void,
                *mut *mut ComObj,
            ) -> i32;
            let mut tex_raw: *mut ComObj = core::ptr::null_mut();
            let hr = unsafe {
                let f: FnCreateTexture2D = core::mem::transmute(self.device.vtbl_fn(5));
                f(self.device.0, &desc, core::ptr::null(), &mut tex_raw)
            };
            if hr < 0 || tex_raw.is_null() {
                return Err(format!(
                    "ID3D11Device::CreateTexture2D(STAGING) failed (hr=0x{:08x})",
                    hr as u32
                ));
            }
            self.staging_width = width;
            self.staging_height = height;
            self.staging_format = format;
            self.staging_tex = Some(ComPtr(tex_raw));
            Ok(tex_raw)
        }

        fn read_staging_to_rgba(
            &mut self,
            dst_w: u32,
            dst_h: u32,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            let Some(ref staging) = self.staging_tex else {
                return Err("No cached DXGI staging texture available".to_string());
            };
            let staging_ptr = staging.0;
            let sw = self.staging_width;
            let sh = self.staging_height;
            let sfmt = self.staging_format;

            // ID3D11DeviceContext::Map = slot 14 (D3D11_MAP_READ = 1)
            type FnMap = unsafe extern "system" fn(
                *mut ComObj,
                *mut ComObj,
                u32,
                u32,
                u32,
                *mut D3d11MappedSubresource,
            ) -> i32;
            let mut mapped = D3d11MappedSubresource {
                p_data: core::ptr::null_mut(),
                row_pitch: 0,
                depth_pitch: 0,
            };
            let hr_map = unsafe {
                let map_fn: FnMap = core::mem::transmute(self.context.vtbl_fn(14));
                map_fn(
                    self.context.0,
                    staging_ptr,
                    0,
                    D3D11_MAP_READ,
                    0,
                    &mut mapped,
                )
            };
            if hr_map < 0 || mapped.p_data.is_null() {
                return Err(format!(
                    "ID3D11DeviceContext::Map(STAGING) failed (hr=0x{:08x})",
                    hr_map as u32
                ));
            }
            let _unmap_guard = D3d11UnmapGuard {
                ctx: self.context.0,
                res: staging_ptr,
            };

            let pitch = mapped.row_pitch as usize;
            let byte_len = pitch
                .checked_mul(sh as usize)
                .ok_or_else(|| "Staging pitch*height overflow".to_string())?;
            let src_slice = unsafe { core::slice::from_raw_parts(mapped.p_data as *const u8, byte_len) };
            convert_dxgi_pitched_to_rgba_scaled(
                src_slice, pitch, sw, sh, sfmt, dst_w, dst_h, out_rgba,
            )?;
            self.last_written_dims = Some((dst_w, dst_h));
            Ok((dst_w, dst_h))
        }

        fn capture_frame_scaled(
            &mut self,
            target_dims: Option<(u32, u32)>,
            fit_aspect: bool,
            out_rgba: &mut Vec<u8>,
        ) -> DxgiCaptureOutcome {
            let calc_dst = |sw: u32, sh: u32| -> (u32, u32) {
                match target_dims {
                    Some((tw, th)) if fit_aspect => fit_thumbnail_dimensions(sw, sh, tw, th),
                    Some((tw, th)) if tw >= 2 && th >= 2 => (tw, th),
                    _ => (sw, sh),
                }
            };

            // IDXGIOutputDuplication::AcquireNextFrame = slot 8
            type FnAcquireNextFrame = unsafe extern "system" fn(
                *mut ComObj,
                u32,
                *mut DxgiOutduplFrameInfo,
                *mut *mut ComObj,
            ) -> i32;
            let mut frame_info = DxgiOutduplFrameInfo::default();
            let mut desktop_res_raw: *mut ComObj = core::ptr::null_mut();
            let hr = unsafe {
                let acquire: FnAcquireNextFrame = core::mem::transmute(self.dupl.vtbl_fn(8));
                acquire(self.dupl.0, 16, &mut frame_info, &mut desktop_res_raw)
            };

            if hr == DXGI_ERROR_WAIT_TIMEOUT {
                if self.has_staged_frame {
                    let (dst_w, dst_h) = calc_dst(self.staging_width, self.staging_height);
                    let expected_bytes = (dst_w as usize) * (dst_h as usize) * 4;
                    // 0.05 ms fast return when desktop didn't change on GPU and caller buffer still holds last frame!
                    if self.last_written_dims == Some((dst_w, dst_h))
                        && out_rgba.len() == expected_bytes
                    {
                        return DxgiCaptureOutcome::FrameReady(dst_w, dst_h);
                    }
                    if let Ok((w, h)) = self.read_staging_to_rgba(dst_w, dst_h, out_rgba) {
                        return DxgiCaptureOutcome::FrameReady(w, h);
                    }
                }
                // Static desktop on frame 0 before first present: seed frame 0 via fast GDI while keeping DXGI alive.
                return DxgiCaptureOutcome::FallbackToGdi;
            }

            if hr == DXGI_ERROR_ACCESS_LOST
                || hr == DXGI_ERROR_INVALID_CALL
                || hr == DXGI_ERROR_SESSION_DISCONNECTED
            {
                return DxgiCaptureOutcome::AccessLost;
            }
            if hr < 0 || desktop_res_raw.is_null() {
                return DxgiCaptureOutcome::AccessLost;
            }

            let desktop_res = ComPtr(desktop_res_raw);
            let mut frame_release_guard = DuplReleaseFrameGuard(self.dupl.0);

            // Cursor-only tick (LastPresentTime == 0) when we already have a staged desktop frame:
            // release swapchain immediately and return cached pixels in 0.05ms!
            if self.has_staged_frame
                && frame_info.last_present_time == 0
                && frame_info.accumulated_frames == 0
            {
                drop(desktop_res);
                frame_release_guard.release_now();
                let (dst_w, dst_h) = calc_dst(self.staging_width, self.staging_height);
                let expected_bytes = (dst_w as usize) * (dst_h as usize) * 4;
                if self.last_written_dims == Some((dst_w, dst_h)) && out_rgba.len() == expected_bytes
                {
                    return DxgiCaptureOutcome::FrameReady(dst_w, dst_h);
                }
                return match self.read_staging_to_rgba(dst_w, dst_h, out_rgba) {
                    Ok((w, h)) => DxgiCaptureOutcome::FrameReady(w, h),
                    Err(_) => DxgiCaptureOutcome::FallbackToGdi,
                };
            }

            type FnQueryInterface =
                unsafe extern "system" fn(*mut ComObj, *const Guid, *mut *mut ComObj) -> i32;
            let mut tex2d_raw: *mut ComObj = core::ptr::null_mut();
            let hr_tex = unsafe {
                let qi: FnQueryInterface = core::mem::transmute(desktop_res.vtbl_fn(0));
                qi(desktop_res.0, &IID_ID3D11_TEXTURE2D, &mut tex2d_raw)
            };
            if hr_tex < 0 || tex2d_raw.is_null() {
                return DxgiCaptureOutcome::FallbackToGdi;
            }
            let desktop_tex = ComPtr(tex2d_raw);

            // ID3D11Texture2D::GetDesc = slot 10
            type FnGetTexDesc = unsafe extern "system" fn(*mut ComObj, *mut D3d11Texture2dDesc);
            let mut tex_desc = D3d11Texture2dDesc::default();
            unsafe {
                let get_desc: FnGetTexDesc = core::mem::transmute(desktop_tex.vtbl_fn(10));
                get_desc(desktop_tex.0, &mut tex_desc);
            }
            if tex_desc.width < 2
                || tex_desc.height < 2
                || !matches!(
                    tex_desc.format,
                    DXGI_FORMAT_B8G8R8A8_UNORM
                        | DXGI_FORMAT_B8G8R8X8_UNORM
                        | DXGI_FORMAT_R8G8B8A8_UNORM
                        | DXGI_FORMAT_R10G10B10A2_UNORM
                )
            {
                return DxgiCaptureOutcome::FallbackToGdi;
            }

            let mut d3d_res_raw: *mut ComObj = core::ptr::null_mut();
            let hr_res = unsafe {
                let qi: FnQueryInterface = core::mem::transmute(desktop_res.vtbl_fn(0));
                qi(desktop_res.0, &IID_ID3D11_RESOURCE, &mut d3d_res_raw)
            };
            let desktop_d3d_res = if hr_res >= 0 && !d3d_res_raw.is_null() {
                ComPtr(d3d_res_raw)
            } else {
                // ID3D11Texture2D inherits directly from ID3D11Resource
                type FnAddRef = unsafe extern "system" fn(*mut ComObj) -> u32;
                unsafe {
                    let add: FnAddRef = core::mem::transmute(desktop_tex.vtbl_fn(1));
                    add(desktop_tex.0);
                }
                ComPtr(desktop_tex.0)
            };

            let Ok(staging_ptr) =
                self.ensure_staging_texture(tex_desc.width, tex_desc.height, tex_desc.format)
            else {
                return DxgiCaptureOutcome::FallbackToGdi;
            };

            // ID3D11DeviceContext::CopyResource = slot 47
            type FnCopyResource =
                unsafe extern "system" fn(*mut ComObj, *mut ComObj, *mut ComObj);
            unsafe {
                let copy_res: FnCopyResource = core::mem::transmute(self.context.vtbl_fn(47));
                copy_res(self.context.0, staging_ptr, desktop_d3d_res.0);
            }

            // CRITICAL: Release desktop texture & call IDXGIOutputDuplication::ReleaseFrame() IMMEDIATELY
            // BEFORE CPU Map/swizzle so DWM and Rocket League DX11/DX12 flip swapchains never stall!
            drop(desktop_d3d_res);
            drop(desktop_tex);
            drop(desktop_res);
            frame_release_guard.release_now();

            self.src_width = tex_desc.width;
            self.src_height = tex_desc.height;
            self.has_staged_frame = true;
            let (dst_w, dst_h) = calc_dst(tex_desc.width, tex_desc.height);

            match self.read_staging_to_rgba(dst_w, dst_h, out_rgba) {
                Ok((w, h)) => DxgiCaptureOutcome::FrameReady(w, h),
                Err(_) => DxgiCaptureOutcome::FallbackToGdi,
            }
        }
    }

    pub struct WindowsLiveCaptureSession {
        dxgi_duplicator: Option<(usize, DxgiOutputDuplicator)>,
        dxgi_retry_after: Option<Instant>,
        cached_monitors: Vec<WinMonitor>,
        monitors_refreshed_at: Option<Instant>,
        capture_surface: CachedGdiSurface,
        window_stage: CachedGdiSurface,
        audio_worker: Option<WasapiLoopbackWorker>,
    }

    impl WindowsLiveCaptureSession {
        fn new(audio_worker: Option<WasapiLoopbackWorker>) -> Self {
            Self {
                dxgi_duplicator: None,
                dxgi_retry_after: None,
                cached_monitors: Vec::new(),
                monitors_refreshed_at: None,
                capture_surface: CachedGdiSurface::default(),
                window_stage: CachedGdiSurface::default(),
                audio_worker,
            }
        }

        fn ensure_monitors_cached(&mut self) {
            let stale = self
                .monitors_refreshed_at
                .map(|t| t.elapsed() >= MONITOR_CACHE_TTL)
                .unwrap_or(true);
            if self.cached_monitors.is_empty() || stale {
                self.cached_monitors = enumerate_monitors();
                self.monitors_refreshed_at = Some(Instant::now());
            }
        }

        fn capture_target(
            &mut self,
            target_id: &str,
            target_dims: Option<(u32, u32)>,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            self.ensure_monitors_cached();

            if !target_id.starts_with("window:") {
                let display_idx = target_id
                    .strip_prefix("display:")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                let target_mon = self
                    .cached_monitors
                    .get(display_idx)
                    .or_else(|| self.cached_monitors.first())
                    .cloned();

                if let Some(mon) = target_mon {
                    // Drop duplicator if target display index changed
                    if self
                        .dxgi_duplicator
                        .as_ref()
                        .map(|(idx, _)| *idx != display_idx)
                        .unwrap_or(false)
                    {
                        self.dxgi_duplicator = None;
                        self.dxgi_retry_after = None;
                    }

                    let can_try_open = self
                        .dxgi_retry_after
                        .map(|until| Instant::now() >= until)
                        .unwrap_or(true);

                    if self.dxgi_duplicator.is_none() && can_try_open {
                        match DxgiOutputDuplicator::open(display_idx, &mon) {
                            Ok(dupl) => {
                                self.dxgi_duplicator = Some((display_idx, dupl));
                                self.dxgi_retry_after = None;
                            }
                            Err(_) => {
                                self.dxgi_retry_after =
                                    Some(Instant::now() + Duration::from_millis(750));
                            }
                        }
                    }

                    if let Some((_, ref mut dupl)) = self.dxgi_duplicator {
                        match dupl.capture_frame_scaled(target_dims, false, out_rgba) {
                            DxgiCaptureOutcome::FrameReady(w, h) => return Ok((w, h)),
                            DxgiCaptureOutcome::FallbackToGdi => {}
                            DxgiCaptureOutcome::AccessLost => {
                                // Fullscreen mode switch / resolution change: immediately attempt 1 clean recreate!
                                self.dxgi_duplicator = None;
                                self.cached_monitors = enumerate_monitors();
                                self.monitors_refreshed_at = Some(Instant::now());
                                if let Some(fresh_mon) = self
                                    .cached_monitors
                                    .get(display_idx)
                                    .or_else(|| self.cached_monitors.first())
                                    .cloned()
                                {
                                    if let Ok(mut fresh_dupl) =
                                        DxgiOutputDuplicator::open(display_idx, &fresh_mon)
                                    {
                                        if let DxgiCaptureOutcome::FrameReady(w, h) =
                                            fresh_dupl.capture_frame_scaled(
                                                target_dims,
                                                false,
                                                out_rgba,
                                            )
                                        {
                                            self.dxgi_duplicator = Some((display_idx, fresh_dupl));
                                            return Ok((w, h));
                                        }
                                        self.dxgi_duplicator = Some((display_idx, fresh_dupl));
                                    } else {
                                        self.dxgi_retry_after =
                                            Some(Instant::now() + Duration::from_millis(500));
                                    }
                                }
                            }
                        }
                    }
                }
            }

            capture_win32_target_rgba_scaled(
                target_id,
                target_dims,
                false,
                Some(&self.cached_monitors),
                &mut self.capture_surface,
                &mut self.window_stage,
                out_rgba,
            )
        }
    }

    impl OsCaptureBackendSession for WindowsLiveCaptureSession {
        fn capture_rgba_frame(
            &mut self,
            target_id: &str,
            _low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            self.capture_target(target_id, None, out_rgba)
        }

        fn capture_rgba_frame_scaled(
            &mut self,
            target_id: &str,
            dst_w: u32,
            dst_h: u32,
            _low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            let dims = if dst_w >= 64 && dst_h >= 64 {
                Some((dst_w, dst_h))
            } else {
                None
            };
            self.capture_target(target_id, dims, out_rgba)
        }

        fn stop(&mut self) {
            if let Some(mut worker) = self.audio_worker.take() {
                worker.stop();
            }
            self.dxgi_duplicator = None;
            self.cached_monitors.clear();
            self.capture_surface.release();
            self.window_stage.release();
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
                match start_wasapi_loopback_thread(
                    audio_ring,
                    req.exclude_self_audio,
                    req.audio_target_pid,
                ) {
                    Ok(worker) => {
                        audio_active = true;
                        note = match worker.mode {
                            WasapiLoopbackMode::ProcessIncludeTarget(p) => format!(
                                "WASAPI Process Loopback active (isolated target PID {p}, self excluded)"
                            ),
                            WasapiLoopbackMode::ProcessExcludeSelf(p) => format!(
                                "WASAPI Process Loopback active (self PID {p} excluded)"
                            ),
                            WasapiLoopbackMode::DefaultEndpointFallback => {
                                "WASAPI 48kHz stereo endpoint loopback active (process loopback fallback)".to_string()
                            }
                        };
                        audio_worker = Some(worker);
                    }
                    Err(err) => {
                        note = format!("WASAPI loopback unavailable: {err}");
                    }
                }
            }
            return Ok((
                Box::new(WindowsLiveCaptureSession::new(audio_worker)),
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
        let (native_width, native_height, target_pid, is_window_target) = match matched {
            Some(t) => (t.width, t.height, t.pid, t.kind == "window"),
            None => (1920, 1080, None, req.target_id.starts_with("window:")),
        };
        let cap_label = if is_window_target {
            "Win32 fast GDI"
        } else {
            "DXGI OutputDuplication D3D11"
        };
        let backend_name = if is_window_target {
            "Win32-GDI+WASAPI"
        } else {
            "DXGI-OutputDuplication+WASAPI"
        };

        let mut audio_active = false;
        let mut audio_worker = None;
        let mut note = format!("{cap_label} capture active");
        if req.capture_audio {
            let effective_pid = req.audio_target_pid.or(target_pid);
            match start_wasapi_loopback_thread(audio_ring, req.exclude_self_audio, effective_pid) {
                Ok(worker) => {
                    audio_active = true;
                    note = match worker.mode {
                        WasapiLoopbackMode::ProcessIncludeTarget(p) => format!(
                            "{cap_label} + WASAPI Process Loopback (isolated target PID {p})"
                        ),
                        WasapiLoopbackMode::ProcessExcludeSelf(p) => format!(
                            "{cap_label} + WASAPI Process Loopback (self PID {p} excluded)"
                        ),
                        WasapiLoopbackMode::DefaultEndpointFallback => {
                            format!("{cap_label} + WASAPI 48kHz stereo endpoint loopback")
                        }
                    };
                    audio_worker = Some(worker);
                }
                Err(err) => {
                    note = format!("{cap_label} video active (WASAPI loopback unavailable: {err})");
                }
            }
        }

        Ok((
            Box::new(WindowsLiveCaptureSession::new(audio_worker)),
            NativeCaptureSetupMeta {
                native_width,
                native_height,
                audio_active,
                audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                audio_channels: PCM_LOOPBACK_CHANNELS,
                backend: backend_name.to_string(),
                note,
                pending_permission: false,
            },
        ))
    }
}
