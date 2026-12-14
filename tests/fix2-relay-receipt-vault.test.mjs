import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

const memoryStorage = createMemoryStorage();
Object.defineProperty(globalThis, 'localStorage', {
  value: memoryStorage,
  configurable: true,
  writable: true,
});

const dispatchedEvents = [];
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: memoryStorage,
    location: { search: '', hash: '', protocol: 'https:', hostname: 'localhost', origin: 'https://localhost' },
    _listeners: new Map(),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      const set = this._listeners.get(ev?.type);
      if (set) for (const fn of set) fn(ev);
      return true;
    },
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
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const relayMod = await import('../src/bridge/liveRelayClient.ts');
const vaultMod = await import('../src/bridge/identityVault.ts');
const storeMod = await import('../src/state/consoleStore.ts');

async function withMockedEd25519Unsupported(fn) {
  const subtle = crypto.subtle;
  const origImport = subtle.importKey.bind(subtle);
  const origVerify = subtle.verify.bind(subtle);
  const origSign = subtle.sign.bind(subtle);
  subtle.importKey = async (...args) => {
    const alg = args[2];
    const name = typeof alg === 'string' ? alg : alg?.name;
    if (name === 'Ed25519') {
      throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
    }
    return origImport(...args);
  };
  subtle.verify = async (...args) => {
    const alg = args[0];
    const name = typeof alg === 'string' ? alg : alg?.name;
    if (name === 'Ed25519') {
      throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
    }
    return origVerify(...args);
  };
  subtle.sign = async (...args) => {
    const alg = args[0];
    const name = typeof alg === 'string' ? alg : alg?.name;
    if (name === 'Ed25519') {
      throw new DOMException('Algorithm Ed25519 is not supported', 'NotSupportedError');
    }
    return origSign(...args);
  };
  try {
    return await fn();
  } finally {
    subtle.importKey = origImport;
    subtle.verify = origVerify;
    subtle.sign = origSign;
  }
}

