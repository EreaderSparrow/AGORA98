# NT98 — Live Testing Guide

Everything here runs with **Node 20+ and zero extra npm dependencies** (`node:test`, `node:http`, `node:crypto`, `node:fs`).
On macOS with Homebrew: `export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"`.

| You want to… | Run | Takes |
| :--- | :--- | :--- |
| Try NT98 live in several windows | `npm run test:lab` | until Ctrl+C |
| CI-check that hosting + relay + E2EE work | `npm run test:lab -- --smoke` | ~1 s |
| Run every automated test | `npm test` | ~2 s |
| Only crypto/wire + non-iOS/UI audits | `npm run test:security` | <1 s |
| Only the live relay E2E | `npm run test:e2e` | <1 s |
| Gaming benchmarks + SLA table | `npm run bench` (`-- --quick`, `-- --json`) | ~10 s |
| Just the relay | `npm run relay` | until Ctrl+C |

---

## 1. Interactive live test lab (multi-window)

```bash
npm install          # first time only
npm run test:lab
```

The lab will:

1. build `dist/` (`npm run build`) if it is missing,
2. start the **Blind Relay** on `http://127.0.0.1:4198` (override with `NT98_PORT` / `NT98_HOST`),
3. run a live self-test (2 real peers, real SSE + WebCrypto, keystrokes + backspaces, committed message, `✓` receipt, blindness audit) and print `ok` per step,
4. print the URLs below and stay up, logging relay counters whenever traffic flows.

### Open these in separate browser windows (side by side)

| Window | URL | Identity |
| :--- | :--- | :--- |
| 1 | `http://127.0.0.1:4198/?handle=cypher` | `@cypher` |
| 2 | `http://127.0.0.1:4198/?handle=kestrel` | `@kestrel` |
| 3 (optional) | `http://127.0.0.1:4198/?handle=nullptr` | `@nullptr` |
| Prototype | `http://127.0.0.1:4198/demo` | standalone simulator |
| Audit | `http://127.0.0.1:4198/v1/blind/inspect` | what the relay can see |
| Health | `http://127.0.0.1:4198/health` | counters / RSS |

Each `?handle=` is a distinct live E2EE identity. On localhost they share one demo group secret and learn the relay routing tag from the epoch, exactly like the automated clients in `server/nt98-wire-ref.mjs`.

### What to try (and what you should see)

1. **Live keystrokes** — type in window 1. Window 2 shows `cypher: I hat...` in the 19 px glowing live deck, updating on **every character and every backspace** (unreliable/unordered datagrams, no head-of-line blocking).
2. **Commit** — press `Enter`. The live line clears (`FLAG_COMMIT_CLEAR`) and the message lands in the 13 px historic log as `[HH:MM:SS] <@cypher> …`.
3. **Single ✓** — once window 2 has the message **visible** (tab foregrounded, ≥ 85 % in the scrollport), window 1 shows exactly `✓ HH:MM:SS`. Hide/minimize window 2 or scroll the message away: **no receipt is emitted**. There is never a "sending", "sent" or `✓✓`.
4. **Epoch rotation (CAS)** — trigger *Crypto → Rotate MLS epoch* in two windows at once. Exactly one commit wins; the other gets `409 CAS_EPOCH_CONFLICT` and converges on the winner. Routing tags rotate per epoch.
5. **Zero-cache P2P** — start a seed, then abort it: the transfer widget disappears instantly and `/v1/blind/inspect` shows `p2p_chunks_in_ram: 0`.
6. **Blindness** — keep `/v1/blind/inspect` open while chatting. It lists only opaque rows (`kind`, `epoch`, `byte_len`, a 16-hex SHA-256 prefix) and always reports `zero_plaintext_verified: true`, `persistent_db_bytes: 0`, `usernames_stored: 0`, `disk_bytes_written: 0`. Search it for your handle or message text: it is never there.

> If a window cannot reach the relay it falls back to its built-in protocol simulator; the `Relay` indicator in the status bar tells you which mode it is in.

### Terminal-only peers (no browser needed)

```bash
node --input-type=module -e "
import { Nt98LiveClient } from './server/nt98-wire-ref.mjs';
import { randomBytes } from 'node:crypto';
const a = await new Nt98LiveClient({ baseUrl:'http://127.0.0.1:4198', handle:'cypher',  leaf:0, groupRoot:Buffer.alloc(32,1) }).connect();
const b = await new Nt98LiveClient({ baseUrl:'http://127.0.0.1:4198', handle:'kestrel', leaf:1, groupRoot:Buffer.alloc(32,1) }).connect();
b.on('keystroke', k => console.log('kestrel sees live:', JSON.stringify(k.text), k.backspace ? '(backspace)' : ''));
for (const t of ['I h','I ha','I hat']) await a.sendKeystroke(t);
await a.sendKeystroke('I ha', { backspace:true });
setTimeout(() => process.exit(0), 300);
"
```

Raw HTTP, using curl:

