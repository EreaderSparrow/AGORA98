# NT98 (`AGORA98`) v0.4.0 — macOS TCC Fix, `<40ms` WebRTC Media Mesh, Encrypted History, Channel/DM CRUD, P2P File Hub & Modular Docking

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.4.0`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.4.0) · **Live Global Blind Relay:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**NT98 (`AGORA98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, uncapped screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic.

---

## What's New in `v0.4.0`

- **macOS Microphone, Camera & Screen Recording TCC Fix (`src-tauri/Info.plist`, `src-tauri/Entitlements.plist`, `tauri.conf.json`):**
  - Embeds `NSMicrophoneUsageDescription`, `NSCameraUsageDescription`, and `NSScreenCaptureUsageDescription` in `NT98.app/Contents/Info.plist`.
  - Signs `NT98.app` with `Entitlements.plist` granting `com.apple.security.device.audio-input`, `com.apple.security.device.camera`, `com.apple.security.cs.allow-jit`, and network client/server entitlements so macOS TCC prompts cleanly for mic, camera, and screen access on Apple Silicon and Intel MacBooks.
- **Ultra-Low-Latency (`<40ms`) 48kHz Stereo Opus + Real Camera/Screen WebRTC Tracks + `[🔊 Hear Myself]` Sidetone (`webrtcPeerMesh.ts`, `liveMediaWebAudio.ts`, `MediaStreamVideo.tsx`):**
  - `mungeOpusSdp` configures every Opus SDP payload with `stereo=1;sprop-stereo=1;maxaveragebitrate=256000;useinbandfec=1;minptime=10` for crisp low-latency 48kHz stereo voice over DTLS-SRTP media tracks.
  - Real `MediaStream` camera and screen-share video tracks bind reactively via `MediaStreamVideo.tsx` (`srcObject` + explicit `play()`), ensuring smooth playback on macOS WKWebView, Windows WebView2, Linux WebKitGTK, and Android WebView.
  - Added `[🔊 Hear Myself]` real-time local mic sidetone toggle directly in the Voice & Media deck and Settings audio testbench.
- **Bidirectional Voice & Member Presence Sync (`ws-ctrl:<workspaceId>`):**
  - Every joined workspace subscribes to an encrypted workspace-wide control plane (`ws-ctrl:<workspaceId>`, fixed epoch 1, sealed inside standard `mls_app_msg` AES-256-GCM envelopes) carrying `presence_announce`, `presence_request`, and `presence_bye`.
  - Online status, active voice room membership, mute/deafen flags, camera/screen badges, and speaking state stay synchronized across macOS, Windows, Linux, and Android with `0%` plaintext exposed to the blind relay.
- **Persistent Encrypted Chat History + Channel & DM CRUD (`liveRelayClient.ts`, `consoleStore.ts`):**
  - Per-channel chat history persists locally encrypted at rest with AES-256-GCM (`encryptHistorySnapshot` / `decryptHistorySnapshot`, HKDF-bound to workspace secret + channel ID AAD), automatically stripping ephemeral P2P file entries to uphold the zero-cache file policy.
  - Late-joining peers automatically catch up via encrypted `history_request` / `history_sync` (last 50 messages deduplicated by `id`), and workspace-wide `channel_crud` (`add_text`, `add_voice`, `del_text`, `del_voice`) + Direct Message threads sync live across all members.
- **Dedicated `📁 P2P File Share` Hub (`P2pFileHubPanel.tsx`):**
  - Dedicated drag-and-drop peer-to-peer file hub accessible from the sidebar, DM header, and `File -> 📁 P2P File Share Panel...` with live BLAKE3 Bao chunk progress, one-click accept, and zero-cache instant auto-vanish on completion or abort.
- **Photoshop-Style Modular Workspace Docking (`MenuBar.tsx`, `SettingsModal.tsx`, `ConsoleViewport.tsx`, `LiveVoiceScreenDeck.tsx`):**
  - New `View` menu with 4 canonical layout presets (`Classic Discord`, `Streamer / Stage Split`, `Pro Studio All-Panels`, `Compact Focus`) plus `Save Custom Layout` & `Reset Layout`, mirrored in `Settings -> Appearance`.
  - Drag-resizable panel splitters, dockable/collapsible media stage, and floating/resizable Camera & Screen windows.

