//! Lock-Free SPSC Real-Time Audio DSP Pipeline (`AudioDspPipeline`).
//!
//! Engineered for NT98's `< 0.5%` background gaming CPU budget while delivering studio-grade
//! **up to 510,000 bps fullband 48 kHz stereo Opus** (`5ms` / `10ms` ultra-low-latency frames):
//!
//! 1. **Wait-Free SPSC Ring Buffers (`rtrb`)**: OS audio capture callbacks (WASAPI /
//!    CoreAudio-SCK / PipeWire / AAudio) push interleaved `f32` PCM into a lock-free
//!    `rtrb::Producer<f32>` while the DSP consumer drains `rtrb::Consumer<f32>` with zero
//!    mutex contention, zero priority inversion, and zero heap allocations.
//! 2. **AEC3 Reference Delay Alignment (`Aec3ReferenceAligner`)**: Aligns far-end render /
//!    loopback audio across a preallocated `250 ms` circular delay line and runs a 32-tap
//!    normalized NLMS adaptive echo filter with double-talk protection.
//! 3. **Neural Spectral Denoising (`nnnoiseless` RNNoise)**: Dual-channel `DenoiseState`
//!    (`480` samples = `10 ms` @ `48 kHz`, plus zero-latency sliding overlap for `5 ms`
//!    frames) suppressing mechanical keyboard clicks and GPU fan whine.
//! 4. **Broadcast AGC + Brickwall Limiter (`AgcLimiterStage`)**: Envelope-tracked automatic
//!    gain targeting `-18 dBFS` with a `-0.9 dBFS` soft-knee ceiling (`|x| <= 1.0`).
//! 5. **Pure-Rust RFC 6716 Opus Packetizer (`opus_framing`)**: TOC byte, frame-count codes
//!    `0..=3`, length coding and padding for stereo fullband `5/10/20 ms` frames up to
//!    `510,000 bps` (`319/638/1275`-byte CBR frames) with **zero `cmake`/C dependencies**. The
//!    optional `native-libopus` feature adds `NativeLibopusBackend` (`audiopus`).
//! 6. **Xrun Accounting**: `xruns() = spsc_underruns + spsc_overruns`; [`AudioDspPipeline::new_split`]
//!    hands `Send` wait-free producer handles to the OS capture/render callback threads.

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use nnnoiseless::DenoiseState;
use rtrb::{Consumer, Producer, RingBuffer};
use serde::{Deserialize, Serialize};

use crate::error::{Nt98Error, Nt98Result};
use crate::media::uncapped_pipeline::OpusProConfig;

/// Native fullband sample rate used across NT98's Opus & RNNoise pipeline (`48,000 Hz`).
pub const OPUS_FULLBAND_SAMPLE_RATE_HZ: u32 = 48_000;

/// Minimum RFC 6716 Opus bitrate (`6,000 bps` narrowband speech floor).
pub const OPUS_MIN_BITRATE_BPS: u32 = 6_000;

/// Maximum RFC 6716 Opus master bitrate (`510,000 bps` fullband stereo — zero tiering!).
pub const OPUS_MAX_PRO_BITRATE_BPS: u32 = 510_000;

/// Maximum per-channel samples in a supported low-latency frame (`20 ms` @ `48 kHz` = `960`).
pub const MAX_SAMPLES_PER_CHANNEL: usize = 960;

/// Native `nnnoiseless` RNNoise frame length (`10 ms` @ `48 kHz` = `480` samples).
pub const RNNOISE_FRAME_SAMPLES: usize = DenoiseState::<'static>::FRAME_SIZE;

/// Preallocated SPSC ring buffer capacity (`16,384` stereo `f32` samples ≈ `170 ms` cushion).
const SPSC_RING_CAPACITY_SAMPLES: usize = 16_384;

/// Maximum acoustic echo delay window (`250 ms` @ `48 kHz` = `12,000` mono samples).
const AEC3_DELAY_LINE_SAMPLES: usize = 12_000;

/// Number of adaptive NLMS filter taps per sub-band delay anchor.
const AEC3_NLMS_TAPS: usize = 32;

/// Scaling factor to map normalized `[-1.0, 1.0]` float PCM into 16-bit RNNoise domain.
const PCM16_SCALE: f32 = 32_768.0;
const INV_PCM16_SCALE: f32 = 1.0 / 32_768.0;

/// Validates an [`OpusProConfig`] against NT98's ultra-low-latency fullband constraints
/// (`5ms`, `10ms`, or `20ms` frames; `6,000..=510,000 bps` unlocked bitrate).
pub fn validate_opus_pro_config(config: &OpusProConfig) -> Nt98Result<usize> {
    if config.bitrate_bps < OPUS_MIN_BITRATE_BPS || config.bitrate_bps > OPUS_MAX_PRO_BITRATE_BPS {
        return Err(Nt98Error::MediaPipeline(format!(
            "OpusProConfig bitrate_bps ({}) out of valid RFC 6716 range ({}..={} bps)",
            config.bitrate_bps, OPUS_MIN_BITRATE_BPS, OPUS_MAX_PRO_BITRATE_BPS
        )));
    }

    let samples_per_channel = match config.frame_duration_ms {
        5 => 240usize,
        10 => 480usize,
        20 => 960usize,
        other => {
            return Err(Nt98Error::MediaPipeline(format!(
                "Unsupported Opus frame_duration_ms ({other}ms): NT98 requires 5ms, 10ms, or 20ms"
            )));
        }
    };

    if config.bitrate_bps > 256_000 && !config.stereo_fullband {
        return Err(Nt98Error::MediaPipeline(
            "Bitrates above 256 kbps require stereo_fullband = true".to_string(),
        ));
    }

    Ok(samples_per_channel)
}

/// Lock-free atomic telemetry counters exported from the real-time audio DSP worker.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AudioDspTelemetrySnapshot {
    pub processed_frames: u64,
    pub spsc_underruns: u64,
    pub spsc_overruns: u64,
    pub vad_speech_prob_pct: u32,
    pub aec3_delay_ms: u32,
    pub current_agc_gain_x100: u32,
    /// Total real-time glitches: `spsc_underruns + spsc_overruns` (an "xrun" in JACK/ALSA terms).
    #[serde(default)]
    pub xruns: u64,
}

#[derive(Default)]
struct SharedAudioAtomics {
    processed_frames: AtomicU64,
    spsc_underruns: AtomicU64,
    spsc_overruns: AtomicU64,
    vad_speech_prob_pct: AtomicU32,
    aec3_delay_ms: AtomicU32,
    current_agc_gain_x100: AtomicU32,
}

/// AEC3-inspired reference delay line + normalized NLMS adaptive echo suppressor.
struct Aec3ReferenceAligner {
    delay_ring: Box<[f32; AEC3_DELAY_LINE_SAMPLES]>,
    write_pos: usize,
    estimated_delay_samples: usize,
    nlms_weights: [f32; AEC3_NLMS_TAPS],
}

impl Aec3ReferenceAligner {
    fn new(initial_delay_ms: u32) -> Self {
        let clamped_ms = initial_delay_ms.min(240) as usize;
        Self {
            delay_ring: Box::new([0.0; AEC3_DELAY_LINE_SAMPLES]),
            write_pos: 0,
            estimated_delay_samples: (clamped_ms * 48).max(AEC3_NLMS_TAPS),
            nlms_weights: [0.0; AEC3_NLMS_TAPS],
        }
    }

    #[inline]
    fn push_far_end_sample(&mut self, sample: f32) {
        self.delay_ring[self.write_pos] = sample;
        self.write_pos += 1;
        if self.write_pos >= AEC3_DELAY_LINE_SAMPLES {
            self.write_pos = 0;
        }
    }

    /// Runs zero-allocation NLMS adaptive echo cancellation against the aligned reference.
    fn process_in_place(
        &mut self,
        mic_left: &mut [f32],
        mic_right: Option<&mut [f32]>,
        far_end_ref: &[f32],
    ) {
        let n = mic_left.len().min(far_end_ref.len());
        let mut right_opt = mic_right;

        for i in 0..n {
            self.push_far_end_sample(far_end_ref[i]);

            // Read aligned reference tap window behind `write_pos - estimated_delay_samples`
            let mut x_tap = [0.0f32; AEC3_NLMS_TAPS];
            let mut ref_power = 1e-6f32;
            let anchor = (self.write_pos + AEC3_DELAY_LINE_SAMPLES - self.estimated_delay_samples)
                % AEC3_DELAY_LINE_SAMPLES;

            for (tap_idx, slot) in x_tap.iter_mut().enumerate() {
                let ring_idx =
                    (anchor + AEC3_DELAY_LINE_SAMPLES - tap_idx) % AEC3_DELAY_LINE_SAMPLES;
                let v = self.delay_ring[ring_idx];
                *slot = v;
                ref_power += v * v;
            }

            let mut echo_est = 0.0f32;
            for tap_idx in 0..AEC3_NLMS_TAPS {
                echo_est += self.nlms_weights[tap_idx] * x_tap[tap_idx];
            }

            let err_l = mic_left[i] - echo_est;
            mic_left[i] = err_l;

            if let Some(ref mut r_slice) = right_opt {
                r_slice[i] -= echo_est;
            }

            // Double-talk guard: only adapt NLMS taps when far-end energy is meaningful
            // and residual near-end spike does not indicate strong simultaneous speech.
            if ref_power > 1e-4 && (err_l * err_l) < (4.0 * ref_power) {
                let mu = 0.12f32 / ref_power;
                for tap_idx in 0..AEC3_NLMS_TAPS {
                    self.nlms_weights[tap_idx] =
                        (self.nlms_weights[tap_idx] + mu * err_l * x_tap[tap_idx]).clamp(-1.5, 1.5);
                }
            }
        }
    }

