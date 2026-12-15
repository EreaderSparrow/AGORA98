//! Android `MediaProjection` zero-copy `AHardwareBuffer` -> NDK `AMediaCodec` surface encoder,
//! Oboe/AAudio low-latency voice descriptor and `AudioPlaybackCaptureConfiguration` UID
//! isolator.
//!
//! * **Capture**: `MediaProjection` -> `VirtualDisplay` rendering into the encoder's input
//!   `ANativeWindow` (`AMediaCodec_createInputSurface`); frames are GPU-resident
//!   `AHardwareBuffer`s flagged `AHARDWAREBUFFER_USAGE_VIDEO_ENCODE`.
//! * **Encode**: NDK `AMediaCodec` hardware AV1 / HEVC / VP9 (`video/av01`, `video/hevc`,
//!   `video/x-vnd.on2.vp9`) with realtime priority and CBR/VBR bitrate modes.
//! * **Voice**: Oboe / AAudio `LowLatency` + `Exclusive` input stream with
//!   `VoiceCommunication` preset, callback burst aligned to the Opus frame.
//! * **Game audio**: `AudioPlaybackCaptureConfiguration` matching a target UID (or all game /
//!   media usages) while excluding NT98's own UID (Android 10 / API 29+).
//!
//! Portable planner: compiles and unit-tests on every OS; probes are `cfg`-gated, std-only.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use serde::{Deserialize, Serialize};

use crate::error::{Nt98Error, Nt98Result};
use crate::media::uncapped_pipeline::{
    backend_label, effective_fps, plan_rate_control, resolve_codec_chroma, surface_bytes,
    AudioLoopbackPlan, EncoderCaps, OpusProConfig, PlatformBackendPlan, PlatformMediaBackend,
    PlatformMediaCapabilities, RateControlMode, RateControlPlan, SystemAudioLoopbackMode,
    TargetOsKind, UncappedScreenShareConfig, VideoCodecHw,
};

// ---------------------------------------------------------------------------
// NDK / Android constants
// ---------------------------------------------------------------------------

/// First API level with `AudioPlaybackCaptureConfiguration` (Android 10).
pub const MIN_SDK_AUDIO_PLAYBACK_CAPTURE: u32 = 29;
/// First API level with AV1 hardware encode on supported SoCs (Android 14 baseline).
pub const MIN_SDK_AV1_ENCODE: u32 = 34;

/// `AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM`.
pub const AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM: u32 = 1;
/// `AHARDWAREBUFFER_FORMAT_R10G10B10A2_UNORM`.
pub const AHARDWAREBUFFER_FORMAT_R10G10B10A2_UNORM: u32 = 0x2b;
/// `AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE`.
pub const AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE: u64 = 1 << 8;
/// `AHARDWAREBUFFER_USAGE_GPU_COLOR_OUTPUT`.
pub const AHARDWAREBUFFER_USAGE_GPU_COLOR_OUTPUT: u64 = 1 << 9;
/// `AHARDWAREBUFFER_USAGE_VIDEO_ENCODE`.
pub const AHARDWAREBUFFER_USAGE_VIDEO_ENCODE: u64 = 1 << 16;

/// `MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface`.
pub const COLOR_FORMAT_SURFACE: u32 = 0x7F00_0789;
/// `MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR`.
pub const BITRATE_MODE_VBR: u32 = 1;
/// `MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR`.
pub const BITRATE_MODE_CBR: u32 = 2;

/// `AAUDIO_PERFORMANCE_MODE_LOW_LATENCY`.
pub const AAUDIO_PERFORMANCE_MODE_LOW_LATENCY: u32 = 12;
/// `AAUDIO_SHARING_MODE_EXCLUSIVE`.
pub const AAUDIO_SHARING_MODE_EXCLUSIVE: u32 = 0;
/// `AAUDIO_DIRECTION_INPUT`.
pub const AAUDIO_DIRECTION_INPUT: u32 = 1;
/// `AAUDIO_INPUT_PRESET_VOICE_COMMUNICATION`.
pub const AAUDIO_INPUT_PRESET_VOICE_COMMUNICATION: u32 = 7;
/// `AAUDIO_USAGE_VOICE_COMMUNICATION`.
pub const AAUDIO_USAGE_VOICE_COMMUNICATION: u32 = 2;

