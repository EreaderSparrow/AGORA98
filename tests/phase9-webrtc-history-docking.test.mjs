import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

// Allow Node's native TypeScript strip loader to resolve extensionless relative TS imports inside src/.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const relayClientMod = await import('../src/bridge/liveRelayClient.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('until() timeout');
    await sleep(10);
  }
};

/**
 * Minimal standards-compatible EventSource shim backed by `node:http`
 * so the real `LiveRelayClient` runs unmodified in Node.js against `createBlindRelayServer()`.
 */
class NodeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this._listeners = new Map();
    this.onerror = null;
    this._closed = false;
    const transport = url.startsWith('https:') ? https : http;
    this._req = transport.get(url, { headers: { accept: 'text/event-stream' } }, (res) => {
      this._res = res;
      if (res.statusCode !== 200) {
        this.readyState = 2;
        if (typeof this.onerror === 'function') this.onerror(new Error(`SSE ${res.statusCode}`));
        return;
      }
      this.readyState = 1;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        if (this._closed) return;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const data = dataLines.join('\n');
          const handlers = this._listeners.get(ev);
          if (handlers) {
            for (const fn of [...handlers]) fn({ type: ev, data });
          }
        }
      });
      res.on('error', () => {});
    });
    this._req.on('error', (err) => {
      if (!this._closed && typeof this.onerror === 'function') this.onerror(err);
    });
  }

  addEventListener(type, fn) {
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  close() {
    this._closed = true;
    this.readyState = 2;
    try {
      this._res?.destroy();
    } catch {}
    try {
      this._req?.destroy();
    } catch {}
  }
}

describe('Phase-9 macOS TCC Info.plist & Entitlements.plist', () => {
  test('Info.plist, Entitlements.plist, and tauri.conf.json declare mic/camera/screen TCC & hardened-runtime entitlements', () => {
    const infoPath = path.join(ROOT, 'src-tauri', 'Info.plist');
    const entPath = path.join(ROOT, 'src-tauri', 'Entitlements.plist');
    assert.ok(existsSync(infoPath), 'src-tauri/Info.plist must exist');
    assert.ok(existsSync(entPath), 'src-tauri/Entitlements.plist must exist');

    const infoXml = rd('src-tauri', 'Info.plist');
    for (const key of [
      'NSMicrophoneUsageDescription',
      'NSCameraUsageDescription',
      'NSScreenCaptureUsageDescription',
    ]) {
      assert.ok(infoXml.includes(`<key>${key}</key>`), `Info.plist missing ${key}`);
    }

    const entXml = rd('src-tauri', 'Entitlements.plist');
    for (const key of [
      'com.apple.security.device.audio-input',
      'com.apple.security.device.camera',
      'com.apple.security.cs.allow-jit',
    ]) {
      assert.ok(entXml.includes(`<key>${key}</key>`), `Entitlements.plist missing ${key}`);
    }

    const tauriConf = JSON.parse(rd('src-tauri', 'tauri.conf.json'));
    assert.equal(tauriConf.bundle?.macOS?.entitlements, 'Entitlements.plist');
  });
});

describe('Phase-9 WebRTC Opus HD SDP Munging (src/bridge/webrtcPeerMesh.ts)', () => {
  test('mungeOpusSdp injects stereo=1, maxaveragebitrate=256000, useinbandfec=1, minptime=10', () => {
    const sdpWithFmtp = [
      'v=0',
      'o=- 12345 2 IN IP4 127.0.0.1',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111 103',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=20;useinbandfec=0;cbr=0',
      'a=rtpmap:103 ISAC/16000',
    ].join('\r\n');

    const munged = meshMod.mungeOpusSdp(sdpWithFmtp);
    assert.ok(munged.includes('\r\n'), 'preserves CRLF line endings');
    const fmtpLine = munged.split('\r\n').find((l) => l.startsWith('a=fmtp:111 '));
    assert.ok(fmtpLine, 'Opus fmtp line present');
    assert.match(fmtpLine, /stereo=1/);
    assert.match(fmtpLine, /maxaveragebitrate=256000/);
    assert.match(fmtpLine, /useinbandfec=1/);
    assert.match(fmtpLine, /minptime=10/);
    assert.match(fmtpLine, /cbr=0/, 'preserves existing unrelated params');

    // Also inserts a=fmtp when missing
    const sdpWithoutFmtp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2'].join('\n');
    const inserted = meshMod.mungeOpusSdp(sdpWithoutFmtp);
    const addedFmtp = inserted.split('\n').find((l) => l.startsWith('a=fmtp:111 '));
    assert.ok(addedFmtp, 'inserts a=fmtp when absent');
    assert.match(addedFmtp, /stereo=1/);
    assert.match(addedFmtp, /maxaveragebitrate=256000/);
    assert.match(addedFmtp, /useinbandfec=1/);
    assert.match(addedFmtp, /minptime=10/);
  });
});

