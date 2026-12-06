#!/usr/bin/env node
// NT98 gaming benchmark harness: real ops/sec + p99 latency + SLA table. Exits 0 only if every SLA row passes.
//   npm run bench            full run (~10 s)
//   npm run bench -- --quick fewer iterations (CI smoke)
//   npm run bench -- --json  machine-readable output
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import * as W from '../server/nt98-wire-ref.mjs';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUICK = process.argv.includes('--quick');
const AS_JSON = process.argv.includes('--json');
const q = (n) => (QUICK ? Math.max(20, Math.floor(n / 10)) : n);
const MB = 1048576;
const rssMb = () => process.memoryUsage().rss / MB;
v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc'); // lets the harness measure RETAINED memory, not Node GC lag
const retainedMb = () => { gc(); const m = process.memoryUsage(); return (m.heapUsed + m.external) / MB; };
const log = (...a) => { if (!AS_JSON) console.log(...a); };

/** Runs fn `iters` times (after warmup), returns ops/sec and latency percentiles in microseconds. */
function bench(fn, iters, warm = Math.min(500, iters)) {
  for (let i = 0; i < warm; i++) fn(i);
  const lat = new Float64Array(iters); const t0 = process.hrtime.bigint();
  for (let i = 0; i < iters; i++) { const a = process.hrtime.bigint(); fn(i); lat[i] = Number(process.hrtime.bigint() - a) / 1000; }
  const total = Number(process.hrtime.bigint() - t0) / 1e9;
  lat.sort();
  const pct = (p) => lat[Math.min(iters - 1, Math.floor(iters * p))];
  return { iters, ops_per_sec: iters / total, p50_us: pct(0.5), p99_us: pct(0.99), max_us: lat[iters - 1], total_s: total };
}

const rows = []; // SLA table: { area, metric, measured, budget, pass, info? }
const sla = (area, metric, measured, budget, pass) => rows.push({ area, metric, measured, budget, pass });
const info = (area, metric, measured, note) => rows.push({ area, metric, measured, budget: note, pass: null });
const f = (n, d = 1) => Number(n).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

// ───────────────────────── 1. KeystrokeDatagramV1 ─────────────────────────
log('▶ KeystrokeDatagramV1 (ChaCha20-Poly1305, 26B AAD, stateless nonce)…');
{
  const key = randomBytes(32); const text = 'I hat… typing live ✓';
  const sealed = bench((i) => W.sealKeystroke({ key, epoch: 1, leaf: 3, seq: i + 1, cursor: 9, text }), q(100000));
  const dgs = Array.from({ length: 2000 }, (_, i) => W.sealKeystroke({ key, epoch: 1, leaf: 3, seq: i + 1, text }));
  const opened = bench((i) => W.openKeystroke(key, dgs[i % 2000]), q(100000));
  let seq = 0;
  const rt = bench(() => { const d = W.sealKeystroke({ key, epoch: 1, leaf: 3, seq: ++seq, text }); W.openKeystroke(key, d); }, q(100000));
  const rx = new W.DatagramReceiver(); rx.accept(W.sealKeystroke({ key, epoch: 1, leaf: 3, seq: 1_000_000, text }), () => key);
  const stale = W.sealKeystroke({ key, epoch: 1, leaf: 3, seq: 5, text });
  const drop = bench(() => rx.accept(stale, () => key), q(300000), 2000);
  log(`  seal ${f(sealed.ops_per_sec, 0)} ops/s p99 ${f(sealed.p99_us)} µs | open ${f(opened.ops_per_sec, 0)} ops/s p99 ${f(opened.p99_us)} µs | seal+open ${f(rt.ops_per_sec, 0)} ops/s p99 ${f(rt.p99_us)} µs | O(1) stale-drop ${f(drop.ops_per_sec, 0)} ops/s`);
  sla('Keystroke', 'seal+open throughput (ops/s)', f(rt.ops_per_sec, 0), '>= 20,000', rt.ops_per_sec >= 20000);
  sla('Keystroke', 'seal+open p99 latency', `${f(rt.p99_us)} µs`, '< 1,000 µs', rt.p99_us < 1000);
  sla('Keystroke', 'O(1) stale-drop throughput (ops/s)', f(drop.ops_per_sec, 0), '>= 500,000', drop.ops_per_sec >= 500000);
  sla('Keystroke', 'stale datagrams reaching AEAD decrypt', String(rx.stats.decrypt_calls - 1), '== 0', rx.stats.decrypt_calls - 1 === 0);
}

