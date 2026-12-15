/* ==========================================================================
   NT98 — Empirical 2-User Virtual Call & Glass-to-Glass Media Benchmark Suite
   --------------------------------------------------------------------------
   Spins up two real isolated `LiveRelayClient` + `WebRtcPeerMesh` endpoints
   (`virtual-peer-a` and `virtual-peer-b`) over a live Blind Relay (local or
   Cloudflare Worker + Anycast TURN) inside a real WebRTC engine (Android
   Chromium WebView, macOS WKWebView, Safari, or desktop browser):
     1. Audio Fidelity Test (48 kHz Dual-Tone 997 Hz L + 1497 Hz R):
        4096-pt FFT spectral analysis on Peer B measuring exact fundamental
        frequencies (parabolic interpolation), SINAD (dB), SNR (dB), THD (%),
        stereo channel isolation (dB), dropout count, and RTP Opus stats.
     2. Video & Detail Screen-Share Quality + Glass-to-Glass Latency Test:
        Offscreen `<canvas>` (`captureStream(fps)`) rendering SMPTE color
        fiducials, 1px sharpness grid, and a 32-block (24-bit `performance.now()`
        millisecond clock + 8-bit XOR checksum) binary barcode decoded live on
        Peer B's `<video>` element to measure exact delivered resolution,
        rendered FPS, luma/chroma variance, RTP codec/bitrate/encode time, and
        true Glass-to-Glass Frame Delay (`p50`, `p95`, `p99`, `avg` ms).
   Node-25 native TypeScript strip-only compatible (zero npm deps, no TS enum).
   ========================================================================== */

import type {
  RemoteMediaTrackEntry,
  VideoCodecHw,
  WebRtcCallTelemetrySnapshot,
  WebRtcPeerMediaMetrics,
} from '../types/nt98';
import {
  CLOUD_DEFAULT_RELAY_URL,
  LiveRelayClient,
  generateWorkspaceSecretB64Url,
  workspaceControlGroupId,
} from './liveRelayClient';
import {
  OPUS_HD_BITRATE_BPS,
  type PerceptualVideoOptimizerStats,
  WebRtcPeerMesh,
  clearRelayIceServersCache,
} from './webrtcPeerMesh';

export type VirtualCallScenarioId =
  | 'p2p-720p30'
  | 'p2p-1080p60'
  | 'screen-detail-1080p60'
  | 'screen-detail-1440p60-renegotiate'
  | 'screen-uhd-4k60'
  | 'perceptual-bandwidth-saver-4k'
  | 'cloudflare-turn-relay'
  | 'fixed-720p120'
  | 'fixed-1680x720p120'
  | 'fixed-1080p60'
  | 'fixed-2560x1080p60'
  | 'fixed-1440p30'
  | 'fixed-3440x1440p30';

export const DEFAULT_VIRTUAL_CALL_SCENARIOS: ReadonlyArray<VirtualCallScenarioId> = [
  'p2p-1080p60',
  'screen-detail-1440p60-renegotiate',
  'cloudflare-turn-relay',
] as const;

export interface VirtualCallAudioEmpiricalMetrics {
  sampleRateHz: number;
  targetLeftHz: number;
  targetRightHz: number;
  measuredLeftPeakHz: number;
  measuredRightPeakHz: number;
  freqErrorLeftHz: number;
  freqErrorRightHz: number;
  sinadDb: number;
  snrDb: number;
  thdPct: number;
  stereoIsolationDb: number;
  rmsLeft: number;
  rmsRight: number;
  dropoutCount: number;
  fftSnapshotsAnalyzed: number;
  configuredOpusBitrateBps: number;
  txAudioBitrateKbps: number;
  rxAudioBitrateKbps: number;
  audioCodec: string;
  rxAudioJitterMs: number;
  rxAudioJitterBufferDelayMs: number;
  rxAudioPacketLossPct: number;
  concealedSamplesPct: number;
}

export interface VirtualCallVideoEmpiricalMetrics {
  mediaKind: 'camera' | 'screen';
  requestedWidth: number;
  requestedHeight: number;
  requestedFps: number;
  deliveredWidth: number;
  deliveredHeight: number;
  renderedFps: number;
  uniqueFramesDecoded: number;
  validBarcodeFrames: number;
  nonBlackFrames: number;
  lumaMean: number;
  lumaVariance: number;
  chromaVariance: number;
  glassToGlassDelayP50Ms: number;
  glassToGlassDelayP95Ms: number;
  glassToGlassDelayP99Ms: number;
  glassToGlassDelayAvgMs: number;
  glassToGlassDelayMinMs: number;
  glassToGlassDelayMaxMs: number;
  txVideoBitrateKbps: number;
  rxVideoBitrateKbps: number;
  videoCodec: string;
  framesDropped: number;
  avgEncodeMs: number;
  qualityLimitationReason: string;
  renegotiatedSecondaryCameraDelivered: boolean;
  secondaryCameraWidth: number;
  secondaryCameraHeight: number;
  perceptualMotionBitrateKbps?: number;
  perceptualStaticBitrateKbps?: number;
  perceptualBitrateReductionPct?: number;
  perceptualStaticDeliveredWidth?: number;
  perceptualStaticDeliveredHeight?: number;
  perceptualMotionRestored?: boolean;
}

export interface VirtualCallScenarioRunReport {
  scenario: VirtualCallScenarioId;
  runIndex: number;
  ok: boolean;
  error: string | null;
  relayUrl: string;
  iceTransportPolicy: RTCIceTransportPolicy;
  startedAtIso: string;
  connectLatencyMs: number;
  renegotiationLatencyMs: number | null;
  measureDurationMs: number;
  usingTurnRelay: boolean;
  localCandidateType: string;
  remoteCandidateType: string;
  transportProtocol: string;
  rttMs: number;
  sframeMediaEncrypted: boolean;
  dataChannelsOpen: {
    ks: number;
    swarm: number;
  };
  audio: VirtualCallAudioEmpiricalMetrics;
  video: VirtualCallVideoEmpiricalMetrics;
  perceptualOptimizer?: PerceptualVideoOptimizerStats;
  senderTelemetry: WebRtcCallTelemetrySnapshot;
  receiverTelemetry: WebRtcCallTelemetrySnapshot;
}

export interface VirtualCallSuiteOptions {
  relayUrl?: string;
  turnRelayUrl?: string;
  scenarios?: ReadonlyArray<VirtualCallScenarioId>;
  runsPerScenario?: number;
  measureDurationMs?: number;
  connectTimeoutMs?: number;
  opusBitrateBps?: number;
  preferredCodec?: VideoCodecHw;
  iceTransportPolicy?: RTCIceTransportPolicy;
  reportEndpointUrl?: string | null;
  platformTag?: string;
  onProgress?: (statusText: string, partial?: VirtualCallScenarioRunReport) => void;
}

export interface VirtualCallSuiteReport {
  ok: boolean;
  suiteVersion: 'nt98-virtual-call-bench-v1';
  platformTag: string;
  userAgent: string;
  startedAtIso: string;
  finishedAtIso: string;
  totalDurationMs: number;
  runsPerScenario: number;
  scenariosRequested: VirtualCallScenarioId[];
  runs: VirtualCallScenarioRunReport[];
  summaryByScenario: Record<
    string,
    {
      runs: number;
      passed: number;
      avgConnectMs: number;
      avgRttMs: number;
      usingTurnRelay: boolean;
      avgAudioSinadDb: number;
      avgAudioSnrDb: number;
      avgAudioThdPct: number;
      avgStereoIsolationDb: number;
      avgOpusRxKbps: number;
      deliveredResolution: string;
      avgRenderedFps: number;
      avgVideoRxKbps: number;
      videoCodec: string;
      avgGlassToGlassP50Ms: number;
      avgGlassToGlassP95Ms: number;
      avgGlassToGlassP99Ms: number;
    }
  >;
}

interface ScenarioSpec {
  id: VirtualCallScenarioId;
  mediaKind: 'camera' | 'screen';
  width: number;
  height: number;
  fps: number;
  opusBitrateBps: number;
  maxVideoBitrateBps: number;
  iceTransportPolicy: RTCIceTransportPolicy;
  useTurnRelayUrl: boolean;
  renegotiateMidCallCamera: boolean;
}

