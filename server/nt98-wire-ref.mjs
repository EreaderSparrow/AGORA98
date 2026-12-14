// NT98 reference wire codec + live E2EE test client (zero dependencies).
//
// Pure `node:crypto` / WebCrypto / `node:http` implementation of the byte-exact
// protocol in INTERFACE_CONTRACTS.md §4 plus the SSE client for the Blind Relay
// (PHASE_1_5_CONTRACTS.md §2). It is the executable reference used by:
//   - tests/*.test.mjs, benchmarks/nt98-bench.mjs, scripts/start-test-lab.mjs
// The Blind Relay itself (server/nt98-blind-relay.mjs) NEVER imports this file:
// the relay stays cryptographically blind by construction.
//
// Honest scope notes:
//   * Node has no BLAKE3, so the Bao-style verified-streaming tree here is a SHA-256
//     Merkle tree with domain-separated, index-bound leaves (same verify-before-use rule).
//   * Tree math is RFC 9420 Appendix C (left-balanced array tree); the HPKE-style path
//     encryption is X25519 + HKDF + ChaCha20-Poly1305 (same O(log N) cost shape as MLS).

import crypto, { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';

// ───────────────────────────── helpers ─────────────────────────────
export const be64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
export const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(Number(n) >>> 0); return b; };
export const sha256 = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };

/** HKDF-SHA256 based stand-in for `MLS-Exporter(label, context, len)`. */
export function exporter(secret, label, context, len) {
  const info = Buffer.concat([Buffer.from(label, 'utf8'), Buffer.from([0]), Buffer.from(context)]);
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, len));
}
export const EXPORTER_LABELS = Object.freeze({
  sframe: 'nt98-sframe-v1',
  keystroke: 'nt98-keystroke-dg-v1',
  p2p: 'nt98-p2p-swarm-v1',
  route: 'nt98-blind-route-v1',
});
/** Per-epoch secret of the simulated MLS group (stand-in for the epoch secret). */
export const epochSecret = (groupRoot, epoch) => exporter(groupRoot, 'nt98-epoch-secret', be64(epoch), 32);

export function deriveEpochKeys(groupRoot, epoch) {
  const es = epochSecret(groupRoot, epoch);
  return {
    epoch,
    keystrokeKey: exporter(es, EXPORTER_LABELS.keystroke, be64(epoch), 32),
    routeTagHex: exporter(es, EXPORTER_LABELS.route, be64(epoch), 16).toString('hex'),
    appKey: exporter(es, 'nt98-app-msg-v1', be64(epoch), 32),
    sframeBase: exporter(es, EXPORTER_LABELS.sframe, sha256(be64(epoch)), 32),
  };
}

// ───────────────────── KeystrokeDatagramV1 (§4.1) ─────────────────────
export const KS_MAGIC = 0x98;
export const KS_HEADER_LEN = 26;
export const KS_TAG_LEN = 16;
export const KS_MAX_UTF8 = 512;
export const FLAG_ACTIVE_TYPING = 0x01;
export const FLAG_BACKSPACE_DELTA = 0x02;
export const FLAG_COMMIT_CLEAR = 0x04;
export const FLAG_IDLE_EXPIRE = 0x08;

export function encodeKsHeader({ flags, epoch, leaf, seq, cursor, utf8Len }) {
  if (utf8Len < 0 || utf8Len > KS_MAX_UTF8) throw new RangeError(`utf8_len ${utf8Len} outside 0..=${KS_MAX_UTF8}`);
  const h = Buffer.alloc(KS_HEADER_LEN);
  h[0] = KS_MAGIC;
  h[1] = flags & 0xff;
  h.writeBigUInt64BE(BigInt(epoch), 2);
  h.writeUInt32BE(leaf >>> 0, 10);
  h.writeBigUInt64BE(BigInt(seq), 14);
  h.writeUInt16BE(cursor & 0xffff, 22);
  h.writeUInt16BE(utf8Len, 24);
  return h;
}
export function decodeKsHeader(buf) {
  if (buf.length < KS_HEADER_LEN + KS_TAG_LEN) throw new Error('datagram too short');
  if (buf[0] !== KS_MAGIC) throw new Error('bad magic_ver');
  const utf8Len = buf.readUInt16BE(24);
  if (utf8Len > KS_MAX_UTF8) throw new Error('utf8_len too large');
  if (buf.length !== KS_HEADER_LEN + utf8Len + KS_TAG_LEN) throw new Error('length mismatch');
  return {
    flags: buf[1],
    epoch: buf.readBigUInt64BE(2),
    leaf: buf.readUInt32BE(10),
    seq: buf.readBigUInt64BE(14),
    cursor: buf.readUInt16BE(22),
    utf8Len,
  };
}
/** Deterministic stateless 12-byte nonce: `sender_leaf_index (4B BE) || monotonic_seq (8B BE)`. */
export const ksNonce = (leaf, seq) => Buffer.concat([be32(leaf), be64(seq)]);

export function sealKeystroke({ key, epoch, leaf, seq, flags = FLAG_ACTIVE_TYPING, cursor = 0, text = '' }) {
  const pt = Buffer.from(text, 'utf8');
  const header = encodeKsHeader({ flags, epoch, leaf, seq, cursor, utf8Len: pt.length });
  const c = createCipheriv('chacha20-poly1305', key, ksNonce(leaf, seq), { authTagLength: KS_TAG_LEN });
  c.setAAD(header, { plaintextLength: pt.length });
  const ct = Buffer.concat([c.update(pt), c.final()]);
  return Buffer.concat([header, ct, c.getAuthTag()]);
}
export function openKeystroke(key, buf) {
  const hdr = decodeKsHeader(buf);
  const header = buf.subarray(0, KS_HEADER_LEN);
  const ct = buf.subarray(KS_HEADER_LEN, KS_HEADER_LEN + hdr.utf8Len);
  const tag = buf.subarray(KS_HEADER_LEN + hdr.utf8Len);
  const d = createDecipheriv('chacha20-poly1305', key, ksNonce(hdr.leaf, hdr.seq), { authTagLength: KS_TAG_LEN });
  d.setAAD(header, { plaintextLength: ct.length });
  d.setAuthTag(tag);
  const text = Buffer.concat([d.update(ct), d.final()]).toString('utf8'); // throws on AAD/ct/tag tamper
  return { ...hdr, text };
}

/**
 * Receiver with the O(1) anti-jitter drop rule: `monotonic_seq <= high_watermark[leaf]`
 * is dropped from the cleartext header alone, BEFORE any AEAD work or DOM touch.
 * The watermark advances only after a datagram authenticates (forged headers cannot poison it).
 */
export class DatagramReceiver {
  constructor() { this.watermark = new Map(); this.stats = { accepted: 0, dropped_stale: 0, dropped_auth: 0, dropped_malformed: 0, decrypt_calls: 0 }; }
  /** @param keyFor (epoch:bigint) => Buffer|null */
  accept(buf, keyFor) {
    let hdr;
    try { hdr = decodeKsHeader(buf); } catch { this.stats.dropped_malformed++; return { ok: false, reason: 'malformed' }; }
    const wm = this.watermark.get(hdr.leaf);
    if (wm !== undefined && hdr.seq <= wm) { this.stats.dropped_stale++; return { ok: false, reason: 'stale' }; } // O(1)
    const key = keyFor(hdr.epoch);
    if (!key) { this.stats.dropped_auth++; return { ok: false, reason: 'unknown_epoch' }; }
    this.stats.decrypt_calls++;
    let opened;
    try { opened = openKeystroke(key, buf); } catch { this.stats.dropped_auth++; return { ok: false, reason: 'auth' }; }
    this.watermark.set(hdr.leaf, hdr.seq);
    this.stats.accepted++;
    return { ok: true, ...opened };
  }
}

// ───────────── RFC 9420 Appendix C left-balanced tree math ─────────────
export const nodeWidth = (n) => (n === 0 ? 0 : 2 * (n - 1) + 1);
export const level = (x) => { if ((x & 1) === 0) return 0; let k = 0; while (((x >> k) & 1) === 1) k++; return k; };
const log2 = (x) => { if (x === 0) return 0; let k = 0; while ((x >> k) > 0) k++; return k - 1; };
export const treeRoot = (n) => { const w = nodeWidth(n); return (1 << log2(w)) - 1; };
export const treeLeft = (x) => { const k = level(x); if (k === 0) throw new Error('leaf has no children'); return x ^ (0x01 << (k - 1)); };
export const treeRight = (x, n) => {
  const k = level(x); if (k === 0) throw new Error('leaf has no children');
  let r = x ^ (0x03 << (k - 1)); const w = nodeWidth(n);
  while (r >= w) r = treeLeft(r);
  return r;
};
const parentStep = (x) => { const k = level(x); const b = (x >> (k + 1)) & 1; return (x | (1 << k)) ^ (b << (k + 1)); };
export const treeParent = (x, n) => {
  if (x === treeRoot(n)) throw new Error('root has no parent');
  const w = nodeWidth(n); let p = parentStep(x);
  while (p >= w) p = parentStep(p);
  return p;
};
export const treeSibling = (x, n) => { const p = treeParent(x, n); return x < p ? treeRight(p, n) : treeLeft(p); };
/** Direct path of a leaf (leaf node index = 2*leaf), excluding the leaf, including the root. */
export function directPath(leaf, n) {
  const root = treeRoot(n); let x = 2 * leaf; const out = [];
  if (n === 1) return out;
  while (x !== root) { x = treeParent(x, n); out.push(x); }
  return out;
}
/** Copath: siblings of the leaf and of every direct-path node except the root. */
export function copath(leaf, n) {
  const root = treeRoot(n); let x = 2 * leaf; const out = [];
  if (n === 1) return out;
  while (x !== root) { out.push(treeSibling(x, n)); x = treeParent(x, n); }
  return out;
}
export const ceilLog2 = (n) => (n <= 1 ? 0 : 32 - Math.clz32(n - 1));

/**
 * Simulated TreeKEM-style commit cost: derive one path secret per direct-path node and encrypt it to
 * the copath node public key (X25519 + HKDF + ChaCha20-Poly1305). Exactly `|copath|` = O(log N) ciphertexts.
 */
