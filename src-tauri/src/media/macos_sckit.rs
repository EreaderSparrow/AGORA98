//! macOS ScreenCaptureKit zero-copy `IOSurface` capture, VideoToolbox hardware encoder
//! configurator and per-application audio loopback filter.
//!
//! * **Capture**: `SCStream` delivering `CMSampleBuffer`s backed by `IOSurfaceRef` at the
//!   panel's native refresh (`120 Hz` ProMotion built-in, up to `240 Hz` external displays) —
//!   the IOSurface is handed to `VTCompressionSession` without a CPU readback.
//! * **Encode**: VideoToolbox hardware sessions for HEVC / AV1 / VP9; unavailable codecs
//!   (e.g. AV1 on silicon without a Media Engine AV1 encoder) degrade through the shared
//!   resolver instead of failing the share.
//! * **Audio**: `SCStreamConfiguration.excludesCurrentProcessAudio = true` plus an optional
//!   target `bundleIdentifier` content filter so teammates never hear themselves.
//!
//! All types are portable planners (compile + test on every OS); host probes are
//! `#[cfg(target_os = "macos")]`-gated and std-only.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use serde::{Deserialize, Serialize};

use crate::error::Nt98Result;
use crate::media::uncapped_pipeline::{
    effective_fps, plan_rate_control, resolve_codec_chroma, surface_bytes,
    AudioLoopbackPlan, EncoderCaps, PlatformBackendPlan, PlatformMediaBackend,
    PlatformMediaCapabilities, RateControlPlan, SystemAudioLoopbackMode, TargetOsKind,
    UncappedScreenShareConfig, VideoCodecHw,
};

/// Built-in ProMotion display ceiling (`120 Hz`).
pub const PROMOTION_MAX_HZ: u32 = 120;
/// External display ceiling supported by ScreenCaptureKit (`240 Hz`).
pub const EXTERNAL_DISPLAY_MAX_HZ: u32 = 240;
/// Minimum macOS major version for ScreenCaptureKit (`12.3` -> 12).
pub const MIN_MACOS_MAJOR_SCK: u32 = 12;
/// Minimum macOS major version for SCStream audio + `excludesCurrentProcessAudio`.
pub const MIN_MACOS_MAJOR_SCK_AUDIO: u32 = 13;

const fn fourcc(code: &[u8; 4]) -> u32 {
    ((code[0] as u32) << 24) | ((code[1] as u32) << 16) | ((code[2] as u32) << 8) | (code[3] as u32)
}

/// `kCVPixelFormatType_32BGRA`.
pub const CV_PIXEL_FORMAT_32BGRA: u32 = fourcc(b"BGRA");
/// `kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange` (`'420v'`).
pub const CV_PIXEL_FORMAT_420V: u32 = fourcc(b"420v");
/// `kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange` (`'444v'`).
pub const CV_PIXEL_FORMAT_444V: u32 = fourcc(b"444v");
/// `kCMVideoCodecType_HEVC` (`'hvc1'`).
pub const CM_VIDEO_CODEC_HEVC: u32 = fourcc(b"hvc1");
/// `kCMVideoCodecType_AV1` (`'av01'`).
pub const CM_VIDEO_CODEC_AV1: u32 = fourcc(b"av01");
/// `kCMVideoCodecType_VP9` (`'vp09'`).
pub const CM_VIDEO_CODEC_VP9: u32 = fourcc(b"vp09");

/// `CMTime`-style minimum frame interval (`value / timescale` seconds).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CmTimeInterval {
    pub value: i64,
    pub timescale: i32,
}

/// Display class driving the achievable capture refresh.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DisplayClass {
    /// Built-in ProMotion panel (`<= 120 Hz`).
    ProMotionBuiltIn,
    /// External high-refresh monitor (`<= 240 Hz`).
    External,
}

impl DisplayClass {
    /// Maximum refresh for this display class.
    pub fn max_hz(self) -> u32 {
        match self {
            Self::ProMotionBuiltIn => PROMOTION_MAX_HZ,
            Self::External => EXTERNAL_DISPLAY_MAX_HZ,
        }
    }
}

/// `SCStreamConfiguration` descriptor for the zero-copy `IOSurface` pipeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScStreamDescriptor {
    pub width: u32,
    pub height: u32,
    pub minimum_frame_interval: CmTimeInterval,
    pub queue_depth: u32,
    pub pixel_format: u32,
    pub shows_cursor: bool,
    pub io_surface_backed: bool,
    pub scales_to_fit: bool,
    pub captures_audio: bool,
    pub excludes_current_process_audio: bool,
    pub sample_rate_hz: u32,
    pub channel_count: u8,
}

