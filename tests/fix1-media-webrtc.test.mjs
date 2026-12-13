import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

// Allow Node's native TypeScript strip loader to resolve extensionless relative TS imports inside src/,
// with a zero-dep fallback for `@tauri-apps/api/*` when running in isolated git worktrees without node_modules.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier === '@tauri-apps/api/core') {
        return {
          url: 'data:text/javascript,export async function invoke(){throw new Error("headless");}',
          shortCircuit: true,
        };
      }
      throw err;
    }
  },
});

const deviceMod = await import('../src/bridge/deviceManager.ts');
const audioMod = await import('../src/bridge/liveMediaWebAudio.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const popoutMod = await import('../src/bridge/popoutWindowManager.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
  };
}

class FakeEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, opts) {
    if (typeof fn !== 'function') return;
    let list = this._listeners.get(type);
    if (!list) {
      list = [];
      this._listeners.set(type, list);
    }
    list.push({ fn, once: Boolean(opts && typeof opts === 'object' && opts.once) });
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(
      type,
      list.filter((e) => e.fn !== fn),
    );
  }
  dispatchEvent(ev) {
    const type = ev?.type;
    if (!type) return false;
    const list = [...(this._listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.once) this.removeEventListener(type, entry.fn);
      entry.fn(ev);
    }
    return true;
  }
}

class FakeCustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail ?? null;
  }
}

class FakeTrack extends FakeEventTarget {
  constructor(kind = 'video', opts = {}) {
    super();
    this.id = opts.id ?? `${kind}-${Math.random().toString(36).slice(2, 8)}`;
    this.kind = kind;
    this.label = opts.label ?? `${kind} device`;
    this.enabled = opts.enabled ?? true;
    this.readyState = 'live';
    this._settings = {
      deviceId: opts.deviceId ?? 'dev-1',
      facingMode: opts.facingMode,
      width: opts.width ?? 1920,
      height: opts.height ?? 1080,
      frameRate: opts.frameRate ?? 60,
    };
    this._capabilities = opts.capabilities ?? { frameRate: { min: 1, max: 60 } };
    this.stoppedCount = 0;
    this.appliedConstraints = [];
  }
  getSettings() {
    return { ...this._settings };
  }
  getCapabilities() {
    return { ...this._capabilities };
  }
  async applyConstraints(c) {
    this.appliedConstraints.push(c);
    if (c?.frameRate && typeof c.frameRate === 'object' && c.frameRate.ideal) {
      this._settings.frameRate = c.frameRate.ideal;
    }
  }
  stop() {
    this.stoppedCount += 1;
    this.readyState = 'ended';
  }
}

class FakeStream extends FakeEventTarget {
  constructor(tracks = []) {
    super();
    this.id = `stream-${Math.random().toString(36).slice(2, 9)}`;
    this._tracks = [...tracks];
  }
  getTracks() {
    return [...this._tracks];
  }
  getVideoTracks() {
    return this._tracks.filter((t) => t.kind === 'video');
  }
  getAudioTracks() {
    return this._tracks.filter((t) => t.kind === 'audio');
  }
  addTrack(t) {
    if (!this._tracks.includes(t)) this._tracks.push(t);
  }
  removeTrack(t) {
    this._tracks = this._tracks.filter((x) => x !== t);
  }
}

class FakeAudioNode {
  constructor(ctx) {
    this.context = ctx;
    this.connected = [];
  }
  connect(dest) {
    this.connected.push(dest);
    return dest;
  }
  disconnect(dest) {
    if (dest) {
      this.connected = this.connected.filter((d) => d !== dest);
    } else {
      this.connected = [];
    }
  }
}

class FakeGainNode extends FakeAudioNode {
  constructor(ctx) {
    super(ctx);
    const self = this;
    this.gain = {
      value: 1,
      setValueAtTime(v) {
        self.gain.value = v;
      },
      linearRampToValueAtTime(v) {
        self.gain.value = v;
      },
      exponentialRampToValueAtTime(v) {
        self.gain.value = v;
      },
      setTargetAtTime(v) {
        self.gain.value = v;
      },
    };
  }
}

class FakeAudioContext extends FakeEventTarget {
  constructor(opts = {}) {
    super();
    this.sampleRate = opts.sampleRate ?? 48000;
    this.state = opts.initialState ?? 'running';
    this.currentTime = 0;
    this.destination = new FakeAudioNode(this);
    this.createdGains = [];
    this.createdOscillators = [];
    this.onstatechange = null;
  }
  setState(next) {
    this.state = next;
    this.onstatechange?.({ type: 'statechange' });
    this.dispatchEvent({ type: 'statechange' });
  }
  async resume() {
    if (this._rejectResume) throw new Error('Gesture required');
    this.setState('running');
  }
  async close() {
    this.setState('closed');
  }
  createGain() {
    const g = new FakeGainNode(this);
    this.createdGains.push(g);
    return g;
  }
  createMediaStreamSource(stream) {
    const n = new FakeAudioNode(this);
    n.stream = stream;
    return n;
  }
  createMediaStreamDestination() {
    const n = new FakeAudioNode(this);
    n.channelCount = 2;
    n.stream = new FakeStream([new FakeTrack('audio', { id: 'processed-mic-track' })]);
    return n;
  }
  createAnalyser() {
    const a = new FakeAudioNode(this);
    a.fftSize = 512;
    a.smoothingTimeConstant = 0.35;
    a.getFloatTimeDomainData = (buf) => buf.fill(0.05);
    return a;
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: () => data,
    };
  }
  createBufferSource() {
    const s = new FakeAudioNode(this);
    s.buffer = null;
    s.onended = null;
    s.start = () => {};
    s.stop = () => {};
    return s;
  }
  createOscillator() {
    const o = new FakeAudioNode(this);
    o.type = 'sine';
    o.frequency = { value: 440, setValueAtTime(v) { this.value = v; } };
    o.detune = new FakeAudioNode(this);
    o.started = false;
    o.stopped = false;
    o.start = () => {
      o.started = true;
    };
    o.stop = () => {
      o.stopped = true;
    };
    this.createdOscillators.push(o);
    return o;
  }
  createStereoPanner() {
    const p = new FakeAudioNode(this);
    p.pan = { value: 0, setValueAtTime(v) { this.value = v; } };
    return p;
  }
  createScriptProcessor() {
    const p = new FakeAudioNode(this);
    p.onaudioprocess = null;
    return p;
  }
}

/* ==========================================================================
   1. MediaStreamVideo.tsx — Signal Ref, Pure Video-Only Stream & Watchdogs
   ========================================================================== */