export class RatchetTreeSim {
  constructor(leafCount) { this.n = leafCount; this.pub = new Map(); }
  _nodePub(node) {
    let k = this.pub.get(node);
    if (!k) { k = crypto.generateKeyPairSync('x25519'); this.pub.set(node, k); }
    return k.publicKey;
  }
  commit(leaf) {
    const cp = copath(leaf, this.n);
    let pathSecret = randomBytes(32);
    const ciphertexts = [];
    for (const node of cp) {
      const eph = crypto.generateKeyPairSync('x25519');
      const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: this._nodePub(node) });
      const k = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from('nt98-treekem-hpke'), 44));
      const c = createCipheriv('chacha20-poly1305', k.subarray(0, 32), k.subarray(32, 44), { authTagLength: 16 });
      ciphertexts.push(Buffer.concat([c.update(pathSecret), c.final(), c.getAuthTag()]));
      pathSecret = Buffer.from(hkdfSync('sha256', pathSecret, Buffer.alloc(0), Buffer.from('path'), 32));
    }
    return { ciphertexts, directPathLen: directPath(leaf, this.n).length };
  }
}

// ─────── RFC 9420 Wire TreeKEM + RFC 9180 X25519 HPKE Reference ───────
const X25519_PKCS8_DER_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_DER_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_PKCS8_DER_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HPKE_VER_BUF = Buffer.from('HPKE-v1', 'utf8');
const KEM_SUITE_X25519 = Buffer.from([0x4b, 0x45, 0x4d, 0x00, 0x20]);
const HPKE_SUITE_X25519_AES128GCM = Buffer.from([0x48, 0x50, 0x4b, 0x45, 0x00, 0x20, 0x00, 0x01, 0x00, 0x01]);

const be16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(Number(n) & 0xffff); return b; };
const b64uEnc = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uDec = (str) => {
  const s = String(str ?? '').trim().replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s + '='.repeat((4 - (s.length % 4)) % 4), 'base64');
};
const cleanRefHandle = (h) => String(h ?? '').trim().toLowerCase().replace(/^@+/, '').replace(/[^a-z0-9._-]/g, '').slice(0, 48);
const isZeroBuf = (b) => { let acc = 0; for (let i = 0; i < b.length; i++) acc |= b[i]; return acc === 0; };

function hkdfExtractRef(salt, ikm) {
  const key = salt && salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(32, 0);
  return createHmac('sha256', key).update(ikm).digest();
}
function hkdfExpandRef(prk, info, len) {
  const out = Buffer.alloc(len);
  let prev = Buffer.alloc(0);
  let off = 0;
  let ctr = 1;
  while (off < len) {
    prev = createHmac('sha256', prk).update(Buffer.concat([prev, info, Buffer.from([ctr])])).digest();
    const take = Math.min(prev.length, len - off);
    prev.copy(out, off, 0, take);
    off += take;
    ctr += 1;
  }
  return out;
}
function hpkeLabeledExtractRef(salt, suiteId, label, ikm) {
  return hkdfExtractRef(salt, Buffer.concat([HPKE_VER_BUF, suiteId, Buffer.from(label, 'utf8'), Buffer.from(ikm)]));
}
function hpkeLabeledExpandRef(prk, suiteId, label, info, len) {
  return hkdfExpandRef(prk, Buffer.concat([be16(len), HPKE_VER_BUF, suiteId, Buffer.from(label, 'utf8'), Buffer.from(info)]), len);
}
function x25519PrivObj(raw32) {
  return crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_DER_PREFIX, Buffer.from(raw32)]), format: 'der', type: 'pkcs8' });
}
function x25519PubObj(raw32) {
  return crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_DER_PREFIX, Buffer.from(raw32)]), format: 'der', type: 'spki' });
}
export function x25519PubFromPrivRef(priv32) {
  const spki = crypto.createPublicKey(x25519PrivObj(priv32)).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(spki.length - 32));
}
export function hpkeDeriveKeyPairRef(ikm) {
  const dkpPrk = hpkeLabeledExtractRef(Buffer.alloc(0), KEM_SUITE_X25519, 'dkp_prk', ikm);
  const priv = hpkeLabeledExpandRef(dkpPrk, KEM_SUITE_X25519, 'sk', Buffer.alloc(0), 32);
  const pub = x25519PubFromPrivRef(priv);
  if (isZeroBuf(pub)) throw new Error('Low-order X25519 HPKE public key');
  return { priv, pub };
}
function hpkeKeyScheduleBaseRef(sharedSecret, info) {
  const pskIdHash = hpkeLabeledExtractRef(Buffer.alloc(0), HPKE_SUITE_X25519_AES128GCM, 'psk_id_hash', Buffer.alloc(0));
  const infoHash = hpkeLabeledExtractRef(Buffer.alloc(0), HPKE_SUITE_X25519_AES128GCM, 'info_hash', info);
  const ctx = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]);
  const secret = hpkeLabeledExtractRef(sharedSecret, HPKE_SUITE_X25519_AES128GCM, 'secret', Buffer.alloc(0));
  return {
    key: hpkeLabeledExpandRef(secret, HPKE_SUITE_X25519_AES128GCM, 'key', ctx, 16),
    baseNonce: hpkeLabeledExpandRef(secret, HPKE_SUITE_X25519_AES128GCM, 'base_nonce', ctx, 12),
  };
}
export function hpkeSealBaseRef(recipientPub32, info, aad, plaintext) {
  if (recipientPub32.length !== 32 || isZeroBuf(recipientPub32)) throw new Error('Invalid HPKE recipient pub');
  const { priv: skE, pub: enc } = hpkeDeriveKeyPairRef(randomBytes(32));
  const dh = crypto.diffieHellman({ privateKey: x25519PrivObj(skE), publicKey: x25519PubObj(recipientPub32) });
  if (isZeroBuf(dh)) throw new Error('Low-order X25519 DH');
  const eaePrk = hpkeLabeledExtractRef(Buffer.alloc(0), KEM_SUITE_X25519, 'eae_prk', dh);
  const shared = hpkeLabeledExpandRef(eaePrk, KEM_SUITE_X25519, 'shared_secret', Buffer.concat([enc, Buffer.from(recipientPub32)]), 32);
  const { key, baseNonce } = hpkeKeyScheduleBaseRef(shared, info);
  const c = createCipheriv('aes-128-gcm', key, baseNonce, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([c.update(Buffer.from(plaintext)), c.final(), c.getAuthTag()]);
  return { enc, ciphertext };
}
export function hpkeOpenBaseRef(enc32, recipientPriv32, info, aad, ciphertext) {
  if (enc32.length !== 32 || recipientPriv32.length !== 32 || isZeroBuf(enc32)) throw new Error('Invalid HPKE inputs');
  const pkR = x25519PubFromPrivRef(recipientPriv32);
  const dh = crypto.diffieHellman({ privateKey: x25519PrivObj(recipientPriv32), publicKey: x25519PubObj(enc32) });
  if (isZeroBuf(dh)) throw new Error('Low-order X25519 DH');
  const eaePrk = hpkeLabeledExtractRef(Buffer.alloc(0), KEM_SUITE_X25519, 'eae_prk', dh);
  const shared = hpkeLabeledExpandRef(eaePrk, KEM_SUITE_X25519, 'shared_secret', Buffer.concat([Buffer.from(enc32), pkR]), 32);
  const { key, baseNonce } = hpkeKeyScheduleBaseRef(shared, info);
  const ctBuf = Buffer.from(ciphertext);
  if (ctBuf.length < 16) throw new Error('HPKE ciphertext truncated');
  const d = createDecipheriv('aes-128-gcm', key, baseNonce, { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(ctBuf.subarray(ctBuf.length - 16));
  return Buffer.concat([d.update(ctBuf.subarray(0, ctBuf.length - 16)), d.final()]);
}

/** RFC 9420 §4.1.1 resolution over `{ kind: 'leaf' | 'parent', ... } | null` array tree. */
export function resolveTreeNode(nodes, leafCount, x) {
  const n = nodes[x] ?? null;
  if ((x & 1) === 0) return n && n.kind === 'leaf' ? [x] : [];
  if (!n || n.kind !== 'parent') {
    return [...resolveTreeNode(nodes, leafCount, treeLeft(x)), ...resolveTreeNode(nodes, leafCount, treeRight(x, leafCount))];
  }
  const out = [x];
  for (const l of n.unmergedLeaves ?? []) {
    if (nodes[2 * l]?.kind === 'leaf') out.push(2 * l);
  }
  return out;
}

/** RFC 9420 §12.1.3 Remove blanking: blanks leaf `2*removedLeaf`, its direct path, and unmerged entries. */
export function blankLeafAndDirectPath(nodes, leafCount, removedLeaf) {
  nodes[2 * removedLeaf] = null;
  for (const anc of directPath(removedLeaf, leafCount)) nodes[anc] = null;
  for (const n of nodes) {
    if (n && n.kind === 'parent' && Array.isArray(n.unmergedLeaves)) {
      n.unmergedLeaves = n.unmergedLeaves.filter((l) => l !== removedLeaf);
    }
  }
}

function mlsExpandWithLabelRef(secretPrk, label, context, len) {
  const full = Buffer.from(`MLS 1.0 ${label}`, 'utf8');
  return hkdfExpandRef(secretPrk, Buffer.concat([be16(len), Buffer.from([full.length]), full, be16(context.length), Buffer.from(context)]), len);
}
const mlsDeriveSecretRef = (secretPrk, label) => mlsExpandWithLabelRef(secretPrk, label, Buffer.alloc(0), 32);

function kpTranscriptRef(kp) {
  return Buffer.from(`nt98-treekem-kp-v1|${cleanRefHandle(kp.handle)}|${String(kp.ed25519PubHex).toLowerCase()}|${kp.initHpkePubB64Url}|${kp.leafHpkePubB64Url}|${Number(kp.issuedAtMs) || 0}`, 'utf8');
}
export function generateRefTreeKemIdentity(handle) {
  const clean = cleanRefHandle(handle);
  const edSeed = randomBytes(32);
  const edPriv = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_DER_PREFIX, edSeed]), format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(edPriv).export({ format: 'der', type: 'spki' });
  const ed25519PubHex = Buffer.from(spki.subarray(spki.length - 32)).toString('hex');
  const initPair = hpkeDeriveKeyPairRef(randomBytes(32));
  const leafPair = hpkeDeriveKeyPairRef(randomBytes(32));
  const issuedAtMs = Date.now();
  const unsignedKp = {
    version: 'nt98-treekem-kp-v1',
    handle: clean,
    ed25519PubHex,
    initHpkePubB64Url: b64uEnc(initPair.pub),
    leafHpkePubB64Url: b64uEnc(leafPair.pub),
    issuedAtMs,
  };
  const sigHex = crypto.sign(null, kpTranscriptRef(unsignedKp), edPriv).toString('hex');
  return {
    edPriv,
    signHex: (msg) => crypto.sign(null, Buffer.from(msg), edPriv).toString('hex'),
    keyPackage: { ...unsignedKp, sigHex },
    keyMaterial: {
      handle: clean,
      ed25519PubHex,
      initHpkePubB64Url: unsignedKp.initHpkePubB64Url,
      initHpkePrivB64Url: b64uEnc(initPair.priv),
      leafHpkePubB64Url: unsignedKp.leafHpkePubB64Url,
      leafHpkePrivB64Url: b64uEnc(leafPair.priv),
      issuedAtMs,
    },
  };
}
export function verifyRefTreeKemKeyPackage(kp) {
  try {
    if (!kp || kp.version !== 'nt98-treekem-kp-v1') return false;
    const initPub = b64uDec(kp.initHpkePubB64Url);
    const leafPub = b64uDec(kp.leafHpkePubB64Url);
    if (initPub.length !== 32 || leafPub.length !== 32 || isZeroBuf(initPub) || isZeroBuf(leafPub) || timingSafeEqual(initPub, leafPub)) return false;
    const edPub = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_DER_PREFIX, Buffer.from(kp.ed25519PubHex, 'hex')]), format: 'der', type: 'spki' });
    return crypto.verify(null, kpTranscriptRef(kp), edPub, Buffer.from(kp.sigHex, 'hex'));
  } catch { return false; }
}