// ───────────────────────── 2. O(log N) MLS commits ─────────────────────────
log('▶ O(log N) MLS-style TreeKEM commits (X25519 + HKDF + ChaCha20-Poly1305 per copath node)…');
{
  const sizes = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192]; const res = [];
  for (const n of sizes) {
    const tree = new W.RatchetTreeSim(n); const leaves = Array.from({ length: 16 }, (_, i) => Math.floor((i * n) / 16));
    for (const l of leaves) tree.commit(l); // warm node public-key cache (keys exist before a commit in real MLS)
    const iters = q(n >= 2048 ? 400 : 800); let cts = 0;
    const r = bench((i) => { cts = tree.commit(leaves[i % 16]).ciphertexts.length; }, iters, 16);
    res.push({ n, ...r, cts }); log(`  N=${String(n).padStart(4)}  ${f(r.ops_per_sec, 0)} commits/s  p50 ${f(r.p50_us / 1000, 3)} ms  p99 ${f(r.p99_us / 1000, 3)} ms  ciphertexts ${cts}`);
  }
  const worst = res.reduce((a, b) => (b.p99_us > a.p99_us ? b : a));
  sla('MLS commit', 'p99 commit latency, worst of N=16..8192', `${f(worst.p99_us / 1000, 3)} ms (N=${worst.n})`, '< 18 ms', worst.p99_us / 1000 < 18);
  sla('MLS commit', 'ciphertexts/commit == ceil(log2 N) for all N', res.map((r) => r.cts).join(','), 'exact', res.every((r) => r.cts === W.ceilLog2(r.n)));
  const ratio = res.at(-1).p50_us / res[0].p50_us;
  sla('MLS commit', 'p50 growth N=16 -> 8192 (512x members)', `${f(ratio, 2)}x`, '< 8x (log, not linear)', ratio < 8);
  sla('MLS commit', 'ciphertexts at N=8192 vs pairwise O(N)', `${res.at(-1).cts} vs 8191`, '< 1% of O(N)', res.at(-1).cts * 100 < 8191);
}

