import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

// Allow Node's native TypeScript loader to resolve extensionless relative TS imports inside src/.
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

// Minimal Node EventSource polyfill matching existing NT98 relay integration suites
if (typeof globalThis.EventSource === 'undefined') {
  class NodeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onerror = null;
      this._listeners = new Map();
      this._closed = false;
      this._connect();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    _emit(type, data) {
      const set = this._listeners.get(type);
      if (!set) return;
      for (const fn of set) fn({ data });
    }
    _connect() {
      const u = new URL(this.url);
      this._req = http.get(u, (res) => {
        this._res = res;
        if (res.statusCode !== 200) {
          this.readyState = 2;
          this.onerror?.(new Error(`HTTP ${res.statusCode}`));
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
            if (ev === 'ready') this._emit('ready', dataLines.join('\n'));
            else if (dataLines.length > 0) this._emit(ev, dataLines.join('\n'));
          }
        });
        res.on('end', () => {
          if (!this._closed) {
            this.readyState = 2;
            this.onerror?.(new Error('SSE stream ended'));
          }
        });
        res.on('error', (err) => {
          if (!this._closed) {
            this.readyState = 2;
            this.onerror?.(err);
          }
        });
      });
      this._req.on('error', (err) => {
        if (!this._closed) {
          this.readyState = 2;
          this.onerror?.(err);
        }
      });
    }
    close() {
      this._closed = true;
      this.readyState = 2;
      this._res?.destroy();
      this._req?.destroy();
    }
  }
  globalThis.EventSource = NodeEventSource;
}

const solid = await import('../src/bridge/liveRelayClient.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000, label = 'condition') => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`Timeout waiting for ${label}`);
    await sleep(15);
  }
};

