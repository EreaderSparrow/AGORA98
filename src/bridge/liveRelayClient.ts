/* ==========================================================================
   NT98 — Live Blind-Relay E2EE Client (HTTP + SSE, real WebCrypto)
   --------------------------------------------------------------------------
   Talks to `server/nt98-blind-relay.mjs` (PHASE_1_5_CONTRACTS.md §2):
     GET  /health                      -> relay probe
     GET  /v1/blind/stream?tags&client -> SSE `event: envelope` fan-out (<=16 tags)
     POST /v1/blind/publish            -> opaque `BlindWireEnvelope` (payload_b64 ONLY)
     POST /v1/blind/p2p-chunk          -> bounded in-RAM encrypted chunk (0 B disk)
     GET  /v1/blind/p2p-chunk/:id/:i   -> fetch chunk
     DELETE /v1/blind/p2p-transfer/:id -> instant purge
     GET  /v1/blind/inspect            -> zero-plaintext audit

   Byte-exact with `server/nt98-wire-ref.mjs` (the executable wire reference):
     - Exporters: HKDF-SHA256(secret, salt = "", info = label || 0x00 || ctx)
     - Epoch secret: exporter(groupRoot, "nt98-epoch-secret", be64(epoch), 32)
     - Routing tag: exporter(es, "nt98-blind-route-v1", be64(epoch), 16) -> 32 hex
     - KeystrokeDatagramV1: 26B AAD header + ChaCha20-Poly1305 + 16B tag, 12B
       stateless nonce `leaf_be32 || seq_be64` (pure-JS RFC 8439 since WebCrypto
       has no ChaCha), O(1) `monotonic_seq <= high_watermark` drop BEFORE decrypt.
     - App msgs / receipts / commits / offers: AES-256-GCM (WebCrypto), 12B random
       IV prefix, AAD `nt98-<kind>-v1 || be64(epoch)`.
     - SFrame (see liveMediaWebAudio.ts): AES-128-GCM, 20B header, [E, E-1, E-2].

   Honest scope: the "group root" is a pre-shared lab secret (`?secret=` or
   `nt98-lab`) standing in for MLS epoch secrets — the relay never sees it.
   The native Rust path (src-tauri) replaces it with real OpenMLS exporters.
   ========================================================================== */

import {
  type BlindWireEnvelope,
  KEYSTROKE_WIRE,
  type KeystrokeWireDissection,
  type LiveRelayStatus,
  MLS_EXPORTER_LABELS,
  type MlsExporterPreviewSet,
  type RelayInspectSnapshot,
  type ServerRoleLabel,
} from '../types/nt98';

/* --------------------------------------------------------------------------
   Byte helpers
   -------------------------------------------------------------------------- */

const enc = new TextEncoder();
const dec = new TextDecoder();
const EMPTY = new Uint8Array(0);

/** WebCrypto in TS 5.9 wants `ArrayBufferView<ArrayBuffer>`; our byte views are always real ArrayBuffers. */
export function bs(a: Uint8Array): BufferSource {
  return a as unknown as BufferSource;
}

export function utf8(s: string): Uint8Array {
  return enc.encode(s);
}
export function fromUtf8(b: Uint8Array): string {
  return dec.decode(b);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function be32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

export function be64(n: number | bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

export function toHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function b64encode(b: Uint8Array): string {
  let s = '';
  const STEP = 0x8000;
  for (let i = 0; i < b.length; i += STEP) {
    s += String.fromCharCode(...b.subarray(i, Math.min(b.length, i + STEP)));
  }
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function formatHmsLocal(ms: number): string {
  const d = new Date(ms);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}

/* --------------------------------------------------------------------------
   WebCrypto primitives (HKDF-SHA256, SHA-256, AES-GCM)
   -------------------------------------------------------------------------- */

export function webCryptoAvailable(): boolean {
  return typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.getRandomValues === 'function';
}

export async function hkdfBytes(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  len: number,
): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', bs(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: bs(salt), info: bs(info) },
    k,
    len * 8,
  );
  return new Uint8Array(bits);
}

/** `MLS-Exporter(label, ctx, len)` stand-in: HKDF(secret, "", label || 0x00 || ctx). */
export async function exporter(
  secret: Uint8Array,
  label: string,
  context: Uint8Array,
  len: number,
): Promise<Uint8Array> {
  return hkdfBytes(secret, EMPTY, concatBytes(utf8(label), new Uint8Array([0]), context), len);
}

export async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bs(concatBytes(...parts))));
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bs(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function aesGcmSealBytes(
  key: CryptoKey,
  aad: Uint8Array,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bs(iv), additionalData: bs(aad) }, key, bs(plain)),
  );
  return concatBytes(iv, ct);
}

export async function aesGcmOpenBytes(
  key: CryptoKey,
  aad: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bs(sealed.subarray(0, 12)), additionalData: bs(aad) },
    key,
    bs(sealed.subarray(12)),
  );
  return new Uint8Array(pt);
}

const appAad = (epoch: number, kind: string): Uint8Array => concatBytes(utf8(`nt98-${kind}-v1`), be64(epoch));

async function sealJson(key: CryptoKey, epoch: number, kind: string, obj: unknown): Promise<Uint8Array> {
  return aesGcmSealBytes(key, appAad(epoch, kind), utf8(JSON.stringify(obj)));
}

async function openJson<T>(key: CryptoKey, epoch: number, kind: string, sealed: Uint8Array): Promise<T> {
  return JSON.parse(fromUtf8(await aesGcmOpenBytes(key, appAad(epoch, kind), sealed))) as T;
}

/* --------------------------------------------------------------------------
   Pure-JS RFC 8439 ChaCha20-Poly1305 (KeystrokeDatagramV1 AEAD; ≤ 554 B/packet)
   -------------------------------------------------------------------------- */

function ld32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function chachaBlock(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  const s = new Uint32Array(16);
  s[0] = 0x61707865;
  s[1] = 0x3320646e;
  s[2] = 0x79622d32;
  s[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) s[4 + i] = ld32(key, i * 4);
  s[12] = counter >>> 0;
  s[13] = ld32(nonce, 0);
  s[14] = ld32(nonce, 4);
  s[15] = ld32(nonce, 8);
  const x = new Uint32Array(s);
  const qr = (a: number, b: number, c: number, d: number) => {
    x[a] += x[b];
    x[d] = ((x[d] ^ x[a]) << 16) | ((x[d] ^ x[a]) >>> 16);
    x[c] += x[d];
    x[b] = ((x[b] ^ x[c]) << 12) | ((x[b] ^ x[c]) >>> 20);
    x[a] += x[b];
    x[d] = ((x[d] ^ x[a]) << 8) | ((x[d] ^ x[a]) >>> 24);
    x[c] += x[d];
    x[b] = ((x[b] ^ x[c]) << 7) | ((x[b] ^ x[c]) >>> 25);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12);
    qr(1, 5, 9, 13);
    qr(2, 6, 10, 14);
    qr(3, 7, 11, 15);
    qr(0, 5, 10, 15);
    qr(1, 6, 11, 12);
    qr(2, 7, 8, 13);
    qr(3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) dv.setUint32(i * 4, (x[i] + s[i]) >>> 0, true);
  return out;
}

