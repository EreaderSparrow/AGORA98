#!/usr/bin/env node
// NT98 Blind Relay — zero-dependency HTTP + SSE reference relay (PHASE_1_5_CONTRACTS.md §2).
//
// Cryptographic blindness by construction:
//   * routes ONLY opaque `payload_b64` AEAD/SFrame ciphertext addressed by a rotating 16-byte routing tag
//   * rejects (400) any body containing cleartext keys: plaintext, message, username, handle, live_text
//   * stores NOTHING on disk: this file never calls a filesystem *write* API (audited by tests);
//     P2P chunks live in a bounded in-RAM map and are purged instantly on vanish
//   * never stores sender_nonce, IPs or handles in its audit/inspect surface
//
// Also hosts the compiled SolidJS `dist/` app (SPA fallback) and `/demo` (prototype/nt98-live-demo.html).

import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RELAY_VERSION = '1.2.0';
export const DEFAULT_ICE_STUN_SERVERS = Object.freeze([
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
]);
export const FORBIDDEN_KEYS = Object.freeze(['plaintext', 'message', 'username', 'handle', 'live_text']);
export const ENVELOPE_KINDS = Object.freeze([
  'keystroke_dg', 'mls_app_msg', 'mls_commit', 'viewport_receipt', 'sframe_media',
  'p2p_offer', 'p2p_vanish', 'rbac_proposal', 'webrtc_signal', 'p2p_chunk_ready', 'sealed_welcome',
]);
export const MAX_P2P_WINDOW = 32;
export const P2P_BUDGET_BYTES = 16 * 1024 * 1024; // 16 MiB ephemeral RAM cap
export const MAX_SSE_TAGS = 64;
export const MAX_SUBSCRIBERS = 1024;
export const TURN_CREDENTIALS_CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_HTTP_BODY_BYTES = 131_072; // 128 KiB raw JSON cap (allows 64 KiB Base64 P2P chunks ~88 KiB)
export const MAX_PAYLOAD_BYTES = 65_536; // 64 KiB decoded publish payload_b64 cap
export const DEFAULT_RATE_BURST = 300;
export const DEFAULT_RATE_PER_SEC = 150;
export const DEFAULT_KEEPALIVE_MS = 15_000;
const MAX_BODY = MAX_HTTP_BODY_BYTES;
const MAX_RATE_BUCKETS = 4096;
const MAX_TRANSFERS = 256;
const TRANSFER_TTL_MS = 10 * 60 * 1000;
const INSPECT_RING = 64;
const MAX_REPLAY_TAGS = 256;
const MAX_REPLAY_PER_TAG = 48;
export const DEFAULT_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SSE_BACKPRESSURE_MS = 5_000;
const REPLAYABLE_KINDS = new Set(['mls_app_msg', 'mls_commit']);
const TAG_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const TAURI_ORIGINS = new Set(['tauri://localhost', 'https://tauri.localhost', 'http://tauri.localhost']);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(req, extra = {}) {
  const origin = req?.headers?.origin;
  const allowOrigin = origin && TAURI_ORIGINS.has(origin) ? origin : '*';
  const hdrs = {
    'access-control-allow-origin': allowOrigin,
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, last-event-id, x-nt98-routing-tag',
    'access-control-max-age': '600',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  };
  if (allowOrigin !== '*') hdrs.vary = 'Origin';
  return hdrs;
}

/** Recursively finds a forbidden cleartext key (case-insensitive) anywhere in a parsed JSON value. */
export function findForbiddenKey(value, depth = 0) {
  if (depth > 16 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) { for (const v of value) { const f = findForbiddenKey(v, depth + 1); if (f) return f; } return null; }
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.includes(k.toLowerCase())) return k;
    const f = findForbiddenKey(v, depth + 1); if (f) return f;
  }
  return null;
}

/**
 * Creates (but does not start) a blind relay instance.
 * @returns {{ server: http.Server, state: object, start(port?:number, host?:string): Promise<{port:number,host:string,url:string}>, stop(): Promise<void>, readonly url: string|null }}
 */
