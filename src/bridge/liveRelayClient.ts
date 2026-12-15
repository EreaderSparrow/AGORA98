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
  type AgoraInviteParsed,
  type BlindWireEnvelope,
  type FriendInviteParsed,
  KEYSTROKE_WIRE,
  type KeystrokeWireDissection,
  type LiveRelayStatus,
  MLS_EXPORTER_LABELS,
  type MlsExporterPreviewSet,
  type PersistedNetworkConfigV2,
  type PresenceMemberState,
  type RelayInspectSnapshot,
  type RelayProbeResult,
  type RelaySlotStatus,
  type ServerRoleLabel,
  type StoredWorkspaceConfig,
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

export function b64urlEncode(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str: string): Uint8Array {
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
  return b64decode(std);
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** Generate a 256-bit (32-byte) CSPRNG workspace root secret encoded as 43-char Base64URL. */
export function generateWorkspaceSecretB64Url(): string {
  return b64urlEncode(randomBytes(32));
}

/**
 * Encode a zero-knowledge Agora98 workspace invite URI (`agora98://join?r=...&w=...&n=...#k=...`).
 * The 256-bit secret `#k=` lives strictly in the URI fragment so it is NEVER sent over HTTP.
 */
export function encodeAgoraInviteUri(params: {
  relayUrl: string;
  workspaceId: string;
  workspaceName: string;
  secretB64Url: string;
  ownerHandle?: string;
  ownerPublicKeyHex?: string;
}): string {
  const secretBytes = b64urlDecode(params.secretB64Url);
  if (secretBytes.length < 16) {
    throw new Error(`Workspace secret too short (${secretBytes.length} bytes; minimum 16 bytes, canonical 32 bytes)`);
  }
  const canonicalSecret = b64urlEncode(secretBytes);
  const relayUrl = String(params.relayUrl ?? '').trim().replace(/\/+$/, '');
  const workspaceId = String(params.workspaceId ?? '').trim();
  if (!workspaceId) {
    throw new Error('workspaceId is required in Agora98 invite URI');
  }
  const workspaceName = String(params.workspaceName ?? '').trim() || workspaceId;
  let query = `r=${encodeURIComponent(relayUrl)}&w=${encodeURIComponent(workspaceId)}&n=${encodeURIComponent(workspaceName)}`;
  if (params.ownerHandle) {
    const cleanOwner = sanitizeHandle(params.ownerHandle);
    if (cleanOwner) query += `&o=${encodeURIComponent(cleanOwner)}`;
  }
  if (params.ownerPublicKeyHex && /^[0-9a-fA-F]{64}$/.test(params.ownerPublicKeyHex.trim())) {
    query += `&opk=${encodeURIComponent(params.ownerPublicKeyHex.trim().toLowerCase())}`;
  }
  return `agora98://join?${query}#k=${canonicalSecret}`;
}

/**
 * Parse and validate an Agora98 invite URI (`agora98://join?...#k=...`, `https://...#agora98-join=...`, or `?k=...`).
 * Enforces `>= 16` decoded key bytes (canonical `32` bytes / 256 bits) and never leaks `#k=` over network requests.
 */
export function parseAgoraInviteUri(input: string): AgoraInviteParsed {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new Error('Invite URI cannot be empty');
  }

  const unwrapNestedJoin = (fragmentBody: string): string | null => {
    if (!fragmentBody.startsWith('agora98-join=')) return null;
    const innerRaw = fragmentBody.slice('agora98-join='.length).trim();
    if (!innerRaw) throw new Error('Empty #agora98-join invite payload');
    if (/^(?:agora98|https?):\/\//i.test(innerRaw) || innerRaw.startsWith('?') || innerRaw.startsWith('#')) {
      return innerRaw;
    }
    try {
      const decoded = decodeURIComponent(innerRaw);
      if (/^(?:agora98|https?):\/\//i.test(decoded) || decoded.startsWith('?') || decoded.startsWith('#')) {
        return decoded;
      }
    } catch {
      /* fall through to param parsing */
    }
    return `?${innerRaw}`;
  };

  if (raw.startsWith('#agora98-join=') || raw.startsWith('agora98-join=')) {
    const nested = unwrapNestedJoin(raw.replace(/^#/, ''));
    if (nested) return parseAgoraInviteUri(nested);
  }

  let u: URL;
  try {
    u = raw.startsWith('?') || raw.startsWith('#') ? new URL(raw, 'agora98://join') : new URL(raw);
  } catch {
    throw new Error('Malformed Agora98 invite URI');
  }

  const rawHash = u.hash.replace(/^#/, '');
  const nestedFromHash = unwrapNestedJoin(rawHash);
  if (nestedFromHash) {
    return parseAgoraInviteUri(nestedFromHash);
  }

  const q = u.searchParams;
  const h = new URLSearchParams(rawHash);
  const nestedInviteParam = h.get('agora98-join') ?? q.get('agora98-join') ?? q.get('invite');
  if (nestedInviteParam && nestedInviteParam !== raw) {
    return parseAgoraInviteUri(nestedInviteParam);
  }

  if (u.protocol !== 'agora98:' && u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`Unsupported invite URI protocol: ${u.protocol}`);
  }
  if (u.protocol === 'agora98:') {
    const action = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
    if (action !== 'join') {
      throw new Error(`Unsupported agora98:// invite target "${action}" (expected "join")`);
    }
  }

  const secretCandidate = h.get('k') ?? h.get('key') ?? q.get('k') ?? q.get('key');
  if (!secretCandidate) {
    throw new Error('Invite URI is missing the #k= 256-bit workspace secret');
  }

  let secretBytes: Uint8Array;
  try {
    secretBytes = b64urlDecode(secretCandidate);
  } catch (err) {
    throw new Error(`Malformed workspace key in invite URI: ${(err as Error).message}`);
  }
  if (secretBytes.length < 16) {
    throw new Error(`Invite workspace key too short (${secretBytes.length} bytes; minimum 16 bytes, canonical 32 bytes)`);
  }

  const relayParam = q.get('r') ?? q.get('relay') ?? h.get('r') ?? h.get('relay');
  const relayUrl = (
    relayParam !== null ? relayParam : u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : ''
  )
    .trim()
    .replace(/\/+$/, '');
  if (relayUrl) {
    let ru: URL;
    try {
      ru = new URL(relayUrl);
    } catch {
      throw new Error('Invalid relay endpoint URL in invite URI');
    }
    if (ru.protocol !== 'https:' && ru.protocol !== 'http:') {
      throw new Error('Relay endpoint URL must use https:// or http://');
    }
  }

  const workspaceId = (q.get('w') ?? q.get('workspace') ?? h.get('w') ?? 'srv-nt98-core').trim();
  if (!workspaceId) {
    throw new Error('Invite URI is missing workspaceId (w=)');
  }
  const workspaceName = (q.get('n') ?? q.get('name') ?? h.get('n') ?? workspaceId).trim() || workspaceId;
  const rawOwner = q.get('o') ?? h.get('o') ?? '';
  const ownerHandle = sanitizeHandle(rawOwner) || undefined;
  const rawOwnerPk = (q.get('opk') ?? h.get('opk') ?? '').trim();
  const ownerPublicKeyHex = /^[0-9a-fA-F]{64}$/.test(rawOwnerPk) ? rawOwnerPk.toLowerCase() : undefined;

  const out: AgoraInviteParsed = {
    relayUrl,
    workspaceId,
    workspaceName,
    secretB64Url: b64urlEncode(secretBytes),
    secretBytes,
  };
  if (ownerHandle) out.ownerHandle = ownerHandle;
  if (ownerPublicKeyHex) out.ownerPublicKeyHex = ownerPublicKeyHex;
  return out;
}

/**
 * Encode a zero-knowledge Agora98 Friend & E2EE DM invite URI:
 *   `agora98://friend?r=<relay>&h=<handle>&n=<displayName>&c=<color>[&pk=<ed25519Hex>&dh=<x25519Hex>&ib=<inboxTag>]#k=<43char-256bit-b64url>`
 * The 256-bit shared DM / inbox secret `#k=` stays strictly in the URI fragment so it is NEVER transmitted over HTTP.
 */
export function encodeFriendInviteUri(params: {
  relayUrl: string;
  handle: string;
  displayName?: string;
  avatarColor?: string;
  dmSecretB64Url?: string;
  secretB64Url?: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  inboxTag?: string;
}): string {
  const rawSecret = params.dmSecretB64Url ?? params.secretB64Url ?? '';
  const secretBytes = b64urlDecode(rawSecret);
  if (secretBytes.length < 16) {
    throw new Error(`Friend DM secret too short (${secretBytes.length} bytes; minimum 16 bytes, canonical 32 bytes)`);
  }
  const canonicalSecret = b64urlEncode(secretBytes);
  const handle = sanitizeHandle(String(params.handle ?? ''));
  if (!handle) {
    throw new Error('handle is required in Agora98 friend invite URI');
  }
  const relayUrl = String(params.relayUrl ?? '').trim().replace(/\/+$/, '');
  const displayName = String(params.displayName ?? '').trim() || handle;
  const avatarColor = String(params.avatarColor ?? '').trim() || '#00ff66';

  let query =
    `r=${encodeURIComponent(relayUrl)}` +
    `&h=${encodeURIComponent(handle)}` +
    `&n=${encodeURIComponent(displayName)}` +
    `&c=${encodeURIComponent(avatarColor)}`;

  if (params.publicKeyHex !== undefined && params.publicKeyHex !== '') {
    const pk = params.publicKeyHex.trim().toLowerCase();
    if (!/^[0-9a-f]{32,128}$/.test(pk) || pk.length % 2 !== 0) {
      throw new Error('Invalid publicKeyHex (pk=) in Agora98 friend invite URI');
    }
    query += `&pk=${encodeURIComponent(pk)}`;
  }
  if (params.dhPublicKeyHex !== undefined && params.dhPublicKeyHex !== '') {
    const dh = params.dhPublicKeyHex.trim().toLowerCase();
    if (!/^[0-9a-f]{32,128}$/.test(dh) || dh.length % 2 !== 0) {
      throw new Error('Invalid dhPublicKeyHex (dh=) in Agora98 friend invite URI');
    }
    query += `&dh=${encodeURIComponent(dh)}`;
  }
  if (params.inboxTag !== undefined && params.inboxTag !== '') {
    const ib = params.inboxTag.trim();
    if (ib.length > 128) {
      throw new Error('Invalid inboxTag (ib=) length in Agora98 friend invite URI');
    }
    query += `&ib=${encodeURIComponent(ib)}`;
  }

  return `agora98://friend?${query}#k=${canonicalSecret}`;
}

export type ParsedFriendInvite = FriendInviteParsed & {
  avatarColor: string;
  dmSecretB64Url: string;
};

/**
 * Parse and validate an Agora98 Friend Invite URI (`agora98://friend?r=...&h=...&n=...&c=...[&pk=...&dh=...&ib=...] #k=...`
 * or web-wrapped `https://.../#agora98-friend=...`).
 */
export function parseFriendInviteUri(input: string): ParsedFriendInvite {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new Error('Friend invite URI cannot be empty');
  }

  const unwrapNestedFriend = (fragmentBody: string): string | null => {
    if (!fragmentBody.startsWith('agora98-friend=')) return null;
    const innerRaw = fragmentBody.slice('agora98-friend='.length).trim();
    if (!innerRaw) throw new Error('Empty #agora98-friend invite payload');
    if (/^(?:agora98|https?):\/\//i.test(innerRaw) || innerRaw.startsWith('?') || innerRaw.startsWith('#')) {
      return innerRaw;
    }
    try {
      const decoded = decodeURIComponent(innerRaw);
      if (/^(?:agora98|https?):\/\//i.test(decoded) || decoded.startsWith('?') || decoded.startsWith('#')) {
        return decoded;
      }
    } catch {
      /* fall through */
    }
    return `?${innerRaw}`;
  };

  if (raw.startsWith('#agora98-friend=') || raw.startsWith('agora98-friend=')) {
    const nested = unwrapNestedFriend(raw.replace(/^#/, ''));
    if (nested) return parseFriendInviteUri(nested);
  }

  let u: URL;
  try {
    u = raw.startsWith('?') || raw.startsWith('#') ? new URL(raw, 'agora98://friend') : new URL(raw);
  } catch {
    throw new Error('Malformed Agora98 friend invite URI');
  }

  const rawHash = u.hash.replace(/^#/, '');
  const nestedFromHash = unwrapNestedFriend(rawHash);
  if (nestedFromHash) {
    return parseFriendInviteUri(nestedFromHash);
  }

  const q = u.searchParams;
  const h = new URLSearchParams(rawHash);
  const nestedParam = h.get('agora98-friend') ?? q.get('agora98-friend');
  if (nestedParam && nestedParam !== raw) {
    return parseFriendInviteUri(nestedParam);
  }

  if (u.protocol !== 'agora98:' && u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`Unsupported friend invite URI protocol: ${u.protocol}`);
  }
  if (u.protocol === 'agora98:') {
    const action = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
    if (action !== 'friend') {
      throw new Error(`Unsupported agora98:// friend invite target "${action}" (expected "friend")`);
    }
  }

  const secretCandidate = h.get('k') ?? h.get('key') ?? q.get('k') ?? q.get('key');
  if (!secretCandidate) {
    throw new Error('Friend invite URI is missing the #k= 256-bit DM secret');
  }

  let secretBytes: Uint8Array;
  try {
    secretBytes = b64urlDecode(secretCandidate);
  } catch (err) {
    throw new Error(`Malformed DM key in friend invite URI: ${(err as Error).message}`);
  }
  if (secretBytes.length < 16) {
    throw new Error(`Friend invite DM key too short (${secretBytes.length} bytes; minimum 16 bytes, canonical 32 bytes)`);
  }

  const rawHandle = q.get('h') ?? q.get('handle') ?? h.get('h') ?? h.get('handle') ?? '';
  const handle = sanitizeHandle(rawHandle);
  if (!handle) {
    throw new Error('Friend invite URI is missing peer handle (h=)');
  }

  const relayParam = q.get('r') ?? q.get('relay') ?? h.get('r') ?? h.get('relay');
  const relayUrl = (
    relayParam !== null ? relayParam : u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : ''
  )
    .trim()
    .replace(/\/+$/, '');
  if (relayUrl) {
    let ru: URL;
    try {
      ru = new URL(relayUrl);
    } catch {
      throw new Error('Invalid relay endpoint URL in friend invite URI');
    }
    if (ru.protocol !== 'https:' && ru.protocol !== 'http:') {
      throw new Error('Relay endpoint URL must use https:// or http://');
    }
  }

  const displayName = (q.get('n') ?? q.get('name') ?? h.get('n') ?? handle).trim() || handle;
  const avatarColor = (q.get('c') ?? q.get('color') ?? h.get('c') ?? '#00ff66').trim() || '#00ff66';
  const canonicalSecret = b64urlEncode(secretBytes);

  const rawPk = (q.get('pk') ?? h.get('pk') ?? '').trim();
  let publicKeyHex: string | undefined;
  if (rawPk) {
    if (!/^[0-9a-fA-F]{32,128}$/.test(rawPk) || rawPk.length % 2 !== 0) {
      throw new Error('Malformed publicKeyHex (pk=) in friend invite URI');
    }
    publicKeyHex = rawPk.toLowerCase();
  }

  const rawDh = (q.get('dh') ?? h.get('dh') ?? '').trim();
  let dhPublicKeyHex: string | undefined;
  if (rawDh) {
    if (!/^[0-9a-fA-F]{32,128}$/.test(rawDh) || rawDh.length % 2 !== 0) {
      throw new Error('Malformed dhPublicKeyHex (dh=) in friend invite URI');
    }
    dhPublicKeyHex = rawDh.toLowerCase();
  }

  const rawIb = (q.get('ib') ?? h.get('ib') ?? '').trim();
  let inboxTag: string | undefined;
  if (rawIb) {
    if (rawIb.length > 128) {
      throw new Error('Malformed inboxTag (ib=) in friend invite URI');
    }
    inboxTag = rawIb;
  }

  const parsed: ParsedFriendInvite = {
    relayUrl,
    handle,
    displayName,
    avatarColor,
    dmSecretB64Url: canonicalSecret,
    secretB64Url: canonicalSecret,
    secretBytes,
  };
  if (publicKeyHex !== undefined) parsed.publicKeyHex = publicKeyHex;
  if (dhPublicKeyHex !== undefined) parsed.dhPublicKeyHex = dhPublicKeyHex;
  if (inboxTag !== undefined) parsed.inboxTag = inboxTag;
  return parsed;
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

export const appAad = (epoch: number, kind: string): Uint8Array => concatBytes(utf8(`nt98-${kind}-v1`), be64(epoch));

async function sealJson(key: CryptoKey, epoch: number, kind: string, obj: unknown): Promise<Uint8Array> {
  return aesGcmSealBytes(key, appAad(epoch, kind), utf8(JSON.stringify(obj)));
}

async function openJson<T>(key: CryptoKey, epoch: number, kind: string, sealed: Uint8Array): Promise<T> {
  return JSON.parse(fromUtf8(await aesGcmOpenBytes(key, appAad(epoch, kind), sealed))) as T;
}

/* --------------------------------------------------------------------------
   Deterministic Identity Keys (Ed25519 + RFC 7748 X25519 + HKDF Pairwise E2EE)
   -------------------------------------------------------------------------- */

const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const X25519_BASEPOINT_9 = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();
const P25519 = (1n << 255n) - 19n;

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

function decodeU25519(bytes: Uint8Array): bigint {
  const c = new Uint8Array(bytes.subarray(0, 32));
  c[31] &= 0x7f;
  let v = 0n;
  for (let i = 31; i >= 0; i--) v = (v << 8n) | BigInt(c[i]);
  return v;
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

/** Pure RFC 7748 X25519 Montgomery ladder (byte-identical to WebCrypto X25519 across all engines). */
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

/** Pure-JS FIPS 180-4 SHA-512 fallback used by RFC 8032 Ed25519 when WebCrypto lacks Ed25519. */
function sha512Pure(msg: Uint8Array): Uint8Array {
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

function bigIntToBytesLE32(v: bigint): Uint8Array {
  return encodeU25519(v);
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

function edPointEncode(p: EdPoint): Uint8Array {
  const zInv = powMod25519(p.Z, P25519 - 2n);
  const x = mod25519(p.X * zInv);
  const y = mod25519(p.Y * zInv);
  const out = encodeU25519(y);
  if ((x & 1n) === 1n) out[31] |= 0x80;
  return out;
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

function ed25519ScalarAndPrefix(seed32: Uint8Array): { s: bigint; prefix: Uint8Array; pubBytes: Uint8Array } {
  const h = sha512Pure(seed32);
  const clamped = h.slice(0, 32);
  clamped[0] &= 248;
  clamped[31] &= 127;
  clamped[31] |= 64;
  const s = bytesToBigIntLE(clamped);
  const pubBytes = edPointEncode(edPointMul(ED_G, s));
  return { s, prefix: h.subarray(32, 64), pubBytes };
}

function ed25519SignPure(seed32: Uint8Array, msg: Uint8Array): Uint8Array {
  const { s, prefix, pubBytes } = ed25519ScalarAndPrefix(seed32);
  const r = bytesToBigIntLE(sha512Pure(concatBytes(prefix, msg))) % ED_L;
  const rBytes = edPointEncode(edPointMul(ED_G, r));
  const k = bytesToBigIntLE(sha512Pure(concatBytes(rBytes, pubBytes, msg))) % ED_L;
  const S = (r + k * s) % ED_L;
  return concatBytes(rBytes, bigIntToBytesLE32(S));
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
  if (!A || !R) return false;
  if (isSmallOrderEdPoint(A) || isSmallOrderEdPoint(R)) return false;
  const S = bytesToBigIntLE(sig64.subarray(32, 64));
  if (S >= ED_L) return false;
  const k = bytesToBigIntLE(sha512Pure(concatBytes(sig64.subarray(0, 32), pub32, msg))) % ED_L;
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

export interface IdentityKeyBundle {
  secretSeedHex: string;
  publicKeyHex: string;
  dhPublicKeyHex: string;
  dhPrivateKeyBytes: Uint8Array;
  edPrivateKey: CryptoKey | null;
  edPublicKey: CryptoKey | null;
  x25519PrivateKey: CryptoKey | null;
  inboxSecretB64Url: string;
  signBytes: (data: Uint8Array) => Promise<Uint8Array>;
  verifyBytes: (data: Uint8Array, sig: Uint8Array, pubKeyHex?: string) => Promise<boolean>;
  derivePairwiseDmSecretB64Url: (peerDhPublicKeyHex: string, contextLabel?: string) => Promise<string>;
}

const edVerifyKeyCache = new Map<string, CryptoKey>();
const identityBundleCache = new Map<string, IdentityKeyBundle>();

export async function verifyEd25519Signature(
  pubKeyHex: string,
  data: Uint8Array,
  sigBytes: Uint8Array,
): Promise<boolean> {
  const cleanHex = String(pubKeyHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHex) || sigBytes.length !== 64) return false;
  const pubBytes = fromHex(cleanHex);
  const decodedA = edPointDecode(pubBytes);
  const decodedR = edPointDecode(sigBytes.subarray(0, 32));
  if (!decodedA || !decodedR || isSmallOrderEdPoint(decodedA) || isSmallOrderEdPoint(decodedR)) {
    return false;
  }
  if (bytesToBigIntLE(sigBytes.subarray(32, 64)) >= ED_L) {
    return false;
  }
  try {
    let pubKey = edVerifyKeyCache.get(cleanHex);
    if (!pubKey) {
      pubKey = await crypto.subtle.importKey(
        'raw',
        bs(pubBytes),
        { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
        false,
        ['verify'],
      );
      edVerifyKeyCache.set(cleanHex, pubKey);
      if (edVerifyKeyCache.size > 256) {
        const oldest = edVerifyKeyCache.keys().next().value;
        if (oldest) edVerifyKeyCache.delete(oldest);
      }
    }
    return await crypto.subtle.verify(
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      pubKey,
      bs(sigBytes),
      bs(data),
    );
  } catch (err) {
    const errName = (err as { name?: string } | null)?.name ?? '';
    const errMsg = String((err as { message?: string } | null)?.message ?? err ?? '');
    if (errName === 'NotSupportedError' || /not\s*supported|unrecognized/i.test(errMsg)) {
      return ed25519VerifyPure(pubBytes, data, sigBytes);
    }
    return false;
  }
}

export async function derivePairwiseEcdhSecretB64Url(
  myDhPrivateKeyBytes: Uint8Array,
  myDhPublicKeyHex: string,
  peerDhPublicKeyHex: string,
  contextLabel = 'nt98-pairwise-dm-v1',
): Promise<string> {
  const cleanPeer = String(peerDhPublicKeyHex ?? '').trim().toLowerCase();
  const cleanSelf = String(myDhPublicKeyHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPeer) || !/^[0-9a-f]{64}$/.test(cleanSelf)) {
    throw new Error('Pairwise ECDH requires 32-byte (64-hex) X25519 public keys');
  }
  if (myDhPrivateKeyBytes.length !== 32) {
    throw new Error('Pairwise ECDH requires 32-byte X25519 private scalar');
  }
  const peerPubBytes = fromHex(cleanPeer);
  let shared: Uint8Array | null = null;
  try {
    const privKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(concatBytes(X25519_PKCS8_PREFIX, myDhPrivateKeyBytes)),
      { name: 'X25519' } as unknown as AlgorithmIdentifier,
      false,
      ['deriveBits'],
    );
    const pubKey = await crypto.subtle.importKey(
      'raw',
      bs(peerPubBytes),
      { name: 'X25519' } as unknown as AlgorithmIdentifier,
      false,
      [],
    );
    shared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: 'X25519', public: pubKey } as unknown as AlgorithmIdentifier, privKey, 256),
    );
  } catch {
    shared = x25519ScalarMult(myDhPrivateKeyBytes, peerPubBytes);
  }
  let nonZero = 0;
  for (let i = 0; i < shared.length; i++) nonZero |= shared[i];
  if (nonZero === 0) {
    throw new Error('Rejected non-contributory low-order X25519 public key');
  }
  const sortedPair = [cleanSelf, cleanPeer].sort().join('|');
  const derived = await hkdfBytes(shared, utf8(contextLabel), utf8(`${contextLabel}|${sortedPair}`), 32);
  return b64urlEncode(derived);
}

/**
 * Deterministically derives a user's Ed25519 signing identity, RFC 7748 X25519 ECDH keypair,
 * and 256-bit `friend-inbox` secret from `secretSeedHex` using pure WebCrypto (+ RFC 7748 fallback).
 */
export async function deriveIdentityKeyBundle(secretSeedHex: string): Promise<IdentityKeyBundle> {
  const trimmed = String(secretSeedHex ?? '').trim().toLowerCase();
  let seedBytes: Uint8Array;
  let canonicalSeedHex: string;
  if (/^[0-9a-f]{64}$/.test(trimmed)) {
    seedBytes = fromHex(trimmed);
    canonicalSeedHex = trimmed;
  } else if (/^[0-9a-f]{32,128}$/.test(trimmed) && trimmed.length % 2 === 0) {
    seedBytes = await sha256(utf8('nt98-identity-seed-norm-v1'), fromHex(trimmed));
    canonicalSeedHex = toHex(seedBytes);
  } else {
    seedBytes = await sha256(utf8('nt98-identity-seed-norm-v1'), utf8(trimmed || 'nt98-empty-seed'));
    canonicalSeedHex = toHex(seedBytes);
  }

  const cached = identityBundleCache.get(canonicalSeedHex);
  if (cached) return cached;

  const [edSeed, dhPrivateKeyBytes, inboxSecretBytes] = await Promise.all([
    hkdfBytes(seedBytes, EMPTY, utf8('nt98-identity-ed25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY, utf8('nt98-identity-x25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY, utf8('nt98-friend-inbox-v1'), 32),
  ]);

  let edPrivateKey: CryptoKey | null = null;
  let edPublicKey: CryptoKey | null = null;
  let publicKeyHex: string;

  try {
    edPrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(concatBytes(ED25519_PKCS8_PREFIX, edSeed)),
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      true,
      ['sign'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', edPrivateKey);
    if (!jwk.x) throw new Error('Missing JWK.x');
    const pubBytes = b64urlDecode(jwk.x);
    publicKeyHex = toHex(pubBytes);
    edPublicKey = await crypto.subtle.importKey(
      'raw',
      bs(pubBytes),
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      false,
      ['verify'],
    );
    edVerifyKeyCache.set(publicKeyHex, edPublicKey);
  } catch {
    // Pure-JS RFC 8032 Ed25519 fallback when WebView lacks WebCrypto Ed25519 (e.g. Android Chromium 133):
    // produces the byte-identical publicKeyHex & signatures interoperable with Desktop WebCrypto Ed25519.
    publicKeyHex = toHex(ed25519ScalarAndPrefix(edSeed).pubBytes);
  }

  let x25519PrivateKey: CryptoKey | null = null;
  let dhPublicKeyHex: string;
  try {
    x25519PrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(concatBytes(X25519_PKCS8_PREFIX, dhPrivateKeyBytes)),
      { name: 'X25519' } as unknown as AlgorithmIdentifier,
      true,
      ['deriveBits'],
    );
    const xJwk = await crypto.subtle.exportKey('jwk', x25519PrivateKey);
    if (!xJwk.x) throw new Error('Missing X25519 JWK.x');
    dhPublicKeyHex = toHex(b64urlDecode(xJwk.x));
  } catch {
    dhPublicKeyHex = toHex(x25519ScalarMult(dhPrivateKeyBytes, X25519_BASEPOINT_9));
  }

  const inboxSecretB64Url = b64urlEncode(inboxSecretBytes);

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
    return ed25519SignPure(edSeed, data);
  };

  const verifyBytes = async (data: Uint8Array, sig: Uint8Array, targetPubHex = publicKeyHex): Promise<boolean> => {
    const cleanTarget = String(targetPubHex ?? '').trim().toLowerCase();
    return verifyEd25519Signature(cleanTarget, data, sig);
  };

  const bundle: IdentityKeyBundle = {
    secretSeedHex: canonicalSeedHex,
    publicKeyHex,
    dhPublicKeyHex,
    dhPrivateKeyBytes,
    edPrivateKey,
    edPublicKey,
    x25519PrivateKey,
    inboxSecretB64Url,
    signBytes,
    verifyBytes,
    derivePairwiseDmSecretB64Url: (peerDhPublicKeyHex: string, contextLabel = 'nt98-pairwise-dm-v1') =>
      derivePairwiseEcdhSecretB64Url(dhPrivateKeyBytes, dhPublicKeyHex, peerDhPublicKeyHex, contextLabel),
  };

  identityBundleCache.set(canonicalSeedHex, bundle);
  if (identityBundleCache.size > 64) {
    const oldest = identityBundleCache.keys().next().value;
    if (oldest) identityBundleCache.delete(oldest);
  }
  return bundle;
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
   Epoch key schedule & RFC 9420 Wire TreeKEM Contract B Integration
   -------------------------------------------------------------------------- */

export interface EpochKeys {
  epoch: number;
  es: Uint8Array;
  keystrokeKey: Uint8Array;
  routeTagHex: string;
  appKey: CryptoKey;
  sframeBase: Uint8Array;
}

export function zeroizeEpochKeys(keys: EpochKeys | null | undefined): void {
  if (!keys) return;
  try {
    keys.es.fill(0);
    keys.keystrokeKey.fill(0);
    keys.sframeBase.fill(0);
  } catch {
    /* ignore read-only views */
  }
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
  const routeTagHex = toHex(routeTag);
  const appKey = await importAesKey(appRaw);
  appRaw.fill(0);
  routeTag.fill(0);
  return {
    epoch,
    es,
    keystrokeKey,
    routeTagHex,
    appKey,
    sframeBase,
  };
}

export interface TreeKemKeyPackage {
  version: 'nt98-treekem-kp-v1';
  handle: string;
  ed25519PubHex: string;
  initHpkePubB64Url: string;
  leafHpkePubB64Url: string;
  issuedAtMs: number;
  sigHex: string;
  [key: string]: unknown;
}

export type TreeKemProposal =
  | { kind: 'add'; leafIndex?: number; keyPackage: TreeKemKeyPackage }
  | { kind: 'remove'; removedLeafIndex?: number; removedHandle: string }
  | { kind: 'update' };

export interface TreeKemUpdatePathNode {
  [key: string]: unknown;
}

export interface TreeKemCommitBundle {
  version: 'nt98-treekem-commit-v1';
  groupId?: string;
  epoch?: number;
  committerHandle?: string;
  committerLeafIndex?: number;
  proposals?: TreeKemProposal[];
  [key: string]: unknown;
}

export interface TreeKemWelcomeBundle {
  version: 'nt98-treekem-welcome-v1';
  groupId?: string;
  epoch?: number;
  recipientHandle?: string;
  targetHandle?: string;
  initHpkePubB64Url?: string;
  [key: string]: unknown;
}

export interface TreeKemGroupSession {
  groupId: string;
  epoch: number;
  [key: string]: unknown;
}

export interface TreeKemLocalKeyMaterial {
  handle?: string;
  [key: string]: unknown;
}

export interface WireTreeKemContract {
  generateTreeKemKeyMaterial(identity: {
    handle: string;
    ed25519PubHex: string;
    ed25519Sign: (msg: Uint8Array) => Promise<string>;
    seedBytes?: Uint8Array;
  }): Promise<{ keyPackage: TreeKemKeyPackage; keyMaterial: TreeKemLocalKeyMaterial }>;
  verifyTreeKemKeyPackage(kp: TreeKemKeyPackage): Promise<boolean>;
  initTreeKemGroup(
    groupId: string,
    creatorKp: TreeKemKeyPackage,
    creatorKm: TreeKemLocalKeyMaterial,
    initialBootstrapSecret?: Uint8Array,
  ): Promise<{ session: TreeKemGroupSession; epochRootSecret: Uint8Array }>;
  createTreeKemCommit(
    session: TreeKemGroupSession,
    proposals: TreeKemProposal[],
    committerKm: TreeKemLocalKeyMaterial,
    committerSign: (msg: Uint8Array) => Promise<string>,
  ): Promise<{
    nextSession: TreeKemGroupSession;
    commit: TreeKemCommitBundle;
    welcomes: TreeKemWelcomeBundle[];
    epochRootSecret: Uint8Array;
  }>;
  applyTreeKemCommit(
    session: TreeKemGroupSession,
    commit: TreeKemCommitBundle,
    localKm: TreeKemLocalKeyMaterial,
  ): Promise<{
    nextSession: TreeKemGroupSession;
    epochRootSecret: Uint8Array;
    wasRemoved: boolean;
  }>;
  joinFromTreeKemWelcome(
    welcome: TreeKemWelcomeBundle,
    localKm: TreeKemLocalKeyMaterial,
  ): Promise<{ session: TreeKemGroupSession; epochRootSecret: Uint8Array }>;
  serializeTreeKemSession(session: TreeKemGroupSession): string;
  deserializeTreeKemSession(json: string): TreeKemGroupSession | null;
}

const viteWireTreeKemLoaders: Record<string, () => Promise<unknown>> | null =
  typeof import.meta.glob === 'function' ? import.meta.glob('../crypto/wireTreeKem.ts') : null;

let cachedWireTreeKemModule: WireTreeKemContract | null = null;
let pendingWireTreeKemLoad: Promise<WireTreeKemContract | null> | null = null;

function isWireTreeKemContract(candidate: unknown): candidate is WireTreeKemContract {
  if (!candidate || typeof candidate !== 'object') return false;
  const mod = candidate as Record<string, unknown>;
  return (
    typeof mod.generateTreeKemKeyMaterial === 'function' &&
    typeof mod.verifyTreeKemKeyPackage === 'function' &&
    typeof mod.initTreeKemGroup === 'function' &&
    typeof mod.createTreeKemCommit === 'function' &&
    typeof mod.applyTreeKemCommit === 'function' &&
    typeof mod.joinFromTreeKemWelcome === 'function' &&
    typeof mod.serializeTreeKemSession === 'function' &&
    typeof mod.deserializeTreeKemSession === 'function'
  );
}

export function registerWireTreeKemModule(mod: WireTreeKemContract | null): void {
  cachedWireTreeKemModule = mod;
  pendingWireTreeKemLoad = mod ? Promise.resolve(mod) : null;
}

export async function resolveWireTreeKemModule(): Promise<WireTreeKemContract | null> {
  if (cachedWireTreeKemModule) return cachedWireTreeKemModule;
  if (pendingWireTreeKemLoad) return pendingWireTreeKemLoad;

  pendingWireTreeKemLoad = (async () => {
    try {
      if (viteWireTreeKemLoaders) {
        const loader =
          viteWireTreeKemLoaders['../crypto/wireTreeKem.ts'] ??
          Object.values(viteWireTreeKemLoaders)[0];
        if (loader) {
          const loaded = await loader();
          if (isWireTreeKemContract(loaded)) {
            cachedWireTreeKemModule = loaded;
            return loaded;
          }
        }
      }
      for (const nodeSpecifier of ['../crypto/wireTreeKem.ts', '../crypto/wireTreeKem']) {
        try {
          const loadedNode = await import(/* @vite-ignore */ nodeSpecifier);
          if (isWireTreeKemContract(loadedNode)) {
            cachedWireTreeKemModule = loadedNode;
            return loadedNode;
          }
        } catch {
          /* try next Node resolution specifier */
        }
      }
    } catch {
      /* wireTreeKem module not yet present in pre-merge worktree — allow retry on next attempt */
    }
    pendingWireTreeKemLoad = null;
    return null;
  })();

  return pendingWireTreeKemLoad;
}

export function isTreeKemKeyPackageShape(x: unknown): x is TreeKemKeyPackage {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  return (
    o.version === 'nt98-treekem-kp-v1' &&
    typeof o.handle === 'string' &&
    typeof o.ed25519PubHex === 'string' &&
    typeof o.initHpkePubB64Url === 'string' &&
    typeof o.leafHpkePubB64Url === 'string' &&
    typeof o.issuedAtMs === 'number' &&
    typeof o.sigHex === 'string'
  );
}

export function isTreeKemCommitBundleShape(x: unknown): x is TreeKemCommitBundle {
  if (!x || typeof x !== 'object') return false;
  return (x as Record<string, unknown>).version === 'nt98-treekem-commit-v1';
}

export function isTreeKemWelcomeBundleShape(x: unknown): x is TreeKemWelcomeBundle {
  if (!x || typeof x !== 'object') return false;
  return (x as Record<string, unknown>).version === 'nt98-treekem-welcome-v1';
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

export interface WorkspaceOwnerRecord {
  handle: string;
  publicKeyHex?: string;
}

const workspaceOwners = new Map<string, WorkspaceOwnerRecord>();
const workspaceMemberRoles = new Map<string, Map<string, RoleRank>>();
let activeRbacWorkspaceId: string | null = null;

export function sanitizeHandle(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
}

/**
 * Record the creator/owner of `workspaceId` so real handles (`@tarik`, etc.) hold `Role.ServerOwner`
 * (`ROTATE_EPOCH`, channel delete, role management, etc.), while workspaces with no explicit owner
 * recorded preserve the legacy `ROSTER_ROLES` fallback (`operator`, `cypher`, `kestrel`).
 */
export function setWorkspaceOwner(workspaceId: string, ownerHandle: string, ownerPubKeyHex?: string): void {
  const wsId = String(workspaceId ?? '').trim();
  const cleanOwner = sanitizeHandle(String(ownerHandle ?? ''));
  if (!wsId || !cleanOwner) return;
  const cleanPub =
    typeof ownerPubKeyHex === 'string' && /^[0-9a-fA-F]{64}$/.test(ownerPubKeyHex.trim())
      ? ownerPubKeyHex.trim().toLowerCase()
      : undefined;
  workspaceOwners.set(wsId, cleanPub ? { handle: cleanOwner, publicKeyHex: cleanPub } : { handle: cleanOwner });
  if (!activeRbacWorkspaceId) activeRbacWorkspaceId = wsId;
}

export function registerWorkspace(workspaceId: string, ownerHandle?: string, ownerPubKeyHex?: string): void {
  const wsId = String(workspaceId ?? '').trim();
  if (!wsId) return;
  if (ownerHandle) {
    setWorkspaceOwner(wsId, ownerHandle, ownerPubKeyHex);
  }
}

export function getWorkspaceOwner(workspaceId: string): WorkspaceOwnerRecord | null {
  return workspaceOwners.get(String(workspaceId ?? '').trim()) ?? null;
}

export function clearWorkspaceOwner(workspaceId: string): void {
  const wsId = String(workspaceId ?? '').trim();
  workspaceOwners.delete(wsId);
  workspaceMemberRoles.delete(wsId);
  if (activeRbacWorkspaceId === wsId) activeRbacWorkspaceId = null;
}

export function clearAllWorkspaceAuthRegistries(): void {
  workspaceOwners.clear();
  workspaceMemberRoles.clear();
  activeRbacWorkspaceId = null;
}

export function setActiveRbacWorkspace(workspaceId: string | null): void {
  const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  activeRbacWorkspaceId = wsId || null;
}

export function setWorkspaceMemberRole(workspaceId: string, handle: string, role: RoleRank): void {
  const wsId = String(workspaceId ?? '').trim();
  const clean = sanitizeHandle(handle);
  if (!wsId || !clean) return;
  let map = workspaceMemberRoles.get(wsId);
  if (!map) {
    map = new Map();
    workspaceMemberRoles.set(wsId, map);
  }
  map.set(clean, role);
}

export function rosterLeafOf(handle: string): number {
  const clean = sanitizeHandle(handle) || handle;
  const known = ROSTER_LEAVES[clean];
  if (known !== undefined) return known;
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) h = Math.imul(h ^ clean.charCodeAt(i), 16777619) >>> 0;
  return 16 + (h % 200);
}

export function rosterHandleOfLeaf(leaf: number): string | null {
  for (const [h, l] of Object.entries(ROSTER_LEAVES)) if (l === leaf) return h;
  return null;
}

export function roleRankOf(handle: string, workspaceId?: string): RoleRank {
  const clean = sanitizeHandle(handle);
  if (!clean) return Role.Member;
  const explicitWs = typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;
  const targetWs = explicitWs ?? activeRbacWorkspaceId;
  if (targetWs) {
    const owner = workspaceOwners.get(targetWs);
    if (owner) {
      if (owner.handle === clean) return Role.ServerOwner;
      const custom = workspaceMemberRoles.get(targetWs)?.get(clean);
      return custom ?? Role.Member;
    }
    const customNoOwner = workspaceMemberRoles.get(targetWs)?.get(clean);
    if (customNoOwner !== undefined) return customNoOwner;
  } else if (workspaceOwners.size > 0) {
    for (const owner of workspaceOwners.values()) {
      if (owner.handle === clean) return Role.ServerOwner;
    }
  }
  return ROSTER_ROLES[clean] ?? Role.Member;
}

export function roleLabelOf(handle: string, workspaceId?: string): ServerRoleLabel {
  const r = roleRankOf(handle, workspaceId);
  if (r >= Role.Admin) return r === Role.ServerOwner ? 'OWNER' : 'MOD';
  if (r === Role.ChannelMod) return 'MOD';
  if (r === Role.Speaker) return 'SPEAKER';
  return 'MEMBER';
}

export function permissionsOf(handle: string, workspaceId?: string): number {
  return defaultPermissions(roleRankOf(handle, workspaceId));
}

export type AclAction =
  | { type: 'RotateEpoch' }
  | { type: 'RemoveMember'; target: string }
  | { type: 'SetRole'; target: string; newRole: RoleRank };

export type AclVerdict = { ok: true; summary: string } | { ok: false; error: string };

export function verifyCommitAuthorization(actor: string, action: AclAction, workspaceId?: string): AclVerdict {
  const cleanActor = sanitizeHandle(actor) || actor;
  const rank = roleRankOf(cleanActor, workspaceId);
  const perms = permissionsOf(cleanActor, workspaceId);
  const leaf = rosterLeafOf(cleanActor);
  const actorLabel = roleLabelOf(cleanActor, workspaceId);
  const deny = (m: string): AclVerdict => ({
    ok: false,
    error: `PermissionDenied: leaf#${leaf} @${cleanActor} [${actorLabel}] ${m}`,
  });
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
      const cleanTarget = sanitizeHandle(action.target) || action.target;
      const tRank = roleRankOf(cleanTarget, workspaceId);
      if (!(rank > tRank)) {
        return deny(`cannot kick equal/higher rank @${cleanTarget} [${roleLabelOf(cleanTarget, workspaceId)}]`);
      }
      return { ok: true, summary: `leaf#${leaf} outranks @${cleanTarget} — Remove proposal authorized` };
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
  legacyChunkKey: CryptoKey;
  hmacKey: CryptoKey;
}

export const P2P_CHUNK_BYTES = 128 * 1024;
export const P2P_SLIDING_WINDOW = 16;

function le64(n: number | bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

export async function deriveSwarmKeys(keys: EpochKeys, transferId: string): Promise<SwarmKeys> {
  const swarmSecret = await exporter(keys.es, MLS_EXPORTER_LABELS.P2P_SWARM_V1, utf8(transferId), 32);
  const [chunkRawV2, chunkRawLegacy, macRaw] = await Promise.all([
    hkdfBytes(swarmSecret, utf8(transferId), utf8('nt98-p2p-chunk-v2'), 32),
    hkdfBytes(swarmSecret, utf8(transferId), utf8('nt98-p2p-chunk'), 32),
    hkdfBytes(swarmSecret, EMPTY, utf8('nt98-p2p-bao-hmac'), 32),
  ]);
  return {
    transferId,
    chunkKey: await importAesKey(chunkRawV2),
    legacyChunkKey: await importAesKey(chunkRawLegacy),
    hmacKey: await crypto.subtle.importKey('raw', bs(macRaw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  };
}

function chunkNonce(index: number): Uint8Array {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setBigUint64(0, BigInt(index), true); // chunk_index, 12B LE
  return n;
}

function p2pSwarmV2Aad(transferId: string, index: number, leafHash: Uint8Array): Uint8Array {
  return concatBytes(utf8('nt98-p2p-swarm-v2|'), utf8(transferId), le64(index), leafHash);
}

/** Keyed Bao-style leaf hash bytes (32B): HMAC-SHA256(index || SHA-256(chunk)). */
export async function swarmLeafHashBytes(sk: SwarmKeys, index: number, plain: Uint8Array): Promise<Uint8Array> {
  const inner = await sha256(plain);
  const mac = await crypto.subtle.sign('HMAC', sk.hmacKey, bs(concatBytes(be64(index), inner)));
  return new Uint8Array(mac);
}

/** Canonical AES-256-GCM P2P chunk seal: `[32B leaf_bao_hash] || AES-256-GCM(AAD="nt98-p2p-swarm-v2|"||id||le64(idx)||leaf_hash)`. */
export async function sealSwarmChunk(
  sk: SwarmKeys,
  index: number,
  plain: Uint8Array,
  explicitLeafHash?: Uint8Array,
): Promise<Uint8Array> {
  const leafHash =
    explicitLeafHash && explicitLeafHash.length === 32
      ? explicitLeafHash
      : await swarmLeafHashBytes(sk, index, plain);
  const aad = p2pSwarmV2Aad(sk.transferId, index, leafHash);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: bs(chunkNonce(index)), additionalData: bs(aad) },
      sk.chunkKey,
      bs(plain),
    ),
  );
  return concatBytes(leafHash, ct);
}

/** Opens canonical v2 P2P chunk (`[32B leafHash][ct+tag]`) and verifies keyed Bao leaf hash in constant time (no legacy v1 downgrade). */
export async function openSwarmChunk(sk: SwarmKeys, index: number, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed.length < 32 + 16) {
    throw new Error(`P2P swarm v2 chunk truncated at index ${index} (${sealed.length}B < 48B)`);
  }
  const leafHash = sealed.subarray(0, 32);
  const ct = sealed.subarray(32);
  const aadV2 = p2pSwarmV2Aad(sk.transferId, index, leafHash);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bs(chunkNonce(index)), additionalData: bs(aadV2) },
      sk.chunkKey,
      bs(ct),
    ),
  );
  const expectedLeafHash = await swarmLeafHashBytes(sk, index, plain);
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= leafHash[i] ^ expectedLeafHash[i];
  }
  if (diff !== 0) {
    throw new Error(`P2P swarm v2 Bao leaf hash verification failed at chunk ${index}`);
  }
  return plain;
}