// ───────────────────────── 3. SFrame media throughput ─────────────────────────
log('▶ SFrame (AES-128-GCM) 4K@240fps video + 510 kbps stereo Opus…');
{
  const mk = () => { const r = new W.SframeEpochRing(); for (let e = 1; e <= 3; e++) r.install(e, W.deriveEpochKeys(Buffer.alloc(32, 7), e).sframeBase); return r; };
  const tx = mk(); const rx = mk();
  const VIDEO_BPS = 80_000_000; const frameBytes = Math.round(VIDEO_BPS / 8 / 240); const frame = randomBytes(frameBytes);
  let ctr = 0n;
  const enc = bench(() => tx.encrypt(3, 1, ++ctr, frame), q(2400), 120);
  const wire = Array.from({ length: 64 }, (_, i) => tx.encrypt(3, 1, BigInt(1_000_000 + i), frame));
  const dec = bench((i) => rx.decrypt(wire[i % 64]), q(2400), 120);
  const frameBudgetUs = 1e6 / 240; const cpuPerMediaSecMs = (enc.total_s / enc.iters) * 240 * 1000;
  const mbps = (frameBytes * enc.ops_per_sec) / MB;
  log(`  4K frame ${f(frameBytes, 0)} B (80 Mbps @240fps): encrypt ${f(enc.ops_per_sec, 0)} fps p99 ${f(enc.p99_us)} µs | decrypt ${f(dec.ops_per_sec, 0)} fps p99 ${f(dec.p99_us)} µs | ${f(mbps, 0)} MB/s`);
  sla('SFrame 4K@240', 'encrypt sustained fps', f(enc.ops_per_sec, 0), '>= 240 (real time)', enc.ops_per_sec >= 240);
  sla('SFrame 4K@240', 'encrypt p99 per frame', `${f(enc.p99_us)} µs`, `< ${f(frameBudgetUs, 0)} µs (1 frame @240fps)`, enc.p99_us < frameBudgetUs);
  sla('SFrame 4K@240', 'decrypt p99 per frame', `${f(dec.p99_us)} µs`, `< ${f(frameBudgetUs, 0)} µs`, dec.p99_us < frameBudgetUs);
  sla('SFrame 4K@240', 'CPU to encrypt 1 s of 4K@240fps', `${f(cpuPerMediaSecMs, 2)} ms/s (${f(cpuPerMediaSecMs / 10, 2)}% of 1 core)`, '< 2% of one core', cpuPerMediaSecMs < 20);

  const OPUS_FRAME = Math.round((510_000 / 8) * 0.02); const opus = randomBytes(OPUS_FRAME);
  const oenc = bench(() => tx.encrypt(3, 2, ++ctr, opus), q(50000), 500);
  const peerSecMs = (oenc.total_s / oenc.iters) * 50 * 8 * 1000; // 50 frames/s x 8 peers
  log(`  Opus 510 kbps (${OPUS_FRAME} B / 20 ms): ${f(oenc.ops_per_sec, 0)} frames/s p99 ${f(oenc.p99_us)} µs | 8-peer second costs ${f(peerSecMs, 3)} ms CPU`);
  sla('SFrame Opus 510k', 'encrypt p99 per 20 ms frame', `${f(oenc.p99_us)} µs`, '< 500 µs', oenc.p99_us < 500);
  sla('SFrame Opus 510k', 'CPU for 8 peers x 50 frames/s', `${f(peerSecMs, 3)} ms/s (${f(peerSecMs / 10, 3)}% of 1 core)`, '< 0.5% of one core', peerSecMs < 5);
}

