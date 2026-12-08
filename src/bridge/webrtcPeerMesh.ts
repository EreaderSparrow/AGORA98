/* ==========================================================================
   NT98 — Cross-Internet Encrypted WebRTC P2P Mesh Over Blind Relay (v0.5.0)
   --------------------------------------------------------------------------
   - Resolves Cloudflare TURN + STUN servers dynamically via
     `fetchRelayIceServers(relayBaseUrl)` (`GET /v1/blind/ice-servers`, 4s
     timeout, 30-min cache, `iceCandidatePoolSize: 4`) with instant offline
     fallback to Cloudflare + Google STUN:
       stun:stun.cloudflare.com:3478
       stun:stun.l.google.com:19302
   - Encrypts ALL SDP offers/answers, trickle ICE candidates, `track_meta`,
     and `track_meta_request` inside `EpochKeys.appKey` (AES-256-GCM, AAD
     `nt98-webrtc_signal-v1 || be64(epoch)`) published via `kind: 'webrtc_signal'`
     over `LiveRelayClient` — zero cleartext keys, zero candidate IPs leaked!
   - Establishes three DataChannels per peer:
       1. "nt98-ks-unreliable" ({ ordered: false, maxRetransmits: 0 })
          -> Sub-ms direct P2P `KeystrokeDatagramV1` streaming
       2. "nt98-p2p-swarm" ({ ordered: true })
          -> Direct P2P encrypted file chunks (`nt98-p2p-swarm-v1`) & SFrame media
       3. "nt98-ctrl" ({ ordered: true })
          -> Dual-path `track_meta` / `track_meta_request` control alongside
             encrypted `webrtc_signal` envelopes
   - Auto-ICE Recovery: immediate `pc.restartIce()` + renegotiation offer on
     `'failed'`, and after `> 3500 ms` of persistent `'disconnected'`.
   - Smooth High-FPS Video: `degradationPreference = 'maintain-framerate'`,
     `maxFramerate` (`60` camera default, up to `240` uncapped screen share),
     `maxBitrate` (`3_000_000` camera, `20_000_000` screen), `networkPriority: 'high'`.
   - Instant `ontrack` Auto-Classification + Authoritative `track_meta` Rebind.
   ========================================================================== */

import {
  type IceServersResponse,
  KEYSTROKE_DATACHANNEL_INIT,
  type RemoteMediaTrackEntry,
  type WebRtcMeshStats,
} from '../types/nt98';
import {
  type LiveRelayClient,
  type PeerDirectTransport,
  aesGcmOpenBytes,
  aesGcmSealBytes,
  appAad,
  be64,
  concatBytes,
  fromUtf8,
  sanitizeHandle,
  utf8,
} from './liveRelayClient';

export const WEBRTC_KS_CHANNEL_LABEL = 'nt98-ks-unreliable';
export const WEBRTC_SWARM_CHANNEL_LABEL = 'nt98-p2p-swarm';
export const WEBRTC_CTRL_CHANNEL_LABEL = 'nt98-ctrl';

export const DEFAULT_WEBRTC_STUN_SERVERS: ReadonlyArray<{ urls: string }> = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
] as const;

export const ICE_SERVERS_CACHE_MAX_MS = 30 * 60 * 1000;
export const ICE_FETCH_TIMEOUT_MS = 4000;
export const DISCONNECTED_ICE_RESTART_MS = 3600; // > 3500 ms persistent disconnected threshold

export const SWARM_FRAME_KIND = {
  SFRAME_BUNDLE: 0x01,
  P2P_CHUNK: 0x02,
} as const;

export type WebRtcSignalType =
  | 'peer-announce'
  | 'sdp-offer'
  | 'sdp-answer'
  | 'ice-candidate'
  | 'peer-bye'
  | 'track-meta'
  | 'track_meta'
  | 'track_meta_request';

export type WebRtcSignalKind = WebRtcSignalType;

export type MediaTrackKind = 'voice' | 'camera' | 'screen';
export const MEDIA_TRACK_KINDS: ReadonlyArray<MediaTrackKind> = ['voice', 'camera', 'screen'] as const;

/** Compact track role descriptor carried in `metaTracks` over encrypted `webrtc_signal` & `nt98-ctrl`. */
export interface MetaTrackDescriptor {
  streamId: string;
  trackId: string;
  kind: MediaTrackKind;
  ended?: boolean;
}

/** Encrypted track-role binding (never visible to the relay: sealed inside `webrtc_signal`). */
export interface TrackMetaEntry {
  type: 'track_meta';
  streamId: string;
  trackId: string;
  kind: MediaTrackKind;
  handle: string;
  ended?: boolean;
}

export interface WebRtcSignalPayload {
  v: 1;
  type: WebRtcSignalType;
  signalKind?: WebRtcSignalType;
  fromNonce: string;
  fromHandle: string;
  fromWireLeaf: number;
  toNonce?: string;
  sdp?: string;
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  /** Full current track-role map of the sender (on offers/answers/track_meta). */
  tracks?: TrackMetaEntry[];
  /** Canonical Phase 10 track metadata array (`streamId`, `trackId`, `kind`). */
  metaTracks?: MetaTrackDescriptor[];
  iceRestart?: boolean;
  ts: number;
}

export type WebRtcSignalMessage = WebRtcSignalPayload;

export function isMediaTrackKind(k: unknown): k is MediaTrackKind {
  return k === 'voice' || k === 'camera' || k === 'screen';
}

/* --------------------------------------------------------------------------
   Cloudflare TURN + STUN ICE Server Discovery & 30-Minute Cache
   -------------------------------------------------------------------------- */

interface CachedIceEntry {
  iceServers: RTCIceServer[];
  turnEnabled: boolean;
  expiresAtMs: number;
}

const iceServersCache = new Map<string, CachedIceEntry>();
const iceServersInFlight = new Map<string, Promise<RTCIceServer[]>>();
let latestTurnEnabled = false;

function cloneDefaultStunServers(): RTCIceServer[] {
  return DEFAULT_WEBRTC_STUN_SERVERS.map((s) => ({ urls: s.urls }));
}

function cloneIceServers(list: ReadonlyArray<RTCIceServer>): RTCIceServer[] {
  return list.map((s) => ({
    ...s,
    urls: Array.isArray(s.urls) ? [...s.urls] : s.urls,
  }));
}

export function hasTurnIceServer(iceServers: ReadonlyArray<RTCIceServer> | null | undefined): boolean {
  if (!Array.isArray(iceServers)) return false;
  for (const srv of iceServers) {
    if (!srv || !srv.urls) continue;
    const urls = Array.isArray(srv.urls) ? srv.urls : [srv.urls];
    for (const u of urls) {
      if (typeof u === 'string' && /^turns?:/i.test(u.trim())) {
        return true;
      }
    }
  }
  return false;
}

export function clearRelayIceServersCache(): void {
  iceServersCache.clear();
  iceServersInFlight.clear();
  latestTurnEnabled = false;
}

