# AGORA98 (`NT98`) v0.5.7 — Built-In Source Picker, 6 Fixed Locked Stream Presets, Music-Grade Audio, Zero-Stall Popout, Social Sync & Call Telemetry

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.7`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.7) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.7`

1. **Built-In NT98 Source Picker (No More Microsoft Edge WebView2 OS Picker Popups):**
   - Redesigned the Start Screen Share launcher with **Screens / Displays** and **Applications / Windows** tabs, live native preview thumbnails (`capture_native_target_thumbnail_bin`), automatic Primary Display selection on desktop, and an explicit **OS Picker (Fallback)** button for Wayland/browser fallback.

2. **6 Exact Fixed, Locked Stream Presets (Zero Resolution or FPS Stepping Down) + Non-1080p Receiver Fix:**
   - Locked presets across 16:9 and 21:9 ultrawide: **`1280×720 @ 120Hz`**, **`1680×720 @ 120Hz`**, **`1920×1080 @ 60Hz`**, **`2560×1080 @ 60Hz`**, **`2560×1440 @ 30fps`**, and **`3440×1440 @ 30fps`** with `degradationPreference = 'maintain-resolution'`, `scaleResolutionDownBy = 1.0`, no temporal SVC halving, and no 60↔10 FPS flip-flopping.
   - Prioritized hardware **`video/H264` (highest `profile-level-id` Level 5.2/5.1 first)** with `level-asymmetry-allowed=1`, flexible capability intersection, AV1 multi-tile OBU LEB128 SFrame framing, and dynamic VP9 uncompressed header parsing so all 6 resolutions render pixel-for-pixel cleanly on receivers.
   - Removed high `x-google-min-bitrate=4500` / `start=15000` SDP floors in favor of Discord-style content-adaptive VBR (`min=150 kbps`, `start=1200 kbps`, `contentHint='detail'`), plus added Windows WebView2 GPU encoder flags and cached/scaled native GDI capture.

3. **Music-Grade Fullband Stereo Stream Audio & Strict Audio ON/OFF Toggle:**
   - Eliminated bare `audio: true` fallbacks that enabled voice AEC/NS/AGC + mono downmix, upgraded screen audio Opus SDP to fullband CELT stereo (`320–510 kbps`, `48 kHz`, `ptime=20`, `usedtx=0`, `useinbandfec=0`) with receiver bitrate preservation (`preserveHigherBitrate: true`), set default music ducking to `0%`, added Windows 10/11 **WASAPI Process Loopback self-PID exclusion**, and upgraded Rust resampling + normalized 5.1/7.1 downmix.
   - Fixed the inverted preset audio toggle bug and mid-stream Audio OFF teardown so selecting **No Audio** strictly strips audio tracks, stops OS loopback, and removes the WebRTC audio sender.

4. **Instant Zero-Stall Popout Video & 900 MB RAM Leak Elimination:**
   - Fixed the 3–5 second popout black screen + play button stall (`--autoplay-policy=no-user-gesture-required` on Windows WebView2, gestureless playback on macOS WKWebView, synchronous `muted`/`playsinline`/`autoplay` attributes before `srcObject`, pre-registered popout stream handoff, and immediate `requestFrame()` kick).
   - Lazy-loaded `MainConsoleApp` so popout windows never duplicate `consoleStore`/`LiveRelayClient`/`WebRtcPeerMesh`; removed redundant hidden `<video>` decoders; zeroed canvases, executed `pause()`/`srcObject = null`/`load()` on media teardown, terminated idle SFrame workers, and wired `stop_all_native_capture_sessions` + Rust buffer drop/shrink on stream stop.

5. **Friends Inside Servers, Non-Friend Server Voice Audio & Asymmetric Acceptance Fixes:**
   - Implemented `WebRtcPeerMesh.getPeerCallRoomId` + `callRoomId` stream tagging and ensured active voice `presence_announce` always fans out to the blind relay so non-friends in the same server hear each other immediately.
   - Re-signed `cachedSelfDhSigHex` on handle changes, routed `friend_handshake` across shared server `ws-ctrl:<serverId>` channels, made `friend_handshake` replayable for offline/reconnecting peers, auto-replied `'accept'` when already `'accepted'` to cure one-sided friendships, added wire notifications on cancel/remove, and added **Resend**/**Cancel** UI controls with inline error feedback.

6. **Live Process-Tree Resource Usage Indicator & Persistent Call/Stream Telemetry Logger:**
   - Wired continuous 2s `ipcGetRuntimeTelemetry()` polling, widened StatusBar `part3` geometry, and upgraded Rust OS telemetry to sum self + child WebView processes (Windows `msedgewebview2.exe` tree, macOS `ri_phys_footprint`, Linux `/proc` tree, Android `smaps_rollup` + FGS).
   - Added a zero-plaintext, bounded **Call & Stream Telemetry Logger** persisting rotating JSONL logs to `<app_data_dir>/logs/nt98-call-telemetry.jsonl`, inspectable/copyable directly in **Settings → Gaming & Performance → Advanced Diagnostics**.

---

## Downloads (`v0.5.7`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5007`):** [`NT98_0.5.7_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.7_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_windows_x64-setup.exe) · [`NT98_0.5.7_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.7_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_macos_aarch64.dmg) · [`NT98_0.5.7_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_macos_x64.dmg) · [`NT98_0.5.7_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.7_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_linux_amd64.AppImage) · [`NT98_0.5.7_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_linux_amd64.deb) · [`NT98_0.5.7_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/NT98_0.5.7_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.7/SHA256SUMS.txt)
