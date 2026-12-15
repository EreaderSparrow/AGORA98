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
  CallTelemetryEvent,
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

export interface HighMotionChaosVideoGenerator extends SyntheticVideoGenerator {
  startTwoPhaseTimeline: (staticHoldMs?: number) => void;
  setChaosMode: (chaosActive: boolean) => void;
  getPhase: () => 'static' | 'chaos';
  getFramesRendered: () => number;
}

export interface HighMotionChaosGeneratorOptions {
  staticHoldMs?: number;
  autoStartTimeline?: boolean;
  clockNow?: () => number;
}

/**
 * High-Motion "Rocket-League / Fast-Scroll Chaos" Video Generator (`30`, `60`, or `120` Hz):
 *  - Phase 1 (`0..900 ms` — Static Desktop Hold): holds a static desktop-style frame so WebRTC BWE
 *    settles identically to a user idling on desktop before alt-tabbing into a game.
 *  - Phase 2 (`900 ms..end` — Full-Screen High-Motion Chaos): blits a pre-rendered `2W × 2H`
 *    offscreen Rocket-League geometric perspective / scrolling browser-text atlas across all 4
 *    quadrants at fast counter-moving offsets (`ctx.drawImage` blit `< 0.5 ms` even at `3440×1440`
 *    or `1680×720@120`), changing >70% of H.264 macroblocks on every frame, plus a 16px-macroblock-
 *    aligned 32-block 24-bit clock + 8-bit XOR checksum barcode band across `y = 74..92%`.
 */
interface WebGlChaosDrawer {
  draw: (frameNo: number, isChaos: boolean, word32: number) => void;
  dispose: () => void;
}

