# AGORA98 / NT98 — Cloudflare Workers Free Plan Blind Relay ($0/month)

Deploy a global 24/7 HTTPS + SSE + WebRTC signaling Blind Relay for **$0/month** on Cloudflare's Free Plan using a single-hub Durable Object (`Agora98BlindRelayDO`).

## Zero-Plaintext & Ephemeral RAM Guarantees

- **Zero Disk / DB Persistence (`persistent_db_bytes: 0`)**: Cloudflare's Free Plan requires `new_sqlite_classes` in `wrangler.toml` migrations, **but `Agora98BlindRelayDO` never calls `ctx.storage`**. All routing tags, SSE subscribers, CAS epochs, and bounded P2P chunks live strictly in ephemeral V8 isolate RAM.
- **Zero Cleartext Fields**: Any JSON payload containing `plaintext`, `message`, `username`, `handle`, or `live_text` (recursively, case-insensitive) is rejected with `400 PLAINTEXT_FIELD_REJECTED`.
- **Zero IP Logging (`client_ips_logged: 0`)**: Rate-limiting buckets key exclusively on `SHA-256(boot_salt || client_ip)` using a random 32-byte per-isolate salt generated at boot.
- **Encrypted WebRTC Signaling**: Routes `webrtc_signal` envelopes so peers can establish direct P2P data channels and SFrame audio/video without exposing keys or metadata to Cloudflare.

## Free Plan Limits & When to Use Oracle Always Free

| Feature | Cloudflare Workers Free | Oracle Cloud Always Free (`deploy/oracle-cloud/`) |
|---|---|---|
| Cost | **$0/month** | **$0/month** (4 Arm OCPUs, 24 GB RAM, 10 TB/mo) |
| HTTPS + SSE Blind Relay | Yes (global edge, `*.workers.dev`) | Yes (`nt98-relayd` + Caddy auto-TLS) |
| WebRTC P2P Signaling (`webrtc_signal`) | Yes | Yes |
| Request Quota | 100,000 requests / day | Unlimited |
| Dedicated UDP SFU (`nt98-sfud` `:4199/udp`) | No (HTTP/SSE only) | Yes (250+ participants/room) |

## One-Command Deploy

From the repository root:

```bash
# 1. Authenticate Wrangler once (opens browser OAuth)
npx wrangler login

# 2. Deploy Worker, verify /health + /v1/blind/inspect + live SSE probe,
#    bake VITE_DEFAULT_RELAY_URL into .env.production, and run npm run build:
./scripts/deploy-free-relay.sh --cloudflare
```

Or deploy manually from this directory:

```bash
cd deploy/cloudflare-worker
npx wrangler whoami
npx wrangler deploy
```

## Live Verification

```bash
curl -fsSL https://agora98-blind-relay.<your-subdomain>.workers.dev/health
curl -fsSL https://agora98-blind-relay.<your-subdomain>.workers.dev/v1/blind/inspect
```
