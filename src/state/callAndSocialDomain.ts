/* ==========================================================================
   AGORA98 / NT98 — Pairwise Social/DM Cryptography, 1-on-1 Call Lifecycle,
   Strict Room-Scoped Media Filtering & Android Audio Routing Helpers
   (100% Node 25 native TypeScript strip-only compatible — zero external deps)
   ========================================================================== */

import * as relayBridge from '../bridge/liveRelayClient';
import {
  b64decode,
  b64encode,
  b64urlDecode,
  b64urlEncode,
  bs,
  concatBytes,
  fromHex,
  hkdfBytes,
  randomBytes,
  sanitizeHandle,
  toHex,
  utf8,
} from '../bridge/liveRelayClient';
import {
  type AudioOutputRouteId,
  type CallSessionState,
  type PresenceMemberState,
  type RemoteMediaTrackEntry,
  type WebRtcCallTelemetrySnapshot,
} from '../types/nt98';

export const FRIEND_INBOX_PREFIX = 'friend-inbox:';
export const SOCIAL_CTRL_MSG_PREFIX = '__nt98_ctrl__:';
export const CALL_RING_RETRY_MS = 3_000;
export const CALL_RING_TIMEOUT_MS = 30_000;
export const INCOMING_RING_WATCHDOG_MS = 35_000;

export const IDLE_CALL_SESSION: CallSessionState = {
  callId: null,
  phase: 'idle',
  scope: null,
  roomId: null,
  peerHandle: null,
  peerDisplayName: null,
  withVideo: false,
  startedAtMs: null,
};

export const EMPTY_WEBRTC_CALL_TELEMETRY: WebRtcCallTelemetrySnapshot = {
  updatedAtMs: 0,
  activePeers: 0,
  usingTurnRelay: false,
  avgRttMs: 0,
  totalTxKbps: 0,
  totalRxKbps: 0,
  sframeMediaEncrypted: false,
  peers: {},
};

/* RFC 8410 §7 PKCS#8 v1 16-byte DER prefixes for 32-byte raw private seeds */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

export interface DeterministicIdentityBundle {
  secretSeedHex: string;
  publicKeyHex: string;
  dhPublicKeyHex: string;
  dhPrivateKeyBytes: Uint8Array;
  edPrivateKey: CryptoKey | null;
  edPublicKey: CryptoKey | null;
  x25519PrivateKey: CryptoKey | null;
  inboxSecretB64Url: string;
  signBytes?: (data: Uint8Array) => Promise<Uint8Array>;
  verifyBytes?: (data: Uint8Array, sig: Uint8Array, pubKeyHex?: string) => Promise<boolean>;
  derivePairwiseDmSecretB64Url: (peerDhPublicKeyHex: string, contextLabel?: string) => Promise<string>;
}

export interface FriendHandshakeControlPayload {
  _ctrl: 'friend_handshake';
  action?: 'request' | 'accept' | 'decline' | 'remove';
  from: string;
  to?: string;
  targetHandle?: string;
  displayName: string;
  avatarColor: string;
  dmChannelId: string;
  dmSecretB64Url: string;
  relayUrl?: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  dhSigHex?: string;
  signatureHex?: string;
  inboxSecretB64Url?: string;
  tieBreakerHex?: string;
  bio?: string;
  statusText?: string;
  ts: number;
}

export interface CallSignalControlPayload {
  _ctrl: 'call_ring' | 'call_accept' | 'call_decline' | 'call_hangup';
  callId: string;
  from: string;
  displayName?: string;
  withVideo?: boolean;
  roomId: string;
  ts?: number;
}

export type SocialOrCallControlPayload = FriendHandshakeControlPayload | CallSignalControlPayload;

const identityBundleCache = new Map<string, Promise<DeterministicIdentityBundle>>();
const fallbackOwnedBundles = new Set<DeterministicIdentityBundle>();

export function clearLocalIdentityBundleCache(): void {
  for (const bundle of fallbackOwnedBundles) {
    try {
      bundle.dhPrivateKeyBytes?.fill(0);
    } catch {
      /* ignore read-only views */
    }
  }
  fallbackOwnedBundles.clear();
  identityBundleCache.clear();
}

export function canonicalDmChannelId(handleA: string, handleB: string): string {
  const a = sanitizeHandle(handleA);
  const b = sanitizeHandle(handleB);
  return `dm:${[a, b].sort().join(':')}`;
}

export function friendInboxGroupId(handle: string): string {
  const clean = sanitizeHandle(handle) || 'member';
  return `${FRIEND_INBOX_PREFIX}${clean}`;
}

export function isInternalNonServerWorkspaceId(wsId: string): boolean {
  return (
    wsId.startsWith('dm:') ||
    wsId.startsWith(FRIEND_INBOX_PREFIX) ||
    wsId.startsWith('ws-ctrl:')
  );
}

