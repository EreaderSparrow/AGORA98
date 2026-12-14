/* ==========================================================================
   AGORA98 / NT98 — IETF RFC 9420 Wire TreeKEM + RFC 9180 X25519 HPKE Engine
   --------------------------------------------------------------------------
   Full zero-dependency TypeScript implementation of:
     - Left-balanced binary RatchetTree (RFC 9420 Appendix C & §4.1.1 resolution)
     - RFC 9180 Base-mode HPKE: DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + AES-128-GCM
     - RFC 8032 Ed25519 identity & commit transcript verification (WebCrypto + pure-TS)
     - KeyPackage, Proposal (Add / Remove / Update), Commit, UpdatePath, Welcome
     - Cryptographic Forward Exclusion on Remove (leaf + direct-path blanking so
       evicted peers possess zero co-path private keys and cannot derive E+1 secrets)
     - Immutable session transitions for clean 409 CAS_EPOCH_CONFLICT concurrent rebase
   ========================================================================== */

/* --------------------------------------------------------------------------
   Public Contract B Types & Interfaces
   -------------------------------------------------------------------------- */

export interface TreeKemKeyPackage {
  version: 'nt98-treekem-kp-v1';
  handle: string;
  ed25519PubHex: string;
  initHpkePubB64Url: string;
  leafHpkePubB64Url: string;
  issuedAtMs: number;
  sigHex: string;
}

export type TreeKemProposal =
  | { kind: 'add'; leafIndex?: number; keyPackage: TreeKemKeyPackage }
  | { kind: 'remove'; removedLeafIndex?: number; removedHandle: string }
  | { kind: 'update' };

export interface TreeKemEncryptedPathSecret {
  targetNodeIndex: number;
  hpkeEncB64Url: string;
  ciphertextB64Url: string;
}

export interface TreeKemUpdatePathNode {
  parentNodeIndex: number;
  copathNodeIndex: number;
  hpkePubB64Url: string;
  encryptedPathSecrets: TreeKemEncryptedPathSecret[];
}

export interface TreeKemLeafNode {
  kind: 'leaf';
  leafIndex: number;
  handle: string;
  ed25519PubHex: string;
  hpkePubB64Url: string;
  kpSigHex: string;
}

export interface TreeKemParentNode {
  kind: 'parent';
  nodeIndex: number;
  hpkePubB64Url: string;
  unmergedLeaves: number[];
}

export type TreeKemRatchetNode = TreeKemLeafNode | TreeKemParentNode | null;

export interface TreeKemCommitBundle {
  version: 'nt98-treekem-commit-v1';
  groupId: string;
  prevEpoch: number;
  epoch: number;
  committerLeafIndex: number;
  committerHandle: string;
  committerEd25519PubHex: string;
  proposals: TreeKemProposal[];
  newCommitterLeafHpkePubB64Url: string;
  updatePath: TreeKemUpdatePathNode[];
  leafCount: number;
  treeHashHex: string;
  confirmedTranscriptHashHex: string;
  groupContextHashHex: string;
  confirmationTagHex: string;
  issuedAtMs: number;
  sigHex: string;
}

export interface TreeKemWelcomeBundle {
  version: 'nt98-treekem-welcome-v1';
  groupId: string;
  epoch: number;
  recipientHandle: string;
  recipientLeafIndex: number;
  recipientEd25519PubHex: string;
  recipientInitHpkePubB64Url: string;
  committerLeafIndex: number;
  committerHandle: string;
  committerEd25519PubHex: string;
  hpkeEncB64Url: string;
  encryptedGroupSecretsB64Url: string;
  leafCount: number;
  nodes: TreeKemRatchetNode[];
  treeHashHex: string;
  confirmedTranscriptHashHex: string;
  groupContextHashHex: string;
  confirmationTagHex: string;
  issuedAtMs: number;
  sigHex: string;
}

export interface TreeKemGroupSession {
  version: 'nt98-treekem-session-v1';
  groupId: string;
  epoch: number;
  localLeafIndex: number;
  localHandle: string;
  localEd25519PubHex: string;
  removed: boolean;
  leafCount: number;
  nodes: TreeKemRatchetNode[];
  treeHashHex: string;
  confirmedTranscriptHashHex: string;
  groupContextHashHex: string;
  epochRootSecretB64Url: string;
  initSecretB64Url: string;
  /** Map of nodeIndex (as decimal string) -> 32-byte X25519 private scalar (Base64URL). */
  localNodePrivByIndex: Record<string, string>;
}

export interface TreeKemLocalKeyMaterial {
  handle: string;
  ed25519PubHex: string;
  initHpkePubB64Url: string;
  initHpkePrivB64Url: string;
  leafHpkePubB64Url: string;
  leafHpkePrivB64Url: string;
  issuedAtMs: number;
}

/* --------------------------------------------------------------------------
   Byte, Encoding & Handle Helpers
   -------------------------------------------------------------------------- */

const textEnc = new TextEncoder();
const textDec = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

function bs(a: Uint8Array): BufferSource {
  return a as unknown as BufferSource;
}

function utf8(s: string): Uint8Array {
  return textEnc.encode(s);
}

function fromUtf8(b: Uint8Array): string {
  return textDec.decode(b);
}

function sanitizeHandle(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 48);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function be16(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n & 0xffff, false);
  return b;
}

function be32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function be64(n: number | bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function toHex(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hexStr: string): Uint8Array {
  const clean = String(hexStr ?? '').trim().replace(/^0x/i, '').toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('Malformed hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + STEP)));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Uint8Array {
  const trimmed = String(str ?? '').trim();
  if (!trimmed || !/^[A-Za-z0-9\-_]+=*$/.test(trimmed)) {
    throw new Error('Malformed Base64URL string');
  }
  const noPad = trimmed.replace(/=+$/, '');
  if (!noPad || noPad.length % 4 === 1) {
    throw new Error('Invalid Base64URL length');
  }
  const padLen = (4 - (noPad.length % 4)) % 4;
  const std = noPad.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  const bin = atob(std);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function csprngBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  crypto.getRandomValues(out);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function isAllZero(b: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < b.length; i++) acc |= b[i];
  return acc === 0;
}

/* --------------------------------------------------------------------------
   Pure FIPS 180-4 SHA-256 / SHA-512, HMAC-SHA256 & HKDF-SHA256
   -------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(msg: Uint8Array): Uint8Array {
  const bitLen = msg.length * 8;
  const rem = (msg.length + 9) % 64;
  const padZero = rem === 0 ? 0 : 64 - rem;
  const padded = new Uint8Array(msg.length + 1 + padZero + 8);
  padded.set(msg, 0);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, h0, false);
  ov.setUint32(4, h1, false);
  ov.setUint32(8, h2, false);
  ov.setUint32(12, h3, false);
  ov.setUint32(16, h4, false);
  ov.setUint32(20, h5, false);
  ov.setUint32(24, h6, false);
  ov.setUint32(28, h7, false);
  return out;
}

function hmacSha256(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const k = key.length > 64 ? sha256(key) : key;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < k.length; i++) {
    ipad[i] ^= k[i];
    opad[i] ^= k[i];
  }
  return sha256(concatBytes(opad, sha256(concatBytes(ipad, msg))));
}

function hkdfExtractSha256(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  const actualSalt = salt.length > 0 ? salt : new Uint8Array(32);
  return hmacSha256(actualSalt, ikm);
}

function hkdfExpandSha256(prk: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  if (len < 0 || len > 255 * 32) {
    throw new Error(`Invalid HKDF-SHA256 output length ${len}`);
  }
  const out = new Uint8Array(len);
  let prev: Uint8Array = EMPTY_BYTES;
  let off = 0;
  let counter = 1;
  while (off < len) {
    prev = hmacSha256(prk, concatBytes(prev, info, new Uint8Array([counter])));
    const take = Math.min(prev.length, len - off);
    out.set(prev.subarray(0, take), off);
    off += take;
    counter += 1;
  }
  return out;
}

function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  return hkdfExpandSha256(hkdfExtractSha256(salt, ikm), info, len);
}

const MASK64 = 0xffffffffffffffffn;
const SHA512_IV: readonly bigint[] = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: number): bigint {
  return ((x >> BigInt(n)) | (x << BigInt(64 - n))) & MASK64;
}

function sha512(msg: Uint8Array): Uint8Array {
  const bitLen = BigInt(msg.length) * 8n;
  const rem = (msg.length + 17) % 128;
  const padZero = rem === 0 ? 0 : 128 - rem;
  const padded = new Uint8Array(msg.length + 1 + padZero + 16);
  padded.set(msg, 0);
  padded[msg.length] = 0x80;
  let lenRem = bitLen;
  for (let i = padded.length - 1; i >= padded.length - 16; i--) {
    padded[i] = Number(lenRem & 0xffn);
    lenRem >>= 8n;
  }
  const H = [...SHA512_IV];
  const W = new Array<bigint>(80).fill(0n);
  for (let off = 0; off < padded.length; off += 128) {
    for (let t = 0; t < 16; t++) {
      const idx = off + t * 8;
      let word = 0n;
      for (let b = 0; b < 8; b++) word = (word << 8n) | BigInt(padded[idx + b]);
      W[t] = word;
    }
    for (let t = 16; t < 80; t++) {
      const s0 = rotr64(W[t - 15], 1) ^ rotr64(W[t - 15], 8) ^ (W[t - 15] >> 7n);
      const s1 = rotr64(W[t - 2], 19) ^ rotr64(W[t - 2], 61) ^ (W[t - 2] >> 6n);
      W[t] = (W[t - 16] + s0 + W[t - 7] + s1) & MASK64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 80; t++) {
      const S1 = rotr64(e, 14) ^ rotr64(e, 18) ^ rotr64(e, 41);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const t1 = (h + S1 + ch + SHA512_K[t] + W[t]) & MASK64;
      const S0 = rotr64(a, 28) ^ rotr64(a, 34) ^ rotr64(a, 39);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + t1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) & MASK64;
    }
    H[0] = (H[0] + a) & MASK64;
    H[1] = (H[1] + b) & MASK64;
    H[2] = (H[2] + c) & MASK64;
    H[3] = (H[3] + d) & MASK64;
    H[4] = (H[4] + e) & MASK64;
    H[5] = (H[5] + f) & MASK64;
    H[6] = (H[6] + g) & MASK64;
    H[7] = (H[7] + h) & MASK64;
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    let w = H[i];
    for (let b = 7; b >= 0; b--) {
      out[i * 8 + b] = Number(w & 0xffn);
      w >>= 8n;
    }
  }
  return out;
}

/* --------------------------------------------------------------------------
   Pure RFC 7748 X25519 & RFC 8032 Ed25519 Primitives
   -------------------------------------------------------------------------- */

const P25519 = (1n << 255n) - 19n;
const X25519_BASEPOINT_9 = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

function mod25519(n: bigint): bigint {
  const r = n % P25519;
  return r < 0n ? r + P25519 : r;
}

function powMod25519(base: bigint, exp: bigint): bigint {
  let res = 1n;
  let b = mod25519(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) res = (res * b) % P25519;
    b = (b * b) % P25519;
    e >>= 1n;
  }
  return res;
}

function decodeU25519(u: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 31; i >= 0; i--) {
    const byte = i === 31 ? u[i] & 0x7f : u[i];
    acc = (acc << 8n) | BigInt(byte);
  }
  return mod25519(acc);
}

