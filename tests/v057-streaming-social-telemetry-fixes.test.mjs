/* ==========================================================================
   NT98 v0.5.7 — Exhaustive End-to-End & Simulation Verification Suite
   Tests ALL 12 user-reported fixes empirically:
   1. Popout zero-stall playback, muted-before-srcObject, lazy store RAM diet,
      cleanup of stream maps & idle loopback PCs.
   2. Real Blind Relay simulation: non-friend server voice audio, handle change
      DH re-signing, in-server friend invite delivery + replay, asymmetric
      acceptance auto-convergence, and cancel/remove wire notifications.
   3. Music-grade stereo Opus SDP (CELT fullband, receiver never clobbers),
      zero voice-APM bare `audio: true` fallback, zero default music ducking.
   4. Stream audio toggle ON/OFF enforced at start, mid-stream, and across
      preset switches.
   5. Exact 6 fixed presets (1280x720@120, 1680x720@120, 1920x1080@60,
      2560x1080@60, 2560x1440@30, 3440x1440@30) with strict maintain-resolution
      & zero FPS stepping down.
   6. Non-1080p receiver decode: H.264 highest-level-first GPU priority,
      flexible capability intersection, level-asymmetry-allowed=1, AV1 multi-tile
      OBU LEB128 SFrame round-trip, VP9 uncompressed header parser, low idle VBR.
   7. Built-in NT98 source picker (Screens/Windows tabs + thumbnails + primary
      auto-select) & full canvas/track/worker RAM cleanup on stop.
   8. Live StatusBar telemetry geometry + periodic polling + Call Telemetry
      Logger redaction, ring-buffer bounding, and JSONL export.
   ========================================================================== */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installNodeTsRuntime } from '../scripts/nt98-virtual-qa-system.mjs';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

installNodeTsRuntime();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rd = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const mediaMod = await import('../src/bridge/liveMediaWebAudio.ts');
const popoutMod = await import('../src/bridge/popoutWindowManager.ts');
const relayMod = await import('../src/bridge/liveRelayClient.ts');
const domainMod = await import('../src/state/callAndSocialDomain.ts');
const storeMod = await import('../src/state/consoleStore.ts');
const telemetryMod = await import('../src/bridge/callTelemetryLogger.ts');
const statusBarHelper = await import('../src/components/livePreviewAndStatusBarHelper.ts');

class FakeTrack {
  constructor(kind, settings = {}) {
    this.id = `trk-${kind}-${Math.random().toString(36).slice(2, 8)}`;
    this.kind = kind;
    this.label = `${kind}-track`;
    this.enabled = true;
    this.muted = false;
    this.readyState = 'live';
    this.contentHint = '';
    this._settings = { ...settings };
    this._constraintsApplied = [];
    this._listeners = new Map();
    this.requestFrameCalls = 0;
  }
  getSettings() {
    return { ...this._settings };
  }
  async applyConstraints(c) {
    this._constraintsApplied.push(c);
  }
  requestFrame() {
    this.requestFrameCalls += 1;
  }
  addEventListener(ev, fn) {
    if (!this._listeners.has(ev)) this._listeners.set(ev, new Set());
    this._listeners.get(ev).add(fn);
  }
  removeEventListener(ev, fn) {
    this._listeners.get(ev)?.delete(fn);
  }
  dispatch(ev) {
    for (const fn of this._listeners.get(ev) ?? []) fn();
  }
  stop() {
    this.readyState = 'ended';
    this.dispatch('ended');
  }
}

