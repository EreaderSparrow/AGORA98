# AGORA98 (`NT98`) v0.5.0 — Cross-Network TURN Video, Social Hub, Magnetic WM, OS Pop-Outs & Android Mobile UI

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.0`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.0) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic.

---

## What's New in `v0.5.0` (All 11 Real-User Upgrades)

1. **Cloudflare Realtime Anycast TURN Cross-Network Video & Encrypted `track_meta` (`deploy/cloudflare-worker/src/index.mjs`, `server/nt98-blind-relay.mjs`, `webrtcPeerMesh.ts`, `liveMediaWebAudio.ts`):**
   - `GET /v1/blind/ice-servers` issues ephemeral short-lived Cloudflare Realtime Anycast `turn:` (UDP/TCP 3478) + `turns:` (TLS 5349/443) credentials (`turn_enabled: true`, 30-minute client cache via `fetchRelayIceServers`, zero user identifiers or IPs stored) with instant offline STUN fallback (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`).
   - Tunes `RTCPeerConnection` with `iceCandidatePoolSize: 4`, `degradationPreference = 'maintain-framerate'`, `maxBitrate` (`3 Mbps` camera / `20 Mbps` screen share), automatic `pc.restartIce()` recovery on network handoff, instant `ontrack` auto-classification (`classifyUntaggedRemoteTrack`), and encrypted `webrtc_signal` `track_meta` / `track_meta_request` rebinding while automatically suppressing the 2 fps SFrame JPEG relay fallback whenever WebRTC + TURN is active.
2. **Persistent Server Member Directory (`ONLINE — N` / `OFFLINE — M`) & Startup Message Backfill (`consoleStore.ts`, `ConsoleViewport.tsx`):**
   - Persists per-server member rosters encrypted locally at rest (`nt98.members.v5`, AES-256-GCM), backfills every historical message sender (e.g. `@eridanivii`, `@silverhawk`) on startup, and synchronizes rosters across peers via encrypted `_ctrl: 'member_roster_sync'` control envelopes over `ws-ctrl:<workspaceId>` with `0%` cleartext exposed to the blind relay.
   - Right-hand Members drawer and mobile Members sheet render distinct **`ONLINE — N`** and **`OFFLINE — M`** sections with monogram avatars, SVG presence dots, role badges, and 1-click `[💬]` DM, `[+👤]` Add Friend, and `[📞]` Call actions.
3. **Far-Left Guild/Home Rail + Friends, Direct Messages & Rich Profile Hub (`GuildRail.tsx`, `HomeHubView.tsx`, `liveRelayClient.ts`):**
   - Dedicated far-left `[98]` Home & Server monogram rail (`GuildRail.tsx`) with unread DM / online friend badges, active voice indicators, `[+]` quick Create/Join Server, and `[⚙]` Settings access.
   - Full `HomeHubView.tsx` social hub with **Friends** (`Online` / `All` / `Add Friend`), **Direct Messages**, **Rich Profile Card** (`displayName`, `@handle`, `statusText`, `bio`, `presenceStatus`: `online | idle | dnd | invisible`, avatar color swatches, and 1-click JSON identity backup), plus zero-knowledge `agora98://friend?r=...&h=...&n=...&c=...#k=<256bit>` friend & E2EE DM invite links (`encodeFriendInviteUri` / `parseFriendInviteUri`, keeping `#k=` strictly in the URL fragment).
4. **Clean Single Phosphor-Green `✓` Read Receipt Without Duplicate Right Timestamp (`ConsoleViewport.tsx`, `MobileAppShell.tsx`, `PopoutShell.tsx`, `prototype/nt98-live-demo.html`):**
   - Message rows keep `[HH:MM:SS]` strictly on the left and render a clean single phosphor-green **`✓`** on the right once cryptographically decrypted and observed (`IntersectionObserver >= 0.85`), eliminating duplicate right-hand timestamps while showing full `Seen by @handle at HH:MM:SS` details on hover/tap.
5. **Native macOS Overlay Traffic Lights & Clean Exit-on-Close Default (`src-tauri/tauri.macos.conf.json`, `src-tauri/src/state.rs`, `src-tauri/src/lib.rs`, `TitleBar.tsx`):**
   - `tauri.macos.conf.json` enables native macOS window controls (`decorations: true`, `titleBarStyle: "Overlay"`, `hiddenTitle: true`, `trafficLightPosition: { x: 12, y: 14 }`), reserving `78px` left padding in `TitleBar.tsx` on native macOS Tauri and rendering crisp inline `<svg><circle/></svg>` traffic lights (`0px` CSS `border-radius` preserved!) in macOS browsers while hiding redundant Windows `[_][□][×]` buttons on macOS.
   - Closing the main window (`[×]` or red traffic light) now **cleanly exits AGORA98 by default** (`close_to_tray_enabled = false`), with opt-in **Close to Background Gaming Tray** in `Settings -> Gaming`, while detached OS pop-out windows close independently without quitting the main app.