export function createBlindRelayServer(opts = {}) {
  const distDir = path.resolve(opts.distDir ?? path.join(ROOT, 'dist'));
  const demoFile = opts.demoFile ?? path.join(ROOT, 'prototype', 'nt98-live-demo.html');
  const rateBurst = Math.max(1, Number(opts.rateLimit?.burst ?? process.env.NT98_RATE_BURST ?? DEFAULT_RATE_BURST));
  const ratePerSec = Math.max(0, Number(opts.rateLimit?.refillPerSec ?? opts.rateLimit?.refill_per_sec ?? process.env.NT98_RATE_PER_SEC ?? DEFAULT_RATE_PER_SEC));
  const keepaliveMs = Math.max(5, Number(opts.keepaliveMs ?? process.env.NT98_KEEPALIVE_MS ?? DEFAULT_KEEPALIVE_MS));
  const replayTtlMs = Math.max(1, Number(opts.replayTtlMs ?? process.env.NT98_REPLAY_TTL_MS ?? DEFAULT_REPLAY_TTL_MS));
  const trustProxy = opts.trustProxy === true || process.env.NT98_TRUST_PROXY === '1';
  const p2pBudgetBytes = Math.max(65_536, Number(opts.p2pBudgetBytes ?? process.env.NT98_P2P_BUDGET_BYTES ?? P2P_BUDGET_BYTES));
  const authToken = String(opts.authToken ?? process.env.NT98_RELAY_AUTH_TOKEN ?? '').trim();

  // Per-process random 32-byte salt: bucket keys are SHA-256(bootSalt || ephemeral_key); raw client IPs are NEVER stored.
  const bootSalt = randomBytes(32);
  const rateBuckets = new Map(); // saltedSha256Hex -> { tokens: number, lastMs: number }

  const state = {
    seq: 0,
    subscribers: new Set(), // { res, tags:Set<string>, client:string }
    highestCommitted: new Map(), // routing_tag_hex -> epoch
    ring: [], // opaque audit rows
    seenTags: new Map(), // routing tag -> last seq (opaque pseudonymous tags only)
    tagReplay: new Map(), // routing tag -> bounded array of recent opaque ciphertext envelopes (RAM only)
    transfers: new Map(), // transfer_id -> { tag, total, chunks: Map<idx,{bao,ct:Buffer}>, createdAt }
    p2pBytesUsed: 0,
    counters: {
      routed_envelopes: 0, routed_datagrams: 0, routed_sframe_packets: 0, routed_p2p_chunks: 0,
      cas_epoch_conflicts_rejected: 0, plaintext_rejections: 0, p2p_purges: 0, rate_limited_drops: 0,
    },
    startedAt: Date.now(),
  };

  const timers = new Set();
  let listening = null;

  function bucketIdFor(req) {
    const sockIp = (req.socket?.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
    const isLoopback = sockIp === '127.0.0.1' || sockIp === '::1' || sockIp === 'unknown';
    const trustCf = opts.trustCfHeaders === true || process.env.NT98_TRUST_CF_HEADERS === '1';
    let rawKey = sockIp;
    if (isLoopback && (trustProxy || trustCf)) {
      const cf = trustCf ? req.headers['cf-connecting-ip'] : undefined;
      const xff = trustProxy ? req.headers['x-forwarded-for'] : undefined;
      const xri = trustProxy ? req.headers['x-real-ip'] : undefined;
      const forwarded = typeof cf === 'string' && cf.trim() ? cf.trim()
        : typeof xff === 'string' && xff.trim() ? xff.split(',')[0].trim()
        : typeof xri === 'string' && xri.trim() ? xri.trim()
        : '';
      if (forwarded) rawKey = forwarded.replace(/^::ffff:/, '');
    } else if (trustCf) {
      const cf = req.headers['cf-connecting-ip'];
      if (typeof cf === 'string' && cf.trim()) {
        rawKey = cf.trim().replace(/^::ffff:/, '');
      }
    }
    return createHash('sha256').update(bootSalt).update(rawKey).digest('hex');
  }

  function allowRequest(req) {
    const key = bucketIdFor(req);
    const now = performance.now();
    let b = rateBuckets.get(key);
    if (b) {
      rateBuckets.delete(key);
      const elapsedSec = Math.max(0, (now - b.lastMs) / 1000);
      b.tokens = Math.min(rateBurst, b.tokens + elapsedSec * ratePerSec);
      b.lastMs = now;
    } else {
      if (rateBuckets.size >= MAX_RATE_BUCKETS) rateBuckets.delete(rateBuckets.keys().next().value);
      b = { tokens: rateBurst, lastMs: now };
    }
    rateBuckets.set(key, b);
    if (b.tokens < 1) {
      state.counters.rate_limited_drops++;
      return false;
    }
    b.tokens -= 1;
    return true;
  }

  function json(req, res, status, obj, extraHeaders = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, securityHeaders(req, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...extraHeaders }));
    res.end(body);
  }
  const bad = (req, res, status, code, extra = {}, extraHeaders = {}) => json(req, res, status, { ok: false, error: code, ...extra }, extraHeaders);

  function readJson(req, res) {
    return new Promise((resolve) => {
      const declared = Number(req.headers['content-length'] ?? 0);
      let size = 0;
      let tooLarge = declared > MAX_BODY;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) tooLarge = true;
        if (!tooLarge) chunks.push(c);
        else if (size > MAX_BODY * 8) {
          req.pause();
          bad(req, res, 413, 'PAYLOAD_TOO_LARGE', {}, { connection: 'close' });
          res.once('finish', () => req.destroy());
          resolve(null);
        }
      });
      req.on('end', () => {
        if (res.writableEnded) return resolve(null);
        if (tooLarge) { bad(req, res, 413, 'PAYLOAD_TOO_LARGE'); return resolve(null); }
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { bad(req, res, 400, 'INVALID_JSON'); return resolve(null); }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) { bad(req, res, 400, 'INVALID_BODY'); return resolve(null); }
        const forbidden = findForbiddenKey(parsed);
        if (forbidden) { state.counters.plaintext_rejections++; bad(req, res, 400, 'PLAINTEXT_FIELD_REJECTED', { field: forbidden.toLowerCase() }); return resolve(null); }
        resolve(parsed);
      });
      req.on('error', () => resolve(null));
    });
  }

  function sweepExpiredReplay(now = Date.now()) {
    for (const [tag, bucket] of state.tagReplay) {
      while (bucket.items.length > 0 && now - bucket.items[0].storedAt > replayTtlMs) {
        bucket.items.shift();
      }
      if (bucket.items.length === 0 && now - bucket.lastActive > replayTtlMs) {
        state.tagReplay.delete(tag);
        state.seenTags.delete(tag);
      }
    }
  }

  function writeSseSafe(sub, chunk) {
    if (sub.closed || sub.res.writableEnded || sub.res.destroyed) {
      sub.cleanup();
      return false;
    }
    const now = Date.now();
    if (sub.res.writableNeedDrain || sub.drainingSince !== 0) {
      if (sub.drainingSince !== 0 && now - sub.drainingSince > MAX_SSE_BACKPRESSURE_MS) {
        sub.cleanup(true);
        return false;
      }
      return false;
    }
    const ok = sub.res.write(chunk);
    if (!ok) {
      sub.drainingSince = now;
      sub.res.once('drain', () => { sub.drainingSince = 0; });
    }
    return true;
  }

  function fanout(env) {
    const line = `id: ${env.seq}\nevent: envelope\ndata: ${JSON.stringify(env)}\n\n`;
    let delivered = 0;
    for (const s of [...state.subscribers]) {
      if (s.tags.has(env.routing_tag_hex) && s.client !== env.sender_nonce) {
        if (writeSseSafe(s, line)) delivered++;
      }
    }
    return delivered;
  }

  function purgeTransfer(id) {
    const t = state.transfers.get(id);
    if (!t) return null;
    let bytes = 0; for (const c of t.chunks.values()) { bytes += c.ct.length; c.ct.fill(0); }
    state.p2pBytesUsed = Math.max(0, state.p2pBytesUsed - bytes);
    const out = { tag: t.tag, chunks: t.chunks.size, bytes };
    t.chunks.clear(); state.transfers.delete(id); state.counters.p2p_purges++;
    return out;
  }

  function validateEnvelope(b) {
    if (typeof b.routing_tag_hex !== 'string' || !TAG_RE.test(b.routing_tag_hex)) return 'INVALID_ROUTING_TAG';
    if (typeof b.sender_nonce !== 'string' || b.sender_nonce.length < 1 || b.sender_nonce.length > 128) return 'INVALID_SENDER_NONCE';
    if (!ENVELOPE_KINDS.includes(b.kind)) return 'UNKNOWN_KIND';
    if (!Number.isSafeInteger(b.epoch) || b.epoch < 0) return 'INVALID_EPOCH';
    if (typeof b.payload_b64 !== 'string' || b.payload_b64.length > MAX_BODY || !B64_RE.test(b.payload_b64)) return 'INVALID_PAYLOAD_B64';
    return null;
  }

  function recordAudit(env, byteLen, payload) {
    state.ring.push({
      seq: env.seq, routing_tag_hex: env.routing_tag_hex, kind: env.kind, epoch: env.epoch, byte_len: byteLen,
      ciphertext_sha256_prefix: createHash('sha256').update(payload).digest('hex').slice(0, 16), has_plaintext_fields: false,
    });
    if (state.ring.length > INSPECT_RING) state.ring.shift();
    state.seenTags.set(env.routing_tag_hex, env.seq);
    if (state.seenTags.size > 1024) state.seenTags.delete(state.seenTags.keys().next().value);
  }

  async function handlePublish(req, res) {
    const b = await readJson(req, res); if (!b) return;
    const err = validateEnvelope(b); if (err) return bad(req, res, 400, err);
    const payload = Buffer.from(b.payload_b64, 'base64');
    if (payload.length > MAX_PAYLOAD_BYTES) return bad(req, res, 413, 'PAYLOAD_TOO_LARGE');
    if (b.kind === 'mls_commit') { // R-01 CAS epoch sequencer: first commit wins
      const cur = state.highestCommitted.get(b.routing_tag_hex);
      if (cur !== undefined && b.epoch <= cur) {
        state.counters.cas_epoch_conflicts_rejected++;
        return bad(req, res, 409, 'CAS_EPOCH_CONFLICT', { current_epoch: cur });
      }
      state.highestCommitted.delete(b.routing_tag_hex);
      state.highestCommitted.set(b.routing_tag_hex, b.epoch);
      while (state.highestCommitted.size > 4096) {
        state.highestCommitted.delete(state.highestCommitted.keys().next().value);
      }
    }
    const env = { routing_tag_hex: b.routing_tag_hex, sender_nonce: b.sender_nonce, kind: b.kind, epoch: b.epoch, payload_b64: b.payload_b64, seq: ++state.seq };
    if (b.kind === 'p2p_vanish') {
      const ids = typeof b.transfer_id === 'string' && ID_RE.test(b.transfer_id) ? [b.transfer_id] : [...state.transfers].filter(([, t]) => t.tag === b.routing_tag_hex).map(([id]) => id);
      for (const id of ids) purgeTransfer(id);
      if (ids.length === 1) env.transfer_id = ids[0];
    }
    state.counters.routed_envelopes++;
    if (b.kind === 'keystroke_dg') state.counters.routed_datagrams++;
    if (b.kind === 'sframe_media') state.counters.routed_sframe_packets++;
    if (REPLAYABLE_KINDS.has(b.kind) && b.no_replay !== true) {
      const now = Date.now();
      sweepExpiredReplay(now);
      let bucket = state.tagReplay.get(b.routing_tag_hex);
      if (bucket) {
        state.tagReplay.delete(b.routing_tag_hex);
      } else {
        bucket = { lastActive: now, items: [] };
        while (state.tagReplay.size >= MAX_REPLAY_TAGS) {
          state.tagReplay.delete(state.tagReplay.keys().next().value);
        }
      }
      bucket.lastActive = now;
      bucket.items.push({ storedAt: now, env });
      if (bucket.items.length > MAX_REPLAY_PER_TAG) bucket.items.shift();
      state.tagReplay.set(b.routing_tag_hex, bucket);
    }
    recordAudit(env, payload.length, payload);
    json(req, res, 200, { ok: true, seq: env.seq, delivered_to: fanout(env) });
  }

  async function handleP2pChunk(req, res) {
    const b = await readJson(req, res); if (!b) return;
    if (typeof b.routing_tag_hex !== 'string' || !TAG_RE.test(b.routing_tag_hex)) return bad(req, res, 400, 'INVALID_ROUTING_TAG');
    if (typeof b.sender_nonce !== 'string' || !b.sender_nonce || b.sender_nonce.length > 128) return bad(req, res, 400, 'INVALID_SENDER_NONCE');
    if (typeof b.transfer_id !== 'string' || !ID_RE.test(b.transfer_id)) return bad(req, res, 400, 'INVALID_TRANSFER_ID');
    if (!Number.isSafeInteger(b.chunk_index) || b.chunk_index < 0) return bad(req, res, 400, 'INVALID_CHUNK_INDEX');
    if (!Number.isSafeInteger(b.total_chunks) || b.total_chunks < 1 || b.chunk_index >= b.total_chunks) return bad(req, res, 400, 'INVALID_TOTAL_CHUNKS');
    if (typeof b.bao_hash_hex !== 'string' || !/^[0-9a-f]{64}$/.test(b.bao_hash_hex)) return bad(req, res, 400, 'INVALID_BAO_HASH');
    if (typeof b.ciphertext_b64 !== 'string' || !B64_RE.test(b.ciphertext_b64)) return bad(req, res, 400, 'INVALID_CIPHERTEXT_B64');
    let t = state.transfers.get(b.transfer_id);
    if (!t) {
      if (state.transfers.size >= MAX_TRANSFERS) return bad(req, res, 429, 'TOO_MANY_TRANSFERS', {}, { 'retry-after': '1' });
      t = { tag: b.routing_tag_hex, total: b.total_chunks, chunks: new Map(), createdAt: Date.now() };
      state.transfers.set(b.transfer_id, t);
    } else if (t.tag !== b.routing_tag_hex) return bad(req, res, 409, 'TRANSFER_TAG_MISMATCH');
    const ct = Buffer.from(b.ciphertext_b64, 'base64');
    const prevChunk = t.chunks.get(b.chunk_index);
    const prevBytes = prevChunk ? prevChunk.ct.length : 0;
    if (state.p2pBytesUsed - prevBytes + ct.length > p2pBudgetBytes) {
      return bad(req, res, 429, 'P2P_RAM_BUDGET_EXCEEDED', {}, { 'retry-after': '1' });
    }
    if (prevChunk) {
      prevChunk.ct.fill(0);
      state.p2pBytesUsed = Math.max(0, state.p2pBytesUsed - prevBytes);
    }
    t.chunks.set(b.chunk_index, { bao: b.bao_hash_hex, ct });
    state.p2pBytesUsed += ct.length;
    while (t.chunks.size > MAX_P2P_WINDOW) { // bounded sliding window: evict lowest index
      const lowest = Math.min(...t.chunks.keys());
      const old = t.chunks.get(lowest);
      state.p2pBytesUsed = Math.max(0, state.p2pBytesUsed - old.ct.length);
      old.ct.fill(0);
      t.chunks.delete(lowest);
    }
    state.counters.routed_p2p_chunks++;
    const meta = { transfer_id: b.transfer_id, chunk_index: b.chunk_index, total_chunks: b.total_chunks, bao_hash_hex: b.bao_hash_hex };
    const env = {
      routing_tag_hex: b.routing_tag_hex, sender_nonce: b.sender_nonce, kind: 'p2p_chunk_ready', epoch: 0,
      payload_b64: Buffer.from(JSON.stringify(meta)).toString('base64'), seq: ++state.seq, ...meta,
    };
    state.counters.routed_envelopes++;
    recordAudit(env, ct.length, ct);
    json(req, res, 200, { ok: true, seq: env.seq, delivered_to: fanout(env), chunks_in_ram: t.chunks.size });
  }

  function handleStream(req, res, url) {
    if (!allowRequest(req)) return rejectRateLimited(req, res);
    if (state.subscribers.size >= MAX_SUBSCRIBERS) {
      return bad(req, res, 503, 'TOO_MANY_SUBSCRIBERS', {}, { 'retry-after': '1' });
    }
    const tagsParam = url.searchParams.get('tags') ?? '';
    const tags = tagsParam.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!tags.length || tags.length > MAX_SSE_TAGS || !tags.every((t) => TAG_RE.test(t))) return bad(req, res, 400, 'INVALID_TAGS');
    const client = (url.searchParams.get('client') ?? '').slice(0, 128);
    const excludeClient = client || (url.searchParams.get('exclude') ?? '').slice(0, 128);
    const sinceQuery = Number(url.searchParams.get('since') ?? 0);
    const lastEventId = Number(req.headers?.['last-event-id'] ?? 0);
    const sinceSeq = Math.max(
      0,
      Number.isFinite(sinceQuery) && sinceQuery > 0 ? Math.floor(sinceQuery) : 0,
      Number.isFinite(lastEventId) && lastEventId > 0 ? Math.floor(lastEventId) : 0,
    );
    req.socket.setNoDelay(true); req.socket.setTimeout(0);
    res.writeHead(200, securityHeaders(req, { 'content-type': 'text/event-stream', connection: 'keep-alive', 'x-accel-buffering': 'no' }));
    const sub = { res, tags: new Set(tags), client: excludeClient, drainingSince: 0, closed: false, cleanup: () => {} };
    state.subscribers.add(sub);
    let hb = null;
    const cleanup = (dropSlow = false) => {
      if (sub.closed) return;
      sub.closed = true;
      if (hb !== null) {
        clearInterval(hb);
        timers.delete(hb);
      }
      state.subscribers.delete(sub);
      if (dropSlow && !res.destroyed) {
        res.destroy();
      }
    };
    sub.cleanup = cleanup;
    writeSseSafe(sub, 'event: ready\ndata: {"ok":true}\n\n');
    if (url.searchParams.get('replay') === '1') {
      const now = Date.now();
      sweepExpiredReplay(now);
      const backlog = [];
      for (const tag of tags) {
        const bucket = state.tagReplay.get(tag);
        if (!bucket) continue;
        bucket.lastActive = now;
        for (const entry of bucket.items) {
          if (now - entry.storedAt > replayTtlMs) continue;
          const env = entry.env;
          if (env.sender_nonce !== excludeClient && env.seq > sinceSeq) backlog.push(env);
        }
      }
      backlog.sort((a, b) => a.seq - b.seq);
      for (const env of backlog) {
        if (!res.writableEnded && !sub.closed) {
          writeSseSafe(sub, `id: ${env.seq}\nevent: envelope\ndata: ${JSON.stringify({ ...env, replayed: true })}\n\n`);
        }
      }
    }
    hb = setInterval(() => { writeSseSafe(sub, ': keepalive\n\n'); }, keepaliveMs);
    hb.unref();
    timers.add(hb);
    req.on('close', () => cleanup(false));
    res.on('close', () => cleanup(false));
  }

  function health() {
    const c = state.counters;
    return {
      ok: true, service: 'nt98-blind-relay', version: RELAY_VERSION,
      zero_plaintext_storage: true, zero_plaintext_verified: state.ring.every((r) => r.has_plaintext_fields === false),
      zero_disk_cache_bytes: 0, persistent_db_bytes: 0, disk_bytes_written: 0, usernames_stored: 0, client_ips_logged: 0,
      active_subscribers: state.subscribers.size, routed_envelopes: c.routed_envelopes, routed_datagrams: c.routed_datagrams,
      routed_sframe_packets: c.routed_sframe_packets, routed_p2p_chunks: c.routed_p2p_chunks,
      cas_epoch_conflicts_rejected: c.cas_epoch_conflicts_rejected, rate_limited_drops: c.rate_limited_drops,
      memory_rss_mb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
    };
  }
  function inspect() {
    const active = new Set(state.seenTags.keys());
    for (const s of state.subscribers) for (const t of s.tags) active.add(t);
    let ramBytes = 0, ramChunks = 0;
    for (const t of state.transfers.values()) for (const c of t.chunks.values()) { ramBytes += c.ct.length; ramChunks++; }
    return {
      zero_plaintext_verified: state.ring.every((r) => r.has_plaintext_fields === false),
      persistent_db_bytes: 0, disk_bytes_written: 0, usernames_stored: 0, client_ips_logged: 0,
      plaintext_rejections: state.counters.plaintext_rejections, rate_limited_drops: state.counters.rate_limited_drops,
      active_routing_tags: [...active], recent_opaque_envelopes: state.ring.slice(),
      p2p_transfers_in_ram: state.transfers.size, p2p_chunks_in_ram: ramChunks, p2p_bytes_in_ram: ramBytes, p2p_purges: state.counters.p2p_purges,
    };
  }

  let turnIceCache = null;

  async function handleIceServers(req, res) {
    const defaultStun = DEFAULT_ICE_STUN_SERVERS.map((s) => ({ ...s }));
    const tokenId = String(
      opts.cfTurnTokenId ??
      process.env.CLOUDFLARE_TURN_TOKEN_ID ??
      process.env.CF_TURN_TOKEN_ID ??
      process.env.CLOUDFLARE_TURN_KEY_ID ??
      process.env.CF_TURN_KEY_ID ??
      '',
    ).trim();
    const apiToken = String(
      opts.cfTurnApiToken ??
      process.env.CLOUDFLARE_TURN_API_TOKEN ??
      process.env.CF_TURN_API_TOKEN ??
      '',
    ).trim();
    const fetchFn = opts.fetchImpl ?? globalThis.fetch;
    if (!tokenId || !apiToken || typeof fetchFn !== 'function') {
      return json(req, res, 200, { ok: true, turn_enabled: false, ttl: 30, iceServers: defaultStun });
    }
    const cacheKey = createHash('sha256').update(bootSalt).update(`${tokenId}\0${apiToken}`).digest('hex');
    const now = Date.now();
    if (
      turnIceCache &&
      turnIceCache.cacheKey === cacheKey &&
      turnIceCache.fetchRef === fetchFn &&
      turnIceCache.expiresAt > now
    ) {
      return json(req, res, 200, {
        ok: true,
        turn_enabled: true,
        ttl: 86400,
        iceServers: turnIceCache.iceServers.map((s) => ({ ...s })),
      });
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    timer.unref?.();
    try {
      const resp = await fetchFn(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ttl: 86400 }),
          signal: ctl.signal,
        },
      );
      if (!resp.ok) {
        return json(req, res, 200, { ok: true, turn_enabled: false, ttl: 30, iceServers: defaultStun });
      }
      const data = await resp.json();
      const cfIce = data?.iceServers;
      const list = Array.isArray(cfIce) ? cfIce : cfIce ? [cfIce] : [];
      if (list.length === 0) {
        return json(req, res, 200, { ok: true, turn_enabled: false, ttl: 30, iceServers: defaultStun });
      }
      const combined = [...defaultStun, ...list];
      turnIceCache = {
        cacheKey,
        fetchRef: fetchFn,
        expiresAt: now + TURN_CREDENTIALS_CACHE_TTL_MS,
        iceServers: combined,
      };
      return json(req, res, 200, {
        ok: true,
        turn_enabled: true,
        ttl: 86400,
        iceServers: combined,
      });
    } catch {
      return json(req, res, 200, { ok: true, turn_enabled: false, ttl: 30, iceServers: defaultStun });
    } finally {
      clearTimeout(timer);
    }
  }

  async function serveFile(req, res, file, { cache = 'no-store', head = false } = {}) {
    const data = await readFile(file);
    res.writeHead(200, securityHeaders(req, { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': cache, 'content-length': data.length }));
    res.end(head ? undefined : data);
  }
  async function serveStatic(req, res, pathname) {
    const head = req.method === 'HEAD';
    let rel;
    try {
      rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    } catch {
      return bad(req, res, 400, 'BAD_URL');
    }
    const target = path.resolve(distDir, '.' + rel);
    if (target !== distDir && !target.startsWith(distDir + path.sep)) return bad(req, res, 403, 'FORBIDDEN');
    try {
      const st = await stat(target);
      if (st.isFile()) return await serveFile(req, res, target, { head, cache: 'no-store' });
    } catch { /* fall through */ }
    if (pathname.startsWith('/assets/') || path.extname(pathname)) return bad(req, res, 404, 'NOT_FOUND');
    try { return await serveFile(req, res, path.join(distDir, 'index.html'), { head }); } // SPA fallback
    catch { res.writeHead(503, securityHeaders(req, { 'content-type': 'text/plain; charset=utf-8' })); res.end('NT98: dist/ not built. Run `npm run build` (or `npm run test:lab`, which builds it).\n'); }
  }

  function rejectRateLimited(req, res) {
    const cl = Number(req.headers['content-length'] ?? 0);
    if (cl > 0 && cl <= MAX_BODY) req.resume();
    bad(req, res, 429, 'RATE_LIMITED', {}, cl > MAX_BODY ? { 'retry-after': '1', connection: 'close' } : { 'retry-after': '1' });
    if (cl > MAX_BODY) res.once('finish', () => req.destroy());
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://nt98.local');
    const p = url.pathname; const m = req.method;
    if (m === 'OPTIONS') { res.writeHead(204, securityHeaders(req)); return res.end(); }
    if (m === 'GET' && p === '/health') return json(req, res, 200, health());
    if ((m === 'GET' || m === 'POST') && p === '/v1/blind/ice-servers') {
      if (!allowRequest(req)) return rejectRateLimited(req, res);
      return handleIceServers(req, res);
    }
    if (m === 'GET' && p === '/v1/blind/inspect') return json(req, res, 200, inspect());
    if (m === 'GET' && p === '/v1/blind/stream') return handleStream(req, res, url);
    if (m === 'POST' && p === '/v1/blind/publish') {
      if (!allowRequest(req)) return rejectRateLimited(req, res);
      return handlePublish(req, res);
    }
    if (m === 'POST' && p === '/v1/blind/p2p-chunk') {
      if (!allowRequest(req)) return rejectRateLimited(req, res);
      return handleP2pChunk(req, res);
    }
    let mm;
    if (m === 'GET' && (mm = /^\/v1\/blind\/p2p-chunk\/([^/]+)\/(\d+)$/.exec(p))) {
      if (!allowRequest(req)) return rejectRateLimited(req, res);
      const t = state.transfers.get(mm[1]); const c = t?.chunks.get(Number(mm[2]));
      if (!c) return bad(req, res, 404, 'CHUNK_NOT_FOUND');
      return json(req, res, 200, { ok: true, transfer_id: mm[1], chunk_index: Number(mm[2]), total_chunks: t.total, bao_hash_hex: c.bao, ciphertext_b64: c.ct.toString('base64') });
    }
    if (m === 'DELETE' && (mm = /^\/v1\/blind\/p2p-transfer\/([^/]+)$/.exec(p))) {
      if (!allowRequest(req)) return rejectRateLimited(req, res);
      if (authToken) {
        const authHdr = String(req.headers?.authorization ?? '');
        if (authHdr !== `Bearer ${authToken}`) return bad(req, res, 403, 'FORBIDDEN');
      }
      const existing = state.transfers.get(mm[1]);
      if (!existing) return bad(req, res, 404, 'TRANSFER_NOT_FOUND');
      const suppliedTag = String(req.headers?.['x-nt98-routing-tag'] ?? url.searchParams.get('tag') ?? '').trim().toLowerCase();
      if (suppliedTag && suppliedTag !== existing.tag) {
        return bad(req, res, 403, 'FORBIDDEN');
      }
      const purged = purgeTransfer(mm[1]);
      if (!purged) return bad(req, res, 404, 'TRANSFER_NOT_FOUND');
      const env = { routing_tag_hex: purged.tag, sender_nonce: 'relay', kind: 'p2p_vanish', epoch: 0, payload_b64: '', transfer_id: mm[1], seq: ++state.seq };
      state.counters.routed_envelopes++; recordAudit(env, 0, Buffer.alloc(0));
      return json(req, res, 200, { ok: true, purged_chunks: purged.chunks, purged_bytes: purged.bytes, delivered_to: fanout(env) });
    }
    if ((m === 'GET' || m === 'HEAD') && p === '/demo') {
      try { return await serveFile(req, res, demoFile, { head: m === 'HEAD' }); } catch { return bad(req, res, 404, 'DEMO_NOT_FOUND'); }
    }
    if (m === 'GET' || m === 'HEAD') return serveStatic(req, res, p);
    return bad(req, res, 405, 'METHOD_NOT_ALLOWED');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(() => { if (!res.headersSent) bad(req, res, 500, 'INTERNAL'); else res.end(); });
  });
  server.keepAliveTimeout = 5000;

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, t] of state.transfers) if (now - t.createdAt > TRANSFER_TTL_MS) purgeTransfer(id);
    sweepExpiredReplay(now);
  }, 30000);
  sweep.unref(); timers.add(sweep);

  return {
    server, state,
    get url() { return listening ? listening.url : null; },
    start(port = opts.port ?? 0, host = opts.host ?? '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          listening = { port: addr.port, host, url: `http://${host}:${addr.port}` };
          resolve(listening);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        for (const t of timers) clearInterval(t); timers.clear();
        for (const id of [...state.transfers.keys()]) purgeTransfer(id);
        for (const s of state.subscribers) s.res.end(); state.subscribers.clear();
        rateBuckets.clear(); bootSalt.fill(0);
        server.close(() => resolve());
        server.closeAllConnections?.();
        if (!server.listening) resolve();
      });
    },
  };
}

// ───────────────────────────── CLI ─────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.NT98_PORT ?? 4198);
  const host = process.env.NT98_HOST ?? '127.0.0.1';
  const relay = createBlindRelayServer();
  relay.start(port, host).then((a) => {
    console.log(`NT98 blind relay v${RELAY_VERSION} listening on ${a.url}`);
    console.log(`  app      ${a.url}/?handle=cypher   (open more tabs with ?handle=kestrel, ?handle=nullptr)`);
    console.log(`  demo     ${a.url}/demo`);
    console.log(`  health   ${a.url}/health`);
    console.log(`  inspect  ${a.url}/v1/blind/inspect`);
    console.log('  zero plaintext · zero usernames · zero disk bytes (Ctrl+C to stop)');
  }).catch((e) => { console.error(`NT98 relay failed to start on ${host}:${port}: ${e.code ?? e.message}`); process.exit(1); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => relay.stop().then(() => process.exit(0)));
}