describe('Fix #2 — Android <-> Desktop Ed25519 RFC 8032 Receipt Interop & Relay Backoff', { concurrency: 1 }, () => {
  const serversToStop = [];
  const clientsToStop = [];

  after(async () => {
    for (const c of clientsToStop) {
      try {
        c.stop();
      } catch {
        /* ignore */
      }
    }
    for (const s of serversToStop) {
      await s.stop().catch(() => undefined);
    }
  });

  test('pure-JS RFC 8032 fallback matches WebCrypto Ed25519 bit-for-bit across NotSupportedError & rejects forged sigs', async () => {
    const seedHex = 'a1'.repeat(32);
    const seedDesktopHex = seedHex;
    const desktopBundle = await relayMod.deriveIdentityKeyBundle(seedDesktopHex);
    assert.ok(desktopBundle.edPrivateKey !== null, 'Node 24 supports WebCrypto Ed25519');

    // Derive using a distinct seed first under NotSupportedError (so identityBundleCache misses) and verify same key on Desktop
    const altSeedHex = 'b2'.repeat(32);
    let androidBundle = null;
    await withMockedEd25519Unsupported(async () => {
      androidBundle = await relayMod.deriveIdentityKeyBundle(altSeedHex);
    });
    assert.equal(androidBundle.edPrivateKey, null, 'Android Chromium 133 WebView lacks WebCrypto Ed25519');
    assert.equal(androidBundle.publicKeyHex.length, 64);

    const payload = new TextEncoder().encode(JSON.stringify({ message_id: 'rcpt-1', display_badge: '✓ 12:34:56' }));
    const androidSig = await androidBundle.signBytes(payload);
    assert.equal(androidSig.length, 64);

    // Desktop verifies Android pure-JS RFC 8032 signature with real WebCrypto Ed25519
    assert.equal(
      await relayMod.verifyEd25519Signature(androidBundle.publicKeyHex, payload, androidSig),
      true,
      'Desktop WebCrypto MUST accept signature produced when WebCrypto Ed25519 is unavailable',
    );

    // Desktop signs -> Android verifies even when WebCrypto Ed25519 throws NotSupportedError
    const desktopSig = await desktopBundle.signBytes(payload);
    await withMockedEd25519Unsupported(async () => {
      assert.equal(
        await relayMod.verifyEd25519Signature(desktopBundle.publicKeyHex, payload, desktopSig),
        true,
        'Android NotSupportedError fallback MUST accept valid Desktop Ed25519 signature',
      );
      const forged = new Uint8Array(desktopSig);
      forged[0] ^= 0xff;
      assert.equal(
        await relayMod.verifyEd25519Signature(desktopBundle.publicKeyHex, payload, forged),
        false,
        'Android fallback MUST still reject forged/tampered Ed25519 signature',
      );
    });

    // Desktop rejects tampered Android signature
    const tamperedSig = new Uint8Array(androidSig);
    tamperedSig[10] ^= 0x01;
    assert.equal(
      await relayMod.verifyEd25519Signature(androidBundle.publicKeyHex, payload, tamperedSig),
      false,
      'Desktop WebCrypto MUST reject tampered Ed25519 signature',
    );

    // 8-torsion small-order points (0,1), (0,-1), 00..00, and order-8 point must be rejected identically on Desktop and Android NotSupportedError fallback
    const torsionKeysHex = [
      '01' + '00'.repeat(31), // (0, 1) identity
      'ec' + 'ff'.repeat(30) + '7f', // (0, -1) order 2
      '00'.repeat(32), // non-canonical zero
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', // order-8 point
    ];
    const zeroScalarSig = new Uint8Array(64);
    zeroScalarSig[0] = 0x01; // R = (0, 1), S = 0
    for (const badPubHex of torsionKeysHex) {
      assert.equal(
        await relayMod.verifyEd25519Signature(badPubHex, payload, zeroScalarSig),
        false,
        `Desktop WebCrypto MUST reject small-order pubkey ${badPubHex.slice(0, 12)}`,
      );
      await withMockedEd25519Unsupported(async () => {
        assert.equal(
          await relayMod.verifyEd25519Signature(badPubHex, payload, zeroScalarSig),
          false,
          `Android NotSupportedError fallback MUST reject small-order pubkey ${badPubHex.slice(0, 12)}`,
        );
      });
    }
    // Valid keypair with small-order R = (0,1) & S = 0 must also be rejected
    await withMockedEd25519Unsupported(async () => {
      assert.equal(
        await relayMod.verifyEd25519Signature(desktopBundle.publicKeyHex, payload, zeroScalarSig),
        false,
        'Android fallback MUST reject small-order R signature component',
      );
    });
  });

  test('LiveRelayClient connectEpoch cancels stale slow start() probe when setRelayUrl() already connected LIVE', async () => {
    const srv = createBlindRelayServer();
    const { url: liveRelayUrl } = await srv.start(0);
    serversToStop.push(srv);
    const origFetch = globalThis.fetch;
    const roomId = 'chan-fix3-epoch-race';
    const wsSecret = relayMod.generateWorkspaceSecretB64Url();

    globalThis.fetch = async (input, init) => {
      const target = String(input);
      // Force default public/local probes to lag 60ms behind fast explicit liveRelayUrl, then fail
      if (!target.startsWith(liveRelayUrl)) {
        await sleep(60);
        throw new Error('slow default probe failed after setRelayUrl');
      }
      return origFetch(input, init);
    };

    const client = new relayMod.LiveRelayClient('race_tester');
    clientsToStop.push(client);
    try {
      client.setWorkspaceSecret('srv-race', wsSecret, { name: 'Race Guild', relayUrl: liveRelayUrl });
      client.registerGroup(roomId, 1, 'srv-race');
      client.setFocus({ active: roomId });
      client.start(); // starts slow background probe
      const probeRes = await client.setRelayUrl(liveRelayUrl);
      assert.equal(probeRes.ok, true);
      assert.equal(client.isLive(), true, 'setRelayUrl must enter LIVE immediately');
      // Wait well past slow start() probe rejection (60ms)
      await sleep(110);
      assert.equal(client.isLive(), true, 'stale start() connectCycle must NOT overwrite LIVE -> SIM');
      const sent = await client.sendReceipt(roomId, 'msg-race-1', Date.now());
      assert.equal(sent, true, 'sendReceipt succeeds after superseded start() probe finishes');
    } finally {
      client.stop();
      globalThis.fetch = origFetch;
      await srv.stop().catch(() => undefined);
    }
  });

  test('live Blind Relay Android <-> Desktop bidirectional ✓ viewport_receipt delivery', async () => {
    const srv = createBlindRelayServer();
    const { url: relayUrl } = await srv.start(0);
    serversToStop.push(srv);
    const roomId = 'chan-fix2-receipts';
    const wsSecret = relayMod.generateWorkspaceSecretB64Url();

    const androidClient = new relayMod.LiveRelayClient('android_peer');
    const desktopClient = new relayMod.LiveRelayClient('desktop_peer');
    clientsToStop.push(androidClient, desktopClient);

    const androidSeed = 'c3'.repeat(32);
    const desktopSeed = 'd4'.repeat(32);
    let androidBundle = null;
    await withMockedEd25519Unsupported(async () => {
      androidBundle = await relayMod.deriveIdentityKeyBundle(androidSeed);
    });
    const desktopBundle = await relayMod.deriveIdentityKeyBundle(desktopSeed);

    androidClient.setIdentityBundle(androidBundle);
    desktopClient.setIdentityBundle(desktopBundle);

    const androidReceived = [];
    const desktopReceived = [];
    androidClient.setHandlers({ onReceipt: (r) => androidReceived.push(r) });
    desktopClient.setHandlers({ onReceipt: (r) => desktopReceived.push(r) });

    try {
      for (const c of [androidClient, desktopClient]) {
        c.setWorkspaceSecret('srv-fix2', wsSecret, { name: 'Fix2 Room', relayUrl });
        c.registerGroup(roomId, 1, 'srv-fix2');
        c.setFocus({ active: roomId });
        await c.setRelayUrl(relayUrl);
        c.start();
        await c.flushSubscription();
      }
      const liveDeadline = Date.now() + 2500;
      while (Date.now() < liveDeadline && (!androidClient.isLive() || !desktopClient.isLive())) {
        await sleep(15);
      }

      const ok1 = await androidClient.sendReceipt(roomId, 'msg-from-desktop', Date.now());
      assert.equal(ok1, true, 'Android sends viewport_receipt');

      // Deliver Desktop -> Android while Android WebCrypto Ed25519 throws NotSupportedError
      await withMockedEd25519Unsupported(async () => {
        const ok2 = await desktopClient.sendReceipt(roomId, 'msg-from-android', Date.now());
        assert.equal(ok2, true, 'Desktop sends viewport_receipt');
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && (desktopReceived.length === 0 || androidReceived.length === 0)) {
          await sleep(30);
        }
      });

      const dRcpt = desktopReceived.find((r) => r.messageId === 'msg-from-desktop');
      const aRcpt = androidReceived.find((r) => r.messageId === 'msg-from-android');
      assert.ok(dRcpt, 'Desktop received Android ✓ viewport_receipt');
      assert.equal(dRcpt.signed, true);
      assert.equal(dRcpt.pub, androidBundle.publicKeyHex);
      assert.match(dRcpt.badge, /^✓ \d{2}:\d{2}:\d{2}$/);

      assert.ok(aRcpt, 'Android received Desktop ✓ viewport_receipt under NotSupportedError');
      assert.equal(aRcpt.signed, true);
      assert.equal(aRcpt.pub, desktopBundle.publicKeyHex);
      assert.match(aRcpt.badge, /^✓ \d{2}:\d{2}:\d{2}$/);
    } finally {
      androidClient.stop();
      desktopClient.stop();
      await srv.stop().catch(() => undefined);
    }
  });

  test('Android __NT98_ANDROID__ skips automatic 127.0.0.1:4198 fallback & health backoff uses 4s -> 8s -> 16s -> 30s', async () => {
    const prevAndroid = globalThis.window.__NT98_ANDROID__;
    const origFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const probedUrls = [];
    const scheduled = [];

    try {
      globalThis.window.__NT98_ANDROID__ = { platform: 'android' };
      globalThis.fetch = async (url) => {
        probedUrls.push(String(url));
        throw new Error('ECONNREFUSED');
      };
      const client = new relayMod.LiveRelayClient('mobile_user');
      clientsToStop.push(client);
      await client.setRelayUrl(''); // reset to default (empty explicit override)

      const defaultCandidates = client.candidateBases();
      assert.equal(
        defaultCandidates.some((u) => u.includes('127.0.0.1') || u.includes('localhost')),
        false,
        `Android default candidateBases MUST skip 127.0.0.1:4198 fallback; got ${JSON.stringify(defaultCandidates)}`,
      );

      // Explicit localhost override IS honored if user intentionally configures it
      await client.setRelayUrl('http://127.0.0.1:4198');
      const explicitCandidates = client.candidateBases();
      assert.equal(
        explicitCandidates.includes('http://127.0.0.1:4198'),
        true,
        'Explicit 127.0.0.1:4198 relay config must still be honored on Android',
      );

      // Reset to empty explicit URL & simulate unreachable relay with mocked timer capture
      await client.setRelayUrl('');
      probedUrls.length = 0;
      globalThis.setTimeout = (fn, ms) => {
        const entry = {
          fn,
          ms,
          stack: new Error().stack ?? '',
          cleared: false,
          unref() {
            return this;
          },
          ref() {
            return this;
          },
        };
        scheduled.push(entry);
        return entry;
      };
      globalThis.clearTimeout = (h) => {
        if (h && typeof h === 'object' && 'cleared' in h) {
          h.cleared = true;
          return;
        }
        return origClearTimeout(h);
      };

      client.start();
      await new Promise((r) => origSetTimeout(r, 10)); // wait for initial connectCycle().finally()
      await client.healthTick();
      await client.healthTick();
      await client.healthTick();
      await client.healthTick();

      const healthDelays = scheduled
        .filter((s) => s.stack.includes('scheduleNextHealthPoll'))
        .map((s) => s.ms);
      assert.deepEqual(
        healthDelays.slice(0, 5),
        [4000, 8000, 16000, 30000, 30000],
        `Expected exponential disconnected backoff 4s->8s->16s->30s, got ${JSON.stringify(healthDelays)}`,
      );
      assert.equal(
        probedUrls.some((u) => u.includes('127.0.0.1:4198')),
        false,
        `Disconnected Android poll loop must NEVER probe 127.0.0.1:4198; saw ${JSON.stringify(probedUrls)}`,
      );
      client.stop();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      if (prevAndroid === undefined) delete globalThis.window.__NT98_ANDROID__;
      else globalThis.window.__NT98_ANDROID__ = prevAndroid;
    }
  });
});

