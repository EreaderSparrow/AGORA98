/* ==========================================================================
   NT98 (v0.5.5) — Native OS Capture Daemon -> Zero-Waste WebRTC MediaStream
   --------------------------------------------------------------------------
   - Polls `ipcPollNativeCapturePacket` at adaptive cadence:
       * Full `1000 / fps` ms cadence during active motion (`dirtyRatioBp > 0`)
       * Backs off to 12–15 Hz (~72 ms, ~13.9 Hz) after >500 ms of static
         `'unchanged'` frames, cutting idle IPC/CPU on 2010 laptops to ~0%
       * Snaps back to full `1000 / fps` ms on the VERY FIRST tick with
         `dirtyRatioBp > 0` or `status === 'frame'`!
   - Zero-GC Frame Ingestion:
       * Pre-allocates ONE `ImageData` (`reusedImageData`) per `(width, height)`
         and decodes `rgba8` base64 IN-PLACE directly into `reusedImageData.data`
         (`Uint8ClampedArray`) — ZERO per-frame `ArrayBuffer` allocations!
       * Uses `canvas.captureStream(0)` + explicit `videoTrack.requestFrame()`
         ONLY when `status === 'frame'`, so static screens push ZERO redundant
         frames into the WebRTC hardware encoder!
   - Zero-Alloc Stereo 48 kHz System/App Audio Ring Buffer:
       * Decodes `audioPcmS16LeBase64` (`s16le` stereo 48 kHz) into a reusable
         `Uint8Array` scratch buffer and feeds a pre-allocated ring-buffered
         `AudioWorkletNode` (with `ScriptProcessorNode` fallback) into a stereo
         `MediaStreamAudioDestinationNode` (`contentHint = 'music'`, zero echo).
   - 100% Node-25 native TypeScript strip-only compatible (zero npm deps).
   ========================================================================== */

import { logCallTelemetry } from './callTelemetryLogger';
import {
  type NativeBinaryFramePacket,
  type NativeCapturePacket,
  type NativeCaptureSessionInfo,
  type NativeCaptureSessionRequest,
  type NativeCaptureTargetDescriptor,
  ipcListNativeCaptureTargets,
  ipcPollNativeAudioPacketBin,
  ipcPollNativeCaptureFrameBin,
  ipcPollNativeCapturePacket,
  ipcStartNativeCaptureSession,
  ipcStopNativeCaptureSession,
  isNativeCaptureRuntimeAvailable,
} from './tauriIpc';

export const NATIVE_STATIC_BACKOFF_AFTER_MS = 500;
export const NATIVE_STATIC_POLL_INTERVAL_MS = 72; // ~13.9 Hz video poll when static (audio pumps independently at 10ms!)
export const NATIVE_AUDIO_PUMP_INTERVAL_MS = 10;  // 100 Hz dedicated lock-free stereo audio pump
const AUDIO_RING_FRAMES = 131072; // ~2,730 ms @ 48 kHz stereo (power of 2, absorbs main-thread jitter cleanly)
const AUDIO_RING_MASK = AUDIO_RING_FRAMES - 1;
const AUDIO_PREROLL_RECOVERY_FRAMES = 960; // 20 ms pre-roll recovery margin @ 48 kHz after an underrun
const WORKLET_POOL_SIZE = 16;
const WORKLET_CHUNK_MAX_FRAMES = 4800; // 100 ms @ 48 kHz

/* --------------------------------------------------------------------------
   Zero-Allocation Base64 -> Uint8Array / Uint8ClampedArray In-Place Decoder
   -------------------------------------------------------------------------- */

const B64_LUT = new Int16Array(256);
B64_LUT.fill(-1);
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LUT[B64_ALPHABET.charCodeAt(i)] = i;
}
B64_LUT['-'.charCodeAt(0)] = 62;
B64_LUT['_'.charCodeAt(0)] = 63;
B64_LUT['='.charCodeAt(0)] = -2;
B64_LUT[' '.charCodeAt(0)] = -3;
B64_LUT['\n'.charCodeAt(0)] = -3;
B64_LUT['\r'.charCodeAt(0)] = -3;
B64_LUT['\t'.charCodeAt(0)] = -3;

type Uint8WithSetFromBase64 = Uint8Array & {
  setFromBase64?: (b64: string) => { read: number; written: number };
};

/**
 * Decodes `b64` directly into `out` without allocating intermediate `atob` strings
 * or temporary `Uint8Array` buffers. Returns the exact number of bytes written.
 */
export function decodeBase64IntoScratch(
  b64: string,
  out: Uint8ClampedArray | Uint8Array,
): number {
  if (!b64 || out.byteLength === 0) return 0;

  const u8View =
    out instanceof Uint8Array
      ? (out as Uint8WithSetFromBase64)
      : (new Uint8Array(out.buffer, out.byteOffset, out.byteLength) as Uint8WithSetFromBase64);

  if (typeof u8View.setFromBase64 === 'function') {
    try {
      const res = u8View.setFromBase64(b64);
      if (res && typeof res.written === 'number') {
        return res.written;
      }
    } catch {
      /* fall through to lookup loop (e.g. URL-safe alphabet or trailing whitespace) */
    }
  }

  const len = b64.length;
  const cap = out.length;
  let w = 0;
  let acc = 0;
  let bits = 0;

  for (let i = 0; i < len; i++) {
    const code = b64.charCodeAt(i);
    if (code >= 256) continue;
    const v = B64_LUT[code];
    if (v < 0) {
      if (v === -2) break; // '=' padding
      continue;
    }
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (w >= cap) return w;
      out[w++] = (acc >> bits) & 0xff;
    }
  }
  return w;
}

export function swizzleBgraToRgbaInPlace(buf: Uint8ClampedArray | Uint8Array, byteLen: number): void {
  const limit = Math.min(buf.length, byteLen) - 3;
  for (let i = 0; i <= limit; i += 4) {
    const b = buf[i];
    buf[i] = buf[i + 2];
    buf[i + 2] = b;
  }
}

/* --------------------------------------------------------------------------
   Global Stream-to-Dirty-Activity Registry (Consumed by PerceptualVideoOptimizer)
   -------------------------------------------------------------------------- */

export interface NativeCaptureActivitySample {
  sessionId: string;
  streamId: string;
  frameSeq: number;
  status: string;
  dirtyRatioBp: number;
  width: number;
  height: number;
  pollIntervalMs: number;
  staticDurationMs: number;
  skippedStaticFrames: number;
  captureCpuUs: number;
  tsMs: number;
}

type CaptureActivityListener = (sample: NativeCaptureActivitySample) => void;

const captureActivityListeners = new Set<CaptureActivityListener>();
const latestActivityByStreamId = new Map<string, NativeCaptureActivitySample>();

export function subscribeNativeCaptureActivity(listener: CaptureActivityListener): () => void {
  captureActivityListeners.add(listener);
  return () => {
    captureActivityListeners.delete(listener);
  };
}

export function getLatestCaptureActivityForStream(streamId: string): NativeCaptureActivitySample | null {
  return latestActivityByStreamId.get(streamId) ?? null;
}

function emitCaptureActivity(sample: NativeCaptureActivitySample): void {
  if (sample.streamId) {
    latestActivityByStreamId.set(sample.streamId, sample);
    if (latestActivityByStreamId.size > 16) {
      const oldest = latestActivityByStreamId.keys().next().value;
      if (oldest !== undefined) latestActivityByStreamId.delete(oldest);
    }
  }
  for (const fn of [...captureActivityListeners]) {
    try {
      fn(sample);
    } catch {
      /* listener errors must not interrupt capture */
    }
  }
}

/* --------------------------------------------------------------------------
   Zero-Alloc Ring-Buffered Stereo AudioWorklet Source
   -------------------------------------------------------------------------- */

const NATIVE_LOOPBACK_WORKLET_NAME = 'nt98-native-loopback-proc';

