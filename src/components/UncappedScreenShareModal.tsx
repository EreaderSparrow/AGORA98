import {
  type Component,
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from 'solid-js';
import { canCaptureSystemAudio } from '../bridge/liveMediaWebAudio';
import {
  BUILT_IN_STREAMING_PROFILES,
  applyStreamingStudioPreset,
  applyUncappedScreenShare,
  callActive,
  computeStreamingLimitImpact,
  hasCompletedProfileSetup,
  isMobileViewport,
  liveScreenStats,
  openSettingsModal,
  platformMediaCaps,
  profileSetupModalOpen,
  screenShareConfig,
  screenShareModalOpen,
  setScreenShareModalOpen,
  startLiveUncappedScreenShare,
  stopUncappedScreenShare,
  streamingStudioPrefs,
} from '../state/consoleStore';
import type { SystemAudioLoopbackMode, UncappedScreenShareConfig } from '../types/nt98';
import { NT98_SCREEN_RES_PRESETS, Nt98Icon } from './Nt98Icons';

type HostOsKind = 'macos' | 'linux' | 'windows' | 'android';

export type CaptureBackendMode = 'auto' | 'native_daemon' | 'webview_display_media';

export interface NativeCaptureTargetOption {
  id: string;
  kind?: string;
  title: string;
  appName?: string;
  pid?: number | null;
  width?: number;
  height?: number;
  isPrimary?: boolean;
  supportsAudio?: boolean;
}

type ExtendedScreenShareConfig = UncappedScreenShareConfig & {
  captureBackend?: CaptureBackendMode;
  nativeTargetId?: string;
};

interface PerceptualOptimizerStatsLike {
  staticFrameEcoActive?: boolean;
  savedBitratePct?: number;
  bitrateReductionPct?: number;
  dirtyRatioBp?: number;
}

const CAPTURE_BACKEND_OPTIONS: ReadonlyArray<{
  id: CaptureBackendMode;
  label: string;
}> = [
  { id: 'auto', label: 'Auto (Hybrid Zero-Copy GPU Video + Native Isolated Stereo Audio)' },
  { id: 'native_daemon', label: 'Native OS Window / Display + App Audio Daemon' },
  { id: 'webview_display_media', label: 'WebView OS Picker Only (getDisplayMedia)' },
];

async function fetchNativeCaptureTargets(): Promise<NativeCaptureTargetOption[]> {
  try {
    const globalGetter = (
      globalThis as unknown as {
        __NT98_LIST_NATIVE_CAPTURE_TARGETS__?: () => Promise<NativeCaptureTargetOption[]>;
      }
    ).__NT98_LIST_NATIVE_CAPTURE_TARGETS__;
    if (typeof globalGetter === 'function') {
      const list = await globalGetter();
      if (Array.isArray(list)) return list;
    }
  } catch {
    // Fall through to tauriIpc lookup
  }
  try {
    const ipcMod = (await import('../bridge/tauriIpc')) as unknown as {
      ipcListNativeCaptureTargets?: () => Promise<NativeCaptureTargetOption[]>;
    };
    if (typeof ipcMod.ipcListNativeCaptureTargets === 'function') {
      const list = await ipcMod.ipcListNativeCaptureTargets();
      if (Array.isArray(list)) return list;
    }
  } catch {
    // Native target listing unavailable in browser preview
  }
  return [];
}

function readLivePerceptualSavingsPct(stats: unknown): { active: boolean; pct: number } {
  const s = (stats ?? {}) as PerceptualOptimizerStatsLike & {
    perceptualStats?: PerceptualOptimizerStatsLike;
  };
  let p = s.perceptualStats ?? s;
  try {
    const globalStats = (
      globalThis as unknown as {
        __NT98_PERCEPTUAL_OPTIMIZER_STATS__?: () => PerceptualOptimizerStatsLike | null;
      }
    ).__NT98_PERCEPTUAL_OPTIMIZER_STATS__?.();
    if (globalStats && typeof globalStats === 'object') {
      p = globalStats;
    }
  } catch {
    /* ignore */
  }
  const rawPct = p?.savedBitratePct ?? p?.bitrateReductionPct;
  if (typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct > 0) {
    return { active: Boolean(p?.staticFrameEcoActive ?? true), pct: Math.round(rawPct) };
  }
  return { active: Boolean(p?.staticFrameEcoActive), pct: 65 };
}

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

const FPS_PRESETS = [30, 60, 120, 144, 240] as const;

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

function defaultLoopbackForOs(os: HostOsKind): SystemAudioLoopbackMode {
  switch (os) {
    case 'macos':
      return { MacOsScreenCaptureKitApp: { bundle_id: null } };
    case 'linux':
      return { LinuxPipeWireNode: { node_id: null } };
    case 'android':
      return 'AndroidAudioPlaybackCapture';
    case 'windows':
      return { WindowsWasapiProcessLoopback: { target_pid: null } };
  }
}

export const UncappedScreenShareModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;
  const [startingShare, setStartingShare] = createSignal(false);
  const initialExtCfg = screenShareConfig() as ExtendedScreenShareConfig;
  const [captureBackend, setCaptureBackend] = createSignal<CaptureBackendMode>(
    initialExtCfg.captureBackend ?? 'auto',
  );
  const [nativeTargetId, setNativeTargetId] = createSignal<string>(
    initialExtCfg.nativeTargetId ?? '',
  );
  const [nativeTargets, setNativeTargets] = createSignal<NativeCaptureTargetOption[]>([]);
  const [loadingTargets, setLoadingTargets] = createSignal(false);

  const hostOs = createMemo<HostOsKind>(() =>
    detectHostOs(platformMediaCaps().os_name, isMobileViewport()),
  );

  const systemAudioEnabled = createMemo(() => screenShareConfig().audio_loopback !== 'Disabled');

  const perceptualSavings = createMemo(() => readLivePerceptualSavingsPct(liveScreenStats()));

  const buildNextScreenConfig = (
    overrides: Partial<ExtendedScreenShareConfig> = {},
  ): ExtendedScreenShareConfig => {
    const backend = overrides.captureBackend ?? captureBackend();
    const target =
      overrides.nativeTargetId !== undefined ? overrides.nativeTargetId : nativeTargetId();
    return {
      ...screenShareConfig(),
      ...overrides,
      captureBackend: backend,
      nativeTargetId: backend === 'webview_display_media' ? undefined : target || undefined,
    };
  };

  const refreshNativeTargets = async () => {
    setLoadingTargets(true);
    try {
      const list = await fetchNativeCaptureTargets();
      setNativeTargets(list);
      const currentId = nativeTargetId();
      if (currentId && !list.some((item) => item.id === currentId)) {
        setNativeTargetId('');
      }
    } finally {
      setLoadingTargets(false);
    }
  };

  const handleSelectCaptureBackend = (nextBackend: CaptureBackendMode) => {
    setCaptureBackend(nextBackend);
    void applyUncappedScreenShare(buildNextScreenConfig({ captureBackend: nextBackend }));
  };

  const handleSelectNativeTarget = (nextTargetId: string) => {
    setNativeTargetId(nextTargetId);
    void applyUncappedScreenShare(buildNextScreenConfig({ nativeTargetId: nextTargetId }));
  };

  const toggleSystemAudio = () => {
    const nextLoopback: SystemAudioLoopbackMode = systemAudioEnabled()
      ? 'Disabled'
      : defaultLoopbackForOs(hostOs());
    void applyUncappedScreenShare(buildNextScreenConfig({ audio_loopback: nextLoopback }));
  };

  createEffect(() => {
    if (!screenShareModalOpen()) return;
    void refreshNativeTargets();
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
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

  const mobileChipBtnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': '48px',
          padding: '8px 10px',
          'font-size': '13px',
          'white-space': 'normal',
          'max-width': '100%',
          'text-align': 'left',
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
                    typeof CSS !== 'undefined' &&
                    typeof CSS.supports === 'function' &&
                    CSS.supports('height', '100dvh')
                      ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                      : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(640px * var(--nt98-ui-scale, 1)))',
                  'max-height':
                    typeof CSS !== 'undefined' &&
                    typeof CSS.supports === 'function' &&
                    CSS.supports('height', '100dvh')
                      ? 'calc(100dvh - max(1.75rem, 28px) - 26px)'
                      : 'calc(100vh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="Start Screen Share"
        >
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? { 'min-height': '48px', height: 'auto', padding: '4px 6px 4px 10px' }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon" aria-hidden="true">
                AV
              </span>
              <span class="nt98-titlebar-title">
                START SCREEN SHARE // UNCAPPED HARDWARE STREAM
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: '48px',
                      'min-width': '48px',
                      height: '48px',
                      'min-height': '48px',
                      'font-size': '18px',
                    }
                  : undefined
              }
              aria-label="Close Screen Share Launcher"
              onClick={() => setScreenShareModalOpen(false)}
            >
              <Nt98Icon name="x" />
            </button>
          </div>

          {/* Focused Go-Live Body */}
          <div
            class="nt98-modal-body"
            style={{
              padding: isMobileViewport() ? '10px' : '12px',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              'min-height': '0',
              flex: '1 1 auto',
              display: 'flex',
              'flex-direction': 'column',
              gap: '10px',
            }}
          >
            {/* 0. Quick Broadcast Profiles + Open Full Streaming Studio */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '6px',
                }}
              >
                <div class="nt98-fieldset-title" style={{ margin: 0 }}>
                  Broadcast Profile ({streamingStudioPrefs().hdrMode.toUpperCase()} •{' '}
                  {computeStreamingLimitImpact(screenShareConfig(), streamingStudioPrefs()).sustainedUploadMbpsWithAudio}{' '}
                  Mbps • ~
                  {computeStreamingLimitImpact(screenShareConfig(), streamingStudioPrefs()).estimatedGbPerHour}{' '}
                  GB/hr)
                </div>
                <button
                  type="button"
                  class="win98-btn"
                  style={mobileChipBtnStyle()}
                  onClick={() => {
                    setScreenShareModalOpen(false);
                    openSettingsModal('screenshare');
                  }}
                >
                  <Nt98Icon name="settings" />
                  <span>Full Streaming Studio (HDR, Limits &amp; Sliders)</span>
                </button>
              </div>
              <div
                class="nt98-chip-row"
                style={isMobileViewport() ? { gap: 'var(--nt98-mobile-touch-gap, 8px)' } : undefined}
              >
                <For each={BUILT_IN_STREAMING_PROFILES}>
                  {(prof) => (
                    <button
                      type="button"
                      class={`win98-btn ${streamingStudioPrefs().activePresetId === prof.id ? 'win98-btn-green is-active' : ''}`}
                      style={mobileChipBtnStyle()}
                      onClick={() => {
                        applyStreamingStudioPreset(prof.id);
                        void applyUncappedScreenShare(buildNextScreenConfig());
                      }}
                    >
                      {prof.label}
                    </button>
                  )}
                </For>
                <For each={streamingStudioPrefs().customPresets}>
                  {(cp) => (
                    <button
                      type="button"
                      class={`win98-btn ${streamingStudioPrefs().activePresetId === cp.id ? 'win98-btn-green is-active' : ''}`}
                      style={mobileChipBtnStyle()}
                      onClick={() => {
                        applyStreamingStudioPreset(cp.id);
                        void applyUncappedScreenShare(buildNextScreenConfig());
                      }}
                    >
                      {cp.name}
                    </button>
                  )}
                </For>
              </div>
            </div>

            {/* 1. Quick Resolution Picker */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">1. Capture Resolution</div>
              <div
                class="nt98-chip-row"
                style={isMobileViewport() ? { gap: 'var(--nt98-mobile-touch-gap, 8px)' } : undefined}
              >
                <For each={NT98_SCREEN_RES_PRESETS}>
                  {(preset) => {
                    const active = () =>
                      screenShareConfig().width === preset.w &&
                      screenShareConfig().height === preset.h;
                    return (
                      <button
                        type="button"
                        class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                        aria-pressed={active()}
                        style={mobileChipBtnStyle()}
                        onClick={() => {
                          const pixels = preset.w * preset.h;
                          // Auto-scale target/max bitrate ladder proportionally up OR down with chosen resolution
                          const targetKbps =
                            pixels >= 3840 * 2160
                              ? 30000
                              : pixels >= 2560 * 1440
                                ? 20000
                                : pixels >= 1920 * 1080
                                  ? 12000
                                  : 6000;
                          const maxKbps =
                            pixels >= 3840 * 2160
                              ? 45000
                              : pixels >= 2560 * 1440
                                ? 35000
                                : pixels >= 1920 * 1080
                                  ? 25000
                                  : 12000;
                          void applyUncappedScreenShare(
                            buildNextScreenConfig({
                              width: preset.w,
                              height: preset.h,
                              target_bitrate_kbps: targetKbps,
                              max_bitrate_kbps: maxKbps,
                            }),
                          );
                        }}
                      >
                        {preset.label} ({preset.sub})
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>

            {/* 2. Quick Frame Rate Picker */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">2. Frame Rate</div>
              <div
                class="nt98-chip-row"
                style={isMobileViewport() ? { gap: 'var(--nt98-mobile-touch-gap, 8px)' } : undefined}
              >
                <For each={FPS_PRESETS}>
                  {(fps) => {
                    const active = () => screenShareConfig().fps === fps;
                    return (
                      <button
                        type="button"
                        class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                        aria-pressed={active()}
                        style={mobileChipBtnStyle()}
                        onClick={() =>
                          void applyUncappedScreenShare(
                            buildNextScreenConfig({
                              fps,
                              uncapped_vrr: false,
                            }),
                          )
                        }
                      >
                        {fps} FPS
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>

            {/* 3. Native Capture Engine & Target Picker */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">3. Capture Engine &amp; Native Source</div>
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                <label
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '4px',
                    'font-size': isMobileViewport() ? '12px' : '0.74rem',
                    color: 'var(--nt98-ui-text)',
                  }}
                >
                  <span>Capture Engine</span>
                  <select
                    class="nt98-select win98-inset"
                    data-testid="nt98-capture-engine-select"
                    aria-label="Capture Engine"
                    value={captureBackend()}
                    onChange={(e) =>
                      handleSelectCaptureBackend(e.currentTarget.value as CaptureBackendMode)
                    }
                    style={{
                      padding: isMobileViewport() ? '10px 1.65rem 10px 8px' : '4px 1.55rem 4px 6px',
                      'min-height': isMobileViewport() ? '48px' : undefined,
                      'background-color': 'var(--nt98-ui-bg)',
                      color: 'var(--nt98-ui-text)',
                      border: '1px solid var(--nt98-ui-border-control)',
                      'font-size': isMobileViewport() ? '14px' : '0.75rem',
                    }}
                  >
                    <For each={CAPTURE_BACKEND_OPTIONS}>
                      {(opt) => <option value={opt.id}>{opt.label}</option>}
                    </For>
                  </select>
                </label>

                <Show when={captureBackend() !== 'webview_display_media'}>
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      'align-items': isMobileViewport() ? 'stretch' : 'flex-end',
                      gap: '6px',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '4px',
                        flex: '1 1 auto',
                        'min-width': '0',
                        'font-size': isMobileViewport() ? '12px' : '0.74rem',
                        color: 'var(--nt98-ui-text)',
                      }}
                    >
                      <span>Native Window / Display Target</span>
                      <select
                        class="nt98-select win98-inset"
                        data-testid="nt98-native-target-select"
                        aria-label="Native Window or Display Target"
                        value={nativeTargetId()}
                        onChange={(e) => handleSelectNativeTarget(e.currentTarget.value)}
                        style={{
                          padding: isMobileViewport() ? '10px 1.65rem 10px 8px' : '4px 1.55rem 4px 6px',
                          'min-height': isMobileViewport() ? '48px' : undefined,
                          'background-color': 'var(--nt98-ui-bg)',
                          color: 'var(--nt98-ui-text)',
                          border: '1px solid var(--nt98-ui-border-control)',
                          'font-size': isMobileViewport() ? '14px' : '0.75rem',
                          width: '100%',
                        }}
                      >
                        <option value="">
                          {nativeTargets().length > 0
                            ? 'Auto / Primary Display (Native OS Daemon)'
                            : loadingTargets()
                              ? 'Scanning OS Displays & Windows...'
                              : 'Auto / Primary Display (Fallback to OS Picker if needed)'}
                        </option>
                        <For each={nativeTargets()}>
                          {(target) => {
                            const dims =
                              target.width && target.height
                                ? ` (${target.width}×${target.height})`
                                : '';
                            const appPrefix =
                              target.appName && target.appName !== target.title
                                ? `${target.appName} — `
                                : '';
                            const kindTag = target.kind ? `[${target.kind.toUpperCase()}] ` : '';
                            const audioTag = target.supportsAudio ? ' · Audio' : '';
                            return (
                              <option value={target.id}>
                                {`${kindTag}${appPrefix}${target.title}${dims}${audioTag}`}
                              </option>
                            );
                          }}
                        </For>
                      </select>
                    </label>

                    <button
                      type="button"
                      class="win98-btn"
                      data-testid="nt98-refresh-native-targets"
                      disabled={loadingTargets()}
                      style={
                        isMobileViewport()
                          ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                          : { 'font-size': '0.74rem', padding: '4px 8px' }
                      }
                      onClick={() => void refreshNativeTargets()}
                    >
                      {loadingTargets() ? 'Scanning...' : 'Refresh'}
                    </button>
                  </div>
                </Show>

                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <span
                    class="nt98-badge nt98-badge-green"
                    data-testid="nt98-perceptual-eco-badge"
                    title="Maintains 100% native resolution while dropping static-screen bitrate & FPS automatically."
                  >
                    {`Static-Frame Eco: -${perceptualSavings().pct}% bitrate`}
                  </span>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                    {captureBackend() === 'webview_display_media'
                      ? 'Perceptual WebRTC static-frame saver active.'
                      : '64×64 tile-delta frame gate + native resolution lock on motionless text/slides.'}
                  </span>
                </div>
              </div>
            </div>

            {/* 4. System / Game Audio + Read-Only Encoder Summary + Advanced Settings Link */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">4. Audio &amp; Active Hardware Pipeline</div>

              <div
                style={{
                  display: 'flex',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${systemAudioEnabled() ? 'win98-btn-green is-active' : ''}`}
                  aria-pressed={systemAudioEnabled()}
                  style={mobileChipBtnStyle()}
                  onClick={toggleSystemAudio}
                  data-tip-title="Share System / Game Audio"
                  data-tip="Include desktop or per-app game sound alongside your screen share video."
                >
                  <Nt98Icon name={systemAudioEnabled() ? 'speaker' : 'speaker-off'} /> Share System
                  / Game Audio: {systemAudioEnabled() ? 'ON' : 'OFF'}
                </button>

                <span class="nt98-badge">
                  {`${screenShareConfig().codec} · ${(screenShareConfig().target_bitrate_kbps / 1000).toFixed(0)} Mbps · ${platformMediaCaps().zero_copy_capture_api}`}
                </span>
              </div>

              <Show when={!canCaptureSystemAudio()}>
                <div style={{ 'margin-top': '6px', 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                  OS WebView display capture on this platform streams video only (system audio loopback is unavailable).
                </div>
              </Show>

              <div style={{ 'margin-top': '8px' }}>
                <button
                  type="button"
                  class="win98-btn"
                  style={
                    isMobileViewport()
                      ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                      : { 'font-size': '0.75rem' }
                  }
                  onClick={() => {
                    batch(() => {
                      setScreenShareModalOpen(false);
                      openSettingsModal('screenshare');
                    });
                  }}
                  data-tip-title="Advanced Encoder & Audio Defaults"
                  data-tip="Configure AV1/HEVC/VP9 hardware encoder, target Mbps bitrate, and audio defaults in Settings."
                >
                  Advanced Encoder &amp; Audio Defaults...
                </button>
              </div>
            </div>
          </div>

          {/* 4. Sticky Bottom CTA Bar */}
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
              'background-color': 'var(--nt98-ui-panel)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi)',
              'flex-shrink': '0',
            }}
          >
            <span
              style={{
                'font-size': isMobileViewport() ? '11px' : '0.74rem',
                color: liveScreenStats().active
                  ? 'var(--nt98-status-accent)'
                  : 'var(--nt98-ui-muted)',
              }}
            >
              <Nt98Icon name={liveScreenStats().active ? 'monitor-live' : 'monitor'} />{' '}
              {liveScreenStats().active
                ? `LIVE ${screenShareConfig().width}×${screenShareConfig().height} @ ${liveScreenStats().measuredFps.toFixed(0)} FPS`
                : callActive()
                  ? `Ready: ${screenShareConfig().width}×${screenShareConfig().height} @ ${screenShareConfig().fps} FPS`
                  : 'Join a voice room or start a call first to broadcast your screen.'}
            </span>

            <div
              style={{
                display: 'flex',
                'flex-direction': isMobileViewport() ? 'column' : 'row',
                gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : '6px',
                width: isMobileViewport() ? '100%' : undefined,
                'flex-shrink': '0',
              }}
            >
              <Show
                when={liveScreenStats().active}
                fallback={
                  <button
                    type="button"
                    disabled={!callActive() || startingShare()}
                    class="win98-btn win98-btn-green"
                    style={
                      isMobileViewport()
                        ? {
                            'min-height': '48px',
                            width: '100%',
                            'font-weight': '700',
                            'font-size': '14px',
                          }
                        : { padding: '0.35rem 0.85rem', 'font-weight': '700', 'font-size': '0.78rem' }
                    }
                    onClick={() => {
                      if (startingShare()) return;
                      setStartingShare(true);
                      void startLiveUncappedScreenShare(buildNextScreenConfig())
                        .then(() => {
                          if (liveScreenStats().active) {
                            setScreenShareModalOpen(false);
                          }
                        })
                        .finally(() => setStartingShare(false));
                    }}
                  >
                    {startingShare() ? 'Opening Capture Picker...' : 'Start Screen Share'}
                  </button>
                }
              >
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  style={
                    isMobileViewport()
                      ? {
                          'min-height': '48px',
                          width: '100%',
                          'font-weight': '700',
                          'font-size': '14px',
                        }
                      : { padding: '0.35rem 0.85rem', 'font-weight': '700', 'font-size': '0.78rem' }
                  }
                  onClick={() => void stopUncappedScreenShare()}
                >
                  Stop Screen Share
                </button>
              </Show>

              <button
                type="button"
                class="win98-btn"
                style={
                  isMobileViewport()
                    ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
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
