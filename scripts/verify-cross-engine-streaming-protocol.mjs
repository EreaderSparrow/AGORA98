#!/usr/bin/env node
// ============================================================================
// AGORA98 / NT98 — Cross-Engine Physical High-Motion Streaming Verification
// (`macOS WKWebView` <-> `Windows/Desktop Chromium`)
// ----------------------------------------------------------------------------
// Zero npm dependencies: strictly node:* built-ins + ../server/nt98-blind-relay.mjs.
//
// Physically launches TWO SEPARATE OS PROCESSES over a live Blind Relay:
//   - Process 1: Real macOS `WKWebView` (Apple WebKit + VideoToolbox + SFrame Worker)
//   - Process 2: Real `Chromium` (Google Chrome / Edge WebView2 Blink + WebRTC)
//
// Exercises BOTH DIRECTIONS across ALL 6 FIXED PRESETS (12 runs total) under
// 2-Phase Static Desktop Hold (0..900 ms) -> Sudden Rocket-League Full-Screen
// High-Motion Chaos (900 ms..end) + 48 kHz 320 kbps Dual-Tone Stereo Soundshare:
//   Suite A (1..6):  macOS WKWebView (Sender) -> Chromium (Receiver)
//   Suite B (7..12): Chromium (Sender)        -> macOS WKWebView (Receiver)
//
// Usage:
//   node scripts/verify-cross-engine-streaming-protocol.mjs [--quick]
//
// Writes JSON report to `$TMPDIR/nt98-cross-engine-protocol-report.json`.
// Exits with code 1 if ANY of the 12 runs fails ANY hard pass/fail gate!
// ============================================================================

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const FIXED_STREAM_PRESETS = Object.freeze([
  {
    id: '720p120',
    label: '1280×720 @ 120Hz',
    w: 1280,
    h: 720,
    fps: 120,
    minMotionFps: 90,
    targetBitrateBps: 9_000_000,
    maxBitrateBps: 15_000_000,
  },
  {
    id: '1680x720p120',
    label: '1680×720 @ 120Hz',
    w: 1680,
    h: 720,
    fps: 120,
    minMotionFps: 90,
    targetBitrateBps: 10_000_000,
    maxBitrateBps: 16_000_000,
  },
  {
    id: '1080p60',
    label: '1920×1080 @ 60Hz',
    w: 1920,
    h: 1080,
    fps: 60,
    minMotionFps: 50,
    targetBitrateBps: 9_000_000,
    maxBitrateBps: 15_000_000,
  },
  {
    id: '2560x1080p60',
    label: '2560×1080 @ 60Hz',
    w: 2560,
    h: 1080,
    fps: 60,
    minMotionFps: 50,
    targetBitrateBps: 10_000_000,
    maxBitrateBps: 16_000_000,
  },
  {
    id: '1440p30',
    label: '2560×1440 @ 30fps',
    w: 2560,
    h: 1440,
    fps: 30,
    minMotionFps: 26,
    targetBitrateBps: 9_000_000,
    maxBitrateBps: 15_000_000,
  },
  {
    id: '3440x1440p30',
    label: '3440×1440 @ 30fps',
    w: 3440,
    h: 1440,
    fps: 30,
    minMotionFps: 26,
    targetBitrateBps: 11_000_000,
    maxBitrateBps: 18_000_000,
  },
]);