6. **Global `UI Scale (80%–150%)`, Scale-Aware Minimum Bounds & `@container` Responsive Reflow (`consoleStore.ts`, `win98-black.css`, `SettingsModal.tsx`):**
   - Root `html { font-size: calc(16px * var(--nt98-ui-scale, 1)); }`, `Ctrl/Cmd` + `+` / `-` / `0` zoom shortcuts, `computeScaledMinBounds(scale)` across `0.80x–1.50x`, and CSS Container Queries (`@container (max-width: 340px)` / `260px`) automatically switch action buttons from full labels to compact labels with zero mid-word clipping.
7. **Uncropped `16:9` `object-fit: contain` Video Stage & Auto-Fading Floating Stage Controls (`MediaStreamVideo.tsx`, `LiveVoiceScreenDeck.tsx`, `win98-black.css`):**
   - `MediaStreamVideo.tsx` defaults to `fit = 'contain'` on pitch-black `#000000` so `16:9`, `4:3`, and ultrawide camera/screen streams are never cropped, paired with a single auto-fading stage toolbar (`[Fit]`/`[Fill]`, Mute, Deafen, Camera, Screen Share, Pop-Out, Hang Up).
8. **Magnetic Tiling Window Manager (`App.tsx`, `consoleStore.ts`, `win98-black.css`):**
   - Grabbing any panel's `⠿` `[data-magnetic-tile]` grip (`24px` drag threshold, `Esc` to cancel) reveals 6 glowing Win98 snap zones (**Left Column**, **Right Column**, **Top Stage**, **Bottom Deck**, **Center Swap**, and **Pop Out OS Window**) for instant 1-gesture workspace reconfiguration.
9. **True Multi-Window OS Pop-Outs with `📌 Pin On Top`, `👻 Ghost Bar` & 60fps Loopback WebRTC (`popoutWindowManager.ts`, `PopoutShell.tsx`, `src-tauri/capabilities/default.json`):**
   - Detach the Media Stage, individual video tiles, Chat Console, or P2P File Share into real frameless OS windows (`WebviewWindow` on Tauri v2, browser popup, or inline fallback) synchronized over `BroadcastChannel('agora98-popout-v1')` + zero-ICE local loopback `RTCPeerConnection` 60fps media streaming.
   - Includes **`[📌 Pin On Top]`** (`alwaysOnTop` over games), **`[👻 Ghost Bar]`** (fades the pop-out titlebar to `opacity: 0.04` until hovered), and **`[↙ Dock Back]`**.
10. **Dedicated 5-Tab Native Android Mobile App Shell (`MobileAppShell.tsx`, `index.html`, `AndroidManifest.xml`):**
    - Purpose-built single-column mobile experience (`< 820px` and Android runtime) with `viewport-fit=cover`, `android:windowSoftInputMode="adjustResize"`, safe-area insets, `48px+` thumb targets, `16px` inputs (zero WebView auto-zoom), slide-up Members & P2P Files bottom sheets, floating mini-call bar, and 5 bottom navigation tabs: **`Friends`**, **`DMs`**, **`Servers`**, **`Call`**, and **`Profile`**.
11. **Complete 23-Asset Multi-OS Release Matrix + Startup SHA-256 Auto-Updater (`autoUpdater.ts`, `.github/workflows/release.yml`):**
    - Pre-built native installers, portable bundles, signed Android Universal APK, and standalone zero-knowledge Rust daemons (`nt98-relayd` & `nt98-sfud`) across Windows, macOS, Linux, and Android (iOS/iPadOS strictly excluded by `compile_error!`).

---

## Download & Quick-Install Guide (`v0.5.0` — All 23 Release Assets)

