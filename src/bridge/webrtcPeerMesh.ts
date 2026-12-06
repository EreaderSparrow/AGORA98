/* ==========================================================================
   NT98 — Cross-Internet Encrypted WebRTC P2P Mesh Over Blind Relay
   --------------------------------------------------------------------------
   - Uses RTCPeerConnection with public zero-auth STUN servers:
       stun:stun.cloudflare.com:3478
       stun:stun.l.google.com:19302
   - Encrypts ALL SDP offers/answers & trickle ICE candidates inside
     `EpochKeys.appKey` (AES-256-GCM, AAD `nt98-webrtc_signal-v1 || be64(epoch)`)
     published via `kind: 'webrtc_signal'` over `LiveRelayClient` so the public
     Blind Relay NEVER sees SDP descriptions, candidate IPs, or handles!
   - Establishes two DataChannels per peer:
       1. "nt98-ks-unreliable" ({ ordered: false, maxRetransmits: 0 })
          -> Sub-ms direct P2P `KeystrokeDatagramV1` streaming
       2. "nt98-p2p-swarm" ({ ordered: true })
          -> Direct P2P encrypted file chunks (`nt98-p2p-swarm-v1`) & SFrame media
   - Automatic zero-drop fallback to Blind Relay SSE whenever WebRTC is
     unavailable, connecting, or blocked by symmetric corporate NAT.
   - Phase 9: real MediaStreamTracks (voice / camera / screen) on every peer
     connection via `setLocalMediaStream(kind, stream)`, glare-free Perfect
     Negotiation renegotiation (`onnegotiationneeded`), HD Opus SDP tuning
     (`mungeOpusSdp`: stereo, 256 kbps, in-band FEC, 10 ms minptime) and
     ENCRYPTED track-role metadata (`track_meta`, carried inside the same
     AES-256-GCM `webrtc_signal` envelopes and piggy-backed on every offer /
     answer) so remote `ontrack` knows instantly which tile a stream feeds.
   ========================================================================== */

import { KEYSTROKE_DATACHANNEL_INIT, type RemoteMediaTrackEntry, type WebRtcMeshStats } from '../types/nt98';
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

export const DEFAULT_WEBRTC_STUN_SERVERS: ReadonlyArray<{ urls: string }> = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
] as const;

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
  | 'track-meta';

export type MediaTrackKind = 'voice' | 'camera' | 'screen';
export const MEDIA_TRACK_KINDS: ReadonlyArray<MediaTrackKind> = ['voice', 'camera', 'screen'] as const;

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
  fromNonce: string;
  fromHandle: string;
  fromWireLeaf: number;
  toNonce?: string;
  sdp?: string;
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  /** Full current track-role map of the sender (on offers/answers/track-meta). */
  tracks?: TrackMetaEntry[];
  ts: number;
}

export function isMediaTrackKind(k: unknown): k is MediaTrackKind {
  return k === 'voice' || k === 'camera' || k === 'screen';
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
  // Opus payload types that had no fmtp line: insert one right after their rtpmap.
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
  const parsed = JSON.parse(fromUtf8(plain)) as WebRtcSignalPayload;
  if (!parsed || parsed.v !== 1 || typeof parsed.type !== 'string' || typeof parsed.fromNonce !== 'string') {
    throw new Error('Malformed WebRTC signal payload');
  }
  return parsed;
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
  makingOffer: boolean;
  ignoreOffer: boolean;
  remoteDescSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  repliedAnnounce: boolean;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  /** Local senders per media role; `streamId` is the msid advertised to this peer. */
  localSenders: Map<MediaTrackKind, { streamId: string; senders: RTCRtpSender[] }>;
  /** Remote streamId -> role, learned from encrypted track_meta. */
  remoteKinds: Map<string, MediaTrackKind>;
  /** Remote streams seen via ontrack (streamId -> stream). */
  remoteStreams: Map<string, MediaStream>;
  /** Role -> remote streamId currently rendered in that tile. */
  remoteTiles: Map<MediaTrackKind, string>;
  /** Streams whose role is not known yet (meta lagging) -> guess timer. */
  pendingRemote: Map<string, ReturnType<typeof setTimeout>>;
}