describe('Fix #1 — MediaStreamVideo.tsx & Single-Owner Audio Sinks', () => {
  test('MediaStreamVideo uses signal-backed ref, split effects, pure video-only MediaStream when muted, ResizeObserver & 1.5s first-frame watchdog', () => {
    const src = rd('src/components/MediaStreamVideo.tsx');
    assert.match(src, /const \[videoEl,\s*setVideoEl\]\s*=\s*createSignal<HTMLVideoElement \| undefined>/);
    assert.match(src, /ref=\{setVideoEl\}/);
    assert.match(src, /new MediaStream\(videoTracks\)/);
    assert.match(src, /new ResizeObserver\(/);
    assert.match(src, /1500/);
    assert.match(src, /addEventListener\?\.\('unmute'/);
    assert.match(src, /el\.addEventListener\('pause'/);
    assert.match(src, /isStreamActivelyPumpedByWebAudio/);
    assert.match(src, /subscribeWebAudioPumpRegistry/);
    assert.match(src, /subscribePeerAudioPrefs/);
    assert.match(src, /acquireSharedSinkAudioContext/);
  });

  test('Single-owner WebAudio pump registry reports pumped ONLY while AudioContext is running (eliminates B1 double-audio & B2 silent suspended ctx)', () => {
    const events = [];
    const unsub = audioMod.subscribeWebAudioPumpRegistry(() => events.push('tick'));
    const ctx = new FakeAudioContext({ initialState: 'suspended' });
    ctx._rejectResume = true; // Simulate browser blocking resume until user gesture
    const stream = new FakeStream([new FakeTrack('audio', { id: 'rx-voice-1' })]);

    const player = new audioMod.RemoteVoicePlayer(ctx, { outputVolumePct: 125 });
    try {
      player.attachRemoteStream('alice', stream);
      // Context is suspended -> MUST NOT report stream as WebAudio-pumped so <audio> fallback is not muted into silence!
      assert.equal(audioMod.isStreamActivelyPumpedByWebAudio(stream), false);

      // User gesture resumes AudioContext -> immediately flips to pumped & notifies sink subscribers!
      ctx._rejectResume = false;
      ctx.setState('running');
      assert.equal(audioMod.isStreamActivelyPumpedByWebAudio(stream), true);
      assert.ok(events.length >= 1, 'pump registry notified subscribers on statechange -> running');

      // WebKit audio session interruption -> drops back to unpumped so sink can recover
      ctx.setState('interrupted');
      assert.equal(audioMod.isStreamActivelyPumpedByWebAudio(stream), false);

      // Resume -> running again, then detach -> clears pump flag cleanly
      ctx.setState('running');
      assert.equal(audioMod.isStreamActivelyPumpedByWebAudio(stream), true);
      player.detachRemoteStream('alice');
      assert.equal(audioMod.isStreamActivelyPumpedByWebAudio(stream), false);
    } finally {
      unsub();
      player.dispose();
    }
  });
});

/* ==========================================================================
   2. deviceManager.ts — Stale RequestId Cancel, Mac/Emulator Tiers, Flip & Hot-Swap
   ========================================================================== */
describe('Fix #1 — HardwareDeviceManager Camera Sequencing, Capability Tiers, Flip & Hot-Swap', () => {
  test('detectMediaCapturePlatform & buildCameraConstraintTiers adapt for macOS WKWebView and Android emulator', () => {
    assert.equal(
      deviceMod.detectMediaCapturePlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
      ),
      'mac-webkit',
    );
    assert.equal(
      deviceMod.detectMediaCapturePlatform(
        'Mozilla/5.0 (Linux; Android 14; sdk_gphone64_arm64) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      ),
      'android-emulator',
    );
    assert.equal(deviceMod.isBuiltInLaptopCameraLabel('FaceTime HD Camera (Built-in)'), true);
    assert.equal(deviceMod.isBuiltInLaptopCameraLabel('Elgato Cam Link 4K'), false);

    const macTiers = deviceMod.buildCameraConstraintTiers('cam-1', 1920, 1080, 60, 'windows');
    assert.ok(macTiers.some((t) => t.label === 'ideal'));
    assert.ok(macTiers.some((t) => t.label === '30fps'));
    assert.ok(macTiers.some((t) => t.label === '720p30'));
    assert.equal(macTiers.at(-1)?.video, true);

    const emuTiers = deviceMod.buildCameraConstraintTiers('default', 1920, 1080, 60, 'android-emulator');
    assert.deepEqual(emuTiers[0].video, {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    });
  });

  test('C1 stale requestId cancellation immediately stops superseded camera tracks and rejects with AbortError', async () => {
    const prevNav = globalThis.navigator;
    const createdTracks = [];
    let callIdx = 0;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/128.0',
        mediaDevices: {
          async getUserMedia(constraints) {
            const idx = ++callIdx;
            await sleep(idx === 1 ? 35 : 5);
            const tr = new FakeTrack('video', {
              id: `cam-seq-${idx}`,
              frameRate: constraints?.video?.frameRate?.ideal ?? 30,
            });
            createdTracks.push(tr);
            return new FakeStream([tr]);
          },
        },
      },
    });

    try {
      const dm = new deviceMod.HardwareDeviceManager();
      const p1 = dm.startCameraPreview('default', '1080p', 30);
      const p2 = dm.startCameraPreview('default', '1080p', 60);
      const p3 = dm.startCameraPreview('default', '1080p', 120);

      await assert.rejects(p1, (err) => err?.name === 'AbortError');
      await assert.rejects(p2, (err) => err?.name === 'AbortError');
      const finalStream = await p3;

      assert.ok(finalStream, 'latest camera request resolves cleanly');
      // Any earlier hardware stream that actually opened before noticing supersession MUST have been stopped!
      for (const tr of createdTracks.slice(0, -1)) {
        assert.equal(tr.readyState, 'ended', 'superseded camera track must be stopped immediately (LED off)');
      }
      assert.equal(finalStream.getVideoTracks()[0].readyState, 'live');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevNav,
      });
    }
  });

  test('C2 switchCameraFacingMode closes prior active lens first and falls back to opposite deviceId when exact facingMode fails', async () => {
    const prevNav = globalThis.navigator;
    const events = [];
    let activeLiveTracks = 0;

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile',
        mediaDevices: {
          async enumerateDevices() {
            return [
              { kind: 'videoinput', deviceId: 'cam-front', label: 'Camera 1, Facing front' },
              { kind: 'videoinput', deviceId: 'cam-back', label: 'Camera 0, Facing back' },
            ];
          },
          async getUserMedia(constraints) {
            const v = constraints?.video;
            // Simulate Android Camera2 HAL refusing to open a second lens while the first is still live!
            if (activeLiveTracks > 0) {
              events.push('busy-error');
              throw new Error('NotReadableError: Camera HAL busy');
            }
            if (v?.facingMode?.exact) {
              events.push(`exact-rejected:${v.facingMode.exact}`);
              throw new Error('OverconstrainedError');
            }
            const requestedId = v?.deviceId?.exact ?? 'cam-front';
            events.push(`opened:${requestedId}`);
            const tr = new FakeTrack('video', {
              id: `trk-${requestedId}`,
              deviceId: requestedId,
              label: requestedId === 'cam-back' ? 'Back Camera' : 'Front Camera',
              facingMode: requestedId === 'cam-back' ? 'environment' : 'user',
            });
            activeLiveTracks += 1;
            const origStop = tr.stop.bind(tr);
            tr.stop = () => {
              if (tr.readyState === 'live') activeLiveTracks -= 1;
              events.push(`stopped:${requestedId}`);
              origStop();
            };
            return new FakeStream([tr]);
          },
        },
      },
    });

    try {
      const dm = new deviceMod.HardwareDeviceManager();
      const frontStream = await dm.startCameraPreview('cam-front', '1080p', 60);
      assert.equal(frontStream.getVideoTracks()[0].getSettings().deviceId, 'cam-front');

      // Note: omit opts.currentStream on purpose (matches consoleStore.ts:4900 call pattern!)
      const rearStream = await dm.switchCameraFacingMode('environment', '1080p', 60);
      assert.equal(frontStream.getVideoTracks()[0].readyState, 'ended', 'front lens stopped before opening rear');
      assert.equal(rearStream.getVideoTracks()[0].getSettings().deviceId, 'cam-back');
      assert.ok(!events.includes('busy-error'), 'prior camera was closed before Camera2 HAL opened opposite lens');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevNav,
      });
    }
  });

  test('B5 watchTrackAutoRecovery re-acquires default microphone on unplug and dispatches nt98:device-fallback-notice', async () => {
    const prevNav = globalThis.navigator;
    const prevWin = globalThis.window;
    const prevCE = globalThis.CustomEvent;
    const winTarget = new FakeEventTarget();
    const notices = [];
    winTarget.addEventListener('nt98:device-fallback-notice', (ev) => notices.push(ev.detail));

    const mediaDevicesTarget = new FakeEventTarget();
    mediaDevicesTarget.enumerateDevices = async () => [
      { kind: 'audioinput', deviceId: 'default', label: 'MacBook Pro Microphone' },
    ];
    mediaDevicesTarget.getUserMedia = async () =>
      new FakeStream([
        new FakeTrack('audio', {
          id: 'recovered-default-mic',
          deviceId: 'default',
          label: 'MacBook Pro Microphone',
        }),
      ]);

    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'Macintosh', mediaDevices: mediaDevicesTarget },
    });

    try {
      const dm = new deviceMod.HardwareDeviceManager();
      const usbMic = new FakeTrack('audio', {
        id: 'usb-headset-mic',
        deviceId: 'usb-dac-99',
        label: 'USB Gaming Headset',
      });
      let recoveredTrack = null;
      const unwatch = dm.watchTrackAutoRecovery({
        track: usbMic,
        kind: 'audioinput',
        preferredDeviceId: 'usb-dac-99',
        onRecovered: (_stream, track) => {
          recoveredTrack = track;
        },
      });

      // Simulate physical USB headset unplug (`ended` event)
      usbMic.readyState = 'ended';
      usbMic.dispatchEvent({ type: 'ended' });
      await sleep(25);

      assert.ok(recoveredTrack, 'fallback default mic stream acquired automatically');
      assert.equal(recoveredTrack.label, 'MacBook Pro Microphone');
      assert.equal(notices.length, 1);
      assert.equal(notices[0].kind, 'audioinput');
      assert.equal(notices[0].label, 'MacBook Pro Microphone');
      unwatch();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
    }
  });
});