### Windows 10 / 11 (`x64`)
- **Recommended NSIS Setup Installer:** [`NT98_0.5.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64-setup.exe) — Wizard installer with automatic Edge WebView2 bootstrapper.
- **Enterprise / MSI Installer:** [`NT98_0.5.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64.msi) — Standard Windows Installer package (`msiexec /i NT98_0.5.0_windows_x64.msi`).
- **Standalone Portable GUI Binary:** [`NT98_0.5.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_windows_x64-portable.exe) — Zero-install native desktop executable.

### macOS 13+ (Apple Silicon `aarch64` & Intel `x64`)
- **Apple Silicon (M1 / M2 / M3 / M4):** [`NT98_0.5.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_aarch64.dmg)
- **Intel (`x86_64`):** [`NT98_0.5.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_x64.dmg)
- **Apple Silicon `.app` Archive:** [`NT98_0.5.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_macos_aarch64.app.tar.gz)
1. Open the `.dmg` and drag **NT98.app** into **Applications**.
2. Because this `v0.5.0` community build is ad-hoc signed (`-`) with embedded mic/camera/screen entitlements, clear the macOS quarantine attribute once before first launch:
   ```bash
   xattr -cr /Applications/NT98.app
   ```

### Linux (Debian / Ubuntu / Fedora / Arch — `x86_64` & `arm64`)
- **Universal AppImage (`amd64`):** [`NT98_0.5.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_amd64.AppImage)
  ```bash
  chmod +x NT98_0.5.0_linux_amd64.AppImage
  ./NT98_0.5.0_linux_amd64.AppImage
  ```
- **Debian / Ubuntu / Mint (`.deb`):** [`NT98_0.5.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_amd64.deb)
  ```bash
  sudo apt install ./NT98_0.5.0_linux_amd64.deb
  ```
- **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.5.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_x86_64.rpm)
  ```bash
  sudo dnf install ./NT98_0.5.0_linux_x86_64.rpm
  ```
- **Portable Bundles (`glibc 2.31+`, `x64` & `arm64`):** [`NT98_0.5.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_x64_portable.tar.gz) · [`NT98_0.5.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_linux_arm64_portable.tar.gz)
  ```bash
  tar -xzf NT98_0.5.0_linux_x64_portable.tar.gz
  cd NT98_0.5.0_linux_x64_portable && ./start-nt98-linux.sh
  ```

### Android 10+ (API 29+ — `arm64-v8a` & `x86_64`)
- **Signed Universal APK (v2 + v3 Signature Schemes, `versionCode 5`):** [`NT98_0.5.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/NT98_0.5.0_android_universal.apk)
- **Sideload on device:** Tap the downloaded `.apk` and allow installation from your browser or file manager, or install via ADB:
  ```bash
  adb install -r NT98_0.5.0_android_universal.apk
  ```

### Self-Hostable Blind Relay (`nt98-relayd`) & Blind Media SFU (`nt98-sfud`)
Run your own zero-knowledge community infrastructure (standalone single-file binaries or `$0/mo` cloud stacks via `./scripts/deploy-free-relay.sh`) — neither daemon ever holds MLS group keys, usernames, client IPs, plaintext messages, or disk caches:
- **Blind Relay (`nt98-relayd`):**
  - Linux: [`nt98-relayd-linux-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-linux-x64) · [`nt98-relayd-linux-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-linux-arm64)
  - macOS: [`nt98-relayd-macos-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-macos-arm64) · [`nt98-relayd-macos-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-macos-x64)
  - Windows: [`nt98-relayd-windows-x64.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-relayd-windows-x64.exe)
- **Blind Media SFU (`nt98-sfud`):**
  - Linux: [`nt98-sfud-linux-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-linux-x64) · [`nt98-sfud-linux-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-linux-arm64)
  - macOS: [`nt98-sfud-macos-arm64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-macos-arm64) · [`nt98-sfud-macos-x64`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-macos-x64)
  - Windows: [`nt98-sfud-windows-x64.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/nt98-sfud-windows-x64.exe)

```bash
chmod +x nt98-relayd-linux-x64 nt98-sfud-linux-x64
./nt98-relayd-linux-x64 --self-test
./nt98-sfud-linux-x64 --self-test
./nt98-relayd-linux-x64 --bind 0.0.0.0:4198
```

---

## SHA-256 Checksum Verification (`SHA256SUMS.txt`)

Every `v0.5.0` desktop installer, portable archive, signed Android APK, and standalone daemon binary (22 binary artifacts total) is listed in the attached [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.0/SHA256SUMS.txt) manifest (and verified automatically by the built-in startup updater in `src/bridge/autoUpdater.ts`):

```bash
# macOS / BSD
shasum -a 256 -c SHA256SUMS.txt

# Linux
sha256sum -c SHA256SUMS.txt

# Windows PowerShell
Get-FileHash .\NT98_0.5.0_windows_x64-setup.exe -Algorithm SHA256
```