function chachaXor(key: Uint8Array, nonce: Uint8Array, counter: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let off = 0; off < data.length; off += 64) {
    const ks = chachaBlock(key, counter + off / 64, nonce);
    const n = Math.min(64, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
  }
  return out;
}

const P1305 = (1n << 130n) - 5n;

function leToBig(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function poly1305(otk: Uint8Array, msg: Uint8Array): Uint8Array {
  const r = leToBig(otk.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = leToBig(otk.subarray(16, 32));
  let acc = 0n;
  for (let i = 0; i < msg.length; i += 16) {
    const blk = msg.subarray(i, Math.min(i + 16, msg.length));
    const n = leToBig(blk) | (1n << BigInt(8 * blk.length));
    acc = ((acc + n) * r) % P1305;
  }
  acc = (acc + s) & ((1n << 128n) - 1n);
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    tag[i] = Number(acc & 0xffn);
    acc >>= 8n;
  }
  return tag;
}

function pad16(n: number): Uint8Array {
  return new Uint8Array((16 - (n % 16)) % 16);
}

function macData(aad: Uint8Array, ct: Uint8Array): Uint8Array {
  const lens = new Uint8Array(16);
  const dv = new DataView(lens.buffer);
  dv.setBigUint64(0, BigInt(aad.length), true);
  dv.setBigUint64(8, BigInt(ct.length), true);
  return concatBytes(aad, pad16(aad.length), ct, pad16(ct.length), lens);
}

export function chacha20Poly1305Seal(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plain: Uint8Array,
): { ct: Uint8Array; tag: Uint8Array } {
  const otk = chachaBlock(key, 0, nonce).subarray(0, 32);
  const ct = chachaXor(key, nonce, 1, plain);
  return { ct, tag: poly1305(otk, macData(aad, ct)) };
}

export function chacha20Poly1305Open(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ct: Uint8Array,
  tag: Uint8Array,
): Uint8Array {
  const otk = chachaBlock(key, 0, nonce).subarray(0, 32);
  const expect = poly1305(otk, macData(aad, ct));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= expect[i] ^ (tag[i] ?? 0);
  if (diff !== 0) throw new Error('AEAD authentication failed');
  return chachaXor(key, nonce, 1, ct);
}

/* --------------------------------------------------------------------------
   KeystrokeDatagramV1 codec (26B AAD + stateless nonce + O(1) watermark drop)
   -------------------------------------------------------------------------- */

export const KS_FLAGS = {
  ACTIVE: KEYSTROKE_WIRE.FLAG_ACTIVE_TYPING,
  BACKSPACE: KEYSTROKE_WIRE.FLAG_BACKSPACE_DELTA,
  COMMIT_CLEAR: KEYSTROKE_WIRE.FLAG_COMMIT_CLEAR,
  IDLE_EXPIRE: KEYSTROKE_WIRE.FLAG_IDLE_EXPIRE,
} as const;

export interface KsHeader {
  flags: number;
  epoch: number;
  leaf: number;
  seq: number;
  cursor: number;
  utf8Len: number;
}

export function ksNonce(leaf: number, seq: number): Uint8Array {
  return concatBytes(be32(leaf), be64(seq));
}

export function encodeKsHeader(h: KsHeader): Uint8Array {
  const b = new Uint8Array(KEYSTROKE_WIRE.HEADER_AAD_BYTES);
  const dv = new DataView(b.buffer);
  b[0] = KEYSTROKE_WIRE.MAGIC_V1;
  b[1] = h.flags & 0xff;
  dv.setBigUint64(2, BigInt(h.epoch), false);
  dv.setUint32(10, h.leaf >>> 0, false);
  dv.setBigUint64(14, BigInt(h.seq), false);
  dv.setUint16(22, h.cursor & 0xffff, false);
  dv.setUint16(24, h.utf8Len, false);
  return b;
}

export function parseKsHeader(buf: Uint8Array): KsHeader {
  if (buf.length < KEYSTROKE_WIRE.HEADER_AAD_BYTES + KEYSTROKE_WIRE.POLY1305_TAG_BYTES) {
    throw new Error('datagram too short');
  }
  if (buf[0] !== KEYSTROKE_WIRE.MAGIC_V1) throw new Error('bad magic_ver');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const utf8Len = dv.getUint16(24, false);
  if (utf8Len > KEYSTROKE_WIRE.MAX_UTF8_BYTES) throw new Error('utf8_len too large');
  if (buf.length !== KEYSTROKE_WIRE.HEADER_AAD_BYTES + utf8Len + KEYSTROKE_WIRE.POLY1305_TAG_BYTES) {
    throw new Error('length mismatch');
  }
  return {
    flags: buf[1],
    epoch: Number(dv.getBigUint64(2, false)),
    leaf: dv.getUint32(10, false),
    seq: Number(dv.getBigUint64(14, false)),
    cursor: dv.getUint16(22, false),
    utf8Len,
  };
}

/** Clamp UTF-8 to `max` bytes without splitting a code point. */
export function clampUtf8(text: string, max: number): Uint8Array {
  let bytes = utf8(text);
  if (bytes.length <= max) return bytes;
  bytes = bytes.subarray(0, max);
  let end = max;
  while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end--;
  if (end > 0 && bytes[end - 1] >= 0xc0) end--;
  return bytes.subarray(0, end);
}

export function sealKeystrokeDatagram(
  key: Uint8Array,
  p: { epoch: number; leaf: number; seq: number; flags: number; cursor: number; text: string },
): Uint8Array {
  const pt = clampUtf8(p.text, KEYSTROKE_WIRE.MAX_UTF8_BYTES);
  const header = encodeKsHeader({
    flags: p.flags,
    epoch: p.epoch,
    leaf: p.leaf,
    seq: p.seq,
    cursor: p.cursor,
    utf8Len: pt.length,
  });
  const { ct, tag } = chacha20Poly1305Seal(key, ksNonce(p.leaf, p.seq), header, pt);
  return concatBytes(header, ct, tag);
}

export function openKeystrokeDatagram(
  key: Uint8Array,
  buf: Uint8Array,
): KsHeader & { text: string } {
  const hdr = parseKsHeader(buf);
  const H = KEYSTROKE_WIRE.HEADER_AAD_BYTES;
  const ct = buf.subarray(H, H + hdr.utf8Len);
  const tag = buf.subarray(H + hdr.utf8Len);
  const pt = chacha20Poly1305Open(key, ksNonce(hdr.leaf, hdr.seq), buf.subarray(0, H), ct, tag);
  return { ...hdr, text: fromUtf8(pt) };
}

export function dissectKeystrokeWire(buf: Uint8Array): KeystrokeWireDissection {
  const hdr = parseKsHeader(buf);
  const H = KEYSTROKE_WIRE.HEADER_AAD_BYTES;
  const decoded: string[] = [];
  if (hdr.flags & KS_FLAGS.ACTIVE) decoded.push('ACTIVE_TYPING');
  if (hdr.flags & KS_FLAGS.BACKSPACE) decoded.push('BACKSPACE_DELTA');
  if (hdr.flags & KS_FLAGS.COMMIT_CLEAR) decoded.push('COMMIT_CLEAR');
  if (hdr.flags & KS_FLAGS.IDLE_EXPIRE) decoded.push('IDLE_EXPIRE');
  return {
    total_wire_bytes: buf.length,
    magic_hex: `0x${buf[0].toString(16)}`,
    flags_hex: `0x${hdr.flags.toString(16).padStart(2, '0')}`,
    flags_decoded: decoded,
    mls_epoch: hdr.epoch,
    sender_leaf: hdr.leaf,
    monotonic_seq: hdr.seq,
    cursor_pos: hdr.cursor,
    utf8_len: hdr.utf8Len,
    nonce_hex: toHex(ksNonce(hdr.leaf, hdr.seq)),
    aad_header_hex: toHex(buf.subarray(0, H)),
    ciphertext_preview_hex: toHex(buf.subarray(H, H + Math.min(hdr.utf8Len, 24))),
    poly1305_tag_hex: toHex(buf.subarray(H + hdr.utf8Len)),
  };
}

/** O(1) anti-jitter drop: `seq <= high_watermark[key]` is dropped BEFORE AEAD or DOM work. */
export class DatagramReceiver {
  private readonly watermark = new Map<string, number>();
  readonly stats = { accepted: 0, droppedStale: 0, droppedAuth: 0, droppedMalformed: 0 };

  peekWatermark(key: string): number | undefined {
    return this.watermark.get(key);
  }

  accept(
    wmKey: string,
    buf: Uint8Array,
    keyFor: (epoch: number) => Uint8Array | null,
  ):
    | { ok: true; msg: KsHeader & { text: string } }
    | { ok: false; reason: 'stale' | 'auth' | 'malformed' | 'unknown_epoch'; watermark?: number; header?: KsHeader } {
    let hdr: KsHeader;
    try {
      hdr = parseKsHeader(buf);
    } catch {
      this.stats.droppedMalformed++;
      return { ok: false, reason: 'malformed' };
    }
    const k = `${wmKey}:${hdr.leaf}`;
    const wm = this.watermark.get(k);
    if (wm !== undefined && hdr.seq <= wm) {
      this.stats.droppedStale++;
      return { ok: false, reason: 'stale', watermark: wm, header: hdr };
    }
    const key = keyFor(hdr.epoch);
    if (!key) {
      this.stats.droppedAuth++;
      return { ok: false, reason: 'unknown_epoch', header: hdr };
    }
    try {
      const msg = openKeystrokeDatagram(key, buf);
      this.watermark.set(k, hdr.seq); // advances ONLY after authentication
      this.stats.accepted++;
      return { ok: true, msg };
    } catch {
      this.stats.droppedAuth++;
      return { ok: false, reason: 'auth', header: hdr };
    }
  }
}

/* --------------------------------------------------------------------------
   Epoch key schedule (stand-in for MLS exporters)
   -------------------------------------------------------------------------- */

export interface EpochKeys {
  epoch: number;
  es: Uint8Array;
  keystrokeKey: Uint8Array;
  routeTagHex: string;
  appKey: CryptoKey;
  sframeBase: Uint8Array;
}

export async function groupRootFor(groupId: string, secret: string): Promise<Uint8Array> {
  return sha256(utf8(`nt98-lab-group-root-v1|${secret}|${groupId}`));
}

export async function deriveEpochKeys(groupRoot: Uint8Array, epoch: number): Promise<EpochKeys> {
  const es = await exporter(groupRoot, 'nt98-epoch-secret', be64(epoch), 32);
  const [keystrokeKey, routeTag, appRaw, sframeBase] = await Promise.all([
    exporter(es, MLS_EXPORTER_LABELS.KEYSTROKE_DG_V1, be64(epoch), 32),
    exporter(es, MLS_EXPORTER_LABELS.BLIND_ROUTE_V1, be64(epoch), 16),
    exporter(es, 'nt98-app-msg-v1', be64(epoch), 32),
    sha256(be64(epoch)).then((ctx) => exporter(es, MLS_EXPORTER_LABELS.SFRAME_V1, ctx, 32)),
  ]);
  return {
    epoch,
    es,
    keystrokeKey,
    routeTagHex: toHex(routeTag),
    appKey: await importAesKey(appRaw),
    sframeBase,
  };
}

/* --------------------------------------------------------------------------
   Phase 1 RBAC — nt98_acl_tree (0xF998) mirror of `verify_commit_authorization`
   -------------------------------------------------------------------------- */

export const Role = { Member: 0, Speaker: 1, ChannelMod: 2, Admin: 3, ServerOwner: 4 } as const;
export type RoleRank = (typeof Role)[keyof typeof Role];

export const Perm = {
  SEND_MESSAGE: 1 << 0,
  SEND_KEYSTROKE: 1 << 1,
  SPEAK: 1 << 2,
  STREAM_MEDIA: 1 << 3,
  OFFER_P2P_SWARM: 1 << 4,
  ADD_MEMBER: 1 << 5,
  REMOVE_MEMBER: 1 << 6,
  LOCK_CHANNEL: 1 << 7,
  ROTATE_EPOCH: 1 << 8,
  MANAGE_ROLES: 1 << 9,
  EDIT_ACL: 1 << 10,
} as const;

export function defaultPermissions(role: RoleRank): number {
  const member = Perm.SEND_MESSAGE | Perm.SEND_KEYSTROKE | Perm.OFFER_P2P_SWARM;
  const speaker = member | Perm.SPEAK | Perm.STREAM_MEDIA;
  const mod = speaker | Perm.ADD_MEMBER | Perm.REMOVE_MEMBER | Perm.LOCK_CHANNEL | Perm.ROTATE_EPOCH;
  const admin = mod | Perm.MANAGE_ROLES;
  const owner = admin | Perm.EDIT_ACL;
  return [member, speaker, mod, admin, owner][role];
}

const ROSTER_LEAVES: Record<string, number> = { operator: 0, cypher: 1, kestrel: 2, nullptr: 3 };
const ROSTER_ROLES: Record<string, RoleRank> = {
  operator: Role.ServerOwner,
  cypher: Role.ChannelMod,
  kestrel: Role.Speaker,
  nullptr: Role.Member,
};

export function sanitizeHandle(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
}

export function rosterLeafOf(handle: string): number {
  const known = ROSTER_LEAVES[handle];
  if (known !== undefined) return known;
  let h = 2166136261;
  for (let i = 0; i < handle.length; i++) h = Math.imul(h ^ handle.charCodeAt(i), 16777619) >>> 0;
  return 16 + (h % 200);
}

export function rosterHandleOfLeaf(leaf: number): string | null {
  for (const [h, l] of Object.entries(ROSTER_LEAVES)) if (l === leaf) return h;
  return null;
}

export function roleRankOf(handle: string): RoleRank {
  return ROSTER_ROLES[handle] ?? Role.Member;
}

export function roleLabelOf(handle: string): ServerRoleLabel {
  const r = roleRankOf(handle);
  if (r >= Role.Admin) return r === Role.ServerOwner ? 'OWNER' : 'MOD';
  if (r === Role.ChannelMod) return 'MOD';
  if (r === Role.Speaker) return 'SPEAKER';
  return 'MEMBER';
}

export function permissionsOf(handle: string): number {
  return defaultPermissions(roleRankOf(handle));
}

export type AclAction =
  | { type: 'RotateEpoch' }
  | { type: 'RemoveMember'; target: string }
  | { type: 'SetRole'; target: string; newRole: RoleRank };

export type AclVerdict = { ok: true; summary: string } | { ok: false; error: string };

export function verifyCommitAuthorization(actor: string, action: AclAction): AclVerdict {
  const rank = roleRankOf(actor);
  const perms = permissionsOf(actor);
  const leaf = rosterLeafOf(actor);
  const deny = (m: string): AclVerdict => ({ ok: false, error: `PermissionDenied: leaf#${leaf} @${actor} [${roleLabelOf(actor)}] ${m}` });
  const need = (flag: number, what: string): AclVerdict | null =>
    (perms & flag) === flag ? null : deny(`lacks ${what}`);
  switch (action.type) {
    case 'RotateEpoch':
      return need(Perm.ROTATE_EPOCH, 'ROTATE_EPOCH (0x100)') ?? {
        ok: true,
        summary: `leaf#${leaf} holds ROTATE_EPOCH — O(log N) TreeKEM commit authorized`,
      };
    case 'RemoveMember': {
      const r = need(Perm.REMOVE_MEMBER, 'REMOVE_MEMBER (0x40) kick');
      if (r) return r;
      const tRank = roleRankOf(action.target);
      if (!(rank > tRank)) return deny(`cannot kick equal/higher rank @${action.target} [${roleLabelOf(action.target)}]`);
      return { ok: true, summary: `leaf#${leaf} outranks @${action.target} — Remove proposal authorized` };
    }
    case 'SetRole': {
      const r = need(Perm.MANAGE_ROLES, 'MANAGE_ROLES (0x200)');
      if (r) return r;
      if (action.newRole === Role.ServerOwner) return deny('escalation to ServerOwner denied');
      return { ok: true, summary: `SetRole authorized` };
    }
    default:
      return deny('unknown action');
  }
}

export function treePathNodes(leafCount: number): number {
  return leafCount <= 1 ? 0 : Math.ceil(Math.log2(leafCount));
}

/* --------------------------------------------------------------------------
   Phase 4 — zero-cache P2P chunk crypto (AES-256-GCM, nt98-p2p-swarm-v1)
   -------------------------------------------------------------------------- */

export interface SwarmKeys {
  transferId: string;
  chunkKey: CryptoKey;
  hmacKey: CryptoKey;
}

export const P2P_CHUNK_BYTES = 128 * 1024;
export const P2P_SLIDING_WINDOW = 16;

export async function deriveSwarmKeys(keys: EpochKeys, transferId: string): Promise<SwarmKeys> {
  const swarmSecret = await exporter(keys.es, MLS_EXPORTER_LABELS.P2P_SWARM_V1, utf8(transferId), 32);
  const chunkRaw = await hkdfBytes(swarmSecret, utf8(transferId), utf8('nt98-p2p-chunk'), 32);
  const macRaw = await hkdfBytes(swarmSecret, EMPTY, utf8('nt98-p2p-bao-hmac'), 32);
  return {
    transferId,
    chunkKey: await importAesKey(chunkRaw),
    hmacKey: await crypto.subtle.importKey('raw', bs(macRaw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  };
}

function chunkNonce(index: number): Uint8Array {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setBigUint64(0, BigInt(index), true); // chunk_index, 12B LE
  return n;
}

export async function sealSwarmChunk(sk: SwarmKeys, index: number, plain: Uint8Array): Promise<Uint8Array> {
  const aad = utf8(`nt98-p2p-swarm-v1|${sk.transferId}|${index}`);
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: bs(chunkNonce(index)), additionalData: bs(aad) },
      sk.chunkKey,
      bs(plain),
    ),
  );
}