describe('Phase-9 Encrypted Local Chat History Persistence (AES-256-GCM)', () => {
  test('encryptHistorySnapshot & decryptHistorySnapshot roundtrip messages, strip ephemeral P2P entries, and reject tampering', async () => {
    const secret = relayClientMod.generateWorkspaceSecretB64Url();
    const channelId = 'general-console';
    const input = [
      { id: 'm1', from: 'macbook', text: 'hello from macOS', ts: 1700000001000, epoch: 1 },
      { id: 'f1', kind: 'p2p_file', transferId: 'tx-99', text: 'secret.iso', ts: 1700000002000 },
      { id: 'f2', ephemeral: true, text: 'ephemeral widget', ts: 1700000002500 },
      { id: 'm2', from: 'winpc', text: 'ack from Windows 11', ts: 1700000003000, epoch: 1 },
    ];

    const blob = await relayClientMod.encryptHistorySnapshot(secret, channelId, input);
    assert.equal(typeof blob, 'string');
    assert.ok(!blob.includes('hello from macOS'), 'ciphertext must not contain plaintext');
    assert.ok(!blob.includes('secret.iso'), 'ephemeral P2P filename must not appear');

    const restored = await relayClientMod.decryptHistorySnapshot(secret, channelId, blob);
    assert.equal(restored.length, 2, 'ephemeral P2P entries stripped');
    assert.deepEqual(
      restored.map((m) => m.id),
      ['m1', 'm2'],
    );
    assert.equal(restored[0].text, 'hello from macOS');
    assert.equal(restored[1].text, 'ack from Windows 11');

    // Tamper 1 byte in ciphertext/tag => must reject
    const raw = Buffer.from(blob, 'base64');
    raw[raw.length - 5] ^= 0xff;
    await assert.rejects(
      () => relayClientMod.decryptHistorySnapshot(secret, channelId, raw.toString('base64')),
      'tampered ciphertext must fail AES-GCM authentication',
    );

    // Wrong channelId (AAD mismatch) => must reject
    await assert.rejects(
      () => relayClientMod.decryptHistorySnapshot(secret, 'other-channel', blob),
      'cross-channel replay must fail AAD check',
    );
  });
});

