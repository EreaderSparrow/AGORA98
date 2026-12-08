/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Uncropped Media Stage & Auto-Fading Stage Toolbar
   - Pitch-black #000000 16:9 uncropped `object-fit: contain` framing by default
   - Per-tile hover [Fit / Fill], [⛶] Focus/Fullscreen, and [⧉ Pop Out] controls
   - Consolidated single auto-fading hover toolbar over active video
   - Magnetic tile drag grip (`⠿`) + scale-aware `scaledMinBounds()` minimums
   ========================================================================== */

import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { shouldMirrorCameraStream } from '../bridge/deviceManager';
import {
  availableCameras,
  connectedVoiceRoomId,
  deviceState,
  dockBackOsWindow,
  hangUpCall,
  isPanelPoppedOut,
  layoutConfig,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  openSettingsModal,
  popOutPanelToOsWindow,
  poppedOutWindows,
  remoteMediaStreams,
  remoteScreenPeers,
  remoteVoicePeers,
  scaledMinBounds,
  setScreenShareModalOpen,
  setSidetoneEnabled,
  sidetoneEnabled,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  uiScale,
  updateLayoutConfig,
  updateVideoTileLayout,
  userProfile,
  voiceRoomOccupants,
} from '../state/consoleStore';
import type {
  FloatingRect,
  MediaStageDockMode,
  VideoTileLayout,
  VideoTilePlacement,
} from '../types/nt98';
import { MediaStreamVideo } from './MediaStreamVideo';

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

function levelToPct(linear: number): number {
  if (linear <= 1e-5) return 0;
  const db = 20 * Math.log10(linear);
  return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Smooth rAF-throttled PointerEvent drag with pointer capture (works on WKWebView + WebView2). */
function startPointerDrag(e: PointerEvent, move: (dx: number, dy: number) => void): void {
  if (e.button !== 0) return;
  const el = e.currentTarget as HTMLElement;
  e.preventDefault();
  e.stopPropagation();
  const sx = e.clientX;
  const sy = e.clientY;
  let raf = 0;
  let dx = 0;
  let dy = 0;
  try {
    el.setPointerCapture(e.pointerId);
  } catch {
    /* capture unsupported */
  }
  const onMove = (ev: PointerEvent) => {
    dx = ev.clientX - sx;
    dy = ev.clientY - sy;
    if (!raf) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        move(dx, dy);
      });
    }
  };
  const onUp = (ev: PointerEvent) => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    try {
      el.releasePointerCapture(ev.pointerId);
    } catch {
      /* already released */
    }
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    move(ev.clientX - sx, ev.clientY - sy);
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
}

/** `0` = auto-fit 100% of visible stage height (uncropped full 16:9 / native aspect ratio, zero scroll clipping). */
const DEFAULT_TILE_HEIGHT = 0;

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function formatAspectLabel(w: number, h: number): string {
  if (w <= 0 || h <= 0) return '16:9';
  const ratio = w / h;
  if (Math.abs(ratio - 16 / 9) < 0.03) return '16:9';
  if (Math.abs(ratio - 9 / 16) < 0.03) return '9:16';
  if (Math.abs(ratio - 16 / 10) < 0.03) return '16:10';
  if (Math.abs(ratio - 4 / 3) < 0.03) return '4:3';
  if (Math.abs(ratio - 21 / 9) < 0.08) return '21:9';
  if (Math.abs(ratio - 32 / 9) < 0.08) return '32:9';
  const d = gcd(w, h);
  return `${Math.round(w / d)}:${Math.round(h / d)}`;
}

function defaultTileLayout(tileId: string): VideoTileLayout {
  return {
    tileId,
    placement: 'grid',
    heightPx: DEFAULT_TILE_HEIGHT,
    floatingRect: { x: 12, y: 12, width: 260, height: 158 },
  };
}