export async function openSwarmChunk(sk: SwarmKeys, index: number, sealed: Uint8Array): Promise<Uint8Array> {
  const aad = utf8(`nt98-p2p-swarm-v1|${sk.transferId}|${index}`);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bs(chunkNonce(index)), additionalData: bs(aad) },
      sk.chunkKey,
      bs(sealed),
    ),
  );
}

/** Keyed Bao-style leaf hash: HMAC-SHA256(index || SHA-256(chunk)) — index-bound, plaintext-hash never exposed. */
export async function swarmLeafHashHex(sk: SwarmKeys, index: number, plain: Uint8Array): Promise<string> {
  const inner = await sha256(plain);
  const mac = await crypto.subtle.sign('HMAC', sk.hmacKey, bs(concatBytes(be64(index), inner)));
  return toHex(new Uint8Array(mac));
}

/* --------------------------------------------------------------------------
   Identity (`?handle=`), relay discovery & shared constants
   -------------------------------------------------------------------------- */

export const DEFAULT_RELAY_URL = 'http://127.0.0.1:4198';
export const KNOWN_HANDLES = ['operator', 'cypher', 'kestrel', 'nullptr'] as const;

export function resolveLocalHandle(): string {
  try {
    const q = new URLSearchParams(window.location.search).get('handle');
    if (q) {
      const h = sanitizeHandle(q);
      if (h) {
        try {
          sessionStorage.setItem('nt98.handle', h);
          localStorage.setItem('nt98.lastHandle', h);
        } catch {
          /* storage may be blocked */
        }
        return h;
      }
    }
    const s = sessionStorage.getItem('nt98.handle');
    if (s) return sanitizeHandle(s) || 'operator';
  } catch {
    /* ignore */
  }
  return 'operator';
}