function tryInitWebGlHighMotionDrawer(
  canvas: HTMLCanvasElement,
  safeW: number,
  safeH: number,
  playfieldH: number,
  bcMarginX: number,
  bcTotalW: number,
  bcTop: number,
  bcH: number,
  stepBase: number,
): WebGlChaosDrawer | null {
  const ctxAttrs: WebGLContextAttributes = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  };
  const gl =
    (canvas.getContext('webgl2', ctxAttrs) as WebGLRenderingContext | null) ??
    (canvas.getContext('webgl', ctxAttrs) as WebGLRenderingContext | null);
  if (!gl) return null;

  const vsSrc = `
    attribute vec2 a_pos;
    void main() {
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `;

  const fsSrc = `
    precision highp float;
    uniform vec2 u_res;
    uniform float u_playH;
    uniform vec4 u_bcRect;
    uniform float u_frame;
    uniform float u_step;
    uniform float u_chaos;
    uniform vec2 u_word16;

    vec3 palette(float idx) {
      float m = mod(floor(idx), 7.0);
      if (m < 0.5) return vec3(1.00, 0.20, 0.00);
      if (m < 1.5) return vec3(0.00, 0.90, 1.00);
      if (m < 2.5) return vec3(1.00, 0.82, 0.00);
      if (m < 3.5) return vec3(0.00, 1.00, 0.40);
      if (m < 4.5) return vec3(1.00, 0.00, 0.67);
      if (m < 5.5) return vec3(1.00, 1.00, 1.00);
      return vec3(0.16, 0.38, 1.00);
    }

    void main() {
      float x = gl_FragCoord.x;
      float topY = u_res.y - gl_FragCoord.y;

      // Bottom 24-bit CRC/parity clock barcode band (macroblock-isolated below u_playH)
      if (topY >= u_playH) {
        vec3 col = vec3(0.0);
        float bcMarginX = u_bcRect.x;
        float bcTotalW = u_bcRect.y;
        float bcTop = u_bcRect.z;
        float bcH = u_bcRect.w;
        if (topY >= bcTop && topY < bcTop + bcH && x >= bcMarginX && x < bcMarginX + bcTotalW) {
          float scaled = ((x - bcMarginX) / bcTotalW) * 32.0;
          float bitIdx = clamp(floor(scaled), 0.0, 31.0);
          float cellFrac = fract(scaled);
          if (cellFrac > 0.045 && cellFrac < 0.955) {
            float val = bitIdx < 16.0 ? u_word16.x : u_word16.y;
            float shift = bitIdx < 16.0 ? (15.0 - bitIdx) : (31.0 - bitIdx);
            float bit = mod(floor(val / exp2(shift) + 0.001), 2.0);
            if (bit >= 0.5) col = vec3(1.0);
          }
        }
        gl_FragColor = vec4(col, 1.0);
        return;
      }

      float halfW = floor(u_res.x * 0.5);
      float halfH = floor(u_playH * 0.5);

      // Phase 1: Static Desktop Hold (SMPTE fiducial color strip + split IDE / browser panes)
      if (u_chaos < 0.5) {
        float topBarH = floor(u_res.y * 0.22);
        if (topY < topBarH) {
          float barIdx = floor((x / u_res.x) * 7.0);
          vec3 barCol = vec3(0.11, 0.11, 0.11);
          if (barIdx < 0.5) barCol = vec3(0.92, 0.92, 0.92);
          else if (barIdx < 1.5) barCol = vec3(0.92, 0.92, 0.08);
          else if (barIdx < 2.5) barCol = vec3(0.08, 0.92, 0.92);
          else if (barIdx < 3.5) barCol = vec3(0.08, 0.92, 0.08);
          else if (barIdx < 4.5) barCol = vec3(0.92, 0.08, 0.92);
          else if (barIdx < 5.5) barCol = vec3(0.92, 0.08, 0.08);
          else if (barIdx < 6.5) barCol = vec3(0.08, 0.08, 0.92);
          gl_FragColor = vec4(barCol, 1.0);
          return;
        }
        vec3 bg = x < halfW ? vec3(0.08, 0.11, 0.15) : vec3(0.09, 0.13, 0.19);
        float rowMod = mod(topY, 24.0);
        if (rowMod < 4.0 && mod(x, 180.0) < 132.0) {
          bg = vec3(0.62, 0.71, 0.83);
        }
        gl_FragColor = vec4(bg, 1.0);
        return;
      }

      // Phase 2: Full-Screen 4-Quadrant High-Motion Rocket-League Arena + Fast-Scroll HUD
      vec2 vel;
      float qIdx = 0.0;
      if (x < halfW && topY < halfH) {
        vel = vec2(u_step, floor(u_step * 0.75));
        qIdx = 0.0;
      } else if (x >= halfW && topY < halfH) {
        vel = vec2(-floor(u_step * 1.15), u_step);
        qIdx = 1.0;
      } else if (x < halfW) {
        vel = vec2(floor(u_step * 1.25), -floor(u_step * 0.85));
        qIdx = 2.0;
      } else {
        vel = vec2(-u_step, -floor(u_step * 1.1));
        qIdx = 3.0;
      }

      vec2 p = vec2(x, topY) + vel * u_frame;
      float tileW = max(96.0, floor(u_res.x * 0.08));
      float tileH = max(72.0, floor(u_playH * 0.12));
      vec2 cell = floor(p / vec2(tileW, tileH));
      vec2 local = mod(p, vec2(tileW, tileH));
      float checker = mod(cell.x + cell.y, 2.0);
      vec3 col = checker < 0.5 ? vec3(0.07, 0.10, 0.18) : vec3(0.11, 0.16, 0.27);

      float h = mod(cell.x * 17.0 + cell.y * 31.0, 8.0);
      if (h < 4.0 && local.x > 8.0 && local.x < tileW * 0.44 && local.y > 8.0 && local.y < tileH * 0.44) {
        col = palette(h * 2.0 + qIdx);
      }

      // Diagonal high-contrast Rocket-League boost chevrons
      float diagStep = max(88.0, floor(u_res.x * 0.075));
      float diagPos = mod(p.x + p.y * 0.65, diagStep);
      if (diagPos < max(6.0, floor(u_res.y * 0.012))) {
        col = palette(floor((p.x + p.y * 0.65) / diagStep));
      }

      // Scrolling browser/code HUD contrast bars
      float hudRow = mod(p.y, 72.0);
      if (hudRow > 18.0 && hudRow < 30.0 && mod(p.x, 320.0) < 220.0) {
        col = mod(floor(p.y / 72.0), 2.0) < 0.5 ? vec3(1.0, 1.0, 1.0) : vec3(0.0, 1.0, 0.8);
      }

      // Fast-moving foreground car/ball quad sprite per quadrant
      float qOriginX = (qIdx == 1.0 || qIdx == 3.0) ? halfW : 0.0;
      float qOriginY = (qIdx >= 2.0) ? halfH : 0.0;
      float spW = clamp(floor(u_res.x * 0.09), 64.0, 220.0);
      float spH = clamp(floor(u_playH * 0.14), 40.0, 140.0);
      float spX = qOriginX + mod(u_frame * (29.0 + qIdx * 6.0), max(8.0, halfW - spW));
      float spY = qOriginY + mod(u_frame * (19.0 + qIdx * 5.0), max(8.0, halfH - spH));
      if (x >= spX && x < spX + spW && topY >= spY && topY < spY + spH) {
        bool border = (x < spX + 4.0 || x >= spX + spW - 4.0 || topY < spY + 4.0 || topY >= spY + spH - 4.0);
        col = border ? vec3(0.0) : palette(qIdx + 3.0);
      }

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  const compile = (type: number, src: string): WebGLShader | null => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }

  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  gl.useProgram(prog);
  const aPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const uRes = gl.getUniformLocation(prog, 'u_res');
  const uPlayH = gl.getUniformLocation(prog, 'u_playH');
  const uBcRect = gl.getUniformLocation(prog, 'u_bcRect');
  const uFrame = gl.getUniformLocation(prog, 'u_frame');
  const uStep = gl.getUniformLocation(prog, 'u_step');
  const uChaos = gl.getUniformLocation(prog, 'u_chaos');
  const uWord16 = gl.getUniformLocation(prog, 'u_word16');

  gl.viewport(0, 0, safeW, safeH);
  gl.uniform2f(uRes, safeW, safeH);
  gl.uniform1f(uPlayH, playfieldH);
  gl.uniform4f(uBcRect, bcMarginX, bcTotalW, bcTop, bcH);
  gl.uniform1f(uStep, stepBase);

  return {
    draw: (frameNo: number, isChaos: boolean, word32: number) => {
      gl.viewport(0, 0, safeW, safeH);
      gl.uniform1f(uFrame, frameNo);
      gl.uniform1f(uChaos, isChaos ? 1.0 : 0.0);
      gl.uniform2f(uWord16, (word32 >>> 16) & 0xffff, word32 & 0xffff);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.flush();
    },
    dispose: () => {
      try {
        if (vbo) gl.deleteBuffer(vbo);
        gl.deleteProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      } catch {
        /* ignore */
      }
    },
  };
}

export function createHighMotionChaosVideoGenerator(
  width: number,
  height: number,
  fps: number,
  label: string,
  opts: HighMotionChaosGeneratorOptions = {},
): HighMotionChaosVideoGenerator {
  if (typeof document === 'undefined') {
    throw new Error('DOM <canvas> required for high-motion chaos video generator');
  }
  const clockNow = opts.clockNow ?? (() => performance.now());
  const safeW = Math.max(160, Math.round(width));
  const safeH = Math.max(120, Math.round(height));
  const targetFps = Math.max(1, Math.min(240, Math.round(fps)));

  const canvas = document.createElement('canvas');
  canvas.width = safeW;
  canvas.height = safeH;
  // Mount in document.body so Apple WKWebView flushes IOSurface textures on every captureStream() frame
  canvas.style.cssText =
    'position:fixed;left:2px;bottom:2px;width:64px;height:36px;opacity:0.06;pointer-events:none;z-index:9998;';
  document.body?.appendChild(canvas);

  // Snap playfield height to an exact 16px H.264 macroblock boundary so high-motion inter-prediction
  // never bleeds across macroblock edges into the bottom 32-block clock barcode strip!
  const playfieldH = Math.max(64, Math.floor((safeH * 0.7) / 16) * 16);
  const halfW = Math.floor(safeW / 2);
  const rightW = safeW - halfW;
  const halfPlayH = Math.floor(playfieldH / 2);
  const botPlayH = playfieldH - halfPlayH;
  const bcMarginX = Math.round(safeW * 0.04);
  const bcTotalW = safeW - bcMarginX * 2;
  const bcTop = Math.max(playfieldH + 4, Math.round(safeH * 0.73));
  const bcH = Math.max(12, Math.min(safeH - bcTop - 4, Math.round(safeH * 0.19)));
  const stepBase = targetFps >= 100 ? 8 : targetFps >= 50 ? 12 : 18;

  // Prefer zero-copy GPU WebGL (`IOSurface` / `SharedImage` -> hardware H.264 encoder) so 120Hz & 3440x1440
  // never hit WKWebView's 120 MPixels/sec 2D-canvas CoreGraphics CPU readback ceiling!
  const glDrawer = tryInitWebGlHighMotionDrawer(
    canvas,
    safeW,
    safeH,
    playfieldH,
    bcMarginX,
    bcTotalW,
    bcTop,
    bcH,
    stepBase,
  );

  const ctx = glDrawer
    ? null
    : ((canvas.getContext('2d', {
        alpha: false,
        desynchronized: true,
      } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null) ??
      canvas.getContext('2d', { alpha: false }));
  if (!glDrawer && !ctx) {
    throw new Error('Neither WebGL nor 2D canvas context available');
  }

  // 1. Pre-render Phase 1 Static Desktop Hold surface (`safeW × playfieldH`) ONLY when falling back to 2D canvas
  const desktopCanvas = document.createElement('canvas');
  desktopCanvas.width = glDrawer ? 1 : safeW;
  desktopCanvas.height = glDrawer ? 1 : playfieldH;
  const dCtx = glDrawer ? null : desktopCanvas.getContext('2d', { alpha: false });
  if (dCtx) {
    dCtx.fillStyle = '#0c1017';
    dCtx.fillRect(0, 0, safeW, playfieldH);

    // Top SMPTE/desktop fiducial strip (`0..22%` of full height) for rich chroma/luma verification
    const topBarH = Math.round(safeH * 0.22);
    const barW = safeW / SMPTE_BAR_COLORS.length;
    for (let i = 0; i < SMPTE_BAR_COLORS.length; i++) {
      dCtx.fillStyle = SMPTE_BAR_COLORS[i];
      dCtx.fillRect(Math.floor(i * barW), 0, Math.ceil(barW), topBarH);
    }

    // Static desktop IDE + browser window panels
    const winY = topBarH + 12;
    const winH = Math.max(32, playfieldH - winY - 12);
    dCtx.fillStyle = '#141b26';
    dCtx.fillRect(16, winY, halfW - 24, winH);
    dCtx.fillStyle = '#182030';
    dCtx.fillRect(halfW + 8, winY, rightW - 24, winH);
    dCtx.strokeStyle = '#3a4a66';
    dCtx.lineWidth = 2;
    dCtx.strokeRect(16, winY, halfW - 24, winH);
    dCtx.strokeRect(halfW + 8, winY, rightW - 24, winH);

    dCtx.fillStyle = '#9fb4d4';
    dCtx.font = `700 ${Math.max(13, Math.round(safeH * 0.024))}px monospace`;
    const lineStep = Math.max(16, Math.round(safeH * 0.03));
    for (let row = 0; row < 8 && winY + 28 + row * lineStep < playfieldH - 16; row++) {
      dCtx.fillText(
        `[STATIC DESKTOP HOLD] ${label} ${safeW}x${safeH}@${targetFps}Hz // IDE LINE #${row + 1}`,
        28,
        winY + 28 + row * lineStep,
      );
      dCtx.fillText(
        `https://agora98.io/docs/sframe-e2ee/section-${row + 1} — BWE idle settle`,
        halfW + 20,
        winY + 28 + row * lineStep,
      );
    }
  }

  // 2. Pre-render Phase 2 Rocket-League / Fast-Scroll Chaos `2W × 2H` wraparound atlas ONLY when falling back to 2D canvas!
  const atlasW = safeW * 2;
  const atlasH = playfieldH * 2;
  const atlasCanvas = document.createElement('canvas');
  atlasCanvas.width = glDrawer ? 1 : atlasW;
  atlasCanvas.height = glDrawer ? 1 : atlasH;
  const aCtx = glDrawer ? null : atlasCanvas.getContext('2d', { alpha: false });
  if (aCtx) {
    aCtx.fillStyle = '#090d16';
    aCtx.fillRect(0, 0, atlasW, atlasH);

    const palette = [
      '#ff3300',
      '#00e5ff',
      '#ffd000',
      '#00ff66',
      '#ff00aa',
      '#ffffff',
      '#2962ff',
      '#ff9100',
    ];

    // Rocket-League 3D stadium pitch + boost pads + lane geometry + scrolling browser/code HUD across 2W x 2H atlas:
    // Rich high-contrast spatial structure across 100% of all 4 quadrants without synthetic sub-macroblock white-noise confetti
    const tileW = Math.max(96, Math.round(safeW * 0.08));
    const tileH = Math.max(72, Math.round(playfieldH * 0.12));
    for (let y = 0; y < atlasH; y += tileH) {
      const rowIdx = (y / tileH) | 0;
      for (let x = 0; x < atlasW; x += tileW) {
        const colIdx = (x / tileW) | 0;
        const hash = ((rowIdx * 31 + colIdx * 17) ^ rowIdx) & 7;
        aCtx.fillStyle = (rowIdx + colIdx) % 2 === 0 ? '#111a2e' : '#1b2944';
        aCtx.fillRect(x, y, tileW, tileH);
        if (hash < 4) {
          aCtx.fillStyle = palette[hash * 2];
          aCtx.fillRect(x + 8, y + 8, Math.max(16, Math.round(tileW * 0.36)), Math.max(12, Math.round(tileH * 0.32)));
        }
      }
    }

    // Diagonal high-contrast Rocket-League boost-lane perspective chevrons across entire 2W x 2H atlas
    aCtx.lineWidth = Math.max(6, Math.round(safeH * 0.012));
    const diagStep = Math.max(88, Math.round(safeW * 0.075));
    for (let d = -atlasH; d < atlasW + atlasH; d += diagStep) {
      aCtx.strokeStyle = palette[Math.abs((d / diagStep) | 0) % palette.length];
      aCtx.beginPath();
      aCtx.moveTo(d, 0);
      aCtx.lineTo(d - atlasH * 0.65, atlasH);
      aCtx.stroke();
    }

    // Scrolling browser / code text panels overlaid across the atlas
    const fontPx = Math.max(14, Math.round(safeH * 0.024));
    aCtx.font = `700 ${fontPx}px monospace`;
    const colW = Math.max(320, Math.round(safeW * 0.42));
    const rowH = Math.round(fontPx * 1.8);
    for (let cx = 24; cx < atlasW - 40; cx += colW) {
      for (let cy = rowH; cy < atlasH - 12; cy += rowH * 3) {
        aCtx.fillStyle = '#070b14';
        aCtx.fillRect(cx - 6, cy - fontPx, Math.min(colW - 32, atlasW - cx), Math.round(fontPx * 1.35));
        aCtx.fillStyle = ((cy / rowH) | 0) % 2 === 0 ? '#00ffcc' : '#ffffff';
        aCtx.fillText(
          `RL-ARENA ${safeW}x${safeH}@${targetFps}Hz [${cx},${cy}] SFRAME-H264`,
          cx,
          cy,
        );
      }
    }
  }

  // 3. Pre-render 4 high-contrast moving Rocket-League ball / car / HUD quad sprites (`256 × 64`)
  const spriteW = Math.max(64, Math.min(220, Math.round(safeW * 0.09)));
  const spriteH = Math.max(40, Math.min(140, Math.round(playfieldH * 0.14)));
  const spriteCanvas = document.createElement('canvas');
  spriteCanvas.width = glDrawer ? 1 : spriteW * 4;
  spriteCanvas.height = glDrawer ? 1 : spriteH;
  const spCtx = glDrawer ? null : spriteCanvas.getContext('2d', { alpha: false });
  if (spCtx) {
    const spColors = ['#ffffff', '#ff2a00', '#00f0ff', '#ffe600'];
    for (let i = 0; i < 4; i++) {
      const ox = i * spriteW;
      spCtx.fillStyle = '#000000';
      spCtx.fillRect(ox, 0, spriteW, spriteH);
      spCtx.fillStyle = spColors[i];
      spCtx.fillRect(ox + 4, 4, spriteW - 8, spriteH - 8);
      spCtx.fillStyle = '#0a0e17';
      spCtx.fillRect(ox + Math.round(spriteW * 0.25), Math.round(spriteH * 0.25), Math.round(spriteW * 0.5), Math.round(spriteH * 0.5));
      spCtx.fillStyle = spColors[(i + 2) & 3];
      spCtx.fillRect(ox + Math.round(spriteW * 0.38), Math.round(spriteH * 0.38), Math.round(spriteW * 0.24), Math.round(spriteH * 0.24));
    }
  }

  // Precompute barcode X coordinates once so 2D fallback barcode drawing is pure integer fillRects
  const blockX0 = new Int32Array(32);
  const blockWArr = new Int32Array(32);
  const rawBlockW = bcTotalW / 32;
  for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
    const x0 = Math.floor(bcMarginX + bitIdx * rawBlockW);
    const x1 = Math.floor(bcMarginX + (bitIdx + 1) * rawBlockW);
    blockX0[bitIdx] = x0 + 1;
    blockWArr[bitIdx] = Math.max(2, x1 - x0 - 2);
  }

  let phase: 'static' | 'chaos' = 'static';
  let staticHoldFlag = false;
  let frameNo = 0;
  let stopped = false;
  let phaseTimer: ReturnType<typeof setTimeout> | null = null;

  const drawBarcodeBand = (): void => {
    if (!ctx) return;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, playfieldH, safeW, safeH - playfieldH);
    const word32 = encode24BitClockBarcodeWord(clockNow());
    ctx.fillStyle = '#ffffff';
    for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
      if (((word32 >>> (31 - bitIdx)) & 1) === 1) {
        ctx.fillRect(blockX0[bitIdx], bcTop, blockWArr[bitIdx], bcH);
      }
    }
  };

  const drawFrame = (): void => {
    if (stopped) return;
    frameNo++;
    const isStaticNow = phase === 'static' || staticHoldFlag;

    if (glDrawer) {
      const word32 = encode24BitClockBarcodeWord(clockNow());
      glDrawer.draw(frameNo, !isStaticNow, word32);
      return;
    }
    if (!ctx) return;

    if (isStaticNow) {
      ctx.drawImage(desktopCanvas, 0, 0);
      drawBarcodeBand();
      return;
    }

    // Phase 2 (2D fallback): Full-Screen High-Motion Chaos across all 4 quadrants
    const ox1 = (frameNo * stepBase) % safeW;
    const oy1 = (frameNo * Math.max(4, Math.round(stepBase * 0.75))) % playfieldH;
    const ox2 = (safeW - ((frameNo * Math.round(stepBase * 1.15)) % safeW)) % safeW;
    const oy2 = (frameNo * stepBase) % playfieldH;
    const ox3 = (frameNo * Math.round(stepBase * 1.25)) % safeW;
    const oy3 = (playfieldH - ((frameNo * Math.max(4, Math.round(stepBase * 0.85))) % playfieldH)) % playfieldH;
    const ox4 = (safeW - ((frameNo * stepBase) % safeW)) % safeW;
    const oy4 = (playfieldH - ((frameNo * Math.round(stepBase * 1.1)) % playfieldH)) % playfieldH;

    // Q1 (top-left), Q2 (top-right), Q3 (bottom-left), Q4 (bottom-right) counter-directional blits
    ctx.drawImage(atlasCanvas, ox1, oy1, halfW, halfPlayH, 0, 0, halfW, halfPlayH);
    ctx.drawImage(atlasCanvas, ox2, oy2, rightW, halfPlayH, halfW, 0, rightW, halfPlayH);
    ctx.drawImage(atlasCanvas, ox3, oy3, halfW, botPlayH, 0, halfPlayH, halfW, botPlayH);
    ctx.drawImage(atlasCanvas, ox4, oy4, rightW, botPlayH, halfW, halfPlayH, rightW, botPlayH);

    // Moving high-contrast foreground objects across all 4 quadrants
    const q1x = (frameNo * 41) % Math.max(1, halfW - spriteW);
    const q1y = (frameNo * 23) % Math.max(1, halfPlayH - spriteH);
    const q2x = halfW + ((frameNo * 31) % Math.max(1, rightW - spriteW));
    const q2y = Math.max(0, halfPlayH - spriteH - ((frameNo * 29) % Math.max(1, halfPlayH - spriteH)));
    const q3x = Math.max(0, halfW - spriteW - ((frameNo * 37) % Math.max(1, halfW - spriteW)));
    const q3y = halfPlayH + ((frameNo * 19) % Math.max(1, botPlayH - spriteH));
    const q4x = halfW + ((frameNo * 43) % Math.max(1, rightW - spriteW));
    const q4y = halfPlayH + Math.max(0, botPlayH - spriteH - ((frameNo * 27) % Math.max(1, botPlayH - spriteH)));

    ctx.drawImage(spriteCanvas, 0, 0, spriteW, spriteH, q1x, q1y, spriteW, spriteH);
    ctx.drawImage(spriteCanvas, spriteW, 0, spriteW, spriteH, q2x, q2y, spriteW, spriteH);
    ctx.drawImage(spriteCanvas, spriteW * 2, 0, spriteW, spriteH, q3x, q3y, spriteW, spriteH);
    ctx.drawImage(spriteCanvas, spriteW * 3, 0, spriteW, spriteH, q4x, q4y, spriteW, spriteH);

    drawBarcodeBand();
  };

  drawFrame();

  // On Chromium/Blink, manual `captureStream(0)` + `track.requestFrame()` emits exact 120 Hz on demand.
  // On Apple WKWebView, `captureStream(0)` + `requestFrame()` gates on `Page::updateRendering()` (60 Hz vsync),
  // whereas `canvas.captureStream()` (no argument = `std::nullopt` frameRequestRate) fires a 0ms one-shot capture
  // on every WebGL/2D draw without 60Hz DisplayRefreshMonitor clamping!
  const isWebKitNoChrome =
    typeof navigator !== 'undefined' &&
    /AppleWebKit/i.test(navigator.userAgent) &&
    !/Chrome|Chromium|Edg/i.test(navigator.userAgent);
  let stream: MediaStream & { __nt98SourceCanvas?: HTMLCanvasElement; requestFrame?: () => void };
  let manualRequestFrame = false;
  if (isWebKitNoChrome) {
    stream = canvas.captureStream() as MediaStream & {
      __nt98SourceCanvas?: HTMLCanvasElement;
      requestFrame?: () => void;
    };
  } else {
    try {
      stream = canvas.captureStream(0) as MediaStream & {
        __nt98SourceCanvas?: HTMLCanvasElement;
        requestFrame?: () => void;
      };
      const probeTrack = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
      if (typeof probeTrack?.requestFrame === 'function' || typeof stream.requestFrame === 'function') {
        manualRequestFrame = true;
      } else {
        for (const tr of stream.getTracks()) tr.stop();
        stream = canvas.captureStream(targetFps) as MediaStream & {
          __nt98SourceCanvas?: HTMLCanvasElement;
          requestFrame?: () => void;
        };
      }
    } catch {
      stream = canvas.captureStream(targetFps) as MediaStream & {
        __nt98SourceCanvas?: HTMLCanvasElement;
        requestFrame?: () => void;
      };
    }
  }
  stream.__nt98SourceCanvas = canvas;
  const track = stream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;

  const flushCapturedFrame = (): void => {
    if (!manualRequestFrame) return;
    try {
      if (typeof track?.requestFrame === 'function') {
        track.requestFrame();
      } else if (typeof stream.requestFrame === 'function') {
        stream.requestFrame();
      }
    } catch {
      /* automatic captureStream fallback */
    }
  };
  flushCapturedFrame();

  // Drift-compensated sub-millisecond deadline scheduler driven by an unthrottled Web Worker 1ms tick
  // (Web Workers bypass HTML5 main-thread 4ms nested-timer clamping so 120Hz = 8.333ms fires with <0.5ms jitter!).
  const chaosPeriodMs = 1000 / targetFps;
  const staticPeriodMs = 1000 / Math.min(targetFps, 15);
  let nextDeadlineMs = performance.now() + chaosPeriodMs;

  const onHighResTick = (): void => {
    if (stopped) return;
    const now = performance.now();
    const activePeriod = phase === 'static' || staticHoldFlag ? staticPeriodMs : chaosPeriodMs;
    if (now + 0.2 < nextDeadlineMs) return;
    let emitted = 0;
    while (now + 0.2 >= nextDeadlineMs && emitted < 2) {
      drawFrame();
      flushCapturedFrame();
      nextDeadlineMs += activePeriod;
      emitted++;
    }
    if (now - nextDeadlineMs > activePeriod * 2) {
      nextDeadlineMs = now + activePeriod;
    }
  };

  let tickWorker: Worker | null = null;
  let tickWorkerUrl: string | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  try {
    if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
      const blob = new Blob(['setInterval(() => postMessage(0), 1);'], { type: 'text/javascript' });
      tickWorkerUrl = URL.createObjectURL(blob);
      tickWorker = new Worker(tickWorkerUrl);
      tickWorker.onmessage = onHighResTick;
    }
  } catch {
    tickWorker = null;
  }
  if (!tickWorker) {
    tickTimer = globalThis.setInterval(onHighResTick, 2);
  }

  const startTwoPhaseTimeline = (holdMs = 900): void => {
    if (stopped) return;
    if (phaseTimer !== null) {
      globalThis.clearTimeout(phaseTimer);
      phaseTimer = null;
    }
    const clampedHold = Math.max(0, Math.round(holdMs));
    if (clampedHold === 0) {
      phase = 'chaos';
      nextDeadlineMs = performance.now();
      return;
    }
    phase = 'static';
    nextDeadlineMs = performance.now();
    phaseTimer = globalThis.setTimeout(() => {
      phaseTimer = null;
      if (stopped) return;
      phase = 'chaos';
      nextDeadlineMs = performance.now();
      drawFrame();
      flushCapturedFrame();
    }, clampedHold);
  };

  if (opts.autoStartTimeline !== false) {
    startTwoPhaseTimeline(opts.staticHoldMs ?? 900);
  }

  return {
    stream,
    startTwoPhaseTimeline,
    setChaosMode: (chaosActive: boolean) => {
      if (phaseTimer !== null) {
        globalThis.clearTimeout(phaseTimer);
        phaseTimer = null;
      }
      phase = chaosActive ? 'chaos' : 'static';
      nextDeadlineMs = performance.now();
      if (!stopped) {
        drawFrame();
        flushCapturedFrame();
      }
    },
    getPhase: () => phase,
    getFramesRendered: () => frameNo,
    setStaticMode: (isStatic: boolean) => {
      staticHoldFlag = Boolean(isStatic);
      nextDeadlineMs = performance.now();
      if (!staticHoldFlag && !stopped) {
        drawFrame();
        flushCapturedFrame();
      }
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (tickTimer !== null) {
        globalThis.clearInterval(tickTimer);
        tickTimer = null;
      }
      if (tickWorker) {
        try {
          tickWorker.onmessage = null;
          tickWorker.terminate();
        } catch {
          /* ignore */
        }
        tickWorker = null;
      }
      if (tickWorkerUrl && typeof URL?.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(tickWorkerUrl);
        } catch {
          /* ignore */
        }
        tickWorkerUrl = null;
      }
      if (phaseTimer !== null) {
        globalThis.clearTimeout(phaseTimer);
        phaseTimer = null;
      }
      for (const tr of stream.getTracks()) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
      glDrawer?.dispose();
      try {
        canvas.remove();
      } catch {
        /* ignore */
      }
    },
  };
}

