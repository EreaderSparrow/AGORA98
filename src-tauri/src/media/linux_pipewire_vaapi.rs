//! Linux `xdg-desktop-portal` ScreenCast + PipeWire DMA-BUF zero-copy capture, VAAPI /
//! Vulkan Video hardware encoder pipeline and PipeWire per-node audio link.
//!
//! * **Capture**: portal `ScreenCast` session (`CreateSession` -> `SelectSources` -> `Start` ->
//!   `OpenPipeWireRemote`) feeding a PipeWire video stream negotiated for `SPA_DATA_DmaBuf`
//!   with an *explicit DRM format modifier intersection* between compositor and encoder.
//!   **R-03 mitigation**: vendor tiled modifiers (`DRM_FORMAT_MOD_NVIDIA_*`, AMD, Intel) are
//!   preferred, falling back to `DRM_FORMAT_MOD_LINEAR`, then to a `MemFd` copy path, so
//!   modifier mismatches never abort a share.
//! * **Encode**: VAAPI (`VAEntrypointEncSliceLP`), Vulkan Video (`VK_KHR_video_encode_*`) or
//!   NVENC DMA-BUF, resolved per GPU vendor.
//! * **Audio**: PipeWire stream linked to a target `node.id` (`target.object`) capturing the
//!   sink monitor while excluding NT98's own playback node.
//!
//! Portable planner: compiles and unit-tests on every OS; probes are `cfg`-gated, std-only.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use serde::{Deserialize, Serialize};

use crate::error::Nt98Result;
use crate::media::uncapped_pipeline::{
    backend_label, effective_fps, plan_rate_control, resolve_codec_chroma, surface_bytes,
    AudioLoopbackPlan, EncoderCaps, PlatformBackendPlan, PlatformMediaBackend,
    PlatformMediaCapabilities, RateControlPlan, SystemAudioLoopbackMode, TargetOsKind,
    UncappedScreenShareConfig, VideoCodecHw,
};

// ---------------------------------------------------------------------------
// DRM / SPA constants (values match drm_fourcc.h and spa/buffer/buffer.h)
// ---------------------------------------------------------------------------

/// `DRM_FORMAT_MOD_LINEAR`.
pub const DRM_FORMAT_MOD_LINEAR: u64 = 0;
/// `DRM_FORMAT_MOD_INVALID` (implicit modifier; never negotiated explicitly).
pub const DRM_FORMAT_MOD_INVALID: u64 = 0x00ff_ffff_ffff_ffff;
/// `DRM_FORMAT_MOD_VENDOR_INTEL`.
pub const DRM_FORMAT_MOD_VENDOR_INTEL: u8 = 0x01;
/// `DRM_FORMAT_MOD_VENDOR_AMD`.
pub const DRM_FORMAT_MOD_VENDOR_AMD: u8 = 0x02;
/// `DRM_FORMAT_MOD_VENDOR_NVIDIA`.
pub const DRM_FORMAT_MOD_VENDOR_NVIDIA: u8 = 0x03;

/// `fourcc_mod_code(vendor, value)`.
pub const fn fourcc_mod_code(vendor: u8, value: u64) -> u64 {
    ((vendor as u64) << 56) | (value & 0x00ff_ffff_ffff_ffff)
}

/// `I915_FORMAT_MOD_X_TILED`.
pub const I915_FORMAT_MOD_X_TILED: u64 = fourcc_mod_code(DRM_FORMAT_MOD_VENDOR_INTEL, 1);
/// `I915_FORMAT_MOD_Y_TILED`.
pub const I915_FORMAT_MOD_Y_TILED: u64 = fourcc_mod_code(DRM_FORMAT_MOD_VENDOR_INTEL, 2);
/// `DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK(0)` family base (block-linear GOB layout).
pub const DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_1: u64 =
    fourcc_mod_code(DRM_FORMAT_MOD_VENDOR_NVIDIA, 0x10 | 1);
/// `DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK(5)` (common for 4K scanout).
pub const DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5: u64 =
    fourcc_mod_code(DRM_FORMAT_MOD_VENDOR_NVIDIA, 0x10 | 5);
/// AMD DCC-capable GFX9+ modifier base value (`AMD_FMT_MOD`, tile version GFX10).
pub const AMD_FMT_MOD_GFX10_64K_S: u64 = fourcc_mod_code(DRM_FORMAT_MOD_VENDOR_AMD, 0x0a_0001);

const fn drm_fourcc(code: &[u8; 4]) -> u32 {
    (code[0] as u32) | ((code[1] as u32) << 8) | ((code[2] as u32) << 16) | ((code[3] as u32) << 24)
}

/// `DRM_FORMAT_XRGB8888`.
pub const DRM_FORMAT_XRGB8888: u32 = drm_fourcc(b"XR24");
/// `DRM_FORMAT_ARGB8888`.
pub const DRM_FORMAT_ARGB8888: u32 = drm_fourcc(b"AR24");
/// `DRM_FORMAT_NV12`.
pub const DRM_FORMAT_NV12: u32 = drm_fourcc(b"NV12");

/// `SPA_DATA_MemPtr`.
pub const SPA_DATA_MEM_PTR: u32 = 1;
/// `SPA_DATA_MemFd`.
pub const SPA_DATA_MEM_FD: u32 = 2;
/// `SPA_DATA_DmaBuf`.
pub const SPA_DATA_DMA_BUF: u32 = 3;

/// Portal ScreenCast `source_types` bitmask: monitor.
pub const PORTAL_SOURCE_TYPE_MONITOR: u32 = 1;
/// Portal ScreenCast `source_types` bitmask: window.
pub const PORTAL_SOURCE_TYPE_WINDOW: u32 = 2;
/// Portal `cursor_mode`: cursor embedded into the stream.
pub const PORTAL_CURSOR_MODE_EMBEDDED: u32 = 2;
/// Portal `persist_mode`: do not persist the grant (zero-trust default).
pub const PORTAL_PERSIST_MODE_NONE: u32 = 0;

/// Ordered `org.freedesktop.portal.ScreenCast` call sequence.
pub const PORTAL_CALL_SEQUENCE: [&str; 4] =
    ["CreateSession", "SelectSources", "Start", "OpenPipeWireRemote"];

/// NT98 voice playback node name excluded from application audio capture.
pub const NT98_VOICE_PLAYBACK_NODE_NAME: &str = "nt98-voice-playback";

// ---------------------------------------------------------------------------
// Portal + PipeWire stream descriptors
// ---------------------------------------------------------------------------

/// `xdg-desktop-portal` ScreenCast request descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortalScreenCastRequest {
    pub source_types: u32,
    pub cursor_mode: u32,
    pub persist_mode: u32,
    pub multiple: bool,
    pub call_sequence: Vec<String>,
}

impl Default for PortalScreenCastRequest {
    fn default() -> Self {
        Self {
            source_types: PORTAL_SOURCE_TYPE_MONITOR | PORTAL_SOURCE_TYPE_WINDOW,
            cursor_mode: PORTAL_CURSOR_MODE_EMBEDDED,
            persist_mode: PORTAL_PERSIST_MODE_NONE,
            multiple: false,
            call_sequence: PORTAL_CALL_SEQUENCE.iter().map(|s| s.to_string()).collect(),
        }
    }
}