const EMPTY_SALT = new Uint8Array(0);
const X25519_BASEPOINT_9 = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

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

function sha256Sync(msg: Uint8Array): Uint8Array {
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

function hmacSha256Sync(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const k = key.length > 64 ? sha256Sync(key) : key;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < k.length; i++) {
    ipad[i] ^= k[i];
    opad[i] ^= k[i];
  }
  return sha256Sync(concatBytes(opad, sha256Sync(concatBytes(ipad, msg))));
}

function hkdfSha256Sync(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  const actualSalt = salt.length > 0 ? salt : new Uint8Array(32);
  const prk = hmacSha256Sync(actualSalt, ikm);
  const out = new Uint8Array(len);
  let prev: Uint8Array = new Uint8Array(0);
  let off = 0;
  let counter = 1;
  while (off < len) {
    prev = hmacSha256Sync(prk, concatBytes(prev, info, new Uint8Array([counter])));
    const take = Math.min(prev.length, len - off);
    out.set(prev.subarray(0, take), off);
    off += take;
    counter += 1;
  }
  return out;
}

const MASK64 = 0xffffffffffffffffn;
const SHA512_IV_SYNC: readonly bigint[] = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SHA512_K_SYNC: readonly bigint[] = [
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

function rotr64Sync(x: bigint, n: number): bigint {
  return ((x >> BigInt(n)) | (x << BigInt(64 - n))) & MASK64;
}

function sha512Sync(msg: Uint8Array): Uint8Array {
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
  const H = [...SHA512_IV_SYNC];
  const W = new Array<bigint>(80).fill(0n);
  for (let off = 0; off < padded.length; off += 128) {
    for (let t = 0; t < 16; t++) {
      const idx = off + t * 8;
      let word = 0n;
      for (let b = 0; b < 8; b++) word = (word << 8n) | BigInt(padded[idx + b]);
      W[t] = word;
    }
    for (let t = 16; t < 80; t++) {
      const s0 = rotr64Sync(W[t - 15], 1) ^ rotr64Sync(W[t - 15], 8) ^ (W[t - 15] >> 7n);
      const s1 = rotr64Sync(W[t - 2], 19) ^ rotr64Sync(W[t - 2], 61) ^ (W[t - 2] >> 6n);
      W[t] = (W[t - 16] + s0 + W[t - 7] + s1) & MASK64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 80; t++) {
      const S1 = rotr64Sync(e, 14) ^ rotr64Sync(e, 18) ^ rotr64Sync(e, 41);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const t1 = (h + S1 + ch + SHA512_K_SYNC[t] + W[t]) & MASK64;
      const S0 = rotr64Sync(a, 28) ^ rotr64Sync(a, 34) ^ rotr64Sync(a, 39);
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

const P25519_SYNC = (1n << 255n) - 19n;
const mod25519Sync = (n: bigint): bigint => {
  const r = n % P25519_SYNC;
  return r < 0n ? r + P25519_SYNC : r;
};
function powMod25519Sync(base: bigint, exp: bigint): bigint {
  let res = 1n;
  let b = mod25519Sync(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) res = (res * b) % P25519_SYNC;
    b = (b * b) % P25519_SYNC;
    e >>= 1n;
  }
  return res;
}
function encodeU25519Sync(v: bigint): Uint8Array {
  let x = mod25519Sync(v);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}
const ED_D_SYNC = mod25519Sync(-121665n * powMod25519Sync(121666n, P25519_SYNC - 2n));
const ED_D2_SYNC = mod25519Sync(2n * ED_D_SYNC);
const ED_SQRT_M1_SYNC = powMod25519Sync(2n, (P25519_SYNC - 1n) / 4n);
interface EdPointSync {
  X: bigint;
  Y: bigint;
  Z: bigint;
  T: bigint;
}
const ED_ID_SYNC: EdPointSync = { X: 0n, Y: 1n, Z: 1n, T: 0n };
const ED_G_SYNC: EdPointSync = (() => {
  const gy = mod25519Sync(4n * powMod25519Sync(5n, P25519_SYNC - 2n));
  const gy2 = mod25519Sync(gy * gy);
  const xx = mod25519Sync((gy2 - 1n) * powMod25519Sync(mod25519Sync(ED_D_SYNC * gy2 + 1n), P25519_SYNC - 2n));
  let gx = powMod25519Sync(xx, (P25519_SYNC + 3n) / 8n);
  if (mod25519Sync(gx * gx - xx) !== 0n) gx = mod25519Sync(gx * ED_SQRT_M1_SYNC);
  if ((gx & 1n) !== 0n) gx = P25519_SYNC - gx;
  return { X: gx, Y: gy, Z: 1n, T: mod25519Sync(gx * gy) };
})();
function edPointAddSync(p: EdPointSync, q: EdPointSync): EdPointSync {
  const A = mod25519Sync((p.Y - p.X) * (q.Y - q.X));
  const B = mod25519Sync((p.Y + p.X) * (q.Y + q.X));
  const C = mod25519Sync(ED_D2_SYNC * p.T * q.T);
  const D = mod25519Sync(2n * p.Z * q.Z);
  const E = mod25519Sync(B - A);
  const F = mod25519Sync(D - C);
  const G = mod25519Sync(D + C);
  const H = mod25519Sync(B + A);
  return {
    X: mod25519Sync(E * F),
    Y: mod25519Sync(G * H),
    Z: mod25519Sync(F * G),
    T: mod25519Sync(E * H),
  };
}
function edPointMulSync(pt: EdPointSync, scalar: bigint): EdPointSync {
  let r = ED_ID_SYNC;
  let q = pt;
  let s = scalar;
  while (s > 0n) {
    if ((s & 1n) === 1n) r = edPointAddSync(r, q);
    q = edPointAddSync(q, q);
    s >>= 1n;
  }
  return r;
}
function edPointEncodeSync(p: EdPointSync): Uint8Array {
  const zInv = powMod25519Sync(p.Z, P25519_SYNC - 2n);
  const x = mod25519Sync(p.X * zInv);
  const y = mod25519Sync(p.Y * zInv);
  const out = encodeU25519Sync(y);
  if ((x & 1n) === 1n) out[31] |= 0x80;
  return out;
}
const ED_L_SYNC = (1n << 252n) + 27742317777372353535851937790883648493n;

function bytesToBigIntLESync(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function ed25519ScalarAndPrefixSync(seed32: Uint8Array): {
  s: bigint;
  prefix: Uint8Array;
  pubBytes: Uint8Array;
} {
  const h = sha512Sync(seed32);
  const clamped = h.slice(0, 32);
  clamped[0] &= 248;
  clamped[31] &= 127;
  clamped[31] |= 64;
  const s = bytesToBigIntLESync(clamped);
  const pubBytes = edPointEncodeSync(edPointMulSync(ED_G_SYNC, s));
  return { s, prefix: h.subarray(32, 64), pubBytes };
}

function ed25519PubFromSeedSync(seed32: Uint8Array): Uint8Array {
  return ed25519ScalarAndPrefixSync(seed32).pubBytes;
}

function ed25519SignSync(seed32: Uint8Array, msg: Uint8Array): Uint8Array {
  const { s, prefix, pubBytes } = ed25519ScalarAndPrefixSync(seed32);
  const r = bytesToBigIntLESync(sha512Sync(concatBytes(prefix, msg))) % ED_L_SYNC;
  const rBytes = edPointEncodeSync(edPointMulSync(ED_G_SYNC, r));
  const k = bytesToBigIntLESync(sha512Sync(concatBytes(rBytes, pubBytes, msg))) % ED_L_SYNC;
  const S = (r + k * s) % ED_L_SYNC;
  return concatBytes(rBytes, encodeU25519Sync(S));
}

function normalizeSeedBytesSync(secretSeedHex: string): Uint8Array {
  const clean = String(secretSeedHex ?? '').trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(clean)) return fromHex(clean);
  if (/^[0-9a-f]{32,128}$/.test(clean) && clean.length % 2 === 0) {
    return sha256Sync(concatBytes(utf8('nt98-identity-seed-norm-v1'), fromHex(clean)));
  }
  return sha256Sync(concatBytes(utf8('nt98-identity-seed-norm-v1'), utf8(clean || 'nt98-empty-seed')));
}

export function deriveIdentityPublicKeysSync(secretSeedHex: string): {
  secretSeedHex: string;
  publicKeyHex: string;
  dhPublicKeyHex: string;
} {
  const seedBytes = normalizeSeedBytesSync(secretSeedHex);
  const canonicalSeedHex = toHex(seedBytes);
  const edSeed = hkdfSha256Sync(seedBytes, EMPTY_SALT, utf8('nt98-identity-ed25519-v1'), 32);
  const dhSeed = hkdfSha256Sync(seedBytes, EMPTY_SALT, utf8('nt98-identity-x25519-v1'), 32);
  const publicKeyHex = toHex(ed25519PubFromSeedSync(edSeed));
  const x25519Fn = (
    relayBridge as unknown as {
      x25519ScalarMult?: (s: Uint8Array, u: Uint8Array) => Uint8Array;
    }
  ).x25519ScalarMult;
  if (typeof x25519Fn !== 'function') {
    throw new Error('x25519ScalarMult unavailable for synchronous identity key derivation');
  }
  const dhPublicKeyHex = toHex(x25519Fn(dhSeed, X25519_BASEPOINT_9));
  edSeed.fill(0);
  dhSeed.fill(0);
  return { secretSeedHex: canonicalSeedHex, publicKeyHex, dhPublicKeyHex };
}

export function sha256BytesSync(msg: Uint8Array): Uint8Array {
  return sha256Sync(msg);
}

export function signIdentityTranscriptHexSync(
  secretSeedHex: string,
  message: Uint8Array,
): string {
  const seedBytes = normalizeSeedBytesSync(secretSeedHex);
  const edSeed = hkdfSha256Sync(seedBytes, EMPTY_SALT, utf8('nt98-identity-ed25519-v1'), 32);
  try {
    return toHex(ed25519SignSync(edSeed, message));
  } finally {
    edSeed.fill(0);
    seedBytes.fill(0);
  }
}

async function normalizeSeedBytes(secretSeedHex: string): Promise<Uint8Array> {
  return normalizeSeedBytesSync(secretSeedHex);
}

async function fallbackDeriveIdentityBundle(secretSeedHex: string): Promise<DeterministicIdentityBundle> {
  const seedBytes = await normalizeSeedBytes(secretSeedHex);
  const canonicalSeedHex = toHex(seedBytes);

  const [edSeed, dhSeed, inboxBytes] = await Promise.all([
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-identity-ed25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-identity-x25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-friend-inbox-v1'), 32),
  ]);

  let edPrivateKey: CryptoKey | null = null;
  let edPublicKey: CryptoKey | null = null;
  let publicKeyHex = '';
  try {
    const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, edSeed);
    edPrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(pkcs8),
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      true,
      ['sign'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', edPrivateKey);
    if (jwk.x) {
      const pubBytes = b64urlDecode(jwk.x);
      publicKeyHex = toHex(pubBytes);
      edPublicKey = await crypto.subtle
        .importKey('raw', bs(pubBytes), { name: 'Ed25519' } as unknown as AlgorithmIdentifier, true, ['verify'])
        .catch(() => null);
    }
  } catch {
    /* WebCrypto Ed25519 unavailable in this engine: use pure-JS RFC 8032 Ed25519 */
  }
  if (!publicKeyHex) {
    publicKeyHex = toHex(ed25519PubFromSeedSync(edSeed));
  }

  let x25519PrivateKey: CryptoKey | null = null;
  let dhPublicKeyHex = '';
  try {
    const pkcs8 = concatBytes(X25519_PKCS8_PREFIX, dhSeed);
    x25519PrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(pkcs8),
      { name: 'X25519' } as unknown as AlgorithmIdentifier,
      true,
      ['deriveBits'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', x25519PrivateKey);
    if (jwk.x) {
      dhPublicKeyHex = toHex(b64urlDecode(jwk.x));
    }
  } catch {
    /* WebCrypto X25519 unavailable in this engine: use pure-JS RFC 7748 X25519 */
  }
  if (!dhPublicKeyHex) {
    const x25519Fn = (
      relayBridge as unknown as {
        x25519ScalarMult?: (s: Uint8Array, u: Uint8Array) => Uint8Array;
      }
    ).x25519ScalarMult;
    if (typeof x25519Fn !== 'function') {
      throw new Error('X25519 key derivation unavailable');
    }
    dhPublicKeyHex = toHex(x25519Fn(dhSeed, X25519_BASEPOINT_9));
  }

  const inboxSecretB64Url = b64urlEncode(inboxBytes);

  const derivePairwiseDmSecretB64Url = async (
    peerDhPublicKeyHex: string,
    contextLabel = 'nt98-pairwise-dm-v1',
  ): Promise<string> => {
    const cleanPeerHex = String(peerDhPublicKeyHex ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanPeerHex)) {
      throw new Error('Peer dhPublicKeyHex must be 64 hex chars (32 bytes)');
    }
    if (typeof relayBridge.derivePairwiseEcdhSecretB64Url === 'function') {
      return await relayBridge.derivePairwiseEcdhSecretB64Url(
        dhSeed,
        dhPublicKeyHex,
        cleanPeerHex,
        contextLabel,
      );
    }
    const peerPubBytes = fromHex(cleanPeerHex);
    const orderedPeerPair = [dhPublicKeyHex, cleanPeerHex].sort().join('|');
    const salt = utf8(contextLabel);
    const info = utf8(`${contextLabel}|${orderedPeerPair}`);

    let sharedBytes: Uint8Array | null = null;
    if (x25519PrivateKey) {
      try {
        const peerKey = await crypto.subtle.importKey(
          'raw',
          bs(peerPubBytes),
          { name: 'X25519' } as unknown as AlgorithmIdentifier,
          false,
          [],
        );
        const sharedBits = await crypto.subtle.deriveBits(
          { name: 'X25519', public: peerKey } as unknown as AlgorithmIdentifier,
          x25519PrivateKey,
          256,
        );
        sharedBytes = new Uint8Array(sharedBits);
      } catch {
        sharedBytes = null;
      }
    }
    if (!sharedBytes) {
      const x25519Fn = (
        relayBridge as unknown as {
          x25519ScalarMult?: (s: Uint8Array, u: Uint8Array) => Uint8Array;
        }
      ).x25519ScalarMult;
      if (typeof x25519Fn !== 'function') {
        throw new Error('Pairwise X25519 ECDH unavailable (fail-closed)');
      }
      sharedBytes = x25519Fn(dhSeed, peerPubBytes);
    }

    let nonZero = 0;
    for (let i = 0; i < sharedBytes.length; i++) nonZero |= sharedBytes[i];
    if (nonZero === 0) {
      throw new Error('Rejected non-contributory low-order X25519 public key');
    }
    const derived = await hkdfBytes(sharedBytes, salt, info, 32);
    return b64urlEncode(derived);
  };

  const signBytes = async (data: Uint8Array): Promise<Uint8Array> => {
    if (edPrivateKey) {
      try {
        const sig = await crypto.subtle.sign(
          { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
          edPrivateKey,
          bs(data),
        );
        return new Uint8Array(sig);
      } catch {
        /* fall back to pure-JS RFC 8032 signing */
      }
    }
    return ed25519SignSync(edSeed, data);
  };

  const verifyBytes = async (
    data: Uint8Array,
    sig: Uint8Array,
    targetPubHex = publicKeyHex,
  ): Promise<boolean> => {
    return verifyEd25519HexSignature(targetPubHex, data, toHex(sig));
  };

  const bundle: DeterministicIdentityBundle = {
    secretSeedHex: canonicalSeedHex,
    publicKeyHex,
    dhPublicKeyHex,
    dhPrivateKeyBytes: dhSeed,
    edPrivateKey,
    edPublicKey,
    x25519PrivateKey,
    inboxSecretB64Url,
    signBytes,
    verifyBytes,
    derivePairwiseDmSecretB64Url,
  };
  fallbackOwnedBundles.add(bundle);
  return bundle;
}

export function buildMemberDhBindingBytes(
  handle: string,
  publicKeyHex: string,
  dhPublicKeyHex: string,
): Uint8Array {
  const cleanHandle = sanitizeHandle(handle);
  const cleanPub = String(publicKeyHex ?? '').trim().toLowerCase();
  const cleanDh = String(dhPublicKeyHex ?? '').trim().toLowerCase();
  return utf8(`nt98-dh-bind-v1|${cleanHandle}|${cleanPub}|${cleanDh}`);
}

export function buildFriendHandshakeBindingBytes(hs: {
  from: string;
  to?: string;
  dmChannelId: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  dmSecretB64Url: string;
  ts: number;
}): Uint8Array {
  const from = sanitizeHandle(hs.from);
  const to = hs.to ? sanitizeHandle(hs.to) : '';
  const pub = String(hs.publicKeyHex ?? '').trim().toLowerCase();
  const dh = String(hs.dhPublicKeyHex ?? '').trim().toLowerCase();
  return utf8(
    `nt98-friend-handshake-v1|${from}|${to}|${hs.dmChannelId}|${pub}|${dh}|${hs.dmSecretB64Url}|${Number(hs.ts) || 0}`,
  );
}

export async function verifyEd25519HexSignature(
  pubKeyHex: string,
  data: Uint8Array,
  sigHex: string,
): Promise<boolean> {
  const cleanPub = String(pubKeyHex ?? '').trim().toLowerCase();
  const cleanSig = String(sigHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub) || !/^[0-9a-f]{128}$/.test(cleanSig)) {
    return false;
  }
  const verifyFn = (
    relayBridge as unknown as {
      verifyEd25519Signature?: (pubHex: string, msg: Uint8Array, sig: Uint8Array) => Promise<boolean>;
    }
  ).verifyEd25519Signature;
  if (typeof verifyFn === 'function') {
    return verifyFn(cleanPub, data, fromHex(cleanSig));
  }
  try {
    const pubKey = await crypto.subtle.importKey(
      'raw',
      bs(fromHex(cleanPub)),
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      pubKey,
      bs(fromHex(cleanSig)),
      bs(data),
    );
  } catch {
    return false;
  }
}

/**
 * Deterministically derives the user's Ed25519 signing identity + X25519 ECDH keypair
 * from `secretSeedHex`, delegating to `liveRelayClient.deriveIdentityKeyBundle` when present
 * so wire receipts and pairwise DM handshakes share one canonical key schedule.
 */
export function deriveLocalIdentityBundle(secretSeedHex: string): Promise<DeterministicIdentityBundle> {
  const key = String(secretSeedHex ?? '').trim().toLowerCase() || 'empty';
  const cached = identityBundleCache.get(key);
  if (cached) return cached;

  const trimIdentityCacheIfNeeded = () => {
    while (identityBundleCache.size > 32) {
      const oldestKey = identityBundleCache.keys().next().value;
      if (!oldestKey) break;
      const evictedPromise = identityBundleCache.get(oldestKey);
      identityBundleCache.delete(oldestKey);
      void evictedPromise
        ?.then((evicted) => {
          const stillReferenced = [...identityBundleCache.values()].some((p) => p === evictedPromise);
          if (!stillReferenced && fallbackOwnedBundles.delete(evicted)) {
            try {
              evicted.dhPrivateKeyBytes?.fill(0);
            } catch {
              /* ignore */
            }
          }
        })
        .catch(() => undefined);
    }
  };

  const bridgeFn = (
    relayBridge as unknown as {
      deriveIdentityKeyBundle?: (seedHex: string) => Promise<DeterministicIdentityBundle>;
    }
  ).deriveIdentityKeyBundle;

  const promise = (typeof bridgeFn === 'function'
    ? bridgeFn(secretSeedHex).catch(() => fallbackDeriveIdentityBundle(secretSeedHex))
    : fallbackDeriveIdentityBundle(secretSeedHex)
  ).then((bundle) => {
    identityBundleCache.set(bundle.secretSeedHex, Promise.resolve(bundle));
    trimIdentityCacheIfNeeded();
    return bundle;
  });

  identityBundleCache.set(key, promise);
  trimIdentityCacheIfNeeded();
  return promise;
}

/**
 * Deterministic tie-breaker when Alice and Bob simultaneously import each other's legacy
 * friend links or exchange non-ECDH `friend_handshake` proposals:
 * 1. If `peerDhPublicKeyHex` is supplied, ECDH derivation MUST succeed (fail-closed on
 *    invalid or non-contributory X25519 keys — never silently downgrade to unauthenticated keys).
 * 2. Otherwise (legacy friend link without `dh=`), the proposal from the lexicographically
 *    smaller handle wins (with lexical comparison on `dmSecretB64Url` if handles are identical).
 */
export async function resolveCanonicalPairwiseDmSecret(params: {
  myBundle: DeterministicIdentityBundle | null;
  myHandle: string;
  peerHandle: string;
  peerDhPublicKeyHex?: string;
  existingSecretB64Url?: string;
  existingProposerHandle?: string;
  incomingSecretB64Url?: string;
  incomingProposerHandle?: string;
}): Promise<{ dmSecretB64Url: string; mode: 'ecdh' | 'handshake' }> {
  const me = sanitizeHandle(params.myHandle);
  const peer = sanitizeHandle(params.peerHandle);
  const dmId = canonicalDmChannelId(me, peer);
  const rawPeerDh = String(params.peerDhPublicKeyHex ?? '').trim().toLowerCase();

  if (rawPeerDh.length > 0) {
    if (!/^[0-9a-f]{64}$/.test(rawPeerDh)) {
      throw new Error('Rejected peer with malformed X25519 dhPublicKeyHex');
    }
    if (!params.myBundle) {
      throw new Error('Local identity bundle unavailable for pairwise ECDH');
    }
    const ecdhSecret = await params.myBundle.derivePairwiseDmSecretB64Url(
      rawPeerDh,
      `nt98-pairwise-dm-v1:${dmId}`,
    );
    if (!ecdhSecret || ecdhSecret.length < 22) {
      throw new Error('Pairwise X25519 ECDH produced empty secret');
    }
    return { dmSecretB64Url: ecdhSecret, mode: 'ecdh' };
  }

  const existing = (params.existingSecretB64Url ?? '').trim();
  const incoming = (params.incomingSecretB64Url ?? '').trim();
  if (existing && !incoming) {
    return { dmSecretB64Url: existing, mode: 'handshake' };
  }
  if (incoming && !existing) {
    return { dmSecretB64Url: incoming, mode: 'handshake' };
  }
  if (existing && incoming) {
    if (existing === incoming) {
      return { dmSecretB64Url: existing, mode: 'handshake' };
    }
    const propA = sanitizeHandle(params.existingProposerHandle || me) || me;
    const propB = sanitizeHandle(params.incomingProposerHandle || peer) || peer;
    if (propA !== propB) {
      return {
        dmSecretB64Url: propB < propA ? incoming : existing,
        mode: 'handshake',
      };
    }
    return {
      dmSecretB64Url: incoming < existing ? incoming : existing,
      mode: 'handshake',
    };
  }

  return { dmSecretB64Url: b64urlEncode(randomBytes(32)), mode: 'handshake' };
}

export function isSocialOrCallControlPayload(x: unknown): x is SocialOrCallControlPayload {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (o._ctrl === 'friend_handshake') {
    return (
      typeof o.from === 'string' &&
      typeof o.dmChannelId === 'string' &&
      typeof o.dmSecretB64Url === 'string' &&
      o.dmSecretB64Url.length >= 22
    );
  }
  if (
    o._ctrl === 'call_ring' ||
    o._ctrl === 'call_accept' ||
    o._ctrl === 'call_decline' ||
    o._ctrl === 'call_hangup'
  ) {
    return (
      typeof o.callId === 'string' &&
      typeof o.from === 'string' &&
      typeof o.roomId === 'string'
    );
  }
  return false;
}

export function packAppFallbackControlText(payload: SocialOrCallControlPayload): string {
  return JSON.stringify({ __nt98_ctrl__: payload });
}

export function unpackAppFallbackControlText(
  msgId: string,
  text: string,
): SocialOrCallControlPayload | null {
  if (!msgId.startsWith(SOCIAL_CTRL_MSG_PREFIX) && !text.includes('"__nt98_ctrl__"')) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { __nt98_ctrl__?: unknown };
    if (isSocialOrCallControlPayload(parsed?.__nt98_ctrl__)) {
      return parsed.__nt98_ctrl__;
    }
  } catch {
    /* not a control wrapper */
  }
  return null;
}

/**
 * Strict Room-Scoped WebRTC Media Filter (Fixes P0-04 Cross-Room Bleed):
 * - When `!activeVoiceRoomId` (not in a call), returns `[]` — NEVER passes `'screen'`, `'camera'`, or `'voice'`.
 * - In a 1-on-1 DM call (`dm:<a>:<b>`), allows ONLY the single DM peer (and blocks them if they are
 *   known to be in a different server voice room while our DM call is still outgoing_ringing).
 * - In a server voice room, allows ONLY peers whose known `voiceRoomId === activeVoiceRoomId` (or
 *   explicitly tagged with `callRoomId === activeVoiceRoomId` by `WebRtcPeerMesh`).
 */
export function filterRoomScopedRemoteStreams(params: {
  rawStreams: RemoteMediaTrackEntry[];
  activeVoiceRoomId: string | null;
  localHandle: string;
  callPhase: CallSessionState['phase'];
  presenceByWorkspace: Record<string, Record<string, PresenceMemberState>>;
  presenceStaleMs: number;
  nowMs?: number;
  getMeshPeerCallRoomId?: (peerHandle: string) => string | null | undefined;
}): RemoteMediaTrackEntry[] {
  const {
    rawStreams,
    activeVoiceRoomId,
    localHandle,
    callPhase,
    presenceByWorkspace,
    presenceStaleMs,
    getMeshPeerCallRoomId,
  } = params;
  if (!activeVoiceRoomId || rawStreams.length === 0) {
    return [];
  }
  const now = params.nowMs ?? Date.now();
  const me = sanitizeHandle(localHandle);
  const isDmCall = activeVoiceRoomId.startsWith('dm:');
  const expectedDmPeer = isDmCall
    ? activeVoiceRoomId
        .slice(3)
        .split(':')
        .find((p) => p && p !== me) ?? null
    : null;

  return rawStreams.filter((entry) => {
    const peer = sanitizeHandle(entry.peerHandle);
    if (!peer || peer === me) return false;

    const entryRoom = (entry as RemoteMediaTrackEntry & { callRoomId?: string | null }).callRoomId;
    if (entryRoom === activeVoiceRoomId) {
      return true;
    }

    const meshRoom = getMeshPeerCallRoomId?.(peer);
    if (meshRoom === activeVoiceRoomId) {
      return true;
    }

    // Check fresh presence across workspaces (including invisible users who explicitly joined a voice room)
    let sawFreshInActiveRoom = false;
    let sawFreshInOtherRoom = false;
    let sawAnyFreshPresence = false;
    for (const wsMap of Object.values(presenceByWorkspace)) {
      const p = wsMap[peer];
      if (!p) continue;
      const fresh = p.lastSeenMs > 0 && now - p.lastSeenMs < presenceStaleMs;
      if (fresh && (p.online || p.presenceStatus === 'invisible' || Boolean(p.voiceRoomId))) {
        sawAnyFreshPresence = true;
        if (p.voiceRoomId === activeVoiceRoomId) {
          sawFreshInActiveRoom = true;
        } else if (p.voiceRoomId && p.voiceRoomId !== activeVoiceRoomId) {
          sawFreshInOtherRoom = true;
        }
      }
    }

    if (typeof entryRoom === 'string' && entryRoom.length > 0 && entryRoom !== activeVoiceRoomId) {
      return false;
    }

    if (sawFreshInActiveRoom) {
      return true;
    }

    if (typeof meshRoom === 'string' && meshRoom.length > 0 && meshRoom !== activeVoiceRoomId) {
      return false;
    }

    if (isDmCall) {
      if (peer !== expectedDmPeer) return false;
      if (callPhase === 'active') return true;
      if (sawFreshInOtherRoom) return false;
      return true;
    }

    if (sawAnyFreshPresence) {
      // Peer is online in the server, and their voiceRoomId is null or a DIFFERENT room -> BLOCK!
      return false;
    }
    // If meshRoom was explicitly null (idle peer), block; otherwise wait for presence/callRoomId confirmation
    if (meshRoom === null) return false;
    return false;
  });
}

/* Android native bridge (`window.__NT98_ANDROID__`) & `deviceManager` audio routing helpers */

interface AndroidJsBridgeLike {
  setCallActive?: (active: boolean, title: string) => void;
  setCallRinging?: (ringing: boolean, title: string, callerHandle: string) => void;
  consumePendingCallActionJson?: () => string;
  listAudioRoutes?: () => string;
  setAudioRoute?: (route: string) => string;
}

function getAndroidNativeBridge(): AndroidJsBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __NT98_ANDROID__?: AndroidJsBridgeLike };
  return w.__NT98_ANDROID__ ?? null;
}