    #[inline]
    fn delay_ms(&self) -> u32 {
        (self.estimated_delay_samples / 48) as u32
    }
}

/// Dual-channel `nnnoiseless` RNNoise wrapper supporting `5ms` (`240`), `10ms` (`480`),
/// and `20ms` (`960`) frames with zero heap allocations on the audio callback path.
struct RnnoiseStereoStage {
    left_state: Box<DenoiseState<'static>>,
    right_state: Box<DenoiseState<'static>>,
    left_overlap_in: [f32; RNNOISE_FRAME_SAMPLES],
    right_overlap_in: [f32; RNNOISE_FRAME_SAMPLES],
    rnnoise_out_buf: [f32; RNNOISE_FRAME_SAMPLES],
}

impl RnnoiseStereoStage {
    fn new() -> Self {
        Self {
            left_state: DenoiseState::new(),
            right_state: DenoiseState::new(),
            left_overlap_in: [0.0; RNNOISE_FRAME_SAMPLES],
            right_overlap_in: [0.0; RNNOISE_FRAME_SAMPLES],
            rnnoise_out_buf: [0.0; RNNOISE_FRAME_SAMPLES],
        }
    }

    fn process_channel_zero_alloc(
        state: &mut DenoiseState<'_>,
        overlap_in: &mut [f32; RNNOISE_FRAME_SAMPLES],
        out_scratch: &mut [f32; RNNOISE_FRAME_SAMPLES],
        samples: &mut [f32],
    ) -> f32 {
        let len = samples.len();
        if len == 240 {
            // 5ms ultra-low-latency mode: shift 240-sample history left, load new 240 samples,
            // run 480-sample RNNoise pass, and emit upper 240 denoised samples.
            overlap_in.copy_within(240..480, 0);
            for i in 0..240 {
                overlap_in[240 + i] = (samples[i] * PCM16_SCALE).clamp(-32_768.0, 32_767.0);
            }
            let vad = state.process_frame(out_scratch, overlap_in);
            for i in 0..240 {
                samples[i] = out_scratch[240 + i] * INV_PCM16_SCALE;
            }
            vad
        } else {
            // 10ms (480) or 20ms (2 x 480) native RNNoise cadence
            let mut vad_acc = 0.0f32;
            let mut chunks = 0u32;
            for sub in samples.chunks_exact_mut(RNNOISE_FRAME_SAMPLES) {
                for i in 0..RNNOISE_FRAME_SAMPLES {
                    overlap_in[i] = (sub[i] * PCM16_SCALE).clamp(-32_768.0, 32_767.0);
                }
                vad_acc += state.process_frame(out_scratch, overlap_in);
                for i in 0..RNNOISE_FRAME_SAMPLES {
                    sub[i] = out_scratch[i] * INV_PCM16_SCALE;
                }
                chunks += 1;
            }
            if chunks > 0 {
                vad_acc / (chunks as f32)
            } else {
                0.0
            }
        }
    }

    fn denoise_in_place(&mut self, left: &mut [f32], right: Option<&mut [f32]>) -> f32 {
        let vad_l = Self::process_channel_zero_alloc(
            &mut self.left_state,
            &mut self.left_overlap_in,
            &mut self.rnnoise_out_buf,
            left,
        );
        if let Some(r_slice) = right {
            let vad_r = Self::process_channel_zero_alloc(
                &mut self.right_state,
                &mut self.right_overlap_in,
                &mut self.rnnoise_out_buf,
                r_slice,
            );
            0.5 * (vad_l + vad_r)
        } else {
            vad_l
        }
    }
}

/// Envelope-tracked Broadcast AGC (`-18 dBFS` target) + `-0.9 dBFS` soft-knee limiter.
struct AgcLimiterStage {
    current_gain: f32,
    rms_env: f32,
}

impl AgcLimiterStage {
    fn new() -> Self {
        Self {
            current_gain: 1.0,
            rms_env: 0.05,
        }
    }

    fn process_in_place(&mut self, left: &mut [f32], right: Option<&mut [f32]>) -> f32 {
        const TARGET_RMS: f32 = 0.125_892_54; // -18.0 dBFS
        const NOISE_GATE_RMS: f32 = 0.001_258_9; // -58.0 dBFS
        const MAX_BOOST_GAIN: f32 = 6.0; // +15.5 dB ceiling so background room tone stays quiet
        const LIMITER_CEILING: f32 = 0.901_571_1; // -0.9 dBFS

        let n = left.len();
        if n == 0 {
            return self.current_gain;
        }

        let mut energy = 0.0f32;
        if let Some(ref r) = right {
            for i in 0..n {
                energy += 0.5 * (left[i] * left[i] + r[i] * r[i]);
            }
        } else {
            for &s in left.iter() {
                energy += s * s;
            }
        }
        let frame_rms = (energy / (n as f32)).sqrt();
        self.rms_env = 0.85 * self.rms_env + 0.15 * frame_rms;

        let desired_gain = if self.rms_env > NOISE_GATE_RMS {
            (TARGET_RMS / self.rms_env.max(1e-5)).clamp(0.25, MAX_BOOST_GAIN)
        } else {
            1.0
        };

        // Fast attack when attenuating loud gaming shouts, smooth release when boosting
        let smoothing = if desired_gain < self.current_gain {
            0.35
        } else {
            0.06
        };
        let step_gain = self.current_gain + smoothing * (desired_gain - self.current_gain);
        self.current_gain = step_gain;

        for s in left.iter_mut() {
            *s = soft_knee_limit(*s * step_gain, LIMITER_CEILING);
        }
        if let Some(r_slice) = right {
            for s in r_slice.iter_mut() {
                *s = soft_knee_limit(*s * step_gain, LIMITER_CEILING);
            }
        }

        self.current_gain
    }
}

#[inline]
fn soft_knee_limit(x: f32, ceiling: f32) -> f32 {
    let abs_x = x.abs();
    if abs_x <= ceiling {
        x
    } else {
        let excess = (abs_x - ceiling) / (1.0 - ceiling).max(1e-4);
        let compressed = ceiling + (1.0 - ceiling) * excess.tanh();
        compressed.copysign(x).clamp(-1.0, 1.0)
    }
}

/// Lock-free SPSC capture + render-reference audio frame processor.
///
/// All work buffers (`left_scratch`, `right_scratch`, `ref_scratch`, RNNoise overlap arrays,
/// and AEC3 delay rings) are allocated once in [`Self::new`]; [`Self::process_frame_zero_alloc`]
/// performs **zero heap allocations**.
pub struct AudioDspPipeline {
    config: OpusProConfig,
    samples_per_channel: usize,
    channels: usize,
    capture_producer: Option<Producer<f32>>,
    capture_consumer: Consumer<f32>,
    loopback_ref_producer: Option<Producer<f32>>,
    loopback_ref_consumer: Consumer<f32>,
    aec3: Aec3ReferenceAligner,
    rnnoise: RnnoiseStereoStage,
    agc: AgcLimiterStage,
    left_scratch: Box<[f32; MAX_SAMPLES_PER_CHANNEL]>,
    right_scratch: Box<[f32; MAX_SAMPLES_PER_CHANNEL]>,
    ref_scratch: Box<[f32; MAX_SAMPLES_PER_CHANNEL]>,
    atomics: Arc<SharedAudioAtomics>,
}

impl AudioDspPipeline {
    /// Constructs a validated, preallocated real-time `AudioDspPipeline`.
    ///
    /// The pipeline keeps both SPSC producers internally (single-owner convenience API). Use
    /// [`Self::new_split`] to hand the producers to the OS audio callback thread instead.
    pub fn new(config: OpusProConfig) -> Nt98Result<Self> {
        let samples_per_channel = validate_opus_pro_config(&config)?;
        let channels = if config.stereo_fullband { 2 } else { 1 };

        let (capture_producer, capture_consumer) =
            RingBuffer::<f32>::new(SPSC_RING_CAPACITY_SAMPLES);
        let (loopback_ref_producer, loopback_ref_consumer) =
            RingBuffer::<f32>::new(SPSC_RING_CAPACITY_SAMPLES);

        let aec3 = Aec3ReferenceAligner::new(24);
        let atomics = Arc::new(SharedAudioAtomics::default());
        atomics
            .aec3_delay_ms
            .store(aec3.delay_ms(), Ordering::Relaxed);
        atomics.current_agc_gain_x100.store(100, Ordering::Relaxed);

        Ok(Self {
            config,
            samples_per_channel,
            channels,
            capture_producer: Some(capture_producer),
            capture_consumer,
            loopback_ref_producer: Some(loopback_ref_producer),
            loopback_ref_consumer,
            aec3,
            rnnoise: RnnoiseStereoStage::new(),
            agc: AgcLimiterStage::new(),
            left_scratch: Box::new([0.0; MAX_SAMPLES_PER_CHANNEL]),
            right_scratch: Box::new([0.0; MAX_SAMPLES_PER_CHANNEL]),
            ref_scratch: Box::new([0.0; MAX_SAMPLES_PER_CHANNEL]),
            atomics,
        })
    }

    /// Returns the active validated [`OpusProConfig`].
    #[inline]
    pub fn opus_config(&self) -> &OpusProConfig {
        &self.config
    }