function encodeU25519(v: bigint): Uint8Array {
  let x = mod25519(v);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** Pure RFC 7748 X25519 Montgomery ladder (works identically across Node & all WebViews). */
export function x25519ScalarMult(scalarBytes: Uint8Array, uBytes: Uint8Array): Uint8Array {
  if (scalarBytes.length !== 32 || uBytes.length !== 32) {
    throw new Error('X25519 requires 32-byte scalar and 32-byte coordinate');
  }
  const kArr = new Uint8Array(scalarBytes);
  kArr[0] &= 248;
  kArr[31] &= 127;
  kArr[31] |= 64;
  let k = 0n;
  for (let i = 31; i >= 0; i--) k = (k << 8n) | BigInt(kArr[i]);
  kArr.fill(0);

  const x1 = decodeU25519(uBytes);
  let x2 = 1n;
  let z2 = 0n;
  let x3 = x1;
  let z3 = 1n;
  let swap = 0n;
  for (let t = 254n; t >= 0n; t--) {
    const kt = (k >> t) & 1n;
    swap ^= kt;
    if (swap === 1n) {
      const tx = x2;
      x2 = x3;
      x3 = tx;
      const tz = z2;
      z2 = z3;
      z3 = tz;
    }
    swap = kt;
    const A = mod25519(x2 + z2);
    const AA = mod25519(A * A);
    const B = mod25519(x2 - z2);
    const BB = mod25519(B * B);
    const E = mod25519(AA - BB);
    const C = mod25519(x3 + z3);
    const D = mod25519(x3 - z3);
    const DA = mod25519(D * A);
    const CB = mod25519(C * B);
    const sum = mod25519(DA + CB);
    const diff = mod25519(DA - CB);
    x3 = mod25519(sum * sum);
    z3 = mod25519(x1 * mod25519(diff * diff));
    x2 = mod25519(AA * BB);
    z2 = mod25519(E * mod25519(AA + 121665n * E));
  }
  if (swap === 1n) {
    const tx = x2;
    x2 = x3;
    x3 = tx;
    const tz = z2;
    z2 = z3;
    z3 = tz;
  }
  return encodeU25519(mod25519(x2 * powMod25519(z2, P25519 - 2n)));
}

export function x25519PublicFromPrivate(priv32: Uint8Array): Uint8Array {
  return x25519ScalarMult(priv32, X25519_BASEPOINT_9);
}

const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const ED_D = mod25519(-121665n * powMod25519(121666n, P25519 - 2n));
const ED_D2 = mod25519(2n * ED_D);
const ED_SQRT_M1 = powMod25519(2n, (P25519 - 1n) / 4n);

interface EdPoint {
  X: bigint;
  Y: bigint;
  Z: bigint;
  T: bigint;
}

const ED_ID: EdPoint = { X: 0n, Y: 1n, Z: 1n, T: 0n };
const ED_G: EdPoint = (() => {
  const gy = mod25519(4n * powMod25519(5n, P25519 - 2n));
  const gy2 = mod25519(gy * gy);
  const xx = mod25519((gy2 - 1n) * powMod25519(mod25519(ED_D * gy2 + 1n), P25519 - 2n));
  let gx = powMod25519(xx, (P25519 + 3n) / 8n);
  if (mod25519(gx * gx - xx) !== 0n) gx = mod25519(gx * ED_SQRT_M1);
  if ((gx & 1n) !== 0n) gx = P25519 - gx;
  return { X: gx, Y: gy, Z: 1n, T: mod25519(gx * gy) };
})();

function bytesToBigIntLE(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function edPointAdd(p: EdPoint, q: EdPoint): EdPoint {
  const A = mod25519((p.Y - p.X) * (q.Y - q.X));
  const B = mod25519((p.Y + p.X) * (q.Y + q.X));
  const C = mod25519(ED_D2 * p.T * q.T);
  const D = mod25519(2n * p.Z * q.Z);
  const E = mod25519(B - A);
  const F = mod25519(D - C);
  const G = mod25519(D + C);
  const H = mod25519(B + A);
  return {
    X: mod25519(E * F),
    Y: mod25519(G * H),
    Z: mod25519(F * G),
    T: mod25519(E * H),
  };
}

function edPointMul(pt: EdPoint, scalar: bigint): EdPoint {
  let r = ED_ID;
  let q = pt;
  let s = scalar;
  while (s > 0n) {
    if ((s & 1n) === 1n) r = edPointAdd(r, q);
    q = edPointAdd(q, q);
    s >>= 1n;
  }
  return r;
}

function edPointDecode(b: Uint8Array): EdPoint | null {
  if (b.length !== 32) return null;
  const signBit = BigInt((b[31] >> 7) & 1);
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const byte = i === 31 ? b[i] & 0x7f : b[i];
    y = (y << 8n) | BigInt(byte);
  }
  if (y >= P25519) return null;
  const y2 = mod25519(y * y);
  const u = mod25519(y2 - 1n);
  const v = mod25519(ED_D * y2 + 1n);
  const xx = mod25519(u * powMod25519(v, P25519 - 2n));
  if (xx === 0n) {
    if (signBit === 1n) return null;
    return { X: 0n, Y: y, Z: 1n, T: 0n };
  }
  let x = powMod25519(xx, (P25519 + 3n) / 8n);
  if (mod25519(x * x - xx) !== 0n) x = mod25519(x * ED_SQRT_M1);
  if (mod25519(x * x - xx) !== 0n) return null;
  if ((x & 1n) !== signBit) x = P25519 - x;
  return { X: x, Y: y, Z: 1n, T: mod25519(x * y) };
}

function isSmallOrderEdPoint(p: EdPoint): boolean {
  let cur = p;
  for (let i = 0; i < 3; i++) cur = edPointAdd(cur, cur);
  return cur.X === 0n && cur.Y === cur.Z;
}

function ed25519VerifyPure(pub32: Uint8Array, msg: Uint8Array, sig64: Uint8Array): boolean {
  if (pub32.length !== 32 || sig64.length !== 64) return false;
  const A = edPointDecode(pub32);
  const R = edPointDecode(sig64.subarray(0, 32));
  if (!A || !R || isSmallOrderEdPoint(A) || isSmallOrderEdPoint(R)) return false;
  const S = bytesToBigIntLE(sig64.subarray(32, 64));
  if (S >= ED_L) return false;
  const k = bytesToBigIntLE(sha512(concatBytes(sig64.subarray(0, 32), pub32, msg))) % ED_L;
  const lhs = edPointMul(ED_G, S);
  const rhs = edPointAdd(R, edPointMul(A, k));
  const negRhs: EdPoint = {
    X: mod25519(-rhs.X),
    Y: rhs.Y,
    Z: rhs.Z,
    T: mod25519(-rhs.T),
  };
  const check = edPointMul(edPointAdd(lhs, negRhs), 8n);
  return check.X === 0n && check.Y === check.Z;
}

const edKeyCache = new Map<string, CryptoKey>();

async function verifyEd25519Hex(pubHex: string, msg: Uint8Array, sigHex: string): Promise<boolean> {
  const cleanPub = String(pubHex ?? '').trim().toLowerCase();
  const cleanSig = String(sigHex ?? '').trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub) || !/^[0-9a-f]{128}$/.test(cleanSig)) {
    return false;
  }
  const pubBytes = fromHex(cleanPub);
  const sigBytes = fromHex(cleanSig);
  const decodedA = edPointDecode(pubBytes);
  const decodedR = edPointDecode(sigBytes.subarray(0, 32));
  if (!decodedA || !decodedR || isSmallOrderEdPoint(decodedA) || isSmallOrderEdPoint(decodedR)) {
    return false;
  }
  if (bytesToBigIntLE(sigBytes.subarray(32, 64)) >= ED_L) {
    return false;
  }
  try {
    let key = edKeyCache.get(cleanPub);
    if (!key) {
      key = await crypto.subtle.importKey(
        'raw',
        bs(pubBytes),
        { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
        false,
        ['verify'],
      );
      edKeyCache.set(cleanPub, key);
      if (edKeyCache.size > 256) {
        const first = edKeyCache.keys().next().value;
        if (first) edKeyCache.delete(first);
      }
    }
    return await crypto.subtle.verify(
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      key,
      bs(sigBytes),
      bs(msg),
    );
  } catch {
    return ed25519VerifyPure(pubBytes, msg, sigBytes);
  }
}

/* --------------------------------------------------------------------------
   RFC 9180 Base-Mode HPKE: DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + AES-128-GCM
   KEM = 0x0020, KDF = 0x0001, AEAD = 0x0001 (Matches MLS CipherSuite 0x0001)
   -------------------------------------------------------------------------- */

const HPKE_VERSION_LABEL = utf8('HPKE-v1');
const KEM_SUITE_ID = new Uint8Array([0x4b, 0x45, 0x4d, 0x00, 0x20]); // "KEM" || 0x0020
const HPKE_SUITE_ID = new Uint8Array([
  0x48, 0x50, 0x4b, 0x45, // "HPKE"
  0x00, 0x20,             // KEM: DHKEM(X25519, HKDF-SHA256)
  0x00, 0x01,             // KDF: HKDF-SHA256
  0x00, 0x01,             // AEAD: AES-128-GCM
]);

function hpkeLabeledExtract(
  salt: Uint8Array,
  suiteId: Uint8Array,
  label: string,
  ikm: Uint8Array,
): Uint8Array {
  return hkdfExtractSha256(salt, concatBytes(HPKE_VERSION_LABEL, suiteId, utf8(label), ikm));
}

function hpkeLabeledExpand(
  prk: Uint8Array,
  suiteId: Uint8Array,
  label: string,
  info: Uint8Array,
  len: number,
): Uint8Array {
  const labeledInfo = concatBytes(be16(len), HPKE_VERSION_LABEL, suiteId, utf8(label), info);
  return hkdfExpandSha256(prk, labeledInfo, len);
}

/** RFC 9180 §7.1.3 DHKEM(X25519, HKDF-SHA256) Deterministic KeyPair Derivation. */
export function hpkeDeriveKeyPair(ikm: Uint8Array): { priv: Uint8Array; pub: Uint8Array } {
  if (ikm.length < 32) {
    throw new Error('DHKEM(X25519) DeriveKeyPair requires at least 32 bytes of IKM');
  }
  const dkpPrk = hpkeLabeledExtract(EMPTY_BYTES, KEM_SUITE_ID, 'dkp_prk', ikm);
  const priv = hpkeLabeledExpand(dkpPrk, KEM_SUITE_ID, 'sk', EMPTY_BYTES, 32);
  dkpPrk.fill(0);
  const pub = x25519PublicFromPrivate(priv);
  if (isAllZero(pub)) {
    priv.fill(0);
    throw new Error('Generated invalid low-order X25519 public key');
  }
  return { priv, pub };
}

function hpkeEncap(
  pkR: Uint8Array,
  ephIkm: Uint8Array = csprngBytes(32),
): { sharedSecret: Uint8Array; enc: Uint8Array } {
  if (pkR.length !== 32 || isAllZero(pkR)) {
    throw new Error('Invalid recipient X25519 HPKE public key');
  }
  const { priv: skE, pub: enc } = hpkeDeriveKeyPair(ephIkm);
  const dh = x25519ScalarMult(skE, pkR);
  skE.fill(0);
  if (isAllZero(dh)) {
    throw new Error('Rejected non-contributory low-order X25519 HPKE public key');
  }
  const kemContext = concatBytes(enc, pkR);
  const eaePrk = hpkeLabeledExtract(EMPTY_BYTES, KEM_SUITE_ID, 'eae_prk', dh);
  dh.fill(0);
  const sharedSecret = hpkeLabeledExpand(eaePrk, KEM_SUITE_ID, 'shared_secret', kemContext, 32);
  eaePrk.fill(0);
  return { sharedSecret, enc };
}

function hpkeDecap(enc: Uint8Array, skR: Uint8Array): Uint8Array {
  if (enc.length !== 32 || skR.length !== 32 || isAllZero(enc)) {
    throw new Error('Invalid X25519 HPKE enc or recipient private key');
  }
  const pkR = x25519PublicFromPrivate(skR);
  const dh = x25519ScalarMult(skR, enc);
  if (isAllZero(dh)) {
    throw new Error('Rejected non-contributory low-order X25519 HPKE enc key');
  }
  const kemContext = concatBytes(enc, pkR);
  const eaePrk = hpkeLabeledExtract(EMPTY_BYTES, KEM_SUITE_ID, 'eae_prk', dh);
  dh.fill(0);
  const sharedSecret = hpkeLabeledExpand(eaePrk, KEM_SUITE_ID, 'shared_secret', kemContext, 32);
  eaePrk.fill(0);
  return sharedSecret;
}

function hpkeKeyScheduleBase(
  sharedSecret: Uint8Array,
  info: Uint8Array,
): { key: Uint8Array; baseNonce: Uint8Array } {
  const pskIdHash = hpkeLabeledExtract(EMPTY_BYTES, HPKE_SUITE_ID, 'psk_id_hash', EMPTY_BYTES);
  const infoHash = hpkeLabeledExtract(EMPTY_BYTES, HPKE_SUITE_ID, 'info_hash', info);
  const ksContext = concatBytes(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = hpkeLabeledExtract(sharedSecret, HPKE_SUITE_ID, 'secret', EMPTY_BYTES);
  const key = hpkeLabeledExpand(secret, HPKE_SUITE_ID, 'key', ksContext, 16);
  const baseNonce = hpkeLabeledExpand(secret, HPKE_SUITE_ID, 'base_nonce', ksContext, 12);
  secret.fill(0);
  return { key, baseNonce };
}

export async function hpkeSealBase(
  recipientPub: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Promise<{ enc: Uint8Array; ciphertext: Uint8Array }> {
  const { sharedSecret, enc } = hpkeEncap(recipientPub);
  const { key, baseNonce } = hpkeKeyScheduleBase(sharedSecret, info);
  sharedSecret.fill(0);
  try {
    const aesKey = await crypto.subtle.importKey('raw', bs(key), 'AES-GCM', false, ['encrypt']);
    const ctBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: bs(baseNonce), additionalData: bs(aad), tagLength: 128 },
      aesKey,
      bs(plaintext),
    );
    return { enc, ciphertext: new Uint8Array(ctBuf) };
  } finally {
    key.fill(0);
    baseNonce.fill(0);
  }
}

