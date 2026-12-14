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
const stripComments = (s) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');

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

// Install clean in-memory localStorage before importing SolidJS store in headless Node 25.
Object.defineProperty(globalThis, 'localStorage', {
  value: createMemoryStorage(),
  configurable: true,
  writable: true,
});

// Allow Node's native TypeScript strip loader to resolve extensionless relative TS imports inside src/,
// and map 'solid-js' to its reactive client bundle (rather than static SSR server.js) so createMemo updates live.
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

const relayClientMod = await import('../src/bridge/liveRelayClient.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const mediaMod = await import('../src/bridge/liveMediaWebAudio.ts');
const popoutMod = await import('../src/bridge/popoutWindowManager.ts');
const ipcMod = await import('../src/bridge/tauriIpc.ts');
const storeMod = await import('../src/state/consoleStore.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('until() timeout');
    await sleep(10);
  }
};

/**
 * Minimal EventSource shim backed by `node:http` / `node:https` so `LiveRelayClient`
 * connects and streams SSE envelopes unmodified in Node 25.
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

/* ==========================================================================
   ITEM 1 — Cloudflare TURN + Smooth High-FPS Video + Encrypted track_meta
   ========================================================================== */
describe('Phase-10 ITEM 1: Cloudflare Realtime TURN, Smooth High-FPS Video & Encrypted track_meta', () => {
  let localRelay;
  let localRelayUrl;

  before(async () => {
    localRelay = createBlindRelayServer();
    ({ url: localRelayUrl } = await localRelay.start(0));
  });

  after(async () => {
    await localRelay?.stop();
    meshMod.clearRelayIceServersCache();
  });

  test('Local server/nt98-blind-relay.mjs serves GET /v1/blind/ice-servers with 200 OK and iceServers array', async () => {
    const res = await fetch(`${localRelayUrl}/v1/blind/ice-servers`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.iceServers), 'iceServers must be an array');
    assert.ok(body.iceServers.length >= 2, 'must include Cloudflare + Google STUN servers');
    assert.ok(
      body.iceServers.some((s) => String(s.urls).includes('stun:stun.cloudflare.com:3478')),
      'must include Cloudflare STUN',
    );
  });

  test('fetchRelayIceServers parses TURN + TURNS URLs, caches for 30m, and falls back to STUN offline', async () => {
    meshMod.clearRelayIceServersCache();
    let fetchCount = 0;
    const mockTurnUrl = 'https://mock-turn-relay.example.test';
    const mockTurnPayload = {
      ok: true,
      turn_enabled: true,
      ttl: 86400,
      iceServers: [
        {
          urls: [
            'stun:stun.cloudflare.com:3478',
            'turn:turn.cloudflare.com:3478?transport=udp',
            'turn:turn.cloudflare.com:3478?transport=tcp',
            'turns:turn.cloudflare.com:5349?transport=tcp',
          ],
          username: 'ephemeral-cf-turn-user',
          credential: 'ephemeral-cf-turn-secret',
        },
      ],
    };

    const mockFetch = async (url) => {
      fetchCount++;
      assert.equal(String(url), `${mockTurnUrl}/v1/blind/ice-servers`);
      return {
        ok: true,
        status: 200,
        json: async () => mockTurnPayload,
      };
    };

    const servers = await meshMod.fetchRelayIceServers(mockTurnUrl, mockFetch);
    assert.equal(fetchCount, 1);
    assert.equal(meshMod.hasTurnIceServer(servers), true);
    assert.equal(meshMod.isRelayTurnCachedEnabled(mockTurnUrl), true);

    const flatUrls = servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    assert.ok(flatUrls.some((u) => u.startsWith('turn:')), 'must preserve turn: URL');
    assert.ok(flatUrls.some((u) => u.startsWith('turns:')), 'must preserve turns: URL');

    // Second call within 30-minute TTL must return cached credentials without invoking network fetch
    assert.equal(meshMod.ICE_SERVERS_CACHE_MAX_MS, 30 * 60 * 1000);
    const cachedServers = await meshMod.fetchRelayIceServers(mockTurnUrl, async () => {
      throw new Error('network should not be called while 30m TURN cache is hot');
    });
    assert.equal(fetchCount, 1);
    assert.equal(meshMod.hasTurnIceServer(cachedServers), true);

    // Offline / unreachable relay falls back cleanly to DEFAULT_WEBRTC_STUN_SERVERS
    const offlineServers = await meshMod.fetchRelayIceServers('http://127.0.0.1:1', async () => {
      throw new Error('ECONNREFUSED');
    });
    assert.equal(meshMod.hasTurnIceServer(offlineServers), false);
    assert.deepEqual(
      offlineServers,
      meshMod.DEFAULT_WEBRTC_STUN_SERVERS.map((s) => ({ urls: s.urls })),
    );
  });

  test('Worker /v1/blind/ice-servers serves turn_enabled: true deterministically at edge + resilient live Worker probe', async (t) => {
    const workerMod = await import('../deploy/cloudflare-worker/src/index.mjs');
    workerMod.clearTurnCredentialsCache();
    const edgeReq = new Request('https://relay.agora98.workers.dev/v1/blind/ice-servers', {
      method: 'GET',
      headers: { accept: 'application/json', 'cf-connecting-ip': '198.51.100.88' },
    });
    const edgeRes = await workerMod.default.fetch(
      edgeReq,
      {
        CLOUDFLARE_TURN_TOKEN_ID: 'test-turn-key',
        CLOUDFLARE_TURN_API_TOKEN: 'test-turn-secret',
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            iceServers: [
              {
                urls: [
                  'turn:turn.cloudflare.com:3478?transport=udp',
                  'turns:turn.cloudflare.com:5349?transport=tcp',
                ],
                username: 'edge-turn-user',
                credential: 'edge-turn-pass',
              },
            ],
          }),
        }),
      },
      {},
    );
    assert.equal(edgeRes.status, 200);
    const edgeJson = await edgeRes.json();
    assert.equal(edgeJson.ok, true);
    assert.equal(edgeJson.turn_enabled, true);
    assert.equal(meshMod.hasTurnIceServer(edgeJson.iceServers), true);

    let resp;
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      timer.unref?.();
      try {
        resp = await fetch('https://relay.agora98.workers.dev/v1/blind/ice-servers', {
          headers: { accept: 'application/json' },
          signal: ctl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      t.skip(`Offline / public internet unreachable (${err?.message ?? err})`);
      return;
    }

    if (resp.status === 429 || resp.status === 503) {
      t.skip(`Live Worker transiently rate-limited (${resp.status}); deterministic edge Worker path passed`);
      return;
    }
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.ok, true);
    assert.equal(json.turn_enabled, true, 'Live Cloudflare Worker must report turn_enabled: true');
    assert.ok(Array.isArray(json.iceServers) && json.iceServers.length >= 1);
    assert.equal(meshMod.hasTurnIceServer(json.iceServers), true, 'Live Worker must return turn:/turns: URLs');
  });

  test('webrtcPeerMesh.ts configures iceCandidatePoolSize: 4, maintain-framerate, 3M/20M bitrates, restartIce, encrypted track_meta & auto-classification, and liveMediaWebAudio.ts suppresses 2fps JPEG fallback', async () => {
    const meshSrc = rd('src/bridge/webrtcPeerMesh.ts');
    assert.match(meshSrc, /iceCandidatePoolSize\s*:\s*4/);
    assert.match(meshSrc, /degradationPreference\s*=\s*'maintain-framerate'/);
    assert.match(meshSrc, /3_000_000/);
    assert.match(meshSrc, /35_000_000/);
    assert.match(meshSrc, /\.restartIce\(\)/);

    // Encrypted track_meta & track_meta_request AES-256-GCM seal/open round-trip
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const appKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const metaPayload = {
      v: 1,
      type: 'track_meta',
      signalKind: 'track_meta',
      fromNonce: 'nonce-eridanivii',
      fromHandle: 'eridanivii',
      fromWireLeaf: 1,
      metaTracks: [
        { streamId: 'stream-cam-1', trackId: 'trk-cam-1', kind: 'camera' },
        { streamId: 'stream-scr-9', trackId: 'trk-scr-9', kind: 'screen' },
      ],
      ts: Date.now(),
    };
    const sealed = await meshMod.sealWebRtcSignal(appKey, 3, metaPayload);
    const sealedAscii = Buffer.from(sealed).toString('utf8');
    assert.ok(!sealedAscii.includes('eridanivii'), 'sealed track_meta must leak zero cleartext handle');
    assert.ok(!sealedAscii.includes('stream-scr-9'), 'sealed track_meta must leak zero streamId');

    const opened = await meshMod.openWebRtcSignal(appKey, 3, sealed);
    assert.equal(opened.type, 'track_meta');
    assert.equal(opened.fromHandle, 'eridanivii');
    assert.deepEqual(opened.metaTracks, metaPayload.metaTracks);

    const reqSealed = await meshMod.sealWebRtcSignal(appKey, 3, {
      v: 1,
      type: 'track_meta_request',
      signalKind: 'track_meta_request',
      fromNonce: 'nonce-peer',
      fromHandle: 'silverhawk',
      fromWireLeaf: 2,
      ts: Date.now(),
    });
    const reqOpened = await meshMod.openWebRtcSignal(appKey, 3, reqSealed);
    assert.equal(reqOpened.type, 'track_meta_request');

    // Instant ontrack auto-classification
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({ mediaKind: 'audio', streamId: 's-voice' }),
      'voice',
    );
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({ mediaKind: 'video', trackLabel: 'FaceTime HD Camera', streamId: 's-cam' }),
      'camera',
    );
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({ mediaKind: 'video', trackLabel: 'Entire Screen 1', streamId: 's-scr' }),
      'screen',
    );
    assert.equal(
      meshMod.classifyUntaggedRemoteTrack({
        mediaKind: 'video',
        trackLabel: '',
        existingCameraStreamId: 's-cam',
        streamId: 's-second-video',
      }),
      'screen',
    );

    // ScreenShareEngine suppresses 2fps JPEG fallback whenever WebRTC + TURN is active
    const screenEngine = new mediaMod.ScreenShareEngine(
      {
        onFrame: () => {},
        onStats: () => {},
        onThumb: () => {},
        onEnded: () => {},
      },
      {
        webrtcMesh: {
          setRelayBaseUrl: () => {},
          turnEnabled: () => true,
          isPeerMeshActive: () => true,
        },
      },
    );
    assert.equal(screenEngine.isThumbFallbackDisabled(), true);
  });
});