/// DRM modifier vendor classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DrmModifierClass {
    Linear,
    Intel,
    Amd,
    Nvidia,
    Other,
}

/// Classifies a DRM format modifier by its vendor byte.
pub fn classify_modifier(modifier: u64) -> DrmModifierClass {
    if modifier == DRM_FORMAT_MOD_LINEAR {
        return DrmModifierClass::Linear;
    }
    match (modifier >> 56) as u8 {
        DRM_FORMAT_MOD_VENDOR_INTEL => DrmModifierClass::Intel,
        DRM_FORMAT_MOD_VENDOR_AMD => DrmModifierClass::Amd,
        DRM_FORMAT_MOD_VENDOR_NVIDIA => DrmModifierClass::Nvidia,
        _ => DrmModifierClass::Other,
    }
}

/// Result of the DMA-BUF modifier negotiation (R-03 mitigation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum DmaBufPath {
    /// Zero-copy with an explicit vendor-tiled modifier.
    ZeroCopyTiled { modifier: u64 },
    /// Zero-copy with `DRM_FORMAT_MOD_LINEAR`.
    ZeroCopyLinear,
    /// No common modifier: PipeWire `MemFd` shared-memory copy path.
    MemFdCopyFallback,
}

/// Full negotiation record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModifierNegotiation {
    pub path: DmaBufPath,
    /// Modifiers common to compositor and encoder (encoder preference order).
    pub intersection: Vec<u64>,
    /// Modifiers advertised in the PipeWire `SPA_FORMAT_VIDEO_modifier` choice.
    pub advertised: Vec<u64>,
}

impl ModifierNegotiation {
    /// Whether pixels stay on the GPU (no CPU copy).
    pub fn is_zero_copy(&self) -> bool {
        !matches!(self.path, DmaBufPath::MemFdCopyFallback)
    }

    /// `spa_data_type` bitmask to put in the stream's `SPA_PARAM_BUFFERS_dataType`.
    pub fn spa_data_type_mask(&self) -> u32 {
        if self.is_zero_copy() {
            1 << SPA_DATA_DMA_BUF
        } else {
            (1 << SPA_DATA_MEM_FD) | (1 << SPA_DATA_MEM_PTR)
        }
    }
}

/// Intersects the modifiers the compositor can export with those the encoder can import.
///
/// Preference: vendor tiled (NVIDIA / AMD / Intel, in the encoder's order) over
/// `DRM_FORMAT_MOD_LINEAR`; `DRM_FORMAT_MOD_INVALID` (implicit) is never advertised. An empty
/// `encoder_importable` list means "unknown": any compositor modifier is trusted.
pub fn negotiate_dmabuf_modifier(
    compositor_offered: &[u64],
    encoder_importable: &[u64],
) -> ModifierNegotiation {
    let offered: Vec<u64> = compositor_offered
        .iter()
        .copied()
        .filter(|m| *m != DRM_FORMAT_MOD_INVALID)
        .collect();

    let mut intersection: Vec<u64> = if encoder_importable.is_empty() {
        offered.clone()
    } else {
        encoder_importable
            .iter()
            .copied()
            .filter(|m| *m != DRM_FORMAT_MOD_INVALID && offered.contains(m))
            .collect()
    };
    // Deduplicate preserving order.
    let mut seen = Vec::with_capacity(intersection.len());
    intersection.retain(|m| {
        if seen.contains(m) {
            false
        } else {
            seen.push(*m);
            true
        }
    });

    let tiled = intersection
        .iter()
        .copied()
        .find(|m| matches!(classify_modifier(*m), DrmModifierClass::Nvidia | DrmModifierClass::Amd | DrmModifierClass::Intel | DrmModifierClass::Other));
    let has_linear = intersection.contains(&DRM_FORMAT_MOD_LINEAR);

    // Advertise vendor modifiers first, LINEAR last, so the compositor picks tiled when able.
    let mut advertised: Vec<u64> = intersection
        .iter()
        .copied()
        .filter(|m| *m != DRM_FORMAT_MOD_LINEAR)
        .collect();
    if has_linear {
        advertised.push(DRM_FORMAT_MOD_LINEAR);
    }

    let path = if let Some(modifier) = tiled {
        DmaBufPath::ZeroCopyTiled { modifier }
    } else if has_linear {
        DmaBufPath::ZeroCopyLinear
    } else {
        DmaBufPath::MemFdCopyFallback
    };
    ModifierNegotiation {
        path,
        intersection,
        advertised,
    }
}

/// PipeWire video stream format parameters (`SPA_PARAM_EnumFormat`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipeWireVideoParams {
    pub drm_fourcc: u32,
    pub width: u32,
    pub height: u32,
    pub max_framerate_num: u32,
    pub max_framerate_den: u32,
    pub negotiation: ModifierNegotiation,
}

impl PipeWireVideoParams {
    /// Builds the format params for the capture size and FPS.
    pub fn new(
        cfg: &UncappedScreenShareConfig,
        fps: u32,
        negotiation: ModifierNegotiation,
    ) -> Self {
        Self {
            drm_fourcc: DRM_FORMAT_XRGB8888,
            width: cfg.width,
            height: cfg.height,
            max_framerate_num: fps,
            max_framerate_den: 1,
            negotiation,
        }
    }

    /// VRAM held by a 4-buffer XRGB8888 DMA-BUF pool.
    pub fn pool_bytes(&self) -> u64 {
        surface_bytes(self.width, self.height, 32) * 4
    }
}

// ---------------------------------------------------------------------------
// Encoder stack (VAAPI / Vulkan Video / NVENC DMA-BUF)
// ---------------------------------------------------------------------------

/// GPU vendor on the Linux host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum LinuxGpuVendor {
    Intel,
    Amd,
    Nvidia,
}

/// Hardware encoder API used for a GPU.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LinuxEncoderStack {
    Vaapi,
    VulkanVideo,
    NvencDmaBuf,
}

impl LinuxEncoderStack {
    fn short_name(self) -> &'static str {
        match self {
            Self::Vaapi => "VAAPI",
            Self::VulkanVideo => "Vulkan Video",
            Self::NvencDmaBuf => "NVENC",
        }
    }
}

impl LinuxGpuVendor {
    /// Default probing priority.
    pub const PRIORITY: [LinuxGpuVendor; 3] = [Self::Nvidia, Self::Amd, Self::Intel];

    /// Preferred encoder stack for the vendor (Mesa VAAPI / proprietary NVENC).
    pub fn stack(self) -> LinuxEncoderStack {
        match self {
            Self::Nvidia => LinuxEncoderStack::NvencDmaBuf,
            Self::Amd | Self::Intel => LinuxEncoderStack::Vaapi,
        }
    }

    /// Hardware encode capability matrix.
    pub fn caps(self) -> EncoderCaps {
        match self {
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
            Self::Amd => EncoderCaps {
                h264: true,
                av1: true,
                hevc: true,
                vp9: false,
                h264_444: false,
                av1_444: false,
                hevc_444: false,
                vp9_444: false,
                max_fps: 240,
            },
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
        }
    }

