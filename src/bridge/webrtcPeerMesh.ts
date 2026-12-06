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
   ========================================================================== */

import { KEYSTROKE_DATACHANNEL_INIT, type WebRtcMeshStats } from '../types/nt98';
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
  | 'peer-bye';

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
  ts: number;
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
}

export interface WebRtcPeerMeshOptions {
  iceServers?: ReadonlyArray<{ urls: string | string[] }>;
  signalGroupId?: string;
  onStatsChange?: (stats: WebRtcMeshStats) => void;
}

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
        await session.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        session.remoteDescSet = true;
        await this.flushPendingCandidates(session);

        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        if (session.pc.localDescription?.sdp) {
          await this.sendSignal(groupId, {
            v: 1,
            type: 'sdp-answer',
            fromNonce: this.client.nonce,
            fromHandle: this.client.handle,
            fromWireLeaf: this.client.wireLeaf,
            toNonce: msg.fromNonce,
            sdp: session.pc.localDescription.sdp,
            ts: Date.now(),
          });
        }
        return;
      }

      if (msg.type === 'sdp-answer' && typeof msg.sdp === 'string') {
        if (session.pc.signalingState !== 'have-local-offer') return;
        await session.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        session.remoteDescSet = true;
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
    return session;
  }

  private async initiateOffer(session: PeerSession): Promise<void> {
    session.makingOffer = true;
    try {
      if (!session.ksChannel) {
        const ksDc = session.pc.createDataChannel(WEBRTC_KS_CHANNEL_LABEL, {
          ordered: KEYSTROKE_DATACHANNEL_INIT.ordered,
          maxRetransmits: KEYSTROKE_DATACHANNEL_INIT.maxRetransmits,
        });
        this.bindDataChannel(session, ksDc);
      }
      if (!session.swarmChannel) {
        const swDc = session.pc.createDataChannel(WEBRTC_SWARM_CHANNEL_LABEL, {
          ordered: true,
        });
        this.bindDataChannel(session, swDc);
      }

      const offer = await session.pc.createOffer();
      if (session.pc.signalingState !== 'stable') return;
      await session.pc.setLocalDescription(offer);
      if (session.pc.localDescription?.sdp) {
        await this.sendSignal(session.groupId, {
          v: 1,
          type: 'sdp-offer',
          fromNonce: this.client.nonce,
          fromHandle: this.client.handle,
          fromWireLeaf: this.client.wireLeaf,
          toNonce: session.remoteNonce,
          sdp: session.pc.localDescription.sdp,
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
