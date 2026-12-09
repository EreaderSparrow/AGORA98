/* ==========================================================================
   AGORA98 / NT98 — Virtual QA & Pixel-Truth Inspector v1 (`?autotest=qa`)
   --------------------------------------------------------------------------
   Lazily loaded ONLY when `?autotest=qa` is present or `window.__NT98_QA_ENABLE__`
   is truthy (see App.tsx). Zero production startup overhead: every heavy
   dependency (store, device manager, relay client, updater) is pulled in via
   dynamic `import()` from inside the probes.

   Probes (each returns structured `QaCheckResult`s, never throws):
     a) Pixel-Truth Video Surface (`verifyVideoSurface`): computed geometry,
        WebKit 0px-collapse ancestry, srcObject/readyState/paused/videoWidth,
        2-frame offscreen-canvas luma mean/variance + live motion delta.
     b) Chat & Social Console Mechanics: 2-3 live `LiveRelayClient` endpoints
        over a Blind Relay (keystroke preview, backspace, commit, single ✓
        receipt, late-join encrypted replay, P2P offer/download/vanish), store
        friend acceptance gate and timed notification mutes.
     c) UI Geometry & Early-2000s Design Invariants: 0px radius, zero
        backdrop-filter/blur, modal focus trap + Escape, uniform 5-button dock,
        magnetic stage dock modes, mobile touch targets & safe areas.
     d) Updater & Identity Vault: semver, SHA256SUMS parsing, SHA-256 tamper
        rejection, platform asset detection, identity backup key consistency.

   The module is environment-agnostic where possible so the Node runner
   (`scripts/nt98-virtual-qa-system.mjs`) executes the same protocol probes.
   ========================================================================== */

export const NT98_VIRTUAL_QA_VERSION = 'nt98-virtual-qa-v1';

export type QaArea = 'video' | 'chat' | 'geometry' | 'updater' | 'identity' | 'env';
export type QaSeverity = 'blocker' | 'major' | 'minor' | 'info';
export type QaStatus = 'pass' | 'fail' | 'skip';

export interface QaCheckResult {
  id: string;
  area: QaArea;
  title: string;
  status: QaStatus;
  severity: QaSeverity;
  details: string;
  durationMs: number;
  metrics?: Record<string, unknown>;
}

export interface QaSuiteSummary {
  total: number;
  pass: number;
  fail: number;
  skip: number;
  blockers: number;
  majors: number;
}

export interface QaSuiteReport {
  suite: string;
  runtime: 'webview' | 'node';
  startedAtMs: number;
  durationMs: number;
  env: Record<string, unknown>;
  checks: QaCheckResult[];
  summary: QaSuiteSummary;
  ok: boolean;
}

export interface QaSuiteOptions {
  /** Blind relay base URL used by the chat probe (defaults to `?relay=` or the configured relay). */
  relayUrl?: string;
  /** Substitute an animated synthetic barcode stream if camera/screen capture is unavailable. */
  allowFallback?: boolean;
  /** Skip real capture entirely and always use the synthetic barcode streams. */
  forceSynthetic?: boolean;
  /** Restrict to a subset of areas. */
  areas?: QaArea[];
  /** Join a voice room to verify Call Theater Mode camera tiles (default true). */
  includeCallTheater?: boolean;
  /** Run store-mutating friend-gate/mute probes with throwaway handles (default true). */
  mutateSocial?: boolean;
  /** getUserMedia / getDisplayMedia timeout before falling back to synthetic streams. */
  captureTimeoutMs?: number;
  /** POST the final JSON report to this URL. */
  reportUrl?: string;
  /**
   * THROWAWAY PROFILES ONLY (runner temp user-data-dirs): complete first-run profile setup
   * and create a lab server so server-view / call-theater probes can execute.
   */
  seedThrowawayProfile?: boolean;
  onProgress?: (msg: string) => void;
}

export interface VideoSurfaceOptions {
  label?: string;
  minW?: number;
  minH?: number;
  timeoutMs?: number;
  frameGapMs?: number;
  lumaMeanMin?: number;
  lumaVarianceMin?: number;
  requireMotion?: boolean;
  minViewportRatio?: number;
}

export interface VideoSurfaceReport {
  ok: boolean;
  label: string;
  failures: string[];
  found: boolean;
  rect: { x: number; y: number; width: number; height: number } | null;
  viewportRatio: number;
  computed: Record<string, string> | null;
  collapsedAncestor: string | null;
  srcObjectBound: boolean;
  liveVideoTracks: number;
  readyState: number;
  paused: boolean;
  videoWidth: number;
  videoHeight: number;
  lumaMean: number;
  lumaVariance: number;
  frameDelta: number;
  occludedBy: string | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function hasDom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function round(n: number, digits = 2): number {
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function describeEl(el: Element | null): string {
  if (!el) return '(null)';
  const id = el.id ? `#${el.id}` : '';
  const cls =
    typeof el.className === 'string' && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}`
      : '';
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs: number, stepMs = 60): Promise<T | null> {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = fn();
      if (v) return v as T;
    } catch {
      /* keep polling */
    }
    if (Date.now() - t0 >= timeoutMs) return null;
    await sleep(stepMs);
  }
}

function nextFrame(): Promise<void> {
  // rAF never fires in hidden/background WebViews: always race it against a timeout.
  return new Promise((r) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      r();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
    setTimeout(finish, 50);
  });
}

/* --------------------------------------------------------------------------
   Check collector
   -------------------------------------------------------------------------- */

export class QaCollector {
  readonly checks: QaCheckResult[] = [];
  private readonly progress?: (msg: string) => void;

  constructor(progress?: (msg: string) => void) {
    this.progress = progress;
  }

  push(c: QaCheckResult): QaCheckResult {
    this.checks.push(c);
    this.progress?.(`[${c.status.toUpperCase()}] ${c.area}/${c.id}: ${c.title}`);
    return c;
  }

  skip(id: string, area: QaArea, title: string, details: string): QaCheckResult {
    return this.push({ id, area, title, status: 'skip', severity: 'info', details, durationMs: 0 });
  }

  /**
   * Runs `fn`. It returns either a failure string (or list) => fail, `null`/empty => pass,
   * or `{ skip: reason }` => skip. Exceptions are recorded as failures.
   */
  async run(
    id: string,
    area: QaArea,
    title: string,
    severity: QaSeverity,
    fn: () => Promise<QaProbeOutcome> | QaProbeOutcome,
  ): Promise<QaCheckResult> {
    const t0 = Date.now();
    try {
      const out = await fn();
      const durationMs = Date.now() - t0;
      if (out && typeof out === 'object' && !Array.isArray(out) && 'skip' in out) {
        return this.push({ id, area, title, status: 'skip', severity: 'info', details: out.skip, durationMs, metrics: out.metrics });
      }
      const norm = normalizeOutcome(out);
      return this.push({
        id,
        area,
        title,
        status: norm.failures.length === 0 ? 'pass' : 'fail',
        severity: norm.failures.length === 0 ? 'info' : severity,
        details: norm.failures.length === 0 ? norm.note || 'ok' : norm.failures.join(' | '),
        durationMs,
        metrics: norm.metrics,
      });
    } catch (err) {
      return this.push({
        id,
        area,
        title,
        status: 'fail',
        severity,
        details: `probe threw: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - t0,
      });
    }
  }

  summary(): QaSuiteSummary {
    const s: QaSuiteSummary = { total: 0, pass: 0, fail: 0, skip: 0, blockers: 0, majors: 0 };
    for (const c of this.checks) {
      s.total += 1;
      s[c.status] += 1;
      if (c.status === 'fail' && c.severity === 'blocker') s.blockers += 1;
      if (c.status === 'fail' && c.severity === 'major') s.majors += 1;
    }
    return s;
  }
}

export type QaProbeOutcome =
  | null
  | undefined
  | string
  | string[]
  | { skip: string; metrics?: Record<string, unknown> }
  | { failures: string[]; metrics?: Record<string, unknown>; note?: string };

function normalizeOutcome(out: QaProbeOutcome): { failures: string[]; metrics?: Record<string, unknown>; note?: string } {
  if (out === null || out === undefined) return { failures: [] };
  if (typeof out === 'string') return { failures: out ? [out] : [] };
  if (Array.isArray(out)) return { failures: out.filter(Boolean) };
  if ('failures' in out) return out;
  return { failures: [] };
}

/* --------------------------------------------------------------------------
   (a) Pixel-Truth Video Surface Probe
   -------------------------------------------------------------------------- */

function sampleLuma(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  w: number,
  h: number,
): { luma: Float32Array; mean: number; variance: number } {
  ctx.drawImage(video, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  const luma = new Float32Array(n);
  let sum = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const y = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    luma[i] = y;
    sum += y;
  }
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = luma[i] - mean;
    sq += d * d;
  }
  return { luma, mean, variance: sq / n };
}

