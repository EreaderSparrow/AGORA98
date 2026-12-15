/* ==========================================================================
   AGORA98 (NT98 v0.5.0) — Multi-Window OS Pop-Out Manager & Loopback WebRTC
   --------------------------------------------------------------------------
   - Spawns true frameless OS windows on Tauri v2 (`WebviewWindow`,
     `decorations: false`, `alwaysOnTop: false`, `resizable: true`),
     `window.open` popups in standard browsers, or `'inline-fallback'` if
     blocked / headless.
   - Synchronizes live console messages, keystroke previews, P2P Bao transfers,
     call controls, UI scale, and theme state over
     `BroadcastChannel('agora98-popout-v1')`.
   - Streams live 60fps `<video>` / `<audio>` `MediaStream` tracks from the
     main window into separate OS pop-out windows using zero-ICE local loopback
     `RTCPeerConnection` pairs signaled over `BroadcastChannel('agora98-popout-v1')`.
   - 100% Node-25 native TypeScript strip-only compatible (no TS `enum`, no
     constructor parameter properties, all browser/Tauri globals guarded).
   ========================================================================== */

import {
  type AccentIntensity,
  type ConsoleHistoricMessage,
  type EphemeralTransferDescriptor,
  type LiveTyperStream,
  type MediaStageDockMode,
  type PopoutPanelKind,
  type PresenceMemberState,
  type RightPanelTabId,
  type ServerMemberRecord,
  type ThemePresetId,
  type UserPresenceStatus,
} from '../types/nt98';
import { logCallTelemetry } from './callTelemetryLogger';
import { ipcSetWindowClickThrough, isTauriRuntime } from './tauriIpc';

export const POPOUT_BROADCAST_CHANNEL = 'agora98-popout-v1';
export const POPOUT_BUS_CHANNEL = 'nt98-popout-bus';
export const RESTORE_POPOUT_CLICKS_EVENT = 'nt98:restore-popout-clicks';

const VALID_POPOUT_KINDS: ReadonlyArray<PopoutPanelKind> = [
  'part1',
  'part2',
  'part3',
  'stage',
  'tile',
  'chat',
  'files',
] as const;

export function isPopoutPanelKind(val: unknown): val is PopoutPanelKind {
  return (
    val === 'part1' ||
    val === 'part2' ||
    val === 'part3' ||
    val === 'stage' ||
    val === 'tile' ||
    val === 'chat' ||
    val === 'files'
  );
}

export function normalizePopoutWindowLabel(rawLabel: string): string {
  const cleaned = String(rawLabel ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'popout-stage-main';
}

export function buildPopoutWindowLabel(kind: PopoutPanelKind, targetId: string): string {
  const safeTarget = String(targetId ?? 'main')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'main';
  return normalizePopoutWindowLabel(`popout-${kind}-${safeTarget}`);
}

export function parsePopoutQuery(
  search?: string,
): { isPopout: boolean; kind: PopoutPanelKind; targetId: string; title: string } | null {
  const rawSearch =
    search !== undefined
      ? String(search)
      : typeof window !== 'undefined' && window.location
        ? window.location.search
        : '';
  const trimmed = rawSearch.trim();
  if (!trimmed) return null;

  let params: URLSearchParams;
  try {
    const qIdx = trimmed.indexOf('?');
    const queryBody = qIdx >= 0 ? trimmed.slice(qIdx + 1) : trimmed;
    const hashIdx = queryBody.indexOf('#');
    params = new URLSearchParams(hashIdx >= 0 ? queryBody.slice(0, hashIdx) : queryBody);
  } catch {
    return null;
  }

  const rawKind = (params.get('popout') ?? '').trim().toLowerCase();
  if (!VALID_POPOUT_KINDS.includes(rawKind as PopoutPanelKind)) {
    return null;
  }
  const kind = rawKind as PopoutPanelKind;
  const targetId = (params.get('target') ?? params.get('targetId') ?? 'main').trim() || 'main';
  const fallbackTitle = `AGORA98 // ${kind.toUpperCase()} [${targetId}]`;
  const title = (params.get('title') ?? '').trim() || fallbackTitle;

  return {
    isPopout: true,
    kind,
    targetId,
    title,
  };
}

export interface PopoutTargetChannelFeed {
  channelName: string;
  dmPeerAccepted?: boolean;
  messages: ConsoleHistoricMessage[];
  liveTypers: LiveTyperStream[];
  transfers: EphemeralTransferDescriptor[];
}

export type PopoutTargetFeed = PopoutTargetChannelFeed;

export interface PopoutSyncSnapshot {
  activeChannelName: string;
  activeChannelId?: string;
  activeServerName?: string;
  connectedVoiceRoomId?: string | null;
  relayLive?: boolean;
  dmPeerAccepted?: boolean;
  mediaEncryptionMode?: 'sframe-e2ee' | 'dtls-srtp' | 'sframe-blocked';
  mediaRoute?: 'P2P' | 'TURN';
  avgRttMs?: number;
  sframeMediaEncrypted?: boolean;
  localHandle?: string;
  localDisplayName?: string;
  localAvatarColor?: string;
  localPresence?: UserPresenceStatus;
  textChannels?: Array<{ id: string; name: string; topic: string }>;
  voiceRooms?: Array<{ id: string; name: string; occupantCount: number }>;
  voiceOccupants?: PresenceMemberState[];
  onlineMembers?: ServerMemberRecord[];
  offlineMembers?: ServerMemberRecord[];
  rightPanelTab?: RightPanelTabId;
  mediaStageDock?: MediaStageDockMode;
  messages: ConsoleHistoricMessage[];
  liveTypers: LiveTyperStream[];
  transfers: EphemeralTransferDescriptor[];
  callActive: boolean;
  micMuted: boolean;
  speakerDeafened: boolean;
  cameraActive: boolean;
  screenActive: boolean;
  uiScale: number;
  themePreset: ThemePresetId;
  accentIntensity: AccentIntensity;
  crispPixelMode?: boolean;
  reduceAnimations?: boolean;
  chatFontSizePx?: number;
  previewFontSizePx?: number;
  byTargetId?: Record<string, PopoutTargetChannelFeed>;
}

export type PopoutActionType =
  | 'dock-back'
  | 'send-msg'
  | 'send-keystroke'
  | 'send-file'
  | 'toggle-mic'
  | 'toggle-deafen'
  | 'toggle-cam'
  | 'toggle-screen'
  | 'hang-up'
  | 'ack-viewport-receipt'
  | 'flush-visible-receipts'
  | 'accept-transfer'
  | 'abort-transfer'
  | 'select-channel'
  | 'toggle-voice-room'
  | 'set-presence'
  | 'set-right-tab'
  | 'swap-part2-vertical'
  | 'open-friend-dm'
  | 'call-friend'
  | 'add-friend'
  | 'open-settings'
  | 'request-sync';

export interface PopoutActionPayload {
  type: PopoutActionType;
  windowLabel: string;
  payload?: unknown;
}

export interface LoopbackTrackBinding {
  streamId: string;
  trackId: string;
  tileId: string;
  mid?: string | null;
}

type PopoutWireMessage =
  | { msgType: 'snapshot'; snapshot: PopoutSyncSnapshot }
  | { msgType: 'force-close'; windowLabel: string }
  | { msgType: 'action'; action: PopoutActionPayload }
  | {
      msgType: 'child-ready';
      windowLabel: string;
      childId: string;
      kind?: PopoutPanelKind;
      targetId?: string;
      width?: number;
      height?: number;
      hidden?: boolean;
    }
  | {
      msgType: 'child-viewport';
      windowLabel: string;
      childId: string;
      width: number;
      height: number;
      hidden: boolean;
    }
  | { msgType: 'child-bye'; windowLabel: string; childId: string }
  | {
      msgType: 'loopback-sdp-offer';
      toChildId: string;
      sdp: string;
      trackMap: LoopbackTrackBinding[];
    }
  | {
      msgType: 'loopback-sdp-answer';
      fromChildId: string;
      sdp: string;
    }
  | {
      msgType: 'loopback-ice';
      direction: 'host-to-child' | 'child-to-host';
      childId: string;
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | {
      msgType: 'loopback-track-meta';
      toChildId?: string;
      trackMap: LoopbackTrackBinding[];
    }
  | {
      msgType: 'restore-clicks';
      kind?: 'restore-clicks';
      windowLabel?: string;
    };

interface HostChildLoopbackPeer {
  childId: string;
  windowLabel: string;
  kind: PopoutPanelKind | null;
  targetId: string | null;
  width: number;
  height: number;
  hidden: boolean;
  pc: RTCPeerConnection;
  sendersByTile: Map<string, RTCRtpSender[]>;
  negotiating: boolean;
  renegotiateQueued: boolean;
  remoteDescSet: boolean;
  pendingIce: RTCIceCandidateInit[];
}

export interface PopoutLoopbackEncodingBudget {
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  startBitrateKbps: number;
  minBitrateKbps: number;
  maxBitrateKbps: number;
}

export function isPopoutEcoLowRamMode(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.dataset) {
    const attr = document.documentElement.dataset.nt98Eco;
    if (attr === '1') return true;
    if (attr === '0') return false;
  }
  if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
    try {
      const pref = localStorage.getItem('nt98.eco_mode.v1');
      if (pref === 'on') return true;
      if (pref === 'off') return false;
    } catch {
      /* ignore */
    }
  }
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { deviceMemory?: number };
    // W3C caps `navigator.deviceMemory` at 8 even on 32/64 GB desktops — only trigger eco low-RAM for <= 4 GB!
    if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 4) {
      return true;
    }
    if (typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0 && nav.hardwareConcurrency <= 4) {
      return true;
    }
  }
  return false;
}

