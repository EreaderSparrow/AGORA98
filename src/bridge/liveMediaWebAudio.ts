/* ==========================================================================
   NT98 — Real WebAudio 48 kHz AudioWorklet Voice DSP + Real getDisplayMedia
          Screen Share + RFC 9605-style SFrame E2EE (WebCrypto AES-128-GCM)
   --------------------------------------------------------------------------
   Voice  : AudioContext({ sampleRate: 48000 }) <- getUserMedia({
              channelCount: 1,
              echoCancellation: aecEnabled,
              noiseSuppression: rnnoiseEnabled,
              autoGainControl: agcEnabled,
              sampleRate: 48000,
            }).
            Runs off-main-thread on an inline Blob `AudioWorkletNode` (128-sample
            quantum = 2.67 ms @ 48 kHz, with automatic `ScriptProcessorNode`
            fallback if AudioWorklet is unavailable).
            DSP: RNNoise-class noise gate (hysteresis + 80 ms hold) -> per-sample
            exponential AGC (+12 dB max boost, frozen below 2 * openThr so
            background noise never pumps) -> soft-knee tanh limiter -> RMS/peak VU.
            Synthetic oscillator (`SYNTH`) is strictly gated behind explicit
            `allowSyntheticFallback: true`.
   Screen : navigator.mediaDevices.getDisplayMedia with optional system audio
            (`shareSystemAudio`) and zero MediaRecorder double-encode overhead.
            Synthetic `CANVAS-FALLBACK` is strictly gated behind explicit
            `allowSyntheticFallback: true`.
   SFrame wire (byte-exact with server/nt98-wire-ref.mjs `SframeEpochRing`):
     header(20B) = be64(epoch) || be32(sender_leaf) || be64(ctr)  (also the AAD)
     key(16B)||salt(12B) = HKDF(sframe_base, "", "nt98-sframe-leaf" || be32(leaf), 28)
     nonce = salt XOR ctr (bytes 4..12);  frame = header || AES-128-GCM ct || 16B tag
   ========================================================================== */

import type { FixedStreamPresetSpec } from '../types/nt98';
import { logCallTelemetry } from './callTelemetryLogger';
import { deviceManager } from './deviceManager';
import {
  be64,
  bs,
  concatBytes,
  fromUtf8,
  utf8,
} from './liveRelayClient';
import { type NativeCaptureActivitySample, NativeOsCaptureClient } from './nativeCaptureClient';
import { isMacOsPlatform, isNativeCaptureRuntimeAvailable } from './tauriIpc';
import { isAnyWebRtcPeerMeshActive, type WebRtcPeerMesh } from './webrtcPeerMesh';

export type WebRtcRelayMeshHandle = Pick<
  WebRtcPeerMesh,
  'setRelayBaseUrl' | 'turnEnabled' | 'isPeerMeshActive'
> & {
  getLastTelemetrySnapshot?: () => {
    totalTxKbps?: number;
    peers?: Record<string, { txVideoBitrateKbps?: number; txFps?: number; txWidth?: number; txHeight?: number }>;
  } | null;
  collectMediaStats?: () => Promise<{
    totalTxKbps?: number;
    peers?: Record<string, { txVideoBitrateKbps?: number; txFps?: number; txWidth?: number; txHeight?: number }>;
  }>;
  reportCaptureFrameActivity?: (sample: {
    dirtyRatioBp: number;
    width?: number;
    height?: number;
    frameSeq?: number;
    tsMs?: number;
  }) => void;
};

/**
 * Synchronizes `relayBaseUrl` into `webrtcMesh.setRelayBaseUrl(...)` and informs
 * media fallback controllers whether WebRTC PeerMesh / Cloudflare TURN is active.
 */
export function syncWebRtcMediaRelayUrl(
  webrtcMesh: Pick<WebRtcPeerMesh, 'setRelayBaseUrl'> | null | undefined,
  relayBaseUrl: string | null,
): void {
  webrtcMesh?.setRelayBaseUrl(relayBaseUrl);
}

/* --------------------------------------------------------------------------
   Canonical RFC 9605 §4.2 / §5.2 SFrame (AES_128_GCM_SHA256_128 = 0x0003)
   Byte-exact with `src-tauri/src/crypto/sframe_transform.rs` & `nt98-sfud`.
   -------------------------------------------------------------------------- */

export const SFRAME_RING_SIZE = 3;
export const SFRAME_EPOCH_GRACE_MS = 2500;
export const SFRAME_SENDER_EPOCH_GRACE_MS = 250;
export const SFRAME_CIPHER_AES_128_GCM = 0x0003;
export const SFRAME_TAG_BYTES = 16;
export const SFRAME_HEADER_BYTES = 20; // Legacy fixed max reference; RFC 9605 headers are 1..17B

export class SFrameEpochEvicted extends Error {
  readonly epoch: number;
  constructor(epoch: number) {
    super(`SFrame epoch ${epoch} not in [E, E-1, E-2] ring`);
    this.name = 'SFrameEpochEvicted';
    this.epoch = epoch;
  }
}

export function composeMlsKid(senderLeafIndex: number, mlsEpoch: number): bigint {
  return ((BigInt(senderLeafIndex >>> 0) << 8n) | (BigInt(mlsEpoch) & 0xffn));
}

export function decomposeMlsKid(kid: bigint): { senderLeaf: number; epochLow8: number } {
  return {
    senderLeaf: Number((kid >> 8n) & 0xffffffffn),
    epochLow8: Number(kid & 0xffn),
  };
}

function minimalUint64BeLen(val: bigint): number {
  if (val <= 0xffn) return 1;
  if (val <= 0xffffn) return 2;
  if (val <= 0xffffffn) return 3;
  if (val <= 0xffffffffn) return 4;
  if (val <= 0xffffffffffn) return 5;
  if (val <= 0xffffffffffffn) return 6;
  if (val <= 0xffffffffffffffn) return 7;
  return 8;
}

export function encodeRfc9605Header(kid: bigint, ctr: bigint): Uint8Array {
  const xBit = kid <= 7n ? 0 : 0x80;
  const kidLen = kid <= 7n ? 0 : minimalUint64BeLen(kid);
  const kBits = kid <= 7n ? Number(kid) : kidLen - 1;

  const yBit = ctr <= 7n ? 0 : 0x08;
  const ctrLen = ctr <= 7n ? 0 : minimalUint64BeLen(ctr);
  const cBits = ctr <= 7n ? Number(ctr) : ctrLen - 1;

  const out = new Uint8Array(1 + kidLen + ctrLen);
  out[0] = xBit | (kBits << 4) | yBit | cBits;
  let off = 1;
  if (kidLen > 0) {
    const k8 = be64(kid);
    out.set(k8.subarray(8 - kidLen), off);
    off += kidLen;
  }
  if (ctrLen > 0) {
    const c8 = be64(ctr);
    out.set(c8.subarray(8 - ctrLen), off);
  }
  return out;
}

export function decodeRfc9605Header(packet: Uint8Array): { kid: bigint; ctr: bigint; headerLen: number } {
  if (!packet || packet.length < 1) {
    throw new Error('Empty SFrame packet');
  }
  const cfg = packet[0];
  const xExt = (cfg & 0x80) !== 0;
  const kField = (cfg >> 4) & 0x07;
  const yExt = (cfg & 0x08) !== 0;
  const cField = cfg & 0x07;

  let cursor = 1;
  let kid: bigint;
  if (!xExt) {
    kid = BigInt(kField);
  } else {
    const kidLen = kField + 1;
    if (packet.length < cursor + kidLen) {
      throw new Error('Truncated SFrame extended KID');
    }
    if (packet[cursor] === 0) {
      throw new Error('Non-canonical leading zero in SFrame KID');
    }
    let v = 0n;
    for (let i = 0; i < kidLen; i++) v = (v << 8n) | BigInt(packet[cursor + i]);
    if (v <= 7n) {
      throw new Error('Non-canonical extended KID <= 7');
    }
    cursor += kidLen;
    kid = v;
  }

  let ctr: bigint;
  if (!yExt) {
    ctr = BigInt(cField);
  } else {
    const ctrLen = cField + 1;
    if (packet.length < cursor + ctrLen) {
      throw new Error('Truncated SFrame extended CTR');
    }
    if (packet[cursor] === 0) {
      throw new Error('Non-canonical leading zero in SFrame CTR');
    }
    let v = 0n;
    for (let i = 0; i < ctrLen; i++) v = (v << 8n) | BigInt(packet[cursor + i]);
    if (v <= 7n) {
      throw new Error('Non-canonical extended CTR <= 7');
    }
    cursor += ctrLen;
    ctr = v;
  }

  return { kid, ctr, headerLen: cursor };
}

export function computeRfc9605Nonce(baseSalt: Uint8Array, ctr: bigint | number): Uint8Array {
  const n = new Uint8Array(baseSalt);
  const c8 = be64(ctr);
  for (let idx = 0; idx < 8; idx++) {
    n[4 + idx] = n[4 + idx] ^ c8[idx];
  }
  return n;
}

const SFRAME_INFO_KEY = utf8('SFrame 1.0 Secret key');
const SFRAME_INFO_SALT = utf8('SFrame 1.0 Secret salt');
const SFRAME_SALT_PREFIX = utf8('SFrame 1.0');

export async function deriveRfc9605SframeKeyAndSalt(
  sframeBaseSecret: Uint8Array,
  kid: bigint,
): Promise<{ key: CryptoKey; salt: Uint8Array }> {
  const saltInput = new Uint8Array(20);
  saltInput.set(SFRAME_SALT_PREFIX, 0);
  const dv = new DataView(saltInput.buffer);
  dv.setUint16(10, SFRAME_CIPHER_AES_128_GCM, false);
  dv.setBigUint64(12, kid, false);

  const prkKey = await crypto.subtle.importKey('raw', bs(sframeBaseSecret), 'HKDF', false, ['deriveBits']);
  const [keyBits, saltBits] = await Promise.all([
    crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: bs(saltInput), info: bs(SFRAME_INFO_KEY) },
      prkKey,
      128,
    ),
    crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: bs(saltInput), info: bs(SFRAME_INFO_SALT) },
      prkKey,
      96,
    ),
  ]);
  const key = await crypto.subtle.importKey('raw', keyBits, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { key, salt: new Uint8Array(saltBits) };
}

export class SFrameReplayWindow {
  private highestCtr: bigint | null = null;
  private windowBits = 0n;
  private readonly windowSize: bigint;
  private readonly windowMask: bigint;

  constructor(windowSize: bigint = 4096n) {
    const safeSize = windowSize >= 64n ? windowSize : 64n;
    this.windowSize = safeSize;
    this.windowMask = (1n << safeSize) - 1n;
  }

  check(ctr: bigint): void {
    if (this.highestCtr === null) return;
    if (ctr <= this.highestCtr) {
      const delta = this.highestCtr - ctr;
      if (delta >= this.windowSize) {
        throw new Error(`SFrame ctr ${ctr} outside ${this.windowSize}-frame replay window`);
      }
      if ((this.windowBits & (1n << delta)) !== 0n) {
        throw new Error(`Duplicate replayed SFrame ctr ${ctr}`);
      }
    }
  }

  recordAuthenticated(ctr: bigint): void {
    if (this.highestCtr === null) {
      this.highestCtr = ctr;
      this.windowBits = 1n;
      return;
    }
    if (ctr > this.highestCtr) {
      const shift = ctr - this.highestCtr;
      this.windowBits = shift >= this.windowSize ? 1n : ((this.windowBits << shift) | 1n) & this.windowMask;
      this.highestCtr = ctr;
      return;
    }
    const delta = this.highestCtr - ctr;
    if (delta < this.windowSize) {
      this.windowBits |= 1n << delta;
    }
  }
}

interface LeafKey {
  key: CryptoKey;
  salt: Uint8Array;
}

interface SFrameEpochEntry {
  base: Uint8Array;
  installedAtMs: number;
  supersededAtMs: number | null;
}

export class SFrameKeyRing {
  private bases = new Map<number, SFrameEpochEntry>();
  private newest = -1;
  private previousNewest = -1;
  private newestAdvancedAtMs = 0;
  private leafKeys = new Map<string, Promise<LeafKey>>();
  private replayWindows = new Map<string, SFrameReplayWindow>();
  private outboundCounters = new Map<string, bigint>();

  install(epoch: number, base: Uint8Array): void {
    const now = Date.now();
    if (epoch > this.newest) {
      if (this.newest >= 0) {
        this.previousNewest = this.newest;
        this.newestAdvancedAtMs = now;
      }
      for (const [e, entry] of this.bases.entries()) {
        if (e < epoch && entry.supersededAtMs === null) {
          entry.supersededAtMs = now;
        }
      }
      this.newest = epoch;
    }
    this.bases.set(epoch, {
      base,
      installedAtMs: now,
      supersededAtMs: epoch < this.newest ? now : null,
    });
    this.pruneExpired(now);
  }

  /**
   * Returns the active outbound epoch honoring a 250ms sender switch grace during mid-call
   * MLS commits so remote peers receive the commit before RTP frames flip to the new epoch.
   */
  activeSendEpoch(now = Date.now()): number {
    this.pruneExpired(now);
    if (
      this.previousNewest >= 0 &&
      this.previousNewest < this.newest &&
      now - this.newestAdvancedAtMs < SFRAME_SENDER_EPOCH_GRACE_MS &&
      this.bases.has(this.previousNewest)
    ) {
      return this.previousNewest;
    }
    return this.newest;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [e, entry] of [...this.bases.entries()]) {
      const tooOldByRing = e <= this.newest - SFRAME_RING_SIZE;
      const tooOldByGrace =
        entry.supersededAtMs !== null && now - entry.supersededAtMs > SFRAME_EPOCH_GRACE_MS;
      if (tooOldByRing || tooOldByGrace) {
        this.bases.delete(e);
      }
    }
    for (const id of [...this.leafKeys.keys()]) {
      if (!this.bases.has(Number(id.split(':')[0]))) this.leafKeys.delete(id);
    }
    for (const id of [...this.replayWindows.keys()]) {
      if (!this.bases.has(Number(id.split(':')[0]))) this.replayWindows.delete(id);
    }
    for (const id of [...this.outboundCounters.keys()]) {
      if (!this.bases.has(Number(id.split(':')[0]))) this.outboundCounters.delete(id);
    }
  }

  epochs(): number[] {
    this.pruneExpired();
    return [...this.bases.keys()].sort((a, b) => b - a);
  }

  newestEpoch(): number {
    return this.newest;
  }

  private keysFor(epoch: number, leaf: number): Promise<LeafKey> {
    this.pruneExpired();
    const id = `${epoch}:${leaf}`;
    let p = this.leafKeys.get(id);
    if (!p) {
      const entry = this.bases.get(epoch);
      if (!entry) return Promise.reject(new SFrameEpochEvicted(epoch));
      const kid = composeMlsKid(leaf, epoch);
      p = deriveRfc9605SframeKeyAndSalt(entry.base, kid).catch((err) => {
        this.leafKeys.delete(id);
        throw err;
      });
      this.leafKeys.set(id, p);
    }
    return p;
  }

  private static nonce(salt: Uint8Array, ctr: number | bigint): Uint8Array {
    return computeRfc9605Nonce(salt, ctr);
  }

  async encrypt(epoch: number, leaf: number, ctr: number | undefined, payload: Uint8Array): Promise<Uint8Array> {
    const outKey = `${epoch}:${leaf}`;
    const prevCtr = this.outboundCounters.get(outKey);
    const useCtr =
      typeof ctr === 'number' && Number.isFinite(ctr) && ctr >= 0
        ? BigInt(Math.floor(ctr))
        : prevCtr !== undefined
          ? prevCtr + 1n
          : 0n;
    if (prevCtr === undefined || useCtr > prevCtr) {
      this.outboundCounters.set(outKey, useCtr);
    }
    const { key, salt } = await this.keysFor(epoch, leaf);
    const kid = composeMlsKid(leaf, epoch);
    const hdr = encodeRfc9605Header(kid, useCtr);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: bs(SFrameKeyRing.nonce(salt, useCtr)), additionalData: bs(hdr) },
        key,
        bs(payload),
      ),
    );
    return concatBytes(hdr, ct);
  }

  private resolveEpochForLow8(epochLow8: number): number | null {
    this.pruneExpired();
    for (const e of [...this.bases.keys()].sort((a, b) => b - a)) {
      if ((e & 0xff) === epochLow8) return e;
    }
    return null;
  }

  async decrypt(frame: Uint8Array): Promise<{ epoch: number; leaf: number; ctr: number; payload: Uint8Array }> {
    const { kid, ctr, headerLen } = decodeRfc9605Header(frame);
    if (frame.length < headerLen + SFRAME_TAG_BYTES) {
      throw new Error('SFrame too short');
    }
    const { senderLeaf: leaf, epochLow8 } = decomposeMlsKid(kid);
    const epoch = this.resolveEpochForLow8(epochLow8);
    if (epoch === null) {
      throw new SFrameEpochEvicted(epochLow8);
    }
    const winKey = `${epoch}:${leaf}`;
    let win = this.replayWindows.get(winKey);
    if (!win) {
      win = new SFrameReplayWindow();
      this.replayWindows.set(winKey, win);
    }
    win.check(ctr);
    const { key, salt } = await this.keysFor(epoch, leaf);
    const hdr = frame.subarray(0, headerLen);
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bs(SFrameKeyRing.nonce(salt, ctr)),
        additionalData: bs(hdr),
      },
      key,
      bs(frame.subarray(headerLen)),
    );
    win.recordAuthenticated(ctr);
    return { epoch, leaf, ctr: Number(ctr), payload: new Uint8Array(pt) };
  }
}

/* --------------------------------------------------------------------------
   Media packet plaintext (inside SFrame): [type u8][handle_len u8][handle][body]
   -------------------------------------------------------------------------- */

export const MEDIA_TYPE = { VOICE: 1, SCREEN_THUMB: 2, SCREEN_STOP: 3 } as const;

export function buildMediaPacket(type: number, handle: string, body: Uint8Array): Uint8Array {
  const h = utf8(handle).subarray(0, 32);
  return concatBytes(new Uint8Array([type, h.length]), h, body);
}

export function parseMediaPacket(plain: Uint8Array): { type: number; handle: string; body: Uint8Array } {
  const hl = plain[1];
  return { type: plain[0], handle: fromUtf8(plain.subarray(2, 2 + hl)), body: plain.subarray(2 + hl) };
}

/* --------------------------------------------------------------------------
   G.711 µ-law + level byte codecs
   -------------------------------------------------------------------------- */

export function linearToMuLaw(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > 32635) s = 32635;
  s += 0x84;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) {
    /* find segment */
  }
  const mant = (s >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}