function buildHandleUrl(handle: string): string {
  const u = new URL(window.location.href);
  u.searchParams.set('handle', handle);
  return u.toString();
}

export function switchHandleAndReload(handle: string): void {
  const h = sanitizeHandle(handle);
  if (!h) return;
  try {
    sessionStorage.setItem('nt98.handle', h);
  } catch {
    /* ignore */
  }
  window.location.href = buildHandleUrl(h);
}

export function openPeerWindow(handle: string): void {
  const h = sanitizeHandle(handle);
  if (!h) return;
  window.open(buildHandleUrl(h), '_blank');
}

function labSecret(): string {
  try {
    return new URLSearchParams(window.location.search).get('secret') || 'nt98-lab';
  } catch {
    return 'nt98-lab';
  }
}

async function fetchJson<T>(url: string, timeoutMs = 1500, init?: RequestInit): Promise<T | null> {
  const ctl = new AbortController();
  const t = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    window.clearTimeout(t);
  }
}

/* --------------------------------------------------------------------------
   Inbound event payloads
   -------------------------------------------------------------------------- */

export interface InboundKeystroke {
  groupId: string;
  wireLeaf: number;
  rosterLeaf: number;
  handle: string;
  seq: number;
  epoch: number;
  flags: number;
  cursor: number;
  text: string;
  isBackspace: boolean;
  isCommitClear: boolean;
  wireBytes: number;
  dissection: KeystrokeWireDissection;
}

export interface InboundStale {
  groupId: string;
  wireLeaf: number;
  seq: number;
  watermark: number;
}

export interface InboundAppMessage {
  groupId: string;
  id: string;
  from: string;
  leaf: number;
  text: string;
  ts: number;
  epoch: number;
}

export interface InboundReceipt {
  groupId: string;
  messageId: string;
  readerHandle: string;
  readerLeaf: number;
  renderedAtMs: number;
  badge: string;
  signed: boolean;
}

export interface InboundCommit {
  groupId: string;
  epoch: number;
  from: string | null;
  authorized: boolean;
  opaque: boolean;
  detail: string;
}

export interface InboundSframe {
  groupId: string;
  epoch: number;
  packets: Uint8Array[];
}

