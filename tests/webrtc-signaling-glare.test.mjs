import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

Object.defineProperty(globalThis, 'localStorage', {
  value: createMemoryStorage(),
  configurable: true,
  writable: true,
});

// Resolve extensionless TypeScript imports inside src/ and map SolidJS to its client runtime bundle.
const SOLID_SPEC = ['solid', 'js'].join('-');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === SOLID_SPEC) {
      const solidClient = path.join(ROOT, 'node_modules', SOLID_SPEC, 'dist', 'solid.js');
      if (existsSync(solidClient)) {
        return { url: pathToFileURL(solidClient).href, shortCircuit: true };
      }
    }
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000, label = 'condition') => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) {
      throw new Error(`until(${label}) timed out after ${ms}ms`);
    }
    await sleep(10);
  }
};

/**
 * Standards-compatible EventSource shim over node:http / node:https for Node 25.
 */
class NodeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this._listeners = new Map();
    this.onerror = null;
    this._closed = false;
    const transport = url.startsWith('https:') ? https : http;
    this._req = transport.get(url, { headers: { accept: 'text/event-stream' } }, (res) => {
      this._res = res;
      if (res.statusCode !== 200) {
        this.readyState = 2;
        if (typeof this.onerror === 'function') this.onerror(new Error(`SSE ${res.statusCode}`));
        return;
      }
      this.readyState = 1;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        if (this._closed) return;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const data = dataLines.join('\n');
          const handlers = this._listeners.get(ev);
          if (handlers) {
            for (const fn of [...handlers]) fn({ type: ev, data });
          }
        }
      });
      res.on('error', () => {});
    });
    this._req.on('error', (err) => {
      if (!this._closed && typeof this.onerror === 'function') this.onerror(err);
    });
  }

  addEventListener(type, fn) {
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  close() {
    this._closed = true;
    this.readyState = 2;
    try {
      this._res?.destroy();
    } catch {}
    try {
      this._req?.destroy();
    } catch {}
  }
}

/* ==========================================================================
   W3C JSEP-Faithful Fake WebRTC Stack (RTCPeerConnection, MediaStream,
   MediaStreamTrack, RTCRtpSender, RTCRtpTransceiver, RTCDataChannel, Stats)
   ========================================================================== */

function invalidStateError(msg) {
  const err = new Error(msg);
  err.name = 'InvalidStateError';
  return err;
}

let nextFakeId = 1;

class FakeMediaStreamTrack {
  constructor(kind, opts = {}) {
    this.id = opts.id ?? `trk-${kind}-${nextFakeId++}`;
    this.kind = kind; // 'audio' | 'video'
    this.label = opts.label ?? (kind === 'audio' ? 'NT98 Studio Mic 48kHz' : 'NT98 HD Camera');
    this.enabled = true;
    this.muted = false;
    this.readyState = 'live';
    this.contentHint = opts.contentHint ?? '';
    this._settings = {
      width: opts.width ?? (kind === 'video' ? 1920 : undefined),
      height: opts.height ?? (kind === 'video' ? 1080 : undefined),
      frameRate: opts.frameRate ?? (kind === 'video' ? 60 : undefined),
      sampleRate: kind === 'audio' ? 48000 : undefined,
      channelCount: kind === 'audio' ? 2 : undefined,
      facingMode: opts.facingMode,
    };
    this._listeners = new Map();
  }

  getSettings() {
    return { ...this._settings };
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  _emit(type, ev = {}) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(ev);
      } catch {}
    }
  }

  stop() {
    if (this.readyState === 'ended') return;
    this.readyState = 'ended';
    this._emit('ended', { target: this });
  }

  clone() {
    return new FakeMediaStreamTrack(this.kind, {
      label: this.label,
      contentHint: this.contentHint,
      ...this._settings,
    });
  }
}

class FakeMediaStream {
  constructor(tracks = [], id) {
    this.id = id ?? `stream-${nextFakeId++}`;
    this._tracks = [...tracks];
    this._listeners = new Map();
  }

  getTracks() {
    return [...this._tracks];
  }

  getAudioTracks() {
    return this._tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks() {
    return this._tracks.filter((t) => t.kind === 'video');
  }

  addTrack(track) {
    if (!this._tracks.includes(track)) {
      this._tracks.push(track);
    }
  }

  removeTrack(track) {
    const idx = this._tracks.indexOf(track);
    if (idx >= 0) {
      this._tracks.splice(idx, 1);
      this._emit('removetrack', { track });
    }
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  _emit(type, ev = {}) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(ev);
      } catch {}
    }
  }
}

class FakeRTCDataChannel {
  constructor(label, opts = {}) {
    this.label = label;
    this.ordered = opts.ordered ?? true;
    this.maxRetransmits = opts.maxRetransmits ?? null;
    this.binaryType = 'arraybuffer';
    this.readyState = 'connecting';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    this._peer = null;
  }

  send(data) {
    if (this.readyState !== 'open') {
      throw invalidStateError(`DataChannel ${this.label} is not open`);
    }
    const peer = this._peer;
    if (!peer || peer.readyState !== 'open') return;
    let payload = data;
    if (ArrayBuffer.isView(data)) {
      payload = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    } else if (data instanceof ArrayBuffer) {
      payload = data.slice(0);
    }
    queueMicrotask(() => {
      if (peer.readyState === 'open' && typeof peer.onmessage === 'function') {
        peer.onmessage({ data: payload });
      }
    });
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    const peer = this._peer;
    this._peer = null;
    try {
      this.onclose?.({});
    } catch {}
    if (peer && peer.readyState !== 'closed') {
      peer.readyState = 'closed';
      peer._peer = null;
      queueMicrotask(() => {
        try {
          peer.onclose?.({});
        } catch {}
      });
    }
  }
}

class FakeRTCRtpSender {
  static getCapabilities(kind) {
    if (kind === 'audio') {
      return {
        codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, sdpFmtpLine: 'minptime=10;useinbandfec=1' }],
      };
    }
    if (kind === 'video') {
      return {
        codecs: [
          { mimeType: 'video/VP8', clockRate: 90000 },
          { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' },
          { mimeType: 'video/VP9', clockRate: 90000 },
          { mimeType: 'video/AV1', clockRate: 90000 },
        ],
      };
    }
    return { codecs: [] };
  }

  constructor(pc, mediaKind, track = null, stream = null) {
    this._pc = pc;
    this._mediaKind = mediaKind;
    this.track = track;
    this._stream = stream;
    this._params = { encodings: [{}] };
    this.transform = null;
    this.replaceTrackCalls = 0;
  }

  getParameters() {
    return JSON.parse(JSON.stringify(this._params));
  }

  async setParameters(params) {
    this._params = JSON.parse(JSON.stringify(params ?? { encodings: [{}] }));
  }

  async replaceTrack(newTrack) {
    if (newTrack && newTrack.kind !== this._mediaKind) {
      throw new TypeError(`Cannot replace ${this._mediaKind} sender track with ${newTrack.kind}`);
    }
    this.replaceTrackCalls += 1;
    this.track = newTrack ?? null;
    // Update the remote peer receiver track settings in-place on the same mid without renegotiating!
    const transceiver = this._pc._transceivers.find((tr) => tr.sender === this);
    const remotePc = this._pc._linkedRemotePc();
    if (transceiver && remotePc && transceiver.mid) {
      const rxEntry = remotePc._inboundByMid.get(transceiver.mid);
      if (rxEntry && newTrack) {
        rxEntry.track._settings = { ...newTrack._settings };
        rxEntry.track.label = newTrack.label;
      }
    }
  }
}

class FakeRTCRtpTransceiver {
  constructor(pc, mediaKind, mid, sender) {
    this.mid = mid;
    this._mediaKind = mediaKind;
    this.direction = 'sendrecv';
    this.currentDirection = null;
    this.sender = sender;
    this.receiver = {
      track: new FakeMediaStreamTrack(mediaKind, { id: `rx-${mediaKind}-${mid}-${nextFakeId++}` }),
      transform: null,
    };
    this.preferredCodecs = [];
  }

  setCodecPreferences(codecs) {
    this.preferredCodecs = Array.isArray(codecs) ? [...codecs] : [];
  }
}

class FakeRTCPeerConnection {
  static registry = new Map();
  static allInstances = [];
  static globalCreateOfferDelayMs = 0;
  static globalEmitEarlyIceBeforeOfferAck = false;
  static globalCandidateType = 'host'; // 'host' | 'relay'