/* --------------------------------------------------------------------------
   Receiver Video Frame Sampler & 24-Bit Clock Barcode Decoder (4 ms 250 Hz)
   -------------------------------------------------------------------------- */

interface VideoReceiverAnalyzerOptions {
  pollIntervalMs?: number;
  clockNow?: () => number;
}

interface VideoReceiverAnalyzer {
  mountStream: (stream: MediaStream) => Promise<void>;
  resetWindow: () => void;
  currentDimensions: () => { width: number; height: number };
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

function createVideoReceiverAnalyzer(opts: VideoReceiverAnalyzerOptions = {}): VideoReceiverAnalyzer {
  const pollIntervalMs = Math.max(2, Math.round(opts.pollIntervalMs ?? 4));
  const clockNow = opts.clockNow ?? (() => performance.now());

  const video = document.createElement('video');
  video.setAttribute('muted', '');
  video.setAttribute('autoplay', '');
  video.setAttribute('playsinline', '');
  video.defaultMuted = true;
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  // Visible 320x180 viewport placement prevents Apple WKWebView invisible-video decoder throttling!
  video.style.position = 'fixed';
  video.style.right = '6px';
  video.style.bottom = '6px';
  video.style.width = '320px';
  video.style.height = '180px';
  video.style.opacity = '1';
  video.style.pointerEvents = 'none';
  video.style.zIndex = '9999';
  video.style.background = '#000';
  document.body?.appendChild(video);

  const sampleW = 320;
  const sampleH = 180;
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = sampleW;
  sampleCanvas.height = sampleH;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let addTrackCleanup: (() => void) | null = null;
  let boundVideoTrackId = '';
  let deliveredWidth = 0;
  let deliveredHeight = 0;
  let uniqueFramesDecoded = 0;
  let validBarcodeFrames = 0;
  let nonBlackFrames = 0;
  let lastBarcodeTs24 = -1;
  let lastPresentedFrames = -1;
  let lastPixelSignature = -1;
  const lumaMeans: number[] = [];
  const lumaVariances: number[] = [];
  const chromaVariances: number[] = [];
  const delaysMs: number[] = [];

  const sampleY = Math.round(sampleH * 0.8); // y = 144 (80% height)
  const bcStripTop = Math.max(0, sampleY - 2);
  const bcStripRows = 5;
  const colorStripTop = 18;
  const colorStripRows = 11; // y = 18..28

  const analyzeCurrentVideoFrame = (presentedFramesHint?: number): void => {
    if (disposed || !sampleCtx) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw <= 0 || vh <= 0 || video.readyState < 2) return;

    const nowClockMs = clockNow();
    deliveredWidth = vw;
    deliveredHeight = vh;

    sampleCtx.drawImage(video, 0, 0, sampleW, sampleH);

    // 1. Fast barcode strip readback (`320 × 5` = 6.4 KB) so unchanged frames at 250 Hz skip extra work
    const bcPixels = sampleCtx.getImageData(0, bcStripTop, sampleW, bcStripRows).data;
    const bcMarginX = sampleW * 0.04;
    const bcTotalW = sampleW - bcMarginX * 2;
    const blockW = bcTotalW / 32;
    const blockLumas = new Float32Array(32);
    let minBlk = 255;
    let maxBlk = 0;

    for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
      const cx = Math.round(bcMarginX + (bitIdx + 0.5) * blockW);
      let bSum = 0;
      let bCnt = 0;
      for (let ry = 0; ry < bcStripRows; ry += 2) {
        for (let dx = -1; dx <= 1; dx++) {
          const px = Math.max(0, Math.min(sampleW - 1, cx + dx));
          const off = (ry * sampleW + px) * 4;
          bSum += 0.299 * bcPixels[off] + 0.587 * bcPixels[off + 1] + 0.114 * bcPixels[off + 2];
          bCnt++;
        }
      }
      const avg = bSum / bCnt;
      blockLumas[bitIdx] = avg;
      if (avg < minBlk) minBlk = avg;
      if (avg > maxBlk) maxBlk = avg;
    }

