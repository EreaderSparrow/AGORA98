import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import workerDefault, {
  Agora98BlindRelayDO,
  ENVELOPE_KINDS,
  FORBIDDEN_KEYS,
  MAX_BODY_BYTES,
  MAX_PAYLOAD_BYTES,
} from '../deploy/cloudflare-worker/src/index.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dec = new TextDecoder();

/**
 * Lightweight mock Cloudflare Worker environment + Durable Object namespace.
 * Any attempt to touch `ctx.storage` throws immediately, proving 0 SQLite/KV writes.
 */
function createMockWorkerEnv(envOverrides = {}, doOpts = {}) {
  let storageCalls = 0;
  const poisonStorage = new Proxy(
    {},
    {
      get(_target, prop) {
        storageCalls++;
        throw new Error(`Durable Object ctx.storage.${String(prop)} must NEVER be called (zero-disk mandate)`);
      },
    },
  );

  const instances = new Map();
  const env = {
    ...envOverrides,
    BLIND_RELAY_DO: {
      idFromName(name) {
        return `do-id:${name}`;
      },
      get(id) {
        let inst = instances.get(id);
        if (!inst) {
          inst = new Agora98BlindRelayDO({ id, storage: poisonStorage }, env, doOpts);
          instances.set(id, inst);
        }
        return {
          fetch: (req) => inst.fetch(req),
        };
      },
    },
  };

  async function request(method, path, { body, headers = {}, rawBody } = {}) {
    const initHeaders = { ...headers };
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!initHeaders['content-type']) initHeaders['content-type'] = 'application/json';
    }
    const req = new Request(`https://relay.agora98.workers.dev${path}`, {
      method,
      headers: initHeaders,
      body: payload,
    });
    const res = await workerDefault.fetch(req, env, {});
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  return {
    env,
    instances,
    get storageCalls() {
      return storageCalls;
    },
    get hub() {
      return instances.get('do-id:agora98-global-hub');
    },
    request,
  };
}

