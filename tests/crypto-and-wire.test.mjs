import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomBytes } from 'node:crypto';
import * as W from '../server/nt98-wire-ref.mjs';

const KEY = randomBytes(32);

describe('KeystrokeDatagramV1 wire format (INTERFACE_CONTRACTS §4.1)', () => {
  test('26-byte header layout is byte-exact', () => {
    const h = W.encodeKsHeader({ flags: 0x03, epoch: 0x0102030405060708n, leaf: 0xaabbccdd, seq: 0x1112131415161718n, cursor: 0x0a0b, utf8Len: 5 });
    assert.equal(h.length, 26);
    assert.equal(W.KS_HEADER_LEN, 26);
    assert.equal(h[0], 0x98);
    assert.equal(h[1], 0x03);
    assert.equal(h.readBigUInt64BE(2), 0x0102030405060708n);
    assert.equal(h.readUInt32BE(10), 0xaabbccdd);
    assert.equal(h.readBigUInt64BE(14), 0x1112131415161718n);
    assert.equal(h.readUInt16BE(22), 0x0a0b);
    assert.equal(h.readUInt16BE(24), 5);
  });

  test('flag constants match the contract', () => {
    assert.deepEqual([W.FLAG_ACTIVE_TYPING, W.FLAG_BACKSPACE_DELTA, W.FLAG_COMMIT_CLEAR, W.FLAG_IDLE_EXPIRE], [1, 2, 4, 8]);
  });

  test('datagram = 26B AAD header + ciphertext + 16B Poly1305 tag; roundtrips', () => {
    const text = 'I hat…✓ 日本';
    const dg = W.sealKeystroke({ key: KEY, epoch: 7, leaf: 3, seq: 1, flags: W.FLAG_ACTIVE_TYPING, cursor: 4, text });
    const n = Buffer.byteLength(text);
    assert.equal(dg.length, 26 + n + 16);
    const o = W.openKeystroke(KEY, dg);
    assert.equal(o.text, text);
    assert.equal(o.epoch, 7n); assert.equal(o.leaf, 3); assert.equal(o.seq, 1n); assert.equal(o.cursor, 4);
    assert.ok(!dg.includes(Buffer.from(text)), 'ciphertext must not contain plaintext bytes');
  });

  test('utf8_len is bounded to 0..=512', () => {
    assert.doesNotThrow(() => W.sealKeystroke({ key: KEY, epoch: 1, leaf: 0, seq: 1, text: 'a'.repeat(512) }));
    assert.throws(() => W.sealKeystroke({ key: KEY, epoch: 1, leaf: 0, seq: 1, text: 'a'.repeat(513) }), RangeError);
    assert.equal(W.sealKeystroke({ key: KEY, epoch: 1, leaf: 0, seq: 1, text: '' }).length, 42);
  });

  test('stateless 12B nonce = leaf(4B BE) || seq(8B BE)', () => {
    const n = W.ksNonce(0x01020304, 0x0a0b0c0d0e0f1011n);
    assert.equal(n.length, 12);
    assert.equal(n.toString('hex'), '010203040a0b0c0d0e0f1011');
  });

  test('stateless nonce: any arrival order / any loss decrypts with zero cipher desync', () => {
    const dgs = Array.from({ length: 50 }, (_, i) => W.sealKeystroke({ key: KEY, epoch: 1, leaf: 2, seq: i + 1, text: `msg-${i}` }));
    const shuffled = dgs.map((d, i) => [Math.random(), i, d]).sort((a, b) => a[0] - b[0]);
    for (const [, i, d] of shuffled) assert.equal(W.openKeystroke(KEY, d).text, `msg-${i}`);
    for (const i of [0, 7, 8, 9, 33, 49]) assert.equal(W.openKeystroke(KEY, dgs[i]).text, `msg-${i}`); // "lossy" subset
  });

  test('distinct (leaf, seq) pairs never reuse a nonce/keystream', () => {
    const a = W.sealKeystroke({ key: KEY, epoch: 1, leaf: 1, seq: 5, text: 'same' });
    const b = W.sealKeystroke({ key: KEY, epoch: 1, leaf: 2, seq: 5, text: 'same' });
    const c = W.sealKeystroke({ key: KEY, epoch: 1, leaf: 1, seq: 6, text: 'same' });
    assert.notEqual(a.subarray(26, 30).toString('hex'), b.subarray(26, 30).toString('hex'));
    assert.notEqual(a.subarray(26, 30).toString('hex'), c.subarray(26, 30).toString('hex'));
  });

  test('AAD tamper: flipping ANY of the 26 header bytes is rejected', () => {
    const dg = W.sealKeystroke({ key: KEY, epoch: 9, leaf: 4, seq: 10, flags: 1, cursor: 3, text: 'secret' });
    for (let i = 0; i < 26; i++) {
      const t = Buffer.from(dg); t[i] ^= 0x01;
      assert.throws(() => W.openKeystroke(KEY, t), `header byte ${i} tamper must fail`);
    }
  });

  test('ciphertext / tag tamper and wrong key are rejected', () => {
    const dg = W.sealKeystroke({ key: KEY, epoch: 1, leaf: 0, seq: 1, text: 'hello world' });
    for (let i = 26; i < dg.length; i++) { const t = Buffer.from(dg); t[i] ^= 0x80; assert.throws(() => W.openKeystroke(KEY, t)); }
    assert.throws(() => W.openKeystroke(randomBytes(32), dg));
    assert.throws(() => W.openKeystroke(KEY, dg.subarray(0, dg.length - 1)), /length mismatch|too short/);
    const badMagic = Buffer.from(dg); badMagic[0] = 0x99;
    assert.throws(() => W.openKeystroke(KEY, badMagic), /magic/);
  });
});

