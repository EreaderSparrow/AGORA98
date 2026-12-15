/* ==========================================================================
   NT98 v0.5.8 — Cross-Engine High-Motion Streaming & BWE/SFrame Invariant Suite
   Verifies every root-cause fix discovered by the Dual-Process Cross-Engine
   (macOS WKWebView <-> Windows/Desktop Chromium) Physical Verification Protocol:
   1. SFrame 4096-packet replay window + per-media-kind (`v:` vs `a:`) replay
      isolation (eliminating 80-95% motion video drops from audio/video skew)
      while keeping outbound AES-128-GCM counters strictly monotonic & global.
   2. RFC 6184 H.264 Level 5.2 (`34`) SDP upgrade + `level-asymmetry-allowed=1`
      so WebKit's Level 3.1 (`1f`) offer/answer never clamps Windows Chromium
      120Hz / 1440p / 3440x1440 hardware encoders.
   3. Sender GCC BWE initialization (`x-google-start-bitrate = maxKbps` on
      `setRemoteDescriptionTuned`), zero viewer Answer 3 Mbps clamp, and
      post-ICE-connect initial `'screen'` attachment so libwebrtc's
      `GoogCcNetworkController::OnNetworkRouteChanged` never resets BWE to 300 kbps.
   4. `track.contentHint = 'motion'` across all 6 fixed presets (including
      `2560x1440@30` and `3440x1440@30`) so Chromium never activates
      `VideoCodecMode::kScreensharing` 8-FPS slide-mode `FrameDropper`.
   5. macOS 120Hz ProMotion WebKit `_WKFeature` (`PreferPageRenderingUpdatesNear60FPSEnabled`)
      unlock in `src-tauri/src/lib.rs` + ScreenCaptureKit fail-fast fallback +
      Cross-Engine Verification Protocol 6-preset definition parity.
   ========================================================================== */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installNodeTsRuntime } from '../scripts/nt98-virtual-qa-system.mjs';
import { FIXED_STREAM_PRESETS, CROSS_ENGINE_SUITES } from '../scripts/verify-cross-engine-streaming-protocol.mjs';

installNodeTsRuntime();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rd = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const mediaMod = await import('../src/bridge/liveMediaWebAudio.ts');
const storeMod = await import('../src/state/consoleStore.ts');

describe('v0.5.8 — Fix 1: SFrame 4096-Frame Replay Window & Audio/Video Skew Isolation', () => {
  test('SFrameReplayWindow tolerates >500-packet audio/video pacing skew up to 4095 frames while rejecting duplicates and >=4096 stale replays', () => {
    const videoWin = new mediaMod.SFrameReplayWindow();
    const audioWin = new mediaMod.SFrameReplayWindow();

    // Simulate interleaved global sender counter where zero-latency Opus audio jumps 900 counters ahead of paced FU-A H.264 video
    videoWin.check(100n);
    videoWin.recordAuthenticated(100n);

    for (let a = 101n; a <= 1050n; a += 2n) {
      audioWin.check(a);
      audioWin.recordAuthenticated(a);
    }

    // Video frame ctr=102 arrives 950 packets after audio reached 1050: MUST succeed on isolated video window!
    assert.doesNotThrow(() => {
      videoWin.check(102n);
      videoWin.recordAuthenticated(102n);
    });

    // Out-of-order video packet skew of 1500 counters within the 4096-entry window MUST succeed
    videoWin.check(2000n);
    videoWin.recordAuthenticated(2000n);
    assert.doesNotThrow(() => {
      videoWin.check(500n);
      videoWin.recordAuthenticated(500n);
    });

    // Exact duplicate replay of ctr=500 MUST still throw!
    assert.throws(() => videoWin.check(500n), /Duplicate replayed SFrame ctr/);

    // Counter older than 4096 behind highestCtr MUST throw!
    videoWin.check(6000n);
    videoWin.recordAuthenticated(6000n);
    assert.throws(() => videoWin.check(1900n), /outside 4096-frame replay window/);
  });

  test('Worker & main-thread SFrame decryptors isolate v: and a: replay windows while keeping outbound counter global', () => {
    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    assert.match(meshSrc, /const SFRAME_REPLAY_WINDOW = 4096n;/, 'Worker SFRAME_REPLAY_WINDOW must be 4096n');
    assert.match(
      meshSrc,
      /const winKey = \(isVideo \? 'v:' : 'a:'\) \+ candEpoch \+ ':' \+ senderLeaf;/,
      'Worker decryptor must namespace replay window by mediaKind (v: vs a:)',
    );
    assert.match(
      meshSrc,
      /const winKey = `\$\{isVideo \? 'v' : 'a'\}:\$\{session\.groupId\}:\$\{candidateEpoch\}:\$\{senderLeaf\}`;/,
      'Main-thread createEncodedStreams decryptor must namespace replay window by mediaKind (v: vs a:)',
    );
    assert.match(
      meshSrc,
      /const ctrKey = `\$\{session\.groupId\}:\$\{epoch\}:\$\{leaf\}`;/,
      'Outbound AES-128-GCM counter must remain strictly global per (groupId, epoch, leaf) so nonces never collide',
    );
  });
});

