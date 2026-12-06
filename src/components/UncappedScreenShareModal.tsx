import { type Component, For, Show, createSignal } from 'solid-js';
import {
  activeChannel,
  applyUncappedScreenShare,
  liveScreenStats,
  mediaTelemetry,
  platformMediaCaps,
  screenShareConfig,
  screenShareModalOpen,
  setScreenShareModalOpen,
  startLiveUncappedScreenShare,
  stopUncappedScreenShare,
} from '../state/consoleStore';
import type { SystemAudioLoopbackMode, VideoCodecHw } from '../types/nt98';

const RESOLUTION_PRESETS = [
  { label: '1080p FHD (1920×1080)', w: 1920, h: 1080 },
  { label: '1440p QHD (2560×1440)', w: 2560, h: 1440 },
  { label: 'UWQHD 21:9 (3440×1440)', w: 3440, h: 1440 },
  { label: '4K UHD (3840×2160)', w: 3840, h: 2160 },
  { label: '5K2K Ultrawide (5120×2160)', w: 5120, h: 2160 },
] as const;

const FPS_PRESETS = [30, 60, 120, 144, 240] as const;
const OPUS_BITRATE_PRESETS = [64000, 128000, 256000, 384000, 510000] as const;

export const UncappedScreenShareModal: Component = () => {
  const [loopbackChoice, setLoopbackChoice] = createSignal<
    'wasapi' | 'pipewire' | 'sck' | 'android' | 'none'
  >('wasapi');
  const [targetPid, setTargetPid] = createSignal<number>(14920);
  const [bundleId, setBundleId] = createSignal<string>('com.idsoftware.quake');

  const updateField = <K extends keyof ReturnType<typeof screenShareConfig>>(
    key: K,
    val: ReturnType<typeof screenShareConfig>[K],
  ) => {
    const next = { ...screenShareConfig(), [key]: val };
    void applyUncappedScreenShare(next);
  };

  const buildLoopbackMode = (
    choice: 'wasapi' | 'pipewire' | 'sck' | 'android' | 'none',
  ): SystemAudioLoopbackMode => {
    switch (choice) {
      case 'wasapi':
        return { WindowsWasapiProcessLoopback: { target_pid: targetPid() } };
      case 'pipewire':
        return { LinuxPipeWireNode: { node_id: 68 } };
      case 'sck':
        return { MacOsScreenCaptureKitApp: { bundle_id: bundleId() } };
      case 'android':
        return 'AndroidAudioPlaybackCapture';
      default:
        return 'Disabled';
    }
  };

  const handleLoopbackChange = (
    choice: 'wasapi' | 'pipewire' | 'sck' | 'android' | 'none',
  ) => {
    setLoopbackChoice(choice);
    updateField('audio_loopback', buildLoopbackMode(choice));
  };

  return (
    <Show when={screenShareModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) setScreenShareModalOpen(false);
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          role="dialog"
          aria-modal="true"
          aria-label="Uncapped Hardware Screen Share and 510kbps Opus Configuration"
        >
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">AV</span>
              <span class="nt98-titlebar-title">
                UNCAPPED SCREEN SHARE &amp; PRO AUDIO // SFrame RFC 9605 E2EE [Blind SFU Proof]
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={() => setScreenShareModalOpen(false)}
            >
              ×
            </button>
          </div>

          <div class="nt98-modal-body">
            {/* Detected Platform Hardware Pipeline */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                1. Detected Zero-Copy Hardware Pipeline (No Artificial Paywall Caps)
              </div>
              <div style={{ 'font-size': '11px', color: 'var(--nt98-text-silver)' }}>
                <div>
                  OS Pipeline:{' '}
                  <strong style={{ color: 'var(--nt98-accent-green)' }}>
                    {platformMediaCaps().os_name}
                  </strong>{' '}
                  | Capture: <code>{platformMediaCaps().zero_copy_capture_api}</code>
                </div>
                <div style={{ 'margin-top': '3px' }}>
                  HW Encoders: {platformMediaCaps().hw_encoders.join(' · ')} | SFrame Key:{' '}
                  <code>MLS-Exporter(&quot;nt98-sframe-v1&quot;) E#{activeChannel().mlsEpoch}</code>
                </div>
              </div>
            </div>

            {/* Resolution & Frame Rate */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                2. Native Resolution &amp; Uncapped Frame Rate (30 / 60 / 120 / 144 / 240+ FPS)
              </div>

              <div class="nt98-chip-row" style={{ 'margin-bottom': '8px' }}>
                <For each={RESOLUTION_PRESETS}>
                  {(preset) => {
                    const active = () =>
                      screenShareConfig().width === preset.w &&
                      screenShareConfig().height === preset.h;
                    return (
                      <button
                        type="button"
                        class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                        onClick={() => {
                          void applyUncappedScreenShare({
                            ...screenShareConfig(),
                            width: preset.w,
                            height: preset.h,
                          });
                        }}
                      >
                        {preset.label}
                      </button>
                    );
                  }}
                </For>

                <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px' }}>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-text-muted)' }}>
                    Custom:
                  </span>
                  <input
                    type="number"
                    class="nt98-num-input"
                    style={{ width: '70px' }}
                    value={screenShareConfig().width}
                    min={640}
                    max={7680}
                    onChange={(e) =>
                      updateField('width', Math.max(640, Number(e.currentTarget.value) || 1920))
                    }
                  />
                  <span>×</span>
                  <input
                    type="number"
                    class="nt98-num-input"
                    style={{ width: '70px' }}
                    value={screenShareConfig().height}
                    min={360}
                    max={4320}
                    onChange={(e) =>
                      updateField('height', Math.max(360, Number(e.currentTarget.value) || 1080))
                    }
                  />
                </div>
              </div>

              <div class="nt98-chip-row">
                <For each={FPS_PRESETS}>
                  {(fps) => (
                    <button
                      type="button"
                      class={`win98-btn ${
                        screenShareConfig().fps === fps && !screenShareConfig().uncapped_vrr
                          ? 'win98-btn-green is-active'
                          : ''
                      }`}
                      onClick={() =>
                        void applyUncappedScreenShare({
                          ...screenShareConfig(),
                          fps,
                          uncapped_vrr: false,
                        })
                      }
                    >
                      {fps} FPS
                    </button>
                  )}
                </For>

                <button
                  type="button"
                  class={`win98-btn win98-btn-amber ${
                    screenShareConfig().uncapped_vrr ? 'is-active' : ''
                  }`}
                  onClick={() =>
                    void applyUncappedScreenShare({
                      ...screenShareConfig(),
                      fps: 240,
                      uncapped_vrr: !screenShareConfig().uncapped_vrr,
                    })
                  }
                >
                  [UNCAPPED VRR 240–360+ FPS]
                </button>
              </div>
            </div>

            {/* Hardware Video Codec & Bitrate Sliders */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                3. Hardware Video Encoder (AV1 / H.265 HEVC / VP9) &amp; Raw Bitrate Controls
              </div>

              <div class="nt98-chip-row" style={{ 'margin-bottom': '8px' }}>
                {(
                  [
                    {
                      id: 'Av1Hw',
                      label: 'AV1 HW (NVENC / AMF / QSV / VideoToolbox / Vulkan)',
                    },
                    { id: 'HevcHw', label: 'H.265 / HEVC HW (10-bit HDR Ready)' },
                    { id: 'Vp9Hw', label: 'VP9 HW (VAAPI / QSV / MediaCodec)' },
                  ] as { id: VideoCodecHw; label: string }[]
                ).map((c) => (
                  <button
                    type="button"
                    class={`win98-btn ${
                      screenShareConfig().codec === c.id ? 'win98-btn-green is-active' : ''
                    }`}
                    onClick={() => updateField('codec', c.id)}
                  >
                    {c.label}
                  </button>
                ))}

                <button
                  type="button"
                  class={`win98-btn ${
                    screenShareConfig().chroma_444 ? 'win98-btn-green is-active' : ''
                  }`}
                  onClick={() => updateField('chroma_444', !screenShareConfig().chroma_444)}
                >
                  4:4:4 Crisp Text Chroma: {screenShareConfig().chroma_444 ? 'ON' : 'OFF'}
                </button>

                <button
                  type="button"
                  class={`win98-btn ${
                    screenShareConfig().zero_copy_gpu_capture ? 'win98-btn-green is-active' : ''
                  }`}
                  onClick={() =>
                    updateField(
                      'zero_copy_gpu_capture',
                      !screenShareConfig().zero_copy_gpu_capture,
                    )
                  }
                >
                  Zero-Copy GPU Texture: {screenShareConfig().zero_copy_gpu_capture ? 'ON' : 'OFF'}
                </button>
              </div>

              <div class="nt98-slider-row">
                <span>Target Bitrate:</span>
                <input
                  type="range"
                  class="nt98-range"
                  min={2000}
                  max={80000}
                  step={1000}
                  value={screenShareConfig().target_bitrate_kbps}
                  onInput={(e) =>
                    updateField('target_bitrate_kbps', Number(e.currentTarget.value))
                  }
                />
                <strong style={{ color: 'var(--nt98-accent-green)', 'text-align': 'right' }}>
                  {(screenShareConfig().target_bitrate_kbps / 1000).toFixed(1)} Mbps
                </strong>
              </div>

              <div class="nt98-slider-row">
                <span>Max VBR Ceiling:</span>
                <input
                  type="range"
                  class="nt98-range"
                  min={4000}
                  max={120000}
                  step={1000}
                  value={screenShareConfig().max_bitrate_kbps}
                  onInput={(e) => updateField('max_bitrate_kbps', Number(e.currentTarget.value))}
                />
                <strong style={{ color: 'var(--nt98-accent-amber)', 'text-align': 'right' }}>
                  {(screenShareConfig().max_bitrate_kbps / 1000).toFixed(1)} Mbps
                </strong>
              </div>

              <div class="nt98-slider-row">
                <span>Keyframe Interval (GOP):</span>
                <input
                  type="range"
                  class="nt98-range"
                  min={500}
                  max={5000}
                  step={250}
                  value={screenShareConfig().keyframe_interval_ms}
                  onInput={(e) =>
                    updateField('keyframe_interval_ms', Number(e.currentTarget.value))
                  }
                />
                <strong style={{ color: 'var(--nt98-text-silver)', 'text-align': 'right' }}>
                  {screenShareConfig().keyframe_interval_ms} ms
                </strong>
              </div>
            </div>

            {/* 510 kbps Fullband Stereo Opus & Per-App Audio Loopback */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                4. Crisp Pro Audio: 510 kbps Fullband Stereo Opus + Lock-Free DSP + Per-App Loopback
              </div>

              <div class="nt98-chip-row" style={{ 'margin-bottom': '6px' }}>
                <For each={OPUS_BITRATE_PRESETS}>
                  {(bps) => (
                    <button
                      type="button"
                      class={`win98-btn ${
                        screenShareConfig().opus.bitrate_bps === bps
                          ? 'win98-btn-green is-active'
                          : ''
                      }`}
                      onClick={() =>
                        updateField('opus', { ...screenShareConfig().opus, bitrate_bps: bps })
                      }
                    >
                      {Math.round(bps / 1000)} kbps {bps === 510000 ? '(MAX PRO STEREO)' : ''}
                    </button>
                  )}
                </For>

                <For each={[5, 10, 20] as const}>
                  {(ms) => (
                    <button
                      type="button"
                      class={`win98-btn ${
                        screenShareConfig().opus.frame_duration_ms === ms
                          ? 'win98-btn-amber is-active'
                          : ''
                      }`}
                      onClick={() =>
                        updateField('opus', {
                          ...screenShareConfig().opus,
                          frame_duration_ms: ms,
                        })
                      }
                    >
                      {ms}ms Frame
                    </button>
                  )}
                </For>
              </div>

              <div class="nt98-chip-row" style={{ 'margin-bottom': '8px' }}>
                {(
                  [
                    { key: 'rnnoise_enabled', label: 'nnnoiseless (RNNoise)' },
                    { key: 'aec3_enabled', label: 'AEC3 Echo Cancel' },
                    { key: 'agc_enabled', label: 'AGC Limiter' },
                    { key: 'fec_enabled', label: 'In-Band FEC' },
                    { key: 'dtx_enabled', label: 'DTX Silence' },
                  ] as const
                ).map((item) => (
                  <button
                    type="button"
                    class={`win98-btn ${
                      screenShareConfig().opus[item.key] ? 'win98-btn-green is-active' : ''
                    }`}
                    onClick={() =>
                      updateField('opus', {
                        ...screenShareConfig().opus,
                        [item.key]: !screenShareConfig().opus[item.key],
                      })
                    }
                  >
                    {item.label}: {screenShareConfig().opus[item.key] ? 'ON' : 'OFF'}
                  </button>
                ))}
              </div>

              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'font-size': '11px',
                }}
              >
                <span>OS Per-App Audio Capture:</span>
                <select
                  class="nt98-select"
                  value={loopbackChoice()}
                  onChange={(e) =>
                    handleLoopbackChange(
                      e.currentTarget.value as 'wasapi' | 'pipewire' | 'sck' | 'android' | 'none',
                    )
                  }
                >
                  <option value="wasapi">Windows WASAPI Process Loopback (PID Isolate)</option>
                  <option value="pipewire">Linux PipeWire Per-App Node Capture</option>
                  <option value="sck">macOS ScreenCaptureKit App Bundle Audio</option>
                  <option value="android">Android AudioPlaybackCapture API</option>
                  <option value="none">Disabled (Mic Only)</option>
                </select>

                <Show when={loopbackChoice() === 'wasapi'}>
                  <span>PID:</span>
                  <input
                    type="number"
                    class="nt98-num-input"
                    style={{ width: '78px' }}
                    value={targetPid()}
                    onChange={(e) => {
                      setTargetPid(Number(e.currentTarget.value) || 14920);
                      handleLoopbackChange('wasapi');
                    }}
                  />
                </Show>

                <Show when={loopbackChoice() === 'sck'}>
                  <span>Bundle:</span>
                  <input
                    type="text"
                    class="nt98-num-input"
                    style={{ width: '165px' }}
                    value={bundleId()}
                    onChange={(e) => {
                      setBundleId(e.currentTarget.value);
                      handleLoopbackChange('sck');
                    }}
                  />
                </Show>
              </div>
            </div>

            {/* Live Media Telemetry & Actions */}
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: '8px',
                'flex-wrap': 'wrap',
                padding: '6px 8px',
                'background-color': '#050e08',
                border: '1px solid var(--nt98-accent-green-dim)',
              }}
            >
              <div style={{ 'font-size': '11px' }}>
                <strong style={{ color: 'var(--nt98-accent-green)' }}>
                  {liveScreenStats().active
                    ? `● LIVE ${liveScreenStats().source}`
                    : mediaTelemetry().active_stream
                      ? '● SFRAME STREAM ACTIVE'
                      : '○ STANDBY'}
                </strong>{' '}
                | {mediaTelemetry().encoder_backend} | SFrame Encrypted Frames:{' '}
                <strong style={{ color: 'var(--nt98-accent-amber)' }}>
                  {liveScreenStats().active
                    ? liveScreenStats().sframeFrames
                    : mediaTelemetry().sframe_encrypted_frames}
                </strong>{' '}
                | {liveScreenStats().active ? `${liveScreenStats().measuredFps.toFixed(1)} fps` : `Est. CPU: ${mediaTelemetry().estimated_cpu_pct}%`}
              </div>

              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={() => {
                    void startLiveUncappedScreenShare(screenShareConfig());
                    setScreenShareModalOpen(false);
                  }}
                >
                  [START UNCAPPED SHARE]
                </button>
                <Show when={liveScreenStats().active || mediaTelemetry().active_stream}>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    onClick={() => void stopUncappedScreenShare()}
                  >
                    [STOP STREAM]
                  </button>
                </Show>
                <button
                  type="button"
                  class="win98-btn"
                  onClick={() => setScreenShareModalOpen(false)}
                >
                  [CLOSE]
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
};