### Core Architecture Highlights
- **Out-of-the-Box 24/7 Global Blind Relay (`https://relay.agora98.workers.dev`):** Zero-disk Cloudflare Edge Durable Object (`persistent_db_bytes: 0`, `client_ips_logged: 0`, `zero_plaintext_verified: true`) plus encrypted WebRTC P2P DataChannel & Media mesh (`webrtcPeerMesh.ts`).
- **Gaming-Grade Footprint:** `< 45 MB` active RAM (`~18.6 MB` tray-suspended), `< 0.5%` active voice+chat CPU, `0.0%` minimized GPU, and `0 B` internal file cache.
- **5 Signature Console Mechanics:** Split `13px` Historic Console Log + `19px` glowing phosphor-green (`#00ff66`) Live Preview Deck, unreliable/unordered `KeystrokeDatagramV1` live typing & backspacing with 3 animated retro dots (`...`), GPU-composited upward commit transition, cryptographic viewport-render **single-checkmark (`✓ HH:MM:SS`)** receipts, and instant auto-vanish 100GB+ **BLAKE3 Bao** P2P swarms.
- **Supported Platforms (Strict Non-iOS Mandate):** Windows 10/11 (`x64`), Linux (`amd64` / `x86_64` & `arm64`), macOS 13+ (Apple Silicon `aarch64` & Intel `x64`), and Android 10+ (`arm64-v8a` + `x86_64`).

---

## Download & Quick-Install Guide (`v0.4.0`)

### Windows 10 / 11 (`x64`)
- **Recommended NSIS Setup Installer:** [`NT98_0.4.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_windows_x64-setup.exe) — Wizard installer with automatic Edge WebView2 bootstrapper.
- **Enterprise / MSI Installer:** [`NT98_0.4.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_windows_x64.msi) — Standard Windows Installer package (`msiexec /i NT98_0.4.0_windows_x64.msi`).
- **Standalone Portable GUI Binary:** [`NT98_0.4.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_windows_x64-portable.exe) — Zero-install native desktop executable.

### macOS 13+ (Apple Silicon `aarch64` & Intel `x64`)
- **Apple Silicon (M1 / M2 / M3 / M4):** [`NT98_0.4.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_macos_aarch64.dmg)
- **Intel (`x86_64`):** [`NT98_0.4.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_macos_x64.dmg)
- **Apple Silicon `.app` Archive:** [`NT98_0.4.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_macos_aarch64.app.tar.gz)
1. Open the `.dmg` and drag **NT98.app** into **Applications**.
2. Because this `v0.4.0` community build is ad-hoc signed (`-`) with embedded mic/camera/screen entitlements, clear the macOS quarantine attribute once before first launch:
   ```bash
   xattr -cr /Applications/NT98.app
   ```

### Linux (Debian / Ubuntu / Fedora / Arch — `x86_64` & `arm64`)
- **Universal AppImage (`amd64`):** [`NT98_0.4.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_linux_amd64.AppImage)
  ```bash
  chmod +x NT98_0.4.0_linux_amd64.AppImage
  ./NT98_0.4.0_linux_amd64.AppImage
  ```
- **Debian / Ubuntu / Mint (`.deb`):** [`NT98_0.4.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_linux_amd64.deb)
  ```bash
  sudo apt install ./NT98_0.4.0_linux_amd64.deb
  ```
- **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.4.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_linux_x86_64.rpm)
  ```bash
  sudo dnf install ./NT98_0.4.0_linux_x86_64.rpm
  ```
- **Portable Bundles (`glibc 2.31+`, `x64` & `arm64`):** [`NT98_0.4.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_linux_x64_portable.tar.gz) · [`NT98_0.4.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_linux_arm64_portable.tar.gz)
  ```bash
  tar -xzf NT98_0.4.0_linux_x64_portable.tar.gz
  cd NT98_0.4.0_linux_x64_portable && ./start-nt98-linux.sh
  ```