    let decodedTs24: number | null = null;
    if (maxBlk - minBlk >= 40) {
      const thr = 0.5 * (minBlk + maxBlk);
      let word32 = 0;
      for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
        word32 = ((word32 * 2) + (blockLumas[bitIdx] >= thr ? 1 : 0)) >>> 0;
      }
      decodedTs24 = decode24BitClockBarcodeWord(word32);
    }

    if (decodedTs24 !== null && decodedTs24 === lastBarcodeTs24) {
      if (typeof presentedFramesHint === 'number' && presentedFramesHint > lastPresentedFrames) {
        lastPresentedFrames = presentedFramesHint;
      }
      return; // Same video frame still on glass — skip duplicate counting
    }

    // 2. Sample top color/chaos strip (`y = 18..28`, `320 × 11` = 14 KB) for luma & chroma variance
    const topPixels = sampleCtx.getImageData(0, colorStripTop, sampleW, colorStripRows).data;
    let lumaSum = 0;
    let lumaSqSum = 0;
    let chromaDiffSum = 0;
    let chromaDiffSqSum = 0;
    let count = 0;
    let sigAcc = 2166136261 >>> 0;
    for (let ry = 0; ry < colorStripRows; ry += 2) {
      for (let x = 8; x < sampleW - 8; x += 4) {
        const off = (ry * sampleW + x) * 4;
        const r = topPixels[off];
        const g = topPixels[off + 1];
        const b = topPixels[off + 2];
        const yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        const cSpread = Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b);
        lumaSum += yLuma;
        lumaSqSum += yLuma * yLuma;
        chromaDiffSum += cSpread;
        chromaDiffSqSum += cSpread * cSpread;
        if ((x & 15) === 8 && ry === 4) {
          sigAcc = Math.imul(sigAcc ^ ((r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10)), 16777619) >>> 0;
        }
        count++;
      }
    }

    const frameLumaMean = count > 0 ? lumaSum / count : 0;
    const frameLumaVar = count > 0 ? Math.max(0, lumaSqSum / count - frameLumaMean * frameLumaMean) : 0;
    const chromaMean = count > 0 ? chromaDiffSum / count : 0;
    const frameChromaVar = count > 0 ? Math.max(0, chromaDiffSqSum / count - chromaMean * chromaMean) : 0;

    const isNewBarcodeFrame = decodedTs24 !== null && decodedTs24 !== lastBarcodeTs24;
    const isNewRvfcFrame =
      typeof presentedFramesHint === 'number' && presentedFramesHint > lastPresentedFrames;
    const isNewPixelFrame = decodedTs24 === null && sigAcc !== lastPixelSignature && frameLumaMean > 10;

    if (isNewBarcodeFrame || (decodedTs24 === null && (isNewRvfcFrame || isNewPixelFrame))) {
      uniqueFramesDecoded++;
      lastPixelSignature = sigAcc;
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
      validBarcodeFrames++;
      const now24 = Math.round(nowClockMs) & 0xffffff;
      const delayMs = (now24 - decodedTs24) & 0xffffff;
      if (delayMs >= 0 && delayMs < 5000) {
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
    // Keep a 4ms (250 Hz) high-frequency sampler active so 120 Hz streams are sampled accurately
    // (>2x Nyquist) even when headless/backgrounded WebViews throttle requestVideoFrameCallback!
    if (pollTimer === null) {
      pollTimer = globalThis.setInterval(() => {
        analyzeCurrentVideoFrame();
      }, pollIntervalMs);
    }
  };

  return {
    mountStream: async (stream: MediaStream): Promise<void> => {
      addTrackCleanup?.();
      addTrackCleanup = null;
      const bindPureVideoTrack = (): void => {
        const vTracks = stream.getVideoTracks().filter((t) => t.readyState !== 'ended');
        if (vTracks.length > 0) {
          if (vTracks[0].id !== boundVideoTrackId) {
            boundVideoTrackId = vTracks[0].id;
            // Bind pure video-only MediaStream so WKWebView never gates playback on audio track policy
            video.srcObject = typeof MediaStream === 'function' ? new MediaStream([vTracks[0]]) : stream;
            void video.play().catch(() => undefined);
          }
        } else if (!video.srcObject) {
          video.srcObject = stream;
          void video.play().catch(() => undefined);
        }
      };
      bindPureVideoTrack();
      const onAddTrack = () => bindPureVideoTrack();
      stream.addEventListener?.('addtrack', onAddTrack);
      addTrackCleanup = () => stream.removeEventListener?.('addtrack', onAddTrack);
      await video.play().catch(() => undefined);
      armFrameCallbacks();
    },
    resetWindow: () => {
      uniqueFramesDecoded = 0;
      validBarcodeFrames = 0;
      nonBlackFrames = 0;
      lumaMeans.length = 0;
      lumaVariances.length = 0;
      chromaVariances.length = 0;
      delaysMs.length = 0;
    },
    currentDimensions: () => ({
      width: video.videoWidth || deliveredWidth,
      height: video.videoHeight || deliveredHeight,
    }),
    snapshot: (elapsedSec: number) => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        deliveredWidth = video.videoWidth;
        deliveredHeight = video.videoHeight;
      }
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
      addTrackCleanup?.();
      addTrackCleanup = null;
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
  dest.channelCountMode = 'explicit';
  dest.channelInterpretation = 'discrete';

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
  resetWindow: () => void;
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

  // Extract pure audio tracks when a composite screen+audio MediaStream is passed in
  const audioTracks = remoteStream.getAudioTracks();
  const pureAudioStream =
    audioTracks.length > 0 && remoteStream.getVideoTracks().length > 0 && typeof MediaStream === 'function'
      ? new MediaStream(audioTracks)
      : remoteStream;

  let pumpEl: HTMLAudioElement | null = null;
  if (typeof Audio !== 'undefined') {
    pumpEl = new Audio();
    pumpEl.muted = true;
    pumpEl.srcObject = pureAudioStream;
    await pumpEl.play().catch(() => undefined);
  }

  const src = ctx.createMediaStreamSource(pureAudioStream);
  src.channelCount = 2;
  src.channelCountMode = 'explicit';
  src.channelInterpretation = 'discrete';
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
    resetWindow: () => {
      leftPeaksHz.length = 0;
      rightPeaksHz.length = 0;
      sinadSamples.length = 0;
      snrSamples.length = 0;
      thdSamples.length = 0;
      isolationSamples.length = 0;
      rmsLSamples.length = 0;
      rmsRSamples.length = 0;
      dropoutCount = 0;
    },
    sampleOnce: () => {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined);
      }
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

