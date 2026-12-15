# AGORA98 (`NT98`) v0.5.8 — Cross-Engine Mac↔Windows High-Motion Streaming, 120Hz ProMotion Unlock, GPU DXGI/ScreenCaptureKit & 12/12 Verified Presets

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.8`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.8) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.8`

1. **Mac → Windows Stream Arrival & Zero-Stall Cross-Engine Renegotiation (`macOS WKWebView` ↔ `Windows WebView2 / Chromium`):**
   - Eliminated a 250ms SDP renegotiation storm (`5,971` offers in 23 minutes) that starved ICE/DTLS and blocked Mac → Windows screen shares from appearing on the receiver.
   - Fixed polite glare rollback (`signalingState === 'have-local-offer'`) to preserve `pendingNegotiation = true`, serialized per-sender `RTCRtpSender.setParameters`, and added bidirectional wire-verified **`stream_quality_contract` ↔ `stream_delivery_report`** verification with automatic keyframe/codec NACK recovery.
   - Made macOS native `ScreenCaptureKit` opt-in cleanly with a fail-fast `900ms` first-frame handshake that automatically falls back to zero-copy `getDisplayMedia` when macOS TCC blocks background screen capture.

2. **SFrame Audio/Video Replay-Window Isolation (Eliminating 80–95% Motion Frame Drops):**
   - Fixed a critical cross-engine SFrame E2EE bug where 50-pps zero-latency Opus audio and 60–120fps paced FU-A H.264 video shared a single 64-packet receiver replay window, causing audio to outrun paced high-motion video frames and drop 80–95% of motion video frames during Rocket League / fast browser scrolling.
   - Isolated receiver replay windows per media kind (`v:` vs `a:`) across both `RTCRtpScriptTransform` workers and `createEncodedStreams` while widening `SFrameReplayWindow` to `4,096` frames and preserving strictly monotonic global AES-128-GCM counters.

3. **Smooth Static → Rocket-League High-Motion Transitions (Zero Choppiness, Zero 3 Mbps Viewer Clamp, Zero 8-FPS Cap):**
   - Removed the viewer Answer SDP `x-google-max-bitrate=3000` ceiling that clamped remote screen streamers' hardware H.264 encoders to 3 Mbps.
   - Primed sender GCC bandwidth estimation (`x-google-start-bitrate = maxKbps` aligned with `PacedSender`) after DTLS/SCTP transport readiness so `GoogCcNetworkController::OnNetworkRouteChanged` never resets outbound BWE to `300 kbps`, while H.264 VBR naturally idles `< 1 Mbps` on static desktops and bursts instantaneously to `15–18 Mbps` on full-screen motion.
   - Upgraded H.264 `profile-level-id` negotiation to **RFC 6184 Level 5.2 (`34`)** with `level-asymmetry-allowed=1`, defaulted all 6 fixed presets (including `2560×1440@30` and `3440×1440@30`) to `contentHint = 'motion'` (`kRealtimeVideo`) to prevent Chromium's `kScreensharing` 8-FPS slide-mode `FrameDropper`, and set `0 ms` receiver playout delay hint.

4. **macOS Native 120Hz ProMotion WebKit Unlock & Windows GPU `IDXGIOutputDuplication` Capture:**
   - Disabled Apple WebKit's internal 60Hz cap (`PreferPageRenderingUpdatesNear60FPSEnabled = NO` via `respondsToSelector:`-guarded Objective-C FFI on `WKPreferences`) so 120Hz ProMotion Macs capture, encode, and render `1280×720 @ 120Hz` and `1680×720 @ 120Hz` at true **120 FPS**.
   - Replaced Windows CPU `BitBlt` screen capture with hardware D3D11 **`IDXGIOutputDuplication`** (`AcquireNextFrame` + dirty-rect metadata + `D3D11VideoProcessor` GPU scaling) plus binary ArrayBuffer Tauri IPC (`poll_native_capture_frame_bin` / `poll_native_capture_audio_bin`) and WebCodecs `MediaStreamTrackGenerator` delivery.

5. **12/12 Dual-Process Cross-Engine Physical High-Motion Verification Protocol (`npm run test:xengine`):**
   - Built [`scripts/verify-cross-engine-streaming-protocol.mjs`](https://github.com/EreaderSparrow/AGORA98/blob/main/scripts/verify-cross-engine-streaming-protocol.mjs) launching a real native **macOS `WKWebView`** binary against a real **Chromium/Blink** process over the Blind Relay (`12/12 PASS` across `1280×720@120`, `1680×720@120`, `1920×1080@60`, `2560×1080@60`, `2560×1440@30`, and `3440×1440@30` in both directions with hardware H.264 + SFrame E2EE + fullband stereo music audio).

---

## Downloads (`v0.5.8`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5008`):** [`NT98_0.5.8_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.8_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_windows_x64-setup.exe) · [`NT98_0.5.8_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.8_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_macos_aarch64.dmg) · [`NT98_0.5.8_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_macos_x64.dmg) · [`NT98_0.5.8_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.8_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_linux_amd64.AppImage) · [`NT98_0.5.8_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_linux_amd64.deb) · [`NT98_0.5.8_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/NT98_0.5.8_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.8/SHA256SUMS.txt)
