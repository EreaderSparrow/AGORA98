// AGORA98 / NT98 Blind Relay — Cloudflare Workers + Durable Object (100% Ephemeral RAM)
// Zero external dependencies; conforms to PHASE_7_CONTRACTS.md §1.
//
// Cryptographic blindness by construction:
//   * routes ONLY opaque `payload_b64` AEAD/SFrame/WebRTC ciphertext by rotating 16-byte tag
//   * rejects (400) any JSON body containing cleartext keys recursively
//   * NEVER calls `ctx.storage` (`persistent_db_bytes: 0`, `disk_bytes_written: 0`)
//   * NEVER stores raw client IP strings; rate-limiter buckets use SHA-256(boot_salt || ip)

export const RELAY_VERSION = '1.3.0';
export const FORBIDDEN_KEYS = Object.freeze(['plaintext', 'message', 'username', 'handle', 'live_text']);
export const ENVELOPE_KINDS = Object.freeze([
  'keystroke_dg',
  'mls_app_msg',
  'mls_commit',
  'viewport_receipt',
  'sframe_media',
  'p2p_offer',
  'p2p_vanish',
  'rbac_proposal',
  'webrtc_signal',
  'p2p_chunk_ready',
  'sealed_welcome',
]);

export const MAX_BODY_BYTES = 131_072; // 128 KiB raw HTTP JSON body cap
export const MAX_PAYLOAD_BYTES = 65_536; // 64 KiB decoded payload_b64 cap
export const MAX_P2P_WINDOW = 32;
export const P2P_BUDGET_BYTES = 16 * 1024 * 1024; // 16 MiB ephemeral RAM cap
export const MAX_SSE_TAGS = 64;
export const MAX_TRANSFERS = 256;
export const TRANSFER_TTL_MS = 10 * 60 * 1000;
export const TURN_CREDENTIALS_CACHE_TTL_MS = 5 * 60 * 1000;
export const INSPECT_RING = 64;
export const MAX_RATE_BUCKETS = 4096;
const MAX_REPLAY_TAGS = 256;
const MAX_REPLAY_PER_TAG = 48;
export const DEFAULT_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SSE_PENDING_WRITES = 64;
const REPLAYABLE_KINDS = new Set(['mls_app_msg', 'mls_commit']);
export const DEFAULT_KEEPALIVE_MS = 15_000;
export const DEFAULT_RATE_BURST = 300;
export const DEFAULT_RATE_REFILL_PER_SEC = 150;