export async function hpkeOpenBase(
  enc: Uint8Array,
  recipientPriv: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const sharedSecret = hpkeDecap(enc, recipientPriv);
  const { key, baseNonce } = hpkeKeyScheduleBase(sharedSecret, info);
  sharedSecret.fill(0);
  try {
    const aesKey = await crypto.subtle.importKey('raw', bs(key), 'AES-GCM', false, ['decrypt']);
    const ptBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bs(baseNonce), additionalData: bs(aad), tagLength: 128 },
      aesKey,
      bs(ciphertext),
    );
    return new Uint8Array(ptBuf);
  } finally {
    key.fill(0);
    baseNonce.fill(0);
  }
}

/* --------------------------------------------------------------------------
   RFC 9420 Appendix C Left-Balanced Binary RatchetTree & §4.1.1 Resolution
   -------------------------------------------------------------------------- */

export function treeNodeWidth(leafCount: number): number {
  return leafCount <= 0 ? 0 : 2 * (leafCount - 1) + 1;
}

export function treeLevel(nodeIndex: number): number {
  if ((nodeIndex & 1) === 0) return 0;
  let k = 0;
  while (((nodeIndex >>> k) & 1) === 1) k++;
  return k;
}

function floorLog2(x: number): number {
  if (x <= 0) return 0;
  let k = 0;
  while ((x >>> k) > 0) k++;
  return k - 1;
}

export function treeRoot(leafCount: number): number {
  if (leafCount <= 0) throw new Error('RatchetTree must have at least 1 leaf');
  const w = treeNodeWidth(leafCount);
  return (1 << floorLog2(w)) - 1;
}

export function treeLeft(nodeIndex: number): number {
  const k = treeLevel(nodeIndex);
  if (k === 0) throw new Error('Leaf node has no children');
  return nodeIndex ^ (0x01 << (k - 1));
}

export function treeRight(nodeIndex: number, leafCount: number): number {
  const k = treeLevel(nodeIndex);
  if (k === 0) throw new Error('Leaf node has no children');
  let r = nodeIndex ^ (0x03 << (k - 1));
  const w = treeNodeWidth(leafCount);
  while (r >= w) r = treeLeft(r);
  return r;
}

function parentStep(nodeIndex: number): number {
  const k = treeLevel(nodeIndex);
  const b = (nodeIndex >>> (k + 1)) & 1;
  return (nodeIndex | (1 << k)) ^ (b << (k + 1));
}

export function treeParent(nodeIndex: number, leafCount: number): number {
  const root = treeRoot(leafCount);
  if (nodeIndex === root) throw new Error('Root node has no parent');
  const w = treeNodeWidth(leafCount);
  let p = parentStep(nodeIndex);
  while (p >= w) p = parentStep(p);
  return p;
}

export function treeSibling(nodeIndex: number, leafCount: number): number {
  const p = treeParent(nodeIndex, leafCount);
  return nodeIndex < p ? treeRight(p, leafCount) : treeLeft(p);
}

/** Direct path of `leafIndex` (excluding `2 * leafIndex`, including `treeRoot(leafCount)`). */
export function treeDirectPath(leafIndex: number, leafCount: number): number[] {
  if (leafCount <= 1) return [];
  const root = treeRoot(leafCount);
  let cur = 2 * leafIndex;
  const out: number[] = [];
  while (cur !== root) {
    cur = treeParent(cur, leafCount);
    out.push(cur);
  }
  return out;
}

/** Co-path of `leafIndex`: sibling of `2 * leafIndex` and of each direct-path node below root. */
export function treeCopath(leafIndex: number, leafCount: number): number[] {
  if (leafCount <= 1) return [];
  const root = treeRoot(leafCount);
  let cur = 2 * leafIndex;
  const out: number[] = [];
  while (cur !== root) {
    out.push(treeSibling(cur, leafCount));
    cur = treeParent(cur, leafCount);
  }
  return out;
}

/**
 * RFC 9420 §4.1.1 Tree Resolution:
 * - Blank leaf -> `[]`
 * - Populated leaf `x` -> `[x]`
 * - Blank parent `x` -> `resolve(left(x)) ++ resolve(right(x))`
 * - Populated parent `x` -> `[x] ++ unmergedLeaves.map(l => 2 * l)`
 */
export function resolveTreeNode(
  nodes: readonly TreeKemRatchetNode[],
  leafCount: number,
  nodeIndex: number,
): number[] {
  const node = nodes[nodeIndex] ?? null;
  if ((nodeIndex & 1) === 0) {
    return node && node.kind === 'leaf' ? [nodeIndex] : [];
  }
  if (!node || node.kind !== 'parent') {
    return [
      ...resolveTreeNode(nodes, leafCount, treeLeft(nodeIndex)),
      ...resolveTreeNode(nodes, leafCount, treeRight(nodeIndex, leafCount)),
    ];
  }
  const out = [nodeIndex];
  for (const unmergedLeaf of node.unmergedLeaves) {
    const leafNodeIdx = 2 * unmergedLeaf;
    const leafNode = nodes[leafNodeIdx];
    if (leafNode && leafNode.kind === 'leaf') {
      out.push(leafNodeIdx);
    }
  }
  return out;
}

function cloneRatchetNodes(nodes: readonly TreeKemRatchetNode[]): TreeKemRatchetNode[] {
  return nodes.map((n) => {
    if (!n) return null;
    if (n.kind === 'leaf') return { ...n };
    return { ...n, unmergedLeaves: [...n.unmergedLeaves] };
  });
}

function ensureTreeCapacity(nodes: TreeKemRatchetNode[], leafCount: number): void {
  const targetWidth = treeNodeWidth(leafCount);
  while (nodes.length < targetWidth) {
    nodes.push(null);
  }
}

/**
 * RFC 9420 §12.1.3 Remove blanking:
 * Blanks the evicted leaf `2 * removedLeaf` AND every ancestor on `directPath(removedLeaf)`,
 * and scrubs `removedLeaf` from any remaining `unmergedLeaves` lists.
 */
function blankLeafAndDirectPath(
  nodes: TreeKemRatchetNode[],
  leafCount: number,
  removedLeaf: number,
): void {
  nodes[2 * removedLeaf] = null;
  for (const ancestor of treeDirectPath(removedLeaf, leafCount)) {
    nodes[ancestor] = null;
  }
  for (const node of nodes) {
    if (node && node.kind === 'parent' && node.unmergedLeaves.length > 0) {
      node.unmergedLeaves = node.unmergedLeaves.filter((l) => l !== removedLeaf);
    }
  }
}

/* --------------------------------------------------------------------------
   RFC 9420 §8 Key Schedule (`MLS 1.0 ` ExpandWithLabel / DeriveSecret)
   -------------------------------------------------------------------------- */

function mlsExpandWithLabel(
  secretPrk: Uint8Array,
  label: string,
  context: Uint8Array,
  len: number,
): Uint8Array {
  const fullLabel = utf8(`MLS 1.0 ${label}`);
  if (fullLabel.length > 255) throw new Error('MLS KDF label too long');
  const kdfLabel = concatBytes(
    be16(len),
    new Uint8Array([fullLabel.length]),
    fullLabel,
    be16(context.length),
    context,
  );
  return hkdfExpandSha256(secretPrk, kdfLabel, len);
}

function mlsDeriveSecret(secretPrk: Uint8Array, label: string): Uint8Array {
  return mlsExpandWithLabel(secretPrk, label, EMPTY_BYTES, 32);
}

function computeTreeHash(leafCount: number, nodes: readonly TreeKemRatchetNode[]): Uint8Array {
  const parts: Uint8Array[] = [utf8('NT98-TREEKEM-RATCHET-TREE-V1'), be32(leafCount)];
  const width = treeNodeWidth(leafCount);
  for (let idx = 0; idx < width; idx++) {
    const n = nodes[idx] ?? null;
    parts.push(be32(idx));
    if (!n) {
      parts.push(new Uint8Array([0x00]));
    } else if (n.kind === 'leaf') {
      const hBytes = utf8(n.handle);
      parts.push(
        new Uint8Array([0x01]),
        be32(n.leafIndex),
        be16(hBytes.length),
        hBytes,
        fromHex(n.ed25519PubHex),
        b64urlDecode(n.hpkePubB64Url),
      );
    } else {
      parts.push(
        new Uint8Array([0x02]),
        b64urlDecode(n.hpkePubB64Url),
        be32(n.unmergedLeaves.length),
        ...n.unmergedLeaves.map((l) => be32(l)),
      );
    }
  }
  return sha256(concatBytes(...parts));
}

function encodeGroupContextBytes(
  groupId: string,
  epoch: number,
  treeHash: Uint8Array,
  confirmedTranscriptHash: Uint8Array,
): Uint8Array {
  const gidBytes = utf8(groupId);
  return concatBytes(
    utf8('NT98-TREEKEM-GROUP-CONTEXT-V1'),
    be16(0x0001), // MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519
    be16(gidBytes.length),
    gidBytes,
    be64(epoch),
    treeHash,
    confirmedTranscriptHash,
  );
}

function encodeCanonicalProposalsDigest(proposals: readonly TreeKemProposal[]): Uint8Array {
  const parts: Uint8Array[] = [utf8('NT98-TREEKEM-PROPOSALS-V1'), be32(proposals.length)];
  for (const p of proposals) {
    if (p.kind === 'update') {
      parts.push(new Uint8Array([0x01]));
    } else if (p.kind === 'remove') {
      const hBytes = utf8(sanitizeHandle(p.removedHandle));
      parts.push(
        new Uint8Array([0x02]),
        be32(p.removedLeafIndex ?? 0xffffffff),
        be16(hBytes.length),
        hBytes,
      );
    } else {
      const kp = p.keyPackage;
      parts.push(
        new Uint8Array([0x03]),
        be32(p.leafIndex ?? 0xffffffff),
        buildKeyPackageTranscript(kp),
        fromHex(kp.sigHex),
      );
    }
  }
  return sha256(concatBytes(...parts));
}

function computeConfirmedTranscriptHash(
  prevConfirmedTranscriptHash: Uint8Array,
  groupId: string,
  targetEpoch: number,
  committerLeafIndex: number,
  proposals: readonly TreeKemProposal[],
  newCommitterLeafHpkePubB64Url: string,
  updatePathPubs: ReadonlyArray<{ parentNodeIndex: number; hpkePubB64Url: string }>,
): Uint8Array {
  const gidBytes = utf8(groupId);
  const pathParts: Uint8Array[] = [be32(updatePathPubs.length)];
  for (const u of updatePathPubs) {
    pathParts.push(be32(u.parentNodeIndex), b64urlDecode(u.hpkePubB64Url));
  }
  return sha256(
    concatBytes(
      utf8('NT98-TREEKEM-TRANSCRIPT-V1'),
      prevConfirmedTranscriptHash,
      be16(gidBytes.length),
      gidBytes,
      be64(targetEpoch),
      be32(committerLeafIndex),
      encodeCanonicalProposalsDigest(proposals),
      b64urlDecode(newCommitterLeafHpkePubB64Url),
      ...pathParts,
    ),
  );
}

interface DerivedEpochSecrets {
  joinerSecret: Uint8Array;
  epochRootSecret: Uint8Array;
  confirmationKey: Uint8Array;
  nextInitSecret: Uint8Array;
  confirmationTag: Uint8Array;
}

function deriveEpochFromJoinerSecret(
  joinerSecret: Uint8Array,
  groupContextHash: Uint8Array,
  confirmedTranscriptHash: Uint8Array,
): DerivedEpochSecrets {
  const epochSecret = mlsExpandWithLabel(joinerSecret, 'epoch', groupContextHash, 32);
  const epochRootSecret = mlsDeriveSecret(epochSecret, 'exporter');
  const confirmationKey = mlsDeriveSecret(epochSecret, 'confirm');
  const nextInitSecret = mlsDeriveSecret(epochSecret, 'init');
  epochSecret.fill(0);
  const confirmationTag = hmacSha256(confirmationKey, confirmedTranscriptHash);
  return {
    joinerSecret,
    epochRootSecret,
    confirmationKey,
    nextInitSecret,
    confirmationTag,
  };
}

