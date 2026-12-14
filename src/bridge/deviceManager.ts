/* ==========================================================================
   AGORA98 (NT98 v0.5.1) — Hardware Media Device Manager & Android Route Bridge
   - Enumerates Microphones, Speakers/Headphones, and Cameras with friendly
     fallback labels prior to permission grant and clean headless defaults.
   - Serializes all `getUserMedia` calls through an async mutex + monotonic
     request ID so rapid toggles / mobile front-rear camera flips never race.
   - Real 48 kHz WebAudio Mic Test (GainNode + AnalyserNode @ 20 Hz, optional
     loopback to destination ONLY when loopback === true).
   - Crisp Win98 two-tone stereo speaker test chime (523.25 Hz -> 659.25 Hz)
     with AudioContext.setSinkId / HTMLAudioElement.setSinkId output routing.
   - Real getUserMedia camera preview (720p/1080p/1440p @ 30/60 FPS) + mobile
     `switchCameraFacingMode('user' | 'environment', res, fps)`; animated
     <canvas>.captureStream(fps) fallback is strictly gated behind
     `opts?.allowFallback === true`.
   - Android native AudioManager communication routing (`listAndroidAudioRoutes`,
     `getAndroidAudioRoute`, `setAndroidAudioRoute`) bridging `window.__NT98_ANDROID__`.
   - localStorage (`nt98.devices.v3`) persistence (preserving `sidetoneEnabled`
     and forcing `cameraActive: false` on cold load) + Node 25 strip-only safe.
   ========================================================================== */

import type { AudioOutputRouteId, DeviceSelectionState, MediaDeviceOption } from '../types/nt98';

export const DEVICE_STORAGE_KEY = 'nt98.devices.v3';

export const DEFAULT_DEVICE_STATE: DeviceSelectionState = {
  micDeviceId: 'default',
  speakerDeviceId: 'default',
  cameraDeviceId: 'default',
  inputGainPct: 100,
  outputVolumePct: 100,
  cameraResolution: '1080p',
  cameraFps: 60,
  rnnoiseEnabled: true,
  aecEnabled: true,
  agcEnabled: true,
  voiceBitrateKbps: 128,
  micMuted: false,
  speakerDeafened: false,
  cameraActive: false,
  sidetoneEnabled: false,
};

export const CAMERA_DRIVER_INIT_TIMEOUT_MS = 6500;

export interface CameraCaptureOptions {
  allowFallback?: boolean;
  currentStream?: MediaStream | null;
  /** Optional per-tier driver-init timeout override (defaults to `CAMERA_DRIVER_INIT_TIMEOUT_MS` once permission is granted). */
  tierInitTimeoutMs?: number;
}

export interface MicTestOptions {
  allowFallback?: boolean;
}

interface Nt98AndroidNativeBridge {
  setCallActive?: (active: boolean, title: string) => void;
  listAudioRoutes?: () => string;
  getAudioRoute?: () => string;
  setAudioRoute?: (route: string) => string;
  listNativeCaptureTargetsJson?: () => string;
  startNativeScreenAudioCapture?: (
    width: number,
    height: number,
    fps: number,
    captureAudio: boolean,
  ) => string;
  pollNativeScreenAudioPacket?: (lastFrameSeq: number) => string;
  stopNativeScreenAudioCapture?: () => boolean;
  getHardwareEcoProfileJson?: () => string;
}

const VALID_AUDIO_ROUTES: ReadonlyArray<AudioOutputRouteId> = ['speaker', 'earpiece', 'bluetooth'] as const;
let currentAndroidAudioRoute: AudioOutputRouteId = 'speaker';

function isValidAudioOutputRoute(val: unknown): val is AudioOutputRouteId {
  return val === 'speaker' || val === 'earpiece' || val === 'bluetooth';
}

function getAndroidBridge(): Nt98AndroidNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __NT98_ANDROID__?: Nt98AndroidNativeBridge };
  return w.__NT98_ANDROID__ && typeof w.__NT98_ANDROID__ === 'object' ? w.__NT98_ANDROID__ : null;
}

export function hasAndroidNativeScreenCapture(): boolean {
  const bridge = getAndroidBridge();
  return Boolean(bridge && typeof bridge.startNativeScreenAudioCapture === 'function');
}

function parseAndroidRouteString(raw: unknown): AudioOutputRouteId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (isValidAudioOutputRoute(trimmed)) return trimmed;
  try {
    const parsed = JSON.parse(raw) as { route?: unknown; active?: unknown } | string | null;
    if (typeof parsed === 'string' && isValidAudioOutputRoute(parsed.toLowerCase())) {
      return parsed.toLowerCase() as AudioOutputRouteId;
    }
    if (parsed && typeof parsed === 'object') {
      const candidate = String(parsed.route ?? parsed.active ?? '').trim().toLowerCase();
      if (isValidAudioOutputRoute(candidate)) return candidate;
    }
  } catch {
    /* non-JSON route return value */
  }
  return null;
}

export function listAndroidAudioRoutes(): AudioOutputRouteId[] {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.listAudioRoutes !== 'function') {
    return ['speaker'];
  }
  try {
    const raw = bridge.listAudioRoutes();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const valid: AudioOutputRouteId[] = [];
      for (const item of parsed) {
        const clean = typeof item === 'string' ? item.trim().toLowerCase() : '';
        if (isValidAudioOutputRoute(clean) && !valid.includes(clean)) {
          valid.push(clean);
        }
      }
      if (valid.length > 0) {
        if (!valid.includes(currentAndroidAudioRoute)) {
          currentAndroidAudioRoute = valid[0];
        }
        return valid;
      }
    }
  } catch {
    /* fallback to default speaker route */
  }
  return ['speaker'];
}

export function getAndroidAudioRoute(): AudioOutputRouteId {
  const bridge = getAndroidBridge();
  if (bridge && typeof bridge.getAudioRoute === 'function') {
    try {
      const resolved = parseAndroidRouteString(bridge.getAudioRoute());
      if (resolved) {
        currentAndroidAudioRoute = resolved;
        return resolved;
      }
    } catch {
      /* fallback to tracked state */
    }
  }
  const available = listAndroidAudioRoutes();
  if (!available.includes(currentAndroidAudioRoute)) {
    currentAndroidAudioRoute = available[0] ?? 'speaker';
  }
  return currentAndroidAudioRoute;
}

