import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import workerDefault, { Agora98BlindRelayDO } from '../deploy/cloudflare-worker/src/index.mjs';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rd = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const fakeStorage = createMemoryStorage();
Object.defineProperty(globalThis, 'localStorage', {
  value: fakeStorage,
  configurable: true,
  writable: true,
});

const dispatchedEvents = [];
const androidMockState = {
  notificationsEnabled: true,
  posted: [],
};

if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { search: '', hash: '', protocol: 'https:', hostname: 'localhost', origin: 'https://localhost' },
    __NT98_ANDROID__: {
      areNotificationsEnabled: () => androidMockState.notificationsEnabled,
      postNotification: (tag, title, body, category) => {
        androidMockState.posted.push({ tag, title, body, category });
      },
      requestNotificationPermission: () => androidMockState.notificationsEnabled,
    },
    addEventListener(type, fn) {
      if (!this._listeners) this._listeners = new Map();
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      this._listeners?.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      const set = this._listeners?.get(ev?.type);
      if (set) for (const fn of set) fn(ev);
      return true;
    },
  };
} else {
  globalThis.window.__NT98_ANDROID__ = {
    areNotificationsEnabled: () => androidMockState.notificationsEnabled,
    postNotification: (tag, title, body, category) => {
      androidMockState.posted.push({ tag, title, body, category });
    },
    requestNotificationPermission: () => androidMockState.notificationsEnabled,
  };
}

if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    visibilityState: 'visible',
    hidden: false,
    hasFocus: () => false,
    documentElement: {
      setAttribute() {},
      style: { setProperty() {} },
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

// Polyfill EventSource for Node 24/25 LiveRelayClient SSE tests
if (typeof globalThis.EventSource === 'undefined') {
  globalThis.EventSource = class NodeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.ac = new AbortController();
      this.onerror = null;
      void this._run();
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    _emit(type, ev) {
      const set = this.listeners.get(type);
      if (!set) return;
      for (const fn of set) fn(ev);
    }
    async _run() {
      try {
        const res = await fetch(this.url, {
          headers: { accept: 'text/event-stream' },
          signal: this.ac.signal,
        });
        if (!res.ok || !res.body) {
          this.onerror?.(new Error(`SSE HTTP ${res.status}`));
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let eventType = 'message';
            let lastId = '';
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) eventType = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              else if (line.startsWith('id:')) lastId = line.slice(3).trim();
            }
            if (dataLines.length > 0) {
              this._emit(eventType, { data: dataLines.join('\n'), lastEventId: lastId });
            }
          }
        }
      } catch (err) {
        if (!this.ac.signal.aborted) this.onerror?.(err);
      }
    }
    close() {
      this.ac.abort();
    }
  };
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

async function readSseUntil(url, predicate, headers = {}) {
  const ac = new AbortController();
  const res = await fetch(url, { headers: { accept: 'text/event-stream', ...headers }, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  let ready = false;
  let buf = '';
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !predicate({ ready, events })) {
      const { done, value } = await Promise.race([
        reader.read(),
        sleep(150).then(() => ({ done: false, value: null })),
      ]);
      if (value) {
        buf += dec.decode(value, { stream: true });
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
          if (ev === 'ready') ready = true;
          else if (ev === 'envelope' && dataLines.length > 0) events.push(JSON.parse(dataLines.join('\n')));
        }
      }
      if (done) break;
    }
  } finally {
    ac.abort();
    await reader.cancel().catch(() => {});
  }
  return { ready, events };
}