### Android 10+ (API 29+ — `arm64-v8a` & `x86_64`)
- **Signed Universal APK (v2 + v3 Signature Schemes):** [`NT98_0.4.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/NT98_0.4.0_android_universal.apk)
- **Sideload on device:** Tap the downloaded `.apk` and allow installation from your browser or file manager.
- **Or install via ADB:**
  ```bash
  adb install -r NT98_0.4.0_android_universal.apk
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

Verify any downloaded `v0.4.0` installer or daemon binary against the attached [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.4.0/SHA256SUMS.txt) manifest (`shasum -a 256 -c SHA256SUMS.txt` or `sha256sum -c SHA256SUMS.txt`):

```text
c6408024aaff0e6eec0d732b7adde20e693a737a307140e1d0bf4b957382e108  NT98_0.4.0_android_universal.apk
2c84408c2bf0ac96c1defe06a40753bff09825dd93cd5fe570e9a4cfc99256a9  NT98_0.4.0_linux_amd64.AppImage
5909a06148656dad90b0faaf21efd746e09a30f95a593b4d6a10d4f34b3259c8  NT98_0.4.0_linux_amd64.deb
448686fb34ef0ca4c4b9ea949d4a15ff4617811a349ff0842d6c284065f103a2  NT98_0.4.0_linux_arm64_portable.tar.gz
a1ea7f35561c135edb37a5015d97fe4cb4133c5cad0a3df2336da68ece3764e6  NT98_0.4.0_linux_x64_portable.tar.gz
5c4d55b3658c363477d4c35ef9a98d62cea49b32ebbb9c86a697ab6eff3738b1  NT98_0.4.0_linux_x86_64.rpm
82a6b1dc7a925206f82437cb531a65935d953c20f2bda4338a80b7db55f22708  NT98_0.4.0_macos_aarch64.app.tar.gz
5abc68440b789a8ec7da68cafbee6f205f935a5f384adba1ae54fc370f4587e4  NT98_0.4.0_macos_aarch64.dmg
bf75ca174b8b963b79d45f373c339308cd085c764e7d625fac80789374615b9c  NT98_0.4.0_macos_x64.dmg
7da47181d8f24e94fa2d914aa16682e322ca0d2103269db4790aa43e3f7ce360  NT98_0.4.0_windows_x64-portable.exe
a1570d4b97d0bbc682e12d472f51c91e01a09758ffbec3ad94ae0dcb01d1fdc8  NT98_0.4.0_windows_x64-setup.exe
89aad6700c1ec237f932c997ae4a0eba2f3aa792b4bf005e217d1a2d6a89ce0d  NT98_0.4.0_windows_x64.msi
eb8bf2cd1888e66cf95a81c6bbb7b2d281c71dbf7cc38355f1d81657c410f197  nt98-relayd-linux-arm64
6fd8d03f6dccb744a649abc087589834c1766e355f0f60f889a2abdbf3f3ec51  nt98-relayd-linux-x64
7fe39e5aa5b82d60d81663e50b5f48b46a2a0c0d0395d5ecba25b465841ec73d  nt98-relayd-macos-arm64
ad5de578619d647d6a45cd742389ae2935559e0df9ca348497275f15fb00ef32  nt98-relayd-macos-x64
c265c596e385d41b1eecec4ed4f5f67d858bedb9b9a0673348ce5e2fd4ac621a  nt98-relayd-windows-x64.exe
7c798ec68e697cdcd408483307cf680b1fbdfce086e7c4ffa81f6567d98f7055  nt98-sfud-linux-arm64
7105065dc7089736fba53e114c5d4c06918dbb6b6e8108b469946bf1354dca2e  nt98-sfud-linux-x64
1f4767d26093d2fe4828b0f6d663e248a0dc09874e22cbda36746d0a54c0bbdf  nt98-sfud-macos-arm64
5ee90e1a17076f08e2717964be8c3a1fc6dcb383c63f9c553fa93a0e0c95a410  nt98-sfud-macos-x64
623fe99fa8daf6427c579239360ec61584fcf50574ca061b2a93eb02333204c5  nt98-sfud-windows-x64.exe
```
