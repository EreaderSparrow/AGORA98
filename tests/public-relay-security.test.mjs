import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer, MAX_PAYLOAD_BYTES, MAX_HTTP_BODY_BYTES } from '../server/nt98-blind-relay.mjs';
import * as W from '../server/nt98-wire-ref.mjs';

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

const solid = await import('../src/bridge/liveRelayClient.ts');
const rtc = await import('../src/bridge/webrtcPeerMesh.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('until() timeout');
    await sleep(10);
  }
};

function openRawSse(baseUrl, tags, clientId) {
  const events = [];
  const rawFrames = [];
  let req;
  let resRef;
  const ready = new Promise((resolve, reject) => {
    const u = new URL(`/v1/blind/stream?tags=${tags.join(',')}&client=${encodeURIComponent(clientId)}`, baseUrl);
    req = http.get(u, (res) => {
      resRef = res;
      if (res.statusCode !== 200) {
        reject(new Error(`SSE status ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          rawFrames.push(block);
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (ev === 'ready') resolve(res.headers);
          else if (ev === 'envelope' && dataLines.length > 0) {
            events.push(JSON.parse(dataLines.join('\n')));
          }
        }
      });
    });
    req.on('error', reject);
  });
  return {
    events,
    rawFrames,
    ready,
    close() {
      resRef?.destroy();
      req?.destroy();
    },
  };
}

describe('Phase 7 Public Relay Security, 256-Bit Invites & Encrypted WebRTC Signaling', () => {
  test('1. Default workspace secrets are 256-bit CSPRNG (never nt98-lab unless ?secret= is explicitly passed) and never collide', () => {
    assert.equal(solid.CLOUD_DEFAULT_RELAY_URL, 'https://relay.agora98.workers.dev');
    assert.equal(solid.DEFAULT_PUBLIC_RELAY_URL, 'https://relay.agora98.workers.dev');

    const generated = new Set();
    for (let i = 0; i < 64; i++) {
      const sec = solid.generateWorkspaceSecretB64Url();
      assert.equal(sec.length, 43, '32-byte unpadded Base64URL secret must be 43 chars');
      assert.notEqual(sec, 'nt98-lab');
      assert.ok(!sec.includes('nt98-lab'));
      const decoded = solid.b64urlDecode(sec);
      assert.equal(decoded.length, 32, 'workspace secret must decode to 256 bits (32 bytes)');
      assert.ok(!generated.has(sec), 'CSPRNG 256-bit secrets must never collide');
      generated.add(sec);
    }

    // Without window / without ?secret=, explicitQuerySecret() is null and workspaces get fresh 256-bit keys
    assert.equal(solid.explicitQuerySecret(), null);
    const cfg = solid.loadPersistedNetworkConfig();
    const wsIds = Object.keys(cfg.workspaces);
    assert.ok(wsIds.includes('srv-nt98-core'));
    const wsSecrets = new Set();
    for (const ws of Object.values(cfg.workspaces)) {
      assert.notEqual(ws.secretB64Url, 'nt98-lab');
      assert.equal(solid.b64urlDecode(ws.secretB64Url).length, 32);
      assert.ok(!wsSecrets.has(ws.secretB64Url), 'distinct workspaces must receive independent 256-bit secrets');
      wsSecrets.add(ws.secretB64Url);
    }

    // Verify explicit ?secret= behavior with a temporary mock window.location
    const prevWindow = globalThis.window;
    try {
      globalThis.window = { location: { search: '?handle=cypher', hash: '', href: 'https://example.test/?handle=cypher' } };
      assert.equal(solid.explicitQuerySecret(), null, '?handle= alone must NOT activate nt98-lab');

      globalThis.window = {
        location: { search: '?handle=cypher&secret=nt98-lab', hash: '', href: 'http://127.0.0.1:4198/?handle=cypher&secret=nt98-lab' },
      };
      assert.equal(solid.explicitQuerySecret(), 'nt98-lab', 'explicit ?secret=nt98-lab must be honored for local lab');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  test('2. encodeAgoraInviteUri / parseAgoraInviteUri roundtrips 32-byte keys byte-for-byte, keeps #k= in fragment, and rejects short/corrupt keys', () => {
    const rawBytes = new Uint8Array(randomBytes(32));
    const secretB64Url = solid.b64urlEncode(rawBytes);
    assert.equal(secretB64Url.length, 43);

    const uri = solid.encodeAgoraInviteUri({
      relayUrl: 'https://relay.agora98.workers.dev/',
      workspaceId: 'srv-nt98-core',
      workspaceName: 'NT98 // ZERO-TRUST CORE',
      secretB64Url,
    });

    assert.match(uri, /^agora98:\/\/join\?r=https%3A%2F%2Frelay\.agora98\.workers\.dev&w=srv-nt98-core&n=.*#k=[A-Za-z0-9\-_]{43}$/);
    const [beforeHash, fragment] = uri.split('#');
    assert.ok(!beforeHash.includes(secretB64Url), '256-bit secret must NEVER appear before # fragment');
    assert.equal(fragment, `k=${secretB64Url}`);

    const parsed = solid.parseAgoraInviteUri(uri);
    assert.equal(parsed.relayUrl, 'https://relay.agora98.workers.dev');
    assert.equal(parsed.workspaceId, 'srv-nt98-core');
    assert.equal(parsed.workspaceName, 'NT98 // ZERO-TRUST CORE');
    assert.equal(parsed.secretB64Url, secretB64Url);
    assert.equal(Buffer.from(parsed.secretBytes).equals(Buffer.from(rawBytes)), true);

    // Nested #agora98-join= web fragment invite roundtrip
    const webInvite = `https://relay.agora98.workers.dev/#agora98-join=${encodeURIComponent(uri)}`;
    const parsedNested = solid.parseAgoraInviteUri(webInvite);
    assert.equal(parsedNested.secretB64Url, secretB64Url);
    assert.equal(Buffer.from(parsedNested.secretBytes).equals(Buffer.from(rawBytes)), true);

    // Rejections: empty, missing #k=, short (<16B) keys, corrupt Base64URL, bad scheme
    const shortKey = solid.b64urlEncode(new Uint8Array(randomBytes(12)));
    assert.throws(() => solid.encodeAgoraInviteUri({ relayUrl: 'https://relay.agora98.workers.dev', workspaceId: 'w', workspaceName: 'W', secretB64Url: shortKey }), /too short/i);
    assert.throws(() => solid.parseAgoraInviteUri(''), /empty/i);
    assert.throws(() => solid.parseAgoraInviteUri('agora98://join?r=https%3A%2F%2Frelay.agora98.workers.dev&w=srv-1'), /missing.*#k=/i);
    assert.throws(() => solid.parseAgoraInviteUri(`agora98://join?r=https%3A%2F%2Frelay.agora98.workers.dev&w=srv-1#k=${shortKey}`), /too short/i);
    assert.throws(() => solid.parseAgoraInviteUri('agora98://join?w=srv-1#k=%%%NOT_BASE64%%%'), /Malformed/i);
    assert.throws(() => solid.parseAgoraInviteUri(`ftp://relay.example.com/join#k=${secretB64Url}`), /Unsupported/i);
  });

  test('3. Encrypted webrtc_signal SDP/ICE exchange over createBlindRelayServer leaks zero candidate IPs or SDP strings', async () => {
    const relay = createBlindRelayServer();
    const { url: base } = await relay.start(0);
    try {
      const roomSecret = solid.generateWorkspaceSecretB64Url();
      const root = await solid.groupRootFor('general-console', roomSecret);
      const epoch = 5;
      const keys = await solid.deriveEpochKeys(root, epoch);

      const foreignRoot = await solid.groupRootFor('general-console', solid.generateWorkspaceSecretB64Url());
      const foreignKeys = await solid.deriveEpochKeys(foreignRoot, epoch);

      const sub = openRawSse(base, [keys.routeTagHex], 'peer-kestrel');
      await sub.ready;

      try {
        const sensitiveOffer = {
          v: 1,
          type: 'sdp-offer',
          fromNonce: 'peer-cypher',
          fromHandle: 'cypher',
          fromWireLeaf: 1,
          toNonce: 'peer-kestrel',
          sdp: [
            'v=0',
            'o=- 492817491 2 IN IP4 203.0.113.99',
            's=-',
            'c=IN IP4 203.0.113.99',
            'a=ice-ufrag:secretUfrag98',
            'a=ice-pwd:superSecretIcePassword987654321',
            'a=sctp-port:5000',
          ].join('\r\n'),
          ts: Date.now(),
        };
        const sensitiveIce = {
          v: 1,
          type: 'ice-candidate',
          fromNonce: 'peer-cypher',
          fromHandle: 'cypher',
          fromWireLeaf: 1,
          toNonce: 'peer-kestrel',
          candidate: 'candidate:842163049 1 udp 1677729535 198.51.100.88 54321 typ srflx raddr 10.0.0.12 rport 54321',
          sdpMid: '0',
          sdpMLineIndex: 0,
          ts: Date.now(),
        };

        for (const sig of [sensitiveOffer, sensitiveIce]) {
          const sealed = await rtc.sealWebRtcSignal(keys.appKey, epoch, sig);
          const pub = await W.httpJson('POST', `${base}/v1/blind/publish`, {
            routing_tag_hex: keys.routeTagHex,
            sender_nonce: 'peer-cypher',
            kind: 'webrtc_signal',
            epoch,
            payload_b64: solid.b64encode(sealed),
          });
          assert.equal(pub.status, 200);
          assert.equal(pub.json.delivered_to, 1);
        }

        await until(() => sub.events.length === 2);

        const openedOffer = await rtc.openWebRtcSignal(keys.appKey, epoch, solid.b64decode(sub.events[0].payload_b64));
        const openedIce = await rtc.openWebRtcSignal(keys.appKey, epoch, solid.b64decode(sub.events[1].payload_b64));
        assert.equal(openedOffer.type, 'sdp-offer');
        assert.equal(openedOffer.sdp, sensitiveOffer.sdp);
        assert.equal(openedIce.type, 'ice-candidate');
        assert.equal(openedIce.candidate, sensitiveIce.candidate);

        // Foreign room key or wrong epoch AAD must fail AEAD authentication
        await assert.rejects(() =>
          rtc.openWebRtcSignal(foreignKeys.appKey, epoch, solid.b64decode(sub.events[0].payload_b64)),
        );
        await assert.rejects(() =>
          rtc.openWebRtcSignal(keys.appKey, epoch + 1, solid.b64decode(sub.events[0].payload_b64)),
        );

        // Verify pure DataChannel binary framing helpers (Keystroke + Swarm P2P)
        const ksDg = solid.sealKeystrokeDatagram(keys.keystrokeKey, {
          epoch,
          leaf: 1,
          seq: 1,
          flags: solid.KS_FLAGS.ACTIVE,
          cursor: 3,
          text: 'p2p',
        });
        const ksFrame = rtc.packKeystrokeDcFrame('general-console', ksDg);
        const ksUnpacked = rtc.unpackKeystrokeDcFrame(ksFrame);
        assert.equal(ksUnpacked.groupId, 'general-console');
        assert.equal(solid.openKeystrokeDatagram(keys.keystrokeKey, ksUnpacked.wire).text, 'p2p');

        const swFrame = rtc.packSwarmChunkDcFrame('general-console', {
          transferId: 'xfer-p2p',
          index: 0,
          total: 2,
          baoHex: 'b'.repeat(64),
          sealed: new Uint8Array([9, 8, 7, 6]),
        });
        const swUnpacked = rtc.unpackSwarmDcFrame(swFrame);
        assert.equal(swUnpacked.kind, 'p2p_chunk');
        assert.equal(swUnpacked.transferId, 'xfer-p2p');

        // Inspect endpoint must leak ZERO SDP strings, candidate IPs, or handles
        const insp = await W.httpJson('GET', `${base}/v1/blind/inspect`);
        assert.equal(insp.status, 200);
        assert.equal(insp.json.zero_plaintext_verified, true);
        assert.equal(insp.json.client_ips_logged, 0);
        for (const forbiddenLeak of [
          '203.0.113.99',
          '198.51.100.88',
          '10.0.0.12',
          'secretUfrag98',
          'superSecretIcePassword',
          'srflx',
          'v=0',
          'cypher',
          'kestrel',
        ]) {
          assert.ok(!insp.text.includes(forbiddenLeak), `relay inspect leaked "${forbiddenLeak}"`);
        }
      } finally {
        sub.close();
      }
    } finally {
      await relay.stop();
    }
  });

  test('4. Node relay enforces 429 RATE_LIMITED, 413 >64KiB cap, : keepalive SSE, nosniff/no-store, Tauri CORS, and client_ips_logged: 0', async () => {
    const relay = createBlindRelayServer({
      rateLimit: { burst: 4, refillPerSec: 1 },
      keepaliveMs: 40,
      trustProxy: true,
      trustCfHeaders: true,
    });
    const { url: base } = await relay.start(0);
    try {
      const tag = randomBytes(16).toString('hex');

      // 1. Tauri CORS preflight & security headers
      for (const origin of ['tauri://localhost', 'https://tauri.localhost', 'http://tauri.localhost']) {
        const pre = await fetch(`${base}/v1/blind/publish`, {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type',
          },
        });
        assert.equal(pre.status, 204);
        assert.equal(pre.headers.get('access-control-allow-origin'), origin);
        assert.match(pre.headers.get('access-control-allow-methods') || '', /POST/);
        assert.equal(pre.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(pre.headers.get('cache-control'), 'no-store');
      }

      // 2. SSE `: keepalive` frames within keepaliveMs: 40
      const sub = openRawSse(base, [tag], 'hb-check');
      const sseHeaders = await sub.ready;
      assert.equal(sseHeaders['x-content-type-options'], 'nosniff');
      assert.equal(sseHeaders['cache-control'], 'no-store');
      try {
        await until(() => sub.rawFrames.some((f) => f.trim() === ': keepalive'), 1500);
      } finally {
        sub.close();
      }

      // 3. 413 >64 KiB decoded payload_b64 cap (and >128 KiB raw HTTP body cap) using a fresh IP bucket
      const over64kRes = await fetch(`${base}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'tx',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: randomBytes(MAX_PAYLOAD_BYTES + 1).toString('base64'),
        }),
      });
      assert.equal(over64kRes.status, 413);
      assert.equal((await over64kRes.json()).error, 'PAYLOAD_TOO_LARGE');

      const overRawRes = await fetch(`${base}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.12' },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'tx',
          kind: 'mls_app_msg',
          epoch: 1,
          payload_b64: 'A'.repeat(MAX_HTTP_BODY_BYTES + 512),
        }),
      });
      assert.equal(overRawRes.status, 413);

      // 4. 429 RATE_LIMITED after burst=4 on a client bucket
      const floodIp = '203.0.113.200';
      for (let i = 0; i < 4; i++) {
        const okRes = await fetch(`${base}/v1/blind/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': floodIp },
          body: JSON.stringify({
            routing_tag_hex: tag,
            sender_nonce: 'tx',
            kind: 'keystroke_dg',
            epoch: 1,
            payload_b64: 'AAAA',
          }),
        });
        assert.equal(okRes.status, 200, `burst slot ${i + 1} must succeed`);
      }

      const limited = await fetch(`${base}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': floodIp },
        body: JSON.stringify({
          routing_tag_hex: tag,
          sender_nonce: 'tx',
          kind: 'keystroke_dg',
          epoch: 1,
          payload_b64: 'AAAA',
        }),
      });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '1');
      const limJson = await limited.json();
      assert.equal(limJson.error, 'RATE_LIMITED');

      // 5. Inspect + health confirm zero IP logging & security headers
      const insp = await fetch(`${base}/v1/blind/inspect`);
      assert.equal(insp.status, 200);
      assert.equal(insp.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(insp.headers.get('cache-control'), 'no-store');
      const inspText = await insp.text();
      const inspJson = JSON.parse(inspText);
      assert.equal(inspJson.zero_plaintext_verified, true);
      assert.equal(inspJson.persistent_db_bytes, 0);
      assert.equal(inspJson.disk_bytes_written, 0);
      assert.equal(inspJson.usernames_stored, 0);
      assert.equal(inspJson.client_ips_logged, 0);
      assert.ok(inspJson.rate_limited_drops >= 1);
      assert.ok(!inspText.includes(floodIp));
      assert.ok(!inspText.includes('198.51.100.11'));
    } finally {
      await relay.stop();
    }
  });
});