/**
 * Proportional Popout Loopback Diet (v0.5.5):
 * Never wastes a 40 Mbps 4K120 GPU encode+decode pass over 127.0.0.1 loopback
 * for a small 640x420 PiP tile or 960x580 stage popout (and throttles to 30fps
 * in 2010 8GB-RAM Eco Mode, or 5fps / 250 kbps when minimized/occluded).
 */
export function computePopoutLoopbackEncodingBudget(params: {
  windowWidth: number;
  windowHeight: number;
  trackWidth?: number;
  trackHeight?: number;
  trackFps?: number;
  ecoLowRamMode?: boolean;
  occluded?: boolean;
  devicePixelRatio?: number;
}): PopoutLoopbackEncodingBudget {
  if (params.occluded) {
    return {
      maxBitrate: 250_000,
      maxFramerate: 5,
      scaleResolutionDownBy: 4.0,
      startBitrateKbps: 200,
      minBitrateKbps: 150,
      maxBitrateKbps: 250,
    };
  }

  const eco = Boolean(params.ecoLowRamMode);
  const rawDpr =
    typeof params.devicePixelRatio === 'number' && Number.isFinite(params.devicePixelRatio) && params.devicePixelRatio > 0
      ? params.devicePixelRatio
      : typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number' && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1.0;
  const dpr = eco ? 1.0 : Math.max(1.0, Math.min(1.5, rawDpr));

  const winW = Math.max(320, Math.round(params.windowWidth || 640));
  const winH = Math.max(240, Math.round(params.windowHeight || 420));
  const targetW = Math.round(winW * dpr);
  const targetH = Math.round(winH * dpr);

  const srcW = typeof params.trackWidth === 'number' && params.trackWidth > 0 ? params.trackWidth : 0;
  const srcH = typeof params.trackHeight === 'number' && params.trackHeight > 0 ? params.trackHeight : 0;

  let scaleResolutionDownBy = 1.0;
  if (srcW > 0 && srcH > 0) {
    const rawScale = Math.min(srcW / targetW, srcH / targetH);
    if (rawScale > 1.05) {
      scaleResolutionDownBy = Number(Math.min(4.0, Math.max(1.0, rawScale)).toFixed(2));
    }
  }

  const effW = srcW > 0 ? srcW / scaleResolutionDownBy : targetW;
  const effH = srcH > 0 ? srcH / scaleResolutionDownBy : targetH;
  const effPixels = effW * effH;

  const srcFps = typeof params.trackFps === 'number' && params.trackFps > 0 ? params.trackFps : 60;
  const maxFramerate = eco ? 30 : Math.min(60, Math.max(30, Math.round(srcFps)));

  let maxBitrate: number;
  if (effPixels <= 640 * 480) {
    maxBitrate = eco ? 1_200_000 : 1_800_000;
  } else if (effPixels <= 960 * 580) {
    maxBitrate = eco ? 1_800_000 : 2_600_000;
  } else if (effPixels <= 1280 * 720) {
    maxBitrate = eco ? 2_400_000 : 3_600_000;
  } else if (effPixels <= 1920 * 1080) {
    maxBitrate = eco ? 4_200_000 : 6_500_000;
  } else {
    maxBitrate = eco ? 6_000_000 : 10_000_000;
  }

  const maxBitrateKbps = Math.round(maxBitrate / 1000);
  return {
    maxBitrate,
    maxFramerate,
    scaleResolutionDownBy,
    startBitrateKbps: Math.max(400, Math.round(maxBitrateKbps * 0.6)),
    minBitrateKbps: Math.max(250, Math.round(maxBitrateKbps * 0.25)),
    maxBitrateKbps,
  };
}

function inferPopoutSpecFromLabel(windowLabel: string): { kind: PopoutPanelKind; targetSlug: string } | null {
  const m = /^(?:popout|nt98-pop)-(part1|part2|part3|stage|tile|chat|files)(?:-(.+))?$/i.exec(
    normalizePopoutWindowLabel(windowLabel),
  );
  if (!m) return null;
  const rawKind = m[1].toLowerCase();
  if (!isPopoutPanelKind(rawKind)) return null;
  return {
    kind: rawKind,
    targetSlug: (m[2] ?? '').trim(),
  };
}

interface TauriWebviewWindowLike {
  close: () => Promise<void>;
  destroy?: () => Promise<void>;
  unminimize?: () => Promise<void>;
  setFocus?: () => Promise<void>;
  show?: () => Promise<void>;
  once?: (event: string, handler: (payload?: unknown) => void) => Promise<() => void>;
}

function defaultDimensionsForKind(kind: PopoutPanelKind): { width: number; height: number } {
  switch (kind) {
    case 'part1':
      return { width: 420, height: 680 };
    case 'part2':
      return { width: 820, height: 760 };
    case 'part3':
      return { width: 420, height: 640 };
    case 'stage':
      return { width: 960, height: 580 };
    case 'tile':
      return { width: 640, height: 420 };
    case 'chat':
      return { width: 520, height: 680 };
    case 'files':
      return { width: 560, height: 460 };
    default:
      return { width: 640, height: 480 };
  }
}

export class PopoutWindowManager {
  private hostChannel: BroadcastChannel | null = null;
  private lastSnapshot: PopoutSyncSnapshot | null = null;
  private actionHandlers = new Set<(action: PopoutActionPayload) => void>();
  private tauriWindows = new Map<string, TauriWebviewWindowLike>();
  private browserWindows = new Map<string, Window>();
  private browserWatchers = new Map<string, ReturnType<typeof setInterval>>();
  private popoutSpecs = new Map<
    string,
    { kind: PopoutPanelKind; targetId: string; width?: number; height?: number }
  >();
  private activeStreams = new Map<string, MediaStream>();
  private hostPeers = new Map<string, HostChildLoopbackPeer>();
  private connectedChildren = new Map<
    string,
    {
      windowLabel: string;
      kind?: PopoutPanelKind;
      targetId?: string;
      width?: number;
      height?: number;
      hidden: boolean;
    }
  >();

  private kickVideoTracksForInstantFrame(tracks: readonly MediaStreamTrack[]): void {
    for (const track of tracks) {
      if (!track || track.readyState === 'ended') continue;
      try {
        (track as MediaStreamTrack & { requestFrame?: () => void }).requestFrame?.();
      } catch {
        /* requestFrame is optional across capture backends */
      }
    }
  }

