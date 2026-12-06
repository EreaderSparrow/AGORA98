# NT98 (`AGORA98`) v0.3.0 — UX Overhaul, Hardware Audio/Video Testbench, 1-Click Setup & Startup Auto-Updater

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.3.0`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.3.0) · **Live Global Blind Relay:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**NT98 (`AGORA98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, uncapped screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic.

---

## What's New in `v0.3.0`

- **Refined Pitch-Black Win98 Silver & Gunmetal Charcoal Theme (`tokens.css`, `win98-black.css`):**
  - Preserves strict `0px` right-angle bevel geometry (`* { border-radius: 0px !important; }`) and zero blur/backdrop-filter shaders while elevating visual hierarchy with crisp gunmetal charcoal panels, Win98 silver controls, and high-contrast phosphor accents.
- **Decluttered 3-Zone Discord-Style Layout & Custom Profile Onboarding (`ProfileSetupModal.tsx`, `TitleBar.tsx`, `ServerSidebar.tsx`):**
  - Streamlined workspace with left server/channel sidebar, main console & voice deck, and toggleable member rail.
  - Removed legacy `"Quick Roster"` titlebar clutter and disabled the simulated demo bot by default (`demoBotEnabled: false`; opt-in anytime via `Tools -> Interactive Demo Bot`).
  - First-launch `ProfileSetupModal` lets new users set their custom Display Name, `@username`, status, and accent color immediately.
- **Interactive Win98 Dropdown Menus & Universal Hover Tooltips (`MenuBar.tsx`, `Win98Tooltip.tsx`):**
  - Full interactive dropdown menu bar (`File`, `Servers`, `Voice & Video`, `Tools`, `Help`) with keyboard Escape/outside-click dismissal.
  - Universal `[data-tip]` / `[data-tip-title]` tooltip system explains every control in plain English on hover/focus and updates the bottom status bar hint live.
- **Hardware Mic, Speaker & Camera Selectors + Live Testbench (`deviceManager.ts`, `SettingsModal.tsx`):**
  - Full **7-tab Settings window** (`01 My Profile`, `02 Voice, Audio & Camera`, `03 Screen Share`, `04 Appearance`, `05 Servers & Network`, `06 Gaming & Performance`, `07 Updates & About`).
  - Enumerate and persist real microphones, speakers/headphones (`setSinkId`), and cameras (`720p`/`1080p`/`1440p` @ `30`/`60` FPS) with clamped `0–200%` input/output gain, 20 Hz WebAudio VU mic testing (with optional loopback), stereo Win98 speaker test chimes, and live camera preview.
- **1-Click Server & App Setup Wizard (`GettingStartedModal.tsx`):**
  - Dedicated 3-tab onboarding wizard for **1. Create a Server** (instant 256-bit CSPRNG `agora98://join` invite generation), **2. Join a Friend's Server**, and **3. Downloads & 1-Click Auto-Setup** (relay health check, version verification, OS download cards, and 1-click local private relay startup via native Tauri IPC `one_click_setup_local_relay`).
- **Startup Auto-Updater with SHA-256 Verification (`autoUpdater.ts` + Rust IPC `check_app_update` / `download_and_install_update`):**
  - Automatically checks `https://api.github.com/repos/EreaderSparrow/AGORA98/releases/latest` on startup (and on demand in `Settings -> Updates & About`), matches the host OS/architecture installer (`_windows_x64-setup.exe`, `_macos_aarch64.dmg`, `_macos_x64.dmg`, `_linux_amd64.AppImage`, `_android_universal.apk`), parses `SHA256SUMS.txt`, and verifies SHA-256 integrity prior to install/download.

