# NT98 — Live Testing Guide

Everything here runs with **Node 20+ and zero extra npm dependencies** (`node:test`, `node:http`, `node:crypto`, `node:fs`).
On macOS with Homebrew: `export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"`.

| You want to… | Run | Takes |
| :--- | :--- | :--- |
| Verify the live 24/7 Cloudflare Edge Blind Relay over HTTPS | `node scripts/verify-live-cloud-relay.mjs` | ~1.5 s |
| Try NT98 live in several localhost windows | `npm run test:lab` | until Ctrl+C |
| CI-check that hosting + relay + E2EE work | `npm run test:lab -- --smoke` | ~1 s |
| Run every automated test (all 9 suites, 122 tests) | `npm test` | ~1 s |
| Only crypto/wire + non-iOS/UI audits | `npm run test:security` | <1 s |
| Only the live relay E2E | `npm run test:e2e` | <1 s |
| Gaming benchmarks + 24-gate SLA table | `npm run bench` (`-- --quick`, `-- --json`) | ~10 s |
| Just the local relay | `npm run relay` | until Ctrl+C |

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
| 1 | `http://127.0.0.1:4198/?handle=cypher&secret=nt98-lab` | `@cypher` |
| 2 | `http://127.0.0.1:4198/?handle=kestrel&secret=nt98-lab` | `@kestrel` |
| 3 (optional) | `http://127.0.0.1:4198/?handle=nullptr&secret=nt98-lab` | `@nullptr` |
| Prototype | `http://127.0.0.1:4198/demo` | standalone simulator |
| Audit | `http://127.0.0.1:4198/v1/blind/inspect` | what the relay can see |
| Health | `http://127.0.0.1:4198/health` | counters / RSS |

Each `?handle=` is a distinct live E2EE identity. In `test:lab`, explicit `?secret=nt98-lab` places local browser tabs into the same demo room; in normal desktop/Android/cloud launches (without `?secret=`), every workspace generates an isolated **256-bit CSPRNG key** shared via `[NETWORK / INVITE]` (`agora98://join?r=...&w=...&n=...#k=<43char-b64url>`), where `#k=` remains strictly in the URL fragment and never leaves the client over HTTP.

### What to try (and what you should see)

1. **Live keystrokes** — type in window 1. Window 2 shows `cypher: I hat...` in the 19 px glowing live deck, updating on **every character and every backspace** (unreliable/unordered datagrams, no head-of-line blocking).
2. **Commit** — press `Enter`. The live line clears (`FLAG_COMMIT_CLEAR`) and the message lands in the 13 px historic log as `[HH:MM:SS] <@cypher> …`.
3. **Single ✓** — once window 2 has the message **visible** (tab foregrounded, ≥ 85 % in the scrollport), window 1 shows `[HH:MM:SS]` strictly on the left and a single clean phosphor-green `✓` on the right (hovering `✓` lists `Seen by @handle at HH:MM:SS`). Hide/minimize window 2 or scroll the message away: **no receipt is emitted**. There is never a duplicate right-hand timestamp, "sending", "sent" or `✓✓`.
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

## 3. Automated suites (`npm test`) & Live Cloud Verification

```bash
node scripts/verify-live-cloud-relay.mjs
```
Connects 2 real WebCrypto SSE clients over the public internet to **`https://relay.agora98.workers.dev`** using a fresh 256-bit CSPRNG `agora98://join` invite, verifies live `KeystrokeDatagramV1` typing + backspacing, `mls_app_msg`, single-`✓` `ViewportRenderReceiptV1`, encrypted `webrtc_signal`, P2P chunk upload + Bao verification + instant `DELETE` vanish, and confirms `zero_plaintext_verified: true`, `persistent_db_bytes: 0`, and `client_ips_logged: 0`.