impl ScStreamDescriptor {
    /// Builds the descriptor; `fps` is clamped to the display class ceiling.
    pub fn new(
        width: u32,
        height: u32,
        fps: u32,
        display: DisplayClass,
        chroma_444: bool,
        captures_audio: bool,
    ) -> Self {
        let fps = fps.clamp(1, display.max_hz());
        Self {
            width,
            height,
            minimum_frame_interval: CmTimeInterval {
                value: 1,
                timescale: fps as i32,
            },
            // Deeper queue at high refresh prevents SCStream frame drops.
            queue_depth: if fps > PROMOTION_MAX_HZ { 8 } else { 5 },
            pixel_format: if chroma_444 {
                CV_PIXEL_FORMAT_444V
            } else {
                CV_PIXEL_FORMAT_420V
            },
            shows_cursor: true,
            io_surface_backed: true,
            scales_to_fit: false,
            captures_audio,
            excludes_current_process_audio: captures_audio,
            sample_rate_hz: 48_000,
            channel_count: 2,
        }
    }

    /// Effective capture frame rate.
    pub fn fps(&self) -> u32 {
        self.minimum_frame_interval.timescale.max(1) as u32
    }

    /// Bits per pixel of the captured IOSurface format.
    pub fn bits_per_pixel(&self) -> u32 {
        if self.pixel_format == CV_PIXEL_FORMAT_444V {
            24
        } else if self.pixel_format == CV_PIXEL_FORMAT_32BGRA {
            32
        } else {
            12
        }
    }

    /// VRAM held by the `queue_depth` IOSurface ring.
    pub fn ring_bytes(&self) -> u64 {
        surface_bytes(self.width, self.height, self.bits_per_pixel()) * self.queue_depth as u64
    }
}

/// VideoToolbox hardware encode availability reported by the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct VtEncoderProbe {
    pub hevc: bool,
    pub av1: bool,
    pub vp9: bool,
    pub hevc_444: bool,
}

impl Default for VtEncoderProbe {
    /// Conservative default: HEVC hardware only (AV1/VP9 enabled only when probed).
    fn default() -> Self {
        Self {
            hevc: true,
            av1: false,
            vp9: false,
            hevc_444: false,
        }
    }
}

impl VtEncoderProbe {
    /// Converts the probe into the shared capability matrix.
    pub fn caps(&self, max_fps: u32) -> EncoderCaps {
        EncoderCaps {
            av1: self.av1,
            hevc: self.hevc,
            vp9: self.vp9,
            av1_444: false,
            hevc_444: self.hevc && self.hevc_444,
            vp9_444: false,
            max_fps,
        }
    }
}

/// `VTCompressionSession` hardware configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VtSessionConfig {
    pub codec_type: u32,
    pub codec: VideoCodecHw,
    pub chroma_444: bool,
    pub require_hardware: bool,
    pub real_time: bool,
    pub allow_frame_reordering: bool,
    pub expected_frame_rate: u32,
    pub average_bit_rate_bps: u64,
    /// `kVTCompressionPropertyKey_DataRateLimits` = `[bytes, seconds]` (one-second window).
    pub data_rate_limit_bytes_per_sec: u64,
    pub max_key_frame_interval_frames: u32,
    pub profile_level: String,
    pub rate_control: RateControlPlan,
}

/// `kCMVideoCodecType_*` four-char code for `codec`.
pub fn vt_codec_type(codec: VideoCodecHw) -> u32 {
    match codec {
        VideoCodecHw::Av1Hw => CM_VIDEO_CODEC_AV1,
        VideoCodecHw::HevcHw => CM_VIDEO_CODEC_HEVC,
        VideoCodecHw::Vp9Hw => CM_VIDEO_CODEC_VP9,
    }
}

