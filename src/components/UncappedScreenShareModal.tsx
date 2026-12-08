import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from 'solid-js';
import {
  activeChannel,
  applyUncappedScreenShare,
  hasCompletedProfileSetup,
  isMobileViewport,
  liveScreenStats,
  mediaTelemetry,
  platformMediaCaps,
  profileSetupModalOpen,
  screenShareConfig,
  screenShareModalOpen,
  setScreenShareModalOpen,
  startLiveUncappedScreenShare,
  stopUncappedScreenShare,
} from '../state/consoleStore';
import type { SystemAudioLoopbackMode, VideoCodecHw } from '../types/nt98';

type HostOsKind = 'macos' | 'linux' | 'windows' | 'android';
type LoopbackChoice = 'wasapi' | 'pipewire' | 'sck' | 'none';

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

const RESOLUTION_PRESETS = [
  { label: '1080p FHD (1920×1080)', w: 1920, h: 1080 },
  { label: '1440p QHD (2560×1440)', w: 2560, h: 1440 },
  { label: 'UWQHD 21:9 (3440×1440)', w: 3440, h: 1440 },
  { label: '4K UHD (3840×2160)', w: 3840, h: 2160 },
  { label: '5K2K Ultrawide (5120×2160)', w: 5120, h: 2160 },
] as const;

const FPS_PRESETS = [30, 60, 120, 144, 240] as const;
const OPUS_BITRATE_PRESETS = [64000, 128000, 256000, 384000, 510000] as const;

function detectHostOs(capsOsName: string, mobile: boolean): HostOsKind {
  const osLower = (capsOsName || '').toLowerCase();
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : '';
  const plat = typeof navigator !== 'undefined' ? (navigator.platform || '').toLowerCase() : '';
  if (mobile || osLower.includes('android') || ua.includes('android')) {
    return 'android';
  }
  if (osLower.includes('mac') || ua.includes('mac') || plat.includes('mac')) {
    return 'macos';
  }
  if (osLower.includes('linux') || osLower.includes('pipewire')) {
    return 'linux';
  }
  if (
    osLower.includes('windows') ||
    osLower.includes('dxgi') ||
    ua.includes('win') ||
    plat.includes('win')
  ) {
    return 'windows';
  }
  if (ua.includes('linux') || plat.includes('linux')) {
    return 'linux';
  }
  return 'windows';
}

function defaultLoopbackForOs(os: HostOsKind): LoopbackChoice {
  switch (os) {
    case 'macos':
      return 'sck';
    case 'linux':
      return 'pipewire';
    case 'android':
      return 'none';
    case 'windows':
      return 'wasapi';
  }
}