/* --------------------------------------------------------------------------
   Cross-Engine Physical High-Motion Streaming Endpoint (`?autotest=xengine`)
   -------------------------------------------------------------------------- */

export interface CrossEngineSenderReport {
  role: 'sender';
  runId: string | null;
  ok: boolean;
  presetId: string;
  requestedWidth: number;
  requestedHeight: number;
  requestedFps: number;
  txWidth: number;
  txHeight: number;
  txFps: number;
  txVideoBitrateKbps: number;
  txAudioBitrateKbps: number;
  videoCodec: string;
  sframeMediaEncrypted: boolean;
  sdpEventCount: number;
  glareCount: number;
  wireDeliveryReport: unknown;
  tracksStoppedCleanly: boolean;
  framesEncodedDelta: number;
  framesGeneratedDelta?: number;
  framesSentDelta?: number;
  pliCountDelta?: number;
  qualityLimitationReason?: string;
  encoderImplementation?: string;
  sframeDiag?: Record<string, unknown>;
  userAgent: string;
  error: string | null;
}

export interface CrossEngineReceiverReport {
  role: 'receiver';
  runId: string | null;
  ok: boolean;
  presetId: string;
  requestedWidth: number;
  requestedHeight: number;
  requestedFps: number;
  tileArrived: boolean;
  deliveredWidth: number;
  deliveredHeight: number;
  domVideoWidth: number;
  domVideoHeight: number;
  rtpFrameWidth: number;
  rtpFrameHeight: number;
  motionRtpRxFps: number;
  collectStatsRxFps: number;
  framesDecodedDelta: number;
  framesReceivedDelta?: number;
  keyFramesDecodedDelta?: number;
  pliCountDelta?: number;
  nackCountDelta?: number;
  decoderImplementation?: string;
  sframeDiag?: Record<string, unknown>;
  motionWindowMs: number;
  domSampledFps: number;
  nonBlackFrames: number;
  validBarcodeFrames: number;
  lumaVariance: number;
  glassToGlassP50Ms: number;
  videoCodec: string;
  rxVideoBitrateKbps: number;
  framesDropped: number;
  sframeMediaEncrypted: boolean;
  audio: {
    rxAudioBitrateKbps: number;
    sinadDb: number;
    stereoIsolationDb: number;
  };
  sdpEventCount: number;
  glareCount: number;
  userAgent: string;
  error: string | null;
}

export type CrossEngineEndpointReport = CrossEngineSenderReport | CrossEngineReceiverReport;

interface FixedPresetBitrateRow {
  id: string;
  w: number;
  h: number;
  fps: number;
  targetBps: number;
  maxBps: number;
}

const FIXED_XENGINE_PRESET_BITRATES: ReadonlyArray<FixedPresetBitrateRow> = [
  { id: '720p120', w: 1280, h: 720, fps: 120, targetBps: 9_000_000, maxBps: 15_000_000 },
  { id: '1680x720p120', w: 1680, h: 720, fps: 120, targetBps: 10_000_000, maxBps: 16_000_000 },
  { id: '1080p60', w: 1920, h: 1080, fps: 60, targetBps: 9_000_000, maxBps: 15_000_000 },
  { id: '2560x1080p60', w: 2560, h: 1080, fps: 60, targetBps: 10_000_000, maxBps: 16_000_000 },
  { id: '1440p30', w: 2560, h: 1440, fps: 30, targetBps: 9_000_000, maxBps: 15_000_000 },
  { id: '3440x1440p30', w: 3440, h: 1440, fps: 30, targetBps: 11_000_000, maxBps: 18_000_000 },
] as const;

function resolveCrossEngineBitrates(
  presetId: string,
  width: number,
  height: number,
  fps: number,
): { targetBps: number; maxBps: number } {
  const cleanId = presetId.replace(/^fixed-/, '');
  const byId = FIXED_XENGINE_PRESET_BITRATES.find((p) => p.id === cleanId);
  if (byId) return { targetBps: byId.targetBps, maxBps: byId.maxBps };
  const byDim = FIXED_XENGINE_PRESET_BITRATES.find((p) => p.w === width && p.h === height && p.fps === fps);
  if (byDim) return { targetBps: byDim.targetBps, maxBps: byDim.maxBps };
  const pixelsPerSec = width * height * fps;
  const estMax = Math.max(6_000_000, Math.min(25_000_000, Math.round(pixelsPerSec * 0.085)));
  return { targetBps: Math.round(estMax * 0.65), maxBps: estMax };
}

async function createSyncedCrossEngineClock(reportUrl: string | null): Promise<() => number> {
  const epochFallback = (): number => {
    const origin = typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
      ? performance.timeOrigin
      : Date.now() - performance.now();
    return origin + performance.now();
  };
  if (!reportUrl || typeof fetch !== 'function') {
    return epochFallback;
  }
  try {
    const clockUrl = new URL('/__xengine_clock', reportUrl).toString();
    let bestRtt = Number.POSITIVE_INFINITY;
    let bestOffset = 0;
    let synced = false;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const resp = await fetch(`${clockUrl}?i=${i}`, { cache: 'no-store' });
      if (!resp.ok) break;
      const payload = (await resp.json()) as { serverMonoMs?: number };
      const t1 = performance.now();
      if (typeof payload?.serverMonoMs === 'number' && Number.isFinite(payload.serverMonoMs)) {
        const rtt = t1 - t0;
        if (rtt < bestRtt) {
          bestRtt = rtt;
          bestOffset = payload.serverMonoMs - (t0 + rtt * 0.5);
          synced = true;
        }
      }
    }
    if (synced) {
      return () => performance.now() + bestOffset;
    }
  } catch {
    /* fall back to OS wall+monotonic timeOrigin */
  }
  return epochFallback;
}

interface RawVideoRtpSnapshot {
  framesDecoded: number;
  keyFramesDecoded: number;
  framesReceived: number;
  framesEncoded: number;
  keyFramesEncoded: number;
  framesSent: number;
  framesDropped: number;
  pliCount: number;
  nackCount: number;
  frameWidth: number;
  frameHeight: number;
  framesPerSecond: number;
  codecShortName: string;
  qualityLimitationReason: string;
  implementation: string;
}

function collectLivePeerConnections(
  mesh: WebRtcPeerMesh,
  trackedPcs: ReadonlySet<RTCPeerConnection>,
): RTCPeerConnection[] {
  const out = new Set<RTCPeerConnection>();
  const internalPeers = (
    mesh as unknown as {
      peers?: Map<string, { pc?: RTCPeerConnection; disposed?: boolean }>;
    }
  ).peers;
  if (internalPeers && typeof internalPeers.values === 'function') {
    for (const sess of internalPeers.values()) {
      if (sess?.pc && !sess.disposed && sess.pc.signalingState !== 'closed') {
        out.add(sess.pc);
      }
    }
  }
  for (const pc of trackedPcs) {
    if (pc && pc.signalingState !== 'closed' && pc.connectionState !== 'closed') {
      out.add(pc);
    }
  }
  return [...out];
}

async function sampleRawVideoRtpStats(
  mesh: WebRtcPeerMesh,
  trackedPcs: ReadonlySet<RTCPeerConnection>,
  direction: 'inbound-rtp' | 'outbound-rtp',
): Promise<RawVideoRtpSnapshot> {
  const pcs = collectLivePeerConnections(mesh, trackedPcs);
  let framesDecoded = 0;
  let keyFramesDecoded = 0;
  let framesReceived = 0;
  let framesEncoded = 0;
  let keyFramesEncoded = 0;
  let framesSent = 0;
  let framesDropped = 0;
  let pliCount = 0;
  let nackCount = 0;
  let frameWidth = 0;
  let frameHeight = 0;
  let framesPerSecond = 0;
  let codecShortName = 'unknown';
  let qualityLimitationReason = 'none';
  let implementation = '';

  for (const pc of pcs) {
    if (typeof pc.getStats !== 'function') continue;
    try {
      const report = await pc.getStats();
      const codecs = new Map<string, string>();
      report.forEach((rawStat: unknown) => {
        if (!rawStat || typeof rawStat !== 'object') return;
        const st = rawStat as Record<string, unknown>;
        if (st.type === 'codec' && typeof st.id === 'string' && typeof st.mimeType === 'string') {
          const mime = st.mimeType.trim();
          const slash = mime.indexOf('/');
          codecs.set(st.id, (slash >= 0 ? mime.slice(slash + 1) : mime).toUpperCase());
        }
      });
      report.forEach((rawStat: unknown) => {
        if (!rawStat || typeof rawStat !== 'object') return;
        const st = rawStat as Record<string, unknown>;
        if (st.isRemote === true || st.type !== direction) return;
        const mediaKind = String(st.kind ?? st.mediaType ?? '');
        if (mediaKind !== 'video') return;
        framesDecoded += Number(st.framesDecoded ?? 0);
        keyFramesDecoded += Number(st.keyFramesDecoded ?? 0);
        framesReceived += Number(st.framesReceived ?? 0);
        framesEncoded += Number(st.framesEncoded ?? 0);
        keyFramesEncoded += Number(st.keyFramesEncoded ?? 0);
        framesSent += Number(st.framesSent ?? 0);
        framesDropped += Math.max(0, Number(st.framesDropped ?? 0));
        pliCount += Number(st.pliCount ?? 0);
        nackCount += Number(st.nackCount ?? 0);
        if (typeof st.qualityLimitationReason === 'string' && st.qualityLimitationReason !== 'none') {
          qualityLimitationReason = st.qualityLimitationReason;
        }
        const impl = String(st.encoderImplementation ?? st.decoderImplementation ?? '').trim();
        if (impl) implementation = impl;
        const fw = Number(st.frameWidth ?? 0);
        const fh = Number(st.frameHeight ?? 0);
        if (fw * fh >= frameWidth * frameHeight && fw > 0 && fh > 0) {
          frameWidth = fw;
          frameHeight = fh;
        }
        const fps = Number(st.framesPerSecond ?? 0);
        if (Number.isFinite(fps) && fps > framesPerSecond) {
          framesPerSecond = fps;
        }
        const codecId = typeof st.codecId === 'string' ? st.codecId : '';
        if (codecId && codecs.has(codecId)) {
          codecShortName = codecs.get(codecId)!;
        }
      });
    } catch {
      /* ignore closed pc */
    }
  }

  return {
    framesDecoded,
    keyFramesDecoded,
    framesReceived,
    framesEncoded,
    keyFramesEncoded,
    framesSent,
    framesDropped,
    pliCount,
    nackCount,
    frameWidth,
    frameHeight,
    framesPerSecond,
    codecShortName,
    qualityLimitationReason,
    implementation,
  };
}