/// Resolves the hardware session configuration (graceful codec/chroma fallback).
pub fn plan_vt_session(
    cfg: &UncappedScreenShareConfig,
    fps: u32,
    probe: &VtEncoderProbe,
) -> Nt98Result<(VtSessionConfig, Vec<String>)> {
    let choice = resolve_codec_chroma(cfg.codec, cfg.chroma_444, &probe.caps(EXTERNAL_DISPLAY_MAX_HZ))?;
    let rate = plan_rate_control(cfg, fps);
    let profile_level = match (choice.codec, choice.chroma_444) {
        (VideoCodecHw::HevcHw, true) => "kVTProfileLevel_HEVC_Main42210_AutoLevel",
        (VideoCodecHw::HevcHw, false) => "kVTProfileLevel_HEVC_Main_AutoLevel",
        (VideoCodecHw::Av1Hw, _) => "AV1_Main_AutoLevel",
        (VideoCodecHw::Vp9Hw, _) => "VP9_Profile0_AutoLevel",
    };
    let session = VtSessionConfig {
        codec_type: vt_codec_type(choice.codec),
        codec: choice.codec,
        chroma_444: choice.chroma_444,
        require_hardware: true,
        real_time: true,
        allow_frame_reordering: false,
        expected_frame_rate: fps,
        average_bit_rate_bps: rate.average_kbps as u64 * 1_000,
        data_rate_limit_bytes_per_sec: rate.peak_kbps as u64 * 1_000 / 8,
        max_key_frame_interval_frames: rate.gop_frames,
        profile_level: profile_level.to_string(),
        rate_control: rate,
    };
    Ok((session, choice.fallbacks))
}

/// `excludesCurrentProcessAudio` + target `bundleIdentifier` audio filter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SckitAudioFilter {
    pub captures_audio: bool,
    pub excludes_current_process_audio: bool,
    /// Bundle identifiers included in the `SCContentFilter` (`empty` = whole display audio).
    pub including_bundle_ids: Vec<String>,
    pub fallbacks: Vec<String>,
}

impl SckitAudioFilter {
    /// Resolves a [`SystemAudioLoopbackMode`] into the SCK audio filter.
    pub fn resolve(mode: &SystemAudioLoopbackMode) -> Self {
        match mode {
            SystemAudioLoopbackMode::Disabled => Self {
                captures_audio: false,
                excludes_current_process_audio: false,
                including_bundle_ids: Vec::new(),
                fallbacks: Vec::new(),
            },
            SystemAudioLoopbackMode::MacOsScreenCaptureKitApp { bundle_id } => Self {
                captures_audio: true,
                excludes_current_process_audio: true,
                including_bundle_ids: bundle_id
                    .iter()
                    .map(|b| b.trim().to_string())
                    .filter(|b| !b.is_empty())
                    .collect(),
                fallbacks: Vec::new(),
            },
            other => Self {
                captures_audio: true,
                excludes_current_process_audio: true,
                including_bundle_ids: Vec::new(),
                fallbacks: vec![format!(
                    "foreign loopback preset {other:?} mapped to ScreenCaptureKit exclude-self display audio"
                )],
            },
        }
    }

    /// Converts to the portable cross-OS [`AudioLoopbackPlan`].
    pub fn to_plan(&self) -> AudioLoopbackPlan {
        const API: &str = "ScreenCaptureKit SCStream audio (excludesCurrentProcessAudio)";
        if !self.captures_audio {
            return AudioLoopbackPlan::disabled(API);
        }
        AudioLoopbackPlan {
            enabled: true,
            api: API.to_string(),
            isolation: if self.including_bundle_ids.is_empty() {
                "display audio minus NT98 (excludesCurrentProcessAudio)".to_string()
            } else {
                "SCContentFilter including target bundleIdentifier".to_string()
            },
            target: self.including_bundle_ids.first().cloned(),
            excludes_self: self.excludes_current_process_audio,
            sample_rate_hz: 48_000,
            channels: 2,
        }
    }
}

/// macOS ScreenCaptureKit + VideoToolbox backend planner.
#[derive(Debug, Clone)]
pub struct MacOsSckitBackend {
    pub display: DisplayClass,
    pub vt_probe: VtEncoderProbe,
}

impl Default for MacOsSckitBackend {
    fn default() -> Self {
        let probe = native::probe_host();
        Self {
            display: probe.display,
            vt_probe: probe.vt,
        }
    }
}

impl PlatformMediaBackend for MacOsSckitBackend {
    fn os(&self) -> TargetOsKind {
        TargetOsKind::MacOs
    }