```bash
curl -N 'http://127.0.0.1:4198/v1/blind/stream?tags=00112233445566778899aabbccddeeff&client=me'   # SSE
curl -s -X POST http://127.0.0.1:4198/v1/blind/publish -H 'content-type: application/json' \
  -d '{"routing_tag_hex":"00112233445566778899aabbccddeeff","sender_nonce":"x","kind":"mls_app_msg","epoch":1,"payload_b64":"AAAA"}'
curl -s -X POST http://127.0.0.1:4198/v1/blind/publish -H 'content-type: application/json' \
  -d '{"routing_tag_hex":"00112233445566778899aabbccddeeff","sender_nonce":"x","kind":"mls_app_msg","epoch":1,"payload_b64":"AAAA","username":"cypher"}'   # -> 400 PLAINTEXT_FIELD_REJECTED
```

## 2. CI smoke

```bash
npm run test:lab -- --smoke
```

Boots the relay on an ephemeral port, verifies `GET /`, `GET /demo`, `GET /health`, runs a 2-peer E2EE roundtrip and the blindness audit, prints `PASS …` and exits `0` (non-zero with a `FAIL:` reason otherwise).

## 3. Automated suites (`npm test`)

| File | What it proves |
| :--- | :--- |
| `tests/crypto-and-wire.test.mjs` | Real `KeystrokeDatagramV1`: byte-exact 26 B AAD header, ChaCha20-Poly1305 AEAD, stateless 12 B `leaf‖seq` nonce, tamper of **any** header byte rejected, `seq <= watermark` dropped in O(1) *before* decrypt, 15 % loss/reorder; RFC 9420 tree math up to 4,096 leaves (12 ciphertexts per commit, not 4,095); `nt98_acl_tree` RBAC `PermissionDenied` for unauthorized kick/escalation (incl. 2,000-case property test); SFrame `[E, E-1, E-2]` ring with live rotation and eviction of E-3; `ViewportRenderReceiptV1` 3-predicate truth table (`IntersectionObserver ≥ 0.85`, `!tray_suspended`, visible, decrypted) and `✓ HH:MM:SS` badge; Bao-style verify-before-use rejecting corrupted/mis-indexed chunks + per-chunk AEAD. |
| `tests/live-e2e-relay.test.mjs` | Real `createBlindRelayServer()` on port `0` with 3 SSE + WebCrypto clients: (a) live keystroke deltas + backspaces, replay/out-of-order drops; (b) CAS `409` concurrent `mls_commit` resolution + routing-tag rotation; (c) `400` for every forbidden plaintext key (`plaintext`, `message`, `username`, `handle`, `live_text`; nested, any case); (d) committed message + single-`✓` receipt; (e) multi-chunk zero-cache P2P (bounded 32-chunk RAM window) + instant auto-vanish purge; (f) `/v1/blind/inspect` = 0 % plaintext / 0 usernames / 0 disk bytes (plus a static proof the relay has no filesystem write calls). Also covers SPA fallback, `/demo`, CORS and path-traversal blocking. |
| `tests/non-ios-and-spec.test.mjs` | `compile_error!` iOS guards, negative-only iOS `cfg` usage, zero iOS/Xcode files or Tauri/Cargo targets, non-iOS `package.json "os"`, zero npm deps in tooling, CSS `border-radius: 0px !important`, zero `backdrop-filter`/blur, zero `✓✓`. |

Run one file: `node --test tests/live-e2e-relay.test.mjs`. Filter by name: `node --test --test-name-pattern="CAS" tests/*.test.mjs`.

## 4. Benchmarks and the SLA table

```bash
npm run bench            # full
npm run bench -- --quick # ~10x fewer iterations (CI smoke)
npm run bench -- --json  # machine-readable rows
```

Measures real ops/sec and p99 latency for: `KeystrokeDatagramV1` seal/open and the O(1) stale drop; TreeKEM-style commits for 16…8192 leaves (budget `< 18 ms` p99); SFrame AES-128-GCM for 4K@240 fps video (80 Mbps) and 8×510 kbps Opus; positional `read_at`/`write_at` P2P into an 8 GiB **sparse** file (app cache delta must be `0 B`, memory retained after transfer `< 4 MB`); relay publish→SSE p99; and relay process RSS. Exit code `0` only if every SLA row passes.

> **RSS honesty note.** Node 25 itself idles at ≈ 45–55 MB RSS on this host, so the absolute `< 45 MB` gate (`~16–22 MB` tray, `~34–42 MB` active) can only be measured on the **Rust/Tauri** binary. The Node benchmark therefore gates the *NT98 workload's* RSS growth (idle → 3,000 envelopes + 3 SSE peers + 200 P2P chunks, and after auto-vanish) and prints the absolute relay RSS as `INFO`.
> The Bao-style verified streaming tree in the JS reference uses SHA-256 (Node has no BLAKE3); the Rust `iroh-blobs` path uses BLAKE3 Bao with the same verify-before-use rule.

## 5. Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| `port in use` | `NT98_PORT=4199 npm run test:lab` |
| `GET /` returns 503 | `dist/` is not built: `npm run build` (the lab does this automatically) |
| Another machine / Android emulator cannot connect | `NT98_HOST=0.0.0.0 npm run relay`; emulator host alias is `10.0.2.2` |
| Tests hang | A stale relay on the same port? Tests always use port `0`, so check for leftover `node` processes |
| Windows PowerShell env vars | `$env:NT98_PORT=4199; npm run test:lab` |