/// `AudioAttributes.USAGE_UNKNOWN`.
pub const AUDIO_ATTRIBUTES_USAGE_UNKNOWN: u32 = 0;
/// `AudioAttributes.USAGE_MEDIA`.
pub const AUDIO_ATTRIBUTES_USAGE_MEDIA: u32 = 1;
/// `AudioAttributes.USAGE_GAME`.
pub const AUDIO_ATTRIBUTES_USAGE_GAME: u32 = 14;

/// MediaCodec MIME type for `codec`.
pub fn media_codec_mime(codec: VideoCodecHw) -> &'static str {
    match codec {
        VideoCodecHw::H264Hw => "video/avc",
        VideoCodecHw::Av1Hw => "video/av01",
        VideoCodecHw::HevcHw => "video/hevc",
        VideoCodecHw::Vp9Hw => "video/x-vnd.on2.vp9",
    }
}

// ---------------------------------------------------------------------------
// Capture -> encoder surface descriptors
// ---------------------------------------------------------------------------

/// `AHardwareBuffer_Desc` ring shared between `VirtualDisplay` and the encoder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AHardwareBufferDescriptor {
    pub width: u32,
    pub height: u32,
    pub format: u32,
    pub usage: u64,
    pub layers: u32,
    pub ring_depth: u32,
}

impl AHardwareBufferDescriptor {
    /// Encoder-bound buffer ring (`R8G8B8A8`, GPU color output + video encode).
    pub fn encoder_input(width: u32, height: u32, ring_depth: u32) -> Self {
        Self {
            width,
            height,
            format: AHARDWAREBUFFER_FORMAT_R8G8B8A8_UNORM,
            usage: AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE
                | AHARDWAREBUFFER_USAGE_GPU_COLOR_OUTPUT
                | AHARDWAREBUFFER_USAGE_VIDEO_ENCODE,
            layers: 1,
            ring_depth,
        }
    }

    /// Whether buffers are routable straight into a video encoder (zero CPU copy).
    pub fn is_encoder_routable(&self) -> bool {
        self.usage & AHARDWAREBUFFER_USAGE_VIDEO_ENCODE != 0
    }

    /// Total GPU memory of the ring.
    pub fn ring_bytes(&self) -> u64 {
        surface_bytes(self.width, self.height, 32) * self.ring_depth as u64
    }
}

/// NDK `AMediaFormat` configuration for the surface encoder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MediaCodecSurfaceConfig {
    pub mime: String,
    pub codec: VideoCodecHw,
    pub width: u32,
    pub height: u32,
    pub color_format: u32,
    pub bit_rate_bps: u32,
    pub max_bit_rate_bps: u32,
    pub frame_rate: u32,
    /// `KEY_I_FRAME_INTERVAL` in seconds (float allowed on API 25+; stored as milliseconds).
    pub i_frame_interval_ms: u32,
    pub bitrate_mode: u32,
    /// `KEY_LATENCY` = 1 (low-latency frame pipeline).
    pub latency: u32,
    /// `KEY_PRIORITY` = 0 (realtime).
    pub priority: u32,
    pub rate_control: RateControlPlan,
}

impl MediaCodecSurfaceConfig {
    /// Builds the realtime surface-encoder format.
    pub fn new(codec: VideoCodecHw, cfg: &UncappedScreenShareConfig, fps: u32) -> Self {
        let rate = plan_rate_control(cfg, fps);
        Self {
            mime: media_codec_mime(codec).to_string(),
            codec,
            width: cfg.width,
            height: cfg.height,
            color_format: COLOR_FORMAT_SURFACE,
            bit_rate_bps: rate.average_kbps.saturating_mul(1_000),
            max_bit_rate_bps: rate.peak_kbps.saturating_mul(1_000),
            frame_rate: fps,
            i_frame_interval_ms: rate.keyframe_interval_ms,
            bitrate_mode: match rate.mode {
                RateControlMode::Cbr => BITRATE_MODE_CBR,
                RateControlMode::CappedVbr => BITRATE_MODE_VBR,
            },
            latency: 1,
            priority: 0,
            rate_control: rate,
        }
    }

    /// `true` when this config feeds an input `Surface` (no CPU `ByteBuffer` path).
    pub fn uses_input_surface(&self) -> bool {
        self.color_format == COLOR_FORMAT_SURFACE
    }
}