    /// Returns the exact interleaved sample count per Opus frame (`samples_per_channel * channels`).
    #[inline]
    pub fn interleaved_frame_len(&self) -> usize {
        self.samples_per_channel * self.channels
    }

    /// Like [`Self::new`], but returns the wait-free SPSC producers as `Send` handles so the OS
    /// capture / render callbacks can live on their own real-time threads while the DSP thread
    /// owns the consumer side. Internal `push_*` methods become no-ops (`0` pushed).
    pub fn new_split(
        config: OpusProConfig,
    ) -> Nt98Result<(Self, AudioCaptureProducer, AudioReferenceProducer)> {
        let mut dsp = Self::new(config)?;
        let cap = dsp.capture_producer.take().expect("fresh pipeline owns producer");
        let rf = dsp.loopback_ref_producer.take().expect("fresh pipeline owns producer");
        let atomics = Arc::clone(&dsp.atomics);
        Ok((
            dsp,
            AudioCaptureProducer { producer: cap, atomics: Arc::clone(&atomics) },
            AudioReferenceProducer { producer: rf, atomics },
        ))
    }

    /// Wait-free SPSC producer ingress for OS microphone / per-app loopback capture samples.
    /// Bulk `write_chunk` copy: zero heap allocation, zero locks.
    pub fn push_capture_interleaved(&mut self, interleaved_pcm: &[f32]) -> usize {
        match self.capture_producer.as_mut() {
            Some(p) => push_slice_counting_overrun(p, interleaved_pcm, &self.atomics),
            None => 0,
        }
    }

    /// Wait-free SPSC producer ingress for far-end speaker render reference (used by AEC3).
    pub fn push_render_reference_mono(&mut self, mono_ref_pcm: &[f32]) -> usize {
        match self.loopback_ref_producer.as_mut() {
            Some(p) => push_slice_counting_overrun(p, mono_ref_pcm, &self.atomics),
            None => 0,
        }
    }

    /// Total real-time glitches so far (`spsc_underruns + spsc_overruns`).
    #[inline]
    pub fn xruns(&self) -> u64 {
        self.atomics.spsc_underruns.load(Ordering::Relaxed)
            + self.atomics.spsc_overruns.load(Ordering::Relaxed)
    }

    /// Zero-allocation real-time DSP callback tick:
    /// drains one `5ms`/`10ms`/`20ms` frame from the lock-free `rtrb` SPSC consumer,
    /// executes AEC3 -> `nnnoiseless` RNNoise -> Broadcast AGC + Soft-Knee Limiter in
    /// preallocated buffers, and writes processed interleaved `f32` PCM into `out_interleaved`.
    pub fn process_frame_zero_alloc(&mut self, out_interleaved: &mut [f32]) -> Nt98Result<bool> {
        let needed = self.interleaved_frame_len();
        if out_interleaved.len() < needed {
            return Err(Nt98Error::MediaPipeline(format!(
                "Audio DSP output slice too small: got {}, need {}",
                out_interleaved.len(),
                needed
            )));
        }

        if self.capture_consumer.slots() < needed {
            self.atomics.spsc_underruns.fetch_add(1, Ordering::Relaxed);
            out_interleaved[..needed].fill(0.0);
            return Ok(false);
        }

        let spc = self.samples_per_channel;

        // 1. Deinterleave from lock-free SPSC ring buffer into preallocated channel slices
        //    (bulk `read_chunk`: one atomic commit per frame instead of one per sample).
        if let Ok(chunk) = self.capture_consumer.read_chunk(needed) {
            let (a, b) = chunk.as_slices();
            let at = |k: usize| if k < a.len() { a[k] } else { b[k - a.len()] };
            if self.channels == 2 {
                for i in 0..spc {
                    self.left_scratch[i] = at(2 * i);
                    self.right_scratch[i] = at(2 * i + 1);
                }
            } else {
                for i in 0..spc {
                    self.left_scratch[i] = at(i);
                }
            }
            chunk.commit_all();
        }

        // Drain aligned far-end reference samples (filling 0.0 when speaker output is silent).
        let ref_avail = self.loopback_ref_consumer.slots().min(spc);
        if ref_avail > 0 {
            if let Ok(chunk) = self.loopback_ref_consumer.read_chunk(ref_avail) {
                let (a, b) = chunk.as_slices();
                self.ref_scratch[..a.len()].copy_from_slice(a);
                self.ref_scratch[a.len()..a.len() + b.len()].copy_from_slice(b);
                chunk.commit_all();
            }
        }
        self.ref_scratch[ref_avail..spc].fill(0.0);

        // 2. AEC3 reference delay alignment & NLMS adaptive echo suppression.
        if self.config.aec3_enabled {
            if self.channels == 2 {
                self.aec3.process_in_place(
                    &mut self.left_scratch[..spc],
                    Some(&mut self.right_scratch[..spc]),
                    &self.ref_scratch[..spc],
                );
            } else {
                self.aec3.process_in_place(
                    &mut self.left_scratch[..spc],
                    None,
                    &self.ref_scratch[..spc],
                );
            }
        }

        // 3. `nnnoiseless` 48 kHz RNNoise neural spectral suppression.
        if self.config.rnnoise_enabled {
            let vad = if self.channels == 2 {
                self.rnnoise.denoise_in_place(
                    &mut self.left_scratch[..spc],
                    Some(&mut self.right_scratch[..spc]),
                )
            } else {
                self.rnnoise
                    .denoise_in_place(&mut self.left_scratch[..spc], None)
            };
            self.atomics
                .vad_speech_prob_pct
                .store((vad.clamp(0.0, 1.0) * 100.0) as u32, Ordering::Relaxed);
        }

        // 4. Broadcast AGC + Soft-Knee Brickwall Limiter (`|sample| <= 1.0`).
        if self.config.agc_enabled {
            let gain = if self.channels == 2 {
                self.agc.process_in_place(
                    &mut self.left_scratch[..spc],
                    Some(&mut self.right_scratch[..spc]),
                )
            } else {
                self.agc
                    .process_in_place(&mut self.left_scratch[..spc], None)
            };
            self.atomics
                .current_agc_gain_x100
                .store((gain * 100.0) as u32, Ordering::Relaxed);
        } else {
            for s in &mut self.left_scratch[..spc] {
                *s = s.clamp(-1.0, 1.0);
            }
            if self.channels == 2 {
                for s in &mut self.right_scratch[..spc] {
                    *s = s.clamp(-1.0, 1.0);
                }
            }
        }

        // 5. Re-interleave ready for SIMD `audiopus` encoding + RFC 9605 SFrame encryption.
        if self.channels == 2 {
            for i in 0..spc {
                out_interleaved[2 * i] = self.left_scratch[i];
                out_interleaved[2 * i + 1] = self.right_scratch[i];
            }
        } else {
            out_interleaved[..spc].copy_from_slice(&self.left_scratch[..spc]);
        }

        self.atomics.processed_frames.fetch_add(1, Ordering::Relaxed);
        Ok(true)
    }

    /// Lock-free snapshot of real-time DSP counters.
    pub fn telemetry(&self) -> AudioDspTelemetrySnapshot {
        AudioDspTelemetrySnapshot {
            processed_frames: self.atomics.processed_frames.load(Ordering::Relaxed),
            spsc_underruns: self.atomics.spsc_underruns.load(Ordering::Relaxed),
            spsc_overruns: self.atomics.spsc_overruns.load(Ordering::Relaxed),
            vad_speech_prob_pct: self.atomics.vad_speech_prob_pct.load(Ordering::Relaxed),
            aec3_delay_ms: self.atomics.aec3_delay_ms.load(Ordering::Relaxed),
            current_agc_gain_x100: self.atomics.current_agc_gain_x100.load(Ordering::Relaxed),
            xruns: self.xruns(),
        }
    }
}

/// Bulk wait-free push; records one overrun when the ring could not take the full slice.
fn push_slice_counting_overrun(
    producer: &mut Producer<f32>,
    src: &[f32],
    atomics: &SharedAudioAtomics,
) -> usize {
    let n = src.len().min(producer.slots());
    if n < src.len() {
        atomics.spsc_overruns.fetch_add(1, Ordering::Relaxed);
    }
    if n == 0 {
        return 0;
    }
    match producer.write_chunk(n) {
        Ok(mut chunk) => {
            let (a, b) = chunk.as_mut_slices();
            let (src_a, src_b) = src[..n].split_at(a.len());
            a.copy_from_slice(src_a);
            b.copy_from_slice(src_b);
            chunk.commit_all();
            n
        }
        Err(_) => 0,
    }
}

/// `Send` wait-free producer handle for the OS capture callback (microphone / app loopback).
pub struct AudioCaptureProducer {
    producer: Producer<f32>,
    atomics: Arc<SharedAudioAtomics>,
}

impl AudioCaptureProducer {
    /// Pushes interleaved PCM; returns samples accepted (overruns are counted as xruns).
    #[inline]
    pub fn push_interleaved(&mut self, pcm: &[f32]) -> usize {
        push_slice_counting_overrun(&mut self.producer, pcm, &self.atomics)
    }

    /// Free capacity in samples.
    #[inline]
    pub fn free_slots(&self) -> usize {
        self.producer.slots()
    }
}

/// `Send` wait-free producer handle for the speaker render reference (AEC far-end).
pub struct AudioReferenceProducer {
    producer: Producer<f32>,
    atomics: Arc<SharedAudioAtomics>,
}