describe('Multi-Relay Connection Pool, Zero /health Poll & DataChannel-First P2P Offload', () => {
  let socialRelay;
  let serverARelay;
  let serverBRelay;
  let socialUrl;
  let serverAUrl;
  let serverBUrl;

  before(async () => {
    socialRelay = createBlindRelayServer();
    serverARelay = createBlindRelayServer();
    serverBRelay = createBlindRelayServer();
    ({ url: socialUrl } = await socialRelay.start(0));
    ({ url: serverAUrl } = await serverARelay.start(0));
    ({ url: serverBUrl } = await serverBRelay.start(0));
  });

  after(async () => {
    await Promise.all([
      socialRelay?.stop().catch(() => {}),
      serverARelay?.stop().catch(() => {}),
      serverBRelay?.stop().catch(() => {}),
    ]);
  });

  test('1. Simultaneous Social Relay + 2 Hosted Community Server Relays route strictly per-slot with zero cross-relay leak', async () => {
    const alice = new solid.LiveRelayClient('alice');
    const bob = new solid.LiveRelayClient('bob');

    const bobDms = [];
    const bobServerAMsgs = [];
    const bobServerBMsgs = [];
    const bobHandshakes = [];
    const bobChunks = [];

    bob.setHandlers({
      onAppMessage: (m) => {
        if (m.groupId === 'dm:alice--bob') bobDms.push(m);
        else if (m.groupId === 'srv-alpha-general') bobServerAMsgs.push(m);
        else if (m.groupId === 'srv-beta-general') bobServerBMsgs.push(m);
      },
      onControlMessage: (groupId, ctrl) => {
        if (ctrl._ctrl === 'friend_handshake') bobHandshakes.push({ groupId, ctrl });
      },
      onP2pChunkReady: (c) => bobChunks.push(c),
    });

    try {
      // Connect both Alice and Bob to the shared Social & Friends Relay
      alice.start();
      bob.start();
      await alice.setRelayUrl(socialUrl);
      await bob.setRelayUrl(socialUrl);
      await until(() => alice.isSocialLive() && bob.isSocialLive(), 4000, 'Social Relay LIVE');

      // Register Bob's friend inbox & Alice<->Bob DM on the Social Relay
      const bobInboxSecret = solid.generateWorkspaceSecretB64Url();
      const dmSecret = solid.generateWorkspaceSecretB64Url();
      bob.setWorkspaceSecret('friend-inbox:bob', bobInboxSecret);
      bob.registerGroup('friend-inbox:bob', 1, 'friend-inbox:bob');
      bob.registerGroup('ws-ctrl:friend-inbox:bob', 1, 'friend-inbox:bob');

      alice.setWorkspaceSecret('friend-inbox:bob', bobInboxSecret);
      alice.registerGroup('friend-inbox:bob', 1, 'friend-inbox:bob');
      alice.registerGroup('ws-ctrl:friend-inbox:bob', 1, 'friend-inbox:bob');

      for (const client of [alice, bob]) {
        client.setWorkspaceSecret('dm:alice--bob', dmSecret);
        client.registerGroup('dm:alice--bob', 1, 'dm:alice--bob');
        client.registerGroup('ws-ctrl:dm:alice--bob', 1, 'dm:alice--bob');
      }

      // Alice creates Community Server A on `serverAUrl` and Community Server B on `serverBUrl`
      const secA = solid.generateWorkspaceSecretB64Url();
      const inviteA = solid.encodeAgoraInviteUri({
        relayUrl: serverAUrl,
        workspaceId: 'srv-alpha',
        workspaceName: 'Alpha Self-Hosted',
        secretB64Url: secA,
        ownerHandle: 'alice',
      });
      const parsedA = solid.parseAgoraInviteUri(inviteA);
      assert.equal(parsedA.relayUrl, serverAUrl);

      const secB = solid.generateWorkspaceSecretB64Url();
      const inviteB = solid.encodeAgoraInviteUri({
        relayUrl: serverBUrl,
        workspaceId: 'srv-beta',
        workspaceName: 'Beta Own Worker',
        secretB64Url: secB,
        ownerHandle: 'alice',
      });
      const parsedB = solid.parseAgoraInviteUri(inviteB);
      assert.equal(parsedB.relayUrl, serverBUrl);

      for (const client of [alice, bob]) {
        client.registerWorkspace('srv-alpha', 'alice');
        client.registerGroup('ws-ctrl:srv-alpha', 1, 'srv-alpha');
        client.registerGroup('srv-alpha-general', 1, 'srv-alpha');
        client.setWorkspaceSecret('srv-alpha', parsedA.secretBytes, {
          name: parsedA.workspaceName,
          relayUrl: parsedA.relayUrl,
          ownerHandle: 'alice',
        });

        client.registerWorkspace('srv-beta', 'alice');
        client.registerGroup('ws-ctrl:srv-beta', 1, 'srv-beta');
        client.registerGroup('srv-beta-general', 1, 'srv-beta');
        client.setWorkspaceSecret('srv-beta', parsedB.secretBytes, {
          name: parsedB.workspaceName,
          relayUrl: parsedB.relayUrl,
          ownerHandle: 'alice',
        });
      }

      await Promise.all([alice.flushSubscription(), bob.flushSubscription()]);
      await until(
        () =>
          alice.isLive('srv-alpha') &&
          bob.isLive('srv-alpha') &&
          alice.isLive('srv-beta') &&
          bob.isLive('srv-beta'),
        4000,
        'Both hosted server relay pool slots LIVE',
      );

      // Verify pool statuses report 3 distinct LIVE connections (Social + Server A + Server B)
      const pool = alice.getRelayPoolStatuses();
      assert.equal(pool.length, 3);
      assert.equal(alice.getSocialRelayStatus().relayUrl, socialUrl);
      assert.equal(alice.getWorkspaceRelayStatus('srv-alpha').relayUrl, serverAUrl);
      assert.equal(alice.getWorkspaceRelayStatus('srv-alpha').role, 'server');
      assert.equal(alice.getWorkspaceRelayStatus('srv-beta').relayUrl, serverBUrl);

      // 1) Friend handshake + 1-on-1 DM over Social Relay
      const hsOk = await alice.sendControlMessage('ws-ctrl:friend-inbox:bob', {
        _ctrl: 'friend_handshake',
        action: 'request',
        from: 'alice',
        to: 'bob',
        displayName: 'Alice',
        avatarColor: '#00ff66',
        dmChannelId: 'dm:alice--bob',
        dmSecretB64Url: dmSecret,
        ts: Date.now(),
      });
      assert.equal(hsOk, true);
      const dmOk = await alice.sendAppMessage('dm:alice--bob', 'dm-1', 'hey bob over social relay', Date.now());
      assert.equal(dmOk, true);

      // 2) Community Server A message + MLS commit over Server A's relay
      const msgAOk = await alice.sendAppMessage('srv-alpha-general', 'a-1', 'hello alpha host', Date.now());
      assert.equal(msgAOk, true);
      const commitA = await alice.sendCommit('srv-alpha-general', 4);
      assert.equal(commitA.ok, true);
      assert.equal(commitA.epoch, 2);

      // 3) Community Server B message + P2P file chunk over Server B's relay
      const msgBOk = await alice.sendAppMessage('srv-beta-general', 'b-1', 'hello beta worker', Date.now());
      assert.equal(msgBOk, true);
      const skB = await alice.swarmKeysFor('srv-beta-general', 'xfer-beta-1');
      const rawChunk = new TextEncoder().encode('zero-knowledge-chunk-on-server-b');
      const baoHex = await solid.swarmLeafHashHex(skB, 0, rawChunk);
      const sealedChunk = await solid.sealSwarmChunk(skB, 0, rawChunk);
      const chunkOk = await alice.postP2pChunk('srv-beta-general', {
        transferId: 'xfer-beta-1',
        index: 0,
        total: 1,
        baoHex,
        sealed: sealedChunk,
      });
      assert.equal(chunkOk, true);

      await until(
        () =>
          bobHandshakes.length === 1 &&
          bobDms.length === 1 &&
          bobServerAMsgs.length === 1 &&
          bobServerBMsgs.length === 1 &&
          bobChunks.length === 1,
        4000,
        'All 3 relays deliver to Bob simultaneously',
      );

      const fetchedChunk = await bob.fetchP2pChunk('xfer-beta-1', 0, 'srv-beta-general');
      assert.ok(fetchedChunk, 'Bob must fetch P2P chunk from Server B relay slot');
      const openedChunk = await solid.openSwarmChunk(
        await bob.swarmKeysFor('srv-beta-general', 'xfer-beta-1'),
        0,
        fetchedChunk.sealed,
      );
      assert.equal(new TextDecoder().decode(openedChunk), 'zero-knowledge-chunk-on-server-b');

      // STRICT ZERO CROSS-LEAK AUDIT:
      // Social Relay MUST NOT hold any routing tags or envelopes for `srv-alpha` or `srv-beta`!
      const socialInspect = await (await fetch(`${socialUrl}/v1/blind/inspect`)).json();
      const serverAInspect = await (await fetch(`${serverAUrl}/v1/blind/inspect`)).json();
      const serverBInspect = await (await fetch(`${serverBUrl}/v1/blind/inspect`)).json();

      const alphaTagE1 = (await alice.keysFor('srv-alpha-general', 1)).routeTagHex;
      const alphaCtrlTag = (await alice.keysFor('ws-ctrl:srv-alpha', 1)).routeTagHex;
      const betaTagE1 = (await alice.keysFor('srv-beta-general', 1)).routeTagHex;
      const betaCtrlTag = (await alice.keysFor('ws-ctrl:srv-beta', 1)).routeTagHex;
      const dmTagE1 = (await alice.keysFor('dm:alice--bob', 1)).routeTagHex;

      const socialTags = new Set([
        ...socialInspect.active_routing_tags,
        ...socialInspect.recent_opaque_envelopes.map((e) => e.routing_tag_hex),
      ]);
      assert.equal(socialTags.has(alphaTagE1), false, 'Server A channel tag must NEVER touch Social Relay');
      assert.equal(socialTags.has(alphaCtrlTag), false, 'Server A ctrl tag must NEVER touch Social Relay');
      assert.equal(socialTags.has(betaTagE1), false, 'Server B channel tag must NEVER touch Social Relay');
      assert.equal(socialTags.has(betaCtrlTag), false, 'Server B ctrl tag must NEVER touch Social Relay');
      assert.equal(socialTags.has(dmTagE1), true, 'Social Relay must route DM tag');

      const serverATags = new Set(serverAInspect.recent_opaque_envelopes.map((e) => e.routing_tag_hex));
      assert.equal(serverATags.has(alphaTagE1), true);
      assert.equal(serverATags.has(betaTagE1), false);
      assert.equal(serverATags.has(dmTagE1), false);

      assert.equal(socialInspect.p2p_transfers_in_ram, 0, 'Server B file chunks must never buffer on Social Relay');
      assert.equal(serverBInspect.p2p_transfers_in_ram, 1, 'Server B file chunk buffered strictly on Server B relay');

      // 4) Hosted `nt98-relayd` Offline Isolation: shut down Server A's relay and verify Social + Server B stay LIVE
      await serverARelay.stop();
      await until(
        () => alice.getWorkspaceRelayStatus('srv-alpha').mode === 'SIM',
        3500,
        'Server A slot detects host offline and enters SIM reconnecting state',
      );
      assert.equal(alice.getSocialRelayStatus().mode, 'LIVE', 'Social Relay must stay LIVE when Server A goes offline');
      assert.equal(
        alice.getWorkspaceRelayStatus('srv-beta').mode,
        'LIVE',
        'Server B must stay LIVE when Server A goes offline',
      );

      // Attempting to send on offline Server A fails closed locally and NEVER falls back to Social Relay
      const preSocialEnvCount = socialInspect.recent_opaque_envelopes.length;
      const offlineSend = await alice.sendAppMessage('srv-alpha-general', 'a-offline', 'must not leak', Date.now());
      assert.equal(offlineSend, false);
      const postSocialInspect = await (await fetch(`${socialUrl}/v1/blind/inspect`)).json();
      assert.equal(
        postSocialInspect.recent_opaque_envelopes.length,
        preSocialEnvCount,
        'Offline hosted server traffic must NEVER spill onto Social Relay',
      );

      // Meanwhile DMs on Social Relay and Server B continue working seamlessly
      assert.equal(await alice.sendAppMessage('dm:alice--bob', 'dm-2', 'still live on social', Date.now()), true);
      assert.equal(await alice.sendAppMessage('srv-beta-general', 'b-2', 'still live on beta', Date.now()), true);
      await until(() => bobDms.length === 2 && bobServerBMsgs.length === 2, 3000, 'Social + Server B unaffected');
    } finally {
      alice.stop();
      bob.stop();
    }
  });

  test('2. Zero /health polling while SSE stream is open + DataChannel-first keystroke & nt98-ctrl presence offload (0 HTTP publish burn)', async () => {
    const dedicatedRelay = createBlindRelayServer();
    const { url: relayUrl } = await dedicatedRelay.start(0);

    const origFetch = globalThis.fetch;
    let healthRequestsAfterConnect = 0;
    let publishRequestsWhileP2pOpen = 0;
    let chunkPostRequestsWhileP2pOpen = 0;
    let countingActive = false;

    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (countingActive && urlStr.startsWith(relayUrl)) {
        if (urlStr.includes('/health')) healthRequestsAfterConnect++;
        if (urlStr.includes('/v1/blind/publish')) publishRequestsWhileP2pOpen++;
        if (urlStr.includes('/v1/blind/p2p-chunk') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
          chunkPostRequestsWhileP2pOpen++;
        }
      }
      return origFetch(input, init);
    };

    const alice = new solid.LiveRelayClient('alice');
    const bob = new solid.LiveRelayClient('bob');
    const sec = solid.generateWorkspaceSecretB64Url();

    const bobKeystrokes = [];
    const bobControls = [];
    const bobChunks = [];
    bob.setHandlers({
      onKeystroke: (k) => bobKeystrokes.push(k),
      onControlMessage: (groupId, payload) => bobControls.push({ groupId, payload }),
      onP2pChunkReady: (c) => bobChunks.push(c),
    });

    try {
      for (const c of [alice, bob]) {
        c.registerWorkspace('srv-p2p', 'alice');
        c.registerGroup('ws-ctrl:srv-p2p', 1, 'srv-p2p');
        c.registerGroup('srv-p2p-general', 1, 'srv-p2p');
        c.setWorkspaceSecret('srv-p2p', sec, { name: 'P2P Offload Server', relayUrl });
        c.start();
        await c.setRelayUrl(relayUrl);
      }
      await until(() => alice.isLive() && bob.isLive(), 4000, 'Clients connected');
      await Promise.all([alice.flushSubscription(), bob.flushSubscription()]);

      // Attach simulated open WebRTC DataChannels (`nt98-ks-unreliable`, `nt98-ctrl`, `nt98-p2p-swarm`) wiring Alice -> Bob
      let txKsDirect = 0;
      let txCtrlDirect = 0;
      let txChunkDirect = 0;
      alice.attachDirectTransport({
        supported: true,
        connectedPeerCount: () => 1,
        allKnownPeersConnected: () => true,
        allKnownPeersConnectedForGroup: () => true,
        sendKeystrokeDirect: (groupId, wire) => {
          txKsDirect++;
          bob.ingestDirectKeystroke(groupId, wire);
          return 1;
        },
        sendControlDirect: (groupId, epoch, sealedPayload) => {
          txCtrlDirect++;
          bob.ingestDirectControl(groupId, epoch, alice.nonce, sealedPayload);
          return 1;
        },
        sendSframeDirect: () => 1,
        sendP2pChunkDirect: (groupId, p) => {
          txChunkDirect++;
          bob.ingestDirectP2pChunk({ groupId, ...p });
          return 1;
        },
        onRelayConnected: () => {},
        onRelayDisconnected: () => {},
        onPresenceHint: () => {},
        onSignalEnvelope: () => {},
        resetPeers: () => {},
      });

      // Enable HTTP request counting now that both streams and P2P DataChannels are open
      countingActive = true;

      // Send 15 rapid keystrokes + commit clear, 4 presence heartbeats, and 1 P2P file chunk
      const phrase = 'zero cloudflare burn';
      for (let i = 1; i <= 15; i++) {
        const sub = phrase.slice(0, i);
        await alice.sendKeystroke('srv-p2p-general', sub, sub.length, false, false);
      }
      await alice.sendKeystroke('srv-p2p-general', '', 0, false, true);

      for (let i = 0; i < 4; i++) {
        const ok = await alice.sendControlMessage('ws-ctrl:srv-p2p', {
          _ctrl: 'presence_announce',
          workspaceId: 'srv-p2p',
          member: {
            handle: 'alice',
            displayName: 'Alice',
            avatarColor: '#00ff66',
            online: true,
            voiceRoomId: null,
            micMuted: false,
            speakerDeafened: false,
            cameraOn: false,
            screenOn: false,
            speaking: false,
            lastSeenMs: Date.now() + i,
          },
        });
        assert.equal(ok, true);
      }

      const sk = await alice.swarmKeysFor('srv-p2p-general', 'xfer-direct-1');
      const plainBytes = new TextEncoder().encode('direct-datachannel-file-bytes');
      const baoHex = await solid.swarmLeafHashHex(sk, 0, plainBytes);
      const sealed = await solid.sealSwarmChunk(sk, 0, plainBytes);
      const posted = await alice.postP2pChunk('srv-p2p-general', {
        transferId: 'xfer-direct-1',
        index: 0,
        total: 1,
        baoHex,
        sealed,
      });
      assert.equal(posted, true);

      // Wait 4.3s (past the legacy 4.0s /health poll interval!) to prove zero background /health HTTP polling
      await sleep(4300);

      assert.equal(txKsDirect, 16);
      assert.equal(txCtrlDirect, 4);
      assert.equal(txChunkDirect, 1);
      assert.equal(bobKeystrokes.length, 16, 'Bob must receive all 16 keystroke frames over P2P DataChannel');
      assert.equal(bobControls.length, 4, 'Bob must receive all 4 presence heartbeats over nt98-ctrl DataChannel');
      assert.equal(bobChunks.length, 1, 'Bob must receive P2P chunk over nt98-p2p-swarm DataChannel');

      assert.equal(
        healthRequestsAfterConnect,
        0,
        `Connected client must issue 0 background /health polls while SSE stream is open (got ${healthRequestsAfterConnect})`,
      );
      assert.equal(
        publishRequestsWhileP2pOpen,
        0,
        `Keystrokes & presence heartbeats must burn 0 HTTP /v1/blind/publish requests when P2P DataChannels are open (got ${publishRequestsWhileP2pOpen})`,
      );
      assert.equal(
        chunkPostRequestsWhileP2pOpen,
        0,
        `P2P file chunks must burn 0 HTTP /v1/blind/p2p-chunk requests when P2P DataChannels are open (got ${chunkPostRequestsWhileP2pOpen})`,
      );
    } finally {
      globalThis.fetch = origFetch;
      alice.stop();
      bob.stop();
      await dedicatedRelay.stop().catch(() => {});
    }
  });
});
