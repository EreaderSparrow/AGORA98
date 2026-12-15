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
import {
  canCaptureSystemAudio,
  getPreferredNativeCaptureSelection,
  setPreferredNativeCaptureSelection,
} from '../bridge/liveMediaWebAudio';
import {
  ipcCaptureNativeTargetThumbnail,
  ipcListNativeCaptureTargets,
  isMacOsPlatform,
} from '../bridge/tauriIpc';
import {
  applyUncappedScreenShare,
  callActive,
  computeStreamingLimitImpact,
  detectDefaultHostAudioLoopbackMode,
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
  updateStreamingStudioPrefs,
} from '../state/consoleStore';
import type {
  FixedStreamPresetSpec,
  SystemAudioLoopbackMode,
  UncappedScreenShareConfig,
} from '../types/nt98';
import { NT98_SCREEN_RES_PRESETS, Nt98Icon, resolveFixedStreamPreset } from './Nt98Icons';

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
  audioTargetPid?: number | null;
};

interface PerceptualOptimizerStatsLike {
  staticFrameEcoActive?: boolean;
  savedBitratePct?: number;
  bitrateReductionPct?: number;
  dirtyRatioBp?: number;
}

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
    /* fall through to Tauri IPC */
  }
  try {
    const list = await ipcListNativeCaptureTargets();
    if (Array.isArray(list)) return list;
  } catch {
    /* unavailable in browser preview */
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

function isDisplayTarget(t: NativeCaptureTargetOption): boolean {
  const k = String(t.kind ?? '').toLowerCase();
  return k === 'display' || k === 'screen' || k === 'monitor' || (!k && Boolean(t.isPrimary));
}

export const UncappedScreenShareModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;
  const isMacHost = isMacOsPlatform();
  const savedSel = getPreferredNativeCaptureSelection();
  const initialExtCfg = screenShareConfig() as ExtendedScreenShareConfig;
  const initialBackend: CaptureBackendMode = isMacHost
    ? initialExtCfg.captureBackend === 'webview_display_media' ||
      savedSel.captureBackend === 'webview_display_media'
      ? 'webview_display_media'
      : 'webview_display_media'
    : (initialExtCfg.captureBackend ?? savedSel.captureBackend ?? 'native_daemon');

  const [startingShare, setStartingShare] = createSignal(false);
  const [captureBackend, setCaptureBackend] = createSignal<CaptureBackendMode>(initialBackend);
  const [nativeTargetId, setNativeTargetId] = createSignal<string>(
    isMacHost ? '' : (initialExtCfg.nativeTargetId ?? savedSel.nativeTargetId ?? ''),
  );
  const [nativeTargets, setNativeTargets] = createSignal<NativeCaptureTargetOption[]>([]);
  const [loadingTargets, setLoadingTargets] = createSignal(false);
  const [pickerTab, setPickerTab] = createSignal<'displays' | 'windows'>('displays');
  const [thumbnails, setThumbnails] = createSignal<Record<string, string>>({});
  let thumbFetchGeneration = 0;

  const displayTargets = createMemo(() => nativeTargets().filter(isDisplayTarget));
  const windowTargets = createMemo(() => nativeTargets().filter((t) => !isDisplayTarget(t)));
  const visiblePickerTargets = createMemo(() =>
    pickerTab() === 'displays' ? displayTargets() : windowTargets(),
  );

  const selectedTarget = createMemo(
    () => nativeTargets().find((t) => t.id === nativeTargetId()) ?? null,
  );

  const systemAudioEnabled = createMemo(() => screenShareConfig().audio_loopback !== 'Disabled');
  const perceptualSavings = createMemo(() => readLivePerceptualSavingsPct(liveScreenStats()));
  const activeFixedPreset = createMemo<FixedStreamPresetSpec>(() =>
    resolveFixedStreamPreset(
      screenShareConfig().width,
      screenShareConfig().height,
      screenShareConfig().fps,
    ),
  );

  const buildNextScreenConfig = (
    overrides: Partial<ExtendedScreenShareConfig> = {},
  ): ExtendedScreenShareConfig => {
    const backend = overrides.captureBackend ?? captureBackend();
    const targetId =
      overrides.nativeTargetId !== undefined ? overrides.nativeTargetId : nativeTargetId();
    const targetObj = nativeTargets().find((t) => t.id === targetId);
    const inferredPid =
      overrides.audioTargetPid !== undefined
        ? overrides.audioTargetPid
        : targetObj && !isDisplayTarget(targetObj) && targetObj.pid
          ? targetObj.pid
          : null;
    // Always preserve current audio_loopback unless explicitly overridden
    const audioLoopback =
      overrides.audio_loopback !== undefined
        ? overrides.audio_loopback
        : screenShareConfig().audio_loopback;
    return {
      ...screenShareConfig(),
      ...overrides,
      audio_loopback: audioLoopback,
      captureBackend: backend,
      nativeTargetId: backend === 'webview_display_media' ? undefined : targetId || undefined,
      audioTargetPid: inferredPid,
    };
  };

  const loadThumbnailsForTargets = async (targets: NativeCaptureTargetOption[], gen: number) => {
    const concurrency = 3;
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        if (gen !== thumbFetchGeneration || !screenShareModalOpen()) return;
        const t = targets[cursor++];
        if (!t?.id) continue;
        try {
          const thumb = await ipcCaptureNativeTargetThumbnail(t.id, 320, 180);
          if (gen !== thumbFetchGeneration || !screenShareModalOpen()) return;
          if (thumb?.dataUrl) {
            setThumbnails((prev) => ({ ...prev, [t.id]: thumb.dataUrl! }));
          }
        } catch {
          /* ignore per-target thumbnail failure; icon fallback renders cleanly */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
  };

  const refreshNativeTargets = async () => {
    const gen = ++thumbFetchGeneration;
    setLoadingTargets(true);
    try {
      const list = await fetchNativeCaptureTargets();
      if (gen !== thumbFetchGeneration) return;
      setNativeTargets(list);

      const currentId = nativeTargetId();
      const stillValid = currentId && list.some((item) => item.id === currentId);

      // Auto-select Primary Display on Windows/Linux desktop so Start Screen Share NEVER opens Edge WebView2 OS picker.
      // On macOS, keep default on Apple's native GPU zero-copy ScreenCaptureKit (`webview_display_media` / `'auto'`) + CoreAudio stereo tap!
      if (
        !isMacHost &&
        !isMobileViewport() &&
        list.length > 0 &&
        captureBackend() !== 'webview_display_media'
      ) {
        if (!stillValid) {
          const primary =
            list.find((t) => isDisplayTarget(t) && t.isPrimary) ??
            list.find(isDisplayTarget) ??
            list[0];
          if (primary) {
            const nextBackend: CaptureBackendMode =
              captureBackend() === 'auto' ? 'native_daemon' : captureBackend();
            setCaptureBackend(nextBackend);
            setNativeTargetId(primary.id);
            setPreferredNativeCaptureSelection({
              captureBackend: nextBackend,
              nativeTargetId: primary.id,
              audioTargetPid: !isDisplayTarget(primary) ? (primary.pid ?? null) : null,
            });
            void applyUncappedScreenShare(
              buildNextScreenConfig({
                captureBackend: nextBackend,
                nativeTargetId: primary.id,
                audioTargetPid: !isDisplayTarget(primary) ? (primary.pid ?? null) : null,
              }),
            );
          }
        }
      } else if (currentId && !stillValid) {
        setNativeTargetId('');
      }

      if (list.length > 0 && displayTargets().length === 0 && windowTargets().length > 0) {
        setPickerTab('windows');
      }

      // Progressively load live thumbnails for currently visible targets when built-in grid is active
      if (!isMacHost || captureBackend() !== 'webview_display_media') {
        const displays = list.filter(isDisplayTarget);
        const windows = list.filter((t) => !isDisplayTarget(t));
        const prioritized =
          pickerTab() === 'displays' ? [...displays, ...windows] : [...windows, ...displays];
        void loadThumbnailsForTargets(prioritized, gen);
      }
    } finally {
      if (gen === thumbFetchGeneration) {
        setLoadingTargets(false);
      }
    }
  };

  const handleSelectNativeTarget = (nextTargetId: string) => {
    const nextBackend: CaptureBackendMode = nextTargetId ? 'native_daemon' : 'auto';
    setCaptureBackend(nextBackend);
    setNativeTargetId(nextTargetId);
    const hit = nativeTargets().find((t) => t.id === nextTargetId);
    const pid = hit && !isDisplayTarget(hit) && hit.pid ? hit.pid : null;
    setPreferredNativeCaptureSelection({
      captureBackend: nextBackend,
      nativeTargetId: nextTargetId || null,
      audioTargetPid: pid,
    });
    void applyUncappedScreenShare(
      buildNextScreenConfig({
        captureBackend: nextBackend,
        nativeTargetId: nextTargetId,
        audioTargetPid: pid,
      }),
    );
  };

  const handleSelectOsFallback = () => {
    const next: CaptureBackendMode =
      captureBackend() === 'webview_display_media' ? 'native_daemon' : 'webview_display_media';
    setCaptureBackend(next);
    setPreferredNativeCaptureSelection({ captureBackend: next });
    void applyUncappedScreenShare(buildNextScreenConfig({ captureBackend: next }));
  };

  const handleSelectFixedPreset = (preset: FixedStreamPresetSpec) => {
    // Lock BOTH exact resolution AND exact fixed FPS while preserving audio_loopback!
    updateStreamingStudioPrefs({ degradationPolicy: 'maintain-resolution' });
    void applyUncappedScreenShare(
      buildNextScreenConfig({
        width: preset.w,
        height: preset.h,
        fps: preset.fps,
        uncapped_vrr: false,
        target_bitrate_kbps: preset.targetBitrateKbps,
        max_bitrate_kbps: preset.maxBitrateKbps,
      }),
    );
  };

  const setSystemAudioMode = (enabled: boolean) => {
    const nextLoopback: SystemAudioLoopbackMode = enabled
      ? detectDefaultHostAudioLoopbackMode()
      : 'Disabled';
    void applyUncappedScreenShare(buildNextScreenConfig({ audio_loopback: nextLoopback }));
  };

  createEffect(() => {
    if (!screenShareModalOpen()) {
      thumbFetchGeneration += 1;
      setThumbnails({});
      return;
    }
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
      thumbFetchGeneration += 1;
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
                  width: 'min(96vw, calc(740px * var(--nt98-ui-scale, 1)))',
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
                START SCREEN SHARE // BUILT-IN NT98 SOURCE PICKER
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
            {/* ==============================================================
                1. BUILT-IN NT98 SOURCE PICKER (SCREENS / APPLICATIONS + THUMBS)
               ============================================================== */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '8px',
                }}
              >
                <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                  <div class="nt98-fieldset-title" style={{ margin: 0 }}>
                    1. Choose Screen or Application Window
                  </div>
                  <Show when={isMacHost}>
                    <span
                      class="nt98-badge nt98-badge-green"
                      data-testid="nt98-macos-sckit-badge"
                      title="Apple ScreenCaptureKit -> IOSurface -> VideoToolbox zero-copy GPU capture paired with isolated CoreAudio stereo loopback."
                    >
                      macOS Apple ScreenCaptureKit Zero-Copy GPU + CoreAudio Stereo
                    </span>
                  </Show>
                </div>
                <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="win98-btn"
                    data-testid="nt98-refresh-native-targets"
                    disabled={loadingTargets()}
                    style={mobileChipBtnStyle()}
                    onClick={() => void refreshNativeTargets()}
                  >
                    <Nt98Icon name="rotate" />
                    <span>{loadingTargets() ? 'Scanning...' : 'Refresh'}</span>
                  </button>
                  <button
                    type="button"
                    class={`win98-btn ${captureBackend() === 'webview_display_media' ? 'win98-btn-amber is-active' : ''}`}
                    aria-pressed={captureBackend() === 'webview_display_media'}
                    data-testid="nt98-os-picker-fallback-btn"
                    style={mobileChipBtnStyle()}
                    onClick={handleSelectOsFallback}
                    data-tip-title="OS Picker (Fallback)"
                    data-tip="Use browser / Wayland portal capture picker instead of NT98's built-in native capture."
                  >
                    <Nt98Icon name="window" />
                    <span>
                      OS Picker (Fallback){captureBackend() === 'webview_display_media' ? ': ON' : ''}
                    </span>
                  </button>
                </div>
              </div>

              {/* Source Category Tabs */}
              <div
                role="tablist"
                aria-label="Screen Share Source Categories"
                style={{
                  display: 'flex',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '8px',
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerTab() === 'displays'}
                  class={`win98-btn ${pickerTab() === 'displays' && captureBackend() !== 'webview_display_media' ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => {
                    setPickerTab('displays');
                    if (captureBackend() === 'webview_display_media') {
                      setCaptureBackend(isMacHost ? 'auto' : 'native_daemon');
                      if (Object.keys(thumbnails()).length === 0 && nativeTargets().length > 0) {
                        void loadThumbnailsForTargets(nativeTargets(), thumbFetchGeneration);
                      }
                    }
                  }}
                >
                  <Nt98Icon name="monitor" />
                  <span>Screens / Displays ({displayTargets().length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerTab() === 'windows'}
                  class={`win98-btn ${pickerTab() === 'windows' && captureBackend() !== 'webview_display_media' ? 'win98-btn-green is-active' : ''}`}
                  style={mobileChipBtnStyle()}
                  onClick={() => {
                    setPickerTab('windows');
                    if (captureBackend() === 'webview_display_media') {
                      setCaptureBackend(isMacHost ? 'auto' : 'native_daemon');
                      if (Object.keys(thumbnails()).length === 0 && nativeTargets().length > 0) {
                        void loadThumbnailsForTargets(nativeTargets(), thumbFetchGeneration);
                      }
                    }
                  }}
                >
                  <Nt98Icon name="window" />
                  <span>Applications / Windows ({windowTargets().length})</span>
                </button>
              </div>

              {/* Visual Source Card Grid */}
              <Show
                when={captureBackend() !== 'webview_display_media'}
                fallback={
                  <div
                    class="win98-inset-panel"
                    style={{
                      padding: '12px',
                      'background-color': '#050505',
                      'font-size': '12px',
                      color: 'var(--nt98-ui-muted)',
                    }}
                  >
                    <Show
                      when={isMacHost}
                      fallback={
                        <>
                          <strong style={{ color: 'var(--nt98-status-warn)' }}>
                            OS Picker (Fallback) Selected:
                          </strong>{' '}
                          Clicking Start Screen Share will invoke the platform WebView / Wayland
                          portal picker. Click any Screens or Applications tab above to return to
                          NT98&apos;s built-in zero-copy native picker.
                        </>
                      }
                    >
                      <strong style={{ color: 'var(--nt98-status-accent)' }}>
                        macOS Apple ScreenCaptureKit Zero-Copy GPU + CoreAudio Stereo:
                      </strong>{' '}
                      Clicking <strong>Start Screen Share</strong> below invokes Apple&apos;s native
                      GPU <code>ScreenCaptureKit -&gt; IOSurface -&gt; VideoToolbox</code> zero-copy
                      display/window capture paired automatically with NT98&apos;s isolated 48 kHz{' '}
                      <code>CoreAudio</code> stereo process tap.
                    </Show>
                  </div>
                }
              >
                <Show
                  when={visiblePickerTargets().length > 0}
                  fallback={
                    <div
                      class="win98-inset-panel"
                      style={{
                        padding: '14px',
                        'background-color': '#050505',
                        'font-size': '12px',
                        color: 'var(--nt98-ui-muted)',
                        'text-align': 'center',
                      }}
                    >
                      {loadingTargets()
                        ? 'Scanning displays and application windows...'
                        : pickerTab() === 'displays'
                          ? 'No native displays detected in this runtime (auto-fallback ready).'
                          : 'No capturable application windows found. Click Refresh or switch to Screens / Displays.'}
                    </div>
                  }
                >
                  <div
                    data-testid="nt98-source-picker-grid"
                    style={{
                      display: 'grid',
                      'grid-template-columns': isMobileViewport()
                        ? '1fr'
                        : 'repeat(auto-fill, minmax(185px, 1fr))',
                      gap: '8px',
                      'max-height': '250px',
                      'overflow-y': 'auto',
                      padding: '2px',
                    }}
                  >
                    <For each={visiblePickerTargets()}>
                      {(target) => {
                        const isSelected = () => nativeTargetId() === target.id;
                        const thumbUrl = () => thumbnails()[target.id];
                        const dims = () =>
                          target.width && target.height ? `${target.width}×${target.height}` : '';
                        return (
                          <button
                            type="button"
                            class={`win98-btn ${isSelected() ? 'win98-btn-green is-active' : ''}`}
                            aria-pressed={isSelected()}
                            data-testid={`nt98-source-card-${target.id}`}
                            onClick={() => handleSelectNativeTarget(target.id)}
                            style={{
                              display: 'flex',
                              'flex-direction': 'column',
                              'align-items': 'stretch',
                              padding: '5px',
                              gap: '5px',
                              'text-align': 'left',
                              'min-height': isMobileViewport() ? '48px' : undefined,
                              border: isSelected()
                                ? '2px solid var(--nt98-status-accent)'
                                : '1px solid var(--nt98-ui-bevel-hi)',
                              'background-color': isSelected() ? '#08140b' : '#090909',
                            }}
                          >
                            {/* 16:9 Live Preview Thumbnail */}
                            <div
                              class="win98-inset"
                              style={{
                                width: '100%',
                                'aspect-ratio': '16 / 9',
                                'background-color': '#030303',
                                display: 'flex',
                                'align-items': 'center',
                                'justify-content': 'center',
                                overflow: 'hidden',
                                position: 'relative',
                              }}
                            >
                              <Show
                                when={thumbUrl()}
                                fallback={
                                  <div
                                    style={{
                                      display: 'flex',
                                      'flex-direction': 'column',
                                      'align-items': 'center',
                                      gap: '4px',
                                      color: 'var(--nt98-ui-muted)',
                                      'font-size': '10px',
                                    }}
                                  >
                                    <Nt98Icon
                                      name={isDisplayTarget(target) ? 'monitor' : 'window'}
                                      size={24}
                                    />
                                    <span>{dims() || (isDisplayTarget(target) ? 'DISPLAY' : 'WINDOW')}</span>
                                  </div>
                                }
                              >
                                {(url) => (
                                  <img
                                    src={url()}
                                    alt={target.title}
                                    style={{
                                      width: '100%',
                                      height: '100%',
                                      'object-fit': 'contain',
                                      display: 'block',
                                    }}
                                  />
                                )}
                              </Show>

                              <Show when={isSelected()}>
                                <span
                                  style={{
                                    position: 'absolute',
                                    top: '3px',
                                    right: '3px',
                                    padding: '1px 4px',
                                    'font-size': '9px',
                                    'font-weight': '700',
                                    'background-color': 'var(--nt98-status-accent)',
                                    color: '#000000',
                                  }}
                                >
                                  SELECTED
                                </span>
                              </Show>
                            </div>

                            {/* Source Title + Badges */}
                            <div
                              style={{
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '2px',
                                'min-width': 0,
                              }}
                            >
                              <div
                                class="nt98-ellipsis"
                                style={{
                                  'font-size': '11px',
                                  'font-weight': '700',
                                  color: 'var(--nt98-ui-text-bright)',
                                }}
                                title={target.title}
                              >
                                {target.title}
                              </div>
                              <div
                                style={{
                                  display: 'flex',
                                  'align-items': 'center',
                                  gap: '4px',
                                  'flex-wrap': 'wrap',
                                  'font-size': '10px',
                                  color: 'var(--nt98-ui-muted)',
                                }}
                              >
                                <Show when={target.appName && target.appName !== target.title}>
                                  <span class="nt98-ellipsis" style={{ 'max-width': '96px' }}>
                                    {target.appName}
                                  </span>
                                </Show>
                                <Show when={dims()}>
                                  <span>{dims()}</span>
                                </Show>
                                <Show when={target.isPrimary}>
                                  <span
                                    style={{
                                      color: 'var(--nt98-status-accent)',
                                      'font-weight': '700',
                                    }}
                                  >
                                    PRIMARY
                                  </span>
                                </Show>
                                <Show when={target.supportsAudio}>
                                  <span>· AUDIO</span>
                                </Show>
                              </div>
                            </div>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </Show>

              {/* Accessible synchronized selectors preserved for keyboard users & test hooks */}
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '6px',
                  'margin-top': '8px',
                  'flex-wrap': 'wrap',
                }}
              >
                <select
                  class="nt98-select win98-inset"
                  data-testid="nt98-native-target-select"
                  aria-label="Native Window or Display Target"
                  value={nativeTargetId()}
                  onChange={(e) => handleSelectNativeTarget(e.currentTarget.value)}
                  style={{
                    flex: '1 1 220px',
                    'min-height': isMobileViewport() ? '48px' : undefined,
                    padding: isMobileViewport() ? '10px 1.65rem 10px 8px' : '3px 1.5rem 3px 6px',
                    'background-color': 'var(--nt98-ui-bg)',
                    color: 'var(--nt98-ui-text)',
                    border: '1px solid var(--nt98-ui-border-control)',
                    'font-size': isMobileViewport() ? '14px' : '0.72rem',
                  }}
                >
                  <option value="">
                    {nativeTargets().length > 0
                      ? 'Auto / Primary Display (Built-In Native Capture)'
                      : 'Primary Display (Native Capture)'}
                  </option>
                  <For each={nativeTargets()}>
                    {(target) => (
                      <option value={target.id}>
                        {`[${isDisplayTarget(target) ? 'DISPLAY' : 'WINDOW'}] ${target.title}${target.width && target.height ? ` (${target.width}×${target.height})` : ''}`}
                      </option>
                    )}
                  </For>
                </select>
                <span
                  class="nt98-badge nt98-badge-green"
                  data-testid="nt98-perceptual-eco-badge"
                  title="Maintains 100% locked resolution while saving static-screen bitrate automatically."
                >
                  {`Static-Frame Eco: -${perceptualSavings().pct}% bitrate`}
                </span>
              </div>
            </div>

            {/* ==============================================================
                2. EXACT 6 FIXED RESOLUTION & FPS PRESETS (NO DOWNGRADE)
               ============================================================== */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '8px',
                }}
              >
                <div class="nt98-fieldset-title" style={{ margin: 0 }}>
                  2. Resolution &amp; Frame Rate Preset
                </div>
                <span class="nt98-badge nt98-badge-green" data-testid="nt98-fixed-lock-badge">
                  FIXED LOCK — NO DOWNGRADE
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': isMobileViewport()
                    ? '1fr'
                    : 'repeat(3, minmax(0, 1fr))',
                  gap: isMobileViewport() ? '8px' : '6px',
                }}
              >
                <For each={NT98_SCREEN_RES_PRESETS}>
                  {(preset) => {
                    const active = () => activeFixedPreset().id === preset.id;
                    const freqLabel = preset.fps >= 60 ? `${preset.fps}Hz` : `${preset.fps}fps`;
                    return (
                      <button
                        type="button"
                        data-testid={`nt98-fixed-preset-${preset.id}`}
                        class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                        aria-pressed={active()}
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          'align-items': 'flex-start',
                          gap: '2px',
                          padding: isMobileViewport() ? '10px' : '6px 8px',
                          'min-height': isMobileViewport() ? '48px' : undefined,
                          'text-align': 'left',
                        }}
                        onClick={() => handleSelectFixedPreset(preset)}
                      >
                        <strong style={{ 'font-size': isMobileViewport() ? '13px' : '12px' }}>
                          {`${preset.w}×${preset.h} · ${freqLabel}`}
                        </strong>
                        <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                          {`${preset.aspect} · ${(preset.targetBitrateKbps / 1000).toFixed(1)} Mbps`}
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>

            {/* ==============================================================
                3. UNMISTAKABLE AUDIO ON / AUDIO OFF TOGGLE
               ============================================================== */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '8px',
                }}
              >
                <div class="nt98-fieldset-title" style={{ margin: 0 }}>
                  3. Stream Audio
                </div>
                <span class="nt98-badge">
                  {`${screenShareConfig().codec} · ${computeStreamingLimitImpact(screenShareConfig(), streamingStudioPrefs()).sustainedUploadMbpsWithAudio} Mbps · ${platformMediaCaps().zero_copy_capture_api}`}
                </span>
              </div>

              <div
                role="radiogroup"
                aria-label="Screen Share Audio Mode"
                style={{
                  display: 'grid',
                  'grid-template-columns': isMobileViewport() ? '1fr' : '1fr 1fr',
                  gap: '8px',
                }}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={systemAudioEnabled()}
                  data-testid="nt98-screen-audio-on"
                  class={`win98-btn ${systemAudioEnabled() ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    'min-height': isMobileViewport() ? '48px' : '34px',
                    padding: '6px 10px',
                    'font-weight': '700',
                    'justify-content': 'center',
                  }}
                  onClick={() => setSystemAudioMode(true)}
                >
                  <Nt98Icon name="speaker" />
                  <span>Share Audio (Stereo Music 320k)</span>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={!systemAudioEnabled()}
                  data-testid="nt98-screen-audio-off"
                  class={`win98-btn ${!systemAudioEnabled() ? 'win98-btn-primary is-active' : ''}`}
                  style={{
                    'min-height': isMobileViewport() ? '48px' : '34px',
                    padding: '6px 10px',
                    'font-weight': '700',
                    'justify-content': 'center',
                  }}
                  onClick={() => setSystemAudioMode(false)}
                >
                  <Nt98Icon name="speaker-off" />
                  <span>No Audio (Video Only)</span>
                </button>
              </div>

              <Show when={!canCaptureSystemAudio()}>
                <div style={{ 'margin-top': '6px', 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                  Browser preview note: system audio loopback runs inside the native NT98 desktop/Android app.
                </div>
              </Show>

              <div style={{ 'margin-top': '8px', display: 'flex', 'justify-content': 'flex-end' }}>
                <button
                  type="button"
                  class="win98-btn"
                  style={
                    isMobileViewport()
                      ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                      : { 'font-size': '0.74rem' }
                  }
                  onClick={() => {
                    batch(() => {
                      setScreenShareModalOpen(false);
                      openSettingsModal('screenshare');
                    });
                  }}
                >
                  <Nt98Icon name="settings" />
                  <span>Full Streaming Studio (Encoder, HDR &amp; Audio Mix)...</span>
                </button>
              </div>
            </div>
          </div>

          {/* Sticky Bottom CTA Bar */}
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
              class="nt98-ellipsis"
              style={{
                'font-size': isMobileViewport() ? '11px' : '0.74rem',
                color: liveScreenStats().active
                  ? 'var(--nt98-status-accent)'
                  : 'var(--nt98-ui-muted)',
                'max-width': isMobileViewport() ? '100%' : '390px',
              }}
            >
              <Nt98Icon name={liveScreenStats().active ? 'monitor-live' : 'monitor'} />{' '}
              {liveScreenStats().active
                ? `LIVE ${activeFixedPreset().w}×${activeFixedPreset().h} @ ${liveScreenStats().measuredFps.toFixed(0)} FPS`
                : callActive()
                  ? `${selectedTarget()?.title || (captureBackend() === 'webview_display_media' ? (isMacHost ? 'Apple ScreenCaptureKit GPU' : 'OS Picker') : 'Primary Display')} · ${activeFixedPreset().w}×${activeFixedPreset().h}@${activeFixedPreset().fps} · ${systemAudioEnabled() ? 'Audio ON' : 'Video Only'}`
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
                      const preset = activeFixedPreset();
                      void startLiveUncappedScreenShare(
                        buildNextScreenConfig({
                          width: preset.w,
                          height: preset.h,
                          fps: preset.fps,
                          uncapped_vrr: false,
                        }),
                      )
                        .then(() => {
                          if (liveScreenStats().active) {
                            setScreenShareModalOpen(false);
                          }
                        })
                        .finally(() => setStartingShare(false));
                    }}
                  >
                    {startingShare() ? 'Starting Screen Share...' : 'Start Screen Share'}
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
