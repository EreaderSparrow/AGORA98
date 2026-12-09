/* ==========================================================================
   AGORA98 / NT98 v0.5.1 — Uncropped Media Stage & Live WebRTC Telemetry Deck
   - Pitch-black #000000 16:9 uncropped `object-fit: contain` framing by default
   - Synthesizes 1-on-1 DM call participants when connectedVoiceRoomId starts with `dm:`
   - Live WebRTC telemetry (rxWidth×rxHeight, FPS, kbps, codec, RTT ms, DIRECT P2P /
     CLOUDFLARE TURN, and SFRAME E2EE badge)
   - Magnetic tile drag grip (`⠿`) with Enter/Space keyboard dock-cycle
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
import { Portal } from 'solid-js/web';
import { shouldMirrorCameraStream } from '../bridge/deviceManager';
import {
  activeDmId,
  activeNavMode,
  availableCameras,
  callActive,
  callChatDrawerOpen,
  callSession,
  connectedVoiceRoomId,
  deviceState,
  dockBackOsWindow,
  friendsList,
  homeSubView,
  isMobileViewport,
  isPanelPoppedOut,
  knownMembersAcrossServers,
  layoutConfig,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  localHandle,
  openFriendDm,
  popOutPanelToOsWindow,
  poppedOutWindows,
  remoteMediaStreams,
  remoteScreenPeers,
  remoteVoicePeers,
  scaledMinBounds,
  screenShareConfig,
  servers,
  setHoverStatusHint,
  stopUncappedScreenShare,
  toggleCallChatDrawer,
  toggleCameraActive,
  uiScale,
  updateLayoutConfig,
  updateVideoTileLayout,
  userProfile,
  voiceRoomOccupants,
  webrtcCallTelemetry,
} from '../state/consoleStore';
import type {
  FloatingRect,
  MediaStageDockMode,
  PresenceMemberState,
  VideoTileLayout,
  VideoTilePlacement,
  WebRtcPeerMediaMetrics,
} from '../types/nt98';
import { MediaStreamVideo } from './MediaStreamVideo';
import { Nt98Icon } from './Nt98Icons';
import {
  closePeerAudioMenu,
  getPeerAudioPref,
  openPeerAudioMenu,
  peerAudioMenu,
  restoreAllPopoutHudClicks,
  setPeerAudioPref,
} from './stageLayoutHelper';

/* --------------------------------------------------------------------------
   TS2 / Discord Per-Participant 0..200% Volume & Local Mute Portal Popover
   -------------------------------------------------------------------------- */

const PEER_POPOVER_W = 252;
const PEER_POPOVER_H_EST = 154;
const PEER_POPOVER_H_MOBILE_EST = 228;
const SUPPORTS_DVH_POPOVER =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('height', '100dvh');

export const PeerAudioPopoverHost: Component = () => {
  let popRef: HTMLDivElement | undefined;

  createEffect(() => {
    const menu = peerAudioMenu();
    if (!menu || typeof window === 'undefined') return;

    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (popRef && t && !popRef.contains(t)) {
        closePeerAudioMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closePeerAudioMenu(true);
      }
    };
    const onResize = () => closePeerAudioMenu(false);

    const armId = window.setTimeout(() => {
      document.addEventListener('pointerdown', onPointerDown, true);
    }, 0);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);

    queueMicrotask(() => {
      popRef?.querySelector<HTMLElement>('input[type="range"]')?.focus();
    });

    onCleanup(() => {
      window.clearTimeout(armId);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    });
  });

  return (
    <Show when={peerAudioMenu()}>
      {(menu) => {
        const mobile = () => isMobileViewport();
        const pos = () => {
          const m = menu();
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
          const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
          const estH = mobile() ? PEER_POPOVER_H_MOBILE_EST : PEER_POPOVER_H_EST;
          const actualH =
            popRef?.offsetHeight && popRef.offsetHeight > 20 ? popRef.offsetHeight : estH;
          const clampedH = Math.min(actualH, Math.max(120, vh - 12));
          const left = Math.max(6, Math.min(m.x, vw - PEER_POPOVER_W - 6));
          const belowTop = m.y + 4;
          const aboveTop = m.y - clampedH - 8;
          const top =
            belowTop + clampedH <= vh - 6 || aboveTop < 6
              ? Math.max(6, Math.min(belowTop, vh - clampedH - 6))
              : Math.max(6, aboveTop);
          return { left: Math.round(left), top: Math.round(top) };
        };
        const pref = () => getPeerAudioPref(menu().handle);
        const rowStyle = {
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          gap: '8px',
        } as const;

        return (
          <Portal>
            <div
              ref={popRef}
              role="dialog"
              aria-modal="false"
              aria-label={`Local audio for ${menu().label}`}
              class="nt98-peer-audio-popover win98-window-frame"
              data-testid="nt98-peer-audio-popover"
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'fixed',
                left: `${pos().left}px`,
                top: `${pos().top}px`,
                width: `${PEER_POPOVER_W}px`,
                'max-width': 'calc(100vw - 12px)',
                'max-height': SUPPORTS_DVH_POPOVER
                  ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 12px)'
                  : 'calc(100vh - 12px)',
                'overflow-y': 'auto',
                'z-index': 'var(--nt98-z-dropdown, 320)',
                padding: '8px',
                display: 'flex',
                'flex-direction': 'column',
                gap: mobile() ? '10px' : '6px',
                'background-color': 'var(--nt98-ui-panel)',
                'font-size': mobile() ? '14px' : '11px',
              }}
            >
              <div style={rowStyle}>
                <strong
                  class="nt98-ellipsis"
                  style={{ color: 'var(--nt98-ui-text-bright)' }}
                  title={menu().label}
                >
                  <Nt98Icon name="volume-sliders" /> {menu().label}
                </strong>
                <button
                  type="button"
                  class="win98-btn nt98-tile-btn"
                  style={
                    mobile()
                      ? {
                          'min-width': 'var(--nt98-mobile-touch-min, 48px)',
                          'min-height': 'var(--nt98-mobile-touch-min, 48px)',
                        }
                      : undefined
                  }
                  aria-label="Close local audio controls"
                  onClick={() => closePeerAudioMenu(true)}
                >
                  <Nt98Icon name="x" />
                </button>
              </div>

              <label style={{ ...rowStyle, 'flex-wrap': 'wrap' }}>
                <span>Local volume</span>
                <strong
                  style={{
                    color: pref().muted ? 'var(--nt98-status-danger)' : 'var(--nt98-status-accent)',
                  }}
                >
                  {pref().muted ? 'LOCAL MUTED' : `${pref().volumePct}%`}
                </strong>
                <input
                  type="range"
                  min="0"
                  max="200"
                  step="5"
                  class="nt98-range"
                  data-testid="nt98-peer-audio-slider"
                  style={{
                    width: '100%',
                    'min-height': mobile() ? 'var(--nt98-mobile-touch-min, 48px)' : undefined,
                  }}
                  value={pref().volumePct}
                  aria-label={`Local volume for ${menu().label}, 0 to 200 percent`}
                  onInput={(e) =>
                    setPeerAudioPref(menu().handle, { volumePct: Number(e.currentTarget.value) })
                  }
                />
              </label>

              <div style={{ ...rowStyle, gap: mobile() ? 'var(--nt98-mobile-touch-gap, 8px)' : '6px' }}>
                <button
                  type="button"
                  class="win98-btn"
                  data-testid="nt98-peer-audio-reset"
                  style={
                    mobile()
                      ? { 'min-height': 'var(--nt98-mobile-touch-min, 48px)', flex: 1 }
                      : { flex: 1 }
                  }
                  onClick={() => setPeerAudioPref(menu().handle, { volumePct: 100 })}
                >
                  100%
                </button>
                <button
                  type="button"
                  class={`win98-btn ${pref().muted ? 'win98-btn-amber is-active' : ''}`}
                  data-testid="nt98-peer-audio-mute"
                  style={
                    mobile()
                      ? { 'min-height': 'var(--nt98-mobile-touch-min, 48px)', flex: 1 }
                      : { flex: 1 }
                  }
                  aria-pressed={pref().muted}
                  onClick={() => setPeerAudioPref(menu().handle, { muted: !pref().muted })}
                >
                  <Nt98Icon name={pref().muted ? 'speaker-off' : 'speaker'} />{' '}
                  {pref().muted ? 'Unmute' : 'Local Mute'}
                </button>
              </div>
            </div>
          </Portal>
        );
      }}
    </Show>
  );
};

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

