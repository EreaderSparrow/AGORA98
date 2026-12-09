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
import { shouldMirrorCameraStream } from '../bridge/deviceManager';
import {
  availableCameras,
  callActive,
  callSession,
  connectedVoiceRoomId,
  deviceState,
  dockBackOsWindow,
  friendsList,
  hangUpCall,
  isPanelPoppedOut,
  knownMembersAcrossServers,
  layoutConfig,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  localHandle,
  popOutPanelToOsWindow,
  poppedOutWindows,
  remoteMediaStreams,
  remoteScreenPeers,
  remoteVoicePeers,
  scaledMinBounds,
  servers,
  setHoverStatusHint,
  setScreenShareModalOpen,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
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
    return {
      id,
      peerHandle: null,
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
    const hasAudio = (remote.stream.getAudioTracks?.().length ?? 0) > 0;
    return {
      id,
      peerHandle: remote.peerHandle,
      label: `@${remote.peerHandle} ${kindLabel}`,
      kind: remote.kind === 'camera' ? 'camera' : 'screen',
      own: false,
      stream: remote.stream,
      thumbUrl: null,
      subtitle: `Live WebRTC ${kindLabel.toLowerCase()} · end-to-end encrypted`,
      muted: remote.kind === 'camera' || !hasAudio,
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

    if (tile.own && peerMetrics && peerMetrics.txVideoBitrateKbps > 0) {
      const w = dim?.w || peerMetrics.txWidth || 0;
      const h = dim?.h || peerMetrics.txHeight || 0;
      const parts: string[] = [];
      if (w > 0 && h > 0) {
        parts.push(`${w}×${h} (${formatAspectLabel(w, h)})`);
      }
      if (peerMetrics.txFps > 0) {
        parts.push(`${Math.round(peerMetrics.txFps)} FPS`);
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
            <span class="nt98-stage-tile-sub">{formattedSubtitle(tile())}</span>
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
        aria-pressed={deviceState().micMuted}
        onClick={toggleMicMute}
        data-tip-title={deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
        data-tip="Toggle your microphone audio."
      >
        <span class="nt98-btn-label-full">
          <Nt98Icon name={deviceState().micMuted ? 'mic-off' : 'mic'} />{' '}
          {deviceState().micMuted ? 'Unmute' : 'Mute'}
        </span>
        <span class="nt98-btn-label-short">
          <Nt98Icon name={deviceState().micMuted ? 'mic-off' : 'mic'} />
        </span>
      </button>

      <button
        type="button"
        class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
        aria-pressed={deviceState().speakerDeafened}
        onClick={toggleSpeakerDeafen}
        data-tip-title={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
        data-tip="Mute or restore incoming voice playback."
      >
        <span class="nt98-btn-label-full">
          <Nt98Icon name={deviceState().speakerDeafened ? 'speaker-off' : 'speaker'} />{' '}
          {deviceState().speakerDeafened ? 'Undeafen' : 'Deafen'}
        </span>
        <span class="nt98-btn-label-short">
          <Nt98Icon name={deviceState().speakerDeafened ? 'speaker-off' : 'speaker'} />
        </span>
      </button>

      <button
        type="button"
        class={`win98-btn ${localCameraStream() ? 'win98-btn-primary is-active' : ''}`}
        aria-pressed={Boolean(localCameraStream())}
        onClick={() => void toggleCameraActive()}
        data-tip-title={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
        data-tip="Toggle your encrypted webcam stream."
      >
        <span class="nt98-btn-label-full">
          <Nt98Icon name="video" /> {localCameraStream() ? 'Cam: On' : 'Camera'}
        </span>
        <span class="nt98-btn-label-short">
          <Nt98Icon name="video" />
        </span>
      </button>

      <button
        type="button"
        class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
        aria-pressed={liveScreenStats().active}
        onClick={() =>
          liveScreenStats().active
            ? void stopUncappedScreenShare()
            : setScreenShareModalOpen(true)
        }
        data-tip-title={liveScreenStats().active ? 'Stop Screen Share' : 'Share Screen'}
        data-tip="Broadcast or stop broadcasting your screen at up to 240 FPS."
      >
        <span class="nt98-btn-label-full">
          <Nt98Icon name={liveScreenStats().active ? 'monitor-live' : 'monitor'} />{' '}
          {liveScreenStats().active ? 'Stop Share' : 'Screen Share'}
        </span>
        <span class="nt98-btn-label-short">
          <Nt98Icon name={liveScreenStats().active ? 'monitor-live' : 'monitor'} />
        </span>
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

      <Show when={callActive()}>
        <button
          type="button"
          class="win98-btn win98-btn-danger"
          onClick={() => hangUpCall()}
          data-tip-title="Disconnect Call"
          data-tip="Leave the voice room and stop mic, camera, and screen share."
        >
          <span class="nt98-btn-label-full">
            <Nt98Icon name="phone-off" /> Disconnect
          </span>
          <span class="nt98-btn-label-short">
            <Nt98Icon name="phone-off" />
          </span>
        </button>
      </Show>
    </div>
  );

  const stageInner = () => (
    <>
      {/* Stage Header: Magnetic Drag Handle + Call Target + Live WebRTC Transport/E2EE Telemetry (no self-echo Monitor button) */}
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
          <Show when={occupants().length > 0}>
            <span class="nt98-badge nt98-badge-green">{occupants().length} in call</span>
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
        </div>
      </div>

      {/* Compact 1-Row Voice Telemetry Strip when Video/Screen Tiles are active */}
      <Show
        when={
          hasVideoTiles() &&
          !focusedTileId() &&
          (liveVoiceStats().active || remoteVoiceList().length > 0 || occupants().length > 0)
        }
      >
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
                      <Show when={m.micMuted}>
                        {' '}
                        <Nt98Icon name="mic-off" label="Mic muted" />
                      </Show>
                      <Show when={m.cameraOn}>
                        {' '}
                        <Nt98Icon name="video" label="Camera on" />
                      </Show>
                      <Show when={m.screenOn}>
                        {' '}
                        <Nt98Icon name="monitor" label="Sharing screen" />
                      </Show>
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
                {/* Full-width Voice Participant Cards & VU Telemetry when no video/screen tiles are active */}
                <Show
                  when={
                    !hasVideoTiles() &&
                    (liveVoiceStats().active ||
                      remoteVoiceList().length > 0 ||
                      occupants().length > 0)
                  }
                >
                  <div
                    class={`nt98-media-pane ${
                      liveVoiceStats().gateOpen && !deviceState().micMuted ? 'is-speaking' : ''
                    }`}
                  >
                    <div class="nt98-media-pane-top">
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          gap: '6px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <span
                          class={`nt98-badge ${
                            liveVoiceStats().active && !deviceState().micMuted
                              ? 'nt98-badge-green'
                              : ''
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
                        {webrtcCallTelemetry().totalTxKbps > 0 || webrtcCallTelemetry().totalRxKbps > 0
                          ? `TX ${Math.round(webrtcCallTelemetry().totalTxKbps)} · RX ${Math.round(webrtcCallTelemetry().totalRxKbps)} kbps · `
                          : ''}
                        {deviceState().voiceBitrateKbps} kbps Opus
                      </span>
                    </div>

                    {/* Voice Participant Cards (synthesizes both 1-on-1 DM peers & Server Voice Room occupants) */}
                    <Show when={occupants().length > 0}>
                      <div class="nt98-stage-voice-cards">
                        <For each={occupants()}>
                          {(m) => {
                            const peerMetrics = () => webrtcCallTelemetry().peers[m.handle];
                            return (
                              <div
                                class={`nt98-stage-voice-card ${m.speaking ? 'is-speaking' : ''}`}
                              >
                                <span
                                  class="nt98-stage-voice-card-avatar"
                                  style={{ 'background-color': m.avatarColor || '#2bd968' }}
                                >
                                  {monogramOf(m.displayName, m.handle)}
                                </span>
                                <div class="nt98-stage-voice-card-meta">
                                  <span
                                    class="nt98-ellipsis"
                                    style={{
                                      'font-size': '0.74rem',
                                      'font-weight': '700',
                                      color: 'var(--nt98-ui-text-bright)',
                                    }}
                                  >
                                    {m.displayName || `@${m.handle}`}
                                  </span>
                                  <span
                                    class="nt98-ellipsis"
                                    style={{
                                      'font-size': '0.64rem',
                                      color: m.speaking
                                        ? 'var(--nt98-status-accent)'
                                        : 'var(--nt98-ui-muted)',
                                    }}
                                  >
                                    @{m.handle} ·{' '}
                                    {m.micMuted
                                      ? 'Muted'
                                      : m.speakerDeafened
                                        ? 'Deafened'
                                        : m.speaking
                                          ? 'Speaking'
                                          : m.voiceRoomId
                                            ? 'Connected'
                                            : 'Ringing...'}
                                    <Show when={peerMetrics() && peerMetrics()!.rttMs > 0}>
                                      {` · ${Math.round(peerMetrics()!.rttMs)} ms`}
                                    </Show>
                                  </span>
                                </div>
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    gap: '3px',
                                    color: m.micMuted
                                      ? 'var(--nt98-status-danger)'
                                      : 'var(--nt98-status-accent)',
                                    'flex-shrink': 0,
                                  }}
                                >
                                  <Nt98Icon name={m.micMuted ? 'mic-off' : 'mic'} />
                                  <Show when={m.speakerDeafened}>
                                    <Nt98Icon name="speaker-off" />
                                  </Show>
                                </span>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </Show>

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
                              style={{
                                left: `${Math.min(98, levelToPct(liveVoiceStats().peakL))}%`,
                              }}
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
                              style={{
                                left: `${Math.min(98, levelToPct(liveVoiceStats().peakR))}%`,
                              }}
                            />
                          </div>
                        </div>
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
            <span class="nt98-float-title">▣ {stageTargetTitle()} — Floating</span>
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