impl AudioReferenceProducer {
    #[inline]
    pub fn push_mono(&mut self, pcm: &[f32]) -> usize {
        push_slice_counting_overrun(&mut self.producer, pcm, &self.atomics)
    }
}

// ------------------------------------------------------------------------------------------
// Pure-Rust RFC 6716 Opus TOC + frame packetizer (zero `cmake`, zero C dependencies)
// ------------------------------------------------------------------------------------------

/// RFC 6716 §3 Opus packet framing implemented in pure Rust.
///
/// This is a **packetizer/parser**, not a codec: it builds and validates the Table-of-Contents
/// byte, frame-count codes `0..=3`, 1/2-byte frame length coding and padding for any encoder's
/// frames (libopus via the optional `native-libopus` feature, a hardware/other encoder, or the
/// [`SizedPcmPlaceholderBackend`] used by tests). Stereo fullband `5 ms` / `10 ms` / `20 ms`
/// CELT packets at up to `510,000 bps` map to CBR frame sizes of `319` / `638` / `1275` bytes.
pub mod opus_framing {
    use super::{validate_opus_pro_config, OpusProConfig};
    use crate::error::{Nt98Error, Nt98Result};

    /// Maximum bytes in a single Opus frame (RFC 6716 §3.2.1). `510 kbps x 20 ms = 1275 B` exactly.
    pub const OPUS_MAX_FRAME_BYTES: usize = 1275;
    /// Maximum total audio per packet (`120 ms`).
    pub const OPUS_MAX_PACKET_DURATION_US: u32 = 120_000;
    /// Maximum frames per code-3 packet (`48` x `2.5 ms` = `120 ms`).
    pub const OPUS_MAX_FRAMES_PER_PACKET: usize = 48;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum OpusMode {
        Silk,
        Hybrid,
        Celt,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    pub enum OpusBandwidth {
        Narrowband,
        Mediumband,
        Wideband,
        SuperWideband,
        Fullband,
    }

    /// Frame durations NT98 emits (`5/10/20 ms`) plus `2.5 ms` for completeness.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum OpusFrameDuration {
        Ms2_5,
        Ms5,
        Ms10,
        Ms20,
    }

    impl OpusFrameDuration {
        pub const fn micros(self) -> u32 {
            match self {
                Self::Ms2_5 => 2_500,
                Self::Ms5 => 5_000,
                Self::Ms10 => 10_000,
                Self::Ms20 => 20_000,
            }
        }

        pub fn from_ms(ms: u8) -> Nt98Result<Self> {
            match ms {
                5 => Ok(Self::Ms5),
                10 => Ok(Self::Ms10),
                20 => Ok(Self::Ms20),
                other => Err(Nt98Error::MediaPipeline(format!(
                    "Opus frame duration {other} ms unsupported (NT98: 5, 10, 20)"
                ))),
            }
        }
    }