  static resetEnvironment() {
    FakeRTCPeerConnection.registry.clear();
    FakeRTCPeerConnection.allInstances.length = 0;
    FakeRTCPeerConnection.globalCreateOfferDelayMs = 0;
    FakeRTCPeerConnection.globalEmitEarlyIceBeforeOfferAck = false;
    FakeRTCPeerConnection.globalCandidateType = 'host';
  }

  constructor(config = {}) {
    this.pcId = `pc${nextFakeId++}`;
    this.config = config;
    this.signalingState = 'stable';
    this.iceConnectionState = 'new';
    this.connectionState = 'new';
    this.iceGatheringState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this._stableLocalDesc = null;
    this._stableRemoteDesc = null;
    this._remotePcId = null;

    this._sdpVersion = 1;
    this._nextMid = 0;
    this._transceivers = [];
    this._localDataChannels = [];
    this._pairedChannelLabels = new Set();
    this._inboundByMid = new Map(); // mid -> { stream, track, streamId, trackId }
    this._remoteStreamsById = new Map();
    this._negotiationScheduled = false;

    this.createOfferDelayMs = FakeRTCPeerConnection.globalCreateOfferDelayMs;
    this.rollbackCount = 0;
    this.illegalRollbackAttempts = 0;
    this.illegalOfferInHaveLocalOffer = 0;
    this.illegalIceBeforeRemoteDesc = 0;
    this.acceptedIceCandidates = [];
    this._statsCreatedAtMs = performance.now();
    this._statsPollCount = 0;

    this.onicecandidate = null;
    this.ondatachannel = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
    this.ontrack = null;
    this.onnegotiationneeded = null;

    FakeRTCPeerConnection.registry.set(this.pcId, this);
    FakeRTCPeerConnection.allInstances.push(this);
  }

  _linkedRemotePc() {
    return this._remotePcId ? FakeRTCPeerConnection.registry.get(this._remotePcId) ?? null : null;
  }

  _scheduleNegotiationNeeded() {
    if (this.signalingState === 'closed' || this._negotiationScheduled) return;
    this._negotiationScheduled = true;
    queueMicrotask(() => {
      this._negotiationScheduled = false;
      if (this.signalingState === 'closed') return;
      if (typeof this.onnegotiationneeded === 'function') {
        this.onnegotiationneeded({});
      }
    });
  }

  getSenders() {
    return this._transceivers.map((t) => t.sender);
  }

  getReceivers() {
    return this._transceivers.map((t) => t.receiver);
  }

  getTransceivers() {
    return [...this._transceivers];
  }

  addTrack(track, stream) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    const existingSender = this._transceivers.find((tr) => tr.sender.track === track);
    if (existingSender) throw invalidStateError('Track is already added to this PeerConnection');