/// Hardware encoder capabilities by SDK level (4:4:4 is never exposed by MediaCodec surfaces).
pub fn encoder_caps(sdk_int: u32) -> EncoderCaps {
    EncoderCaps {
        h264: true,
        av1: sdk_int >= MIN_SDK_AV1_ENCODE,
        hevc: true,
        vp9: true,
        h264_444: false,
        av1_444: false,
        hevc_444: false,
        vp9_444: false,
        max_fps: 144,
    }
}

// ---------------------------------------------------------------------------
// Oboe / AAudio low-latency voice callback
// ---------------------------------------------------------------------------

/// Oboe/AAudio low-latency microphone stream descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OboeVoiceCallbackDescriptor {
    pub direction: u32,
    pub performance_mode: u32,
    pub sharing_mode: u32,
    pub input_preset: u32,
    pub usage: u32,
    pub sample_rate_hz: u32,
    pub channel_count: u8,
    /// Frames delivered per data callback (aligned to the Opus frame).
    pub frames_per_callback: u32,
    pub float_samples: bool,
}

impl OboeVoiceCallbackDescriptor {
    /// Aligns the callback burst to the Opus frame duration (`5 ms` = 240 frames @ 48 kHz).
    pub fn for_opus(opus: &OpusProConfig) -> Nt98Result<Self> {
        if opus.frame_duration_ms == 0 {
            return Err(Nt98Error::MediaPipeline(
                "Opus frame_duration_ms must be non-zero for Oboe callback alignment".to_string(),
            ));
        }
        Ok(Self {
            direction: AAUDIO_DIRECTION_INPUT,
            performance_mode: AAUDIO_PERFORMANCE_MODE_LOW_LATENCY,
            sharing_mode: AAUDIO_SHARING_MODE_EXCLUSIVE,
            input_preset: AAUDIO_INPUT_PRESET_VOICE_COMMUNICATION,
            usage: AAUDIO_USAGE_VOICE_COMMUNICATION,
            sample_rate_hz: 48_000,
            channel_count: 1,
            frames_per_callback: 48 * opus.frame_duration_ms as u32,
            float_samples: true,
        })
    }

    /// Callback period in microseconds.
    pub fn callback_period_us(&self) -> u32 {
        self.frames_per_callback * 1_000_000 / self.sample_rate_hz
    }
}

// ---------------------------------------------------------------------------
// AudioPlaybackCaptureConfiguration UID isolator
// ---------------------------------------------------------------------------

/// `AudioPlaybackCaptureConfiguration.Builder` filter (match target UID / exclude own UID).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaybackCaptureUidFilter {
    pub enabled: bool,
    pub matching_usages: Vec<u32>,
    pub matching_uids: Vec<u32>,
    pub excluded_uids: Vec<u32>,
    pub min_sdk: u32,
    pub fallbacks: Vec<String>,
}

impl PlaybackCaptureUidFilter {
    /// Resolves `mode` with an optional `target_uid` and NT98's own `own_uid`.
    pub fn resolve(
        mode: &SystemAudioLoopbackMode,
        target_uid: Option<u32>,
        own_uid: u32,
    ) -> Nt98Result<Self> {
        let mut fallbacks = Vec::new();
        match mode {
            SystemAudioLoopbackMode::Disabled => {
                return Ok(Self {
                    enabled: false,
                    matching_usages: Vec::new(),
                    matching_uids: Vec::new(),
                    excluded_uids: Vec::new(),
                    min_sdk: MIN_SDK_AUDIO_PLAYBACK_CAPTURE,
                    fallbacks,
                })
            }
            SystemAudioLoopbackMode::AndroidAudioPlaybackCapture => {}
            other => fallbacks.push(format!(
                "foreign loopback preset {other:?} mapped to Android AudioPlaybackCapture"
            )),
        }
        if target_uid == Some(own_uid) {
            return Err(Nt98Error::MediaPipeline(
                "AudioPlaybackCapture target UID must not be NT98's own UID".to_string(),
            ));
        }
        Ok(Self {
            enabled: true,
            matching_usages: vec![
                AUDIO_ATTRIBUTES_USAGE_GAME,
                AUDIO_ATTRIBUTES_USAGE_MEDIA,
                AUDIO_ATTRIBUTES_USAGE_UNKNOWN,
            ],
            matching_uids: target_uid.into_iter().collect(),
            excluded_uids: vec![own_uid],
            min_sdk: MIN_SDK_AUDIO_PLAYBACK_CAPTURE,
            fallbacks,
        })
    }