export interface P2pControlMsg {
  type: 'offer' | 'accept' | 'ack' | 'done' | 'abort';
  transfer_id: string;
  from: string;
  [k: string]: unknown;
}

export interface InboundRbac {
  groupId: string;
  actor: string;
  action: AclAction;
  from: string;
}

export interface LiveHandlers {
  onStatus: (s: LiveRelayStatus) => void;
  onKeystroke: (k: InboundKeystroke) => void;
  onStale: (s: InboundStale) => void;
  onAppMessage: (m: InboundAppMessage) => void;
  onPresence: (p: { handle: string; wireLeaf: number; groupId: string }) => void;
  onReceipt: (r: InboundReceipt) => void;
  onCommit: (c: InboundCommit) => void;
  onEpoch: (groupId: string, epoch: number) => void;
  onSframe: (f: InboundSframe) => void;
  onP2pControl: (groupId: string, m: P2pControlMsg) => void;
  onP2pChunkReady: (e: { groupId: string; transferId: string; index: number; total: number; baoHex: string }) => void;
  onP2pVanish: (e: { groupId: string; transferId: string; reason: string }) => void;
  onRbac: (r: InboundRbac) => void;
  onPublished: (e: { kind: string; bytes: number; ok: boolean }) => void;
}

const MAX_SSE_TAGS = 16;

interface GroupState {
  epoch: number;
}

/* --------------------------------------------------------------------------
   The live client
   -------------------------------------------------------------------------- */

export class LiveRelayClient {
  readonly handle: string;
  readonly rosterLeaf: number;
  readonly wireLeaf: number;
  readonly nonce: string;
  readonly secret: string;

  private handlers: Partial<LiveHandlers> = {};
  private base: string | null = null;
  private es: EventSource | null = null;
  private subSig = '';
  private refreshing = false;
  private refreshQueued = false;
  private healthTimer: number | null = null;
  private healthFails = 0;
  private groups = new Map<string, GroupState>();
  private roots = new Map<string, Uint8Array>();
  private keyCache = new Map<string, EpochKeys>();
  private tagMap = new Map<string, string>(); // tag -> groupId (current subscription)
  private focus: { active?: string; general?: string; voice?: string } = {};
  private seqCounter = 0;
  private readonly receiver = new DatagramReceiver();
  private leafHandles = new Map<number, string>();
  private edKey: CryptoKeyPair | null = null;
  private started = false;
  status: LiveRelayStatus;

  constructor(handle: string) {
    this.handle = handle;
    this.rosterLeaf = rosterLeafOf(handle);
    const session16 = new Uint16Array(1);
    crypto.getRandomValues(session16);
    // Wire leaf = roster leaf (hi 16) | per-tab session (lo 16) => unique stateless nonces per tab
    this.wireLeaf = ((this.rosterLeaf << 16) | session16[0]) >>> 0;
    this.nonce = toHex(randomBytes(12));
    this.secret = labSecret();
    this.status = {
      mode: 'SIM',
      baseUrl: null,
      portLabel: 'SIM',
      connecting: true,
      lastError: null,
      activeSubscribers: 0,
      routedEnvelopes: 0,
      routedDatagrams: 0,
      routedSframePackets: 0,
      routedP2pChunks: 0,
      casConflictsRejected: 0,
      relayRssMb: 0,
      subscribedTagCount: 0,
    };
  }

  setHandlers(h: Partial<LiveHandlers>): void {
    this.handlers = h;
  }

  isLive(): boolean {
    return this.status.mode === 'LIVE' && this.base !== null;
  }

  get stats() {
    return this.receiver.stats;
  }

  /* ----- group registry / epochs ----- */

  registerGroup(groupId: string, epoch: number): void {
    if (!this.groups.has(groupId)) this.groups.set(groupId, { epoch });
  }

  getEpoch(groupId: string): number {
    return this.groups.get(groupId)?.epoch ?? 1;
  }

  setFocus(f: { active?: string; general?: string; voice?: string | null }): void {
    this.focus = { ...this.focus, ...f, voice: f.voice === null ? undefined : (f.voice ?? this.focus.voice) };
    void this.refreshSubscription();
  }

  private async rootFor(groupId: string): Promise<Uint8Array> {
    let r = this.roots.get(groupId);
    if (!r) {
      r = await groupRootFor(groupId, this.secret);
      this.roots.set(groupId, r);
    }
    return r;
  }

  async keysFor(groupId: string, epoch: number): Promise<EpochKeys> {
    const id = `${groupId}:${epoch}`;
    let k = this.keyCache.get(id);
    if (!k) {
      k = await deriveEpochKeys(await this.rootFor(groupId), epoch);
      this.keyCache.set(id, k);
      if (this.keyCache.size > 600) {
        const first = this.keyCache.keys().next().value;
        if (first) this.keyCache.delete(first);
      }
    }
    return k;
  }

  private keysSync(groupId: string, epoch: number): EpochKeys | undefined {
    return this.keyCache.get(`${groupId}:${epoch}`);
  }

  async exportersPreview(groupId: string, epoch: number): Promise<MlsExporterPreviewSet> {
    const k = await this.keysFor(groupId, epoch);
    const p2p = await exporter(k.es, MLS_EXPORTER_LABELS.P2P_SWARM_V1, utf8('transfer-id-preview'), 32);
    return {
      epoch,
      sframeBaseSecretHex: toHex(k.sframeBase),
      keystrokeDgKeyHex: toHex(k.keystrokeKey),
      p2pSwarmSecretHex: toHex(p2p),
      blindRoutingTagHex: k.routeTagHex,
    };
  }

  /** Adopt a strictly higher, authenticated epoch (late join / peer rotation). */
  noteAuthenticatedEpoch(groupId: string, epoch: number): void {
    const g = this.groups.get(groupId);
    if (!g || epoch <= g.epoch) return;
    g.epoch = epoch;
    this.handlers.onEpoch?.(groupId, epoch);
    void this.refreshSubscription();
  }

  /** Window check: accept [E-2, E+8] (3-epoch ring + bounded look-ahead). */
  private epochAcceptable(groupId: string, epoch: number): boolean {
    const e = this.getEpoch(groupId);
    return epoch >= e - 2 && epoch <= e + 8;
  }

  /* ----- lifecycle ----- */

  private emitStatus(patch: Partial<LiveRelayStatus>): void {
    this.status = { ...this.status, ...patch };
    this.handlers.onStatus?.(this.status);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (!webCryptoAvailable()) {
      this.emitStatus({
        mode: 'SIM',
        connecting: false,
        lastError: 'crypto.subtle unavailable (insecure context) — LOCAL SIM MODE',
      });
      return;
    }
    void this.connectCycle();
    this.healthTimer = window.setInterval(() => void this.healthTick(), 4000);
  }

  stop(): void {
    this.started = false;
    if (this.healthTimer !== null) window.clearInterval(this.healthTimer);
    this.healthTimer = null;
    this.es?.close();
    this.es = null;
  }

  private candidateBases(): string[] {
    const out: string[] = [];
    try {
      const q = new URLSearchParams(window.location.search).get('relay');
      if (q) out.push(q.replace(/\/+$/, ''));
    } catch {
      /* ignore */
    }
    if (/^https?:$/.test(window.location.protocol)) out.push(window.location.origin);
    out.push(DEFAULT_RELAY_URL);
    return [...new Set(out)];
  }