describe('Anti-jitter monotonic drop rule: seq <= high_watermark dropped in O(1)', () => {
  const keyFor = () => KEY;
  const mk = (leaf, seq, text = 'x') => W.sealKeystroke({ key: KEY, epoch: 1, leaf, seq, text });

  test('replay and out-of-order datagrams are dropped; newer accepted', () => {
    const r = new W.DatagramReceiver();
    assert.equal(r.accept(mk(1, 5, 'five'), keyFor).ok, true);
    assert.equal(r.accept(mk(1, 6, 'six'), keyFor).ok, true);
    assert.deepEqual(r.accept(mk(1, 6, 'six'), keyFor), { ok: false, reason: 'stale' }); // replay (==)
    assert.deepEqual(r.accept(mk(1, 5, 'five'), keyFor), { ok: false, reason: 'stale' }); // out-of-order (<)
    assert.deepEqual(r.accept(mk(1, 2, 'two'), keyFor), { ok: false, reason: 'stale' });
    const ok = r.accept(mk(1, 9, 'nine'), keyFor); assert.equal(ok.ok, true); assert.equal(ok.text, 'nine');
    assert.equal(r.accept(mk(1, 7, 'seven'), keyFor).ok, false); // skipped-then-late is dropped (no HOL stall)
    assert.equal(r.stats.dropped_stale, 4);
  });

  test('drop happens BEFORE any AEAD work (O(1) header-only check)', () => {
    const r = new W.DatagramReceiver();
    r.accept(mk(1, 100), keyFor);
    const before = r.stats.decrypt_calls;
    for (let i = 0; i < 5000; i++) r.accept(mk(1, (i % 100) + 1), keyFor);
    assert.equal(r.stats.decrypt_calls, before, 'stale datagrams must never reach decrypt');
    assert.equal(r.stats.dropped_stale, 5000);
    assert.equal(r.watermark.size, 1, 'state is O(senders), not O(packets)');
  });

  test('watermarks are per sender leaf', () => {
    const r = new W.DatagramReceiver();
    assert.equal(r.accept(mk(1, 50), keyFor).ok, true);
    assert.equal(r.accept(mk(2, 3), keyFor).ok, true, 'leaf 2 has an independent watermark');
    assert.equal(r.accept(mk(1, 49), keyFor).ok, false);
  });

  test('forged high-seq datagram with a bad tag cannot poison the watermark', () => {
    const r = new W.DatagramReceiver();
    r.accept(mk(1, 10), keyFor);
    const forged = W.sealKeystroke({ key: randomBytes(32), epoch: 1, leaf: 1, seq: 1_000_000, text: 'evil' });
    assert.deepEqual(r.accept(forged, keyFor), { ok: false, reason: 'auth' });
    assert.equal(r.accept(mk(1, 11), keyFor).ok, true);
  });

  test('simulated 15% loss + reorder: zero stall, watermark strictly increases', () => {
    const r = new W.DatagramReceiver();
    const sent = Array.from({ length: 2000 }, (_, i) => i + 1).filter(() => Math.random() > 0.15);
    const net = sent.map((s, i) => [i + (Math.random() < 0.2 ? Math.floor(Math.random() * 6) : 0), s]).sort((a, b) => a[0] - b[0]);
    let last = 0;
    for (const [, s] of net) { const o = r.accept(mk(7, s), keyFor); if (o.ok) { assert.ok(o.seq > BigInt(last)); last = Number(o.seq); } }
    assert.equal(r.stats.accepted + r.stats.dropped_stale, sent.length);
  });
});