function deriveEpochSchedule(
  prevInitSecret: Uint8Array,
  commitSecret: Uint8Array,
  groupContextHash: Uint8Array,
  confirmedTranscriptHash: Uint8Array,
): DerivedEpochSecrets {
  const joinerSecret = hkdfExtractSha256(prevInitSecret, commitSecret);
  return deriveEpochFromJoinerSecret(joinerSecret, groupContextHash, confirmedTranscriptHash);
}

/* --------------------------------------------------------------------------
   Transcript Builders for Ed25519 Signatures & HPKE Domain Separation
   -------------------------------------------------------------------------- */

function buildKeyPackageTranscript(
  kp: Pick<
    TreeKemKeyPackage,
    'version' | 'handle' | 'ed25519PubHex' | 'initHpkePubB64Url' | 'leafHpkePubB64Url' | 'issuedAtMs'
  >,
): Uint8Array {
  const cleanHandle = sanitizeHandle(kp.handle);
  const cleanPub = String(kp.ed25519PubHex ?? '').trim().toLowerCase();
  return utf8(
    `nt98-treekem-kp-v1|${cleanHandle}|${cleanPub}|${kp.initHpkePubB64Url}|${kp.leafHpkePubB64Url}|${Number(kp.issuedAtMs) || 0}`,
  );
}

function buildUpdatePathHpkeInfo(groupContextBytes: Uint8Array): Uint8Array {
  return concatBytes(utf8('MLS 1.0 UpdatePathNode'), groupContextBytes);
}

function buildUpdatePathHpkeAad(
  groupId: string,
  targetEpoch: number,
  parentNodeIndex: number,
  targetNodeIndex: number,
): Uint8Array {
  const gid = utf8(groupId);
  return concatBytes(
    utf8('nt98-treekem-upn-v1'),
    be16(gid.length),
    gid,
    be64(targetEpoch),
    be32(parentNodeIndex),
    be32(targetNodeIndex),
  );
}

function buildCommitSignatureTranscript(
  bundle: Omit<TreeKemCommitBundle, 'sigHex'>,
): Uint8Array {
  const upDigestParts: Uint8Array[] = [be32(bundle.updatePath.length)];
  for (const node of bundle.updatePath) {
    upDigestParts.push(
      be32(node.parentNodeIndex),
      be32(node.copathNodeIndex),
      b64urlDecode(node.hpkePubB64Url),
      be32(node.encryptedPathSecrets.length),
    );
    for (const ct of node.encryptedPathSecrets) {
      upDigestParts.push(
        be32(ct.targetNodeIndex),
        b64urlDecode(ct.hpkeEncB64Url),
        b64urlDecode(ct.ciphertextB64Url),
      );
    }
  }
  const upHash = sha256(concatBytes(...upDigestParts));
  return concatBytes(
    utf8('nt98-treekem-commit-sig-v1|'),
    utf8(bundle.groupId),
    be64(bundle.prevEpoch),
    be64(bundle.epoch),
    be32(bundle.committerLeafIndex),
    utf8(sanitizeHandle(bundle.committerHandle)),
    fromHex(bundle.committerEd25519PubHex),
    encodeCanonicalProposalsDigest(bundle.proposals),
    b64urlDecode(bundle.newCommitterLeafHpkePubB64Url),
    upHash,
    be32(bundle.leafCount),
    fromHex(bundle.treeHashHex),
    fromHex(bundle.confirmedTranscriptHashHex),
    fromHex(bundle.groupContextHashHex),
    fromHex(bundle.confirmationTagHex),
    be64(bundle.issuedAtMs),
  );
}

function buildWelcomeHpkeInfo(groupId: string, epoch: number, recipientLeafIndex: number): Uint8Array {
  return concatBytes(
    utf8('MLS 1.0 Welcome'),
    utf8(groupId),
    be64(epoch),
    be32(recipientLeafIndex),
  );
}

function buildWelcomeHpkeAad(
  groupId: string,
  epoch: number,
  recipientLeafIndex: number,
  treeHashHex: string,
  groupContextHashHex: string,
): Uint8Array {
  return concatBytes(
    utf8('nt98-treekem-welcome-aad-v1'),
    utf8(groupId),
    be64(epoch),
    be32(recipientLeafIndex),
    fromHex(treeHashHex),
    fromHex(groupContextHashHex),
  );
}

function buildWelcomeSignatureTranscript(
  welcome: Omit<TreeKemWelcomeBundle, 'sigHex'>,
): Uint8Array {
  return concatBytes(
    utf8('nt98-treekem-welcome-sig-v1|'),
    utf8(welcome.groupId),
    be64(welcome.epoch),
    utf8(sanitizeHandle(welcome.recipientHandle)),
    be32(welcome.recipientLeafIndex),
    fromHex(welcome.recipientEd25519PubHex),
    b64urlDecode(welcome.recipientInitHpkePubB64Url),
    be32(welcome.committerLeafIndex),
    utf8(sanitizeHandle(welcome.committerHandle)),
    fromHex(welcome.committerEd25519PubHex),
    b64urlDecode(welcome.hpkeEncB64Url),
    b64urlDecode(welcome.encryptedGroupSecretsB64Url),
    be32(welcome.leafCount),
    fromHex(welcome.treeHashHex),
    fromHex(welcome.confirmedTranscriptHashHex),
    fromHex(welcome.groupContextHashHex),
    fromHex(welcome.confirmationTagHex),
    be64(welcome.issuedAtMs),
  );
}

/* --------------------------------------------------------------------------
   Public Contract B Functions
   -------------------------------------------------------------------------- */

/**
 * Generates signed RFC 9420 `KeyPackage` (`init_key` + `leaf_node.encryption_key` + Ed25519 signature)
 * and matching local HPKE private key material.
 */
export async function generateTreeKemKeyMaterial(identity: {
  handle: string;
  ed25519PubHex: string;
  ed25519Sign: (msg: Uint8Array) => Promise<string>;
  seedBytes?: Uint8Array;
}): Promise<{ keyPackage: TreeKemKeyPackage; keyMaterial: TreeKemLocalKeyMaterial }> {
  const cleanHandle = sanitizeHandle(identity.handle);
  if (!cleanHandle) {
    throw new Error('TreeKEM identity handle cannot be empty');
  }
  const cleanEdPub = String(identity.ed25519PubHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanEdPub)) {
    throw new Error('TreeKEM ed25519PubHex must be 64 hex chars (32 bytes)');
  }

  let initIkm: Uint8Array;
  let leafIkm: Uint8Array;
  if (identity.seedBytes && identity.seedBytes.length > 0) {
    const salt = utf8('nt98-treekem-km-seed-v1');
    initIkm = hkdfSha256(identity.seedBytes, salt, utf8(`init|${cleanHandle}|${cleanEdPub}`), 32);
    leafIkm = hkdfSha256(identity.seedBytes, salt, utf8(`leaf|${cleanHandle}|${cleanEdPub}`), 32);
  } else {
    initIkm = csprngBytes(32);
    leafIkm = csprngBytes(32);
  }

  const initPair = hpkeDeriveKeyPair(initIkm);
  const leafPair = hpkeDeriveKeyPair(leafIkm);
  initIkm.fill(0);
  leafIkm.fill(0);

  const initHpkePubB64Url = b64urlEncode(initPair.pub);
  const initHpkePrivB64Url = b64urlEncode(initPair.priv);
  const leafHpkePubB64Url = b64urlEncode(leafPair.pub);
  const leafHpkePrivB64Url = b64urlEncode(leafPair.priv);
  initPair.priv.fill(0);
  leafPair.priv.fill(0);

  if (initHpkePubB64Url === leafHpkePubB64Url) {
    throw new Error('RFC 9420 §10.1 violation: init_key and leaf encryption_key must be distinct');
  }

  const issuedAtMs = Date.now();
  const unsignedKp = {
    version: 'nt98-treekem-kp-v1' as const,
    handle: cleanHandle,
    ed25519PubHex: cleanEdPub,
    initHpkePubB64Url,
    leafHpkePubB64Url,
    issuedAtMs,
  };
  const rawSigHex = await identity.ed25519Sign(buildKeyPackageTranscript(unsignedKp));
  const sigHex = String(rawSigHex ?? '').trim().replace(/^0x/i, '').toLowerCase();

  const keyPackage: TreeKemKeyPackage = {
    ...unsignedKp,
    sigHex,
  };
  const valid = await verifyTreeKemKeyPackage(keyPackage);
  if (!valid) {
    throw new Error('Generated TreeKemKeyPackage failed Ed25519 self-verification');
  }

  const keyMaterial: TreeKemLocalKeyMaterial = {
    handle: cleanHandle,
    ed25519PubHex: cleanEdPub,
    initHpkePubB64Url,
    initHpkePrivB64Url,
    leafHpkePubB64Url,
    leafHpkePrivB64Url,
    issuedAtMs,
  };

  return { keyPackage, keyMaterial };
}

/**
 * Verifies a `TreeKemKeyPackage`'s schema, distinct non-zero X25519 HPKE public keys
 * (RFC 9420 §10.1), and Ed25519 identity signature.
 */
export async function verifyTreeKemKeyPackage(kp: TreeKemKeyPackage): Promise<boolean> {
  try {
    if (!kp || kp.version !== 'nt98-treekem-kp-v1') return false;
    const cleanHandle = sanitizeHandle(kp.handle);
    if (!cleanHandle || cleanHandle !== kp.handle) {
      // Allow case/whitespace only if canonical transcript still matches kp.handle sanitized:
      if (!cleanHandle) return false;
    }
    const cleanEd = String(kp.ed25519PubHex ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanEd)) return false;
    if (!Number.isFinite(kp.issuedAtMs) || kp.issuedAtMs < 0) return false;

    const initPub = b64urlDecode(kp.initHpkePubB64Url);
    const leafPub = b64urlDecode(kp.leafHpkePubB64Url);
    if (initPub.length !== 32 || leafPub.length !== 32) return false;
    if (isAllZero(initPub) || isAllZero(leafPub)) return false;
    if (constantTimeEqual(initPub, leafPub)) return false;

    return await verifyEd25519Hex(cleanEd, buildKeyPackageTranscript(kp), kp.sigHex);
  } catch {
    return false;
  }
}

/**
 * Initializes a new 1-member RFC 9420 TreeKEM group at `epoch = 1` with `creatorKp` at leaf `0`.
 */