function cloneNodesRef(nodes) {
  return nodes.map((n) => (!n ? null : n.kind === 'leaf' ? { ...n } : { ...n, unmergedLeaves: [...(n.unmergedLeaves ?? [])] }));
}
function computeTreeHashRef(leafCount, nodes) {
  const parts = [Buffer.from('NT98-TREEKEM-RATCHET-TREE-V1', 'utf8'), be32(leafCount)];
  const w = nodeWidth(leafCount);
  for (let i = 0; i < w; i++) {
    const n = nodes[i] ?? null;
    parts.push(be32(i));
    if (!n) parts.push(Buffer.from([0]));
    else if (n.kind === 'leaf') {
      const hb = Buffer.from(n.handle, 'utf8');
      parts.push(Buffer.from([1]), be32(n.leafIndex), be16(hb.length), hb, Buffer.from(n.ed25519PubHex, 'hex'), b64uDec(n.hpkePubB64Url));
    } else {
      parts.push(Buffer.from([2]), b64uDec(n.hpkePubB64Url), be32(n.unmergedLeaves.length), ...n.unmergedLeaves.map((l) => be32(l)));
    }
  }
  return sha256(...parts);
}
function groupContextBytesRef(groupId, epoch, treeHash, confirmedTranscriptHash) {
  const gid = Buffer.from(groupId, 'utf8');
  return Buffer.concat([Buffer.from('NT98-TREEKEM-GROUP-CONTEXT-V1', 'utf8'), be16(0x0001), be16(gid.length), gid, be64(epoch), treeHash, confirmedTranscriptHash]);
}
function proposalsDigestRef(proposals) {
  const parts = [Buffer.from('NT98-TREEKEM-PROPOSALS-V1', 'utf8'), be32(proposals.length)];
  for (const p of proposals) {
    if (p.kind === 'update') parts.push(Buffer.from([1]));
    else if (p.kind === 'remove') {
      const hb = Buffer.from(cleanRefHandle(p.removedHandle), 'utf8');
      parts.push(Buffer.from([2]), be32(p.removedLeafIndex ?? 0xffffffff), be16(hb.length), hb);
    } else {
      parts.push(Buffer.from([3]), be32(p.leafIndex ?? 0xffffffff), kpTranscriptRef(p.keyPackage), Buffer.from(p.keyPackage.sigHex, 'hex'));
    }
  }
  return sha256(...parts);
}
function confirmedTranscriptRef(prevHash, groupId, targetEpoch, committerLeafIndex, proposals, newLeafPubB64, updatePathPubs) {
  const gid = Buffer.from(groupId, 'utf8');
  const up = [be32(updatePathPubs.length)];
  for (const u of updatePathPubs) up.push(be32(u.parentNodeIndex), b64uDec(u.hpkePubB64Url));
  return sha256(
    Buffer.from('NT98-TREEKEM-TRANSCRIPT-V1', 'utf8'), prevHash, be16(gid.length), gid, be64(targetEpoch),
    be32(committerLeafIndex), proposalsDigestRef(proposals), b64uDec(newLeafPubB64), ...up,
  );
}
function deriveScheduleFromJoinerRef(joinerSecret, gcHash, ctHash) {
  const epochSec = mlsExpandWithLabelRef(joinerSecret, 'epoch', gcHash, 32);
  const epochRootSecret = mlsDeriveSecretRef(epochSec, 'exporter');
  const confirmKey = mlsDeriveSecretRef(epochSec, 'confirm');
  const nextInitSecret = mlsDeriveSecretRef(epochSec, 'init');
  const confirmationTag = createHmac('sha256', confirmKey).update(ctHash).digest();
  return { joinerSecret, epochRootSecret, nextInitSecret, confirmationTag };
}
function commitSigTranscriptRef(b) {
  const upParts = [be32(b.updatePath.length)];
  for (const n of b.updatePath) {
    upParts.push(be32(n.parentNodeIndex), be32(n.copathNodeIndex), b64uDec(n.hpkePubB64Url), be32(n.encryptedPathSecrets.length));
    for (const ct of n.encryptedPathSecrets) upParts.push(be32(ct.targetNodeIndex), b64uDec(ct.hpkeEncB64Url), b64uDec(ct.ciphertextB64Url));
  }
  return Buffer.concat([
    Buffer.from('nt98-treekem-commit-sig-v1|', 'utf8'), Buffer.from(b.groupId, 'utf8'), be64(b.prevEpoch), be64(b.epoch),
    be32(b.committerLeafIndex), Buffer.from(cleanRefHandle(b.committerHandle), 'utf8'), Buffer.from(b.committerEd25519PubHex, 'hex'),
    proposalsDigestRef(b.proposals), b64uDec(b.newCommitterLeafHpkePubB64Url), sha256(...upParts), be32(b.leafCount),
    Buffer.from(b.treeHashHex, 'hex'), Buffer.from(b.confirmedTranscriptHashHex, 'hex'),
    Buffer.from(b.groupContextHashHex, 'hex'), Buffer.from(b.confirmationTagHex, 'hex'), be64(b.issuedAtMs),
  ]);
}
function welcomeSigTranscriptRef(w) {
  return Buffer.concat([
    Buffer.from('nt98-treekem-welcome-sig-v1|', 'utf8'), Buffer.from(w.groupId, 'utf8'), be64(w.epoch),
    Buffer.from(cleanRefHandle(w.recipientHandle), 'utf8'), be32(w.recipientLeafIndex), Buffer.from(w.recipientEd25519PubHex, 'hex'),
    b64uDec(w.recipientInitHpkePubB64Url), be32(w.committerLeafIndex), Buffer.from(cleanRefHandle(w.committerHandle), 'utf8'),
    Buffer.from(w.committerEd25519PubHex, 'hex'), b64uDec(w.hpkeEncB64Url), b64uDec(w.encryptedGroupSecretsB64Url),
    be32(w.leafCount), Buffer.from(w.treeHashHex, 'hex'), Buffer.from(w.confirmedTranscriptHashHex, 'hex'),
    Buffer.from(w.groupContextHashHex, 'hex'), Buffer.from(w.confirmationTagHex, 'hex'), be64(w.issuedAtMs),
  ]);
}
function applyProposalsRef(baseNodes, baseLeafCount, committerLeafIndex, proposals) {
  const nodes = cloneNodesRef(baseNodes);
  let leafCount = baseLeafCount;
  while (nodes.length < nodeWidth(leafCount)) nodes.push(null);
  const normalizedProposals = [];
  const addedMembers = [];
  const removedLeafIndices = new Set();
  for (const p of proposals.filter((x) => x.kind === 'update')) normalizedProposals.push({ kind: p.kind });
  for (const rem of proposals.filter((x) => x.kind === 'remove')) {
    const h = cleanRefHandle(rem.removedHandle);
    let idx = typeof rem.removedLeafIndex === 'number' ? rem.removedLeafIndex : -1;
    if (idx < 0) {
      for (let l = 0; l < leafCount; l++) if (nodes[2 * l]?.kind === 'leaf' && cleanRefHandle(nodes[2 * l].handle) === h) { idx = l; break; }
    }
    if (idx < 0 || idx >= leafCount || !nodes[2 * idx] || idx === committerLeafIndex) throw new Error('Invalid Remove proposal');
    const evictedHandle = nodes[2 * idx].handle;
    blankLeafAndDirectPath(nodes, leafCount, idx);
    removedLeafIndices.add(idx);
    normalizedProposals.push({ kind: 'remove', removedLeafIndex: idx, removedHandle: evictedHandle });
  }
  for (const add of proposals.filter((x) => x.kind === 'add')) {
    if (!verifyRefTreeKemKeyPackage(add.keyPackage)) throw new Error('Invalid Add KeyPackage');
    const h = cleanRefHandle(add.keyPackage.handle);
    const ed = add.keyPackage.ed25519PubHex.toLowerCase();
    for (let l = 0; l < leafCount; l++) {
      if (nodes[2 * l]?.kind === 'leaf' && cleanRefHandle(nodes[2 * l].handle) === h) {
        if (l === committerLeafIndex) throw new Error('Committer already active');
        blankLeafAndDirectPath(nodes, leafCount, l);
        removedLeafIndices.add(l);
      }
    }
    let idx = typeof add.leafIndex === 'number' ? add.leafIndex : -1;
    if (idx >= 0) {
      if (idx >= leafCount) { leafCount = idx + 1; while (nodes.length < nodeWidth(leafCount)) nodes.push(null); }
      if (nodes[2 * idx] !== null) throw new Error('Requested leaf occupied');
    } else {
      for (let l = 0; l < leafCount; l++) if (nodes[2 * l] === null) { idx = l; break; }
      if (idx < 0) { idx = leafCount++; while (nodes.length < nodeWidth(leafCount)) nodes.push(null); }
    }
    const kp = { ...add.keyPackage, handle: h, ed25519PubHex: ed, sigHex: add.keyPackage.sigHex.toLowerCase() };
    nodes[2 * idx] = { kind: 'leaf', leafIndex: idx, handle: h, ed25519PubHex: ed, hpkePubB64Url: kp.leafHpkePubB64Url, kpSigHex: kp.sigHex };
    for (const anc of directPath(idx, leafCount)) {
      if (nodes[anc]?.kind === 'parent' && !nodes[anc].unmergedLeaves.includes(idx)) {
        nodes[anc].unmergedLeaves.push(idx);
        nodes[anc].unmergedLeaves.sort((a, b) => a - b);
      }
    }
    addedMembers.push({ leafIndex: idx, keyPackage: kp });
    normalizedProposals.push({ kind: 'add', leafIndex: idx, keyPackage: kp });
  }
  return { nodes, leafCount, normalizedProposals, addedMembers, removedLeafIndices };
}