/** Keyed Bao-style leaf hash hex: HMAC-SHA256(index || SHA-256(chunk)) — index-bound, plaintext-hash never exposed. */
export async function swarmLeafHashHex(sk: SwarmKeys, index: number, plain: Uint8Array): Promise<string> {
  return toHex(await swarmLeafHashBytes(sk, index, plain));
}

/* --------------------------------------------------------------------------
   Identity (`?handle=`), 256-Bit Workspace Secrets (`nt98.network.v2`) & Relay Discovery
   -------------------------------------------------------------------------- */

export const NETWORK_STORAGE_KEY = 'nt98.network.v2';
export const CLOUD_DEFAULT_RELAY_URL = 'https://relay.agora98.workers.dev';
export const DEFAULT_RELAY_URL = 'http://127.0.0.1:4198';
export const DEFAULT_PUBLIC_RELAY_URL: string = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEFAULT_RELAY_URL ||
  CLOUD_DEFAULT_RELAY_URL
)
  .trim()
  .replace(/\/+$/, '');
export const KNOWN_HANDLES = ['operator', 'cypher', 'kestrel', 'nullptr'] as const;

const DEFAULT_WORKSPACE_META: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'srv-nt98-core', name: 'NT98 // ZERO-TRUST CORE' },
  { id: 'srv-quake-lan', name: 'QUAKE-LAN // SCRIM NODE' },
  { id: 'srv-sealed-dm', name: 'DIRECT // HPKE SEALED DMs' },
];

const hasWindow = (): boolean => typeof window !== 'undefined' && typeof window.location !== 'undefined';

/**
 * Explicit `?secret=...` override ONLY when `?secret=` is present in `window.location.search`.
 * Never defaults silently to `'nt98-lab'` on normal/public sessions!
 */
export function explicitQuerySecret(): string | null {
  if (!hasWindow()) return null;
  try {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('secret')) return null;
    return params.get('secret') || 'nt98-lab';
  } catch {
    return null;
  }
}

let inMemoryNetworkFallback: PersistedNetworkConfigV2 | null = null;

function ensureValidSecretB64Url(candidate: unknown): string {
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    try {
      const decoded = b64urlDecode(candidate);
      if (decoded.length >= 16) return b64urlEncode(decoded);
    } catch {
      /* regenerate below */
    }
  }
  return generateWorkspaceSecretB64Url();
}

const FAKE_DEFAULT_WORKSPACE_NAMES = new Map<string, string>(
  DEFAULT_WORKSPACE_META.map((d) => [d.id, d.name]),
);

function getSafeLocalStorage(): Storage | null {
  if (hasWindow()) {
    try {
      return typeof window.localStorage !== 'undefined' ? window.localStorage : null;
    } catch {
      return null;
    }
  }
  // In Node 25 without `--localstorage-file`, `globalThis.localStorage` is a lazy getter that emits a warning.
  // Inspecting the property descriptor avoids invoking the built-in getter while supporting test mocks (`globalThis.localStorage = mock`).
  try {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (desc && 'value' in desc && desc.value && typeof (desc.value as Storage).getItem === 'function') {
      return desc.value as Storage;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function savePersistedNetworkConfig(cfg: PersistedNetworkConfigV2): void {
  const labSecretActive = explicitQuerySecret() !== null;
  const filteredWorkspaces: Record<string, StoredWorkspaceConfig> = {};
  for (const [id, ws] of Object.entries(cfg.workspaces ?? {})) {
    if (!labSecretActive && FAKE_DEFAULT_WORKSPACE_NAMES.get(id) === ws.name) {
      continue;
    }
    filteredWorkspaces[id] = ws;
  }
  const toSave: PersistedNetworkConfigV2 = {
    handle: cfg.handle,
    relayUrl: cfg.relayUrl,
    workspaces: filteredWorkspaces,
  };
  if (hasWindow()) {
    inMemoryNetworkFallback = toSave;
  }
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(NETWORK_STORAGE_KEY, JSON.stringify(toSave));
  } catch {
    /* storage quota or private mode */
  }
}

export function loadPersistedNetworkConfig(): PersistedNetworkConfigV2 {
  const storage = getSafeLocalStorage();
  let raw: string | null = null;
  if (storage) {
    try {
      raw = storage.getItem(NETWORK_STORAGE_KEY);
    } catch {
      raw = null;
    }
  }

  let parsed: Partial<PersistedNetworkConfigV2> | null = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw) as Partial<PersistedNetworkConfigV2>;
    } catch {
      parsed = null;
    }
  } else if (hasWindow() && inMemoryNetworkFallback) {
    parsed = inMemoryNetworkFallback;
  }

  const labSecretActive = explicitQuerySecret() !== null;
  let dirty = false;
  const handle = sanitizeHandle(typeof parsed?.handle === 'string' ? parsed.handle : '') || 'operator';
  const relayUrl = typeof parsed?.relayUrl === 'string' ? parsed.relayUrl.trim().replace(/\/+$/, '') : '';
  const workspaces: Record<string, StoredWorkspaceConfig> = {};

  if (parsed?.workspaces && typeof parsed.workspaces === 'object') {
    for (const [id, ws] of Object.entries(parsed.workspaces)) {
      if (!ws || typeof ws !== 'object') continue;
      const cleanId = id.trim();
      if (!cleanId) continue;
      if (!labSecretActive && FAKE_DEFAULT_WORKSPACE_NAMES.get(cleanId) === ws.name) {
        dirty = true;
        continue;
      }
      const validSecret = ensureValidSecretB64Url(ws.secretB64Url);
      if (validSecret !== ws.secretB64Url) dirty = true;
      const wsRec = ws as StoredWorkspaceConfig & { ownerHandle?: string; ownerPublicKeyHex?: string };
      if (typeof wsRec.ownerHandle === 'string' && wsRec.ownerHandle.trim()) {
        setWorkspaceOwner(cleanId, wsRec.ownerHandle, wsRec.ownerPublicKeyHex);
      }
      workspaces[cleanId] = {
        id: cleanId,
        name: typeof ws.name === 'string' && ws.name.trim() ? ws.name.trim() : cleanId,
        secretB64Url: validSecret,
        relayUrl: typeof ws.relayUrl === 'string' && ws.relayUrl.trim() ? ws.relayUrl.trim().replace(/\/+$/, '') : undefined,
      };
    }
  }

  // Zero fake default workspaces on fresh production boot!
  // Seed DEFAULT_WORKSPACE_META in memory only when `?secret=` lab mode is active (or headless Node without window, never persisted).
  if (labSecretActive || !hasWindow()) {
    for (const def of DEFAULT_WORKSPACE_META) {
      if (!workspaces[def.id]) {
        workspaces[def.id] = {
          id: def.id,
          name: def.name,
          secretB64Url: generateWorkspaceSecretB64Url(),
        };
        if (labSecretActive) dirty = true;
      }
    }
  }

  const normalized: PersistedNetworkConfigV2 = { handle, relayUrl, workspaces };
  if (dirty || (!parsed && labSecretActive)) {
    savePersistedNetworkConfig(normalized);
  } else if (hasWindow()) {
    inMemoryNetworkFallback = normalized;
  }
  return normalized;
}

/**
 * Auto-import `#agora98-join=...` or `?invite=...` on startup if present in `window.location`,
 * persist into `nt98.network.v2`, and scrub the secret fragment from the address bar.
 */