    /// Opus Table-of-Contents byte: `config(5) | s(1) | c(2)`.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct OpusToc {
        pub config: u8,
        pub stereo: bool,
        /// Frame-count code: `0` one frame, `1` two equal, `2` two different, `3` arbitrary.
        pub code: u8,
    }

    impl OpusToc {
        pub fn new(config: u8, stereo: bool, code: u8) -> Nt98Result<Self> {
            if config > 31 || code > 3 {
                return Err(Nt98Error::MediaPipeline(format!(
                    "invalid Opus TOC config={config} code={code}"
                )));
            }
            Ok(Self { config, stereo, code })
        }

        /// Fullband CELT TOC (`config` 28..=31): the NT98 studio profile.
        pub fn fullband_celt(duration: OpusFrameDuration, stereo: bool, code: u8) -> Nt98Result<Self> {
            let config = match duration {
                OpusFrameDuration::Ms2_5 => 28,
                OpusFrameDuration::Ms5 => 29,
                OpusFrameDuration::Ms10 => 30,
                OpusFrameDuration::Ms20 => 31,
            };
            Self::new(config, stereo, code)
        }

        #[inline]
        pub const fn to_byte(self) -> u8 {
            (self.config << 3) | ((self.stereo as u8) << 2) | self.code
        }

        #[inline]
        pub const fn from_byte(b: u8) -> Self {
            Self { config: b >> 3, stereo: (b & 0x04) != 0, code: b & 0x03 }
        }

        pub fn mode(self) -> OpusMode {
            match self.config {
                0..=11 => OpusMode::Silk,
                12..=15 => OpusMode::Hybrid,
                _ => OpusMode::Celt,
            }
        }

        pub fn bandwidth(self) -> OpusBandwidth {
            match self.config {
                0..=3 | 16..=19 => OpusBandwidth::Narrowband,
                4..=7 => OpusBandwidth::Mediumband,
                8..=11 | 20..=23 => OpusBandwidth::Wideband,
                12..=13 | 24..=27 => OpusBandwidth::SuperWideband,
                _ => OpusBandwidth::Fullband,
            }
        }

        /// Per-frame duration in microseconds (RFC 6716 Table 2).
        pub fn frame_duration_us(self) -> u32 {
            match self.config {
                0..=11 => [10_000, 20_000, 40_000, 60_000][(self.config & 3) as usize],
                12..=15 => [10_000, 20_000][(self.config & 1) as usize],
                _ => [2_500, 5_000, 10_000, 20_000][(self.config & 3) as usize],
            }
        }

        #[inline]
        pub fn channels(self) -> usize {
            if self.stereo {
                2
            } else {
                1
            }
        }
    }

    /// CBR frame size in bytes for `bitrate_bps` at `duration` (rounded up, capped at `1275`).
    pub fn cbr_frame_bytes(bitrate_bps: u32, duration: OpusFrameDuration) -> usize {
        let bits = bitrate_bps as u64 * duration.micros() as u64;
        (((bits + 7_999_999) / 8_000_000) as usize).min(OPUS_MAX_FRAME_BYTES)
    }

    #[inline]
    fn length_coding_len(len: usize) -> usize {
        if len < 252 {
            1
        } else {
            2
        }
    }

    fn write_frame_length(len: usize, out: &mut [u8]) -> usize {
        if len < 252 {
            out[0] = len as u8;
            1
        } else {
            let first = 252 + (len & 3);
            out[0] = first as u8;
            out[1] = ((len - first) >> 2) as u8;
            2
        }
    }

    fn read_frame_length(data: &[u8]) -> Option<(usize, usize)> {
        let first = *data.first()? as usize;
        if first < 252 {
            Some((first, 1))
        } else {
            let second = *data.get(1)? as usize;
            Some((4 * second + first, 2))
        }
    }

    fn check_frame(len: usize) -> Nt98Result<()> {
        if len > OPUS_MAX_FRAME_BYTES {
            Err(Nt98Error::MediaPipeline(format!(
                "Opus frame {len} B exceeds RFC 6716 maximum of {OPUS_MAX_FRAME_BYTES} B"
            )))
        } else {
            Ok(())
        }
    }

    fn need(out: &[u8], n: usize) -> Nt98Result<()> {
        if out.len() < n {
            Err(Nt98Error::MediaPipeline(format!(
                "Opus packet buffer too small: need {n}, have {}",
                out.len()
            )))
        } else {
            Ok(())
        }
    }

    /// Code 0: exactly one frame. Returns bytes written. Zero heap allocation.
    pub fn write_packet_code0(toc: OpusToc, frame: &[u8], out: &mut [u8]) -> Nt98Result<usize> {
        check_frame(frame.len())?;
        need(out, 1 + frame.len())?;
        out[0] = OpusToc { code: 0, ..toc }.to_byte();
        out[1..1 + frame.len()].copy_from_slice(frame);
        Ok(1 + frame.len())
    }

    /// Code 1 (equal sizes) or code 2 (different sizes) two-frame packet; picks the cheapest.
    pub fn write_packet_two_frames(toc: OpusToc, f1: &[u8], f2: &[u8], out: &mut [u8]) -> Nt98Result<usize> {
        check_frame(f1.len())?;
        check_frame(f2.len())?;
        if 2 * toc.frame_duration_us() > OPUS_MAX_PACKET_DURATION_US {
            return Err(Nt98Error::MediaPipeline("two frames exceed 120 ms".into()));
        }
        if f1.len() == f2.len() {
            need(out, 1 + 2 * f1.len())?;
            out[0] = OpusToc { code: 1, ..toc }.to_byte();
            out[1..1 + f1.len()].copy_from_slice(f1);
            out[1 + f1.len()..1 + 2 * f1.len()].copy_from_slice(f2);
            Ok(1 + 2 * f1.len())
        } else {
            let total = 1 + length_coding_len(f1.len()) + f1.len() + f2.len();
            need(out, total)?;
            out[0] = OpusToc { code: 2, ..toc }.to_byte();
            let mut c = 1 + write_frame_length(f1.len(), &mut out[1..]);
            out[c..c + f1.len()].copy_from_slice(f1);
            c += f1.len();
            out[c..c + f2.len()].copy_from_slice(f2);
            Ok(total)
        }
    }

    /// Code 3: `frames.len()` (`1..=48`) frames, CBR when all equal else VBR, with optional padding.
    pub fn write_packet_code3(
        toc: OpusToc,
        frames: &[&[u8]],
        padding: usize,
        out: &mut [u8],
    ) -> Nt98Result<usize> {
        let m = frames.len();
        if m == 0 || m > OPUS_MAX_FRAMES_PER_PACKET {
            return Err(Nt98Error::MediaPipeline(format!("code-3 frame count {m} not in 1..=48")));
        }
        if m as u64 * toc.frame_duration_us() as u64 > OPUS_MAX_PACKET_DURATION_US as u64 {
            return Err(Nt98Error::MediaPipeline("code-3 packet exceeds 120 ms".into()));
        }
        for f in frames {
            check_frame(f.len())?;
        }
        let cbr = frames.iter().all(|f| f.len() == frames[0].len());
        // RFC 6716 §3.2.5: each 0xFF length byte adds 254 padding bytes; a final byte < 255 adds its value.
        let n255 = if padding > 254 { (padding - 255) / 254 + 1 } else { 0 };
        let pad_len_bytes = if padding == 0 { 0 } else { n255 + 1 };
        let mut total = 2 + pad_len_bytes + frames.iter().map(|f| f.len()).sum::<usize>() + padding;
        if !cbr {
            total += frames[..m - 1].iter().map(|f| length_coding_len(f.len())).sum::<usize>();
        }
        need(out, total)?;
        out[0] = OpusToc { code: 3, ..toc }.to_byte();
        out[1] = ((!cbr as u8) << 7) | (((padding > 0) as u8) << 6) | (m as u8);
        let mut c = 2;
        if padding > 0 {
            let mut rem = padding;
            while rem > 254 {
                out[c] = 255;
                c += 1;
                rem -= 254;
            }
            out[c] = rem as u8;
            c += 1;
        }
        if !cbr {
            for f in &frames[..m - 1] {
                c += write_frame_length(f.len(), &mut out[c..]);
            }
        }
        for f in frames {
            out[c..c + f.len()].copy_from_slice(f);
            c += f.len();
        }
        out[c..c + padding].fill(0);
        c += padding;
        debug_assert_eq!(c, total);
        Ok(c)
    }

    /// Parsed packet view (frame ranges index into the original packet; no allocation).
    #[derive(Debug, Clone, Copy)]
    pub struct ParsedOpusPacket {
        pub toc: OpusToc,
        frame_count: u8,
        ranges: [(u16, u16); OPUS_MAX_FRAMES_PER_PACKET],
        pub padding_bytes: usize,
    }

    impl ParsedOpusPacket {
        #[inline]
        pub fn frame_count(&self) -> usize {
            self.frame_count as usize
        }

        pub fn frame<'a>(&self, packet: &'a [u8], idx: usize) -> Option<&'a [u8]> {
            if idx >= self.frame_count() {
                return None;
            }
            let (off, len) = self.ranges[idx];
            packet.get(off as usize..off as usize + len as usize)
        }

        pub fn duration_us(&self) -> u32 {
            self.frame_count as u32 * self.toc.frame_duration_us()
        }
    }

    /// Validates and parses an Opus packet per RFC 6716 §3.4 rules `[R1]..[R7]`.
    pub fn parse_opus_packet(packet: &[u8]) -> Nt98Result<ParsedOpusPacket> {
        let bad = |m: &str| Nt98Error::MediaPipeline(format!("invalid Opus packet: {m}"));
        let toc_byte = *packet.first().ok_or_else(|| bad("R1: empty packet"))?;
        let toc = OpusToc::from_byte(toc_byte);
        let mut parsed = ParsedOpusPacket { toc, frame_count: 0, ranges: [(0, 0); OPUS_MAX_FRAMES_PER_PACKET], padding_bytes: 0 };
        let body = &packet[1..];
        let push = |p: &mut ParsedOpusPacket, off: usize, len: usize| -> Nt98Result<()> {
            if len > OPUS_MAX_FRAME_BYTES {
                return Err(bad("frame > 1275 bytes"));
            }
            p.ranges[p.frame_count as usize] = (off as u16, len as u16);
            p.frame_count += 1;
            Ok(())
        };
        match toc.code {
            0 => push(&mut parsed, 1, body.len())?,
            1 => {
                if body.len() % 2 != 0 {
                    return Err(bad("R3: code-1 payload must be even"));
                }
                let n = body.len() / 2;
                push(&mut parsed, 1, n)?;
                push(&mut parsed, 1 + n, n)?;
            }
            2 => {
                let (l1, used) = read_frame_length(body).ok_or_else(|| bad("R4: truncated length"))?;
                if used + l1 > body.len() {
                    return Err(bad("R4: first frame overruns packet"));
                }
                push(&mut parsed, 1 + used, l1)?;
                push(&mut parsed, 1 + used + l1, body.len() - used - l1)?;
            }
            _ => {
                if body.is_empty() {
                    return Err(bad("R5: code-3 needs a frame-count byte"));
                }
                let fc = body[0];
                let vbr = fc & 0x80 != 0;
                let has_pad = fc & 0x40 != 0;
                let m = (fc & 0x3F) as usize;
                if m == 0 || m > OPUS_MAX_FRAMES_PER_PACKET {
                    return Err(bad("R5: frame count must be 1..=48"));
                }
                if m as u64 * toc.frame_duration_us() as u64 > OPUS_MAX_PACKET_DURATION_US as u64 {
                    return Err(bad("R5: packet longer than 120 ms"));
                }
                let mut c = 1usize;
                let mut padding = 0usize;
                if has_pad {
                    loop {
                        let b = *body.get(c).ok_or_else(|| bad("truncated padding length"))? as usize;
                        c += 1;
                        if b == 255 {
                            padding += 254;
                        } else {
                            padding += b;
                            break;
                        }
                    }
                }
                if c + padding > body.len() {
                    return Err(bad("padding overruns packet"));
                }
                parsed.padding_bytes = padding;
                let end = body.len() - padding;
                if vbr {
                    let mut lens = [0usize; OPUS_MAX_FRAMES_PER_PACKET];
                    let mut sum = 0usize;
                    for l in lens.iter_mut().take(m - 1) {
                        let (len, used) = read_frame_length(&body[c..end.max(c)]).ok_or_else(|| bad("R7: truncated length"))?;
                        c += used;
                        *l = len;
                        sum += len;
                    }
                    if c + sum > end {
                        return Err(bad("R7: frames overrun packet"));
                    }
                    lens[m - 1] = end - c - sum;
                    let mut off = c;
                    for l in lens.iter().take(m) {
                        push(&mut parsed, 1 + off, *l)?;
                        off += *l;
                    }
                } else {
                    let data = end - c;
                    if data % m != 0 {
                        return Err(bad("R6: CBR payload not divisible by frame count"));
                    }
                    let n = data / m;
                    for i in 0..m {
                        push(&mut parsed, 1 + c + i * n, n)?;
                    }
                }
            }
        }
        Ok(parsed)
    }

    /// Stateless NT98 packetizer for a validated [`OpusProConfig`].
    #[derive(Debug, Clone)]
    pub struct OpusPacketizer {
        toc: OpusToc,
        duration: OpusFrameDuration,
        cbr_frame_bytes: usize,
        samples_per_channel: usize,
        dtx: bool,
    }

    impl OpusPacketizer {
        pub fn new(config: &OpusProConfig) -> Nt98Result<Self> {
            let samples_per_channel = validate_opus_pro_config(config)?;
            let duration = OpusFrameDuration::from_ms(config.frame_duration_ms)?;
            Ok(Self {
                toc: OpusToc::fullband_celt(duration, config.stereo_fullband, 0)?,
                duration,
                cbr_frame_bytes: cbr_frame_bytes(config.bitrate_bps, duration),
                samples_per_channel,
                dtx: config.dtx_enabled,
            })
        }

        #[inline]
        pub fn toc(&self) -> OpusToc {
            self.toc
        }

        /// CBR payload bytes per frame (`319` @ `510 kbps`/`5 ms`, `638` @ `10 ms`, `1275` @ `20 ms`).
        #[inline]
        pub fn cbr_frame_bytes(&self) -> usize {
            self.cbr_frame_bytes
        }

        #[inline]
        pub fn packet_len(&self) -> usize {
            1 + self.cbr_frame_bytes
        }

        #[inline]
        pub fn frame_duration(&self) -> OpusFrameDuration {
            self.duration
        }

        #[inline]
        pub fn interleaved_samples_per_frame(&self) -> usize {
            self.samples_per_channel * self.toc.channels()
        }

        /// Wraps one encoded frame into a code-0 packet (zero heap allocation).
        pub fn packetize_into(&self, encoded_frame: &[u8], out: &mut [u8]) -> Nt98Result<usize> {
            write_packet_code0(self.toc, encoded_frame, out)
        }

        /// DTX comfort-noise gap: a TOC-only (zero-length frame) packet when `dtx_enabled`.
        pub fn packetize_dtx_into(&self, out: &mut [u8]) -> Nt98Result<usize> {
            if !self.dtx {
                return Err(Nt98Error::MediaPipeline("DTX disabled in OpusProConfig".into()));
            }
            write_packet_code0(self.toc, &[], out)
        }

        /// Bundles `frames` (`<= 120 ms` total) into one code-3 packet to cut per-packet overhead.
        pub fn packetize_bundle_into(&self, frames: &[&[u8]], out: &mut [u8]) -> Nt98Result<usize> {
            write_packet_code3(self.toc, frames, 0, out)
        }
    }

    /// An encoder producing complete RFC 6716 packets from interleaved `f32` PCM.
    pub trait OpusFrameBackend: Send {
        fn name(&self) -> &'static str;
        /// Encodes exactly one frame (`samples_per_channel * channels` interleaved samples)
        /// into `out`, returning the complete packet length (TOC included).
        fn encode_packet(&mut self, pcm_interleaved: &[f32], out: &mut [u8]) -> Nt98Result<usize>;
    }

    /// Framing-exact CBR stand-in used when no real Opus encoder is linked.
    ///
    /// It emits **valid RFC 6716 packets of exactly the configured CBR size** (so SFrame, SFU,
    /// pacing and bitrate tests run on realistic bytes), but the payload is companded 8-bit
    /// PCM, **not decodable Opus audio**. Production uses `native-libopus` or a platform encoder.
    pub struct SizedPcmPlaceholderBackend {
        packetizer: OpusPacketizer,
        scratch: [u8; OPUS_MAX_FRAME_BYTES],
    }

    impl SizedPcmPlaceholderBackend {
        pub fn new(config: &OpusProConfig) -> Nt98Result<Self> {
            Ok(Self { packetizer: OpusPacketizer::new(config)?, scratch: [0; OPUS_MAX_FRAME_BYTES] })
        }
    }

    impl OpusFrameBackend for SizedPcmPlaceholderBackend {
        fn name(&self) -> &'static str {
            "pure-rust-sized-pcm-placeholder"
        }

        fn encode_packet(&mut self, pcm: &[f32], out: &mut [u8]) -> Nt98Result<usize> {
            let want = self.packetizer.interleaved_samples_per_frame();
            if pcm.len() != want {
                return Err(Nt98Error::MediaPipeline(format!("expected {want} PCM samples, got {}", pcm.len())));
            }
            let n = self.packetizer.cbr_frame_bytes();
            for (i, b) in self.scratch[..n].iter_mut().enumerate() {
                // Cycle through the frame, 8-bit companding (sqrt-law) of each sample.
                let s = pcm[i % pcm.len()].clamp(-1.0, 1.0);
                let mag = (s.abs().sqrt() * 127.0) as u8;
                *b = if s < 0.0 { 0x80 | mag } else { mag };
            }
            let frame = self.scratch;
            self.packetizer.packetize_into(&frame[..n], out)
        }
    }

    /// Optional libopus (`audiopus`) backend; requires a C toolchain (`cmake`) at build time.
    #[cfg(feature = "native-libopus")]
    pub struct NativeLibopusBackend {
        encoder: audiopus::coder::Encoder,
        expected_samples: usize,
    }

    #[cfg(feature = "native-libopus")]
    impl NativeLibopusBackend {
        pub fn new(config: &OpusProConfig) -> Nt98Result<Self> {
            let packetizer = OpusPacketizer::new(config)?;
            let channels = if config.stereo_fullband {
                audiopus::Channels::Stereo
            } else {
                audiopus::Channels::Mono
            };
            let mut encoder = audiopus::coder::Encoder::new(
                audiopus::SampleRate::Hz48000,
                channels,
                audiopus::Application::LowDelay,
            )
            .map_err(|e| Nt98Error::MediaPipeline(format!("libopus encoder init: {e}")))?;
            encoder
                .set_bitrate(audiopus::Bitrate::BitsPerSecond(config.bitrate_bps as i32))
                .map_err(|e| Nt98Error::MediaPipeline(format!("libopus set_bitrate: {e}")))?;
            Ok(Self { encoder, expected_samples: packetizer.interleaved_samples_per_frame() })
        }
    }

    #[cfg(feature = "native-libopus")]
    impl OpusFrameBackend for NativeLibopusBackend {
        fn name(&self) -> &'static str {
            "libopus-audiopus"
        }

        fn encode_packet(&mut self, pcm: &[f32], out: &mut [u8]) -> Nt98Result<usize> {
            if pcm.len() != self.expected_samples {
                return Err(Nt98Error::MediaPipeline(format!(
                    "expected {} PCM samples, got {}",
                    self.expected_samples,
                    pcm.len()
                )));
            }
            self.encoder
                .encode_float(pcm, out)
                .map_err(|e| Nt98Error::MediaPipeline(format!("libopus encode: {e}")))
        }
    }
}