const VALID_AUDIO_ROUTES: ReadonlyArray<AudioOutputRouteId> = ['speaker', 'earpiece', 'bluetooth'];

export function queryAvailableAndroidAudioRoutes(deviceMgr?: unknown): AudioOutputRouteId[] {
  const dm = deviceMgr as { listAndroidAudioRoutes?: () => AudioOutputRouteId[] } | undefined;
  if (typeof dm?.listAndroidAudioRoutes === 'function') {
    try {
      const list = dm.listAndroidAudioRoutes().filter((r) => VALID_AUDIO_ROUTES.includes(r));
      if (list.length > 0) return list;
    } catch {
      /* fall through */
    }
  }
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.listAudioRoutes === 'function') {
    try {
      const parsed = JSON.parse(bridge.listAudioRoutes()) as unknown;
      if (Array.isArray(parsed)) {
        const valid = parsed
          .map((x) => String(x).toLowerCase() as AudioOutputRouteId)
          .filter((r) => VALID_AUDIO_ROUTES.includes(r));
        if (valid.length > 0) return valid;
      }
    } catch {
      /* fall through */
    }
  }
  return ['speaker', 'earpiece'];
}

export function applyAndroidAudioOutputRoute(
  route: AudioOutputRouteId,
  deviceMgr?: unknown,
): AudioOutputRouteId {
  const safe: AudioOutputRouteId = VALID_AUDIO_ROUTES.includes(route) ? route : 'speaker';
  const dm = deviceMgr as { setAndroidAudioRoute?: (r: AudioOutputRouteId) => AudioOutputRouteId } | undefined;
  if (typeof dm?.setAndroidAudioRoute === 'function') {
    try {
      const res = dm.setAndroidAudioRoute(safe);
      if (VALID_AUDIO_ROUTES.includes(res)) return res;
    } catch {
      /* fall through */
    }
  }
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.setAudioRoute === 'function') {
    try {
      const applied = String(bridge.setAudioRoute(safe) || safe).toLowerCase() as AudioOutputRouteId;
      if (VALID_AUDIO_ROUTES.includes(applied)) return applied;
    } catch {
      /* ignore */
    }
  }
  return safe;
}