    /// Modifiers the encoder import path accepts (encoder preference order).
    pub fn importable_modifiers(self) -> Vec<u64> {
        match self {
            Self::Nvidia => vec![
                DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5,
                DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_1,
                DRM_FORMAT_MOD_LINEAR,
            ],
            Self::Amd => vec![AMD_FMT_MOD_GFX10_64K_S, DRM_FORMAT_MOD_LINEAR],
            Self::Intel => vec![
                I915_FORMAT_MOD_Y_TILED,
                I915_FORMAT_MOD_X_TILED,
                DRM_FORMAT_MOD_LINEAR,
            ],
        }
    }
}

/// VAAPI profile + entrypoint + rate-control selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaapiProfile {
    pub profile: String,
    pub entrypoint: String,
    pub rc_mode: String,
}

/// `VAProfile*` selection for the resolved codec/chroma.
pub fn vaapi_profile(codec: VideoCodecHw, chroma_444: bool, rate: &RateControlPlan) -> VaapiProfile {
    let profile = match (codec, chroma_444) {
        (VideoCodecHw::H264Hw, _) => "VAProfileH264High",
        (VideoCodecHw::Av1Hw, _) => "VAProfileAV1Profile0",
        (VideoCodecHw::HevcHw, true) => "VAProfileHEVCMain444",
        (VideoCodecHw::HevcHw, false) => "VAProfileHEVCMain",
        (VideoCodecHw::Vp9Hw, true) => "VAProfileVP9Profile1",
        (VideoCodecHw::Vp9Hw, false) => "VAProfileVP9Profile0",
    };
    let rc_mode = match rate.mode {
        crate::media::uncapped_pipeline::RateControlMode::Cbr => "VA_RC_CBR",
        crate::media::uncapped_pipeline::RateControlMode::CappedVbr => "VA_RC_VBR",
    };
    VaapiProfile {
        profile: profile.to_string(),
        entrypoint: "VAEntrypointEncSliceLP".to_string(),
        rc_mode: rc_mode.to_string(),
    }
}

/// Vulkan Video encode extension required for `codec`.
pub fn vulkan_video_extension(codec: VideoCodecHw) -> &'static str {
    match codec {
        VideoCodecHw::H264Hw => "VK_KHR_video_encode_h264",
        VideoCodecHw::Av1Hw => "VK_KHR_video_encode_av1",
        VideoCodecHw::HevcHw => "VK_KHR_video_encode_h265",
        // No standard Vulkan VP9 encode extension: VP9 stays on VAAPI.
        VideoCodecHw::Vp9Hw => "VK_KHR_video_encode_queue",
    }
}

// ---------------------------------------------------------------------------
// PipeWire node audio link
// ---------------------------------------------------------------------------

/// PipeWire application audio stream link bound to a target `node.id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipeWireAudioLink {
    pub target_node_id: Option<u32>,
    /// Stream properties passed to `pw_stream_new`.
    pub properties: Vec<(String, String)>,
    pub exclude_node_names: Vec<String>,
    pub fallbacks: Vec<String>,
}

impl PipeWireAudioLink {
    /// Resolves a [`SystemAudioLoopbackMode`] into the PipeWire stream link.
    pub fn resolve(mode: &SystemAudioLoopbackMode) -> Option<Self> {
        let mut fallbacks = Vec::new();
        let target = match mode {
            SystemAudioLoopbackMode::Disabled => return None,
            SystemAudioLoopbackMode::LinuxPipeWireNode { node_id } => *node_id,
            other => {
                fallbacks.push(format!(
                    "foreign loopback preset {other:?} mapped to PipeWire default-sink monitor"
                ));
                None
            }
        };
        let mut properties = vec![
            ("media.type".to_string(), "Audio".to_string()),
            ("media.category".to_string(), "Capture".to_string()),
            ("node.name".to_string(), "nt98-app-audio-capture".to_string()),
            ("node.latency".to_string(), "128/48000".to_string()),
            ("stream.capture.sink".to_string(), "true".to_string()),
        ];
        if let Some(id) = target {
            properties.push(("target.object".to_string(), id.to_string()));
        }
        Some(Self {
            target_node_id: target,
            properties,
            exclude_node_names: vec![NT98_VOICE_PLAYBACK_NODE_NAME.to_string()],
            fallbacks,
        })
    }

    /// Converts to the portable cross-OS [`AudioLoopbackPlan`].
    pub fn to_plan(link: &Option<Self>) -> AudioLoopbackPlan {
        const API: &str = "PipeWire node.id stream link";
        match link {
            None => AudioLoopbackPlan::disabled(API),
            Some(l) => AudioLoopbackPlan {
                enabled: true,
                api: API.to_string(),
                isolation: match l.target_node_id {
                    Some(_) => "target.object = node.id".to_string(),
                    None => "default sink monitor minus nt98-voice-playback".to_string(),
                },
                target: l.target_node_id.map(|id| format!("node:{id}")),
                excludes_self: !l.exclude_node_names.is_empty(),
                sample_rate_hz: 48_000,
                channels: 2,
            },
        }
    }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

/// Linux PipeWire + VAAPI/Vulkan Video backend planner.
#[derive(Debug, Clone)]
pub struct LinuxPipewireVaapiBackend {
    pub inventory: Vec<LinuxGpuVendor>,
    /// Modifiers the compositor (via the portal) can export for `XRGB8888`.
    pub compositor_modifiers: Vec<u64>,
}

impl Default for LinuxPipewireVaapiBackend {
    fn default() -> Self {
        let probe = native::probe_host();
        Self {
            inventory: probe.inventory,
            compositor_modifiers: probe.compositor_modifiers,
        }
    }
}

impl PlatformMediaBackend for LinuxPipewireVaapiBackend {
    fn os(&self) -> TargetOsKind {
        TargetOsKind::Linux
    }

    fn capabilities(&self) -> PlatformMediaCapabilities {
        PlatformMediaCapabilities {
            os_name: "linux".to_string(),
            hw_encoders: vec![
                "VA-API AV1 / HEVC / VP9 (DRM PRIME DMA-BUF Zero-Copy)".to_string(),
                "Vulkan Video KHR Encode (VK_KHR_video_encode_av1 / h265)".to_string(),
                "NVIDIA NVENC Linux DMA-BUF / CUDA Interop".to_string(),
            ],
            zero_copy_capture_api:
                "PipeWire xdg-desktop-portal -> SPA_DATA_DmaBuf -> VAAPI / Vulkan Video".to_string(),
            audio_loopback_api: "PipeWire Per-Node Application Audio Sink Capture".to_string(),
            max_supported_fps: 360,
            supports_av1_hw: true,
            supports_opus_510k: true,
        }
    }