export const CROSS_ENGINE_SUITES = Object.freeze([
  {
    suiteId: 'A',
    title: 'Suite A: macOS WKWebView (Sender) -> Windows Chromium (Receiver)',
    shortDir: 'WKWebView -> Chromium',
    senderEngine: 'wkwebview',
    receiverEngine: 'chromium',
  },
  {
    suiteId: 'B',
    title: 'Suite B: Windows Chromium (Sender) -> macOS WKWebView (Receiver)',
    shortDir: 'Chromium -> WKWebView',
    senderEngine: 'chromium',
    receiverEngine: 'wkwebview',
  },
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

function parseArgs(argv) {
  const out = {
    quick: false,
    build: false,
    suite: 'all',
    preset: null,
    durationMs: null,
    timeoutMs: 28_000,
    reportPath: path.join(os.tmpdir(), 'nt98-cross-engine-protocol-report.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--quick') out.quick = true;
    else if (arg === '--build' || arg === '--rebuild') out.build = true;
    else if (arg === '--suite' && argv[i + 1]) out.suite = String(argv[++i]).toUpperCase();
    else if (arg === '--preset' && argv[i + 1]) out.preset = String(argv[++i]).trim();
    else if (arg === '--duration' && argv[i + 1]) out.durationMs = Number(argv[++i]);
    else if (arg === '--timeout' && argv[i + 1]) out.timeoutMs = Number(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) out.reportPath = path.resolve(argv[++i]);
  }
  if (!Number.isFinite(out.durationMs) || out.durationMs < 2200) {
    out.durationMs = out.quick ? 4300 : 4950;
  }
  return out;
}

function resolveNodeModulesDir() {
  const local = path.join(ROOT, 'node_modules');
  if (existsSync(local)) return local;
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    const shared = path.resolve(ROOT, common, '..', 'node_modules');
    if (existsSync(shared)) return shared;
  } catch {
    /* ignore */
  }
  return null;
}

function ensureDistAssets({ forceBuild = false, log }) {
  const distDir = path.join(ROOT, 'dist');
  const assetsDir = path.join(distDir, 'assets');
  const findHarnessChunk = () => {
    if (!existsSync(assetsDir)) return null;
    return (
      readdirSync(assetsDir).find(
        (f) => f.startsWith('webrtcVirtualCallHarness-') && f.endsWith('.js'),
      ) ?? null
    );
  };

  let harnessChunk = forceBuild ? null : findHarnessChunk();
  if (!harnessChunk || !existsSync(path.join(distDir, 'index.html'))) {
    const nm = resolveNodeModulesDir() ?? path.join(ROOT, 'node_modules');
    const viteBin = path.join(nm, 'vite', 'bin', 'vite.js');
    if (!existsSync(viteBin)) {
      throw new Error('dist/ missing and vite binary not found under node_modules');
    }
    log('▸ Building dist/ with Vite...');
    const res = spawnSync(process.execPath, [viteBin, 'build', '--logLevel', 'error'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`vite build failed:\n${(res.stderr || res.stdout || '').slice(-800)}`);
    }
    harnessChunk = findHarnessChunk();
  }
  if (!harnessChunk) {
    throw new Error('Missing compiled dist/assets/webrtcVirtualCallHarness-*.js');
  }
  return { distDir, harnessChunk };
}

/**
 * Compiles the native macOS Swift `WKWebView` runner with zero autoplay gesture blocking,
 * background timer throttling disabled, App Nap disabled, and localhost ICE filtering disabled.
 */
export function ensureSwiftWkWebViewRunner() {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/swiftc')) return null;
  const binPath = path.join(os.tmpdir(), 'nt98-xengine-wkwebview-runner-v3');
  if (existsSync(binPath)) return binPath;
  const srcPath = `${binPath}.swift`;
  const swiftSrc = `
import AppKit
import WebKit
import ObjectiveC

func disableWk60FpsCap(_ prefs: WKPreferences) {
  let setSel = Selector(("_setEnabled:forFeature:"))
  guard prefs.responds(to: setSel),
        let setImp = prefs.method(for: setSel) else { return }
  typealias SetFn = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
  let setFn = unsafeBitCast(setImp, to: SetFn.self)
  for listSelName in ["_features", "_experimentalFeatures"] {
    let listSel = Selector((listSelName))
    guard WKPreferences.responds(to: listSel),
          let arr = (WKPreferences.self as AnyObject).perform(listSel)?.takeUnretainedValue() as? [NSObject] else { continue }
    for f in arr {
      if let k = f.value(forKey: "key") as? String, k == "PreferPageRenderingUpdatesNear60FPSEnabled" {
        setFn(prefs, setSel, false, f)
      }
    }
  }
}

func sendTrustedGesture(_ wv: WKWebView) {
  guard let win = wv.window else { return }
  let pt = NSPoint(x: 8, y: 8)
  let t = ProcessInfo.processInfo.systemUptime
  if let down = NSEvent.mouseEvent(with: .leftMouseDown, location: pt, modifierFlags: [], timestamp: t, windowNumber: win.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1.0),
     let up = NSEvent.mouseEvent(with: .leftMouseUp, location: pt, modifierFlags: [], timestamp: t + 0.01, windowNumber: win.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0.0) {
    wv.mouseDown(with: down)
    wv.mouseUp(with: up)
  }
}

func setWkBoolPref(_ prefs: WKPreferences, _ key: String, _ setterName: String, _ val: Bool) {
  if prefs.responds(to: Selector(setterName)) {
    prefs.setValue(val, forKey: key)
  }
}

class XEngineMediaDelegate: NSObject, WKUIDelegate, WKNavigationDelegate {
  @available(macOS 12.0, *)
  func webView(
    _ webView: WKWebView,
    requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    decisionHandler(.grant)
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    sendTrustedGesture(webView)
  }
}

let activity = ProcessInfo.processInfo.beginActivity(
  options: [.userInitiated, .latencyCritical],
  reason: "NT98 Cross-Engine High-Motion Streaming Verification"
)
_ = activity
let urlStr = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "about:blank"
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let cfg = WKWebViewConfiguration()
cfg.websiteDataStore = .nonPersistent()
cfg.mediaTypesRequiringUserActionForPlayback = []
cfg.preferences.setValue(false, forKey: "hiddenPageDOMTimerThrottlingEnabled")
cfg.preferences.setValue(false, forKey: "hiddenPageDOMTimerThrottlingAutoIncreases")
cfg.preferences.setValue(false, forKey: "pageVisibilityBasedProcessSuppressionEnabled")
disableWk60FpsCap(cfg.preferences)
setWkBoolPref(cfg.preferences, "iceCandidateFilteringEnabled", "setIceCandidateFilteringEnabled:", false)

let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 1440, height: 900), configuration: cfg)
let del = XEngineMediaDelegate()
wv.uiDelegate = del
wv.navigationDelegate = del

let win = NSWindow(
  contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
  styleMask: [.borderless],
  backing: .buffered,
  defer: false
)
win.isReleasedWhenClosed = false
win.alphaValue = 0.06
win.ignoresMouseEvents = true
win.level = .floating
win.collectionBehavior = [.canJoinAllSpaces, .ignoresCycle]
win.contentView = wv
win.orderFrontRegardless()

if let u = URL(string: urlStr) {
  wv.load(URLRequest(url: u))
}
app.run()
`;
  try {
    writeFileSync(srcPath, swiftSrc, 'utf8');
    const res = spawnSync('/usr/bin/swiftc', [srcPath, '-o', binPath], { encoding: 'utf8' });
    rmSync(srcPath, { force: true });
    return res.status === 0 && existsSync(binPath) ? binPath : null;
  } catch {
    try {
      rmSync(srcPath, { force: true });
    } catch {
      /* ignore */
    }
    return null;
  }
}

/**
 * Locates real Google Chrome / Microsoft Edge / Chromium with Hardware H.264 support
 * (prioritizing full Chrome/Edge builds over stripped headless-shell binaries).
 */
export function locateChromium() {
  if (process.env.NT98_CHROMIUM_BIN && existsSync(process.env.NT98_CHROMIUM_BIN)) {
    return process.env.NT98_CHROMIUM_BIN;
  }
  const directCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of directCandidates) {
    if (existsSync(p)) return p;
  }

  // Fallback to Playwright full Chromium (`chromium-*`) before `chromium_headless_shell-*`
  const pwBases = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const base of pwBases) {
    if (!existsSync(base)) continue;
    const dirs = readdirSync(base).sort().reverse();
    for (const d of dirs.filter((n) => n.startsWith('chromium-'))) {
      const macApp = path.join(
        base,
        d,
        'chrome-mac-arm64',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      );
      if (existsSync(macApp)) return macApp;
      const macX64App = path.join(
        base,
        d,
        'chrome-mac',
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      );
      if (existsSync(macX64App)) return macX64App;
    }
    for (const d of dirs.filter((n) => n.startsWith('chromium_headless_shell-'))) {
      for (const sub of readdirSync(path.join(base, d))) {
        const p = path.join(
          base,
          d,
          sub,
          process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell',
        );
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}

async function terminateChildProcess(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 12 && child.exitCode === null; i++) {
    await sleep(80);
  }
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    for (let i = 0; i < 8 && child.exitCode === null; i++) {
      await sleep(80);
    }
  }
}

