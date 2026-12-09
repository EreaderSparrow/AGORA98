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

import {
  be32,
  be64,
  bs,
  concatBytes,
  fromUtf8,
  hkdfBytes,
  utf8,
} from './liveRelayClient';
import { isAnyWebRtcPeerMeshActive, type WebRtcPeerMesh } from './webrtcPeerMesh';

export type WebRtcRelayMeshHandle = Pick<
  WebRtcPeerMesh,
  'setRelayBaseUrl' | 'turnEnabled' | 'isPeerMeshActive'
>;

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
   SFrame 3-epoch key ring
   -------------------------------------------------------------------------- */

export const SFRAME_RING_SIZE = 3;
export const SFRAME_HEADER_BYTES = 20;

export class SFrameEpochEvicted extends Error {
  readonly epoch: number;
  constructor(epoch: number) {
    super(`SFrame epoch ${epoch} not in [E, E-1, E-2] ring`);
    this.name = 'SFrameEpochEvicted';
    this.epoch = epoch;
  }
}

interface LeafKey {
  key: CryptoKey;
  salt: Uint8Array;
}

export class SFrameKeyRing {
  private bases = new Map<number, Uint8Array>();
  private newest = -1;
  private leafKeys = new Map<string, Promise<LeafKey>>();

  install(epoch: number, base: Uint8Array): void {
    this.bases.set(epoch, base);
    this.newest = Math.max(this.newest, epoch);
    for (const e of [...this.bases.keys()]) {
      if (e <= this.newest - SFRAME_RING_SIZE) this.bases.delete(e);
    }
    for (const id of [...this.leafKeys.keys()]) {
      if (!this.bases.has(Number(id.split(':')[0]))) this.leafKeys.delete(id);
    }
  }

  epochs(): number[] {
    return [...this.bases.keys()].sort((a, b) => b - a);
  }

  newestEpoch(): number {
    return this.newest;
  }

  private keysFor(epoch: number, leaf: number): Promise<LeafKey> {
    const id = `${epoch}:${leaf}`;
    let p = this.leafKeys.get(id);
    if (!p) {
      const base = this.bases.get(epoch);
      if (!base) return Promise.reject(new SFrameEpochEvicted(epoch));
      p = (async () => {
        const m = await hkdfBytes(base, new Uint8Array(0), concatBytes(utf8('nt98-sframe-leaf'), be32(leaf)), 28);
        const key = await crypto.subtle.importKey('raw', bs(m.subarray(0, 16)), 'AES-GCM', false, [
          'encrypt',
          'decrypt',
        ]);
        return { key, salt: m.slice(16, 28) };
      })();
      this.leafKeys.set(id, p);
    }
    return p;
  }

  private static nonce(salt: Uint8Array, ctr: number): Uint8Array {
    const n = new Uint8Array(salt);
    const c8 = be64(ctr);
    for (let i = 0; i < 8; i++) n[4 + i] ^= c8[i];
    return n;
  }

  async encrypt(epoch: number, leaf: number, ctr: number, payload: Uint8Array): Promise<Uint8Array> {
    const { key, salt } = await this.keysFor(epoch, leaf);
    const hdr = concatBytes(be64(epoch), be32(leaf), be64(ctr));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: bs(SFrameKeyRing.nonce(salt, ctr)), additionalData: bs(hdr) },
        key,
        bs(payload),
      ),
    );
    return concatBytes(hdr, ct);
  }

  async decrypt(frame: Uint8Array): Promise<{ epoch: number; leaf: number; ctr: number; payload: Uint8Array }> {
    if (frame.length < SFRAME_HEADER_BYTES + 16) throw new Error('SFrame too short');
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const epoch = Number(dv.getBigUint64(0, false));
    const leaf = dv.getUint32(8, false);
    const ctr = Number(dv.getBigUint64(12, false));
    const { key, salt } = await this.keysFor(epoch, leaf);
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bs(SFrameKeyRing.nonce(salt, ctr)),
        additionalData: bs(frame.subarray(0, SFRAME_HEADER_BYTES)),
      },
      key,
      bs(frame.subarray(SFRAME_HEADER_BYTES)),
    );
    return { epoch, leaf, ctr, payload: new Uint8Array(pt) };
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
};