export async function initTreeKemGroup(
  groupId: string,
  creatorKp: TreeKemKeyPackage,
  creatorKm: TreeKemLocalKeyMaterial,
  initialBootstrapSecret?: Uint8Array,
): Promise<{ session: TreeKemGroupSession; epochRootSecret: Uint8Array }> {
  const cleanGroupId = String(groupId ?? '').trim();
  if (!cleanGroupId) {
    throw new Error('TreeKEM groupId cannot be empty');
  }
  if (!(await verifyTreeKemKeyPackage(creatorKp))) {
    throw new Error('Invalid creator TreeKemKeyPackage signature or HPKE keys');
  }
  const cleanHandle = sanitizeHandle(creatorKp.handle);
  const cleanEdPub = creatorKp.ed25519PubHex.trim().toLowerCase();

  const leafPrivBytes = b64urlDecode(creatorKm.leafHpkePrivB64Url);
  const derivedLeafPub = b64urlEncode(x25519PublicFromPrivate(leafPrivBytes));
  leafPrivBytes.fill(0);
  if (derivedLeafPub !== creatorKp.leafHpkePubB64Url) {
    throw new Error('Creator keyMaterial leafHpkePriv does not match creatorKp.leafHpkePub');
  }

  const nodes: TreeKemRatchetNode[] = [
    {
      kind: 'leaf',
      leafIndex: 0,
      handle: cleanHandle,
      ed25519PubHex: cleanEdPub,
      hpkePubB64Url: creatorKp.leafHpkePubB64Url,
      kpSigHex: creatorKp.sigHex.toLowerCase(),
    },
  ];

  const epoch = 1;
  const leafCount = 1;
  const treeHash = computeTreeHash(leafCount, nodes);
  const confirmedTranscriptHash = sha256(
    concatBytes(utf8('NT98-TREEKEM-GENESIS-V1|'), utf8(cleanGroupId), be64(epoch), treeHash),
  );
  const groupContextBytes = encodeGroupContextBytes(
    cleanGroupId,
    epoch,
    treeHash,
    confirmedTranscriptHash,
  );
  const groupContextHash = sha256(groupContextBytes);

  let genesisInit: Uint8Array;
  let genesisCommit: Uint8Array;
  if (initialBootstrapSecret && initialBootstrapSecret.length > 0) {
    genesisInit = hkdfSha256(
      initialBootstrapSecret,
      utf8('nt98-treekem-bootstrap-init-v1'),
      utf8(cleanGroupId),
      32,
    );
    genesisCommit = hkdfSha256(
      initialBootstrapSecret,
      utf8('nt98-treekem-bootstrap-commit-v1'),
      utf8(cleanGroupId),
      32,
    );
  } else {
    genesisInit = csprngBytes(32);
    genesisCommit = csprngBytes(32);
  }

  const derived = deriveEpochSchedule(
    genesisInit,
    genesisCommit,
    groupContextHash,
    confirmedTranscriptHash,
  );
  genesisInit.fill(0);
  genesisCommit.fill(0);
  derived.joinerSecret.fill(0);
  derived.confirmationKey.fill(0);

  const session: TreeKemGroupSession = {
    version: 'nt98-treekem-session-v1',
    groupId: cleanGroupId,
    epoch,
    localLeafIndex: 0,
    localHandle: cleanHandle,
    localEd25519PubHex: cleanEdPub,
    removed: false,
    leafCount,
    nodes,
    treeHashHex: toHex(treeHash),
    confirmedTranscriptHashHex: toHex(confirmedTranscriptHash),
    groupContextHashHex: toHex(groupContextHash),
    epochRootSecretB64Url: b64urlEncode(derived.epochRootSecret),
    initSecretB64Url: b64urlEncode(derived.nextInitSecret),
    localNodePrivByIndex: {
      '0': creatorKm.leafHpkePrivB64Url,
    },
  };
  derived.nextInitSecret.fill(0);

  return {
    session,
    epochRootSecret: new Uint8Array(derived.epochRootSecret),
  };
}

interface AddedMemberAssignment {
  leafIndex: number;
  keyPackage: TreeKemKeyPackage;
}

async function applyProposalsToTree(
  baseNodes: readonly TreeKemRatchetNode[],
  baseLeafCount: number,
  committerLeafIndex: number,
  proposals: readonly TreeKemProposal[],
): Promise<{
  nodes: TreeKemRatchetNode[];
  leafCount: number;
  normalizedProposals: TreeKemProposal[];
  addedMembers: AddedMemberAssignment[];
  removedLeafIndices: Set<number>;
}> {
  const nodes = cloneRatchetNodes(baseNodes);
  let leafCount = baseLeafCount;
  ensureTreeCapacity(nodes, leafCount);

  const normalizedProposals: TreeKemProposal[] = [];
  const addedMembers: AddedMemberAssignment[] = [];
  const removedLeafIndices = new Set<number>();

  // RFC 9420 §12.4.2 canonical ordering: Update -> Remove -> Add
  const updates = proposals.filter((p): p is { kind: 'update' } => p.kind === 'update');
  const removes = proposals.filter(
    (p): p is { kind: 'remove'; removedLeafIndex?: number; removedHandle: string } =>
      p.kind === 'remove',
  );
  const adds = proposals.filter(
    (p): p is { kind: 'add'; leafIndex?: number; keyPackage: TreeKemKeyPackage } =>
      p.kind === 'add',
  );

  for (const u of updates) {
    normalizedProposals.push({ kind: u.kind });
  }

  for (const rem of removes) {
    const cleanTargetHandle = sanitizeHandle(rem.removedHandle);
    let targetLeaf = -1;
    if (typeof rem.removedLeafIndex === 'number' && Number.isInteger(rem.removedLeafIndex)) {
      if (rem.removedLeafIndex < 0 || rem.removedLeafIndex >= leafCount) {
        throw new Error(`Remove proposal leafIndex ${rem.removedLeafIndex} out of bounds`);
      }
      const existing = nodes[2 * rem.removedLeafIndex];
      if (!existing || existing.kind !== 'leaf') {
        throw new Error(`Remove proposal target leaf ${rem.removedLeafIndex} is already blank`);
      }
      if (cleanTargetHandle && sanitizeHandle(existing.handle) !== cleanTargetHandle) {
        throw new Error(
          `Remove proposal handle mismatch at leaf ${rem.removedLeafIndex}: expected ${existing.handle}, got ${cleanTargetHandle}`,
        );
      }
      targetLeaf = rem.removedLeafIndex;
    } else {
      if (!cleanTargetHandle) {
        throw new Error('Remove proposal requires removedHandle or removedLeafIndex');
      }
      for (let l = 0; l < leafCount; l++) {
        const candidate = nodes[2 * l];
        if (candidate && candidate.kind === 'leaf' && sanitizeHandle(candidate.handle) === cleanTargetHandle) {
          targetLeaf = l;
          break;
        }
      }
      if (targetLeaf < 0) {
        throw new Error(`Remove proposal target handle "${cleanTargetHandle}" is not an active member`);
      }
    }

    if (targetLeaf === committerLeafIndex) {
      throw new Error('RFC 9420 §12.2: committer cannot commit a Remove proposal targeting themselves');
    }

    const evictedNode = nodes[2 * targetLeaf];
    const evictedHandle =
      evictedNode && evictedNode.kind === 'leaf' ? evictedNode.handle : cleanTargetHandle;

    blankLeafAndDirectPath(nodes, leafCount, targetLeaf);
    removedLeafIndices.add(targetLeaf);
    normalizedProposals.push({
      kind: 'remove',
      removedLeafIndex: targetLeaf,
      removedHandle: evictedHandle,
    });
  }

  for (const add of adds) {
    const kp = add.keyPackage;
    if (!(await verifyTreeKemKeyPackage(kp))) {
      throw new Error(`Add proposal KeyPackage verification failed for handle "${kp?.handle ?? ''}"`);
    }
    const cleanAddHandle = sanitizeHandle(kp.handle);
    const cleanAddEd = kp.ed25519PubHex.trim().toLowerCase();

    // If an active non-committer leaf already holds this handle (stale session re-join),
    // blank the stale leaf + its direct path so old keys are forward-excluded.
    for (let l = 0; l < leafCount; l++) {
      const existing = nodes[2 * l];
      if (existing && existing.kind === 'leaf' && sanitizeHandle(existing.handle) === cleanAddHandle) {
        if (l === committerLeafIndex) {
          throw new Error('Committer cannot Add their own active handle; use an update commit');
        }
        blankLeafAndDirectPath(nodes, leafCount, l);
        removedLeafIndices.add(l);
      }
    }

    let assignedLeaf = -1;
    if (typeof add.leafIndex === 'number' && Number.isInteger(add.leafIndex) && add.leafIndex >= 0) {
      if (add.leafIndex >= leafCount) {
        leafCount = add.leafIndex + 1;
        ensureTreeCapacity(nodes, leafCount);
      }
      if (nodes[2 * add.leafIndex] !== null) {
        throw new Error(`Add proposal requested non-blank leafIndex ${add.leafIndex}`);
      }
      assignedLeaf = add.leafIndex;
    } else {
      for (let l = 0; l < leafCount; l++) {
        if (nodes[2 * l] === null) {
          assignedLeaf = l;
          break;
        }
      }
      if (assignedLeaf < 0) {
        assignedLeaf = leafCount;
        leafCount += 1;
        ensureTreeCapacity(nodes, leafCount);
      }
    }

    const normalizedKp: TreeKemKeyPackage = {
      ...kp,
      handle: cleanAddHandle,
      ed25519PubHex: cleanAddEd,
      sigHex: kp.sigHex.trim().replace(/^0x/i, '').toLowerCase(),
    };

    nodes[2 * assignedLeaf] = {
      kind: 'leaf',
      leafIndex: assignedLeaf,
      handle: cleanAddHandle,
      ed25519PubHex: cleanAddEd,
      hpkePubB64Url: normalizedKp.leafHpkePubB64Url,
      kpSigHex: normalizedKp.sigHex,
    };

    // RFC 9420 §12.1.1: record `assignedLeaf` in `unmergedLeaves` of every populated ancestor.
    for (const ancestor of treeDirectPath(assignedLeaf, leafCount)) {
      const parentNode = nodes[ancestor];
      if (parentNode && parentNode.kind === 'parent') {
        if (!parentNode.unmergedLeaves.includes(assignedLeaf)) {
          parentNode.unmergedLeaves.push(assignedLeaf);
          parentNode.unmergedLeaves.sort((a, b) => a - b);
        }
      }
    }

    addedMembers.push({ leafIndex: assignedLeaf, keyPackage: normalizedKp });
    normalizedProposals.push({
      kind: 'add',
      leafIndex: assignedLeaf,
      keyPackage: normalizedKp,
    });
  }

  return {
    nodes,
    leafCount,
    normalizedProposals,
    addedMembers,
    removedLeafIndices,
  };
}

/**
 * Creates a signed RFC 9420 `Commit` (`E -> E + 1`) applying `proposals` (`add` / `remove` / `update`),
 * rotating the committer's leaf HPKE keypair, encrypting fresh CSPRNG `path_secret`s ONLY to the
 * co-path resolution (cryptographically excluding any removed leaves), and producing `Welcome`
 * bundles for newly added members.
 *
 * Does NOT mutate `session` or `committerKm` in-place so `409 CAS_EPOCH_CONFLICT` rebases cleanly.
 */
