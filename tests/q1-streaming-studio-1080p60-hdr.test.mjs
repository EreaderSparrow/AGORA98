// ============================================================================
// AGORA98 / NT98 Q1 Streaming Performance & Broadcast Studio Behavioral Suite
// ----------------------------------------------------------------------------
// Real runtime verification of Q1 Streaming Overhaul:
//   (1) RFC 3264 Offer/Answer SFrame Codec Symmetry (Mac Offer <-> Android Answer)
//   (2) W3C deviceMemory=8 Un-Butchering + Hybrid Zero-Copy 1080p60 + Native Audio-Only Tap
//   (3) Zero-Base64 Binary Frame IPC (0x4E543938) + Independent 20ms Lock-Free Audio Pump (0x4E544155)
//   (4) Broadcast & Streaming Studio Profiles, HDR10 10-bit Codec Ranking, Rate-Control SDP & Limit Ledger
// ============================================================================

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installNodeTsRuntime } from '../scripts/nt98-virtual-qa-system.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

installNodeTsRuntime();

const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const capMod = await import('../src/bridge/nativeCaptureClient.ts');
const mediaMod = await import('../src/bridge/liveMediaWebAudio.ts');
const ecoMod = await import('../src/components/ecoModeHelper.ts');
const storeMod = await import('../src/state/consoleStore.ts');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(pred, timeoutMs = 3000, msg = 'waitUntil timed out') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleep(10);
  }
  throw new Error(msg);
}

function buildBinaryFrameResponse({ statusCode, frameSeq, width, height, dirtyRatioBp, skippedStatic, captureCpuUs, rgbaBytes }) {
  const payloadLen = rgbaBytes ? rgbaBytes.byteLength : 0;
  const buf = new ArrayBuffer(32 + payloadLen);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x4e543938, true); // 'NT98'
  dv.setUint8(4, statusCode);
  dv.setUint8(5, 1); // rgba8
  dv.setUint16(6, dirtyRatioBp, true);
  dv.setBigUint64(8, BigInt(frameSeq), true);
  dv.setUint32(16, width, true);
  dv.setUint32(20, height, true);
  dv.setUint32(24, skippedStatic, true);
  dv.setUint32(28, captureCpuUs, true);
  if (rgbaBytes && payloadLen > 0) {
    new Uint8Array(buf, 32).set(rgbaBytes);
  }
  return new Uint8Array(buf);
}

function buildBinaryAudioResponse({ statusCode, channels, sampleRate, audioFrames, pcmS16LeBytes }) {
  const payloadLen = pcmS16LeBytes ? pcmS16LeBytes.byteLength : 0;
  const buf = new ArrayBuffer(16 + payloadLen);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x4e544155, true); // 'NTAU'
  dv.setUint8(4, statusCode);
  dv.setUint8(5, channels);
  dv.setUint32(8, sampleRate, true);
  dv.setUint32(12, audioFrames, true);
  if (pcmS16LeBytes && payloadLen > 0) {
    new Uint8Array(buf, 16).set(pcmS16LeBytes);
  }
  return new Uint8Array(buf);
}