  private async probe(): Promise<string | null> {
    for (const cand of this.candidateBases()) {
      const h = await fetchJson<{ ok?: boolean; service?: string }>(`${cand}/health`, 1200);
      if (h?.ok && h.service === 'nt98-blind-relay') return cand;
    }
    return null;
  }

  private async connectCycle(): Promise<void> {
    const found = await this.probe();
    if (!found) {
      this.emitStatus({
        mode: 'SIM',
        baseUrl: null,
        portLabel: 'SIM',
        connecting: false,
        lastError: 'No Blind Relay reachable (:4198) — autonomous peer simulator active',
      });
      return;
    }
    this.base = found;
    await this.discoverEpochs();
    this.subSig = '';
    const ok = await this.refreshSubscription(true);
    if (!ok) {
      this.base = null;
      this.emitStatus({ mode: 'SIM', connecting: false, lastError: 'SSE subscribe failed' });
      return;
    }
    const url = new URL(found);
    this.emitStatus({
      mode: 'LIVE',
      baseUrl: found,
      portLabel: url.port || (url.protocol === 'https:' ? '443' : '80'),
      connecting: false,
      lastError: null,
    });
    void this.sendHello();
    void this.healthTick();
  }

  private async healthTick(): Promise<void> {
    if (!this.started) return;
    if (!this.base) {
      await this.connectCycle();
      return;
    }
    const h = await fetchJson<{
      ok: boolean;
      active_subscribers: number;
      routed_envelopes: number;
      routed_datagrams: number;
      routed_sframe_packets: number;
      routed_p2p_chunks: number;
      cas_epoch_conflicts_rejected: number;
      memory_rss_mb: number;
    }>(`${this.base}/health`, 1500);
    if (!h?.ok) {
      this.healthFails++;
      if (this.healthFails >= 2) {
        this.healthFails = 0;
        this.es?.close();
        this.es = null;
        this.subSig = '';
        this.base = null;
        this.emitStatus({
          mode: 'SIM',
          baseUrl: null,
          portLabel: 'SIM',
          lastError: 'Relay lost — LOCAL SIM MODE (auto-reconnecting)',
        });
      }
      return;
    }
    this.healthFails = 0;
    this.emitStatus({
      activeSubscribers: h.active_subscribers,
      routedEnvelopes: h.routed_envelopes,
      routedDatagrams: h.routed_datagrams,
      routedSframePackets: h.routed_sframe_packets,
      routedP2pChunks: h.routed_p2p_chunks,
      casConflictsRejected: h.cas_epoch_conflicts_rejected,
      relayRssMb: h.memory_rss_mb,
    });
    if (this.status.mode !== 'LIVE') this.emitStatus({ mode: 'LIVE' });
  }

  /** Late-join epoch discovery: match relay `active_routing_tags` against tags of E0..E0+48. */
  private async discoverEpochs(): Promise<void> {
    if (!this.base) return;
    const insp = await fetchJson<RelayInspectSnapshot>(`${this.base}/v1/blind/inspect`, 2000);
    if (!insp || insp.active_routing_tags.length === 0) return;
    const live = new Set(insp.active_routing_tags);
    for (const [groupId, g] of this.groups) {
      let best = g.epoch;
      for (let e = g.epoch; e <= g.epoch + 48; e++) {
        const k = await this.keysFor(groupId, e);
        if (live.has(k.routeTagHex)) best = e;
      }
      if (best > g.epoch) {
        g.epoch = best;
        this.handlers.onEpoch?.(groupId, best);
      }
    }
  }

  /* ----- SSE subscription (<= 16 tags; new stream opens before old one closes) ----- */

  private async desiredTags(): Promise<{ tags: string[]; map: Map<string, string> }> {
    const want: Array<{ g: string; e: number }> = [];
    const f = this.focus;
    // Focus groups first so they survive the 16-tag cap: E (+E+1, +E-1 for voice)
    for (const g of [f.active, f.general, f.voice]) {
      if (!g || !this.groups.has(g)) continue;
      const e = this.getEpoch(g);
      want.push({ g, e }, { g, e: e + 1 });
      if (g === f.voice && e > 1) want.push({ g, e: e - 1 });
    }
    for (const g of this.groups.keys()) want.push({ g, e: this.getEpoch(g) });
    const tags: string[] = [];
    const map = new Map<string, string>();
    for (const w of want) {
      const k = await this.keysFor(w.g, w.e);
      if (!map.has(k.routeTagHex)) {
        map.set(k.routeTagHex, w.g);
        tags.push(k.routeTagHex);
      }
      if (tags.length >= MAX_SSE_TAGS) break;
    }
    return { tags, map };
  }