const NATIVE_LOOPBACK_WORKLET_CODE = `
class Nt98NativeLoopbackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = ${AUDIO_RING_FRAMES};
    this.mask = ${AUDIO_RING_MASK};
    this.preRollTarget = ${AUDIO_PREROLL_RECOVERY_FRAMES};
    this.ringL = new Float32Array(this.cap);
    this.ringR = new Float32Array(this.cap);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.underrunFade = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.recoveringUnderrun = false;
    this.recoveryWaitQuanta = 0;
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d) return;
      if (d.op === 'flush') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.underrunFade = 0;
        this.lastL = 0;
        this.lastR = 0;
        this.recoveringUnderrun = false;
        this.recoveryWaitQuanta = 0;
        return;
      }
      if (!(d.pcmBuf instanceof ArrayBuffer)) return;
      const frames = d.frames | 0;
      const channels = d.channels === 1 ? 1 : 2;
      const f32 = new Float32Array(d.pcmBuf);
      if (frames > 0) {
        const used = (this.writeIdx - this.readIdx) & this.mask;
        const free = this.cap - 1 - used;
        if (frames > free) {
          const drop = frames - free;
          this.readIdx = (this.readIdx + drop) & this.mask;
        }
        let w = this.writeIdx;
        if (channels === 2) {
          for (let i = 0; i < frames; i++) {
            this.ringL[w] = f32[i * 2];
            this.ringR[w] = f32[i * 2 + 1];
            w = (w + 1) & this.mask;
          }
        } else {
          for (let i = 0; i < frames; i++) {
            const s = f32[i];
            this.ringL[w] = s;
            this.ringR[w] = s;
            w = (w + 1) & this.mask;
          }
        }
        this.writeIdx = w;
      }
      this.port.postMessage({ returnBuf: d.pcmBuf }, [d.pcmBuf]);
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const n = outL.length;
    let r = this.readIdx;
    const w = this.writeIdx;
    const avail = (w - r) & this.mask;

    if (this.recoveringUnderrun) {
      if (avail >= this.preRollTarget || this.recoveryWaitQuanta >= 4) {
        this.recoveringUnderrun = false;
        this.recoveryWaitQuanta = 0;
      } else {
        if (avail > 0) this.recoveryWaitQuanta++;
        for (let i = 0; i < n; i++) {
          this.lastL *= 0.92;
          this.lastR *= 0.92;
          outL[i] = this.lastL;
          if (outR) outR[i] = this.lastR;
        }
        return true;
      }
    }

    for (let i = 0; i < n; i++) {
      if (r !== w) {
        const gain = this.underrunFade < 32 ? (++this.underrunFade) / 32 : 1.0;
        const sl = this.ringL[r] * gain;
        const sr = this.ringR[r] * gain;
        this.lastL = sl;
        this.lastR = sr;
        outL[i] = sl;
        if (outR) outR[i] = sr;
        r = (r + 1) & this.mask;
      } else {
        this.underrunFade = 0;
        this.recoveringUnderrun = true;
        this.recoveryWaitQuanta = 0;
        this.lastL *= 0.92;
        this.lastR *= 0.92;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
      }
    }
    this.readIdx = r;
    return true;
  }
}
registerProcessor('${NATIVE_LOOPBACK_WORKLET_NAME}', Nt98NativeLoopbackProcessor);
`;

interface NativeAudioPipeline {
  track: MediaStreamTrack;
  pushS16LeBase64: (b64: string, channels: number) => void;
  pushS16LeBytes: (bytes: Uint8Array, channels: number) => void;
  setEnabled: (enabled: boolean) => void;
  flush: () => void;
  dispose: () => void;
}

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