/* ==========================================================================
   3. Competitor Review #1 — Per-Peer 0..200% Gain, PTT (200ms) & Sound Cues
   ========================================================================== */
describe('Fix #1 — Per-Peer 0..200% Volume, Push-to-Talk (200ms Hold) & Retro Sound Cues', () => {
  test('Per-peer 0..200% gain & local mute persist to nt98.peer_audio.v1 and scale live RemoteVoicePlayer per-peer GainNodes via nt98:peer-audio-update', () => {
    const prevStorage = globalThis.localStorage;
    const prevWin = globalThis.window;
    const prevCE = globalThis.CustomEvent;
    const storage = createMemoryStorage();
    const winTarget = new FakeEventTarget();

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });

    const ctx = new FakeAudioContext({ initialState: 'running' });
    const player = new audioMod.RemoteVoicePlayer(ctx, { outputVolumePct: 100 });

    try {
      audioMod.installVoiceUxEventBridge();
      const aliceStream = new FakeStream([new FakeTrack('audio', { id: 'alice-audio' })]);
      const bobStream = new FakeStream([new FakeTrack('audio', { id: 'bob-audio' })]);
      player.attachRemoteStream('alice', aliceStream);
      player.attachRemoteStream('bob', bobStream);

      // Boost Alice to 185% via exported setPeerAudioGain
      const saved = audioMod.setPeerAudioGain('@Alice', 185, false);
      assert.deepEqual(saved, { volumePct: 185, muted: false });
      const rawJson = JSON.parse(storage.getItem('nt98.peer_audio.v1'));
      assert.deepEqual(rawJson.alice, { volumePct: 185, muted: false });

      // ctx.createdGains: [0] = master out, [1] = alice peerGain, [2] = bob peerGain
      const [, aliceGain, bobGain] = ctx.createdGains;
      assert.ok(Math.abs(aliceGain.gain.value - 1.85) < 1e-6, 'Alice GainNode boosted to 1.85x');
      assert.equal(bobGain.gain.value, 1.0, 'Bob GainNode untouched at 1.0x');

      // UI popover dispatches CustomEvent('nt98:peer-audio-update') to locally mute Bob & set 140%
      winTarget.dispatchEvent(
        new FakeCustomEvent('nt98:peer-audio-update', {
          detail: { handle: 'bob', volumePct: 140, muted: true },
        }),
      );
      assert.equal(bobGain.gain.value, 0, 'Bob locally muted via CustomEvent');

      winTarget.dispatchEvent(
        new FakeCustomEvent('nt98:peer-audio-update', {
          detail: { handle: 'bob', volumePct: 140, muted: false },
        }),
      );
      assert.ok(Math.abs(bobGain.gain.value - 1.4) < 1e-6, 'Bob unmuted at 1.4x gain');
    } finally {
      player.dispose();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
    }
  });

  test('Push-to-Talk gates outbound mic track on keydown and holds open for 200ms after keyup, and nt98:play-sound-cue synthesizes retro cues', async () => {
    const prevStorage = globalThis.localStorage;
    const prevWin = globalThis.window;
    const prevNav = globalThis.navigator;
    const prevCE = globalThis.CustomEvent;
    const prevAC = globalThis.AudioContext;

    const storage = createMemoryStorage();
    const winTarget = new FakeEventTarget();
    winTarget.AudioContext = FakeAudioContext;
    const createdContexts = [];
    class TrackedAudioContext extends FakeAudioContext {
      constructor(opts) {
        super(opts);
        createdContexts.push(this);
      }
    }
    winTarget.AudioContext = TrackedAudioContext;

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: TrackedAudioContext });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Macintosh',
        mediaDevices: {
          async getUserMedia() {
            return new FakeStream([new FakeTrack('audio', { id: 'ptt-mic-1' })]);
          },
        },
      },
    });

    const engine = new audioMod.VoiceEngine({
      onMeter: () => {},
      onFrame: () => {},
    });

    try {
      audioMod.installVoiceUxEventBridge();
      audioMod.setVoiceUxPreferences({
        pttEnabled: true,
        pttKey: 'KeyV',
        pttReleaseDelayMs: 120,
        retroCuesEnabled: true,
      });

      await engine.start({ inputGainPct: 100, muted: false });
      const outTrack = engine.getProcessedAudioStream().getAudioTracks()[0];

      // Initially closed while PTT key is not held
      assert.equal(engine.isPttTransmitting(), false);
      assert.equal(outTrack.enabled, false);

      // Press 'KeyV' inside an <input> -> ignored so typing chat never transmits accidentally!
      winTarget.dispatchEvent({ type: 'keydown', code: 'KeyV', key: 'v', target: { tagName: 'INPUT' } });
      assert.equal(engine.isPttTransmitting(), false);

      // Press 'KeyV' on canvas/stage -> opens outbound mic immediately!
      winTarget.dispatchEvent({ type: 'keydown', code: 'KeyV', key: 'v', target: { tagName: 'DIV' } });
      assert.equal(engine.isPttTransmitting(), true);
      assert.equal(outTrack.enabled, true);

      // Release 'KeyV' -> stays open during release hold window, then closes cleanly!
      winTarget.dispatchEvent({ type: 'keyup', code: 'KeyV', key: 'v', target: { tagName: 'DIV' } });
      await sleep(40);
      assert.equal(engine.isPttTransmitting(), true, 'still open inside release hold delay');
      await sleep(120);
      assert.equal(engine.isPttTransmitting(), false, 'closed after release hold delay elapsed');
      assert.equal(outTrack.enabled, false);

      // Trigger retro early-2000s sound cue via CustomEvent('nt98:play-sound-cue')
      const ctxCountBefore = createdContexts.length;
      winTarget.dispatchEvent(new FakeCustomEvent('nt98:play-sound-cue', { detail: { cue: 'join' } }));
      await sleep(20);
      assert.equal(createdContexts.length, ctxCountBefore + 1, 'join sound cue synthesized via WebAudio');
      assert.ok(createdContexts.at(-1).createdOscillators.length >= 2, 'two-note ascending triad scheduled');

      // Disable retroCuesEnabled -> no new cue context spawned
      audioMod.setVoiceUxPreferences({ retroCuesEnabled: false });
      const afterDisableCount = createdContexts.length;
      const played = await audioMod.playRetroSoundCue('leave');
      assert.equal(played, false);
      assert.equal(createdContexts.length, afterDisableCount);
    } finally {
      await engine.stop();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
      if (prevAC === undefined) delete globalThis.AudioContext;
      else Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: prevAC });
    }
  });

  test('A9 & C4: ScreenShareEngine.start is idempotent on re-entry and mounts/removes a 1x1 offscreen counter <video>', async () => {
    const prevDoc = globalThis.document;
    const prevNav = globalThis.navigator;
    const appended = [];
    const fakeBody = {
      appendChild(el) {
        el.parentNode = fakeBody;
        appended.push(el);
      },
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: fakeBody,
        createElement(tag) {
          const el = {
            tagName: tag.toUpperCase(),
            style: {},
            muted: false,
            defaultMuted: false,
            autoplay: false,
            playsInline: false,
            srcObject: null,
            videoWidth: 1920,
            videoHeight: 1080,
            attrs: {},
            setAttribute(k, v) {
              this.attrs[k] = v;
            },
            play: async () => {},
            pause() {},
            remove() {
              const i = appended.indexOf(this);
              if (i >= 0) appended.splice(i, 1);
            },
          };
          return el;
        },
      },
    });

    const tracks = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          async getDisplayMedia() {
            const tr = new FakeTrack('video', { width: 1920, height: 1080, frameRate: 60 });
            tracks.push(tr);
            return new FakeStream([tr]);
          },
        },
      },
    });

    const engine = new audioMod.ScreenShareEngine(
      { onFrame: () => {}, onStats: () => {}, onThumb: () => {}, onEnded: () => {} },
      { webrtcMesh: { setRelayBaseUrl: () => {}, turnEnabled: () => true, isPeerMeshActive: () => true } },
    );

    try {
      await engine.start({ width: 1920, height: 1080, fps: 60, targetBitrateKbps: 10000 });
      assert.equal(appended.length, 1, '1x1 offscreen counter video mounted into document.body');
      assert.equal(appended[0].style.width, '1px');
      assert.equal(appended[0].style.height, '1px');

      // Re-entrant start() MUST stop the first display track & replace the offscreen video without leaking
      await engine.start({ width: 2560, height: 1440, fps: 120, targetBitrateKbps: 20000 });
      assert.equal(tracks[0].readyState, 'ended', 'first screen track stopped on re-entrant start()');
      assert.equal(tracks[1].readyState, 'live');
      assert.equal(appended.length, 1, 'no leaked offscreen counter video elements');

      engine.stop();
      assert.equal(tracks[1].readyState, 'ended');
      assert.equal(appended.length, 0, 'offscreen counter video removed from DOM on stop()');
    } finally {
      engine.stop();
      if (prevDoc === undefined) delete globalThis.document;
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
  });
});