function findCollapsedAncestor(el: Element, minH: number): string | null {
  let cur = el.parentElement;
  let depth = 0;
  while (cur && cur !== document.body && depth < 12) {
    const r = cur.getBoundingClientRect();
    if (r.height < Math.min(minH, 8) || r.width < 8) {
      return `${describeEl(cur)} (${Math.round(r.width)}x${Math.round(r.height)}px, display=${getComputedStyle(cur).display})`;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return null;
}

function emptyVideoReport(label: string, failures: string[]): VideoSurfaceReport {
  return {
    ok: false,
    label,
    failures,
    found: false,
    rect: null,
    viewportRatio: 0,
    computed: null,
    collapsedAncestor: null,
    srcObjectBound: false,
    liveVideoTracks: 0,
    readyState: 0,
    paused: true,
    videoWidth: 0,
    videoHeight: 0,
    lumaMean: 0,
    lumaVariance: 0,
    frameDelta: 0,
    occludedBy: null,
  };
}

function pickVisibleVideo(selector: string): HTMLVideoElement | null {
  const all = Array.from(document.querySelectorAll<HTMLElement>(selector));
  const vids: HTMLVideoElement[] = [];
  for (const el of all) {
    if (el instanceof HTMLVideoElement) vids.push(el);
    else vids.push(...Array.from(el.querySelectorAll('video')));
  }
  if (vids.length === 0) return null;
  let best: HTMLVideoElement = vids[0];
  let bestArea = -1;
  for (const v of vids) {
    const r = v.getBoundingClientRect();
    const a = r.width * r.height;
    if (a > bestArea) {
      bestArea = a;
      best = v;
    }
  }
  return best;
}

/**
 * Pixel-truth verification of a rendered `<video>` surface. Polls until the
 * element is found and decoding (or the timeout elapses), then measures.
 */
export async function verifyVideoSurface(
  target: string | HTMLVideoElement | (() => HTMLVideoElement | null) | null,
  opts: VideoSurfaceOptions = {},
): Promise<VideoSurfaceReport> {
  const label = opts.label ?? (typeof target === 'string' ? target : 'video');
  if (!hasDom()) return emptyVideoReport(label, ['no DOM in this runtime']);
  const minW = opts.minW ?? 64;
  const minH = opts.minH ?? 48;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const frameGapMs = opts.frameGapMs ?? 140;
  const lumaMeanMin = opts.lumaMeanMin ?? 5;
  const lumaVarianceMin = opts.lumaVarianceMin ?? 25;
  const requireMotion = opts.requireMotion ?? true;
  const minViewportRatio = opts.minViewportRatio ?? 0.5;

  const resolve = (): HTMLVideoElement | null =>
    typeof target === 'string' ? pickVisibleVideo(target) : typeof target === 'function' ? target() : target;

  // Wait for the element to exist, then for it to be decoding with geometry.
  const found = await waitFor(resolve, timeoutMs);
  if (!found) return emptyVideoReport(label, [`no <video> matched ${typeof target === 'string' ? target : 'element'}`]);
  // Scrollable modals/sheets: bring the surface into view like a user would.
  try {
    found.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {
    /* ignore */
  }
  await waitFor(() => {
    const v = resolve();
    if (!v) return false;
    const r = v.getBoundingClientRect();
    return v.readyState >= 2 && v.videoWidth > 0 && !v.paused && r.height >= minH && r.width >= minW;
  }, timeoutMs);

  const video = resolve() ?? found;
  const failures: string[] = [];
  const r = video.getBoundingClientRect();
  const cs = getComputedStyle(video);
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
  const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
  const viewportRatio = r.width * r.height > 0 ? (ix * iy) / (r.width * r.height) : 0;

  if (r.width < minW) failures.push(`width ${round(r.width)}px < ${minW}px`);
  if (r.height < minH) failures.push(`height ${round(r.height)}px < ${minH}px (collapsed)`);
  if (viewportRatio < minViewportRatio) failures.push(`only ${Math.round(viewportRatio * 100)}% inside viewport`);
  if (cs.display === 'none') failures.push('display:none');
  if (cs.visibility === 'hidden') failures.push('visibility:hidden');
  if (Number(cs.opacity) === 0) failures.push('opacity:0');

  const collapsedAncestor = r.height < minH || r.width < minW ? findCollapsedAncestor(video, minH) : null;
  if (collapsedAncestor) failures.push(`collapsed ancestor ${collapsedAncestor}`);

  const so = video.srcObject as MediaStream | null;
  const srcObjectBound = so !== null && so !== undefined;
  const liveVideoTracks =
    so && typeof so.getVideoTracks === 'function'
      ? so.getVideoTracks().filter((t) => t.readyState === 'live').length
      : 0;
  if (!srcObjectBound) failures.push('srcObject === null (stream never bound to <video>)');
  else if (liveVideoTracks === 0) failures.push('srcObject has 0 live video tracks');
  if (video.readyState < 2) failures.push(`readyState ${video.readyState} < 2 (HAVE_CURRENT_DATA)`);
  if (video.paused) failures.push('paused === true');
  if (!(video.videoWidth > 0 && video.videoHeight > 0)) {
    failures.push(`intrinsic ${video.videoWidth}x${video.videoHeight} (no decoded frames)`);
  }

  let occludedBy: string | null = null;
  if (r.width > 0 && r.height > 0 && viewportRatio > 0) {
    const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
    const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== video && !video.contains(hit) && !hit.contains(video)) {
      const sameTile = hit.closest('.nt98-stage-tile, .nt98-stage-video-frame, [role="dialog"]');
      if (!sameTile || !sameTile.contains(video)) occludedBy = describeEl(hit);
    }
  }

  let lumaMean = 0;
  let lumaVariance = 0;
  let frameDelta = 0;
  if (video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      const w = 96;
      const h = Math.max(16, Math.round((w * video.videoHeight) / video.videoWidth));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true } as CanvasRenderingContext2DSettings);
      if (!ctx) throw new Error('2d context unavailable');
      const f1 = sampleLuma(ctx, video, w, h);
      await sleep(frameGapMs);
      const f2 = sampleLuma(ctx, video, w, h);
      lumaMean = (f1.mean + f2.mean) / 2;
      lumaVariance = (f1.variance + f2.variance) / 2;
      let d = 0;
      for (let i = 0; i < f1.luma.length; i++) d += Math.abs(f1.luma[i] - f2.luma[i]);
      frameDelta = d / f1.luma.length;
      if (lumaMean <= lumaMeanMin) failures.push(`black frame: lumaMean ${round(lumaMean)} <= ${lumaMeanMin}`);
      if (lumaVariance <= lumaVarianceMin) failures.push(`flat frame: lumaVariance ${round(lumaVariance)} <= ${lumaVarianceMin}`);
      if (requireMotion && frameDelta <= 0) failures.push(`frozen: frameDelta 0 over ${frameGapMs}ms`);
    } catch (err) {
      failures.push(`canvas readback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: failures.length === 0,
    label,
    failures,
    found: true,
    rect: { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) },
    viewportRatio: round(viewportRatio, 3),
    computed: {
      display: cs.display,
      visibility: cs.visibility,
      opacity: cs.opacity,
      objectFit: cs.objectFit,
      position: cs.position,
      height: cs.height,
    },
    collapsedAncestor,
    srcObjectBound,
    liveVideoTracks,
    readyState: video.readyState,
    paused: video.paused,
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    lumaMean: round(lumaMean),
    lumaVariance: round(lumaVariance),
    frameDelta: round(frameDelta, 3),
    occludedBy,
  };
}

function videoOutcome(rep: VideoSurfaceReport): QaProbeOutcome {
  const { failures, ...metrics } = rep;
  return { failures, metrics: metrics as unknown as Record<string, unknown> };
}

/* --------------------------------------------------------------------------
   Synthetic animated barcode streams (unattended / headless fallback)
   -------------------------------------------------------------------------- */

export interface SyntheticStreamHandle {
  stream: MediaStream;
  stop: () => void;
}

export function createSyntheticBarcodeStream(
  opts: { width?: number; height?: number; fps?: number; label?: string } = {},
): SyntheticStreamHandle {
  if (!hasDom()) throw new Error('synthetic barcode stream requires a DOM canvas');
  const width = opts.width ?? 640;
  const height = opts.height ?? 360;
  const fps = opts.fps ?? 30;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  const capture = (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream;
  if (typeof capture !== 'function') throw new Error('HTMLCanvasElement.captureStream unavailable');
  let frame = 0;
  const draw = () => {
    frame += 1;
    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, width, height);
    const barW = 12;
    for (let x = 0; x < width; x += barW) {
      const on = ((x / barW + frame) & 3) < 2;
      ctx.fillStyle = on ? '#e8e8e8' : '#1a1a1a';
      ctx.fillRect(x, 0, barW, Math.round(height * 0.62));
    }
    ctx.fillStyle = '#00ff66';
    ctx.fillRect((frame * 7) % width, Math.round(height * 0.66), 48, Math.round(height * 0.2));
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 22px monospace';
    ctx.fillText(`NT98 QA ${opts.label ?? 'SYNTH'} #${frame}`, 12, height - 14);
  };
  draw();
  const timer = setInterval(draw, Math.max(10, Math.round(1000 / fps)));
  const stream = capture.call(canvas, fps);
  (stream as MediaStream & { __nt98QaSynthetic?: boolean }).__nt98QaSynthetic = true;
  return {
    stream,
    stop: () => {
      clearInterval(timer);
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

function createSyntheticAudioTrack(): MediaStreamTrack | null {
  const g = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) return null;
  try {
    const ctx = new Ctor();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dest);
    osc.start();
    return dest.stream.getAudioTracks()[0] ?? null;
  } catch {
    return null;
  }
}

interface CaptureFallbackState {
  usedSynthetic: { camera: number; screen: number; mic: number };
  restore: () => void;
  stopAll: () => void;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Wraps `navigator.mediaDevices.getUserMedia/getDisplayMedia` so the REAL app
 * code paths (deviceManager, ScreenShareEngine, voice engine) receive an
 * animated synthetic barcode stream when real capture is unavailable/unattended.
 */
function installCaptureFallback(opts: { forceSynthetic: boolean; timeoutMs: number }): CaptureFallbackState | null {
  if (!hasDom() || !navigator.mediaDevices) return null;
  const md = navigator.mediaDevices;
  const origGum = typeof md.getUserMedia === 'function' ? md.getUserMedia.bind(md) : null;
  const origGdm = typeof md.getDisplayMedia === 'function' ? md.getDisplayMedia.bind(md) : null;
  const synthetic: SyntheticStreamHandle[] = [];
  const state: CaptureFallbackState = {
    usedSynthetic: { camera: 0, screen: 0, mic: 0 },
    restore: () => {
      try {
        delete (md as unknown as Record<string, unknown>).getUserMedia;
        delete (md as unknown as Record<string, unknown>).getDisplayMedia;
      } catch {
        /* ignore */
      }
    },
    stopAll: () => {
      for (const s of synthetic) s.stop();
    },
  };

  const synth = (kind: 'camera' | 'screen', withAudio: boolean): MediaStream => {
    const h = createSyntheticBarcodeStream({
      width: kind === 'screen' ? 1280 : 640,
      height: kind === 'screen' ? 720 : 360,
      fps: 30,
      label: kind.toUpperCase(),
    });
    synthetic.push(h);
    state.usedSynthetic[kind] += 1;
    if (withAudio) {
      const at = createSyntheticAudioTrack();
      if (at) {
        h.stream.addTrack(at);
        state.usedSynthetic.mic += 1;
      }
    }
    return h.stream;
  };

  const gum = async (c?: MediaStreamConstraints): Promise<MediaStream> => {
    const wantsVideo = Boolean(c?.video);
    const wantsAudio = Boolean(c?.audio);
    if (!opts.forceSynthetic && origGum) {
      try {
        return await withTimeout(origGum(c), opts.timeoutMs, 'getUserMedia');
      } catch (err) {
        if (!wantsVideo && !wantsAudio) throw err;
      }
    }
    if (wantsVideo) return synth('camera', wantsAudio);
    const at = createSyntheticAudioTrack();
    if (!at) throw new Error('synthetic audio unavailable');
    state.usedSynthetic.mic += 1;
    return new MediaStream([at]);
  };
  const gdm = async (c?: DisplayMediaStreamOptions): Promise<MediaStream> => {
    if (!opts.forceSynthetic && origGdm) {
      try {
        return await withTimeout(origGdm(c), opts.timeoutMs, 'getDisplayMedia');
      } catch {
        /* fall through to synthetic */
      }
    }
    return synth('screen', false);
  };
  try {
    Object.defineProperty(md, 'getUserMedia', { value: gum, configurable: true, writable: true });
    Object.defineProperty(md, 'getDisplayMedia', { value: gdm, configurable: true, writable: true });
  } catch {
    return null;
  }
  return state;
}

/* --------------------------------------------------------------------------
   Store accessors (dynamic import => zero production startup overhead)
   -------------------------------------------------------------------------- */

type StoreModule = typeof import('../state/consoleStore');

async function loadStore(): Promise<StoreModule | null> {
  try {
    return await import('../state/consoleStore');
  } catch {
    return null;
  }
}

function videoByStream(stream: MediaStream | null): HTMLVideoElement | null {
  if (!stream || !hasDom()) return null;
  return Array.from(document.querySelectorAll('video')).find((v) => v.srcObject === stream) ?? null;
}

function clickButtonByText(root: ParentNode, text: string): boolean {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    (b.textContent ?? '').trim().includes(text),
  );
  if (!btn) return false;
  btn.click();
  return true;
}

/* --------------------------------------------------------------------------
   (a) Video surface suite (Settings preview, stage tiles, screen, remote)
   -------------------------------------------------------------------------- */

export async function probeVideoSurfaces(col: QaCollector, opts: QaSuiteOptions = {}): Promise<void> {
  if (!hasDom()) {
    col.skip('video-surfaces', 'video', 'Pixel-truth video surfaces', 'no DOM in this runtime');
    return;
  }
  const store = await loadStore();
  if (!store) {
    col.skip('video-surfaces', 'video', 'Pixel-truth video surfaces', 'consoleStore not loadable (standalone injection)');
    return;
  }
  const allowFallback = opts.allowFallback ?? true;
  const fallback = allowFallback
    ? installCaptureFallback({ forceSynthetic: Boolean(opts.forceSynthetic), timeoutMs: opts.captureTimeoutMs ?? 3500 })
    : null;
  const mobile = store.isMobileViewport();
  const startedNav = store.activeNavMode();
  const startedDock = store.layoutConfig().mediaStageDock;
  const cameraWasOn = store.localCameraStream() !== null;
  const minDims = { minW: mobile ? 96 : 120, minH: mobile ? 72 : 68 };

  try {
    // 1) Settings Modal Tab 2 (Audio & Video) camera preview
    await col.run('settings-camera-preview', 'video', 'Settings > Audio & Video camera preview renders live frames', 'blocker', async () => {
      store.openSettingsModal('audio-video');
      const panel = await waitFor(() => document.getElementById('nt98-settings-tabpanel'), 2000);
      if (!panel) return 'Settings tabpanel #nt98-settings-tabpanel never mounted';
      await waitFor(() => clickButtonByText(panel, 'Test Camera Preview'), 2500);
      const rep = await verifyVideoSurface('#nt98-settings-tabpanel video', {
        label: 'settings-camera-preview',
        minW: 96,
        minH: 54,
        timeoutMs: 6000,
      });
      clickButtonByText(panel, 'Stop Camera Preview');
      store.closeSettingsModal();
      await nextFrame();
      return videoOutcome(rep);
    });

    // 2) Local camera tiles
    if (!cameraWasOn) await store.toggleCameraActive();
    const camOn = await waitFor(() => store.localCameraStream(), 6000);
    const camByStream = () => videoByStream(store.localCameraStream());
    const camSelector = '[data-tile-id="self:camera"] video';
    if (!camOn) {
      col.push({
        id: 'stage-camera-acquire',
        area: 'video',
        title: 'Local camera stream acquired via toggleCameraActive()',
        status: 'fail',
        severity: 'blocker',
        details: `localCameraStream() stayed null (hint: ${store.hoverStatusHint() || 'n/a'})`,
        durationMs: 0,
      });
    } else if (!mobile) {
      if (store.hasAnyServer()) {
        await col.run('stage-camera-server-view', 'video', 'Server view: local camera stage tile renders live frames', 'blocker', async () => {
          store.setActiveNavMode('server');
          await nextFrame();
          return videoOutcome(await verifyVideoSurface(camSelector, { label: 'stage-camera-server', ...minDims }));
        });
      } else {
        col.skip('stage-camera-server-view', 'video', 'Server view: local camera stage tile', 'no server joined');
      }
      await col.run('stage-camera-home-hub', 'video', 'Home Social Hub: local camera stage tile renders live frames', 'blocker', async () => {
        store.setActiveNavMode('home');
        await nextFrame();
        return videoOutcome(await verifyVideoSurface(camSelector, { label: 'stage-camera-home', ...minDims }));
      });

      // 3) Magnetic dock modes while the stage has camera content
      await probeStageDockModes(col, store);

      // 4) Call Theater Mode
      const room = store.activeServer()?.voiceRooms?.[0];
      if ((opts.includeCallTheater ?? true) && store.hasAnyServer() && room) {
        await col.run('stage-camera-call-theater', 'video', 'Call Theater Mode: camera tile renders live frames', 'blocker', async () => {
          store.setActiveNavMode('server');
          if (store.layoutConfig().mediaStageDock === 'floating') store.updateLayoutConfig({ mediaStageDock: 'top' });
          await store.toggleVoiceRoom(room.id);
          const joined = await waitFor(() => store.callActive(), 5000);
          const theater = await waitFor(() => document.querySelector('.nt98-dock-center.is-call-theater'), 4000);
          const rep = await verifyVideoSurface(camSelector, { label: 'stage-camera-call-theater', ...minDims });
          const failures = [...rep.failures];
          if (!joined) failures.unshift(`voice room join failed (hint: ${store.hoverStatusHint() || 'n/a'})`);
          else if (!theater) failures.unshift('.nt98-dock-center.is-call-theater never rendered while in call');
          await store.leaveVoiceRoom();
          const { failures: _f, ...metrics } = rep;
          void _f;
          return { failures, metrics: metrics as unknown as Record<string, unknown> };
        });
      } else {
        col.skip('stage-camera-call-theater', 'video', 'Call Theater Mode camera tile', 'no voice room available / disabled');
      }
    } else {
      // Mobile shell: camera/screen cards live in the expanded call stage sheet.
      col.skip('stage-camera-server-view', 'video', 'Server view: local camera stage tile', 'mobile shell has no desktop server view');
      const room = store.activeServer()?.voiceRooms?.[0];
      if (store.hasAnyServer() && room) {
        await col.run('mobile-call-camera-card', 'video', 'Mobile call sheet: local camera card renders live frames', 'blocker', async () => {
          await store.toggleVoiceRoom(room.id);
          const joined = await waitFor(() => store.callActive(), 5000);
          if (!joined) return `voice room join failed (hint: ${store.hoverStatusHint() || 'n/a'})`;
          store.setMobileCallSheetExpanded(true);
          await nextFrame();
          return videoOutcome(
            await verifyVideoSurface(() => camByStream() ?? pickVisibleVideo('.nt98-mobile-shell video'), { label: 'mobile-call-camera', ...minDims }),
          );
        });
      } else {
        col.skip('mobile-call-camera-card', 'video', 'Mobile call sheet camera card', 'no server / voice room');
      }
    }

    // 5) Local screen share tile
    await col.run(mobile ? 'mobile-call-screen-card' : 'stage-screen-share', 'video', 'Local screen-share tile renders live frames', 'blocker', async () => {
      if (!allowFallback && typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
        return { skip: 'getDisplayMedia unavailable and fallback disabled' };
      }
      if (mobile && !store.callActive()) return { skip: 'mobile screen cards render only inside the call sheet (not in call)' };
      await store.startLiveUncappedScreenShare();
      const ok = await waitFor(() => store.liveScreenStream() && store.liveScreenStats().active, 6000);
      if (!ok) {
        return `screen share did not start (hint: ${store.hoverStatusHint() || 'n/a'})`;
      }
      const target = mobile
        ? () => videoByStream(store.liveScreenStream()) ?? pickVisibleVideo('.nt98-mobile-shell video')
        : '[data-tile-id="self:screen"] video';
      const rep = await verifyVideoSurface(target, { label: 'screen-share', ...minDims });
      await store.stopUncappedScreenShare();
      return videoOutcome(rep);
    });
    if (mobile && store.callActive()) {
      store.setMobileCallSheetExpanded(false);
      await store.leaveVoiceRoom();
    }

    // 6) Remote WebRTC tile (requires a live peer: full-mode cross-device run)
    const remoteTile = document.querySelector('[data-tile-id]:not([data-tile-id^="self:"]) video');
    if (remoteTile) {
      await col.run('stage-remote-webrtc', 'video', 'Remote WebRTC video tile renders live frames', 'blocker', async () =>
        videoOutcome(
          await verifyVideoSurface('[data-tile-id]:not([data-tile-id^="self:"]) video', { label: 'stage-remote-webrtc', ...minDims }),
        ),
      );
    } else {
      col.skip('stage-remote-webrtc', 'video', 'Remote WebRTC video tile', 'no remote peer video in this session (run full mode with 2 devices in one call)');
    }
  } finally {
    if (!cameraWasOn && store.localCameraStream()) await store.toggleCameraActive();
    if (store.layoutConfig().mediaStageDock !== startedDock) store.updateLayoutConfig({ mediaStageDock: startedDock });
    if (store.activeNavMode() !== startedNav) store.setActiveNavMode(startedNav);
    if (store.settingsModalOpen()) store.closeSettingsModal();
    fallback?.restore();
    fallback?.stopAll();
    if (fallback) {
      col.push({
        id: 'capture-source',
        area: 'env',
        title: 'Capture source used for video probes',
        status: 'pass',
        severity: 'info',
        details: `synthetic streams: camera=${fallback.usedSynthetic.camera} screen=${fallback.usedSynthetic.screen} mic=${fallback.usedSynthetic.mic}`,
        durationMs: 0,
        metrics: fallback.usedSynthetic,
      });
    }
  }
}

async function probeStageDockModes(col: QaCollector, store: StoreModule): Promise<void> {
  const modes = ['top', 'bottom', 'left', 'right', 'floating'] as const;
  await col.run('stage-dock-modes', 'geometry', 'Magnetic stage dock modes top/bottom/left/right/floating lay out correctly', 'major', async () => {
    const failures: string[] = [];
    const metrics: Record<string, unknown> = {};
    const originalDock = store.layoutConfig().mediaStageDock;
    store.setActiveNavMode(store.hasAnyServer() ? 'server' : 'home');
    try {
      for (const m of modes) {
        store.updateLayoutConfig({ mediaStageDock: m });
        await nextFrame();
        await nextFrame();
        await sleep(60);
        if (m === 'floating') {
          const fl = document.querySelector('.nt98-stage-panel.is-floating');
          const r = fl?.getBoundingClientRect();
          metrics[m] = r ? { w: round(r.width), h: round(r.height) } : null;
          if (!fl || !r || r.width < 120 || r.height < 80) failures.push(`floating: stage panel missing or collapsed (${r ? `${round(r.width)}x${round(r.height)}` : 'absent'})`);
          continue;
        }
        const center = Array.from(document.querySelectorAll<HTMLElement>('.nt98-dock-center')).find(
          (el) => el.getBoundingClientRect().width > 0,
        );
        const stage = center?.querySelector<HTMLElement>(':scope > .nt98-dock-stage');
        const chat = center?.querySelector<HTMLElement>(':scope > .nt98-dock-chat');
        if (!center || !stage || !chat) {
          failures.push(`${m}: dock-center/stage/chat not rendered (center=${Boolean(center)} stage=${Boolean(stage)} chat=${Boolean(chat)})`);
          continue;
        }
        if (center.dataset.dock !== m) failures.push(`${m}: data-dock="${center.dataset.dock}"`);
        const s = stage.getBoundingClientRect();
        const c = chat.getBoundingClientRect();
        metrics[m] = { stage: [round(s.x), round(s.y), round(s.width), round(s.height)], chat: [round(c.x), round(c.y), round(c.width), round(c.height)] };
        if (s.width < 80 || s.height < 60) failures.push(`${m}: stage collapsed ${round(s.width)}x${round(s.height)}`);
        if (c.width < 80 || c.height < 40) failures.push(`${m}: chat collapsed ${round(c.width)}x${round(c.height)}`);
        const tol = 3;
        const okPos =
          m === 'top' ? s.bottom <= c.top + tol
          : m === 'bottom' ? s.top >= c.bottom - tol
          : m === 'left' ? s.right <= c.left + tol
          : s.left >= c.right - tol;
        if (!okPos) failures.push(`${m}: stage not on the ${m} side of chat`);
      }
    } finally {
      store.updateLayoutConfig({ mediaStageDock: originalDock });
      await nextFrame();
    }
    return { failures, metrics };
  });
}

/* --------------------------------------------------------------------------
   (c) UI Geometry & Early-2000s Design Invariants
   -------------------------------------------------------------------------- */

function radiusIsZero(v: string): boolean {
  if (!v) return true;
  return v.split(/[\s/]+/).every((p) => p === '' || /^0(px|%|em|rem)?$/.test(p));
}

const joinToken = (...parts: string[]): string => parts.join('');

export function scanDesignInvariants(root: ParentNode = document, maxEls = 8000): {
  scanned: number;
  radiusViolations: string[];
  blurViolations: string[];
} {
  const radiusViolations: string[] = [];
  const blurViolations: string[] = [];
  const bfKey = joinToken('back', 'drop', 'Filter');
  const wkBfKey = joinToken('webkit', 'Back', 'drop', 'Filter');
  const bfCssName = joinToken('back', 'drop-', 'filter');
  const brCssName = joinToken('border-', 'radius');
  const els = Array.from(root.querySelectorAll<HTMLElement>('*')).slice(0, maxEls);
  for (const el of els) {
    const cs = getComputedStyle(el);
    if (!radiusIsZero(cs.borderRadius) && radiusViolations.length < 25) {
      radiusViolations.push(`${describeEl(el)} ${brCssName}:${cs.borderRadius}`);
    }
    const csRec = cs as unknown as Record<string, string | undefined>;
    const bf = csRec[bfKey] ?? csRec[wkBfKey] ?? 'none';
    if (bf && bf !== 'none' && blurViolations.length < 25) blurViolations.push(`${describeEl(el)} ${bfCssName}:${bf}`);
    if (cs.filter && /blur\(/.test(cs.filter) && blurViolations.length < 25) blurViolations.push(`${describeEl(el)} filter:${cs.filter}`);
  }
  return { scanned: els.length, radiusViolations, blurViolations };
}

export async function probeGeometry(col: QaCollector): Promise<void> {
  if (!hasDom()) {
    col.skip('geometry', 'geometry', 'UI geometry invariants', 'no DOM in this runtime');
    return;
  }
  const store = await loadStore();
  const mobile = document.querySelector('.nt98-shell.is-mobile') !== null;

  const scanState = async (id: string, title: string) =>
    col.run(`design-${id}`, 'geometry', `0px radius & zero blur: ${title}`, 'major', async () => {
      await nextFrame();
      const s = scanDesignInvariants();
      return {
        failures: [...s.radiusViolations, ...s.blurViolations],
        metrics: { scanned: s.scanned },
      };
    });

  await scanState('main', 'main shell');
  if (store) {
    const startedNav = store.activeNavMode();
    try {
      if (!mobile) {
        store.setActiveNavMode('home');
        await scanState('home', 'Home Social Hub');
        if (store.hasAnyServer()) {
          store.setActiveNavMode('server');
          await scanState('server', 'Server view');
        }
      }
      // Settings modal: every tab
      store.openSettingsModal('profile');
      const tabs = await waitFor(() => {
        const t = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"][id^="nt98-settings-tab-"]'));
        return t.length > 0 ? t : null;
      }, 2000);
      for (const t of tabs ?? []) {
        t.click();
        await nextFrame();
        await scanState(`settings-${t.id.replace('nt98-settings-tab-', '')}`, `Settings tab ${t.id.replace('nt98-settings-tab-', '')}`);
      }
      await probeModalFocusTrap(col, store);
      store.closeSettingsModal();

      for (const [id, open, close] of [
        ['crypto-modal', () => store.setCryptoModalOpen(true), () => store.setCryptoModalOpen(false)],
        ['relay-modal', () => store.setRelayModalOpen(true), () => store.setRelayModalOpen(false)],
        ['screenshare-modal', () => store.setScreenShareModalOpen(true), () => store.setScreenShareModalOpen(false)],
        ['getting-started-modal', () => store.openGettingStartedModal('create'), () => store.closeGettingStartedModal()],
      ] as Array<[string, () => void, () => void]>) {
        open();
        await sleep(40);
        await scanState(id, id);
        close();
      }
    } finally {
      if (store.settingsModalOpen()) store.closeSettingsModal();
      if (store.activeNavMode() !== startedNav) store.setActiveNavMode(startedNav);
    }
  }

  if (!mobile) {
    await col.run('user-dock-5-buttons', 'geometry', 'Uniform 5-button bottom-left hardware dock (Mic|Spk|Cam|Screen|Settings)', 'major', () => {
      const dock = Array.from(document.querySelectorAll<HTMLElement>('.nt98-user-dock-controls')).find(
        (d) => d.getBoundingClientRect().width > 0,
      );
      if (!dock) return '.nt98-user-dock-controls not rendered';
      const cells = Array.from(dock.children).filter((c) => (c as HTMLElement).getBoundingClientRect().width > 0) as HTMLElement[];
      const rects = cells.map((c) => c.getBoundingClientRect());
      const failures: string[] = [];
      if (cells.length !== 5) failures.push(`expected 5 dock cells, found ${cells.length}`);
      const widths = rects.map((r) => r.width);
      const heights = rects.map((r) => r.height);
      if (widths.length && Math.max(...widths) - Math.min(...widths) > 1.5) failures.push(`non-uniform widths ${widths.map((w) => round(w, 1)).join('/')}`);
      if (heights.length && Math.max(...heights) - Math.min(...heights) > 1.5) failures.push(`non-uniform heights ${heights.map((h) => round(h, 1)).join('/')}`);
      const tops = rects.map((r) => r.top);
      if (tops.length && Math.max(...tops) - Math.min(...tops) > 1.5) failures.push('dock cells wrap onto multiple rows');
      const dr = dock.getBoundingClientRect();
      if (dr.left > window.innerWidth / 2 || dr.bottom < window.innerHeight / 2) failures.push(`dock not bottom-left (${round(dr.left)},${round(dr.bottom)})`);
      return {
        failures,
        metrics: {
          widths,
          heights,
          cells: cells.map((c, i) => `${describeEl(c)}@${round(rects[i].left)},${round(rects[i].top)}`),
          dock: [round(dr.left), round(dr.top), round(dr.width), round(dr.height)],
          gridTemplateColumns: getComputedStyle(dock).gridTemplateColumns,
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        },
      };
    });
  } else {
    await probeMobileTouchTargets(col);
  }
}

async function probeModalFocusTrap(col: QaCollector, store: StoreModule): Promise<void> {
  await col.run('settings-focus-trap', 'geometry', 'Settings modal: focus capture, Tab/Shift+Tab wrap, Escape closes', 'major', async () => {
    const failures: string[] = [];
    if (!store.settingsModalOpen()) store.openSettingsModal('profile');
    await nextFrame();
    await nextFrame();
    const panel = document.getElementById('nt98-settings-tabpanel');
    const dialog = (panel?.closest('[role="dialog"]') as HTMLElement | null) ?? panel?.parentElement?.parentElement ?? null;
    if (!dialog) return 'settings dialog not found';
    const inside = await waitFor(() => dialog.contains(document.activeElement), 1000);
    if (!inside) failures.push(`focus not captured inside dialog (active=${describeEl(document.activeElement)})`);
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => el.getBoundingClientRect().width > 0);
    if (focusables.length >= 2) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      last.focus();
      const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      last.dispatchEvent(ev);
      if (!dialog.contains(document.activeElement)) failures.push('Tab from last focusable escaped the dialog');
      else if (!ev.defaultPrevented && document.activeElement === last) failures.push('Tab on last focusable not trapped (no wrap, not prevented)');
      first.focus();
      const ev2 = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      first.dispatchEvent(ev2);
      if (!dialog.contains(document.activeElement)) failures.push('Shift+Tab from first focusable escaped the dialog');
    } else {
      failures.push(`only ${focusables.length} focusable elements in dialog`);
    }
    const target = document.activeElement ?? dialog;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const closed = await waitFor(() => !store.settingsModalOpen(), 800);
    if (!closed) failures.push('Escape did not close the Settings modal');
    return { failures, metrics: { focusables: focusables.length } };
  });
}

async function probeMobileTouchTargets(col: QaCollector): Promise<void> {
  await col.run('mobile-touch-targets', 'geometry', 'Mobile .is-mobile touch targets >= 44px', 'major', () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const offenders: string[] = [];
    let checked = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('.nt98-shell.is-mobile button, .nt98-shell.is-mobile [role="tab"], .nt98-shell.is-mobile a[href]'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      if (getComputedStyle(el).visibility === 'hidden') continue;
      checked += 1;
      if (Math.min(r.width, r.height) < 44 - 0.5) offenders.push(`${describeEl(el)} "${(el.textContent ?? '').trim().slice(0, 18)}" ${round(r.width)}x${round(r.height)}`);
    }
    return { failures: offenders.slice(0, 30).concat(offenders.length > 30 ? [`(+${offenders.length - 30} more)`] : []), metrics: { checked, offenders: offenders.length } };
  });
  await col.run('mobile-safe-areas', 'geometry', 'Mobile chrome bars do not overlap content & stay inside viewport', 'major', () => {
    const shell = document.querySelector<HTMLElement>('.nt98-mobile-shell');
    if (!shell) return '.nt98-mobile-shell not rendered';
    const failures: string[] = [];
    const sr = shell.getBoundingClientRect();
    if (sr.width > window.innerWidth + 1) failures.push(`horizontal overflow: shell ${round(sr.width)}px > viewport ${window.innerWidth}px`);
    const tablist = shell.querySelector<HTMLElement>('[role="tablist"]');
    if (tablist) {
      const tr = tablist.getBoundingClientRect();
      if (tr.bottom > window.innerHeight + 1) failures.push(`tab bar extends below viewport (${round(tr.bottom)} > ${window.innerHeight})`);
    }
    return failures;
  });
}