async function createNativeLoopbackAudioPipeline(sampleRate: number): Promise<NativeAudioPipeline | null> {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return null;

  let ctx: AudioContext;
  try {
    ctx = new Ctor({ sampleRate: sampleRate || 48000, latencyHint: 'interactive' });
  } catch {
    try {
      ctx = new Ctor();
    } catch {
      return null;
    }
  }

  if (ctx.state !== 'running') {
    await Promise.race([
      ctx.resume().catch(() => undefined),
      new Promise<void>((r) => globalThis.setTimeout(r, 200)),
    ]);
  }

  if (typeof ctx.createMediaStreamDestination !== 'function') {
    void ctx.close().catch(() => undefined);
    return null;
  }

  const dest = ctx.createMediaStreamDestination();
  try {
    dest.channelCount = 2;
  } catch {
    /* ignore read-only channelCount in mocks */
  }

  // Silent clock anchor so WebKit/WKWebView continuously pumps the MediaStreamDestination graph with zero local echo
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;
  silentGain.connect(ctx.destination);

  // Reusable PCM byte scratch buffer (64 KB = 16,384 stereo s16le frames = 341 ms @ 48 kHz)
  let pcmByteScratch = new Uint8Array(65536);
  let pcmView = new DataView(pcmByteScratch.buffer);

  const ensurePcmScratchCapacity = (neededBytes: number): void => {
    if (neededBytes <= pcmByteScratch.byteLength) return;
    let nextCap = pcmByteScratch.byteLength;
    while (nextCap < neededBytes) nextCap *= 2;
    pcmByteScratch = new Uint8Array(nextCap);
    pcmView = new DataView(pcmByteScratch.buffer);
  };

  let workletNode: AudioWorkletNode | null = null;
  let workletBlobUrl: string | null = null;
  const workletPool: ArrayBuffer[] = [];

  const AudioWorkletNodeCtor = (globalThis as unknown as { AudioWorkletNode?: typeof AudioWorkletNode })
    .AudioWorkletNode;

  if (
    typeof AudioWorkletNodeCtor === 'function' &&
    ctx.audioWorklet &&
    typeof ctx.audioWorklet.addModule === 'function' &&
    typeof Blob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    try {
      const blob = new Blob([NATIVE_LOOPBACK_WORKLET_CODE], { type: 'application/javascript' });
      workletBlobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNodeCtor(ctx, NATIVE_LOOPBACK_WORKLET_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      for (let i = 0; i < WORKLET_POOL_SIZE; i++) {
        workletPool.push(new ArrayBuffer(WORKLET_CHUNK_MAX_FRAMES * 2 * 4));
      }
      workletNode.port.onmessage = (ev: MessageEvent<{ returnBuf?: ArrayBuffer }>) => {
        const ret = ev.data?.returnBuf;
        if (ret instanceof ArrayBuffer && workletPool.length < WORKLET_POOL_SIZE * 2) {
          workletPool.push(ret);
        }
      };
      workletNode.connect(dest);
      workletNode.connect(silentGain);
    } catch {
      if (workletBlobUrl) {
        try {
          URL.revokeObjectURL(workletBlobUrl);
        } catch {
          /* ignore */
        }
        workletBlobUrl = null;
      }
      workletNode = null;
    }
  }

  // Fallback main-thread zero-alloc ring buffer for ScriptProcessorNode
  let scriptNode: ScriptProcessorNode | null = null;
  const ringL = workletNode ? null : new Float32Array(AUDIO_RING_FRAMES);
  const ringR = workletNode ? null : new Float32Array(AUDIO_RING_FRAMES);
  let ringRead = 0;
  let ringWrite = 0;
  let underrunFade = 0;
  let lastScriptL = 0;
  let lastScriptR = 0;

  if (!workletNode && typeof ctx.createScriptProcessor === 'function') {
    try {
      scriptNode = ctx.createScriptProcessor(1024, 0, 2);
      scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
        const outBuf = ev.outputBuffer;
        const outL = outBuf.getChannelData(0);
        const outR = outBuf.numberOfChannels > 1 ? outBuf.getChannelData(1) : null;
        const n = outL.length;
        let r = ringRead;
        const w = ringWrite;
        for (let i = 0; i < n; i++) {
          if (r !== w && ringL && ringR) {
            const gain = underrunFade < 32 ? ++underrunFade / 32 : 1.0;
            const sl = ringL[r] * gain;
            const sr = ringR[r] * gain;
            lastScriptL = sl;
            lastScriptR = sr;
            outL[i] = sl;
            if (outR) outR[i] = sr;
            r = (r + 1) & AUDIO_RING_MASK;
          } else {
            underrunFade = 0;
            lastScriptL *= 0.92;
            lastScriptR *= 0.92;
            outL[i] = lastScriptL;
            if (outR) outR[i] = lastScriptR;
          }
        }
        ringRead = r;
      };
      scriptNode.connect(dest);
      scriptNode.connect(silentGain);
    } catch {
      scriptNode = null;
    }
  }

  const outTrack = dest.stream.getAudioTracks?.()[0] ?? null;
  if (!outTrack) {
    void ctx.close().catch(() => undefined);
    return null;
  }

  if ('contentHint' in outTrack) {
    try {
      (outTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'music';
    } catch {
      /* ignore read-only stub */
    }
  }

  let disposed = false;

  const ingestPcmView = (view: DataView, byteLen: number, rawChannels: number): void => {
    if (disposed || byteLen <= 0 || outTrack.enabled === false) return;
    const ch = rawChannels === 1 ? 1 : 2;
    const bytesPerFrame = ch * 2;
    const totalFrames = Math.floor(byteLen / bytesPerFrame);
    if (totalFrames <= 0) return;

    if (workletNode) {
      let offsetFrames = 0;
      while (offsetFrames < totalFrames) {
        const chunkFrames = Math.min(WORKLET_CHUNK_MAX_FRAMES, totalFrames - offsetFrames);
        const neededBytes = chunkFrames * ch * 4;
        let transferBuf = workletPool.pop();
        if (!transferBuf || transferBuf.byteLength < neededBytes) {
          transferBuf = new ArrayBuffer(Math.max(WORKLET_CHUNK_MAX_FRAMES * 2 * 4, neededBytes));
        }
        const f32 = new Float32Array(transferBuf);
        let bytePos = offsetFrames * bytesPerFrame;
        const samples = chunkFrames * ch;
        for (let s = 0; s < samples; s++) {
          f32[s] = view.getInt16(bytePos, true) / 32768;
          bytePos += 2;
        }
        try {
          workletNode.port.postMessage(
            { pcmBuf: transferBuf, frames: chunkFrames, channels: ch },
            [transferBuf],
          );
        } catch {
          break;
        }
        offsetFrames += chunkFrames;
      }
      return;
    }

    if (ringL && ringR) {
      const used = (ringWrite - ringRead) & AUDIO_RING_MASK;
      const free = AUDIO_RING_FRAMES - 1 - used;
      if (totalFrames > free) {
        ringRead = (ringRead + (totalFrames - free)) & AUDIO_RING_MASK;
      }
      let w = ringWrite;
      let bytePos = 0;
      if (ch === 2) {
        for (let i = 0; i < totalFrames; i++) {
          ringL[w] = view.getInt16(bytePos, true) / 32768;
          ringR[w] = view.getInt16(bytePos + 2, true) / 32768;
          bytePos += 4;
          w = (w + 1) & AUDIO_RING_MASK;
        }
      } else {
        for (let i = 0; i < totalFrames; i++) {
          const sample = view.getInt16(bytePos, true) / 32768;
          ringL[w] = sample;
          ringR[w] = sample;
          bytePos += 2;
          w = (w + 1) & AUDIO_RING_MASK;
        }
      }
      ringWrite = w;
    }
  };

  const flushRing = (): void => {
    ringRead = 0;
    ringWrite = 0;
    underrunFade = 0;
    lastScriptL = 0;
    lastScriptR = 0;
    if (workletNode) {
      try {
        workletNode.port.postMessage({ op: 'flush' });
      } catch {
        /* ignore */
      }
    }
  };

  return {
    track: outTrack,
    pushS16LeBase64: (b64: string, rawChannels: number): void => {
      if (disposed || !b64 || outTrack.enabled === false) return;
      const maxDecoded = Math.ceil((b64.length * 3) / 4) + 4;
      ensurePcmScratchCapacity(maxDecoded);
      const byteLen = decodeBase64IntoScratch(b64, pcmByteScratch);
      ingestPcmView(pcmView, byteLen, rawChannels);
    },
    pushS16LeBytes: (bytes: Uint8Array, rawChannels: number): void => {
      if (disposed || !bytes || bytes.byteLength === 0 || outTrack.enabled === false) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      ingestPcmView(view, bytes.byteLength, rawChannels);
    },
    setEnabled: (enabled: boolean): void => {
      outTrack.enabled = Boolean(enabled);
      if (!enabled) {
        flushRing();
      }
    },
    flush: flushRing,
    dispose: (): void => {
      if (disposed) return;
      flushRing();
      disposed = true;
      workletPool.length = 0;
      try {
        if (workletNode) {
          workletNode.port.onmessage = null;
          workletNode.disconnect();
        }
      } catch {
        /* ignore */
      }
      try {
        if (scriptNode) {
          scriptNode.onaudioprocess = null;
          scriptNode.disconnect();
        }
      } catch {
        /* ignore */
      }
      try {
        silentGain.disconnect();
      } catch {
        /* ignore */
      }
      if (workletBlobUrl) {
        try {
          URL.revokeObjectURL(workletBlobUrl);
        } catch {
          /* ignore */
        }
        workletBlobUrl = null;
      }
      try {
        outTrack.stop();
      } catch {
        /* ignore */
      }
      void ctx.close().catch(() => undefined);
    },
  };
}

/* --------------------------------------------------------------------------
   NativeOsCaptureClient — Adaptive Poll + Zero-GC Canvas + Stereo Audio
   -------------------------------------------------------------------------- */

export interface NativeOsCaptureStartOptions {
  targetId?: string | null;
  width: number;
  height: number;
  fps: number;
  captureVideo?: boolean;
  captureAudio?: boolean;
  excludeSelfAudio?: boolean;
  audioTargetPid?: number | null;
  lowRamEcoMode?: boolean;
  onFrame?: (info: { index: number; width: number; height: number; tsMs: number; dirtyRatioBp: number }) => void;
  onActivity?: (sample: NativeCaptureActivitySample) => void;
  onEnded?: () => void;
}

export interface NativeOsCaptureStartResult {
  stream: MediaStream;
  session: NativeCaptureSessionInfo;
  width: number;
  height: number;
  hasAudioTrack: boolean;
  note: string;
}

export interface NativeOsCaptureTelemetry {
  active: boolean;
  sessionId: string | null;
  backend: string;
  width: number;
  height: number;
  targetFps: number;
  currentPollIntervalMs: number;
  currentPollHz: number;
  framesRendered: number;
  skippedStaticFrames: number;
  lastDirtyRatioBp: number;
  staticDurationMs: number;
  captureCpuUs: number;
  reusedScratchBytes: number;
  scratchBufferAllocations: number;
}

type CanvasCaptureTrackWithRequestFrame = MediaStreamTrack & {
  requestFrame?: () => void;
};

interface WebCodecsVideoFrameInit {
  format: 'RGBA' | 'RGBX' | 'BGRA' | 'BGRX';
  codedWidth: number;
  codedHeight: number;
  timestamp: number;
}

interface WebCodecsVideoFrame {
  close(): void;
}

type WebCodecsVideoFrameCtor = new (
  data: BufferSource | Uint8Array | Uint8ClampedArray,
  init: WebCodecsVideoFrameInit,
) => WebCodecsVideoFrame;

type MediaStreamTrackGeneratorLike = MediaStreamTrack & {
  writable: WritableStream<WebCodecsVideoFrame>;
};

type MediaStreamTrackGeneratorCtor = new (init: {
  kind: 'video' | 'audio';
}) => MediaStreamTrackGeneratorLike;

function resolveWebCodecsTrackGenerator(): {
  TrackGenerator: MediaStreamTrackGeneratorCtor;
  VideoFrameCtor: WebCodecsVideoFrameCtor;
} | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as {
    MediaStreamTrackGenerator?: MediaStreamTrackGeneratorCtor;
    VideoFrame?: WebCodecsVideoFrameCtor;
  };
  if (typeof g.MediaStreamTrackGenerator === 'function' && typeof g.VideoFrame === 'function') {
    return {
      TrackGenerator: g.MediaStreamTrackGenerator,
      VideoFrameCtor: g.VideoFrame,
    };
  }
  return null;
}

export const NATIVE_FIRST_FRAME_HANDSHAKE_TIMEOUT_MS = 900;
const NATIVE_FIRST_FRAME_HANDSHAKE_POLL_MS = 30;

export type TaggedNativeMediaStream = MediaStream & {
  __nt98NativeCaptureClient?: NativeOsCaptureClient;
  __nt98SourceCanvas?: HTMLCanvasElement;
};