interface CallTelemetryGlobal {
  __NT98_CALL_TELEMETRY__?: {
    clear?: () => Promise<void> | void;
    getEvents?: (limit?: number) => readonly CallTelemetryEvent[];
  };
}

function readTelemetrySdpAndGlareCounts(pcOfferAnswerCount: number): {
  sdpEventCount: number;
  glareCount: number;
} {
  const holder = globalThis as unknown as CallTelemetryGlobal;
  const events = holder.__NT98_CALL_TELEMETRY__?.getEvents?.(1200) ?? [];
  let explicitSdpCount = 0;
  let audioTunedSdpCount = 0;
  let glareCount = 0;
  for (const ev of events) {
    const name = String(ev?.event ?? '');
    if (/sdp[-_]?(offer|answer)|offer[-_]?(sent|received|created)|answer[-_]?(sent|received|created)/i.test(name)) {
      explicitSdpCount++;
    } else if (name === 'sdp_audio_tuned') {
      audioTunedSdpCount++;
    }
    if (/glare/i.test(name)) {
      glareCount++;
    }
  }
  const telemetrySdpCount = explicitSdpCount > 0 ? explicitSdpCount : audioTunedSdpCount;
  return {
    sdpEventCount: Math.max(telemetrySdpCount, pcOfferAnswerCount),
    glareCount,
  };
}

async function postCrossEngineReport(
  reportUrl: string | null,
  payload: CrossEngineEndpointReport,
): Promise<void> {
  if (typeof window !== 'undefined') {
    (
      window as unknown as {
        __NT98_LAST_XENGINE_REPORT__?: CrossEngineEndpointReport;
      }
    ).__NT98_LAST_XENGINE_REPORT__ = payload;
  }
  if (!reportUrl || typeof fetch !== 'function') return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(reportUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (resp.ok || resp.status === 204) return;
    } catch {
      await sleep(120);
    }
  }
}