    let transceiver = this._transceivers.find(
      (tr) => tr._mediaKind === track.kind && tr.sender.track === null && tr.direction === 'inactive',
    );
    if (transceiver) {
      transceiver.sender.track = track;
      transceiver.sender._stream = stream ?? null;
      transceiver.direction = 'sendrecv';
    } else {
      const mid = String(this._nextMid++);
      const sender = new FakeRTCRtpSender(this, track.kind, track, stream ?? null);
      transceiver = new FakeRTCRtpTransceiver(this, track.kind, mid, sender);
      this._transceivers.push(transceiver);
    }
    this._scheduleNegotiationNeeded();
    return transceiver.sender;
  }

  removeTrack(sender) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    const transceiver = this._transceivers.find((tr) => tr.sender === sender);
    if (!transceiver) return;
    transceiver.sender.track = null;
    transceiver.sender._stream = null;
    transceiver.direction = 'inactive';
    this._scheduleNegotiationNeeded();
  }

  createDataChannel(label, opts = {}) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    const dc = new FakeRTCDataChannel(label, opts);
    this._localDataChannels.push(dc);
    this._scheduleNegotiationNeeded();
    return dc;
  }

  restartIce() {
    if (this.signalingState === 'closed') return;
    this._scheduleNegotiationNeeded();
  }

  _buildSdp(type) {
    const ver = this._sdpVersion++;
    const lines = [
      'v=0',
      `o=- ${this.pcId} ${ver} IN IP4 127.0.0.1`,
      's=-',
      't=0 0',
    ];

    // Always include an Opus audio m-line if no audio transceiver exists so Opus SDP munging is exercised on every call,
    // or encode real transceivers in mid order.
    const hasAudioTransceiver = this._transceivers.some((tr) => tr._mediaKind === 'audio');
    if (!hasAudioTransceiver) {
      lines.push(
        'm=audio 9 UDP/TLS/RTP/SAVPF 111',
        'c=IN IP4 0.0.0.0',
        'a=rtpmap:111 opus/48000/2',
        'a=fmtp:111 minptime=20;useinbandfec=1',
        'a=mid:audio0',
        'a=recvonly',
      );
    }

    for (const tr of this._transceivers) {
      const track = tr.sender.track;
      const stream = tr.sender._stream;
      const active = Boolean(track && track.readyState !== 'ended' && tr.direction !== 'inactive');
      if (tr._mediaKind === 'audio') {
        lines.push(
          'm=audio 9 UDP/TLS/RTP/SAVPF 111',
          'c=IN IP4 0.0.0.0',
          'a=rtpmap:111 opus/48000/2',
          'a=fmtp:111 minptime=20;useinbandfec=1',
          `a=mid:${tr.mid}`,
          active ? 'a=sendrecv' : 'a=inactive',
        );
        if (active && track) {
          lines.push(`a=msid:${stream?.id ?? `stream-${tr.mid}`} ${track.id}`);
        }
      } else {
        const prefMime = tr.preferredCodecs?.[0]?.mimeType ?? 'video/AV1';
        const codecName = String(prefMime).split('/')[1] || 'AV1';
        lines.push(
          'm=video 9 UDP/TLS/RTP/SAVPF 96',
          'c=IN IP4 0.0.0.0',
          `a=rtpmap:96 ${codecName}/90000`,
          `a=mid:${tr.mid}`,
          active ? 'a=sendrecv' : 'a=inactive',
        );
        if (active && track) {
          lines.push(`a=msid:${stream?.id ?? `stream-${tr.mid}`} ${track.id}`);
        }
      }
    }

    lines.push(
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
      'a=mid:dc0',
      'a=sctp-port:5000',
    );
    void type;
    return `${lines.join('\r\n')}\r\n`;
  }

  static _parseSdpSections(sdp) {
    const lines = String(sdp ?? '').split(/\r?\n/);
    let originPcId = null;
    const mediaSections = [];
    let cur = null;
    for (const line of lines) {
      const origMatch = /^o=-\s+(pc\d+)\s+/.exec(line);
      if (origMatch) originPcId = origMatch[1];
      const mMatch = /^m=(audio|video|application)\s+/.exec(line);
      if (mMatch) {
        cur = {
          mediaKind: mMatch[1],
          mid: null,
          direction: 'sendrecv',
          streamId: null,
          trackId: null,
          codecMime: mMatch[1] === 'audio' ? 'audio/opus' : 'video/AV1',
          fmtp: '',
        };
        mediaSections.push(cur);
        continue;
      }
      if (!cur) continue;
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line === 'a=sendrecv' || line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=inactive') {
        cur.direction = line.slice(2);
      } else if (line.startsWith('a=msid:')) {
        const parts = line.slice(7).trim().split(/\s+/);
        cur.streamId = parts[0] || null;
        cur.trackId = parts[1] || null;
      } else if (line.startsWith('a=rtpmap:')) {
        const rm = /^a=rtpmap:\d+\s+([^/\s]+)/.exec(line);
        if (rm && (cur.mediaKind === 'audio' || cur.mediaKind === 'video')) {
          cur.codecMime = `${cur.mediaKind}/${rm[1]}`;
        }
      } else if (line.startsWith('a=fmtp:')) {
        cur.fmtp = line;
      }
    }
    return { originPcId, mediaSections };
  }

  async createOffer() {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    if (this.createOfferDelayMs > 0) {
      await sleep(this.createOfferDelayMs);
    }
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    const sdp = this._buildSdp('offer');
    this._lastOfferSdp = sdp;
    return { type: 'offer', sdp };
  }

  async createAnswer() {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    if (this.signalingState !== 'have-remote-offer') {
      throw invalidStateError(`createAnswer invalid in signalingState=${this.signalingState}`);
    }
    const sdp = this._buildSdp('answer');
    this._lastAnswerSdp = sdp;
    return { type: 'answer', sdp };
  }

  async setLocalDescription(desc) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    const type = desc?.type ?? (this.signalingState === 'stable' ? 'offer' : 'answer');

    if (type === 'rollback') {
      if (this.signalingState === 'stable') {
        this.illegalRollbackAttempts += 1;
        throw invalidStateError('Cannot call setLocalDescription({ type: "rollback" }) in stable signalingState');
      }
      this.rollbackCount += 1;
      this.localDescription = this._stableLocalDesc;
      this.remoteDescription = this._stableRemoteDesc;
      this.signalingState = 'stable';
      return;
    }

    if (type === 'offer') {
      if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
        throw invalidStateError(`Cannot setLocalDescription(offer) in ${this.signalingState}`);
      }
      this.localDescription = { type: 'offer', sdp: desc?.sdp ?? this._lastOfferSdp ?? this._buildSdp('offer') };
      this.signalingState = 'have-local-offer';
      this._emitLocalIceCandidates();
      return;
    }

    if (type === 'answer') {
      if (this.signalingState !== 'have-remote-offer') {
        throw invalidStateError(`Cannot setLocalDescription(answer) in ${this.signalingState}`);
      }
      this.localDescription = { type: 'answer', sdp: desc?.sdp ?? this._lastAnswerSdp ?? this._buildSdp('answer') };
      this.signalingState = 'stable';
      this._stableLocalDesc = this.localDescription;
      this._stableRemoteDesc = this.remoteDescription;
      this.currentDirection = 'sendrecv';
      this._emitLocalIceCandidates();
      this._tryCompleteConnection();
      return;
    }

    throw invalidStateError(`Unsupported description type: ${String(type)}`);
  }

  async setRemoteDescription(desc) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    if (!desc || (desc.type !== 'offer' && desc.type !== 'answer')) {
      throw new TypeError('setRemoteDescription requires offer or answer');
    }

    if (desc.type === 'offer') {
      if (this.signalingState !== 'stable' && this.signalingState !== 'have-remote-offer') {
        if (this.signalingState === 'have-local-offer') {
          this.illegalOfferInHaveLocalOffer += 1;
        }
        throw invalidStateError(`Cannot setRemoteDescription(offer) in signalingState=${this.signalingState}`);
      }
      this.remoteDescription = { type: 'offer', sdp: desc.sdp };
      this.signalingState = 'have-remote-offer';
      this._ingestRemoteSdpTracks(desc.sdp);
      return;
    }

    if (desc.type === 'answer') {
      if (this.signalingState !== 'have-local-offer') {
        throw invalidStateError(`Cannot setRemoteDescription(answer) in signalingState=${this.signalingState}`);
      }
      this.remoteDescription = { type: 'answer', sdp: desc.sdp };
      this.signalingState = 'stable';
      this._stableLocalDesc = this.localDescription;
      this._stableRemoteDesc = this.remoteDescription;
      this._ingestRemoteSdpTracks(desc.sdp);
      this._tryCompleteConnection();
    }
  }

  _ingestRemoteSdpTracks(sdp) {
    const parsed = FakeRTCPeerConnection._parseSdpSections(sdp);
    if (parsed.originPcId) {
      this._remotePcId = parsed.originPcId;
    }
    const remotePc = this._linkedRemotePc();
    const seenActiveMids = new Set();

    for (const sec of parsed.mediaSections) {
      if (sec.mediaKind !== 'audio' && sec.mediaKind !== 'video') continue;
      if (!sec.mid) continue;
      const isSending = (sec.direction === 'sendrecv' || sec.direction === 'sendonly') && sec.streamId && sec.trackId;
      if (!isSending) {
        const prev = this._inboundByMid.get(sec.mid);
        if (prev) {
          this._inboundByMid.delete(sec.mid);
          prev.track.stop();
          prev.stream.removeTrack(prev.track);
        }
        continue;
      }

      seenActiveMids.add(sec.mid);
      const existing = this._inboundByMid.get(sec.mid);
      if (existing && existing.trackId === sec.trackId && existing.streamId === sec.streamId) {
        continue;
      }
      if (existing) {
        existing.track.stop();
        existing.stream.removeTrack(existing.track);
        this._inboundByMid.delete(sec.mid);
      }

      // Copy sender track label & settings when available from remote peer
      let srcTrack = null;
      if (remotePc) {
        const remoteTr = remotePc._transceivers.find((tr) => tr.sender.track?.id === sec.trackId);
        srcTrack = remoteTr?.sender.track ?? null;
      }

      let remoteStream = this._remoteStreamsById.get(sec.streamId);
      if (!remoteStream) {
        remoteStream = new FakeMediaStream([], sec.streamId);
        this._remoteStreamsById.set(sec.streamId, remoteStream);
      }
      const rxTrack = new FakeMediaStreamTrack(sec.mediaKind, {
        id: sec.trackId,
        label: srcTrack?.label ?? `${sec.mediaKind}-${sec.mid}`,
        ...(srcTrack ? srcTrack.getSettings() : {}),
      });
      remoteStream.addTrack(rxTrack);
      this._inboundByMid.set(sec.mid, {
        stream: remoteStream,
        track: rxTrack,
        streamId: sec.streamId,
        trackId: sec.trackId,
        codecMime: sec.codecMime,
      });

      let localTr = this._transceivers.find((tr) => tr.mid === sec.mid);
      if (!localTr) {
        const sender = new FakeRTCRtpSender(this, sec.mediaKind, null, null);
        localTr = new FakeRTCRtpTransceiver(this, sec.mediaKind, sec.mid, sender);
        localTr.direction = 'recvonly';
        this._transceivers.push(localTr);
      }
      localTr.receiver.track = rxTrack;

      if (typeof this.ontrack === 'function') {
        this.ontrack({
          track: rxTrack,
          streams: [remoteStream],
          transceiver: localTr,
          receiver: localTr.receiver,
        });
      }
    }

    for (const [mid, prev] of [...this._inboundByMid.entries()]) {
      if (!seenActiveMids.has(mid)) {
        this._inboundByMid.delete(mid);
        prev.track.stop();
        prev.stream.removeTrack(prev.track);
      }
    }
  }

  _emitLocalIceCandidates() {
    const typ = FakeRTCPeerConnection.globalCandidateType;
    const candStr =
      typ === 'relay'
        ? `candidate:2 1 UDP 16777295 104.16.1.98 53490 typ relay raddr 203.0.113.5 rport 51000 ufrag ${this.pcId}`
        : `candidate:1 1 UDP 2122260223 127.0.0.1 54210 typ host ufrag ${this.pcId}`;
    const fire = () => {
      if (this.signalingState === 'closed') return;
      this.iceGatheringState = 'complete';
      this.onicecandidate?.({
        candidate: {
          candidate: candStr,
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      });
    };
    if (FakeRTCPeerConnection.globalEmitEarlyIceBeforeOfferAck) {
      queueMicrotask(fire);
    } else {
      setTimeout(fire, 4);
    }
  }

  async addIceCandidate(cand) {
    if (this.signalingState === 'closed') throw invalidStateError('PeerConnection is closed');
    if (!cand || !cand.candidate) return;
    if (!this.remoteDescription) {
      this.illegalIceBeforeRemoteDesc += 1;
      throw invalidStateError('Cannot call addIceCandidate before setRemoteDescription');
    }
    this.acceptedIceCandidates.push(cand);
    const ufragMatch = /\bufrag\s+(pc\d+)/.exec(cand.candidate);
    if (ufragMatch && !this._remotePcId) {
      this._remotePcId = ufragMatch[1];
    }
    this._tryCompleteConnection();
  }

  _tryCompleteConnection() {
    if (this.signalingState !== 'stable') return;
    if (this.acceptedIceCandidates.length === 0) return;
    const remotePc = this._linkedRemotePc();
    if (this.connectionState !== 'connected') {
      this.iceConnectionState = 'connected';
      this.connectionState = 'connected';
      try {
        this.oniceconnectionstatechange?.({});
      } catch {}
      try {
        this.onconnectionstatechange?.({});
      } catch {}
    }
    if (remotePc && remotePc.signalingState === 'stable' && remotePc.acceptedIceCandidates.length > 0) {
      if (remotePc.connectionState !== 'connected') {
        remotePc.iceConnectionState = 'connected';
        remotePc.connectionState = 'connected';
        try {
          remotePc.oniceconnectionstatechange?.({});
        } catch {}
        try {
          remotePc.onconnectionstatechange?.({});
        } catch {}
      }
      this._pairDataChannelsWith(remotePc);
      remotePc._pairDataChannelsWith(this);
    }
  }

  _pairDataChannelsWith(remotePc) {
    for (const localDc of this._localDataChannels) {
      if (this._pairedChannelLabels.has(localDc.label)) continue;
      this._pairedChannelLabels.add(localDc.label);
      const remoteDc = new FakeRTCDataChannel(localDc.label, {
        ordered: localDc.ordered,
        maxRetransmits: localDc.maxRetransmits,
      });
      localDc._peer = remoteDc;
      remoteDc._peer = localDc;
      try {
        remotePc.ondatachannel?.({ channel: remoteDc });
      } catch {}
      localDc.readyState = 'open';
      remoteDc.readyState = 'open';
      queueMicrotask(() => {
        try {
          localDc.onopen?.({});
        } catch {}
        try {
          remoteDc.onopen?.({});
        } catch {}
      });
    }
  }

  async getStats() {
    this._statsPollCount += 1;
    const now = Date.now();
    const elapsedSec = Math.max(0.05, (performance.now() - this._statsCreatedAtMs) / 1000 + this._statsPollCount * 0.25);
    const candType = FakeRTCPeerConnection.globalCandidateType;
    const report = new Map();

    report.set('transport-1', {
      id: 'transport-1',
      type: 'transport',
      timestamp: now,
      dtlsState: 'connected',
      selectedCandidatePairId: 'pair-1',
    });
    report.set('pair-1', {
      id: 'pair-1',
      type: 'candidate-pair',
      timestamp: now,
      state: 'succeeded',
      nominated: true,
      selected: true,
      currentRoundTripTime: candType === 'relay' ? 0.034 : 0.012,
      localCandidateId: 'cand-local-1',
      remoteCandidateId: 'cand-remote-1',
    });
    report.set('cand-local-1', {
      id: 'cand-local-1',
      type: 'local-candidate',
      timestamp: now,
      candidateType: candType,
      protocol: 'udp',
    });
    report.set('cand-remote-1', {
      id: 'cand-remote-1',
      type: 'remote-candidate',
      timestamp: now,
      candidateType: candType === 'relay' ? 'relay' : 'srflx',
      protocol: 'udp',
    });
    report.set('codec-opus', {
      id: 'codec-opus',
      type: 'codec',
      timestamp: now,
      mimeType: 'audio/opus',
      clockRate: 48000,
      channels: 2,
    });
    report.set('codec-video', {
      id: 'codec-video',
      type: 'codec',
      timestamp: now,
      mimeType: 'video/AV1',
      clockRate: 90000,
    });

    // Outbound RTP stats
    report.set('out-audio-1', {
      id: 'out-audio-1',
      type: 'outbound-rtp',
      kind: 'audio',
      mediaType: 'audio',
      timestamp: now,
      codecId: 'codec-opus',
      bytesSent: Math.round(elapsedSec * 24_000), // ~192 kbps
      packetsSent: Math.round(elapsedSec * 50),
    });

    const activeVideoSender = this._transceivers.find((tr) => tr._mediaKind === 'video' && tr.sender.track);
    const txSettings = activeVideoSender?.sender.track?.getSettings() ?? { width: 1920, height: 1080, frameRate: 60 };
    const framesEnc = Math.max(1, Math.round(elapsedSec * (txSettings.frameRate ?? 60)));
    report.set('out-video-1', {
      id: 'out-video-1',
      type: 'outbound-rtp',
      kind: 'video',
      mediaType: 'video',
      timestamp: now,
      codecId: 'codec-video',
      bytesSent: Math.round(elapsedSec * 375_000), // ~3000 kbps
      packetsSent: Math.round(elapsedSec * 310),
      frameWidth: txSettings.width ?? 1920,
      frameHeight: txSettings.height ?? 1080,
      framesPerSecond: txSettings.frameRate ?? 60,
      framesEncoded: framesEnc,
      totalEncodeTime: framesEnc * 0.0042, // 4.2 ms/frame
      qualityLimitationReason: 'none',
    });

    // Inbound RTP stats
    report.set('in-audio-1', {
      id: 'in-audio-1',
      type: 'inbound-rtp',
      kind: 'audio',
      mediaType: 'audio',
      timestamp: now,
      codecId: 'codec-opus',
      bytesReceived: Math.round(elapsedSec * 24_000), // ~192 kbps
      packetsReceived: Math.max(10, Math.round(elapsedSec * 50)),
      packetsLost: 0,
      jitter: 0.0025, // 2.5 ms
      jitterBufferDelay: 0.96, // 9.6 ms across 100 emitted
      jitterBufferEmittedCount: 100,
      totalSamplesReceived: Math.max(4800, Math.round(elapsedSec * 48000)),
      concealedSamples: 24,
      audioLevel: 0.35,
    });

    const firstRxVideo = [...this._inboundByMid.values()].find((e) => e.track.kind === 'video');
    const rxSettings = firstRxVideo?.track?.getSettings() ?? { width: 1920, height: 1080, frameRate: 60 };
    report.set('in-video-1', {
      id: 'in-video-1',
      type: 'inbound-rtp',
      kind: 'video',
      mediaType: 'video',
      timestamp: now,
      codecId: 'codec-video',
      bytesReceived: Math.round(elapsedSec * 375_000), // ~3000 kbps
      packetsReceived: Math.max(10, Math.round(elapsedSec * 310)),
      packetsLost: 0,
      frameWidth: rxSettings.width ?? 1920,
      frameHeight: rxSettings.height ?? 1080,
      framesPerSecond: rxSettings.frameRate ?? 60,
      framesDropped: 0,
    });

    return report;
  }

  close() {
    if (this.signalingState === 'closed') return;
    this.signalingState = 'closed';
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
    for (const dc of this._localDataChannels) {
      try {
        dc.close();
      } catch {}
    }
    FakeRTCPeerConnection.registry.delete(this.pcId);
  }
}