export function setAndroidAudioRoute(route: AudioOutputRouteId): AudioOutputRouteId {
  const requested: AudioOutputRouteId = VALID_AUDIO_ROUTES.includes(route) ? route : 'speaker';
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.setAudioRoute !== 'function') {
    currentAndroidAudioRoute = 'speaker';
    return currentAndroidAudioRoute;
  }
  try {
    const rawResult = bridge.setAudioRoute(requested);
    const parsed = parseAndroidRouteString(rawResult);
    if (parsed) {
      currentAndroidAudioRoute = parsed;
      return parsed;
    }
    const available = listAndroidAudioRoutes();
    if (available.includes(requested)) {
      currentAndroidAudioRoute = requested;
    } else if (available.length > 0) {
      currentAndroidAudioRoute = available[0];
    }
  } catch {
    /* keep current route if Android AudioManager call failed */
  }
  return currentAndroidAudioRoute;
}

export function setAndroidCallKeepalive(active: boolean, title = 'AGORA98 Encrypted Call'): void {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.setCallActive !== 'function') return;
  try {
    bridge.setCallActive(Boolean(active), String(title || 'AGORA98 Encrypted Call'));
  } catch {
    /* ignore native bridge errors */
  }
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

export function normalizeDeviceState(raw: Partial<DeviceSelectionState> | null | undefined): DeviceSelectionState {
  const src = raw ?? {};
  const resolution =
    src.cameraResolution === '720p' || src.cameraResolution === '1080p' || src.cameraResolution === '1440p'
      ? src.cameraResolution
      : DEFAULT_DEVICE_STATE.cameraResolution;
  const fps: 30 | 60 | 120 =
    src.cameraFps === 120 ? 120 : src.cameraFps === 30 ? 30 : DEFAULT_DEVICE_STATE.cameraFps;
  return {
    micDeviceId: typeof src.micDeviceId === 'string' && src.micDeviceId.length > 0 ? src.micDeviceId : 'default',
    speakerDeviceId:
      typeof src.speakerDeviceId === 'string' && src.speakerDeviceId.length > 0 ? src.speakerDeviceId : 'default',
    cameraDeviceId:
      typeof src.cameraDeviceId === 'string' && src.cameraDeviceId.length > 0 ? src.cameraDeviceId : 'default',
    inputGainPct: Math.round(clampNumber(src.inputGainPct, 0, 200, DEFAULT_DEVICE_STATE.inputGainPct)),
    outputVolumePct: Math.round(clampNumber(src.outputVolumePct, 0, 200, DEFAULT_DEVICE_STATE.outputVolumePct)),
    cameraResolution: resolution,
    cameraFps: fps,
    rnnoiseEnabled: typeof src.rnnoiseEnabled === 'boolean' ? src.rnnoiseEnabled : DEFAULT_DEVICE_STATE.rnnoiseEnabled,
    aecEnabled: typeof src.aecEnabled === 'boolean' ? src.aecEnabled : DEFAULT_DEVICE_STATE.aecEnabled,
    agcEnabled: typeof src.agcEnabled === 'boolean' ? src.agcEnabled : DEFAULT_DEVICE_STATE.agcEnabled,
    voiceBitrateKbps: Math.round(clampNumber(src.voiceBitrateKbps, 64, 510, DEFAULT_DEVICE_STATE.voiceBitrateKbps)),
    micMuted: typeof src.micMuted === 'boolean' ? src.micMuted : DEFAULT_DEVICE_STATE.micMuted,
    speakerDeafened:
      typeof src.speakerDeafened === 'boolean' ? src.speakerDeafened : DEFAULT_DEVICE_STATE.speakerDeafened,
    cameraActive: typeof src.cameraActive === 'boolean' ? src.cameraActive : DEFAULT_DEVICE_STATE.cameraActive,
    sidetoneEnabled:
      typeof src.sidetoneEnabled === 'boolean'
        ? src.sidetoneEnabled
        : (DEFAULT_DEVICE_STATE.sidetoneEnabled ?? false),
  };
}

const VIRTUAL_OR_CAPTURE_CAMERA_RE =
  /\b(rear|back|environment|world|capture card|hdmi|obs|virtual|nvidia broadcast|elgato|cam link|droidcam|iriun|ndi|manycam|xsplit|snap camera|camo|mmhmm)\b/i;

export function isVirtualOrCaptureCameraLabel(label: string | null | undefined): boolean {
  return /\b(capture card|hdmi|obs|virtual|nvidia broadcast|elgato|cam link|droidcam|iriun|ndi|manycam|xsplit|snap camera|camo|mmhmm)\b/i.test(
    String(label ?? ''),
  );
}

export function shouldMirrorCameraStream(
  stream: MediaStream | null | undefined,
  fallbackLabel = '',
): boolean {
  const track = stream?.getVideoTracks?.()[0];
  const facing =
    typeof track?.getSettings === 'function'
      ? (track.getSettings() as MediaTrackSettings & { facingMode?: string }).facingMode
      : undefined;
  if (facing === 'environment') return false;
  const label = `${track?.label ?? ''} ${fallbackLabel}`.trim();
  if (VIRTUAL_OR_CAPTURE_CAMERA_RE.test(label)) {
    return false;
  }
  return true;
}

export function loadDeviceSelection(): DeviceSelectionState {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_DEVICE_STATE };
  }
  try {
    const raw = localStorage.getItem(DEVICE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DEVICE_STATE };
    const parsed = JSON.parse(raw) as Partial<DeviceSelectionState>;
    const normalized = normalizeDeviceState(parsed);
    return {
      ...normalized,
      cameraActive: false,
    };
  } catch {
    return { ...DEFAULT_DEVICE_STATE };
  }
}

export function saveDeviceSelection(next: Partial<DeviceSelectionState>): DeviceSelectionState {
  const merged = normalizeDeviceState({
    ...loadDeviceSelection(),
    ...next,
  });
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(DEVICE_STORAGE_KEY, JSON.stringify({ ...merged, cameraActive: false }));
    } catch {
      // Ignore private-mode or quota storage errors
    }
  }
  return merged;
}

type AudioContextWithSink = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type MediaElementWithSink = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function resolutionDimensions(resolution: '720p' | '1080p' | '1440p'): { width: number; height: number } {
  if (resolution === '1440p') return { width: 2560, height: 1440 };
  if (resolution === '720p') return { width: 1280, height: 720 };
  return { width: 1920, height: 1080 };
}

/* --------------------------------------------------------------------------
   Fix #1 — Platform-aware capture policy (macOS WKWebView / Android emulator)
   -------------------------------------------------------------------------- */

export type MediaCapturePlatform = 'mac-webkit' | 'android-emulator' | 'android' | 'windows' | 'linux' | 'other';

export const DEVICE_FALLBACK_NOTICE_EVENT = 'nt98:device-fallback-notice';

