# AGORA98 (`NT98`) v0.5.2 — Full-Stack Unification, 3-Tab Mobile Shell, Pairwise E2EE & AudioWorklet WebRTC

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.2`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.2) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.2`

1. **Unified 3-Tab Android Mobile Shell + Contextual Call Sheet (`MobileAppShell.tsx`, `MainActivity.kt`, `Nt98VoiceForegroundService.kt`):**
   - Collapsed the repetitive 5-tab mobile bar (`Friends | DMs | Servers | Call | Profile`) into **`Messages | Servers | You`**, unifying `Chats` (`dmThreadsAll()`), `Friends` (`all`/`online`), and `+ Add` under **`Messages`** and replacing the dead idle `Call` tab with a full-screen **Contextual Expandable Call Sheet** + persistent **48 px Mini-Call Bar**.
   - Fixed mobile DM Voice/Video buttons (`callFriend`), added Android `AudioManager` **Speakerphone ↔ Earpiece ↔ Bluetooth** audio route switching (`BLUETOOTH_CONNECT`), hardened Android 14/15 `FOREGROUND_SERVICE_TYPE_MICROPHONE` call keepalive, and upgraded mobile camera flip to single-pass `replaceTrack`.
2. **Pairwise X25519 Friend/DM E2EE, 1-on-1 Call Ringing & Room-Scoped WebRTC Isolation (`callAndSocialDomain.ts`, `consoleStore.ts`, `IncomingCallBanner.tsx`):**
   - Replaced asymmetric single-secret friend links and server-carried DM history leaks with deterministic **Ed25519 + X25519 pairwise ECDH** friend handshakes (`friend-inbox:*`), symmetric `dm:<a>:<b>` channels, and a full 1-on-1 **`call_ring` → `call_accept` → `call_decline` → `call_hangup`** call lifecycle with a global incoming call banner & chime.
   - Strictly scoped WebRTC audio, camera, and screen tracks to peers inside the active `connectedVoiceRoomId()` (zero cross-room bleed and zero dual-audio echo).
3. **WebRTC AudioWorklet DSP, Sharp Detail Screen Share, SFrame Frame E2EE & Real Telemetry (`webrtcPeerMesh.ts`, `liveMediaWebAudio.ts`, `deviceManager.ts`):**
   - Replaced main-thread `ScriptProcessorNode` mic processing with a dedicated **`AudioWorkletNode`** (`2.67 ms` quantum, smooth `+12 dB` capped AGC, native `AEC`/`NS`/`AGC`, mono XLR-safe capture) and routed remote WebRTC audio through `RemoteVoicePlayer` (`0%–200%` gain boost + 20 Hz VU meters).
   - Fixed WebRTC glare rollback crashes, post-glare trickle-ICE blackholes, and dropped mid-call `onnegotiationneeded` renegotiations; eliminated the parallel `MediaRecorder` double-encode on screen share; enabled `contentHint = 'detail'` + `'maintain-resolution'` for sharp 1080p/1440p screen text; added `getDisplayMedia` system audio capture, `setCodecPreferences`, WebRTC Encoded Transform SFrame E2EE, and 1 Hz `pc.getStats()` telemetry.
4. **Unified Desktop 3-Column Shell, Pop-Outs & WCAG Polish (`App.tsx`, `HomeHubView.tsx`, `PanelSplitter.tsx`, `PopoutShell.tsx`, `SettingsModal.tsx`):**
   - Unified Home/DM and Server workspaces onto identical left-sidebar collapse/splitter geometry (eliminating the 46 px jump and preserving active calls across views), fixed `PanelSplitter` flex-order sizing, wired `[Split | Members | Files]` Right Dock tabs, added `IntersectionObserver` read receipts & interactive file/stage controls in `PopoutShell`, completed v4 Identity Backup export/import (`servers`, `workspaces`, `friends`, `dms`), and raised `--nt98-ui-dim` WCAG contrast + `:focus-visible` keyboard outlines.
5. **Native Rust/Tauri Systems & Relay Hardening (`state.rs`, `commands.rs`, `lib.rs`, `nt98-relayd`, `cloudflare-worker`):**
   - Replaced hardcoded `34.2 MB / 0.21%` metrics with real OS RSS & CPU sampling, added positional P2P chunk disk write IPC (`0 MB` WebView Blob buffering), fixed duplicate desktop tray icons and `one_click_setup_local_relay` (`NT98_HOST`/`NT98_PORT`), closed fail-open `mls_commit`, verified Ed25519 receipt signatures, rate-limited Cloudflare TURN minting, and fixed the `nt98-relayd` UTF-8 `percent_decode` slice panic + `ice-servers`/`p2p_chunk_ready` wire parity.

---

## Downloads (`v0.5.2`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 7`):** [`NT98_0.5.2_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.2_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_windows_x64-setup.exe) · [`NT98_0.5.2_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.2_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_macos_aarch64.dmg) · [`NT98_0.5.2_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_macos_x64.dmg) · [`NT98_0.5.2_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.2_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_linux_amd64.AppImage) · [`NT98_0.5.2_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_linux_amd64.deb) · [`NT98_0.5.2_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/NT98_0.5.2_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.2/SHA256SUMS.txt)
