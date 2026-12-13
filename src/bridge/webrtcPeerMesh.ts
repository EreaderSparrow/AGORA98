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
  SFrameReplayWindow,
  composeMlsKid,
  computeRfc9605Nonce,
  decodeRfc9605Header,
  decomposeMlsKid,
  deriveRfc9605SframeKeyAndSalt,
  encodeRfc9605Header,
} from './liveMediaWebAudio';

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
  | 'room_state';

export type WebRtcSignalKind = WebRtcSignalType;

export type MediaTrackKind = 'voice' | 'camera' | 'screen';
export const MEDIA_TRACK_KINDS: ReadonlyArray<MediaTrackKind> = ['voice', 'camera', 'screen'] as const;

export interface WebRtcVideoQualityConfig {
  cameraMaxBitrateBps?: number;
  cameraFps?: number;
  screenMaxBitrateBps?: number;
  screenFps?: number;
  preferredCodec?: VideoCodecHw;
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

/**
 * Rewrites every Opus `a=fmtp:` line (inserting one if absent) with
 * `stereo=1;sprop-stereo=1;maxaveragebitrate=<bps>;maxplaybackrate=48000;sprop-maxcapturerate=48000;usedtx=0;useinbandfec=1;minptime=10`,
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
    ['maxplaybackrate', '48000'],
    ['sprop-maxcapturerate', '48000'],
    ['usedtx', '0'],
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

/**
 * Injects `x-google-start-bitrate=<kbps>` (plus optional `x-google-min-bitrate` and
 * `x-google-max-bitrate`) on primary video codecs (VP8/VP9/H264/H265/HEVC/AV1)
 * in outbound wire SDP so WebRTC GCC BWE starts crisp for 4K60 instead of ramping from 300 kbps.
 */
export function mungeVideoStartBitrateSdp(
  sdp: string,
  startBitrateKbps = 2500,
  minBitrateKbps?: number,
  maxBitrateKbps?: number,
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
  const startKbps = Math.max(400, Math.min(35_000, Math.round(startBitrateKbps)));
  const extraParts: string[] = [`x-google-start-bitrate=${startKbps}`];
  if (typeof minBitrateKbps === 'number' && Number.isFinite(minBitrateKbps) && minBitrateKbps > 0) {
    extraParts.push(`x-google-min-bitrate=${Math.max(300, Math.min(startKbps, Math.round(minBitrateKbps)))}`);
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
      if (/x-google-start-bitrate=/i.test(f[2])) {
        out.push(l);
      } else {
        const sep = f[2].trim().length > 0 ? ';' : '';
        out.push(`a=fmtp:${f[1]} ${f[2].trim()}${sep}${extraStr}`);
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

function isLikelyHevcAnnexBNalHeader(b0: number, b1: number): boolean {
  if ((b0 & 0x80) !== 0) return false; // forbidden_zero_bit
  const layerId = ((b0 & 0x01) << 5) | ((b1 >> 3) & 0x1f);
  const tidPlus1 = b1 & 0x07;
  if (layerId !== 0 || tidPlus1 < 1 || tidPlus1 > 7) return false;
  const hevcNalType = (b0 >> 1) & 0x3f;
  const h264NalType = b0 & 0x1f;
  // HEVC VPS/SPS/PPS/AUD/SEI (types 32..40) or HEVC TRAIL_R (0x02, H.264 type 2 partition never used in WebRTC)
  // or H.264 unspecified type 0 (e.g. HEVC VPS 0x40 has h264NalType === 0).
  return h264NalType === 0 || h264NalType === 2 || (hevcNalType >= 32 && hevcNalType <= 40 && (b0 & 0x60) === 0x40 && b1 === 0x01);
}

/**
 * Computes the exact byte length of the unencrypted codec bitstream prefix (authenticated via
 * AES-128-GCM AAD) so hardware H.264, H.265/HEVC, AV1, VP9, and VP8 RTP packetizers & decoders
 * work seamlessly with SFrame E2EE at 4K60 without forcing software VP8.
 *
 * Crucially, this parser is 100% prefix-determined (depends exclusively on `raw[0..hdrLen-1]` and
 * `isKeyFrame`), guaranteeing identical `hdrLen` computation on sender and receiver across
 * Windows WebView2, macOS WKWebView, Linux, and Android without out-of-band codec state drift.
 */
export function computeVideoUnencryptedHeaderLength(
  raw: Uint8Array,
  isKeyFrame: boolean,
  codecMime?: string | null,
): number {
  const len = raw.byteLength;
  if (len <= 1) return len;
  const mime = String(codecMime ?? '').trim().toLowerCase();

  if (mime === 'video/vp8') {
    const vp8Key = (raw[0] & 0x01) === 0;
    return Math.min(len, vp8Key ? 10 : 1);
  }

  if (mime === 'video/av1') {
    let pos = 0;
    while (pos < len) {
      const obuHdr = raw[pos];
      const obuType = (obuHdr >> 3) & 0x0f;
      const hasExt = (obuHdr & 0x04) !== 0;
      const hasSize = (obuHdr & 0x02) !== 0;
      const hdrBytes = 1 + (hasExt ? 1 : 0);
      if (pos + hdrBytes > len) break;
      let lebBytes = 0;
      let obuPayloadSize = 0;
      if (hasSize) {
        for (let i = 0; i < 8 && pos + hdrBytes + i < len; i++) {
          const b = raw[pos + hdrBytes + i];
          obuPayloadSize |= (b & 0x7f) << (7 * i);
          lebBytes++;
          if ((b & 0x80) === 0) break;
        }
      }
      // Stop at first Frame (6), TileGroup (4), FrameHeader (3), or RedundantFrameHeader (7) OBU
      if (obuType === 6 || obuType === 4 || obuType === 3 || obuType === 7 || !hasSize) {
        return Math.min(len, pos + hdrBytes + lebBytes + 2);
      }
      const nextPos = pos + hdrBytes + lebBytes + obuPayloadSize;
      if (nextPos <= pos || nextPos >= len) break;
      pos = nextPos;
    }
    return Math.min(len, isKeyFrame ? 32 : 8);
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
    return len;
  }

  return Math.min(len, isKeyFrame ? 32 : 8);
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

export function intersectVideoCodecCapabilities<T extends VideoCodecCapabilityLike>(
  senderCodecs: ReadonlyArray<T>,
  receiverCodecs?: ReadonlyArray<VideoCodecCapabilityLike> | null,
): T[] {
  if (!Array.isArray(senderCodecs) || senderCodecs.length === 0) return [];
  if (!Array.isArray(receiverCodecs) || receiverCodecs.length === 0) return [...senderCodecs];
  const capKey = (c: VideoCodecCapabilityLike): string =>
    `${String(c?.mimeType ?? '').trim().toLowerCase()}|${String(c?.sdpFmtpLine ?? '').trim()}`;
  const rxKeys = new Set(receiverCodecs.map(capKey));
  return senderCodecs.filter((c) => rxKeys.has(capKey(c)));
}

/**
 * Pure codec ranking helper for peer video transceivers:
 *  - Ranks only H.264 `packetization-mode=1` (or empty `sdpFmtpLine`), moving `pm=0` entries to the end (never dropped)
 *  - Preserves `rtx`/`red`/`ulpfec`/`flexfec` and unranked codecs in `rest`
 *  - Keeps hardware H.264 / HEVC / AV1 primary EVEN when SFrame E2EE is active (paired with
 *    `computeVideoUnencryptedHeaderLength` Annex-B NAL preservation, matching Discord `libdave`)
 *  - Places VP8 first (`VP8, VP9, H264`) only when `forcedCodec === 'video/vp8'` (watchdog fallback)
 *    or on Android without hardware H.264 / Android emulator (`goldfish`/`ranchu`/`sdk_gphone`)
 */
export function rankVideoCodecsForPeer<T extends VideoCodecCapabilityLike>(
  codecs: ReadonlyArray<T>,
  opts: RankVideoCodecsOptions = {},
): T[] {
  if (!Array.isArray(codecs) || codecs.length === 0) return [];
  const kind: MediaTrackKind = opts.kind ?? 'camera';
  const preferred = opts.preferredCodec;

  // Cross-platform hardware encode/decode priority (NVENC / AMF / QSV / VideoToolbox / MediaCodec):
  let wantedTokens =
    kind === 'camera'
      ? ['video/h264', 'video/vp9', 'video/vp8']
      : preferred === 'Av1Hw'
        ? ['video/av1', 'video/h264', 'video/hevc', 'video/h265', 'video/vp9']
        : preferred === 'Vp9Hw'
          ? ['video/vp9', 'video/h264', 'video/vp8']
          : ['video/h264', 'video/hevc', 'video/h265', 'video/av1', 'video/vp9'];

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

  const ranked: T[] = [];
  const rankedSet = new Set<T>();
  for (const token of wantedTokens) {
    for (const c of eligible) {
      if (!rankedSet.has(c) && String(c?.mimeType ?? '').trim().toLowerCase() === token) {
        ranked.push(c);
        rankedSet.add(c);
      }
    }
  }
  const rest = eligible.filter((c) => !rankedSet.has(c));
  return [...ranked, ...rest, ...demotedH264Pm0];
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

export function isEncodedTransformSupported(): boolean {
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
  sframeTransformActive: boolean;
  sframeReplayWindows: Map<string, SFrameReplayWindow>;
  /** Cleanup callbacks for `ended` / `removetrack` listeners registered on remote media. */
  remoteMediaCleanup: Array<() => void>;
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
  /** Forced fallback codec (`'video/vp8'`) set at most once per session by the zero-frame watchdog. */
  forcedVideoCodec: string | null;
  zeroFrameWatchdogTriggered: boolean;
  zeroFrameWatchdogTimer: ReturnType<typeof setInterval> | null;
  zeroFrameWatchdogInFlight: boolean;
  prevWatchdogSample: ZeroFrameWatchdogSample | null;
  watchdogStrikes: ZeroFrameWatchdogStrikes;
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
  private knownPeerNonces = new Set<string>();
  private announceCooldown = new Map<string, number>();
  private sframeKeyCache = new Map<string, Promise<SframeMediaCipherKey>>();
  private sframeOutboundCounters = new Map<string, bigint>();
  private sframeEpochGrace = new Map<string, { newest: number; epochs: Map<number, number | null> }>();
  private transceiverCodecSignatures = new WeakMap<RTCRtpTransceiver, string>();
  private lastTelemetrySnapshot: (WebRtcCallTelemetrySnapshot & { mediaEncryptionMode: MediaEncryptionMode }) | null =
    null;
  private roamingListenersCleanup: (() => void) | null = null;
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
    this.requireSframeE2ee = Boolean(opts.requireSframeE2ee);
    this.sframeTransformCapable = this.supported && this.sframeMediaEnabled && isEncodedTransformSupported();
    this.customIceServers = opts.iceServers ? cloneIceServers(opts.iceServers) : null;
    this.iceTransportPolicy = opts.iceTransportPolicy;
    this.iceServers = this.customIceServers ? cloneIceServers(this.customIceServers) : cloneDefaultStunServers();
    this.resolvedTurnEnabled = hasTurnIceServer(this.iceServers);
    this.relayBaseUrl = normalizeRelayUrlForIce(opts.relayBaseUrl ?? client.status?.baseUrl ?? null);
    this.preferredFrameRate = clampFps(opts.preferredFrameRate ?? 60);
    this.opusBitrateBps = clampOpusBitrate(opts.opusBitrateBps ?? OPUS_HD_BITRATE_BPS);
    this.videoQuality = { ...(opts.videoQuality ?? {}) };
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
    this.videoQuality = {
      ...this.videoQuality,
      ...cfg,
    };
    if (typeof cfg.screenFps === 'number' && Number.isFinite(cfg.screenFps)) {
      this.preferredFrameRate = clampFps(cfg.screenFps);
    } else if (typeof cfg.cameraFps === 'number' && Number.isFinite(cfg.cameraFps)) {
      this.preferredFrameRate = clampFps(Math.max(this.preferredFrameRate, cfg.cameraFps));
    }
    for (const session of this.peers.values()) {
      this.retuneSenders(session);
    }
  }

  getVideoQualityConfig(): WebRtcVideoQualityConfig {
    return { ...this.videoQuality };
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
      if (prefsChanged) {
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
        void this.negotiate(session);
      }
      return;
    }

    for (const [kind, stream] of this.localStreams.entries()) {
      this.applyLocalStream(session, kind, stream);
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
    const live = stream && stream.getTracks().some((t) => t.readyState !== 'ended') ? stream : null;
    if (live) this.localStreams.set(kind, live);
    else this.localStreams.delete(kind);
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

    this.applyVideoContentHint(videoTrack, kind);
    this.localStreams.set(kind, newStream);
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
      const targetFps = this.resolveTargetVideoFps('screen', track);
      // 60+ FPS screen shares prioritize fluid motion (`'motion'`); <= 30 FPS prioritizes static text (`'detail'`).
      hintTrack.contentHint = targetFps >= 60 ? 'motion' : 'detail';
    } else if (!hintTrack.contentHint) {
      hintTrack.contentHint = 'motion';
    }
  }

  private applyCodecPreferencesToTransceiver(
    pc: RTCPeerConnection,
    sender: RTCRtpSender,
    kind: MediaTrackKind = 'camera',
    session?: PeerSession,
  ): boolean {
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
      const sig = `${sframeActive ? '1' : '0'}|${kind}|${forcedCodec ?? ''}|${preferred ?? ''}`;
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

  private applyLocalStream(session: PeerSession, kind: MediaTrackKind, stream: MediaStream | null): boolean {
    const pc = session.pc;
    if (session.disposed || pc.signalingState === 'closed') return false;
    if (stream && (!this.isPeerEligibleForMedia(session) || this.isSframeBlockedForSession(session))) {
      return false;
    }

    const entry = session.localSenders.get(kind);
    const tracks = stream ? stream.getTracks().filter((t) => t.readyState !== 'ended') : [];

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
    }

    let modifiedSdpTracks = false;
    if (entry) {
      for (const sender of entry.senders) {
        try {
          pc.removeTrack(sender);
          modifiedSdpTracks = true;
        } catch {
          /* already removed / pc closing */
        }
      }
      session.localSenders.delete(kind);
    }

    if (!stream || tracks.length === 0) {
      if (modifiedSdpTracks) {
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
      void this.negotiate(session);
    }
    return modifiedSdpTracks;
  }

  private async tuneSender(
    sender: RTCRtpSender,
    kind: MediaTrackKind,
    mediaKind: string,
    pc?: RTCPeerConnection,
    session?: PeerSession,
  ): Promise<void> {
    if (mediaKind === 'video' && pc) {
      this.applyCodecPreferencesToTransceiver(pc, sender, kind, session);
    }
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
      };
      const origEncKeys = new Set(Object.keys(enc));
      let targetMaxBitrate: number;
      let targetMaxFramerate: number | undefined;
      let targetScaleDown: number | undefined;
      if (mediaKind === 'audio') {
        // Soundshare (screen system/game audio) gets full 256+ kbps stereo Opus independent of voice bitrate
        targetMaxBitrate =
          kind === 'screen' ? Math.max(this.opusBitrateBps, OPUS_HD_BITRATE_BPS) : this.opusBitrateBps;
        enc.maxBitrate = targetMaxBitrate;
        enc.networkPriority = 'high';
        enc.priority = 'high';
      } else {
        const targetFps = this.resolveTargetVideoFps(kind, sender.track);
        if (kind === 'screen') {
          // Discord Go-Live style BALANCED degradation at 60 FPS prevents WebRTC from dropping 4K60 down to 15 FPS
          params.degradationPreference =
            targetFps >= 120 ? 'maintain-framerate' : targetFps >= 60 ? 'balanced' : 'maintain-resolution';
        } else {
          params.degradationPreference = 'maintain-framerate';
        }
        targetMaxFramerate = targetFps;
        targetMaxBitrate =
          kind === 'screen'
            ? (this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS)
            : (this.videoQuality.cameraMaxBitrateBps ?? DEFAULT_CAMERA_MAX_BITRATE_BPS);
        targetScaleDown = 1.0;
        enc.maxFramerate = targetMaxFramerate;
        enc.maxBitrate = targetMaxBitrate;
        enc.scaleResolutionDownBy = targetScaleDown;
        enc.networkPriority = 'high';
        enc.priority = 'high';
      }
      try {
        await sender.setParameters(params);
      } catch {
        // WebKit / WKWebView rejects unknown fields (`degradationPreference`, `priority`, `networkPriority`).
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
      }
    } catch {
      /* parameters not yet writable before SDP settles or unsupported field on engine */
    }
  }

  /** Re-applies smooth high-FPS / bitrate parameters once SDP settles or connection opens. */
  private retuneSenders(session: PeerSession): void {
    for (const [kind, entry] of session.localSenders) {
      for (const sender of entry.senders) {
        if (sender.track) void this.tuneSender(sender, kind, sender.track.kind, session.pc, session);
      }
    }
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
      });
    } catch {
      /* UI handler errors must never break signaling */
    }
  }

