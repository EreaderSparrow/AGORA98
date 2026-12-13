import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';
import * as W from '../server/nt98-wire-ref.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const solid = await import('../src/bridge/liveRelayClient.ts');
const media = await import('../src/bridge/liveMediaWebAudio.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('until() timeout');
    await sleep(5);
  }
};

function openSse(baseUrl, tags, clientId) {
  const events = [];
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
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (ev === 'ready') resolve();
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
    ready,
    close() {
      resRef?.destroy();
      req?.destroy();
    },
  };
}

describe('cross-stack interop: SolidJS WebCrypto bridge <-> nt98-blind-relay <-> dist/ bundle', () => {
  let relay;
  let base;
  const GROUP_ID = 'general-console';
  const LAB_SECRET = 'nt98-qa-interop-secret';

  before(async () => {
    relay = createBlindRelayServer();
    ({ url: base } = await relay.start(0));
  });

  after(async () => {
    await relay?.stop();
  });

  test('nt98-blind-route-v1 routing tags and epoch secrets are byte-identical between SolidJS WebCrypto and wire-ref', async () => {
    const root = await solid.groupRootFor(GROUP_ID, LAB_SECRET);
    assert.equal(root.length, 32);

    const seenTags = new Set();
    for (const epoch of [1, 2, 3, 4]) {
      const tsKeys = await solid.deriveEpochKeys(root, epoch);
      const refKeys = W.deriveEpochKeys(Buffer.from(root), epoch);

      assert.equal(tsKeys.routeTagHex, refKeys.routeTagHex, `epoch ${epoch} nt98-blind-route-v1 tag mismatch`);
      assert.equal(tsKeys.routeTagHex.length, 32, '16-byte routing tag must be 32 hex chars');
      assert.ok(!seenTags.has(tsKeys.routeTagHex), 'routing tag must rotate every epoch');
      seenTags.add(tsKeys.routeTagHex);

      const refEs = W.epochSecret(Buffer.from(root), epoch);
      assert.equal(solid.toHex(tsKeys.es), refEs.toString('hex'), `epoch ${epoch} epoch-secret mismatch`);
      assert.equal(
        solid.toHex(tsKeys.keystrokeKey),
        refKeys.keystrokeKey.toString('hex'),
        `epoch ${epoch} nt98-keystroke-dg-v1 key mismatch`,
      );
      assert.equal(
        solid.toHex(tsKeys.sframeBase),
        refKeys.sframeBase.toString('hex'),
        `epoch ${epoch} nt98-sframe-v1 base mismatch`,
      );
    }
  });

  test('KeystrokeDatagramV1 ChaCha20-Poly1305 interoperates bidirectionally across live blind relay with O(1) watermark drop', async () => {
    const root = await solid.groupRootFor(GROUP_ID, LAB_SECRET);
    const epoch = 1;
    const keys = await solid.deriveEpochKeys(root, epoch);
    const refKeys = W.deriveEpochKeys(Buffer.from(root), epoch);

    const sub = openSse(base, [keys.routeTagHex], 'solid-rx');
    await sub.ready;
    try {
      const leaf = (1 << 16) | 7;
      const dg1 = solid.sealKeystrokeDatagram(keys.keystrokeKey, {
        epoch,
        leaf,
        seq: 10,
        flags: solid.KS_FLAGS.ACTIVE,
        cursor: 5,
        text: 'hello',
      });
      const dg2 = solid.sealKeystrokeDatagram(keys.keystrokeKey, {
        epoch,
        leaf,
        seq: 11,
        flags: solid.KS_FLAGS.ACTIVE | solid.KS_FLAGS.BACKSPACE,
        cursor: 4,
        text: 'hell',
      });
      const dgStale = solid.sealKeystrokeDatagram(keys.keystrokeKey, {
        epoch,
        leaf,
        seq: 9,
        flags: solid.KS_FLAGS.ACTIVE,
        cursor: 1,
        text: 'h',
      });

      for (const dg of [dg1, dg2, dgStale]) {
        const res = await W.httpJson('POST', `${base}/v1/blind/publish`, {
          routing_tag_hex: keys.routeTagHex,
          sender_nonce: 'solid-tx',
          kind: 'keystroke_dg',
          epoch,
          payload_b64: solid.b64encode(dg),
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.delivered_to, 1);
      }

      // Also publish one sealed by server/nt98-wire-ref.mjs to verify reverse interop into SolidJS decoder
      const refDg = W.sealKeystroke({
        key: refKeys.keystrokeKey,
        epoch,
        leaf,
        seq: 12,
        flags: W.FLAG_COMMIT_CLEAR,
        cursor: 0,
        text: '',
      });
      const resRef = await W.httpJson('POST', `${base}/v1/blind/publish`, {
        routing_tag_hex: keys.routeTagHex,
        sender_nonce: 'wire-ref-tx',
        kind: 'keystroke_dg',
        epoch,
        payload_b64: Buffer.from(refDg).toString('base64'),
      });
      assert.equal(resRef.status, 200);

      await until(() => sub.events.length === 4);

      const receiver = new solid.DatagramReceiver();
      const payloads = sub.events.map((e) => solid.b64decode(e.payload_b64));

      // Verify wire-ref opens SolidJS-sealed datagram
      const openedByRef = W.openKeystroke(refKeys.keystrokeKey, Buffer.from(payloads[0]));
      assert.equal(openedByRef.text, 'hello');
      assert.equal(openedByRef.leaf, leaf);
      assert.equal(Number(openedByRef.seq), 10);

      // Verify SolidJS DatagramReceiver processes stream & drops stale seq=9 before AEAD
      const r1 = receiver.accept(GROUP_ID, payloads[0], (e) => (e === epoch ? keys.keystrokeKey : null));
      const r2 = receiver.accept(GROUP_ID, payloads[1], (e) => (e === epoch ? keys.keystrokeKey : null));
      const rStale = receiver.accept(GROUP_ID, payloads[2], (e) => (e === epoch ? keys.keystrokeKey : null));
      const r3 = receiver.accept(GROUP_ID, payloads[3], (e) => (e === epoch ? keys.keystrokeKey : null));

      assert.equal(r1.ok, true);
      assert.equal(r1.msg.text, 'hello');
      assert.equal(r2.ok, true);
      assert.equal(r2.msg.text, 'hell');
      assert.equal((r2.msg.flags & solid.KS_FLAGS.BACKSPACE) !== 0, true);
      assert.equal(rStale.ok, false);
      assert.equal(rStale.reason, 'stale');
      assert.equal(r3.ok, true);
      assert.equal((r3.msg.flags & solid.KS_FLAGS.COMMIT_CLEAR) !== 0, true);
      assert.equal(r3.msg.text, '');
      assert.equal(receiver.stats.accepted, 3);
      assert.equal(receiver.stats.droppedStale, 1);
    } finally {
      sub.close();
    }
  });

  test('AES-256-GCM mls_app_msg + ViewportRenderReceiptV1 (single ✓) roundtrip across blind relay with zero plaintext exposure', async () => {
    const root = await solid.groupRootFor(GROUP_ID, LAB_SECRET);
    const epoch = 2;
    const keys = await solid.deriveEpochKeys(root, epoch);
    const refKeys = W.deriveEpochKeys(Buffer.from(root), epoch);

    const sub = openSse(base, [keys.routeTagHex], 'solid-app-rx');
    await sub.ready;
    try {
      const secretBody = 'CLASSIFIED_SOLID_RELAY_INTEROP_PAYLOAD_98';
      const msgAad = solid.concatBytes(solid.utf8('nt98-app-v1'), solid.be64(epoch));
      const sealedApp = await solid.aesGcmSealBytes(
        keys.appKey,
        msgAad,
        solid.utf8(JSON.stringify({ id: 'msg-qa-1', ch: GROUP_ID, from: 'cypher', leaf: 1, text: secretBody, ts: 1700000001 })),
      );

      const pubMsg = await W.httpJson('POST', `${base}/v1/blind/publish`, {
        routing_tag_hex: keys.routeTagHex,
        sender_nonce: 'solid-app-tx',
        kind: 'mls_app_msg',
        epoch,
        payload_b64: solid.b64encode(sealedApp),
      });
      assert.equal(pubMsg.status, 200);

      const renderedAtMs = 1700000005000;
      const receiptBody = {
        message_id: 'msg-qa-1',
        channel_id: GROUP_ID,
        mls_epoch: epoch,
        reader_leaf_index: 2,
        reader_handle: 'kestrel',
        rendered_at_ms: renderedAtMs,
        display_badge: `✓ ${solid.formatHmsLocal(renderedAtMs)}`,
      };
      const receiptAad = solid.concatBytes(solid.utf8('nt98-receipt-v1'), solid.be64(epoch));
      const sealedReceipt = await solid.aesGcmSealBytes(
        keys.appKey,
        receiptAad,
        solid.utf8(JSON.stringify(receiptBody)),
      );

      const pubReceipt = await W.httpJson('POST', `${base}/v1/blind/publish`, {
        routing_tag_hex: keys.routeTagHex,
        sender_nonce: 'solid-receipt-tx',
        kind: 'viewport_receipt',
        epoch,
        payload_b64: solid.b64encode(sealedReceipt),
      });
      assert.equal(pubReceipt.status, 200);

      await until(() => sub.events.length === 2);

      const openNodeAesGcmJson = (rawKey, aad, sealed) => {
        const iv = sealed.subarray(0, 12);
        const tag = sealed.subarray(sealed.length - 16);
        const ct = sealed.subarray(12, sealed.length - 16);
        const dec = createDecipheriv('aes-256-gcm', rawKey, iv);
        dec.setAAD(Buffer.from(aad));
        dec.setAuthTag(tag);
        return JSON.parse(Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'));
      };

      // Decrypt both with SolidJS WebCrypto AND node:crypto using wire-ref derived appKey
      const appBytes = solid.b64decode(sub.events[0].payload_b64);
      const appFromSolid = JSON.parse(solid.fromUtf8(await solid.aesGcmOpenBytes(keys.appKey, msgAad, appBytes)));
      const appFromRef = openNodeAesGcmJson(refKeys.appKey, msgAad, Buffer.from(appBytes));
      assert.equal(appFromSolid.text, secretBody);
      assert.deepEqual(appFromRef, appFromSolid);

      const rcptBytes = solid.b64decode(sub.events[1].payload_b64);
      const rcptFromSolid = JSON.parse(solid.fromUtf8(await solid.aesGcmOpenBytes(keys.appKey, receiptAad, rcptBytes)));
      const rcptFromRef = openNodeAesGcmJson(refKeys.appKey, receiptAad, Buffer.from(rcptBytes));
      assert.match(rcptFromSolid.display_badge, /^✓ \d{2}:\d{2}:\d{2}$/);
      assert.deepEqual(rcptFromRef, rcptFromSolid);

      // Relay inspect audit must never contain plaintext
      const insp = await W.httpJson('GET', `${base}/v1/blind/inspect`);
      assert.equal(insp.status, 200);
      assert.ok(!insp.text.includes(secretBody), 'relay inspect leaked app message plaintext');
      assert.ok(!insp.text.includes('kestrel'), 'relay inspect leaked reader handle');
      assert.equal(insp.json.zero_plaintext_verified, true);
      assert.equal(insp.json.disk_bytes_written, 0);
      assert.equal(insp.json.persistent_db_bytes, 0);
      assert.equal(insp.json.usernames_stored, 0);
    } finally {
      sub.close();
    }
  });

  test('SFrame [E, E-1, E-2] 3-epoch ring interoperates between liveMediaWebAudio.ts and wire-ref over live relay', async () => {
    const root = await solid.groupRootFor('voice-room', LAB_SECRET);
    const solidRing = new media.SFrameKeyRing();
    const refRing = new W.SframeRfc9605Ring();
    const epochKeys = new Map();

    for (const e of [1, 2, 3]) {
      const k = await solid.deriveEpochKeys(root, e);
      epochKeys.set(e, k);
      solidRing.install(e, k.sframeBase);
      refRing.install(e, Buffer.from(k.sframeBase));
    }
    assert.deepEqual(solidRing.epochs(), [3, 2, 1]);

    const sub = openSse(base, [epochKeys.get(3).routeTagHex], 'solid-sframe-rx');
    await sub.ready;
    try {
      const leaf = 42;
      const p1 = await solidRing.encrypt(1, leaf, 101, media.buildMediaPacket(media.MEDIA_TYPE.VOICE, 'cypher', new Uint8Array([1, 2, 3, 4])));
      const p2 = await solidRing.encrypt(2, leaf, 102, media.buildMediaPacket(media.MEDIA_TYPE.VOICE, 'cypher', new Uint8Array([5, 6, 7, 8])));
      const p3 = await solidRing.encrypt(3, leaf, 103, media.buildMediaPacket(media.MEDIA_TYPE.SCREEN_THUMB, 'cypher', new Uint8Array([9, 10, 11])));

      // Length-prefix bundle exactly as LiveRelayClient.sendSframePackets does
      const packedParts = [];
      for (const p of [p1, p2, p3]) {
        const len = new Uint8Array(2);
        new DataView(len.buffer).setUint16(0, p.length, false);
        packedParts.push(len, p);
      }
      const packed = solid.concatBytes(...packedParts);

      const pub = await W.httpJson('POST', `${base}/v1/blind/publish`, {
        routing_tag_hex: epochKeys.get(3).routeTagHex,
        sender_nonce: 'solid-sframe-tx',
        kind: 'sframe_media',
        epoch: 3,
        payload_b64: solid.b64encode(packed),
      });
      assert.equal(pub.status, 200);
      await until(() => sub.events.length === 1);

      // Unpack and decrypt all 3 epochs [E, E-1, E-2] using BOTH rings
      const wire = solid.b64decode(sub.events[0].payload_b64);
      const dv = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
      const frames = [];
      for (let off = 0; off + 2 <= wire.length;) {
        const n = dv.getUint16(off, false);
        off += 2;
        frames.push(wire.subarray(off, off + n));
        off += n;
      }
      assert.equal(frames.length, 3);

      for (let i = 0; i < frames.length; i++) {
        const decSolid = await solidRing.decrypt(frames[i]);
        const decRefBuf = refRing.decrypt(Buffer.from(frames[i]));
        assert.equal(decSolid.epoch, i + 1);
        assert.equal(solid.toHex(decSolid.payload), decRefBuf.toString('hex'));
        const parsed = media.parseMediaPacket(decSolid.payload);
        assert.equal(parsed.handle, 'cypher');
      }

      // Advance ring to epoch 4 -> E-3 (epoch 1) is evicted, E-2 (epoch 2) remains valid & replay rejected
      const k4 = await solid.deriveEpochKeys(root, 4);
      solidRing.install(4, k4.sframeBase);
      assert.deepEqual(solidRing.epochs(), [4, 3, 2]);
      await assert.rejects(() => solidRing.decrypt(frames[0]), media.SFrameEpochEvicted);
      await assert.rejects(() => solidRing.decrypt(frames[1]), /Duplicate replayed SFrame ctr/);
      const p2Fresh = await solidRing.encrypt(2, leaf, 104, media.buildMediaPacket(media.MEDIA_TYPE.VOICE, 'cypher', new Uint8Array([12, 13, 14])));
      const stillValid = await solidRing.decrypt(p2Fresh);
      assert.equal(stillValid.epoch, 2);
    } finally {
      sub.close();
    }
  });

  test('/v1/blind/p2p-chunk + Bao HMAC verification + instant auto-vanish (0 B disk cache)', async () => {
    const root = await solid.groupRootFor(GROUP_ID, LAB_SECRET);
    const epoch = 1;
    const keys = await solid.deriveEpochKeys(root, epoch);
    const transferId = `nt98-qa-xfer-${Date.now()}`;
    const sk = await solid.deriveSwarmKeys(keys, transferId);

    const sub = openSse(base, [keys.routeTagHex], 'solid-p2p-rx');
    await sub.ready;
    try {
      const chunks = [
        solid.utf8('CHUNK-0-SENSITIVE-ARCHIVE-BYTES-ALPHA'),
        solid.utf8('CHUNK-1-SENSITIVE-ARCHIVE-BYTES-BETA'),
      ];

      for (let i = 0; i < chunks.length; i++) {
        const sealed = await solid.sealSwarmChunk(sk, i, chunks[i]);
        const baoHex = await solid.swarmLeafHashHex(sk, i, chunks[i]);
        const res = await W.httpJson('POST', `${base}/v1/blind/p2p-chunk`, {
          routing_tag_hex: keys.routeTagHex,
          sender_nonce: 'solid-p2p-tx',
          transfer_id: transferId,
          chunk_index: i,
          total_chunks: chunks.length,
          bao_hash_hex: baoHex,
          ciphertext_b64: solid.b64encode(sealed),
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.ok, true);
      }

      await until(() => sub.events.filter((e) => e.kind === 'p2p_chunk_ready').length === 2);

      // Receiver fetches each encrypted chunk, decrypts with SwarmKeys, and verifies keyed Bao leaf hash
      for (let i = 0; i < chunks.length; i++) {
        const fetched = await W.httpJson('GET', `${base}/v1/blind/p2p-chunk/${encodeURIComponent(transferId)}/${i}`);
        assert.equal(fetched.status, 200);
        const plain = await solid.openSwarmChunk(sk, i, solid.b64decode(fetched.json.ciphertext_b64));
        const expectedBao = await solid.swarmLeafHashHex(sk, i, plain);
        assert.equal(fetched.json.bao_hash_hex, expectedBao);
        assert.equal(solid.fromUtf8(plain), solid.fromUtf8(chunks[i]));
      }

      // Instant auto-vanish purge
      const del = await W.httpJson('DELETE', `${base}/v1/blind/p2p-transfer/${encodeURIComponent(transferId)}`);
      assert.equal(del.status, 200);
      assert.equal(del.json.ok, true);
      assert.ok(del.json.purged_chunks >= 2);

      // Post-vanish: chunk GET must return 404 and relay RAM + disk must be 0
      const afterGet = await W.httpJson('GET', `${base}/v1/blind/p2p-chunk/${encodeURIComponent(transferId)}/0`);
      assert.equal(afterGet.status, 404);
      const insp = await W.httpJson('GET', `${base}/v1/blind/inspect`);
      assert.equal(insp.json.zero_plaintext_verified, true);
      assert.equal(insp.json.disk_bytes_written, 0);
      assert.equal(insp.json.p2p_bytes_in_ram, 0);
      assert.equal(insp.json.p2p_transfers_in_ram, 0);
      assert.equal(insp.json.p2p_chunks_in_ram, 0);
      assert.ok(insp.json.p2p_purges >= 1);
      assert.ok(!insp.text.includes('SENSITIVE-ARCHIVE'));
    } finally {
      sub.close();
    }
  });

  test('GET / serves freshly built dist/index.html and all referenced JS/CSS bundles with HTTP 200', async () => {
    const diskIndex = readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') || '', /text\/html/i);
    const html = await rootRes.text();
    assert.equal(html, diskIndex, 'GET / must serve exact dist/index.html');

    const assetRefs = [
      ...[...html.matchAll(/<script[^>]+src="([^"]+)"/gi)].map((m) => ({ href: m[1], kind: 'js' })),
      ...[...html.matchAll(/<link[^>]+href="([^"]+\.css)"/gi)].map((m) => ({ href: m[1], kind: 'css' })),
    ];
    assert.ok(assetRefs.some((a) => a.kind === 'js'), 'dist/index.html must reference a JS bundle');
    assert.ok(assetRefs.some((a) => a.kind === 'css'), 'dist/index.html must reference a CSS bundle');

    for (const asset of assetRefs) {
      const url = new URL(asset.href, base).toString();
      const res = await fetch(url);
      assert.equal(res.status, 200, `${asset.href} must return HTTP 200`);
      const body = await res.text();
      const diskPath = path.join(ROOT, 'dist', asset.href.replace(/^\//, ''));
      assert.equal(body, readFileSync(diskPath, 'utf8'), `${asset.href} served bytes must match dist/`);
      if (asset.kind === 'js') {
        assert.match(res.headers.get('content-type') || '', /javascript/i);
        assert.ok(body.length > 10_000, 'JS bundle must be non-empty');
      } else {
        assert.match(res.headers.get('content-type') || '', /text\/css/i);
        assert.match(body, /border-radius:\s*0(px)?\s*!important/);
      }
    }
  });
});
