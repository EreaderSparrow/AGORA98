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
    this.keyCache = new Map(); this.stream = null; this.sig = crypto.generateKeyPairSync('ed25519');
    this.log = [];
  }
  keys(epoch) { let k = this.keyCache.get(epoch); if (!k) { k = deriveEpochKeys(this.groupRoot, epoch); this.keyCache.set(epoch, k); } return k; }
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