function tileLayoutOf(tileId: string): VideoTileLayout {
  const stored = layoutConfig().tileLayouts?.[tileId];
  const base = defaultTileLayout(tileId);
  if (!stored) return base;
  return {
    ...base,
    ...stored,
    floatingRect: { ...base.floatingRect, ...(stored.floatingRect ?? {}) },
  };
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/* --------------------------------------------------------------------------
   Tile resolution (data is looked up per-tile so frequent stat/thumbnail updates
   never re-create <video> elements)
   -------------------------------------------------------------------------- */

interface StageTileData {
  id: string;
  label: string;
  kind: 'camera' | 'screen';
  own: boolean;
  stream: MediaStream | null;
  thumbUrl: string | null;
  subtitle: string;
  muted: boolean;
  mirror: boolean;
}

function resolveTile(id: string): StageTileData | null {
  if (id === 'self:camera') {
    const cam = localCameraStream();
    if (!cam) return null;
    const activeCamLabel =
      availableCameras().find((c) => c.deviceId === deviceState().cameraDeviceId)?.label ?? '';
    return {
      id,
      label: 'Your Camera',
      kind: 'camera',
      own: true,
      stream: cam,
      thumbUrl: null,
      subtitle: `${userProfile().displayName} · ${deviceState().cameraResolution} @ ${deviceState().cameraFps} FPS`,
      muted: true,
      mirror: shouldMirrorCameraStream(cam, activeCamLabel),
    };
  }
  if (id === 'self:screen') {
    const scr = liveScreenStream();
    if (!scr || !liveScreenStats().active) return null;
    const st = liveScreenStats();
    return {
      id,
      label: 'Your Screen',
      kind: 'screen',
      own: true,
      stream: scr,
      thumbUrl: null,
      subtitle: `${st.width}×${st.height} @ ${st.measuredFps.toFixed(0)} FPS · ${(st.bitrateKbps / 1000).toFixed(1)} Mbps`,
      muted: true,
      mirror: false,
    };
  }

  const remote = remoteMediaStreams().find((e) => e.tileId === id && e.kind !== 'voice');
  if (remote) {
    const kindLabel = remote.kind === 'camera' ? 'Camera' : 'Screen';
    return {
      id,
      label: `@${remote.peerHandle} ${kindLabel}`,
      kind: remote.kind === 'camera' ? 'camera' : 'screen',
      own: false,
      stream: remote.stream,
      thumbUrl: null,
      subtitle: `Live WebRTC ${kindLabel.toLowerCase()} · end-to-end encrypted`,
      muted: remote.kind === 'camera',
      mirror: false,
    };
  }

  if (id.endsWith(':screen')) {
    const handle = id.slice(0, -':screen'.length);
    const thumb = remoteScreenPeers()[handle];
    if (thumb) {
      return {
        id,
        label: `@${handle} Screen`,
        kind: 'screen',
        own: false,
        stream: null,
        thumbUrl: thumb.url,
        subtitle: `Live screen preview (${thumb.frames} frames)`,
        muted: true,
        mirror: false,
      };
    }
  }
  return null;
}

const { stageTileIds } = createRoot(() => {
  const screenActive = createMemo(() => liveScreenStats().active);
  const ids = createMemo<string[]>(
    () => {
      const out: string[] = [];
      if (localCameraStream()) out.push('self:camera');
      if (liveScreenStream() && screenActive()) out.push('self:screen');
      const remoteScreenHandles = new Set<string>();
      for (const e of remoteMediaStreams()) {
        if (e.kind === 'voice') continue;
        out.push(e.tileId);
        if (e.kind === 'screen') remoteScreenHandles.add(e.peerHandle);
      }
      for (const handle of Object.keys(remoteScreenPeers())) {
        if (!remoteScreenHandles.has(handle)) out.push(`${handle}:screen`);
      }
      return out;
    },
    [],
    { equals: sameIds },
  );
  return { stageTileIds: ids };
});

export function mediaStageHasVideo(): boolean {
  return stageTileIds().length > 0;
}

export function mediaStageHasContent(): boolean {
  return (
    connectedVoiceRoomId() !== null ||
    liveVoiceStats().active ||
    liveScreenStats().active ||
    localCameraStream() !== null ||
    remoteMediaStreams().length > 0 ||
    Object.keys(remoteVoicePeers()).length > 0 ||
    Object.keys(remoteScreenPeers()).length > 0
  );
}

function idsWithPlacement(p: VideoTilePlacement) {
  return createMemo<string[]>(
    () => stageTileIds().filter((id) => tileLayoutOf(id).placement === p),
    [],
    { equals: sameIds },
  );
}

/* --------------------------------------------------------------------------
   Compact Dock Switcher
   -------------------------------------------------------------------------- */

const DOCK_BUTTONS: Array<{ mode: MediaStageDockMode; label: string; short: string; tip: string }> = [
  { mode: 'top', label: 'Top', short: 'T', tip: 'Dock the media stage above the chat.' },
  { mode: 'bottom', label: 'Bottom', short: 'B', tip: 'Dock the media stage below the chat.' },
  { mode: 'left', label: 'Left', short: 'L', tip: 'Dock the media stage to the left of the chat.' },
  { mode: 'right', label: 'Right', short: 'R', tip: 'Dock the media stage to the right of the chat.' },
  { mode: 'floating', label: 'Float', short: 'F', tip: 'Float the media stage inside the app window.' },
];

const DockButtons: Component = () => (
  <div class="nt98-dock-switcher" role="group" aria-label="Media stage dock position">
    <For each={DOCK_BUTTONS}>
      {(b) => (
        <button
          type="button"
          class={`win98-btn nt98-dock-btn ${
            layoutConfig().mediaStageDock === b.mode ? 'win98-btn-primary is-active' : ''
          }`}
          onClick={() => updateLayoutConfig({ mediaStageDock: b.mode, preset: 'custom' })}
          data-tip-title={`Dock ${b.label}`}
          data-tip={b.tip}
        >
          <span class="nt98-btn-label-full">{b.label}</span>
          <span class="nt98-btn-label-short">{b.short}</span>
        </button>
      )}
    </For>
  </div>
);

/* --------------------------------------------------------------------------
   Uncropped 16:9 Video Tile with Hover [Fit / Fill], [⛶] Focus & [⧉ Pop Out]
   -------------------------------------------------------------------------- */

const PLACEMENT_BUTTONS: Array<{ p: VideoTilePlacement; label: string; tip: string }> = [
  { p: 'grid', label: 'Grid', tip: 'Place tile in the auto-fit stage grid.' },
  { p: 'dock-left', label: 'Left', tip: 'Pin tile in the left stage column.' },
  { p: 'dock-right', label: 'Right', tip: 'Pin tile in the right stage column.' },
  { p: 'pip', label: 'PiP', tip: 'Float tile as picture-in-picture inside the stage.' },
];

const StageTileView: Component<{
  id: string;
  bodyRef: () => HTMLElement | undefined;
  focused: () => boolean;
  onToggleFocus: () => void;
}> = (props) => {
  let tileBodyEl: HTMLDivElement | undefined;
  const [fitMode, setFitMode] = createSignal<'contain' | 'cover'>('contain');
  const [intrinsicSize, setIntrinsicSize] = createSignal<{ w: number; h: number } | null>(null);
  const data = createMemo(() => resolveTile(props.id));
  const layout = createMemo(() => tileLayoutOf(props.id));
  const isPip = () => layout().placement === 'pip' && !props.focused();
  const hasManualHeight = () => !isPip() && !props.focused() && layout().heightPx > 0;
  const poppedWindow = createMemo(() =>
    poppedOutWindows().find((w) => w.kind === 'tile' && w.targetId === props.id),
  );
  const isPopped = () => isPanelPoppedOut('tile', props.id);

  const resizeHeight = (e: PointerEvent) => {
    const startH =
      layout().heightPx > 0
        ? layout().heightPx
        : Math.max(160, tileBodyEl?.clientHeight ?? 240);
    const minH = Math.max(120, scaledMinBounds().tileMinH);
    startPointerDrag(e, (_dx, dy) => {
      updateVideoTileLayout(props.id, { heightPx: clamp(Math.round(startH + dy), minH, 640) });
    });
  };

  const dragPip = (e: PointerEvent) => {
    const start = layout().floatingRect;
    const host = props.bodyRef();
    const maxX = Math.max(0, (host?.clientWidth ?? 800) - start.width);
    const maxY = Math.max(0, (host?.clientHeight ?? 600) - start.height);
    startPointerDrag(e, (dx, dy) => {
      const rect: FloatingRect = {
        ...start,
        x: clamp(Math.round(start.x + dx), 0, maxX),
        y: clamp(Math.round(start.y + dy), 0, maxY),
      };
      updateVideoTileLayout(props.id, { floatingRect: rect });
    });
  };

  const resizePip = (e: PointerEvent) => {
    const start = layout().floatingRect;
    const host = props.bodyRef();
    const minW = Math.max(150, scaledMinBounds().tileMinW);
    const minH = Math.max(100, scaledMinBounds().tileMinH);
    const maxW = Math.max(minW, (host?.clientWidth ?? 800) - start.x);
    const maxH = Math.max(minH, (host?.clientHeight ?? 600) - start.y);
    startPointerDrag(e, (dx, dy) => {
      const rect: FloatingRect = {
        ...start,
        width: clamp(Math.round(start.width + dx), minW, maxW),
        height: clamp(Math.round(start.height + dy), minH, maxH),
      };
      updateVideoTileLayout(props.id, { floatingRect: rect });
    });
  };

  const stop = () => {
    if (props.id === 'self:camera') void toggleCameraActive();
    else if (props.id === 'self:screen') void stopUncappedScreenShare();
  };

  const pipStyle = (): JSX.CSSProperties | undefined => {
    if (!isPip()) return undefined;
    const r = layout().floatingRect;
    return {
      position: 'absolute',
      left: `${r.x}px`,
      top: `${r.y}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    };
  };

  const formattedSubtitle = (baseSubtitle: string): string => {
    const dim = intrinsicSize();
    if (!dim || dim.w <= 0 || dim.h <= 0) return baseSubtitle;
    const aspect = formatAspectLabel(dim.w, dim.h);
    const resStr = `${dim.w}×${dim.h}`;
    if (baseSubtitle.includes(resStr)) {
      return `${baseSubtitle} (${aspect})`;
    }
    return `${baseSubtitle} · ${resStr} (${aspect})`;
  };

  return (
    <Show when={data()}>
      {(tile) => (
        <div
          class={`nt98-stage-tile ${isPip() ? 'is-pip' : ''} ${
            props.focused() ? 'is-focused' : ''
          } ${hasManualHeight() ? 'has-manual-height' : 'is-autofit'} ${
            tile().kind === 'screen' ? 'is-screen' : 'is-camera'
          }`}
          style={pipStyle()}
          data-tile-id={props.id}
        >
          <div
            class="nt98-stage-tile-bar"
            onPointerDown={(e) => {
              if (isPip()) dragPip(e);
            }}
            data-tip-title={isPip() ? 'Drag Floating Tile' : tile().label}
            data-tip={
              isPip()
                ? 'Drag this bar to move the floating picture-in-picture tile inside the stage.'
                : tile().subtitle
            }
          >
            <span class="nt98-stage-tile-title">
              <span
                class={`nt98-badge ${tile().kind === 'screen' ? 'nt98-badge-amber' : 'nt98-badge-green'}`}
              >
                {tile().label}
              </span>
            </span>

            <span class="nt98-stage-tile-tools" onPointerDown={(e) => e.stopPropagation()}>
              <button
                type="button"
                class={`win98-btn nt98-tile-btn ${fitMode() === 'cover' ? 'is-active' : ''}`}
                onClick={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
                data-tip-title="Toggle Video Fit / Fill"
                data-tip={
                  fitMode() === 'contain'
                    ? 'Currently Fit (uncropped full frame on black). Click for Fill (edge-to-edge).'
                    : 'Currently Fill (cropped to fill). Click for Fit (uncropped full frame).'
                }
              >
                {fitMode() === 'contain' ? 'Fit' : 'Fill'}
              </button>

              <button
                type="button"
                class={`win98-btn nt98-tile-btn ${props.focused() ? 'win98-btn-primary is-active' : ''}`}
                onClick={() => props.onToggleFocus()}
                data-tip-title={props.focused() ? 'Exit Focus View' : 'Focus Tile Fullscreen'}
                data-tip={
                  props.focused()
                    ? 'Return to the multi-tile stage grid.'
                    : 'Expand this video tile across the entire stage.'
                }
              >
                ⛶
              </button>

              <button
                type="button"
                class="win98-btn nt98-tile-btn"
                onClick={() => void popOutPanelToOsWindow('tile', tile().id, tile().label)}
                data-tip-title="Pop Out OS Window"
                data-tip="Detach this video stream into its own OS window (supports Pin On Top & Ghost Bar)."
              >
                ⧉ Pop Out
              </button>

              <Show when={!props.focused()}>
                <For each={PLACEMENT_BUTTONS}>
                  {(b) => (
                    <button
                      type="button"
                      class={`win98-btn nt98-tile-btn nt98-tile-placement-btn ${
                        layout().placement === b.p ? 'win98-btn-primary is-active' : ''
                      }`}
                      onClick={() => updateVideoTileLayout(props.id, { placement: b.p })}
                      data-tip-title={`${tile().label}: ${b.label}`}
                      data-tip={b.tip}
                    >
                      {b.label}
                    </button>
                  )}
                </For>
              </Show>

              <Show when={tile().own}>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger nt98-tile-btn"
                  onClick={stop}
                  data-tip-title={tile().kind === 'camera' ? 'Stop Camera' : 'Stop Share'}
                  data-tip={
                    tile().kind === 'camera'
                      ? 'Turn off your camera and release the webcam.'
                      : 'End your live screen broadcast immediately.'
                  }
                >
                  Stop
                </button>
              </Show>
            </span>
          </div>

          <div
            ref={tileBodyEl}
            class="nt98-stage-tile-body nt98-stage-video-frame"
            style={
              hasManualHeight()
                ? { height: `${Math.max(layout().heightPx, scaledMinBounds().tileMinH)}px`, flex: '0 0 auto' }
                : { flex: '1 1 0', 'min-height': '0' }
            }
          >
            <Show
              when={!isPopped()}
              fallback={
                <div class="nt98-popped-out-banner win98-inset">
                  <span>⧉ {tile().label} is popped out in an OS window.</span>
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary"
                    onClick={() => {
                      const w = poppedWindow();
                      if (w) void dockBackOsWindow(w.windowLabel);
                    }}
                  >
                    ↙ Click to Dock Back
                  </button>
                </div>
              }
            >
              <Show
                when={tile().stream}
                fallback={
                  <Show when={tile().thumbUrl}>
                    {(url) => (
                      <img
                        src={url()}
                        alt={tile().label}
                        class={`nt98-stream-video ${fitMode() === 'cover' ? 'is-cover' : 'is-contain'}`}
                        style={{ 'object-fit': fitMode() }}
                        onLoad={(e) => {
                          const img = e.currentTarget;
                          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                            setIntrinsicSize({ w: img.naturalWidth, h: img.naturalHeight });
                          }
                        }}
                      />
                    )}
                  </Show>
                }
              >
                {(stream) => (
                  <MediaStreamVideo
                    stream={stream()}
                    muted={tile().muted}
                    mirror={tile().mirror}
                    fit={fitMode()}
                    onIntrinsicSize={(w, h) => setIntrinsicSize({ w, h })}
                  />
                )}
              </Show>
            </Show>
          </div>

          <div class="nt98-stage-tile-foot">
            <span class="nt98-stage-tile-sub">{formattedSubtitle(tile().subtitle)}</span>
          </div>

          <Show when={!props.focused()}>
            <div
              class="nt98-tile-grip"
              onPointerDown={(e) => (isPip() ? resizePip(e) : resizeHeight(e))}
              onDblClick={() => {
                if (!isPip()) updateVideoTileLayout(props.id, { heightPx: 0 });
              }}
              data-tip-title="Resize Tile"
              data-tip={
                isPip()
                  ? 'Drag the corner to resize this floating tile.'
                  : 'Drag the bottom edge to set custom tile height, or double-click to auto-fit full 16:9.'
              }
            />
          </Show>
        </div>
      )}
    </Show>
  );
};

/* --------------------------------------------------------------------------
   The Media Stage
   -------------------------------------------------------------------------- */

export interface LiveVoiceScreenDeckProps {
  hideMagneticGrip?: boolean;
}

export const LiveVoiceScreenDeck: Component<LiveVoiceScreenDeckProps> = (props) => {
  let stageBodyRef: HTMLDivElement | undefined;
  const [focusedTileId, setFocusedTileId] = createSignal<string | null>(null);
  const [toolbarIdle, setToolbarIdle] = createSignal(false);
  let idleTimer: number | undefined;

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));
  const floating = () => layoutConfig().mediaStageDock === 'floating';
  const hasVideoTiles = createMemo(() => stageTileIds().length > 0);

  const gridIds = idsWithPlacement('grid');
  const dockLeftIds = idsWithPlacement('dock-left');
  const dockRightIds = idsWithPlacement('dock-right');
  const pipIds = idsWithPlacement('pip');

  const occupants = createMemo(() => {
    const room = connectedVoiceRoomId();
    return room ? voiceRoomOccupants(room) : [];
  });

  // Clear focus if focused tile disappeared
  createEffect(() => {
    const focused = focusedTileId();
    if (focused && !stageTileIds().includes(focused)) {
      setFocusedTileId(null);
    }
  });

  // Auto-fade consolidated stage toolbar after 2.4s idle over active video
  const bumpToolbarActivity = () => {
    setToolbarIdle(false);
    if (idleTimer !== undefined) window.clearTimeout(idleTimer);
    if (hasVideoTiles()) {
      idleTimer = window.setTimeout(() => {
        setToolbarIdle(true);
      }, 2400);
    }
  };

  createEffect(() => {
    if (!hasVideoTiles()) {
      setToolbarIdle(false);
      if (idleTimer !== undefined) window.clearTimeout(idleTimer);
    } else {
      bumpToolbarActivity();
    }
  });

  const [viewportSize, setViewportSize] = createSignal<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  });

  onMount(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && focusedTileId() !== null) {
        e.preventDefault();
        setFocusedTileId(null);
      }
    };
    const onWinResize = () => {
      setViewportSize({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener('keydown', onEsc);
    window.addEventListener('resize', onWinResize);
    onCleanup(() => {
      window.removeEventListener('keydown', onEsc);
      window.removeEventListener('resize', onWinResize);
    });
  });

  onCleanup(() => {
    if (idleTimer !== undefined) window.clearTimeout(idleTimer);
  });

  const minFloatY = () => Math.round(Math.max(28, 28 * uiScale()) + 4);

  const floatRect = (): FloatingRect => {
    const r = layoutConfig().mediaStageFloating;
    const bounds = scaledMinBounds();
    const minW = Math.max(300, bounds.centerMinW);
    const minH = hasVideoTiles() ? bounds.stageVideoMinH : bounds.stageVoiceMinH;
    const { w: vw, h: vh } = viewportSize();
    const topFloor = minFloatY();
    const width = clamp(r.width, minW, Math.max(minW, vw));
    const height = clamp(r.height, minH, Math.max(minH, vh - topFloor));
    return {
      width,
      height,
      x: clamp(r.x, 0, Math.max(0, vw - Math.min(width, 140))),
      y: clamp(r.y, topFloor, Math.max(topFloor, vh - 60)),
    };
  };

  const dragFloat = (e: PointerEvent) => {
    const start = floatRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const topFloor = minFloatY();
    startPointerDrag(e, (dx, dy) => {
      updateLayoutConfig({
        mediaStageFloating: {
          ...start,
          x: clamp(Math.round(start.x + dx), 0, Math.max(0, vw - 140)),
          y: clamp(Math.round(start.y + dy), topFloor, Math.max(topFloor, vh - 60)),
        },
        preset: 'custom',
      });
    });
  };

  const resizeFloat = (e: PointerEvent) => {
    const start = floatRect();
    const bounds = scaledMinBounds();
    const minW = Math.max(300, bounds.centerMinW);
    const minH = hasVideoTiles() ? bounds.stageVideoMinH : bounds.stageVoiceMinH;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    startPointerDrag(e, (dx, dy) => {
      updateLayoutConfig({
        mediaStageFloating: {
          ...start,
          width: clamp(Math.round(start.width + dx), minW, Math.max(minW, vw - start.x)),
          height: clamp(Math.round(start.height + dy), minH, Math.max(minH, vh - start.y)),
        },
        preset: 'custom',
      });
    });
  };

  const hasManualTileHeights = createMemo(() =>
    [...gridIds(), ...dockLeftIds(), ...dockRightIds()].some((id) => tileLayoutOf(id).heightPx > 0),
  );

  const gridTileCountAttr = createMemo(() => {
    const n = gridIds().length;
    if (n <= 1) return '1';
    if (n === 2) return '2';
    if (n <= 4) return '4';
    return 'many';
  });

  const renderCallControlsToolbar = (overlayMode: boolean) => (
    <div
      class={`nt98-stage-floating-toolbar ${overlayMode ? 'is-overlay' : 'is-docked'} nt98-toolbar-row win98-outset ${
        overlayMode && toolbarIdle() ? 'is-idle' : ''
      }`}
      role="toolbar"
      aria-label="Call Controls"
      onMouseEnter={() => {
        if (idleTimer !== undefined) window.clearTimeout(idleTimer);
        setToolbarIdle(false);
      }}
      onMouseLeave={() => {
        if (overlayMode) bumpToolbarActivity();
      }}
    >
      <button
        type="button"
        class={`win98-btn ${deviceState().micMuted ? 'win98-btn-danger is-active' : ''}`}
        onClick={toggleMicMute}
        data-tip-title={deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
        data-tip="Toggle your microphone audio."
      >
        <span class="nt98-btn-label-full">
          {deviceState().micMuted ? '🎤 Unmute' : '🎤 Mute'}
        </span>
        <span class="nt98-btn-label-short">{deviceState().micMuted ? '🎤✕' : '🎤'}</span>
      </button>

      <button
        type="button"
        class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
        onClick={toggleSpeakerDeafen}
        data-tip-title={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
        data-tip="Mute or restore incoming voice playback."
      >
        <span class="nt98-btn-label-full">
          {deviceState().speakerDeafened ? '🔇 Undeafen' : '🔊 Deafen'}
        </span>
        <span class="nt98-btn-label-short">
          {deviceState().speakerDeafened ? '🔇' : '🔊'}
        </span>
      </button>

      <button
        type="button"
        class={`win98-btn ${localCameraStream() ? 'win98-btn-primary is-active' : ''}`}
        onClick={() => void toggleCameraActive()}
        data-tip-title={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
        data-tip="Toggle your encrypted webcam stream."
      >
        <span class="nt98-btn-label-full">
          {localCameraStream() ? '📹 Cam: On' : '📹 Camera'}
        </span>
        <span class="nt98-btn-label-short">📹</span>
      </button>

      <button
        type="button"
        class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
        onClick={() =>
          liveScreenStats().active
            ? void stopUncappedScreenShare()
            : setScreenShareModalOpen(true)
        }
        data-tip-title={liveScreenStats().active ? 'Stop Screen Share' : 'Share Screen'}
        data-tip="Broadcast or stop broadcasting your screen at up to 240 FPS."
      >
        <span class="nt98-btn-label-full">
          {liveScreenStats().active ? '🖥 Stop Share' : '🖥 Screen Share'}
        </span>
        <span class="nt98-btn-label-short">🖥</span>
      </button>

      <button
        type="button"
        class="win98-btn"
        onClick={() =>
          void popOutPanelToOsWindow('stage', 'main', 'AGORA98 Voice & Video Stage')
        }
        data-tip-title="Pop Out Stage to OS Window"
        data-tip="Detach the entire Voice & Video Stage into a separate always-on-top OS window with Ghost Bar."
      >
        <span class="nt98-btn-label-full">Pop Out ⧉</span>
        <span class="nt98-btn-label-short">⧉</span>
      </button>

      <Show when={connectedVoiceRoomId() !== null}>
        <button
          type="button"
          class="win98-btn win98-btn-danger"
          onClick={() => hangUpCall()}
          data-tip-title="Disconnect Call"
          data-tip="Leave the voice room and stop mic, camera, and screen share."
        >
          <span class="nt98-btn-label-full">☎ Disconnect</span>
          <span class="nt98-btn-label-short">☎</span>
        </button>
      </Show>
    </div>
  );

  const stageInner = () => (
    <>
      {/* Minimal Stage Header: Magnetic Drag Handle + Room Status + Dock Position */}
      <div class="nt98-media-deck-header">
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap', 'min-width': 0 }}>
          <Show when={!props.hideMagneticGrip}>
            <span
              class="nt98-drag-handle"
              data-magnetic-tile="stage"
              data-magnetic-title="Voice & Video Stage"
              role="button"
              tabIndex={0}
              aria-label="Drag Media Stage to snap or pop out"
              data-tip-title="Magnetic Tile Grip"
              data-tip="Drag (24px+) to snap the Voice & Video Stage to Top, Bottom, Left, Right, or Pop Out OS Window."
            >
              ⠿
            </span>
          </Show>
          <span class="nt98-dot is-online" aria-hidden="true" />
          <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>Media Stage</strong>
          <Show when={occupants().length > 0}>
            <span class="nt98-badge nt98-badge-green">{occupants().length} in room</span>
          </Show>
        </div>

        <div class="nt98-stage-actions nt98-toolbar-row">
          <DockButtons />
          <button
            type="button"
            class={`win98-btn nt98-dock-btn ${sidetoneEnabled() ? 'win98-btn-amber is-active' : ''}`}
            onClick={() => setSidetoneEnabled(!sidetoneEnabled())}
            data-tip-title="Hear Myself (Sidetone)"
            data-tip="Monitor your own processed microphone locally. Keep off during calls to prevent echo."
          >
            <span class="nt98-btn-label-full">{sidetoneEnabled() ? '🔊 Monitor: On' : '🔊 Monitor'}</span>
            <span class="nt98-btn-label-short">🔊</span>
          </button>
          <button
            type="button"
            class="win98-btn nt98-dock-btn"
            onClick={() => openSettingsModal('audio-video')}
            data-tip-title="Audio & Video Settings"
            data-tip="Configure microphone, speakers, camera, and quality settings."
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Compact 1-Row Voice Telemetry Strip when Video/Screen Tiles are active (never steals 50% of video width!) */}
      <Show when={hasVideoTiles() && !focusedTileId() && (liveVoiceStats().active || remoteVoiceList().length > 0)}>
        <div
          class={`nt98-stage-voice-strip ${
            liveVoiceStats().gateOpen && !deviceState().micMuted ? 'is-speaking' : ''
          }`}
        >
          <div class="nt98-stage-voice-strip-left">
            <span
              class={`nt98-badge ${
                liveVoiceStats().active && !deviceState().micMuted ? 'nt98-badge-green' : ''
              }`}
            >
              Voice · {deviceState().micMuted ? 'Muted' : liveVoiceStats().source}
            </span>
            <span class="nt98-stage-voice-strip-meta">
              {liveVoiceStats().sampleRate / 1000} kHz ·{' '}
              {deviceState().micMuted
                ? 'Mic Muted'
                : liveVoiceStats().gateOpen
                  ? 'Speaking'
                  : 'Quiet'}
            </span>
            <Show when={liveVoiceStats().active}>
              <div class="nt98-stage-voice-mini-meters" aria-label="Microphone stereo level">
                <span class="nt98-vu-label">L</span>
                <div class="nt98-vu-track nt98-vu-track-mini">
                  <div
                    class="nt98-vu-fill"
                    style={{ width: `${levelToPct(liveVoiceStats().rmsL)}%` }}
                  />
                </div>
                <span class="nt98-vu-label">R</span>
                <div class="nt98-vu-track nt98-vu-track-mini">
                  <div
                    class="nt98-vu-fill"
                    style={{ width: `${levelToPct(liveVoiceStats().rmsR)}%` }}
                  />
                </div>
              </div>
            </Show>
          </div>

          <div class="nt98-stage-voice-strip-right">
            <Show when={occupants().length > 0}>
              <div class="nt98-stage-occupants">
                <For each={occupants()}>
                  {(m) => (
                    <span
                      class={`nt98-badge ${m.speaking ? 'nt98-badge-green' : ''}`}
                      data-tip-title={`@${m.handle}`}
                      data-tip={`${m.micMuted ? 'Mic muted' : 'Mic live'} · ${
                        m.cameraOn ? 'Camera on' : 'Camera off'
                      }${m.screenOn ? ' · Sharing screen' : ''}`}
                    >
                      {m.displayName || m.handle}
                      {m.micMuted ? ' 🔇' : ''}
                      {m.cameraOn ? ' 📹' : ''}
                      {m.screenOn ? ' 🖥' : ''}
                    </span>
                  )}
                </For>
              </div>
            </Show>
            <span class="nt98-stage-voice-strip-meta">
              {deviceState().voiceBitrateKbps} kbps Opus
            </span>
          </div>
        </div>
      </Show>

      {/* Stage Video & Voice Canvas */}
      <div
        class={`nt98-stage-body ${hasVideoTiles() ? 'has-video' : 'is-voice-only'}`}
        ref={stageBodyRef}
        onPointerMove={bumpToolbarActivity}
        onMouseEnter={bumpToolbarActivity}
      >
        <Show
          when={focusedTileId()}
          fallback={
            <div
              class={`nt98-stage-scroll ${
                hasVideoTiles() && !hasManualTileHeights() ? 'is-autofit' : ''
              }`}
            >
              <Show when={dockLeftIds().length > 0}>
                <div class="nt98-stage-col is-left">
                  <For each={dockLeftIds()}>
                    {(id) => (
                      <StageTileView
                        id={id}
                        bodyRef={() => stageBodyRef}
                        focused={() => false}
                        onToggleFocus={() => setFocusedTileId(id)}
                      />
                    )}
                  </For>
                </div>
              </Show>

              <div
                class={`nt98-media-deck-grid nt98-stage-grid ${
                  hasVideoTiles() && !hasManualTileHeights() ? 'is-autofit' : ''
                }`}
                data-tile-count={hasVideoTiles() ? gridTileCountAttr() : 'voice'}
              >
                {/* Full-width Voice Telemetry Pane ONLY when no video/screen tiles are active */}
                <Show when={!hasVideoTiles() && (liveVoiceStats().active || remoteVoiceList().length > 0)}>
                  <div
                    class={`nt98-media-pane ${
                      liveVoiceStats().gateOpen && !deviceState().micMuted ? 'is-speaking' : ''
                    }`}
                  >
                    <div class="nt98-media-pane-top">
                      <div
                        style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}
                      >
                        <span
                          class={`nt98-badge ${
                            liveVoiceStats().active && !deviceState().micMuted ? 'nt98-badge-green' : ''
                          }`}
                        >
                          Voice · {deviceState().micMuted ? 'Muted' : liveVoiceStats().source}
                        </span>
                        <span style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          {liveVoiceStats().sampleRate / 1000} kHz ·{' '}
                          {deviceState().micMuted
                            ? 'Mic Muted'
                            : liveVoiceStats().gateOpen
                              ? 'Speaking'
                              : 'Quiet'}
                        </span>
                      </div>
                      <span style={{ 'font-size': '0.65rem', color: 'var(--nt98-ui-muted)' }}>
                        {deviceState().voiceBitrateKbps} kbps Opus
                      </span>
                    </div>

                    <Show when={liveVoiceStats().active}>
                      <div class="nt98-vu-stack">
                        <div class="nt98-vu-row">
                          <span class="nt98-vu-label">L</span>
                          <div class="nt98-vu-track">
                            <div
                              class="nt98-vu-fill"
                              style={{ width: `${levelToPct(liveVoiceStats().rmsL)}%` }}
                            />
                            <div
                              class="nt98-vu-peak"
                              style={{ left: `${Math.min(98, levelToPct(liveVoiceStats().peakL))}%` }}
                            />
                          </div>
                        </div>
                        <div class="nt98-vu-row">
                          <span class="nt98-vu-label">R</span>
                          <div class="nt98-vu-track">
                            <div
                              class="nt98-vu-fill"
                              style={{ width: `${levelToPct(liveVoiceStats().rmsR)}%` }}
                            />
                            <div
                              class="nt98-vu-peak"
                              style={{ left: `${Math.min(98, levelToPct(liveVoiceStats().peakR))}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </Show>

                    <Show when={occupants().length > 0}>
                      <div class="nt98-stage-occupants">
                        <For each={occupants()}>
                          {(m) => (
                            <span
                              class={`nt98-badge ${m.speaking ? 'nt98-badge-green' : ''}`}
                              data-tip-title={`@${m.handle}`}
                              data-tip={`${m.micMuted ? 'Mic muted' : 'Mic live'} · ${
                                m.cameraOn ? 'Camera on' : 'Camera off'
                              }${m.screenOn ? ' · Sharing screen' : ''}`}
                            >
                              {m.displayName || m.handle}
                              {m.micMuted ? ' 🔇' : ''}
                              {m.cameraOn ? ' 📹' : ''}
                              {m.screenOn ? ' 🖥' : ''}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show when={remoteVoiceList().length > 0}>
                      <div class="nt98-remote-voice-list">
                        <For each={remoteVoiceList()}>
                          {(peer) => (
                            <div class="nt98-vu-row">
                              <span
                                style={{
                                  'min-width': '74px',
                                  color:
                                    peer.rms > 0.02
                                      ? 'var(--nt98-status-accent)'
                                      : 'var(--nt98-ui-text)',
                                  'font-size': '0.66rem',
                                }}
                              >
                                @{peer.handle}
                              </span>
                              <div class="nt98-vu-track">
                                <div
                                  class="nt98-vu-fill is-amber"
                                  style={{ width: `${levelToPct(peer.rms)}%` }}
                                />
                              </div>
                              <span
                                style={{
                                  'font-size': '0.64rem',
                                  color: 'var(--nt98-ui-muted)',
                                  'min-width': '48px',
                                  'text-align': 'right',
                                }}
                              >
                                {peer.rxPackets} rx
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>

                <For each={gridIds()}>
                  {(id) => (
                    <StageTileView
                      id={id}
                      bodyRef={() => stageBodyRef}
                      focused={() => false}
                      onToggleFocus={() => setFocusedTileId(id)}
                    />
                  )}
                </For>
              </div>

              <Show when={dockRightIds().length > 0}>
                <div class="nt98-stage-col is-right">
                  <For each={dockRightIds()}>
                    {(id) => (
                      <StageTileView
                        id={id}
                        bodyRef={() => stageBodyRef}
                        focused={() => false}
                        onToggleFocus={() => setFocusedTileId(id)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </div>
          }
        >
          {(tileId) => (
            <div class="nt98-stage-focused-wrap">
              <StageTileView
                id={tileId()}
                bodyRef={() => stageBodyRef}
                focused={() => true}
                onToggleFocus={() => setFocusedTileId(null)}
              />
            </div>
          )}
        </Show>

        {/* Floating PiP tiles (draggable inside the stage) */}
        <Show when={!focusedTileId()}>
          <For each={pipIds()}>
            {(id) => (
              <StageTileView
                id={id}
                bodyRef={() => stageBodyRef}
                focused={() => false}
                onToggleFocus={() => setFocusedTileId(id)}
              />
            )}
          </For>
        </Show>

        {/* Overlay Call Controls ONLY when a single video tile is expanded fullscreen ([⛶] Focus) */}
        <Show when={Boolean(focusedTileId())}>
          {renderCallControlsToolbar(true)}
        </Show>
      </div>

      {/* Docked Horizontal Call Controls Bar at the bottom of Media Stage in normal view (never overlaps video!) */}
      <Show when={!focusedTileId()}>
        {renderCallControlsToolbar(false)}
      </Show>
    </>
  );

  return (
    <Show when={mediaStageHasContent()}>
      <Show
        when={floating()}
        fallback={
          <section
            class="nt98-media-deck nt98-stage nt98-stage-panel win98-inset"
            aria-label="Live Voice, Camera, and Screen Share Stage"
          >
            {stageInner()}
          </section>
        }
      >
        <section
          class="nt98-media-deck nt98-stage nt98-stage-panel is-floating win98-outset"
          aria-label="Floating Media Stage"
          style={{
            left: `${floatRect().x}px`,
            top: `${floatRect().y}px`,
            width: `${floatRect().width}px`,
            height: `${floatRect().height}px`,
          }}
        >
          <div
            class="nt98-float-titlebar"
            onPointerDown={dragFloat}
            data-tip-title="Drag Media Stage"
            data-tip="Drag this title bar to move the floating media stage anywhere over the app."
          >
            <span class="nt98-float-title">▣ Media Stage — Floating</span>
            <button
              type="button"
              class="win98-btn nt98-caption-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => updateLayoutConfig({ mediaStageDock: 'top', preset: 'custom' })}
              data-tip-title="Dock Back"
              data-tip="Snap the floating media stage back into the top dock."
            >
              ▭
            </button>
          </div>
          {stageInner()}
          <div
            class="nt98-float-resize"
            onPointerDown={resizeFloat}
            data-tip-title="Resize Media Stage"
            data-tip="Drag the bottom-right corner to resize the floating media stage."
          />
        </section>
      </Show>
    </Show>
  );
};