    fn plan(&self, cfg: &UncappedScreenShareConfig) -> Nt98Result<PlatformBackendPlan> {
        let requested_fps = effective_fps(cfg);

        // Choose the GPU with the fewest codec/chroma fallbacks (ties: inventory order).
        let mut best: Option<(LinuxGpuVendor, crate::media::uncapped_pipeline::ResolvedCodecChoice)> = None;
        for vendor in &self.inventory {
            let choice = resolve_codec_chroma(cfg.codec, cfg.chroma_444, &vendor.caps())?;
            let better = match &best {
                None => true,
                Some((_, b)) => choice.fallbacks.len() < b.fallbacks.len(),
            };
            if better {
                best = Some((*vendor, choice));
            }
        }
        let (vendor, choice) = best.ok_or_else(|| {
            crate::error::Nt98Error::MediaPipeline("no GPU in Linux encoder inventory".to_string())
        })?;
        let mut fallbacks = choice.fallbacks.clone();

        let stack = vendor.stack();

        let fps = requested_fps.min(vendor.caps().max_fps);
        if fps < requested_fps {
            fallbacks.push(format!("{vendor:?} encoder clamps {requested_fps} FPS to {fps} FPS"));
        }

        let negotiation = negotiate_dmabuf_modifier(&self.compositor_modifiers, &vendor.importable_modifiers());
        if !negotiation.is_zero_copy() {
            fallbacks.push(
                "R-03: no common DRM modifier; falling back to PipeWire MemFd copy path".to_string(),
            );
        } else if negotiation.path == DmaBufPath::ZeroCopyLinear {
            fallbacks.push("R-03: tiled modifier mismatch; using DRM_FORMAT_MOD_LINEAR".to_string());
        }
        let video = PipeWireVideoParams::new(cfg, fps, negotiation.clone());

        let rate = plan_rate_control(cfg, fps);
        let profile = vaapi_profile(choice.codec, choice.chroma_444, &rate);
        let encoder_api = match stack {
            LinuxEncoderStack::Vaapi => format!("VA-API {} {}", profile.profile, profile.entrypoint),
            LinuxEncoderStack::VulkanVideo => {
                format!("Vulkan Video {}", vulkan_video_extension(choice.codec))
            }
            LinuxEncoderStack::NvencDmaBuf => "NVENC DMA-BUF (CUDA interop)".to_string(),
        };

        let link = PipeWireAudioLink::resolve(&cfg.audio_loopback);
        if let Some(l) = &link {
            fallbacks.extend(l.fallbacks.iter().cloned());
        }

        Ok(PlatformBackendPlan {
            os: TargetOsKind::Linux,
            backend_label: backend_label(
                "Linux PipeWire DMA-BUF",
                match stack {
                    LinuxEncoderStack::NvencDmaBuf => "NVENC",
                    _ => "VAAPI/Vulkan",
                },
                choice.codec,
                choice.chroma_444,
                cfg.zero_copy_gpu_capture && negotiation.is_zero_copy(),
            ),
            capture_api: "xdg-desktop-portal ScreenCast + PipeWire SPA_DATA_DmaBuf".to_string(),
            encoder_api,
            encoder_device: format!("{vendor:?} via {}", stack.short_name()),
            surface_format: format!("DRM fourcc 0x{:08X}", video.drm_fourcc),
            zero_copy: cfg.zero_copy_gpu_capture && negotiation.is_zero_copy(),
            codec: choice.codec,
            chroma_444: choice.chroma_444,
            width: cfg.width,
            height: cfg.height,
            effective_fps: fps,
            rate_control: rate,
            surface_ring_bytes: video.pool_bytes(),
            audio: PipeWireAudioLink::to_plan(&link),
            fallbacks,
        })
    }
}

/// Host facts used by the planner.
#[derive(Debug, Clone)]
pub struct LinuxHostProbe {
    pub inventory: Vec<LinuxGpuVendor>,
    pub compositor_modifiers: Vec<u64>,
}

mod native {
    use super::*;

    /// Linux: enumerates `/dev/dri/renderD*` + `/sys/class/drm/renderD*/device/vendor`
    /// to detect Intel (`0x8086`), AMD (`0x1002`), and NVIDIA (`0x10de`) hardware encoders.
    #[cfg(target_os = "linux")]
    pub fn probe_host() -> LinuxHostProbe {
        let mut probe = default_probe();
        let mut vendors = Vec::new();
        for idx in 128..136 {
            let drm_path = format!("/dev/dri/renderD{idx}");
            if std::path::Path::new(&drm_path).exists() {
                let vendor_path = format!("/sys/class/drm/renderD{idx}/device/vendor");
                if let Ok(raw) = std::fs::read_to_string(&vendor_path) {
                    let v = raw.trim().to_ascii_lowercase();
                    if v == "0x8086" && !vendors.contains(&LinuxGpuVendor::Intel) {
                        vendors.push(LinuxGpuVendor::Intel);
                    } else if v == "0x1002" && !vendors.contains(&LinuxGpuVendor::Amd) {
                        vendors.push(LinuxGpuVendor::Amd);
                    } else if v == "0x10de" && !vendors.contains(&LinuxGpuVendor::Nvidia) {
                        vendors.push(LinuxGpuVendor::Nvidia);
                    }
                }
            }
        }
        if !vendors.is_empty() {
            probe.inventory = vendors;
        }
        probe
    }

    #[cfg(not(target_os = "linux"))]
    pub fn probe_host() -> LinuxHostProbe {
        default_probe()
    }