export function initRefTreeKemGroup(groupId, creatorKp, creatorKm) {
  if (!verifyRefTreeKemKeyPackage(creatorKp)) throw new Error('Invalid creator KeyPackage');
  const h = cleanRefHandle(creatorKp.handle);
  const ed = creatorKp.ed25519PubHex.toLowerCase();
  const nodes = [{ kind: 'leaf', leafIndex: 0, handle: h, ed25519PubHex: ed, hpkePubB64Url: creatorKp.leafHpkePubB64Url, kpSigHex: creatorKp.sigHex.toLowerCase() }];
  const treeHash = computeTreeHashRef(1, nodes);
  const ctHash = sha256(Buffer.from('NT98-TREEKEM-GENESIS-V1|', 'utf8'), Buffer.from(groupId, 'utf8'), be64(1), treeHash);
  const gcHash = sha256(groupContextBytesRef(groupId, 1, treeHash, ctHash));
  const joiner = hkdfExtractRef(randomBytes(32), randomBytes(32));
  const sched = deriveScheduleFromJoinerRef(joiner, gcHash, ctHash);
  return {
    epochRootSecret: sched.epochRootSecret,
    session: {
      version: 'nt98-treekem-session-v1', groupId, epoch: 1, localLeafIndex: 0, localHandle: h, localEd25519PubHex: ed,
      removed: false, leafCount: 1, nodes, treeHashHex: treeHash.toString('hex'),
      confirmedTranscriptHashHex: ctHash.toString('hex'), groupContextHashHex: gcHash.toString('hex'),
      epochRootSecretB64Url: b64uEnc(sched.epochRootSecret), initSecretB64Url: b64uEnc(sched.nextInitSecret),
      localNodePrivByIndex: { '0': creatorKm.leafHpkePrivB64Url },
    },
  };
}

export function createRefTreeKemCommit(session, proposals, committerKm, signHexFn) {
  const committerLeafIndex = session.localLeafIndex;
  const committerNode = session.nodes[2 * committerLeafIndex];
  const { nodes: postNodes, leafCount, normalizedProposals, addedMembers } = applyProposalsRef(session.nodes, session.leafCount, committerLeafIndex, proposals);
  const freshLeaf = hpkeDeriveKeyPairRef(randomBytes(32));
  const newLeafPubB64 = b64uEnc(freshLeaf.pub);
  postNodes[2 * committerLeafIndex] = { ...committerNode, hpkePubB64Url: newLeafPubB64 };
  const dPath = directPath(committerLeafIndex, leafCount);
  const cPath = copath(committerLeafIndex, leafCount);
  for (const pIdx of dPath) postNodes[pIdx] = null;
  const resTree = cloneNodesRef(postNodes);

  const nextLocalPriv = { [String(2 * committerLeafIndex)]: b64uEnc(freshLeaf.priv) };
  const pathSecrets = [];
  const updatePathPubs = [];
  let commitSecret;
  if (dPath.length === 0) {
    commitSecret = mlsDeriveSecretRef(randomBytes(32), 'path');
  } else {
    let ps = randomBytes(32);
    for (let i = 0; i < dPath.length; i++) {
      if (i > 0) ps = mlsDeriveSecretRef(ps, 'path');
      pathSecrets.push(Buffer.from(ps));
      const pair = hpkeDeriveKeyPairRef(mlsDeriveSecretRef(ps, 'node'));
      const pubB64 = b64uEnc(pair.pub);
      postNodes[dPath[i]] = { kind: 'parent', nodeIndex: dPath[i], hpkePubB64Url: pubB64, unmergedLeaves: [] };
      nextLocalPriv[String(dPath[i])] = b64uEnc(pair.priv);
      updatePathPubs.push({ parentNodeIndex: dPath[i], copathNodeIndex: cPath[i], hpkePubB64Url: pubB64 });
    }
    commitSecret = mlsDeriveSecretRef(pathSecrets[pathSecrets.length - 1], 'path');
  }

  const nextEpoch = session.epoch + 1;
  const treeHash = computeTreeHashRef(leafCount, postNodes);
  const ctHash = confirmedTranscriptRef(Buffer.from(session.confirmedTranscriptHashHex, 'hex'), session.groupId, nextEpoch, committerLeafIndex, normalizedProposals, newLeafPubB64, updatePathPubs);
  const gcBytes = groupContextBytesRef(session.groupId, nextEpoch, treeHash, ctHash);
  const gcHash = sha256(gcBytes);
  const sched = deriveScheduleFromJoinerRef(hkdfExtractRef(b64uDec(session.initSecretB64Url), commitSecret), gcHash, ctHash);

  const addedLeafNodeSet = new Set(addedMembers.map((m) => 2 * m.leafIndex));
  const hpkeInfo = Buffer.concat([Buffer.from('MLS 1.0 UpdatePathNode', 'utf8'), gcBytes]);
  const gid = Buffer.from(session.groupId, 'utf8');
  const updatePath = [];
  for (let i = 0; i < dPath.length; i++) {
    const targets = resolveTreeNode(resTree, leafCount, cPath[i]).filter((t) => !addedLeafNodeSet.has(t));
    const encryptedPathSecrets = targets.map((tIdx) => {
      const aad = Buffer.concat([Buffer.from('nt98-treekem-upn-v1', 'utf8'), be16(gid.length), gid, be64(nextEpoch), be32(dPath[i]), be32(tIdx)]);
      const s = hpkeSealBaseRef(b64uDec(resTree[tIdx].hpkePubB64Url), hpkeInfo, aad, pathSecrets[i]);
      return { targetNodeIndex: tIdx, hpkeEncB64Url: b64uEnc(s.enc), ciphertextB64Url: b64uEnc(s.ciphertext) };
    });
    updatePath.push({ parentNodeIndex: dPath[i], copathNodeIndex: cPath[i], hpkePubB64Url: updatePathPubs[i].hpkePubB64Url, encryptedPathSecrets });
  }

  const issuedAtMs = Date.now();
  const treeHashHex = treeHash.toString('hex');
  const confirmedTranscriptHashHex = ctHash.toString('hex');
  const groupContextHashHex = gcHash.toString('hex');
  const confirmationTagHex = sched.confirmationTag.toString('hex');
  const unsignedCommit = {
    version: 'nt98-treekem-commit-v1', groupId: session.groupId, prevEpoch: session.epoch, epoch: nextEpoch,
    committerLeafIndex, committerHandle: committerNode.handle, committerEd25519PubHex: committerNode.ed25519PubHex,
    proposals: normalizedProposals, newCommitterLeafHpkePubB64Url: newLeafPubB64, updatePath, leafCount,
    treeHashHex, confirmedTranscriptHashHex, groupContextHashHex, confirmationTagHex, issuedAtMs,
  };
  const commit = { ...unsignedCommit, sigHex: signHexFn(commitSigTranscriptRef(unsignedCommit)).toLowerCase() };

  const welcomes = addedMembers.map((added) => {
    const addedDSet = new Set(directPath(added.leafIndex, leafCount));
    const lcaIdx = dPath.findIndex((p) => addedDSet.has(p));
    const secretPayload = JSON.stringify({
      joinerSecretB64Url: b64uEnc(sched.joinerSecret),
      lcaNodeIndex: lcaIdx >= 0 ? dPath[lcaIdx] : null,
      lcaPathSecretB64Url: lcaIdx >= 0 ? b64uEnc(pathSecrets[lcaIdx]) : null,
    });
    const wInfo = Buffer.concat([Buffer.from('MLS 1.0 Welcome', 'utf8'), gid, be64(nextEpoch), be32(added.leafIndex)]);
    const wAad = Buffer.concat([Buffer.from('nt98-treekem-welcome-aad-v1', 'utf8'), gid, be64(nextEpoch), be32(added.leafIndex), treeHash, gcHash]);
    const sealed = hpkeSealBaseRef(b64uDec(added.keyPackage.initHpkePubB64Url), wInfo, wAad, Buffer.from(secretPayload, 'utf8'));
    const unsignedWelcome = {
      version: 'nt98-treekem-welcome-v1', groupId: session.groupId, epoch: nextEpoch,
      recipientHandle: added.keyPackage.handle, recipientLeafIndex: added.leafIndex,
      recipientEd25519PubHex: added.keyPackage.ed25519PubHex, recipientInitHpkePubB64Url: added.keyPackage.initHpkePubB64Url,
      committerLeafIndex, committerHandle: committerNode.handle, committerEd25519PubHex: committerNode.ed25519PubHex,
      hpkeEncB64Url: b64uEnc(sealed.enc), encryptedGroupSecretsB64Url: b64uEnc(sealed.ciphertext),
      leafCount, nodes: cloneNodesRef(postNodes), treeHashHex, confirmedTranscriptHashHex, groupContextHashHex, confirmationTagHex, issuedAtMs,
    };
    return { ...unsignedWelcome, sigHex: signHexFn(welcomeSigTranscriptRef(unsignedWelcome)).toLowerCase() };
  });

  return {
    commit,
    welcomes,
    epochRootSecret: sched.epochRootSecret,
    nextSession: {
      version: 'nt98-treekem-session-v1', groupId: session.groupId, epoch: nextEpoch,
      localLeafIndex: committerLeafIndex, localHandle: session.localHandle, localEd25519PubHex: session.localEd25519PubHex,
      removed: false, leafCount, nodes: postNodes, treeHashHex, confirmedTranscriptHashHex, groupContextHashHex,
      epochRootSecretB64Url: b64uEnc(sched.epochRootSecret), initSecretB64Url: b64uEnc(sched.nextInitSecret),
      localNodePrivByIndex: nextLocalPriv,
    },
  };
}