export const UncappedScreenShareModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;

  const hostOs = createMemo<HostOsKind>(() =>
    detectHostOs(platformMediaCaps().os_name, isMobileViewport()),
  );

  const [loopbackChoice, setLoopbackChoice] = createSignal<LoopbackChoice>(
    defaultLoopbackForOs(detectHostOs(platformMediaCaps().os_name, isMobileViewport())),
  );
  const [userTouchedLoopback, setUserTouchedLoopback] = createSignal<boolean>(false);
  const [targetPid, setTargetPid] = createSignal<number>(14920);
  const [pipewireNodeId, setPipewireNodeId] = createSignal<number>(68);
  const [bundleId, setBundleId] = createSignal<string>('');

  const buildLoopbackMode = (choice: LoopbackChoice): SystemAudioLoopbackMode => {
    switch (choice) {
      case 'wasapi':
        return { WindowsWasapiProcessLoopback: { target_pid: targetPid() > 0 ? targetPid() : null } };
      case 'pipewire':
        return { LinuxPipeWireNode: { node_id: pipewireNodeId() > 0 ? pipewireNodeId() : null } };
      case 'sck': {
        const trimmed = bundleId().trim();
        return { MacOsScreenCaptureKitApp: { bundle_id: trimmed.length > 0 ? trimmed : null } };
      }
      case 'none':
        return 'Disabled';
    }
  };

  const updateField = <K extends keyof ReturnType<typeof screenShareConfig>>(
    key: K,
    val: ReturnType<typeof screenShareConfig>[K],
  ) => {
    const next = { ...screenShareConfig(), [key]: val };
    void applyUncappedScreenShare(next);
  };

  const handleLoopbackChange = (choice: LoopbackChoice) => {
    setUserTouchedLoopback(true);
    setLoopbackChoice(choice);
    updateField('audio_loopback', buildLoopbackMode(choice));
  };

  createEffect(() => {
    const os = hostOs();
    if (!userTouchedLoopback() && !screenShareModalOpen()) {
      setLoopbackChoice(defaultLoopbackForOs(os));
    }
  });

  createEffect(() => {
    if (!screenShareModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    const os = hostOs();
    const curMode = screenShareConfig().audio_loopback;
    const syncToRecommended = () => {
      const recommended = defaultLoopbackForOs(os);
      setLoopbackChoice(recommended);
      void applyUncappedScreenShare({
        ...screenShareConfig(),
        audio_loopback: buildLoopbackMode(recommended),
      });
    };

    if (curMode === 'Disabled') {
      setLoopbackChoice('none');
    } else if (typeof curMode === 'object' && 'MacOsScreenCaptureKitApp' in curMode) {
      if (os === 'macos') {
        setLoopbackChoice('sck');
        setBundleId(curMode.MacOsScreenCaptureKitApp.bundle_id ?? '');
      } else {
        syncToRecommended();
      }
    } else if (typeof curMode === 'object' && 'LinuxPipeWireNode' in curMode) {
      if (os === 'linux') {
        setLoopbackChoice('pipewire');
        if (typeof curMode.LinuxPipeWireNode.node_id === 'number') {
          setPipewireNodeId(curMode.LinuxPipeWireNode.node_id);
        }
      } else {
        syncToRecommended();
      }
    } else if (typeof curMode === 'object' && 'WindowsWasapiProcessLoopback' in curMode) {
      if (os === 'windows') {
        setLoopbackChoice('wasapi');
        const pid = curMode.WindowsWasapiProcessLoopback.target_pid;
        if (typeof pid === 'number' && pid > 0) {
          setTargetPid(pid);
        }
      } else {
        syncToRecommended();
      }
    } else {
      syncToRecommended();
    }

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!screenShareModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred =
        candidates.find((el) => !el.classList.contains('nt98-caption-btn')) ?? candidates[0];
      if (preferred) {
        preferred.focus();
      } else {
        dialogRef.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
      if (!isTopmostDialog(dialogRef)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setScreenShareModalOpen(false);
        return;
      }

      if (e.key === 'Tab' && dialogRef) {
        const nodes = Array.from(
          dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (nodes.length === 0) {
          e.preventDefault();
          dialogRef.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !dialogRef.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !dialogRef.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        queueMicrotask(() => {
          if (!document.querySelector('.nt98-modal-window')) {
            prevFocus.focus();
          }
        });
      }
    });
  });

  // Only list loopback backends supported by the current host OS (+ Mic Only)
  const orderedLoopbackOptions = createMemo<
    ReadonlyArray<{ value: LoopbackChoice; label: string }>
  >(() => {
    const os = hostOs();
    if (os === 'macos') {
      return [
        {
          value: 'sck',
          label: 'macOS ScreenCaptureKit System/App Audio (Recommended for your OS)',
        },
        { value: 'none', label: 'Disabled (Mic Only)' },
      ];
    }
    if (os === 'linux') {
      return [
        {
          value: 'pipewire',
          label: 'Linux PipeWire Node Capture (Recommended for your OS)',
        },
        { value: 'none', label: 'Disabled (Mic Only)' },
      ];
    }
    if (os === 'android') {
      return [
        {
          value: 'none',
          label: 'Disabled (Mic Only — Recommended for your OS)',
        },
      ];
    }
    return [
      {
        value: 'wasapi',
        label: 'Windows WASAPI Process Loopback (PID Isolate) (Recommended for your OS)',
      },
      { value: 'none', label: 'Disabled (Mic Only)' },
    ];
  });

  const mobileChipBtnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': '44px',
          padding: '8px 10px',
          'font-size': '13px',
          'white-space': 'normal',
          'max-width': '100%',
          'text-align': 'left',
        } as const)
      : undefined;

  const mobileSliderRowStyle = () =>
    isMobileViewport()
      ? ({
          'grid-template-columns': '1fr auto',
          gap: '4px 8px',
        } as const)
      : undefined;

  const mobileRangeInputStyle = () =>
    isMobileViewport()
      ? ({
          'grid-column': '1 / -1',
          'font-size': '16px',
        } as const)
      : undefined;

  return (
    <Show when={screenShareModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        style={
          isMobileViewport()
            ? {
                padding:
                  'calc(env(safe-area-inset-top, 0px) + 6px) calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 6px) calc(env(safe-area-inset-left, 0px) + 6px)',
              }
            : undefined
        }
        onClick={(e) => {
          if (e.target === e.currentTarget) setScreenShareModalOpen(false);
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          class="nt98-modal-window win98-window-frame"
          style={
            isMobileViewport()
              ? {
                  width:
                    'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px)',
                  'max-width': '100%',
                  'max-height':
                    'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(820px * var(--nt98-ui-scale, 1)))',
                  'max-height': 'calc(100dvh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="Uncapped Hardware Screen Share and 510kbps Opus Configuration"
        >
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? { 'min-height': '46px', height: 'auto', padding: '4px 6px 4px 10px' }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">AV</span>
              <span class="nt98-titlebar-title">
                UNCAPPED SCREEN SHARE &amp; PRO AUDIO // SFrame RFC 9605 E2EE
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: '44px',
                      'min-width': '44px',
                      height: '44px',
                      'min-height': '44px',
                      'font-size': '18px',
                    }
                  : undefined
              }
              aria-label="Close Screen Share Configuration"
              onClick={() => setScreenShareModalOpen(false)}
            >
              ×
            </button>
          </div>

          {/* Scrollable Body */}
          <div
            class="nt98-modal-body"
            style={{
              padding: isMobileViewport() ? '10px' : '12px',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              'min-height': '0',
              flex: '1 1 auto',
            }}
          >
            {/* Detected Platform Hardware Pipeline */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                1. Detected Zero-Copy Hardware Pipeline (No Artificial Paywall Caps)
              </div>
              <div
                style={{
                  'font-size': isMobileViewport() ? '12px' : '0.75rem',
                  color: 'var(--nt98-text-silver)',
                  'word-break': 'break-word',
                }}
              >
                <div>
                  OS Pipeline:{' '}
                  <strong style={{ color: 'var(--nt98-status-accent)' }}>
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
                        style={mobileChipBtnStyle()}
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

                <div
                  style={{
                    display: 'inline-flex',
                    'align-items': 'center',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                    width: isMobileViewport() ? '100%' : undefined,
                  }}
                >
                  <span
                    style={{
                      'font-size': isMobileViewport() ? '12px' : '0.75rem',
                      color: 'var(--nt98-text-muted)',
                    }}
                  >
                    Custom:
                  </span>
                  <input
                    type="number"
                    class="nt98-num-input"
                    style={
                      isMobileViewport()
                        ? { width: '92px', 'min-height': '44px', 'font-size': '16px' }
                        : { width: '4.6rem', 'font-size': '0.78rem' }
                    }
                    value={screenShareConfig().width}
                    min={640}
                    max={7680}
                    aria-label="Custom screen share width"
                    onChange={(e) =>
                      updateField('width', Math.max(640, Number(e.currentTarget.value) || 1920))
                    }
                  />
                  <span>×</span>
                  <input
                    type="number"
                    class="nt98-num-input"
                    style={
                      isMobileViewport()
                        ? { width: '92px', 'min-height': '44px', 'font-size': '16px' }
                        : { width: '4.6rem', 'font-size': '0.78rem' }
                    }
                    value={screenShareConfig().height}
                    min={360}
                    max={4320}
                    aria-label="Custom screen share height"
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
                      style={mobileChipBtnStyle()}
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
                  style={mobileChipBtnStyle()}
                  onClick={() =>
                    void applyUncappedScreenShare({
                      ...screenShareConfig(),
                      fps: 240,
                      uncapped_vrr: !screenShareConfig().uncapped_vrr,
                    })
                  }
                >
                  Uncapped VRR 240–360+ FPS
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
                    style={mobileChipBtnStyle()}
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
                  style={mobileChipBtnStyle()}
                  onClick={() => updateField('chroma_444', !screenShareConfig().chroma_444)}
                >
                  4:4:4 Crisp Text Chroma: {screenShareConfig().chroma_444 ? 'ON' : 'OFF'}
                </button>

                <button
                  type="button"
                  class={`win98-btn ${
                    screenShareConfig().zero_copy_gpu_capture ? 'win98-btn-green is-active' : ''
                  }`}
                  style={mobileChipBtnStyle()}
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

              <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                <span style={{ 'font-size': isMobileViewport() ? '12px' : '0.78rem' }}>
                  Target Bitrate:
                </span>
                <input
                  type="range"
                  class="nt98-range"
                  style={mobileRangeInputStyle()}
                  min={2000}
                  max={80000}
                  step={1000}
                  value={screenShareConfig().target_bitrate_kbps}
                  onInput={(e) =>
                    updateField('target_bitrate_kbps', Number(e.currentTarget.value))
                  }
                />
                <strong style={{ color: 'var(--nt98-status-accent)', 'text-align': 'right' }}>
                  {(screenShareConfig().target_bitrate_kbps / 1000).toFixed(1)} Mbps
                </strong>
              </div>

              <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                <span style={{ 'font-size': isMobileViewport() ? '12px' : '0.78rem' }}>
                  Max VBR Ceiling:
                </span>
                <input
                  type="range"
                  class="nt98-range"
                  style={mobileRangeInputStyle()}
                  min={4000}
                  max={120000}
                  step={1000}
                  value={screenShareConfig().max_bitrate_kbps}
                  onInput={(e) => updateField('max_bitrate_kbps', Number(e.currentTarget.value))}
                />
                <strong style={{ color: 'var(--nt98-status-warn)', 'text-align': 'right' }}>
                  {(screenShareConfig().max_bitrate_kbps / 1000).toFixed(1)} Mbps
                </strong>
              </div>

              <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                <span style={{ 'font-size': isMobileViewport() ? '12px' : '0.78rem' }}>
                  Keyframe Interval (GOP):
                </span>
                <input
                  type="range"
                  class="nt98-range"
                  style={mobileRangeInputStyle()}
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
                4. Crisp Pro Audio: 510 kbps Fullband Stereo Opus + Lock-Free DSP + System Loopback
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
                      style={mobileChipBtnStyle()}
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
                      style={mobileChipBtnStyle()}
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
                    style={mobileChipBtnStyle()}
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
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'font-size': isMobileViewport() ? '12px' : '0.78rem',
                }}
              >
                <span>OS System / App Audio Capture:</span>
                <select
                  class="nt98-select"
                  style={
                    isMobileViewport()
                      ? {
                          width: '100%',
                          'max-width': '100%',
                          'min-height': '44px',
                          'font-size': '16px',
                        }
                      : { 'font-size': '0.78rem' }
                  }
                  value={loopbackChoice()}
                  aria-label="OS System or Per-App Audio Capture Mode"
                  onChange={(e) => handleLoopbackChange(e.currentTarget.value as LoopbackChoice)}
                >
                  <For each={orderedLoopbackOptions()}>
                    {(opt) => <option value={opt.value}>{opt.label}</option>}
                  </For>
                </select>

                <Show when={loopbackChoice() === 'sck' && hostOs() === 'macos'}>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '6px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <span>App Bundle (optional):</span>
                    <input
                      type="text"
                      class="nt98-num-input"
                      style={
                        isMobileViewport()
                          ? { width: '100%', 'min-height': '44px', 'font-size': '16px' }
                          : { width: '14rem', 'font-size': '0.78rem' }
                      }
                      value={bundleId()}
                      placeholder="All System Audio (or e.g. com.apple.Safari)"
                      onChange={(e) => {
                        setBundleId(e.currentTarget.value);
                        handleLoopbackChange('sck');
                      }}
                    />
                  </div>
                </Show>

                <Show when={loopbackChoice() === 'pipewire' && hostOs() === 'linux'}>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '6px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <span>PipeWire Node ID:</span>
                    <input
                      type="number"
                      class="nt98-num-input"
                      style={
                        isMobileViewport()
                          ? { width: '110px', 'min-height': '44px', 'font-size': '16px' }
                          : { width: '5rem', 'font-size': '0.78rem' }
                      }
                      value={pipewireNodeId()}
                      onChange={(e) => {
                        setPipewireNodeId(Number(e.currentTarget.value) || 0);
                        handleLoopbackChange('pipewire');
                      }}
                    />
                  </div>
                </Show>

                <Show when={loopbackChoice() === 'wasapi' && hostOs() === 'windows'}>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '6px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <span>PID:</span>
                    <input
                      type="number"
                      class="nt98-num-input"
                      style={
                        isMobileViewport()
                          ? { width: '110px', 'min-height': '44px', 'font-size': '16px' }
                          : { width: '5rem', 'font-size': '0.78rem' }
                      }
                      value={targetPid()}
                      onChange={(e) => {
                        setTargetPid(Number(e.currentTarget.value) || 14920);
                        handleLoopbackChange('wasapi');
                      }}
                    />
                  </div>
                </Show>

                <Show when={hostOs() === 'android'}>
                  <div
                    style={{
                      'font-size': '11px',
                      color: 'var(--nt98-ui-muted, #8a8a8a)',
                      width: '100%',
                    }}
                  >
                    Android MediaProjection note: Mic Only is active for reliable mobile screen
                    capture across Android apps without echo or playback policy blocks.
                  </div>
                </Show>
              </div>
            </div>
          </div>

          {/* Sticky Bottom Footer CTA Bar (Outside Scrollable .nt98-modal-body) */}
          <div
            class="win98-outset-thin"
            style={{
              display: 'flex',
              'flex-direction': isMobileViewport() ? 'column' : 'row',
              'align-items': isMobileViewport() ? 'stretch' : 'center',
              'justify-content': 'space-between',
              gap: '8px',
              'flex-wrap': 'wrap',
              padding: isMobileViewport() ? '8px 10px' : '8px 12px',
              'background-color': 'var(--nt98-status-accent-bg)',
              'border-top': '1px solid var(--nt98-status-accent-dim)',
              'flex-shrink': '0',
            }}
          >
            <div
              style={{
                'font-size': isMobileViewport() ? '12px' : '0.74rem',
                'word-break': 'break-word',
                color: 'var(--nt98-ui-text)',
              }}
            >
              <strong style={{ color: 'var(--nt98-status-accent)' }}>
                {liveScreenStats().active
                  ? `LIVE ${liveScreenStats().source}`
                  : mediaTelemetry().active_stream
                    ? 'SFRAME STREAM ACTIVE'
                    : 'STANDBY'}
              </strong>{' '}
              | {mediaTelemetry().encoder_backend} | SFrame Frames:{' '}
              <strong style={{ color: 'var(--nt98-status-warn)' }}>
                {liveScreenStats().active
                  ? liveScreenStats().sframeFrames
                  : mediaTelemetry().sframe_encrypted_frames}
              </strong>{' '}
              |{' '}
              {liveScreenStats().active
                ? `${liveScreenStats().measuredFps.toFixed(1)} fps`
                : `Est. CPU: ${mediaTelemetry().estimated_cpu_pct}%`}
            </div>

            <div
              style={{
                display: 'flex',
                'flex-direction': isMobileViewport() ? 'column' : 'row',
                gap: '6px',
                width: isMobileViewport() ? '100%' : undefined,
                'flex-shrink': '0',
              }}
            >
              <button
                type="button"
                class="win98-btn win98-btn-green"
                style={
                  isMobileViewport()
                    ? { 'min-height': '48px', width: '100%', 'font-weight': '700', 'font-size': '14px' }
                    : { padding: '0.35rem 0.85rem', 'font-weight': '700', 'font-size': '0.78rem' }
                }
                onClick={() => {
                  const syncedConfig = {
                    ...screenShareConfig(),
                    audio_loopback: buildLoopbackMode(loopbackChoice()),
                  };
                  void startLiveUncappedScreenShare(syncedConfig);
                  setScreenShareModalOpen(false);
                }}
              >
                Start Uncapped Share
              </button>
              <Show when={liveScreenStats().active || mediaTelemetry().active_stream}>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  style={
                    isMobileViewport()
                      ? { 'min-height': '44px', width: '100%', 'font-size': '13px' }
                      : { padding: '0.35rem 0.7rem', 'font-size': '0.76rem' }
                  }
                  onClick={() => void stopUncappedScreenShare()}
                >
                  Stop Stream
                </button>
              </Show>
              <button
                type="button"
                class="win98-btn"
                style={
                  isMobileViewport()
                    ? { 'min-height': '44px', width: '100%', 'font-size': '13px' }
                    : { padding: '0.35rem 0.75rem', 'font-size': '0.76rem' }
                }
                onClick={() => setScreenShareModalOpen(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
};