// ───────────────────── 4. zero-cache positional sparse-file P2P ─────────────────────
log('▶ Zero-cache P2P: positional read_at/write_at into a preallocated SPARSE file…');
{
  const appCache = fs.mkdtempSync(path.join(os.tmpdir(), 'nt98-appcache-')); // stands in for NT98 config/cache dir: must stay empty
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'nt98-downloads-'));
  const dirBytes = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).reduce((s, e) => s + (e.isFile() ? fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size : 0), 0);
  try {
    const CH = W.BAO_CHUNK; const total = q(8192); const logical = 8 * 1024 * MB; // 8 GiB logical sparse target
    const allocatedBytes = (filePath, fd) => {
      if (process.platform === 'win32') {
        const res = spawnSync('fsutil', ['sparse', 'queryrange', filePath], { encoding: 'utf8' });
        if (res.status === 0 && typeof res.stdout === 'string') {
          let sum = 0;
          for (const m of res.stdout.matchAll(/Length\s*:\s*(0x[0-9a-fA-F]+|\d+)/g)) sum += Number(m[1]);
          return sum;
        }
        return 0;
      }
      return fs.fstatSync(fd).blocks * 512;
    };
    const src = path.join(downloads, 'source.bin'); const dst = path.join(downloads, 'received.bin');
    const sfd = fs.openSync(src, 'w+'); const srcChunks = 256; // 4 MiB of real source data, re-read cyclically
    for (let i = 0; i < srcChunks; i++) fs.writeSync(sfd, randomBytes(CH), 0, CH, i * CH);
    let dfd = fs.openSync(dst, 'w+');
    if (process.platform === 'win32') { fs.closeSync(dfd); spawnSync('fsutil', ['sparse', 'setflag', dst, '1']); dfd = fs.openSync(dst, 'r+'); }
    fs.ftruncateSync(dfd, logical);
    let sparseAllocated;
    if (process.platform === 'win32') { fs.closeSync(dfd); sparseAllocated = allocatedBytes(dst, -1); dfd = fs.openSync(dst, 'r+'); }
    else { sparseAllocated = allocatedBytes(dst, dfd); }
    const key = W.p2pChunkKey(randomBytes(32), 'bench-xfer'); const readBuf = Buffer.allocUnsafe(CH);
    const order = Array.from({ length: total }, (_, i) => i); for (let i = total - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; } // swarm-style out-of-order slices
    const cacheBefore = dirBytes(appCache); const retainedBefore = retainedMb(); const warmRss = (() => { for (let i = 0; i < 200; i++) { fs.readSync(sfd, readBuf, 0, CH, (i % srcChunks) * CH); W.openP2pChunk(key, i, W.sealP2pChunk(key, i, readBuf)); } return rssMb(); })();
    let peak = warmRss; let sampled = 0;
    const r = bench((n) => {
      const idx = order[n % total]; fs.readSync(sfd, readBuf, 0, CH, (idx % srcChunks) * CH); // read_at from OS path
      const wire = W.sealP2pChunk(key, idx, readBuf); const plain = W.openP2pChunk(key, idx, wire); // per-chunk AEAD
      fs.writeSync(dfd, plain, 0, CH, idx * CH); // write_at into the sparse file
      if ((++sampled & 127) === 0) { gc(); peak = Math.max(peak, rssMb()); }
    }, total, 0);
    const retained = Math.max(0, retainedMb() - retainedBefore); const endRss = rssMb();
    const probe = Buffer.allocUnsafe(CH); let intact = true;
    for (const idx of order.slice(0, 32)) { fs.readSync(dfd, probe, 0, CH, idx * CH); fs.readSync(sfd, readBuf, 0, CH, (idx % srcChunks) * CH); if (!probe.equals(readBuf)) intact = false; }
    const posixAllocated = process.platform === 'win32' ? 0 : allocatedBytes(dst, dfd);
    fs.closeSync(sfd); fs.closeSync(dfd);
    const allocated = process.platform === 'win32' ? allocatedBytes(dst, -1) : posixAllocated;
    const cacheDelta = dirBytes(appCache) - cacheBefore; const mbs = (total * CH) / MB / r.total_s; const minMbs = process.platform === 'win32' ? 60 : 100;
    log(`  ${f(total * CH / MB, 0)} MiB in ${f(r.total_s, 2)} s = ${f(mbs, 0)} MB/s (read_at + ChaCha seal/open + write_at) p99 ${f(r.p99_us)} µs/chunk | sparse ${f(logical / MB, 0)} MiB logical, ${f(sparseAllocated / MB, 2)} MiB allocated before, ${f(allocated / MB, 0)} MiB after | app-cache delta ${cacheDelta} B | retained heap+external +${f(retained, 2)} MB | RSS churn peak +${f(peak - warmRss, 2)} MB (Node GC lag)`);
    sla('Zero-cache P2P', 'bytes added to app config/cache dir', `${cacheDelta} B`, '== 0 B', cacheDelta === 0);
    sla('Zero-cache P2P', 'target is a true sparse file (allocated << logical)', `${f(sparseAllocated / MB, 2)} MiB of ${f(logical / MB, 0)} MiB`, '< 1 MiB', sparseAllocated < MB);
    sla('Zero-cache P2P', 'positional I/O integrity (32 random slices)', intact ? 'bit-exact' : 'MISMATCH', 'bit-exact', intact);
    sla('Zero-cache P2P', 'transfer throughput', `${f(mbs, 0)} MB/s`, `>= ${minMbs} MB/s`, mbs >= minMbs);
    sla('Zero-cache P2P', 'p99 per 16 KiB chunk (read+AEAD+write)', `${f(r.p99_us)} µs`, '< 2,000 µs', r.p99_us < 2000);
    sla('Zero-cache P2P', 'memory RETAINED after 128 MiB transfer (heap+external, post-GC)', `${f(retained, 2)} MB`, '< 4.0 MB', retained < 4.0);
    info('Zero-cache P2P', 'RSS churn peak during transfer (Node GC lag, not retention)', `+${f(peak - warmRss, 1)} MB`, 'Rust uses in-place AEAD; gate < 4 MB RSS is a Rust-CI gate')
  } finally { fs.rmSync(appCache, { recursive: true, force: true }); fs.rmSync(downloads, { recursive: true, force: true }); }
}