export function applyRefTreeKemCommit(session, commit, localKm) {
  if (commit.version !== 'nt98-treekem-commit-v1' || commit.groupId !== session.groupId) throw new Error('Commit header mismatch');
  if (commit.prevEpoch !== session.epoch || commit.epoch !== session.epoch + 1) throw new Error('Commit epoch mismatch');
  const committerNode = session.nodes[2 * commit.committerLeafIndex];
  if (!committerNode || committerNode.kind !== 'leaf') throw new Error('Invalid committer leaf');
  const edPub = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_DER_PREFIX, Buffer.from(committerNode.ed25519PubHex, 'hex')]), format: 'der', type: 'spki' });
  const { sigHex, ...unsignedCommit } = commit;
  if (!crypto.verify(null, commitSigTranscriptRef(unsignedCommit), edPub, Buffer.from(sigHex, 'hex'))) {
    throw new Error('Commit Ed25519 signature invalid');
  }
  const { nodes: postNodes, leafCount, normalizedProposals, removedLeafIndices } = applyProposalsRef(session.nodes, session.leafCount, commit.committerLeafIndex, commit.proposals);
  postNodes[2 * commit.committerLeafIndex] = { ...committerNode, hpkePubB64Url: commit.newCommitterLeafHpkePubB64Url };
  const dPath = directPath(commit.committerLeafIndex, leafCount);
  for (const pIdx of dPath) postNodes[pIdx] = null;
  const resTree = cloneNodesRef(postNodes);
  for (let i = 0; i < dPath.length; i++) {
    postNodes[dPath[i]] = { kind: 'parent', nodeIndex: dPath[i], hpkePubB64Url: commit.updatePath[i].hpkePubB64Url, unmergedLeaves: [] };
  }
  const treeHash = computeTreeHashRef(leafCount, postNodes);
  if (treeHash.toString('hex') !== commit.treeHashHex.toLowerCase()) throw new Error('Commit treeHash mismatch');
  const ctHash = confirmedTranscriptRef(Buffer.from(session.confirmedTranscriptHashHex, 'hex'), session.groupId, commit.epoch, commit.committerLeafIndex, normalizedProposals, commit.newCommitterLeafHpkePubB64Url, commit.updatePath);
  const gcBytes = groupContextBytesRef(session.groupId, commit.epoch, treeHash, ctHash);
  const gcHash = sha256(gcBytes);
  if (gcHash.toString('hex') !== commit.groupContextHashHex.toLowerCase()) throw new Error('Commit groupContextHash mismatch');

  if (removedLeafIndices.has(session.localLeafIndex)) {
    return {
      wasRemoved: true,
      epochRootSecret: Buffer.alloc(0),
      nextSession: { ...session, epoch: commit.epoch, localLeafIndex: -1, removed: true, leafCount, nodes: postNodes, epochRootSecretB64Url: '', initSecretB64Url: '', localNodePrivByIndex: {} },
    };
  }

  const myLeafNode = 2 * session.localLeafIndex;
  const myDPath = directPath(session.localLeafIndex, leafCount);
  const myNodes = new Set([myLeafNode, ...myDPath]);
  const lcaStep = dPath.findIndex((p) => myNodes.has(p));
  if (lcaStep < 0) throw new Error('No LCA found');

  const hpkeInfo = Buffer.concat([Buffer.from('MLS 1.0 UpdatePathNode', 'utf8'), gcBytes]);
  const gid = Buffer.from(session.groupId, 'utf8');
  let lcaPs = null;
  for (const entry of commit.updatePath[lcaStep].encryptedPathSecrets) {
    if (!myNodes.has(entry.targetNodeIndex)) continue;
    const privB64 = session.localNodePrivByIndex[String(entry.targetNodeIndex)] ?? (entry.targetNodeIndex === myLeafNode ? localKm.leafHpkePrivB64Url : null);
    if (!privB64) continue;
    const priv = b64uDec(privB64);
    if (b64uEnc(x25519PubFromPrivRef(priv)) !== resTree[entry.targetNodeIndex]?.hpkePubB64Url) continue;
    const aad = Buffer.concat([Buffer.from('nt98-treekem-upn-v1', 'utf8'), be16(gid.length), gid, be64(commit.epoch), be32(dPath[lcaStep]), be32(entry.targetNodeIndex)]);
    lcaPs = hpkeOpenBaseRef(b64uDec(entry.hpkeEncB64Url), priv, hpkeInfo, aad, b64uDec(entry.ciphertextB64Url));
    break;
  }
  if (!lcaPs) throw new Error('TreeKEM UpdatePath decryption failed: local node excluded');

  const nextLocalPriv = {};
  for (const nIdx of [myLeafNode, ...myDPath]) {
    if (nIdx === dPath[lcaStep]) break;
    const existing = session.localNodePrivByIndex[String(nIdx)] ?? (nIdx === myLeafNode ? localKm.leafHpkePrivB64Url : null);
    if (existing && postNodes[nIdx] && b64uEnc(x25519PubFromPrivRef(b64uDec(existing))) === postNodes[nIdx].hpkePubB64Url) {
      nextLocalPriv[String(nIdx)] = existing;
    }
  }
  let curPs = lcaPs;
  for (let i = lcaStep; i < dPath.length; i++) {
    if (i > lcaStep) curPs = mlsDeriveSecretRef(curPs, 'path');
    const pair = hpkeDeriveKeyPairRef(mlsDeriveSecretRef(curPs, 'node'));
    if (b64uEnc(pair.pub) !== commit.updatePath[i].hpkePubB64Url) throw new Error('Ancestor pub mismatch');
    nextLocalPriv[String(dPath[i])] = b64uEnc(pair.priv);
  }
  const commitSecret = mlsDeriveSecretRef(curPs, 'path');
  const sched = deriveScheduleFromJoinerRef(hkdfExtractRef(b64uDec(session.initSecretB64Url), commitSecret), gcHash, ctHash);
  if (!timingSafeEqual(sched.confirmationTag, Buffer.from(commit.confirmationTagHex, 'hex'))) {
    throw new Error('Commit confirmationTag mismatch');
  }
  return {
    wasRemoved: false,
    epochRootSecret: sched.epochRootSecret,
    nextSession: {
      version: 'nt98-treekem-session-v1', groupId: session.groupId, epoch: commit.epoch,
      localLeafIndex: session.localLeafIndex, localHandle: session.localHandle, localEd25519PubHex: session.localEd25519PubHex,
      removed: false, leafCount, nodes: postNodes, treeHashHex: treeHash.toString('hex'),
      confirmedTranscriptHashHex: ctHash.toString('hex'), groupContextHashHex: gcHash.toString('hex'),
      epochRootSecretB64Url: b64uEnc(sched.epochRootSecret), initSecretB64Url: b64uEnc(sched.nextInitSecret),
      localNodePrivByIndex: nextLocalPriv,
    },
  };
}

export function joinRefTreeKemWelcome(welcome, localKm) {
  if (welcome.version !== 'nt98-treekem-welcome-v1') throw new Error('Invalid Welcome version');
  const nodes = cloneNodesRef(welcome.nodes);
  const treeHash = computeTreeHashRef(welcome.leafCount, nodes);
  if (treeHash.toString('hex') !== welcome.treeHashHex.toLowerCase()) throw new Error('Welcome treeHash mismatch');
  const committerNode = nodes[2 * welcome.committerLeafIndex];
  const edPub = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_DER_PREFIX, Buffer.from(committerNode.ed25519PubHex, 'hex')]), format: 'der', type: 'spki' });
  const { sigHex, ...unsignedWelcome } = welcome;
  if (!crypto.verify(null, welcomeSigTranscriptRef(unsignedWelcome), edPub, Buffer.from(sigHex, 'hex'))) {
    throw new Error('Welcome Ed25519 signature invalid');
  }
  const ctHash = Buffer.from(welcome.confirmedTranscriptHashHex, 'hex');
  const gcHash = sha256(groupContextBytesRef(welcome.groupId, welcome.epoch, treeHash, ctHash));
  const gid = Buffer.from(welcome.groupId, 'utf8');
  const wInfo = Buffer.concat([Buffer.from('MLS 1.0 Welcome', 'utf8'), gid, be64(welcome.epoch), be32(welcome.recipientLeafIndex)]);
  const wAad = Buffer.concat([Buffer.from('nt98-treekem-welcome-aad-v1', 'utf8'), gid, be64(welcome.epoch), be32(welcome.recipientLeafIndex), treeHash, gcHash]);
  const pt = hpkeOpenBaseRef(b64uDec(welcome.hpkeEncB64Url), b64uDec(localKm.initHpkePrivB64Url), wInfo, wAad, b64uDec(welcome.encryptedGroupSecretsB64Url));
  const parsed = JSON.parse(pt.toString('utf8'));
  const localPriv = { [String(2 * welcome.recipientLeafIndex)]: localKm.leafHpkePrivB64Url };
  if (parsed.lcaNodeIndex !== null && parsed.lcaPathSecretB64Url) {
    const myDPath = directPath(welcome.recipientLeafIndex, welcome.leafCount);
    const start = myDPath.indexOf(parsed.lcaNodeIndex);
    let ps = b64uDec(parsed.lcaPathSecretB64Url);
    for (let i = start; i < myDPath.length; i++) {
      if (i > start) ps = mlsDeriveSecretRef(ps, 'path');
      const pair = hpkeDeriveKeyPairRef(mlsDeriveSecretRef(ps, 'node'));
      localPriv[String(myDPath[i])] = b64uEnc(pair.priv);
    }
  }
  const sched = deriveScheduleFromJoinerRef(b64uDec(parsed.joinerSecretB64Url), gcHash, ctHash);
  if (!timingSafeEqual(sched.confirmationTag, Buffer.from(welcome.confirmationTagHex, 'hex'))) {
    throw new Error('Welcome confirmationTag mismatch');
  }
  return {
    epochRootSecret: sched.epochRootSecret,
    session: {
      version: 'nt98-treekem-session-v1', groupId: welcome.groupId, epoch: welcome.epoch,
      localLeafIndex: welcome.recipientLeafIndex, localHandle: cleanRefHandle(localKm.handle), localEd25519PubHex: localKm.ed25519PubHex.toLowerCase(),
      removed: false, leafCount: welcome.leafCount, nodes, treeHashHex: treeHash.toString('hex'),
      confirmedTranscriptHashHex: ctHash.toString('hex'), groupContextHashHex: gcHash.toString('hex'),
      epochRootSecretB64Url: b64uEnc(sched.epochRootSecret), initSecretB64Url: b64uEnc(sched.nextInitSecret),
      localNodePrivByIndex: localPriv,
    },
  };
}