function clampPct(val: number): number {
  if (!Number.isFinite(val)) return 100;
  return Math.max(0, Math.min(200, val));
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
  private oscs: OscillatorNode[] = [];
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

  constructor(ev: VoiceEngineEvents) {
    this.ev = ev;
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
    try {
      this.workletNode?.port.postMessage({ type: 'suppressFallback', value: this.suppressRelayFallback });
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

  private syncInputGain(): void {
    if (this.inputGainNode) {
      this.inputGainNode.gain.value = this.micMuted ? 0 : this.inputGainPct / 100;
    }
  }

  private buildMicAudioConstraints(exactDeviceId: boolean): MediaTrackConstraints {
    return {
      deviceId: exactDeviceId && this.deviceId && this.deviceId !== 'default' ? { exact: this.deviceId } : undefined,
      channelCount: 1,
      echoCancellation: this.aecEnabled,
      noiseSuppression: this.rnnoiseEnabled,
      autoGainControl: this.agcEnabled,
      sampleRate: 48000,
    };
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
        nextStream = await navigator.mediaDevices.getUserMedia({ audio: this.buildMicAudioConstraints(true) });
      } catch (exactErr) {
        if (this.deviceId !== 'default') {
          nextStream = await navigator.mediaDevices.getUserMedia({ audio: this.buildMicAudioConstraints(false) });
        } else {
          throw exactErr;
        }
      }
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
      this.sourceNode = nextSource;
      this.nodes = [nextSource, this.inputGainNode];
      this.source = 'MIC';
      this.note = `Mic live @ ${this.ctx.sampleRate} Hz — ${this.workletNode ? 'AudioWorklet 2.67ms' : 'DSP'} gate + AGC`;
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
    const Ctor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) throw new Error('WebAudio unavailable');
    const ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
    this.ctx = ctx;
    await ctx.resume().catch(() => undefined);
    if (this.speakerDeviceId && this.speakerDeviceId !== 'default') {
      await this.setSpeakerDevice(this.speakerDeviceId);
    }

    let src: AudioNode | null = null;
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia unavailable');
      }
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: this.buildMicAudioConstraints(true) });
      } catch (exactErr) {
        if (this.deviceId && this.deviceId !== 'default') {
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: this.buildMicAudioConstraints(false),
          });
        } else {
          throw exactErr;
        }
      }
      src = ctx.createMediaStreamSource(this.stream);
      this.source = 'MIC';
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
    inputGain.gain.value = this.micMuted ? 0 : this.inputGainPct / 100;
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
  }

  private ingestFallbackMuLawSlice(
    mulaw: Uint8Array,
    sqL: number,
    sqR: number,
    peak: number,
    gateOpen: boolean,
  ): void {
    if (this.suppressRelayFallback || mulaw.length !== MULAW_FRAME_BYTES) return;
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
    this.oscs.push(lfo);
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
  analyser: AnalyserNode | null;
  timeBuf: Float32Array<ArrayBuffer> | null;
  el: HTMLAudioElement | null;
  onLevel?: (rms: number, peak: number) => void;
  rms: number;
  peak: number;
}