export async function createTreeKemCommit(
  session: TreeKemGroupSession,
  proposals: TreeKemProposal[],
  committerKm: TreeKemLocalKeyMaterial,
  committerSign: (msg: Uint8Array) => Promise<string>,
): Promise<{
  nextSession: TreeKemGroupSession;
  commit: TreeKemCommitBundle;
  welcomes: TreeKemWelcomeBundle[];
  epochRootSecret: Uint8Array;
}> {
  if (!session || session.version !== 'nt98-treekem-session-v1') {
    throw new Error('Invalid TreeKemGroupSession');
  }
  if (session.removed || session.localLeafIndex < 0) {
    throw new Error('Removed member cannot create a TreeKEM Commit');
  }
  const committerLeafIndex = session.localLeafIndex;
  const committerNode = session.nodes[2 * committerLeafIndex];
  if (!committerNode || committerNode.kind !== 'leaf') {
    throw new Error('Committer leaf is not active in RatchetTree');
  }
  const cleanKmEd = String(committerKm.ed25519PubHex ?? '').trim().toLowerCase();
  if (cleanKmEd !== committerNode.ed25519PubHex) {
    throw new Error('Committer keyMaterial Ed25519 key does not match RatchetTree leaf');
  }

  // 1. Apply proposals (Update -> Remove -> Add) onto a cloned RatchetTree.
  const {
    nodes: postProposalNodes,
    leafCount,
    normalizedProposals,
    addedMembers,
  } = await applyProposalsToTree(
    session.nodes,
    session.leafCount,
    committerLeafIndex,
    proposals,
  );

  // 2. Rotate committer's leaf HPKE keypair (PCS) & blank committer's direct path.
  const freshLeafPair = hpkeDeriveKeyPair(csprngBytes(32));
  const newCommitterLeafHpkePubB64Url = b64urlEncode(freshLeafPair.pub);
  const newCommitterLeafHpkePrivB64Url = b64urlEncode(freshLeafPair.priv);
  freshLeafPair.priv.fill(0);

  postProposalNodes[2 * committerLeafIndex] = {
    ...committerNode,
    hpkePubB64Url: newCommitterLeafHpkePubB64Url,
  };

  const dPath = treeDirectPath(committerLeafIndex, leafCount);
  const cPath = treeCopath(committerLeafIndex, leafCount);
  for (const pIdx of dPath) {
    postProposalNodes[pIdx] = null;
  }

  // Keep a snapshot of the pre-UpdatePath tree for co-path resolution lookups.
  const resolutionTree = cloneRatchetNodes(postProposalNodes);

  // 3. Generate fresh CSPRNG direct-path secrets & node keypairs up to the root.
  const nextLocalPrivByIndex: Record<string, string> = {};
  nextLocalPrivByIndex[String(2 * committerLeafIndex)] = newCommitterLeafHpkePrivB64Url;

  const pathSecrets: Uint8Array[] = [];
  const updatePathPubs: Array<{ parentNodeIndex: number; copathNodeIndex: number; hpkePubB64Url: string }> = [];
  let commitSecret: Uint8Array;

  if (dPath.length === 0) {
    const soloSecret = csprngBytes(32);
    commitSecret = mlsDeriveSecret(soloSecret, 'path');
    soloSecret.fill(0);
  } else {
    let curPathSecret = csprngBytes(32);
    for (let i = 0; i < dPath.length; i++) {
      if (i > 0) {
        const nextPs = mlsDeriveSecret(curPathSecret, 'path');
        curPathSecret = nextPs;
      }
      pathSecrets.push(new Uint8Array(curPathSecret));
      const nodeSecret = mlsDeriveSecret(curPathSecret, 'node');
      const nodePair = hpkeDeriveKeyPair(nodeSecret);
      nodeSecret.fill(0);

      const pIdx = dPath[i];
      const pubB64 = b64urlEncode(nodePair.pub);
      const privB64 = b64urlEncode(nodePair.priv);
      nodePair.priv.fill(0);

      postProposalNodes[pIdx] = {
        kind: 'parent',
        nodeIndex: pIdx,
        hpkePubB64Url: pubB64,
        unmergedLeaves: [],
      };
      nextLocalPrivByIndex[String(pIdx)] = privB64;
      updatePathPubs.push({
        parentNodeIndex: pIdx,
        copathNodeIndex: cPath[i],
        hpkePubB64Url: pubB64,
      });
    }
    commitSecret = mlsDeriveSecret(pathSecrets[pathSecrets.length - 1], 'path');
  }

  // 4. Compute post-commit TreeHash, ConfirmedTranscriptHash, GroupContext & Key Schedule.
  const prevEpoch = session.epoch;
  const nextEpoch = prevEpoch + 1;
  const treeHash = computeTreeHash(leafCount, postProposalNodes);
  const confirmedTranscriptHash = computeConfirmedTranscriptHash(
    fromHex(session.confirmedTranscriptHashHex),
    session.groupId,
    nextEpoch,
    committerLeafIndex,
    normalizedProposals,
    newCommitterLeafHpkePubB64Url,
    updatePathPubs,
  );
  const groupContextBytes = encodeGroupContextBytes(
    session.groupId,
    nextEpoch,
    treeHash,
    confirmedTranscriptHash,
  );
  const groupContextHash = sha256(groupContextBytes);

  const prevInitSecret = b64urlDecode(session.initSecretB64Url);
  const derived = deriveEpochSchedule(
    prevInitSecret,
    commitSecret,
    groupContextHash,
    confirmedTranscriptHash,
  );
  prevInitSecret.fill(0);
  commitSecret.fill(0);

  // 5. HPKE-encrypt each `pathSecrets[i]` ONLY to `resolveTreeNode(resolutionTree, leafCount, cPath[i])`.
  //    Evicted leaves (& their old ancestors) were blanked in step 1, so they NEVER appear in resolution!
  //    Newly added leaves receive their secret via Welcome (step 6), so per RFC 9420 §12.4.2 we can
  //    exclude newly-added Welcome leaves from UpdatePath ciphertexts (or keep UpdatePath minimal!).
  //    Wait: excluding newly-added leaves from UpdatePath ciphertexts is RFC 9420 §7.4 `filtered` resolution,
  //    while existing unmerged leaves stay included! Let's check: newly added leaves only use Welcome, never
  //    applyTreeKemCommit for the commit that added them, so skipping `addedLeafNodeSet` saves wire bytes
  //    AND keeps Welcome single-use `init_key` separation clean!
  const addedLeafNodeIndices = new Set<number>(addedMembers.map((m) => 2 * m.leafIndex));
  const hpkeInfo = buildUpdatePathHpkeInfo(groupContextBytes);
  const updatePath: TreeKemUpdatePathNode[] = [];

  for (let i = 0; i < dPath.length; i++) {
    const pIdx = dPath[i];
    const cIdx = cPath[i];
    const resolvedTargets = resolveTreeNode(resolutionTree, leafCount, cIdx).filter(
      (targetIdx) => !addedLeafNodeIndices.has(targetIdx),
    );
    const encryptedPathSecrets: TreeKemEncryptedPathSecret[] = [];
    for (const targetIdx of resolvedTargets) {
      const targetNode = resolutionTree[targetIdx];
      if (!targetNode) continue;
      const targetPub = b64urlDecode(targetNode.hpkePubB64Url);
      const aad = buildUpdatePathHpkeAad(session.groupId, nextEpoch, pIdx, targetIdx);
      const sealed = await hpkeSealBase(targetPub, hpkeInfo, aad, pathSecrets[i]);
      encryptedPathSecrets.push({
        targetNodeIndex: targetIdx,
        hpkeEncB64Url: b64urlEncode(sealed.enc),
        ciphertextB64Url: b64urlEncode(sealed.ciphertext),
      });
    }
    updatePath.push({
      parentNodeIndex: pIdx,
      copathNodeIndex: cIdx,
      hpkePubB64Url: updatePathPubs[i].hpkePubB64Url,
      encryptedPathSecrets,
    });
  }

  const issuedAtMs = Date.now();
  const treeHashHex = toHex(treeHash);
  const confirmedTranscriptHashHex = toHex(confirmedTranscriptHash);
  const groupContextHashHex = toHex(groupContextHash);
  const confirmationTagHex = toHex(derived.confirmationTag);

  const unsignedCommit: Omit<TreeKemCommitBundle, 'sigHex'> = {
    version: 'nt98-treekem-commit-v1',
    groupId: session.groupId,
    prevEpoch,
    epoch: nextEpoch,
    committerLeafIndex,
    committerHandle: committerNode.handle,
    committerEd25519PubHex: committerNode.ed25519PubHex,
    proposals: normalizedProposals,
    newCommitterLeafHpkePubB64Url,
    updatePath,
    leafCount,
    treeHashHex,
    confirmedTranscriptHashHex,
    groupContextHashHex,
    confirmationTagHex,
    issuedAtMs,
  };
  const rawCommitSig = await committerSign(buildCommitSignatureTranscript(unsignedCommit));
  const commitSigHex = String(rawCommitSig ?? '').trim().replace(/^0x/i, '').toLowerCase();
  if (!(await verifyEd25519Hex(committerNode.ed25519PubHex, buildCommitSignatureTranscript(unsignedCommit), commitSigHex))) {
    throw new Error('Commit signature failed Ed25519 verification against committer identity');
  }
  const commit: TreeKemCommitBundle = {
    ...unsignedCommit,
    sigHex: commitSigHex,
  };

  // 6. Build signed HPKE-encrypted `TreeKemWelcomeBundle` for each newly added member.
  const welcomes: TreeKemWelcomeBundle[] = [];
  for (const added of addedMembers) {
    const addedDPathSet = new Set<number>(treeDirectPath(added.leafIndex, leafCount));
    let lcaStepIdx = -1;
    for (let i = 0; i < dPath.length; i++) {
      if (addedDPathSet.has(dPath[i])) {
        lcaStepIdx = i;
        break;
      }
    }
    const secretPayloadObj = {
      joinerSecretB64Url: b64urlEncode(derived.joinerSecret),
      lcaNodeIndex: lcaStepIdx >= 0 ? dPath[lcaStepIdx] : null,
      lcaPathSecretB64Url: lcaStepIdx >= 0 ? b64urlEncode(pathSecrets[lcaStepIdx]) : null,
    };
    const welcomeInfo = buildWelcomeHpkeInfo(session.groupId, nextEpoch, added.leafIndex);
    const welcomeAad = buildWelcomeHpkeAad(
      session.groupId,
      nextEpoch,
      added.leafIndex,
      treeHashHex,
      groupContextHashHex,
    );
    const recipientInitPub = b64urlDecode(added.keyPackage.initHpkePubB64Url);
    const sealedWelcome = await hpkeSealBase(
      recipientInitPub,
      welcomeInfo,
      welcomeAad,
      utf8(JSON.stringify(secretPayloadObj)),
    );

    const unsignedWelcome: Omit<TreeKemWelcomeBundle, 'sigHex'> = {
      version: 'nt98-treekem-welcome-v1',
      groupId: session.groupId,
      epoch: nextEpoch,
      recipientHandle: added.keyPackage.handle,
      recipientLeafIndex: added.leafIndex,
      recipientEd25519PubHex: added.keyPackage.ed25519PubHex,
      recipientInitHpkePubB64Url: added.keyPackage.initHpkePubB64Url,
      committerLeafIndex,
      committerHandle: committerNode.handle,
      committerEd25519PubHex: committerNode.ed25519PubHex,
      hpkeEncB64Url: b64urlEncode(sealedWelcome.enc),
      encryptedGroupSecretsB64Url: b64urlEncode(sealedWelcome.ciphertext),
      leafCount,
      nodes: cloneRatchetNodes(postProposalNodes),
      treeHashHex,
      confirmedTranscriptHashHex,
      groupContextHashHex,
      confirmationTagHex,
      issuedAtMs,
    };
    const rawWelcomeSig = await committerSign(buildWelcomeSignatureTranscript(unsignedWelcome));
    const welcomeSigHex = String(rawWelcomeSig ?? '').trim().replace(/^0x/i, '').toLowerCase();
    welcomes.push({
      ...unsignedWelcome,
      sigHex: welcomeSigHex,
    });
  }

  for (const ps of pathSecrets) ps.fill(0);
  derived.joinerSecret.fill(0);
  derived.confirmationKey.fill(0);

  const nextSession: TreeKemGroupSession = {
    version: 'nt98-treekem-session-v1',
    groupId: session.groupId,
    epoch: nextEpoch,
    localLeafIndex: committerLeafIndex,
    localHandle: session.localHandle,
    localEd25519PubHex: session.localEd25519PubHex,
    removed: false,
    leafCount,
    nodes: postProposalNodes,
    treeHashHex,
    confirmedTranscriptHashHex,
    groupContextHashHex,
    epochRootSecretB64Url: b64urlEncode(derived.epochRootSecret),
    initSecretB64Url: b64urlEncode(derived.nextInitSecret),
    localNodePrivByIndex: nextLocalPrivByIndex,
  };
  derived.nextInitSecret.fill(0);

  return {
    nextSession,
    commit,
    welcomes,
    epochRootSecret: new Uint8Array(derived.epochRootSecret),
  };
}

/**
 * Verifies and applies an inbound `TreeKemCommitBundle` (`E -> E + 1`).
 *
 * - Authenticates the committer's pinned Ed25519 signature over the commit transcript.
 * - Reconstructs the post-commit `RatchetTree` and verifies `treeHash` & `groupContextHash`.
 * - If the local member was targeted by a `Remove` proposal, returns `wasRemoved: true` with
 *   an empty `epochRootSecret` and zeroized session secrets (and mathematically, because the
 *   removed leaf + its ancestors were blanked before `UpdatePath` encryption, NO ciphertext in
 *   `commit.updatePath` is decryptable by any private key the evicted member ever held).
 */