pub use opus_framing::{
    cbr_frame_bytes, parse_opus_packet, OpusBandwidth, OpusFrameBackend, OpusFrameDuration, OpusMode,
    OpusPacketizer, OpusToc, ParsedOpusPacket, SizedPcmPlaceholderBackend, OPUS_MAX_FRAME_BYTES,
};
#[cfg(feature = "native-libopus")]
pub use opus_framing::NativeLibopusBackend;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_opus_pro_510k_5ms_and_10ms_validation() {
        let valid_510k = OpusProConfig {
            bitrate_bps: 510_000,
            frame_duration_ms: 5,
            stereo_fullband: true,
            fec_enabled: true,
            dtx_enabled: false,
            rnnoise_enabled: true,
            aec3_enabled: true,
            agc_enabled: true,
        };
        assert_eq!(validate_opus_pro_config(&valid_510k).unwrap(), 240);

        let invalid_over_cap = OpusProConfig {
            bitrate_bps: 600_000,
            ..valid_510k.clone()
        };
        assert!(validate_opus_pro_config(&invalid_over_cap).is_err());

        let invalid_frame_ms = OpusProConfig {
            frame_duration_ms: 7,
            ..valid_510k
        };
        assert!(validate_opus_pro_config(&invalid_frame_ms).is_err());
    }

    #[test]
    fn test_spsc_rnnoise_aec3_agc_brickwall_zero_alloc_loop() {
        let cfg = OpusProConfig {
            bitrate_bps: 510_000,
            frame_duration_ms: 10,
            stereo_fullband: true,
            fec_enabled: true,
            dtx_enabled: false,
            rnnoise_enabled: true,
            aec3_enabled: true,
            agc_enabled: true,
        };

        let mut dsp = AudioDspPipeline::new(cfg).expect("DSP pipeline should initialize");
        assert_eq!(dsp.interleaved_frame_len(), 960); // 480 samples * 2 stereo channels

        // Synthesize loud clipping stereo gaming callout (`2.5` peak > `1.0`) + echo ref
        let mut input_stereo = vec![0.0f32; 960];
        let mut ref_mono = vec![0.0f32; 480];
        for i in 0..480 {
            let phase = (i as f32) * 0.08;
            input_stereo[2 * i] = 2.5 * phase.sin();
            input_stereo[2 * i + 1] = -2.2 * phase.cos();
            ref_mono[i] = 0.25 * phase.sin();
        }

        assert_eq!(dsp.push_capture_interleaved(&input_stereo), 960);
        assert_eq!(dsp.push_render_reference_mono(&ref_mono), 480);

        let mut out = vec![0.0f32; 960];
        let produced = dsp.process_frame_zero_alloc(&mut out).unwrap();
        assert!(produced);

        // Brickwall limiter guarantees zero clipping (`|s| <= 1.0`) and zero NaNs!
        for &s in &out {
            assert!(s.is_finite());
            assert!(s.abs() <= 1.0);
        }
        assert_eq!(dsp.telemetry().processed_frames, 1);
    }

    // ------------------------------------------------------------------ helpers
    use super::opus_framing::*;
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    struct CountingAlloc;
    thread_local! {
        static COUNT_ALLOCS: Cell<bool> = const { Cell::new(false) };
        static ALLOCS: Cell<u64> = const { Cell::new(0) };
    }
    unsafe impl GlobalAlloc for CountingAlloc {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            if COUNT_ALLOCS.with(|c| c.get()) {
                ALLOCS.with(|a| a.set(a.get() + 1));
            }
            System.alloc(l)
        }
        unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
            System.dealloc(p, l)
        }
        unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
            if COUNT_ALLOCS.with(|c| c.get()) {
                ALLOCS.with(|a| a.set(a.get() + 1));
            }
            System.realloc(p, l, n)
        }
    }
    #[global_allocator]
    static TEST_ALLOC: CountingAlloc = CountingAlloc;

    fn count_allocs<R>(f: impl FnOnce() -> R) -> (R, u64) {
        ALLOCS.with(|a| a.set(0));
        COUNT_ALLOCS.with(|c| c.set(true));
        let r = f();
        COUNT_ALLOCS.with(|c| c.set(false));
        (r, ALLOCS.with(|a| a.get()))
    }

    struct Lcg(u64);
    impl Lcg {
        fn next_f32(&mut self) -> f32 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.0 >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0
        }
        fn next_u32(&mut self) -> u32 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.0 >> 32) as u32
        }
    }

    fn cfg(ms: u8, stereo: bool, rn: bool, aec: bool, agc: bool) -> OpusProConfig {
        OpusProConfig {
            // >256 kbps requires stereo fullband (validate_opus_pro_config); mono caps at 256 kbps.
            bitrate_bps: if stereo { 510_000 } else { 256_000 },
            frame_duration_ms: ms,
            stereo_fullband: stereo,
            fec_enabled: true,
            dtx_enabled: true,
            rnnoise_enabled: rn,
            aec3_enabled: aec,
            agc_enabled: agc,
        }
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len().max(1) as f32).sqrt()
    }

    // ------------------------------------------------------- RFC 6716 TOC / packetizer
    #[test]
    fn opus_toc_known_values_and_full_byte_roundtrip() {
        for (ms, byte) in [(5u8, 0xECu8), (10, 0xF4), (20, 0xFC)] {
            let toc = OpusToc::fullband_celt(OpusFrameDuration::from_ms(ms).unwrap(), true, 0).unwrap();
            assert_eq!(toc.to_byte(), byte, "stereo fullband CELT {ms} ms, code 0");
            assert_eq!(toc.mode(), OpusMode::Celt);
            assert_eq!(toc.bandwidth(), OpusBandwidth::Fullband);
            assert_eq!(toc.frame_duration_us(), ms as u32 * 1000);
        }
        for b in 0..=255u8 {
            let t = OpusToc::from_byte(b);
            assert_eq!(t.to_byte(), b);
        }
        assert_eq!(OpusToc::from_byte(0).mode(), OpusMode::Silk);
        assert_eq!(OpusToc::from_byte(0).frame_duration_us(), 10_000);
        assert_eq!(OpusToc::from_byte(11 << 3).frame_duration_us(), 60_000);
        assert_eq!(OpusToc::from_byte(13 << 3).mode(), OpusMode::Hybrid);
        assert_eq!(OpusToc::from_byte(14 << 3).bandwidth(), OpusBandwidth::Fullband);
        assert!(OpusToc::new(32, false, 0).is_err() && OpusToc::new(0, false, 4).is_err());
    }

    #[test]
    fn opus_510kbps_cbr_frame_sizes_5_10_20ms() {
        assert_eq!(cbr_frame_bytes(510_000, OpusFrameDuration::Ms5), 319);
        assert_eq!(cbr_frame_bytes(510_000, OpusFrameDuration::Ms10), 638);
        assert_eq!(cbr_frame_bytes(510_000, OpusFrameDuration::Ms20), 1275);
        assert_eq!(cbr_frame_bytes(510_000, OpusFrameDuration::Ms20), OPUS_MAX_FRAME_BYTES);
        for ms in [5u8, 10, 20] {
            let p = OpusPacketizer::new(&cfg(ms, true, true, true, true)).unwrap();
            assert_eq!(p.interleaved_samples_per_frame(), 2 * 48 * ms as usize);
            assert_eq!(p.packet_len(), 1 + p.cbr_frame_bytes());
        }
        assert!(OpusPacketizer::new(&cfg(7, true, true, true, true)).is_err());
    }

    #[test]
    fn opus_code0_1_2_3_roundtrip_with_vbr_long_lengths_and_padding() {
        let toc = OpusToc::fullband_celt(OpusFrameDuration::Ms5, true, 0).unwrap();
        let mut buf = vec![0u8; 8192];
        let f = |n: usize, v: u8| vec![v; n];

        // code 0
        let a = f(319, 1);
        let n = write_packet_code0(toc, &a, &mut buf).unwrap();
        let p = parse_opus_packet(&buf[..n]).unwrap();
        assert_eq!((p.toc.code, p.frame_count()), (0, 1));
        assert_eq!(p.frame(&buf[..n], 0).unwrap(), &a[..]);
        assert!(write_packet_code0(toc, &vec![0; 1276], &mut buf).is_err());

        // code 1 (equal) and code 2 (different, incl. 2-byte length coding)
        let (b1, b2) = (f(300, 2), f(300, 3));
        let n = write_packet_two_frames(toc, &b1, &b2, &mut buf).unwrap();
        let p = parse_opus_packet(&buf[..n]).unwrap();
        assert_eq!((p.toc.code, p.frame_count()), (1, 2));
        assert_eq!(p.frame(&buf[..n], 1).unwrap(), &b2[..]);
        for l1 in [0usize, 1, 251, 252, 253, 254, 255, 256, 1000, 1275] {
            let (c1, c2) = (f(l1, 7), f(77, 9));
            let n = write_packet_two_frames(toc, &c1, &c2, &mut buf).unwrap();
            let p = parse_opus_packet(&buf[..n]).unwrap();
            assert_eq!(p.toc.code, if l1 == 77 { 1 } else { 2 });
            assert_eq!(p.frame(&buf[..n], 0).unwrap(), &c1[..], "len {l1}");
            assert_eq!(p.frame(&buf[..n], 1).unwrap(), &c2[..]);
        }

        // code 3 CBR with padding of every length-byte regime, and VBR
        for padding in [0usize, 1, 253, 254, 255, 256, 508, 509, 1000] {
            let frames_data: Vec<Vec<u8>> = (0..6).map(|i| f(100, i as u8)).collect();
            let frames: Vec<&[u8]> = frames_data.iter().map(|v| &v[..]).collect();
            let n = write_packet_code3(toc, &frames, padding, &mut buf).unwrap();
            let p = parse_opus_packet(&buf[..n]).unwrap();
            assert_eq!((p.frame_count(), p.padding_bytes), (6, padding), "pad {padding}");
            for (i, fd) in frames_data.iter().enumerate() {
                assert_eq!(p.frame(&buf[..n], i).unwrap(), &fd[..]);
            }
            assert_eq!(p.duration_us(), 30_000);
        }
        let vbr_data = [f(10, 1), f(300, 2), f(252, 3), f(1275, 4)];
        let vbr: Vec<&[u8]> = vbr_data.iter().map(|v| &v[..]).collect();
        let n = write_packet_code3(toc, &vbr, 3, &mut buf).unwrap();
        let p = parse_opus_packet(&buf[..n]).unwrap();
        assert_eq!(p.frame_count(), 4);
        for (i, fd) in vbr_data.iter().enumerate() {
            assert_eq!(p.frame(&buf[..n], i).unwrap(), &fd[..]);
        }
        // 49 frames or >120ms rejected
        let many = vec![&[0u8][..]; 49];
        assert!(write_packet_code3(toc, &many, 0, &mut buf).is_err());
        let toc20 = OpusToc::fullband_celt(OpusFrameDuration::Ms20, true, 0).unwrap();
        let seven = vec![&[0u8; 4][..]; 7];
        assert!(write_packet_code3(toc20, &seven, 0, &mut buf).is_err(), "7 x 20ms = 140 ms > 120 ms");
    }

    #[test]
    fn opus_parser_enforces_rfc6716_rules_and_never_panics_on_fuzz() {
        assert!(parse_opus_packet(&[]).is_err()); // R1
        assert!(parse_opus_packet(&[0xF5, 1, 2, 3]).is_err()); // R3: code 1, odd payload
        assert!(parse_opus_packet(&[0xF6, 200, 1, 2]).is_err()); // R4: first frame overruns
        assert!(parse_opus_packet(&[0xF7]).is_err()); // R5: no frame-count byte
        assert!(parse_opus_packet(&[0xF7, 0x00]).is_err()); // R5: zero frames
        assert!(parse_opus_packet(&[0xF7, 0x03, 1, 2]).is_err()); // R6: CBR not divisible
        let mut too_long = vec![0xF0u8]; // code 0 with 1276-byte frame
        too_long.extend(vec![0u8; 1276]);
        assert!(parse_opus_packet(&too_long).is_err());
        assert!(parse_opus_packet(&[0xF4]).is_ok(), "TOC-only = DTX / zero-length frame");

        let mut rng = Lcg(0x6716);
        for _ in 0..20_000 {
            let len = (rng.next_u32() % 64) as usize;
            let pkt: Vec<u8> = (0..len).map(|_| rng.next_u32() as u8).collect();
            let _ = parse_opus_packet(&pkt); // must not panic
        }
    }

    #[test]
    fn opus_placeholder_backend_emits_exact_510kbps_cbr_packets_zero_alloc_path() {
        for ms in [5u8, 10, 20] {
            let c = cfg(ms, true, true, true, true);
            let mut be = SizedPcmPlaceholderBackend::new(&c).unwrap();
            let pk = OpusPacketizer::new(&c).unwrap();
            let pcm = vec![0.25f32; pk.interleaved_samples_per_frame()];
            let mut out = [0u8; 1500];
            let (len, allocs) = count_allocs(|| be.encode_packet(&pcm, &mut out).unwrap());
            assert_eq!(allocs, 0, "encode_packet must not allocate");
            assert_eq!(len, pk.packet_len());
            let parsed = parse_opus_packet(&out[..len]).unwrap();
            assert_eq!((parsed.frame_count(), parsed.toc.stereo), (1, true));
            // Sustained payload rate for one simulated second == 510 kbps (+- rounding up).
            let packets_per_sec = 1000 / ms as usize;
            let bps = packets_per_sec * pk.cbr_frame_bytes() * 8;
            assert!((510_000..=510_000 + 8 * packets_per_sec).contains(&bps), "{ms} ms -> {bps} bps");
            assert!(be.encode_packet(&pcm[1..], &mut out).is_err());
        }
        let p = OpusPacketizer::new(&cfg(5, true, true, true, true)).unwrap();
        let mut out = [0u8; 8];
        assert_eq!(p.packetize_dtx_into(&mut out).unwrap(), 1);
        assert_eq!(out[0], 0xEC);
        let mut no_dtx = cfg(5, true, true, true, true);
        no_dtx.dtx_enabled = false;
        assert!(OpusPacketizer::new(&no_dtx).unwrap().packetize_dtx_into(&mut out).is_err());
    }

    // ------------------------------------------------------------- DSP stage behaviour
    #[test]
    fn soft_knee_limiter_is_bounded_monotonic_and_transparent_below_ceiling() {
        let ceil = 0.9015711;
        assert_eq!(soft_knee_limit(0.5, ceil), 0.5);
        assert_eq!(soft_knee_limit(-0.9, ceil), -0.9);
        let mut prev = 0.0f32;
        for i in 0..=2000 {
            let x = i as f32 * 0.01; // 0..20
            let y = soft_knee_limit(x, ceil);
            assert!(y <= 1.0 && y >= prev - 1e-6, "monotonic & bounded at x={x}");
            assert_eq!(soft_knee_limit(-x, ceil), -y);
            prev = y;
        }
        assert!(soft_knee_limit(f32::MAX, ceil) <= 1.0);
    }

    #[test]
    fn agc_boosts_quiet_voice_and_attenuates_shouts() {
        let mut dsp = AudioDspPipeline::new(cfg(10, false, false, false, true)).unwrap();
        let mut out = vec![0.0f32; 480];
        let run = |dsp: &mut AudioDspPipeline, amp: f32, frames: usize, out: &mut [f32]| {
            let mut last = 0.0;
            for f in 0..frames {
                let pcm: Vec<f32> = (0..480).map(|i| amp * ((f * 480 + i) as f32 * 0.07).sin()).collect();
                dsp.push_capture_interleaved(&pcm);
                assert!(dsp.process_frame_zero_alloc(out).unwrap());
                last = rms(out) / rms(&pcm);
            }
            last
        };
        let quiet_gain = run(&mut dsp, 0.02, 120, &mut out);
        assert!(quiet_gain > 2.5, "quiet speech boosted, got x{quiet_gain}");
        let loud_gain = run(&mut dsp, 0.95, 120, &mut out);
        assert!(loud_gain < 0.5, "shouting attenuated, got x{loud_gain}");
        assert!(out.iter().all(|s| s.abs() <= 1.0));
    }

    #[test]
    fn aec3_nlms_cancels_delayed_speaker_echo_by_20db() {
        let mut dsp = AudioDspPipeline::new(cfg(10, false, false, true, false)).unwrap();
        let mut rng = Lcg(98);
        // NLMS taps span far-end delays [1151, 1182] samples behind the 24 ms (1152-sample) anchor.
        let delay = 1_165usize;
        let total_frames = 200usize;
        let far: Vec<f32> = (0..(total_frames * 480)).map(|_| 0.3 * rng.next_f32()).collect();
        let mut out = vec![0.0f32; 480];
        let (mut early, mut late, mut raw_late) = (0.0f32, 0.0f32, 0.0f32);
        for f in 0..total_frames {
            let range = f * 480..(f + 1) * 480;
            let mic: Vec<f32> = range.clone().map(|n| if n >= delay { 0.5 * far[n - delay] } else { 0.0 }).collect();
            dsp.push_render_reference_mono(&far[range]);
            dsp.push_capture_interleaved(&mic);
            dsp.process_frame_zero_alloc(&mut out).unwrap();
            if f == 5 {
                early = rms(&out);
            }
            if f == total_frames - 1 {
                late = rms(&out);
                raw_late = rms(&mic);
            }
        }
        let erle_db = 20.0 * (raw_late / late.max(1e-9)).log10();
        assert!(erle_db >= 20.0, "ERLE {erle_db:.1} dB (early rms {early}, late rms {late})");
    }

    // ------------------------------------------------- lock-free SPSC / xruns / zero-alloc
    #[test]
    fn xrun_counter_tracks_underruns_and_overruns() {
        let mut dsp = AudioDspPipeline::new(cfg(10, true, false, false, false)).unwrap();
        let mut out = vec![1.0f32; 960];
        assert_eq!(dsp.xruns(), 0);
        assert!(!dsp.process_frame_zero_alloc(&mut out).unwrap(), "empty ring -> underrun");
        assert!(out.iter().all(|&s| s == 0.0), "underrun emits silence");
        assert!(!dsp.process_frame_zero_alloc(&mut out).unwrap());
        assert_eq!(dsp.telemetry().spsc_underruns, 2);
        assert_eq!(dsp.xruns(), 2);

        let big = vec![0.1f32; SPSC_RING_CAPACITY_SAMPLES + 100];
        assert_eq!(dsp.push_capture_interleaved(&big), SPSC_RING_CAPACITY_SAMPLES);
        let t = dsp.telemetry();
        assert_eq!((t.spsc_overruns, t.xruns), (1, 3));
    }

    #[test]
    fn steady_state_audio_callback_performs_zero_heap_allocations() {
        for (ms, stereo) in [(5u8, true), (10, true), (20, true), (10, false)] {
            let mut dsp = AudioDspPipeline::new(cfg(ms, stereo, true, true, true)).unwrap();
            let n = dsp.interleaved_frame_len();
            let pcm: Vec<f32> = (0..n).map(|i| 0.3 * (i as f32 * 0.05).sin()).collect();
            let refm: Vec<f32> = (0..n / if stereo { 2 } else { 1 }).map(|i| 0.1 * (i as f32 * 0.03).sin()).collect();
            let mut out = vec![0.0f32; n];
            // warm-up (first RNNoise/FFT planning may allocate lazily)
            for _ in 0..4 {
                dsp.push_capture_interleaved(&pcm);
                dsp.push_render_reference_mono(&refm);
                dsp.process_frame_zero_alloc(&mut out).unwrap();
            }
            let ((), allocs) = count_allocs(|| {
                for _ in 0..50 {
                    dsp.push_capture_interleaved(&pcm);
                    dsp.push_render_reference_mono(&refm);
                    dsp.process_frame_zero_alloc(&mut out).unwrap();
                    let _ = dsp.telemetry();
                }
            });
            assert_eq!(allocs, 0, "{ms} ms stereo={stereo}: heap allocations on audio path");
        }
    }

    #[test]
    fn split_producers_cross_thread_spsc_preserves_every_sample_in_order() {
        let (mut dsp, mut cap, _refp) = AudioDspPipeline::new_split(cfg(5, true, false, false, false)).unwrap();
        assert_eq!(dsp.push_capture_interleaved(&[0.0; 4]), 0, "producer moved to the callback thread");
        const FRAMES: usize = 4_000; // 20 s of 5 ms stereo
        let producer = std::thread::spawn(move || {
            let mut next = 0usize; // sample index; value encodes the index in [-0.9, 0.9]
            let total = FRAMES * 480;
            let mut chunk = [0.0f32; 480];
            while next < total {
                let n = (total - next).min(480);
                for (k, c) in chunk[..n].iter_mut().enumerate() {
                    *c = (((next + k) % 1801) as f32 - 900.0) / 1000.0;
                }
                let pushed = cap.push_interleaved(&chunk[..n]);
                next += pushed;
                // retry the remainder on the next loop iteration (back-pressure, no loss)
                if pushed < n {
                    std::thread::yield_now();
                }
            }
        });
        let mut out = vec![0.0f32; 480];
        let mut consumed = 0usize;
        while consumed < FRAMES * 480 {
            if dsp.process_frame_zero_alloc(&mut out).unwrap() {
                for (k, &v) in out.iter().enumerate() {
                    let want = (((consumed + k) % 1801) as f32 - 900.0) / 1000.0;
                    assert_eq!(v, want, "sample {} corrupted", consumed + k);
                }
                consumed += 480;
            } else {
                std::thread::yield_now();
            }
        }
        producer.join().unwrap();
        assert_eq!(dsp.telemetry().processed_frames as usize, FRAMES);
    }

    #[test]
    fn multichannel_soak_all_frame_sizes_stay_finite_clipfree_and_xrun_free() {
        for (ms, stereo) in [(5u8, true), (10, true), (20, true), (5, false), (10, false), (20, false)] {
            let mut dsp = AudioDspPipeline::new(cfg(ms, stereo, true, true, true)).unwrap();
            let mut be = SizedPcmPlaceholderBackend::new(dsp.opus_config()).unwrap();
            let n = dsp.interleaved_frame_len();
            let ch = if stereo { 2 } else { 1 };
            let spc = n / ch;
            let mut rng = Lcg(ms as u64 * 31 + ch as u64);
            let mut out = vec![0.0f32; n];
            let mut pkt = [0u8; 1500];
            let mut phase = 0.0f32;
            let frames = if ms == 5 { 1_200 } else { 600 };
            let mut pkt_bytes = 0usize;
            for f in 0..frames {
                // speech-like bursts + keyboard clicks + loud shout every ~2 s (|x| up to 3.0)
                let loud = f % 400 > 380;
                let amp = if loud { 3.0 } else { 0.3 };
                let mut mic = vec![0.0f32; n];
                let mut refm = vec![0.0f32; spc];
                for i in 0..spc {
                    phase += 0.031;
                    let s = amp * phase.sin() + 0.02 * rng.next_f32();
                    for c in 0..ch {
                        mic[i * ch + c] = s * if c == 0 { 1.0 } else { 0.8 };
                    }
                    refm[i] = 0.2 * (phase * 0.7).sin();
                }
                assert_eq!(dsp.push_capture_interleaved(&mic), n);
                assert_eq!(dsp.push_render_reference_mono(&refm), spc);
                assert!(dsp.process_frame_zero_alloc(&mut out).unwrap());
                assert!(out.iter().all(|s| s.is_finite() && s.abs() <= 1.0), "{ms} ms ch={ch} frame {f}");
                let len = be.encode_packet(&out, &mut pkt).unwrap();
                parse_opus_packet(&pkt[..len]).unwrap();
                pkt_bytes += len;
            }
            let t = dsp.telemetry();
            assert_eq!(t.processed_frames as usize, frames);
            assert_eq!((t.xruns, t.spsc_underruns, t.spsc_overruns), (0, 0, 0), "{ms} ms ch={ch}");
            let secs = frames as f64 * ms as f64 / 1000.0;
            let kbps = pkt_bytes as f64 * 8.0 / secs / 1000.0;
            let target = dsp.opus_config().bitrate_bps as f64 / 1000.0;
            assert!((target - 2.0..=target + 12.0).contains(&kbps), "{ms} ms ch={ch} stream rate {kbps:.1} kbps vs {target}");
        }
    }
}