describe('Q1 Streaming Performance (1080p60 -> 4K240) & Broadcast Studio Verification', () => {
  test('(1) RFC 3264 Offer/Answer SFrame codec resolution guarantees identical primaryVideoMime on Mac Offerer & Android Answerer', () => {
    const macOfferSdp = [
      'v=0',
      'o=- 1001 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=video 9 UDP/TLS/RTP/SAVPF 98 104 100 102 96',
      'a=rtpmap:98 AV1/90000',
      'a=rtpmap:104 H265/90000',
      'a=rtpmap:100 VP9/90000',
      'a=rtpmap:102 H264/90000',
      'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      'a=rtpmap:96 VP8/90000',
      '',
    ].join('\r\n');

    const androidVp8AnswerSdp = [
      'v=0',
      'o=- 2002 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 102',
      'a=rtpmap:96 VP8/90000',
      'a=rtpmap:102 H264/90000',
      'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      '',
    ].join('\r\n');

    // Mac Offerer has local=offer, remote=answer
    const macView = meshMod.resolveNegotiatedVideoCodecsFromDescriptions(
      { type: 'offer', sdp: macOfferSdp },
      { type: 'answer', sdp: androidVp8AnswerSdp },
    );
    // Android Answerer has local=answer, remote=offer
    const androidView = meshMod.resolveNegotiatedVideoCodecsFromDescriptions(
      { type: 'answer', sdp: androidVp8AnswerSdp },
      { type: 'offer', sdp: macOfferSdp },
    );

    assert.equal(macView.primaryVideoMime, 'video/vp8');
    assert.equal(androidView.primaryVideoMime, 'video/vp8');
    assert.deepEqual(macView.ptMap, androidView.ptMap);
    assert.equal(macView.ptMap[96], 'video/vp8');
    assert.equal(macView.ptMap[102], 'video/h264');
    assert.equal(macView.ptMap[104], 'video/hevc');

    // Also test H.264 answer selection symmetry
    const androidH264AnswerSdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 102 96',
      'a=rtpmap:102 H264/90000',
      'a=rtpmap:96 VP8/90000',
      '',
    ].join('\r\n');
    const macH264 = meshMod.resolveNegotiatedVideoCodecsFromDescriptions(
      { type: 'offer', sdp: macOfferSdp },
      { type: 'answer', sdp: androidH264AnswerSdp },
    );
    const androidH264 = meshMod.resolveNegotiatedVideoCodecsFromDescriptions(
      { type: 'answer', sdp: androidH264AnswerSdp },
      { type: 'offer', sdp: macOfferSdp },
    );
    assert.equal(macH264.primaryVideoMime, 'video/h264');
    assert.equal(androidH264.primaryVideoMime, 'video/h264');
  });

  test('(2) W3C deviceMemory=8 never silently clamps 1080p60/4K, and ScreenShareEngine Hybrid Auto pairs zero-copy 1080p60 getDisplayMedia with native audio-only loopback', async () => {
    const prevNav = globalThis.navigator;
    const prevWin = globalThis.window;
    const prevTauri = globalThis.__TAURI_INTERNALS__;
    const prevAudioCtx = globalThis.AudioContext;
    const prevMediaStream = globalThis.MediaStream;

    class FakeMediaStream {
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
        this._tracks.push(t);
      }
    }

    class FakeAudioContext {
      constructor() {
        this.sampleRate = 48000;
        this.state = 'running';
        this.destination = {};
      }
      createGain() {
        return {
          gain: { value: 0 },
          connect() {},
          disconnect() {},
        };
      }
      createScriptProcessor() {
        return {
          onaudioprocess: null,
          connect() {},
          disconnect() {},
        };
      }
      createMediaStreamDestination() {
        return {
          stream: new FakeMediaStream([
            {
              id: 'native-coreaudio-tap-track',
              kind: 'audio',
              enabled: true,
              readyState: 'live',
              stop() {},
            },
          ]),
        };
      }
      async resume() {}
      async close() {}
    }

    let capturedDisplayConstraints = null;
    let startedNativeRequests = [];
    let stoppedSessions = [];
    let engine = null;

    try {
      ecoMod.setEcoModePref('auto');
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: {
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15',
          deviceMemory: 8, // W3C maximum reported on 16GB/32GB/64GB/128GB machines!
          hardwareConcurrency: 12,
          mediaDevices: {
            getDisplayMedia: async (constraints) => {
              capturedDisplayConstraints = constraints;
              // Simulate macOS WKWebView returning zero-copy GPU 1080p60 video WITHOUT audio track
              return new FakeMediaStream([
                {
                  id: 'sckit-iosurface-1080p60',
                  kind: 'video',
                  enabled: true,
                  readyState: 'live',
                  contentHint: '',
                  applyConstraints: async () => {},
                  getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }),
                  addEventListener() {},
                  stop() {},
                },
              ]);
            },
          },
        },
      });

      assert.equal(
        ecoMod.isEcoModeActive(),
        false,
        'W3C navigator.deviceMemory=8 must NEVER falsely trigger Eco Low-RAM mode on modern 8-128GB hardware',
      );
      assert.equal(meshMod.isEcoLowRamEnvironment(), false);

      globalThis.MediaStream = FakeMediaStream;
      globalThis.AudioContext = FakeAudioContext;
      globalThis.__TAURI_INTERNALS__ = {
        invoke: async (cmd, args) => {
          if (cmd === 'start_native_capture_session') {
            startedNativeRequests.push(args.config);
            return {
              ok: true,
              status: 'active',
              session_id: 'hybrid-audio-tap-1',
              actual_width: 0,
              actual_height: 0,
              target_fps: 60,
              audio_active: true,
              audio_sample_rate: 48000,
              audio_channels: 2,
              backend: 'ScreenCaptureKit+CoreAudio-Tap-Only',
            };
          }
          if (cmd === 'poll_native_audio_packet_bin') {
            return buildBinaryAudioResponse({
              statusCode: 1,
              channels: 2,
              sampleRate: 48000,
              audioFrames: 0,
              pcmS16LeBytes: null,
            });
          }
          if (cmd === 'stop_native_capture_session') {
            stoppedSessions.push(args.sessionId);
            return true;
          }
          return null;
        },
      };
      globalThis.window = { __TAURI_INTERNALS__: globalThis.__TAURI_INTERNALS__ };

      engine = new mediaMod.ScreenShareEngine({
        onFrame() {},
        onStats() {},
        onEnded() {},
      });
      const res = await engine.start({
        width: 1920,
        height: 1080,
        fps: 60,
        bitrateKbps: 15_000,
        shareSystemAudio: true,
        hdrMode: 'hdr10',
        colorGamut: 'rec2020',
        contentHint: 'motion',
      });

      assert.ok(res && res.stream, 'Hybrid ScreenShareEngine must return active stream');
      assert.equal(res.stream.getVideoTracks().length, 1, 'must carry zero-copy GPU 1080p60 video track');
      assert.equal(res.stream.getAudioTracks().length, 1, 'must splice isolated native CoreAudio loopback track');
      assert.ok(capturedDisplayConstraints && typeof capturedDisplayConstraints.video === 'object');
      assert.equal(capturedDisplayConstraints.video.width.ideal, 1920, 'must NOT clamp 1080p down to 1280');
      assert.equal(capturedDisplayConstraints.video.height.ideal, 1080, 'must NOT clamp 1080p down to 720');
      assert.equal(capturedDisplayConstraints.video.frameRate.ideal, 60, 'must NOT clamp 60fps down to 30fps');
      assert.deepEqual(capturedDisplayConstraints.video.colorSpace, { ideal: 'rec2020' });
      assert.equal(startedNativeRequests.length, 1);
      assert.equal(
        startedNativeRequests[0].captureVideo,
        false,
        'Hybrid native companion session must disable CPU RGBA polling (captureVideo: false)',
      );

      engine.stop();
      await waitUntil(() => stoppedSessions.includes('hybrid-audio-tap-1'), 1000);
    } finally {
      engine?.stop();
      if (prevNav === undefined) delete globalThis.navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: prevNav });
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevTauri === undefined) delete globalThis.__TAURI_INTERNALS__;
      else globalThis.__TAURI_INTERNALS__ = prevTauri;
      if (prevAudioCtx === undefined) delete globalThis.AudioContext;
      else globalThis.AudioContext = prevAudioCtx;
      if (prevMediaStream === undefined) delete globalThis.MediaStream;
      else globalThis.MediaStream = prevMediaStream;
    }
  });

  test('(3) NativeOsCaptureClient zero-Base64 binary frame IPC (0x4E543938) & independent 20ms audio pump (0x4E544155) sustain 60fps + continuous audio with 1 allocation', async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevTauri = globalThis.__TAURI_INTERNALS__;
    const prevMediaStream = globalThis.MediaStream;
    const prevImageData = globalThis.ImageData;
    const prevAudioCtx = globalThis.AudioContext;

    const W_PX = 64;
    const H_PX = 36;
    const rgbaFrame = new Uint8Array(W_PX * H_PX * 4);
    for (let i = 0; i < rgbaFrame.length; i += 4) {
      rgbaFrame[i] = 24;
      rgbaFrame[i + 1] = 200;
      rgbaFrame[i + 2] = 120;
      rgbaFrame[i + 3] = 255;
    }

    // 20ms stereo 48kHz s16le = 960 frames * 2 channels * 2 bytes = 3840 bytes
    const AUDIO_FRAMES = 960;
    const pcmBytes = new Uint8Array(AUDIO_FRAMES * 4);
    const pcmDv = new DataView(pcmBytes.buffer);
    for (let f = 0; f < AUDIO_FRAMES; f++) {
      const sample = Math.round(Math.sin((f / 48) * Math.PI * 2) * 14000);
      pcmDv.setInt16(f * 4, sample, true);
      pcmDv.setInt16(f * 4 + 2, -sample, true);
    }

    let imageDataAllocs = 0;
    let putImageDataCalls = 0;
    let requestFrameCalls = 0;
    let audioPumpPolls = 0;
    let audioCallbackScriptNode = null;

    class FakeImageData {
      constructor(a, b, c) {
        imageDataAllocs += 1;
        if (typeof a === 'number') {
          this.width = a;
          this.height = b;
          this.data = new Uint8ClampedArray(a * b * 4);
        } else {
          this.data = a;
          this.width = b;
          this.height = c;
        }
      }
    }
    class FakeMediaStream {
      constructor(tracks = []) {
        this.id = 'bin-native-stream';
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
    }
    class FakeAudioContext {
      constructor() {
        this.sampleRate = 48000;
        this.state = 'running';
        this.destination = {};
      }
      createGain() {
        return {
          gain: { value: 0 },
          connect() {},
          disconnect() {},
        };
      }
      createScriptProcessor() {
        const node = {
          onaudioprocess: null,
          connect() {},
          disconnect() {},
        };
        audioCallbackScriptNode = node;
        return node;
      }
      createMediaStreamDestination() {
        return {
          stream: new FakeMediaStream([{ id: 'aud-1', kind: 'audio', stop() {} }]),
        };
      }
      async resume() {}
      async close() {}
    }

    let seq = 0;
    const fakeVideoTrack = {
      id: 'vid-1',
      kind: 'video',
      requestFrame() {
        requestFrameCalls += 1;
      },
      stop() {},
    };

    try {
      globalThis.ImageData = FakeImageData;
      globalThis.MediaStream = FakeMediaStream;
      globalThis.AudioContext = FakeAudioContext;
      globalThis.document = {
        hidden: false,
        createElement(tag) {
          if (tag === 'canvas') {
            return {
              width: W_PX,
              height: H_PX,
              getContext: () => ({
                putImageData() {
                  putImageDataCalls += 1;
                },
              }),
              captureStream: () => new FakeMediaStream([fakeVideoTrack]),
            };
          }
          return {};
        },
        addEventListener() {},
        removeEventListener() {},
      };

      globalThis.__TAURI_INTERNALS__ = {
        invoke: async (cmd) => {
          if (cmd === 'start_native_capture_session') {
            return {
              ok: true,
              status: 'active',
              session_id: 'bin-sess-60fps',
              actual_width: W_PX,
              actual_height: H_PX,
              target_fps: 60,
              audio_active: true,
              audio_sample_rate: 48000,
              audio_channels: 2,
              backend: 'ScreenCaptureKit-QuartzScaled',
            };
          }
          if (cmd === 'poll_native_capture_frame_bin') {
            seq += 1;
            return buildBinaryFrameResponse({
              statusCode: 3, // 3 = 'frame'
              frameSeq: seq,
              width: W_PX,
              height: H_PX,
              dirtyRatioBp: 3200,
              skippedStatic: 0,
              captureCpuUs: 180,
              rgbaBytes: rgbaFrame,
            });
          }
          if (cmd === 'poll_native_audio_packet_bin') {
            audioPumpPolls += 1;
            return buildBinaryAudioResponse({
              statusCode: 2,
              channels: 2,
              sampleRate: 48000,
              audioFrames: AUDIO_FRAMES,
              pcmS16LeBytes: pcmBytes,
            });
          }
          if (cmd === 'stop_native_capture_session') {
            return true;
          }
          throw new Error(`Unexpected legacy Base64 IPC call: ${cmd}`);
        },
      };
      globalThis.window = { __TAURI_INTERNALS__: globalThis.__TAURI_INTERNALS__ };

      const client = new capMod.NativeOsCaptureClient();
      try {
        const started = await client.start({
          targetId: 'window:777',
          width: W_PX,
          height: H_PX,
          fps: 60,
          captureAudio: true,
          captureVideo: true,
        });

        assert.ok(started && started.hasAudioTrack === true);
        await waitUntil(() => requestFrameCalls >= 3 && audioPumpPolls >= 3, 1500);

        // Drain audio ring via ScriptProcessor callback and verify non-silent stereo signal
        assert.ok(audioCallbackScriptNode && typeof audioCallbackScriptNode.onaudioprocess === 'function');
        const outL = new Float32Array(512);
        const outR = new Float32Array(512);
        audioCallbackScriptNode.onaudioprocess({
          outputBuffer: {
            numberOfChannels: 2,
            getChannelData: (ch) => (ch === 0 ? outL : outR),
          },
        });
        const peakL = outL.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        const peakR = outR.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        assert.ok(peakL > 0.2 && peakR > 0.2, `expected live stereo PCM signal, got peakL=${peakL} peakR=${peakR}`);

        assert.equal(imageDataAllocs, 1, 'zero-Base64 binary frame loop must allocate ImageData exactly once');
        assert.equal(client.getTelemetry().scratchBufferAllocations, 1);
        assert.ok(putImageDataCalls >= 3);
      } finally {
        await client.stop();
      }
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevTauri === undefined) delete globalThis.__TAURI_INTERNALS__;
      else globalThis.__TAURI_INTERNALS__ = prevTauri;
      if (prevMediaStream === undefined) delete globalThis.MediaStream;
      else globalThis.MediaStream = prevMediaStream;
      if (prevImageData === undefined) delete globalThis.ImageData;
      else globalThis.ImageData = prevImageData;
      if (prevAudioCtx === undefined) delete globalThis.AudioContext;
      else globalThis.AudioContext = prevAudioCtx;
    }
  });

  test('(4) Streaming Studio 6 fixed locked presets, HDR10 10-bit codec ranking, CBR/VBR SDP munging, Limit Impact Ledger & MASTER.md static invariants', () => {
    // Default Baseline: 1080p 60fps locked, Legacy 720p30 cap OFF by default, exact 6 fixed presets!
    assert.equal(storeMod.DEFAULT_STREAMING_STUDIO_PREFS.ecoDownscaleCapEnabled, false);
    assert.equal(storeMod.BUILT_IN_STREAMING_PROFILES.length, 6);

    const expectedFixed = [
      [1280, 720, 120],
      [1680, 720, 120],
      [1920, 1080, 60],
      [2560, 1080, 60],
      [2560, 1440, 30],
      [3440, 1440, 30],
    ];
    for (const [w, h, fps] of expectedFixed) {
      assert.ok(
        storeMod.BUILT_IN_STREAMING_PROFILES.some(
          (p) => p.screen.width === w && p.screen.height === h && p.screen.fps === fps,
        ),
        `Built-in streaming profiles must include exact fixed preset ${w}x${h}@${fps}`,
      );
    }

    // Apply 1080p60 fixed preset
    const p1080 = storeMod.BUILT_IN_STREAMING_PROFILES.find(
      (p) => p.screen.width === 1920 && p.screen.height === 1080 && p.screen.fps === 60,
    );
    assert.ok(p1080);
    storeMod.applyStreamingStudioPreset(p1080.id);
    let cfg = storeMod.screenShareConfig();
    let prefs = storeMod.streamingStudioPrefs();
    assert.equal(cfg.width, 1920);
    assert.equal(cfg.height, 1080);
    assert.equal(cfg.fps, 60);
    assert.equal(cfg.codec, 'H264Hw');
    assert.equal(prefs.degradationPolicy, 'maintain-resolution');
    assert.equal(prefs.ecoDownscaleCapEnabled, false);

    const impact1080 = storeMod.computeStreamingLimitImpact(cfg, prefs);
    assert.ok(impact1080.effectiveTargetMbps >= 5, `expected >= 5 Mbps for 1080p60, got ${impact1080.effectiveTargetMbps}`);
    assert.ok(impact1080.estimatedGbPerHour > 1.5);
    assert.ok(impact1080.recommendedIspUploadMbps > impact1080.effectivePeakMbps);
    assert.equal(impact1080.ecoCapWarning, null);

    // Apply 3440x1440@30 fixed ultrawide preset
    const pUwqhd = storeMod.BUILT_IN_STREAMING_PROFILES.find(
      (p) => p.screen.width === 3440 && p.screen.height === 1440 && p.screen.fps === 30,
    );
    assert.ok(pUwqhd);
    storeMod.applyStreamingStudioPreset(pUwqhd.id);
    cfg = storeMod.screenShareConfig();
    prefs = storeMod.streamingStudioPrefs();
    assert.equal(cfg.width, 3440);
    assert.equal(cfg.height, 1440);
    assert.equal(cfg.fps, 30);

    // Test Hard Upload Cap clamping
    const starvedImpact = storeMod.computeStreamingLimitImpact(cfg, {
      ...prefs,
      hdrMode: 'hdr10',
      bitDepth: 10,
      hardUploadCapMbps: 4,
    });
    assert.equal(starvedImpact.clampedByHardUploadCap, true);
    assert.ok(starvedImpact.effectivePeakMbps <= 4.1);
    assert.equal(starvedImpact.hdr10Ready, false);
    assert.ok(starvedImpact.hdrEntailmentNote && starvedImpact.hdrEntailmentNote.length > 15);

    // Test Custom Preset Save & Delete round-trip
    const saved = storeMod.saveCustomStreamingPreset('CEO 1440p30 UW Rig');
    assert.ok(saved && saved.name === 'CEO 1440p30 UW Rig');
    assert.ok(storeMod.streamingStudioPrefs().customPresets.some((p) => p.id === saved.id));
    storeMod.deleteCustomStreamingPreset(saved.id);
    assert.ok(!storeMod.streamingStudioPrefs().customPresets.some((p) => p.id === saved.id));

    // Restore default 1080p60
    storeMod.applyStreamingStudioPreset(p1080.id);

    // Verify HDR 10-bit codec capability ranking prioritizes profile-id=2 (10-bit) over profile-id=0 (8-bit)
    const sampleCaps = [
      { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
      { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=2' },
      { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
    ];
    const rankedHdr = meshMod.rankVideoCodecsForPeer(sampleCaps, {
      kind: 'screen',
      preferredCodec: 'Vp9Hw',
      sframeActive: true,
      hdr10BitPreferred: true,
    });
    assert.equal(rankedHdr[0].sdpFmtpLine, 'profile-id=2', 'HDR10 mode must rank 10-bit VP9 profile-id=2 ahead of 8-bit profile-id=0');

    // Verify Strict CBR SDP bitrate munging locks min/start/max together
    const baseVideoSdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=rtpmap:96 VP8/90000',
      '',
    ].join('\r\n');
    const cbrSdp = meshMod.mungeVideoStartBitrateSdp(baseVideoSdp, 15_000, 15_000, 15_000);
    assert.match(cbrSdp, /x-google-start-bitrate=15000/);
    assert.match(cbrSdp, /x-google-min-bitrate=15000/);
    assert.match(cbrSdp, /x-google-max-bitrate=15000/);

    // Static MASTER.md invariant check across all Q1 Streaming Studio UI components
    for (const relPath of [
      'src/components/StreamingStudioPanel.tsx',
      'src/components/UncappedScreenShareModal.tsx',
      'src/components/MediaStreamVideo.tsx',
    ]) {
      const src = readFileSync(path.join(ROOT, relPath), 'utf8');
      assert.doesNotMatch(src, /backdrop-filter\s*:/i, `${relPath} must contain zero backdrop-filter`);
      assert.doesNotMatch(src, /border-radius\s*:\s*[1-9]/i, `${relPath} must keep strict 0px border-radius`);
      assert.doesNotMatch(src, /[\u{1F300}-\u{1FAFF}]/u, `${relPath} must contain zero OS emojis`);
    }
  });
});
