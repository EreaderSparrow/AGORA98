/* ==========================================================================
   NT98 — Cross-Internet Encrypted WebRTC P2P Mesh Over Blind Relay (v0.5.1)
   --------------------------------------------------------------------------
   - Resolves Cloudflare TURN + STUN servers dynamically via
     `fetchRelayIceServers(relayBaseUrl)` (`GET /v1/blind/ice-servers`, 4s
     timeout, 30-min TURN cache / 15s STUN-only retry TTL, `iceCandidatePoolSize: 4`)
     merging `customIceServers` with instant offline fallback to:
       stun:stun.cloudflare.com:3478
       stun:stun.l.google.com:19302
   - Encrypts ALL SDP offers/answers, trickle ICE candidates, `track_meta`,
     `room_state`, and `track_meta_request` inside `EpochKeys.appKey` (AES-256-GCM,
     AAD `nt98-webrtc_signal-v1 || be64(epoch)`) published via `kind: 'webrtc_signal'`
     over `LiveRelayClient` — zero cleartext keys, zero candidate IPs leaked!
   - Glare-Proof Perfect Negotiation & Guaranteed Renegotiation:
       * Polite peer rolls back ONLY when `signalingState === 'have-local-offer'`
       * Monotonic `offerGeneration` aborts stale in-flight `createOffer()`
       * Resets `ignoreOffer = false` on `sdp-answer` & `initiateOffer` so
         post-glare trickle ICE is never blackholed
       * `pendingNegotiation` queue + 5s `have-local-offer` watchdog guarantees
         mid-call camera/screen toggles always settle
       * `mid` transceiver binding + preserved `entry.streamId` on `replaceTrack`
   - Strict Room-Scoped RTP Media (`setActiveCallRoomId`):
       * DataChannels (`nt98-ks-unreliable`, `nt98-p2p-swarm`, `nt98-ctrl`)
         stay active workspace-wide, while RTP audio/camera/screen senders
         attach ONLY to peers in the matching `activeCallRoomId`!
   - Optional WebRTC Encoded Transform SFrame AES-128-GCM E2EE + `collectMediaStats()`.
   ========================================================================== */

import {
  type IceServersResponse,
  KEYSTROKE_DATACHANNEL_INIT,
  type RemoteMediaTrackEntry,
  type VideoCodecHw,
  type WebRtcCallTelemetrySnapshot,
  type WebRtcMeshStats,
  type WebRtcPeerMediaMetrics,
} from '../types/nt98';
import { logCallTelemetry } from './callTelemetryLogger';
import {
  type LiveRelayClient,
  type PeerDirectTransport,
  aesGcmOpenBytes,
  aesGcmSealBytes,
  appAad,
  b64decode,
  b64encode,
  be64,
  bs,
  concatBytes,
  fromUtf8,
  sanitizeHandle,
  utf8,
} from './liveRelayClient';
import {
  SFRAME_EPOCH_GRACE_MS,
  SFRAME_RING_SIZE,
  SFRAME_SENDER_EPOCH_GRACE_MS,
  SFrameReplayWindow,
  composeMlsKid,
  computeRfc9605Nonce,
  decodeRfc9605Header,
  decomposeMlsKid,
  deriveRfc9605SframeKeyAndSalt,
  encodeRfc9605Header,
} from './liveMediaWebAudio';
import {
  type TaggedNativeMediaStream,
  getLatestCaptureActivityForStream,
  subscribeNativeCaptureActivity,
} from './nativeCaptureClient';

export const WEBRTC_KS_CHANNEL_LABEL = 'nt98-ks-unreliable';
export const WEBRTC_SWARM_CHANNEL_LABEL = 'nt98-p2p-swarm';
export const WEBRTC_CTRL_CHANNEL_LABEL = 'nt98-ctrl';

export const DEFAULT_WEBRTC_STUN_SERVERS: ReadonlyArray<{ urls: string }> = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
] as const;

export const ICE_SERVERS_CACHE_MAX_MS = 30 * 60 * 1000;
export const ICE_SERVERS_NO_TURN_CACHE_MAX_MS = 15_000;
export const ICE_FETCH_TIMEOUT_MS = 4000;
export const DISCONNECTED_ICE_RESTART_MS = 3600; // > 3500 ms persistent disconnected threshold
export const HAVE_LOCAL_OFFER_TIMEOUT_MS = 5000;
export const ZERO_FRAME_WATCHDOG_INTERVAL_MS = 2000;
export const ZERO_FRAME_WATCHDOG_STRIKE_LIMIT = 3;

export const DEFAULT_CAMERA_MAX_BITRATE_BPS = 3_000_000;
export const DEFAULT_SCREEN_MAX_BITRATE_BPS = 35_000_000;

export const PERCEPTUAL_STATIC_HOLD_MS = 650;
export const PERCEPTUAL_STATIC_FPS = 10;
export const PERCEPTUAL_STATIC_BITRATE_RATIO = 0.35;
export const PERCEPTUAL_MOTION_DIRTY_THRESHOLD_BP = 4;
export const PERCEPTUAL_OPTIMIZER_STATS_EVENT = 'nt98:perceptual-optimizer-stats';

export type PerceptualOptimizerMode = 'idle' | 'full-motion' | 'static-saver' | 'occluded-eco';

export interface PerceptualVideoOptimizerStats {
  enabled: boolean;
  mode: PerceptualOptimizerMode;
  dirtyRatioBp: number;
  motionlessDurationMs: number;
  configuredMaxBitrateBps: number;
  effectiveMaxBitrateBps: number;
  configuredMaxFps: number;
  effectiveMaxFps: number;
  scaleResolutionDownBy: number;
  degradationPreference: RTCDegradationPreference;
  scalabilityMode: string | null;
  estimatedSavingsPct: number;
  staticTransitions: number;
  motionRestorations: number;
  averageQp: number | null;
  ecoLowRamActive: boolean;
  documentHidden: boolean;
}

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
  | 'track_meta_request'
  | 'room_state'
  | 'stream_quality_contract'
  | 'stream_delivery_report'
  | 'stream_delivery_nack';

export type WebRtcSignalKind = WebRtcSignalType;

export type MediaTrackKind = 'voice' | 'camera' | 'screen';
export const MEDIA_TRACK_KINDS: ReadonlyArray<MediaTrackKind> = ['voice', 'camera', 'screen'] as const;

export interface StreamQualityContract {
  v: 1;
  signalKind: 'stream_quality_contract';
  type: 'stream_quality_contract';
  targetWidth: number;
  targetHeight: number;
  targetFps: number;
  codec: string;
  shareAudio: boolean;
  active?: boolean;
  ts: number;
}

export interface StreamDeliveryReport {
  v: 1;
  signalKind: 'stream_delivery_report';
  type: 'stream_delivery_report';
  deliveredWidth: number;
  deliveredHeight: number;
  decodedFps: number;
  videoCodec: string;
  rxVideoBitrateKbps: number;
  framesDropped: number;
  contractMatched: boolean;
  targetWidth?: number;
  targetHeight?: number;
  targetFps?: number;
  ts: number;
}

export interface StreamDeliveryNack {
  v: 1;
  signalKind: 'stream_delivery_nack';
  type: 'stream_delivery_nack';
  reason: string;
  consecutiveZeroChecks: number;
  ts: number;
}

export interface WebRtcVideoQualityConfig {
  cameraMaxBitrateBps?: number;
  cameraFps?: number;
  screenTargetBitrateBps?: number;
  screenMinBitrateBps?: number;
  screenMaxBitrateBps?: number;
  hardUploadCapBps?: number; // 0 or undefined = uncapped
  screenFps?: number;
  preferredCodec?: VideoCodecHw;
  hdrMode?: 'sdr' | 'hdr10' | 'hlg' | 'auto';
  rateControlMode?: 'capped-vbr' | 'cbr' | 'low-latency-vbr';
  degradationPolicy?: 'auto' | 'maintain-framerate' | 'maintain-resolution' | 'balanced';
  svcMode?: 'auto' | 'L1T3' | 'L1T2' | 'off';
  contentHint?: 'auto' | 'motion' | 'detail' | 'text';
  receiverPlayoutDelayMs?: number; // 0..250 ms
  soundshareOpusBitrateBps?: number; // 64_000..510_000 bps
  staticSaverEnabled?: boolean;
  staticSaverFps?: number;
  staticSaverBitrateRatio?: number;
}

/** Compact track role descriptor carried in `metaTracks` over encrypted `webrtc_signal` & `nt98-ctrl`. */
export interface MetaTrackDescriptor {
  streamId: string;
  trackId: string;
  kind: MediaTrackKind;
  mid?: string;
  ended?: boolean;
}

/** Encrypted track-role binding (never visible to the relay: sealed inside `webrtc_signal`). */
export interface TrackMetaEntry {
  type: 'track_meta';
  streamId: string;
  trackId: string;
  kind: MediaTrackKind;
  handle: string;
  mid?: string;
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
  /** Canonical Phase 10 track metadata array (`streamId`, `trackId`, `kind`, optional `mid`). */
  metaTracks?: MetaTrackDescriptor[];
  /** Active call room scope of sender (`null` when idle outside calls). */
  callRoomId?: string | null;
  /** True when sender enforces strict `callRoomId` media scoping. */
  roomScoped?: boolean;
  /** True when sender supports WebRTC Encoded Transform AES-128-GCM SFrame media encryption. */
  sframeTransformSupported?: boolean;
  iceRestart?: boolean;
  /** Wire-verified stream quality contract / delivery report / NACK fields (relay fallback). */
  targetWidth?: number;
  targetHeight?: number;
  targetFps?: number;
  codec?: string;
  shareAudio?: boolean;
  active?: boolean;
  deliveredWidth?: number;
  deliveredHeight?: number;
  decodedFps?: number;
  videoCodec?: string;
  rxVideoBitrateKbps?: number;
  framesDropped?: number;
  contractMatched?: boolean;
  reason?: string;
  consecutiveZeroChecks?: number;
  ts: number;
}

export type WebRtcSignalMessage = WebRtcSignalPayload;

export function isMediaTrackKind(k: unknown): k is MediaTrackKind {
  return k === 'voice' || k === 'camera' || k === 'screen';
}

/* --------------------------------------------------------------------------
   Cloudflare TURN + STUN ICE Server Discovery & Smart Cache (30m TURN / 15s STUN)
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

function mergeIceServerLists(
  primary: ReadonlyArray<RTCIceServer>,
  extra: ReadonlyArray<RTCIceServer> | null,
): RTCIceServer[] {
  if (!extra || extra.length === 0) return cloneIceServers(primary);
  const out = cloneIceServers(primary);
  const seenSignatures = new Set<string>();
  const sigOf = (srv: RTCIceServer): string => {
    const urls = Array.isArray(srv.urls) ? [...srv.urls].sort().join(',') : String(srv.urls ?? '');
    return `${urls}|${srv.username ?? ''}`;
  };
  for (const s of out) seenSignatures.add(sigOf(s));
  for (const s of extra) {
    const sig = sigOf(s);
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      out.push({
        ...s,
        urls: Array.isArray(s.urls) ? [...s.urls] : s.urls,
      });
    }
  }
  return out;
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
 * caches per `relayBaseUrl` for `min(30m, ttl * 500)` ms when TURN is enabled
 * (or `<= 15_000 ms` when `!turnDetected` so TURN recovery is fast),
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
      const cacheTtlMs = turnDetected
        ? Math.min(ICE_SERVERS_CACHE_MAX_MS, Math.max(60_000, Math.round(ttlSec * 500)))
        : Math.min(ICE_SERVERS_NO_TURN_CACHE_MAX_MS, Math.max(5_000, Math.round(ttlSec * 500)));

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
  existingVoiceStreamId?: string | null;
  hasVideoSibling?: boolean;
  streamId: string;
}): MediaTrackKind {
  const label = String(params.trackLabel ?? '').trim();
  if (params.mediaKind === 'audio') {
    if (params.hasVideoSibling) return 'screen';
    if (label && SCREEN_LABEL_HINT_RE.test(label)) return 'screen';
    if (params.existingVoiceStreamId && params.existingVoiceStreamId !== params.streamId) {
      return 'screen';
    }
    return 'voice';
  }
  if (label && SCREEN_LABEL_HINT_RE.test(label)) {
    return 'screen';
  }
  if (params.existingCameraStreamId && params.existingCameraStreamId !== params.streamId) {
    return 'screen';
  }
  return 'camera';
}

/* --------------------------------------------------------------------------
   HD Opus & Video Start-Bitrate SDP Tuning (Pure — Unit-Testable in Node 25)
   -------------------------------------------------------------------------- */

export const OPUS_HD_BITRATE_BPS = 256000;
export const OPUS_SOUNDSHARE_MIN_BPS = 320000;
export const OPUS_SOUNDSHARE_MAX_BPS = 510000;

export interface MungeOpusSdpOptions {
  /** Music / soundshare mode: CELT fullband stereo (ptime=20, cbr=0, usedtx=0, useinbandfec=0, no minptime=10). */
  musicMode?: boolean;
  /** Minimal safe stereo fallback fmtp if WebView rejects extended Opus parameters. */
  minimalSafe?: boolean;
  /** Never lower an existing `maxaveragebitrate` already present in SDP (e.g. receiver viewing high-bitrate sender). */
  preserveHigherBitrate?: boolean;
}

/**
 * Rewrites every Opus `a=fmtp:` line (inserting one if absent).
 * - Default mode (backward compatible): `stereo=1;sprop-stereo=1;maxaveragebitrate=<bps>;maxplaybackrate=48000;sprop-maxcapturerate=48000;usedtx=0;useinbandfec=1;minptime=10`
 * - `musicMode: true`: CELT fullband stereo (`stereo=1;sprop-stereo=1;maxaveragebitrate=<bps>;maxplaybackrate=48000;sprop-maxcapturerate=48000;ptime=20;cbr=0;usedtx=0;useinbandfec=0`, removing `minptime`).
 * - `minimalSafe: true`: minimal stereo fallback (`stereo=1;sprop-stereo=1;maxaveragebitrate=<bps>;usedtx=0`).
 */
export function mungeOpusSdp(
  sdp: string,
  bitrateBps: number = OPUS_HD_BITRATE_BPS,
  opts?: MungeOpusSdpOptions,
): string {
  if (typeof sdp !== 'string' || sdp.length === 0) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const opusPts = new Set<string>();
  for (const l of lines) {
    const m = /^a=rtpmap:(\d+) opus\/48000/i.exec(l);
    if (m) opusPts.add(m[1]);
  }
  if (opusPts.size === 0) return sdp;
  const baseBps = Math.max(6000, Math.min(510000, Math.round(Number(bitrateBps) || OPUS_HD_BITRATE_BPS)));
  const musicMode = Boolean(opts?.musicMode);
  const minimalSafe = Boolean(opts?.minimalSafe);
  const preserveHigher = Boolean(opts?.preserveHigherBitrate);

  const tune = (existing: string): string => {
    const params = new Map<string, string>();
    for (const part of existing.split(';')) {
      const t = part.trim();
      if (!t) continue;
      const eq = t.indexOf('=');
      if (eq < 0) params.set(t, '');
      else params.set(t.slice(0, eq).trim(), t.slice(eq + 1).trim());
    }
    let effectiveBps = baseBps;
    if (preserveHigher) {
      const existingRaw = Number(params.get('maxaveragebitrate') ?? 0);
      if (Number.isFinite(existingRaw) && existingRaw > effectiveBps) {
        effectiveBps = Math.min(510000, Math.round(existingRaw));
      }
    }
    if (minimalSafe) {
      params.set('stereo', '1');
      params.set('sprop-stereo', '1');
      params.set('maxaveragebitrate', String(effectiveBps));
      params.set('usedtx', '0');
    } else if (musicMode) {
      params.delete('minptime');
      params.set('stereo', '1');
      params.set('sprop-stereo', '1');
      params.set('maxaveragebitrate', String(effectiveBps));
      params.set('maxplaybackrate', '48000');
      params.set('sprop-maxcapturerate', '48000');
      params.set('ptime', '20');
      params.set('cbr', '0');
      params.set('usedtx', '0');
      params.set('useinbandfec', '0');
    } else {
      const forced: Array<[string, string]> = [
        ['stereo', '1'],
        ['sprop-stereo', '1'],
        ['maxaveragebitrate', String(effectiveBps)],
        ['maxplaybackrate', '48000'],
        ['sprop-maxcapturerate', '48000'],
        ['usedtx', '0'],
        ['useinbandfec', '1'],
        ['minptime', '10'],
      ];
      for (const [k, v] of forced) params.set(k, v);
    }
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

/**
 * Ensures every H.264 `a=fmtp:` line advertises `level-asymmetry-allowed=1`, and when
 * `upgradeLevelTo52 === true` (used on wire SDP and remote SDP), upgrades legacy WebKit/WebView
 * `profile-level-id` Level 3.1 (`1f`) / 4.0 (`28`) to Level 5.2 (`34` = 2,073,600 MB/s) so
 * 120Hz (1280x720@120, 1680x720@120), 60Hz (1920x1080@60, 2560x1080@60), and 1440p ultrawide
 * (2560x1440@30, 3440x1440@30) are never FPS-clamped by RFC 6184 receiver level limits!
 */
export function mungeH264LevelAsymmetrySdp(sdp: string, upgradeLevelTo52 = false): string {
  if (typeof sdp !== 'string' || sdp.length === 0) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const h264Pts = new Set<string>();
  for (const l of lines) {
    const m = /^a=rtpmap:(\d+)\s+H264\/90000/i.exec(l);
    if (m) h264Pts.add(m[1]);
  }
  if (h264Pts.size === 0) return sdp;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lines) {
    const f = /^a=fmtp:(\d+)\s+(.*)$/.exec(l);
    if (f && h264Pts.has(f[1])) {
      seen.add(f[1]);
      let body = f[2].trim();
      if (/level-asymmetry-allowed=/i.test(body)) {
        body = body.replace(/level-asymmetry-allowed=\d+/i, 'level-asymmetry-allowed=1');
      } else {
        body = body.length > 0 ? `${body};level-asymmetry-allowed=1` : 'level-asymmetry-allowed=1';
      }
      if (upgradeLevelTo52) {
        body = body.replace(/profile-level-id=([0-9a-fA-F]{4})([0-9a-fA-F]{2})/gi, (_full, profIop: string, lvlHex: string) => {
          const lvl = parseInt(lvlHex, 16);
          const nextLvlHex = Number.isFinite(lvl) && lvl < 0x34 ? '34' : lvlHex;
          return `profile-level-id=${profIop}${nextLvlHex}`;
        });
      }
      out.push(`a=fmtp:${f[1]} ${body}`);
      continue;
    }
    out.push(l);
  }
  for (const pt of h264Pts) {
    if (seen.has(pt)) continue;
    const idx = out.findIndex((l) => new RegExp(`^a=rtpmap:${pt}\\s+H264\\/90000`, 'i').test(l));
    if (idx >= 0) {
      out.splice(idx + 1, 0, `a=fmtp:${pt} level-asymmetry-allowed=1;packetization-mode=1`);
    }
  }
  return out.join(eol);
}

/**
 * Injects `x-google-start-bitrate=<kbps>` (plus optional `x-google-min-bitrate` and
 * `x-google-max-bitrate`) on primary video codecs (VP8/VP9/H264/H265/HEVC/AV1).
 */
export function mungeVideoStartBitrateSdp(
  sdp: string,
  startBitrateKbps = 1200,
  minBitrateKbps?: number,
  maxBitrateKbps?: number,
  overwriteExisting = false,
): string {
  if (typeof sdp !== 'string' || sdp.length === 0) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const videoPts = new Set<string>();
  for (const l of lines) {
    const m = /^a=rtpmap:(\d+)\s+(VP8|VP9|H264|H265|HEVC|AV1)\/90000/i.exec(l);
    if (m) videoPts.add(m[1]);
  }
  if (videoPts.size === 0) return sdp;
  const startKbps = Math.max(150, Math.min(35_000, Math.round(startBitrateKbps)));
  const extraParts: string[] = [`x-google-start-bitrate=${startKbps}`];
  if (typeof minBitrateKbps === 'number' && Number.isFinite(minBitrateKbps) && minBitrateKbps > 0) {
    extraParts.push(`x-google-min-bitrate=${Math.max(100, Math.min(startKbps, Math.round(minBitrateKbps)))}`);
  }
  if (typeof maxBitrateKbps === 'number' && Number.isFinite(maxBitrateKbps) && maxBitrateKbps > 0) {
    extraParts.push(`x-google-max-bitrate=${Math.max(startKbps, Math.min(60_000, Math.round(maxBitrateKbps)))}`);
  }
  const extraStr = extraParts.join(';');
  const seenFmtp = new Set<string>();
  const out: string[] = [];

  for (const l of lines) {
    const f = /^a=fmtp:(\d+)\s+(.*)$/.exec(l);
    if (f && videoPts.has(f[1])) {
      seenFmtp.add(f[1]);
      if (/x-google-start-bitrate=/i.test(f[2]) && !overwriteExisting) {
        out.push(l);
      } else {
        const cleaned = overwriteExisting
          ? f[2]
              .split(';')
              .map((tok) => tok.trim())
              .filter((tok) => tok.length > 0 && !/^x-google-(start|min|max)-bitrate=/i.test(tok))
              .join(';')
          : f[2].trim();
        const sep = cleaned.length > 0 ? ';' : '';
        out.push(`a=fmtp:${f[1]} ${cleaned}${sep}${extraStr}`);
      }
      continue;
    }
    out.push(l);
  }
  for (const pt of videoPts) {
    if (seenFmtp.has(pt)) continue;
    const idx = out.findIndex((l) => new RegExp(`^a=rtpmap:${pt}\\s+`, 'i').test(l));
    if (idx >= 0) {
      out.splice(idx + 1, 0, `a=fmtp:${pt} ${extraStr}`);
    }
  }
  return out.join(eol);
}

/* --------------------------------------------------------------------------
   Codec-Aware SFrame Clear-Header Parser (Discord libdave / RFC 9605 Design)
   -------------------------------------------------------------------------- */

function findAnnexBStartCode(buf: Uint8Array, fromOffset: number): { offset: number; length: 3 | 4 } | null {
  const limit = buf.byteLength - 3;
  for (let i = Math.max(0, fromOffset); i <= limit; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    if (buf[i + 2] === 1) {
      return { offset: i, length: 3 };
    }
    if (buf[i + 2] === 0 && i + 3 < buf.byteLength && buf[i + 3] === 1) {
      return { offset: i, length: 4 };
    }
  }
  return null;
}

function isValidHevcTwoByteNalHeader(b0: number, b1: number): boolean {
  if ((b0 & 0x80) !== 0) return false; // forbidden_zero_bit
  const layerId = ((b0 & 0x01) << 5) | ((b1 >> 3) & 0x1f);
  const tidPlus1 = b1 & 0x07;
  return layerId === 0 && tidPlus1 >= 1 && tidPlus1 <= 7;
}

function isLikelyHevcAnnexBNalHeader(b0: number, b1: number): boolean {
  if (!isValidHevcTwoByteNalHeader(b0, b1)) return false;
  const hevcNalType = (b0 >> 1) & 0x3f;
  const h264NalType = b0 & 0x1f;
  // HEVC VPS/SPS/PPS/AUD/EOS/EOB/FD/SEI (types 32..40), H.264 unused types 0/2,
  // or HEVC BLA/IDR/CRA IRAP slices (types 16..21 where H.264 nal_unit_type is SEI=6/EoSeq=10/EoStream=11 with non-zero nal_ref_idc).
  if (h264NalType === 0 || h264NalType === 2) return true;
  if (hevcNalType >= 32 && hevcNalType <= 40 && (b0 & 0x60) === 0x40) return true;
  if (
    hevcNalType >= 16 &&
    hevcNalType <= 21 &&
    (b0 & 0x60) === 0x20 &&
    (h264NalType === 6 || h264NalType === 10 || h264NalType === 11)
  ) {
    return true;
  }
  return false;
}

export function countTrailingZeroBytes(buf: Uint8Array): 0 | 1 | 2 {
  const len = buf.byteLength;
  if (len >= 2 && buf[len - 1] === 0 && buf[len - 2] === 0) return 2;
  if (len >= 1 && buf[len - 1] === 0) return 1;
  return 0;
}

/**
 * ISO/IEC 14496-10 / 23008-2 Annex-B RBSP -> EBSP emulation-prevention escaping (`00 00 [00..03]` -> `00 00 03 [00..03]`).
 * Prevents random AES-GCM ciphertext bytes from synthesizing fake `00 00 01` / `00 00 00 01` start codes
 * inside H.264/HEVC RTP packetizers (including across the `unencryptedHdr || sframePayload` boundary via `initialZeroCount`).
 */
export function escapeAnnexBPayload(src: Uint8Array, initialZeroCount: 0 | 1 | 2 = 0): Uint8Array {
  let extra = 0;
  let z = initialZeroCount;
  for (let i = 0; i < src.byteLength; i++) {
    const b = src[i];
    if (z === 2 && b <= 0x03) {
      extra++;
      z = 0;
    }
    z = b === 0 ? (z < 2 ? ((z + 1) as 1 | 2) : 2) : 0;
  }
  if (extra === 0 && initialZeroCount === 0) {
    return src;
  }
  const out = new Uint8Array(src.byteLength + extra);
  let w = 0;
  z = initialZeroCount;
  for (let i = 0; i < src.byteLength; i++) {
    const b = src[i];
    if (z === 2 && b <= 0x03) {
      out[w++] = 0x03;
      z = 0;
    }
    out[w++] = b;
    z = b === 0 ? (z < 2 ? ((z + 1) as 1 | 2) : 2) : 0;
  }
  return out;
}

/** Exact inverse of `escapeAnnexBPayload` (`00 00 03 [00..03]` -> `00 00 [00..03]`). */
export function unescapeAnnexBPayload(escaped: Uint8Array, initialZeroCount: 0 | 1 | 2 = 0): Uint8Array {
  let removed = 0;
  let z = initialZeroCount;
  for (let i = 0; i < escaped.byteLength; i++) {
    const b = escaped[i];
    if (z === 2 && b === 0x03 && i + 1 < escaped.byteLength && escaped[i + 1] <= 0x03) {
      removed++;
      z = 0;
      continue;
    }
    z = b === 0 ? (z < 2 ? ((z + 1) as 1 | 2) : 2) : 0;
  }
  if (removed === 0) {
    return escaped;
  }
  const out = new Uint8Array(escaped.byteLength - removed);
  let w = 0;
  z = initialZeroCount;
  for (let i = 0; i < escaped.byteLength; i++) {
    const b = escaped[i];
    if (z === 2 && b === 0x03 && i + 1 < escaped.byteLength && escaped[i + 1] <= 0x03) {
      z = 0;
      continue;
    }
    out[w++] = b;
    z = b === 0 ? (z < 2 ? ((z + 1) as 1 | 2) : 2) : 0;
  }
  return out;
}

function hasExplicitAnnexBSignature(raw: Uint8Array): boolean {
  const len = raw.byteLength;
  if (len < 4 || raw[0] !== 0 || raw[1] !== 0) return false;
  const isVp8KeyMagic =
    len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a;
  if (isVp8KeyMagic) return false;
  let nalIdx = -1;
  if (raw[2] === 0 && raw[3] === 1 && len >= 5) {
    nalIdx = 4;
  } else if (raw[2] === 1 && len >= 4) {
    nalIdx = 3;
  }
  if (nalIdx < 0) return false;
  const b0 = raw[nalIdx];
  if ((b0 & 0x80) !== 0) return false; // forbidden_zero_bit
  const h264Type = b0 & 0x1f;
  // H.264 non-IDR slice (1: 0x41/0x61/0x21), IDR (5: 0x65/0x25/0x45), SEI (6), SPS (7: 0x67/0x27/0x47), PPS (8: 0x68), AUD (9: 0x09)
  if (
    h264Type === 1 ||
    h264Type === 5 ||
    h264Type === 6 ||
    h264Type === 7 ||
    h264Type === 8 ||
    h264Type === 9
  ) {
    return true;
  }
  if (nalIdx + 1 < len && isLikelyHevcAnnexBNalHeader(b0, raw[nalIdx + 1])) {
    return true;
  }
  return false;
}

export function isAnnexBVideoBitstream(raw: Uint8Array, codecMime?: string | null): boolean {
  const mime = String(codecMime ?? '').trim().toLowerCase();
  if (mime === 'video/h264' || mime === 'video/hevc' || mime === 'video/h265') return true;
  if (hasExplicitAnnexBSignature(raw)) return true;
  if (mime === 'video/vp8' || mime === 'video/vp9' || mime === 'video/av1') return false;
  const len = raw.byteLength;
  if (len < 4 || raw[0] !== 0 || raw[1] !== 0) return false;
  const isVp8KeyMagic = len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a;
  if (isVp8KeyMagic) return false;
  const sc = findAnnexBStartCode(raw, 0);
  return Boolean(sc && sc.offset === 0);
}

/**
 * Canonical SFrame AES-128-GCM AAD builder:
 * - For Annex-B H.264 / HEVC (`isAnnexB && unencryptedHdr.byteLength >= 4`), authenticates the last 4 cleartext
 *   VCL NAL header + slice prefix bytes right before `payloadOffset` + `rfcHdr`, making AAD 100% invariant to
 *   cross-engine 3-byte (`00 00 01`) vs 4-byte (`00 00 00 01`) start-code rewriting or `AUD` (`nal_type 9`) stripping
 *   across `RtpPacketizerH264`/`RtpDepacketizerH264` and `RtpPacketizerH265`/`RtpDepacketizerH265`!
 * - For non-Annex-B codecs (Opus, VP8, VP9, AV1), authenticates `concatBytes(unencryptedHdr, rfcHdr)`.
 */
export function buildCanonicalSframeAad(
  unencryptedHdr: Uint8Array,
  rfcHdr: Uint8Array,
  isAnnexB: boolean,
): Uint8Array {
  if (isAnnexB && unencryptedHdr.byteLength >= 4) {
    return concatBytes(unencryptedHdr.subarray(unencryptedHdr.byteLength - 4), rfcHdr);
  }
  return concatBytes(unencryptedHdr, rfcHdr);
}

export function encodeAv1Leb128(value: number): Uint8Array {
  let v = Math.max(0, Math.floor(value)) >>> 0;
  const bytes: number[] = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0 && bytes.length < 8);
  return new Uint8Array(bytes);
}

export interface Av1TargetObuLocation {
  obuPos: number;
  hdrBytes: number;
  hasSize: boolean;
  lebBytes: number;
}

/**
 * Locates the target AV1 frame-payload OBU (`OBU_FRAME=6` or the **last** `OBU_TILE_GROUP=4`)
 * after any TemporalDelimiter / SequenceHeader / Metadata / FrameHeader (`obuType=3`) OBUs.
 * NEVER targets `obuType === 3` (`OBU_FRAME_HEADER`), preventing `obu_size` rewrites from swallowing subsequent `TileGroup`s.
 */
export function locateAv1TargetObu(raw: Uint8Array): Av1TargetObuLocation | null {
  const len = raw.byteLength;
  let pos = 0;
  let lastTileGroup: Av1TargetObuLocation | null = null;
  while (pos < len) {
    const obuHdr = raw[pos];
    if ((obuHdr & 0x80) !== 0) return lastTileGroup;
    const obuType = (obuHdr >> 3) & 0x0f;
    const hasExt = (obuHdr & 0x04) !== 0;
    const hasSize = (obuHdr & 0x02) !== 0;
    const hdrBytes = 1 + (hasExt ? 1 : 0);
    if (pos + hdrBytes > len) return lastTileGroup;
    let lebBytes = 0;
    let obuPayloadSize = 0;
    if (hasSize) {
      let mult = 1;
      let terminated = false;
      for (let i = 0; i < 8 && pos + hdrBytes + i < len; i++) {
        const b = raw[pos + hdrBytes + i];
        obuPayloadSize += (b & 0x7f) * mult;
        mult *= 128;
        lebBytes++;
        if ((b & 0x80) === 0) {
          terminated = true;
          break;
        }
      }
      if (!terminated) return lastTileGroup;
    }
    if (obuType === 6) {
      return { obuPos: pos, hdrBytes, hasSize, lebBytes };
    }
    if (obuType === 4) {
      lastTileGroup = { obuPos: pos, hdrBytes, hasSize, lebBytes };
    }
    if (!hasSize) {
      break;
    }
    const nextPos = pos + hdrBytes + lebBytes + obuPayloadSize;
    if (nextPos <= pos || nextPos >= len) break;
    pos = nextPos;
  }
  return lastTileGroup;
}

/**
 * Parses actual VP9 uncompressed header byte length (profile, keyframe sync code 0x49 0x83 0x42,
 * color_config, frame_size, render_size, and interframe ref-frame size flags) so non-1080p
 * VP9 frames preserve their complete uncompressed header for `RtpPacketizerVp9`.
 */
export function parseVp9UncompressedHeaderLength(raw: Uint8Array, isKeyFrame: boolean): number {
  const len = raw.byteLength;
  const fallback = isKeyFrame ? 12 : 3;
  if (len <= 2) return Math.max(1, len - 1);

  let bitPos = 0;
  const totalBits = len * 8;
  const readBits = (n: number): number => {
    if (bitPos + n > totalBits) {
      bitPos = totalBits + 1;
      return -1;
    }
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = bitPos >> 3;
      const bitIdx = 7 - (bitPos & 7);
      val = (val << 1) | ((raw[byteIdx] >> bitIdx) & 1);
      bitPos++;
    }
    return val;
  };
  const skipColorConfig = (profile: number): boolean => {
    if (profile >= 2 && readBits(1) < 0) return false; // ten_or_twelve_bit
    const cs = readBits(3);
    if (cs < 0) return false;
    if (cs !== 7) {
      if (readBits(1) < 0) return false; // color_range
      if (profile === 1 || profile === 3) {
        if (readBits(3) < 0) return false; // subsampling_x, subsampling_y, reserved
      }
    } else if (profile === 1 || profile === 3) {
      if (readBits(1) < 0) return false; // reserved
    }
    return true;
  };
  const skipRenderSize = (): boolean => {
    const diff = readBits(1);
    if (diff < 0) return false;
    if (diff === 1 && readBits(32) < 0) return false;
    return true;
  };

  const frameMarker = readBits(2);
  if (frameMarker !== 2) {
    return len > fallback ? fallback : Math.max(1, len - 1);
  }
  const profileLow = readBits(1);
  const profileHigh = readBits(1);
  const profile = (profileHigh << 1) | profileLow;
  if (profile === 3 && readBits(1) < 0) {
    return len > fallback ? fallback : Math.max(1, len - 1);
  }
  const showExistingFrame = readBits(1);
  if (showExistingFrame === 1) {
    readBits(3); // frame_to_show_map_idx
    const bytes = Math.ceil(bitPos / 8);
    return len > bytes ? Math.max(1, bytes) : Math.max(1, len - 1);
  }
  const frameType = readBits(1); // 0 = KEY_FRAME, 1 = INTER_FRAME
  const showFrame = readBits(1);
  const errorResilient = readBits(1);
  if (errorResilient < 0) {
    return len > fallback ? fallback : Math.max(1, len - 1);
  }

  if (frameType === 0) {
    const sync = readBits(24);
    if (sync !== 0x498342) {
      return len > fallback ? fallback : Math.max(1, len - 1);
    }
    if (!skipColorConfig(profile) || readBits(32) < 0 || !skipRenderSize()) {
      return len > fallback ? fallback : Math.max(1, len - 1);
    }
  } else {
    const intraOnly = showFrame === 0 ? readBits(1) : 0;
    if (errorResilient === 0 && readBits(2) < 0) {
      return len > fallback ? fallback : Math.max(1, len - 1);
    }
    if (intraOnly === 1) {
      const sync = readBits(24);
      if (sync !== 0x498342) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
      if (profile > 0 && !skipColorConfig(profile)) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
      if (readBits(8) < 0 || readBits(32) < 0 || !skipRenderSize()) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
    } else {
      // Interframe: refresh_frame_flags (8) + 3*(ref_frame_idx(3) + ref_frame_sign_bias(1)) = 20 bits
      if (readBits(8) < 0 || readBits(12) < 0) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
      let foundRef = false;
      for (let i = 0; i < 3; i++) {
        const f = readBits(1);
        if (f < 0) return len > fallback ? fallback : Math.max(1, len - 1);
        if (f === 1) {
          foundRef = true;
          break;
        }
      }
      if (!foundRef && readBits(32) < 0) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
      if (!skipRenderSize()) {
        return len > fallback ? fallback : Math.max(1, len - 1);
      }
    }
  }

  if (bitPos > totalBits) {
    return len > fallback ? fallback : Math.max(1, len - 1);
  }
  const bytes = Math.max(1, Math.ceil(bitPos / 8));
  return len > bytes ? bytes : Math.max(1, len - 1);
}

/**
 * Computes the exact byte length of the unencrypted codec bitstream prefix (authenticated via
 * AES-128-GCM AAD) so hardware H.264, H.265/HEVC, AV1, VP9, and VP8 RTP packetizers & decoders
 * work seamlessly with SFrame E2EE across all 6 fixed resolutions without forcing software VP8.
 */