describe('O(log N) MLS ratchet tree math (RFC 9420 App. C) up to 4,096 leaves', () => {
  test('node width / root known vectors', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 8].map(W.nodeWidth), [1, 3, 5, 7, 9, 15]);
    assert.deepEqual([1, 2, 3, 4, 5, 8].map(W.treeRoot), [0, 1, 3, 3, 7, 7]);
  });

  test('direct path == ceil(log2 N) for every power-of-two group up to 4,096', () => {
    for (let e = 0; e <= 12; e++) {
      const n = 1 << e;
      for (const leaf of new Set([0, n - 1, n >> 1])) assert.equal(W.directPath(leaf, n).length, e, `N=${n} leaf=${leaf}`);
    }
  });

  test('every leaf of every N in 1..4096 (sampled) has |directPath| == |copath| <= ceil(log2 N)', () => {
    const ns = [...Array.from({ length: 64 }, (_, i) => i + 1), 100, 255, 256, 257, 511, 1000, 1023, 1025, 2047, 2049, 3000, 4095, 4096];
    for (const n of ns) {
      const bound = W.ceilLog2(n);
      for (let leaf = 0; leaf < n; leaf += Math.max(1, Math.floor(n / 97))) {
        const dp = W.directPath(leaf, n); const cp = W.copath(leaf, n);
        assert.ok(dp.length <= bound, `N=${n} leaf=${leaf} dp=${dp.length} > ${bound}`);
        assert.equal(cp.length, dp.length);
        if (n > 1) assert.equal(dp[dp.length - 1], W.treeRoot(n), 'direct path ends at root');
      }
    }
  });

  test('parent/child consistency over the full N=4096 tree (8191 nodes)', () => {
    const n = 4096; const w = W.nodeWidth(n); const root = W.treeRoot(n);
    for (let x = 0; x < w; x++) {
      if (x === root) continue;
      const p = W.treeParent(x, n);
      assert.ok(W.treeLeft(p) === x || W.treeRight(p, n) === x, `node ${x} not a child of ${p}`);
    }
    for (let leaf = 0; leaf < n; leaf++) assert.equal(W.directPath(leaf, n).length, 12);
  });

  test('left-balanced non-power-of-two trees stay consistent (N=1000, 4095)', () => {
    for (const n of [1000, 4095]) {
      const w = W.nodeWidth(n); const root = W.treeRoot(n);
      for (let x = 0; x < w; x++) if (x !== root) { const p = W.treeParent(x, n); assert.ok(p < w); assert.ok(W.treeLeft(p) === x || W.treeRight(p, n) === x); }
    }
  });

  test('commit emits exactly |copath| = O(log N) ciphertexts vs O(N) pairwise (N=4096 -> 12 vs 4095)', () => {
    const t = new W.RatchetTreeSim(4096);
    const c = t.commit(1234);
    assert.equal(c.ciphertexts.length, 12);
    assert.equal(c.directPathLen, 12);
    assert.ok(c.ciphertexts.length * 100 < 4095);
    const small = new W.RatchetTreeSim(16).commit(5);
    assert.equal(small.ciphertexts.length, 4);
    assert.ok(c.ciphertexts.length - small.ciphertexts.length === 8, '256x more members costs only +8 ciphertexts');
  });

  test('canonical exporter labels derive distinct 32/16-byte keys', () => {
    const g = randomBytes(32); const k = W.deriveEpochKeys(g, 5);
    assert.equal(k.keystrokeKey.length, 32); assert.equal(k.routeTagHex.length, 32); assert.equal(k.sframeBase.length, 32);
    assert.notEqual(k.routeTagHex, W.deriveEpochKeys(g, 6).routeTagHex, 'routing tag rotates every epoch');
    assert.notEqual(k.keystrokeKey.toString('hex'), k.sframeBase.toString('hex'));
    assert.deepEqual(W.EXPORTER_LABELS, { sframe: 'nt98-sframe-v1', keystroke: 'nt98-keystroke-dg-v1', p2p: 'nt98-p2p-swarm-v1', route: 'nt98-blind-route-v1' });
  });
});