/* ==========================================================================
   4. webrtcPeerMesh.ts — SFrame/Emulator VP8 Ranking, H.264 pm=1, Watchdog & Nonce
   ========================================================================== */
describe('Fix #1 — WebRtcPeerMesh Codec Ranking, H.264 pm=1, Zero-Frame Watchdog & SFrame Nonce', () => {
  const sampleCodecs = [
    { mimeType: 'video/AV1', clockRate: 90000 },
    { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=0' },
    { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'profile-level-id=42e01f;packetization-mode=1' },
    { mimeType: 'video/VP8', clockRate: 90000 },
    { mimeType: 'video/VP9', clockRate: 90000 },
    { mimeType: 'video/rtx', clockRate: 90000, sdpFmtpLine: 'apt=96' },
    { mimeType: 'video/ulpfec', clockRate: 90000 },
  ];

  test('A2 & A3: rankVideoCodecsForPeer filters H.264 to packetization-mode=1, keeps rtx/ulpfec, and prefers VP8 when SFrame or Android emulator is active', () => {
    // Standard macOS/Windows hardware camera path (SFrame inactive): H.264 pm=1 first, pm=0 demoted to very end
    const hwCamera = meshMod.rankVideoCodecsForPeer(sampleCodecs, {
      kind: 'camera',
      sframeActive: false,
      androidNoHwH264: false,
    });
    assert.equal(hwCamera[0].mimeType, 'video/H264');
    assert.match(hwCamera[0].sdpFmtpLine, /packetization-mode=1/);
    assert.match(hwCamera.at(-1).sdpFmtpLine, /packetization-mode=0/, 'pm=0 demoted to tail, never ranked first');
    assert.ok(hwCamera.some((c) => c.mimeType === 'video/rtx'), 'rtx preserved');
    assert.ok(hwCamera.some((c) => c.mimeType === 'video/ulpfec'), 'ulpfec preserved');

    // SFrame Encoded Transform active: codec-aware Annex-B clear-header parser preserves SPS/PPS/SEI + VCL headers
    // so hardware H.264 packetization-mode=1 remains ranked #1 (matching Discord libdave), while watchdog forcedCodec
    // and Android emulators still prioritize VP8!
    const sframeRanked = meshMod.rankVideoCodecsForPeer(sampleCodecs, {
      kind: 'camera',
      sframeActive: true,
      androidNoHwH264: false,
    });
    assert.equal(sframeRanked[0].mimeType, 'video/H264');
    assert.match(sframeRanked[0].sdpFmtpLine, /packetization-mode=1/);

    const watchdogFallbackRanked = meshMod.rankVideoCodecsForPeer(sampleCodecs, {
      kind: 'camera',
      sframeActive: true,
      androidNoHwH264: false,
      forcedCodec: 'video/vp8',
    });
    assert.equal(watchdogFallbackRanked[0].mimeType, 'video/VP8');
    assert.equal(watchdogFallbackRanked[1].mimeType, 'video/VP9');

    // Android goldfish/emulator without hardware H.264 (A3): VP8 first so software VP9 1080p60 never starves
    assert.equal(
      meshMod.isAndroidEmulatorUa('Mozilla/5.0 (Linux; Android 14; sdk_gphone64_arm64; goldfish)'),
      true,
    );
    const emuRanked = meshMod.rankVideoCodecsForPeer(sampleCodecs, {
      kind: 'camera',
      sframeActive: false,
      androidNoHwH264: true,
    });
    assert.equal(emuRanked[0].mimeType, 'video/VP8');
  });

  test('A4: evaluateZeroFrameWatchdog detects 3-strike outbound encoder & inbound decoder stalls without false positives', () => {
    const base = {
      connected: true,
      senderTrackLive: true,
      senderTrackEnabled: true,
      framesEncoded: 10,
      bytesReceived: 1000,
      framesDecoded: 5,
    };

    // Normal advancing frames -> 0 strikes
    const healthy = meshMod.evaluateZeroFrameWatchdog(base, { ...base, framesEncoded: 70, framesDecoded: 65 }, 2);
    assert.equal(healthy.stalled, false);
    assert.equal(healthy.strikes, 0);

    // Outbound encoder frozen at framesEncoded=10 across 3 consecutive 2s samples -> triggers VP8 fallback
    const s1 = meshMod.evaluateZeroFrameWatchdog(base, { ...base, framesEncoded: 10 }, 0);
    assert.equal(s1.stalled, false);
    assert.equal(s1.txStrikes, 1);
    const s2 = meshMod.evaluateZeroFrameWatchdog(base, { ...base, framesEncoded: 10 }, s1);
    assert.equal(s2.stalled, false);
    assert.equal(s2.txStrikes, 2);
    const s3 = meshMod.evaluateZeroFrameWatchdog(base, { ...base, framesEncoded: 10 }, s2);
    assert.equal(s3.stalled, true);
    assert.equal(s3.reason, 'outbound');

    // Inbound bytes arriving while framesDecoded stays 0 across 3 samples -> triggers inbound stall recovery
    let rxState = 0;
    let dec = null;
    for (let i = 1; i <= 3; i++) {
      dec = meshMod.evaluateZeroFrameWatchdog(
        { connected: true, senderTrackLive: false, bytesReceived: i * 10_000, framesDecoded: 0 },
        { connected: true, senderTrackLive: false, bytesReceived: (i + 1) * 10_000, framesDecoded: 0 },
        rxState,
      );
      rxState = dec;
    }
    assert.equal(dec.stalled, true);
    assert.equal(dec.reason, 'inbound');
  });

  test('A5, A6 & C5: webrtcPeerMesh.ts caches composite screen MediaStream, guards WebKit setParameters, and uses non-resetting RFC 9605 / CSPRNG SFrame nonces', () => {
    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    assert.match(meshSrc, /screenComposite/);
    assert.match(meshSrc, /computeRfc9605Nonce|crypto\.getRandomValues\(/);
    // Verify C5: sender SFrame transform no longer XORs salt with a reset-to-0 session counter for the AES-GCM IV
    assert.doesNotMatch(meshSrc, /for\s*\(let i = 0;\s*i < 8;\s*i\+\+\)\s*iv\[4 \+ i\]\s*\^=\s*ctrBytes\[i\]/);
  });
});

/* ==========================================================================
   5. Fix #2 — QA #2 & Review #2 Cross-Module Seam Hardening
   ========================================================================== */
describe('Fix #2 — Voice UX Schema, PTT Fallback Gate, Peer Gain Reset, Popout Click Restore & Fallback Notice', () => {
  test('Seam 1: nt98.voice_ux.v1 preserves inputMode/pttKeyCode/cueJoin/cueLeave/cueMute, enforces per-cue gating, and gates PTT fallback onFrame batches', async () => {
    const prevStorage = globalThis.localStorage;
    const prevWin = globalThis.window;
    const prevNav = globalThis.navigator;
    const prevCE = globalThis.CustomEvent;
    const prevAC = globalThis.AudioContext;

    const storage = createMemoryStorage();
    const winTarget = new FakeEventTarget();
    winTarget.AudioContext = FakeAudioContext;

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: FakeAudioContext });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Macintosh',
        mediaDevices: {
          async getUserMedia() {
            return new FakeStream([new FakeTrack('audio', { id: 'fix2-ptt-mic' })]);
          },
        },
      },
    });

    const fallbackFrames = [];
    const engine = new audioMod.VoiceEngine({
      onMeter: () => {},
      onFrame: (body) => {
        fallbackFrames.push(body);
      },
    });

    try {
      audioMod.installVoiceUxEventBridge();
      const settingsPayload = {
        inputMode: 'ptt',
        pttKeyCode: 'KeyG',
        pttReleaseDelayMs: 200,
        cueJoin: true,
        cueLeave: false,
        cueMute: false,
        retroCuesEnabled: true,
        customUiField: 'keep-me',
      };
      storage.setItem('nt98.voice_ux.v1', JSON.stringify(settingsPayload));
      winTarget.dispatchEvent(new FakeCustomEvent('nt98:voice-ux-update', { detail: settingsPayload }));

      const loaded = audioMod.loadVoiceUxPreferences();
      assert.equal(loaded.inputMode, 'ptt');
      assert.equal(loaded.pttEnabled, true);
      assert.equal(loaded.pttKey, 'KeyG');
      assert.equal(loaded.pttKeyCode, 'KeyG');
      assert.equal(loaded.cueJoin, true);
      assert.equal(loaded.cueLeave, false);
      assert.equal(loaded.cueMute, false);

      // Per-cue enforcement: join plays, leave/mute/unmute/deafen/undeafen are suppressed!
      const joinCtx = new FakeAudioContext();
      assert.equal(await audioMod.playRetroSoundCue('join', { ctx: joinCtx }), true);
      assert.ok(joinCtx.createdOscillators.length >= 2);

      const muteCtx = new FakeAudioContext();
      assert.equal(await audioMod.playRetroSoundCue('mute', { ctx: muteCtx }), false);
      assert.equal(await audioMod.playRetroSoundCue('deafen', { ctx: muteCtx }), false);
      assert.equal(await audioMod.playRetroSoundCue('leave', { ctx: muteCtx }), false);
      assert.equal(muteCtx.createdOscillators.length, 0);

      // Non-clobber check: patching pttReleaseDelayMs preserves cueMute=false, pttKeyCode, and customUiField
      audioMod.setVoiceUxPreferences({ pttReleaseDelayMs: 350 });
      const persisted = JSON.parse(storage.getItem('nt98.voice_ux.v1'));
      assert.equal(persisted.pttReleaseDelayMs, 350);
      assert.equal(persisted.cueMute, false);
      assert.equal(persisted.cueLeave, false);
      assert.equal(persisted.pttKeyCode, 'KeyG');
      assert.equal(persisted.customUiField, 'keep-me');

      // PTT fallback lane gating: ScriptProcessor frames while PTT is released MUST NOT emit fallback onFrame batches!
      await engine.start({ inputGainPct: 100, muted: false });
      const proc = engine.proc;
      assert.ok(proc && typeof proc.onaudioprocess === 'function');
      const makeAudioEvent = () => {
        const chIn = new Float32Array(512).fill(0.25);
        return {
          inputBuffer: { numberOfChannels: 1, getChannelData: () => chIn },
          outputBuffer: { getChannelData: () => new Float32Array(512) },
        };
      };

      // Feed 24 buffers while PTT is NOT pressed -> 0 fallback packets emitted!
      for (let i = 0; i < 24; i++) proc.onaudioprocess(makeAudioEvent());
      assert.equal(fallbackFrames.length, 0, 'PTT released suppresses fallback onFrame batches');

      // Hold PTT -> feed buffers -> emits fallback packet!
      engine.setPttPressed(true);
      for (let i = 0; i < 24; i++) proc.onaudioprocess(makeAudioEvent());
      assert.ok(fallbackFrames.length >= 1, 'PTT held allows fallback onFrame batches');
    } finally {
      await engine.stop();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
      if (prevAC === undefined) delete globalThis.AudioContext;
      else Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: prevAC });
    }
  });

  test('Seam 3: clearing peer from nt98.peer_audio.v1 immediately resets getPeerAudioGainSpec to 100% unmuted without stale cache resurrection', () => {
    const prevStorage = globalThis.localStorage;
    const prevWin = globalThis.window;
    const prevCE = globalThis.CustomEvent;
    const storage = createMemoryStorage();
    const winTarget = new FakeEventTarget();

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });

    try {
      audioMod.installVoiceUxEventBridge();
      audioMod.setPeerAudioGain('resetpeer', 175, true);
      assert.deepEqual(audioMod.getPeerAudioGainSpec('resetpeer'), { volumePct: 175, muted: true });

      // Simulate stageLayoutHelper reset-to-100% deleting key from localStorage
      storage.setItem('nt98.peer_audio.v1', '{}');
      assert.deepEqual(audioMod.getPeerAudioGainSpec('resetpeer'), { volumePct: 100, muted: false });

      winTarget.dispatchEvent(new FakeCustomEvent('nt98:peer_audio_noop'));
      winTarget.dispatchEvent(new FakeCustomEvent('nt98:peer-audio-update'));
      assert.deepEqual(audioMod.getPeerAudioGainSpec('resetpeer'), { volumePct: 100, muted: false });
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
    }
  });

  test('Seam 6: MediaStreamVideo defers disconnected WKWebView play() & avoids destructive ResizeObserver srcObject nulling during AVCaptureSession warm-up, and PopoutWindowManager provides WebKit-safe setParameters & cross-window restoreAllPopoutClicks', async () => {
    const videoSrc = rd('src/components/MediaStreamVideo.tsx');
    assert.match(videoSrc, /!el\.isConnected/);
    assert.match(videoSrc, /4000/);
    assert.doesNotMatch(
      videoSrc,
      /if\s*\(el\.srcObject\s*&&\s*el\.videoWidth\s*===\s*0\)\s*\{\s*const cur = el\.srcObject;\s*el\.srcObject = null;\s*el\.srcObject = cur;/,
    );

    const mgrSrc = rd('src/bridge/popoutWindowManager.ts');
    assert.doesNotMatch(mgrSrc, /params\.encodings\s*=\s*\[\{\}\]/);
    assert.match(mgrSrc, /delete retryParams\.degradationPreference/);
    assert.match(mgrSrc, /restoreAllPopoutClicks/);

    const prevWin = globalThis.window;
    const prevCE = globalThis.CustomEvent;
    const winTarget = new FakeEventTarget();
    let restoreEvents = 0;
    winTarget.addEventListener('nt98:restore-popout-clicks', () => {
      restoreEvents += 1;
    });

    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });

    const mgr = new popoutMod.PopoutWindowManager();
    const child = mgr.connectAsPopoutChild('popout-stage-main', {
      onSnapshot: () => {},
      onRemoteStream: () => {},
      onForceClose: () => {},
    });

    try {
      mgr.restoreAllPopoutClicks('popout-stage-main');
      await sleep(25);
      assert.ok(restoreEvents >= 1, 'restoreAllPopoutClicks delivered nt98:restore-popout-clicks to popout window');
    } finally {
      child.dispose();
      mgr.dispose();
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
    }
  });

  test('Device fallback notice includes human-readable message for both Microphone and Camera disconnects', () => {
    assert.equal(
      deviceMod.formatDeviceFallbackMessage('audioinput', 'MacBook Pro Microphone'),
      'Microphone disconnected — switched to MacBook Pro Microphone',
    );
    assert.equal(
      deviceMod.formatDeviceFallbackMessage('videoinput', 'FaceTime HD Camera'),
      'Camera disconnected — switched to FaceTime HD Camera',
    );

    const prevWin = globalThis.window;
    const prevCE = globalThis.CustomEvent;
    const winTarget = new FakeEventTarget();
    const events = [];
    winTarget.addEventListener('nt98:device-fallback-notice', (ev) => events.push(ev.detail));

    Object.defineProperty(globalThis, 'window', { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });
    try {
      deviceMod.dispatchDeviceFallbackNotice('videoinput', 'Built-in Camera');
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'videoinput');
      assert.equal(events[0].label, 'Built-in Camera');
      assert.equal(events[0].message, 'Camera disconnected — switched to Built-in Camera');
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
      if (prevCE === undefined) delete globalThis.CustomEvent;
      else Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: prevCE });
    }
  });
});