function createCrossEngineHttpServer({ distDir, harnessChunk, onEndpointReport }) {
  const rawIndexHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
  // Dedicated xengine HTML loads the compiled production harness + WebRTC/relay chunks directly
  // without booting background UI modals/stores that could pollute telemetry or timers.
  const xengineHtml = rawIndexHtml.replace(
    /<script\s+type="module"[^>]*src="\.\/assets\/index-[^"]+\.js"[^>]*><\/script>/i,
    `<script type="module" crossorigin src="./assets/${harnessChunk}"></script>`,
  );
  const finalXengineHtml = xengineHtml.includes(harnessChunk)
    ? xengineHtml
    : rawIndexHtml.replace(
        '</body>',
        `  <script type="module" crossorigin src="./assets/${harnessChunk}"></script>\n  </body>`,
      );

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && u.pathname === '/__xengine_clock') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ serverMonoMs: performance.now() }));
      return;
    }

    if (req.method === 'POST' && u.pathname === '/__xengine_report') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        if (body.length < 512_000) body += chunk;
      });
      req.on('end', () => {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'cache-control': 'no-store',
        });
        res.end();
        try {
          const parsed = JSON.parse(body);
          const runId = u.searchParams.get('runId') ?? parsed?.runId ?? null;
          onEndpointReport(runId, parsed);
        } catch {
          /* ignore malformed JSON */
        }
      });
      return;
    }

    if ((u.pathname === '/' || u.pathname === '/index.html') && u.searchParams.get('autotest') === 'xengine') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(finalXengineHtml);
      return;
    }

    let filePath = path.join(distDir, decodeURIComponent(u.pathname));
    if (!filePath.startsWith(distDir) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
    res.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(readFileSync(filePath));
  });

  return server;
}