    fn default_probe() -> LinuxHostProbe {
        LinuxHostProbe {
            inventory: LinuxGpuVendor::PRIORITY.to_vec(),
            compositor_modifiers: vec![
                DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5,
                AMD_FMT_MOD_GFX10_64K_S,
                I915_FORMAT_MOD_Y_TILED,
                DRM_FORMAT_MOD_LINEAR,
            ],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(codec: VideoCodecHw, chroma_444: bool) -> UncappedScreenShareConfig {
        UncappedScreenShareConfig {
            width: 3440,
            height: 1440,
            fps: 144,
            uncapped_vrr: false,
            codec,
            target_bitrate_kbps: 30_000,
            max_bitrate_kbps: 30_000,
            keyframe_interval_ms: 1_000,
            chroma_444,
            zero_copy_gpu_capture: true,
            audio_loopback: SystemAudioLoopbackMode::LinuxPipeWireNode { node_id: Some(77) },
            opus: crate::media::uncapped_pipeline::OpusProConfig::default(),
        }
    }

    #[test]
    fn modifier_constants_and_classification() {
        assert_eq!(classify_modifier(DRM_FORMAT_MOD_LINEAR), DrmModifierClass::Linear);
        assert_eq!(classify_modifier(DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5), DrmModifierClass::Nvidia);
        assert_eq!(classify_modifier(AMD_FMT_MOD_GFX10_64K_S), DrmModifierClass::Amd);
        assert_eq!(classify_modifier(I915_FORMAT_MOD_Y_TILED), DrmModifierClass::Intel);
        assert_eq!(DRM_FORMAT_XRGB8888, 0x3432_5258);
    }

    #[test]
    fn nvidia_tiled_preferred_then_linear_fallback_r03() {
        let n = negotiate_dmabuf_modifier(
            &[DRM_FORMAT_MOD_LINEAR, DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5],
            &LinuxGpuVendor::Nvidia.importable_modifiers(),
        );
        assert_eq!(n.path, DmaBufPath::ZeroCopyTiled { modifier: DRM_FORMAT_MOD_NVIDIA_16BX2_BLOCK_5 });
        assert_eq!(*n.advertised.last().unwrap(), DRM_FORMAT_MOD_LINEAR);
        assert_eq!(n.spa_data_type_mask(), 1 << SPA_DATA_DMA_BUF);

        // Compositor only exports AMD tiling; NVIDIA encoder cannot import -> LINEAR absent -> MemFd.
        let m = negotiate_dmabuf_modifier(&[AMD_FMT_MOD_GFX10_64K_S], &LinuxGpuVendor::Nvidia.importable_modifiers());
        assert_eq!(m.path, DmaBufPath::MemFdCopyFallback);
        assert!(!m.is_zero_copy());

        // Compositor offers LINEAR too: R-03 falls back to zero-copy LINEAR.
        let l = negotiate_dmabuf_modifier(
            &[AMD_FMT_MOD_GFX10_64K_S, DRM_FORMAT_MOD_LINEAR, DRM_FORMAT_MOD_INVALID],
            &LinuxGpuVendor::Nvidia.importable_modifiers(),
        );
        assert_eq!(l.path, DmaBufPath::ZeroCopyLinear);
        assert!(!l.advertised.contains(&DRM_FORMAT_MOD_INVALID));
    }

    #[test]
    fn empty_encoder_list_trusts_compositor() {
        let n = negotiate_dmabuf_modifier(&[I915_FORMAT_MOD_Y_TILED, DRM_FORMAT_MOD_LINEAR], &[]);
        assert_eq!(n.path, DmaBufPath::ZeroCopyTiled { modifier: I915_FORMAT_MOD_Y_TILED });
    }

    #[test]
    fn vaapi_profiles_and_portal_defaults() {
        let rate = plan_rate_control(&cfg(VideoCodecHw::HevcHw, true), 144);
        assert_eq!(vaapi_profile(VideoCodecHw::HevcHw, true, &rate).profile, "VAProfileHEVCMain444");
        assert_eq!(vaapi_profile(VideoCodecHw::Av1Hw, false, &rate).rc_mode, "VA_RC_CBR");
        let p = PortalScreenCastRequest::default();
        assert_eq!(p.call_sequence.first().map(String::as_str), Some("CreateSession"));
        assert_eq!(p.persist_mode, PORTAL_PERSIST_MODE_NONE);
        assert_eq!(vulkan_video_extension(VideoCodecHw::Av1Hw), "VK_KHR_video_encode_av1");
    }

    #[test]
    fn full_plan_21_9_with_node_audio_link() {
        let backend = LinuxPipewireVaapiBackend::default();
        let plan = backend.plan(&cfg(VideoCodecHw::Av1Hw, false)).unwrap();
        assert_eq!(plan.os, TargetOsKind::Linux);
        assert_eq!(plan.effective_fps, 144);
        assert!(plan.zero_copy);
        assert_eq!(plan.audio.target.as_deref(), Some("node:77"));
        assert!(plan.audio.excludes_self);
        assert_eq!(plan.rate_control.gop_frames, 144);
        assert_eq!(plan.surface_ring_bytes, 3440u64 * 1440 * 4 * 4);
    }

    #[test]
    fn mod_mismatch_degrades_to_memfd_without_failing() {
        let backend = LinuxPipewireVaapiBackend {
            inventory: vec![LinuxGpuVendor::Nvidia],
            compositor_modifiers: vec![AMD_FMT_MOD_GFX10_64K_S],
        };
        let plan = backend.plan(&cfg(VideoCodecHw::HevcHw, false)).unwrap();
        assert!(!plan.zero_copy);
        assert!(plan.fallbacks.iter().any(|f| f.contains("R-03")));
    }

    #[test]
    fn pipewire_audio_link_properties() {
        let link = PipeWireAudioLink::resolve(&SystemAudioLoopbackMode::LinuxPipeWireNode { node_id: Some(42) }).unwrap();
        assert!(link.properties.iter().any(|(k, v)| k == "target.object" && v == "42"));
        assert!(link.exclude_node_names.contains(&NT98_VOICE_PLAYBACK_NODE_NAME.to_string()));
        assert!(PipeWireAudioLink::resolve(&SystemAudioLoopbackMode::Disabled).is_none());
        assert!(!PipeWireAudioLink::to_plan(&None).enabled);
    }
}

#[cfg(target_os = "linux")]
pub mod live_capture {
    use core::ffi::{c_char, c_int, c_long, c_uint, c_ulong, c_void};
    use std::ffi::CStr;
    use std::io::Read;
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Once};
    use std::thread::JoinHandle;

    const RTLD_LAZY: c_int = 1;

    extern "C" {
        fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> c_int;
    }

    use crate::media::uncapped_pipeline::{
        fit_thumbnail_dimensions, resize_rgba_bilinear, NativeCaptureSessionRequest,
        NativeCaptureSetupMeta, NativeCaptureTargetDescriptor, OsCaptureBackendSession,
        PcmLoopbackRing, PCM_LOOPBACK_CHANNELS, PCM_LOOPBACK_SAMPLE_RATE,
    };

    const Z_PIXMAP: c_int = 2;
    const IS_VIEWABLE: c_int = 2;
    const ALL_PLANES: c_ulong = !0;

    #[repr(C)]
    struct XWindowAttributes {
        x: c_int,
        y: c_int,
        width: c_int,
        height: c_int,
        border_width: c_int,
        depth: c_int,
        visual: *mut c_void,
        root: c_ulong,
        class: c_int,
        bit_gravity: c_int,
        win_gravity: c_int,
        backing_store: c_int,
        backing_planes: c_ulong,
        backing_pixel: c_ulong,
        save_under: c_int,
        colormap: c_ulong,
        map_installed: c_int,
        map_state: c_int,
        all_event_masks: c_long,
        your_event_mask: c_long,
        do_not_propagate_mask: c_long,
        override_redirect: c_int,
        screen: *mut c_void,
    }

    #[repr(C)]
    struct XImageFuncs {
        create_image: *const c_void,
        destroy_image: Option<unsafe extern "C" fn(*mut XImage) -> c_int>,
        get_pixel: *const c_void,
        put_pixel: *const c_void,
        sub_image: *const c_void,
        add_pixel: *const c_void,
    }

    #[repr(C)]
    struct XImage {
        width: c_int,
        height: c_int,
        xoffset: c_int,
        format: c_int,
        data: *mut c_char,
        byte_order: c_int,
        bitmap_unit: c_int,
        bitmap_bit_order: c_int,
        bitmap_pad: c_int,
        depth: c_int,
        bytes_per_line: c_int,
        bits_per_pixel: c_int,
        red_mask: c_ulong,
        green_mask: c_ulong,
        blue_mask: c_ulong,
        obdata: *mut c_void,
        f: XImageFuncs,
    }

    type FnXInitThreads = unsafe extern "C" fn() -> c_int;
    type FnXOpenDisplay = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    type FnXCloseDisplay = unsafe extern "C" fn(*mut c_void) -> c_int;
    type FnXDefaultRootWindow = unsafe extern "C" fn(*mut c_void) -> c_ulong;
    type FnXGetWindowAttributes =
        unsafe extern "C" fn(*mut c_void, c_ulong, *mut XWindowAttributes) -> c_int;
    type FnXGetImage = unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        c_int,
        c_int,
        c_uint,
        c_uint,
        c_ulong,
        c_int,
    ) -> *mut XImage;
    type FnXDestroyImage = unsafe extern "C" fn(*mut XImage) -> c_int;
    type FnXQueryTree = unsafe extern "C" fn(
        *mut c_void,
        c_ulong,
        *mut c_ulong,
        *mut c_ulong,
        *mut *mut c_ulong,
        *mut c_uint,
    ) -> c_int;
    type FnXFetchName = unsafe extern "C" fn(*mut c_void, c_ulong, *mut *mut c_char) -> c_int;
    type FnXFree = unsafe extern "C" fn(*mut c_void) -> c_int;
    type XErrorHandlerFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int;
    type FnXSetErrorHandler =
        unsafe extern "C" fn(Option<XErrorHandlerFn>) -> Option<XErrorHandlerFn>;

