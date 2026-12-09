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

export interface CameraCaptureOptions {
  allowFallback?: boolean;
  currentStream?: MediaStream | null;
}

export interface MicTestOptions {
  allowFallback?: boolean;
}

interface Nt98AndroidNativeBridge {
  setCallActive?: (active: boolean, title: string) => void;
  listAudioRoutes?: () => string;
  getAudioRoute?: () => string;
  setAudioRoute?: (route: string) => string;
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
  if (/\b(rear|back|environment|world|capture card|hdmi|obs|virtual)\b/i.test(label)) {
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

export class HardwareDeviceManager {
  private gumMutex: Promise<unknown> = Promise.resolve();
  private gumRequestSeq = 0;

  /** Latest monotonic `getUserMedia` request ID issued through this device manager. */
  get latestRequestId(): number {
    return this.gumRequestSeq;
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

  private async callGetUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    return this.runSerializedUserMedia(async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('getUserMedia unavailable in this runtime');
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    });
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

    const ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
    await ctx.resume().catch(() => undefined);

    let sourceNode: AudioNode | null = null;
    const synthNodes: AudioScheduledSourceNode[] = [];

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

    const gainNode = ctx.createGain();
    gainNode.gain.value = clampNumber(gainPct, 0, 200, 100) / 100;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.4;

    sourceNode.connect(gainNode);
    gainNode.connect(analyser);
    if (loopback === true) {
      analyser.connect(ctx.destination);
    }

    const timeData = new Float32Array(analyser.fftSize);
    let stopped = false;

    const sampleMeter = () => {
      if (stopped) return;
      analyser.getFloatTimeDomainData(timeData);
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

    const timerId = window.setInterval(sampleMeter, 50); // 20 Hz callback
    sampleMeter();

    return () => {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timerId);
      for (const osc of synthNodes) {
        try {
          osc.stop();
        } catch {
          // Already stopped
        }
      }
      try {
        sourceNode?.disconnect();
        gainNode.disconnect();
        analyser.disconnect();
      } catch {
        // Ignore teardown races
      }
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
        stream = null;
      }
      void ctx.close().catch(() => undefined);
      onLevel(0, 0);
    };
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

    const ctx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' }) as AudioContextWithSink;
    await ctx.resume().catch(() => undefined);

    const masterGain = ctx.createGain();
    const scaledVolume = (clampNumber(volumePct, 0, 200, 100) / 100) * 0.24;
    masterGain.gain.value = scaledVolume;

    let sinkApplied = !speakerDeviceId || speakerDeviceId === 'default';
    let routedEl: HTMLAudioElement | null = null;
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

    window.setTimeout(() => {
      if (routedEl) {
        routedEl.pause();
        routedEl.srcObject = null;
      }
      void ctx.close().catch(() => undefined);
    }, 560);

    return { ok: true, sinkApplied, detail };
  }

  async startCameraPreview(
    cameraDeviceId: string,
    resolution: '720p' | '1080p' | '1440p',
    fps: 30 | 60 | 120,
    opts?: CameraCaptureOptions,
  ): Promise<MediaStream> {
    const { width, height } = resolutionDimensions(resolution);
    const reqIdAtQueue = this.gumRequestSeq + 1;

    return this.runSerializedUserMedia(async (requestId) => {
      void reqIdAtQueue;
      void requestId;
      if (opts?.currentStream) {
        for (const tr of opts.currentStream.getTracks()) {
          try {
            tr.stop();
          } catch {
            /* ignore */
          }
        }
      }

      let lastErr: unknown = null;
      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const videoConstraint: MediaTrackConstraints = {
          deviceId: cameraDeviceId && cameraDeviceId !== 'default' ? { exact: cameraDeviceId } : undefined,
          width: { ideal: width },
          height: { ideal: height },
          frameRate: { ideal: fps },
        };
        try {
          return await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
        } catch (err) {
          lastErr = err;
          if (cameraDeviceId && cameraDeviceId !== 'default') {
            try {
              return await navigator.mediaDevices.getUserMedia({
                video: { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps } },
                audio: false,
              });
            } catch (fallbackErr) {
              lastErr = fallbackErr;
            }
          }
        }
      } else {
        lastErr = new Error('Camera capture unavailable in this runtime');
      }

      if (opts?.allowFallback === true) {
        return this.createFallbackCameraStream(width, height, fps);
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

    return this.runSerializedUserMedia(async () => {
      // Android Camera2 HAL often requires closing the active lens before opening the opposite lens.
      if (opts?.currentStream) {
        for (const tr of opts.currentStream.getTracks()) {
          try {
            tr.stop();
          } catch {
            /* ignore */
          }
        }
      }

      let lastErr: unknown = null;
      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        try {
          return await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { exact: targetFacing },
              width: { ideal: width },
              height: { ideal: height },
              frameRate: { ideal: fps },
            },
            audio: false,
          });
        } catch (exactErr) {
          lastErr = exactErr;
          try {
            return await navigator.mediaDevices.getUserMedia({
              video: {
                facingMode: { ideal: targetFacing },
                width: { ideal: width },
                height: { ideal: height },
                frameRate: { ideal: fps },
              },
              audio: false,
            });
          } catch (idealErr) {
            lastErr = idealErr;
          }
        }
      } else {
        lastErr = new Error('Camera capture unavailable in this runtime');
      }

      if (opts?.allowFallback === true) {
        return this.createFallbackCameraStream(width, height, fps);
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

    const ctx = canvas.getContext('2d', { alpha: false });
    const stream = canvas.captureStream(fps);
    let stopped = false;
    let frame = 0;

    const drawFrame = () => {
      if (stopped || !ctx) return;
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
}

export const deviceManager = new HardwareDeviceManager();

export async function switchCameraFacingMode(
  facing: 'user' | 'environment',
  resolution: '720p' | '1080p' | '1440p' = '1080p',
  fps: 30 | 60 | 120 = 60,
  opts?: CameraCaptureOptions,
): Promise<MediaStream> {
  return deviceManager.switchCameraFacingMode(facing, resolution, fps, opts);
}
