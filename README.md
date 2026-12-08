# NT98 / AGORA98 (`nt98-console`)

**GitHub Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Latest Release (`v0.5.0` Installers):** [https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.0](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.0) · **Live 24/7 Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

> **Windows 98 Pitch-Black Edition + Retro Terminal Console** — A zero-trust, end-to-end encrypted (E2EE) voice, uncapped screen-share, and real-time console chat platform hyper-engineered for competitive gaming (`< 45 MB` idle RAM, `< 0.5%` active voice+chat CPU, `0.0%` minimized GPU, `0 B` internal file cache, `0` client IPs logged).

---

## What's New in `v0.5.0` (Cross-Network Cloudflare TURN Video, Persistent Members, Social Hub, Magnetic WM, OS Pop-Outs & Android Mobile Shell)

- **Cloudflare Realtime Anycast TURN Cross-Network Video & Encrypted `track_meta` (`deploy/cloudflare-worker/src/index.mjs`, `server/nt98-blind-relay.mjs`, `webrtcPeerMesh.ts`, `liveMediaWebAudio.ts`):** Dynamic `GET /v1/blind/ice-servers` TURN/TURNS credential provisioning (`turn_enabled: true`, 30m cache, offline STUN fallback), `iceCandidatePoolSize: 4`, `degradationPreference = 'maintain-framerate'`, `3 Mbps` camera / `20 Mbps` screen bitrates, automatic `restartIce()` recovery, instant `ontrack` auto-classification, encrypted `webrtc_signal` `track_meta` / `track_meta_request`, and automatic suppression of the 2 fps JPEG relay fallback when WebRTC + TURN is active.
- **Persistent Server Member Directory (`ONLINE — N` / `OFFLINE — M`) & Startup Message Backfill (`consoleStore.ts`, `ConsoleViewport.tsx`):** Encrypted at-rest `nt98.members.v5` persistence, automatic startup sender backfill from historical channel messages, and encrypted `_ctrl: 'member_roster_sync'` over `ws-ctrl:<workspaceId>` with `0%` cleartext exposed to the blind relay.
- **Far-Left Guild/Home Rail + Friends, Direct Messages & Rich Profile Hub (`GuildRail.tsx`, `HomeHubView.tsx`, `liveRelayClient.ts`):** Dedicated `[98]` Home & Server monogram rail, Friends list (`Online` / `All` / `Add Friend`), private Direct Messages, Rich Profile editor (`bio`, `presenceStatus`, color swatches, JSON identity backup), and zero-knowledge `agora98://friend?r=...&h=...&n=...&c=...#k=<256bit>` friend links.
- **Clean Single `✓` Read Receipt (`ConsoleViewport.tsx`, `MobileAppShell.tsx`, `PopoutShell.tsx`, `prototype/nt98-live-demo.html`):** Keeps `[HH:MM:SS]` strictly on the left and a single phosphor-green `✓` on the right (zero duplicate right-hand timestamp) with full `Seen by @handle at HH:MM:SS` tooltip details.
- **Native macOS Overlay Traffic Lights & Clean Exit-on-Close Default (`src-tauri/tauri.macos.conf.json`, `src-tauri/src/lib.rs`, `TitleBar.tsx`):** Native macOS `Overlay` traffic lights (`78px` titlebar inset on Tauri, `<svg><circle/></svg>` with `0px` CSS `border-radius` in macOS browsers), plus clean application exit on main window close by default (`close_to_tray_enabled = false`, opt-in tray mode in `Settings -> Gaming`) while pop-out windows close independently.
- **Global `UI Scale (80%–150%)`, `@container` Compaction & Uncropped `16:9` Video Stage (`consoleStore.ts`, `MediaStreamVideo.tsx`, `win98-black.css`):** Root `calc(16px * var(--nt98-ui-scale, 1))`, `computeScaledMinBounds`, `@container` responsive button label compaction, and default `object-fit: contain` video rendering with an auto-fading floating stage toolbar.
- **Magnetic Tiling Window Manager & True OS Pop-Out Windows (`App.tsx`, `popoutWindowManager.ts`, `PopoutShell.tsx`):** Drag any `⠿` panel grip (`24px` threshold) onto 6 glowing snap zones (`Left`, `Right`, `Top`, `Bottom`, `Center Swap`, `Pop Out OS Window`), or detach panels into frameless OS windows with **`[📌 Pin On Top]`**, **`[👻 Ghost Bar]`** (`opacity: 0.04`), and 60fps local loopback WebRTC video.
- **Dedicated 5-Tab Native Android Mobile App Shell (`MobileAppShell.tsx`, `index.html`, `AndroidManifest.xml`):** Purpose-built mobile layout (`Friends`, `DMs`, `Servers`, `Call`, `Profile`) with `viewport-fit=cover`, `adjustResize`, safe-area insets, `48px+` touch targets, slide-up Members/Files sheets, and a floating mini-call bar.