export function computeVideoUnencryptedHeaderLength(
  raw: Uint8Array,
  isKeyFrame: boolean,
  codecMime?: string | null,
): number {
  const len = raw.byteLength;
  if (len <= 1) return len;
  const rawMime = String(codecMime ?? '').trim().toLowerCase();
  const mime =
    rawMime !== 'video/h264' &&
    rawMime !== 'video/hevc' &&
    rawMime !== 'video/h265' &&
    hasExplicitAnnexBSignature(raw)
      ? ''
      : rawMime;

  if (mime === 'video/vp8') {
    const vp8Key = (raw[0] & 0x01) === 0;
    const target = vp8Key ? 10 : 1;
    return len > target ? target : Math.max(1, len - 1);
  }

  if (mime === 'video/vp9') {
    return parseVp9UncompressedHeaderLength(raw, isKeyFrame);
  }

  if (mime === 'video/av1') {
    const loc = locateAv1TargetObu(raw);
    if (loc) {
      const target = loc.obuPos + loc.hdrBytes + loc.lebBytes + 2;
      return len > target ? target : Math.max(1, len - 1);
    }
    const fbTarget = isKeyFrame ? 32 : 8;
    return len > fbTarget ? fbTarget : Math.max(1, len - 1);
  }

  // Detect Annex-B byte stream (`00 00 01` or `00 00 00 01` at offset 0, excluding VP8 `9d 01 2a` keyframe magic)
  const isVp8KeyMagic = len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a;
  const firstSc = !isVp8KeyMagic && raw[0] === 0 && raw[1] === 0 ? findAnnexBStartCode(raw, 0) : null;
  if (
    firstSc &&
    firstSc.offset === 0 &&
    (mime === '' || mime === 'video/h264' || mime === 'video/hevc' || mime === 'video/h265')
  ) {
    const firstNalIdx = firstSc.length;
    const treatAsHevc =
      mime === 'video/hevc' ||
      mime === 'video/h265' ||
      (mime === '' && firstNalIdx + 1 < len && isLikelyHevcAnnexBNalHeader(raw[firstNalIdx], raw[firstNalIdx + 1]));

    let sc: { offset: number; length: 3 | 4 } | null = firstSc;
    while (sc) {
      const nalIdx = sc.offset + sc.length;
      if (nalIdx >= len) break;
      if (treatAsHevc) {
        const hevcType = (raw[nalIdx] >> 1) & 0x3f;
        // VCL slices in H.265 have nal_unit_type in 0..31; non-VCL (VPS=32, SPS=33, PPS=34, AUD=35, SEI=39) >= 32
        if (hevcType < 32) {
          return Math.min(len, nalIdx + 4);
        }
      } else {
        const h264Type = raw[nalIdx] & 0x1f;
        // VCL slices in H.264 have nal_unit_type in 1..5; non-VCL (SEI=6, SPS=7, PPS=8, AUD=9) stay unencrypted
        if (h264Type >= 1 && h264Type <= 5) {
          return Math.min(len, nalIdx + 4);
        }
      }
      sc = findAnnexBStartCode(raw, nalIdx + 1);
    }

    // Fallback for unlabelled (`mime === ''`) open-GOP HEVC slices (`IDR_N_LP=20` / `TSA_R=3`) that were not preceded by VPS/SPS
    if (mime === '' && !treatAsHevc) {
      let hevcSc: { offset: number; length: 3 | 4 } | null = firstSc;
      while (hevcSc) {
        const nalIdx = hevcSc.offset + hevcSc.length;
        if (nalIdx + 1 >= len) break;
        const hevcType = (raw[nalIdx] >> 1) & 0x3f;
        if (hevcType < 32 && isValidHevcTwoByteNalHeader(raw[nalIdx], raw[nalIdx + 1])) {
          return Math.min(len, nalIdx + 4);
        }
        hevcSc = findAnnexBStartCode(raw, nalIdx + 1);
      }
    }
    return len;
  }

  const defaultTarget = isKeyFrame ? 32 : 8;
  return len > defaultTarget ? defaultTarget : Math.max(1, len - 1);
}

/* --------------------------------------------------------------------------
   Codec Capability Intersection, Ranking & Zero-Frame Watchdog (Pure Helpers)
   -------------------------------------------------------------------------- */

export interface VideoCodecCapabilityLike {
  mimeType: string;
  clockRate?: number;
  channels?: number;
  sdpFmtpLine?: string;
}

export interface RankVideoCodecsOptions {
  kind?: MediaTrackKind;
  preferredCodec?: VideoCodecHw;
  sframeActive?: boolean;
  androidNoHwH264?: boolean;
  forcedCodec?: string | null;
  hdr10BitPreferred?: boolean;
}

const ANDROID_EMULATOR_UA_RE = /sdk_gphone|Emulator|Android SDK built for|goldfish|ranchu/i;

export function isAndroidEmulatorUa(userAgent?: string): boolean {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent
        : '';
  return /Android/i.test(ua) && ANDROID_EMULATOR_UA_RE.test(ua);
}

export function isH264PacketizationMode1(sdpFmtpLine?: string): boolean {
  const fmtp = String(sdpFmtpLine ?? '').trim();
  if (!fmtp) return true;
  return /(?:^|;)\s*packetization-mode\s*=\s*1(?:\s*;|$)/i.test(fmtp);
}

/**
 * Resolves the agreed video codec MIME and bidirectional payload-type map across local & remote SDP descriptions.
 * Prioritizes the SDP `answer` description's `m=video` ordering so asymmetric negotiations (e.g. Mac Offer=[AV1,HEVC,VP9,H264,VP8]
 * + Android Answer=[VP8]) produce 100% identical `primaryVideoMime` on BOTH Offerer and Answerer for SFrame delta frames!
 */
export function resolveNegotiatedVideoCodecsFromDescriptions(
  localDesc?: { type?: string; sdp?: string } | null,
  remoteDesc?: { type?: string; sdp?: string } | null,
): { primaryVideoMime: string; ptMap: Record<number, string> } {
  interface ParsedVideoSection {
    port: number;
    pts: number[];
    rtpmap: Map<number, string>;
    hasActiveDirection: boolean;
    hasInactiveDirection: boolean;
  }

  const parseSdp = (sdpRaw?: string): { mVideoPts: number[]; rtpmap: Map<number, string> } => {
    const rtpmap = new Map<number, string>();
    const mVideoPts: number[] = [];
    if (!sdpRaw) return { mVideoPts, rtpmap };

    const videoSections: ParsedVideoSection[] = [];
    let currentVideoSection: ParsedVideoSection | null = null;

    for (const line of sdpRaw.split(/\r?\n/)) {
      const mAny = /^m=([a-zA-Z0-9_-]+)\s+(\d+)\s+\S+\s+(.+)$/i.exec(line);
      if (mAny) {
        const mediaKind = mAny[1].toLowerCase();
        if (mediaKind === 'video') {
          const port = Number(mAny[2]);
          const pts: number[] = [];
          for (const tok of mAny[3].trim().split(/\s+/)) {
            const pt = Number(tok);
            if (Number.isInteger(pt) && pt >= 0) pts.push(pt);
          }
          currentVideoSection = {
            port: Number.isFinite(port) ? port : 0,
            pts,
            rtpmap: new Map<number, string>(),
            hasActiveDirection: false,
            hasInactiveDirection: false,
          };
          videoSections.push(currentVideoSection);
        } else {
          currentVideoSection = null;
        }
        continue;
      }

      if (!currentVideoSection) continue;

      const dirMatch = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/i.exec(line);
      if (dirMatch) {
        const dir = dirMatch[1].toLowerCase();
        if (dir === 'inactive') currentVideoSection.hasInactiveDirection = true;
        else currentVideoSection.hasActiveDirection = true;
        continue;
      }

      const rm = /^a=rtpmap:(\d+)\s+([a-zA-Z0-9._-]+)\/\d+/i.exec(line);
      if (rm) {
        const pt = Number(rm[1]);
        const codecName = rm[2].trim().toLowerCase();
        if (
          codecName === 'h264' ||
          codecName === 'hevc' ||
          codecName === 'h265' ||
          codecName === 'vp8' ||
          codecName === 'vp9' ||
          codecName === 'av1'
        ) {
          currentVideoSection.rtpmap.set(pt, codecName === 'h265' ? 'video/hevc' : `video/${codecName}`);
        }
      }
    }

    for (const sec of videoSections) {
      if (sec.port <= 0) continue; // Ignore rejected `m=video 0` sections
      for (const [pt, mime] of sec.rtpmap.entries()) {
        rtpmap.set(pt, mime);
      }
      const isInactiveOnly = sec.hasInactiveDirection && !sec.hasActiveDirection;
      if (!isInactiveOnly) {
        for (const pt of sec.pts) {
          mVideoPts.push(pt);
        }
      }
    }
    return { mVideoPts, rtpmap };
  };

  const localParsed = parseSdp(localDesc?.sdp);
  const remoteParsed = parseSdp(remoteDesc?.sdp);
  const localIsAnswer = String(localDesc?.type ?? '').toLowerCase() === 'answer';
  const remoteIsAnswer = String(remoteDesc?.type ?? '').toLowerCase() === 'answer';

  const mergedMap = new Map<number, string>();
  const firstSource = localIsAnswer ? remoteParsed.rtpmap : localParsed.rtpmap;
  const authoritativeSource = localIsAnswer ? localParsed.rtpmap : remoteParsed.rtpmap;
  for (const [pt, mime] of firstSource.entries()) mergedMap.set(pt, mime);
  for (const [pt, mime] of authoritativeSource.entries()) mergedMap.set(pt, mime);

  const ptMap: Record<number, string> = {};
  for (const [pt, mime] of mergedMap.entries()) {
    ptMap[pt] = mime;
  }

  const pickFirstMapped = (pts: number[], map: Map<number, string>, filterSet?: Set<string>): string => {
    for (const pt of pts) {
      const m = map.get(pt) ?? mergedMap.get(pt);
      if (m && (!filterSet || filterSet.has(m))) return m;
    }
    return '';
  };

  let primaryVideoMime = '';
  if (localIsAnswer && localParsed.mVideoPts.length > 0) {
    primaryVideoMime = pickFirstMapped(localParsed.mVideoPts, localParsed.rtpmap);
  } else if (remoteIsAnswer && remoteParsed.mVideoPts.length > 0) {
    primaryVideoMime = pickFirstMapped(remoteParsed.mVideoPts, remoteParsed.rtpmap);
  } else if (localParsed.mVideoPts.length > 0 && remoteParsed.mVideoPts.length > 0) {
    const localMimes = new Set<string>(localParsed.rtpmap.values());
    primaryVideoMime =
      pickFirstMapped(remoteParsed.mVideoPts, remoteParsed.rtpmap, localMimes.size > 0 ? localMimes : undefined) ||
      pickFirstMapped(remoteParsed.mVideoPts, remoteParsed.rtpmap) ||
      pickFirstMapped(localParsed.mVideoPts, localParsed.rtpmap);
  } else if (remoteParsed.mVideoPts.length > 0) {
    primaryVideoMime = pickFirstMapped(remoteParsed.mVideoPts, remoteParsed.rtpmap);
  } else if (localParsed.mVideoPts.length > 0) {
    primaryVideoMime = pickFirstMapped(localParsed.mVideoPts, localParsed.rtpmap);
  }

  if (!primaryVideoMime && (localParsed.mVideoPts.length > 0 || remoteParsed.mVideoPts.length > 0) && mergedMap.size > 0) {
    primaryVideoMime = mergedMap.values().next().value ?? '';
  }
  return { primaryVideoMime, ptMap };
}

export function parseH264ProfileLevelId(sdpFmtpLine?: string): {
  profileIdc: number;
  constraintByte: number;
  levelIdc: number;
  levelAsymmetryAllowed: boolean;
} {
  const fmtp = String(sdpFmtpLine ?? '');
  const m = /(?:^|;)\s*profile-level-id\s*=\s*([0-9a-fA-F]{6})/i.exec(fmtp);
  const profileIdc = m ? parseInt(m[1].slice(0, 2), 16) : 0;
  const constraintByte = m ? parseInt(m[1].slice(2, 4), 16) : 0;
  const levelIdc = m ? parseInt(m[1].slice(4, 6), 16) : 0;
  const levelAsymmetryAllowed = /(?:^|;)\s*level-asymmetry-allowed\s*=\s*1(?:\s*;|$)/i.test(fmtp);
  return { profileIdc, constraintByte, levelIdc, levelAsymmetryAllowed };
}

function scoreH264Capability(c: VideoCodecCapabilityLike): number {
  const info = parseH264ProfileLevelId(c.sdpFmtpLine);
  // Highest H.264 level first (5.2=52, 5.1=51, 5.0=50, 4.2=42, 4.0=40, 3.1=31) so 1440p & ultrawide decode cleanly
  const levelScore = info.levelIdc * 1000;
  const asymScore = info.levelAsymmetryAllowed ? 200 : 0;
  // Prefer High (0x64=100), then Constrained Baseline (0x42 with constraint 0xe0), then Main (0x4d=77)
  const profileScore =
    info.profileIdc === 0x64
      ? 90
      : info.profileIdc === 0x42 && (info.constraintByte & 0x40) !== 0
        ? 80
        : info.profileIdc === 0x4d
          ? 70
          : info.profileIdc === 0x42
            ? 60
            : 10;
  return levelScore + asymScore + profileScore;
}

export function intersectVideoCodecCapabilities<T extends VideoCodecCapabilityLike>(
  senderCodecs: ReadonlyArray<T>,
  receiverCodecs?: ReadonlyArray<VideoCodecCapabilityLike> | null,
): T[] {
  if (!Array.isArray(senderCodecs) || senderCodecs.length === 0) return [];
  if (!Array.isArray(receiverCodecs) || receiverCodecs.length === 0) return [...senderCodecs];
  const extractPm = (fmtp?: string): string => {
    const m = /(?:^|;)\s*packetization-mode\s*=\s*(\d+)/i.exec(String(fmtp ?? ''));
    return m ? m[1] : '1';
  };
  const capKey = (c: VideoCodecCapabilityLike): string => {
    const mime = String(c?.mimeType ?? '').trim().toLowerCase();
    if (mime === 'video/h264') {
      return `${mime}|pm=${extractPm(c.sdpFmtpLine)}`;
    }
    return mime;
  };
  const rxKeys = new Set(receiverCodecs.map(capKey));
  return senderCodecs.filter((c) => rxKeys.has(capKey(c)));
}

/**
 * Pure codec ranking helper for peer video transceivers:
 *  - Ranks Hardware H.264 (`packetization-mode=1`, highest `profile-level-id` level first: 5.2/5.1/5.0/4.2/4.0)
 *    FIRST by default for BOTH camera & screen so NVENC/AMF/QSV/VideoToolbox/MediaCodec hardware encoding is used
 *    instead of software `libaom-av1` / `libvpx-vp9`!
 *  - Respects explicit user choice (`HevcHw`, `Av1Hw`, `Vp9Hw`) while keeping high-level H.264 as immediate fallback.
 *  - Moves H.264 `packetization-mode=0` entries to the tail (never dropped) and preserves `rtx`/`red`/`ulpfec`/`flexfec`.
 */
export function rankVideoCodecsForPeer<T extends VideoCodecCapabilityLike>(
  codecs: ReadonlyArray<T>,
  opts: RankVideoCodecsOptions = {},
): T[] {
  if (!Array.isArray(codecs) || codecs.length === 0) return [];
  const kind: MediaTrackKind = opts.kind ?? 'camera';
  const preferredRaw = String(opts.preferredCodec ?? '').trim().toLowerCase();

  let wantedTokens =
    kind === 'camera'
      ? ['video/h264', 'video/vp9', 'video/vp8']
      : preferredRaw === 'hevchw' || preferredRaw === 'hevc' || preferredRaw === 'h265'
        ? ['video/hevc', 'video/h265', 'video/h264', 'video/vp9', 'video/av1', 'video/vp8']
        : preferredRaw === 'av1hw' || preferredRaw === 'av1'
          ? ['video/av1', 'video/h264', 'video/hevc', 'video/h265', 'video/vp9', 'video/vp8']
          : preferredRaw === 'vp9hw' || preferredRaw === 'vp9'
            ? ['video/vp9', 'video/h264', 'video/hevc', 'video/h265', 'video/av1', 'video/vp8']
            : ['video/h264', 'video/hevc', 'video/h265', 'video/vp9', 'video/av1', 'video/vp8'];

  const hasAnyH264 = codecs.some((c) => String(c?.mimeType ?? '').trim().toLowerCase() === 'video/h264');
  const androidNoHw =
    opts.androidNoHwH264 !== undefined ? Boolean(opts.androidNoHwH264) : !hasAnyH264 || isAndroidEmulatorUa();
  const forced =
    typeof opts.forcedCodec === 'string' && opts.forcedCodec.trim().length > 0
      ? opts.forcedCodec.trim().toLowerCase()
      : null;

  if (forced === 'video/vp8' || androidNoHw) {
    const vp8First = ['video/vp8', 'video/vp9', 'video/h264'];
    wantedTokens = [...vp8First, ...wantedTokens.filter((t) => !vp8First.includes(t))];
  } else if (forced) {
    wantedTokens = [forced, ...wantedTokens.filter((t) => t !== forced)];
  }

  const demotedH264Pm0: T[] = [];
  const eligible: T[] = [];
  for (const c of codecs) {
    const mime = String(c?.mimeType ?? '').trim().toLowerCase();
    if (mime === 'video/h264' && !isH264PacketizationMode1(c.sdpFmtpLine)) {
      demotedH264Pm0.push(c);
    } else {
      eligible.push(c);
    }
  }

  const isHdr10Profile = (c: VideoCodecCapabilityLike): boolean => {
    const fmtp = String(c?.sdpFmtpLine ?? '').toLowerCase();
    return (
      /profile-id\s*=\s*[23]/.test(fmtp) ||
      /tier-flag\s*=\s*1/.test(fmtp) ||
      /bit-depth\s*=\s*10/.test(fmtp)
    );
  };

  const ranked: T[] = [];
  const rankedSet = new Set<T>();
  for (const token of wantedTokens) {
    const matching = eligible.filter(
      (c) => !rankedSet.has(c) && String(c?.mimeType ?? '').trim().toLowerCase() === token,
    );
    if (matching.length > 1) {
      if (token === 'video/h264') {
        matching.sort((a, b) => scoreH264Capability(b) - scoreH264Capability(a));
      } else if (opts.hdr10BitPreferred) {
        matching.sort((a, b) => Number(isHdr10Profile(b)) - Number(isHdr10Profile(a)));
      }
    }
    for (const c of matching) {
      ranked.push(c);
      rankedSet.add(c);
    }
  }
  const rest = eligible.filter((c) => !rankedSet.has(c));
  return [...ranked, ...rest, ...demotedH264Pm0];
}

/* --------------------------------------------------------------------------
   Perceptual High-Res / High-FPS Video Size & Bandwidth Optimizer (v0.5.5)
   - Full Motion: 100% requested FPS (60+) & maxBitrate, temporal SVC L1T3/L1T2.
   - Static / Reading (>650 ms motionless desktop/code/slides): 100% native
     resolution (scaleResolutionDownBy = 1.0, maintain-resolution — zero blur!)
     at 10 FPS & 35% maxBitrate (~65% bandwidth reduction), snapping back to
     full 60+ FPS & 100% maxBitrate on the very next motion tick!
   -------------------------------------------------------------------------- */

export interface PerceptualShapingDecision {
  mode: PerceptualOptimizerMode;
  maxFramerate: number;
  maxBitrate: number;
  scaleResolutionDownBy: number;
  degradationPreference: RTCDegradationPreference;
  scalabilityMode: string | null;
  contentHint: 'motion' | 'detail';
  estimatedSavingsPct: number;
}

export function isEcoLowRamEnvironment(): boolean {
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
    // W3C caps `navigator.deviceMemory` at 8 on ALL modern desktops/phones; only `<= 4` proves low RAM.
    if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 4) {
      return true;
    }
    if (typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0 && nav.hardwareConcurrency <= 4) {
      return true;
    }
  }
  return false;
}

export function computePerceptualShapingDecision(params: {
  enabled: boolean;
  hasActiveScreen: boolean;
  motionlessDurationMs: number;
  dirtyRatioBp: number;
  configuredMaxFps: number;
  configuredMaxBitrateBps: number;
  occludedWithoutPeers?: boolean;
  staticFpsOverride?: number;
  staticBitrateRatioOverride?: number;
  degradationPolicyOverride?: 'auto' | 'maintain-framerate' | 'maintain-resolution' | 'balanced';
  svcModeOverride?: 'auto' | 'L1T3' | 'L1T2' | 'off';
  contentHintOverride?: 'auto' | 'motion' | 'detail' | 'text';
}): PerceptualShapingDecision {
  const baseFps = Math.max(15, Math.min(240, Math.round(params.configuredMaxFps || 60)));
  const baseBitrate = Math.max(500_000, Math.round(params.configuredMaxBitrateBps || DEFAULT_SCREEN_MAX_BITRATE_BPS));
  const autoDegradation: RTCDegradationPreference =
    baseFps >= 120 ? 'maintain-framerate' : baseFps >= 60 ? 'balanced' : 'maintain-resolution';
  const resolvedDegradation: RTCDegradationPreference =
    params.degradationPolicyOverride && params.degradationPolicyOverride !== 'auto'
      ? params.degradationPolicyOverride
      : autoDegradation;
  const autoSvc = baseFps >= 60 ? 'L1T3' : baseFps >= 30 ? 'L1T2' : null;
  const resolvedSvc: string | null =
    params.svcModeOverride === 'off'
      ? null
      : params.svcModeOverride === 'L1T3' || params.svcModeOverride === 'L1T2'
        ? params.svcModeOverride
        : autoSvc;
  const resolvedHint: 'motion' | 'detail' =
    params.contentHintOverride === 'detail' || params.contentHintOverride === 'text'
      ? 'detail'
      : params.contentHintOverride === 'motion'
        ? 'motion'
        : baseFps >= 60
          ? 'motion'
          : 'detail';

  if (!params.hasActiveScreen) {
    return {
      mode: 'idle',
      maxFramerate: baseFps,
      maxBitrate: baseBitrate,
      scaleResolutionDownBy: 1.0,
      degradationPreference: resolvedDegradation,
      scalabilityMode: resolvedSvc,
      contentHint: resolvedHint,
      estimatedSavingsPct: 0,
    };
  }

  if (params.enabled && params.occludedWithoutPeers) {
    const ecoBitrate = Math.max(300_000, Math.round(baseBitrate * 0.15));
    return {
      mode: 'occluded-eco',
      maxFramerate: 5,
      maxBitrate: ecoBitrate,
      scaleResolutionDownBy: 1.0,
      degradationPreference: 'maintain-resolution',
      scalabilityMode: null,
      contentHint: 'detail',
      estimatedSavingsPct: Number((((baseBitrate - ecoBitrate) / baseBitrate) * 100).toFixed(1)),
    };
  }

  const isStaticReading =
    params.enabled &&
    params.dirtyRatioBp <= PERCEPTUAL_MOTION_DIRTY_THRESHOLD_BP &&
    params.motionlessDurationMs >= PERCEPTUAL_STATIC_HOLD_MS;

  if (isStaticReading) {
    const ratio =
      typeof params.staticBitrateRatioOverride === 'number' && Number.isFinite(params.staticBitrateRatioOverride)
        ? Math.max(0.15, Math.min(0.9, params.staticBitrateRatioOverride))
        : PERCEPTUAL_STATIC_BITRATE_RATIO;
    const targetStaticFps =
      typeof params.staticFpsOverride === 'number' && Number.isFinite(params.staticFpsOverride)
        ? Math.max(2, Math.min(60, Math.round(params.staticFpsOverride)))
        : PERCEPTUAL_STATIC_FPS;
    const staticBitrate = Math.max(450_000, Math.round(baseBitrate * ratio));
    const staticFps = Math.min(baseFps, targetStaticFps);
    return {
      mode: 'static-saver',
      maxFramerate: staticFps,
      maxBitrate: staticBitrate,
      scaleResolutionDownBy: 1.0,
      degradationPreference: 'maintain-resolution',
      scalabilityMode: null,
      contentHint: 'detail',
      estimatedSavingsPct: Number((((baseBitrate - staticBitrate) / baseBitrate) * 100).toFixed(1)),
    };
  }

  return {
    mode: 'full-motion',
    maxFramerate: baseFps,
    maxBitrate: baseBitrate,
    scaleResolutionDownBy: 1.0,
    degradationPreference: resolvedDegradation,
    scalabilityMode: resolvedSvc,
    contentHint: resolvedHint,
    estimatedSavingsPct: 0,
  };
}

export class PerceptualVideoOptimizer {
  private enabled = true;
  private screenStream: MediaStream | null = null;
  private mode: PerceptualOptimizerMode = 'idle';
  private dirtyRatioBp = 10_000;
  private motionlessSinceMs: number | null = null;
  private staticTransitions = 0;
  private motionRestorations = 0;
  private averageQp: number | null = null;
  private configuredMaxBitrateBps = DEFAULT_SCREEN_MAX_BITRATE_BPS;
  private configuredMaxFps = 60;
  private staticFpsOverride?: number;
  private staticBitrateRatioOverride?: number;
  private degradationPolicyOverride?: 'auto' | 'maintain-framerate' | 'maintain-resolution' | 'balanced';
  private svcModeOverride?: 'auto' | 'L1T3' | 'L1T2' | 'off';
  private contentHintOverride?: 'auto' | 'motion' | 'detail' | 'text';
  private staticHoldTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private visibilityCleanup: (() => void) | null = null;
  private readonly onShapingChange: () => void;
  private readonly hasActiveRemotePeers: () => boolean;
  private disposed = false;