    static X11_INIT_THREADS_ONCE: Once = Once::new();
    static X11_LAST_ERROR: AtomicBool = AtomicBool::new(false);

    unsafe extern "C" fn silent_x_error_handler(_dpy: *mut c_void, _ev: *mut c_void) -> c_int {
        X11_LAST_ERROR.store(true, Ordering::Release);
        0
    }

    struct X11Lib {
        handle: *mut c_void,
        x_open_display: FnXOpenDisplay,
        x_close_display: FnXCloseDisplay,
        x_default_root_window: FnXDefaultRootWindow,
        x_get_window_attributes: FnXGetWindowAttributes,
        x_get_image: FnXGetImage,
        x_destroy_image: Option<FnXDestroyImage>,
        x_query_tree: Option<FnXQueryTree>,
        x_fetch_name: Option<FnXFetchName>,
        x_free: Option<FnXFree>,
        x_set_error_handler: Option<FnXSetErrorHandler>,
    }

    // SAFETY: Function pointers resolved from libX11.so.6 are process-wide and immutable;
    // `XInitThreads` is invoked once before any `Display*` is opened.
    unsafe impl Send for X11Lib {}

    impl X11Lib {
        fn load() -> Result<Self, String> {
            let handle = unsafe {
                let h = dlopen(b"libX11.so.6\0".as_ptr() as *const c_char, RTLD_LAZY);
                if h.is_null() {
                    dlopen(b"libX11.so\0".as_ptr() as *const c_char, RTLD_LAZY)
                } else {
                    h
                }
            };
            if handle.is_null() {
                return Err("libX11.so.6 unavailable on host".to_string());
            }

            macro_rules! req_sym {
                ($name:literal, $ty:ty) => {{
                    let p = unsafe { dlsym(handle, concat!($name, "\0").as_ptr() as *const c_char) };
                    if p.is_null() {
                        unsafe { dlclose(handle) };
                        return Err(format!("Missing X11 symbol {}", $name));
                    }
                    unsafe { core::mem::transmute::<*mut c_void, $ty>(p) }
                }};
            }

            macro_rules! opt_sym {
                ($name:literal, $ty:ty) => {{
                    let p = unsafe { dlsym(handle, concat!($name, "\0").as_ptr() as *const c_char) };
                    if p.is_null() {
                        None
                    } else {
                        Some(unsafe { core::mem::transmute::<*mut c_void, $ty>(p) })
                    }
                }};
            }

            if let Some(init_threads) = opt_sym!("XInitThreads", FnXInitThreads) {
                X11_INIT_THREADS_ONCE.call_once(|| unsafe {
                    let _ = init_threads();
                });
            }

            let x_open_display = req_sym!("XOpenDisplay", FnXOpenDisplay);
            let x_close_display = req_sym!("XCloseDisplay", FnXCloseDisplay);
            let x_default_root_window = req_sym!("XDefaultRootWindow", FnXDefaultRootWindow);
            let x_get_window_attributes = req_sym!("XGetWindowAttributes", FnXGetWindowAttributes);
            let x_get_image = req_sym!("XGetImage", FnXGetImage);

            Ok(Self {
                handle,
                x_open_display,
                x_close_display,
                x_default_root_window,
                x_get_window_attributes,
                x_get_image,
                x_destroy_image: opt_sym!("XDestroyImage", FnXDestroyImage),
                x_query_tree: opt_sym!("XQueryTree", FnXQueryTree),
                x_fetch_name: opt_sym!("XFetchName", FnXFetchName),
                x_free: opt_sym!("XFree", FnXFree),
                x_set_error_handler: opt_sym!("XSetErrorHandler", FnXSetErrorHandler),
            })
        }

        unsafe fn destroy_image(&self, img: *mut XImage) {
            if img.is_null() {
                return;
            }
            if let Some(f) = self.x_destroy_image {
                let _ = f(img);
            } else if let Some(f) = (*img).f.destroy_image {
                let _ = f(img);
            }
        }
    }

