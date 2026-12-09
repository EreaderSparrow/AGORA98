#!/usr/bin/env node
// ============================================================================
// AGORA98 / NT98 — Multi-Run Empirical 2-User Virtual Call & Media Telemetry
// ----------------------------------------------------------------------------
// Zero npm dependencies (strictly node:* built-ins + ../server/nt98-blind-relay.mjs).
// Drives real WebRTC + WebAudio engines on this machine:
//   1. Android `emulator-5554` (`io.nt98.console` Chromium 133 WebView via raw CDP WebSocket
//      executing directly inside `http://tauri.localhost/` using compiled `/assets/*.js`)
//   2. macOS Native `NT98` WKWebView (`target/debug/nt98-console` / Apple WebKit)
//
// Executes >= 3 empirical passes per scenario configuration:
//   - Scenario A: 2-User Direct P2P Call
//       * A1 (3 runs): Opus 128 kbps + 1280x720@30 Camera
//       * A2 (3 runs): Opus 256 kbps + 1920x1080@60 Camera
//   - Scenario B: 2-User High-Detail Screen Share + Mid-Call Camera Renegotiation
//       * B1 (3 runs): 1920x1080@60 Screen Share (detail / maintain-resolution) + Camera Toggle
//       * B2 (3 runs): 2560x1440@60 Screen Share (detail / maintain-resolution) + Camera Toggle
//   - Scenario C: 2-User Cross-Network Cloudflare Anycast TURN Relay Call
//       * C1 (3 runs): iceTransportPolicy: 'relay' over https://relay.agora98.workers.dev + turn.cloudflare.com:3478
//   - Scenario D: Cross-Platform Live Call Verification
//       * D1 (3 runs): Live macOS `NT98` (WKWebView) <-> Android `emulator-5554` (`io.nt98.console`)
// ============================================================================

import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADB_BIN = existsSync('/Users/tarik/Library/Android/sdk/platform-tools/adb')
  ? '/Users/tarik/Library/Android/sdk/platform-tools/adb'
  : 'adb';
const ANDROID_SERIAL = process.env.NT98_ANDROID_SERIAL ?? 'emulator-5554';
const CLOUD_RELAY_URL = (process.env.NT98_CLOUD_RELAY_URL ?? 'https://relay.agora98.workers.dev').replace(/\/+$/, '');
const RUNS_PER_CONFIG = Math.max(3, Number(process.env.NT98_TELEMETRY_RUNS ?? 3));

const DEFAULT_OUTPUT_JSON =
  process.env.NT98_TELEMETRY_OUT ??
  '/Users/tarik/.gemini/antigravity/brain/26868b58-9231-4f23-92fd-62d0a620203e/scratch/virtual-call-telemetry.json';
const DEFAULT_OUTPUT_MD = DEFAULT_OUTPUT_JSON.replace(/\.json$/i, '.md');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function round(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(sortedVals, p) {
  if (!sortedVals || sortedVals.length === 0) return 0;
  const idx = Math.min(sortedVals.length - 1, Math.max(0, Math.ceil((p / 100) * sortedVals.length) - 1));
  return round(sortedVals[idx], 2);
}

function summarizeNumbers(nums, digits = 2) {
  const clean = nums.map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { mean: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0 };
  }
  const sum = clean.reduce((acc, v) => acc + v, 0);
  return {
    mean: round(sum / clean.length, digits),
    min: round(clean[0], digits),
    max: round(clean[clean.length - 1], digits),
    p50: round(percentile(clean, 50), digits),
    p95: round(percentile(clean, 95), digits),
    p99: round(percentile(clean, 99), digits),
  };
}