async function openWorkerSse(env, path, headers = {}) {
  const ac = new AbortController();
  const req = new Request(`https://relay.agora98.workers.dev${path}`, {
    method: 'GET',
    headers: { accept: 'text/event-stream', ...headers },
    signal: ac.signal,
  });
  const res = await workerDefault.fetch(req, env, {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/i);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const reader = res.body.getReader();
  const events = [];
  const rawBlocks = [];
  let readyResolved = false;
  let resolveReady;
  const ready = new Promise((r) => {
    resolveReady = r;
  });

  (async () => {
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          rawBlocks.push(block);
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (ev === 'ready' && !readyResolved) {
            readyResolved = true;
            resolveReady();
          } else if (ev === 'envelope' && dataLines.length > 0) {
            events.push(JSON.parse(dataLines.join('\n')));
          }
        }
      }
    } catch {
      /* stream aborted on close */
    }
  })();

  return {
    ready,
    events,
    rawBlocks,
    headers: res.headers,
    async close() {
      ac.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

describe('Cloudflare Worker + Durable Object Blind Relay (deploy/cloudflare-worker/src/index.mjs)', () => {
  test('CORS OPTIONS preflight, missing DO binding guard, /health and /v1/blind/inspect zero-disk/zero-IP parity', async () => {
    const noBindingReq = new Request('https://relay.agora98.workers.dev/health', { method: 'GET' });
    const noBindingRes = await workerDefault.fetch(noBindingReq, {}, {});
    assert.equal(noBindingRes.status, 500);
    const noBindingJson = await noBindingRes.json();
    assert.equal(noBindingJson.error, 'BLIND_RELAY_DO_BINDING_MISSING');

    const h = createMockWorkerEnv();
    const opt = await h.request('OPTIONS', '/v1/blind/publish', {
      headers: { origin: 'https://tauri.localhost' },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');
    assert.match(opt.headers.get('access-control-allow-methods') || '', /POST/);
    assert.equal(opt.headers.get('cache-control'), 'no-store');
    assert.equal(opt.headers.get('x-content-type-options'), 'nosniff');

    for (const p of ['/', '/health']) {
      const res = await h.request('GET', p);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.service, 'nt98-blind-relay');
      assert.equal(res.json.runtime, 'cloudflare-workers-do');
      assert.equal(res.json.zero_plaintext_storage, true);
      assert.equal(res.json.zero_disk_cache_bytes, 0);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }

    const insp = await h.request('GET', '/v1/blind/inspect', {
      headers: { 'cf-connecting-ip': '198.51.100.200' },
    });
    assert.equal(insp.status, 200);
    assert.equal(insp.json.zero_plaintext_verified, true);
    assert.equal(insp.json.persistent_db_bytes, 0);
    assert.equal(insp.json.disk_bytes_written, 0);
    assert.equal(insp.json.usernames_stored, 0);
    assert.equal(insp.json.client_ips_logged, 0);
    assert.ok(!insp.text.includes('198.51.100.200'), 'raw client IP must never appear in inspect');
    for (const key of h.hub.rateBuckets.keys()) {
      assert.match(key, /^[0-9a-f]{64}$/, 'rate bucket key must be salted SHA-256 hex');
      assert.ok(!key.includes('198.51.100.200'));
    }
    assert.equal(h.storageCalls, 0);
  });

  test('SSE fanout, sender exclusion, : keepalive heartbeats, and webrtc_signal envelope routing', async () => {
    assert.ok(ENVELOPE_KINDS.includes('webrtc_signal'));
    const h = createMockWorkerEnv({ KEEPALIVE_MS: '35' });
    const tagA = randomBytes(16).toString('hex');
    const tagB = randomBytes(16).toString('hex');

    const subRx = await openWorkerSse(h.env, `/v1/blind/stream?tags=${tagA}&client=peer-rx`);
    const subSender = await openWorkerSse(h.env, `/v1/blind/stream?tags=${tagA}&client=peer-tx`);
    const subOther = await openWorkerSse(h.env, `/v1/blind/stream?tags=${tagB}&client=peer-other`);
    await Promise.all([subRx.ready, subSender.ready, subOther.ready]);

    try {
      // Wait for at least one `: keepalive` comment frame
      await sleep(60);
      assert.ok(
        subRx.rawBlocks.some((b) => b.trim() === ': keepalive'),
        `expected ': keepalive' frame, got ${JSON.stringify(subRx.rawBlocks)}`,
      );

      const sealedSignal = randomBytes(96).toString('base64');
      const pubSig = await h.request('POST', '/v1/blind/publish', {
        body: {
          routing_tag_hex: tagA,
          sender_nonce: 'peer-tx',
          kind: 'webrtc_signal',
          epoch: 3,
          payload_b64: sealedSignal,
        },
      });
      assert.equal(pubSig.status, 200);
      assert.equal(pubSig.json.ok, true);
      assert.equal(pubSig.json.delivered_to, 1, 'must deliver to peer-rx only (excluding sender & other tag)');

      const sealedKs = randomBytes(48).toString('base64');
      const pubKs = await h.request('POST', '/v1/blind/publish', {
        body: {
          routing_tag_hex: tagA,
          sender_nonce: 'peer-tx',
          kind: 'keystroke_dg',
          epoch: 3,
          payload_b64: sealedKs,
        },
      });
      assert.equal(pubKs.status, 200);

      await sleep(20);
      assert.equal(subRx.events.length, 2);
      assert.equal(subRx.events[0].kind, 'webrtc_signal');
      assert.equal(subRx.events[0].payload_b64, sealedSignal);
      assert.equal(subRx.events[1].kind, 'keystroke_dg');
      assert.equal(subSender.events.length, 0, 'sender_nonce must not echo back to sender');
      assert.equal(subOther.events.length, 0, 'unrelated routing_tag_hex must not receive envelope');

      const insp = await h.request('GET', '/v1/blind/inspect');
      assert.equal(insp.json.zero_plaintext_verified, true);
      assert.equal(insp.json.persistent_db_bytes, 0);
      assert.equal(insp.json.recent_opaque_envelopes.length, 2);
      assert.equal(insp.json.recent_opaque_envelopes[0].kind, 'webrtc_signal');
      assert.equal(h.storageCalls, 0);
    } finally {
      await Promise.all([subRx.close(), subSender.close(), subOther.close()]);
    }
  });

  test('400 PLAINTEXT_FIELD_REJECTED, 409 CAS_EPOCH_CONFLICT, and 413 PAYLOAD_TOO_LARGE (>64 KiB)', async () => {
    const h = createMockWorkerEnv();
    const tag = randomBytes(16).toString('hex');

    // 1. All forbidden cleartext fields rejected recursively (case-insensitive)
    for (const field of FORBIDDEN_KEYS) {
      const top = await h.request('POST', '/v1/blind/publish', {
        body: {
          routing_tag_hex: tag,
          sender_nonce: 'tx',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: 'AAAA',
          [field.toUpperCase()]: 'leaked',
        },
      });
      assert.equal(top.status, 400);
      assert.equal(top.json.error, 'PLAINTEXT_FIELD_REJECTED');
      assert.equal(top.json.field, field);

      const nested = await h.request('POST', '/v1/blind/publish', {
        body: {
          routing_tag_hex: tag,
          sender_nonce: 'tx',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: 'AAAA',
          meta: [{ deep: { [field]: 'leaked' } }],
        },
      });
      assert.equal(nested.status, 400);
      assert.equal(nested.json.error, 'PLAINTEXT_FIELD_REJECTED');
    }

    // 2. First-commit-wins MLS epoch CAS sequencer
    const c1 = await h.request('POST', '/v1/blind/publish', {
      body: { routing_tag_hex: tag, sender_nonce: 'leaf-1', kind: 'mls_commit', epoch: 1, payload_b64: 'AAAA' },
    });
    assert.equal(c1.status, 200);

    const cDup = await h.request('POST', '/v1/blind/publish', {
      body: { routing_tag_hex: tag, sender_nonce: 'leaf-2', kind: 'mls_commit', epoch: 1, payload_b64: 'BBBB' },
    });
    assert.equal(cDup.status, 409);
    assert.equal(cDup.json.error, 'CAS_EPOCH_CONFLICT');
    assert.equal(cDup.json.current_epoch, 1);

    const cNext = await h.request('POST', '/v1/blind/publish', {
      body: { routing_tag_hex: tag, sender_nonce: 'leaf-2', kind: 'mls_commit', epoch: 2, payload_b64: 'CCCC' },
    });
    assert.equal(cNext.status, 200);

    // 3. >64 KiB decoded payload_b64 -> 413 PAYLOAD_TOO_LARGE, while exact 64 KiB passes 200
    const exact64k = randomBytes(MAX_PAYLOAD_BYTES).toString('base64');
    const ok64k = await h.request('POST', '/v1/blind/publish', {
      body: { routing_tag_hex: tag, sender_nonce: 'tx', kind: 'mls_app_msg', epoch: 2, payload_b64: exact64k },
    });
    assert.equal(ok64k.status, 200);

    const over64k = randomBytes(MAX_PAYLOAD_BYTES + 1).toString('base64');
    const rej64k = await h.request('POST', '/v1/blind/publish', {
      body: { routing_tag_hex: tag, sender_nonce: 'tx', kind: 'mls_app_msg', epoch: 2, payload_b64: over64k },
    });
    assert.equal(rej64k.status, 413);
    assert.equal(rej64k.json.error, 'PAYLOAD_TOO_LARGE');

    // Raw HTTP body > 128 KiB -> 413 PAYLOAD_TOO_LARGE
    const hugeRaw = JSON.stringify({
      routing_tag_hex: tag,
      sender_nonce: 'tx',
      kind: 'mls_app_msg',
      epoch: 2,
      payload_b64: 'A'.repeat(MAX_BODY_BYTES + 1024),
    });
    const rejRaw = await h.request('POST', '/v1/blind/publish', {
      rawBody: hugeRaw,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(rejRaw.status, 413);
    assert.equal(rejRaw.json.error, 'PAYLOAD_TOO_LARGE');
    assert.equal(h.storageCalls, 0);
  });

  test('429 RATE_LIMITED (RATE_LIMIT_BURST: 4) with per-IP salted isolation and zero IP logging', async () => {
    const h = createMockWorkerEnv({
      RATE_LIMIT_BURST: '4',
      RATE_LIMIT_REFILL_PER_SEC: '0.05',
    });
    const tag = randomBytes(16).toString('hex');
    const ipFlood = '203.0.113.42';
    const ipHonest = '198.51.100.77';

    for (let i = 0; i < 4; i++) {
      const r = await h.request('POST', '/v1/blind/publish', {
        headers: { 'cf-connecting-ip': ipFlood },
        body: { routing_tag_hex: tag, sender_nonce: 'tx', kind: 'keystroke_dg', epoch: 1, payload_b64: 'AAAA' },
      });
      assert.equal(r.status, 200, `burst request ${i + 1} should pass`);
    }

    const fifth = await h.request('POST', '/v1/blind/publish', {
      headers: { 'cf-connecting-ip': ipFlood },
      body: { routing_tag_hex: tag, sender_nonce: 'tx', kind: 'keystroke_dg', epoch: 1, payload_b64: 'AAAA' },
    });
    assert.equal(fifth.status, 429);
    assert.equal(fifth.json.error, 'RATE_LIMITED');
    assert.equal(fifth.headers.get('retry-after'), '1');

    // Independent client IP bucket remains unaffected
    const otherPeer = await h.request('GET', '/v1/blind/inspect', {
      headers: { 'cf-connecting-ip': ipHonest },
    });
    assert.equal(otherPeer.status, 200);
    assert.equal(otherPeer.json.client_ips_logged, 0);
    assert.ok(otherPeer.json.rate_limited_drops >= 1);
    assert.ok(!otherPeer.text.includes(ipFlood));
    assert.ok(!otherPeer.text.includes(ipHonest));
    assert.equal(h.storageCalls, 0);
  });

  test('/v1/blind/p2p-chunk 64 KiB encrypted chunk buffering + instant DELETE zero-fill vanish', async () => {
    const h = createMockWorkerEnv();
    const tag = randomBytes(16).toString('hex');
    const transferId = 'cf-do-xfer-01';
    const sub = await openWorkerSse(h.env, `/v1/blind/stream?tags=${tag}&client=rx-peer`);
    await sub.ready;

    try {
      const chunk0 = randomBytes(65_536); // full 64 KiB encrypted chunk (~88 KiB Base64 JSON)
      const bao0 = 'a'.repeat(64);
      const up = await h.request('POST', '/v1/blind/p2p-chunk', {
        body: {
          routing_tag_hex: tag,
          sender_nonce: 'tx-peer',
          transfer_id: transferId,
          chunk_index: 0,
          total_chunks: 1,
          bao_hash_hex: bao0,
          ciphertext_b64: chunk0.toString('base64'),
        },
      });
      assert.equal(up.status, 200);
      assert.equal(up.json.ok, true);
      assert.equal(up.json.chunks_in_ram, 1);

      await sleep(20);
      assert.ok(sub.events.some((e) => e.kind === 'p2p_chunk_ready' && e.transfer_id === transferId));

      const getChunk = await h.request('GET', `/v1/blind/p2p-chunk/${transferId}/0`);
      assert.equal(getChunk.status, 200);
      assert.equal(getChunk.json.bao_hash_hex, bao0);
      assert.equal(Buffer.from(getChunk.json.ciphertext_b64, 'base64').equals(chunk0), true);

      const del = await h.request('DELETE', `/v1/blind/p2p-transfer/${transferId}`);
      assert.equal(del.status, 200);
      assert.equal(del.json.ok, true);
      assert.equal(del.json.purged_chunks, 1);
      assert.equal(del.json.purged_bytes, 65_536);

      const afterGet = await h.request('GET', `/v1/blind/p2p-chunk/${transferId}/0`);
      assert.equal(afterGet.status, 404);
      assert.equal(afterGet.json.error, 'CHUNK_NOT_FOUND');

      const insp = await h.request('GET', '/v1/blind/inspect');
      assert.equal(insp.json.persistent_db_bytes, 0);
      assert.equal(insp.json.disk_bytes_written, 0);
      assert.equal(insp.json.p2p_transfers_in_ram, 0);
      assert.equal(insp.json.p2p_chunks_in_ram, 0);
      assert.equal(insp.json.p2p_bytes_in_ram, 0);
      assert.ok(insp.json.p2p_purges >= 1);
      assert.equal(h.storageCalls, 0);
    } finally {
      await sub.close();
    }
  });

  test('Durable Object WebSocket Hibernation (/v1/blind/ws): 101 upgrade, hibernation wake attachment recovery, WS<->SSE fanout, zero-plaintext guard & 0 storage calls', async () => {
    class MockHibernatableWebSocket {
      constructor() {
        this.peer = null;
        this.readyState = 1;
        this.sent = [];
        this._attachment = null;
      }
      send(data) {
        if (this.readyState !== 1) throw new Error('WebSocket closed');
        this.peer?.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
      }
      close() {
        this.readyState = 3;
        if (this.peer) this.peer.readyState = 3;
      }
      serializeAttachment(val) {
        this._attachment = JSON.parse(JSON.stringify(val));
      }
      deserializeAttachment() {
        return this._attachment ? JSON.parse(JSON.stringify(this._attachment)) : null;
      }
    }
    class MockWebSocketPair {
      constructor() {
        const client = new MockHibernatableWebSocket();
        const server = new MockHibernatableWebSocket();
        client.peer = server;
        server.peer = client;
        this[0] = client;
        this[1] = server;
      }
    }

    const hibernatedSockets = new Set();
    let autoResponsePair = null;
    const h = createMockWorkerEnv({
      WebSocketPair: MockWebSocketPair,
      WebSocketRequestResponsePair: class {
        constructor(req, res) {
          this.req = req;
          this.res = res;
        }
      },
    });

    // Attach hibernation methods onto the DO ctx while keeping poisonStorage active
    const tag1 = randomBytes(16).toString('hex');
    const tag2 = randomBytes(16).toString('hex');
    await h.request('GET', '/health');
    h.hub.ctx.acceptWebSocket = (ws) => {
      hibernatedSockets.add(ws);
    };
    h.hub.ctx.getWebSockets = () => [...hibernatedSockets];
    h.hub.ctx.setWebSocketAutoResponse = (pair) => {
      autoResponsePair = pair;
    };

    // Missing Upgrade header -> 426 UPGRADE_REQUIRED
    const noUpg = await h.request('GET', `/v1/blind/ws?tags=${tag1}&client=ws-alice`);
    assert.equal(noUpg.status, 426);

    // Upgrade WebSocket subscriber `ws-alice` on tag1
    const upgReq = new Request(
      `https://relay.agora98.workers.dev/v1/blind/ws?tags=${tag1}&client=ws-alice&replay=1`,
      {
        method: 'GET',
        headers: { upgrade: 'websocket', 'cf-connecting-ip': '198.51.100.88' },
      },
    );
    const upgRes = await workerDefault.fetch(upgReq, h.env, {});
    assert.equal(upgRes.status, 101);
    const clientWs = upgRes.webSocket;
    assert.ok(clientWs, '101 upgrade must attach client webSocket');
    const serverWs = clientWs.peer;
    assert.equal(clientWs.sent[0]?.event, 'ready');
    assert.equal(clientWs.sent[0]?.data?.hibernation, true);

    // Also open an SSE subscriber `sse-bob` on tag1 + tag2 to verify cross-transport WS <-> SSE fanout
    const sseBob = await openWorkerSse(h.env, `/v1/blind/stream?tags=${tag1},${tag2}&client=sse-bob`);
    await sseBob.ready;

    try {
      // Simulate Durable Object hibernation eviction in RAM: clear `wsSubscribers` map
      // and verify `getWsEntries()` seamlessly rehydrates from `ctx.getWebSockets()` + `deserializeAttachment()` with 0 storage calls!
      h.hub.wsSubscribers.clear();

      // HTTP POST publish from sse-bob -> must wake & deliver to hibernated `ws-alice`
      const cipherFromBob = randomBytes(64).toString('base64');
      const httpPub = await h.request('POST', '/v1/blind/publish', {
        body: {
          routing_tag_hex: tag1,
          sender_nonce: 'sse-bob',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: cipherFromBob,
        },
      });
      assert.equal(httpPub.status, 200);
      assert.equal(httpPub.json.delivered_to, 1);
      const wsEnv = clientWs.sent.find((m) => m.event === 'envelope');
      assert.ok(wsEnv, 'hibernated WebSocket peer must receive HTTP-published envelope');
      assert.equal(wsEnv.data.payload_b64, cipherFromBob);

      // Dynamic `subscribe` over WebSocket to add `tag2`
      await h.hub.webSocketMessage(
        serverWs,
        JSON.stringify({ op: 'subscribe', tags: [tag1, tag2], client: 'ws-alice' }),
      );
      assert.ok(clientWs.sent.some((m) => m.event === 'subscribed' && m.count === 2));

      // Zero-plaintext guard over WebSocket frame -> 400 PLAINTEXT_FIELD_REJECTED
      await h.hub.webSocketMessage(
        serverWs,
        JSON.stringify({
          op: 'publish',
          req_id: 'bad-1',
          routing_tag_hex: tag2,
          sender_nonce: 'ws-alice',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: 'AAAA',
          username: 'leaked-alice',
        }),
      );
      const errFrame = clientWs.sent.find((m) => m.event === 'error');
      assert.equal(errFrame?.status, 400);
      assert.equal(errFrame?.error, 'PLAINTEXT_FIELD_REJECTED');

      // Valid blind publish over WebSocket -> delivers directly to `sse-bob` without sender echo!
      const cipherFromAlice = randomBytes(72).toString('base64');
      await h.hub.webSocketMessage(
        serverWs,
        JSON.stringify({
          op: 'publish',
          req_id: 'pub-1',
          routing_tag_hex: tag2,
          sender_nonce: 'ws-alice',
          kind: 'webrtc_signal',
          epoch: 1,
          payload_b64: cipherFromAlice,
        }),
      );
      const ackFrame = clientWs.sent.find((m) => m.event === 'published' && m.req_id === 'pub-1');
      assert.equal(ackFrame?.ok, true);
      assert.equal(ackFrame?.delivered_to, 1);

      await sleep(20);
      assert.equal(sseBob.events.length, 1);
      assert.equal(sseBob.events[0].kind, 'webrtc_signal');
      assert.equal(sseBob.events[0].payload_b64, cipherFromAlice);

      await h.hub.webSocketClose(serverWs);
      hibernatedSockets.delete(serverWs);
      assert.equal(h.storageCalls, 0, 'WebSocket Hibernation must NEVER touch Durable Object disk storage');
      void autoResponsePair;
    } finally {
      await sseBob.close();
    }
  });
});