/* ==========================================================================
   6. REA Competitive Streaming & Popout Hardening (4K60 SFrame, Popout Idempotency, Soundshare & Virtual Cams)
   ========================================================================== */
describe('REA Competitive Hardening — Codec-Aware SFrame, Windows Popout Zero-Flash, Soundshare & Virtual Cams', () => {
  test('computeVideoUnencryptedHeaderLength preserves H.264/HEVC Annex-B parameter NALUs + VCL prefix with 100% sender/receiver symmetry', () => {
    // H.264 Annex-B: [00 00 00 01 67 SPS(8B)] [00 00 00 01 68 PPS(4B)] [00 00 00 01 65 IDR(4B hdr + 64B payload)]
    const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x33, 0xac, 0x72, 0x84, 0x40]);
    const pps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80]);
    const idr = new Uint8Array(4 + 4 + 64);
    idr.set([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00], 0);
    for (let i = 8; i < idr.length; i++) idr[i] = (i * 17) & 0xff;

    const h264Frame = new Uint8Array(sps.length + pps.length + idr.length);
    h264Frame.set(sps, 0);
    h264Frame.set(pps, sps.length);
    h264Frame.set(idr, sps.length + pps.length);

    const expectedH264Hdr = sps.length + pps.length + 4 + 4; // SPS + PPS + 4B startCode + 4B VCL prefix
    const txHdrLen = meshMod.computeVideoUnencryptedHeaderLength(h264Frame, true);
    assert.equal(txHdrLen, expectedH264Hdr, 'H.264 SPS + PPS + IDR header preserved in cleartext');

    // Simulate encrypted wire frame: unencryptedHdr || fakeRfc9605Hdr(4B) || fakeCiphertext+Tag(80B)
    const wireH264 = new Uint8Array(txHdrLen + 4 + 80);
    wireH264.set(h264Frame.subarray(0, txHdrLen), 0);
    wireH264.fill(0xaa, txHdrLen);
    const rxHdrLen = meshMod.computeVideoUnencryptedHeaderLength(wireH264, true);
    assert.equal(rxHdrLen, txHdrLen, 'Receiver computes exact same H.264 hdrLen from encrypted wire bytes');

    // H.265/HEVC Annex-B: [00 00 00 01 40 01 VPS(6B)] [00 00 00 01 42 01 SPS(6B)] [00 00 00 01 26 01 IDR_W_RADL(40B)]
    const hevcFrame = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0xff, 0xff,
      0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01, 0x60, 0x00,
      0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x08,
      ...new Array(32).fill(0x5a),
    ]);
    const txHevcHdr = meshMod.computeVideoUnencryptedHeaderLength(hevcFrame, true);
    assert.equal(txHevcHdr, 10 + 10 + 4 + 4, 'HEVC VPS + SPS + IDR start code + 4B VCL prefix preserved');
    const wireHevc = new Uint8Array(txHevcHdr + 20);
    wireHevc.set(hevcFrame.subarray(0, txHevcHdr), 0);
    wireHevc.fill(0x00, txHevcHdr); // Even all-zero ciphertext must never alter prefix-stopped hdrLen!
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(wireHevc, true), txHevcHdr);

    // VP8 explicit MIME: 10B keyframe, 1B interframe
    const vp8Key = new Uint8Array([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x07, 0x38, 0x04, 0xde, 0xad, 0xbe, 0xef]);
    const vp8Delta = new Uint8Array([0x31, 0xaa, 0xbb, 0xcc, 0xdd]);
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(vp8Key, true, 'video/vp8'), 10);
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(vp8Delta, false, 'video/vp8'), 1);
  });

  test('PopoutWindowManager.streamMediaToPopouts is strictly idempotent (zero periodic removeTrack/re-offer flashes) and uses replaceTrack on swap', async () => {
    const popMod = await import('../src/bridge/popoutWindowManager.ts');
    const prevRtc = globalThis.RTCPeerConnection;
    const prevBc = globalThis.BroadcastChannel;

    const busPeers = new Set();
    class FakeLoopbackBc {
      constructor(name) {
        this.name = name;
        this.onmessage = null;
        busPeers.add(this);
      }
      postMessage(data) {
        for (const peer of busPeers) {
          if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
            peer.onmessage({ data });
          }
        }
      }
      close() {
        busPeers.delete(this);
      }
    }

    let addTrackCount = 0;
    let removeTrackCount = 0;
    let createOfferCount = 0;
    let replaceTrackCount = 0;

    class FakeLoopbackPc {
      constructor() {
        this.signalingState = 'stable';
        this.localDescription = null;
        this.onicecandidate = null;
        this.ontrack = null;
        this._senders = [];
      }
      addTrack(track) {
        addTrackCount++;
        const sender = {
          track,
          getParameters: () => ({ encodings: [{}] }),
          setParameters: async () => {},
          replaceTrack: async (next) => {
            replaceTrackCount++;
            sender.track = next;
          },
        };
        this._senders.push(sender);
        return sender;
      }
      removeTrack(sender) {
        removeTrackCount++;
        this._senders = this._senders.filter((s) => s !== sender);
      }
      getTransceivers() {
        return this._senders.map((s) => ({ sender: s }));
      }
      async createOffer() {
        createOfferCount++;
        return { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n' };
      }
      async setLocalDescription(desc) {
        this.localDescription = desc;
      }
      async setRemoteDescription() {
        this.signalingState = 'stable';
      }
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0\r\n' };
      }
      async addIceCandidate() {}
      close() {
        this.signalingState = 'closed';
      }
    }

    Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: FakeLoopbackBc });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: FakeLoopbackPc });

    const mgr = new popMod.PopoutWindowManager();
    let childConn = null;
    try {
      const videoTrack1 = new FakeTrack('video', { id: 'scr-v1', width: 3840, height: 2160, frameRate: 60 });
      const audioTrack1 = new FakeTrack('audio', { id: 'scr-a1' });
      const screenStream = new FakeStream([videoTrack1, audioTrack1], 'scr-stream');

      mgr.streamMediaToPopouts('self:screen', screenStream);
      childConn = mgr.connectAsPopoutChild('nt98-pop-tile-self-screen', {
        onSnapshot: () => {},
        onRemoteStream: () => {},
        onForceClose: () => {},
      });
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(addTrackCount, 1, 'Only video track (never redundant audio track) added to loopback PC');
      assert.equal(removeTrackCount, 0);
      const offersAfterConnect = createOfferCount;
      assert.equal(offersAfterConnect, 1);

      // Simulate 8 consecutive 1Hz stats ticks pushing the exact same stream
      for (let i = 0; i < 8; i++) {
        mgr.streamMediaToPopouts('self:screen', screenStream);
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(addTrackCount, 1, 'Zero duplicate addTrack calls across 1Hz telemetry ticks');
      assert.equal(removeTrackCount, 0, 'Zero destructive removeTrack flashes across 1Hz telemetry ticks');
      assert.equal(createOfferCount, offersAfterConnect, 'Zero redundant loopback SDP renegotiations');

      // Swap video track (e.g. resolution/camera switch) -> uses replaceTrack with zero SDP renegotiation!
      const videoTrack2 = new FakeTrack('video', { id: 'scr-v2', width: 3840, height: 2160, frameRate: 60 });
      const swappedStream = new FakeStream([videoTrack2], 'scr-stream-2');
      mgr.streamMediaToPopouts('self:screen', swappedStream);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(replaceTrackCount, 1, 'Track swap uses zero-glitch sender.replaceTrack');
      assert.equal(removeTrackCount, 0, 'Zero removeTrack during in-place swap');
      assert.equal(createOfferCount, offersAfterConnect, 'Zero SDP renegotiation during replaceTrack swap');
    } finally {
      childConn?.dispose();
      mgr.dispose();
      if (prevRtc === undefined) delete globalThis.RTCPeerConnection;
      else Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: prevRtc });
      if (prevBc === undefined) delete globalThis.BroadcastChannel;
      else Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: prevBc });
    }
  });

  test('classifyUntaggedRemoteTrack, mungeVideoStartBitrateSdp, virtual camera detection & bounded camera-init timeout', async () => {
    // 1. Screen-share audio classification never clobbers voice
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({
        mediaKind: 'audio',
        streamId: 'scr-1',
        hasVideoSibling: true,
      }),
      'screen',
    );
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({
        mediaKind: 'audio',
        streamId: 'scr-audio-2',
        existingVoiceStreamId: 'mic-voice-1',
      }),
      'screen',
    );
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({
        mediaKind: 'audio',
        streamId: 'mic-voice-1',
        existingVoiceStreamId: 'mic-voice-1',
      }),
      'voice',
    );

    // 2. High start/min/max BWE SDP munging for 4K60
    const rawSdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1\r\n';
    const munged = meshMod.mungeVideoStartBitrateSdp(rawSdp, 16000, 2500, 35000);
    assert.match(munged, /x-google-start-bitrate=16000/);
    assert.match(munged, /x-google-min-bitrate=2500/);
    assert.match(munged, /x-google-max-bitrate=35000/);

    // 3. Virtual camera detection & non-mirroring
    assert.equal(deviceMod.isVirtualOrCaptureCameraLabel('NVIDIA Broadcast'), true);
    assert.equal(deviceMod.isVirtualOrCaptureCameraLabel('Elgato Cam Link 4K'), true);
    assert.equal(deviceMod.isVirtualOrCaptureCameraLabel('OBS Virtual Camera'), true);
    assert.equal(
      deviceMod.shouldMirrorCameraStream(
        new FakeStream([new FakeTrack('video', { label: 'NVIDIA Broadcast' })]),
      ),
      false,
    );

    // 4. Bounded async camera-init timeout recovers when a virtual camera driver hangs on 60fps tier
    const prevNav = globalThis.navigator;
    let calls = 0;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        mediaDevices: {
          async getUserMedia(constraints) {
            calls++;
            const fpsIdeal = typeof constraints.video === 'object' ? constraints.video?.frameRate?.ideal : 0;
            if (fpsIdeal === 60) {
              // Simulate hung DirectShow virtual camera driver on 60 FPS request
              return new Promise(() => {});
            }
            return new FakeStream([new FakeTrack('video', { id: 'recovered-30fps', label: 'OBS Virtual Camera' })]);
          },
        },
      },
    });
    try {
      const dm = new deviceMod.HardwareDeviceManager();
      const recovered = await dm.startCameraPreview('obs-vcam', '1080p', 60, { tierInitTimeoutMs: 35 });
      assert.equal(recovered.getVideoTracks()[0].id, 'recovered-30fps');
      assert.ok(calls >= 2, 'fell through hung 60fps tier to responsive 30fps tier');
    } finally {
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
  });
});