/**
 * Evaluates all hard pass/fail gates for a single cross-engine scenario run.
 */
export function evaluateHardGates(preset, sender, receiver) {
  const failures = [];
  if (!sender) {
    failures.push('sender report missing (timed out or crashed)');
  }
  if (!receiver) {
    failures.push('receiver report missing (timed out or crashed)');
  }
  if (!sender || !receiver) {
    return { pass: false, failures };
  }

  if (sender.error) {
    failures.push(`sender error: ${sender.error}`);
  }
  if (receiver.error) {
    failures.push(`receiver error: ${receiver.error}`);
  }

  // Gate 1: Stream tile MUST physically arrive on receiver
  if (receiver.tileArrived !== true) {
    failures.push(`receiver.tileArrived=${String(receiver.tileArrived)} (expected true)`);
  }

  // Gate 2: Exact resolution delivered on receiver (zero downscale, zero blank)
  if (receiver.deliveredWidth !== preset.w || receiver.deliveredHeight !== preset.h) {
    failures.push(
      `resolution mismatch: delivered ${receiver.deliveredWidth}x${receiver.deliveredHeight} (dom=${receiver.domVideoWidth ?? '?'}x${receiver.domVideoHeight ?? '?'}, rtp=${receiver.rtpFrameWidth ?? '?'}x${receiver.rtpFrameHeight ?? '?'}) !== requested ${preset.w}x${preset.h}`,
    );
  }

  // Gate 3: Physically rendered non-black moving frames on <video>
  if (!(Number(receiver.nonBlackFrames) >= 20)) {
    failures.push(`receiver.nonBlackFrames=${receiver.nonBlackFrames} (expected >= 20)`);
  }

  // Gate 4: Real SFrame E2EE active across WebKit Worker <-> Chromium
  if (receiver.sframeMediaEncrypted !== true || sender.sframeMediaEncrypted !== true) {
    failures.push(
      `SFrame E2EE inactive (sender=${String(sender.sframeMediaEncrypted)}, receiver=${String(receiver.sframeMediaEncrypted)})`,
    );
  }

  // Gate 5: Hardware H.264 directly (zero 3-minute watchdog stall into VP8!)
  if (!/H264/i.test(String(receiver.videoCodec ?? ''))) {
    failures.push(`receiver.videoCodec="${receiver.videoCodec}" (expected H264)`);
  }

  // Gate 6: Motion RTP decoded FPS threshold (30->26, 60->50, 120->90)
  const motionFps = Number(receiver.motionRtpRxFps ?? 0);
  if (!(motionFps >= preset.minMotionFps)) {
    failures.push(
      `receiver.motionRtpRxFps=${motionFps} < ${preset.minMotionFps} fps gate for ${preset.fps}Hz preset`,
    );
  }

  // Gate 7: Zero 250ms SDP renegotiation offer storm
  if (!(Number(sender.sdpEventCount) <= 12)) {
    failures.push(`sender.sdpEventCount=${sender.sdpEventCount} > 12 (SDP renegotiation storm detected)`);
  }

  // Gate 8: Music-grade stereo Opus audio verified cross-engine
  const sinadDb = Number(receiver.audio?.sinadDb ?? 0);
  const stereoIsoDb = Number(receiver.audio?.stereoIsolationDb ?? 0);
  if (!(sinadDb >= 35)) {
    failures.push(`receiver.audio.sinadDb=${sinadDb}dB < 35dB`);
  }
  if (!(stereoIsoDb >= 45)) {
    failures.push(`receiver.audio.stereoIsolationDb=${stereoIsoDb}dB < 45dB`);
  }

  return {
    pass: failures.length === 0,
    failures,
  };
}