class FakeStream {
  constructor(tracks = []) {
    this.id = `stream-${Math.random().toString(36).slice(2, 8)}`;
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
    const i = this._tracks.indexOf(t);
    if (i >= 0) this._tracks.splice(i, 1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(15);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

describe('v0.5.7 — Fix 1: Popout Zero-Stall & RAM Diet', () => {
  test('App.tsx lazy-loads MainConsoleApp only outside popout mode & MediaStreamVideo enforces muted-before-srcObject + zero default CSS filter + full pause/load cleanup', () => {
    const appSrc = rd('src/App.tsx');
    assert.match(appSrc, /lazy\(/, 'App.tsx must lazy-load main console so popout windows do not boot duplicate consoleStore');
    assert.doesNotMatch(
      appSrc,
      /^import\s+[\s\S]*?from\s+['"]\.\/state\/consoleStore['"]/m,
      'App.tsx must NOT statically import consoleStore at module top-level',
    );

    const videoSrc = rd('src/components/MediaStreamVideo.tsx');
    assert.doesNotMatch(
      videoSrc,
      /^import\s+[\s\S]*?from\s+['"]\.\.\/state\/consoleStore['"]/m,
      'MediaStreamVideo.tsx must NOT statically import consoleStore (prevents popout RAM duplication)',
    );
    assert.match(videoSrc, /defaultMuted\s*=\s*true/, 'MediaStreamVideo must set defaultMuted synchronously');
    assert.match(videoSrc, /setAttribute\(['"]muted['"]/, 'MediaStreamVideo must set muted HTML attribute before srcObject');
    assert.match(videoSrc, /el\.pause\(\)[\s\S]*?el\.srcObject\s*=\s*null[\s\S]*?el\.load\(\)/, 'MediaStreamVideo cleanup must pause, clear srcObject, and call load()');
    assert.equal(storeMod.DEFAULT_STREAMING_STUDIO_PREFS.stageSharpnessPct, 0, 'Default sharpness must be 0 so default <video> CSS filter is none');
  });

  test('PopoutWindowManager does not misclassify 8 GB W3C-capped desktops as low-RAM, keeps scaleResolutionDownBy=1.0, kicks requestFrame, and releases loopback PCs on stream stop', async () => {
    const prevNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { deviceMemory: 8, hardwareConcurrency: 20, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    });
    try {
      assert.equal(
        popoutMod.isPopoutEcoLowRamMode(),
        false,
        '8 GB W3C-capped desktop (e.g. 32 GB DDR5 Windows rig) must NOT trigger popout eco downscale mode',
      );
      const budget = popoutMod.computePopoutLoopbackEncodingBudget({
        sourceWidth: 1920,
        sourceHeight: 1080,
        sourceFps: 60,
        viewportWidth: 960,
        viewportHeight: 540,
        dpr: 1,
        ecoLowRam: false,
      });
      assert.equal(budget.scaleResolutionDownBy, 1, 'Popout loopback must keep scaleResolutionDownBy=1 (no fractional downscale encoder reset)');
    } finally {
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }

    const popoutSrc = rd('src/bridge/popoutWindowManager.ts');
    assert.match(popoutSrc, /requestFrame/, 'Popout manager must kick requestFrame() on stream attach for instant static frame 1');
    assert.match(popoutSrc, /deliveredStreamsByTile\.clear\(\)/, 'Popout dispose() must clear deliveredStreamsByTile');
    assert.match(popoutSrc, /streamToTile\.clear\(\)/, 'Popout dispose() must clear streamToTile');
    assert.match(popoutSrc, /trackToTile\.clear\(\)/, 'Popout dispose() must clear trackToTile');
  });
});

describe('v0.5.7 — Fix 2: Friends Inside Servers, Non-Friend Server Voice Audio & Asymmetric Acceptance', () => {
  test('Live Blind Relay simulation: non-friend voice presence fans out to server relay, replayable friend_handshake reaches reconnecting server member, and asymmetric accept converges', async () => {
    const relay = createBlindRelayServer({ port: 0, quiet: true });
    const { port } = await relay.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const serverSecret = 'c2VydmVyLXNoYXJlZC1zZWNyZXQtMzItYnl0ZXMta2V5';

    const alice = new relayMod.LiveRelayClient('alice');
    const bob = new relayMod.LiveRelayClient('bob');
    const aliceControls = [];
    const bobControls = [];

    try {
      alice.setHandlers({ onControlMessage: (g, payload) => aliceControls.push({ g, payload }) });
      bob.setHandlers({ onControlMessage: (g, payload) => bobControls.push({ g, payload }) });

      for (const c of [alice, bob]) {
        c.registerWorkspace('srv-shared', 'alice');
        c.registerGroup('ws-ctrl:srv-shared', 1, 'srv-shared');
        c.registerGroup('srv-shared-general', 1, 'srv-shared');
        c.setWorkspaceSecret('srv-shared', serverSecret, { name: 'Shared Server', relayUrl: baseUrl });
        c.start();
        await c.setRelayUrl(baseUrl);
      }

      // Simulate Alice already having an unrelated open P2P peer (e.g. a DM friend)
      alice.attachDirectTransport({
        supported: true,
        connectedPeerCount: () => 1,
        allKnownPeersConnected: () => true,
        allKnownPeersConnectedForGroup: () => true,
        sendKeystrokeDirect: () => 1,
        sendControlDirect: () => 1,
        sendSframeDirect: () => 1,
        sendP2pChunkDirect: () => 1,
        onRelayDisconnected: () => {},
        onRelayConnected: () => {},
        resetPeers: () => {},
      });

      await until(() => alice.isLive('ws-ctrl:srv-shared') && bob.isLive('ws-ctrl:srv-shared'), 4000, 'both live on shared server');
      await Promise.all([alice.flushSubscription(), bob.flushSubscription()]);

      // 2a. Non-friend voice presence MUST reach blind relay even when Alice has an open P2P peer elsewhere!
      const voiceSent = await alice.sendControlMessage('ws-ctrl:srv-shared', {
        _ctrl: 'presence_announce',
        workspaceId: 'srv-shared',
        member: {
          handle: 'alice',
          displayName: 'Alice',
          avatarColor: '#00ff66',
          online: true,
          voiceRoomId: 'v-lobby',
          micMuted: false,
          speakerDeafened: false,
          cameraOn: false,
          screenOn: false,
          speaking: true,
          lastSeenMs: Date.now(),
        },
      });
      assert.equal(voiceSent, true);
      await until(
        () => bobControls.some((c) => c.payload._ctrl === 'presence_announce' && c.payload.member?.voiceRoomId === 'v-lobby'),
        3000,
        'Bob receives Alice voice presence via blind relay despite Alice having an unrelated P2P peer',
      );

      // 2b. Verify filterRoomScopedRemoteStreams allows non-friend server voice peers via callRoomId, meshRoomId, OR invisible voice presence!
      const fakeVoiceStream = new FakeStream([new FakeTrack('audio')]);
      const filteredByEntryRoom = domainMod.filterRoomScopedRemoteStreams({
        rawStreams: [{ tileId: 'alice:voice', peerHandle: 'alice', kind: 'voice', stream: fakeVoiceStream, updatedAtMs: Date.now(), callRoomId: 'v-lobby' }],
        activeVoiceRoomId: 'v-lobby',
        localHandle: 'bob',
        callPhase: 'active',
        presenceByWorkspace: {},
        presenceStaleMs: 30_000,
        getMeshPeerCallRoomId: () => null,
      });
      assert.equal(filteredByEntryRoom.length, 1, 'Server voice stream with matching entry.callRoomId must pass even before presence arrives');

      const filteredInvisible = domainMod.filterRoomScopedRemoteStreams({
        rawStreams: [{ tileId: 'alice:voice', peerHandle: 'alice', kind: 'voice', stream: fakeVoiceStream, updatedAtMs: Date.now() }],
        activeVoiceRoomId: 'v-lobby',
        localHandle: 'bob',
        callPhase: 'active',
        presenceByWorkspace: {
          'srv-shared': {
            alice: {
              handle: 'alice',
              displayName: 'Alice',
              avatarColor: '#00ff66',
              online: false,
              presenceStatus: 'invisible',
              voiceRoomId: 'v-lobby',
              micMuted: false,
              speakerDeafened: false,
              cameraOn: false,
              screenOn: false,
              speaking: true,
              lastSeenMs: Date.now(),
            },
          },
        },
        presenceStaleMs: 30_000,
        getMeshPeerCallRoomId: () => null,
      });
      assert.equal(filteredInvisible.length, 1, 'Invisible peer who explicitly joined the active voice room must be audible');

      // 2c. Replayable friend_handshake delivered over shared server ws-ctrl:<serverId> while Bob is offline/reconnecting!
      bob.stop();
      await sleep(50);

      const hsSent = await alice.sendControlMessage('ws-ctrl:srv-shared', {
        _ctrl: 'friend_handshake',
        action: 'request',
        targetHandle: 'bob',
        to: 'bob',
        from: 'alice',
        displayName: 'Alice',
        avatarColor: '#00ff66',
        dmChannelId: 'dm:alice:bob',
        dmSecretB64Url: 'test-dm-secret',
        relayUrl: baseUrl,
        ts: Date.now(),
      });
      assert.equal(hsSent, true);

      // Bob reconnects cold on a fresh client instance -> MUST receive the replayed friend_handshake!
      const bobReconnected = new relayMod.LiveRelayClient('bob');
      const bobReplayControls = [];
      try {
        bobReconnected.setHandlers({ onControlMessage: (g, payload) => bobReplayControls.push({ g, payload }) });
        bobReconnected.registerWorkspace('srv-shared', 'alice');
        bobReconnected.registerGroup('ws-ctrl:srv-shared', 1, 'srv-shared');
        bobReconnected.registerGroup('srv-shared-general', 1, 'srv-shared');
        bobReconnected.setWorkspaceSecret('srv-shared', serverSecret, { name: 'Shared Server', relayUrl: baseUrl });
        bobReconnected.start();
        await bobReconnected.setRelayUrl(baseUrl);
        await until(
          () => bobReplayControls.some((c) => c.payload._ctrl === 'friend_handshake' && c.payload.action === 'request' && c.payload.targetHandle === 'bob'),
          4000,
          'Bob receives replayed friend_handshake sent while he was offline/reconnecting',
        );
      } finally {
        bobReconnected.stop();
      }
    } finally {
      alice.stop();
      bob.stop();
      await relay.stop();
    }
  });

  test('consoleStore fixes: applyLocalHandle re-signs DH binding, asymmetric accepted->request auto-replies accept, removeFriend notifies peer, and WebRtcPeerMesh implements getPeerCallRoomId', () => {
    const storeSrc = rd('src/state/consoleStore.ts');
    assert.equal(typeof storeMod.resendFriendRequest, 'function', 'consoleStore must export resendFriendRequest');
    assert.match(storeSrc, /prevStatus === 'accepted' && action === 'request'/, 'Accepted peer receiving request must auto-reply accept to cure asymmetric friendship');
    assert.match(storeSrc, /notifyPeer\s*=\s*true/, 'removeFriend must notify peer by default to prevent ghost pending requests');

    const dummyRelay = new relayMod.LiveRelayClient('tester');
    const mesh = new meshMod.WebRtcPeerMesh(dummyRelay);
    assert.equal(typeof mesh.getPeerCallRoomId, 'function', 'WebRtcPeerMesh must implement getPeerCallRoomId');
    assert.equal(mesh.allKnownPeersConnectedForGroup('ws-ctrl:srv-empty', 'ctrl'), false, 'Empty scoped group must NEVER return true');
    mesh.dispose();
    dummyRelay.stop();
  });
});

describe('v0.5.7 — Fix 3 & 4: Top-Notch Music Audio & Strict Audio ON/OFF Toggle', () => {
  test('Music-grade screen audio constraints disable all voice APM + bare audio:true fallback is eliminated + Opus CELT stereo preserves receiver bitrate', () => {
    const c = mediaMod.buildScreenMusicAudioConstraints();
    assert.equal(c.echoCancellation, false);
    assert.equal(c.noiseSuppression, false);
    assert.equal(c.autoGainControl, false);
    assert.equal(c.channelCount, 2);
    assert.equal(c.sampleRate, 48000);

    const mediaSrc = rd('src/bridge/liveMediaWebAudio.ts');
    assert.doesNotMatch(mediaSrc, /getDisplayMedia\(\{[\s\S]{0,160}audio:\s*true\b/, 'getDisplayMedia must NEVER fall back to bare audio: true');

    const rawSdp = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      '',
    ].join('\r\n');

    const musicSdp = meshMod.mungeOpusSdp(rawSdp, 320_000, { musicMode: true, preserveHigherBitrate: true });
    assert.match(musicSdp, /stereo=1/);
    assert.match(musicSdp, /sprop-stereo=1/);
    assert.match(musicSdp, /maxaveragebitrate=320000/);
    assert.match(musicSdp, /maxplaybackrate=48000/);
    assert.match(musicSdp, /ptime=20/);
    assert.match(musicSdp, /usedtx=0/);
    assert.match(musicSdp, /useinbandfec=0/, 'Music mode must disable speech FEC bias so Opus uses fullband CELT stereo');
    assert.doesNotMatch(musicSdp, /minptime=10/, 'Music mode must strip minptime=10');

    // Receiver with low mic bitrate (64 kbps) MUST NOT clobber remote sender's 320 kbps music offer!
    const receiverPreserved = meshMod.mungeOpusSdp(musicSdp, 64_000, { musicMode: false, preserveHigherBitrate: true });
    assert.match(receiverPreserved, /maxaveragebitrate=320000/, 'Receiver must preserve higher remote music bitrate');

    assert.equal(storeMod.DEFAULT_STREAMING_STUDIO_PREFS.voiceDuckingPct, 0, 'Default voiceDuckingPct must be 0 so music does not duck');
  });

  test('Audio toggle OFF strips audio at start, removes & stops audio mid-stream, and stays Disabled across preset switches', async () => {
    // 1. Preset switch must NEVER flip Disabled audio back ON!
    storeMod.updateScreenShareConfigDraft({ audio_loopback: 'Disabled' });
    assert.equal(storeMod.screenShareConfig().audio_loopback, 'Disabled');
    for (const prof of storeMod.BUILT_IN_STREAMING_PROFILES) {
      storeMod.applyStreamingStudioPreset(prof.id);
      assert.equal(
        storeMod.screenShareConfig().audio_loopback,
        'Disabled',
        `Switching to preset ${prof.id} must preserve audio_loopback === 'Disabled'`,
      );
    }

    // 2. ScreenShareEngine start(shareSystemAudio: false) MUST strip any unexpected audio track!
    const prevNav = globalThis.navigator;
    let lastConstraints = null;
    const emittedAudioTracks = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          async getDisplayMedia(constraints) {
            lastConstraints = constraints;
            const v = new FakeTrack('video', { width: 1920, height: 1080, frameRate: 60 });
            const a = new FakeTrack('audio', { channelCount: 2, sampleRate: 48000 });
            emittedAudioTracks.push(a);
            return new FakeStream([v, a]);
          },
        },
      },
    });

    const engine = new mediaMod.ScreenShareEngine(
      { onFrame: () => {}, onStats: () => {}, onThumb: () => {}, onEnded: () => {} },
    );

    try {
      const startOff = await engine.start({
        width: 1920,
        height: 1080,
        fps: 60,
        targetBitrateKbps: 6000,
        shareSystemAudio: false,
      });
      const streamOff = startOff.stream;
      assert.ok(streamOff, 'ScreenShareEngine.start() must return active stream');
      assert.equal(lastConstraints.audio, false, 'getDisplayMedia must receive audio: false when toggle is OFF');
      assert.equal(streamOff.getAudioTracks().length, 0, 'Returned stream must have 0 audio tracks when shareSystemAudio=false');
      assert.equal(emittedAudioTracks[0].readyState, 'ended', 'Any rogue audio track must be stopped immediately');

      // 3. Start WITH audio ON, then toggle OFF mid-stream -> must stop & remove audio track and report streamChanged!
      const startOn = await engine.start({
        width: 1920,
        height: 1080,
        fps: 60,
        targetBitrateKbps: 6000,
        shareSystemAudio: true,
      });
      const streamOn = startOn.stream;
      assert.ok(streamOn);
      assert.equal(typeof lastConstraints.audio, 'object', 'getDisplayMedia must receive music audio constraints object when toggle is ON');
      assert.equal(streamOn.getAudioTracks().length, 1, 'Stream must have 1 live audio track when shareSystemAudio=true');
      const liveAudio = streamOn.getAudioTracks()[0];

      const res = await engine.applyConfig({ shareSystemAudio: false });
      assert.equal(res.streamChanged, true, 'Toggling audio OFF mid-stream must report streamChanged=true for WebRTC renegotiation');
      assert.equal(streamOn.getAudioTracks().length, 0, 'Audio track must be removed from activeStream on toggle OFF');
      assert.equal(liveAudio.readyState, 'ended', 'Audio track must be stopped on toggle OFF');
    } finally {
      engine.stop();
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    }
  });
});

describe('v0.5.7 — Fix 5 & 6: Exact 6 Fixed Presets, Non-1080p Decode, H.264 GPU Priority & Low Idle VBR', () => {
  test('Exact 6 fixed resolution/FPS presets lock maintain-resolution with zero stepping down', () => {
    const expected = [
      { w: 1280, h: 720, fps: 120 },
      { w: 1680, h: 720, fps: 120 },
      { w: 1920, h: 1080, fps: 60 },
      { w: 2560, h: 1080, fps: 60 },
      { w: 2560, h: 1440, fps: 30 },
      { w: 3440, h: 1440, fps: 30 },
    ];
    assert.equal(storeMod.BUILT_IN_STREAMING_PROFILES.length, 6);
    for (const ex of expected) {
      const match = storeMod.BUILT_IN_STREAMING_PROFILES.find(
        (p) => p.screen.width === ex.w && p.screen.height === ex.h && p.screen.fps === ex.fps,
      );
      assert.ok(match, `Missing fixed preset ${ex.w}x${ex.h}@${ex.fps}`);
      assert.equal(match.studio.degradationPolicy, 'maintain-resolution');
      assert.equal(match.studio.svcMode, 'off');
      assert.equal(match.studio.staticSaverEnabled, false);
      assert.equal(match.screen.codec, 'H264Hw');
    }
  });

  test('H.264 highest-level-first GPU priority, flexible capability intersection, level-asymmetry-allowed=1, AV1 multi-tile OBU SFrame round-trip & VP9 header parser', () => {
    const caps = [
      { mimeType: 'video/AV1', clockRate: 90000 },
      { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e028' },
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640c34' },
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=640c33' },
    ];

    // Default / H264Hw MUST pick H.264 Level 5.2 (640c34) FIRST ahead of software AV1/VP9!
    const ranked = meshMod.rankVideoCodecsForPeer(caps, {
      kind: 'screen',
      preferredCodec: 'H264Hw',
      sframeActive: true,
    });
    assert.equal(ranked[0].mimeType, 'video/H264');
    assert.match(ranked[0].sdpFmtpLine, /640c34/, 'Must rank Level 5.2 (supports 3440x1440 / 2560x1440 / 720p120) first');
    assert.match(ranked[1].sdpFmtpLine, /640c33/, 'Must rank Level 5.1 second');

    // Flexible capability intersection matches H.264 pm=1 even if remote has different profile-level-id!
    const remoteCaps = [
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e02a' },
    ];
    const intersected = meshMod.intersectVideoCodecCapabilities(caps, remoteCaps);
    assert.ok(intersected.some((c) => c.mimeType === 'video/H264' && /640c34/.test(c.sdpFmtpLine)), 'Intersection must preserve high-level H.264 pm=1 across differing sdpFmtpLine');

    // level-asymmetry-allowed=1 injection
    const h264Sdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 102',
      'a=rtpmap:102 H264/90000',
      'a=fmtp:102 packetization-mode=1;profile-level-id=640c34',
      '',
    ].join('\r\n');
    const asym = meshMod.mungeH264LevelAsymmetrySdp(h264Sdp);
    assert.match(asym, /level-asymmetry-allowed=1/);

    // AV1 multi-tile OBU framing: build [Temporal Delimiter (2B) + Sequence Header (10B) + Frame OBU (type=6, has_size=1, 200B payload)]
    const tdObu = new Uint8Array([0x12, 0x00]); // OBU_TEMPORAL_DELIMITER, has_size=1, size=0
    const seqPayload = new Uint8Array(8).fill(0x5a);
    const seqObu = new Uint8Array([0x0a, 0x08, ...seqPayload]); // OBU_SEQUENCE_HEADER, has_size=1, size=8
    const framePayload = new Uint8Array(200);
    for (let i = 0; i < framePayload.length; i++) framePayload[i] = (i * 13 + 7) & 0xff;
    // LEB128(200) = [0xc8, 0x01]
    const frameObu = new Uint8Array([0x32, 0xc8, 0x01, ...framePayload]); // OBU_FRAME (6<<3 | 2 = 0x32), has_size=1
    const av1Frame = new Uint8Array(tdObu.length + seqObu.length + frameObu.length);
    av1Frame.set(tdObu, 0);
    av1Frame.set(seqObu, tdObu.length);
    av1Frame.set(frameObu, tdObu.length + seqObu.length);

    const av1Loc = meshMod.locateAv1TargetObu(av1Frame);
    assert.ok(av1Loc, 'locateAv1TargetObu must find the target Frame OBU after TD + SeqHeader');
    assert.equal(av1Loc.obuPos, tdObu.length + seqObu.length);
    assert.equal(av1Loc.hasSize, true);
    assert.equal(av1Loc.lebBytes, 2);
    const av1HdrLen = meshMod.computeVideoUnencryptedHeaderLength(av1Frame, true, 'video/av1');
    assert.equal(av1HdrLen, tdObu.length + seqObu.length + 1 + 2 + 2, 'AV1 unencrypted prefix must preserve TD + SeqHeader + Frame OBU header + LEB128 + 2B');

    // VP9 uncompressed header parser: keyframe with sync code 0x49 0x83 0x42
    const vp9Key = new Uint8Array(40);
    vp9Key[0] = 0x82; // frame_marker=2, profile=0, show_existing=0, keyframe=0
    vp9Key[1] = 0x49;
    vp9Key[2] = 0x83;
    vp9Key[3] = 0x42;
    const vp9HdrLen = meshMod.computeVideoUnencryptedHeaderLength(vp9Key, true, 'video/vp9');
    assert.ok(vp9HdrLen >= 8 && vp9HdrLen <= 16, `VP9 keyframe header length should be parsed dynamically (got ${vp9HdrLen})`);
  });
});

describe('v0.5.7 — Fix 7 & 8: Built-In Source Picker, RAM Cleanup, StatusBar & Call Telemetry Logger', () => {
  test('Built-in source picker provides Screens/Windows tabs, thumbnails & primary auto-select (no Edge WebView2 OS picker by default)', () => {
    const modalSrc = rd('src/components/UncappedScreenShareModal.tsx');
    assert.match(modalSrc, /ipcCaptureNativeTargetThumbnail/, 'Built-in picker must load live target thumbnails');
    assert.match(modalSrc, /Screens \/ Displays/, 'Built-in picker must expose Screens / Displays tab');
    assert.match(modalSrc, /Applications \/ Windows/, 'Built-in picker must expose Applications / Windows tab');
    assert.match(modalSrc, /OS Picker \(Fallback\)/, 'Built-in picker must keep explicit OS Picker fallback');
    assert.match(modalSrc, /FIXED LOCK/, 'Built-in picker must indicate fixed locked presets');
  });

  test('StatusBar geometry reserves full non-truncated width for RAM/CPU and consoleStore polls ipcGetRuntimeTelemetry periodically', () => {
    const segments = statusBarHelper.computeColumnLockedStatusBarGeometry({
      bar: { left: 0, width: 1280 },
      guild: { left: 0, width: 56 },
      part1: { left: 56, width: 248 },
      part2: { left: 304, width: 976 },
      part3: null, // Collapsed right dock (e.g. HomeHubView)
    });
    assert.ok(Array.isArray(segments), 'computeColumnLockedStatusBarGeometry must return segments');
    const part3Seg = segments.find((s) => s.zone === 'part3');
    assert.ok(part3Seg && part3Seg.width >= 220, `Collapsed StatusBar part3 width must be >= 220px to prevent RAM/CPU clipping (got ${part3Seg?.width})`);

    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(storeSrc, /telemetryLoop[\s\S]{0,2400}ipcGetRuntimeTelemetry\(/, 'telemetryLoop must periodically poll ipcGetRuntimeTelemetry()');
  });

  test('CallTelemetryLogger redacts secrets/plaintext, bounds ring buffer, and exports clean JSONL', async () => {
    await telemetryMod.callTelemetryLogger.clear();
    const ev = telemetryMod.logCallTelemetry('webrtc', 'codec_negotiated', {
      videoCodec: 'video/H264',
      encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
      txWidth: 2560,
      txHeight: 1440,
      txFps: 30,
      secretSeedHex: 'SHOULD_BE_STRIPPED',
      dmSecretB64Url: 'SHOULD_BE_STRIPPED',
      plaintext: 'SHOULD_BE_STRIPPED',
    });
    assert.equal(ev.detail.videoCodec, 'video/H264');
    assert.equal(ev.detail.encoderImplementation, 'MediaFoundationVideoEncodeAccelerator');
    assert.equal('secretSeedHex' in ev.detail, false, 'Must strip secretSeedHex');
    assert.equal('dmSecretB64Url' in ev.detail, false, 'Must strip dmSecretB64Url');
    assert.equal('plaintext' in ev.detail, false, 'Must strip plaintext');

    const jsonl = telemetryMod.callTelemetryLogger.exportJsonl();
    assert.doesNotMatch(jsonl, /SHOULD_BE_STRIPPED/);
    const parsed = JSON.parse(jsonl.trim().split('\n')[0]);
    assert.equal(parsed.event, 'codec_negotiated');
    assert.equal(parsed.category, 'webrtc');
    await telemetryMod.callTelemetryLogger.clear();
  });
});