    /// Converts to the portable cross-OS [`AudioLoopbackPlan`].
    pub fn to_plan(&self) -> AudioLoopbackPlan {
        const API: &str = "AudioPlaybackCaptureConfiguration (Per-UID Game Audio)";
        if !self.enabled {
            return AudioLoopbackPlan::disabled(API);
        }
        AudioLoopbackPlan {
            enabled: true,
            api: API.to_string(),
            isolation: if self.matching_uids.is_empty() {
                "addMatchingUsage(GAME|MEDIA|UNKNOWN) + excludeUid(NT98)".to_string()
            } else {
                "addMatchingUid(target) + excludeUid(NT98)".to_string()
            },
            target: self.matching_uids.first().map(|u| format!("uid:{u}")),
            excludes_self: !self.excluded_uids.is_empty(),
            sample_rate_hz: 48_000,
            channels: 2,
        }
    }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

/// Android `MediaProjection` + `AMediaCodec` + Oboe backend planner.
#[derive(Debug, Clone)]
pub struct AndroidMediaCodecOboeBackend {
    pub sdk_int: u32,
    pub own_uid: u32,
    pub target_uid: Option<u32>,
}

impl Default for AndroidMediaCodecOboeBackend {
    fn default() -> Self {
        let probe = native::probe_host();
        Self {
            sdk_int: probe.sdk_int,
            own_uid: probe.own_uid,
            target_uid: None,
        }
    }
}

impl PlatformMediaBackend for AndroidMediaCodecOboeBackend {
    fn os(&self) -> TargetOsKind {
        TargetOsKind::Android
    }

    fn capabilities(&self) -> PlatformMediaCapabilities {
        PlatformMediaCapabilities {
            os_name: "android".to_string(),
            hw_encoders: vec![
                "Android NDK AMediaCodec HW AV1 (Surface / AHardwareBuffer)".to_string(),
                "Android NDK AMediaCodec HW HEVC / VP9".to_string(),
            ],
            zero_copy_capture_api:
                "MediaProjection -> ANativeWindow / AHardwareBuffer Surface Zero-Copy".to_string(),
            audio_loopback_api: "AudioPlaybackCaptureConfiguration (Per-UID Game Audio)".to_string(),
            max_supported_fps: 144,
            supports_av1_hw: true,
            supports_opus_510k: true,
        }
    }

    fn plan(&self, cfg: &UncappedScreenShareConfig) -> Nt98Result<PlatformBackendPlan> {
        let caps = encoder_caps(self.sdk_int);
        let choice = resolve_codec_chroma(cfg.codec, cfg.chroma_444, &caps)?;
        let mut fallbacks = choice.fallbacks.clone();

        let requested_fps = effective_fps(cfg);
        let fps = requested_fps.min(caps.max_fps);
        if fps < requested_fps {
            fallbacks.push(format!("Android panel/encoder clamps {requested_fps} FPS to {fps} FPS"));
        }

        let codec_cfg = MediaCodecSurfaceConfig::new(choice.codec, cfg, fps);
        let buffers = AHardwareBufferDescriptor::encoder_input(cfg.width, cfg.height, 4);
        let _voice = OboeVoiceCallbackDescriptor::for_opus(&cfg.opus)?;

        let uid_filter =
            PlaybackCaptureUidFilter::resolve(&cfg.audio_loopback, self.target_uid, self.own_uid)?;
        fallbacks.extend(uid_filter.fallbacks.iter().cloned());
        if uid_filter.enabled && self.sdk_int < uid_filter.min_sdk {
            fallbacks.push(format!(
                "API {} < {}: AudioPlaybackCapture unavailable, game audio capture disabled",
                self.sdk_int, uid_filter.min_sdk
            ));
        }

        let zero_copy = cfg.zero_copy_gpu_capture && buffers.is_encoder_routable();
        Ok(PlatformBackendPlan {
            os: TargetOsKind::Android,
            backend_label: backend_label(
                "Android MediaProjection Surface",
                "NDK AMediaCodec",
                choice.codec,
                choice.chroma_444,
                zero_copy,
            ),
            capture_api: "MediaProjection VirtualDisplay -> AHardwareBuffer".to_string(),
            encoder_api: format!("NDK AMediaCodec {}", codec_cfg.mime),
            encoder_device: "SoC hardware video encoder (input Surface)".to_string(),
            surface_format: format!("AHardwareBuffer format {}", buffers.format),
            zero_copy,
            codec: choice.codec,
            chroma_444: choice.chroma_444,
            width: cfg.width,
            height: cfg.height,
            effective_fps: fps,
            rate_control: codec_cfg.rate_control,
            surface_ring_bytes: buffers.ring_bytes(),
            audio: uid_filter.to_plan(),
            fallbacks,
        })
    }
}

/// Host facts used by the planner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AndroidHostProbe {
    pub sdk_int: u32,
    pub own_uid: u32,
}