// ───────────────────── nt98_acl_tree RBAC (0xF998) ─────────────────────
export const Role = Object.freeze({ Member: 0, Speaker: 1, ChannelMod: 2, Admin: 3, ServerOwner: 4 });
export const Perm = Object.freeze({
  SEND_MESSAGE: 1 << 0, SEND_KEYSTROKE: 1 << 1, SPEAK: 1 << 2, STREAM_MEDIA: 1 << 3, OFFER_P2P_SWARM: 1 << 4,
  ADD_MEMBER: 1 << 5, REMOVE_MEMBER: 1 << 6, LOCK_CHANNEL: 1 << 7, ROTATE_EPOCH: 1 << 8, MANAGE_ROLES: 1 << 9, EDIT_ACL: 1 << 10,
});
export function defaultPermissions(role) {
  const member = Perm.SEND_MESSAGE | Perm.SEND_KEYSTROKE | Perm.OFFER_P2P_SWARM;
  const speaker = member | Perm.SPEAK | Perm.STREAM_MEDIA;
  const mod = speaker | Perm.ADD_MEMBER | Perm.REMOVE_MEMBER | Perm.LOCK_CHANNEL | Perm.ROTATE_EPOCH;
  const admin = mod | Perm.MANAGE_ROLES;
  const owner = admin | Perm.EDIT_ACL;
  return [member, speaker, mod, admin, owner][role];
}
export class PermissionDenied extends Error {
  constructor(msg) { super(`PermissionDenied: ${msg}`); this.name = 'PermissionDenied'; this.code = 'PermissionDenied'; }
}
/** Signed ACL tree: leaf -> {role, grant, deny}; Ed25519 signature by `signerLeaf`. */
export class AclTree {
  constructor(entries, { policyVersion = 1, signerLeaf = 0, signerKey } = {}) {
    this.entries = new Map(entries.map(([leaf, role, grant = 0, deny = 0]) => [leaf, { leaf, role, grant, deny }]));
    this.policyVersion = policyVersion; this.signerLeaf = signerLeaf;
    this.signature = signerKey ? crypto.sign(null, this.signingPayload(), signerKey) : null;
  }
  signingPayload() {
    const rows = [...this.entries.values()].sort((a, b) => a.leaf - b.leaf)
      .map((e) => Buffer.concat([be32(e.leaf), Buffer.from([e.role]), be32(e.grant), be32(e.deny)]));
    return Buffer.concat([Buffer.from('NT98-ACL-TREE-EXT-V1'), be64(this.policyVersion), be32(this.signerLeaf), ...rows]);
  }
  verifySignature(publicKey) {
    if (!this.signature || !crypto.verify(null, this.signingPayload(), publicKey, this.signature)) throw new PermissionDenied('ACL signature invalid');
  }
  perms(leaf) { const e = this.entries.get(leaf); return e ? ((defaultPermissions(e.role) | e.grant) & ~e.deny) >>> 0 : 0; }
}
/** Mirrors `verify_commit_authorization` in src-tauri/src/crypto/rbac.rs. Throws PermissionDenied. */
export function verifyCommitAuthorization(acl, committerLeaf, action, signerPublicKey) {
  if (signerPublicKey) acl.verifySignature(signerPublicKey);
  const c = acl.entries.get(committerLeaf);
  if (!c) throw new PermissionDenied(`leaf ${committerLeaf} not in ACL`);
  const perms = acl.perms(committerLeaf); const crank = c.role;
  const require = (flag, what) => { if ((perms & flag) !== flag) throw new PermissionDenied(`leaf ${committerLeaf} lacks ${what}`); };
  const dominate = (rank, what) => { if (!(crank > rank)) throw new PermissionDenied(`leaf ${committerLeaf} cannot ${what} an equal or higher rank`); };
  switch (action.type) {
    case 'AddMember':
      require(Perm.ADD_MEMBER, 'ADD_MEMBER');
      if (acl.entries.has(action.target)) throw new PermissionDenied('target already member');
      if (action.role === Role.ServerOwner) throw new PermissionDenied('ServerOwner cannot be added');
      return dominate(action.role, 'add a member with');
    case 'RemoveMember': {
      const t = acl.entries.get(action.target);
      if (!t) throw new PermissionDenied('target not in ACL');
      if (action.target === committerLeaf) { if (c.role === Role.ServerOwner) throw new PermissionDenied('ServerOwner cannot leave without transfer'); return; }
      require(Perm.REMOVE_MEMBER, 'REMOVE_MEMBER (kick)');
      return dominate(t.role, 'kick');
    }
    case 'SetRole': {
      require(Perm.MANAGE_ROLES, 'MANAGE_ROLES');
      const t = acl.entries.get(action.target);
      if (!t) throw new PermissionDenied('target not in ACL');
      if (action.newRole === Role.ServerOwner) throw new PermissionDenied('escalation to ServerOwner denied');
      if (action.target === committerLeaf) {
        if (action.newRole < crank && c.role !== Role.ServerOwner) return;
        throw new PermissionDenied('cannot self-escalate');
      }
      dominate(t.role, 're-role'); return dominate(action.newRole, 'grant');
    }
    case 'LockChannel': return require(Perm.LOCK_CHANNEL, 'LOCK_CHANNEL');
    case 'RotateEpoch': return require(Perm.ROTATE_EPOCH, 'ROTATE_EPOCH');
    case 'ReplaceAcl': return require(Perm.EDIT_ACL, 'EDIT_ACL');
    default: throw new PermissionDenied(`unknown action ${action.type}`);
  }
}

// ───────────────── SFrame (RFC 9605 style) 3-epoch ring ─────────────────
export const SFRAME_RING_SIZE = 3;
export class SframeEpochEvicted extends Error { constructor(e) { super(`SFrame epoch ${e} not in ring`); this.name = 'SframeEpochEvicted'; } }
export class SframeEpochRing {
  constructor() { this.bases = new Map(); this.newest = -1; this.keyCache = new Map(); }
  install(epoch, base) {
    this.bases.set(epoch, base); this.newest = Math.max(this.newest, epoch);
    for (const e of [...this.bases.keys()]) if (e <= this.newest - SFRAME_RING_SIZE) { this.bases.delete(e); }
    for (const k of [...this.keyCache.keys()]) if (!this.bases.has(Number(k.split(':')[0]))) this.keyCache.delete(k);
  }
  epochs() { return [...this.bases.keys()].sort((a, b) => b - a); }
  _keys(epoch, leaf) {
    const id = `${epoch}:${leaf}`; let k = this.keyCache.get(id);
    if (k) return k;
    const base = this.bases.get(epoch);
    if (!base) throw new SframeEpochEvicted(epoch);
    const m = Buffer.from(hkdfSync('sha256', base, Buffer.alloc(0), Buffer.concat([Buffer.from('nt98-sframe-leaf'), be32(leaf)]), 28));
    k = { key: m.subarray(0, 16), salt: m.subarray(16, 28) };
    this.keyCache.set(id, k); return k;
  }
  static header(epoch, leaf, ctr) { return Buffer.concat([be64(epoch), be32(leaf), be64(ctr)]); } // 20-byte AAD
  encrypt(epoch, leaf, ctr, payload) {
    const { key, salt } = this._keys(epoch, leaf);
    const hdr = SframeEpochRing.header(epoch, leaf, ctr);
    const nonce = Buffer.from(salt); const c8 = be64(ctr); for (let i = 0; i < 8; i++) nonce[4 + i] ^= c8[i];
    const c = createCipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
    c.setAAD(hdr);
    return Buffer.concat([hdr, c.update(payload), c.final(), c.getAuthTag()]);
  }
  decrypt(frame) {
    const epoch = Number(frame.readBigUInt64BE(0)); const leaf = frame.readUInt32BE(8); const ctr = frame.readBigUInt64BE(12);
    const { key, salt } = this._keys(epoch, leaf);
    const nonce = Buffer.from(salt); const c8 = be64(ctr); for (let i = 0; i < 8; i++) nonce[4 + i] ^= c8[i];
    const d = createDecipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(frame.subarray(0, 20)); d.setAuthTag(frame.subarray(frame.length - 16));
    return Buffer.concat([d.update(frame.subarray(20, frame.length - 16)), d.final()]);
  }
}

