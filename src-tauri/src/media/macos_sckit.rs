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
/// `kCMVideoCodecType_H264` (`'avc1'`).
pub const CM_VIDEO_CODEC_H264: u32 = fourcc(b"avc1");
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
    pub h264: bool,
    pub hevc: bool,
    pub av1: bool,
    pub vp9: bool,
    pub hevc_444: bool,
}

impl Default for VtEncoderProbe {
    /// Conservative default: H.264 + HEVC hardware (AV1/VP9 enabled only when probed).
    fn default() -> Self {
        Self {
            h264: true,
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
            h264: self.h264,
            av1: self.av1,
            hevc: self.hevc,
            vp9: self.vp9,
            h264_444: false,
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
        VideoCodecHw::H264Hw => CM_VIDEO_CODEC_H264,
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
        (VideoCodecHw::H264Hw, _) => "kVTProfileLevel_H264_High_AutoLevel",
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
                h264: true,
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

#[cfg(target_os = "macos")]
pub mod live_capture {
    use core::ffi::{c_char, c_void};
    use std::collections::{HashMap, HashSet};
    use std::ffi::CStr;
    use std::sync::Arc;

    use crate::media::uncapped_pipeline::{
        fit_thumbnail_dimensions, resize_rgba_bilinear, NativeCaptureSessionRequest,
        NativeCaptureSetupMeta, NativeCaptureTargetDescriptor, OsCaptureBackendSession,
        PcmLoopbackRing, PCM_LOOPBACK_CHANNELS, PCM_LOOPBACK_SAMPLE_RATE,
    };

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CGImageRef = *const c_void;
    type CGDataProviderRef = *const c_void;
    type CGDirectDisplayID = u32;
    type CGWindowID = u32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CF_NUMBER_SINT64_TYPE: isize = 4;

    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    const K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING: u32 = 1 << 0;
    const K_CG_WINDOW_IMAGE_BEST_RESOLUTION: u32 = 1 << 3;
    const K_CG_WINDOW_IMAGE_NOMINAL_RESOLUTION: u32 = 1 << 4;

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Debug)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFAllocatorDefault: CFAllocatorRef;
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        static kCFTypeArrayCallBacks: u8;

        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> *const c_void;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFDictionaryCreate(
            allocator: CFAllocatorRef,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
        fn CFArrayCreate(
            allocator: CFAllocatorRef,
            values: *const *const c_void,
            num_values: isize,
            callbacks: *const c_void,
        ) -> CFArrayRef;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFNumberGetValue(
            number: CFNumberRef,
            the_type: isize,
            value_ptr: *mut c_void,
        ) -> bool;
        fn CFNumberCreate(
            allocator: CFAllocatorRef,
            the_type: isize,
            value_ptr: *const c_void,
        ) -> CFNumberRef;
        fn CFDataGetBytePtr(the_data: CFDataRef) -> *const u8;
        fn CFDataGetLength(the_data: CFDataRef) -> isize;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static CGRectNull: CGRect;
        static kCGWindowNumber: CFStringRef;
        static kCGWindowLayer: CFStringRef;
        static kCGWindowOwnerName: CFStringRef;
        static kCGWindowName: CFStringRef;
        static kCGWindowOwnerPID: CFStringRef;
        static kCGWindowBounds: CFStringRef;

        fn CGMainDisplayID() -> CGDirectDisplayID;
        fn CGGetActiveDisplayList(
            max_displays: u32,
            active_displays: *mut CGDirectDisplayID,
            display_count: *mut u32,
        ) -> i32;
        fn CGDisplayPixelsWide(display: CGDirectDisplayID) -> usize;
        fn CGDisplayPixelsHigh(display: CGDirectDisplayID) -> usize;
        fn CGDisplayCreateImage(display_id: CGDirectDisplayID) -> CGImageRef;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: CGWindowID) -> CFArrayRef;
        fn CGWindowListCreateImage(
            screen_bounds: CGRect,
            list_option: u32,
            window_id: CGWindowID,
            image_option: u32,
        ) -> CGImageRef;
        fn CGRectMakeWithDictionaryRepresentation(
            dict: CFDictionaryRef,
            rect: *mut CGRect,
        ) -> bool;
        fn CGImageGetWidth(image: CGImageRef) -> usize;
        fn CGImageGetHeight(image: CGImageRef) -> usize;
        fn CGImageGetBytesPerRow(image: CGImageRef) -> usize;
        fn CGImageGetBitsPerPixel(image: CGImageRef) -> usize;
        fn CGImageGetBitmapInfo(image: CGImageRef) -> u32;
        fn CGImageGetDataProvider(image: CGImageRef) -> CGDataProviderRef;
        fn CGDataProviderCopyData(provider: CGDataProviderRef) -> CFDataRef;
        fn CGImageRelease(image: CGImageRef);
        fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
        fn CGColorSpaceRelease(space: *mut c_void);
        fn CGBitmapContextCreate(
            data: *mut c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: *mut c_void,
            bitmap_info: u32,
        ) -> *mut c_void;
        fn CGContextSetInterpolationQuality(c: *mut c_void, quality: i32);
        fn CGContextDrawImage(c: *mut c_void, rect: CGRect, image: CGImageRef);
        fn CGContextRelease(c: *mut c_void);
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    struct CfGuard(CFTypeRef);
    impl CfGuard {
        #[inline]
        fn new(ptr: CFTypeRef) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }
        #[inline]
        fn as_ptr(&self) -> CFTypeRef {
            self.0
        }
    }
    impl Drop for CfGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned CoreFoundation object from a Copy/Create rule call.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    struct CgImageGuard(CGImageRef);
    impl Drop for CgImageGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned `CGImageRef`.
                unsafe { CGImageRelease(self.0) };
            }
        }
    }

    const RTLD_LAZY: core::ffi::c_int = 0x1;

    extern "C" {
        fn dlopen(filename: *const c_char, flag: core::ffi::c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> core::ffi::c_int;
    }

    struct DlGuard(*mut c_void);
    impl Drop for DlGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was opened via `dlopen`.
                unsafe { dlclose(self.0) };
            }
        }
    }

    unsafe fn cf_string_to_rust(cf_str: CFStringRef) -> Option<String> {
        if cf_str.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 1024];
        if CFStringGetCString(cf_str, buf.as_mut_ptr(), buf.len() as isize, K_CF_STRING_ENCODING_UTF8) {
            let s = CStr::from_ptr(buf.as_ptr()).to_string_lossy().trim().to_string();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        } else {
            None
        }
    }

    unsafe fn cf_number_to_i64(cf_num: CFNumberRef) -> Option<i64> {
        if cf_num.is_null() {
            return None;
        }
        let mut val: i64 = 0;
        if CFNumberGetValue(
            cf_num,
            K_CF_NUMBER_SINT64_TYPE,
            &mut val as *mut i64 as *mut c_void,
        ) {
            return Some(val);
        }
        let mut val32: i32 = 0;
        if CFNumberGetValue(
            cf_num,
            K_CF_NUMBER_SINT32_TYPE,
            &mut val32 as *mut i32 as *mut c_void,
        ) {
            return Some(val32 as i64);
        }
        None
    }

    const fn ca_fourcc(code: &[u8; 4]) -> u32 {
        ((code[0] as u32) << 24)
            | ((code[1] as u32) << 16)
            | ((code[2] as u32) << 8)
            | (code[3] as u32)
    }

    const K_AUDIO_OBJECT_SYSTEM_OBJECT: u32 = 1;
    const K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL: u32 = ca_fourcc(b"glob");
    const K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN: u32 = 0;
    const K_AUDIO_HARDWARE_PROPERTY_DEFAULT_OUTPUT_DEVICE: u32 = ca_fourcc(b"dOut");
    const K_AUDIO_HARDWARE_PROPERTY_PROCESS_OBJECT_LIST: u32 = ca_fourcc(b"prs#");
    const K_AUDIO_OBJECT_PROPERTY_NAME: u32 = ca_fourcc(b"lnam");
    const K_AUDIO_PROCESS_PROPERTY_PID: u32 = ca_fourcc(b"ppid");
    const K_AUDIO_PROCESS_PROPERTY_IS_RUNNING_OUTPUT: u32 = ca_fourcc(b"piro");
    const K_AUDIO_TAP_PROPERTY_UID: u32 = ca_fourcc(b"tuid");
    const K_AUDIO_TAP_PROPERTY_FORMAT: u32 = ca_fourcc(b"tfmt");
    const K_AUDIO_FORMAT_LINEAR_PCM: u32 = ca_fourcc(b"lpcm");
    const K_AUDIO_FORMAT_FLAG_IS_FLOAT: u32 = 1 << 0;
    const K_AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER: u32 = 1 << 2;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AudioObjectPropertyAddress {
        m_selector: u32,
        m_scope: u32,
        m_element: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct AudioStreamBasicDescription {
        m_sample_rate: f64,
        m_format_id: u32,
        m_format_flags: u32,
        m_bytes_per_packet: u32,
        m_frames_per_packet: u32,
        m_bytes_per_frame: u32,
        m_channels_per_frame: u32,
        m_bits_per_channel: u32,
        m_reserved: u32,
    }

    #[repr(C)]
    struct AudioBuffer {
        m_number_channels: u32,
        m_data_byte_size: u32,
        m_data: *mut c_void,
    }

    #[repr(C)]
    struct AudioBufferList {
        m_number_buffers: u32,
        m_buffers: [AudioBuffer; 1],
    }

    type FnAudioObjectGetPropertyDataSize = unsafe extern "C" fn(
        in_object_id: u32,
        in_address: *const AudioObjectPropertyAddress,
        in_qualifier_data_size: u32,
        in_qualifier_data: *const c_void,
        out_data_size: *mut u32,
    ) -> i32;

    type FnAudioObjectGetPropertyData = unsafe extern "C" fn(
        in_object_id: u32,
        in_address: *const AudioObjectPropertyAddress,
        in_qualifier_data_size: u32,
        in_qualifier_data: *const c_void,
        io_data_size: *mut u32,
        out_data: *mut c_void,
    ) -> i32;

    type FnAudioHardwareCreateProcessTap =
        unsafe extern "C" fn(in_description: *const c_void, out_tap_id: *mut u32) -> i32;
    type FnAudioHardwareDestroyProcessTap = unsafe extern "C" fn(in_tap_id: u32) -> i32;
    type FnAudioHardwareCreateAggregateDevice =
        unsafe extern "C" fn(in_description: CFDictionaryRef, out_device_id: *mut u32) -> i32;
    type FnAudioHardwareDestroyAggregateDevice = unsafe extern "C" fn(in_device_id: u32) -> i32;
    type FnAudioDeviceIOProc = unsafe extern "C" fn(
        in_device: u32,
        in_now: *const c_void,
        in_input_data: *const AudioBufferList,
        in_input_time: *const c_void,
        out_output_data: *mut AudioBufferList,
        in_output_time: *const c_void,
        in_client_data: *mut c_void,
    ) -> i32;
    type FnAudioDeviceCreateIOProcID = unsafe extern "C" fn(
        in_device: u32,
        in_proc: FnAudioDeviceIOProc,
        in_client_data: *mut c_void,
        out_io_proc_id: *mut *mut c_void,
    ) -> i32;
    type FnAudioDeviceDestroyIOProcID =
        unsafe extern "C" fn(in_device: u32, in_io_proc_id: *mut c_void) -> i32;
    type FnAudioDeviceStart =
        unsafe extern "C" fn(in_device: u32, in_io_proc_id: *mut c_void) -> i32;
    type FnAudioDeviceStop =
        unsafe extern "C" fn(in_device: u32, in_io_proc_id: *mut c_void) -> i32;

    struct CoreAudioProbe {
        default_output_name: Option<String>,
        has_process_tap_api: bool,
        pid_to_audio_obj: HashMap<u32, u32>,
        active_output_pids: HashSet<u32>,
    }

    fn probe_coreaudio() -> CoreAudioProbe {
        let mut result = CoreAudioProbe {
            default_output_name: None,
            has_process_tap_api: false,
            pid_to_audio_obj: HashMap::new(),
            active_output_pids: HashSet::new(),
        };

        let handle = unsafe {
            dlopen(
                b"/System/Library/Frameworks/CoreAudio.framework/CoreAudio\0".as_ptr()
                    as *const c_char,
                RTLD_LAZY,
            )
        };
        if handle.is_null() {
            return result;
        }
        let _dl = DlGuard(handle);

        let get_size_sym = unsafe {
            dlsym(
                handle,
                b"AudioObjectGetPropertyDataSize\0".as_ptr() as *const c_char,
            )
        };
        let get_data_sym = unsafe {
            dlsym(
                handle,
                b"AudioObjectGetPropertyData\0".as_ptr() as *const c_char,
            )
        };
        if get_size_sym.is_null() || get_data_sym.is_null() {
            return result;
        }
        let get_size: FnAudioObjectGetPropertyDataSize =
            unsafe { core::mem::transmute(get_size_sym) };
        let get_data: FnAudioObjectGetPropertyData = unsafe { core::mem::transmute(get_data_sym) };

        let create_tap_sym = unsafe {
            dlsym(
                handle,
                b"AudioHardwareCreateProcessTap\0".as_ptr() as *const c_char,
            )
        };
        let create_agg_sym = unsafe {
            dlsym(
                handle,
                b"AudioHardwareCreateAggregateDevice\0".as_ptr() as *const c_char,
            )
        };
        result.has_process_tap_api = !create_tap_sym.is_null() && !create_agg_sym.is_null();

        // Query default output device and its human-readable name.
        let def_addr = AudioObjectPropertyAddress {
            m_selector: K_AUDIO_HARDWARE_PROPERTY_DEFAULT_OUTPUT_DEVICE,
            m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
        };
        let mut dev_id: u32 = 0;
        let mut dev_size: u32 = core::mem::size_of::<u32>() as u32;
        if unsafe {
            get_data(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &def_addr,
                0,
                core::ptr::null(),
                &mut dev_size,
                &mut dev_id as *mut u32 as *mut c_void,
            )
        } == 0
            && dev_id != 0
        {
            let name_addr = AudioObjectPropertyAddress {
                m_selector: K_AUDIO_OBJECT_PROPERTY_NAME,
                m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
            };
            let mut cf_name: CFStringRef = core::ptr::null();
            let mut cf_size = core::mem::size_of::<CFStringRef>() as u32;
            if unsafe {
                get_data(
                    dev_id,
                    &name_addr,
                    0,
                    core::ptr::null(),
                    &mut cf_size,
                    &mut cf_name as *mut CFStringRef as *mut c_void,
                )
            } == 0
            {
                if let Some(guard) = CfGuard::new(cf_name) {
                    result.default_output_name = unsafe { cf_string_to_rust(guard.as_ptr()) };
                }
            }
        }

        // Probe macOS 14.2+ CoreAudio process object list for isolated per-app audio awareness.
        let proc_list_addr = AudioObjectPropertyAddress {
            m_selector: K_AUDIO_HARDWARE_PROPERTY_PROCESS_OBJECT_LIST,
            m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
        };
        let mut list_bytes: u32 = 0;
        if unsafe {
            get_size(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &proc_list_addr,
                0,
                core::ptr::null(),
                &mut list_bytes,
            )
        } == 0
            && list_bytes >= 4
        {
            let count = (list_bytes as usize) / core::mem::size_of::<u32>();
            let mut objs = vec![0u32; count];
            if unsafe {
                get_data(
                    K_AUDIO_OBJECT_SYSTEM_OBJECT,
                    &proc_list_addr,
                    0,
                    core::ptr::null(),
                    &mut list_bytes,
                    objs.as_mut_ptr() as *mut c_void,
                )
            } == 0
            {
                let pid_addr = AudioObjectPropertyAddress {
                    m_selector: K_AUDIO_PROCESS_PROPERTY_PID,
                    m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                    m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
                };
                let run_addr = AudioObjectPropertyAddress {
                    m_selector: K_AUDIO_PROCESS_PROPERTY_IS_RUNNING_OUTPUT,
                    m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                    m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
                };
                for obj_id in objs {
                    let mut pid: i32 = 0;
                    let mut sz = core::mem::size_of::<i32>() as u32;
                    if unsafe {
                        get_data(
                            obj_id,
                            &pid_addr,
                            0,
                            core::ptr::null(),
                            &mut sz,
                            &mut pid as *mut i32 as *mut c_void,
                        )
                    } == 0
                        && pid > 0
                    {
                        result.pid_to_audio_obj.insert(pid as u32, obj_id);
                        let mut running: u32 = 0;
                        let mut rsz = core::mem::size_of::<u32>() as u32;
                        if unsafe {
                            get_data(
                                obj_id,
                                &run_addr,
                                0,
                                core::ptr::null(),
                                &mut rsz,
                                &mut running as *mut u32 as *mut c_void,
                            )
                        } == 0
                            && running != 0
                        {
                            result.active_output_pids.insert(pid as u32);
                        }
                    }
                }
            }
        }

        result
    }

    pub fn list_capture_targets() -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        let ca = probe_coreaudio();
        let mut out = Vec::new();
        let main_id = unsafe { CGMainDisplayID() };

        let mut displays = [0 as CGDirectDisplayID; 32];
        let mut count: u32 = 0;
        let rc = unsafe { CGGetActiveDisplayList(32, displays.as_mut_ptr(), &mut count) };
        if rc == 0 && count > 0 {
            for (idx, &disp_id) in displays[..count as usize].iter().enumerate() {
                let w = unsafe { CGDisplayPixelsWide(disp_id) as u32 }.max(64);
                let h = unsafe { CGDisplayPixelsHigh(disp_id) as u32 }.max(64);
                let title = if disp_id == main_id {
                    format!("Primary Display {} ({w}x{h})", idx + 1)
                } else {
                    format!("Display {} ({w}x{h})", idx + 1)
                };
                out.push(NativeCaptureTargetDescriptor {
                    id: format!("display:{disp_id}"),
                    kind: "display".to_string(),
                    title,
                    app_name: "macOS Display".to_string(),
                    pid: None,
                    width: w,
                    height: h,
                    supports_isolated_audio: ca.has_process_tap_api,
                    backend: "CoreGraphics+CoreAudio".to_string(),
                });
            }
        } else if main_id != 0 {
            let w = unsafe { CGDisplayPixelsWide(main_id) as u32 }.max(64);
            let h = unsafe { CGDisplayPixelsHigh(main_id) as u32 }.max(64);
            out.push(NativeCaptureTargetDescriptor {
                id: format!("display:{main_id}"),
                kind: "display".to_string(),
                title: format!("Primary Display ({w}x{h})"),
                app_name: "macOS Display".to_string(),
                pid: None,
                width: w,
                height: h,
                supports_isolated_audio: ca.has_process_tap_api,
                backend: "CoreGraphics+CoreAudio".to_string(),
            });
        }

        let self_pid = std::process::id();
        let arr_raw = unsafe {
            CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                0,
            )
        };
        if let Some(arr_guard) = CfGuard::new(arr_raw) {
            let n = unsafe { CFArrayGetCount(arr_guard.as_ptr()) };
            for i in 0..n {
                let dict = unsafe { CFArrayGetValueAtIndex(arr_guard.as_ptr(), i) };
                if dict.is_null() {
                    continue;
                }
                let layer = unsafe {
                    cf_number_to_i64(CFDictionaryGetValue(dict, kCGWindowLayer)).unwrap_or(-1)
                };
                if layer != 0 {
                    continue;
                }
                let Some(wid) = (unsafe {
                    cf_number_to_i64(CFDictionaryGetValue(dict, kCGWindowNumber))
                        .filter(|&v| v > 0)
                        .map(|v| v as u32)
                }) else {
                    continue;
                };
                let pid = unsafe {
                    cf_number_to_i64(CFDictionaryGetValue(dict, kCGWindowOwnerPID))
                        .filter(|&v| v > 0)
                        .map(|v| v as u32)
                };
                if pid == Some(self_pid) {
                    continue;
                }
                let app_name = unsafe {
                    cf_string_to_rust(CFDictionaryGetValue(dict, kCGWindowOwnerName))
                }
                .unwrap_or_default();
                if app_name.is_empty() || app_name == "Window Server" || app_name == "Dock" {
                    continue;
                }
                let bounds_dict = unsafe { CFDictionaryGetValue(dict, kCGWindowBounds) };
                if bounds_dict.is_null() {
                    continue;
                }
                let mut rect = CGRect {
                    origin: CGPoint { x: 0.0, y: 0.0 },
                    size: CGSize {
                        width: 0.0,
                        height: 0.0,
                    },
                };
                if !unsafe { CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut rect) } {
                    continue;
                }
                let w = rect.size.width.round().max(0.0) as u32;
                let h = rect.size.height.round().max(0.0) as u32;
                if w < 64 || h < 64 {
                    continue;
                }
                let win_title =
                    unsafe { cf_string_to_rust(CFDictionaryGetValue(dict, kCGWindowName)) };
                let title = match win_title {
                    Some(t) if !t.is_empty() => format!("{app_name} — {t}"),
                    _ => format!("{app_name} (Window #{wid})"),
                };
                let isolated_audio = ca.has_process_tap_api
                    && pid
                        .map(|p| ca.pid_to_audio_obj.contains_key(&p) || ca.active_output_pids.contains(&p))
                        .unwrap_or(ca.has_process_tap_api);
                out.push(NativeCaptureTargetDescriptor {
                    id: format!("window:{wid}"),
                    kind: "window".to_string(),
                    title,
                    app_name,
                    pid,
                    width: w,
                    height: h,
                    supports_isolated_audio: isolated_audio || ca.has_process_tap_api,
                    backend: "CoreGraphics+CoreAudio".to_string(),
                });
            }
        }

        Ok(out)
    }

    struct CoreAudioTapContext {
        ring: Arc<PcmLoopbackRing>,
        sample_rate: u32,
        channels: u16,
        is_float: bool,
        bits_per_channel: u32,
    }

    unsafe extern "C" fn ca_io_proc(
        _in_device: u32,
        _in_now: *const c_void,
        in_input_data: *const AudioBufferList,
        _in_input_time: *const c_void,
        _out_output_data: *mut AudioBufferList,
        _in_output_time: *const c_void,
        in_client_data: *mut c_void,
    ) -> i32 {
        if in_input_data.is_null() || in_client_data.is_null() {
            return 0;
        }
        let ctx = &*(in_client_data as *const CoreAudioTapContext);
        let list = &*in_input_data;
        if list.m_number_buffers == 0 {
            return 0;
        }
        let bufs = core::slice::from_raw_parts(list.m_buffers.as_ptr(), list.m_number_buffers as usize);

        if ctx.is_float && ctx.bits_per_channel == 32 {
            if bufs.len() == 1 && !bufs[0].m_data.is_null() && bufs[0].m_data_byte_size >= 4 {
                let n_f32 = (bufs[0].m_data_byte_size as usize) / 4;
                let slice = core::slice::from_raw_parts(bufs[0].m_data as *const f32, n_f32);
                let ch = if bufs[0].m_number_channels > 0 {
                    bufs[0].m_number_channels.min(8) as u16
                } else {
                    ctx.channels
                };
                ctx.ring.push_f32_resampled(slice, ctx.sample_rate, ch);
            } else if bufs.len() >= 2 && !bufs[0].m_data.is_null() && !bufs[1].m_data.is_null() {
                let n0 = (bufs[0].m_data_byte_size as usize) / 4;
                let n1 = (bufs[1].m_data_byte_size as usize) / 4;
                let frames = n0.min(n1);
                if frames > 0 {
                    let s0 = core::slice::from_raw_parts(bufs[0].m_data as *const f32, frames);
                    let s1 = core::slice::from_raw_parts(bufs[1].m_data as *const f32, frames);
                    let mut interleaved = Vec::with_capacity(frames * 2);
                    for i in 0..frames {
                        interleaved.push(s0[i]);
                        interleaved.push(s1[i]);
                    }
                    ctx.ring.push_f32_resampled(&interleaved, ctx.sample_rate, 2);
                }
            }
        } else if !ctx.is_float && ctx.bits_per_channel == 16 {
            if bufs.len() == 1 && !bufs[0].m_data.is_null() && bufs[0].m_data_byte_size >= 2 {
                let n_i16 = (bufs[0].m_data_byte_size as usize) / 2;
                let slice = core::slice::from_raw_parts(bufs[0].m_data as *const i16, n_i16);
                let ch = bufs[0].m_number_channels.max(1) as usize;
                let mut fbuf = Vec::with_capacity(n_i16);
                for &s in slice {
                    fbuf.push((s as f32) / 32_768.0);
                }
                ctx.ring.push_f32_resampled(&fbuf, ctx.sample_rate, ch as u16);
            }
        }
        0
    }

    struct CoreAudioTapHandle {
        ca_lib: *mut c_void,
        destroy_tap: FnAudioHardwareDestroyProcessTap,
        destroy_agg: FnAudioHardwareDestroyAggregateDevice,
        destroy_ioproc: FnAudioDeviceDestroyIOProcID,
        stop_dev: FnAudioDeviceStop,
        tap_id: u32,
        agg_device_id: u32,
        io_proc_id: *mut c_void,
        ctx_ptr: *mut CoreAudioTapContext,
    }

    // SAFETY: CoreAudio object IDs and allocated context box are only cleaned up on `stop`/`Drop`.
    unsafe impl Send for CoreAudioTapHandle {}

    impl Drop for CoreAudioTapHandle {
        fn drop(&mut self) {
            unsafe {
                if self.agg_device_id != 0 && !self.io_proc_id.is_null() {
                    let _ = (self.stop_dev)(self.agg_device_id, self.io_proc_id);
                    let _ = (self.destroy_ioproc)(self.agg_device_id, self.io_proc_id);
                    self.io_proc_id = core::ptr::null_mut();
                }
                if self.agg_device_id != 0 {
                    let _ = (self.destroy_agg)(self.agg_device_id);
                    self.agg_device_id = 0;
                }
                if self.tap_id != 0 {
                    let _ = (self.destroy_tap)(self.tap_id);
                    self.tap_id = 0;
                }
                if !self.ctx_ptr.is_null() {
                    drop(Box::from_raw(self.ctx_ptr));
                    self.ctx_ptr = core::ptr::null_mut();
                }
                if !self.ca_lib.is_null() {
                    dlclose(self.ca_lib);
                    self.ca_lib = core::ptr::null_mut();
                }
            }
        }
    }

    fn try_start_coreaudio_tap(
        ring: Arc<PcmLoopbackRing>,
        target_pid: Option<u32>,
        exclude_self: bool,
        ca_probe: &CoreAudioProbe,
    ) -> Result<CoreAudioTapHandle, String> {
        if !ca_probe.has_process_tap_api {
            return Err("CoreAudio Process Tap API unavailable on this macOS version".to_string());
        }

        let ca_lib = unsafe {
            dlopen(
                b"/System/Library/Frameworks/CoreAudio.framework/CoreAudio\0".as_ptr()
                    as *const c_char,
                RTLD_LAZY,
            )
        };
        if ca_lib.is_null() {
            return Err("dlopen CoreAudio failed".to_string());
        }
        let objc_lib = unsafe {
            dlopen(
                b"/usr/lib/libobjc.A.dylib\0".as_ptr() as *const c_char,
                RTLD_LAZY,
            )
        };
        if objc_lib.is_null() {
            unsafe { dlclose(ca_lib) };
            return Err("dlopen libobjc failed".to_string());
        }
        let _objc_guard = DlGuard(objc_lib);

        macro_rules! load_sym {
            ($lib:expr, $name:literal, $ty:ty) => {{
                let p = unsafe { dlsym($lib, concat!($name, "\0").as_ptr() as *const c_char) };
                if p.is_null() {
                    unsafe { dlclose(ca_lib) };
                    return Err(format!("Missing symbol {}", $name));
                }
                unsafe { core::mem::transmute::<*mut c_void, $ty>(p) }
            }};
        }

        let create_tap = load_sym!(ca_lib, "AudioHardwareCreateProcessTap", FnAudioHardwareCreateProcessTap);
        let destroy_tap = load_sym!(ca_lib, "AudioHardwareDestroyProcessTap", FnAudioHardwareDestroyProcessTap);
        let create_agg = load_sym!(ca_lib, "AudioHardwareCreateAggregateDevice", FnAudioHardwareCreateAggregateDevice);
        let destroy_agg = load_sym!(ca_lib, "AudioHardwareDestroyAggregateDevice", FnAudioHardwareDestroyAggregateDevice);
        let create_ioproc = load_sym!(ca_lib, "AudioDeviceCreateIOProcID", FnAudioDeviceCreateIOProcID);
        let destroy_ioproc = load_sym!(ca_lib, "AudioDeviceDestroyIOProcID", FnAudioDeviceDestroyIOProcID);
        let start_dev = load_sym!(ca_lib, "AudioDeviceStart", FnAudioDeviceStart);
        let stop_dev = load_sym!(ca_lib, "AudioDeviceStop", FnAudioDeviceStop);
        let get_data = load_sym!(ca_lib, "AudioObjectGetPropertyData", FnAudioObjectGetPropertyData);

        type FnObjcGetClass = unsafe extern "C" fn(*const c_char) -> *mut c_void;
        type FnSelRegisterName = unsafe extern "C" fn(*const c_char) -> *mut c_void;
        type FnMsgSend0 = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
        type FnMsgSend1Id = unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void) -> *mut c_void;
        type FnMsgSend1Isize = unsafe extern "C" fn(*mut c_void, *mut c_void, isize);
        type FnMsgSend1Bool = unsafe extern "C" fn(*mut c_void, *mut c_void, i8);
        type FnMsgSendVoid = unsafe extern "C" fn(*mut c_void, *mut c_void);

        let objc_get_class: FnObjcGetClass = unsafe {
            let p = dlsym(objc_lib, b"objc_getClass\0".as_ptr() as *const c_char);
            if p.is_null() {
                dlclose(ca_lib);
                return Err("objc_getClass missing".to_string());
            }
            core::mem::transmute(p)
        };
        let sel_reg: FnSelRegisterName = unsafe {
            let p = dlsym(objc_lib, b"sel_registerName\0".as_ptr() as *const c_char);
            if p.is_null() {
                dlclose(ca_lib);
                return Err("sel_registerName missing".to_string());
            }
            core::mem::transmute(p)
        };
        let msg_send_ptr = unsafe { dlsym(objc_lib, b"objc_msgSend\0".as_ptr() as *const c_char) };
        if msg_send_ptr.is_null() {
            unsafe { dlclose(ca_lib) };
            return Err("objc_msgSend missing".to_string());
        }
        let msg0: FnMsgSend0 = unsafe { core::mem::transmute(msg_send_ptr) };
        let msg1_id: FnMsgSend1Id = unsafe { core::mem::transmute(msg_send_ptr) };
        let msg1_isize: FnMsgSend1Isize = unsafe { core::mem::transmute(msg_send_ptr) };
        let msg1_bool: FnMsgSend1Bool = unsafe { core::mem::transmute(msg_send_ptr) };
        let msg_void: FnMsgSendVoid = unsafe { core::mem::transmute(msg_send_ptr) };

        let cls_tap_desc = unsafe { objc_get_class(b"CATapDescription\0".as_ptr() as *const c_char) };
        if cls_tap_desc.is_null() {
            unsafe { dlclose(ca_lib) };
            return Err("CATapDescription class unavailable".to_string());
        }

        // Build toll-free bridged CFArray<CFNumber> for process object IDs.
        let mut proc_nums: Vec<CFNumberRef> = Vec::new();
        let mut include_mode = false;
        if let Some(tpid) = target_pid {
            if let Some(&obj_id) = ca_probe.pid_to_audio_obj.get(&tpid) {
                let num = unsafe {
                    CFNumberCreate(
                        kCFAllocatorDefault,
                        K_CF_NUMBER_SINT32_TYPE,
                        &(obj_id as i32) as *const i32 as *const c_void,
                    )
                };
                if !num.is_null() {
                    proc_nums.push(num);
                    include_mode = true;
                }
            }
        }
        if !include_mode && exclude_self {
            if let Some(&self_obj) = ca_probe.pid_to_audio_obj.get(&std::process::id()) {
                let num = unsafe {
                    CFNumberCreate(
                        kCFAllocatorDefault,
                        K_CF_NUMBER_SINT32_TYPE,
                        &(self_obj as i32) as *const i32 as *const c_void,
                    )
                };
                if !num.is_null() {
                    proc_nums.push(num);
                }
            }
        }
        let cf_proc_array = unsafe {
            CFArrayCreate(
                kCFAllocatorDefault,
                proc_nums.as_ptr(),
                proc_nums.len() as isize,
                &kCFTypeArrayCallBacks as *const u8 as *const c_void,
            )
        };
        for num in proc_nums {
            unsafe { CFRelease(num) };
        }
        let Some(cf_proc_guard) = CfGuard::new(cf_proc_array) else {
            unsafe { dlclose(ca_lib) };
            return Err("CFArrayCreate failed".to_string());
        };

        let sel_alloc = unsafe { sel_reg(b"alloc\0".as_ptr() as *const c_char) };
        let sel_init = if include_mode {
            unsafe { sel_reg(b"initStereoMixdownOfProcesses:\0".as_ptr() as *const c_char) }
        } else {
            unsafe { sel_reg(b"initStereoGlobalTapButExcludeProcesses:\0".as_ptr() as *const c_char) }
        };
        let sel_set_mute = unsafe { sel_reg(b"setMuteBehavior:\0".as_ptr() as *const c_char) };
        let sel_set_private = unsafe { sel_reg(b"setPrivate:\0".as_ptr() as *const c_char) };
        let sel_release = unsafe { sel_reg(b"release\0".as_ptr() as *const c_char) };

        let allocated = unsafe { msg0(cls_tap_desc, sel_alloc) };
        let tap_desc = unsafe { msg1_id(allocated, sel_init, cf_proc_guard.as_ptr()) };
        if tap_desc.is_null() {
            unsafe { dlclose(ca_lib) };
            return Err("CATapDescription init failed".to_string());
        }
        unsafe {
            msg1_isize(tap_desc, sel_set_mute, 0);
            msg1_bool(tap_desc, sel_set_private, 1);
        }

        let mut tap_id: u32 = 0;
        let tap_status = unsafe { create_tap(tap_desc, &mut tap_id) };
        unsafe { msg_void(tap_desc, sel_release) };
        if tap_status != 0 || tap_id == 0 {
            unsafe { dlclose(ca_lib) };
            return Err(format!("AudioHardwareCreateProcessTap failed (OSStatus {tap_status})"));
        }

        // Read tap UID and audio format.
        let mut tap_uid: CFStringRef = core::ptr::null();
        let mut uid_sz = core::mem::size_of::<CFStringRef>() as u32;
        let uid_addr = AudioObjectPropertyAddress {
            m_selector: K_AUDIO_TAP_PROPERTY_UID,
            m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
        };
        if unsafe {
            get_data(
                tap_id,
                &uid_addr,
                0,
                core::ptr::null(),
                &mut uid_sz,
                &mut tap_uid as *mut CFStringRef as *mut c_void,
            )
        } != 0
            || tap_uid.is_null()
        {
            unsafe {
                let _ = destroy_tap(tap_id);
                dlclose(ca_lib);
            }
            return Err("Failed reading kAudioTapPropertyUID".to_string());
        }
        let tap_uid_guard = CfGuard(tap_uid);

        let mut fmt = AudioStreamBasicDescription::default();
        let mut fmt_sz = core::mem::size_of::<AudioStreamBasicDescription>() as u32;
        let fmt_addr = AudioObjectPropertyAddress {
            m_selector: K_AUDIO_TAP_PROPERTY_FORMAT,
            m_scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
            m_element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
        };
        let _ = unsafe {
            get_data(
                tap_id,
                &fmt_addr,
                0,
                core::ptr::null(),
                &mut fmt_sz,
                &mut fmt as *mut AudioStreamBasicDescription as *mut c_void,
            )
        };

        let cf_str = |s: &[u8]| -> Option<CfGuard> {
            let ptr = unsafe {
                CFStringCreateWithCString(
                    kCFAllocatorDefault,
                    s.as_ptr() as *const c_char,
                    K_CF_STRING_ENCODING_UTF8,
                )
            };
            CfGuard::new(ptr)
        };

        let k_uid = cf_str(b"uid\0").unwrap();
        let k_drift = cf_str(b"drift\0").unwrap();
        let k_name = cf_str(b"name\0").unwrap();
        let k_private = cf_str(b"private\0").unwrap();
        let k_taps = cf_str(b"taps\0").unwrap();
        let k_autostart = cf_str(b"tapautostart\0").unwrap();

        let agg_name = cf_str(b"NT98-Loopback-Tap\0").unwrap();
        let agg_uid_str = format!("io.nt98.tap.{}.{}\0", std::process::id(), tap_id);
        let agg_uid = cf_str(agg_uid_str.as_bytes()).unwrap();
        let one_val: i32 = 1;
        let cf_one = CfGuard::new(unsafe {
            CFNumberCreate(
                kCFAllocatorDefault,
                K_CF_NUMBER_SINT32_TYPE,
                &one_val as *const i32 as *const c_void,
            )
        })
        .unwrap();

        let subtap_keys = [k_uid.as_ptr(), k_drift.as_ptr()];
        let subtap_vals = [tap_uid_guard.as_ptr(), cf_one.as_ptr()];
        let subtap_dict = CfGuard::new(unsafe {
            CFDictionaryCreate(
                kCFAllocatorDefault,
                subtap_keys.as_ptr(),
                subtap_vals.as_ptr(),
                2,
                &kCFTypeDictionaryKeyCallBacks as *const u8 as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const u8 as *const c_void,
            )
        })
        .unwrap();

        let taps_vals = [subtap_dict.as_ptr()];
        let taps_arr = CfGuard::new(unsafe {
            CFArrayCreate(
                kCFAllocatorDefault,
                taps_vals.as_ptr(),
                1,
                &kCFTypeArrayCallBacks as *const u8 as *const c_void,
            )
        })
        .unwrap();

        let agg_keys = [
            k_name.as_ptr(),
            k_uid.as_ptr(),
            k_private.as_ptr(),
            k_autostart.as_ptr(),
            k_taps.as_ptr(),
        ];
        let agg_vals = [
            agg_name.as_ptr(),
            agg_uid.as_ptr(),
            cf_one.as_ptr(),
            cf_one.as_ptr(),
            taps_arr.as_ptr(),
        ];
        let agg_dict = CfGuard::new(unsafe {
            CFDictionaryCreate(
                kCFAllocatorDefault,
                agg_keys.as_ptr(),
                agg_vals.as_ptr(),
                5,
                &kCFTypeDictionaryKeyCallBacks as *const u8 as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const u8 as *const c_void,
            )
        })
        .unwrap();

        let mut agg_device_id: u32 = 0;
        let agg_status = unsafe { create_agg(agg_dict.as_ptr(), &mut agg_device_id) };
        if agg_status != 0 || agg_device_id == 0 {
            unsafe {
                let _ = destroy_tap(tap_id);
                dlclose(ca_lib);
            }
            return Err(format!(
                "AudioHardwareCreateAggregateDevice failed (OSStatus {agg_status})"
            ));
        }

        let sample_rate = if fmt.m_sample_rate >= 8_000.0 && fmt.m_sample_rate <= 384_000.0 {
            fmt.m_sample_rate.round() as u32
        } else {
            PCM_LOOPBACK_SAMPLE_RATE
        };
        let is_float = fmt.m_format_id == 0
            || (fmt.m_format_id == K_AUDIO_FORMAT_LINEAR_PCM
                && (fmt.m_format_flags & K_AUDIO_FORMAT_FLAG_IS_FLOAT) != 0);
        let bits = if fmt.m_bits_per_channel > 0 {
            fmt.m_bits_per_channel
        } else {
            32
        };
        let _signed_ok = (fmt.m_format_flags & K_AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER) != 0;

        let ctx_box = Box::new(CoreAudioTapContext {
            ring,
            sample_rate,
            channels: fmt.m_channels_per_frame.clamp(1, 8) as u16,
            is_float,
            bits_per_channel: bits,
        });
        let ctx_ptr = Box::into_raw(ctx_box);

        let mut io_proc_id: *mut c_void = core::ptr::null_mut();
        let io_rc = unsafe {
            create_ioproc(
                agg_device_id,
                ca_io_proc,
                ctx_ptr as *mut c_void,
                &mut io_proc_id,
            )
        };
        if io_rc != 0 || io_proc_id.is_null() {
            unsafe {
                let _ = destroy_agg(agg_device_id);
                let _ = destroy_tap(tap_id);
                drop(Box::from_raw(ctx_ptr));
                dlclose(ca_lib);
            }
            return Err(format!("AudioDeviceCreateIOProcID failed (OSStatus {io_rc})"));
        }

        let start_rc = unsafe { start_dev(agg_device_id, io_proc_id) };
        if start_rc != 0 {
            unsafe {
                let _ = destroy_ioproc(agg_device_id, io_proc_id);
                let _ = destroy_agg(agg_device_id);
                let _ = destroy_tap(tap_id);
                drop(Box::from_raw(ctx_ptr));
                dlclose(ca_lib);
            }
            return Err(format!("AudioDeviceStart failed (OSStatus {start_rc})"));
        }

        Ok(CoreAudioTapHandle {
            ca_lib,
            destroy_tap,
            destroy_agg,
            destroy_ioproc,
            stop_dev,
            tap_id,
            agg_device_id,
            io_proc_id,
            ctx_ptr,
        })
    }

    pub struct MacOsLiveCaptureSession {
        audio_tap: Option<CoreAudioTapHandle>,
    }

    impl OsCaptureBackendSession for MacOsLiveCaptureSession {
        fn capture_rgba_frame(
            &mut self,
            target_id: &str,
            low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            capture_macos_target_rgba_scaled(target_id, None, false, low_ram_eco_mode, out_rgba)
        }

        fn capture_rgba_frame_scaled(
            &mut self,
            target_id: &str,
            dst_w: u32,
            dst_h: u32,
            low_ram_eco_mode: bool,
            out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            let target_dims = if dst_w >= 64 && dst_h >= 64 {
                Some((dst_w, dst_h))
            } else {
                None
            };
            capture_macos_target_rgba_scaled(target_id, target_dims, false, low_ram_eco_mode, out_rgba)
        }

        fn stop(&mut self) {
            self.audio_tap.take();
        }
    }

    pub fn capture_thumbnail_rgba(
        target_id: &str,
        max_width: u32,
        max_height: u32,
    ) -> Result<(u32, u32, Vec<u8>), String> {
        let mut out = Vec::new();
        let (w, h) = capture_macos_target_rgba_scaled(
            target_id,
            Some((max_width, max_height)),
            true,
            true,
            &mut out,
        )?;
        Ok((w, h, out))
    }

    fn capture_macos_target_rgba_scaled(
        target_id: &str,
        target_dims: Option<(u32, u32)>,
        fit_aspect: bool,
        low_ram_eco_mode: bool,
        out_rgba: &mut Vec<u8>,
    ) -> Result<(u32, u32), String> {
        let img_ref = if let Some(wid_str) = target_id.strip_prefix("window:") {
            let wid: CGWindowID = wid_str
                .trim()
                .parse()
                .map_err(|_| format!("Invalid macOS window target id '{target_id}'"))?;
            let use_nominal = low_ram_eco_mode
                || target_dims.map(|(tw, th)| tw <= 1920 && th <= 1200).unwrap_or(false);
            let img_opts = K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING
                | if use_nominal {
                    K_CG_WINDOW_IMAGE_NOMINAL_RESOLUTION
                } else {
                    K_CG_WINDOW_IMAGE_BEST_RESOLUTION
                };
            unsafe {
                CGWindowListCreateImage(
                    CGRectNull,
                    K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW,
                    wid,
                    img_opts,
                )
            }
        } else {
            let disp_id: CGDirectDisplayID = target_id
                .strip_prefix("display:")
                .and_then(|s| s.trim().parse::<u32>().ok())
                .filter(|&id| id != 0)
                .unwrap_or_else(|| unsafe { CGMainDisplayID() });
            unsafe { CGDisplayCreateImage(disp_id) }
        };

        if img_ref.is_null() {
            let has_perm = unsafe { CGPreflightScreenCaptureAccess() };
            return Err(if !has_perm {
                "macOS Screen Recording permission required (System Settings -> Privacy & Security -> Screen Recording)".to_string()
            } else {
                format!("macOS CoreGraphics capture returned null for target '{target_id}'")
            });
        }
        let _img_guard = CgImageGuard(img_ref);

        let w = unsafe { CGImageGetWidth(img_ref) };
        let h = unsafe { CGImageGetHeight(img_ref) };
        if w == 0 || h == 0 {
            return Err(format!("Unsupported macOS CGImage geometry {w}x{h}"));
        }

        let (dst_w, dst_h) = match target_dims {
            Some((tw, th)) if fit_aspect => {
                let (fw, fh) = fit_thumbnail_dimensions(w as u32, h as u32, tw, th);
                (fw as usize, fh as usize)
            }
            Some((tw, th)) => (tw.max(2) as usize, th.max(2) as usize),
            None => (w, h),
        };

        // Fast Path: Hardware-accelerated Quartz / Accelerate CGBitmapContext direct RGBA8 render + scale.
        // Avoids 24–31 MB Retina CGDataProviderCopyData readback, BGRA->RGBA CPU swizzle, and Rust CPU resize!
        let color_space = unsafe { CGColorSpaceCreateDeviceRGB() };
        if !color_space.is_null() {
            let needed = dst_w * dst_h * 4;
            out_rgba.clear();
            out_rgba.resize(needed, 0);
            // kCGImageAlphaNoneSkipLast (5) | kCGBitmapByteOrder32Big (0x4000) = 0x4005 (RGBX in memory)
            // Fallback: kCGImageAlphaPremultipliedLast (1) | kCGBitmapByteOrder32Big (0x4000) = 0x4001 (RGBA in memory)
            let mut ctx = unsafe {
                CGBitmapContextCreate(
                    out_rgba.as_mut_ptr() as *mut c_void,
                    dst_w,
                    dst_h,
                    8,
                    dst_w * 4,
                    color_space,
                    0x4005,
                )
            };
            if ctx.is_null() {
                ctx = unsafe {
                    CGBitmapContextCreate(
                        out_rgba.as_mut_ptr() as *mut c_void,
                        dst_w,
                        dst_h,
                        8,
                        dst_w * 4,
                        color_space,
                        0x4001,
                    )
                };
            }
            unsafe { CGColorSpaceRelease(color_space) };

            if !ctx.is_null() {
                unsafe {
                    // kCGInterpolationLow = 2 when scaling down >=1.5x for real-time 60fps; kCGInterpolationDefault = 0 otherwise
                    let interp = if w > dst_w || h > dst_h { 2 } else { 1 };
                    CGContextSetInterpolationQuality(ctx, interp);
                    let rect = CGRect {
                        origin: CGPoint { x: 0.0, y: 0.0 },
                        size: CGSize {
                            width: dst_w as f64,
                            height: dst_h as f64,
                        },
                    };
                    CGContextDrawImage(ctx, rect, img_ref);
                    CGContextRelease(ctx);
                }
                // Ensure opaque alpha byte (0x4005 leaves X undefined on some older Quartz paths)
                for px in out_rgba.chunks_exact_mut(4) {
                    px[3] = 255;
                }
                return Ok((dst_w as u32, dst_h as u32));
            }
        }

        let bpr = unsafe { CGImageGetBytesPerRow(img_ref) };
        let bpp = unsafe { CGImageGetBitsPerPixel(img_ref) };
        let bitmap_info = unsafe { CGImageGetBitmapInfo(img_ref) };

        if bpp != 32 {
            return Err(format!(
                "Unsupported macOS CGImage geometry {w}x{h} ({bpp} bpp)"
            ));
        }

        let provider = unsafe { CGImageGetDataProvider(img_ref) };
        if provider.is_null() {
            return Err("CGImageGetDataProvider returned null".to_string());
        }
        let cf_data = unsafe { CGDataProviderCopyData(provider) };
        let Some(data_guard) = CfGuard::new(cf_data) else {
            return Err("CGDataProviderCopyData returned null".to_string());
        };

        let ptr = unsafe { CFDataGetBytePtr(data_guard.as_ptr()) };
        let len = unsafe { CFDataGetLength(data_guard.as_ptr()) as usize };
        if ptr.is_null() || len < (h - 1) * bpr + w * 4 {
            return Err("CGImage pixel buffer smaller than expected dimensions".to_string());
        }
        let src = unsafe { core::slice::from_raw_parts(ptr, len) };

        out_rgba.resize(w * h * 4, 255);
        let byte_order = bitmap_info & 0x7000;
        let alpha_info = bitmap_info & 0x1F;
        // kCGBitmapByteOrder32Little = 0x2000; First/PremultipliedFirst/NoneSkipFirst = 2, 4, 6 -> BGRA in memory.
        let is_bgra = byte_order == 0x2000 && matches!(alpha_info, 2 | 4 | 6);
        let is_argb = byte_order == 0x4000 && matches!(alpha_info, 2 | 4 | 6);

        for y in 0..h {
            let src_row = &src[y * bpr..y * bpr + w * 4];
            let dst_row = &mut out_rgba[y * w * 4..(y + 1) * w * 4];
            if is_bgra {
                for (sp, dp) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dp[0] = sp[2];
                    dp[1] = sp[1];
                    dp[2] = sp[0];
                    dp[3] = 255;
                }
            } else if is_argb {
                for (sp, dp) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dp[0] = sp[1];
                    dp[1] = sp[2];
                    dp[2] = sp[3];
                    dp[3] = 255;
                }
            } else {
                for (sp, dp) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dp[0] = sp[0];
                    dp[1] = sp[1];
                    dp[2] = sp[2];
                    dp[3] = 255;
                }
            }
        }

        if fit_aspect && (w != dst_w || h != dst_h) {
            let mut scaled = Vec::new();
            resize_rgba_bilinear(out_rgba, w as u32, h as u32, &mut scaled, dst_w as u32, dst_h as u32);
            *out_rgba = scaled;
            return Ok((dst_w as u32, dst_h as u32));
        }

        Ok((w as u32, h as u32))
    }

    pub fn start_capture_session(
        req: &NativeCaptureSessionRequest,
        audio_ring: Arc<PcmLoopbackRing>,
    ) -> Result<(Box<dyn OsCaptureBackendSession>, NativeCaptureSetupMeta), String> {
        let ca = probe_coreaudio();

        // Hybrid Audio-Only Loopback Fast Path (`capture_video == false`):
        // Pairs zero-copy GPU WebKit `getDisplayMedia` (ScreenCaptureKit IOSurface -> VideoToolbox)
        // with isolated 48kHz stereo CoreAudio Process Tap without touching CGDisplayCreateImage!
        if !req.capture_video {
            let mut audio_active = false;
            let mut audio_tap = None;
            let mut note = "CoreAudio loopback standby".to_string();
            if req.capture_audio {
                match try_start_coreaudio_tap(
                    audio_ring,
                    req.audio_target_pid,
                    req.exclude_self_audio,
                    &ca,
                ) {
                    Ok(handle) => {
                        audio_active = true;
                        audio_tap = Some(handle);
                        note = if let Some(p) = req.audio_target_pid {
                            format!("CoreAudio isolated process tap active (PID {p})")
                        } else {
                            "CoreAudio system stereo loopback active (NT98 self-excluded)".to_string()
                        };
                    }
                    Err(err) => {
                        note = format!("CoreAudio loopback unavailable: {err}");
                    }
                }
            }
            return Ok((
                Box::new(MacOsLiveCaptureSession { audio_tap }),
                NativeCaptureSetupMeta {
                    native_width: req.width.max(64),
                    native_height: req.height.max(64),
                    audio_active,
                    audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                    audio_channels: PCM_LOOPBACK_CHANNELS,
                    backend: "CoreAudio-Tap-Only".to_string(),
                    note,
                    pending_permission: false,
                },
            ));
        }

        if !unsafe { CGPreflightScreenCaptureAccess() } {
            let _ = unsafe { CGRequestScreenCaptureAccess() };
        }

        let targets = list_capture_targets()?;
        let matched = targets
            .iter()
            .find(|t| t.id == req.target_id)
            .or_else(|| targets.iter().find(|t| t.kind == "display"));
        let (native_width, native_height, window_pid, probe_target_id) = match matched {
            Some(t) => (t.width, t.height, t.pid, t.id.clone()),
            None => (1920, 1080, None, req.target_id.clone()),
        };

        // Fail-fast real pixel probe: on macOS 15+ (Sequoia / macOS 26+), CGDisplayCreateImage and
        // CGWindowListCreateImage are obsoleted and return NULL or blank all-zero buffers. Verify a real
        // 64x36 frame succeeds before spawning any background worker so NT98 immediately uses the
        // Apple ScreenCaptureKit -> IOSurface -> VideoToolbox zero-copy path instead of emitting 0 fps.
        let mut probe_rgba = Vec::with_capacity(64 * 36 * 4);
        let probe_ok = match capture_macos_target_rgba_scaled(
            &probe_target_id,
            Some((64, 36)),
            false,
            true,
            &mut probe_rgba,
        ) {
            Ok((pw, ph)) if pw > 0 && ph > 0 && probe_rgba.len() >= (pw as usize) * (ph as usize) * 4 => {
                probe_rgba
                    .chunks_exact(4)
                    .any(|px| px[0] != 0 || px[1] != 0 || px[2] != 0)
            }
            _ => false,
        };
        if !probe_ok {
            return Err(
                "macOS CoreGraphics capture unavailable on this macOS version; using ScreenCaptureKit zero-copy path"
                    .to_string(),
            );
        }

        let mut audio_active = false;
        let mut audio_tap = None;
        let mut note = if let Some(dev) = &ca.default_output_name {
            format!("CoreGraphics capture ready (audio out: {dev})")
        } else {
            "CoreGraphics capture ready".to_string()
        };

        if req.capture_audio {
            let target_pid = req.audio_target_pid.or(window_pid);
            match try_start_coreaudio_tap(audio_ring, target_pid, req.exclude_self_audio, &ca) {
                Ok(handle) => {
                    audio_active = true;
                    audio_tap = Some(handle);
                    note = if let Some(p) = target_pid {
                        format!("CoreGraphics + CoreAudio isolated process tap (PID {p})")
                    } else {
                        "CoreGraphics + CoreAudio system loopback (self-excluded)".to_string()
                    };
                }
                Err(err) => {
                    note = format!("CoreGraphics video active (CoreAudio loopback unavailable: {err})");
                }
            }
        }

        Ok((
            Box::new(MacOsLiveCaptureSession { audio_tap }),
            NativeCaptureSetupMeta {
                native_width,
                native_height,
                audio_active,
                audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                audio_channels: PCM_LOOPBACK_CHANNELS,
                backend: "CoreGraphics+CoreAudio".to_string(),
                note,
                pending_permission: false,
            },
        ))
    }

    #[cfg(test)]
    mod macos_live_tests {
        use super::*;

        #[test]
        fn live_macos_enumerates_displays_and_probes_coreaudio() {
            let targets = list_capture_targets().expect("macOS target listing must succeed");
            assert!(
                targets.iter().any(|t| t.kind == "display" && t.width >= 64 && t.height >= 64),
                "expected at least 1 active display on macOS, got {targets:?}"
            );
            let ca = probe_coreaudio();
            // CoreAudio probe must never panic; on desktop Macs a default output device is usually present.
            let _ = ca.default_output_name;
        }
    }
}