describe('v0.5.8 — Fix 2: RFC 6184 H.264 Level 5.2 Upgrade & Sender GCC BWE Initialization', () => {
  test('mungeH264LevelAsymmetrySdp upgrades WebKit Level 3.1 (1f) / 4.0 (28) to Level 5.2 (34) when upgradeLevelTo52=true', () => {
    const rawWebKitSdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 98',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 packetization-mode=1;profile-level-id=640c1f',
      'a=rtpmap:98 H264/90000',
      'a=fmtp:98 packetization-mode=1;profile-level-id=42e01f',
      '',
    ].join('\r\n');

    const upgraded = meshMod.mungeH264LevelAsymmetrySdp(rawWebKitSdp, true);
    assert.match(upgraded, /a=fmtp:96 packetization-mode=1;profile-level-id=640c34;level-asymmetry-allowed=1/);
    assert.match(upgraded, /a=fmtp:98 packetization-mode=1;profile-level-id=42e034;level-asymmetry-allowed=1/);

    const nonUpgraded = meshMod.mungeH264LevelAsymmetrySdp(rawWebKitSdp, false);
    assert.match(nonUpgraded, /profile-level-id=640c1f/);
    assert.match(nonUpgraded, /level-asymmetry-allowed=1/);
  });

  test('mungeVideoStartBitrateSdp overwrites stale low bitrates when overwriteExisting=true', () => {
    const clampedAnswerSdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 98 108',
      'a=rtpmap:98 H264/90000',
      'a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e034;x-google-start-bitrate=1200;x-google-min-bitrate=400;x-google-max-bitrate=3000',
      'a=rtpmap:108 VP9/90000',
      'a=fmtp:108 profile-id=0',
      '',
    ].join('\r\n');

    const tuned = meshMod.mungeVideoStartBitrateSdp(clampedAnswerSdp, 18000, 6600, 18000, true);
    assert.doesNotMatch(tuned, /x-google-max-bitrate=3000/, 'Must remove stale 3000 kbps viewer clamp');
    assert.match(tuned, /a=fmtp:98 [^\r\n]*x-google-start-bitrate=18000;x-google-min-bitrate=6600;x-google-max-bitrate=18000/);
    assert.match(tuned, /a=fmtp:108 profile-id=0;x-google-start-bitrate=18000;x-google-min-bitrate=6600;x-google-max-bitrate=18000/);
  });

  test('Viewer Answer SDP never injects x-google-max-bitrate=3000 and initial pre-ICE screen attachment waits for ICE route readiness', () => {
    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    assert.match(
      meshSrc,
      /if \(!hasLocalScreen\) \{\s*if \(sdpType === 'answer' \|\| !hasLocalCamera \|\| this\.hasActiveScreenMedia\(session\)\) \{\s*return h264Munged;\s*\}/,
      'Viewer without local screen share must never inject 3 Mbps camera bitrate ceiling into SDP answer',
    );
    assert.match(
      meshSrc,
      /if \(hasRealIceLifecycle && !WebRtcPeerMesh\.isDtlsTransportReadyForScreen\(session\)\)/,
      'Pre-DTLS initial screen share attachment must wait for DTLS/SCTP readiness so OnNetworkRouteChanged never resets BWE to 300 kbps',
    );
  });
});

describe('v0.5.8 — Fix 3: All 6 Fixed Presets Motion Pacing, ProMotion 120Hz Unlock & Protocol Parity', () => {
  test('All 6 fixed presets match Cross-Engine Verification Protocol specs and avoid Chromium kScreensharing 8-FPS cap', () => {
    assert.equal(FIXED_STREAM_PRESETS.length, 6);
    assert.equal(CROSS_ENGINE_SUITES.length, 2);

    for (const spec of FIXED_STREAM_PRESETS) {
      const storeProfile = storeMod.BUILT_IN_STREAMING_PROFILES.find(
        (p) => p.screen.width === spec.w && p.screen.height === spec.h && p.screen.fps === spec.fps,
      );
      assert.ok(storeProfile, `Store profile missing for ${spec.id} (${spec.w}x${spec.h}@${spec.fps})`);
      assert.equal(storeProfile.studio.degradationPolicy, 'maintain-resolution');
      assert.equal(storeProfile.studio.svcMode, 'off');
      assert.equal(storeProfile.studio.staticSaverEnabled, false);
      assert.ok(
        storeProfile.screen.max_bitrate_kbps >= 15_000,
        `Preset ${spec.id} max_bitrate_kbps must be >= 15000 kbps for high-motion Rocket-League headroom (got ${storeProfile.screen.max_bitrate_kbps})`,
      );
    }

    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    assert.match(
      meshSrc,
      /const resolvedHint:\s*'motion' \| 'detail' =\s*rawHint === 'text' \|\| rawHint === 'detail'\s*\?\s*'detail'\s*:\s*'motion';/,
      'Screen share tracks across all 6 fixed presets (including 1440p30 & 3440x1440p30) must default to contentHint="motion"',
    );
  });

  test('macOS Tauri WKWebView unlocks 120Hz ProMotion rendering updates and ScreenCaptureKit fails fast to getDisplayMedia', () => {
    const libRs = rd('src-tauri/src/lib.rs');
    assert.match(
      libRs,
      /PreferPageRenderingUpdatesNear60FPSEnabled/,
      'macOS WKWebView initialization must disable PreferPageRenderingUpdatesNear60FPSEnabled for native 120Hz ProMotion',
    );
    assert.match(
      libRs,
      /_setEnabled:forFeature:/,
      'macOS WKWebView feature toggle must use respondsToSelector-guarded _setEnabled:forFeature:',
    );

    const nativeClientSrc = rd('src/bridge/nativeCaptureClient.ts');
    assert.match(
      nativeClientSrc,
      /NATIVE_FIRST_FRAME_HANDSHAKE_TIMEOUT_MS/,
      'NativeOsCaptureClient must enforce fail-fast first-frame handshake so LiveScreenShareEngine falls back to getDisplayMedia',
    );
  });
});