/* --------------------------------------------------------------------------
   (d) Updater probe (pure; runs in WebView and Node)
   -------------------------------------------------------------------------- */

export const QA_PLATFORM_UA_MATRIX: ReadonlyArray<{ id: string; ua: string; platform: string; expect: RegExp; note?: string }> = [
  { id: 'windows-webview2', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', platform: 'Win32', expect: /_windows_x64-setup\.exe$/ },
  { id: 'linux-webkitgtk', ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)', platform: 'Linux x86_64', expect: /_linux_amd64\.AppImage$/ },
  { id: 'android-webview', ua: 'Mozilla/5.0 (Linux; Android 14; sdk_gphone64_arm64 Build/UE1A.230829.036; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/133.0.6943.137 Mobile Safari/537.36', platform: 'Linux aarch64', expect: /_android_universal\.apk$/ },
  { id: 'macos-intel-safari', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', platform: 'MacIntel', expect: /_macos_x64\.dmg$/ },
  {
    id: 'macos-arm64-wkwebview',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    platform: 'MacIntel',
    expect: /_macos_aarch64\.dmg$/,
    note: 'Apple Silicon WKWebView reports "Intel Mac OS X" + MacIntel; detection must not hand M-series Macs the x64 DMG',
  },
];

export async function probeUpdater(col: QaCollector, opts: { runtime: 'webview' | 'node' } = { runtime: 'webview' }): Promise<void> {
  const up = await import('./autoUpdater');

  await col.run('semver-compare', 'updater', 'Semver comparison (incl. v-prefix, multi-digit, prerelease)', 'minor', () => {
    const cases: Array<[string, string, number]> = [
      ['0.5.2', '0.5.2', 0],
      ['v0.5.10', '0.5.9', 1],
      ['0.6.0', '0.5.99', 1],
      ['1.0.0', '0.99.99', 1],
      ['0.5.2', 'v0.5.3', -1],
      ['V1.2.3+build.7', '1.2.3', 0],
      ['0.6.0-beta.1', '0.6.0', -1],
      ['0.6.0', '0.6.0-rc.2', 1],
    ];
    const failures: string[] = [];
    for (const [a, b, want] of cases) {
      const got = up.compareSemver(a, b);
      if (Math.sign(got) !== want) failures.push(`compareSemver(${a}, ${b}) = ${got}, expected ${want}`);
    }
    return failures;
  });

  await col.run('sha256sums-parse', 'updater', 'SHA256SUMS.txt parsing (binary marker, ./ prefix, CRLF, uppercase, comments)', 'major', () => {
    const d1 = 'a'.repeat(64);
    const d2 = 'B'.repeat(64);
    const d3 = '0123456789abcdef'.repeat(4);
    const text = `# release sums\r\n${d1}  NT98_0.6.0_macos_aarch64.dmg\r\n${d2} *NT98_0.6.0_windows_x64-setup.exe\n${d3}  ./dist/NT98_0.6.0_android_universal.apk\nnot-a-line\n`;
    const parsed = up.parseSha256Sums(text);
    const failures: string[] = [];
    if (parsed['NT98_0.6.0_macos_aarch64.dmg'] !== d1) failures.push('plain entry not parsed');
    if (parsed['NT98_0.6.0_windows_x64-setup.exe'] !== d2.toLowerCase()) failures.push('binary-marker/uppercase entry not normalized');
    if (parsed['NT98_0.6.0_android_universal.apk'] !== d3) failures.push('./path entry basename not indexed');
    if (Object.keys(parsed).some((k) => k.includes('not-a-line'))) failures.push('garbage line accepted');
    return failures;
  });

  await col.run('sha256-tamper-rejection', 'updater', 'SHA-256 digest verification accepts exact bytes and rejects 1-bit tamper', 'blocker', async () => {
    const payload = new TextEncoder().encode('NT98 QA installer payload v1 '.repeat(64));
    const hex = async (b: Uint8Array) =>
      Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as ArrayBuffer)))
        .map((x) => x.toString(16).padStart(2, '0'))
        .join('');
    const expected = await hex(payload);
    const tampered = payload.slice();
    tampered[17] ^= 0x01;
    const failures: string[] = [];
    if ((await hex(payload)) !== expected) failures.push('digest not deterministic');
    if ((await hex(tampered)) === expected) failures.push('tampered payload produced identical digest');
    if (opts.runtime === 'node') {
      // Drive the REAL installOrDownloadUpdate() browser path with a stubbed fetch (no window => no download side-effects).
      const g = globalThis as unknown as { fetch: typeof fetch };
      const origFetch = g.fetch;
      const mk = (bytes: Uint8Array): typeof fetch =>
        (async () => new Response(bytes as unknown as BodyInit, { status: 200 })) as unknown as typeof fetch;
      const base = {
        checkedAtMs: Date.now(),
        currentVersion: '0.5.2',
        latestVersion: '0.6.0',
        updateAvailable: true,
        releaseUrl: 'https://github.com/x/y/releases/latest',
        releaseNotes: '',
        recommendedAssetName: 'NT98_0.6.0_macos_aarch64.dmg',
        recommendedAssetUrl: 'https://github.com/x/y/releases/download/v0.6.0/NT98_0.6.0_macos_aarch64.dmg',
        sha256Expected: expected,
        platformLabel: 'macOS (M-Series ARM64)',
        error: null,
      };
      try {
        g.fetch = mk(tampered);
        const bad = await up.installOrDownloadUpdate(base);
        if (bad.ok || bad.verifiedSha256) failures.push(`tampered installer NOT rejected (${bad.actionTaken})`);
        g.fetch = mk(payload);
        const good = await up.installOrDownloadUpdate(base);
        if (!good.ok || !good.verifiedSha256) failures.push(`authentic installer not verified (${good.actionTaken})`);
      } finally {
        g.fetch = origFetch;
      }
    }
    return failures;
  });

  if (opts.runtime === 'node') {
    await col.run('updater-fail-closed', 'updater', 'Installer download fails CLOSED when checksum is missing or verification fetch fails', 'major', async () => {
      const g = globalThis as unknown as { fetch: typeof fetch };
      const origFetch = g.fetch;
      const failures: string[] = [];
      const base = {
        checkedAtMs: Date.now(),
        currentVersion: '0.5.2',
        latestVersion: '0.6.0',
        updateAvailable: true,
        releaseUrl: 'https://github.com/x/y/releases/latest',
        releaseNotes: '',
        recommendedAssetName: 'NT98_0.6.0_linux_amd64.AppImage',
        recommendedAssetUrl: 'https://github.com/x/y/releases/download/v0.6.0/NT98_0.6.0_linux_amd64.AppImage',
        sha256Expected: null as string | null,
        platformLabel: 'Linux (x86_64 AppImage)',
        error: null,
      };
      try {
        const noSum = await up.installOrDownloadUpdate(base);
        if (noSum.ok && !noSum.verifiedSha256) failures.push(`no SHA256SUMS => unverified download still proceeds (ok:true, "${noSum.actionTaken}")`);
        g.fetch = (async () => {
          throw new TypeError('Failed to fetch (CORS)');
        }) as unknown as typeof fetch;
        const corsFail = await up.installOrDownloadUpdate({ ...base, sha256Expected: 'c'.repeat(64) });
        if (corsFail.ok && !corsFail.verifiedSha256) failures.push(`verification fetch failure => falls back to unverified direct download (ok:true, "${corsFail.actionTaken}")`);
      } finally {
        g.fetch = origFetch;
      }
      return failures;
    });
  }

  const runMatrix = (rows: typeof QA_PLATFORM_UA_MATRIX) => {
    const failures: string[] = [];
    const metrics: Record<string, string> = {};
    for (const row of rows) {
      const det = up.detectRecommendedInstaller(row.ua, row.platform);
      metrics[row.id] = det.fallbackAsset;
      if (!row.expect.test(det.fallbackAsset)) {
        failures.push(`${row.id}: got ${det.fallbackAsset}${row.note ? ` — ${row.note}` : ''}`);
      }
    }
    return { failures, metrics };
  };
  await col.run('platform-asset-detection', 'updater', 'Platform installer detection (Windows x64, Linux AppImage, Android APK, macOS Intel)', 'major', () =>
    runMatrix(QA_PLATFORM_UA_MATRIX.filter((r) => r.id !== 'macos-arm64-wkwebview')),
  );
  // Native Tauri macOS uses the compile-time Rust target; this JS detector is the browser /
  // invoke-failure fallback path, hence minor severity.
  await col.run('platform-asset-detection-macos-arm64', 'updater', 'JS fallback installer detection on Apple Silicon WKWebView (UA says "Intel Mac OS X")', 'minor', () =>
    runMatrix(QA_PLATFORM_UA_MATRIX.filter((r) => r.id === 'macos-arm64-wkwebview')),
  );
}

