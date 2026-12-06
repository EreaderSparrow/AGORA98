#!/usr/bin/env node
// NT98 turnkey live test lab.
//   npm run test:lab          interactive: relay on 127.0.0.1:4198 (NT98_PORT/NT98_HOST), self-test, multi-window URLs
//   npm run test:lab -- --smoke   CI: ephemeral port, verifies /, /demo, /health + 2-peer E2EE roundtrip, prints PASS, exits 0
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';
import { runLiveRoundtrip, httpJson } from '../server/nt98-wire-ref.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const smoke = process.argv.includes('--smoke');
const say = (s = '') => console.log(s);
const fail = (msg) => { console.error(`\nFAIL: ${msg}`); process.exit(1); };

function ensureDist() {
  if (existsSync(path.join(ROOT, 'dist', 'index.html'))) return true;
  say('dist/ missing — building the SolidJS app (npm run build)...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (!existsSync(path.join(ROOT, 'node_modules'))) spawnSync(npm, ['install'], { cwd: ROOT, stdio: 'inherit' });
  const r = spawnSync(npm, ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  return r.status === 0 && existsSync(path.join(ROOT, 'dist', 'index.html'));
}

async function check(label, fn) {
  try { const detail = await fn(); say(`  ok   ${label}${detail ? ` — ${detail}` : ''}`); }
  catch (e) { fail(`${label}: ${e.message}`); }
}

const distOk = ensureDist();
if (!distOk) { if (smoke) fail('dist/ could not be built'); say('WARNING: dist/ unavailable; "/" will return 503 but /demo and the relay still work.'); }

const relay = createBlindRelayServer();
let addr;
try { addr = await relay.start(smoke ? 0 : Number(process.env.NT98_PORT ?? 4198), process.env.NT98_HOST ?? '127.0.0.1'); }
catch (e) { fail(e.code === 'EADDRINUSE' ? `port in use — set NT98_PORT to a free port (e.g. NT98_PORT=4199 npm run test:lab)` : e.message); }
const base = addr.url;

say(`NT98 test lab — relay up at ${base}${smoke ? ' (smoke mode, ephemeral port)' : ''}`);
say('Verifying hosting + live E2EE path:');
await check('GET /', async () => { const r = await fetch(`${base}/`); const t = await r.text(); if (r.status !== 200 || !/<html/i.test(t)) throw new Error(`status ${r.status}`); return `${t.length} B html`; });
await check('GET /demo', async () => { const r = await fetch(`${base}/demo`); const t = await r.text(); if (r.status !== 200 || !/NT98/i.test(t)) throw new Error(`status ${r.status}`); return `${t.length} B html`; });
await check('GET /health', async () => { const r = await httpJson('GET', `${base}/health`); if (!r.json?.ok || r.json.zero_disk_cache_bytes !== 0) throw new Error('bad health'); return `zero_disk_cache_bytes=0 rss=${r.json.memory_rss_mb} MB`; });
await check('2-peer E2EE roundtrip (@cypher <-> @kestrel)', async () => {
  const r = await runLiveRoundtrip(base);
  return `typed ${JSON.stringify(r.typed)} · message decrypted · receipt "${r.receipt}" · relay saw 0 plaintext`;
});
await check('GET /v1/blind/inspect', async () => {
  const r = await httpJson('GET', `${base}/v1/blind/inspect`);
  if (!r.json?.zero_plaintext_verified || r.json.persistent_db_bytes !== 0) throw new Error('inspect not clean');
  return `zero_plaintext_verified=true persistent_db_bytes=0 envelopes=${r.json.recent_opaque_envelopes.length}`;
});

if (smoke) {
  await relay.stop();
  say('\nPASS  NT98 test-lab smoke: hosting, SSE relay, E2EE roundtrip, blindness audit');
  process.exit(0);
}

say(`
Open these in SEPARATE browser windows (each ?handle= is a distinct live E2EE identity):
  http://127.0.0.1:${addr.port}/?handle=cypher&secret=nt98-lab
  http://127.0.0.1:${addr.port}/?handle=kestrel&secret=nt98-lab
  ${base}/demo                (self-contained prototype)
Audit the blind relay live:
  ${base}/v1/blind/inspect   (0% plaintext · 0 usernames · 0 disk bytes)
  ${base}/health

Type in one window and watch the other: live "UserA: I hat..." keystrokes incl. backspaces. Ctrl+C to stop.`);

let last = 0;
setInterval(() => {
  const n = relay.state.counters.routed_envelopes;
  if (n !== last) { say(`  [relay] routed=${n} datagrams=${relay.state.counters.routed_datagrams} subscribers=${relay.state.subscribers.size} cas_conflicts=${relay.state.counters.cas_epoch_conflicts_rejected}`); last = n; }
}, 2000).unref?.();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => relay.stop().then(() => process.exit(0)));
await new Promise(() => {}); // keep alive
