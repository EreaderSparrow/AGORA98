#!/usr/bin/env node
// AGORA98 / NT98 — Live Internet Verification Against Global Cloudflare Edge Relay
// Connects 2 real WebCrypto SSE clients over HTTPS to https://relay.agora98.workers.dev
// using a fresh 256-bit CSPRNG room invite and proves full E2EE + zero-plaintext blindness.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const RELAY_URL = (process.env.NT98_CLOUD_RELAY_URL ?? 'https://relay.agora98.workers.dev').replace(/\/+$/, '');
const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeoutMs = 10_000) => {
  const t0 = performance.now();
  while (!fn()) {
    if (performance.now() - t0 > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for live edge event`);
    await sleep(15);
  }
};

async function jsonReq(method, urlPath, body) {
  const t0 = performance.now();
  const res = await fetch(`${RELAY_URL}${urlPath}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const rttMs = Math.round((performance.now() - t0) * 10) / 10;
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, headers: res.headers, text, json, rttMs };
}

async function openHttpsSse(tagHex, clientNonce) {
  const ac = new AbortController();
  const t0 = performance.now();
  const res = await fetch(`${RELAY_URL}/v1/blind/stream?tags=${tagHex}&client=${encodeURIComponent(clientNonce)}`, {
    method: 'GET',
    headers: { accept: 'text/event-stream' },
    signal: ac.signal,
  });
  if (res.status !== 200 || !res.body) {
    throw new Error(`Live SSE connect failed with HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const events = [];
  let resolveReady;
  let readyDone = false;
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
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (ev === 'ready' && !readyDone) {
            readyDone = true;
            resolveReady(Math.round((performance.now() - t0) * 10) / 10);
          } else if (ev === 'envelope' && dataLines.length > 0) {
            events.push({ receivedAt: performance.now(), env: JSON.parse(dataLines.join('\n')) });
          }
        }
      }
    } catch {
      /* aborted on close */
    }
  })();

  const connectRttMs = await ready;
  return {
    connectRttMs,
    events,
    async close() {
      ac.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

console.log(`==> Verifying live global Blind Relay at ${RELAY_URL} ...`);

// 1. Probe /health over TLS
const health = await jsonReq('GET', '/health');
assert.equal(health.status, 200, `/health returned ${health.status}`);
assert.equal(health.json?.ok, true);
assert.equal(health.json?.zero_plaintext_storage, true);
assert.equal(health.json?.zero_disk_cache_bytes, 0);
assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
assert.equal(health.headers.get('cache-control'), 'no-store');
console.log(
  `  [1/7] GET /health PASS — runtime=${health.json.runtime ?? 'node'} version=${health.json.version} rtt=${health.rttMs}ms`,
);

// 2. Mint fresh 256-bit CSPRNG workspace secret & join Peer B via agora98://join invite URI
const workspaceId = `srv-live-verify-${randomBytes(4).toString('hex')}`;
const secretA = solid.generateWorkspaceSecretB64Url();
const inviteUri = solid.encodeAgoraInviteUri({
  relayUrl: RELAY_URL,
  workspaceId,
  workspaceName: 'AGORA98 // LIVE EDGE VERIFY',
  secretB64Url: secretA,
});
const joinedByB = solid.parseAgoraInviteUri(inviteUri);
assert.equal(joinedByB.secretB64Url, secretA);
assert.equal(joinedByB.secretBytes.length, 32);

const epoch = 1;
const groupId = 'general-console';
const rootA = await solid.groupRootFor(`${workspaceId}:${groupId}`, secretA);
const rootB = await solid.groupRootFor(`${joinedByB.workspaceId}:${groupId}`, joinedByB.secretB64Url);
const keysA = await solid.deriveEpochKeys(rootA, epoch);
const keysB = await solid.deriveEpochKeys(rootB, epoch);
assert.equal(keysA.routeTagHex, keysB.routeTagHex);
console.log(
  `  [2/7] 256-bit agora98://join invite derived matching blind route tag ${keysA.routeTagHex.slice(0, 12)}...`,
);

// 3. Connect 2 real HTTPS SSE peers (@cypher & @kestrel)
const nonceCypher = `cypher-${randomBytes(6).toString('hex')}`;
const nonceKestrel = `kestrel-${randomBytes(6).toString('hex')}`;
const sseCypher = await openHttpsSse(keysA.routeTagHex, nonceCypher);
const sseKestrel = await openHttpsSse(keysB.routeTagHex, nonceKestrel);

try {
  console.log(
    `  [3/7] 2 live HTTPS SSE streams established (cypher=${sseCypher.connectRttMs}ms, kestrel=${sseKestrel.connectRttMs}ms)`,
  );

  // 4. Exchange real KeystrokeDatagramV1 (typing + backspace)
  const dgTyping = solid.sealKeystrokeDatagram(keysA.keystrokeKey, {
    epoch,
    leaf: 1,
    seq: 1,
    flags: solid.KS_FLAGS.ACTIVE,
    cursor: 10,
    text: 'I hat rust',
  });
  const tKs0 = performance.now();
  const pubKs1 = await jsonReq('POST', '/v1/blind/publish', {
    routing_tag_hex: keysA.routeTagHex,
    sender_nonce: nonceCypher,
    kind: 'keystroke_dg',
    epoch,
    payload_b64: solid.b64encode(dgTyping),
  });
  assert.equal(pubKs1.status, 200);
  assert.ok(pubKs1.json.delivered_to >= 1);

  const dgBackspace = solid.sealKeystrokeDatagram(keysA.keystrokeKey, {
    epoch,
    leaf: 1,
    seq: 2,
    flags: solid.KS_FLAGS.ACTIVE | solid.KS_FLAGS.BACKSPACE,
    cursor: 6,
    text: 'I love zero-copy Rust',
  });
  const pubKs2 = await jsonReq('POST', '/v1/blind/publish', {
    routing_tag_hex: keysA.routeTagHex,
    sender_nonce: nonceCypher,
    kind: 'keystroke_dg',
    epoch,
    payload_b64: solid.b64encode(dgBackspace),
  });
  assert.equal(pubKs2.status, 200);

  await until(() => sseKestrel.events.filter((x) => x.env.kind === 'keystroke_dg').length === 2);
  const ksE2eeRttMs = Math.round((sseKestrel.events[0].receivedAt - tKs0) * 10) / 10;
  const rx = new solid.DatagramReceiver();
  const ksEvs = sseKestrel.events.filter((x) => x.env.kind === 'keystroke_dg');
  const k1 = rx.accept(groupId, solid.b64decode(ksEvs[0].env.payload_b64), () => keysB.keystrokeKey);
  const k2 = rx.accept(groupId, solid.b64decode(ksEvs[1].env.payload_b64), () => keysB.keystrokeKey);
  assert.equal(k1.ok && k1.msg.text, 'I hat rust');
  assert.equal(k2.ok && k2.msg.text, 'I love zero-copy Rust');
  assert.equal((k2.msg.flags & solid.KS_FLAGS.BACKSPACE) !== 0, true);
  console.log(
    `  [4/7] KeystrokeDatagramV1 typing + backspace E2EE roundtrip PASS (edge fanout RTT=${ksE2eeRttMs}ms)`,
  );

  // 5. Exchange mls_app_msg + single-checkmark ViewportRenderReceiptV1 + encrypted webrtc_signal
  const canaryPlaintext = `AGORA98_LIVE_EDGE_SECRET_${randomBytes(8).toString('hex')}`;
  const msgId = `msg-live-${randomBytes(4).toString('hex')}`;
  const msgAad = solid.concatBytes(solid.utf8('nt98-app-v1'), solid.be64(epoch));
  const sealedApp = await solid.aesGcmSealBytes(
    keysA.appKey,
    msgAad,
    solid.utf8(JSON.stringify({ id: msgId, ch: groupId, from: 'cypher', leaf: 1, text: canaryPlaintext, ts: Date.now() })),
  );
  const tApp0 = performance.now();
  const pubApp = await jsonReq('POST', '/v1/blind/publish', {
    routing_tag_hex: keysA.routeTagHex,
    sender_nonce: nonceCypher,
    kind: 'mls_app_msg',
    epoch,
    payload_b64: solid.b64encode(sealedApp),
  });
  assert.equal(pubApp.status, 200);

  await until(() => sseKestrel.events.some((x) => x.env.kind === 'mls_app_msg'));
  const appEv = sseKestrel.events.find((x) => x.env.kind === 'mls_app_msg');
  const appRttMs = Math.round((appEv.receivedAt - tApp0) * 10) / 10;
  const openedApp = JSON.parse(solid.fromUtf8(await solid.aesGcmOpenBytes(keysB.appKey, msgAad, solid.b64decode(appEv.env.payload_b64))));
  assert.equal(openedApp.text, canaryPlaintext);

  // Kestrel emits single-✓ ViewportRenderReceiptV1 back to Cypher
  const renderedAt = Date.now();
  const rcptAad = solid.concatBytes(solid.utf8('nt98-receipt-v1'), solid.be64(epoch));
  const sealedRcpt = await solid.aesGcmSealBytes(
    keysB.appKey,
    rcptAad,
    solid.utf8(
      JSON.stringify({
        message_id: msgId,
        channel_id: groupId,
        mls_epoch: epoch,
        reader_leaf_index: 2,
        reader_handle: 'kestrel',
        rendered_at_ms: renderedAt,
        display_badge: `✓ ${solid.formatHmsLocal(renderedAt)}`,
      }),
    ),
  );
  const pubRcpt = await jsonReq('POST', '/v1/blind/publish', {
    routing_tag_hex: keysB.routeTagHex,
    sender_nonce: nonceKestrel,
    kind: 'viewport_receipt',
    epoch,
    payload_b64: solid.b64encode(sealedRcpt),
  });
  assert.equal(pubRcpt.status, 200);

  // Encrypted webrtc_signal SDP/ICE exchange
  const canaryCandidateIp = '198.51.100.250';
  const sealedSignal = await rtc.sealWebRtcSignal(keysB.appKey, epoch, {
    v: 1,
    type: 'ice-candidate',
    fromNonce: nonceKestrel,
    fromHandle: 'kestrel',
    fromWireLeaf: 2,
    toNonce: nonceCypher,
    candidate: `candidate:1 1 udp 2122260223 ${canaryCandidateIp} 59800 typ host`,
    sdpMid: '0',
    sdpMLineIndex: 0,
    ts: Date.now(),
  });
  const pubSig = await jsonReq('POST', '/v1/blind/publish', {
    routing_tag_hex: keysB.routeTagHex,
    sender_nonce: nonceKestrel,
    kind: 'webrtc_signal',
    epoch,
    payload_b64: solid.b64encode(sealedSignal),
  });
  assert.equal(pubSig.status, 200);

  await until(
    () =>
      sseCypher.events.some((x) => x.env.kind === 'viewport_receipt') &&
      sseCypher.events.some((x) => x.env.kind === 'webrtc_signal'),
  );
  const rcptEv = sseCypher.events.find((x) => x.env.kind === 'viewport_receipt');
  const openedRcpt = JSON.parse(solid.fromUtf8(await solid.aesGcmOpenBytes(keysA.appKey, rcptAad, solid.b64decode(rcptEv.env.payload_b64))));
  assert.match(openedRcpt.display_badge, /^✓ \d{2}:\d{2}:\d{2}$/);
  // Protocol forbids double-checkmark badges; verify single ✓ prefix only
  assert.equal(openedRcpt.display_badge.startsWith('✓ '), true);

  const sigEv = sseCypher.events.find((x) => x.env.kind === 'webrtc_signal');
  const openedSig = await rtc.openWebRtcSignal(keysA.appKey, epoch, solid.b64decode(sigEv.env.payload_b64));
  assert.ok(openedSig.candidate.includes(canaryCandidateIp));
  console.log(
    `  [5/7] mls_app_msg (RTT=${appRttMs}ms) + single-"${openedRcpt.display_badge}" receipt + encrypted webrtc_signal PASS`,
  );

  // 6. Encrypted P2P chunk upload, fetch, Bao HMAC verification & instant auto-vanish
  const transferId = `live-xfer-${randomBytes(5).toString('hex')}`;
  const sk = await solid.deriveSwarmKeys(keysA, transferId);
  const chunkPlain = solid.utf8(`ENCRYPTED_SWARM_SLICE_${canaryPlaintext}`);
  const chunkSealed = await solid.sealSwarmChunk(sk, 0, chunkPlain);
  const baoHex = await solid.swarmLeafHashHex(sk, 0, chunkPlain);

  const upChunk = await jsonReq('POST', '/v1/blind/p2p-chunk', {
    routing_tag_hex: keysA.routeTagHex,
    sender_nonce: nonceCypher,
    transfer_id: transferId,
    chunk_index: 0,
    total_chunks: 1,
    bao_hash_hex: baoHex,
    ciphertext_b64: solid.b64encode(chunkSealed),
  });
  assert.equal(upChunk.status, 200);

  await until(() => sseKestrel.events.some((x) => x.env.kind === 'p2p_chunk_ready' && x.env.transfer_id === transferId));
  const fetched = await jsonReq('GET', `/v1/blind/p2p-chunk/${transferId}/0`);
  assert.equal(fetched.status, 200);
  const openedChunk = await solid.openSwarmChunk(sk, 0, solid.b64decode(fetched.json.ciphertext_b64));
  assert.equal(await solid.swarmLeafHashHex(sk, 0, openedChunk), baoHex);
  assert.equal(solid.fromUtf8(openedChunk), solid.fromUtf8(chunkPlain));

  const vanished = await jsonReq('DELETE', `/v1/blind/p2p-transfer/${transferId}`);
  assert.equal(vanished.status, 200);
  assert.equal(vanished.json.purged_chunks, 1);
  const afterVanish = await jsonReq('GET', `/v1/blind/p2p-chunk/${transferId}/0`);
  assert.equal(afterVanish.status, 404);
  console.log(`  [6/7] Ephemeral P2P chunk upload + Bao verify + instant DELETE auto-vanish (404 post-purge) PASS`);

  // 7. Live Zero-Plaintext & Zero-IP Blindness Audit on /v1/blind/inspect
  const insp = await jsonReq('GET', '/v1/blind/inspect');
  assert.equal(insp.status, 200);
  assert.equal(insp.json.zero_plaintext_verified, true);
  assert.equal(insp.json.persistent_db_bytes, 0);
  assert.equal(insp.json.disk_bytes_written, 0);
  assert.equal(insp.json.usernames_stored, 0);
  assert.equal(insp.json.client_ips_logged, 0);
  for (const secretNeedle of [canaryPlaintext, canaryCandidateIp, secretA, 'I love zero-copy Rust']) {
    assert.ok(!insp.text.includes(secretNeedle), `Live edge inspect leaked "${secretNeedle}"!`);
  }
  console.log(
    `  [7/7] GET /v1/blind/inspect PASS — zero_plaintext_verified=true persistent_db_bytes=0 client_ips_logged=0`,
  );
  console.log(`\nPASS  100% Live Cloud Relay E2EE Verification against ${RELAY_URL}`);
} finally {
  await Promise.all([sseCypher.close(), sseKestrel.close()]);
}