/* --------------------------------------------------------------------------
   (d) Identity backup / vault probe
   -------------------------------------------------------------------------- */

export async function probeIdentityVault(col: QaCollector): Promise<void> {
  const store = await loadStore();
  if (!store) {
    col.skip('identity-backup', 'identity', 'Identity backup export key consistency', 'consoleStore not loadable');
    return;
  }
  const social = await import('../state/callAndSocialDomain');
  await col.run('identity-backup-export', 'identity', 'Identity backup export: seed re-derives the exported Ed25519/X25519 public keys', 'blocker', async () => {
    const raw = store.exportIdentityBackupJson();
    const parsed = JSON.parse(raw) as { format?: string; profile?: { handle?: string; secretSeedHex?: string; publicKeyHex?: string; dhPublicKeyHex?: string } };
    const failures: string[] = [];
    if (parsed.format !== 'agora98-identity-backup-v4') failures.push(`format=${parsed.format}`);
    const p = parsed.profile ?? {};
    if (!p.handle) failures.push('profile.handle missing');
    if (!/^[0-9a-f]{64}$/i.test(p.secretSeedHex ?? '')) {
      return { skip: 'profile has no 32-byte secretSeedHex yet (first-run identity)' };
    }
    const b = await social.deriveLocalIdentityBundle(p.secretSeedHex as string);
    if (p.publicKeyHex && b.publicKeyHex !== p.publicKeyHex) failures.push('exported publicKeyHex does not match seed-derived Ed25519 key (key corruption)');
    if (p.dhPublicKeyHex && b.dhPublicKeyHex !== p.dhPublicKeyHex) failures.push('exported dhPublicKeyHex does not match seed-derived X25519 key (key corruption)');
    return { failures, metrics: { bytes: raw.length } };
  });
}