// Install W3C WebRTC globals BEFORE importing WebRtcPeerMesh / consoleStore
globalThis.EventSource = NodeEventSource;
globalThis.RTCPeerConnection = FakeRTCPeerConnection;
globalThis.RTCRtpSender = FakeRTCRtpSender;
globalThis.MediaStream = FakeMediaStream;
globalThis.MediaStreamTrack = FakeMediaStreamTrack;

const relayMod = await import('../src/bridge/liveRelayClient.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const storeMod = await import('../src/state/consoleStore.ts');

function makeStream(kind, opts = {}) {
  const track = new FakeMediaStreamTrack(kind === 'voice' ? 'audio' : 'video', {
    label:
      opts.label ??
      (kind === 'voice'
        ? 'Studio Mic 48kHz'
        : kind === 'screen'
          ? 'Entire Screen 1 (2560x1440)'
          : 'Front Camera 1080p60'),
    width: opts.width ?? (kind === 'screen' ? 2560 : 1920),
    height: opts.height ?? (kind === 'screen' ? 1440 : 1080),
    frameRate: opts.frameRate ?? 60,
    facingMode: opts.facingMode,
  });
  return new FakeMediaStream([track], opts.streamId);
}

async function createLivePeer({ baseUrl, handle, workspaceId, secret, groupId = 'general-console', callRoomId = null, opusBitrateBps }) {
  const client = new relayMod.LiveRelayClient(handle);
  client.setWorkspaceSecret(workspaceId, secret);
  client.registerGroup(groupId, 1, workspaceId);
  client.setFocus({ active: groupId, general: groupId });

  const remoteTracks = new Map(); // tileId -> RemoteMediaTrackEntry
  const endedTiles = [];
  const receivedKeystrokes = [];
  const receivedChunks = [];
  const controlMessages = [];

  client.setHandlers({
    onKeystroke: (ev) => receivedKeystrokes.push(ev),
    onDirectChunk: (ev) => receivedChunks.push(ev),
    onControlMessage: (gid, payload) => controlMessages.push({ groupId: gid, payload }),
  });

  const mesh = new meshMod.WebRtcPeerMesh(client, {
    relayBaseUrl: baseUrl,
    signalGroupId: groupId,
    opusBitrateBps,
    onRemoteTrack: (entry) => {
      remoteTracks.set(entry.tileId, entry);
    },
    onRemoteTrackEnded: (tileId, peerHandle, kind) => {
      remoteTracks.delete(tileId);
      endedTiles.push({ tileId, peerHandle, kind });
    },
  });

  if (typeof mesh.setActiveCallRoomId === 'function') {
    mesh.setActiveCallRoomId(callRoomId);
  }

  const probe = await client.setRelayUrl(baseUrl);
  assert.equal(probe.ok, true, `Peer ${handle} failed to probe local blind relay`);
  client.start();
  await until(() => client.isLive(), 4000, `${handle} SSE ready`);

  return {
    handle,
    client,
    mesh,
    remoteTracks,
    endedTiles,
    receivedKeystrokes,
    receivedChunks,
    controlMessages,
    async stop() {
      mesh.dispose();
      client.stop();
    },
  };
}

describe('Zero-Dep Node 25 WebRTC Signaling, Glare, Renegotiation, Pairwise DM/Call & Room Isolation Torture Suite', () => {
  let relay;
  let baseUrl;
  const activePeers = [];

  before(async () => {
    // Stop background store client if it started automatically so our isolated unit relay stays deterministic
    storeMod.relayClient?.stop?.();
    relay = createBlindRelayServer();
    ({ url: baseUrl } = await relay.start(0));
  });

  after(async () => {
    for (const p of activePeers.splice(0)) {
      await p.stop().catch(() => {});
    }
    await relay?.stop();
    meshMod.clearRelayIceServersCache();
  });

  beforeEach(() => {
    FakeRTCPeerConnection.resetEnvironment();
    meshMod.clearRelayIceServersCache();
  });

  afterEach(async () => {
    for (const p of activePeers.splice(0)) {
      await p.stop().catch(() => {});
    }
  });

  test('Test 1: Normal 2-user call setup + 3 DataChannels + out-of-order trickle ICE + Opus SDP bitrate munging + collectMediaStats() snapshot parsing', async () => {
    // Emit trickle ICE immediately on setLocalDescription(offer) so it races ahead of setRemoteDescription
    FakeRTCPeerConnection.globalEmitEarlyIceBeforeOfferAck = true;

    const wsId = `srv-t1-${randomBytes(3).toString('hex')}`;
    const secret = relayMod.generateWorkspaceSecretB64Url();

    const alice = await createLivePeer({
      baseUrl,
      handle: 'alice',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-lounge',
      opusBitrateBps: 192_000,
    });
    const bob = await createLivePeer({
      baseUrl,
      handle: 'bob',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-lounge',
      opusBitrateBps: 192_000,
    });
    activePeers.push(alice, bob);

    if (typeof alice.mesh.setOpusBitrateBps === 'function') {
      alice.mesh.setOpusBitrateBps(192_000);
    }
    if (typeof bob.mesh.setOpusBitrateBps === 'function') {
      bob.mesh.setOpusBitrateBps(192_000);
    }

    alice.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'alice-voice-s1' }));
    alice.mesh.setLocalMediaStream('camera', makeStream('camera', { streamId: 'alice-cam-s1', width: 1920, height: 1080, frameRate: 60 }));
    bob.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'bob-voice-s1' }));

    alice.mesh.onRelayConnected('general-console');
    await sleep(25);
    bob.mesh.onRelayConnected('general-console');

    await until(
      () => alice.mesh.allKnownPeersConnected() && bob.mesh.allKnownPeersConnected(),
      5000,
      'alice <-> bob all DataChannels open',
    );

    // Verify all 3 DataChannels opened cleanly with zero InvalidStateError on early trickle ICE
    for (const pc of FakeRTCPeerConnection.allInstances) {
      assert.equal(pc.illegalIceBeforeRemoteDesc, 0, 'Trickle ICE before setRemoteDescription must be buffered in pendingIce');
      assert.equal(pc.illegalRollbackAttempts, 0);
    }
    const offererPc = FakeRTCPeerConnection.allInstances.find((pc) => pc._localDataChannels.length >= 3);
    assert.ok(offererPc, 'Initiator must open all 3 NT98 DataChannels');
    assert.deepEqual(
      offererPc._localDataChannels.map((dc) => dc.label).sort(),
      ['nt98-ctrl', 'nt98-ks-unreliable', 'nt98-p2p-swarm'],
    );
    for (const dc of offererPc._localDataChannels) {
      assert.equal(dc.readyState, 'open');
    }

    // Verify remote tracks arrived with authoritative roles
    await until(
      () => bob.remoteTracks.has('alice:voice') && bob.remoteTracks.has('alice:camera') && alice.remoteTracks.has('bob:voice'),
      4000,
      'bidirectional voice + camera track delivery',
    );

    // Verify Opus SDP munging to configured 192 kbps
    for (const pc of FakeRTCPeerConnection.allInstances) {
      const localSdp = pc.localDescription?.sdp ?? '';
      const remoteSdp = pc.remoteDescription?.sdp ?? '';
      assert.match(localSdp + '\n' + remoteSdp, /maxaveragebitrate=192000/, 'Opus SDP must be munged to configured 192000 bps');
      assert.match(localSdp + '\n' + remoteSdp, /stereo=1/);
      assert.match(localSdp + '\n' + remoteSdp, /useinbandfec=1/);
    }

    // Verify direct P2P keystroke streaming over nt98-ks-unreliable DataChannel
    await alice.client.sendKeystroke('general-console', 'P2P DataChannel sub-ms keystroke', 32, false, false);
    await until(() => bob.receivedKeystrokes.some((k) => k.text === 'P2P DataChannel sub-ms keystroke'), 3000, 'P2P keystroke delivery');
    assert.ok(alice.mesh.getStats().txKsP2p >= 1, 'Keystroke must traverse WebRTC DataChannel directly');
    assert.ok(bob.mesh.getStats().rxKsP2p >= 1, 'Bob must receive keystroke via WebRTC DataChannel');

    // Verify real collectMediaStats() delta snapshot parsing
    assert.equal(typeof alice.mesh.collectMediaStats, 'function', 'WebRtcPeerMesh must implement collectMediaStats()');
    await alice.mesh.collectMediaStats();
    await sleep(80);
    const snap = await alice.mesh.collectMediaStats();
    assert.equal(snap.activePeers, 1);
    assert.equal(snap.usingTurnRelay, false);
    assert.ok(snap.avgRttMs > 0 && snap.avgRttMs < 200, `Expected realistic RTT ms, got ${snap.avgRttMs}`);
    assert.ok(snap.totalTxKbps > 100, `Expected positive totalTxKbps delta, got ${snap.totalTxKbps}`);
    assert.ok(snap.totalRxKbps > 100, `Expected positive totalRxKbps delta, got ${snap.totalRxKbps}`);

    const bobMetrics = snap.peers.bob;
    assert.ok(bobMetrics, 'Snapshot must contain per-peer metrics keyed by peerHandle');
    assert.equal(bobMetrics.peerHandle, 'bob');
    assert.ok(bobMetrics.txAudioBitrateKbps > 50, `txAudioBitrateKbps=${bobMetrics.txAudioBitrateKbps}`);
    assert.ok(bobMetrics.rxAudioBitrateKbps > 50, `rxAudioBitrateKbps=${bobMetrics.rxAudioBitrateKbps}`);
    assert.ok(bobMetrics.txVideoBitrateKbps > 500, `txVideoBitrateKbps=${bobMetrics.txVideoBitrateKbps}`);
    assert.equal(bobMetrics.txWidth, 1920);
    assert.equal(bobMetrics.txHeight, 1080);
    assert.equal(bobMetrics.txFps, 60);
    assert.ok(/opus/i.test(bobMetrics.audioCodec), `audioCodec=${bobMetrics.audioCodec}`);
    assert.ok(bobMetrics.rxAudioJitterMs > 0, `rxAudioJitterMs=${bobMetrics.rxAudioJitterMs}`);
    assert.ok(bobMetrics.rxAudioJitterBufferDelayMs > 0, `rxAudioJitterBufferDelayMs=${bobMetrics.rxAudioJitterBufferDelayMs}`);
    assert.ok(bobMetrics.avgEncodeMs > 0, `avgEncodeMs=${bobMetrics.avgEncodeMs}`);
  });

  test('Test 2: Simultaneous glare offer collision (polite rollback without InvalidStateError + impolite resets ignoreOffer on sdp-answer and accepts post-glare trickle ICE)', async () => {
    const wsId = `srv-t2-${randomBytes(3).toString('hex')}`;
    const secret = relayMod.generateWorkspaceSecretB64Url();

    const peer1 = await createLivePeer({
      baseUrl,
      handle: 'glare-alpha',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-glare',
    });
    const peer2 = await createLivePeer({
      baseUrl,
      handle: 'glare-bravo',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-glare',
    });
    activePeers.push(peer1, peer2);

    // Establish initial session so remoteDescSet === true on BOTH peers (enabling bidirectional renegotiation glare!)
    peer1.mesh.onRelayConnected('general-console');
    peer2.mesh.onRelayConnected('general-console');
    await until(
      () => peer1.mesh.allKnownPeersConnected() && peer2.mesh.allKnownPeersConnected(),
      5000,
      'initial DataChannel connection before glare torture',
    );

    const initiator = peer1.client.nonce < peer2.client.nonce ? peer1 : peer2; // impolite
    const polite = initiator === peer1 ? peer2 : peer1;

    // Sub-case 2A: Simultaneous offer creation while createOffer() is async in-flight (polite still in 'stable' when remote offer lands)
    for (const pc of FakeRTCPeerConnection.allInstances) {
      pc.createOfferDelayMs = 45;
    }
    polite.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'polite-v1' }));
    // Trigger impolite's offer fast (0ms delay) so it lands at polite WHILE polite is mid-await createOffer() in 'stable'!
    const impoliteSession = initiator.mesh.peers.get(polite.client.nonce);
    const politeSession = polite.mesh.peers.get(initiator.client.nonce);
    assert.ok(impoliteSession && politeSession, 'Both peer sessions must exist');
    impoliteSession.pc.createOfferDelayMs = 0;
    politeSession.pc.createOfferDelayMs = 60;

    initiator.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'impolite-v1' }));

    await until(
      () =>
        polite.remoteTracks.has(`${initiator.handle}:voice`) &&
        initiator.remoteTracks.has(`${polite.handle}:voice`) &&
        politeSession.pc.signalingState === 'stable' &&
        impoliteSession.pc.signalingState === 'stable',
      5000,
      'Sub-case 2A in-flight createOffer glare converged cleanly',
    );
    assert.equal(
      politeSession.pc.illegalRollbackAttempts,
      0,
      'Polite peer MUST NEVER call rollback when signalingState === "stable"',
    );
    assert.equal(politeSession.pc.illegalOfferInHaveLocalOffer, 0);

    // Sub-case 2B: Full have-local-offer simultaneous glare collision + post-glare trickle ICE acceptance on impolite peer!
    impoliteSession.pc.createOfferDelayMs = 5;
    politeSession.pc.createOfferDelayMs = 5;
    const preCollisionAcceptedIce = impoliteSession.pc.acceptedIceCandidates.length;

    // Both peers simultaneously add camera streams, entering 'have-local-offer' at the same time before offers cross SSE
    await Promise.all([
      (async () => {
        initiator.mesh.setLocalMediaStream('camera', makeStream('camera', { streamId: 'impolite-cam-glare' }));
      })(),
      (async () => {
        polite.mesh.setLocalMediaStream('camera', makeStream('camera', { streamId: 'polite-cam-glare' }));
      })(),
    ]);

    await until(
      () =>
        impoliteSession.pc.signalingState === 'stable' &&
        politeSession.pc.signalingState === 'stable' &&
        polite.remoteTracks.has(`${initiator.handle}:camera`) &&
        initiator.remoteTracks.has(`${polite.handle}:camera`),
      5000,
      'Sub-case 2B simultaneous camera glare resolved with bidirectional tracks',
    );

    assert.equal(politeSession.pc.illegalRollbackAttempts, 0, 'Zero illegal rollback calls in stable');
    assert.equal(impoliteSession.pc.illegalRollbackAttempts, 0, 'Impolite peer never rolls back');
    assert.equal(impoliteSession.ignoreOffer, false, 'Impolite peer MUST reset ignoreOffer=false on sdp-answer');

    // Emit a fresh post-glare trickle ICE candidate from polite -> impolite and prove it is NOT blackholed!
    const beforePostGlareIce = impoliteSession.pc.acceptedIceCandidates.length;
    politeSession.pc.onicecandidate?.({
      candidate: {
        candidate: `candidate:99 1 UDP 2122260223 127.0.0.1 59999 typ host ufrag ${politeSession.pc.pcId}`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
    });

    await until(
      () => impoliteSession.pc.acceptedIceCandidates.length > beforePostGlareIce,
      3000,
      'Impolite peer accepted post-glare trickle ICE candidate',
    );
    assert.ok(
      impoliteSession.pc.acceptedIceCandidates.length > preCollisionAcceptedIce,
      'Post-glare trickle ICE candidates must flow freely into impolite PC',
    );
  });

  test('Test 3: Mid-call camera + screen-share renegotiation while offer in flight (pendingNegotiation drain) + replaceLocalVideoTrack camera flip preserving mid & streamId', async () => {
    const wsId = `srv-t3-${randomBytes(3).toString('hex')}`;
    const secret = relayMod.generateWorkspaceSecretB64Url();

    const alice = await createLivePeer({
      baseUrl,
      handle: 'caster',
      workspaceId: wsId,
      secret,
      callRoomId: 'studio-stage',
    });
    const bob = await createLivePeer({
      baseUrl,
      handle: 'viewer',
      workspaceId: wsId,
      secret,
      callRoomId: 'studio-stage',
    });
    activePeers.push(alice, bob);

    alice.mesh.onRelayConnected('general-console');
    bob.mesh.onRelayConnected('general-console');
    await until(() => alice.mesh.allKnownPeersConnected() && bob.mesh.allKnownPeersConnected(), 5000, 'initial mesh up');

    const aliceSession = alice.mesh.peers.get(bob.client.nonce);
    assert.ok(aliceSession, 'Alice session to Bob must exist');

    if (typeof alice.mesh.setVideoQualityConfig === 'function') {
      alice.mesh.setVideoQualityConfig({
        cameraMaxBitrateBps: 4_000_000,
        cameraFps: 60,
        screenMaxBitrateBps: 20_000_000,
        screenFps: 60,
        preferredCodec: 'AV1',
      });
    }

    // Slow createOffer so attaching camera puts an offer in-flight, then immediately attach 1440p60 screen share while makingOffer / have-local-offer!
    aliceSession.pc.createOfferDelayMs = 40;
    const frontCam = makeStream('camera', {
      streamId: 'cam-front-stream',
      label: 'Front Camera 1080p60',
      width: 1920,
      height: 1080,
      frameRate: 60,
      facingMode: 'user',
    });
    alice.mesh.setLocalMediaStream('camera', frontCam);
    await sleep(10); // Right inside in-flight createOffer!

    const detailScreen = makeStream('screen', {
      streamId: 'screen-1440p-detail',
      label: 'Entire Screen 1 (2560x1440)',
      width: 2560,
      height: 1440,
      frameRate: 60,
    });
    alice.mesh.setLocalMediaStream('screen', detailScreen);

    await until(
      () => bob.remoteTracks.has('caster:camera') && bob.remoteTracks.has('caster:screen'),
      5000,
      'pendingNegotiation drained and delivered both camera + 1440p60 detail screen share',
    );

    // Verify >=60fps screen share uses contentHint="motion" (fluid Rocket-League/scrolling pacing without kScreensharing FrameDropper bursts) & maintain-resolution
    const screenTrack = detailScreen.getVideoTracks()[0];
    assert.equal(screenTrack.contentHint, 'motion', '>=60fps screen share track must use contentHint="motion" for fluid motion without burst frame drops');
    const screenSenderEntry = aliceSession.localSenders.get('screen');
    assert.ok(screenSenderEntry, 'Screen sender entry must be registered');
    const screenParams = screenSenderEntry.senders[0].getParameters();
    assert.equal(
      screenParams.degradationPreference,
      'maintain-resolution',
      'screen share sender must lock maintain-resolution so resolution never steps down',
    );

    // Capture camera mid & streamId BEFORE camera flip
    const camEntryBefore = aliceSession.localSenders.get('camera');
    assert.ok(camEntryBefore, 'Camera sender entry must exist');
    const originalStreamId = camEntryBefore.streamId;
    const camSender = camEntryBefore.senders[0];
    const camTransceiver = aliceSession.pc.getTransceivers().find((tr) => tr.sender === camSender);
    assert.ok(camTransceiver?.mid, 'Camera transceiver must have an assigned mid');
    const originalMid = camTransceiver.mid;

    const metaBefore = alice.mesh.metaTracksFor ? alice.mesh.metaTracksFor(aliceSession) : [];
    if (metaBefore.length > 0) {
      const camMeta = metaBefore.find((m) => m.kind === 'camera');
      assert.equal(camMeta?.mid, originalMid, 'MetaTrackDescriptor must include transceiver mid');
    }

    await until(
      () =>
        aliceSession.pc.signalingState === 'stable' &&
        !aliceSession.makingOffer &&
        !aliceSession.pendingNegotiation,
      5000,
      'alice signaling settled before camera flip',
    );

    // Perform zero-glitch camera flip via replaceLocalVideoTrack (or replaceTrack) with a new MediaStream ID
    const rearCam = makeStream('camera', {
      streamId: 'cam-rear-new-stream-id',
      label: 'Back Camera 1080p60',
      width: 1920,
      height: 1080,
      frameRate: 60,
      facingMode: 'environment',
    });
    const sdpVersionBeforeFlip = aliceSession.pc._sdpVersion;
    if (typeof alice.mesh.replaceLocalVideoTrack === 'function') {
      const replaced = await alice.mesh.replaceLocalVideoTrack('camera', rearCam);
      assert.equal(replaced, true, 'replaceLocalVideoTrack must succeed in-place');
    } else {
      alice.mesh.setLocalMediaStream('camera', rearCam);
    }
    await sleep(30);

    const camEntryAfter = aliceSession.localSenders.get('camera');
    assert.equal(
      camEntryAfter.streamId,
      originalStreamId,
      'sender.replaceTrack camera flip MUST preserve original negotiated SDP msid streamId',
    );
    assert.equal(
      camTransceiver.mid,
      originalMid,
      'Camera flip must preserve transceiver mid without tearing down remote tile',
    );
    assert.equal(
      aliceSession.pc._sdpVersion,
      sdpVersionBeforeFlip,
      'Zero-glitch replaceTrack camera flip must not trigger an unnecessary SDP offer',
    );
    assert.ok(bob.remoteTracks.has('caster:camera'), 'Viewer camera tile remains continuously bound during flip');
    assert.equal(bob.endedTiles.some((e) => e.tileId === 'caster:camera'), false, 'Camera flip must emit zero tile-ended flicker');
  });

  test('Test 4: Pairwise X25519/identity friend invite & DM handshake symmetry + 1-on-1 call_ring -> call_accept -> call_hangup + zero server-wide DM history_sync leak', async () => {
    // 1. Deterministic identity keys, Ed25519 signatures & pairwise ECDH DM secret symmetry
    assert.equal(typeof relayMod.deriveIdentityKeyBundle, 'function', 'liveRelayClient must export deriveIdentityKeyBundle');
    const seedAlice = 'a1'.repeat(32);
    const seedBob = 'b2'.repeat(32);

    const aliceId1 = await relayMod.deriveIdentityKeyBundle(seedAlice);
    const aliceId2 = await relayMod.deriveIdentityKeyBundle(seedAlice);
    const bobId = await relayMod.deriveIdentityKeyBundle(seedBob);

    assert.equal(aliceId1.publicKeyHex, aliceId2.publicKeyHex, 'Identity Ed25519 public key must be deterministic from secretSeedHex');
    assert.equal(aliceId1.dhPublicKeyHex, aliceId2.dhPublicKeyHex, 'Identity X25519 DH public key must be deterministic from secretSeedHex');
    assert.notEqual(aliceId1.publicKeyHex, bobId.publicKeyHex);

    // Authentic Ed25519 signature verification
    const msgBytes = relayMod.utf8('NT98 authenticated viewport receipt payload');
    const sig = await aliceId1.signBytes(msgBytes);
    assert.equal(await bobId.verifyBytes(msgBytes, sig, aliceId1.publicKeyHex), true);
    const tampered = new Uint8Array(msgBytes);
    tampered[0] ^= 0xff;
    assert.equal(await bobId.verifyBytes(tampered, sig, aliceId1.publicKeyHex), false, 'Tampered signed payload must fail verification');

    // Pairwise ECDH DM secret symmetry: Alice(privA, pubB) === Bob(privB, pubA)
    const pairwiseAliceToBob = await aliceId1.derivePairwiseDmSecretB64Url(bobId.dhPublicKeyHex);
    const pairwiseBobToAlice = await bobId.derivePairwiseDmSecretB64Url(aliceId1.dhPublicKeyHex);
    assert.equal(pairwiseAliceToBob, pairwiseBobToAlice, 'Pairwise ECDH DM secret must be bit-identical on both sides');
    assert.equal(relayMod.b64urlDecode(pairwiseAliceToBob).length, 32, 'Pairwise DM secret must be 256 bits');

    // Friend invite URI extended pk=, dh=, ib= roundtrip + backward compatibility
    const friendUri = relayMod.encodeFriendInviteUri({
      relayUrl: baseUrl,
      handle: 'alice',
      displayName: 'Alice ZeroTrust',
      avatarColor: '#00ff66',
      dmSecretB64Url: aliceId1.inboxSecretB64Url,
      publicKeyHex: aliceId1.publicKeyHex,
      dhPublicKeyHex: aliceId1.dhPublicKeyHex,
      inboxTag: 'friend-inbox:alice',
    });
    const parsedInvite = relayMod.parseFriendInviteUri(friendUri);
    assert.equal(parsedInvite.handle, 'alice');
    assert.equal(parsedInvite.publicKeyHex, aliceId1.publicKeyHex);
    assert.equal(parsedInvite.dhPublicKeyHex, aliceId1.dhPublicKeyHex);
    assert.equal(parsedInvite.inboxTag, 'friend-inbox:alice');
    assert.equal(parsedInvite.dmSecretB64Url, aliceId1.inboxSecretB64Url);

    // 2. Live 3-party privacy & 1-on-1 DM call signaling verification over Blind Relay:
    // Alice and Bob share a public server `srv-shared` with Charlie, AND establish a private pairwise DM `dm:alice:bob`.
    const sharedServerId = `srv-shared-${randomBytes(3).toString('hex')}`;
    const sharedServerSecret = relayMod.generateWorkspaceSecretB64Url();
    const sharedCtrl = relayMod.workspaceControlGroupId(sharedServerId);

    const dmId = 'dm:alice:bob';
    const dmCtrl = relayMod.workspaceControlGroupId(dmId);

    const alicePeer = await createLivePeer({ baseUrl, handle: 'alice', workspaceId: sharedServerId, secret: sharedServerSecret });
    const bobPeer = await createLivePeer({ baseUrl, handle: 'bob', workspaceId: sharedServerId, secret: sharedServerSecret });
    const charlieSpy = await createLivePeer({ baseUrl, handle: 'charlie', workspaceId: sharedServerId, secret: sharedServerSecret });
    alicePeer.client.setIdentityBundle(aliceId1);
    bobPeer.client.setIdentityBundle(bobId);
    activePeers.push(alicePeer, bobPeer, charlieSpy);

    // Subscribe Alice to her dedicated `friend-inbox:alice` control group using her inboxSecretB64Url
    const aliceInboxGroup = 'friend-inbox:alice';
    alicePeer.client.setWorkspaceSecret(aliceInboxGroup, aliceId1.inboxSecretB64Url);
    alicePeer.client.registerGroup(aliceInboxGroup, 1, aliceInboxGroup);

    // Bob imports Alice's friend invite URI, sends encrypted `friend_handshake` to `friend-inbox:alice`
    bobPeer.client.setWorkspaceSecret(aliceInboxGroup, parsedInvite.dmSecretB64Url);
    bobPeer.client.registerGroup(aliceInboxGroup, 1, aliceInboxGroup);
    await sleep(50);

    const handshakeSent = await bobPeer.client.sendControlMessage(aliceInboxGroup, {
      _ctrl: 'friend_handshake',
      from: 'bob',
      to: 'alice',
      displayName: 'Bob Operator',
      avatarColor: '#38c6d9',
      dmChannelId: dmId,
      dmSecretB64Url: pairwiseBobToAlice,
      publicKeyHex: bobId.publicKeyHex,
      dhPublicKeyHex: bobId.dhPublicKeyHex,
      ts: Date.now(),
    });
    assert.equal(handshakeSent, true, 'Bob must send encrypted friend_handshake to Alice inbox');

    await until(
      () => alicePeer.controlMessages.some((m) => m.payload._ctrl === 'friend_handshake' && m.payload.from === 'bob'),
      4000,
      'Alice received Bob friend_handshake on friend-inbox:alice',
    );

    // Both Alice & Bob register `dm:alice:bob` & `ws-ctrl:dm:alice:bob` with their canonical pairwise key (NOT sharedServerSecret!)
    assert.notEqual(pairwiseAliceToBob, sharedServerSecret, 'DM secret must NEVER equal shared server workspaceSecret');
    alicePeer.client.setWorkspaceSecret(dmId, pairwiseAliceToBob);
    alicePeer.client.registerGroup(dmId, 1, dmId);
    alicePeer.client.registerGroup(dmCtrl, 1, dmId);

    bobPeer.client.setWorkspaceSecret(dmId, pairwiseBobToAlice);
    bobPeer.client.registerGroup(dmId, 1, dmId);
    bobPeer.client.registerGroup(dmCtrl, 1, dmId);
    await sleep(60);

    // Send private DM history_sync & 1-on-1 call_ring -> call_accept -> call_hangup strictly over `ws-ctrl:dm:alice:bob`
    const callId = `call-${randomBytes(4).toString('hex')}`;
    assert.equal(
      await alicePeer.client.sendControlMessage(dmCtrl, {
        _ctrl: 'history_sync',
        channelId: dmId,
        messages: [{ id: 'dm-msg-1', from: 'alice', leaf: 1, text: 'TOP_SECRET_PAIRWISE_DM', ts: Date.now(), epoch: 1 }],
      }),
      true,
    );
    assert.equal(
      await alicePeer.client.sendControlMessage(dmCtrl, {
        _ctrl: 'call_ring',
        callId,
        from: 'alice',
        displayName: 'Alice ZeroTrust',
        withVideo: true,
        roomId: dmId,
        ts: Date.now(),
      }),
      true,
    );

    await until(
      () => bobPeer.controlMessages.some((m) => m.payload._ctrl === 'call_ring' && m.payload.callId === callId),
      4000,
      'Bob received encrypted 1-on-1 call_ring',
    );

    assert.equal(
      await bobPeer.client.sendControlMessage(dmCtrl, {
        _ctrl: 'call_accept',
        callId,
        from: 'bob',
        withVideo: true,
        roomId: dmId,
        ts: Date.now(),
      }),
      true,
    );
    await until(
      () => alicePeer.controlMessages.some((m) => m.payload._ctrl === 'call_accept' && m.payload.callId === callId),
      4000,
      'Alice received encrypted call_accept',
    );

    assert.equal(
      await alicePeer.client.sendControlMessage(dmCtrl, {
        _ctrl: 'call_hangup',
        callId,
        from: 'alice',
        roomId: dmId,
        ts: Date.now(),
      }),
      true,
    );
    await until(
      () => bobPeer.controlMessages.some((m) => m.payload._ctrl === 'call_hangup' && m.payload.callId === callId),
      4000,
      'Bob received encrypted call_hangup',
    );

    // CRITICAL PRIVACY ASSERTION: Charlie in shared server `ws-ctrl:<sharedServerId>` saw ZERO DM history_sync or call signals!
    await sleep(60);
    const leakedToCharlie = charlieSpy.controlMessages.filter(
      (m) =>
        m.groupId === sharedCtrl &&
        (m.payload.channelId?.startsWith('dm:') ||
          m.payload.roomId?.startsWith('dm:') ||
          String(m.payload._ctrl).startsWith('call_') ||
          m.payload._ctrl === 'friend_handshake'),
    );
    assert.deepEqual(leakedToCharlie, [], 'Shared server control channel MUST leak zero pairwise DM history or call signals');

    // Also verify consoleStore call state machine exports & zero server-wide DM history_sync leak in store
    assert.equal(typeof storeMod.callSession, 'function', 'consoleStore must export callSession signal');
    assert.equal(typeof storeMod.acceptIncomingCall, 'function', 'consoleStore must export acceptIncomingCall');
    assert.equal(typeof storeMod.declineIncomingCall, 'function', 'consoleStore must export declineIncomingCall');
    assert.equal(typeof storeMod.mobileCallSheetExpanded, 'function', 'consoleStore must export mobileCallSheetExpanded');

    // Audit blind relay inspect surface for 0% plaintext
    const inspect = await (await fetch(`${baseUrl}/v1/blind/inspect`)).json();
    assert.equal(inspect.zero_plaintext_verified, true);
    const rawInspect = JSON.stringify(inspect);
    for (const secretToken of ['TOP_SECRET_PAIRWISE_DM', 'friend_handshake', 'call_ring', 'Alice ZeroTrust']) {
      assert.ok(!rawInspect.includes(secretToken), `Blind relay inspect leaked "${secretToken}"`);
    }
  });

  test('Test 5: Strict room-scoped WebRTC isolation (User C in Voice Room 2 or idle receives 0 audio/camera/screen tracks from Voice Room 1 or User A/B DM call)', async () => {
    const wsId = `srv-t5-${randomBytes(3).toString('hex')}`;
    const secret = relayMod.generateWorkspaceSecretB64Url();

    const userA = await createLivePeer({
      baseUrl,
      handle: 'room1-alice',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-room-1',
    });
    const userB = await createLivePeer({
      baseUrl,
      handle: 'room1-bob',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-room-1',
    });
    const userC = await createLivePeer({
      baseUrl,
      handle: 'room2-charlie',
      workspaceId: wsId,
      secret,
      callRoomId: 'voice-room-2', // Different voice room in the SAME server!
    });
    activePeers.push(userA, userB, userC);

    assert.equal(typeof userA.mesh.setActiveCallRoomId, 'function', 'WebRtcPeerMesh must implement setActiveCallRoomId');

    // User A & User B stream voice + camera + screen in Voice Room 1
    userA.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'a-voice' }));
    userA.mesh.setLocalMediaStream('camera', makeStream('camera', { streamId: 'a-cam' }));
    userA.mesh.setLocalMediaStream('screen', makeStream('screen', { streamId: 'a-screen' }));
    userB.mesh.setLocalMediaStream('voice', makeStream('voice', { streamId: 'b-voice' }));

    userA.mesh.onRelayConnected('general-console');
    userB.mesh.onRelayConnected('general-console');
    userC.mesh.onRelayConnected('general-console');

    await until(
      () =>
        userB.remoteTracks.has('room1-alice:voice') &&
        userB.remoteTracks.has('room1-alice:camera') &&
        userB.remoteTracks.has('room1-alice:screen') &&
        userA.remoteTracks.has('room1-bob:voice'),
      5000,
      'User A <-> User B receive full media inside Voice Room 1',
    );

    // Wait for full 3-peer mesh settlement so User C has connected DataChannels with A & B
    await until(() => userC.mesh.connectedPeerCount() >= 2, 5000, 'User C connected to workspace DataChannel mesh');
    await sleep(120);

    // CRITICAL ROOM ISOLATION ASSERTION 1: User C in Voice Room 2 received ZERO media tracks from Voice Room 1!
    assert.equal(
      userC.remoteTracks.size,
      0,
      `User C in Voice Room 2 must receive 0 tracks from Voice Room 1, got: ${[...userC.remoteTracks.keys()].join(',')}`,
    );

    // Switch User C to completely idle (callRoomId = null): still 0 tracks!
    userC.mesh.setActiveCallRoomId(null);
    await sleep(80);
    assert.equal(userC.remoteTracks.size, 0, 'Idle User C (null room) must receive 0 tracks');

    // Switch User A & User B to a 1-on-1 DM call room ('dm:room1-alice:room1-bob'): User C still receives 0 tracks!
    userA.mesh.setActiveCallRoomId('dm:room1-alice:room1-bob');
    userB.mesh.setActiveCallRoomId('dm:room1-alice:room1-bob');
    await sleep(100);
    assert.equal(userC.remoteTracks.size, 0, 'User C must receive 0 tracks from User A/B private DM call');

    // Finally, when User A & User C both join 'voice-room-2', User C immediately receives User A's tracks!
    userA.mesh.setActiveCallRoomId('voice-room-2');
    userC.mesh.setActiveCallRoomId('voice-room-2');
    await until(
      () =>
        userC.remoteTracks.has('room1-alice:voice') &&
        userC.remoteTracks.has('room1-alice:camera') &&
        userC.remoteTracks.has('room1-alice:screen'),
      5000,
      'User C receives User A media immediately upon joining the same Voice Room 2',
    );
  });
});