function monogramOf(displayName: string, handle: string): string {
  const src = (displayName || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return (src.slice(0, 2) || 'A9').toUpperCase();
}

const STAGE_DOCK_ORDER: ReadonlyArray<MediaStageDockMode> = [
  'top',
  'bottom',
  'left',
  'right',
  'floating',
];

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
  peerHandle: string | null;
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
      peerHandle: null,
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
    const fpsVal = st.measuredFps > 0 ? Math.round(st.measuredFps) : screenShareConfig().fps;
    return {
      id,
      peerHandle: null,
      label: 'Your Screen',
      kind: 'screen',
      own: true,
      stream: scr,
      thumbUrl: null,
      subtitle: `${st.width}×${st.height} @ ${fpsVal} FPS · ${(st.bitrateKbps / 1000).toFixed(1)} Mbps`,
      muted: true,
      mirror: false,
    };
  }

  const remote = remoteMediaStreams().find((e) => e.tileId === id && e.kind !== 'voice');
  if (remote) {
    const kindLabel = remote.kind === 'camera' ? 'Camera' : 'Screen';
    const hasAudio = (remote.stream.getAudioTracks?.().length ?? 0) > 0;
    return {
      id,
      peerHandle: remote.peerHandle,
      label: `@${remote.peerHandle} ${kindLabel}`,
      kind: remote.kind === 'camera' ? 'camera' : 'screen',
      own: false,
      stream: remote.stream,
      thumbUrl: null,
      subtitle: `Live WebRTC ${kindLabel.toLowerCase()}${hasAudio ? ' + audio' : ''} · end-to-end encrypted`,
      // RemoteVoiceAudioSinks pumps both voice and screen-share audio tracks with gain/deafen/sink routing
      muted: true,
      mirror: false,
    };
  }

  if (id.endsWith(':screen')) {
    const handle = id.slice(0, -':screen'.length);
    const thumb = remoteScreenPeers()[handle];
    if (thumb) {
      return {
        id,
        peerHandle: handle,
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

  const formattedSubtitle = (tile: StageTileData): string => {
    const dim = intrinsicSize();
    const snap = webrtcCallTelemetry();
    const peerMetrics: WebRtcPeerMediaMetrics | undefined = tile.peerHandle
      ? snap.peers[tile.peerHandle]
      : Object.values(snap.peers)[0];

    if (!tile.own && peerMetrics) {
      const w = peerMetrics.rxWidth || dim?.w || 0;
      const h = peerMetrics.rxHeight || dim?.h || 0;
      const parts: string[] = [];
      if (w > 0 && h > 0) {
        parts.push(`${w}×${h} (${formatAspectLabel(w, h)})`);
      }
      if (peerMetrics.rxFps > 0) {
        parts.push(`${Math.round(peerMetrics.rxFps)} FPS`);
      }
      if (peerMetrics.rxVideoBitrateKbps > 0) {
        parts.push(`${Math.round(peerMetrics.rxVideoBitrateKbps)} kbps`);
      }
      if (peerMetrics.videoCodec) {
        parts.push(peerMetrics.videoCodec);
      }
      if (peerMetrics.rttMs > 0) {
        parts.push(`${Math.round(peerMetrics.rttMs)} ms`);
      }
      parts.push(peerMetrics.usingTurnRelay ? 'CLOUDFLARE TURN' : 'DIRECT P2P');
      if (parts.length > 1) return parts.join(' · ');
    }

    if (tile.own && tile.kind === 'screen') {
      const st = liveScreenStats();
      const w = dim?.w || st.width || peerMetrics?.txWidth || 0;
      const h = dim?.h || st.height || peerMetrics?.txHeight || 0;
      const fps = Math.round(st.measuredFps || screenShareConfig().fps || peerMetrics?.txFps || 0);
      const parts: string[] = [];
      if (w > 0 && h > 0) {
        parts.push(`${w}×${h} (${formatAspectLabel(w, h)})`);
      }
      if (fps > 0) {
        parts.push(`${fps} FPS`);
      }
      const kbps = Math.round(peerMetrics?.txVideoBitrateKbps || st.bitrateKbps || 0);
      if (kbps > 0) {
        parts.push(`TX ${kbps} kbps`);
      }
      if (peerMetrics?.videoCodec) parts.push(peerMetrics.videoCodec);
      if (parts.length > 0) return parts.join(' · ');
    }

    if (tile.own && peerMetrics && peerMetrics.txVideoBitrateKbps > 0) {
      const w = dim?.w || peerMetrics.txWidth || 0;
      const h = dim?.h || peerMetrics.txHeight || 0;
      const fps = Math.round(peerMetrics.txFps || deviceState().cameraFps || 0);
      const parts: string[] = [];
      if (w > 0 && h > 0) {
        parts.push(`${w}×${h} (${formatAspectLabel(w, h)})`);
      }
      if (fps > 0) {
        parts.push(`${fps} FPS`);
      }
      parts.push(`TX ${Math.round(peerMetrics.txVideoBitrateKbps)} kbps`);
      if (peerMetrics.videoCodec) parts.push(peerMetrics.videoCodec);
      return parts.join(' · ');
    }

    const baseSubtitle = tile.subtitle;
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
            onContextMenu={(e) => {
              const peer = tile().peerHandle;
              if (!tile().own && peer) {
                e.preventDefault();
                openPeerAudioMenu(peer, `@${peer}`, { x: e.clientX, y: e.clientY }, e.currentTarget);
              }
            }}
            data-tip-title={isPip() ? 'Drag Floating Tile' : tile().label}
            data-tip={
              isPip()
                ? 'Drag this bar to move the floating picture-in-picture tile inside the stage.'
                : formattedSubtitle(tile())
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
              <Show when={!tile().own && tile().peerHandle}>
                {(peer) => {
                  const pref = () => getPeerAudioPref(peer());
                  return (
                    <button
                      type="button"
                      class={`win98-btn nt98-tile-btn ${
                        pref().muted
                          ? 'win98-btn-danger is-active'
                          : pref().volumePct !== 100
                            ? 'win98-btn-primary is-active'
                            : ''
                      }`}
                      aria-label={`Local volume and mute for @${peer()}`}
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        openPeerAudioMenu(
                          peer(),
                          `@${peer()}`,
                          { x: r.left, y: r.bottom },
                          e.currentTarget,
                        );
                      }}
                      data-tip-title={`Local Audio: @${peer()}`}
                      data-tip={`Adjust local 0–200% volume (${pref().muted ? 'Muted' : `${pref().volumePct}%`}) or locally mute @${peer()}.`}
                    >
                      <Nt98Icon name={pref().muted ? 'speaker-off' : 'volume-sliders'} />
                      <Show when={pref().muted || pref().volumePct !== 100}>
                        <span>{pref().muted ? '0%' : `${pref().volumePct}%`}</span>
                      </Show>
                    </button>
                  );
                }}
              </Show>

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
                aria-label={props.focused() ? 'Exit Focus View' : 'Focus Tile Fullscreen'}
                aria-pressed={props.focused()}
                onClick={() => props.onToggleFocus()}
                data-tip-title={props.focused() ? 'Exit Focus View' : 'Focus Tile Fullscreen'}
                data-tip={
                  props.focused()
                    ? 'Return to the multi-tile stage grid.'
                    : 'Expand this video tile across the entire stage.'
                }
              >
                <Nt98Icon name={props.focused() ? 'minimize' : 'maximize'} />
              </button>

              <button
                type="button"
                class="win98-btn nt98-tile-btn"
                onClick={() => void popOutPanelToOsWindow('tile', tile().id, tile().label)}
                data-tip-title="Pop Out OS Window"
                data-tip="Detach this video stream into its own OS window (supports Pin On Top & Ghost Bar)."
              >
                <Nt98Icon name="popout" /> <span>Pop Out</span>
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
            data-testid="nt98-stage-video-frame"
            style={
              hasManualHeight()
                ? {
                    height: `${Math.max(layout().heightPx, scaledMinBounds().tileMinH)}px`,
                    flex: '0 0 auto',
                  }
                : { flex: '1 1 0', 'min-height': props.focused() ? '160px' : '140px' }
            }
          >
            <Show
              when={!isPopped()}
              fallback={
                <div class="nt98-popped-out-banner win98-inset">
                  <span>
                    <Nt98Icon name="popout" /> {tile().label} is popped out in an OS window.
                  </span>
                  <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      onClick={() => {
                        const w = poppedWindow();
                        void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                      }}
                      data-tip-title="Restore Popout HUD Clicks"
                      data-tip="Re-enable mouse clicks if Ghost Click-Through was turned on in this popped-out video tile."
                    >
                      <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-primary"
                      onClick={() => {
                        const w = poppedWindow();
                        if (w) void dockBackOsWindow(w.windowLabel);
                      }}
                    >
                      <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                    </button>
                  </div>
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
            <span class="nt98-stage-tile-sub">{formattedSubtitle(tile())}</span>
          </div>

          <Show when={!props.focused()}>
            <div
              class="nt98-tile-grip"
              role="separator"
              tabIndex={0}
              aria-label={`Resize ${tile().label} tile (Arrow keys to resize, Enter to auto-fit)`}
              onPointerDown={(e) => (isPip() ? resizePip(e) : resizeHeight(e))}
              onDblClick={() => {
                if (!isPip()) updateVideoTileLayout(props.id, { heightPx: 0 });
              }}
              onKeyDown={(e) => {
                if (isPip()) {
                  const r = layout().floatingRect;
                  const minW = Math.max(150, scaledMinBounds().tileMinW);
                  const minH = Math.max(100, scaledMinBounds().tileMinH);
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                    e.preventDefault();
                    updateVideoTileLayout(props.id, {
                      floatingRect: {
                        ...r,
                        width: Math.max(minW, r.width + (e.key === 'ArrowRight' ? 16 : -16)),
                      },
                    });
                  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    updateVideoTileLayout(props.id, {
                      floatingRect: {
                        ...r,
                        height: Math.max(minH, r.height + (e.key === 'ArrowDown' ? 16 : -16)),
                      },
                    });
                  }
                  return;
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const curH =
                    layout().heightPx > 0
                      ? layout().heightPx
                      : Math.max(160, tileBodyEl?.clientHeight ?? 240);
                  const minH = Math.max(140, scaledMinBounds().tileMinH);
                  updateVideoTileLayout(props.id, {
                    heightPx: clamp(curH + (e.key === 'ArrowDown' ? 16 : -16), minH, 640),
                  });
                } else if (e.key === 'Enter' || e.key === 'Home') {
                  e.preventDefault();
                  updateVideoTileLayout(props.id, { heightPx: 0 });
                }
              }}
              data-tip-title="Resize Tile"
              data-tip={
                isPip()
                  ? 'Drag the corner or press Arrow keys to resize this floating tile.'
                  : 'Drag the bottom edge (or press ArrowUp/ArrowDown) to set custom tile height; double-click or press Enter to auto-fit full 16:9.'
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

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));
  const floating = () => layoutConfig().mediaStageDock === 'floating';
  const hasVideoTiles = createMemo(() => stageTileIds().length > 0);

  const gridIds = idsWithPlacement('grid');
  const dockLeftIds = idsWithPlacement('dock-left');
  const dockRightIds = idsWithPlacement('dock-right');
  const pipIds = idsWithPlacement('pip');

  // Synthesize the 2 DM call participants when connectedVoiceRoomId()?.startsWith('dm:')
  const occupants = createMemo<PresenceMemberState[]>(() => {
    const room = connectedVoiceRoomId();
    if (!room) return [];
    const base = voiceRoomOccupants(room);
    if (!room.startsWith('dm:')) return base;

    const myH = localHandle();
    const prof = userProfile();
    const dev = deviceState();
    const selfSpeaking = liveVoiceStats().gateOpen && !dev.micMuted;
    const selfEntry: PresenceMemberState = {
      handle: myH,
      displayName: prof.displayName,
      avatarColor: prof.avatarColor || '#2bd968',
      online: true,
      voiceRoomId: room,
      micMuted: dev.micMuted,
      speakerDeafened: dev.speakerDeafened,
      cameraOn: Boolean(localCameraStream()),
      screenOn: liveScreenStats().active,
      speaking: selfSpeaking,
      lastSeenMs: Date.now(),
    };

    const parts = room.split(':').slice(1);
    const peerHandle =
      callSession().peerHandle ||
      parts.find((h) => h && h !== myH) ||
      parts[0] ||
      '';
    if (!peerHandle || peerHandle === myH) {
      return [selfEntry];
    }

    const existingPeer = base.find((m) => m.handle === peerHandle);
    const friendRec = friendsList().find((f) => f.handle === peerHandle);
    const knownMember = knownMembersAcrossServers().find((m) => m.handle === peerHandle);
    const peerTelemetry = webrtcCallTelemetry().peers[peerHandle];
    const peerVoice = remoteVoicePeers()[peerHandle];
    const peerStreams = remoteMediaStreams().filter((e) => e.peerHandle === peerHandle);
    const peerCameraOn =
      existingPeer?.cameraOn || peerStreams.some((e) => e.kind === 'camera');
    const peerScreenOn =
      existingPeer?.screenOn ||
      peerStreams.some((e) => e.kind === 'screen') ||
      Boolean(remoteScreenPeers()[peerHandle]);
    const peerSpeaking =
      Boolean(existingPeer?.speaking) ||
      (peerVoice?.rms ?? 0) > 0.02 ||
      (peerTelemetry?.rxAudioLevel ?? 0) > 0.02;
    const peerConnected =
      callSession().phase === 'active' ||
      Boolean(existingPeer) ||
      Boolean(peerTelemetry) ||
      Boolean(peerVoice) ||
      peerStreams.length > 0;

    const peerEntry: PresenceMemberState = {
      handle: peerHandle,
      displayName:
        existingPeer?.displayName ||
        callSession().peerDisplayName ||
        friendRec?.displayName ||
        knownMember?.displayName ||
        `@${peerHandle}`,
      avatarColor:
        existingPeer?.avatarColor ||
        friendRec?.avatarColor ||
        knownMember?.avatarColor ||
        '#38c6d9',
      online: peerConnected || Boolean(friendRec?.online),
      voiceRoomId: peerConnected ? room : null,
      micMuted: Boolean(existingPeer?.micMuted),
      speakerDeafened: Boolean(existingPeer?.speakerDeafened),
      cameraOn: peerCameraOn,
      screenOn: peerScreenOn,
      speaking: peerSpeaking,
      lastSeenMs: Date.now(),
    };

    return [selfEntry, peerEntry];
  });

  const stageTargetTitle = createMemo(() => {
    const room = connectedVoiceRoomId();
    if (!room) return 'Media Stage';
    if (room.startsWith('dm:')) {
      const myH = localHandle();
      const peer =
        callSession().peerHandle ||
        room
          .split(':')
          .slice(1)
          .find((h) => h && h !== myH) ||
        'peer';
      return callSession().phase === 'outgoing_ringing'
        ? `Calling @${peer}...`
        : `Call with @${peer}`;
    }
    for (const srv of servers()) {
      const vr = srv.voiceRooms.find((v) => v.id === room);
      if (vr) return `${vr.name} — ${srv.name}`;
    }
    return 'Media Stage';
  });

  const primaryVideoMetrics = createMemo<WebRtcPeerMediaMetrics | null>(() => {
    const peers = Object.values(webrtcCallTelemetry().peers);
    if (peers.length === 0) return null;
    return (
      peers.find((p) => p.rxWidth > 0 || p.txWidth > 0 || p.rxVideoBitrateKbps > 0 || p.txVideoBitrateKbps > 0) ??
      peers[0] ??
      null
    );
  });

  const cycleStageDockOnKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      const cur = layoutConfig().mediaStageDock;
      const idx = STAGE_DOCK_ORDER.indexOf(cur);
      const next = STAGE_DOCK_ORDER[(idx + 1) % STAGE_DOCK_ORDER.length];
      updateLayoutConfig({ mediaStageDock: next, preset: 'custom' });
      setHoverStatusHint(`Media Stage docked: ${next}.`);
    }
  };

  // Clear focus if focused tile disappeared
  createEffect(() => {
    const focused = focusedTileId();
    if (focused && !stageTileIds().includes(focused)) {
      setFocusedTileId(null);
    }
  });

  const [viewportSize, setViewportSize] = createSignal<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  });

  const [stageBodyCompact, setStageBodyCompact] = createSignal(false);
  let stageBodyRo: ResizeObserver | null = null;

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

    if (typeof ResizeObserver !== 'undefined') {
      stageBodyRo = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const h = entry.contentRect.height;
          if (h > 0) setStageBodyCompact(h < 196);
        }
      });
      if (stageBodyRef) stageBodyRo.observe(stageBodyRef);
    }

    onCleanup(() => {
      window.removeEventListener('keydown', onEsc);
      window.removeEventListener('resize', onWinResize);
      stageBodyRo?.disconnect();
      stageBodyRo = null;
    });
  });

  const bindStageBodyRef = (el: HTMLDivElement) => {
    stageBodyRef = el;
    stageBodyRo?.disconnect();
    if (el) {
      stageBodyRo?.observe(el);
      const h = el.getBoundingClientRect().height;
      if (h > 0) setStageBodyCompact(h < 196);
    }
  };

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

  // Unified participant roster (includes self + DM peer or server voice occupants, plus local-only preview fallback)
  const displayParticipants = createMemo<PresenceMemberState[]>(() => {
    const base = occupants();
    if (base.length > 0) return base;
    if (
      !liveVoiceStats().active &&
      !localCameraStream() &&
      !liveScreenStats().active &&
      remoteVoiceList().length === 0
    ) {
      return [];
    }
    const myH = localHandle();
    const prof = userProfile();
    const dev = deviceState();
    const out: PresenceMemberState[] = [
      {
        handle: myH,
        displayName: prof.displayName,
        avatarColor: prof.avatarColor || '#2bd968',
        online: true,
        voiceRoomId: connectedVoiceRoomId(),
        micMuted: dev.micMuted,
        speakerDeafened: dev.speakerDeafened,
        cameraOn: Boolean(localCameraStream()),
        screenOn: liveScreenStats().active,
        speaking: liveVoiceStats().gateOpen && !dev.micMuted,
        lastSeenMs: Date.now(),
      },
    ];
    for (const rp of remoteVoiceList()) {
      if (rp.handle === myH) continue;
      out.push({
        handle: rp.handle,
        displayName: `@${rp.handle}`,
        avatarColor: '#38c6d9',
        online: true,
        voiceRoomId: connectedVoiceRoomId(),
        micMuted: false,
        speakerDeafened: false,
        cameraOn: remoteMediaStreams().some(
          (e) => e.peerHandle === rp.handle && e.kind === 'camera',
        ),
        screenOn: remoteMediaStreams().some(
          (e) => e.peerHandle === rp.handle && e.kind === 'screen',
        ),
        speaking: rp.rms > 0.02,
        lastSeenMs: Date.now(),
      });
    }
    return out;
  });

  // Consistent 0..100% live sound meter computed identically for EVERY participant (local & remote)
  const participantAudioPct = (m: PresenceMemberState): number => {
    if (m.micMuted) return 0;
    if (m.handle === localHandle()) {
      if (!liveVoiceStats().active) return 0;
      return levelToPct(Math.max(liveVoiceStats().rmsL, liveVoiceStats().rmsR));
    }
    const peerPref = getPeerAudioPref(m.handle);
    if (peerPref.muted || peerPref.volumePct <= 0) return 0;
    const gainScale = peerPref.volumePct / 100;
    const raw = Math.max(
      remoteVoicePeers()[m.handle]?.rms ?? 0,
      webrtcCallTelemetry().peers[m.handle]?.rxAudioLevel ?? 0,
    );
    if (raw > 1e-5) return levelToPct(raw * gainScale);
    return m.speaking ? Math.min(100, Math.round(36 * gainScale)) : 0;
  };

  const dmCallPeerHandle = createMemo<string | null>(() => {
    const room = connectedVoiceRoomId() ?? callSession().roomId;
    if (!room || !room.startsWith('dm:')) return callSession().peerHandle || null;
    const myH = localHandle();
    return (
      callSession().peerHandle ||
      room
        .split(':')
        .slice(1)
        .find((h) => h && h !== myH) ||
      null
    );
  });

  const hasSideChatTarget = createMemo<boolean>(() => {
    if (activeNavMode() !== 'home') return true;
    if (homeSubView() === 'dms' && activeDmId()) return true;
    return Boolean(dmCallPeerHandle());
  });

  const handleToggleSideChat = () => {
    if (activeNavMode() === 'home' && (homeSubView() !== 'dms' || !activeDmId())) {
      const peer = dmCallPeerHandle();
      if (peer) {
        openFriendDm(peer);
        if (!callChatDrawerOpen()) toggleCallChatDrawer();
      }
      return;
    }
    toggleCallChatDrawer();
  };

  const stageInner = () => (
    <>
      {/* Stage Header: Magnetic Drag Handle + Call Target + Live WebRTC Telemetry + Pop Out & Chat Drawer Toggle */}
      <div class="nt98-media-deck-header">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            gap: '6px',
            'flex-wrap': 'wrap',
            'min-width': 0,
          }}
        >
          <Show when={!props.hideMagneticGrip}>
            <span
              class="nt98-drag-handle"
              data-magnetic-tile="stage"
              data-magnetic-title="Voice & Video Stage"
              role="button"
              tabIndex={0}
              onKeyDown={cycleStageDockOnKeyDown}
              aria-label="Drag Media Stage to snap or pop out (Enter or Space to cycle dock)"
              data-tip-title="Magnetic Tile Grip"
              data-tip="Drag (24px+) to snap the Voice & Video Stage to Top, Bottom, Left, Right, or Pop Out OS Window. Press Enter or Space to cycle dock position."
            >
              ⠿
            </span>
          </Show>
          <span class="nt98-dot is-online" aria-hidden="true" />
          <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>{stageTargetTitle()}</strong>
          <Show when={displayParticipants().length > 0}>
            <span class="nt98-badge nt98-badge-green">{displayParticipants().length} in call</span>
          </Show>
        </div>

        <div class="nt98-stage-actions nt98-toolbar-row">
          <span
            class="nt98-badge nt98-badge-green"
            data-tip-title="Media Encryption"
            data-tip={
              webrtcCallTelemetry().sframeMediaEncrypted
                ? 'End-to-end encrypted with WebRTC Encoded Transform SFrame AES-128-GCM + DTLS-SRTP.'
                : 'Encrypted peer-to-peer WebRTC media transport.'
            }
          >
            <Nt98Icon name="lock" />{' '}
            {webrtcCallTelemetry().sframeMediaEncrypted ? 'SFRAME E2EE' : 'E2EE MEDIA'}
          </span>

          <Show when={webrtcCallTelemetry().activePeers > 0}>
            <span
              class={`nt98-badge ${
                webrtcCallTelemetry().usingTurnRelay ? 'nt98-badge-amber' : 'nt98-badge-green'
              }`}
              data-tip-title="ICE Transport Path"
              data-tip={
                webrtcCallTelemetry().usingTurnRelay
                  ? 'Routed via Cloudflare Anycast TURN relay (ciphertext only).'
                  : 'Direct peer-to-peer UDP/ICE media link.'
              }
            >
              {webrtcCallTelemetry().usingTurnRelay ? 'CLOUDFLARE TURN' : 'DIRECT P2P'}
            </span>

            <Show when={webrtcCallTelemetry().avgRttMs > 0}>
              <span
                class="nt98-badge"
                data-tip-title="Round-Trip Latency"
                data-tip={`Live WebRTC ICE candidate-pair RTT: ${Math.round(webrtcCallTelemetry().avgRttMs)} ms`}
              >
                {Math.round(webrtcCallTelemetry().avgRttMs)} ms
              </span>
            </Show>

            <Show when={primaryVideoMetrics()}>
              {(vm) => (
                <Show
                  when={
                    vm().rxWidth > 0 ||
                    vm().txWidth > 0 ||
                    vm().rxVideoBitrateKbps > 0 ||
                    vm().txVideoBitrateKbps > 0
                  }
                >
                  <span
                    class="nt98-badge"
                    data-tip-title="Live Video Telemetry"
                    data-tip={`TX ${Math.round(vm().txVideoBitrateKbps)} kbps · RX ${Math.round(vm().rxVideoBitrateKbps)} kbps · Dropped ${vm().framesDropped}`}
                  >
                    {vm().rxWidth > 0
                      ? `${vm().rxWidth}×${vm().rxHeight}`
                      : vm().txWidth > 0
                        ? `${vm().txWidth}×${vm().txHeight}`
                        : ''}
                    {(vm().rxFps || vm().txFps) > 0
                      ? ` · ${Math.round(vm().rxFps || vm().txFps)} FPS`
                      : ''}
                    {(vm().rxVideoBitrateKbps || vm().txVideoBitrateKbps) > 0
                      ? ` · ${Math.round(vm().rxVideoBitrateKbps || vm().txVideoBitrateKbps)} kbps`
                      : ''}
                    {vm().videoCodec ? ` · ${vm().videoCodec}` : ''}
                  </span>
                </Show>
              )}
            </Show>
          </Show>

          <button
            type="button"
            class="win98-btn nt98-tile-btn"
            onClick={() =>
              void popOutPanelToOsWindow('stage', 'main', 'AGORA98 Voice & Video Stage')
            }
            data-tip-title="Pop Out Stage to OS Window"
            data-tip="Detach the Voice & Video Stage into its own OS window with dedicated call controls, Pin On Top, and Ghost Bar."
          >
            <Nt98Icon name="popout" /> <span class="nt98-btn-label-full">Pop Out</span>
          </button>

          <Show when={callActive()}>
            <Show when={!floating()}>
              <button
                type="button"
                class={`win98-btn nt98-tile-btn ${
                  callChatDrawerOpen() &&
                  (activeNavMode() !== 'home' || (homeSubView() === 'dms' && Boolean(activeDmId())))
                    ? 'win98-btn-primary is-active'
                    : ''
                }`}
                disabled={!hasSideChatTarget()}
                aria-pressed={
                  callChatDrawerOpen() &&
                  (activeNavMode() !== 'home' || (homeSubView() === 'dms' && Boolean(activeDmId())))
                }
                onClick={handleToggleSideChat}
                data-tip-title={callChatDrawerOpen() ? 'Hide Side Chat' : 'Show Side Chat'}
                data-tip={
                  hasSideChatTarget()
                    ? 'Toggle the compact side chat drawer during an active call to give full width to video streams and participant avatars.'
                    : 'Open a Direct Message or Server Channel to show side chat alongside your call.'
                }
              >
                <Nt98Icon name="chat" />{' '}
                <span class="nt98-btn-label-full">
                  {callChatDrawerOpen() &&
                  (activeNavMode() !== 'home' || (homeSubView() === 'dms' && Boolean(activeDmId())))
                    ? 'Hide Chat'
                    : 'Chat'}
                </span>
              </button>
            </Show>
          </Show>
        </div>
      </div>

      {/* Stage Video & Participant Theater Canvas */}
      <div
        class={`nt98-stage-body ${hasVideoTiles() ? 'has-video' : 'is-voice-only'}`}
        data-testid="nt98-stage-body"
        ref={bindStageBodyRef}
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

              <Show
                when={hasVideoTiles()}
                fallback={
                  /* Spacious Call Theater Participant Avatar Stage when in voice-only mode */
                  <Show when={displayParticipants().length > 0}>
                    <div class="nt98-theater-voice-canvas">
                      <div class="nt98-theater-avatar-grid">
                        <For each={displayParticipants()}>
                          {(m) => {
                            const isRemote = () => m.handle !== localHandle();
                            const peerPref = () => getPeerAudioPref(m.handle);
                            const peerMetrics = () => webrtcCallTelemetry().peers[m.handle];
                            const meterPct = () => participantAudioPct(m);
                            const speakingNow = () =>
                              !m.micMuted && !peerPref().muted && (m.speaking || meterPct() > 8);
                            const openPeerMenuFromCard = (
                              x: number,
                              y: number,
                              trigger: HTMLElement | null,
                            ) => {
                              if (!isRemote()) return;
                              openPeerAudioMenu(
                                m.handle,
                                m.displayName || `@${m.handle}`,
                                { x, y },
                                trigger,
                              );
                            };
                            return (
                              <div
                                class={`nt98-theater-participant-card ${
                                  speakingNow() ? 'is-speaking' : ''
                                }`}
                                data-peer-handle={m.handle}
                                role={isRemote() ? 'button' : undefined}
                                tabIndex={isRemote() ? 0 : undefined}
                                aria-label={
                                  isRemote()
                                    ? `${m.displayName || `@${m.handle}`} — click or press Enter to adjust 0–200% local volume or mute`
                                    : undefined
                                }
                                style={isRemote() ? { cursor: 'pointer' } : undefined}
                                onClick={(e) => {
                                  if (!isRemote()) return;
                                  const r = e.currentTarget.getBoundingClientRect();
                                  openPeerMenuFromCard(
                                    e.clientX || r.left + 12,
                                    e.clientY || r.bottom,
                                    e.currentTarget,
                                  );
                                }}
                                onContextMenu={(e) => {
                                  if (!isRemote()) return;
                                  e.preventDefault();
                                  openPeerMenuFromCard(e.clientX, e.clientY, e.currentTarget);
                                }}
                                onKeyDown={(e) => {
                                  if (!isRemote()) return;
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    const r = e.currentTarget.getBoundingClientRect();
                                    openPeerMenuFromCard(r.left + 12, r.bottom, e.currentTarget);
                                  }
                                }}
                              >
                                <div
                                  class="nt98-theater-avatar-box"
                                  style={{ 'background-color': m.avatarColor || '#2bd968' }}
                                >
                                  {monogramOf(m.displayName, m.handle)}
                                </div>

                                <div class="nt98-theater-participant-name">
                                  {m.displayName || `@${m.handle}`}
                                </div>

                                <div class="nt98-theater-participant-sub">
                                  <span>@{m.handle}</span>
                                  <span>·</span>
                                  <span
                                    style={{
                                      color:
                                        m.micMuted || (isRemote() && peerPref().muted)
                                          ? 'var(--nt98-status-danger)'
                                          : speakingNow()
                                            ? 'var(--nt98-status-accent)'
                                            : 'var(--nt98-ui-muted)',
                                    }}
                                  >
                                    {isRemote() && peerPref().muted
                                      ? 'Locally Muted'
                                      : m.micMuted
                                        ? 'Mic Muted'
                                        : m.speakerDeafened
                                          ? 'Deafened'
                                          : speakingNow()
                                            ? 'Speaking'
                                            : m.voiceRoomId
                                              ? 'Connected'
                                              : 'Ringing...'}
                                  </span>
                                  <Show when={isRemote() && !peerPref().muted && peerPref().volumePct !== 100}>
                                    <span>· {peerPref().volumePct}%</span>
                                  </Show>
                                  <Show when={peerMetrics() && peerMetrics()!.rttMs > 0}>
                                    <span>· {Math.round(peerMetrics()!.rttMs)} ms</span>
                                  </Show>
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      gap: '3px',
                                      color:
                                        m.micMuted || (isRemote() && peerPref().muted)
                                          ? 'var(--nt98-status-danger)'
                                          : 'var(--nt98-status-accent)',
                                    }}
                                  >
                                    <Nt98Icon name={m.micMuted ? 'mic-off' : 'mic'} />
                                    <Show when={m.speakerDeafened || (isRemote() && peerPref().muted)}>
                                      <Nt98Icon name="speaker-off" />
                                    </Show>
                                  </span>
                                </div>

                                <div
                                  class="nt98-participant-meter"
                                  role="meter"
                                  aria-label={`@${m.handle} sound level`}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-valuenow={meterPct()}
                                >
                                  <div
                                    class={`nt98-participant-meter-fill ${
                                      m.micMuted || (isRemote() && peerPref().muted)
                                        ? 'is-muted'
                                        : ''
                                    }`}
                                    style={{ width: `${meterPct()}%` }}
                                  />
                                </div>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  </Show>
                }
              >
                <div
                  class={`nt98-media-deck-grid nt98-stage-grid ${
                    !hasManualTileHeights() ? 'is-autofit' : ''
                  }`}
                  data-tile-count={gridTileCountAttr()}
                >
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
              </Show>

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
      </div>

      {/* Unified Per-Participant Avatar + Sound Meter Ribbon alongside active Video / Screen Tiles
          (auto-hides when stage body is vertically cramped < 196px at 960x600 @ 150%) */}
      <Show
        when={
          hasVideoTiles() &&
          !focusedTileId() &&
          !stageBodyCompact() &&
          displayParticipants().length > 0
        }
      >
        <div class="nt98-stage-voice-strip nt98-theater-participant-ribbon">
          <For each={displayParticipants()}>
            {(m) => {
              const isRemote = () => m.handle !== localHandle();
              const peerPref = () => getPeerAudioPref(m.handle);
              const meterPct = () => participantAudioPct(m);
              const speakingNow = () =>
                !m.micMuted && !peerPref().muted && (m.speaking || meterPct() > 8);
              const openPeerMenuFromChip = (
                x: number,
                y: number,
                trigger: HTMLElement | null,
              ) => {
                if (!isRemote()) return;
                openPeerAudioMenu(
                  m.handle,
                  m.displayName || `@${m.handle}`,
                  { x, y },
                  trigger,
                );
              };
              return (
                <div
                  class={`nt98-ribbon-participant-chip ${speakingNow() ? 'is-speaking' : ''}`}
                  data-peer-handle={m.handle}
                  role={isRemote() ? 'button' : undefined}
                  tabIndex={isRemote() ? 0 : undefined}
                  aria-label={
                    isRemote()
                      ? `${m.displayName || `@${m.handle}`} — click or press Enter to adjust 0–200% local volume or mute`
                      : undefined
                  }
                  style={isRemote() ? { cursor: 'pointer' } : undefined}
                  onClick={(e) => {
                    if (!isRemote()) return;
                    const r = e.currentTarget.getBoundingClientRect();
                    openPeerMenuFromChip(
                      e.clientX || r.left + 8,
                      e.clientY || r.top,
                      e.currentTarget,
                    );
                  }}
                  onContextMenu={(e) => {
                    if (!isRemote()) return;
                    e.preventDefault();
                    openPeerMenuFromChip(e.clientX, e.clientY, e.currentTarget);
                  }}
                  onKeyDown={(e) => {
                    if (!isRemote()) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      const r = e.currentTarget.getBoundingClientRect();
                      openPeerMenuFromChip(r.left + 8, r.top, e.currentTarget);
                    }
                  }}
                  data-tip-title={`${m.displayName || m.handle} (@${m.handle})`}
                  data-tip={`${m.micMuted ? 'Mic muted' : 'Mic live'}${
                    isRemote()
                      ? ` · Local ${peerPref().muted ? 'Muted' : `${peerPref().volumePct}%`}`
                      : ''
                  } · ${m.cameraOn ? 'Camera on' : 'Camera off'}${
                    m.screenOn ? ' · Sharing screen' : ''
                  }`}
                >
                  <div class="nt98-ribbon-participant-top">
                    <div
                      style={{
                        display: 'inline-flex',
                        'align-items': 'center',
                        gap: '6px',
                        'min-width': 0,
                        overflow: 'hidden',
                      }}
                    >
                      <span
                        class="nt98-stage-voice-card-avatar"
                        style={{
                          width: '20px',
                          height: '20px',
                          'font-size': '0.58rem',
                          'background-color': m.avatarColor || '#2bd968',
                        }}
                      >
                        {monogramOf(m.displayName, m.handle)}
                      </span>
                      <span
                        class="nt98-ellipsis"
                        style={{
                          'font-size': '0.7rem',
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text-bright)',
                        }}
                      >
                        {m.displayName || `@${m.handle}`}
                      </span>
                    </div>

                    <span
                      style={{
                        display: 'inline-flex',
                        'align-items': 'center',
                        gap: '3px',
                        'flex-shrink': 0,
                        color:
                          m.micMuted || (isRemote() && peerPref().muted)
                            ? 'var(--nt98-status-danger)'
                            : 'var(--nt98-status-accent)',
                      }}
                    >
                      <Show when={isRemote() && (peerPref().muted || peerPref().volumePct !== 100)}>
                        <span style={{ 'font-size': '0.62rem', 'font-weight': '700' }}>
                          {peerPref().muted ? '0%' : `${peerPref().volumePct}%`}
                        </span>
                      </Show>
                      <Nt98Icon name={m.micMuted ? 'mic-off' : 'mic'} />
                      <Show when={m.speakerDeafened || (isRemote() && peerPref().muted)}>
                        <Nt98Icon name="speaker-off" />
                      </Show>
                      <Show when={m.cameraOn}>
                        <Nt98Icon name="video" />
                      </Show>
                      <Show when={m.screenOn}>
                        <Nt98Icon name="monitor" />
                      </Show>
                    </span>
                  </div>

                  <div
                    class="nt98-participant-meter"
                    role="meter"
                    aria-label={`@${m.handle} sound level`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={meterPct()}
                  >
                    <div
                      class={`nt98-participant-meter-fill ${
                        m.micMuted || (isRemote() && peerPref().muted) ? 'is-muted' : ''
                      }`}
                      style={{ width: `${meterPct()}%` }}
                    />
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
      <PeerAudioPopoverHost />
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
            <span class="nt98-float-title">
              <Nt98Icon name="window" /> <span>{stageTargetTitle()} — Floating</span>
            </span>
            <button
              type="button"
              class="win98-btn nt98-caption-btn"
              aria-label="Dock floating media stage back"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => updateLayoutConfig({ mediaStageDock: 'top', preset: 'custom' })}
              data-tip-title="Dock Back"
              data-tip="Snap the floating media stage back into the top dock."
            >
              <Nt98Icon name="dock-return" />
            </button>
          </div>
          {stageInner()}
          <div
            class="nt98-float-resize"
            role="separator"
            tabIndex={0}
            aria-label="Resize floating media stage (Arrow keys to resize, Enter to reset size)"
            onPointerDown={resizeFloat}
            onKeyDown={(e) => {
              const cur = floatRect();
              const bounds = scaledMinBounds();
              const minW = Math.max(300, bounds.centerMinW);
              const minH = hasVideoTiles() ? bounds.stageVideoMinH : bounds.stageVoiceMinH;
              const { w: vw, h: vh } = viewportSize();
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                updateLayoutConfig({
                  mediaStageFloating: {
                    ...cur,
                    width: clamp(
                      cur.width + (e.key === 'ArrowRight' ? 20 : -20),
                      minW,
                      Math.max(minW, vw - cur.x),
                    ),
                  },
                  preset: 'custom',
                });
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                updateLayoutConfig({
                  mediaStageFloating: {
                    ...cur,
                    height: clamp(
                      cur.height + (e.key === 'ArrowDown' ? 20 : -20),
                      minH,
                      Math.max(minH, vh - cur.y),
                    ),
                  },
                  preset: 'custom',
                });
              } else if (e.key === 'Enter' || e.key === 'Home') {
                e.preventDefault();
                updateLayoutConfig({
                  mediaStageFloating: { ...cur, width: 560, height: 360 },
                  preset: 'custom',
                });
              }
            }}
            data-tip-title="Resize Media Stage"
            data-tip="Drag the bottom-right corner or use Arrow keys to resize the floating media stage."
          />
        </section>
      </Show>
    </Show>
  );
};