  private async refreshSubscription(force = false): Promise<boolean> {
    if (!this.base) return false;
    if (this.refreshing) {
      this.refreshQueued = true;
      return true;
    }
    this.refreshing = true;
    try {
      const { tags, map } = await this.desiredTags();
      const sig = tags.slice().sort().join(',');
      if (!force && sig === this.subSig && this.es) return true;
      const url = `${this.base}/v1/blind/stream?tags=${tags.join(',')}&client=${this.nonce}`;
      const next = new EventSource(url);
      const ready = await new Promise<boolean>((resolve) => {
        const t = window.setTimeout(() => resolve(false), 3000);
        next.addEventListener('ready', () => {
          window.clearTimeout(t);
          resolve(true);
        });
        next.onerror = () => {
          /* EventSource auto-reconnects; readiness timeout covers the first connect */
        };
      });
      if (!ready) {
        next.close();
        return false;
      }
      next.addEventListener('envelope', (ev) => {
        void this.onEnvelopeRaw((ev as MessageEvent<string>).data);
      });
      const old = this.es;
      this.es = next;
      this.tagMap = map;
      this.subSig = sig;
      this.emitStatus({ subscribedTagCount: tags.length });
      if (old) old.close();
      return true;
    } finally {
      this.refreshing = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        void this.refreshSubscription();
      }
    }
  }

  /* ----- publish helpers ----- */

  private async publishRaw(
    groupId: string,
    kind: BlindWireEnvelope['kind'],
    epoch: number,
    tagEpoch: number,
    payload: Uint8Array,
    extra: Record<string, unknown> = {},
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    if (!this.base) return { status: 0, json: null };
    const keys = await this.keysFor(groupId, tagEpoch);
    try {
      const res = await fetch(`${this.base}/v1/blind/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: keys.routeTagHex,
          sender_nonce: this.nonce,
          kind,
          epoch,
          payload_b64: b64encode(payload),
          ...extra,
        }),
      });
      let json: Record<string, unknown> | null = null;
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        /* non-JSON */
      }
      this.handlers.onPublished?.({ kind, bytes: payload.length, ok: res.ok });
      return { status: res.status, json };
    } catch {
      this.handlers.onPublished?.({ kind, bytes: payload.length, ok: false });
      return { status: 0, json: null };
    }
  }

  /* ----- outbound API ----- */

  nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  async sendKeystroke(
    groupId: string,
    text: string,
    cursor: number,
    isBackspace: boolean,
    committed: boolean,
  ): Promise<{ dissection: KeystrokeWireDissection; seq: number } | null> {
    if (!this.isLive()) return null;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    let flags = committed ? KS_FLAGS.COMMIT_CLEAR : KS_FLAGS.ACTIVE;
    if (isBackspace) flags |= KS_FLAGS.BACKSPACE;
    const seq = this.nextSeq();
    const wire = sealKeystrokeDatagram(keys.keystrokeKey, {
      epoch,
      leaf: this.wireLeaf,
      seq,
      flags,
      cursor,
      text: committed ? '' : text,
    });
    void this.publishRaw(groupId, 'keystroke_dg', epoch, epoch, wire);
    return { dissection: dissectKeystrokeWire(wire), seq };
  }

  async sendAppMessage(groupId: string, id: string, text: string, ts: number): Promise<boolean> {
    if (!this.isLive()) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'app', {
      id,
      ch: groupId,
      from: this.handle,
      leaf: this.wireLeaf,
      text,
      ts,
    });
    const r = await this.publishRaw(groupId, 'mls_app_msg', epoch, epoch, sealed);
    return r.status === 200;
  }

  async sendHello(): Promise<void> {
    const g = this.focus.general ?? 'general-console';
    if (!this.isLive() || !this.groups.has(g)) return;
    const epoch = this.getEpoch(g);
    const keys = await this.keysFor(g, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'app', {
      id: 'hello',
      ch: g,
      from: this.handle,
      leaf: this.wireLeaf,
      text: '',
      ts: Date.now(),
      hello: true,
    });
    await this.publishRaw(g, 'mls_app_msg', epoch, epoch, sealed);
  }

  private async signReceiptBody(body: Record<string, unknown>): Promise<string | null> {
    try {
      if (!this.edKey) {
        this.edKey = (await crypto.subtle.generateKey({ name: 'Ed25519' } as unknown as AlgorithmIdentifier, false, [
          'sign',
          'verify',
        ])) as CryptoKeyPair;
      }
      const sig = await crypto.subtle.sign(
        { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
        this.edKey.privateKey,
        bs(utf8(JSON.stringify(body))),
      );
      return b64encode(new Uint8Array(sig));
    } catch {
      return null; // Ed25519 unsupported in this WebView: AEAD still authenticates the receipt
    }
  }

  /** `ViewportRenderReceiptV1` — caller guarantees the 3 predicates already hold. */
  async sendReceipt(groupId: string, messageId: string, renderedAtMs: number): Promise<boolean> {
    if (!this.isLive()) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const body = {
      message_id: messageId,
      channel_id: groupId,
      mls_epoch: epoch,
      reader_leaf_index: this.wireLeaf,
      reader_handle: this.handle,
      rendered_at_ms: renderedAtMs,
      display_badge: `✓ ${formatHmsLocal(renderedAtMs)}`,
    };
    const signature = await this.signReceiptBody(body);
    const sealed = await sealJson(keys.appKey, epoch, 'receipt', signature ? { ...body, signature } : body);
    const r = await this.publishRaw(groupId, 'viewport_receipt', epoch, epoch, sealed);
    return r.status === 200;
  }

  /** CAS-sequenced epoch commit: first commit wins, 409 => adopt `current_epoch`. */
  async sendCommit(
    groupId: string,
    leafCount: number,
  ): Promise<{ ok: boolean; epoch: number; conflict: boolean }> {
    const cur = this.getEpoch(groupId);
    if (!this.isLive()) return { ok: false, epoch: cur, conflict: false };
    const keys = await this.keysFor(groupId, cur);
    const next = cur + 1;
    const sealed = await sealJson(keys.appKey, cur, 'commit', {
      type: 'commit',
      from: this.handle,
      leaf: this.wireLeaf,
      new_epoch: next,
      path_nodes: treePathNodes(leafCount),
      ts: Date.now(),
    });
    const r = await this.publishRaw(groupId, 'mls_commit', next, cur, sealed);
    if (r.status === 200) {
      this.noteAuthenticatedEpoch(groupId, next);
      return { ok: true, epoch: next, conflict: false };
    }
    if (r.status === 409) {
      const ce = Number((r.json as { current_epoch?: number } | null)?.current_epoch ?? cur);
      this.noteAuthenticatedEpoch(groupId, ce);
      return { ok: false, epoch: Math.max(ce, cur), conflict: true };
    }
    return { ok: false, epoch: cur, conflict: false };
  }

  async sendSframePackets(groupId: string, packets: Uint8Array[]): Promise<boolean> {
    if (!this.isLive() || packets.length === 0) return false;
    const epoch = this.getEpoch(groupId);
    const parts: Uint8Array[] = [];
    for (const p of packets) {
      const len = new Uint8Array(2);
      new DataView(len.buffer).setUint16(0, p.length, false);
      parts.push(len, p);
    }
    const r = await this.publishRaw(groupId, 'sframe_media', epoch, epoch, concatBytes(...parts));
    return r.status === 200;
  }

  async sendP2pControl(groupId: string, msg: P2pControlMsg): Promise<boolean> {
    if (!this.isLive()) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'p2p', msg);
    const r = await this.publishRaw(groupId, 'p2p_offer', epoch, epoch, sealed);
    return r.status === 200;
  }

  async sendP2pVanish(groupId: string, transferId: string, reason: string): Promise<boolean> {
    if (!this.isLive()) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'p2p', {
      type: 'vanish',
      transfer_id: transferId,
      from: this.handle,
      reason,
    });
    const r = await this.publishRaw(groupId, 'p2p_vanish', epoch, epoch, sealed, { transfer_id: transferId });
    return r.status === 200;
  }

  async postP2pChunk(
    groupId: string,
    p: { transferId: string; index: number; total: number; baoHex: string; sealed: Uint8Array },
  ): Promise<boolean> {
    if (!this.isLive() || !this.base) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    try {
      const res = await fetch(`${this.base}/v1/blind/p2p-chunk`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: keys.routeTagHex,
          sender_nonce: this.nonce,
          transfer_id: p.transferId,
          chunk_index: p.index,
          total_chunks: p.total,
          bao_hash_hex: p.baoHex,
          ciphertext_b64: b64encode(p.sealed),
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async fetchP2pChunk(
    transferId: string,
    index: number,
  ): Promise<{ sealed: Uint8Array; baoHex: string } | null> {
    if (!this.base) return null;
    const j = await fetchJson<{ ciphertext_b64: string; bao_hash_hex: string }>(
      `${this.base}/v1/blind/p2p-chunk/${encodeURIComponent(transferId)}/${index}`,
      8000,
    );
    if (!j?.ciphertext_b64) return null;
    return { sealed: b64decode(j.ciphertext_b64), baoHex: j.bao_hash_hex };
  }

  async deleteP2pTransfer(transferId: string): Promise<void> {
    if (!this.base) return;
    try {
      await fetch(`${this.base}/v1/blind/p2p-transfer/${encodeURIComponent(transferId)}`, { method: 'DELETE' });
    } catch {
      /* already purged */
    }
  }

  async swarmKeysFor(groupId: string, transferId: string): Promise<SwarmKeys> {
    const keys = await this.keysFor(groupId, this.getEpoch(groupId));
    return deriveSwarmKeys(keys, transferId);
  }

  async sendRbacProposal(groupId: string, actor: string, action: AclAction): Promise<boolean> {
    if (!this.isLive()) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'rbac', { actor, action, from: this.handle, ts: Date.now() });
    const r = await this.publishRaw(groupId, 'rbac_proposal', epoch, epoch, sealed);
    return r.status === 200;
  }

  async inspect(): Promise<RelayInspectSnapshot | null> {
    if (!this.base) return null;
    return fetchJson<RelayInspectSnapshot>(`${this.base}/v1/blind/inspect`, 2000);
  }

  /** Expose handle lookup for media decrypt layer (leaf -> handle learned from presence). */
  resolveHandle(wireLeaf: number): string {
    return (
      this.leafHandles.get(wireLeaf) ??
      rosterHandleOfLeaf(wireLeaf >>> 16) ??
      `leaf#${wireLeaf >>> 16}`
    );
  }

  /* ----- inbound dispatch ----- */

  private async onEnvelopeRaw(data: string): Promise<void> {
    let env: BlindWireEnvelope;
    try {
      env = JSON.parse(data) as BlindWireEnvelope;
    } catch {
      return;
    }
    const groupId = this.tagMap.get(env.routing_tag_hex);
    if (!groupId) return;
    try {
      await this.dispatch(groupId, env);
    } catch {
      /* corrupt/unauthenticated envelopes are dropped silently (blind relay may be hostile) */
    }
  }

  private async dispatch(groupId: string, env: BlindWireEnvelope): Promise<void> {
    const h = this.handlers;
    if (env.kind === 'p2p_chunk_ready') {
      if (env.transfer_id !== undefined && env.chunk_index !== undefined) {
        h.onP2pChunkReady?.({
          groupId,
          transferId: env.transfer_id,
          index: env.chunk_index,
          total: env.total_chunks ?? 0,
          baoHex: env.bao_hash_hex ?? '',
        });
      }
      return;
    }
    if (env.kind === 'p2p_vanish' && !env.payload_b64) {
      if (env.transfer_id) h.onP2pVanish?.({ groupId, transferId: env.transfer_id, reason: 'relay-purge' });
      return;
    }
    if (!this.epochAcceptable(groupId, env.epoch)) return;
    const payload = b64decode(env.payload_b64);
    const keysCached = this.keysSync(groupId, env.epoch);
    const keys = keysCached ?? (await this.keysFor(groupId, env.epoch));

    switch (env.kind) {
      case 'keystroke_dg': {
        const res = this.receiver.accept(groupId, payload, (e) => (e === env.epoch ? keys.keystrokeKey : null));
        if (!res.ok) {
          if (res.reason === 'stale' && res.header) {
            h.onStale?.({ groupId, wireLeaf: res.header.leaf, seq: res.header.seq, watermark: res.watermark ?? 0 });
          }
          return;
        }
        const m = res.msg;
        this.noteAuthenticatedEpoch(groupId, m.epoch);
        h.onKeystroke?.({
          groupId,
          wireLeaf: m.leaf,
          rosterLeaf: m.leaf >>> 16,
          handle: this.resolveHandle(m.leaf),
          seq: m.seq,
          epoch: m.epoch,
          flags: m.flags,
          cursor: m.cursor,
          text: m.text,
          isBackspace: (m.flags & KS_FLAGS.BACKSPACE) !== 0,
          isCommitClear: (m.flags & KS_FLAGS.COMMIT_CLEAR) !== 0,
          wireBytes: payload.length,
          dissection: dissectKeystrokeWire(payload),
        });
        return;
      }
      case 'mls_app_msg': {
        const m = await openJson<{
          id: string;
          from: string;
          leaf: number;
          text: string;
          ts: number;
          hello?: boolean;
        }>(keys.appKey, env.epoch, 'app', payload);
        this.noteAuthenticatedEpoch(groupId, env.epoch);
        if (typeof m.leaf === 'number' && typeof m.from === 'string') {
          this.leafHandles.set(m.leaf, sanitizeHandle(m.from));
        }
        if (m.hello) {
          h.onPresence?.({ handle: sanitizeHandle(m.from), wireLeaf: m.leaf, groupId });
          return;
        }
        h.onAppMessage?.({
          groupId,
          id: String(m.id),
          from: sanitizeHandle(m.from),
          leaf: m.leaf,
          text: String(m.text),
          ts: Number(m.ts),
          epoch: env.epoch,
        });
        return;
      }
      case 'viewport_receipt': {
        const r = await openJson<{
          message_id: string;
          reader_handle: string;
          reader_leaf_index: number;
          rendered_at_ms: number;
          display_badge: string;
          signature?: string;
        }>(keys.appKey, env.epoch, 'receipt', payload);
        if (!/^✓ \d{2}:\d{2}:\d{2}$/.test(r.display_badge)) return; // single-✓ format only
        this.noteAuthenticatedEpoch(groupId, env.epoch);
        h.onReceipt?.({
          groupId,
          messageId: r.message_id,
          readerHandle: sanitizeHandle(r.reader_handle),
          readerLeaf: r.reader_leaf_index,
          renderedAtMs: r.rendered_at_ms,
          badge: r.display_badge,
          signed: typeof r.signature === 'string',
        });
        return;
      }
      case 'mls_commit': {
        // Commit is sealed under the CURRENT-epoch key (E) and published with epoch E+1 on tag(E)
        let from: string | null = null;
        let authorized = true;
        let opaque = false;
        let detail = '';
        try {
          const prev = await this.keysFor(groupId, Math.max(0, env.epoch - 1));
          const c = await openJson<{ from: string; new_epoch: number; path_nodes?: number }>(
            prev.appKey,
            Math.max(0, env.epoch - 1),
            'commit',
            payload,
          );
          from = sanitizeHandle(c.from);
          const v = verifyCommitAuthorization(from, { type: 'RotateEpoch' });
          authorized = v.ok;
          detail = v.ok ? `${v.summary} (${c.path_nodes ?? '?'} path nodes)` : v.error;
        } catch {
          opaque = true;
          detail = 'opaque lab commit (unauthenticated body)';
        }
        if (authorized || opaque) this.noteAuthenticatedEpoch(groupId, env.epoch);
        h.onCommit?.({ groupId, epoch: env.epoch, from, authorized, opaque, detail });
        return;
      }
      case 'sframe_media': {
        const packets: Uint8Array[] = [];
        let o = 0;
        const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        while (o + 2 <= payload.length) {
          const len = dv.getUint16(o, false);
          o += 2;
          if (o + len > payload.length) break;
          packets.push(payload.subarray(o, o + len));
          o += len;
        }
        h.onSframe?.({ groupId, epoch: env.epoch, packets });
        return;
      }
      case 'p2p_offer': {
        const m = await openJson<P2pControlMsg>(keys.appKey, env.epoch, 'p2p', payload);
        h.onP2pControl?.(groupId, m);
        return;
      }
      case 'p2p_vanish': {
        const m = await openJson<{ transfer_id: string; reason: string }>(keys.appKey, env.epoch, 'p2p', payload);
        h.onP2pVanish?.({ groupId, transferId: m.transfer_id, reason: m.reason });
        return;
      }
      case 'rbac_proposal': {
        const m = await openJson<{ actor: string; action: AclAction; from: string }>(
          keys.appKey,
          env.epoch,
          'rbac',
          payload,
        );
        h.onRbac?.({ groupId, actor: sanitizeHandle(m.actor), action: m.action, from: sanitizeHandle(m.from) });
        return;
      }
      default:
        return;
    }
  }
}