  constructor(callbacks: { onShapingChange: () => void; hasActiveRemotePeers: () => boolean }) {
    this.onShapingChange = callbacks.onShapingChange;
    this.hasActiveRemotePeers = callbacks.hasActiveRemotePeers;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVis = () => {
        if (this.disposed) return;
        this.handleDocumentVisibilityChange();
      };
      document.addEventListener('visibilitychange', onVis);
      this.visibilityCleanup = () => {
        try {
          document.removeEventListener('visibilitychange', onVis);
        } catch {
          /* ignore */
        }
      };
    }
  }

  private nowMs(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  private isDocumentHidden(): boolean {
    return typeof document !== 'undefined' && Boolean(document.hidden);
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    this.evaluateAndNotify();
  }

  updateStudioShapingOverrides(overrides: {
    enabled?: boolean;
    staticFps?: number;
    staticBitrateRatio?: number;
    degradationPolicy?: 'auto' | 'maintain-framerate' | 'maintain-resolution' | 'balanced';
    svcMode?: 'auto' | 'L1T3' | 'L1T2' | 'off';
    contentHint?: 'auto' | 'motion' | 'detail' | 'text';
  }): void {
    if (typeof overrides.enabled === 'boolean') {
      this.enabled = overrides.enabled;
    }
    if (overrides.staticFps !== undefined) this.staticFpsOverride = overrides.staticFps;
    if (overrides.staticBitrateRatio !== undefined) this.staticBitrateRatioOverride = overrides.staticBitrateRatio;
    if (overrides.degradationPolicy !== undefined) this.degradationPolicyOverride = overrides.degradationPolicy;
    if (overrides.svcMode !== undefined) this.svcModeOverride = overrides.svcMode;
    if (overrides.contentHint !== undefined) this.contentHintOverride = overrides.contentHint;
    this.evaluateAndNotify();
  }

  updateConfiguredTargets(maxFps: number, maxBitrateBps: number): void {
    this.configuredMaxFps = Math.max(15, Math.min(240, Math.round(maxFps || 60)));
    this.configuredMaxBitrateBps = Math.max(500_000, Math.round(maxBitrateBps || DEFAULT_SCREEN_MAX_BITRATE_BPS));
    this.publishGlobalStats(false);
  }

  attachScreenStream(stream: MediaStream | null): void {
    if (this.screenStream === stream) return;
    this.clearStaticHoldTimer();
    this.screenStream = stream;
    this.motionlessSinceMs = null;
    this.dirtyRatioBp = 10_000;

    if (!stream) {
      this.mode = 'idle';
      this.publishGlobalStats(true);
      return;
    }

    this.mode = 'full-motion';
    const existingSample = getLatestCaptureActivityForStream(stream.id);
    if (existingSample) {
      this.ingestFrameActivity({
        dirtyRatioBp: existingSample.dirtyRatioBp,
        tsMs: existingSample.tsMs,
      });
    }
    this.publishGlobalStats(true);
  }

  noteEncoderQpSample(dQpSum: number, dFramesEncoded: number): void {
    if (dFramesEncoded > 0 && dQpSum >= 0 && Number.isFinite(dQpSum)) {
      this.averageQp = Number((dQpSum / dFramesEncoded).toFixed(1));
    }
  }

  isDemandDrivenStaticHold(): boolean {
    if (!this.screenStream) return false;
    const tagged = this.screenStream as TaggedNativeMediaStream;
    const nativeClient = tagged.__nt98NativeCaptureClient;
    if (nativeClient && nativeClient.active) {
      return nativeClient.getTelemetry().staticDurationMs > 350;
    }
    return this.mode === 'static-saver' && this.dirtyRatioBp === 0;
  }

  ingestFrameActivity(sample: {
    dirtyRatioBp: number;
    tsMs?: number;
    external?: boolean;
  }): void {
    if (this.disposed || !this.screenStream) return;
    const now = typeof sample.tsMs === 'number' && Number.isFinite(sample.tsMs) ? sample.tsMs : this.nowMs();
    const cleanBp = Math.max(0, Math.min(10_000, Math.round(sample.dirtyRatioBp)));
    this.dirtyRatioBp = cleanBp;

    if (cleanBp > PERCEPTUAL_MOTION_DIRTY_THRESHOLD_BP) {
      this.clearStaticHoldTimer();
      this.motionlessSinceMs = null;
      if (this.mode === 'static-saver' || this.mode === 'occluded-eco') {
        this.motionRestorations += 1;
        this.mode = 'full-motion';
        this.publishGlobalStats(true);
        this.onShapingChange();
        return;
      }
      if (this.mode !== 'full-motion') {
        this.mode = 'full-motion';
        this.publishGlobalStats(true);
      }
      return;
    }

    if (this.motionlessSinceMs === null) {
      this.motionlessSinceMs = now;
      this.armStaticHoldTimer(PERCEPTUAL_STATIC_HOLD_MS + 10);
    }
    this.evaluateAndNotify(now);
  }

  computeShaping(targetFps?: number, baseMaxBitrateBps?: number): PerceptualShapingDecision {
    if (typeof targetFps === 'number' && targetFps > 0) {
      this.configuredMaxFps = Math.max(15, Math.min(240, Math.round(targetFps)));
    }
    if (typeof baseMaxBitrateBps === 'number' && baseMaxBitrateBps > 0) {
      this.configuredMaxBitrateBps = Math.max(500_000, Math.round(baseMaxBitrateBps));
    }
    const now = this.nowMs();
    const motionlessMs =
      this.motionlessSinceMs !== null ? Math.max(0, Math.round(now - this.motionlessSinceMs)) : 0;
    const occludedWithoutPeers = this.isDocumentHidden() && !this.hasActiveRemotePeers();

    return computePerceptualShapingDecision({
      enabled: this.enabled,
      hasActiveScreen: this.screenStream !== null,
      motionlessDurationMs: motionlessMs,
      dirtyRatioBp: this.dirtyRatioBp,
      configuredMaxFps: this.configuredMaxFps,
      configuredMaxBitrateBps: this.configuredMaxBitrateBps,
      occludedWithoutPeers,
      staticFpsOverride: this.staticFpsOverride,
      staticBitrateRatioOverride: this.staticBitrateRatioOverride,
      degradationPolicyOverride: this.degradationPolicyOverride,
      svcModeOverride: this.svcModeOverride,
      contentHintOverride: this.contentHintOverride,
    });
  }

  getStats(): PerceptualVideoOptimizerStats {
    const now = this.nowMs();
    const motionlessDurationMs =
      this.motionlessSinceMs !== null ? Math.max(0, Math.round(now - this.motionlessSinceMs)) : 0;
    const decision = this.computeShaping();
    return {
      enabled: this.enabled,
      mode: decision.mode,
      dirtyRatioBp: this.screenStream ? this.dirtyRatioBp : 0,
      motionlessDurationMs: this.screenStream ? motionlessDurationMs : 0,
      configuredMaxBitrateBps: this.configuredMaxBitrateBps,
      effectiveMaxBitrateBps: decision.maxBitrate,
      configuredMaxFps: this.configuredMaxFps,
      effectiveMaxFps: decision.maxFramerate,
      scaleResolutionDownBy: decision.scaleResolutionDownBy,
      degradationPreference: decision.degradationPreference,
      scalabilityMode: decision.scalabilityMode,
      estimatedSavingsPct: decision.estimatedSavingsPct,
      staticTransitions: this.staticTransitions,
      motionRestorations: this.motionRestorations,
      averageQp: this.averageQp,
      ecoLowRamActive: isEcoLowRamEnvironment(),
      documentHidden: this.isDocumentHidden(),
    };
  }

  private armStaticHoldTimer(delayMs: number): void {
    this.clearStaticHoldTimer();
    this.staticHoldTimer = globalThis.setTimeout(() => {
      this.staticHoldTimer = null;
      this.evaluateAndNotify();
    }, Math.max(10, delayMs));
    (this.staticHoldTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private clearStaticHoldTimer(): void {
    if (this.staticHoldTimer !== null) {
      globalThis.clearTimeout(this.staticHoldTimer);
      this.staticHoldTimer = null;
    }
  }

  private evaluateAndNotify(nowOverride?: number): void {
    if (this.disposed) return;
    const now = nowOverride ?? this.nowMs();
    const motionlessMs =
      this.motionlessSinceMs !== null ? Math.max(0, Math.round(now - this.motionlessSinceMs)) : 0;
    const decision = computePerceptualShapingDecision({
      enabled: this.enabled,
      hasActiveScreen: this.screenStream !== null,
      motionlessDurationMs: motionlessMs,
      dirtyRatioBp: this.dirtyRatioBp,
      configuredMaxFps: this.configuredMaxFps,
      configuredMaxBitrateBps: this.configuredMaxBitrateBps,
      occludedWithoutPeers: this.isDocumentHidden() && !this.hasActiveRemotePeers(),
      staticFpsOverride: this.staticFpsOverride,
      staticBitrateRatioOverride: this.staticBitrateRatioOverride,
      degradationPolicyOverride: this.degradationPolicyOverride,
      svcModeOverride: this.svcModeOverride,
      contentHintOverride: this.contentHintOverride,
    });
    if (decision.mode !== this.mode) {
      const prevMode = this.mode;
      this.mode = decision.mode;
      if (decision.mode === 'static-saver') {
        this.staticTransitions += 1;
      } else if (prevMode === 'static-saver' && decision.mode === 'full-motion') {
        this.motionRestorations += 1;
      }
      this.publishGlobalStats(true);
      this.onShapingChange();
      return;
    }
    this.publishGlobalStats(false);
  }

  private handleDocumentVisibilityChange(): void {
    this.evaluateAndNotify();
  }

  private publishGlobalStats(emitEvent: boolean): void {
    if (typeof globalThis === 'undefined') return;
    const snap = this.getStats();
    const enriched = {
      ...snap,
      staticFrameEcoActive: snap.mode === 'static-saver' || snap.mode === 'occluded-eco',
      savedBitratePct: snap.estimatedSavingsPct,
      bitrateReductionPct: snap.estimatedSavingsPct,
    };
    const getterOrObj = Object.assign(() => enriched, enriched);
    (
      globalThis as unknown as {
        __NT98_PERCEPTUAL_OPTIMIZER_STATS__?: unknown;
      }
    ).__NT98_PERCEPTUAL_OPTIMIZER_STATS__ = getterOrObj;

    if (emitEvent && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
      if (typeof Ctor === 'function') {
        try {
          window.dispatchEvent(new Ctor(PERCEPTUAL_OPTIMIZER_STATS_EVENT, { detail: enriched }));
        } catch {
          /* ignore */
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearStaticHoldTimer();
    this.visibilityCleanup?.();
    this.visibilityCleanup = null;
    this.screenStream = null;
  }
}

export interface ZeroFrameWatchdogSample {
  connected?: boolean;
  senderTrackLive?: boolean;
  senderTrackEnabled?: boolean;
  framesEncoded?: number | null;
  bytesReceived?: number | null;
  framesDecoded?: number | null;
}

export interface ZeroFrameWatchdogStrikes {
  tx: number;
  rx: number;
}

export interface ZeroFrameWatchdogDecision {
  stalled: boolean;
  reason: 'none' | 'outbound' | 'inbound';
  strikes: number;
  txStrikes: number;
  rxStrikes: number;
}

/**
 * Pure zero-frame encoder/decoder stall detector (evaluated every 2000 ms while connected):
 *  - Outbound stall: `framesEncoded` delta == 0 for 3 consecutive samples while sender track is live+enabled & connected
 *  - Inbound stall: `framesDecoded` delta == 0 while `bytesReceived` delta > 0 for 3 consecutive samples & connected
 */
export function evaluateZeroFrameWatchdog(
  prevSample: ZeroFrameWatchdogSample | null | undefined,
  nextSample: ZeroFrameWatchdogSample | null | undefined,
  strikes: number | Partial<ZeroFrameWatchdogStrikes & ZeroFrameWatchdogDecision> = 0,
): ZeroFrameWatchdogDecision {
  if (!prevSample || !nextSample || nextSample.connected === false || prevSample.connected === false) {
    return { stalled: false, reason: 'none', strikes: 0, txStrikes: 0, rxStrikes: 0 };
  }

  const prevTx =
    typeof strikes === 'number'
      ? Math.max(0, strikes)
      : Math.max(0, Number(strikes?.txStrikes ?? strikes?.tx ?? 0));
  const prevRx =
    typeof strikes === 'number'
      ? Math.max(0, strikes)
      : Math.max(0, Number(strikes?.rxStrikes ?? strikes?.rx ?? 0));

  const nextExt = nextSample as ZeroFrameWatchdogSample & {
    trackLive?: boolean;
    trackEnabled?: boolean;
    senderLive?: boolean;
    senderEnabled?: boolean;
  };
  const prevExt = prevSample as ZeroFrameWatchdogSample & {
    trackLive?: boolean;
    trackEnabled?: boolean;
    senderLive?: boolean;
    senderEnabled?: boolean;
  };

  const nextTxLive = Boolean(nextExt.senderTrackLive ?? nextExt.trackLive ?? nextExt.senderLive);
  const nextTxEnabled = (nextExt.senderTrackEnabled ?? nextExt.trackEnabled ?? nextExt.senderEnabled) !== false;
  const prevTxWasInactive =
    (prevExt.senderTrackLive ?? prevExt.trackLive ?? prevExt.senderLive) === false ||
    (prevExt.senderTrackEnabled ?? prevExt.trackEnabled ?? prevExt.senderEnabled) === false;

  let txStrikes = 0;
  if (
    nextTxLive &&
    nextTxEnabled &&
    !prevTxWasInactive &&
    typeof prevSample.framesEncoded === 'number' &&
    Number.isFinite(prevSample.framesEncoded) &&
    typeof nextSample.framesEncoded === 'number' &&
    Number.isFinite(nextSample.framesEncoded)
  ) {
    const dEncoded = nextSample.framesEncoded - prevSample.framesEncoded;
    txStrikes = dEncoded <= 0 ? prevTx + 1 : 0;
  }

  let rxStrikes = 0;
  if (
    typeof prevSample.framesDecoded === 'number' &&
    Number.isFinite(prevSample.framesDecoded) &&
    typeof nextSample.framesDecoded === 'number' &&
    Number.isFinite(nextSample.framesDecoded) &&
    typeof prevSample.bytesReceived === 'number' &&
    Number.isFinite(prevSample.bytesReceived) &&
    typeof nextSample.bytesReceived === 'number' &&
    Number.isFinite(nextSample.bytesReceived)
  ) {
    const dBytes = nextSample.bytesReceived - prevSample.bytesReceived;
    const dDecoded = nextSample.framesDecoded - prevSample.framesDecoded;
    if (dBytes > 0 && dDecoded <= 0) {
      rxStrikes = prevRx + 1;
    } else {
      rxStrikes = 0;
    }
  }

  const maxStrikes = Math.max(txStrikes, rxStrikes);
  const txStalled = txStrikes >= ZERO_FRAME_WATCHDOG_STRIKE_LIMIT;
  const rxStalled = rxStrikes >= ZERO_FRAME_WATCHDOG_STRIKE_LIMIT;
  const reason: 'none' | 'outbound' | 'inbound' = txStalled ? 'outbound' : rxStalled ? 'inbound' : 'none';
  return {
    stalled: txStalled || rxStalled,
    reason,
    strikes: maxStrikes,
    txStrikes,
    rxStrikes,
  };
}

export function isWebRtcSupported(): boolean {
  return typeof RTCPeerConnection !== 'undefined';
}

export function isScriptTransformSupported(): boolean {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpReceiver === 'undefined') return false;
  const g = globalThis as unknown as { RTCRtpScriptTransform?: unknown };
  return (
    typeof g.RTCRtpScriptTransform === 'function' &&
    typeof Worker === 'function' &&
    typeof Blob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

export function isCreateEncodedStreamsSupported(): boolean {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpReceiver === 'undefined') return false;
  const senderProto = RTCRtpSender.prototype as unknown as {
    createEncodedStreams?: () => unknown;
  };
  const receiverProto = RTCRtpReceiver.prototype as unknown as {
    createEncodedStreams?: () => unknown;
  };
  return (
    typeof senderProto?.createEncodedStreams === 'function' &&
    typeof receiverProto?.createEncodedStreams === 'function' &&
    typeof TransformStream !== 'undefined'
  );
}

export function isEncodedTransformSupported(): boolean {
  return isScriptTransformSupported() || isCreateEncodedStreamsSupported();
}

const SFRAME_SCRIPT_TRANSFORM_WORKER_SRC = `
'use strict';
const SFRAME_RING_SIZE = 3;
const SFRAME_EPOCH_GRACE_MS = 2500;
const SFRAME_SENDER_EPOCH_GRACE_MS = 250;
const SFRAME_CIPHER_AES_128_GCM = 0x0003;
const SFRAME_REPLAY_WINDOW = 4096n;
const SFRAME_REPLAY_MASK = (1n << SFRAME_REPLAY_WINDOW) - 1n;
const te = new TextEncoder();

function be64(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function concat2(a, b) {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function composeMlsKid(leaf, epoch) {
  return ((BigInt(leaf >>> 0) << 8n) | (BigInt(epoch) & 0xffn));
}

function decomposeMlsKid(kid) {
  return {
    senderLeaf: Number((kid >> 8n) & 0xffffffffn),
    epochLow8: Number(kid & 0xffn),
  };
}

function minU64Len(v) {
  if (v <= 0xffn) return 1;
  if (v <= 0xffffn) return 2;
  if (v <= 0xffffffn) return 3;
  if (v <= 0xffffffffn) return 4;
  if (v <= 0xffffffffffn) return 5;
  if (v <= 0xffffffffffffn) return 6;
  if (v <= 0xffffffffffffffn) return 7;
  return 8;
}

function encodeRfc9605Header(kid, ctr) {
  const xBit = kid <= 7n ? 0 : 0x80;
  const kidLen = kid <= 7n ? 0 : minU64Len(kid);
  const kBits = kid <= 7n ? Number(kid) : kidLen - 1;
  const yBit = ctr <= 7n ? 0 : 0x08;
  const ctrLen = ctr <= 7n ? 0 : minU64Len(ctr);
  const cBits = ctr <= 7n ? Number(ctr) : ctrLen - 1;
  const out = new Uint8Array(1 + kidLen + ctrLen);
  out[0] = xBit | (kBits << 4) | yBit | cBits;
  let off = 1;
  for (let i = kidLen - 1; i >= 0; i--) out[off++] = Number((kid >> BigInt(i * 8)) & 0xffn);
  for (let i = ctrLen - 1; i >= 0; i--) out[off++] = Number((ctr >> BigInt(i * 8)) & 0xffn);
  return out;
}

function decodeRfc9605Header(buf) {
  if (buf.byteLength < 1) throw new Error('short sframe');
  const cfg = buf[0];
  const x = (cfg & 0x80) !== 0;
  const k = (cfg >> 4) & 0x07;
  const y = (cfg & 0x08) !== 0;
  const c = cfg & 0x07;
  const kidLen = x ? k + 1 : 0;
  const ctrLen = y ? c + 1 : 0;
  const headerLen = 1 + kidLen + ctrLen;
  if (buf.byteLength < headerLen) throw new Error('truncated sframe');
  let kid = x ? 0n : BigInt(k);
  let off = 1;
  for (let i = 0; i < kidLen; i++) kid = (kid << 8n) | BigInt(buf[off++]);
  let ctr = y ? 0n : BigInt(c);
  for (let i = 0; i < ctrLen; i++) ctr = (ctr << 8n) | BigInt(buf[off++]);
  return { kid, ctr, headerLen };
}

function computeRfc9605Nonce(salt, ctr) {
  const iv = new Uint8Array(12);
  iv.set(salt.subarray(0, 12), 0);
  const cb = be64(ctr);
  for (let i = 0; i < 8; i++) iv[4 + i] ^= cb[i];
  return iv;
}

async function deriveKeySalt(sframeBase, kid) {
  const prefix = te.encode('SFrame 1.0');
  const saltInfo = new Uint8Array(prefix.byteLength + 2 + 8);
  saltInfo.set(prefix, 0);
  saltInfo[prefix.byteLength] = (SFRAME_CIPHER_AES_128_GCM >> 8) & 0xff;
  saltInfo[prefix.byteLength + 1] = SFRAME_CIPHER_AES_128_GCM & 0xff;
  saltInfo.set(be64(kid), prefix.byteLength + 2);
  const hkdfKey = await crypto.subtle.importKey('raw', sframeBase, 'HKDF', false, ['deriveBits']);
  const [keyBits, saltBits] = await Promise.all([
    crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: saltInfo, info: te.encode('SFrame 1.0 Secret key') }, hkdfKey, 128),
    crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: saltInfo, info: te.encode('SFrame 1.0 Secret salt') }, hkdfKey, 96),
  ]);
  const key = await crypto.subtle.importKey('raw', keyBits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { key, salt: new Uint8Array(saltBits) };
}

function findStartCode(buf, from) {
  const lim = buf.byteLength - 3;
  for (let i = Math.max(0, from); i <= lim; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    if (buf[i + 2] === 1) return { offset: i, length: 3 };
    if (buf[i + 2] === 0 && i + 3 < buf.byteLength && buf[i + 3] === 1) return { offset: i, length: 4 };
  }
  return null;
}

function validHevcHdr(b0, b1) {
  if ((b0 & 0x80) !== 0) return false;
  const layerId = ((b0 & 0x01) << 5) | ((b1 >> 3) & 0x1f);
  const tid = b1 & 0x07;
  return layerId === 0 && tid >= 1 && tid <= 7;
}

function likelyHevcHdr(b0, b1) {
  if (!validHevcHdr(b0, b1)) return false;
  const ht = (b0 >> 1) & 0x3f;
  const at = b0 & 0x1f;
  if (at === 0 || at === 2) return true;
  if (ht >= 32 && ht <= 40 && (b0 & 0x60) === 0x40) return true;
  if (ht >= 16 && ht <= 21 && (b0 & 0x60) === 0x20 && (at === 6 || at === 10 || at === 11)) return true;
  return false;
}

function trailingZeros(buf) {
  const n = buf.byteLength;
  if (n >= 2 && buf[n - 1] === 0 && buf[n - 2] === 0) return 2;
  if (n >= 1 && buf[n - 1] === 0) return 1;
  return 0;
}

function escapeAnnexB(src, initZ) {
  let extra = 0;
  let z = initZ;
  for (let i = 0; i < src.byteLength; i++) {
    const b = src[i];
    if (z === 2 && b <= 0x03) { extra++; z = 0; }
    z = b === 0 ? (z < 2 ? z + 1 : 2) : 0;
  }
  if (extra === 0 && initZ === 0) return src;
  const out = new Uint8Array(src.byteLength + extra);
  let w = 0;
  z = initZ;
  for (let i = 0; i < src.byteLength; i++) {
    const b = src[i];
    if (z === 2 && b <= 0x03) { out[w++] = 0x03; z = 0; }
    out[w++] = b;
    z = b === 0 ? (z < 2 ? z + 1 : 2) : 0;
  }
  return out;
}

function unescapeAnnexB(esc, initZ) {
  let rem = 0;
  let z = initZ;
  for (let i = 0; i < esc.byteLength; i++) {
    const b = esc[i];
    if (z === 2 && b === 0x03 && i + 1 < esc.byteLength && esc[i + 1] <= 0x03) { rem++; z = 0; continue; }
    z = b === 0 ? (z < 2 ? z + 1 : 2) : 0;
  }
  if (rem === 0) return esc;
  const out = new Uint8Array(esc.byteLength - rem);
  let w = 0;
  z = initZ;
  for (let i = 0; i < esc.byteLength; i++) {
    const b = esc[i];
    if (z === 2 && b === 0x03 && i + 1 < esc.byteLength && esc[i + 1] <= 0x03) { z = 0; continue; }
    out[w++] = b;
    z = b === 0 ? (z < 2 ? z + 1 : 2) : 0;
  }
  return out;
}

function hasExplicitAnnexBSig(raw) {
  const len = raw.byteLength;
  if (len < 4 || raw[0] !== 0 || raw[1] !== 0) return false;
  if (len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a) return false;
  let ni = -1;
  if (raw[2] === 0 && raw[3] === 1 && len >= 5) ni = 4;
  else if (raw[2] === 1 && len >= 4) ni = 3;
  if (ni < 0) return false;
  const b0 = raw[ni];
  if ((b0 & 0x80) !== 0) return false;
  const ht = b0 & 0x1f;
  if (ht === 1 || ht === 5 || ht === 6 || ht === 7 || ht === 8 || ht === 9) return true;
  if (ni + 1 < len && likelyHevcHdr(b0, raw[ni + 1])) return true;
  return false;
}

function isAnnexBVideo(raw, mime) {
  const m = String(mime || '').trim().toLowerCase();
  if (m === 'video/h264' || m === 'video/hevc' || m === 'video/h265') return true;
  if (hasExplicitAnnexBSig(raw)) return true;
  if (m === 'video/vp8' || m === 'video/vp9' || m === 'video/av1') return false;
  const len = raw.byteLength;
  if (len < 4 || raw[0] !== 0 || raw[1] !== 0) return false;
  if (len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a) return false;
  const sc = findStartCode(raw, 0);
  return Boolean(sc && sc.offset === 0);
}

function buildCanonicalSframeAad(unenc, rfcHdr, isAnnexB) {
  if (isAnnexB && unenc.byteLength >= 4) {
    return concat2(unenc.subarray(unenc.byteLength - 4), rfcHdr);
  }
  return concat2(unenc, rfcHdr);
}

function encodeAv1Leb128(value) {
  let v = Math.max(0, Math.floor(value)) >>> 0;
  const bytes = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0 && bytes.length < 8);
  return new Uint8Array(bytes);
}

function locateAv1TargetObu(raw) {
  const len = raw.byteLength;
  let pos = 0;
  let lastTileGroup = null;
  while (pos < len) {
    const h = raw[pos];
    if ((h & 0x80) !== 0) return lastTileGroup;
    const ot = (h >> 3) & 0x0f;
    const ext = (h & 0x04) !== 0;
    const sz = (h & 0x02) !== 0;
    const hb = 1 + (ext ? 1 : 0);
    if (pos + hb > len) return lastTileGroup;
    let lb = 0;
    let ps = 0;
    if (sz) {
      let mult = 1;
      let term = false;
      for (let i = 0; i < 8 && pos + hb + i < len; i++) {
        const b = raw[pos + hb + i];
        ps += (b & 0x7f) * mult;
        mult *= 128;
        lb++;
        if ((b & 0x80) === 0) { term = true; break; }
      }
      if (!term) return lastTileGroup;
    }
    if (ot === 6) {
      return { obuPos: pos, hdrBytes: hb, hasSize: sz, lebBytes: lb };
    }
    if (ot === 4) {
      lastTileGroup = { obuPos: pos, hdrBytes: hb, hasSize: sz, lebBytes: lb };
    }
    if (!sz) break;
    const next = pos + hb + lb + ps;
    if (next <= pos || next >= len) break;
    pos = next;
  }
  return lastTileGroup;
}

function parseVp9HdrLen(raw, isKey) {
  const len = raw.byteLength;
  const fb = isKey ? 12 : 3;
  if (len <= 2) return Math.max(1, len - 1);
  let bitPos = 0;
  const totalBits = len * 8;
  const rb = (n) => {
    if (bitPos + n > totalBits) { bitPos = totalBits + 1; return -1; }
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v << 1) | ((raw[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return v;
  };
  const skipCC = (p) => {
    if (p >= 2 && rb(1) < 0) return false;
    const cs = rb(3);
    if (cs < 0) return false;
    if (cs !== 7) {
      if (rb(1) < 0) return false;
      if ((p === 1 || p === 3) && rb(3) < 0) return false;
    } else if ((p === 1 || p === 3) && rb(1) < 0) return false;
    return true;
  };
  const skipRS = () => {
    const d = rb(1);
    if (d < 0) return false;
    if (d === 1 && rb(32) < 0) return false;
    return true;
  };
  if (rb(2) !== 2) return len > fb ? fb : Math.max(1, len - 1);
  const pl = rb(1);
  const ph = rb(1);
  const prof = (ph << 1) | pl;
  if (prof === 3 && rb(1) < 0) return len > fb ? fb : Math.max(1, len - 1);
  if (rb(1) === 1) {
    rb(3);
    const b = Math.ceil(bitPos / 8);
    return len > b ? Math.max(1, b) : Math.max(1, len - 1);
  }
  const ft = rb(1);
  const sf = rb(1);
  const er = rb(1);
  if (er < 0) return len > fb ? fb : Math.max(1, len - 1);
  if (ft === 0) {
    if (rb(24) !== 0x498342) return len > fb ? fb : Math.max(1, len - 1);
    if (!skipCC(prof) || rb(32) < 0 || !skipRS()) return len > fb ? fb : Math.max(1, len - 1);
  } else {
    const io = sf === 0 ? rb(1) : 0;
    if (er === 0 && rb(2) < 0) return len > fb ? fb : Math.max(1, len - 1);
    if (io === 1) {
      if (rb(24) !== 0x498342) return len > fb ? fb : Math.max(1, len - 1);
      if (prof > 0 && !skipCC(prof)) return len > fb ? fb : Math.max(1, len - 1);
      if (rb(8) < 0 || rb(32) < 0 || !skipRS()) return len > fb ? fb : Math.max(1, len - 1);
    } else {
      if (rb(8) < 0 || rb(12) < 0) return len > fb ? fb : Math.max(1, len - 1);
      let found = false;
      for (let i = 0; i < 3; i++) {
        const f = rb(1);
        if (f < 0) return len > fb ? fb : Math.max(1, len - 1);
        if (f === 1) { found = true; break; }
      }
      if (!found && rb(32) < 0) return len > fb ? fb : Math.max(1, len - 1);
      if (!skipRS()) return len > fb ? fb : Math.max(1, len - 1);
    }
  }
  if (bitPos > totalBits) return len > fb ? fb : Math.max(1, len - 1);
  const bytes = Math.max(1, Math.ceil(bitPos / 8));
  return len > bytes ? bytes : Math.max(1, len - 1);
}

function computeHdrLen(raw, isKey, codecMime) {
  const len = raw.byteLength;
  if (len <= 1) return len;
  const rawMime = String(codecMime || '').trim().toLowerCase();
  const mime =
    rawMime !== 'video/h264' &&
    rawMime !== 'video/hevc' &&
    rawMime !== 'video/h265' &&
    hasExplicitAnnexBSig(raw)
      ? ''
      : rawMime;
  if (mime === 'video/vp8') {
    const t = (raw[0] & 0x01) === 0 ? 10 : 1;
    return len > t ? t : Math.max(1, len - 1);
  }
  if (mime === 'video/vp9') {
    return parseVp9HdrLen(raw, isKey);
  }
  if (mime === 'video/av1') {
    const loc = locateAv1TargetObu(raw);
    if (loc) {
      const t = loc.obuPos + loc.hdrBytes + loc.lebBytes + 2;
      return len > t ? t : Math.max(1, len - 1);
    }
    const ft = isKey ? 32 : 8;
    return len > ft ? ft : Math.max(1, len - 1);
  }
  const vp8Magic = len >= 6 && (raw[0] & 0x01) === 0 && raw[3] === 0x9d && raw[4] === 0x01 && raw[5] === 0x2a;
  const fsc = !vp8Magic && raw[0] === 0 && raw[1] === 0 ? findStartCode(raw, 0) : null;
  if (fsc && fsc.offset === 0 && (mime === '' || mime === 'video/h264' || mime === 'video/hevc' || mime === 'video/h265')) {
    const fn = fsc.length;
    const hevc = mime === 'video/hevc' || mime === 'video/h265' || (mime === '' && fn + 1 < len && likelyHevcHdr(raw[fn], raw[fn + 1]));
    let sc = fsc;
    while (sc) {
      const ni = sc.offset + sc.length;
      if (ni >= len) break;
      if (hevc) {
        if (((raw[ni] >> 1) & 0x3f) < 32) return Math.min(len, ni + 4);
      } else {
        const ht = raw[ni] & 0x1f;
        if (ht >= 1 && ht <= 5) return Math.min(len, ni + 4);
      }
      sc = findStartCode(raw, ni + 1);
    }
    if (mime === '' && !hevc) {
      let hsc = fsc;
      while (hsc) {
        const ni = hsc.offset + hsc.length;
        if (ni + 1 >= len) break;
        if (((raw[ni] >> 1) & 0x3f) < 32 && validHevcHdr(raw[ni], raw[ni + 1])) return Math.min(len, ni + 4);
        hsc = findStartCode(raw, ni + 1);
      }
    }
    return len;
  }
  const dt = isKey ? 32 : 8;
  return len > dt ? dt : Math.max(1, len - 1);
}

const groups = new Map(); // groupId -> { newest, prevNewest, advancedAtMs, wireLeaf, bases: Map<epoch, { base, supersededAtMs }> }
const keyCache = new Map(); // groupId:epoch:kid -> Promise<{key, salt}>
const outboundCtrs = new Map(); // groupId:epoch:leaf -> bigint
const peers = new Map(); // sessionId -> { groupId, remoteKnown, remoteSupported, primaryVideoMime, ptMap, replay: Map, activeReported }
const diag = { videoEncIn: 0, videoEncOk: 0, videoDecIn: 0, videoDecOk: 0, videoDecAuthFail: 0, videoDecShort: 0 };

function reportDiag() {
  self.postMessage({ op: 'sframe-diag', diag: { ...diag } });
}

function getGroupKey(groupId, epoch, leaf) {
  const g = groups.get(groupId);
  const entry = g && g.bases.get(epoch);
  if (!entry) return null;
  const kid = composeMlsKid(leaf, epoch);
  const cid = groupId + ':' + epoch + ':' + kid.toString();
  let p = keyCache.get(cid);
  if (!p) {
    p = deriveKeySalt(entry.base, kid).catch((err) => { keyCache.delete(cid); throw err; });
    keyCache.set(cid, p);
    if (keyCache.size > 160) keyCache.delete(keyCache.keys().next().value);
  }
  return p;
}

function pruneGroup(groupId, now) {
  const g = groups.get(groupId);
  if (!g) return;
  for (const [e, ent] of [...g.bases.entries()]) {
    if (e <= g.newest - SFRAME_RING_SIZE || (ent.supersededAtMs !== null && now - ent.supersededAtMs > SFRAME_EPOCH_GRACE_MS)) {
      g.bases.delete(e);
    }
  }
}

function nextCtr(ctrKey) {
  let prev = outboundCtrs.get(ctrKey);
  if (prev === undefined) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    prev = BigInt(r[0]) << 16n;
  }
  const next = prev + 1n;
  outboundCtrs.set(ctrKey, next);
  return next;
}

function checkReplay(win, ctr) {
  if (win.highest === null) return true;
  if (ctr > win.highest) return true;
  const age = win.highest - ctr;
  if (age >= SFRAME_REPLAY_WINDOW) return false;
  return ((win.bitmap >> age) & 1n) === 0n;
}

function recordReplay(win, ctr) {
  if (win.highest === null) {
    win.highest = ctr;
    win.bitmap = 1n;
    return;
  }
  if (ctr > win.highest) {
    const shift = ctr - win.highest;
    win.bitmap = shift >= SFRAME_REPLAY_WINDOW ? 1n : (((win.bitmap << shift) | 1n) & SFRAME_REPLAY_MASK);
    win.highest = ctr;
    return;
  }
  win.bitmap |= 1n << (win.highest - ctr);
}

function resolveFrameMime(frame, peer) {
  if (typeof frame.getMetadata === 'function') {
    try {
      const m = frame.getMetadata();
      if (m && typeof m.mimeType === 'string' && m.mimeType) return m.mimeType.toLowerCase();
      if (m && typeof m.payloadType === 'number' && peer && peer.ptMap && peer.ptMap[m.payloadType]) {
        return peer.ptMap[m.payloadType];
      }
    } catch {}
  }
  return (peer && peer.primaryVideoMime) || '';
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.op === 'install-epoch') {
    const now = Date.now();
    let g = groups.get(msg.groupId);
    if (!g) {
      g = { newest: msg.epoch, prevNewest: -1, advancedAtMs: 0, wireLeaf: msg.wireLeaf >>> 0, bases: new Map() };
      groups.set(msg.groupId, g);
    }
    g.wireLeaf = msg.wireLeaf >>> 0;
    if (msg.epoch > g.newest) {
      if (g.newest >= 0 && g.bases.has(g.newest)) {
        g.prevNewest = g.newest;
        g.advancedAtMs = now;
      }
      for (const [e, ent] of g.bases.entries()) {
        if (e < msg.epoch && ent.supersededAtMs === null) ent.supersededAtMs = now;
      }
      g.newest = msg.epoch;
    }
    g.bases.set(msg.epoch, {
      base: new Uint8Array(msg.sframeBase),
      supersededAtMs: msg.epoch < g.newest ? now : null,
    });
    pruneGroup(msg.groupId, now);
    return;
  }
  if (msg.op === 'peer-state') {
    let p = peers.get(msg.sessionId);
    if (!p) {
      p = { groupId: msg.groupId, remoteKnown: false, remoteSupported: false, primaryVideoMime: '', ptMap: {}, replay: new Map(), activeReported: false };
      peers.set(msg.sessionId, p);
    }
    p.groupId = msg.groupId;
    p.remoteKnown = Boolean(msg.remoteSframeKnown);
    p.remoteSupported = Boolean(msg.remoteSframeSupported);
    if (typeof msg.primaryVideoMime === 'string') p.primaryVideoMime = msg.primaryVideoMime;
    if (msg.ptMap && typeof msg.ptMap === 'object') p.ptMap = msg.ptMap;
    return;
  }
  if (msg.op === 'remove-peer') {
    peers.delete(msg.sessionId);
  }
};

self.onrtctransform = (event) => {
  const transformer = event.transformer;
  const opts = transformer.options || {};
  const sessionId = String(opts.sessionId || '');
  const isVideo = opts.mediaKind === 'video';
  const isEncrypt = opts.direction === 'encrypt';

  const ts = new TransformStream({
    transform: async (frame, controller) => {
      try {
        if (!frame.data || frame.data.byteLength === 0) return;
        const peer = peers.get(sessionId);
        if (!peer || !peer.remoteKnown || !peer.remoteSupported) {
          return; // Fail closed: zero cleartext pass-through
        }
        const groupId = peer.groupId || String(opts.groupId || '');
        const now = Date.now();
        pruneGroup(groupId, now);
        const g = groups.get(groupId);
        if (!g || g.bases.size === 0) {
          self.postMessage({ op: 'request-epoch', groupId });
          return;
        }
        const raw = new Uint8Array(frame.data);
        const mime = isVideo ? resolveFrameMime(frame, peer) : '';

        if (isEncrypt) {
          if (isVideo) diag.videoEncIn++;
          const isAnnexB = isVideo && isAnnexBVideo(raw, mime);
          const av1Loc = isVideo && !isAnnexB && mime === 'video/av1' ? locateAv1TargetObu(raw) : null;
          const av1RewriteSize = Boolean(av1Loc && av1Loc.hasSize);
          const hdrLen = av1RewriteSize
            ? (av1Loc.obuPos + av1Loc.hdrBytes)
            : av1Loc
              ? (av1Loc.obuPos + av1Loc.hdrBytes + av1Loc.lebBytes + 2)
              : (isVideo ? computeHdrLen(raw, frame.type === 'key', mime) : 0);
          const clearObuOffset = av1RewriteSize ? (hdrLen + av1Loc.lebBytes) : hdrLen;
          const payloadOffset = av1RewriteSize ? (clearObuOffset + 2) : hdrLen;
          if (raw.byteLength <= payloadOffset) return;
          const sendEpoch =
            g.prevNewest >= 0 &&
            g.prevNewest < g.newest &&
            now - g.advancedAtMs < SFRAME_SENDER_EPOCH_GRACE_MS &&
            g.bases.has(g.prevNewest)
              ? g.prevNewest
              : g.newest;
          const kp = getGroupKey(groupId, sendEpoch, g.wireLeaf);
          if (!kp) return;
          const { key, salt } = await kp;
          const ctr = nextCtr(groupId + ':' + sendEpoch + ':' + g.wireLeaf);
          const kid = composeMlsKid(g.wireLeaf, sendEpoch);
          const rfcHdr = encodeRfc9605Header(kid, ctr);
          const iv = computeRfc9605Nonce(salt, ctr);
          const unenc = raw.subarray(0, hdrLen);
          const aad = buildCanonicalSframeAad(unenc, rfcHdr, isAnnexB);
          const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, raw.subarray(payloadOffset)));
          let sframeWire = concat2(rfcHdr, ct);
          if (av1RewriteSize) {
            const clearObuHdr = raw.subarray(clearObuOffset, payloadOffset);
            const leb = encodeAv1Leb128(2 + sframeWire.byteLength);
            const out = new Uint8Array(hdrLen + leb.byteLength + 2 + sframeWire.byteLength);
            out.set(unenc, 0);
            out.set(leb, hdrLen);
            out.set(clearObuHdr, hdrLen + leb.byteLength);
            out.set(sframeWire, hdrLen + leb.byteLength + 2);
            frame.data = out.buffer;
          } else {
            if (isAnnexB) {
              sframeWire = escapeAnnexB(sframeWire, trailingZeros(unenc));
            }
            const out = new Uint8Array(hdrLen + sframeWire.byteLength);
            out.set(unenc, 0);
            out.set(sframeWire, hdrLen);
            frame.data = out.buffer;
          }
          if (isVideo) {
            diag.videoEncOk++;
            if (diag.videoEncOk <= 3 || diag.videoEncOk % 25 === 0) reportDiag();
          }
          if (!peer.activeReported) {
            peer.activeReported = true;
            self.postMessage({ op: 'transform-active', sessionId, active: true });
          }
          controller.enqueue(frame);
          return;
        }

        // Decrypt path
        if (isVideo) diag.videoDecIn++;
        const isAnnexB = isVideo && isAnnexBVideo(raw, mime);
        const av1Loc = isVideo && !isAnnexB && mime === 'video/av1' ? locateAv1TargetObu(raw) : null;
        const av1RewriteSize = Boolean(av1Loc && av1Loc.hasSize);
        const hdrLen = av1RewriteSize
          ? (av1Loc.obuPos + av1Loc.hdrBytes)
          : av1Loc
            ? (av1Loc.obuPos + av1Loc.hdrBytes + av1Loc.lebBytes + 2)
            : (isVideo ? computeHdrLen(raw, frame.type === 'key', mime) : 0);
        const clearObuOffset = av1RewriteSize ? (hdrLen + av1Loc.lebBytes) : hdrLen;
        const payloadOffset = av1RewriteSize ? (clearObuOffset + 2) : hdrLen;
        if (raw.byteLength < payloadOffset + 1 + 16) {
          if (isVideo) { diag.videoDecShort++; reportDiag(); }
          return;
        }
        const unenc = raw.subarray(0, hdrLen);
        let sframePayload = raw.subarray(payloadOffset);
        if (!av1Loc && isAnnexB) {
          sframePayload = unescapeAnnexB(sframePayload, trailingZeros(unenc));
        }
        if (sframePayload.byteLength < 1 + 16) {
          if (isVideo) { diag.videoDecShort++; reportDiag(); }
          return;
        }
        const { kid, ctr, headerLen } = decodeRfc9605Header(sframePayload);
        const rfcHdr = sframePayload.subarray(0, headerLen);
        const ct = sframePayload.subarray(headerLen);
        if (ct.byteLength < 16) return;
        const { senderLeaf, epochLow8 } = decomposeMlsKid(kid);
        const aad = buildCanonicalSframeAad(unenc, rfcHdr, isAnnexB);

        let decrypted = null;
        const candidates = [...g.bases.keys()].sort((a, b) => b - a);
        for (const candEpoch of candidates) {
          if ((candEpoch & 0xff) !== epochLow8) continue;
          const winKey = (isVideo ? 'v:' : 'a:') + candEpoch + ':' + senderLeaf;
          let win = peer.replay.get(winKey);
          if (!win) {
            win = { highest: null, bitmap: 0n };
            peer.replay.set(winKey, win);
          }
          if (!checkReplay(win, ctr)) continue;
          try {
            const kp = getGroupKey(groupId, candEpoch, senderLeaf);
            if (!kp) continue;
            const { key, salt } = await kp;
            const iv = computeRfc9605Nonce(salt, ctr);
            decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
            recordReplay(win, ctr);
            break;
          } catch {}
        }
        if (!decrypted) {
          if (isVideo) {
            diag.videoDecAuthFail++;
            if (diag.videoDecAuthFail <= 5 || diag.videoDecAuthFail % 15 === 0) reportDiag();
          }
          self.postMessage({ op: 'request-epoch', groupId, epochLow8 });
          return;
        }
        if (isVideo) {
          diag.videoDecOk++;
          if (diag.videoDecOk <= 3 || diag.videoDecOk % 25 === 0) reportDiag();
        }
        const pt = new Uint8Array(decrypted);
        if (av1RewriteSize) {
          const clearObuHdr = raw.subarray(clearObuOffset, payloadOffset);
          const restoredLeb = encodeAv1Leb128(2 + pt.byteLength);
          const out = new Uint8Array(hdrLen + restoredLeb.byteLength + 2 + pt.byteLength);
          out.set(unenc, 0);
          out.set(restoredLeb, hdrLen);
          out.set(clearObuHdr, hdrLen + restoredLeb.byteLength);
          out.set(pt, hdrLen + restoredLeb.byteLength + 2);
          frame.data = out.buffer;
        } else {
          const out = new Uint8Array(hdrLen + pt.byteLength);
          out.set(unenc, 0);
          out.set(pt, hdrLen);
          frame.data = out.buffer;
        }
        if (!peer.activeReported) {
          peer.activeReported = true;
          self.postMessage({ op: 'transform-active', sessionId, active: true });
        }
        controller.enqueue(frame);
      } catch {
        /* Fail closed: drop malformed or unauthenticated frame */
      }
    },
  });

  transformer.readable.pipeThrough(ts).pipeTo(transformer.writable).catch(() => undefined);
};
`;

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
   WebRTC Encoded Transform RFC 9605 SFrame AES-128-GCM Helpers
   Video prefix layout keeps codec headers intact for VP8/VP9/H264/AV1 packetizers:
     [unencrypted_codec_hdr (hdrLen B)] || [RFC 9605 SFrame hdr (KID + CTR)] || [AES-128-GCM ct + 16B tag]
   Audio (`hdrLen = 0`) emits pure RFC 9605 framing `[RFC 9605 SFrame hdr] || [AES-128-GCM ct + 16B tag]`.
   -------------------------------------------------------------------------- */

export type MediaEncryptionMode = 'sframe-e2ee' | 'dtls-srtp' | 'sframe-blocked';

export interface PeerMeshSnapshot extends WebRtcMeshStats {
  mediaEncryptionMode: MediaEncryptionMode;
  sframeMediaEncrypted: boolean;
}

interface EncodedFrameLike {
  data: ArrayBuffer;
  type?: 'key' | 'delta' | 'empty' | string;
}

interface EncodedStreamsPair {
  readable: ReadableStream<EncodedFrameLike>;
  writable: WritableStream<EncodedFrameLike>;
}

interface SframeMediaCipherKey {
  key: CryptoKey;
  salt: Uint8Array;
}

/* --------------------------------------------------------------------------
   Peer Entry & WebRtcPeerMesh Controller
   -------------------------------------------------------------------------- */

interface PrevPeerStatsSample {
  tsMs: number;
  txAudioBytes: number;
  rxAudioBytes: number;
  txVideoBytes: number;
  rxVideoBytes: number;
  rxAudioJbDelaySec: number;
  rxAudioJbEmitted: number;
  rxAudioPacketsReceived: number;
  rxAudioPacketsLost: number;
  rxAudioTotalSamples: number;
  rxAudioConcealedSamples: number;
  txVideoFramesEncoded: number;
  txVideoEncodeTimeSec: number;
  txVideoFramesSent: number;
  txVideoQpSum: number;
  rxVideoFramesDecoded: number;
}

interface PeerSession {
  createdAtMs: number;
  remoteNonce: string;
  remoteHandle: string;
  remoteWireLeaf: number;
  groupId: string;
  seenGroups: Set<string>;
  seenWorkspaces: Set<string>;
  pc: RTCPeerConnection;
  ksChannel: RTCDataChannel | null;
  swarmChannel: RTCDataChannel | null;
  ctrlChannel: RTCDataChannel | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  offerGeneration: number;
  pendingNegotiation: boolean;
  haveLocalOfferTimer: ReturnType<typeof setTimeout> | null;
  remoteDescSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  repliedAnnounce: boolean;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  pendingIceRestart: boolean;
  lastIceRestartMs: number;
  iceRestartCount: number;
  disposed: boolean;
  /** Remote peer's advertised active call room (`null` when idle, `undefined` when legacy unscoped). */
  remoteCallRoomId: string | null | undefined;
  remoteRoomScoped: boolean;
  /** Encoded Transform SFrame capability & state. */
  encodedStreamsConfigured: boolean;
  remoteSframeTransformSupported: boolean;
  remoteSframeKnown: boolean;
  sframeSenderTransforms: WeakSet<RTCRtpSender>;
  sframeReceiverTransforms: WeakSet<RTCRtpReceiver>;
  sframeAttachedSenderCount: number;
  sframeAttachedReceiverCount: number;
  sframeTransformActive: boolean;
  sframeReplayWindows: Map<string, SFrameReplayWindow>;
  negotiatedPrimaryVideoMime: string;
  negotiatedVideoPtMimes: Record<number, string>;
  /** Cleanup callbacks for `ended` / `removetrack` listeners registered on remote media. */
  remoteMediaCleanup: Array<() => void>;
  /** Per-stream cleanup callbacks drained immediately when that remote stream ends (prevents RAM retention). */
  remoteMediaCleanupByStream: Map<string, Array<() => void>>;
  /** Previous `getStats()` snapshot for accurate bitrate & encode-time delta calculation. */
  prevStatsSample: PrevPeerStatsSample | null;
  /** Local senders per media role; `streamId` is the msid advertised in SDP to this peer. */
  localSenders: Map<MediaTrackKind, { streamId: string; senders: RTCRtpSender[] }>;
  /** Remote streamId -> role (provisional or authoritative). */
  remoteKinds: Map<string, MediaTrackKind>;
  /** Remote trackId -> role learned from encrypted track_meta. */
  remoteTrackKinds: Map<string, MediaTrackKind>;
  /** Remote transceiver mid -> role learned from encrypted track_meta. */
  remoteMidKinds: Map<string, MediaTrackKind>;
  /** Remote transceiver mid -> active remote MediaStream. */
  remoteMidStreams: Map<string, MediaStream>;
  /** Stream IDs that have been confirmed by authoritative `track_meta`. */
  authoritativeRemoteStreams: Set<string>;
  /** Remote streams seen via ontrack (streamId -> stream). */
  remoteStreams: Map<string, MediaStream>;
  /** Role -> remote streamId currently rendered in that tile. */
  remoteTiles: Map<MediaTrackKind, string>;
  /** Cached composite screen MediaStream (reused in place across track additions/removals). */
  screenComposite: MediaStream | null;
  /** Last emitted stream & live track set per tile role so unchanged binds do not re-emit `onRemoteTrack`. */
  boundRemoteTiles: Map<MediaTrackKind, { stream: MediaStream; peerHandle: string; tracks: Set<MediaStreamTrack> }>;
  /** Forced fallback codec (`'video/h264'` then `'video/vp8'`) set by the zero-frame watchdog. */
  forcedVideoCodec: string | null;
  watchdogFallbackStage: 0 | 1 | 2;
  zeroFrameWatchdogTriggered: boolean;
  zeroFrameWatchdogTimer: ReturnType<typeof setInterval> | null;
  zeroFrameWatchdogInFlight: boolean;
  prevWatchdogSample: ZeroFrameWatchdogSample | null;
  watchdogStrikes: ZeroFrameWatchdogStrikes;
  /** Negotiation storm guard state (prevents ~250ms infinite re-offer loops when local track/codec signature is unchanged). */
  lastNegotiatedSignature: string;
  lastStableNegotiationAtMs: number;
  lastOfferSentAtMs: number;
  rapidNegotiationCount: number;
  forceNegotiation: boolean;
  pendingCodecPrefsReapply: boolean;
  /** Ensures GCC `x-google-start-bitrate` is primed AFTER `OnNetworkRouteChanged` resets BWE on initial ICE connect. */
  screenBwePrimedAfterIce: boolean;
  /** Wire-verified stream quality contract & delivery feedback state. */
  remoteStreamContract: StreamQualityContract | null;
  lastRemoteDeliveryReport: StreamDeliveryReport | null;
  consecutiveZeroRxContractChecks: number;
  lastDeliveryNackSentAtMs: number;
  lastDeliveryNackHandledAtMs: number;
  nackRecoveryAttempts: number;
  lastDeliveryVerifiedLoggedKey: string;
  lastDeliveryReportRelayFallbackAtMs: number;
}

export interface WebRtcPeerMeshOptions {
  iceServers?: ReadonlyArray<RTCIceServer>;
  iceTransportPolicy?: RTCIceTransportPolicy;
  relayBaseUrl?: string | null;
  preferredFrameRate?: number;
  signalGroupId?: string;
  activeCallRoomId?: string | null;
  sframeMediaEnabled?: boolean;
  requireSframeE2ee?: boolean;
  onStatsChange?: (stats: WebRtcMeshStats) => void;
  /** Remote voice/camera/screen stream (re)bound to tile `${peerHandle}:${kind}`. */
  onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  /** Remote tile's media ended (track removed, peer left or connection closed). */
  onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  /** Opus target for outbound voice (default 256 kbps HD stereo). */
  opusBitrateBps?: number;
  /** Initial camera & screen-share quality / codec preferences. */
  videoQuality?: WebRtcVideoQualityConfig;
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

function clampOpusBitrate(bps: number): number {
  if (!Number.isFinite(bps)) return OPUS_HD_BITRATE_BPS;
  return Math.max(6000, Math.min(510000, Math.round(bps)));
}

function normalizeCodecShortName(mimeType: unknown): string {
  const raw = String(mimeType ?? '').trim();
  if (!raw) return 'unknown';
  const slashIdx = raw.indexOf('/');
  const sub = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  return sub.toUpperCase();
}

export class WebRtcPeerMesh implements PeerDirectTransport {
  readonly supported: boolean;
  readonly sframeTransformCapable: boolean;

  private readonly client: LiveRelayClient;
  private readonly customIceServers: RTCIceServer[] | null;
  private readonly iceTransportPolicy?: RTCIceTransportPolicy;
  private readonly sframeMediaEnabled: boolean;
  private readonly requireSframeE2ee: boolean;
  private iceServers: RTCIceServer[];
  private relayBaseUrl: string | null;
  private resolvedTurnEnabled = false;
  private preferredFrameRate: number;
  private opusBitrateBps: number;
  private videoQuality: WebRtcVideoQualityConfig;
  private activeCallRoomId: string | null = null;
  private roomScopingEnabled = false;
  private readonly onStatsChange?: (stats: WebRtcMeshStats) => void;
  private readonly onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  private readonly onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  private localStreams = new Map<MediaTrackKind, MediaStream>();
  private signalGroupId: string;
  private peers = new Map<string, PeerSession>();
  private pendingSessions = new Map<string, Promise<PeerSession>>();
  private signalQueues = new Map<string, Promise<void>>();
  private outboundSignalQueues = new Map<string, Promise<boolean>>();
  private senderTuneQueues = new WeakMap<RTCRtpSender, Promise<void>>();
  private enginePrefersMinimalSenderParams = false;
  private knownPeerNonces = new Set<string>();
  private announceCooldown = new Map<string, number>();
  private sframeKeyCache = new Map<string, Promise<SframeMediaCipherKey>>();
  private sframeOutboundCounters = new Map<string, bigint>();
  private sframeEpochGrace = new Map<
    string,
    { newest: number; previousNewest: number; advancedAtMs: number; epochs: Map<number, number | null> }
  >();
  private sframeScriptWorker: Worker | null = null;
  private sframeScriptWorkerBlobUrl: string | null = null;
  private sframeScriptWorkerFailed = false;
  private sframeVideoDiag: {
    videoEncIn: number;
    videoEncOk: number;
    videoDecIn: number;
    videoDecOk: number;
    videoDecAuthFail: number;
    videoDecShort: number;
  } = {
    videoEncIn: 0,
    videoEncOk: 0,
    videoDecIn: 0,
    videoDecOk: 0,
    videoDecAuthFail: 0,
    videoDecShort: 0,
  };

  getSframeVideoDiag(): Record<string, unknown> {
    return { ...this.sframeVideoDiag };
  }
  private epochChangeUnsub: (() => void) | null = null;
  private meshSessionGen = 0;
  private meshDisposed = false;
  private transceiverCodecSignatures = new WeakMap<RTCRtpTransceiver, string>();
  private lastTelemetrySnapshot: (WebRtcCallTelemetrySnapshot & { mediaEncryptionMode: MediaEncryptionMode }) | null =
    null;
  private roamingListenersCleanup: (() => void) | null = null;
  private readonly perceptualOptimizer: PerceptualVideoOptimizer;
  private nativeCaptureActivityUnsub: (() => void) | null = null;
  private counters = {
    txKsP2p: 0,
    rxKsP2p: 0,
    txSwarmP2p: 0,
    rxSwarmP2p: 0,
    txCtrlP2p: 0,
    rxCtrlP2p: 0,
    signalsSent: 0,
    signalsReceived: 0,
  };

  constructor(client: LiveRelayClient, opts: WebRtcPeerMeshOptions = {}) {
    this.client = client;
    this.supported = isWebRtcSupported();
    this.sframeMediaEnabled = opts.sframeMediaEnabled !== false;
    this.sframeTransformCapable = this.supported && this.sframeMediaEnabled && isEncodedTransformSupported();
    // Fail-closed SFrame E2EE default whenever SFrame media encryption is active & supported on the platform
    this.requireSframeE2ee =
      opts.requireSframeE2ee !== undefined
        ? Boolean(opts.requireSframeE2ee)
        : this.sframeMediaEnabled && this.sframeTransformCapable;
    this.customIceServers = opts.iceServers ? cloneIceServers(opts.iceServers) : null;
    this.iceTransportPolicy = opts.iceTransportPolicy;
    this.iceServers = this.customIceServers ? cloneIceServers(this.customIceServers) : cloneDefaultStunServers();
    this.resolvedTurnEnabled = hasTurnIceServer(this.iceServers);
    this.relayBaseUrl = normalizeRelayUrlForIce(opts.relayBaseUrl ?? client.status?.baseUrl ?? null);
    this.preferredFrameRate = clampFps(opts.preferredFrameRate ?? 60);
    this.opusBitrateBps = clampOpusBitrate(opts.opusBitrateBps ?? OPUS_HD_BITRATE_BPS);
    this.videoQuality = { ...(opts.videoQuality ?? {}) };
    this.perceptualOptimizer = new PerceptualVideoOptimizer({
      onShapingChange: () => {
        /* Disabled for fixed locked presets — zero FPS/bitrate flip-flopping! */
      },
      hasActiveRemotePeers: () => this.connectedPeerCount() > 0,
    });
    // Strict no-downgrade enforcement: keep perceptual static-saver disabled on live mesh senders
    this.perceptualOptimizer.setEnabled(false);
    this.perceptualOptimizer.updateConfiguredTargets(
      this.videoQuality.screenFps ?? this.preferredFrameRate,
      this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS,
    );
    this.nativeCaptureActivityUnsub = subscribeNativeCaptureActivity((_sample) => {
      /* Hardware VBR handles static idle bitrate natively without slashing FPS */
    });
    if (opts.activeCallRoomId !== undefined) {
      this.roomScopingEnabled = true;
      this.activeCallRoomId =
        typeof opts.activeCallRoomId === 'string' && opts.activeCallRoomId.trim().length > 0
          ? opts.activeCallRoomId.trim()
          : null;
    }
    this.signalGroupId = opts.signalGroupId ?? 'general-console';
    this.onStatsChange = opts.onStatsChange;
    this.onRemoteTrack = opts.onRemoteTrack;
    this.onRemoteTrackEnded = opts.onRemoteTrackEnded;
    liveMeshes.add(this);
    this.client.attachDirectTransport(this);
    if (this.relayBaseUrl && this.supported) {
      void this.refreshIceServers();
    }
    this.installNetworkRoamingListeners();
    if (typeof (this.client as { onEpochChange?: unknown }).onEpochChange === 'function') {
      this.epochChangeUnsub = this.client.onEpochChange((groupId, epoch) => {
        this.noteSframeGroupEpoch(groupId, epoch);
        this.pushEpochKeyToSframeWorker(groupId, epoch);
      });
    }
    this.emitStats();
  }

  private installNetworkRoamingListeners(): void {
    const cleanups: Array<() => void> = [];
    const onNetworkUp = () => {
      void this.probeAndRecoverRoaming();
    };
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', onNetworkUp);
      cleanups.push(() => globalThis.removeEventListener?.('online', onNetworkUp));
    }
    const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }) : undefined;
    if (nav?.connection && typeof nav.connection.addEventListener === 'function') {
      nav.connection.addEventListener('change', onNetworkUp);
      cleanups.push(() => nav.connection?.removeEventListener?.('change', onNetworkUp));
    }
    this.roamingListenersCleanup = cleanups.length > 0 ? () => cleanups.forEach((fn) => fn()) : null;
  }

  private async probeAndRecoverRoaming(): Promise<void> {
    if (!this.supported || this.peers.size === 0) return;
    if (this.effectiveRelayBaseUrl()) {
      await this.refreshIceServers().catch(() => undefined);
    }
    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.signalingState === 'closed') continue;
      if (!this.client.isLive(session.groupId)) continue;
      const cs = session.pc.connectionState;
      const ics = session.pc.iceConnectionState;
      if (cs === 'disconnected' || cs === 'failed' || ics === 'disconnected' || ics === 'failed') {
        session.lastIceRestartMs = 0; // bypass backoff on explicit network transition
        this.triggerIceRestart(session);
      }
    }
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
    return (
      this.relayBaseUrl ??
      normalizeRelayUrlForIce(this.client.status?.socialBaseUrl ?? this.client.status?.baseUrl ?? null)
    );
  }

  turnEnabled(): boolean {
    if (this.resolvedTurnEnabled || hasTurnIceServer(this.iceServers)) return true;
    return isRelayTurnCachedEnabled(this.effectiveRelayBaseUrl());
  }

  setOpusBitrateBps(bps: number): void {
    const next = clampOpusBitrate(bps);
    if (this.opusBitrateBps === next) return;
    this.opusBitrateBps = next;
    for (const session of this.peers.values()) {
      this.retuneSenders(session);
    }
  }

  getOpusBitrateBps(): number {
    return this.opusBitrateBps;
  }

  setVideoQualityConfig(cfg: WebRtcVideoQualityConfig): void {
    const prevCodec = this.videoQuality.preferredCodec;
    const prevHdr = this.videoQuality.hdrMode;
    this.videoQuality = {
      ...this.videoQuality,
      ...cfg,
    };
    if (typeof cfg.screenFps === 'number' && Number.isFinite(cfg.screenFps)) {
      this.preferredFrameRate = clampFps(cfg.screenFps);
    } else if (typeof cfg.cameraFps === 'number' && Number.isFinite(cfg.cameraFps)) {
      this.preferredFrameRate = clampFps(Math.max(this.preferredFrameRate, cfg.cameraFps));
    }
    const rawMaxBps = this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS;
    const hardCapBps =
      typeof this.videoQuality.hardUploadCapBps === 'number' && this.videoQuality.hardUploadCapBps > 500_000
        ? this.videoQuality.hardUploadCapBps
        : 0;
    const effectiveScreenMaxBps = hardCapBps > 0 ? Math.min(rawMaxBps, hardCapBps) : rawMaxBps;
    this.perceptualOptimizer.updateConfiguredTargets(
      this.videoQuality.screenFps ?? this.preferredFrameRate,
      effectiveScreenMaxBps,
    );
    const codecOrHdrChanged =
      prevCodec !== this.videoQuality.preferredCodec || prevHdr !== this.videoQuality.hdrMode;
    for (const session of this.peers.values()) {
      if (codecOrHdrChanged) {
        session.forcedVideoCodec = null;
        session.watchdogFallbackStage = 0;
        session.zeroFrameWatchdogTriggered = false;
        const prefsChanged = this.reapplySessionVideoCodecPreferences(session);
        if (prefsChanged || session.pendingCodecPrefsReapply) {
          session.forceNegotiation = true;
          void this.negotiate(session);
        }
      }
      this.retuneSenders(session);
      this.retuneReceivers(session);
    }
    if (this.localStreams.has('screen')) {
      this.broadcastStreamQualityContract(true);
    }
  }

  getVideoQualityConfig(): WebRtcVideoQualityConfig {
    return { ...this.videoQuality };
  }

  setPreferredFrameRate(fps: number): void {
    this.preferredFrameRate = clampFps(fps);
    this.perceptualOptimizer.updateConfiguredTargets(
      this.videoQuality.screenFps ?? this.preferredFrameRate,
      this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS,
    );
    for (const session of this.peers.values()) {
      this.retuneSenders(session);
    }
    if (this.localStreams.has('screen')) {
      this.broadcastStreamQualityContract(true);
    }
  }

  getPreferredFrameRate(): number {
    return this.preferredFrameRate;
  }

  getPerceptualOptimizerStats(): PerceptualVideoOptimizerStats {
    return this.perceptualOptimizer.getStats();
  }

  setPerceptualOptimizerEnabled(enabled: boolean): void {
    this.perceptualOptimizer.setEnabled(enabled);
  }

  reportCaptureFrameActivity(sample: {
    dirtyRatioBp: number;
    width?: number;
    height?: number;
    frameSeq?: number;
    tsMs?: number;
  }): void {
    this.perceptualOptimizer.ingestFrameActivity({
      dirtyRatioBp: sample.dirtyRatioBp,
      tsMs: sample.tsMs,
      external: true,
    });
  }

  /* ----- Strict Room-Scoped RTP Media Isolation (`setActiveCallRoomId`) ----- */

  setActiveCallRoomId(roomId: string | null): void {
    const normalized = typeof roomId === 'string' && roomId.trim().length > 0 ? roomId.trim() : null;
    const changed = !this.roomScopingEnabled || this.activeCallRoomId !== normalized;
    this.roomScopingEnabled = true;
    this.activeCallRoomId = normalized;
    if (!changed) return;

    if (!this.supported) return;

    for (const session of this.peers.values()) {
      this.reconcileSessionRoomMedia(session);
      void this.sendRoomAndTrackMeta(session);
    }

    if (this.client.isLive()) {
      const targetGroups = new Set<string>();
      if (this.signalGroupId) targetGroups.add(this.signalGroupId);
      if (normalized && normalized.startsWith('dm:')) {
        targetGroups.add(`ws-ctrl:${normalized}`);
      }
      for (const session of this.peers.values()) {
        if (session.groupId) targetGroups.add(session.groupId);
      }
      for (const grp of targetGroups) {
        if (this.client.isLive(grp)) {
          void this.sendSignal(grp, this.buildAnnouncePayload());
        }
      }
    }
  }

  getActiveCallRoomId(): string | null {
    return this.activeCallRoomId;
  }

  public getPeerCallRoomId(peerHandle: string): string | null {
    const clean = sanitizeHandle(peerHandle).toLowerCase();
    if (!clean) return null;
    let fallbackRoom: string | null = null;
    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.connectionState === 'closed') continue;
      if (sanitizeHandle(session.remoteHandle).toLowerCase() !== clean) continue;
      const room = typeof session.remoteCallRoomId === 'string' && session.remoteCallRoomId.trim().length > 0
        ? session.remoteCallRoomId.trim()
        : null;
      if (room && WebRtcPeerMesh.sessionConnected(session)) {
        return room;
      }
      if (room && fallbackRoom === null) {
        fallbackRoom = room;
      }
    }
    return fallbackRoom;
  }

  public getPeerStreamDeliveryReport(peerHandle: string): StreamDeliveryReport | null {
    const clean = sanitizeHandle(peerHandle).toLowerCase();
    if (!clean) return null;
    let fallback: StreamDeliveryReport | null = null;
    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.connectionState === 'closed') continue;
      if (sanitizeHandle(session.remoteHandle).toLowerCase() !== clean) continue;
      if (session.lastRemoteDeliveryReport && WebRtcPeerMesh.sessionConnected(session)) {
        return { ...session.lastRemoteDeliveryReport };
      }
      if (session.lastRemoteDeliveryReport && fallback === null) {
        fallback = { ...session.lastRemoteDeliveryReport };
      }
    }
    return fallback;
  }

  private isPeerEligibleForMedia(session: PeerSession): boolean {
    if (!this.roomScopingEnabled && !session.remoteRoomScoped) {
      return true;
    }
    if (!this.activeCallRoomId) {
      return false;
    }
    return session.remoteCallRoomId === this.activeCallRoomId;
  }

  private isSframeActiveForSession(session?: PeerSession): boolean {
    return Boolean(
      session &&
        this.sframeTransformCapable &&
        session.encodedStreamsConfigured &&
        session.remoteSframeTransformSupported,
    );
  }

  private isSframeBlockedForSession(session?: PeerSession): boolean {
    if (!this.requireSframeE2ee) return false;
    if (!this.sframeTransformCapable) return true;
    if (!session) return false;
    if (!session.encodedStreamsConfigured) return true;
    return session.remoteSframeKnown && !session.remoteSframeTransformSupported;
  }

  private computeMediaEncryptionMode(): { mode: MediaEncryptionMode; encrypted: boolean } {
    const activeSessions: PeerSession[] = [];
    for (const p of this.peers.values()) {
      if (!p.disposed && p.pc.signalingState !== 'closed') {
        activeSessions.push(p);
      }
    }
    if (this.requireSframeE2ee) {
      if (!this.sframeTransformCapable) {
        return { mode: 'sframe-blocked', encrypted: false };
      }
      if (activeSessions.some((p) => this.isSframeBlockedForSession(p))) {
        return { mode: 'sframe-blocked', encrypted: false };
      }
      if (activeSessions.length === 0 || activeSessions.every((p) => p.sframeTransformActive && p.remoteSframeTransformSupported)) {
        return { mode: 'sframe-e2ee', encrypted: true };
      }
      return { mode: 'sframe-blocked', encrypted: false };
    }
    if (
      activeSessions.length > 0 &&
      activeSessions.every((p) => p.sframeTransformActive && p.remoteSframeTransformSupported)
    ) {
      return { mode: 'sframe-e2ee', encrypted: true };
    }
    return { mode: 'dtls-srtp', encrypted: false };
  }

  private updateRemotePeerRoomScope(
    session: PeerSession,
    msg: Partial<WebRtcSignalPayload>,
    incomingSignalKind?: string,
  ): void {
    let roomChanged = false;
    let sframeFlipped = false;
    if (typeof msg.sframeTransformSupported === 'boolean') {
      session.remoteSframeKnown = true;
      if (session.remoteSframeTransformSupported !== msg.sframeTransformSupported) {
        session.remoteSframeTransformSupported = msg.sframeTransformSupported;
        sframeFlipped = true;
      }
    }
    if ('callRoomId' in msg || 'roomScoped' in msg) {
      const nextScoped = Boolean(msg.roomScoped || msg.callRoomId !== undefined);
      const nextRoom =
        typeof msg.callRoomId === 'string' && msg.callRoomId.trim().length > 0 ? msg.callRoomId.trim() : null;
      if (session.remoteRoomScoped !== nextScoped || session.remoteCallRoomId !== nextRoom) {
        session.remoteRoomScoped = nextScoped;
        session.remoteCallRoomId = nextRoom;
        roomChanged = true;
      }
    }
    if (sframeFlipped || roomChanged) {
      this.syncEncodedTransformsForSession(session);
      const prefsChanged = sframeFlipped ? this.reapplySessionVideoCodecPreferences(session) : false;
      if (roomChanged || (sframeFlipped && this.isSframeBlockedForSession(session))) {
        this.reconcileSessionRoomMedia(session);
      }
      if (prefsChanged || session.pendingCodecPrefsReapply) {
        session.forceNegotiation = true;
        if (
          incomingSignalKind === 'peer-announce' ||
          incomingSignalKind === 'sdp-offer' ||
          incomingSignalKind === 'sdp-answer'
        ) {
          session.pendingNegotiation = true;
        } else {
          void this.negotiate(session);
        }
      }
    }
  }

  private reconcileSessionRoomMedia(session: PeerSession): void {
    if (session.disposed || session.pc.signalingState === 'closed') return;
    const eligible = this.isPeerEligibleForMedia(session);

    if (!eligible) {
      let detachedAny = false;
      for (const [, entry] of session.localSenders.entries()) {
        for (const sender of entry.senders) {
          try {
            session.pc.removeTrack(sender);
            detachedAny = true;
          } catch {
            /* ignore */
          }
        }
      }
      session.localSenders.clear();
      for (const kind of [...session.remoteTiles.keys()]) {
        this.endRemoteTile(session, kind);
      }
      if (detachedAny) {
        session.forceNegotiation = true;
        void this.negotiate(session);
      }
      return;
    }

    for (const [kind, stream] of this.localStreams.entries()) {
      this.applyLocalStream(session, kind, stream);
    }
    if (this.localStreams.has('screen') && !this.isSframeBlockedForSession(session)) {
      void this.sendStreamQualityContract(session, true, true);
    }

    // Re-bind any already-received remote streams that arrived just before matching `callRoomId`
    for (const [sid, stream] of session.remoteStreams.entries()) {
      if (!stream.getTracks().some((t) => t.readyState !== 'ended')) continue;
      const kind = session.remoteKinds.get(sid);
      if (kind) {
        this.bindRemoteTile(session, kind, stream);
      }
    }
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
      const local = this.customIceServers ? cloneIceServers(this.customIceServers) : cloneDefaultStunServers();
      this.iceServers = local;
      this.resolvedTurnEnabled = hasTurnIceServer(local);
      return local;
    }
    const fetched = await fetchRelayIceServers(targetUrl);
    const merged = mergeIceServerLists(fetched, this.customIceServers);
    this.iceServers = merged;
    this.resolvedTurnEnabled = hasTurnIceServer(merged) || isRelayTurnCachedEnabled(targetUrl);
    return merged;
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

  getStats(): PeerMeshSnapshot {
    let connectedPeers = 0;
    let ksOpen = 0;
    let swarmOpen = 0;
    let ctrlOpen = 0;
    const handles = new Set<string>();

    for (const p of this.peers.values()) {
      const ksReady = p.ksChannel?.readyState === 'open';
      const swReady = p.swarmChannel?.readyState === 'open';
      const ctrlReady = p.ctrlChannel?.readyState === 'open';
      if (ksReady) ksOpen++;
      if (swReady) swarmOpen++;
      if (ctrlReady) ctrlOpen++;
      if (ksReady || swReady || ctrlReady || p.pc.connectionState === 'connected') {
        connectedPeers++;
        if (p.remoteHandle) handles.add(p.remoteHandle);
      }
    }

    const enc = this.computeMediaEncryptionMode();
    return {
      supported: this.supported,
      connectedPeers,
      peerHandles: [...handles],
      ksDataChannelsOpen: ksOpen,
      swarmDataChannelsOpen: swarmOpen,
      ctrlDataChannelsOpen: ctrlOpen,
      txKsP2p: this.counters.txKsP2p,
      rxKsP2p: this.counters.rxKsP2p,
      txSwarmP2p: this.counters.txSwarmP2p,
      rxSwarmP2p: this.counters.rxSwarmP2p,
      txCtrlP2p: this.counters.txCtrlP2p,
      rxCtrlP2p: this.counters.rxCtrlP2p,
      signalsSent: this.counters.signalsSent,
      signalsReceived: this.counters.signalsReceived,
      mediaEncryptionMode: enc.mode,
      sframeMediaEncrypted: enc.encrypted,
    };
  }

  getLastTelemetrySnapshot(): (WebRtcCallTelemetrySnapshot & { mediaEncryptionMode: MediaEncryptionMode }) | null {
    return this.lastTelemetrySnapshot;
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
      p.pc.iceConnectionState === 'connected' ||
      p.pc.iceConnectionState === 'completed' ||
      p.ksChannel?.readyState === 'open' ||
      p.swarmChannel?.readyState === 'open'
    );
  }

  /**
   * True only AFTER DTLS + SCTP transport is fully connected (not merely STUN `iceConnectionState === 'connected'`),
   * guaranteeing `Call::SignalChannelNetworkState(kNetworkUp)` / `OnNetworkRouteChanged` has ALREADY fired before
   * initial `m=video` screen-share SDP primes `x-google-start-bitrate`.
   */
  private static isDtlsTransportReadyForScreen(p: PeerSession): boolean {
    if (p.pc.connectionState === 'connected') return true;
    if (
      p.ksChannel?.readyState === 'open' ||
      p.swarmChannel?.readyState === 'open' ||
      p.ctrlChannel?.readyState === 'open'
    ) {
      return true;
    }
    if (
      typeof p.pc.connectionState !== 'string' &&
      (p.pc.iceConnectionState === 'connected' || p.pc.iceConnectionState === 'completed')
    ) {
      return true;
    }
    return false;
  }

  private attachDeferredMediaIfReady(session: PeerSession): void {
    if (session.disposed || session.pc.signalingState === 'closed') return;
    if (!WebRtcPeerMesh.isDtlsTransportReadyForScreen(session)) return;
    if (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session)) return;
    let addedScreen = false;
    for (const [mKind, mStream] of this.localStreams.entries()) {
      if (!session.localSenders.has(mKind)) {
        if (this.applyLocalStream(session, mKind, mStream) && mKind === 'screen') {
          addedScreen = true;
        }
      }
    }
    if (addedScreen) {
      void this.sendStreamQualityContract(session, true, true);
    }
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

  /* ----- Real MediaStreamTrack Attachment, Zero-Glitch Flip & Codec Preferences ----- */

  setLocalMediaStream(kind: MediaTrackKind, stream: MediaStream | null): void {
    if (!isMediaTrackKind(kind)) return;
    if (stream && this.requireSframeE2ee && !this.sframeTransformCapable) {
      this.localStreams.delete(kind);
      this.emitStats();
      return;
    }
    const prevStream = this.localStreams.get(kind) ?? null;
    const live = stream && stream.getTracks().some((t) => t.readyState !== 'ended') ? stream : null;
    if (live) this.localStreams.set(kind, live);
    else this.localStreams.delete(kind);
    if (kind === 'screen') {
      this.perceptualOptimizer.updateConfiguredTargets(
        this.resolveTargetVideoFps('screen', live?.getVideoTracks?.()[0] ?? null),
        this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS,
      );
      if (live !== prevStream) {
        for (const session of this.peers.values()) {
          session.screenBwePrimedAfterIce = false;
        }
      }
      if (live && live !== prevStream) {
        for (const session of this.peers.values()) {
          session.zeroFrameWatchdogTriggered = false;
          session.watchdogFallbackStage = 0;
          session.forcedVideoCodec = null;
          session.prevWatchdogSample = null;
          session.watchdogStrikes = { tx: 0, rx: 0 };
          if (WebRtcPeerMesh.sessionConnected(session)) {
            this.startZeroFrameWatchdog(session);
          }
        }
      }
    }
    if (!this.supported) return;
    for (const session of this.peers.values()) {
      if (this.isPeerEligibleForMedia(session) && (!live || !this.isSframeBlockedForSession(session))) {
        const modifiedSdp = this.applyLocalStream(session, kind, live);
        if (!modifiedSdp) {
          void this.sendTrackMeta(session, live ? undefined : kind);
        }
      } else if ((!live || this.isSframeBlockedForSession(session)) && session.localSenders.has(kind)) {
        const modifiedSdp = this.applyLocalStream(session, kind, null);
        if (!modifiedSdp) {
          void this.sendTrackMeta(session, kind);
        }
      }
    }
    if (kind === 'screen') {
      this.broadcastStreamQualityContract(Boolean(live));
    }
    this.emitStats();
  }

  getLocalMediaStream(kind: MediaTrackKind): MediaStream | null {
    return this.localStreams.get(kind) ?? null;
  }

  /**
   * Zero-glitch mid-call video track swap (e.g. mobile front/rear camera flip)
   * via `RTCRtpSender.replaceTrack` without tearing down or renegotiating SDP,
   * preserving `entry.streamId` and `transceiver.mid` bindings.
   */
  async replaceLocalVideoTrack(kind: 'camera' | 'screen', newStream: MediaStream): Promise<boolean> {
    if (kind !== 'camera' && kind !== 'screen') return false;
    if (this.requireSframeE2ee && !this.sframeTransformCapable) {
      this.emitStats();
      return false;
    }
    const videoTrack = newStream?.getVideoTracks?.().find((t) => t.readyState !== 'ended') ?? null;
    if (!videoTrack) return false;

    this.localStreams.set(kind, newStream);
    if (kind === 'screen') {
      this.perceptualOptimizer.updateConfiguredTargets(
        this.resolveTargetVideoFps('screen', videoTrack),
        this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS,
      );
      for (const session of this.peers.values()) {
        session.zeroFrameWatchdogTriggered = false;
        session.watchdogFallbackStage = 0;
        session.forcedVideoCodec = null;
        session.prevWatchdogSample = null;
        session.watchdogStrikes = { tx: 0, rx: 0 };
        if (WebRtcPeerMesh.sessionConnected(session)) {
          this.startZeroFrameWatchdog(session);
        }
      }
    }
    this.applyVideoContentHint(videoTrack, kind);
    if (!this.supported) return true;

    let anyUpdated = false;
    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.signalingState === 'closed') continue;
      if (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session)) continue;

      const entry = session.localSenders.get(kind);
      const videoSender = entry?.senders.find((s) => !s.track || s.track.kind === 'video');
      if (entry && videoSender && typeof videoSender.replaceTrack === 'function') {
        try {
          await videoSender.replaceTrack(videoTrack);
          // IMPORTANT: Do NOT overwrite `entry.streamId` when SDP wasn't renegotiated!
          await this.tuneSender(videoSender, kind, 'video', session.pc, session);
          await this.sendTrackMeta(session);
          anyUpdated = true;
          continue;
        } catch {
          /* fall back to addTrack + renegotiation if replaceTrack fails */
        }
      }

      const modifiedSdp = this.applyLocalStream(session, kind, newStream);
      if (!modifiedSdp) {
        await this.sendTrackMeta(session);
      }
      anyUpdated = true;
    }
    if (kind === 'screen') {
      this.broadcastStreamQualityContract(true);
    }
    return anyUpdated || this.localStreams.get(kind) === newStream;
  }

  private resolveTargetVideoFps(kind: MediaTrackKind, track?: MediaStreamTrack | null): number {
    const trackFps = typeof track?.getSettings === 'function' ? Number(track.getSettings().frameRate ?? 0) : 0;
    if (kind === 'screen') {
      const configuredScreenFps = this.videoQuality.screenFps;
      if (typeof configuredScreenFps === 'number' && Number.isFinite(configuredScreenFps)) {
        return clampFps(configuredScreenFps);
      }
      return clampFps(Math.max(this.preferredFrameRate, trackFps || 60));
    }
    const configuredCamFps = this.videoQuality.cameraFps;
    if (typeof configuredCamFps === 'number' && Number.isFinite(configuredCamFps)) {
      return clampFps(configuredCamFps);
    }
    return clampFps(trackFps > 0 ? Math.max(trackFps, this.preferredFrameRate) : this.preferredFrameRate);
  }

  private applyVideoContentHint(track: MediaStreamTrack, kind: MediaTrackKind): void {
    if (!('contentHint' in track)) return;
    const hintTrack = track as MediaStreamTrack & { contentHint: string };
    if (track.kind === 'audio') {
      if (kind === 'screen') {
        try {
          hintTrack.contentHint = 'music';
        } catch {
          /* ignore read-only track stub */
        }
      }
      return;
    }
    if (track.kind !== 'video') return;
    if (kind === 'screen') {
      const rawHint = this.videoQuality.contentHint;
      // Default ALL 6 fixed screen-share presets (including 1440p@30 and 3440x1440@30!) to 'motion'
      // (`VideoCodecMode::kRealtimeVideo`) unless the user explicitly selected 'text'/'detail' static slide mode,
      // preventing Chromium/WebView2's `kScreensharing` slide FrameDropper from capping 1440p motion at 8-9 FPS!
      const resolvedHint: 'motion' | 'detail' =
        rawHint === 'text' || rawHint === 'detail' ? 'detail' : 'motion';
      try {
        hintTrack.contentHint = resolvedHint;
      } catch {
        /* ignore read-only track stub */
      }
    } else if (!hintTrack.contentHint) {
      try {
        hintTrack.contentHint = 'motion';
      } catch {
        /* ignore read-only track stub */
      }
    }
  }

  private applyCodecPreferencesToTransceiver(
    pc: RTCPeerConnection,
    sender: RTCRtpSender,
    kind: MediaTrackKind = 'camera',
    session?: PeerSession,
  ): boolean {
    if (pc.signalingState !== 'stable') {
      if (session) session.pendingCodecPrefsReapply = true;
      return false;
    }
    if (
      typeof RTCRtpSender === 'undefined' ||
      typeof RTCRtpSender.getCapabilities !== 'function' ||
      typeof pc.getTransceivers !== 'function'
    ) {
      return false;
    }
    try {
      const transceiver = pc.getTransceivers().find((tr) => tr.sender === sender);
      if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return false;

      const sframeActive = this.isSframeActiveForSession(session);
      const forcedCodec = session?.forcedVideoCodec ?? null;
      const preferred = this.videoQuality.preferredCodec;
      const hdrPref = this.videoQuality.hdrMode === 'hdr10' || this.videoQuality.hdrMode === 'hlg';
      const sig = `${sframeActive ? '1' : '0'}|${kind}|${forcedCodec ?? ''}|${preferred ?? ''}|${hdrPref ? 'hdr' : 'sdr'}`;
      if (this.transceiverCodecSignatures.get(transceiver) === sig) {
        return false;
      }

      const txCaps = RTCRtpSender.getCapabilities('video');
      if (!txCaps || !Array.isArray(txCaps.codecs) || txCaps.codecs.length === 0) return false;

      const rxCaps =
        typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'
          ? RTCRtpReceiver.getCapabilities('video')
          : null;
      const candidateCodecs =
        rxCaps && Array.isArray(rxCaps.codecs) && rxCaps.codecs.length > 0
          ? intersectVideoCodecCapabilities(txCaps.codecs, rxCaps.codecs)
          : txCaps.codecs;
      if (candidateCodecs.length === 0) return false;

      const hasAnyH264 = candidateCodecs.some(
        (c) => String(c.mimeType ?? '').trim().toLowerCase() === 'video/h264',
      );
      const hasPm1H264 = candidateCodecs.some(
        (c) =>
          String(c.mimeType ?? '').trim().toLowerCase() === 'video/h264' &&
          isH264PacketizationMode1(c.sdpFmtpLine),
      );
      const ua =
        typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
      const androidNoHwH264 =
        !hasAnyH264 || (!hasPm1H264 && /Android/i.test(ua)) || isAndroidEmulatorUa(ua);

      const ordered = rankVideoCodecsForPeer(candidateCodecs, {
        kind,
        preferredCodec: preferred,
        sframeActive,
        androidNoHwH264,
        forcedCodec,
        hdr10BitPreferred: hdrPref,
      });
      if (ordered.length > 0) {
        transceiver.setCodecPreferences(ordered);
        this.transceiverCodecSignatures.set(transceiver, sig);
        return true;
      }
    } catch {
      /* engine may restrict setCodecPreferences after negotiation or for unsupported codecs */
    }
    return false;
  }

  private reapplySessionVideoCodecPreferences(session: PeerSession): boolean {
    if (session.disposed || session.pc.signalingState === 'closed') return false;
    if (session.pc.signalingState !== 'stable') {
      session.pendingCodecPrefsReapply = true;
      return false;
    }
    session.pendingCodecPrefsReapply = false;
    let changed = false;
    const handledSenders = new Set<RTCRtpSender>();
    for (const [kind, entry] of session.localSenders.entries()) {
      for (const sender of entry.senders) {
        if (!sender.track || sender.track.kind === 'video') {
          handledSenders.add(sender);
          if (this.applyCodecPreferencesToTransceiver(session.pc, sender, kind, session)) {
            changed = true;
          }
        }
      }
    }
    if (session.forcedVideoCodec && typeof session.pc.getTransceivers === 'function') {
      for (const tr of session.pc.getTransceivers()) {
        if (!tr || handledSenders.has(tr.sender)) continue;
        const trKind = tr.sender?.track?.kind ?? tr.receiver?.track?.kind;
        if (trKind === 'video') {
          if (this.applyCodecPreferencesToTransceiver(session.pc, tr.sender, 'camera', session)) {
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  private detachSenderCleanly(pc: RTCPeerConnection, sender: RTCRtpSender, kind: MediaTrackKind): boolean {
    let removed = false;
    try {
      if (typeof sender.replaceTrack === 'function') {
        void sender.replaceTrack(null).catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
    try {
      pc.removeTrack(sender);
      removed = true;
    } catch {
      /* already removed / pc closing */
    }
    if (kind === 'screen' && typeof pc.getTransceivers === 'function') {
      try {
        const tr = pc.getTransceivers().find((t) => t && t.sender === sender);
        if (tr) {
          const rxTrack = tr.receiver?.track;
          const hasLiveRemote = Boolean(rxTrack && rxTrack.readyState === 'live' && !rxTrack.muted);
          if (!hasLiveRemote && (tr.direction === 'sendonly' || tr.direction === 'sendrecv')) {
            tr.direction = 'inactive';
          }
        }
      } catch {
        /* ignore read-only or closed transceiver */
      }
    }
    return removed;
  }

  private applyLocalStream(session: PeerSession, kind: MediaTrackKind, stream: MediaStream | null): boolean {
    const pc = session.pc;
    if (session.disposed || pc.signalingState === 'closed') return false;
    if (stream && (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session))) {
      return false;
    }

    const entry = session.localSenders.get(kind);
    const tracks = stream ? stream.getTracks().filter((t) => t.readyState !== 'ended') : [];

    if (kind === 'screen' && stream && !entry && tracks.length > 0) {
      const hasRealIceLifecycle =
        typeof pc.iceConnectionState === 'string' || typeof pc.connectionState === 'string';
      if (hasRealIceLifecycle && !WebRtcPeerMesh.isDtlsTransportReadyForScreen(session)) {
        // Defer initial `m=video` screen-share attachment until DTLS/SCTP transport finishes connecting (~12ms).
        // Otherwise libwebrtc's `GoogCcNetworkController::OnNetworkRouteChanged` resets `x-google-start-bitrate`
        // back to 300 kbps when DTLS becomes writable, AND WebKit `VideoToolbox` never suffers a redundant re-offer!
        for (const t of tracks) {
          this.applyVideoContentHint(t, kind);
        }
        return false;
      }
    }

    if (entry && tracks.length > 0 && stream) {
      const curKinds = entry.senders.map((s) => s.track?.kind ?? '').sort().join(',');
      const nextKinds = tracks.map((t) => t.kind).sort().join(',');
      if (curKinds === nextKinds && entry.senders.every((s) => s.track)) {
        const pool = [...entry.senders];
        for (const t of tracks) {
          this.applyVideoContentHint(t, kind);
          const i = pool.findIndex((s) => s.track?.kind === t.kind);
          if (i < 0) continue;
          const sender = pool.splice(i, 1)[0];
          if (sender.track !== t) {
            void sender
              .replaceTrack(t)
              .then(() => this.tuneSender(sender, kind, t.kind, pc, session))
              .catch(() => undefined);
          } else {
            void this.tuneSender(sender, kind, t.kind, pc, session);
          }
        }
        // Preserve `entry.streamId` because `replaceTrack` does not renegotiate SDP msid!
        return false;
      }

      // Surgical track-set change (e.g. mid-stream screen audio toggled OFF -> 0 audio tracks, or toggled ON):
      // Preserve live matching-kind senders (so video never blinks!) while removing/adding only the changed track kind!
      if (kind === 'screen') {
        let modifiedSdpTracks = false;
        const keptSenders: RTCRtpSender[] = [];
        const unmatchedSenders = [...entry.senders];
        const tracksToAdd: MediaStreamTrack[] = [];

        for (const t of tracks) {
          this.applyVideoContentHint(t, kind);
          const matchIdx = unmatchedSenders.findIndex((s) => s.track?.kind === t.kind);
          if (matchIdx >= 0) {
            const sender = unmatchedSenders.splice(matchIdx, 1)[0];
            keptSenders.push(sender);
            if (sender.track !== t && typeof sender.replaceTrack === 'function') {
              void sender
                .replaceTrack(t)
                .then(() => this.tuneSender(sender, kind, t.kind, pc, session))
                .catch(() => undefined);
            } else {
              void this.tuneSender(sender, kind, t.kind, pc, session);
            }
          } else {
            tracksToAdd.push(t);
          }
        }

        // Remove any senders whose track kind was removed (e.g. screen audio toggled OFF!)
        for (const obsoleteSender of unmatchedSenders) {
          if (this.detachSenderCleanly(pc, obsoleteSender, kind)) {
            modifiedSdpTracks = true;
          }
        }

        // Add any newly enabled tracks (e.g. screen audio toggled ON!)
        for (const newTrack of tracksToAdd) {
          try {
            const sender = pc.addTrack(newTrack, stream);
            keptSenders.push(sender);
            modifiedSdpTracks = true;
            this.attachSenderSframeTransformIfSupported(session, sender, newTrack.kind);
            if (newTrack.kind === 'video') {
              this.applyCodecPreferencesToTransceiver(pc, sender, kind, session);
            }
            void this.tuneSender(sender, kind, newTrack.kind, pc, session);
          } catch {
            /* track already attached */
          }
        }

        if (keptSenders.length > 0) {
          session.localSenders.set(kind, { streamId: entry.streamId, senders: keptSenders });
        } else {
          session.localSenders.delete(kind);
        }
        if (modifiedSdpTracks) {
          session.forceNegotiation = true;
          void this.negotiate(session);
        }
        return modifiedSdpTracks;
      }
    }

    let modifiedSdpTracks = false;
    if (entry) {
      for (const sender of entry.senders) {
        if (this.detachSenderCleanly(pc, sender, kind)) {
          modifiedSdpTracks = true;
        }
      }
      session.localSenders.delete(kind);
    }

    if (!stream || tracks.length === 0) {
      if (modifiedSdpTracks) {
        session.forceNegotiation = true;
        void this.negotiate(session);
      }
      return modifiedSdpTracks;
    }

    const senders: RTCRtpSender[] = [];
    for (const t of tracks) {
      try {
        this.applyVideoContentHint(t, kind);
        const sender = pc.addTrack(t, stream);
        senders.push(sender);
        modifiedSdpTracks = true;
        this.attachSenderSframeTransformIfSupported(session, sender, t.kind);
        if (t.kind === 'video') {
          this.applyCodecPreferencesToTransceiver(pc, sender, kind, session);
        }
        void this.tuneSender(sender, kind, t.kind, pc, session);
      } catch {
        /* track already attached on this pc */
      }
    }
    if (senders.length > 0) {
      session.localSenders.set(kind, { streamId: stream.id, senders });
    }
    if (modifiedSdpTracks) {
      session.forceNegotiation = true;
      void this.negotiate(session);
    }
    return modifiedSdpTracks;
  }

  private tuneSender(
    sender: RTCRtpSender,
    kind: MediaTrackKind,
    mediaKind: string,
    pc?: RTCPeerConnection,
    session?: PeerSession,
  ): Promise<void> {
    const prev = this.senderTuneQueues.get(sender) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.tuneSenderSerialized(sender, kind, mediaKind, pc, session));
    this.senderTuneQueues.set(sender, next);
    return next;
  }

  private async tuneSenderSerialized(
    sender: RTCRtpSender,
    kind: MediaTrackKind,
    mediaKind: string,
    _pc?: RTCPeerConnection,
    session?: PeerSession,
  ): Promise<void> {
    if (session?.disposed) return;
    // IMPORTANT: Do NOT call `applyCodecPreferencesToTransceiver` inside `tuneSender`/`retuneSenders`!
    // `transceiver.setCodecPreferences(...)` re-triggers `pc.onnegotiationneeded` and causes ~250ms SDP offer storms.
    if (sender.track) {
      this.applyVideoContentHint(sender.track, kind);
    }
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    try {
      const params = sender.getParameters() as RTCRtpSendParameters & {
        degradationPreference?: RTCDegradationPreference;
      };
      if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) {
        return;
      }
      const enc = params.encodings[0] as RTCRtpEncodingParameters & {
        maxFramerate?: number;
        networkPriority?: RTCPriorityType;
        priority?: RTCPriorityType;
        scalabilityMode?: string;
      };
      const origEncKeys = new Set(Object.keys(enc));
      let targetMaxBitrate: number;
      let targetMaxFramerate: number | undefined;
      let targetScaleDown: number | undefined;
      let targetDegradation: RTCDegradationPreference | undefined;
      let targetScalabilityMode: string | null = null;
      if (mediaKind === 'audio') {
        const rawSoundshare =
          typeof this.videoQuality.soundshareOpusBitrateBps === 'number' &&
          Number.isFinite(this.videoQuality.soundshareOpusBitrateBps)
            ? clampOpusBitrate(this.videoQuality.soundshareOpusBitrateBps)
            : OPUS_SOUNDSHARE_MAX_BPS;
        const soundshareBps = Math.max(OPUS_SOUNDSHARE_MIN_BPS, Math.min(OPUS_SOUNDSHARE_MAX_BPS, rawSoundshare));
        targetMaxBitrate = kind === 'screen' ? soundshareBps : this.opusBitrateBps;
        enc.maxBitrate = targetMaxBitrate;
        if (!this.enginePrefersMinimalSenderParams) {
          enc.networkPriority = 'high';
          enc.priority = 'high';
        }
      } else {
        const targetFps = this.resolveTargetVideoFps(kind, sender.track);
        const hardCapBps =
          typeof this.videoQuality.hardUploadCapBps === 'number' && this.videoQuality.hardUploadCapBps > 500_000
            ? this.videoQuality.hardUploadCapBps
            : 0;
        if (kind === 'screen') {
          // Strict fixed-preset enforcement: ZERO downscaling, ZERO FPS drop, ZERO temporal SVC halving!
          const rawMaxBps =
            this.videoQuality.rateControlMode === 'cbr'
              ? (this.videoQuality.screenTargetBitrateBps ??
                this.videoQuality.screenMaxBitrateBps ??
                DEFAULT_SCREEN_MAX_BITRATE_BPS)
              : (this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS);
          const baseScreenBitrate = hardCapBps > 0 ? Math.min(rawMaxBps, hardCapBps) : rawMaxBps;
          targetDegradation = 'maintain-resolution';
          if (!this.enginePrefersMinimalSenderParams) {
            params.degradationPreference = 'maintain-resolution';
          }
          targetMaxFramerate = targetFps;
          targetMaxBitrate = baseScreenBitrate;
          targetScaleDown = 1.0;
          targetScalabilityMode = null;
        } else {
          const ecoActive = isEcoLowRamEnvironment();
          targetDegradation = 'maintain-framerate';
          if (!this.enginePrefersMinimalSenderParams) {
            params.degradationPreference = 'maintain-framerate';
          }
          targetMaxFramerate = ecoActive ? Math.min(targetFps, 30) : targetFps;
          const camBps = this.videoQuality.cameraMaxBitrateBps ?? DEFAULT_CAMERA_MAX_BITRATE_BPS;
          targetMaxBitrate = hardCapBps > 0 ? Math.min(camBps, hardCapBps) : camBps;
          targetScaleDown = 1.0;
          targetScalabilityMode = targetMaxFramerate >= 60 ? 'L1T3' : targetMaxFramerate >= 30 ? 'L1T2' : null;
        }
        enc.maxFramerate = targetMaxFramerate;
        enc.maxBitrate = targetMaxBitrate;
        enc.scaleResolutionDownBy = targetScaleDown;
        if (!this.enginePrefersMinimalSenderParams) {
          enc.networkPriority = 'high';
          enc.priority = 'high';
          if (targetScalabilityMode) {
            enc.scalabilityMode = targetScalabilityMode;
          } else if ('scalabilityMode' in enc && !origEncKeys.has('scalabilityMode')) {
            delete enc.scalabilityMode;
          }
        } else if ('scalabilityMode' in enc && !origEncKeys.has('scalabilityMode')) {
          delete enc.scalabilityMode;
        }
      }
      try {
        await sender.setParameters(params);
      } catch {
        // Tier 2: Some hardware H.264/HEVC encoders reject `scalabilityMode` while supporting `degradationPreference`.
        try {
          if (!this.enginePrefersMinimalSenderParams && mediaKind !== 'audio' && targetScalabilityMode) {
            const noSvcParams = sender.getParameters() as RTCRtpSendParameters & {
              degradationPreference?: RTCDegradationPreference;
            };
            if (noSvcParams && Array.isArray(noSvcParams.encodings) && noSvcParams.encodings.length > 0) {
              if (targetDegradation) {
                noSvcParams.degradationPreference = targetDegradation;
              }
              const noSvcEnc = noSvcParams.encodings[0] as RTCRtpEncodingParameters & {
                maxFramerate?: number;
                scalabilityMode?: string;
              };
              if (!origEncKeys.has('scalabilityMode')) {
                delete noSvcEnc.scalabilityMode;
              }
              noSvcEnc.maxBitrate = targetMaxBitrate;
              if (targetMaxFramerate !== undefined) noSvcEnc.maxFramerate = targetMaxFramerate;
              if (targetScaleDown !== undefined) noSvcEnc.scaleResolutionDownBy = targetScaleDown;
              await sender.setParameters(noSvcParams);
              return;
            }
          }
          throw new Error('fallback-tier-3');
        } catch {
          // Tier 3: WebKit / WKWebView rejects unknown fields (`degradationPreference`, `priority`, `networkPriority`, `scalabilityMode`).
          // Re-fetch parameters for a fresh transaction token and retry with only core encoding fields.
          const retryParams = sender.getParameters() as RTCRtpSendParameters & {
            degradationPreference?: RTCDegradationPreference;
          };
          if (!retryParams || !Array.isArray(retryParams.encodings) || retryParams.encodings.length === 0) {
            return;
          }
          delete retryParams.degradationPreference;
          const retryEnc = retryParams.encodings[0] as unknown as Record<string, unknown>;
          const allowedKeys = new Set([...origEncKeys, 'maxBitrate', 'maxFramerate', 'scaleResolutionDownBy']);
          allowedKeys.delete('scalabilityMode');
          for (const k of Object.keys(retryEnc)) {
            if (!allowedKeys.has(k)) {
              delete retryEnc[k];
            }
          }
          retryEnc.maxBitrate = targetMaxBitrate;
          if (mediaKind !== 'audio') {
            if (targetMaxFramerate !== undefined) retryEnc.maxFramerate = targetMaxFramerate;
            if (targetScaleDown !== undefined) retryEnc.scaleResolutionDownBy = targetScaleDown;
          }
          await sender.setParameters(retryParams);
          this.enginePrefersMinimalSenderParams = true;
        }
      }
    } catch {
      /* parameters not yet writable before SDP settles or unsupported field on engine */
    }
  }

  /** Re-applies smooth high-FPS / bitrate parameters ONLY once `signalingState === 'stable'` settles or connection opens. */
  private retuneSenders(session: PeerSession): void {
    if (session.disposed || session.pc.signalingState !== 'stable') return;
    for (const [kind, entry] of session.localSenders) {
      for (const sender of entry.senders) {
        if (sender.track) void this.tuneSender(sender, kind, sender.track.kind, session.pc, session);
      }
    }
  }

  private computeLocalNegotiationSignature(session: PeerSession): string {
    const senderParts: string[] = [];
    for (const kind of MEDIA_TRACK_KINDS) {
      const entry = session.localSenders.get(kind);
      if (!entry) continue;
      const tracksSig = entry.senders
        .map((s) => `${s.track?.kind ?? 'none'}:${s.track?.id ?? 'null'}:${s.track?.readyState ?? ''}`)
        .sort()
        .join(',');
      senderParts.push(`${kind}:${entry.streamId}:[${tracksSig}]`);
    }
    let trSig = '';
    if (typeof session.pc.getTransceivers === 'function') {
      try {
        trSig = session.pc
          .getTransceivers()
          .map((tr, idx) => `${tr?.mid ?? idx}:${tr?.direction ?? ''}:${tr?.sender?.track?.id ?? ''}`)
          .join(';');
      } catch {
        /* ignore */
      }
    }
    const dcSig = `${session.ksChannel ? 1 : 0},${session.swarmChannel ? 1 : 0},${session.ctrlChannel ? 1 : 0}`;
    return `${senderParts.join('|')}||tr:${trSig}||dc:${dcSig}||fc:${session.forcedVideoCodec ?? ''}||pref:${this.videoQuality.preferredCodec ?? ''}:${this.videoQuality.hdrMode ?? ''}||room:${this.activeCallRoomId ?? ''}`;
  }

  /* ----- Wire-Verified Stream Quality Contract (`stream_quality_contract` <-> `stream_delivery_report`) ----- */

  private buildLocalStreamQualityContract(active = true): StreamQualityContract | null {
    const now = Date.now();
    const screenStream = this.localStreams.get('screen') ?? null;
    if (!active || !screenStream) {
      return {
        v: 1,
        signalKind: 'stream_quality_contract',
        type: 'stream_quality_contract',
        targetWidth: 0,
        targetHeight: 0,
        targetFps: 0,
        codec: String(this.videoQuality.preferredCodec ?? 'H264Hw'),
        shareAudio: false,
        active: false,
        ts: now,
      };
    }
    const videoTrack = screenStream.getVideoTracks?.().find((t) => t.readyState !== 'ended') ?? null;
    if (!videoTrack) return null;
    const settings = typeof videoTrack.getSettings === 'function' ? videoTrack.getSettings() : {};
    const targetWidth =
      typeof settings?.width === 'number' && Number.isFinite(settings.width) && settings.width > 0
        ? Math.round(settings.width)
        : 1920;
    const targetHeight =
      typeof settings?.height === 'number' && Number.isFinite(settings.height) && settings.height > 0
        ? Math.round(settings.height)
        : 1080;
    const targetFps = this.resolveTargetVideoFps('screen', videoTrack);
    const codec = String(this.videoQuality.preferredCodec ?? 'H264Hw');
    const shareAudio = Boolean(screenStream.getAudioTracks?.().some((t) => t.readyState !== 'ended'));
    return {
      v: 1,
      signalKind: 'stream_quality_contract',
      type: 'stream_quality_contract',
      targetWidth,
      targetHeight,
      targetFps,
      codec,
      shareAudio,
      active: true,
      ts: now,
    };
  }

  private async sendStreamQualityContract(
    session: PeerSession,
    active = true,
    includeRelayFallback = true,
  ): Promise<void> {
    if (session.disposed || session.pc.signalingState === 'closed') return;
    if (active && (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session))) return;
    const contract = this.buildLocalStreamQualityContract(active);
    if (!contract) return;
    this.sendCtrlDcJson(session, contract as unknown as Record<string, unknown>);
    if (includeRelayFallback && session.ctrlChannel?.readyState !== 'open') {
      await this.sendSignal(session.groupId, {
        v: 1,
        type: 'stream_quality_contract',
        signalKind: 'stream_quality_contract',
        fromNonce: this.client.nonce,
        fromHandle: this.client.handle,
        fromWireLeaf: this.client.wireLeaf,
        toNonce: session.remoteNonce,
        targetWidth: contract.targetWidth,
        targetHeight: contract.targetHeight,
        targetFps: contract.targetFps,
        codec: contract.codec,
        shareAudio: contract.shareAudio,
        active: contract.active,
        ...this.roomScopeSignalFields(),
        ts: contract.ts,
      });
    }
  }

  private broadcastStreamQualityContract(active = true): void {
    if (!this.supported) return;
    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.signalingState === 'closed') continue;
      if (active && (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session))) continue;
      void this.sendStreamQualityContract(session, active, true);
    }
  }

  private handleIncomingStreamQualityContract(session: PeerSession, raw: Record<string, unknown>): void {
    const isActive = raw.active !== false && Number(raw.targetWidth ?? 0) > 0 && Number(raw.targetHeight ?? 0) > 0;
    if (!isActive) {
      session.remoteStreamContract = null;
      session.consecutiveZeroRxContractChecks = 0;
      session.lastDeliveryVerifiedLoggedKey = '';
      return;
    }
    const contract: StreamQualityContract = {
      v: 1,
      signalKind: 'stream_quality_contract',
      type: 'stream_quality_contract',
      targetWidth: Math.round(Number(raw.targetWidth)),
      targetHeight: Math.round(Number(raw.targetHeight)),
      targetFps: clampFps(Number(raw.targetFps ?? 60)),
      codec: String(raw.codec ?? 'H264Hw'),
      shareAudio: Boolean(raw.shareAudio),
      active: true,
      ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    };
    session.remoteStreamContract = contract;
    session.consecutiveZeroRxContractChecks = 0;
    session.lastDeliveryVerifiedLoggedKey = '';
    logCallTelemetry('stream', 'stream_quality_contract', {
      peerHandle: session.remoteHandle,
      targetWidth: contract.targetWidth,
      targetHeight: contract.targetHeight,
      targetFps: contract.targetFps,
      codec: contract.codec,
      shareAudio: contract.shareAudio,
    });
  }

  private handleIncomingStreamDeliveryReport(session: PeerSession, raw: Record<string, unknown>): void {
    const deliveredWidth = Math.max(0, Math.round(Number(raw.deliveredWidth ?? 0)));
    const deliveredHeight = Math.max(0, Math.round(Number(raw.deliveredHeight ?? 0)));
    const decodedFps = Math.max(0, Number(Number(raw.decodedFps ?? 0).toFixed(1)));
    const videoCodec = String(raw.videoCodec ?? 'unknown');
    const rxVideoBitrateKbps = Math.max(0, Number(Number(raw.rxVideoBitrateKbps ?? 0).toFixed(1)));
    const framesDropped = Math.max(0, Math.round(Number(raw.framesDropped ?? 0)));
    const contractMatched = Boolean(raw.contractMatched);
    const report: StreamDeliveryReport = {
      v: 1,
      signalKind: 'stream_delivery_report',
      type: 'stream_delivery_report',
      deliveredWidth,
      deliveredHeight,
      decodedFps,
      videoCodec,
      rxVideoBitrateKbps,
      framesDropped,
      contractMatched,
      ...(typeof raw.targetWidth === 'number' ? { targetWidth: Math.round(raw.targetWidth) } : {}),
      ...(typeof raw.targetHeight === 'number' ? { targetHeight: Math.round(raw.targetHeight) } : {}),
      ...(typeof raw.targetFps === 'number' ? { targetFps: Math.round(raw.targetFps) } : {}),
      ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    };
    session.lastRemoteDeliveryReport = report;
    if (deliveredWidth > 0 && deliveredHeight > 0) {
      session.nackRecoveryAttempts = 0;
      const logKey = `tx:${deliveredWidth}x${deliveredHeight}:${contractMatched ? '1' : '0'}:${videoCodec}`;
      if (session.lastDeliveryVerifiedLoggedKey !== logKey) {
        session.lastDeliveryVerifiedLoggedKey = logKey;
        logCallTelemetry('stream', contractMatched ? 'stream_delivery_verified' : 'stream_delivery_stall', {
          peerHandle: session.remoteHandle,
          role: 'sender',
          deliveredWidth,
          deliveredHeight,
          decodedFps,
          videoCodec,
          rxVideoBitrateKbps,
          framesDropped,
          contractMatched,
        });
      }
    } else if (this.localStreams.has('screen')) {
      logCallTelemetry('stream', 'stream_delivery_stall', {
        peerHandle: session.remoteHandle,
        role: 'sender',
        deliveredWidth,
        deliveredHeight,
        decodedFps,
        videoCodec,
        rxVideoBitrateKbps,
        framesDropped,
        contractMatched: false,
      });
    }
  }

  private handleIncomingStreamDeliveryNack(session: PeerSession, raw: Record<string, unknown>): void {
    if (session.disposed || session.pc.signalingState === 'closed') return;
    const screenStream = this.localStreams.get('screen') ?? null;
    if (!screenStream || !this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session)) return;
    const now = Date.now();
    if (now - session.lastDeliveryNackHandledAtMs < 2500) return;
    session.lastDeliveryNackHandledAtMs = now;
    session.nackRecoveryAttempts += 1;

    const reason = String(raw.reason ?? 'zero_rx_frames');
    const consecutiveZeroChecks = Math.max(0, Math.round(Number(raw.consecutiveZeroChecks ?? 2)));
    const curMime = String(session.negotiatedPrimaryVideoMime || '').toLowerCase();

    // Ensure local screen stream is attached if a prior glare/race left it unattached
    if (!session.localSenders.has('screen')) {
      this.applyLocalStream(session, 'screen', screenStream);
      logCallTelemetry('stream', 'stream_delivery_stall', {
        peerHandle: session.remoteHandle,
        role: 'sender_nack_reattach',
        reason,
        consecutiveZeroChecks,
      });
      return;
    }

    // Trigger immediate IDR keyframe via replaceTrack on first NACK, and escalate codec recovery on undecodable bitstream or repeat NACK
    const screenEntry = session.localSenders.get('screen');
    const videoSender = screenEntry?.senders.find((s) => s.track?.kind === 'video');
    if (videoSender?.track && typeof videoSender.replaceTrack === 'function') {
      void videoSender.replaceTrack(videoSender.track).catch(() => undefined);
    }
    this.pushEpochRingToSframeWorker(session.groupId, this.client.getEpoch(session.groupId));

    const shouldEscalateCodec =
      reason === 'undecodable_bitstream' ||
      session.nackRecoveryAttempts >= 2 ||
      consecutiveZeroChecks >= 4;

    if (shouldEscalateCodec && session.watchdogFallbackStage < 2) {
      const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
      const canTryH264 =
        session.watchdogFallbackStage === 0 &&
        curMime !== 'video/h264' &&
        session.forcedVideoCodec !== 'video/h264' &&
        !isAndroidEmulatorUa(ua);
      if (canTryH264) {
        session.watchdogFallbackStage = 1;
        session.forcedVideoCodec = 'video/h264';
      } else {
        session.watchdogFallbackStage = 2;
        session.forcedVideoCodec = 'video/vp8';
      }
      this.reapplySessionVideoCodecPreferences(session);
    }

    logCallTelemetry('stream', 'stream_delivery_stall', {
      peerHandle: session.remoteHandle,
      role: 'sender_nack_recovery',
      reason,
      consecutiveZeroChecks,
      prevCodec: curMime || 'unknown',
      nextForcedCodec: session.forcedVideoCodec,
      attempt: session.nackRecoveryAttempts,
    });

    session.forceNegotiation = true;
    void this.negotiate(session);
  }

  private findTransceiverMid(pc: RTCPeerConnection, sender: RTCRtpSender): string | undefined {
    if (typeof pc.getTransceivers !== 'function') return undefined;
    try {
      const tr = pc.getTransceivers().find((item) => item && item.sender === sender);
      return typeof tr?.mid === 'string' && tr.mid.length > 0 ? tr.mid : undefined;
    } catch {
      return undefined;
    }
  }

  private trackMetaFor(session: PeerSession): TrackMetaEntry[] {
    const out: TrackMetaEntry[] = [];
    for (const [kind, entry] of session.localSenders) {
      for (const sender of entry.senders) {
        if (!sender.track || sender.track.readyState === 'ended') continue;
        const mid = this.findTransceiverMid(session.pc, sender);
        const item: TrackMetaEntry = {
          type: 'track_meta',
          streamId: entry.streamId,
          trackId: sender.track.id ?? '',
          kind,
          handle: this.client.handle,
        };
        if (mid !== undefined) item.mid = mid;
        out.push(item);
      }
    }
    return out;
  }

  private metaTracksFor(session: PeerSession, endedKind?: MediaTrackKind): MetaTrackDescriptor[] {
    const out: MetaTrackDescriptor[] = this.trackMetaFor(session).map((t) => {
      const desc: MetaTrackDescriptor = {
        streamId: t.streamId,
        trackId: t.trackId,
        kind: t.kind,
      };
      if (t.mid !== undefined) desc.mid = t.mid;
      return desc;
    });
    if (endedKind) {
      out.push({ streamId: '', trackId: '', kind: endedKind, ended: true });
    }
    return out;
  }

  private roomScopeSignalFields(): Pick<
    WebRtcSignalPayload,
    'callRoomId' | 'roomScoped' | 'sframeTransformSupported'
  > {
    const fields: Pick<WebRtcSignalPayload, 'callRoomId' | 'roomScoped' | 'sframeTransformSupported'> = {
      sframeTransformSupported: this.sframeTransformCapable,
    };
    if (this.roomScopingEnabled) {
      fields.roomScoped = true;
      fields.callRoomId = this.activeCallRoomId;
    }
    return fields;
  }

  private buildAnnouncePayload(toNonce?: string): WebRtcSignalPayload {
    return {
      v: 1,
      type: 'peer-announce',
      signalKind: 'peer-announce',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      toNonce,
      ...this.roomScopeSignalFields(),
      ts: Date.now(),
    };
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

  private async sendRoomAndTrackMeta(session: PeerSession, endedKind?: MediaTrackKind): Promise<void> {
    await this.sendTrackMeta(session, endedKind);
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
    const scopeFields = this.roomScopeSignalFields();

    // Dual-path 1: direct `nt98-ctrl` DataChannel when open
    this.sendCtrlDcJson(session, {
      v: 1,
      signalKind: 'track_meta',
      type: 'track_meta',
      tracks,
      metaTracks,
      ...scopeFields,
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
      ...scopeFields,
      ts: Date.now(),
    });
  }

  private async sendTrackMetaRequest(session: PeerSession): Promise<void> {
    if (session.disposed) return;
    const scopeFields = this.roomScopeSignalFields();
    this.sendCtrlDcJson(session, {
      v: 1,
      signalKind: 'track_meta_request',
      type: 'track_meta_request',
      ...scopeFields,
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
      ...scopeFields,
      ts: Date.now(),
    });
  }

  /** Apply a peer's encrypted track-role map (`metaTracks` or `tracks`, including `mid`) and rebind streams. */
  private applyRemoteTrackMeta(
    session: PeerSession,
    rawTracks?: unknown,
    rawMetaTracks?: unknown,
  ): void {
    const combined: Array<{ streamId: string; trackId: string; mid?: string; kind: MediaTrackKind; ended?: boolean }> =
      [];
    const seenKeys = new Set<string>();

    const ingestList = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (const item of list.slice(0, 24)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<TrackMetaEntry & MetaTrackDescriptor>;
        if (!isMediaTrackKind(rec.kind)) continue;
        const streamId = typeof rec.streamId === 'string' ? rec.streamId : '';
        const trackId = typeof rec.trackId === 'string' ? rec.trackId : '';
        const mid = typeof rec.mid === 'string' && rec.mid.length > 0 ? rec.mid : undefined;
        const ended = Boolean(rec.ended);
        const dedupKey = `${rec.kind}|${streamId}|${trackId}|${mid ?? ''}|${ended ? '1' : '0'}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        combined.push({ streamId, trackId, mid, kind: rec.kind, ended });
      }
    };

    ingestList(rawMetaTracks);
    ingestList(rawTracks);
    if (combined.length === 0 && !Array.isArray(rawMetaTracks) && !Array.isArray(rawTracks)) return;

    const eligible = this.isPeerEligibleForMedia(session);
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
      if (meta.mid) {
        session.remoteMidKinds.set(meta.mid, meta.kind);
      }

      // Resolve matching remote stream by `mid`, `streamId`, OR `trackId`
      let matchedStream: MediaStream | undefined = meta.mid ? session.remoteMidStreams.get(meta.mid) : undefined;
      if (!matchedStream && meta.streamId) {
        matchedStream = session.remoteStreams.get(meta.streamId);
      }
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

      if (matchedStream && eligible) {
        if (prevKind && prevKind !== meta.kind && session.remoteTiles.get(prevKind) === matchedStream.id) {
          this.endRemoteTile(session, prevKind);
          // If an audio transceiver was provisionally bound to 'voice' before being reclassified as 'screen' audio,
          // immediately re-bind any remaining true 'voice' stream for this peer so voice playback is uninterrupted.
          for (const [otherId, otherStream] of session.remoteStreams.entries()) {
            if (
              otherId !== matchedStream.id &&
              session.remoteKinds.get(otherId) === prevKind &&
              otherStream.getTracks().some((t) => t.readyState !== 'ended')
            ) {
              this.bindRemoteTile(session, prevKind, otherStream);
              break;
            }
          }
        }
        this.bindRemoteTile(session, meta.kind, matchedStream);
      }
    }

    if (eligible && activeVideoKinds.length === 1) {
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

    for (const endedKind of explicitlyEndedKinds) {
      if (!activeKinds.has(endedKind)) {
        this.endRemoteTile(session, endedKind);
      }
    }
    if (combined.length > 0) {
      for (const [kind, tileStreamId] of [...session.remoteTiles.entries()]) {
        const isAuthoritativeTile =
          session.authoritativeRemoteStreams.has(tileStreamId) ||
          (kind === 'screen' &&
            session.screenComposite !== null &&
            tileStreamId === session.screenComposite.id &&
            [...session.authoritativeRemoteStreams].some((sid) => session.remoteKinds.get(sid) === 'screen'));
        if (!activeKinds.has(kind) && isAuthoritativeTile) {
          this.endRemoteTile(session, kind);
        }
      }
    }
  }

  private bindRemoteTile(session: PeerSession, kind: MediaTrackKind, stream: MediaStream): void {
    if (!this.isPeerEligibleForMedia(session)) return;

    // When a screen share carries BOTH a video transceiver and a system-audio transceiver that arrived on
    // distinct Unified Plan MediaStream objects, merge all live tracks mapped to `kind` into one cached
    // per-session composite MediaStream in place so `srcObject` is never rebuilt on subsequent re-binds.
    let finalStream: MediaStream = stream;
    if (kind === 'screen' && typeof MediaStream !== 'undefined') {
      const sameKindStreams = [...session.remoteStreams.values()].filter(
        (s) =>
          session.remoteKinds.get(s.id) === 'screen' &&
          s.getTracks().some((t) => t.readyState !== 'ended'),
      );
      if (!sameKindStreams.includes(stream) && stream.getTracks().some((t) => t.readyState !== 'ended')) {
        sameKindStreams.push(stream);
      }
      const hasLiveScreenVideo = sameKindStreams.some((s) =>
        s.getVideoTracks().some((t) => t.readyState !== 'ended'),
      );
      if (!hasLiveScreenVideo) {
        if (session.remoteTiles.has('screen')) {
          this.endRemoteTile(session, 'screen');
        }
        return;
      }
      const compositeCurrentlyBound =
        session.screenComposite !== null && session.boundRemoteTiles.get('screen')?.stream === session.screenComposite;
      if (sameKindStreams.length > 1 || compositeCurrentlyBound) {
        const uniqueTracks = new Map<string, MediaStreamTrack>();
        for (const s of sameKindStreams) {
          for (const tr of s.getTracks()) {
            if (tr.readyState !== 'ended') {
              uniqueTracks.set(tr.id || `${tr.kind}:${uniqueTracks.size}`, tr);
            }
          }
        }
        const desiredTracks = [...uniqueTracks.values()];
        const preferredBase =
          sameKindStreams.find((s) => s.getVideoTracks().some((t) => t.readyState !== 'ended')) ?? stream;
        const baseTrackSet = new Set(preferredBase.getTracks());
        const allAlreadyInBase = !compositeCurrentlyBound && desiredTracks.every((t) => baseTrackSet.has(t));
        if (allAlreadyInBase) {
          finalStream = preferredBase;
        } else {
          if (!session.screenComposite) {
            session.screenComposite = new MediaStream();
          }
          const composite = session.screenComposite;
          const desiredSet = new Set(desiredTracks);
          for (const existingTrack of [...composite.getTracks()]) {
            if (!desiredSet.has(existingTrack) || existingTrack.readyState === 'ended') {
              composite.removeTrack(existingTrack);
            }
          }
          const currentSet = new Set(composite.getTracks());
          for (const tr of desiredTracks) {
            if (!currentSet.has(tr)) {
              composite.addTrack(tr);
            }
          }
          finalStream = composite;
        }
      }
    }

    session.remoteTiles.set(kind, finalStream.id);
    const peerHandle = session.remoteHandle;
    const liveTracks = finalStream.getTracks().filter((t) => t.readyState !== 'ended');
    const prevBound = session.boundRemoteTiles.get(kind);
    if (
      prevBound &&
      prevBound.stream === finalStream &&
      prevBound.peerHandle === peerHandle &&
      prevBound.tracks.size === liveTracks.length &&
      liveTracks.every((t) => prevBound.tracks.has(t))
    ) {
      return;
    }
    session.boundRemoteTiles.set(kind, {
      stream: finalStream,
      peerHandle,
      tracks: new Set(liveTracks),
    });

    try {
      this.onRemoteTrack?.({
        tileId: `${peerHandle}:${kind}`,
        peerHandle,
        kind,
        stream: finalStream,
        updatedAtMs: Date.now(),
        callRoomId: session.remoteCallRoomId ?? this.activeCallRoomId,
      });
    } catch {
      /* UI handler errors must never break signaling */
    }
  }

  private endRemoteTile(session: PeerSession, kind: MediaTrackKind): void {
    const hadTile = session.remoteTiles.has(kind);
    session.remoteTiles.delete(kind);
    session.boundRemoteTiles.delete(kind);
    if (kind === 'screen') {
      session.remoteStreamContract = null;
      session.consecutiveZeroRxContractChecks = 0;
      session.lastDeliveryVerifiedLoggedKey = '';
      if (session.screenComposite) {
        for (const tr of [...session.screenComposite.getTracks()]) {
          try {
            session.screenComposite.removeTrack(tr);
          } catch {
            /* ignore */
          }
        }
        session.screenComposite = null;
      }
    }
    if (!hadTile) return;
    const peerHandle = session.remoteHandle;
    try {
      this.onRemoteTrackEnded?.(`${peerHandle}:${kind}`, peerHandle, kind);
    } catch {
      /* ignore UI handler errors */
    }
  }

  private drainRemoteStreamCleanups(session: PeerSession, streamId: string): void {
    const list = session.remoteMediaCleanupByStream.get(streamId);
    if (!list) return;
    session.remoteMediaCleanupByStream.delete(streamId);
    for (const fn of list) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  private dropRemoteStream(session: PeerSession, stream: MediaStream): void {
    const kind = session.remoteKinds.get(stream.id);
    this.drainRemoteStreamCleanups(session, stream.id);
    session.remoteStreams.delete(stream.id);
    session.authoritativeRemoteStreams.delete(stream.id);
    for (const [mid, s] of [...session.remoteMidStreams.entries()]) {
      if (s.id === stream.id) session.remoteMidStreams.delete(mid);
    }
    if (!kind) return;
    const remainingSameKind = [...session.remoteStreams.values()].find(
      (s) =>
        session.remoteKinds.get(s.id) === kind &&
        (kind === 'screen'
          ? s.getVideoTracks().some((t) => t.readyState !== 'ended')
          : s.getTracks().some((t) => t.readyState !== 'ended')),
    );
    if (remainingSameKind) {
      if (session.remoteTiles.has(kind)) {
        this.bindRemoteTile(session, kind, remainingSameKind);
      }
      return;
    }
    const activeTileStreamId = session.remoteTiles.get(kind);
    if (
      activeTileStreamId === stream.id ||
      (kind === 'screen' && session.screenComposite !== null && activeTileStreamId === session.screenComposite.id)
    ) {
      this.endRemoteTile(session, kind);
    }
  }

  private applyReceiverPlayoutDelay(receiver: RTCRtpReceiver): void {
    const configuredDelayMs = this.videoQuality.receiverPlayoutDelayMs;
    const isVideoTrack = receiver?.track?.kind === 'video';
    const delayMsRaw =
      typeof configuredDelayMs === 'number' && Number.isFinite(configuredDelayMs)
        ? configuredDelayMs
        : isVideoTrack
          ? 0
          : undefined;
    if (typeof delayMsRaw !== 'number' || !Number.isFinite(delayMsRaw)) return;
    const clampedMs = Math.max(0, Math.min(500, Math.round(delayMsRaw)));
    const rxExt = receiver as RTCRtpReceiver & {
      playoutDelayHint?: number;
      jitterBufferTarget?: number;
    };
    try {
      if ('playoutDelayHint' in rxExt) {
        rxExt.playoutDelayHint = Number((clampedMs / 1000).toFixed(3));
      }
    } catch {
      /* read-only or unsupported on engine */
    }
    try {
      if ('jitterBufferTarget' in rxExt) {
        rxExt.jitterBufferTarget = clampedMs;
      }
    } catch {
      /* read-only or unsupported on engine */
    }
  }

  private retuneReceivers(session: PeerSession): void {
    if (typeof session.pc.getReceivers !== 'function') return;
    try {
      for (const rx of session.pc.getReceivers()) {
        if (rx) this.applyReceiverPlayoutDelay(rx);
      }
    } catch {
      /* ignore */
    }
  }

  private handleRemoteTrack(session: PeerSession, ev: RTCTrackEvent): void {
    if (ev.receiver) {
      this.attachReceiverSframeTransformIfSupported(session, ev.receiver, ev.track?.kind ?? 'video');
      this.applyReceiverPlayoutDelay(ev.receiver);
    }

    let stream: MediaStream | null = ev.streams && ev.streams[0] ? ev.streams[0] : null;
    if (!stream) {
      if (typeof MediaStream === 'undefined') return;
      stream = new MediaStream([ev.track]);
    }
    const s = stream;
    const firstSight = !session.remoteStreams.has(s.id);
    session.remoteStreams.set(s.id, s);

    const mid = typeof ev.transceiver?.mid === 'string' && ev.transceiver.mid.length > 0 ? ev.transceiver.mid : null;
    if (mid) {
      session.remoteMidStreams.set(mid, s);
    }

    let streamCleanups = session.remoteMediaCleanupByStream.get(s.id);
    if (!streamCleanups) {
      streamCleanups = [];
      session.remoteMediaCleanupByStream.set(s.id, streamCleanups);
    }
    const onTrackEnded = () => {
      if (!s.getTracks().some((t) => t.readyState !== 'ended')) this.dropRemoteStream(session, s);
      else if (session.remoteKinds.get(s.id) === 'screen' && session.remoteTiles.has('screen')) {
        this.bindRemoteTile(session, 'screen', s);
      }
    };
    ev.track.addEventListener('ended', onTrackEnded);
    streamCleanups.push(() => ev.track.removeEventListener('ended', onTrackEnded));
    if (firstSight) {
      const onRemoveTrack = () => {
        if (s.getTracks().length === 0) this.dropRemoteStream(session, s);
        else if (session.remoteKinds.get(s.id) === 'screen' && session.remoteTiles.has('screen')) {
          this.bindRemoteTile(session, 'screen', s);
        }
      };
      s.addEventListener('removetrack', onRemoveTrack);
      streamCleanups.push(() => s.removeEventListener('removetrack', onRemoveTrack));
    }

    const knownByMid = mid ? session.remoteMidKinds.get(mid) : undefined;
    const knownByStream = session.remoteKinds.get(s.id);
    const knownByTrack = ev.track?.id ? session.remoteTrackKinds.get(ev.track.id) : undefined;
    const authoritative =
      knownByMid ??
      (knownByStream && session.authoritativeRemoteStreams.has(s.id) ? knownByStream : undefined) ??
      knownByTrack;

    if (authoritative) {
      session.remoteKinds.set(s.id, authoritative);
      session.authoritativeRemoteStreams.add(s.id);
      this.bindRemoteTile(session, authoritative, s);
      return;
    }

    if (knownByStream) {
      // If screen-share system audio arrived on the shared MediaStream before its video track, upgrade provisional
      // 'voice' classification to 'screen' and restore any separate mic 'voice' stream!
      if (
        knownByStream === 'voice' &&
        !session.authoritativeRemoteStreams.has(s.id) &&
        ev.track.kind === 'video'
      ) {
        session.remoteKinds.set(s.id, 'screen');
        if (session.remoteTiles.get('voice') === s.id) {
          this.endRemoteTile(session, 'voice');
          for (const [otherId, otherStream] of session.remoteStreams.entries()) {
            if (
              otherId !== s.id &&
              session.remoteKinds.get(otherId) === 'voice' &&
              otherStream.getTracks().some((t) => t.readyState !== 'ended')
            ) {
              this.bindRemoteTile(session, 'voice', otherStream);
              break;
            }
          }
        }
        this.bindRemoteTile(session, 'screen', s);
        void this.sendTrackMetaRequest(session);
        return;
      }
      this.bindRemoteTile(session, knownByStream, s);
      void this.sendTrackMetaRequest(session);
      return;
    }

    const existingCamId = session.remoteTiles.get('camera');
    const activeCamId = existingCamId && session.remoteStreams.has(existingCamId) ? existingCamId : null;
    const existingVoiceId = session.remoteTiles.get('voice');
    const activeVoiceId = existingVoiceId && session.remoteStreams.has(existingVoiceId) ? existingVoiceId : null;
    const hasVideoSibling = s.getVideoTracks().some((t) => t.readyState !== 'ended');
    const provisionalKind = classifyUntaggedRemoteTrack({
      mediaKind: ev.track.kind,
      trackLabel: ev.track.label,
      existingCameraStreamId: activeCamId,
      existingVoiceStreamId: activeVoiceId,
      hasVideoSibling,
      streamId: s.id,
    });

    session.remoteKinds.set(s.id, provisionalKind);
    this.bindRemoteTile(session, provisionalKind, s);
    if (ev.track.kind === 'video' || provisionalKind === 'screen') {
      void this.sendTrackMetaRequest(session);
    }
  }

  /* ----- WebRTC Encoded Transform RFC 9605 AES-128-GCM SFrame Media Encryption ----- */

  private noteSframeGroupEpoch(groupId: string, epoch: number): void {
    const now = Date.now();
    let rec = this.sframeEpochGrace.get(groupId);
    if (!rec) {
      rec = { newest: epoch, previousNewest: -1, advancedAtMs: 0, epochs: new Map() };
      this.sframeEpochGrace.set(groupId, rec);
    }
    if (epoch > rec.newest) {
      if (rec.newest >= 0 && rec.epochs.has(rec.newest)) {
        rec.previousNewest = rec.newest;
        rec.advancedAtMs = now;
      }
      for (const [e, sup] of rec.epochs.entries()) {
        if (e < epoch && sup === null) rec.epochs.set(e, now);
      }
      rec.newest = epoch;
    }
    if (!rec.epochs.has(epoch)) {
      rec.epochs.set(epoch, epoch < rec.newest ? now : null);
    }
    for (const [e, sup] of [...rec.epochs.entries()]) {
      const tooOldByRing = e <= rec.newest - SFRAME_RING_SIZE;
      const tooOldByGrace = sup !== null && now - sup > SFRAME_EPOCH_GRACE_MS;
      if (tooOldByRing || tooOldByGrace) {
        rec.epochs.delete(e);
        const prefix = `${groupId}:${e}:`;
        for (const k of [...this.sframeKeyCache.keys()]) {
          if (k.startsWith(prefix)) this.sframeKeyCache.delete(k);
        }
        for (const k of [...this.sframeOutboundCounters.keys()]) {
          if (k.startsWith(prefix)) this.sframeOutboundCounters.delete(k);
        }
        for (const sess of this.peers.values()) {
          for (const k of [...sess.sframeReplayWindows.keys()]) {
            if (k.startsWith(prefix) || k.startsWith(`v:${prefix}`) || k.startsWith(`a:${prefix}`)) {
              sess.sframeReplayWindows.delete(k);
            }
          }
        }
      }
    }
  }

  /**
   * Resolves the outbound SFrame epoch for `groupId`, honoring a 250ms sender switch grace
   * when rotating mid-call so remote peers receive the MLS commit before RTP frames flip epochs.
   */
  private resolveSframeSendEpoch(groupId: string, curEpoch: number, now = Date.now()): number {
    this.noteSframeGroupEpoch(groupId, curEpoch);
    const rec = this.sframeEpochGrace.get(groupId);
    if (
      rec &&
      rec.previousNewest >= 0 &&
      rec.previousNewest < rec.newest &&
      now - rec.advancedAtMs < SFRAME_SENDER_EPOCH_GRACE_MS &&
      !this.isSframeEpochEvicted(groupId, rec.previousNewest)
    ) {
      return rec.previousNewest;
    }
    return curEpoch;
  }

  private nextSframeOutboundCounter(ctrKey: string): bigint {
    let prev = this.sframeOutboundCounters.get(ctrKey);
    if (prev === undefined) {
      const rand = new Uint32Array(1);
      crypto.getRandomValues(rand);
      prev = BigInt(rand[0]) << 16n;
    }
    const next = prev + 1n;
    this.sframeOutboundCounters.set(ctrKey, next);
    return next;
  }

  private isSframeEpochEvicted(groupId: string, epoch: number): boolean {
    const rec = this.sframeEpochGrace.get(groupId);
    if (!rec) return false;
    if (epoch <= rec.newest - SFRAME_RING_SIZE) return true;
    const sup = rec.epochs.get(epoch);
    return sup !== undefined && sup !== null && Date.now() - sup > SFRAME_EPOCH_GRACE_MS;
  }

  private deriveSframeMediaKey(groupId: string, epoch: number, leaf: number): Promise<SframeMediaCipherKey> {
    this.noteSframeGroupEpoch(groupId, epoch);
    const kid = composeMlsKid(leaf, epoch);
    const cacheId = `${groupId}:${epoch}:${kid.toString()}`;
    let p = this.sframeKeyCache.get(cacheId);
    if (!p) {
      p = (async () => {
        const epochKeys = await this.client.keysFor(groupId, epoch);
        return deriveRfc9605SframeKeyAndSalt(epochKeys.sframeBase, kid);
      })().catch((err) => {
        this.sframeKeyCache.delete(cacheId);
        throw err;
      });
      this.sframeKeyCache.set(cacheId, p);
      if (this.sframeKeyCache.size > 128) {
        const oldest = this.sframeKeyCache.keys().next().value;
        if (oldest !== undefined) this.sframeKeyCache.delete(oldest);
      }
    }
    return p;
  }

  private ensureSframeScriptWorker(): Worker | null {
    if (this.sframeScriptWorker) return this.sframeScriptWorker;
    if (this.sframeScriptWorkerFailed || !isScriptTransformSupported()) return null;
    try {
      const blob = new Blob([SFRAME_SCRIPT_TRANSFORM_WORKER_SRC], { type: 'text/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      const worker = new Worker(blobUrl);
      worker.onmessage = (ev: MessageEvent<unknown>) => {
        const msg = ev.data as { op?: string; sessionId?: string; active?: boolean; groupId?: string } | null;
        if (!msg || typeof msg !== 'object') return;
        if (msg.op === 'transform-active' && typeof msg.sessionId === 'string') {
          const sess = this.peers.get(msg.sessionId);
          if (sess && !sess.disposed) {
            const nextActive = Boolean(msg.active) && sess.remoteSframeTransformSupported;
            if (sess.sframeTransformActive !== nextActive) {
              sess.sframeTransformActive = nextActive;
              this.emitStats();
            }
          }
          return;
        }
        if (msg.op === 'sframe-diag' && (msg as { diag?: Record<string, unknown> }).diag) {
          this.sframeVideoDiag = {
            ...this.sframeVideoDiag,
            ...((msg as { diag: Record<string, unknown> }).diag as typeof this.sframeVideoDiag),
          };
          return;
        }
        if (msg.op === 'request-epoch' && typeof msg.groupId === 'string' && msg.groupId) {
          const cur = this.client.getEpoch(msg.groupId);
          this.pushEpochRingToSframeWorker(msg.groupId, cur);
        }
      };
      worker.onerror = () => {
        this.sframeScriptWorkerFailed = true;
      };
      this.sframeScriptWorker = worker;
      this.sframeScriptWorkerBlobUrl = blobUrl;
      return worker;
    } catch {
      this.sframeScriptWorkerFailed = true;
      return null;
    }
  }

  private terminateSframeScriptWorker(): void {
    if (this.sframeScriptWorker) {
      try {
        this.sframeScriptWorker.onmessage = null;
        this.sframeScriptWorker.onerror = null;
        this.sframeScriptWorker.terminate();
      } catch {
        /* ignore */
      }
      this.sframeScriptWorker = null;
    }
    if (this.sframeScriptWorkerBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(this.sframeScriptWorkerBlobUrl);
      } catch {
        /* ignore */
      }
      this.sframeScriptWorkerBlobUrl = null;
    }
  }

  private pushEpochKeyToSframeWorker(groupId: string, epoch: number): void {
    const worker = this.sframeScriptWorker;
    if (!worker || epoch < 0) return;
    void this.client
      .keysFor(groupId, epoch)
      .then((epochKeys) => {
        if (this.sframeScriptWorker !== worker) return;
        worker.postMessage({
          op: 'install-epoch',
          groupId,
          epoch,
          sframeBase: epochKeys.sframeBase,
          wireLeaf: this.client.wireLeaf,
        });
      })
      .catch(() => undefined);
  }

  private pushEpochRingToSframeWorker(groupId: string, curEpoch: number): void {
    for (const e of [curEpoch - 2, curEpoch - 1, curEpoch]) {
      if (e >= 0 && !this.isSframeEpochEvicted(groupId, e)) {
        this.pushEpochKeyToSframeWorker(groupId, e);
      }
    }
  }

  private syncPeerStateToSframeWorker(session: PeerSession): void {
    const worker = this.sframeScriptWorker;
    if (!worker) return;
    worker.postMessage({
      op: 'peer-state',
      sessionId: session.remoteNonce,
      groupId: session.groupId,
      remoteSframeKnown: session.remoteSframeKnown,
      remoteSframeSupported: session.remoteSframeTransformSupported,
      primaryVideoMime: session.negotiatedPrimaryVideoMime,
      ptMap: session.negotiatedVideoPtMimes,
    });
  }

  private maybeTerminateIdleSframeWorker(): void {
    if (this.peers.size === 0 && this.pendingSessions.size === 0) {
      this.terminateSframeScriptWorker();
    }
  }

  private refreshNegotiatedVideoCodecsForSession(session: PeerSession): void {
    const localDesc = session.pc.currentLocalDescription ?? session.pc.localDescription ?? null;
    const remoteDesc = session.pc.currentRemoteDescription ?? session.pc.remoteDescription ?? null;
    if (!localDesc?.sdp && !remoteDesc?.sdp) return;
    const prevMime = session.negotiatedPrimaryVideoMime;
    const { primaryVideoMime, ptMap } = resolveNegotiatedVideoCodecsFromDescriptions(localDesc, remoteDesc);
    session.negotiatedVideoPtMimes = ptMap;
    if (primaryVideoMime) {
      session.negotiatedPrimaryVideoMime = primaryVideoMime;
      if (primaryVideoMime !== prevMime) {
        logCallTelemetry('webrtc', 'codec_negotiated', {
          peerHandle: session.remoteHandle,
          primaryVideoMime,
          prevMime: prevMime || null,
          preferredCodec: this.videoQuality.preferredCodec ?? 'H264Hw',
        });
      }
    }
    this.syncPeerStateToSframeWorker(session);
  }

  private resolveVideoFrameCodecMime(
    session: PeerSession,
    frame: EncodedFrameLike,
    endpoint?: RTCRtpSender | RTCRtpReceiver,
  ): string {
    const metaFrame = frame as EncodedFrameLike & {
      getMetadata?: () => { mimeType?: string; payloadType?: number };
    };
    if (typeof metaFrame.getMetadata === 'function') {
      try {
        const meta = metaFrame.getMetadata();
        if (typeof meta?.mimeType === 'string' && meta.mimeType.trim()) {
          const m = meta.mimeType.trim().toLowerCase();
          return m === 'video/h265' ? 'video/hevc' : m;
        }
        if (typeof meta?.payloadType === 'number') {
          const fromSdp = session.negotiatedVideoPtMimes[meta.payloadType];
          if (fromSdp) return fromSdp;
          if (endpoint && typeof endpoint.getParameters === 'function') {
            const params = endpoint.getParameters() as {
              codecs?: Array<{ payloadType?: number; mimeType?: string }>;
            };
            const hit = params?.codecs?.find((c) => c.payloadType === meta.payloadType);
            if (hit?.mimeType) {
              const m = hit.mimeType.trim().toLowerCase();
              return m === 'video/h265' ? 'video/hevc' : m;
            }
          }
        }
      } catch {
        /* ignore metadata access failures */
      }
    }
    if (session.negotiatedPrimaryVideoMime) {
      return session.negotiatedPrimaryVideoMime;
    }
    if (endpoint && typeof endpoint.getParameters === 'function') {
      try {
        const params = endpoint.getParameters() as {
          codecs?: Array<{ mimeType?: string }>;
        };
        for (const c of params?.codecs ?? []) {
          const m = String(c?.mimeType ?? '').trim().toLowerCase();
          if (
            m === 'video/h264' ||
            m === 'video/hevc' ||
            m === 'video/h265' ||
            m === 'video/vp8' ||
            m === 'video/vp9' ||
            m === 'video/av1'
          ) {
            return m === 'video/h265' ? 'video/hevc' : m;
          }
        }
      } catch {
        /* ignore */
      }
    }
    return '';
  }

  private syncEncodedTransformsForSession(session: PeerSession): void {
    if (!this.sframeTransformCapable || !session.encodedStreamsConfigured) {
      session.sframeTransformActive = false;
      return;
    }
    this.syncPeerStateToSframeWorker(session);
    this.pushEpochRingToSframeWorker(session.groupId, this.client.getEpoch(session.groupId));
    for (const entry of session.localSenders.values()) {
      for (const sender of entry.senders) {
        this.attachSenderSframeTransformIfSupported(session, sender, sender.track?.kind ?? 'video');
      }
    }
    if (typeof session.pc.getReceivers === 'function') {
      for (const receiver of session.pc.getReceivers()) {
        this.attachReceiverSframeTransformIfSupported(session, receiver, receiver.track?.kind ?? 'video');
      }
    }
    const totalAttached = session.sframeAttachedSenderCount + session.sframeAttachedReceiverCount;
    session.sframeTransformActive = Boolean(
      session.remoteSframeKnown && session.remoteSframeTransformSupported && totalAttached > 0,
    );
  }

  private attachSenderSframeTransformIfSupported(
    session: PeerSession,
    sender: RTCRtpSender,
    mediaKind: string,
  ): void {
    if (!this.sframeTransformCapable || !session.encodedStreamsConfigured) return;
    if (session.sframeSenderTransforms.has(sender)) return;

    // Tier 1: Off-main-thread W3C RTCRtpScriptTransform Worker (macOS WKWebView, Linux WebKitGTK, modern Chromium/WebView2)
    const worker = this.ensureSframeScriptWorker();
    const ScriptTransformCtor = (
      globalThis as unknown as {
        RTCRtpScriptTransform?: new (w: Worker, options?: Record<string, unknown>) => unknown;
      }
    ).RTCRtpScriptTransform;
    if (worker && typeof ScriptTransformCtor === 'function' && 'transform' in sender) {
      try {
        this.syncPeerStateToSframeWorker(session);
        this.pushEpochRingToSframeWorker(session.groupId, this.client.getEpoch(session.groupId));
        (sender as unknown as { transform: unknown }).transform = new ScriptTransformCtor(worker, {
          direction: 'encrypt',
          sessionId: session.remoteNonce,
          groupId: session.groupId,
          mediaKind,
        });
        session.sframeSenderTransforms.add(sender);
        session.sframeAttachedSenderCount++;
        if (session.remoteSframeKnown && session.remoteSframeTransformSupported) {
          session.sframeTransformActive = true;
        }
        return;
      } catch {
        /* fall through to createEncodedStreams */
      }
    }

    // Tier 2: Chromium / Android WebView createEncodedStreams fallback
    const encSender = sender as unknown as {
      createEncodedStreams?: () => EncodedStreamsPair;
    };
    if (typeof encSender.createEncodedStreams !== 'function') return;

    try {
      const streams = encSender.createEncodedStreams();
      session.sframeSenderTransforms.add(sender);
      session.sframeAttachedSenderCount++;
      const isVideo = mediaKind === 'video';

      const transform = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
        transform: async (frame, controller) => {
          try {
            if (!frame.data || frame.data.byteLength === 0) {
              return;
            }
            if (!session.remoteSframeKnown || !session.remoteSframeTransformSupported) {
              session.sframeTransformActive = false;
              return; // Fail closed: zero cleartext pass-through when SFrame capability is unconfirmed or unsupported
            }

            const raw = new Uint8Array(frame.data);
            if (isVideo) this.sframeVideoDiag.videoEncIn++;
            const codecMime = isVideo ? this.resolveVideoFrameCodecMime(session, frame, sender) : '';
            const isAnnexB = isVideo && isAnnexBVideoBitstream(raw, codecMime);
            const av1Loc = isVideo && !isAnnexB && codecMime === 'video/av1' ? locateAv1TargetObu(raw) : null;
            const av1RewriteSize = Boolean(av1Loc && av1Loc.hasSize);
            const hdrLen = av1RewriteSize
              ? av1Loc!.obuPos + av1Loc!.hdrBytes
              : av1Loc
                ? av1Loc.obuPos + av1Loc.hdrBytes + av1Loc.lebBytes + 2
                : isVideo
                  ? computeVideoUnencryptedHeaderLength(raw, frame.type === 'key', codecMime)
                  : 0;
            const clearObuOffset = av1RewriteSize ? hdrLen + av1Loc!.lebBytes : hdrLen;
            const payloadOffset = av1RewriteSize ? clearObuOffset + 2 : hdrLen;
            if (raw.byteLength <= payloadOffset) {
              return; // Fail closed: never emit unencrypted short/header-only payload
            }

            const curEpoch = this.client.getEpoch(session.groupId);
            const epoch = this.resolveSframeSendEpoch(session.groupId, curEpoch);
            const leaf = this.client.wireLeaf;
            const { key, salt } = await this.deriveSframeMediaKey(session.groupId, epoch, leaf);
            const ctrKey = `${session.groupId}:${epoch}:${leaf}`;
            const ctr = this.nextSframeOutboundCounter(ctrKey);

            const kid = composeMlsKid(leaf, epoch);
            const rfcHdr = encodeRfc9605Header(kid, ctr);
            const iv = computeRfc9605Nonce(salt, ctr);

            const unencryptedHdr = raw.subarray(0, hdrLen);
            const aad = buildCanonicalSframeAad(unencryptedHdr, rfcHdr, isAnnexB);
            const ct = new Uint8Array(
              await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) },
                key,
                bs(raw.subarray(payloadOffset)),
              ),
            );
            let sframePayload = concatBytes(rfcHdr, ct);
            if (av1RewriteSize) {
              const clearObuHdr = raw.subarray(clearObuOffset, payloadOffset);
              const leb = encodeAv1Leb128(2 + sframePayload.byteLength);
              const out = new Uint8Array(hdrLen + leb.byteLength + 2 + sframePayload.byteLength);
              out.set(unencryptedHdr, 0);
              out.set(leb, hdrLen);
              out.set(clearObuHdr, hdrLen + leb.byteLength);
              out.set(sframePayload, hdrLen + leb.byteLength + 2);
              frame.data = out.buffer;
            } else {
              if (isAnnexB) {
                sframePayload = escapeAnnexBPayload(sframePayload, countTrailingZeroBytes(unencryptedHdr));
              }
              const out = new Uint8Array(hdrLen + sframePayload.byteLength);
              out.set(unencryptedHdr, 0);
              out.set(sframePayload, hdrLen);
              frame.data = out.buffer;
            }
            if (isVideo) this.sframeVideoDiag.videoEncOk++;
            session.sframeTransformActive = true;
            controller.enqueue(frame);
          } catch {
            // Fail closed: drop frame instead of forwarding plaintext
            session.sframeTransformActive = false;
          }
        },
      });

      void streams.readable.pipeThrough(transform).pipeTo(streams.writable).catch(() => undefined);
    } catch {
      /* engine refused createEncodedStreams after track binding */
    }
  }

  private attachReceiverSframeTransformIfSupported(
    session: PeerSession,
    receiver: RTCRtpReceiver,
    mediaKind: string,
  ): void {
    if (!this.sframeTransformCapable || !session.encodedStreamsConfigured) return;
    if (session.sframeReceiverTransforms.has(receiver)) return;

    // Tier 1: Off-main-thread W3C RTCRtpScriptTransform Worker
    const worker = this.ensureSframeScriptWorker();
    const ScriptTransformCtor = (
      globalThis as unknown as {
        RTCRtpScriptTransform?: new (w: Worker, options?: Record<string, unknown>) => unknown;
      }
    ).RTCRtpScriptTransform;
    if (worker && typeof ScriptTransformCtor === 'function' && 'transform' in receiver) {
      try {
        this.syncPeerStateToSframeWorker(session);
        this.pushEpochRingToSframeWorker(session.groupId, this.client.getEpoch(session.groupId));
        (receiver as unknown as { transform: unknown }).transform = new ScriptTransformCtor(worker, {
          direction: 'decrypt',
          sessionId: session.remoteNonce,
          groupId: session.groupId,
          mediaKind,
        });
        session.sframeReceiverTransforms.add(receiver);
        session.sframeAttachedReceiverCount++;
        if (session.remoteSframeKnown && session.remoteSframeTransformSupported) {
          session.sframeTransformActive = true;
        }
        return;
      } catch {
        /* fall through to createEncodedStreams */
      }
    }

    // Tier 2: Chromium / Android WebView createEncodedStreams fallback
    const encReceiver = receiver as unknown as {
      createEncodedStreams?: () => EncodedStreamsPair;
    };
    if (typeof encReceiver.createEncodedStreams !== 'function') return;

    try {
      const streams = encReceiver.createEncodedStreams();
      session.sframeReceiverTransforms.add(receiver);
      session.sframeAttachedReceiverCount++;
      const isVideo = mediaKind === 'video';

      const transform = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
        transform: async (frame, controller) => {
          try {
            if (!frame.data || frame.data.byteLength === 0) {
              return;
            }
            if (session.remoteSframeKnown && !session.remoteSframeTransformSupported) {
              session.sframeTransformActive = false;
              return; // Fail closed: reject unencrypted inbound media when remote peer lacks SFrame
            }

            const raw = new Uint8Array(frame.data);
            if (isVideo) this.sframeVideoDiag.videoDecIn++;
            const codecMime = isVideo ? this.resolveVideoFrameCodecMime(session, frame, receiver) : '';
            const isAnnexB = isVideo && isAnnexBVideoBitstream(raw, codecMime);
            const av1Loc = isVideo && !isAnnexB && codecMime === 'video/av1' ? locateAv1TargetObu(raw) : null;
            const av1RewriteSize = Boolean(av1Loc && av1Loc.hasSize);
            const hdrLen = av1RewriteSize
              ? av1Loc!.obuPos + av1Loc!.hdrBytes
              : av1Loc
                ? av1Loc.obuPos + av1Loc.hdrBytes + av1Loc.lebBytes + 2
                : isVideo
                  ? computeVideoUnencryptedHeaderLength(raw, frame.type === 'key', codecMime)
                  : 0;
            const clearObuOffset = av1RewriteSize ? hdrLen + av1Loc!.lebBytes : hdrLen;
            const payloadOffset = av1RewriteSize ? clearObuOffset + 2 : hdrLen;
            if (raw.byteLength < payloadOffset + 1 + 16) {
              if (isVideo) this.sframeVideoDiag.videoDecShort++;
              return; // Fail closed: drop unencrypted/truncated frame
            }

            const unencryptedHdr = raw.subarray(0, hdrLen);
            let sframePayload: Uint8Array = raw.subarray(payloadOffset);
            if (!av1Loc && isAnnexB) {
              sframePayload = unescapeAnnexBPayload(sframePayload, countTrailingZeroBytes(unencryptedHdr));
            }
            if (sframePayload.byteLength < 1 + 16) {
              if (isVideo) this.sframeVideoDiag.videoDecShort++;
              return;
            }
            const { kid, ctr, headerLen } = decodeRfc9605Header(sframePayload);
            const rfcHdr = sframePayload.subarray(0, headerLen);
            const ct = sframePayload.subarray(headerLen);
            if (ct.byteLength < 16) {
              return; // Fail closed: missing AES-GCM authentication tag
            }

            const { senderLeaf, epochLow8 } = decomposeMlsKid(kid);
            const aad = buildCanonicalSframeAad(unencryptedHdr, rfcHdr, isAnnexB);
            const curEpoch = this.client.getEpoch(session.groupId);
            this.noteSframeGroupEpoch(session.groupId, curEpoch);

            let decrypted: ArrayBuffer | null = null;
            for (const candidateEpoch of [curEpoch, curEpoch - 1, curEpoch - 2]) {
              if (candidateEpoch < 0) continue;
              if ((candidateEpoch & 0xff) !== epochLow8) continue;
              if (this.isSframeEpochEvicted(session.groupId, candidateEpoch)) continue;
              const winKey = `${isVideo ? 'v' : 'a'}:${session.groupId}:${candidateEpoch}:${senderLeaf}`;
              let replayWin = session.sframeReplayWindows.get(winKey);
              if (!replayWin) {
                replayWin = new SFrameReplayWindow();
                session.sframeReplayWindows.set(winKey, replayWin);
              }
              try {
                replayWin.check(ctr);
                const { key, salt } = await this.deriveSframeMediaKey(session.groupId, candidateEpoch, senderLeaf);
                const iv = computeRfc9605Nonce(salt, ctr);
                decrypted = await crypto.subtle.decrypt(
                  { name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) },
                  key,
                  bs(ct),
                );
                replayWin.recordAuthenticated(ctr);
                break;
              } catch {
                /* try adjacent non-evicted epoch during rotation */
              }
            }
            if (!decrypted) {
              if (isVideo) this.sframeVideoDiag.videoDecAuthFail++;
              return; // Fail closed: drop unauthenticated or replayed frame
            }

            const pt = new Uint8Array(decrypted);
            if (av1RewriteSize) {
              const clearObuHdr = raw.subarray(clearObuOffset, payloadOffset);
              const restoredLeb = encodeAv1Leb128(2 + pt.byteLength);
              const out = new Uint8Array(hdrLen + restoredLeb.byteLength + 2 + pt.byteLength);
              out.set(unencryptedHdr, 0);
              out.set(restoredLeb, hdrLen);
              out.set(clearObuHdr, hdrLen + restoredLeb.byteLength);
              out.set(pt, hdrLen + restoredLeb.byteLength + 2);
              frame.data = out.buffer;
            } else {
              const out = new Uint8Array(hdrLen + pt.byteLength);
              out.set(unencryptedHdr, 0);
              out.set(pt, hdrLen);
              frame.data = out.buffer;
            }
            if (isVideo) this.sframeVideoDiag.videoDecOk++;
            session.sframeTransformActive = true;
            controller.enqueue(frame);
          } catch {
            /* drop malformed / unauthenticated frame */
          }
        },
      });

      void streams.readable.pipeThrough(transform).pipeTo(streams.writable).catch(() => undefined);
    } catch {
      /* engine refused receiver createEncodedStreams */
    }
  }

  /* ----- WKWebView-Safe SDP Tuning + Outbound Wire Munging ----- */

  private hasActiveScreenMedia(session?: PeerSession): boolean {
    if (this.localStreams.has('screen')) return true;
    if (session) {
      if (session.localSenders.has('screen')) return true;
      if (session.remoteTiles.has('screen')) return true;
      for (const kind of session.remoteKinds.values()) {
        if (kind === 'screen') return true;
      }
    }
    return false;
  }

  private sdpHasHighBitrateMusicAudio(sdp?: string): boolean {
    if (!sdp) return false;
    const m = sdp.match(/maxaveragebitrate=(\d+)/i);
    if (!m) return false;
    return Number(m[1]) >= 256_000;
  }

  private resolveSoundshareOrVoiceOpusBps(
    session?: PeerSession,
    sdp?: string,
    forReceiveCapability = false,
  ): { bps: number; musicMode: boolean } {
    const configuredSoundshare =
      typeof this.videoQuality.soundshareOpusBitrateBps === 'number' &&
      Number.isFinite(this.videoQuality.soundshareOpusBitrateBps)
        ? clampOpusBitrate(this.videoQuality.soundshareOpusBitrateBps)
        : OPUS_SOUNDSHARE_MAX_BPS;
    const activeScreen = this.hasActiveScreenMedia(session) || this.sdpHasHighBitrateMusicAudio(sdp);
    if (activeScreen) {
      const target = forReceiveCapability
        ? Math.max(OPUS_SOUNDSHARE_MAX_BPS, configuredSoundshare, this.opusBitrateBps)
        : Math.max(OPUS_SOUNDSHARE_MIN_BPS, Math.min(OPUS_SOUNDSHARE_MAX_BPS, configuredSoundshare), this.opusBitrateBps);
      return { bps: target, musicMode: true };
    }
    return { bps: this.opusBitrateBps, musicMode: false };
  }

  private computeLocalScreenBitrateBoundsKbps(): {
    startKbps: number;
    minKbps: number;
    maxKbps: number;
  } {
    const hardCapKbps =
      typeof this.videoQuality.hardUploadCapBps === 'number' && this.videoQuality.hardUploadCapBps > 500_000
        ? Math.round(this.videoQuality.hardUploadCapBps / 1000)
        : 0;
    const rawMaxScreenKbps = Math.round(
      (this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS) / 1000,
    );
    const maxScreenKbps = hardCapKbps > 0 ? Math.min(rawMaxScreenKbps, hardCapKbps) : rawMaxScreenKbps;
    const rawTargetScreenKbps = Math.round(
      (this.videoQuality.screenTargetBitrateBps ??
        Math.round((this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS) * 0.6)) /
        1000,
    );
    const targetScreenKbps = Math.min(maxScreenKbps, Math.max(1000, rawTargetScreenKbps));
    const configuredMinScreenKbps =
      typeof this.videoQuality.screenMinBitrateBps === 'number' && this.videoQuality.screenMinBitrateBps > 0
        ? Math.round(this.videoQuality.screenMinBitrateBps / 1000)
        : 0;
    const camMaxKbps = Math.round(
      (this.videoQuality.cameraMaxBitrateBps ?? DEFAULT_CAMERA_MAX_BITRATE_BPS) / 1000,
    );
    const isStrictCbr = this.videoQuality.rateControlMode === 'cbr';
    const maxKbps = isStrictCbr ? targetScreenKbps : Math.max(maxScreenKbps, targetScreenKbps, camMaxKbps);
    // CRITICAL: Prime GCC `PacedSender` immediately at `maxKbps` (NOT lower than `enc.maxBitrate`!) so
    // `TaskQueuePacedSender` never paces slower than `enc.maxBitrate` during high-motion bursts (eliminating
    // 1000ms PacedSender bufferbloat), while VBR H.264 naturally drops below 1 Mbps on static desktop!
    const startKbps = maxKbps;
    const minKbps = isStrictCbr
      ? targetScreenKbps
      : Math.min(startKbps, Math.max(4500, configuredMinScreenKbps, Math.round(targetScreenKbps * 0.6)));
    return { startKbps, minKbps, maxKbps };
  }

  private tuneOutboundWireSdp(
    rawSdp: string,
    session?: PeerSession,
    sdpType: 'offer' | 'answer' = 'offer',
  ): string {
    const { bps: targetOpusBps, musicMode } = this.resolveSoundshareOrVoiceOpusBps(session, rawSdp, false);
    const opusMunged = mungeOpusSdp(rawSdp, targetOpusBps, {
      musicMode,
      preserveHigherBitrate: true,
    });
    const h264Munged = mungeH264LevelAsymmetrySdp(opusMunged, true);

    const hasLocalScreen = this.localStreams.has('screen');
    const hasLocalCamera = this.localStreams.has('camera');
    // CRITICAL: When `!hasLocalScreen` (e.g. viewer answering a remote streamer's screen share),
    // NEVER inject `x-google-max-bitrate=3000` or call `mungeVideoStartBitrateSdp`, which would clamp
    // the remote streamer's hardware encoder to 3 Mbps!
    if (!hasLocalScreen) {
      if (sdpType === 'answer' || !hasLocalCamera || this.hasActiveScreenMedia(session)) {
        return h264Munged;
      }
      const camMaxKbpsOnly = Math.round(
        (this.videoQuality.cameraMaxBitrateBps ?? DEFAULT_CAMERA_MAX_BITRATE_BPS) / 1000,
      );
      return mungeVideoStartBitrateSdp(
        h264Munged,
        Math.min(1500, Math.max(600, camMaxKbpsOnly)),
        400,
        Math.max(camMaxKbpsOnly, 3000),
      );
    }

    const { startKbps, minKbps, maxKbps } = this.computeLocalScreenBitrateBoundsKbps();
    return mungeVideoStartBitrateSdp(h264Munged, startKbps, minKbps, maxKbps);
  }

  private async setLocalDescriptionTuned(session: PeerSession, desc: RTCSessionDescriptionInit): Promise<void> {
    const { bps: targetOpus, musicMode } = this.resolveSoundshareOrVoiceOpusBps(session, desc.sdp, false);
    const tuned: RTCSessionDescriptionInit = desc.sdp
      ? {
          type: desc.type,
          sdp: mungeH264LevelAsymmetrySdp(
            mungeOpusSdp(desc.sdp, targetOpus, { musicMode, preserveHigherBitrate: true }),
            true,
          ),
        }
      : desc;
    try {
      await session.pc.setLocalDescription(tuned);
      if (desc.sdp) {
        logCallTelemetry('audio', 'sdp_audio_tuned', {
          direction: 'local',
          type: desc.type ?? null,
          peerHandle: session.remoteHandle,
          targetOpusBps: targetOpus,
          musicMode,
          tier: 'full',
        });
      }
    } catch {
      if (desc.sdp) {
        const minimalOpus = musicMode
          ? Math.max(OPUS_SOUNDSHARE_MIN_BPS, Math.min(OPUS_SOUNDSHARE_MAX_BPS, targetOpus))
          : targetOpus;
        const minimalDesc: RTCSessionDescriptionInit = {
          type: desc.type,
          sdp: mungeH264LevelAsymmetrySdp(
            mungeOpusSdp(desc.sdp, minimalOpus, { minimalSafe: true, preserveHigherBitrate: true }),
          ),
        };
        try {
          await session.pc.setLocalDescription(minimalDesc);
          logCallTelemetry('audio', 'sdp_audio_tuned', {
            direction: 'local',
            type: desc.type ?? null,
            peerHandle: session.remoteHandle,
            targetOpusBps: minimalOpus,
            musicMode: false,
            tier: 'minimal_stereo_fallback',
          });
          this.refreshNegotiatedVideoCodecsForSession(session);
          return;
        } catch {
          logCallTelemetry('audio', 'sdp_audio_tuned', {
            direction: 'local',
            type: desc.type ?? null,
            peerHandle: session.remoteHandle,
            targetOpusBps: minimalOpus,
            tier: 'raw_fallback',
          });
        }
      }
      await session.pc.setLocalDescription(desc);
    }
    this.refreshNegotiatedVideoCodecsForSession(session);
  }

  private async setRemoteDescriptionTuned(session: PeerSession, desc: RTCSessionDescriptionInit): Promise<void> {
    const { bps: targetOpus, musicMode } = this.resolveSoundshareOrVoiceOpusBps(session, desc.sdp, true);
    const injectLocalScreenSenderBwe = (sdpIn: string): string => {
      if (!this.localStreams.has('screen')) return sdpIn;
      const { startKbps, minKbps, maxKbps } = this.computeLocalScreenBitrateBoundsKbps();
      return mungeVideoStartBitrateSdp(sdpIn, startKbps, minKbps, maxKbps, true);
    };
    const tuned: RTCSessionDescriptionInit = desc.sdp
      ? {
          type: desc.type,
          sdp: injectLocalScreenSenderBwe(
            mungeH264LevelAsymmetrySdp(
              mungeOpusSdp(desc.sdp, targetOpus, { musicMode, preserveHigherBitrate: true }),
              true,
            ),
          ),
        }
      : desc;
    const markScreenBwePrimedIfIceConnected = (): void => {
      const iceLive =
        session.pc.connectionState === 'connected' ||
        session.pc.iceConnectionState === 'connected' ||
        session.pc.iceConnectionState === 'completed';
      if (this.localStreams.has('screen') && iceLive && /^m=video\s+[1-9]/im.test(desc.sdp ?? '')) {
        session.screenBwePrimedAfterIce = true;
      }
    };
    try {
      await session.pc.setRemoteDescription(tuned);
      markScreenBwePrimedIfIceConnected();
      if (desc.sdp) {
        logCallTelemetry('audio', 'sdp_audio_tuned', {
          direction: 'remote',
          type: desc.type ?? null,
          peerHandle: session.remoteHandle,
          targetOpusBps: targetOpus,
          musicMode,
          tier: 'full',
        });
      }
    } catch {
      if (desc.sdp) {
        const minimalOpus = musicMode
          ? Math.max(OPUS_SOUNDSHARE_MIN_BPS, Math.min(OPUS_SOUNDSHARE_MAX_BPS, targetOpus))
          : targetOpus;
        const minimalDesc: RTCSessionDescriptionInit = {
          type: desc.type,
          sdp: injectLocalScreenSenderBwe(
            mungeH264LevelAsymmetrySdp(
              mungeOpusSdp(desc.sdp, minimalOpus, { minimalSafe: true, preserveHigherBitrate: true }),
            ),
          ),
        };
        try {
          await session.pc.setRemoteDescription(minimalDesc);
          markScreenBwePrimedIfIceConnected();
          logCallTelemetry('audio', 'sdp_audio_tuned', {
            direction: 'remote',
            type: desc.type ?? null,
            peerHandle: session.remoteHandle,
            targetOpusBps: minimalOpus,
            musicMode: false,
            tier: 'minimal_stereo_fallback',
          });
          this.refreshNegotiatedVideoCodecsForSession(session);
          return;
        } catch {
          logCallTelemetry('audio', 'sdp_audio_tuned', {
            direction: 'remote',
            type: desc.type ?? null,
            peerHandle: session.remoteHandle,
            targetOpusBps: minimalOpus,
            tier: 'raw_fallback',
          });
        }
      }
      await session.pc.setRemoteDescription(desc);
    }
    this.refreshNegotiatedVideoCodecsForSession(session);
  }

  private clearHaveLocalOfferWatchdog(session: PeerSession): void {
    if (session.haveLocalOfferTimer !== null) {
      globalThis.clearTimeout(session.haveLocalOfferTimer);
      session.haveLocalOfferTimer = null;
    }
  }

  private armHaveLocalOfferWatchdog(session: PeerSession, expectedGen: number): void {
    this.clearHaveLocalOfferWatchdog(session);
    session.haveLocalOfferTimer = globalThis.setTimeout(() => {
      session.haveLocalOfferTimer = null;
      if (session.disposed || session.offerGeneration !== expectedGen) return;
      if (session.pc.signalingState !== 'have-local-offer') return;
      void (async () => {
        try {
          if (session.pc.signalingState === 'have-local-offer') {
            logCallTelemetry('webrtc', 'glare_rollback', {
              peerHandle: session.remoteHandle,
              reason: 'have_local_offer_timeout',
            });
            await session.pc.setLocalDescription({ type: 'rollback' });
          }
        } catch {
          /* ignore if engine closed */
        }
        if (!session.disposed) {
          session.pendingNegotiation = true;
          session.forceNegotiation = true;
          void this.negotiate(session);
        }
      })();
    }, HAVE_LOCAL_OFFER_TIMEOUT_MS);
    (session.haveLocalOfferTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private drainPendingNegotiation(session: PeerSession): void {
    if (session.disposed || !session.pendingNegotiation) return;
    if (session.makingOffer || session.isSettingRemoteAnswerPending || session.pc.signalingState !== 'stable') {
      return;
    }
    session.pendingNegotiation = false;
    queueMicrotask(() => {
      if (!session.disposed) {
        void this.negotiate(session);
      }
    });
  }

  private async negotiate(session: PeerSession): Promise<void> {
    if (!this.supported || !this.client.isLive(session.groupId) || session.disposed) return;
    if (session.pc.signalingState === 'closed') return;
    if (session.makingOffer || session.isSettingRemoteAnswerPending || session.pc.signalingState !== 'stable') {
      session.pendingNegotiation = true;
      return;
    }
    const isInitiator = this.client.nonce < session.remoteNonce;
    const hasInitialExchange =
      session.remoteDescSet ||
      session.ksChannel?.readyState === 'open' ||
      session.pc.connectionState === 'connected';
    if (!isInitiator && !hasInitialExchange) {
      session.pendingNegotiation = true;
      return;
    }
    const restart = session.pendingIceRestart;
    session.pendingIceRestart = false;
    session.pendingNegotiation = false;
    try {
      await this.initiateOffer(session, isInitiator, restart);
    } catch {
      /* relay fallback stays active */
    } finally {
      this.emitStats();
    }
  }

  /* ----- Zero-Frame Encoder / Decoder Watchdog (At-Most-Once VP8 Fallback) ----- */

  private clearZeroFrameWatchdog(session: PeerSession): void {
    if (session.zeroFrameWatchdogTimer !== null) {
      globalThis.clearInterval(session.zeroFrameWatchdogTimer);
      session.zeroFrameWatchdogTimer = null;
    }
    session.prevWatchdogSample = null;
    session.watchdogStrikes = { tx: 0, rx: 0 };
  }

  private startZeroFrameWatchdog(session: PeerSession): void {
    if (session.disposed || session.zeroFrameWatchdogTriggered || session.zeroFrameWatchdogTimer !== null) return;
    if (typeof session.pc.getStats !== 'function') return;
    session.prevWatchdogSample = null;
    session.watchdogStrikes = { tx: 0, rx: 0 };
    session.zeroFrameWatchdogTimer = globalThis.setInterval(() => {
      void this.pollZeroFrameWatchdog(session);
    }, ZERO_FRAME_WATCHDOG_INTERVAL_MS);
    (session.zeroFrameWatchdogTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private async pollZeroFrameWatchdog(session: PeerSession): Promise<void> {
    if (session.disposed || session.zeroFrameWatchdogTriggered || session.zeroFrameWatchdogInFlight) return;
    if (typeof session.pc.getStats !== 'function') return;

    const connected =
      session.pc.connectionState === 'connected' ||
      session.pc.iceConnectionState === 'connected' ||
      session.pc.iceConnectionState === 'completed';
    if (!connected) {
      session.prevWatchdogSample = null;
      session.watchdogStrikes = { tx: 0, rx: 0 };
      return;
    }

    let senderTrackLive = false;
    let senderTrackEnabled = false;
    let hasLiveCameraSender = false;
    for (const [kind, entry] of session.localSenders.entries()) {
      if (kind !== 'camera' && kind !== 'screen') continue;
      for (const s of entry.senders) {
        if (s.track && s.track.kind === 'video' && s.track.readyState === 'live') {
          senderTrackLive = true;
          if (s.track.enabled !== false) {
            senderTrackEnabled = true;
            if (kind === 'camera') hasLiveCameraSender = true;
          }
        }
      }
    }
    // Demand-driven static screen capture (`captureStream(0)` while `status === 'unchanged'`) intentionally emits 0 frames!
    const activeScreen = this.localStreams.get('screen') as TaggedNativeMediaStream | undefined;
    const nativeStaticHold = Boolean(
      activeScreen?.__nt98NativeCaptureClient?.active &&
        activeScreen.__nt98NativeCaptureClient.getTelemetry().staticDurationMs > 350,
    );
    const demandDrivenStaticOnly = !hasLiveCameraSender && nativeStaticHold;
    if (demandDrivenStaticOnly) {
      senderTrackEnabled = false;
    }

    const hasLiveInboundVideo = [...session.remoteStreams.values()].some((s) =>
      s.getVideoTracks().some((t) => t.readyState !== 'ended'),
    );

    if (!(senderTrackLive && senderTrackEnabled) && !hasLiveInboundVideo) {
      session.prevWatchdogSample = null;
      session.watchdogStrikes = { tx: 0, rx: 0 };
      return;
    }

    session.zeroFrameWatchdogInFlight = true;
    try {
      const report = await session.pc.getStats();
      if (session.disposed || session.zeroFrameWatchdogTriggered) return;

      let hasFramesEncoded = false;
      let framesEncoded = 0;
      let hasBytesReceived = false;
      let bytesReceived = 0;
      let hasFramesDecoded = false;
      let framesDecoded = 0;

      report.forEach((rawStat: unknown) => {
        if (!rawStat || typeof rawStat !== 'object') return;
        const st = rawStat as Record<string, unknown>;
        if (st.isRemote === true) return;
        const type = String(st.type ?? '');
        const mediaKind = String(st.kind ?? st.mediaType ?? '');
        if (mediaKind !== 'video') return;

        if (type === 'outbound-rtp') {
          if (typeof st.framesEncoded === 'number' && Number.isFinite(st.framesEncoded)) {
            hasFramesEncoded = true;
            framesEncoded += st.framesEncoded;
          }
        } else if (type === 'inbound-rtp' && hasLiveInboundVideo) {
          if (typeof st.bytesReceived === 'number' && Number.isFinite(st.bytesReceived)) {
            hasBytesReceived = true;
            bytesReceived += st.bytesReceived;
          }
          if (typeof st.framesDecoded === 'number' && Number.isFinite(st.framesDecoded)) {
            hasFramesDecoded = true;
            framesDecoded += st.framesDecoded;
          }
        }
      });

      const nextSample: ZeroFrameWatchdogSample = {
        connected,
        senderTrackLive,
        senderTrackEnabled,
        framesEncoded: hasFramesEncoded ? framesEncoded : null,
        bytesReceived: hasBytesReceived ? bytesReceived : null,
        framesDecoded: hasFramesDecoded ? framesDecoded : null,
      };

      const decision = evaluateZeroFrameWatchdog(session.prevWatchdogSample, nextSample, session.watchdogStrikes);
      session.prevWatchdogSample = nextSample;
      session.watchdogStrikes = { tx: decision.txStrikes, rx: decision.rxStrikes };

      if (decision.stalled) {
        const curMime = String(session.negotiatedPrimaryVideoMime || '').toLowerCase();
        const ua =
          typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
        const canTryH264First =
          session.watchdogFallbackStage === 0 &&
          curMime !== 'video/h264' &&
          session.forcedVideoCodec !== 'video/h264' &&
          !isAndroidEmulatorUa(ua);

        if (canTryH264First) {
          session.watchdogFallbackStage = 1;
          session.forcedVideoCodec = 'video/h264';
          session.prevWatchdogSample = null;
          session.watchdogStrikes = { tx: 0, rx: 0 };
        } else {
          session.watchdogFallbackStage = 2;
          session.zeroFrameWatchdogTriggered = true;
          session.forcedVideoCodec = 'video/vp8';
          this.clearZeroFrameWatchdog(session);
        }
        logCallTelemetry('webrtc', 'zero_frame_watchdog', {
          peerHandle: session.remoteHandle,
          reason: decision.reason,
          prevCodec: curMime || 'unknown',
          nextForcedCodec: session.forcedVideoCodec,
          stage: session.watchdogFallbackStage,
        });
        this.reapplySessionVideoCodecPreferences(session);
        session.forceNegotiation = true;
        void this.negotiate(session);
      }
    } catch {
      /* ignore transient getStats errors on closing pc */
    } finally {
      session.zeroFrameWatchdogInFlight = false;
    }
  }

  /* ----- Real `RTCPeerConnection.getStats()` Media & Transport Telemetry ----- */

  async collectMediaStats(): Promise<WebRtcCallTelemetrySnapshot> {
    const nowMs = Date.now();
    const peersOut: Record<string, WebRtcPeerMediaMetrics> = {};
    let activePeers = 0;
    let anyTurn = false;
    let rttSum = 0;
    let rttCount = 0;
    let totalTxKbps = 0;
    let totalRxKbps = 0;
    let allEncrypted = false;
    let encryptedPeersChecked = 0;

    for (const session of this.peers.values()) {
      if (session.disposed || session.pc.connectionState === 'closed') continue;
      if (!WebRtcPeerMesh.sessionConnected(session) && typeof session.pc.getStats !== 'function') continue;
      if (typeof session.pc.getStats !== 'function') continue;

      let report: RTCStatsReport;
      try {
        report = await session.pc.getStats();
      } catch {
        continue;
      }

      const codecs = new Map<string, string>();
      const codecMeta = new Map<string, { mime: string; channels?: number; fmtp?: string }>();
      const localCandidates = new Map<string, Record<string, unknown>>();
      const remoteCandidates = new Map<string, Record<string, unknown>>();
      const candidatePairs: Array<Record<string, unknown>> = [];
      let selectedPairIdFromTransport: string | null = null;

      let txAudioBytes = 0;
      let rxAudioBytes = 0;
      let txVideoBytes = 0;
      let rxVideoBytes = 0;
      let audioCodec = 'OPUS';
      let videoCodec = 'unknown';
      let encoderImplementation: string | null = null;
      let decoderImplementation: string | null = null;
      let audioStereo: boolean | null = null;

      let rxAudioJitterMs = 0;
      let rxAudioJbDelaySec = 0;
      let rxAudioJbEmitted = 0;
      let rxAudioPacketsReceived = 0;
      let rxAudioPacketsLost = 0;
      let rxAudioTotalSamples = 0;
      let rxAudioConcealedSamples = 0;
      let rxAudioLevel = 0;

      let txWidth = 0;
      let txHeight = 0;
      let txFps = 0;
      let txVideoFramesEncoded = 0;
      let txVideoEncodeTimeSec = 0;
      let txVideoFramesSent = 0;
      let txVideoQpSum = 0;
      let qualityLimitationReason = 'none';

      let rxWidth = 0;
      let rxHeight = 0;
      let rxFps = 0;
      let rxVideoFramesDecoded = 0;
      let framesDropped = 0;
      let latestStatTs = nowMs;

      report.forEach((rawStat: unknown) => {
        if (!rawStat || typeof rawStat !== 'object') return;
        const st = rawStat as Record<string, unknown>;
        const type = String(st.type ?? '');
        const id = String(st.id ?? '');
        if (typeof st.timestamp === 'number' && Number.isFinite(st.timestamp) && st.timestamp > 0) {
          latestStatTs = Math.max(latestStatTs, st.timestamp);
        }

        if (type === 'codec' && id) {
          const shortName = normalizeCodecShortName(st.mimeType);
          codecs.set(id, shortName);
          codecMeta.set(id, {
            mime: String(st.mimeType ?? '').toLowerCase(),
            channels: typeof st.channels === 'number' ? st.channels : undefined,
            fmtp: typeof st.sdpFmtpLine === 'string' ? st.sdpFmtpLine : undefined,
          });
          return;
        }
        if (type === 'local-candidate' && id) {
          localCandidates.set(id, st);
          return;
        }
        if (type === 'remote-candidate' && id) {
          remoteCandidates.set(id, st);
          return;
        }
        if (type === 'transport' && typeof st.selectedCandidatePairId === 'string') {
          selectedPairIdFromTransport = st.selectedCandidatePairId;
          return;
        }
        if (type === 'candidate-pair') {
          candidatePairs.push(st);
          return;
        }

        if (st.isRemote === true) return;
        const mediaKind = String(st.kind ?? st.mediaType ?? '');

        if (type === 'outbound-rtp') {
          const bytes = Number(st.bytesSent ?? 0);
          const codecId = typeof st.codecId === 'string' ? st.codecId : '';
          if (mediaKind === 'audio') {
            txAudioBytes += Number.isFinite(bytes) ? bytes : 0;
            if (codecId && codecs.has(codecId)) {
              audioCodec = codecs.get(codecId)!;
            }
          } else if (mediaKind === 'video') {
            txVideoBytes += Number.isFinite(bytes) ? bytes : 0;
            const fw = Number(st.frameWidth ?? 0);
            const fh = Number(st.frameHeight ?? 0);
            if (fw * fh >= txWidth * txHeight && fw > 0 && fh > 0) {
              txWidth = fw;
              txHeight = fh;
            }
            const fps = Number(st.framesPerSecond ?? 0);
            if (Number.isFinite(fps) && fps > txFps) txFps = fps;
            txVideoFramesEncoded += Number(st.framesEncoded ?? 0);
            txVideoEncodeTimeSec += Number(st.totalEncodeTime ?? 0);
            txVideoFramesSent += Number(st.framesSent ?? 0);
            if (typeof st.qpSum === 'number' && Number.isFinite(st.qpSum)) {
              txVideoQpSum += st.qpSum;
            }
            if (typeof st.qualityLimitationReason === 'string' && st.qualityLimitationReason !== 'none') {
              qualityLimitationReason = st.qualityLimitationReason;
            }
            if (typeof st.encoderImplementation === 'string' && st.encoderImplementation.trim().length > 0) {
              encoderImplementation = st.encoderImplementation.trim();
            }
            if (codecId && codecs.has(codecId)) {
              videoCodec = codecs.get(codecId)!;
            }
          }
          return;
        }

        if (type === 'inbound-rtp') {
          const bytes = Number(st.bytesReceived ?? 0);
          const codecId = typeof st.codecId === 'string' ? st.codecId : '';
          if (mediaKind === 'audio') {
            rxAudioBytes += Number.isFinite(bytes) ? bytes : 0;
            if (typeof st.jitter === 'number' && Number.isFinite(st.jitter)) {
              rxAudioJitterMs = Math.max(rxAudioJitterMs, st.jitter * 1000);
            }
            rxAudioJbDelaySec += Number(st.jitterBufferDelay ?? 0);
            rxAudioJbEmitted += Number(st.jitterBufferEmittedCount ?? 0);
            rxAudioPacketsReceived += Number(st.packetsReceived ?? 0);
            rxAudioPacketsLost += Math.max(0, Number(st.packetsLost ?? 0));
            rxAudioTotalSamples += Number(st.totalSamplesReceived ?? 0);
            rxAudioConcealedSamples += Number(st.concealedSamples ?? 0);
            if (typeof st.audioLevel === 'number' && Number.isFinite(st.audioLevel)) {
              rxAudioLevel = Math.max(rxAudioLevel, st.audioLevel);
            }
            if (codecId && codecs.has(codecId)) {
              audioCodec = codecs.get(codecId)!;
            }
          } else if (mediaKind === 'video') {
            rxVideoBytes += Number.isFinite(bytes) ? bytes : 0;
            const fw = Number(st.frameWidth ?? 0);
            const fh = Number(st.frameHeight ?? 0);
            if (fw * fh >= rxWidth * rxHeight && fw > 0 && fh > 0) {
              rxWidth = fw;
              rxHeight = fh;
            }
            const fps = Number(st.framesPerSecond ?? 0);
            if (Number.isFinite(fps) && fps > rxFps) rxFps = fps;
            rxVideoFramesDecoded += Number(st.framesDecoded ?? 0);
            framesDropped += Math.max(0, Number(st.framesDropped ?? 0));
            if (typeof st.decoderImplementation === 'string' && st.decoderImplementation.trim().length > 0) {
              decoderImplementation = st.decoderImplementation.trim();
            }
            if (codecId && codecs.has(codecId)) {
              videoCodec = codecs.get(codecId)!;
            }
          }
        }
      });

      // Second pass for codecId resolution if `codec` entries appeared after `*-rtp` entries in the stats map
      report.forEach((rawStat: unknown) => {
        if (!rawStat || typeof rawStat !== 'object') return;
        const st = rawStat as Record<string, unknown>;
        if (st.isRemote === true) return;
        const type = String(st.type ?? '');
        if (type !== 'outbound-rtp' && type !== 'inbound-rtp') return;
        const codecId = typeof st.codecId === 'string' ? st.codecId : '';
        if (!codecId || !codecs.has(codecId)) return;
        const mediaKind = String(st.kind ?? st.mediaType ?? '');
        if (mediaKind === 'audio') {
          audioCodec = codecs.get(codecId)!;
          const meta = codecMeta.get(codecId);
          if (meta) {
            if (meta.fmtp && /(?:^|;)\s*stereo\s*=\s*1(?:\s*;|$)/i.test(meta.fmtp)) {
              audioStereo = true;
            } else if (meta.fmtp && /(?:^|;)\s*stereo\s*=\s*0(?:\s*;|$)/i.test(meta.fmtp)) {
              audioStereo = false;
            } else if (typeof meta.channels === 'number' && meta.channels >= 2 && audioStereo === null) {
              audioStereo = true;
            }
          }
        } else if (mediaKind === 'video' && videoCodec === 'unknown') {
          videoCodec = codecs.get(codecId)!;
        }
      });
      if (audioStereo === null) {
        const sdpCheck = session.pc.currentRemoteDescription?.sdp ?? session.pc.currentLocalDescription?.sdp ?? '';
        if (sdpCheck && /opus\/48000/i.test(sdpCheck)) {
          if (/a=fmtp:\d+[^\r\n]*stereo=1/i.test(sdpCheck)) audioStereo = true;
          else if (/a=fmtp:\d+[^\r\n]*stereo=0/i.test(sdpCheck)) audioStereo = false;
        }
      }

      const activePair =
        (selectedPairIdFromTransport
          ? candidatePairs.find((p) => p.id === selectedPairIdFromTransport)
          : undefined) ??
        candidatePairs.find((p) => p.nominated === true && p.state === 'succeeded') ??
        candidatePairs.find((p) => p.selected === true) ??
        candidatePairs.find((p) => p.state === 'succeeded') ??
        candidatePairs[0];

      let rttMs = 0;
      let localCandidateType = 'unknown';
      let remoteCandidateType = 'unknown';
      let transportProtocol = 'udp';
      if (activePair) {
        if (typeof activePair.currentRoundTripTime === 'number' && Number.isFinite(activePair.currentRoundTripTime)) {
          rttMs = Number((activePair.currentRoundTripTime * 1000).toFixed(2));
        }
        const lc =
          typeof activePair.localCandidateId === 'string'
            ? localCandidates.get(activePair.localCandidateId)
            : undefined;
        const rc =
          typeof activePair.remoteCandidateId === 'string'
            ? remoteCandidates.get(activePair.remoteCandidateId)
            : undefined;
        if (lc) {
          localCandidateType = String(lc.candidateType ?? 'unknown');
          transportProtocol = String(lc.relayProtocol ?? lc.protocol ?? 'udp');
        }
        if (rc) {
          remoteCandidateType = String(rc.candidateType ?? 'unknown');
        }
      }
      const usingTurnRelay = localCandidateType === 'relay' || remoteCandidateType === 'relay';

      const prev = session.prevStatsSample;
      const dtSec = prev
        ? Math.max(0.05, (latestStatTs - prev.tsMs) / 1000)
        : Math.max(0.25, (nowMs - session.createdAtMs) / 1000);

      const dTxAudio = prev ? Math.max(0, txAudioBytes - prev.txAudioBytes) : txAudioBytes;
      const dRxAudio = prev ? Math.max(0, rxAudioBytes - prev.rxAudioBytes) : rxAudioBytes;
      const dTxVideo = prev ? Math.max(0, txVideoBytes - prev.txVideoBytes) : txVideoBytes;
      const dRxVideo = prev ? Math.max(0, rxVideoBytes - prev.rxVideoBytes) : rxVideoBytes;

      const txAudioBitrateKbps = Number(((dTxAudio * 8) / 1000 / dtSec).toFixed(1));
      const rxAudioBitrateKbps = Number(((dRxAudio * 8) / 1000 / dtSec).toFixed(1));
      const txVideoBitrateKbps = Number(((dTxVideo * 8) / 1000 / dtSec).toFixed(1));
      const rxVideoBitrateKbps = Number(((dRxVideo * 8) / 1000 / dtSec).toFixed(1));

      if (txFps <= 0 && prev) {
        const dFrames = Math.max(
          0,
          (txVideoFramesEncoded || txVideoFramesSent) - (prev.txVideoFramesEncoded || prev.txVideoFramesSent),
        );
        if (dFrames > 0) txFps = Number((dFrames / dtSec).toFixed(1));
      }
      if (rxFps <= 0 && prev) {
        const dDecoded = Math.max(0, rxVideoFramesDecoded - prev.rxVideoFramesDecoded);
        if (dDecoded > 0) rxFps = Number((dDecoded / dtSec).toFixed(1));
      }

      const dJbDelay = prev ? Math.max(0, rxAudioJbDelaySec - prev.rxAudioJbDelaySec) : rxAudioJbDelaySec;
      const dJbEmitted = prev ? Math.max(0, rxAudioJbEmitted - prev.rxAudioJbEmitted) : rxAudioJbEmitted;
      const rxAudioJitterBufferDelayMs =
        dJbEmitted > 0
          ? Number(((dJbDelay / dJbEmitted) * 1000).toFixed(2))
          : rxAudioJbEmitted > 0
            ? Number(((rxAudioJbDelaySec / rxAudioJbEmitted) * 1000).toFixed(2))
            : 0;

      const dPktRx = prev ? Math.max(0, rxAudioPacketsReceived - prev.rxAudioPacketsReceived) : rxAudioPacketsReceived;
      const dPktLost = prev ? Math.max(0, rxAudioPacketsLost - prev.rxAudioPacketsLost) : rxAudioPacketsLost;
      const rxAudioPacketLossPct =
        dPktRx + dPktLost > 0
          ? Number(Math.min(100, (dPktLost / (dPktRx + dPktLost)) * 100).toFixed(2))
          : 0;

      const dSamples = prev ? Math.max(0, rxAudioTotalSamples - prev.rxAudioTotalSamples) : rxAudioTotalSamples;
      const dConcealed = prev
        ? Math.max(0, rxAudioConcealedSamples - prev.rxAudioConcealedSamples)
        : rxAudioConcealedSamples;
      const concealedSamplesPct =
        dSamples > 0
          ? Number(Math.min(100, (dConcealed / dSamples) * 100).toFixed(2))
          : rxAudioTotalSamples > 0
            ? Number(Math.min(100, (rxAudioConcealedSamples / rxAudioTotalSamples) * 100).toFixed(2))
            : 0;

      const dEncoded = prev ? Math.max(0, txVideoFramesEncoded - prev.txVideoFramesEncoded) : txVideoFramesEncoded;
      const dEncSec = prev ? Math.max(0, txVideoEncodeTimeSec - prev.txVideoEncodeTimeSec) : txVideoEncodeTimeSec;
      const dQpSum = prev ? Math.max(0, txVideoQpSum - prev.txVideoQpSum) : txVideoQpSum;
      if (dEncoded > 0 && dQpSum > 0) {
        this.perceptualOptimizer.noteEncoderQpSample(dQpSum, dEncoded);
      }
      const avgEncodeMs =
        dEncoded > 0
          ? Number(((dEncSec / dEncoded) * 1000).toFixed(2))
          : txVideoFramesEncoded > 0
            ? Number(((txVideoEncodeTimeSec / txVideoFramesEncoded) * 1000).toFixed(2))
            : 0;

      session.prevStatsSample = {
        tsMs: latestStatTs,
        txAudioBytes,
        rxAudioBytes,
        txVideoBytes,
        rxVideoBytes,
        rxAudioJbDelaySec,
        rxAudioJbEmitted,
        rxAudioPacketsReceived,
        rxAudioPacketsLost,
        rxAudioTotalSamples,
        rxAudioConcealedSamples,
        txVideoFramesEncoded,
        txVideoEncodeTimeSec,
        txVideoFramesSent,
        txVideoQpSum,
        rxVideoFramesDecoded,
      };

      const peerEncrypted = Boolean(session.sframeTransformActive && session.remoteSframeTransformSupported);
      const handleKey = session.remoteHandle || session.remoteNonce;
      peersOut[handleKey] = {
        peerHandle: handleKey,
        rttMs,
        usingTurnRelay,
        localCandidateType,
        remoteCandidateType,
        transportProtocol,
        txAudioBitrateKbps,
        rxAudioBitrateKbps,
        audioCodec,
        rxAudioJitterMs: Number(rxAudioJitterMs.toFixed(2)),
        rxAudioJitterBufferDelayMs,
        rxAudioPacketLossPct,
        concealedSamplesPct,
        rxAudioLevel: Number(rxAudioLevel.toFixed(4)),
        txVideoBitrateKbps,
        rxVideoBitrateKbps,
        videoCodec,
        txWidth,
        txHeight,
        txFps: Number(txFps.toFixed(1)),
        rxWidth,
        rxHeight,
        rxFps: Number(rxFps.toFixed(1)),
        framesDropped,
        avgEncodeMs,
        qualityLimitationReason,
        sframeMediaEncrypted: peerEncrypted,
        encoderImplementation,
        decoderImplementation,
        audioStereo,
      };

      activePeers++;
      if (usingTurnRelay) anyTurn = true;
      if (rttMs > 0) {
        rttSum += rttMs;
        rttCount++;
      }
      totalTxKbps += txAudioBitrateKbps + txVideoBitrateKbps;
      totalRxKbps += rxAudioBitrateKbps + rxVideoBitrateKbps;
      encryptedPeersChecked++;
      allEncrypted = encryptedPeersChecked === 1 ? peerEncrypted : allEncrypted && peerEncrypted;

      // Wire-Verified Stream Quality Contract feedback (`stream_delivery_report` + `stream_delivery_nack` stall recovery)
      const c = session.remoteStreamContract;
      const hasRemoteScreenTile = session.remoteTiles.has('screen');
      if (this.isPeerEligibleForMedia(session) && (hasRemoteScreenTile || c !== null)) {
        const roundedRxFps = Number(rxFps.toFixed(1));
        const contractMatched = c
          ? rxWidth === c.targetWidth && rxHeight === c.targetHeight && roundedRxFps >= c.targetFps * 0.5
          : rxWidth > 0 && rxHeight > 0 && roundedRxFps > 0;
        const deliveryReport: StreamDeliveryReport = {
          v: 1,
          signalKind: 'stream_delivery_report',
          type: 'stream_delivery_report',
          deliveredWidth: rxWidth,
          deliveredHeight: rxHeight,
          decodedFps: roundedRxFps,
          videoCodec,
          rxVideoBitrateKbps,
          framesDropped,
          contractMatched,
          ...(c
            ? {
                targetWidth: c.targetWidth,
                targetHeight: c.targetHeight,
                targetFps: c.targetFps,
              }
            : {}),
          ts: nowMs,
        };
        if (session.ctrlChannel?.readyState === 'open') {
          this.sendCtrlDcJson(session, deliveryReport as unknown as Record<string, unknown>);
        } else if (nowMs - session.lastDeliveryReportRelayFallbackAtMs >= 2500) {
          session.lastDeliveryReportRelayFallbackAtMs = nowMs;
          void this.sendSignal(session.groupId, {
            ...deliveryReport,
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: session.remoteNonce,
          });
        }

        if (c !== null) {
          if (rxWidth === 0) {
            session.consecutiveZeroRxContractChecks += 1;
            if (session.consecutiveZeroRxContractChecks >= 2) {
              logCallTelemetry('stream', 'stream_delivery_stall', {
                peerHandle: session.remoteHandle,
                role: 'receiver',
                consecutiveZeroChecks: session.consecutiveZeroRxContractChecks,
                expectedCodec: c.codec,
                targetWidth: c.targetWidth,
                targetHeight: c.targetHeight,
                targetFps: c.targetFps,
                rxVideoBitrateKbps,
              });
              if (nowMs - session.lastDeliveryNackSentAtMs >= 2000) {
                session.lastDeliveryNackSentAtMs = nowMs;
                const nackPayload: StreamDeliveryNack = {
                  v: 1,
                  signalKind: 'stream_delivery_nack',
                  type: 'stream_delivery_nack',
                  reason: rxVideoBitrateKbps > 0 ? 'undecodable_bitstream' : 'zero_rx_frames',
                  consecutiveZeroChecks: session.consecutiveZeroRxContractChecks,
                  ts: nowMs,
                };
                if (session.ctrlChannel?.readyState === 'open') {
                  this.sendCtrlDcJson(session, nackPayload as unknown as Record<string, unknown>);
                } else {
                  void this.sendSignal(session.groupId, {
                    ...nackPayload,
                    fromNonce: this.client.nonce,
                    fromHandle: this.client.handle,
                    fromWireLeaf: this.client.wireLeaf,
                    toNonce: session.remoteNonce,
                  });
                }
              }
            }
          } else {
            session.consecutiveZeroRxContractChecks = 0;
            const rxLogKey = `rx:${rxWidth}x${rxHeight}:${contractMatched ? '1' : '0'}:${videoCodec}`;
            if (session.lastDeliveryVerifiedLoggedKey !== rxLogKey) {
              session.lastDeliveryVerifiedLoggedKey = rxLogKey;
              logCallTelemetry('stream', contractMatched ? 'stream_delivery_verified' : 'stream_delivery_stall', {
                peerHandle: session.remoteHandle,
                role: 'receiver',
                deliveredWidth: rxWidth,
                deliveredHeight: rxHeight,
                decodedFps: roundedRxFps,
                videoCodec,
                rxVideoBitrateKbps,
                framesDropped,
                contractMatched,
                targetWidth: c.targetWidth,
                targetHeight: c.targetHeight,
                targetFps: c.targetFps,
              });
            }
          }
        }
      }
    }

    const enc = this.computeMediaEncryptionMode();
    const snapshot: WebRtcCallTelemetrySnapshot & { mediaEncryptionMode: MediaEncryptionMode } = {
      updatedAtMs: nowMs,
      activePeers,
      usingTurnRelay: anyTurn,
      avgRttMs: rttCount > 0 ? Number((rttSum / rttCount).toFixed(2)) : 0,
      totalTxKbps: Number(totalTxKbps.toFixed(1)),
      totalRxKbps: Number(totalRxKbps.toFixed(1)),
      sframeMediaEncrypted: encryptedPeersChecked > 0 ? allEncrypted && enc.encrypted : enc.encrypted,
      mediaEncryptionMode: enc.mode,
      peers: peersOut,
    };
    this.lastTelemetrySnapshot = snapshot;
    return snapshot;
  }

  /* ----- Auto-ICE Recovery (`pc.restartIce()` + Renegotiation Offer) ----- */

  private triggerIceRestart(session: PeerSession): void {
    if (session.disposed || !this.supported || !this.client.isLive(session.groupId)) return;
    if (session.pc.signalingState === 'closed') return;

    const backoffTableMs = [4000, 8000, 15000, 30000];
    const minIntervalMs =
      session.iceRestartCount === 0
        ? 1500
        : backoffTableMs[Math.min(session.iceRestartCount - 1, backoffTableMs.length - 1)];
    const now = Date.now();
    const elapsed = now - session.lastIceRestartMs;
    if (elapsed < minIntervalMs) {
      if (session.disconnectTimer === null) {
        const waitMs = Math.max(250, minIntervalMs - elapsed);
        session.disconnectTimer = globalThis.setTimeout(() => {
          session.disconnectTimer = null;
          if (session.disposed) return;
          const cs = session.pc.connectionState;
          const ics = session.pc.iceConnectionState;
          if (cs === 'disconnected' || cs === 'failed' || ics === 'disconnected' || ics === 'failed') {
            this.triggerIceRestart(session);
            this.emitStats();
          }
        }, waitMs);
        (session.disconnectTimer as unknown as { unref?: () => void })?.unref?.();
      }
      return;
    }
    session.lastIceRestartMs = now;
    session.iceRestartCount += 1;

    try {
      if (typeof session.pc.restartIce === 'function') {
        session.pc.restartIce();
      }
    } catch {
      /* ignore if engine handles iceRestart via createOffer({ iceRestart: true }) */
    }

    if (session.makingOffer || session.pc.signalingState !== 'stable') {
      session.pendingIceRestart = true;
      session.pendingNegotiation = true;
      return;
    }

    const isInitiator = this.client.nonce < session.remoteNonce;
    void this.initiateOffer(session, isInitiator, true)
      .catch(() => undefined)
      .finally(() => this.emitStats());
  }

  private static channelOpenForKind(p: PeerSession, channel: 'ks' | 'swarm' | 'ctrl'): boolean {
    if (channel === 'ks') return p.ksChannel?.readyState === 'open';
    if (channel === 'swarm') return p.swarmChannel?.readyState === 'open';
    return p.ctrlChannel?.readyState === 'open';
  }

  allKnownPeersConnected(): boolean {
    if (!this.supported || this.knownPeerNonces.size === 0) return false;
    if (this.pendingSessions.size > 0) return false;
    for (const nonce of this.knownPeerNonces) {
      const p = this.peers.get(nonce);
      if (!p || p.disposed || p.ksChannel?.readyState !== 'open' || p.swarmChannel?.readyState !== 'open') {
        return false;
      }
    }
    return true;
  }

  allKnownPeersConnectedForGroup(
    groupId: string,
    channel: 'ks' | 'swarm' | 'ctrl' = 'ks',
  ): boolean {
    if (!this.supported || this.peers.size === 0) return false;
    if (this.pendingSessions.size > 0) return false;
    const wsId = this.client.workspaceIdOfGroup(groupId) ?? groupId;
    const scoped: PeerSession[] = [];
    for (const p of this.peers.values()) {
      if (p.disposed) continue;
      if (p.seenGroups.has(groupId) || p.seenWorkspaces.has(wsId)) {
        scoped.push(p);
      }
    }
    // NEVER fall back to global `knownPeerNonces` (e.g. background DM friends) when no peer is scoped to this group!
    if (scoped.length === 0) {
      return false;
    }
    return scoped.every((p) => WebRtcPeerMesh.channelOpenForKind(p, channel));
  }

  onRelayConnected(groupId: string): void {
    const socialOrBase = this.client.status?.socialBaseUrl ?? this.client.status?.baseUrl;
    if (socialOrBase) {
      this.setRelayBaseUrl(socialOrBase);
    }
    const isBgDmGroup = Boolean(groupId && (groupId.startsWith('ws-ctrl:dm:') || groupId.startsWith('dm:')));
    const inActiveServerVoiceRoom = Boolean(
      this.activeCallRoomId && !this.activeCallRoomId.startsWith('dm:'),
    );
    if (groupId && !(inActiveServerVoiceRoom && isBgDmGroup)) {
      this.signalGroupId = groupId;
    }
    const targetGroup = groupId || this.signalGroupId;
    if (!this.supported || !targetGroup || !this.client.isLive(targetGroup)) return;
    void this.refreshIceServers();
    void this.sendSignal(targetGroup, this.buildAnnouncePayload());
  }

  onRelayDisconnected(): void {
    // Keep already-connected P2P DataChannel / RTP sessions alive if a signaling relay restarts;
    // only prune unconnected or failed sessions.
    let changed = false;
    for (const [nonce, p] of [...this.peers.entries()]) {
      if (!WebRtcPeerMesh.sessionConnected(p)) {
        this.knownPeerNonces.delete(nonce);
        this.disposeSession(p);
        this.peers.delete(nonce);
        changed = true;
      }
    }
    this.maybeTerminateIdleSframeWorker();
    if (changed) this.emitStats();
  }

  onPresenceHint(handle: string, wireLeaf: number, groupId: string): void {
    const clean = sanitizeHandle(handle);
    const wsId = this.client.workspaceIdOfGroup(groupId) ?? groupId;
    for (const p of this.peers.values()) {
      if (!p.disposed && ((clean && p.remoteHandle === clean) || (wireLeaf >= 0 && p.remoteWireLeaf === wireLeaf))) {
        p.seenGroups.add(groupId);
        p.seenWorkspaces.add(wsId);
      }
    }
    if (!this.supported || !this.client.isLive(groupId)) return;
    const now = Date.now();
    const last = this.announceCooldown.get(groupId) ?? 0;
    if (now - last < 1500) return;
    this.announceCooldown.set(groupId, now);
    void this.sendSignal(groupId, {
      ...this.buildAnnouncePayload(),
      ts: now,
    });
  }

  resetPeers(): void {
    this.meshSessionGen++;
    for (const p of this.peers.values()) {
      this.sframeScriptWorker?.postMessage({ op: 'remove-peer', sessionId: p.remoteNonce });
      this.disposeSession(p);
    }
    this.peers.clear();
    this.pendingSessions.clear();
    this.signalQueues.clear();
    this.knownPeerNonces.clear();
    this.terminateSframeScriptWorker();
    this.emitStats();
  }

  dispose(): void {
    this.meshDisposed = true;
    liveMeshes.delete(this);
    this.nativeCaptureActivityUnsub?.();
    this.nativeCaptureActivityUnsub = null;
    this.perceptualOptimizer.dispose();
    this.epochChangeUnsub?.();
    this.epochChangeUnsub = null;
    this.roamingListenersCleanup?.();
    this.roamingListenersCleanup = null;
    if (this.supported && this.client.isLive(this.signalGroupId) && this.peers.size > 0) {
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
    this.terminateSframeScriptWorker();
    this.outboundSignalQueues.clear();
    this.sframeKeyCache.clear();
    this.sframeOutboundCounters.clear();
    this.sframeEpochGrace.clear();
    this.lastTelemetrySnapshot = null;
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

  sendControlDirect(groupId: string, epoch: number, sealedPayload: Uint8Array): number {
    if (!this.supported || this.peers.size === 0) return 0;
    let jsonFrame: string | null = null;
    let sent = 0;
    for (const peer of this.peers.values()) {
      const dc = peer.ctrlChannel;
      if (!dc || dc.readyState !== 'open') continue;
      if (dc.bufferedAmount > 65_536) continue;
      if (!jsonFrame) {
        jsonFrame = JSON.stringify({
          v: 1,
          signalKind: 'blind_ctrl',
          type: 'blind_ctrl',
          groupId,
          epoch,
          senderNonce: this.client.nonce,
          payloadB64: b64encode(sealedPayload),
          ts: Date.now(),
        });
      }
      try {
        dc.send(jsonFrame);
        sent++;
        this.counters.txCtrlP2p++;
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

  private sendSignal(groupId: string, payload: WebRtcSignalPayload): Promise<boolean> {
    const queueKey = payload.toNonce ?? groupId;
    const prev = this.outboundSignalQueues.get(queueKey) ?? Promise.resolve(true);
    const run = prev
      .catch(() => false)
      .then(async (): Promise<boolean> => {
        if (!this.client.isLive(groupId)) return false;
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
      });
    this.outboundSignalQueues.set(queueKey, run);
    void run.finally(() => {
      if (this.outboundSignalQueues.get(queueKey) === run) {
        this.outboundSignalQueues.delete(queueKey);
      }
    });
    return run;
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
      this.signalQueues.delete(msg.fromNonce);
      this.outboundSignalQueues.delete(msg.fromNonce);
      const existing = this.peers.get(msg.fromNonce);
      if (existing) {
        this.sframeScriptWorker?.postMessage({ op: 'remove-peer', sessionId: msg.fromNonce });
        this.disposeSession(existing);
        this.peers.delete(msg.fromNonce);
      }
      this.maybeTerminateIdleSframeWorker();
      this.emitStats();
      return;
    }

    this.knownPeerNonces.add(msg.fromNonce);
    const session = await this.ensurePeerSession(msg.fromNonce, cleanHandle, msg.fromWireLeaf, groupId);
    if (session.disposed) return;

    this.updateRemotePeerRoomScope(session, msg, kind);

    const isInitiator = this.client.nonce < msg.fromNonce;
    const isPolite = !isInitiator;

    try {
      if (kind === 'track_meta' || kind === 'track-meta' || kind === 'room_state') {
        this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        return;
      }

      if (kind === 'track_meta_request') {
        await this.sendTrackMeta(session);
        return;
      }

      if (kind === 'stream_quality_contract') {
        this.handleIncomingStreamQualityContract(session, msg as unknown as Record<string, unknown>);
        return;
      }

      if (kind === 'stream_delivery_report') {
        this.handleIncomingStreamDeliveryReport(session, msg as unknown as Record<string, unknown>);
        return;
      }

      if (kind === 'stream_delivery_nack') {
        this.handleIncomingStreamDeliveryNack(session, msg as unknown as Record<string, unknown>);
        return;
      }

      if (kind === 'peer-announce') {
        if (!msg.toNonce) {
          session.repliedAnnounce = true;
          await this.sendSignal(groupId, this.buildAnnouncePayload(msg.fromNonce));
        }
        if (
          isInitiator &&
          session.pc.signalingState === 'stable' &&
          session.ksChannel?.readyState !== 'open' &&
          !session.makingOffer
        ) {
          await this.initiateOffer(session, true, false);
        } else if (session.pendingNegotiation) {
          this.drainPendingNegotiation(session);
        }
        return;
      }

      if (kind === 'sdp-offer' && typeof msg.sdp === 'string') {
        const readyForOffer =
          !session.makingOffer &&
          (session.pc.signalingState === 'stable' || session.isSettingRemoteAnswerPending);
        const offerCollision = !readyForOffer;
        session.ignoreOffer = !isPolite && offerCollision;
        if (session.ignoreOffer) return;

        // Polite peer yields: invalidate any in-flight `createOffer()` and rollback ONLY if `have-local-offer`!
        session.offerGeneration++;
        this.clearHaveLocalOfferWatchdog(session);
        const hadLocalOffer = session.pc.signalingState === 'have-local-offer';
        if (session.makingOffer || hadLocalOffer) {
          // Ensure our rolled-back or in-flight local changes get renegotiated cleanly right after answering
          session.pendingNegotiation = true;
          session.forceNegotiation = true;
        }
        if (hadLocalOffer) {
          logCallTelemetry('webrtc', 'glare_rollback', {
            peerHandle: session.remoteHandle,
            reason: 'polite_offer_collision',
          });
          await session.pc.setLocalDescription({ type: 'rollback' });
        }

        // Apply track role map BEFORE setRemoteDescription so `ontrack` binds the authoritative tile immediately.
        if (msg.tracks || msg.metaTracks) {
          this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        }
        if (msg.iceRestart) {
          session.remoteDescSet = false;
        }
        await this.setRemoteDescriptionTuned(session, { type: 'offer', sdp: msg.sdp });
        session.remoteDescSet = true;
        await this.flushPendingCandidates(session);

        // Attach room-eligible local streams before createAnswer (or queue follow-up renegotiation if new m-lines needed)
        if (this.isPeerEligibleForMedia(session) && !this.isSframeBlockedForSession(session)) {
          for (const [mKind, mStream] of this.localStreams.entries()) {
            if (!session.localSenders.has(mKind)) {
              this.applyLocalStream(session, mKind, mStream);
            }
          }
        }

        const answer = await session.pc.createAnswer();
        await this.setLocalDescriptionTuned(session, answer);
        this.retuneSenders(session);
        if (!session.pendingNegotiation && !session.forceNegotiation && session.pc.signalingState === 'stable') {
          session.lastNegotiatedSignature = this.computeLocalNegotiationSignature(session);
          session.lastStableNegotiationAtMs = Date.now();
        }
        const rawLocalAnswerSdp = session.pc.localDescription?.sdp ?? answer.sdp;
        if (rawLocalAnswerSdp) {
          await this.sendSignal(groupId, {
            v: 1,
            type: 'sdp-answer',
            signalKind: 'sdp-answer',
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: msg.fromNonce,
            sdp: this.tuneOutboundWireSdp(rawLocalAnswerSdp, session, 'answer'),
            tracks: this.trackMetaFor(session),
            metaTracks: this.metaTracksFor(session),
            ...this.roomScopeSignalFields(),
            ts: Date.now(),
          });
        }
        this.drainPendingNegotiation(session);
        return;
      }

      if (kind === 'sdp-answer' && typeof msg.sdp === 'string') {
        // CRITICAL: Reset `ignoreOffer` immediately on `sdp-answer` so post-glare trickle ICE from
        // the polite peer is NEVER blackholed!
        session.ignoreOffer = false;
        this.clearHaveLocalOfferWatchdog(session);

        if (session.pc.signalingState !== 'have-local-offer') {
          this.drainPendingNegotiation(session);
          return;
        }
        if (msg.tracks || msg.metaTracks) {
          this.applyRemoteTrackMeta(session, msg.tracks, msg.metaTracks);
        }
        session.isSettingRemoteAnswerPending = true;
        try {
          await this.setRemoteDescriptionTuned(session, { type: 'answer', sdp: msg.sdp });
        } finally {
          session.isSettingRemoteAnswerPending = false;
        }
        session.remoteDescSet = true;
        session.lastNegotiatedSignature = this.computeLocalNegotiationSignature(session);
        session.lastStableNegotiationAtMs = Date.now();
        this.retuneSenders(session);
        await this.flushPendingCandidates(session);

        if (session.pendingIceRestart) {
          session.pendingIceRestart = false;
          this.triggerIceRestart(session);
        } else {
          this.drainPendingNegotiation(session);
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

  private createPeerConnectionWithTransforms(iceServers: RTCIceServer[]): {
    pc: RTCPeerConnection;
    encodedStreamsConfigured: boolean;
  } {
    const baseCfg: RTCConfiguration = {
      iceServers,
      iceCandidatePoolSize: 4,
    };
    if (this.iceTransportPolicy) {
      baseCfg.iceTransportPolicy = this.iceTransportPolicy;
    }
    const scriptCapable = isScriptTransformSupported();
    const createStreamsCapable = isCreateEncodedStreamsSupported();
    if (this.sframeTransformCapable && createStreamsCapable) {
      try {
        const extCfg = {
          ...baseCfg,
          encodedInsertableStreams: true,
        } as RTCConfiguration;
        return {
          pc: new RTCPeerConnection(extCfg),
          encodedStreamsConfigured: true,
        };
      } catch {
        /* fallback to standard RTCConfiguration (still transform-capable if RTCRtpScriptTransform exists) */
      }
    }
    return {
      pc: new RTCPeerConnection(baseCfg),
      encodedStreamsConfigured: Boolean(this.sframeTransformCapable && scriptCapable),
    };
  }

  private async ensurePeerSession(
    remoteNonce: string,
    remoteHandle: string,
    remoteWireLeaf: number,
    groupId: string,
  ): Promise<PeerSession> {
    const wsId = this.client.workspaceIdOfGroup(groupId) ?? groupId;
    const existing = this.peers.get(remoteNonce);
    if (existing && !existing.disposed && existing.pc.connectionState !== 'closed') {
      existing.remoteHandle = remoteHandle;
      existing.remoteWireLeaf = remoteWireLeaf;
      const inActiveServerVoice = Boolean(this.activeCallRoomId && !this.activeCallRoomId.startsWith('dm:'));
      const isBgDm = groupId.startsWith('ws-ctrl:dm:') || groupId.startsWith('dm:');
      if (!(inActiveServerVoice && isBgDm)) {
        existing.groupId = groupId;
      }
      existing.seenGroups.add(groupId);
      existing.seenWorkspaces.add(wsId);
      return existing;
    }
    if (existing) {
      this.sframeScriptWorker?.postMessage({ op: 'remove-peer', sessionId: remoteNonce });
      this.disposeSession(existing);
      this.peers.delete(remoteNonce);
    }

    const inFlight = this.pendingSessions.get(remoteNonce);
    if (inFlight) return inFlight;

    const mySessionGen = this.meshSessionGen;
    const createPromise = (async (): Promise<PeerSession> => {
      const iceServers = await this.resolveIceServersForPeer();
      if (this.meshDisposed || mySessionGen !== this.meshSessionGen) {
        throw new Error('PeerMesh reset or disposed while resolving ICE servers');
      }
      const { pc, encodedStreamsConfigured } = this.createPeerConnectionWithTransforms(iceServers);
      const session: PeerSession = {
        createdAtMs: Date.now(),
        remoteNonce,
        remoteHandle,
        remoteWireLeaf,
        groupId,
        seenGroups: new Set([groupId]),
        seenWorkspaces: new Set([wsId]),
        pc,
        ksChannel: null,
        swarmChannel: null,
        ctrlChannel: null,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        offerGeneration: 0,
        pendingNegotiation: false,
        haveLocalOfferTimer: null,
        remoteDescSet: false,
        pendingIce: [],
        repliedAnnounce: false,
        disconnectTimer: null,
        pendingIceRestart: false,
        lastIceRestartMs: 0,
        iceRestartCount: 0,
        disposed: false,
        remoteCallRoomId: undefined,
        remoteRoomScoped: false,
        encodedStreamsConfigured,
        remoteSframeTransformSupported: false,
        remoteSframeKnown: false,
        sframeSenderTransforms: new WeakSet(),
        sframeReceiverTransforms: new WeakSet(),
        sframeAttachedSenderCount: 0,
        sframeAttachedReceiverCount: 0,
        sframeTransformActive: false,
        sframeReplayWindows: new Map(),
        negotiatedPrimaryVideoMime: '',
        negotiatedVideoPtMimes: {},
        remoteMediaCleanup: [],
        remoteMediaCleanupByStream: new Map(),
        prevStatsSample: null,
        localSenders: new Map(),
        remoteKinds: new Map(),
        remoteTrackKinds: new Map(),
        remoteMidKinds: new Map(),
        remoteMidStreams: new Map(),
        authoritativeRemoteStreams: new Set(),
        remoteStreams: new Map(),
        remoteTiles: new Map(),
        screenComposite: null,
        boundRemoteTiles: new Map(),
        forcedVideoCodec: null,
        watchdogFallbackStage: 0,
        zeroFrameWatchdogTriggered: false,
        zeroFrameWatchdogTimer: null,
        zeroFrameWatchdogInFlight: false,
        prevWatchdogSample: null,
        watchdogStrikes: { tx: 0, rx: 0 },
        lastNegotiatedSignature: '',
        lastStableNegotiationAtMs: 0,
        lastOfferSentAtMs: 0,
        rapidNegotiationCount: 0,
        forceNegotiation: false,
        pendingCodecPrefsReapply: false,
        screenBwePrimedAfterIce: false,
        remoteStreamContract: null,
        lastRemoteDeliveryReport: null,
        consecutiveZeroRxContractChecks: 0,
        lastDeliveryNackSentAtMs: 0,
        lastDeliveryNackHandledAtMs: 0,
        nackRecoveryAttempts: 0,
        lastDeliveryVerifiedLoggedKey: '',
        lastDeliveryReportRelayFallbackAtMs: 0,
      };

      pc.ontrack = (ev) => {
        this.handleRemoteTrack(session, ev);
      };

      pc.onnegotiationneeded = () => {
        if (session.disposed || session.pc.signalingState === 'closed') return;
        const now = Date.now();
        const curSig = this.computeLocalNegotiationSignature(session);
        if (
          !session.forceNegotiation &&
          !session.pendingIceRestart &&
          !session.pendingCodecPrefsReapply &&
          session.remoteDescSet &&
          session.lastNegotiatedSignature !== '' &&
          curSig === session.lastNegotiatedSignature &&
          now - Math.max(session.lastStableNegotiationAtMs, session.lastOfferSentAtMs) < 1500
        ) {
          session.rapidNegotiationCount += 1;
          if (session.rapidNegotiationCount === 1 || session.rapidNegotiationCount % 25 === 0) {
            logCallTelemetry('webrtc', 'negotiation_storm_suppressed', {
              peerHandle: session.remoteHandle,
              rapidCount: session.rapidNegotiationCount,
            });
          }
          return;
        }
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

      let lastLoggedIceKey = '';
      const onConnectionHealthChange = (): void => {
        if (session.disposed) return;
        const st = pc.connectionState;
        const iceSt = pc.iceConnectionState;
        const iceKey = `${st}|${iceSt}`;
        if (iceKey !== lastLoggedIceKey) {
          lastLoggedIceKey = iceKey;
          logCallTelemetry('webrtc', 'ice_state_change', {
            peerHandle: session.remoteHandle,
            connectionState: st,
            iceConnectionState: iceSt,
            callRoomId: session.remoteCallRoomId ?? this.activeCallRoomId,
          });
        }

        if (st === 'connected' || iceSt === 'connected' || iceSt === 'completed') {
          if (session.disconnectTimer !== null) {
            globalThis.clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
          }
          session.iceRestartCount = 0;
          this.startZeroFrameWatchdog(session);
          this.retuneSenders(session);
          const confirmTimer = globalThis.setTimeout(() => {
            if (!session.disposed && WebRtcPeerMesh.sessionConnected(session)) {
              this.retuneSenders(session);
            }
          }, 120);
          (confirmTimer as unknown as { unref?: () => void })?.unref?.();
          void this.sendTrackMeta(session);
          const hasUntagged = [...session.remoteStreams.keys()].some(
            (sid) => !session.authoritativeRemoteStreams.has(sid),
          );
          if (hasUntagged) {
            void this.sendTrackMetaRequest(session);
          }
          this.attachDeferredMediaIfReady(session);
          this.drainPendingNegotiation(session);
          this.emitStats();
          return;
        }

        if (st === 'failed' || iceSt === 'failed') {
          this.clearZeroFrameWatchdog(session);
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
          this.knownPeerNonces.delete(remoteNonce);
          this.sframeScriptWorker?.postMessage({ op: 'remove-peer', sessionId: remoteNonce });
          this.disposeSession(session);
          this.peers.delete(remoteNonce);
          this.maybeTerminateIdleSframeWorker();
          this.emitStats();
        }
      };

      pc.onconnectionstatechange = onConnectionHealthChange;
      pc.oniceconnectionstatechange = onConnectionHealthChange;

      this.peers.set(remoteNonce, session);
      if (this.isPeerEligibleForMedia(session)) {
        for (const [kind, stream] of this.localStreams) {
          this.applyLocalStream(session, kind, stream);
        }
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
    if (session.disposed || session.pc.signalingState === 'closed') return;
    if (session.makingOffer || session.pc.signalingState !== 'stable') {
      session.pendingNegotiation = true;
      return;
    }

    const needsInitialDcs =
      createDataChannels && (!session.ksChannel || !session.swarmChannel || !session.ctrlChannel);
    if (!iceRestart && !session.forceNegotiation && !session.pendingCodecPrefsReapply && !needsInitialDcs) {
      const now = Date.now();
      const curSig = this.computeLocalNegotiationSignature(session);
      if (
        session.remoteDescSet &&
        session.lastNegotiatedSignature !== '' &&
        curSig === session.lastNegotiatedSignature &&
        now - Math.max(session.lastStableNegotiationAtMs, session.lastOfferSentAtMs) < 1500
      ) {
        session.rapidNegotiationCount += 1;
        session.pendingNegotiation = false;
        return;
      }
    }

    session.forceNegotiation = false;
    session.rapidNegotiationCount = 0;
    session.lastOfferSentAtMs = Date.now();
    if (session.pendingCodecPrefsReapply) {
      this.reapplySessionVideoCodecPreferences(session);
    }

    session.ignoreOffer = false;
    session.makingOffer = true;
    const myGen = ++session.offerGeneration;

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

      session.pendingNegotiation = false;
      const offer = await session.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      // Abort cleanly if a remote offer won during `await createOffer`
      if (session.disposed || myGen !== session.offerGeneration || session.pc.signalingState !== 'stable') {
        return;
      }
      if (iceRestart) {
        session.remoteDescSet = false;
        session.screenBwePrimedAfterIce = false;
      }
      await this.setLocalDescriptionTuned(session, offer);
      if (session.disposed || myGen !== session.offerGeneration) {
        return;
      }
      if ((session.pc.signalingState as RTCSignalingState) === 'have-local-offer') {
        this.armHaveLocalOfferWatchdog(session, myGen);
      }
      // IMPORTANT: Do NOT call `this.retuneSenders(session)` while `signalingState === 'have-local-offer'`!
      // Sender parameters are retuned only once `signalingState === 'stable'` after `sdp-answer` or `createAnswer`.
      const rawLocalOfferSdp = session.pc.localDescription?.sdp ?? offer.sdp;
      if (rawLocalOfferSdp) {
        await this.sendSignal(session.groupId, {
          v: 1,
          type: 'sdp-offer',
          signalKind: 'sdp-offer',
          fromNonce: this.client.nonce,
          fromHandle: this.client.handle,
          fromWireLeaf: this.client.wireLeaf,
          toNonce: session.remoteNonce,
          sdp: this.tuneOutboundWireSdp(rawLocalOfferSdp, session, 'offer'),
          tracks: this.trackMetaFor(session),
          metaTracks: this.metaTracksFor(session),
          ...this.roomScopeSignalFields(),
          iceRestart: iceRestart || undefined,
          ts: Date.now(),
        });
        if (session.ctrlChannel?.readyState === 'open') {
          this.sendCtrlDcJson(session, {
            v: 1,
            signalKind: 'track_meta',
            type: 'track_meta',
            tracks: this.trackMetaFor(session),
            metaTracks: this.metaTracksFor(session),
            ...this.roomScopeSignalFields(),
            ts: Date.now(),
          });
        }
      }
    } finally {
      session.makingOffer = false;
      this.drainPendingNegotiation(session);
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
          const parsed = JSON.parse(rawText) as Omit<Partial<WebRtcSignalPayload>, 'signalKind' | 'type'> & {
            signalKind?: string;
            type?: string;
            tracks?: unknown;
            metaTracks?: unknown;
            groupId?: string;
            epoch?: number;
            senderNonce?: string;
            payloadB64?: string;
          };
          const kind = parsed?.signalKind ?? parsed?.type;
          if (kind === 'blind_ctrl') {
            if (typeof parsed.groupId === 'string' && typeof parsed.payloadB64 === 'string') {
              this.counters.rxCtrlP2p++;
              const ep = typeof parsed.epoch === 'number' && parsed.epoch > 0 ? parsed.epoch : 1;
              const sender = typeof parsed.senderNonce === 'string' && parsed.senderNonce ? parsed.senderNonce : session.remoteNonce;
              this.client.ingestDirectControl(parsed.groupId, ep, sender, b64decode(parsed.payloadB64));
              this.emitStats();
            }
            return;
          }
          this.updateRemotePeerRoomScope(session, parsed as Partial<WebRtcSignalPayload>);
          if (kind === 'track_meta' || kind === 'track-meta' || kind === 'room_state') {
            this.applyRemoteTrackMeta(session, parsed.tracks, parsed.metaTracks);
          } else if (kind === 'track_meta_request') {
            void this.sendTrackMeta(session);
          } else if (kind === 'stream_quality_contract') {
            this.handleIncomingStreamQualityContract(session, parsed as unknown as Record<string, unknown>);
          } else if (kind === 'stream_delivery_report') {
            this.handleIncomingStreamDeliveryReport(session, parsed as unknown as Record<string, unknown>);
          } else if (kind === 'stream_delivery_nack') {
            this.handleIncomingStreamDeliveryNack(session, parsed as unknown as Record<string, unknown>);
          }
        } catch {
          /* ignore malformed control frame */
        }
      };
    }

    dc.onopen = () => {
      this.attachDeferredMediaIfReady(session);
      if (dc.label === WEBRTC_CTRL_CHANNEL_LABEL) {
        this.sendCtrlDcJson(session, {
          v: 1,
          signalKind: 'track_meta',
          type: 'track_meta',
          tracks: this.trackMetaFor(session),
          metaTracks: this.metaTracksFor(session),
          ...this.roomScopeSignalFields(),
          ts: Date.now(),
        });
        if (
          this.localStreams.has('screen') &&
          this.isPeerEligibleForMedia(session) &&
          !this.isSframeBlockedForSession(session)
        ) {
          void this.sendStreamQualityContract(session, true, false);
        }
      }
      this.drainPendingNegotiation(session);
      this.emitStats();
    };
    dc.onclose = () => this.emitStats();
    dc.onerror = () => this.emitStats();
  }

  private disposeSession(session: PeerSession): void {
    if (session.disposed) return;
    session.disposed = true;
    this.knownPeerNonces.delete(session.remoteNonce);
    this.signalQueues.delete(session.remoteNonce);
    this.outboundSignalQueues.delete(session.remoteNonce);
    this.clearHaveLocalOfferWatchdog(session);
    this.clearZeroFrameWatchdog(session);
    if (session.disconnectTimer !== null) {
      globalThis.clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    for (const cleanup of session.remoteMediaCleanup.splice(0)) {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
    for (const list of session.remoteMediaCleanupByStream.values()) {
      for (const cleanup of list) {
        try {
          cleanup();
        } catch {
          /* ignore */
        }
      }
    }
    session.remoteMediaCleanupByStream.clear();
    for (const kind of [...session.remoteTiles.keys()]) this.endRemoteTile(session, kind);
    session.boundRemoteTiles.clear();
    session.screenComposite = null;
    session.remoteStreams.clear();
    session.remoteKinds.clear();
    session.remoteTrackKinds.clear();
    session.remoteMidKinds.clear();
    session.remoteMidStreams.clear();
    session.authoritativeRemoteStreams.clear();
    session.sframeReplayWindows.clear();
    session.localSenders.clear();
    session.prevStatsSample = null;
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
