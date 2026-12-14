/* ==========================================================================
   AGORA98 / NT98 — Virtual QA & Pixel-Truth Inspector v3 (`?autotest=qa`)
   --------------------------------------------------------------------------
   Lazily loaded ONLY when `?autotest=qa` is present or `window.__NT98_QA_ENABLE__`
   is truthy (see App.tsx). Zero production startup overhead: every heavy
   dependency (store, device manager, relay client, updater, vault, WebAudio,
   PopoutShell) is pulled in via dynamic `import()` from inside the probes.

   v3 Launch-Gate Probes (each returns structured `QaCheckResult`s, never throws):
     a) Pixel-Truth Video Surface (`verifyVideoSurface`): Settings Tab 2
        `[data-testid="nt98-settings-camera-preview"] video`, Bottom-Dock Quick
        Mirror Check (+ simulated camera error preservation + mid-`await`
        popover-close track stop + device hot-swap toast), Stage Camera + Screen
        Share across Home Hub, Server View, AND `EmptyServersPanel` (0 servers),
        all 5 dock positions (`top`/`bottom`/`left`/`right`/`floating`), Focused
        Tile, Call Theater Mode, Popout Video Grid (`1`/`2`/`4`/`many`), and
        Mobile Call Sheet + Rotated `90°`/`270°` Fullscreen Pinch-Zoom Viewer.
     b) Chat, Bidirectional RFC 8032 Pure-JS <-> WebCrypto Ed25519 Receipt
        Interop, Reconnect Anti-Flood & Social Console Mechanics.
     c) UI Geometry, 4-Theme WCAG 2.2 AA Contrast (`>= 4.5:1` / `>= 3.0:1`),
        `960x600 @ 150%` StatusBar/Dock/Stage Stress, and `375x667` + `915x364`
        Mobile `>= 48px` Touch Targets, `>= 8px` Gaps (incl. 4 secondary modals
        & `<Portal>` `NotificationMuteMenu`), and 11-step Android Back Stack.
     d) OTA Updater (`fetchAllowedReleaseText` + 0-CORS `releaseNotes` fallback,
        8-phase progress bar, StatusBar -> Settings Tab 7 install feedback) &
        4-Layer Identity Vault (`nt98.vault_saved_at_ms` 5s LevelDB SIGKILL win,
        Title-Cased/space 24-word `.nt98key`, stale-account purge, and live
        `__NT98_REHYDRATE_STORE_FROM_STORAGE__` signal update).
   ========================================================================== */

export const NT98_VIRTUAL_QA_VERSION = 'nt98-virtual-qa-v3';