mod native {
    use super::AndroidHostProbe;

    /// Android 14 baseline when the real `ro.build.version.sdk` is not read via JNI.
    pub const ASSUMED_SDK_INT: u32 = 34;

    #[cfg(target_os = "android")]
    pub fn probe_host() -> AndroidHostProbe {
        extern "C" {
            fn __system_property_get(name: *const u8, value: *mut u8) -> i32;
            fn getuid() -> u32;
        }
        let mut buf = [0u8; 92];
        let sdk_int = unsafe {
            let len = __system_property_get(b"ro.build.version.sdk\0".as_ptr(), buf.as_mut_ptr());
            if len > 0 {
                std::str::from_utf8(&buf[..len as usize])
                    .ok()
                    .and_then(|s| s.trim().parse::<u32>().ok())
                    .filter(|&v| v > 0)
                    .unwrap_or(ASSUMED_SDK_INT)
            } else {
                ASSUMED_SDK_INT
            }
        };
        let own_uid = unsafe { getuid() };
        AndroidHostProbe { sdk_int, own_uid }
    }

    #[cfg(not(target_os = "android"))]
    pub fn probe_host() -> AndroidHostProbe {
        AndroidHostProbe {
            sdk_int: ASSUMED_SDK_INT,
            own_uid: 10_000,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(codec: VideoCodecHw) -> UncappedScreenShareConfig {
        UncappedScreenShareConfig {
            width: 2560,
            height: 1440,
            fps: 120,
            uncapped_vrr: false,
            codec,
            target_bitrate_kbps: 20_000,
            max_bitrate_kbps: 30_000,
            keyframe_interval_ms: 2_000,
            chroma_444: false,
            zero_copy_gpu_capture: true,
            audio_loopback: SystemAudioLoopbackMode::AndroidAudioPlaybackCapture,
            opus: OpusProConfig {
                frame_duration_ms: 5,
                ..OpusProConfig::default()
            },
        }
    }

    #[test]
    fn mime_and_surface_encoder_format() {
        assert_eq!(media_codec_mime(VideoCodecHw::Av1Hw), "video/av01");
        let f = MediaCodecSurfaceConfig::new(VideoCodecHw::HevcHw, &cfg(VideoCodecHw::HevcHw), 120);
        assert!(f.uses_input_surface());
        assert_eq!(f.bitrate_mode, BITRATE_MODE_VBR);
        assert_eq!(f.bit_rate_bps, 20_000_000);
        assert_eq!((f.latency, f.priority), (1, 0));
    }

    #[test]
    fn hardware_buffer_is_encoder_routable() {
        let b = AHardwareBufferDescriptor::encoder_input(2560, 1440, 4);
        assert!(b.is_encoder_routable());
        assert_eq!(b.ring_bytes(), 2560u64 * 1440 * 4 * 4);
    }

    #[test]
    fn oboe_callback_aligned_to_opus_frame() {
        let d = OboeVoiceCallbackDescriptor::for_opus(&cfg(VideoCodecHw::HevcHw).opus).unwrap();
        assert_eq!(d.frames_per_callback, 240);
        assert_eq!(d.callback_period_us(), 5_000);
        assert_eq!(d.performance_mode, AAUDIO_PERFORMANCE_MODE_LOW_LATENCY);
        assert_eq!(d.sharing_mode, AAUDIO_SHARING_MODE_EXCLUSIVE);
        let bad = OpusProConfig { frame_duration_ms: 0, ..OpusProConfig::default() };
        assert!(OboeVoiceCallbackDescriptor::for_opus(&bad).is_err());
    }

    #[test]
    fn uid_isolator_excludes_self_and_targets_uid() {
        let f = PlaybackCaptureUidFilter::resolve(
            &SystemAudioLoopbackMode::AndroidAudioPlaybackCapture,
            Some(10_123),
            10_001,
        )
        .unwrap();
        assert_eq!(f.matching_uids, vec![10_123]);
        assert_eq!(f.excluded_uids, vec![10_001]);
        assert!(f.to_plan().excludes_self);
        assert!(PlaybackCaptureUidFilter::resolve(
            &SystemAudioLoopbackMode::AndroidAudioPlaybackCapture,
            Some(5),
            5
        )
        .is_err());
        assert!(!PlaybackCaptureUidFilter::resolve(&SystemAudioLoopbackMode::Disabled, None, 1)
            .unwrap()
            .enabled);
    }

    #[test]
    fn plan_clamps_fps_and_degrades_av1_on_old_sdk() {
        let mut c = cfg(VideoCodecHw::Av1Hw);
        c.fps = 240;
        c.uncapped_vrr = true;
        let old = AndroidMediaCodecOboeBackend { sdk_int: 30, own_uid: 10_000, target_uid: None };
        let p = old.plan(&c).unwrap();
        assert_eq!(p.codec, VideoCodecHw::HevcHw);
        assert_eq!(p.effective_fps, 144);
        assert!(p.fallbacks.len() >= 2);
        let new = AndroidMediaCodecOboeBackend::default().plan(&c).unwrap();
        assert_eq!(new.codec, VideoCodecHw::Av1Hw);
        assert!(new.zero_copy);
    }
}

#[cfg(target_os = "android")]
pub mod live_capture {
    use std::sync::Arc;

    use crate::media::uncapped_pipeline::{
        NativeCaptureSessionRequest, NativeCaptureSetupMeta, NativeCaptureTargetDescriptor,
        OsCaptureBackendSession, PcmLoopbackRing, PCM_LOOPBACK_CHANNELS, PCM_LOOPBACK_SAMPLE_RATE,
    };

    pub fn list_capture_targets() -> Result<Vec<NativeCaptureTargetDescriptor>, String> {
        Ok(vec![NativeCaptureTargetDescriptor {
            id: "display:android-main".to_string(),
            kind: "display".to_string(),
            title: "Android Screen + App Audio (Echo-Excluded)".to_string(),
            app_name: "Android System".to_string(),
            pid: None,
            width: 1080,
            height: 1920,
            supports_isolated_audio: true,
            backend: "MediaProjection+AudioPlaybackCapture".to_string(),
        }])
    }

    pub struct AndroidDelegatedCaptureSession;

    impl OsCaptureBackendSession for AndroidDelegatedCaptureSession {
        fn capture_rgba_frame(
            &mut self,
            _target_id: &str,
            _low_ram_eco_mode: bool,
            _out_rgba: &mut Vec<u8>,
        ) -> Result<(u32, u32), String> {
            Err("Android live capture runs via __NT98_ANDROID__ MediaProjection bridge".to_string())
        }
    }

    pub fn start_capture_session(
        req: &NativeCaptureSessionRequest,
        _audio_ring: Arc<PcmLoopbackRing>,
    ) -> Result<(Box<dyn OsCaptureBackendSession>, NativeCaptureSetupMeta), String> {
        Ok((
            Box::new(AndroidDelegatedCaptureSession),
            NativeCaptureSetupMeta {
                native_width: if req.width > 0 { req.width } else { 1080 },
                native_height: if req.height > 0 { req.height } else { 1920 },
                audio_active: req.capture_audio,
                audio_sample_rate: PCM_LOOPBACK_SAMPLE_RATE,
                audio_channels: PCM_LOOPBACK_CHANNELS,
                backend: "MediaProjection+AudioPlaybackCapture".to_string(),
                note: "Android screen + AudioPlaybackCapture delegated to Kotlin __NT98_ANDROID__ bridge".to_string(),
                pending_permission: true,
            },
        ))
    }
}