export interface WebRtcPeerMeshOptions {
  iceServers?: ReadonlyArray<{ urls: string | string[] }>;
  signalGroupId?: string;
  onStatsChange?: (stats: WebRtcMeshStats) => void;
  /** Phase 9: remote voice/camera/screen stream (re)bound to tile `${peerHandle}:${kind}`. */
  onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  /** Phase 9: remote tile's media ended (track removed, peer left or connection closed). */
  onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  /** Opus target for outbound voice (default 256 kbps HD stereo). */
  opusBitrateBps?: number;
}

/** Wait this long for encrypted track_meta before guessing a remote stream's role. */
const TRACK_META_GRACE_MS = 1500;

const MAX_SWARM_BUFFER_BYTES = 2 * 1024 * 1024;

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export class WebRtcPeerMesh implements PeerDirectTransport {
  readonly supported: boolean;

  private readonly client: LiveRelayClient;
  private readonly iceServers: Array<{ urls: string | string[] }>;
  private readonly onStatsChange?: (stats: WebRtcMeshStats) => void;
  private readonly onRemoteTrack?: (entry: RemoteMediaTrackEntry) => void;
  private readonly onRemoteTrackEnded?: (tileId: string, peerHandle: string, kind: MediaTrackKind) => void;
  private readonly opusBitrateBps: number;
  private localStreams = new Map<MediaTrackKind, MediaStream>();
  private signalGroupId: string;
  private peers = new Map<string, PeerSession>();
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
    this.iceServers = (opts.iceServers ?? DEFAULT_WEBRTC_STUN_SERVERS).map((s) => ({
      urls: Array.isArray(s.urls) ? [...s.urls] : s.urls,
    }));
    this.signalGroupId = opts.signalGroupId ?? 'general-console';
    this.onStatsChange = opts.onStatsChange;
    this.onRemoteTrack = opts.onRemoteTrack;
    this.onRemoteTrackEnded = opts.onRemoteTrackEnded;
    this.opusBitrateBps = opts.opusBitrateBps ?? OPUS_HD_BITRATE_BPS;
    this.client.attachDirectTransport(this);
    this.emitStats();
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
      if (ksReady || swReady) {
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
      if (p.ksChannel?.readyState === 'open' || p.swarmChannel?.readyState === 'open') {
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

  /* ----- Phase 9: real MediaStreamTrack attachment + renegotiation ----- */

  /**
   * Attach / replace / remove the local `kind` stream on EVERY peer connection.
   * Same track layout => `replaceTrack` (no renegotiation); otherwise add/remove senders,
   * which fires `negotiationneeded` -> glare-free Perfect Negotiation offer. Track-role
   * metadata is always re-sent encrypted so peers bind the stream to the right tile.
   */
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
    if (pc.signalingState === 'closed') return;
    const entry = session.localSenders.get(kind);
    const tracks = stream ? stream.getTracks().filter((t) => t.readyState !== 'ended') : [];

    if (entry && tracks.length > 0) {
      const curKinds = entry.senders.map((s) => s.track?.kind ?? '').sort().join(',');
      const nextKinds = tracks.map((t) => t.kind).sort().join(',');
      if (curKinds === nextKinds && entry.senders.every((s) => s.track)) {
        // Same layout: hot-swap tracks with zero renegotiation (msid/streamId unchanged).
        const pool = [...entry.senders];
        for (const t of tracks) {
          const i = pool.findIndex((s) => s.track?.kind === t.kind);
          if (i < 0) continue;
          const sender = pool.splice(i, 1)[0];
          if (sender.track !== t) void sender.replaceTrack(t).catch(() => undefined);
        }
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
        if (kind === 'screen' && t.kind === 'video' && 'contentHint' in t) {
          (t as MediaStreamTrack & { contentHint: string }).contentHint = 'detail';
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
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) return; // not negotiated yet
      const enc = params.encodings[0] as RTCRtpEncodingParameters & {
        networkPriority?: RTCPriorityType;
        priority?: RTCPriorityType;
      };
      if (mediaKind === 'audio') {
        enc.maxBitrate = this.opusBitrateBps;
        enc.networkPriority = 'high';
        enc.priority = 'high';
      } else if (kind === 'screen') {
        enc.maxBitrate = 8_000_000;
        enc.networkPriority = 'medium';
      } else {
        enc.maxBitrate = 2_500_000;
        enc.networkPriority = 'low';
      }
      await sender.setParameters(params);
    } catch {
      /* parameters not settable on this engine / state */
    }
  }

  /** Encodings only exist after negotiation: re-apply bitrate/priority once SDP settles. */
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
        out.push({
          type: 'track_meta',
          streamId: entry.streamId,
          trackId: sender.track?.id ?? '',
          kind,
          handle: this.client.handle,
        });
      }
    }
    return out;
  }

  private async sendTrackMeta(session: PeerSession, endedKind?: MediaTrackKind): Promise<void> {
    const tracks = this.trackMetaFor(session);
    if (endedKind) {
      tracks.push({ type: 'track_meta', streamId: '', trackId: '', kind: endedKind, handle: this.client.handle, ended: true });
    }
    await this.sendSignal(session.groupId, {
      v: 1,
      type: 'track-meta',
      fromNonce: this.client.nonce,
      fromHandle: this.client.handle,
      fromWireLeaf: this.client.wireLeaf,
      toNonce: session.remoteNonce,
      tracks,
      ts: Date.now(),
    });
  }

  /** Apply a peer's (full, authoritative) encrypted track-role map. */
  private applyRemoteTrackMeta(session: PeerSession, tracks: unknown): void {
    if (!Array.isArray(tracks)) return;
    const activeKinds = new Set<MediaTrackKind>();
    for (const raw of tracks.slice(0, 16)) {
      const t = raw as Partial<TrackMetaEntry> | null;
      if (!t || t.type !== 'track_meta' || !isMediaTrackKind(t.kind)) continue;
      if (t.ended) continue;
      if (typeof t.streamId !== 'string' || !t.streamId) continue;
      activeKinds.add(t.kind);
      const prevKind = session.remoteKinds.get(t.streamId);
      session.remoteKinds.set(t.streamId, t.kind);
      const pending = session.pendingRemote.get(t.streamId);
      if (pending !== undefined) {
        globalThis.clearTimeout(pending);
        session.pendingRemote.delete(t.streamId);
      }
      const stream = session.remoteStreams.get(t.streamId);
      if (stream && (prevKind !== t.kind || session.remoteTiles.get(t.kind) !== t.streamId)) {
        if (prevKind && prevKind !== t.kind && session.remoteTiles.get(prevKind) === t.streamId) {
          this.endRemoteTile(session, prevKind);
        }
        this.bindRemoteTile(session, t.kind, stream);
      }
    }
    // Any tile whose role is no longer advertised (or explicitly `ended`) has ended.
    for (const kind of [...session.remoteTiles.keys()]) {
      if (!activeKinds.has(kind)) this.endRemoteTile(session, kind);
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

  private guessRemoteKind(session: PeerSession, stream: MediaStream): MediaTrackKind {
    if (stream.getVideoTracks().length === 0) return 'voice';
    const camTaken = session.remoteTiles.has('camera') && session.remoteTiles.get('camera') !== stream.id;
    return camTaken ? 'screen' : 'camera';
  }

  private dropRemoteStream(session: PeerSession, stream: MediaStream): void {
    const kind = session.remoteKinds.get(stream.id);
    if (kind && session.remoteTiles.get(kind) === stream.id) this.endRemoteTile(session, kind);
    session.remoteStreams.delete(stream.id);
  }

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

    const known = session.remoteKinds.get(s.id);
    if (known) {
      this.bindRemoteTile(session, known, s);
      return;
    }
    if (session.pendingRemote.has(s.id)) return;
    session.pendingRemote.set(
      s.id,
      globalThis.setTimeout(() => {
        session.pendingRemote.delete(s.id);
        if (session.remoteKinds.has(s.id) || !session.remoteStreams.has(s.id)) return;
        const guess = this.guessRemoteKind(session, s);
        session.remoteKinds.set(s.id, guess);
        this.bindRemoteTile(session, guess, s);
      }, TRACK_META_GRACE_MS),
    );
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
    if (!this.supported || !this.client.isLive()) return;
    if (session.makingOffer || session.pc.signalingState !== 'stable') return; // re-fires when stable
    const isInitiator = this.client.nonce < session.remoteNonce;
    // The polite peer waits for the initiator's first offer (negotiationneeded re-fires after it).
    if (!isInitiator && !session.remoteDescSet) return;
    try {
      await this.initiateOffer(session, isInitiator);
    } catch {
      /* relay fallback stays active */
    } finally {
      this.emitStats();
    }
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
    if (!this.supported || !this.client.isLive()) return;
    if (groupId) this.signalGroupId = groupId;
    void this.sendSignal(this.signalGroupId, {
      v: 1,
      type: 'peer-announce',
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
    this.knownPeerNonces.clear();
    this.emitStats();
  }

  dispose(): void {
    if (this.supported && this.client.isLive() && this.peers.size > 0) {
      void this.sendSignal(this.signalGroupId, {
        v: 1,
        type: 'peer-bye',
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
      if (dc.bufferedAmount > 65_536) continue; // Unreliable datagram: never build HOL queue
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
    void this.handleEncryptedSignal(groupId, epoch, senderNonce, sealedPayload);
  }

  private async sendSignal(groupId: string, payload: WebRtcSignalPayload): Promise<boolean> {
    if (!this.client.isLive()) return false;
    try {
      const epoch = this.client.getEpoch(groupId);
      const keys = await this.client.keysFor(groupId, epoch);
      const sealed = await sealWebRtcSignal(keys.appKey, epoch, payload);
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

    this.counters.signalsReceived++;
    const cleanHandle = sanitizeHandle(msg.fromHandle) || `peer-${msg.fromNonce.slice(0, 6)}`;
    this.client.notePeerHandle(msg.fromWireLeaf, cleanHandle);

    if (msg.type === 'peer-bye') {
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
    const session = this.ensurePeerSession(msg.fromNonce, cleanHandle, msg.fromWireLeaf, groupId);
    const isInitiator = this.client.nonce < msg.fromNonce;
    const isPolite = !isInitiator;

    try {
      if (msg.type === 'track-meta') {
        this.applyRemoteTrackMeta(session, msg.tracks);
        return;
      }

      if (msg.type === 'peer-announce') {
        if (!session.repliedAnnounce && !msg.toNonce) {
          session.repliedAnnounce = true;
          await this.sendSignal(groupId, {
            v: 1,
            type: 'peer-announce',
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

      if (msg.type === 'sdp-offer' && typeof msg.sdp === 'string') {
        const offerCollision = session.makingOffer || session.pc.signalingState !== 'stable';
        session.ignoreOffer = !isPolite && offerCollision;
        if (session.ignoreOffer) return;

        if (offerCollision) {
          await session.pc.setLocalDescription({ type: 'rollback' });
        }
        // Role map BEFORE setRemoteDescription so `ontrack` binds the right tile instantly.
        if (msg.tracks) this.applyRemoteTrackMeta(session, msg.tracks);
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
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: msg.fromNonce,
            sdp: session.pc.localDescription.sdp,
            tracks: this.trackMetaFor(session),
            ts: Date.now(),
          });
        }
        return;
      }

      if (msg.type === 'sdp-answer' && typeof msg.sdp === 'string') {
        if (session.pc.signalingState !== 'have-local-offer') return;
        if (msg.tracks) this.applyRemoteTrackMeta(session, msg.tracks);
        await session.pc.setRemoteDescription({ type: 'answer', sdp: mungeOpusSdp(msg.sdp, this.opusBitrateBps) });
        session.remoteDescSet = true;
        this.retuneSenders(session);
        await this.flushPendingCandidates(session);
        return;
      }

      if (msg.type === 'ice-candidate' && typeof msg.candidate === 'string') {
        const candInit: RTCIceCandidateInit = {
          candidate: msg.candidate,
          sdpMid: msg.sdpMid ?? null,
          sdpMLineIndex: msg.sdpMLineIndex ?? null,
        };
        if (!session.remoteDescSet) {
          if (session.pendingIce.length < 64) session.pendingIce.push(candInit);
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

  private ensurePeerSession(
    remoteNonce: string,
    remoteHandle: string,
    remoteWireLeaf: number,
    groupId: string,
  ): PeerSession {
    const existing = this.peers.get(remoteNonce);
    if (
      existing &&
      existing.pc.connectionState !== 'closed' &&
      existing.pc.connectionState !== 'failed'
    ) {
      existing.remoteHandle = remoteHandle;
      existing.remoteWireLeaf = remoteWireLeaf;
      existing.groupId = groupId;
      return existing;
    }
    if (existing) {
      this.disposeSession(existing);
      this.peers.delete(remoteNonce);
    }

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const session: PeerSession = {
      remoteNonce,
      remoteHandle,
      remoteWireLeaf,
      groupId,
      pc,
      ksChannel: null,
      swarmChannel: null,
      makingOffer: false,
      ignoreOffer: false,
      remoteDescSet: false,
      pendingIce: [],
      repliedAnnounce: false,
      disconnectTimer: null,
      localSenders: new Map(),
      remoteKinds: new Map(),
      remoteStreams: new Map(),
      remoteTiles: new Map(),
      pendingRemote: new Map(),
    };

    pc.ontrack = (ev) => {
      this.handleRemoteTrack(session, ev);
    };

    pc.onnegotiationneeded = () => {
      void this.negotiate(session);
    };

    pc.onicecandidate = (ev) => {
      if (!ev.candidate || !ev.candidate.candidate) return;
      void this.sendSignal(session.groupId, {
        v: 1,
        type: 'ice-candidate',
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

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected') {
        if (session.disconnectTimer !== null) {
          globalThis.clearTimeout(session.disconnectTimer);
          session.disconnectTimer = null;
        }
        this.emitStats();
      } else if (st === 'disconnected') {
        if (session.disconnectTimer === null) {
          session.disconnectTimer = globalThis.setTimeout(() => {
            if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
              this.disposeSession(session);
              this.peers.delete(remoteNonce);
              this.emitStats();
            }
          }, 5000);
        }
      } else if (st === 'failed' || st === 'closed') {
        this.disposeSession(session);
        this.peers.delete(remoteNonce);
        this.emitStats();
      }
    };

    this.peers.set(remoteNonce, session);
    // Attach any already-live local media (late joiner / reconnect).
    for (const [kind, stream] of this.localStreams) this.applyLocalStream(session, kind, stream);
    return session;
  }

  private async initiateOffer(session: PeerSession, createDataChannels = true): Promise<void> {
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

      const offer = await session.pc.createOffer();
      if (session.pc.signalingState !== 'stable') return;
      await this.setLocalDescriptionTuned(session, offer);
      if (session.pc.localDescription?.sdp) {
        await this.sendSignal(session.groupId, {
          v: 1,
          type: 'sdp-offer',
          fromNonce: this.client.nonce,
          fromHandle: this.client.handle,
          fromWireLeaf: this.client.wireLeaf,
          toNonce: session.remoteNonce,
          sdp: session.pc.localDescription.sdp,
          tracks: this.trackMetaFor(session),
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
    }

    dc.onopen = () => this.emitStats();
    dc.onclose = () => this.emitStats();
    dc.onerror = () => this.emitStats();
  }

  private disposeSession(session: PeerSession): void {
    if (session.disconnectTimer !== null) {
      globalThis.clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    for (const t of session.pendingRemote.values()) globalThis.clearTimeout(t);
    session.pendingRemote.clear();
    for (const kind of [...session.remoteTiles.keys()]) this.endRemoteTile(session, kind);
    session.remoteStreams.clear();
    session.remoteKinds.clear();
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
      session.pc.onicecandidate = null;
      session.pc.ondatachannel = null;
      session.pc.onconnectionstatechange = null;
      session.pc.ontrack = null;
      session.pc.onnegotiationneeded = null;
      session.pc.close();
    } catch {
      /* ignore */
    }
    session.ksChannel = null;
    session.swarmChannel = null;
  }

  private emitStats(): void {
    const st = this.getStats();
    this.client.updateWebRtcPeerCount(st.connectedPeers);
    this.onStatsChange?.(st);
  }
}