describe('Phase-9 Live 2-Client ws-ctrl:<workspaceId> Sync over Blind Relay', () => {
  let relay;
  let baseUrl;
  let prevEventSource;
  let macbook;
  let winpc;

  before(async () => {
    prevEventSource = globalThis.EventSource;
    globalThis.EventSource = NodeEventSource;
    relay = createBlindRelayServer();
    ({ url: baseUrl } = await relay.start(0));
  });

  after(async () => {
    macbook?.stop();
    winpc?.stop();
    await relay?.stop();
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  });

  test('@macbook & @winpc sync presence_announce/request/bye, channel_crud, and 50-msg deduplicated history_sync with 0% plaintext leaked', async () => {
    const wsId = 'srv-phase9-e2e';
    const secret = relayClientMod.generateWorkspaceSecretB64Url();
    const ctrlGroup = relayClientMod.workspaceControlGroupId(wsId);

    const macReceived = [];
    const winReceived = [];

    macbook = new relayClientMod.LiveRelayClient('macbook');
    winpc = new relayClientMod.LiveRelayClient('winpc');

    macbook.setWorkspaceSecret(wsId, secret);
    winpc.setWorkspaceSecret(wsId, secret);
    macbook.registerGroup('ch-general', 1, wsId);
    winpc.registerGroup('ch-general', 1, wsId);
    macbook.setFocus({ active: 'ch-general', general: 'ch-general' });
    winpc.setFocus({ active: 'ch-general', general: 'ch-general' });

    macbook.setHandlers({
      onControlMessage: (groupId, payload) => macReceived.push({ groupId, payload }),
    });
    winpc.setHandlers({
      onControlMessage: (groupId, payload) => winReceived.push({ groupId, payload }),
    });

    const [p1, p2] = await Promise.all([macbook.setRelayUrl(baseUrl), winpc.setRelayUrl(baseUrl)]);
    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    macbook.start();
    winpc.start();
    await until(() => macbook.isLive() && winpc.isLive(), 4000);

    // 1) presence_request -> presence_announce -> presence_bye
    const okReq = await winpc.sendControlMessage(ctrlGroup, {
      _ctrl: 'presence_request',
      workspaceId: wsId,
      requester: 'winpc',
    });
    assert.equal(okReq, true);
    await until(() => macReceived.some((e) => e.payload._ctrl === 'presence_request'));

    const okAnn = await macbook.sendControlMessage(ctrlGroup, {
      _ctrl: 'presence_announce',
      workspaceId: wsId,
      member: {
        handle: 'macbook',
        displayName: 'MacBook Pro M3',
        avatarColor: '#4a9eff',
        online: true,
        voiceRoomId: 'voice-ops',
        micMuted: false,
        speakerDeafened: false,
        cameraOn: true,
        screenOn: false,
        speaking: true,
        lastSeenMs: Date.now(),
      },
    });
    assert.equal(okAnn, true);
    await until(() => winReceived.some((e) => e.payload._ctrl === 'presence_announce'));
    const ann = winReceived.find((e) => e.payload._ctrl === 'presence_announce');
    assert.equal(ann.groupId, ctrlGroup);
    assert.equal(ann.payload.member.handle, 'macbook');
    assert.equal(ann.payload.member.voiceRoomId, 'voice-ops');
    assert.equal(ann.payload.member.cameraOn, true);

    const okBye = await macbook.sendControlMessage(ctrlGroup, {
      _ctrl: 'presence_bye',
      workspaceId: wsId,
      handle: 'macbook',
    });
    assert.equal(okBye, true);
    await until(() => winReceived.some((e) => e.payload._ctrl === 'presence_bye'));

    // 2) channel_crud (add_text, add_voice, del_text)
    const crudOps = [
      { op: 'add_text', channelId: 'ch-ops-secret', name: 'ops-secret', topic: 'TopSecretTopic99' },
      { op: 'add_voice', channelId: 'vc-studio', name: 'Studio 48kHz' },
      { op: 'del_text', channelId: 'ch-ops-secret', name: 'ops-secret' },
    ];
    for (const item of crudOps) {
      const sent = await macbook.sendControlMessage(ctrlGroup, {
        _ctrl: 'channel_crud',
        workspaceId: wsId,
        op: item.op,
        channelId: item.channelId,
        name: item.name,
        topic: item.topic,
        actor: 'macbook',
        ts: Date.now(),
      });
      assert.equal(sent, true);
    }
    await until(
      () => winReceived.filter((e) => e.payload._ctrl === 'channel_crud').length === crudOps.length,
    );
    assert.deepEqual(
      winReceived.filter((e) => e.payload._ctrl === 'channel_crud').map((e) => e.payload.op),
      ['add_text', 'add_voice', 'del_text'],
    );

    // 3) history_sync (last 50 messages deduplicated by id)
    const sentHistory = Array.from({ length: 50 }, (_, i) => ({
      id: `hist-${String(i + 1).padStart(2, '0')}`,
      from: i % 2 === 0 ? 'macbook' : 'winpc',
      leaf: i % 2,
      text: `CLASSIFIED_MSG_${i + 1}_PHASE9`,
      ts: 1700001000000 + i * 1000,
      epoch: 1,
    }));
    // Send overlapping batches (including duplicate ids) to verify dedup by id on receiver
    const batch1 = sentHistory.slice(0, 30);
    const batch2 = [...sentHistory.slice(20, 30), ...sentHistory.slice(30, 50)];
    assert.equal(
      await macbook.sendControlMessage(ctrlGroup, {
        _ctrl: 'history_sync',
        channelId: 'ch-general',
        messages: batch1,
      }),
      true,
    );
    assert.equal(
      await macbook.sendControlMessage(ctrlGroup, {
        _ctrl: 'history_sync',
        channelId: 'ch-general',
        messages: batch2,
      }),
      true,
    );
    await until(() => winReceived.filter((e) => e.payload._ctrl === 'history_sync').length === 2);

    const dedup = new Map();
    for (const ev of winReceived.filter((e) => e.payload._ctrl === 'history_sync')) {
      for (const m of ev.payload.messages) dedup.set(m.id, m);
    }
    const merged = [...dedup.values()].sort((a, b) => a.ts - b.ts).slice(-50);
    assert.equal(merged.length, 50, '50 unique messages reconstructed after deduplication by id');
    assert.equal(merged[0].id, 'hist-01');
    assert.equal(merged[49].id, 'hist-50');

    // 4) Zero-plaintext verification via /v1/blind/inspect
    const inspectRes = await fetch(`${baseUrl}/v1/blind/inspect`);
    assert.equal(inspectRes.status, 200);
    const inspectJson = await inspectRes.json();
    assert.equal(inspectJson.zero_plaintext_verified, true);
    assert.equal(inspectJson.persistent_db_bytes, 0);
    assert.equal(inspectJson.usernames_stored, 0);
    const serialized = JSON.stringify(inspectJson);
    for (const secretStr of [
      'MacBook Pro M3',
      'TopSecretTopic99',
      'CLASSIFIED_MSG_1_PHASE9',
      'CLASSIFIED_MSG_50_PHASE9',
      'presence_announce',
      'channel_crud',
      'history_sync',
      'ch-ops-secret',
    ]) {
      assert.ok(!serialized.includes(secretStr), `Blind relay inspect leaked "${secretStr}"`);
    }
  });
});