describe('Fix #2 — Desktop Vault Split-Brain, Live Rehydrate, Voice Cues & Tauri Click-Through', { concurrency: 1 }, () => {
  test('importIdentityBackupJson accepts agora98-native-vault-v1 & __NT98_REHYDRATE_STORE_FROM_STORAGE__ reloads all SolidJS signals', async () => {
    assert.equal(
      typeof globalThis.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__,
      'function',
      'window.__NT98_REHYDRATE_STORE_FROM_STORAGE__ must be registered',
    );

    const restoredHandle = 'vault_restored_user';
    const restoredSeed = 'f5'.repeat(32);
    const restoredServerId = 'srv-vault-restored';
    const restoredChannelId = 'chan-vault-general';
    const workspaceSecret = relayMod.generateWorkspaceSecretB64Url();
    const dmSecret = relayMod.generateWorkspaceSecretB64Url();
    const futureExpiry = Date.now() + 600_000;

    // Seed localStorage cleanly as if vault self-heal or recovery-kit import just restored storage
    memoryStorage.clear();
    memoryStorage.setItem(
      'nt98.profile.v3',
      JSON.stringify({
        displayName: 'Vault Restored',
        handle: restoredHandle,
        statusText: 'Online',
        bio: 'Recovered from native vault',
        presenceStatus: 'online',
        avatarColor: '#2bd968',
        userId: 'uid-vault-1',
        publicKeyHex: '00'.repeat(32),
        secretSeedHex: restoredSeed,
        createdAtMs: 1700000000000,
        friendSecretB64Url: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      }),
    );
    memoryStorage.setItem(
      'nt98.prefs.v3',
      JSON.stringify({
        chatFontSizePx: 15,
        previewFontSizePx: 20,
        themeId: 'phosphor-amber',
        uiScale: 1.25,
      }),
    );
    memoryStorage.setItem(
      'nt98.layout.v4',
      JSON.stringify({
        current: { preset: 'studio', leftSidebarWidthPx: 260 },
        custom: null,
      }),
    );
    memoryStorage.setItem(
      'nt98.notifications.v1',
      JSON.stringify({
        prefs: {
          enabled: true,
          osNotifications: false,
          callRingtoneEnabled: false,
          voiceJoinLeaveCuesEnabled: false,
        },
        mutes: { [restoredChannelId]: futureExpiry },
      }),
    );
    memoryStorage.setItem(
      'nt98.network.v2',
      JSON.stringify({
        relayUrl: 'https://relay.agora98.workers.dev',
        workspaces: {
          [restoredServerId]: {
            id: restoredServerId,
            name: 'Recovered Guild',
            secretB64Url: workspaceSecret,
          },
        },
      }),
    );
    memoryStorage.setItem(
      'nt98.servers.v4',
      JSON.stringify([
        {
          id: restoredServerId,
          shortTag: 'RECOV',
          name: 'Recovered Guild',
          relayEndpoint: 'https://relay.agora98.workers.dev [E2EE]',
          treeKemLeaves: 64,
          sealedSenderEnabled: true,
          textChannels: [
            {
              id: restoredChannelId,
              name: 'vault-general',
              topic: 'Restored cleanly',
              mlsEpoch: 3,
              cipherSuiteLabel: 'MLS_128',
              rolePolicy: '256-Bit Workspace Key',
              memberHandles: [restoredHandle],
            },
          ],
          voiceRooms: [
            {
              id: 'voice-vault-room',
              name: 'Vault Lounge',
              codecSummary: '48 kHz WebAudio DSP',
              sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
              connectedPeers: [],
            },
          ],
        },
      ]),
    );
    memoryStorage.setItem(
      'nt98.friends.v5',
      await relayMod.encryptHistorySnapshot(restoredSeed, 'nt98.friends.v5', [
        {
          handle: 'bob',
          displayName: 'Bob',
          avatarColor: '#ffaa00',
          statusText: 'Online',
          online: false,
          lastSeenMs: 1700000000001,
          dmChannelId: `dm:bob:${restoredHandle}`,
          dmSecretB64Url: dmSecret,
          status: 'accepted',
        },
      ]),
    );
    memoryStorage.setItem(
      'nt98.dms.v4',
      JSON.stringify({
        threads: [
          {
            id: `dm:bob:${restoredHandle}`,
            peerHandle: 'bob',
            peerDisplayName: 'Bob',
            peerAvatarColor: '#ffaa00',
            createdAtMs: 1700000000001,
            lastMessageAtMs: 1700000000002,
          },
        ],
        serverOf: {},
        originServerHint: {},
        epochs: { [`dm:bob:${restoredHandle}`]: 2 },
      }),
    );
    memoryStorage.setItem(
      `nt98.enc_hist.v4:${restoredServerId}:${restoredChannelId}`,
      await relayMod.encryptHistorySnapshot(workspaceSecret, restoredChannelId, [
        {
          id: 'vault-hist-msg-1',
          channelId: restoredChannelId,
          timestampHms: '10:00:00',
          committedAtMs: 1700000000100,
          senderLeaf: 1,
          senderHandle: restoredHandle,
          isSelf: true,
          body: 'Encrypted vault history surviving full clear()',
          mlsEpoch: 3,
          plaintextReady: true,
          viewportIntersected: true,
          firstSeenHms: null,
          seenByMembers: [],
          justCommittedUpward: false,
        },
      ]),
    );

    // Also test native vault JSON format (`agora98-native-vault-v1`) accepted by `importIdentityBackupJson`
    // and ensure prior account stale `nt98.*` keys + `activeDmId` are purged cleanly on import.
    const nativeSnap = vaultMod.collectVaultSnapshot(memoryStorage);
    assert.equal(nativeSnap.format, 'agora98-native-vault-v1');
    memoryStorage.clear();
    memoryStorage.setItem('nt98.enc_hist.v4:stale_srv:stale_chan', 'stale-cipher-blob');
    memoryStorage.setItem('nt98.members.v5:stale_srv', '{}');

    const imported = storeMod.importIdentityBackupJson(JSON.stringify(nativeSnap));
    assert.equal(imported.ok, true, `Expected agora98-native-vault-v1 import ok, got ${imported.error}`);
    assert.equal(
      memoryStorage.getItem('nt98.enc_hist.v4:stale_srv:stale_chan'),
      null,
      'stale previous-account history key must be purged on native-vault import',
    );
    assert.equal(
      memoryStorage.getItem('nt98.members.v5:stale_srv'),
      null,
      'stale previous-account member roster key must be purged on native-vault import',
    );

    const rehydrated = await globalThis.window.__NT98_REHYDRATE_STORE_FROM_STORAGE__();
    assert.equal(rehydrated, true);
    assert.equal(storeMod.activeDmId(), null, 'activeDmId resets cleanly on account swap');
    assert.equal(storeMod.userProfile().handle, restoredHandle);
    assert.equal(storeMod.hasCompletedProfileSetup(), true);
    assert.equal(storeMod.userPrefs().chatFontSizePx, 15);
    assert.equal(storeMod.userPrefs().themeId, 'phosphor-amber');
    assert.equal(storeMod.layoutConfig().preset, 'studio');
    assert.equal(storeMod.notificationPrefs().osNotifications, false);
    assert.equal(storeMod.notificationPrefs().callRingtoneEnabled, false);
    assert.equal(storeMod.notificationMutes()[restoredChannelId], futureExpiry);
    assert.equal(
      storeMod.servers().some((s) => s.id === restoredServerId),
      true,
      'servers signal updated after vault rehydration',
    );
    assert.equal(
      storeMod.friendsList().some((f) => f.handle === 'bob'),
      true,
      'friendsList signal updated after vault rehydration',
    );
    storeMod.setActiveNavMode('home');
    assert.equal(
      storeMod.dmThreads().some((t) => t.id === `dm:bob:${restoredHandle}`),
      true,
      'dmThreads signal updated after vault rehydration',
    );
    storeMod.setActiveNavMode('server');
    storeMod.selectServer(restoredServerId);
    storeMod.selectChannel(restoredChannelId);
    assert.equal(
      storeMod.activeChannelMessages().some((m) => m.id === 'vault-hist-msg-1'),
      true,
      'channel encrypted history signal updated after vault rehydration',
    );
  });

  test('consoleStore calls selfHealIfNeeded & flushPendingSync cleanly with zero duplicate 450ms vaultSyncTimer', async () => {
    const src = rd('src/state/consoleStore.ts');
    assert.equal(src.includes('vaultSyncTimer'), false, 'duplicate 450ms vaultSyncTimer must be removed');
    assert.equal(src.includes('ipcWriteNativeIdentityVault'), false, 'consoleStore must not write duplicate v4 native vault');
    assert.equal(src.includes('selfHealIfNeeded'), true, 'consoleStore boot self-heal must call selfHealIfNeeded');
    assert.equal(
      src.includes("voiceEngine?.isPttTransmitting?.() === false"),
      true,
      'fallback voice publish must gate on PTT transmitting state',
    );

    // Enable voice cues & mock minimal WebAudio AudioContext + getUserMedia to exercise real `'undeafen'` dispatch
    storeMod.updateNotificationPrefs({ voiceJoinLeaveCuesEnabled: true });
    const makeParam = (val) => ({
      value: val,
      setValueAtTime() {},
      linearRampToValueAtTime() {},
      exponentialRampToValueAtTime() {},
      cancelScheduledValues() {},
    });
    const makeAudioNode = () => ({
      gain: makeParam(1),
      frequency: makeParam(440),
      type: 'sine',
      bufferSize: 4096,
      onaudioprocess: null,
      port: { postMessage() {}, onmessage: null },
      stream: { getTracks: () => [], getAudioTracks: () => [] },
      connect() {
        return this;
      },
      disconnect() {},
      start() {},
      stop() {},
    });
    const fakeMicTrack = {
      kind: 'audio',
      enabled: true,
      stop() {},
      addEventListener() {},
      removeEventListener() {},
      applyConstraints: async () => {},
    };
    const fakeMicStream = {
      getTracks: () => [fakeMicTrack],
      getAudioTracks: () => [fakeMicTrack],
      getVideoTracks: () => [],
    };
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => fakeMicStream,
          enumerateDevices: async () => [],
        },
      },
    });
    const origAudioContext = globalThis.AudioContext;
    const origWindowAudioContext = globalThis.window.AudioContext;
    class MockAudioContext {
      constructor() {
        this.currentTime = 0;
        this.sampleRate = 48000;
        this.state = 'running';
        this.destination = makeAudioNode();
        this.audioWorklet = undefined;
      }
      async resume() {}
      async close() {
        this.state = 'closed';
      }
      createGain() {
        return makeAudioNode();
      }
      createOscillator() {
        return makeAudioNode();
      }
      createScriptProcessor() {
        return makeAudioNode();
      }
      createMediaStreamDestination() {
        return makeAudioNode();
      }
      createMediaStreamSource() {
        return makeAudioNode();
      }
    }
    globalThis.AudioContext = MockAudioContext;
    globalThis.window.AudioContext = MockAudioContext;

    try {
      const srv = storeMod.servers()[0];
      assert.ok(srv?.voiceRooms?.[0], 'Test server must expose a voice room');
      storeMod.updateDeviceState({ speakerDeafened: true });
      await storeMod.toggleVoiceRoom(srv.voiceRooms[0].id);
      assert.equal(storeMod.connectedVoiceRoomId(), srv.voiceRooms[0].id);
      dispatchedEvents.length = 0;
      storeMod.updateDeviceState({ speakerDeafened: false });
      const cues = dispatchedEvents
        .filter((e) => e?.type === 'nt98:play-sound-cue')
        .map((e) => e?.detail?.cue);
      assert.equal(cues.includes('undeafen'), true, `Expected 'undeafen' sound cue, got ${JSON.stringify(cues)}`);
      assert.equal(cues.includes('unmute'), false, 'un-deafen must emit undeafen instead of unmute');
    } finally {
      if (storeMod.connectedVoiceRoomId()) {
        await storeMod.leaveVoiceRoom().catch(() => undefined);
      }
      globalThis.AudioContext = origAudioContext;
      globalThis.window.AudioContext = origWindowAudioContext;
      if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    }
  });

  test('initConsoleRuntime invokes window.__NT98_IDENTITY_VAULT__.selfHealIfNeeded() on empty storage and rehydrates signals', async () => {
    const restoredHandle = 'boot_self_healed';
    const nativeSnapshot = {
      'nt98.profile.v3': JSON.stringify({
        displayName: 'Self Healed',
        handle: restoredHandle,
        secretSeedHex: 'e7'.repeat(32),
        friendSecretB64Url: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      }),
      'nt98.prefs.v3': JSON.stringify({ chatFontSizePx: 14, uiScale: 1.0 }),
    };

    memoryStorage.clear();
    let selfHealCalls = 0;
    let scheduleSyncCalls = 0;
    const prevVault = globalThis.window.__NT98_IDENTITY_VAULT__;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('offline-test-stub');
    };
    globalThis.window.__NT98_IDENTITY_VAULT__ = {
      scheduleSync() {
        scheduleSyncCalls++;
      },
      flushPendingSync() {},
      async selfHealIfNeeded() {
        selfHealCalls++;
        for (const [k, v] of Object.entries(nativeSnapshot)) {
          memoryStorage.setItem(k, v);
        }
        return { restored: true, source: 'tauri', restoredKeys: 2, handle: restoredHandle, snapshot: null };
      },
    };

    const dispose = storeMod.initConsoleRuntime();
    try {
      await sleep(25);
      assert.equal(selfHealCalls, 1, 'initConsoleRuntime MUST invoke selfHealIfNeeded() on blank storage');
      assert.equal(storeMod.userProfile().handle, restoredHandle, 'selfHealIfNeeded restore must rehydrate userProfile');
      assert.equal(storeMod.hasCompletedProfileSetup(), true);
      storeMod.updateUserPrefs({ chatFontSizePx: 16 });
      assert.ok(scheduleSyncCalls >= 1, 'scheduleIdentityVaultSync delegates cleanly to __NT98_IDENTITY_VAULT__.scheduleSync');
    } finally {
      dispose();
      globalThis.fetch = origFetch;
      globalThis.window.__NT98_IDENTITY_VAULT__ = prevVault;
    }
  });

  test('Tauri set_window_click_through & capabilities allow cursor ignore & workspace restore', () => {
    const commandsRs = rd('src-tauri/src/ipc/commands.rs');
    const clickMatch = commandsRs.match(/pub\s+(?:async\s+)?fn\s+set_window_click_through/);
    const clickThroughIdx = clickMatch?.index ?? -1;
    assert.notEqual(clickThroughIdx, -1);
    const fnEndIdx = commandsRs.indexOf('    }\n}', clickThroughIdx);
    const fnSlice = commandsRs.slice(clickThroughIdx, fnEndIdx !== -1 ? fnEndIdx + 6 : clickThroughIdx + 1800);
    assert.equal(fnSlice.includes('window.label() != "main" && window.label() != label'), true);
    assert.equal(fnSlice.includes('always_on_top: Option<bool>'), true);
    assert.equal(fnSlice.includes('win.set_always_on_top(always_on_top.unwrap_or(ignore))'), true);
    assert.equal(fnSlice.includes('win.set_always_on_top(true)'), false);
    assert.equal(fnSlice.includes('win.set_visible_on_all_workspaces(ignore)'), true);

    if (existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-popout.json'))) {
      const popCaps = JSON.parse(rd('src-tauri/capabilities/desktop-popout.json'));
      assert.equal(
        popCaps.permissions.includes('core:window:allow-set-ignore-cursor-events'),
        true,
        'capabilities/desktop-popout.json must include core:window:allow-set-ignore-cursor-events',
      );
    } else {
      const caps = JSON.parse(rd('src-tauri/capabilities/default.json'));
      assert.equal(
        caps.permissions.includes('core:window:allow-set-ignore-cursor-events'),
        true,
        'capabilities/default.json must include core:window:allow-set-ignore-cursor-events',
      );
    }
  });
});