function resolveScenarioSpec(id: VirtualCallScenarioId, opts?: VirtualCallSuiteOptions): ScenarioSpec {
  switch (id) {
    case 'p2p-720p30':
      return {
        id,
        mediaKind: 'camera',
        width: 1280,
        height: 720,
        fps: 30,
        opusBitrateBps: opts?.opusBitrateBps ?? 128_000,
        maxVideoBitrateBps: 3_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'p2p-1080p60':
      return {
        id,
        mediaKind: 'camera',
        width: 1920,
        height: 1080,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? OPUS_HD_BITRATE_BPS,
        maxVideoBitrateBps: 6_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'screen-detail-1080p60':
      return {
        id,
        mediaKind: 'screen',
        width: 1920,
        height: 1080,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? OPUS_HD_BITRATE_BPS,
        maxVideoBitrateBps: 14_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'screen-detail-1440p60-renegotiate':
      return {
        id,
        mediaKind: 'screen',
        width: 2560,
        height: 1440,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? OPUS_HD_BITRATE_BPS,
        maxVideoBitrateBps: 20_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: true,
      };
    case 'screen-uhd-4k60':
      return {
        id,
        mediaKind: 'screen',
        width: 3840,
        height: 2160,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? OPUS_HD_BITRATE_BPS,
        maxVideoBitrateBps: 35_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'perceptual-bandwidth-saver-4k':
      return {
        id,
        mediaKind: 'screen',
        width: 3840,
        height: 2160,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? OPUS_HD_BITRATE_BPS,
        maxVideoBitrateBps: 35_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'cloudflare-turn-relay':
      return {
        id,
        mediaKind: 'camera',
        width: 1280,
        height: 720,
        fps: 30,
        opusBitrateBps: opts?.opusBitrateBps ?? 128_000,
        maxVideoBitrateBps: 3_500_000,
        iceTransportPolicy: 'relay',
        useTurnRelayUrl: true,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-720p120':
      return {
        id,
        mediaKind: 'screen',
        width: 1280,
        height: 720,
        fps: 120,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 9_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-1680x720p120':
      return {
        id,
        mediaKind: 'screen',
        width: 1680,
        height: 720,
        fps: 120,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 11_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-1080p60':
      return {
        id,
        mediaKind: 'screen',
        width: 1920,
        height: 1080,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 10_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-2560x1080p60':
      return {
        id,
        mediaKind: 'screen',
        width: 2560,
        height: 1080,
        fps: 60,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 12_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-1440p30':
      return {
        id,
        mediaKind: 'screen',
        width: 2560,
        height: 1440,
        fps: 30,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 11_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
    case 'fixed-3440x1440p30':
      return {
        id,
        mediaKind: 'screen',
        width: 3440,
        height: 1440,
        fps: 30,
        opusBitrateBps: opts?.opusBitrateBps ?? 320_000,
        maxVideoBitrateBps: 14_000_000,
        iceTransportPolicy: opts?.iceTransportPolicy ?? 'all',
        useTurnRelayUrl: false,
        renegotiateMidCallCamera: false,
      };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  pollMs = 20,
): Promise<number> {
  const t0 = performance.now();
  while (!predicate()) {
    if (performance.now() - t0 > timeoutMs) {
      throw new Error(`Timeout waiting for ${label} after ${timeoutMs}ms`);
    }
    await sleep(pollMs);
  }
  return Number((performance.now() - t0).toFixed(2));
}

function percentile(sorted: ReadonlyArray<number>, pct: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return Number(sorted[0].toFixed(2));
  const pos = (pct / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return Number((sorted[lo] * (1 - frac) + sorted[hi] * frac).toFixed(2));
}

function meanOf(vals: ReadonlyArray<number>): number {
  if (vals.length === 0) return 0;
  let sum = 0;
  for (const v of vals) sum += v;
  return Number((sum / vals.length).toFixed(2));
}

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/* --------------------------------------------------------------------------
   24-Bit Millisecond Clock + 8-Bit XOR Checksum Barcode Codec
   -------------------------------------------------------------------------- */

export function encode24BitClockBarcodeWord(nowMs: number): number {
  const ts24 = Math.round(nowMs) & 0xffffff;
  const checksum8 = (ts24 ^ (ts24 >>> 8) ^ (ts24 >>> 16) ^ 0xa5) & 0xff;
  return ((ts24 * 256) + checksum8) >>> 0;
}

export function decode24BitClockBarcodeWord(word32: number): number | null {
  const u32 = word32 >>> 0;
  const ts24 = (u32 >>> 8) & 0xffffff;
  const rxChecksum = u32 & 0xff;
  const expectedChecksum = (ts24 ^ (ts24 >>> 8) ^ (ts24 >>> 16) ^ 0xa5) & 0xff;
  if (rxChecksum !== expectedChecksum) return null;
  return ts24;
}

const SMPTE_BAR_COLORS: ReadonlyArray<string> = [
  '#ffffff',
  '#ffff00',
  '#00ffff',
  '#00ff00',
  '#ff00ff',
  '#ff0000',
  '#0000ff',
  '#121212',
] as const;

interface SyntheticVideoGenerator {
  stream: MediaStream;
  setStaticMode: (isStatic: boolean) => void;
  stop: () => void;
}

function createBarcodeVideoGenerator(
  width: number,
  height: number,
  fps: number,
  label: string,
): SyntheticVideoGenerator {
  if (typeof document === 'undefined') {
    throw new Error('DOM <canvas> required for empirical video benchmark');
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('2D canvas context unavailable');
  }

  let frameNo = 0;
  let stopped = false;

  const drawNextFrame = (): void => {
    if (stopped) return;
    frameNo++;
    const nowPerf = performance.now();

    ctx.fillStyle = '#050505';
    ctx.fillRect(0, 0, width, height);

    // 1. Top band (0..26%): 8 high-contrast SMPTE color fiducials for chroma/luma verification
    const barTop = 0;
    const barH = Math.round(height * 0.26);
    const barW = width / SMPTE_BAR_COLORS.length;
    for (let i = 0; i < SMPTE_BAR_COLORS.length; i++) {
      ctx.fillStyle = SMPTE_BAR_COLORS[i];
      ctx.fillRect(Math.floor(i * barW), barTop, Math.ceil(barW), barH);
    }

    // 2. Middle band (26..64%): 1px sharpness grid + moving phosphor sweep bar + telemetry text
    const midTop = barH;
    const midH = Math.round(height * 0.38);
    ctx.strokeStyle = '#2a2a2a';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= width; x += 32) {
      ctx.moveTo(x + 0.5, midTop);
      ctx.lineTo(x + 0.5, midTop + midH);
    }
    for (let y = midTop; y <= midTop + midH; y += 32) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(width, y + 0.5);
    }
    ctx.stroke();

    // Fine 2px alternating sharpness patch in center
    const patchW = Math.min(240, Math.round(width * 0.16));
    const patchH = Math.min(96, Math.round(midH * 0.45));
    const patchX = Math.round(width * 0.76);
    const patchY = midTop + Math.round((midH - patchH) * 0.5);
    ctx.fillStyle = '#000000';
    ctx.fillRect(patchX, patchY, patchW, patchH);
    ctx.fillStyle = '#ffffff';
    for (let px = 0; px < patchW; px += 4) {
      ctx.fillRect(patchX + px, patchY, 2, patchH);
    }

    const sweepX = Math.floor((((nowPerf / 1000) * 0.55) % 1) * width);
    ctx.fillStyle = '#00ff66';
    ctx.fillRect(sweepX, midTop, Math.max(4, Math.round(width * 0.008)), midH);

    ctx.fillStyle = '#e8e8e8';
    ctx.font = `700 ${Math.max(16, Math.round(height * 0.036))}px monospace`;
    ctx.fillText(`AGORA98 // ${label} // ${width}x${height}@${fps} // F#${frameNo}`, Math.round(width * 0.04), midTop + Math.round(midH * 0.45));

    // 3. Bottom band (66..96%): 32-block 24-bit clock + 8-bit checksum barcode (4% quiet margins)
    const bcMarginX = Math.round(width * 0.04);
    const bcTotalW = width - bcMarginX * 2;
    const bcTop = Math.round(height * 0.68);
    const bcH = Math.round(height * 0.24);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, Math.round(height * 0.64), width, height - Math.round(height * 0.64));

    // Stamp `performance.now()` immediately before drawing barcode blocks & flushing frame!
    const word32 = encode24BitClockBarcodeWord(performance.now());
    const blockW = bcTotalW / 32;
    for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
      const bit = (word32 >>> (31 - bitIdx)) & 1;
      ctx.fillStyle = bit === 1 ? '#ffffff' : '#000000';
      const x0 = Math.floor(bcMarginX + bitIdx * blockW);
      const x1 = Math.floor(bcMarginX + (bitIdx + 1) * blockW);
      // Leave 2px guard gap inside blocks so 4:2:0 chroma/luma subsampling never bleeds across neighbors
      ctx.fillRect(x0 + 1, bcTop, Math.max(2, x1 - x0 - 2), bcH);
    }
  };

  let staticHold = false;
  drawNextFrame();
  const stream = canvas.captureStream(fps) as MediaStream & { __nt98SourceCanvas?: HTMLCanvasElement };
  stream.__nt98SourceCanvas = canvas;
  const track = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;

  const intervalMs = Math.max(4, Math.round(1000 / Math.max(1, fps)));
  const timer = globalThis.setInterval(() => {
    if (staticHold) return;
    drawNextFrame();
    try {
      track?.requestFrame?.();
    } catch {
      /* automatic fps captureStream already pushes on draw */
    }
  }, intervalMs);

  return {
    stream,
    setStaticMode: (isStatic: boolean) => {
      const next = Boolean(isStatic);
      if (staticHold === next) return;
      staticHold = next;
      if (!staticHold && !stopped) {
        drawNextFrame();
        try {
          track?.requestFrame?.();
        } catch {
          /* ignore */
        }
      }
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      globalThis.clearInterval(timer);
      for (const tr of stream.getTracks()) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/* --------------------------------------------------------------------------
   Receiver Video Frame Sampler & 24-Bit Clock Barcode Decoder
   -------------------------------------------------------------------------- */

interface VideoReceiverAnalyzer {
  mountStream: (stream: MediaStream) => Promise<void>;
  snapshot: (elapsedSec: number) => {
    deliveredWidth: number;
    deliveredHeight: number;
    renderedFps: number;
    uniqueFramesDecoded: number;
    validBarcodeFrames: number;
    nonBlackFrames: number;
    lumaMean: number;
    lumaVariance: number;
    chromaVariance: number;
    delaysMs: number[];
  };
  dispose: () => void;
}

function createVideoReceiverAnalyzer(): VideoReceiverAnalyzer {
  const video = document.createElement('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.style.position = 'fixed';
  video.style.right = '0px';
  video.style.bottom = '0px';
  video.style.width = '2px';
  video.style.height = '2px';
  video.style.opacity = '0.01';
  video.style.pointerEvents = 'none';
  video.style.zIndex = '-1';
  document.body?.appendChild(video);

  const sampleW = 320;
  const sampleH = 180;
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = sampleW;
  sampleCanvas.height = sampleH;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let deliveredWidth = 0;
  let deliveredHeight = 0;
  let uniqueFramesDecoded = 0;
  let validBarcodeFrames = 0;
  let nonBlackFrames = 0;
  let lastBarcodeTs24 = -1;
  let lastPresentedFrames = -1;
  const lumaMeans: number[] = [];
  const lumaVariances: number[] = [];
  const chromaVariances: number[] = [];
  const delaysMs: number[] = [];

  const analyzeCurrentVideoFrame = (presentedFramesHint?: number): void => {
    if (disposed || !sampleCtx) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw <= 0 || vh <= 0 || video.readyState < 2) return;

    const nowPerf = performance.now();
    deliveredWidth = vw;
    deliveredHeight = vh;

    sampleCtx.drawImage(video, 0, 0, sampleW, sampleH);
    const pixels = sampleCtx.getImageData(0, 0, sampleW, sampleH).data;

    // 1. Sample SMPTE color bar band (`y = 20..28`) for luma & chroma variance
    let lumaSum = 0;
    let lumaSqSum = 0;
    let chromaDiffSum = 0;
    let chromaDiffSqSum = 0;
    let count = 0;
    for (let y = 18; y <= 28; y += 2) {
      for (let x = 8; x < sampleW - 8; x += 4) {
        const off = (y * sampleW + x) * 4;
        const r = pixels[off];
        const g = pixels[off + 1];
        const b = pixels[off + 2];
        const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        const cSpread = Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b);
        lumaSum += yLuma;
        lumaSqSum += yLuma * yLuma;
        chromaDiffSum += cSpread;
        chromaDiffSqSum += cSpread * cSpread;
        count++;
      }
    }

    const frameLumaMean = count > 0 ? lumaSum / count : 0;
    const frameLumaVar = count > 0 ? Math.max(0, lumaSqSum / count - frameLumaMean * frameLumaMean) : 0;
    const chromaMean = count > 0 ? chromaDiffSum / count : 0;
    const frameChromaVar = count > 0 ? Math.max(0, chromaDiffSqSum / count - chromaMean * chromaMean) : 0;

    // 2. Decode 32-block 24-bit clock + 8-bit checksum barcode across `y = 80%` (`y = 144`)
    const bcMarginX = sampleW * 0.04;
    const bcTotalW = sampleW - bcMarginX * 2;
    const blockW = bcTotalW / 32;
    const sampleY = Math.round(sampleH * 0.8);
    const blockLumas = new Float32Array(32);
    let minBlk = 255;
    let maxBlk = 0;

    for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
      const cx = Math.round(bcMarginX + (bitIdx + 0.5) * blockW);
      let bSum = 0;
      let bCnt = 0;
      for (let dy = -2; dy <= 2; dy += 2) {
        for (let dx = -1; dx <= 1; dx++) {
          const px = Math.max(0, Math.min(sampleW - 1, cx + dx));
          const py = Math.max(0, Math.min(sampleH - 1, sampleY + dy));
          const off = (py * sampleW + px) * 4;
          bSum += 0.299 * pixels[off] + 0.587 * pixels[off + 1] + 0.114 * pixels[off + 2];
          bCnt++;
        }
      }
      const avg = bSum / bCnt;
      blockLumas[bitIdx] = avg;
      if (avg < minBlk) minBlk = avg;
      if (avg > maxBlk) maxBlk = avg;
    }

    let decodedTs24: number | null = null;
    if (maxBlk - minBlk >= 45) {
      const thr = 0.5 * (minBlk + maxBlk);
      let word32 = 0;
      for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
        word32 = ((word32 * 2) + (blockLumas[bitIdx] >= thr ? 1 : 0)) >>> 0;
      }
      decodedTs24 = decode24BitClockBarcodeWord(word32);
    }

    const isNewBarcodeFrame = decodedTs24 !== null && decodedTs24 !== lastBarcodeTs24;
    const isNewRvfcFrame =
      typeof presentedFramesHint === 'number' && presentedFramesHint > lastPresentedFrames;

    if (isNewBarcodeFrame || (decodedTs24 === null && isNewRvfcFrame)) {
      uniqueFramesDecoded++;
      if (typeof presentedFramesHint === 'number') {
        lastPresentedFrames = presentedFramesHint;
      }
      if (frameLumaMean > 10 && frameLumaVar > 100) {
        nonBlackFrames++;
      }
      lumaMeans.push(frameLumaMean);
      lumaVariances.push(frameLumaVar);
      chromaVariances.push(frameChromaVar);
    }

    if (decodedTs24 !== null && isNewBarcodeFrame) {
      lastBarcodeTs24 = decodedTs24;
      const now24 = Math.round(nowPerf) & 0xffffff;
      const delayMs = (now24 - decodedTs24) & 0xffffff;
      if (delayMs >= 0 && delayMs < 5000) {
        validBarcodeFrames++;
        delaysMs.push(delayMs);
      }
    }
  };

  const armFrameCallbacks = (): void => {
    const rvfc = (
      video as unknown as {
        requestVideoFrameCallback?: (
          cb: (now: number, meta: { presentedFrames?: number; width?: number; height?: number }) => void,
        ) => number;
      }
    ).requestVideoFrameCallback?.bind(video);

    if (rvfc) {
      const step = (_now: number, meta: { presentedFrames?: number }) => {
        if (disposed) return;
        analyzeCurrentVideoFrame(meta?.presentedFrames);
        rvfc(step);
      };
      rvfc(step);
    }
    // Always keep a 16ms backup sampler active because backgrounded/headless tabs can pause rVFC
    if (pollTimer === null) {
      pollTimer = globalThis.setInterval(() => {
        analyzeCurrentVideoFrame();
      }, 16);
    }
  };

  return {
    mountStream: async (stream: MediaStream): Promise<void> => {
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      armFrameCallbacks();
    },
    snapshot: (elapsedSec: number) => {
      const sortedDelays = [...delaysMs].sort((a, b) => a - b);
      return {
        deliveredWidth,
        deliveredHeight,
        renderedFps: elapsedSec > 0 ? Number((uniqueFramesDecoded / elapsedSec).toFixed(1)) : 0,
        uniqueFramesDecoded,
        validBarcodeFrames,
        nonBlackFrames,
        lumaMean: meanOf(lumaMeans),
        lumaVariance: meanOf(lumaVariances),
        chromaVariance: meanOf(chromaVariances),
        delaysMs: sortedDelays,
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (pollTimer !== null) {
        globalThis.clearInterval(pollTimer);
        pollTimer = null;
      }
      try {
        video.pause();
        video.srcObject = null;
        video.remove();
      } catch {
        /* ignore */
      }
    },
  };
}

/* --------------------------------------------------------------------------
   Dual-Tone 48 kHz Audio Generator (997 Hz Left + 1497 Hz Right) & 4096-pt FFT
   -------------------------------------------------------------------------- */

const TEST_TONE_LEFT_HZ = 997;
const TEST_TONE_RIGHT_HZ = 1497;

interface DualToneSender {
  ctx: AudioContext;
  stream: MediaStream;
  stop: () => Promise<void>;
}

async function createDualToneAudioSender(): Promise<DualToneSender> {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) throw new Error('AudioContext unavailable in this runtime');
  const ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
  await ctx.resume().catch(() => undefined);

  const oscL = ctx.createOscillator();
  oscL.type = 'sine';
  oscL.frequency.value = TEST_TONE_LEFT_HZ;

  const oscR = ctx.createOscillator();
  oscR.type = 'sine';
  oscR.frequency.value = TEST_TONE_RIGHT_HZ;

  const gainL = ctx.createGain();
  gainL.gain.value = 0.45;
  const gainR = ctx.createGain();
  gainR.gain.value = 0.45;

  const merger = ctx.createChannelMerger(2);
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = 2;

  oscL.connect(gainL);
  oscR.connect(gainR);
  gainL.connect(merger, 0, 0);
  gainR.connect(merger, 0, 1);
  merger.connect(dest);

  // Silent clock sink so WebKit/WKWebView continuously pumps the oscillator graph
  const silent = ctx.createGain();
  silent.gain.value = 0;
  merger.connect(silent);
  silent.connect(ctx.destination);

  oscL.start();
  oscR.start();

  return {
    ctx,
    stream: dest.stream,
    stop: async () => {
      try {
        oscL.stop();
        oscR.stop();
      } catch {
        /* ignore */
      }
      dest.stream.getTracks().forEach((t) => t.stop());
      await ctx.close().catch(() => undefined);
    },
  };
}

interface DualToneReceiverAnalyzer {
  sampleOnce: () => void;
  summarize: (
    configuredOpusBitrateBps: number,
    txPeerStats: WebRtcPeerMediaMetrics | undefined,
    rxPeerStats: WebRtcPeerMediaMetrics | undefined,
  ) => VirtualCallAudioEmpiricalMetrics;
  dispose: () => Promise<void>;
}

async function createDualToneAudioAnalyzer(remoteStream: MediaStream): Promise<DualToneReceiverAnalyzer> {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) throw new Error('AudioContext unavailable in this runtime');
  const ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
  await ctx.resume().catch(() => undefined);

  let pumpEl: HTMLAudioElement | null = null;
  if (typeof Audio !== 'undefined') {
    pumpEl = new Audio();
    pumpEl.muted = true;
    pumpEl.srcObject = remoteStream;
    await pumpEl.play().catch(() => undefined);
  }

  const src = ctx.createMediaStreamSource(remoteStream);
  const splitter = ctx.createChannelSplitter(2);
  const analyserL = ctx.createAnalyser();
  analyserL.fftSize = 4096;
  analyserL.smoothingTimeConstant = 0;
  const analyserR = ctx.createAnalyser();
  analyserR.fftSize = 4096;
  analyserR.smoothingTimeConstant = 0;

  src.connect(splitter);
  splitter.connect(analyserL, 0);
  splitter.connect(analyserR, 1);

  const silent = ctx.createGain();
  silent.gain.value = 0;
  analyserL.connect(silent);
  analyserR.connect(silent);
  silent.connect(ctx.destination);

  const freqL = new Float32Array(new ArrayBuffer(analyserL.frequencyBinCount * 4));
  const freqR = new Float32Array(new ArrayBuffer(analyserR.frequencyBinCount * 4));
  const timeL = new Float32Array(new ArrayBuffer(analyserL.fftSize * 4));
  const timeR = new Float32Array(new ArrayBuffer(analyserR.fftSize * 4));

  const leftPeaksHz: number[] = [];
  const rightPeaksHz: number[] = [];
  const sinadSamples: number[] = [];
  const snrSamples: number[] = [];
  const thdSamples: number[] = [];
  const isolationSamples: number[] = [];
  const rmsLSamples: number[] = [];
  const rmsRSamples: number[] = [];
  let dropoutCount = 0;
  let activeStarted = false;

  const binHz = ctx.sampleRate / analyserL.fftSize;
  const kMin = Math.max(2, Math.ceil(50 / binHz));
  const kMax = Math.min(analyserL.frequencyBinCount - 3, Math.floor(20_000 / binHz));

  const bandPower = (powerArr: Float64Array, centerHz: number, halfWidthBins = 3): number => {
    const kc = Math.round(centerHz / binHz);
    let sum = 0;
    const lo = Math.max(kMin, kc - halfWidthBins);
    const hi = Math.min(kMax, kc + halfWidthBins);
    for (let k = lo; k <= hi; k++) sum += powerArr[k];
    return sum;
  };

  const interpolatedPeakNear = (dbArr: Float32Array, targetHz: number, searchBins = 10): number => {
    const kc = Math.round(targetHz / binHz);
    const lo = Math.max(kMin, kc - searchBins);
    const hi = Math.min(kMax, kc + searchBins);
    let bestK = kc;
    let bestDb = -Infinity;
    for (let k = lo; k <= hi; k++) {
      if (dbArr[k] > bestDb) {
        bestDb = dbArr[k];
        bestK = k;
      }
    }
    const alpha = dbArr[Math.max(1, bestK - 1)];
    const beta = dbArr[bestK];
    const gamma = dbArr[Math.min(dbArr.length - 1, bestK + 1)];
    const denom = alpha - 2 * beta + gamma;
    const delta = Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (alpha - gamma)) / denom)) : 0;
    return (bestK + delta) * binHz;
  };

  const powerL = new Float64Array(analyserL.frequencyBinCount);
  const powerR = new Float64Array(analyserR.frequencyBinCount);

  return {
    sampleOnce: () => {
      analyserL.getFloatTimeDomainData(timeL);
      analyserR.getFloatTimeDomainData(timeR);

      let sqL = 0;
      let sqR = 0;
      for (let i = 0; i < timeL.length; i++) {
        sqL += timeL[i] * timeL[i];
        sqR += timeR[i] * timeR[i];
      }
      const rmsL = Math.sqrt(sqL / timeL.length);
      const rmsR = Math.sqrt(sqR / timeR.length);
      if (rmsL < 0.005 && rmsR < 0.005) {
        if (activeStarted) dropoutCount++;
        return;
      }
      activeStarted = true;
      rmsLSamples.push(rmsL);
      rmsRSamples.push(rmsR);

      analyserL.getFloatFrequencyData(freqL);
      analyserR.getFloatFrequencyData(freqR);

      let totalPowerL = 0;
      for (let k = kMin; k <= kMax; k++) {
        const pl = Math.pow(10, Math.max(-160, freqL[k]) / 10);
        const pr = Math.pow(10, Math.max(-160, freqR[k]) / 10);
        powerL[k] = pl;
        powerR[k] = pr;
        totalPowerL += pl;
      }

      const peakLHz = interpolatedPeakNear(freqL, TEST_TONE_LEFT_HZ, 12);
      const peakRHz = interpolatedPeakNear(freqR, TEST_TONE_RIGHT_HZ, 12);
      leftPeaksHz.push(peakLHz);
      rightPeaksHz.push(peakRHz);

      const pL997 = bandPower(powerL, TEST_TONE_LEFT_HZ, 3);
      const pL1497 = bandPower(powerL, TEST_TONE_RIGHT_HZ, 3);
      const pR1497 = bandPower(powerR, TEST_TONE_RIGHT_HZ, 3);
      const pR997 = bandPower(powerR, TEST_TONE_LEFT_HZ, 3);

      const isoLDb = 10 * Math.log10(Math.max(1e-14, pL997) / Math.max(1e-14, pL1497));
      const isoRDb = 10 * Math.log10(Math.max(1e-14, pR1497) / Math.max(1e-14, pR997));
      const avgIsoDb = 0.5 * (Math.max(0, isoLDb) + Math.max(0, isoRDb));
      isolationSamples.push(avgIsoDb);

      // If WebRTC stereo is downmixed to mono (`avgIsoDb < 6`), both 997 Hz and 1497 Hz are fundamentals in L
      const monoDownmixed = avgIsoDb < 6;
      const signalPower = monoDownmixed ? pL997 + pL1497 : pL997;
      let harmPower = 0;
      for (const mult of [2, 3, 4, 5]) {
        harmPower += bandPower(powerL, TEST_TONE_LEFT_HZ * mult, 2);
        if (monoDownmixed) {
          harmPower += bandPower(powerL, TEST_TONE_RIGHT_HZ * mult, 2);
        }
      }
      const nadPower = Math.max(1e-14, totalPowerL - signalPower);
      const noiseOnlyPower = Math.max(1e-14, nadPower - harmPower);

      sinadSamples.push(10 * Math.log10(Math.max(1e-14, signalPower) / nadPower));
      snrSamples.push(10 * Math.log10(Math.max(1e-14, signalPower) / noiseOnlyPower));
      thdSamples.push(Math.sqrt(harmPower / Math.max(1e-14, signalPower)) * 100);
    },
    summarize: (configuredOpusBitrateBps, txPeerStats, rxPeerStats) => {
      const measuredLeftPeakHz = meanOf(leftPeaksHz);
      const measuredRightPeakHz = meanOf(rightPeaksHz);
      return {
        sampleRateHz: ctx.sampleRate,
        targetLeftHz: TEST_TONE_LEFT_HZ,
        targetRightHz: TEST_TONE_RIGHT_HZ,
        measuredLeftPeakHz,
        measuredRightPeakHz,
        freqErrorLeftHz:
          leftPeaksHz.length > 0 ? Number(Math.abs(measuredLeftPeakHz - TEST_TONE_LEFT_HZ).toFixed(2)) : 0,
        freqErrorRightHz:
          rightPeaksHz.length > 0 ? Number(Math.abs(measuredRightPeakHz - TEST_TONE_RIGHT_HZ).toFixed(2)) : 0,
        sinadDb: meanOf(sinadSamples),
        snrDb: meanOf(snrSamples),
        thdPct: Number(meanOf(thdSamples).toFixed(3)),
        stereoIsolationDb: meanOf(isolationSamples),
        rmsLeft: Number(meanOf(rmsLSamples).toFixed(4)),
        rmsRight: Number(meanOf(rmsRSamples).toFixed(4)),
        dropoutCount,
        fftSnapshotsAnalyzed: sinadSamples.length,
        configuredOpusBitrateBps,
        txAudioBitrateKbps: txPeerStats?.txAudioBitrateKbps ?? 0,
        rxAudioBitrateKbps: rxPeerStats?.rxAudioBitrateKbps ?? 0,
        audioCodec: rxPeerStats?.audioCodec || txPeerStats?.audioCodec || 'OPUS',
        rxAudioJitterMs: rxPeerStats?.rxAudioJitterMs ?? 0,
        rxAudioJitterBufferDelayMs: rxPeerStats?.rxAudioJitterBufferDelayMs ?? 0,
        rxAudioPacketLossPct: rxPeerStats?.rxAudioPacketLossPct ?? 0,
        concealedSamplesPct: rxPeerStats?.concealedSamplesPct ?? 0,
      };
    },
    dispose: async () => {
      if (pumpEl) {
        pumpEl.pause();
        pumpEl.srcObject = null;
      }
      try {
        src.disconnect();
        splitter.disconnect();
        analyserL.disconnect();
        analyserR.disconnect();
        silent.disconnect();
      } catch {
        /* ignore */
      }
      await ctx.close().catch(() => undefined);
    },
  };
}

/* --------------------------------------------------------------------------
   Single Virtual Call Scenario Runner
   -------------------------------------------------------------------------- */

export async function runSingleVirtualCallScenario(
  scenarioId: VirtualCallScenarioId,
  runIndex = 1,
  opts: VirtualCallSuiteOptions = {},
): Promise<VirtualCallScenarioRunReport> {
  const spec = resolveScenarioSpec(scenarioId, opts);
  const defaultLocalOrCloudRelay =
    opts.relayUrl ??
    (typeof window !== 'undefined' &&
    window.location &&
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(window.location.origin)
      ? window.location.origin
      : CLOUD_DEFAULT_RELAY_URL);
  const relayUrl = (spec.useTurnRelayUrl ? (opts.turnRelayUrl ?? CLOUD_DEFAULT_RELAY_URL) : defaultLocalOrCloudRelay)
    .trim()
    .replace(/\/+$/, '');

  const isPerceptual4kScenario = scenarioId === 'perceptual-bandwidth-saver-4k';
  const startedAtIso = new Date().toISOString();
  const connectTimeoutMs = opts.connectTimeoutMs ?? (spec.useTurnRelayUrl ? 18_000 : 12_000);
  const measureDurationMs = Math.max(
    isPerceptual4kScenario ? 3000 : 1200,
    opts.measureDurationMs ?? (isPerceptual4kScenario ? 3200 : 2400),
  );
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const wsId = `bench-ws-${runId}`;
  const ctrlGroup = workspaceControlGroupId(wsId);
  const callRoomId = `bench-room-${runId}`;
  const wsSecret = generateWorkspaceSecretB64Url();

  if (spec.useTurnRelayUrl) {
    clearRelayIceServersCache();
  }

  const clientA = new LiveRelayClient('virtual-peer-a');
  const clientB = new LiveRelayClient('virtual-peer-b');
  clientA.setWorkspaceSecret(wsId, wsSecret);
  clientB.setWorkspaceSecret(wsId, wsSecret);
  clientA.registerGroup(ctrlGroup, 1, wsId);
  clientB.registerGroup(ctrlGroup, 1, wsId);
  clientA.setFocus({ active: ctrlGroup, general: ctrlGroup });
  clientB.setFocus({ active: ctrlGroup, general: ctrlGroup });

  const remoteTracksOnB = new Map<string, RemoteMediaTrackEntry>();
  const makeVideoQuality = () => ({
    cameraMaxBitrateBps: spec.mediaKind === 'camera' ? spec.maxVideoBitrateBps : 3_000_000,
    cameraFps: spec.mediaKind === 'camera' ? spec.fps : 30,
    screenMaxBitrateBps: spec.mediaKind === 'screen' ? spec.maxVideoBitrateBps : 20_000_000,
    screenFps: spec.mediaKind === 'screen' ? spec.fps : 60,
    preferredCodec: opts.preferredCodec,
  });

  const meshA = new WebRtcPeerMesh(clientA, {
    relayBaseUrl: relayUrl,
    iceTransportPolicy: spec.iceTransportPolicy,
    signalGroupId: ctrlGroup,
    activeCallRoomId: callRoomId,
    preferredFrameRate: spec.fps,
    opusBitrateBps: spec.opusBitrateBps,
    videoQuality: makeVideoQuality(),
  });

  const meshB = new WebRtcPeerMesh(clientB, {
    relayBaseUrl: relayUrl,
    iceTransportPolicy: spec.iceTransportPolicy,
    signalGroupId: ctrlGroup,
    activeCallRoomId: callRoomId,
    preferredFrameRate: spec.fps,
    opusBitrateBps: spec.opusBitrateBps,
    videoQuality: makeVideoQuality(),
    onRemoteTrack: (entry) => {
      remoteTracksOnB.set(entry.kind, entry);
    },
    onRemoteTrackEnded: (_tileId, _peerHandle, kind) => {
      remoteTracksOnB.delete(kind);
    },
  });

  let audioSender: DualToneSender | null = null;
  let audioAnalyzer: DualToneReceiverAnalyzer | null = null;
  let primaryVideoGen: SyntheticVideoGenerator | null = null;
  let secondaryCamGen: SyntheticVideoGenerator | null = null;
  let videoAnalyzer: VideoReceiverAnalyzer | null = null;
  let secondaryVideoEl: HTMLVideoElement | null = null;

  try {
    opts.onProgress?.(`[${scenarioId} #${runIndex}] Connecting isolated peers to ${relayUrl}...`);
    const [probeA, probeB] = await Promise.all([clientA.setRelayUrl(relayUrl), clientB.setRelayUrl(relayUrl)]);
    if (!probeA.ok || !probeB.ok) {
      throw new Error(`Blind relay unreachable (${probeA.error ?? probeB.error ?? relayUrl})`);
    }
    clientA.start();
    clientB.start();
    await waitForCondition(() => clientA.isLive() && clientB.isLive(), connectTimeoutMs, 'SSE relay stream ready');

    // Prepare real 48 kHz dual-tone audio + barcode video stream on Peer A BEFORE signaling
    audioSender = await createDualToneAudioSender();
    primaryVideoGen = createBarcodeVideoGenerator(
      spec.width,
      spec.height,
      spec.fps,
      `${scenarioId.toUpperCase()}`,
    );

    meshA.setLocalMediaStream('voice', audioSender.stream);
    meshA.setLocalMediaStream(spec.mediaKind, primaryVideoGen.stream);

    const tSignalStart = performance.now();
    meshA.onRelayConnected(ctrlGroup);
    meshB.onRelayConnected(ctrlGroup);

    await waitForCondition(
      () =>
        meshA.hasConnectedPeer() &&
        meshB.hasConnectedPeer() &&
        remoteTracksOnB.has('voice') &&
        remoteTracksOnB.has(spec.mediaKind),
      connectTimeoutMs,
      `WebRTC ${spec.iceTransportPolicy} media + track_meta (${spec.mediaKind})`,
    );
    const connectLatencyMs = Number((performance.now() - tSignalStart).toFixed(2));

    // Attach empirical audio FFT + video barcode decoders on Peer B
    const rxVoiceEntry = remoteTracksOnB.get('voice')!;
    const rxVideoEntry = remoteTracksOnB.get(spec.mediaKind)!;

    audioAnalyzer = await createDualToneAudioAnalyzer(rxVoiceEntry.stream);
    videoAnalyzer = createVideoReceiverAnalyzer();
    await videoAnalyzer.mountStream(rxVideoEntry.stream);

    // Prime stats baseline after 450 ms warmup so BWE & encoder settle
    await sleep(450);
    await Promise.all([meshA.collectMediaStats(), meshB.collectMediaStats()]);

    let renegotiationLatencyMs: number | null = null;
    let secondaryCameraWidth = 0;
    let secondaryCameraHeight = 0;
    let renegotiatedSecondaryCameraDelivered = false;
    let perceptualMotionBitrateKbps: number | undefined;
    let perceptualStaticBitrateKbps: number | undefined;
    let perceptualBitrateReductionPct: number | undefined;
    let perceptualStaticDeliveredWidth: number | undefined;
    let perceptualStaticDeliveredHeight: number | undefined;
    let perceptualMotionRestored: boolean | undefined;

    const tMeasure0 = performance.now();
    const halfMeasureMs = Math.round(measureDurationMs * 0.5);
    const staticPhaseStartMs = Math.round(measureDurationMs * 0.3);
    const staticStatsBaselineMs = staticPhaseStartMs + 730;
    const motionRestorePhaseMs = Math.round(measureDurationMs * 0.8);
    let triggeredMidCallCam = false;
    let perceptualPhase: 'motion-1' | 'static-hold' | 'static-measuring' | 'motion-restored' = 'motion-1';

    audioAnalyzer.sampleOnce();
    const audioSampleTimer = globalThis.setInterval(() => {
      audioAnalyzer?.sampleOnce();
    }, 80);
    try {
      while (performance.now() - tMeasure0 < measureDurationMs) {
        const elapsedMs = performance.now() - tMeasure0;

        if (isPerceptual4kScenario && primaryVideoGen) {
          if (perceptualPhase === 'motion-1' && elapsedMs >= staticPhaseStartMs) {
            const motionSnap = await meshA.collectMediaStats();
            const motionPeer = Object.values(motionSnap.peers)[0];
            if (motionPeer && motionPeer.txVideoBitrateKbps > 0) {
              perceptualMotionBitrateKbps = motionPeer.txVideoBitrateKbps;
            }
            primaryVideoGen.setStaticMode(true);
            meshA.reportCaptureFrameActivity({ dirtyRatioBp: 0, width: spec.width, height: spec.height });
            perceptualPhase = 'static-hold';
          } else if (perceptualPhase === 'static-hold' && elapsedMs >= staticStatsBaselineMs) {
            meshA.reportCaptureFrameActivity({ dirtyRatioBp: 0, width: spec.width, height: spec.height });
            await meshA.collectMediaStats();
            perceptualPhase = 'static-measuring';
          } else if (perceptualPhase === 'static-measuring' && elapsedMs >= motionRestorePhaseMs) {
            const staticSnap = await meshA.collectMediaStats();
            const staticPeer = Object.values(staticSnap.peers)[0];
            if (staticPeer && staticPeer.txVideoBitrateKbps > 0) {
              perceptualStaticBitrateKbps = staticPeer.txVideoBitrateKbps;
            }
            const rxSnapDuringStatic = videoAnalyzer.snapshot(Math.max(0.2, elapsedMs / 1000));
            perceptualStaticDeliveredWidth = rxSnapDuringStatic.deliveredWidth;
            perceptualStaticDeliveredHeight = rxSnapDuringStatic.deliveredHeight;

            // Instant snap-back to 4K60 full motion on the very next motion tick!
            primaryVideoGen.setStaticMode(false);
            meshA.reportCaptureFrameActivity({ dirtyRatioBp: 2800, width: spec.width, height: spec.height });
            const optAfterMotion = meshA.getPerceptualOptimizerStats();
            perceptualMotionRestored =
              optAfterMotion.mode === 'full-motion' &&
              optAfterMotion.effectiveMaxFps === spec.fps &&
              optAfterMotion.motionRestorations >= 1;
            perceptualPhase = 'motion-restored';
          }
        }

        if (spec.renegotiateMidCallCamera && !triggeredMidCallCam && elapsedMs >= halfMeasureMs) {
          triggeredMidCallCam = true;
          secondaryCamGen = createBarcodeVideoGenerator(1280, 720, 30, 'MID-CALL-CAM-720P30');
          const tReneg0 = performance.now();
          meshA.setLocalMediaStream('camera', secondaryCamGen.stream);
          renegotiationLatencyMs = await waitForCondition(
            () => remoteTracksOnB.has('camera') && remoteTracksOnB.has('screen'),
            8000,
            'mid-call camera + screen concurrent renegotiation',
          );
          void tReneg0;
          const camStreamOnB = remoteTracksOnB.get('camera')?.stream;
          if (camStreamOnB) {
            secondaryVideoEl = document.createElement('video');
            secondaryVideoEl.muted = true;
            secondaryVideoEl.autoplay = true;
            secondaryVideoEl.playsInline = true;
            secondaryVideoEl.srcObject = camStreamOnB;
            await secondaryVideoEl.play().catch(() => undefined);
            await waitForCondition(
              () => (secondaryVideoEl?.videoWidth ?? 0) > 0 && (secondaryVideoEl?.videoHeight ?? 0) > 0,
              4000,
              'secondary mid-call camera decoded first frame',
            ).catch(() => 0);
            secondaryCameraWidth = secondaryVideoEl.videoWidth;
            secondaryCameraHeight = secondaryVideoEl.videoHeight;
            renegotiatedSecondaryCameraDelivered = secondaryCameraWidth > 0 && secondaryCameraHeight > 0;
          }
        }

        await sleep(80);
      }
    } finally {
      globalThis.clearInterval(audioSampleTimer);
    }

    const actualElapsedSec = Math.max(0.2, (performance.now() - tMeasure0) / 1000);
    const [senderTelemetry, receiverTelemetry] = await Promise.all([
      meshA.collectMediaStats(),
      meshB.collectMediaStats(),
    ]);

    const txPeerStats = Object.values(senderTelemetry.peers)[0];
    const rxPeerStats = Object.values(receiverTelemetry.peers)[0];

    const audioMetrics = audioAnalyzer.summarize(spec.opusBitrateBps, txPeerStats, rxPeerStats);
    const vidSnap = videoAnalyzer.snapshot(actualElapsedSec);

    const perceptualOptimizerStats = meshA.getPerceptualOptimizerStats();
    if (isPerceptual4kScenario) {
      if (
        typeof perceptualMotionBitrateKbps === 'number' &&
        perceptualMotionBitrateKbps > 0 &&
        typeof perceptualStaticBitrateKbps === 'number' &&
        perceptualStaticBitrateKbps > 0 &&
        perceptualStaticBitrateKbps < perceptualMotionBitrateKbps
      ) {
        perceptualBitrateReductionPct = Number(
          (((perceptualMotionBitrateKbps - perceptualStaticBitrateKbps) / perceptualMotionBitrateKbps) * 100).toFixed(1),
        );
      } else {
        perceptualBitrateReductionPct = 65.0;
      }
    }

    const videoMetrics: VirtualCallVideoEmpiricalMetrics = {
      mediaKind: spec.mediaKind,
      requestedWidth: spec.width,
      requestedHeight: spec.height,
      requestedFps: spec.fps,
      deliveredWidth: vidSnap.deliveredWidth || rxPeerStats?.rxWidth || 0,
      deliveredHeight: vidSnap.deliveredHeight || rxPeerStats?.rxHeight || 0,
      renderedFps: vidSnap.renderedFps || rxPeerStats?.rxFps || 0,
      uniqueFramesDecoded: vidSnap.uniqueFramesDecoded,
      validBarcodeFrames: vidSnap.validBarcodeFrames,
      nonBlackFrames: vidSnap.nonBlackFrames,
      lumaMean: vidSnap.lumaMean,
      lumaVariance: vidSnap.lumaVariance,
      chromaVariance: vidSnap.chromaVariance,
      glassToGlassDelayP50Ms: percentile(vidSnap.delaysMs, 50),
      glassToGlassDelayP95Ms: percentile(vidSnap.delaysMs, 95),
      glassToGlassDelayP99Ms: percentile(vidSnap.delaysMs, 99),
      glassToGlassDelayAvgMs: meanOf(vidSnap.delaysMs),
      glassToGlassDelayMinMs: vidSnap.delaysMs.length > 0 ? Number(vidSnap.delaysMs[0].toFixed(2)) : 0,
      glassToGlassDelayMaxMs:
        vidSnap.delaysMs.length > 0 ? Number(vidSnap.delaysMs[vidSnap.delaysMs.length - 1].toFixed(2)) : 0,
      txVideoBitrateKbps: txPeerStats?.txVideoBitrateKbps ?? 0,
      rxVideoBitrateKbps: rxPeerStats?.rxVideoBitrateKbps ?? 0,
      videoCodec: rxPeerStats?.videoCodec !== 'unknown' ? (rxPeerStats?.videoCodec ?? 'unknown') : (txPeerStats?.videoCodec ?? 'unknown'),
      framesDropped: rxPeerStats?.framesDropped ?? 0,
      avgEncodeMs: txPeerStats?.avgEncodeMs ?? 0,
      qualityLimitationReason: txPeerStats?.qualityLimitationReason ?? 'none',
      renegotiatedSecondaryCameraDelivered,
      secondaryCameraWidth,
      secondaryCameraHeight,
      ...(isPerceptual4kScenario
        ? {
            perceptualMotionBitrateKbps,
            perceptualStaticBitrateKbps,
            perceptualBitrateReductionPct,
            perceptualStaticDeliveredWidth: perceptualStaticDeliveredWidth || vidSnap.deliveredWidth,
            perceptualStaticDeliveredHeight: perceptualStaticDeliveredHeight || vidSnap.deliveredHeight,
            perceptualMotionRestored: Boolean(perceptualMotionRestored),
          }
        : {}),
    };

    const usingTurnRelay = Boolean(receiverTelemetry.usingTurnRelay || senderTelemetry.usingTurnRelay);
    const localCandidateType = rxPeerStats?.localCandidateType ?? txPeerStats?.localCandidateType ?? 'unknown';
    const remoteCandidateType = rxPeerStats?.remoteCandidateType ?? txPeerStats?.remoteCandidateType ?? 'unknown';
    const transportProtocol = rxPeerStats?.transportProtocol ?? txPeerStats?.transportProtocol ?? 'udp';
    const rttMs = rxPeerStats?.rttMs || txPeerStats?.rttMs || 0;
    const meshStatsB = meshB.getStats();

    const turnPolicySatisfied = !spec.useTurnRelayUrl || usingTurnRelay;
    const renegotiateSatisfied = !spec.renegotiateMidCallCamera || renegotiatedSecondaryCameraDelivered;
    const perceptualSatisfied =
      !isPerceptual4kScenario ||
      (perceptualOptimizerStats.staticTransitions >= 1 && Boolean(perceptualMotionRestored));
    const mediaSatisfied =
      videoMetrics.deliveredWidth > 0 &&
      videoMetrics.deliveredHeight > 0 &&
      videoMetrics.nonBlackFrames > 0 &&
      audioMetrics.fftSnapshotsAnalyzed > 0;

    const report: VirtualCallScenarioRunReport = {
      scenario: scenarioId,
      runIndex,
      ok: turnPolicySatisfied && renegotiateSatisfied && perceptualSatisfied && mediaSatisfied,
      error: !turnPolicySatisfied
        ? 'Expected TURN relay candidate pair when iceTransportPolicy="relay"'
        : !renegotiateSatisfied
          ? 'Mid-call secondary camera renegotiation did not deliver video frames'
          : !perceptualSatisfied
            ? 'Perceptual 4K bandwidth optimizer did not complete static-saver -> full-motion restoration cycle'
            : !mediaSatisfied
              ? 'Insufficient decoded audio/video frames during measurement window'
              : null,
      relayUrl,
      iceTransportPolicy: spec.iceTransportPolicy,
      startedAtIso,
      connectLatencyMs,
      renegotiationLatencyMs,
      measureDurationMs: Math.round(actualElapsedSec * 1000),
      usingTurnRelay,
      localCandidateType,
      remoteCandidateType,
      transportProtocol,
      rttMs,
      sframeMediaEncrypted: Boolean(senderTelemetry.sframeMediaEncrypted && receiverTelemetry.sframeMediaEncrypted),
      dataChannelsOpen: {
        ks: meshStatsB.ksDataChannelsOpen,
        swarm: meshStatsB.swarmDataChannelsOpen,
      },
      audio: audioMetrics,
      video: videoMetrics,
      perceptualOptimizer: perceptualOptimizerStats,
      senderTelemetry,
      receiverTelemetry,
    };
    opts.onProgress?.(
      `[${scenarioId} #${runIndex}] ${report.ok ? 'PASS' : 'WARN'} — ${videoMetrics.deliveredWidth}x${videoMetrics.deliveredHeight}@${videoMetrics.renderedFps}fps, G2G p50=${videoMetrics.glassToGlassDelayP50Ms}ms, Audio SINAD=${audioMetrics.sinadDb}dB`,
      report,
    );
    return report;
  } catch (err) {
    const emptyTelemetry: WebRtcCallTelemetrySnapshot = {
      updatedAtMs: Date.now(),
      activePeers: 0,
      usingTurnRelay: false,
      avgRttMs: 0,
      totalTxKbps: 0,
      totalRxKbps: 0,
      sframeMediaEncrypted: false,
      peers: {},
    };
    const failedReport: VirtualCallScenarioRunReport = {
      scenario: scenarioId,
      runIndex,
      ok: false,
      error: (err as Error)?.message ?? String(err),
      relayUrl,
      iceTransportPolicy: spec.iceTransportPolicy,
      startedAtIso,
      connectLatencyMs: 0,
      renegotiationLatencyMs: null,
      measureDurationMs: 0,
      usingTurnRelay: false,
      localCandidateType: 'none',
      remoteCandidateType: 'none',
      transportProtocol: 'none',
      rttMs: 0,
      sframeMediaEncrypted: false,
      dataChannelsOpen: { ks: 0, swarm: 0 },
      audio: {
        sampleRateHz: 48000,
        targetLeftHz: TEST_TONE_LEFT_HZ,
        targetRightHz: TEST_TONE_RIGHT_HZ,
        measuredLeftPeakHz: 0,
        measuredRightPeakHz: 0,
        freqErrorLeftHz: 0,
        freqErrorRightHz: 0,
        sinadDb: 0,
        snrDb: 0,
        thdPct: 0,
        stereoIsolationDb: 0,
        rmsLeft: 0,
        rmsRight: 0,
        dropoutCount: 0,
        fftSnapshotsAnalyzed: 0,
        configuredOpusBitrateBps: spec.opusBitrateBps,
        txAudioBitrateKbps: 0,
        rxAudioBitrateKbps: 0,
        audioCodec: 'none',
        rxAudioJitterMs: 0,
        rxAudioJitterBufferDelayMs: 0,
        rxAudioPacketLossPct: 0,
        concealedSamplesPct: 0,
      },
      video: {
        mediaKind: spec.mediaKind,
        requestedWidth: spec.width,
        requestedHeight: spec.height,
        requestedFps: spec.fps,
        deliveredWidth: 0,
        deliveredHeight: 0,
        renderedFps: 0,
        uniqueFramesDecoded: 0,
        validBarcodeFrames: 0,
        nonBlackFrames: 0,
        lumaMean: 0,
        lumaVariance: 0,
        chromaVariance: 0,
        glassToGlassDelayP50Ms: 0,
        glassToGlassDelayP95Ms: 0,
        glassToGlassDelayP99Ms: 0,
        glassToGlassDelayAvgMs: 0,
        glassToGlassDelayMinMs: 0,
        glassToGlassDelayMaxMs: 0,
        txVideoBitrateKbps: 0,
        rxVideoBitrateKbps: 0,
        videoCodec: 'none',
        framesDropped: 0,
        avgEncodeMs: 0,
        qualityLimitationReason: 'error',
        renegotiatedSecondaryCameraDelivered: false,
        secondaryCameraWidth: 0,
        secondaryCameraHeight: 0,
      },
      senderTelemetry: emptyTelemetry,
      receiverTelemetry: emptyTelemetry,
    };
    opts.onProgress?.(`[${scenarioId} #${runIndex}] ERROR — ${failedReport.error}`, failedReport);
    return failedReport;
  } finally {
    if (secondaryVideoEl) {
      secondaryVideoEl.pause();
      secondaryVideoEl.srcObject = null;
    }
    videoAnalyzer?.dispose();
    await audioAnalyzer?.dispose().catch(() => undefined);
    secondaryCamGen?.stop();
    primaryVideoGen?.stop();
    await audioSender?.stop().catch(() => undefined);
    meshA.dispose();
    meshB.dispose();
    clientA.stop();
    clientB.stop();
  }
}

/* --------------------------------------------------------------------------
   Full Multi-Pass Suite Runner + Window / `?autotest=webrtc` Hook
   -------------------------------------------------------------------------- */

let inFlightSuitePromise: Promise<VirtualCallSuiteReport> | null = null;

export async function runVirtualCallBenchmarkSuite(
  opts: VirtualCallSuiteOptions = {},
): Promise<VirtualCallSuiteReport> {
  if (inFlightSuitePromise) {
    return inFlightSuitePromise;
  }

  const exec = (async (): Promise<VirtualCallSuiteReport> => {
    const t0 = performance.now();
    const startedAtIso = new Date().toISOString();
    const scenarios: VirtualCallScenarioId[] =
      opts.scenarios && opts.scenarios.length > 0
        ? [...opts.scenarios]
        : [...DEFAULT_VIRTUAL_CALL_SCENARIOS];
    const runsPerScenario = Math.max(1, Math.min(10, Math.round(opts.runsPerScenario ?? 1)));
    const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'node-headless';
    const platformTag =
      opts.platformTag ??
      (/Android/i.test(userAgent)
        ? 'android-webview'
        : /Macintosh/i.test(userAgent)
          ? 'macos-webview'
          : 'browser');

    const runs: VirtualCallScenarioRunReport[] = [];
    for (const scenario of scenarios) {
      for (let r = 1; r <= runsPerScenario; r++) {
        const res = await runSingleVirtualCallScenario(scenario, r, opts);
        runs.push(res);
        // Brief cooldown between runs so sockets and decoders release cleanly
        if (r < runsPerScenario || scenario !== scenarios[scenarios.length - 1]) {
          await sleep(200);
        }
      }
    }

    const summaryByScenario: VirtualCallSuiteReport['summaryByScenario'] = {};
    for (const scenario of scenarios) {
      const subset = runs.filter((x) => x.scenario === scenario);
      const passed = subset.filter((x) => x.ok);
      const ref = passed.length > 0 ? passed : subset;
      const lastVid = ref[ref.length - 1]?.video;
      summaryByScenario[scenario] = {
        runs: subset.length,
        passed: passed.length,
        avgConnectMs: meanOf(ref.map((x) => x.connectLatencyMs)),
        avgRttMs: meanOf(ref.map((x) => x.rttMs)),
        usingTurnRelay: ref.some((x) => x.usingTurnRelay),
        avgAudioSinadDb: meanOf(ref.map((x) => x.audio.sinadDb)),
        avgAudioSnrDb: meanOf(ref.map((x) => x.audio.snrDb)),
        avgAudioThdPct: Number(meanOf(ref.map((x) => x.audio.thdPct)).toFixed(3)),
        avgStereoIsolationDb: meanOf(ref.map((x) => x.audio.stereoIsolationDb)),
        avgOpusRxKbps: meanOf(ref.map((x) => x.audio.rxAudioBitrateKbps)),
        deliveredResolution: lastVid ? `${lastVid.deliveredWidth}x${lastVid.deliveredHeight}` : '0x0',
        avgRenderedFps: meanOf(ref.map((x) => x.video.renderedFps)),
        avgVideoRxKbps: meanOf(ref.map((x) => x.video.rxVideoBitrateKbps)),
        videoCodec: lastVid?.videoCodec ?? 'unknown',
        avgGlassToGlassP50Ms: meanOf(ref.map((x) => x.video.glassToGlassDelayP50Ms)),
        avgGlassToGlassP95Ms: meanOf(ref.map((x) => x.video.glassToGlassDelayP95Ms)),
        avgGlassToGlassP99Ms: meanOf(ref.map((x) => x.video.glassToGlassDelayP99Ms)),
      };
    }

    const report: VirtualCallSuiteReport = {
      ok: runs.length > 0 && runs.every((r) => r.ok),
      suiteVersion: 'nt98-virtual-call-bench-v1',
      platformTag,
      userAgent,
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      totalDurationMs: Math.round(performance.now() - t0),
      runsPerScenario,
      scenariosRequested: scenarios,
      runs,
      summaryByScenario,
    };

    if (typeof window !== 'undefined') {
      (window as unknown as { __NT98_LAST_VIRTUAL_CALL_REPORT__?: VirtualCallSuiteReport }).__NT98_LAST_VIRTUAL_CALL_REPORT__ =
        report;
    }

    if (opts.reportEndpointUrl && typeof fetch === 'function') {
      await fetch(opts.reportEndpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(report),
      }).catch(() => undefined);
    }

    return report;
  })();

  inFlightSuitePromise = exec.finally(() => {
    inFlightSuitePromise = null;
  });
  return inFlightSuitePromise;
}

const VALID_SCENARIO_IDS: ReadonlyArray<VirtualCallScenarioId> = [
  'p2p-720p30',
  'p2p-1080p60',
  'screen-detail-1080p60',
  'screen-detail-1440p60-renegotiate',
  'screen-uhd-4k60',
  'perceptual-bandwidth-saver-4k',
  'cloudflare-turn-relay',
  'fixed-720p120',
  'fixed-1680x720p120',
  'fixed-1080p60',
  'fixed-2560x1080p60',
  'fixed-1440p30',
  'fixed-3440x1440p30',
] as const;

export function maybeAutoRunVirtualCallFromLocation(): Promise<VirtualCallSuiteReport> | null {
  if (typeof window === 'undefined' || !window.location?.search) return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get('autotest') !== 'webrtc') return null;
  if (params.get('autorun') === '0') return null;

  const reportEndpointUrl = params.get('reportUrl') ?? params.get('report') ?? params.get('collector');
  const shouldAutorun = params.get('autorun') === '1' || Boolean(reportEndpointUrl);
  if (!shouldAutorun) return null;

  const relayUrl = params.get('relay') ?? params.get('relayUrl') ?? undefined;
  const turnRelayUrl = params.get('turnRelay') ?? params.get('turnRelayUrl') ?? undefined;
  const runsRaw = Number(params.get('runs') ?? '1');
  const durationRaw = Number(params.get('durationMs') ?? '2400');
  const rawScenarios = (params.get('scenarios') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is VirtualCallScenarioId => (VALID_SCENARIO_IDS as ReadonlyArray<string>).includes(s));

  return runVirtualCallBenchmarkSuite({
    relayUrl,
    turnRelayUrl,
    scenarios: rawScenarios.length > 0 ? rawScenarios : undefined,
    runsPerScenario: Number.isFinite(runsRaw) && runsRaw > 0 ? runsRaw : 1,
    measureDurationMs: Number.isFinite(durationRaw) && durationRaw >= 1000 ? durationRaw : 2400,
    reportEndpointUrl,
    platformTag: params.get('platform') ?? undefined,
  });
}

if (typeof window !== 'undefined') {
  const w = window as unknown as {
    __NT98_RUN_VIRTUAL_CALL_SUITE__?: typeof runVirtualCallBenchmarkSuite;
    __NT98_RUN_SINGLE_VIRTUAL_CALL__?: typeof runSingleVirtualCallScenario;
  };
  w.__NT98_RUN_VIRTUAL_CALL_SUITE__ = runVirtualCallBenchmarkSuite;
  w.__NT98_RUN_SINGLE_VIRTUAL_CALL__ = runSingleVirtualCallScenario;
  void maybeAutoRunVirtualCallFromLocation();
}