export const SFRAME_OLD_EPOCH_TTL_MS = 2500;
function encodeRfc9605Field(val) {
  let n = BigInt(val);
  if (n < 8n) return { ext: false, small: Number(n), bytes: Buffer.alloc(0) };
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 0xffn)); n >>= 8n; }
  return { ext: true, small: out.length - 1, bytes: Buffer.from(out) };
}
function decodeRfc9605Header(buf) {
  if (!buf.length) throw new Error('SFrame header empty');
  const cfg = buf[0];
  const x = (cfg & 0x80) !== 0; const k = (cfg >> 4) & 0x07;
  const y = (cfg & 0x08) !== 0; const c = cfg & 0x07;
  let off = 1;
  let kid = BigInt(k);
  if (x) {
    const len = k + 1; if (buf.length < off + len) throw new Error('SFrame KID truncated');
    kid = 0n; for (let i = 0; i < len; i++) kid = (kid << 8n) | BigInt(buf[off + i]);
    off += len;
  }
  let ctr = BigInt(c);
  if (y) {
    const len = c + 1; if (buf.length < off + len) throw new Error('SFrame CTR truncated');
    ctr = 0n; for (let i = 0; i < len; i++) ctr = (ctr << 8n) | BigInt(buf[off + i]);
    off += len;
  }
  return { kid, ctr, headerLen: off };
}
export class SframeRfc9605Ring {
  constructor(ttlMs = SFRAME_OLD_EPOCH_TTL_MS) { this.slots = []; this.ttlMs = ttlMs; }
  evictExpired(now = Date.now()) {
    for (let i = 1; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s && s.supersededAt !== null && now - s.supersededAt > this.ttlMs) { s.base.fill(0); this.slots[i] = null; }
    }
    this.slots = this.slots.filter(Boolean);
  }
  install(epoch, base, now = Date.now()) {
    this.evictExpired(now);
    const existing = this.slots.find((s) => s.epoch === epoch);
    if (existing) { existing.base = Buffer.from(base); return; }
    if (this.slots[0] && this.slots[0].supersededAt === null) this.slots[0].supersededAt = now;
    this.slots.unshift({ epoch, base: Buffer.from(base), supersededAt: null });
    while (this.slots.length > SFRAME_RING_SIZE) {
      const dropped = this.slots.pop();
      dropped?.base?.fill(0);
    }
  }
  _keys(base, kid) {
    const saltInput = Buffer.alloc(20);
    Buffer.from('SFrame 1.0', 'utf8').copy(saltInput, 0);
    saltInput.writeUInt16BE(0x0003, 10);
    saltInput.writeBigUInt64BE(BigInt(kid), 12);
    const key = Buffer.from(hkdfSync('sha256', base, saltInput, Buffer.from('SFrame 1.0 Secret key', 'utf8'), 16));
    const salt = Buffer.from(hkdfSync('sha256', base, saltInput, Buffer.from('SFrame 1.0 Secret salt', 'utf8'), 12));
    return { key, salt };
  }
  static encodeHeader(kid, ctr) {
    const kf = encodeRfc9605Field(kid); const cf = encodeRfc9605Field(ctr);
    const cfg = ((kf.ext ? 1 : 0) << 7) | (kf.small << 4) | ((cf.ext ? 1 : 0) << 3) | cf.small;
    return Buffer.concat([Buffer.from([cfg]), kf.bytes, cf.bytes]);
  }
  encrypt(epoch, leaf, ctr, payload, metadataAad = Buffer.alloc(0)) {
    const slot = this.slots.find((s) => s.epoch === epoch);
    if (!slot) throw new SframeEpochEvicted(epoch);
    const kid = (BigInt(leaf) << 8n) | BigInt(epoch & 0xff);
    const hdr = SframeRfc9605Ring.encodeHeader(kid, ctr);
    const { key, salt } = this._keys(slot.base, kid);
    const nonce = Buffer.from(salt); const c8 = be64(ctr); for (let i = 0; i < 8; i++) nonce[4 + i] ^= c8[i];
    const c = createCipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
    c.setAAD(Buffer.concat([metadataAad, hdr]));
    return Buffer.concat([hdr, c.update(payload), c.final(), c.getAuthTag()]);
  }
  decrypt(frame, metadataAad = Buffer.alloc(0), now = Date.now()) {
    this.evictExpired(now);
    const { kid, ctr, headerLen } = decodeRfc9605Header(frame);
    const epochTag = Number(kid & 0xffn);
    const slot = this.slots.find((s) => (s.epoch & 0xff) === epochTag);
    if (!slot) throw new SframeEpochEvicted(epochTag);
    const { key, salt } = this._keys(slot.base, kid);
    const nonce = Buffer.from(salt); const c8 = be64(ctr); for (let i = 0; i < 8; i++) nonce[4 + i] ^= c8[i];
    const d = createDecipheriv('aes-128-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(Buffer.concat([metadataAad, frame.subarray(0, headerLen)]));
    d.setAuthTag(frame.subarray(frame.length - 16));
    return Buffer.concat([d.update(frame.subarray(headerLen, frame.length - 16)), d.final()]);
  }
}