export function muLawToLinear(u8: number): number {
  const u = ~u8 & 0xff;
  const sign = u & 0x80;
  const exp = (u >> 4) & 7;
  const mant = u & 0x0f;
  const s = (((mant << 3) + 0x84) << exp) - 0x84;
  return sign ? -s : s;
}

export function levelToByte(linear: number): number {
  const db = 20 * Math.log10(Math.max(linear, 1e-5));
  return Math.max(0, Math.min(255, Math.round(((db + 60) / 60) * 255)));
}

export function byteToLevel(b: number): number {
  return Math.pow(10, ((b / 255) * 60 - 60) / 20);
}

/* --------------------------------------------------------------------------
   Voice engine (48 kHz AudioWorklet + RNNoise-class gate + per-sample AGC + VU)
   -------------------------------------------------------------------------- */

export interface VoiceMeter {
  rmsL: number;
  rmsR: number;
  peakL: number;
  peakR: number;
  gateOpen: boolean;
  gainDb: number;
}

export interface VoiceEngineEvents {
  onMeter: (m: VoiceMeter) => void;
  /**
   * HTTP/DataChannel SFrame FALLBACK lane only (WebRTC P2P voice uses `getProcessedAudioStream()`).
   * Batched body every 120 ms (~8/sec, never 50/sec):
   *   [seq u32][rmsL u8][rmsR u8][peak u8][flags u8][6 x 320 B = 1920 B µ-law @16 kHz]
   */
  onFrame: (body: Uint8Array) => void | Promise<unknown>;
}

export interface VoiceStartOptions {
  deviceId?: string;
  inputGainPct?: number;
  speakerDeviceId?: string;
  rnnoiseEnabled?: boolean;
  aecEnabled?: boolean;
  agcEnabled?: boolean;
  muted?: boolean;
  allowSyntheticFallback?: boolean;
}

export interface RemoteVoicePlayerOptions {
  outputVolumePct?: number;
  speakerDeviceId?: string;
  onPeerLevel?: (handle: string, rms: number, peak: number) => void;
}

type AudioContextWithSinkId = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type MediaElementWithSinkId = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type PumpedMediaStream = MediaStream & {
  __nt98WebAudioPumped?: boolean;
  __nt98WebAudioCtxRunning?: boolean;
};

function clampPct(val: number): number {
  if (!Number.isFinite(val)) return 100;
  return Math.max(0, Math.min(200, val));
}

async function resumeAudioContextNonBlocking(ctx: AudioContext, maxWaitMs = 220): Promise<void> {
  if (ctx.state === 'running') return;
  await Promise.race([
    ctx.resume().catch(() => undefined),
    new Promise<void>((resolve) => globalThis.setTimeout(resolve, maxWaitMs)),
  ]);
}

function createAudioContext48kOrDefault(): AudioContext {
  if (typeof globalThis === 'undefined') throw new Error('WebAudio unavailable');
  const g = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) throw new Error('WebAudio unavailable');
  try {
    return new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
  } catch {
    return new Ctor();
  }
}

/* --------------------------------------------------------------------------
   Single-Owner Reactive WebAudio Stream Pump Registry (Fixes B1 & B2)
   - Reports a MediaStream as WebAudio-pumped ONLY while its owning
     RemoteVoicePlayer AudioContext is actively in `state === 'running'`.
   - Notifies `RemoteVoiceAudioSinks` reactively on attach/detach/statechange.
   -------------------------------------------------------------------------- */

const activelyRunningWebAudioStreams = new Set<MediaStream>();
const webAudioPumpListeners = new Set<() => void>();

function notifyWebAudioPumpListeners(): void {
  for (const fn of [...webAudioPumpListeners]) {
    try {
      fn();
    } catch {
      /* listener errors must not break audio routing */
    }
  }
}

export function setStreamWebAudioPumpRunning(stream: MediaStream | null | undefined, running: boolean): void {
  if (!stream) return;
  const tagged = stream as PumpedMediaStream;
  const wasRunning = activelyRunningWebAudioStreams.has(stream);
  if (running) {
    activelyRunningWebAudioStreams.add(stream);
    tagged.__nt98WebAudioPumped = true;
    tagged.__nt98WebAudioCtxRunning = true;
  } else {
    activelyRunningWebAudioStreams.delete(stream);
    tagged.__nt98WebAudioPumped = false;
    tagged.__nt98WebAudioCtxRunning = false;
  }
  if (wasRunning !== running) {
    notifyWebAudioPumpListeners();
  }
}

export function isStreamActivelyPumpedByWebAudio(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  if (activelyRunningWebAudioStreams.has(stream)) return true;
  const tagged = stream as PumpedMediaStream & { __nt98WebAudioAttached?: boolean };
  if (tagged.__nt98WebAudioCtxRunning === false) return false;
  return Boolean(tagged.__nt98WebAudioPumped || tagged.__nt98WebAudioAttached);
}

export function subscribeWebAudioPumpRegistry(listener: () => void): () => void {
  webAudioPumpListeners.add(listener);
  return () => {
    webAudioPumpListeners.delete(listener);
  };
}

/* --------------------------------------------------------------------------
   Per-Peer 0..200% Volume & Local Mute (`nt98.peer_audio.v1` + CustomEvent)
   -------------------------------------------------------------------------- */

export const PEER_AUDIO_STORAGE_KEY = 'nt98.peer_audio.v1';
export const PEER_AUDIO_UPDATE_EVENT = 'nt98:peer-audio-update';

export interface PeerAudioPreference {
  volumePct: number;
  muted: boolean;
}

type RawPeerAudioMap = Record<string, { volumePct?: number; muted?: boolean }>;

const peerAudioListeners = new Set<(handle?: string) => void>();
let dispatchingPeerAudioEvent = false;

export function normalizePeerHandleKey(handle: string): string {
  return String(handle ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

export function loadPeerAudioPrefs(): RawPeerAudioMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(PEER_AUDIO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RawPeerAudioMap;
    }
  } catch {
    /* ignore malformed or restricted storage */
  }
  return {};
}

const inMemoryPeerAudioPrefs = new Map<string, PeerAudioPreference>();

function hydratePeerAudioCacheFromStorage(): void {
  if (typeof localStorage !== 'undefined') {
    inMemoryPeerAudioPrefs.clear();
  }
  const stored = loadPeerAudioPrefs();
  for (const [rawKey, val] of Object.entries(stored)) {
    const key = normalizePeerHandleKey(rawKey);
    if (!key || !val || typeof val !== 'object') continue;
    inMemoryPeerAudioPrefs.set(key, {
      volumePct: Math.round(clampPct(typeof val.volumePct === 'number' ? val.volumePct : 100)),
      muted: Boolean(val.muted),
    });
  }
}

export function getPeerAudioGainSpec(handle: string): PeerAudioPreference {
  const key = normalizePeerHandleKey(handle);
  if (!key) return { volumePct: 100, muted: false };
  if (typeof localStorage !== 'undefined') {
    const stored = loadPeerAudioPrefs();
    const rawHit = stored[key] ?? stored[handle] ?? stored[`@${key}`];
    if (rawHit && typeof rawHit === 'object') {
      const resolved: PeerAudioPreference = {
        volumePct: Math.round(clampPct(typeof rawHit.volumePct === 'number' ? rawHit.volumePct : 100)),
        muted: Boolean(rawHit.muted),
      };
      inMemoryPeerAudioPrefs.set(key, resolved);
      return resolved;
    }
    inMemoryPeerAudioPrefs.delete(key);
    return { volumePct: 100, muted: false };
  }
  return inMemoryPeerAudioPrefs.get(key) ?? { volumePct: 100, muted: false };
}

function notifyPeerAudioListeners(handle?: string): void {
  for (const fn of [...peerAudioListeners]) {
    try {
      fn(handle);
    } catch {
      /* ignore */
    }
  }
}

export function setPeerAudioGain(handle: string, volumePct: number, muted?: boolean): PeerAudioPreference {
  const key = normalizePeerHandleKey(handle);
  if (!key) return { volumePct: 100, muted: false };
  const prev = getPeerAudioGainSpec(key);
  const next: PeerAudioPreference = {
    volumePct: Math.round(clampPct(volumePct)),
    muted: typeof muted === 'boolean' ? muted : prev.muted,
  };
  inMemoryPeerAudioPrefs.set(key, next);
  if (typeof localStorage !== 'undefined') {
    try {
      const map = loadPeerAudioPrefs();
      map[key] = { volumePct: next.volumePct, muted: next.muted };
      localStorage.setItem(PEER_AUDIO_STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* ignore private-mode storage errors */
    }
  }
  notifyPeerAudioListeners(key);
  if (!dispatchingPeerAudioEvent && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
    if (typeof Ctor === 'function') {
      dispatchingPeerAudioEvent = true;
      try {
        window.dispatchEvent(
          new Ctor(PEER_AUDIO_UPDATE_EVENT, {
            detail: { handle: key, volumePct: next.volumePct, muted: next.muted },
          }),
        );
      } finally {
        dispatchingPeerAudioEvent = false;
      }
    }
  }
  return next;
}

export function subscribePeerAudioPrefs(listener: (handle?: string) => void): () => void {
  ensureGlobalAudioUxListeners();
  peerAudioListeners.add(listener);
  return () => {
    peerAudioListeners.delete(listener);
  };
}

/* --------------------------------------------------------------------------
   Push-to-Talk (200ms Release Hold) + Retro Early-2000s WebAudio Sound Cues
   (`nt98.voice_ux.v1`, `'nt98:voice-ux-update'`, `'nt98:play-sound-cue'`)
   -------------------------------------------------------------------------- */

export const VOICE_UX_STORAGE_KEY = 'nt98.voice_ux.v1';
export const VOICE_UX_UPDATE_EVENT = 'nt98:voice-ux-update';
export const PLAY_SOUND_CUE_EVENT = 'nt98:play-sound-cue';
export const DEFAULT_PTT_RELEASE_DELAY_MS = 200;

export interface VoiceUxPreferences {
  inputMode: 'vad' | 'ptt';
  pttEnabled: boolean;
  pttKey: string;
  pttKeyCode: string;
  pttReleaseDelayMs: number;
  retroCuesEnabled: boolean;
  cueJoin: boolean;
  cueLeave: boolean;
  cueMute: boolean;
}

export type RetroSoundCueKind = 'join' | 'leave' | 'mute' | 'unmute' | 'deafen' | 'undeafen';

const DEFAULT_VOICE_UX_PREFS: VoiceUxPreferences = {
  inputMode: 'vad',
  pttEnabled: false,
  pttKey: 'KeyV',
  pttKeyCode: 'KeyV',
  pttReleaseDelayMs: DEFAULT_PTT_RELEASE_DELAY_MS,
  retroCuesEnabled: true,
  cueJoin: true,
  cueLeave: true,
  cueMute: true,
};

let cachedVoiceUxPrefs: VoiceUxPreferences = { ...DEFAULT_VOICE_UX_PREFS };
const voiceUxListeners = new Set<(prefs: VoiceUxPreferences) => void>();
let dispatchingVoiceUxEvent = false;

function loadRawVoiceUxObject(): Record<string, unknown> {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(VOICE_UX_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return {};
}

function mergeVoiceUxPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...patch };
  if ('pttEnabled' in patch && !('inputMode' in patch)) {
    merged.inputMode = patch.pttEnabled ? 'ptt' : 'vad';
  } else if ('inputMode' in patch && !('pttEnabled' in patch)) {
    merged.pttEnabled = patch.inputMode === 'ptt';
  }
  if ('pttKey' in patch && !('pttKeyCode' in patch) && typeof patch.pttKey === 'string') {
    merged.pttKeyCode = patch.pttKey;
  } else if ('pttKeyCode' in patch && !('pttKey' in patch) && typeof patch.pttKeyCode === 'string') {
    merged.pttKey = patch.pttKeyCode;
  }
  if (('cueJoin' in patch || 'cueLeave' in patch || 'cueMute' in patch) && !('retroCuesEnabled' in patch)) {
    const cj = typeof merged.cueJoin === 'boolean' ? merged.cueJoin : true;
    const cl = typeof merged.cueLeave === 'boolean' ? merged.cueLeave : true;
    const cm = typeof merged.cueMute === 'boolean' ? merged.cueMute : true;
    merged.retroCuesEnabled = Boolean(cj || cl || cm);
  }
  return merged;
}

function normalizeVoiceUxPrefs(raw: Record<string, unknown> | null | undefined): VoiceUxPreferences {
  const src = raw ?? {};
  const pttEnabled =
    typeof src.pttEnabled === 'boolean'
      ? src.pttEnabled
      : src.inputMode === 'ptt'
        ? true
        : src.inputMode === 'vad'
          ? false
          : DEFAULT_VOICE_UX_PREFS.pttEnabled;
  const inputMode: 'vad' | 'ptt' = pttEnabled ? 'ptt' : 'vad';
  const rawKey =
    typeof src.pttKey === 'string' && src.pttKey.trim().length > 0
      ? src.pttKey.trim()
      : typeof src.pttKeyCode === 'string' && src.pttKeyCode.trim().length > 0
        ? src.pttKeyCode.trim()
        : DEFAULT_VOICE_UX_PREFS.pttKey;
  const rawDelay = typeof src.pttReleaseDelayMs === 'number' ? src.pttReleaseDelayMs : DEFAULT_PTT_RELEASE_DELAY_MS;
  const pttReleaseDelayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(2000, Math.round(rawDelay))) : 200;
  const cueJoin = typeof src.cueJoin === 'boolean' ? src.cueJoin : true;
  const cueLeave = typeof src.cueLeave === 'boolean' ? src.cueLeave : true;
  const cueMute = typeof src.cueMute === 'boolean' ? src.cueMute : true;
  const retroCuesEnabled =
    typeof src.retroCuesEnabled === 'boolean' ? src.retroCuesEnabled : Boolean(cueJoin || cueLeave || cueMute);
  return {
    inputMode,
    pttEnabled,
    pttKey: rawKey,
    pttKeyCode: rawKey,
    pttReleaseDelayMs,
    retroCuesEnabled,
    cueJoin,
    cueLeave,
    cueMute,
  };
}

export function loadVoiceUxPreferences(): VoiceUxPreferences {
  if (typeof localStorage !== 'undefined') {
    const parsed = loadRawVoiceUxObject();
    if (Object.keys(parsed).length > 0) {
      cachedVoiceUxPrefs = normalizeVoiceUxPrefs(parsed);
      return { ...cachedVoiceUxPrefs };
    }
  }
  return { ...cachedVoiceUxPrefs };
}

export function setVoiceUxPreferences(
  patch: Partial<VoiceUxPreferences> & Record<string, unknown>,
): VoiceUxPreferences {
  const rawStored = loadRawVoiceUxObject();
  const current = loadVoiceUxPreferences();
  const mergedRaw = mergeVoiceUxPatch({ ...rawStored, ...current }, patch as Record<string, unknown>);
  const next = normalizeVoiceUxPrefs(mergedRaw);
  cachedVoiceUxPrefs = next;
  const persistedPayload: Record<string, unknown> = { ...rawStored, ...mergedRaw, ...next };
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(VOICE_UX_STORAGE_KEY, JSON.stringify(persistedPayload));
    } catch {
      /* ignore */
    }
  }
  for (const fn of [...voiceUxListeners]) {
    try {
      fn(next);
    } catch {
      /* ignore */
    }
  }
  if (!dispatchingVoiceUxEvent && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
    if (typeof Ctor === 'function') {
      dispatchingVoiceUxEvent = true;
      try {
        window.dispatchEvent(new Ctor(VOICE_UX_UPDATE_EVENT, { detail: persistedPayload }));
      } finally {
        dispatchingVoiceUxEvent = false;
      }
    }
  }
  return { ...next };
}

export function subscribeVoiceUxPreferences(listener: (prefs: VoiceUxPreferences) => void): () => void {
  ensureGlobalAudioUxListeners();
  voiceUxListeners.add(listener);
  return () => {
    voiceUxListeners.delete(listener);
  };
}

export function matchesPttKeyEvent(
  ev: { code?: string; key?: string },
  configuredKey: string,
): boolean {
  const target = String(configuredKey ?? '').trim();
  if (!target) return false;
  const code = String(ev.code ?? '').trim();
  const key = String(ev.key ?? '');
  if (code && code.toLowerCase() === target.toLowerCase()) return true;
  if (target.toLowerCase() === 'space' && (code === 'Space' || key === ' ')) return true;
  if (key && key.toLowerCase() === target.toLowerCase()) return true;
  if (target.length === 1 && code.toLowerCase() === `key${target.toLowerCase()}`) return true;
  return false;
}

function isEditableEventTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; getAttribute?: (k: string) => string | null };
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true') return true;
  const tag = String(el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

interface CueToneStep {
  freq: number;
  offsetSec: number;
  durSec: number;
  pan: number;
  wave: OscillatorType;
}

const RETRO_CUE_PATTERNS: Record<RetroSoundCueKind, ReadonlyArray<CueToneStep>> = {
  join: [
    { freq: 523.25, offsetSec: 0, durSec: 0.085, pan: -0.15, wave: 'triangle' },
    { freq: 783.99, offsetSec: 0.075, durSec: 0.13, pan: 0.15, wave: 'triangle' },
  ],
  leave: [
    { freq: 783.99, offsetSec: 0, durSec: 0.085, pan: 0.15, wave: 'triangle' },
    { freq: 523.25, offsetSec: 0.075, durSec: 0.14, pan: -0.15, wave: 'triangle' },
  ],
  mute: [
    { freq: 440.0, offsetSec: 0, durSec: 0.055, pan: 0, wave: 'sine' },
    { freq: 329.63, offsetSec: 0.05, durSec: 0.075, pan: 0, wave: 'sine' },
  ],
  unmute: [
    { freq: 329.63, offsetSec: 0, durSec: 0.055, pan: 0, wave: 'sine' },
    { freq: 493.88, offsetSec: 0.05, durSec: 0.08, pan: 0, wave: 'sine' },
  ],
  deafen: [
    { freq: 587.33, offsetSec: 0, durSec: 0.055, pan: 0.1, wave: 'triangle' },
    { freq: 440.0, offsetSec: 0.05, durSec: 0.055, pan: 0, wave: 'triangle' },
    { freq: 293.66, offsetSec: 0.1, durSec: 0.095, pan: -0.1, wave: 'triangle' },
  ],
  undeafen: [
    { freq: 293.66, offsetSec: 0, durSec: 0.055, pan: -0.1, wave: 'triangle' },
    { freq: 440.0, offsetSec: 0.05, durSec: 0.055, pan: 0, wave: 'triangle' },
    { freq: 587.33, offsetSec: 0.1, durSec: 0.095, pan: 0.1, wave: 'triangle' },
  ],
};

const lastCuePlayedAtMs = new Map<RetroSoundCueKind, number>();

export function isValidRetroSoundCue(val: unknown): val is RetroSoundCueKind {
  return (
    val === 'join' ||
    val === 'leave' ||
    val === 'mute' ||
    val === 'unmute' ||
    val === 'deafen' ||
    val === 'undeafen'
  );
}

/**
 * Plays a crisp, zero-asset early-2000s WebAudio console cue (`join`, `leave`,
 * `mute`, `unmute`, `deafen`, `undeafen`) when `retroCuesEnabled !== false`.
 */
export async function playRetroSoundCue(
  cue: RetroSoundCueKind,
  opts?: { force?: boolean; ctx?: AudioContext | null; volumePct?: number },
): Promise<boolean> {
  if (!isValidRetroSoundCue(cue)) return false;
  const prefs = loadVoiceUxPreferences();
  if (!opts?.force) {
    if (prefs.retroCuesEnabled === false) return false;
    if (cue === 'join' && prefs.cueJoin === false) return false;
    if (cue === 'leave' && prefs.cueLeave === false) return false;
    if ((cue === 'mute' || cue === 'unmute' || cue === 'deafen' || cue === 'undeafen') && prefs.cueMute === false) {
      return false;
    }
  }

  const nowMs = Date.now();
  const prevMs = lastCuePlayedAtMs.get(cue) ?? 0;
  if (!opts?.force && !opts?.ctx && nowMs - prevMs < 80) return false;
  lastCuePlayedAtMs.set(cue, nowMs);

  let ctx: AudioContext | null = opts?.ctx ?? null;
  let ownsCtx = false;
  if (!ctx) {
    try {
      ctx = createAudioContext48kOrDefault();
      ownsCtx = true;
    } catch {
      return false;
    }
  }
  await resumeAudioContextNonBlocking(ctx);

  const steps = RETRO_CUE_PATTERNS[cue];
  const master = ctx.createGain();
  master.gain.value = (clampPct(opts?.volumePct ?? 100) / 100) * 0.16;
  master.connect(ctx.destination);

  const t0 = ctx.currentTime + 0.005;
  let maxEndSec = t0;
  for (const step of steps) {
    const startSec = t0 + step.offsetSec;
    const endSec = startSec + step.durSec;
    if (endSec > maxEndSec) maxEndSec = endSec;
    const osc = ctx.createOscillator();
    osc.type = step.wave;
    osc.frequency.setValueAtTime(step.freq, startSec);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, startSec);
    env.gain.linearRampToValueAtTime(1.0, startSec + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, endSec);

    osc.connect(env);
    if (typeof ctx.createStereoPanner === 'function' && step.pan !== 0) {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(step.pan, startSec);
      env.connect(panner);
      panner.connect(master);
    } else {
      env.connect(master);
    }
    osc.start(startSec);
    osc.stop(endSec + 0.015);
  }

  if (ownsCtx) {
    const closeDelayMs = Math.max(120, Math.ceil((maxEndSec - ctx.currentTime + 0.08) * 1000));
    const timer = globalThis.setTimeout(() => {
      try {
        master.disconnect();
      } catch {
        /* ignore */
      }
      void ctx?.close().catch(() => undefined);
    }, closeDelayMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
  }
  return true;
}

let installedGlobalAudioUxWindow: unknown = null;

export function installVoiceUxEventBridge(): void {
  ensureGlobalAudioUxListeners();
}

function ensureGlobalAudioUxListeners(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  if (installedGlobalAudioUxWindow === window) return;
  installedGlobalAudioUxWindow = window;
  hydratePeerAudioCacheFromStorage();
  loadVoiceUxPreferences();

  window.addEventListener(PEER_AUDIO_UPDATE_EVENT, (ev: Event) => {
    if (dispatchingPeerAudioEvent) return;
    const detail = (ev as CustomEvent<Record<string, unknown>>)?.detail;
    if (detail && typeof detail === 'object' && typeof detail.handle === 'string') {
      const key = normalizePeerHandleKey(detail.handle);
      if (key) {
        const cur = inMemoryPeerAudioPrefs.get(key) ?? getPeerAudioGainSpec(key);
        const nextSpec: PeerAudioPreference = {
          volumePct:
            typeof detail.volumePct === 'number' ? Math.round(clampPct(detail.volumePct)) : cur.volumePct,
          muted: typeof detail.muted === 'boolean' ? detail.muted : cur.muted,
        };
        if (nextSpec.volumePct === 100 && !nextSpec.muted) {
          inMemoryPeerAudioPrefs.delete(key);
        } else {
          inMemoryPeerAudioPrefs.set(key, nextSpec);
        }
        if (typeof localStorage !== 'undefined') {
          try {
            const map = loadPeerAudioPrefs();
            if (nextSpec.volumePct === 100 && !nextSpec.muted) {
              delete map[key];
            } else {
              map[key] = { volumePct: nextSpec.volumePct, muted: nextSpec.muted };
            }
            localStorage.setItem(PEER_AUDIO_STORAGE_KEY, JSON.stringify(map));
          } catch {
            /* ignore */
          }
        }
        notifyPeerAudioListeners(key);
        return;
      }
    }
    hydratePeerAudioCacheFromStorage();
    notifyPeerAudioListeners();
  });

  window.addEventListener(VOICE_UX_UPDATE_EVENT, (ev: Event) => {
    if (dispatchingVoiceUxEvent) return;
    const detail = (ev as CustomEvent<Record<string, unknown>>)?.detail;
    if (detail && typeof detail === 'object') {
      const merged = mergeVoiceUxPatch({ ...loadRawVoiceUxObject(), ...loadVoiceUxPreferences() }, detail);
      cachedVoiceUxPrefs = normalizeVoiceUxPrefs(merged);
    } else {
      loadVoiceUxPreferences();
    }
    for (const fn of [...voiceUxListeners]) {
      try {
        fn({ ...cachedVoiceUxPrefs });
      } catch {
        /* ignore */
      }
    }
  });

  window.addEventListener(PLAY_SOUND_CUE_EVENT, (ev: Event) => {
    const rawDetail = (ev as CustomEvent<unknown>)?.detail;
    let candidate: unknown = rawDetail;
    if (rawDetail && typeof rawDetail === 'object') {
      const obj = rawDetail as Record<string, unknown>;
      candidate = obj.cue ?? obj.kind ?? obj.type ?? obj.sound;
    }
    const cueStr = typeof candidate === 'string' ? candidate.trim().toLowerCase() : '';
    if (isValidRetroSoundCue(cueStr)) {
      void playRetroSoundCue(cueStr);
    }
  });
}

if (typeof window !== 'undefined') {
  ensureGlobalAudioUxListeners();
}

const FRAME_SAMPLES = 960; // 20 ms @ 48 kHz
const MULAW_FRAME_BYTES = 320; // 20 ms @ 16 kHz
const MAX_AGC_LINEAR_GAIN = 3.9810717; // +12.0 dB max boost (never over-amplifies room floor)
const MIN_AGC_LINEAR_GAIN = 0.5; // -6.0 dB ceiling attenuation

/** Relay-fallback voice batching: 6 x 20 ms = 120 ms per publish (~8/sec max). */
export const VOICE_FALLBACK_BATCH_MS = 120;
export const VOICE_FALLBACK_BATCH_FRAMES = VOICE_FALLBACK_BATCH_MS / 20;
/** Remote fallback playback: hard cap on scheduled lead time (latency can NEVER exceed 220 ms). */
export const REMOTE_VOICE_MAX_LEAD_S = 0.22;
export const REMOTE_VOICE_RESYNC_LEAD_S = 0.04;
export const REMOTE_VOICE_PRIME_LEAD_S = 0.08;

const WORKLET_PROCESSOR_NAME = 'nt98-voice-dsp-worklet';
const registeredWorkletContexts = new WeakSet<AudioContext>();

const VOICE_WORKLET_SOURCE = `
class Nt98VoiceDspWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.rnnoiseEnabled = opts.rnnoiseEnabled !== false;
    this.agcEnabled = opts.agcEnabled !== false;
    this.suppressFallback = Boolean(opts.suppressFallback);
    this.sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    this.atk = 1 - Math.exp(-1 / (this.sr * 0.003));
    this.rel = 1 - Math.exp(-1 / (this.sr * 0.05));
    this.agcDown = 1 - Math.exp(-1 / (this.sr * 0.015));
    this.agcUp = 1 - Math.exp(-1 / (this.sr * 0.18));
    this.env = 0;
    this.holdLeft = 0;
    this.gateOpen = false;
    this.gateGain = 0;
    this.agcGain = 1;
    this.accL = new Float32Array(960);
    this.accR = new Float32Array(960);
    this.accFill = 0;

    this.port.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'opts') {
        if (typeof msg.rnnoiseEnabled === 'boolean') this.rnnoiseEnabled = msg.rnnoiseEnabled;
        if (typeof msg.agcEnabled === 'boolean') {
          this.agcEnabled = msg.agcEnabled;
          if (!this.agcEnabled) this.agcGain = 1;
        }
      } else if (msg.type === 'suppressFallback') {
        this.suppressFallback = Boolean(msg.value);
      }
    };
  }

  static softLimit(x) {
    const a = Math.abs(x);
    if (a <= 0.7) return x;
    const y = 0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3);
    return x < 0 ? -y : y;
  }

  static linearToMuLaw(sample) {
    let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
    const sign = s < 0 ? 0x80 : 0;
    if (sign) s = -s;
    if (s > 32635) s = 32635;
    s += 0x84;
    let exp = 7;
    for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) {}
    const mant = (s >> (exp + 3)) & 0x0f;
    return ~(sign | (exp << 4) | mant) & 0xff;
  }

  emit20msFrame() {
    let sqL = 0;
    let sqR = 0;
    let pkL = 0;
    let pkR = 0;
    for (let i = 0; i < 960; i++) {
      const l = this.accL[i];
      const r = this.accR[i];
      sqL += l * l;
      sqR += r * r;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > pkL) pkL = al;
      if (ar > pkR) pkR = ar;
    }
    const rmsL = Math.sqrt(sqL / 960);
    const rmsR = Math.sqrt(sqR / 960);
    const gainDb = 20 * Math.log10(Math.max(this.agcEnabled ? this.agcGain : 1, 1e-4));

    if (this.suppressFallback) {
      this.port.postMessage({
        type: 'frame',
        rmsL,
        rmsR,
        peakL: pkL,
        peakR: pkR,
        gateOpen: this.gateOpen,
        gainDb,
        sqL,
        sqR,
        mulaw: null,
      });
      return;
    }

    const mulaw = new Uint8Array(320);
    for (let i = 0; i < 320; i++) {
      const j = i * 3;
      const m =
        (this.accL[j] + this.accR[j] + this.accL[j + 1] + this.accR[j + 1] + this.accL[j + 2] + this.accR[j + 2]) / 6;
      mulaw[i] = Nt98VoiceDspWorklet.linearToMuLaw(m * 32767);
    }
    this.port.postMessage(
      {
        type: 'frame',
        rmsL,
        rmsR,
        peakL: pkL,
        peakR: pkR,
        gateOpen: this.gateOpen,
        gainDb,
        sqL,
        sqR,
        mulaw,
      },
      [mulaw.buffer],
    );
  }

  process(inputs, outputs) {
    const inp = inputs[0];
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];
    const n = outL.length;
    const inL = inp && inp.length > 0 && inp[0] ? inp[0] : null;
    const inR = inp && inp.length > 1 && inp[1] ? inp[1] : inL;

    const openThr = 0.0032; // ~ -50 dBFS
    const closeThr = 0.0016; // ~ -56 dBFS
    const agcFreezeThr = openThr * 2; // freeze AGC below 2 * openThr so noise floor never pumps
    const targetEnv = 0.12;
    const maxGain = ${MAX_AGC_LINEAR_GAIN};
    const minGain = ${MIN_AGC_LINEAR_GAIN};

    for (let i = 0; i < n; i++) {
      const sl = inL ? inL[i] : 0;
      const sr = inR ? inR[i] : sl;
      const m = 0.5 * (Math.abs(sl) + Math.abs(sr));
      this.env += (m > this.env ? this.atk : this.rel) * (m - this.env);

      if (!this.rnnoiseEnabled) {
        this.gateOpen = m > closeThr || this.env > closeThr;
        this.gateGain = 1;
      } else {
        if (this.env > openThr) {
          this.gateOpen = true;
          this.holdLeft = Math.round(0.08 * this.sr);
        } else if (this.env < closeThr) {
          if (this.holdLeft > 0) this.holdLeft--;
          else this.gateOpen = false;
        }
        const target = this.gateOpen ? 1 : 0;
        this.gateGain += (target > this.gateGain ? 0.025 : 0.0008) * (target - this.gateGain);
      }

      if (this.agcEnabled && this.gateOpen && this.env >= agcFreezeThr) {
        const desired = Math.max(minGain, Math.min(maxGain, targetEnv / Math.max(this.env, 1e-4)));
        const coeff = desired < this.agcGain ? this.agcDown : this.agcUp;
        this.agcGain += coeff * (desired - this.agcGain);
      }

      const gain = this.agcEnabled ? this.agcGain : 1;
      const yl = Nt98VoiceDspWorklet.softLimit(sl * this.gateGain * gain);
      const yr = Nt98VoiceDspWorklet.softLimit(sr * this.gateGain * gain);
      outL[i] = yl;
      if (outR !== outL) outR[i] = yr;

      this.accL[this.accFill] = yl;
      this.accR[this.accFill] = yr;
      this.accFill++;
      if (this.accFill === 960) {
        this.emit20msFrame();
        this.accFill = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', Nt98VoiceDspWorklet);
`;

async function ensureVoiceWorkletModule(ctx: AudioContext): Promise<boolean> {
  if (registeredWorkletContexts.has(ctx)) return true;
  if (
    typeof AudioWorkletNode === 'undefined' ||
    !ctx.audioWorklet ||
    typeof ctx.audioWorklet.addModule !== 'function' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const blob = new Blob([VOICE_WORKLET_SOURCE], { type: 'application/javascript' });
  const blobUrl = URL.createObjectURL(blob);
  try {
    await ctx.audioWorklet.addModule(blobUrl);
    registeredWorkletContexts.add(ctx);
    return true;
  } catch {
    return false;
  } finally {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      /* ignore */
    }
  }
}

class VoiceDsp {
  private env = 0;
  private holdLeft = 0;
  private gateOpen = false;
  private gateGain = 0;
  private agcGain = 1;
  private rnnoiseEnabled = true;
  private agcEnabled = true;
  private readonly sr: number;
  private readonly atk: number;
  private readonly rel: number;
  private readonly agcDown: number;
  private readonly agcUp: number;

  constructor(sampleRate: number) {
    this.sr = sampleRate;
    this.atk = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this.rel = 1 - Math.exp(-1 / (sampleRate * 0.05));
    this.agcDown = 1 - Math.exp(-1 / (sampleRate * 0.015));
    this.agcUp = 1 - Math.exp(-1 / (sampleRate * 0.18));
  }

  setOptions(opts: { rnnoiseEnabled?: boolean; agcEnabled?: boolean }): void {
    if (typeof opts.rnnoiseEnabled === 'boolean') this.rnnoiseEnabled = opts.rnnoiseEnabled;
    if (typeof opts.agcEnabled === 'boolean') {
      this.agcEnabled = opts.agcEnabled;
      if (!this.agcEnabled) this.agcGain = 1;
    }
  }

  get isGateOpen(): boolean {
    return this.gateOpen;
  }

  get gainDb(): number {
    return 20 * Math.log10(Math.max(this.agcEnabled ? this.agcGain : 1, 1e-4));
  }

  private static softLimit(x: number): number {
    const a = Math.abs(x);
    if (a <= 0.7) return x;
    const y = 0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3);
    return x < 0 ? -y : y;
  }

  process(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array): void {
    const n = inL.length;
    const openThr = 0.0032; // ≈ -50 dBFS
    const closeThr = 0.0016; // ≈ -56 dBFS
    const agcFreezeThr = openThr * 2; // freeze AGC below 2 * openThr so background noise never pumps
    const targetEnv = 0.12;

    for (let i = 0; i < n; i++) {
      const m = 0.5 * (Math.abs(inL[i]) + Math.abs(inR[i]));
      this.env += (m > this.env ? this.atk : this.rel) * (m - this.env);
      if (!this.rnnoiseEnabled) {
        this.gateOpen = m > closeThr || this.env > closeThr;
        this.gateGain = 1;
      } else {
        if (this.env > openThr) {
          this.gateOpen = true;
          this.holdLeft = Math.round(0.08 * this.sr);
        } else if (this.env < closeThr) {
          if (this.holdLeft > 0) this.holdLeft--;
          else this.gateOpen = false;
        }
        const target = this.gateOpen ? 1 : 0;
        this.gateGain += (target > this.gateGain ? 0.025 : 0.0008) * (target - this.gateGain);
      }

      if (this.agcEnabled && this.gateOpen && this.env >= agcFreezeThr) {
        const desired = Math.max(MIN_AGC_LINEAR_GAIN, Math.min(MAX_AGC_LINEAR_GAIN, targetEnv / Math.max(this.env, 1e-4)));
        const coeff = desired < this.agcGain ? this.agcDown : this.agcUp;
        this.agcGain += coeff * (desired - this.agcGain);
      }

      const gain = this.agcEnabled ? this.agcGain : 1;
      outL[i] = VoiceDsp.softLimit(inL[i] * this.gateGain * gain);
      outR[i] = VoiceDsp.softLimit(inR[i] * this.gateGain * gain);
    }
  }
}