export class NativeOsCaptureClient {
  private sessionInfo: NativeCaptureSessionInfo | null = null;
  private opts: NativeOsCaptureStartOptions | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private trackGeneratorWriter: WritableStreamDefaultWriter<WebCodecsVideoFrame> | null = null;
  private videoFrameCtor: WebCodecsVideoFrameCtor | null = null;
  private lastVideoFrameTsUs = 0;
  private frameWidth = 0;
  private frameHeight = 0;
  private fatalCaptureError: string | null = null;
  private reusedImageData: ImageData | null = null;
  private frameScratch: Uint8ClampedArray | null = null;
  private scratchAllocCount = 0;
  private stream: TaggedNativeMediaStream | null = null;
  private canvasStream: (MediaStream & { requestFrame?: () => void }) | null = null;
  private videoTrack: CanvasCaptureTrackWithRequestFrame | null = null;
  private audioPipeline: NativeAudioPipeline | null = null;
  private pollTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private audioPumpTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private pollInFlight = false;
  private audioPollInFlight = false;
  private binaryFrameSupported: boolean | null = null;
  private binaryAudioSupported: boolean | null = null;
  private stopped = true;
  private lastFrameSeq = 0;
  private framesRendered = 0;
  private skippedStaticFrames = 0;
  private lastDirtyRatioBp = 10_000;
  private captureCpuUs = 0;
  private unchangedSinceMs: number | null = null;
  private currentPollIntervalMs = 16;