| File | What it proves |
| :--- | :--- |
| `tests/cloudflare-worker-relay.test.mjs` | Direct Node 25 execution of `deploy/cloudflare-worker/src/index.mjs` (`Agora98BlindRelayDO` + `default.fetch`) with a poison-storage mock proving `0` SQLite/KV calls, `/health`, `/v1/blind/inspect` (`persistent_db_bytes: 0`, `client_ips_logged: 0`), SSE fanout + `: keepalive`, `webrtc_signal` routing, `400 PLAINTEXT_FIELD_REJECTED`, `409 CAS_EPOCH_CONFLICT`, `413 PAYLOAD_TOO_LARGE` (`>64 KiB`), `429 RATE_LIMITED`, and `/v1/blind/p2p-chunk` + instant delete purge. |
| `tests/public-relay-security.test.mjs` | Verifies 256-bit CSPRNG workspace secret generation (never `'nt98-lab'` unless `?secret=` is passed), `encodeAgoraInviteUri`/`parseAgoraInviteUri` fragment isolation & 32-byte roundtrip, encrypted `webrtc_signal` SDP/ICE blindness (`0` leaked candidate IPs or SDP lines), and Node relay `429`/`413`/SSE `: keepalive`/Tauri CORS/`client_ips_logged: 0` hardening. |
| `tests/crypto-and-wire.test.mjs` | Real `KeystrokeDatagramV1`: byte-exact 26 B AAD header, ChaCha20-Poly1305 AEAD, stateless 12 B `leaf‖seq` nonce, tamper of **any** header byte rejected, `seq <= watermark` dropped in O(1) *before* decrypt, 15 % loss/reorder; RFC 9420 tree math up to 4,096 leaves (12 ciphertexts per commit, not 4,095); `nt98_acl_tree` RBAC `PermissionDenied` for unauthorized kick/escalation (incl. 2,000-case property test); SFrame `[E, E-1, E-2]` ring with live rotation and eviction of E-3; `ViewportRenderReceiptV1` 3-predicate truth table (`IntersectionObserver ≥ 0.85`, `!tray_suspended`, visible, decrypted) and `✓ HH:MM:SS` badge; Bao-style verify-before-use rejecting corrupted/mis-indexed chunks + per-chunk AEAD. |
| `tests/live-e2e-relay.test.mjs` | Real `createBlindRelayServer()` on port `0` with 3 SSE + WebCrypto clients: (a) live keystroke deltas + backspaces, replay/out-of-order drops; (b) CAS `409` concurrent `mls_commit` resolution + routing-tag rotation; (c) `400` for every forbidden plaintext key (`plaintext`, `message`, `username`, `handle`, `live_text`; nested, any case); (d) committed message + single-`✓` receipt; (e) multi-chunk zero-cache P2P (bounded 32-chunk RAM window) + instant auto-vanish purge; (f) `/v1/blind/inspect` = 0 % plaintext / 0 usernames / 0 disk bytes (plus a static proof the relay has no filesystem write calls). Also covers SPA fallback, `/demo`, CORS and path-traversal blocking. |
| `tests/live-solid-relay-interop.test.mjs` | Cross-stack wire parity between `src/bridge/liveRelayClient.ts`, `src/bridge/liveMediaWebAudio.ts`, `server/nt98-wire-ref.mjs`, `server/nt98-blind-relay.mjs`, and compiled `dist/` assets. |
| `tests/non-ios-and-spec.test.mjs` | `compile_error!` iOS guards, negative-only iOS `cfg` usage, zero iOS/Xcode files or Tauri/Cargo targets, non-iOS `package.json "os"`, zero npm deps in tooling, CSS `border-radius: 0px !important`, zero `backdrop-filter`/blur, zero `✓✓`. |
| `tests/phase8-ux-updater-devices.test.mjs` | Verifies `v0.5.0` version parity across TS/JSON/Cargo/Android, `autoUpdater.ts` semver comparison + OS installer detection + `SHA256SUMS.txt` parsing + mocked `checkAppUpdate('0.2.0')`, `deviceManager.ts` headless enumeration + `0..200%` gain clamping + `demoBotEnabled: false` default, and Phase-8 UX guarantees (interactive dropdown `MenuBar` incl. `View`, universal `[data-tip]` `Win98Tooltip`, 7-tab `SettingsModal`, 1-click `GettingStartedModal`, `ProfileSetupModal`, and no `"Quick Roster"` clutter in `TitleBar`). |
| `tests/phase9-webrtc-history-docking.test.mjs` | Verifies macOS TCC `Info.plist` & `Entitlements.plist` + `tauri.conf.json` wiring, `mungeOpusSdp` 48kHz stereo 256kbps Opus SDP injection, AES-256-GCM encrypted local chat history roundtrip/tamper/ephemeral stripping, live 2-client (`@macbook` & `@winpc`) `ws-ctrl:<workspaceId>` sync (`presence_*`, `channel_crud`, deduplicated 50-msg `history_sync`) with `0%` plaintext leaked in `/v1/blind/inspect`, plus `MediaStreamVideo.tsx`, `P2pFileHubPanel.tsx`, and canonical `View` docking presets. |
| `tests/phase10-turn-social-mobile-wm.test.mjs` | Verifies all 11 Phase-10 (`v0.5.0`) deliverables: local + mocked + live Cloudflare Realtime Anycast TURN (`GET /v1/blind/ice-servers`, 30m cache, offline STUN fallback, `turn_enabled: true`), `webrtcPeerMesh.ts` smooth video (`iceCandidatePoolSize: 4`, `maintain-framerate`, `3M`/`20M` bitrates, `restartIce`, encrypted `track_meta`/`track_meta_request`, `classifyUntaggedRemoteTrack`, SFrame 2fps fallback suppression), persistent `nt98.members.v5` backfill (`eridanivii`, `silverhawk`) + live encrypted `_ctrl: 'member_roster_sync'` + `ONLINE —` / `OFFLINE —` split, `encodeFriendInviteUri`/`parseFriendInviteUri` + `GuildRail.tsx` & `HomeHubView.tsx`, single `✓` without duplicate right timestamp, native macOS `Overlay` traffic lights + exit-on-close default (`close_to_tray_enabled: false`), `UI Scale 80%–150%` (`computeScaledMinBounds`, `@container`, `object-fit: contain`), Magnetic Tiling WM & OS Pop-Outs (`parsePopoutQuery`, `PopoutWindowManager` `BroadcastChannel` sync + headless fallback, `Pin On Top` & `Ghost Bar`), and 5-tab Android `MobileAppShell.tsx`. |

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