describe('nt98_acl_tree (0xF998) RBAC', () => {
  const owner = crypto.generateKeyPairSync('ed25519');
  const acl = new W.AclTree([[0, W.Role.ServerOwner], [1, W.Role.Admin], [2, W.Role.ChannelMod], [3, W.Role.Member], [4, W.Role.Speaker], [5, W.Role.ChannelMod]], { signerLeaf: 0, signerKey: owner.privateKey });
  const deny = (leaf, action) => assert.throws(() => W.verifyCommitAuthorization(acl, leaf, action, owner.publicKey), (e) => e instanceof W.PermissionDenied && e.code === 'PermissionDenied');
  const allow = (leaf, action) => assert.doesNotThrow(() => W.verifyCommitAuthorization(acl, leaf, action, owner.publicKey));

  test('unauthorized kick -> PermissionDenied (member/speaker cannot Remove anyone)', () => {
    deny(3, { type: 'RemoveMember', target: 4 });
    deny(4, { type: 'RemoveMember', target: 3 });
    deny(3, { type: 'RemoveMember', target: 0 });
  });
  test('moderator may kick lower ranks only; cannot kick peers, admins or the owner', () => {
    allow(2, { type: 'RemoveMember', target: 3 });
    deny(2, { type: 'RemoveMember', target: 5 }); // equal rank
    deny(2, { type: 'RemoveMember', target: 1 });
    deny(2, { type: 'RemoveMember', target: 0 });
    deny(1, { type: 'RemoveMember', target: 0 });
  });
  test('privilege escalation is denied (self-promote, grant >= own rank, owner role)', () => {
    deny(3, { type: 'SetRole', target: 3, newRole: W.Role.Admin });
    deny(2, { type: 'SetRole', target: 3, newRole: W.Role.Speaker }); // no MANAGE_ROLES
    deny(1, { type: 'SetRole', target: 3, newRole: W.Role.Admin }); // grant == own rank
    deny(1, { type: 'SetRole', target: 3, newRole: W.Role.ServerOwner });
    deny(1, { type: 'SetRole', target: 0, newRole: W.Role.Member }); // cannot demote the owner
    allow(1, { type: 'SetRole', target: 3, newRole: W.Role.Speaker });
  });
  test('wholesale ACL replacement / channel lock / epoch rotation need the right bits', () => {
    deny(1, { type: 'ReplaceAcl' }); deny(3, { type: 'LockChannel', locked: true }); deny(4, { type: 'RotateEpoch' });
    allow(0, { type: 'ReplaceAcl' }); allow(2, { type: 'LockChannel', locked: true }); allow(2, { type: 'RotateEpoch' });
  });
  test('non-members and the owner leaving are denied; ordinary self-leave is allowed', () => {
    deny(99, { type: 'RotateEpoch' });
    deny(0, { type: 'RemoveMember', target: 0 });
    allow(3, { type: 'RemoveMember', target: 3 });
  });
  test('add-member: needs ADD_MEMBER, strictly lower role, never ServerOwner', () => {
    deny(3, { type: 'AddMember', target: 20, role: W.Role.Member });
    deny(2, { type: 'AddMember', target: 20, role: W.Role.ChannelMod });
    deny(0, { type: 'AddMember', target: 20, role: W.Role.ServerOwner });
    allow(2, { type: 'AddMember', target: 20, role: W.Role.Member });
  });
  test('forged / tampered ACL signature is rejected', () => {
    const forged = new W.AclTree([[0, W.Role.Member], [3, W.Role.ServerOwner]], { signerLeaf: 3, signerKey: crypto.generateKeyPairSync('ed25519').privateKey });
    assert.throws(() => W.verifyCommitAuthorization(forged, 3, { type: 'ReplaceAcl' }, owner.publicKey), W.PermissionDenied);
    const tampered = new W.AclTree([[0, W.Role.ServerOwner], [3, W.Role.Member]], { signerKey: owner.privateKey });
    tampered.entries.get(3).role = W.Role.Admin; // post-signature edit
    assert.throws(() => W.verifyCommitAuthorization(tampered, 3, { type: 'SetRole', target: 3, newRole: W.Role.Admin }, owner.publicKey), W.PermissionDenied);
  });
  test('property test: 2,000 random unprivileged kick/escalate commits are ALL denied', () => {
    for (let i = 0; i < 2000; i++) {
      const actor = [3, 4][i % 2]; const target = [0, 1, 2, 3, 4, 5][Math.floor(Math.random() * 6)];
      const action = Math.random() < 0.5 ? { type: 'RemoveMember', target } : { type: 'SetRole', target, newRole: Math.floor(Math.random() * 4) };
      if (action.type === 'RemoveMember' && target === actor) continue; // self-leave is legal
      deny(actor, action);
    }
  });
});

