/* ==========================================================================
   AGORA98 / NT98 v0.4.0 — Dockable Media Stage
   - Dock Top / Bottom / Left / Right / Float Window (Photoshop-style)
   - Movable & resizable Camera / Screen tiles: Grid · Left Split · Right Split · Float PiP
   - Voice meters, remote voice list, Hear Myself sidetone, Hang Up
   ========================================================================== */

import {
  type Component,
  For,
  type JSX,
  Show,
  createMemo,
  createRoot,
} from 'solid-js';
import {
  connectedVoiceRoomId,
  deviceState,
  hangUpCall,
  layoutConfig,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  openSettingsModal,
  remoteMediaStreams,
  remoteScreenPeers,
  remoteVoicePeers,
  setScreenShareModalOpen,
  setSidetoneEnabled,
  sidetoneEnabled,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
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

const DEFAULT_TILE_HEIGHT = 180;

function defaultTileLayout(tileId: string): VideoTileLayout {
  return {
    tileId,
    placement: 'grid',
    heightPx: DEFAULT_TILE_HEIGHT,
    floatingRect: { x: 12, y: 12, width: 240, height: 150 },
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
    return {
      id,
      label: 'Your Camera',
      kind: 'camera',
      own: true,
      stream: cam,
      thumbUrl: null,
      subtitle: `${userProfile().displayName} · ${deviceState().cameraResolution} @ ${deviceState().cameraFps} FPS`,
      muted: true,
      mirror: true,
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
   Dock switcher buttons
   -------------------------------------------------------------------------- */

const DOCK_BUTTONS: Array<{ mode: MediaStageDockMode; label: string; tip: string }> = [
  { mode: 'top', label: 'Dock Top', tip: 'Pin the media stage above the chat.' },
  { mode: 'bottom', label: 'Dock Bottom', tip: 'Pin the media stage below the chat.' },
  { mode: 'left', label: 'Dock Left', tip: 'Pin the media stage to the left of the chat (wide stage).' },
  { mode: 'right', label: 'Dock Right', tip: 'Pin the media stage to the right of the chat.' },
  {
    mode: 'floating',
    label: 'Float Window',
    tip: 'Detach the media stage into a draggable, resizable window over the whole app.',
  },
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
          data-tip-title={b.label}
          data-tip={b.tip}
        >
          [{b.label}]
        </button>
      )}
    </For>
  </div>
);

/* --------------------------------------------------------------------------
   Movable / resizable Camera & Screen tile
   -------------------------------------------------------------------------- */

const PLACEMENT_BUTTONS: Array<{ p: VideoTilePlacement; label: string; tip: string }> = [
  { p: 'grid', label: 'Grid', tip: 'Show this tile in the auto-fit grid.' },
  { p: 'dock-left', label: 'Left Split', tip: 'Pin this tile in a column on the left of the stage.' },
  { p: 'dock-right', label: 'Right Split', tip: 'Pin this tile in a column on the right of the stage.' },
  { p: 'pip', label: 'Float PiP', tip: 'Float this tile as a draggable picture-in-picture window inside the stage.' },
];

const StageTileView: Component<{ id: string; bodyRef: () => HTMLElement | undefined }> = (props) => {
  const data = createMemo(() => resolveTile(props.id));
  const layout = createMemo(() => tileLayoutOf(props.id));
  const isPip = () => layout().placement === 'pip';

  const resizeHeight = (e: PointerEvent) => {
    const startH = layout().heightPx;
    startPointerDrag(e, (_dx, dy) => {
      updateVideoTileLayout(props.id, { heightPx: clamp(Math.round(startH + dy), 90, 520) });
    });
  };

  const bumpHeight = (delta: number) => {
    updateVideoTileLayout(props.id, { heightPx: clamp(layout().heightPx + delta, 90, 520) });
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
    const maxW = Math.max(120, (host?.clientWidth ?? 800) - start.x);
    const maxH = Math.max(90, (host?.clientHeight ?? 600) - start.y);
    startPointerDrag(e, (dx, dy) => {
      const rect: FloatingRect = {
        ...start,
        width: clamp(Math.round(start.width + dx), 120, maxW),
        height: clamp(Math.round(start.height + dy), 90, maxH),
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

  return (
    <Show when={data()}>
      {(tile) => (
        <div
          class={`nt98-stage-tile ${isPip() ? 'is-pip' : ''} ${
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
                ? 'Drag this title bar to move the floating picture-in-picture tile anywhere in the stage.'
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
              <For each={PLACEMENT_BUTTONS}>
                {(b) => (
                  <button
                    type="button"
                    class={`win98-btn nt98-tile-btn ${
                      layout().placement === b.p ? 'win98-btn-primary is-active' : ''
                    }`}
                    onClick={() => updateVideoTileLayout(props.id, { placement: b.p })}
                    data-tip-title={`${tile().label}: ${b.label}`}
                    data-tip={b.tip}
                  >
                    [{b.label}]
                  </button>
                )}
              </For>
              <Show when={!isPip()}>
                <button
                  type="button"
                  class="win98-btn nt98-tile-btn"
                  onClick={() => bumpHeight(-30)}
                  data-tip-title="Shrink Tile"
                  data-tip="Make this video tile shorter."
                >
                  [−]
                </button>
                <button
                  type="button"
                  class="win98-btn nt98-tile-btn"
                  onClick={() => bumpHeight(30)}
                  data-tip-title="Grow Tile"
                  data-tip="Make this video tile taller."
                >
                  [+]
                </button>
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
                  [Stop]
                </button>
              </Show>
            </span>
          </div>

          <div
            class="nt98-stage-tile-body"
            style={isPip() ? { flex: '1 1 auto' } : { height: `${layout().heightPx}px` }}
          >
            <Show
              when={tile().stream}
              fallback={
                <Show when={tile().thumbUrl}>
                  {(url) => <img src={url()} alt={tile().label} class="nt98-stream-video is-contain" />}
                </Show>
              }
            >
              {(stream) => (
                <MediaStreamVideo
                  stream={stream()}
                  muted={tile().muted}
                  mirror={tile().mirror}
                  class={tile().kind === 'camera' ? 'is-cover' : 'is-contain'}
                />
              )}
            </Show>
          </div>

          <div class="nt98-stage-tile-foot">
            <span class="nt98-stage-tile-sub">{tile().subtitle}</span>
          </div>

          <div
            class="nt98-tile-grip"
            onPointerDown={(e) => (isPip() ? resizePip(e) : resizeHeight(e))}
            data-tip-title="Resize Tile"
            data-tip={
              isPip()
                ? 'Drag the corner to resize this floating tile.'
                : 'Drag the bottom edge up or down to change this tile height.'
            }
          />
        </div>
      )}
    </Show>
  );
};

/* --------------------------------------------------------------------------
   The Media Stage
   -------------------------------------------------------------------------- */

export const LiveVoiceScreenDeck: Component = () => {
  let stageBodyRef: HTMLDivElement | undefined;

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));
  const floating = () => layoutConfig().mediaStageDock === 'floating';

  const gridIds = idsWithPlacement('grid');
  const dockLeftIds = idsWithPlacement('dock-left');
  const dockRightIds = idsWithPlacement('dock-right');
  const pipIds = idsWithPlacement('pip');

  const occupants = createMemo(() => {
    const room = connectedVoiceRoomId();
    return room ? voiceRoomOccupants(room) : [];
  });

  const floatRect = (): FloatingRect => {
    const r = layoutConfig().mediaStageFloating;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const width = clamp(r.width, 300, Math.max(300, vw));
    const height = clamp(r.height, 180, Math.max(180, vh));
    return {
      width,
      height,
      x: clamp(r.x, 0, Math.max(0, vw - Math.min(width, 140))),
      y: clamp(r.y, 0, Math.max(0, vh - 60)),
    };
  };

  const dragFloat = (e: PointerEvent) => {
    const start = floatRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    startPointerDrag(e, (dx, dy) => {
      updateLayoutConfig({
        mediaStageFloating: {
          ...start,
          x: clamp(Math.round(start.x + dx), 0, Math.max(0, vw - 140)),
          y: clamp(Math.round(start.y + dy), 0, Math.max(0, vh - 60)),
        },
        preset: 'custom',
      });
    });
  };

  const resizeFloat = (e: PointerEvent) => {
    const start = floatRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    startPointerDrag(e, (dx, dy) => {
      updateLayoutConfig({
        mediaStageFloating: {
          ...start,
          width: clamp(Math.round(start.width + dx), 300, Math.max(300, vw - start.x)),
          height: clamp(Math.round(start.height + dy), 180, Math.max(180, vh - start.y)),
        },
        preset: 'custom',
      });
    });
  };

  const stageInner = () => (
    <>
      <div class="nt98-media-deck-header">
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
          <span class="nt98-dot is-online" aria-hidden="true" />
          <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>Media Stage</strong>
          <span class="nt98-badge">End-to-End Encrypted</span>
          <Show when={occupants().length > 0}>
            <span class="nt98-badge nt98-badge-green">{occupants().length} in room</span>
          </Show>
        </div>

        <div class="nt98-stage-actions">
          <DockButtons />
          <Show when={connectedVoiceRoomId() !== null}>
            <button
              type="button"
              class="win98-btn win98-btn-danger"
              onClick={() => hangUpCall()}
              data-tip-title="Hang Up"
              data-tip="Leave the call: stops your mic, camera and voice connection."
            >
              [☎ Hang Up]
            </button>
          </Show>
          <button
            type="button"
            class={`win98-btn ${sidetoneEnabled() ? 'win98-btn-amber is-active' : ''}`}
            onClick={() => setSidetoneEnabled(!sidetoneEnabled())}
            data-tip-title="Hear Myself"
            data-tip="Hear your own processed microphone locally to check clarity. Keep OFF during normal calls to avoid echo."
          >
            {sidetoneEnabled() ? '[🔊 Hear Myself: On]' : '[🔊 Hear Myself]'}
          </button>
          <button
            type="button"
            class={`win98-btn ${localCameraStream() ? 'win98-btn-primary is-active' : ''}`}
            onClick={() => void toggleCameraActive()}
            data-tip-title="Camera"
            data-tip="Turn your webcam on or off. Your camera video streams directly to people in the call."
          >
            {localCameraStream() ? '[📹 Camera: On]' : '[📹 Camera]'}
          </button>
          <button
            type="button"
            class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
            onClick={() =>
              liveScreenStats().active ? void stopUncappedScreenShare() : setScreenShareModalOpen(true)
            }
            data-tip-title={liveScreenStats().active ? 'Stop Screen Share' : 'Share Screen'}
            data-tip="Broadcast or stop broadcasting your screen with end-to-end encryption."
          >
            {liveScreenStats().active ? '[🖥 Stop Share]' : '[🖥 Share Screen]'}
          </button>
          <button
            type="button"
            class="win98-btn"
            onClick={() => openSettingsModal('audio-video')}
            data-tip-title="Audio & Video Settings"
            data-tip="Switch your microphone, speakers, camera, or adjust input gain and noise suppression."
          >
            Devices &amp; Quality
          </button>
        </div>
      </div>

      <div class="nt98-stage-body" ref={stageBodyRef}>
        <div class="nt98-stage-scroll">
          <Show when={dockLeftIds().length > 0}>
            <div class="nt98-stage-col is-left">
              <For each={dockLeftIds()}>
                {(id) => <StageTileView id={id} bodyRef={() => stageBodyRef} />}
              </For>
            </div>
          </Show>

          <div class="nt98-media-deck-grid nt98-stage-grid">
            {/* Live Voice Pane */}
            <Show when={liveVoiceStats().active || remoteVoiceList().length > 0}>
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
                    <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                      {liveVoiceStats().sampleRate / 1000} kHz ·{' '}
                      {deviceState().micMuted
                        ? 'Mic Muted'
                        : liveVoiceStats().gateOpen
                          ? 'Speaking'
                          : 'Quiet'}
                    </span>
                  </div>

                  <Show when={liveVoiceStats().active}>
                    <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="button"
                        class={`win98-btn ${deviceState().micMuted ? 'win98-btn-danger is-active' : ''}`}
                        onClick={toggleMicMute}
                        data-tip-title="Toggle Microphone"
                        data-tip="Mute or unmute your microphone in this voice room."
                      >
                        {deviceState().micMuted ? '[🎤 Unmute]' : '[🎤 Mute]'}
                      </button>
                      <button
                        type="button"
                        class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
                        onClick={toggleSpeakerDeafen}
                        data-tip-title="Deafen Speakers"
                        data-tip="Mute incoming voice audio from everyone in the room."
                      >
                        {deviceState().speakerDeafened ? '[Deafened]' : '[Audio: On]'}
                      </button>
                    </div>
                  </Show>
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

                <div class="nt98-media-meta-line">
                  <span>
                    Encrypted Audio: {liveVoiceStats().txPackets} sent · {liveVoiceStats().rxPackets}{' '}
                    received
                  </span>
                  <span>{deviceState().voiceBitrateKbps} kbps Opus</span>
                </div>

                <Show when={occupants().length > 0}>
                  <div class="nt98-stage-occupants">
                    <For each={occupants()}>
                      {(m) => (
                        <span
                          class={`nt98-badge ${m.speaking ? 'nt98-badge-green' : ''}`}
                          data-tip-title={`@${m.handle}`}
                          data-tip={`${m.micMuted ? 'Mic muted' : 'Mic live'} · ${m.cameraOn ? 'Camera on' : 'Camera off'}${m.screenOn ? ' · Sharing screen' : ''}`}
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
                                peer.rms > 0.02 ? 'var(--nt98-status-accent)' : 'var(--nt98-ui-text)',
                              'font-size': '10px',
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
                              'font-size': '10px',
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
              {(id) => <StageTileView id={id} bodyRef={() => stageBodyRef} />}
            </For>
          </div>

          <Show when={dockRightIds().length > 0}>
            <div class="nt98-stage-col is-right">
              <For each={dockRightIds()}>
                {(id) => <StageTileView id={id} bodyRef={() => stageBodyRef} />}
              </For>
            </div>
          </Show>
        </div>

        {/* Floating PiP tiles (draggable inside the stage) */}
        <For each={pipIds()}>
          {(id) => <StageTileView id={id} bodyRef={() => stageBodyRef} />}
        </For>
      </div>
    </>
  );

  return (
    <Show when={mediaStageHasContent()}>
      <Show
        when={floating()}
        fallback={
          <section
            class="nt98-media-deck nt98-stage win98-inset"
            aria-label="Live Voice, Camera, and Screen Share Stage"
          >
            {stageInner()}
          </section>
        }
      >
        <section
          class="nt98-media-deck nt98-stage is-floating win98-outset"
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