    fn capabilities(&self) -> PlatformMediaCapabilities {
        PlatformMediaCapabilities {
            os_name: "macos".to_string(),
            hw_encoders: vec![
                "Apple VideoToolbox HW AV1 (Media Engine, probe-gated; HEVC fallback) + Zero-Copy IOSurface"
                    .to_string(),
                "Apple VideoToolbox HW HEVC 4:2:0 / 4:2:2".to_string(),
                "Apple VideoToolbox VP9 (probe-gated)".to_string(),
            ],
            zero_copy_capture_api: "ScreenCaptureKit SCStream -> IOSurface -> VTCompressionSession"
                .to_string(),
            audio_loopback_api:
                "ScreenCaptureKit Per-App Bundle Audio Loopback (SCStreamConfiguration)".to_string(),
            max_supported_fps: EXTERNAL_DISPLAY_MAX_HZ,
            supports_av1_hw: true,
            supports_opus_510k: true,
        }
    }

    fn plan(&self, cfg: &UncappedScreenShareConfig) -> Nt98Result<PlatformBackendPlan> {
        let requested_fps = effective_fps(cfg);
        let fps = requested_fps.min(self.display.max_hz());
        let mut fallbacks = Vec::new();
        if fps < requested_fps {
            fallbacks.push(format!(
                "{:?} display clamps {requested_fps} FPS to {fps} FPS",
                self.display
            ));
        }

        let (session, vt_fallbacks) = plan_vt_session(cfg, fps, &self.vt_probe)?;
        fallbacks.extend(vt_fallbacks);

        let audio_filter = SckitAudioFilter::resolve(&cfg.audio_loopback);
        fallbacks.extend(audio_filter.fallbacks.iter().cloned());

        let stream = ScStreamDescriptor::new(
            cfg.width,
            cfg.height,
            fps,
            self.display,
            session.chroma_444,
            audio_filter.captures_audio,
        );

        Ok(PlatformBackendPlan {
            os: TargetOsKind::MacOs,
            backend_label: format!(
                "macOS ScreenCaptureKit IOSurface -> VideoToolbox {} {} ({})",
                session.codec.short_name(),
                if session.chroma_444 { "4:4:4" } else { "4:2:0" },
                if cfg.zero_copy_gpu_capture { "Zero-Copy" } else { "Staging" }
            ),
            capture_api: "ScreenCaptureKit SCStream (IOSurfaceRef)".to_string(),
            encoder_api: format!("VideoToolbox VTCompressionSession ({})", session.profile_level),
            encoder_device: "Apple Media Engine".to_string(),
            surface_format: format!("CVPixelFormat 0x{:08X}", stream.pixel_format),
            zero_copy: cfg.zero_copy_gpu_capture,
            codec: session.codec,
            chroma_444: session.chroma_444,
            width: cfg.width,
            height: cfg.height,
            effective_fps: stream.fps(),
            rate_control: session.rate_control,
            surface_ring_bytes: stream.ring_bytes(),
            audio: audio_filter.to_plan(),
            fallbacks,
        })
    }
}

/// Host facts used by the planner.
#[derive(Debug, Clone, Copy)]
pub struct MacHostProbe {
    pub display: DisplayClass,
    pub vt: VtEncoderProbe,
}

mod native {
    use super::{DisplayClass, MacHostProbe, VtEncoderProbe};