describe('SFrame 3-epoch live rotation ring [E, E-1, E-2]', () => {
  const root = randomBytes(32);
  const base = (e) => W.deriveEpochKeys(root, e).sframeBase;
  const mkRing = (upTo) => { const r = new W.SframeEpochRing(); for (let e = 1; e <= upTo; e++) r.install(e, base(e)); return r; };

  test('ring retains exactly [E, E-1, E-2]', () => {
    const r = mkRing(10);
    assert.deepEqual(r.epochs(), [10, 9, 8]);
    assert.equal(W.SFRAME_RING_SIZE, 3);
  });
  test('frames from E, E-1 and E-2 all decrypt (glitch-free transition)', () => {
    const sender = mkRing(10); const recv = mkRing(10);
    for (const e of [10, 9, 8]) { const f = sender.encrypt(e, 4, 1, Buffer.from(`frame@${e}`)); assert.equal(recv.decrypt(f).toString(), `frame@${e}`); }
  });
  test('E-3 is evicted and rejected after rotation', () => {
    const sender = mkRing(10); const f7 = (() => { const r = mkRing(7); return r.encrypt(7, 1, 1, Buffer.from('old')); })();
    assert.throws(() => sender.decrypt(f7), W.SframeEpochEvicted);
    const recv = mkRing(9); const f8 = mkRing(9).encrypt(8, 1, 1, Buffer.from('x'));
    assert.equal(recv.decrypt(f8).toString(), 'x'); recv.install(10, base(10)); recv.install(11, base(11));
    assert.throws(() => recv.decrypt(f8), W.SframeEpochEvicted, 'epoch 8 evicted once 11 installed');
  });
  test('rotation every "5 s" during continuous streaming: 0 authentication drops when lag <= 2 epochs', () => {
    const tx = new W.SframeEpochRing(); const rx = new W.SframeEpochRing(); let drops = 0, ok = 0;
    tx.install(1, base(1)); rx.install(1, base(1));
    for (let e = 2; e <= 60; e++) {
      tx.install(e, base(e));
      for (let i = 0; i < 20; i++) {
        const frameEpoch = i < 10 ? e - 1 : e; // in-flight frames from the previous epoch straddle the rotation
        const f = tx.encrypt(frameEpoch, 7, BigInt(e * 100 + i), Buffer.from('opus-510k'));
        if (i === 5) rx.install(e, base(e)); // receiver commits a bit later than the sender
        try { rx.decrypt(f); ok++; } catch { drops++; }
      }
    }
    assert.equal(drops, 0); assert.equal(ok, 59 * 20);
  });
  test('AAD (epoch/leaf/ctr header) and ciphertext tamper rejected; wrong sender leaf key rejected', () => {
    const r = mkRing(5); const f = r.encrypt(5, 2, 9, Buffer.from('media'));
    for (const i of [0, 7, 8, 11, 12, 19, 20, f.length - 1]) { const t = Buffer.from(f); t[i] ^= 1; assert.throws(() => r.decrypt(t), undefined, `byte ${i}`); }
    const spoof = Buffer.from(f); spoof.writeUInt32BE(3, 8); assert.throws(() => r.decrypt(spoof));
  });
  test('per-sender key separation + 4K-sized frame roundtrip', () => {
    const r = mkRing(3); const big = randomBytes(31250);
    const a = r.encrypt(3, 1, 1, big); const b = r.encrypt(3, 2, 1, big);
    assert.notDeepEqual(a.subarray(20), b.subarray(20));
    assert.deepEqual(r.decrypt(a), big);
  });
});

