import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBlindRelayServer, FORBIDDEN_KEYS } from '../server/nt98-blind-relay.mjs';
import * as W from '../server/nt98-wire-ref.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const j = (method, url, body) => W.httpJson(method, url, body);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('until() timeout'); await sleep(3); } };

describe('live E2E over a real Blind Relay: 3 SSE + WebCrypto clients (@cypher @kestrel @nullptr)', () => {
  let relay, base, cypher, kestrel, nullptr, groupRoot, rootListingBefore;
  const peers = () => [cypher, kestrel, nullptr];
  const nonces = () => peers().map((p) => p.nonce);

  before(async () => {
    rootListingBefore = readdirSync(ROOT).sort().join('|');
    relay = createBlindRelayServer();
    ({ url: base } = await relay.start(0));
    groupRoot = randomBytes(32);
    [cypher, kestrel, nullptr] = ['cypher', 'kestrel', 'nullptr'].map((handle, leaf) => new W.Nt98LiveClient({ baseUrl: base, handle, leaf, groupRoot }));
    await Promise.all(peers().map((p) => p.connect()));
  });
  after(async () => { peers().forEach((p) => p?.close()); await relay?.stop(); });

  test('contract: /health shape, CORS, OPTIONS preflight, SSE subscriber count', async () => {
    const r = await j('GET', `${base}/health`);
    assert.equal(r.status, 200);
    for (const k of ['ok', 'service', 'version', 'zero_plaintext_storage', 'zero_disk_cache_bytes', 'active_subscribers', 'routed_envelopes', 'routed_datagrams', 'routed_sframe_packets', 'routed_p2p_chunks', 'cas_epoch_conflicts_rejected', 'memory_rss_mb']) assert.ok(k in r.json, `health.${k}`);
    assert.equal(r.json.service, 'nt98-blind-relay');
    assert.equal(r.json.zero_plaintext_storage, true);
    assert.equal(r.json.zero_disk_cache_bytes, 0);
    assert.equal(r.json.active_subscribers, 3);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const pre = await fetch(`${base}/v1/blind/publish`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  });

  test('contract: validation errors (bad tag, bad kind, bad json) and SSE tag validation', async () => {
    const ok = { routing_tag_hex: cypher.tag, sender_nonce: 'x', kind: 'keystroke_dg', epoch: 1, payload_b64: 'AAAA' };
    assert.equal((await j('POST', `${base}/v1/blind/publish`, { ...ok, routing_tag_hex: 'zz' })).status, 400);
    assert.equal((await j('POST', `${base}/v1/blind/publish`, { ...ok, kind: 'telepathy' })).json.error, 'UNKNOWN_KIND');
    assert.equal((await fetch(`${base}/v1/blind/publish`, { method: 'POST', body: '{nope' })).status, 400);
    assert.equal((await fetch(`${base}/v1/blind/stream?tags=nothex&client=a`)).status, 400);
    assert.equal((await fetch(`${base}/v1/blind/stream`)).status, 400);
  });

  test('(a) live encrypted keystroke deltas + backspaces stream in real time to every other peer', async () => {
    const seen = { kestrel: [], nullptr: [] }; const lat = [];
    let own = 0; cypher.on('keystroke', () => own++);
    kestrel.on('keystroke', (k) => { seen.kestrel.push(k); });
    nullptr.on('keystroke', (k) => { seen.nullptr.push(k); });
    const script = [['I', false], ['I h', false], ['I ha', false], ['I hat', false], ['I ha', true], ['I hat', false], ['I hate', false], ['I hat', true], ['I hat…', false]];
    for (const [text, bs] of script) {
      const t0 = performance.now(); const r = await cypher.sendKeystroke(text, { backspace: bs });
      assert.equal(r.status, 200); assert.equal(r.json.delivered_to, 2, 'fan-out to the 2 other subscribers, not the sender');
      await until(() => seen.kestrel.length === lat.length + 1 && seen.nullptr.length === lat.length + 1);
      lat.push(Math.max(seen.kestrel.at(-1).at, seen.nullptr.at(-1).at) - t0);
    }
    for (const who of ['kestrel', 'nullptr']) {
      assert.deepEqual(seen[who].map((k) => k.text), script.map(([t]) => t), `${who} sees the live buffer incl. backspaces`);
      assert.deepEqual(seen[who].map((k) => k.backspace), script.map(([, b]) => b));
      assert.ok(seen[who].every((k) => k.leaf === 0 && (k.flags & W.FLAG_ACTIVE_TYPING)));
      assert.deepEqual(seen[who].map((k) => Number(k.seq)), script.map((_, i) => i + 1));
    }
    assert.equal(own, 0, 'sender never receives its own datagram');
    lat.sort((x, y) => x - y);
    assert.ok(lat[Math.floor(lat.length * 0.99)] < 250, `p99 publish->decrypt latency ${lat.at(-1).toFixed(1)} ms`);
    // the relay only ever saw ciphertext
    const insp = (await j('GET', `${base}/v1/blind/inspect`)).text;
    assert.ok(!insp.includes('I hat'));
    kestrel.removeAllListeners('keystroke'); nullptr.removeAllListeners('keystroke'); cypher.removeAllListeners('keystroke');
  });

  test('(a2) replayed / out-of-order datagrams are dropped by receivers via the monotonic watermark', async () => {
    const drops = []; kestrel.on('keystroke_drop', (d) => drops.push(d.reason));
    const key = cypher.keys(cypher.epoch).keystrokeKey;
    const send = (seq, text) => cypher.publish('keystroke_dg', W.sealKeystroke({ key, epoch: cypher.epoch, leaf: 0, seq, text }));
    await send(50, 'fresh'); await send(50, 'replay'); await send(20, 'late');
    await until(() => drops.length >= 2);
    assert.deepEqual(drops.slice(0, 2), ['stale', 'stale']);
    // forged datagram (wrong key) is dropped on auth, never rendered
    const before = kestrel.receiver.stats.accepted;
    await cypher.publish('keystroke_dg', W.sealKeystroke({ key: randomBytes(32), epoch: cypher.epoch, leaf: 0, seq: 999, text: 'evil' }));
    await until(() => drops.length >= 3);
    assert.equal(drops[2], 'auth'); assert.equal(kestrel.receiver.stats.accepted, before);
    kestrel.removeAllListeners('keystroke_drop');
    cypher.seq = 50n; // keep the sender's counter above its own watermark
  });

  test('(b) CAS first-commit-wins: concurrent MLS commits -> exactly one 200, one 409; all peers converge', async () => {
    const adopted = peers().map((p) => p.waitFor('epoch', (e) => e === 2));
    const commits = { cypher: 0 }; cypher.on('commit', () => commits.cypher++);
    const [ra, rb] = await Promise.all([kestrel.sendCommit(2), nullptr.sendCommit(2)]);
    const statuses = [ra.status, rb.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const loser = [ra, rb].find((r) => r.status === 409);
    assert.deepEqual(loser.json, { ok: false, error: 'CAS_EPOCH_CONFLICT', current_epoch: 2 });
    const winnerPeer = ra.status === 200 ? kestrel : nullptr;
    await winnerPeer.adoptEpoch(2);
    await Promise.all(adopted);
    assert.deepEqual(peers().map((p) => p.epoch), [2, 2, 2]);
    assert.equal(commits.cypher, 1, 'only the winning commit was ever delivered');
    assert.equal((await j('GET', `${base}/health`)).json.cas_epoch_conflicts_rejected, 1);
    // stale / replayed epoch is rejected on the old tag; the loser retries at epoch 3 and wins
    const oldTagCommit = await j('POST', `${base}/v1/blind/publish`, { routing_tag_hex: W.deriveEpochKeys(groupRoot, 1).routeTagHex, sender_nonce: 'late', kind: 'mls_commit', epoch: 1, payload_b64: 'AAAA' });
    assert.equal(oldTagCommit.status, 409);
    const loserPeer = winnerPeer === kestrel ? nullptr : kestrel;
    const adopted3 = peers().map((p) => p.waitFor('epoch', (e) => e === 3));
    assert.equal((await loserPeer.sendCommit(3)).status, 200);
    await loserPeer.adoptEpoch(3); await Promise.all(adopted3);
    assert.deepEqual(peers().map((p) => p.epoch), [3, 3, 3]);
    assert.notEqual(W.deriveEpochKeys(groupRoot, 3).routeTagHex, W.deriveEpochKeys(groupRoot, 2).routeTagHex, 'routing tag rotated per epoch');
    // after rotation, traffic flows on the new tag only
    const got = kestrel.waitFor('keystroke', (k) => k.text === 'post-rotation');
    await cypher.sendKeystroke('post-rotation'); assert.equal((await got).text, 'post-rotation');
    cypher.removeAllListeners('commit');
  });

  test('(c) 400 when ANY plaintext field is sent (every forbidden key, nested, any case) and nothing is delivered', async () => {
    assert.deepEqual([...FORBIDDEN_KEYS].sort(), ['handle', 'live_text', 'message', 'plaintext', 'username']);
    let delivered = 0; for (const p of [kestrel, nullptr]) p.on('envelope', () => delivered++);
    const good = { routing_tag_hex: cypher.tag, sender_nonce: cypher.nonce, kind: 'mls_app_msg', epoch: cypher.epoch, payload_b64: 'AAAA' };
    const before = (await j('GET', `${base}/v1/blind/inspect`)).json.plaintext_rejections;
    let n = 0;
    for (const key of FORBIDDEN_KEYS) {
      for (const body of [{ ...good, [key]: 'gg wp' }, { ...good, [key.toUpperCase()]: 'gg wp' }, { ...good, meta: { deep: [{ [key]: 'x' }] } }]) {
        const r = await j('POST', `${base}/v1/blind/publish`, body); n++;
        assert.equal(r.status, 400, `${key} must be rejected`); assert.equal(r.json.ok, false); assert.equal(r.json.error, 'PLAINTEXT_FIELD_REJECTED');
      }
    }
    const chunk = await j('POST', `${base}/v1/blind/p2p-chunk`, { routing_tag_hex: cypher.tag, sender_nonce: 'n', transfer_id: 't', chunk_index: 0, total_chunks: 1, bao_hash_hex: '0'.repeat(64), ciphertext_b64: 'AAAA', username: 'cypher' });
    assert.equal(chunk.status, 400);
    await sleep(60);
    assert.equal(delivered, 0, 'rejected envelopes are never fanned out');
    assert.equal((await j('GET', `${base}/v1/blind/inspect`)).json.plaintext_rejections, before + n + 1);
    assert.equal((await j('POST', `${base}/v1/blind/publish`, good)).status, 200, 'the same envelope without cleartext fields is accepted');
    await sleep(30); kestrel.removeAllListeners('envelope'); nullptr.removeAllListeners('envelope');
  });

  test('(d) committed message + single-✓ receipt roundtrip (E2EE AES-GCM via WebCrypto)', async () => {
    const wire = []; kestrel.on('envelope', (e) => wire.push(e));
    const clear = kestrel.waitFor('keystroke', (k) => k.commitClear);
    await cypher.sendKeystroke('', { committed: true });
    assert.equal((await clear).commitClear, true, 'FLAG_COMMIT_CLEAR clears the live deck');
    const rk = Promise.all([kestrel.waitFor('message'), nullptr.waitFor('message')]);
    const sent = await cypher.sendMessage('gg wp ✓ <script>');
    assert.equal(sent.status, 200); assert.equal(sent.json.delivered_to, 2);
    const [m1, m2] = await rk;
    assert.equal(m1.text, 'gg wp ✓ <script>'); assert.equal(m2.id, sent.id); assert.equal(m1.from, 'cypher');
    const env = wire.find((e) => e.kind === 'mls_app_msg');
    assert.ok(!Buffer.from(env.payload_b64, 'base64').includes(Buffer.from('gg wp')) && !JSON.stringify(env).includes('cypher'), 'relay-visible envelope is opaque');
    // receipts: blocked while tray-suspended / off-screen, emitted once visible
    assert.equal(await kestrel.sendReceipt(sent.id, { plaintext_ready: true, tray_suspended: true, visibility_state: 'visible', intersection_ratio: 1 }), null);
    assert.equal(await kestrel.sendReceipt(sent.id, { plaintext_ready: true, tray_suspended: false, visibility_state: 'visible', intersection_ratio: 0.3 }), null);
    const receipts = []; cypher.on('receipt', (r) => receipts.push(r));
    const [a, b] = [await kestrel.sendReceipt(sent.id), await nullptr.sendReceipt(sent.id)];
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    await until(() => receipts.length === 2);
    assert.deepEqual(receipts.map((r) => r.reader_handle).sort(), ['kestrel', 'nullptr']);
    for (const r of receipts) {
      assert.equal(r.message_id, sent.id); assert.match(r.display_badge, /^✓ \d{2}:\d{2}:\d{2}$/);
      assert.ok(!r.display_badge.includes('✓✓')); assert.equal(W.verifyReceipt(r, r.reader_handle === 'kestrel' ? kestrel.sig.publicKey : nullptr.sig.publicKey), true);
    }
    assert.ok(!JSON.stringify(wire).includes('sending'));
    cypher.removeAllListeners('receipt'); kestrel.removeAllListeners('envelope');
  });

  test('(e) multi-chunk zero-cache P2P transfer: encrypted, Bao-verified, bounded RAM window, instant auto-vanish', async () => {
    const transferId = 'xfer-' + randomBytes(4).toString('hex');
    const N = 8; const file = Array.from({ length: N }, () => randomBytes(W.BAO_CHUNK));
    const { levels, root } = W.merkleTree(file);
    const key = W.p2pChunkKey(W.exporter(W.epochSecret(groupRoot, cypher.epoch), W.EXPORTER_LABELS.p2p, Buffer.from(transferId), 32), transferId);
    const ready = []; kestrel.on('p2p_chunk_ready', (e) => ready.push(e));
    for (let i = 0; i < N; i++) {
      const r = await j('POST', `${base}/v1/blind/p2p-chunk`, { routing_tag_hex: cypher.tag, sender_nonce: cypher.nonce, transfer_id: transferId, chunk_index: i, total_chunks: N, bao_hash_hex: levels[0][i].toString('hex'), ciphertext_b64: W.sealP2pChunk(key, i, file[i]).toString('base64') });
      assert.equal(r.status, 200); assert.equal(r.json.delivered_to, 2);
    }
    await until(() => ready.length === N);
    assert.deepEqual(ready.map((e) => e.chunk_index), [...Array(N).keys()]);
    assert.ok(ready.every((e) => e.kind === 'p2p_chunk_ready' && e.total_chunks === N));
    // receiver streams chunks, decrypting + verifying each BEFORE use; reassembles bit-for-bit
    const out = [];
    for (let i = 0; i < N; i++) {
      const g = await j('GET', `${base}/v1/blind/p2p-chunk/${transferId}/${i}`); assert.equal(g.status, 200);
      const plain = W.openP2pChunk(key, i, Buffer.from(g.json.ciphertext_b64, 'base64'));
      assert.equal(W.baoVerifyChunk(plain, i, W.merkleProof(levels, i), root), true); assert.equal(g.json.bao_hash_hex, levels[0][i].toString('hex'));
      out.push(plain);
    }
    assert.deepEqual(Buffer.concat(out), Buffer.concat(file));
    // a corrupted chunk (flipped on the wire) is rejected by the receiver, the relay cannot tell
    const g0 = (await j('GET', `${base}/v1/blind/p2p-chunk/${transferId}/0`)).json; const bad = Buffer.from(g0.ciphertext_b64, 'base64'); bad[7] ^= 1;
    assert.throws(() => W.openP2pChunk(key, 0, bad));
    // bounded sliding window: max 32 chunks per transfer, RAM only
    const bigId = 'big-' + randomBytes(3).toString('hex');
    for (let i = 0; i < 40; i++) await j('POST', `${base}/v1/blind/p2p-chunk`, { routing_tag_hex: cypher.tag, sender_nonce: cypher.nonce, transfer_id: bigId, chunk_index: i, total_chunks: 40, bao_hash_hex: '1'.repeat(64), ciphertext_b64: randomBytes(64).toString('base64') });
    assert.equal((await j('GET', `${base}/v1/blind/p2p-chunk/${bigId}/0`)).status, 404, 'oldest chunk slid out');
    assert.equal((await j('GET', `${base}/v1/blind/p2p-chunk/${bigId}/39`)).status, 200);
    let insp = (await j('GET', `${base}/v1/blind/inspect`)).json;
    assert.equal(insp.p2p_chunks_in_ram, N + 32); assert.equal(insp.disk_bytes_written, 0);
    // instant auto-vanish: DELETE purges all in-RAM chunks and notifies every peer
    const vanished = peers().map((p) => p.waitFor('p2p_vanish', (e) => e.transfer_id === transferId));
    const t0 = performance.now();
    const del = await j('DELETE', `${base}/v1/blind/p2p-transfer/${transferId}`);
    assert.equal(del.status, 200); assert.equal(del.json.purged_chunks, N); assert.equal(del.json.purged_bytes, N * (W.BAO_CHUNK + 16));
    await Promise.all(vanished);
    assert.ok(performance.now() - t0 < 250, 'vanish propagated to all peers in well under a frame budget');
    for (let i = 0; i < N; i++) assert.equal((await j('GET', `${base}/v1/blind/p2p-chunk/${transferId}/${i}`)).status, 404);
    assert.equal((await j('DELETE', `${base}/v1/blind/p2p-transfer/${transferId}`)).status, 404);
    // kind:p2p_vanish published by the sender also purges
    const pv = kestrel.waitFor('p2p_vanish', (e) => e.transfer_id === bigId);
    assert.equal((await cypher.publish('p2p_vanish', Buffer.alloc(0), { extra: { transfer_id: bigId } })).status, 200); await pv;
    insp = (await j('GET', `${base}/v1/blind/inspect`)).json;
    assert.equal(insp.p2p_transfers_in_ram, 0); assert.equal(insp.p2p_chunks_in_ram, 0); assert.equal(insp.p2p_bytes_in_ram, 0);
    kestrel.removeAllListeners('p2p_chunk_ready');
  });

  test('(f) /v1/blind/inspect: 0% plaintext, 0 usernames, 0 disk bytes', async () => {
    const r = await j('GET', `${base}/v1/blind/inspect`); assert.equal(r.status, 200);
    const i = r.json;
    assert.equal(i.zero_plaintext_verified, true); assert.equal(i.persistent_db_bytes, 0); assert.equal(i.disk_bytes_written, 0); assert.equal(i.usernames_stored, 0);
    assert.ok(i.recent_opaque_envelopes.length > 0 && i.active_routing_tags.length > 0);
    for (const t of i.active_routing_tags) assert.match(t, /^[0-9a-f]{32}$/);
    for (const e of i.recent_opaque_envelopes) {
      assert.deepEqual(Object.keys(e).sort(), ['byte_len', 'ciphertext_sha256_prefix', 'epoch', 'has_plaintext_fields', 'kind', 'routing_tag_hex', 'seq']);
      assert.equal(e.has_plaintext_fields, false); assert.match(e.ciphertext_sha256_prefix, /^[0-9a-f]{16}$/);
    }
    const everything = r.text + (await j('GET', `${base}/health`)).text;
    for (const s of ['cypher', 'kestrel', 'nullptr', 'gg wp', 'I hat', 'post-rotation', ...nonces()]) assert.ok(!everything.includes(s), `relay audit surface leaked "${s}"`);
    assert.equal((await j('GET', `${base}/health`)).json.zero_disk_cache_bytes, 0);
    // structural proof: the relay source has no filesystem write capability and wrote nothing in the repo root
    const src = readFileSync(path.join(ROOT, 'server', 'nt98-blind-relay.mjs'), 'utf8');
    assert.doesNotMatch(src, /writeFile|createWriteStream|appendFile|writeSync|openSync|mkdtemp|copyFile|unlink|rmSync|renameSync|truncate|node:sqlite|better-sqlite|localStorage/);
    assert.match(src, /import \{ readFile, stat \} from 'node:fs\/promises'/);
    assert.equal(readdirSync(ROOT).sort().join('|'), rootListingBefore, 'no new files appeared');
  });

  test('hosting: SPA fallback, 404 for missing assets, path traversal blocked, /demo served', async () => {
    const spa = await fetch(`${base}/some/client/route?handle=cypher`); assert.equal(spa.status, 200); assert.match(await spa.text(), /<div id="root">/);
    assert.equal((await fetch(`${base}/assets/nope.js`)).status, 404);
    const demo = await fetch(`${base}/demo`); assert.equal(demo.status, 200); assert.match(demo.headers.get('content-type'), /text\/html/);
    assert.equal(await demo.text(), readFileSync(path.join(ROOT, 'prototype', 'nt98-live-demo.html'), 'utf8'));
    for (const p of ['/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/package.json']) {
      const body = await new Promise((resolve) => { const u = new URL(base); http.get({ host: u.hostname, port: u.port, path: p }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ s: res.statusCode, d })); }); });
      assert.ok(body.s === 403 || body.s === 404, `traversal ${p} -> ${body.s}`); assert.ok(!body.d.includes('"nt98-console"'));
    }
  });
});
