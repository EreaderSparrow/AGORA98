# AGORA98 (`NT98`) v0.5.5 — Native OS Screen & Audio Capture, RFC 9420 Wire TreeKEM, Universal Pure-TS QR Decoder & 2010 8GB-RAM Hardware Diet

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.5`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.5) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.5`

1. **Cross-OS Native Screen & Isolated Audio Capture Daemon + 64×64 Tile-Delta Static-Frame Gate:**
   - **Windows (`Win32/GDI + COM WASAPI Loopback`):** Live monitor/window enumeration (`EnumDisplayMonitors`, `EnumWindows`) and RAII GDI DIB capture (`PrintWindow`/`BitBlt`) paired with WASAPI loopback 48 kHz stereo PCM audio.
   - **macOS (`CoreGraphics + CoreAudio Tap`):** Native display & window capture via `CoreGraphics` (`CGDisplayCreateImage` / `CGWindowListCreateImage`) with dynamic `dlopen` CoreAudio process probing and macOS 14.2+ `AudioHardwareCreateProcessTap` isolated audio loopback (with clean video-only fallback on older macOS).
   - **Linux (`X11 + PipeWire/PulseAudio Monitor`):** Dynamic `libX11.so.6` window/display capture (`XGetImage` + non-fatal error guard) paired with bounded `parec`/`pw-cat --record` 48 kHz stereo monitor loopback.
   - **Android (`MediaProjection + Echo-Excluded AudioPlaybackCapture`):** Android 14/15/16-safe foreground service latch (`Nt98VoiceForegroundService` upgrading to `FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION` strictly after user `RESULT_OK` consent), `ImageReader` RGBA_8888 capture, and API 29+ `AudioPlaybackCapture` with `excludeUid(Process.myUid())` so teammates never hear echo.
   - **64×64 Perceptual Tile-Delta Gate & Zero-Alloc JS Client:** Skips scaling and base64 emission on unchanged screens (`status: "unchanged"`) while draining bounded 200 ms stereo PCM rings; `NativeOsCaptureClient` reuses a single `ImageData` scratch buffer, backs off static polling to ~13.9 Hz (`72 ms`), and drives `canvas.captureStream(0)` + `requestFrame()` only on changed frames.

2. **Full RFC 9420 Wire TreeKEM + RFC 9180 X25519 HPKE Forward Exclusion & Concurrent `409` Rebase:**
   - Replaced static shared-secret channel evolution with full **RFC 9420 left-balanced binary `RatchetTree` + §4.1.1 resolution** and **RFC 9180 Base-mode HPKE (`DHKEM(X25519, HKDF-SHA256)` + `HKDF-SHA256` + `AES-128-GCM`)** across `src/crypto/wireTreeKem.ts`, `src-tauri/src/crypto/mls_engine.rs`, `server/nt98-wire-ref.mjs`, `LiveRelayClient`, and `consoleStore`.
   - **Cryptographic Forward Exclusion on Kick:** Removing a member blanks the evicted leaf and its `directPath` ancestors before `UpdatePath` sealing, ensuring evicted peers (even holding all prior leaf/ancestor keys and the wire commit ciphertext) cannot decrypt `epoch + 1` messages, SFrame media frames, or P2P chunks, while immediately purging & zeroizing expelled client state.
   - **Concurrent `409 CAS_EPOCH_CONFLICT` Rebase:** Non-mutating `createTreeKemCommit` / `applyTreeKemCommit` transitions automatically apply the winning commit to `E + 1`, rebase pending proposals, and retry at `E + 1 -> E + 2`.

3. **Universal Pure-TS ISO/IEC 18004 Reed-Solomon QR Decoder:**
   - Built a zero-dependency pure-TypeScript QR decoder (`src/crypto/pureQrDecoder.ts`) supporting Versions 1–25, EC levels `L/M/Q/H`, masks `0–7`, Numeric/Alphanumeric/Byte/ECI modes, adaptive 8×8 local thresholding + Otsu + despeckle, projective homography resampling, and full **GF(256) (`0x11d`) Reed-Solomon syndrome + Berlekamp-Massey + Chien + Forney** error correction.
   - Enables camera & image QR scanning (`nt98-pair://v1` device transfer and `nt98-xfer://v1` invites) universally on macOS `WKWebView`, Linux `WebKitGTK`, Windows, and Android where native `BarcodeDetector` is unavailable.

4. **2010 8GB-RAM Hardware Diet & Perceptual Video Bandwidth Saver:**
   - **-79.8% Entry JS Bundle:** Code-split all 8 heavy modals/platform shells behind Solid `lazy()` + `<Suspense>` and isolated `manualChunks`, shrinking initial desktop entry JS from `1,257.75 kB` (`363.75 kB` gzip) down to `253.84 kB` (`73.86 kB` gzip) with zero circular or >500 kB chunks.
   - **Windowed Chat DOM & Eco LRU:** Caps rendered chat rows to the latest `80` messages (`+80` incremental reveal + `content-visibility: auto`), adds hardware-detected **Eco / Low-RAM Mode (`Auto / ON / OFF`)** capping background channel arrays at `120` messages (with full encrypted snapshot hydration on demand) and zeroizing evicted `EpochKeys` beyond the 3-epoch window.
   - **-65.0% Static 4K Video Bandwidth Saver & -93.5% PiP Popout Loopback Diet:** `PerceptualVideoOptimizer` keeps **100% native resolution (`scaleResolutionDownBy: 1.0`, `maintain-resolution`)** while dropping static-screen bitrate by `65%` at `10 fps` and snapping back to `60+ fps` in `<1 ms` on motion; `PopoutShell` scales loopback video bitrates/resolution proportionally to child viewport size (`-93.5%` normal PiP, `-95.5%` Eco PiP, `-99.4%` occluded).

---

## Downloads (`v0.5.5`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5005`):** [`NT98_0.5.5_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.5_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_windows_x64-setup.exe) · [`NT98_0.5.5_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.5_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_macos_aarch64.dmg) · [`NT98_0.5.5_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_macos_x64.dmg) · [`NT98_0.5.5_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.5_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_linux_amd64.AppImage) · [`NT98_0.5.5_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_linux_amd64.deb) · [`NT98_0.5.5_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/NT98_0.5.5_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.5/SHA256SUMS.txt)