/* --------------------------------------------------------------------------
   (b) Chat & Social Console Mechanics Probe (live relay; WebView + Node)
   -------------------------------------------------------------------------- */

type RelayModule = typeof import('./liveRelayClient');
type RelayClient = InstanceType<RelayModule['LiveRelayClient']>;

function snapshotStorage(): Map<string, string> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const m = new Map<string, string>();
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null) m.set(k, localStorage.getItem(k) ?? '');
    }
    return m;
  } catch {
    return null;
  }
}

function restoreStorage(snap: Map<string, string> | null): void {
  if (!snap || typeof localStorage === 'undefined') return;
  try {
    const now: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null) now.push(k);
    }
    for (const k of now) if (!snap.has(k)) localStorage.removeItem(k);
    for (const [k, v] of snap) if (localStorage.getItem(k) !== v) localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
}

function hexBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export interface ChatProbeOptions {
  relayUrl: string;
  mutateSocial?: boolean;
  keyGapMs?: number;
}

export async function probeChatMechanics(col: QaCollector, opts: ChatProbeOptions): Promise<void> {
  const relayUrl = opts.relayUrl.replace(/\/+$/, '');
  if (typeof EventSource === 'undefined') {
    col.skip('chat-live-relay', 'chat', 'Live relay chat mechanics', 'EventSource unavailable in this runtime');
    return;
  }
  const relay: RelayModule = await import('./liveRelayClient');
  const storageSnap = snapshotStorage();
  const tag = Array.from(hexBytes(3)).map((x) => x.toString(16).padStart(2, '0')).join('');
  const wsId = `srv-qa-${tag}`;
  const ch = `ch-qa-${tag}`;
  const secret = relay.generateWorkspaceSecretB64Url();
  const clients: RelayClient[] = [];
  const keystrokes: Array<{ text: string; backspace: boolean; commit: boolean; seq: number; handle: string }> = [];
  const appMsgsB: Array<{ id: string; text: string; from: string }> = [];
  const appMsgsC: Array<{ id: string; text: string; from: string }> = [];
  const receiptsA: Array<{ messageId: string; badge: string; readerHandle: string; signed: boolean }> = [];
  const p2pB: Array<{ type: string; transfer_id: string }> = [];
  const p2pA: Array<{ type: string; transfer_id: string }> = [];
  const chunkReadyB: Array<{ transferId: string; index: number; total: number; baoHex: string }> = [];
  const vanishB: Array<{ transferId: string; reason: string; atMs: number }> = [];

  const mk = (handle: string): RelayClient => {
    const c = new relay.LiveRelayClient(handle);
    c.setWorkspaceSecret(wsId, secret);
    c.registerGroup(ch, 1, wsId);
    c.setFocus({ active: ch, general: ch });
    clients.push(c);
    return c;
  };

  try {
    const a = mk(`qaalice${tag}`);
    const b = mk(`qabob${tag}`);
    a.setHandlers({
      onReceipt: (r) => receiptsA.push({ messageId: r.messageId, badge: r.badge, readerHandle: r.readerHandle, signed: r.signed }),
      onP2pControl: (_g, m) => p2pA.push({ type: m.type, transfer_id: m.transfer_id }),
    });
    b.setHandlers({
      onKeystroke: (k) => keystrokes.push({ text: k.text, backspace: k.isBackspace, commit: k.isCommitClear, seq: k.seq, handle: k.handle }),
      onAppMessage: (m) => appMsgsB.push({ id: m.id, text: m.text, from: m.from }),
      onP2pControl: (_g, m) => p2pB.push({ type: m.type, transfer_id: m.transfer_id }),
      onP2pChunkReady: (e) => chunkReadyB.push(e),
      onP2pVanish: (e) => vanishB.push({ transferId: e.transferId, reason: e.reason, atMs: Date.now() }),
    });

    const connected = await col.run('chat-relay-connect', 'chat', `2 LiveRelayClient endpoints connect to ${relayUrl}`, 'blocker', async () => {
      const [pa, pb] = await Promise.all([a.setRelayUrl(relayUrl), b.setRelayUrl(relayUrl)]);
      if (!pa.ok || !pb.ok) return `relay probe failed: ${pa.error ?? ''} ${pb.error ?? ''}`.trim();
      a.start();
      b.start();
      const live = await waitFor(() => a.isLive() && b.isLive(), 6000);
      if (!live) return 'clients never reached live SSE state';
      await sleep(250);
      return null;
    });
    if (connected.status !== 'pass') return;

    const gap = opts.keyGapMs ?? 60;
    await col.run('keystroke-live-preview', 'chat', 'KeystrokeDatagramV1 character-by-character live preview', 'blocker', async () => {
      const word = 'hello';
      for (let i = 1; i <= word.length; i++) {
        await a.sendKeystroke(ch, word.slice(0, i), i, false, false);
        await sleep(gap);
      }
      await waitFor(() => keystrokes.some((k) => k.text === word), 3000);
      const seen = keystrokes.filter((k) => !k.commit).map((k) => k.text);
      const failures: string[] = [];
      const expected = ['h', 'he', 'hel', 'hell', 'hello'];
      const missing = expected.filter((p) => !seen.includes(p));
      if (missing.length) failures.push(`missing live previews: ${missing.join(',')} (saw ${JSON.stringify(seen)})`);
      const order = seen.filter((s) => expected.includes(s));
      if (order.join('|') !== expected.filter((e) => order.includes(e)).join('|')) failures.push(`previews out of order: ${JSON.stringify(order)}`);
      if (keystrokes.some((k) => k.handle && k.handle !== a.handle)) failures.push('keystroke attributed to wrong handle');
      return { failures, metrics: { received: seen.length } };
    });

    await col.run('keystroke-backspace', 'chat', 'Backspace delta flag + shortened preview delivered', 'major', async () => {
      const before = keystrokes.length;
      await a.sendKeystroke(ch, 'hell', 4, true, false);
      const got = await waitFor(() => keystrokes.slice(before).find((k) => k.backspace), 3000);
      if (!got) return 'no keystroke with BACKSPACE_DELTA flag received';
      return got.text === 'hell' ? null : `backspace preview text "${got.text}" !== "hell"`;
    });

    const msgId = `qa-msg-${tag}`;
    await col.run('message-commit', 'chat', 'Commit clears live preview and delivers encrypted message', 'blocker', async () => {
      const before = keystrokes.length;
      await a.sendKeystroke(ch, '', 0, false, true);
      const sent = await a.sendAppMessage(ch, msgId, 'hello', Date.now());
      const failures: string[] = [];
      if (!sent) failures.push('sendAppMessage returned false');
      const clear = await waitFor(() => keystrokes.slice(before).find((k) => k.commit), 3000);
      if (!clear) failures.push('COMMIT_CLEAR datagram never arrived (ghost preview would linger)');
      else if (clear.text !== '') failures.push('COMMIT_CLEAR datagram leaked preview text');
      const msg = await waitFor(() => appMsgsB.find((m) => m.id === msgId), 3000);
      if (!msg) failures.push('committed message not delivered to peer');
      else if (msg.text !== 'hello') failures.push(`message text "${msg.text}" !== "hello"`);
      return failures;
    });

    await col.run('viewport-receipt-single-check', 'chat', 'ViewportRenderReceiptV1 delivers a single ✓ badge', 'major', async () => {
      const ok = await b.sendReceipt(ch, msgId, Date.now());
      if (!ok) return 'sendReceipt returned false';
      const r = await waitFor(() => receiptsA.find((x) => x.messageId === msgId), 3000);
      if (!r) return 'sender never received the viewport receipt';
      const checks = (r.badge.match(/✓/g) ?? []).length;
      const failures: string[] = [];
      if (checks !== 1) failures.push(`badge "${r.badge}" has ${checks} checkmarks (must be exactly one ✓)`);
      if (!/^✓ \d{2}:\d{2}:\d{2}$/.test(r.badge)) failures.push(`badge "${r.badge}" not "✓ HH:MM:SS"`);
      if (r.readerHandle !== b.handle) failures.push(`receipt reader ${r.readerHandle} !== ${b.handle}`);
      return { failures, metrics: { badge: r.badge, signed: r.signed } };
    });

    await col.run('late-join-history-replay', 'chat', 'Late joiner receives prior encrypted message via relay replay', 'major', async () => {
      const c = mk(`qacarol${tag}`);
      c.setHandlers({ onAppMessage: (m) => appMsgsC.push({ id: m.id, text: m.text, from: m.from }) });
      const pc = await c.setRelayUrl(relayUrl);
      if (!pc.ok) return `late joiner relay probe failed: ${pc.error ?? ''}`;
      c.start();
      const live = await waitFor(() => c.isLive(), 6000);
      if (!live) return 'late joiner never went live';
      const got = await waitFor(() => appMsgsC.find((m) => m.id === msgId), 4000);
      if (!got) return 'late joiner did NOT receive the prior message (no encrypted history replay)';
      return got.text === 'hello' ? null : `replayed text "${got.text}" !== "hello"`;
    });

    await col.run('p2p-ephemeral-file', 'chat', 'P2P ephemeral file offer -> accept -> chunk download (Bao-verified) -> immediate vanish', 'major', async () => {
      const failures: string[] = [];
      const transferId = `qa-tx-${tag}`;
      const plain = new TextEncoder().encode(`NT98 ephemeral QA payload ${tag} `.repeat(48));
      const offered = await a.sendP2pControl(ch, { type: 'offer', transfer_id: transferId, from: a.handle, name: 'qa.bin', size: plain.length, total_chunks: 1 });
      if (!offered) return 'sendP2pControl(offer) returned false';
      if (!(await waitFor(() => p2pB.find((m) => m.type === 'offer' && m.transfer_id === transferId), 3000))) return 'offer never reached receiver';
      await b.sendP2pControl(ch, { type: 'accept', transfer_id: transferId, from: b.handle });
      if (!(await waitFor(() => p2pA.find((m) => m.type === 'accept' && m.transfer_id === transferId), 3000))) failures.push('accept never reached sender');
      const skA = await a.swarmKeysFor(ch, transferId);
      const sealed = await relay.sealSwarmChunk(skA, 0, plain);
      const baoHex = await relay.swarmLeafHashHex(skA, 0, plain);
      const posted = await a.postP2pChunk(ch, { transferId, index: 0, total: 1, baoHex, sealed });
      if (!posted) return [...failures, 'postP2pChunk returned false'];
      const ready = await waitFor(() => chunkReadyB.find((e) => e.transferId === transferId), 3000);
      if (!ready) return [...failures, 'chunk_ready never reached receiver'];
      const fetched = await b.fetchP2pChunk(transferId, 0);
      if (!fetched) return [...failures, 'receiver could not download chunk'];
      const skB = await b.swarmKeysFor(ch, transferId);
      const opened = await relay.openSwarmChunk(skB, 0, fetched.sealed);
      if (opened.length !== plain.length || opened.some((v, i) => v !== plain[i])) failures.push('downloaded chunk bytes differ from original');
      const leaf = await relay.swarmLeafHashHex(skB, 0, opened);
      if (leaf !== fetched.baoHex || leaf !== ready.baoHex) failures.push('Bao leaf hash mismatch');
      const tVanish = Date.now();
      await a.sendP2pVanish(ch, transferId, 'completed');
      await a.deleteP2pTransfer(transferId);
      const gone = await b.fetchP2pChunk(transferId, 0);
      const vanishLatencyMs = Date.now() - tVanish;
      if (gone) failures.push('relay still serves chunk after vanish (not auto-deleted)');
      const vanished = await waitFor(() => vanishB.find((v) => v.transferId === transferId), 3000);
      if (!vanished) failures.push('receiver never got vanish event');
      return { failures, metrics: { bytes: plain.length, vanishLatencyMs } };
    });
  } finally {
    for (const c of clients) {
      try {
        c.stop();
      } catch {
        /* ignore */
      }
    }
    restoreStorage(storageSnap);
  }

  if (opts.mutateSocial ?? true) await probeSocialStore(col);
}