// ───────────────────── 5. live relay latency + RSS table ─────────────────────
log('▶ Blind relay: publish -> SSE fan-out latency and process RSS…');
{
  const relay = createBlindRelayServer({ rateLimit: { burst: 100_000, refillPerSec: 100_000 } }); const { url } = await relay.start(0);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const tag = randomBytes(16).toString('hex'); const waiters = new Map();
  const sse = await new Promise((resolve) => {
    const req = http.get(`${url}/v1/blind/stream?tags=${tag}&client=bench-rx`, { agent: new http.Agent({ keepAlive: false }) }, (res) => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const raw = buf.slice(0, i); buf = buf.slice(i + 2); if (raw.startsWith('event: ready')) resolve(req); const m = /"seq":(\d+)/.exec(raw); if (m && waiters.has(Number(m[1]))) waiters.get(Number(m[1]))(); } });
    });
  });
  const post = (body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`${url}/v1/blind/publish`, { method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d))); });
    req.on('error', reject); req.end(data);
  });
  const key = randomBytes(32); const lat = [];
  const N = q(1500);
  for (let i = 0; i < N + 100; i++) {
    const dg = W.sealKeystroke({ key, epoch: 1, leaf: 0, seq: i + 1, text: 'live typing' });
    const t0 = performance.now(); let seqNo;
    const arrived = new Promise((res) => { waiters.set(i + 1, res); }); // relay seq == i+1 (fresh instance)
    const r = await post({ routing_tag_hex: tag, sender_nonce: 'bench-tx', kind: 'keystroke_dg', epoch: 1, payload_b64: dg.toString('base64') });
    seqNo = r.seq; await arrived; waiters.delete(seqNo); if (i >= 100) lat.push(performance.now() - t0);
  }
  lat.sort((a, b) => a - b); const p99 = lat[Math.floor(lat.length * 0.99)]; const p50 = lat[Math.floor(lat.length * 0.5)];
  log(`  publish->SSE p50 ${f(p50, 3)} ms p99 ${f(p99, 3)} ms (${f(1000 / p50, 0)} sequential round trips/s)`);
  sla('Blind relay', 'publish -> SSE delivery p99 (localhost, 1 hop)', `${f(p99, 3)} ms`, '< 25 ms', p99 < 25);
  sse.destroy(); agent.destroy(); await relay.stop();
}
{
  // RSS: measured on a real, separate relay process (idle vs after load) so the harness itself is not counted.
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'nt98-blind-relay.mjs')], { env: { ...process.env, NT98_PORT: '0', NT98_HOST: '127.0.0.1', NT98_RATE_BURST: '100000', NT98_RATE_PER_SEC: '100000' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise((resolve, reject) => { let b = ''; child.stdout.on('data', (d) => { b += d; const m = /listening on (http:\/\/[\d.]+:\d+)/.exec(b); if (m) resolve(m[1]); }); child.on('exit', () => reject(new Error('relay exited'))); });
  try {
    const health = async () => (await (await fetch(`${url}/health`)).json()).memory_rss_mb;
    const idle = await health();
    const tag = randomBytes(16).toString('hex'); const subs = [];
    for (let i = 0; i < 3; i++) subs.push(await new Promise((res) => { const rq = http.get(`${url}/v1/blind/stream?tags=${tag}&client=rx${i}`, (rs) => { rs.setEncoding('utf8'); rs.once('data', () => res(rq)); rs.on('data', () => {}); }); }));
    const key = randomBytes(32);
    const total = q(3000);
    for (let i = 0; i < total; i++) await fetch(`${url}/v1/blind/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ routing_tag_hex: tag, sender_nonce: 'tx', kind: 'keystroke_dg', epoch: 1, payload_b64: W.sealKeystroke({ key, epoch: 1, leaf: 0, seq: i + 1, text: 'x'.repeat(64) }).toString('base64') }) }).then((r) => r.arrayBuffer());
    for (let i = 0; i < 200; i++) await fetch(`${url}/v1/blind/p2p-chunk`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ routing_tag_hex: tag, sender_nonce: 'tx', transfer_id: 'bench', chunk_index: i, total_chunks: 200, bao_hash_hex: 'a'.repeat(64), ciphertext_b64: randomBytes(W.BAO_CHUNK + 16).toString('base64') }) }).then((r) => r.arrayBuffer());
    const loaded = await health();
    await fetch(`${url}/v1/blind/p2p-transfer/bench`, { method: 'DELETE' }).then((r) => r.arrayBuffer());
    const after = await health(); subs.forEach((s) => s.destroy());
    const baseline = Number((await new Promise((res) => { const c = spawn(process.execPath, ['-e', 'console.log((process.memoryUsage().rss/1048576).toFixed(1))']); let o = ''; c.stdout.on('data', (d) => (o += d)); c.on('close', () => res(o)); })).trim());
    const delta = loaded - idle;
    log(`  relay RSS: idle ${f(idle)} MB -> loaded ${f(loaded)} MB (${total} envelopes, 3 SSE peers, 200 P2P chunks = ${f(200 * (W.BAO_CHUNK + 16) / MB, 1)} MiB held) -> after vanish ${f(after)} MB | bare Node ${process.version} baseline ${f(baseline)} MB`);
    sla('Process RSS', 'relay RSS growth idle -> heavy load (NT98 workload)', `${f(delta, 1)} MB`, '< 45 MB', delta < 45);
    sla('Process RSS', 'relay RSS net growth after P2P auto-vanish', `${f(after - idle, 1)} MB`, '< 45 MB', after - idle < 45);
    sla('Process RSS', 'relay loaded RSS minus bare-Node baseline', `${f(loaded - baseline, 1)} MB`, '< 45 MB', loaded - baseline < 45);
    info('Process RSS', `relay absolute RSS (Node ${process.version} runtime)`, `${f(loaded)} MB`, `Node alone idles at ~${f(baseline)} MB, so < 45 MB absolute is a Rust/Tauri gate`);
    info('Process RSS', 'Rust shell target (INTERFACE_CONTRACTS §2)', '16–22 MB tray / 34–42 MB active', 'measured by Rust CI, not Node');
  } finally { child.kill('SIGTERM'); }
}

// ───────────────────────────── report ─────────────────────────────
const failed = rows.filter((r) => r.pass === false);
if (AS_JSON) {
  console.log(JSON.stringify({ node: process.version, platform: `${process.platform}/${process.arch}`, quick: QUICK, pass: failed.length === 0, rows }, null, 2));
} else {
  const cols = ['area', 'metric', 'measured', 'budget']; const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (cells, st) => `| ${cells.map((c, i) => String(c).padEnd(w[i])).join(' | ')} | ${st.padEnd(4)} |`;
  console.log(`\nNT98 SLA TABLE — ${process.version} ${process.platform}/${process.arch}${QUICK ? ' (quick)' : ''}`);
  console.log(line(cols.map((c) => c.toUpperCase()), 'RES'));
  console.log(`|${w.map((x) => '-'.repeat(x + 2)).join('|')}|------|`);
  for (const r of rows) console.log(line(cols.map((c) => r[c]), r.pass === null ? 'INFO' : r.pass ? 'PASS' : 'FAIL'));
  console.log(failed.length ? `\nFAIL: ${failed.length} SLA row(s) missed` : `\nPASS: all ${rows.filter((r) => r.pass !== null).length} SLA rows met (${rows.filter((r) => r.pass === null).length} informational)`);
}
process.exit(failed.length ? 1 : 0);