// ───────────────── ViewportRenderReceiptV1 (single ✓) ─────────────────
export const MIN_VIEWPORT_INTERSECTION = 0.85;
/** 3 predicates: (1) plaintext_ready, (2) !tray/webview suspended && visible, (3) IntersectionObserver ratio >= 0.85. */
export function receiptPredicates({ plaintext_ready, tray_suspended, visibility_state, intersection_ratio }) {
  const p1 = plaintext_ready === true;
  const p2 = tray_suspended === false && visibility_state === 'visible';
  const p3 = typeof intersection_ratio === 'number' && intersection_ratio >= MIN_VIEWPORT_INTERSECTION;
  return { p1, p2, p3, all: p1 && p2 && p3 };
}
export const fmtHms = (ms) => { const d = new Date(ms); const z = (n) => String(n).padStart(2, '0'); return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`; };
export const receiptBadge = (ms) => `✓ ${fmtHms(ms)}`;
export function buildReceipt({ messageId, channelId, epoch, readerLeaf, readerHandle, renderedAtMs, signals, signerKey }) {
  if (!receiptPredicates(signals).all) return null; // NEVER emit "sending"/"sent"/early ticks
  const body = { message_id: messageId, channel_id: channelId, mls_epoch: epoch, reader_leaf_index: readerLeaf, reader_handle: readerHandle, rendered_at_ms: renderedAtMs, display_badge: receiptBadge(renderedAtMs) };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(body)), signerKey).toString('base64');
  return { ...body, signature };
}
export function verifyReceipt(receipt, publicKey) {
  const { signature, ...body } = receipt;
  if (!/^✓ \d{2}:\d{2}:\d{2}$/.test(body.display_badge) || body.display_badge.startsWith('✓✓')) return false;
  return crypto.verify(null, Buffer.from(JSON.stringify(body)), publicKey, Buffer.from(signature, 'base64'));
}

// ───────────── Bao-style verified streaming + P2P chunk AEAD ─────────────
export const BAO_CHUNK = 16 * 1024;
const leafHash = (i, chunk) => sha256(Buffer.from([0]), be64(i), chunk);
const nodeHash = (l, r) => sha256(Buffer.from([1]), l, r);
export function merkleTree(chunks) {
  let level0 = chunks.map((c, i) => leafHash(i, c)); const levels = [level0];
  while (level0.length > 1) {
    const nxt = [];
    for (let i = 0; i < level0.length; i += 2) nxt.push(i + 1 < level0.length ? nodeHash(level0[i], level0[i + 1]) : level0[i]);
    levels.push(nxt); level0 = nxt;
  }
  return { levels, root: level0[0] };
}
export function merkleProof(levels, index) {
  const proof = []; let i = index;
  for (let l = 0; l < levels.length - 1; l++) {
    const sib = i ^ 1;
    if (sib < levels[l].length) proof.push({ hash: levels[l][sib], left: sib < i });
    i >>= 1;
  }
  return proof;
}
/** Verify-before-use: a corrupted or mis-indexed chunk never reaches the writer. */
export function baoVerifyChunk(chunk, index, proof, root) {
  let h = leafHash(index, chunk);
  for (const p of proof) h = p.left ? nodeHash(p.hash, h) : nodeHash(h, p.hash);
  return h.equals(root);
}
const chunkNonce = (i) => { const n = Buffer.alloc(12); n.writeBigUInt64LE(BigInt(i), 0); return n; }; // chunk_index, 12B LE
export const p2pChunkKey = (swarmSecret, transferId) => Buffer.from(hkdfSync('sha256', swarmSecret, Buffer.from(transferId), Buffer.from('nt98-p2p-chunk'), 32));
export function sealP2pChunk(key, index, plain) {
  const c = createCipheriv('chacha20-poly1305', key, chunkNonce(index), { authTagLength: 16 });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
export function openP2pChunk(key, index, sealed) {
  const d = createDecipheriv('chacha20-poly1305', key, chunkNonce(index), { authTagLength: 16 });
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
}
export const p2pChunkKeyV2 = (swarmSecret, transferId) =>
  Buffer.from(hkdfSync('sha256', swarmSecret, Buffer.from(transferId), Buffer.from('nt98-p2p-chunk-v2'), 32));
export const p2pHmacKeyV2 = (swarmSecret) =>
  Buffer.from(hkdfSync('sha256', swarmSecret, Buffer.alloc(0), Buffer.from('nt98-p2p-bao-hmac'), 32));
export const swarmLeafHashBytesV2 = (swarmSecret, index, plain) =>
  createHmac('sha256', p2pHmacKeyV2(swarmSecret))
    .update(Buffer.concat([be64(index), sha256(plain)]))
    .digest();
function buildP2pChunkAadV2(transferId, index, leafHashBytes) {
  const idxBuf = Buffer.alloc(8);
  idxBuf.writeBigUInt64LE(BigInt(index), 0);
  return Buffer.concat([Buffer.from('nt98-p2p-swarm-v2|'), Buffer.from(transferId), idxBuf, leafHashBytes]);
}
export function sealP2pChunkV2(swarmSecret, transferId, index, plain, sliceHashBytes = null) {
  const key = p2pChunkKeyV2(swarmSecret, transferId);
  const hashBytes = sliceHashBytes ?? swarmLeafHashBytesV2(swarmSecret, index, plain);
  const aad = buildP2pChunkAadV2(transferId, index, hashBytes);
  const c = createCipheriv('aes-256-gcm', key, chunkNonce(index), { authTagLength: 16 });
  c.setAAD(aad);
  return Buffer.concat([hashBytes, c.update(plain), c.final(), c.getAuthTag()]);
}
export function openP2pChunkV2(swarmSecret, transferId, index, wire, verifyLeafHash = true) {
  const hashBytes = wire.subarray(0, 32);
  const key = p2pChunkKeyV2(swarmSecret, transferId);
  const aad = buildP2pChunkAadV2(transferId, index, hashBytes);
  const d = createDecipheriv('aes-256-gcm', key, chunkNonce(index), { authTagLength: 16 });
  d.setAAD(aad);
  d.setAuthTag(wire.subarray(wire.length - 16));
  const plaintext = Buffer.concat([d.update(wire.subarray(32, wire.length - 16)), d.final()]);
  if (verifyLeafHash) {
    const expected = swarmLeafHashBytesV2(swarmSecret, index, plaintext);
    if (hashBytes.length !== expected.length || !timingSafeEqual(hashBytes, expected)) {
      throw new Error(`P2P v2 leafHash verification failed for chunk ${index}`);
    }
  }
  return { hashBytes, plaintext };
}

// ───────────────────── HTTP + SSE live test client ─────────────────────
export async function httpJson(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

const subtle = globalThis.crypto.subtle;
async function aesGcmSeal(rawKey, aad, plainObj) {
  const k = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const iv = randomBytes(12);
  const ct = Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, k, Buffer.from(JSON.stringify(plainObj))));
  return Buffer.concat([iv, ct]);
}
async function aesGcmOpen(rawKey, aad, buf) {
  const k = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: aad }, k, buf.subarray(12));
  return JSON.parse(Buffer.from(pt).toString('utf8'));
}
const appAad = (epoch, kind) => Buffer.concat([Buffer.from(`nt98-${kind}-v1`), be64(epoch)]);

/** A live E2EE peer: SSE subscriber + WebCrypto AES-GCM app messages + ChaCha20 keystroke datagrams. */
export class Nt98LiveClient extends EventEmitter {
  constructor({ baseUrl, handle, leaf, groupRoot, epoch = 1, channelId = 'console' }) {
    super();
    Object.assign(this, { baseUrl, handle, leaf, groupRoot, epoch, channelId });
    this.nonce = randomBytes(12).toString('hex');
    this.seq = 0n; this.receiver = new DatagramReceiver();
    this.keyCache = new Map(); this.epochRoots = new Map(); this.stream = null; this.sig = crypto.generateKeyPairSync('ed25519');
    this.log = [];
  }
  installTreeKemEpochRoot(epoch, epochRootSecret) {
    this.epochRoots.set(Number(epoch), Buffer.from(epochRootSecret));
    this.keyCache.delete(Number(epoch));
  }
  keys(epoch) {
    let k = this.keyCache.get(epoch);
    if (!k) {
      const root = this.epochRoots.get(Number(epoch)) ?? this.groupRoot;
      k = deriveEpochKeys(root, epoch);
      this.keyCache.set(epoch, k);
    }
    return k;
  }
  get tag() { return this.keys(this.epoch).routeTagHex; }
  get tags() { return [this.keys(this.epoch).routeTagHex, this.keys(this.epoch + 1).routeTagHex]; } // current + next epoch (no rotation gap)

  _open(tags) {
    return new Promise((resolve, reject) => {
      const req = http.get(`${this.baseUrl}/v1/blind/stream?tags=${tags.join(',')}&client=${this.nonce}`, { headers: { accept: 'text/event-stream' } }, (res) => {
        if (res.statusCode !== 200) { reject(new Error(`SSE ${res.statusCode}`)); return; }
        let buf = ''; const s = { req, res, ready: false };
        res.setEncoding('utf8');
        res.on('data', (d) => {
          buf += d; let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, i); buf = buf.slice(i + 2);
            let ev = 'message', data = '';
            for (const line of raw.split('\n')) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) data += line.slice(5).trim(); }
            if (ev === 'ready') { if (!s.ready) { s.ready = true; resolve(s); } } else if (ev === 'envelope') { s.dead || this._onEnvelope(JSON.parse(data)).catch((e) => this.emit('error_decode', e)); }
          }
        });
        res.on('error', () => {});
      });
      req.on('error', reject);
    });
  }
  async connect() { this.stream = await this._open(this.tags); return this; }
  async adoptEpoch(next) {
    if (next <= this.epoch) return;
    this.epoch = next; const old = this.stream;
    this.stream = await this._open(this.tags); // open new subscription first, then retire the old one
    if (old) { old.dead = true; old.req.destroy(); }
    this.emit('epoch', next);
  }
  close() { if (this.stream) { this.stream.dead = true; this.stream.req.destroy(); this.stream = null; } }

  async publish(kind, payload, { epoch = this.epoch, extra = {} } = {}) {
    return httpJson('POST', `${this.baseUrl}/v1/blind/publish`, {
      routing_tag_hex: this.tag, sender_nonce: this.nonce, kind, epoch,
      payload_b64: Buffer.from(payload).toString('base64'), ...extra,
    });
  }
  async sendKeystroke(text, { backspace = false, cursor = text.length, committed = false } = {}) {
    let flags = committed ? FLAG_COMMIT_CLEAR : FLAG_ACTIVE_TYPING;
    if (backspace) flags |= FLAG_BACKSPACE_DELTA;
    const seq = ++this.seq;
    const dg = sealKeystroke({ key: this.keys(this.epoch).keystrokeKey, epoch: this.epoch, leaf: this.leaf, seq, flags, cursor, text: committed ? '' : text });
    this.sentAt = performance.now();
    return this.publish('keystroke_dg', dg);
  }
  async sendMessage(text) {
    const id = randomBytes(16).toString('hex');
    const payload = await aesGcmSeal(this.keys(this.epoch).appKey, appAad(this.epoch, 'app'), { id, ch: this.channelId, from: this.handle, leaf: this.leaf, text, ts: Date.now() });
    const r = await this.publish('mls_app_msg', payload);
    return { ...r, id };
  }
  async sendReceipt(messageId, signals = { plaintext_ready: true, tray_suspended: false, visibility_state: 'visible', intersection_ratio: 1 }) {
    const receipt = buildReceipt({ messageId, channelId: this.channelId, epoch: this.epoch, readerLeaf: this.leaf, readerHandle: this.handle, renderedAtMs: Date.now(), signals, signerKey: this.sig.privateKey });
    if (!receipt) return null;
    const payload = await aesGcmSeal(this.keys(this.epoch).appKey, appAad(this.epoch, 'receipt'), receipt);
    return { ...(await this.publish('viewport_receipt', payload)), receipt };
  }
  async sendCommit(nextEpoch = this.epoch + 1) {
    return this.publish('mls_commit', randomBytes(96), { epoch: nextEpoch });
  }

  async _onEnvelope(env) {
    this.emit('envelope', env);
    const k = this.keys(env.epoch);
    switch (env.kind) {
      case 'keystroke_dg': {
        const r = this.receiver.accept(Buffer.from(env.payload_b64, 'base64'), (e) => this.keys(Number(e)).keystrokeKey);
        if (r.ok) this.emit('keystroke', { leaf: r.leaf, seq: r.seq, text: r.text, flags: r.flags, cursor: r.cursor, backspace: (r.flags & FLAG_BACKSPACE_DELTA) !== 0, commitClear: (r.flags & FLAG_COMMIT_CLEAR) !== 0, at: performance.now() });
        else this.emit('keystroke_drop', r);
        break;
      }
      case 'mls_app_msg': {
        const m = await aesGcmOpen(k.appKey, appAad(env.epoch, 'app'), Buffer.from(env.payload_b64, 'base64'));
        this.emit('message', m); break;
      }
      case 'viewport_receipt': {
        const r = await aesGcmOpen(k.appKey, appAad(env.epoch, 'receipt'), Buffer.from(env.payload_b64, 'base64'));
        this.emit('receipt', r); break;
      }
      case 'mls_commit': this.emit('commit', env); await this.adoptEpoch(env.epoch); break;
      case 'p2p_chunk_ready': this.emit('p2p_chunk_ready', env); break;
      case 'p2p_vanish': this.emit('p2p_vanish', env); break;
      default: break;
    }
  }
  /** Resolves with the first emitted `event` whose payload satisfies `pred`. */
  waitFor(event, pred = () => true, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off(event, h); reject(new Error(`${this.handle}: timeout waiting for ${event}`)); }, timeoutMs);
      const h = (p) => { if (pred(p)) { clearTimeout(t); this.off(event, h); resolve(p); } };
      this.on(event, h);
    });
  }
}

/** 2-peer live E2EE roundtrip used by the test-lab self-test and `--smoke`. Throws on any failure. */
export async function runLiveRoundtrip(baseUrl, { handles = ['cypher', 'kestrel'] } = {}) {
  const groupRoot = randomBytes(32);
  const a = new Nt98LiveClient({ baseUrl, handle: handles[0], leaf: 0, groupRoot });
  const b = new Nt98LiveClient({ baseUrl, handle: handles[1], leaf: 1, groupRoot });
  try {
    await Promise.all([a.connect(), b.connect()]);
    const typed = []; b.on('keystroke', (k) => typed.push(k.text));
    const secret = 'smoke-secret-' + randomBytes(4).toString('hex');
    for (const [t, bs] of [['h', false], ['hi', false], ['hi!', false], ['hi', true]]) {
      const r = await a.sendKeystroke(t, { backspace: bs }); if (r.status !== 200) throw new Error(`keystroke publish ${r.status}`);
    }
    await new Promise((res, rej) => { const t0 = Date.now(); const iv = setInterval(() => { if (typed.length >= 4) { clearInterval(iv); res(); } else if (Date.now() - t0 > 3000) { clearInterval(iv); rej(new Error('keystrokes not delivered')); } }, 5); });
    if (typed.join('|') !== 'h|hi|hi!|hi') throw new Error(`keystroke order/content mismatch: ${typed}`);
    const gotMsg = b.waitFor('message');
    const sent = await a.sendMessage(secret);
    const m = await gotMsg; if (m.text !== secret) throw new Error('message decrypt mismatch');
    const gotReceipt = a.waitFor('receipt');
    await b.sendReceipt(sent.id);
    const rc = await gotReceipt; if (!/^✓ \d{2}:\d{2}:\d{2}$/.test(rc.display_badge)) throw new Error(`bad receipt badge ${rc.display_badge}`);
    const insp = await httpJson('GET', `${baseUrl}/v1/blind/inspect`);
    if (insp.text.includes(secret) || insp.text.includes(handles[0]) || insp.text.includes(handles[1])) throw new Error('relay inspect leaked plaintext/handle');
    return { typed, message: m.text, receipt: rc.display_badge, inspect: insp.json };
  } finally { a.close(); b.close(); }
}