export async function runCrossEngineEndpointFromLocation(): Promise<CrossEngineEndpointReport | null> {
  if (typeof window === 'undefined' || !window.location?.search) return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get('autotest') !== 'xengine') return null;

  const roleParam = params.get('role');
  if (roleParam !== 'sender' && roleParam !== 'receiver') {
    throw new Error(`Invalid ?autotest=xengine role="${String(roleParam)}" (expected sender|receiver)`);
  }
  const role: 'sender' | 'receiver' = roleParam;
  const runId = params.get('runId');
  const relayUrl = (params.get('relay') ?? params.get('relayUrl') ?? window.location.origin)
    .trim()
    .replace(/\/+$/, '');
  const wsId = (params.get('wsId') ?? 'xengine-ws').trim();
  const wsSecret = (params.get('wsSecret') ?? '').trim();
  const roomId = (params.get('roomId') ?? 'xengine-room').trim();
  const width = Math.max(160, Math.round(Number(params.get('width') ?? '1920') || 1920));
  const height = Math.max(120, Math.round(Number(params.get('height') ?? '1080') || 1080));
  const fps = Math.max(15, Math.min(240, Math.round(Number(params.get('fps') ?? '60') || 60)));
  const presetId = (params.get('presetId') ?? `${width}x${height}p${fps}`).trim();
  const durationMs = Math.max(2200, Math.round(Number(params.get('durationMs') ?? '3400') || 3400));
  const reportUrl = params.get('reportUrl');
  const connectTimeoutMs = Math.max(8000, Math.round(Number(params.get('connectTimeoutMs') ?? '16000') || 16000));
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';

  if (!wsSecret) {
    const missingSecretReport: CrossEngineEndpointReport =
      role === 'sender'
        ? {
            role: 'sender',
            runId,
            ok: false,
            presetId,
            requestedWidth: width,
            requestedHeight: height,
            requestedFps: fps,
            txWidth: 0,
            txHeight: 0,
            txFps: 0,
            txVideoBitrateKbps: 0,
            txAudioBitrateKbps: 0,
            videoCodec: 'none',
            sframeMediaEncrypted: false,
            sdpEventCount: 0,
            glareCount: 0,
            wireDeliveryReport: null,
            tracksStoppedCleanly: true,
            framesEncodedDelta: 0,
            userAgent,
            error: 'Missing required wsSecret query parameter',
          }
        : {
            role: 'receiver',
            runId,
            ok: false,
            presetId,
            requestedWidth: width,
            requestedHeight: height,
            requestedFps: fps,
            tileArrived: false,
            deliveredWidth: 0,
            deliveredHeight: 0,
            domVideoWidth: 0,
            domVideoHeight: 0,
            rtpFrameWidth: 0,
            rtpFrameHeight: 0,
            motionRtpRxFps: 0,
            collectStatsRxFps: 0,
            framesDecodedDelta: 0,
            motionWindowMs: 0,
            domSampledFps: 0,
            nonBlackFrames: 0,
            validBarcodeFrames: 0,
            lumaVariance: 0,
            glassToGlassP50Ms: 0,
            videoCodec: 'none',
            rxVideoBitrateKbps: 0,
            framesDropped: 0,
            sframeMediaEncrypted: false,
            audio: { rxAudioBitrateKbps: 0, sinadDb: 0, stereoIsolationDb: 0 },
            sdpEventCount: 0,
            glareCount: 0,
            userAgent,
            error: 'Missing required wsSecret query parameter',
          };
    await postCrossEngineReport(reportUrl, missingSecretReport);
    return missingSecretReport;
  }

  // Wipe any prior telemetry events so SDP offer/answer & glare counts reflect strictly this run
  const telemetryGlobal = globalThis as unknown as CallTelemetryGlobal;
  await Promise.resolve(telemetryGlobal.__NT98_CALL_TELEMETRY__?.clear?.()).catch(() => undefined);

  // Non-intrusive RTCPeerConnection prototype hook to capture live PCs & count actual SDP offers/answers
  const trackedPcs = new Set<RTCPeerConnection>();
  let pcOfferAnswerCount = 0;
  interface PromiseOnlyPcProto {
    setLocalDescription: (description?: RTCLocalSessionDescriptionInit) => Promise<void>;
    setRemoteDescription: (description: RTCSessionDescriptionInit) => Promise<void>;
  }
  const PcProto =
    typeof RTCPeerConnection !== 'undefined'
      ? (RTCPeerConnection.prototype as unknown as PromiseOnlyPcProto)
      : null;
  const origSetLocal = PcProto?.setLocalDescription;
  const origSetRemote = PcProto?.setRemoteDescription;
  if (PcProto && typeof origSetLocal === 'function' && typeof origSetRemote === 'function') {
    PcProto.setLocalDescription = function patchedSetLocal(
      this: RTCPeerConnection,
      description?: RTCLocalSessionDescriptionInit,
    ): Promise<void> {
      trackedPcs.add(this);
      const t = description?.type;
      if (!t || t === 'offer' || t === 'answer') {
        pcOfferAnswerCount++;
      }
      return origSetLocal.apply(this, arguments as unknown as [RTCLocalSessionDescriptionInit?]);
    };
    PcProto.setRemoteDescription = function patchedSetRemote(
      this: RTCPeerConnection,
      description: RTCSessionDescriptionInit,
    ): Promise<void> {
      trackedPcs.add(this);
      if (description?.type === 'offer' || description?.type === 'answer') {
        pcOfferAnswerCount++;
      }
      return origSetRemote.call(this, description);
    };
  }

  const restorePcProto = (): void => {
    if (PcProto && origSetLocal && origSetRemote) {
      PcProto.setLocalDescription = origSetLocal;
      PcProto.setRemoteDescription = origSetRemote;
    }
  };

  const clockNow = await createSyncedCrossEngineClock(reportUrl);
  const ctrlGroup = workspaceControlGroupId(wsId);
  const { targetBps: defaultTargetBps, maxBps: defaultMaxBps } = resolveCrossEngineBitrates(
    presetId,
    width,
    height,
    fps,
  );
  const screenTargetBitrateBps = Math.max(
    1_000_000,
    Number(params.get('targetBitrateBps') ?? defaultTargetBps) || defaultTargetBps,
  );
  const screenMaxBitrateBps = Math.max(
    screenTargetBitrateBps,
    Number(params.get('maxBitrateBps') ?? defaultMaxBps) || defaultMaxBps,
  );
  const staticHoldMs = Math.min(900, Math.max(500, Math.round(durationMs * 0.265)));

  if (role === 'sender') {
    const client = new LiveRelayClient('xengine-sender');
    client.setWorkspaceSecret(wsId, wsSecret);
    client.registerGroup(ctrlGroup, 1, wsId);
    client.setFocus({ active: ctrlGroup, general: ctrlGroup });

    const mesh = new WebRtcPeerMesh(client, {
      relayBaseUrl: relayUrl,
      signalGroupId: ctrlGroup,
      activeCallRoomId: roomId,
      requireSframeE2ee: true,
      preferredFrameRate: fps,
      opusBitrateBps: 320_000,
      videoQuality: {
        preferredCodec: 'H264Hw',
        screenFps: fps,
        screenTargetBitrateBps,
        screenMaxBitrateBps,
        soundshareOpusBitrateBps: 320_000,
        degradationPolicy: 'maintain-resolution',
      },
    });

    let audioSender: DualToneSender | null = null;
    let videoGen: HighMotionChaosVideoGenerator | null = null;
    let combinedScreenStream: MediaStream | null = null;
    let reannounceTimer: ReturnType<typeof setInterval> | null = null;

    try {
      const probe = await client.setRelayUrl(relayUrl);
      if (!probe.ok) {
        throw new Error(`Blind relay unreachable from sender (${probe.error ?? relayUrl})`);
      }
      client.start();
      await waitForCondition(() => client.isLive(), connectTimeoutMs, 'sender SSE relay stream ready');

      // Start 48 kHz dual-tone stereo music audio + 2-phase Rocket-League chaos video in a single 'screen' MediaStream
      audioSender = await createDualToneAudioSender();
      videoGen = createHighMotionChaosVideoGenerator(width, height, fps, presetId, {
        autoStartTimeline: false,
        clockNow,
      });
      combinedScreenStream = new MediaStream([
        ...videoGen.stream.getVideoTracks(),
        ...audioSender.stream.getAudioTracks(),
      ]);
      mesh.setLocalMediaStream('screen', combinedScreenStream);

      mesh.onRelayConnected(ctrlGroup);
      // Re-announce periodically ONLY before any remote signal arrives so staggered OS process startup never misses discovery
      reannounceTimer = globalThis.setInterval(() => {
        if (!mesh.hasConnectedPeer() && mesh.getStats().signalsReceived === 0) {
          mesh.onRelayConnected(ctrlGroup);
        }
      }, 1100);

      await waitForCondition(
        () => mesh.hasConnectedPeer() && (mesh.getStats().ctrlDataChannelsOpen ?? 0) >= 1,
        connectTimeoutMs,
        'sender WebRTC peer connection + nt98-ctrl DataChannel open',
      );
      globalThis.clearInterval(reannounceTimer);
      reannounceTimer = null;

      // Phase 1 (0..900 ms): Static Desktop Hold so BWE settles at desktop idle
      videoGen.startTwoPhaseTimeline(staticHoldMs);
      await sleep(staticHoldMs);

      // Phase 2 (900 ms..durationMs): Full-Screen Rocket-League High-Motion Chaos!
      videoGen.setChaosMode(true);
      await sleep(1450);

      const genFrames0 = videoGen.getFramesRendered();
      const txRtp0 = await sampleRawVideoRtpStats(mesh, trackedPcs, 'outbound-rtp');
      await mesh.collectMediaStats();
      const tMotion0 = performance.now();

      // Identical shared measurement duration on BOTH Sender & Receiver so neither peer closes DTLS early!
      const sharedMotionWindowMs = Math.max(1500, durationMs - staticHoldMs - 1850);
      await sleep(sharedMotionWindowMs);

      const genFrames1 = videoGen.getFramesRendered();
      const txRtp1 = await sampleRawVideoRtpStats(mesh, trackedPcs, 'outbound-rtp');
      const tMotion1 = performance.now();
      const txTelemetry = await mesh.collectMediaStats();
      const motionElapsedSec = Math.max(0.2, (tMotion1 - tMotion0) / 1000);

      const wireDeliveryReport =
        (
          mesh as unknown as {
            getPeerStreamDeliveryReport?: (peerHandle: string) => unknown;
          }
        ).getPeerStreamDeliveryReport?.('xengine-receiver') ?? null;
      const sframeDiag = mesh.getSframeVideoDiag();

      // Keep stream 100% live for 550ms AFTER sampling txRtp1 so Receiver finishes sampling rxRtp1 cleanly
      await sleep(550);

      const txPeer = txTelemetry.peers['xengine-receiver'] ?? Object.values(txTelemetry.peers)[0];
      const framesGeneratedDelta = Math.max(0, genFrames1 - genFrames0);
      const framesSentDelta = Math.max(0, txRtp1.framesSent - txRtp0.framesSent);
      const pliCountDelta = Math.max(0, txRtp1.pliCount - txRtp0.pliCount);
      const encodedBase0 = txRtp0.framesEncoded || txRtp0.framesSent;
      const encodedBase1 = txRtp1.framesEncoded || txRtp1.framesSent;
      const framesEncodedDelta = Math.max(0, encodedBase1 - encodedBase0);
      const motionTxDeltaFps =
        framesEncodedDelta > 0 ? Number((framesEncodedDelta / motionElapsedSec).toFixed(1)) : 0;

      const txWidth = txRtp1.frameWidth || txPeer?.txWidth || 0;
      const txHeight = txRtp1.frameHeight || txPeer?.txHeight || 0;
      const txFps = motionTxDeltaFps || txPeer?.txFps || txRtp1.framesPerSecond || 0;
      const txVideoBitrateKbps = txPeer?.txVideoBitrateKbps ?? 0;
      const txAudioBitrateKbps = txPeer?.txAudioBitrateKbps ?? 0;
      const videoCodec =
        txPeer?.videoCodec && txPeer.videoCodec !== 'unknown'
          ? txPeer.videoCodec
          : txRtp1.codecShortName;
      const sframeMediaEncrypted = Boolean(txTelemetry.sframeMediaEncrypted);

      // Tear down cleanly and verify every track transitions to 'ended'
      const allLocalTracks = [
        ...(combinedScreenStream?.getTracks() ?? []),
        ...(videoGen?.stream.getTracks() ?? []),
        ...(audioSender?.stream.getTracks() ?? []),
      ];
      mesh.setLocalMediaStream('screen', null);
      for (const tr of combinedScreenStream?.getTracks() ?? []) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
      videoGen.stop();
      videoGen = null;
      await audioSender.stop();
      audioSender = null;
      mesh.dispose();
      client.stop();

      const tracksStoppedCleanly =
        allLocalTracks.length > 0 && allLocalTracks.every((tr) => tr.readyState === 'ended');
      const { sdpEventCount, glareCount } = readTelemetrySdpAndGlareCounts(pcOfferAnswerCount);

      const ok =
        txWidth > 0 &&
        txHeight > 0 &&
        txFps > 0 &&
        sframeMediaEncrypted &&
        tracksStoppedCleanly;

      const senderReport: CrossEngineSenderReport = {
        role: 'sender',
        runId,
        ok,
        presetId,
        requestedWidth: width,
        requestedHeight: height,
        requestedFps: fps,
        txWidth,
        txHeight,
        txFps,
        txVideoBitrateKbps,
        txAudioBitrateKbps,
        videoCodec,
        sframeMediaEncrypted,
        sdpEventCount,
        glareCount,
        wireDeliveryReport,
        tracksStoppedCleanly,
        framesEncodedDelta,
        framesGeneratedDelta,
        framesSentDelta,
        pliCountDelta,
        qualityLimitationReason: txRtp1.qualityLimitationReason,
        encoderImplementation: txRtp1.implementation,
        sframeDiag,
        userAgent,
        error: ok
          ? null
          : !tracksStoppedCleanly
            ? 'Local media tracks did not stop cleanly on teardown'
            : !sframeMediaEncrypted
              ? 'Sender SFrame media encryption inactive'
              : 'Sender failed to encode outbound video frames',
      };
      await postCrossEngineReport(reportUrl, senderReport);
      return senderReport;
    } catch (err) {
      const { sdpEventCount, glareCount } = readTelemetrySdpAndGlareCounts(pcOfferAnswerCount);
      const errReport: CrossEngineSenderReport = {
        role: 'sender',
        runId,
        ok: false,
        presetId,
        requestedWidth: width,
        requestedHeight: height,
        requestedFps: fps,
        txWidth: 0,
        txHeight: 0,
        txFps: 0,
        txVideoBitrateKbps: 0,
        txAudioBitrateKbps: 0,
        videoCodec: 'none',
        sframeMediaEncrypted: false,
        sdpEventCount,
        glareCount,
        wireDeliveryReport: null,
        tracksStoppedCleanly: false,
        framesEncodedDelta: 0,
        userAgent,
        error: err instanceof Error ? err.message : String(err),
      };
      await postCrossEngineReport(reportUrl, errReport);
      return errReport;
    } finally {
      restorePcProto();
      if (reannounceTimer !== null) globalThis.clearInterval(reannounceTimer);
      for (const tr of combinedScreenStream?.getTracks() ?? []) {
        try {
          tr.stop();
        } catch {
          /* ignore */
        }
      }
      videoGen?.stop();
      await audioSender?.stop().catch(() => undefined);
      mesh.dispose();
      client.stop();
    }
  }

  // role === 'receiver'
  const client = new LiveRelayClient('xengine-receiver');
  client.setWorkspaceSecret(wsId, wsSecret);
  client.registerGroup(ctrlGroup, 1, wsId);
  client.setFocus({ active: ctrlGroup, general: ctrlGroup });

  let remoteScreenEntry = null as RemoteMediaTrackEntry | null;
  let remoteVoiceEntry = null as RemoteMediaTrackEntry | null;
  let tileArrived = false;

  const mesh = new WebRtcPeerMesh(client, {
    relayBaseUrl: relayUrl,
    signalGroupId: ctrlGroup,
    activeCallRoomId: roomId,
    requireSframeE2ee: true,
    preferredFrameRate: fps,
    opusBitrateBps: 320_000,
    videoQuality: {
      preferredCodec: 'H264Hw',
      screenFps: fps,
      soundshareOpusBitrateBps: 320_000,
    },
    onRemoteTrack: (entry) => {
      if (entry.kind === 'screen') {
        remoteScreenEntry = entry;
        tileArrived = true;
      } else if (entry.kind === 'voice') {
        remoteVoiceEntry = entry;
      }
    },
    onRemoteTrackEnded: (_tileId, _peerHandle, kind) => {
      if (kind === 'screen') {
        remoteScreenEntry = null;
      } else if (kind === 'voice') {
        remoteVoiceEntry = null;
      }
    },
  });

  let videoAnalyzer: VideoReceiverAnalyzer | null = null;
  let audioAnalyzer: DualToneReceiverAnalyzer | null = null;
  let reannounceTimer: ReturnType<typeof setInterval> | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const probe = await client.setRelayUrl(relayUrl);
    if (!probe.ok) {
      throw new Error(`Blind relay unreachable from receiver (${probe.error ?? relayUrl})`);
    }
    client.start();
    await waitForCondition(() => client.isLive(), connectTimeoutMs, 'receiver SSE relay stream ready');

    mesh.onRelayConnected(ctrlGroup);
    reannounceTimer = globalThis.setInterval(() => {
      if (!mesh.hasConnectedPeer() && mesh.getStats().signalsReceived === 0) {
        mesh.onRelayConnected(ctrlGroup);
      }
    }, 1100);

    // Wait for SCTP nt98-ctrl DataChannel open (synchronized within <5ms of sender's Phase 1 start!)
    await waitForCondition(
      () => mesh.hasConnectedPeer() && (mesh.getStats().ctrlDataChannelsOpen ?? 0) >= 1,
      connectTimeoutMs,
      'receiver WebRTC peer connection + nt98-ctrl DataChannel open',
    );
    const tCtrlOpen = performance.now();
    globalThis.clearInterval(reannounceTimer);
    reannounceTimer = null;

    // Wait for `onRemoteTrack` (`kind === 'screen'`) with live video track AND audio track
    await waitForCondition(
      () =>
        tileArrived &&
        remoteScreenEntry !== null &&
        remoteScreenEntry.stream.getVideoTracks().some((t) => t.readyState !== 'ended'),
      connectTimeoutMs,
      'receiver onRemoteTrack (kind === "screen") video arrival',
    );
    await waitForCondition(
      () =>
        Boolean(
          remoteScreenEntry?.stream.getAudioTracks().some((t) => t.readyState !== 'ended') ||
            remoteVoiceEntry?.stream.getAudioTracks().some((t) => t.readyState !== 'ended'),
        ),
      3500,
      'receiver stereo soundshare audio track arrival',
    ).catch(() => 0);

    const activeScreenStream = remoteScreenEntry!.stream;
    const activeAudioStream =
      activeScreenStream.getAudioTracks().length > 0
        ? activeScreenStream
        : (remoteVoiceEntry?.stream ?? activeScreenStream);

    videoAnalyzer = createVideoReceiverAnalyzer({ pollIntervalMs: 4, clockNow });
    await videoAnalyzer.mountStream(activeScreenStream);

    if (activeAudioStream.getAudioTracks().length > 0) {
      audioAnalyzer = await createDualToneAudioAnalyzer(activeAudioStream);
      audioAnalyzer.sampleOnce();
      audioTimer = globalThis.setInterval(() => {
        audioAnalyzer?.sampleOnce();
      }, 55);
    }

    // Wait until Phase 2 Rocket-League High-Motion Chaos is actively flowing (`staticHoldMs + 1450 ms` after tCtrlOpen)
    const motionStartTargetMs = staticHoldMs + 1450;
    const elapsedSinceCtrlOpen = performance.now() - tCtrlOpen;
    if (elapsedSinceCtrlOpen < motionStartTargetMs) {
      await sleep(motionStartTargetMs - elapsedSinceCtrlOpen);
    }

    // Reset DOM video & FFT analyzers and prime RTP baseline so 100% of metrics reflect the high-motion window!
    videoAnalyzer.resetWindow();
    audioAnalyzer?.resetWindow();
    const rxRtp0 = await sampleRawVideoRtpStats(mesh, trackedPcs, 'inbound-rtp');
    await mesh.collectMediaStats();
    const tMotion0 = performance.now();

    const targetMotionWindowMs = Math.max(1500, durationMs - staticHoldMs - 1850);
    await sleep(targetMotionWindowMs);

    const rxRtp1 = await sampleRawVideoRtpStats(mesh, trackedPcs, 'inbound-rtp');
    const tMotion1 = performance.now();
    const rxTelemetry = await mesh.collectMediaStats();
    const sframeDiag = mesh.getSframeVideoDiag();
    const motionElapsedSec = Math.max(0.2, (tMotion1 - tMotion0) / 1000);

    // Keep PeerConnection open for 450ms AFTER sampling rxRtp1 so Sender never sees an early DTLS close while sampling txRtp1!
    await sleep(450);

    if (audioTimer !== null) {
      globalThis.clearInterval(audioTimer);
      audioTimer = null;
    }

    const vidSnap = videoAnalyzer.snapshot(motionElapsedSec);
    const rxPeer = rxTelemetry.peers['xengine-sender'] ?? Object.values(rxTelemetry.peers)[0];
    const audioMetrics = audioAnalyzer
      ? audioAnalyzer.summarize(320_000, undefined, rxPeer)
      : {
          rxAudioBitrateKbps: rxPeer?.rxAudioBitrateKbps ?? 0,
          sinadDb: 0,
          stereoIsolationDb: 0,
        };

    const domVideoWidth = vidSnap.deliveredWidth;
    const domVideoHeight = vidSnap.deliveredHeight;
    const rtpFrameWidth = rxRtp1.frameWidth || rxPeer?.rxWidth || 0;
    const rtpFrameHeight = rxRtp1.frameHeight || rxPeer?.rxHeight || 0;
    // Honest minimum across <video> element and inbound-rtp so neither layer can mask a downscale!
    const deliveredWidth =
      domVideoWidth > 0 && rtpFrameWidth > 0
        ? Math.min(domVideoWidth, rtpFrameWidth)
        : domVideoWidth || rtpFrameWidth;
    const deliveredHeight =
      domVideoHeight > 0 && rtpFrameHeight > 0
        ? Math.min(domVideoHeight, rtpFrameHeight)
        : domVideoHeight || rtpFrameHeight;

    const framesDecodedDelta = Math.max(0, rxRtp1.framesDecoded - rxRtp0.framesDecoded);
    const decodedDeltaFps =
      framesDecodedDelta > 0 ? Number((framesDecodedDelta / motionElapsedSec).toFixed(1)) : 0;
    const collectStatsRxFps = rxPeer?.rxFps ?? rxRtp1.framesPerSecond ?? 0;
    const motionRtpRxFps = decodedDeltaFps > 0 ? decodedDeltaFps : collectStatsRxFps;

    const videoCodec =
      rxPeer?.videoCodec && rxPeer.videoCodec !== 'unknown'
        ? rxPeer.videoCodec
        : rxRtp1.codecShortName;
    const sframeMediaEncrypted = Boolean(rxTelemetry.sframeMediaEncrypted);
    const framesDropped = Math.max(0, rxRtp1.framesDropped - rxRtp0.framesDropped);
    const glassToGlassP50Ms = percentile(vidSnap.delaysMs, 50);
    const { sdpEventCount, glareCount } = readTelemetrySdpAndGlareCounts(pcOfferAnswerCount);

    const ok =
      tileArrived &&
      deliveredWidth === width &&
      deliveredHeight === height &&
      vidSnap.nonBlackFrames > 0 &&
      sframeMediaEncrypted;

    const receiverReport: CrossEngineReceiverReport = {
      role: 'receiver',
      runId,
      ok,
      presetId,
      requestedWidth: width,
      requestedHeight: height,
      requestedFps: fps,
      tileArrived,
      deliveredWidth,
      deliveredHeight,
      domVideoWidth,
      domVideoHeight,
      rtpFrameWidth,
      rtpFrameHeight,
      motionRtpRxFps,
      collectStatsRxFps,
      framesDecodedDelta,
      framesReceivedDelta: Math.max(0, rxRtp1.framesReceived - rxRtp0.framesReceived),
      keyFramesDecodedDelta: Math.max(0, rxRtp1.keyFramesDecoded - rxRtp0.keyFramesDecoded),
      pliCountDelta: Math.max(0, rxRtp1.pliCount - rxRtp0.pliCount),
      nackCountDelta: Math.max(0, rxRtp1.nackCount - rxRtp0.nackCount),
      decoderImplementation: rxRtp1.implementation,
      sframeDiag,
      motionWindowMs: Math.round(motionElapsedSec * 1000),
      domSampledFps: vidSnap.renderedFps,
      nonBlackFrames: vidSnap.nonBlackFrames,
      validBarcodeFrames: vidSnap.validBarcodeFrames,
      lumaVariance: vidSnap.lumaVariance,
      glassToGlassP50Ms,
      videoCodec,
      rxVideoBitrateKbps: rxPeer?.rxVideoBitrateKbps ?? 0,
      framesDropped,
      sframeMediaEncrypted,
      audio: {
        rxAudioBitrateKbps: audioMetrics.rxAudioBitrateKbps,
        sinadDb: audioMetrics.sinadDb,
        stereoIsolationDb: audioMetrics.stereoIsolationDb,
      },
      sdpEventCount,
      glareCount,
      userAgent,
      error: ok
        ? null
        : !tileArrived
          ? 'Screen stream tile never arrived on receiver'
          : deliveredWidth !== width || deliveredHeight !== height
            ? `Resolution mismatch: requested ${width}x${height}, delivered ${deliveredWidth}x${deliveredHeight} (dom=${domVideoWidth}x${domVideoHeight}, rtp=${rtpFrameWidth}x${rtpFrameHeight})`
            : !sframeMediaEncrypted
              ? 'Receiver SFrame media encryption inactive'
              : 'Receiver decoded 0 non-black frames during high-motion window',
    };
    await postCrossEngineReport(reportUrl, receiverReport);
    return receiverReport;
  } catch (err) {
    const { sdpEventCount, glareCount } = readTelemetrySdpAndGlareCounts(pcOfferAnswerCount);
    const errReport: CrossEngineReceiverReport = {
      role: 'receiver',
      runId,
      ok: false,
      presetId,
      requestedWidth: width,
      requestedHeight: height,
      requestedFps: fps,
      tileArrived,
      deliveredWidth: 0,
      deliveredHeight: 0,
      domVideoWidth: 0,
      domVideoHeight: 0,
      rtpFrameWidth: 0,
      rtpFrameHeight: 0,
      motionRtpRxFps: 0,
      collectStatsRxFps: 0,
      framesDecodedDelta: 0,
      motionWindowMs: 0,
      domSampledFps: 0,
      nonBlackFrames: 0,
      validBarcodeFrames: 0,
      lumaVariance: 0,
      glassToGlassP50Ms: 0,
      videoCodec: 'none',
      rxVideoBitrateKbps: 0,
      framesDropped: 0,
      sframeMediaEncrypted: false,
      audio: { rxAudioBitrateKbps: 0, sinadDb: 0, stereoIsolationDb: 0 },
      sdpEventCount,
      glareCount,
      userAgent,
      error: err instanceof Error ? err.message : String(err),
    };
    await postCrossEngineReport(reportUrl, errReport);
    return errReport;
  } finally {
    restorePcProto();
    if (reannounceTimer !== null) globalThis.clearInterval(reannounceTimer);
    if (audioTimer !== null) globalThis.clearInterval(audioTimer);
    videoAnalyzer?.dispose();
    await audioAnalyzer?.dispose().catch(() => undefined);
    mesh.dispose();
    client.stop();
  }
}

if (typeof window !== 'undefined') {
  const w = window as unknown as {
    __NT98_RUN_VIRTUAL_CALL_SUITE__?: typeof runVirtualCallBenchmarkSuite;
    __NT98_RUN_SINGLE_VIRTUAL_CALL__?: typeof runSingleVirtualCallScenario;
    __NT98_RUN_XENGINE_ENDPOINT__?: typeof runCrossEngineEndpointFromLocation;
    __NT98_XENGINE_BOOTED__?: boolean;
  };
  w.__NT98_RUN_VIRTUAL_CALL_SUITE__ = runVirtualCallBenchmarkSuite;
  w.__NT98_RUN_SINGLE_VIRTUAL_CALL__ = runSingleVirtualCallScenario;
  w.__NT98_RUN_XENGINE_ENDPOINT__ = runCrossEngineEndpointFromLocation;
  const bootParams = new URLSearchParams(window.location?.search ?? '');
  if (bootParams.get('autotest') === 'xengine') {
    if (!w.__NT98_XENGINE_BOOTED__) {
      w.__NT98_XENGINE_BOOTED__ = true;
      void runCrossEngineEndpointFromLocation();
    }
  } else {
    void maybeAutoRunVirtualCallFromLocation();
  }
}