export class VoiceEngine {
  ctx: AudioContext | null = null;
  source: 'MIC' | 'SYNTH' | 'IDLE' = 'IDLE';
  note = '';
  private stream: MediaStream | null = null;
  private sourceNode: AudioNode | null = null;
  private inputGainNode: GainNode | null = null;
  private nodes: AudioNode[] = [];
  private oscs: AudioScheduledSourceNode[] = [];
  private startPromise: Promise<void> | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private proc: ScriptProcessorNode | null = null;
  private sidetoneEnabled = false;
  private sidetoneGain: GainNode | null = null;
  private processedDest: MediaStreamAudioDestinationNode | null = null;
  private suppressRelayFallback = false;
  private fallbackBatch = new Uint8Array(MULAW_FRAME_BYTES * VOICE_FALLBACK_BATCH_FRAMES);
  private fallbackFrames = 0;
  private fallbackSq = [0, 0];
  private fallbackPeak = 0;
  private fallbackGate = false;
  private fallbackInFlight = 0;
  private fallbackDropped = 0;
  private micMuted = false;
  private inputGainPct = 100;
  private deviceId = 'default';
  private speakerDeviceId = 'default';
  private rnnoiseEnabled = true;
  private aecEnabled = true;
  private agcEnabled = true;
  private allowSyntheticFallback = false;
  private dsp: VoiceDsp | null = null;
  private accL = new Float32Array(FRAME_SAMPLES);
  private accR = new Float32Array(FRAME_SAMPLES);
  private accFill = 0;
  private frameSeq = 0;
  private readonly ev: VoiceEngineEvents;
  private unwatchMicRecovery: (() => void) | null = null;
  private unsubVoiceUx: (() => void) | null = null;
  private teardownPttDomListeners: (() => void) | null = null;
  private pttEnabled = false;
  private pttKey = 'KeyV';
  private pttReleaseDelayMs = DEFAULT_PTT_RELEASE_DELAY_MS;
  private pttKeyDown = false;
  private pttTransmitting = false;
  private pttReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ev: VoiceEngineEvents) {
    this.ev = ev;
    this.applyVoiceUxPrefs(loadVoiceUxPreferences());
  }

  private applyVoiceUxPrefs(prefs: VoiceUxPreferences): void {
    const wasPtt = this.pttEnabled;
    this.pttEnabled = Boolean(prefs.pttEnabled);
    this.pttKey = prefs.pttKey || 'KeyV';
    this.pttReleaseDelayMs = prefs.pttReleaseDelayMs;
    if (!this.pttEnabled) {
      this.clearPttReleaseTimer();
      this.pttKeyDown = false;
      this.pttTransmitting = false;
    } else if (!wasPtt && this.pttEnabled) {
      this.pttKeyDown = false;
      this.pttTransmitting = false;
    }
    this.syncInputGain();
  }

  private clearPttReleaseTimer(): void {
    if (this.pttReleaseTimer !== null) {
      globalThis.clearTimeout(this.pttReleaseTimer);
      this.pttReleaseTimer = null;
    }
  }

  /** Programmatic or mobile Push-to-Talk trigger with 200 ms release hold delay. */
  setPttPressed(pressed: boolean): void {
    if (!this.pttEnabled) {
      this.pttKeyDown = false;
      this.pttTransmitting = false;
      this.clearPttReleaseTimer();
      this.syncInputGain();
      return;
    }
    if (pressed) {
      this.clearPttReleaseTimer();
      this.pttKeyDown = true;
      if (!this.pttTransmitting) {
        this.pttTransmitting = true;
        this.syncInputGain();
      }
      return;
    }
    this.pttKeyDown = false;
    this.clearPttReleaseTimer();
    const delay = Math.max(0, this.pttReleaseDelayMs);
    if (delay === 0) {
      this.pttTransmitting = false;
      this.syncInputGain();
      return;
    }
    this.pttReleaseTimer = globalThis.setTimeout(() => {
      this.pttReleaseTimer = null;
      if (!this.pttKeyDown) {
        this.pttTransmitting = false;
        this.syncInputGain();
      }
    }, delay);
    (this.pttReleaseTimer as unknown as { unref?: () => void })?.unref?.();
  }

  isPttTransmitting(): boolean {
    return this.pttEnabled ? !this.micMuted && this.pttTransmitting : !this.micMuted;
  }

  private attachPttListeners(): void {
    this.detachPttListeners();
    this.applyVoiceUxPrefs(loadVoiceUxPreferences());
    this.unsubVoiceUx = subscribeVoiceUxPreferences((prefs) => {
      this.applyVoiceUxPrefs(prefs);
    });
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

    const onKeyDown = (ev: KeyboardEvent) => {
      if (!this.pttEnabled || this.micMuted) return;
      if (!matchesPttKeyEvent(ev, this.pttKey)) return;
      if (!this.pttKeyDown && isEditableEventTarget(ev.target)) return;
      this.setPttPressed(true);
    };

    const onKeyUp = (ev: KeyboardEvent) => {
      if (!this.pttEnabled) return;
      if (!matchesPttKeyEvent(ev, this.pttKey)) return;
      this.setPttPressed(false);
    };

    const onBlur = () => {
      if (this.pttEnabled && (this.pttKeyDown || this.pttTransmitting)) {
        this.setPttPressed(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    this.teardownPttDomListeners = () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }

  private detachPttListeners(): void {
    this.clearPttReleaseTimer();
    this.unsubVoiceUx?.();
    this.unsubVoiceUx = null;
    this.teardownPttDomListeners?.();
    this.teardownPttDomListeners = null;
  }

  get usingWorklet(): boolean {
    return this.workletNode !== null;
  }

  /** Legacy alias of `setSidetone` (v0.3 "monitor" toggle). */
  setMonitor(on: boolean): void {
    this.setSidetone(on);
  }

  /**
   * "Hear Myself": `false` (default) = processed mic NEVER reaches the local output (zero
   * self-echo); `true` = routes the processed 48 kHz mic to the local speaker for testing.
   */
  setSidetone(enabled: boolean): void {
    this.sidetoneEnabled = !!enabled;
    if (this.sidetoneGain && this.ctx) {
      this.sidetoneGain.gain.setTargetAtTime(this.sidetoneEnabled ? 1 : 0, this.ctx.currentTime, 0.01);
    }
  }

  get sidetone(): boolean {
    return this.sidetoneEnabled;
  }

  /**
   * When WebRTC P2P voice is connected (`webrtcPeerMesh.hasConnectedPeer()`), suppress the
   * SFrame relay fallback completely: 0 HTTP voice frames are produced.
   */
  setSuppressRelayFallback(suppress: boolean): void {
    this.suppressRelayFallback = !!suppress;
    if (this.suppressRelayFallback) this.resetFallbackBatch();
    this.syncWorkletFallbackGate();
  }

  private syncWorkletFallbackGate(): void {
    try {
      this.workletNode?.port.postMessage({
        type: 'suppressFallback',
        value: this.suppressRelayFallback || !this.isOutboundMicOpen(),
      });
    } catch {
      /* ignore */
    }
  }

  get relayFallbackSuppressed(): boolean {
    return this.suppressRelayFallback;
  }

  /** Fallback batches dropped (not queued) because the previous send was still in flight. */
  get droppedFallbackBatches(): number {
    return this.fallbackDropped;
  }

  /**
   * Clean, noise-gated 48 kHz processed mic (AudioWorklet 128-sample gate -> +12 dB smooth AGC ->
   * limiter -> MediaStreamAudioDestinationNode) for `WebRtcPeerMesh.setLocalMediaStream('voice', ...)`.
   */
  getProcessedAudioStream(): MediaStream | null {
    return this.processedDest?.stream ?? null;
  }

  setMuted(muted: boolean): void {
    this.micMuted = muted;
    this.syncInputGain();
  }

  setInputGain(inputGainPct: number): void {
    this.inputGainPct = clampPct(inputGainPct);
    this.syncInputGain();
  }

  setDspOptions(opts: { rnnoiseEnabled?: boolean; aecEnabled?: boolean; agcEnabled?: boolean }): void {
    if (typeof opts.rnnoiseEnabled === 'boolean') this.rnnoiseEnabled = opts.rnnoiseEnabled;
    if (typeof opts.aecEnabled === 'boolean') this.aecEnabled = opts.aecEnabled;
    if (typeof opts.agcEnabled === 'boolean') this.agcEnabled = opts.agcEnabled;
    this.dsp?.setOptions({ rnnoiseEnabled: this.rnnoiseEnabled, agcEnabled: this.agcEnabled });
    try {
      this.workletNode?.port.postMessage({
        type: 'opts',
        rnnoiseEnabled: this.rnnoiseEnabled,
        agcEnabled: this.agcEnabled,
      });
    } catch {
      /* ignore */
    }
    if (this.stream) {
      for (const track of this.stream.getAudioTracks()) {
        if (typeof track.applyConstraints === 'function') {
          void track
            .applyConstraints({
              echoCancellation: this.aecEnabled,
              noiseSuppression: this.rnnoiseEnabled,
              autoGainControl: this.agcEnabled,
            })
            .catch(() => undefined);
        }
      }
    }
  }

  private isOutboundMicOpen(): boolean {
    if (this.micMuted) return false;
    if (this.pttEnabled) return this.pttTransmitting;
    return true;
  }

  private syncInputGain(): void {
    const open = this.isOutboundMicOpen();
    if (!open) {
      this.resetFallbackBatch();
    }
    if (this.inputGainNode) {
      this.inputGainNode.gain.value = open ? this.inputGainPct / 100 : 0;
    }
    if (this.processedDest?.stream) {
      for (const tr of this.processedDest.stream.getAudioTracks()) {
        tr.enabled = open;
      }
    }
    this.syncWorkletFallbackGate();
  }

  private isBypassSystemAudioProcessing(): boolean {
    return !this.aecEnabled && !this.rnnoiseEnabled && !this.agcEnabled;
  }

  private applyMicTrackContentHint(stream: MediaStream | null): void {
    const tr = stream?.getAudioTracks?.()[0];
    if (!tr || !('contentHint' in tr)) return;
    try {
      (tr as MediaStreamTrack & { contentHint: string }).contentHint = this.isBypassSystemAudioProcessing()
        ? 'music'
        : 'speech';
    } catch {
      /* ignore read-only track stub */
    }
  }

  private buildMicAudioConstraints(exactDeviceId: boolean): MediaTrackConstraints {
    const bypassRawStudio = this.isBypassSystemAudioProcessing();
    return {
      deviceId: exactDeviceId && this.deviceId && this.deviceId !== 'default' ? { exact: this.deviceId } : undefined,
      channelCount: bypassRawStudio ? { ideal: 2 } : 1,
      echoCancellation: this.aecEnabled,
      noiseSuppression: this.rnnoiseEnabled,
      autoGainControl: this.agcEnabled,
      sampleRate: 48000,
      ...(bypassRawStudio ? ({ latency: { ideal: 0.01 } } as Partial<MediaTrackConstraints>) : {}),
    };
  }

  private armMicAutoRecovery(stream: MediaStream | null): void {
    this.unwatchMicRecovery?.();
    this.unwatchMicRecovery = null;
    const track = stream?.getAudioTracks?.()[0];
    if (!track) return;
    this.unwatchMicRecovery = deviceManager.watchTrackAutoRecovery({
      track,
      kind: 'audioinput',
      preferredDeviceId: this.deviceId,
      buildFallbackConstraints: () => ({
        audio: this.buildMicAudioConstraints(false),
        video: false,
      }),
      onRecovered: (fallbackStream) => {
        if (!this.ctx || !this.inputGainNode) {
          fallbackStream.getTracks().forEach((t) => t.stop());
          return;
        }
        this.deviceId = 'default';
        this.swapLiveMicStream(fallbackStream);
      },
    });
  }

  private swapLiveMicStream(nextStream: MediaStream): void {
    if (!this.ctx || !this.inputGainNode) {
      nextStream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.unwatchMicRecovery?.();
    this.unwatchMicRecovery = null;
    const prevStream = this.stream;
    const prevSource = this.sourceNode;
    for (const o of this.oscs) {
      try {
        o.stop();
      } catch {
        /* already stopped */
      }
    }
    this.oscs = [];
    if (prevSource) {
      try {
        prevSource.disconnect();
      } catch {
        /* ignore */
      }
    }
    prevStream?.getTracks().forEach((t) => t.stop());

    const nextSource = this.ctx.createMediaStreamSource(nextStream);
    nextSource.connect(this.inputGainNode);
    this.stream = nextStream;
    this.applyMicTrackContentHint(nextStream);
    this.sourceNode = nextSource;
    this.nodes = [nextSource, this.inputGainNode];
    this.source = 'MIC';
    this.note = `Mic live @ ${this.ctx.sampleRate} Hz — ${this.workletNode ? 'AudioWorklet 2.67ms' : 'DSP'} gate + AGC`;
    this.armMicAutoRecovery(nextStream);
  }

  async setSpeakerDevice(speakerDeviceId: string): Promise<boolean> {
    this.speakerDeviceId = speakerDeviceId || 'default';
    if (!this.ctx) return true;
    const sinkCtx = this.ctx as AudioContextWithSinkId;
    if (typeof sinkCtx.setSinkId !== 'function') {
      return this.speakerDeviceId === 'default';
    }
    try {
      await sinkCtx.setSinkId(this.speakerDeviceId === 'default' ? '' : this.speakerDeviceId);
      return true;
    } catch {
      return false;
    }
  }

  async setInputDevice(deviceId: string): Promise<boolean> {
    this.deviceId = deviceId || 'default';
    if (!this.ctx || !this.inputGainNode) return true;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false;

    try {
      let nextStream: MediaStream;
      try {
        nextStream = await deviceManager.acquireUserMedia({ audio: this.buildMicAudioConstraints(true) });
      } catch (exactErr) {
        if (this.deviceId !== 'default') {
          nextStream = await deviceManager.acquireUserMedia({ audio: this.buildMicAudioConstraints(false) });
        } else {
          throw exactErr;
        }
      }
      this.swapLiveMicStream(nextStream);
      return true;
    } catch {
      return false;
    }
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 0;
  }

  get state(): string {
    return this.ctx?.state ?? 'closed';
  }

  /** Must run inside a user gesture (JOIN click). */
  async start(opts?: VoiceStartOptions): Promise<void> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    const run = this.startInternal(opts);
    this.startPromise = run;
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(opts?: VoiceStartOptions): Promise<void> {
    if (opts) {
      if (typeof opts.deviceId === 'string') this.deviceId = opts.deviceId || 'default';
      if (typeof opts.inputGainPct === 'number') this.inputGainPct = clampPct(opts.inputGainPct);
      if (typeof opts.speakerDeviceId === 'string') this.speakerDeviceId = opts.speakerDeviceId || 'default';
      if (typeof opts.rnnoiseEnabled === 'boolean') this.rnnoiseEnabled = opts.rnnoiseEnabled;
      if (typeof opts.aecEnabled === 'boolean') this.aecEnabled = opts.aecEnabled;
      if (typeof opts.agcEnabled === 'boolean') this.agcEnabled = opts.agcEnabled;
      if (typeof opts.muted === 'boolean') this.micMuted = opts.muted;
      if (typeof opts.allowSyntheticFallback === 'boolean') {
        this.allowSyntheticFallback = opts.allowSyntheticFallback;
      }
    }
    if (this.ctx) {
      this.syncInputGain();
      this.setDspOptions({
        rnnoiseEnabled: this.rnnoiseEnabled,
        aecEnabled: this.aecEnabled,
        agcEnabled: this.agcEnabled,
      });
      if (opts?.deviceId) await this.setInputDevice(opts.deviceId);
      if (opts?.speakerDeviceId) await this.setSpeakerDevice(opts.speakerDeviceId);
      return;
    }
    if (typeof window === 'undefined') throw new Error('WebAudio unavailable');
    const ctx = createAudioContext48kOrDefault();
    this.ctx = ctx;
    await resumeAudioContextNonBlocking(ctx);
    if (this.speakerDeviceId && this.speakerDeviceId !== 'default') {
      await this.setSpeakerDevice(this.speakerDeviceId);
    }

    let src: AudioNode | null = null;
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia unavailable');
      }
      try {
        this.stream = await deviceManager.acquireUserMedia({ audio: this.buildMicAudioConstraints(true) });
      } catch (exactErr) {
        if (this.deviceId && this.deviceId !== 'default') {
          this.stream = await deviceManager.acquireUserMedia({
            audio: this.buildMicAudioConstraints(false),
          });
        } else {
          throw exactErr;
        }
      }
      src = ctx.createMediaStreamSource(this.stream);
      this.applyMicTrackContentHint(this.stream);
      this.source = 'MIC';
      // WebKit/WKWebView permits AudioContext.resume() once active getUserMedia capture is granted
      if (ctx.state !== 'running') {
        void ctx.resume().catch(() => undefined);
      }
    } catch (e) {
      if (!this.allowSyntheticFallback) {
        this.ctx = null;
        this.source = 'IDLE';
        await ctx.close().catch(() => undefined);
        throw e;
      }
      src = this.buildSynthVoice(ctx);
      this.source = 'SYNTH';
      this.note = `Lab synth fallback (${(e as Error)?.name ?? 'no-mic'}) — 48 kHz test voice`;
    }

    const inputGain = ctx.createGain();
    this.inputGainNode = inputGain;
    this.sourceNode = src;
    this.nodes.push(src, inputGain);
    src.connect(inputGain);

    const sidetone = ctx.createGain();
    sidetone.gain.value = this.sidetoneEnabled ? 1 : 0;
    this.sidetoneGain = sidetone;

    const workletReady = await ensureVoiceWorkletModule(ctx);
    let dspOutputNode: AudioNode | null = null;

    if (workletReady) {
      try {
        const worklet = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: {
            rnnoiseEnabled: this.rnnoiseEnabled,
            agcEnabled: this.agcEnabled,
            suppressFallback: this.suppressRelayFallback,
          },
        });
        worklet.port.onmessage = (ev: MessageEvent<unknown>) => {
          const msg = ev.data as {
            type?: string;
            rmsL?: number;
            rmsR?: number;
            peakL?: number;
            peakR?: number;
            gateOpen?: boolean;
            gainDb?: number;
            sqL?: number;
            sqR?: number;
            mulaw?: Uint8Array | null;
          } | null;
          if (!msg || msg.type !== 'frame') return;
          const rmsL = Number(msg.rmsL ?? 0);
          const rmsR = Number(msg.rmsR ?? 0);
          const peakL = Number(msg.peakL ?? 0);
          const peakR = Number(msg.peakR ?? 0);
          const gateOpen = Boolean(msg.gateOpen);
          const gainDb = Number(msg.gainDb ?? 0);
          this.ev.onMeter({ rmsL, rmsR, peakL, peakR, gateOpen, gainDb });
          if (this.suppressRelayFallback || !msg.mulaw) return;
          this.ingestFallbackMuLawSlice(
            msg.mulaw,
            Number(msg.sqL ?? rmsL * rmsL * FRAME_SAMPLES),
            Number(msg.sqR ?? rmsR * rmsR * FRAME_SAMPLES),
            Math.max(peakL, peakR),
            gateOpen,
          );
        };
        inputGain.connect(worklet);
        this.workletNode = worklet;
        dspOutputNode = worklet;
        if (this.source === 'MIC') {
          this.note = `Mic live @ ${ctx.sampleRate} Hz — AudioWorklet (2.67 ms) gate + AGC`;
        }
      } catch {
        this.workletNode = null;
      }
    }

    if (!dspOutputNode) {
      this.dsp = new VoiceDsp(ctx.sampleRate);
      this.dsp.setOptions({ rnnoiseEnabled: this.rnnoiseEnabled, agcEnabled: this.agcEnabled });
      const proc = ctx.createScriptProcessor(512, 2, 2);
      this.proc = proc;
      const tmpL = new Float32Array(512);
      const tmpR = new Float32Array(512);
      proc.onaudioprocess = (e) => {
        const inp = e.inputBuffer;
        const l = inp.getChannelData(0);
        const r = inp.numberOfChannels > 1 ? inp.getChannelData(1) : l;
        const outL = e.outputBuffer.getChannelData(0);
        const outR = e.outputBuffer.getChannelData(1);
        const n = l.length;
        const dl = n === tmpL.length ? tmpL : new Float32Array(n);
        const dr = n === tmpR.length ? tmpR : new Float32Array(n);
        this.dsp?.process(l, r, dl, dr);
        outL.set(dl);
        outR.set(dr);
        this.accumulate(dl, dr);
      };
      inputGain.connect(proc);
      dspOutputNode = proc;
      if (this.source === 'MIC') {
        this.note = `Mic live @ ${ctx.sampleRate} Hz — RNNoise-class gate + AGC`;
      }
    }

    dspOutputNode.connect(sidetone);
    sidetone.connect(ctx.destination);
    if (typeof ctx.createMediaStreamDestination === 'function') {
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 2;
      dspOutputNode.connect(dest);
      this.processedDest = dest;
    }
    this.attachPttListeners();
    this.syncInputGain();
    if (this.source === 'MIC' && this.stream) {
      this.armMicAutoRecovery(this.stream);
    }
  }

  private ingestFallbackMuLawSlice(
    mulaw: Uint8Array,
    sqL: number,
    sqR: number,
    peak: number,
    gateOpen: boolean,
  ): void {
    if (this.suppressRelayFallback || !this.isOutboundMicOpen() || mulaw.length !== MULAW_FRAME_BYTES) return;
    const off = this.fallbackFrames * MULAW_FRAME_BYTES;
    this.fallbackBatch.set(mulaw, off);
    this.fallbackSq[0] += sqL;
    this.fallbackSq[1] += sqR;
    this.fallbackPeak = Math.max(this.fallbackPeak, peak);
    this.fallbackGate = this.fallbackGate || gateOpen;
    this.fallbackFrames++;
    if (this.fallbackFrames >= VOICE_FALLBACK_BATCH_FRAMES) {
      this.flushFallbackBatch();
    }
  }

  private resetFallbackBatch(): void {
    this.fallbackFrames = 0;
    this.fallbackSq[0] = 0;
    this.fallbackSq[1] = 0;
    this.fallbackPeak = 0;
    this.fallbackGate = false;
  }

  private flushFallbackBatch(): void {
    if (!this.isOutboundMicOpen()) {
      this.resetFallbackBatch();
      return;
    }
    const frames = this.fallbackFrames;
    if (frames === 0) return;
    const n = frames * FRAME_SAMPLES;
    const rmsL = Math.sqrt(this.fallbackSq[0] / n);
    const rmsR = Math.sqrt(this.fallbackSq[1] / n);
    const peak = this.fallbackPeak;
    const gate = this.fallbackGate;
    const mulaw = this.fallbackBatch.slice(0, frames * MULAW_FRAME_BYTES);
    this.resetFallbackBatch();
    if (this.fallbackInFlight >= 1) {
      this.fallbackDropped++; // slow link: drop stale audio, never queue it
      return;
    }
    const body = new Uint8Array(8 + mulaw.length);
    const dv = new DataView(body.buffer);
    dv.setUint32(0, this.frameSeq++ >>> 0, false);
    body[4] = levelToByte(rmsL);
    body[5] = levelToByte(rmsR);
    body[6] = levelToByte(peak);
    body[7] = gate ? 1 : 0;
    body.set(mulaw, 8);
    const ret = this.ev.onFrame(body);
    if (ret && typeof (ret as Promise<unknown>).then === 'function') {
      this.fallbackInFlight++;
      void (ret as Promise<unknown>).then(
        () => {
          this.fallbackInFlight = Math.max(0, this.fallbackInFlight - 1);
        },
        () => {
          this.fallbackInFlight = Math.max(0, this.fallbackInFlight - 1);
        },
      );
    }
  }

  private buildSynthVoice(ctx: AudioContext): AudioNode {
    const out = ctx.createGain();
    out.gain.value = 0.22;
    const pan = ctx.createStereoPanner();
    pan.pan.value = 0;
    const env = ctx.createGain();
    env.gain.value = 0.0;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 2.3;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.5;
    lfo.connect(lfoDepth);
    const bias = ctx.createConstantSource();
    bias.offset.value = 0.5;
    bias.connect(env.gain);
    lfoDepth.connect(env.gain);
    bias.start();
    lfo.start();
    this.oscs.push(bias, lfo);
    const vib = ctx.createOscillator();
    vib.frequency.value = 5.2;
    const vibDepth = ctx.createGain();
    vibDepth.gain.value = 7;
    vib.connect(vibDepth);
    vib.start();
    this.oscs.push(vib);
    for (const [f, type] of [
      [220.0, 'triangle'],
      [261.63, 'sine'],
      [329.63, 'sine'],
      [440.0, 'sine'],
    ] as const) {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = f;
      vibDepth.connect(o.detune);
      const g = ctx.createGain();
      g.gain.value = f === 440 ? 0.2 : 0.5;
      o.connect(g);
      g.connect(env);
      o.start();
      this.oscs.push(o);
    }
    env.connect(pan);
    pan.connect(out);
    return out;
  }

  private accumulate(dl: Float32Array, dr: Float32Array): void {
    let o = 0;
    const n = dl.length;
    while (o < n) {
      const take = Math.min(FRAME_SAMPLES - this.accFill, n - o);
      this.accL.set(dl.subarray(o, o + take), this.accFill);
      this.accR.set(dr.subarray(o, o + take), this.accFill);
      this.accFill += take;
      o += take;
      if (this.accFill === FRAME_SAMPLES) {
        this.emitFrame();
        this.accFill = 0;
      }
    }
  }

  private emitFrame(): void {
    let sqL = 0;
    let sqR = 0;
    let pkL = 0;
    let pkR = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const l = this.accL[i];
      const r = this.accR[i];
      sqL += l * l;
      sqR += r * r;
      pkL = Math.max(pkL, Math.abs(l));
      pkR = Math.max(pkR, Math.abs(r));
    }
    const rmsL = Math.sqrt(sqL / FRAME_SAMPLES);
    const rmsR = Math.sqrt(sqR / FRAME_SAMPLES);
    const gateOpen = this.dsp?.isGateOpen ?? false;
    this.ev.onMeter({ rmsL, rmsR, peakL: pkL, peakR: pkR, gateOpen, gainDb: this.dsp?.gainDb ?? 0 });

    if (this.suppressRelayFallback) return;

    const mulaw = new Uint8Array(MULAW_FRAME_BYTES);
    for (let i = 0; i < MULAW_FRAME_BYTES; i++) {
      const j = i * 3;
      const m =
        (this.accL[j] + this.accR[j] + this.accL[j + 1] + this.accR[j + 1] + this.accL[j + 2] + this.accR[j + 2]) / 6;
      mulaw[i] = linearToMuLaw(m * 32767);
    }
    this.ingestFallbackMuLawSlice(mulaw, sqL, sqR, Math.max(pkL, pkR), gateOpen);
  }

  async stop(): Promise<void> {
    this.detachPttListeners();
    this.unwatchMicRecovery?.();
    this.unwatchMicRecovery = null;
    try {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      }
      if (this.proc) {
        this.proc.onaudioprocess = null;
        this.proc.disconnect();
      }
      for (const o of this.oscs) {
        try {
          o.stop();
        } catch {
          /* already stopped */
        }
      }
      for (const n of this.nodes) n.disconnect();
      this.sidetoneGain?.disconnect();
      this.processedDest?.disconnect();
      this.processedDest?.stream.getTracks().forEach((t) => t.stop());
      this.stream?.getTracks().forEach((t) => t.stop());
      await this.ctx?.close();
    } catch {
      /* ignore teardown races */
    }
    this.ctx = null;
    this.workletNode = null;
    this.proc = null;
    this.dsp = null;
    this.stream = null;
    this.sourceNode = null;
    this.inputGainNode = null;
    this.nodes = [];
    this.oscs = [];
    this.source = 'IDLE';
    this.accFill = 0;
    this.sidetoneGain = null;
    this.processedDest = null;
    this.fallbackInFlight = 0;
    this.resetFallbackBatch();
  }
}