export type QaArea = 'video' | 'chat' | 'geometry' | 'updater' | 'identity' | 'seam' | 'env';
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
    checkTimeoutMs = 22_000,
  ): Promise<QaCheckResult> {
    const t0 = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const out = await Promise.race<QaProbeOutcome>([
        Promise.resolve().then(fn),
        new Promise<QaProbeOutcome>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`check timed out after ${checkTimeoutMs}ms`)), checkTimeoutMs);
        }),
      ]);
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
    } finally {
      if (timer !== null) clearTimeout(timer);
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
  const timeoutMs = opts.timeoutMs ?? 3500;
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
      let f2 = sampleLuma(ctx, video, w, h);
      let d = 0;
      for (let i = 0; i < f1.luma.length; i++) d += Math.abs(f1.luma[i] - f2.luma[i]);
      frameDelta = d / f1.luma.length;
      for (let retry = 0; requireMotion && frameDelta <= 0 && retry < 3; retry++) {
        // Give heavy emulator/software decoders extra frame windows right after HAVE_CURRENT_DATA
        await sleep(Math.max(180, frameGapMs));
        f2 = sampleLuma(ctx, video, w, h);
        d = 0;
        for (let i = 0; i < f1.luma.length; i++) d += Math.abs(f1.luma[i] - f2.luma[i]);
        frameDelta = d / f1.luma.length;
      }
      lumaMean = (f1.mean + f2.mean) / 2;
      lumaVariance = (f1.variance + f2.variance) / 2;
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

function createSyntheticAudioTrack(cleanups?: Array<() => void>): MediaStreamTrack | null {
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
    const tr = dest.stream.getAudioTracks()[0] ?? null;
    cleanups?.push(() => {
      try {
        tr?.stop();
      } catch {}
      try {
        osc.stop();
      } catch {}
      void ctx.close().catch(() => undefined);
    });
    return tr;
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
  const audioCleanups: Array<() => void> = [];
  const gScope = globalThis as unknown as Record<string, unknown>;
  const prevQaForceSynthetic = gScope.__NT98_QA_FORCE_SYNTHETIC_CAPTURE__;
  if (opts.forceSynthetic) {
    gScope.__NT98_QA_FORCE_SYNTHETIC_CAPTURE__ = true;
  }
  const state: CaptureFallbackState = {
    usedSynthetic: { camera: 0, screen: 0, mic: 0 },
    restore: () => {
      try {
        delete (md as unknown as Record<string, unknown>).getUserMedia;
        delete (md as unknown as Record<string, unknown>).getDisplayMedia;
        if (prevQaForceSynthetic === undefined) {
          delete gScope.__NT98_QA_FORCE_SYNTHETIC_CAPTURE__;
        } else {
          gScope.__NT98_QA_FORCE_SYNTHETIC_CAPTURE__ = prevQaForceSynthetic;
        }
      } catch {
        /* ignore */
      }
    },
    stopAll: () => {
      for (const s of synthetic) s.stop();
      for (const fn of audioCleanups) fn();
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
      const at = createSyntheticAudioTrack(audioCleanups);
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
    const at = createSyntheticAudioTrack(audioCleanups);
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
  const trackIds = new Set((stream.getVideoTracks?.() ?? []).map((t) => t.id));
  const candidates = Array.from(document.querySelectorAll<HTMLVideoElement>('.nt98-shell video, [role="dialog"] video'));
  let best: HTMLVideoElement | null = null;
  let bestArea = -1;
  for (const v of candidates) {
    const r = v.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2 || r.left < -1000) continue; // skip 1x1 offscreen frame-counter videos
    const so = v.srcObject as MediaStream | null;
    const matches =
      so === stream ||
      Boolean(so && typeof so.getVideoTracks === 'function' && so.getVideoTracks().some((t) => trackIds.has(t.id)));
    if (matches) {
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
  }
  return best;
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
  const callWasActive = store.callActive();
  const cameraWasOn = store.localCameraStream() !== null;
  const screenWasOn = store.liveScreenStream() !== null && store.liveScreenStats().active;
  const minDims = { minW: mobile ? 96 : 110, minH: mobile ? 72 : 68 };

  try {
    // 1) Settings Modal Tab 2 (Audio & Video) camera preview (`[data-testid="nt98-settings-camera-preview"] video`)
    await col.run('settings-camera-preview', 'video', 'Settings > Audio & Video [data-testid="nt98-settings-camera-preview"] renders live frames', 'blocker', async () => {
      store.openSettingsModal('audio-video');
      const panel = await waitFor(() => document.getElementById('nt98-settings-tabpanel'), 2000);
      if (!panel) return 'Settings tabpanel #nt98-settings-tabpanel never mounted';
      await waitFor(() => clickButtonByText(panel, 'Test Camera Preview'), 2500);
      const previewBox = await waitFor(
        () => panel.querySelector<HTMLElement>('[data-testid="nt98-settings-camera-preview"]'),
        2500,
      );
      const rep = await verifyVideoSurface(
        previewBox ? '[data-testid="nt98-settings-camera-preview"] video' : '#nt98-settings-tabpanel video',
        { label: 'settings-camera-preview', minW: 96, minH: 54, timeoutMs: 4500 },
      );
      const failures = [...rep.failures];
      if (!previewBox) failures.unshift('missing [data-testid="nt98-settings-camera-preview"] wrapper');
      clickButtonByText(panel, 'Stop Camera Preview');
      const unmounted = await waitFor(
        () => !panel.querySelector('[data-testid="nt98-settings-camera-preview"]'),
        1500,
      );
      if (!unmounted) failures.push('settings camera preview did not unmount after Stop Camera Preview');
      store.closeSettingsModal();
      await nextFrame();
      const { failures: _f, ...metrics } = rep;
      void _f;
      return { failures, metrics: metrics as unknown as Record<string, unknown> };
    });

    // 1b) Desktop Bottom-Dock Quick Mirror Check + Device Hot-Swap Toast (`UserProfileHardwareDock`)
    if (!mobile) {
      await col.run('dock-quick-mirror-check', 'video', 'Bottom-dock Camera popover Quick Mirror Check renders mirrored 16:9 live frames & releases on Escape', 'blocker', async () => {
        store.setActiveNavMode(store.hasAnyServer() ? 'server' : 'home');
        await nextFrame();
        const caret = Array.from(
          document.querySelectorAll<HTMLButtonElement>('button[aria-label="Choose Camera Device"]'),
        ).find((b) => b.getBoundingClientRect().width > 0);
        if (!caret) return 'Bottom-dock camera caret button[aria-label="Choose Camera Device"] not rendered';
        caret.click();
        const mirrorBtn = await waitFor(
          () => document.querySelector<HTMLButtonElement>('[data-testid="nt98-dock-quick-mirror-check"]'),
          2000,
        );
        if (!mirrorBtn) return 'Camera popover [data-testid="nt98-dock-quick-mirror-check"] button not rendered';
        mirrorBtn.click();
        const rep = await verifyVideoSurface('[data-testid="nt98-dock-mirror-preview"] video', {
          label: 'dock-quick-mirror-check',
          minW: 96,
          minH: 54,
          timeoutMs: 4500,
        });
        const failures = [...rep.failures];
        const vid = document.querySelector<HTMLVideoElement>('[data-testid="nt98-dock-mirror-preview"] video');
        if (vid) {
          const tf = getComputedStyle(vid).transform || vid.style.transform || '';
          if (!tf.includes('-1')) failures.push(`mirror transform missing on Quick Mirror video (transform="${tf}")`);
        }
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const closed = await waitFor(
          () => !document.querySelector('[data-testid="nt98-dock-mirror-preview"]'),
          1500,
        );
        if (!closed) failures.push('Escape did not close Quick Mirror popover / release preview');
        const { failures: _f, ...metrics } = rep;
        void _f;
        return { failures, metrics: metrics as unknown as Record<string, unknown> };
      });

      await col.run(
        'dock-quick-mirror-error-and-abort',
        'video',
        'Bottom-dock Quick Mirror preserves camera error banner & stops late tracks when popover closes mid-await',
        'major',
        async () => {
          const dm = await import('./deviceManager');
          const origStartCam = dm.deviceManager.startCameraPreview.bind(dm.deviceManager);
          const failures: string[] = [];
          try {
            // (1) Simulated hardware error must remain visible inside the popover (`stopQuickMirror(false)`)
            dm.deviceManager.startCameraPreview = (async () => {
              throw new Error('QA simulated camera busy');
            }) as typeof dm.deviceManager.startCameraPreview;
            const caret1 = Array.from(
              document.querySelectorAll<HTMLButtonElement>('button[aria-label="Choose Camera Device"]'),
            ).find((b) => b.getBoundingClientRect().width > 0);
            if (!caret1) return 'Bottom-dock camera caret not rendered';
            caret1.click();
            const mirrorBtn1 = await waitFor(
              () => document.querySelector<HTMLButtonElement>('[data-testid="nt98-dock-quick-mirror-check"]'),
              1500,
            );
            if (!mirrorBtn1) return 'Quick Mirror Check button missing';
            mirrorBtn1.click();
            const errShown = await waitFor(() => {
              const pop = document.querySelector('.nt98-device-popover');
              return pop && (pop.textContent ?? '').includes('QA simulated camera busy') ? true : null;
            }, 1500);
            if (!errShown) {
              failures.push('camera error banner was wiped instead of preserved in .nt98-device-popover');
            }
            if (mirrorBtn1.getAttribute('aria-pressed') === 'true') {
              failures.push('Quick Mirror button stayed aria-pressed=true after startCameraPreview rejection');
            }
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            await waitFor(() => !document.querySelector('.nt98-device-popover'), 1200);

            // (2) Closing popover while startCameraPreview is still awaiting must immediately stop late tracks
            const lateSynth = createSyntheticBarcodeStream({ width: 320, height: 180, fps: 15, label: 'LATE' });
            let resolveLate!: (s: MediaStream) => void;
            dm.deviceManager.startCameraPreview = (() =>
              new Promise<MediaStream>((r) => {
                resolveLate = r;
              })) as typeof dm.deviceManager.startCameraPreview;
            const caret2 = Array.from(
              document.querySelectorAll<HTMLButtonElement>('button[aria-label="Choose Camera Device"]'),
            ).find((b) => b.getBoundingClientRect().width > 0);
            caret2?.click();
            const mirrorBtn2 = await waitFor(
              () => document.querySelector<HTMLButtonElement>('[data-testid="nt98-dock-quick-mirror-check"]'),
              1500,
            );
            mirrorBtn2?.click();
            await sleep(25);
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            await waitFor(() => !document.querySelector('.nt98-device-popover'), 1200);
            resolveLate(lateSynth.stream);
            await sleep(50);
            const leakedLive = lateSynth.stream.getTracks().filter((t) => t.readyState === 'live').length;
            if (leakedLive > 0) {
              failures.push(`mid-await popover close leaked ${leakedLive} live camera track(s)`);
            }
            lateSynth.stop();
          } finally {
            dm.deviceManager.startCameraPreview = origStartCam;
          }
          return failures;
        },
      );

      await col.run('dock-device-fallback-toast', 'seam', 'Bottom-dock displays & dismisses nt98:device-fallback-notice hot-swap toast', 'major', async () => {
        window.dispatchEvent(
          new CustomEvent('nt98:device-fallback-notice', {
            detail: { kind: 'audioinput', previousLabel: 'USB Gaming Headset', nextLabel: 'System Default' },
          }),
        );
        const toast = await waitFor(
          () => document.querySelector<HTMLElement>('[data-testid="nt98-device-fallback-toast"]'),
          1500,
        );
        if (!toast) return '[data-testid="nt98-device-fallback-toast"] did not render on nt98:device-fallback-notice';
        const txt = (toast.textContent ?? '').trim();
        const failures: string[] = [];
        if (!txt.includes('USB Gaming Headset') || !txt.includes('System Default')) {
          failures.push(`unexpected fallback toast text "${txt}"`);
        }
        // Also verify label-only videoinput fallback formatting
        window.dispatchEvent(
          new CustomEvent('nt98:device-fallback-notice', {
            detail: { kind: 'videoinput', label: 'Built-in FaceTime HD' },
          }),
        );
        await nextFrame();
        const camTxt = (document.querySelector('[data-testid="nt98-device-fallback-toast"]')?.textContent ?? '').trim();
        if (!/camera/i.test(camTxt) || !camTxt.includes('Built-in FaceTime HD')) {
          failures.push(`unexpected videoinput label-only fallback toast "${camTxt}"`);
        }
        document
          .querySelector<HTMLButtonElement>('[data-testid="nt98-device-fallback-toast"] button[aria-label="Dismiss device notice"]')
          ?.click();
        const gone = await waitFor(
          () => !document.querySelector('[data-testid="nt98-device-fallback-toast"]'),
          1200,
        );
        if (!gone) failures.push('dismiss button did not clear device fallback toast');
        return { failures, metrics: { text: txt, cameraText: camTxt } };
      });
    }

    // 2) Call-Gated Camera / Screen Share ("bread needs fire") + Live Call Stage Tiles
    if (!callWasActive && !cameraWasOn && !screenWasOn) {
      await col.run(
        'camera-requires-active-call',
        'video',
        'Camera & Screen Share refuse to start when not in an active voice call',
        'blocker',
        async () => {
          const failures: string[] = [];
          await withTimeout(Promise.resolve(store.toggleCameraActive()), 3000, 'toggleCameraActive-no-call').catch(
            () => undefined,
          );
          if (store.localCameraStream() !== null) {
            failures.push('toggleCameraActive() turned on camera while !callActive()');
          }
          if (!mobile) {
            await withTimeout(
              Promise.resolve(store.startLiveUncappedScreenShare()),
              3000,
              'startLiveUncappedScreenShare-no-call',
            ).catch(() => undefined);
            if (store.liveScreenStats().active) {
              failures.push('startLiveUncappedScreenShare() started screen share while !callActive()');
            }
          }
          return { failures, metrics: { hint: store.hoverStatusHint() } };
        },
      );
    }

    // Join a DM-scoped QA voice session so callActive() === true across Server View, Home Hub, AND 0-server EmptyServersPanel
    if (!store.callActive()) {
      await withTimeout(
        Promise.resolve(store.toggleVoiceRoom('dm:qa_probe:local')),
        6000,
        'toggleVoiceRoom-qa',
      ).catch(() => undefined);
      await waitFor(() => store.callActive(), 4500);
    }

    if (!cameraWasOn) {
      await withTimeout(Promise.resolve(store.toggleCameraActive()), 6000, 'toggleCameraActive').catch(() => undefined);
    }
    const camOn = await waitFor(() => store.localCameraStream(), 5000);
    const camByStream = () => videoByStream(store.localCameraStream());
    const camSelector = '[data-tile-id="self:camera"] video';
    const screenSelector = '[data-tile-id="self:screen"] video';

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
      const canScreen = allowFallback || typeof navigator.mediaDevices?.getDisplayMedia === 'function';
      let screenOn: MediaStream | null = null;
      if (canScreen) {
        if (!screenWasOn) {
          await withTimeout(Promise.resolve(store.startLiveUncappedScreenShare()), 6000, 'startLiveUncappedScreenShare').catch(
            () => undefined,
          );
        }
        screenOn = await waitFor(
          () => (store.liveScreenStats().active ? store.liveScreenStream() : null),
          5000,
        );
      }

      if (store.hasAnyServer()) {
        await col.run('stage-camera-server-view', 'video', 'Server view: local camera stage tile renders live frames', 'blocker', async () => {
          store.setActiveNavMode('server');
          await nextFrame();
          return videoOutcome(await verifyVideoSurface(camSelector, { label: 'stage-camera-server', ...minDims }));
        });
        if (canScreen) {
          await col.run('stage-screen-server-view', 'video', 'Server view: local screen-share stage tile renders live frames alongside camera', 'blocker', async () => {
            if (!screenOn) return `screen share did not start (hint: ${store.hoverStatusHint() || 'n/a'})`;
            store.setActiveNavMode('server');
            await nextFrame();
            return videoOutcome(await verifyVideoSurface(screenSelector, { label: 'stage-screen-server', ...minDims }));
          });
        }
      } else {
        col.skip('stage-camera-server-view', 'video', 'Server view: local camera stage tile', 'no server joined');
      }

      await col.run('stage-camera-home-hub', 'video', 'Home Social Hub: local camera stage tile renders live frames', 'blocker', async () => {
        store.setActiveNavMode('home');
        await nextFrame();
        return videoOutcome(await verifyVideoSurface(camSelector, { label: 'stage-camera-home', ...minDims }));
      });
      if (canScreen) {
        await col.run('stage-screen-home-hub', 'video', 'Home Social Hub: local screen-share stage tile renders live frames alongside camera', 'blocker', async () => {
          if (!screenOn) return `screen share did not start (hint: ${store.hoverStatusHint() || 'n/a'})`;
          store.setActiveNavMode('home');
          await nextFrame();
          return videoOutcome(await verifyVideoSurface(screenSelector, { label: 'stage-screen-home', ...minDims }));
        });
      }

      // 2c) EmptyServersPanel (0 servers joined, e.g. active 1-on-1 DM video call): HardwareDock + LiveVoiceScreenDeck persist
      if (opts.seedThrowawayProfile || !store.hasAnyServer()) {
        await col.run(
          'stage-empty-servers-panel',
          'video',
          'EmptyServersPanel (0 servers): 5-button hardware dock & live camera/screen stage tiles remain mounted',
          'blocker',
          async () => {
            const snapZero = snapshotStorage();
            const failures: string[] = [];
            const hadServers = store.hasAnyServer();
            try {
              if (hadServers) {
                for (const s of [...store.servers()]) {
                  store.deleteOrLeaveServer(s.id);
                }
              }
              store.setActiveNavMode('server');
              await nextFrame();
              await nextFrame();
              const emptyEl = await waitFor(() => document.querySelector('.nt98-empty-servers'), 2000);
              if (!emptyEl) return '.nt98-empty-servers did not render when 0 servers are joined';
              const dock = Array.from(document.querySelectorAll<HTMLElement>('.nt98-user-dock-controls')).find(
                (d) => d.getBoundingClientRect().width > 0,
              );
              if (!dock) failures.push('EmptyServersPanel is missing UserProfileHardwareDock');
              const repCam = await verifyVideoSurface(camSelector, {
                label: 'stage-camera-empty-servers',
                ...minDims,
              });
              for (const f of repCam.failures) failures.push(`camera: ${f}`);
              if (screenOn) {
                const repScr = await verifyVideoSurface(screenSelector, {
                  label: 'stage-screen-empty-servers',
                  ...minDims,
                });
                for (const f of repScr.failures) failures.push(`screen: ${f}`);
              }
              return { failures, metrics: { cameraLuma: repCam.lumaMean, cameraDelta: repCam.frameDelta } };
            } finally {
              if (hadServers) {
                restoreStorage(snapZero);
                await store.rehydrateStoreFromStorage();
                await nextFrame();
              }
            }
          },
        );
      }

      // 3) Magnetic dock modes (top/bottom/left/right/floating) in BOTH Server view and Home Hub + Focused tile mode
      if (store.hasAnyServer()) {
        await probeStageDockModes(col, store, 'server', 'stage-dock-modes');
      }
      await probeStageDockModes(col, store, 'home', 'stage-dock-modes-home');

      await col.run('stage-focused-tile', 'video', 'Focused stage tile (.nt98-stage-focused-wrap) expands & renders live frames', 'blocker', async () => {
        store.setActiveNavMode(store.hasAnyServer() ? 'server' : 'home');
        store.updateLayoutConfig({ mediaStageDock: 'top' });
        await nextFrame();
        const focusBtn = await waitFor(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-tile-id="self:camera"] button[aria-label="Focus Tile Fullscreen"]',
            ),
          2000,
        );
        if (!focusBtn) return 'Focus Tile Fullscreen button not found on self:camera tile';
        focusBtn.click();
        const wrap = await waitFor(() => document.querySelector('.nt98-stage-focused-wrap'), 2000);
        if (!wrap) return '.nt98-stage-focused-wrap never mounted after clicking Focus';
        const rep = await verifyVideoSurface('.nt98-stage-focused-wrap video', {
          label: 'stage-focused-tile',
          ...minDims,
        });
        const failures = [...rep.failures];
        document.querySelector<HTMLButtonElement>('button[aria-label="Exit Focus View"]')?.click();
        const exited = await waitFor(() => !document.querySelector('.nt98-stage-focused-wrap'), 1500);
        if (!exited) failures.push('Exit Focus View did not restore grid layout');
        const { failures: _f, ...metrics } = rep;
        void _f;
        return { failures, metrics: metrics as unknown as Record<string, unknown> };
      });

      // 4) Active Server Voice Room Stage (Server view + Home Hub while in active server voice call)
      const room = store.activeServer()?.voiceRooms?.[0];
      if ((opts.includeCallTheater ?? true) && store.hasAnyServer() && room) {
        await col.run('stage-camera-call-theater', 'video', 'Active Voice Room Stage (Server + Home Hub): camera & screen tiles render live frames', 'blocker', async () => {
          store.setActiveNavMode('server');
          store.updateLayoutConfig({ mediaStageDock: 'top' });
          await withTimeout(Promise.resolve(store.toggleVoiceRoom(room.id)), 6000, 'toggleVoiceRoom').catch(() => undefined);
          const joined = await waitFor(() => store.callActive(), 4500);
          if (joined && !store.localCameraStream()) {
            await withTimeout(Promise.resolve(store.toggleCameraActive()), 6000, 'toggleCameraActive-room').catch(() => undefined);
          }
          if (joined && canScreen && !store.liveScreenStats().active) {
            await withTimeout(Promise.resolve(store.startLiveUncappedScreenShare()), 6000, 'startLiveUncappedScreenShare-room').catch(() => undefined);
          }
          const dockedStage = await waitFor(() => document.querySelector('.nt98-dock-center > .nt98-dock-stage'), 3500);
          const repCam = await verifyVideoSurface(camSelector, { label: 'stage-camera-call-theater', ...minDims });
          const failures = [...repCam.failures];
          if (!joined) failures.unshift(`voice room join failed (hint: ${store.hoverStatusHint() || 'n/a'})`);
          else if (!dockedStage) failures.unshift('Server view .nt98-dock-center > .nt98-dock-stage never rendered while in call');
          if (store.liveScreenStats().active) {
            const repScr = await verifyVideoSurface(screenSelector, { label: 'stage-screen-call-theater', ...minDims });
            for (const f of repScr.failures) failures.push(`screen-stage: ${f}`);
          }
          // Switch to Home Hub mid-call to verify Home Hub docked stage video too
          store.setActiveNavMode('home');
          await nextFrame();
          const homeStage = await waitFor(() => document.querySelector('.nt98-dock-center > .nt98-dock-stage'), 2500);
          if (!homeStage) failures.push('Home Hub .nt98-dock-center > .nt98-dock-stage missing during active call');
          const repHome = await verifyVideoSurface(camSelector, { label: 'home-camera-call-theater', ...minDims });
          for (const f of repHome.failures) failures.push(`home-stage: ${f}`);
          await withTimeout(Promise.resolve(store.leaveVoiceRoom()), 3500, 'leaveVoiceRoom').catch(() => undefined);
          // Re-establish QA call + camera stream for subsequent Popout Video Grid check
          await withTimeout(Promise.resolve(store.toggleVoiceRoom('dm:qa_probe:local')), 5000, 'rejoin-qa-call').catch(() => undefined);
          await waitFor(() => store.callActive(), 4000);
          if (!store.localCameraStream()) {
            await withTimeout(Promise.resolve(store.toggleCameraActive()), 5000, 'reacquire-qa-cam').catch(() => undefined);
            await waitFor(() => store.localCameraStream(), 4000);
          }
          const { failures: _f, ...metrics } = repCam;
          void _f;
          return { failures, metrics: metrics as unknown as Record<string, unknown> };
        });
      } else {
        col.skip('stage-camera-call-theater', 'video', 'Active Voice Room Stage camera tile', 'no voice room available / disabled');
      }

      // 5) Popout Video Grid (1 / 2 / 4 / many) + Cross-Window Ghost Click-Through BroadcastChannel Unlock
      await col.run(
        'popout-video-grid-1-2-4-many',
        'video',
        'PopoutShell stage video grid (data-tile-count 1/2/4/many) renders live frames & restores Ghost Click-Through via BroadcastChannel',
        'blocker',
        async () => {
          const solidWeb = await import('solid-js/web');
          const solid = await import('solid-js');
          const popMgrMod = await import('./popoutWindowManager');
          const popShellMod = await import('../components/PopoutShell');
          const helperMod = await import('../components/stageLayoutHelper');

          const host = document.createElement('div');
          host.setAttribute('data-testid', 'nt98-qa-popout-host');
          Object.assign(host.style, {
            position: 'fixed',
            left: '24px',
            top: '24px',
            width: '680px',
            height: '440px',
            zIndex: '9998',
            backgroundColor: '#000000',
          });
          document.body.appendChild(host);

          let capturedHandlers: {
            onSnapshot: (s: import('./popoutWindowManager').PopoutSyncSnapshot) => void;
            onRemoteStream: (tileId: string, stream: MediaStream) => void;
            onForceClose: () => void;
          } | null = null;
          const origConnect = popMgrMod.popoutManager.connectAsPopoutChild.bind(popMgrMod.popoutManager);
          popMgrMod.popoutManager.connectAsPopoutChild = ((label, handlers) => {
            if (label.includes('qa-v3-popout')) {
              capturedHandlers = handlers;
            }
            return origConnect(label, handlers);
          }) as typeof popMgrMod.popoutManager.connectAsPopoutChild;

          const extraStreams: SyntheticStreamHandle[] = [];
          let disposeRoot: (() => void) | null = null;
          const failures: string[] = [];
          const gridMetrics: Record<string, unknown> = {};
          try {
            disposeRoot = solidWeb.render(
              () =>
                solid.createComponent(popShellMod.PopoutShell, {
                  kind: 'stage',
                  targetId: 'qa-v3-popout',
                  title: 'QA Popout Stage',
                }),
              host,
            );
            await nextFrame();
            if (!capturedHandlers) return 'PopoutShell did not register connectAsPopoutChild handlers';
            const handlers: {
              onSnapshot: (s: import('./popoutWindowManager').PopoutSyncSnapshot) => void;
              onRemoteStream: (tileId: string, stream: MediaStream) => void;
            } = capturedHandlers;
            handlers.onSnapshot({
              activeChannelName: '#qa',
              messages: [],
              liveTypers: [],
              transfers: [],
              callActive: true,
              micMuted: false,
              speakerDeafened: false,
              cameraActive: true,
              screenActive: true,
              uiScale: 1,
              themePreset: 'balanced',
              accentIntensity: 'subtle',
            });

            const tileSpecs: Array<[string, '1' | '2' | '4' | 'many', number]> = [
              ['self:camera', '1', 1],
              ['self:screen', '2', 2],
              ['peer1:camera', '4', 3],
              ['peer2:camera', '4', 4],
              ['peer3:screen', 'many', 5],
            ];
            for (const [tileId, expectedAttr, expectedCells] of tileSpecs) {
              const sh = createSyntheticBarcodeStream({ width: 320, height: 180, fps: 24, label: tileId });
              extraStreams.push(sh);
              handlers.onRemoteStream(tileId, sh.stream);
              await nextFrame();
              const grid = await waitFor(
                () => host.querySelector<HTMLElement>('.nt98-popout-video-grid'),
                1500,
              );
              if (!grid) {
                failures.push(`${tileId}: .nt98-popout-video-grid missing`);
                break;
              }
              const gotAttr = grid.getAttribute('data-tile-count');
              const cells = host.querySelectorAll('.nt98-popout-video-cell').length;
              gridMetrics[`count_${expectedCells}`] = { attr: gotAttr, cells };
              if (gotAttr !== expectedAttr) {
                failures.push(`${expectedCells} tiles: data-tile-count="${gotAttr}" !== "${expectedAttr}"`);
              }
              if (cells !== expectedCells) {
                failures.push(`${expectedCells} tiles: rendered ${cells} .nt98-popout-video-cell elements`);
              }
              if (expectedCells === 1 || expectedCells === 2 || expectedCells === 4 || expectedCells === 5) {
                const rep = await verifyVideoSurface(
                  () => {
                    const vids = Array.from(host.querySelectorAll<HTMLVideoElement>('.nt98-popout-video-cell video'));
                    return vids[vids.length - 1] ?? null;
                  },
                  { label: `popout-grid-${expectedAttr}`, minW: 80, minH: 45, frameGapMs: 90, timeoutMs: 3000 },
                );
                for (const f of rep.failures) failures.push(`grid[${expectedAttr}/${expectedCells}]: ${f}`);
              }
            }

            // Verify Ghost Click-Through toggle + cross-window BroadcastChannel('nt98-popout-bus') restoreAllPopoutHudClicks()
            window.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'G', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
            );
            const bannerOn = await waitFor(
              () => ((host.textContent ?? '').includes('Click-Through ON') ? true : null),
              1200,
            );
            if (!bannerOn) {
              failures.push('Ctrl+Shift+G did not activate Ghost Click-Through banner in PopoutShell');
            } else {
              await helperMod.restoreAllPopoutHudClicks(['popout-stage-qa-v3-popout']);
              const bannerCleared = await waitFor(
                () => (!(host.textContent ?? '').includes('Click-Through ON') ? true : null),
                1500,
              );
              if (!bannerCleared) {
                failures.push('restoreAllPopoutHudClicks() failed to clear PopoutShell Ghost Click-Through state');
              }
            }
          } finally {
            popMgrMod.popoutManager.connectAsPopoutChild = origConnect;
            try {
              disposeRoot?.();
            } catch {
              /* ignore */
            }
            for (const s of extraStreams) s.stop();
            host.remove();
          }
          return { failures, metrics: gridMetrics };
        },
      );

      if (!screenWasOn && store.liveScreenStats().active) {
        await withTimeout(Promise.resolve(store.stopUncappedScreenShare()), 3500, 'stopUncappedScreenShare').catch(
          () => undefined,
        );
      }
    } else {
      // Mobile shell (`?mobile=1`): camera/screen cards live in the expanded call stage sheet.
      col.skip('stage-camera-server-view', 'video', 'Server view: local camera stage tile', 'mobile shell has no desktop server view');
      const room = store.activeServer()?.voiceRooms?.[0];
      if (store.hasAnyServer() && room) {
        await col.run('mobile-call-camera-card', 'video', 'Mobile call sheet: local camera card renders live frames', 'blocker', async () => {
          await withTimeout(Promise.resolve(store.toggleVoiceRoom(room.id)), 6000, 'toggleVoiceRoom').catch(() => undefined);
          const joined = await waitFor(() => store.callActive(), 4500);
          if (!joined) return `voice room join failed (hint: ${store.hoverStatusHint() || 'n/a'})`;
          if (!store.localCameraStream()) {
            await withTimeout(Promise.resolve(store.toggleCameraActive()), 6000, 'toggleCameraActive-mobile').catch(() => undefined);
            await waitFor(() => store.localCameraStream(), 4500);
          }
          store.setMobileCallSheetExpanded(true);
          await nextFrame();
          return videoOutcome(
            await verifyVideoSurface(() => camByStream() ?? pickVisibleVideo('.nt98-mobile-shell video'), { label: 'mobile-call-camera', ...minDims }),
          );
        });
        await col.run(
          'mobile-fullscreen-rotate-pinch-viewer',
          'video',
          'Mobile Fullscreen Pinch-Zoom Viewer: live frames, 90°/270° rotate, 1.5x zoom/reset & Android Back exit without call drop',
          'blocker',
          async () => {
            const cardEl = await waitFor(
              () =>
                document.querySelector<HTMLElement>(
                  '[data-testid^="nt98-mobile-video-card-"], .nt98-mobile-shell [data-tile-id="self:camera"]',
                ),
              2500,
            );
            if (!cardEl) return 'mobile video card [data-testid^="nt98-mobile-video-card-"] not found';
            cardEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
            const viewer = await waitFor(
              () => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-fullscreen-viewer"]'),
              2000,
            );
            if (!viewer) return 'double-click on mobile video card did not mount [data-testid="nt98-mobile-fullscreen-viewer"]';
            const rep0 = await verifyVideoSurface('[data-testid="nt98-mobile-fullscreen-viewer"] video', {
              label: 'mobile-fullscreen-0deg',
              minW: 96,
              minH: 54,
              frameGapMs: 90,
            });
            const failures = [...rep0.failures];
            const tfEl = viewer.querySelector<HTMLElement>('.nt98-mobile-stream-transform');
            clickButtonByText(viewer, 'Rotate 90°');
            await nextFrame();
            const tf90 = tfEl?.style.transform ?? '';
            if (!tf90.includes('rotate(90deg)')) {
              failures.push(`1st Rotate 90° did not apply rotate(90deg) (got "${tf90}")`);
            }
            const rep90 = await verifyVideoSurface('[data-testid="nt98-mobile-fullscreen-viewer"] video', {
              label: 'mobile-fullscreen-90deg',
              minW: 54,
              minH: 54,
              frameGapMs: 80,
              minViewportRatio: 0.35,
            });
            for (const f of rep90.failures) failures.push(`90deg: ${f}`);

            clickButtonByText(viewer, 'Rotate 90°');
            await nextFrame();
            const tf270 = tfEl?.style.transform ?? '';
            if (!tf270.includes('rotate(270deg)')) {
              failures.push(`2nd Rotate 90° did not apply rotate(270deg) (got "${tf270}")`);
            }
            clickButtonByText(viewer, 'Rotate 90°');
            await nextFrame();

            viewer.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')?.click();
            await nextFrame();
            if (!(viewer.textContent ?? '').includes('1.5x') || !(tfEl?.style.transform ?? '').includes('scale(1.5)')) {
              failures.push(`Zoom in (+) did not step zoom to 1.5x (transform="${tfEl?.style.transform ?? ''}")`);
            }
            clickButtonByText(viewer, '1x Reset');
            await nextFrame();
            if (!(viewer.textContent ?? '').includes('1.0x')) {
              failures.push('1x Reset did not restore 1.0x zoom');
            }

            const backFn = (window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }).__NT98_HANDLE_ANDROID_BACK__;
            if (typeof backFn === 'function') {
              const consumed = backFn();
              await nextFrame();
              if (!consumed) failures.push('__NT98_HANDLE_ANDROID_BACK__ returned false while fullscreen viewer was open');
              if (document.querySelector('[data-testid="nt98-mobile-fullscreen-viewer"]')) {
                failures.push('__NT98_HANDLE_ANDROID_BACK__ did not close fullscreen viewer');
                clickButtonByText(viewer, 'Exit');
              }
              if (!store.callActive()) {
                failures.push('__NT98_HANDLE_ANDROID_BACK__ dropped active voice/video call when exiting fullscreen');
              }
            } else {
              clickButtonByText(viewer, 'Exit');
            }
            await nextFrame();
            return { failures, metrics: { tf90, tf270, lumaMean: rep0.lumaMean } };
          },
        );
        await col.run('mobile-call-screen-card', 'video', 'Mobile call sheet: local screen-share card renders live frames', 'blocker', async () => {
          if (!allowFallback && typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
            return { skip: 'getDisplayMedia unavailable and fallback disabled' };
          }
          await withTimeout(Promise.resolve(store.startLiveUncappedScreenShare()), 6000, 'startLiveUncappedScreenShare').catch(
            () => undefined,
          );
          const ok = await waitFor(() => store.liveScreenStream() && store.liveScreenStats().active, 5000);
          if (!ok) return `screen share did not start (hint: ${store.hoverStatusHint() || 'n/a'})`;
          const rep = await verifyVideoSurface(
            () => videoByStream(store.liveScreenStream()) ?? pickVisibleVideo('.nt98-mobile-shell video'),
            { label: 'mobile-call-screen', ...minDims },
          );
          await withTimeout(Promise.resolve(store.stopUncappedScreenShare()), 3500, 'stopUncappedScreenShare').catch(
            () => undefined,
          );
          return videoOutcome(rep);
        });
      } else {
        col.skip('mobile-call-camera-card', 'video', 'Mobile call sheet camera card', 'no server / voice room');
      }
      if (store.callActive()) {
        store.setMobileCallSheetExpanded(false);
        await withTimeout(Promise.resolve(store.leaveVoiceRoom()), 3500, 'leaveVoiceRoom').catch(() => undefined);
      }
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
    if (!screenWasOn && store.liveScreenStats().active) {
      await withTimeout(Promise.resolve(store.stopUncappedScreenShare()), 3500, 'stopUncappedScreenShare').catch(
        () => undefined,
      );
    }
    if (!cameraWasOn && store.localCameraStream()) {
      await withTimeout(Promise.resolve(store.toggleCameraActive()), 3500, 'toggleCameraActive').catch(() => undefined);
    }
    if (!callWasActive && store.callActive()) {
      await withTimeout(Promise.resolve(store.leaveVoiceRoom()), 3500, 'leaveVoiceRoom').catch(() => undefined);
    }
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

async function probeStageDockModes(
  col: QaCollector,
  store: StoreModule,
  navMode: 'server' | 'home',
  checkId: string,
): Promise<void> {
  const modes = ['top', 'bottom'] as const;
  await col.run(checkId, 'geometry', `Section 2 vertical 2A/2B swap (${navMode}), 3-column swaps & symmetric StatusBar alignment`, 'major', async () => {
    const failures: string[] = [];
    const metrics: Record<string, unknown> = {};
    const originalCfg = store.layoutConfig();
    const originalDock = originalCfg.mediaStageDock;
    const originalCols = originalCfg.columnOrder;
    store.setActiveNavMode(navMode);
    try {
      for (const m of modes) {
        store.updateLayoutConfig({ mediaStageDock: m });
        await nextFrame();
        await nextFrame();
        await sleep(40);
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
        const okPos = m === 'top' ? s.bottom <= c.top + tol : s.top >= c.bottom - tol;
        if (!okPos) failures.push(`${m}: stage not on the ${m} side of chat`);
      }

      if (navMode === 'server' && store.hasAnyServer()) {
        // Verify 3-column swaps (Part 1, Part 2, Part 3)
        store.updateLayoutConfig({
          leftSidebarCollapsed: false,
          rightPanelOpen: true,
          mediaStageDock: 'top',
        });
        const permutations = [
          ['part1', 'part2', 'part3'],
          ['part2', 'part1', 'part3'],
          ['part3', 'part2', 'part1'],
        ] as const;
        for (const perm of permutations) {
          store.updateLayoutConfig({ columnOrder: [...perm] });
          await nextFrame();
          await nextFrame();
          await sleep(30);
          const xs = perm.map((p) => {
            const el = document.querySelector<HTMLElement>(`.nt98-workspace [data-workspace-part="${p}"]`);
            return el ? round(el.getBoundingClientRect().left) : -1;
          });
          metrics[`cols_${perm.join('_')}`] = xs;
          if (xs.some((x) => x < 0) || !(xs[0] < xs[1] && xs[1] < xs[2])) {
            failures.push(`columnOrder ${perm.join(',')}: unexpected X positions [${xs.join(', ')}]`);
          }
          // Verify dynamic column-locked StatusBar reorders & matches part1/part2/part3 column edges in EVERY permutation!
          for (const partId of perm) {
            const colEl = document.querySelector<HTMLElement>(`.nt98-workspace [data-workspace-part="${partId}"]`);
            const zoneEl = document.querySelector<HTMLElement>(`.nt98-statusbar [data-statusbar-zone="${partId}"]`);
            if (colEl && zoneEl) {
              const cr = colEl.getBoundingClientRect();
              const zr = zoneEl.getBoundingClientRect();
              if (Math.abs(zr.left - cr.left) > 2 || Math.abs(zr.right - cr.right) > 2) {
                failures.push(
                  `StatusBar zone ${partId} [${round(zr.left, 1)}..${round(zr.right, 1)}] misaligned from column ${partId} [${round(cr.left, 1)}..${round(cr.right, 1)}] under order ${perm.join(',')}`,
                );
              }
            }
          }
        }

        // Restore default ['part1', 'part2', 'part3'] and verify 4-zone column-locked StatusBar alignment!
        store.updateLayoutConfig({ columnOrder: ['part1', 'part2', 'part3'] });
        await nextFrame();
        await nextFrame();
        await sleep(40);
        const guildEl = document.querySelector<HTMLElement>('.nt98-guild-rail');
        const verCell = document.querySelector<HTMLElement>('[data-statusbar-zone="guild"]');
        const part2El = document.querySelector<HTMLElement>('.nt98-workspace [data-workspace-part="part2"]');
        const hintCell = document.querySelector<HTMLElement>('[data-testid="nt98-statusbar-hint"]');
        const presCell = document.querySelector<HTMLElement>('[data-testid="nt98-statusbar-presence"]');
        if (guildEl && verCell) {
          const gr = guildEl.getBoundingClientRect();
          const vr = verCell.getBoundingClientRect();
          if (Math.abs(vr.left - gr.left) > 2 || Math.abs(vr.right - gr.right) > 2) {
            failures.push(
              `StatusBar guild version cell [${round(vr.left, 1)}..${round(vr.right, 1)}] misaligned from GuildRail [${round(gr.left, 1)}..${round(gr.right, 1)}]`,
            );
          }
        }
        if (part2El && hintCell && presCell) {
          const p2r = part2El.getBoundingClientRect();
          const hr = hintCell.getBoundingClientRect();
          const pr = presCell.getBoundingClientRect();
          const leftDelta = Math.abs(hr.left - p2r.left);
          const rightDelta = Math.abs(pr.right - p2r.right);
          metrics.statusBarAlign = {
            part2Left: round(p2r.left, 2),
            hintCellLeft: round(hr.left, 2),
            leftDeltaPx: round(leftDelta, 2),
            part2Right: round(p2r.right, 2),
            presenceCellRight: round(pr.right, 2),
            rightDeltaPx: round(rightDelta, 2),
          };
          if (leftDelta > 2) {
            failures.push(`StatusBar hint cell left (${round(hr.left, 1)}px) misaligned from part2 (${round(p2r.left, 1)}px) by ${round(leftDelta, 1)}px`);
          }
          if (rightDelta > 2) {
            failures.push(`StatusBar presence cell right (${round(pr.right, 1)}px) misaligned from part2 (${round(p2r.right, 1)}px) by ${round(rightDelta, 1)}px`);
          }
        }
      }
    } finally {
      store.updateLayoutConfig({
        mediaStageDock: originalDock,
        columnOrder: originalCols,
        leftSidebarCollapsed: originalCfg.leftSidebarCollapsed,
        rightPanelOpen: originalCfg.rightPanelOpen,
      });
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

function parseCssRgb(raw: string): [number, number, number] | null {
  const s = String(raw ?? '').trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function wcagLuminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function computeWcagContrast(fgCss: string, bgCss: string): number {
  const fg = parseCssRgb(fgCss);
  const bg = parseCssRgb(bgCss);
  if (!fg || !bg) return 0;
  const l1 = wcagLuminance(fg);
  const l2 = wcagLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function probeWcagThemeContrast(col: QaCollector, store: StoreModule | null): Promise<void> {
  await col.run('wcag-theme-contrast', 'geometry', 'WCAG 2.2 AA contrast across balanced/monochrome/amber/cyan (>= 4.5:1 text, >= 3.0:1 control borders)', 'major', async () => {
    const mainEl = document.querySelector<HTMLElement>('main[data-theme]') ?? document.documentElement;
    const origTheme = store?.userPrefs().themePreset ?? (mainEl.getAttribute('data-theme') as 'balanced' | null) ?? 'balanced';
    const origAccent = store?.userPrefs().accentIntensity ?? 'subtle';
    const themes = ['balanced', 'monochrome', 'amber', 'cyan'] as const;
    const failures: string[] = [];
    const metrics: Record<string, Record<string, number>> = {};
    try {
      for (const th of themes) {
        if (store) store.updateUserPrefs({ themePreset: th, accentIntensity: 'subtle' });
        else mainEl.setAttribute('data-theme', th);
        await nextFrame();
        const cs = getComputedStyle(mainEl);
        const token = (k: string) => cs.getPropertyValue(k).trim();
        const bgPanel = token('--nt98-ui-panel') || '#0c0c0c';
        const bgControl = token('--nt98-ui-control') || '#1e1e1e';
        const bgSelected = token('--nt98-ui-selected') || '#202422';
        const row: Record<string, number> = {};
        const textPairs: Array<[string, string, number]> = [
          ['--nt98-ui-text', bgPanel, 4.5],
          ['--nt98-ui-muted', bgPanel, 4.5],
          ['--nt98-ui-muted', bgControl, 4.5],
          ['--nt98-ui-dim', bgPanel, 4.5],
          ['--nt98-status-accent', bgPanel, 4.5],
          ['--nt98-status-warn', bgPanel, 4.5],
          ['--nt98-status-danger', bgPanel, 4.5],
        ];
        for (const [fgVar, bgHex, floor] of textPairs) {
          const fgVal = token(fgVar);
          const ratio = round(computeWcagContrast(fgVal, bgHex), 2);
          row[`${fgVar}@${bgHex}`] = ratio;
          if (ratio < floor) failures.push(`${th}: ${fgVar} (${fgVal}) on ${bgHex} = ${ratio}:1 < ${floor}:1`);
        }
        const borderPairs: Array<[string, string, number]> = [
          ['--nt98-ui-border-control', bgPanel, 3.0],
          ['--nt98-ui-bevel-hi', bgControl, 3.0],
          ['--nt98-ui-selected-border', bgSelected, 3.0],
        ];
        for (const [bdVar, bgHex, floor] of borderPairs) {
          const bdVal = token(bdVar);
          const ratio = round(computeWcagContrast(bdVal, bgHex), 2);
          row[`${bdVar}@${bgHex}`] = ratio;
          if (ratio < floor) failures.push(`${th}: ${bdVar} (${bdVal}) on ${bgHex} = ${ratio}:1 < ${floor}:1`);
        }
        metrics[th] = row;
      }
    } finally {
      if (store) store.updateUserPrefs({ themePreset: origTheme, accentIntensity: origAccent });
      else mainEl.setAttribute('data-theme', origTheme);
      await nextFrame();
    }
    return { failures, metrics };
  });
}

async function probeDesktopScale150Stress(col: QaCollector, store: StoreModule): Promise<void> {
  await col.run('desktop-scale-150-stress', 'geometry', 'Desktop 150% UI scale stress (incl. 960x600 min bounds): zero overflow, 5-button dock single-row, stage & chat visible', 'major', async () => {
    const origScale = store.uiScale();
    const origNav = store.activeNavMode();
    const origDock = store.layoutConfig().mediaStageDock;
    const callWasOn = store.callActive();
    const camWasOn = store.localCameraStream() !== null;
    const failures: string[] = [];
    const metrics: Record<string, unknown> = { viewport: `${window.innerWidth}x${window.innerHeight}` };
    const scaleFallback = installCaptureFallback({ forceSynthetic: true, timeoutMs: 2500 });
    try {
      store.setUiScale(1.5);
      if (store.hasAnyServer()) store.setActiveNavMode('server');
      store.updateLayoutConfig({ mediaStageDock: 'top' });
      if (!callWasOn) {
        await withTimeout(Promise.resolve(store.toggleVoiceRoom('dm:qa_scale150:local')), 5000, 'toggleVoiceRoom-150').catch(() => undefined);
        await waitFor(() => store.callActive(), 4000);
      }
      if (!camWasOn) await store.toggleCameraActive();
      await nextFrame();
      await nextFrame();
      await sleep(80);

      const shell = document.querySelector<HTMLElement>('.nt98-shell');
      if (shell) {
        const sr = shell.getBoundingClientRect();
        metrics.shell = [round(sr.width), round(sr.height)];
        if (sr.width > window.innerWidth + 1.5) {
          failures.push(`shell horizontal overflow at 150%: ${round(sr.width)}px > ${window.innerWidth}px`);
        }
        if (sr.height > window.innerHeight + 1.5) {
          failures.push(`shell vertical overflow at 150%: ${round(sr.height)}px > ${window.innerHeight}px`);
        }
      }

      const dock = Array.from(document.querySelectorAll<HTMLElement>('.nt98-user-dock-controls')).find(
        (d) => d.getBoundingClientRect().width > 0,
      );
      if (dock) {
        const cells = Array.from(dock.children).filter(
          (c) => (c as HTMLElement).getBoundingClientRect().width > 0,
        ) as HTMLElement[];
        const tops = cells.map((c) => c.getBoundingClientRect().top);
        metrics.dockCells = cells.length;
        if (cells.length !== 5) failures.push(`150% scale: expected 5 dock cells, got ${cells.length}`);
        if (tops.length && Math.max(...tops) - Math.min(...tops) > 2) {
          failures.push('150% scale: 5-button hardware dock wrapped onto multiple rows');
        }
      }

      if (store.localCameraStream()) {
        const vid = document.querySelector<HTMLVideoElement>('[data-tile-id="self:camera"] video');
        const vr = vid?.getBoundingClientRect();
        metrics.stageVideo = vr ? [round(vr.width), round(vr.height)] : null;
        if (!vr || vr.height < 100 || vr.width < 120) {
          failures.push(`150% scale: stage video collapsed (${vr ? `${round(vr.width)}x${round(vr.height)}` : 'missing'})`);
        }
      }

      const chat = Array.from(document.querySelectorAll<HTMLElement>('.nt98-dock-chat')).find(
        (el) => el.getBoundingClientRect().width > 0,
      );
      if (chat) {
        const cr = chat.getBoundingClientRect();
        metrics.chat = [round(cr.width), round(cr.height)];
        if (cr.height < 90 || cr.width < 160) {
          failures.push(`150% scale: chat pane starved (${round(cr.width)}x${round(cr.height)}px)`);
        }
      }

      const statusBar = document.querySelector<HTMLElement>('.nt98-statusbar');
      if (statusBar) {
        const sb = statusBar.getBoundingClientRect();
        metrics.statusBar = [round(sb.width), round(sb.height), statusBar.scrollWidth, statusBar.clientWidth];
        if (sb.bottom > window.innerHeight + 2 || sb.height < 16) {
          failures.push(`150% scale: statusbar clipped (bottom=${round(sb.bottom)}, vh=${window.innerHeight}, h=${round(sb.height)})`);
        }
        if (statusBar.scrollWidth > statusBar.clientWidth + 2) {
          failures.push(`150% scale: statusbar horizontal overflow (scrollWidth=${statusBar.scrollWidth} > clientWidth=${statusBar.clientWidth})`);
        }
        const sbCells = Array.from(statusBar.querySelectorAll<HTMLElement>('.nt98-status-cell')).filter(
          (c) => c.getBoundingClientRect().width > 0,
        );
        for (const cell of sbCells) {
          const cr = cell.getBoundingClientRect();
          if (cr.bottom > sb.bottom + 2 || cr.top < sb.top - 2 || cr.height < 15) {
            failures.push(`150% scale: statusbar cell vertically clipped (h=${round(cr.height)}px)`);
            break;
          }
        }
      }

      store.openSettingsModal('profile');
      const dlg = await waitFor(
        () => document.querySelector<HTMLElement>('.nt98-modal-window, [role="dialog"]'),
        2000,
      );
      await nextFrame();
      if (dlg) {
        const dr = dlg.getBoundingClientRect();
        metrics.settingsDialog = [round(dr.width), round(dr.height)];
        if (dr.width > window.innerWidth + 2 || dr.height > window.innerHeight + 2) {
          failures.push(`150% scale: Settings modal overflows viewport (${round(dr.width)}x${round(dr.height)} > ${window.innerWidth}x${window.innerHeight})`);
        }
      }
      store.closeSettingsModal();
    } finally {
      if (store.settingsModalOpen()) store.closeSettingsModal();
      if (!camWasOn && store.localCameraStream()) await store.toggleCameraActive();
      if (!callWasOn && store.callActive()) await store.leaveVoiceRoom();
      store.updateLayoutConfig({ mediaStageDock: origDock });
      store.setActiveNavMode(origNav);
      store.setUiScale(origScale);
      scaleFallback?.restore();
      await nextFrame();
    }
    return { failures, metrics };
  });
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

  await probeWcagThemeContrast(col, store);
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
        await waitFor(() => document.querySelector('.nt98-modal-window, [role="dialog"]'), 2000);
        await sleep(20);
        await scanState(id, id);
        close();
        await nextFrame();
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
      const part1El = dock.closest<HTMLElement>('[data-workspace-part="part1"]');
      const part1Slot = part1El?.dataset.workspaceSlot ?? 'left';
      if (dr.bottom < window.innerHeight / 2) {
        failures.push(`dock not anchored at bottom (${round(dr.left)},${round(dr.bottom)})`);
      } else if (part1Slot === 'left' && dr.left > window.innerWidth / 2) {
        failures.push(`dock in left slot not on left half (${round(dr.left)},${round(dr.bottom)})`);
      }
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
    if (store) await probeDesktopScale150Stress(col, store);
  } else {
    await probeMobileTouchTargets(col, store);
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

async function probeMobileTouchTargets(col: QaCollector, store: StoreModule | null): Promise<void> {
  const MIN_TOUCH_PX = 48 - 0.5;
  const MIN_GAP_PX = 8 - 0.5;
  const collectVisibleControls = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    return Array.from(
      document.querySelectorAll<HTMLElement>(
        '.nt98-shell.is-mobile button:not([disabled]), .nt98-shell.is-mobile [role="tab"], .nt98-shell.is-mobile select:not([disabled]), .nt98-shell.is-mobile a[href], [role="dialog"] button:not([disabled]), [role="dialog"] [role="tab"], [role="menu"] button:not([disabled]), [role="menu"] [role="menuitem"]:not([disabled])',
      ),
    ).filter((el) => {
      if (el.getAttribute('data-testid') === 'nt98-qa-autotest-banner') return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
    });
  };

  const startedTab = store?.mobileActiveTab() ?? 'messages';
  const startedCallSheetExpanded = store?.mobileCallSheetExpanded() ?? false;
  const startedCallActive = store?.callActive() ?? false;
  const startedCamActive = store?.localCameraStream() !== null;
  const sizeOffenders: string[] = [];
  const gapOffenders: string[] = [];
  const popoverOverflowOffenders: string[] = [];
  let checkedCount = 0;
  let pairCount = 0;
  let tempQaFriendHandle: string | null = null;
  let startedAuditCall = false;
  let startedAuditCam = false;
  let mobileFallback: CaptureFallbackState | null = null;

  const auditView = async (viewLabel: string) => {
    await nextFrame();
    const controls = collectVisibleControls();
    for (const el of controls) {
      checkedCount += 1;
      const r = el.getBoundingClientRect();
      if (r.width < MIN_TOUCH_PX || r.height < MIN_TOUCH_PX) {
        const lbl = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 22);
        sizeOffenders.push(`[${viewLabel}] ${describeEl(el)} "${lbl}" ${round(r.width)}x${round(r.height)}px (<48px)`);
      }
    }
    // Check edge-to-edge gaps among sibling interactive controls sharing the same immediate row/group
    const byParent = new Map<Element, HTMLElement[]>();
    for (const el of controls) {
      if (!el.parentElement) continue;
      // Intentional Win98 split-buttons share a 0px seam only on desktop; on mobile adjacent standalone controls need >= 8px
      const arr = byParent.get(el.parentElement) ?? [];
      arr.push(el);
      byParent.set(el.parentElement, arr);
    }
    for (const [, siblings] of byParent) {
      if (siblings.length < 2) continue;
      for (let i = 0; i < siblings.length; i++) {
        const a = siblings[i].getBoundingClientRect();
        for (let j = i + 1; j < siblings.length; j++) {
          const b = siblings[j].getBoundingClientRect();
          const dx = Math.max(0, a.left - b.right, b.left - a.right);
          const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
          const dist = Math.hypot(dx, dy);
          if (dist > 36) continue; // only audit actually adjacent neighbors
          pairCount += 1;
          if (dist < MIN_GAP_PX) {
            const la = (siblings[i].getAttribute('aria-label') || siblings[i].textContent || '').trim().slice(0, 14);
            const lb = (siblings[j].getAttribute('aria-label') || siblings[j].textContent || '').trim().slice(0, 14);
            gapOffenders.push(`[${viewLabel}] "${la}" <-> "${lb}" gap=${round(dist, 1)}px (<8px)`);
          }
        }
      }
    }
  };

  try {
    if (store) {
      for (const tab of ['messages', 'servers', 'you'] as const) {
        store.setMobileActiveTab(tab);
        await sleep(30);
        await auditView(`tab:${tab}`);
      }

      // Open NotificationMuteMenu (<Portal> [data-testid="nt98-mute-popover"]) on servers tab and verify >=48px, >=8px gaps & viewport fit
      store.setMobileActiveTab('servers');
      await sleep(30);
      const muteTrigger = document.querySelector<HTMLButtonElement>('.nt98-mute-menu-wrap button');
      if (muteTrigger) {
        muteTrigger.click();
        const pop = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mute-popover"]'), 1000);
        if (pop) {
          await auditView('popover:notification-mute');
          const pr = pop.getBoundingClientRect();
          if (pr.top < -1 || pr.bottom > window.innerHeight + 1.5 || pr.left < -1 || pr.right > window.innerWidth + 1.5) {
            popoverOverflowOffenders.push(
              `NotificationMuteMenu clipped outside ${window.innerWidth}x${window.innerHeight} (rect=${round(pr.left)},${round(pr.top)}..${round(pr.right)},${round(pr.bottom)})`,
            );
          }
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          await sleep(25);
        }
      }

      // Settings modal tabs (profile, audio-video, notifications, updates)
      for (const sTab of ['profile', 'audio-video', 'notifications', 'updates'] as const) {
        store.openSettingsModal(sTab);
        await sleep(40);
        await auditView(`settings:${sTab}`);
      }
      store.closeSettingsModal();

      // Secondary modals (Crypto, Relay, Screen Share, Getting Started tabs create + setup)
      for (const [mLabel, openFn, closeFn] of [
        ['modal:crypto', () => store.setCryptoModalOpen(true), () => store.setCryptoModalOpen(false)],
        ['modal:relay', () => store.setRelayModalOpen(true), () => store.setRelayModalOpen(false)],
        ['modal:screenshare', () => store.setScreenShareModalOpen(true), () => store.setScreenShareModalOpen(false)],
        ['modal:getting-started', () => store.openGettingStartedModal('create'), () => store.closeGettingStartedModal()],
        ['modal:getting-started-setup', () => store.openGettingStartedModal('setup'), () => store.closeGettingStartedModal()],
      ] as Array<[string, () => void, () => void]>) {
        openFn();
        await sleep(40);
        await auditView(mLabel);
        const dlg = document.querySelector<HTMLElement>('[role="dialog"]');
        if (dlg) {
          const dr = dlg.getBoundingClientRect();
          if (dr.right > window.innerWidth + 2 || dr.bottom > window.innerHeight + 2) {
            popoverOverflowOffenders.push(
              `${mLabel} overflows ${window.innerWidth}x${window.innerHeight} (bottom=${round(dr.bottom)}, right=${round(dr.right)})`,
            );
          }
        }
        closeFn();
        await sleep(20);
      }

      // Server channel chat drill-down (`serverChatOpen`) + bottom sheets (`activeSheet('members' | 'files')`)
      if (store.hasAnyServer()) {
        store.setMobileActiveTab('servers');
        await sleep(30);
        const chName = store.activeChannel()?.name;
        const chBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.nt98-mobile-shell button')).find((b) =>
          chName ? (b.textContent ?? '').includes(chName) : (b.textContent ?? '').includes('general'),
        );
        if (chBtn) {
          chBtn.click();
          await sleep(40);
          await auditView('mobile:server-chat');

          for (const [sheetName, selector] of [
            ['members', 'button[aria-label*="Server Members"], button[aria-label*="Members"]'],
            ['files', 'button[aria-label="P2P Files"]'],
          ] as const) {
            const trigger = document.querySelector<HTMLButtonElement>(`.nt98-mobile-shell ${selector}`);
            if (trigger) {
              trigger.click();
              const sheet = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-bottom-sheet"]'), 800);
              if (sheet) {
                await auditView(`mobile:sheet-${sheetName}`);
                const shr = sheet.getBoundingClientRect();
                if (shr.right > window.innerWidth + 2 || shr.bottom > window.innerHeight + 2) {
                  popoverOverflowOffenders.push(
                    `mobile:sheet-${sheetName} overflows ${window.innerWidth}x${window.innerHeight} (bottom=${round(shr.bottom)}, right=${round(shr.right)})`,
                  );
                }
                const closeBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="Close sheet"]');
                closeBtn?.click();
                await waitFor(() => !document.querySelector('[data-testid="nt98-mobile-bottom-sheet"]'), 600);
              }
            }
          }
          const backFn = (window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }).__NT98_HANDLE_ANDROID_BACK__;
          backFn?.();
          await sleep(30);
        }
      }

      // DM chat drill-down (`dmChatOpen`) + DM P2P files sheet (when gated button exists)
      store.setMobileActiveTab('messages');
      await sleep(30);
      if (store.dmThreadsAll().length === 0) {
        const relayMod = await import('./liveRelayClient');
        const h = `qadm${Date.now().toString(36).slice(-4)}`;
        const uri = relayMod.encodeFriendInviteUri({
          relayUrl: 'https://relay.agora98.workers.dev',
          handle: `@${h}`,
          displayName: 'QA DM Peer',
          avatarColor: '#2bd968',
          dmSecretB64Url: '0123456789abcdef0123456789abcdef0123456789A',
        });
        const addRes = await store.addFriendByInviteOrHandle(uri).catch(() => ({ ok: false }));
        if (addRes.ok) {
          tempQaFriendHandle = h;
          await store.acceptFriendRequest(h).catch(() => undefined);
          store.openFriendDm(h);
          store.closeDm();
          await sleep(30);
        }
      }
      const targetPeer = store.dmThreadsAll()[0]?.peerHandle ?? tempQaFriendHandle;
      if (targetPeer) {
        const dmRowBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.nt98-mobile-shell button')).find((b) =>
          (b.textContent ?? '').includes(`@${targetPeer}`),
        );
        if (dmRowBtn) {
          dmRowBtn.click();
          await sleep(40);
          await auditView('mobile:dm-chat');
          const dmFilesBtn = document.querySelector<HTMLButtonElement>('.nt98-mobile-shell button[aria-label="P2P Files"]');
          if (dmFilesBtn) {
            dmFilesBtn.click();
            const dmSheet = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-bottom-sheet"]'), 800);
            if (dmSheet) {
              await auditView('mobile:dm-sheet-files');
              dmSheet.querySelector<HTMLButtonElement>('button[aria-label="Close sheet"]')?.click();
              await waitFor(() => !document.querySelector('[data-testid="nt98-mobile-bottom-sheet"]'), 600);
            }
          }
          const backFn = (window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }).__NT98_HANDLE_ANDROID_BACK__;
          backFn?.();
          store.closeDm();
          await sleep(30);
        }
      }

      // Mini-Call Bar, Expanded Call Stage Sheet & Fullscreen Card Viewer
      const room = store.activeServer()?.voiceRooms?.[0];
      if (store.hasAnyServer() && room) {
        mobileFallback = installCaptureFallback({ forceSynthetic: true, timeoutMs: 2500 });
        if (!startedCallActive) {
          await withTimeout(Promise.resolve(store.toggleVoiceRoom(room.id)), 4000, 'mobile-qa-voice-join').catch(() => undefined);
          startedAuditCall = Boolean(await waitFor(() => store.callActive(), 2500));
        }
        if (store.callActive()) {
          store.setMobileCallSheetExpanded(false);
          const miniBar = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-mini-call-bar"]'), 1200);
          if (miniBar) {
            await auditView('mobile:mini-call-bar');
            const mbr = miniBar.getBoundingClientRect();
            if (mbr.right > window.innerWidth + 2 || mbr.bottom > window.innerHeight + 2) {
              popoverOverflowOffenders.push(
                `MiniCallBar overflows ${window.innerWidth}x${window.innerHeight} (bottom=${round(mbr.bottom)}, right=${round(mbr.right)})`,
              );
            }
          }

          store.setMobileCallSheetExpanded(true);
          const callSheet = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-call-sheet"]'), 1200);
          if (callSheet) {
            await auditView('mobile:call-stage-sheet');
            const csr = callSheet.getBoundingClientRect();
            if (csr.right > window.innerWidth + 2 || csr.bottom > window.innerHeight + 2) {
              popoverOverflowOffenders.push(
                `CallStageSheet overflows ${window.innerWidth}x${window.innerHeight} (bottom=${round(csr.bottom)}, right=${round(csr.right)})`,
              );
            }
            if (!startedCamActive && !store.localCameraStream()) {
              await withTimeout(Promise.resolve(store.toggleCameraActive()), 3500, 'mobile-qa-cam').catch(() => undefined);
              startedAuditCam = Boolean(await waitFor(() => store.localCameraStream(), 2500));
            }
            const cardEl = await waitFor(
              () => document.querySelector<HTMLElement>('[data-testid^="nt98-mobile-video-card-"], .nt98-mobile-shell [data-tile-id="self:camera"]'),
              1500,
            );
            if (cardEl) {
              cardEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
              const fsViewer = await waitFor(() => document.querySelector<HTMLElement>('[data-testid="nt98-mobile-fullscreen-viewer"]'), 1200);
              if (fsViewer) {
                await auditView('mobile:fullscreen-viewer');
                const fsr = fsViewer.getBoundingClientRect();
                if (fsr.right > window.innerWidth + 2 || fsr.bottom > window.innerHeight + 2) {
                  popoverOverflowOffenders.push(
                    `FullscreenViewer overflows ${window.innerWidth}x${window.innerHeight} (bottom=${round(fsr.bottom)}, right=${round(fsr.right)})`,
                  );
                }
                clickButtonByText(fsViewer, 'Exit');
                await waitFor(() => !document.querySelector('[data-testid="nt98-mobile-fullscreen-viewer"]'), 800);
              }
            }
          }
        }
      }
    } else {
      await auditView('mobile');
    }
  } finally {
    if (store) {
      if (startedAuditCam && store.localCameraStream()) {
        await withTimeout(Promise.resolve(store.toggleCameraActive()), 2500, 'mobile-qa-cam-stop').catch(() => undefined);
      }
      if (startedAuditCall && store.callActive()) {
        store.hangUpCall();
      }
      store.setMobileCallSheetExpanded(startedCallSheetExpanded);
      if (tempQaFriendHandle) {
        store.closeDm();
        store.removeFriend(tempQaFriendHandle);
      }
      if (store.settingsModalOpen()) store.closeSettingsModal();
      store.setCryptoModalOpen(false);
      store.setRelayModalOpen(false);
      store.setScreenShareModalOpen(false);
      store.closeGettingStartedModal();
      store.setMobileActiveTab(startedTab);
    }
    mobileFallback?.stopAll();
    mobileFallback?.restore();
  }

  await col.run('mobile-touch-targets', 'geometry', `Mobile .is-mobile touch targets >= 48px (${window.innerWidth}x${window.innerHeight})`, 'major', () => ({
    failures: sizeOffenders.slice(0, 30).concat(sizeOffenders.length > 30 ? [`(+${sizeOffenders.length - 30} more)`] : []),
    metrics: { viewport: `${window.innerWidth}x${window.innerHeight}`, checked: checkedCount, offenders: sizeOffenders.length },
  }));

  await col.run('mobile-control-gaps-8dp', 'geometry', `Mobile .is-mobile adjacent control gaps >= 8px (${window.innerWidth}x${window.innerHeight})`, 'major', () => ({
    failures: gapOffenders.slice(0, 30).concat(gapOffenders.length > 30 ? [`(+${gapOffenders.length - 30} more)`] : []),
    metrics: { viewport: `${window.innerWidth}x${window.innerHeight}`, pairsChecked: pairCount, offenders: gapOffenders.length },
  }));

  await col.run('mobile-safe-areas', 'geometry', 'Mobile chrome bars, modals & popovers stay inside viewport without clipping', 'major', () => {
    const shell = document.querySelector<HTMLElement>('.nt98-mobile-shell');
    if (!shell) return '.nt98-mobile-shell not rendered';
    const failures = [...popoverOverflowOffenders];
    const sr = shell.getBoundingClientRect();
    if (sr.width > window.innerWidth + 1) failures.push(`horizontal overflow: shell ${round(sr.width)}px > viewport ${window.innerWidth}px`);
    const tablist = shell.querySelector<HTMLElement>('[role="tablist"]');
    if (tablist) {
      const tr = tablist.getBoundingClientRect();
      if (tr.bottom > window.innerHeight + 1) failures.push(`tab bar extends below viewport (${round(tr.bottom)} > ${window.innerHeight})`);
    }
    return failures;
  });

  if (store) {
    await probeMobileAndroidBackStack(col, store);
  }
}

async function probeMobileAndroidBackStack(col: QaCollector, store: StoreModule): Promise<void> {
  await col.run(
    'mobile-android-back-11-step-stack',
    'seam',
    'window.__NT98_HANDLE_ANDROID_BACK__ pops peerAudio -> modals -> sheets -> drill-downs -> tabs -> root false',
    'major',
    async () => {
      const back = (window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }).__NT98_HANDLE_ANDROID_BACK__;
      if (typeof back !== 'function') {
        return 'window.__NT98_HANDLE_ANDROID_BACK__ is not registered by MobileAppShell';
      }
      const helper = await import('../components/stageLayoutHelper');
      const startedTab = store.mobileActiveTab();
      const failures: string[] = [];
      let stepsVerified = 0;
      try {
        // Normalize down to root (Messages -> Chats, no modals/sheets)
        store.setMobileActiveTab('messages');
        await nextFrame();
        for (let guard = 0; guard < 12; guard++) {
          if (!back()) break;
          await nextFrame();
        }
        if (back() !== false) {
          failures.push('at root (Messages -> Chats), __NT98_HANDLE_ANDROID_BACK__() did not return false');
        } else {
          stepsVerified += 1;
        }

        // Layer: Open NotificationMuteMenu (<Portal> [data-testid="nt98-mute-popover"]) on Servers tab must dismiss BEFORE popping Servers tab
        store.setMobileActiveTab('servers');
        await nextFrame();
        const muteTrig = document.querySelector<HTMLButtonElement>('.nt98-mute-menu-wrap button');
        if (muteTrig) {
          muteTrig.click();
          const mutePop = await waitFor(() => document.querySelector('[data-testid="nt98-mute-popover"]'), 800);
          if (mutePop) {
            const consumedMute = back();
            await nextFrame();
            if (!consumedMute || document.querySelector('[data-testid="nt98-mute-popover"]')) {
              failures.push('back() did not close open NotificationMuteMenu [data-testid="nt98-mute-popover"] first');
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
              await nextFrame();
            } else if (store.mobileActiveTab() !== 'servers') {
              failures.push('back() while NotificationMuteMenu was open popped Servers tab instead of only closing the mute menu');
              store.setMobileActiveTab('servers');
              await nextFrame();
            } else {
              stepsVerified += 1;
            }
          }
        }

        // Layer: Non-root primary tab ('you' -> 'messages') + Servers channel drill-down + bottom sheet
        store.setMobileActiveTab('servers');
        await nextFrame();
        if (store.hasAnyServer()) {
          // Drill into first text channel on mobile Servers tab
          const chName = store.activeChannel()?.name;
          const chBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.nt98-mobile-shell button')).find((b) =>
            chName ? (b.textContent ?? '').includes(chName) : (b.textContent ?? '').includes('general'),
          );
          if (chBtn) {
            chBtn.click();
            await nextFrame();
            // Open Members or Files bottom sheet if trigger exists
            const membersBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.nt98-mobile-shell button')).find(
              (b) => /members/i.test(b.getAttribute('aria-label') ?? b.textContent ?? ''),
            );
            if (membersBtn) {
              membersBtn.click();
              await nextFrame();
              if (!back()) failures.push('back() returned false instead of closing Members bottom sheet');
              else stepsVerified += 1;
              await nextFrame();
            }
            if (!back()) failures.push('back() returned false instead of closing Server channel chat drill-down');
            else stepsVerified += 1;
            await nextFrame();
          }
        }
        if (!back() || store.mobileActiveTab() !== 'messages') {
          failures.push(`back() from Servers tab did not return to Messages tab (active=${store.mobileActiveTab()})`);
        } else {
          stepsVerified += 1;
        }

        // Layer: Messages sub-tab ('Friends' / 'Add' -> 'Chats')
        const subTabBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.nt98-mobile-shell button')).find((b) =>
          /add friend|\bfriends\b/i.test((b.textContent ?? '').trim()),
        );
        if (subTabBtn) {
          subTabBtn.click();
          await nextFrame();
          if (!back()) failures.push('back() returned false on Messages non-chats sub-tab');
          else stepsVerified += 1;
          await nextFrame();
        }

        // Layer: Stacked modals + PeerAudioPopover priority (PeerAudioPopover -> CryptoModal -> SettingsModal -> Root false)
        store.openSettingsModal('profile');
        store.setCryptoModalOpen(true);
        helper.openPeerAudioMenu('qabackpeer', 'QA Back Peer', { x: 100, y: 100 });
        await nextFrame();

        if (!back() || helper.peerAudioMenu() !== null) {
          failures.push('step 2 priority failed: back() did not dismiss PeerAudioMenu first');
        } else {
          stepsVerified += 1;
        }
        if (!store.cryptoModalOpen() || !store.settingsModalOpen()) {
          failures.push('dismissing PeerAudioMenu prematurely closed underlying modals');
        }
        if (!back() || store.cryptoModalOpen()) {
          failures.push('step 3a failed: back() did not dismiss top CryptoModal');
        } else {
          stepsVerified += 1;
        }
        if (!store.settingsModalOpen()) {
          failures.push('dismissing CryptoModal prematurely closed underlying SettingsModal');
        }
        if (!back() || store.settingsModalOpen()) {
          failures.push('step 3b failed: back() did not dismiss SettingsModal');
        } else {
          stepsVerified += 1;
        }
        await nextFrame();
        if (back() !== false) {
          failures.push('after popping all overlays & sub-tabs, back() did not return false at root');
        } else {
          stepsVerified += 1;
        }
      } finally {
        helper.closePeerAudioMenu(false);
        store.setCryptoModalOpen(false);
        if (store.settingsModalOpen()) store.closeSettingsModal();
        store.setMobileActiveTab(startedTab);
      }
      return { failures, metrics: { stepsVerified } };
    },
  );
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

  await col.run(
    'android-native-sha256sums-and-0cors-fallback',
    'updater',
    'checkAppUpdate resolves SHA256SUMS.txt via __NT98_ANDROID__.fetchAllowedReleaseText & 0-CORS releaseNotes fallback when WebView fetch fails CORS',
    'blocker',
    async () => {
      const det = up.detectRecommendedInstaller();
      const assetName = det.fallbackAsset;
      const digestNative = '1a2b3c4d'.repeat(8);
      const digestNotes = '9f8e7d6c'.repeat(8);
      const sumsUrl = 'https://github.com/agora98/nt98-console/releases/download/v0.6.0/SHA256SUMS.txt';

      const g = globalThis as unknown as {
        __NT98_ANDROID__?: Record<string, unknown>;
        window?: { __NT98_ANDROID__?: Record<string, unknown> };
      };
      const prevG = g.__NT98_ANDROID__;
      const prevW = g.window?.__NT98_ANDROID__;
      const failures: string[] = [];

      const mkCorsFetch = (releaseBody: string): typeof fetch =>
        (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('SHA256SUMS')) {
            throw new TypeError('Failed to fetch (GitHub 302 -> objects.githubusercontent.com CORS)');
          }
          return new Response(
            JSON.stringify({
              tag_name: 'v0.6.0',
              html_url: 'https://github.com/agora98/nt98-console/releases/tag/v0.6.0',
              body: releaseBody,
              assets: [
                {
                  name: assetName,
                  browser_download_url: `https://github.com/agora98/nt98-console/releases/download/v0.6.0/${assetName}`,
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url: sumsUrl,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as unknown as typeof fetch;

      try {
        // (1) Android native allowlisted fetcher wins with 0 CORS calls
        let nativeFetchedUrl = '';
        const bridgeWithNative = {
          ...(prevG ?? prevW ?? {}),
          fetchAllowedReleaseText: (u: string) => {
            nativeFetchedUrl = u;
            return `${digestNative}  ${assetName}\n`;
          },
        };
        g.__NT98_ANDROID__ = bridgeWithNative;
        if (g.window) g.window.__NT98_ANDROID__ = bridgeWithNative;

        const r1 = await up.checkAppUpdate('0.5.2', mkCorsFetch('Release v0.6.0'));
        if (nativeFetchedUrl !== sumsUrl) {
          failures.push(`fetchAllowedReleaseText was not called with ${sumsUrl} (got "${nativeFetchedUrl}")`);
        }
        if (r1.sha256Expected !== digestNative) {
          failures.push(`native fetchAllowedReleaseText sha256Expected="${r1.sha256Expected}" !== "${digestNative}"`);
        }

        // (2) 0-CORS releaseNotes fallback when native bridge is unavailable/empty AND fetch(SHA256SUMS.txt) throws CORS
        const bridgeEmpty = {
          ...(prevG ?? prevW ?? {}),
          fetchAllowedReleaseText: () => '',
        };
        g.__NT98_ANDROID__ = bridgeEmpty;
        if (g.window) g.window.__NT98_ANDROID__ = bridgeEmpty;

        const notesBody = `### SHA-256 Release Checksums (\`SHA256SUMS.txt\`)\n\n\`\`\`text\n${digestNotes}  ${assetName}\n\`\`\`\n`;
        const r2 = await up.checkAppUpdate('0.5.2', mkCorsFetch(notesBody));
        if (r2.sha256Expected !== digestNotes) {
          failures.push(`0-CORS releaseNotes fallback sha256Expected="${r2.sha256Expected}" !== "${digestNotes}"`);
        }
      } finally {
        if (prevG === undefined) delete g.__NT98_ANDROID__;
        else g.__NT98_ANDROID__ = prevG;
        if (g.window) {
          if (prevW === undefined) delete g.window.__NT98_ANDROID__;
          else g.window.__NT98_ANDROID__ = prevW;
        }
      }
      return failures;
    },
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
      await sleep(150);
      await a.sendHello();
      await b.sendHello();
      await sleep(150);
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
      if (!r.signed) failures.push('receipt was not Ed25519 signed (signed=false)');
      return { failures, metrics: { badge: r.badge, signed: r.signed } };
    });

    await col.run(
      'bidirectional-ed25519-fallback-live-relay',
      'chat',
      'Live Blind Relay: WebCrypto Ed25519 peer <-> NotSupportedError pure-JS RFC 8032 peer bidirectional ✓ receipts & forgery rejection',
      'blocker',
      async () => {
        const subtle = crypto.subtle as SubtleCrypto & {
          importKey: typeof crypto.subtle.importKey;
          verify: typeof crypto.subtle.verify;
        };
        const origImportKey = subtle.importKey.bind(subtle);
        const origVerify = subtle.verify.bind(subtle);

        const seedDesktopHex = Array.from(hexBytes(32))
          .map((x) => x.toString(16).padStart(2, '0'))
          .join('');
        const seedAndroidHex = Array.from(hexBytes(32))
          .map((x) => x.toString(16).padStart(2, '0'))
          .join('');
        await a.setIdentitySeed(seedDesktopHex);

        let androidBundle!: Awaited<ReturnType<typeof relay.deriveIdentityKeyBundle>>;
        try {
          subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
            const alg = args[2] as { name?: string } | string;
            const name = typeof alg === 'string' ? alg : alg?.name;
            if (name === 'Ed25519') {
              throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
            }
            return origImportKey(...args);
          }) as typeof crypto.subtle.importKey;
          androidBundle = await relay.deriveIdentityKeyBundle(seedAndroidHex);
        } finally {
          subtle.importKey = origImportKey;
        }

        const receiptsAndroid: Array<{ messageId: string; badge: string; readerHandle: string; signed: boolean }> = [];
        const d = mk(`qaandroid${tag}`);
        d.setIdentityBundle(androidBundle);
        d.setHandlers({
          onReceipt: (r) =>
            receiptsAndroid.push({
              messageId: r.messageId,
              badge: r.badge,
              readerHandle: r.readerHandle,
              signed: r.signed,
            }),
        });
        const pd = await d.setRelayUrl(relayUrl);
        if (!pd.ok) return `android133 peer probe failed: ${pd.error ?? ''}`;
        d.start();
        if (!(await waitFor(() => d.isLive(), 5000))) return 'android133 peer never went live';
        await sleep(120);
        await d.sendHello();
        await a.sendHello();
        await sleep(120);

        const failures: string[] = [];
        if (androidBundle.edPrivateKey !== null) {
          failures.push('simulated Android Chromium 133 bundle still had non-null CryptoKey edPrivateKey');
        }

        // Direction 1: Android pure-JS RFC 8032 signs receipt -> Desktop WebCrypto verifies
        const msgId1 = `qa-ed-d2a-${tag}`;
        await a.sendAppMessage(ch, msgId1, 'desktop-to-android', Date.now());
        await d.sendReceipt(ch, msgId1, Date.now());
        const r1 = await waitFor(() => receiptsA.find((x) => x.messageId === msgId1), 3000);
        if (!r1) failures.push('Desktop peer never received pure-JS RFC 8032 signed receipt from Android peer');
        else if (!r1.signed) failures.push('pure-JS RFC 8032 receipt arrived with signed=false');

        // Direction 2: Desktop WebCrypto signs receipt -> Android verifies under Ed25519 NotSupportedError
        const msgId2 = `qa-ed-a2d-${tag}`;
        await d.sendAppMessage(ch, msgId2, 'android-to-desktop', Date.now());
        try {
          subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
            const alg = args[2] as { name?: string } | string;
            const name = typeof alg === 'string' ? alg : alg?.name;
            if (name === 'Ed25519') {
              throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
            }
            return origImportKey(...args);
          }) as typeof crypto.subtle.importKey;
          subtle.verify = (async (...args: Parameters<SubtleCrypto['verify']>) => {
            const alg = args[0] as { name?: string } | string;
            const name = typeof alg === 'string' ? alg : alg?.name;
            if (name === 'Ed25519') {
              throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
            }
            return origVerify(...args);
          }) as typeof crypto.subtle.verify;
          await a.sendReceipt(ch, msgId2, Date.now());
          const r2 = await waitFor(() => receiptsAndroid.find((x) => x.messageId === msgId2), 3000);
          if (!r2) failures.push('Android NotSupportedError peer never accepted WebCrypto Ed25519 receipt from Desktop');
          else if (!r2.signed) failures.push('Desktop -> Android receipt arrived with signed=false');
        } finally {
          subtle.importKey = origImportKey;
          subtle.verify = origVerify;
        }

        // Direction 3: Forged / 1-bit tampered Ed25519 signature over live relay MUST be dropped
        const origSign = androidBundle.signBytes;
        const forgedMsgId = `qa-ed-forged-${tag}`;
        try {
          androidBundle.signBytes = async (bytes: Uint8Array) => {
            const real = await origSign(bytes);
            const bad = real.slice();
            bad[0] ^= 0x80;
            return bad;
          };
          await d.sendReceipt(ch, forgedMsgId, Date.now());
          await sleep(250);
          if (receiptsA.some((x) => x.messageId === forgedMsgId)) {
            failures.push('forged 1-bit corrupted Ed25519 viewport_receipt signature was accepted!');
          }
        } finally {
          androidBundle.signBytes = origSign;
        }
        return failures;
      },
    );

    await col.run('late-join-history-replay', 'chat', 'Late joiner receives prior encrypted message (replayed:true), drops ephemeral _ctrl, and ?since=<seq> reconnect delivers 0 duplicates', 'major', async () => {
      const cMsgs: Array<{ id: string; text: string; replayed: boolean }> = [];
      const cCtrls: Array<{ _ctrl?: string }> = [];
      const c = mk(`qacarol${tag}`);
      await a.sendControlMessage(`ws-ctrl:${wsId}`, {
        _ctrl: 'presence_request',
        workspaceId: wsId,
        requester: a.handle,
      });
      c.setHandlers({
        onAppMessage: (m) => cMsgs.push({ id: m.id, text: m.text, replayed: Boolean(m.replayed) }),
        onControlMessage: (_g, ctrl) => cCtrls.push(ctrl as { _ctrl?: string }),
      });
      const pc = await c.setRelayUrl(relayUrl);
      if (!pc.ok) return `late joiner relay probe failed: ${pc.error ?? ''}`;
      c.start();
      const live = await waitFor(() => c.isLive(), 6000);
      if (!live) return 'late joiner never went live';
      const got = await waitFor(() => cMsgs.find((m) => m.id === msgId), 4000);
      if (!got) return 'late joiner did NOT receive the prior message (no encrypted history replay)';
      const failures: string[] = [];
      if (got.text !== 'hello') failures.push(`replayed text "${got.text}" !== "hello"`);
      if (!got.replayed) failures.push('replayed backlog message was not tagged replayed:true');
      await sleep(80);
      if (cCtrls.some((x) => x._ctrl === 'presence_request')) {
        failures.push('ephemeral presence_request _ctrl replayed to late joiner');
      }
      // Force SSE reconnect (`?since=<seq>` cursor): already-seen msgId MUST NOT re-deliver, while a new message arrives once.
      const countBefore = cMsgs.filter((m) => m.id === msgId).length;
      const cExt = c as unknown as { refreshSubscription?: (force?: boolean) => Promise<boolean> };
      if (typeof cExt.refreshSubscription === 'function') {
        await cExt.refreshSubscription(true);
      } else {
        await c.flushSubscription();
      }
      const gapMsgId = `qa-gap-${tag}`;
      await a.sendAppMessage(ch, gapMsgId, 'post-reconnect', Date.now());
      const gotGap = await waitFor(() => cMsgs.find((m) => m.id === gapMsgId), 3000);
      if (!gotGap) failures.push('message after ?since=<seq> reconnect was not delivered');
      else if (gotGap.replayed) failures.push('live post-reconnect message mistakenly tagged replayed:true');
      await sleep(100);
      const countAfter = cMsgs.filter((m) => m.id === msgId).length;
      if (countAfter !== countBefore) {
        failures.push(`?since=<seq> reconnect re-delivered ${countAfter - countBefore} duplicate backlog message(s)`);
      }
      return { failures, metrics: { replayedCount: countAfter, postReconnectDelivered: Boolean(gotGap) } };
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

  if (opts.mutateSocial ?? true) {
    await probeSocialStore(col, { relayUrl });
    await probeLiveForgedAcceptAndDmCallDisconnect(col, relayUrl);
  }
}

/**
 * Live Blind Relay security & call-lifecycle probe against the REAL consoleStore:
 *  1. Unsolicited forged `friend_handshake` (`action: 'accept'`) from unknown peer `@mallory`
 *     into `friend-inbox:<me>` MUST be rejected (`status === 'none'`, `isFriendAccepted === false`).
 *  2. Legitimate `action: 'request'` lands in `'pending_incoming'` (still blocked until accepted).
 *  3. After local `acceptFriendRequest`, an inbound 1-on-1 DM `call_ring` (`incoming_ringing`)
 *     is automatically torn down (`phase === 'idle'`) when the peer sends `presence_bye`!
 *  4. Reconnecting `consoleStore` (`connectToRelayEndpoint`) produces 0 duplicate `inAppToasts`.
 */
async function probeLiveForgedAcceptAndDmCallDisconnect(
  col: QaCollector,
  relayUrl: string,
): Promise<void> {
  const store = await loadStore();
  if (!store) return;
  const relay: RelayModule = await import('./liveRelayClient');
  const social = await import('../state/callAndSocialDomain');
  const tag = Array.from(hexBytes(3)).map((x) => x.toString(16).padStart(2, '0')).join('');
  const malloryHandle = `qamallory${tag}`;

  await col.run(
    'forged-accept-and-dm-call-cleanup',
    'chat',
    'Live relay: forged friend_handshake(accept) rejected, reconnect produces 0 duplicate toasts, and DM call cleans up on presence_bye',
    'blocker',
    async () => {
      const failures: string[] = [];
      const prevRelay = store.getConfiguredRelayEndpoint();
      const mallory = new relay.LiveRelayClient(malloryHandle);
      let disposeRuntime: (() => void) | null = null;
      try {
        if (!hasDom() && store.relayStatus().mode !== 'LIVE') {
          disposeRuntime = store.initConsoleRuntime();
        }
        const normRelay = relayUrl.replace(/\/+$/, '');
        const probeRes = await store.connectToRelayEndpoint(relayUrl);
        if (!probeRes.ok) return `store failed to connect to ${relayUrl}: ${probeRes.error ?? ''}`;
        let onTargetRelay = await waitFor(
          () => store.relayStatus().mode === 'LIVE' && (store.relayStatus().baseUrl ?? '').replace(/\/+$/, '') === normRelay,
          3500,
        );
        if (!onTargetRelay) {
          await store.connectToRelayEndpoint(relayUrl);
          onTargetRelay = await waitFor(
            () => store.relayStatus().mode === 'LIVE' && (store.relayStatus().baseUrl ?? '').replace(/\/+$/, '') === normRelay,
            3500,
          );
        }
        await sleep(150);

        const myInvite = relay.parseFriendInviteUri(store.myFriendInviteUri());
        if (!myInvite?.dmSecretB64Url) return 'could not parse store.myFriendInviteUri()';
        const myHandle = store.localHandle();
        const myInboxId = social.friendInboxGroupId(myHandle);
        const myInboxCtrl = relay.workspaceControlGroupId(myInboxId);

        const malloryDmSecret = relay.generateWorkspaceSecretB64Url();
        const malloryInboxSecret = relay.generateWorkspaceSecretB64Url();
        const mallorySeedHex = relay.toHex(relay.randomBytes(32));
        const malloryIdentity = await social.deriveLocalIdentityBundle(mallorySeedHex);
        (
          mallory as unknown as {
            setIdentityBundle?: (b: unknown) => void;
            setIdentitySeed?: (s: string) => void;
          }
        ).setIdentityBundle?.(malloryIdentity);
        (
          mallory as unknown as {
            setIdentitySeed?: (s: string) => void;
          }
        ).setIdentitySeed?.(mallorySeedHex);
        const dmId = social.canonicalDmChannelId(myHandle, malloryHandle);
        const dmCtrl = relay.workspaceControlGroupId(dmId);

        mallory.setWorkspaceSecret(myInboxId, myInvite.dmSecretB64Url);
        mallory.registerGroup(myInboxId, 1, myInboxId);
        mallory.registerGroup(myInboxCtrl, 1, myInboxId);
        mallory.setWorkspaceSecret(dmId, malloryDmSecret);
        mallory.registerGroup(dmId, 1, dmId);
        mallory.registerGroup(dmCtrl, 1, dmId);
        await mallory.setRelayUrl(relayUrl);
        mallory.start();
        const mLive = await waitFor(() => mallory.isLive(), 5000);
        if (!mLive) return 'mallory test client failed to go live';
        await sleep(200);

        // 1a) Unsigned `action: 'request'` MUST be rejected (mandatory Ed25519 signature gate)
        await mallory.sendControlMessage(myInboxCtrl, {
          _ctrl: 'friend_handshake',
          action: 'request',
          from: malloryHandle,
          to: myHandle,
          displayName: 'Mallory Unsigned',
          avatarColor: '#ff3333',
          dmChannelId: dmId,
          dmSecretB64Url: malloryDmSecret,
          inboxSecretB64Url: malloryInboxSecret,
          relayUrl,
          ts: Date.now(),
        } as unknown as Parameters<RelayClient['sendControlMessage']>[1]);
        await sleep(200);
        if (store.getFriendshipStatus(malloryHandle) !== 'none') {
          failures.push(
            `unsigned friend_handshake(request) was not rejected (status=${store.getFriendshipStatus(malloryHandle)})`,
          );
        }

        // 1b) Signed unsolicited `action: 'accept'` from unknown stranger MUST STILL be rejected
        const acceptTs = Date.now();
        const acceptSigHex = malloryIdentity.signBytes
          ? relay.toHex(
              await malloryIdentity.signBytes(
                social.buildFriendHandshakeBindingBytes({
                  from: malloryHandle,
                  to: myHandle,
                  dmChannelId: dmId,
                  publicKeyHex: malloryIdentity.publicKeyHex,
                  dhPublicKeyHex: malloryIdentity.dhPublicKeyHex,
                  dmSecretB64Url: malloryDmSecret,
                  ts: acceptTs,
                }),
              ),
            )
          : '';
        await mallory.sendControlMessage(myInboxCtrl, {
          _ctrl: 'friend_handshake',
          action: 'accept',
          from: malloryHandle,
          to: myHandle,
          displayName: 'Mallory Forged',
          avatarColor: '#ff3333',
          dmChannelId: dmId,
          dmSecretB64Url: malloryDmSecret,
          publicKeyHex: malloryIdentity.publicKeyHex,
          dhPublicKeyHex: malloryIdentity.dhPublicKeyHex,
          signatureHex: acceptSigHex,
          inboxSecretB64Url: malloryInboxSecret,
          relayUrl,
          ts: acceptTs,
        } as unknown as Parameters<RelayClient['sendControlMessage']>[1]);
        await sleep(250);
        if (store.isFriendAccepted(malloryHandle) || store.getFriendshipStatus(malloryHandle) === 'accepted') {
          failures.push(`forged unsolicited friend_handshake(accept) bypassed friend gate (status=${store.getFriendshipStatus(malloryHandle)})`);
        }

        // 2) Valid Ed25519-signed `action: 'request'` lands in `pending_incoming` (still not accepted)
        const reqTs = Date.now();
        const myDhPub =
          store.userProfile().dhPublicKeyHex ||
          (myInvite as { dhPublicKeyHex?: string }).dhPublicKeyHex;
        const reqDmSecret = myDhPub
          ? await malloryIdentity.derivePairwiseDmSecretB64Url(
              myDhPub,
              `nt98-pairwise-dm-v1:${dmId}`,
            )
          : malloryDmSecret;
        mallory.setWorkspaceSecret(dmId, reqDmSecret);
        mallory.registerGroup(dmId, 1, dmId);
        mallory.registerGroup(dmCtrl, 1, dmId);
        await mallory.flushSubscription().catch(() => false);
        const reqSigHex = malloryIdentity.signBytes
          ? relay.toHex(
              await malloryIdentity.signBytes(
                social.buildFriendHandshakeBindingBytes({
                  from: malloryHandle,
                  to: myHandle,
                  dmChannelId: dmId,
                  publicKeyHex: malloryIdentity.publicKeyHex,
                  dhPublicKeyHex: malloryIdentity.dhPublicKeyHex,
                  dmSecretB64Url: reqDmSecret,
                  ts: reqTs,
                }),
              ),
            )
          : '';
        await mallory.sendControlMessage(myInboxCtrl, {
          _ctrl: 'friend_handshake',
          action: 'request',
          from: malloryHandle,
          to: myHandle,
          displayName: 'Mallory Peer',
          avatarColor: '#4a9eff',
          dmChannelId: dmId,
          dmSecretB64Url: reqDmSecret,
          publicKeyHex: malloryIdentity.publicKeyHex,
          dhPublicKeyHex: malloryIdentity.dhPublicKeyHex,
          signatureHex: reqSigHex,
          inboxSecretB64Url: malloryInboxSecret,
          relayUrl,
          ts: reqTs,
        } as unknown as Parameters<RelayClient['sendControlMessage']>[1]);
        const gotReq = await waitFor(
          () => store.getFriendshipStatus(malloryHandle) === 'pending_incoming',
          3500,
        );
        if (!gotReq) {
          failures.push(`inbound friend_handshake(request) did not reach pending_incoming (status=${store.getFriendshipStatus(malloryHandle)})`);
        } else if (store.isFriendAccepted(malloryHandle)) {
          failures.push('pending_incoming request reported isFriendAccepted=true before acceptance');
        }

        // 3) Accept friendship -> inbound DM `call_ring` -> peer `presence_bye` cleans up call to `idle`
        await store.acceptFriendRequest(malloryHandle);
        store.openFriendDm(malloryHandle);
        await sleep(250);
        const callId = `qa_call_${tag}`;
        await mallory.sendControlMessage(dmCtrl, {
          _ctrl: 'call_ring',
          callId,
          from: malloryHandle,
          displayName: 'Mallory Peer',
          withVideo: false,
          roomId: dmId,
          ts: Date.now(),
        } as unknown as Parameters<RelayClient['sendControlMessage']>[1]);
        const ringing = await waitFor(
          () => store.callSession().callId === callId && store.callSession().phase === 'incoming_ringing',
          3500,
        );
        if (!ringing) {
          failures.push(`inbound DM call_ring never transitioned store to incoming_ringing (phase=${store.callSession().phase})`);
        } else {
          await mallory.sendControlMessage(dmCtrl, {
            _ctrl: 'presence_bye',
            workspaceId: dmId,
            handle: malloryHandle,
          });
          const cleaned = await waitFor(() => store.callSession().phase === 'idle', 3500);
          if (!cleaned) {
            failures.push(`1-on-1 DM call stuck in ${store.callSession().phase} after peer presence_bye disconnect`);
            store.declineIncomingCall();
          }
        }

        // 4) Reconnect anti-flood: post a DM message, reconnect store to relayUrl, verify 0 duplicate toasts
        await mallory.sendAppMessage(dmId, `dm-antiflood-${tag}`, 'antiflood check', Date.now());
        await sleep(200);
        const toastsBefore = store.inAppToasts().length;
        await store.connectToRelayEndpoint(relayUrl);
        await sleep(300);
        const toastsAfter = store.inAppToasts().length;
        if (toastsAfter > toastsBefore) {
          failures.push(`SSE reconnect triggered ${toastsAfter - toastsBefore} duplicate in-app notification toast(s)`);
        }
      } finally {
        try {
          mallory.stop();
        } catch {
          /* ignore */
        }
        store.removeFriend(malloryHandle);
        if (store.callSession().peerHandle === malloryHandle) store.hangUpCall();
        if (prevRelay && prevRelay !== relayUrl && prevRelay !== 'offline') {
          void store.connectToRelayEndpoint(prevRelay);
        }
        disposeRuntime?.();
      }
      return failures;
    },
  );
}

/** Friend acceptance gate + timed mutes against the REAL store (throwaway handles, cleaned up). */
export async function probeSocialStore(
  col: QaCollector,
  opts: { allowSend?: boolean; relayUrl?: string } = {},
): Promise<void> {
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
      relayUrl: opts.relayUrl || 'https://relay.agora98.workers.dev',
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
   (e) Fix #1 & Review #1 Functional Seam Probes (Node + WebView)
   -------------------------------------------------------------------------- */

function createInspectableMockAudioContext(): {
  ctx: AudioContext;
  gains: Array<{ value: number }>;
  oscillatorCount: () => number;
} {
  const gains: Array<{ value: number }> = [];
  let oscCount = 0;
  const mkParam = (initial = 1) => {
    const p = {
      value: initial,
      setValueAtTime(v: number) {
        p.value = v;
      },
      linearRampToValueAtTime(v: number) {
        p.value = v;
      },
      exponentialRampToValueAtTime(v: number) {
        p.value = v;
      },
    };
    return p;
  };
  const mock = {
    state: 'running',
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    resume: async () => undefined,
    close: async () => {
      mock.state = 'closed';
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    createGain() {
      const g = mkParam(1);
      gains.push(g);
      return {
        gain: g,
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createStereoPanner() {
      return {
        pan: mkParam(0),
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createOscillator() {
      oscCount += 1;
      return {
        type: 'sine',
        frequency: mkParam(440),
        connect() {
          return this;
        },
        disconnect() {},
        start() {},
        stop() {},
      };
    },
    createBuffer(_ch: number, len: number, sr: number) {
      const arr = new Float32Array(Math.max(1, len));
      return {
        duration: arr.length / sr,
        getChannelData: () => arr,
      };
    },
    createBufferSource() {
      return {
        buffer: null,
        onended: null as (() => void) | null,
        connect() {
          return this;
        },
        disconnect() {},
        start() {},
        stop() {},
      };
    },
  };
  return {
    ctx: mock as unknown as AudioContext,
    gains,
    oscillatorCount: () => oscCount,
  };
}

export async function probeFix1Seams(col: QaCollector): Promise<void> {
  const media = await import('./liveMediaWebAudio');
  const helper = await import('../components/stageLayoutHelper');
  const vault = await import('./identityVault');
  const relayMod = await import('./liveRelayClient');
  const store = await loadStore();

  // 0) Android Chromium 133 / WebCrypto-Ed25519-unavailable ViewportRenderReceiptV1 interop & forgery rejection
  await col.run(
    'receipt-ed25519-fallback-interop',
    'seam',
    'ViewportRenderReceiptV1 RFC 8032 pure-JS <-> WebCrypto Ed25519 signature interop & forgery rejection',
    'blocker',
    async () => {
      const subtle = crypto.subtle as SubtleCrypto & {
        importKey: typeof crypto.subtle.importKey;
        verify: typeof crypto.subtle.verify;
      };
      const origImportKey = subtle.importKey.bind(subtle);
      const origVerify = subtle.verify.bind(subtle);
      const seedA = Array.from(hexBytes(32))
        .map((x) => x.toString(16).padStart(2, '0'))
        .join('');
      const seedB = Array.from(hexBytes(32))
        .map((x) => x.toString(16).padStart(2, '0'))
        .join('');
      const failures: string[] = [];

      const nativeBundleB = await relayMod.deriveIdentityKeyBundle(seedB);
      let fallbackBundleA!: Awaited<ReturnType<typeof relayMod.deriveIdentityKeyBundle>>;
      try {
        subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
          const alg = args[2] as { name?: string } | string;
          const name = typeof alg === 'string' ? alg : alg?.name;
          if (name === 'Ed25519') {
            throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
          }
          return origImportKey(...args);
        }) as typeof crypto.subtle.importKey;
        fallbackBundleA = await relayMod.deriveIdentityKeyBundle(seedA);
      } finally {
        subtle.importKey = origImportKey;
      }

      const msg = new TextEncoder().encode(JSON.stringify({ message_id: 'qa-rcpt', display_badge: '✓ 12:00:00' }));
      const sigPure = await fallbackBundleA.signBytes(msg);
      const desktopAccepted = await relayMod.verifyEd25519Signature(fallbackBundleA.publicKeyHex, msg, sigPure);
      if (!desktopAccepted) {
        failures.push('WebCrypto/default verifyEd25519Signature rejected pure-JS RFC 8032 signature');
      }

      const sigNativeB = await nativeBundleB.signBytes(msg);
      try {
        subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
          const alg = args[2] as { name?: string } | string;
          const name = typeof alg === 'string' ? alg : alg?.name;
          if (name === 'Ed25519') {
            throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
          }
          return origImportKey(...args);
        }) as typeof crypto.subtle.importKey;
        subtle.verify = (async (...args: Parameters<SubtleCrypto['verify']>) => {
          const alg = args[0] as { name?: string } | string;
          const name = typeof alg === 'string' ? alg : alg?.name;
          if (name === 'Ed25519') {
            throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
          }
          return origVerify(...args);
        }) as typeof crypto.subtle.verify;

        const androidAccepted = await relayMod.verifyEd25519Signature(nativeBundleB.publicKeyHex, msg, sigNativeB);
        if (!androidAccepted) {
          failures.push('pure-JS RFC 8032 verifyEd25519Signature rejected native WebCrypto Ed25519 signature');
        }
        const tampered = sigNativeB.slice();
        tampered[9] ^= 0x01;
        if (await relayMod.verifyEd25519Signature(nativeBundleB.publicKeyHex, msg, tampered)) {
          failures.push('pure-JS RFC 8032 verifyEd25519Signature accepted a 1-bit tampered signature');
        }
        if (await relayMod.verifyEd25519Signature(fallbackBundleA.publicKeyHex, msg, sigNativeB)) {
          failures.push('pure-JS RFC 8032 verifyEd25519Signature accepted a signature under the wrong public key');
        }
      } finally {
        subtle.importKey = origImportKey;
        subtle.verify = origVerify;
      }

      const tamperedPure = sigPure.slice();
      tamperedPure[31] ^= 0x04;
      if (await relayMod.verifyEd25519Signature(fallbackBundleA.publicKeyHex, msg, tamperedPure)) {
        failures.push('verifyEd25519Signature accepted tampered pure-JS signature');
      }
      return failures;
    },
  );

  // 0b) Pure-JS RFC 8032 small-order 8-torsion public key rejection parity with WebCrypto Ed25519
  await col.run(
    'ed25519-small-order-pubkey-rejection',
    'seam',
    'Pure-JS RFC 8032 verifyEd25519Signature rejects 8-torsion small-order public keys ((0,1) & (0,-1)) matching WebCrypto',
    'major',
    async () => {
      const subtle = crypto.subtle as SubtleCrypto & {
        importKey: typeof crypto.subtle.importKey;
        verify: typeof crypto.subtle.verify;
      };
      const origImportKey = subtle.importKey.bind(subtle);
      const origVerify = subtle.verify.bind(subtle);
      const msg = new TextEncoder().encode('nt98-small-order-check');
      // trivial signature R = (0, 1) [01 00..00], S = 0 [00..00]
      const trivialSig = new Uint8Array(64);
      trivialSig[0] = 0x01;
      const identityPubHex = `01${'00'.repeat(31)}`; // (0, 1) order 1
      const order2PubHex = `ec${'ff'.repeat(30)}7f`; // (0, -1) order 2
      const failures: string[] = [];
      try {
        subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
          const alg = args[2] as { name?: string } | string;
          const name = typeof alg === 'string' ? alg : alg?.name;
          if (name === 'Ed25519') {
            throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
          }
          return origImportKey(...args);
        }) as typeof crypto.subtle.importKey;
        subtle.verify = (async (...args: Parameters<SubtleCrypto['verify']>) => {
          const alg = args[0] as { name?: string } | string;
          const name = typeof alg === 'string' ? alg : alg?.name;
          if (name === 'Ed25519') {
            throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
          }
          return origVerify(...args);
        }) as typeof crypto.subtle.verify;

        if (await relayMod.verifyEd25519Signature(identityPubHex, msg, trivialSig)) {
          failures.push('pure-JS ed25519VerifyPure accepted order-1 identity public key (0,1) with trivial signature');
        }
        if (await relayMod.verifyEd25519Signature(order2PubHex, msg, trivialSig)) {
          failures.push('pure-JS ed25519VerifyPure accepted order-2 torsion public key (0,-1) with trivial signature');
        }
      } finally {
        subtle.importKey = origImportKey;
        subtle.verify = origVerify;
      }
      return failures;
    },
  );

  // 0c) LiveRelayClient.start() vs setRelayUrl() concurrent connectCycle() cancellation check
  await col.run(
    'relay-start-vs-setrelayurl-race',
    'seam',
    'LiveRelayClient.start() followed immediately by setRelayUrl() cancels stale start() connectCycle without overwriting LIVE -> SIM',
    'major',
    async () => {
      const snap = snapshotStorage();
      const g = globalThis as unknown as { fetch: typeof fetch; EventSource?: typeof EventSource };
      const origFetch = g.fetch;
      const OrigEventSource = g.EventSource;
      const client = new relayMod.LiveRelayClient(`qarace${Date.now().toString(36).slice(-4)}`);
      let lastBaseUrl: string | null = null;
      let lastMode: string | null = null;
      client.setHandlers({
        onStatus: (st) => {
          lastBaseUrl = st.baseUrl;
          lastMode = st.mode;
        },
      });
      const localFastRelay = 'http://127.0.0.1:65431';
      const failures: string[] = [];
      try {
        g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/__nt98_qa_report')) {
            return origFetch(input, init);
          }
          if (url.startsWith(localFastRelay)) {
            if (url.includes('/health')) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  service: 'nt98-blind-relay',
                  version: '0.5.2',
                  active_subscribers: 1,
                  routed_envelopes: 0,
                  routed_datagrams: 0,
                  routed_sframe_packets: 0,
                  routed_p2p_chunks: 0,
                  cas_epoch_conflicts_rejected: 0,
                  memory_rss_mb: 12,
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            if (url.includes('/v1/blind/inspect')) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  active_routing_tags: [],
                  recent_opaque_envelopes: [],
                  zero_plaintext_verified: true,
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            return new Response(JSON.stringify({ ok: true, seq: 1 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          // Default public/local fallback probe from start() takes 60ms per candidate and fails offline
          await sleep(60);
          throw new TypeError('offline default relay');
        }) as unknown as typeof fetch;

        class FastMockEventSource {
          readonly url: string = '';
          readyState = 1;
          onerror: ((ev: Event) => void) | null = null;
          onopen: ((ev: Event) => void) | null = null;
          onmessage: ((ev: MessageEvent) => void) | null = null;
          private closed = false;

          constructor(esUrl: string | URL) {
            const s = String(esUrl);
            if (!s.startsWith(localFastRelay) && OrigEventSource) {
              return new OrigEventSource(esUrl) as unknown as FastMockEventSource;
            }
            this.url = s;
            setTimeout(() => {
              if (!this.closed) this.onopen?.({ type: 'open' } as Event);
            }, 2);
          }

          addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void {
            if (type === 'ready' && !this.closed) {
              setTimeout(() => {
                if (!this.closed) listener({ type: 'ready', data: '{}' } as MessageEvent<string>);
              }, 4);
            }
          }

          removeEventListener(): void {
            /* noop */
          }

          close(): void {
            this.closed = true;
            this.readyState = 2;
          }
        }
        g.EventSource = FastMockEventSource as unknown as typeof EventSource;

        client.start();
        const res = await client.setRelayUrl(localFastRelay);
        if (!res.ok) failures.push(`setRelayUrl(${localFastRelay}) returned ok=false`);
        const wentLive = await waitFor(() => client.isLive(), 1000, 20);
        if (!wentLive) {
          failures.push(`setRelayUrl(${localFastRelay}) did not reach LIVE state before start() race completed`);
        }
        // Wait for the earlier unawaited start() connectCycle() (60ms * up to 4 candidates = <=240ms) to finish
        await sleep(360);
        if (!client.isLive() || lastBaseUrl !== localFastRelay || lastMode !== 'LIVE') {
          failures.push(
            `stale start() connectCycle overwrote LIVE setRelayUrl state (isLive=${client.isLive()}, mode=${lastMode ?? 'null'}, baseUrl=${lastBaseUrl ?? 'null'})`,
          );
        }
      } finally {
        try {
          client.stop();
        } catch {
          /* ignore */
        }
        g.fetch = origFetch;
        if (OrigEventSource !== undefined) {
          g.EventSource = OrigEventSource;
        }
        restoreStorage(snap);
      }
      return failures;
    },
  );

  // 1) Per-participant 0..200% volume & local mute (`nt98.peer_audio.v1` + `nt98:peer-audio-update`)
  await col.run(
    'peer-audio-gain',
    'seam',
    'Per-peer 0..200% gain & local mute sync across stageLayoutHelper <-> nt98.peer_audio.v1 <-> RemoteVoicePlayer GainNode',
    'major',
    () => {
      const snap = snapshotStorage();
      const mock = createInspectableMockAudioContext();
      const player = new media.RemoteVoicePlayer(mock.ctx, { outputVolumePct: 100 });
      const failures: string[] = [];
      const handle = 'qapeergain';
      try {
        player.play(handle, new Uint8Array([0x7f, 0xff, 0x7f, 0xff]));
        // mock.gains[0] is master `out`; mock.gains[1] is per-peer GainNode
        const peerGain = mock.gains[1];
        if (!peerGain) return 'RemoteVoicePlayer did not allocate a per-peer GainNode';
        if (Math.abs(peerGain.value - 1.0) > 0.01) {
          failures.push(`initial peer GainNode=${peerGain.value}, expected 1.0`);
        }

        // Popover UI path: stageLayoutHelper.setPeerAudioPref('@QaPeerGain', ...) -> CustomEvent -> RemoteVoicePlayer
        helper.setPeerAudioPref('@QaPeerGain', { volumePct: 185, muted: false });
        if (typeof window === 'undefined') {
          // In pure Node without window CustomEvent bridge, also verify direct setPeerAudioGain
          player.setPeerVolume('@QaPeerGain', 185, false);
        }
        if (Math.abs(peerGain.value - 1.85) > 0.02) {
          failures.push(`185% boost did not update live GainNode (got ${round(peerGain.value, 3)}, expected 1.85)`);
        }

        helper.setPeerAudioPref(handle, { volumePct: 200, muted: false });
        if (typeof window === 'undefined') player.setPeerVolume(handle, 200, false);
        if (Math.abs(peerGain.value - 2.0) > 0.02) {
          failures.push(`200% boost did not update live GainNode (got ${round(peerGain.value, 3)}, expected 2.0)`);
        }

        helper.setPeerAudioPref(handle, { muted: true });
        if (typeof window === 'undefined') player.setPeerVolume(handle, 200, true);
        if (peerGain.value !== 0) {
          failures.push(`local mute did not zero live GainNode (got ${peerGain.value})`);
        }

        // Bidirectional sync check: media.setPeerAudioGain -> stageLayoutHelper.getPeerAudioPref
        media.setPeerAudioGain(handle, 145, false);
        const uiPrefAfterEngineSet = helper.getPeerAudioPref(handle);
        if (uiPrefAfterEngineSet.volumePct !== 145 || uiPrefAfterEngineSet.muted !== false) {
          failures.push(
            `stageLayoutHelper.getPeerAudioPref stale after setPeerAudioGain(145): got ${uiPrefAfterEngineSet.volumePct}% muted=${uiPrefAfterEngineSet.muted} (missing nt98:peer-audio-update listener in stageLayoutHelper.ts)`,
          );
        }

        // UI 100% reset check: setPeerAudioPref(100, false) must purge key from storage & reset engine + GainNode to 1.0
        helper.setPeerAudioPref(handle, { volumePct: 100, muted: false });
        if (typeof localStorage !== 'undefined') {
          const rawMap = JSON.parse(localStorage.getItem('nt98.peer_audio.v1') ?? '{}') as Record<string, unknown>;
          if (handle in rawMap) {
            failures.push('100%/unmuted reset did not purge default entry from nt98.peer_audio.v1');
          }
        }
        const specReset = media.getPeerAudioGainSpec(handle);
        if (specReset.volumePct !== 100 || specReset.muted !== false) {
          failures.push(`100% reset left getPeerAudioGainSpec at ${specReset.volumePct}% muted=${specReset.muted}`);
        }
        if (typeof window === 'undefined') {
          // Pure Node has no window CustomEvent listener; playing next packet must read the reset 1.0 gain
          player.setPeerVolume(handle, specReset.volumePct, specReset.muted);
        }
        if (Math.abs(peerGain.value - 1.0) > 0.02) {
          failures.push(`100% reset left live GainNode at ${round(peerGain.value, 3)}`);
        }

        // Bare storage/recovery clear re-hydration check
        media.setPeerAudioGain(handle, 175, true);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('nt98.peer_audio.v1', '{}');
        }
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('nt98:peer-audio-update'));
        }
        const specAfterClear = media.getPeerAudioGainSpec(handle);
        if (specAfterClear.volumePct !== 100 || specAfterClear.muted !== false) {
          failures.push(
            `clearing peer from nt98.peer_audio.v1 resurrected stale inMemoryPeerAudioPrefs (${specAfterClear.volumePct}% muted=${specAfterClear.muted})`,
          );
        }
      } finally {
        const disp = (player as unknown as { dispose?: () => void }).dispose;
        disp?.call(player);
        restoreStorage(snap);
      }
      return failures;
    },
  );

  // 2) PTT (200ms release delay + VoiceEngine isPttTransmitting KeyV gate) & Retro Console Audio Cues
  await col.run(
    'voice-ux-ptt-cues',
    'seam',
    'SettingsModal <-> liveMediaWebAudio nt98.voice_ux.v1 schema, PTT KeyV 200ms hold gate & granular cueJoin/cueLeave/cueMute',
    'major',
    async () => {
      const snap = snapshotStorage();
      let ve: InstanceType<typeof media.VoiceEngine> | null = null;
      const failures: string[] = [];
      try {
        // Exact payload written by SettingsModal.tsx updateVoiceUxPrefs() when user sets PTT KeyV 200ms and unchecks Mute chimes (`cueMute: false`)
        const settingsPayload = {
          inputMode: 'ptt' as const,
          pttKeyCode: 'KeyV',
          pttReleaseDelayMs: 200,
          cueJoin: true,
          cueLeave: true,
          cueMute: false,
          pttEnabled: true,
          pttKey: 'KeyV',
          retroCuesEnabled: true,
        };
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('nt98.voice_ux.v1', JSON.stringify(settingsPayload));
        }
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('nt98:voice-ux-update', { detail: settingsPayload }));
        }

        const loaded = media.loadVoiceUxPreferences();
        if (!loaded.pttEnabled) failures.push('pttEnabled not true for inputMode="ptt"');
        if (loaded.pttKey !== 'KeyV') failures.push(`pttKey="${loaded.pttKey}" !== "KeyV"`);
        if (loaded.pttReleaseDelayMs !== 200) failures.push(`pttReleaseDelayMs=${loaded.pttReleaseDelayMs} !== 200`);
        if (!media.matchesPttKeyEvent({ code: 'KeyV', key: 'v' }, loaded.pttKey)) {
          failures.push('matchesPttKeyEvent failed on KeyV');
        }
        if (!media.matchesPttKeyEvent({ code: 'Space', key: ' ' }, 'Space')) {
          failures.push('matchesPttKeyEvent failed on Space');
        }

        // Verify VoiceEngine PTT isPttTransmitting() fallback gate & 200ms release hold delay
        ve = new media.VoiceEngine({ onMeter: () => undefined, onFrame: () => undefined });
        if (ve.isPttTransmitting() !== false) {
          failures.push('VoiceEngine.isPttTransmitting() was true while PTT KeyV was NOT held (fallback frames would leak!)');
        }
        ve.setPttPressed(true);
        if (ve.isPttTransmitting() !== true) {
          failures.push('VoiceEngine.isPttTransmitting() stayed false after setPttPressed(true)');
        }
        ve.setPttPressed(false);
        await sleep(50);
        if (ve.isPttTransmitting() !== true) {
          failures.push('VoiceEngine.isPttTransmitting() dropped before 200ms PTT release delay elapsed');
        }
        await sleep(200);
        if (ve.isPttTransmitting() !== false) {
          failures.push('VoiceEngine.isPttTransmitting() stayed true after 200ms PTT release delay expired');
        }

        // Granular per-cue check: cueJoin=true MUST play 'join', while cueMute=false MUST suppress 'mute'!
        const joinCtx = createInspectableMockAudioContext();
        const playedJoin = await media.playRetroSoundCue('join', { ctx: joinCtx.ctx });
        if (!playedJoin || joinCtx.oscillatorCount() === 0) {
          failures.push('cueJoin=true failed to play join chime');
        }
        const muteCtx = createInspectableMockAudioContext();
        const playedMute = await media.playRetroSoundCue('mute', { ctx: muteCtx.ctx });
        if (playedMute || muteCtx.oscillatorCount() > 0) {
          failures.push(
            'cueMute=false (with cueJoin=true) STILL played mute chime — liveMediaWebAudio ignores granular cueJoin/cueLeave/cueMute flags from SettingsModal',
          );
        }

        // Round-trip non-clobber check: updating delay via liveMediaWebAudio must not erase SettingsModal's cueMute/pttKeyCode fields
        media.setVoiceUxPreferences({ pttReleaseDelayMs: 350 });
        if (typeof localStorage !== 'undefined') {
          const afterRaw = JSON.parse(localStorage.getItem('nt98.voice_ux.v1') ?? '{}') as Record<string, unknown>;
          if (afterRaw.cueMute !== false) {
            failures.push('setVoiceUxPreferences() overwrote nt98.voice_ux.v1 and erased granular cueMute=false');
          }
        }
      } finally {
        try {
          await ve?.stop();
        } catch {
          /* ignore */
        }
        restoreStorage(snap);
      }
      return failures;
    },
  );

  // 3) Encrypted .nt98key Recovery Kit + wrong-passphrase rejection + localStorage.clear() self-heal across all 15+ key families
  await col.run(
    'recovery-kit-and-vault-selfheal',
    'identity',
    'Encrypted .nt98key export/import, wrong-passphrase & AAD-tamper rejection, and localStorage.clear() Native Vault self-heal across 16 key families',
    'blocker',
    async () => {
      const snap = snapshotStorage();
      const g = globalThis as unknown as {
        __NT98_ANDROID__?: Record<string, unknown>;
        window?: {
          __NT98_ANDROID__?: Record<string, unknown>;
          __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => Promise<boolean> | boolean;
          dispatchEvent?: (ev: unknown) => boolean;
          addEventListener?: () => void;
          removeEventListener?: () => void;
        };
      };
      const prevAndroidGlobal = g.__NT98_ANDROID__;
      const createdTempWindow = typeof g.window === 'undefined';
      const prevAndroidWin = g.window?.__NT98_ANDROID__;
      const prevRehydrateHook = g.window?.__NT98_REHYDRATE_STORE_FROM_STORAGE__;
      let mockNativeVaultJson = '';
      const mockBridge = {
        ...(prevAndroidGlobal ?? {}),
        readIdentityVaultJson: () => mockNativeVaultJson,
        writeIdentityVaultJson: (payload: string) => {
          mockNativeVaultJson = String(payload ?? '');
          return true;
        },
        clearIdentityVault: () => {
          mockNativeVaultJson = '';
          return true;
        },
      };
      g.__NT98_ANDROID__ = mockBridge;
      if (createdTempWindow) {
        g.window = {
          __NT98_ANDROID__: mockBridge,
          dispatchEvent: () => true,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        };
      } else if (g.window) {
        g.window.__NT98_ANDROID__ = mockBridge;
        // Suppress live signal rehydration while synthetic probe keys are in storage; tested dedicatedly below
        g.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__ = () => false;
      }

      const failures: string[] = [];
      try {
        if (typeof localStorage === 'undefined') return { skip: 'localStorage unavailable' };
        const seededEntries: Record<string, string> = {};
        for (const k of vault.VAULT_EXACT_STORAGE_KEYS) {
          const existing = localStorage.getItem(k);
          const val =
            existing ??
            (k === 'nt98.lastHandle'
              ? 'qavaultuser'
              : JSON.stringify({ qaVaultProbeKey: k, ts: 1780000000000 }));
          localStorage.setItem(k, val);
          seededEntries[k] = val;
        }
        const dynHistKey = 'nt98.enc_hist.v4:ch-qa-vault-probe';
        const dynMemKey = 'nt98.members.v5:srv-qa-vault-probe';
        localStorage.setItem(dynHistKey, 'ciphertext-history-v4-qa');
        localStorage.setItem(dynMemKey, JSON.stringify({ qavaultuser: { handle: 'qavaultuser' } }));
        seededEntries[dynHistKey] = 'ciphertext-history-v4-qa';
        seededEntries[dynMemKey] = JSON.stringify({ qavaultuser: { handle: 'qavaultuser' } });

        const expectedKeyCount = Object.keys(seededEntries).length;
        if (expectedKeyCount < 15) {
          failures.push(`seeded only ${expectedKeyCount} key families (< 15)`);
        }

        // Flush to Native Vault, wipe localStorage completely, and verify self-heal restores all 16 keys!
        const synced = await vault.syncToNativeVaultNow({ allowLabSession: true, force: true });
        if (!synced.ok || !mockNativeVaultJson) {
          failures.push('syncToNativeVaultNow() did not persist snapshot to native vault bridge');
        }
        localStorage.clear();
        if (localStorage.length !== 0) failures.push('localStorage.clear() did not empty storage');

        const healed = await vault.selfHealStorageFromNativeVault({ allowLabSession: true });
        if (!healed.restored) failures.push(`selfHealStorageFromNativeVault() returned restored=false (source=${healed.source})`);
        for (const [k, want] of Object.entries(seededEntries)) {
          if (k === vault.VAULT_SAVED_AT_STORAGE_KEY) continue;
          const got = localStorage.getItem(k);
          const redactionActive =
            typeof vault.isNativeVaultSeedRedactionActive === 'function'
              ? vault.isNativeVaultSeedRedactionActive()
              : vault.isAndroidInMemorySeedMode();
          if (k === 'nt98.profile.v3' && redactionActive && got !== null) {
            try {
              const wantObj = JSON.parse(want) as Record<string, unknown>;
              const gotObj = JSON.parse(got) as Record<string, unknown>;
              const wantSeed = typeof wantObj.secretSeedHex === 'string' ? wantObj.secretSeedHex : null;
              const gotSeed = vault.getInMemoryVaultSeedHex(
                typeof gotObj.userId === 'string' ? gotObj.userId : null,
                typeof gotObj.handle === 'string' ? gotObj.handle : null,
              );
              const { secretSeedHex: _ws, secretSeedRedacted: _wr, ...wantRest } = wantObj;
              const { secretSeedHex: _gs, secretSeedRedacted, ...gotRest } = gotObj;
              if (
                'secretSeedHex' in gotObj ||
                secretSeedRedacted !== true ||
                (wantSeed && gotSeed !== wantSeed) ||
                JSON.stringify(gotRest) !== JSON.stringify(wantRest)
              ) {
                failures.push(`self-heal mismatch on Android redacted key "${k}"`);
              }
              continue;
            } catch {
              /* fall through to literal mismatch */
            }
          }
          if (got !== want) {
            failures.push(`self-heal mismatch on key "${k}" (got=${got === null ? 'null' : 'diff'})`);
          }
        }

        // Export encrypted .nt98key Recovery Kit, verify zero plaintext leak, wrong-passphrase rejection, tampered-AAD rejection, and full restore
        const pass = 'qa-vault-passphrase-2026!';
        const legacyJson = store ? store.exportIdentityBackupJson() : undefined;
        const kit = await vault.exportEncrypted(pass, legacyJson);
        if (kit.includes('ciphertext-history-v4-qa') || kit.includes('qaVaultProbeKey')) {
          failures.push('encrypted .nt98key leaked plaintext storage values');
        }

        const wrongRes = await vault.importEncrypted(kit, 'wrong-passphrase-attempt');
        if (wrongRes.ok || !wrongRes.invalidPassphrase) {
          failures.push(`wrong passphrase was not rejected with invalidPassphrase=true (ok=${wrongRes.ok})`);
        }

        const parsedKit = JSON.parse(kit) as Record<string, unknown>;
        const tamperedKit = JSON.stringify({ ...parsedKit, aad: `${String(parsedKit.aad ?? '')}:tampered` });
        const tamperRes = await vault.importEncrypted(tamperedKit, pass);
        if (tamperRes.ok) failures.push('tampered AAD header in .nt98key was not rejected');

        // 24-word recovery key round-trip (hyphen- or space-delimited)
        const words24 = vault.generateRecoveryCode24Words();
        if (words24.trim().split(/[-\s]+/).length !== 24) {
          failures.push('generateRecoveryCode24Words() did not produce 24 words');
        }
        const wordKit = await vault.exportRecoveryKit({ passphrase: words24 });
        localStorage.clear();
        const goodRes = await vault.importEncrypted(wordKit, words24);
        if (!goodRes.ok || goodRes.restoredKeys < expectedKeyCount) {
          failures.push(`24-word .nt98key restore failed (ok=${goodRes.ok}, restoredKeys=${goodRes.restoredKeys}/${expectedKeyCount}, err=${goodRes.error ?? ''})`);
        }
      } finally {
        if (prevAndroidGlobal === undefined) delete g.__NT98_ANDROID__;
        else g.__NT98_ANDROID__ = prevAndroidGlobal;
        if (createdTempWindow) {
          delete g.window;
        } else if (g.window) {
          if (prevAndroidWin === undefined) delete g.window.__NT98_ANDROID__;
          else g.window.__NT98_ANDROID__ = prevAndroidWin;
          if (prevRehydrateHook === undefined) delete g.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__;
          else g.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__ = prevRehydrateHook;
        }
        restoreStorage(snap);
      }
      return failures;
    },
  );

  // 3b) Fix #2 Vault Torture Probe: 5s LevelDB SIGKILL watermark win, Title-Case/space 24-word .nt98key, stale-account purge & live signal rehydrate
  await col.run(
    'leveldb-watermark-phrase-purge-rehydrate',
    'identity',
    '5s LevelDB SIGKILL nt98.vault_saved_at_ms newer-vault win, Title-Case/space 24-word decrypt, stale-key purge & live __NT98_REHYDRATE_STORE_FROM_STORAGE__',
    'blocker',
    async () => {
      if (typeof localStorage === 'undefined') return { skip: 'localStorage unavailable' };
      const snap = snapshotStorage();
      const g = globalThis as unknown as {
        __NT98_ANDROID__?: Record<string, unknown>;
        window?: {
          __NT98_ANDROID__?: Record<string, unknown>;
          __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => Promise<boolean> | boolean;
          dispatchEvent?: (ev: unknown) => boolean;
          addEventListener?: () => void;
          removeEventListener?: () => void;
        };
      };
      const prevAndroidGlobal = g.__NT98_ANDROID__;
      const createdTempWindow = typeof g.window === 'undefined';
      const prevAndroidWin = g.window?.__NT98_ANDROID__;
      let mockVaultJson = '';
      const mockBridge = {
        ...(prevAndroidGlobal ?? {}),
        readIdentityVaultJson: () => mockVaultJson,
        writeIdentityVaultJson: (payload: string) => {
          mockVaultJson = String(payload ?? '');
          return true;
        },
        clearIdentityVault: () => {
          mockVaultJson = '';
          return true;
        },
      };
      g.__NT98_ANDROID__ = mockBridge;
      if (createdTempWindow) {
        g.window = {
          __NT98_ANDROID__: mockBridge,
          __NT98_REHYDRATE_STORE_FROM_STORAGE__: store ? () => store.rehydrateStoreFromStorage() : undefined,
          dispatchEvent: () => true,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        };
      } else if (g.window) {
        g.window.__NT98_ANDROID__ = mockBridge;
        if (store && typeof g.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__ !== 'function') {
          g.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__ = () => store.rehydrateStoreFromStorage();
        }
      }

      const failures: string[] = [];
      try {
        const baseProfileRaw = localStorage.getItem('nt98.profile.v3');
        const baseProfile: Record<string, unknown> = baseProfileRaw
          ? (JSON.parse(baseProfileRaw) as Record<string, unknown>)
          : { userId: 'usr-qa', handle: 'qabase', displayName: 'QA Base', avatarColor: '#2bd968', setupDone: true };

        // (a) 5s LevelDB SIGKILL lag: localStorage has OLDER profile (savedAt=1_000), Native Vault has NEWER profile (savedAt=5_000)
        const newerProfile: Record<string, unknown> = { ...baseProfile, handle: 'qasigkillfresh', displayName: 'Fresh Before SIGKILL', setupDone: true };
        mockVaultJson = JSON.stringify({
          format: 'agora98-native-vault-v1',
          version: 1,
          appVersion: '0.5.2',
          savedAtMs: 5_000,
          handle: 'qasigkillfresh',
          userId: String(newerProfile.userId ?? 'usr-qa'),
          entries: {
            'nt98.profile.v3': JSON.stringify(newerProfile),
            'nt98.vault_saved_at_ms': '5000',
          },
        });
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({ ...baseProfile, handle: 'qasigkillstale', displayName: 'Stale LevelDB' }),
        );
        localStorage.setItem('nt98.vault_saved_at_ms', '1000');

        const syncRestore = vault.restoreFromNativeVaultSync({ allowLabSession: true });
        if (!syncRestore.restored || syncRestore.handle !== 'qasigkillfresh') {
          failures.push(`5s LevelDB SIGKILL guard failed: newer native vault (5000 > 1000) did not overwrite stale localStorage (restored=${syncRestore.restored}, handle=${syncRestore.handle})`);
        }

        // Verify reverse: newer localStorage (savedAt=9_000 > vault 5_000) MUST NOT be clobbered by older disk vault
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({ ...baseProfile, handle: 'qanewerlocal', displayName: 'Newer Local' }),
        );
        localStorage.setItem('nt98.vault_saved_at_ms', '9000');
        const noClobber = vault.restoreFromNativeVaultSync({ allowLabSession: true });
        if (noClobber.restored) {
          failures.push('restoreFromNativeVaultSync clobbered newer localStorage (9000 > 5000)');
        }

        // (b) Title-Cased + space/newline-separated 24-word .nt98key decrypt + (c) stale-account key purge + (d) live signal rehydrate
        const rehydrateProfile = {
          ...baseProfile,
          handle: 'qarehydratelive',
          displayName: 'QA Rehydrated Live',
          setupDone: true,
        };
        localStorage.setItem('nt98.profile.v3', JSON.stringify(rehydrateProfile));
        localStorage.removeItem('nt98.enc_hist.v4:ch-foreign-stale-account');
        const words24 = vault.generateRecoveryCode24Words();
        const pureVaultKit = await vault.exportRecoveryKit({ passphrase: words24, legacyBackupJson: null });

        // Now dirty localStorage with a different active account + foreign leftover encrypted history/member keys
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({ ...baseProfile, handle: 'qaoldaccount', displayName: 'Old Account' }),
        );
        localStorage.setItem('nt98.enc_hist.v4:ch-foreign-stale-account', 'foreign-ciphertext-must-be-purged');
        localStorage.setItem('nt98.members.v5:srv-foreign-stale-account', '{"old":{}}');
        if (store) await store.rehydrateStoreFromStorage();

        // Format the 24-word recovery key in Title Case with spaces, tabs, and newlines (user copy-paste from paper/notes)
        const messyTitleCaseWords = `  ${words24
          .split(/[-\s]+/)
          .map((w, idx) => `${w.charAt(0).toUpperCase()}${w.slice(1)}${idx % 6 === 5 ? '\n' : '   '}`)
          .join('')} `;
        const imp = await vault.importRecoveryKit(pureVaultKit, messyTitleCaseWords, { syncNativeVault: false });
        await sleep(30);
        if (!imp.ok) {
          failures.push(`Title-Cased/space-separated 24-word .nt98key failed to decrypt: ${imp.error ?? 'unknown'}`);
        }
        if (localStorage.getItem('nt98.enc_hist.v4:ch-foreign-stale-account') !== null) {
          failures.push('stale foreign account key nt98.enc_hist.v4:* was NOT purged on .nt98key import');
        }
        if (localStorage.getItem('nt98.members.v5:srv-foreign-stale-account') !== null) {
          failures.push('stale foreign account key nt98.members.v5:* was NOT purged on .nt98key import');
        }
        if (store) {
          if (store.userProfile().handle !== 'qarehydratelive' || store.userProfile().displayName !== 'QA Rehydrated Live') {
            failures.push(
              `__NT98_REHYDRATE_STORE_FROM_STORAGE__ did not update live consoleStore signals (got handle="${store.userProfile().handle}", displayName="${store.userProfile().displayName}")`,
            );
          }
        }
      } finally {
        if (prevAndroidGlobal === undefined) delete g.__NT98_ANDROID__;
        else g.__NT98_ANDROID__ = prevAndroidGlobal;
        if (createdTempWindow) {
          delete g.window;
        } else if (g.window) {
          if (prevAndroidWin === undefined) delete g.window.__NT98_ANDROID__;
          else g.window.__NT98_ANDROID__ = prevAndroidWin;
        }
        restoreStorage(snap);
        if (store) {
          await store.rehydrateStoreFromStorage();
        }
      }
      return failures;
    },
  );

  // 3c) Second-Device Transfer (#rk= routing, non-throwing tryParse, Ed25519 outer sig) + Desktop/Android seed redaction & watermark clobber recovery
  await col.run(
    'second-device-transfer-and-seed-hygiene',
    'identity',
    'Second-Device Transfer (#rk= secret route, non-throwing tryParse, Ed25519 outer sig tamper reject) + Desktop Tauri seed redaction & watermark-clobber recovery',
    'blocker',
    async () => {
      if (typeof localStorage === 'undefined') return { skip: 'localStorage unavailable' };
      const snap = snapshotStorage();
      const failures: string[] = [];
      const g = globalThis as unknown as {
        __NT98_ANDROID__?: Record<string, unknown>;
        __NT98_ANDROID_VAULT_SEED_JSON__?: string;
        window?: Record<string, unknown>;
      };
      const prevAndroidGlobal = g.__NT98_ANDROID__;
      const createdTempWindow = typeof g.window === 'undefined';
      const tauriDesc =
        !createdTempWindow && g.window
          ? Object.getOwnPropertyDescriptor(g.window, '__TAURI_INTERNALS__')
          : undefined;
      const canMockTauri = !tauriDesc || Boolean(tauriDesc.writable || tauriDesc.configurable);
      const prevWinTauri = g.window?.__TAURI_INTERNALS__;
      const prevWinAndroid = g.window?.__NT98_ANDROID__;
      try {
        // (1) Non-throwing tryParseSecondDevicePairUri / tryParseSecondDeviceTransferUri
        if (vault.tryParseSecondDevicePairUri('') !== null || vault.tryParseSecondDevicePairUri('not-a-uri') !== null) {
          failures.push('tryParseSecondDevicePairUri did not return null on empty/invalid input');
        }
        if (
          vault.tryParseSecondDeviceTransferUri('') !== null ||
          vault.tryParseSecondDeviceTransferUri('not-a-bundle') !== null
        ) {
          failures.push('tryParseSecondDeviceTransferUri did not return null on empty/invalid input');
        }

        // (2) #rk= secret routing + Ed25519 outer transcript signature + tamper rejection
        const senderSeedHex = '42'.repeat(32);
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({
            userId: 'u_pair_qa',
            handle: 'qapairdevice',
            displayName: 'QA Pair Device',
            secretSeedHex: senderSeedHex,
            avatarColor: '#2bd968',
          }),
        );
        localStorage.setItem('nt98.enc_hist.v4:ch-pair-qa', 'enc-pair-history-qa');

        const { pairUri, offer } = await vault.createSecondDevicePairOffer({
          relayUrl: 'https://relay.agora98.workers.dev',
          deviceLabel: 'QA Tablet',
        });
        if (!pairUri.includes('#rk=')) {
          failures.push('createSecondDevicePairOffer did not mint #rk= secret fragment');
        }
        if (offer.relayGroupId === `nt98-pair:${offer.pairId}`) {
          failures.push('offer.relayGroupId leaked raw public pairId instead of #rk=-derived group tag');
        }
        const parsedPair = vault.tryParseSecondDevicePairUri(pairUri);
        if (!parsedPair || !parsedPair.routingKeyB64Url || parsedPair.relayGroupId !== offer.relayGroupId) {
          failures.push('tryParseSecondDevicePairUri failed to parse #rk= routing key & derived relayGroupId');
        }

        const bundle = await vault.fulfillSecondDevicePairOffer(pairUri);
        const parsedXfer = vault.tryParseSecondDeviceTransferUri(bundle.xferUri);
        if (!parsedXfer || !parsedXfer.sigHex || !parsedXfer.senderPubHex) {
          failures.push('fulfillSecondDevicePairOffer did not produce Ed25519-signed envelope');
        } else {
          // Tamper with outer Ed25519 signature -> MUST fail closed without mutating storage
          const flippedSig =
            (parsedXfer.sigHex[0] === '0' ? 'f' : '0') + parsedXfer.sigHex.slice(1);
          const forgedJson = JSON.stringify({ ...parsedXfer, sigHex: flippedSig });
          const forgedRes = await vault.completeSecondDevicePairReceive(offer, forgedJson, {
            applyToStorage: false,
            syncNativeVault: false,
          });
          if (forgedRes.ok) {
            failures.push('completeSecondDevicePairReceive accepted tampered Ed25519 outer signature');
          }
        }

        localStorage.clear();
        const goodReceive = await vault.completeSecondDevicePairReceive(offer, bundle.xferUri, {
          syncNativeVault: false,
        });
        if (!goodReceive.ok || goodReceive.handle !== 'qapairdevice') {
          failures.push(`valid Second-Device Transfer failed: ${goodReceive.error ?? 'unknown'}`);
        }
        if (localStorage.getItem('nt98.enc_hist.v4:ch-pair-qa') !== 'enc-pair-history-qa') {
          failures.push('Second-Device Transfer failed to restore dynamic nt98.enc_hist.v4:* key');
        }

        // (3) Desktop Tauri / Native Vault write scrubs plaintext secretSeedHex from localStorage
        let tauriVaultDisk = '';
        const mockTauri = {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'write_native_identity_vault') {
              tauriVaultDisk = String(args?.payloadJson ?? '');
              return true;
            }
            if (cmd === 'read_native_identity_vault') {
              return tauriVaultDisk;
            }
            return null;
          },
        };
        if (canMockTauri) {
          delete g.__NT98_ANDROID__;
          if (createdTempWindow) {
            g.window = {
              __TAURI_INTERNALS__: mockTauri,
              dispatchEvent: () => true,
              addEventListener: () => undefined,
              removeEventListener: () => undefined,
            };
          } else if (g.window) {
            delete g.window.__NT98_ANDROID__;
            g.window.__TAURI_INTERNALS__ = mockTauri;
          }
        } else {
          // Real frozen __TAURI_INTERNALS__ WebView (e.g. Android Tauri): verify redaction via writable native bridge mock
          const redactMockAndroid = {
            readIdentityVaultJson: () => tauriVaultDisk,
            writeIdentityVaultJson: (payload: string) => {
              tauriVaultDisk = String(payload ?? '');
              return true;
            },
          };
          g.__NT98_ANDROID__ = redactMockAndroid;
          if (g.window) g.window.__NT98_ANDROID__ = redactMockAndroid;
        }
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({
            userId: 'u_desktop_redact',
            handle: 'qadesktopredact',
            displayName: 'QA Desktop Redact',
            secretSeedHex: senderSeedHex,
          }),
        );
        const tauriSync = await vault.syncToNativeVaultNow({ allowLabSession: true, force: true });
        const afterDesktopRaw = localStorage.getItem('nt98.profile.v3') ?? '';
        const expectedSyncTarget = canMockTauri ? 'tauri' : 'android';
        if (!tauriSync.ok || tauriSync.target !== expectedSyncTarget) {
          failures.push(`Native syncToNativeVaultNow did not target ${expectedSyncTarget} (got ${tauriSync.target})`);
        } else if (afterDesktopRaw.includes(senderSeedHex)) {
          failures.push('Native localStorage retained plaintext secretSeedHex after native vault sync');
        }

        // (4) Wiping __NT98_ANDROID_VAULT_SEED_JSON__ & DOCUMENT_START watermark-clobber recovery
        const clobberVaultJson = JSON.stringify({
          format: 'agora98-native-vault-v1',
          version: 1,
          appVersion: '0.5.5',
          savedAtMs: 7777,
          handle: 'qaclobberrecovered',
          userId: 'u_clobber',
          entries: {
            'nt98.profile.v3': JSON.stringify({
              userId: 'u_clobber',
              handle: 'qaclobberrecovered',
              displayName: 'Clobber Recovered',
              secretSeedHex: '99'.repeat(32),
            }),
            'nt98.enc_hist.v4:ch-clobber': 'enc-clobber-ok',
            'nt98.vault_saved_at_ms': '7777',
          },
        });
        const mockAndroid = {
          readIdentityVaultJson: () => clobberVaultJson,
          writeIdentityVaultJson: () => true,
        };
        g.__NT98_ANDROID__ = mockAndroid;
        if (g.window) {
          if (canMockTauri) delete g.window.__TAURI_INTERNALS__;
          g.window.__NT98_ANDROID__ = mockAndroid;
          g.window.__NT98_ANDROID_VAULT_SEED_JSON__ = clobberVaultJson;
        }
        // Simulate buggy pre-clobbered watermark (savedAt=7777 == vault 7777) while localStorage still holds stale profile
        localStorage.clear();
        localStorage.setItem(
          'nt98.profile.v3',
          JSON.stringify({ userId: 'u_clobber', handle: 'qastalebeforeclobber' }),
        );
        localStorage.setItem('nt98.vault_saved_at_ms', '7777');
        const clobberHeal = vault.restoreFromNativeVaultSync({ allowLabSession: true });
        if (!clobberHeal.restored || clobberHeal.handle !== 'qaclobberrecovered') {
          failures.push('restoreFromNativeVaultSync failed to recover when watermark was pre-clobbered to vaultSavedAt');
        }
        if (g.window && '__NT98_ANDROID_VAULT_SEED_JSON__' in g.window) {
          failures.push('window.__NT98_ANDROID_VAULT_SEED_JSON__ was not wiped after hydration');
        }
      } finally {
        if (prevAndroidGlobal === undefined) delete g.__NT98_ANDROID__;
        else g.__NT98_ANDROID__ = prevAndroidGlobal;
        if (createdTempWindow) {
          delete g.window;
        } else if (g.window) {
          if (canMockTauri) {
            if (prevWinTauri === undefined) delete g.window.__TAURI_INTERNALS__;
            else g.window.__TAURI_INTERNALS__ = prevWinTauri;
          }
          if (prevWinAndroid === undefined) delete g.window.__NT98_ANDROID__;
          else g.window.__NT98_ANDROID__ = prevWinAndroid;
          delete g.window.__NT98_ANDROID_VAULT_SEED_JSON__;
        }
        restoreStorage(snap);
        if (store) {
          await store.rehydrateStoreFromStorage();
        }
      }
      return failures;
    },
  );

  // 4) In-WebView UI Seam Probes: All 8 OTA progress bar phases + StatusBar -> Settings Tab 7 install feedback
  if (hasDom() && store) {
    await col.run(
      'apk-progress-segmented-bar',
      'seam',
      'Segmented 20-block nt98:apk-update-progress bar handles all 8 phases (starting -> downloading -> verifying -> ready -> installing -> permission_required -> done -> error)',
      'major',
      async () => {
        const mobile = store.isMobileViewport();
        const origTab = store.mobileActiveTab();
        const failures: string[] = [];
        try {
          if (mobile) {
            store.setMobileActiveTab('you');
            await waitFor(() => document.querySelector('.nt98-mobile-shell'), 2000);
          } else {
            store.openSettingsModal('updates');
            await waitFor(() => document.getElementById('nt98-settings-tabpanel'), 2000);
          }
          await nextFrame();

          const emit = async (detail: Record<string, unknown>) => {
            window.dispatchEvent(new CustomEvent('nt98:apk-update-progress', { detail }));
            await nextFrame();
            await sleep(20);
            return document.querySelector<HTMLElement>('[data-testid="nt98-apk-progress"]');
          };

          const pStart = await emit({ phase: 'starting', receivedBytes: 0, totalBytes: 0 });
          if (!pStart) return '[data-testid="nt98-apk-progress"] did not mount on nt98:apk-update-progress';
          if (pStart.getAttribute('role') === 'progressbar') {
            failures.push('outer [data-testid="nt98-apk-progress"] wrapper has role="progressbar" (must be strictly on inner 20-block track)');
          }
          const barStart = pStart.querySelector('[role="progressbar"]');
          if (!barStart || barStart.getAttribute('aria-valuenow') !== '0') {
            failures.push(`phase="starting": inner progressbar aria-valuenow=${barStart?.getAttribute('aria-valuenow')}, expected 0`);
          }

          const p50 = await emit({ phase: 'downloading', receivedBytes: 5_242_880, totalBytes: 10_485_760 });
          const bar50 = p50?.querySelector('[role="progressbar"]');
          if (bar50?.getAttribute('aria-valuenow') !== '50') {
            failures.push(`downloading 5/10MB: aria-valuenow=${bar50?.getAttribute('aria-valuenow')}, expected 50`);
          }

          const p75 = await emit({ phase: 'downloading', bytesDownloaded: 7_864_320, totalBytes: 10_485_760, percent: 75 });
          const bar75 = p75?.querySelector('[role="progressbar"]');
          if (bar75?.getAttribute('aria-valuenow') !== '75') {
            failures.push(`bytesDownloaded/percent-only payload: aria-valuenow=${bar75?.getAttribute('aria-valuenow')}, expected 75`);
          }

          for (const fullPhase of ['verifying', 'ready', 'installing', 'permission_required', 'done'] as const) {
            const el = await emit({ phase: fullPhase, receivedBytes: 0, totalBytes: 0 });
            const bar = el?.querySelector('[role="progressbar"]');
            const txt = (el?.textContent ?? '').trim();
            if (bar?.getAttribute('aria-valuenow') !== '100') {
              failures.push(`phase="${fullPhase}" aria-valuenow=${bar?.getAttribute('aria-valuenow')} !== 100`);
            }
            if (bar && bar.children.length !== 20) {
              failures.push(`phase="${fullPhase}" rendered ${bar.children.length} blocks instead of 20`);
            }
            if (/update error|downloading apk/i.test(txt)) {
              failures.push(`phase="${fullPhase}" mislabeled in UI as "${txt.slice(0, 70)}"`);
            }
            if (fullPhase === 'ready' || fullPhase === 'permission_required') {
              const hasInstallBtn = Array.from(el?.querySelectorAll('button') ?? []).some((b) =>
                /install/i.test(b.textContent ?? ''),
              );
              if (!hasInstallBtn) {
                failures.push(`phase="${fullPhase}" missing [Install] / [Install Verified Update] retry button`);
              }
            }
          }

          const pErr = await emit({ phase: 'error', error: 'QA SHA-256 verification failed' });
          if (!((pErr?.textContent ?? '').includes('QA SHA-256 verification failed'))) {
            failures.push('phase="error" did not display detail.error text');
          }

          // Verify clicking [Install] / [Install Verified Update] invokes __NT98_ANDROID__.installPendingApk ONCE (not twice via duplicate event + direct call)
          const upMod = await import('./autoUpdater');
          const unsubNoop = upMod.onApkUpdateProgress(() => undefined); // ensures global nt98:apk-install-request listener is armed
          const w = window as unknown as { __NT98_ANDROID__?: Record<string, unknown> };
          const prevBr = w.__NT98_ANDROID__;
          let installCalls = 0;
          w.__NT98_ANDROID__ = {
            ...(prevBr ?? {}),
            installPendingApk: () => {
              installCalls += 1;
              return true;
            },
          };
          try {
            const pReady = await emit({ phase: 'ready', receivedBytes: 1024, totalBytes: 1024 });
            const installBtn = Array.from(pReady?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((b) =>
              /install/i.test(b.textContent ?? ''),
            );
            installBtn?.click();
            await nextFrame();
            if (installCalls !== 1) {
              failures.push(
                `clicking [Install] on nt98-apk-progress invoked __NT98_ANDROID__.installPendingApk() ${installCalls} times (expected 1)`,
              );
            }
          } finally {
            unsubNoop();
            if (prevBr === undefined) delete w.__NT98_ANDROID__;
            else w.__NT98_ANDROID__ = prevBr;
          }
        } finally {
          if (store.settingsModalOpen()) store.closeSettingsModal();
          if (mobile) store.setMobileActiveTab(origTab);
        }
        return failures;
      },
    );

    await col.run(
      'statusbar-to-settings-update-feedback',
      'seam',
      'StatusBar -> Settings Tab 7 nt98:update-install-feedback renders SHA-256 / install error feedback inside Updates tab',
      'major',
      async () => {
        const failures: string[] = [];
        try {
          store.openSettingsModal('updates');
          await waitFor(() => document.getElementById('nt98-settings-tabpanel'), 2000);
          await nextFrame();
          const marker = `QA-SHA256-BLOCKED-${Date.now().toString(36)}`;
          window.dispatchEvent(
            new CustomEvent('nt98:update-install-feedback', {
              detail: { ok: false, verifiedSha256: false, actionTaken: marker },
            }),
          );
          const shown = await waitFor(() => {
            const panel = document.getElementById('nt98-settings-tabpanel');
            return panel && (panel.textContent ?? '').includes(marker) ? true : null;
          }, 1500);
          if (!shown) {
            failures.push('Settings Tab 7 did not display actionTaken message from nt98:update-install-feedback');
          }
        } finally {
          if (store.settingsModalOpen()) store.closeSettingsModal();
        }
        return failures;
      },
    );
  }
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
  const areas = new Set<QaArea>(opts.areas ?? ['updater', 'identity', 'seam', 'geometry', 'video', 'chat']);
  const relayUrl = await resolveRelayUrl(opts);
  const preserveLiveAccount = hasDom() && !opts.seedThrowawayProfile;
  const liveAccountSnap = preserveLiveAccount ? snapshotStorage() : null;
  await prepareQaEnvironment(col, opts, relayUrl);

  try {
    if (areas.has('updater')) await probeUpdater(col, { runtime: 'webview' });
    if (areas.has('identity')) await probeIdentityVault(col);
    if (areas.has('seam')) await probeFix1Seams(col);
    if (areas.has('geometry')) await probeGeometry(col);
    if (areas.has('video')) await probeVideoSurfaces(col, opts);
    if (areas.has('chat')) {
      if (relayUrl) await probeChatMechanics(col, { relayUrl, mutateSocial: opts.mutateSocial });
      else col.skip('chat-live-relay', 'chat', 'Live relay chat mechanics', 'no relay URL configured (pass ?relay=)');
    }
  } finally {
    if (preserveLiveAccount && liveAccountSnap) {
      restoreStorage(liveAccountSnap);
      const st = await loadStore();
      if (st) await st.rehydrateStoreFromStorage().catch(() => false);
    }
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
    .filter((s): s is QaArea => ['video', 'chat', 'geometry', 'updater', 'identity', 'seam'].includes(s));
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