  private endRemoteTile(session: PeerSession, kind: MediaTrackKind): void {
    const hadTile = session.remoteTiles.has(kind);
    session.remoteTiles.delete(kind);
    session.boundRemoteTiles.delete(kind);
    if (kind === 'screen' && session.screenComposite) {
      for (const tr of [...session.screenComposite.getTracks()]) {
        try {
          session.screenComposite.removeTrack(tr);
        } catch {
          /* ignore */
        }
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

  private dropRemoteStream(session: PeerSession, stream: MediaStream): void {
    const kind = session.remoteKinds.get(stream.id);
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

  private handleRemoteTrack(session: PeerSession, ev: RTCTrackEvent): void {
    if (ev.receiver) {
      this.attachReceiverSframeTransformIfSupported(session, ev.receiver, ev.track?.kind ?? 'video');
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

    const onTrackEnded = () => {
      if (!s.getTracks().some((t) => t.readyState !== 'ended')) this.dropRemoteStream(session, s);
      else if (session.remoteKinds.get(s.id) === 'screen' && session.remoteTiles.has('screen')) {
        this.bindRemoteTile(session, 'screen', s);
      }
    };
    ev.track.addEventListener('ended', onTrackEnded);
    session.remoteMediaCleanup.push(() => ev.track.removeEventListener('ended', onTrackEnded));
    if (firstSight) {
      const onRemoveTrack = () => {
        if (s.getTracks().length === 0) this.dropRemoteStream(session, s);
        else if (session.remoteKinds.get(s.id) === 'screen' && session.remoteTiles.has('screen')) {
          this.bindRemoteTile(session, 'screen', s);
        }
      };
      s.addEventListener('removetrack', onRemoveTrack);
      session.remoteMediaCleanup.push(() => s.removeEventListener('removetrack', onRemoveTrack));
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
      rec = { newest: epoch, epochs: new Map() };
      this.sframeEpochGrace.set(groupId, rec);
    }
    if (epoch > rec.newest) {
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
            if (k.startsWith(prefix)) sess.sframeReplayWindows.delete(k);
          }
        }
      }
    }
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

  private syncEncodedTransformsForSession(session: PeerSession): void {
    if (!this.sframeTransformCapable || !session.encodedStreamsConfigured) {
      session.sframeTransformActive = false;
      return;
    }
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
    session.sframeTransformActive = session.remoteSframeTransformSupported;
  }

  private attachSenderSframeTransformIfSupported(
    session: PeerSession,
    sender: RTCRtpSender,
    mediaKind: string,
  ): void {
    if (!this.sframeTransformCapable || !session.encodedStreamsConfigured) return;
    if (session.sframeSenderTransforms.has(sender)) return;
    const encSender = sender as unknown as {
      createEncodedStreams?: () => EncodedStreamsPair;
    };
    if (typeof encSender.createEncodedStreams !== 'function') return;

    try {
      const streams = encSender.createEncodedStreams();
      session.sframeSenderTransforms.add(sender);
      const isVideo = mediaKind === 'video';

      const transform = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
        transform: async (frame, controller) => {
          try {
            if (!frame.data || frame.data.byteLength === 0) {
              return;
            }
            if (session.remoteSframeKnown && !session.remoteSframeTransformSupported) {
              session.sframeTransformActive = false;
              if (this.requireSframeE2ee) {
                return; // Fail closed: drop frame when peer lacks SFrame and E2EE is required
              }
              controller.enqueue(frame);
              return;
            }
            if (!session.remoteSframeKnown || !session.remoteSframeTransformSupported) {
              session.sframeTransformActive = false;
              return; // Fail closed before peer SFrame capability is confirmed
            }

            const raw = new Uint8Array(frame.data);
            const hdrLen = isVideo ? computeVideoUnencryptedHeaderLength(raw, frame.type === 'key') : 0;
            if (raw.byteLength <= hdrLen) {
              return; // Fail closed: never emit unencrypted short/header-only payload
            }

            const epoch = this.client.getEpoch(session.groupId);
            const leaf = this.client.wireLeaf;
            const { key, salt } = await this.deriveSframeMediaKey(session.groupId, epoch, leaf);
            const ctrKey = `${session.groupId}:${epoch}:${leaf}`;
            const ctr = (this.sframeOutboundCounters.get(ctrKey) ?? 0n) + 1n;
            this.sframeOutboundCounters.set(ctrKey, ctr);

            const kid = composeMlsKid(leaf, epoch);
            const rfcHdr = encodeRfc9605Header(kid, ctr);
            const iv = computeRfc9605Nonce(salt, ctr);

            const unencryptedHdr = raw.subarray(0, hdrLen);
            const aad = concatBytes(unencryptedHdr, rfcHdr);
            const ct = new Uint8Array(
              await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) },
                key,
                bs(raw.subarray(hdrLen)),
              ),
            );
            const out = new Uint8Array(hdrLen + rfcHdr.byteLength + ct.byteLength);
            out.set(unencryptedHdr, 0);
            out.set(rfcHdr, hdrLen);
            out.set(ct, hdrLen + rfcHdr.byteLength);
            frame.data = out.buffer;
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
    const encReceiver = receiver as unknown as {
      createEncodedStreams?: () => EncodedStreamsPair;
    };
    if (typeof encReceiver.createEncodedStreams !== 'function') return;

    try {
      const streams = encReceiver.createEncodedStreams();
      session.sframeReceiverTransforms.add(receiver);
      const isVideo = mediaKind === 'video';

      const transform = new TransformStream<EncodedFrameLike, EncodedFrameLike>({
        transform: async (frame, controller) => {
          try {
            if (!frame.data || frame.data.byteLength === 0) {
              return;
            }
            if (session.remoteSframeKnown && !session.remoteSframeTransformSupported && !this.requireSframeE2ee) {
              session.sframeTransformActive = false;
              controller.enqueue(frame);
              return;
            }

            const raw = new Uint8Array(frame.data);
            const hdrLen = isVideo ? computeVideoUnencryptedHeaderLength(raw, frame.type === 'key') : 0;
            if (raw.byteLength < hdrLen + 2 + 16) {
              return; // Fail closed: drop unencrypted/truncated frame
            }

            const unencryptedHdr = raw.subarray(0, hdrLen);
            const sframePayload = raw.subarray(hdrLen);
            const { kid, ctr, headerLen } = decodeRfc9605Header(sframePayload);
            const rfcHdr = sframePayload.subarray(0, headerLen);
            const ct = sframePayload.subarray(headerLen);
            if (ct.byteLength < 16) {
              return; // Fail closed: missing AES-GCM authentication tag
            }

            const { senderLeaf, epochLow8 } = decomposeMlsKid(kid);
            const aad = concatBytes(unencryptedHdr, rfcHdr);
            const curEpoch = this.client.getEpoch(session.groupId);
            this.noteSframeGroupEpoch(session.groupId, curEpoch);

            let decrypted: ArrayBuffer | null = null;
            for (const candidateEpoch of [curEpoch, curEpoch - 1, curEpoch - 2]) {
              if (candidateEpoch < 0) continue;
              if ((candidateEpoch & 0xff) !== epochLow8) continue;
              if (this.isSframeEpochEvicted(session.groupId, candidateEpoch)) continue;
              const winKey = `${session.groupId}:${candidateEpoch}:${senderLeaf}`;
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
              return; // Fail closed: drop unauthenticated or replayed frame
            }

            const pt = new Uint8Array(decrypted);
            const out = new Uint8Array(hdrLen + pt.byteLength);
            out.set(unencryptedHdr, 0);
            out.set(pt, hdrLen);
            frame.data = out.buffer;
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

  private tuneOutboundWireSdp(rawSdp: string): string {
    const hasScreen = this.localStreams.has('screen');
    const maxScreenKbps = Math.round(
      (this.videoQuality.screenMaxBitrateBps ?? DEFAULT_SCREEN_MAX_BITRATE_BPS) / 1000,
    );
    const camMaxKbps = Math.round(
      (this.videoQuality.cameraMaxBitrateBps ?? DEFAULT_CAMERA_MAX_BITRATE_BPS) / 1000,
    );
    const startKbps = Math.round(
      Math.max(camMaxKbps, hasScreen ? Math.min(18_000, Math.max(6000, Math.round(maxScreenKbps * 0.45))) : 2500),
    );
    const minKbps = hasScreen ? 2500 : undefined;
    const maxKbps = hasScreen ? Math.max(maxScreenKbps, camMaxKbps) : undefined;
    const targetOpusBps = hasScreen ? Math.max(this.opusBitrateBps, OPUS_HD_BITRATE_BPS) : this.opusBitrateBps;
    return mungeVideoStartBitrateSdp(mungeOpusSdp(rawSdp, targetOpusBps), startKbps, minKbps, maxKbps);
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

  private async setRemoteDescriptionTuned(session: PeerSession, desc: RTCSessionDescriptionInit): Promise<void> {
    const tuned: RTCSessionDescriptionInit = desc.sdp
      ? { type: desc.type, sdp: mungeOpusSdp(desc.sdp, this.opusBitrateBps) }
      : desc;
    try {
      await session.pc.setRemoteDescription(tuned);
    } catch {
      await session.pc.setRemoteDescription(desc);
    }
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
            await session.pc.setLocalDescription({ type: 'rollback' });
          }
        } catch {
          /* ignore if engine closed */
        }
        if (!session.disposed) {
          session.pendingNegotiation = true;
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
    for (const [kind, entry] of session.localSenders.entries()) {
      if (kind !== 'camera' && kind !== 'screen') continue;
      for (const s of entry.senders) {
        if (s.track && s.track.kind === 'video' && s.track.readyState === 'live') {
          senderTrackLive = true;
          if (s.track.enabled !== false) {
            senderTrackEnabled = true;
          }
        }
      }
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
        session.zeroFrameWatchdogTriggered = true;
        session.forcedVideoCodec = 'video/vp8';
        this.clearZeroFrameWatchdog(session);
        this.reapplySessionVideoCodecPreferences(session);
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
          codecs.set(id, normalizeCodecShortName(st.mimeType));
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
            if (typeof st.qualityLimitationReason === 'string' && st.qualityLimitationReason !== 'none') {
              qualityLimitationReason = st.qualityLimitationReason;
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
        if (mediaKind === 'audio') audioCodec = codecs.get(codecId)!;
        else if (mediaKind === 'video' && videoCodec === 'unknown') videoCodec = codecs.get(codecId)!;
      });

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
    if (scoped.length > 0) {
      return scoped.every((p) => WebRtcPeerMesh.channelOpenForKind(p, channel));
    }
    if (this.knownPeerNonces.size === 0) return false;
    for (const nonce of this.knownPeerNonces) {
      const p = this.peers.get(nonce);
      if (!p || p.disposed || !WebRtcPeerMesh.channelOpenForKind(p, channel)) {
        return false;
      }
    }
    return true;
  }

  onRelayConnected(groupId: string): void {
    const socialOrBase = this.client.status?.socialBaseUrl ?? this.client.status?.baseUrl;
    if (socialOrBase) {
      this.setRelayBaseUrl(socialOrBase);
    }
    if (groupId) this.signalGroupId = groupId;
    if (!this.supported || !this.client.isLive(this.signalGroupId)) return;
    void this.refreshIceServers();
    void this.sendSignal(this.signalGroupId, this.buildAnnouncePayload());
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
        this.disposeSession(existing);
        this.peers.delete(msg.fromNonce);
      }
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
        if (session.makingOffer) {
          // Ensure our local changes get renegotiated cleanly right after answering the remote offer
          session.pendingNegotiation = true;
        }
        if (session.pc.signalingState === 'have-local-offer') {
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
            sdp: this.tuneOutboundWireSdp(rawLocalAnswerSdp),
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
    if (this.sframeTransformCapable) {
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
        /* fallback to standard RTCConfiguration */
      }
    }
    return {
      pc: new RTCPeerConnection(baseCfg),
      encodedStreamsConfigured: false,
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
      existing.groupId = groupId;
      existing.seenGroups.add(groupId);
      existing.seenWorkspaces.add(wsId);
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
        sframeTransformActive: false,
        sframeReplayWindows: new Map(),
        remoteMediaCleanup: [],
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
        zeroFrameWatchdogTriggered: false,
        zeroFrameWatchdogTimer: null,
        zeroFrameWatchdogInFlight: false,
        prevWatchdogSample: null,
        watchdogStrikes: { tx: 0, rx: 0 },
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
          this.startZeroFrameWatchdog(session);
          this.retuneSenders(session);
          void this.sendTrackMeta(session);
          const hasUntagged = [...session.remoteStreams.keys()].some(
            (sid) => !session.authoritativeRemoteStreams.has(sid),
          );
          if (hasUntagged) {
            void this.sendTrackMetaRequest(session);
          }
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
          this.disposeSession(session);
          this.peers.delete(remoteNonce);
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
      }
      await this.setLocalDescriptionTuned(session, offer);
      if (session.disposed || myGen !== session.offerGeneration) {
        return;
      }
      if ((session.pc.signalingState as RTCSignalingState) === 'have-local-offer') {
        this.armHaveLocalOfferWatchdog(session, myGen);
      }
      this.retuneSenders(session);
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
          sdp: this.tuneOutboundWireSdp(rawLocalOfferSdp),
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
          ...this.roomScopeSignalFields(),
          ts: Date.now(),
        });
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