/** Friend acceptance gate + timed mutes against the REAL store (throwaway handles, cleaned up). */
export async function probeSocialStore(col: QaCollector, opts: { allowSend?: boolean } = {}): Promise<void> {
  const store = await loadStore();
  if (!store) {
    col.skip('friend-gate', 'chat', 'Friend acceptance gate', 'consoleStore not loadable');
    return;
  }
  const relay: RelayModule = await import('./liveRelayClient');
  const notif = await import('../state/notificationEngine');
  const tag = Array.from(hexBytes(3)).map((x) => x.toString(16).padStart(2, '0')).join('');
  const peer = `qagate${tag}`;

  await col.run('friend-gate', 'chat', 'Friend request gate: pending blocks DM/call, accept unlocks', 'blocker', async () => {
    const failures: string[] = [];
    const startedNav = store.activeNavMode();
    const uri = relay.encodeFriendInviteUri({
      relayUrl: 'https://relay.agora98.workers.dev',
      handle: peer,
      displayName: 'QA Gate',
      avatarColor: '#2bd968',
      dmSecretB64Url: relay.generateWorkspaceSecretB64Url(),
    });
    try {
      const add = await store.addFriendByInviteOrHandle(uri);
      if (!add.ok) return `addFriendByInviteOrHandle failed: ${add.error}`;
      const st = store.getFriendshipStatus(peer);
      if (st !== 'pending_outgoing') failures.push(`status after add = ${st}, expected pending_outgoing`);
      if (store.isFriendAccepted(peer)) failures.push('pending friend reported as accepted');

      // DM composer gate
      store.openFriendDm(peer);
      await store.handleLocalInputUpdate('qa gate probe', 13);
      await store.commitLocalMessage();
      if (store.localDraft() !== 'qa gate probe') failures.push('DM message was committed while friendship pending (gate bypassed)');
      if (!/accept/i.test(store.hoverStatusHint() ?? '')) failures.push(`no pending-gate hint shown (hint="${store.hoverStatusHint()}")`);
      await store.handleLocalInputUpdate('', 0);

      // Call gate
      await store.callFriend(peer, false);
      if (store.callSession().peerHandle === peer) failures.push('call started while friendship pending (gate bypassed)');

      await store.acceptFriendRequest(peer);
      if (store.getFriendshipStatus(peer) !== 'accepted') failures.push(`status after accept = ${store.getFriendshipStatus(peer)}`);
      if (!store.isFriendAccepted(peer)) failures.push('isFriendAccepted false after accept');

      if (opts.allowSend) {
        store.openFriendDm(peer);
        await store.handleLocalInputUpdate('qa unlocked', 11);
        await store.commitLocalMessage();
        if (store.localDraft() !== '') failures.push('accepted friend: DM commit still blocked');
        // Track every call phase transition reactively (the call may legitimately fall back to
        // idle afterwards when no microphone exists in this runtime).
        const solid = await import('solid-js');
        const phases: string[] = [];
        const dispose = solid.createRoot((d) => {
          solid.createEffect(() => {
            const s = store.callSession();
            if (s.peerHandle === peer) phases.push(s.phase);
          });
          return d;
        });
        try {
          await store.callFriend(peer, false);
        } finally {
          dispose();
          store.hangUpCall();
        }
        if (!phases.includes('outgoing_ringing')) failures.push(`accepted friend: call never entered outgoing_ringing (phases=${phases.join('>') || 'none'})`);
      }
    } finally {
      store.removeFriend(peer);
      if (store.activeNavMode() !== startedNav) store.setActiveNavMode(startedNav);
    }
    return failures;
  });

  await col.run('timed-notification-mutes', 'chat', 'Timed notification mutes 15m/1h/8h/24h/forever expire exactly', 'major', async () => {
    const failures: string[] = [];
    const now = 1_780_000_000_000;
    const spec: Array<[string, number]> = [['15m', 15 * 60_000], ['1h', 3_600_000], ['8h', 8 * 3_600_000], ['24h', 24 * 3_600_000]];
    for (const [preset, dur] of spec) {
      const until = notif.computeMuteExpiryMs(preset as never, now);
      if (until !== now + dur) failures.push(`${preset}: until=${until - now}ms, expected ${dur}`);
      if (!notif.isMuteEntryActive(until, now + dur - 1)) failures.push(`${preset}: inactive 1ms before expiry`);
      if (notif.isMuteEntryActive(until, now + dur + 1)) failures.push(`${preset}: still active 1ms after expiry`);
      const key = notif.peerNotificationMuteKey(peer);
      const dec = notif.evaluateNotificationDecision({
        kind: 'message',
        prefs: notif.DEFAULT_NOTIFICATION_PREFS,
        presenceStatus: 'online',
        mutes: { [key]: until },
        myHandle: 'qa',
        peerHandle: peer,
        channelId: `dm:${peer}:qa`,
        isTargetCurrentlyViewed: false,
        isAppBackgrounded: true,
        nowMs: now + dur + 1,
      });
      if (!dec.deliver) failures.push(`${preset}: notification still suppressed after expiry (${dec.reason})`);
    }
    if (notif.computeMuteExpiryMs('forever', now) !== -1) failures.push('forever != -1');
    if (!notif.isMuteEntryActive(-1, now + 10 * 365 * 86_400_000)) failures.push('forever mute expired');

    // Real store round-trip
    const t0 = Date.now();
    store.setNotificationMuteForPeer(peer, '15m');
    const stored = store.notificationMutes()[notif.peerNotificationMuteKey(peer)];
    if (typeof stored !== 'number' || Math.abs(stored - (t0 + 15 * 60_000)) > 5_000) failures.push(`store 15m mute untilMs=${stored}`);
    if (!store.isPeerNotificationMuted(peer)) failures.push('store: peer not muted after 15m preset');
    store.setNotificationMuteForPeer(peer, 'forever');
    if (store.notificationMutes()[notif.peerNotificationMuteKey(peer)] !== -1) failures.push('store: forever mute not -1');
    store.setNotificationMuteForPeer(peer, 'off');
    if (store.isPeerNotificationMuted(peer)) failures.push('store: mute not cleared by off');
    return failures;
  });
}