/* ==========================================================================
   ITEM 2 — Persistent Server Member Directory Backfill & ONLINE / OFFLINE
   ========================================================================== */
describe('Phase-10 ITEM 2: Persistent Server Member Directory (nt98.members.v5), Message Backfill & ONLINE/OFFLINE Split', () => {
  let relay;
  let baseUrl;
  let prevEventSource;
  let clientA;
  let clientB;

  before(async () => {
    prevEventSource = globalThis.EventSource;
    globalThis.EventSource = NodeEventSource;
    relay = createBlindRelayServer();
    ({ url: baseUrl } = await relay.start(0));
  });

  after(async () => {
    clientA?.stop();
    clientB?.stop();
    await relay?.stop();
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  });

  test('consoleStore.ts persists nt98.members.v5, backfills historical message senders on startup, syncs encrypted member_roster_sync with zero cleartext leakage, and ConsoleViewport renders ONLINE/OFFLINE', async () => {
    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(storeSrc, /const MEMBERS_STORAGE_KEY\s*=\s*'nt98\.members\.v5'/);
    assert.match(storeSrc, /function backfillMembersFromChannelMessages\(/);
    assert.match(storeSrc, /function backfillAllWorkspacesFromLoadedMessages\(/);
    assert.match(storeSrc, /_ctrl:\s*'member_roster_sync'/);

    const viewportSrc = rd('src/components/ConsoleViewport.tsx');
    assert.match(viewportSrc, /ONLINE — \{onlineList\(\)\.length\}/);
    assert.match(viewportSrc, /OFFLINE — \{offlineList\(\)\.length\}/);

    // Verify encrypted nt98.members.v5 persistence roundtrip for backfilled senders (eridanivii, silverhawk)
    const wsSecret = relayClientMod.generateWorkspaceSecretB64Url();
    const rosterRecords = [
      {
        handle: 'eridanivii',
        displayName: 'Eridani VII',
        avatarColor: '#2bd968',
        role: 'OWNER',
        online: true,
        voiceRoomId: null,
        micMuted: false,
        speakerDeafened: false,
        cameraOn: false,
        screenOn: false,
        speaking: false,
        firstSeenMs: 1700000000000,
        lastSeenMs: 1700000050000,
      },
      {
        handle: 'silverhawk',
        displayName: 'SilverHawk',
        avatarColor: '#38c6d9',
        role: 'MEMBER',
        online: false,
        voiceRoomId: null,
        micMuted: false,
        speakerDeafened: false,
        cameraOn: false,
        screenOn: false,
        speaking: false,
        firstSeenMs: 1700000010000,
        lastSeenMs: 1700000020000,
      },
    ];

    const encryptedDir = await relayClientMod.encryptHistorySnapshot(
      wsSecret,
      'members:srv-agora-10',
      rosterRecords,
    );
    assert.ok(!encryptedDir.includes('eridanivii'), 'encrypted nt98.members.v5 blob must hide handles');
    assert.ok(!encryptedDir.includes('silverhawk'), 'encrypted nt98.members.v5 blob must hide handles');

    const decryptedDir = await relayClientMod.decryptHistorySnapshot(
      wsSecret,
      'members:srv-agora-10',
      encryptedDir,
    );
    assert.equal(decryptedDir.length, 2);
    assert.deepEqual(
      decryptedDir.map((m) => m.handle),
      ['eridanivii', 'silverhawk'],
    );

    // Live encrypted member_roster_sync round-trip over local blind relay
    const wsId = 'srv-agora-10';
    const ctrlGroup = relayClientMod.workspaceControlGroupId(wsId);
    const receivedOnB = [];

    clientA = new relayClientMod.LiveRelayClient('eridanivii');
    clientB = new relayClientMod.LiveRelayClient('silverhawk');
    clientA.setWorkspaceSecret(wsId, wsSecret);
    clientB.setWorkspaceSecret(wsId, wsSecret);
    clientA.registerGroup('ch-general', 1, wsId);
    clientB.registerGroup('ch-general', 1, wsId);
    clientB.setHandlers({
      onControlMessage: (groupId, payload) => receivedOnB.push({ groupId, payload }),
    });

    await Promise.all([clientA.setRelayUrl(baseUrl), clientB.setRelayUrl(baseUrl)]);
    clientA.start();
    clientB.start();
    await until(() => clientA.isLive() && clientB.isLive(), 4000);

    const sent = await clientA.sendControlMessage(ctrlGroup, {
      _ctrl: 'member_roster_sync',
      workspaceId: wsId,
      members: [
        { handle: 'eridanivii', displayName: 'Eridani VII', avatarColor: '#2bd968', role: 'OWNER', lastSeenMs: Date.now() },
        { handle: 'silverhawk', displayName: 'SilverHawk', avatarColor: '#38c6d9', role: 'MEMBER', lastSeenMs: Date.now() - 60_000 },
      ],
    });
    assert.equal(sent, true);

    await until(() => receivedOnB.some((e) => e.payload._ctrl === 'member_roster_sync'));
    const syncMsg = receivedOnB.find((e) => e.payload._ctrl === 'member_roster_sync');
    assert.equal(syncMsg.groupId, ctrlGroup);
    assert.deepEqual(
      syncMsg.payload.members.map((m) => m.handle).sort(),
      ['eridanivii', 'silverhawk'],
    );

    // Audit /v1/blind/inspect to prove zero cleartext leakage
    const inspect = await (await fetch(`${baseUrl}/v1/blind/inspect`)).json();
    assert.equal(inspect.zero_plaintext_verified, true);
    assert.equal(inspect.usernames_stored, 0);
    assert.equal(inspect.persistent_db_bytes, 0);
    const rawInspect = JSON.stringify(inspect);
    for (const secretWord of ['eridanivii', 'silverhawk', 'Eridani VII', 'member_roster_sync']) {
      assert.ok(!rawInspect.includes(secretWord), `Relay inspect must never contain "${secretWord}"`);
    }
  });
});

/* ==========================================================================
   ITEM 3 — Far-Left Guild/Home Rail + Friends / DMs / Rich Profile Hub
   ========================================================================== */
describe('Phase-10 ITEM 3: GuildRail, HomeHubView, Friends / DMs / Profile & agora98://friend Links', () => {
  test('encodeFriendInviteUri & parseFriendInviteUri roundtrip 256-bit #k= fragment secrets without query leakage', async () => {
    const dmSecret = relayClientMod.generateWorkspaceSecretB64Url();
    const uri = relayClientMod.encodeFriendInviteUri({
      relayUrl: 'https://relay.agora98.workers.dev/',
      handle: '@EridaniVII',
      displayName: 'Eridani VII',
      avatarColor: '#2bd968',
      dmSecretB64Url: dmSecret,
    });

    assert.ok(uri.startsWith('agora98://friend?'), `Unexpected URI prefix: ${uri}`);
    assert.ok(uri.includes(`#k=${dmSecret}`), '256-bit DM secret must sit in #k= fragment');
    const parsedUrl = new URL(uri);
    assert.equal(parsedUrl.searchParams.get('k'), null, '#k= secret must never appear in HTTP query params');

    const decoded = relayClientMod.parseFriendInviteUri(uri);
    assert.equal(decoded.relayUrl, 'https://relay.agora98.workers.dev');
    assert.equal(decoded.handle, 'eridanivii');
    assert.equal(decoded.displayName, 'Eridani VII');
    assert.equal(decoded.avatarColor, '#2bd968');
    assert.equal(decoded.dmSecretB64Url, dmSecret);

    // Web-wrapped #agora98-friend= link must also unwrap cleanly
    const wrapped = `https://relay.agora98.workers.dev/#agora98-friend=${encodeURIComponent(uri)}`;
    const unwrapped = relayClientMod.parseFriendInviteUri(wrapped);
    assert.equal(unwrapped.handle, 'eridanivii');
    assert.equal(unwrapped.dmSecretB64Url, dmSecret);

    // Rejects short/weak DM keys
    assert.throws(() =>
      relayClientMod.encodeFriendInviteUri({
        relayUrl: 'https://relay.agora98.workers.dev',
        handle: 'eridanivii',
        displayName: 'Eridani',
        avatarColor: '#00ff66',
        dmSecretB64Url: 'shortkey',
      }),
    );

    // Live store addFriendByInviteOrHandle integration
    const addRes = await storeMod.addFriendByInviteOrHandle(uri);
    assert.equal(addRes.ok, true);
    assert.equal(addRes.friend?.handle, 'eridanivii');
    assert.ok(storeMod.friendsList().some((f) => f.handle === 'eridanivii'));
  });

  test('GuildRail.tsx and HomeHubView.tsx are wired into App.tsx with activeNavMode, friendsList, addFriendByInviteOrHandle, bio & presenceStatus', () => {
    const appSrc = rd('src/App.tsx');
    assert.match(appSrc, /import\s*\{\s*GuildRail\s*\}\s*from\s*'\.\/components\/GuildRail'/);
    assert.match(appSrc, /import\s*\{\s*HomeHubView\s*\}\s*from\s*'\.\/components\/HomeHubView'/);
    assert.match(appSrc, /<GuildRail\s*\/>/);
    assert.match(appSrc, /<HomeHubView\s*\/>/);
    assert.match(appSrc, /activeNavMode\(\)\s*===\s*'server'/);

    const railSrc = rd('src/components/GuildRail.tsx');
    assert.match(railSrc, /setActiveNavMode\('home'\)/);
    assert.match(railSrc, /setActiveNavMode\('server'\)/);
    assert.match(railSrc, /friendsList/);

    const homeSrc = rd('src/components/HomeHubView.tsx');
    assert.match(homeSrc, /addFriendByInviteOrHandle/);
    assert.match(homeSrc, /friendsList/);
    for (const st of ['online', 'idle', 'dnd', 'invisible']) {
      assert.ok(homeSrc.includes(`'${st}'`), `HomeHubView missing presenceStatus '${st}'`);
    }

    // Profile editing (including bio & presenceStatus) is consolidated in SettingsModal.tsx
    const settingsSrc = rd('src/components/SettingsModal.tsx');
    assert.match(settingsSrc, /bio:\s*profBio\(\)/);
    assert.match(settingsSrc, /presenceStatus:\s*profPresence\(\)/);
    assert.match(settingsSrc, /NT98_AVATAR_SWATCHES/);
  });
});

/* ==========================================================================
   ITEM 4 — Single Green `✓` Receipt Without Right-Hand Timestamp
   ========================================================================== */
describe('Phase-10 ITEM 4: Clean Single Green `✓` Receipt Without Duplicate Right-Hand Timestamp', () => {
  test('ConsoleViewport.tsx, MobileAppShell.tsx, PopoutShell.tsx & prototype/nt98-live-demo.html keep [HH:MM:SS] on left and strictly single `✓` on right', () => {
    const viewport = rd('src/components/ConsoleViewport.tsx');
    const mobile = rd('src/components/MobileAppShell.tsx');
    const popout = rd('src/components/PopoutShell.tsx');
    const proto = rd('prototype/nt98-live-demo.html');

    for (const [label, src] of [
      ['ConsoleViewport.tsx', viewport],
      ['MobileAppShell.tsx', mobile],
      ['PopoutShell.tsx', popout],
    ]) {
      assert.match(src, /\[\{msg\.timestampHms\}\]/, `${label} must render left [HH:MM:SS] timestamp`);
      assert.match(src, /class="nt98-single-check"/, `${label} must render .nt98-single-check`);
      assert.match(src, />\s*✓\s*<\/span>/, `${label} must render strictly single ✓`);
      assert.doesNotMatch(
        src,
        /✓\s*\{msg\.firstSeenHms\}|\{msg\.firstSeenHms\}\s*✓/,
        `${label} must not render duplicate right-hand timestamp next to ✓`,
      );
    }

    assert.match(proto, /tsSpan\.textContent\s*=\s*'\['\s*\+\s*msg\.ts\s*\+\s*'\]'/);
    assert.match(proto, /badge\.textContent\s*=\s*['"](?:\\u2713|✓)['"]/);
    assert.doesNotMatch(proto, /badge\.textContent\s*=\s*['"](?:\\u2713|✓)\s+['"]\s*\+\s*msg\.receipt\.displayTime/);
  });
});

/* ==========================================================================
   ITEM 5 — Close Button Exits by Default + Native macOS Traffic Lights
   ========================================================================== */
describe('Phase-10 ITEM 5: Native macOS Overlay Traffic Lights & Exit-on-Close Default', () => {
  test('tauri.macos.conf.json configures Overlay traffic lights; state.rs defaults close_to_tray_enabled=false; lib.rs exits main & closes popouts independently; TitleBar.tsx uses 78px inset + SVG circles', () => {
    const macConfPath = path.join(ROOT, 'src-tauri', 'tauri.macos.conf.json');
    assert.ok(existsSync(macConfPath), 'src-tauri/tauri.macos.conf.json must exist');
    const macConf = JSON.parse(rd('src-tauri/tauri.macos.conf.json'));
    const mainWin = macConf.app?.windows?.[0];
    assert.ok(mainWin, 'tauri.macos.conf.json must configure main window');
    assert.equal(mainWin.label, 'main');
    assert.equal(mainWin.decorations, true);
    assert.equal(mainWin.titleBarStyle, 'Overlay');
    assert.equal(mainWin.hiddenTitle, true);
    assert.equal(typeof mainWin.trafficLightPosition?.x, 'number');
    assert.equal(typeof mainWin.trafficLightPosition?.y, 'number');

    const stateRs = rd('src-tauri/src/state.rs');
    assert.match(stateRs, /close_to_tray_enabled:\s*AtomicBool::new\(false\)/);

    const libRs = rd('src-tauri/src/lib.rs');
    assert.match(libRs, /if window\.label\(\)\s*==\s*"main"/);
    assert.match(libRs, /if close_to_tray\s*\{[\s\S]*?api\.prevent_close\(\)[\s\S]*?\}\s*else\s*\{\s*app_handle\.exit\(0\);/);

    const titleBar = rd('src/components/TitleBar.tsx');
    assert.match(titleBar, /is-macos-tauri/);
    assert.match(titleBar, /<svg[^>]*>[\s\S]*?<circle[^>]*fill="#ff5f57"/);
    assert.match(titleBar, /<circle[^>]*fill="#febc2e"/);
    assert.match(titleBar, /<circle[^>]*fill="#28c840"/);
    assert.doesNotMatch(stripComments(titleBar), /border-radius|borderRadius/i);

    const css = rd('src/styles/win98-black.css');
    assert.match(css, /\.nt98-titlebar\.is-macos-tauri\s*\{\s*padding-left:\s*78px;/);
  });
});

/* ==========================================================================
   ITEMS 6 & 7 — UI Scale 80%–150%, computeScaledMinBounds, @container & contain
   ========================================================================== */
describe('Phase-10 ITEMS 6 & 7: Global UI Scale (80%–150%), computeScaledMinBounds, @container & object-fit: contain', () => {
  test('computeScaledMinBounds scales accurately across 0.80, 1.0, 1.25, 1.50 and clamps out-of-range inputs', () => {
    const b080 = storeMod.computeScaledMinBounds(0.80);
    assert.deepEqual(b080, {
      sidebarMinW: Math.round(230 * 0.8),
      centerMinW: Math.round(360 * 0.8),
      rightMinW: Math.round(250 * 0.8),
      stageVideoMinH: Math.round(280 * 0.8),
      stageVoiceMinH: Math.round(92 * 0.8),
      tileMinW: Math.round(240 * 0.8),
      tileMinH: Math.round(170 * 0.8),
    });

    const b100 = storeMod.computeScaledMinBounds(1.0);
    assert.deepEqual(b100, {
      sidebarMinW: 230,
      centerMinW: 360,
      rightMinW: 250,
      stageVideoMinH: 280,
      stageVoiceMinH: 92,
      tileMinW: 240,
      tileMinH: 170,
    });

    const b125 = storeMod.computeScaledMinBounds(1.25);
    assert.deepEqual(b125, {
      sidebarMinW: Math.round(230 * 1.25),
      centerMinW: Math.round(360 * 1.25),
      rightMinW: Math.round(250 * 1.25),
      stageVideoMinH: Math.round(280 * 1.25),
      stageVoiceMinH: Math.round(92 * 1.25),
      tileMinW: Math.round(240 * 1.25),
      tileMinH: Math.round(170 * 1.25),
    });

    const b150 = storeMod.computeScaledMinBounds(1.50);
    assert.deepEqual(b150, {
      sidebarMinW: Math.round(230 * 1.5),
      centerMinW: Math.round(360 * 1.5),
      rightMinW: Math.round(250 * 1.5),
      stageVideoMinH: Math.round(280 * 1.5),
      stageVoiceMinH: Math.round(92 * 1.5),
      tileMinW: Math.round(240 * 1.5),
      tileMinH: Math.round(170 * 1.5),
    });

    // Clamping verification
    assert.deepEqual(storeMod.computeScaledMinBounds(0.25), b080);
    assert.deepEqual(storeMod.computeScaledMinBounds(3.0), b150);
  });

  test('win98-black.css applies root UI scale + @container button compaction, and MediaStreamVideo.tsx defaults object-fit to contain', () => {
    const css = rd('src/styles/win98-black.css');
    assert.match(css, /font-size:\s*calc\(16px\s*\*\s*var\(--nt98-ui-scale,\s*1\)\);/);
    assert.match(css, /container-type:\s*inline-size;/);
    assert.match(css, /@container\s*\(max-width:\s*340px\)/);
    assert.match(css, /@container\s*\(max-width:\s*260px\)/);

    const videoSrc = rd('src/components/MediaStreamVideo.tsx');
    assert.match(videoSrc, /const fitMode\s*=\s*\(\)\s*=>\s*props\.fit\s*\?\?\s*'contain'/);
    assert.match(videoSrc, /'object-fit':\s*fitMode\(\)/);
  });
});

/* ==========================================================================
   ITEMS 8 & 9 — Magnetic Tiling WM & True OS Pop-Outs (📌 Pin & 👻 Ghost Bar)
   ========================================================================== */
describe('Phase-10 ITEMS 8 & 9: Magnetic Tiling Window Manager & Multi-Window OS Pop-Outs', () => {
  test('parsePopoutQuery & PopoutWindowManager support headless inline-fallback + live BroadcastChannel snapshot/action/close sync', async () => {
    assert.deepEqual(popoutMod.parsePopoutQuery('?popout=stage&target=main&title=Stage'), {
      isPopout: true,
      kind: 'stage',
      targetId: 'main',
      title: 'Stage',
    });
    assert.deepEqual(popoutMod.parsePopoutQuery('?popout=chat&target=general-console&title=General'), {
      isPopout: true,
      kind: 'chat',
      targetId: 'general-console',
      title: 'General',
    });
    assert.equal(popoutMod.parsePopoutQuery('?popout=unknown'), null);
    assert.equal(popoutMod.parsePopoutQuery(''), null);

    const mgr = new popoutMod.PopoutWindowManager();
    const receivedActions = [];
    const receivedSnapshots = [];
    let forceClosed = false;

    const unsub = mgr.onPopoutAction((act) => receivedActions.push(act));
    const opened = await mgr.openPopout({
      kind: 'stage',
      targetId: 'main',
      title: 'AGORA98 Stage',
    });
    assert.equal(opened.mode, 'inline-fallback');
    assert.equal(opened.windowLabel, 'popout-stage-main');

    const child = mgr.connectAsPopoutChild(opened.windowLabel, {
      onSnapshot: (snap) => receivedSnapshots.push(snap),
      onRemoteStream: () => {},
      onForceClose: () => {
        forceClosed = true;
      },
    });

    try {
      const sampleSnapshot = {
        activeChannelName: 'general',
        messages: [],
        liveTypers: [],
        transfers: [],
        callActive: true,
        micMuted: false,
        speakerDeafened: false,
        cameraActive: true,
        screenActive: false,
        uiScale: 1.25,
        themePreset: 'balanced',
        accentIntensity: 'subtle',
      };
      mgr.broadcastSnapshot(sampleSnapshot);
      await until(() => receivedSnapshots.some((s) => s.uiScale === 1.25 && s.callActive === true));

      child.sendAction('send-msg', { text: 'hello from OS popout!' });
      await until(() =>
        receivedActions.some(
          (a) => a.type === 'send-msg' && a.windowLabel === 'popout-stage-main',
        ),
      );

      await mgr.closeAndDockBack(opened.windowLabel);
      await until(() => forceClosed === true);
    } finally {
      unsub();
      child.dispose();
      mgr.dispose();
    }
  });

  test('3-Column (Part 1, Part 2 [2A/2B], Part 3) Moveable Workspace, Magnetic Drag & Split Removal, Call-Gated Camera, Symmetric StatusBar & PopoutShell (Pin + Ghost Bar 0.04)', async () => {
    const appSrc = rd('src/App.tsx');
    // Magnetic drag-and-drop is completely removed
    assert.doesNotMatch(appSrc, /MAGNETIC_DRAG_THRESHOLD_PX/);
    assert.doesNotMatch(appSrc, /data-magnetic-tile/);
    assert.doesNotMatch(appSrc, /commitMagneticTileDrop/);
    assert.doesNotMatch(appSrc, /nt98-magnetic-zone/);

    // New 3-column (part1, part2, part3) workspace + vertical 2A/2B stacking
    assert.match(appSrc, /data-workspace-part="part1"/);
    assert.match(appSrc, /data-workspace-part="part2"/);
    assert.match(appSrc, /data-workspace-part="part3"/);
    assert.match(appSrc, /data-column-order=/);

    // parsePopoutQuery supports part1, part2, and part3 OS pop-out windows
    for (const k of ['part1', 'part2', 'part3', 'stage', 'chat', 'files', 'tile']) {
      const parsed = popoutMod.parsePopoutQuery(`?popout=${k}&target=main&title=Test`);
      assert.equal(parsed?.kind, k);
    }

    // Store column swapping, vertical 2A/2B swap, and call-gated camera/screen ("bread needs fire")
    storeMod.updateLayoutConfig({ columnOrder: ['part1', 'part2', 'part3'], mediaStageDock: 'top' });
    storeMod.shiftWorkspaceColumn('part1', 1);
    assert.deepEqual(storeMod.layoutConfig().columnOrder, ['part2', 'part1', 'part3']);
    storeMod.swapWorkspaceColumns('part2', 'part3');
    assert.deepEqual(storeMod.layoutConfig().columnOrder, ['part3', 'part1', 'part2']);
    storeMod.swapPart2VerticalOrder();
    assert.equal(storeMod.layoutConfig().mediaStageDock, 'bottom');
    storeMod.swapPart2VerticalOrder();
    assert.equal(storeMod.layoutConfig().mediaStageDock, 'top');
    storeMod.updateLayoutConfig({ columnOrder: ['part1', 'part2', 'part3'] });

    // Camera cannot turn on when not in a voice call
    if (storeMod.callActive()) await storeMod.leaveVoiceRoom();
    assert.equal(storeMod.callActive(), false);
    await storeMod.toggleCameraActive();
    assert.equal(storeMod.localCameraStream(), null);

    // Symmetric StatusBar alignment anchors on #general > and Send ↵
    const viewportRaw = rd('src/components/ConsoleViewport.tsx');
    const statusBarRaw = rd('src/components/StatusBar.tsx');
    assert.match(viewportRaw, /data-status-align-start="true"/);
    assert.match(viewportRaw, /data-status-align-end="true"/);
    assert.match(statusBarRaw, /data-status-align-start="true"/);
    assert.match(statusBarRaw, /data-status-align-end="true"/);

    if (existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-main.json'))) {
      const mainCap = JSON.parse(rd('src-tauri/capabilities/desktop-main.json'));
      const popCap = JSON.parse(rd('src-tauri/capabilities/desktop-popout.json'));
      const androidCap = JSON.parse(rd('src-tauri/capabilities/android.json'));
      assert.ok(mainCap.windows.includes('main'));
      assert.ok(mainCap.permissions.includes('core:webview:allow-create-webview-window'));
      assert.ok(popCap.windows.includes('popout-*'));
      assert.ok(popCap.permissions.includes('core:window:allow-set-always-on-top'));
      assert.deepEqual(androidCap.platforms, ['android']);
      assert.ok(!androidCap.permissions.includes('core:tray:default'));
      assert.ok(!androidCap.permissions.includes('core:webview:allow-create-webview-window'));
    } else {
      const cap = JSON.parse(rd('src-tauri/capabilities/default.json'));
      assert.deepEqual(cap.windows, ['*']);
      assert.ok(cap.permissions.includes('core:window:allow-set-always-on-top'));
      assert.ok(cap.permissions.includes('core:webview:allow-create-webview-window'));
    }

    const popoutShellSrc = rd('src/components/PopoutShell.tsx');
    assert.match(popoutShellSrc, /ipcStartDragging/);
    assert.match(popoutShellSrc, /ipcSetAlwaysOnTop/);
    assert.match(popoutShellSrc, /Pin On Top/);
    assert.match(popoutShellSrc, /Ghost Bar/);
    assert.match(popoutShellSrc, /is-ghost/);
    assert.match(popoutShellSrc, /props\.kind === 'part1'/);
    assert.match(popoutShellSrc, /props\.kind === 'part2'/);
    assert.match(popoutShellSrc, /props\.kind === 'part3'/);

    const css = rd('src/styles/win98-black.css');
    assert.doesNotMatch(css, /\.nt98-magnetic-zone/);
    assert.doesNotMatch(css, /\.nt98-rightdock-body\.is-split/);
    assert.match(css, /\.nt98-popout-topbar\.is-ghost\s*\{\s*opacity:\s*0\.04;/);
  });
});

/* ==========================================================================
   ITEM 10 — Dedicated Android Mobile App Layout (Unified 3-Tab Shell)
   ========================================================================== */
describe('Phase-10 ITEM 10: Unified 3-Tab Android Mobile App Shell (Messages | Servers | You + Expandable Call Sheet)', () => {
  test('index.html has viewport-fit=cover, AndroidManifest.xml has adjustResize, and MobileAppShell.tsx implements unified 3-tab navigation, dmThreadsAll, openFriendDm, callFriend, expandable Call Sheet, persistent Mini-Call Bar, safe-area insets, 48px tap targets & 0px geometry', () => {
    const html = rd('index.html');
    assert.match(html, /viewport-fit=cover/);

    const manifest = rd('src-tauri/gen/android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android:windowSoftInputMode="adjustResize"/);

    const mobileSrc = rd('src/components/MobileAppShell.tsx');
    for (const tabId of ['messages', 'servers', 'you']) {
      assert.match(
        mobileSrc,
        new RegExp(`id:\\s*'${tabId}'`),
        `MobileAppShell.tsx missing unified bottom tab '${tabId}'`,
      );
    }
    for (const retiredTabId of ['dms', 'call', 'profile']) {
      assert.doesNotMatch(
        mobileSrc,
        new RegExp(`id:\\s*'${retiredTabId}'`),
        `MobileAppShell.tsx must not define retired bottom tab '${retiredTabId}'`,
      );
    }
    assert.match(mobileSrc, /dmThreadsAll\(\)/);
    assert.match(mobileSrc, /openFriendDm\(/);
    assert.match(mobileSrc, /callFriend\(/);
    assert.match(mobileSrc, /mobileCallSheetExpanded\(\)/);
    assert.match(mobileSrc, /setMobileCallSheetExpanded\(/);
    assert.match(mobileSrc, /In E2EE Call/);
    assert.match(mobileSrc, /env\(safe-area-inset-top/);
    assert.match(mobileSrc, /env\(safe-area-inset-bottom/);
    assert.match(mobileSrc, /'min-height':\s*'48px'/);
    assert.match(mobileSrc, /'font-size':\s*'16px'/);
    assert.doesNotMatch(stripComments(mobileSrc), /border-radius|borderRadius/i);
  });
});

/* ==========================================================================
   UI LEAD FIXES 1–6 — Desktop Min Size Lock, macOS Titlebar/Traffic Lights,
   Desktop Never Morphs Into Mobile UI, Deduped ServerSidebar, Horizontal
   Docked Call Toolbar & 100% Uncropped Aspect-Ratio Video Across Platforms
   ========================================================================== */
describe('UI Lead Fixes 1–6: Desktop Min Window Lock, macOS Chrome, Desktop-Only Layout, Deduped Sidebar, Horizontal Call Controls & Full-Frame Video', () => {
  test('Fixes 1 & 2: tauri.conf.json, tauri.macos.conf.json, lib.rs & TitleBar.tsx enforce 960x600 min size on Windows/macOS/Linux and protect macOS traffic lights + drag region', () => {
    const baseConf = JSON.parse(rd('src-tauri/tauri.conf.json'));
    const macConf = JSON.parse(rd('src-tauri/tauri.macos.conf.json'));
    const baseWin = baseConf.app?.windows?.[0];
    const macWin = macConf.app?.windows?.[0];

    assert.equal(baseWin.minWidth, 960);
    assert.equal(baseWin.minHeight, 600);
    // Crucial RFC 7396 Tauri v2 array-merge regression check: macOS window entry MUST carry minWidth & minHeight
    assert.equal(macWin.minWidth, 960);
    assert.equal(macWin.minHeight, 600);
    assert.equal(macWin.width, 1280);
    assert.equal(macWin.height, 800);
    assert.equal(macWin.backgroundColor, '#000000');

    if (existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-main.json'))) {
      const mainCap = JSON.parse(rd('src-tauri/capabilities/desktop-main.json'));
      assert.ok(mainCap.permissions.includes('core:window:allow-set-min-size'));
    } else {
      const cap = JSON.parse(rd('src-tauri/capabilities/default.json'));
      assert.ok(cap.permissions.includes('core:window:allow-set-min-size'));
    }

    const libRs = rd('src-tauri/src/lib.rs');
    assert.match(libRs, /DESKTOP_MIN_W:\s*f64\s*=\s*960\.0/);
    assert.match(libRs, /DESKTOP_MIN_H:\s*f64\s*=\s*600\.0/);
    assert.match(libRs, /set_min_size\(Some\(tauri::LogicalSize::new\(/);

    const titleBar = rd('src/components/TitleBar.tsx');
    assert.match(titleBar, /class="nt98-pixel-icon"[^>]*data-tauri-drag-region/);
    assert.match(titleBar, /onDblClick=/);

    const css = rd('src/styles/win98-black.css');
    assert.match(
      css,
      /\.nt98-shell\.is-desktop\s*\{[\s\S]*?min-width:\s*0;\s*min-height:\s*0;/,
    );
    assert.match(css, /@media\s*\(max-width:\s*959px\)\s*\{[\s\S]*?\.nt98-shell\.is-desktop\s+\.nt98-dock-center/);
    assert.match(css, /@media\s*\(max-height:\s*599px\)\s*\{[\s\S]*?\.nt98-shell\.is-desktop\s+\.nt98-dock-stage/);
    assert.match(css, /min-height:\s*max\(1\.75rem,\s*28px\);/);
  });

  test('Fix 3: Desktop app never switches into MobileAppShell on narrow pixel width; isMobilePlatform activates only on Android / mobile handheld', () => {
    assert.equal(ipcMod.DESKTOP_MIN_WINDOW_WIDTH, 960);
    assert.equal(ipcMod.DESKTOP_MIN_WINDOW_HEIGHT, 600);
    assert.equal(ipcMod.isMobilePlatform(), false);
    assert.equal(storeMod.isMobileViewport(), false);

    const storeSrc = rd('src/state/consoleStore.ts');
    assert.doesNotMatch(
      stripComments(storeSrc),
      /viewportWidth\(\)\s*<\s*820/,
      'Desktop viewport width must never trigger MobileAppShell',
    );
    assert.match(
      storeSrc,
      /const isMobileViewport\s*=\s*createMemo(?:<boolean>)?\(\s*\(\)\s*=>\s*(?:isMobilePlatform\(\)|isMobilePlatform\(\)\s*\|\|\s*\(!isTauriRuntime\(\)\s*&&)/,
    );
  });

  test('Fix 4: ServerSidebar.tsx removes duplicate server switcher list and Create/Join server buttons (handled exclusively by GuildRail)', () => {
    const sidebarSrc = stripComments(rd('src/components/ServerSidebar.tsx'));
    assert.doesNotMatch(sidebarSrc, /nt98-server-list/);
    assert.doesNotMatch(sidebarSrc, /nt98-server-tab/);
    assert.doesNotMatch(sidebarSrc, /nt98-server-actions-row/);
    assert.doesNotMatch(sidebarSrc, /openGettingStartedModal\('create'\)/);
    assert.doesNotMatch(sidebarSrc, /openGettingStartedModal\('join'\)/);
    assert.match(sidebarSrc, /nt98-server-header-card/);
  });

  test('Fix 5: .nt98-toolbar-row does NOT use container-type: inline-size (preventing 0px vertical button collapse), and Call Controls dock horizontally below stage canvas', () => {
    const css = stripComments(rd('src/styles/win98-black.css'));
    // Extract every selector block that sets container-type: inline-size
    const containerBlocks = css.match(/[^{}]+\{[^}]*container-type:\s*inline-size[^}]*\}/g) ?? [];
    assert.ok(containerBlocks.length >= 1, 'Expected panel container-type rules');
    for (const block of containerBlocks) {
      assert.doesNotMatch(
        block,
        /\.nt98-toolbar-row/,
        '.nt98-toolbar-row must never have container-type: inline-size (collapses shrink-to-fit toolbars vertically)',
      );
    }
    assert.match(css, /\.nt98-console-column\s*\{[^}]*flex:\s*1\s+1\s+0;[^}]*width:\s*100%;/);
    assert.match(css, /\.nt98-sidebar\s*\{[^}]*width:\s*100%;/);
    assert.match(css, /\.nt98-rightdock\s*\{[^}]*width:\s*100%;/);
    assert.match(css, /\.nt98-stage\s*\{[\s\S]*?flex-direction:\s*column;/);
    assert.match(css, /\.nt98-stage-floating-toolbar\.is-docked\s*\{[\s\S]*?position:\s*static;/);

    const stageSrc = rd('src/components/LiveVoiceScreenDeck.tsx');
    assert.doesNotMatch(
      stageSrc,
      /renderCallControlsToolbar/,
      'Bottom call controls bar must not appear inside docked main-window LiveVoiceScreenDeck',
    );
    const popoutSrc = rd('src/components/PopoutShell.tsx');
    assert.match(
      popoutSrc,
      /nt98-popout-media-controls/,
      'Bottom call controls bar appears exclusively when stage/tile is popped out into PopoutShell',
    );
  });

  test('Fix 6: 16:9 (1920x1080) and native-ratio camera + screen share streams auto-fit 100% uncropped with zero vertical clipping across Desktop & Android', () => {
    const stageSrc = rd('src/components/LiveVoiceScreenDeck.tsx');
    assert.match(stageSrc, /const DEFAULT_TILE_HEIGHT\s*=\s*0;/);
    assert.match(stageSrc, /export function mediaStageHasVideo\(\):\s*boolean/);
    assert.match(stageSrc, /nt98-stage-voice-strip/);
    assert.match(stageSrc, /onIntrinsicSize=/);

    const videoSrc = rd('src/components/MediaStreamVideo.tsx');
    assert.match(videoSrc, /onIntrinsicSize\?:\s*\(width:\s*number,\s*height:\s*number\)\s*=>\s*void/);
    assert.match(videoSrc, /'max-width':\s*'100%'/);
    assert.match(videoSrc, /'max-height':\s*'100%'/);

    const mobileSrc = rd('src/components/MobileAppShell.tsx');
    assert.match(mobileSrc, /onIntrinsicSize=/);
    assert.match(mobileSrc, /'max-height':\s*'56dvh'/);

    const css = stripComments(rd('src/styles/win98-black.css'));
    assert.match(css, /\.nt98-stage-scroll\.is-autofit\s*\{[\s\S]*?overflow:\s*hidden;/);
    assert.match(css, /\.nt98-stage-grid\.is-autofit\[data-tile-count='1'\]/);
  });
});

/* ==========================================================================
   UI LEAD AUDIT + 2x QA HARDENING REGRESSION SUITE
   (Windows, macOS, Linux & Android — 13 Initial Bugs + QA Pass #1 + QA Pass #2)
   ========================================================================== */
describe('UI Lead Audit + 2x QA Hardening Regression Suite (Desktop & Android)', () => {
  test('tokens.css scopes [data-accent="classic"] per theme, distinguishes Amber warn from accent, enforces Monochrome/Off zero-color overrides & orders z-index layers', () => {
    const tokens = stripComments(rd('src/styles/tokens.css'));
    assert.match(tokens, /\[data-theme='amber'\]\[data-accent='classic'\]/);
    assert.match(tokens, /\[data-theme='cyan'\]\[data-accent='classic'\]/);
    assert.match(tokens, /\[data-theme='monochrome'\]\[data-accent='classic'\]/);
    assert.match(tokens, /\[data-theme='amber'\]\s*\{[\s\S]*?--nt98-status-warn:\s*#ff7324;/);
    assert.match(tokens, /\[data-theme='monochrome'\]\s*\{[\s\S]*?--nt98-status-warn:\s*#a8a8a8;/);
    assert.match(tokens, /\[data-accent='off'\]\s*\{[\s\S]*?--nt98-status-warn:\s*#a8a8a8;/);
    assert.match(tokens, /--nt98-z-floating-stage:\s*120;/);
    assert.match(tokens, /--nt98-z-popover:\s*180;/);
    assert.match(tokens, /--nt98-z-dropdown:\s*425;/);
  });

  test('win98-black.css prevents .win98-btn:active width-jump, elevates device popover above splitters/chat, keeps desktop titlebar above modal backdrops, and styles sharp Win98 form controls', () => {
    const css = stripComments(rd('src/styles/win98-black.css'));
    assert.match(css, /--nt98-btn-py:/);
    assert.match(css, /--nt98-btn-px:/);
    assert.match(css, /\.nt98-dock-left:has\(\.nt98-device-popover\)\s*\{\s*z-index:\s*var\(--nt98-z-popover/);
    assert.match(css, /\.nt98-shell\.is-desktop\s*>\s*\.nt98-titlebar\s*\{[\s\S]*?z-index:\s*calc\(var\(--nt98-z-modal/);
    assert.match(css, /\.nt98-shell\.is-desktop\s+\.nt98-modal-backdrop\s*\{\s*top:\s*calc\(max\(1\.75rem,\s*28px\)\s*\+\s*2px\);/);
    assert.match(css, /\.nt98-range::-webkit-slider-runnable-track/);
    assert.match(css, /\.nt98-range::-moz-range-track/);
    assert.match(css, /input\[type='checkbox'\]\s*\{[\s\S]*?appearance:\s*none;/);
    assert.match(css, /select\.nt98-select,\s*select\.nt98-text-input\s*\{[\s\S]*?appearance:\s*none;/);

    for (const modalFile of [
      'src/components/SettingsModal.tsx',
      'src/components/GettingStartedModal.tsx',
      'src/components/ProfileSetupModal.tsx',
      'src/components/RelaySettingsModal.tsx',
      'src/components/UncappedScreenShareModal.tsx',
      'src/components/CryptoInspectorModal.tsx',
    ]) {
      const src = rd(modalFile);
      assert.match(
        src,
        /calc\(100dvh - max\(1\.75rem, 28px\) - 26px\)/,
        `${modalFile} must fit cleanly inside 960x600 desktop window below titlebar`,
      );
      assert.match(
        src,
        /env\(safe-area-inset-left,\s*0px\)/,
        `${modalFile} mobile backdrop must respect landscape display cutouts`,
      );
    }
  });

  test('Multi-window PopoutShell routes messages & keystrokes by channelId/byTargetId, supports SouthEast resize grip, and shouldMirrorCameraStream avoids mirroring rear/OBS cameras', () => {
    const devModSrc = rd('src/bridge/deviceManager.ts');
    assert.match(devModSrc, /export function shouldMirrorCameraStream\(/);

    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(storeSrc, /byTargetId/);
    assert.match(storeSrc, /resolvePopoutTargetChannelId/);
    assert.match(storeSrc, /commitPopoutMessageForChannel/);
    assert.match(storeSrc, /handlePopoutKeystrokeForChannel/);

    const popoutSrc = rd('src/components/PopoutShell.tsx');
    assert.match(popoutSrc, /snapshot\(\)\.byTargetId\?\.\[props\.targetId\]/);
    assert.match(popoutSrc, /channelId:\s*props\.targetId/);
    assert.match(popoutSrc, /nt98-popout-resize-grip/);
    assert.match(popoutSrc, /snapshot\(\)\.speakerDeafened/);

    if (existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-popout.json'))) {
      const popCap = JSON.parse(rd('src-tauri/capabilities/desktop-popout.json'));
      const mainCap = JSON.parse(rd('src-tauri/capabilities/desktop-main.json'));
      assert.ok(popCap.permissions.includes('core:window:allow-start-resize-dragging'));
      assert.ok(mainCap.permissions.includes('core:window:allow-start-resize-dragging'));
    } else {
      const cap = JSON.parse(rd('src-tauri/capabilities/default.json'));
      assert.ok(cap.permissions.includes('core:window:allow-start-resize-dragging'));
    }

    // Docked LiveVoiceScreenDeck must not force inline stageMinHeightStyle on docked section (prevents 960x600 @ 150% toolbar clip)
    const stageSrc = rd('src/components/LiveVoiceScreenDeck.tsx');
    assert.doesNotMatch(
      stageSrc,
      /class="nt98-media-deck nt98-stage nt98-stage-panel win98-inset"\s+style=\{stageMinHeightStyle\(\)\}/,
    );
  });

  test('Android Edge-to-Edge dark system bars, CAMERA permission, shortEdges cutout theme, resizes-content IME, persistent Send keyboard & first-run Back guard', () => {
    const html = rd('index.html');
    assert.match(html, /interactive-widget=resizes-content/);

    const manifest = rd('src-tauri/gen/android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android\.permission\.CAMERA/);

    const activityKt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(activityKt, /SystemBarStyle\.dark\(Color\.BLACK\)/);
    assert.match(activityKt, /WindowInsetsCompat\.Type\.systemBars\(\)\s*or\s*WindowInsetsCompat\.Type\.displayCutout\(\)/);
    assert.match(activityKt, /WindowInsetsCompat\.CONSUMED/);

    const dayTheme = rd('src-tauri/gen/android/app/src/main/res/values/themes.xml');
    const nightTheme = rd('src-tauri/gen/android/app/src/main/res/values-night/themes.xml');
    assert.match(dayTheme, /shortEdges/);
    assert.match(nightTheme, /shortEdges/);

    const mobileSrc = rd('src/components/MobileAppShell.tsx');
    assert.match(mobileSrc, /lastViewportWidth/);
    assert.match(mobileSrc, /composerInputRef/);
    assert.match(mobileSrc, /class="nt98-range"/);
  });

  test('Unified UserProfileHardwareDock (with Screen Share & Universal Status), Decluttered Headers, Permanent Collapsible RightDockPanel, Auto-Scrolling Live Preview Deck & Purposeful MenuBar', () => {
    const dockSrc = rd('src/components/UserProfileHardwareDock.tsx');
    assert.match(dockSrc, /nt98-user-dock-presence-select/);
    assert.match(dockSrc, /setScreenShareModalOpen\(true\)/);
    assert.match(dockSrc, /stopUncappedScreenShare\(\)/);

    const serverSidebarSrc = rd('src/components/ServerSidebar.tsx');
    const homeSrc = rd('src/components/HomeHubView.tsx');
    assert.match(serverSidebarSrc, /<UserProfileHardwareDock\s*\/>/);
    assert.match(homeSrc, /<UserProfileHardwareDock\s*\/>/);
    assert.match(homeSrc, /<RightDockPanel\s+mode="dm"/);
    assert.match(homeSrc, /<Nt98Icon\s+name="phone"\s*\/>/);
    assert.match(homeSrc, /<span>Call<\/span>/);

    const viewportSrc = stripComments(rd('src/components/ConsoleViewport.tsx'));
    assert.doesNotMatch(viewportSrc, /startVoiceOnlyCall/);
    assert.doesNotMatch(viewportSrc, /startVideoCall/);
    assert.match(viewportSrc, /<LivePreviewDeck\s+streams=\{combinedLiveStreams\(\)\}\s*\/>/);
    assert.doesNotMatch(viewportSrc, /liveStreamsScrollRef/);
    assert.doesNotMatch(viewportSrc, /is-split/);
    assert.match(viewportSrc, /class="nt98-rightdock-body is-members"/);
    assert.match(viewportSrc, /class="nt98-rightdock-body is-files"/);
    assert.match(viewportSrc, /aria-label="Collapse Right Panel"/);

    const css = stripComments(rd('src/styles/win98-black.css'));
    assert.match(css, /\.nt98-live-deck-streams\s*\{[^}]*justify-content:\s*flex-start;/);
    assert.match(css, /\.nt98-live-streams-stack\s*\{[^}]*margin-top:\s*auto;[^}]*margin-bottom:\s*auto;/);

    const menuSrc = stripComments(rd('src/components/MenuBar.tsx'));
    assert.doesNotMatch(menuSrc, /Show Member List/);
    assert.doesNotMatch(menuSrc, /startVoiceOnlyCall/);
    assert.doesNotMatch(menuSrc, /startVideoCall/);
    assert.doesNotMatch(menuSrc, /UDP Jitter Test/);
    assert.match(menuSrc, /AI Noise Suppression \(RNNoise\)/);
    assert.match(menuSrc, /Screen Share Quality & Capture Defaults/);
  });
});

/* ==========================================================================
   ui-ux-pro-max Navigation, Invite Consolidation & Monochrome Icon Coherence
   ========================================================================== */
describe('ui-ux-pro-max Navigation, Invite Consolidation & Monochrome SVG Coherence Audit', () => {
  test('1. Home/DM navigation is deduplicated: GuildRail [98] is sole top-level Home switch (unread-DM-only badge), Home sidebar has Friends + permanent DM list only, and Server right-dock removes "+ New DM" picker', () => {
    const railSrc = stripComments(rd('src/components/GuildRail.tsx'));
    assert.match(railSrc, /setActiveNavMode\('home'\)/);
    assert.match(railSrc, /<Show when=\{totalUnreadDms\(\)\s*>\s*0\}>/);
    assert.doesNotMatch(railSrc, /nt98-guild-settings-btn/);

    const menuSrc = stripComments(rd('src/components/MenuBar.tsx'));
    assert.doesNotMatch(menuSrc, /Home & Direct Messages/);
    assert.doesNotMatch(menuSrc, /selectHomeDms\(/);

    const homeSrc = stripComments(rd('src/components/HomeHubView.tsx'));
    assert.doesNotMatch(homeSrc, /selectHomeDms\(/);
    assert.doesNotMatch(homeSrc, /selectHomeProfile\(/);
    assert.doesNotMatch(homeSrc, /homeSubView\(\)\s*===\s*'profile'/);
    assert.match(homeSrc, /when=\{friendsTab\(\)\s*(?:!==|===)\s*'add'\}/);
    assert.match(homeSrc, /<PanelSplitter/);

    const viewportSrc = stripComments(rd('src/components/ConsoleViewport.tsx'));
    assert.doesNotMatch(viewportSrc, /\+ New DM/);
    assert.doesNotMatch(viewportSrc, /nt98-dm-picker/);
  });

  test('2. Server Invite is consolidated to ONE location (Active Server Header Card on Desktop & Android) opening the focused Invite-to-Server dialog', () => {
    const serverSidebar = stripComments(rd('src/components/ServerSidebar.tsx'));
    const mobileShell = stripComments(rd('src/components/MobileAppShell.tsx'));
    const viewport = stripComments(rd('src/components/ConsoleViewport.tsx'));
    const menuBar = stripComments(rd('src/components/MenuBar.tsx'));
    const statusBar = stripComments(rd('src/components/StatusBar.tsx'));
    const settingsModal = stripComments(rd('src/components/SettingsModal.tsx'));
    const inviteModal = stripComments(rd('src/components/RelaySettingsModal.tsx'));

    assert.match(serverSidebar, /setRelayModalOpen\(true\)/);
    assert.match(mobileShell, /setRelayModalOpen\(true\)/);

    for (const [label, src] of [
      ['ConsoleViewport.tsx', viewport],
      ['MenuBar.tsx', menuBar],
      ['StatusBar.tsx', statusBar],
      ['SettingsModal.tsx', settingsModal],
    ]) {
      assert.doesNotMatch(src, /setRelayModalOpen\(true\)/, `${label} must not trigger Server Invite modal`);
    }
    assert.doesNotMatch(viewport, /\+ Invite/);
    assert.doesNotMatch(menuBar, /Copy Current Server Invite Link/);
    assert.doesNotMatch(mobileShell, /Relay \/ Keys/);

    // Focused Invite dialog has zero @handle / Quick Roster / Relay endpoint / Room Create-Join bloat
    assert.match(inviteModal, /INVITE TO SERVER \/\/ 256-BIT ENCRYPTED LINK/);
    assert.doesNotMatch(inviteModal, /KNOWN_HANDLES|Quick Roster|connectToRelayEndpoint|generateNew256BitRoom|joinWorkspaceFromInviteUri/);
  });

  test('3. Chrome, workspace widgets & icons are coherent: single Settings gear, decluttered TitleBar, P2P widget dedup + composer attach, compact Screen Share launcher, and zero OS emojis in src/', async () => {
    const titleBar = stripComments(rd('src/components/TitleBar.tsx'));
    assert.doesNotMatch(titleBar, /Quick Guide/);
    assert.doesNotMatch(titleBar, /nt98-version-pill/);
    assert.match(titleBar, /nt98-update-pill/);

    const stage = stripComments(rd('src/components/LiveVoiceScreenDeck.tsx'));
    assert.doesNotMatch(stage, /DockButtons/);
    assert.doesNotMatch(stage, /openSettingsModal\(/);
    assert.match(stage, /<Show when=\{callActive\(\)\}>/);

    const viewport = stripComments(rd('src/components/ConsoleViewport.tsx'));
    assert.match(viewport, /!layoutConfig\(\)\.rightPanelOpen\s*\|\|\s*isPanelPoppedOut\('files'/);
    assert.match(viewport, /aria-label="Send Encrypted File"/);

    const screenLauncher = stripComments(rd('src/components/UncappedScreenShareModal.tsx'));
    assert.match(screenLauncher, /START SCREEN SHARE \/\/ UNCAPPED HARDWARE STREAM/);
    assert.match(screenLauncher, /NT98_SCREEN_RES_PRESETS/);
    assert.match(screenLauncher, /openSettingsModal\('screenshare'\)/);

    // Zero OS color emojis anywhere in src/**/*.ts or src/**/*.tsx
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{260E}\u{2699}\u{2709}]/u;
    const stack = [path.join(ROOT, 'src')];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of readFileSync ? (await import('node:fs')).readdirSync(cur, { withFileTypes: true }) : []) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const code = stripComments(readFileSync(full, 'utf8'));
          assert.doesNotMatch(code, emojiRe, `${path.relative(ROOT, full)} contains an OS emoji instead of Nt98Icon SVG`);
        }
      }
    }
  });
});