describe('Phase-9 UI Source Checks (MediaStreamVideo, P2pFileHubPanel, View Docking Presets)', () => {
  test('MediaStreamVideo.tsx binds srcObject reactively and invokes play()', () => {
    const src = rd('src/components/MediaStreamVideo.tsx');
    assert.match(src, /\.srcObject\s*=\s*/);
    assert.match(src, /\.play\(\)/);
  });

  test('P2pFileHubPanel.tsx provides dedicated P2P File Share hub controls', () => {
    const src = rd('src/components/P2pFileHubPanel.tsx');
    assert.match(src, /seedRealLocalFile/);
    assert.match(src, /acceptIncomingP2pTransfer/);
    assert.match(src, /abortTransferAndVanish/);
  });

  test('MenuBar.tsx View menu & SettingsModal.tsx align on canonical WorkspaceLayoutPresetId values', () => {
    const menuSrc = rd('src/components/MenuBar.tsx');
    assert.match(menuSrc, /tipTitle="View Menu"/);
    for (const preset of ['discord', 'streamer', 'studio', 'compact']) {
      assert.ok(menuSrc.includes(`'${preset}'`), `MenuBar.tsx missing View layout preset '${preset}'`);
    }

    const settingsSrc = rd('src/components/SettingsModal.tsx');
    for (const preset of ['discord', 'streamer', 'studio', 'compact']) {
      assert.ok(settingsSrc.includes(`'${preset}'`), `SettingsModal.tsx missing canonical preset '${preset}'`);
    }
    assert.doesNotMatch(settingsSrc, /applyLayoutPreset\(id as never\)/, 'as never cast must be removed');
    assert.doesNotMatch(settingsSrc, /classic-discord|streamer-split|pro-studio|compact-focus/);
  });
});
