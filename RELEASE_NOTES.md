# AGORA98 (`NT98`) v0.5.4 — macOS Live Video Fix, Column-Locked Dynamic StatusBar, Live Preview Deck & Multi-Relay WebSocket Pool

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.4`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.4) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.4`

1. **macOS `WKWebView` Live Camera Preview Fix (Pixel & Motion Verified):**
   - Replaced template-cloned `<video>` creation (`Document::templateDocument()`) with live-document `<Dynamic component="video">` creation, gating `srcObject` assignment strictly until `el.isConnected === true` and guarding `readyState === 0` `autoplay` transitions so `MediaPlayerPrivateMediaStreamAVFObjC` renders real camera frames immediately on macOS.
   - Bounded `AudioContext.resume()` waits in `VoiceEngine` & `deviceManager` so macOS `WKWebView` never stalls `startVideoCall()` before enabling the camera, auto-healed stale persisted `cameraDeviceId` constraints, and fixed compact PiP tile `min-height` clipping.
2. **Column-Locked Dynamic 4-Zone `StatusBar`:**
   - Strictly tracks the exact `left` (`x`) position, `width`, and dynamic column order of **`GuildRail`** (`v0.5.4`), **`part1`** (Relay / Social Standby status), **`part2`** (Hover control hint + Online member count), and **`part3`** (`RAM · CPU · UI Scale%`) via `ResizeObserver` + `getBoundingClientRect()` across all 6 column permutations, splitter drags, collapsed expander rails, and Home/Friends view.
3. **Live Preview Deck Redesign (`0`, `1`, `2`, `3–4`, `5+` Simultaneous Chatters):**
   - Removed default placeholder text: displays **3 centered static dots (`...`)** when idle, animates 3 dots only during active typing and freezes to static 3 dots after `>1.2s` mid-sentence pause.
   - Disabled vertical scrolling (`no scroll-down`) and added per-slot **dynamic invisible offscreen measurement containers** that keep `@username : ` pinned cleanly on the left while **head-truncating characters from the start of the message** using Unicode grapheme segmentation.
   - Splits dynamically across multiple chatters: **2** -> Top/Bottom horizontal halves (`1px solid #2b2b2b`), **3–4** -> vertical side-by-side columns with automatic font scaling, and **5+** -> Win98/CRT `IRQ_09 // KEYBOARD_STAMPEDE.EXE` retro meme overlay that clears immediately below 5 chatters.
4. **Multi-Relay Connection Pool, Cloudflare Durable Object WebSocket Hibernation (`v1.3.0`) & DataChannel Offload:**
   - Supports simultaneous Social + per-server Hosted Relay slots, WebSocket Hibernation (`/v1/blind/ws` in `deploy/cloudflare-worker`), LAN IPv4 local relay advertising in `commands.rs`, DataChannel-first keystroke & `nt98-ctrl` presence offload, and cancelled stale background probe loops cleanly.

---

## Downloads (`v0.5.4`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5004`):** [`NT98_0.5.4_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.4_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_windows_x64-setup.exe) · [`NT98_0.5.4_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.4_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_macos_aarch64.dmg) · [`NT98_0.5.4_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_macos_x64.dmg) · [`NT98_0.5.4_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.4_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_linux_amd64.AppImage) · [`NT98_0.5.4_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_linux_amd64.deb) · [`NT98_0.5.4_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/NT98_0.5.4_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.4/SHA256SUMS.txt)