describe('ViewportRenderReceiptV1: single ✓ only when all 3 predicates hold', () => {
  const ok = { plaintext_ready: true, tray_suspended: false, visibility_state: 'visible', intersection_ratio: 0.85 };
  test('truth table: any single failing predicate blocks the receipt', () => {
    assert.equal(W.receiptPredicates(ok).all, true);
    assert.equal(W.receiptPredicates({ ...ok, plaintext_ready: false }).all, false);
    assert.equal(W.receiptPredicates({ ...ok, tray_suspended: true }).all, false);
    assert.equal(W.receiptPredicates({ ...ok, visibility_state: 'hidden' }).all, false);
    assert.equal(W.receiptPredicates({ ...ok, intersection_ratio: 0.8499 }).all, false);
    assert.equal(W.receiptPredicates({ ...ok, intersection_ratio: 1 }).all, true);
    assert.equal(W.receiptPredicates({ ...ok, intersection_ratio: undefined }).all, false);
    assert.equal(W.MIN_VIEWPORT_INTERSECTION, 0.85);
  });
  test('exhaustive 2^3 predicate matrix', () => {
    for (let m = 0; m < 8; m++) {
      const s = { plaintext_ready: !!(m & 1), tray_suspended: !(m & 2), visibility_state: 'visible', intersection_ratio: m & 4 ? 0.9 : 0.1 };
      assert.equal(W.receiptPredicates(s).all, m === 7);
    }
  });
  test('builder emits nothing while the tray is suspended or the message is off-screen', () => {
    const k = crypto.generateKeyPairSync('ed25519').privateKey;
    const base = { messageId: 'ab'.repeat(16), channelId: 'general', epoch: 3, readerLeaf: 1, readerHandle: 'kestrel', renderedAtMs: Date.now(), signerKey: k };
    assert.equal(W.buildReceipt({ ...base, signals: { ...ok, tray_suspended: true } }), null);
    assert.equal(W.buildReceipt({ ...base, signals: { ...ok, intersection_ratio: 0.5 } }), null);
    assert.ok(W.buildReceipt({ ...base, signals: ok }));
  });
  test('badge is exactly "✓ HH:MM:SS" — never ✓✓, "sending" or "sent"; signature verifies and tamper fails', () => {
    const kp = crypto.generateKeyPairSync('ed25519');
    const r = W.buildReceipt({ messageId: 'cd'.repeat(16), channelId: 'general', epoch: 3, readerLeaf: 1, readerHandle: 'kestrel', renderedAtMs: new Date(2026, 0, 2, 14, 32, 14).getTime(), signals: ok, signerKey: kp.privateKey });
    assert.equal(r.display_badge, '✓ 14:32:14');
    assert.match(r.display_badge, /^✓ \d{2}:\d{2}:\d{2}$/);
    assert.ok(!r.display_badge.includes('✓✓') && !/sending|sent/i.test(JSON.stringify(r)));
    assert.equal(W.verifyReceipt(r, kp.publicKey), true);
    assert.equal(W.verifyReceipt({ ...r, rendered_at_ms: r.rendered_at_ms + 1 }, kp.publicKey), false);
    assert.equal(W.verifyReceipt({ ...r, display_badge: '✓✓ 14:32:14' }, kp.publicKey), false);
    assert.equal(W.verifyReceipt(r, crypto.generateKeyPairSync('ed25519').publicKey), false);
  });
});