    impl Drop for X11Lib {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe { dlclose(self.handle) };
                self.handle = core::ptr::null_mut();
            }
        }
    }

    struct X11DisplayGuard {
        lib: X11Lib,
        display: *mut c_void,
    }

    // SAFETY: `Display*` is owned exclusively by this guard / session mutex and XInitThreads is enabled.
    unsafe impl Send for X11DisplayGuard {}

    impl X11DisplayGuard {
        fn open() -> Result<Self, String> {
            let lib = X11Lib::load()?;
            let display = unsafe { (lib.x_open_display)(core::ptr::null()) };
            if display.is_null() {
                return Err("XOpenDisplay(NULL) returned null (no active X11 DISPLAY)".to_string());
            }
            Ok(Self { lib, display })
        }
    }

    impl Drop for X11DisplayGuard {
        fn drop(&mut self) {
            if !self.display.is_null() {
                unsafe { (self.lib.x_close_display)(self.display) };
                self.display = core::ptr::null_mut();
            }
        }
    }

    struct XImageGuard<'a> {
        lib: &'a X11Lib,
        img: *mut XImage,
    }

    impl Drop for XImageGuard<'_> {
        fn drop(&mut self) {
            unsafe { self.lib.destroy_image(self.img) };
        }
    }

    struct XErrorSuppressor {
        set_fn: Option<FnXSetErrorHandler>,
        prev: Option<XErrorHandlerFn>,
    }

    impl XErrorSuppressor {
        fn enter(lib: &X11Lib) -> Self {
            X11_LAST_ERROR.store(false, Ordering::Release);
            let prev = lib
                .x_set_error_handler
                .and_then(|f| unsafe { f(Some(silent_x_error_handler)) });
            Self {
                set_fn: lib.x_set_error_handler,
                prev,
            }
        }
    }

    impl Drop for XErrorSuppressor {
        fn drop(&mut self) {
            if let Some(f) = self.set_fn {
                unsafe {
                    let _ = f(self.prev);
                }
            }
        }
    }

    pub fn list_capture_targets() -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        let Ok(guard) = X11DisplayGuard::open() else {
            return Ok(Vec::new());
        };
        let _err_guard = XErrorSuppressor::enter(&guard.lib);
        let mut out = Vec::new();
        let root = unsafe { (guard.lib.x_default_root_window)(guard.display) };
        let mut root_attrs: XWindowAttributes = unsafe { core::mem::zeroed() };
        if unsafe { (guard.lib.x_get_window_attributes)(guard.display, root, &mut root_attrs) } != 0
        {
            let w = root_attrs.width.max(64) as u32;
            let h = root_attrs.height.max(64) as u32;
            out.push(NativeCaptureTargetDescriptor {
                id: format!("display:x11-root:{root}"),
                kind: "display".to_string(),
                title: format!("X11 Primary Display ({w}x{h})"),
                app_name: "Linux X11".to_string(),
                pid: None,
                width: w,
                height: h,
                supports_isolated_audio: true,
                backend: "X11+PipeWire".to_string(),
            });
        }

        if let (Some(q_tree), Some(fetch_name), Some(x_free)) = (
            guard.lib.x_query_tree,
            guard.lib.x_fetch_name,
            guard.lib.x_free,
        ) {
            let mut root_ret: c_ulong = 0;
            let mut parent_ret: c_ulong = 0;
            let mut children_ptr: *mut c_ulong = core::ptr::null_mut();
            let mut n_children: c_uint = 0;
            if unsafe {
                q_tree(
                    guard.display,
                    root,
                    &mut root_ret,
                    &mut parent_ret,
                    &mut children_ptr,
                    &mut n_children,
                )
            } != 0
                && !children_ptr.is_null()
            {
                let children = unsafe {
                    core::slice::from_raw_parts(children_ptr, n_children as usize)
                };
                for &xid in children.iter().take(128) {
                    let mut attrs: XWindowAttributes = unsafe { core::mem::zeroed() };
                    if unsafe { (guard.lib.x_get_window_attributes)(guard.display, xid, &mut attrs) }
                        == 0
                    {
                        continue;
                    }
                    if attrs.map_state != IS_VIEWABLE || attrs.width < 64 || attrs.height < 64 {
                        continue;
                    }
                    let mut name_ptr: *mut c_char = core::ptr::null_mut();
                    let name_ok = unsafe { fetch_name(guard.display, xid, &mut name_ptr) };
                    let title = if name_ok != 0 && !name_ptr.is_null() {
                        let s = unsafe { CStr::from_ptr(name_ptr) }
                            .to_string_lossy()
                            .trim()
                            .to_string();
                        unsafe {
                            let _ = x_free(name_ptr as *mut c_void);
                        }
                        s
                    } else {
                        String::new()
                    };
                    if title.is_empty() {
                        continue;
                    }
                    out.push(NativeCaptureTargetDescriptor {
                        id: format!("window:{xid}"),
                        kind: "window".to_string(),
                        title,
                        app_name: "Linux X11".to_string(),
                        pid: None,
                        width: attrs.width as u32,
                        height: attrs.height as u32,
                        supports_isolated_audio: true,
                        backend: "X11+PipeWire".to_string(),
                    });
                }
                unsafe {
                    let _ = x_free(children_ptr as *mut c_void);
                }
            }
        }

        Ok(out)
    }

    fn capture_x11_rgba(
        guard: &X11DisplayGuard,
        target_id: &str,
        out_rgba: &mut Vec<u8>,
    ) -> Result<(u32, u32), String> {
        let _err_guard = XErrorSuppressor::enter(&guard.lib);
        let root = unsafe { (guard.lib.x_default_root_window)(guard.display) };
        let window_id: c_ulong = if let Some(rest) = target_id.strip_prefix("window:") {
            rest.trim()
                .parse::<u64>()
                .map(|v| v as c_ulong)
                .map_err(|_| format!("Invalid X11 window id '{target_id}'"))?
        } else if let Some(rest) = target_id.strip_prefix("display:x11-root:") {
            rest.trim().parse::<u64>().map(|v| v as c_ulong).unwrap_or(root)
        } else {
            root
        };

        let mut attrs: XWindowAttributes = unsafe { core::mem::zeroed() };
        if unsafe { (guard.lib.x_get_window_attributes)(guard.display, window_id, &mut attrs) } == 0
            || X11_LAST_ERROR.load(Ordering::Acquire)
        {
            return Err(format!("XGetWindowAttributes failed for '{target_id}'"));
        }
        if attrs.width <= 0 || attrs.height <= 0 {
            return Err("X11 window has zero dimensions".to_string());
        }
        let w = attrs.width as u32;
        let h = attrs.height as u32;

        let img_ptr = unsafe {
            (guard.lib.x_get_image)(
                guard.display,
                window_id,
                0,
                0,
                w as c_uint,
                h as c_uint,
                ALL_PLANES,
                Z_PIXMAP,
            )
        };
        if img_ptr.is_null() || X11_LAST_ERROR.load(Ordering::Acquire) {
            if !img_ptr.is_null() {
                unsafe { guard.lib.destroy_image(img_ptr) };
            }
            return Err(format!("XGetImage failed for '{target_id}'"));
        }
        let _img_guard = XImageGuard {
            lib: &guard.lib,
            img: img_ptr,
        };

        let img = unsafe { &*img_ptr };
        if img.data.is_null() || img.width <= 0 || img.height <= 0 || img.bits_per_pixel != 32 {
            return Err(format!(
                "Unsupported XImage geometry {}x{} ({} bpp)",
                img.width, img.height, img.bits_per_pixel
            ));
        }

        let iw = img.width as usize;
        let ih = img.height as usize;
        let bpl = img.bytes_per_line.max(0) as usize;
        if bpl < iw * 4 {
            return Err("XImage bytes_per_line smaller than row width".to_string());
        }
        let raw = unsafe { core::slice::from_raw_parts(img.data as *const u8, ih * bpl) };
        out_rgba.resize(iw * ih * 4, 255);

        let standard_bgrx = img.byte_order == 0
            && img.red_mask == 0x00FF_0000
            && img.green_mask == 0x0000_FF00
            && img.blue_mask == 0x0000_00FF;

        if standard_bgrx {
            for y in 0..ih {
                let srow = &raw[y * bpl..y * bpl + iw * 4];
                let drow = &mut out_rgba[y * iw * 4..(y + 1) * iw * 4];
                for (sp, dp) in srow.chunks_exact(4).zip(drow.chunks_exact_mut(4)) {
                    dp[0] = sp[2];
                    dp[1] = sp[1];
                    dp[2] = sp[0];
                    dp[3] = 255;
                }
            }
        } else {
            let r_shift = img.red_mask.trailing_zeros().min(31);
            let g_shift = img.green_mask.trailing_zeros().min(31);
            let b_shift = img.blue_mask.trailing_zeros().min(31);
            for y in 0..ih {
                let srow = &raw[y * bpl..y * bpl + iw * 4];
                let drow = &mut out_rgba[y * iw * 4..(y + 1) * iw * 4];
                for (sp, dp) in srow.chunks_exact(4).zip(drow.chunks_exact_mut(4)) {
                    let px = if img.byte_order == 0 {
                        u32::from_le_bytes([sp[0], sp[1], sp[2], sp[3]]) as c_ulong
                    } else {
                        u32::from_be_bytes([sp[0], sp[1], sp[2], sp[3]]) as c_ulong
                    };
                    dp[0] = ((px & img.red_mask) >> r_shift) as u8;
                    dp[1] = ((px & img.green_mask) >> g_shift) as u8;
                    dp[2] = ((px & img.blue_mask) >> b_shift) as u8;
                    dp[3] = 255;
                }
            }
        }

        Ok((iw as u32, ih as u32))
    }

    pub fn capture_thumbnail_rgba(
        target_id: &str,
        max_width: u32,
        max_height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let display = X11DisplayGuard::open()?;
        let mut raw = Vec::new();
        let (src_w, src_h) = capture_x11_rgba(&display, target_id, &mut raw)?;
        let (dst_w, dst_h) = fit_thumbnail_dimensions(src_w, src_h, max_width, max_height);
        if src_w == dst_w && src_h == dst_h {
            return Ok((dst_w, dst_h, raw));
        }
        let mut scaled = Vec::new();
        resize_rgba_bilinear(&raw, src_w, src_h, &mut scaled, dst_w, dst_h);
        Ok((dst_w, dst_h, scaled))
    }

    struct PipeWireSubprocessAudio {
        stop_flag: Arc<AtomicBool>,
        child: Option<Child>,
        join: Option<JoinHandle<()>>,
    }

    impl PipeWireSubprocessAudio {
        fn stop(&mut self) {
            self.stop_flag.store(true, Ordering::Release);
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            if let Some(join) = self.join.take() {
                let _ = join.join();
            }
        }
    }

    impl Drop for PipeWireSubprocessAudio {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn resolve_pulse_default_monitor() -> String {
        if let Ok(out) = Command::new("pactl")
            .arg("get-default-sink")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let sink = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !sink.is_empty() {
                    return format!("{sink}.monitor");
                }
            }
        }
        "@DEFAULT_MONITOR@".to_string()
    }

    fn start_linux_audio_loopback(
        ring: Arc<PcmLoopbackRing>,
    ) -> Result<(PipeWireSubprocessAudio, &'static str), String> {
        let monitor_dev = resolve_pulse_default_monitor();
        let spawn_attempts: [(&str, Vec<String>, &'static str); 2] = [
            (
                "parec",
                vec![
                    "--raw".to_string(),
                    "--format=s16le".to_string(),
                    "--rate=48000".to_string(),
                    "--channels=2".to_string(),
                    "-d".to_string(),
                    monitor_dev,
                ],
                "parec monitor",
            ),
            (
                "pw-cat",
                vec![
                    "--record".to_string(),
                    "-P".to_string(),
                    "{ stream.capture.sink = true }".to_string(),
                    "--rate".to_string(),
                    "48000".to_string(),
                    "--channels".to_string(),
                    "2".to_string(),
                    "--format".to_string(),
                    "s16".to_string(),
                    "-".to_string(),
                ],
                "pw-cat sink monitor",
            ),
        ];

        for (bin, args, label) in spawn_attempts {
            let Ok(mut child) = Command::new(bin)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            else {
                continue;
            };
            let Some(mut stdout) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                continue;
            };
            // Give the subprocess a brief moment to confirm it stays alive.
            std::thread::sleep(std::time::Duration::from_millis(35));
            if let Ok(Some(_)) = child.try_wait() {
                continue;
            }

            let stop_flag = Arc::new(AtomicBool::new(false));
            let thread_stop = Arc::clone(&stop_flag);
            let join = std::thread::Builder::new()
                .name("nt98-linux-audio-loopback".to_string())
                .spawn(move || {
                    let mut buf = [0u8; 3840];
                    let mut carry = Vec::with_capacity(4);
                    let mut samples = Vec::with_capacity(960);
                    while !thread_stop.load(Ordering::Acquire) {
                        match stdout.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                carry.extend_from_slice(&buf[..n]);
                                let usable = (carry.len() / 4) * 4;
                                if usable > 0 {
                                    samples.clear();
                                    for chunk in carry[..usable].chunks_exact(2) {
                                        samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                                    }
                                    ring.push_stereo_i16(&samples);
                                    carry.drain(..usable);
                                }
                            }
                            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                })
                .map_err(|e| format!("Failed spawning Linux audio reader thread: {e}"))?;

            return Ok((
                PipeWireSubprocessAudio {
                    stop_flag,
                    child: Some(child),
                    join: Some(join),
                },
                label,
            ));
        }

        Err("Neither `parec` nor `pw-cat` monitor capture available".to_string())
    }

    pub struct LinuxLiveCaptureSession {
        display: Option<X11DisplayGuard>,
        audio: Option<PipeWireSubprocessAudio>,
    }

    impl OsCaptureBackendSession for LinuxLiveCaptureSession {
        fn capture_rgba_frame(
            &mut self,
            target_id: &str,
            _low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            let Some(ref display) = self.display else {
                return Err("Linux session started in audio-only PipeWire loopback mode".to_string());
            };
            capture_x11_rgba(display, target_id, out_rgba)
        }

        fn stop(&mut self) {
            if let Some(mut audio) = self.audio.take() {
                audio.stop();
            }
        }
    }

    pub fn start_capture_session(
        req: &NativeCaptureSessionRequest,
        audio_ring: Arc<PcmLoopbackRing>,
    ) -> Result<(Box<dyn OsCaptureBackendSession>, NativeCaptureSetupMeta), String> {
        if !req.capture_video {
            let mut audio_active = false;
            let mut audio = None;
            let mut note = "Linux PipeWire loopback standby".to_string();
            if req.capture_audio {
                match start_linux_audio_loopback(audio_ring) {
                    Ok((proc_guard, label)) => {
                        audio_active = true;
                        audio = Some(proc_guard);
                        note = format!("Linux {label} 48kHz stereo loopback active");
                    }
                    Err(err) => {
                        note = format!("Linux audio loopback unavailable: {err}");
                    }
                }
            }
            return Ok((
                Box::new(LinuxLiveCaptureSession {
                    display: None,
                    audio,
                }),
                NativeCaptureSetupMeta {
                    native_width: req.width.max(64),
                    native_height: req.height.max(64),
                    audio_active,
                    audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                    audio_channels: PCM_LOOPBACK_CHANNELS,
                    backend: "PipeWire-Audio-Only".to_string(),
                    note,
                    pending_permission: false,
                },
            ));
        }

        let display = X11DisplayGuard::open()?;
        let (native_width, native_height) = {
            let mut probe_buf = Vec::new();
            let targets = list_capture_targets().unwrap_or_default();
            if let Some(m) = targets.iter().find(|t| t.id == req.target_id) {
                (m.width, m.height)
            } else {
                capture_x11_rgba(&display, &req.target_id, &mut probe_buf).unwrap_or((1920, 1080))
            }
        };

        let mut audio_active = false;
        let mut audio = None;
        let mut note = "Linux X11 dlopen capture ready".to_string();
        if req.capture_audio {
            match start_linux_audio_loopback(audio_ring) {
                Ok((proc_guard, label)) => {
                    audio_active = true;
                    audio = Some(proc_guard);
                    note = format!("Linux X11 + {label} 48kHz stereo loopback active");
                }
                Err(err) => {
                    note = format!("Linux X11 video active (audio loopback unavailable: {err})");
                }
            }
        }

        Ok((
            Box::new(LinuxLiveCaptureSession {
                display: Some(display),
                audio,
            }),
            NativeCaptureSetupMeta {
                native_width,
                native_height,
                audio_active,
                audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                audio_channels: PCM_LOOPBACK_CHANNELS,
                backend: "X11+PipeWire".to_string(),
                note,
                pending_permission: false,
            },
        ))
    }
}