function normalizeRelayUrlForIce(relayBaseUrl: string | null | undefined): string | null {
  const clean = String(relayBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!clean || clean === 'offline' || clean === 'sim') return null;
  if (!/^https?:\/\//i.test(clean)) return null;
  return clean;
}

export function isRelayTurnCachedEnabled(relayBaseUrl?: string | null): boolean {
  const clean = normalizeRelayUrlForIce(relayBaseUrl);
  if (clean) {
    const hit = iceServersCache.get(clean);
    if (hit && hit.expiresAtMs > Date.now()) return hit.turnEnabled;
  }
  return latestTurnEnabled;
}

/**
 * Fetches `${relayBaseUrl}/v1/blind/ice-servers` with a 4s AbortSignal timeout,
 * caches per `relayBaseUrl` for `min(30m, ttl * 500)` ms, tracks TURN availability,
 * and falls back cleanly to Cloudflare + Google STUN if offline or unreachable.
 */
export async function fetchRelayIceServers(
  relayBaseUrl: string | null,
  fetchImpl?: typeof fetch,
): Promise<RTCIceServer[]> {
  const cleanUrl = normalizeRelayUrlForIce(relayBaseUrl);
  if (!cleanUrl) {
    return cloneDefaultStunServers();
  }

  const now = Date.now();
  const cached = iceServersCache.get(cleanUrl);
  if (cached && cached.expiresAtMs > now) {
    latestTurnEnabled = cached.turnEnabled;
    return cloneIceServers(cached.iceServers);
  }

  const fetchFn = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
  if (!fetchFn) {
    return cloneDefaultStunServers();
  }

  const runFetch = async (): Promise<RTCIceServer[]> => {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
      ctl !== null
        ? globalThis.setTimeout(() => {
            try {
              ctl.abort();
            } catch {
              /* ignore */
            }
          }, ICE_FETCH_TIMEOUT_MS)
        : null;
    (timer as unknown as { unref?: () => void } | null)?.unref?.();

    try {
      const resp = await fetchFn(`${cleanUrl}/v1/blind/ice-servers`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: ctl?.signal,
      });
      if (!resp.ok) {
        return cloneDefaultStunServers();
      }
      const data = (await resp.json()) as Partial<IceServersResponse> | null;
      const rawList = Array.isArray(data?.iceServers) ? data.iceServers : [];
      const validServers: RTCIceServer[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const urls = (item as RTCIceServer).urls;
        if (typeof urls === 'string' && urls.trim()) {
          validServers.push({ ...(item as RTCIceServer), urls: urls.trim() });
        } else if (Array.isArray(urls) && urls.length > 0) {
          const cleanUrls = urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
          if (cleanUrls.length > 0) {
            validServers.push({ ...(item as RTCIceServer), urls: cleanUrls });
          }
        }
      }

      const finalServers = validServers.length > 0 ? validServers : cloneDefaultStunServers();
      const turnDetected = Boolean(data?.turn_enabled) || hasTurnIceServer(finalServers);
      const ttlSec = typeof data?.ttl === 'number' && Number.isFinite(data.ttl) && data.ttl > 0 ? data.ttl : 86400;
      const cacheTtlMs = Math.min(ICE_SERVERS_CACHE_MAX_MS, Math.max(60_000, Math.round(ttlSec * 500)));

      iceServersCache.set(cleanUrl, {
        iceServers: cloneIceServers(finalServers),
        turnEnabled: turnDetected,
        expiresAtMs: Date.now() + cacheTtlMs,
      });
      latestTurnEnabled = turnDetected;
      return cloneIceServers(finalServers);
    } catch {
      return cloneDefaultStunServers();
    } finally {
      if (timer !== null) globalThis.clearTimeout(timer);
    }
  };

  if (!fetchImpl) {
    const existing = iceServersInFlight.get(cleanUrl);
    if (existing) return existing.then((list) => cloneIceServers(list));
    const p = runFetch().finally(() => {
      iceServersInFlight.delete(cleanUrl);
    });
    iceServersInFlight.set(cleanUrl, p);
    return p;
  }

  return runFetch();
}

/* --------------------------------------------------------------------------
   Pure Track Auto-Classification Helper (Node-25 Unit-Testable)
   -------------------------------------------------------------------------- */

const SCREEN_LABEL_HINT_RE = /\b(screen|display|window|monitor|desktop|capture|tab|surface|present)\b/i;

export function classifyUntaggedRemoteTrack(params: {
  mediaKind: string;
  trackLabel?: string;
  existingCameraStreamId?: string | null;
  streamId: string;
}): MediaTrackKind {
  if (params.mediaKind === 'audio') return 'voice';
  const label = String(params.trackLabel ?? '').trim();
  if (label && SCREEN_LABEL_HINT_RE.test(label)) {
    return 'screen';
  }
  if (params.existingCameraStreamId && params.existingCameraStreamId !== params.streamId) {
    return 'screen';
  }
  return 'camera';
}

/* --------------------------------------------------------------------------
   HD Opus SDP tuning (pure — unit-testable in Node 25)
   -------------------------------------------------------------------------- */

export const OPUS_HD_BITRATE_BPS = 256000;

/**
 * Rewrites every Opus `a=fmtp:` line (inserting one if absent) with
 * `stereo=1;sprop-stereo=1;maxaveragebitrate=<bps>;useinbandfec=1;minptime=10`,
 * preserving any other existing parameters and the SDP's line endings.
 */
export function mungeOpusSdp(sdp: string, bitrateBps: number = OPUS_HD_BITRATE_BPS): string {
  if (typeof sdp !== 'string' || sdp.length === 0) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const opusPts = new Set<string>();
  for (const l of lines) {
    const m = /^a=rtpmap:(\d+) opus\/48000/i.exec(l);
    if (m) opusPts.add(m[1]);
  }
  if (opusPts.size === 0) return sdp;
  const bps = Math.max(6000, Math.min(510000, Math.round(Number(bitrateBps) || OPUS_HD_BITRATE_BPS)));
  const forced: Array<[string, string]> = [
    ['stereo', '1'],
    ['sprop-stereo', '1'],
    ['maxaveragebitrate', String(bps)],
    ['useinbandfec', '1'],
    ['minptime', '10'],
  ];
  const tune = (existing: string): string => {
    const params = new Map<string, string>();
    for (const part of existing.split(';')) {
      const t = part.trim();
      if (!t) continue;
      const eq = t.indexOf('=');
      if (eq < 0) params.set(t, '');
      else params.set(t.slice(0, eq).trim(), t.slice(eq + 1).trim());
    }
    for (const [k, v] of forced) params.set(k, v);
    return [...params.entries()].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
  };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    const f = /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (f && opusPts.has(f[1])) {
      seen.add(f[1]);
      out.push(`a=fmtp:${f[1]} ${tune(f[2])}`);
      continue;
    }
    out.push(l);
  }
  for (const pt of opusPts) {
    if (seen.has(pt)) continue;
    const idx = out.findIndex((l) => l.toLowerCase().startsWith(`a=rtpmap:${pt} opus/48000`));
    if (idx >= 0) out.splice(idx + 1, 0, `a=fmtp:${pt} ${tune('')}`);
  }
  return out.join(eol);
}

export function isWebRtcSupported(): boolean {
  return typeof RTCPeerConnection !== 'undefined';
}

export function webrtcSignalAad(epoch: number): Uint8Array {
  return appAad(epoch, 'webrtc_signal');
}

export async function sealWebRtcSignal(
  appKey: CryptoKey,
  epoch: number,
  msg: WebRtcSignalPayload,
): Promise<Uint8Array> {
  return aesGcmSealBytes(appKey, webrtcSignalAad(epoch), utf8(JSON.stringify(msg)));
}

export async function openWebRtcSignal(
  appKey: CryptoKey,
  epoch: number,
  sealed: Uint8Array,
): Promise<WebRtcSignalPayload> {
  const plain = await aesGcmOpenBytes(appKey, webrtcSignalAad(epoch), sealed);
  const parsed = JSON.parse(fromUtf8(plain)) as Partial<WebRtcSignalPayload> | null;
  const resolvedKind = parsed?.signalKind ?? parsed?.type;
  if (!parsed || parsed.v !== 1 || typeof resolvedKind !== 'string' || typeof parsed.fromNonce !== 'string') {
    throw new Error('Malformed WebRTC signal payload');
  }
  return {
    ...(parsed as WebRtcSignalPayload),
    type: (parsed.type ?? resolvedKind) as WebRtcSignalType,
    signalKind: (parsed.signalKind ?? resolvedKind) as WebRtcSignalType,
  };
}

/* --------------------------------------------------------------------------
   DataChannel Binary Framing Helpers (Pure — testable in Node 25 & Browser)
   -------------------------------------------------------------------------- */

export function packKeystrokeDcFrame(groupId: string, wire: Uint8Array): Uint8Array {
  const gBytes = utf8(groupId);
  if (gBytes.length === 0 || gBytes.length > 255) {
    throw new Error('Invalid groupId length for Keystroke DataChannel frame');
  }
  return concatBytes(new Uint8Array([gBytes.length]), gBytes, wire);
}

export function unpackKeystrokeDcFrame(frame: Uint8Array): { groupId: string; wire: Uint8Array } | null {
  if (frame.length < 2) return null;
  const gLen = frame[0];
  if (gLen === 0 || frame.length < 1 + gLen + 42) return null;
  const groupId = fromUtf8(frame.subarray(1, 1 + gLen));
  const wire = frame.subarray(1 + gLen);
  return { groupId, wire };
}

export function packSframeDcFrame(groupId: string, epoch: number, packets: Uint8Array[]): Uint8Array {
  const gBytes = utf8(groupId);
  const parts: Uint8Array[] = [new Uint8Array([SWARM_FRAME_KIND.SFRAME_BUNDLE, gBytes.length]), gBytes, be64(epoch)];
  for (const pkt of packets) {
    const len = new Uint8Array(2);
    new DataView(len.buffer).setUint16(0, pkt.length, false);
    parts.push(len, pkt);
  }
  return concatBytes(...parts);
}