### Core Architecture Highlights
- **Out-of-the-Box 24/7 Global Blind Relay (`https://relay.agora98.workers.dev`):** Zero-disk Cloudflare Edge Durable Object (`persistent_db_bytes: 0`, `client_ips_logged: 0`, `zero_plaintext_verified: true`) plus encrypted WebRTC P2P DataChannel mesh (`webrtcPeerMesh.ts`).
- **Gaming-Grade Footprint:** `< 45 MB` active RAM (`~18.6 MB` tray-suspended), `< 0.5%` active voice+chat CPU, `0.0%` minimized GPU, and `0 B` internal file cache.
- **5 Signature Console Mechanics:** Split `13px` Historic Console Log + `19px` glowing phosphor-green (`#00ff66`) Live Preview Deck, unreliable/unordered `KeystrokeDatagramV1` live typing & backspacing with 3 animated retro dots (`...`), GPU-composited upward commit transition, cryptographic viewport-render **single-checkmark (`✓ HH:MM:SS`)** receipts, and instant auto-vanish 100GB+ **BLAKE3 Bao** P2P swarms.
- **Supported Platforms (Strict Non-iOS Mandate):** Windows 10/11 (`x64`), Linux (`amd64` / `x86_64` & `arm64`), macOS 13+ (Apple Silicon `aarch64` & Intel `x64`), and Android 10+ (`arm64-v8a` + `x86_64`).

---

## Download & Quick-Install Guide (`v0.3.0`)

### Windows 10 / 11 (`x64`)
- **Recommended NSIS Setup Installer:** [`NT98_0.3.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_windows_x64-setup.exe) — Wizard installer with automatic Edge WebView2 bootstrapper.
- **Enterprise / MSI Installer:** [`NT98_0.3.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_windows_x64.msi) — Standard Windows Installer package (`msiexec /i NT98_0.3.0_windows_x64.msi`).
- **Standalone Portable GUI Binary:** [`NT98_0.3.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_windows_x64-portable.exe) — Zero-install native desktop executable.

### macOS 13+ (Apple Silicon `aarch64` & Intel `x64`)
- **Apple Silicon (M1 / M2 / M3 / M4):** [`NT98_0.3.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_macos_aarch64.dmg)
- **Intel (`x86_64`):** [`NT98_0.3.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_macos_x64.dmg)
- **Apple Silicon `.app` Archive:** [`NT98_0.3.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_macos_aarch64.app.tar.gz)
1. Open the `.dmg` and drag **NT98.app** into **Applications**.
2. Because this `v0.3.0` community build is ad-hoc signed (`-`), clear the macOS quarantine attribute once before first launch:
   ```bash
   xattr -cr /Applications/NT98.app
   ```

### Linux (Debian / Ubuntu / Fedora / Arch — `x86_64` & `arm64`)
- **Universal AppImage (`amd64`):** [`NT98_0.3.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_linux_amd64.AppImage)
  ```bash
  chmod +x NT98_0.3.0_linux_amd64.AppImage
  ./NT98_0.3.0_linux_amd64.AppImage
  ```
- **Debian / Ubuntu / Mint (`.deb`):** [`NT98_0.3.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_linux_amd64.deb)
  ```bash
  sudo apt install ./NT98_0.3.0_linux_amd64.deb
  ```
- **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.3.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_linux_x86_64.rpm)
  ```bash
  sudo dnf install ./NT98_0.3.0_linux_x86_64.rpm
  ```
- **Portable Bundles (`glibc 2.31+`, `x64` & `arm64`):** [`NT98_0.3.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_linux_x64_portable.tar.gz) · [`NT98_0.3.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_linux_arm64_portable.tar.gz)
  ```bash
  tar -xzf NT98_0.3.0_linux_x64_portable.tar.gz
  cd NT98_0.3.0_linux_x64_portable && ./start-nt98-linux.sh
  ```

### Android 10+ (API 29+ — `arm64-v8a` & `x86_64`)
- **Signed Universal APK (v2 + v3 Signature Schemes):** [`NT98_0.3.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/NT98_0.3.0_android_universal.apk)
- **Sideload on device:** Tap the downloaded `.apk` and allow installation from your browser or file manager.
- **Or install via ADB:**
  ```bash
  adb install -r NT98_0.3.0_android_universal.apk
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

Verify any downloaded `v0.3.0` installer or daemon binary against the attached [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/SHA256SUMS.txt) manifest (`shasum -a 256 -c SHA256SUMS.txt` or `sha256sum -c SHA256SUMS.txt`):

```text
(Published automatically alongside v0.3.0 multi-OS release artifacts)
```