  get active(): boolean {
    return !this.stopped && this.sessionInfo !== null;
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  getFrameDimensions(): { width: number; height: number } {
    return {
      width: this.frameWidth || this.canvas?.width || this.sessionInfo?.actualWidth || 0,
      height: this.frameHeight || this.canvas?.height || this.sessionInfo?.actualHeight || 0,
    };
  }

  getStream(): MediaStream | null {
    return this.stream;
  }

  getSessionInfo(): NativeCaptureSessionInfo | null {
    return this.sessionInfo;
  }

  getTelemetry(): NativeOsCaptureTelemetry {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const staticMs = this.unchangedSinceMs !== null ? Math.max(0, Math.round(now - this.unchangedSinceMs)) : 0;
    const dims = this.getFrameDimensions();
    return {
      active: this.active,
      sessionId: this.sessionInfo?.sessionId ?? null,
      backend: this.sessionInfo?.backend ?? 'idle',
      width: dims.width,
      height: dims.height,
      targetFps: this.opts?.fps ?? this.sessionInfo?.targetFps ?? 0,
      currentPollIntervalMs: this.currentPollIntervalMs,
      currentPollHz:
        this.currentPollIntervalMs > 0 ? Number((1000 / this.currentPollIntervalMs).toFixed(1)) : 0,
      framesRendered: this.framesRendered,
      skippedStaticFrames: this.skippedStaticFrames,
      lastDirtyRatioBp: this.lastDirtyRatioBp,
      staticDurationMs: staticMs,
      captureCpuUs: this.captureCpuUs,
      reusedScratchBytes: this.frameScratch?.byteLength ?? 0,
      scratchBufferAllocations: this.scratchAllocCount,
    };
  }

  async start(opts: NativeOsCaptureStartOptions): Promise<NativeOsCaptureStartResult | null> {
    await this.stop();
    if (!isNativeCaptureRuntimeAvailable()) {
      return null;
    }
    const wantVideo = opts.captureVideo !== false;
    const webCodecs = wantVideo ? resolveWebCodecsTrackGenerator() : null;
    if (
      wantVideo &&
      !webCodecs &&
      (typeof document === 'undefined' || typeof document.createElement !== 'function')
    ) {
      return null;
    }

    let resolvedTargetId = String(opts.targetId ?? '').trim();
    let inferredAudioPid = opts.audioTargetPid ?? null;
    let selectedDescriptor: NativeCaptureTargetDescriptor | null = null;

    if (wantVideo && (!resolvedTargetId || inferredAudioPid === null)) {
      const targets = await ipcListNativeCaptureTargets().catch((): NativeCaptureTargetDescriptor[] => []);
      if (!resolvedTargetId) {
        const primaryDisplay = targets.find((t) => t.kind === 'display') ?? targets[0];
        resolvedTargetId = primaryDisplay?.id ?? 'display:primary';
        selectedDescriptor = primaryDisplay ?? null;
      } else {
        selectedDescriptor = targets.find((t) => t.id === resolvedTargetId) ?? null;
      }
      if (inferredAudioPid === null && selectedDescriptor?.kind === 'window' && selectedDescriptor.pid) {
        inferredAudioPid = selectedDescriptor.pid;
      }
    } else if (!resolvedTargetId) {
      resolvedTargetId = 'audio:loopback';
    }

    const req: NativeCaptureSessionRequest = {
      targetId: resolvedTargetId,
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
      captureVideo: wantVideo,
      captureAudio: Boolean(opts.captureAudio),
      excludeSelfAudio: opts.excludeSelfAudio ?? true,
      audioTargetPid: inferredAudioPid,
      lowRamEcoMode: opts.lowRamEcoMode,
    };

    const session = await ipcStartNativeCaptureSession(req);
    if (!session) {
      return null;
    }

    // Audio-Only Hybrid Fast Path: pairs Zero-Copy OS GPU `getDisplayMedia` video with isolated native stereo loopback!
    if (!wantVideo) {
      let audioPipeline: NativeAudioPipeline | null = null;
      if (opts.captureAudio && session.audioActive) {
        audioPipeline = await createNativeLoopbackAudioPipeline(session.audioSampleRate || 48000);
      }
      if (!audioPipeline?.track) {
        await ipcStopNativeCaptureSession(session.sessionId).catch(() => false);
        return null;
      }
      let outStream: TaggedNativeMediaStream;
      if (typeof MediaStream === 'function') {
        outStream = new MediaStream([audioPipeline.track]) as TaggedNativeMediaStream;
      } else {
        outStream = {
          id: `nt98-audio-only-${session.sessionId}`,
          getTracks: () => (audioPipeline ? [audioPipeline.track] : []),
          getAudioTracks: () => (audioPipeline ? [audioPipeline.track] : []),
          getVideoTracks: () => [],
        } as unknown as TaggedNativeMediaStream;
      }
      outStream.__nt98NativeCaptureClient = this;
      this.opts = { ...opts, targetId: resolvedTargetId, audioTargetPid: inferredAudioPid, captureVideo: false };
      this.sessionInfo = session;
      this.stream = outStream;
      this.audioPipeline = audioPipeline;
      this.stopped = false;
      this.binaryAudioSupported = null;
      this.binaryFrameSupported = false;

      const origAudioStop = audioPipeline.track.stop.bind(audioPipeline.track);
      audioPipeline.track.stop = () => {
        origAudioStop();
        if (!this.stopped) {
          void this.stop();
        }
      };

      await this.pollAudioOnce();
      if (!this.stopped) {
        this.scheduleNextAudioPoll(NATIVE_AUDIO_PUMP_INTERVAL_MS);
      }
      return {
        stream: outStream,
        session,
        width: 0,
        height: 0,
        hasAudioTrack: true,
        note: session.note || `Hybrid Native Stereo Audio Loopback (${session.backend})`,
      };
    }

    const initW = Math.max(2, session.actualWidth || opts.width);
    const initH = Math.max(2, session.actualHeight || opts.height);
    const targetCaptureFps = Math.max(1, session.targetFps || opts.fps);

    let canvas: HTMLCanvasElement | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;
    let canvasStream: (MediaStream & { requestFrame?: () => void }) | null = null;
    let videoTrack: CanvasCaptureTrackWithRequestFrame | null = null;
    let trackGeneratorWriter: WritableStreamDefaultWriter<WebCodecsVideoFrame> | null = null;
    let videoFrameCtor: WebCodecsVideoFrameCtor | null = null;

    // Fast Path (Chromium / Windows Edge WebView2): WebCodecs VideoFrame -> MediaStreamTrackGenerator
    // Feeds RGBA frames straight into MediaFoundation NVENC/AMF/QSV hardware encoders with ZERO 2D canvas putImageData!
    if (webCodecs) {
      try {
        const generator = new webCodecs.TrackGenerator({ kind: 'video' });
        trackGeneratorWriter = generator.writable.getWriter();
        videoFrameCtor = webCodecs.VideoFrameCtor;
        videoTrack = generator as CanvasCaptureTrackWithRequestFrame;
      } catch {
        trackGeneratorWriter = null;
        videoFrameCtor = null;
        videoTrack = null;
      }
    }

    // Fallback Path (WebKit / Firefox / Non-WebCodecs environments): Demand-driven 2D <canvas> captureStream(0)
    if (!videoTrack) {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        await ipcStopNativeCaptureSession(session.sessionId).catch(() => false);
        return null;
      }
      canvas = document.createElement('canvas');
      canvas.width = initW;
      canvas.height = initH;
      ctx2d =
        (canvas.getContext('2d', {
          alpha: false,
          desynchronized: true,
        } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null) ??
        canvas.getContext('2d', { alpha: false });

      if (!ctx2d || typeof canvas.captureStream !== 'function') {
        await ipcStopNativeCaptureSession(session.sessionId).catch(() => false);
        return null;
      }

      let rawCanvasStream: MediaStream;
      try {
        rawCanvasStream = canvas.captureStream(0);
      } catch {
        rawCanvasStream = canvas.captureStream(targetCaptureFps);
      }

      videoTrack = (rawCanvasStream.getVideoTracks?.()[0] ?? null) as CanvasCaptureTrackWithRequestFrame | null;
      if (
        videoTrack &&
        typeof videoTrack.requestFrame !== 'function' &&
        typeof (rawCanvasStream as MediaStream & { requestFrame?: () => void }).requestFrame !== 'function'
      ) {
        try {
          for (const tr of rawCanvasStream.getTracks?.() ?? []) tr.stop();
        } catch {
          /* ignore */
        }
        rawCanvasStream = canvas.captureStream(targetCaptureFps);
        videoTrack = (rawCanvasStream.getVideoTracks?.()[0] ?? null) as CanvasCaptureTrackWithRequestFrame | null;
      }
      canvasStream = rawCanvasStream as MediaStream & { requestFrame?: () => void };
    }

    if (!videoTrack) {
      if (trackGeneratorWriter) {
        await trackGeneratorWriter.close().catch(() => undefined);
      }
      await ipcStopNativeCaptureSession(session.sessionId).catch(() => false);
      return null;
    }

    if ('contentHint' in videoTrack) {
      try {
        (videoTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'detail';
      } catch {
        /* ignore read-only stub */
      }
    }

    let audioPipeline: NativeAudioPipeline | null = null;
    if (opts.captureAudio && session.audioActive) {
      audioPipeline = await createNativeLoopbackAudioPipeline(session.audioSampleRate || 48000);
    }

    let outStream: TaggedNativeMediaStream;
    if (typeof MediaStream === 'function') {
      outStream = new MediaStream(
        audioPipeline?.track ? [videoTrack, audioPipeline.track] : [videoTrack],
      ) as TaggedNativeMediaStream;
    } else if (canvasStream) {
      outStream = canvasStream as TaggedNativeMediaStream;
      if (audioPipeline?.track && typeof outStream.addTrack === 'function') {
        outStream.addTrack(audioPipeline.track);
      }
    } else {
      outStream = {
        id: `nt98-webcodecs-${session.sessionId}`,
        getTracks: () => (audioPipeline?.track ? [videoTrack!, audioPipeline.track] : [videoTrack!]),
        getVideoTracks: () => [videoTrack!],
        getAudioTracks: () => (audioPipeline?.track ? [audioPipeline.track] : []),
      } as unknown as TaggedNativeMediaStream;
    }
    outStream.__nt98NativeCaptureClient = this;
    if (canvas) {
      outStream.__nt98SourceCanvas = canvas;
    }

    this.opts = { ...opts, targetId: resolvedTargetId, audioTargetPid: inferredAudioPid };
    this.sessionInfo = session;
    this.canvas = canvas;
    this.ctx2d = ctx2d;
    this.trackGeneratorWriter = trackGeneratorWriter;
    this.videoFrameCtor = videoFrameCtor;
    this.lastVideoFrameTsUs = 0;
    this.frameWidth = initW;
    this.frameHeight = initH;
    this.fatalCaptureError = null;
    if (canvas && ctx2d) {
      this.ensureScratchImageData(initW, initH);
    }
    this.stream = outStream;
    this.canvasStream = canvasStream;
    this.videoTrack = videoTrack;
    this.audioPipeline = audioPipeline;
    this.stopped = false;
    this.lastFrameSeq = 0;
    this.framesRendered = 0;
    this.skippedStaticFrames = 0;
    this.lastDirtyRatioBp = 10_000;
    this.unchangedSinceMs = null;
    this.currentPollIntervalMs = this.computeMotionIntervalMs();
    this.binaryFrameSupported = null;
    this.binaryAudioSupported = null;

    // Stop native daemon automatically if consumer stops the video track directly
    const origStop = videoTrack.stop.bind(videoTrack);
    videoTrack.stop = () => {
      origStop();
      if (!this.stopped) {
        void this.stop();
      }
    };

    // Fail-Fast First-Frame Verification Handshake (<= 900ms, polling every 30ms):
    // NEVER return a dead 0-frame stream! Verify at least 1 real `status === 'frame'` (`frameSeq >= 1`)
    // arrives from Rust within 900ms; otherwise immediately stop & throw so `ScreenShareEngine.start()`
    // falls back automatically to zero-copy `navigator.mediaDevices.getDisplayMedia(...)`.
    const nowClock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const verifyDeadline = nowClock() + NATIVE_FIRST_FRAME_HANDSHAKE_TIMEOUT_MS;
    while (!this.stopped && this.fatalCaptureError === null && this.lastFrameSeq < 1) {
      await this.pollOnce();
      if (this.lastFrameSeq >= 1 && this.framesRendered >= 1) {
        break;
      }
      if (this.stopped || this.fatalCaptureError !== null || nowClock() >= verifyDeadline) {
        break;
      }
      await new Promise<void>((resolve) => {
        const t = globalThis.setTimeout(resolve, NATIVE_FIRST_FRAME_HANDSHAKE_POLL_MS);
        (t as unknown as { unref?: () => void })?.unref?.();
      });
    }

    if (this.stopped || this.fatalCaptureError !== null || this.lastFrameSeq < 1 || this.framesRendered < 1) {
      const errMsg =
        this.fatalCaptureError ||
        `Native OS capture produced 0 frames within ${NATIVE_FIRST_FRAME_HANDSHAKE_TIMEOUT_MS}ms (${session.backend})`;
      await this.stop();
      throw new Error(errMsg);
    }

    this.scheduleNextPoll(0);
    if (this.audioPipeline) {
      this.scheduleNextAudioPoll(NATIVE_AUDIO_PUMP_INTERVAL_MS);
    }

    const dims = this.getFrameDimensions();
    const hasAudioTrack = Boolean(audioPipeline?.track);
    const targetLabel = selectedDescriptor?.title ? ` [${selectedDescriptor.title}]` : '';
    const transportTag = trackGeneratorWriter ? 'WebCodecs TrackGenerator' : 'Zero-Waste Tile-Delta';
    const note =
      session.note ||
      `Native ${session.backend}${targetLabel} ${dims.width}x${dims.height} @ ${opts.fps} fps${hasAudioTrack ? ' + Isolated Stereo Audio' : ''} (${transportTag})`;

    return {
      stream: outStream,
      session,
      width: dims.width,
      height: dims.height,
      hasAudioTrack,
      note,
    };
  }

  async updateConfig(patch: {
    width?: number;
    height?: number;
    fps?: number;
    captureAudio?: boolean;
  }): Promise<{ streamChanged: boolean; stream: MediaStream | null }> {
    if (!this.opts) {
      return { streamChanged: false, stream: this.stream };
    }
    const prevOpts = { ...this.opts };
    const nextWidth =
      typeof patch.width === 'number' && Number.isFinite(patch.width) && patch.width >= 2
        ? Math.round(patch.width)
        : prevOpts.width;
    const nextHeight =
      typeof patch.height === 'number' && Number.isFinite(patch.height) && patch.height >= 2
        ? Math.round(patch.height)
        : prevOpts.height;
    const nextFps =
      typeof patch.fps === 'number' && Number.isFinite(patch.fps) && patch.fps > 0
        ? Math.max(1, Math.min(360, Math.round(patch.fps)))
        : prevOpts.fps;
    const nextCaptureAudio =
      typeof patch.captureAudio === 'boolean' ? patch.captureAudio : Boolean(prevOpts.captureAudio);

    this.opts.fps = nextFps;
    if (this.unchangedSinceMs === null) {
      this.currentPollIntervalMs = this.computeMotionIntervalMs();
    }

    const dimensionsChanged =
      prevOpts.captureVideo !== false &&
      (nextWidth !== prevOpts.width || nextHeight !== prevOpts.height);
    const wantsAudioOnFromOff =
      nextCaptureAudio &&
      (!this.audioPipeline || (this.stream?.getAudioTracks?.().filter((t) => t.readyState !== 'ended').length ?? 0) === 0);

    // Dimensions changed or audio toggled ON mid-stream -> cleanly restart native capture session
    if (dimensionsChanged || wantsAudioOnFromOff) {
      const restarted = await this.start({
        ...prevOpts,
        width: nextWidth,
        height: nextHeight,
        fps: nextFps,
        captureAudio: nextCaptureAudio,
      });
      logCallTelemetry('stream', 'native_capture_restarted', {
        width: nextWidth,
        height: nextHeight,
        fps: nextFps,
        captureAudio: nextCaptureAudio,
        dimensionsChanged,
        wantsAudioOnFromOff,
        ok: Boolean(restarted),
      });
      return { streamChanged: true, stream: restarted?.stream ?? this.stream };
    }

    // Audio toggled OFF mid-stream -> flush ring, stop audio polling, dispose pipeline & strip audio tracks!
    if (patch.captureAudio === false) {
      this.opts.captureAudio = false;
      if (this.audioPumpTimer !== null) {
        globalThis.clearTimeout(this.audioPumpTimer);
        this.audioPumpTimer = null;
      }
      let removedAudio = false;
      if (this.audioPipeline) {
        this.audioPipeline.flush();
        this.audioPipeline.setEnabled(false);
        this.audioPipeline.dispose();
        this.audioPipeline = null;
        removedAudio = true;
      }
      if (this.stream) {
        for (const aTrack of [...(this.stream.getAudioTracks?.() ?? [])]) {
          try {
            this.stream.removeTrack?.(aTrack);
          } catch {
            /* ignore */
          }
          try {
            aTrack.enabled = false;
            aTrack.stop();
          } catch {
            /* ignore */
          }
          removedAudio = true;
        }
      }
      if (removedAudio) {
        logCallTelemetry('audio', 'native_capture_audio_disabled', {
          sessionId: this.sessionInfo?.sessionId ?? null,
        });
      }
      return { streamChanged: removedAudio, stream: this.stream };
    }

    return { streamChanged: false, stream: this.stream };
  }

  private computeMotionIntervalMs(): number {
    const fps = Math.max(1, Math.min(360, this.opts?.fps ?? this.sessionInfo?.targetFps ?? 60));
    return Math.max(4, Math.round(1000 / fps));
  }

  /**
   * Allocates (or reuses) a SINGLE `ImageData` whose `.data` (`Uint8ClampedArray`)
   * doubles directly as the in-place base64 decode target — 0 extra buffers, 0 per-frame GC!
   */
  private ensureScratchImageData(width: number, height: number): ImageData | null {
    const w = Math.max(1, Math.trunc(width));
    const h = Math.max(1, Math.trunc(height));
    if (
      this.reusedImageData &&
      this.frameScratch &&
      this.reusedImageData.width === w &&
      this.reusedImageData.height === h &&
      this.frameScratch.length === w * h * 4
    ) {
      return this.reusedImageData;
    }

    if (this.canvas && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    let img: ImageData | null = null;
    if (typeof ImageData === 'function') {
      try {
        img = new ImageData(w, h);
      } catch {
        img = null;
      }
    }
    if (!img && this.ctx2d && typeof this.ctx2d.createImageData === 'function') {
      img = this.ctx2d.createImageData(w, h);
    }
    if (!img) {
      const fallbackBuf = new Uint8ClampedArray(w * h * 4);
      img = {
        width: w,
        height: h,
        data: fallbackBuf,
        colorSpace: 'srgb',
      } as ImageData;
    }

    this.reusedImageData = img;
    this.frameScratch = img.data;
    this.scratchAllocCount += 1;
    return img;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    if (this.pollTimer !== null) {
      globalThis.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollTimer = globalThis.setTimeout(() => {
      this.pollTimer = null;
      void this.tickLoop();
    }, Math.max(0, delayMs));
    (this.pollTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private scheduleNextAudioPoll(delayMs: number): void {
    if (this.stopped || !this.audioPipeline || this.binaryAudioSupported === false) return;
    if (this.audioPumpTimer !== null) {
      globalThis.clearTimeout(this.audioPumpTimer);
      this.audioPumpTimer = null;
    }
    this.audioPumpTimer = globalThis.setTimeout(() => {
      this.audioPumpTimer = null;
      void this.tickAudioLoop();
    }, Math.max(4, delayMs));
    (this.audioPumpTimer as unknown as { unref?: () => void })?.unref?.();
  }

  private isBinaryAudioDisabled(): boolean {
    return this.binaryAudioSupported === false;
  }

  private async tickAudioLoop(): Promise<void> {
    if (this.stopped || !this.audioPipeline || this.isBinaryAudioDisabled()) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.pollAudioOnce();
    if (this.stopped || !this.audioPipeline || this.isBinaryAudioDisabled()) return;
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const nextDelay = Math.max(4, NATIVE_AUDIO_PUMP_INTERVAL_MS - Math.round(elapsed));
    this.scheduleNextAudioPoll(nextDelay);
  }

  private async pollAudioOnce(): Promise<void> {
    if (this.stopped || this.audioPollInFlight || !this.sessionInfo || !this.audioPipeline) return;
    if (this.binaryAudioSupported === false) return;
    this.audioPollInFlight = true;
    try {
      const audioPkt = await ipcPollNativeAudioPacketBin(this.sessionInfo.sessionId);
      if (this.stopped) return;
      if (!audioPkt) {
        this.binaryAudioSupported = false;
        return;
      }
      this.binaryAudioSupported = true;
      if (audioPkt.status === 'stopped') {
        const endedCb = this.opts?.onEnded;
        await this.stop();
        endedCb?.();
        return;
      }
      if (audioPkt.status === 'pcm' && audioPkt.audioFrames > 0) {
        const ch = audioPkt.channels || this.sessionInfo?.audioChannels || 2;
        if (audioPkt.pcmS16LeBytes && audioPkt.pcmS16LeBytes.byteLength > 0) {
          this.audioPipeline.pushS16LeBytes(audioPkt.pcmS16LeBytes, ch);
        } else if (audioPkt.pcmS16LeBase64) {
          this.audioPipeline.pushS16LeBase64(audioPkt.pcmS16LeBase64, ch);
        }
      }
    } finally {
      this.audioPollInFlight = false;
    }
  }

  private computeExactTargetIntervalMs(): number {
    const fps = Math.max(1, Math.min(360, this.opts?.fps ?? this.sessionInfo?.targetFps ?? 60));
    return 1000 / fps;
  }

  private async tickLoop(): Promise<void> {
    if (this.stopped) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.pollOnce();
    if (this.stopped) return;
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

    // When binary Rust frame polling is active during motion, Rust's `cvar.wait_for(18ms)` paces and wakes
    // on the exact microsecond the producer finishes the next frame; schedule with 0..1ms slack when a frame
    // period already elapsed so 60Hz and 120Hz games/scrolling stream at full locked refresh rate!
    let nextDelay: number;
    if (this.binaryFrameSupported === true && this.unchangedSinceMs === null) {
      const targetIntervalMs = this.computeExactTargetIntervalMs();
      const leadMarginMs = targetIntervalMs <= 20 ? 2 : 4;
      nextDelay = Math.max(0, Math.floor(targetIntervalMs - elapsed - leadMarginMs));
    } else {
      nextDelay = Math.max(1, Math.round(this.currentPollIntervalMs - elapsed));
    }
    this.scheduleNextPoll(nextDelay);
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped || this.pollInFlight || !this.sessionInfo) return;
    this.pollInFlight = true;
    try {
      // Fast Path: Zero-Base64 binary RGBA8 frame polling over Tauri v2 IPC (`poll_native_capture_frame_bin`)
      if (this.binaryFrameSupported !== false) {
        const binPkt = await ipcPollNativeCaptureFrameBin(this.sessionInfo.sessionId, this.lastFrameSeq);
        if (this.stopped) return;
        if (binPkt) {
          this.binaryFrameSupported = true;
          await this.ingestBinaryFramePacket(binPkt);
          return;
        }
        this.binaryFrameSupported = false;
      }
      const pkt = await ipcPollNativeCapturePacket(this.sessionInfo.sessionId, this.lastFrameSeq);
      if (this.stopped || !pkt) return;
      await this.ingestPacket(pkt);
    } finally {
      this.pollInFlight = false;
    }
  }

  private async ingestBinaryFramePacket(pkt: NativeBinaryFramePacket): Promise<void> {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (pkt.status === 'error') {
      this.fatalCaptureError = pkt.error || 'Native OS capture failed';
      if (this.lastFrameSeq >= 1) {
        const endedCb = this.opts?.onEnded;
        await this.stop();
        endedCb?.();
      }
      return;
    }
    if (pkt.status === 'stopped') {
      this.fatalCaptureError = 'Native OS capture session stopped';
      const endedCb = this.opts?.onEnded;
      await this.stop();
      endedCb?.();
      return;
    }
    if (pkt.skippedStaticFrames > 0) {
      this.skippedStaticFrames = Math.max(this.skippedStaticFrames, pkt.skippedStaticFrames);
    }
    if (pkt.captureCpuUs > 0) {
      this.captureCpuUs = pkt.captureCpuUs;
    }

    const motionInterval = this.computeMotionIntervalMs();
    const hasNewFrame =
      pkt.status === 'frame' && Boolean(pkt.rgbaBytes && pkt.rgbaBytes.byteLength > 0) && pkt.frameSeq > this.lastFrameSeq;

    if (hasNewFrame && pkt.rgbaBytes) {
      this.lastFrameSeq = pkt.frameSeq;
      const dirtyBp = pkt.dirtyRatioBp > 0 ? pkt.dirtyRatioBp : 100;
      this.lastDirtyRatioBp = dirtyBp;
      this.unchangedSinceMs = null;
      this.currentPollIntervalMs = motionInterval;
      const curDims = this.getFrameDimensions();
      const fw = pkt.width > 0 ? pkt.width : (curDims.width || 1920);
      const fh = pkt.height > 0 ? pkt.height : (curDims.height || 1080);
      await this.renderDirtyBinaryRgbaFrame(pkt.rgbaBytes, fw, fh, now, dirtyBp);
    } else {
      this.lastDirtyRatioBp = 0;
      if (this.unchangedSinceMs === null) {
        this.unchangedSinceMs = now;
      }
      const staticDuration = now - this.unchangedSinceMs;
      if (staticDuration > NATIVE_STATIC_BACKOFF_AFTER_MS) {
        this.currentPollIntervalMs = Math.max(motionInterval, NATIVE_STATIC_POLL_INTERVAL_MS);
      } else {
        this.currentPollIntervalMs = motionInterval;
      }
    }

    const dims = this.getFrameDimensions();
    const staticDurationMs =
      this.unchangedSinceMs !== null ? Math.max(0, Math.round(now - this.unchangedSinceMs)) : 0;
    const sample: NativeCaptureActivitySample = {
      sessionId: this.sessionInfo?.sessionId ?? '',
      streamId: this.stream?.id ?? '',
      frameSeq: this.lastFrameSeq,
      status: pkt.status,
      dirtyRatioBp: this.lastDirtyRatioBp,
      width: dims.width,
      height: dims.height,
      pollIntervalMs: this.currentPollIntervalMs,
      staticDurationMs,
      skippedStaticFrames: this.skippedStaticFrames,
      captureCpuUs: this.captureCpuUs,
      tsMs: now,
    };
    this.opts?.onActivity?.(sample);
    emitCaptureActivity(sample);
  }

  private async writeRgbaToWebCodecsTrack(
    rgbaBytes: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    tsMs: number,
  ): Promise<boolean> {
    if (!this.trackGeneratorWriter || !this.videoFrameCtor) return false;
    const expectedBytes = width * height * 4;
    let sourceBuf: Uint8Array;
    if (rgbaBytes.byteLength >= expectedBytes) {
      sourceBuf =
        rgbaBytes instanceof Uint8Array
          ? rgbaBytes.byteLength === expectedBytes
            ? rgbaBytes
            : rgbaBytes.subarray(0, expectedBytes)
          : new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, expectedBytes);
    } else {
      const img = this.ensureScratchImageData(width, height);
      if (!img || !this.frameScratch) return false;
      this.frameScratch.set(rgbaBytes, 0);
      for (let i = Math.max(3, rgbaBytes.byteLength); i < expectedBytes; i += 4) {
        this.frameScratch[i] = 255;
      }
      sourceBuf = new Uint8Array(
        this.frameScratch.buffer,
        this.frameScratch.byteOffset,
        expectedBytes,
      );
    }

    const tsUs = Math.max(this.lastVideoFrameTsUs + 1, Math.round(tsMs * 1000));
    this.lastVideoFrameTsUs = tsUs;

    let vf: WebCodecsVideoFrame;
    try {
      vf = new this.videoFrameCtor(sourceBuf, {
        format: 'RGBA',
        codedWidth: width,
        codedHeight: height,
        timestamp: tsUs,
      });
    } catch {
      return false;
    }

    try {
      await this.trackGeneratorWriter.write(vf);
      return true;
    } catch {
      return false;
    } finally {
      try {
        vf.close();
      } catch {
        /* already closed */
      }
    }
  }

  private async renderDirtyBinaryRgbaFrame(
    rgbaBytes: Uint8Array,
    width: number,
    height: number,
    tsMs: number,
    dirtyRatioBp: number,
  ): Promise<void> {
    this.frameWidth = width;
    this.frameHeight = height;

    if (this.trackGeneratorWriter && this.videoFrameCtor) {
      const wrote = await this.writeRgbaToWebCodecsTrack(rgbaBytes, width, height, tsMs);
      if (!wrote) return;
      this.framesRendered += 1;
      this.opts?.onFrame?.({
        index: this.framesRendered,
        width,
        height,
        tsMs,
        dirtyRatioBp,
      });
      return;
    }

    if (!this.ctx2d || !this.canvas) return;
    const imgData = this.ensureScratchImageData(width, height);
    if (!imgData || !this.frameScratch) return;
    const expectedBytes = width * height * 4;
    const copyLen = Math.min(expectedBytes, rgbaBytes.byteLength);
    this.frameScratch.set(rgbaBytes.subarray(0, copyLen), 0);
    if (copyLen < expectedBytes) {
      for (let i = Math.max(3, copyLen); i < expectedBytes; i += 4) {
        this.frameScratch[i] = 255;
      }
    }
    this.ctx2d.putImageData(imgData, 0, 0);
    this.framesRendered += 1;
    try {
      if (typeof this.videoTrack?.requestFrame === 'function') {
        this.videoTrack.requestFrame();
      } else if (typeof this.canvasStream?.requestFrame === 'function') {
        this.canvasStream.requestFrame();
      }
    } catch {
      /* track ended or auto-capturing */
    }
    this.opts?.onFrame?.({
      index: this.framesRendered,
      width,
      height,
      tsMs,
      dirtyRatioBp,
    });
  }

  private async ingestPacket(pkt: NativeCapturePacket): Promise<void> {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const status = String(pkt.status ?? 'unchanged').toLowerCase();

    if (status === 'error') {
      this.fatalCaptureError = 'Native OS capture packet error';
      if (this.lastFrameSeq >= 1) {
        const endedCb = this.opts?.onEnded;
        await this.stop();
        endedCb?.();
      }
      return;
    }

    if (status === 'stopped' || status === 'ended' || status === 'closed') {
      this.fatalCaptureError = `Native OS capture ${status}`;
      const endedCb = this.opts?.onEnded;
      await this.stop();
      endedCb?.();
      return;
    }

    // 1. Always drain isolated stereo PCM audio FIRST (even during static 'unchanged' video!)
    if (pkt.audioPcmS16LeBase64 && this.audioPipeline) {
      this.audioPipeline.pushS16LeBase64(pkt.audioPcmS16LeBase64, this.sessionInfo?.audioChannels ?? 2);
    }

    if (pkt.skippedStaticFrames > 0) {
      this.skippedStaticFrames = Math.max(this.skippedStaticFrames, pkt.skippedStaticFrames);
    }
    if (pkt.captureCpuUs > 0) {
      this.captureCpuUs = pkt.captureCpuUs;
    }

    const motionInterval = this.computeMotionIntervalMs();
    const hasNewFrame = status === 'frame' && Boolean(pkt.frameBase64) && pkt.frameSeq > this.lastFrameSeq;

    if (hasNewFrame && pkt.frameBase64) {
      this.lastFrameSeq = pkt.frameSeq;
      const dirtyBp = pkt.dirtyRatioBp > 0 ? pkt.dirtyRatioBp : 100;
      this.lastDirtyRatioBp = dirtyBp;
      this.unchangedSinceMs = null;
      // Instant snap-back to full motion FPS interval on the very first dirty frame!
      this.currentPollIntervalMs = motionInterval;

      const curDims = this.getFrameDimensions();
      const fw = pkt.width > 0 ? pkt.width : (curDims.width || 1920);
      const fh = pkt.height > 0 ? pkt.height : (curDims.height || 1080);

      await this.renderDirtyFrameZeroAlloc(pkt.frameBase64, pkt.format, fw, fh, now, dirtyBp);
    } else {
      // Unchanged static screen: DO NOT repaint canvas and DO NOT call videoTrack.requestFrame()!
      if (pkt.dirtyRatioBp > 0) {
        this.lastDirtyRatioBp = pkt.dirtyRatioBp;
        this.unchangedSinceMs = null;
        this.currentPollIntervalMs = motionInterval;
      } else {
        this.lastDirtyRatioBp = 0;
        if (this.unchangedSinceMs === null) {
          this.unchangedSinceMs = now;
        }
        const staticDuration = now - this.unchangedSinceMs;
        if (staticDuration > NATIVE_STATIC_BACKOFF_AFTER_MS) {
          this.currentPollIntervalMs = Math.max(motionInterval, NATIVE_STATIC_POLL_INTERVAL_MS);
        } else {
          this.currentPollIntervalMs = motionInterval;
        }
      }
    }

    const dims = this.getFrameDimensions();
    const staticDurationMs =
      this.unchangedSinceMs !== null ? Math.max(0, Math.round(now - this.unchangedSinceMs)) : 0;
    const sample: NativeCaptureActivitySample = {
      sessionId: this.sessionInfo?.sessionId ?? '',
      streamId: this.stream?.id ?? '',
      frameSeq: this.lastFrameSeq,
      status,
      dirtyRatioBp: this.lastDirtyRatioBp,
      width: dims.width,
      height: dims.height,
      pollIntervalMs: this.currentPollIntervalMs,
      staticDurationMs,
      skippedStaticFrames: this.skippedStaticFrames,
      captureCpuUs: this.captureCpuUs,
      tsMs: now,
    };
    this.opts?.onActivity?.(sample);
    emitCaptureActivity(sample);
  }

  private async renderDirtyFrameZeroAlloc(
    frameBase64: string,
    format: string,
    width: number,
    height: number,
    tsMs: number,
    dirtyRatioBp: number,
  ): Promise<void> {
    this.frameWidth = width;
    this.frameHeight = height;
    const fmt = (format || 'rgba8').toLowerCase();

    if (this.trackGeneratorWriter && this.videoFrameCtor && (fmt === 'rgba8' || fmt === 'bgra8')) {
      const imgData = this.ensureScratchImageData(width, height);
      if (!imgData || !this.frameScratch) return;
      const expectedBytes = width * height * 4;
      const decodedBytes = decodeBase64IntoScratch(frameBase64, this.frameScratch);
      if (decodedBytes < expectedBytes) {
        for (let i = Math.max(3, decodedBytes); i < expectedBytes; i += 4) {
          this.frameScratch[i] = 255;
        }
      }
      if (fmt === 'bgra8') {
        swizzleBgraToRgbaInPlace(this.frameScratch, decodedBytes);
      }
      const wrote = await this.writeRgbaToWebCodecsTrack(this.frameScratch, width, height, tsMs);
      if (!wrote) return;
      this.framesRendered += 1;
      this.opts?.onFrame?.({
        index: this.framesRendered,
        width,
        height,
        tsMs,
        dirtyRatioBp,
      });
      return;
    }

    if (!this.ctx2d || !this.canvas) return;

    if (fmt === 'rgba8' || fmt === 'bgra8') {
      const imgData = this.ensureScratchImageData(width, height);
      if (!imgData || !this.frameScratch) return;
      const expectedBytes = width * height * 4;
      const decodedBytes = decodeBase64IntoScratch(frameBase64, this.frameScratch);
      if (decodedBytes < expectedBytes) {
        // Ensure opaque alpha on any short tail
        for (let i = Math.max(3, decodedBytes); i < expectedBytes; i += 4) {
          this.frameScratch[i] = 255;
        }
      }
      if (fmt === 'bgra8') {
        swizzleBgraToRgbaInPlace(this.frameScratch, decodedBytes);
      }
      this.ctx2d.putImageData(imgData, 0, 0);
    } else if (typeof createImageBitmap === 'function' && typeof Blob === 'function') {
      // Fallback for compressed bmp/jpeg/png frames if emitted by custom OS adapter
      const maxLen = Math.ceil((frameBase64.length * 3) / 4) + 4;
      const tmp = new Uint8Array(maxLen);
      const written = decodeBase64IntoScratch(frameBase64, tmp);
      const mime = fmt === 'png' ? 'image/png' : fmt === 'bmp' ? 'image/bmp' : 'image/jpeg';
      const blob = new Blob([tmp.subarray(0, written)], { type: mime });
      const bmp = await createImageBitmap(blob);
      try {
        if (this.canvas.width !== width || this.canvas.height !== height) {
          this.canvas.width = width;
          this.canvas.height = height;
        }
        this.ctx2d.drawImage(bmp, 0, 0, width, height);
      } finally {
        bmp.close();
      }
    } else {
      return;
    }

    this.framesRendered += 1;
    try {
      if (typeof this.videoTrack?.requestFrame === 'function') {
        this.videoTrack.requestFrame();
      } else if (typeof this.canvasStream?.requestFrame === 'function') {
        this.canvasStream.requestFrame();
      }
    } catch {
      /* track ended or auto-capturing */
    }

    this.opts?.onFrame?.({
      index: this.framesRendered,
      width,
      height,
      tsMs,
      dirtyRatioBp,
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer !== null) {
      globalThis.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.audioPumpTimer !== null) {
      globalThis.clearTimeout(this.audioPumpTimer);
      this.audioPumpTimer = null;
    }
    const prevSessionId = this.sessionInfo?.sessionId ?? null;
    const prevStreamId = this.stream?.id ?? '';
    this.sessionInfo = null;

    if (prevStreamId) {
      latestActivityByStreamId.delete(prevStreamId);
    }

    if (this.audioPipeline) {
      this.audioPipeline.dispose();
      this.audioPipeline = null;
    }

    if (this.trackGeneratorWriter) {
      const writer = this.trackGeneratorWriter;
      this.trackGeneratorWriter = null;
      try {
        await writer.close().catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    this.videoFrameCtor = null;
    this.lastVideoFrameTsUs = 0;

    if (this.stream) {
      delete this.stream.__nt98NativeCaptureClient;
      delete this.stream.__nt98SourceCanvas;
      for (const tr of this.stream.getTracks?.() ?? []) {
        try {
          if (tr.readyState !== 'ended') tr.stop();
        } catch {
          /* ignore */
        }
      }
      this.stream = null;
    }

    if (this.canvasStream) {
      for (const tr of this.canvasStream.getTracks?.() ?? []) {
        try {
          if (tr.readyState !== 'ended') tr.stop();
        } catch {
          /* ignore */
        }
      }
      this.canvasStream = null;
    }

    if (this.videoTrack) {
      try {
        if (this.videoTrack.readyState !== 'ended') this.videoTrack.stop();
      } catch {
        /* ignore */
      }
      this.videoTrack = null;
    }

    // Explicitly zero canvas backing store before nulling to release GPU/CPU RGBA bitmap RAM immediately
    if (this.canvas) {
      try {
        this.canvas.width = 0;
        this.canvas.height = 0;
      } catch {
        /* ignore */
      }
      this.canvas = null;
    }
    this.ctx2d = null;
    this.reusedImageData = null;
    this.frameScratch = null;
    this.frameWidth = 0;
    this.frameHeight = 0;

    if (prevSessionId) {
      logCallTelemetry('stream', 'native_capture_stop', { sessionId: prevSessionId });
      await ipcStopNativeCaptureSession(prevSessionId).catch(() => false);
    }
  }
}