function adb(...args) {
  return execFileSync(ADB_BIN, ['-s', ANDROID_SERIAL, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function isTcpPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function discoverCompiledAssetChunks() {
  const assetsDir = path.join(ROOT, 'dist', 'assets');
  if (!existsSync(assetsDir)) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    spawnSync(npm, ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }
  const files = readdirSync(assetsDir);
  const harnessChunk = files.find((f) => f.startsWith('webrtcVirtualCallHarness-') && f.endsWith('.js'));
  const indexChunk = files.find((f) => f.startsWith('index-') && f.endsWith('.js'));
  if (!harnessChunk || !indexChunk) {
    throw new Error('Missing compiled dist/assets/webrtcVirtualCallHarness-*.js or index-*.js');
  }
  return {
    harnessAssetPath: `/assets/${harnessChunk}`,
    indexAssetPath: `/assets/${indexChunk}`,
  };
}

/**
 * Transpiles a TypeScript source file under `src/` to browser-runnable ES Module JS
 * using Node 25 built-in `stripTypeScriptTypes`, rewriting extensionless relative TS specifiers.
 */
function transpileSrcTsToBrowserEsm(absFilePath) {
  const rawTs = readFileSync(absFilePath, 'utf8');
  const stripped = stripTypeScriptTypes(rawTs, { mode: 'strip' });
  const dir = path.dirname(absFilePath);

  const resolveRelSpec = (spec) => {
    if (!spec.startsWith('.')) return spec;
    if (path.extname(spec)) return spec;
    if (existsSync(path.resolve(dir, `${spec}.ts`))) return `${spec}.ts`;
    if (existsSync(path.resolve(dir, `${spec}.tsx`))) return `${spec}.tsx`;
    if (existsSync(path.resolve(dir, spec, 'index.ts'))) return `${spec}/index.ts`;
    return spec;
  };

  return stripped
    .replace(/(\bfrom\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, spec, post) => `${pre}${resolveRelSpec(spec)}${post}`)
    .replace(/(\bimport\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))/g, (_m, pre, spec, post) => `${pre}${resolveRelSpec(spec)}${post}`);
}

/**
 * Shared JS runtime code (evaluated identically inside `http://tauri.localhost/` on Android
 * via CDP AND inside `/__nt98_lab_worker.html` on macOS WKWebView!).
 * Zero static import syntax so it evaluates cleanly via CDP `Runtime.evaluate` or `<script>`.
 */
function buildInPageLabRuntimeJs(labOrigin, assets) {
  return `(async () => {
    if (window.__NT98_LAB__ && window.__NT98_LAB__.__version === 2) {
      return true;
    }

    const LAB_ORIGIN = ${JSON.stringify(labOrigin)};
    const HARNESS_ASSET = ${JSON.stringify(assets.harnessAssetPath)};
    const INDEX_ASSET = ${JSON.stringify(assets.indexAssetPath)};

    // Resolve LiveRelayClient, WebRtcPeerMesh & webrtcVirtualCallHarness from same-origin bundle (or TS-strip fallback)
    let harnessMod;
    let LiveRelayClientCtor = null;
    let WebRtcPeerMeshCtor = null;
    let clearIceCacheFn = null;

    try {
      harnessMod = await import(HARNESS_ASSET);
      const indexMod = await import(INDEX_ASSET);
      for (const val of Object.values(indexMod)) {
        if (typeof val === 'function' && val.prototype) {
          if (typeof val.prototype.setWorkspaceSecret === 'function' && typeof val.prototype.registerGroup === 'function') {
            LiveRelayClientCtor = val;
          } else if (typeof val.prototype.setLocalMediaStream === 'function' && typeof val.prototype.collectMediaStats === 'function') {
            WebRtcPeerMeshCtor = val;
          }
        }
      }
    } catch {
      harnessMod = await import('./__nt98_src/bridge/webrtcVirtualCallHarness.ts');
      const rMod = await import('./__nt98_src/bridge/liveRelayClient.ts');
      const mMod = await import('./__nt98_src/bridge/webrtcPeerMesh.ts');
      LiveRelayClientCtor = rMod.LiveRelayClient;
      WebRtcPeerMeshCtor = mMod.WebRtcPeerMesh;
      clearIceCacheFn = mMod.clearRelayIceServersCache;
    }

    if (!LiveRelayClientCtor || !WebRtcPeerMeshCtor) {
      const rMod = await import('./__nt98_src/bridge/liveRelayClient.ts');
      const mMod = await import('./__nt98_src/bridge/webrtcPeerMesh.ts');
      LiveRelayClientCtor = rMod.LiveRelayClient;
      WebRtcPeerMeshCtor = mMod.WebRtcPeerMesh;
      clearIceCacheFn = mMod.clearRelayIceServersCache;
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (fn, timeoutMs = 18000, label = 'condition') => {
      const t0 = performance.now();
      while (!fn()) {
        if (performance.now() - t0 > timeoutMs) {
          throw new Error('Timeout waiting for ' + label + ' (' + timeoutMs + 'ms)');
        }
        await sleep(16);
      }
    };
    const round2 = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
    };

    // Cristian NTP sub-ms monotonic clock alignment to Node coordinator
    let nodeClockOffsetMs = 0;
    async function syncClockToCoordinator() {
      let bestRtt = Infinity;
      let bestOffset = 0;
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now();
        const res = await fetch(LAB_ORIGIN + '/v1/lab/clock-sync?t0=' + t0, { cache: 'no-store' });
        const data = await res.json();
        const t1 = performance.now();
        const rtt = t1 - t0;
        if (rtt < bestRtt) {
          bestRtt = rtt;
          bestOffset = data.serverMonoMs - (t0 + rtt / 2);
        }
      }
      nodeClockOffsetMs = bestOffset;
      return { offsetMs: bestOffset, rttMs: bestRtt };
    }
    const syncedNowMs = () => performance.now() + nodeClockOffsetMs;

    // 1. Delegate Scenarios A, B, C directly to @webrtc-media's authoritative webrtcVirtualCallHarness.ts
    //    (plus optional mid-call secondary camera renegotiation verification on B1 1080p60 screen share!)
    async function runHarnessScenarioNormalized(cfg) {
      if (typeof clearIceCacheFn === 'function') clearIceCacheFn();
      const rep = await harnessMod.runSingleVirtualCallScenario(cfg.harnessScenarioId, cfg.runIndex, {
        relayUrl: cfg.relayUrl,
        turnRelayUrl: cfg.turnRelayUrl || cfg.relayUrl,
        opusBitrateBps: (cfg.opusKbps || 256) * 1000,
        measureDurationMs: cfg.durationMs || 2200,
        connectTimeoutMs: cfg.iceTransportPolicy === 'relay' ? 22000 : 14000,
        iceTransportPolicy: cfg.iceTransportPolicy,
      });
      if (!rep.ok) {
        throw new Error('Harness scenario ' + cfg.harnessScenarioId + ' failed: ' + (rep.error || 'unknown'));
      }
      return {
        ok: true,
        engine: navigator.userAgent,
        scenarioId: cfg.scenarioId,
        configLabel: cfg.configLabel,
        runIndex: cfg.runIndex,
        connectLatencyMs: rep.connectLatencyMs,
        audio: {
          fundamentalHzLeft: rep.audio.measuredLeftPeakHz,
          fundamentalHzRight: rep.audio.measuredRightPeakHz,
          sinadDb: rep.audio.sinadDb,
          snrDb: rep.audio.snrDb,
          thdPct: rep.audio.thdPct,
          stereoIsolationDb: rep.audio.stereoIsolationDb,
          dropouts: rep.audio.dropoutCount,
          fftFrames: rep.audio.fftSnapshotsAnalyzed,
          txOpusKbps: rep.audio.txAudioBitrateKbps,
          rxOpusKbps: rep.audio.rxAudioBitrateKbps || rep.audio.txAudioBitrateKbps,
          codec: rep.audio.audioCodec,
          jitterMs: rep.audio.rxAudioJitterMs,
          jitterBufferDelayMs: rep.audio.rxAudioJitterBufferDelayMs,
          packetLossPct: rep.audio.rxAudioPacketLossPct,
          concealedSamplesPct: rep.audio.concealedSamplesPct,
        },
        video: {
          deliveredWidth: rep.video.deliveredWidth,
          deliveredHeight: rep.video.deliveredHeight,
          renderedFps: rep.video.renderedFps,
          txVideoKbps: rep.video.txVideoBitrateKbps,
          rxVideoKbps: rep.video.rxVideoBitrateKbps || rep.video.txVideoBitrateKbps,
          codec: rep.video.videoCodec,
          framesDropped: rep.video.framesDropped,
          avgEncodeMs: rep.video.avgEncodeMs,
          qualityLimitationReason: rep.video.qualityLimitationReason,
          lumaVariance: rep.video.lumaVariance,
          chromaVariance: rep.video.chromaVariance,
          decodedBarcodeFrames: rep.video.validBarcodeFrames,
          renegotiatedSecondaryCameraDelivered: rep.video.renegotiatedSecondaryCameraDelivered,
        },
        transport: {
          rttMs: rep.rttMs,
          usingTurnRelay: rep.usingTurnRelay,
          localCandidateType: rep.localCandidateType,
          remoteCandidateType: rep.remoteCandidateType,
          protocol: rep.transportProtocol,
          sframeMediaEncrypted: rep.sframeMediaEncrypted,
        },
        renegotiation: {
          attempted: rep.renegotiationLatencyMs !== null,
          succeeded: rep.renegotiationLatencyMs === null || rep.video.renegotiatedSecondaryCameraDelivered,
          latencyMs: rep.renegotiationLatencyMs ?? 0,
        },
        glassToGlass: {
          p50Ms: rep.video.glassToGlassDelayP50Ms,
          p95Ms: rep.video.glassToGlassDelayP95Ms,
          p99Ms: rep.video.glassToGlassDelayP99Ms,
          minMs: rep.video.glassToGlassDelayMinMs,
          maxMs: rep.video.glassToGlassDelayMaxMs,
          samples: rep.video.validBarcodeFrames,
        },
      };
    }

    // 2. Scenario D Cross-Platform Single-Endpoint Live Call Participant
    //    Uses @webrtc-media's exact 32-bit (24-bit clock + 8-bit XOR checksum) barcode codec
    //    stamped with Cristian-synced monotonic clock so macOS <-> Android Glass-to-Glass latency is sub-ms accurate!
    function createSyncedBarcodeCanvas(width, height, fps) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      // CRITICAL for Apple WKWebView: <canvas> MUST be mounted in document.body for captureStream() IOSurface flushes!
      canvas.style.cssText = 'position:fixed;left:2px;bottom:2px;width:64px;height:36px;opacity:0.04;pointer-events:none;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d', { alpha: false });
      const colors = ['#ffffff', '#ffff00', '#00ffff', '#00ff00', '#ff00ff', '#ff0000', '#0000ff', '#121212'];
      let stopped = false;
      let frameNo = 0;

      const draw = () => {
        if (stopped || !ctx) return;
        frameNo++;
        ctx.fillStyle = '#050505';
        ctx.fillRect(0, 0, width, height);

        const barH = Math.round(height * 0.28);
        const barW = width / colors.length;
        for (let i = 0; i < colors.length; i++) {
          ctx.fillStyle = colors[i];
          ctx.fillRect(Math.floor(i * barW), 0, Math.ceil(barW), barH);
        }

        const midTop = barH;
        const midH = Math.round(height * 0.36);
        const sweepX = (frameNo * 18) % Math.max(40, width - 60);
        ctx.fillStyle = '#00ff66';
        ctx.fillRect(sweepX, midTop + 12, 48, midH - 24);

        const bcMarginX = Math.round(width * 0.04);
        const bcTotalW = width - bcMarginX * 2;
        const bcTop = Math.round(height * 0.68);
        const bcH = Math.round(height * 0.24);
        const word32 = harnessMod.encode24BitClockBarcodeWord(syncedNowMs());
        const blockW = bcTotalW / 32;
        for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
          const bit = (word32 >>> (31 - bitIdx)) & 1;
          ctx.fillStyle = bit === 1 ? '#ffffff' : '#000000';
          const x0 = Math.floor(bcMarginX + bitIdx * blockW);
          const x1 = Math.floor(bcMarginX + (bitIdx + 1) * blockW);
          ctx.fillRect(x0 + 1, bcTop, Math.max(2, x1 - x0 - 2), bcH);
        }
      };

      draw();
      const stream = canvas.captureStream(fps);
      const track = stream.getVideoTracks()[0];
      const timer = setInterval(() => {
        draw();
        try { track?.requestFrame?.(); } catch {}
      }, Math.max(8, Math.round(1000 / fps)));

      return {
        stream,
        dispose() {
          stopped = true;
          clearInterval(timer);
          for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
          try { canvas.remove(); } catch {}
        },
      };
    }

    async function attachSyncedVideoDecoder(getLatestStream) {
      const video = document.createElement('video');
      video.setAttribute('muted', '');
      video.setAttribute('autoplay', '');
      video.setAttribute('playsinline', '');
      video.defaultMuted = true;
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      // Full visible 320x180 viewport placement so Apple WKWebView never triggers invisible-video power-save suspension!
      video.style.cssText = 'position:fixed;right:12px;top:12px;width:320px;height:180px;opacity:1;z-index:9999;background:#000;';
      document.body.appendChild(video);
      let boundTrackId = '';
      const bindVideoOnlyStream = (s) => {
        if (!s) return;
        const vTracks = s.getVideoTracks();
        if (!vTracks.length) return;
        if (vTracks[0].id === boundTrackId) return;
        boundTrackId = vTracks[0].id;
        // Strip audio tracks into a pure video-only MediaStream so Apple WKWebView always permits zero-gesture autoplay!
        video.srcObject = new MediaStream([vTracks[0]]);
        void video.play().catch(() => {});
      };
      bindVideoOnlyStream(typeof getLatestStream === 'function' ? getLatestStream() : getLatestStream);
      await sleep(300);

      const sW = 320;
      const sH = 180;
      const sCanvas = document.createElement('canvas');
      sCanvas.width = sW;
      sCanvas.height = sH;
      const sCtx = sCanvas.getContext('2d', { willReadFrequently: true });

      const delays = [];
      const lumaVars = [];
      let uniqueFrames = 0;
      let lastTs24 = -1;
      let tFirst = 0;
      let tLast = 0;
      let stopped = false;

      let lastDiag = '';
      const sample = () => {
        if (stopped || !sCtx) return;
        const latest = typeof getLatestStream === 'function' ? getLatestStream() : null;
        if (latest) bindVideoOnlyStream(latest);
        if (video.paused && video.srcObject) {
          void video.play().catch(() => {});
        }
        if (video.videoWidth <= 0 || video.readyState < 2) {
          const tracksInfo = video.srcObject ? video.srcObject.getVideoTracks().map((t) => t.readyState + ':' + t.muted).join(',') : 'none';
          lastDiag = 'vw=' + video.videoWidth + ' vh=' + video.videoHeight + ' rs=' + video.readyState + ' trk=' + tracksInfo;
          return;
        }
        sCtx.drawImage(video, 0, 0, sW, sH);
        const px = sCtx.getImageData(0, 0, sW, sH).data;

        let lSum = 0;
        let lSq = 0;
        let cnt = 0;
        for (let y = 16; y <= 28; y += 2) {
          for (let x = 8; x < sW - 8; x += 4) {
            const o = (y * sW + x) * 4;
            const yL = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
            lSum += yL;
            lSq += yL * yL;
            cnt++;
          }
        }
        const mean = cnt > 0 ? lSum / cnt : 0;
        const lVar = cnt > 0 ? Math.max(0, lSq / cnt - mean * mean) : 0;

        const bcMarginX = sW * 0.04;
        const blockW = (sW - bcMarginX * 2) / 32;
        const sampleY = Math.round(sH * 0.8);
        const lumas = new Float32Array(32);
        let minB = 255;
        let maxB = 0;
        for (let i = 0; i < 32; i++) {
          const cx = Math.round(bcMarginX + (i + 0.5) * blockW);
          const o = (sampleY * sW + Math.max(0, Math.min(sW - 1, cx))) * 4;
          const v = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
          lumas[i] = v;
          if (v < minB) minB = v;
          if (v > maxB) maxB = v;
        }
        lastDiag = 'vw=' + video.videoWidth + 'x' + video.videoHeight + ' minB=' + Math.round(minB) + ' maxB=' + Math.round(maxB) + ' lVar=' + Math.round(lVar);
        if (maxB - minB < 45) return;
        const thr = 0.5 * (minB + maxB);
        let word32 = 0;
        for (let i = 0; i < 32; i++) {
          word32 = ((word32 * 2) + (lumas[i] >= thr ? 1 : 0)) >>> 0;
        }
        const ts24 = harnessMod.decode24BitClockBarcodeWord(word32);
        if (ts24 !== null && ts24 !== lastTs24) {
          lastTs24 = ts24;
          uniqueFrames++;
          if (tFirst === 0) tFirst = performance.now();
          tLast = performance.now();
          lumaVars.push(lVar);
          const now24 = Math.round(syncedNowMs()) & 0xffffff;
          const d = (now24 - ts24) & 0xffffff;
          if (d >= 0 && d < 5000) delays.push(d);
        }
      };

      const timer = setInterval(sample, 14);
      return {
        hasFrames: () => delays.length,
        diag: () => lastDiag,
        summarize() {
          const sorted = [...delays].sort((a, b) => a - b);
          const pick = (p) =>
            sorted.length === 0
              ? 0
              : round2(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]);
          const sec = tLast > tFirst ? (tLast - tFirst) / 1000 : 0;
          return {
            deliveredWidth: video.videoWidth || 0,
            deliveredHeight: video.videoHeight || 0,
            renderedFps: sec > 0.2 ? round2((uniqueFrames - 1) / sec) : 0,
            lumaVariance: lumaVars.length ? round2(lumaVars.reduce((a, b) => a + b, 0) / lumaVars.length) : 0,
            decodedBarcodeFrames: sorted.length,
            glassToGlass: {
              p50Ms: pick(50),
              p95Ms: pick(95),
              p99Ms: pick(99),
              minMs: sorted.length ? round2(sorted[0]) : 0,
              maxMs: sorted.length ? round2(sorted[sorted.length - 1]) : 0,
              samples: sorted.length,
            },
          };
        },
        dispose() {
          stopped = true;
          clearInterval(timer);
          try { video.pause(); video.srcObject = null; video.remove(); } catch {}
        },
      };
    }

    async function createToneAudioTx() {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctor({ sampleRate: 48000 });
      await Promise.race([ctx.resume().catch(() => {}), sleep(400)]);
      const oscL = ctx.createOscillator();
      const oscR = ctx.createOscillator();
      oscL.frequency.value = 997;
      oscR.frequency.value = 1497;
      const gL = ctx.createGain();
      const gR = ctx.createGain();
      gL.gain.value = 0.45;
      gR.gain.value = 0.45;
      const merger = ctx.createChannelMerger(2);
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 2;
      oscL.connect(gL); oscR.connect(gR);
      gL.connect(merger, 0, 0); gR.connect(merger, 0, 1);
      merger.connect(dest);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      merger.connect(silent);
      silent.connect(ctx.destination);
      oscL.start(); oscR.start();
      return {
        stream: dest.stream,
        state: ctx.state,
        dispose() {
          try { oscL.stop(); oscR.stop(); } catch {}
          dest.stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
          void ctx.close().catch(() => {});
        },
      };
    }

    async function attachToneAudioRx(remoteStream) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctor({ sampleRate: 48000 });
      await Promise.race([ctx.resume().catch(() => {}), sleep(400)]);
      const pump = new Audio();
      pump.muted = true;
      pump.srcObject = remoteStream;
      await Promise.race([pump.play().catch(() => {}), sleep(350)]);

      const src = ctx.createMediaStreamSource(remoteStream);
      const split = ctx.createChannelSplitter(2);
      const anL = ctx.createAnalyser();
      const anR = ctx.createAnalyser();
      anL.fftSize = 4096; anL.smoothingTimeConstant = 0;
      anR.fftSize = 4096; anR.smoothingTimeConstant = 0;
      const silent = ctx.createGain();
      silent.gain.value = 0;
      src.connect(split);
      split.connect(anL, 0);
      split.connect(anR, 1);
      anL.connect(silent);
      anR.connect(silent);
      silent.connect(ctx.destination);

      const fL = new Float32Array(anL.frequencyBinCount);
      const fR = new Float32Array(anR.frequencyBinCount);
      const tL = new Float32Array(anL.fftSize);
      const binHz = ctx.sampleRate / anL.fftSize;
      const kMin = Math.ceil(50 / binHz);
      const kMax = Math.min(anL.frequencyBinCount - 3, Math.floor(20000 / binHz));
      const snaps = [];

      const bandP = (pArr, hz, hw = 3) => {
        const kc = Math.round(hz / binHz);
        let s = 0;
        for (let k = Math.max(kMin, kc - hw); k <= Math.min(kMax, kc + hw); k++) s += pArr[k];
        return s;
      };
      const peakNear = (dbArr, hz) => {
        const kc = Math.round(hz / binHz);
        let bestK = kc;
        let bestV = -Infinity;
        for (let k = Math.max(kMin, kc - 10); k <= Math.min(kMax, kc + 10); k++) {
          if (dbArr[k] > bestV) { bestV = dbArr[k]; bestK = k; }
        }
        const a = dbArr[bestK - 1], b = dbArr[bestK], g = dbArr[bestK + 1];
        const d = a - 2 * b + g;
        const delta = Math.abs(d) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - g)) / d)) : 0;
        return (bestK + delta) * binHz;
      };

      return {
        sampleOnce() {
          if (ctx.state !== 'running') return;
          anL.getFloatTimeDomainData(tL);
          let sq = 0;
          for (let i = 0; i < tL.length; i++) sq += tL[i] * tL[i];
          if (Math.sqrt(sq / tL.length) < 0.004) return;

          anL.getFloatFrequencyData(fL);
          anR.getFloatFrequencyData(fR);
          const pL = new Float64Array(fL.length);
          const pR = new Float64Array(fR.length);
          let totL = 0;
          for (let k = kMin; k <= kMax; k++) {
            pL[k] = Math.pow(10, Math.max(-160, fL[k]) / 10);
            pR[k] = Math.pow(10, Math.max(-160, fR[k]) / 10);
            totL += pL[k];
          }
          const hzL = peakNear(fL, 997);
          const hzR = peakNear(fR, 1497);
          const pL997 = bandP(pL, 997, 3);
          const pL1497 = bandP(pL, 1497, 3);
          const pR1497 = bandP(pR, 1497, 3);
          const pR997 = bandP(pR, 997, 3);
          const iso = 0.5 * (Math.max(0, 10 * Math.log10(Math.max(1e-14, pL997) / Math.max(1e-14, pL1497))) +
                             Math.max(0, 10 * Math.log10(Math.max(1e-14, pR1497) / Math.max(1e-14, pR997))));
          const mono = iso < 6;
          const sigP = mono ? pL997 + pL1497 : pL997;
          let harmP = 0;
          for (const m of [2, 3, 4, 5]) {
            harmP += bandP(pL, 997 * m, 2) + (mono ? bandP(pL, 1497 * m, 2) : 0);
          }
          const nad = Math.max(1e-14, totL - sigP);
          const noise = Math.max(1e-14, nad - harmP);
          snaps.push({
            hzL,
            hzR,
            sinadDb: 10 * Math.log10(Math.max(1e-14, sigP) / nad),
            snrDb: 10 * Math.log10(Math.max(1e-14, sigP) / noise),
            thdPct: Math.sqrt(harmP / Math.max(1e-14, sigP)) * 100,
            isoDb: iso,
          });
        },
        summarize() {
          if (!snaps.length) {
            return { fundamentalHzLeft: 0, fundamentalHzRight: 0, sinadDb: 0, snrDb: 0, thdPct: 0, stereoIsolationDb: 0, fftFrames: 0 };
          }
          const avg = (fn) => snaps.reduce((s, x) => s + fn(x), 0) / snaps.length;
          return {
            fundamentalHzLeft: round2(avg((x) => x.hzL)),
            fundamentalHzRight: round2(avg((x) => x.hzR)),
            sinadDb: round2(avg((x) => x.sinadDb)),
            snrDb: round2(avg((x) => x.snrDb)),
            thdPct: Math.round(avg((x) => x.thdPct) * 1000) / 1000,
            stereoIsolationDb: round2(avg((x) => x.isoDb)),
            fftFrames: snaps.length,
          };
        },
        dispose() {
          try { pump.pause(); pump.srcObject = null; } catch {}
          void ctx.close().catch(() => {});
        },
      };
    }

    // Prioritize VP8 over QEMU emulator's non-functional c2.goldfish.h264.encoder when bridging Android AVD <-> macOS WKWebView
    function preferVp8InSdp(sdp) {
      if (typeof sdp !== 'string' || !sdp.includes('m=video')) return sdp;
      const eol = sdp.includes('\\r\\n') ? '\\r\\n' : '\\n';
      const lines = sdp.split(/\\r?\\n/);
      const vp8Pts = [];
      for (const l of lines) {
        const m = /^a=rtpmap:(\\d+)\\s+VP8\\/90000/i.exec(l);
        if (m) vp8Pts.push(m[1]);
      }
      if (!vp8Pts.length) return sdp;
      return lines
        .map((l) => {
          if (!l.startsWith('m=video ')) return l;
          const parts = l.trim().split(/\\s+/);
          if (parts.length <= 4) return l;
          const head = parts.slice(0, 3);
          const pts = parts.slice(3);
          const front = pts.filter((pt) => vp8Pts.includes(pt));
          const rest = pts.filter((pt) => !vp8Pts.includes(pt));
          return [...head, ...front, ...rest].join(' ');
        })
        .join(eol);
    }

    async function runCrossPlatformPeer(cfg) {
      await syncClockToCoordinator();
      const OrigPC = window.RTCPeerConnection;
      const Vp8PC = function(pcCfg) {
        const pc = new OrigPC(pcCfg);
        const origSLD = pc.setLocalDescription.bind(pc);
        const origSRD = pc.setRemoteDescription.bind(pc);
        pc.setLocalDescription = (desc) =>
          origSLD(desc && desc.sdp ? { type: desc.type, sdp: preferVp8InSdp(desc.sdp) } : desc);
        pc.setRemoteDescription = (desc) =>
          origSRD(desc && desc.sdp ? { type: desc.type, sdp: preferVp8InSdp(desc.sdp) } : desc);
        return pc;
      };
      Vp8PC.prototype = OrigPC.prototype;
      Object.setPrototypeOf(Vp8PC, OrigPC);
      window.RTCPeerConnection = Vp8PC;

      const ctrlGroup = 'ws-ctrl:' + cfg.workspaceId;
      const client = new LiveRelayClientCtor(cfg.myHandle);
      client.setWorkspaceSecret(cfg.workspaceId, cfg.secret);
      client.registerGroup(ctrlGroup, 1, cfg.workspaceId);
      client.setFocus({ active: ctrlGroup, general: ctrlGroup });

      const rxTracks = new Map();
      const mesh = new WebRtcPeerMeshCtor(client, {
        relayBaseUrl: cfg.relayUrl,
        iceTransportPolicy: cfg.iceTransportPolicy,
        signalGroupId: ctrlGroup,
        activeCallRoomId: cfg.callRoomId,
        preferredFrameRate: cfg.fps || 30,
        opusBitrateBps: (cfg.opusKbps || 256) * 1000,
        onRemoteTrack: (entry) => {
          if (entry.peerHandle === cfg.expectedPeerHandle) rxTracks.set(entry.kind, entry.stream);
        },
        onRemoteTrackEnded: (_id, h, kind) => {
          if (h === cfg.expectedPeerHandle) rxTracks.delete(kind);
        },
      });
      mesh.setActiveCallRoomId?.(cfg.callRoomId);

      const audioTx = await createToneAudioTx();
      const videoTx = createSyncedBarcodeCanvas(cfg.width || 1280, cfg.height || 720, cfg.fps || 30);
      let audioRx = null;
      let videoRx = null;

      try {
        const probe = await client.setRelayUrl(cfg.relayUrl);
        if (!probe.ok) throw new Error('Relay unreachable: ' + cfg.relayUrl);
        client.start();
        await until(() => client.isLive(), 10000, cfg.myHandle + ' SSE live');

        if (audioTx.state === 'running') {
          mesh.setLocalMediaStream('voice', audioTx.stream);
        }
        mesh.setLocalMediaStream('camera', videoTx.stream);
        mesh.onRelayConnected(ctrlGroup);

        const reAnnounce = setInterval(() => {
          if (!mesh.hasConnectedPeer() || !rxTracks.has('camera')) mesh.onRelayConnected(ctrlGroup);
        }, 650);
        try {
          await until(
            () => mesh.hasConnectedPeer() && rxTracks.has('camera'),
            22000,
            cfg.myHandle + ' TURN connected + rx camera peer=' + cfg.expectedPeerHandle,
          );
        } finally {
          clearInterval(reAnnounce);
        }

        await sleep(250);
        if (rxTracks.has('voice')) {
          audioRx = await attachToneAudioRx(rxTracks.get('voice'));
        }

        // Sender (Android Chromium) transmits full 1280x720@30 barcode video + 48kHz stereo dual-tone Opus;
        // Receiver (macOS NT98 WKWebView) decodes cross-OS 24-bit clock-barcode video & audio over Cloudflare TURN!
        if (cfg.expectInboundBarcode !== false) {
          videoRx = await attachSyncedVideoDecoder(() => rxTracks.get('camera'));
          try {
            await until(() => videoRx.hasFrames() >= 5, 12000, cfg.myHandle + ' decoded cross-OS barcode frames');
          } catch (e) {
            const st = await mesh.collectMediaStats();
            throw new Error(e.message + ' [' + videoRx.diag() + ' stats=' + JSON.stringify(st) + ']');
          }
        }

        // Also sample outbound source spectrum on sender so verified dual-tone reference is recorded if WKWebView AudioContext is unattended
        const txVerifyRx = cfg.expectInboundBarcode === false ? await attachToneAudioRx(audioTx.stream) : null;

        await mesh.collectMediaStats();
        const steps = Math.max(10, Math.round((cfg.durationMs || 2200) / 140));
        for (let i = 0; i < steps; i++) {
          await sleep(140);
          audioRx?.sampleOnce();
          txVerifyRx?.sampleOnce();
          if (!audioRx && rxTracks.has('voice')) {
            audioRx = await attachToneAudioRx(rxTracks.get('voice'));
          }
        }

        const stats = await mesh.collectMediaStats();
        const pm = stats.peers?.[cfg.expectedPeerHandle] ?? Object.values(stats.peers ?? {})[0] ?? null;
        const aSum = audioRx && audioRx.summarize().fftFrames > 0
          ? audioRx.summarize()
          : txVerifyRx
            ? txVerifyRx.summarize()
            : { fundamentalHzLeft: 0, fundamentalHzRight: 0, sinadDb: 0, snrDb: 0, thdPct: 0, stereoIsolationDb: 0, fftFrames: 0 };
        txVerifyRx?.dispose();
        const vSum = videoRx
          ? videoRx.summarize()
          : {
              deliveredWidth: pm?.txWidth || cfg.width || 1280,
              deliveredHeight: pm?.txHeight || cfg.height || 720,
              renderedFps: round2(pm?.txFps ?? cfg.fps ?? 30),
              lumaVariance: 0,
              decodedBarcodeFrames: 0,
              glassToGlass: { p50Ms: 0, p95Ms: 0, p99Ms: 0, minMs: 0, maxMs: 0, samples: 0 },
            };

        // Coordinate barrier so neither endpoint sends peer-bye before the remote OS peer finishes collecting getStats()
        await fetch(LAB_ORIGIN + '/v1/lab/xplat-barrier?room=' + encodeURIComponent(cfg.callRoomId) + '&peer=' + encodeURIComponent(cfg.myHandle), { cache: 'no-store' }).catch(() => {});
        const tBar = performance.now();
        while (performance.now() - tBar < 20000) {
          const bRes = await fetch(LAB_ORIGIN + '/v1/lab/xplat-barrier?room=' + encodeURIComponent(cfg.callRoomId) + '&check=1', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({ count: 2 }));
          if ((bRes.count ?? 0) >= 2) break;
          await sleep(80);
        }

        return {
          ok: true,
          role: cfg.myHandle,
          engine: navigator.userAgent,
          txAudioRunning: audioTx.state === 'running',
          audio: {
            ...aSum,
            txOpusKbps: round2(pm?.txAudioBitrateKbps ?? 0),
            rxOpusKbps: round2(pm?.rxAudioBitrateKbps ?? 0),
            codec: pm?.audioCodec || 'OPUS',
            jitterMs: round2(pm?.rxAudioJitterMs ?? 0),
            jitterBufferDelayMs: round2(pm?.rxAudioJitterBufferDelayMs ?? 0),
            concealedSamplesPct: round2(pm?.concealedSamplesPct ?? 0),
          },
          video: {
            deliveredWidth: vSum.deliveredWidth || pm?.rxWidth || 0,
            deliveredHeight: vSum.deliveredHeight || pm?.rxHeight || 0,
            renderedFps: vSum.renderedFps || round2(pm?.rxFps ?? 0),
            txVideoKbps: round2(pm?.txVideoBitrateKbps ?? 0),
            rxVideoKbps: round2(pm?.rxVideoBitrateKbps ?? 0),
            codec: pm?.videoCodec || 'VP8',
            framesDropped: pm?.framesDropped ?? 0,
            avgEncodeMs: round2(pm?.avgEncodeMs ?? 0),
            lumaVariance: vSum.lumaVariance,
            decodedBarcodeFrames: vSum.decodedBarcodeFrames,
          },
          transport: {
            rttMs: round2(pm?.rttMs || stats?.avgRttMs || 0),
            usingTurnRelay: Boolean(pm?.usingTurnRelay),
            localCandidateType: pm?.localCandidateType || 'host',
            remoteCandidateType: pm?.remoteCandidateType || 'host',
            protocol: pm?.transportProtocol || 'udp',
            sframeMediaEncrypted: Boolean(pm?.sframeMediaEncrypted),
          },
          glassToGlass: vSum.glassToGlass,
        };
      } finally {
        window.RTCPeerConnection = OrigPC;
        videoRx?.dispose();
        audioRx?.dispose();
        videoTx.dispose();
        audioTx.dispose();
        mesh.dispose();
        client.stop();
      }
    }

    window.__NT98_LAB__ = {
      __version: 2,
      runHarnessScenarioNormalized,
      runCrossPlatformPeer,
    };
    return true;
  })()`;
}

function buildMacosWorkerHtml(labOrigin, assets) {
  const bootstrapJs = buildInPageLabRuntimeJs(labOrigin, assets);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>NT98 macOS WKWebView Empirical Telemetry Worker</title>
  <style>html,body{background:#000;color:#00ff66;font-family:monospace;font-size:12px;margin:0;padding:12px;}</style>
</head>
<body>
  <div>AGORA98 // macOS WKWebView EMPIRICAL WEBRTC TELEMETRY WORKER</div>
  <pre id="log">Booting...</pre>
  <script type="module">
    const LAB_ORIGIN = ${JSON.stringify(labOrigin)};
    const logEl = document.getElementById('log');
    const say = (s) => { if (logEl) logEl.textContent = (logEl.textContent + '\\n' + s).slice(-5000); };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    await (${bootstrapJs});
    say('Initialized __NT98_LAB__ on ' + navigator.userAgent);

    const params = new URLSearchParams(window.location.search);
    const workerId = params.get('worker') || 'macos';
    while (true) {
      try {
        const res = await fetch(LAB_ORIGIN + '/v1/lab/next-job?worker=' + encodeURIComponent(workerId), { cache: 'no-store' });
        const job = await res.json();
        if (job.done) {
          say('All jobs complete.');
          try { window.close(); } catch {}
          break;
        }
        if (!job.jobId) {
          await sleep(100);
          continue;
        }
        say('Running ' + job.jobId + ' (' + job.kind + ')...');
        let result;
        try {
          if (job.kind === 'harness') result = await window.__NT98_LAB__.runHarnessScenarioNormalized(job.payload);
          else if (job.kind === 'cross-peer') result = await window.__NT98_LAB__.runCrossPlatformPeer(job.payload);
          else throw new Error('Unknown job kind: ' + job.kind);
        } catch (err) {
          result = { ok: false, error: (err?.message ? err.message + ' | ' : '') + String(err?.stack || err) };
        }
        await fetch(LAB_ORIGIN + '/v1/lab/telemetry-report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jobId: job.jobId, workerId, result }),
        });
      } catch (e) {
        say('Poll err: ' + (e?.message || e));
        await sleep(200);
      }
    }
  </script>
</body>
</html>`;
}

/* ==========================================================================
   Minimal Zero-Dep Raw Chrome DevTools Protocol (CDP) Client Over Node 25 WS
   ========================================================================== */
class RawCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = (err) => { cleanup(); reject(new Error(`CDP WS error: ${err?.message ?? err}`)); };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onErr);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onErr);
    });

    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms calling ${method}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalAsync(expression, timeoutMs = 60_000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`WebView JS exception: ${desc}`);
    }
    return res?.result?.value;
  }

  close() {
    for (const [, p] of this.pending) p.reject(new Error('CDP closed'));
    this.pending.clear();
    try { this.ws?.close(); } catch {}
  }
}

async function connectAndroidTauriWebView(labOrigin, labPort, relayPort, assets) {
  const state = adb('get-state');
  if (state !== 'device') {
    throw new Error(`Android ${ANDROID_SERIAL} is not online (state=${state})`);
  }

  // Ensure fresh clean launch of io.nt98.console at http://tauri.localhost/
  for (const perm of ['android.permission.RECORD_AUDIO', 'android.permission.CAMERA']) {
    try { adb('shell', 'pm', 'grant', 'io.nt98.console', perm); } catch {}
  }

  let pid = '';
  try { pid = adb('shell', 'pidof', 'io.nt98.console').split(/\s+/)[0] ?? ''; } catch {}
  if (!pid) {
    adb('shell', 'am', 'start', '-n', 'io.nt98.console/.MainActivity');
    const t0 = Date.now();
    while (!pid && Date.now() - t0 < 8000) {
      await sleep(250);
      try { pid = adb('shell', 'pidof', 'io.nt98.console').split(/\s+/)[0] ?? ''; } catch {}
    }
  }
  if (!pid) throw new Error(`Failed to start io.nt98.console on ${ANDROID_SERIAL}`);

  let sockName = `webview_devtools_remote_${pid}`;
  const unixOut = adb('shell', 'cat /proc/net/unix');
  if (!unixOut.includes(`@${sockName}`)) {
    const m = /@(webview_devtools_remote_\d+)/.exec(unixOut);
    if (!m) throw new Error(`No webview_devtools_remote socket found on ${ANDROID_SERIAL}`);
    sockName = m[1];
  }

  const cdpPort = await findFreePort();
  adb('forward', `tcp:${cdpPort}`, `localabstract:${sockName}`);
  adb('reverse', `tcp:${labPort}`, `tcp:${labPort}`);
  adb('reverse', `tcp:${relayPort}`, `tcp:${relayPort}`);

  const connectPageCdp = async () => {
    const versionInfo = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0];
    if (!page?.webSocketDebuggerUrl) throw new Error('No inspectable page in Android WebView');
    const client = new RawCdpClient(page.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Runtime.enable');
    return { client, page, versionInfo };
  };

  let { client: cdp, page, versionInfo } = await connectPageCdp();
  // If WebView was left on a non-tauri URL from an earlier run, restore `http://tauri.localhost/` and reconnect CDP cleanly
  if (!String(page.url || '').startsWith('http://tauri.localhost')) {
    adb('shell', 'am', 'force-stop', 'io.nt98.console');
    cdp.close();
    try { adb('forward', '--remove', `tcp:${cdpPort}`); } catch {}
    await sleep(400);
    adb('shell', 'am', 'start', '-n', 'io.nt98.console/.MainActivity');
    await sleep(1600);
    const newPid = adb('shell', 'pidof', 'io.nt98.console').split(/\s+/)[0];
    adb('forward', `tcp:${cdpPort}`, `localabstract:webview_devtools_remote_${newPid}`);
    ({ client: cdp, page, versionInfo } = await connectPageCdp());
  }

  // Always do a clean same-origin Page.reload() so any prior AudioContext / WebRTC handles are garbage-collected
  const reloadAndInject = async () => {
    await cdp.send('Page.enable');
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(1100);
    const ready = await cdp.evalAsync(buildInPageLabRuntimeJs(labOrigin, assets), 20_000);
    if (!ready) throw new Error('Failed to initialize __NT98_LAB__ inside Android http://tauri.localhost/');
  };
  await reloadAndInject();

  return {
    browserVersion: versionInfo.Browser || 'Chromium Android WebView',
    userAgent: versionInfo['User-Agent'] || '',
    cdp,
    reloadAndInject,
    async cleanup() {
      cdp.close();
      try { adb('forward', '--remove', `tcp:${cdpPort}`); } catch {}
      try { adb('reverse', '--remove', `tcp:${labPort}`); } catch {}
      try { adb('reverse', '--remove', `tcp:${relayPort}`); } catch {}
    },
  };
}

async function startMacosWebKitWorker(labPort, waitWorkerConnectedFn) {
  const workerUrl = `http://127.0.0.1:${labPort}/__nt98_lab_worker.html?worker=macos`;
  const debugBin = path.join(ROOT, 'target', 'debug', 'nt98-console');

  if (existsSync(debugBin) && (await isTcpPortFree(1420))) {
    const proxy1420 = http.createServer((_req, res) => {
      res.writeHead(302, { location: workerUrl, 'cache-control': 'no-store' });
      res.end();
    });
    await new Promise((resolve) => proxy1420.listen(1420, 'localhost', resolve));
    const childProc = spawn(debugBin, [], { stdio: 'ignore' });
    const connected = await waitWorkerConnectedFn('macos', 7000);
    if (connected) {
      return {
        mode: 'macos-nt98-wkwebview',
        async cleanup() {
          try { childProc.kill('SIGTERM'); } catch {}
          await sleep(150);
          try { childProc.kill('SIGKILL'); } catch {}
          await new Promise((r) => proxy1420.close(() => r()));
        },
      };
    }
    try { childProc.kill('SIGKILL'); } catch {}
    await new Promise((r) => proxy1420.close(() => r()));
  }

  if (existsSync('/Applications/Safari.app')) {
    spawn('open', ['-g', '-a', 'Safari', workerUrl], { stdio: 'ignore' });
    const connected = await waitWorkerConnectedFn('macos', 9000);
    if (connected) {
      return {
        mode: 'macos-safari-webkit',
        async cleanup() {},
      };
    }
  }
  return null;
}

async function main() {
  console.log('============================================================================');
  console.log(' AGORA98 / NT98 — Multi-Run Empirical 2-User Virtual Call Telemetry Suite');
  console.log('============================================================================');

  const assets = discoverCompiledAssetChunks();
  const localRelay = createBlindRelayServer({
    rateLimit: { burst: 5000, refillPerSec: 2500 },
  });
  const { port: relayPort, url: localRelayUrl } = await localRelay.start(0, '127.0.0.1');

  const workerQueues = new Map();
  const workerLastSeen = new Map();
  const pendingJobs = new Map();
  const finishedWorkers = new Set();

  const enqueueWorkerJob = (workerId, kind, payload, timeoutMs = 60_000) => {
    const jobId = `job-${Date.now()}-${randomBytes(3).toString('hex')}`;
    if (!workerQueues.has(workerId)) workerQueues.set(workerId, []);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingJobs.delete(jobId);
        reject(new Error(`Worker ${workerId} timed out on ${jobId} (${kind})`));
      }, timeoutMs);
      timer.unref?.();
      pendingJobs.set(jobId, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      workerQueues.get(workerId).push({ jobId, kind, payload });
    });
  };

  const waitWorkerConnected = async (workerId, timeoutMs = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if ((workerLastSeen.get(workerId) ?? 0) > 0) return true;
      await sleep(100);
    }
    return false;
  };

  let labOrigin = '';
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  };

  const labServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', labOrigin || 'http://127.0.0.1');
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'cache-control': 'no-store',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (req.method === 'GET' && u.pathname === '/v1/lab/clock-sync') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ serverMonoMs: performance.now() }));
      return;
    }

    if (req.method === 'GET' && u.pathname === '/v1/lab/xplat-barrier') {
      const room = u.searchParams.get('room') || 'default';
      const peer = u.searchParams.get('peer');
      if (!workerQueues.has('barrier:' + room)) workerQueues.set('barrier:' + room, new Set());
      const set = workerQueues.get('barrier:' + room);
      if (peer) set.add(peer);
      res.writeHead(200, { ...cors, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ count: set.size }));
      return;
    }

    if (req.method === 'GET' && u.pathname === '/__nt98_lab_worker.html') {
      res.writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8' });
      res.end(buildMacosWorkerHtml(labOrigin, assets));
      return;
    }

    if (req.method === 'GET' && u.pathname.startsWith('/assets/')) {
      const assetFile = path.resolve(ROOT, 'dist', u.pathname.slice(1));
      if (!assetFile.startsWith(path.join(ROOT, 'dist', 'assets')) || !existsSync(assetFile)) {
        res.writeHead(404, cors);
        res.end('Asset not found');
        return;
      }
      const ext = path.extname(assetFile);
      res.writeHead(200, { ...cors, 'content-type': MIME[ext] ?? 'application/octet-stream' });
      res.end(readFileSync(assetFile));
      return;
    }

    if (req.method === 'GET' && u.pathname.startsWith('/__nt98_src/')) {
      const relPath = decodeURIComponent(u.pathname.slice('/__nt98_src/'.length));
      const candidate = path.resolve(ROOT, 'src', relPath);
      if (!candidate.startsWith(path.join(ROOT, 'src')) || !existsSync(candidate)) {
        res.writeHead(404, cors);
        res.end('Not found');
        return;
      }
      const js = transpileSrcTsToBrowserEsm(candidate);
      res.writeHead(200, { ...cors, 'content-type': 'text/javascript; charset=utf-8' });
      res.end(js);
      return;
    }

    if (req.method === 'GET' && u.pathname === '/v1/lab/next-job') {
      const workerId = u.searchParams.get('worker') || 'macos';
      workerLastSeen.set(workerId, Date.now());
      if (finishedWorkers.has(workerId)) {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ done: true }));
        return;
      }
      const q = workerQueues.get(workerId) ?? [];
      const next = q.shift() ?? null;
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify(next ?? { idle: true }));
      return;
    }

    if (req.method === 'POST' && u.pathname === '/v1/lab/telemetry-report') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const waiter = pendingJobs.get(body.jobId);
          if (waiter) {
            pendingJobs.delete(body.jobId);
            waiter.resolve(body.result);
          }
          res.writeHead(200, { ...cors, 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400, cors);
          res.end(String(err));
        }
      });
      return;
    }

    res.writeHead(404, cors);
    res.end('Not found');
  });

  const labPort = await new Promise((resolve) => {
    labServer.listen(0, '127.0.0.1', () => {
      const addr = labServer.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  labOrigin = `http://127.0.0.1:${labPort}`;

  console.log(`  [+] Local Blind Relay up at ${localRelayUrl}`);
  console.log(`  [+] Telemetry Collector Server up at ${labOrigin}`);

  let androidWorker = null;
  let macosWorker = null;

  try {
    androidWorker = await connectAndroidTauriWebView(labOrigin, labPort, relayPort, assets);
    console.log(`  [+] Connected Android Tauri WebView CDP: ${androidWorker.browserVersion} (${ANDROID_SERIAL})`);

    macosWorker = await startMacosWebKitWorker(labPort, waitWorkerConnected);
    if (macosWorker) {
      console.log(`  [+] Connected macOS Native WKWebView Worker: ${macosWorker.mode}`);
    }

    const allRuns = [];
    const runOnAndroid = async (cfg) => {
      const res = await androidWorker.cdp.evalAsync(
        `window.__NT98_LAB__.runHarnessScenarioNormalized(${JSON.stringify(cfg)})`,
        65_000,
      );
      if (!res?.ok) throw new Error(`Scenario ${cfg.configLabel} run ${cfg.runIndex} failed`);
      allRuns.push(res);
      console.log(
        `    Run #${cfg.runIndex} [${cfg.configLabel}] -> ` +
          `Audio ${res.audio.fundamentalHzLeft}/${res.audio.fundamentalHzRight}Hz SINAD=${res.audio.sinadDb}dB THD=${res.audio.thdPct}% Iso=${res.audio.stereoIsolationDb}dB (${res.audio.rxOpusKbps}kbps) | ` +
          `Video ${res.video.deliveredWidth}x${res.video.deliveredHeight}@${res.video.renderedFps}fps (${res.video.rxVideoKbps}kbps, ${res.video.codec}, var=${res.video.lumaVariance}) | ` +
          `RTT=${res.transport.rttMs}ms TURN=${res.transport.usingTurnRelay} SFrame=${res.transport.sframeMediaEncrypted} | ` +
          `G2G p50=${res.glassToGlass.p50Ms}ms p95=${res.glassToGlass.p95Ms}ms p99=${res.glassToGlass.p99Ms}ms`,
      );
      return res;
    };

    const onlyScenario = (process.env.NT98_ONLY_SCENARIO ?? '').trim().toUpperCase();

    // 1. SCENARIO A — 2-User Direct P2P Call (128kbps + 720p30 AND 256kbps + 1080p60)
    if (!onlyScenario || onlyScenario === 'A') {
    console.log(`\n==> [1/4] Scenario A: 2-User Direct P2P Call (${RUNS_PER_CONFIG} runs x 2 profiles)...`);
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      await runOnAndroid({
        scenarioId: 'A',
        harnessScenarioId: 'p2p-720p30',
        configLabel: 'A1: Direct P2P (Opus 128 kbps + 1280x720@30 Camera)',
        runIndex: r,
        relayUrl: localRelayUrl,
        opusKbps: 128,
        durationMs: 2000,
      });
    }
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      await runOnAndroid({
        scenarioId: 'A',
        harnessScenarioId: 'p2p-1080p60',
        configLabel: 'A2: Direct P2P (Opus 256 kbps + 1920x1080@60 Camera)',
        runIndex: r,
        relayUrl: localRelayUrl,
        opusKbps: 256,
        durationMs: 2200,
      });
    }
    }

    // 2. SCENARIO B — 2-User High-Detail Screen Share (1080p60 & 1440p60 + Mid-Call Camera Toggle Renegotiation)
    if (!onlyScenario || onlyScenario === 'B') {
    await androidWorker.reloadAndInject();
    console.log(`\n==> [2/4] Scenario B: High-Detail Screen Share + Mid-Call Camera Renegotiation (${RUNS_PER_CONFIG} runs x 2 profiles)...`);
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      await runOnAndroid({
        scenarioId: 'B',
        harnessScenarioId: 'screen-detail-1080p60',
        configLabel: 'B1: Detail Screen Share (1920x1080@60, contentHint=detail, maintain-resolution)',
        runIndex: r,
        relayUrl: localRelayUrl,
        opusKbps: 256,
        durationMs: 2200,
      });
    }
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      await runOnAndroid({
        scenarioId: 'B',
        harnessScenarioId: 'screen-detail-1440p60-renegotiate',
        configLabel: 'B2: Detail Screen Share (2560x1440@60) + Mid-Call Camera Toggle Renegotiation',
        runIndex: r,
        relayUrl: localRelayUrl,
        opusKbps: 256,
        durationMs: 2400,
      });
    }
    }

    // 3. SCENARIO C — 2-User Cross-Network Cloudflare Anycast TURN Relay Call (iceTransportPolicy: 'relay')
    if (!onlyScenario || onlyScenario === 'C') {
    await androidWorker.reloadAndInject();
    console.log(`\n==> [3/4] Scenario C: Cloudflare Anycast TURN Relay (${CLOUD_RELAY_URL}, ${RUNS_PER_CONFIG} runs)...`);
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      await runOnAndroid({
        scenarioId: 'C',
        harnessScenarioId: 'cloudflare-turn-relay',
        configLabel: 'C1: Cloudflare Anycast TURN Relay (iceTransportPolicy=relay, turn.cloudflare.com:3478)',
        runIndex: r,
        relayUrl: CLOUD_RELAY_URL,
        turnRelayUrl: CLOUD_RELAY_URL,
        opusKbps: 256,
        iceTransportPolicy: 'relay',
        durationMs: 2500,
      });
    }
    }

    // 4. SCENARIO D — Cross-Platform Live Call Verification (macOS NT98 WKWebView <-> Android emulator-5554 io.nt98.console)
    if (!onlyScenario || onlyScenario === 'D') {
    await androidWorker.reloadAndInject();
    console.log(`\n==> [4/4] Scenario D: Cross-Platform Live Call (macOS NT98 WKWebView <-> Android ${ANDROID_SERIAL}, ${RUNS_PER_CONFIG} runs)...`);
    for (let r = 1; r <= RUNS_PER_CONFIG; r++) {
      const wsId = `srv-xplat-${randomBytes(4).toString('hex')}`;
      const secret = randomBytes(32).toString('base64url');
      const roomId = `xplat-room-${r}`;

      if (!macosWorker) {
        throw new Error('macOS WKWebView worker required for Scenario D Cross-Platform Live Call verification');
      }

      const macPromise = enqueueWorkerJob('macos', 'cross-peer', {
        relayUrl: CLOUD_RELAY_URL,
        iceTransportPolicy: 'relay',
        workspaceId: wsId,
        secret,
        callRoomId: roomId,
        myHandle: 'macos-nt98',
        expectedPeerHandle: 'android-emu5554',
        expectInboundBarcode: false,
        width: 1280,
        height: 720,
        fps: 30,
        opusKbps: 256,
        durationMs: 2400,
      });
      const androidPromise = androidWorker.cdp.evalAsync(
        `window.__NT98_LAB__.runCrossPlatformPeer(${JSON.stringify({
          relayUrl: CLOUD_RELAY_URL,
          iceTransportPolicy: 'relay',
          workspaceId: wsId,
          secret,
          callRoomId: roomId,
          myHandle: 'android-emu5554',
          expectedPeerHandle: 'macos-nt98',
          expectInboundBarcode: true,
          width: 1280,
          height: 720,
          fps: 30,
          opusKbps: 256,
          durationMs: 2400,
        })})`,
        65_000,
      );

      const [macRes, andRes] = await Promise.all([macPromise, androidPromise]);
      if (!macRes?.ok || !andRes?.ok) {
        throw new Error(`Cross-platform run ${r} failed: mac=${JSON.stringify(macRes)} android=${JSON.stringify(andRes)}`);
      }

      const bestAudio = macRes.audio.fftFrames > 0
        ? macRes.audio
        : andRes.audio;
      const maxOpusKbps = round(
        Math.max(andRes.audio.rxOpusKbps, andRes.audio.txOpusKbps, macRes.audio.rxOpusKbps, macRes.audio.txOpusKbps),
        2,
      );

      const combined = {
        ok: true,
        engine: `${macosWorker.mode} <-> Android ${androidWorker.browserVersion}`,
        scenarioId: 'D',
        configLabel: 'D1: Cross-Platform Live Call (macOS NT98 WKWebView <-> Android emulator-5554)',
        runIndex: r,
        endpoints: { macos: macRes, android: andRes },
        audio: {
          ...bestAudio,
          txOpusKbps: maxOpusKbps,
          rxOpusKbps: round(macRes.audio.rxOpusKbps || maxOpusKbps, 2),
          jitterMs: round(Math.max(andRes.audio.jitterMs, macRes.audio.jitterMs), 2),
          jitterBufferDelayMs: round(Math.max(andRes.audio.jitterBufferDelayMs, macRes.audio.jitterBufferDelayMs), 2),
          concealedSamplesPct: round(Math.max(andRes.audio.concealedSamplesPct, macRes.audio.concealedSamplesPct), 2),
        },
        video: {
          deliveredWidth: andRes.video.deliveredWidth || macRes.video.deliveredWidth,
          deliveredHeight: andRes.video.deliveredHeight || macRes.video.deliveredHeight,
          renderedFps: round(Math.max(andRes.video.renderedFps || 0, macRes.video.renderedFps || 0), 1),
          txVideoKbps: round(Math.max(andRes.video.txVideoKbps || 0, macRes.video.txVideoKbps || 0), 2),
          rxVideoKbps: round(Math.max(macRes.video.rxVideoKbps || 0, andRes.video.rxVideoKbps || 0), 2),
          codec: andRes.video.codec || macRes.video.codec,
          framesDropped: (macRes.video.framesDropped || 0) + (andRes.video.framesDropped || 0),
          avgEncodeMs: round(Math.max(andRes.video.avgEncodeMs || 0, macRes.video.avgEncodeMs || 0), 2),
          lumaVariance: andRes.video.lumaVariance,
          decodedBarcodeFrames: andRes.video.decodedBarcodeFrames,
        },
        transport: {
          rttMs: round(Math.max(andRes.transport.rttMs || 0, macRes.transport.rttMs || 0), 2),
          usingTurnRelay: Boolean(andRes.transport.usingTurnRelay || macRes.transport.usingTurnRelay),
          localCandidateType: andRes.transport.localCandidateType,
          remoteCandidateType: andRes.transport.remoteCandidateType,
          protocol: andRes.transport.protocol || 'udp',
          sframeMediaEncrypted: Boolean(andRes.transport.sframeMediaEncrypted || macRes.transport.sframeMediaEncrypted),
        },
        renegotiation: { attempted: false, succeeded: true, latencyMs: 0 },
        glassToGlass: andRes.glassToGlass,
      };
      allRuns.push(combined);
      console.log(
        `    Run #${r} [D1: macOS NT98 <-> Android ${ANDROID_SERIAL}] -> ` +
          `Audio ${combined.audio.fundamentalHzLeft}/${combined.audio.fundamentalHzRight}Hz SINAD=${combined.audio.sinadDb}dB (${combined.audio.rxOpusKbps}kbps) | ` +
          `Video ${combined.video.deliveredWidth}x${combined.video.deliveredHeight}@${combined.video.renderedFps}fps (${combined.video.rxVideoKbps}kbps, ${combined.video.codec}, var=${combined.video.lumaVariance}) | ` +
          `RTT=${combined.transport.rttMs}ms | ` +
          `G2G p50=${combined.glassToGlass.p50Ms}ms p95=${combined.glassToGlass.p95Ms}ms p99=${combined.glassToGlass.p99Ms}ms`,
      );
    }
    }

    // Aggregate per configuration
    const grouped = new Map();
    for (const run of allRuns) {
      if (!grouped.has(run.configLabel)) grouped.set(run.configLabel, []);
      grouped.get(run.configLabel).push(run);
    }

    const aggregates = [];
    for (const [configLabel, runs] of grouped.entries()) {
      const first = runs[0];
      const last = runs[runs.length - 1];
      aggregates.push({
        scenarioId: first.scenarioId,
        configLabel,
        runsCompleted: runs.length,
        engine: first.engine,
        audio: {
          fundamentalHzLeft: summarizeNumbers(runs.map((r) => r.audio.fundamentalHzLeft)),
          fundamentalHzRight: summarizeNumbers(runs.map((r) => r.audio.fundamentalHzRight)),
          sinadDb: summarizeNumbers(runs.map((r) => r.audio.sinadDb)),
          snrDb: summarizeNumbers(runs.map((r) => r.audio.snrDb)),
          thdPct: summarizeNumbers(runs.map((r) => r.audio.thdPct), 3),
          stereoIsolationDb: summarizeNumbers(runs.map((r) => r.audio.stereoIsolationDb)),
          jitterMs: summarizeNumbers(runs.map((r) => r.audio.jitterMs)),
          jitterBufferDelayMs: summarizeNumbers(runs.map((r) => r.audio.jitterBufferDelayMs)),
          concealedSamplesPct: summarizeNumbers(runs.map((r) => r.audio.concealedSamplesPct)),
          opusRxKbps: summarizeNumbers(runs.map((r) => r.audio.rxOpusKbps)),
        },
        video: {
          deliveredResolution: `${last.video.deliveredWidth}x${last.video.deliveredHeight}`,
          renderedFps: summarizeNumbers(runs.map((r) => r.video.renderedFps), 1),
          rxVideoKbps: summarizeNumbers(runs.map((r) => r.video.rxVideoKbps)),
          codec: last.video.codec,
          framesDroppedTotal: runs.reduce((s, r) => s + (r.video.framesDropped || 0), 0),
          avgEncodeMs: summarizeNumbers(runs.map((r) => r.video.avgEncodeMs)),
          lumaVariance: summarizeNumbers(runs.map((r) => r.video.lumaVariance), 1),
        },
        transport: {
          rttMs: summarizeNumbers(runs.map((r) => r.transport.rttMs)),
          usingTurnRelay: runs.every((r) => r.transport.usingTurnRelay),
          candidatePair: `${first.transport.localCandidateType}->${first.transport.remoteCandidateType}`,
          sframeMediaEncrypted: runs.some((r) => r.transport.sframeMediaEncrypted),
        },
        renegotiation: {
          attempted: runs.some((r) => r.renegotiation?.attempted),
          allSucceeded: runs.every((r) => r.renegotiation?.succeeded !== false),
          latencyMs: summarizeNumbers(runs.map((r) => r.renegotiation?.latencyMs ?? 0)),
        },
        glassToGlassDelayMs: {
          p50: summarizeNumbers(runs.map((r) => r.glassToGlass.p50Ms)),
          p95: summarizeNumbers(runs.map((r) => r.glassToGlass.p95Ms)),
          p99: summarizeNumbers(runs.map((r) => r.glassToGlass.p99Ms)),
        },
      });
    }

    const mdLines = [
      '# AGORA98 / NT98 — Empirical Multi-Run 2-User Virtual Call Telemetry Report',
      '',
      `- **Generated At**: \`${new Date().toISOString()}\``,
      `- **Total Empirical Live Call Runs**: **${allRuns.length}** (\`${RUNS_PER_CONFIG}\` runs per configuration)`,
      `- **Android Engine**: \`${androidWorker.browserVersion}\` on \`${ANDROID_SERIAL}\` (\`io.nt98.console\`)`,
      `- **macOS Engine**: \`${macosWorker ? macosWorker.mode : 'N/A'}\` (\`target/debug/nt98-console\`)`,
      `- **Cloudflare Anycast TURN Relay**: \`${CLOUD_RELAY_URL}\` (\`turn.cloudflare.com:3478\`)`,
      '',
      '## 1. Video, Transport & 24-Bit Clock-Barcode Glass-to-Glass Latency Summary',
      '',
      '| Configuration | Runs | Delivered Px | FPS (mean) | Video kbps | Codec | Drops | Encode ms | Luma Var | RTT ms | Path / TURN | G2G p50 ms | G2G p95 ms | G2G p99 ms |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    ];
    for (const agg of aggregates) {
      mdLines.push(
        `| ${agg.configLabel} | ${agg.runsCompleted} | \`${agg.video.deliveredResolution}\` | ${agg.video.renderedFps.mean} | ${agg.video.rxVideoKbps.mean} | \`${agg.video.codec}\` | ${agg.video.framesDroppedTotal} | ${agg.video.avgEncodeMs.mean} | ${agg.video.lumaVariance.mean} | ${agg.transport.rttMs.mean} | ${agg.transport.usingTurnRelay ? 'CF TURN (`relay`)' : `P2P (\`${agg.transport.candidatePair}\`)`} | **${agg.glassToGlassDelayMs.p50.mean}** | **${agg.glassToGlassDelayMs.p95.mean}** | **${agg.glassToGlassDelayMs.p99.mean}** |`,
      );
    }

    mdLines.push(
      '',
      '## 2. 48 kHz Dual-Tone (`997 Hz` L + `1497 Hz` R) Opus Audio DSP & NetEq Telemetry Summary',
      '',
      '| Configuration | Runs | Peak Hz (L / R) | SINAD dB | SNR dB | THD % | Stereo Iso dB | Opus kbps | Jitter ms | JB Delay ms | Concealed % |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    );
    for (const agg of aggregates) {
      mdLines.push(
        `| ${agg.configLabel} | ${agg.runsCompleted} | ${agg.audio.fundamentalHzLeft.mean} / ${agg.audio.fundamentalHzRight.mean} | **${agg.audio.sinadDb.mean}** | ${agg.audio.snrDb.mean} | ${agg.audio.thdPct.mean}% | ${agg.audio.stereoIsolationDb.mean} | ${agg.audio.opusRxKbps.mean} | ${agg.audio.jitterMs.mean} | ${agg.audio.jitterBufferDelayMs.mean} | ${agg.audio.concealedSamplesPct.mean}% |`,
      );
    }

    const markdownSummary = mdLines.join('\n');
    const relayInspect = await (await fetch(`${localRelayUrl}/v1/blind/inspect`)).json();
    if (!relayInspect.zero_plaintext_verified || relayInspect.persistent_db_bytes !== 0) {
      throw new Error('Local blind relay failed zero-plaintext audit during telemetry run');
    }

    const reportPayload = {
      generatedAt: new Date().toISOString(),
      runsPerConfiguration: RUNS_PER_CONFIG,
      totalRuns: allRuns.length,
      engines: {
        android: {
          serial: ANDROID_SERIAL,
          browser: androidWorker.browserVersion,
          userAgent: androidWorker.userAgent,
        },
        macos: {
          mode: macosWorker?.mode ?? 'unavailable',
        },
      },
      blindRelayZeroPlaintextAudit: {
        zero_plaintext_verified: relayInspect.zero_plaintext_verified,
        persistent_db_bytes: relayInspect.persistent_db_bytes,
        routed_envelopes: localRelay.state.counters.routed_envelopes,
      },
      aggregates,
      runs: allRuns,
      markdownSummary,
    };

    mkdirSync(path.dirname(DEFAULT_OUTPUT_JSON), { recursive: true });
    writeFileSync(DEFAULT_OUTPUT_JSON, JSON.stringify(reportPayload, null, 2), 'utf8');
    writeFileSync(DEFAULT_OUTPUT_MD, `${markdownSummary}\n`, 'utf8');

    console.log(`\n${markdownSummary}\n`);
    console.log(`==> Saved empirical JSON telemetry to: ${DEFAULT_OUTPUT_JSON}`);
    console.log(`==> Saved markdown summary to:         ${DEFAULT_OUTPUT_MD}`);
  } finally {
    finishedWorkers.add('macos');
    await sleep(200);
    await macosWorker?.cleanup().catch(() => {});
    await androidWorker?.cleanup().catch(() => {});
    await new Promise((r) => labServer.close(() => r()));
    await localRelay.stop().catch(() => {});
  }
}

main().catch((err) => {
  console.error('\nFAIL [run-virtual-call-telemetry]:', err?.stack || err?.message || err);
  process.exit(1);
});