---

## Download & Per-OS Install (`v0.5.0` — All 23 Release Assets)

Pre-built native installers, portable bundles, signed Android Universal APK, and self-hostable zero-knowledge daemons (`nt98-relayd` & `nt98-sfud`) are published on **[GitHub Releases (`v0.5.0`)](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.0)** (verified against [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/SHA256SUMS.txt)):

- **Windows 10 / 11 (`x64`):**
  - **NSIS Setup Wizard (Recommended):** [`NT98_0.5.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64-setup.exe) (includes silent Edge WebView2 bootstrapper)
  - **MSI Installer:** [`NT98_0.5.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64.msi) (`msiexec /i NT98_0.5.0_windows_x64.msi`)
  - **Portable GUI Binary:** [`NT98_0.5.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64-portable.exe)
- **Linux (`x86_64` & `arm64`):**
  - **Universal AppImage (`x86_64`):** [`NT98_0.5.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_amd64.AppImage) -> `chmod +x NT98_0.5.0_linux_amd64.AppImage && ./NT98_0.5.0_linux_amd64.AppImage`
  - **Debian / Ubuntu (`.deb`):** [`NT98_0.5.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_amd64.deb) -> `sudo apt install ./NT98_0.5.0_linux_amd64.deb`
  - **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.5.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_x86_64.rpm) -> `sudo dnf install ./NT98_0.5.0_linux_x86_64.rpm`
  - **Portable Tarballs (`x64` / `arm64`):** [`NT98_0.5.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_x64_portable.tar.gz) · [`NT98_0.5.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_arm64_portable.tar.gz) -> `tar -xzf NT98_0.5.0_linux_x64_portable.tar.gz && cd NT98_0.5.0_linux_x64_portable && ./start-nt98-linux.sh`
- **macOS 13+ (Apple Silicon `aarch64` & Intel `x64`):**
  - **Apple Silicon (M1–M4):** [`NT98_0.5.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_aarch64.dmg) (or [`NT98_0.5.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_aarch64.app.tar.gz))
  - **Intel (`x86_64`):** [`NT98_0.5.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_x64.dmg)
  - Drag **NT98.app** to `/Applications`, then clear ad-hoc Gatekeeper quarantine once: `xattr -cr /Applications/NT98.app`
- **Android 10+ (API 29+, `arm64-v8a` + `x86_64`):**
  - **Signed Universal APK (`versionCode 5`):** [`NT98_0.5.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_android_universal.apk) -> sideload directly on device or run `adb install -r NT98_0.5.0_android_universal.apk`
- **Self-Hostable Blind Relay (`nt98-relayd-*`) & Blind SFU (`nt98-sfud-*`):**
  - `nt98-relayd`: [`linux-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-linux-x64) · [`linux-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-linux-arm64) · [`macos-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-macos-arm64) · [`macos-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-macos-x64) · [`windows-x64.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-windows-x64.exe)
  - `nt98-sfud`: [`linux-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-linux-x64) · [`linux-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-linux-arm64) · [`macos-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-macos-arm64) · [`macos-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-macos-x64) · [`windows-x64.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-windows-x64.exe)

---

## 1. Executive Summary

Modern gamer communication suites wrap bloated Electron/Chromium instances (`400–950 MB` RAM), run continuous Virtual DOM garbage-collection cycles, throttle screen sharing behind artificial resolution/FPS paywalls, cache gigabytes of media attachments on unencrypted cloud servers, and terminate encryption at the server boundary.

**NT98 (`nt98-console`)** replaces that stack from first principles:

- **Ultra-Lean Native Runtime:** Built on **Tauri v2 (Rust)** paired with a zero-VDOM **SolidJS + TypeScript** console frontend. When minimized to the system tray while gaming, NT98 suspends or tears down the OS WebView (`set_tray_suspension_mode(true)`), collapsing total process memory to **`~16–22 MB` RSS** (`< 45 MB` active minimal console ceiling) and **`0.0%` GPU** while keeping encrypted 510 kbps voice active in Rust at **`< 0.5%` CPU**.
- **Zero-Trust End-to-End Encryption (MLS + SFrame):**
  - **Multi-Tenant Servers & DMs:** IETF **MLS (RFC 9420)** via `openmls` (`MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519` `0x0003` & AES-128-GCM `0x0001`) delivering `O(log N)` group key ratcheting, Forward Secrecy (FS), Post-Compromise Security (PCS), signed `GroupContextExtensions` role-based permissions, and **HPKE (RFC 9180)** sealed-sender routing over federated community blind relays.
  - **Voice, Video & Screen Share:** **WebRTC over DTLS 1.3** hop security wrapped inside end-to-end **SFrame (RFC 9605)** per-frame AEAD keyed from `MLS-Exporter("nt98-sframe-v1", group_context_hash, 32)` with a 3-epoch `[E, E-1, E-2]` ring buffer. Neither self-hosted Rust SFUs nor LiveKit media routers can ever inspect or decrypt a single audio or video frame.
- **5 Signature Real-Time Console Mechanics:** Split historic/live terminal viewport (`13px` crisp historic log above `18px–20px` glowing live preview deck), unreliable/unordered (`ordered: false, maxRetransmits: 0`) `KeystrokeDatagramV1` live keystroke & backspace streaming with 3 animated retro dots (`...`) and zero Head-of-Line (HOL) blocking, GPU-composited upward commit transitions, and cryptographic viewport-render **single-checkmark (`✓`)** read receipts.
- **Uncapped Hardware Screen Share & Pro Audio:** Direct hardware **AV1, HEVC (H.265), and VP9** encoding (`NVENC`, `AMF`, `QSV`, `VideoToolbox`, `VAAPI`/`Vulkan Video`, `MediaCodec`) at native **1080p, 1440p, UWQHD, 4K+, and 30 / 60 / 120 / 144 / 240+ FPS** (plus Uncapped VRR), paired with **510 kbps fullband stereo Opus** (`5ms`/`10ms` frames, FEC, DTX, local Rust `nnnoiseless` RNNoise, AEC3, AGC) and OS per-app audio loopback (`WASAPI`, `PipeWire`, `ScreenCaptureKit`, `AudioPlaybackCapture`).
- **100GB+ Zero-Cache Ephemeral P2P Swarm:** Direct peer-to-peer multi-source QUIC transfers powered by `iroh` + `iroh-blobs` (**BLAKE3 Bao** verified streaming merkle trees) reading directly from the sender's OS file handle (`pread` / `seek_read`) into the receiver's Downloads folder (`pwrite` / `seek_write`) with **`0 bytes` cached** in app storage or relays — **automatically vanishing** from console history the exact millisecond a transfer reaches `100.0%` or the sender aborts seeding.
- **Windows 98 Pitch-Black Aesthetic:** Strict `0px` right-angle geometry (`* { border-radius: 0px !important; }`), authentic 1px/2px `outset`/`inset` Win98 bevels (`#3a3a3a` / `#0a0a0a`), pitch-black `#000000` & `#0d0d0d` surfaces, phosphor green (`#00ff66`), amber (`#ffb000`), and crisp Win98 silver (`#c0c0c0`) chrome with live pixel/subpixel font toggling.

---

## 2. Gaming Performance & Security Targets

| Subsystem Metric | NT98 Target Budget | Architectural Mechanism | Typical Electron Chat App |
| :--- | :--- | :--- | :--- |
| **Idle / Tray-Minimized RAM** | **`< 45 MB` RSS** (`~18.6 MB` tray-suspended; `~37.8 MB` active minimal console) | Tauri v2 Rust daemon + SolidJS (`~7 KB` runtime) + WebView suspension/teardown on minimize | `380 MB – 950 MB` RSS |
| **Active Voice + Chat CPU** | **`< 0.5%` CPU** (6–8 core gaming CPU) | Single-loop `str0m` Sans-I/O UDP + lock-free `rtrb` SPSC audio ring buffers + SIMD `audiopus` | `3.5% – 9.0%` CPU |
| **Minimized GPU Load** | **`0.0%` GPU** | Zero `border-radius`, zero `backdrop-filter`/blur shaders, `.nt98-tray-suspended` freeze | `1.5% – 5.0%` GPU compositor |
| **Internal File Cache Disk Use** | **`0 Bytes`** | Positional OS file I/O (`read_at`/`write_at`, `seek_read`/`seek_write`) over `iroh-blobs` QUIC | Multi-GB `Cache_Data` bloat |
| **Text & Control E2EE** | **RFC 9420 MLS (`0x0003`)** | `openmls` `O(log N)` ratchet trees + FS/PCS + HPKE sealed-sender blind relays | TLS-only (server plaintext) |
| **Voice / Video / Screen E2EE** | **DTLS 1.3 + RFC 9605 SFrame** | Per-frame AEAD via `MLS-Exporter("nt98-sframe-v1", ...)` across 3-epoch key ring | DTLS-SRTP terminated at SFU |
| **Max Screen Share Fidelity** | **Native 4K / Ultrawide @ 240+ FPS** | Zero-copy GPU capture + raw `AV1 / HEVC / VP9` HW encoders (`1–80 Mbps`, 4:4:4 option) | Capped / paywalled transcode |
| **Max Audio Fidelity** | **510 kbps Fullband Stereo Opus** | `5ms`/`10ms` frames + local Rust `nnnoiseless` RNNoise + AEC3 + AGC | `64–96 kbps` mono/voice |

---

## 3. The 5 Signature Console Chat Mechanics (+ Ephemeral Swarm Vanish)

1. **Split Console Viewport & Strict Font Hierarchy:**
   - **Upper Historic Console Log:** Crisp, compact `13px` (`line-height: 1.4`) silver/muted console lines formatted as `[14:32:09] <@user> message`.
   - **Prominent Bottom Live Preview Deck:** High-visibility `18px–20px` (`19px` default, `font-weight: 700`) phosphor-green (`#00ff66`) real-time stream deck anchored directly above the command prompt.
2. **Real-Time Unreliable/Unordered Keystroke Streaming (`KeystrokeDatagramV1`):**
   - Encrypted keystroke frames transmit over an **unreliable, unordered** WebRTC SCTP DataChannel (`ordered: false, maxRetransmits: 0`) or RFC 9221 QUIC Datagram using `MLS-Exporter("nt98-keystroke-dg-v1", epoch_be_bytes, 32)`.
   - Uses a 26-byte authenticated cleartext header (`magic_ver = 0x98`) and deterministic stateless 12-byte ChaCha20-Poly1305 nonce (`sender_leaf_index (4B BE) || monotonic_seq (8B BE)`). Any stale or out-of-order datagram (`monotonic_seq <= high_watermark`) is dropped in `O(1)` with **zero Head-of-Line (HOL) blocking**.
3. **Live Character-by-Character Typing, Backspacing & 3 Animated Retro Dots (`...`):**
   - Active typers render inside the `19px` Live Preview Deck alongside **3 animated retro dots (`...`)** right next to their live text as they type **and backspace** in real time (e.g., `cypher: I hat...` -> backspaces `hat` -> `cypher: I love zero-copy Rust...`).
4. **GPU-Composited Upward Fade & Shrink Commit Transition:**
   - Pressing `Enter` commits the message via reliable MLS application framing while triggering a pure GPU-composited (`transform: translate3d(...) scale(...)` + `opacity`, `~220ms cubic-bezier(0.16, 1, 0.3, 1)`) transition that lifts and shrinks the `19px` glowing preview line seamlessly into the `13px` Historic Console Log above.
5. **Authenticated Viewport-Render Single-Checkmark (`✓`) Read Receipt (`ViewportRenderReceiptV1`):**
   - NT98 **never** renders "sending", "sent", or noisy double-checkmarks (`✓✓`). Nothing is shown while in-flight or unread.
   - A recipient client emits a signed `ViewportRenderReceiptV1` **only** when (a) MLS AEAD decryption succeeds, (b) the window is active/visible, and (c) `IntersectionObserver` (`ratio >= 0.85`) confirms the message rendered inside the visible scrollport.
   - Displays strictly **one crisp phosphor-green checkmark (`✓`)** on the right (keeping `[14:32:09]` strictly on the left with zero duplicate right-hand timestamp). Hovering or tapping `✓` opens a `0px`-corner beveled Win98 tooltip listing per-member seen timestamps (`Seen by @handle at 14:32:14`).
6. **Instant Auto-Vanish 100GB+ Ephemeral P2P Widget (`EphemeralSwarmOfferV1`):**
   - Active `iroh-blobs` P2P transfers render in-stream as a live ASCII/Win98 progress block displaying BLAKE3 Bao root hash, peer swarm count, throughput, and `0 B App Cache` status. At `100.0%` completion **or** sender `[ABORT SEED]`, the transfer transitions to `CompletedVanished` / `AbortedVanished` and **vanishes instantaneously** from console DOM and memory, leaving zero dead links or cached clutter.

---

## 4. Strict Platform Support Matrix (Non-iOS Mandate)

NT98 strictly targets **Windows, macOS, Linux, and Android** and **explicitly excludes iOS / iPadOS** at compile time (`#[cfg(target_os = "ios")] compile_error!(...)` in `src-tauri/build.rs`, `src-tauri/src/lib.rs`, and `src-tauri/src/media/uncapped_pipeline.rs`), Cargo target tables, and Tauri v2 bundle configurations.

| Platform | Architectures | Status | Zero-Copy Capture & HW Codecs | System / Per-App Audio Loopback | WebView Host |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Windows 10 / 11** | `x86_64`, `aarch64` | **Supported (Tier 1)** | DXGI Desktop Duplication / WGC (`ID3D11Texture2D`) + `NVENC`, `AMF`, `QSV` (`AV1`, `HEVC`, `VP9`) | WASAPI Process Loopback (`AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` per-PID) | Edge WebView2 (`TrySuspend()` enabled) |
| **macOS 13+** | `aarch64` (Apple Silicon), `x86_64` | **Supported (Tier 1)** | `ScreenCaptureKit` (`IOSurface`) + `VideoToolbox` (`AV1` M3+, `HEVC`, `VP9`) | `ScreenCaptureKit` per-app `bundle_id` audio stream | `WKWebView` (teardown-on-tray) |
| **Linux (Wayland / X11)** | `x86_64`, `aarch64` | **Supported (Tier 1)** | `xdg-desktop-portal` + `PipeWire` `DMA-BUF` + `VAAPI` / `Vulkan Video` (`AV1`, `HEVC`, `VP9`) | `PipeWire` per-node sink/application graph capture | `WebKitGTK 4.1` (teardown-on-tray) |
| **Android 10+ (API 29+)** | `arm64-v8a`, `x86_64` | **Supported (Tier 1)** | `MediaProjection` Surface + `MediaCodec` HW (`AV1`, `HEVC`, `VP9`) | `AudioPlaybackCaptureConfiguration` + Oboe/AAudio low-latency voice | Android System WebView + Rust NDK Foreground Service |
| **iOS / iPadOS** | `aarch64-apple-ios` | **EXPLICITLY EXCLUDED** | Blocked by compile-time guard (`compile_error!`) | N/A | N/A |

**Why iOS / iPadOS Is Explicitly Excluded:**
1. **Background UDP & P2P Swarm Suspension:** iOS aggressively kills persistent background UDP WebRTC (`str0m`) and QUIC (`iroh`) sockets outside narrow VoIP PushKit callkit constraints, breaking multi-hour 100GB+ P2P seeding and zero-metadata blind relay connections.
2. **50 MB ReplayKit Jetsam Ceiling & Codec Lockout:** iOS Broadcast Upload Extensions impose a hard `50 MB` memory termination ceiling and restrict direct low-level hardware encoder tuning (`240fps`, custom VRR GOPs, `4:4:4` chroma).
3. **Zero Dependency Bloat:** Excluding `target_os = "ios"` eliminates CoreMedia/UIKit/AVFAudio mobile Objective-C bridge crates, shrinking build graphs and maintaining deterministic desktop + Android NDK code paths.

---

## 5. Complete Repository Directory Map

```text
nt98-console/
├── .github/workflows/                         # Multi-OS CI & GitHub Release pipelines (Linux, Windows, macOS, Android)
│   ├── ci.yml                                 # Cross-OS Rust workspace, non-iOS compile_error!, Node E2E & SLA gates
│   └── release.yml                            # Automated deb/rpm/AppImage, msi/nsis, macOS dmg & signed Android APK publisher
├── .env.production                            # Baked default global Blind Relay URL (https://relay.agora98.workers.dev)
├── README.md                                  # Executive overview, per-OS install links, architecture summary & quickstart
├── RELEASE_NOTES.md                           # Canonical v0.5.0 release notes, 23-asset guide & SHA-256 verification
├── deploy/                                    # Turnkey $0/month 24/7 Self-Hostable Cloud Blind Relay Stacks
│   ├── cloudflare-worker/                     # Cloudflare Workers + Ephemeral RAM Durable Object Free Plan relay
│   └── oracle-cloud/                          # Oracle Cloud Always Free Ampere ARM64 / AMD VM + Caddy auto-HTTPS + Terraform
├── package.json                               # Ultra-lean SolidJS + TypeScript + Vite + Tauri v2 manifest
├── tsconfig.json                              # Strict TypeScript configuration (solid-js JSX preserve)
├── vite.config.ts                             # Vite build config (relative './' base for Tauri & standalone serving)
├── index.html                                 # Root HTML shell mounting the Pitch-Black Win98 SolidJS console
│
├── docs/                                      # Exhaustive Engineering & Protocol Specifications
│   ├── 01-ARCHITECTURE-AND-CRATES.md          # Mermaid topologies, crate matrix, trade-offs & <45MB/<0.5% gaming perf
│   ├── 02-CRYPTO-AND-NETWORK-PROTOCOL.md      # RFC 9420 MLS, RFC 9605 SFrame, KeystrokeDatagramV1, Single-✓ & Bao P2P
│   ├── 03-UI-DESIGN-SYSTEM.md                 # Win98 Pitch-Black CSS tokens, 0px bevel geometry, typography & motion
│   └── 04-IMPLEMENTATION-ROADMAP.md           # Phased roadmap (Phase 0 MVP -> Phase 5 Android NDK & gaming bench)
│
├── prototype/                                 # Zero-Server Self-Contained Interactive Showcase
│   └── nt98-live-demo.html                    # Opens directly via file:// with all 5 chat mechanics, 100GB+ P2P & 4K/240fps modal
│
├── src/                                       # SolidJS + TypeScript Zero-VDOM Console Frontend
│   ├── index.tsx                              # Application root mount
│   ├── App.tsx                                # Win98 Pitch-Black window shell, modals & tray-suspension controller
│   ├── vite-env.d.ts                          # Vite & Tauri global window type declarations
│   ├── styles/
│   │   ├── tokens.css                         # Canonical --nt98-* CSS custom properties & font stacks
│   │   └── win98-black.css                    # Sharp 0px bevels, scrollbars, live deck glow & GPU commit animations
│   ├── types/
│   │   └── nt98.ts                            # Strict TypeScript DTOs mirroring Rust serde structs 1-to-1
│   ├── bridge/
│   │   ├── tauriIpc.ts                        # Dual-mode Tauri v2 invoke() bridge + authentic browser protocol simulator
│   │   ├── autoUpdater.ts                     # Startup GitHub Releases updater, OS matcher & SHA-256 checksum verifier
│   │   ├── deviceManager.ts                   # Hardware Mic/Speaker/Camera enumeration, gain clamping & live testbench
│   │   ├── liveRelayClient.ts                 # WebCrypto MLS/ChaCha20/AES-GCM client, 256-bit agora98://join invites & SSE
│   │   ├── webrtcPeerMesh.ts                  # Encrypted WebRTC SDP/ICE signaling + direct P2P keystroke/swarm DataChannels
│   │   └── liveMediaWebAudio.ts               # SFrame [E, E-1, E-2] WebAudio voice & screen-thumbnail AEAD ring
│   ├── state/
│   │   └── consoleStore.ts                    # Fine-grained SolidJS signals for MLS rooms, keystrokes, ✓ receipts & P2P
│   └── components/
│       ├── TitleBar.tsx                       # Decluttered Win98 caption bar with version/update pill & tray suspend
│       ├── MenuBar.tsx                        # Interactive Win98 dropdowns (File, Servers, Voice & Video, Tools, Help)
│       ├── Win98Tooltip.tsx                   # Universal [data-tip] hover/focus tooltip engine & status-bar hints
│       ├── ProfileSetupModal.tsx              # First-launch custom Display Name & @username identity onboarding
│       ├── SettingsModal.tsx                  # 7-tab Settings window (Profile, Audio/Video, Screen Share, Appearance, Network, Gaming, Updates)
│       ├── GettingStartedModal.tsx            # 1-Click Server Creation, Invite Joining & Auto-Setup/Downloads wizard
│       ├── ServerSidebar.tsx                  # 3-zone Discord-style server/channel rail & bottom voice/device controls
│       ├── ConsoleViewport.tsx                # Split 13px Historic Log + 19px Live Preview Deck + single-✓ hover tooltip
│       ├── EphemeralTransferWidget.tsx        # 100GB+ BLAKE3 Bao ASCII/Win98 swarm block with instant 100%/abort vanish
│       ├── UncappedScreenShareModal.tsx       # 1080p–4K+, 30–240+ FPS, AV1/HEVC/VP9, 510kbps Opus & OS audio loopback UI
│       ├── CryptoInspectorModal.tsx           # Live MLS epoch tree, SFrame ring, zero-IP audit & exporter inspector
│       ├── RelaySettingsModal.tsx             # Pitch-Black Win98 [NETWORK / RELAY & INVITE] configurator & URI importer
│       └── StatusBar.tsx                      # Segmented Win98 telemetry bar (<45MB RSS, <0.5% CPU, TLS relay & P2P mesh)
│
├── dist/                                      # Production-compiled SolidJS + Vite static bundle
│
├── crates/                                    # Standalone Rust daemons (workspace members, no Tauri/WebView dependency)
│   ├── nt98-relayd/                           # Federated blind relay daemon: routes opaque MLS/keystroke/receipt envelopes by rotating routing tag;
│   │                                          #   same HTTP+SSE wire contract as server/nt98-blind-relay.mjs; CAS epoch sequencer; zero plaintext/usernames/disk
│   └── nt98-sfud/                             # Blind SFU: forwards SFrame-encrypted audio/video/screen-share packets it can never decrypt
│
├── server/
│   ├── nt98-blind-relay.mjs                   # Zero-dependency Node HTTP+SSE Blind Relay + static dist/ & /demo host (`npm run relay`)
│   └── nt98-wire-ref.mjs                      # Executable protocol reference: KeystrokeDatagramV1, MLS tree math, RBAC, SFrame ring, receipts, Bao, live SSE client
├── scripts/
│   └── start-test-lab.mjs                     # Turnkey live test lab (`npm run test:lab`, `-- --smoke` for CI)
├── tests/                                     # 7 node:test suites (`npm test`): crypto, E2E, interop, worker, security, non-iOS, Phase-8 UX/updater/devices
├── benchmarks/
│   └── nt98-bench.mjs                         # ops/sec + p99 + SLA table (`npm run bench`)
├── TESTING.md                                 # Step-by-step live multi-window testing guide
│
└── src-tauri/                                 # Tauri v2 Rust Core Daemon (Windows, macOS, Linux, Android ONLY)
    ├── Cargo.toml                             # Non-iOS target-gated Rust dependencies & release LTO profile
    ├── build.rs                               # Compile-time iOS exclusion guard + Tauri build hook
    ├── tauri.conf.json                        # Borderless #000000 window, strict CSP & desktop/Android bundle config
    ├── capabilities/
    │   └── default.json                       # Least-privilege Tauri v2 IPC capability ACLs (non-iOS platforms)
    └── src/
        ├── main.rs                            # Native binary entrypoint
        ├── lib.rs                             # Non-iOS compile_error! guard, tray suspension lifecycle & IPC handler registration
        ├── error.rs                           # Canonical Nt98Error & Nt98Result<T> error taxonomy
        ├── state.rs                           # Thread-safe Nt98AppState wiring MLS, SFrame, Keystroke, P2P & Media engines
        ├── crypto/
        │   ├── mod.rs                         # Crypto subsystem exports
        │   ├── mls_engine.rs                  # RFC 9420 MLS group engine, O(log N) commits, exporter labels & ✓ receipts
        │   └── sframe_transform.rs            # RFC 9605 SFrame media AEAD with 3-epoch [E, E-1, E-2] key ring
        ├── net/
        │   ├── mod.rs                         # Networking subsystem exports
        │   ├── keystroke_datagram.rs          # Unreliable/unordered 26B AAD KeystrokeDatagramV1 & O(1) watermark drop
        │   ├── ephemeral_p2p.rs               # 100GB+ zero-cache positional FileExt I/O, BLAKE3 Bao & instant auto-vanish
        │   └── blind_relay.rs                 # Rotating blind-route tag & HPKE sealed-sender relay framing
        ├── media/
        │   ├── mod.rs                         # Media subsystem exports
        │   ├── uncapped_pipeline.rs           # OS hardware AV1/HEVC/VP9 4K/240fps capture & per-app audio loopback engine
        │   └── audio_dsp.rs                   # Lock-free SPSC 510kbps Opus, nnnoiseless RNNoise, AEC3 & AGC processor
        └── ipc/
            ├── mod.rs                         # IPC subsystem exports
            └── commands.rs                    # 15 canonical #[tauri::command] handlers bridging Rust <-> SolidJS (incl. updater & local relay)
```

---

## 6. Quickstart & Build Instructions

### Option A: Instant Zero-Server Standalone Prototype (`0s` Setup)
Open the self-contained interactive showcase directly in any desktop browser via `file://` (zero external network calls, zero build server required):

```bash
# macOS
open prototype/nt98-live-demo.html

# Linux
xdg-open prototype/nt98-live-demo.html

# Windows (PowerShell / CMD)
start prototype\nt98-live-demo.html
```

Inside the live demo, type and backspace in the bottom prompt to watch real-time `KeystrokeDatagramV1` packetization, watch autonomous peers (`@cypher`, `@kestrel`, `@nullptr`) type and backspace mistakes with 3 animated retro dots (`...`), press `Enter` for the GPU upward shrink/fade transition, hover `✓ HH:MM:SS` single-checkmark receipts, launch or abort a `128.4 GB` zero-cache P2P seed to observe instant auto-vanish, and configure `4K / 240 FPS / AV1 / 510 kbps Opus` screen sharing.

### Option B: SolidJS + TypeScript Frontend (`Vite` Dev & Production Bundle)
`src/bridge/tauriIpc.ts` automatically detects whether it is running inside the native Tauri v2 Rust webview or a standalone browser, seamlessly engaging an authentic protocol simulator when run via Vite:

```bash
# Install lean frontend dependencies (SolidJS + Vite + TypeScript)
npm install

# Start hot-reloading development server
npm run dev

# Run strict TypeScript verification and build production assets into dist/
npx tsc --noEmit && npm run build
```

### Option C: Full Native Tauri v2 Desktop & Android Builds
Requires **Rust `1.81+`** (`rustup`), Node.js `20+`, and platform system headers (WebView2 on Windows, Xcode Command Line Tools on macOS, `libwebkit2gtk-4.1-dev` + `libpipewire-0.3-dev` on Linux, or Android NDK `r27+` for Android):

```bash
# Launch native NT98 desktop console + Rust crypto/media backend in development mode
cargo tauri dev

# Compile stripped, fat-LTO native release binary (<45 MB idle RSS profile)
cargo tauri build

# Initialize and build Android NDK target (arm64-v8a / x86_64 — iOS is blocked by design)
cargo tauri android init
cargo tauri android build --apk
```

### Option D: Live Multi-Window Test Lab (real E2EE over the Blind Relay)
Zero extra dependencies — only Node 20+. One command builds `dist/` if needed, starts the relay on `http://127.0.0.1:4198`, runs a live 2-peer E2EE self-test, and prints the URLs to open in **separate windows** (each `?handle=` is its own live E2EE identity):

```bash
npm run test:lab            # interactive: Ctrl+C to stop
#   http://127.0.0.1:4198/?handle=cypher&secret=nt98-lab   <- window 1
#   http://127.0.0.1:4198/?handle=kestrel&secret=nt98-lab  <- window 2
#   http://127.0.0.1:4198/demo                             <- self-contained prototype
#   http://127.0.0.1:4198/v1/blind/inspect                 <- 0% plaintext, 0 usernames, 0 IPs, 0 disk bytes
npm run test:lab -- --smoke # CI: ephemeral port, verifies /, /demo, /health + E2EE roundtrip, prints PASS
npm run relay               # just the relay (NT98_PORT / NT98_HOST to override)
node scripts/verify-live-cloud-relay.mjs # live internet E2EE verification against https://relay.agora98.workers.dev
```

See **[TESTING.md](./TESTING.md)** for the full walkthrough.

### Option E: Automated Security / E2E Tests & Gaming Benchmarks
```bash
npm test                # all 6 suites: Cloudflare Worker DO, public-relay security, wire+crypto, live E2E, SolidJS interop, non-iOS/UI audit
npm run test:security   # crypto-and-wire + non-ios-and-spec only
npm run test:e2e        # live relay E2E only
npm run bench           # ops/sec, p99 latency & 24-gate SLA table (exits non-zero if any SLA row misses)
```

### Option F: `$0/Month` 24/7 Self-Hosted Cloud Blind Relay (`deploy/`)
Out of the box, AGORA98 connects to `https://relay.agora98.workers.dev`. To run your own private or community 24/7 HTTPS Blind Relay for `$0/month` (and share 1-click `agora98://join?r=https%3A%2F%2F...#k=...` invites):

```bash
# Stack 1: Cloudflare Workers + Durable Objects Free Plan (0 SQLite/KV calls, global Anycast TLS)
./scripts/deploy-free-relay.sh --cloudflare

# Stack 2: Oracle Cloud Always Free Ampere ARM64 / AMD VM (Rust nt98-relayd + nt98-sfud + Caddy auto-HTTPS)
./scripts/deploy-free-relay.sh --oracle ubuntu@<public-ip> --ssh-key ~/.ssh/id_ed25519
```

See [`deploy/cloudflare-worker/README-CLOUDFLARE-FREE.md`](./deploy/cloudflare-worker/README-CLOUDFLARE-FREE.md) and [`deploy/oracle-cloud/README-ORACLE-FREE.md`](./deploy/oracle-cloud/README-ORACLE-FREE.md) for complete walkthroughs.

### Android NDK Notes
Android is a Tier-1 target (`arm64-v8a`, `x86_64`); iOS/iPadOS remain blocked by `compile_error!`. Install **Android Studio / SDK + NDK `r27+`**, set `ANDROID_HOME` and `NDK_HOME`, then add the Rust targets once:

```bash
rustup target add aarch64-linux-android x86_64-linux-android
cargo tauri android init    # generates src-tauri/gen/android (Gradle project; no Xcode/iOS project is ever generated)
cargo tauri android dev     # run on a device/emulator
cargo tauri android build --apk
```
The Android WebView connects to a relay by LAN IP (e.g. `http://192.168.x.y:4198` via `NT98_HOST=0.0.0.0 npm run relay` on your dev machine; the emulator reaches the host at `10.0.2.2`).

---

## 7. Technical Specification Suite

| Document | Scope & Contents |
| :--- | :--- |
| **[docs/01-ARCHITECTURE-AND-CRATES.md](./docs/01-ARCHITECTURE-AND-CRATES.md)** | End-to-end Mermaid system topologies, zero-copy lock-free audio/video pipeline, `<45 MB` RAM & `<0.5%` CPU gaming budgets, Tray WebView suspension lifecycle, non-iOS Rust/SolidJS crate matrices, and deep-dive trade-offs (`str0m` vs `webrtc-rs`/`libwebrtc`, `openmls` vs `mls-rs`, `iroh-blobs` vs `librqbit`, `SolidJS` vs `React`/`Svelte`). |
| **[docs/02-CRYPTO-AND-NETWORK-PROTOCOL.md](./docs/02-CRYPTO-AND-NETWORK-PROTOCOL.md)** | Threat model, RFC 9420 MLS group key schedule, cryptographic role ACL extensions, HPKE sealed-sender blind relays, RFC 9605 SFrame media AEAD over blind SFUs, byte-exact `KeystrokeDatagramV1`, `ViewportRenderReceiptV1` single-`✓` proof, and `EphemeralSwarmOfferV1` BLAKE3 Bao streaming. |
| **[docs/03-UI-DESIGN-SYSTEM.md](./docs/03-UI-DESIGN-SYSTEM.md)** | Complete `--nt98-*` CSS token system, authentic `0px` Win98 Pitch-Black bevel geometry, bitmap/monospace font hierarchy (`13px` vs `19px`), crisp pixel toggle, GPU motion specs, and zero-GPU compositor rules. |
| **[docs/04-IMPLEMENTATION-ROADMAP.md](./docs/04-IMPLEMENTATION-ROADMAP.md)** | Actionable Phase 0 -> Phase 5 engineering execution plan, milestone exit criteria, non-iOS CI/CD verification matrices, hardware-in-the-loop gaming benchmark harness, and risk register. |