export function consumeStartupInviteFromLocation(): AgoraInviteParsed | null {
  if (!hasWindow()) return null;
  try {
    const hash = window.location.hash || '';
    const search = new URLSearchParams(window.location.search);
    const inviteQuery = search.get('invite');
    const hasHashInvite =
      hash.startsWith('#agora98-join=') ||
      hash.startsWith('#agora98://') ||
      /[#&?]k=[A-Za-z0-9\-_]{22,}/.test(hash);

    if (!inviteQuery && !hasHashInvite) return null;

    const parsed = parseAgoraInviteUri(inviteQuery ?? window.location.href);
    if (parsed.ownerHandle) {
      setWorkspaceOwner(parsed.workspaceId, parsed.ownerHandle, parsed.ownerPublicKeyHex);
    }
    const cfg = loadPersistedNetworkConfig();
    cfg.workspaces[parsed.workspaceId] = {
      id: parsed.workspaceId,
      name: parsed.workspaceName,
      secretB64Url: parsed.secretB64Url,
      relayUrl: parsed.relayUrl || undefined,
    };
    // Keep `cfg.relayUrl` pinned to the operator's Social & Friends Relay;
    // the joined server connects to its own `workspaces[workspaceId].relayUrl` slot in the multi-relay pool.
    savePersistedNetworkConfig(cfg);

    if (typeof window.history?.replaceState === 'function') {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('invite');
      cleanUrl.hash = '';
      window.history.replaceState(null, '', cleanUrl.toString());
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function workspaceSecretFingerprintHex(secretB64Url: string): Promise<string> {
  const bytes = b64urlDecode(secretB64Url);
  const digest = await sha256(utf8('nt98-workspace-fp-v2'), bytes);
  const hex = toHex(digest.subarray(0, 8));
  return `${hex.slice(0, 4)}:${hex.slice(4, 8)}:${hex.slice(8, 12)}:${hex.slice(12, 16)}`;
}

export function resolveLocalHandle(): string {
  const cfg = loadPersistedNetworkConfig();
  if (hasWindow()) {
    try {
      const q = new URLSearchParams(window.location.search).get('handle');
      if (q) {
        const h = sanitizeHandle(q);
        if (h) {
          try {
            if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('nt98.handle', h);
            if (typeof localStorage !== 'undefined') localStorage.setItem('nt98.lastHandle', h);
          } catch {
            /* storage may be blocked */
          }
          if (cfg.handle !== h) {
            cfg.handle = h;
            savePersistedNetworkConfig(cfg);
          }
          return h;
        }
      }
      if (typeof sessionStorage !== 'undefined') {
        const s = sessionStorage.getItem('nt98.handle');
        if (s) {
          const clean = sanitizeHandle(s);
          if (clean) return clean;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return cfg.handle || 'operator';
}

function buildHandleUrl(handle: string): string {
  if (!hasWindow()) return `?handle=${encodeURIComponent(handle)}`;
  const u = new URL(window.location.href);
  u.searchParams.set('handle', handle);
  return u.toString();
}

export function switchHandleAndReload(handle: string): void {
  const h = sanitizeHandle(handle);
  if (!h) return;
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('nt98.handle', h);
    const cfg = loadPersistedNetworkConfig();
    cfg.handle = h;
    savePersistedNetworkConfig(cfg);
  } catch {
    /* ignore */
  }
  if (hasWindow()) {
    window.location.href = buildHandleUrl(h);
  }
}

export function openPeerWindow(handle: string): void {
  const h = sanitizeHandle(handle);
  if (!h || !hasWindow()) return;
  window.open(buildHandleUrl(h), '_blank');
}

async function fetchJson<T>(url: string, timeoutMs = 1500, init?: RequestInit): Promise<T | null> {
  const ctl = new AbortController();
  const t = globalThis.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', ...init, signal: ctl.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(t);
  }
}

/* --------------------------------------------------------------------------
   Inbound event payloads & Direct WebRTC P2P Mesh Hook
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
  replayed?: boolean;
  seq?: number;
}

export interface InboundReceipt {
  groupId: string;
  messageId: string;
  readerHandle: string;
  readerLeaf: number;
  renderedAtMs: number;
  badge: string;
  signed: boolean;
  pub?: string;
}

export interface InboundCommit {
  groupId: string;
  epoch: number;
  from: string | null;
  authorized: boolean;
  opaque: boolean;
  detail: string;
  treekemApplied?: boolean;
  wasRemoved?: boolean;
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

export interface InboundWebRtcSignal {
  groupId: string;
  epoch: number;
  senderNonce: string;
  sealedPayload: Uint8Array;
}

/* --------------------------------------------------------------------------
   Phase 9: Encrypted workspace-wide control plane (`ws-ctrl:<workspaceId>`)
   --------------------------------------------------------------------------
   Every joined workspace is ALSO subscribed to a deterministic control group
   `ws-ctrl:${workspaceId}` (fixed epoch 1, keyed from the workspace secret like
   any channel) so presence + channel CRUD reach every online member no matter
   which channel they are viewing. Control payloads ride INSIDE ordinary
   `mls_app_msg` AES-256-GCM ciphertexts (`_ctrl` field), so the public blind
   relay routes them natively with zero server changes and sees only opaque
   bytes. Legacy (v0.3) clients that only ever see a channel-scoped control
   message treat it as a harmless `hello` presence ping (`hello: true`).
   -------------------------------------------------------------------------- */

export const WS_CTRL_PREFIX = 'ws-ctrl:';
export const FRIEND_INBOX_PREFIX = 'friend-inbox:';
export const WS_CTRL_EPOCH = 1;
/** Relay caps decoded payloads at 64 KiB; keep sealed control JSON well below it. */
export const WS_CTRL_MAX_JSON_BYTES = 48 * 1024;

export function workspaceControlGroupId(workspaceId: string): string {
  return `${WS_CTRL_PREFIX}${workspaceId.trim() || 'srv-nt98-core'}`;
}

export function isWorkspaceControlGroup(groupId: string): boolean {
  return typeof groupId === 'string' && groupId.startsWith(WS_CTRL_PREFIX);
}

export function isFriendInboxGroup(groupId: string): boolean {
  return typeof groupId === 'string' && groupId.startsWith(FRIEND_INBOX_PREFIX);
}

export function isControlPlaneGroup(groupId: string): boolean {
  return isWorkspaceControlGroup(groupId) || isFriendInboxGroup(groupId);
}

export interface WorkspaceHistoryEntry {
  id: string;
  from: string;
  leaf: number;
  text: string;
  ts: number;
  epoch: number;
}

export type WorkspaceControlPayload =
  | { _ctrl: 'presence_announce'; workspaceId: string; member: PresenceMemberState }
  | { _ctrl: 'presence_request'; workspaceId: string; requester: string }
  | { _ctrl: 'presence_bye'; workspaceId: string; handle: string }
  | {
      _ctrl: 'channel_crud';
      workspaceId: string;
      op: 'add_text' | 'del_text' | 'add_voice' | 'del_voice';
      channelId: string;
      name: string;
      topic?: string;
      actor: string;
      ts: number;
    }
  | { _ctrl: 'history_request'; channelId: string; requester: string; sinceTs: number }
  | { _ctrl: 'history_sync'; channelId: string; messages: WorkspaceHistoryEntry[] }
  | {
      _ctrl: 'member_roster_sync';
      workspaceId: string;
      members: Array<{
        handle: string;
        displayName: string;
        avatarColor: string;
        role?: ServerRoleLabel;
        lastSeenMs: number;
        publicKeyHex?: string;
        dhPublicKeyHex?: string;
        dhSigHex?: string;
        bio?: string;
        statusText?: string;
      }>;
    }
  | {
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
      inboxTag?: string;
      tieBreakerHex?: string;
      bio?: string;
      statusText?: string;
      ts: number;
    }
  | {
      _ctrl: 'call_ring' | 'call_accept' | 'call_decline' | 'call_hangup';
      callId: string;
      from: string;
      to?: string;
      displayName?: string;
      withVideo?: boolean;
      roomId: string;
      ts?: number;
    }
  | {
      _ctrl: 'treekem_kp_announce';
      workspaceId: string;
      keyPackage: TreeKemKeyPackage;
    }
  | {
      _ctrl: 'treekem_welcome';
      workspaceId: string;
      groupId: string;
      epoch: number;
      targetHandle?: string;
      welcome: TreeKemWelcomeBundle;
      from: string;
    };

const WS_CTRL_KINDS = new Set([
  'presence_announce',
  'presence_request',
  'presence_bye',
  'channel_crud',
  'history_request',
  'history_sync',
  'member_roster_sync',
  'friend_handshake',
  'call_ring',
  'call_accept',
  'call_decline',
  'call_hangup',
  'treekem_kp_announce',
  'treekem_welcome',
]);
const WS_CRUD_OPS = new Set(['add_text', 'del_text', 'add_voice', 'del_voice']);

/** Structural validation of a decrypted control payload (relay/peers are untrusted input). */
export function isWorkspaceControlPayload(x: unknown): x is WorkspaceControlPayload {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (typeof o._ctrl !== 'string' || !WS_CTRL_KINDS.has(o._ctrl)) return false;
  const str = (v: unknown) => typeof v === 'string';
  switch (o._ctrl) {
    case 'presence_announce': {
      const m = o.member as Record<string, unknown> | null | undefined;
      return str(o.workspaceId) && !!m && typeof m === 'object' && str(m.handle);
    }
    case 'presence_request':
      return str(o.workspaceId) && str(o.requester);
    case 'presence_bye':
      return str(o.workspaceId) && str(o.handle);
    case 'channel_crud':
      return (
        str(o.workspaceId) &&
        str(o.op) &&
        WS_CRUD_OPS.has(o.op as string) &&
        str(o.channelId) &&
        str(o.name) &&
        str(o.actor) &&
        typeof o.ts === 'number'
      );
    case 'history_request':
      return str(o.channelId) && str(o.requester) && typeof o.sinceTs === 'number';
    case 'history_sync':
      return str(o.channelId) && Array.isArray(o.messages);
    case 'member_roster_sync':
      return (
        str(o.workspaceId) &&
        Array.isArray(o.members) &&
        o.members.every((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const rec = entry as Record<string, unknown>;
          return str(rec.handle) && str(rec.displayName) && str(rec.avatarColor) && typeof rec.lastSeenMs === 'number';
        })
      );
    case 'friend_handshake':
      return (
        str(o.from) &&
        str(o.displayName) &&
        str(o.avatarColor) &&
        str(o.dmChannelId) &&
        str(o.dmSecretB64Url) &&
        typeof o.ts === 'number'
      );
    case 'call_ring':
    case 'call_accept':
    case 'call_decline':
    case 'call_hangup':
      return str(o.callId) && str(o.from) && str(o.roomId);
    case 'treekem_kp_announce':
      return str(o.workspaceId) && isTreeKemKeyPackageShape(o.keyPackage);
    case 'treekem_welcome':
      return (
        str(o.workspaceId) &&
        str(o.groupId) &&
        typeof o.epoch === 'number' &&
        str(o.from) &&
        isTreeKemWelcomeBundleShape(o.welcome)
      );
    default:
      return false;
  }
}

/* --------------------------------------------------------------------------
   Phase 9: Encrypted local chat-history persistence (pure; Node-testable)
   AES-256-GCM key = HKDF(workspaceSecret, "", "nt98-local-history-v1" || 0x00 || channelId)
   blob = base64( 0x01 || iv(12) || ct || tag(16) ),  AAD = label || 0x00 || channelId
   -------------------------------------------------------------------------- */

export const LOCAL_HISTORY_HKDF_LABEL = 'nt98-local-history-v1';
const LOCAL_HISTORY_VERSION = 0x01;
const EPHEMERAL_HISTORY_KINDS = new Set([
  'file',
  'p2p_file',
  'p2p-file',
  'p2p_offer',
  'p2p_transfer',
  'file_widget',
  'file-widget',
  'p2p_widget',
]);

function historySecretBytes(secret: Uint8Array | string): Uint8Array {
  if (secret instanceof Uint8Array) {
    if (secret.length < 16) throw new Error('Workspace secret too short for history encryption');
    return secret;
  }
  const s = String(secret ?? '');
  try {
    const b = b64urlDecode(s);
    if (b.length >= 16) return b;
  } catch {
    /* not Base64URL: treat as passphrase bytes */
  }
  const raw = utf8(s);
  if (raw.length < 16) throw new Error('Workspace secret too short for history encryption');
  return raw;
}

function historyAad(channelId: string): Uint8Array {
  return concatBytes(utf8(LOCAL_HISTORY_HKDF_LABEL), new Uint8Array([0]), utf8(channelId));
}

async function historyKey(secret: Uint8Array | string, channelId: string): Promise<CryptoKey> {
  const raw = await exporter(historySecretBytes(secret), LOCAL_HISTORY_HKDF_LABEL, utf8(channelId), 32);
  return importAesKey(raw);
}

/** Ephemeral P2P file widgets / transfer cards are never persisted (zero-cache file policy). */
export function isEphemeralHistoryEntry(m: unknown): boolean {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  if (o.ephemeral === true) return true;
  if ('transferId' in o || 'transfer_id' in o || 'p2pTransfer' in o || 'fileWidget' in o) return true;
  const k = typeof o.kind === 'string' ? o.kind : typeof o.type === 'string' ? o.type : '';
  return EPHEMERAL_HISTORY_KINDS.has(k.toLowerCase());
}

export async function encryptHistorySnapshot(
  workspaceSecret: Uint8Array | string,
  channelId: string,
  messages: unknown[],
): Promise<string> {
  const kept = (Array.isArray(messages) ? messages : []).filter((m) => !isEphemeralHistoryEntry(m));
  const key = await historyKey(workspaceSecret, channelId);
  const plain = utf8(JSON.stringify({ v: 1, ch: channelId, savedAtMs: Date.now(), messages: kept }));
  const sealed = await aesGcmSealBytes(key, historyAad(channelId), plain);
  return b64encode(concatBytes(new Uint8Array([LOCAL_HISTORY_VERSION]), sealed));
}

export async function decryptHistorySnapshot<T>(
  workspaceSecret: Uint8Array | string,
  channelId: string,
  blobB64: string,
): Promise<T[]> {
  const bytes = b64decode(String(blobB64 ?? '').trim());
  if (bytes.length < 1 + 12 + 16 || bytes[0] !== LOCAL_HISTORY_VERSION) {
    throw new Error('Malformed or unsupported local history snapshot');
  }
  const key = await historyKey(workspaceSecret, channelId);
  const plain = await aesGcmOpenBytes(key, historyAad(channelId), bytes.subarray(1));
  const parsed = JSON.parse(fromUtf8(plain)) as { v?: number; ch?: string; messages?: unknown };
  if (!parsed || parsed.v !== 1 || parsed.ch !== channelId || !Array.isArray(parsed.messages)) {
    throw new Error('Local history snapshot channel mismatch');
  }
  return parsed.messages as T[];
}

export interface PeerDirectTransport {
  readonly supported: boolean;
  connectedPeerCount(): number;
  allKnownPeersConnected(): boolean;
  allKnownPeersConnectedForGroup?(groupId: string, channel?: 'ks' | 'swarm' | 'ctrl'): boolean;
  setRelayBaseUrl?(url: string | null): void;
  sendKeystrokeDirect(groupId: string, wire: Uint8Array): number;
  sendSframeDirect(groupId: string, epoch: number, packets: Uint8Array[]): number;
  sendP2pChunkDirect(
    groupId: string,
    p: { transferId: string; index: number; total: number; baoHex: string; sealed: Uint8Array },
  ): number;
  sendControlDirect?(groupId: string, epoch: number, sealedPayload: Uint8Array): number;
  onRelayConnected(groupId: string): void;
  onRelayDisconnected(): void;
  onPresenceHint(handle: string, wireLeaf: number, groupId: string): void;
  onSignalEnvelope(groupId: string, epoch: number, senderNonce: string, sealedPayload: Uint8Array): void;
  resetPeers(): void;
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
  onWebRtcSignal: (s: InboundWebRtcSignal) => void;
  onPublished: (e: { kind: string; bytes: number; ok: boolean }) => void;
  /** Phase 9: decrypted `_ctrl` payload from a `ws-ctrl:<id>` (or channel) group. Own echoes are dropped. */
  onControlMessage?: (groupId: string, payload: WorkspaceControlPayload) => void;
  /** RFC 9420 TreeKEM cryptographic expulsion callback (`wasRemoved: true` or blanked leaf). */
  onTreeKemExpelled?: (e: { groupId: string; epoch: number; by: string | null; reason: string }) => void;
  /** RFC 9420 TreeKEM Welcome join callback. */
  onTreeKemWelcome?: (e: { groupId: string; epoch: number; from: string | null }) => void;
}

export const MAX_SSE_TAGS = 64;

interface GroupState {
  epoch: number;
  workspaceId: string;
}

interface WsPublishPending {
  resolve: (res: { status: number; json: Record<string, unknown> | null }) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ExtraRelaySlot {
  relayUrl: string;
  mode: 'LIVE' | 'SIM';
  connecting: boolean;
  lastError: string | null;
  es: EventSource | null;
  ws: WebSocket | null;
  wsPendingPublishes: Map<string, WsPublishPending>;
  wsSubWaiters: Array<(ok: boolean) => void>;
  subSig: string;
  tagMap: Map<string, string>;
  initializedTags: Set<string>;
  tagLastSeq: Map<string, number>;
  lastMaxSeq: number;
  refreshing: boolean;
  refreshQueued: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  errorGraceTimer: ReturnType<typeof setTimeout> | null;
  backoffIdx: number;
  connectEpoch: number;
  consecutivePublishFailures: number;
  subscribedTagCount: number;
  tls: boolean;
  rttMs: number;
  relayVersion: string | null;
  activeSubscribers: number;
}

function normalizeRelayUrlValue(raw?: string | null): string {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

function httpToWsUrl(httpUrl: string): string {
  if (/^https:\/\//i.test(httpUrl)) return `wss://${httpUrl.slice(8)}`;
  if (/^http:\/\//i.test(httpUrl)) return `ws://${httpUrl.slice(7)}`;
  return httpUrl;
}

/* --------------------------------------------------------------------------
   The live client
   -------------------------------------------------------------------------- */

export class LiveRelayClient {
  handle: string;
  rosterLeaf: number;
  wireLeaf: number;
  readonly nonce: string;
  secret: string;

  private readonly session16: number;
  private querySecretOverride: string | null;
  private preferredRelayUrl: string;
  private offlineForced = false;
  private workspaceSecrets = new Map<string, Uint8Array>();
  private workspaceSecretB64 = new Map<string, string>();
  private workspaceRelayUrls = new Map<string, string>();
  private extraSlots = new Map<string, ExtraRelaySlot>();
  private transferRelayUrls = new Map<string, string>();
  private handlers: Partial<LiveHandlers> = {};
  private directTransport: PeerDirectTransport | null = null;
  private directChunkInbox = new Map<string, { sealed: Uint8Array; baoHex: string }>();
  private base: string | null = null;
  private lastConnectedPrimaryUrl: string | null = null;
  private es: EventSource | null = null;
  private ws: WebSocket | null = null;
  private wsReqSeq = 0;
  private primaryWsPendingPublishes = new Map<string, WsPublishPending>();
  private primaryWsSubWaiters: Array<(ok: boolean) => void> = [];
  private wsCapableUrls = new Set<string>();
  private wsUnsupportedUrls = new Set<string>();
  private activeCatchupStreams = new Set<EventSource>();
  private primaryErrorGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private primaryConsecutivePublishFailures = 0;
  private subSig = '';
  private readonly createdAtMs = Date.now();
  private lastMaxSeq = 0;
  private initializedTags = new Set<string>();
  private tagLastSeq = new Map<string, number>();
  private discoveredLookaheadEpochs = new Map<string, number>();
  private bgTagRotationOffset = 0;
  private lastBgRotationAtMs = 0;
  private pinnedPeerPubKeys = new Map<string, string>();
  private authoritativePinnedPeers = new Set<string>();
  private epochListeners = new Set<(groupId: string, epoch: number) => void>();
  private statusListeners = new Set<(status: LiveRelayStatus) => void>();
  private refreshQueued = false;
  private refreshQueuedForce = false;
  private refreshInFlightPromise: Promise<boolean> | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private healthFails = 0;
  private connectEpoch = 0;
  private disconnectedBackoffIdx = 0;
  private static readonly DISCONNECTED_BACKOFF_MS = [4000, 8000, 16000, 30000] as const;
  private static readonly REMOTE_KS_COALESCE_MS = 180;
  private groups = new Map<string, GroupState>();
  private roots = new Map<string, Uint8Array>();
  private keyCache = new Map<string, EpochKeys>();
  private ecoLowRamMode = false;
  private treeKemEpochRoots = new Map<string, Uint8Array>();
  private treeKemSessions = new Map<string, TreeKemGroupSession>();
  private treeKemLockedMinEpoch = new Map<string, number>();
  private treeKemExpelledGroups = new Set<string>();
  private peerTreeKemKeyPackages = new Map<string, TreeKemKeyPackage>();
  private workspacePeerHandles = new Map<string, Set<string>>();
  private localTreeKemBundle: {
    seedKey: string;
    keyPackage: TreeKemKeyPackage;
    keyMaterial: TreeKemLocalKeyMaterial;
  } | null = null;
  private localTreeKemPromise: Promise<{
    keyPackage: TreeKemKeyPackage;
    keyMaterial: TreeKemLocalKeyMaterial;
  } | null> | null = null;
  private groupCommitChains = new Map<string, Promise<void>>();
  private commitAdvanceWaiters = new Map<string, Set<() => void>>();
  private tagMap = new Map<string, string>(); // tag -> groupId (primary subscription)
  private focus: { active?: string; general?: string; voice?: string } = {};
  private priorityDmWorkspaces: Set<string> | null = null;
  private seqCounter: number;
  private readonly receiver = new DatagramReceiver();
  private leafHandles = new Map<number, string>();
  private identityBundle: IdentityKeyBundle | null = null;
  private fallbackSeedHex: string;
  private started = false;
  private sframeRelayInFlight = 0;
  private sframeRelayDropped = 0;
  private recentControlIds = new Set<string>();
  private ksCoalesceMap = new Map<
    string,
    {
      lastPublishMs: number;
      timer: ReturnType<typeof setTimeout> | null;
      pending: { epoch: number; wire: Uint8Array } | null;
    }
  >();
  status: LiveRelayStatus;

  constructor(handle: string) {
    const cleanHandle = sanitizeHandle(handle) || 'operator';
    this.handle = cleanHandle;
    this.rosterLeaf = rosterLeafOf(cleanHandle);
    const sessionBuf = new Uint16Array(1);
    const seqRand = new Uint32Array(1);
    crypto.getRandomValues(sessionBuf);
    crypto.getRandomValues(seqRand);
    this.session16 = sessionBuf[0];
    // 48-bit CSPRNG entropy across (wireLeaf lo-16, 64-bit seq hi-32) eliminates 16-bit birthday nonce collisions
    this.seqCounter = seqRand[0] * 0x10000;
    this.wireLeaf = ((this.rosterLeaf << 16) | this.session16) >>> 0;
    this.nonce = toHex(randomBytes(12));
    this.fallbackSeedHex = toHex(randomBytes(32));

    const persisted = loadPersistedNetworkConfig();
    this.preferredRelayUrl = persisted.relayUrl;
    this.offlineForced = persisted.relayUrl === 'offline' || persisted.relayUrl === 'sim';
    for (const [wsId, ws] of Object.entries(persisted.workspaces)) {
      try {
        const bytes = b64urlDecode(ws.secretB64Url);
        if (bytes.length >= 16) {
          this.workspaceSecrets.set(wsId, bytes);
          this.workspaceSecretB64.set(wsId, b64urlEncode(bytes));
        }
        const wsRelay = normalizeRelayUrlValue(ws.relayUrl);
        if (wsRelay && wsRelay !== 'offline' && wsRelay !== 'sim') {
          this.workspaceRelayUrls.set(wsId, wsRelay);
        }
      } catch {
        /* ignore malformed entry */
      }
    }

    this.querySecretOverride = explicitQuerySecret();
    this.secret =
      this.querySecretOverride ??
      this.workspaceSecretB64.get('srv-nt98-core') ??
      generateWorkspaceSecretB64Url();

    this.status = {
      mode: 'SIM',
      baseUrl: null,
      portLabel: 'SIM',
      connecting: !this.offlineForced,
      lastError: this.offlineForced ? 'Offline Simulator selected by operator' : null,
      activeSubscribers: 0,
      routedEnvelopes: 0,
      routedDatagrams: 0,
      routedSframePackets: 0,
      routedP2pChunks: 0,
      casConflictsRejected: 0,
      relayRssMb: 0,
      subscribedTagCount: 0,
      tls: false,
      rttMs: 0,
      relayVersion: null,
      webrtcPeers: 0,
      socialMode: 'SIM',
      socialBaseUrl: null,
      relayPool: {},
    };
  }

  setHandlers(h: Partial<LiveHandlers>): void {
    this.handlers = h;
  }

  attachDirectTransport(t: PeerDirectTransport | null): void {
    this.directTransport = t;
    t?.setRelayBaseUrl?.(this.base);
    this.emitStatus({ webrtcPeers: t ? t.connectedPeerCount() : 0 });
  }

  updateWebRtcPeerCount(count: number): void {
    if (this.status.webrtcPeers !== count) {
      this.emitStatus({ webrtcPeers: count });
    }
  }

  private isPrimaryLive(): boolean {
    return this.status.mode === 'LIVE' && this.base !== null;
  }

  isSocialLive(): boolean {
    return this.isPrimaryLive();
  }

  private slotTargetForWorkspace(wsId: string): { kind: 'primary' } | { kind: 'extra'; relayUrl: string } {
    const cleanWs = wsId.trim();
    const wsRelay = cleanWs ? this.workspaceRelayUrls.get(cleanWs) : undefined;
    if (wsRelay && wsRelay !== 'offline' && wsRelay !== 'sim') {
      const primaryExpected =
        this.base ??
        (this.status.connecting
          ? normalizeRelayUrlValue(this.preferredRelayUrl) || DEFAULT_PUBLIC_RELAY_URL
          : null);
      if (primaryExpected && wsRelay === primaryExpected) {
        return { kind: 'primary' };
      }
      return { kind: 'extra', relayUrl: wsRelay };
    }
    return { kind: 'primary' };
  }

  private slotTargetForGroup(groupId: string): { kind: 'primary' } | { kind: 'extra'; relayUrl: string } {
    if (isFriendInboxGroup(groupId)) {
      const ownInbox = `friend-inbox:${this.handle}`;
      if (groupId === ownInbox) return { kind: 'primary' };
      const customInboxRelay = this.workspaceRelayUrls.get(groupId);
      if (customInboxRelay && customInboxRelay !== 'offline' && customInboxRelay !== 'sim') {
        if (this.base && customInboxRelay === this.base) return { kind: 'primary' };
        return { kind: 'extra', relayUrl: customInboxRelay };
      }
      return { kind: 'primary' };
    }
    const wsId = this.resolveWorkspaceIdForGroup(groupId);
    return this.slotTargetForWorkspace(wsId);
  }

  private effectiveRelayUrlForGroup(groupId: string): string | null {
    const target = this.slotTargetForGroup(groupId);
    if (target.kind === 'primary') {
      return this.isPrimaryLive() ? this.base : null;
    }
    const slot = this.extraSlots.get(target.relayUrl);
    return slot && slot.mode === 'LIVE' ? slot.relayUrl : null;
  }

  isLive(groupIdOrWorkspaceId?: string): boolean {
    if (this.offlineForced) return false;
    const key = typeof groupIdOrWorkspaceId === 'string' ? groupIdOrWorkspaceId.trim() : '';
    if (key) {
      if (this.workspaceRelayUrls.has(key) || (this.workspaceSecrets.has(key) && !this.groups.has(key))) {
        const wsTarget = this.slotTargetForWorkspace(key);
        if (wsTarget.kind === 'primary') return this.isPrimaryLive();
        return this.extraSlots.get(wsTarget.relayUrl)?.mode === 'LIVE';
      }
      const target = this.slotTargetForGroup(key);
      if (target.kind === 'primary') return this.isPrimaryLive();
      return this.extraSlots.get(target.relayUrl)?.mode === 'LIVE';
    }
    if (this.isPrimaryLive()) return true;
    for (const slot of this.extraSlots.values()) {
      if (slot.mode === 'LIVE') return true;
    }
    return false;
  }

  isUsingQuerySecretOverride(): boolean {
    return this.querySecretOverride !== null;
  }

  getConfiguredRelayUrl(): string {
    if (this.offlineForced) return 'offline';
    return this.base ?? (this.preferredRelayUrl || DEFAULT_PUBLIC_RELAY_URL || DEFAULT_RELAY_URL);
  }

  getWorkspaceRelayUrl(workspaceId: string): string {
    const wsId = String(workspaceId ?? '').trim();
    if (!wsId) return this.getConfiguredRelayUrl();
    const custom = this.workspaceRelayUrls.get(wsId);
    if (custom) return custom;
    return this.getConfiguredRelayUrl();
  }

  async setWorkspaceRelayUrl(workspaceId: string, relayUrl: string): Promise<RelayProbeResult> {
    const wsId = String(workspaceId ?? '').trim();
    const cleanUrl = normalizeRelayUrlValue(relayUrl);
    if (!wsId) {
      return this.probeRelayHealth(cleanUrl);
    }
    if (!cleanUrl || cleanUrl === 'default') {
      this.workspaceRelayUrls.delete(wsId);
    } else {
      this.workspaceRelayUrls.set(wsId, cleanUrl);
    }
    if (!isFriendInboxGroup(wsId)) {
      const cfg = loadPersistedNetworkConfig();
      if (cfg.workspaces[wsId]) {
        cfg.workspaces[wsId] = {
          ...cfg.workspaces[wsId],
          relayUrl: cleanUrl && cleanUrl !== 'default' ? cleanUrl : undefined,
        };
        savePersistedNetworkConfig(cfg);
      }
    }
    const probeTarget = cleanUrl && cleanUrl !== 'default' ? cleanUrl : this.getConfiguredRelayUrl();
    const probeRes = await this.probeRelayHealth(probeTarget);
    if (this.started && !this.offlineForced && webCryptoAvailable()) {
      await this.syncExtraSlots();
      await this.refreshSubscription(true);
    } else {
      this.emitStatus({});
    }
    return probeRes;
  }

  getSocialRelayStatus(): RelaySlotStatus {
    const url =
      this.base ??
      (this.offlineForced
        ? 'offline'
        : normalizeRelayUrlValue(this.preferredRelayUrl) || DEFAULT_PUBLIC_RELAY_URL || DEFAULT_RELAY_URL);
    return {
      relayUrl: url,
      mode: this.isPrimaryLive() ? 'LIVE' : 'SIM',
      connecting: this.status.connecting,
      lastError: this.status.lastError,
      subscribedTagCount: this.status.subscribedTagCount,
      tls: Boolean(this.status.tls),
      rttMs: this.status.rttMs ?? 0,
      relayVersion: this.status.relayVersion ?? null,
      activeSubscribers: this.status.activeSubscribers,
      transport: this.isPrimaryLive() ? 'sse' : 'none',
      role: 'social',
    };
  }

  getWorkspaceRelayStatus(workspaceId: string): RelaySlotStatus {
    const wsId = String(workspaceId ?? '').trim();
    if (!wsId) return this.getSocialRelayStatus();
    const customUrl = this.workspaceRelayUrls.get(wsId);
    if (!customUrl) {
      const social = this.getSocialRelayStatus();
      return { ...social, role: wsId.startsWith('dm:') || isFriendInboxGroup(wsId) ? 'social' : 'shared' };
    }
    if (this.base && customUrl === this.base) {
      const social = this.getSocialRelayStatus();
      return { ...social, role: 'shared' };
    }
    const slot = this.extraSlots.get(customUrl);
    if (slot) {
      return {
        relayUrl: slot.relayUrl,
        mode: slot.mode,
        connecting: slot.connecting,
        lastError: slot.lastError,
        subscribedTagCount: slot.subscribedTagCount,
        tls: slot.tls,
        rttMs: slot.rttMs,
        relayVersion: slot.relayVersion,
        activeSubscribers: slot.activeSubscribers,
        transport: slot.mode === 'LIVE' ? 'sse' : 'none',
        role: 'server',
      };
    }
    const isTls = customUrl.startsWith('https://');
    return {
      relayUrl: customUrl,
      mode: 'SIM',
      connecting: this.started && !this.offlineForced,
      lastError: this.offlineForced ? 'Offline Simulator selected by operator' : null,
      subscribedTagCount: 0,
      tls: isTls,
      rttMs: 0,
      relayVersion: null,
      activeSubscribers: 0,
      transport: 'none',
      role: 'server',
    };
  }

  getRelayPoolStatuses(): RelaySlotStatus[] {
    const out: RelaySlotStatus[] = [this.getSocialRelayStatus()];
    for (const slot of this.extraSlots.values()) {
      out.push({
        relayUrl: slot.relayUrl,
        mode: slot.mode,
        connecting: slot.connecting,
        lastError: slot.lastError,
        subscribedTagCount: slot.subscribedTagCount,
        tls: slot.tls,
        rttMs: slot.rttMs,
        relayVersion: slot.relayVersion,
        activeSubscribers: slot.activeSubscribers,
        transport: slot.mode === 'LIVE' ? 'sse' : 'none',
        role: 'server',
      });
    }
    return out;
  }

  private buildRelayPoolSnapshot(): Record<string, RelaySlotStatus> {
    const map: Record<string, RelaySlotStatus> = {};
    const social = this.getSocialRelayStatus();
    if (social.relayUrl) {
      map[social.relayUrl] = social;
    }
    for (const slot of this.extraSlots.values()) {
      map[slot.relayUrl] = {
        relayUrl: slot.relayUrl,
        mode: slot.mode,
        connecting: slot.connecting,
        lastError: slot.lastError,
        subscribedTagCount: slot.subscribedTagCount,
        tls: slot.tls,
        rttMs: slot.rttMs,
        relayVersion: slot.relayVersion,
        activeSubscribers: slot.activeSubscribers,
        transport: slot.mode === 'LIVE' ? 'sse' : 'none',
        role: 'server',
      };
    }
    return map;
  }

  get stats() {
    return this.receiver.stats;
  }

  /* ----- Runtime Identity, Relay URL & 256-Bit Workspace Secret Management ----- */

  setHandle(newHandle: string): string {
    const clean = sanitizeHandle(newHandle);
    if (!clean) return this.handle;
    if (this.handle !== clean) {
      this.localTreeKemBundle = null;
      this.localTreeKemPromise = null;
    }
    this.handle = clean;
    this.rosterLeaf = rosterLeafOf(clean);
    this.wireLeaf = ((this.rosterLeaf << 16) | this.session16) >>> 0;

    if (hasWindow()) {
      try {
        if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('nt98.handle', clean);
        if (typeof localStorage !== 'undefined') localStorage.setItem('nt98.lastHandle', clean);
      } catch {
        /* ignore */
      }
    }
    const cfg = loadPersistedNetworkConfig();
    cfg.handle = clean;
    savePersistedNetworkConfig(cfg);

    if (this.isLive()) {
      void this.sendHello();
      this.directTransport?.onRelayConnected(this.focus.active ?? this.focus.general ?? 'general-console');
    }
    return this.handle;
  }

  getWorkspaceSecretB64Url(workspaceId: string): string {
    const existing = this.workspaceSecretB64.get(workspaceId);
    if (existing) return existing;
    const generated = generateWorkspaceSecretB64Url();
    const bytes = b64urlDecode(generated);
    this.workspaceSecrets.set(workspaceId, bytes);
    this.workspaceSecretB64.set(workspaceId, generated);
    const cfg = loadPersistedNetworkConfig();
    cfg.workspaces[workspaceId] = {
      id: workspaceId,
      name: cfg.workspaces[workspaceId]?.name ?? workspaceId,
      secretB64Url: generated,
      relayUrl: this.workspaceRelayUrls.get(workspaceId) ?? cfg.workspaces[workspaceId]?.relayUrl,
    };
    savePersistedNetworkConfig(cfg);
    return generated;
  }

  setWorkspaceSecret(
    workspaceId: string,
    secretBytesOrB64Url: Uint8Array | string,
    meta?: {
      name?: string;
      relayUrl?: string;
      ownerHandle?: string;
      ownerPubKeyHex?: string;
      skipControlGroup?: boolean;
    },
  ): string {
    const wsId = workspaceId.trim() || 'srv-nt98-core';
    if (meta?.ownerHandle) {
      setWorkspaceOwner(wsId, meta.ownerHandle, meta.ownerPubKeyHex);
    }
    const bytes =
      typeof secretBytesOrB64Url === 'string'
        ? b64urlDecode(secretBytesOrB64Url)
        : new Uint8Array(secretBytesOrB64Url);
    if (bytes.length < 16) {
      throw new Error(`Workspace secret too short (${bytes.length} bytes; minimum 16 bytes, canonical 32 bytes)`);
    }
    const canonicalB64 = b64urlEncode(bytes);
    const prevSecretB64 = this.workspaceSecretB64.get(wsId);
    this.workspaceSecrets.set(wsId, bytes);
    this.workspaceSecretB64.set(wsId, canonicalB64);
    if (meta?.relayUrl !== undefined) {
      const cleanMetaRelay = normalizeRelayUrlValue(meta.relayUrl);
      if (cleanMetaRelay && cleanMetaRelay !== 'offline' && cleanMetaRelay !== 'sim') {
        this.workspaceRelayUrls.set(wsId, cleanMetaRelay);
      } else if (!cleanMetaRelay) {
        this.workspaceRelayUrls.delete(wsId);
      }
    }
    // Explicit runtime room key change overrides any initial `?secret=` lab param
    this.querySecretOverride = null;
    if (wsId === 'srv-nt98-core') {
      this.secret = canonicalB64;
    }
    if (isFriendInboxGroup(wsId)) {
      if (!this.groups.has(wsId)) {
        this.groups.set(wsId, { epoch: WS_CTRL_EPOCH, workspaceId: wsId });
      }
    } else if (!meta?.skipControlGroup) {
      this.ensureControlGroup(wsId);
    }

    // Evict derived roots & epoch keys for channels in this workspace (including pre-registered inbox/ws-ctrl IDs)
    const evictIds = new Set<string>([wsId, workspaceControlGroupId(wsId)]);
    for (const [groupId, g] of this.groups.entries()) {
      if (g.workspaceId === wsId) evictIds.add(groupId);
    }
    for (const groupId of evictIds) {
      this.roots.get(groupId)?.fill(0);
      this.roots.delete(groupId);
      if (prevSecretB64 !== undefined && prevSecretB64 !== canonicalB64) {
        this.treeKemSessions.delete(groupId);
        this.treeKemLockedMinEpoch.delete(groupId);
        this.treeKemExpelledGroups.delete(groupId);
        for (const [tkId, tkBuf] of [...this.treeKemEpochRoots.entries()]) {
          if (tkId.startsWith(`${groupId}:`)) {
            tkBuf.fill(0);
            this.treeKemEpochRoots.delete(tkId);
          }
        }
      }
      for (const [kId, kVal] of [...this.keyCache.entries()]) {
        if (kId.startsWith(`${groupId}:`)) {
          zeroizeEpochKeys(kVal);
          this.keyCache.delete(kId);
        }
      }
    }

    if (!isFriendInboxGroup(wsId)) {
      const cfg = loadPersistedNetworkConfig();
      const resolvedRelay =
        meta?.relayUrl !== undefined
          ? normalizeRelayUrlValue(meta.relayUrl) || undefined
          : this.workspaceRelayUrls.get(wsId) || cfg.workspaces[wsId]?.relayUrl;
      cfg.workspaces[wsId] = {
        id: wsId,
        name: meta?.name?.trim() || cfg.workspaces[wsId]?.name || wsId,
        secretB64Url: canonicalB64,
        relayUrl: resolvedRelay,
      };
      savePersistedNetworkConfig(cfg);
    }

    // NEVER globally wipe WebRTC peers when updating a DM (`dm:*`) or friend-inbox secret,
    // and NEVER tear down an unrelated active server voice call on workspace key rotation.
    const isDmOrInbox = wsId.startsWith('dm:') || isFriendInboxGroup(wsId);
    const activeVoiceWs = this.focus.voice ? this.groups.get(this.focus.voice)?.workspaceId : undefined;
    const wouldWipeUnrelatedVoice = Boolean(activeVoiceWs && activeVoiceWs !== wsId);
    if (
      prevSecretB64 !== undefined &&
      prevSecretB64 !== canonicalB64 &&
      !isDmOrInbox &&
      !wouldWipeUnrelatedVoice
    ) {
      this.directTransport?.resetPeers();
    }
    if (this.started && !this.offlineForced && webCryptoAvailable()) {
      void (async () => {
        await this.syncExtraSlots();
        if (this.isLive(wsId)) {
          const target = this.slotTargetForWorkspace(wsId);
          if (target.kind === 'primary') {
            await this.discoverEpochs();
            await this.refreshSubscription(true);
          } else {
            const slot = this.extraSlots.get(target.relayUrl);
            if (slot && slot.mode === 'LIVE') {
              await this.discoverEpochs(slot.relayUrl, (g) => {
                const t = this.slotTargetForGroup(g);
                return t.kind === 'extra' && t.relayUrl === slot.relayUrl;
              });
              await this.refreshExtraSlotSubscription(slot, true);
            }
          }
          await this.sendHello();
          this.directTransport?.onRelayConnected(this.focus.active ?? this.focus.general ?? 'general-console');
        } else if (this.isPrimaryLive()) {
          await this.refreshSubscription(false);
        }
      })();
    }
    return canonicalB64;
  }

  setIdentityBundle(bundle: IdentityKeyBundle): void {
    const prevSeed = this.identityBundle?.secretSeedHex;
    this.identityBundle = bundle;
    if (prevSeed !== bundle.secretSeedHex || this.localTreeKemBundle?.seedKey !== `${this.handle}:${bundle.secretSeedHex}`) {
      this.localTreeKemBundle = null;
      this.localTreeKemPromise = null;
    }
    if (/^[0-9a-fA-F]{64}$/.test(bundle.publicKeyHex)) {
      this.pinPeerPublicKey(this.handle, bundle.publicKeyHex);
    }
  }

  async setIdentitySeed(secretSeedHex: string): Promise<IdentityKeyBundle> {
    const bundle = await deriveIdentityKeyBundle(secretSeedHex);
    this.setIdentityBundle(bundle);
    return bundle;
  }

  getIdentityBundle(): IdentityKeyBundle | null {
    return this.identityBundle;
  }

  pinPeerPublicKey(handle: string, publicKeyHex: string): boolean {
    const clean = sanitizeHandle(handle);
    const hex = String(publicKeyHex ?? '').trim().toLowerCase();
    if (!clean || !/^[0-9a-f]{64}$/.test(hex)) return false;
    if (clean === this.handle) {
      this.pinnedPeerPubKeys.set(clean, hex);
      this.authoritativePinnedPeers.add(clean);
      return true;
    }
    const existing = this.pinnedPeerPubKeys.get(clean);
    if (existing && existing !== hex && this.authoritativePinnedPeers.has(clean)) {
      return false;
    }
    this.pinnedPeerPubKeys.set(clean, hex);
    this.authoritativePinnedPeers.add(clean);
    return true;
  }

  unpinPeerPublicKey(handle?: string): void {
    if (handle !== undefined) {
      const clean = sanitizeHandle(handle);
      if (!clean) return;
      this.pinnedPeerPubKeys.delete(clean);
      this.authoritativePinnedPeers.delete(clean);
      return;
    }
    this.pinnedPeerPubKeys.clear();
    this.authoritativePinnedPeers.clear();
    if (this.identityBundle && /^[0-9a-fA-F]{64}$/.test(this.identityBundle.publicKeyHex)) {
      const ownHex = this.identityBundle.publicKeyHex.toLowerCase();
      this.pinnedPeerPubKeys.set(this.handle, ownHex);
      this.authoritativePinnedPeers.add(this.handle);
    }
  }

  clearIdentityCaches(): void {
    this.pinnedPeerPubKeys.clear();
    this.authoritativePinnedPeers.clear();
    this.identityBundle = null;
    this.localTreeKemBundle = null;
    this.localTreeKemPromise = null;
    this.peerTreeKemKeyPackages.clear();
    this.workspacePeerHandles.clear();
    this.treeKemSessions.clear();
    this.treeKemLockedMinEpoch.clear();
    this.treeKemExpelledGroups.clear();
    for (const tkBuf of this.treeKemEpochRoots.values()) tkBuf.fill(0);
    this.treeKemEpochRoots.clear();
    this.recentControlIds.clear();
    this.leafHandles.clear();
    for (const rBuf of this.roots.values()) rBuf.fill(0);
    this.roots.clear();
    for (const kVal of this.keyCache.values()) zeroizeEpochKeys(kVal);
    this.keyCache.clear();
    clearAllWorkspaceAuthRegistries();
  }

  onEpochChange(listener: (groupId: string, epoch: number) => void): () => void {
    this.epochListeners.add(listener);
    return () => {
      this.epochListeners.delete(listener);
    };
  }

  private notifyEpochListeners(groupId: string, epoch: number): void {
    for (const fn of [...this.epochListeners]) {
      try {
        fn(groupId, epoch);
      } catch {
        /* listener errors must not disrupt relay state */
      }
    }
  }

  async waitForWorkspaceReady(wsId: string, timeoutMs = 6000): Promise<boolean> {
    if (this.offlineForced || !webCryptoAvailable()) return false;
    const cleanWs = String(wsId ?? '').trim();
    if (!this.started) {
      this.start();
    }
    const checkReady = (): boolean => {
      const target = cleanWs ? this.slotTargetForWorkspace(cleanWs) : ({ kind: 'primary' } as const);
      if (target.kind === 'primary') {
        return this.isPrimaryLive() && (this.es !== null || (this.ws !== null && this.ws.readyState === 1));
      }
      const slot = this.extraSlots.get(target.relayUrl);
      return Boolean(
        slot &&
          slot.mode === 'LIVE' &&
          (slot.es !== null || (slot.ws !== null && slot.ws.readyState === 1)),
      );
    };

    await this.syncExtraSlots();
    if (checkReady()) {
      await this.flushSubscription();
      return checkReady();
    }

    const boundedMs = Math.max(100, Math.min(30_000, Math.floor(timeoutMs)));
    const deadline = Date.now() + boundedMs;
    const becameLive = await new Promise<boolean>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.statusListeners.delete(onStatus);
        if (pollTimer !== null) globalThis.clearInterval(pollTimer);
        if (timeoutTimer !== null) globalThis.clearTimeout(timeoutTimer);
        resolve(ok);
      };
      const onStatus = () => {
        if (checkReady()) finish(true);
      };
      this.statusListeners.add(onStatus);
      if (checkReady()) {
        finish(true);
        return;
      }
      if (!this.base && !this.status.connecting) {
        void this.connectCycle(undefined, undefined, this.connectEpoch);
      }
      pollTimer = globalThis.setInterval(() => {
        if (checkReady()) {
          finish(true);
        } else if (Date.now() >= deadline) {
          finish(false);
        }
      }, 60);
      (pollTimer as unknown as { unref?: () => void })?.unref?.();
      timeoutTimer = globalThis.setTimeout(() => finish(checkReady()), boundedMs);
      (timeoutTimer as unknown as { unref?: () => void })?.unref?.();
    });

    if (!becameLive) return false;
    await this.flushSubscription();
    return checkReady();
  }

  setWorkspaceOwner(workspaceId: string, ownerHandle: string, ownerPubKeyHex?: string): void {
    setWorkspaceOwner(workspaceId, ownerHandle, ownerPubKeyHex);
    if (ownerPubKeyHex) {
      this.pinPeerPublicKey(ownerHandle, ownerPubKeyHex);
    }
  }

  registerWorkspace(workspaceId: string, ownerHandle?: string, ownerPubKeyHex?: string): void {
    registerWorkspace(workspaceId, ownerHandle, ownerPubKeyHex);
    if (!isFriendInboxGroup(workspaceId)) {
      this.ensureControlGroup(workspaceId);
    }
  }

  async probeRelayHealth(url: string): Promise<RelayProbeResult> {
    const clean = String(url ?? '').trim().replace(/\/+$/, '');
    if (!clean || clean === 'offline' || clean === 'sim') {
      return {
        ok: false,
        rttMs: 0,
        tls: false,
        version: null,
        activeSubscribers: 0,
        error: 'Offline simulator mode',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(clean);
    } catch {
      return {
        ok: false,
        rttMs: 0,
        tls: false,
        version: null,
        activeSubscribers: 0,
        error: 'Invalid URL syntax (expected https://... or http://...)',
      };
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        ok: false,
        rttMs: 0,
        tls: false,
        version: null,
        activeSubscribers: 0,
        error: `Unsupported protocol ${parsed.protocol}`,
      };
    }

    const tls = parsed.protocol === 'https:';
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const ctl = new AbortController();
    const timer = globalThis.setTimeout(() => ctl.abort(), 3500);
    try {
      const res = await fetch(`${clean}/health`, { cache: 'no-store', signal: ctl.signal });
      const rttMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
      if (!res.ok) {
        return {
          ok: false,
          rttMs,
          tls,
          version: null,
          activeSubscribers: 0,
          error: `HTTP ${res.status} from /health`,
        };
      }
      const json = (await res.json()) as {
        ok?: boolean;
        service?: string;
        version?: string;
        active_subscribers?: number;
        websocket_hibernation?: boolean;
        ws_enabled?: boolean;
      };
      if (!json?.ok || json.service !== 'nt98-blind-relay') {
        return {
          ok: false,
          rttMs,
          tls,
          version: null,
          activeSubscribers: 0,
          error: 'Endpoint did not identify as nt98-blind-relay',
        };
      }
      if (json.websocket_hibernation === true || json.ws_enabled === true) {
        this.wsCapableUrls.add(clean);
      } else {
        this.wsCapableUrls.delete(clean);
      }
      return {
        ok: true,
        rttMs,
        tls,
        version: typeof json.version === 'string' ? json.version : '0.1.0',
        activeSubscribers: Number(json.active_subscribers ?? 0),
        error: null,
      };
    } catch (err) {
      const rttMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
      return {
        ok: false,
        rttMs,
        tls,
        version: null,
        activeSubscribers: 0,
        error: (err as Error)?.name === 'AbortError' ? 'Connection timed out (3.5s)' : `Unreachable: ${(err as Error)?.message ?? 'network error'}`,
      };
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  async setRelayUrl(url: string): Promise<RelayProbeResult> {
    const trimmed = String(url ?? '').trim().replace(/\/+$/, '');
    const cfg = loadPersistedNetworkConfig();

    if (trimmed === 'offline' || trimmed === 'sim') {
      this.connectEpoch++;
      this.offlineForced = true;
      this.preferredRelayUrl = 'offline';
      cfg.relayUrl = 'offline';
      savePersistedNetworkConfig(cfg);
      this.clearPrimaryTimers();
      this.closeAllExtraSlots();
      this.closePrimaryWebSocket();
      this.es?.close();
      this.es = null;
      this.subSig = '';
      this.lastMaxSeq = 0;
      this.initializedTags.clear();
      this.tagLastSeq.clear();
      this.transferRelayUrls.clear();
      this.lastConnectedPrimaryUrl = null;
      this.base = null;
      this.directTransport?.setRelayBaseUrl?.(null);
      this.directTransport?.onRelayDisconnected();
      this.emitStatus({
        mode: 'SIM',
        baseUrl: null,
        portLabel: 'SIM',
        connecting: false,
        tls: false,
        rttMs: 0,
        relayVersion: null,
        webrtcPeers: 0,
        lastError: 'Offline Simulator selected by operator',
      });
      return {
        ok: false,
        rttMs: 0,
        tls: false,
        version: null,
        activeSubscribers: 0,
        error: 'Offline Simulator active',
      };
    }

    const myEpoch = ++this.connectEpoch;
    this.offlineForced = false;
    this.preferredRelayUrl = trimmed;
    cfg.relayUrl = trimmed;
    savePersistedNetworkConfig(cfg);

    const isAndroidNative = typeof window !== 'undefined' && '__NT98_ANDROID__' in window;
    const explicitFallbackUrl = trimmed || DEFAULT_PUBLIC_RELAY_URL || (isAndroidNative ? '' : DEFAULT_RELAY_URL);
    const targetProbeUrl = explicitFallbackUrl;
    const switchingPrimaryRelay = Boolean(
      this.lastConnectedPrimaryUrl && explicitFallbackUrl !== this.lastConnectedPrimaryUrl,
    );
    this.disconnectedBackoffIdx = 0;
    this.clearPrimaryTimers();
    this.closePrimaryWebSocket();
    this.es?.close();
    this.es = null;
    this.subSig = '';
    if (switchingPrimaryRelay) {
      this.lastMaxSeq = 0;
      this.initializedTags.clear();
      this.tagLastSeq.clear();
      this.transferRelayUrls.clear();
      this.lastConnectedPrimaryUrl = null;
    }
    this.base = null;
    this.directTransport?.setRelayBaseUrl?.(explicitFallbackUrl || null);
    this.directTransport?.onRelayDisconnected();
    this.emitStatus({ connecting: true, lastError: null });

    const probeRes: RelayProbeResult = targetProbeUrl
      ? await this.probeRelayHealth(targetProbeUrl)
      : {
          ok: false,
          rttMs: 0,
          tls: false,
          version: null,
          activeSubscribers: 0,
          error: 'No relay URL configured on Android',
        };
    if (myEpoch !== this.connectEpoch || this.offlineForced) {
      return probeRes;
    }
    if (this.started && webCryptoAvailable()) {
      await this.connectCycle(trimmed ? [trimmed] : undefined, probeRes, myEpoch);
      await this.syncExtraSlots();
      if (this.started && !this.offlineForced && myEpoch === this.connectEpoch) {
        this.scheduleNextHealthPoll();
      }
    }
    return probeRes;
  }

  /* ----- group registry / epochs ----- */

  registerGroup(groupId: string, epoch: number, workspaceId = 'srv-nt98-core'): void {
    const existing = this.groups.get(groupId);
    let epochChanged = false;
    if (!existing) {
      this.groups.set(groupId, { epoch, workspaceId });
      epochChanged = true;
    } else {
      if (existing.workspaceId !== workspaceId) {
        existing.workspaceId = workspaceId;
        this.roots.delete(groupId);
      }
      if (!isControlPlaneGroup(groupId) && epoch > existing.epoch) {
        existing.epoch = epoch;
        epochChanged = true;
      }
    }
    if (!isControlPlaneGroup(groupId)) this.ensureControlGroup(workspaceId);
    if (epochChanged) {
      this.notifyEpochListeners(groupId, this.getEpoch(groupId));
    }
    this.scheduleGroupSlotRefresh(groupId);
  }

  /** Phase 9: join (idempotently) the workspace-wide encrypted control group `ws-ctrl:<workspaceId>`. */
  ensureControlGroup(workspaceId: string): string {
    const wsId = workspaceId.trim() || 'srv-nt98-core';
    const ctrl = workspaceControlGroupId(wsId);
    if (!this.groups.has(ctrl)) {
      this.groups.set(ctrl, { epoch: WS_CTRL_EPOCH, workspaceId: wsId });
      this.scheduleGroupSlotRefresh(ctrl);
    }
    return ctrl;
  }

  private scheduleGroupSlotRefresh(groupId: string): void {
    if (!this.started || this.offlineForced || !webCryptoAvailable()) return;
    const target = this.slotTargetForGroup(groupId);
    if (target.kind === 'primary') {
      if (this.isPrimaryLive()) void this.refreshSubscription();
    } else {
      const existing = this.extraSlots.get(target.relayUrl);
      if (existing && existing.mode === 'LIVE') {
        void this.refreshExtraSlotSubscription(existing);
      } else {
        void this.syncExtraSlots();
      }
    }
  }

  controlGroupFor(workspaceId: string): string {
    return this.ensureControlGroup(workspaceId);
  }

  workspaceIdOfGroup(groupId: string): string | null {
    return this.groups.get(groupId)?.workspaceId ?? null;
  }

  /** Phase 9: forget every channel + control group of a deleted/left workspace and resubscribe. */
  unregisterWorkspace(workspaceId: string): void {
    clearWorkspaceOwner(workspaceId);
    let changed = false;
    const evictIds = new Set<string>([workspaceId, workspaceControlGroupId(workspaceId)]);
    for (const [groupId, g] of [...this.groups.entries()]) {
      if (g.workspaceId !== workspaceId && groupId !== workspaceId) continue;
      this.groups.delete(groupId);
      evictIds.add(groupId);
      changed = true;
    }
    for (const groupId of evictIds) {
      this.roots.get(groupId)?.fill(0);
      this.roots.delete(groupId);
      this.treeKemSessions.delete(groupId);
      this.treeKemLockedMinEpoch.delete(groupId);
      this.treeKemExpelledGroups.delete(groupId);
      for (const [tkId, tkBuf] of [...this.treeKemEpochRoots.entries()]) {
        if (tkId.startsWith(`${groupId}:`)) {
          tkBuf.fill(0);
          this.treeKemEpochRoots.delete(tkId);
        }
      }
      for (const [kId, kVal] of [...this.keyCache.entries()]) {
        if (kId.startsWith(`${groupId}:`)) {
          zeroizeEpochKeys(kVal);
          this.keyCache.delete(kId);
        }
      }
    }
    this.workspacePeerHandles.delete(workspaceId);
    this.workspaceSecrets.get(workspaceId)?.fill(0);
    this.workspaceSecrets.delete(workspaceId);
    this.workspaceSecretB64.delete(workspaceId);
    this.workspaceRelayUrls.delete(workspaceId);
    if (this.started && !this.offlineForced) {
      void this.syncExtraSlots();
      if (changed && this.isPrimaryLive()) void this.refreshSubscription();
    }
  }

  getEpoch(groupId: string): number {
    return this.groups.get(groupId)?.epoch ?? 1;
  }

  setPriorityDmWorkspaces(dmIds: Iterable<string>): void {
    this.priorityDmWorkspaces = new Set(
      [...dmIds].filter((id) => typeof id === 'string' && id.startsWith('dm:')),
    );
    if (this.isPrimaryLive()) void this.refreshSubscription();
  }

  setFocus(f: { active?: string; general?: string; voice?: string | null }): void {
    this.focus = { ...this.focus, ...f, voice: f.voice === null ? undefined : (f.voice ?? this.focus.voice) };
    const activeWs = this.focus.active ? this.groups.get(this.focus.active)?.workspaceId : undefined;
    if (activeWs && !isFriendInboxGroup(activeWs) && !activeWs.startsWith('dm:')) {
      setActiveRbacWorkspace(activeWs);
    }
    if (this.isPrimaryLive()) void this.refreshSubscription();
    for (const slot of this.extraSlots.values()) {
      if (slot.mode === 'LIVE') void this.refreshExtraSlotSubscription(slot);
    }
  }

  private resolveWorkspaceIdForGroup(groupId: string): string {
    const mapped = this.groups.get(groupId)?.workspaceId;
    if (mapped) return mapped;
    if (isWorkspaceControlGroup(groupId)) {
      const inner = groupId.slice(WS_CTRL_PREFIX.length);
      if (inner) return inner;
    }
    if (isFriendInboxGroup(groupId) || groupId.startsWith('dm:')) return groupId;
    return 'srv-nt98-core';
  }

  private workspaceSecretBytesForGroup(groupId: string): Uint8Array {
    const wsId = this.resolveWorkspaceIdForGroup(groupId);
    let secretBytes = this.workspaceSecrets.get(wsId);
    if (!secretBytes) {
      const b64 = this.getWorkspaceSecretB64Url(wsId);
      secretBytes = b64urlDecode(b64);
      this.workspaceSecrets.set(wsId, secretBytes);
    }
    return secretBytes;
  }

  private async rootFor(groupId: string): Promise<Uint8Array> {
    let r = this.roots.get(groupId);
    if (!r) {
      const expectedWs = this.groups.get(groupId)?.workspaceId;
      const expectedSecB64 = expectedWs ? this.workspaceSecretB64.get(expectedWs) : undefined;
      if (this.querySecretOverride !== null) {
        r = await groupRootFor(groupId, this.querySecretOverride);
      } else {
        const wsSecret = this.workspaceSecretBytesForGroup(groupId);
        r = await exporter(wsSecret, 'nt98-workspace-group-root-v2', utf8(groupId), 32);
      }
      if (
        expectedWs !== undefined &&
        this.groups.get(groupId)?.workspaceId === expectedWs &&
        this.workspaceSecretB64.get(expectedWs) === expectedSecB64
      ) {
        this.roots.set(groupId, r);
      }
    }
    return r;
  }

  setEcoLowRamMode(enabled: boolean): void {
    const next = Boolean(enabled);
    this.ecoLowRamMode = next;
    for (const [groupId, g] of this.groups.entries()) {
      this.pruneAndZeroizeGroupEpochs(groupId, g.epoch);
    }
    this.trimKeyCacheLru();
  }

  isEcoLowRamMode(): boolean {
    return this.ecoLowRamMode;
  }

  private maxKeyCacheEntries(): number {
    return this.ecoLowRamMode ? 160 : 600;
  }

  private trimKeyCacheLru(): void {
    const limit = this.maxKeyCacheEntries();
    while (this.keyCache.size > limit) {
      const oldestKey = this.keyCache.keys().next().value;
      if (!oldestKey) break;
      const evicted = this.keyCache.get(oldestKey);
      zeroizeEpochKeys(evicted);
      this.keyCache.delete(oldestKey);
    }
  }

  /**
   * Evict and zeroize (`fill(0)`) all cached `EpochKeys` & `treeKemEpochRoots` for `groupId`
   * older than the 3-epoch active window `[latestEpoch - 2, latestEpoch - 1, latestEpoch]`.
   */
  pruneAndZeroizeGroupEpochs(groupId: string, latestEpoch = this.getEpoch(groupId)): number {
    const minRetainedEpoch = Math.max(1, latestEpoch - 2);
    const prefix = `${groupId}:`;
    let evictedCount = 0;
    for (const [kId, kVal] of [...this.keyCache.entries()]) {
      if (!kId.startsWith(prefix)) continue;
      const e = Number(kId.slice(prefix.length));
      if (Number.isFinite(e) && e < minRetainedEpoch) {
        zeroizeEpochKeys(kVal);
        this.keyCache.delete(kId);
        evictedCount++;
      }
    }
    for (const [tkId, tkBuf] of [...this.treeKemEpochRoots.entries()]) {
      if (!tkId.startsWith(prefix)) continue;
      const e = Number(tkId.slice(prefix.length));
      if (Number.isFinite(e) && e < minRetainedEpoch) {
        tkBuf.fill(0);
        this.treeKemEpochRoots.delete(tkId);
      }
    }
    return evictedCount;
  }

  getCachedEpochsForGroup(groupId: string): number[] {
    const prefix = `${groupId}:`;
    const out: number[] = [];
    for (const kId of this.keyCache.keys()) {
      if (!kId.startsWith(prefix)) continue;
      const e = Number(kId.slice(prefix.length));
      if (Number.isFinite(e)) out.push(e);
    }
    return out.sort((a, b) => a - b);
  }

  /**
   * Install a fresh RFC 9420 TreeKEM `epochRootSecret` for `(groupId, epoch)` so
   * `deriveEpochKeys(epochRootSecret, epoch)` derives `es`, `keystrokeKey`, `routeTagHex`,
   * `appKey`, and `sframeBase` from the TreeKEM `UpdatePath` secret instead of static `groupRoot`.
   */
  installTreeKemEpochRoot(groupId: string, epoch: number, epochRootSecret: Uint8Array): void {
    const cleanGroup = String(groupId ?? '').trim();
    if (!cleanGroup || !Number.isFinite(epoch) || epoch < 0) {
      throw new Error('installTreeKemEpochRoot requires valid groupId and non-negative epoch');
    }
    if (!(epochRootSecret instanceof Uint8Array) || epochRootSecret.length < 16) {
      throw new Error('installTreeKemEpochRoot requires >= 16-byte epochRootSecret');
    }
    const id = `${cleanGroup}:${Math.floor(epoch)}`;
    const prevRoot = this.treeKemEpochRoots.get(id);
    if (prevRoot) prevRoot.fill(0);
    const rootCopy = new Uint8Array(epochRootSecret);
    this.treeKemEpochRoots.set(id, rootCopy);
    this.treeKemExpelledGroups.delete(cleanGroup);

    const prevMin = this.treeKemLockedMinEpoch.get(cleanGroup);
    if (prevMin === undefined || Math.floor(epoch) < prevMin) {
      this.treeKemLockedMinEpoch.set(cleanGroup, Math.floor(epoch));
    }

    const staleCached = this.keyCache.get(id);
    if (staleCached) {
      zeroizeEpochKeys(staleCached);
      this.keyCache.delete(id);
    }
    this.pruneAndZeroizeGroupEpochs(cleanGroup, Math.max(this.getEpoch(cleanGroup), Math.floor(epoch)));
    this.scheduleGroupSlotRefresh(cleanGroup);
  }

  installTreeKemSession(
    groupId: string,
    session: TreeKemGroupSession,
    epochRootSecret?: Uint8Array,
  ): void {
    const cleanGroup = String(groupId ?? '').trim();
    if (!cleanGroup || !session) return;
    this.treeKemSessions.set(cleanGroup, session);
    const sessionEpoch =
      typeof session.epoch === 'number' && Number.isFinite(session.epoch) && session.epoch >= 1
        ? Math.floor(session.epoch)
        : this.getEpoch(cleanGroup);
    if (epochRootSecret) {
      this.installTreeKemEpochRoot(cleanGroup, sessionEpoch, epochRootSecret);
    }
    if (!this.groups.has(cleanGroup)) {
      this.registerGroup(cleanGroup, sessionEpoch);
    } else if (sessionEpoch > this.getEpoch(cleanGroup)) {
      this.noteAuthenticatedEpoch(cleanGroup, sessionEpoch);
    }
  }

  getTreeKemSession(groupId: string): TreeKemGroupSession | null {
    return this.treeKemSessions.get(String(groupId ?? '').trim()) ?? null;
  }

  isTreeKemActive(groupId: string): boolean {
    const cleanGroup = String(groupId ?? '').trim();
    return this.treeKemSessions.has(cleanGroup) || this.treeKemLockedMinEpoch.has(cleanGroup);
  }

  isGroupExpelled(groupId: string): boolean {
    return this.treeKemExpelledGroups.has(String(groupId ?? '').trim());
  }

  purgeExpelledGroup(groupId: string, epoch = this.getEpoch(groupId), by: string | null = null, reason = 'TreeKEM leaf removed'): void {
    const cleanGroup = String(groupId ?? '').trim();
    if (!cleanGroup) return;
    this.treeKemExpelledGroups.add(cleanGroup);
    const prevMin = this.treeKemLockedMinEpoch.get(cleanGroup);
    this.treeKemLockedMinEpoch.set(
      cleanGroup,
      prevMin !== undefined ? Math.min(prevMin, epoch) : epoch,
    );
    this.treeKemSessions.delete(cleanGroup);
    this.roots.get(cleanGroup)?.fill(0);
    this.roots.delete(cleanGroup);
    const prefix = `${cleanGroup}:`;
    for (const [tkId, tkBuf] of [...this.treeKemEpochRoots.entries()]) {
      if (tkId.startsWith(prefix)) {
        tkBuf.fill(0);
        this.treeKemEpochRoots.delete(tkId);
      }
    }
    for (const [kId, kVal] of [...this.keyCache.entries()]) {
      if (kId.startsWith(prefix)) {
        zeroizeEpochKeys(kVal);
        this.keyCache.delete(kId);
      }
    }
    this.notifyCommitAdvanceWaiters(cleanGroup);
    this.scheduleGroupSlotRefresh(cleanGroup);
    this.handlers.onTreeKemExpelled?.({ groupId: cleanGroup, epoch, by, reason });
  }

  private notifyCommitAdvanceWaiters(groupId: string): void {
    const waiters = this.commitAdvanceWaiters.get(groupId);
    if (!waiters || waiters.size === 0) return;
    for (const fn of [...waiters]) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  async ensureLocalTreeKemKeyMaterial(): Promise<{
    keyPackage: TreeKemKeyPackage;
    keyMaterial: TreeKemLocalKeyMaterial;
  } | null> {
    const wireTreeKem = await resolveWireTreeKemModule();
    if (!wireTreeKem) return null;
    const idBundle = await this.ensureSigningBundle();
    const seedKey = `${this.handle}:${idBundle.secretSeedHex}`;
    if (this.localTreeKemBundle && this.localTreeKemBundle.seedKey === seedKey) {
      return {
        keyPackage: this.localTreeKemBundle.keyPackage,
        keyMaterial: this.localTreeKemBundle.keyMaterial,
      };
    }
    if (this.localTreeKemPromise) {
      return this.localTreeKemPromise;
    }
    this.localTreeKemPromise = (async () => {
      try {
        const seedBytes = /^[0-9a-f]{64}$/i.test(idBundle.secretSeedHex)
          ? fromHex(idBundle.secretSeedHex)
          : undefined;
        const generated = await wireTreeKem.generateTreeKemKeyMaterial({
          handle: this.handle,
          ed25519PubHex: idBundle.publicKeyHex.toLowerCase(),
          ed25519Sign: async (msg: Uint8Array) => toHex(await idBundle.signBytes(msg)),
          seedBytes,
        });
        this.localTreeKemBundle = {
          seedKey,
          keyPackage: generated.keyPackage,
          keyMaterial: generated.keyMaterial,
        };
        this.peerTreeKemKeyPackages.set(this.handle, generated.keyPackage);
        return generated;
      } catch {
        return null;
      } finally {
        this.localTreeKemPromise = null;
      }
    })();
    return this.localTreeKemPromise;
  }

  async registerPeerTreeKemKeyPackage(
    kp: TreeKemKeyPackage,
    workspaceId?: string,
  ): Promise<boolean> {
    if (!isTreeKemKeyPackageShape(kp)) return false;
    const cleanHandle = sanitizeHandle(kp.handle);
    const cleanPub = String(kp.ed25519PubHex ?? '').trim().toLowerCase();
    if (!cleanHandle || !/^[0-9a-f]{64}$/.test(cleanPub)) return false;
    const pinned = this.pinnedPeerPubKeys.get(cleanHandle);
    if (pinned && pinned !== cleanPub) return false;
    const wireTreeKem = await resolveWireTreeKemModule();
    if (wireTreeKem) {
      const valid = await wireTreeKem.verifyTreeKemKeyPackage(kp).catch(() => false);
      if (!valid) return false;
    }
    if (!this.pinPeerPublicKey(cleanHandle, cleanPub)) return false;
    this.peerTreeKemKeyPackages.set(cleanHandle, kp);
    if (workspaceId && workspaceId.trim()) {
      const wsId = workspaceId.trim();
      let set = this.workspacePeerHandles.get(wsId);
      if (!set) {
        set = new Set();
        this.workspacePeerHandles.set(wsId, set);
      }
      set.add(cleanHandle);
    }
    return true;
  }

  getPeerTreeKemKeyPackage(handle: string): TreeKemKeyPackage | null {
    const clean = sanitizeHandle(handle);
    return clean ? (this.peerTreeKemKeyPackages.get(clean) ?? null) : null;
  }

  getWorkspacePeerTreeKemKeyPackages(workspaceId: string): TreeKemKeyPackage[] {
    const handles = this.workspacePeerHandles.get(String(workspaceId ?? '').trim());
    if (!handles || handles.size === 0) return [];
    const out: TreeKemKeyPackage[] = [];
    for (const h of handles) {
      if (h === this.handle) continue;
      const kp = this.peerTreeKemKeyPackages.get(h);
      if (kp) out.push(kp);
    }
    return out;
  }

  async announceTreeKemKeyPackage(workspaceId: string): Promise<TreeKemKeyPackage | null> {
    const wsId = String(workspaceId ?? '').trim();
    if (!wsId || isFriendInboxGroup(wsId) || wsId.startsWith('dm:')) return null;
    const localTk = await this.ensureLocalTreeKemKeyMaterial();
    if (!localTk) return null;
    const ctrlGroup = this.ensureControlGroup(wsId);
    const sent = await this.sendControlMessage(ctrlGroup, {
      _ctrl: 'treekem_kp_announce',
      workspaceId: wsId,
      keyPackage: localTk.keyPackage,
    });
    return sent ? localTk.keyPackage : localTk.keyPackage;
  }

  async initChannelTreeKemGroup(
    groupId: string,
    initialBootstrapSecret?: Uint8Array,
  ): Promise<{ session: TreeKemGroupSession; epochRootSecret: Uint8Array } | null> {
    const cleanGroup = String(groupId ?? '').trim();
    if (!cleanGroup || isControlPlaneGroup(cleanGroup)) return null;
    const wireTreeKem = await resolveWireTreeKemModule();
    const localTk = await this.ensureLocalTreeKemKeyMaterial();
    if (!wireTreeKem || !localTk) return null;
    const bootSecret = initialBootstrapSecret ?? (await this.rootFor(cleanGroup));
    const initRes = await wireTreeKem.initTreeKemGroup(
      cleanGroup,
      localTk.keyPackage,
      localTk.keyMaterial,
      bootSecret,
    );
    const curEpoch = Math.max(
      1,
      this.groups.has(cleanGroup) ? this.getEpoch(cleanGroup) : (initRes.session.epoch || 1),
    );
    this.treeKemSessions.set(cleanGroup, initRes.session);
    this.installTreeKemEpochRoot(cleanGroup, curEpoch, initRes.epochRootSecret);
    return initRes;
  }

  async serializeGroupTreeKemSession(groupId: string): Promise<string | null> {
    const session = this.treeKemSessions.get(String(groupId ?? '').trim());
    if (!session) return null;
    const wireTreeKem = await resolveWireTreeKemModule();
    if (!wireTreeKem) return null;
    try {
      return wireTreeKem.serializeTreeKemSession(session);
    } catch {
      return null;
    }
  }

  async restoreGroupTreeKemSession(
    groupId: string,
    serializedJson: string,
    epochRootSecret?: Uint8Array,
  ): Promise<boolean> {
    const cleanGroup = String(groupId ?? '').trim();
    if (!cleanGroup || !serializedJson) return false;
    const wireTreeKem = await resolveWireTreeKemModule();
    if (!wireTreeKem) return false;
    const session = wireTreeKem.deserializeTreeKemSession(serializedJson);
    if (!session) return false;
    this.installTreeKemSession(cleanGroup, session, epochRootSecret);
    return true;
  }

  async keysFor(groupId: string, epoch: number): Promise<EpochKeys> {
    if (this.treeKemExpelledGroups.has(groupId)) {
      throw new Error(`Cryptographically expelled from TreeKEM group "${groupId}" — epoch keys purged`);
    }
    const id = `${groupId}:${epoch}`;
    let k = this.keyCache.get(id);
    if (k) {
      // Refresh LRU position
      this.keyCache.delete(id);
      this.keyCache.set(id, k);
      return k;
    }

    const tkRoot = this.treeKemEpochRoots.get(id);
    if (tkRoot) {
      k = await deriveEpochKeys(tkRoot, epoch);
      this.keyCache.set(id, k);
      this.trimKeyCacheLru();
      return k;
    }

    const lockedMin = this.treeKemLockedMinEpoch.get(groupId);
    if (lockedMin !== undefined && epoch >= lockedMin) {
      throw new Error(
        `Forward-excluded from TreeKEM group "${groupId}" at epoch ${epoch}: missing UpdatePath epochRootSecret`,
      );
    }

    const expectedWs = this.groups.get(groupId)?.workspaceId;
    const expectedSecB64 = expectedWs ? this.workspaceSecretB64.get(expectedWs) : undefined;
    k = await deriveEpochKeys(await this.rootFor(groupId), epoch);
    if (
      expectedWs !== undefined &&
      this.groups.get(groupId)?.workspaceId === expectedWs &&
      this.workspaceSecretB64.get(expectedWs) === expectedSecB64
    ) {
      this.keyCache.set(id, k);
      this.trimKeyCacheLru();
    }
    return k;
  }

  private keysSync(groupId: string, epoch: number): EpochKeys | undefined {
    if (this.treeKemExpelledGroups.has(groupId)) return undefined;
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

  /** Adopt a strictly higher, authenticated epoch (late join / peer rotation) and zeroize epochs beyond [E-2, E]. */
  noteAuthenticatedEpoch(groupId: string, epoch: number): void {
    if (isControlPlaneGroup(groupId)) return; // control plane is pinned to WS_CTRL_EPOCH
    const g = this.groups.get(groupId);
    if (!g || epoch <= g.epoch) return;
    g.epoch = epoch;
    this.pruneAndZeroizeGroupEpochs(groupId, epoch);
    this.notifyCommitAdvanceWaiters(groupId);
    this.notifyEpochListeners(groupId, epoch);
    this.handlers.onEpoch?.(groupId, epoch);
    this.scheduleGroupSlotRefresh(groupId);
  }

  /** Window check: accept [E-2, E+8] (3-epoch ring + bounded look-ahead). */
  private epochAcceptable(groupId: string, epoch: number): boolean {
    const e = this.getEpoch(groupId);
    return epoch >= e - 2 && epoch <= e + 8;
  }

  /* ----- lifecycle ----- */

  private emitStatus(patch: Partial<LiveRelayStatus>): void {
    const merged: LiveRelayStatus = { ...this.status, ...patch };
    merged.socialMode = merged.mode === 'LIVE' && this.base !== null ? 'LIVE' : 'SIM';
    merged.socialBaseUrl = this.base;
    this.status = merged;
    this.status = {
      ...this.status,
      relayPool: this.buildRelayPoolSnapshot(),
    };
    this.handlers.onStatus?.(this.status);
    for (const fn of [...this.statusListeners]) {
      try {
        fn(this.status);
      } catch {
        /* ignore */
      }
    }
  }

  private clearPrimaryTimers(): void {
    if (this.healthTimer !== null) {
      globalThis.clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.primaryErrorGraceTimer !== null) {
      globalThis.clearTimeout(this.primaryErrorGraceTimer);
      this.primaryErrorGraceTimer = null;
    }
  }

  private clearKeystrokeCoalesceTimers(): void {
    for (const st of this.ksCoalesceMap.values()) {
      if (st.timer !== null) globalThis.clearTimeout(st.timer);
    }
    this.ksCoalesceMap.clear();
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
    this.disconnectedBackoffIdx = 0;
    const myEpoch = ++this.connectEpoch;
    if (!this.offlineForced) {
      void this.syncExtraSlots();
      void this.connectCycle(undefined, undefined, myEpoch).finally(() => {
        if (this.started && !this.offlineForced && myEpoch === this.connectEpoch) {
          void this.syncExtraSlots();
          if (this.healthTimer === null) {
            this.scheduleNextHealthPoll();
          }
        }
      });
    }
  }

  stop(): void {
    this.connectEpoch++;
    this.started = false;
    this.disconnectedBackoffIdx = 0;
    this.clearPrimaryTimers();
    this.clearKeystrokeCoalesceTimers();
    this.closeAllExtraSlots();
    this.closeCatchupStreams();
    this.closePrimaryWebSocket();
    this.es?.close();
    this.es = null;
    this.subSig = '';
    this.transferRelayUrls.clear();
    this.directTransport?.onRelayDisconnected();
  }

  private closeCatchupStreams(): void {
    for (const es of [...this.activeCatchupStreams]) {
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    this.activeCatchupStreams.clear();
  }

  private closeWebSocketWithPending(
    ws: WebSocket | null,
    pendingMap: Map<string, WsPublishPending>,
    subWaiters: Array<(ok: boolean) => void>,
  ): void {
    for (const [, p] of pendingMap) {
      globalThis.clearTimeout(p.timer);
      p.resolve({ status: 0, json: null });
    }
    pendingMap.clear();
    for (const w of subWaiters.splice(0)) {
      w(false);
    }
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close(1000, 'closed');
      } catch {
        /* ignore */
      }
    }
  }

  private closePrimaryWebSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.closeWebSocketWithPending(ws, this.primaryWsPendingPublishes, this.primaryWsSubWaiters);
  }

  private shouldTryWebSocket(relayUrl: string): boolean {
    if (typeof WebSocket !== 'function') return false;
    const clean = normalizeRelayUrlValue(relayUrl);
    if (!clean || this.wsUnsupportedUrls.has(clean)) return false;
    if (this.wsCapableUrls.has(clean)) return true;
    return typeof EventSource === 'undefined';
  }

  private scheduleNextHealthPoll(): void {
    if (this.healthTimer !== null) {
      globalThis.clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    if (!this.started || this.offlineForced) return;
    // Zero `/health` HTTP polling while the live WS/SSE stream is open & healthy
    // (eliminates ~21,600 req/day/client on Cloudflare Workers Free!).
    if (this.base !== null && (this.es !== null || (this.ws !== null && this.ws.readyState === 1))) {
      this.disconnectedBackoffIdx = 0;
      return;
    }
    const idx = Math.min(
      this.disconnectedBackoffIdx,
      LiveRelayClient.DISCONNECTED_BACKOFF_MS.length - 1,
    );
    const delayMs = LiveRelayClient.DISCONNECTED_BACKOFF_MS[idx];
    this.disconnectedBackoffIdx = Math.min(
      this.disconnectedBackoffIdx + 1,
      LiveRelayClient.DISCONNECTED_BACKOFF_MS.length - 1,
    );
    const timer = globalThis.setTimeout(() => void this.healthTick(), delayMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
    this.healthTimer = timer;
  }

  private handlePrimaryStreamDrop(reason = 'Relay stream interrupted — reconnecting'): void {
    if (!this.started || this.offlineForced || !this.base) return;
    this.clearPrimaryTimers();
    this.closePrimaryWebSocket();
    this.es?.close();
    this.es = null;
    this.subSig = '';
    this.base = null;
    this.primaryConsecutivePublishFailures = 0;
    this.disconnectedBackoffIdx = 0;
    this.directTransport?.onRelayDisconnected();
    this.emitStatus({
      mode: 'SIM',
      baseUrl: null,
      portLabel: 'SIM',
      connecting: true,
      tls: false,
      lastError: reason,
    });
    this.scheduleNextHealthPoll();
  }

  private candidateBases(): string[] {
    if (this.offlineForced) return [];
    const out: string[] = [];
    const explicitUrls: string[] = [];
    if (hasWindow()) {
      try {
        const q = new URLSearchParams(window.location.search).get('relay');
        if (q) {
          const normQ = q.trim().replace(/\/+$/, '');
          if (normQ) explicitUrls.push(normQ);
        }
      } catch {
        /* ignore */
      }
    }
    if (this.preferredRelayUrl && this.preferredRelayUrl !== 'offline' && this.preferredRelayUrl !== 'sim') {
      explicitUrls.push(this.preferredRelayUrl);
    }
    out.push(...explicitUrls);
    if (DEFAULT_PUBLIC_RELAY_URL) {
      out.push(DEFAULT_PUBLIC_RELAY_URL);
    }
    const isAndroidNative = typeof window !== 'undefined' && '__NT98_ANDROID__' in window;
    const hasExplicitLoopback = explicitUrls.some((u) =>
      /^https?:\/\/(?:127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(u),
    );
    if (
      hasWindow() &&
      /^https?:$/.test(window.location.protocol) &&
      !/(?:^|\.)tauri\.localhost$|(?:^|\.)ipc\.localhost$/i.test(window.location.hostname) &&
      (!isAndroidNative ||
        !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(window.location.origin) ||
        hasExplicitLoopback)
    ) {
      out.push(window.location.origin);
    }
    if (!isAndroidNative || hasExplicitLoopback) {
      out.push(DEFAULT_RELAY_URL);
    }
    return [...new Set(out.filter(Boolean))];
  }

  private async probe(
    candidates = this.candidateBases(),
    isCancelled?: () => boolean,
  ): Promise<{ url: string; probe: RelayProbeResult } | null> {
    for (const cand of candidates) {
      if (isCancelled?.()) return null;
      const p = await this.probeRelayHealth(cand);
      if (isCancelled?.()) return null;
      if (p.ok) return { url: cand, probe: p };
    }
    return null;
  }

  private async connectCycle(
    explicitCandidates?: string[],
    preProbed?: RelayProbeResult,
    callerEpoch?: number,
  ): Promise<void> {
    if (this.offlineForced || !this.started) return;
    const myEpoch = callerEpoch ?? ++this.connectEpoch;
    const isStale = () => myEpoch !== this.connectEpoch || !this.started || this.offlineForced;
    if (isStale()) return;

    let foundUrl: string | null = null;
    let probeMeta: RelayProbeResult | null = null;

    if (explicitCandidates && explicitCandidates.length === 1 && preProbed?.ok) {
      foundUrl = explicitCandidates[0];
      probeMeta = preProbed;
    } else {
      const discovered = await this.probe(explicitCandidates, isStale);
      if (isStale()) return;
      if (discovered) {
        foundUrl = discovered.url;
        probeMeta = discovered.probe;
      }
    }

    if (!foundUrl || (typeof EventSource === 'undefined' && typeof WebSocket === 'undefined')) {
      if (!isStale()) {
        this.base = null;
        this.directTransport?.setRelayBaseUrl?.(null);
        this.emitStatus({
          mode: 'SIM',
          baseUrl: null,
          portLabel: 'SIM',
          connecting: false,
          tls: false,
          lastError: preProbed?.error ?? 'No Blind Relay reachable — autonomous peer simulator active',
        });
      }
      return;
    }
    if (isStale()) return;
    if (this.lastConnectedPrimaryUrl !== foundUrl) {
      this.lastMaxSeq = 0;
      this.initializedTags.clear();
      this.tagLastSeq.clear();
      this.discoveredLookaheadEpochs.clear();
    }
    this.lastConnectedPrimaryUrl = foundUrl;
    this.base = foundUrl;
    this.primaryConsecutivePublishFailures = 0;
    this.directTransport?.setRelayBaseUrl?.(foundUrl);
    // Close any extra slot that matches `foundUrl` so primary owns it cleanly without duplicate streams
    if (this.extraSlots.has(foundUrl)) {
      this.disposeExtraSlot(foundUrl);
    }
    await this.discoverEpochs(foundUrl, (g) => this.slotTargetForGroup(g).kind === 'primary');
    if (isStale()) return;
    this.subSig = '';
    const ok = await this.refreshSubscription(true);
    if (isStale()) return;
    if (!ok) {
      this.base = null;
      this.directTransport?.setRelayBaseUrl?.(null);
      this.emitStatus({ mode: 'SIM', connecting: false, tls: false, lastError: 'SSE subscribe failed' });
      return;
    }
    const url = new URL(foundUrl);
    const isTls = url.protocol === 'https:';
    this.disconnectedBackoffIdx = 0;
    if (this.healthTimer !== null) {
      globalThis.clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    this.emitStatus({
      mode: 'LIVE',
      baseUrl: foundUrl,
      portLabel: url.port || (isTls ? '443' : '80'),
      connecting: false,
      lastError: null,
      tls: isTls,
      rttMs: probeMeta?.rttMs ?? this.status.rttMs ?? 0,
      relayVersion: probeMeta?.version ?? this.status.relayVersion ?? '0.1.0',
      activeSubscribers: probeMeta?.activeSubscribers ?? this.status.activeSubscribers,
    });
    void this.sendHello();
    this.directTransport?.onRelayConnected(this.focus.active ?? this.focus.general ?? 'general-console');
  }

  /** On-demand `/health` telemetry refresh for operator diagnostics (never called on a 4s background loop). */
  async refreshRelayMetricsNow(workspaceId?: string): Promise<void> {
    if (!this.started || this.offlineForced) return;
    if (workspaceId) {
      const target = this.slotTargetForWorkspace(workspaceId);
      if (target.kind === 'extra') {
        const slot = this.extraSlots.get(target.relayUrl);
        if (slot) {
          const p = await this.probeRelayHealth(slot.relayUrl);
          if (p.ok) {
            slot.rttMs = p.rttMs;
            slot.relayVersion = p.version;
            slot.activeSubscribers = p.activeSubscribers;
            this.emitStatus({});
          }
        }
        return;
      }
    }
    await this.pollConnectedHealth(this.connectEpoch);
  }

  private async pollConnectedHealth(expectedEpoch = this.connectEpoch): Promise<void> {
    if (
      expectedEpoch !== this.connectEpoch ||
      !this.started ||
      this.offlineForced ||
      !this.base
    ) {
      return;
    }
    const targetBase = this.base;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const h = await fetchJson<{
      ok: boolean;
      version?: string;
      active_subscribers: number;
      routed_envelopes: number;
      routed_datagrams: number;
      routed_sframe_packets: number;
      routed_p2p_chunks: number;
      cas_epoch_conflicts_rejected: number;
      memory_rss_mb: number;
    }>(`${targetBase}/health`, 1500);
    if (
      expectedEpoch !== this.connectEpoch ||
      !this.started ||
      this.offlineForced ||
      this.base !== targetBase
    ) {
      return;
    }
    if (!h?.ok) {
      this.healthFails++;
      if (this.healthFails >= 2) {
        this.healthFails = 0;
        this.handlePrimaryStreamDrop('Relay lost — LOCAL SIM MODE (auto-reconnecting)');
      }
      return;
    }
    const rttMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
    this.healthFails = 0;
    this.disconnectedBackoffIdx = 0;
    this.emitStatus({
      activeSubscribers: h.active_subscribers,
      routedEnvelopes: h.routed_envelopes,
      routedDatagrams: h.routed_datagrams,
      routedSframePackets: h.routed_sframe_packets,
      routedP2pChunks: h.routed_p2p_chunks,
      casConflictsRejected: h.cas_epoch_conflicts_rejected,
      relayRssMb: h.memory_rss_mb,
      rttMs,
      relayVersion: h.version ?? this.status.relayVersion ?? '0.1.0',
      webrtcPeers: this.directTransport ? this.directTransport.connectedPeerCount() : 0,
    });
    if (this.status.mode !== 'LIVE') this.emitStatus({ mode: 'LIVE' });
  }

  private async healthTick(): Promise<void> {
    if (this.healthTimer !== null) {
      globalThis.clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
    const myEpoch = this.connectEpoch;
    if (!this.started || this.offlineForced) {
      return;
    }
    try {
      if (!this.base) {
        await this.connectCycle(undefined, undefined, myEpoch);
      } else {
        await this.pollConnectedHealth(myEpoch);
      }
    } finally {
      if (this.started && !this.offlineForced && myEpoch === this.connectEpoch) {
        this.scheduleNextHealthPoll();
      }
    }
  }

  /* ----- Multi-Relay Pool: Dedicated Hosted Community Server Slots ----- */

  private closeAllExtraSlots(): void {
    for (const relayUrl of [...this.extraSlots.keys()]) {
      this.disposeExtraSlot(relayUrl);
    }
    this.extraSlots.clear();
  }

  private disposeExtraSlot(relayUrl: string): void {
    const slot = this.extraSlots.get(relayUrl);
    if (!slot) return;
    slot.connectEpoch++;
    if (slot.reconnectTimer !== null) {
      globalThis.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
    if (slot.errorGraceTimer !== null) {
      globalThis.clearTimeout(slot.errorGraceTimer);
      slot.errorGraceTimer = null;
    }
    this.closeWebSocketWithPending(slot.ws, slot.wsPendingPublishes, slot.wsSubWaiters);
    slot.ws = null;
    slot.es?.close();
    slot.es = null;
    this.extraSlots.delete(relayUrl);
    for (const [tid, url] of [...this.transferRelayUrls.entries()]) {
      if (url === relayUrl) this.transferRelayUrls.delete(tid);
    }
  }

  private neededExtraRelayUrls(): Set<string> {
    const needed = new Set<string>();
    if (!this.started || this.offlineForced || !webCryptoAvailable()) return needed;
    const primaryExpected =
      this.base ??
      (this.status.connecting
        ? normalizeRelayUrlValue(this.preferredRelayUrl) || DEFAULT_PUBLIC_RELAY_URL
        : null);
    for (const [wsId, rawUrl] of this.workspaceRelayUrls.entries()) {
      const cleanUrl = normalizeRelayUrlValue(rawUrl);
      if (!cleanUrl || cleanUrl === 'offline' || cleanUrl === 'sim') continue;
      if (primaryExpected && cleanUrl === primaryExpected) continue;
      if (!/^https?:\/\//i.test(cleanUrl)) continue;
      let hasGroupsOrSecret = this.workspaceSecrets.has(wsId);
      if (!hasGroupsOrSecret) {
        for (const [gId, gs] of this.groups.entries()) {
          if (gs.workspaceId === wsId || gId === wsId) {
            hasGroupsOrSecret = true;
            break;
          }
        }
      }
      if (hasGroupsOrSecret) {
        needed.add(cleanUrl);
      }
    }
    return needed;
  }

  private async syncExtraSlots(): Promise<void> {
    const needed = this.neededExtraRelayUrls();
    let changed = false;
    for (const existingUrl of [...this.extraSlots.keys()]) {
      if (!needed.has(existingUrl)) {
        this.disposeExtraSlot(existingUrl);
        changed = true;
      }
    }
    const connectPromises: Promise<void>[] = [];
    for (const relayUrl of needed) {
      let slot = this.extraSlots.get(relayUrl);
      if (!slot) {
        slot = {
          relayUrl,
          mode: 'SIM',
          connecting: true,
          lastError: null,
          es: null,
          ws: null,
          wsPendingPublishes: new Map(),
          wsSubWaiters: [],
          subSig: '',
          tagMap: new Map(),
          initializedTags: new Set(),
          tagLastSeq: new Map(),
          lastMaxSeq: 0,
          refreshing: false,
          refreshQueued: false,
          reconnectTimer: null,
          errorGraceTimer: null,
          backoffIdx: 0,
          connectEpoch: 0,
          consecutivePublishFailures: 0,
          subscribedTagCount: 0,
          tls: relayUrl.startsWith('https://'),
          rttMs: 0,
          relayVersion: null,
          activeSubscribers: 0,
        };
        this.extraSlots.set(relayUrl, slot);
        changed = true;
        connectPromises.push(this.connectExtraSlot(slot));
      } else if (slot.mode === 'LIVE' && (slot.es || (slot.ws && slot.ws.readyState === 1))) {
        connectPromises.push(this.refreshExtraSlotSubscription(slot, false).then(() => undefined));
      } else if (!slot.connecting && slot.reconnectTimer === null) {
        connectPromises.push(this.connectExtraSlot(slot));
      }
    }
    if (changed) this.emitStatus({});
    if (connectPromises.length > 0) {
      await Promise.all(connectPromises);
    }
  }

  private scheduleExtraSlotReconnect(slot: ExtraRelaySlot): void {
    if (slot.reconnectTimer !== null) {
      globalThis.clearTimeout(slot.reconnectTimer);
      slot.reconnectTimer = null;
    }
    if (!this.started || this.offlineForced || this.extraSlots.get(slot.relayUrl) !== slot) return;
    if (slot.mode === 'LIVE' && (slot.es !== null || (slot.ws !== null && slot.ws.readyState === 1))) {
      slot.backoffIdx = 0;
      return;
    }
    const idx = Math.min(slot.backoffIdx, LiveRelayClient.DISCONNECTED_BACKOFF_MS.length - 1);
    const delayMs = LiveRelayClient.DISCONNECTED_BACKOFF_MS[idx];
    slot.backoffIdx = Math.min(slot.backoffIdx + 1, LiveRelayClient.DISCONNECTED_BACKOFF_MS.length - 1);
    const timer = globalThis.setTimeout(() => {
      slot.reconnectTimer = null;
      void this.connectExtraSlot(slot);
    }, delayMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
    slot.reconnectTimer = timer;
  }

  private handleExtraSlotStreamDrop(slot: ExtraRelaySlot, reason: string): void {
    if (this.extraSlots.get(slot.relayUrl) !== slot) return;
    if (slot.errorGraceTimer !== null) {
      globalThis.clearTimeout(slot.errorGraceTimer);
      slot.errorGraceTimer = null;
    }
    this.closeWebSocketWithPending(slot.ws, slot.wsPendingPublishes, slot.wsSubWaiters);
    slot.ws = null;
    slot.es?.close();
    slot.es = null;
    slot.subSig = '';
    slot.mode = 'SIM';
    slot.connecting = false;
    slot.consecutivePublishFailures = 0;
    slot.lastError = reason;
    slot.backoffIdx = 0;
    this.emitStatus({});
    this.scheduleExtraSlotReconnect(slot);
  }

  private async connectExtraSlot(slot: ExtraRelaySlot): Promise<void> {
    if (!this.started || this.offlineForced || this.extraSlots.get(slot.relayUrl) !== slot) return;
    const myEpoch = ++slot.connectEpoch;
    const isStale = () =>
      !this.started ||
      this.offlineForced ||
      this.extraSlots.get(slot.relayUrl) !== slot ||
      slot.connectEpoch !== myEpoch;

    slot.connecting = true;
    this.emitStatus({});

    const probe = await this.probeRelayHealth(slot.relayUrl);
    if (isStale()) return;

    if (!probe.ok || (typeof EventSource === 'undefined' && typeof WebSocket === 'undefined')) {
      slot.mode = 'SIM';
      slot.connecting = false;
      slot.lastError = probe.error ?? `Hosted Server Relay unreachable (${slot.relayUrl})`;
      this.emitStatus({});
      this.scheduleExtraSlotReconnect(slot);
      return;
    }

    await this.discoverEpochs(slot.relayUrl, (g) => {
      const t = this.slotTargetForGroup(g);
      return t.kind === 'extra' && t.relayUrl === slot.relayUrl;
    });
    if (isStale()) return;

    slot.subSig = '';
    const ok = await this.refreshExtraSlotSubscription(slot, true, myEpoch);
    if (isStale()) return;

    if (!ok) {
      slot.mode = 'SIM';
      slot.connecting = false;
      slot.lastError = `SSE subscribe failed on ${slot.relayUrl}`;
      this.emitStatus({});
      this.scheduleExtraSlotReconnect(slot);
      return;
    }

    slot.mode = 'LIVE';
    slot.connecting = false;
    slot.lastError = null;
    slot.backoffIdx = 0;
    slot.consecutivePublishFailures = 0;
    slot.tls = probe.tls;
    slot.rttMs = probe.rttMs;
    slot.relayVersion = probe.version;
    slot.activeSubscribers = probe.activeSubscribers;
    this.emitStatus({});

    // Announce presence/WebRTC readiness on a group belonging to this server slot
    for (const [gId] of this.groups) {
      const t = this.slotTargetForGroup(gId);
      if (t.kind === 'extra' && t.relayUrl === slot.relayUrl && !isControlPlaneGroup(gId)) {
        void this.sendHello(gId);
        this.directTransport?.onRelayConnected(gId);
        break;
      }
    }
  }

  private async openRelayWebSocket(
    relayUrl: string,
    tags: string[],
    sinceSeq: number,
    pendingMap: Map<string, WsPublishPending>,
    subWaiters: Array<(ok: boolean) => void>,
    onEnvelope: (rawData: string) => void,
    onDrop: (closedWs: WebSocket, reason: string) => void,
  ): Promise<WebSocket | null> {
    if (typeof WebSocket !== 'function' || tags.length === 0) return null;
    const sinceSuffix = sinceSeq > 0 ? `&since=${sinceSeq}` : '';
    const wsUrl = `${httpToWsUrl(relayUrl)}/v1/blind/ws?tags=${tags.join(',')}&client=${this.nonce}&replay=1${sinceSuffix}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.wsUnsupportedUrls.add(normalizeRelayUrlValue(relayUrl));
      return null;
    }

    let readyResolved = false;
    const ready = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        if (readyResolved) return;
        readyResolved = true;
        globalThis.clearTimeout(timer);
        resolve(ok);
      };
      const timer = globalThis.setTimeout(() => finish(false), 2500);
      (timer as unknown as { unref?: () => void })?.unref?.();

      ws.onmessage = (ev: MessageEvent<unknown>) => {
        if (typeof ev.data !== 'string') return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const eventType = typeof parsed.event === 'string' ? parsed.event : '';
        if (eventType === 'ready') {
          finish(true);
          return;
        }
        if (eventType === 'subscribed') {
          const waiter = subWaiters.shift();
          waiter?.(Boolean(parsed.ok !== false));
          return;
        }
        if (eventType === 'published') {
          const reqId = typeof parsed.req_id === 'string' ? parsed.req_id : '';
          if (reqId) {
            const pend = pendingMap.get(reqId);
            if (pend) {
              pendingMap.delete(reqId);
              globalThis.clearTimeout(pend.timer);
              pend.resolve({ status: 200, json: parsed });
            }
          }
          return;
        }
        if (eventType === 'error') {
          const reqId = typeof parsed.req_id === 'string' ? parsed.req_id : '';
          if (reqId) {
            const pend = pendingMap.get(reqId);
            if (pend) {
              pendingMap.delete(reqId);
              globalThis.clearTimeout(pend.timer);
              const errStatus = typeof parsed.status === 'number' ? parsed.status : 400;
              pend.resolve({ status: errStatus, json: parsed });
            }
          } else if (!readyResolved) {
            finish(false);
          } else {
            const waiter = subWaiters.shift();
            waiter?.(false);
          }
          return;
        }
        if (eventType === 'envelope' && parsed.data && typeof parsed.data === 'object') {
          onEnvelope(JSON.stringify(parsed.data));
        }
      };

      ws.onerror = () => {
        if (!readyResolved) {
          finish(false);
        }
      };

      ws.onclose = () => {
        if (!readyResolved) {
          finish(false);
          return;
        }
        onDrop(ws, `Relay WebSocket disconnected (${relayUrl})`);
      };
    });

    if (!ready) {
      this.wsUnsupportedUrls.add(normalizeRelayUrlValue(relayUrl));
      this.closeWebSocketWithPending(ws, pendingMap, subWaiters);
      return null;
    }
    return ws;
  }

  private async updateWebSocketTagsInPlace(
    ws: WebSocket,
    tags: string[],
    subWaiters: Array<(ok: boolean) => void>,
  ): Promise<boolean> {
    if (ws.readyState !== 1 || tags.length === 0) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const waiter = (ok: boolean) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        resolve(ok);
      };
      const timer = globalThis.setTimeout(() => {
        const idx = subWaiters.indexOf(waiter);
        if (idx >= 0) subWaiters.splice(idx, 1);
        waiter(false);
      }, 1500);
      (timer as unknown as { unref?: () => void })?.unref?.();
      subWaiters.push(waiter);
      try {
        ws.send(JSON.stringify({ op: 'subscribe', tags, client: this.nonce }));
      } catch {
        const idx = subWaiters.indexOf(waiter);
        if (idx >= 0) subWaiters.splice(idx, 1);
        waiter(false);
      }
    });
  }

  private catchupColdTags(relayUrl: string, coldTags: string[], slot?: ExtraRelaySlot): void {
    if (coldTags.length === 0 || typeof EventSource === 'undefined') return;
    const url = `${relayUrl}/v1/blind/stream?tags=${coldTags.join(',')}&client=${this.nonce}&replay=1`;
    let catchupEs: EventSource;
    try {
      catchupEs = new EventSource(url);
    } catch {
      return;
    }
    this.activeCatchupStreams.add(catchupEs);
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const closeCatchup = () => {
      if (drainTimer !== null) {
        globalThis.clearTimeout(drainTimer);
        drainTimer = null;
      }
      if (this.activeCatchupStreams.delete(catchupEs)) {
        try {
          catchupEs.close();
        } catch {
          /* ignore */
        }
      }
    };
    const armDrainClose = (ms: number) => {
      if (drainTimer !== null) globalThis.clearTimeout(drainTimer);
      drainTimer = globalThis.setTimeout(closeCatchup, ms);
      (drainTimer as unknown as { unref?: () => void })?.unref?.();
    };
    armDrainClose(2500);
    catchupEs.addEventListener('envelope', (ev) => {
      armDrainClose(120);
      void this.onEnvelopeRaw((ev as MessageEvent<string>).data, slot);
    });
    catchupEs.addEventListener('ready', () => {
      armDrainClose(120);
    });
    catchupEs.onerror = () => {
      closeCatchup();
    };
  }

  private async refreshExtraSlotSubscription(
    slot: ExtraRelaySlot,
    force = false,
    expectedSlotEpoch?: number,
  ): Promise<boolean> {
    if (
      (typeof EventSource === 'undefined' && typeof WebSocket === 'undefined') ||
      this.extraSlots.get(slot.relayUrl) !== slot
    ) {
      return false;
    }
    if (slot.refreshing) {
      slot.refreshQueued = true;
      return true;
    }
    slot.refreshing = true;
    const myEpoch = expectedSlotEpoch ?? slot.connectEpoch;
    try {
      const { tags, map } = await this.desiredTags((g) => {
        const t = this.slotTargetForGroup(g);
        return t.kind === 'extra' && t.relayUrl === slot.relayUrl;
      });
      if (
        !this.started ||
        this.offlineForced ||
        this.extraSlots.get(slot.relayUrl) !== slot ||
        slot.connectEpoch !== myEpoch
      ) {
        return false;
      }
      const sig = tags.slice().sort().join(',');
      if (!force && sig === slot.subSig && (slot.es || (slot.ws && slot.ws.readyState === 1))) return true;
      const coldTags = tags.filter((t) => !slot.initializedTags.has(t));
      const sinceSeq = this.computeSinceCursor(tags, slot.initializedTags, slot.tagLastSeq, slot.lastMaxSeq);
      const sinceSuffix = sinceSeq > 0 ? `&since=${sinceSeq}` : '';
      const prevMap = slot.tagMap;
      const preReadyMap = new Map(prevMap);
      for (const [tag, gId] of map) preReadyMap.set(tag, gId);
      slot.tagMap = preReadyMap;

      if (!force && slot.ws && slot.ws.readyState === 1 && coldTags.length === 0) {
        const updatedWs = await this.updateWebSocketTagsInPlace(slot.ws, tags, slot.wsSubWaiters);
        if (updatedWs) {
          for (const t of tags) slot.initializedTags.add(t);
          slot.tagMap = map;
          slot.subSig = sig;
          slot.subscribedTagCount = tags.length;
          this.emitStatus({});
          return true;
        }
      }

      if (this.shouldTryWebSocket(slot.relayUrl)) {
        const nextWs = await this.openRelayWebSocket(
          slot.relayUrl,
          tags,
          sinceSeq,
          slot.wsPendingPublishes,
          slot.wsSubWaiters,
          (rawData) => {
            if (slot.errorGraceTimer !== null) {
              globalThis.clearTimeout(slot.errorGraceTimer);
              slot.errorGraceTimer = null;
            }
            void this.onEnvelopeRaw(rawData, slot);
          },
          (closedWs, reason) => {
            if (slot.ws === closedWs && this.extraSlots.get(slot.relayUrl) === slot) {
              this.handleExtraSlotStreamDrop(slot, reason);
            }
          },
        );
        if (nextWs) {
          if (
            !this.started ||
            this.offlineForced ||
            this.extraSlots.get(slot.relayUrl) !== slot ||
            slot.connectEpoch !== myEpoch
          ) {
            slot.tagMap = prevMap;
            this.closeWebSocketWithPending(nextWs, slot.wsPendingPublishes, slot.wsSubWaiters);
            return false;
          }
          if (coldTags.length > 0 && sinceSeq > 0) {
            this.catchupColdTags(slot.relayUrl, coldTags, slot);
          }
          for (const t of tags) slot.initializedTags.add(t);
          const oldWs = slot.ws;
          const oldEs = slot.es;
          slot.ws = nextWs;
          slot.es = null;
          slot.tagMap = map;
          slot.subSig = sig;
          slot.subscribedTagCount = tags.length;
          this.emitStatus({});
          if (oldWs && oldWs !== nextWs) {
            this.closeWebSocketWithPending(oldWs, new Map(), []);
          }
          if (oldEs) oldEs.close();
          return true;
        }
      }

      if (typeof EventSource === 'undefined') {
        slot.tagMap = prevMap;
        return false;
      }

      const url = `${slot.relayUrl}/v1/blind/stream?tags=${tags.join(',')}&client=${this.nonce}&replay=1${sinceSuffix}`;
      const next = new EventSource(url);
      next.addEventListener('envelope', (ev) => {
        if (slot.errorGraceTimer !== null) {
          globalThis.clearTimeout(slot.errorGraceTimer);
          slot.errorGraceTimer = null;
        }
        void this.onEnvelopeRaw((ev as MessageEvent<string>).data, slot);
      });
      let readyDone = false;
      const ready = await new Promise<boolean>((resolve) => {
        const t = globalThis.setTimeout(() => resolve(false), 3000);
        next.addEventListener('ready', () => {
          globalThis.clearTimeout(t);
          if (slot.errorGraceTimer !== null) {
            globalThis.clearTimeout(slot.errorGraceTimer);
            slot.errorGraceTimer = null;
          }
          if (!readyDone) {
            readyDone = true;
            resolve(true);
          }
        });
        next.onerror = () => {
          if (!readyDone) return;
          if (slot.es !== next || this.extraSlots.get(slot.relayUrl) !== slot) return;
          if (next.readyState === 2) {
            this.handleExtraSlotStreamDrop(slot, `Hosted Server Relay disconnected (${slot.relayUrl})`);
            return;
          }
          if (slot.errorGraceTimer === null) {
            const grace = globalThis.setTimeout(() => {
              slot.errorGraceTimer = null;
              if (slot.es !== next || next.readyState === 1) return;
              void this.probeRelayHealth(slot.relayUrl).then((p) => {
                if (!p.ok && slot.es === next) {
                  this.handleExtraSlotStreamDrop(
                    slot,
                    p.error ?? `Hosted Server Relay offline (${slot.relayUrl})`,
                  );
                }
              });
            }, 5000);
            (grace as unknown as { unref?: () => void })?.unref?.();
            slot.errorGraceTimer = grace;
          }
        };
      });
      if (
        !ready ||
        !this.started ||
        this.offlineForced ||
        this.extraSlots.get(slot.relayUrl) !== slot ||
        slot.connectEpoch !== myEpoch
      ) {
        slot.tagMap = prevMap;
        next.close();
        return false;
      }
      if (coldTags.length > 0 && sinceSeq > 0) {
        this.catchupColdTags(slot.relayUrl, coldTags, slot);
      }
      for (const t of tags) slot.initializedTags.add(t);
      const oldWs = slot.ws;
      const old = slot.es;
      slot.ws = null;
      slot.es = next;
      slot.tagMap = map;
      slot.subSig = sig;
      slot.subscribedTagCount = tags.length;
      this.emitStatus({});
      if (oldWs) this.closeWebSocketWithPending(oldWs, slot.wsPendingPublishes, slot.wsSubWaiters);
      if (old) old.close();
      return true;
    } finally {
      slot.refreshing = false;
      if (slot.refreshQueued) {
        slot.refreshQueued = false;
        void this.refreshExtraSlotSubscription(slot, false);
      }
    }
  }

  private computeSinceCursor(
    tags: string[],
    initializedTags: Set<string>,
    tagLastSeq: Map<string, number>,
    fallbackMaxSeq: number,
  ): number {
    if (tags.length === 0) return 0;
    const allInitialized = tags.every((t) => initializedTags.has(t));
    if (!allInitialized) {
      // Return the minimum cursor across already-initialized tags to prevent duplicate replay floods
      // on existing tags, while cold uninitialized tags catch up via a targeted cold-tag replay.
      const knownSeqs = tags
        .filter((t) => initializedTags.has(t))
        .map((t) => tagLastSeq.get(t) ?? 0)
        .filter((s) => s > 0);
      if (knownSeqs.length === 0) return 0;
      return Math.min(...knownSeqs);
    }
    let minSeq = Infinity;
    for (const t of tags) {
      const s = tagLastSeq.get(t);
      if (typeof s === 'number' && s > 0 && s < minSeq) {
        minSeq = s;
      }
    }
    if (Number.isFinite(minSeq) && minSeq > 0) return minSeq;
    return fallbackMaxSeq > 0 ? fallbackMaxSeq : 0;
  }

  private canDeriveEpochKeys(groupId: string, epoch: number): boolean {
    if (this.treeKemExpelledGroups.has(groupId)) return false;
    if (this.treeKemEpochRoots.has(`${groupId}:${epoch}`)) return true;
    const lockedMin = this.treeKemLockedMinEpoch.get(groupId);
    if (lockedMin !== undefined && epoch >= lockedMin) return false;
    return true;
  }

  /** Late-join epoch discovery: record candidate epochs from relay snapshot for SSE replay without blind adoption. */
  private async discoverEpochs(
    baseUrl: string | null = this.base,
    filterGroup?: (groupId: string) => boolean,
  ): Promise<void> {
    if (!baseUrl) return;
    const insp = await fetchJson<RelayInspectSnapshot>(`${baseUrl}/v1/blind/inspect`, 2000);
    if (!insp || !Array.isArray(insp.active_routing_tags) || insp.active_routing_tags.length === 0) return;
    const live = new Set(insp.active_routing_tags);
    const publishedTags = new Set(
      (insp.recent_opaque_envelopes ?? []).map((row) => row.routing_tag_hex),
    );
    const activeWs = this.focus.active ? this.groups.get(this.focus.active)?.workspaceId : undefined;
    const focusSet = new Set([this.focus.active, this.focus.general, this.focus.voice].filter(Boolean));
    const manyWorkspaces = this.groups.size > 24;
    for (const [groupId, g] of this.groups) {
      if (isControlPlaneGroup(groupId) || this.treeKemExpelledGroups.has(groupId)) continue;
      if (filterGroup && !filterGroup(groupId)) continue;
      if (this.isTreeKemActive(groupId)) {
        this.discoveredLookaheadEpochs.delete(groupId);
        continue;
      }
      const isHotGroup =
        !manyWorkspaces ||
        focusSet.has(groupId) ||
        (activeWs !== undefined && g.workspaceId === activeWs) ||
        groupId.startsWith('dm:');
      let maxLookahead = isHotGroup ? 48 : 8;
      let best = g.epoch;
      for (let e = g.epoch; e <= g.epoch + maxLookahead; e++) {
        if (!this.canDeriveEpochKeys(groupId, e)) break;
        const k = await this.keysFor(groupId, e);
        if (!live.has(k.routeTagHex)) continue;
        if (!isHotGroup && maxLookahead < 48) maxLookahead = 48;
        if (e === g.epoch) {
          best = e;
          continue;
        }
        // Subscribe to `e` via lookahead ONLY; actual `g.epoch` adoption requires verified Ed25519 commit/message
        if (!this.canDeriveEpochKeys(groupId, e + 1)) break;
        const nextK = await this.keysFor(groupId, e + 1);
        if (publishedTags.has(k.routeTagHex) || live.has(nextK.routeTagHex)) {
          best = e;
        }
      }
      if (best > g.epoch) {
        this.discoveredLookaheadEpochs.set(groupId, best);
      } else {
        this.discoveredLookaheadEpochs.delete(groupId);
      }
    }
  }

  /* ----- SSE subscription (<= 64 tags per relay slot; prioritized head + rotating background tail) ----- */

  private async desiredTags(
    filterGroup?: (groupId: string) => boolean,
  ): Promise<{ tags: string[]; map: Map<string, string> }> {
    const accept = (g: string): boolean =>
      !this.treeKemExpelledGroups.has(g) &&
      (filterGroup ? filterGroup(g) : this.slotTargetForGroup(g).kind === 'primary');
    const priorityWant: Array<{ g: string; e: number }> = [];
    const bgWant: Array<{ g: string; e: number }> = [];
    const f = this.focus;
    // Focus groups + active workspace control group first: E (+E+1, +E-1 for voice)
    for (const g of [f.active, f.general, f.voice]) {
      if (!g || !this.groups.has(g) || !accept(g)) continue;
      const e = this.getEpoch(g);
      priorityWant.push({ g, e }, { g, e: e + 1 });
      if (g === f.voice && e > 1) priorityWant.push({ g, e: e - 1 });
      const disc = this.discoveredLookaheadEpochs.get(g);
      if (disc && disc > e) priorityWant.push({ g, e: disc }, { g, e: disc + 1 });
    }
    const activeWs = f.active ? this.groups.get(f.active)?.workspaceId : undefined;
    const voiceWs = f.voice ? this.groups.get(f.voice)?.workspaceId : undefined;
    const ownInboxId = `friend-inbox:${this.handle}`;
    const ownInboxCtrl = workspaceControlGroupId(ownInboxId);
    const hasOwnInbox = this.groups.has(ownInboxId) || this.groups.has(ownInboxCtrl);
    const isForeignFriendInbox = (g: string): boolean => {
      if (!hasOwnInbox) return false;
      if (isFriendInboxGroup(g)) return g !== ownInboxId;
      if (isWorkspaceControlGroup(g)) {
        const inner = g.slice(WS_CTRL_PREFIX.length);
        return isFriendInboxGroup(inner) && inner !== ownInboxId;
      }
      return false;
    };
    if (voiceWs) {
      const voiceCtrl = workspaceControlGroupId(voiceWs);
      if (this.groups.has(voiceCtrl) && !isForeignFriendInbox(voiceCtrl) && accept(voiceCtrl)) {
        priorityWant.push({ g: voiceCtrl, e: this.getEpoch(voiceCtrl) });
      }
    }
    if (activeWs) {
      const activeCtrl = workspaceControlGroupId(activeWs);
      if (this.groups.has(activeCtrl) && !isForeignFriendInbox(activeCtrl) && accept(activeCtrl)) {
        priorityWant.push({ g: activeCtrl, e: this.getEpoch(activeCtrl) });
      }
    }
    // Own friend-inbox + active server channels + accepted 1-on-1 DM ctrl/chat ahead of cold background servers
    for (const g of [ownInboxId, ownInboxCtrl]) {
      if (this.groups.has(g) && accept(g)) priorityWant.push({ g, e: this.getEpoch(g) });
    }
    const inboxGroups = [...this.groups.keys()].filter(
      (g) => isFriendInboxGroup(g) && !isForeignFriendInbox(g) && accept(g),
    );
    for (const g of inboxGroups) priorityWant.push({ g, e: this.getEpoch(g) });
    if (activeWs) {
      for (const [g, gs] of this.groups.entries()) {
        if (gs.workspaceId === activeWs && !isForeignFriendInbox(g) && accept(g)) {
          priorityWant.push({ g, e: gs.epoch });
          if (!isControlPlaneGroup(g)) priorityWant.push({ g, e: gs.epoch + 1 });
        }
      }
    }
    const allCtrlGroups = [...this.groups.keys()].filter(
      (g) => isWorkspaceControlGroup(g) && !isForeignFriendInbox(g) && accept(g),
    );
    const serverCtrlGroups = allCtrlGroups.filter((g) => !g.slice(WS_CTRL_PREFIX.length).startsWith('dm:'));
    const dmCtrlGroups = allCtrlGroups.filter((g) => g.slice(WS_CTRL_PREFIX.length).startsWith('dm:'));
    const isPriorityDmCtrl = (g: string): boolean => {
      const dmId = g.slice(WS_CTRL_PREFIX.length);
      if (dmId === activeWs || dmId === voiceWs) return true;
      if (this.priorityDmWorkspaces !== null) {
        return this.priorityDmWorkspaces.has(dmId);
      }
      return this.groups.has(dmId);
    };
    const priorityDmCtrlGroups = dmCtrlGroups.filter(isPriorityDmCtrl);
    const coldDmCtrlGroups = dmCtrlGroups.filter((g) => !isPriorityDmCtrl(g));
    priorityDmCtrlGroups.sort(
      (a, b) => Number(this.groups.get(b)?.workspaceId === activeWs) - Number(this.groups.get(a)?.workspaceId === activeWs),
    );
    for (const g of priorityDmCtrlGroups) priorityWant.push({ g, e: this.getEpoch(g) });
    for (const g of this.groups.keys()) {
      if (
        g.startsWith('dm:') &&
        accept(g) &&
        (g === activeWs || g === voiceWs || this.priorityDmWorkspaces === null || this.priorityDmWorkspaces.has(g))
      ) {
        const e = this.getEpoch(g);
        priorityWant.push({ g, e }, { g, e: e + 1 });
        const disc = this.discoveredLookaheadEpochs.get(g);
        if (disc && disc > e) priorityWant.push({ g, e: disc }, { g, e: disc + 1 });
      }
    }
    serverCtrlGroups.sort((a, b) => Number(this.groups.get(b)?.workspaceId === activeWs) - Number(this.groups.get(a)?.workspaceId === activeWs));
    for (const g of serverCtrlGroups) bgWant.push({ g, e: this.getEpoch(g) });
    for (const g of coldDmCtrlGroups) bgWant.push({ g, e: this.getEpoch(g) });
    // Background non-control channels: current E first, then E+1 lookahead + discovered epochs
    for (const g of this.groups.keys()) {
      if (!isControlPlaneGroup(g) && !g.startsWith('dm:') && accept(g)) {
        const e = this.getEpoch(g);
        bgWant.push({ g, e });
        const disc = this.discoveredLookaheadEpochs.get(g);
        if (disc && disc > e) bgWant.push({ g, e: disc });
      }
    }
    for (const g of this.groups.keys()) {
      if (!isControlPlaneGroup(g) && !g.startsWith('dm:') && accept(g)) {
        const e = this.getEpoch(g);
        bgWant.push({ g, e: e + 1 });
      }
    }
    for (const g of this.groups.keys()) {
      if (!isForeignFriendInbox(g) && accept(g)) bgWant.push({ g, e: this.getEpoch(g) });
    }

    const dedupPush = async (
      list: Array<{ g: string; e: number }>,
      tags: string[],
      map: Map<string, string>,
      limit: number,
    ) => {
      for (const w of list) {
        if (tags.length >= limit) break;
        if (!this.canDeriveEpochKeys(w.g, w.e)) continue;
        const k = await this.keysFor(w.g, w.e);
        if (!map.has(k.routeTagHex)) {
          map.set(k.routeTagHex, w.g);
          tags.push(k.routeTagHex);
        }
      }
    };

    const tags: string[] = [];
    const map = new Map<string, string>();
    await dedupPush(priorityWant, tags, map, MAX_SSE_TAGS);
    if (tags.length < MAX_SSE_TAGS && bgWant.length > 0) {
      const remainingSlots = MAX_SSE_TAGS - tags.length;
      const bgUnique: Array<{ tag: string; g: string }> = [];
      const seenBg = new Set<string>(map.keys());
      for (const w of bgWant) {
        if (!this.canDeriveEpochKeys(w.g, w.e)) continue;
        const k = await this.keysFor(w.g, w.e);
        if (!seenBg.has(k.routeTagHex)) {
          seenBg.add(k.routeTagHex);
          bgUnique.push({ tag: k.routeTagHex, g: w.g });
        }
      }
      if (bgUnique.length <= remainingSlots) {
        for (const item of bgUnique) {
          map.set(item.tag, item.g);
          tags.push(item.tag);
        }
      } else {
        const now = Date.now();
        if (this.lastBgRotationAtMs === 0) {
          this.lastBgRotationAtMs = now;
        } else if (now - this.lastBgRotationAtMs >= 30_000) {
          this.bgTagRotationOffset = (this.bgTagRotationOffset + remainingSlots) % bgUnique.length;
          this.lastBgRotationAtMs = now;
        }
        const start = this.bgTagRotationOffset % bgUnique.length;
        for (let i = 0; i < remainingSlots; i++) {
          const item = bgUnique[(start + i) % bgUnique.length];
          map.set(item.tag, item.g);
          tags.push(item.tag);
        }
      }
    }
    if (tags.length === 0) {
      const idleDigest = await sha256(utf8(`nt98-idle-slot-tag-v1|${this.nonce}`));
      tags.push(toHex(idleDigest.subarray(0, 16)));
    }
    return { tags, map };
  }

  /** Ensures every live SSE stream in the multi-relay pool is subscribed to all registered routing tags right now. */
  async flushSubscription(): Promise<boolean> {
    if (this.started && !this.offlineForced && webCryptoAvailable()) {
      await this.syncExtraSlots();
    }
    const results = await Promise.all([
      this.refreshSubscription(false),
      ...[...this.extraSlots.values()]
        .filter((s) => s.mode === 'LIVE')
        .map((s) => this.refreshExtraSlotSubscription(s, false)),
    ]);
    return results.some(Boolean);
  }

  private async refreshSubscription(force = false): Promise<boolean> {
    if (!this.base || (typeof EventSource === 'undefined' && typeof WebSocket === 'undefined')) return false;
    if (this.refreshInFlightPromise) {
      this.refreshQueued = true;
      if (force) this.refreshQueuedForce = true;
      await this.refreshInFlightPromise;
      if (this.refreshInFlightPromise) {
        return this.refreshInFlightPromise;
      }
      return this.refreshSubscription(force);
    }

    const runLoop = async (initialForce: boolean): Promise<boolean> => {
      let nextForce = initialForce;
      let lastOk = false;
      do {
        this.refreshQueued = false;
        this.refreshQueuedForce = false;
        lastOk = await this.performRefreshSubscription(nextForce);
        nextForce = this.refreshQueuedForce;
      } while (this.refreshQueued && this.started && !this.offlineForced && Boolean(this.base));
      return lastOk;
    };

    const p = runLoop(force).finally(() => {
      if (this.refreshInFlightPromise === p) {
        this.refreshInFlightPromise = null;
      }
    });
    this.refreshInFlightPromise = p;
    return p;
  }

  private async performRefreshSubscription(force = false): Promise<boolean> {
    if (!this.base || (typeof EventSource === 'undefined' && typeof WebSocket === 'undefined')) return false;
    const myEpoch = this.connectEpoch;
    const baseUrl = this.base;
    try {
      const { tags, map } = await this.desiredTags((g) => this.slotTargetForGroup(g).kind === 'primary');
      if (!this.started || this.offlineForced || myEpoch !== this.connectEpoch || this.base !== baseUrl) {
        return false;
      }
      const sig = tags.slice().sort().join(',');
      if (!force && sig === this.subSig && (this.es || (this.ws && this.ws.readyState === 1))) return true;
      const coldTags = tags.filter((t) => !this.initializedTags.has(t));
      const sinceSeq = this.computeSinceCursor(tags, this.initializedTags, this.tagLastSeq, this.lastMaxSeq);
      const sinceSuffix = sinceSeq > 0 ? `&since=${sinceSeq}` : '';
      const prevMap = this.tagMap;
      const preReadyMap = new Map(prevMap);
      for (const [tag, gId] of map) preReadyMap.set(tag, gId);
      this.tagMap = preReadyMap;

      if (!force && this.ws && this.ws.readyState === 1 && coldTags.length === 0) {
        const updatedWs = await this.updateWebSocketTagsInPlace(this.ws, tags, this.primaryWsSubWaiters);
        if (updatedWs) {
          for (const t of tags) this.initializedTags.add(t);
          this.tagMap = map;
          this.subSig = sig;
          this.emitStatus({ subscribedTagCount: tags.length });
          return true;
        }
      }

      if (this.shouldTryWebSocket(baseUrl)) {
        const nextWs = await this.openRelayWebSocket(
          baseUrl,
          tags,
          sinceSeq,
          this.primaryWsPendingPublishes,
          this.primaryWsSubWaiters,
          (rawData) => {
            if (this.primaryErrorGraceTimer !== null) {
              globalThis.clearTimeout(this.primaryErrorGraceTimer);
              this.primaryErrorGraceTimer = null;
            }
            void this.onEnvelopeRaw(rawData);
          },
          (closedWs) => {
            if (this.ws === closedWs && this.base === baseUrl) {
              this.handlePrimaryStreamDrop('Social Relay WebSocket closed — reconnecting');
            }
          },
        );
        if (nextWs) {
          if (!this.started || this.offlineForced || myEpoch !== this.connectEpoch || this.base !== baseUrl) {
            this.tagMap = prevMap;
            this.closeWebSocketWithPending(nextWs, this.primaryWsPendingPublishes, this.primaryWsSubWaiters);
            return false;
          }
          if (coldTags.length > 0 && sinceSeq > 0) {
            this.catchupColdTags(baseUrl, coldTags);
          }
          for (const t of tags) this.initializedTags.add(t);
          const oldWs = this.ws;
          const oldEs = this.es;
          this.ws = nextWs;
          this.es = null;
          this.tagMap = map;
          this.subSig = sig;
          this.emitStatus({ subscribedTagCount: tags.length });
          if (oldWs && oldWs !== nextWs) {
            this.closeWebSocketWithPending(oldWs, new Map(), []);
          }
          if (oldEs) oldEs.close();
          return true;
        }
      }

      if (typeof EventSource === 'undefined') {
        this.tagMap = prevMap;
        return false;
      }

      const url = `${baseUrl}/v1/blind/stream?tags=${tags.join(',')}&client=${this.nonce}&replay=1${sinceSuffix}`;
      const next = new EventSource(url);
      next.addEventListener('envelope', (ev) => {
        if (this.primaryErrorGraceTimer !== null) {
          globalThis.clearTimeout(this.primaryErrorGraceTimer);
          this.primaryErrorGraceTimer = null;
        }
        void this.onEnvelopeRaw((ev as MessageEvent<string>).data);
      });
      let readyDone = false;
      const ready = await new Promise<boolean>((resolve) => {
        const t = globalThis.setTimeout(() => resolve(false), 3000);
        next.addEventListener('ready', () => {
          globalThis.clearTimeout(t);
          if (this.primaryErrorGraceTimer !== null) {
            globalThis.clearTimeout(this.primaryErrorGraceTimer);
            this.primaryErrorGraceTimer = null;
          }
          if (!readyDone) {
            readyDone = true;
            resolve(true);
          }
        });
        next.onerror = () => {
          if (!readyDone) return;
          if (this.es !== next || this.base !== baseUrl) return;
          if (next.readyState === 2) {
            this.handlePrimaryStreamDrop('Social Relay stream closed — reconnecting');
            return;
          }
          if (this.primaryErrorGraceTimer === null) {
            const grace = globalThis.setTimeout(() => {
              this.primaryErrorGraceTimer = null;
              if (this.es !== next || next.readyState === 1 || this.base !== baseUrl) return;
              void this.probeRelayHealth(baseUrl).then((p) => {
                if (!p.ok && this.es === next && this.base === baseUrl) {
                  this.handlePrimaryStreamDrop(p.error ?? 'Social Relay unreachable — reconnecting');
                }
              });
            }, 5000);
            (grace as unknown as { unref?: () => void })?.unref?.();
            this.primaryErrorGraceTimer = grace;
          }
        };
      });
      if (!ready || !this.started || this.offlineForced || myEpoch !== this.connectEpoch || this.base !== baseUrl) {
        this.tagMap = prevMap;
        next.close();
        return false;
      }
      if (coldTags.length > 0 && sinceSeq > 0) {
        this.catchupColdTags(baseUrl, coldTags);
      }
      for (const t of tags) this.initializedTags.add(t);
      const oldWs = this.ws;
      const old = this.es;
      this.ws = null;
      this.es = next;
      this.tagMap = map;
      this.subSig = sig;
      this.emitStatus({ subscribedTagCount: tags.length });
      if (oldWs) this.closePrimaryWebSocket();
      if (old) old.close();
      return true;
    } catch {
      return false;
    }
  }

  private async publishViaWebSocket(
    ws: WebSocket,
    pendingMap: Map<string, WsPublishPending>,
    envelopeObj: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> | null } | null> {
    if (ws.readyState !== 1) return null;
    const reqId = `ws-${++this.wsReqSeq}-${Date.now().toString(36)}`;
    return await new Promise<{ status: number; json: Record<string, unknown> | null } | null>((resolve) => {
      const timer = globalThis.setTimeout(() => {
        pendingMap.delete(reqId);
        resolve(null);
      }, 2500);
      (timer as unknown as { unref?: () => void })?.unref?.();
      pendingMap.set(reqId, {
        timer,
        resolve: (res) => resolve(res),
      });
      try {
        ws.send(JSON.stringify({ op: 'publish', req_id: reqId, ...envelopeObj }));
      } catch {
        globalThis.clearTimeout(timer);
        pendingMap.delete(reqId);
        resolve(null);
      }
    });
  }

  /* ----- publish helpers (strictly routed to the group's own relay slot) ----- */

  private async publishRaw(
    groupId: string,
    kind: BlindWireEnvelope['kind'],
    epoch: number,
    tagEpoch: number,
    payload: Uint8Array,
    extra: Record<string, unknown> = {},
    opts?: { keepalive?: boolean },
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const target = this.slotTargetForGroup(groupId);
    const targetBase =
      target.kind === 'primary'
        ? this.isPrimaryLive()
          ? this.base
          : null
        : this.extraSlots.get(target.relayUrl)?.mode === 'LIVE'
          ? target.relayUrl
          : null;
    if (!targetBase) return { status: 0, json: null };
    const keys = await this.keysFor(groupId, tagEpoch);
    const envelopeObj: Record<string, unknown> = {
      routing_tag_hex: keys.routeTagHex,
      sender_nonce: this.nonce,
      kind,
      epoch,
      payload_b64: b64encode(payload),
      ...extra,
    };

    if (!opts?.keepalive) {
      const activeWs =
        target.kind === 'primary' ? this.ws : (this.extraSlots.get(target.relayUrl)?.ws ?? null);
      const pendingMap =
        target.kind === 'primary'
          ? this.primaryWsPendingPublishes
          : (this.extraSlots.get(target.relayUrl)?.wsPendingPublishes ?? null);
      if (activeWs && pendingMap && activeWs.readyState === 1) {
        const wsRes = await this.publishViaWebSocket(activeWs, pendingMap, envelopeObj);
        if (wsRes && wsRes.status > 0) {
          if (target.kind === 'primary') {
            this.primaryConsecutivePublishFailures = 0;
          } else {
            const slot = this.extraSlots.get(target.relayUrl);
            if (slot) slot.consecutivePublishFailures = 0;
          }
          this.handlers.onPublished?.({ kind, bytes: payload.length, ok: wsRes.status === 200 });
          return wsRes;
        }
      }
    }

    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelopeObj),
      };
      if (opts?.keepalive) {
        init.keepalive = true;
      }
      const res = await fetch(`${targetBase}/v1/blind/publish`, init);
      if (target.kind === 'primary') {
        this.primaryConsecutivePublishFailures = 0;
      } else {
        const slot = this.extraSlots.get(target.relayUrl);
        if (slot) slot.consecutivePublishFailures = 0;
      }
      let json: Record<string, unknown> | null = null;
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        /* non-JSON */
      }
      this.handlers.onPublished?.({ kind, bytes: payload.length, ok: res.ok });
      return { status: res.status, json };
    } catch {
      if (target.kind === 'primary') {
        this.primaryConsecutivePublishFailures++;
        if (this.primaryConsecutivePublishFailures >= 2 && this.base === targetBase) {
          void this.probeRelayHealth(targetBase).then((p) => {
            if (!p.ok && this.base === targetBase) {
              this.handlePrimaryStreamDrop(p.error ?? 'Social Relay unreachable — reconnecting');
            }
          });
        }
      } else {
        const slot = this.extraSlots.get(target.relayUrl);
        if (slot) {
          slot.consecutivePublishFailures++;
          if (slot.consecutivePublishFailures >= 2 && slot.mode === 'LIVE') {
            void this.probeRelayHealth(slot.relayUrl).then((p) => {
              if (!p.ok && slot.mode === 'LIVE') {
                this.handleExtraSlotStreamDrop(
                  slot,
                  p.error ?? `Hosted Server Relay offline (${slot.relayUrl})`,
                );
              }
            });
          }
        }
      }
      this.handlers.onPublished?.({ kind, bytes: payload.length, ok: false });
      return { status: 0, json: null };
    }
  }

  async publish(
    groupId: string,
    kind: BlindWireEnvelope['kind'],
    payload: Uint8Array,
    opts?: { epoch?: number; tagEpoch?: number; extra?: Record<string, unknown>; keepalive?: boolean },
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const epoch = opts?.epoch ?? this.getEpoch(groupId);
    const tagEpoch = opts?.tagEpoch ?? epoch;
    return this.publishRaw(groupId, kind, epoch, tagEpoch, payload, opts?.extra ?? {}, {
      keepalive: opts?.keepalive,
    });
  }

  async publishWebRtcSignal(groupId: string, epoch: number, sealedPayload: Uint8Array): Promise<boolean> {
    if (!this.isLive(groupId)) return false;
    const r = await this.publishRaw(groupId, 'webrtc_signal', epoch, epoch, sealedPayload);
    return r.status === 200;
  }

  private peersOpenForGroup(groupId: string, channel: 'ks' | 'swarm' | 'ctrl'): boolean {
    if (!this.directTransport) return false;
    if (typeof this.directTransport.allKnownPeersConnectedForGroup === 'function') {
      return this.directTransport.allKnownPeersConnectedForGroup(groupId, channel);
    }
    return this.directTransport.allKnownPeersConnected();
  }

  private rememberControlId(id: string): boolean {
    if (!id) return false;
    if (this.recentControlIds.has(id)) return true;
    this.recentControlIds.add(id);
    if (this.recentControlIds.size > 256) {
      const oldest = this.recentControlIds.values().next().value;
      if (oldest) this.recentControlIds.delete(oldest);
    }
    return false;
  }

  /* ----- Direct WebRTC P2P Mesh Inbound Ingestion ----- */

  ingestDirectKeystroke(groupId: string, wire: Uint8Array): void {
    void (async () => {
      let hdr: KsHeader;
      try {
        hdr = parseKsHeader(wire);
      } catch {
        return;
      }
      if (!this.epochAcceptable(groupId, hdr.epoch)) return;
      const keys = this.keysSync(groupId, hdr.epoch) ?? (await this.keysFor(groupId, hdr.epoch));
      this.processKeystrokeWire(groupId, hdr.epoch, wire, keys);
    })();
  }

  ingestDirectSframe(groupId: string, epoch: number, packets: Uint8Array[]): void {
    if (!this.epochAcceptable(groupId, epoch) || packets.length === 0) return;
    this.handlers.onSframe?.({ groupId, epoch, packets });
  }

  ingestDirectP2pChunk(e: {
    groupId: string;
    transferId: string;
    index: number;
    total: number;
    baoHex: string;
    sealed: Uint8Array;
  }): void {
    const key = `${e.transferId}:${e.index}`;
    this.directChunkInbox.set(key, { sealed: e.sealed, baoHex: e.baoHex });
    if (this.directChunkInbox.size > 64) {
      const oldest = this.directChunkInbox.keys().next().value;
      if (oldest) this.directChunkInbox.delete(oldest);
    }
    this.handlers.onP2pChunkReady?.({
      groupId: e.groupId,
      transferId: e.transferId,
      index: e.index,
      total: e.total,
      baoHex: e.baoHex,
    });
  }

  private async verifySignedBody(
    senderHandle: string,
    rawPub: unknown,
    rawSig: unknown,
    canonicalBody: Record<string, unknown>,
  ): Promise<{ ok: true; pubHex: string; handle: string } | { ok: false; reason: string }> {
    const cleanHandle = sanitizeHandle(senderHandle);
    if (!cleanHandle) return { ok: false, reason: 'missing sender handle' };
    const pubStr = typeof rawPub === 'string' ? rawPub.trim() : '';
    const sigStr = typeof rawSig === 'string' ? rawSig.trim() : '';
    if (!pubStr || !sigStr) return { ok: false, reason: 'missing Ed25519 signature or public key' };

    let pubHex: string;
    if (/^[0-9a-fA-F]{64}$/.test(pubStr)) {
      pubHex = pubStr.toLowerCase();
    } else {
      try {
        const decodedPub = pubStr.includes('-') || pubStr.includes('_') ? b64urlDecode(pubStr) : b64decode(pubStr);
        if (decodedPub.length !== 32) return { ok: false, reason: 'invalid Ed25519 public key length' };
        pubHex = toHex(decodedPub);
      } catch {
        return { ok: false, reason: 'malformed Ed25519 public key' };
      }
    }

    let sigBytes: Uint8Array;
    try {
      sigBytes = /^[0-9a-fA-F]{128}$/.test(sigStr) ? fromHex(sigStr) : b64decode(sigStr);
    } catch {
      return { ok: false, reason: 'malformed Ed25519 signature' };
    }
    if (sigBytes.length !== 64) return { ok: false, reason: 'invalid Ed25519 signature length' };

    const pinned = this.pinnedPeerPubKeys.get(cleanHandle);
    if (pinned && pinned !== pubHex) {
      return { ok: false, reason: `Ed25519 public key mismatch for ${cleanHandle}` };
    }

    const valid = await verifyEd25519Signature(pubHex, utf8(JSON.stringify(canonicalBody)), sigBytes);
    if (!valid) return { ok: false, reason: 'invalid Ed25519 signature' };

    if (!pinned) {
      this.pinnedPeerPubKeys.set(cleanHandle, pubHex);
    }
    return { ok: true, pubHex, handle: cleanHandle };
  }

  private async ingestTreeKemControlPayload(
    ctrlGroupId: string,
    ctrl: WorkspaceControlPayload,
    authenticatedSender?: string,
  ): Promise<void> {
    if (ctrl._ctrl === 'treekem_kp_announce') {
      if (authenticatedSender && sanitizeHandle(ctrl.keyPackage.handle) !== sanitizeHandle(authenticatedSender)) {
        return;
      }
      const wsId =
        ctrl.workspaceId ||
        (isWorkspaceControlGroup(ctrlGroupId) ? ctrlGroupId.slice(WS_CTRL_PREFIX.length) : ctrlGroupId);
      await this.registerPeerTreeKemKeyPackage(ctrl.keyPackage, wsId);
      return;
    }
    if (ctrl._ctrl === 'treekem_welcome') {
      await this.ingestInboundTreeKemWelcome({
        groupId: ctrl.groupId,
        workspaceId: ctrl.workspaceId,
        epoch: ctrl.epoch,
        targetHandle: ctrl.targetHandle,
        welcome: ctrl.welcome,
        from: authenticatedSender ?? ctrl.from,
      });
    }
  }

  private async ingestInboundTreeKemWelcome(params: {
    groupId: string;
    workspaceId?: string;
    epoch: number;
    targetHandle?: string;
    welcome: TreeKemWelcomeBundle;
    from: string | null;
  }): Promise<boolean> {
    const cleanGroup = String(params.groupId ?? '').trim();
    if (!cleanGroup || !isTreeKemWelcomeBundleShape(params.welcome)) return false;
    const explicitTarget =
      params.targetHandle ??
      (typeof params.welcome.targetHandle === 'string' ? params.welcome.targetHandle : undefined) ??
      (typeof params.welcome.recipientHandle === 'string' ? params.welcome.recipientHandle : undefined);
    if (explicitTarget && sanitizeHandle(explicitTarget) !== this.handle) {
      return false;
    }
    const wireTreeKem = await resolveWireTreeKemModule();
    const localTk = await this.ensureLocalTreeKemKeyMaterial();
    if (!wireTreeKem || !localTk) return false;
    const targetEpoch =
      typeof params.epoch === 'number' && Number.isFinite(params.epoch) && params.epoch >= 1
        ? Math.floor(params.epoch)
        : typeof params.welcome.epoch === 'number' && params.welcome.epoch >= 1
          ? Math.floor(params.welcome.epoch)
          : 1;
    if (
      this.treeKemSessions.has(cleanGroup) &&
      this.getEpoch(cleanGroup) >= targetEpoch &&
      this.treeKemEpochRoots.has(`${cleanGroup}:${targetEpoch}`)
    ) {
      return true;
    }
    try {
      const joined = await wireTreeKem.joinFromTreeKemWelcome(params.welcome, localTk.keyMaterial);
      const resolvedEpoch =
        targetEpoch >= 1
          ? targetEpoch
          : typeof joined.session.epoch === 'number' && joined.session.epoch >= 1
            ? Math.floor(joined.session.epoch)
            : 1;
      if (!this.groups.has(cleanGroup)) {
        const wsId =
          (params.workspaceId && params.workspaceId.trim()) ||
          this.resolveWorkspaceIdForGroup(cleanGroup);
        this.groups.set(cleanGroup, { epoch: resolvedEpoch, workspaceId: wsId });
      }
      this.treeKemSessions.set(cleanGroup, joined.session);
      this.installTreeKemEpochRoot(cleanGroup, resolvedEpoch, joined.epochRootSecret);
      this.noteAuthenticatedEpoch(cleanGroup, resolvedEpoch);
      this.handlers.onTreeKemWelcome?.({
        groupId: cleanGroup,
        epoch: resolvedEpoch,
        from: params.from ? sanitizeHandle(params.from) : null,
      });
      return true;
    } catch {
      return false;
    }
  }

  ingestDirectControl(groupId: string, epoch: number, senderNonce: string, sealedPayload: Uint8Array): void {
    if (senderNonce === this.nonce || !this.epochAcceptable(groupId, epoch)) return;
    void (async () => {
      try {
        const keys = this.keysSync(groupId, epoch) ?? (await this.keysFor(groupId, epoch));
        const m = await openJson<{
          id: string;
          ch?: string;
          from: string;
          leaf: number;
          _ctrl?: unknown;
          sig?: string;
          pub?: string;
        }>(keys.appKey, epoch, 'app', sealedPayload);
        if (typeof m.id === 'string' && this.rememberControlId(m.id)) return;
        if (!isWorkspaceControlPayload(m._ctrl)) return;
        let verifiedHandle: string | undefined;
        if (
          m._ctrl._ctrl === 'member_roster_sync' ||
          m._ctrl._ctrl === 'friend_handshake' ||
          m._ctrl._ctrl === 'treekem_kp_announce' ||
          m._ctrl._ctrl === 'treekem_welcome'
        ) {
          const auth = await this.verifySignedBody(m.from, m.pub, m.sig, {
            ch: m.ch ?? groupId,
            from: m.from,
            _ctrl: m._ctrl,
          });
          if (!auth.ok) return;
          verifiedHandle = auth.handle;
          if (m._ctrl._ctrl === 'friend_handshake') {
            if (sanitizeHandle(m._ctrl.from) !== auth.handle) return;
            if (m._ctrl.publicKeyHex && m._ctrl.publicKeyHex.trim().toLowerCase() !== auth.pubHex) return;
          }
        }
        this.noteAuthenticatedEpoch(groupId, epoch);
        if (typeof m.leaf === 'number' && typeof m.from === 'string') {
          this.leafHandles.set(m.leaf, sanitizeHandle(m.from));
        }
        await this.ingestTreeKemControlPayload(groupId, m._ctrl, verifiedHandle);
        this.handlers.onControlMessage?.(groupId, m._ctrl);
      } catch {
        /* unauthenticated or foreign workspace control frame — drop silently */
      }
    })();
  }

  /* ----- outbound API ----- */

  nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  private scheduleKeystrokeRelayFallback(groupId: string, epoch: number, wire: Uint8Array, committed: boolean): void {
    const targetUrl = this.effectiveRelayUrlForGroup(groupId);
    if (!targetUrl) return;
    const existing = this.ksCoalesceMap.get(groupId);
    if (committed || !targetUrl.startsWith('https://')) {
      if (existing) {
        if (existing.timer !== null) globalThis.clearTimeout(existing.timer);
        existing.timer = null;
        existing.pending = null;
        existing.lastPublishMs = Date.now();
      }
      void this.publishRaw(groupId, 'keystroke_dg', epoch, epoch, wire);
      return;
    }

    const now = Date.now();
    if (!existing) {
      this.ksCoalesceMap.set(groupId, { lastPublishMs: now, timer: null, pending: null });
      void this.publishRaw(groupId, 'keystroke_dg', epoch, epoch, wire);
      return;
    }

    const elapsed = now - existing.lastPublishMs;
    if (elapsed >= LiveRelayClient.REMOTE_KS_COALESCE_MS && existing.timer === null) {
      existing.lastPublishMs = now;
      existing.pending = null;
      void this.publishRaw(groupId, 'keystroke_dg', epoch, epoch, wire);
      return;
    }

    existing.pending = { epoch, wire };
    if (existing.timer === null) {
      const waitMs = Math.max(20, LiveRelayClient.REMOTE_KS_COALESCE_MS - Math.max(0, elapsed));
      const t = globalThis.setTimeout(() => {
        existing.timer = null;
        const next = existing.pending;
        existing.pending = null;
        if (!next || !this.isLive(groupId)) return;
        existing.lastPublishMs = Date.now();
        void this.publishRaw(groupId, 'keystroke_dg', next.epoch, next.epoch, next.wire);
      }, waitMs);
      (t as unknown as { unref?: () => void })?.unref?.();
      existing.timer = t;
    }
  }

  async sendKeystroke(
    groupId: string,
    text: string,
    cursor: number,
    isBackspace: boolean,
    committed: boolean,
  ): Promise<{ dissection: KeystrokeWireDissection; seq: number } | null> {
    if (this.treeKemExpelledGroups.has(groupId)) return null;
    const p2pOpen = (this.directTransport?.connectedPeerCount() ?? 0) > 0;
    const slotLive = this.isLive(groupId);
    if (!slotLive && !p2pOpen) return null;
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
    const sentDirect = this.directTransport ? this.directTransport.sendKeystrokeDirect(groupId, wire) : 0;
    // DataChannel-first: skip HTTP relay publish whenever all known peers for this group have open `nt98-ks-unreliable`
    if (slotLive && (sentDirect === 0 || !this.peersOpenForGroup(groupId, 'ks'))) {
      this.scheduleKeystrokeRelayFallback(groupId, epoch, wire, committed);
    }
    return { dissection: dissectKeystrokeWire(wire), seq };
  }

  async sendAppMessage(groupId: string, id: string, text: string, ts: number): Promise<boolean> {
    if (this.treeKemExpelledGroups.has(groupId) || !this.isLive(groupId)) return false;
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

  async sendHello(explicitGroupId?: string): Promise<void> {
    const g = explicitGroupId ?? this.focus.active ?? this.focus.general ?? 'general-console';
    if (!this.isLive(g) || !this.groups.has(g)) return;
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
    await this.publishRaw(g, 'mls_app_msg', epoch, epoch, sealed, { no_replay: true });
  }

  private async ensureSigningBundle(): Promise<IdentityKeyBundle> {
    if (!this.identityBundle) {
      this.identityBundle = await deriveIdentityKeyBundle(this.fallbackSeedHex);
    }
    return this.identityBundle;
  }

  private async signReceiptBody(body: Record<string, unknown>): Promise<{ sig: string; pub: string } | null> {
    try {
      const bundle = await this.ensureSigningBundle();
      if (!/^[0-9a-f]{64}$/i.test(bundle.publicKeyHex)) return null;
      const sigBytes = await bundle.signBytes(utf8(JSON.stringify(body)));
      if (sigBytes.length !== 64) return null;
      return {
        sig: b64encode(sigBytes),
        pub: bundle.publicKeyHex,
      };
    } catch {
      return null; // Ed25519 unsupported: AEAD still authenticates the receipt
    }
  }

  /** `ViewportRenderReceiptV1` — caller guarantees the 3 predicates already hold. */
  async sendReceipt(groupId: string, messageId: string, renderedAtMs: number): Promise<boolean> {
    if (!this.isLive(groupId)) return false;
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
    const auth = await this.signReceiptBody(body);
    if (!auth) return false;
    const sealed = await sealJson(keys.appKey, epoch, 'receipt', {
      ...body,
      signature: auth.sig,
      sig: auth.sig,
      pub: auth.pub,
    });
    const r = await this.publishRaw(groupId, 'viewport_receipt', epoch, epoch, sealed);
    return r.status === 200;
  }

  private extractSessionActiveHandles(session: TreeKemGroupSession): Set<string> | null {
    const raw = session as Record<string, unknown>;
    const handles = new Set<string>();
    const addHandle = (val: unknown) => {
      if (typeof val === 'string') {
        const clean = sanitizeHandle(val);
        if (clean) handles.add(clean);
      }
    };
    if (Array.isArray(raw.leaves)) {
      for (const leaf of raw.leaves) {
        if (!leaf || typeof leaf !== 'object') continue;
        const lObj = leaf as Record<string, unknown>;
        if (lObj.blank === true || lObj.isBlank === true) continue;
        addHandle(lObj.handle);
        if (lObj.keyPackage && typeof lObj.keyPackage === 'object') {
          addHandle((lObj.keyPackage as Record<string, unknown>).handle);
        }
      }
      return handles;
    }
    if (Array.isArray(raw.nodes)) {
      let sawLeafMeta = false;
      for (let idx = 0; idx < raw.nodes.length; idx += 2) {
        const node = raw.nodes[idx];
        if (!node || typeof node !== 'object') continue;
        const nObj = node as Record<string, unknown>;
        if (nObj.blank === true || nObj.isBlank === true) continue;
        if ('handle' in nObj || 'keyPackage' in nObj) {
          sawLeafMeta = true;
          addHandle(nObj.handle);
          if (nObj.keyPackage && typeof nObj.keyPackage === 'object') {
            addHandle((nObj.keyPackage as Record<string, unknown>).handle);
          }
        }
      }
      if (sawLeafMeta) return handles;
    }
    if (Array.isArray(raw.memberHandles)) {
      for (const h of raw.memberHandles) addHandle(h);
      return handles;
    }
    return null;
  }

  private rebaseProposalsAgainstSession(
    session: TreeKemGroupSession,
    proposals: TreeKemProposal[],
  ): TreeKemProposal[] {
    const activeHandles = this.extractSessionActiveHandles(session);
    if (!activeHandles) {
      return proposals.length > 0 ? proposals : [{ kind: 'update' }];
    }
    const filtered: TreeKemProposal[] = [];
    for (const p of proposals) {
      if (p.kind === 'add') {
        const h = sanitizeHandle(p.keyPackage.handle);
        if (h && activeHandles.has(h)) continue;
        filtered.push(p);
      } else if (p.kind === 'remove') {
        const h = sanitizeHandle(p.removedHandle);
        if (h && !activeHandles.has(h)) continue;
        filtered.push(p);
      } else {
        filtered.push(p);
      }
    }
    return filtered.length > 0 ? filtered : [{ kind: 'update' }];
  }

  private async waitForWinningCommitApplied(
    groupId: string,
    prevEpoch: number,
    targetEpoch: number,
    prevRouteTagHex: string,
    timeoutMs = 2500,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(120, timeoutMs);
    const hasSettled = () =>
      this.treeKemExpelledGroups.has(groupId) ||
      (this.getEpoch(groupId) >= targetEpoch && this.treeKemEpochRoots.has(`${groupId}:${targetEpoch}`));

    if (hasSettled()) {
      await (this.groupCommitChains.get(groupId) ?? Promise.resolve());
      return true;
    }

    let catchupFired = false;
    const triggerCatchup = () => {
      if (catchupFired || !prevRouteTagHex) return;
      catchupFired = true;
      const target = this.slotTargetForGroup(groupId);
      if (target.kind === 'primary' && this.base) {
        this.catchupColdTags(this.base, [prevRouteTagHex]);
      } else if (target.kind === 'extra') {
        const slot = this.extraSlots.get(target.relayUrl);
        if (slot && slot.mode === 'LIVE') {
          this.catchupColdTags(slot.relayUrl, [prevRouteTagHex], slot);
        }
      }
    };

    const ok = await new Promise<boolean>((resolve) => {
      let done = false;
      let waiters = this.commitAdvanceWaiters.get(groupId);
      if (!waiters) {
        waiters = new Set();
        this.commitAdvanceWaiters.set(groupId, waiters);
      }
      const finish = (res: boolean) => {
        if (done) return;
        done = true;
        waiters?.delete(onWake);
        globalThis.clearTimeout(catchupTimer);
        globalThis.clearTimeout(timeoutTimer);
        globalThis.clearInterval(pollTimer);
        resolve(res);
      };
      const onWake = () => {
        if (hasSettled() || (this.getEpoch(groupId) > prevEpoch && !this.isTreeKemActive(groupId))) {
          finish(true);
        }
      };
      waiters.add(onWake);
      const catchupTimer = globalThis.setTimeout(() => {
        if (!hasSettled()) triggerCatchup();
      }, 75);
      (catchupTimer as unknown as { unref?: () => void })?.unref?.();
      const pollTimer = globalThis.setInterval(() => {
        if (hasSettled()) {
          finish(true);
        } else if (Date.now() >= deadline) {
          finish(this.getEpoch(groupId) >= targetEpoch || this.treeKemExpelledGroups.has(groupId));
        }
      }, 45);
      (pollTimer as unknown as { unref?: () => void })?.unref?.();
      const timeoutTimer = globalThis.setTimeout(
        () => finish(this.getEpoch(groupId) >= targetEpoch || this.treeKemExpelledGroups.has(groupId)),
        Math.max(120, timeoutMs),
      );
      (timeoutTimer as unknown as { unref?: () => void })?.unref?.();
    });

    await (this.groupCommitChains.get(groupId) ?? Promise.resolve());
    return ok;
  }

  private async publishTreeKemWelcomes(
    groupId: string,
    tagEpoch: number,
    nextEpoch: number,
    proposals: TreeKemProposal[],
    welcomes: TreeKemWelcomeBundle[],
  ): Promise<void> {
    if (!welcomes || welcomes.length === 0) return;
    const wsId = this.resolveWorkspaceIdForGroup(groupId);
    const ctrlGroup = !isFriendInboxGroup(wsId) ? this.ensureControlGroup(wsId) : null;
    const addProposals = proposals.filter(
      (p): p is Extract<TreeKemProposal, { kind: 'add' }> => p.kind === 'add',
    );

    for (let i = 0; i < welcomes.length; i++) {
      const w = welcomes[i];
      const targetHandle =
        (typeof w.targetHandle === 'string' && sanitizeHandle(w.targetHandle)) ||
        (typeof w.recipientHandle === 'string' && sanitizeHandle(w.recipientHandle)) ||
        (addProposals[i] ? sanitizeHandle(addProposals[i].keyPackage.handle) : undefined) ||
        undefined;

      if (ctrlGroup) {
        await this.sendControlMessage(ctrlGroup, {
          _ctrl: 'treekem_welcome',
          workspaceId: wsId,
          groupId,
          epoch: nextEpoch,
          targetHandle,
          welcome: w,
          from: this.handle,
        });
      }

      const welcomeBody: Record<string, unknown> = {
        type: 'sealed_welcome',
        groupId,
        workspaceId: wsId,
        epoch: nextEpoch,
        ...(targetHandle ? { targetHandle } : {}),
        welcome: w,
        from: this.handle,
        ts: Date.now(),
      };
      const auth = await this.signReceiptBody(welcomeBody);
      if (auth) {
        const wireBytes = utf8(JSON.stringify({ ...welcomeBody, sig: auth.sig, pub: auth.pub }));
        await this.publishRaw(groupId, 'sealed_welcome', nextEpoch, tagEpoch, wireBytes).catch(() => null);
      }
    }
  }

  /**
   * CAS-sequenced MLS / RFC 9420 TreeKEM epoch commit:
   * - Embeds `treekemCommit: TreeKemCommitBundle` whenever TreeKEM is active or proposals are supplied.
   * - Fans out `treekem_welcome` bundles to newly added members.
   * - On `409 CAS_EPOCH_CONFLICT`, ingests the winning `mls_commit`'s `treekemCommit` via `applyTreeKemCommit`,
   *   advances `TreeKemGroupSession` to `E + 1`, and rebases/retries pending proposals cleanly at `E + 1`!
   */
  async sendCommit(
    groupId: string,
    leafCount: number,
    opts?: {
      proposals?: TreeKemProposal[];
      enableTreeKem?: boolean;
      autoIncludeKnownWorkspacePeers?: boolean;
      autoRebase?: boolean;
      maxRebaseAttempts?: number;
    },
  ): Promise<{
    ok: boolean;
    epoch: number;
    conflict: boolean;
    rebased?: boolean;
    expelled?: boolean;
    treekemCommit?: TreeKemCommitBundle;
    welcomes?: TreeKemWelcomeBundle[];
  }> {
    if (this.treeKemExpelledGroups.has(groupId)) {
      return { ok: false, epoch: this.getEpoch(groupId), conflict: false, expelled: true };
    }
    const maxAttempts = Math.max(1, Math.min(8, (opts?.maxRebaseAttempts ?? 4) + 1));
    let hadConflict = false;
    const requestedProposals = opts?.proposals ? [...opts.proposals] : [];
    const wantTreeKem =
      this.treeKemSessions.has(groupId) ||
      requestedProposals.length > 0 ||
      opts?.enableTreeKem === true;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await (this.groupCommitChains.get(groupId) ?? Promise.resolve());
      if (this.treeKemExpelledGroups.has(groupId)) {
        return { ok: false, epoch: this.getEpoch(groupId), conflict: hadConflict, expelled: true };
      }
      const cur = this.getEpoch(groupId);
      if (!this.isLive(groupId)) {
        return { ok: false, epoch: cur, conflict: hadConflict };
      }

      const keys = await this.keysFor(groupId, cur);
      const next = cur + 1;

      let tkCommitRes: {
        nextSession: TreeKemGroupSession;
        commit: TreeKemCommitBundle;
        welcomes: TreeKemWelcomeBundle[];
        epochRootSecret: Uint8Array;
      } | null = null;
      let effectiveProposals: TreeKemProposal[] = [];
      let removedHandles: string[] = [];

      if (wantTreeKem && !isControlPlaneGroup(groupId) && !groupId.startsWith('dm:')) {
        const wireTreeKem = await resolveWireTreeKemModule();
        const localTk = await this.ensureLocalTreeKemKeyMaterial();
        if (wireTreeKem && localTk) {
          let baseSession = this.treeKemSessions.get(groupId) ?? null;
          let autoBootstrapped = false;
          if (!baseSession) {
            const initRes = await wireTreeKem.initTreeKemGroup(
              groupId,
              localTk.keyPackage,
              localTk.keyMaterial,
              await this.rootFor(groupId),
            );
            baseSession = initRes.session;
            autoBootstrapped = true;
          }

          let candidateProposals = [...requestedProposals];
          if (autoBootstrapped && opts?.autoIncludeKnownWorkspacePeers) {
            const wsId = this.resolveWorkspaceIdForGroup(groupId);
            const removedSet = new Set(
              candidateProposals
                .filter((p): p is Extract<TreeKemProposal, { kind: 'remove' }> => p.kind === 'remove')
                .map((p) => sanitizeHandle(p.removedHandle)),
            );
            const alreadyAdding = new Set(
              candidateProposals
                .filter((p): p is Extract<TreeKemProposal, { kind: 'add' }> => p.kind === 'add')
                .map((p) => sanitizeHandle(p.keyPackage.handle)),
            );
            for (const kp of this.getWorkspacePeerTreeKemKeyPackages(wsId)) {
              const h = sanitizeHandle(kp.handle);
              if (!h || h === this.handle || removedSet.has(h) || alreadyAdding.has(h)) continue;
              candidateProposals.unshift({ kind: 'add', keyPackage: kp });
              alreadyAdding.add(h);
            }
            // During bootstrap from static groupRoot, an excluded peer was never added to the fresh RatchetTree,
            // so filter out any `remove` for a handle not yet in `baseSession` to avoid `unknown member` errors.
            candidateProposals = candidateProposals.filter((p) => p.kind !== 'remove');
            for (const rH of removedSet) {
              if (rH) removedHandles.push(rH);
            }
          }

          effectiveProposals = this.rebaseProposalsAgainstSession(baseSession, candidateProposals);
          for (const p of effectiveProposals) {
            if (p.kind === 'remove') {
              const cleanRemoved = sanitizeHandle(p.removedHandle);
              if (cleanRemoved && !removedHandles.includes(cleanRemoved)) {
                removedHandles.push(cleanRemoved);
              }
            }
          }

          const idBundle = await this.ensureSigningBundle();
          const signHex = async (msg: Uint8Array) => toHex(await idBundle.signBytes(msg));
          try {
            tkCommitRes = await wireTreeKem.createTreeKemCommit(
              baseSession,
              effectiveProposals,
              localTk.keyMaterial,
              signHex,
            );
          } catch (err) {
            if (attempt > 0) {
              // On concurrent rebase, a proposal may have already been applied by the winning commit; fall back to PCS update.
              effectiveProposals = [{ kind: 'update' }];
              tkCommitRes = await wireTreeKem.createTreeKemCommit(
                baseSession,
                effectiveProposals,
                localTk.keyMaterial,
                signHex,
              );
            } else {
              throw err;
            }
          }
        }
      }

      const commitBody: Record<string, unknown> = {
        type: 'commit',
        from: this.handle,
        leaf: this.wireLeaf,
        new_epoch: next,
        path_nodes: treePathNodes(leafCount),
        ts: Date.now(),
        ...(tkCommitRes
          ? {
              treekemCommit: tkCommitRes.commit,
              ...(removedHandles.length > 0 ? { removedHandles } : {}),
            }
          : {}),
      };
      const auth = await this.signReceiptBody(commitBody);
      if (!auth) return { ok: false, epoch: cur, conflict: hadConflict };
      const sealed = await sealJson(keys.appKey, cur, 'commit', {
        ...commitBody,
        sig: auth.sig,
        pub: auth.pub,
      });

      const r = await this.publishRaw(groupId, 'mls_commit', next, cur, sealed);
      if (r.status === 200) {
        if (tkCommitRes) {
          this.treeKemSessions.set(groupId, tkCommitRes.nextSession);
          const prevMin = this.treeKemLockedMinEpoch.get(groupId);
          this.treeKemLockedMinEpoch.set(
            groupId,
            prevMin !== undefined ? Math.min(prevMin, next) : next,
          );
          this.installTreeKemEpochRoot(groupId, next, tkCommitRes.epochRootSecret);
          if (tkCommitRes.welcomes.length > 0) {
            await this.publishTreeKemWelcomes(
              groupId,
              cur,
              next,
              effectiveProposals,
              tkCommitRes.welcomes,
            );
          }
        }
        this.noteAuthenticatedEpoch(groupId, next);
        return {
          ok: true,
          epoch: next,
          conflict: hadConflict,
          ...(hadConflict ? { rebased: true } : {}),
          ...(tkCommitRes ? { treekemCommit: tkCommitRes.commit, welcomes: tkCommitRes.welcomes } : {}),
        };
      }

      if (r.status === 409) {
        hadConflict = true;
        const ce = Number((r.json as { current_epoch?: number } | null)?.current_epoch ?? cur + 1);
        const targetEpoch = Math.max(ce, cur + 1);
        if (!tkCommitRes) {
          this.noteAuthenticatedEpoch(groupId, ce);
          return { ok: false, epoch: Math.max(ce, cur), conflict: true };
        }
        await this.waitForWinningCommitApplied(groupId, cur, targetEpoch, keys.routeTagHex, 2500);
        if (this.treeKemExpelledGroups.has(groupId)) {
          return { ok: false, epoch: this.getEpoch(groupId), conflict: true, expelled: true };
        }
        if (opts?.autoRebase === false || attempt + 1 >= maxAttempts) {
          return { ok: false, epoch: Math.max(this.getEpoch(groupId), ce), conflict: true };
        }
        if (this.getEpoch(groupId) <= cur) {
          return { ok: false, epoch: Math.max(ce, cur), conflict: true };
        }
        continue;
      }

      return { ok: false, epoch: cur, conflict: hadConflict };
    }

    return { ok: false, epoch: this.getEpoch(groupId), conflict: hadConflict };
  }

  async addMemberWithTreeKem(
    groupId: string,
    peerKeyPackageOrHandle: TreeKemKeyPackage | string,
    leafCount = 16,
  ): Promise<{
    ok: boolean;
    epoch: number;
    conflict: boolean;
    rebased?: boolean;
    treekemCommit?: TreeKemCommitBundle;
    welcomes?: TreeKemWelcomeBundle[];
  }> {
    const kp =
      typeof peerKeyPackageOrHandle === 'string'
        ? this.getPeerTreeKemKeyPackage(peerKeyPackageOrHandle)
        : peerKeyPackageOrHandle;
    if (!kp) {
      return { ok: false, epoch: this.getEpoch(groupId), conflict: false };
    }
    const okKp = await this.registerPeerTreeKemKeyPackage(
      kp,
      this.resolveWorkspaceIdForGroup(groupId),
    );
    if (!okKp) {
      return { ok: false, epoch: this.getEpoch(groupId), conflict: false };
    }
    return this.sendCommit(groupId, leafCount, {
      proposals: [{ kind: 'add', keyPackage: kp }],
      enableTreeKem: true,
    });
  }

  async kickMemberWithTreeKem(
    groupId: string,
    targetHandle: string,
    leafCount = 16,
    opts?: { autoIncludeKnownWorkspacePeers?: boolean },
  ): Promise<{
    ok: boolean;
    epoch: number;
    conflict: boolean;
    rebased?: boolean;
    treekemCommit?: TreeKemCommitBundle;
  }> {
    const cleanTarget = sanitizeHandle(targetHandle);
    if (!cleanTarget || cleanTarget === this.handle) {
      return { ok: false, epoch: this.getEpoch(groupId), conflict: false };
    }
    const wsId = this.workspaceIdOfGroup(groupId) ?? undefined;
    const verdict = verifyCommitAuthorization(
      this.handle,
      { type: 'RemoveMember', target: cleanTarget },
      wsId,
    );
    if (!verdict.ok) {
      return { ok: false, epoch: this.getEpoch(groupId), conflict: false };
    }
    if (wsId) {
      this.workspacePeerHandles.get(wsId)?.delete(cleanTarget);
    }
    return this.sendCommit(groupId, leafCount, {
      proposals: [{ kind: 'remove', removedHandle: cleanTarget }],
      enableTreeKem: true,
      autoIncludeKnownWorkspacePeers: opts?.autoIncludeKnownWorkspacePeers,
    });
  }

  async sendSframePackets(groupId: string, packets: Uint8Array[]): Promise<boolean> {
    if (packets.length === 0 || this.treeKemExpelledGroups.has(groupId)) return false;
    const epoch = this.getEpoch(groupId);
    const sentDirect = this.directTransport ? this.directTransport.sendSframeDirect(groupId, epoch, packets) : 0;
    if (sentDirect > 0 && this.peersOpenForGroup(groupId, 'swarm')) {
      return true;
    }
    if (!this.isLive(groupId)) return sentDirect > 0;
    // Real-time media over HTTP: at most ONE publish in flight. On a slow link we DROP the
    // stale batch instead of queueing it, so relay-fallback latency can never snowball.
    if (this.sframeRelayInFlight >= 1) {
      this.sframeRelayDropped += packets.length;
      return sentDirect > 0;
    }
    const parts: Uint8Array[] = [];
    for (const p of packets) {
      const len = new Uint8Array(2);
      new DataView(len.buffer).setUint16(0, p.length, false);
      parts.push(len, p);
    }
    this.sframeRelayInFlight++;
    try {
      const r = await this.publishRaw(groupId, 'sframe_media', epoch, epoch, concatBytes(...parts));
      return r.status === 200 || sentDirect > 0;
    } finally {
      this.sframeRelayInFlight--;
    }
  }

  /** Count of real-time SFrame packets dropped (not queued) because an HTTP publish was still in flight. */
  get droppedRelaySframePackets(): number {
    return this.sframeRelayDropped;
  }

  /**
   * Phase 9/10: publish an encrypted workspace/friend-inbox/call control payload. Carried inside a normal
   * `mls_app_msg` AES-256-GCM ciphertext (`_ctrl` field) so the blind relay routes it natively, AND
   * delivered DataChannel-first over `nt98-ctrl` whenever WebRTC peers are connected!
   */
  async sendControlMessage(
    groupId: string,
    payload: WorkspaceControlPayload,
    opts?: { keepalive?: boolean; forceRelay?: boolean },
  ): Promise<boolean> {
    if (!isWorkspaceControlPayload(payload)) return false;
    const slotLive = this.isLive(groupId);
    const p2pOpen = (this.directTransport?.connectedPeerCount() ?? 0) > 0;
    if (!slotLive && !p2pOpen) return false;
    if (isWorkspaceControlGroup(groupId) && !this.groups.has(groupId)) {
      this.ensureControlGroup(groupId.slice(WS_CTRL_PREFIX.length));
    } else if (isFriendInboxGroup(groupId) && !this.groups.has(groupId)) {
      this.groups.set(groupId, { epoch: WS_CTRL_EPOCH, workspaceId: groupId });
      this.scheduleGroupSlotRefresh(groupId);
    }
    if (!this.groups.has(groupId)) return false;
    let body: WorkspaceControlPayload = payload;
    if (payload._ctrl === 'history_sync') {
      // Keep the newest messages that fit under the relay's 64 KiB payload cap.
      const msgs = payload.messages.slice();
      while (msgs.length > 0 && utf8(JSON.stringify(msgs)).length > WS_CTRL_MAX_JSON_BYTES) msgs.shift();
      body = { ...payload, messages: msgs };
    } else if (payload._ctrl === 'member_roster_sync') {
      const members = payload.members.slice().sort((a, b) => a.lastSeenMs - b.lastSeenMs);
      while (members.length > 0 && utf8(JSON.stringify(members)).length > WS_CTRL_MAX_JSON_BYTES) members.shift();
      body = { ...payload, members };
    }
    try {
      const epoch = this.getEpoch(groupId);
      const keys = await this.keysFor(groupId, epoch);
      const ctrlId = `ctrl-${toHex(randomBytes(6))}`;
      this.rememberControlId(ctrlId);
      const isTreeKemCtrl =
        body._ctrl === 'treekem_kp_announce' || body._ctrl === 'treekem_welcome';
      const needsSig =
        body._ctrl === 'member_roster_sync' ||
        body._ctrl === 'friend_handshake' ||
        isTreeKemCtrl;
      const auth = needsSig
        ? await this.signReceiptBody({ ch: groupId, from: this.handle, _ctrl: body })
        : null;
      if (needsSig && !auth) return false;
      const sealed = await sealJson(keys.appKey, epoch, 'app', {
        id: ctrlId,
        ch: groupId,
        from: this.handle,
        leaf: this.wireLeaf,
        text: '',
        ts: Date.now(),
        hello: true, // legacy clients: harmless presence ping, never a rendered message
        _ctrl: body,
        ...(auth ? { sig: auth.sig, pub: auth.pub } : {}),
      });

      const canOffloadDirect = !isFriendInboxGroup(groupId) && !opts?.keepalive;
      const sentDirect =
        canOffloadDirect && this.directTransport?.sendControlDirect
          ? this.directTransport.sendControlDirect(groupId, epoch, sealed)
          : 0;

      // Voice-room presence, friend handshakes, roster sync & call signaling MUST ALWAYS publish
      // to the blind relay so non-friend server members discover voice peers & receive invites.
      // Routine idle presence heartbeats (`voiceRoomId == null`) can still offload 100% to P2P
      // when all scoped peers for that group have open `nt98-ctrl` DataChannels.
      const isVoicePresence =
        body._ctrl === 'presence_announce' &&
        Boolean((body as { member?: { voiceRoomId?: string | null } }).member?.voiceRoomId);
      const mustAlwaysPublishRelay =
        isVoicePresence ||
        body._ctrl === 'friend_handshake' ||
        body._ctrl === 'member_roster_sync' ||
        body._ctrl === 'call_ring' ||
        body._ctrl === 'call_accept' ||
        body._ctrl === 'call_hangup';

      if (!slotLive) {
        return sentDirect > 0;
      }

      if (!mustAlwaysPublishRelay && !opts?.forceRelay && !opts?.keepalive && sentDirect > 0 && this.peersOpenForGroup(groupId, 'ctrl')) {
        return true;
      }

      const isReplayableCtrl = isTreeKemCtrl || body._ctrl === 'friend_handshake';
      const extraFlags: Record<string, unknown> = isReplayableCtrl ? {} : { no_replay: true };
      const r = await this.publishRaw(groupId, 'mls_app_msg', epoch, epoch, sealed, extraFlags, opts);
      return r.status === 200 || sentDirect > 0;
    } catch {
      return false;
    }
  }

  async sendP2pControl(groupId: string, msg: P2pControlMsg): Promise<boolean> {
    if (!this.isLive(groupId)) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const sealed = await sealJson(keys.appKey, epoch, 'p2p', msg);
    const r = await this.publishRaw(groupId, 'p2p_offer', epoch, epoch, sealed);
    return r.status === 200;
  }

  async sendP2pVanish(groupId: string, transferId: string, reason: string): Promise<boolean> {
    for (const k of [...this.directChunkInbox.keys()]) {
      if (k.startsWith(`${transferId}:`)) this.directChunkInbox.delete(k);
    }
    this.transferRelayUrls.delete(transferId);
    if (!this.isLive(groupId)) return false;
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
    // Prefer direct P2P encrypted DataChannel ("nt98-p2p-swarm") when all known peers for this group are connected
    if (this.directTransport && this.peersOpenForGroup(groupId, 'swarm')) {
      const directDelivered = this.directTransport.sendP2pChunkDirect(groupId, p);
      if (directDelivered > 0) return true;
    }
    const targetBase = this.effectiveRelayUrlForGroup(groupId);
    if (!targetBase) return false;
    this.transferRelayUrls.set(p.transferId, targetBase);
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    try {
      const res = await fetch(`${targetBase}/v1/blind/p2p-chunk`, {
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
    groupId?: string,
  ): Promise<{ sealed: Uint8Array; baoHex: string } | null> {
    const directKey = `${transferId}:${index}`;
    const fromDirect = this.directChunkInbox.get(directKey);
    if (fromDirect) {
      this.directChunkInbox.delete(directKey);
      return fromDirect;
    }
    const candidateBases: string[] = [];
    const recorded = this.transferRelayUrls.get(transferId);
    if (recorded) candidateBases.push(recorded);
    if (groupId) {
      const gUrl = this.effectiveRelayUrlForGroup(groupId);
      if (gUrl && !candidateBases.includes(gUrl)) candidateBases.push(gUrl);
    }
    if (this.base && !candidateBases.includes(this.base)) candidateBases.push(this.base);
    for (const slot of this.extraSlots.values()) {
      if (slot.mode === 'LIVE' && !candidateBases.includes(slot.relayUrl)) {
        candidateBases.push(slot.relayUrl);
      }
    }
    for (const baseUrl of candidateBases) {
      const j = await fetchJson<{ ciphertext_b64: string; bao_hash_hex: string }>(
        `${baseUrl}/v1/blind/p2p-chunk/${encodeURIComponent(transferId)}/${index}`,
        8000,
      );
      if (j?.ciphertext_b64) {
        this.transferRelayUrls.set(transferId, baseUrl);
        return { sealed: b64decode(j.ciphertext_b64), baoHex: j.bao_hash_hex };
      }
    }
    return null;
  }

  async deleteP2pTransfer(transferId: string, groupId?: string): Promise<void> {
    for (const k of [...this.directChunkInbox.keys()]) {
      if (k.startsWith(`${transferId}:`)) this.directChunkInbox.delete(k);
    }
    const recorded = this.transferRelayUrls.get(transferId);
    this.transferRelayUrls.delete(transferId);
    const targetUrl = recorded ?? (groupId ? this.effectiveRelayUrlForGroup(groupId) : this.base);
    if (!targetUrl) return;
    try {
      const headers: Record<string, string> = {};
      if (groupId) {
        const keys = await this.keysFor(groupId, this.getEpoch(groupId)).catch(() => null);
        if (keys?.routeTagHex) {
          headers['x-nt98-routing-tag'] = keys.routeTagHex;
        }
      }
      await fetch(`${targetUrl}/v1/blind/p2p-transfer/${encodeURIComponent(transferId)}`, {
        method: 'DELETE',
        headers,
      });
    } catch {
      /* already purged */
    }
  }

  async swarmKeysFor(groupId: string, transferId: string, epochOverride?: number): Promise<SwarmKeys> {
    const useEpoch =
      typeof epochOverride === 'number' && Number.isFinite(epochOverride) && epochOverride >= 0
        ? Math.floor(epochOverride)
        : this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, useEpoch);
    return deriveSwarmKeys(keys, transferId);
  }

  async sendRbacProposal(groupId: string, actor: string, action: AclAction): Promise<boolean> {
    if (!this.isLive(groupId)) return false;
    const epoch = this.getEpoch(groupId);
    const keys = await this.keysFor(groupId, epoch);
    const rbacBody = { actor, action, from: this.handle, ts: Date.now() };
    const auth = await this.signReceiptBody(rbacBody);
    if (!auth) return false;
    const sealed = await sealJson(keys.appKey, epoch, 'rbac', {
      ...rbacBody,
      sig: auth.sig,
      pub: auth.pub,
    });
    const r = await this.publishRaw(groupId, 'rbac_proposal', epoch, epoch, sealed);
    return r.status === 200;
  }

  async inspect(workspaceId?: string): Promise<RelayInspectSnapshot | null> {
    let targetBase: string | null = this.base;
    if (workspaceId) {
      const target = this.slotTargetForWorkspace(workspaceId);
      if (target.kind === 'extra') {
        const slot = this.extraSlots.get(target.relayUrl);
        targetBase = slot && slot.mode === 'LIVE' ? slot.relayUrl : null;
      }
    }
    if (!targetBase) return null;
    return fetchJson<RelayInspectSnapshot>(`${targetBase}/v1/blind/inspect`, 2000);
  }

  /** Expose handle lookup for media decrypt layer (leaf -> handle learned from presence). */
  resolveHandle(wireLeaf: number): string {
    return (
      this.leafHandles.get(wireLeaf) ??
      rosterHandleOfLeaf(wireLeaf >>> 16) ??
      `leaf#${wireLeaf >>> 16}`
    );
  }

  notePeerHandle(wireLeaf: number, handle: string): void {
    const clean = sanitizeHandle(handle);
    if (clean) this.leafHandles.set(wireLeaf, clean);
  }

  private processKeystrokeWire(groupId: string, epoch: number, payload: Uint8Array, keys: EpochKeys): void {
    const h = this.handlers;
    const res = this.receiver.accept(groupId, payload, (e) => (e === epoch ? keys.keystrokeKey : null));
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
  }

  /* ----- inbound dispatch ----- */

  private async onEnvelopeRaw(data: string, extraSlot?: ExtraRelaySlot): Promise<void> {
    let env: BlindWireEnvelope;
    try {
      env = JSON.parse(data) as BlindWireEnvelope;
    } catch {
      return;
    }
    const map = extraSlot ? extraSlot.tagMap : this.tagMap;
    const groupId = map.get(env.routing_tag_hex);
    if (!groupId) return;
    try {
      await this.dispatch(groupId, env, extraSlot);
    } catch {
      /* corrupt/unauthenticated envelopes are dropped silently (blind relay may be hostile) */
    }
  }

  private async dispatch(groupId: string, env: BlindWireEnvelope, extraSlot?: ExtraRelaySlot): Promise<void> {
    let gapMissedLiveCtrl = false;
    if (typeof env.seq === 'number' && Number.isFinite(env.seq)) {
      const tagSeqMap = extraSlot ? extraSlot.tagLastSeq : this.tagLastSeq;
      const prevTagSeq = env.routing_tag_hex ? tagSeqMap.get(env.routing_tag_hex) : undefined;
      if (env.replayed === true && prevTagSeq !== undefined && env.seq <= prevTagSeq) {
        return;
      }
      gapMissedLiveCtrl =
        env.replayed === true && prevTagSeq !== undefined && env.seq > prevTagSeq;
      if (env.routing_tag_hex && (prevTagSeq === undefined || env.seq > prevTagSeq)) {
        tagSeqMap.set(env.routing_tag_hex, env.seq);
      }
      if (extraSlot) {
        if (env.seq > extraSlot.lastMaxSeq) extraSlot.lastMaxSeq = env.seq;
      } else if (env.seq > this.lastMaxSeq) {
        this.lastMaxSeq = env.seq;
      }
    }
    const h = this.handlers;
    if (env.kind === 'p2p_chunk_ready') {
      if (env.transfer_id !== undefined && env.chunk_index !== undefined) {
        const srcUrl = extraSlot ? extraSlot.relayUrl : this.base;
        if (srcUrl) this.transferRelayUrls.set(env.transfer_id, srcUrl);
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
      if (env.transfer_id) {
        this.transferRelayUrls.delete(env.transfer_id);
        h.onP2pVanish?.({ groupId, transferId: env.transfer_id, reason: 'relay-purge' });
      }
      return;
    }
    if (this.treeKemExpelledGroups.has(groupId)) return;
    if (!this.epochAcceptable(groupId, env.epoch)) return;
    const payload = b64decode(env.payload_b64);

    if (env.kind === 'webrtc_signal') {
      this.directTransport?.onSignalEnvelope(groupId, env.epoch, env.sender_nonce, payload);
      h.onWebRtcSignal?.({ groupId, epoch: env.epoch, senderNonce: env.sender_nonce, sealedPayload: payload });
      return;
    }

    if (env.kind === 'sealed_welcome') {
      if (env.sender_nonce === this.nonce) return;
      const runWelcome = async () => {
        try {
          const parsed = JSON.parse(fromUtf8(payload)) as {
            type?: string;
            groupId?: string;
            workspaceId?: string;
            epoch?: number;
            targetHandle?: string;
            welcome?: unknown;
            from?: string;
            ts?: number;
            sig?: string;
            signature?: string;
            pub?: string;
          };
          if (!parsed || typeof parsed.from !== 'string' || !isTreeKemWelcomeBundleShape(parsed.welcome)) return;
          const rawSig =
            typeof parsed.sig === 'string' && parsed.sig
              ? parsed.sig
              : typeof parsed.signature === 'string'
                ? parsed.signature
                : '';
          const { sig: _sig, signature: _legacySig, pub: _pub, ...canonicalWelcome } = parsed;
          const auth = await this.verifySignedBody(parsed.from, parsed.pub, rawSig, canonicalWelcome);
          if (!auth.ok) return;
          await this.ingestInboundTreeKemWelcome({
            groupId: parsed.groupId || groupId,
            workspaceId: parsed.workspaceId,
            epoch: typeof parsed.epoch === 'number' ? parsed.epoch : env.epoch,
            targetHandle: parsed.targetHandle,
            welcome: parsed.welcome,
            from: auth.handle,
          });
        } catch {
          /* malformed or foreign welcome ignored */
        }
      };
      const prevChain = this.groupCommitChains.get(groupId) ?? Promise.resolve();
      const nextChain = prevChain.then(runWelcome, runWelcome);
      this.groupCommitChains.set(groupId, nextChain);
      await nextChain;
      return;
    }

    if (env.kind === 'mls_commit') {
      if (env.sender_nonce === this.nonce && this.treeKemEpochRoots.has(`${groupId}:${env.epoch}`)) {
        this.noteAuthenticatedEpoch(groupId, env.epoch);
        return;
      }
      const runCommit = async () => {
        if (this.treeKemExpelledGroups.has(groupId)) return;
        if (
          this.getEpoch(groupId) >= env.epoch &&
          (this.treeKemEpochRoots.has(`${groupId}:${env.epoch}`) || !this.isTreeKemActive(groupId))
        ) {
          return;
        }
        // Commit is sealed under the CURRENT-epoch key (E) and published with epoch E+1 on tag(E).
        // Fail-closed: NEVER advance authenticated epoch if AEAD decryption, Ed25519 sig, ACL, or TreeKEM fails!
        let from: string | null = null;
        let authorized = false;
        let opaque = false;
        let detail = '';
        let treekemApplied = false;
        let wasRemoved = false;
        try {
          const prevEpoch = Math.max(0, env.epoch - 1);
          const prev = await this.keysFor(groupId, prevEpoch);
          const c = await openJson<{
            type?: string;
            from: string;
            leaf?: number;
            new_epoch?: number;
            path_nodes?: number;
            ts?: number;
            treekemCommit?: unknown;
            removedHandles?: unknown;
            sig?: string;
            signature?: string;
            pub?: string;
          }>(prev.appKey, prevEpoch, 'commit', payload);
          if (typeof c.from !== 'string' || !c.from.trim()) {
            throw new Error('Missing commit sender');
          }
          if (c.new_epoch !== undefined && c.new_epoch !== env.epoch) {
            authorized = false;
            detail = `Epoch mismatch in commit body (expected ${env.epoch}, got ${c.new_epoch})`;
          } else {
            const rawSig = typeof c.sig === 'string' && c.sig ? c.sig : typeof c.signature === 'string' ? c.signature : '';
            const { signature: _legacySig, sig: _sig, pub: _pub, ...canonicalCommitBody } = c;
            const auth = await this.verifySignedBody(c.from, c.pub, rawSig, canonicalCommitBody);
            from = sanitizeHandle(c.from);
            if (!auth.ok) {
              authorized = false;
              detail = `Commit Ed25519 verification failed: ${auth.reason}`;
            } else {
              const wsId = this.workspaceIdOfGroup(groupId) ?? undefined;
              const removedSet = new Set<string>();
              if (Array.isArray(c.removedHandles)) {
                for (const rh of c.removedHandles) {
                  if (typeof rh === 'string' && sanitizeHandle(rh)) removedSet.add(sanitizeHandle(rh));
                }
              }
              if (isTreeKemCommitBundleShape(c.treekemCommit) && Array.isArray(c.treekemCommit.proposals)) {
                for (const p of c.treekemCommit.proposals) {
                  if (p && typeof p === 'object' && p.kind === 'remove' && typeof p.removedHandle === 'string') {
                    const cleanRh = sanitizeHandle(p.removedHandle);
                    if (cleanRh) removedSet.add(cleanRh);
                  }
                }
              }

              let aclVerdict = verifyCommitAuthorization(from, { type: 'RotateEpoch' }, wsId);
              if (aclVerdict.ok && removedSet.size > 0) {
                for (const target of removedSet) {
                  const rv = verifyCommitAuthorization(from, { type: 'RemoveMember', target }, wsId);
                  if (!rv.ok) {
                    aclVerdict = rv;
                    break;
                  }
                }
              }

              if (!aclVerdict.ok) {
                authorized = false;
                detail = aclVerdict.error;
              } else if (isTreeKemCommitBundleShape(c.treekemCommit)) {
                // Enforce RFC 9420 TreeKEM cryptographic transition & forward exclusion
                const prevMin = this.treeKemLockedMinEpoch.get(groupId);
                this.treeKemLockedMinEpoch.set(
                  groupId,
                  prevMin !== undefined ? Math.min(prevMin, env.epoch) : env.epoch,
                );
                if (wsId && removedSet.size > 0) {
                  const wsPeers = this.workspacePeerHandles.get(wsId);
                  if (wsPeers) {
                    for (const rh of removedSet) wsPeers.delete(rh);
                  }
                }

                if (env.sender_nonce === this.nonce && this.treeKemEpochRoots.has(`${groupId}:${env.epoch}`)) {
                  authorized = true;
                  treekemApplied = true;
                  detail = `${aclVerdict.summary} (TreeKEM self-commit E#${env.epoch})`;
                } else {
                  const wireTreeKem = await resolveWireTreeKemModule();
                  const localTk = await this.ensureLocalTreeKemKeyMaterial();
                  const curSession = this.treeKemSessions.get(groupId) ?? null;

                  if (!wireTreeKem || !localTk) {
                    authorized = false;
                    detail = 'TreeKEM commit received without local TreeKEM engine';
                  } else if (!curSession) {
                    if (removedSet.has(this.handle)) {
                      authorized = true;
                      wasRemoved = true;
                      detail = `Cryptographically expelled from ${groupId} at E#${env.epoch} by @${from}`;
                      this.purgeExpelledGroup(groupId, env.epoch, from, detail);
                    } else {
                      // Awaiting `treekem_welcome` / `sealed_welcome` on control plane for newly added member
                      authorized = false;
                      detail = `TreeKEM commit E#${env.epoch} awaiting Welcome session bootstrap`;
                    }
                  } else {
                    try {
                      const applied = await wireTreeKem.applyTreeKemCommit(
                        curSession,
                        c.treekemCommit,
                        localTk.keyMaterial,
                      );
                      if (applied.wasRemoved || removedSet.has(this.handle)) {
                        authorized = true;
                        wasRemoved = true;
                        detail = `Cryptographically expelled from ${groupId} at E#${env.epoch} by @${from}`;
                        this.purgeExpelledGroup(groupId, env.epoch, from, detail);
                      } else {
                        this.treeKemSessions.set(groupId, applied.nextSession);
                        this.installTreeKemEpochRoot(groupId, env.epoch, applied.epochRootSecret);
                        authorized = true;
                        treekemApplied = true;
                        detail = `${aclVerdict.summary} (TreeKEM UpdatePath verified E#${env.epoch})`;
                      }
                    } catch (tkErr) {
                      if (removedSet.has(this.handle)) {
                        authorized = true;
                        wasRemoved = true;
                        detail = `Cryptographically expelled from ${groupId} at E#${env.epoch} by @${from} (blanked leaf excluded from UpdatePath)`;
                        this.purgeExpelledGroup(groupId, env.epoch, from, detail);
                      } else {
                        authorized = false;
                        detail = `TreeKEM UpdatePath rejection: ${(tkErr as Error)?.message ?? 'HPKE open failed'}`;
                      }
                    }
                  }
                }
              } else {
                authorized = true;
                detail = `${aclVerdict.summary} (${c.path_nodes ?? '?'} path nodes)`;
              }
            }
          }
        } catch {
          opaque = true;
          authorized = false;
          detail = 'unauthenticated opaque commit rejected (AEAD open failed)';
        }
        if (authorized && !opaque && !wasRemoved) {
          this.noteAuthenticatedEpoch(groupId, env.epoch);
        }
        h.onCommit?.({
          groupId,
          epoch: env.epoch,
          from,
          authorized,
          opaque,
          detail,
          ...(treekemApplied ? { treekemApplied: true } : {}),
          ...(wasRemoved ? { wasRemoved: true } : {}),
        });
      };

      const prevChain = this.groupCommitChains.get(groupId) ?? Promise.resolve();
      const nextChain = prevChain.then(runCommit, runCommit);
      this.groupCommitChains.set(groupId, nextChain);
      await nextChain;
      return;
    }

    if (env.epoch > this.getEpoch(groupId) && this.groupCommitChains.has(groupId)) {
      await this.groupCommitChains.get(groupId);
      if (this.treeKemExpelledGroups.has(groupId)) return;
    }

    const keysCached = this.keysSync(groupId, env.epoch);
    const keys = keysCached ?? (await this.keysFor(groupId, env.epoch));

    switch (env.kind) {
      case 'keystroke_dg': {
        this.processKeystrokeWire(groupId, env.epoch, payload, keys);
        return;
      }
      case 'mls_app_msg': {
        const m = await openJson<{
          id: string;
          ch?: string;
          from: string;
          leaf: number;
          text: string;
          ts: number;
          hello?: boolean;
          _ctrl?: unknown;
          sig?: string;
          pub?: string;
        }>(keys.appKey, env.epoch, 'app', payload);
        if (m._ctrl !== undefined || isControlPlaneGroup(groupId)) {
          const isReplayableCtrl =
            isWorkspaceControlPayload(m._ctrl) &&
            (m._ctrl._ctrl === 'treekem_kp_announce' ||
              m._ctrl._ctrl === 'treekem_welcome' ||
              m._ctrl._ctrl === 'friend_handshake');
          if (
            env.sender_nonce === this.nonce ||
            (env.replayed === true && !gapMissedLiveCtrl && !isReplayableCtrl)
          ) {
            return; // own echo or stale backlog ctrl
          }
          if (typeof m.id === 'string' && this.rememberControlId(m.id)) return;
          if (!isWorkspaceControlPayload(m._ctrl)) return;
          let verifiedHandle: string | undefined;
          if (
            m._ctrl._ctrl === 'member_roster_sync' ||
            m._ctrl._ctrl === 'friend_handshake' ||
            m._ctrl._ctrl === 'treekem_kp_announce' ||
            m._ctrl._ctrl === 'treekem_welcome'
          ) {
            const auth = await this.verifySignedBody(m.from, m.pub, m.sig, {
              ch: m.ch ?? groupId,
              from: m.from,
              _ctrl: m._ctrl,
            });
            if (!auth.ok) return;
            verifiedHandle = auth.handle;
            if (m._ctrl._ctrl === 'friend_handshake') {
              if (sanitizeHandle(m._ctrl.from) !== auth.handle) return;
              if (m._ctrl.publicKeyHex && m._ctrl.publicKeyHex.trim().toLowerCase() !== auth.pubHex) return;
            }
          }
          this.noteAuthenticatedEpoch(groupId, env.epoch);
          if (typeof m.leaf === 'number' && typeof m.from === 'string') {
            this.leafHandles.set(m.leaf, sanitizeHandle(m.from));
          }
          await this.ingestTreeKemControlPayload(groupId, m._ctrl, verifiedHandle);
          h.onControlMessage?.(groupId, m._ctrl);
          return;
        }
        this.noteAuthenticatedEpoch(groupId, env.epoch);
        if (typeof m.leaf === 'number' && typeof m.from === 'string') {
          this.leafHandles.set(m.leaf, sanitizeHandle(m.from));
        }
        if (m.hello) {
          if (env.replayed === true) return;
          const cleanFrom = sanitizeHandle(m.from);
          h.onPresence?.({ handle: cleanFrom, wireLeaf: m.leaf, groupId });
          this.directTransport?.onPresenceHint(cleanFrom, m.leaf, groupId);
          return;
        }
        const msgTs = Number(m.ts);
        const isReplay =
          env.replayed === true ||
          (Number.isFinite(msgTs) && msgTs > 0 && msgTs < this.createdAtMs - 10_000);
        h.onAppMessage?.({
          groupId,
          id: String(m.id),
          from: sanitizeHandle(m.from),
          leaf: m.leaf,
          text: String(m.text),
          ts: msgTs,
          epoch: env.epoch,
          replayed: isReplay,
          seq: env.seq,
        });
        return;
      }
      case 'viewport_receipt': {
        const r = await openJson<{
          message_id: string;
          channel_id?: string;
          mls_epoch?: number;
          reader_handle: string;
          reader_leaf_index: number;
          rendered_at_ms: number;
          display_badge: string;
          signature?: string;
          sig?: string;
          pub?: string;
        }>(keys.appKey, env.epoch, 'receipt', payload);
        if (!/^✓ \d{2}:\d{2}:\d{2}$/.test(r.display_badge)) return; // single-✓ format only

        const rawSig = typeof r.sig === 'string' && r.sig ? r.sig : typeof r.signature === 'string' ? r.signature : '';
        const { signature: _legacySig, sig: _sig, pub: _pub, ...canonicalBody } = r;
        const auth = await this.verifySignedBody(r.reader_handle, r.pub, rawSig, canonicalBody);
        if (!auth.ok) return; // Fail closed: require valid Ed25519 signature + pinned public key

        this.noteAuthenticatedEpoch(groupId, env.epoch);
        h.onReceipt?.({
          groupId,
          messageId: r.message_id,
          readerHandle: auth.handle,
          readerLeaf: r.reader_leaf_index,
          renderedAtMs: r.rendered_at_ms,
          badge: r.display_badge,
          signed: true,
          pub: auth.pubHex,
        });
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
        const m = await openJson<{
          actor: string;
          action: AclAction;
          from: string;
          ts?: number;
          sig?: string;
          signature?: string;
          pub?: string;
        }>(keys.appKey, env.epoch, 'rbac', payload);
        const rawSig = typeof m.sig === 'string' && m.sig ? m.sig : typeof m.signature === 'string' ? m.signature : '';
        const auth = await this.verifySignedBody(m.from, m.pub, rawSig, {
          actor: m.actor,
          action: m.action,
          from: m.from,
          ts: m.ts,
        });
        if (!auth.ok) return;
        this.noteAuthenticatedEpoch(groupId, env.epoch);
        h.onRbac?.({ groupId, actor: sanitizeHandle(m.actor), action: m.action, from: auth.handle });
        return;
      }
      default:
        return;
    }
  }
}