export function packSwarmChunkDcFrame(
  groupId: string,
  p: { transferId: string; index: number; total: number; baoHex: string; sealed: Uint8Array },
): Uint8Array {
  const metaBytes = utf8(
    JSON.stringify({
      g: groupId,
      t: p.transferId,
      i: p.index,
      n: p.total,
      b: p.baoHex,
    }),
  );
  const metaLen = new Uint8Array(2);
  new DataView(metaLen.buffer).setUint16(0, metaBytes.length, false);
  return concatBytes(new Uint8Array([SWARM_FRAME_KIND.P2P_CHUNK]), metaLen, metaBytes, p.sealed);
}

export type UnpackedSwarmFrame =
  | { kind: 'sframe'; groupId: string; epoch: number; packets: Uint8Array[] }
  | {
      kind: 'p2p_chunk';
      groupId: string;
      transferId: string;
      index: number;
      total: number;
      baoHex: string;
      sealed: Uint8Array;
    };

export function unpackSwarmDcFrame(frame: Uint8Array): UnpackedSwarmFrame | null {
  if (frame.length < 4) return null;
  const tag = frame[0];
  if (tag === SWARM_FRAME_KIND.SFRAME_BUNDLE) {
    const gLen = frame[1];
    if (gLen === 0 || frame.length < 2 + gLen + 8) return null;
    const groupId = fromUtf8(frame.subarray(2, 2 + gLen));
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const epoch = Number(dv.getBigUint64(2 + gLen, false));
    const packets: Uint8Array[] = [];
    let off = 2 + gLen + 8;
    while (off + 2 <= frame.length) {
      const len = dv.getUint16(off, false);
      off += 2;
      if (off + len > frame.length) break;
      packets.push(frame.subarray(off, off + len));
      off += len;
    }
    return { kind: 'sframe', groupId, epoch, packets };
  }
  if (tag === SWARM_FRAME_KIND.P2P_CHUNK) {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const metaLen = dv.getUint16(1, false);
    if (metaLen === 0 || frame.length <= 3 + metaLen) return null;
    let meta: { g?: string; t?: string; i?: number; n?: number; b?: string };
    try {
      meta = JSON.parse(fromUtf8(frame.subarray(3, 3 + metaLen))) as {
        g?: string;
        t?: string;
        i?: number;
        n?: number;
        b?: string;
      };
    } catch {
      return null;
    }
    if (!meta.g || !meta.t || typeof meta.i !== 'number') return null;
    const sealed = frame.subarray(3 + metaLen);
    return {
      kind: 'p2p_chunk',
      groupId: meta.g,
      transferId: meta.t,
      index: meta.i,
      total: Number(meta.n ?? 1),
      baoHex: String(meta.b ?? ''),
      sealed,
    };
  }
  return null;
}

/* --------------------------------------------------------------------------
   Peer Entry & WebRtcPeerMesh Controller
   -------------------------------------------------------------------------- */

interface PeerSession {
  remoteNonce: string;
  remoteHandle: string;
  remoteWireLeaf: number;
  groupId: string;
  pc: RTCPeerConnection;
  ksChannel: RTCDataChannel | null;
  swarmChannel: RTCDataChannel | null;
  ctrlChannel: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  remoteDescSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  repliedAnnounce: boolean;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  pendingIceRestart: boolean;
  lastIceRestartMs: number;
  iceRestartCount: number;
  disposed: boolean;
  /** Local senders per media role; `streamId` is the msid advertised to this peer. */
  localSenders: Map<MediaTrackKind, { streamId: string; senders: RTCRtpSender[] }>;
  /** Remote streamId -> role (provisional or authoritative). */
  remoteKinds: Map<string, MediaTrackKind>;
  /** Remote trackId -> role learned from encrypted track_meta. */
  remoteTrackKinds: Map<string, MediaTrackKind>;
  /** Stream IDs that have been confirmed by authoritative `track_meta`. */
  authoritativeRemoteStreams: Set<string>;
  /** Remote streams seen via ontrack (streamId -> stream). */
  remoteStreams: Map<string, MediaStream>;
  /** Role -> remote streamId currently rendered in that tile. */
  remoteTiles: Map<MediaTrackKind, string>;
}

export interface WebRtcPeerMeshOptions {
  iceServers?: ReadonlyArray<RTCIceServer>;
  relayBaseUrl?: string | null;
  preferredFrameRate?: number;
  signalGroupId?: string;
  onStatsChange?: (stats: WebRtcMeshStats) => void;
  /** Remote voice/camera/screen stream (re)bound to tile `${peerHandle}:${kind}`. */
  onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  /** Remote tile's media ended (track removed, peer left or connection closed). */
  onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  /** Opus target for outbound voice (default 256 kbps HD stereo). */
  opusBitrateBps?: number;
}

const MAX_SWARM_BUFFER_BYTES = 2 * 1024 * 1024;
const liveMeshes = new Set<WebRtcPeerMesh>();

