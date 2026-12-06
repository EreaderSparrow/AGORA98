# NT98 (`AGORA98`) v0.1.0 — Pitch-Black Zero-Trust E2EE Console

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.1.0`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.1.0)

**NT98 (`AGORA98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, uncapped screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic.

---

## Highlights in `v0.1.0`

- **Gaming-Grade Footprint:** `< 45 MB` active RAM (`~18.6 MB` tray-suspended), `< 0.5%` active voice+chat CPU, `0.0%` minimized GPU, and `0 B` internal file cache.
- **Zero-Trust Cryptography:** IETF **MLS (RFC 9420)** `O(log N)` group key ratcheting + signed `0xF998` `nt98_acl_tree` RBAC + **HPKE (RFC 9180)** sealed-sender blind relay routing + **DTLS 1.3 + SFrame (RFC 9605)** per-frame voice/video/screen AEAD across a 3-epoch `[E, E-1, E-2]` key ring.
- **5 Signature Console Mechanics:**
  1. Split `13px` Historic Console Log + `19px` glowing phosphor-green (`#00ff66`) Live Preview Deck.
  2. Unreliable/unordered (`ordered: false, maxRetransmits: 0`) `KeystrokeDatagramV1` live streaming with zero Head-of-Line (HOL) blocking.
  3. Real-time character-by-character typing, backspacing, and 3 animated retro dots (`...`).
  4. Pure GPU-composited upward fade & shrink commit transition on `Enter`.
  5. Cryptographic viewport-render **single-checkmark (`✓ HH:MM:SS`)** read receipts (`IntersectionObserver >= 0.85`).
- **100GB+ Zero-Cache P2P Swarms:** Direct multi-peer **BLAKE3 Bao** positional disk-to-disk streaming (`0 B` app cache) that vanishes instantaneously from console history at `100.0%` completion or `[ABORT SEED]`.
- **Uncapped Hardware Screen Share & Pro Audio:** Direct `AV1 / HEVC / VP9` GPU encoding (`1080p–4K+`, `30–240+ FPS` / VRR) + `510 kbps` fullband stereo Opus (`nnnoiseless` RNNoise, AEC3, AGC) + OS per-app audio loopback.
- **Supported Platforms (Strict Non-iOS Mandate):** Windows 10/11 (`x64`), Linux (`amd64` / `x86_64` & `arm64`), macOS 13+ (Apple Silicon `aarch64` & Intel `x64`), and Android 10+ (`arm64-v8a` + `x86_64`).

---

## Download & Quick-Install Guide

### Windows 10 / 11 (`x64`)
- **Recommended NSIS Setup Installer:** [`NT98_0.1.0_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_windows_x64-setup.exe) — Wizard installer with automatic Edge WebView2 bootstrapper.
- **Enterprise / MSI Installer:** [`NT98_0.1.0_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_windows_x64.msi) — Standard Windows Installer package (`msiexec /i NT98_0.1.0_windows_x64.msi`).
- **Standalone Portable GUI Binary:** [`NT98_0.1.0_windows_x64-portable.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_windows_x64-portable.exe) — Zero-install native desktop executable.

### macOS 13+ (Apple Silicon `aarch64` & Intel `x64`)
- **Apple Silicon (M1 / M2 / M3 / M4):** [`NT98_0.1.0_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_macos_aarch64.dmg)
- **Intel (`x86_64`):** [`NT98_0.1.0_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_macos_x64.dmg)
- **Apple Silicon `.app` Archive:** [`NT98_0.1.0_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_macos_aarch64.app.tar.gz)
1. Open the `.dmg` and drag **NT98.app** into **Applications**.
2. Because this `v0.1.0` community build is ad-hoc signed (`-`), clear the macOS quarantine attribute once before first launch:
   ```bash
   xattr -cr /Applications/NT98.app
   ```

### Linux (Debian / Ubuntu / Fedora / Arch — `x86_64` & `arm64`)
- **Universal AppImage (`amd64`):** [`NT98_0.1.0_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_linux_amd64.AppImage)
  ```bash
  chmod +x NT98_0.1.0_linux_amd64.AppImage
  ./NT98_0.1.0_linux_amd64.AppImage
  ```
- **Debian / Ubuntu / Mint (`.deb`):** [`NT98_0.1.0_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_linux_amd64.deb)
  ```bash
  sudo apt install ./NT98_0.1.0_linux_amd64.deb
  ```
