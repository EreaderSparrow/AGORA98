# AGORA98 (`NT98`) v0.5.3 — Modular 3-Column & Pop-Out Layout, macOS Live Video Fix & Status Bar Symmetry

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.3`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.3) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.3`

1. **Modular 3-Column (`Part 1 | Part 2 | Part 3`) & Split-2 (`2A / 2B`) Moveable + Pop-Out Workspace:**
   - Replaced magnetic drag-and-drop tiles with clean, deterministic column swapping across **Part 1** (Channels, Voice Rooms & Hardware Dock), **Part 2** (`2A` Voice/Video Console + `2B` Chat Console), and **Part 3** (`Members` | `Files` switcher).
   - **Part 2 (`2A` & `2B`)** swaps vertically (`Top` ↔ `Bottom`) and pops out **individually** (`Stage` or `Chat`) or **combined together** (`All` / `Part 2`).
   - All OS pop-out windows (`Part 1`, `Part 2`, `Part 3`, `Stage`, `Chat`, `Files`, `Tile`) share free desktop window dragging, corner resize grips, **Pin On Top**, **Ghost Bar** (`0.04` opacity fade), **Ghost Click-Through**, and **Dock Back**.
2. **MacBook Camera / Live Video Preview Fix & TCC Entitlements:**
   - Eliminated synchronous `srcObject = null` resets during macOS `AVCaptureSession` camera warm-up and deferred disconnected `WKWebView` `<video>` `play()` calls via `requestAnimationFrame` (`SettingsModal`, `Quick Mirror Check`, in-call Stage, and Pop-Out windows).
   - Embedded `CFBundleIdentifier` (`io.nt98.console`) in `src-tauri/Info.plist` and automatic `Entitlements.plist` signing in `.cargo/config.toml` so macOS camera/mic/screen TCC permissions attach reliably.
3. **Symmetric Bottom Status Bar & Strict `Members` / `Files` Toggle:**
   - Pixel-locked the bottom Status Bar so Cell 2 (`Hover hint`) starts flush with the `#general >` input box and Cell 3 (`online / total`) ends flush with the `Send ↵` button across resizes, UI scaling (`80%–150%`), and column swaps.
   - Removed the `Split` mode in `RightDockPanel` and `PopoutShell` so the right dock strictly toggles between **Members** and **Files**.
4. **Call-Gated Camera / Screen Share & Reconnect Rate-Limit Hardening:**
   - Bottom-left **Camera** and **Screen Share** controls strictly require an active voice call (`callActive()`) before activating, and leaving a voice call tears down active camera/screen streams cleanly.
   - Bounded 60+-server reconnect presence/epoch bursts and prioritized active workspace & accepted DM tags ahead of cold servers in the relay/store pipeline.

---

## Downloads (`v0.5.3`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5003`):** [`NT98_0.5.3_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.3_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_windows_x64-setup.exe) · [`NT98_0.5.3_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.3_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_macos_aarch64.dmg) · [`NT98_0.5.3_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_macos_x64.dmg) · [`NT98_0.5.3_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.3_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_linux_amd64.AppImage) · [`NT98_0.5.3_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_linux_amd64.deb) · [`NT98_0.5.3_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/NT98_0.5.3_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/SHA256SUMS.txt)