/* --------------------------------------------------------------------------
   Remote voice playback (0..200% WebAudio GainNode boost + 20 Hz VU Analyser)
   -------------------------------------------------------------------------- */

interface AttachedRemoteVoiceEntry {
  stream: MediaStream;
  node: MediaStreamAudioSourceNode;
  peerGain: GainNode;
  analyser: AnalyserNode | null;
  timeBuf: Float32Array<ArrayBuffer> | null;
  el: HTMLAudioElement | null;
  onLevel?: (rms: number, peak: number) => void;
  rms: number;
  peak: number;
}

export class RemoteVoicePlayer {
  private nextAt = new Map<string, number>();
  private lastPacketAt = new Map<string, number>();
  private scheduled = new Map<string, Set<AudioBufferSourceNode>>();
  private remoteStreams = new Map<string, AttachedRemoteVoiceEntry>();
  private peerGains = new Map<string, GainNode>();
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private resyncs = 0;
  private readonly out: GainNode;
  private readonly ctx: AudioContext;
  private readonly onPeerLevel?: (handle: string, rms: number, peak: number) => void;
  private muted = false;
  private outputVolumePct = 100;
  private speakerDeviceId = 'default';
  private routedToDirectDest = true;
  private sinkDest: MediaStreamAudioDestinationNode | null = null;
  private sinkAudioEl: HTMLAudioElement | null = null;
  private unsubPeerAudio: (() => void) | null = null;
  private teardownCtxStateWatcher: (() => void) | null = null;
  private teardownGestureUnlock: (() => void) | null = null;

  constructor(ctx: AudioContext, opts?: RemoteVoicePlayerOptions) {
    this.ctx = ctx;
    this.onPeerLevel = opts?.onPeerLevel;
    this.out = ctx.createGain();
    if (typeof opts?.outputVolumePct === 'number') {
      this.outputVolumePct = clampPct(opts.outputVolumePct);
    }
    this.out.gain.value = this.outputVolumePct / 100;
    this.out.connect(ctx.destination);
    if (opts?.speakerDeviceId && opts.speakerDeviceId !== 'default') {
      void this.setSpeakerDevice(opts.speakerDeviceId);
    }
    this.unsubPeerAudio = subscribePeerAudioPrefs((changedHandle) => {
      if (changedHandle) {
        this.syncSinglePeerGain(changedHandle);
      } else {
        for (const key of this.peerGains.keys()) {
          this.syncSinglePeerGain(key);
        }
      }
    });
    this.installContextStateWatcher();
  }

  private isContextRunning(): boolean {
    return this.ctx.state === 'running';
  }

  private syncAllPumpFlagsWithContextState(): void {
    const running = this.isContextRunning();
    for (const entry of this.remoteStreams.values()) {
      setStreamWebAudioPumpRunning(entry.stream, running);
    }
    const rawState = String(this.ctx.state ?? '');
    if (rawState === 'suspended' || rawState === 'interrupted') {
      this.armGestureUnlock();
    } else if (running) {
      this.teardownGestureUnlock?.();
      this.teardownGestureUnlock = null;
    }
  }

