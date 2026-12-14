/* ==========================================================================
   AGORA98 / NT98 — Q1 Broadcast & Streaming Studio Panel
   --------------------------------------------------------------------------
   - Deeply personalizable streaming quality, HDR10/HLG color pipeline, rate
     control, hard bandwidth/data limits + live "What Your Limits Entail"
     impact breakdown, encoder micro-tuning, latency buffer, and 510 kbps
     isolated stereo game soundshare mixer.
   - Strict MASTER.md compliance: 0px border-radius, 0 blur/backdrop-filter,
     0 OS emojis (crisp monochrome Nt98Icon SVGs only), WCAG 2.2 AA contrast,
     and >= 48px Android touch targets with >= 8px gap.
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onMount,
} from 'solid-js';
import {
  canCaptureSystemAudio,
  getPreferredNativeCaptureSelection,
  setPreferredNativeCaptureSelection,
} from '../bridge/liveMediaWebAudio';
import { ipcListNativeCaptureTargets } from '../bridge/tauriIpc';
import {
  BUILT_IN_STREAMING_PROFILES,
  applyStreamingStudioPreset,
  applyUncappedScreenShare,
  callActive,
  closeSettingsModal,
  computeStreamingLimitImpact,
  deleteCustomStreamingPreset,
  detectDefaultHostAudioLoopbackMode,
  isMobileViewport,
  liveScreenStats,
  mediaEncryptionMode,
  mediaTelemetry,
  platformMediaCaps,
  saveCustomStreamingPreset,
  screenShareConfig,
  startLiveUncappedScreenShare,
  stopUncappedScreenShare,
  streamingStudioPrefs,
  updateScreenShareConfigDraft,
  updateStreamingStudioPrefs,
  webrtcCallTelemetry,
} from '../state/consoleStore';
import type {
  StreamingColorGamut,
  StreamingContentHint,
  StreamingDegradationPolicy,
  StreamingHdrMode,
  StreamingRateControlMode,
  StreamingSvcMode,
  StreamingToneMapPolicy,
  SystemAudioLoopbackMode,
  VideoCodecHw,
} from '../types/nt98';
import { NT98_SCREEN_RES_PRESETS, Nt98Icon } from './Nt98Icons';

type CaptureBackendChoice = 'auto' | 'native_daemon' | 'webview_display_media';

interface HostDisplayHdrProbe {
  hdrSupported: boolean;
  p3Supported: boolean;
  rec2020Supported: boolean;
  label: string;
}

function probeHostDisplayColorCapabilities(): HostDisplayHdrProbe {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return {
      hdrSupported: false,
      p3Supported: false,
      rec2020Supported: false,
      label: 'SDR sRGB / Rec.709',
    };
  }
  const safeMatch = (q: string): boolean => {
    try {
      return Boolean(window.matchMedia(q)?.matches);
    } catch {
      return false;
    }
  };
  const hdrSupported =
    safeMatch('(dynamic-range: high)') || safeMatch('(video-dynamic-range: high)');
  const rec2020Supported = safeMatch('(color-gamut: rec2020)');
  const p3Supported = rec2020Supported || safeMatch('(color-gamut: p3)');
  const label = hdrSupported
    ? rec2020Supported
      ? 'HDR / EDR Active (Rec.2020 10-bit Capable)'
      : 'HDR / EDR Active (Display-P3 Wide Gamut)'
    : p3Supported
      ? 'SDR Wide-Gamut (Display-P3)'
      : 'SDR Standard (Rec.709 / sRGB)';
  return { hdrSupported, p3Supported, rec2020Supported, label };
}

const MOBILE_TOUCH_MIN = 'var(--nt98-mobile-touch-min, 48px)';
const MOBILE_TOUCH_GAP = '8px';
const QUICK_FPS_CHIPS = [30, 60, 120, 144, 240] as const;

export const StreamingStudioPanel: Component = () => {
  const savedCapSel = getPreferredNativeCaptureSelection();
  const [captureBackend, setCaptureBackend] = createSignal<CaptureBackendChoice>(
    savedCapSel.captureBackend ?? 'auto',
  );
  const [nativeTargetId, setNativeTargetId] = createSignal<string>(
    savedCapSel.nativeTargetId ?? '',
  );
  const [nativeTargets, setNativeTargets] = createSignal<
    Array<{
      id: string;
      kind: string;
      title: string;
      appName: string;
      pid: number | null;
      width: number;
      height: number;
    }>
  >([]);
  const [loadingTargets, setLoadingTargets] = createSignal(false);
  const [customPresetName, setCustomPresetName] = createSignal('');
  const [customWidthDraft, setCustomWidthDraft] = createSignal(String(screenShareConfig().width));
  const [customHeightDraft, setCustomHeightDraft] = createSignal(String(screenShareConfig().height));
  const [displayProbe, setDisplayProbe] = createSignal<HostDisplayHdrProbe>(
    probeHostDisplayColorCapabilities(),
  );
  const [startingLive, setStartingLive] = createSignal(false);

  createEffect(() => {
    const sc = screenShareConfig();
    setCustomWidthDraft(String(sc.width));
    setCustomHeightDraft(String(sc.height));
  });

  const refreshCaptureTargets = async () => {
    setLoadingTargets(true);
    try {
      const list = await ipcListNativeCaptureTargets();
      setNativeTargets(list);
    } catch {
      setNativeTargets([]);
    } finally {
      setLoadingTargets(false);
    }
  };

  onMount(() => {
    setDisplayProbe(probeHostDisplayColorCapabilities());
    void refreshCaptureTargets();
  });

  const impact = createMemo(() =>
    computeStreamingLimitImpact(screenShareConfig(), streamingStudioPrefs()),
  );

  const systemAudioEnabled = createMemo(() => screenShareConfig().audio_loopback !== 'Disabled');

  const commitScreenPatch = (
    patch: Partial<ReturnType<typeof screenShareConfig>> & {
      captureBackend?: CaptureBackendChoice;
      nativeTargetId?: string;
      audioTargetPid?: number | null;
    },
  ) => {
    const nextCfg = updateScreenShareConfigDraft(patch);
    const selectedTarget = nativeTargets().find((t) => t.id === (patch.nativeTargetId ?? nativeTargetId()));
    const inferredPid =
      patch.audioTargetPid !== undefined
        ? patch.audioTargetPid
        : selectedTarget?.kind === 'window' && selectedTarget.pid
          ? selectedTarget.pid
          : null;
    void applyUncappedScreenShare({
      ...nextCfg,
      captureBackend: patch.captureBackend ?? captureBackend(),
      nativeTargetId:
        (patch.captureBackend ?? captureBackend()) === 'webview_display_media'
          ? undefined
          : (patch.nativeTargetId ?? nativeTargetId()) || undefined,
      audioTargetPid: inferredPid,
    } as ReturnType<typeof screenShareConfig>);
  };

  const handleApplyCustomGeometry = () => {
    const w = Math.max(320, Math.min(7680, Math.round(Number(customWidthDraft()) || 1920)));
    const h = Math.max(240, Math.min(4320, Math.round(Number(customHeightDraft()) || 1080)));
    commitScreenPatch({ width: w, height: h });
  };

  const handleToggleSystemAudio = () => {
    const nextMode: SystemAudioLoopbackMode = systemAudioEnabled()
      ? 'Disabled'
      : detectDefaultHostAudioLoopbackMode();
    commitScreenPatch({ audio_loopback: nextMode });
  };

  const handleSaveCustomPreset = () => {
    const saved = saveCustomStreamingPreset(customPresetName());
    setCustomPresetName('');
    void applyUncappedScreenShare(saved.screenConfig);
  };

  const handleGoLiveOrStop = async () => {
    if (liveScreenStats().active) {
      await stopUncappedScreenShare();
      return;
    }
    setStartingLive(true);
    try {
      const selectedTarget = nativeTargets().find((t) => t.id === nativeTargetId());
      await startLiveUncappedScreenShare({
        ...screenShareConfig(),
        captureBackend: captureBackend(),
        nativeTargetId:
          captureBackend() === 'webview_display_media' ? undefined : nativeTargetId() || undefined,
        audioTargetPid: selectedTarget?.kind === 'window' ? selectedTarget.pid : null,
      } as ReturnType<typeof screenShareConfig>);
      if (liveScreenStats().active) {
        closeSettingsModal();
      }
    } finally {
      setStartingLive(false);
    }
  };

  const mobileChipRowStyle = () =>
    isMobileViewport()
      ? ({ display: 'flex', 'flex-wrap': 'wrap', gap: MOBILE_TOUCH_GAP } as const)
      : ({ display: 'flex', 'flex-wrap': 'wrap', gap: '6px' } as const);

  const mobileChipBtnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': MOBILE_TOUCH_MIN,
          'min-width': MOBILE_TOUCH_MIN,
          padding: '8px 10px',
          'font-size': '13px',
          'white-space': 'normal',
        } as const)
      : ({ 'font-size': '0.76rem' } as const);

  const mobileSelectStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': MOBILE_TOUCH_MIN,
          width: '100%',
          'font-size': '14px',
          padding: '6px 8px',
        } as const)
      : ({ 'font-size': '0.78rem', flex: '1', 'min-width': '200px' } as const);

  const mobileSliderRowStyle = () =>
    isMobileViewport()
      ? ({
          'grid-template-columns': '1fr auto',
          gap: MOBILE_TOUCH_GAP,
        } as const)
      : ({ 'font-size': '0.78rem' } as const);

  const mobileRangeStyle = () =>
    isMobileViewport()
      ? ({
          'grid-column': '1 / -1',
          'min-height': MOBILE_TOUCH_MIN,
          'min-width': MOBILE_TOUCH_MIN,
          height: MOBILE_TOUCH_MIN,
          'font-size': '16px',
        } as const)
      : undefined;

  const sectionStyle = {
    'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
    'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
    display: 'flex',
    'flex-direction': 'column',
    gap: '10px',
  } as const;

  const bppTierBadgeColor = () => {
    const tier = impact().bppQualityTier;
    if (tier === 'reference') return 'var(--nt98-status-accent)';
    if (tier === 'high') return 'var(--nt98-ui-text)';
    if (tier === 'balanced') return 'var(--nt98-status-warn)';
    return 'var(--nt98-status-danger)';
  };

  return (
    <div
      data-testid="nt98-streaming-studio-panel"
      style={{ display: 'flex', 'flex-direction': 'column', gap: '12px' }}
    >
      {/* ==================================================================
          1. LIVE BROADCAST PIPELINE & HARDWARE TELEMETRY STRIP
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '8px',
            'flex-wrap': 'wrap',
          }}
        >
          <div
            class="nt98-fieldset-title"
            style={{
              color: 'var(--nt98-ui-text, #dedede)',
              margin: 0,
              display: 'inline-flex',
              'align-items': 'center',
              gap: '6px',
            }}
          >
            <Nt98Icon name="monitor-live" />
            <span>BROADCAST &amp; STREAMING STUDIO // ZERO-PAYWALL HARDWARE PIPELINE</span>
          </div>

          <Show when={callActive() || liveScreenStats().active}>
            <button
              type="button"
              data-testid="nt98-studio-golive-btn"
              class={`win98-btn ${liveScreenStats().active ? 'win98-btn-danger is-active' : 'win98-btn-green'}`}
              style={
                isMobileViewport()
                  ? { 'min-height': MOBILE_TOUCH_MIN, width: '100%', 'font-weight': '700' }
                  : { 'font-weight': '700', padding: '0.36rem 0.75rem', 'font-size': '0.76rem' }
              }
              disabled={startingLive()}
              onClick={() => void handleGoLiveOrStop()}
            >
              <Nt98Icon name={liveScreenStats().active ? 'x' : 'monitor-live'} />
              <span>
                {liveScreenStats().active
                  ? 'Stop Active Stream'
                  : startingLive()
                    ? 'Starting Hardware Stream...'
                    : `Go Live Now (${screenShareConfig().width}×${screenShareConfig().height} @ ${screenShareConfig().fps} FPS)`}
              </span>
            </button>
          </Show>
        </div>

        <div
          class="win98-inset-panel"
          style={{
            padding: '8px 10px',
            display: 'grid',
            'grid-template-columns': isMobileViewport()
              ? '1fr 1fr'
              : 'repeat(4, minmax(0, 1fr))',
            gap: '8px',
            'background-color': '#050505',
            'font-size': '11px',
          }}
        >
          <div>
            <div style={{ color: 'var(--nt98-ui-muted)' }}>TARGET STREAM</div>
            <strong style={{ color: 'var(--nt98-status-accent)' }}>
              {screenShareConfig().width}×{screenShareConfig().height} @{' '}
              {screenShareConfig().uncapped_vrr
                ? `${Math.max(screenShareConfig().fps, 120)}+ VRR`
                : `${screenShareConfig().fps} FPS`}
            </strong>
          </div>
          <div>
            <div style={{ color: 'var(--nt98-ui-muted)' }}>COLOR &amp; DYNAMIC RANGE</div>
            <strong style={{ color: 'var(--nt98-ui-text)' }}>
              {streamingStudioPrefs().hdrMode.toUpperCase()} • {streamingStudioPrefs().bitDepth}-BIT •{' '}
              {screenShareConfig().chroma_444 ? '4:4:4' : '4:2:0'}
            </strong>
          </div>
          <div>
            <div style={{ color: 'var(--nt98-ui-muted)' }}>DETECTED DISPLAY</div>
            <strong style={{ color: 'var(--nt98-ui-text)' }}>{displayProbe().label}</strong>
          </div>
          <div>
            <div style={{ color: 'var(--nt98-ui-muted)' }}>LIVE E2EE / RTT</div>
            <strong style={{ color: 'var(--nt98-status-accent)' }}>
              {mediaEncryptionMode() === 'sframe-e2ee' ? 'SFRAME RFC 9605' : 'DTLS-SRTP'} •{' '}
              {liveScreenStats().active
                ? `${liveScreenStats().measuredFps.toFixed(0)} FPS LIVE`
                : webrtcCallTelemetry()?.avgRttMs
                  ? `${webrtcCallTelemetry()!.avgRttMs.toFixed(0)} ms RTT`
                  : `${mediaTelemetry().encoder_backend.slice(0, 22)}`}
            </strong>
          </div>
        </div>
      </div>

      {/* ==================================================================
          2. 1-CLICK BROADCAST PROFILES & SAVED CUSTOM PRESETS
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          Broadcast Profiles &amp; Personal Saved Presets
        </div>

        <div
          style={{
            display: 'grid',
            'grid-template-columns': isMobileViewport()
              ? '1fr'
              : 'repeat(auto-fit, minmax(230px, 1fr))',
            gap: '8px',
          }}
        >
          <For each={BUILT_IN_STREAMING_PROFILES}>
            {(prof) => {
              const isSelected = () => streamingStudioPrefs().activePresetId === prof.id;
              return (
                <button
                  type="button"
                  data-testid={`nt98-stream-profile-${prof.id}`}
                  aria-pressed={isSelected()}
                  class={`win98-btn ${isSelected() ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    'align-items': 'flex-start',
                    'text-align': 'left',
                    padding: '8px 10px',
                    gap: '4px',
                    'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : '66px',
                    'white-space': 'normal',
                  }}
                  onClick={() => {
                    applyStreamingStudioPreset(prof.id);
                    void applyUncappedScreenShare(screenShareConfig());
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      width: '100%',
                      gap: '6px',
                    }}
                  >
                    <strong style={{ 'font-size': '12px', color: 'var(--nt98-ui-text)' }}>
                      {prof.label}
                    </strong>
                    <span
                      style={{
                        'font-size': '10px',
                        padding: '1px 5px',
                        border: '1px solid var(--nt98-ui-bevel-hi)',
                        color: isSelected() ? 'var(--nt98-status-accent)' : 'var(--nt98-ui-muted)',
                      }}
                    >
                      {prof.badge}
                    </span>
                  </div>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'line-height': '1.3' }}>
                    {prof.summary}
                  </span>
                </button>
              );
            }}
          </For>
        </div>

        {/* Custom Saved Presets Row */}
        <div
          style={{
            display: 'flex',
            'flex-direction': isMobileViewport() ? 'column' : 'row',
            'align-items': isMobileViewport() ? 'stretch' : 'center',
            gap: MOBILE_TOUCH_GAP,
            'padding-top': '4px',
          }}
        >
          <input
            type="text"
            aria-label="Custom Streaming Preset Name"
            data-testid="nt98-custom-preset-name"
            class="nt98-input"
            style={
              isMobileViewport()
                ? { 'min-height': MOBILE_TOUCH_MIN, 'font-size': '14px' }
                : { flex: '1', 'font-size': '0.78rem', padding: '5px 8px' }
            }
            maxLength={36}
            placeholder="Save current setup as preset (e.g. Mac->Phone 1080p60 HDR)..."
            value={customPresetName()}
            onInput={(e) => setCustomPresetName(e.currentTarget.value)}
          />
          <button
            type="button"
            data-testid="nt98-save-custom-preset-btn"
            class="win98-btn win98-btn-green"
            style={mobileChipBtnStyle()}
            onClick={handleSaveCustomPreset}
          >
            <Nt98Icon name="plus" />
            <span>Save Custom Preset</span>
          </button>
        </div>

        <Show when={streamingStudioPrefs().customPresets.length > 0}>
          <div class="nt98-chip-row" style={mobileChipRowStyle()}>
            <For each={streamingStudioPrefs().customPresets}>
              {(cp) => {
                const active = () => streamingStudioPrefs().activePresetId === cp.id;
                return (
                  <div style={{ display: 'inline-flex', 'align-items': 'stretch', gap: '2px' }}>
                    <button
                      type="button"
                      class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                      style={mobileChipBtnStyle()}
                      onClick={() => {
                        applyStreamingStudioPreset(cp.id);
                        void applyUncappedScreenShare(screenShareConfig());
                      }}
                    >
                      <span>
                        {cp.name} ({cp.screenConfig.width}×{cp.screenConfig.height}@
                        {cp.screenConfig.fps})
                      </span>
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-danger"
                      aria-label={`Delete preset ${cp.name}`}
                      style={
                        isMobileViewport()
                          ? { 'min-height': MOBILE_TOUCH_MIN, 'min-width': MOBILE_TOUCH_MIN }
                          : { padding: '0 7px' }
                      }
                      onClick={() => deleteCustomStreamingPreset(cp.id)}
                    >
                      <Nt98Icon name="x" />
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>

      {/* ==================================================================
          3. GEOMETRY, CUSTOM RESOLUTION & FRAME RATE SLIDERS (15-240+ FPS)
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          Resolution Geometry, Frame Rate Slider &amp; VRR Sync
        </div>

        <div>
          <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
            Standard &amp; Ultrawide Resolution Presets
          </div>
          <div class="nt98-chip-row" style={mobileChipRowStyle()}>
            <For each={NT98_SCREEN_RES_PRESETS}>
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
                      const pixels = preset.w * preset.h;
                      const suggestedTarget =
                        pixels >= 3840 * 2160
                          ? Math.max(screenShareConfig().target_bitrate_kbps, 35_000)
                          : pixels >= 2560 * 1440
                            ? Math.max(screenShareConfig().target_bitrate_kbps, 22_000)
                            : pixels >= 1920 * 1080
                              ? Math.max(screenShareConfig().target_bitrate_kbps, 15_000)
                              : screenShareConfig().target_bitrate_kbps;
                      commitScreenPatch({
                        width: preset.w,
                        height: preset.h,
                        target_bitrate_kbps: suggestedTarget,
                        max_bitrate_kbps: Math.max(
                          screenShareConfig().max_bitrate_kbps,
                          Math.round(suggestedTarget * 1.6),
                        ),
                      });
                    }}
                  >
                    {preset.label} ({preset.sub})
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        {/* Custom WxH Inputs */}
        <div
          style={{
            display: 'flex',
            'flex-direction': isMobileViewport() ? 'column' : 'row',
            'align-items': isMobileViewport() ? 'stretch' : 'center',
            gap: MOBILE_TOUCH_GAP,
            'flex-wrap': 'wrap',
          }}
        >
          <span style={{ 'font-size': '12px', color: 'var(--nt98-ui-muted)' }}>
            Custom Geometry (320×240 – 7680×4320):
          </span>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
            <input
              type="number"
              aria-label="Custom Stream Width"
              class="nt98-input"
              style={{
                width: '92px',
                'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                'font-size': isMobileViewport() ? '14px' : '0.78rem',
                padding: '4px 6px',
              }}
              min={320}
              max={7680}
              step={2}
              value={customWidthDraft()}
              onInput={(e) => setCustomWidthDraft(e.currentTarget.value)}
            />
            <span style={{ color: 'var(--nt98-ui-muted)' }}>×</span>
            <input
              type="number"
              aria-label="Custom Stream Height"
              class="nt98-input"
              style={{
                width: '92px',
                'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                'font-size': isMobileViewport() ? '14px' : '0.78rem',
                padding: '4px 6px',
              }}
              min={240}
              max={4320}
              step={2}
              value={customHeightDraft()}
              onInput={(e) => setCustomHeightDraft(e.currentTarget.value)}
            />
            <button
              type="button"
              class="win98-btn"
              style={mobileChipBtnStyle()}
              onClick={handleApplyCustomGeometry}
            >
              Apply W×H
            </button>
          </div>
        </div>

        {/* Frame Rate Quick Chips + Fine Slider + VRR */}
        <div class="nt98-chip-row" style={mobileChipRowStyle()}>
          <For each={QUICK_FPS_CHIPS}>
            {(fps) => (
              <button
                type="button"
                class={`win98-btn ${!screenShareConfig().uncapped_vrr && screenShareConfig().fps === fps ? 'win98-btn-green is-active' : ''}`}
                style={mobileChipBtnStyle()}
                onClick={() => commitScreenPatch({ fps, uncapped_vrr: false })}
              >
                {fps} FPS
              </button>
            )}
          </For>
          <button
            type="button"
            aria-pressed={screenShareConfig().uncapped_vrr}
            class={`win98-btn ${screenShareConfig().uncapped_vrr ? 'win98-btn-amber is-active' : ''}`}
            style={mobileChipBtnStyle()}
            onClick={() =>
              commitScreenPatch({
                uncapped_vrr: !screenShareConfig().uncapped_vrr,
                fps: !screenShareConfig().uncapped_vrr
                  ? Math.max(screenShareConfig().fps, 120)
                  : screenShareConfig().fps,
              })
            }
          >
            Uncapped VRR Sync: {screenShareConfig().uncapped_vrr ? 'ON (120–240Hz+)' : 'OFF'}
          </button>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Fine Frame Rate Target:</span>
          <input
            type="range"
            aria-label="Fine Frame Rate Slider"
            data-testid="nt98-studio-fps-slider"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={15}
            max={240}
            step={5}
            value={Math.min(240, screenShareConfig().fps)}
            onInput={(e) =>
              commitScreenPatch({
                fps: Number(e.currentTarget.value),
                uncapped_vrr: false,
              })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent)' }}>
            {screenShareConfig().fps} FPS
          </strong>
        </div>
      </div>

      {/* ==================================================================
          4. HDR, COLOR GAMUT, CHROMA 4:4:4 & STAGE VISUAL TUNING
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          HDR Dynamic Range, Color Space, Chroma &amp; Visual Sliders
        </div>

        <div>
          <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
            HDR &amp; Transfer Function Mode
          </div>
          <div class="nt98-chip-row" style={mobileChipRowStyle()}>
            {(
              [
                {
                  id: 'sdr',
                  label: 'SDR (8-bit Rec.709)',
                  tip: 'Universal 8-bit standard dynamic range with zero tone-mapping overhead.',
                },
                {
                  id: 'hdr10',
                  label: 'HDR10 (10-bit PQ Rec.2020)',
                  tip: 'SMPTE ST 2084 PQ 10-bit Wide Color Gamut for HDR games and cinema panels.',
                },
                {
                  id: 'hlg',
                  label: 'HLG (10-bit Hybrid Log-Gamma)',
                  tip: 'Broadcast HDR transfer curve natively backwards-compatible with SDR displays.',
                },
                {
                  id: 'auto',
                  label: 'Auto Display EDR / HDR',
                  tip: 'Automatically activates Wide-Gamut P3 / HDR when your monitor advertises EDR/HDR.',
                },
              ] as ReadonlyArray<{ id: StreamingHdrMode; label: string; tip: string }>
            ).map((opt) => (
              <button
                type="button"
                data-testid={`nt98-hdr-mode-${opt.id}`}
                aria-pressed={streamingStudioPrefs().hdrMode === opt.id}
                class={`win98-btn ${streamingStudioPrefs().hdrMode === opt.id ? 'win98-btn-green is-active' : ''}`}
                style={mobileChipBtnStyle()}
                onClick={() =>
                  updateStreamingStudioPrefs({
                    hdrMode: opt.id,
                    bitDepth: opt.id === 'hdr10' || opt.id === 'hlg' ? 10 : 8,
                    colorGamut:
                      opt.id === 'hdr10' || opt.id === 'hlg'
                        ? 'rec2020'
                        : opt.id === 'auto'
                          ? 'display-p3'
                          : 'rec709',
                  })
                }
                data-tip-title={opt.label}
                data-tip={opt.tip}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Color Gamut + Chroma 4:4:4 + SDR Tone-Mapping */}
        <div
          style={{
            display: 'grid',
            'grid-template-columns': isMobileViewport() ? '1fr' : '1fr 1fr',
            gap: '10px',
          }}
        >
          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              Color Primaries &amp; Chroma Subsampling
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'rec709', label: 'Rec.709' },
                  { id: 'display-p3', label: 'Display-P3' },
                  { id: 'rec2020', label: 'Rec.2020' },
                ] as ReadonlyArray<{ id: StreamingColorGamut; label: string }>
              ).map((g) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().colorGamut === g.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ colorGamut: g.id })}
                >
                  {g.label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={screenShareConfig().chroma_444}
                class={`win98-btn ${screenShareConfig().chroma_444 ? 'win98-btn-amber is-active' : ''}`}
                style={mobileChipBtnStyle()}
                onClick={() =>
                  commitScreenPatch({ chroma_444: !screenShareConfig().chroma_444 })
                }
              >
                Chroma: {screenShareConfig().chroma_444 ? 'YUV 4:4:4 (Crisp IDE)' : 'YUV 4:2:0 (Max HW FPS)'}
              </button>
            </div>
          </div>

          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              SDR Viewer Fallback Tone-Mapping
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'aces', label: 'ACES Filmic' },
                  { id: 'reinhard', label: 'Reinhard' },
                  { id: 'hable', label: 'Hable' },
                  { id: 'clip', label: 'Hard Clip' },
                ] as ReadonlyArray<{ id: StreamingToneMapPolicy; label: string }>
              ).map((tm) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().sdrToneMapPolicy === tm.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ sdrToneMapPolicy: tm.id })}
                >
                  {tm.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Stage Contrast / Saturation / Crispness Sliders */}
        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Stage Contrast:</span>
          <input
            type="range"
            aria-label="Stage Contrast Percentage"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={60}
            max={150}
            step={5}
            value={streamingStudioPrefs().stageContrastPct}
            onInput={(e) =>
              updateStreamingStudioPrefs({ stageContrastPct: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().stageContrastPct}%
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Color Saturation:</span>
          <input
            type="range"
            aria-label="Stage Color Saturation Percentage"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={50}
            max={170}
            step={5}
            value={streamingStudioPrefs().stageSaturationPct}
            onInput={(e) =>
              updateStreamingStudioPrefs({ stageSaturationPct: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().stageSaturationPct}%
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Text &amp; Edge Crispness:</span>
          <input
            type="range"
            aria-label="Stage Edge Crispness Percentage"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={100}
            step={5}
            value={streamingStudioPrefs().stageSharpnessPct}
            onInput={(e) =>
              updateStreamingStudioPrefs({ stageSharpnessPct: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().stageSharpnessPct}%
          </strong>
        </div>
      </div>

      {/* ==================================================================
          5. STREAMING LIMITS, RATE CONTROL & "WHAT YOUR LIMITS ENTAIL"
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          Streaming Limits, Rate Control &amp; What Your Limits Entail
        </div>

        {/* Target, Peak, Min Bitrate Sliders */}
        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Target Video Bitrate:</span>
          <input
            type="range"
            aria-label="Screen Share Video Bitrate"
            data-testid="nt98-studio-target-bitrate"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={1000}
            max={100000}
            step={1000}
            value={screenShareConfig().target_bitrate_kbps}
            onInput={(e) => {
              const targetKbps = Number(e.currentTarget.value);
              commitScreenPatch({
                target_bitrate_kbps: targetKbps,
                max_bitrate_kbps: Math.max(targetKbps, screenShareConfig().max_bitrate_kbps),
              });
            }}
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent)' }}>
            {(screenShareConfig().target_bitrate_kbps / 1000).toFixed(1)} Mbps
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Peak VBV Burst Ceiling:</span>
          <input
            type="range"
            aria-label="Peak Video Bitrate Ceiling"
            data-testid="nt98-studio-peak-bitrate"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={2000}
            max={150000}
            step={1000}
            disabled={streamingStudioPrefs().rateControlMode === 'cbr'}
            value={
              streamingStudioPrefs().rateControlMode === 'cbr'
                ? screenShareConfig().target_bitrate_kbps
                : screenShareConfig().max_bitrate_kbps
            }
            onInput={(e) => {
              const peakKbps = Math.max(
                screenShareConfig().target_bitrate_kbps,
                Number(e.currentTarget.value),
              );
              commitScreenPatch({ max_bitrate_kbps: peakKbps });
            }}
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {(
              (streamingStudioPrefs().rateControlMode === 'cbr'
                ? screenShareConfig().target_bitrate_kbps
                : screenShareConfig().max_bitrate_kbps) / 1000
            ).toFixed(1)}{' '}
            Mbps
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Minimum Congestion Floor:</span>
          <input
            type="range"
            aria-label="Minimum Congestion Bitrate Floor"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={500}
            max={40000}
            step={500}
            disabled={streamingStudioPrefs().rateControlMode === 'cbr'}
            value={Math.min(
              screenShareConfig().target_bitrate_kbps,
              streamingStudioPrefs().minBitrateKbps,
            )}
            onInput={(e) =>
              updateStreamingStudioPrefs({
                minBitrateKbps: Math.min(
                  screenShareConfig().target_bitrate_kbps,
                  Number(e.currentTarget.value),
                ),
              })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {(
              Math.min(
                screenShareConfig().target_bitrate_kbps,
                streamingStudioPrefs().minBitrateKbps,
              ) / 1000
            ).toFixed(1)}{' '}
            Mbps
          </strong>
        </div>

        {/* Hard Upload Cap & Hourly Data Cap Sliders */}
        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Hard Upload Ceiling:</span>
          <input
            type="range"
            aria-label="Hard Session Upload Cap Mbps"
            data-testid="nt98-studio-hard-upload-cap"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={120}
            step={2}
            value={streamingStudioPrefs().hardUploadCapMbps}
            onInput={(e) =>
              updateStreamingStudioPrefs({ hardUploadCapMbps: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().hardUploadCapMbps === 0
              ? 'UNCAPPED'
              : `${streamingStudioPrefs().hardUploadCapMbps} Mbps`}
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Hourly Data Budget:</span>
          <input
            type="range"
            aria-label="Hourly Data Budget GB per Hour"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={60}
            step={1}
            value={streamingStudioPrefs().hourlyDataCapGb}
            onInput={(e) =>
              updateStreamingStudioPrefs({ hourlyDataCapGb: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().hourlyDataCapGb === 0
              ? 'UNLIMITED'
              : `${streamingStudioPrefs().hourlyDataCapGb} GB/hr`}
          </strong>
        </div>

        {/* Rate Control + Congestion Degradation Policy */}
        <div
          style={{
            display: 'grid',
            'grid-template-columns': isMobileViewport() ? '1fr' : '1fr 1fr',
            gap: '10px',
          }}
        >
          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              Rate Control Discipline
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'capped-vbr', label: 'Capped VBR (2-Frame VBV)' },
                  { id: 'low-latency-vbr', label: 'Low-Latency VBR' },
                  { id: 'cbr', label: 'Strict CBR' },
                ] as ReadonlyArray<{ id: StreamingRateControlMode; label: string }>
              ).map((rc) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().rateControlMode === rc.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ rateControlMode: rc.id })}
                >
                  {rc.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              Under Network Congestion, Protect First:
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'maintain-framerate', label: 'Lock 60+ FPS' },
                  { id: 'maintain-resolution', label: 'Lock Pixel Sharpness' },
                  { id: 'balanced', label: 'Balanced' },
                ] as ReadonlyArray<{ id: StreamingDegradationPolicy; label: string }>
              ).map((dp) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().degradationPolicy === dp.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ degradationPolicy: dp.id })}
                >
                  {dp.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Opt-In Legacy 720p30 Hardware Cap (Default OFF!) */}
        <div class="nt98-chip-row" style={mobileChipRowStyle()}>
          <button
            type="button"
            data-testid="nt98-eco-downscale-cap-toggle"
            aria-pressed={streamingStudioPrefs().ecoDownscaleCapEnabled}
            class={`win98-btn ${streamingStudioPrefs().ecoDownscaleCapEnabled ? 'win98-btn-amber is-active' : ''}`}
            style={mobileChipBtnStyle()}
            onClick={() => {
              const nextVal = !streamingStudioPrefs().ecoDownscaleCapEnabled;
              updateStreamingStudioPrefs({ ecoDownscaleCapEnabled: nextVal });
              void applyUncappedScreenShare(screenShareConfig());
            }}
          >
            Legacy 720p30 Hardware Capture Cap:{' '}
            {streamingStudioPrefs().ecoDownscaleCapEnabled
              ? 'ON (Clamped to 720p30)'
              : 'OFF (Full 1080p60 / 4K Unclamped)'}
          </button>
        </div>

        {/* INTERACTIVE "WHAT THESE LIMITS ENTAIL" IMPACT BREAKDOWN LEDGER */}
        <div
          data-testid="nt98-streaming-entailment-ledger"
          class="win98-inset-panel"
          style={{
            padding: '10px',
            'background-color': '#060806',
            border: '1px solid var(--nt98-ui-bevel-hi)',
            display: 'flex',
            'flex-direction': 'column',
            gap: '8px',
          }}
        >
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '8px',
              'flex-wrap': 'wrap',
              'border-bottom': '1px solid #1e1e1e',
              'padding-bottom': '6px',
            }}
          >
            <strong style={{ 'font-size': '11px', color: 'var(--nt98-status-accent)' }}>
              WHAT YOUR CURRENT LIMITS ENTAIL (REAL-TIME IMPACT ANALYSIS)
            </strong>
            <span
              style={{
                'font-size': '11px',
                'font-weight': '700',
                color: bppTierBadgeColor(),
              }}
            >
              {impact().bitsPerPixel.toFixed(3)} BPP • {impact().bppQualityTier.toUpperCase()} FIDELITY
            </span>
          </div>

          <div
            style={{
              display: 'grid',
              'grid-template-columns': isMobileViewport()
                ? '1fr 1fr'
                : 'repeat(4, minmax(0, 1fr))',
              gap: '8px',
              'font-size': '11px',
            }}
          >
            <div>
              <div style={{ color: 'var(--nt98-ui-muted)' }}>SUSTAINED UPLOAD</div>
              <strong style={{ color: 'var(--nt98-ui-text)' }}>
                {impact().sustainedUploadMbpsWithAudio} Mbps (incl. Audio+E2EE)
              </strong>
            </div>
            <div>
              <div style={{ color: 'var(--nt98-ui-muted)' }}>PEAK VBV BURST</div>
              <strong style={{ color: 'var(--nt98-ui-text)' }}>
                {impact().effectivePeakMbps} Mbps{' '}
                {impact().clampedByHardUploadCap ? '[CAPPED]' : ''}
              </strong>
            </div>
            <div>
              <div style={{ color: 'var(--nt98-ui-muted)' }}>RECOMMENDED ISP UPLOAD</div>
              <strong style={{ color: 'var(--nt98-status-accent)' }}>
                &gt;= {impact().recommendedIspUploadMbps} Mbps (1.25× Headroom)
              </strong>
            </div>
            <div>
              <div style={{ color: 'var(--nt98-ui-muted)' }}>DATA CONSUMPTION</div>
              <strong style={{ color: 'var(--nt98-ui-text)' }}>
                ~{impact().estimatedGbPerHour} GB / hour
                {impact().hourlyCapReachedInMinutes !== null
                  ? ` (Budget = ${impact().hourlyCapReachedInMinutes}m)`
                  : ''}
              </strong>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '4px',
              'font-size': '11px',
              color: 'var(--nt98-ui-muted)',
              'line-height': '1.38',
            }}
          >
            <div>
              <strong style={{ color: 'var(--nt98-ui-text)' }}>• Congestion Behavior:</strong>{' '}
              {impact().congestionBehaviorNote}
            </div>
            <div>
              <strong
                style={{
                  color: impact().hdr10Ready
                    ? 'var(--nt98-ui-text)'
                    : 'var(--nt98-status-warn)',
                }}
              >
                • HDR &amp; Color Pipeline:
              </strong>{' '}
              {impact().hdrEntailmentNote}
            </div>
            <div>
              <strong style={{ color: 'var(--nt98-ui-text)' }}>• Transport &amp; Zero-Trust Relay:</strong>{' '}
              Direct P2P UDP transmits 100% uncapped up to {impact().effectivePeakMbps} Mbps; when
              strict symmetric NAT triggers Cloudflare Anycast TURN fallback, keeping peak &lt;= 35 Mbps
              avoids ISP UDP policer drops while remaining end-to-end SFrame encrypted.
            </div>
            <Show when={impact().ecoCapWarning}>
              {(warn) => (
                <div style={{ color: 'var(--nt98-status-warn)', 'font-weight': '700' }}>
                  • {warn()}
                </div>
              )}
            </Show>
          </div>
        </div>
      </div>

      {/* ==================================================================
          6. HARDWARE ENCODER, LATENCY BUFFER & PERCEPTUAL STATIC SAVER
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          Hardware Silicon Encoder, Playout Latency &amp; Static-Screen Saver
        </div>

        {/* Codec Priority */}
        <div class="nt98-chip-row" style={mobileChipRowStyle()}>
          {(
            [
              {
                id: 'Av1Hw',
                label: 'AV1 (Hardware)',
                tip: '40% higher detail per megabit on Apple M3/M4, RTX 40/50, RX 7000+, Intel Arc, Tensor/Snapdragon.',
              },
              {
                id: 'HevcHw',
                label: 'HEVC / H.265 (Hardware)',
                tip: 'Lowest decode latency & 10-bit HDR10 hardware support on Apple VideoToolbox, NVENC, AMF, MediaCodec.',
              },
              {
                id: 'Vp9Hw',
                label: 'VP9 (Hardware)',
                tip: 'Broad WebRTC & 10-bit Profile 2 compatibility across Windows, Linux VAAPI, macOS, and Android.',
              },
            ] as ReadonlyArray<{ id: VideoCodecHw; label: string; tip: string }>
          ).map((enc) => (
            <button
              type="button"
              class={`win98-btn ${screenShareConfig().codec === enc.id ? 'win98-btn-green is-active' : ''}`}
              style={mobileChipBtnStyle()}
              onClick={() => commitScreenPatch({ codec: enc.id })}
              data-tip-title={enc.label}
              data-tip={enc.tip}
            >
              {enc.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={screenShareConfig().zero_copy_gpu_capture}
            class={`win98-btn ${screenShareConfig().zero_copy_gpu_capture ? 'win98-btn-green is-active' : ''}`}
            style={mobileChipBtnStyle()}
            onClick={() =>
              commitScreenPatch({
                zero_copy_gpu_capture: !screenShareConfig().zero_copy_gpu_capture,
              })
            }
          >
            Zero-Copy GPU Surface: {screenShareConfig().zero_copy_gpu_capture ? 'ON' : 'STAGING'}
          </button>
        </div>

        {/* Keyframe GOP Interval & Receiver Playout Delay Sliders */}
        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Keyframe (GOP) Interval:</span>
          <input
            type="range"
            aria-label="Keyframe GOP Interval Seconds"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={500}
            max={10000}
            step={500}
            value={screenShareConfig().keyframe_interval_ms}
            onInput={(e) =>
              commitScreenPatch({ keyframe_interval_ms: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {(screenShareConfig().keyframe_interval_ms / 1000).toFixed(1)} s
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Receiver Playout Latency:</span>
          <input
            type="range"
            aria-label="Receiver Playout Latency Buffer Milliseconds"
            data-testid="nt98-studio-playout-delay"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={250}
            step={5}
            value={streamingStudioPrefs().receiverPlayoutDelayMs}
            onInput={(e) =>
              updateStreamingStudioPrefs({
                receiverPlayoutDelayMs: Number(e.currentTarget.value),
              })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent)' }}>
            {streamingStudioPrefs().receiverPlayoutDelayMs === 0
              ? '0 ms (Instant)'
              : `${streamingStudioPrefs().receiverPlayoutDelayMs} ms`}
          </strong>
        </div>

        {/* Temporal SVC & Content Hint */}
        <div
          style={{
            display: 'grid',
            'grid-template-columns': isMobileViewport() ? '1fr' : '1fr 1fr',
            gap: '10px',
          }}
        >
          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              Temporal SVC Scalability Layers
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'auto', label: 'Auto' },
                  { id: 'L1T3', label: 'L1T3 (3-Layer)' },
                  { id: 'L1T2', label: 'L1T2 (2-Layer)' },
                  { id: 'off', label: 'Off (1-Layer)' },
                ] as ReadonlyArray<{ id: StreamingSvcMode; label: string }>
              ).map((svc) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().svcMode === svc.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ svcMode: svc.id })}
                >
                  {svc.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-bottom': '5px' }}>
              Content Optimization Hint
            </div>
            <div class="nt98-chip-row" style={mobileChipRowStyle()}>
              {(
                [
                  { id: 'auto', label: 'Auto' },
                  { id: 'motion', label: 'Fast Motion / Games' },
                  { id: 'text', label: 'Crisp Text / Code' },
                ] as ReadonlyArray<{ id: StreamingContentHint; label: string }>
              ).map((ch) => (
                <button
                  type="button"
                  class={`win98-btn ${streamingStudioPrefs().contentHint === ch.id ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => updateStreamingStudioPrefs({ contentHint: ch.id })}
                >
                  {ch.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Perceptual Static-Frame Bandwidth Saver */}
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '8px',
            'flex-wrap': 'wrap',
            'padding-top': '4px',
          }}
        >
          <button
            type="button"
            aria-pressed={streamingStudioPrefs().staticSaverEnabled}
            class={`win98-btn ${streamingStudioPrefs().staticSaverEnabled ? 'win98-btn-green is-active' : ''}`}
            style={mobileChipBtnStyle()}
            onClick={() =>
              updateStreamingStudioPrefs({
                staticSaverEnabled: !streamingStudioPrefs().staticSaverEnabled,
              })
            }
          >
            Perceptual Static-Frame Saver (100% Native 4K Sharpness, &lt;5ms Snap-Back):{' '}
            {streamingStudioPrefs().staticSaverEnabled ? 'ON' : 'OFF'}
          </button>
        </div>

        <Show when={streamingStudioPrefs().staticSaverEnabled}>
          <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
            <span style={{ color: 'var(--nt98-ui-text)' }}>Motionless Reading FPS:</span>
            <input
              type="range"
              aria-label="Static Screen Pacing FPS"
              class="nt98-range"
              style={mobileRangeStyle()}
              min={5}
              max={30}
              step={1}
              value={streamingStudioPrefs().staticSaverFps}
              onInput={(e) =>
                updateStreamingStudioPrefs({ staticSaverFps: Number(e.currentTarget.value) })
              }
            />
            <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
              {streamingStudioPrefs().staticSaverFps} FPS
            </strong>
          </div>

          <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
            <span style={{ color: 'var(--nt98-ui-text)' }}>Static Bitrate Allocation:</span>
            <input
              type="range"
              aria-label="Static Screen Bitrate Percentage"
              class="nt98-range"
              style={mobileRangeStyle()}
              min={20}
              max={85}
              step={5}
              value={streamingStudioPrefs().staticSaverBitratePct}
              onInput={(e) =>
                updateStreamingStudioPrefs({
                  staticSaverBitratePct: Number(e.currentTarget.value),
                })
              }
            />
            <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
              {streamingStudioPrefs().staticSaverBitratePct}% (-
              {100 - streamingStudioPrefs().staticSaverBitratePct}% Saved)
            </strong>
          </div>
        </Show>
      </div>

      {/* ==================================================================
          7. CAPTURE ENGINE, GAME SOUNDSHARE & AUDIO MIX STUDIO
         ================================================================== */}
      <div class="nt98-fieldset" style={sectionStyle}>
        <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
          Capture Engine, Isolated Game Soundshare &amp; Audio Mix Studio
        </div>

        <div
          style={{
            display: 'flex',
            'flex-direction': isMobileViewport() ? 'column' : 'row',
            'align-items': isMobileViewport() ? 'stretch' : 'center',
            gap: MOBILE_TOUCH_GAP,
            'flex-wrap': 'wrap',
          }}
        >
          <label
            for="nt98-studio-capture-backend"
            style={{ 'font-size': '12px', color: 'var(--nt98-ui-text)' }}
          >
            Capture Engine:
          </label>
          <select
            id="nt98-studio-capture-backend"
            class="nt98-select"
            style={mobileSelectStyle()}
            value={captureBackend()}
            onChange={(e) => {
              const mode = e.currentTarget.value as CaptureBackendChoice;
              setCaptureBackend(mode);
              setPreferredNativeCaptureSelection({ captureBackend: mode });
              commitScreenPatch({ captureBackend: mode });
            }}
          >
            <option value="auto">
              Auto (Hybrid Zero-Copy GPU Video + Native Isolated Stereo Audio)
            </option>
            <option value="native_daemon">
              Native OS Window / Display Daemon (Per-Window PID + Tile-Delta)
            </option>
            <option value="webview_display_media">
              OS Display Picker Only (WebView getDisplayMedia)
            </option>
          </select>
        </div>

        <Show when={captureBackend() !== 'webview_display_media'}>
          <div
            style={{
              display: 'flex',
              'flex-direction': isMobileViewport() ? 'column' : 'row',
              'align-items': isMobileViewport() ? 'stretch' : 'center',
              gap: MOBILE_TOUCH_GAP,
              'flex-wrap': 'wrap',
            }}
          >
            <label
              for="nt98-studio-native-target"
              style={{ 'font-size': '12px', color: 'var(--nt98-ui-text)' }}
            >
              Target Display / App Window:
            </label>
            <select
              id="nt98-studio-native-target"
              class="nt98-select"
              style={mobileSelectStyle()}
              value={nativeTargetId()}
              onChange={(e) => {
                const tid = e.currentTarget.value;
                setNativeTargetId(tid);
                const hit = nativeTargets().find((t) => t.id === tid);
                const pid = hit?.kind === 'window' && hit.pid ? hit.pid : null;
                setPreferredNativeCaptureSelection({
                  nativeTargetId: tid || null,
                  audioTargetPid: pid,
                });
                commitScreenPatch({ nativeTargetId: tid, audioTargetPid: pid });
              }}
            >
              <option value="">
                {captureBackend() === 'auto'
                  ? 'OS Zero-Copy Picker + System/App Stereo Audio (Recommended 60–240fps)'
                  : 'Primary OS Display'}
              </option>
              <For each={nativeTargets()}>
                {(t) => (
                  <option value={t.id}>
                    [{t.kind.toUpperCase()}] {t.title}
                    {t.width && t.height ? ` (${t.width}×${t.height})` : ''}
                    {t.pid ? ` • PID ${t.pid}` : ''}
                  </option>
                )}
              </For>
            </select>
            <button
              type="button"
              class="win98-btn"
              style={mobileChipBtnStyle()}
              disabled={loadingTargets()}
              onClick={() => void refreshCaptureTargets()}
            >
              <Nt98Icon name="rotate" />
              <span>{loadingTargets() ? 'Scanning...' : 'Refresh Windows'}</span>
            </button>
          </div>
        </Show>

        {/* System / Game Audio Toggle + Opus Frame Duration */}
        <div class="nt98-chip-row" style={mobileChipRowStyle()}>
          <button
            type="button"
            class={`win98-btn ${systemAudioEnabled() ? 'win98-btn-green is-active' : ''}`}
            aria-pressed={systemAudioEnabled()}
            style={mobileChipBtnStyle()}
            onClick={handleToggleSystemAudio}
          >
            <Nt98Icon name={systemAudioEnabled() ? 'speaker' : 'speaker-off'} />
            <span>Share System/Game Audio: {systemAudioEnabled() ? 'ON' : 'OFF'}</span>
          </button>

          <For each={[5, 10, 20] as const}>
            {(ms) => (
              <button
                type="button"
                class={`win98-btn ${screenShareConfig().opus.frame_duration_ms === ms ? 'win98-btn-green is-active' : ''}`}
                style={mobileChipBtnStyle()}
                onClick={() =>
                  commitScreenPatch({
                    opus: { ...screenShareConfig().opus, frame_duration_ms: ms },
                  })
                }
              >
                Opus Frame: {ms} ms
              </button>
            )}
          </For>

          <button
            type="button"
            aria-pressed={screenShareConfig().opus.fec_enabled}
            class={`win98-btn ${screenShareConfig().opus.fec_enabled ? 'win98-btn-green is-active' : ''}`}
            style={mobileChipBtnStyle()}
            onClick={() =>
              commitScreenPatch({
                opus: {
                  ...screenShareConfig().opus,
                  fec_enabled: !screenShareConfig().opus.fec_enabled,
                },
              })
            }
          >
            Audio Packet-Loss FEC: {screenShareConfig().opus.fec_enabled ? 'ON' : 'OFF'}
          </button>
        </div>

        {/* Independent Soundshare Stereo Opus Bitrate + Mix + Voice Ducking Sliders */}
        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Soundshare Stereo Bitrate:</span>
          <input
            type="range"
            aria-label="Soundshare Stereo Opus Bitrate Kbps"
            data-testid="nt98-studio-soundshare-bitrate"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={64}
            max={510}
            step={16}
            value={streamingStudioPrefs().soundshareOpusBitrateKbps}
            onInput={(e) => {
              const kbps = Math.min(510, Number(e.currentTarget.value));
              updateStreamingStudioPrefs({ soundshareOpusBitrateKbps: kbps });
              commitScreenPatch({
                opus: { ...screenShareConfig().opus, bitrate_bps: kbps * 1_000 },
              });
            }}
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent)' }}>
            {streamingStudioPrefs().soundshareOpusBitrateKbps} kbps
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Incoming Stream Audio Mix:</span>
          <input
            type="range"
            aria-label="Incoming Stream Audio Mix Volume"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={200}
            step={5}
            value={streamingStudioPrefs().soundshareMixVolumePct}
            onInput={(e) =>
              updateStreamingStudioPrefs({
                soundshareMixVolumePct: Number(e.currentTarget.value),
              })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().soundshareMixVolumePct}%
          </strong>
        </div>

        <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
          <span style={{ color: 'var(--nt98-ui-text)' }}>Auto-Duck Stream When Peers Talk:</span>
          <input
            type="range"
            aria-label="Auto Duck Stream Audio Percentage"
            class="nt98-range"
            style={mobileRangeStyle()}
            min={0}
            max={80}
            step={5}
            value={streamingStudioPrefs().voiceDuckingPct}
            onInput={(e) =>
              updateStreamingStudioPrefs({ voiceDuckingPct: Number(e.currentTarget.value) })
            }
          />
          <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
            {streamingStudioPrefs().voiceDuckingPct === 0
              ? 'OFF (0%)'
              : `-${streamingStudioPrefs().voiceDuckingPct}%`}
          </strong>
        </div>

        <Show when={!canCaptureSystemAudio()}>
          <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
            Browser preview note: run inside the native AGORA98 desktop/Android app for CoreAudio,
            WASAPI, PipeWire, and Android AudioPlaybackCapture self-excluded stereo loopback.
          </div>
        </Show>

        <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
          Host Hardware Capabilities: <strong style={{ color: 'var(--nt98-ui-text)' }}>{platformMediaCaps().os_name}</strong> •{' '}
          {platformMediaCaps().zero_copy_capture_api} • {platformMediaCaps().audio_loopback_api}
        </div>
      </div>
    </div>
  );
};