export function notifyAndroidNativeCallActive(active: boolean, title: string): void {
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.setCallActive === 'function') {
    try {
      bridge.setCallActive(Boolean(active), String(title || 'AGORA98 E2EE Call'));
    } catch {
      /* ignore */
    }
  }
}

export function notifyAndroidNativeCallRinging(
  ringing: boolean,
  title = 'Incoming AGORA98 Call',
  callerHandle = '',
): void {
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.setCallRinging === 'function') {
    try {
      bridge.setCallRinging(Boolean(ringing), String(title), String(callerHandle));
    } catch {
      /* ignore */
    }
  }
}

export function consumePendingAndroidCallAction(): {
  action: 'accept' | 'decline';
  callerHandle: string;
  actionId?: string;
} | null {
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.consumePendingCallActionJson !== 'function') return null;
  try {
    const raw = bridge.consumePendingCallActionJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      action?: unknown;
      callerHandle?: unknown;
      actionId?: unknown;
    };
    if (parsed?.action === 'accept' || parsed?.action === 'decline') {
      return {
        action: parsed.action,
        callerHandle: typeof parsed.callerHandle === 'string' ? parsed.callerHandle : '',
        ...(typeof parsed.actionId === 'string' && parsed.actionId
          ? { actionId: parsed.actionId }
          : {}),
      };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export { b64decode, b64encode };