export async function applyTreeKemCommit(
  session: TreeKemGroupSession,
  commit: TreeKemCommitBundle,
  localKm: TreeKemLocalKeyMaterial,
): Promise<{
  nextSession: TreeKemGroupSession;
  epochRootSecret: Uint8Array;
  wasRemoved: boolean;
}> {
  if (!session || session.version !== 'nt98-treekem-session-v1') {
    throw new Error('Invalid TreeKemGroupSession');
  }
  if (!commit || commit.version !== 'nt98-treekem-commit-v1') {
    throw new Error('Invalid TreeKemCommitBundle version');
  }
  if (commit.groupId !== session.groupId) {
    throw new Error(`TreeKEM Commit groupId mismatch: expected ${session.groupId}, got ${commit.groupId}`);
  }

  // Idempotency guard if the local committer receives its own echoed Commit envelope after advancing.
  if (
    commit.epoch === session.epoch &&
    commit.groupContextHashHex.toLowerCase() === session.groupContextHashHex.toLowerCase() &&
    !session.removed
  ) {
    return {
      nextSession: session,
      epochRootSecret: b64urlDecode(session.epochRootSecretB64Url),
      wasRemoved: false,
    };
  }

  if (session.removed || session.localLeafIndex < 0) {
    throw new Error('Cannot apply TreeKEM Commit to an already-evicted session');
  }
  if (commit.prevEpoch !== session.epoch || commit.epoch !== session.epoch + 1) {
    throw new Error(
      `TreeKEM Commit epoch mismatch: session at ${session.epoch}, commit is ${commit.prevEpoch} -> ${commit.epoch}`,
    );
  }
  if (commit.committerLeafIndex < 0 || commit.committerLeafIndex >= session.leafCount) {
    throw new Error('TreeKEM Commit committerLeafIndex out of bounds');
  }

  const committerNode = session.nodes[2 * commit.committerLeafIndex];
  if (!committerNode || committerNode.kind !== 'leaf') {
    throw new Error('TreeKEM Commit authored by a blank leaf');
  }
  if (
    commit.committerEd25519PubHex.trim().toLowerCase() !== committerNode.ed25519PubHex ||
    sanitizeHandle(commit.committerHandle) !== sanitizeHandle(committerNode.handle)
  ) {
    throw new Error('TreeKEM Commit committer identity mismatch against pinned RatchetTree leaf');
  }

  // 1. Verify committer's Ed25519 signature BEFORE trusting any proposal or removal state.
  const { sigHex, ...unsignedCommit } = commit;
  const sigOk = await verifyEd25519Hex(
    committerNode.ed25519PubHex,
    buildCommitSignatureTranscript(unsignedCommit),
    sigHex,
  );
  if (!sigOk) {
    throw new Error('TreeKEM Commit Ed25519 signature verification failed');
  }

  // 2. Apply proposals deterministically to a cloned tree.
  const {
    nodes: postProposalNodes,
    leafCount,
    normalizedProposals,
    removedLeafIndices,
  } = await applyProposalsToTree(
    session.nodes,
    session.leafCount,
    commit.committerLeafIndex,
    commit.proposals,
  );
  if (leafCount !== commit.leafCount) {
    throw new Error(`TreeKEM Commit leafCount mismatch: computed ${leafCount}, got ${commit.leafCount}`);
  }

  const newCommitterPubBytes = b64urlDecode(commit.newCommitterLeafHpkePubB64Url);
  if (newCommitterPubBytes.length !== 32 || isAllZero(newCommitterPubBytes)) {
    throw new Error('Invalid newCommitterLeafHpkePubB64Url in Commit');
  }
  postProposalNodes[2 * commit.committerLeafIndex] = {
    ...committerNode,
    hpkePubB64Url: commit.newCommitterLeafHpkePubB64Url,
  };

  const dPath = treeDirectPath(commit.committerLeafIndex, leafCount);
  const cPath = treeCopath(commit.committerLeafIndex, leafCount);
  if (commit.updatePath.length !== dPath.length) {
    throw new Error(
      `TreeKEM UpdatePath length mismatch: expected ${dPath.length}, got ${commit.updatePath.length}`,
    );
  }
  for (const pIdx of dPath) {
    postProposalNodes[pIdx] = null;
  }
  const resolutionTree = cloneRatchetNodes(postProposalNodes);

  for (let i = 0; i < dPath.length; i++) {
    const upNode = commit.updatePath[i];
    if (upNode.parentNodeIndex !== dPath[i] || upNode.copathNodeIndex !== cPath[i]) {
      throw new Error(`TreeKEM UpdatePath topology mismatch at step ${i}`);
    }
    const pubBytes = b64urlDecode(upNode.hpkePubB64Url);
    if (pubBytes.length !== 32 || isAllZero(pubBytes)) {
      throw new Error(`Invalid UpdatePath HPKE public key at node ${upNode.parentNodeIndex}`);
    }
    postProposalNodes[dPath[i]] = {
      kind: 'parent',
      nodeIndex: dPath[i],
      hpkePubB64Url: upNode.hpkePubB64Url,
      unmergedLeaves: [],
    };
  }

  // 3. Verify TreeHash, ConfirmedTranscriptHash, and GroupContextHash match Commit header.
  const expectedTreeHash = computeTreeHash(leafCount, postProposalNodes);
  if (toHex(expectedTreeHash) !== commit.treeHashHex.trim().toLowerCase()) {
    throw new Error('TreeKEM Commit treeHash verification failed');
  }

  const expectedTranscriptHash = computeConfirmedTranscriptHash(
    fromHex(session.confirmedTranscriptHashHex),
    session.groupId,
    commit.epoch,
    commit.committerLeafIndex,
    normalizedProposals,
    commit.newCommitterLeafHpkePubB64Url,
    commit.updatePath.map((u) => ({
      parentNodeIndex: u.parentNodeIndex,
      hpkePubB64Url: u.hpkePubB64Url,
    })),
  );
  if (toHex(expectedTranscriptHash) !== commit.confirmedTranscriptHashHex.trim().toLowerCase()) {
    throw new Error('TreeKEM Commit confirmedTranscriptHash verification failed');
  }

  const groupContextBytes = encodeGroupContextBytes(
    session.groupId,
    commit.epoch,
    expectedTreeHash,
    expectedTranscriptHash,
  );
  const expectedGroupContextHash = sha256(groupContextBytes);
  if (toHex(expectedGroupContextHash) !== commit.groupContextHashHex.trim().toLowerCase()) {
    throw new Error('TreeKEM Commit groupContextHash verification failed');
  }

  // 4. Check whether our local leaf was evicted by an authenticated Remove proposal.
  if (removedLeafIndices.has(session.localLeafIndex)) {
    const evictedSession: TreeKemGroupSession = {
      version: 'nt98-treekem-session-v1',
      groupId: session.groupId,
      epoch: commit.epoch,
      localLeafIndex: -1,
      localHandle: session.localHandle,
      localEd25519PubHex: session.localEd25519PubHex,
      removed: true,
      leafCount,
      nodes: postProposalNodes,
      treeHashHex: toHex(expectedTreeHash),
      confirmedTranscriptHashHex: toHex(expectedTranscriptHash),
      groupContextHashHex: toHex(expectedGroupContextHash),
      epochRootSecretB64Url: '',
      initSecretB64Url: '',
      localNodePrivByIndex: {},
    };
    return {
      nextSession: evictedSession,
      epochRootSecret: new Uint8Array(0),
      wasRemoved: true,
    };
  }

  if (commit.committerLeafIndex === session.localLeafIndex) {
    throw new Error('Cannot apply own outbound Commit without local committer state');
  }

  // 5. Locate Lowest Common Ancestor (LCA) of `committerLeafIndex` and `localLeafIndex`
  //    and decrypt the HPKE-sealed `path_secret` for our co-path resolution node.
  const myLeafNodeIdx = 2 * session.localLeafIndex;
  const myDirectPath = treeDirectPath(session.localLeafIndex, leafCount);
  const mySubtreePathNodes = new Set<number>([myLeafNodeIdx, ...myDirectPath]);

  let lcaStepIdx = -1;
  for (let i = 0; i < dPath.length; i++) {
    if (mySubtreePathNodes.has(dPath[i])) {
      lcaStepIdx = i;
      break;
    }
  }
  if (lcaStepIdx < 0) {
    throw new Error('TreeKEM topology error: no LCA between committer and local leaf');
  }

  // Build candidate private keys we legitimately hold in the pre-UpdatePath resolution tree.
  const candidatePrivForTarget = (targetNodeIndex: number): Uint8Array | null => {
    const expectedNode = resolutionTree[targetNodeIndex];
    if (!expectedNode) return null;
    const expectedPub = expectedNode.hpkePubB64Url;

    const cachedPrivB64 = session.localNodePrivByIndex[String(targetNodeIndex)];
    if (cachedPrivB64) {
      const priv = b64urlDecode(cachedPrivB64);
      if (b64urlEncode(x25519PublicFromPrivate(priv)) === expectedPub) {
        return priv;
      }
      priv.fill(0);
    }
    if (targetNodeIndex === myLeafNodeIdx && localKm?.leafHpkePrivB64Url) {
      const priv = b64urlDecode(localKm.leafHpkePrivB64Url);
      if (b64urlEncode(x25519PublicFromPrivate(priv)) === expectedPub) {
        return priv;
      }
      priv.fill(0);
    }
    return null;
  };

  const lcaUpdateNode = commit.updatePath[lcaStepIdx];
  const hpkeInfo = buildUpdatePathHpkeInfo(groupContextBytes);
  let decryptedLcaPathSecret: Uint8Array | null = null;

  for (const entry of lcaUpdateNode.encryptedPathSecrets) {
    if (!mySubtreePathNodes.has(entry.targetNodeIndex)) continue;
    const priv = candidatePrivForTarget(entry.targetNodeIndex);
    if (!priv) continue;
    try {
      const aad = buildUpdatePathHpkeAad(
        session.groupId,
        commit.epoch,
        lcaUpdateNode.parentNodeIndex,
        entry.targetNodeIndex,
      );
      decryptedLcaPathSecret = await hpkeOpenBase(
        b64urlDecode(entry.hpkeEncB64Url),
        priv,
        hpkeInfo,
        aad,
        b64urlDecode(entry.ciphertextB64Url),
      );
      break;
    } finally {
      priv.fill(0);
    }
  }

  if (!decryptedLcaPathSecret || decryptedLcaPathSecret.length !== 32) {
    throw new Error('TreeKEM UpdatePath decryption failed: local node excluded from co-path resolution');
  }

  // 6. Ratchet `decryptedLcaPathSecret` up `dPath[lcaStepIdx .. m-1]`, verifying every public key
  //    along the upper direct path and deriving `commitSecret`.
  const nextLocalPrivByIndex: Record<string, string> = {};
  // Retain private keys on our own path BELOW the LCA that remain unblanked in `postProposalNodes`.
  for (const nodeIdx of [myLeafNodeIdx, ...myDirectPath]) {
    if (nodeIdx === dPath[lcaStepIdx]) break;
    const postNode = postProposalNodes[nodeIdx];
    if (!postNode) continue;
    const existingB64 =
      session.localNodePrivByIndex[String(nodeIdx)] ??
      (nodeIdx === myLeafNodeIdx ? localKm.leafHpkePrivB64Url : undefined);
    if (existingB64) {
      const priv = b64urlDecode(existingB64);
      const matches = b64urlEncode(x25519PublicFromPrivate(priv)) === postNode.hpkePubB64Url;
      priv.fill(0);
      if (matches) {
        nextLocalPrivByIndex[String(nodeIdx)] = existingB64;
      }
    }
  }

  let curPs = decryptedLcaPathSecret;
  for (let i = lcaStepIdx; i < dPath.length; i++) {
    if (i > lcaStepIdx) {
      const nextPs = mlsDeriveSecret(curPs, 'path');
      curPs.fill(0);
      curPs = nextPs;
    }
    const nodeSecret = mlsDeriveSecret(curPs, 'node');
    const pair = hpkeDeriveKeyPair(nodeSecret);
    nodeSecret.fill(0);
    const derivedPubB64 = b64urlEncode(pair.pub);
    const expectedPubB64 = commit.updatePath[i].hpkePubB64Url;
    if (derivedPubB64 !== expectedPubB64) {
      pair.priv.fill(0);
      curPs.fill(0);
      throw new Error(`TreeKEM UpdatePath public key mismatch at ancestor node ${dPath[i]}`);
    }
    nextLocalPrivByIndex[String(dPath[i])] = b64urlEncode(pair.priv);
    pair.priv.fill(0);
  }

  const commitSecret = mlsDeriveSecret(curPs, 'path');
  curPs.fill(0);

  // 7. Derive epoch key schedule and verify constant-time `confirmationTag`.
  const prevInitSecret = b64urlDecode(session.initSecretB64Url);
  const derived = deriveEpochSchedule(
    prevInitSecret,
    commitSecret,
    expectedGroupContextHash,
    expectedTranscriptHash,
  );
  prevInitSecret.fill(0);
  commitSecret.fill(0);
  derived.joinerSecret.fill(0);
  derived.confirmationKey.fill(0);

  const expectedTagBytes = fromHex(commit.confirmationTagHex);
  if (!constantTimeEqual(derived.confirmationTag, expectedTagBytes)) {
    derived.epochRootSecret.fill(0);
    derived.nextInitSecret.fill(0);
    throw new Error('TreeKEM Commit confirmationTag verification failed');
  }

  const nextSession: TreeKemGroupSession = {
    version: 'nt98-treekem-session-v1',
    groupId: session.groupId,
    epoch: commit.epoch,
    localLeafIndex: session.localLeafIndex,
    localHandle: session.localHandle,
    localEd25519PubHex: session.localEd25519PubHex,
    removed: false,
    leafCount,
    nodes: postProposalNodes,
    treeHashHex: toHex(expectedTreeHash),
    confirmedTranscriptHashHex: toHex(expectedTranscriptHash),
    groupContextHashHex: toHex(expectedGroupContextHash),
    epochRootSecretB64Url: b64urlEncode(derived.epochRootSecret),
    initSecretB64Url: b64urlEncode(derived.nextInitSecret),
    localNodePrivByIndex: nextLocalPrivByIndex,
  };
  derived.nextInitSecret.fill(0);

  return {
    nextSession,
    epochRootSecret: new Uint8Array(derived.epochRootSecret),
    wasRemoved: false,
  };
}