export function isAnyWebRtcPeerMeshActive(): boolean {
  for (const mesh of liveMeshes) {
    if (mesh.isPeerMeshActive()) return true;
  }
  return false;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function clampFps(fps: number): number {
  if (!Number.isFinite(fps)) return 60;
  return Math.max(15, Math.min(240, Math.round(fps)));
}

export class WebRtcPeerMesh implements PeerDirectTransport {
  readonly supported: boolean;

  private readonly client: LiveRelayClient;
  private readonly customIceServers: RTCIceServer[] | null;
  private iceServers: RTCIceServer[];
  private relayBaseUrl: string | null;
  private resolvedTurnEnabled = false;
  private preferredFrameRate: number;
  private readonly onStatsChange?: (stats: WebRtcMeshStats) => void;
  private readonly onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  private readonly onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  private readonly opusBitrateBps: number;
  private localStreams = new Map<MediaTrackKind, MediaStream>();
  private signalGroupId: string;
  private peers = new Map<string, PeerSession>();
  private pendingSessions = new Map<string, Promise<PeerSession>>();
  private signalQueues = new Map<string, Promise<void>>();
  private knownPeerNonces = new Set<string>();
  private announceCooldown = new Map<string, number>();
  private counters = {
    txKsP2p: 0,
    rxKsP2p: 0,
    txSwarmP2p: 0,
    rxSwarmP2p: 0,
    signalsSent: 0,
    signalsReceived: 0,
  };

  constructor(client: LiveRelayClient, opts: WebRtcPeerMeshOptions = {}) {
    this.client = client;
    this.supported = isWebRtcSupported();
    this.customIceServers = opts.iceServers ? cloneIceServers(opts.iceServers) : null;
    this.iceServers = this.customIceServers ? cloneIceServers(this.customIceServers) : cloneDefaultStunServers();
    this.resolvedTurnEnabled = hasTurnIceServer(this.iceServers);
    this.relayBaseUrl = normalizeRelayUrlForIce(opts.relayBaseUrl ?? client.status?.baseUrl ?? null);
    this.preferredFrameRate = clampFps(opts.preferredFrameRate ?? 60);
    this.signalGroupId = opts.signalGroupId ?? 'general-console';
    this.onStatsChange = opts.onStatsChange;
    this.onRemoteTrack = opts.onRemoteTrack;
    this.onRemoteTrackEnded = opts.onRemoteTrackEnded;
    this.opusBitrateBps = opts.opusBitrateBps ?? OPUS_HD_BITRATE_BPS;
    liveMeshes.add(this);
    this.client.attachDirectTransport(this);
    if (this.relayBaseUrl && this.supported) {
      void this.refreshIceServers();
    }
    this.emitStats();
  }

  setRelayBaseUrl(url: string | null): void {
    const clean = normalizeRelayUrlForIce(url);
    if (this.relayBaseUrl === clean) return;
    this.relayBaseUrl = clean;
    if (!clean) {
      this.resolvedTurnEnabled = hasTurnIceServer(this.customIceServers);
      return;
    }
    if (isRelayTurnCachedEnabled(clean)) {
      this.resolvedTurnEnabled = true;
    }
    if (this.supported) {
      void this.refreshIceServers();
    }
  }

  getRelayBaseUrl(): string | null {
    return this.effectiveRelayBaseUrl();
  }

  private effectiveRelayBaseUrl(): string | null {
    return this.relayBaseUrl ?? normalizeRelayUrlForIce(this.client.status?.baseUrl ?? null);
  }

  turnEnabled(): boolean {
    if (this.resolvedTurnEnabled || hasTurnIceServer(this.iceServers)) return true;
    return isRelayTurnCachedEnabled(this.effectiveRelayBaseUrl());
  }

  setPreferredFrameRate(fps: number): void {
    this.preferredFrameRate = clampFps(fps);
    for (const session of this.peers.values()) {
      this.retuneSenders(session);
    }
  }

  getPreferredFrameRate(): number {
    return this.preferredFrameRate;
  }

  /** True whenever TURN is enabled or any peer connection is active/negotiating (`new | connecting | connected`). */
  isPeerMeshActive(): boolean {
    if (!this.supported) return false;
    if (this.turnEnabled()) return true;
    for (const p of this.peers.values()) {
      if (p.disposed) continue;
      const cs = p.pc.connectionState;
      const ics = p.pc.iceConnectionState;
      if (cs === 'new' || cs === 'connecting' || cs === 'connected') return true;
      if (ics === 'new' || ics === 'checking' || ics === 'connected' || ics === 'completed') return true;
      if (p.ksChannel?.readyState === 'open' || p.swarmChannel?.readyState === 'open') return true;
    }
    return false;
  }

  private async refreshIceServers(): Promise<RTCIceServer[]> {
    const targetUrl = this.effectiveRelayBaseUrl();
    if (!targetUrl) {
      return this.customIceServers ? cloneIceServers(this.customIceServers) : cloneDefaultStunServers();
    }
    const fetched = await fetchRelayIceServers(targetUrl);
    this.iceServers = fetched;
    this.resolvedTurnEnabled = hasTurnIceServer(fetched) || isRelayTurnCachedEnabled(targetUrl);
    return fetched;
  }

  private async resolveIceServersForPeer(): Promise<RTCIceServer[]> {
    const targetUrl = this.effectiveRelayBaseUrl();
    if (targetUrl) {
      return this.refreshIceServers();
    }
    if (this.customIceServers) {
      return cloneIceServers(this.customIceServers);
    }
    return cloneDefaultStunServers();
  }

  getStats(): WebRtcMeshStats {
    let connectedPeers = 0;
    let ksOpen = 0;
    let swarmOpen = 0;
    const handles = new Set<string>();

    for (const p of this.peers.values()) {
      const ksReady = p.ksChannel?.readyState === 'open';
      const swReady = p.swarmChannel?.readyState === 'open';
      if (ksReady) ksOpen++;
      if (swReady) swarmOpen++;
      if (ksReady || swReady || p.pc.connectionState === 'connected') {
        connectedPeers++;
        if (p.remoteHandle) handles.add(p.remoteHandle);
      }
    }

    return {
      supported: this.supported,
      connectedPeers,
      peerHandles: [...handles],
      ksDataChannelsOpen: ksOpen,
      swarmDataChannelsOpen: swarmOpen,
      txKsP2p: this.counters.txKsP2p,
      rxKsP2p: this.counters.rxKsP2p,
      txSwarmP2p: this.counters.txSwarmP2p,
      rxSwarmP2p: this.counters.rxSwarmP2p,
      signalsSent: this.counters.signalsSent,
      signalsReceived: this.counters.signalsReceived,
    };
  }

  connectedPeerCount(): number {
    let n = 0;
    for (const p of this.peers.values()) {
      if (WebRtcPeerMesh.sessionConnected(p)) {
        n++;
      }
    }
    return n;
  }

  private static sessionConnected(p: PeerSession): boolean {
    return (
      p.pc.connectionState === 'connected' ||
      p.ksChannel?.readyState === 'open' ||
      p.swarmChannel?.readyState === 'open'
    );
  }

  /** True when at least one peer has a live WebRTC P2P path (media / DataChannels). */
  hasConnectedPeer(): boolean {
    if (!this.supported) return false;
    for (const p of this.peers.values()) {
      if (WebRtcPeerMesh.sessionConnected(p)) return true;
    }
    return false;
  }

  connectedPeerHandles(): string[] {
    const out = new Set<string>();
    for (const p of this.peers.values()) {
      if (WebRtcPeerMesh.sessionConnected(p) && p.remoteHandle) out.add(p.remoteHandle);
    }
    return [...out];
  }

  /* ----- Real MediaStreamTrack Attachment, High-FPS Tuning & Renegotiation ----- */

  setLocalMediaStream(kind: MediaTrackKind, stream: MediaStream | null): void {
    if (!isMediaTrackKind(kind)) return;
    const live = stream && stream.getTracks().some((t) => t.readyState !== 'ended') ? stream : null;
    if (live) this.localStreams.set(kind, live);
    else this.localStreams.delete(kind);
    if (!this.supported) return;
    for (const session of this.peers.values()) {
      this.applyLocalStream(session, kind, live);
      void this.sendTrackMeta(session, live ? undefined : kind);
    }
  }

  getLocalMediaStream(kind: MediaTrackKind): MediaStream | null {
    return this.localStreams.get(kind) ?? null;
  }

  private applyLocalStream(session: PeerSession, kind: MediaTrackKind, stream: MediaStream | null): void {
    const pc = session.pc;
    if (session.disposed || pc.signalingState === 'closed') return;
    const entry = session.localSenders.get(kind);
    const tracks = stream ? stream.getTracks().filter((t) => t.readyState !== 'ended') : [];

    if (entry && tracks.length > 0 && stream) {
      const curKinds = entry.senders.map((s) => s.track?.kind ?? '').sort().join(',');
      const nextKinds = tracks.map((t) => t.kind).sort().join(',');
      if (curKinds === nextKinds && entry.senders.every((s) => s.track)) {
        const pool = [...entry.senders];
        for (const t of tracks) {
          const i = pool.findIndex((s) => s.track?.kind === t.kind);
          if (i < 0) continue;
          const sender = pool.splice(i, 1)[0];
          if (sender.track !== t) {
            void sender
              .replaceTrack(t)
              .then(() => this.tuneSender(sender, kind, t.kind))
              .catch(() => undefined);
          } else {
            void this.tuneSender(sender, kind, t.kind);
          }
        }
        entry.streamId = stream.id;
        return;
      }
    }

    if (entry) {
      for (const sender of entry.senders) {
        try {
          pc.removeTrack(sender);
        } catch {
          /* already removed / pc closing */
        }
      }
      session.localSenders.delete(kind);
    }
    if (!stream || tracks.length === 0) return;

    const senders: RTCRtpSender[] = [];
    for (const t of tracks) {
      try {
        if (t.kind === 'video' && 'contentHint' in t) {
          const hintTrack = t as MediaStreamTrack & { contentHint: string };
          if (!hintTrack.contentHint) {
            hintTrack.contentHint = 'motion';
          }
        }
        const sender = pc.addTrack(t, stream);
        senders.push(sender);
        void this.tuneSender(sender, kind, t.kind);
      } catch {
        /* track already attached on this pc */
      }
    }
    if (senders.length > 0) session.localSenders.set(kind, { streamId: stream.id, senders });
  }

  private async tuneSender(sender: RTCRtpSender, kind: MediaTrackKind, mediaKind: string): Promise<void> {
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    try {
      const params = sender.getParameters() as RTCRtpSendParameters & {
        degradationPreference?: RTCDegradationPreference;
      };
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0] as RTCRtpEncodingParameters & {
        maxFramerate?: number;
        networkPriority?: RTCPriorityType;
        priority?: RTCPriorityType;
      };
      if (mediaKind === 'audio') {
        enc.maxBitrate = this.opusBitrateBps;
        enc.networkPriority = 'high';
        enc.priority = 'high';
      } else {
        params.degradationPreference = 'maintain-framerate';
        const trackFps =
          typeof sender.track?.getSettings === 'function' ? Number(sender.track.getSettings().frameRate ?? 0) : 0;
        const targetFps =
          kind === 'screen'
            ? clampFps(Math.max(this.preferredFrameRate, trackFps || 60))
            : clampFps(trackFps > 0 ? Math.max(trackFps, this.preferredFrameRate) : this.preferredFrameRate);
        enc.maxFramerate = targetFps;
        enc.maxBitrate = kind === 'screen' ? 20_000_000 : 3_000_000;
        enc.scaleResolutionDownBy = 1.0;
        enc.networkPriority = 'high';
        enc.priority = 'high';
      }
      await sender.setParameters(params);
    } catch {
      /* parameters not yet writable before SDP settles or unsupported field on engine */
    }
  }

  /** Re-applies smooth high-FPS / bitrate parameters once SDP settles or connection opens. */
  private retuneSenders(session: PeerSession): void {
    for (const [kind, entry] of session.localSenders) {
      for (const sender of entry.senders) {
        if (sender.track) void this.tuneSender(sender, kind, sender.track.kind);
      }
    }
  }

  private trackMetaFor(session: PeerSession): TrackMetaEntry[] {
    const out: TrackMetaEntry[] = [];
    for (const [kind, entry] of session.localSenders) {
      for (const sender of entry.senders) {
        if (!sender.track || sender.track.readyState === 'ended') continue;
        out.push({
          type: 'track_meta',
          streamId: entry.streamId,
          trackId: sender.track.id ?? '',
          kind,
          handle: this.client.handle,
        });
      }
    }
    return out;
  }

  private metaTracksFor(session: PeerSession, endedKind?: MediaTrackKind): MetaTrackDescriptor[] {
    const out: MetaTrackDescriptor[] = this.trackMetaFor(session).map((t) => ({
      streamId: t.streamId,
      trackId: t.trackId,
      kind: t.kind,
    }));
    if (endedKind) {
      out.push({ streamId: '', trackId: '', kind: endedKind, ended: true });
    }
    return out;
  }

  private sendCtrlDcJson(session: PeerSession, obj: Record<string, unknown>): void {
    const dc = session.ctrlChannel;
    if (!dc || dc.readyState !== 'open') return;
    try {
      dc.send(utf8(JSON.stringify(obj)) as unknown as ArrayBufferView<ArrayBuffer>);
    } catch {
      /* channel closing */
    }
  }

  private async sendTrackMeta(session: PeerSession, endedKind?: MediaTrackKind): Promise<void> {
    if (session.disposed) return;
    const tracks = this.trackMetaFor(session);
    if (endedKind) {
      tracks.push({
        type: 'track_meta',
        streamId: '',
        trackId: '',
        kind: endedKind,
        handle: this.client.handle,
        ended: true,
      });
    }
    const metaTracks = this.metaTracksFor(session, endedKind);

    // Dual-path 1: direct `nt98-ctrl` DataChannel when open
    this.sendCtrlDcJson(session, {
      v: 1,
      signalKind: 'track_meta',
      type: 'track_meta',
      tracks,
      metaTracks,
      ts: Date.now(),
    });

    // Dual-path 2: AES-256-GCM encrypted `webrtc_signal` relay envelope
    await this.sendSignal(session.groupId, {
      v: 1,
      type: 'track_meta',
      signalKind: 'track_meta',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      toNonce: session.remoteNonce,
      tracks,
      metaTracks,
      ts: Date.now(),
    });
  }

  private async sendTrackMetaRequest(session: PeerSession): Promise<void> {
    if (session.disposed) return;
    this.sendCtrlDcJson(session, {
      v: 1,
      signalKind: 'track_meta_request',
      type: 'track_meta_request',
      ts: Date.now(),
    });
    await this.sendSignal(session.groupId, {
      v: 1,
      type: 'track_meta_request',
      signalKind: 'track_meta_request',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      toNonce: session.remoteNonce,
      ts: Date.now(),
    });
  }

  /** Apply a peer's encrypted track-role map (`metaTracks` or `tracks`) and rebind any provisional streams. */
  private applyRemoteTrackMeta(
    session: PeerSession,
    rawTracks?: unknown,
    rawMetaTracks?: unknown,
  ): void {
    const combined: Array<{ streamId: string; trackId: string; kind: MediaTrackKind; ended?: boolean }> = [];
    const seenKeys = new Set<string>();

    const ingestList = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (const item of list.slice(0, 24)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<TrackMetaEntry & MetaTrackDescriptor>;
        if (!isMediaTrackKind(rec.kind)) continue;
        const streamId = typeof rec.streamId === 'string' ? rec.streamId : '';
        const trackId = typeof rec.trackId === 'string' ? rec.trackId : '';
        const ended = Boolean(rec.ended);
        const dedupKey = `${rec.kind}|${streamId}|${trackId}|${ended ? '1' : '0'}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        combined.push({ streamId, trackId, kind: rec.kind, ended });
      }
    };

    ingestList(rawMetaTracks);
    ingestList(rawTracks);
    if (combined.length === 0 && !Array.isArray(rawMetaTracks) && !Array.isArray(rawTracks)) return;

    const activeKinds = new Set<MediaTrackKind>();
    const explicitlyEndedKinds = new Set<MediaTrackKind>();
    const activeVideoKinds: MediaTrackKind[] = [];

    for (const meta of combined) {
      if (meta.ended) {
        explicitlyEndedKinds.add(meta.kind);
        continue;
      }
      activeKinds.add(meta.kind);
      if ((meta.kind === 'camera' || meta.kind === 'screen') && !activeVideoKinds.includes(meta.kind)) {
        activeVideoKinds.push(meta.kind);
      }
      if (meta.trackId) {
        session.remoteTrackKinds.set(meta.trackId, meta.kind);
      }

      // Resolve matching remote stream by `streamId` OR by `trackId` inside any active remote stream
      let matchedStream: MediaStream | undefined = meta.streamId ? session.remoteStreams.get(meta.streamId) : undefined;
      if (!matchedStream && meta.trackId) {
        for (const candidate of session.remoteStreams.values()) {
          if (candidate.getTracks().some((tr) => tr.id === meta.trackId)) {
            matchedStream = candidate;
            break;
          }
        }
      }

      const targetStreamId = matchedStream?.id ?? meta.streamId;
      if (!targetStreamId) continue;

      const prevKind = session.remoteKinds.get(targetStreamId);
      session.remoteKinds.set(targetStreamId, meta.kind);
      session.authoritativeRemoteStreams.add(targetStreamId);

      if (matchedStream) {
        if (prevKind && prevKind !== meta.kind && session.remoteTiles.get(prevKind) === matchedStream.id) {
          this.endRemoteTile(session, prevKind);
        }
        if (prevKind !== meta.kind || session.remoteTiles.get(meta.kind) !== matchedStream.id) {
          this.bindRemoteTile(session, meta.kind, matchedStream);
        }
      }
    }

    // Fallback reconciliation when Unified Plan synthesized a new local `stream.id` on `ontrack`
    // and only a single unambiguous video role (e.g. `'screen'`) is advertised by the sender:
    if (activeVideoKinds.length === 1) {
      const onlyVideoKind = activeVideoKinds[0];
      const unmatchedVideoStreams = [...session.remoteStreams.values()].filter(
        (s) =>
          !session.authoritativeRemoteStreams.has(s.id) &&
          s.getVideoTracks().some((t) => t.readyState !== 'ended'),
      );
      if (unmatchedVideoStreams.length === 1) {
        const s = unmatchedVideoStreams[0];
        const prevKind = session.remoteKinds.get(s.id);
        session.remoteKinds.set(s.id, onlyVideoKind);
        session.authoritativeRemoteStreams.add(s.id);
        if (prevKind && prevKind !== onlyVideoKind && session.remoteTiles.get(prevKind) === s.id) {
          this.endRemoteTile(session, prevKind);
        }
        if (prevKind !== onlyVideoKind || session.remoteTiles.get(onlyVideoKind) !== s.id) {
          this.bindRemoteTile(session, onlyVideoKind, s);
        }
      }
    }

    // Cleanly end any tile that was explicitly marked ended or is no longer present in an authoritative full snapshot
    for (const endedKind of explicitlyEndedKinds) {
      if (!activeKinds.has(endedKind)) {
        this.endRemoteTile(session, endedKind);
      }
    }
    if (combined.length > 0) {
      for (const [kind, tileStreamId] of [...session.remoteTiles.entries()]) {
        if (!activeKinds.has(kind) && session.authoritativeRemoteStreams.has(tileStreamId)) {
          this.endRemoteTile(session, kind);
        }
      }
    }
  }

  private bindRemoteTile(session: PeerSession, kind: MediaTrackKind, stream: MediaStream): void {
    session.remoteTiles.set(kind, stream.id);
    const peerHandle = session.remoteHandle;
    try {
      this.onRemoteTrack?.({
        tileId: `${peerHandle}:${kind}`,
        peerHandle,
        kind,
        stream,
        updatedAtMs: Date.now(),
      });
    } catch {
      /* UI handler errors must never break signaling */
    }
  }

  private endRemoteTile(session: PeerSession, kind: MediaTrackKind): void {
    if (!session.remoteTiles.has(kind)) return;
    session.remoteTiles.delete(kind);
    const peerHandle = session.remoteHandle;
    try {
      this.onRemoteTrackEnded?.(`${peerHandle}:${kind}`, peerHandle, kind);
    } catch {
      /* ignore UI handler errors */
    }
  }

  private dropRemoteStream(session: PeerSession, stream: MediaStream): void {
    const kind = session.remoteKinds.get(stream.id);
    if (kind && session.remoteTiles.get(kind) === stream.id) this.endRemoteTile(session, kind);
    session.remoteStreams.delete(stream.id);
    session.authoritativeRemoteStreams.delete(stream.id);
  }

  /**
   * Instant `ontrack` Auto-Classification:
   * Never drops or delays an untagged video stream! Immediately classifies as `'camera'`
   * (or `'screen'` if label hints display/screen or a camera stream is already active for this peer),
   * emits `onRemoteTrack` on frame 1, requests authoritative `track_meta`, and seamlessly re-emits
   * if `track_meta` updates the role.
   */
  private handleRemoteTrack(session: PeerSession, ev: RTCTrackEvent): void {
    let stream: MediaStream | null = ev.streams && ev.streams[0] ? ev.streams[0] : null;
    if (!stream) {
      if (typeof MediaStream === 'undefined') return;
      stream = new MediaStream([ev.track]);
    }
    const s = stream;
    const firstSight = !session.remoteStreams.has(s.id);
    session.remoteStreams.set(s.id, s);
    ev.track.addEventListener('ended', () => {
      if (!s.getTracks().some((t) => t.readyState !== 'ended')) this.dropRemoteStream(session, s);
    });
    if (firstSight) {
      s.addEventListener('removetrack', () => {
        if (s.getTracks().length === 0) this.dropRemoteStream(session, s);
      });
    }

    const knownByStream = session.remoteKinds.get(s.id);
    const knownByTrack = ev.track?.id ? session.remoteTrackKinds.get(ev.track.id) : undefined;
    const authoritative =
      (knownByStream && session.authoritativeRemoteStreams.has(s.id) ? knownByStream : undefined) ?? knownByTrack;

    if (authoritative) {
      session.remoteKinds.set(s.id, authoritative);
      session.authoritativeRemoteStreams.add(s.id);
      this.bindRemoteTile(session, authoritative, s);
      return;
    }

    if (knownByStream) {
      this.bindRemoteTile(session, knownByStream, s);
      void this.sendTrackMetaRequest(session);
      return;
    }

    const existingCamId = session.remoteTiles.get('camera');
    const activeCamId = existingCamId && session.remoteStreams.has(existingCamId) ? existingCamId : null;
    const provisionalKind = classifyUntaggedRemoteTrack({
      mediaKind: ev.track.kind,
      trackLabel: ev.track.label,
      existingCameraStreamId: activeCamId,
      streamId: s.id,
    });

    session.remoteKinds.set(s.id, provisionalKind);
    this.bindRemoteTile(session, provisionalKind, s);
    if (ev.track.kind === 'video') {
      void this.sendTrackMetaRequest(session);
    }
  }

  private async setLocalDescriptionTuned(session: PeerSession, desc: RTCSessionDescriptionInit): Promise<void> {
    const tuned: RTCSessionDescriptionInit = desc.sdp
      ? { type: desc.type, sdp: mungeOpusSdp(desc.sdp, this.opusBitrateBps) }
      : desc;
    try {
      await session.pc.setLocalDescription(tuned);
    } catch {
      await session.pc.setLocalDescription(desc);
    }
  }

  private async negotiate(session: PeerSession): Promise<void> {
    if (!this.supported || !this.client.isLive() || session.disposed) return;
    if (session.makingOffer || session.pc.signalingState !== 'stable') return;
    const isInitiator = this.client.nonce < session.remoteNonce;
    if (!isInitiator && !session.remoteDescSet) return;
    const restart = session.pendingIceRestart;
    session.pendingIceRestart = false;
    try {
      await this.initiateOffer(session, isInitiator, restart);
    } catch {
      /* relay fallback stays active */
    } finally {
      this.emitStats();
    }
  }

  /* ----- Auto-ICE Recovery (`pc.restartIce()` + Renegotiation Offer) ----- */

  private triggerIceRestart(session: PeerSession): void {
    if (session.disposed || !this.supported || !this.client.isLive()) return;
    if (session.pc.signalingState === 'closed') return;

    const now = Date.now();
    if (now - session.lastIceRestartMs < 1500) return;
    session.lastIceRestartMs = now;
    session.iceRestartCount += 1;

    if (session.iceRestartCount > 5) {
      this.disposeSession(session);
      this.peers.delete(session.remoteNonce);
      this.emitStats();
      return;
    }

    try {
      if (typeof session.pc.restartIce === 'function') {
        session.pc.restartIce();
      }
    } catch {
      /* ignore if engine handles iceRestart via createOffer({ iceRestart: true }) */
    }

    if (session.makingOffer || session.pc.signalingState !== 'stable') {
      session.pendingIceRestart = true;
      return;
    }

    const isInitiator = this.client.nonce < session.remoteNonce;
    void this.initiateOffer(session, isInitiator, true)
      .catch(() => undefined)
      .finally(() => this.emitStats());
  }

  allKnownPeersConnected(): boolean {
    if (!this.supported || this.knownPeerNonces.size === 0) return false;
    for (const nonce of this.knownPeerNonces) {
      const p = this.peers.get(nonce);
      if (!p || p.ksChannel?.readyState !== 'open' || p.swarmChannel?.readyState !== 'open') {
        return false;
      }
    }
    return true;
  }

  onRelayConnected(groupId: string): void {
    if (this.client.status?.baseUrl) {
      this.setRelayBaseUrl(this.client.status.baseUrl);
    }
    if (!this.supported || !this.client.isLive()) return;
    if (groupId) this.signalGroupId = groupId;
    void this.refreshIceServers();
    void this.sendSignal(this.signalGroupId, {
      v: 1,
      type: 'peer-announce',
      signalKind: 'peer-announce',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      ts: Date.now(),
    });
  }

  onRelayDisconnected(): void {
    this.resetPeers();
  }

  onPresenceHint(_handle: string, _wireLeaf: number, groupId: string): void {
    if (!this.supported || !this.client.isLive()) return;
    const now = Date.now();
    const last = this.announceCooldown.get(groupId) ?? 0;
    if (now - last < 1500) return;
    this.announceCooldown.set(groupId, now);
    void this.sendSignal(groupId, {
      v: 1,
      type: 'peer-announce',
      signalKind: 'peer-announce',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      ts: now,
    });
  }

  resetPeers(): void {
    for (const p of this.peers.values()) {
      this.disposeSession(p);
    }
    this.peers.clear();
    this.pendingSessions.clear();
    this.signalQueues.clear();
    this.knownPeerNonces.clear();
    this.emitStats();
  }

  dispose(): void {
    liveMeshes.delete(this);
    if (this.supported && this.client.isLive() && this.peers.size > 0) {
      void this.sendSignal(this.signalGroupId, {
        v: 1,
        type: 'peer-bye',
        signalKind: 'peer-bye',
        fromNonce: this.client.nonce,
        fromHandle: this.client.handle,
        fromWireLeaf: this.client.wireLeaf,
        ts: Date.now(),
      });
    }
    this.resetPeers();
    this.client.attachDirectTransport(null);
  }

  /* ----- Direct P2P Outbound DataChannel Senders ----- */

  sendKeystrokeDirect(groupId: string, wire: Uint8Array): number {
    if (!this.supported || this.peers.size === 0) return 0;
    let frame: Uint8Array | null = null;
    let sent = 0;
    for (const p of this.peers.values()) {
      const dc = p.ksChannel;
      if (!dc || dc.readyState !== 'open') continue;
      if (dc.bufferedAmount > 65_536) continue;
      if (!frame) frame = packKeystrokeDcFrame(groupId, wire);
      try {
        dc.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
        sent++;
        this.counters.txKsP2p++;
      } catch {
        /* channel closing */
      }
    }
    if (sent > 0) this.emitStats();
    return sent;
  }

  sendSframeDirect(groupId: string, epoch: number, packets: Uint8Array[]): number {
    if (!this.supported || this.peers.size === 0 || packets.length === 0) return 0;
    let frame: Uint8Array | null = null;
    let sent = 0;
    for (const p of this.peers.values()) {
      const dc = p.swarmChannel;
      if (!dc || dc.readyState !== 'open') continue;
      if (dc.bufferedAmount > MAX_SWARM_BUFFER_BYTES) continue;
      if (!frame) frame = packSframeDcFrame(groupId, epoch, packets);
      try {
        dc.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
        sent++;
        this.counters.txSwarmP2p++;
      } catch {
        /* channel closing */
      }
    }
    if (sent > 0) this.emitStats();
    return sent;
  }

  sendP2pChunkDirect(
    groupId: string,
    p: { transferId: string; index: number; total: number; baoHex: string; sealed: Uint8Array },
  ): number {
    if (!this.supported || this.peers.size === 0) return 0;
    let frame: Uint8Array | null = null;
    let sent = 0;
    for (const peer of this.peers.values()) {
      const dc = peer.swarmChannel;
      if (!dc || dc.readyState !== 'open') continue;
      if (dc.bufferedAmount > MAX_SWARM_BUFFER_BYTES) continue;
      if (!frame) frame = packSwarmChunkDcFrame(groupId, p);
      try {
        dc.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
        sent++;
        this.counters.txSwarmP2p++;
      } catch {
        /* fallback to relay if channel congested/closed */
      }
    }
    if (sent > 0) this.emitStats();
    return sent;
  }

  /* ----- Encrypted Signaling Over Blind Relay (`kind: 'webrtc_signal'`) ----- */

  onSignalEnvelope(groupId: string, epoch: number, senderNonce: string, sealedPayload: Uint8Array): void {
    if (!this.supported || senderNonce === this.client.nonce) return;
    const prev = this.signalQueues.get(senderNonce) ?? Promise.resolve();
    const next = prev
      .then(() => this.handleEncryptedSignal(groupId, epoch, senderNonce, sealedPayload))
      .catch(() => undefined);
    this.signalQueues.set(senderNonce, next);
  }

  private async sendSignal(groupId: string, payload: WebRtcSignalPayload): Promise<boolean> {
    if (!this.client.isLive()) return false;
    try {
      const epoch = this.client.getEpoch(groupId);
      const keys = await this.client.keysFor(groupId, epoch);
      const normalized: WebRtcSignalPayload = {
        ...payload,
        type: payload.type ?? payload.signalKind ?? 'peer-announce',
        signalKind: payload.signalKind ?? payload.type,
      };
      const sealed = await sealWebRtcSignal(keys.appKey, epoch, normalized);
      const ok = await this.client.publishWebRtcSignal(groupId, epoch, sealed);
      if (ok) {
        this.counters.signalsSent++;
        this.emitStats();
      }
      return ok;
    } catch {
      return false;
    }
  }

  private async handleEncryptedSignal(
    groupId: string,
    epoch: number,
    senderNonce: string,
    sealedPayload: Uint8Array,
  ): Promise<void> {
    let msg: WebRtcSignalPayload;
    try {
      const keys = await this.client.keysFor(groupId, epoch);
      msg = await openWebRtcSignal(keys.appKey, epoch, sealedPayload);
    } catch {
      return; // Unauthenticated or foreign workspace envelope — silently drop
    }

    if (msg.fromNonce === this.client.nonce || msg.fromNonce !== senderNonce) return;
    if (msg.toNonce && msg.toNonce !== this.client.nonce) return;

    const kind = msg.signalKind ?? msg.type;
    this.counters.signalsReceived++;
    const cleanHandle = sanitizeHandle(msg.fromHandle) || `peer-${msg.fromNonce.slice(0, 6)}`;
    this.client.notePeerHandle(msg.fromWireLeaf, cleanHandle);

    if (kind === 'peer-bye') {
      this.knownPeerNonces.delete(msg.fromNonce);
      const existing = this.peers.get(msg.fromNonce);
      if (existing) {
        this.disposeSession(existing);
        this.peers.delete(msg.fromNonce);
      }
      this.emitStats();
      return;
    }

    this.knownPeerNonces.add(msg.fromNonce);
    const session = await this.ensurePeerSession(msg.fromNonce, cleanHandle, msg.fromWireLeaf, groupId);
    if (session.disposed) return;
    const isInitiator = this.client.nonce < msg.fromNonce;
    const isPolite = !isInitiator;

    try {
      if (kind === 'track_meta' || kind === 'track-meta') {
        this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        return;
      }

      if (kind === 'track_meta_request') {
        await this.sendTrackMeta(session);
        return;
      }

      if (kind === 'peer-announce') {
        if (!session.repliedAnnounce && !msg.toNonce) {
          session.repliedAnnounce = true;
          await this.sendSignal(groupId, {
            v: 1,
            type: 'peer-announce',
            signalKind: 'peer-announce',
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: msg.fromNonce,
            ts: Date.now(),
          });
        }
        if (
          isInitiator &&
          session.pc.signalingState === 'stable' &&
          session.ksChannel?.readyState !== 'open' &&
          !session.makingOffer
        ) {
          await this.initiateOffer(session);
        }
        return;
      }

      if (kind === 'sdp-offer' && typeof msg.sdp === 'string') {
        const offerCollision = session.makingOffer || session.pc.signalingState !== 'stable';
        session.ignoreOffer = !isPolite && offerCollision;
        if (session.ignoreOffer) return;

        if (offerCollision) {
          await session.pc.setLocalDescription({ type: 'rollback' });
        }
        // Apply track role map BEFORE setRemoteDescription so `ontrack` binds the authoritative tile immediately.
        if (msg.tracks || msg.metaTracks) {
          this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        }
        await session.pc.setRemoteDescription({ type: 'offer', sdp: mungeOpusSdp(msg.sdp, this.opusBitrateBps) });
        session.remoteDescSet = true;
        await this.flushPendingCandidates(session);

        const answer = await session.pc.createAnswer();
        await this.setLocalDescriptionTuned(session, answer);
        this.retuneSenders(session);
        if (session.pc.localDescription?.sdp) {
          await this.sendSignal(groupId, {
            v: 1,
            type: 'sdp-answer',
            signalKind: 'sdp-answer',
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: msg.fromNonce,
            sdp: session.pc.localDescription.sdp,
            tracks: this.trackMetaFor(session),
            metaTracks: this.metaTracksFor(session),
            ts: Date.now(),
          });
        }
        return;
      }

      if (kind === 'sdp-answer' && typeof msg.sdp === 'string') {
        if (session.pc.signalingState !== 'have-local-offer') return;
        if (msg.tracks || msg.metaTracks) {
          this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        }
        await session.pc.setRemoteDescription({ type: 'answer', sdp: mungeOpusSdp(msg.sdp, this.opusBitrateBps) });
        session.remoteDescSet = true;
        this.retuneSenders(session);
        await this.flushPendingCandidates(session);
        if (session.pendingIceRestart) {
          session.pendingIceRestart = false;
          this.triggerIceRestart(session);
        }
        return;
      }

      if (kind === 'ice-candidate' && typeof msg.candidate === 'string') {
        const candInit: RTCIceCandidateInit = {
          candidate: msg.candidate,
          sdpMid: msg.sdpMid ?? null,
          sdpMLineIndex: msg.sdpMLineIndex ?? null,
        };
        if (!session.remoteDescSet) {
          if (session.pendingIce.length < 128) session.pendingIce.push(candInit);
        } else if (!session.ignoreOffer) {
          await session.pc.addIceCandidate(candInit);
        }
      }
    } catch {
      /* Peer signaling error: Blind Relay SSE remains active with 0 drops */
    } finally {
      this.emitStats();
    }
  }

  private async ensurePeerSession(
    remoteNonce: string,
    remoteHandle: string,
    remoteWireLeaf: number,
    groupId: string,
  ): Promise<PeerSession> {
    const existing = this.peers.get(remoteNonce);
    if (existing && !existing.disposed && existing.pc.connectionState !== 'closed') {
      existing.remoteHandle = remoteHandle;
      existing.remoteWireLeaf = remoteWireLeaf;
      existing.groupId = groupId;
      return existing;
    }
    if (existing) {
      this.disposeSession(existing);
      this.peers.delete(remoteNonce);
    }

    const inFlight = this.pendingSessions.get(remoteNonce);
    if (inFlight) return inFlight;

    const createPromise = (async (): Promise<PeerSession> => {
      const iceServers = await this.resolveIceServersForPeer();
      const pc = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: 4,
      });
      const session: PeerSession = {
        remoteNonce,
        remoteHandle,
        remoteWireLeaf,
        groupId,
        pc,
        ksChannel: null,
        swarmChannel: null,
        ctrlChannel: null,
        makingOffer: false,
        ignoreOffer: false,
        remoteDescSet: false,
        pendingIce: [],
        repliedAnnounce: false,
        disconnectTimer: null,
        pendingIceRestart: false,
        lastIceRestartMs: 0,
        iceRestartCount: 0,
        disposed: false,
        localSenders: new Map(),
        remoteKinds: new Map(),
        remoteTrackKinds: new Map(),
        authoritativeRemoteStreams: new Set(),
        remoteStreams: new Map(),
        remoteTiles: new Map(),
      };

      pc.ontrack = (ev) => {
        this.handleRemoteTrack(session, ev);
      };

      pc.onnegotiationneeded = () => {
        void this.negotiate(session);
      };

      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !ev.candidate.candidate || session.disposed) return;
        void this.sendSignal(session.groupId, {
          v: 1,
          type: 'ice-candidate',
          signalKind: 'ice-candidate',
          fromNonce: this.client.nonce,
          fromHandle: this.client.handle,
          fromWireLeaf: this.client.wireLeaf,
          toNonce: session.remoteNonce,
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid,
          sdpMLineIndex: ev.candidate.sdpMLineIndex,
          ts: Date.now(),
        });
      };

      pc.ondatachannel = (ev) => {
        this.bindDataChannel(session, ev.channel);
      };

      const onConnectionHealthChange = (): void => {
        if (session.disposed) return;
        const st = pc.connectionState;
        const iceSt = pc.iceConnectionState;

        if (st === 'connected' || iceSt === 'connected' || iceSt === 'completed') {
          if (session.disconnectTimer !== null) {
            globalThis.clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
          }
          session.iceRestartCount = 0;
          this.retuneSenders(session);
          void this.sendTrackMeta(session);
          // Request authoritative track metadata if any remote stream was provisionally auto-classified
          const hasUntagged = [...session.remoteStreams.keys()].some(
            (sid) => !session.authoritativeRemoteStreams.has(sid),
          );
          if (hasUntagged) {
            void this.sendTrackMetaRequest(session);
          }
          this.emitStats();
          return;
        }

        if (st === 'failed' || iceSt === 'failed') {
          if (session.disconnectTimer !== null) {
            globalThis.clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
          }
          this.triggerIceRestart(session);
          this.emitStats();
          return;
        }

        if (st === 'disconnected' || iceSt === 'disconnected') {
          if (session.disconnectTimer === null) {
            session.disconnectTimer = globalThis.setTimeout(() => {
              session.disconnectTimer = null;
              if (session.disposed) return;
              if (
                pc.connectionState === 'disconnected' ||
                pc.iceConnectionState === 'disconnected' ||
                pc.connectionState === 'failed' ||
                pc.iceConnectionState === 'failed'
              ) {
                this.triggerIceRestart(session);
                this.emitStats();
              }
            }, DISCONNECTED_ICE_RESTART_MS);
            (session.disconnectTimer as unknown as { unref?: () => void })?.unref?.();
          }
          return;
        }

        if (st === 'closed') {
          this.disposeSession(session);
          this.peers.delete(remoteNonce);
          this.emitStats();
        }
      };

      pc.onconnectionstatechange = onConnectionHealthChange;
      pc.oniceconnectionstatechange = onConnectionHealthChange;

      this.peers.set(remoteNonce, session);
      for (const [kind, stream] of this.localStreams) {
        this.applyLocalStream(session, kind, stream);
      }
      return session;
    })().finally(() => {
      this.pendingSessions.delete(remoteNonce);
    });

    this.pendingSessions.set(remoteNonce, createPromise);
    return createPromise;
  }

  private async initiateOffer(
    session: PeerSession,
    createDataChannels = true,
    iceRestart = false,
  ): Promise<void> {
    if (session.disposed) return;
    session.makingOffer = true;
    try {
      if (createDataChannels && !session.ksChannel) {
        const ksDc = session.pc.createDataChannel(WEBRTC_KS_CHANNEL_LABEL, {
          ordered: KEYSTROKE_DATACHANNEL_INIT.ordered,
          maxRetransmits: KEYSTROKE_DATACHANNEL_INIT.maxRetransmits,
        });
        this.bindDataChannel(session, ksDc);
      }
      if (createDataChannels && !session.swarmChannel) {
        const swDc = session.pc.createDataChannel(WEBRTC_SWARM_CHANNEL_LABEL, {
          ordered: true,
        });
        this.bindDataChannel(session, swDc);
      }
      if (createDataChannels && !session.ctrlChannel) {
        const ctrlDc = session.pc.createDataChannel(WEBRTC_CTRL_CHANNEL_LABEL, {
          ordered: true,
        });
        this.bindDataChannel(session, ctrlDc);
      }

      const offer = await session.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (session.pc.signalingState !== 'stable') return;
      await this.setLocalDescriptionTuned(session, offer);
      this.retuneSenders(session);
      if (session.pc.localDescription?.sdp) {
        await this.sendSignal(session.groupId, {
          v: 1,
          type: 'sdp-offer',
          signalKind: 'sdp-offer',
          fromNonce: this.client.nonce,
          fromHandle: this.client.handle,
          fromWireLeaf: this.client.wireLeaf,
          toNonce: session.remoteNonce,
          sdp: session.pc.localDescription.sdp,
          tracks: this.trackMetaFor(session),
          metaTracks: this.metaTracksFor(session),
          iceRestart: iceRestart || undefined,
          ts: Date.now(),
        });
      }
    } finally {
      session.makingOffer = false;
    }
  }

  private async flushPendingCandidates(session: PeerSession): Promise<void> {
    const queued = session.pendingIce.splice(0);
    for (const c of queued) {
      try {
        await session.pc.addIceCandidate(c);
      } catch {
        /* ignore stale candidate */
      }
    }
  }

  private bindDataChannel(session: PeerSession, dc: RTCDataChannel): void {
    dc.binaryType = 'arraybuffer';
    if (dc.label === WEBRTC_KS_CHANNEL_LABEL) {
      session.ksChannel = dc;
      dc.onmessage = (ev) => {
        const bytes = toUint8Array(ev.data);
        if (!bytes) return;
        const unpacked = unpackKeystrokeDcFrame(bytes);
        if (!unpacked) return;
        this.counters.rxKsP2p++;
        this.client.ingestDirectKeystroke(unpacked.groupId, unpacked.wire);
        this.emitStats();
      };
    } else if (dc.label === WEBRTC_SWARM_CHANNEL_LABEL) {
      dc.bufferedAmountLowThreshold = 256 * 1024;
      session.swarmChannel = dc;
      dc.onmessage = (ev) => {
        const bytes = toUint8Array(ev.data);
        if (!bytes) return;
        const unpacked = unpackSwarmDcFrame(bytes);
        if (!unpacked) return;
        this.counters.rxSwarmP2p++;
        if (unpacked.kind === 'sframe') {
          this.client.ingestDirectSframe(unpacked.groupId, unpacked.epoch, unpacked.packets);
        } else {
          this.client.ingestDirectP2pChunk({
            groupId: unpacked.groupId,
            transferId: unpacked.transferId,
            index: unpacked.index,
            total: unpacked.total,
            baoHex: unpacked.baoHex,
            sealed: unpacked.sealed,
          });
        }
        this.emitStats();
      };
    } else if (dc.label === WEBRTC_CTRL_CHANNEL_LABEL) {
      session.ctrlChannel = dc;
      dc.onmessage = (ev) => {
        let rawText: string | null = null;
        if (typeof ev.data === 'string') {
          rawText = ev.data;
        } else {
          const bytes = toUint8Array(ev.data);
          if (bytes) rawText = fromUtf8(bytes);
        }
        if (!rawText) return;
        try {
          const parsed = JSON.parse(rawText) as {
            signalKind?: string;
            type?: string;
            tracks?: unknown;
            metaTracks?: unknown;
          };
          const kind = parsed?.signalKind ?? parsed?.type;
          if (kind === 'track_meta' || kind === 'track-meta') {
            this.applyRemoteTrackMeta(session, parsed.tracks, parsed.metaTracks);
          } else if (kind === 'track_meta_request') {
            void this.sendTrackMeta(session);
          }
        } catch {
          /* ignore malformed control frame */
        }
      };
    }

    dc.onopen = () => {
      if (dc.label === WEBRTC_CTRL_CHANNEL_LABEL) {
        this.sendCtrlDcJson(session, {
          v: 1,
          signalKind: 'track_meta',
          type: 'track_meta',
          tracks: this.trackMetaFor(session),
          metaTracks: this.metaTracksFor(session),
          ts: Date.now(),
        });
      }
      this.emitStats();
    };
    dc.onclose = () => this.emitStats();
    dc.onerror = () => this.emitStats();
  }

  private disposeSession(session: PeerSession): void {
    if (session.disposed) return;
    session.disposed = true;
    if (session.disconnectTimer !== null) {
      globalThis.clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    for (const kind of [...session.remoteTiles.keys()]) this.endRemoteTile(session, kind);
    session.remoteStreams.clear();
    session.remoteKinds.clear();
    session.remoteTrackKinds.clear();
    session.authoritativeRemoteStreams.clear();
    session.localSenders.clear();
    try {
      session.ksChannel?.close();
    } catch {
      /* ignore */
    }
    try {
      session.swarmChannel?.close();
    } catch {
      /* ignore */
    }
    try {
      session.ctrlChannel?.close();
    } catch {
      /* ignore */
    }
    try {
      session.pc.onicecandidate = null;
      session.pc.ondatachannel = null;
      session.pc.onconnectionstatechange = null;
      session.pc.oniceconnectionstatechange = null;
      session.pc.ontrack = null;
      session.pc.onnegotiationneeded = null;
      session.pc.close();
    } catch {
      /* ignore */
    }
    session.ksChannel = null;
    session.swarmChannel = null;
    session.ctrlChannel = null;
  }

  private emitStats(): void {
    const st = this.getStats();
    this.client.updateWebRtcPeerCount(st.connectedPeers);
    this.onStatsChange?.(st);
  }
}
