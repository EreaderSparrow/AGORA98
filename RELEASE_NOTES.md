# NT98 (`AGORA98`) v0.2.0 — Global Zero-Trust Cloud Relay, 256-Bit Invites & Encrypted WebRTC Mesh

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.2.0`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.2.0) · **Live Global Blind Relay:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**NT98 (`AGORA98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, uncapped screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic.

---

## What's New in `v0.2.0`

- **Out-of-the-Box 24/7 Global HTTPS Blind Relay (`https://relay.agora98.workers.dev`):**
  - Pre-baked via `.env.production` across all Windows, Linux, macOS, and Android installers so peers connect across the internet immediately on first launch with zero port-forwarding and zero account registration.
  - Powered by an ephemeral in-RAM Cloudflare Workers Durable Object (`deploy/cloudflare-worker/src/index.mjs`) that **never invokes `ctx.storage`**, guaranteeing `persistent_db_bytes: 0`, `disk_bytes_written: 0`, `usernames_stored: 0`, `client_ips_logged: 0`, and `zero_plaintext_verified: true` (verifiable live at [`/v1/blind/inspect`](https://relay.agora98.workers.dev/v1/blind/inspect)).
- **256-Bit CSPRNG `agora98://join` Encrypted Server Invites & Pitch-Black `[NETWORK / RELAY & INVITE]` Modal:**
  - Eliminated shared default public keys: every workspace generates an isolated **32-byte (`256-bit`) CSPRNG secret** (`crypto.getRandomValues`) persisted locally in `nt98.network.v2` (`?secret=...` is honored strictly when explicitly passed in localhost lab URLs).
  - 1-click invite URI generator & importer (`agora98://join?r=...&w=...&n=...#k=<43char-b64url>`) keeps the 256-bit `#k=` key strictly inside the URL fragment so it is **never transmitted over HTTP**.
  - New Win98 Pitch-Black `[NETWORK / RELAY & INVITE]` modal (`RelaySettingsModal.tsx`) for runtime `@handle` switching, live TLS `/health` RTT probing, relay endpoint presets (`[CLOUD DEFAULT]`, `[LOCALHOST :4198]`, `[OFFLINE SIM]`, or custom self-hosted URL), and instant room rotation/joining.
- **Cross-Internet Encrypted WebRTC P2P DataChannel Mesh (`src/bridge/webrtcPeerMesh.ts`):**
  - Exchanges SDP offers/answers and trickle ICE candidates (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`) sealed inside `EpochKeys.appKey` (`AES-256-GCM`, AAD `nt98-webrtc_signal-v1 || be64(epoch)`) via `kind: 'webrtc_signal'` — leaking **zero SDP lines and zero candidate IPs** to the Blind Relay.
  - Establishes direct P2P `"nt98-ks-unreliable"` (`{ ordered: false, maxRetransmits: 0 }`) for sub-millisecond live `KeystrokeDatagramV1` typing/backspacing and `"nt98-p2p-swarm"` (`{ ordered: true }`) for direct P2P encrypted file chunks & SFrame media, with automatic zero-drop SSE fallback behind symmetric NATs.
- **Public Blind Relay Hardening & Turnkey `$0/Month` Self-Hosting (`deploy/`):**
  - Salted-SHA256 privacy-preserving token-bucket rate limiter (`429 RATE_LIMITED`, `SHA-256(boot_salt || ip)`, zero raw IPs stored), `64 KiB` decoded `payload_b64` cap (`413 PAYLOAD_TOO_LARGE`), `15s` SSE `: keepalive` heartbeats, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and Tauri CORS preflight headers across `nt98-relayd` (Rust), `server/nt98-blind-relay.mjs` (Node), and Cloudflare Workers DO.
  - Complete `$0/month` self-hosting stacks in `deploy/cloudflare-worker/` and `deploy/oracle-cloud/` (`docker-compose.yml`, zero-domain `<ip-dashed>.sslip.io` Caddy auto-HTTPS with `flush_interval -1`, Oracle `iptables` + systemd hardening, Terraform `main.tf`, and `scripts/deploy-free-relay.sh`).

### Core Architecture Highlights
- **Gaming-Grade Footprint:** `< 45 MB` active RAM (`~18.6 MB` tray-suspended), `< 0.5%` active voice+chat CPU, `0.0%` minimized GPU, and `0 B` internal file cache.
- **5 Signature Console Mechanics:** Split `13px` Historic Console Log + `19px` glowing phosphor-green (`#00ff66`) Live Preview Deck, unreliable/unordered `KeystrokeDatagramV1` live typing & backspacing with 3 animated retro dots (`...`), GPU-composited upward commit transition, cryptographic viewport-render **single-checkmark (`✓ HH:MM:SS`)** receipts, and instant auto-vanish 100GB+ **BLAKE3 Bao** P2P swarms.
- **Supported Platforms (Strict Non-iOS Mandate):** Windows 10/11 (`x64`), Linux (`amd64` / `x86_64` & `arm64`), macOS 13+ (Apple Silicon `aarch64` & Intel `x64`), and Android 10+ (`arm64-v8a` + `x86_64`).

---

## Download & Quick-Install Guide (`v0.2.0`)

### Windows 10 / 11 (`x64`)
- **Recommended NSIS Setup Installer:** [`NT98_0.2.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_windows_x64-setup.exe) — Wizard installer with automatic Edge WebView2 bootstrapper.
- **Enterprise / MSI Installer:** [`NT98_0.2.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_windows_x64.msi) — Standard Windows Installer package (`msiexec /i NT98_0.2.0_windows_x64.msi`).
- **Standalone Portable GUI Binary:** [`NT98_0.2.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_windows_x64-portable.exe) — Zero-install native desktop executable.

### macOS 13+ (Apple Silicon `aarch64` & Intel `x64`)
- **Apple Silicon (M1 / M2 / M3 / M4):** [`NT98_0.2.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_macos_aarch64.dmg)
- **Intel (`x86_64`):** [`NT98_0.2.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_macos_x64.dmg)
- **Apple Silicon `.app` Archive:** [`NT98_0.2.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_macos_aarch64.app.tar.gz)
1. Open the `.dmg` and drag **NT98.app** into **Applications**.
2. Because this `v0.2.0` community build is ad-hoc signed (`-`), clear the macOS quarantine attribute once before first launch:
   ```bash
   xattr -cr /Applications/NT98.app
   ```

### Linux (Debian / Ubuntu / Fedora / Arch — `x86_64` & `arm64`)
- **Universal AppImage (`amd64`):** [`NT98_0.2.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_linux_amd64.AppImage)
  ```bash
  chmod +x NT98_0.2.0_linux_amd64.AppImage
  ./NT98_0.2.0_linux_amd64.AppImage
  ```
- **Debian / Ubuntu / Mint (`.deb`):** [`NT98_0.2.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_linux_amd64.deb)
  ```bash
  sudo apt install ./NT98_0.2.0_linux_amd64.deb
  ```
- **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.2.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_linux_x86_64.rpm)
  ```bash
  sudo dnf install ./NT98_0.2.0_linux_x86_64.rpm
  ```
- **Portable Bundles (`glibc 2.31+`, `x64` & `arm64`):** [`NT98_0.2.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_linux_x64_portable.tar.gz) · [`NT98_0.2.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_linux_arm64_portable.tar.gz)
  ```bash
  tar -xzf NT98_0.2.0_linux_x64_portable.tar.gz
  cd NT98_0.2.0_linux_x64_portable && ./start-nt98-linux.sh
  ```

### Android 10+ (API 29+ — `arm64-v8a` & `x86_64`)
- **Signed Universal APK (v2 + v3 Signature Schemes):** [`NT98_0.2.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/NT98_0.2.0_android_universal.apk)
- **Sideload on device:** Tap the downloaded `.apk` and allow installation from your browser or file manager.
- **Or install via ADB:**
  ```bash
  adb install -r NT98_0.2.0_android_universal.apk
  ```

### Self-Hostable Blind Relay (`nt98-relayd`) & Blind Media SFU (`nt98-sfud`)
Run your own zero-knowledge community infrastructure (standalone binaries or `$0/mo` cloud stacks via `./scripts/deploy-free-relay.sh`) — neither daemon ever holds MLS group keys, usernames, client IPs, plaintext messages, or disk caches:
- **Blind Relay (`nt98-relayd`):**
  - Linux: `nt98-relayd-linux-x64`, `nt98-relayd-linux-arm64`
  - macOS: `nt98-relayd-macos-arm64`, `nt98-relayd-macos-x64`
  - Windows: `nt98-relayd-windows-x64.exe`
- **Blind Media SFU (`nt98-sfud`):**
  - Linux: `nt98-sfud-linux-x64`, `nt98-sfud-linux-arm64`
  - macOS: `nt98-sfud-macos-arm64`, `nt98-sfud-macos-x64`
  - Windows: `nt98-sfud-windows-x64.exe`

```bash
chmod +x nt98-relayd-linux-x64 nt98-sfud-linux-x64
./nt98-relayd-linux-x64 --self-test
./nt98-sfud-linux-x64 --self-test
./nt98-relayd-linux-x64 --bind 0.0.0.0:4198
```

---

## SHA-256 Checksums (`SHA256SUMS.txt`)

Verify any downloaded `v0.2.0` installer or daemon binary against the attached [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.2.0/SHA256SUMS.txt) manifest (`shasum -a 256 -c SHA256SUMS.txt` or `sha256sum -c SHA256SUMS.txt`):

```text
9fc4ea1965c90986c470a2a04b6a33ebfdaec08ca292537c063a1534c617d4dc  NT98_0.2.0_android_universal.apk
31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098  NT98_0.2.0_linux_amd64.AppImage
21e770cd6466a1f0d7892f644ccbd416a22eb6b8b4044ede9c270e6a3bbf8380  NT98_0.2.0_linux_amd64.deb
cc36cdc3c077eb37a48d58bdb326c3b87c7c6ce9f0042d9b03ad3566c3586c5d  NT98_0.2.0_linux_arm64_portable.tar.gz
cfdf3a7876c2e32708a2f7c3143afb48cabdf60480a0ab7429ac344dbe3784d6  NT98_0.2.0_linux_x64_portable.tar.gz
7bc59d892ff718fa0d15e95dcc6a028c3f57908eba99f307ecb5e6ed81ea584c  NT98_0.2.0_linux_x86_64.rpm
e90328218d145e0a1d90dd1dae8ce93f84a47fcf7e286f2b5b126631221abd19  NT98_0.2.0_macos_aarch64.app.tar.gz
24f527ee78ba22fbf6e2dcbddf0ccffcb99e47d50d121f853e578dec97b048c6  NT98_0.2.0_macos_aarch64.dmg
2a0fbb23a40ad0fcf96fefac1d85df129f98220e42727e96c927dd89217395ca  NT98_0.2.0_macos_x64.dmg
10383830f0d1d956bab9592cc5325b68e00475a0d7ae50def232a4965756abc7  NT98_0.2.0_windows_x64-portable.exe
b55f574db57ac51640df66db7b10687db52d4deb52e3ec689ad45f7e40d9475c  NT98_0.2.0_windows_x64-setup.exe
42140b98c65d6a60950809e2de2e2ab5ff13c0882b5f7b0700b40a191bd0aa2e  NT98_0.2.0_windows_x64.msi
aefc834c68c3948080080a67e5ea8f1bf83261da0c358a44dc27ab6d69c46e77  nt98-relayd-linux-arm64
f81121e1b220237007c5d5175a2443f0e221a6fc6180793808d5fefc507f2cdb  nt98-relayd-linux-x64
4280ee1b8db7d4231fb261bb8d540121e1c00d3099c8e799563799ef6b1ef285  nt98-relayd-macos-arm64
fd0b4e4ad7cae5ec87c866117de9c155f44c87dc58be8e2d2bb1df2f12ea3ea0  nt98-relayd-macos-x64
f9e9855c30b4aa32db98e0f96de872a8d75409072fbddcbda75577c7da9eeb62  nt98-relayd-windows-x64.exe
3c9462bb2ea81ebe1f883c77e5860beebbddf66ee708a33e1c87adf7b7919a5e  nt98-sfud-linux-arm64
a43d8fc3a02e7d5c9b97dcb1ebef3b3a068b7a70822edcda506235576f8a0a29  nt98-sfud-linux-x64
c8207fb65a3c047d01f63c817e2ff563f8d6277a16c92a35413a5f4e11b9b565  nt98-sfud-macos-arm64
89384fc4ee0c71d343563a112a6021710f215ae7b4ad1a0843d4e0aceccf2180  nt98-sfud-macos-x64
f79ded3bd7567033d0a94def9f17e78c8653a3bc0798aa0b6790c9100bae6dc9  nt98-sfud-windows-x64.exe
```