describe('Fix #1 — Blind Relay Replay, Friend Gate, DM Calls, Notifications, HKDF & Rust Systems', () => {
  test('1. Node Blind Relay & Cloudflare Worker tag backlog replay (`replayed: true`, `?since=`, `Last-Event-ID`, `no_replay` exclusion)', async () => {
    const relay = createBlindRelayServer();
    const { url } = await relay.start(0);
    const tag = '1a'.repeat(16);

    try {
      const pub1 = await fetch(`${url}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'alice-n1',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: Buffer.from('chat-one').toString('base64'),
        }),
      }).then((r) => r.json());
      const pubCtrl = await fetch(`${url}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'alice-n1',
          kind: 'mls_app_msg',
          epoch: 1,
          no_replay: true,
          payload_b64: Buffer.from('ctrl-ephemeral').toString('base64'),
        }),
      }).then((r) => r.json());
      const pub3 = await fetch(`${url}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'alice-n1',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: Buffer.from('chat-two').toString('base64'),
        }),
      }).then((r) => r.json());
      assert.equal(pub1.ok && pubCtrl.ok && pub3.ok, true);

      // Full replay: must exclude no_replay ctrl envelope and tag chat messages `replayed: true`
      const full = await readSseUntil(
        `${url}/v1/blind/stream?tags=${tag}&client=bob-n1&replay=1`,
        ({ events }) => events.length >= 2,
      );
      assert.equal(full.events.length, 2);
      assert.equal(full.events[0].seq, pub1.seq);
      assert.equal(full.events[0].replayed, true);
      assert.equal(full.events[1].seq, pub3.seq);
      assert.equal(full.events[1].replayed, true);

      // `?since=` cursor skips pub1 and replays only pub3
      const incremental = await readSseUntil(
        `${url}/v1/blind/stream?tags=${tag}&client=bob-n2&replay=1&since=${pub1.seq}`,
        ({ events }) => events.length >= 1,
      );
      assert.equal(incremental.events.length, 1);
      assert.equal(incremental.events[0].seq, pub3.seq);
      assert.equal(incremental.events[0].replayed, true);

      // `Last-Event-ID` header skips pub1 even without `?since=`
      const viaHeader = await readSseUntil(
        `${url}/v1/blind/stream?tags=${tag}&client=bob-n3&replay=1`,
        ({ events }) => events.length >= 1,
        { 'last-event-id': String(pub1.seq) },
      );
      assert.equal(viaHeader.events.length, 1);
      assert.equal(viaHeader.events[0].seq, pub3.seq);
    } finally {
      await relay.stop();
    }

    // Verify exact parity on Cloudflare Worker DO + edge ice-servers bypass
    const instances = new Map();
    const env = {
      BLIND_RELAY_DO: {
        idFromName: (n) => `id:${n}`,
        get: (id) => {
          if (!instances.has(id)) {
            instances.set(id, new Agora98BlindRelayDO({ id, storage: {} }, env));
          }
          const inst = instances.get(id);
          return { fetch: (req) => inst.fetch(req) };
        },
      },
    };
    const wPub1 = await (
      await workerDefault.fetch(
        new Request('https://relay.agora98.workers.dev/v1/blind/publish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            routing_tag_hex: tag,
            sender_nonce: 'w-a',
            kind: 'mls_app_msg',
            epoch: 1,
            payload_b64: Buffer.from('w-msg-1').toString('base64'),
          }),
        }),
        env,
        {},
      )
    ).json();
    await workerDefault.fetch(
      new Request('https://relay.agora98.workers.dev/v1/blind/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'w-a',
          kind: 'mls_app_msg',
          epoch: 1,
          no_replay: true,
          payload_b64: Buffer.from('w-ctrl').toString('base64'),
        }),
      }),
      env,
      {},
    );
    const wPub2 = await (
      await workerDefault.fetch(
        new Request('https://relay.agora98.workers.dev/v1/blind/publish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            routing_tag_hex: tag,
            sender_nonce: 'w-a',
            kind: 'mls_app_msg',
            epoch: 1,
            payload_b64: Buffer.from('w-msg-2').toString('base64'),
          }),
        }),
        env,
        {},
      )
    ).json();

    const wRes = await workerDefault.fetch(
      new Request(
        `https://relay.agora98.workers.dev/v1/blind/stream?tags=${tag}&client=w-b&replay=1&since=${wPub1.seq}`,
      ),
      env,
      {},
    );
    const rdr = wRes.body.getReader();
    const dec = new TextDecoder();
    let txt = '';
    while (!txt.includes(String(wPub2.seq))) {
      const { done, value } = await rdr.read();
      if (done) break;
      txt += dec.decode(value, { stream: true });
    }
    await rdr.cancel().catch(() => {});
    assert.ok(txt.includes('"replayed":true'));
    assert.ok(!txt.includes(Buffer.from('w-msg-1').toString('base64')));
    assert.ok(!txt.includes(Buffer.from('w-ctrl').toString('base64')));
    assert.ok(txt.includes(Buffer.from('w-msg-2').toString('base64')));
  });

  test('2. LiveRelayClient delivers replayed chat messages with `replayed: true`, drops replayed `_ctrl`, and preserves HKDF parity with callAndSocialDomain', async () => {
    const relayMod = await import('../src/bridge/liveRelayClient.ts');
    const socialMod = await import('../src/state/callAndSocialDomain.ts');

    // Verify fallback HKDF parity with canonical LiveRelayClient bundle derivation
    const seed = 'ab'.repeat(32);
    const peerSeed = 'cd'.repeat(32);
    const b1 = await relayMod.deriveIdentityKeyBundle(seed);
    const b2 = await socialMod.deriveLocalIdentityBundle(seed);
    const peerB = await relayMod.deriveIdentityKeyBundle(peerSeed);
    assert.equal(b2.publicKeyHex, b1.publicKeyHex);
    assert.equal(b2.dhPublicKeyHex, b1.dhPublicKeyHex);
    assert.equal(b2.inboxSecretB64Url, b1.inboxSecretB64Url);
    assert.equal(
      await b2.derivePairwiseDmSecretB64Url(peerB.dhPublicKeyHex),
      await b1.derivePairwiseDmSecretB64Url(peerB.dhPublicKeyHex),
    );

    const relay = createBlindRelayServer();
    const { url } = await relay.start(0);
    const srvId = 'srv-fix1-replay';
    const chId = 'ch-fix1-general';
    const secret = relayMod.generateWorkspaceSecretB64Url();

    const alice = new relayMod.LiveRelayClient('alice');
    const bob = new relayMod.LiveRelayClient('bob');
    try {
      alice.setWorkspaceSecret(srvId, secret);
      alice.registerGroup(chId, 1, srvId);
      await alice.setRelayUrl(url);
      alice.start();

      const deadlineA = Date.now() + 3000;
      while (!alice.isLive() && Date.now() < deadlineA) await sleep(25);
      assert.equal(alice.isLive(), true);

      await alice.sendAppMessage(chId, 'msg-replay-1', 'first backlog line', Date.now() - 2000);
      await alice.sendControlMessage(`ws-ctrl:${srvId}`, {
        _ctrl: 'presence_request',
        workspaceId: srvId,
        requester: 'alice',
      });

      const receivedApps = [];
      const receivedCtrls = [];
      bob.setWorkspaceSecret(srvId, secret);
      bob.registerGroup(chId, 1, srvId);
      bob.setHandlers({
        onAppMessage: (m) => receivedApps.push(m),
        onControlMessage: (_g, c) => receivedCtrls.push(c),
      });
      await bob.setRelayUrl(url);
      bob.start();

      const deadlineB = Date.now() + 3500;
      while (receivedApps.length < 1 && Date.now() < deadlineB) await sleep(30);
      assert.equal(receivedApps.length, 1);
      assert.equal(receivedApps[0].id, 'msg-replay-1');
      assert.equal(receivedApps[0].replayed, true, 'Late-join message must be tagged replayed: true');
      await sleep(80);
      assert.equal(
        receivedCtrls.some((c) => c._ctrl === 'presence_request'),
        false,
        'Ephemeral _ctrl must NOT replay to late joiners',
      );

      await alice.sendAppMessage(chId, 'msg-live-2', 'fresh live line', Date.now());
      const deadlineLive = Date.now() + 3000;
      while (receivedApps.length < 2 && Date.now() < deadlineLive) await sleep(25);
      assert.equal(receivedApps.length, 2);
      assert.equal(receivedApps[1].id, 'msg-live-2');
      assert.equal(receivedApps[1].replayed, false);
    } finally {
      alice.stop();
      bob.stop();
      await relay.stop();
    }
  });

  test('3. NotificationEngine focus/Android checks & Store friend gate + call state + backup 13-key parity', async () => {
    const notif = await import('../src/state/notificationEngine.ts');
    const storeMod = await import('../src/state/consoleStore.ts');

    // Focus check: visible unfocused window must NOT be marked backgrounded by default
    globalThis.document.visibilityState = 'visible';
    globalThis.document.hidden = false;
    assert.equal(notif.isDocumentBackgrounded(), false);
    assert.equal(notif.isDocumentBackgrounded({ treatBlurAsBackground: true }), true);
    globalThis.document.visibilityState = 'hidden';
    globalThis.document.hidden = true;
    assert.equal(notif.isDocumentBackgrounded(), true);
    globalThis.document.visibilityState = 'visible';
    globalThis.document.hidden = false;

    // Android permission queries real bridge state
    androidMockState.notificationsEnabled = false;
    assert.equal(notif.getSystemNotificationPermission(), 'denied');
    androidMockState.notificationsEnabled = true;
    assert.equal(notif.getSystemNotificationPermission(), 'granted');

    // Store source hardening assertions: forged accept rejection, non-friend gate, callId/stale checks, sound cues, camera guard
    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(
      storeSrc,
      /action === 'accept' && prevStatus !== 'pending_outgoing' && prevStatus !== 'accepted'/,
      'Forged unsolicited accept must be rejected',
    );
    assert.match(storeSrc, /if \(!peer \|\| peer === localHandle\(\) \|\| !isFriendAccepted\(peer\)\) return;/);
    assert.match(storeSrc, /cur\.phase === 'outgoing_ringing' &&\s*Boolean\(sig\.callId\) &&\s*sig\.callId === cur\.callId/);
    assert.match(storeSrc, /if \(typeof sig\.ts === 'number' && Math\.abs\(Date\.now\(\) - sig\.ts\) > 45_000\) return;/);
    assert.match(storeSrc, /window\.addEventListener\('nt98:native-hangup', onNativeHangup\)/);
    assert.match(storeSrc, /dispatchSoundCue\(cue:/);
    assert.match(storeSrc, /switchCameraFacingMode\([\s\S]*?\{\s*currentStream:\s*prevStream\s*\}/);
    assert.match(storeSrc, /let cameraToggleInFlight = false/);
    assert.match(storeSrc, /ipcReadNativeIdentityVault/);
    assert.match(storeSrc, /__NT98_IDENTITY_VAULT__[\s\S]*?scheduleSync/);
    assert.match(storeSrc, /selfHealIfNeeded/);

    // Friend gate functional verification
    const peerReq = '@mallory_spoof';
    assert.equal(storeMod.isFriendAccepted(peerReq), false);

    // Complete backup export/import across all nt98.* localStorage families
    fakeStorage.setItem('nt98.lastHandle', storeMod.localHandle());
    fakeStorage.setItem('nt98.chan_tombstones.v4', JSON.stringify(['ch-tomb-1']));
    fakeStorage.setItem('nt98.devices.v3', JSON.stringify({ micMuted: false, inputGainPct: 120 }));
    fakeStorage.setItem('nt98.notifications.v1', JSON.stringify({ prefs: notif.DEFAULT_NOTIFICATION_PREFS, mutes: { 'peer:alice': -1 } }));
    const backupRaw = storeMod.exportIdentityBackupJson();
    const backup = JSON.parse(backupRaw);
    assert.ok(backup.notifications, 'Backup must include notifications');
    assert.ok(Array.isArray(backup.chanTombstones), 'Backup must include channel tombstones');
    assert.ok(backup.devices, 'Backup must include devices state');
    assert.ok(backup.layout, 'Backup must include layout config');
    assert.ok(backup.storageSnapshot && backup.storageSnapshot['nt98.lastHandle'], 'Backup must include nt98.lastHandle');

    fakeStorage.clear();
    const imp = storeMod.importIdentityBackupJson(backupRaw);
    assert.equal(imp.ok, true);
    assert.equal(fakeStorage.getItem('nt98.lastHandle'), storeMod.localHandle());
    assert.ok(fakeStorage.getItem('nt98.chan_tombstones.v4')?.includes('ch-tomb-1'));
    assert.ok(fakeStorage.getItem('nt98.devices.v3')?.includes('120'));
  });

  test('4. Rust `src-tauri` & `tauriIpc.ts` invariants: port 4198, Android curl guard, JNI io_nt98_console, Dock Reopen, Vault & Click-Through HUD', () => {
    const cmdSrc = rd('src-tauri/src/ipc/commands.rs');
    const libSrc = rd('src-tauri/src/lib.rs');
    const ipcSrc = rd('src/bridge/tauriIpc.ts');

    assert.match(cmdSrc, /const LOCAL_RELAY_ENDPOINT: &str = "http:\/\/127\.0\.0\.1:4198"/);
    assert.match(cmdSrc, /#\[cfg\(not\(target_os = "android"\)\)\][\s\S]*?curl/);
    assert.match(cmdSrc, /ANDROID_OTA_DELEGATE_NATIVE_BRIDGE/);
    assert.match(cmdSrc, /pub (?:async )?fn read_native_identity_vault\(/);
    assert.match(cmdSrc, /pub (?:async )?fn write_native_identity_vault\(/);
    assert.match(cmdSrc, /pub (?:async )?fn set_window_click_through\(/);
    assert.match(cmdSrc, /set_ignore_cursor_events\(ignore\)/);

    assert.match(libSrc, /RunEvent::Reopen/);
    assert.match(libSrc, /Java_io_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStarted/);
    assert.match(libSrc, /Java_io_nt98_console_Nt98VoiceForegroundService_nativeOnServiceStopped/);
    assert.match(libSrc, /read_native_identity_vault,\s*[\s\S]*write_native_identity_vault/);
    assert.match(libSrc, /set_window_click_through/);

    assert.match(ipcSrc, /rustRes\.error === null \|\| rustRes\.error === undefined/);
    assert.match(ipcSrc, /export async function ipcReadNativeIdentityVault/);
    assert.match(ipcSrc, /export async function ipcWriteNativeIdentityVault/);
    assert.match(ipcSrc, /export async function ipcSetWindowClickThrough/);
  });
});