function launchEngineProcess({ engine, url, wkRunnerBin, chromiumBin }) {
  if (engine === 'wkwebview') {
    const child = spawn(wkRunnerBin, [url], { stdio: 'ignore' });
    return { child, cleanup: () => {} };
  }
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'nt98-xengine-chrome-'));
  const child = spawn(
    chromiumBin,
    [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      '--window-size=1440,900',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-ipc-flooding-protection',
      '--disable-frame-rate-limit',
      '--disable-gpu-vsync',
      '--ignore-gpu-blocklist',
      '--enable-gpu-rasterization',
      '--enable-zero-copy',
      '--enable-accelerated-video-encode',
      '--enable-accelerated-video-decode',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      url,
    ],
    { stdio: 'ignore' },
  );
  return {
    child,
    cleanup: () => {
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function pad(str, len, alignRight = false) {
  const s = String(str);
  if (s.length >= len) return s.slice(0, len);
  return alignRight ? s.padStart(len, ' ') : s.padEnd(len, ' ');
}

function printSummaryTable(results, log) {
  const sep =
    '─'.repeat(4) +
    '┼' +
    '─'.repeat(24) +
    '┼' +
    '─'.repeat(19) +
    '┼' +
    '─'.repeat(13) +
    '┼' +
    '─'.repeat(7) +
    '┼' +
    '─'.repeat(11) +
    '┼' +
    '─'.repeat(9) +
    '┼' +
    '─'.repeat(9) +
    '┼' +
    '─'.repeat(17) +
    '┼' +
    '─'.repeat(7) +
    '┼' +
    '─'.repeat(8);

  log('');
  log(
    `${pad('#', 4)}│${pad(' Direction', 24)}│${pad(' Preset', 19)}│${pad(' Delivered', 13)}│${pad(' Codec', 7)}│${pad(' MotionFPS', 11)}│${pad(' NonBlk', 9)}│${pad(' RxMbps', 9)}│${pad(' SINAD / Iso dB', 17)}│${pad(' SDP', 7)}│ Verdict`,
  );
  log(sep);

  for (const r of results) {
    const rx = r.receiver;
    const tx = r.sender;
    const deliv = rx ? `${rx.deliveredWidth}x${rx.deliveredHeight}` : '0x0';
    const codec = rx?.videoCodec ?? 'none';
    const mFps = rx ? `${Number(rx.motionRtpRxFps ?? 0).toFixed(1)}` : '0.0';
    const nonBlk = rx ? `${rx.nonBlackFrames}` : '0';
    const rxMbps = rx ? `${(Number(rx.rxVideoBitrateKbps ?? 0) / 1000).toFixed(2)}` : '0.00';
    const audioStr = rx?.audio
      ? `${Number(rx.audio.sinadDb ?? 0).toFixed(1)}/${Number(rx.audio.stereoIsolationDb ?? 0).toFixed(1)}`
      : '0.0/0.0';
    const sdpCnt = tx ? `${tx.sdpEventCount}` : '?';
    const verdict = r.pass ? ' PASS' : ' FAIL';

    log(
      `${pad(` ${r.index}`, 4)}│${pad(` ${r.shortDir}`, 24)}│${pad(` ${r.preset.label}`, 19)}│${pad(` ${deliv}`, 13)}│${pad(` ${codec}`, 7)}│${pad(mFps, 10, true)} │${pad(nonBlk, 8, true)} │${pad(rxMbps, 8, true)} │${pad(` ${audioStr}`, 17)}│${pad(sdpCnt, 6, true)} │${verdict}`,
    );
    if (!r.pass) {
      for (const f of r.failures) {
        log(`     ↳ FAIL GATE: ${f}`);
      }
    }
  }
  log(sep);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const log = (msg) => process.stdout.write(`${msg}\n`);
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();

  log('================================================================================================');
  log(' NT98 CROSS-ENGINE PHYSICAL HIGH-MOTION STREAMING VERIFICATION PROTOCOL');
  log(` Mode: ${args.quick ? 'QUICK' : 'FULL'} (${args.durationMs}ms/run: Static Hold -> Full-Screen Rocket-League Chaos)`);
  log('================================================================================================');

  const wkRunnerBin = ensureSwiftWkWebViewRunner();
  const chromiumBin = locateChromium();

  if (!wkRunnerBin) {
    log('FATAL: macOS Swift WKWebView runner unavailable (/usr/bin/swiftc on darwin required).');
    return { exitCode: 1, report: null };
  }
  if (!chromiumBin) {
    log('FATAL: Google Chrome / Chromium binary not found (set NT98_CHROMIUM_BIN).');
    return { exitCode: 1, report: null };
  }

  log(`▸ Engine 1 (macOS WKWebView): ${wkRunnerBin}`);
  log(`▸ Engine 2 (Blink/Chromium):  ${chromiumBin}`);

  const { distDir, harnessChunk } = ensureDistAssets({ forceBuild: args.build, log });
  log(`▸ Compiled harness asset:     dist/assets/${harnessChunk}`);

  const relay = createBlindRelayServer({
    port: 0,
    quiet: true,
    rateLimit: { burst: 5000, refillPerSec: 2500 },
  });
  const { url: relayUrl } = await relay.start(0, '127.0.0.1');

  const reportsByRun = new Map();
  const httpServer = createCrossEngineHttpServer({
    distDir,
    harnessChunk,
    onEndpointReport: (runId, payload) => {
      if (!runId || !payload || typeof payload !== 'object') return;
      const bucket = reportsByRun.get(runId);
      if (!bucket) return;
      if (payload.role === 'sender') bucket.sender = payload;
      else if (payload.role === 'receiver') bucket.receiver = payload;
    },
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpAddr = httpServer.address();
  const httpPort = typeof httpAddr === 'object' && httpAddr ? httpAddr.port : 0;
  const baseHttpUrl = `http://127.0.0.1:${httpPort}`;

  log(`▸ Local Blind Relay:          ${relayUrl}`);
  log(`▸ Local dist/ Collector:      ${baseHttpUrl}`);

  const suitesToRun = CROSS_ENGINE_SUITES.filter(
    (s) => args.suite === 'ALL' || args.suite === 'all' || s.suiteId === args.suite,
  );
  const presetsToRun = FIXED_STREAM_PRESETS.filter(
    (p) => !args.preset || p.id === args.preset,
  );

  const scenarios = [];
  let seq = 0;
  for (const suite of suitesToRun) {
    for (const preset of presetsToRun) {
      seq++;
      scenarios.push({ index: seq, suite, preset });
    }
  }

  const results = [];

  try {
    for (const item of scenarios) {
      const { index, suite, preset } = item;
      const runId = `xeng-${index}-${preset.id}-${randomBytes(4).toString('hex')}`;
      const wsId = `ws-${runId}`;
      const roomId = `room-${runId}`;
      const wsSecret = randomBytes(32).toString('base64url');
      const reportUrl = `${baseHttpUrl}/__xengine_report?runId=${encodeURIComponent(runId)}`;

      const bucket = { sender: null, receiver: null };
      reportsByRun.set(runId, bucket);

      const makeEndpointUrl = (role) => {
        const q = new URLSearchParams({
          autotest: 'xengine',
          role,
          runId,
          relay: relayUrl,
          wsId,
          wsSecret,
          roomId,
          width: String(preset.w),
          height: String(preset.h),
          fps: String(preset.fps),
          presetId: preset.id,
          targetBitrateBps: String(preset.targetBitrateBps),
          maxBitrateBps: String(preset.maxBitrateBps),
          durationMs: String(args.durationMs),
          reportUrl,
        });
        return `${baseHttpUrl}/?${q.toString()}`;
      };

      const receiverUrl = makeEndpointUrl('receiver');
      const senderUrl = makeEndpointUrl('sender');

      const tRun0 = Date.now();
      log(
        `\n[${index}/${scenarios.length}] ${suite.shortDir} :: ${preset.label} (${preset.id})`,
      );

      const rxProc = launchEngineProcess({
        engine: suite.receiverEngine,
        url: receiverUrl,
        wkRunnerBin,
        chromiumBin,
      });
      const txProc = launchEngineProcess({
        engine: suite.senderEngine,
        url: senderUrl,
        wkRunnerBin,
        chromiumBin,
      });

      try {
        while (
          (!bucket.sender || !bucket.receiver) &&
          Date.now() - tRun0 < args.timeoutMs
        ) {
          const txExitedEarly = !bucket.sender && txProc.child.exitCode !== null;
          const rxExitedEarly = !bucket.receiver && rxProc.child.exitCode !== null;
          if (txExitedEarly || rxExitedEarly) {
            // Grace poll 300ms in case HTTP report is in-flight right before exit
            await sleep(300);
            break;
          }
          await sleep(100);
        }
      } finally {
        await Promise.all([
          terminateChildProcess(txProc.child),
          terminateChildProcess(rxProc.child),
        ]);
        txProc.cleanup();
        rxProc.cleanup();
      }

      const gate = evaluateHardGates(preset, bucket.sender, bucket.receiver);
      const runElapsedMs = Date.now() - tRun0;
      const rx = bucket.receiver;
      const tx = bucket.sender;

      log(
        `  -> ${gate.pass ? 'PASS' : 'FAIL'} (${runElapsedMs}ms) | Rx=${rx ? `${rx.deliveredWidth}x${rx.deliveredHeight} @ ${rx.motionRtpRxFps}fps (DOM ${rx.domSampledFps}fps, nonBlack=${rx.nonBlackFrames})` : 'NONE'} | Codec=${rx?.videoCodec ?? 'none'} | SFrame=${String(rx?.sframeMediaEncrypted ?? false)} | Audio=${rx?.audio ? `${rx.audio.sinadDb}dB SINAD / ${rx.audio.stereoIsolationDb}dB iso` : 'NONE'} | SDP=${tx?.sdpEventCount ?? '?'} | G2G p50=${rx?.glassToGlassP50Ms ?? 0}ms`,
      );
      if (!gate.pass) {
        for (const f of gate.failures) {
          log(`     ✗ ${f}`);
        }
      }

      results.push({
        index,
        runId,
        suiteId: suite.suiteId,
        direction: suite.title,
        shortDir: suite.shortDir,
        senderEngine: suite.senderEngine,
        receiverEngine: suite.receiverEngine,
        preset,
        durationMs: runElapsedMs,
        pass: gate.pass,
        failures: gate.failures,
        sender: bucket.sender,
        receiver: bucket.receiver,
      });

      // Brief socket release pause before next dual-process run
      await sleep(180);
    }
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await relay.stop();
  }

  printSummaryTable(results, log);

  const passedRuns = results.filter((r) => r.pass).length;
  const failedRuns = results.length - passedRuns;
  const allPassed = results.length > 0 && failedRuns === 0;
  const totalDurationMs = Date.now() - startedAtMs;

  const fullReport = {
    protocol: 'nt98-cross-engine-physical-streaming-v1',
    ok: allPassed,
    mode: args.quick ? 'quick' : 'full',
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    totalDurationMs,
    engines: {
      wkwebview: wkRunnerBin,
      chromium: chromiumBin,
    },
    gates: {
      tileArrived: true,
      exactPresetResolution: true,
      minNonBlackFrames: 20,
      sframeMediaEncrypted: true,
      requiredVideoCodec: 'H264',
      minMotionRtpRxFpsByPresetFps: { 30: 26, 60: 50, 120: 90 },
      maxSenderSdpEvents: 12,
      minAudioSinadDb: 35,
      minAudioStereoIsolationDb: 45,
    },
    summary: {
      totalRuns: results.length,
      passedRuns,
      failedRuns,
    },
    runs: results,
  };

  mkdirSync(path.dirname(args.reportPath), { recursive: true });
  writeFileSync(args.reportPath, JSON.stringify(fullReport, null, 2), 'utf8');

  log(
    `\nVERDICT: ${allPassed ? 'PASS' : 'FAIL'} — ${passedRuns}/${results.length} cross-engine runs passed all hard gates in ${(totalDurationMs / 1000).toFixed(1)}s`,
  );
  log(`JSON Report: ${args.reportPath}`);

  return {
    exitCode: allPassed ? 0 : 1,
    report: fullReport,
  };
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().then(
    ({ exitCode }) => {
      process.exitCode = exitCode;
      setTimeout(() => process.exit(exitCode), 150).unref();
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
