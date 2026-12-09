import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rd = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

if (typeof globalThis.localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    value: createMemoryStorage(),
    configurable: true,
    writable: true,
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'solid-js') {
      const solidClient = path.join(ROOT, 'node_modules', 'solid-js', 'dist', 'solid.js');
      if (existsSync(solidClient)) {
        return { url: pathToFileURL(solidClient).href, shortCircuit: true };
      }
    }
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(
        path.dirname(fileURLToPath(context.parentURL)),
        `${specifier}.ts`,
      );
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

describe('Phase 12 — Call Theater Overhaul, Media/WebRTC Fixes, Friend Requests, Notifications & Late-Join Sync', () => {
  test('1-5. Desktop Call Theater Mode, Popout-Only Bottom Call Bar, Uniform 5-Col User Dock, Decluttered DM Header & Per-Participant Sound Meters', () => {
    const css = rd('src/styles/win98-black.css');
    const appSrc = rd('src/App.tsx');
    const homeSrc = rd('src/components/HomeHubView.tsx');
    const stageSrc = rd('src/components/LiveVoiceScreenDeck.tsx');
    const popoutSrc = rd('src/components/PopoutShell.tsx');

    // 1. Call Theater Mode wired on both Server & DM views
    assert.match(css, /\.nt98-dock-center\.is-call-theater\s*\{[\s\S]*?flex-direction:\s*row/);
    assert.match(css, /\.nt98-dock-center\.is-call-theater\s*>\s*\.nt98-dock-stage/);
    assert.match(
      css,
      /\.nt98-dock-center\.is-call-theater\.is-chat-collapsed\s*>\s*\.nt98-dock-chat/,
    );
    assert.match(appSrc, /isCallTheater\(\)\s*\?\s*'is-call-theater'/);
    assert.match(homeSrc, /isCallTheater\(\)\s*\?\s*'is-call-theater'/);

    // 2. Stage bottom call controls bar ONLY when popped out
    assert.doesNotMatch(stageSrc, /renderCallControlsToolbar/);
    assert.match(popoutSrc, /nt98-popout-media-controls/);

    // 3. Redundant top-right [In Call] [Video] [End] removed from DM chat header when in call
    assert.match(homeSrc, /when=\{!isThisDmInCall\(\)\s*&&\s*peerAccepted\(\)\}/);
    assert.doesNotMatch(homeSrc, /<span>In Call<\/span>/);

    // 4. Uniform 5-column bottom-left hardware controls (Mic | Spk | Cam | Screen | Settings)
    assert.match(
      css,
      /\.nt98-user-dock-controls\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\);/,
    );

    // 5. Consistent per-participant sound meters (zero asymmetrical L/R stack or rx packet debug rows)
    assert.match(stageSrc, /const participantAudioPct\s*=/);
    assert.match(stageSrc, /class="nt98-participant-meter"/);
    assert.doesNotMatch(stageSrc, /nt98-vu-stack/);
    assert.doesNotMatch(stageSrc, /nt98-remote-voice-list/);
  });

  test('6-10. macOS WKWebView Video Fix, Android Stable Tile Keying & Fullscreen Pinch-Zoom, 60-120 FPS Camera & Screen Audio Sink', async () => {
    const css = rd('src/styles/win98-black.css');
    const tauriConf = rd('src-tauri/tauri.conf.json');
    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    const audioSrc = rd('src/bridge/liveMediaWebAudio.ts');
    const videoCompSrc = rd('src/components/MediaStreamVideo.tsx');
    const mobileSrc = rd('src/components/MobileAppShell.tsx');

    // 6. macOS WKWebView black-video fix: no container-type on .nt98-stage-tile + absolute inset <video> + mediastream: CSP + H.264 camera priority
    const stageTileMatch = css.match(/\.nt98-stage-tile\s*\{[^}]*\}/);
    assert.ok(stageTileMatch, '.nt98-stage-tile rule present');
    assert.doesNotMatch(stageTileMatch[0], /container-type:\s*inline-size/);
    assert.match(
      css,
      /\.nt98-stage-video-frame\s*>\s*\.nt98-stream-video\s*\{\s*position:\s*absolute;\s*inset:\s*0;/,
    );
    assert.match(tauriConf, /media-src 'self' data: blob: mediastream:/);
    assert.match(meshSrc, /kind\s*===\s*'camera'\s*\?\s*\['video\/h264'/);

    // 7. Android video flashing fix: stable string-array callVideoCardIds key in <For>
    assert.match(mobileSrc, /const callVideoCardIds\s*=\s*createMemo<string\[\]>/);
    assert.match(mobileSrc, /<For each=\{callVideoCardIds\(\)\}>/);
    assert.doesNotMatch(mobileSrc, /<For each=\{callVideoCards\(\)\}>/);

    // 8. 60-120 FPS camera & uncapped 60-240 FPS screen share constraints
    const devMod = await import('../src/bridge/deviceManager.ts');
    assert.equal(devMod.DEFAULT_DEVICE_STATE.cameraFps, 60);
    assert.equal(devMod.normalizeDeviceState({}).cameraFps, 60);
    assert.equal(devMod.normalizeDeviceState({ cameraFps: 120 }).cameraFps, 120);
    assert.equal(devMod.normalizeDeviceState({ cameraFps: 30 }).cameraFps, 30);
    assert.match(audioSrc, /applyConstraints/);

    // 9. Mobile fullscreen pinch-to-zoom, pan & 90-degree landscape rotation
    assert.match(mobileSrc, /nt98-mobile-stream-fullscreen/);
    assert.match(mobileSrc, /handleFsTouchStart/);
    assert.match(mobileSrc, /handleFsTouchMove/);
    assert.match(mobileSrc, /Rotate 90°/);

    // 10. Screen-share system audio merged into composite MediaStream & played via RemoteVoiceAudioSinks
    assert.match(videoCompSrc, /e\.kind\s*===\s*'voice'\s*\|\|\s*\(e\.kind\s*===\s*'screen'/);
    assert.match(meshSrc, /kind\s*===\s*'screen'/);
  });

  test('11-13. Notification Engine: Linked Friend <-> DM Mutes, Server/Channel Timed Presets & 100% DND / Invisible Suppression', async () => {
    const notif = await import('../src/state/notificationEngine.ts');

    // Linked 1:1 mute key between Friend (@mobile2) and pairwise DM (dm:mobile2:test1)
    const friendKey = notif.peerNotificationMuteKey('@Mobile2');
    const dmKey = notif.resolveDmOrChannelMuteKey('dm:mobile2:test1', 'test1');
    assert.equal(friendKey, 'peer:mobile2');
    assert.equal(
      dmKey,
      friendKey,
      'Friend list mute and DM chat mute must resolve to identical key',
    );

    const now = 1_780_000_000_000;
    const oneHourExpiry = notif.computeMuteExpiryMs('1h', now);
    assert.equal(oneHourExpiry, now + 3600_000);
    const fourHourExpiry = notif.computeMuteExpiryMs('4h', now);
    assert.equal(fourHourExpiry, now + 4 * 3600_000);
    assert.equal(notif.computeMuteExpiryMs('forever', now), -1);
    assert.equal(notif.computeMuteExpiryMs('off', now), 0);

    // Muted peer blocks both DM messages and incoming calls
    const mutedMap = { [friendKey]: fourHourExpiry };
    const dmDecision = notif.evaluateNotificationDecision({
      kind: 'message',
      prefs: notif.DEFAULT_NOTIFICATION_PREFS,
      presenceStatus: 'online',
      mutes: mutedMap,
      myHandle: 'test1',
      peerHandle: 'mobile2',
      channelId: 'dm:mobile2:test1',
      isTargetCurrentlyViewed: false,
      isAppBackgrounded: true,
      nowMs: now + 1000,
    });
    assert.equal(dmDecision.deliver, false);
    assert.equal(dmDecision.reason, 'peer_muted');

    // Server mute silences all channels in that server; channel mute silences specific channel
    const serverMutedMap = { [notif.serverNotificationMuteKey('srv-alpha')]: -1 };
    const srvDecision = notif.evaluateNotificationDecision({
      kind: 'message',
      prefs: notif.DEFAULT_NOTIFICATION_PREFS,
      presenceStatus: 'online',
      mutes: serverMutedMap,
      myHandle: 'test1',
      serverId: 'srv-alpha',
      channelId: 'ch-general',
      isTargetCurrentlyViewed: false,
      isAppBackgrounded: true,
      nowMs: now,
    });
    assert.equal(srvDecision.deliver, false);
    assert.equal(srvDecision.reason, 'server_muted');

    const chanMutedMap = { [notif.channelNotificationMuteKey('ch-random')]: oneHourExpiry };
    const chMutedDecision = notif.evaluateNotificationDecision({
      kind: 'message',
      prefs: notif.DEFAULT_NOTIFICATION_PREFS,
      presenceStatus: 'online',
      mutes: chanMutedMap,
      myHandle: 'test1',
      serverId: 'srv-alpha',
      channelId: 'ch-random',
      isTargetCurrentlyViewed: false,
      isAppBackgrounded: true,
      nowMs: now + 5000,
    });
    assert.equal(chMutedDecision.deliver, false);
    assert.equal(chMutedDecision.reason, 'channel_muted');

    // DND and Invisible suppress 100% of notifications, chimes, and incoming call rings
    for (const status of ['dnd', 'invisible']) {
      const suppressed = notif.evaluateNotificationDecision({
        kind: 'call',
        prefs: notif.DEFAULT_NOTIFICATION_PREFS,
        presenceStatus: status,
        mutes: {},
        myHandle: 'test1',
        peerHandle: 'alice',
        isTargetCurrentlyViewed: false,
        isAppBackgrounded: true,
        nowMs: now,
      });
      assert.equal(suppressed.deliver, false);
      assert.equal(suppressed.playSound, false);
      assert.equal(suppressed.showOsNotification, false);
    }

    // SettingsModal has 'notifications' tab and Android MainActivity exposes postNotification
    const settingsSrc = rd('src/components/SettingsModal.tsx');
    assert.match(settingsSrc, /id:\s*'notifications'/);
    const ktSrc = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(ktSrc, /fun postNotification\(/);
  });

  test('11. Store Friend Request Gate: Outgoing request stays pending_outgoing and blocks premature DMs/calls until accepted', async () => {
    const storeMod = await import('../src/state/consoleStore.ts');
    const relayClientMod = await import('../src/bridge/liveRelayClient.ts');

    const bobUri = relayClientMod.encodeFriendInviteUri({
      relayUrl: 'https://relay.agora98.workers.dev',
      handle: '@Bob_Pending_Gate',
      displayName: 'Bob Pending',
      avatarColor: '#2bd968',
      dmSecretB64Url: '0123456789abcdef0123456789abcdef0123456789A',
    });

    const addRes = await storeMod.addFriendByInviteOrHandle(bobUri);
    assert.equal(addRes.ok, true);
    assert.equal(storeMod.getFriendshipStatus('bob_pending_gate'), 'pending_outgoing');
    assert.equal(storeMod.isFriendAccepted('bob_pending_gate'), false);

    // Calling before acceptance is blocked cleanly
    await storeMod.callFriend('bob_pending_gate', false);
    assert.notEqual(storeMod.callSession().peerHandle, 'bob_pending_gate');

    // Accepting unlocks friendship immediately
    await storeMod.acceptFriendRequest('bob_pending_gate');
    assert.equal(storeMod.getFriendshipStatus('bob_pending_gate'), 'accepted');
    assert.equal(storeMod.isFriendAccepted('bob_pending_gate'), true);

    storeMod.removeFriend('bob_pending_gate');
  });

  test('14. Blind Relay &replay=1 Bounded In-RAM Encrypted Backlog Delivers Prior Ciphertext to Late Joiners with Zero Plaintext', async () => {
    const relay = createBlindRelayServer();
    const { url: relayUrl } = await relay.start(0);
    try {
      const tag = 'a9'.repeat(16);
      const ciphertextB64 = Buffer.from(
        [0xde, 0xad, 0xbe, 0xef, 0x98, 0x76, 0x54, 0x32, 0x10, 0xfe, 0xdc, 0xba],
      ).toString('base64');

      // Early member posts an encrypted application message BEFORE late joiner connects
      const postRes = await fetch(`${relayUrl}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'mls_app_msg',
          routing_tag_hex: tag,
          epoch: 1,
          sender_nonce: 'alice-leaf-nonce',
          payload_b64: ciphertextB64,
        }),
      });
      assert.equal(postRes.status, 200);

      // Late joiner subscribes with &replay=1 and receives the prior encrypted envelope immediately
      const ac = new AbortController();
      const sseRes = await fetch(
        `${relayUrl}/v1/blind/stream?tags=${tag}&exclude=late-joiner-nonce&replay=1`,
        { signal: ac.signal },
      );
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!buf.includes('"kind":"mls_app_msg"')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      ac.abort();
      assert.ok(buf.includes(ciphertextB64), 'SSE replay stream must deliver prior ciphertext');

      // Verify /v1/blind/inspect remains 100% zero-plaintext and zero-disk
      const inspectRes = await fetch(`${relayUrl}/v1/blind/inspect`);
      const inspectJson = await inspectRes.json();
      assert.equal(inspectJson.zero_plaintext_verified, true);
      assert.equal(inspectJson.disk_bytes_written, 0);
      assert.equal(inspectJson.client_ips_logged, 0);
    } finally {
      await relay.stop();
    }
  });
});