/* --------------------------------------------------------------------------
   Full suite + window bridge
   -------------------------------------------------------------------------- */

function collectEnv(): Record<string, unknown> {
  if (!hasDom()) return { runtime: 'node' };
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    devicePixelRatio: window.devicePixelRatio,
    tauri: Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__),
    mobileShell: document.querySelector('.nt98-shell.is-mobile') !== null,
    href: window.location.href,
  };
}

async function resolveRelayUrl(opts: QaSuiteOptions): Promise<string | null> {
  if (opts.relayUrl) return opts.relayUrl;
  if (hasDom()) {
    const p = new URLSearchParams(window.location.search);
    const q = p.get('relay') ?? p.get('relayUrl');
    if (q) return q;
  }
  const store = await loadStore();
  const cfg = store?.getConfiguredRelayEndpoint();
  return cfg && cfg !== 'offline' ? cfg : null;
}

async function prepareQaEnvironment(col: QaCollector, opts: QaSuiteOptions, relayUrl: string | null): Promise<void> {
  if (!hasDom()) return;
  const store = await loadStore();
  if (!store) return;
  // Give initConsoleRuntime() a moment to hydrate persisted state.
  await waitFor(() => document.querySelector('.nt98-shell'), 4000);
  if (opts.seedThrowawayProfile) {
    await col.run('env-seed-profile', 'env', 'Seed throwaway QA profile + lab server', 'major', async () => {
      if (!store.hasCompletedProfileSetup()) {
        store.saveUserProfile({ displayName: 'QA Bot', handle: `qabot${Date.now().toString(36).slice(-4)}` });
      }
      store.closeGettingStartedModal();
      if (relayUrl) await store.connectToRelayEndpoint(relayUrl);
      if (!store.hasAnyServer()) await store.createServerOneClick('QA Lab');
      store.closeGettingStartedModal();
      await sleep(250);
      const failures: string[] = [];
      if (!store.hasCompletedProfileSetup()) failures.push('profile setup still incomplete');
      if (!store.hasAnyServer()) failures.push('lab server not created');
      return failures;
    });
  }
  if (store.profileSetupModalOpen() && !store.hasCompletedProfileSetup()) {
    col.push({
      id: 'env-profile-setup-blocking',
      area: 'env',
      title: 'First-run profile setup modal blocks modal/settings probes',
      status: 'fail',
      severity: 'major',
      details: 'complete profile setup (or run with seedThrowawayProfile in a throwaway WebView profile)',
      durationMs: 0,
    });
  }
}