  private armGestureUnlock(): void {
    if (this.teardownGestureUnlock || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const unlock = () => {
      this.teardownGestureUnlock?.();
      this.teardownGestureUnlock = null;
      if (this.ctx.state !== 'closed' && this.ctx.state !== 'running') {
        void this.ctx
          .resume()
          .then(() => this.syncAllPumpFlagsWithContextState())
          .catch(() => undefined);
      }
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    this.teardownGestureUnlock = () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }

  private installContextStateWatcher(): void {
    const onStateChange = () => {
      this.syncAllPumpFlagsWithContextState();
    };
    if (typeof this.ctx.addEventListener === 'function') {
      this.ctx.addEventListener('statechange', onStateChange);
      this.teardownCtxStateWatcher = () => {
        this.ctx.removeEventListener?.('statechange', onStateChange);
      };
    } else {
      const prev = this.ctx.onstatechange;
      this.ctx.onstatechange = (ev) => {
        prev?.call(this.ctx, ev);
        onStateChange();
      };
      this.teardownCtxStateWatcher = () => {
        if (this.ctx.onstatechange) this.ctx.onstatechange = prev ?? null;
      };
    }
    this.syncAllPumpFlagsWithContextState();
  }

  private ensurePeerGainNode(handle: string): GainNode {
    const key = normalizePeerHandleKey(handle) || handle;
    let gain = this.peerGains.get(key);
    if (!gain) {
      gain = this.ctx.createGain();
      gain.connect(this.out);
      this.peerGains.set(key, gain);
    }
    const spec = getPeerAudioGainSpec(key);
    gain.gain.value = spec.muted ? 0 : clampPct(spec.volumePct) / 100;
    return gain;
  }

  private syncSinglePeerGain(handle: string): void {
    const key = normalizePeerHandleKey(handle) || handle;
    const gain = this.peerGains.get(key);
    if (!gain) return;
    const spec = getPeerAudioGainSpec(key);
    gain.gain.value = spec.muted ? 0 : clampPct(spec.volumePct) / 100;
  }

  /** Updates per-peer `0..200%` gain & local mute in `nt98.peer_audio.v1` and immediately applies to the live GainNode. */
  setPeerVolume(handle: string, volumePct: number, muted?: boolean): void {
    const key = normalizePeerHandleKey(handle) || handle;
    setPeerAudioGain(key, volumePct, muted);
    this.syncSinglePeerGain(key);
  }

  getPeerVolume(handle: string): PeerAudioPreference {
    return getPeerAudioGainSpec(handle);
  }

  setOutputVolume(outputVolumePct: number): void {
    this.outputVolumePct = clampPct(outputVolumePct);
    this.out.gain.value = this.muted ? 0 : this.outputVolumePct / 100;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.out.gain.value = this.muted ? 0 : this.outputVolumePct / 100;
  }

  getPeerLevel(handle: string): { rms: number; peak: number } {
    const key = normalizePeerHandleKey(handle) || handle;
    const entry = this.remoteStreams.get(key) ?? this.remoteStreams.get(handle);
    const peerSpec = getPeerAudioGainSpec(key);
    if (!entry || this.muted || peerSpec.muted || peerSpec.volumePct === 0) return { rms: 0, peak: 0 };
    return { rms: entry.rms, peak: entry.peak };
  }

  async setSpeakerDevice(speakerDeviceId: string): Promise<boolean> {
    this.speakerDeviceId = speakerDeviceId || 'default';
    const targetId = this.speakerDeviceId === 'default' ? '' : this.speakerDeviceId;
    const sinkCtx = this.ctx as AudioContextWithSinkId;

    if (typeof sinkCtx.setSinkId === 'function') {
      try {
        await sinkCtx.setSinkId(targetId);
        if (!this.routedToDirectDest) {
          this.teardownSinkElement();
          this.out.connect(this.ctx.destination);
          this.routedToDirectDest = true;
        }
        return true;
      } catch {
        // Fall through to HTMLAudioElement sink routing
      }
    }

    if (targetId === '') {
      if (!this.routedToDirectDest) {
        this.teardownSinkElement();
        this.out.connect(this.ctx.destination);
        this.routedToDirectDest = true;
      }
      return true;
    }

    if (typeof Audio !== 'undefined' && typeof this.ctx.createMediaStreamDestination === 'function') {
      try {
        const dest = this.sinkDest ?? this.ctx.createMediaStreamDestination();
        const audioEl = this.sinkAudioEl ?? new Audio();
        audioEl.autoplay = true;
        (audioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
        audioEl.srcObject = dest.stream;

        const mediaEl = audioEl as MediaElementWithSinkId;
        if (typeof mediaEl.setSinkId !== 'function') {
          if (!this.sinkAudioEl) {
            audioEl.pause();
            audioEl.srcObject = null;
          }
          if (!this.routedToDirectDest) {
            this.teardownSinkElement();
            this.out.connect(this.ctx.destination);
            this.routedToDirectDest = true;
          }
          return false;
        }

        await mediaEl.setSinkId(targetId);
        if (this.routedToDirectDest) {
          try {
            this.out.disconnect(this.ctx.destination);
          } catch {
            this.out.disconnect();
          }
          this.routedToDirectDest = false;
        }
        if (this.sinkDest !== dest) {
          this.sinkDest = dest;
          this.out.connect(dest);
        }
        this.sinkAudioEl = audioEl;
        await audioEl.play().catch(() => undefined);
        return true;
      } catch {
        // Restore direct destination on failure
        this.teardownSinkElement();
        if (!this.routedToDirectDest) {
          this.out.connect(this.ctx.destination);
          this.routedToDirectDest = true;
        }
      }
    }
    return false;
  }

  private teardownSinkElement(): void {
    if (this.sinkAudioEl) {
      this.sinkAudioEl.pause();
      this.sinkAudioEl.srcObject = null;
      this.sinkAudioEl.remove?.();
      this.sinkAudioEl = null;
    }
    if (this.sinkDest) {
      try {
        this.out.disconnect(this.sinkDest);
      } catch {
        /* ignore */
      }
      this.sinkDest = null;
    }
  }

  play(handle: string, mulaw: Uint8Array): void {
    if (this.ctx.state === 'closed') return;
    const key = normalizePeerHandleKey(handle) || handle;
    const rawState = String(this.ctx.state ?? '');
    if (rawState === 'suspended' || rawState === 'interrupted') {
      void this.ctx
        .resume()
        .then(() => this.syncAllPumpFlagsWithContextState())
        .catch(() => this.armGestureUnlock());
    }
    const buf = this.ctx.createBuffer(1, mulaw.length, 16000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < mulaw.length; i++) ch[i] = muLawToLinear(mulaw[i]) / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const peerGain = this.ensurePeerGainNode(key);
    src.connect(peerGain);
    const now = this.ctx.currentTime;
    const prevArrival = this.lastPacketAt.get(key) ?? 0;
    this.lastPacketAt.set(key, now);
    let nextPlayTime = this.nextAt.get(key) ?? 0;
    // Discord-style idleJitterBufferFlush: after >= 650ms of silence, flush any stale queued drift to real-time lead
    if (prevArrival > 0 && now - prevArrival >= 0.65 && nextPlayTime > now + REMOTE_VOICE_PRIME_LEAD_S) {
      this.stopScheduled(key);
      nextPlayTime = now + REMOTE_VOICE_PRIME_LEAD_S;
    }
    if (nextPlayTime < now + 0.02) nextPlayTime = now + REMOTE_VOICE_PRIME_LEAD_S;
    if (nextPlayTime - now > REMOTE_VOICE_MAX_LEAD_S) {
      this.stopScheduled(key);
      nextPlayTime = now + REMOTE_VOICE_RESYNC_LEAD_S;
      this.resyncs++;
    }
    let set = this.scheduled.get(key);
    if (!set) {
      set = new Set();
      this.scheduled.set(key, set);
    }
    const live = set;
    live.add(src);
    src.onended = () => {
      live.delete(src);
    };
    src.start(nextPlayTime);
    this.nextAt.set(key, nextPlayTime + buf.duration);
  }

  /** Number of latency-cap resyncs performed (diagnostics). */
  get latencyResyncs(): number {
    return this.resyncs;
  }

  private stopScheduled(handle: string): void {
    const key = normalizePeerHandleKey(handle) || handle;
    const set = this.scheduled.get(key);
    if (!set) return;
    for (const s of set) {
      try {
        s.onended = null;
        s.stop();
        s.disconnect();
      } catch {
        /* already finished */
      }
    }
    set.clear();
  }

  private ensureMeterLoop(): void {
    if (this.meterTimer !== null || this.remoteStreams.size === 0) return;
    this.meterTimer = globalThis.setInterval(() => {
      if (this.ctx.state === 'closed' || this.remoteStreams.size === 0) {
        this.stopMeterLoop();
        return;
      }
      for (const [handle, entry] of this.remoteStreams.entries()) {
        if (!entry.analyser || !entry.timeBuf) continue;
        entry.analyser.getFloatTimeDomainData(entry.timeBuf);
        let sumSq = 0;
        let peak = 0;
        for (let i = 0; i < entry.timeBuf.length; i++) {
          const s = entry.timeBuf[i];
          sumSq += s * s;
          const a = Math.abs(s);
          if (a > peak) peak = a;
        }
        const rms = this.muted ? 0 : Math.sqrt(sumSq / entry.timeBuf.length);
        const reportedPeak = this.muted ? 0 : peak;
        entry.rms = rms;
        entry.peak = reportedPeak;
        try {
          entry.onLevel?.(rms, reportedPeak);
          this.onPeerLevel?.(handle, rms, reportedPeak);
        } catch {
          /* listener errors must not break meter loop */
        }
      }
    }, 50); // 20 Hz VU meter sampling
    (this.meterTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private stopMeterLoop(): void {
    if (this.meterTimer !== null) {
      globalThis.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
  }

  /**
   * Route a remote WebRTC voice `MediaStream` through per-peer `0..200%` `GainNode` -> master `out`,
   * marking the stream as WebAudio-pumped ONLY while `ctx.state === 'running'` so `RemoteVoiceAudioSinks`
   * never double-plays (B1) and never mutes into silence on a suspended/interrupted context (B2).
   */
  attachRemoteStream(
    handle: string,
    stream: MediaStream,
    onLevel?: (rms: number, peak: number) => void,
  ): void {
    const key = normalizePeerHandleKey(handle) || handle;
    this.detachRemoteStream(key);
    if (this.ctx.state === 'closed' || typeof this.ctx.createMediaStreamSource !== 'function') return;
    if (stream.getAudioTracks().length === 0) return;

    const rawState = String(this.ctx.state ?? '');
    if (rawState === 'suspended' || rawState === 'interrupted') {
      void this.ctx
        .resume()
        .then(() => this.syncAllPumpFlagsWithContextState())
        .catch(() => this.armGestureUnlock());
    }

    setStreamWebAudioPumpRunning(stream, this.isContextRunning());

    let el: HTMLAudioElement | null = null;
    if (typeof Audio !== 'undefined') {
      // Chromium/Android WebView only pulls remote WebRTC audio into WebAudio while an attached media element plays it.
      el = new Audio();
      el.autoplay = true;
      (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      el.muted = true;
      if (el.style) {
        el.style.display = 'none';
      }
      el.srcObject = stream;
      if (typeof document !== 'undefined' && document.body && typeof document.body.appendChild === 'function') {
        try {
          document.body.appendChild(el);
        } catch {
          /* ignore mock DOM restriction */
        }
      }
      void el.play().catch(() => undefined);
    }

    const peerGain = this.ensurePeerGainNode(key);
    const node = this.ctx.createMediaStreamSource(stream);
    node.connect(peerGain);

    let analyser: AnalyserNode | null = null;
    let timeBuf: Float32Array<ArrayBuffer> | null = null;
    if (typeof this.ctx.createAnalyser === 'function') {
      analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.35;
      timeBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      peerGain.connect(analyser);
    }

    this.remoteStreams.set(key, {
      stream,
      node,
      peerGain,
      analyser,
      timeBuf,
      el,
      onLevel,
      rms: 0,
      peak: 0,
    });
    this.ensureMeterLoop();
  }

  detachRemoteStream(handle: string): void {
    const key = normalizePeerHandleKey(handle) || handle;
    const cur = this.remoteStreams.get(key) ?? this.remoteStreams.get(handle);
    if (!cur) return;
    setStreamWebAudioPumpRunning(cur.stream, false);
    try {
      cur.node.disconnect();
    } catch {
      /* ignore */
    }
    try {
      if (cur.analyser) {
        cur.peerGain.disconnect(cur.analyser);
        cur.analyser.disconnect();
      }
    } catch {
      /* ignore */
    }
    if (cur.el) {
      cur.el.pause();
      cur.el.srcObject = null;
      cur.el.remove?.();
    }
    this.remoteStreams.delete(key);
    if (key !== handle) this.remoteStreams.delete(handle);
    if (this.remoteStreams.size === 0) {
      this.stopMeterLoop();
    }
  }

  dispose(): void {
    this.stopMeterLoop();
    this.unsubPeerAudio?.();
    this.unsubPeerAudio = null;
    this.teardownCtxStateWatcher?.();
    this.teardownCtxStateWatcher = null;
    this.teardownGestureUnlock?.();
    this.teardownGestureUnlock = null;
    for (const h of [...this.scheduled.keys()]) this.stopScheduled(h);
    this.scheduled.clear();
    for (const h of [...this.remoteStreams.keys()]) this.detachRemoteStream(h);
    for (const g of this.peerGains.values()) {
      try {
        g.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.peerGains.clear();
    this.teardownSinkElement();
    this.out.disconnect();
    this.nextAt.clear();
  }
}

/* --------------------------------------------------------------------------
   Screen share engine (real getDisplayMedia + zero double-encode + telemetry)
   -------------------------------------------------------------------------- */

export type ScreenCaptureBackendMode = 'auto' | 'native_daemon' | 'webview_display_media';

export interface NativeCaptureSelectionPrefs {
  captureBackend: ScreenCaptureBackendMode;
  nativeTargetId: string | null;
  audioTargetPid?: number | null;
}

export const NATIVE_CAPTURE_PREFS_STORAGE_KEY = 'nt98.native_capture.v1';
const NATIVE_CAPTURE_MIGRATED_V058_KEY = 'nt98.native_capture_migrated.v058';

let inMemoryNativeCapturePrefs: NativeCaptureSelectionPrefs = {
  captureBackend: 'auto',
  nativeTargetId: null,
  audioTargetPid: null,
};

let nativeCaptureV058Migrated = false;

export function migrateMacOsNativeCapturePrefsV058(): void {
  if (nativeCaptureV058Migrated) return;
  if (typeof localStorage === 'undefined') {
    nativeCaptureV058Migrated = true;
    return;
  }
  try {
    if (localStorage.getItem(NATIVE_CAPTURE_MIGRATED_V058_KEY) === '1') {
      nativeCaptureV058Migrated = true;
      return;
    }
    if (isMacOsPlatform()) {
      const raw = localStorage.getItem(NATIVE_CAPTURE_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeCaptureSelectionPrefs>;
        if (parsed && parsed.captureBackend === 'native_daemon') {
          localStorage.removeItem(NATIVE_CAPTURE_PREFS_STORAGE_KEY);
          inMemoryNativeCapturePrefs = {
            captureBackend: 'auto',
            nativeTargetId: null,
            audioTargetPid: null,
          };
          if (typeof globalThis !== 'undefined') {
            delete (
              globalThis as unknown as {
                __NT98_NATIVE_CAPTURE_SELECTION__?: Partial<NativeCaptureSelectionPrefs>;
              }
            ).__NT98_NATIVE_CAPTURE_SELECTION__;
          }
        }
      }
    }
    localStorage.setItem(NATIVE_CAPTURE_MIGRATED_V058_KEY, '1');
    nativeCaptureV058Migrated = true;
  } catch {
    nativeCaptureV058Migrated = true;
  }
}

export function getPreferredNativeCaptureSelection(): NativeCaptureSelectionPrefs {
  migrateMacOsNativeCapturePrefsV058();
  if (typeof globalThis !== 'undefined') {
    const g = globalThis as unknown as {
      __NT98_NATIVE_CAPTURE_SELECTION__?: Partial<NativeCaptureSelectionPrefs>;
    };
    if (g.__NT98_NATIVE_CAPTURE_SELECTION__ && typeof g.__NT98_NATIVE_CAPTURE_SELECTION__ === 'object') {
      const sel = g.__NT98_NATIVE_CAPTURE_SELECTION__;
      const rawBackend = sel.captureBackend;
      return {
        captureBackend:
          rawBackend === 'native_daemon' || rawBackend === 'webview_display_media' || rawBackend === 'auto'
            ? rawBackend
            : inMemoryNativeCapturePrefs.captureBackend,
        nativeTargetId:
          typeof sel.nativeTargetId === 'string' && sel.nativeTargetId.trim().length > 0
            ? sel.nativeTargetId.trim()
            : null,
        audioTargetPid:
          typeof sel.audioTargetPid === 'number' && Number.isFinite(sel.audioTargetPid) ? sel.audioTargetPid : null,
      };
    }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(NATIVE_CAPTURE_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeCaptureSelectionPrefs>;
        if (parsed && typeof parsed === 'object') {
          const b = parsed.captureBackend;
          return {
            captureBackend:
              b === 'native_daemon' || b === 'webview_display_media' || b === 'auto' ? b : 'auto',
            nativeTargetId:
              typeof parsed.nativeTargetId === 'string' && parsed.nativeTargetId.trim().length > 0
                ? parsed.nativeTargetId.trim()
                : null,
            audioTargetPid:
              typeof parsed.audioTargetPid === 'number' && Number.isFinite(parsed.audioTargetPid)
                ? parsed.audioTargetPid
                : null,
          };
        }
      }
    } catch {
      /* ignore restricted storage */
    }
  }
  return { ...inMemoryNativeCapturePrefs };
}

export function setPreferredNativeCaptureSelection(patch: Partial<NativeCaptureSelectionPrefs>): NativeCaptureSelectionPrefs {
  const prev = getPreferredNativeCaptureSelection();
  const b = patch.captureBackend;
  const next: NativeCaptureSelectionPrefs = {
    captureBackend:
      b === 'native_daemon' || b === 'webview_display_media' || b === 'auto' ? b : prev.captureBackend,
    nativeTargetId:
      patch.nativeTargetId !== undefined
        ? typeof patch.nativeTargetId === 'string' && patch.nativeTargetId.trim().length > 0
          ? patch.nativeTargetId.trim()
          : null
        : prev.nativeTargetId,
    audioTargetPid:
      patch.audioTargetPid !== undefined
        ? typeof patch.audioTargetPid === 'number' && Number.isFinite(patch.audioTargetPid)
          ? patch.audioTargetPid
          : null
        : prev.audioTargetPid,
  };
  inMemoryNativeCapturePrefs = next;
  if (typeof globalThis !== 'undefined') {
    (
      globalThis as unknown as {
        __NT98_NATIVE_CAPTURE_SELECTION__?: NativeCaptureSelectionPrefs;
      }
    ).__NT98_NATIVE_CAPTURE_SELECTION__ = next;
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(NATIVE_CAPTURE_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  }
  return next;
}

if (typeof globalThis !== 'undefined') {
  const g = globalThis as unknown as {
    __NT98_SET_NATIVE_CAPTURE_SELECTION__?: typeof setPreferredNativeCaptureSelection;
    __NT98_GET_NATIVE_CAPTURE_SELECTION__?: typeof getPreferredNativeCaptureSelection;
  };
  g.__NT98_SET_NATIVE_CAPTURE_SELECTION__ = setPreferredNativeCaptureSelection;
  g.__NT98_GET_NATIVE_CAPTURE_SELECTION__ = getPreferredNativeCaptureSelection;
}

export interface ScreenStartConfig {
  width: number;
  height: number;
  fps: number;
  targetBitrateKbps: number;
  shareSystemAudio?: boolean;
  allowSyntheticFallback?: boolean;
  relayBaseUrl?: string | null;
  webrtcMesh?: WebRtcRelayMeshHandle | null;
  captureBackend?: ScreenCaptureBackendMode;
  nativeTargetId?: string | null;
  audioTargetPid?: number | null;
  lowRamEcoMode?: boolean;
  hdrMode?: 'sdr' | 'hdr10' | 'hlg' | 'auto';
  colorGamut?: 'rec709' | 'display-p3' | 'rec2020';
}

export interface ScreenEngineEvents {
  /** One call per presented/rendered frame. */
  onFrame: (info: { index: number; width: number; height: number; tsMs: number }) => void;
  onStats: (s: { measuredFps: number; bitrateKbps: number; width: number; height: number }) => void;
  onThumb: (jpeg: Uint8Array) => void;
  onEnded: () => void;
  onStreamChanged?: (stream: MediaStream | null) => void;
}

export interface ScreenStartResult {
  stream: MediaStream;
  source: 'DISPLAY' | 'CANVAS-FALLBACK';
  captureBackendUsed?: 'native_daemon' | 'webview_display_media' | 'synthetic_canvas';
  note: string;
  width: number;
  height: number;
  codecLabel: string;
}

const FIXED_SCREEN_PRESETS: ReadonlyArray<FixedStreamPresetSpec> = [
  { id: '720p120', label: '720p · 120Hz', sub: '1280×720 · 120fps', aspect: '16:9', w: 1280, h: 720, fps: 120, targetBitrateKbps: 9000, maxBitrateKbps: 15000 },
  { id: '1680x720p120', label: '720p UW · 120Hz', sub: '1680×720 · 120fps', aspect: '21:9', w: 1680, h: 720, fps: 120, targetBitrateKbps: 10000, maxBitrateKbps: 16000 },
  { id: '1080p60', label: '1080p · 60Hz', sub: '1920×1080 · 60fps', aspect: '16:9', w: 1920, h: 1080, fps: 60, targetBitrateKbps: 9000, maxBitrateKbps: 15000 },
  { id: '2560x1080p60', label: '1080p UW · 60Hz', sub: '2560×1080 · 60fps', aspect: '21:9', w: 2560, h: 1080, fps: 60, targetBitrateKbps: 10000, maxBitrateKbps: 16000 },
  { id: '1440p30', label: '1440p · 30fps', sub: '2560×1440 · 30fps', aspect: '16:9', w: 2560, h: 1440, fps: 30, targetBitrateKbps: 9000, maxBitrateKbps: 15000 },
  { id: '3440x1440p30', label: '1440p UW · 30fps', sub: '3440×1440 · 30fps', aspect: '21:9', w: 3440, h: 1440, fps: 30, targetBitrateKbps: 11000, maxBitrateKbps: 18000 },
] as const;

function resolveFixedStreamPresetLocal(width: number, height: number): FixedStreamPresetSpec {
  const exact = FIXED_SCREEN_PRESETS.find((p) => p.w === width && p.h === height);
  if (exact) return exact;
  const targetW = Math.max(1, Number(width) || 1920);
  const targetH = Math.max(1, Number(height) || 1080);
  const targetAspect = targetW / targetH;
  const targetPixels = targetW * targetH;
  let best = FIXED_SCREEN_PRESETS[2]; // 1920x1080@60
  let bestScore = Number.POSITIVE_INFINITY;
  for (const preset of FIXED_SCREEN_PRESETS) {
    const pAspect = preset.w / preset.h;
    const pPixels = preset.w * preset.h;
    const score =
      Math.abs(Math.log(pPixels / targetPixels)) * 2.0 +
      Math.abs(pAspect - targetAspect) * 1.5;
    if (score < bestScore) {
      bestScore = score;
      best = preset;
    }
  }
  return best;
}

/**
 * Music-grade fullband stereo system-audio constraints for `getDisplayMedia`.
 * Explicitly disables all voice APM filters (AEC/NS/AGC/highpass) and forces stereo 48 kHz
 * so Chromium/WebView2 never downmixes game/music audio to mono phone quality.
 */
export function buildScreenMusicAudioConstraints(minimal = false): MediaTrackConstraints {
  if (minimal) {
    return {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
    } as MediaTrackConstraints;
  }
  return {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 2,
    sampleRate: 48000,
    sampleSize: 16,
    suppressLocalAudioPlayback: false,
    googEchoCancellation: false,
    googNoiseSuppression: false,
    googAutoGainControl: false,
    googHighpassFilter: false,
    googTypingNoiseDetection: false,
  } as MediaTrackConstraints;
}

async function configureScreenMusicAudioTrack(aTrack: MediaStreamTrack): Promise<void> {
  if ('contentHint' in aTrack) {
    try {
      (aTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'music';
    } catch {
      /* ignore */
    }
  }
  if (typeof aTrack.applyConstraints === 'function') {
    try {
      await aTrack.applyConstraints({
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48000,
      } as MediaTrackConstraints);
    } catch {
      await aTrack
        .applyConstraints({
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
        } as MediaTrackConstraints)
        .catch(() => undefined);
    }
  }
}

function stripAllAudioTracksFromStream(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  const audioTracks = [...(stream.getAudioTracks?.() ?? [])];
  let removed = false;
  for (const aTrack of audioTracks) {
    try {
      stream.removeTrack?.(aTrack);
    } catch {
      /* ignore */
    }
    try {
      aTrack.enabled = false;
      aTrack.stop();
    } catch {
      /* ignore */
    }
    removed = true;
  }
  return removed;
}

export function canWebViewCaptureSystemAudio(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  if (/Android/i.test(ua)) return false;
  if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return false;
  return /\b(Chrome|Chromium|Edg)\//i.test(ua);
}

export function canCaptureSystemAudio(): boolean {
  if (isNativeCaptureRuntimeAvailable()) return true;
  return canWebViewCaptureSystemAudio();
}

function detectPreferredWebRtcVideoCodecLabel(): string {
  if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      const mimes = (caps?.codecs ?? []).map((c) => String(c.mimeType ?? '').toUpperCase());
      if (mimes.some((m) => m.includes('H264'))) return 'H264';
      if (mimes.some((m) => m.includes('HEVC') || m.includes('H265'))) return 'HEVC';
      if (mimes.some((m) => m.includes('VP9'))) return 'VP9';
      if (mimes.some((m) => m.includes('AV1'))) return 'AV1';
      if (mimes.some((m) => m.includes('VP8'))) return 'VP8';
    } catch {
      /* ignore */
    }
  }
  return 'WEBRTC-HW';
}

export class ScreenShareEngine {
  stream: MediaStream | null = null;
  source: 'DISPLAY' | 'CANVAS-FALLBACK' | 'IDLE' = 'IDLE';
  captureBackendUsed: 'native_daemon' | 'webview_display_media' | 'synthetic_canvas' | 'idle' = 'idle';
  private ev: ScreenEngineEvents;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private nativeCaptureClient: NativeOsCaptureClient | null = null;
  private hybridAudioClient: NativeOsCaptureClient | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private thumbTimer: ReturnType<typeof setInterval> | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private frameIndex = 0;
  private framesAtLastStat = 0;
  private lastStatAt = 0;
  private cfg: ScreenStartConfig | null = null;
  private frameTimes: number[] = [];
  private thumbCanvas: HTMLCanvasElement | null = null;
  private suppressRelayFallback = false;
  private webrtcMesh: WebRtcRelayMeshHandle | null = null;

  constructor(ev: ScreenEngineEvents, opts?: { webrtcMesh?: WebRtcRelayMeshHandle | null; relayBaseUrl?: string | null }) {
    this.ev = ev;
    if (opts?.webrtcMesh) {
      this.webrtcMesh = opts.webrtcMesh;
      if (opts.relayBaseUrl !== undefined) {
        this.webrtcMesh.setRelayBaseUrl(opts.relayBaseUrl);
      }
    }
  }

  get active(): boolean {
    return !this.stopped;
  }

  getNativeCaptureClient(): NativeOsCaptureClient | null {
    return this.nativeCaptureClient;
  }

  bindWebRtcMesh(mesh: WebRtcRelayMeshHandle | null, relayBaseUrl?: string | null): void {
    this.webrtcMesh = mesh;
    if (mesh && relayBaseUrl !== undefined) {
      mesh.setRelayBaseUrl(relayBaseUrl);
    }
    this.syncThumbLoopState();
  }

  setRelayBaseUrl(relayBaseUrl: string | null): void {
    this.webrtcMesh?.setRelayBaseUrl(relayBaseUrl);
    this.syncThumbLoopState();
  }

  setSuppressRelayFallback(suppress: boolean): void {
    this.suppressRelayFallback = Boolean(suppress);
    this.syncThumbLoopState();
  }

  /**
   * True whenever WebRTC PeerMesh is active (`turnEnabled()` or any peer connection
   * is `'new' | 'connecting' | 'connected'`), disabling the 2fps HTTP JPEG thumbnail fallback loop.
   */
  isThumbFallbackDisabled(): boolean {
    if (this.suppressRelayFallback) return true;
    if (this.webrtcMesh) {
      if (this.webrtcMesh.turnEnabled() || this.webrtcMesh.isPeerMeshActive()) return true;
    }
    return isAnyWebRtcPeerMeshActive();
  }

  private notifyStreamChanged(stream: MediaStream | null): void {
    try {
      this.ev.onStreamChanged?.(stream);
    } catch {
      /* ignore UI callback errors */
    }
    try {
      (
        this.webrtcMesh as
          | (WebRtcRelayMeshHandle & { setLocalMediaStream?: (kind: 'screen', s: MediaStream | null) => void })
          | null
      )?.setLocalMediaStream?.('screen', stream);
    } catch {
      /* ignore mesh sync errors */
    }
  }

  private syncThumbLoopState(): void {
    if (this.stopped) return;
    // Always tear down any legacy offscreen counter <video> — zero extra 1080p/1440p decoder RAM!
    if (this.video !== null) {
      this.teardownCounterVideo();
    }
    if (this.isThumbFallbackDisabled()) {
      if (this.thumbTimer !== null) {
        globalThis.clearInterval(this.thumbTimer);
        this.thumbTimer = null;
      }
    } else if (this.thumbTimer === null && this.canvas !== null) {
      this.thumbTimer = globalThis.setInterval(() => this.captureThumb(), 500);
    }
  }

  /** Must be called directly from the click handler so getDisplayMedia keeps transient activation. */
  async start(cfg: ScreenStartConfig): Promise<ScreenStartResult> {
    // Idempotent re-entry cleanup: stop any previous timers, native daemon, hybrid audio, or tracks cleanly
    if (
      !this.stopped ||
      this.statsTimer !== null ||
      this.thumbTimer !== null ||
      this.stream !== null ||
      this.nativeCaptureClient !== null ||
      this.hybridAudioClient !== null
    ) {
      await this.stop();
    }
    const preset = resolveFixedStreamPresetLocal(cfg.width, cfg.height);
    const lockedCfg: ScreenStartConfig = {
      ...cfg,
      width: preset.w,
      height: preset.h,
      fps: preset.fps,
      targetBitrateKbps: cfg.targetBitrateKbps || preset.targetBitrateKbps,
    };
    this.cfg = lockedCfg;
    if (cfg.webrtcMesh !== undefined) {
      this.webrtcMesh = cfg.webrtcMesh;
    }
    if (cfg.relayBaseUrl !== undefined) {
      this.webrtcMesh?.setRelayBaseUrl(cfg.relayBaseUrl);
    }
    this.stopped = false;
    this.frameIndex = 0;
    this.framesAtLastStat = 0;
    this.frameTimes = [];
    let note = '';
    let stream: MediaStream | null = null;

    const isAndroidRuntime =
      typeof navigator !== 'undefined' &&
      typeof navigator.userAgent === 'string' &&
      /Android/i.test(navigator.userAgent);
    const hasNativeDisplayMedia =
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getDisplayMedia === 'function';

    const savedSel = getPreferredNativeCaptureSelection();
    const resolvedBackend: ScreenCaptureBackendMode =
      cfg.captureBackend ?? savedSel.captureBackend ?? 'auto';
    const resolvedNativeTargetId = String(cfg.nativeTargetId ?? savedSel.nativeTargetId ?? '').trim();
    const resolvedAudioPid = cfg.audioTargetPid ?? savedSel.audioTargetPid ?? null;
    const wantAudio = Boolean(cfg.shareSystemAudio);
    const qaForceSynthetic = Boolean(
      (globalThis as unknown as { __NT98_QA_FORCE_SYNTHETIC_CAPTURE__?: boolean })
        .__NT98_QA_FORCE_SYNTHETIC_CAPTURE__,
    );
    const nativeRuntimeReady = isNativeCaptureRuntimeAvailable();
    const isMacHost = isMacOsPlatform();

    // On macOS (`isMacHost && hasNativeDisplayMedia`), default `'auto'` directly to Apple's native GPU
    // zero-copy `ScreenCaptureKit -> IOSurface -> VideoToolbox` (`getDisplayMedia`) + hybrid CoreAudio stereo tap!
    // On Windows/Linux/Android, `'auto'` uses NT98's built-in Native Daemon (`IDXGIOutputDuplication` / PipeWire / MediaProjection).
    const shouldTryNativeDaemon =
      resolvedBackend === 'native_daemon' ||
      (!qaForceSynthetic &&
        !(isMacHost && hasNativeDisplayMedia) &&
        resolvedBackend === 'auto' &&
        nativeRuntimeReady &&
        (resolvedNativeTargetId.length > 0 || !hasNativeDisplayMedia));

    if (shouldTryNativeDaemon) {
      const client = new NativeOsCaptureClient();
      try {
        const nativeRes = await client.start({
          targetId: resolvedNativeTargetId || null,
          width: preset.w,
          height: preset.h,
          fps: preset.fps,
          captureAudio: wantAudio,
          excludeSelfAudio: true,
          audioTargetPid: resolvedAudioPid,
          lowRamEcoMode: cfg.lowRamEcoMode,
          onFrame: (info) => {
            if (!this.stopped && this.nativeCaptureClient === client) {
              this.noteFrame(info.width, info.height, info.tsMs);
            }
          },
          onActivity: (sample: NativeCaptureActivitySample) => {
            if (!this.stopped && this.nativeCaptureClient === client) {
              this.webrtcMesh?.reportCaptureFrameActivity?.({
                dirtyRatioBp: sample.dirtyRatioBp,
                width: sample.width,
                height: sample.height,
                frameSeq: sample.frameSeq,
                tsMs: sample.tsMs,
              });
            }
          },
          onEnded: () => {
            if (!this.stopped) this.ev.onEnded();
          },
        });

        if (nativeRes) {
          if (!wantAudio) {
            stripAllAudioTracksFromStream(nativeRes.stream);
          }
          this.nativeCaptureClient = client;
          this.source = 'DISPLAY';
          this.captureBackendUsed = 'native_daemon';
          this.stream = nativeRes.stream;
          this.canvas = client.getCanvas();
          stream = nativeRes.stream;
          note = nativeRes.note;
        } else {
          await client.stop().catch(() => undefined);
        }
      } catch (nativeErr) {
        await client.stop().catch(() => undefined);
        const errName = (nativeErr as Error)?.name ?? '';
        const errMsg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr ?? '');
        logCallTelemetry('stream', 'native_capture_fallback_display_media', {
          errorName: errName || 'Error',
          reason: errMsg.slice(0, 180),
          hasNativeDisplayMedia,
        });
        // If user explicitly denied Android MediaProjection consent and there is no WebView getDisplayMedia, surface immediately
        if (!hasNativeDisplayMedia && (errName === 'NotAllowedError' || errName === 'AbortError')) {
          this.stopped = true;
          this.source = 'IDLE';
          this.captureBackendUsed = 'idle';
          throw nativeErr;
        }
        /* otherwise fall back cleanly to zero-copy WebView getDisplayMedia below */
      }
    }

    if (!stream) {
      try {
        if (!hasNativeDisplayMedia) {
          throw new Error(
            isAndroidRuntime
              ? 'getDisplayMedia screen capture is unsupported on Android WebView'
              : 'getDisplayMedia unavailable on this platform',
          );
        }
        // Only inject `colorSpace` when user explicitly selects HDR10/HLG; never inject experimental colorSpace on SDR/auto
        // so Tier-1 `getDisplayMedia` never silently fails and degrades audio!
        const explicitHdr = cfg.hdrMode === 'hdr10' || cfg.hdrMode === 'hlg';
        const baseVideoConstraints: MediaTrackConstraints = {
          width: { ideal: preset.w, max: preset.w },
          height: { ideal: preset.h, max: preset.h },
          frameRate: { ideal: preset.fps, max: preset.fps },
        };
        const tier1VideoConstraints: MediaTrackConstraints = explicitHdr
          ? ({
              ...baseVideoConstraints,
              colorSpace: { ideal: cfg.colorGamut === 'rec2020' || cfg.hdrMode === 'hdr10' ? 'rec2020' : 'display-p3' },
            } as MediaTrackConstraints)
          : baseVideoConstraints;

        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: tier1VideoConstraints,
            audio: wantAudio ? buildScreenMusicAudioConstraints(false) : false,
            ...(wantAudio
              ? {
                  systemAudio: 'include',
                  surfaceSwitching: 'include',
                  selfBrowserSurface: 'exclude',
                  monitorTypeSurfaces: 'include',
                }
              : {
                  surfaceSwitching: 'include',
                  selfBrowserSurface: 'exclude',
                }),
          } as MediaStreamConstraints);
        } catch (displayErr) {
          const errName = (displayErr as Error)?.name ?? '';
          // If user explicitly cancelled the OS picker, never re-prompt!
          if (errName === 'NotAllowedError' || errName === 'AbortError') {
            throw displayErr;
          }
          if (!wantAudio) {
            // Retry clean video-only constraints without extra hint keys or colorSpace
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: baseVideoConstraints,
              audio: false,
            } as MediaStreamConstraints);
          } else {
            // Tier 2 fallback: minimal APM-off stereo music constraints (NEVER bare `audio: true` which enables mono phone APM!)
            try {
              stream = await navigator.mediaDevices.getDisplayMedia({
                video: baseVideoConstraints,
                audio: buildScreenMusicAudioConstraints(true),
              } as MediaStreamConstraints);
            } catch (tier2Err) {
              const secondName = (tier2Err as Error)?.name ?? '';
              if (secondName === 'NotAllowedError' || secondName === 'AbortError') {
                throw tier2Err;
              }
              // Tier 3 fallback: OS/WebView does not support display audio capture at all -> video-only
              stream = await navigator.mediaDevices.getDisplayMedia({
                video: baseVideoConstraints,
                audio: false,
              } as MediaStreamConstraints);
            }
          }
        }
        this.source = 'DISPLAY';
        this.captureBackendUsed = 'webview_display_media';
        const t = stream.getVideoTracks()[0];
        if (t && 'contentHint' in t) {
          try {
            (t as MediaStreamTrack & { contentHint: string }).contentHint = 'detail';
          } catch {
            /* ignore read-only stub */
          }
        }

        // Enforce Audio OFF strictly: strip & stop any audio tracks if `wantAudio === false`
        let audioTracks: MediaStreamTrack[] = [];
        let hybridAudioNote = '';
        if (!wantAudio) {
          stripAllAudioTracksFromStream(stream);
        } else {
          audioTracks = stream.getAudioTracks?.() ?? [];
          for (const aTrack of audioTracks) {
            await configureScreenMusicAudioTrack(aTrack);
            const aSet = typeof aTrack.getSettings === 'function' ? aTrack.getSettings() : {};
            logCallTelemetry('audio', 'screen_audio_track_configured', {
              channelCount: aSet.channelCount ?? null,
              sampleRate: aSet.sampleRate ?? null,
              echoCancellation: aSet.echoCancellation ?? null,
              noiseSuppression: aSet.noiseSuppression ?? null,
              autoGainControl: aSet.autoGainControl ?? null,
              source: 'webview_display_media',
            });
          }

          // Hybrid Zero-Copy GPU Video + Native Isolated Stereo Audio Loopback:
          // On macOS WKWebView & Linux WebKitGTK, `getDisplayMedia` returns zero-copy GPU video without system audio.
          // Attach our audio-only `NativeOsCaptureClient` so outgoing WebRTC carries 48 kHz stereo game/music audio.
          if (audioTracks.length === 0 && nativeRuntimeReady && !qaForceSynthetic) {
            const audioClient = new NativeOsCaptureClient();
            try {
              const audioRes = await audioClient.start({
                targetId: 'audio:loopback',
                width: preset.w,
                height: preset.h,
                fps: preset.fps,
                captureVideo: false,
                captureAudio: true,
                excludeSelfAudio: true,
                audioTargetPid: resolvedAudioPid,
                lowRamEcoMode: false,
              });
              const nativeAudioTrack = audioRes?.stream?.getAudioTracks?.()?.[0] ?? null;
              if (audioRes && nativeAudioTrack) {
                this.hybridAudioClient = audioClient;
                stream.addTrack?.(nativeAudioTrack);
                audioTracks = stream.getAudioTracks?.() ?? [nativeAudioTrack];
                hybridAudioNote = ' + Hybrid Native Stereo Loopback';
              } else {
                await audioClient.stop().catch(() => undefined);
              }
            } catch {
              await audioClient.stop().catch(() => undefined);
            }
          }
        }

        t?.addEventListener('ended', () => {
          if (this.hybridAudioClient) {
            const hc = this.hybridAudioClient;
            this.hybridAudioClient = null;
            void hc.stop().catch(() => undefined);
          }
          if (!this.stopped) this.ev.onEnded();
        });
        const s = t?.getSettings?.() ?? {};
        const hasAudioTrack = audioTracks.length > 0;
        note = `OS Zero-Copy GPU ${s.width ?? '?'}x${s.height ?? '?'} @ ${Math.round(s.frameRate ?? preset.fps)} fps${hybridAudioNote || (hasAudioTrack ? ' + System Audio' : wantAudio ? ' (OS surface returned video-only)' : ' (No Audio)')} (preset ${preset.w}x${preset.h} @ ${preset.fps})`;
        this.stream = stream;
      } catch (e) {
        const name = (e as Error)?.name ?? 'Error';
        if (!cfg.allowSyntheticFallback || (hasNativeDisplayMedia && (name === 'NotAllowedError' || name === 'AbortError'))) {
          this.stopped = true;
          this.source = 'IDLE';
          this.captureBackendUsed = 'idle';
          throw e;
        }
        this.source = 'CANVAS-FALLBACK';
        this.captureBackendUsed = 'synthetic_canvas';
        note = `Lab screen fallback (${name}) — animated ${preset.fps} fps canvas telemetry stream`;
        stream = this.startCanvasStream(lockedCfg);
        if (!wantAudio) {
          stripAllAudioTracksFromStream(stream);
        }
        this.stream = stream;
      }
    }

    const vt = stream.getVideoTracks()[0];
    const st = vt?.getSettings?.() ?? {};
    const nativeDims = this.nativeCaptureClient?.getFrameDimensions?.();
    const width = (nativeDims && nativeDims.width > 0 ? nativeDims.width : null) ?? this.canvas?.width ?? st.width ?? preset.w;
    const height = (nativeDims && nativeDims.height > 0 ? nativeDims.height : null) ?? this.canvas?.height ?? st.height ?? preset.h;
    const actualFps = Math.round(Number(st.frameRate ?? preset.fps));
    const audioTrackCount = (stream.getAudioTracks?.() ?? []).filter((tr) => tr.readyState !== 'ended').length;

    logCallTelemetry('stream', 'track_settings', {
      width,
      height,
      frameRate: actualFps,
      requestedWidth: preset.w,
      requestedHeight: preset.h,
      requestedFps: preset.fps,
      presetId: preset.id,
      wantAudio,
      audioTrackCount,
      backend: this.captureBackendUsed,
    });

    // Zero MediaRecorder double-encode: WebRTC PeerMesh hardware RTP encoder owns the single encode pass!
    const codecLabel = detectPreferredWebRtcVideoCodecLabel();
    logCallTelemetry('stream', 'stream_start', {
      presetId: preset.id,
      width,
      height,
      targetFps: preset.fps,
      wantAudio,
      audioTrackCount,
      source: this.source,
      backend: this.captureBackendUsed,
      codecLabel,
    });

    this.lastStatAt = performance.now();
    this.statsTimer = globalThis.setInterval(() => {
      this.syncThumbLoopState();
      this.tickStats(width, height);
    }, 1000);
    // Only run the 2fps HTTP JPEG fallback loop when WebRTC PeerMesh / TURN is NOT active!
    this.syncThumbLoopState();
    return {
      stream,
      source: this.source as 'DISPLAY' | 'CANVAS-FALLBACK',
      captureBackendUsed:
        this.captureBackendUsed === 'idle' ? 'webview_display_media' : this.captureBackendUsed,
      note,
      width,
      height,
      codecLabel,
    };
  }

  async applyConfig(cfg: ScreenStartConfig): Promise<{ streamChanged: boolean; stream: MediaStream | null }> {
    const preset = resolveFixedStreamPresetLocal(cfg.width, cfg.height);
    const lockedCfg: ScreenStartConfig = {
      ...cfg,
      width: preset.w,
      height: preset.h,
      fps: preset.fps,
      targetBitrateKbps: cfg.targetBitrateKbps || preset.targetBitrateKbps,
    };
    this.cfg = lockedCfg;
    if (cfg.webrtcMesh !== undefined) {
      this.webrtcMesh = cfg.webrtcMesh;
    }
    if (cfg.relayBaseUrl !== undefined) {
      this.webrtcMesh?.setRelayBaseUrl(cfg.relayBaseUrl);
    }
    if (this.nativeCaptureClient && this.nativeCaptureClient.active) {
      const nativeRes = await this.nativeCaptureClient.updateConfig({
        width: preset.w,
        height: preset.h,
        fps: preset.fps,
        ...(cfg.shareSystemAudio !== undefined ? { captureAudio: Boolean(cfg.shareSystemAudio) } : {}),
      });
      if (nativeRes.streamChanged) {
        this.stream = nativeRes.stream;
        this.canvas = this.nativeCaptureClient.getCanvas();
        this.notifyStreamChanged(this.stream);
      }
      this.syncThumbLoopState();
      return nativeRes;
    }
    this.syncThumbLoopState();
    const activeStream = this.stream;
    let streamChanged = false;
    const t = activeStream?.getVideoTracks()[0];
    if (t && this.source === 'DISPLAY') {
      const curSettings = typeof t.getSettings === 'function' ? t.getSettings() : {};
      const dimsOrFpsChanged =
        (typeof curSettings.width === 'number' && curSettings.width !== preset.w) ||
        (typeof curSettings.height === 'number' && curSettings.height !== preset.h) ||
        (typeof curSettings.frameRate === 'number' && Math.round(curSettings.frameRate) !== preset.fps);
      if (dimsOrFpsChanged && typeof t.applyConstraints === 'function') {
        try {
          await t.applyConstraints({
            width: { ideal: preset.w, max: preset.w },
            height: { ideal: preset.h, max: preset.h },
            frameRate: { ideal: preset.fps, max: preset.fps },
          });
          const after = t.getSettings?.() ?? {};
          logCallTelemetry('stream', 'track_settings', {
            width: after.width ?? preset.w,
            height: after.height ?? preset.h,
            frameRate: Math.round(after.frameRate ?? preset.fps),
            requestedWidth: preset.w,
            requestedHeight: preset.h,
            requestedFps: preset.fps,
            presetId: preset.id,
            midStreamUpdate: true,
          });
        } catch {
          /* display surfaces may refuse live re-constraint */
        }
      }
    }

    if (activeStream && cfg.shareSystemAudio !== undefined) {
      const wantAudio = Boolean(cfg.shareSystemAudio);
      if (!wantAudio) {
        let stoppedHybrid = false;
        if (this.hybridAudioClient) {
          const prevAudio = this.hybridAudioClient;
          this.hybridAudioClient = null;
          await prevAudio.stop().catch(() => undefined);
          stoppedHybrid = true;
        }
        const strippedAudio = stripAllAudioTracksFromStream(activeStream);
        if (strippedAudio || stoppedHybrid) {
          streamChanged = true;
          this.notifyStreamChanged(activeStream);
          logCallTelemetry('audio', 'screen_audio_toggled_off', {
            strippedAudio,
            stoppedHybrid,
            remainingAudioTracks: (activeStream.getAudioTracks?.() ?? []).length,
          });
        }
      } else {
        const liveAudioTracks = (activeStream.getAudioTracks?.() ?? []).filter((tr) => tr.readyState !== 'ended');
        if (liveAudioTracks.length > 0) {
          for (const aTrack of liveAudioTracks) {
            aTrack.enabled = true;
            await configureScreenMusicAudioTrack(aTrack);
          }
        } else if (this.source === 'DISPLAY' && isNativeCaptureRuntimeAvailable()) {
          const audioClient = new NativeOsCaptureClient();
          try {
            const audioRes = await audioClient.start({
              targetId: 'audio:loopback',
              width: preset.w,
              height: preset.h,
              fps: preset.fps,
              captureVideo: false,
              captureAudio: true,
              excludeSelfAudio: true,
              audioTargetPid: cfg.audioTargetPid ?? null,
              lowRamEcoMode: false,
            });
            const nativeAudioTrack = audioRes?.stream?.getAudioTracks?.()?.[0] ?? null;
            if (audioRes && nativeAudioTrack && !this.stopped && this.stream === activeStream) {
              this.hybridAudioClient = audioClient;
              activeStream.addTrack?.(nativeAudioTrack);
              streamChanged = true;
              this.notifyStreamChanged(activeStream);
              logCallTelemetry('audio', 'screen_audio_toggled_on', {
                source: 'hybrid_native_loopback',
              });
            } else {
              await audioClient.stop().catch(() => undefined);
            }
          } catch {
            await audioClient.stop().catch(() => undefined);
          }
        } else if (
          this.source === 'DISPLAY' &&
          canWebViewCaptureSystemAudio() &&
          typeof navigator !== 'undefined' &&
          typeof navigator.mediaDevices?.getDisplayMedia === 'function'
        ) {
          try {
            const baseVideoConstraints: MediaTrackConstraints = {
              width: { ideal: preset.w, max: preset.w },
              height: { ideal: preset.h, max: preset.h },
              frameRate: { ideal: preset.fps, max: preset.fps },
            };
            let upgraded: MediaStream;
            try {
              upgraded = await navigator.mediaDevices.getDisplayMedia({
                video: baseVideoConstraints,
                audio: buildScreenMusicAudioConstraints(false),
                systemAudio: 'include',
                surfaceSwitching: 'include',
                selfBrowserSurface: 'exclude',
                monitorTypeSurfaces: 'include',
              } as MediaStreamConstraints);
            } catch (err1) {
              const name1 = (err1 as Error)?.name ?? '';
              if (name1 === 'NotAllowedError' || name1 === 'AbortError') throw err1;
              upgraded = await navigator.mediaDevices.getDisplayMedia({
                video: baseVideoConstraints,
                audio: buildScreenMusicAudioConstraints(true),
              } as MediaStreamConstraints);
            }

            if (this.stopped || this.stream !== activeStream) {
              for (const tr of upgraded.getTracks()) tr.stop();
              return { streamChanged: false, stream: this.stream };
            }

            const newAudioTracks = upgraded.getAudioTracks?.() ?? [];
            const newVideoTrack = upgraded.getVideoTracks?.()[0] ?? null;
            for (const aTrack of newAudioTracks) {
              await configureScreenMusicAudioTrack(aTrack);
              activeStream.addTrack?.(aTrack);
            }
            if (newVideoTrack) {
              if ('contentHint' in newVideoTrack) {
                try {
                  (newVideoTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'detail';
                } catch {
                  /* ignore */
                }
              }
              const oldVideoTracks = activeStream.getVideoTracks?.() ?? [];
              activeStream.addTrack?.(newVideoTrack);
              for (const oldVt of oldVideoTracks) {
                if (oldVt !== newVideoTrack) {
                  activeStream.removeTrack?.(oldVt);
                  oldVt.stop();
                }
              }
              newVideoTrack.addEventListener('ended', () => {
                if (!this.stopped) this.ev.onEnded();
              });
            }
            streamChanged = true;
            this.notifyStreamChanged(activeStream);
            logCallTelemetry('audio', 'screen_audio_toggled_on', {
              source: 'webview_display_media',
              audioTracks: newAudioTracks.length,
            });
          } catch {
            /* user cancelled OS re-pick or surface lacks system audio; keep existing video stream undisturbed */
          }
        }
      }
    }
    return { streamChanged, stream: this.stream };
  }

  private teardownCounterVideo(): void {
    if (!this.video) return;
    const v = this.video;
    this.video = null;
    try {
      v.pause?.();
    } catch {
      /* ignore */
    }
    try {
      v.srcObject = null;
    } catch {
      /* ignore */
    }
    try {
      v.removeAttribute?.('src');
    } catch {
      /* ignore */
    }
    try {
      v.load?.();
    } catch {
      /* ignore */
    }
    try {
      v.remove?.();
    } catch {
      /* ignore */
    }
  }

  private noteFrame(width: number, height: number, tsMs: number): void {
    this.frameIndex++;
    const now = performance.now();
    this.frameTimes.push(now);
    if (this.frameTimes.length > 480) this.frameTimes.shift();
    this.ev.onFrame({ index: this.frameIndex, width, height, tsMs });
  }

  /* ----- explicit lab canvas fallback: razor-sharp animated hardware-telemetry stream ----- */

  private startCanvasStream(cfg: ScreenStartConfig): MediaStream {
    const aspect = cfg.width / Math.max(1, cfg.height);
    const w = Math.min(1920, cfg.width);
    const h = Math.max(360, Math.round(w / aspect));
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    this.canvas = cv;
    const g = cv.getContext('2d', { alpha: false });
    const stream = cv.captureStream(cfg.fps);
    if (!g) return stream;
    let gpu = 'WebGL n/a';
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      if (gl && ext) gpu = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)).slice(0, 56);
    } catch {
      /* ignore */
    }
    const t0 = performance.now();
    let last = t0;
    const hist: number[] = new Array(160).fill(0);
    const loop = () => {
      if (this.stopped) return;
      const interval = 1000 / Math.max(1, this.cfg?.fps ?? cfg.fps);
      const now = performance.now();
      const dt = now - last;
      last = now;
      hist.push(dt);
      hist.shift();
      const t = (now - t0) / 1000;
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      g.strokeStyle = '#06260f';
      g.lineWidth = 1;
      g.beginPath();
      for (let x = 0; x <= w; x += 40) {
        g.moveTo(x + 0.5, 0);
        g.lineTo(x + 0.5, h);
      }
      for (let y = 0; y <= h; y += 40) {
        g.moveTo(0, y + 0.5);
        g.lineTo(w, y + 0.5);
      }
      g.stroke();
      const sx = Math.floor(((t * 0.45) % 1) * w);
      g.fillStyle = 'rgba(0,255,102,0.18)';
      g.fillRect(sx - 36, 0, 36, h);
      g.fillStyle = '#00ff66';
      g.fillRect(sx, 0, 2, h);
      g.strokeStyle = '#00ff66';
      g.beginPath();
      for (let x = 0; x < w; x += 4) {
        const y = h * 0.72 + Math.sin(x * 0.02 + t * 6) * 38 + Math.sin(x * 0.07 - t * 11) * 14;
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
      g.strokeStyle = '#ffb000';
      g.beginPath();
      for (let i = 0; i < hist.length; i++) {
        const x = 24 + (i * (w * 0.4)) / hist.length;
        const y = h - 24 - Math.min(60, hist[i] * 4);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
      g.font = `700 ${Math.round(h * 0.075)}px 'JetBrains Mono', Consolas, monospace`;
      g.fillStyle = '#00ff66';
      g.fillText('NT98 // UNCAPPED SFRAME E2EE STREAM', 24, h * 0.14);
      g.font = `700 ${Math.round(h * 0.045)}px 'JetBrains Mono', Consolas, monospace`;
      g.fillStyle = '#ffb000';
      g.fillText(
        `${cfg.width}x${cfg.height} target ${this.cfg?.fps ?? cfg.fps} fps | frame #${this.frameIndex + 1} | dt ${dt.toFixed(2)} ms`,
        24,
        h * 0.23,
      );
      g.fillStyle = '#c0c0c0';
      g.fillText(
        `${navigator.hardwareConcurrency ?? '?'} cores | ${(navigator as unknown as { deviceMemory?: number }).deviceMemory ?? '?'} GB | DPR ${devicePixelRatio} | ${gpu}`,
        24,
        h * 0.3,
      );
      this.noteFrame(w, h, now);
      this.loopTimer = globalThis.setTimeout(loop, Math.max(0, interval - (performance.now() - now)));
    };
    loop();
    return stream;
  }

  private lastMeasuredBitrateKbps = 0;
  private statsCollectInFlight = false;

  private tickStats(fallbackWidth: number, fallbackHeight: number): void {
    const now = performance.now();
    const dt = (now - this.lastStatAt) / 1000;
    if (dt <= 0) return;
    const frames = this.frameIndex - this.framesAtLastStat;
    this.framesAtLastStat = this.frameIndex;
    this.lastStatAt = now;
    const snap = this.webrtcMesh?.getLastTelemetrySnapshot?.();
    let meshTxFps = 0;
    let meshTxW = 0;
    let meshTxH = 0;
    if (snap?.peers) {
      for (const p of Object.values(snap.peers)) {
        if (typeof p?.txFps === 'number' && p.txFps > meshTxFps) meshTxFps = p.txFps;
        if ((p?.txWidth ?? 0) * (p?.txHeight ?? 0) > meshTxW * meshTxH) {
          meshTxW = p.txWidth ?? 0;
          meshTxH = p.txHeight ?? 0;
        }
      }
    }
    const trackSettings = this.stream?.getVideoTracks?.()?.[0]?.getSettings?.();
    const nativeDims = this.nativeCaptureClient?.getFrameDimensions?.();
    const width =
      (this.video && this.video.videoWidth > 0
        ? this.video.videoWidth
        : meshTxW > 0
          ? meshTxW
          : (nativeDims && nativeDims.width > 0 ? nativeDims.width : null) ??
            this.canvas?.width ??
            trackSettings?.width) ?? fallbackWidth;
    const height =
      (this.video && this.video.videoHeight > 0
        ? this.video.videoHeight
        : meshTxH > 0
          ? meshTxH
          : (nativeDims && nativeDims.height > 0 ? nativeDims.height : null) ??
            this.canvas?.height ??
            trackSettings?.height) ?? fallbackHeight;

    const readCachedKbps = (): number => {
      if (!snap) return this.lastMeasuredBitrateKbps;
      let videoTx = 0;
      if (snap.peers) {
        for (const p of Object.values(snap.peers)) {
          if (typeof p?.txVideoBitrateKbps === 'number' && Number.isFinite(p.txVideoBitrateKbps)) {
            videoTx += p.txVideoBitrateKbps;
          }
        }
      }
      if (videoTx > 0) return Number(videoTx.toFixed(1));
      if (typeof snap.totalTxKbps === 'number' && Number.isFinite(snap.totalTxKbps)) {
        return Number(snap.totalTxKbps.toFixed(1));
      }
      return this.lastMeasuredBitrateKbps;
    };

    this.lastMeasuredBitrateKbps = readCachedKbps();
    if (!this.statsCollectInFlight && typeof this.webrtcMesh?.collectMediaStats === 'function') {
      this.statsCollectInFlight = true;
      void this.webrtcMesh
        .collectMediaStats()
        .then((snap) => {
          let videoTx = 0;
          if (snap?.peers) {
            for (const p of Object.values(snap.peers)) {
              if (typeof p?.txVideoBitrateKbps === 'number' && Number.isFinite(p.txVideoBitrateKbps)) {
                videoTx += p.txVideoBitrateKbps;
              }
            }
          }
          this.lastMeasuredBitrateKbps =
            videoTx > 0
              ? Number(videoTx.toFixed(1))
              : typeof snap?.totalTxKbps === 'number' && Number.isFinite(snap.totalTxKbps)
                ? Number(snap.totalTxKbps.toFixed(1))
                : this.lastMeasuredBitrateKbps;
        })
        .catch(() => undefined)
        .finally(() => {
          this.statsCollectInFlight = false;
        });
    }

    const measuredFps =
      this.video !== null ||
      this.canvas !== null ||
      (this.nativeCaptureClient !== null && this.nativeCaptureClient.active)
        ? frames / dt
        : meshTxFps > 0
          ? meshTxFps
          : Number(trackSettings?.frameRate ?? this.cfg?.fps ?? 0);
    this.ev.onStats({ measuredFps, bitrateKbps: this.lastMeasuredBitrateKbps, width, height });
  }

  private captureThumb(): void {
    if (this.stopped || this.isThumbFallbackDisabled()) {
      if (this.thumbTimer !== null && this.isThumbFallbackDisabled()) {
        globalThis.clearInterval(this.thumbTimer);
        this.thumbTimer = null;
      }
      return;
    }
    const srcEl: CanvasImageSource | null = this.canvas ?? (this.video && this.video.videoWidth > 0 ? this.video : null);
    if (!srcEl) return;
    if (!this.thumbCanvas) {
      this.thumbCanvas = document.createElement('canvas');
      this.thumbCanvas.width = 256;
      this.thumbCanvas.height = 144;
    }
    const g = this.thumbCanvas.getContext('2d');
    if (!g || typeof g.drawImage !== 'function' || typeof this.thumbCanvas.toBlob !== 'function') {
      return;
    }
    g.drawImage(srcEl, 0, 0, 256, 144);
    this.thumbCanvas.toBlob(
      (b) => {
        if (!b || this.stopped || this.isThumbFallbackDisabled()) return;
        void b.arrayBuffer().then((ab) => {
          if (!this.stopped && !this.isThumbFallbackDisabled()) {
            this.ev.onThumb(new Uint8Array(ab));
          }
        });
      },
      'image/jpeg',
      0.55,
    );
  }

  async stop(): Promise<void> {
    const wasActive = !this.stopped || this.stream !== null || this.nativeCaptureClient !== null || this.hybridAudioClient !== null;
    const prevBackend = this.captureBackendUsed;
    const prevSource = this.source;
    this.stopped = true;
    if (this.statsTimer !== null) globalThis.clearInterval(this.statsTimer);
    if (this.thumbTimer !== null) globalThis.clearInterval(this.thumbTimer);
    if (this.loopTimer !== null) globalThis.clearTimeout(this.loopTimer);
    this.statsTimer = this.thumbTimer = this.loopTimer = null;

    const prevClient = this.nativeCaptureClient;
    this.nativeCaptureClient = null;
    const prevAudio = this.hybridAudioClient;
    this.hybridAudioClient = null;

    if (this.stream) {
      for (const tr of this.stream.getTracks?.() ?? []) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
      this.stream = null;
    }
    this.teardownCounterVideo();
    if (this.canvas) {
      try {
        this.canvas.width = 0;
        this.canvas.height = 0;
      } catch {
        /* ignore */
      }
      this.canvas = null;
    }
    if (this.thumbCanvas) {
      try {
        this.thumbCanvas.width = 0;
        this.thumbCanvas.height = 0;
      } catch {
        /* ignore */
      }
      this.thumbCanvas = null;
    }
    this.lastMeasuredBitrateKbps = 0;
    this.statsCollectInFlight = false;
    this.source = 'IDLE';
    this.captureBackendUsed = 'idle';

    const cleanups: Array<Promise<unknown>> = [];
    if (prevClient) {
      cleanups.push(prevClient.stop().catch(() => undefined));
    }
    if (prevAudio) {
      cleanups.push(prevAudio.stop().catch(() => undefined));
    }
    if (cleanups.length > 0) {
      await Promise.all(cleanups);
    }
    if (wasActive) {
      logCallTelemetry('stream', 'stream_stop', {
        backend: prevBackend,
        source: prevSource,
      });
    }
  }
}