/**
 * Joins an active RFC 9420 TreeKEM group from a `TreeKemWelcomeBundle` encrypted to `localKm.initHpkePubB64Url`.
 */
export async function joinFromTreeKemWelcome(
  welcome: TreeKemWelcomeBundle,
  localKm: TreeKemLocalKeyMaterial,
): Promise<{ session: TreeKemGroupSession; epochRootSecret: Uint8Array }> {
  if (!welcome || welcome.version !== 'nt98-treekem-welcome-v1') {
    throw new Error('Invalid TreeKemWelcomeBundle version');
  }
  const cleanGroupId = String(welcome.groupId ?? '').trim();
  if (!cleanGroupId || welcome.leafCount < 1) {
    throw new Error('Malformed TreeKemWelcomeBundle metadata');
  }
  if (welcome.recipientInitHpkePubB64Url !== localKm.initHpkePubB64Url) {
    throw new Error('Welcome bundle recipientInitHpkePubB64Url does not match local keyMaterial');
  }

  // 1. Verify RatchetTree integrity (`treeHash`), committer leaf binding & Ed25519 signature.
  const nodes = cloneRatchetNodes(welcome.nodes);
  const computedTreeHash = computeTreeHash(welcome.leafCount, nodes);
  if (toHex(computedTreeHash) !== welcome.treeHashHex.trim().toLowerCase()) {
    throw new Error('Welcome bundle treeHash verification failed');
  }

  const committerNode = nodes[2 * welcome.committerLeafIndex];
  if (
    !committerNode ||
    committerNode.kind !== 'leaf' ||
    committerNode.ed25519PubHex !== welcome.committerEd25519PubHex.trim().toLowerCase()
  ) {
    throw new Error('Welcome bundle committer leaf mismatch in RatchetTree');
  }

  const myLeafNode = nodes[2 * welcome.recipientLeafIndex];
  const cleanLocalEd = localKm.ed25519PubHex.trim().toLowerCase();
  if (
    !myLeafNode ||
    myLeafNode.kind !== 'leaf' ||
    myLeafNode.ed25519PubHex !== cleanLocalEd ||
    myLeafNode.hpkePubB64Url !== localKm.leafHpkePubB64Url
  ) {
    throw new Error('Welcome bundle recipient leaf does not match local identity / leafHpkePub');
  }

  const { sigHex, ...unsignedWelcome } = welcome;
  const sigOk = await verifyEd25519Hex(
    committerNode.ed25519PubHex,
    buildWelcomeSignatureTranscript(unsignedWelcome),
    sigHex,
  );
  if (!sigOk) {
    throw new Error('Welcome bundle Ed25519 signature verification failed');
  }

  const confirmedTranscriptHash = fromHex(welcome.confirmedTranscriptHashHex);
  const groupContextBytes = encodeGroupContextBytes(
    cleanGroupId,
    welcome.epoch,
    computedTreeHash,
    confirmedTranscriptHash,
  );
  const computedGroupContextHash = sha256(groupContextBytes);
  if (toHex(computedGroupContextHash) !== welcome.groupContextHashHex.trim().toLowerCase()) {
    throw new Error('Welcome bundle groupContextHash verification failed');
  }

  // 2. Decrypt `GroupSecrets` (`joiner_secret` + optional `path_secret` at LCA) using `initHpkePriv`.
  const initPriv = b64urlDecode(localKm.initHpkePrivB64Url);
  let decryptedSecretsJson: string;
  try {
    const info = buildWelcomeHpkeInfo(cleanGroupId, welcome.epoch, welcome.recipientLeafIndex);
    const aad = buildWelcomeHpkeAad(
      cleanGroupId,
      welcome.epoch,
      welcome.recipientLeafIndex,
      welcome.treeHashHex,
      welcome.groupContextHashHex,
    );
    const pt = await hpkeOpenBase(
      b64urlDecode(welcome.hpkeEncB64Url),
      initPriv,
      info,
      aad,
      b64urlDecode(welcome.encryptedGroupSecretsB64Url),
    );
    decryptedSecretsJson = fromUtf8(pt);
  } finally {
    initPriv.fill(0);
  }

  const parsedSecrets = JSON.parse(decryptedSecretsJson) as {
    joinerSecretB64Url: string;
    lcaNodeIndex: number | null;
    lcaPathSecretB64Url: string | null;
  };
  const joinerSecret = b64urlDecode(parsedSecrets.joinerSecretB64Url);
  if (joinerSecret.length !== 32) {
    throw new Error('Malformed joinerSecret in Welcome GroupSecrets');
  }

  // 3. Populate local private key cache (`2 * recipientLeafIndex` + ancestors from `lcaNodeIndex .. root`).
  const localNodePrivByIndex: Record<string, string> = {
    [String(2 * welcome.recipientLeafIndex)]: localKm.leafHpkePrivB64Url,
  };

  if (parsedSecrets.lcaNodeIndex !== null && parsedSecrets.lcaPathSecretB64Url) {
    const myDPath = treeDirectPath(welcome.recipientLeafIndex, welcome.leafCount);
    const startIdx = myDPath.indexOf(parsedSecrets.lcaNodeIndex);
    if (startIdx < 0) {
      joinerSecret.fill(0);
      throw new Error('Welcome lcaNodeIndex is not on recipient direct path');
    }
    let curPs = b64urlDecode(parsedSecrets.lcaPathSecretB64Url);
    for (let i = startIdx; i < myDPath.length; i++) {
      if (i > startIdx) {
        const nextPs = mlsDeriveSecret(curPs, 'path');
        curPs.fill(0);
        curPs = nextPs;
      }
      const nodeSecret = mlsDeriveSecret(curPs, 'node');
      const pair = hpkeDeriveKeyPair(nodeSecret);
      nodeSecret.fill(0);
      const ancIdx = myDPath[i];
      const ancNode = nodes[ancIdx];
      if (!ancNode || ancNode.kind !== 'parent' || ancNode.hpkePubB64Url !== b64urlEncode(pair.pub)) {
        pair.priv.fill(0);
        curPs.fill(0);
        joinerSecret.fill(0);
        throw new Error(`Welcome ancestor public key mismatch at node ${ancIdx}`);
      }
      localNodePrivByIndex[String(ancIdx)] = b64urlEncode(pair.priv);
      pair.priv.fill(0);
    }
    curPs.fill(0);
  }

  // 4. Derive epoch schedule and verify `confirmationTag`.
  const derived = deriveEpochFromJoinerSecret(
    joinerSecret,
    computedGroupContextHash,
    confirmedTranscriptHash,
  );
  derived.joinerSecret.fill(0);
  derived.confirmationKey.fill(0);

  if (!constantTimeEqual(derived.confirmationTag, fromHex(welcome.confirmationTagHex))) {
    derived.epochRootSecret.fill(0);
    derived.nextInitSecret.fill(0);
    throw new Error('Welcome confirmationTag verification failed');
  }

  const session: TreeKemGroupSession = {
    version: 'nt98-treekem-session-v1',
    groupId: cleanGroupId,
    epoch: welcome.epoch,
    localLeafIndex: welcome.recipientLeafIndex,
    localHandle: sanitizeHandle(localKm.handle),
    localEd25519PubHex: cleanLocalEd,
    removed: false,
    leafCount: welcome.leafCount,
    nodes,
    treeHashHex: toHex(computedTreeHash),
    confirmedTranscriptHashHex: toHex(confirmedTranscriptHash),
    groupContextHashHex: toHex(computedGroupContextHash),
    epochRootSecretB64Url: b64urlEncode(derived.epochRootSecret),
    initSecretB64Url: b64urlEncode(derived.nextInitSecret),
    localNodePrivByIndex,
  };
  derived.nextInitSecret.fill(0);

  return {
    session,
    epochRootSecret: new Uint8Array(derived.epochRootSecret),
  };
}

/**
 * Serializes a `TreeKemGroupSession` to compact canonical JSON for encrypted vault persistence.
 */
export function serializeTreeKemSession(session: TreeKemGroupSession): string {
  return JSON.stringify(session);
}

/**
 * Deserializes and validates a `TreeKemGroupSession` from JSON, verifying `treeHashHex` integrity.
 * Returns `null` on malformed or corrupted payloads.
 */
export function deserializeTreeKemSession(json: string): TreeKemGroupSession | null {
  try {
    if (typeof json !== 'string' || !json.trim()) return null;
    const parsed = JSON.parse(json) as Partial<TreeKemGroupSession>;
    if (!parsed || parsed.version !== 'nt98-treekem-session-v1') return null;
    if (typeof parsed.groupId !== 'string' || !parsed.groupId.trim()) return null;
    if (typeof parsed.epoch !== 'number' || !Number.isInteger(parsed.epoch) || parsed.epoch < 1) {
      return null;
    }
    if (
      typeof parsed.localLeafIndex !== 'number' ||
      !Number.isInteger(parsed.localLeafIndex) ||
      typeof parsed.leafCount !== 'number' ||
      !Number.isInteger(parsed.leafCount) ||
      parsed.leafCount < 1 ||
      !Array.isArray(parsed.nodes)
    ) {
      return null;
    }
    if (
      typeof parsed.treeHashHex !== 'string' ||
      typeof parsed.confirmedTranscriptHashHex !== 'string' ||
      typeof parsed.groupContextHashHex !== 'string'
    ) {
      return null;
    }
    const computedTreeHashHex = toHex(computeTreeHash(parsed.leafCount, parsed.nodes));
    if (computedTreeHashHex !== parsed.treeHashHex.toLowerCase()) {
      return null;
    }
    const privMap: Record<string, string> = {};
    if (parsed.localNodePrivByIndex && typeof parsed.localNodePrivByIndex === 'object') {
      for (const [k, v] of Object.entries(parsed.localNodePrivByIndex)) {
        if (typeof v === 'string' && v.length > 0) {
          if (b64urlDecode(v).length !== 32) return null;
          privMap[k] = v;
        }
      }
    }
    const removed = Boolean(parsed.removed);
    if (!removed) {
      if (
        typeof parsed.epochRootSecretB64Url !== 'string' ||
        b64urlDecode(parsed.epochRootSecretB64Url).length !== 32 ||
        typeof parsed.initSecretB64Url !== 'string' ||
        b64urlDecode(parsed.initSecretB64Url).length !== 32
      ) {
        return null;
      }
    }

    return {
      version: 'nt98-treekem-session-v1',
      groupId: parsed.groupId.trim(),
      epoch: parsed.epoch,
      localLeafIndex: parsed.localLeafIndex,
      localHandle: sanitizeHandle(parsed.localHandle ?? ''),
      localEd25519PubHex: String(parsed.localEd25519PubHex ?? '').trim().toLowerCase(),
      removed,
      leafCount: parsed.leafCount,
      nodes: cloneRatchetNodes(parsed.nodes),
      treeHashHex: computedTreeHashHex,
      confirmedTranscriptHashHex: parsed.confirmedTranscriptHashHex.toLowerCase(),
      groupContextHashHex: parsed.groupContextHashHex.toLowerCase(),
      epochRootSecretB64Url: removed ? '' : String(parsed.epochRootSecretB64Url),
      initSecretB64Url: removed ? '' : String(parsed.initSecretB64Url),
      localNodePrivByIndex: removed ? {} : privMap,
    };
  } catch {
    return null;
  }
}

/** Lists all currently populated (non-blank) leaf members in `session`. */
export function listActiveTreeKemMembers(
  session: TreeKemGroupSession,
): Array<{ leafIndex: number; handle: string; ed25519PubHex: string; hpkePubB64Url: string }> {
  const out: Array<{
    leafIndex: number;
    handle: string;
    ed25519PubHex: string;
    hpkePubB64Url: string;
  }> = [];
  for (let l = 0; l < session.leafCount; l++) {
    const n = session.nodes[2 * l];
    if (n && n.kind === 'leaf') {
      out.push({
        leafIndex: l,
        handle: n.handle,
        ed25519PubHex: n.ed25519PubHex,
        hpkePubB64Url: n.hpkePubB64Url,
      });
    }
  }
  return out;
}

/** Extracts the 32-byte `epochRootSecret` stored in an active `TreeKemGroupSession`. */
export function getSessionEpochRootSecret(session: TreeKemGroupSession): Uint8Array {
  if (session.removed || !session.epochRootSecretB64Url) {
    return new Uint8Array(0);
  }
  return b64urlDecode(session.epochRootSecretB64Url);
}