  private kickPeerVideoTracks(peer: HostChildLoopbackPeer): void {
    for (const senders of peer.sendersByTile.values()) {
      for (const s of senders) {
        if (s.track && s.track.readyState !== 'ended') {
          try {
            (s.track as MediaStreamTrack & { requestFrame?: () => void }).requestFrame?.();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  private ensureHostChannel(): BroadcastChannel | null {
    if (this.hostChannel) return this.hostChannel;
    if (typeof BroadcastChannel === 'undefined') return null;
    const bc = new BroadcastChannel(POPOUT_BROADCAST_CHANNEL);
    bc.onmessage = (ev: MessageEvent<unknown>) => {
      this.handleHostChannelMessage(ev.data);
    };
    (bc as unknown as { unref?: () => void }).unref?.();
    this.hostChannel = bc;
    return bc;
  }

  private postHostMessage(msg: PopoutWireMessage): void {
    const bc = this.ensureHostChannel();
    if (!bc) return;
    try {
      bc.postMessage(msg);
    } catch {
      /* structured clone fallback if reactive proxy slipped into snapshot */
      if (msg.msgType === 'snapshot') {
        try {
          const plain = JSON.parse(JSON.stringify(msg)) as PopoutWireMessage;
          bc.postMessage(plain);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private emitAction(action: PopoutActionPayload): void {
    const normalized: PopoutActionPayload = {
      ...action,
      windowLabel: normalizePopoutWindowLabel(action.windowLabel),
    };
    for (const fn of [...this.actionHandlers]) {
      try {
        fn(normalized);
      } catch {
        /* listener errors must not break window manager */
      }
    }
  }

  private handleHostChannelMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Partial<PopoutWireMessage>;

    if (msg.msgType === 'action' && msg.action && typeof msg.action.type === 'string') {
      const act = msg.action;
      if (act.type === 'request-sync') {
        const cleanLbl = normalizePopoutWindowLabel(act.windowLabel);
        const p = act.payload as { kind?: unknown; targetId?: unknown } | undefined;
        if (p && isPopoutPanelKind(p.kind)) {
          const nextTarget = typeof p.targetId === 'string' && p.targetId.trim() ? p.targetId.trim() : 'main';
          this.popoutSpecs.set(cleanLbl, { kind: p.kind, targetId: nextTarget });
          for (const peer of this.hostPeers.values()) {
            if (peer.windowLabel === cleanLbl && (peer.kind !== p.kind || peer.targetId !== nextTarget)) {
              peer.kind = p.kind;
              peer.targetId = nextTarget;
              this.reconcilePeerStreams(peer);
            }
          }
        }
        if (this.lastSnapshot) {
          this.postHostMessage({ msgType: 'snapshot', snapshot: this.lastSnapshot });
        }
      }
      this.emitAction(act);
      return;
    }

    if (msg.msgType === 'child-ready' && typeof msg.childId === 'string' && typeof msg.windowLabel === 'string') {
      const cleanLbl = normalizePopoutWindowLabel(msg.windowLabel);
      const prevSpec = this.popoutSpecs.get(cleanLbl);
      const explicitKind = isPopoutPanelKind(msg.kind) ? msg.kind : undefined;
      const explicitTarget = typeof msg.targetId === 'string' ? msg.targetId : undefined;
      const explicitWidth = typeof msg.width === 'number' && msg.width > 0 ? msg.width : undefined;
      const explicitHeight = typeof msg.height === 'number' && msg.height > 0 ? msg.height : undefined;
      if (explicitKind) {
        const nextTarget = explicitTarget && explicitTarget.trim() ? explicitTarget.trim() : 'main';
        this.popoutSpecs.set(cleanLbl, {
          kind: explicitKind,
          targetId: nextTarget,
          width: explicitWidth ?? prevSpec?.width,
          height: explicitHeight ?? prevSpec?.height,
        });
      }
      this.connectedChildren.set(msg.childId, {
        windowLabel: cleanLbl,
        kind: explicitKind ?? prevSpec?.kind,
        targetId: explicitTarget ?? prevSpec?.targetId,
        width: explicitWidth ?? prevSpec?.width,
        height: explicitHeight ?? prevSpec?.height,
        hidden: Boolean(msg.hidden),
      });
      if (this.lastSnapshot) {
        this.postHostMessage({ msgType: 'snapshot', snapshot: this.lastSnapshot });
      }
      if (this.activeStreams.size > 0) {
        this.attachChildLoopbackPeer(
          msg.childId,
          cleanLbl,
          explicitKind,
          explicitTarget,
          explicitWidth,
          explicitHeight,
          Boolean(msg.hidden),
        );
      }
      return;
    }

    if (msg.msgType === 'child-viewport' && typeof msg.childId === 'string') {
      const childMeta = this.connectedChildren.get(msg.childId);
      if (childMeta) {
        if (typeof msg.width === 'number' && msg.width > 0) childMeta.width = Math.round(msg.width);
        if (typeof msg.height === 'number' && msg.height > 0) childMeta.height = Math.round(msg.height);
        childMeta.hidden = Boolean(msg.hidden);
      }
      const peer = this.hostPeers.get(msg.childId);
      if (!peer) return;
      const nextW = typeof msg.width === 'number' && msg.width > 0 ? Math.round(msg.width) : peer.width;
      const nextH = typeof msg.height === 'number' && msg.height > 0 ? Math.round(msg.height) : peer.height;
      const nextHidden = Boolean(msg.hidden);
      if (peer.width !== nextW || peer.height !== nextH || peer.hidden !== nextHidden) {
        peer.width = nextW;
        peer.height = nextH;
        peer.hidden = nextHidden;
        const spec = this.popoutSpecs.get(peer.windowLabel);
        if (spec) {
          spec.width = nextW;
          spec.height = nextH;
        }
        this.retuneHostPeerVideoSenders(peer);
      }
      return;
    }

    if (msg.msgType === 'child-bye' && typeof msg.childId === 'string') {
      const byeLabel =
        typeof msg.windowLabel === 'string'
          ? normalizePopoutWindowLabel(msg.windowLabel)
          : this.connectedChildren.get(msg.childId)?.windowLabel ?? 'unknown';
      this.connectedChildren.delete(msg.childId);
      this.disposeHostLoopbackPeer(msg.childId);
      logCallTelemetry('popout', 'popout_close', { windowLabel: byeLabel, reason: 'child_bye' });
      return;
    }

    if (msg.msgType === 'loopback-sdp-answer' && typeof msg.fromChildId === 'string' && typeof msg.sdp === 'string') {
      const peer = this.hostPeers.get(msg.fromChildId);
      if (!peer || peer.pc.signalingState !== 'have-local-offer') return;
      void peer.pc
        .setRemoteDescription({ type: 'answer', sdp: msg.sdp })
        .then(async () => {
          peer.remoteDescSet = true;
          // Kick live video tracks immediately so static screens render frame 1 in <100ms
          // (without triggering a fractional scaleResolutionDownBy encoder reset!)
          this.kickPeerVideoTracks(peer);
          const queued = peer.pendingIce.splice(0);
          for (const cand of queued) {
            await peer.pc.addIceCandidate(cand).catch(() => undefined);
          }
          if (peer.renegotiateQueued) {
            peer.renegotiateQueued = false;
            await this.negotiateHostLoopback(peer);
          }
        })
        .catch(() => undefined);
      return;
    }

    if (
      msg.msgType === 'loopback-ice' &&
      msg.direction === 'child-to-host' &&
      typeof msg.childId === 'string' &&
      typeof msg.candidate === 'string'
    ) {
      const peer = this.hostPeers.get(msg.childId);
      if (!peer) return;
      const cand: RTCIceCandidateInit = {
        candidate: msg.candidate,
        sdpMid: msg.sdpMid ?? null,
        sdpMLineIndex: msg.sdpMLineIndex ?? null,
      };
      if (!peer.remoteDescSet) {
        if (peer.pendingIce.length < 64) peer.pendingIce.push(cand);
      } else {
        void peer.pc.addIceCandidate(cand).catch(() => undefined);
      }
    }
  }

  private shouldStreamTileToPeer(peer: HostChildLoopbackPeer, tileId: string): boolean {
    const kind = peer.kind;
    if (kind === 'chat' || kind === 'part1' || kind === 'part3' || kind === 'files') {
      return false;
    }
    if (kind === 'stage' || kind === 'part2' || kind === null) {
      return true;
    }
    // kind === 'tile': stream ONLY the specific tile requested by this tile popout window
    const target = (peer.targetId ?? '').trim();
    if (!target || target === 'main') return true;
    if (target === tileId) return true;
    return normalizePopoutWindowLabel(target) === normalizePopoutWindowLabel(tileId);
  }

  private reconcilePeerStreams(peer: HostChildLoopbackPeer): void {
    if (peer.pc.signalingState === 'closed') return;
    let changed = false;
    for (const [tileId, stream] of this.activeStreams.entries()) {
      const targetStream = this.shouldStreamTileToPeer(peer, tileId) ? stream : null;
      if (this.syncTileStreamOnHostPeer(peer, tileId, targetStream, false)) {
        changed = true;
      }
    }
    for (const existingTile of [...peer.sendersByTile.keys()]) {
      if (!this.activeStreams.has(existingTile) || !this.shouldStreamTileToPeer(peer, existingTile)) {
        if (this.syncTileStreamOnHostPeer(peer, existingTile, null, false)) {
          changed = true;
        }
      }
    }
    if (changed) {
      void this.negotiateHostLoopback(peer);
    }
  }

  private buildTrackMapForPeer(peer: HostChildLoopbackPeer): LoopbackTrackBinding[] {
    const out: LoopbackTrackBinding[] = [];
    const transceivers = typeof peer.pc.getTransceivers === 'function' ? peer.pc.getTransceivers() : [];
    for (const [tileId, senders] of peer.sendersByTile.entries()) {
      const stream = this.activeStreams.get(tileId);
      const streamId = stream?.id ?? '';
      for (const s of senders) {
        if (s.track && s.track.readyState !== 'ended') {
          const tr = transceivers.find((item) => item && item.sender === s);
          out.push({
            streamId,
            trackId: s.track.id,
            tileId,
            mid: tr?.mid ?? null,
          });
        }
      }
    }
    return out;
  }

  private attachChildLoopbackPeer(
    childId: string,
    windowLabel: string,
    explicitKind?: PopoutPanelKind,
    explicitTargetId?: string,
    explicitWidth?: number,
    explicitHeight?: number,
    explicitHidden?: boolean,
  ): void {
    if (typeof RTCPeerConnection === 'undefined') return;
    this.disposeHostLoopbackPeer(childId);

    const stored = this.popoutSpecs.get(windowLabel);
    const inferred = inferPopoutSpecFromLabel(windowLabel);
    const resolvedKind = explicitKind ?? stored?.kind ?? inferred?.kind ?? null;
    const resolvedTarget =
      (explicitTargetId && explicitTargetId.trim()) ||
      stored?.targetId ||
      (inferred?.targetSlug ? inferred.targetSlug : null);
    const defaults = defaultDimensionsForKind(resolvedKind ?? 'tile');
    const resolvedWidth = Math.max(320, Math.round(explicitWidth ?? stored?.width ?? defaults.width));
    const resolvedHeight = Math.max(240, Math.round(explicitHeight ?? stored?.height ?? defaults.height));

    const pc = new RTCPeerConnection({ iceServers: [] });
    const peer: HostChildLoopbackPeer = {
      childId,
      windowLabel,
      kind: resolvedKind,
      targetId: resolvedTarget,
      width: resolvedWidth,
      height: resolvedHeight,
      hidden: Boolean(explicitHidden),
      pc,
      sendersByTile: new Map(),
      negotiating: false,
      renegotiateQueued: false,
      remoteDescSet: false,
      pendingIce: [],
    };
    this.wireHostPeerCallbacks(peer);
    this.hostPeers.set(childId, peer);

    if (this.activeStreams.size === 0) {
      return;
    }

    let attachedAny = false;
    for (const [tileId, stream] of this.activeStreams.entries()) {
      if (!this.shouldStreamTileToPeer(peer, tileId)) continue;
      if (this.syncTileStreamOnHostPeer(peer, tileId, stream, false)) {
        attachedAny = true;
      }
    }
    if (attachedAny) {
      this.kickPeerVideoTracks(peer);
      void this.negotiateHostLoopback(peer);
    }
  }

  private wireHostPeerCallbacks(peer: HostChildLoopbackPeer): void {
    peer.pc.onicecandidate = (ev) => {
      if (!ev.candidate || !ev.candidate.candidate) return;
      this.postHostMessage({
        msgType: 'loopback-ice',
        direction: 'host-to-child',
        childId: peer.childId,
        candidate: ev.candidate.candidate,
        sdpMid: ev.candidate.sdpMid,
        sdpMLineIndex: ev.candidate.sdpMLineIndex,
      });
    };
  }

  private extractLoopbackVideoTracks(stream: MediaStream | null): MediaStreamTrack[] {
    if (!stream) return [];
    const rawTracks =
      typeof stream.getVideoTracks === 'function'
        ? stream.getVideoTracks()
        : typeof stream.getTracks === 'function'
          ? stream.getTracks().filter((t) => !t.kind || t.kind === 'video')
          : [];
    return rawTracks.filter((t) => t && t.readyState !== 'ended');
  }

  private applyLoopbackHardwareCodecPreferences(pc: RTCPeerConnection, sender: RTCRtpSender): void {
    if (
      typeof RTCRtpSender === 'undefined' ||
      typeof RTCRtpSender.getCapabilities !== 'function' ||
      typeof pc.getTransceivers !== 'function'
    ) {
      return;
    }
    const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
    if (/Android/i.test(ua) && /sdk_gphone|Emulator|Android SDK built for|goldfish|ranchu/i.test(ua)) {
      return;
    }
    try {
      const tr = pc.getTransceivers().find((item) => item && item.sender === sender);
      if (!tr || typeof tr.setCodecPreferences !== 'function') return;
      const caps = RTCRtpSender.getCapabilities('video');
      if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

      const wanted = ['video/h264', 'video/hevc', 'video/h265', 'video/av1', 'video/vp9', 'video/vp8'];
      const pm1 = (fmtp?: string): boolean =>
        !fmtp || /(?:^|;)\s*packetization-mode\s*=\s*1(?:\s*;|$)/i.test(fmtp);

      const eligible: RTCRtpCodec[] = [];
      const tailPm0: RTCRtpCodec[] = [];
      for (const c of caps.codecs) {
        const mime = String(c?.mimeType ?? '').trim().toLowerCase();
        if (mime === 'video/h264' && !pm1(c.sdpFmtpLine)) {
          tailPm0.push(c);
        } else {
          eligible.push(c);
        }
      }
      const ranked: RTCRtpCodec[] = [];
      const seen = new Set<RTCRtpCodec>();
      for (const token of wanted) {
        for (const c of eligible) {
          if (!seen.has(c) && String(c?.mimeType ?? '').trim().toLowerCase() === token) {
            ranked.push(c);
            seen.add(c);
          }
        }
      }
      const rest = eligible.filter((c) => !seen.has(c));
      const ordered = [...ranked, ...rest, ...tailPm0];
      if (ordered.length > 0) {
        tr.setCodecPreferences(ordered);
      }
    } catch {
      /* engine may restrict setCodecPreferences on certain platforms */
    }
  }

  private computeBudgetForPeerTrack(
    peer?: HostChildLoopbackPeer,
    track?: MediaStreamTrack | null,
  ): PopoutLoopbackEncodingBudget {
    const settings = typeof track?.getSettings === 'function' ? track.getSettings() : undefined;
    const defaults = defaultDimensionsForKind(peer?.kind ?? 'tile');
    return computePopoutLoopbackEncodingBudget({
      windowWidth: peer?.width ?? defaults.width,
      windowHeight: peer?.height ?? defaults.height,
      trackWidth: typeof settings?.width === 'number' ? settings.width : undefined,
      trackHeight: typeof settings?.height === 'number' ? settings.height : undefined,
      trackFps: typeof settings?.frameRate === 'number' ? settings.frameRate : undefined,
      ecoLowRamMode: isPopoutEcoLowRamMode(),
      occluded: Boolean(peer?.hidden),
    });
  }

  private mungeLoopbackVideoSdp(sdp: string, peer?: HostChildLoopbackPeer): string {
    if (typeof sdp !== 'string' || sdp.length === 0) return sdp;
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    const videoPts = new Set<string>();
    for (const l of lines) {
      const m = /^a=rtpmap:(\d+)\s+(VP8|VP9|H264|H265|HEVC|AV1)\/90000/i.exec(l);
      if (m) videoPts.add(m[1]);
    }
    if (videoPts.size === 0) return sdp;
    let firstTrack: MediaStreamTrack | null = null;
    if (peer) {
      for (const senders of peer.sendersByTile.values()) {
        const found = senders.find((s) => s.track && s.track.kind === 'video');
        if (found?.track) {
          firstTrack = found.track;
          break;
        }
      }
    }
    const budget = this.computeBudgetForPeerTrack(peer, firstTrack);
    const bweParams = `x-google-start-bitrate=${budget.startBitrateKbps};x-google-min-bitrate=${budget.minBitrateKbps};x-google-max-bitrate=${budget.maxBitrateKbps}`;
    const seenFmtp = new Set<string>();
    const out: string[] = [];
    for (const l of lines) {
      const f = /^a=fmtp:(\d+)\s+(.*)$/.exec(l);
      if (f && videoPts.has(f[1])) {
        seenFmtp.add(f[1]);
        if (/x-google-start-bitrate=/i.test(f[2])) {
          out.push(l);
        } else {
          const sep = f[2].trim().length > 0 ? ';' : '';
          out.push(`a=fmtp:${f[1]} ${f[2].trim()}${sep}${bweParams}`);
        }
        continue;
      }
      out.push(l);
    }
    for (const pt of videoPts) {
      if (seenFmtp.has(pt)) continue;
      const idx = out.findIndex((l) => new RegExp(`^a=rtpmap:${pt}\\s+`, 'i').test(l));
      if (idx >= 0) {
        out.splice(idx + 1, 0, `a=fmtp:${pt} ${bweParams}`);
      }
    }
    return out.join(eol);
  }

  private syncTileStreamOnHostPeer(
    peer: HostChildLoopbackPeer,
    tileId: string,
    stream: MediaStream | null,
    triggerNegotiate = true,
  ): boolean {
    if (peer.pc.signalingState === 'closed') return false;
    const eligibleStream = stream && this.shouldStreamTileToPeer(peer, tileId) ? stream : null;
    const tracks = this.extractLoopbackVideoTracks(eligibleStream);
    const prevSenders = peer.sendersByTile.get(tileId);

    // 1. Strict idempotency guard: if the exact same live video tracks are already attached, do NOTHING.
    //    Eliminates periodic removeTrack -> addTrack -> SDP renegotiation flashes on Windows WebView2!
    if (
      prevSenders &&
      prevSenders.length === tracks.length &&
      tracks.length > 0 &&
      prevSenders.every((s, idx) => s.track === tracks[idx] && s.track?.readyState !== 'ended')
    ) {
      return false;
    }
    if ((!prevSenders || prevSenders.length === 0) && tracks.length === 0) {
      return false;
    }

    // 2. Zero-renegotiation in-place track swap (e.g. camera flip or resolution change with identical track arity).
    if (
      eligibleStream &&
      prevSenders &&
      prevSenders.length === tracks.length &&
      tracks.length > 0 &&
      prevSenders.every((s) => typeof s.replaceTrack === 'function')
    ) {
      const replaceOps: Promise<unknown>[] = [];
      for (let i = 0; i < tracks.length; i++) {
        const nextTrack = tracks[i];
        const sender = prevSenders[i];
        if ('contentHint' in nextTrack && !(nextTrack as MediaStreamTrack & { contentHint: string }).contentHint) {
          try {
            (nextTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'motion';
          } catch {
            /* ignore read-only track stub */
          }
        }
        if (sender.track !== nextTrack) {
          replaceOps.push(
            sender
              .replaceTrack(nextTrack)
              .then(() => this.tuneLoopbackVideoSender(sender, peer))
              .catch(() => undefined),
          );
        }
      }
      const emitUpdatedTrackMeta = () => {
        if (this.hostPeers.get(peer.childId) !== peer || peer.pc.signalingState === 'closed') return;
        this.postHostMessage({
          msgType: 'loopback-track-meta',
          toChildId: peer.childId,
          trackMap: this.buildTrackMapForPeer(peer),
        });
      };
      if (replaceOps.length > 0) {
        void Promise.all(replaceOps).then(emitUpdatedTrackMeta);
      } else {
        emitUpdatedTrackMeta();
      }
      return false;
    }

    if (prevSenders) {
      for (const s of prevSenders) {
        try {
          peer.pc.removeTrack(s);
        } catch {
          /* ignore */
        }
      }
      peer.sendersByTile.delete(tileId);
    }

    if (eligibleStream && tracks.length > 0) {
      const added: RTCRtpSender[] = [];
      for (const track of tracks) {
        try {
          if ('contentHint' in track && !(track as MediaStreamTrack & { contentHint: string }).contentHint) {
            try {
              (track as MediaStreamTrack & { contentHint: string }).contentHint = 'motion';
            } catch {
              /* ignore */
            }
          }
          const sender = peer.pc.addTrack(track, eligibleStream);
          added.push(sender);
          if (!track.kind || track.kind === 'video') {
            this.applyLoopbackHardwareCodecPreferences(peer.pc, sender);
            void this.tuneLoopbackVideoSender(sender, peer);
          }
        } catch {
          /* ignore duplicate track */
        }
      }
      if (added.length > 0) {
        peer.sendersByTile.set(tileId, added);
        this.kickVideoTracksForInstantFrame(tracks);
      }
    }

    if (triggerNegotiate) {
      void this.negotiateHostLoopback(peer);
    }
    return true;
  }

  /**
   * WebKit-safe loopback sender tuning (Seam 6) + Proportional Popout Loopback Diet (v0.5.5):
   * never fabricates `encodings = [{}]` when empty, scales `maxBitrate` & `scaleResolutionDownBy`
   * proportionally to popout dimensions (30fps cap in 2010 Eco Mode, 5fps/250kbps when occluded),
   * and retries without `degradationPreference` if `WKWebView` rejects unsupported dictionary fields.
   */
  private async tuneLoopbackVideoSender(sender: RTCRtpSender, peer?: HostChildLoopbackPeer): Promise<void> {
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    const budget = this.computeBudgetForPeerTrack(peer, sender.track);
    try {
      const params = sender.getParameters() as RTCRtpSendParameters & {
        degradationPreference?: RTCDegradationPreference;
      };
      if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) {
        return;
      }
      const enc = params.encodings[0] as RTCRtpEncodingParameters & { maxFramerate?: number };
      const origEncKeys = new Set(Object.keys(enc));
      params.degradationPreference = 'maintain-resolution';
      enc.maxFramerate = budget.maxFramerate;
      enc.maxBitrate = budget.maxBitrate;
      // Keep scaleResolutionDownBy strictly 1.0 to avoid fractional startup encoder resets & 3-5s black screens
      enc.scaleResolutionDownBy = 1.0;
      try {
        await sender.setParameters(params);
      } catch {
        const retryParams = sender.getParameters() as RTCRtpSendParameters & {
          degradationPreference?: RTCDegradationPreference;
        };
        if (!retryParams || !Array.isArray(retryParams.encodings) || retryParams.encodings.length === 0) {
          return;
        }
        delete retryParams.degradationPreference;
        const retryEnc = retryParams.encodings[0] as unknown as Record<string, unknown>;
        const allowedKeys = new Set([...origEncKeys, 'maxBitrate', 'maxFramerate', 'scaleResolutionDownBy']);
        for (const k of Object.keys(retryEnc)) {
          if (!allowedKeys.has(k)) delete retryEnc[k];
        }
        retryEnc.maxFramerate = budget.maxFramerate;
        retryEnc.maxBitrate = budget.maxBitrate;
        retryEnc.scaleResolutionDownBy = 1.0;
        await sender.setParameters(retryParams);
      }
    } catch {
      /* parameters not yet writable before SDP settles */
    }
  }

  private retuneHostPeerVideoSenders(peer: HostChildLoopbackPeer): void {
    for (const senders of peer.sendersByTile.values()) {
      for (const sender of senders) {
        if (sender.track?.kind === 'video') {
          void this.tuneLoopbackVideoSender(sender, peer);
        }
      }
    }
  }

  private async negotiateHostLoopback(peer: HostChildLoopbackPeer): Promise<void> {
    if (peer.pc.signalingState === 'closed') return;
    if (peer.negotiating || peer.pc.signalingState !== 'stable') {
      peer.renegotiateQueued = true;
      return;
    }
    peer.negotiating = true;
    try {
      const offer = await peer.pc.createOffer();
      const mungedOfferSdp = offer.sdp ? this.mungeLoopbackVideoSdp(offer.sdp, peer) : '';
      peer.remoteDescSet = false;
      try {
        if (mungedOfferSdp && mungedOfferSdp !== offer.sdp) {
          await peer.pc.setLocalDescription({ type: 'offer', sdp: mungedOfferSdp });
        } else {
          await peer.pc.setLocalDescription(offer);
        }
      } catch {
        await peer.pc.setLocalDescription(offer);
      }
      const trackMap = this.buildTrackMapForPeer(peer);
      this.postHostMessage({
        msgType: 'loopback-track-meta',
        toChildId: peer.childId,
        trackMap,
      });
      this.retuneHostPeerVideoSenders(peer);
      const localSdp = peer.pc.localDescription?.sdp ?? mungedOfferSdp;
      if (localSdp) {
        this.postHostMessage({
          msgType: 'loopback-sdp-offer',
          toChildId: peer.childId,
          sdp: this.mungeLoopbackVideoSdp(localSdp, peer),
          trackMap,
        });
      }
    } catch {
      /* ignore transient loopback negotiation race */
    } finally {
      peer.negotiating = false;
      if (peer.renegotiateQueued && peer.pc.signalingState === 'stable') {
        peer.renegotiateQueued = false;
        queueMicrotask(() => {
          if (this.hostPeers.get(peer.childId) === peer) {
            void this.negotiateHostLoopback(peer);
          }
        });
      }
    }
  }

  private disposeHostLoopbackPeer(childId: string): void {
    const peer = this.hostPeers.get(childId);
    if (!peer) return;
    this.hostPeers.delete(childId);
    peer.sendersByTile.clear();
    try {
      peer.pc.onicecandidate = null;
      peer.pc.close();
    } catch {
      /* ignore */
    }
  }

  async openPopout(spec: {
    kind: PopoutPanelKind;
    targetId: string;
    title: string;
    width?: number;
    height?: number;
  }): Promise<{ mode: 'tauri' | 'browser' | 'inline-fallback'; windowLabel: string }> {
    const windowLabel = buildPopoutWindowLabel(spec.kind, spec.targetId);
    const defaults = defaultDimensionsForKind(spec.kind);
    const width = Math.max(420, Math.round(spec.width ?? defaults.width));
    const height = Math.max(300, Math.round(spec.height ?? defaults.height));
    this.popoutSpecs.set(windowLabel, { kind: spec.kind, targetId: spec.targetId, width, height });
    const query = `popout=${encodeURIComponent(spec.kind)}&target=${encodeURIComponent(spec.targetId)}&title=${encodeURIComponent(spec.title)}&label=${encodeURIComponent(windowLabel)}`;
    const tauriUrl = `index.html?${query}`;

    this.ensureHostChannel();

    if (isTauriRuntime()) {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const attachDestroyed = (targetWin: TauriWebviewWindowLike) => {
          void targetWin.once?.('tauri://destroyed', () => {
            if (this.tauriWindows.has(windowLabel)) {
              this.tauriWindows.delete(windowLabel);
              this.emitAction({ type: 'dock-back', windowLabel });
            }
          });
        };

        const existing = await WebviewWindow.getByLabel(windowLabel);
        if (existing) {
          const existingLike = existing as unknown as TauriWebviewWindowLike;
          await existingLike.unminimize?.().catch(() => undefined);
          await existing.show().catch(() => undefined);
          await existing.setFocus().catch(() => undefined);
          if (!this.tauriWindows.has(windowLabel)) {
            attachDestroyed(existingLike);
          }
          this.tauriWindows.set(windowLabel, existingLike);
          logCallTelemetry('popout', 'popout_open', {
            kind: spec.kind,
            targetId: spec.targetId,
            windowLabel,
            mode: 'tauri',
            reused: true,
            width,
            height,
          });
          return { mode: 'tauri', windowLabel };
        }

        const win = new WebviewWindow(windowLabel, {
          url: tauriUrl,
          title: spec.title,
          width,
          height,
          minWidth: 420,
          minHeight: 300,
          decorations: false,
          alwaysOnTop: false,
          resizable: true,
          backgroundColor: '#000000',
          focus: true,
        });

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let unlistenCreated: (() => void) | null = null;
          let unlistenError: (() => void) | null = null;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            globalThis.clearTimeout(safety);
            try {
              unlistenCreated?.();
            } catch {
              /* ignore */
            }
            try {
              unlistenError?.();
            } catch {
              /* ignore */
            }
            if (err !== undefined) reject(err);
            else resolve();
          };
          const safety = globalThis.setTimeout(() => finish(), 1500);
          void win
            .once('tauri://created', () => finish())
            .then((unlisten) => {
              if (settled) unlisten();
              else unlistenCreated = unlisten;
            })
            .catch(() => undefined);
          void win
            .once('tauri://error', (err) => finish(err))
            .then((unlisten) => {
              if (settled) unlisten();
              else unlistenError = unlisten;
            })
            .catch(() => undefined);
        });

        const winLike = win as unknown as TauriWebviewWindowLike;
        attachDestroyed(winLike);
        this.tauriWindows.set(windowLabel, winLike);
        logCallTelemetry('popout', 'popout_open', {
          kind: spec.kind,
          targetId: spec.targetId,
          windowLabel,
          mode: 'tauri',
          reused: false,
          width,
          height,
        });
        return { mode: 'tauri', windowLabel };
      } catch {
        // Fall through to browser popup / inline-fallback if capability restricted
      }
    }

    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      try {
        const basePath =
          window.location && window.location.origin && window.location.origin !== 'null'
            ? `${window.location.origin}${window.location.pathname}`
            : 'index.html';
        const browserUrl = `${basePath}?${query}`;
        const features = `popup=yes,width=${width},height=${height},resizable=yes,menubar=no,toolbar=no,location=no,status=no`;
        const popup = window.open(browserUrl, windowLabel, features);
        if (popup && !popup.closed) {
          this.browserWindows.set(windowLabel, popup);
          try {
            popup.focus();
          } catch {
            /* ignore */
          }
          const prevWatcher = this.browserWatchers.get(windowLabel);
          if (prevWatcher !== undefined) globalThis.clearInterval(prevWatcher);
          const watcher = globalThis.setInterval(() => {
            if (popup.closed) {
              globalThis.clearInterval(watcher);
              this.browserWatchers.delete(windowLabel);
              if (this.browserWindows.delete(windowLabel)) {
                this.emitAction({ type: 'dock-back', windowLabel });
              }
            }
          }, 600);
          (watcher as unknown as { unref?: () => void })?.unref?.();
          this.browserWatchers.set(windowLabel, watcher);
          logCallTelemetry('popout', 'popout_open', {
            kind: spec.kind,
            targetId: spec.targetId,
            windowLabel,
            mode: 'browser',
            width,
            height,
          });
          return { mode: 'browser', windowLabel };
        }
      } catch {
        // Popup blocked -> fall through to inline-fallback
      }
    }

    logCallTelemetry('popout', 'popout_open', {
      kind: spec.kind,
      targetId: spec.targetId,
      windowLabel,
      mode: 'inline-fallback',
      width,
      height,
    });
    return { mode: 'inline-fallback', windowLabel };
  }

  async closeAndDockBack(windowLabel: string): Promise<void> {
    const cleanLabel = normalizePopoutWindowLabel(windowLabel);
    logCallTelemetry('popout', 'popout_close', { windowLabel: cleanLabel, reason: 'dock_back' });
    this.postHostMessage({ msgType: 'force-close', windowLabel: cleanLabel });

    for (const [childId, child] of [...this.connectedChildren.entries()]) {
      if (child.windowLabel === cleanLabel) {
        this.connectedChildren.delete(childId);
      }
    }
    for (const [childId, peer] of [...this.hostPeers.entries()]) {
      if (peer.windowLabel === cleanLabel) {
        this.disposeHostLoopbackPeer(childId);
      }
    }

    const watcher = this.browserWatchers.get(cleanLabel);
    if (watcher !== undefined) {
      globalThis.clearInterval(watcher);
      this.browserWatchers.delete(cleanLabel);
    }

    const popup = this.browserWindows.get(cleanLabel);
    this.browserWindows.delete(cleanLabel);
    if (popup) {
      try {
        if (!popup.closed) popup.close();
      } catch {
        /* ignore */
      }
    }

    const tauriWin = this.tauriWindows.get(cleanLabel);
    this.tauriWindows.delete(cleanLabel);
    if (tauriWin) {
      try {
        await tauriWin.close();
      } catch {
        try {
          await tauriWin.destroy?.();
        } catch {
          /* ignore */
        }
      }
    } else if (isTauriRuntime()) {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const byLabel = await WebviewWindow.getByLabel(cleanLabel);
        if (byLabel) {
          await byLabel.close();
        }
      } catch {
        /* ignore */
      }
    }
  }

  broadcastSnapshot(snapshot: PopoutSyncSnapshot): void {
    this.lastSnapshot = snapshot;
    this.postHostMessage({ msgType: 'snapshot', snapshot });
  }

  streamMediaToPopouts(tileId: string, stream: MediaStream | null): void {
    const cleanTileId = String(tileId ?? '').trim();
    if (!cleanTileId) return;
    const liveTracks = this.extractLoopbackVideoTracks(stream);
    const live = stream && liveTracks.length > 0 ? stream : null;
    const prev = this.activeStreams.get(cleanTileId) ?? null;
    if (live) {
      this.activeStreams.set(cleanTileId, live);
    } else {
      this.activeStreams.delete(cleanTileId);
    }

    // RAM diet: when ALL active streams stop, close idle host loopback RTCPeerConnections
    // so encoder/decoder GPU surfaces and RTP buffers are released immediately!
    if (this.activeStreams.size === 0) {
      for (const childId of [...this.hostPeers.keys()]) {
        this.disposeHostLoopbackPeer(childId);
      }
      return;
    }

    // Fast-path skip when stream + live video tracks are unchanged and every connected child already has a synced peer
    if (prev === live && this.hostPeers.size === 0 && this.connectedChildren.size === 0) {
      return;
    }

    this.ensureHostChannel();
    // Lazily re-attach loopback RTCPeerConnections for popout children that waited while idle
    for (const [childId, child] of this.connectedChildren.entries()) {
      if (!this.hostPeers.has(childId)) {
        this.attachChildLoopbackPeer(
          childId,
          child.windowLabel,
          child.kind,
          child.targetId,
          child.width,
          child.height,
          child.hidden,
        );
      }
    }
    for (const peer of this.hostPeers.values()) {
      this.syncTileStreamOnHostPeer(peer, cleanTileId, live, true);
    }
  }

  onPopoutAction(
    handler: (action: {
      type: PopoutActionType;
      windowLabel: string;
      payload?: unknown;
    }) => void,
  ): () => void {
    this.ensureHostChannel();
    this.actionHandlers.add(handler);
    return () => {
      this.actionHandlers.delete(handler);
    };
  }

  onAction(
    handler: (action: {
      type: PopoutActionType;
      windowLabel: string;
      payload?: unknown;
    }) => void,
  ): () => void {
    return this.onPopoutAction(handler);
  }

  /**
   * Unlocks OS Click-Through Ghost HUD mode across one or all pop-out windows
   * from the main console window (or global `Cmd/Ctrl+Shift+G`), broadcasting
   * `'restore-clicks'` on both `'agora98-popout-v1'` and `'nt98-popout-bus'`
   * AND invoking Tauri `set_window_click_through(..., ignore: false)`.
   */
  restoreAllPopoutClicks(windowLabel?: string): void {
    const cleanTarget =
      typeof windowLabel === 'string' && windowLabel.trim().length > 0
        ? normalizePopoutWindowLabel(windowLabel)
        : undefined;

    const payload: PopoutWireMessage = cleanTarget
      ? { msgType: 'restore-clicks', kind: 'restore-clicks', windowLabel: cleanTarget }
      : { msgType: 'restore-clicks', kind: 'restore-clicks' };

    this.postHostMessage(payload);

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bus = new BroadcastChannel(POPOUT_BUS_CHANNEL);
        bus.postMessage(payload);
        bus.close();
      } catch {
        /* ignore */
      }
    }

    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
        if (typeof Ctor === 'function') {
          window.dispatchEvent(new Ctor(RESTORE_POPOUT_CLICKS_EVENT, { detail: { windowLabel: cleanTarget ?? null } }));
        }
      } catch {
        /* ignore */
      }
    }

    if (isTauriRuntime()) {
      const labels = new Set<string>();
      if (cleanTarget) {
        labels.add(cleanTarget);
      } else {
        for (const l of this.tauriWindows.keys()) labels.add(l);
        for (const p of this.hostPeers.values()) labels.add(p.windowLabel);
      }
      if (labels.size > 0) {
        for (const label of labels) {
          void ipcSetWindowClickThrough(label, false).catch(() => undefined);
        }
      }
    }
  }

  connectAsPopoutChild(
    windowLabel: string,
    handlers: {
      onSnapshot: (s: PopoutSyncSnapshot) => void;
      onRemoteStream: (tileId: string, stream: MediaStream) => void;
      onForceClose: () => void;
    },
  ): { sendAction: (type: string, payload?: unknown) => void; dispose: () => void } {
    const cleanLabel = normalizePopoutWindowLabel(windowLabel);
    const childId = `${cleanLabel}:${Math.random().toString(36).slice(2, 10)}`;
    const childChannel =
      typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(POPOUT_BROADCAST_CHANNEL) : null;
    (childChannel as unknown as { unref?: () => void } | null)?.unref?.();
    const busChannel =
      typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(POPOUT_BUS_CHANNEL) : null;
    (busChannel as unknown as { unref?: () => void } | null)?.unref?.();

    const dispatchLocalRestoreClicks = (targetRaw?: unknown): void => {
      const target = typeof targetRaw === 'string' && targetRaw.trim().length > 0 ? normalizePopoutWindowLabel(targetRaw) : '';
      if (target && target !== cleanLabel) return;
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try {
          const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
          if (typeof Ctor === 'function') {
            window.dispatchEvent(new Ctor(RESTORE_POPOUT_CLICKS_EVENT, { detail: { windowLabel: cleanLabel } }));
          }
        } catch {
          /* ignore */
        }
      }
    };

    if (busChannel) {
      busChannel.onmessage = (ev: MessageEvent<unknown>) => {
        if (disposed || !ev.data || typeof ev.data !== 'object') return;
        const data = ev.data as { kind?: unknown; msgType?: unknown; windowLabel?: unknown };
        if (data.kind === 'restore-clicks' || data.msgType === 'restore-clicks') {
          dispatchLocalRestoreClicks(data.windowLabel);
        }
      };
    }

    let childPc: RTCPeerConnection | null = null;
    let remoteDescSet = false;
    let childSignalingChain: Promise<void> = Promise.resolve();
    const pendingIce: RTCIceCandidateInit[] = [];
    const midToTile = new Map<string, string>();
    const streamToTile = new Map<string, string>();
    const trackToTile = new Map<string, string>();
    const receivedStreams = new Map<string, MediaStream>();
    const receivedStreamsByMid = new Map<string, MediaStream>();
    const deliveredStreamsByTile = new Map<string, { stream: MediaStream; trackSig: string }>();
    const childTrackCleanups: Array<() => void> = [];
    const loggedFirstFrameTiles = new Set<string>();
    const childOpenMs = Date.now();
    let disposed = false;

    const cleanupEndedStream = (stream: MediaStream, mid: string, trackId: string): void => {
      const remainingLive = (stream.getTracks?.() ?? []).filter((t) => t && t.readyState !== 'ended');
      if (remainingLive.length > 0) return;
      receivedStreams.delete(stream.id);
      if (mid && receivedStreamsByMid.get(mid) === stream) {
        receivedStreamsByMid.delete(mid);
      }
      streamToTile.delete(stream.id);
      if (trackId) trackToTile.delete(trackId);
      for (const [tId, delivered] of [...deliveredStreamsByTile.entries()]) {
        if (delivered.stream === stream) {
          deliveredStreamsByTile.delete(tId);
        }
      }
    };

    const emitTileStreamOnce = (tileId: string, stream: MediaStream): void => {
      const trackSig = stream
        .getTracks()
        .filter((t) => t.readyState !== 'ended')
        .map((t) => t.id)
        .join(',');
      const prev = deliveredStreamsByTile.get(tileId);
      if (prev && prev.stream === stream && prev.trackSig === trackSig) {
        return;
      }
      deliveredStreamsByTile.set(tileId, { stream, trackSig });
      if (!loggedFirstFrameTiles.has(tileId)) {
        loggedFirstFrameTiles.add(tileId);
        logCallTelemetry('popout', 'popout_first_frame', {
          windowLabel: cleanLabel,
          tileId,
          elapsedMs: Math.max(0, Date.now() - childOpenMs),
          stage: 'track_delivered',
        });
      }
      try {
        handlers.onRemoteStream(tileId, stream);
      } catch {
        /* ignore */
      }
    };

    const applyTrackMap = (trackMap: LoopbackTrackBinding[]): void => {
      for (const item of trackMap) {
        if (!item || typeof item.tileId !== 'string') continue;
        if (typeof item.mid === 'string' && item.mid.length > 0) midToTile.set(item.mid, item.tileId);
        if (item.streamId) streamToTile.set(item.streamId, item.tileId);
        if (item.trackId) trackToTile.set(item.trackId, item.tileId);
      }
      for (const [mid, stream] of receivedStreamsByMid.entries()) {
        const tileByMid = midToTile.get(mid);
        if (tileByMid) {
          emitTileStreamOnce(tileByMid, stream);
        }
      }
      for (const [sid, stream] of receivedStreams.entries()) {
        const matchedTile =
          streamToTile.get(sid) ??
          stream
            .getTracks()
            .map((t) => trackToTile.get(t.id))
            .find((v): v is string => Boolean(v)) ??
          (trackMap.length === 1 ? trackMap[0].tileId : undefined);
        if (matchedTile) {
          emitTileStreamOnce(matchedTile, stream);
        }
      }
    };

    const ensureChildPc = (): RTCPeerConnection | null => {
      if (childPc) return childPc;
      if (typeof RTCPeerConnection === 'undefined') return null;
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !ev.candidate.candidate || disposed) return;
        try {
          childChannel?.postMessage({
            msgType: 'loopback-ice',
            direction: 'child-to-host',
            childId,
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          } satisfies PopoutWireMessage);
        } catch {
          /* ignore */
        }
      };
      pc.ontrack = (ev) => {
        if (disposed) return;
        let stream: MediaStream | null = ev.streams && ev.streams[0] ? ev.streams[0] : null;
        if (!stream) {
          if (typeof MediaStream === 'undefined') return;
          stream = new MediaStream([ev.track]);
        }
        const mid =
          typeof (ev as RTCTrackEvent & { transceiver?: { mid?: string | null } }).transceiver?.mid === 'string'
            ? ((ev as RTCTrackEvent & { transceiver?: { mid?: string | null } }).transceiver!.mid as string)
            : '';
        if (mid) {
          receivedStreamsByMid.set(mid, stream);
        }
        receivedStreams.set(stream.id, stream);
        const boundStream = stream;
        const boundTrack = ev.track;
        let muteCleanupTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
        const onEnded = () => {
          if (muteCleanupTimer !== null) {
            globalThis.clearTimeout(muteCleanupTimer);
            muteCleanupTimer = null;
          }
          cleanupEndedStream(boundStream, mid, boundTrack.id);
        };
        const onMute = () => {
          if (muteCleanupTimer !== null) globalThis.clearTimeout(muteCleanupTimer);
          muteCleanupTimer = globalThis.setTimeout(() => {
            muteCleanupTimer = null;
            if (boundTrack.readyState === 'ended' || boundTrack.muted) {
              receivedStreams.delete(boundStream.id);
              if (mid && receivedStreamsByMid.get(mid) === boundStream) {
                receivedStreamsByMid.delete(mid);
              }
              streamToTile.delete(boundStream.id);
              trackToTile.delete(boundTrack.id);
              for (const [tId, delivered] of [...deliveredStreamsByTile.entries()]) {
                if (delivered.stream === boundStream) {
                  deliveredStreamsByTile.delete(tId);
                }
              }
            }
          }, 2200);
          (muteCleanupTimer as unknown as { unref?: () => void })?.unref?.();
        };
        const onUnmute = () => {
          if (muteCleanupTimer !== null) {
            globalThis.clearTimeout(muteCleanupTimer);
            muteCleanupTimer = null;
          }
        };
        boundTrack.addEventListener?.('ended', onEnded);
        boundTrack.addEventListener?.('mute', onMute);
        boundTrack.addEventListener?.('unmute', onUnmute);
        boundStream.addEventListener?.('removetrack', onEnded);
        childTrackCleanups.push(() => {
          if (muteCleanupTimer !== null) {
            globalThis.clearTimeout(muteCleanupTimer);
            muteCleanupTimer = null;
          }
          boundTrack.removeEventListener?.('ended', onEnded);
          boundTrack.removeEventListener?.('mute', onMute);
          boundTrack.removeEventListener?.('unmute', onUnmute);
          boundStream.removeEventListener?.('removetrack', onEnded);
        });
        const tileId =
          (mid ? midToTile.get(mid) : undefined) ??
          streamToTile.get(stream.id) ??
          trackToTile.get(ev.track.id) ??
          (midToTile.size === 1 ? [...midToTile.values()][0] : undefined) ??
          (streamToTile.size === 1 ? [...streamToTile.values()][0] : undefined);
        if (tileId) {
          emitTileStreamOnce(tileId, stream);
        }
      };
      childPc = pc;
      return pc;
    };

    if (childChannel) {
      childChannel.onmessage = (ev: MessageEvent<unknown>) => {
        if (disposed || !ev.data || typeof ev.data !== 'object') return;
        const msg = ev.data as Partial<PopoutWireMessage>;

        if (msg.msgType === 'snapshot' && msg.snapshot) {
          try {
            handlers.onSnapshot(msg.snapshot);
          } catch {
            /* ignore */
          }
          return;
        }

        if (msg.msgType === 'force-close') {
          const target = msg.windowLabel ? normalizePopoutWindowLabel(msg.windowLabel) : '';
          if (!target || target === cleanLabel) {
            try {
              handlers.onForceClose();
            } catch {
              /* ignore */
            }
          }
          return;
        }

        if (
          msg.msgType === 'restore-clicks' ||
          (msg as { kind?: unknown }).kind === 'restore-clicks'
        ) {
          dispatchLocalRestoreClicks((msg as { windowLabel?: unknown }).windowLabel);
          return;
        }

        if (msg.msgType === 'loopback-track-meta' && Array.isArray(msg.trackMap)) {
          if (!msg.toChildId || msg.toChildId === childId) {
            applyTrackMap(msg.trackMap);
          }
          return;
        }

        if (msg.msgType === 'loopback-sdp-offer' && msg.toChildId === childId && typeof msg.sdp === 'string') {
          const offerSdp = msg.sdp;
          const offerTrackMap = Array.isArray(msg.trackMap) ? msg.trackMap : null;
          childSignalingChain = childSignalingChain
            .then(async () => {
              if (disposed) return;
              if (offerTrackMap) {
                applyTrackMap(offerTrackMap);
              }
              const pc = ensureChildPc();
              if (!pc || disposed) return;
              try {
                if (pc.signalingState !== 'stable') {
                  await pc.setLocalDescription({ type: 'rollback' }).catch(() => undefined);
                }
                remoteDescSet = false;
                await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
                if (disposed) return;
                remoteDescSet = true;
                const queued = pendingIce.splice(0);
                for (const cand of queued) {
                  await pc.addIceCandidate(cand).catch(() => undefined);
                }
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                if (!disposed && pc.localDescription?.sdp) {
                  childChannel.postMessage({
                    msgType: 'loopback-sdp-answer',
                    fromChildId: childId,
                    sdp: pc.localDescription.sdp,
                  } satisfies PopoutWireMessage);
                }
              } catch {
                /* ignore transient offer collision */
              }
            })
            .catch(() => undefined);
          return;
        }

        if (
          msg.msgType === 'loopback-ice' &&
          msg.direction === 'host-to-child' &&
          msg.childId === childId &&
          typeof msg.candidate === 'string'
        ) {
          const cand: RTCIceCandidateInit = {
            candidate: msg.candidate,
            sdpMid: msg.sdpMid ?? null,
            sdpMLineIndex: msg.sdpMLineIndex ?? null,
          };
          if (!childPc || !remoteDescSet) {
            if (pendingIce.length < 64) pendingIce.push(cand);
          } else {
            void childPc.addIceCandidate(cand).catch(() => undefined);
          }
        }
      };
    }

    const sendAction = (type: string, payload?: unknown): void => {
      if (disposed || !childChannel) return;
      try {
        childChannel.postMessage({
          msgType: 'action',
          action: {
            type: type as PopoutActionType,
            windowLabel: cleanLabel,
            payload,
          },
        } satisfies PopoutWireMessage);
      } catch {
        /* ignore */
      }
    };

    const onBeforeUnload = (): void => {
      if (disposed || !childChannel) return;
      try {
        childChannel.postMessage({
          msgType: 'child-bye',
          windowLabel: cleanLabel,
          childId,
        } satisfies PopoutWireMessage);
        childChannel.postMessage({
          msgType: 'action',
          action: {
            type: 'dock-back',
            windowLabel: cleanLabel,
          },
        } satisfies PopoutWireMessage);
      } catch {
        /* ignore */
      }
    };

    let viewportDebounceTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const readChildViewport = (): { width: number; height: number; hidden: boolean } => {
      const w =
        typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0
          ? Math.round(window.innerWidth)
          : 0;
      const h =
        typeof window !== 'undefined' && typeof window.innerHeight === 'number' && window.innerHeight > 0
          ? Math.round(window.innerHeight)
          : 0;
      const hid = typeof document !== 'undefined' && Boolean(document.hidden);
      return { width: w, height: h, hidden: hid };
    };

    const emitChildViewport = (): void => {
      if (disposed || !childChannel) return;
      const vp = readChildViewport();
      try {
        childChannel.postMessage({
          msgType: 'child-viewport',
          windowLabel: cleanLabel,
          childId,
          width: vp.width,
          height: vp.height,
          hidden: vp.hidden,
        } satisfies PopoutWireMessage);
      } catch {
        /* ignore */
      }
    };

    const onChildResize = (): void => {
      if (disposed) return;
      if (viewportDebounceTimer !== null) globalThis.clearTimeout(viewportDebounceTimer);
      viewportDebounceTimer = globalThis.setTimeout(() => {
        viewportDebounceTimer = null;
        emitChildViewport();
      }, 180);
      (viewportDebounceTimer as unknown as { unref?: () => void })?.unref?.();
    };

    const onChildVisibilityChange = (): void => {
      if (disposed) return;
      emitChildViewport();
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('beforeunload', onBeforeUnload);
      window.addEventListener('resize', onChildResize);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onChildVisibilityChange);
    }

    // Announce readiness so host immediately pushes current snapshot + negotiates proportional loopback streams
    try {
      const querySpec = parsePopoutQuery();
      const initVp = readChildViewport();
      childChannel?.postMessage({
        msgType: 'child-ready',
        windowLabel: cleanLabel,
        childId,
        ...(querySpec ? { kind: querySpec.kind, targetId: querySpec.targetId } : {}),
        ...(initVp.width > 0 ? { width: initVp.width } : {}),
        ...(initVp.height > 0 ? { height: initVp.height } : {}),
        hidden: initVp.hidden,
      } satisfies PopoutWireMessage);
      sendAction('request-sync', querySpec ? { kind: querySpec.kind, targetId: querySpec.targetId } : undefined);
    } catch {
      /* ignore */
    }

    return {
      sendAction,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (viewportDebounceTimer !== null) {
          globalThis.clearTimeout(viewportDebounceTimer);
          viewportDebounceTimer = null;
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('beforeunload', onBeforeUnload);
          window.removeEventListener('resize', onChildResize);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onChildVisibilityChange);
        }
        try {
          childChannel?.postMessage({
            msgType: 'child-bye',
            windowLabel: cleanLabel,
            childId,
          } satisfies PopoutWireMessage);
        } catch {
          /* ignore */
        }
        for (const cleanup of childTrackCleanups.splice(0)) {
          try {
            cleanup();
          } catch {
            /* ignore */
          }
        }
        if (childPc) {
          try {
            childPc.onicecandidate = null;
            childPc.ontrack = null;
            childPc.close();
          } catch {
            /* ignore */
          }
          childPc = null;
        }
        pendingIce.length = 0;
        receivedStreams.clear();
        receivedStreamsByMid.clear();
        deliveredStreamsByTile.clear();
        midToTile.clear();
        streamToTile.clear();
        trackToTile.clear();
        loggedFirstFrameTiles.clear();
        logCallTelemetry('popout', 'popout_close', {
          windowLabel: cleanLabel,
          reason: 'child_dispose',
        });
        try {
          childChannel?.close();
        } catch {
          /* ignore */
        }
        try {
          busChannel?.close();
        } catch {
          /* ignore */
        }
      },
    };
  }

  dispose(): void {
    for (const childId of [...this.hostPeers.keys()]) {
      this.disposeHostLoopbackPeer(childId);
    }
    this.connectedChildren.clear();
    for (const watcher of this.browserWatchers.values()) {
      globalThis.clearInterval(watcher);
    }
    this.browserWatchers.clear();
    this.browserWindows.clear();
    this.tauriWindows.clear();
    this.popoutSpecs.clear();
    this.activeStreams.clear();
    this.actionHandlers.clear();
    if (this.hostChannel) {
      try {
        this.hostChannel.close();
      } catch {
        /* ignore */
      }
      this.hostChannel = null;
    }
  }
}

export const popoutManager: PopoutWindowManager = new PopoutWindowManager();

export function restoreAllPopoutClicks(windowLabel?: string): void {
  popoutManager.restoreAllPopoutClicks(windowLabel);
}