    /// Queries `sysctl` on macOS to determine built-in ProMotion vs external desktop class
    /// and VideoToolbox hardware encoder capabilities (M-series HEVC / M3+ AV1).
    #[cfg(target_os = "macos")]
    pub fn probe_host() -> MacHostProbe {
        fn sysctl_str(key: &str) -> Option<String> {
            let out = std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", key])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if s.is_empty() { None } else { Some(s) }
        }

        let model = sysctl_str("hw.model").unwrap_or_default();
        let brand = sysctl_str("machdep.cpu.brand_string").unwrap_or_default();
        let is_arm64 = std::env::consts::ARCH == "aarch64"
            || sysctl_str("hw.optional.arm64").as_deref() == Some("1");
        let display = if model.starts_with("MacBook") {
            DisplayClass::ProMotionBuiltIn
        } else {
            DisplayClass::External
        };
        let av1 = is_arm64 && (brand.contains("M3") || brand.contains("M4") || brand.contains("M5"));
        let hevc_444 = is_arm64
            && (brand.contains("Pro") || brand.contains("Max") || brand.contains("Ultra"));
        MacHostProbe {
            display,
            vt: VtEncoderProbe {
                hevc: true,
                av1,
                vp9: false,
                hevc_444,
            },
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn probe_host() -> MacHostProbe {
        MacHostProbe {
            display: DisplayClass::External,
            vt: VtEncoderProbe::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(codec: VideoCodecHw, fps: u32, vrr: bool, chroma_444: bool) -> UncappedScreenShareConfig {
        UncappedScreenShareConfig {
            width: 3840,
            height: 2160,
            fps,
            uncapped_vrr: vrr,
            codec,
            target_bitrate_kbps: 60_000,
            max_bitrate_kbps: 100_000,
            keyframe_interval_ms: 2_000,
            chroma_444,
            zero_copy_gpu_capture: true,
            audio_loopback: SystemAudioLoopbackMode::MacOsScreenCaptureKitApp {
                bundle_id: Some("com.valvesoftware.steam".to_string()),
            },
            opus: crate::media::uncapped_pipeline::OpusProConfig::default(),
        }
    }

    #[test]
    fn fourcc_constants_match_corevideo() {
        assert_eq!(CV_PIXEL_FORMAT_32BGRA, 0x4247_5241);
        assert_eq!(CV_PIXEL_FORMAT_420V, 0x3432_3076);
        assert_eq!(CM_VIDEO_CODEC_HEVC, 0x6876_6331);
        assert_eq!(CM_VIDEO_CODEC_AV1, 0x6176_3031);
    }

    #[test]
    fn promotion_clamps_to_120hz_external_reaches_240hz() {
        let builtin = MacOsSckitBackend {
            display: DisplayClass::ProMotionBuiltIn,
            vt_probe: VtEncoderProbe::default(),
        };
        let p = builtin.plan(&cfg(VideoCodecHw::HevcHw, 240, false, false)).unwrap();
        assert_eq!(p.effective_fps, 120);
        assert!(p.fallbacks.iter().any(|f| f.contains("clamps")));

        let ext = MacOsSckitBackend {
            display: DisplayClass::External,
            vt_probe: VtEncoderProbe::default(),
        };
        let p = ext.plan(&cfg(VideoCodecHw::HevcHw, 240, true, false)).unwrap();
        assert_eq!(p.effective_fps, 240);
        assert!(p.zero_copy);
    }

    #[test]
    fn av1_falls_back_to_hevc_unless_probed_and_av1_when_probed() {
        let def = MacOsSckitBackend {
            display: DisplayClass::External,
            vt_probe: VtEncoderProbe::default(),
        };
        let p = def.plan(&cfg(VideoCodecHw::Av1Hw, 60, false, true)).unwrap();
        assert_eq!(p.codec, VideoCodecHw::HevcHw);
        assert!(!p.chroma_444);
        assert!(!p.fallbacks.is_empty());

        let m4 = MacOsSckitBackend {
            display: DisplayClass::External,
            vt_probe: VtEncoderProbe { av1: true, ..VtEncoderProbe::default() },
        };
        let p = m4.plan(&cfg(VideoCodecHw::Av1Hw, 60, false, false)).unwrap();
        assert_eq!(p.codec, VideoCodecHw::Av1Hw);
    }

    #[test]
    fn audio_filter_excludes_self_and_targets_bundle() {
        let f = SckitAudioFilter::resolve(&SystemAudioLoopbackMode::MacOsScreenCaptureKitApp {
            bundle_id: Some(" com.apple.Music ".to_string()),
        });
        assert!(f.excludes_current_process_audio);
        assert_eq!(f.including_bundle_ids, vec!["com.apple.Music".to_string()]);
        let plan = f.to_plan();
        assert_eq!(plan.target.as_deref(), Some("com.apple.Music"));

        let all = SckitAudioFilter::resolve(&SystemAudioLoopbackMode::MacOsScreenCaptureKitApp { bundle_id: None });
        assert!(all.including_bundle_ids.is_empty() && all.to_plan().excludes_self);
        assert!(!SckitAudioFilter::resolve(&SystemAudioLoopbackMode::Disabled).to_plan().enabled);
    }

    #[test]
    fn vt_session_rate_control_and_stream_descriptor() {
        let (s, _) = plan_vt_session(&cfg(VideoCodecHw::HevcHw, 120, false, false), 120, &VtEncoderProbe::default()).unwrap();
        assert!(s.require_hardware && s.real_time && !s.allow_frame_reordering);
        assert_eq!(s.average_bit_rate_bps, 60_000_000);
        assert_eq!(s.max_key_frame_interval_frames, 240);
        let d = ScStreamDescriptor::new(3840, 2160, 240, DisplayClass::External, false, true);
        assert_eq!(d.fps(), 240);
        assert_eq!(d.queue_depth, 8);
        assert!(d.io_surface_backed && d.excludes_current_process_audio);
        assert_eq!(d.ring_bytes(), 3840u64 * 2160 * 12 / 8 * 8);
    }
}