/** Classifies the current WebView runtime for capture-constraint tuning (pure: pass a UA for tests). */
export function detectMediaCapturePlatform(userAgent?: string): MediaCapturePlatform {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent
        : '';
  if (/Android/i.test(ua)) {
    return /sdk_gphone|Emulator|Android SDK built for|goldfish|ranchu/i.test(ua) ? 'android-emulator' : 'android';
  }
  if (/Macintosh|Mac OS X/i.test(ua) && /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg\//i.test(ua)) {
    return 'mac-webkit';
  }
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux|X11/i.test(ua)) return 'linux';
  return 'other';
}

/** Built-in laptop cameras (FaceTime HD / iSight) underexpose badly at 60 FPS in normal indoor light. */
export function isBuiltInLaptopCameraLabel(label: string | null | undefined): boolean {
  return /facetime|isight|built-?in|integrated|macbook/i.test(String(label ?? ''));
}

export interface CameraConstraintTier {
  label: string;
  video: MediaTrackConstraints | true;
}

/**
 * Multi-tier camera constraint ladder: ideal -> same-res @30 -> 720p30 -> `{ video: true }`.
 * Android emulators start at 720p30 (software VP8/VP9 encoders starve at 1080p60).
 */
export function buildCameraConstraintTiers(
  cameraDeviceId: string,
  width: number,
  height: number,
  fps: number,
  platform: MediaCapturePlatform = detectMediaCapturePlatform(),
): CameraConstraintTier[] {
  const exact = cameraDeviceId && cameraDeviceId !== 'default' ? { deviceId: { exact: cameraDeviceId } } : {};
  const tiers: CameraConstraintTier[] = [];
  const push = (label: string, video: MediaTrackConstraints | true) => {
    const key = JSON.stringify(video);
    if (!tiers.some((t) => JSON.stringify(t.video) === key)) tiers.push({ label, video });
  };
  const emulator = platform === 'android-emulator';
  const w = emulator ? Math.min(width, 1280) : width;
  const h = emulator ? Math.min(height, 720) : height;
  const f = emulator ? Math.min(fps, 30) : fps;
  push('ideal', { ...exact, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: f } });
  if (f > 30) push('30fps', { ...exact, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } });
  push('720p30', { ...exact, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } });
  if (cameraDeviceId && cameraDeviceId !== 'default') {
    push('device-any', { ...exact });
    // If a persisted WebKit deviceId hash rotated across sessions, fall back to full ideal resolution on default camera before bare `true`
    push('default-ideal', { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: Math.min(f, 30) } });
  }
  push('any', true);
  return tiers;
}

export function formatDeviceFallbackMessage(
  kind: 'audioinput' | 'audiooutput' | 'videoinput',
  label: string,
): string {
  const noun = kind === 'videoinput' ? 'Camera' : kind === 'audiooutput' ? 'Speaker' : 'Microphone';
  const target = String(label ?? '').trim() || `Default System ${noun}`;
  return `${noun} disconnected — switched to ${target}`;
}

/** Dispatches `nt98:device-fallback-notice` with `{ kind, label, message }` so UI toasts never hardcode headset text. */
export function dispatchDeviceFallbackNotice(
  kind: 'audioinput' | 'audiooutput' | 'videoinput',
  label: string,
  extra?: Record<string, unknown>,
): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    const Ctor = (globalThis as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent;
    if (typeof Ctor !== 'function') return;
    const message =
      typeof extra?.message === 'string' && extra.message.trim().length > 0
        ? extra.message.trim()
        : formatDeviceFallbackMessage(kind, label);
    window.dispatchEvent(
      new Ctor(DEVICE_FALLBACK_NOTICE_EVENT, {
        detail: { kind, label, ...(extra ?? {}), message },
      }),
    );
  } catch {
    /* ignore dispatch errors */
  }
}

function makeAbortError(message: string): Error {
  try {
    if (typeof DOMException === 'function') return new DOMException(message, 'AbortError');
  } catch {
    /* fall through */
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      /* ignore */
    }
  }
}

const USER_MEDIA_ACQUIRE_TIMEOUT_MS = 12_000;

/**
 * Bounds a pending `getUserMedia` call so an unresponsive OS/driver prompt
 * never deadlocks the serialized `gumMutex`, releasing any late-arriving tracks.
 */