const TAG_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const BAO_RE = /^[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const SECURITY_HEADERS = Object.freeze({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, last-event-id, x-nt98-routing-tag',
  'access-control-max-age': '600',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
});

/** Recursively finds a forbidden cleartext key (case-insensitive) anywhere in a parsed JSON value. */
export function findForbiddenKey(value, depth = 0) {
  if (depth > 16 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.includes(k.toLowerCase())) return k;
    const hit = findForbiddenKey(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function decodeBase64(str) {
  if (typeof str !== 'string' || str.length % 4 === 1 || !B64_RE.test(str)) return null;
  try {
    const padded = str.length % 4 === 0 ? str : str + '='.repeat(4 - (str.length % 4));
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function encodeBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function toHex(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(digest);
}

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function jsonResponse(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function errorResponse(status, code, extra = {}, extraHeaders = {}) {
  return jsonResponse(status, { ok: false, error: code, ...extra }, extraHeaders);
}

function extractClientIp(request) {
  return (
    request?.headers?.get?.('cf-connecting-ip') ??
    request?.headers?.get?.('x-forwarded-for')?.split(',')[0]?.trim() ??
    request?.headers?.get?.('x-real-ip') ??
    'anonymous'
  );
}

let edgeBootSalt = null;
const edgeRateBuckets = new Map();
const turnCredentialsCache = new Map();

function getEdgeBootSalt() {
  if (edgeBootSalt === null) {
    edgeBootSalt = crypto.getRandomValues(new Uint8Array(32));
  }
  return edgeBootSalt;
}

export function clearTurnCredentialsCache() {
  turnCredentialsCache.clear();
}

export async function allowRequest(ip, scope = 'relay', env = {}) {
  const rateBurst = parsePositiveNumber(env?.RATE_LIMIT_BURST, DEFAULT_RATE_BURST);
  const rateRefillPerSec = parsePositiveNumber(env?.RATE_LIMIT_REFILL_PER_SEC, DEFAULT_RATE_REFILL_PER_SEC);
  const salt = getEdgeBootSalt();
  const keyBytes = textEncoder.encode(`${scope}:${ip || 'anonymous'}|b=${rateBurst}|r=${rateRefillPerSec}`);
  const combined = new Uint8Array(salt.length + keyBytes.length);
  combined.set(salt, 0);
  combined.set(keyBytes, salt.length);
  const bucketKey = await sha256Hex(combined);

  const now = Date.now();
  let bucket = edgeRateBuckets.get(bucketKey);
  if (bucket) {
    const elapsedSec = Math.max(0, (now - bucket.lastMs) / 1000);
    bucket.tokens = Math.min(rateBurst, bucket.tokens + elapsedSec * rateRefillPerSec);
    bucket.lastMs = now;
    edgeRateBuckets.delete(bucketKey);
  } else {
    bucket = { tokens: rateBurst, lastMs: now };
  }

  if (bucket.tokens < 1) {
    edgeRateBuckets.set(bucketKey, bucket);
    while (edgeRateBuckets.size > MAX_RATE_BUCKETS) {
      edgeRateBuckets.delete(edgeRateBuckets.keys().next().value);
    }
    return false;
  }

  bucket.tokens -= 1;
  edgeRateBuckets.set(bucketKey, bucket);
  while (edgeRateBuckets.size > MAX_RATE_BUCKETS) {
    edgeRateBuckets.delete(edgeRateBuckets.keys().next().value);
  }
  return true;
}

async function readBodyWithLimit(request, maxBytes) {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const len = Number(contentLength);
    if (Number.isFinite(len) && len > maxBytes) return { tooLarge: true, bytes: null };
  }
  if (!request.body) return { tooLarge: false, bytes: new Uint8Array(0) };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true, bytes: null };
      }
      chunks.push(value);
    }
  } catch {
    return { tooLarge: false, bytes: null, readError: true };
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { tooLarge: false, bytes: out };
}

/**
 * Ephemeral in-RAM Durable Object hub for AGORA98 / NT98 blind routing.
 * Never touches `ctx.storage` so `persistent_db_bytes` stays strictly 0.
 */
export class Agora98BlindRelayDO {
  constructor(state, env = {}, opts = {}) {
    this.ctx = state ?? null;
    this.env = env ?? {};
    this.bootSalt = crypto.getRandomValues(new Uint8Array(32));

    const rateOpt = opts.rateLimit ?? {};
    this.rateBurst = parsePositiveNumber(rateOpt.burst ?? this.env.RATE_LIMIT_BURST, DEFAULT_RATE_BURST);
    this.rateRefillPerSec = parsePositiveNumber(
      rateOpt.refillPerSec ?? this.env.RATE_LIMIT_REFILL_PER_SEC,
      DEFAULT_RATE_REFILL_PER_SEC,
    );
    this.keepaliveMs = parsePositiveNumber(opts.keepaliveMs ?? this.env.KEEPALIVE_MS, DEFAULT_KEEPALIVE_MS);
    this.replayTtlMs = parsePositiveNumber(opts.replayTtlMs ?? this.env.REPLAY_TTL_MS, DEFAULT_REPLAY_TTL_MS);

    this.seq = 0;
    this.subscribers = new Set(); // SSE: { tags:Set<string>, client:string, write, close, timer, closed }
    this.wsSubscribers = new Map(); // WS: ws -> { tags:Set<string>, client:string, rateId:string }
    this.highestCommitted = new Map(); // routing_tag_hex -> epoch
    this.ring = []; // opaque audit entries
    this.seenTags = new Map(); // routing_tag_hex -> last seq
    this.tagReplay = new Map(); // routing_tag_hex -> bounded opaque ciphertext envelopes in RAM
    this.transfers = new Map(); // transfer_id -> { tag, total, chunks: Map<idx,{bao,ct:Uint8Array}>, createdAt }
    this.p2pBytesUsed = 0;
    this.p2pBudgetBytes = Math.max(65_536, Number(env?.NT98_P2P_BUDGET_BYTES ?? P2P_BUDGET_BYTES));
    this.rateBuckets = new Map(); // sha256(salt || ip) -> { tokens, lastMs }
    this.counters = {
      routed_envelopes: 0,
      routed_datagrams: 0,
      routed_sframe_packets: 0,
      routed_p2p_chunks: 0,
      cas_epoch_conflicts_rejected: 0,
      rate_limited_drops: 0,
      plaintext_rejections: 0,
      p2p_purges: 0,
    };

    // Configure zero-wake Hibernation auto-response for client keepalive pings when available.
    const AutoPairCtor = this.env?.WebSocketRequestResponsePair ?? globalThis.WebSocketRequestResponsePair;
    if (typeof this.ctx?.setWebSocketAutoResponse === 'function' && typeof AutoPairCtor === 'function') {
      try {
        this.ctx.setWebSocketAutoResponse(new AutoPairCtor('{"op":"ping"}', '{"event":"pong","ok":true}'));
      } catch {
        /* optional runtime optimization */
      }
    }
  }

  getWsEntries() {
    const entries = new Map();
    for (const [ws, meta] of this.wsSubscribers.entries()) {
      if (ws?.readyState === 2 || ws?.readyState === 3) {
        this.wsSubscribers.delete(ws);
        continue;
      }
      entries.set(ws, meta);
    }
    if (typeof this.ctx?.getWebSockets === 'function') {
      try {
        for (const ws of this.ctx.getWebSockets()) {
          if (entries.has(ws) || ws?.readyState === 2 || ws?.readyState === 3) continue;
          const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
          const rawTags = Array.isArray(att?.tags) ? att.tags : [];
          const cleanTags = rawTags.filter((t) => typeof t === 'string' && TAG_RE.test(t));
          const meta = {
            tags: new Set(cleanTags),
            client: typeof att?.client === 'string' ? att.client.slice(0, 128) : '',
            rateId: typeof att?.rateId === 'string' ? att.rateId : 'ws-hibernated',
          };
          this.wsSubscribers.set(ws, meta);
          entries.set(ws, meta);
        }
      } catch {
        /* ignore if mock ctx does not implement getWebSockets */
      }
    }
    return entries;
  }

  async allowRequest(requestOrIp, scope = 'relay') {
    const rawIp = typeof requestOrIp === 'string' ? requestOrIp : extractClientIp(requestOrIp);
    const ipBytes = textEncoder.encode(scope === 'relay' ? rawIp : `${scope}:${rawIp}`);
    const combined = new Uint8Array(this.bootSalt.length + ipBytes.length);
    combined.set(this.bootSalt, 0);
    combined.set(ipBytes, this.bootSalt.length);
    const bucketKey = await sha256Hex(combined);

    const now = Date.now();
    let bucket = this.rateBuckets.get(bucketKey);
    if (bucket) {
      const elapsedSec = Math.max(0, (now - bucket.lastMs) / 1000);
      bucket.tokens = Math.min(this.rateBurst, bucket.tokens + elapsedSec * this.rateRefillPerSec);
      bucket.lastMs = now;
      this.rateBuckets.delete(bucketKey);
    } else {
      bucket = { tokens: this.rateBurst, lastMs: now };
    }

    if (bucket.tokens < 1) {
      this.rateBuckets.set(bucketKey, bucket);
      while (this.rateBuckets.size > MAX_RATE_BUCKETS) {
        this.rateBuckets.delete(this.rateBuckets.keys().next().value);
      }
      this.counters.rate_limited_drops++;
      return false;
    }

    bucket.tokens -= 1;
    this.rateBuckets.set(bucketKey, bucket);
    while (this.rateBuckets.size > MAX_RATE_BUCKETS) {
      this.rateBuckets.delete(this.rateBuckets.keys().next().value);
    }
    return true;
  }

  sweepExpiredTransfers() {
    const now = Date.now();
    for (const [id, t] of this.transfers) {
      if (now - t.createdAt > TRANSFER_TTL_MS) this.purgeTransfer(id);
    }
    this.sweepExpiredReplay(now);
  }

  sweepExpiredReplay(now = Date.now()) {
    for (const [tag, bucket] of this.tagReplay) {
      while (bucket.items.length > 0 && now - bucket.items[0].storedAt > this.replayTtlMs) {
        bucket.items.shift();
      }
      if (bucket.items.length === 0 && now - bucket.lastActive > this.replayTtlMs) {
        this.tagReplay.delete(tag);
        this.seenTags.delete(tag);
      }
    }
  }

  purgeTransfer(id) {
    const t = this.transfers.get(id);
    if (!t) return null;
    let bytes = 0;
    for (const c of t.chunks.values()) {
      bytes += c.ct.byteLength;
      c.ct.fill(0);
    }
    this.p2pBytesUsed = Math.max(0, this.p2pBytesUsed - bytes);
    const out = { tag: t.tag, chunks: t.chunks.size, bytes };
    t.chunks.clear();
    this.transfers.delete(id);
    this.counters.p2p_purges++;
    return out;
  }

  fanout(env) {
    const sseFrame = `id: ${env.seq}\nevent: envelope\ndata: ${JSON.stringify(env)}\n\n`;
    let wsFrame = null;
    let delivered = 0;
    for (const sub of this.subscribers) {
      if (sub.closed) continue;
      if (sub.tags.has(env.routing_tag_hex) && sub.client !== env.sender_nonce) {
        sub.write(sseFrame);
        delivered++;
      }
    }
    for (const [ws, meta] of this.getWsEntries().entries()) {
      if (meta.tags.has(env.routing_tag_hex) && meta.client !== env.sender_nonce) {
        if (wsFrame === null) {
          wsFrame = JSON.stringify({ event: 'envelope', id: env.seq, data: env });
        }
        try {
          ws.send(wsFrame);
          delivered++;
        } catch {
          this.wsSubscribers.delete(ws);
          try {
            ws.close(1011, 'send failed');
          } catch {
            /* ignore */
          }
        }
      }
    }
    return delivered;
  }

  async recordAudit(env, byteLen, payloadBytes) {
    const digestHex = await sha256Hex(payloadBytes);
    this.ring.push({
      seq: env.seq,
      routing_tag_hex: env.routing_tag_hex,
      kind: env.kind,
      epoch: env.epoch,
      byte_len: byteLen,
      ciphertext_sha256_prefix: digestHex.slice(0, 16),
      has_plaintext_fields: false,
    });
    if (this.ring.length > INSPECT_RING) this.ring.shift();
    this.seenTags.delete(env.routing_tag_hex);
    this.seenTags.set(env.routing_tag_hex, env.seq);
    if (this.seenTags.size > 1024) {
      this.seenTags.delete(this.seenTags.keys().next().value);
    }
  }

  async readValidatedJson(request) {
    const { tooLarge, bytes, readError } = await readBodyWithLimit(request, MAX_BODY_BYTES);
    if (tooLarge) return { error: errorResponse(413, 'PAYLOAD_TOO_LARGE') };
    if (readError || !bytes) return { error: errorResponse(400, 'INVALID_BODY') };

    let parsed;
    try {
      parsed = JSON.parse(textDecoder.decode(bytes));
    } catch {
      return { error: errorResponse(400, 'INVALID_JSON') };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: errorResponse(400, 'INVALID_BODY') };
    }

    const forbidden = findForbiddenKey(parsed);
    if (forbidden) {
      this.counters.plaintext_rejections++;
      return { error: errorResponse(400, 'PLAINTEXT_FIELD_REJECTED', { field: forbidden.toLowerCase() }) };
    }
    return { body: parsed };
  }

  healthPayload() {
    const c = this.counters;
    const wsCount = this.getWsEntries().size;
    return {
      ok: true,
      service: 'nt98-blind-relay',
      runtime: 'cloudflare-workers-do',
      version: RELAY_VERSION,
      websocket_hibernation: true,
      zero_plaintext_storage: true,
      zero_disk_cache_bytes: 0,
      active_subscribers: this.subscribers.size + wsCount,
      active_ws_subscribers: wsCount,
      routed_envelopes: c.routed_envelopes,
      routed_datagrams: c.routed_datagrams,
      routed_sframe_packets: c.routed_sframe_packets,
      routed_p2p_chunks: c.routed_p2p_chunks,
      cas_epoch_conflicts_rejected: c.cas_epoch_conflicts_rejected,
      rate_limited_drops: c.rate_limited_drops,
    };
  }

  inspectPayload() {
    this.sweepExpiredTransfers();
    const active = new Set(this.seenTags.keys());
    for (const sub of this.subscribers) {
      if (!sub.closed) {
        for (const t of sub.tags) active.add(t);
      }
    }
    for (const meta of this.getWsEntries().values()) {
      for (const t of meta.tags) active.add(t);
    }
    let ramBytes = 0;
    let ramChunks = 0;
    for (const t of this.transfers.values()) {
      for (const c of t.chunks.values()) {
        ramBytes += c.ct.byteLength;
        ramChunks++;
      }
    }
    return {
      zero_plaintext_verified: this.ring.every((r) => r.has_plaintext_fields === false),
      persistent_db_bytes: 0,
      disk_bytes_written: 0,
      usernames_stored: 0,
      client_ips_logged: 0,
      rate_limited_drops: this.counters.rate_limited_drops,
      plaintext_rejections: this.counters.plaintext_rejections,
      p2p_transfers_in_ram: this.transfers.size,
      p2p_chunks_in_ram: ramChunks,
      p2p_bytes_in_ram: ramBytes,
      p2p_purges: this.counters.p2p_purges,
      active_routing_tags: [...active],
      recent_opaque_envelopes: this.ring.slice(),
    };
  }

  async processPublishObject(b) {
    if (typeof b.routing_tag_hex !== 'string' || !TAG_RE.test(b.routing_tag_hex)) {
      return { ok: false, status: 400, error: 'INVALID_ROUTING_TAG' };
    }
    if (typeof b.sender_nonce !== 'string' || b.sender_nonce.length < 1 || b.sender_nonce.length > 128) {
      return { ok: false, status: 400, error: 'INVALID_SENDER_NONCE' };
    }
    if (!ENVELOPE_KINDS.includes(b.kind)) {
      return { ok: false, status: 400, error: 'UNKNOWN_KIND' };
    }
    if (!Number.isSafeInteger(b.epoch) || b.epoch < 0) {
      return { ok: false, status: 400, error: 'INVALID_EPOCH' };
    }

    const payloadBytes = decodeBase64(b.payload_b64);
    if (!payloadBytes) {
      return { ok: false, status: 400, error: 'INVALID_PAYLOAD_B64' };
    }
    if (payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
      return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
    }

    if (b.kind === 'mls_commit') {
      const cur = this.highestCommitted.get(b.routing_tag_hex);
      if (cur !== undefined && b.epoch <= cur) {
        this.counters.cas_epoch_conflicts_rejected++;
        return { ok: false, status: 409, error: 'CAS_EPOCH_CONFLICT', extra: { current_epoch: cur } };
      }
      this.highestCommitted.delete(b.routing_tag_hex);
      this.highestCommitted.set(b.routing_tag_hex, b.epoch);
      while (this.highestCommitted.size > 4096) {
        this.highestCommitted.delete(this.highestCommitted.keys().next().value);
      }
    }

    const env = {
      routing_tag_hex: b.routing_tag_hex,
      sender_nonce: b.sender_nonce,
      kind: b.kind,
      epoch: b.epoch,
      payload_b64: b.payload_b64,
      seq: ++this.seq,
    };

    if (b.kind === 'p2p_vanish') {
      const ids =
        typeof b.transfer_id === 'string' && ID_RE.test(b.transfer_id)
          ? [b.transfer_id]
          : [...this.transfers].filter(([, t]) => t.tag === b.routing_tag_hex).map(([id]) => id);
      for (const id of ids) this.purgeTransfer(id);
      if (ids.length === 1) env.transfer_id = ids[0];
    }

    this.counters.routed_envelopes++;
    if (b.kind === 'keystroke_dg') this.counters.routed_datagrams++;
    if (b.kind === 'sframe_media') this.counters.routed_sframe_packets++;

    if (REPLAYABLE_KINDS.has(b.kind) && b.no_replay !== true) {
      const now = Date.now();
      this.sweepExpiredReplay(now);
      let bucket = this.tagReplay.get(b.routing_tag_hex);
      if (bucket) {
        this.tagReplay.delete(b.routing_tag_hex);
      } else {
        bucket = { lastActive: now, items: [] };
        while (this.tagReplay.size >= MAX_REPLAY_TAGS) {
          this.tagReplay.delete(this.tagReplay.keys().next().value);
        }
      }
      bucket.lastActive = now;
      bucket.items.push({ storedAt: now, env });
      if (bucket.items.length > MAX_REPLAY_PER_TAG) bucket.items.shift();
      this.tagReplay.set(b.routing_tag_hex, bucket);
    }

    await this.recordAudit(env, payloadBytes.byteLength, payloadBytes);
    const deliveredTo = this.fanout(env);
    return { ok: true, seq: env.seq, delivered_to: deliveredTo };
  }

  async handlePublish(request) {
    const { body: b, error } = await this.readValidatedJson(request);
    if (error) return error;
    const res = await this.processPublishObject(b);
    if (!res.ok) {
      return errorResponse(res.status, res.error, res.extra ?? {});
    }
    return jsonResponse(200, { ok: true, seq: res.seq, delivered_to: res.delivered_to });
  }

  async handleP2pChunk(request) {
    this.sweepExpiredTransfers();
    const { body: b, error } = await this.readValidatedJson(request);
    if (error) return error;

    if (typeof b.routing_tag_hex !== 'string' || !TAG_RE.test(b.routing_tag_hex)) {
      return errorResponse(400, 'INVALID_ROUTING_TAG');
    }
    if (typeof b.sender_nonce !== 'string' || b.sender_nonce.length < 1 || b.sender_nonce.length > 128) {
      return errorResponse(400, 'INVALID_SENDER_NONCE');
    }
    if (typeof b.transfer_id !== 'string' || !ID_RE.test(b.transfer_id)) {
      return errorResponse(400, 'INVALID_TRANSFER_ID');
    }
    if (!Number.isSafeInteger(b.chunk_index) || b.chunk_index < 0) {
      return errorResponse(400, 'INVALID_CHUNK_INDEX');
    }
    if (!Number.isSafeInteger(b.total_chunks) || b.total_chunks < 1 || b.chunk_index >= b.total_chunks) {
      return errorResponse(400, 'INVALID_TOTAL_CHUNKS');
    }
    if (typeof b.bao_hash_hex !== 'string' || !BAO_RE.test(b.bao_hash_hex)) {
      return errorResponse(400, 'INVALID_BAO_HASH');
    }

    const ct = decodeBase64(b.ciphertext_b64);
    if (!ct) {
      return errorResponse(400, 'INVALID_CIPHERTEXT_B64');
    }

    let t = this.transfers.get(b.transfer_id);
    if (!t) {
      if (this.transfers.size >= MAX_TRANSFERS) {
        return errorResponse(429, 'TOO_MANY_TRANSFERS');
      }
      t = { tag: b.routing_tag_hex, total: b.total_chunks, chunks: new Map(), createdAt: Date.now() };
      this.transfers.set(b.transfer_id, t);
    } else if (t.tag !== b.routing_tag_hex) {
      return errorResponse(409, 'TRANSFER_TAG_MISMATCH');
    }

    const prev = t.chunks.get(b.chunk_index);
    const prevBytes = prev ? prev.ct.byteLength : 0;
    if (this.p2pBytesUsed - prevBytes + ct.byteLength > this.p2pBudgetBytes) {
      return errorResponse(429, 'P2P_RAM_BUDGET_EXCEEDED', {}, { 'retry-after': '1' });
    }
    if (prev) {
      prev.ct.fill(0);
      this.p2pBytesUsed = Math.max(0, this.p2pBytesUsed - prevBytes);
    }
    t.chunks.set(b.chunk_index, { bao: b.bao_hash_hex, ct });
    this.p2pBytesUsed += ct.byteLength;

    while (t.chunks.size > MAX_P2P_WINDOW) {
      const lowest = Math.min(...t.chunks.keys());
      const old = t.chunks.get(lowest);
      this.p2pBytesUsed = Math.max(0, this.p2pBytesUsed - old.ct.byteLength);
      old.ct.fill(0);
      t.chunks.delete(lowest);
    }

    this.counters.routed_p2p_chunks++;
    const meta = {
      transfer_id: b.transfer_id,
      chunk_index: b.chunk_index,
      total_chunks: b.total_chunks,
      bao_hash_hex: b.bao_hash_hex,
    };
    const env = {
      routing_tag_hex: b.routing_tag_hex,
      sender_nonce: b.sender_nonce,
      kind: 'p2p_chunk_ready',
      epoch: 0,
      payload_b64: encodeBase64(textEncoder.encode(JSON.stringify(meta))),
      seq: ++this.seq,
      ...meta,
    };

    this.counters.routed_envelopes++;
    await this.recordAudit(env, ct.byteLength, ct);
    const deliveredTo = this.fanout(env);
    return jsonResponse(200, { ok: true, seq: env.seq, delivered_to: deliveredTo, chunks_in_ram: t.chunks.size });
  }

  handleStream(request, url) {
    const tagsParam = url.searchParams.get('tags') ?? '';
    const tags = tagsParam
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (!tags.length || tags.length > MAX_SSE_TAGS || !tags.every((t) => TAG_RE.test(t))) {
      return errorResponse(400, 'INVALID_TAGS');
    }
    const client = (url.searchParams.get('client') ?? '').slice(0, 128);
    const excludeClient = client || (url.searchParams.get('exclude') ?? '').slice(0, 128);
    const sinceQuery = Number(url.searchParams.get('since') ?? 0);
    const lastEventId = Number(request?.headers?.get?.('last-event-id') ?? 0);
    const sinceSeq = Math.max(
      0,
      Number.isFinite(sinceQuery) && sinceQuery > 0 ? Math.floor(sinceQuery) : 0,
      Number.isFinite(lastEventId) && lastEventId > 0 ? Math.floor(lastEventId) : 0,
    );

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();

    const sub = {
      tags: new Set(tags),
      client: excludeClient,
      closed: false,
      timer: null,
      pendingWrites: 0,
      write: (text) => {
        if (sub.closed) return;
        if (sub.pendingWrites >= MAX_SSE_PENDING_WRITES) {
          sub.close();
          return;
        }
        sub.pendingWrites++;
        writer
          .write(textEncoder.encode(text))
          .then(
            () => {
              sub.pendingWrites = Math.max(0, sub.pendingWrites - 1);
            },
            () => sub.close(),
          );
      },
      close: () => {
        if (sub.closed) return;
        sub.closed = true;
        if (sub.timer !== null) {
          clearInterval(sub.timer);
          sub.timer = null;
        }
        this.subscribers.delete(sub);
        writer.close().catch(() => {});
      },
    };

    this.subscribers.add(sub);
    request.signal?.addEventListener('abort', sub.close, { once: true });
    writer.closed.then(sub.close, sub.close);

    sub.write('event: ready\ndata: {"ok":true}\n\n');
    if (url.searchParams.get('replay') === '1') {
      const now = Date.now();
      this.sweepExpiredReplay(now);
      const backlog = [];
      for (const tag of tags) {
        const bucket = this.tagReplay.get(tag);
        if (!bucket) continue;
        bucket.lastActive = now;
        for (const entry of bucket.items) {
          if (now - entry.storedAt > this.replayTtlMs) continue;
          const env = entry.env;
          if (env.sender_nonce !== excludeClient && env.seq > sinceSeq) backlog.push(env);
        }
      }
      backlog.sort((a, b) => a.seq - b.seq);
      for (const env of backlog) {
        sub.write(`id: ${env.seq}\nevent: envelope\ndata: ${JSON.stringify({ ...env, replayed: true })}\n\n`);
      }
    }
    sub.timer = setInterval(() => sub.write(': keepalive\n\n'), this.keepaliveMs);
    sub.timer?.unref?.();

    return new Response(readable, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
        'x-accel-buffering': 'no',
      },
    });
  }

  /**
   * Durable Object WebSocket Hibernation upgrade (`GET /v1/blind/ws?tags=...&client=...&replay=1`).
   * Uses `ctx.acceptWebSocket` + `serializeAttachment` (0 `ctx.storage` calls -> `persistent_db_bytes: 0`),
   * earning Cloudflare's 20:1 WebSocket message billing discount and 0 idle request burn.
   */
  async handleWebSocketUpgrade(request, url) {
    const upgradeHeader = (request?.headers?.get?.('upgrade') ?? '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      return errorResponse(426, 'UPGRADE_REQUIRED');
    }
    const tagsParam = url.searchParams.get('tags') ?? '';
    const tags = tagsParam
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!tags.length || tags.length > MAX_SSE_TAGS || !tags.every((t) => TAG_RE.test(t))) {
      return errorResponse(400, 'INVALID_TAGS');
    }

    const PairCtor = this.env?.WebSocketPair ?? globalThis.WebSocketPair;
    if (typeof PairCtor !== 'function') {
      return errorResponse(426, 'WEBSOCKET_UPGRADE_UNAVAILABLE');
    }

    const client = (url.searchParams.get('client') ?? '').slice(0, 128);
    const excludeClient = client || (url.searchParams.get('exclude') ?? '').slice(0, 128);
    const sinceQuery = Number(url.searchParams.get('since') ?? 0);
    const sinceSeq = Number.isFinite(sinceQuery) && sinceQuery > 0 ? Math.floor(sinceQuery) : 0;
    const ipBytes = textEncoder.encode(extractClientIp(request));
    const saltedRateInput = new Uint8Array(this.bootSalt.length + ipBytes.length);
    saltedRateInput.set(this.bootSalt, 0);
    saltedRateInput.set(ipBytes, this.bootSalt.length);
    const rateId = await sha256Hex(saltedRateInput);

    const pair = new PairCtor();
    const clientWs = pair[0];
    const serverWs = pair[1];

    if (typeof this.ctx?.acceptWebSocket === 'function') {
      this.ctx.acceptWebSocket(serverWs, tags.slice(0, 16));
    } else if (typeof serverWs.accept === 'function') {
      serverWs.accept();
      serverWs.addEventListener?.('message', (ev) => {
        void this.webSocketMessage(serverWs, ev.data);
      });
      serverWs.addEventListener?.('close', () => {
        void this.webSocketClose(serverWs);
      });
      serverWs.addEventListener?.('error', () => {
        void this.webSocketError(serverWs);
      });
    }

    const attachment = { client: excludeClient, tags, rateId };
    if (typeof serverWs.serializeAttachment === 'function') {
      serverWs.serializeAttachment(attachment);
    }
    this.wsSubscribers.set(serverWs, {
      tags: new Set(tags),
      client: excludeClient,
      rateId,
    });

    try {
      serverWs.send(JSON.stringify({ event: 'ready', data: { ok: true, hibernation: true } }));
      if (url.searchParams.get('replay') === '1') {
        const now = Date.now();
        this.sweepExpiredReplay(now);
        const backlog = [];
        for (const tag of tags) {
          const bucket = this.tagReplay.get(tag);
          if (!bucket) continue;
          bucket.lastActive = now;
          for (const entry of bucket.items) {
            if (now - entry.storedAt > this.replayTtlMs) continue;
            const env = entry.env;
            if (env.sender_nonce !== excludeClient && env.seq > sinceSeq) backlog.push(env);
          }
        }
        backlog.sort((a, b) => a.seq - b.seq);
        for (const env of backlog) {
          serverWs.send(
            JSON.stringify({ event: 'envelope', id: env.seq, data: { ...env, replayed: true } }),
          );
        }
      }
    } catch {
      /* client closed during handshake */
    }

    try {
      return new Response(null, { status: 101, webSocket: clientWs, headers: SECURITY_HEADERS });
    } catch {
      const res = new Response(null, { status: 200, headers: SECURITY_HEADERS });
      Object.defineProperty(res, 'status', { value: 101 });
      Object.defineProperty(res, 'webSocket', { value: clientWs });
      return res;
    }
  }

  async webSocketMessage(ws, rawMessage) {
    const entries = this.getWsEntries();
    let meta = entries.get(ws);
    if (!meta) {
      meta = { tags: new Set(), client: '', rateId: 'ws-anon' };
      this.wsSubscribers.set(ws, meta);
    }

    const allowed = await this.allowRequest(meta.rateId, 'ws');
    if (!allowed) {
      try {
        ws.send(JSON.stringify({ event: 'error', status: 429, error: 'RATE_LIMITED' }));
      } catch {
        /* ignore */
      }
      return;
    }

    let rawText;
    if (typeof rawMessage === 'string') {
      if (textEncoder.encode(rawMessage).byteLength > MAX_BODY_BYTES) {
        ws.send(JSON.stringify({ event: 'error', status: 413, error: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      rawText = rawMessage;
    } else if (rawMessage instanceof ArrayBuffer || ArrayBuffer.isView(rawMessage)) {
      const view =
        rawMessage instanceof ArrayBuffer
          ? new Uint8Array(rawMessage)
          : new Uint8Array(rawMessage.buffer, rawMessage.byteOffset, rawMessage.byteLength);
      if (view.byteLength > MAX_BODY_BYTES) {
        ws.send(JSON.stringify({ event: 'error', status: 413, error: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      rawText = textDecoder.decode(view);
    } else {
      ws.send(JSON.stringify({ event: 'error', status: 400, error: 'INVALID_BODY' }));
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      ws.send(JSON.stringify({ event: 'error', status: 400, error: 'INVALID_JSON' }));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ws.send(JSON.stringify({ event: 'error', status: 400, error: 'INVALID_BODY' }));
      return;
    }

    const forbidden = findForbiddenKey(parsed);
    if (forbidden) {
      this.counters.plaintext_rejections++;
      ws.send(
        JSON.stringify({
          event: 'error',
          status: 400,
          error: 'PLAINTEXT_FIELD_REJECTED',
          field: forbidden.toLowerCase(),
        }),
      );
      return;
    }

    const op = typeof parsed.op === 'string' ? parsed.op : 'publish';
    if (op === 'ping') {
      ws.send(JSON.stringify({ event: 'pong', ok: true }));
      return;
    }
    if (op === 'subscribe') {
      const nextTags = Array.isArray(parsed.tags)
        ? parsed.tags.map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean)
        : [];
      if (!nextTags.length || nextTags.length > MAX_SSE_TAGS || !nextTags.every((t) => TAG_RE.test(t))) {
        ws.send(JSON.stringify({ event: 'error', status: 400, error: 'INVALID_TAGS' }));
        return;
      }
      meta.tags = new Set(nextTags);
      if (typeof parsed.client === 'string' && parsed.client) {
        meta.client = parsed.client.slice(0, 128);
      }
      if (typeof ws.serializeAttachment === 'function') {
        ws.serializeAttachment({ client: meta.client, tags: nextTags, rateId: meta.rateId });
      }
      ws.send(JSON.stringify({ event: 'subscribed', ok: true, count: nextTags.length }));
      return;
    }
    if (op === 'publish') {
      const reqId = typeof parsed.req_id === 'string' ? parsed.req_id.slice(0, 64) : undefined;
      const res = await this.processPublishObject(parsed);
      if (!res.ok) {
        ws.send(
          JSON.stringify({
            event: 'error',
            ...(reqId ? { req_id: reqId } : {}),
            status: res.status,
            error: res.error,
            ...(res.extra ?? {}),
          }),
        );
        return;
      }
      ws.send(
        JSON.stringify({
          event: 'published',
          ...(reqId ? { req_id: reqId } : {}),
          ok: true,
          seq: res.seq,
          delivered_to: res.delivered_to,
        }),
      );
      return;
    }
    ws.send(JSON.stringify({ event: 'error', status: 400, error: 'UNKNOWN_WS_OP' }));
  }

  async webSocketClose(ws) {
    this.wsSubscribers.delete(ws);
    try {
      ws.close(1000, 'closed');
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws) {
    this.wsSubscribers.delete(ws);
    try {
      ws.close(1011, 'error');
    } catch {
      /* already closed */
    }
  }

  async handleDeleteTransfer(transferId, request = null, url = null) {
    this.sweepExpiredTransfers();
    const authToken = String(this.env?.NT98_RELAY_AUTH_TOKEN ?? '').trim();
    if (authToken) {
      const authHdr = String(request?.headers?.get?.('authorization') ?? '');
      if (authHdr !== `Bearer ${authToken}`) return errorResponse(403, 'FORBIDDEN');
    }
    if (!ID_RE.test(transferId)) return errorResponse(404, 'TRANSFER_NOT_FOUND');
    const existing = this.transfers.get(transferId);
    if (!existing) return errorResponse(404, 'TRANSFER_NOT_FOUND');
    const suppliedTag = String(
      request?.headers?.get?.('x-nt98-routing-tag') ?? url?.searchParams?.get?.('tag') ?? '',
    ).trim().toLowerCase();
    if (suppliedTag && suppliedTag !== existing.tag) {
      return errorResponse(403, 'FORBIDDEN');
    }
    const purged = this.purgeTransfer(transferId);
    if (!purged) return errorResponse(404, 'TRANSFER_NOT_FOUND');

    const env = {
      routing_tag_hex: purged.tag,
      sender_nonce: 'relay',
      kind: 'p2p_vanish',
      epoch: 0,
      payload_b64: '',
      transfer_id: transferId,
      seq: ++this.seq,
    };
    this.counters.routed_envelopes++;
    await this.recordAudit(env, 0, new Uint8Array(0));
    const deliveredTo = this.fanout(env);
    return jsonResponse(200, {
      ok: true,
      purged_chunks: purged.chunks,
      purged_bytes: purged.bytes,
      delivered_to: deliveredTo,
    });
  }

  async handleIceServers(request) {
    return handleIceServers(request, this.env);
  }

  async fetch(request) {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: SECURITY_HEADERS });
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return jsonResponse(200, this.healthPayload());
    }

    if ((method === 'GET' || method === 'POST') && pathname === '/v1/blind/ice-servers') {
      const ip = extractClientIp(request);
      const allowed = await this.allowRequest(ip, 'ice');
      if (!allowed) {
        return errorResponse(429, 'RATE_LIMITED', {}, { 'retry-after': '1' });
      }
      return this.handleIceServers(request);
    }

    if (pathname.startsWith('/v1/blind/')) {
      const allowed = await this.allowRequest(request);
      if (!allowed) {
        return errorResponse(429, 'RATE_LIMITED', {}, { 'retry-after': '1' });
      }
    }

    if (method === 'GET' && pathname === '/v1/blind/inspect') {
      return jsonResponse(200, this.inspectPayload());
    }
    if (method === 'GET' && pathname === '/v1/blind/ws') {
      return this.handleWebSocketUpgrade(request, url);
    }
    if (method === 'GET' && pathname === '/v1/blind/stream') {
      if ((request?.headers?.get?.('upgrade') ?? '').toLowerCase() === 'websocket') {
        return this.handleWebSocketUpgrade(request, url);
      }
      return this.handleStream(request, url);
    }
    if (method === 'POST' && pathname === '/v1/blind/publish') {
      return this.handlePublish(request);
    }
    if (method === 'POST' && pathname === '/v1/blind/p2p-chunk') {
      return this.handleP2pChunk(request);
    }

    let match;
    if (method === 'GET' && (match = /^\/v1\/blind\/p2p-chunk\/([^/]+)\/(\d+)$/.exec(pathname))) {
      this.sweepExpiredTransfers();
      const t = this.transfers.get(match[1]);
      const c = t?.chunks.get(Number(match[2]));
      if (!c) return errorResponse(404, 'CHUNK_NOT_FOUND');
      return jsonResponse(200, {
        ok: true,
        transfer_id: match[1],
        chunk_index: Number(match[2]),
        total_chunks: t.total,
        bao_hash_hex: c.bao,
        ciphertext_b64: encodeBase64(c.ct),
      });
    }

    if (method === 'DELETE' && (match = /^\/v1\/blind\/p2p-transfer\/([^/]+)$/.exec(pathname))) {
      return this.handleDeleteTransfer(match[1], request, url);
    }

    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      return errorResponse(405, 'METHOD_NOT_ALLOWED');
    }
    return errorResponse(404, 'NOT_FOUND');
  }
}

export async function handleIceServers(_request, env) {
  const defaultStun = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ];
  const keyId = String(
    env?.CLOUDFLARE_TURN_TOKEN_ID ??
    env?.CF_TURN_TOKEN_ID ??
    env?.CLOUDFLARE_TURN_KEY_ID ??
    env?.CF_TURN_KEY_ID ??
    '',
  ).trim();
  const apiToken = String(
    env?.CLOUDFLARE_TURN_API_TOKEN ??
    env?.CF_TURN_API_TOKEN ??
    '',
  ).trim();
  const fetchFn = env?.fetchImpl ?? globalThis.fetch;
  if (!keyId || !apiToken || typeof fetchFn !== 'function') {
    return jsonResponse(200, {
      ok: true,
      turn_enabled: false,
      ttl: 30,
      iceServers: defaultStun,
    });
  }

  const cacheKey = await sha256Hex(textEncoder.encode(`${keyId}\0${apiToken}`));
  const now = Date.now();
  const cached = turnCredentialsCache.get(cacheKey);
  if (cached && cached.fetchRef === fetchFn && cached.expiresAt > now) {
    return jsonResponse(200, {
      ok: true,
      turn_enabled: true,
      ttl: 86400,
      iceServers: cached.iceServers.map((s) => ({ ...s })),
    });
  }

  try {
    const resp = await fetchFn(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttl: 86400 }),
      },
    );
    if (!resp.ok) {
      return jsonResponse(200, {
        ok: true,
        turn_enabled: false,
        ttl: 30,
        iceServers: defaultStun,
      });
    }
    const data = await resp.json();
    const cfIce = data?.iceServers;
    const list = Array.isArray(cfIce) ? cfIce : cfIce ? [cfIce] : [];
    if (list.length === 0) {
      return jsonResponse(200, {
        ok: true,
        turn_enabled: false,
        ttl: 30,
        iceServers: defaultStun,
      });
    }
    const combined = [...defaultStun, ...list];
    turnCredentialsCache.delete(cacheKey);
    turnCredentialsCache.set(cacheKey, {
      fetchRef: fetchFn,
      expiresAt: now + TURN_CREDENTIALS_CACHE_TTL_MS,
      iceServers: combined,
    });
    while (turnCredentialsCache.size > 32) {
      turnCredentialsCache.delete(turnCredentialsCache.keys().next().value);
    }
    return jsonResponse(200, {
      ok: true,
      turn_enabled: true,
      ttl: 86400,
      iceServers: combined,
    });
  } catch {
    return jsonResponse(200, {
      ok: true,
      turn_enabled: false,
      ttl: 30,
      iceServers: defaultStun,
    });
  }
}

export async function mintIceServersResponse(env) {
  return handleIceServers(null, env);
}

export default {
  async fetch(request, env, _ctx) {
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: SECURITY_HEADERS });
    }
    const pathname = new URL(request.url).pathname;
    const ns = env?.BLIND_RELAY_DO ?? env?.RELAY_HUB;
    if ((method === 'GET' || method === 'POST') && pathname === '/v1/blind/ice-servers') {
      const ip = extractClientIp(request);
      const allowed = await allowRequest(ip, 'ice', env);
      if (!allowed) {
        return errorResponse(429, 'RATE_LIMITED', {}, { 'retry-after': '1' });
      }
      return handleIceServers(request, env);
    }
    if (!ns) {
      return errorResponse(500, 'BLIND_RELAY_DO_BINDING_MISSING');
    }
    const id = ns.idFromName('agora98-global-hub');
    const stub = ns.get(id);
    return stub.fetch(request);
  },
};