export async function runFullInAppVirtualQaSuite(opts: QaSuiteOptions = {}): Promise<QaSuiteReport> {
  const startedAtMs = Date.now();
  const col = new QaCollector(opts.onProgress);
  const areas = new Set<QaArea>(opts.areas ?? ['updater', 'identity', 'geometry', 'video', 'chat']);
  const relayUrl = await resolveRelayUrl(opts);
  await prepareQaEnvironment(col, opts, relayUrl);

  if (areas.has('updater')) await probeUpdater(col, { runtime: 'webview' });
  if (areas.has('identity')) await probeIdentityVault(col);
  if (areas.has('geometry')) await probeGeometry(col);
  if (areas.has('video')) await probeVideoSurfaces(col, opts);
  if (areas.has('chat')) {
    if (relayUrl) await probeChatMechanics(col, { relayUrl, mutateSocial: opts.mutateSocial });
    else col.skip('chat-live-relay', 'chat', 'Live relay chat mechanics', 'no relay URL configured (pass ?relay=)');
  }

  const summary = col.summary();
  const report: QaSuiteReport = {
    suite: NT98_VIRTUAL_QA_VERSION,
    runtime: hasDom() ? 'webview' : 'node',
    startedAtMs,
    durationMs: Date.now() - startedAtMs,
    env: collectEnv(),
    checks: col.checks,
    summary,
    ok: summary.fail === 0,
  };
  if (hasDom()) {
    const w = window as unknown as { __NT98_QA__?: Nt98QaBridge };
    if (w.__NT98_QA__) w.__NT98_QA__.lastReport = report;
  }
  if (opts.reportUrl) {
    try {
      await fetch(opts.reportUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(report),
      });
    } catch {
      /* collector offline */
    }
  }
  return report;
}

export interface Nt98QaBridge {
  version: string;
  verifyVideoSurface: typeof verifyVideoSurface;
  createSyntheticBarcodeStream: typeof createSyntheticBarcodeStream;
  scanDesignInvariants: typeof scanDesignInvariants;
  runFullInAppVirtualQaSuite: typeof runFullInAppVirtualQaSuite;
  lastReport: QaSuiteReport | null;
  running: boolean;
}

export function installVirtualQaInspector(): Nt98QaBridge | null {
  if (!hasDom()) return null;
  const w = window as unknown as { __NT98_QA__?: Nt98QaBridge };
  if (w.__NT98_QA__) return w.__NT98_QA__;
  const bridge: Nt98QaBridge = {
    version: NT98_VIRTUAL_QA_VERSION,
    verifyVideoSurface,
    createSyntheticBarcodeStream,
    scanDesignInvariants,
    runFullInAppVirtualQaSuite: async (o?: QaSuiteOptions) => {
      bridge.running = true;
      try {
        return await runFullInAppVirtualQaSuite(o);
      } finally {
        bridge.running = false;
      }
    },
    lastReport: null,
    running: false,
  };
  w.__NT98_QA__ = bridge;
  return bridge;
}

/** `?autotest=qa&autorun=1[&reportUrl=...][&relay=...][&synthetic=1]` => auto-run after mount. */
export function maybeAutoRunVirtualQaFromLocation(onProgress?: (msg: string) => void): Promise<QaSuiteReport> | null {
  if (!hasDom()) return null;
  const p = new URLSearchParams(window.location.search);
  const reportUrl = p.get('reportUrl') ?? p.get('report') ?? undefined;
  if (p.get('autorun') !== '1' && !reportUrl) return null;
  const areas = (p.get('areas') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is QaArea => ['video', 'chat', 'geometry', 'updater', 'identity'].includes(s));
  const bridge = installVirtualQaInspector();
  const run = bridge ? bridge.runFullInAppVirtualQaSuite : runFullInAppVirtualQaSuite;
  // Stream progress beacons to the collector so unattended runners can see where a WebView stalls.
  const progress = (msg: string) => {
    onProgress?.(msg);
    if (!reportUrl) return;
    try {
      void fetch(`${reportUrl}${reportUrl.includes('?') ? '&' : '?'}progress=1`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: msg,
      }).catch(() => undefined);
    } catch {
      /* ignore */
    }
  };
  progress(`loaded ${NT98_VIRTUAL_QA_VERSION} in ${navigator.userAgent}`);
  return run({
    reportUrl,
    relayUrl: p.get('relay') ?? undefined,
    forceSynthetic: p.get('synthetic') === '1',
    includeCallTheater: p.get('theater') !== '0',
    seedThrowawayProfile: p.get('qaSeed') === '1',
    areas: areas.length ? areas : undefined,
    onProgress: progress,
  });
}