async function acquireStreamWithTimeout(
  gumPromise: Promise<MediaStream>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<MediaStream> {
  let timedOut = false;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  try {
    return await Promise.race([
      gumPromise.then(
        (st) => {
          if (timedOut) {
            stopStreamTracks(st);
            throw new Error(timeoutMessage);
          }
          return st;
        },
        (err) => {
          if (timedOut) {
            throw new Error(timeoutMessage);
          }
          throw err;
        },
      ),
      new Promise<MediaStream>((_, reject) => {
        timerId = globalThis.setTimeout(() => {
          timedOut = true;
          reject(new Error(timeoutMessage));
        }, timeoutMs);
        (timerId as unknown as { unref?: () => void })?.unref?.();
      }),
    ]);
  } finally {
    if (timerId !== null) globalThis.clearTimeout(timerId);
  }
}

function inferFacingFromLabel(label: string): 'user' | 'environment' | null {
  if (/\b(back|rear|environment|world)\b/i.test(label)) return 'environment';
  if (/\b(front|user|selfie|facetime)\b/i.test(label)) return 'user';
  return null;
}

async function resumeAudioContextBounded(ctx: AudioContext, maxWaitMs = 220): Promise<void> {
  if (ctx.state === 'running') return;
  await Promise.race([
    ctx.resume().catch(() => undefined),
    new Promise<void>((resolve) => globalThis.setTimeout(resolve, maxWaitMs)),
  ]);
}

function createAudioContextSafe(Ctor: typeof AudioContext): AudioContext {
  try {
    return new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
  } catch {
    return new Ctor();
  }
}

export interface WatchTrackAutoRecoveryOptions {
  track: MediaStreamTrack;
  kind: 'audioinput' | 'videoinput';
  preferredDeviceId?: string;
  buildFallbackConstraints?: () => MediaStreamConstraints;
  onRecovered?: (stream: MediaStream, track: MediaStreamTrack) => void;
}

export class HardwareDeviceManager {
  private gumMutex: Promise<unknown> = Promise.resolve();
  private gumRequestSeq = 0;
  private cameraRequestSeq = 0;
  private lastActiveCameraStream: MediaStream | null = null;
  private hasGrantedVideoPermission = false;

  /** Latest monotonic `getUserMedia` request ID issued through this device manager. */
  get latestRequestId(): number {
    return this.gumRequestSeq;
  }

  /** Latest monotonic camera preview / flip request ID (used for C1 stale-request cancellation). */
  get latestCameraRequestId(): number {
    return this.cameraRequestSeq;
  }

  /** Serializes all `getUserMedia` calls through a strict FIFO async mutex with monotonic request IDs. */
  private runSerializedUserMedia<T>(task: (requestId: number) => Promise<T>): Promise<T> {
    const requestId = ++this.gumRequestSeq;
    const run = this.gumMutex.then(
      () => task(requestId),
      () => task(requestId),
    );
    this.gumMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Public serialized `getUserMedia` entry point so `VoiceEngine` and camera capture
   * never contend concurrently on macOS AVFoundation / Android Camera2 + AudioRecord HALs.
   */
  async acquireUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    return this.callGetUserMedia(constraints);
  }

  private async callGetUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    return this.runSerializedUserMedia(async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia unavailable in this runtime');
      }
      return acquireStreamWithTimeout(
        navigator.mediaDevices.getUserMedia(constraints),
        USER_MEDIA_ACQUIRE_TIMEOUT_MS,
        `Media device initialization timed out after ${USER_MEDIA_ACQUIRE_TIMEOUT_MS}ms`,
      );
    });
  }

  private rememberActiveCameraStream(stream: MediaStream): void {
    this.lastActiveCameraStream = stream;
    this.hasGrantedVideoPermission = true;
    for (const tr of stream.getTracks()) {
      tr.addEventListener?.(
        'ended',
        () => {
          if (this.lastActiveCameraStream === stream) {
            this.lastActiveCameraStream = null;
          }
        },
        { once: true },
      );
    }
  }

  listAndroidAudioRoutes(): AudioOutputRouteId[] {
    return listAndroidAudioRoutes();
  }

  getAndroidAudioRoute(): AudioOutputRouteId {
    return getAndroidAudioRoute();
  }

  setAndroidAudioRoute(route: AudioOutputRouteId): AudioOutputRouteId {
    return setAndroidAudioRoute(route);
  }

  async listDevices(): Promise<{
    mics: MediaDeviceOption[];
    speakers: MediaDeviceOption[];
    cameras: MediaDeviceOption[];
    permissionGranted: boolean;
  }> {
    const defaultMics: MediaDeviceOption[] = [
      { deviceId: 'default', kind: 'audioinput', label: 'Default System Microphone' },
    ];
    const defaultSpeakers: MediaDeviceOption[] = [
      { deviceId: 'default', kind: 'audiooutput', label: 'Default System Speakers' },
    ];
    const defaultCameras: MediaDeviceOption[] = [
      { deviceId: 'default', kind: 'videoinput', label: 'Default System Camera' },
    ];

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return {
        mics: defaultMics,
        speakers: defaultSpeakers,
        cameras: defaultCameras,
        permissionGranted: false,
      };
    }

    try {
      const rawDevices = await navigator.mediaDevices.enumerateDevices();
      const mics: MediaDeviceOption[] = [];
      const speakers: MediaDeviceOption[] = [];
      const cameras: MediaDeviceOption[] = [];
      const seenMic = new Set<string>();
      const seenSpk = new Set<string>();
      const seenCam = new Set<string>();
      let permissionGranted = false;

      for (const dev of rawDevices) {
        const cleanLabel = (dev.label || '').trim();
        if (cleanLabel.length > 0) permissionGranted = true;
        const id = dev.deviceId || 'default';

        if (dev.kind === 'audioinput') {
          if (seenMic.has(id)) continue;
          seenMic.add(id);
          const idx = mics.length + 1;
          mics.push({
            deviceId: id,
            kind: 'audioinput',
            label: cleanLabel || `Microphone #${idx} (Grant permission to view model)`,
          });
        } else if (dev.kind === 'audiooutput') {
          if (seenSpk.has(id)) continue;
          seenSpk.add(id);
          const idx = speakers.length + 1;
          speakers.push({
            deviceId: id,
            kind: 'audiooutput',
            label: cleanLabel || `Speakers #${idx} (Grant permission to view model)`,
          });
        } else if (dev.kind === 'videoinput') {
          if (cleanLabel.length > 0) this.hasGrantedVideoPermission = true;
          if (seenCam.has(id)) continue;
          seenCam.add(id);
          const idx = cameras.length + 1;
          cameras.push({
            deviceId: id,
            kind: 'videoinput',
            label: cleanLabel || `Camera #${idx} (Grant permission to view model)`,
          });
        }
      }

      return {
        mics: mics.length > 0 ? mics : defaultMics,
        speakers: speakers.length > 0 ? speakers : defaultSpeakers,
        cameras: cameras.length > 0 ? cameras : defaultCameras,
        permissionGranted,
      };
    } catch {
      return {
        mics: defaultMics,
        speakers: defaultSpeakers,
        cameras: defaultCameras,
        permissionGranted: false,
      };
    }
  }

  async requestMediaPermissions(opts?: { audio?: boolean; video?: boolean }): Promise<boolean> {
    const wantAudio = opts?.audio ?? true;
    const wantVideo = opts?.video ?? false;
    if (!wantAudio && !wantVideo) return true;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }

    const tryAcquire = async (constraints: MediaStreamConstraints): Promise<boolean> => {
      try {
        const stream = await this.callGetUserMedia(constraints);
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return true;
      } catch {
        return false;
      }
    };

    if (await tryAcquire({ audio: wantAudio, video: wantVideo })) {
      return true;
    }
    // If combined request failed (e.g. desktop without webcam), still unlock audio labels
    if (wantAudio && wantVideo) {
      if (await tryAcquire({ audio: true, video: false })) return true;
      if (await tryAcquire({ audio: false, video: true })) return true;
    }
    return false;
  }

  async startMicTest(
    deviceId: string,
    gainPct: number,
    loopback: boolean,
    onLevel: (rmsPct: number, peakPct: number) => void,
    opts?: MicTestOptions,
  ): Promise<() => void> {
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) {
      onLevel(0, 0);
      return () => undefined;
    }

    let stream: MediaStream | null = null;
    let lastErr: unknown = null;

    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
      const exactConstraint: MediaTrackConstraints =
        deviceId && deviceId !== 'default'
          ? {
              deviceId: { exact: deviceId },
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            }
          : {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            };
      try {
        stream = await this.callGetUserMedia({ audio: exactConstraint, video: false });
      } catch (err) {
        lastErr = err;
        if (deviceId && deviceId !== 'default') {
          try {
            stream = await this.callGetUserMedia({ audio: true, video: false });
            if (stream) {
              const fbLabel = stream.getAudioTracks?.()[0]?.label || 'Default System Microphone';
              dispatchDeviceFallbackNotice('audioinput', fbLabel, { previousDeviceId: deviceId });
            }
          } catch (fallbackErr) {
            lastErr = fallbackErr;
            stream = null;
          }
        }
      }
    }

    if (!stream && opts?.allowFallback !== true) {
      onLevel(0, 0);
      throw (lastErr instanceof Error ? lastErr : new Error('Microphone permission denied or no microphone detected'));
    }

    const ctx = createAudioContextSafe(Ctor);
    let sourceNode: AudioNode | null = null;
    const synthNodes: AudioScheduledSourceNode[] = [];
    let gainNode: GainNode | null = null;
    let analyser: AnalyserNode | null = null;
    let timerId: ReturnType<typeof globalThis.setInterval> | null = null;
    let stopped = false;

    const cleanup = (closeCtx = true) => {
      if (stopped) return;
      stopped = true;
      if (timerId !== null) {
        globalThis.clearInterval(timerId);
        timerId = null;
      }
      for (const osc of synthNodes) {
        try {
          osc.stop();
        } catch {
          // Already stopped
        }
      }
      try {
        sourceNode?.disconnect();
        gainNode?.disconnect();
        analyser?.disconnect();
      } catch {
        // Ignore teardown races
      }
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
        stream = null;
      }
      if (closeCtx) {
        void ctx.close().catch(() => undefined);
      }
      onLevel(0, 0);
    };

    try {
      await resumeAudioContextBounded(ctx);

      if (stream) {
        sourceNode = ctx.createMediaStreamSource(stream);
      } else {
        // Explicit lab/autotest synthetic oscillator fallback (`allowFallback === true`)
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = 261.63;
        const lfo = ctx.createOscillator();
        lfo.frequency.value = 1.8;
        const lfoGain = ctx.createGain();
        lfoGain.gain.value = 0.08;
        const carrierGain = ctx.createGain();
        carrierGain.gain.value = 0.1;
        lfo.connect(lfoGain);
        lfoGain.connect(carrierGain.gain);
        osc.connect(carrierGain);
        osc.start();
        lfo.start();
        synthNodes.push(osc, lfo);
        sourceNode = carrierGain;
      }

      gainNode = ctx.createGain();
      gainNode.gain.value = clampNumber(gainPct, 0, 200, 100) / 100;

      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.4;

      sourceNode.connect(gainNode);
      gainNode.connect(analyser);
      if (loopback === true) {
        analyser.connect(ctx.destination);
      }

      const activeAnalyser = analyser;
      const timeData = new Float32Array(activeAnalyser.fftSize);

      const sampleMeter = () => {
        if (stopped) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        activeAnalyser.getFloatTimeDomainData(timeData);
        let sumSq = 0;
        let peak = 0;
        for (let i = 0; i < timeData.length; i++) {
          const s = timeData[i];
          sumSq += s * s;
          const a = Math.abs(s);
          if (a > peak) peak = a;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        // Scale cleanly to 0..100 for responsive retro VU metering
        const rmsPct = Math.min(100, Math.round(Math.min(1, rms * 2.4) * 100));
        const peakPct = Math.min(100, Math.round(Math.min(1, peak * 1.15) * 100));
        onLevel(rmsPct, peakPct);
      };

      timerId = globalThis.setInterval(sampleMeter, 50); // 20 Hz callback
      sampleMeter();
    } catch (err) {
      cleanup(true);
      throw err;
    }

    return () => cleanup(true);
  }

  async playSpeakerTestTone(
    speakerDeviceId: string,
    volumePct: number,
  ): Promise<{ ok: boolean; sinkApplied: boolean; detail: string }> {
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) {
      return {
        ok: false,
        sinkApplied: false,
        detail: 'WebAudio unavailable in this runtime',
      };
    }

    const ctx = createAudioContextSafe(Ctor) as AudioContextWithSink;
    let routedEl: HTMLAudioElement | null = null;
    try {
      await resumeAudioContextBounded(ctx);

      const masterGain = ctx.createGain();
      const scaledVolume = (clampNumber(volumePct, 0, 200, 100) / 100) * 0.24;
      masterGain.gain.value = scaledVolume;

      let sinkApplied = !speakerDeviceId || speakerDeviceId === 'default';
      let detail = 'Played Win98 two-tone stereo chime (523.25 Hz -> 659.25 Hz)';

      if (!sinkApplied) {
        if (typeof ctx.setSinkId === 'function') {
          try {
            await ctx.setSinkId(speakerDeviceId);
            sinkApplied = true;
            masterGain.connect(ctx.destination);
            detail = `Played Win98 stereo chime on selected output device`;
          } catch {
            sinkApplied = false;
          }
        }

        if (!sinkApplied && typeof Audio !== 'undefined' && typeof ctx.createMediaStreamDestination === 'function') {
          try {
            const dest = ctx.createMediaStreamDestination();
            masterGain.connect(dest);
            const audioEl = new Audio();
            audioEl.srcObject = dest.stream;
            routedEl = audioEl;
            sinkApplied = await this.applyOutputSink(audioEl, speakerDeviceId);
            await audioEl.play().catch(() => undefined);
            detail = sinkApplied
              ? 'Played Win98 stereo chime via HTMLAudioElement output sink'
              : 'Played Win98 stereo chime on system default output (browser restricted setSinkId)';
          } catch {
            masterGain.connect(ctx.destination);
          }
        } else if (!sinkApplied) {
          masterGain.connect(ctx.destination);
          detail = 'Played Win98 stereo chime on system default output (setSinkId unsupported)';
        }
      } else {
        masterGain.connect(ctx.destination);
      }

      // Crisp Win98 two-tone stereo chime: C5 (523.25 Hz) -> E5 (659.25 Hz)
      const now = ctx.currentTime + 0.01;
      const scheduleTone = (freq: number, startSec: number, durationSec: number, panVal: number) => {
        const oscMain = ctx.createOscillator();
        oscMain.type = 'triangle';
        oscMain.frequency.setValueAtTime(freq, startSec);

        const oscHarm = ctx.createOscillator();
        oscHarm.type = 'sine';
        oscHarm.frequency.setValueAtTime(freq * 2, startSec);

        const harmGain = ctx.createGain();
        harmGain.gain.setValueAtTime(0.18, startSec);

        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, startSec);
        env.gain.linearRampToValueAtTime(1.0, startSec + 0.01);
        env.gain.exponentialRampToValueAtTime(0.0001, startSec + durationSec);

        const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (panner) {
          panner.pan.setValueAtTime(panVal, startSec);
        }

        oscMain.connect(env);
        oscHarm.connect(harmGain);
        harmGain.connect(env);

        if (panner) {
          env.connect(panner);
          panner.connect(masterGain);
        } else {
          env.connect(masterGain);
        }

        oscMain.start(startSec);
        oscHarm.start(startSec);
        oscMain.stop(startSec + durationSec + 0.02);
        oscHarm.stop(startSec + durationSec + 0.02);
      };

      scheduleTone(523.25, now, 0.19, -0.2);
      scheduleTone(659.25, now + 0.14, 0.3, 0.2);

      globalThis.setTimeout(() => {
        if (routedEl) {
          routedEl.pause();
          routedEl.srcObject = null;
        }
        void ctx.close().catch(() => undefined);
      }, 560);

      return { ok: true, sinkApplied, detail };
    } catch (err) {
      if (routedEl) {
        try {
          routedEl.pause();
          routedEl.srcObject = null;
        } catch {
          /* ignore */
        }
      }
      void ctx.close().catch(() => undefined);
      return {
        ok: false,
        sinkApplied: false,
        detail: err instanceof Error ? err.message : 'Speaker test tone failed',
      };
    }
  }

  async startCameraPreview(
    cameraDeviceId: string,
    resolution: '720p' | '1080p' | '1440p',
    fps: 30 | 60 | 120,
    opts?: CameraCaptureOptions,
  ): Promise<MediaStream> {
    const { width, height } = resolutionDimensions(resolution);
    const myCamSeq = ++this.cameraRequestSeq;

    return this.runSerializedUserMedia(async () => {
      if (myCamSeq !== this.cameraRequestSeq) {
        throw makeAbortError('Camera preview request superseded by a newer request');
      }

      let priorStreamStopped = false;
      const stopPriorCurrentStreamIfNeeded = (): void => {
        if (!priorStreamStopped && opts?.currentStream) {
          priorStreamStopped = true;
          stopStreamTracks(opts.currentStream);
        }
      };

      const platform = detectMediaCapturePlatform();
      const initialFps = platform === 'mac-webkit' && fps > 30 ? 30 : fps;
      let lastErr: unknown = null;

      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const tiers = buildCameraConstraintTiers(cameraDeviceId, width, height, initialFps, platform);
        const FIRST_OPEN_DRIVER_TIMEOUT_MS = 15_000;
        const explicitTimeout =
          typeof opts?.tierInitTimeoutMs === 'number' && opts.tierInitTimeoutMs > 0
            ? opts.tierInitTimeoutMs
            : this.hasGrantedVideoPermission
              ? CAMERA_DRIVER_INIT_TIMEOUT_MS
              : FIRST_OPEN_DRIVER_TIMEOUT_MS;

        const acquireTierBounded = async (videoConstraint: MediaTrackConstraints | true): Promise<MediaStream> =>
          acquireStreamWithTimeout(
            navigator.mediaDevices.getUserMedia({
              video: videoConstraint,
              audio: false,
            }),
            explicitTimeout,
            `Camera driver initialization timed out after ${explicitTimeout}ms`,
          );

        for (const tier of tiers) {
          if (myCamSeq !== this.cameraRequestSeq) {
            throw makeAbortError('Camera preview request superseded by a newer request');
          }
          const tryOpenTier = async (): Promise<MediaStream> => {
            try {
              return await acquireTierBounded(tier.video);
            } catch (tierErr) {
              const errName = (tierErr as Error)?.name ?? '';
              // Exclusive single-client UVC/Camera2 drivers throw NotReadableError/TrackStartError if prior stream is still open:
              // release prior stream once and retry this exact tier before degrading resolution/FPS.
              if (
                opts?.currentStream &&
                !priorStreamStopped &&
                (errName === 'NotReadableError' || errName === 'TrackStartError')
              ) {
                stopPriorCurrentStreamIfNeeded();
                return await acquireTierBounded(tier.video);
              }
              throw tierErr;
            }
          };
          try {
            const acquired = await tryOpenTier();
            if (myCamSeq !== this.cameraRequestSeq) {
              stopStreamTracks(acquired);
              throw makeAbortError('Camera preview request superseded by a newer request');
            }
            if (opts?.currentStream && opts.currentStream !== acquired) {
              stopPriorCurrentStreamIfNeeded();
            }
            const vTrack = acquired.getVideoTracks?.()[0];
            // On macOS WKWebView, upgrade external 60/120 FPS cameras after opening while keeping built-in FaceTime HD at bright 1080p30
            if (platform === 'mac-webkit' && fps > 30 && vTrack && !isBuiltInLaptopCameraLabel(vTrack.label)) {
              const caps = (
                vTrack as MediaStreamTrack & {
                  getCapabilities?: () => { frameRate?: { max?: number } };
                }
              ).getCapabilities?.();
              if ((caps?.frameRate?.max ?? 0) >= fps && typeof vTrack.applyConstraints === 'function') {
                await vTrack
                  .applyConstraints({
                    width: { ideal: width },
                    height: { ideal: height },
                    frameRate: { ideal: fps },
                  })
                  .catch(() => undefined);
              }
            }
            if (
              cameraDeviceId &&
              cameraDeviceId !== 'default' &&
              (tier.label === 'default-ideal' || tier.label === 'any')
            ) {
              const healedDeviceId =
                typeof vTrack?.getSettings === 'function'
                  ? vTrack.getSettings().deviceId || 'default'
                  : 'default';
              dispatchDeviceFallbackNotice('videoinput', vTrack?.label || 'Default System Camera', {
                previousDeviceId: cameraDeviceId,
                nextDeviceId: healedDeviceId,
              });
            }
            this.rememberActiveCameraStream(acquired);
            return acquired;
          } catch (err) {
            const errName = (err as Error)?.name ?? '';
            if (errName === 'AbortError' && myCamSeq !== this.cameraRequestSeq) {
              throw err;
            }
            // User explicitly denied camera permission — abort remaining constraint tiers immediately
            if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'SecurityError') {
              lastErr = err;
              break;
            }
            lastErr = err;
          }
        }
      } else {
        lastErr = new Error('Camera capture unavailable in this runtime');
      }

      if (opts?.allowFallback === true) {
        if (myCamSeq !== this.cameraRequestSeq) {
          throw makeAbortError('Camera preview request superseded by a newer request');
        }
        stopPriorCurrentStreamIfNeeded();
        const fb = this.createFallbackCameraStream(width, height, fps);
        this.rememberActiveCameraStream(fb);
        return fb;
      }
      throw (lastErr instanceof Error ? lastErr : new Error('Camera permission denied or no camera detected'));
    });
  }

  async switchCameraFacingMode(
    facing: 'user' | 'environment',
    resolution: '720p' | '1080p' | '1440p' = '1080p',
    fps: 30 | 60 | 120 = 60,
    opts?: CameraCaptureOptions,
  ): Promise<MediaStream> {
    const { width, height } = resolutionDimensions(resolution);
    const targetFacing: 'user' | 'environment' = facing === 'environment' ? 'environment' : 'user';
    const myCamSeq = ++this.cameraRequestSeq;

    return this.runSerializedUserMedia(async () => {
      // Android Camera2 HAL requires closing the active lens before opening the opposite lens.
      const priorStream = opts?.currentStream ?? this.lastActiveCameraStream;
      const priorTrack = priorStream?.getVideoTracks?.()[0];
      const priorDeviceId =
        typeof priorTrack?.getSettings === 'function' ? priorTrack.getSettings().deviceId : undefined;
      if (priorStream) {
        stopStreamTracks(priorStream);
        if (this.lastActiveCameraStream === priorStream) {
          this.lastActiveCameraStream = null;
        }
      }
      if (myCamSeq !== this.cameraRequestSeq) {
        throw makeAbortError('Camera flip superseded by a newer request');
      }

      const platform = detectMediaCapturePlatform();
      const effW = platform === 'android-emulator' ? Math.min(width, 1280) : width;
      const effH = platform === 'android-emulator' ? Math.min(height, 720) : height;
      const effFps = platform === 'android-emulator' || platform === 'mac-webkit' ? Math.min(fps, 30) : fps;

      let lastErr: unknown = null;
      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const tryVideo = async (video: MediaTrackConstraints | true): Promise<MediaStream | null> => {
          if (myCamSeq !== this.cameraRequestSeq) {
            throw makeAbortError('Camera flip superseded by a newer request');
          }
          try {
            const st = await navigator.mediaDevices.getUserMedia({ video, audio: false });
            if (myCamSeq !== this.cameraRequestSeq) {
              stopStreamTracks(st);
              throw makeAbortError('Camera flip superseded by a newer request');
            }
            return st;
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' && myCamSeq !== this.cameraRequestSeq) {
              throw err;
            }
            lastErr = err;
            return null;
          }
        };

        // 1. Exact facingMode (ideal resolution -> 720p30 fallback)
        const exactIdeal = await tryVideo({
          facingMode: { exact: targetFacing },
          width: { ideal: effW },
          height: { ideal: effH },
          frameRate: { ideal: effFps },
        });
        if (exactIdeal) {
          this.rememberActiveCameraStream(exactIdeal);
          return exactIdeal;
        }
        const exact720 = await tryVideo({
          facingMode: { exact: targetFacing },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        });
        if (exact720) {
          this.rememberActiveCameraStream(exact720);
          return exact720;
        }

        // 2. Opposite videoinput deviceId lookup via enumerateDevices()
        if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
          try {
            const all = await navigator.mediaDevices.enumerateDevices();
            const cams = all.filter((d) => d.kind === 'videoinput' && d.deviceId && d.deviceId !== 'default');
            const opposite = [
              ...cams.filter(
                (d) => inferFacingFromLabel(d.label || '') === targetFacing && d.deviceId !== priorDeviceId,
              ),
              ...cams.filter((d) => d.deviceId !== priorDeviceId),
            ];
            const seenIds = new Set<string>();
            for (const cand of opposite) {
              if (seenIds.has(cand.deviceId)) continue;
              seenIds.add(cand.deviceId);
              const byId =
                (await tryVideo({
                  deviceId: { exact: cand.deviceId },
                  width: { ideal: effW },
                  height: { ideal: effH },
                  frameRate: { ideal: Math.min(effFps, 30) },
                })) ?? (await tryVideo({ deviceId: { exact: cand.deviceId } }));
              if (byId) {
                this.rememberActiveCameraStream(byId);
                return byId;
              }
            }
          } catch {
            /* ignore enumeration failure and continue to ideal facingMode */
          }
        }

        // 3. Ideal facingMode -> generic video fallback (single-camera device / virtual lens)
        const idealRes =
          (await tryVideo({
            facingMode: { ideal: targetFacing },
            width: { ideal: effW },
            height: { ideal: effH },
            frameRate: { ideal: Math.min(effFps, 30) },
          })) ?? (await tryVideo(true));
        if (idealRes) {
          this.rememberActiveCameraStream(idealRes);
          return idealRes;
        }
      } else {
        lastErr = new Error('Camera capture unavailable in this runtime');
      }

      if (opts?.allowFallback === true) {
        if (myCamSeq !== this.cameraRequestSeq) {
          throw makeAbortError('Camera flip superseded by a newer request');
        }
        const fb = this.createFallbackCameraStream(width, height, fps);
        this.rememberActiveCameraStream(fb);
        return fb;
      }
      throw (lastErr instanceof Error ? lastErr : new Error(`Unable to switch camera facingMode to ${targetFacing}`));
    });
  }

  private createFallbackCameraStream(
    width: number,
    height: number,
    fps: 30 | 60 | 120,
  ): MediaStream {
    if (typeof document === 'undefined') {
      throw new Error('Camera preview unavailable in headless non-DOM runtime');
    }
    const cw = Math.min(1280, width);
    const ch = Math.max(360, Math.round((cw * height) / Math.max(1, width)));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;

    const ctx =
      (canvas.getContext('2d', {
        alpha: false,
        desynchronized: true,
      } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null) ??
      canvas.getContext('2d', { alpha: false });
    const stream = canvas.captureStream(fps);
    let stopped = false;
    let frame = 0;

    const drawFrame = () => {
      if (stopped || !ctx) return;
      if (typeof document !== 'undefined' && document.hidden && frame > 0) return;
      frame += 1;
      const t = frame / Math.max(1, fps);

      ctx.fillStyle = '#080808';
      ctx.fillRect(0, 0, cw, ch);

      // Crisp 1px diagnostic grid
      ctx.strokeStyle = '#181818';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x <= cw; x += 48) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, ch);
      }
      for (let y = 0; y <= ch; y += 48) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(cw, y + 0.5);
      }
      ctx.stroke();

      // Animated sweep bar
      const scanX = Math.floor(((t * 0.35) % 1) * cw);
      ctx.fillStyle = 'rgba(43, 217, 104, 0.14)';
      ctx.fillRect(scanX - 28, 0, 28, ch);
      ctx.fillStyle = '#2bd968';
      ctx.fillRect(scanX, 0, 2, ch);

      // Center framing reticle
      const cx = Math.floor(cw / 2);
      const cy = Math.floor(ch / 2);
      ctx.strokeStyle = '#383838';
      ctx.strokeRect(cx - 120, cy - 72, 240, 144);
      ctx.strokeStyle = '#2bd968';
      ctx.beginPath();
      ctx.moveTo(cx - 16, cy);
      ctx.lineTo(cx + 16, cy);
      ctx.moveTo(cx, cy - 16);
      ctx.lineTo(cx, cy + 16);
      ctx.stroke();

      // Header + telemetry labels
      ctx.fillStyle = '#dedede';
      ctx.font = '700 20px "JetBrains Mono", Consolas, monospace';
      ctx.fillText('AGORA98 // VIRTUAL CAMERA PREVIEW', 24, 42);
      ctx.fillStyle = '#8a8a8a';
      ctx.font = '600 14px "JetBrains Mono", Consolas, monospace';
      ctx.fillText(
        `VIRTUAL LAB STREAM  |  ${width}x${height} @ ${fps} FPS  |  FRAME #${frame}`,
        24,
        68,
      );
      ctx.fillStyle = '#2bd968';
      ctx.fillText(`SFRAME E2EE READY  |  ${new Date().toTimeString().slice(0, 8)}`, 24, ch - 24);
    };

    const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, fps)));
    drawFrame();
    const timer = typeof window !== 'undefined' ? window.setInterval(drawFrame, intervalMs) : null;

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null && typeof window !== 'undefined') {
        window.clearInterval(timer);
      }
    };

    for (const track of stream.getTracks()) {
      const origStop = track.stop.bind(track);
      track.stop = () => {
        cleanup();
        origStop();
      };
      track.addEventListener('ended', cleanup, { once: true });
    }

    return stream;
  }

  async applyOutputSink(element: HTMLMediaElement, speakerDeviceId: string): Promise<boolean> {
    const mediaEl = element as MediaElementWithSink;
    if (typeof mediaEl.setSinkId !== 'function') {
      return !speakerDeviceId || speakerDeviceId === 'default';
    }
    try {
      await mediaEl.setSinkId(!speakerDeviceId || speakerDeviceId === 'default' ? '' : speakerDeviceId);
      return true;
    } catch {
      return false;
    }
  }

  onDevicesChanged(cb: () => void): () => void {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) {
      return () => undefined;
    }
    const handler = () => cb();
    navigator.mediaDevices.addEventListener('devicechange', handler);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', handler);
    };
  }

  /**
   * Watches a live mic/camera `MediaStreamTrack` for physical unplug (`ended` event or disappearance
   * from `enumerateDevices()` on `devicechange`), automatically re-acquiring the OS default device
   * through the serialized `acquireUserMedia` mutex and emitting `nt98:device-fallback-notice`.
   */
  watchTrackAutoRecovery(opts: WatchTrackAutoRecoveryOptions): () => void {
    const { track, kind, preferredDeviceId, buildFallbackConstraints, onRecovered } = opts;
    if (!track) return () => undefined;
    let disposed = false;
    let recovering = false;
    let currentTrack: MediaStreamTrack = track;
    let currentPreferredId = preferredDeviceId;

    const onTrackEnded = () => {
      if (disposed) return;
      void recoverToDefault();
    };

    const recoverToDefault = async () => {
      if (disposed || recovering) return;
      recovering = true;
      try {
        const constraints: MediaStreamConstraints = buildFallbackConstraints
          ? buildFallbackConstraints()
          : kind === 'audioinput'
            ? { audio: true, video: false }
            : { video: true, audio: false };
        const fallbackStream = await this.acquireUserMedia(constraints);
        if (disposed) {
          stopStreamTracks(fallbackStream);
          return;
        }
        const nextTrack =
          kind === 'audioinput' ? fallbackStream.getAudioTracks?.()[0] : fallbackStream.getVideoTracks?.()[0];
        if (!nextTrack) {
          stopStreamTracks(fallbackStream);
          return;
        }
        const prevTrack = currentTrack;
        const prevPreferredId = currentPreferredId ?? 'default';
        prevTrack.removeEventListener?.('ended', onTrackEnded);
        try {
          if (prevTrack !== nextTrack && prevTrack.readyState !== 'ended') {
            prevTrack.stop();
          }
        } catch {
          /* ignore */
        }
        currentTrack = nextTrack;
        const nextDevId =
          typeof nextTrack.getSettings === 'function' ? nextTrack.getSettings().deviceId : undefined;
        currentPreferredId = nextDevId || 'default';
        nextTrack.addEventListener?.('ended', onTrackEnded);

        const fallbackLabel =
          nextTrack.label || (kind === 'audioinput' ? 'Default System Microphone' : 'Default System Camera');
        dispatchDeviceFallbackNotice(kind, fallbackLabel, {
          reason: 'device-unplugged',
          previousDeviceId: prevPreferredId,
        });
        onRecovered?.(fallbackStream, nextTrack);
      } catch {
        /* no fallback hardware available */
      } finally {
        recovering = false;
      }
    };

    currentTrack.addEventListener?.('ended', onTrackEnded);

    const unsubDevices = this.onDevicesChanged(() => {
      if (disposed) return;
      if (currentTrack.readyState === 'ended') {
        void recoverToDefault();
        return;
      }
      if (
        currentPreferredId &&
        currentPreferredId !== 'default' &&
        typeof navigator !== 'undefined' &&
        typeof navigator.mediaDevices?.enumerateDevices === 'function'
      ) {
        void navigator.mediaDevices
          .enumerateDevices()
          .then((list) => {
            if (disposed) return;
            const stillPresent = list.some((d) => d.kind === kind && d.deviceId === currentPreferredId);
            if (!stillPresent) {
              void recoverToDefault();
            }
          })
          .catch(() => undefined);
      }
    });

    return () => {
      if (disposed) return;
      disposed = true;
      currentTrack.removeEventListener?.('ended', onTrackEnded);
      unsubDevices();
    };
  }
}

export const deviceManager = new HardwareDeviceManager();

export async function acquireUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  return deviceManager.acquireUserMedia(constraints);
}

export function watchTrackAutoRecovery(opts: WatchTrackAutoRecoveryOptions): () => void {
  return deviceManager.watchTrackAutoRecovery(opts);
}

export async function switchCameraFacingMode(
  facing: 'user' | 'environment',
  resolution: '720p' | '1080p' | '1440p' = '1080p',
  fps: 30 | 60 | 120 = 60,
  opts?: CameraCaptureOptions,
): Promise<MediaStream> {
  return deviceManager.switchCameraFacingMode(facing, resolution, fps, opts);
}