- **Fedora / RHEL / openSUSE (`.rpm`):** [`NT98_0.1.0_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_linux_x86_64.rpm)
  ```bash
  sudo dnf install ./NT98_0.1.0_linux_x86_64.rpm
  ```
- **Portable Bundles (`glibc 2.31+`, `x64` & `arm64`):** [`NT98_0.1.0_linux_x64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_linux_x64_portable.tar.gz) · [`NT98_0.1.0_linux_arm64_portable.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_linux_arm64_portable.tar.gz)
  ```bash
  tar -xzf NT98_0.1.0_linux_x64_portable.tar.gz
  cd nt98-linux-x64 && ./start-nt98-linux.sh
  ```

### Android 10+ (API 29+ — `arm64-v8a` & `x86_64`)
- **Signed Universal APK (v2 + v3 Signature Schemes):** [`NT98_0.1.0_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.1.0/NT98_0.1.0_android_universal.apk)
- **Sideload on device:** Tap the downloaded `.apk` and allow installation from your browser or file manager.
- **Or install via ADB:**
  ```bash
  adb install -r NT98_0.1.0_android_universal.apk
  ```

### Self-Hostable Blind Relay (`nt98-relayd`) & Blind Media SFU (`nt98-sfud`)
Run your own zero-knowledge community infrastructure — neither daemon ever holds MLS group keys, usernames, plaintext messages, or disk caches:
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

Verify any downloaded installer or daemon binary with `shasum -a 256 -c SHA256SUMS.txt` (or `sha256sum -c SHA256SUMS.txt`):

```text
41b2f187ac888115772d5ca73073b57b7a2c3edbba3dc2f22ff8cb60b21c5951  NT98_0.1.0_android_universal.apk
31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098  NT98_0.1.0_linux_amd64.AppImage
487469f2e258e5f311c891cecadd25cb7ab8d09cd79fa3d91121fe5fe3669395  NT98_0.1.0_linux_amd64.deb
25289ed28d45c6ce698bd2475abb515bc3601d365eb8727a4ceb0c20300b82f8  NT98_0.1.0_linux_arm64_portable.tar.gz
9de22624be87370d0b8767407698e708b7de4b39e5c6e0c0877e8f53731208ba  NT98_0.1.0_linux_x64_portable.tar.gz
ecc0054094a37005f23e2edfec62d9784f2caa18099414376b0870b24dc6dcc6  NT98_0.1.0_linux_x86_64.rpm
48a9ee1686e5e6b3824ff816b1f6f4085646005a4466b4dc535e1792ecf41e37  NT98_0.1.0_macos_aarch64.app.tar.gz
586b66d7c5459a03670a0596cd26ad941727307671198c7b896f0d111fdc6a33  NT98_0.1.0_macos_aarch64.dmg
5c18c87caf2985c04e5bd413bcde86f1795ffdf0cf6a3094b11035c00b0b4df7  NT98_0.1.0_macos_x64.dmg
25093144c07316a3f5348cc152c4bb53cdeb40565e4c7b57578565138d4e5b07  NT98_0.1.0_windows_x64-portable.exe
3439efaef1d1d49b777f6d28977f489b160414c983d5f71bb18f2b19a6ce5830  NT98_0.1.0_windows_x64-setup.exe
ea9ead32c3eeeec1fb61a3e3a00f1a6596d8abd6aef7aa486f3a1067f9a76318  NT98_0.1.0_windows_x64.msi
2e505ad2120d09c7514060b50bfa35f16ce327b2ef7bdb9798429fae4c788d53  nt98-relayd-linux-arm64
0d495acdc7bd60302a58c9db9ea1ad1b499c6b5dbd28201e421f6e53a8d1a2f2  nt98-relayd-linux-x64
eacd735a9d993b8a210773ede1476dc3a6814104123ebdd1cb8dd1873fbb831e  nt98-relayd-macos-arm64
54b2f8f66289b5fbef13c7c583cbb738aed7870e94079cff6cdedc57ecca366c  nt98-relayd-macos-x64
0fbe43843c3cc184da0620deb005d84c8c99ce19ab66d819d8f200470b733336  nt98-relayd-windows-x64.exe
f03cc0e719ad93e37c296d3c955e44eaac5c483a32e68927af810789e49fd7ed  nt98-sfud-linux-arm64
2149c2eab561b7af73eece58ee5bbdc9242f551b05518942b482cab72427538c  nt98-sfud-linux-x64
1188aaf9700c8a6ffa604d4da9b91ad01b14561d75bfe0c4640b49527ea7fd39  nt98-sfud-macos-arm64
e6528eed30ccefeb0f36624f04ffdfe433163aac8329b73a01ea58937ef06b5b  nt98-sfud-macos-x64
bd54df0039a33be3209b3b67402ea3d31ed99cc5ee4c53479ce3f49a9509c8d7  nt98-sfud-windows-x64.exe
```