export class RemoteVoicePlayer {
  private nextAt = new Map<string, number>();
  private scheduled = new Map<string, Set<AudioBufferSourceNode>>();
  private remoteStreams = new Map<string, AttachedRemoteVoiceEntry>();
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
    const entry = this.remoteStreams.get(handle);
    if (!entry || this.muted) return { rms: 0, peak: 0 };
    return { rms: entry.rms, peak: entry.peak };
  }

  async setSpeakerDevice(speakerDeviceId: string): Promise<boolean> {
    this.speakerDeviceId = speakerDeviceId || 'default';
    const targetId = this.speakerDeviceId === 'default' ? '' : this.speakerDeviceId;
    const sinkCtx = this.ctx as AudioContextWithSinkId;

    if (typeof sinkCtx.setSinkId === 'function') {
      try {
        await sinkCtx.setSinkId(targetId);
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
        if (!this.sinkDest || !this.sinkAudioEl) {
          this.out.disconnect();
          this.routedToDirectDest = false;
          this.sinkDest = this.ctx.createMediaStreamDestination();
          this.out.connect(this.sinkDest);
          this.sinkAudioEl = new Audio();
          this.sinkAudioEl.srcObject = this.sinkDest.stream;
        }
        const mediaEl = this.sinkAudioEl as MediaElementWithSinkId;
        if (typeof mediaEl.setSinkId === 'function') {
          await mediaEl.setSinkId(targetId);
          await this.sinkAudioEl.play().catch(() => undefined);
          return true;
        }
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
    const buf = this.ctx.createBuffer(1, mulaw.length, 16000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < mulaw.length; i++) ch[i] = muLawToLinear(mulaw[i]) / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.out);
    const now = this.ctx.currentTime;
    let nextPlayTime = this.nextAt.get(handle) ?? 0;
    if (nextPlayTime < now + 0.02) nextPlayTime = now + REMOTE_VOICE_PRIME_LEAD_S;
    if (nextPlayTime - now > REMOTE_VOICE_MAX_LEAD_S) {
      this.stopScheduled(handle);
      nextPlayTime = now + REMOTE_VOICE_RESYNC_LEAD_S;
      this.resyncs++;
    }
    let set = this.scheduled.get(handle);
    if (!set) {
      set = new Set();
      this.scheduled.set(handle, set);
    }
    const live = set;
    live.add(src);
    src.onended = () => {
      live.delete(src);
    };
    src.start(nextPlayTime);
    this.nextAt.set(handle, nextPlayTime + buf.duration);
  }

  /** Number of latency-cap resyncs performed (diagnostics). */
  get latencyResyncs(): number {
    return this.resyncs;
  }

  private stopScheduled(handle: string): void {
    const set = this.scheduled.get(handle);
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
   * Route a remote WebRTC voice `MediaStream` through the same 0..200% `GainNode` / speaker sink
   * as the fallback lane, tagging `stream.__nt98WebAudioPumped = true` so UI `<audio>` elements
   * stay muted as pure stream pumps while sampling 20 Hz RMS/peak speaking levels via `AnalyserNode`.
   */
  attachRemoteStream(
    handle: string,
    stream: MediaStream,
    onLevel?: (rms: number, peak: number) => void,
  ): void {
    this.detachRemoteStream(handle);
    if (this.ctx.state === 'closed' || typeof this.ctx.createMediaStreamSource !== 'function') return;
    if (stream.getAudioTracks().length === 0) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }

    (stream as PumpedMediaStream).__nt98WebAudioPumped = true;

    let el: HTMLAudioElement | null = null;
    if (typeof Audio !== 'undefined') {
      // Chromium only pulls remote WebRTC audio into WebAudio while a media element consumes it.
      el = new Audio();
      el.muted = true;
      el.srcObject = stream;
      void el.play().catch(() => undefined);
    }

    const node = this.ctx.createMediaStreamSource(stream);
    node.connect(this.out);

    let analyser: AnalyserNode | null = null;
    let timeBuf: Float32Array<ArrayBuffer> | null = null;
    if (typeof this.ctx.createAnalyser === 'function') {
      analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.35;
      timeBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      node.connect(analyser);
    }

    this.remoteStreams.set(handle, {
      stream,
      node,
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
    const cur = this.remoteStreams.get(handle);
    if (!cur) return;
    (cur.stream as PumpedMediaStream).__nt98WebAudioPumped = false;
    try {
      cur.node.disconnect();
    } catch {
      /* ignore */
    }
    try {
      cur.analyser?.disconnect();
    } catch {
      /* ignore */
    }
    if (cur.el) {
      cur.el.pause();
      cur.el.srcObject = null;
    }
    this.remoteStreams.delete(handle);
    if (this.remoteStreams.size === 0) {
      this.stopMeterLoop();
    }
  }

  dispose(): void {
    this.stopMeterLoop();
    for (const h of [...this.scheduled.keys()]) this.stopScheduled(h);
    this.scheduled.clear();
    for (const h of [...this.remoteStreams.keys()]) this.detachRemoteStream(h);
    this.teardownSinkElement();
    this.out.disconnect();
    this.nextAt.clear();
  }
}

/* --------------------------------------------------------------------------
   Screen share engine (real getDisplayMedia + zero double-encode + telemetry)
   -------------------------------------------------------------------------- */

export interface ScreenStartConfig {
  width: number;
  height: number;
  fps: number;
  targetBitrateKbps: number;
  shareSystemAudio?: boolean;
  allowSyntheticFallback?: boolean;
  relayBaseUrl?: string | null;
  webrtcMesh?: WebRtcRelayMeshHandle | null;
}

export interface ScreenEngineEvents {
  /** One call per presented/rendered frame. */
  onFrame: (info: { index: number; width: number; height: number; tsMs: number }) => void;
  onStats: (s: { measuredFps: number; bitrateKbps: number; width: number; height: number }) => void;
  onThumb: (jpeg: Uint8Array) => void;
  onEnded: () => void;
}

export interface ScreenStartResult {
  stream: MediaStream;
  source: 'DISPLAY' | 'CANVAS-FALLBACK';
  note: string;
  width: number;
  height: number;
  codecLabel: string;
}

function detectPreferredWebRtcVideoCodecLabel(): string {
  if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      const mimes = (caps?.codecs ?? []).map((c) => String(c.mimeType ?? '').toUpperCase());
      if (mimes.some((m) => m.includes('AV1'))) return 'AV1';
      if (mimes.some((m) => m.includes('VP9'))) return 'VP9';
      if (mimes.some((m) => m.includes('H264'))) return 'H264';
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
  private ev: ScreenEngineEvents;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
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

  private syncThumbLoopState(): void {
    if (this.stopped) return;
    if (this.isThumbFallbackDisabled()) {
      if (this.thumbTimer !== null) {
        globalThis.clearInterval(this.thumbTimer);
        this.thumbTimer = null;
      }
    } else if (this.thumbTimer === null) {
      this.thumbTimer = globalThis.setInterval(() => this.captureThumb(), 500);
    }
  }

  /** Must be called directly from the click handler so getDisplayMedia keeps transient activation. */
  async start(cfg: ScreenStartConfig): Promise<ScreenStartResult> {
    this.cfg = cfg;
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

    const hasNativeDisplayMedia =
      typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    try {
      if (!hasNativeDisplayMedia) {
        throw new Error('getDisplayMedia unavailable on this platform');
      }
      const videoConstraints: MediaTrackConstraints = {
        width: { ideal: cfg.width },
        height: { ideal: cfg.height },
        frameRate: cfg.fps >= 60 ? { ideal: cfg.fps } : { ideal: cfg.fps, max: cfg.fps },
      };
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: videoConstraints,
          audio: cfg.shareSystemAudio
            ? {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
              }
            : false,
        } as MediaStreamConstraints);
      } catch (displayErr) {
        const errName = (displayErr as Error)?.name ?? '';
        // If user explicitly cancelled the OS picker, do not re-prompt; if WebView rejected display audio constraints, retry video-only
        if (
          !cfg.shareSystemAudio ||
          errName === 'NotAllowedError' ||
          errName === 'AbortError'
        ) {
          throw displayErr;
        }
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: videoConstraints,
          audio: false,
        } as MediaStreamConstraints);
      }
      this.source = 'DISPLAY';
      const t = stream.getVideoTracks()[0];
      // macOS WKWebView ScreenCaptureKit often ignores initial getDisplayMedia width/height/frameRate until applyConstraints is called on the live track
      try {
        await t.applyConstraints({
          width: { ideal: cfg.width },
          height: { ideal: cfg.height },
          frameRate: { ideal: cfg.fps },
        });
      } catch {
        /* OS capture surface kept native dimensions/refresh */
      }
      t.addEventListener('ended', () => {
        if (!this.stopped) this.ev.onEnded();
      });
      const s = t.getSettings();
      const hasAudioTrack = stream.getAudioTracks().length > 0;
      note = `OS capture ${s.width ?? '?'}x${s.height ?? '?'} @ ${Math.round(s.frameRate ?? 0)} fps${hasAudioTrack ? ' + System Audio' : ''} (requested ${cfg.width}x${cfg.height} @ ${cfg.fps})`;
      this.stream = stream;
      this.attachVideoCounter(stream);
    } catch (e) {
      const name = (e as Error)?.name ?? 'Error';
      if (!cfg.allowSyntheticFallback || (hasNativeDisplayMedia && (name === 'NotAllowedError' || name === 'AbortError'))) {
        this.stopped = true;
        this.source = 'IDLE';
        throw e;
      }
      this.source = 'CANVAS-FALLBACK';
      note = `Lab screen fallback (${name}) — animated ${cfg.fps} fps canvas telemetry stream`;
      stream = this.startCanvasStream(cfg);
      this.stream = stream;
    }

    const vt = stream.getVideoTracks()[0];
    const st = vt.getSettings();
    const width = this.canvas?.width ?? st.width ?? cfg.width;
    const height = this.canvas?.height ?? st.height ?? cfg.height;
    // Zero MediaRecorder double-encode: WebRTC PeerMesh hardware RTP encoder owns the single encode pass!
    const codecLabel = detectPreferredWebRtcVideoCodecLabel();
    this.lastStatAt = performance.now();
    this.statsTimer = globalThis.setInterval(() => {
      this.syncThumbLoopState();
      this.tickStats(width, height);
    }, 1000);
    // Only run the 2fps HTTP JPEG fallback loop when WebRTC PeerMesh / TURN is NOT active!
    this.syncThumbLoopState();
    return { stream, source: this.source as 'DISPLAY' | 'CANVAS-FALLBACK', note, width, height, codecLabel };
  }

  async applyConfig(cfg: ScreenStartConfig): Promise<void> {
    this.cfg = cfg;
    if (cfg.webrtcMesh !== undefined) {
      this.webrtcMesh = cfg.webrtcMesh;
    }
    if (cfg.relayBaseUrl !== undefined) {
      this.webrtcMesh?.setRelayBaseUrl(cfg.relayBaseUrl);
    }
    this.syncThumbLoopState();
    const t = this.stream?.getVideoTracks()[0];
    if (t && this.source === 'DISPLAY') {
      try {
        await t.applyConstraints({
          width: { ideal: cfg.width },
          height: { ideal: cfg.height },
          frameRate: { ideal: cfg.fps, max: cfg.fps },
        });
      } catch {
        /* display surfaces may refuse live re-constraint */
      }
    }
  }

  private attachVideoCounter(stream: MediaStream): void {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.srcObject = stream;
    this.video = v;
    void v.play().catch(() => undefined);
    const rvfc = (
      v as unknown as {
        requestVideoFrameCallback?: (cb: (now: number, meta: { width: number; height: number }) => void) => number;
      }
    ).requestVideoFrameCallback?.bind(v);
    const onFrame = (now: number, meta?: { width: number; height: number }) => {
      if (this.stopped) return;
      this.noteFrame(meta?.width ?? v.videoWidth, meta?.height ?? v.videoHeight, now);
      if (rvfc) rvfc(onFrame);
      else requestAnimationFrame((t) => onFrame(t));
    };
    if (rvfc) rvfc(onFrame);
    else requestAnimationFrame((t) => onFrame(t));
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

  private tickStats(fallbackWidth: number, fallbackHeight: number): void {
    const now = performance.now();
    const dt = (now - this.lastStatAt) / 1000;
    if (dt <= 0) return;
    const frames = this.frameIndex - this.framesAtLastStat;
    this.framesAtLastStat = this.frameIndex;
    this.lastStatAt = now;
    const width = (this.video && this.video.videoWidth > 0 ? this.video.videoWidth : this.canvas?.width) ?? fallbackWidth;
    const height =
      (this.video && this.video.videoHeight > 0 ? this.video.videoHeight : this.canvas?.height) ?? fallbackHeight;
    this.ev.onStats({ measuredFps: frames / dt, bitrateKbps: 0, width, height });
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
    if (!g) return;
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

  stop(): void {
    this.stopped = true;
    if (this.statsTimer !== null) globalThis.clearInterval(this.statsTimer);
    if (this.thumbTimer !== null) globalThis.clearInterval(this.thumbTimer);
    if (this.loopTimer !== null) globalThis.clearTimeout(this.loopTimer);
    this.statsTimer = this.thumbTimer = this.loopTimer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    this.stream = null;
    this.canvas = null;
    this.source = 'IDLE';
  }
}