describe('Bao-style verified streaming + per-chunk AEAD (zero-cache P2P)', () => {
  const chunks = Array.from({ length: 13 }, () => randomBytes(W.BAO_CHUNK));
  const { levels, root } = W.merkleTree(chunks);

  test('every authentic chunk verifies against the root with its inclusion proof', () => {
    for (let i = 0; i < chunks.length; i++) assert.equal(W.baoVerifyChunk(chunks[i], i, W.merkleProof(levels, i), root), true, `chunk ${i}`);
  });
  test('a single flipped bit in any chunk is rejected BEFORE use', () => {
    for (let i = 0; i < chunks.length; i++) {
      const bad = Buffer.from(chunks[i]); bad[Math.floor(Math.random() * bad.length)] ^= 0x01;
      assert.equal(W.baoVerifyChunk(bad, i, W.merkleProof(levels, i), root), false, `corrupted chunk ${i}`);
    }
  });
  test('swapped / mis-indexed chunk and wrong root are rejected', () => {
    assert.equal(W.baoVerifyChunk(chunks[3], 4, W.merkleProof(levels, 4), root), false);
    assert.equal(W.baoVerifyChunk(chunks[3], 3, W.merkleProof(levels, 4), root), false);
    assert.equal(W.baoVerifyChunk(chunks[0], 0, W.merkleProof(levels, 0), randomBytes(32)), false);
    assert.equal(W.baoVerifyChunk(Buffer.concat([chunks[0], Buffer.from([0])]), 0, W.merkleProof(levels, 0), root), false);
  });
  test('ChaCha20-Poly1305 chunk AEAD (nonce = chunk_index 12B LE) roundtrips; ciphertext corruption rejected', () => {
    const key = W.p2pChunkKey(randomBytes(32), 'transfer-1');
    const sealed = W.sealP2pChunk(key, 7, chunks[7]);
    assert.equal(sealed.length, W.BAO_CHUNK + 16);
    assert.deepEqual(W.openP2pChunk(key, 7, sealed), chunks[7]);
    assert.throws(() => W.openP2pChunk(key, 8, sealed), 'wrong chunk index/nonce');
    const bad = Buffer.from(sealed); bad[100] ^= 1; assert.throws(() => W.openP2pChunk(key, 7, bad));
    assert.throws(() => W.openP2pChunk(W.p2pChunkKey(randomBytes(32), 'transfer-1'), 7, sealed));
  });
  test('receiver pipeline: decrypt + verify each chunk, reject only the corrupted one', () => {
    const key = W.p2pChunkKey(randomBytes(32), 'xfer'); const wire = chunks.map((c, i) => W.sealP2pChunk(key, i, c));
    wire[5][500] ^= 0xff;
    const accepted = []; const rejected = [];
    wire.forEach((w, i) => { try { const p = W.openP2pChunk(key, i, w); (W.baoVerifyChunk(p, i, W.merkleProof(levels, i), root) ? accepted : rejected).push(i); } catch { rejected.push(i); } });
    assert.deepEqual(rejected, [5]); assert.equal(accepted.length, 12);
  });
});
