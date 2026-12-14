# AGORA98 (`NT98`) v0.5.6 — Q1 Zero-Stall 1080p60–4K240 Hybrid Streaming, HDR10 Color Pipeline & Broadcast Studio

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.6`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.6) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.6`

1. **Zero-Stall 1080p60–4K240 Hybrid GPU Screen Capture + Lock-Free 20 ms Stereo Audio Loopback:**
   - **Hybrid Zero-Copy GPU Video + Native Audio-Only Loopback:** Desktop `'auto'` capture now pairs true OS GPU zero-copy `getDisplayMedia` (`ScreenCaptureKit -> IOSurface -> VideoToolbox` on macOS, `DXGI` on Windows, `PipeWire` on Linux) with an isolated **Audio-Only Native Loopback** session (`CoreAudio-Tap-Only`, `WASAPI-Audio-Only`, `PipeWire-Audio-Only`), delivering locked 60–240 FPS hardware video and fullband 48 kHz stereo game audio simultaneously.
   - **Quartz Hardware Downscaler, Background Producer Worker & Raw Binary IPC:** Added Quartz `CGBitmapContext` direct `(dst_w, dst_h)` `RGBA8` scaling, a dedicated background capture worker thread (`nt98-cap-worker-*`), a **`1,500 ms` (`144,000`-sample) lock-free PCM ring** (desktop Rust + Android `MainActivity.kt`), raw zero-Base64 binary Tauri v2 IPC (`poll_native_capture_frame_bin` `0x4E543938` & `poll_native_audio_packet_bin` `0x4E544155`), and an independent **`20 ms` WebAudio pump** (`pollNativeScreenAudioOnlyPacket` on Android) so soundshare never stalls on video frames.

2. **RFC 3264 Offer/Answer SFrame Codec Symmetry (Mac <-> Android Interop Fix):**
   - Fixed asymmetric SDP codec negotiation (`resolveNegotiatedVideoCodecsFromDescriptions`) when a desktop peer offers `[AV1, HEVC, VP9, H264, VP8]` and a mobile peer answers `[VP8]` or `[H264]`, ensuring both peers resolve the exact same `primaryVideoMime` and bidirectional payload-type map for SFrame RFC 9605 delta frames without keyframe-only freezes.

3. **Un-Butchered 1080p60–4K Streaming & W3C `deviceMemory` Detection Fix:**
   - Corrected W3C `navigator.deviceMemory` low-RAM detection from `<= 8` (the browser-reported ceiling on 16–128 GB systems) to `<= 4`, fixed Android RAM classification for modern >=4.5 GB phones (`60 fps` recommended decode), and decoupled streaming resolution from the 2010 8 GB-RAM chat diet so streams are **never** silently clamped to 720p/30fps (`ecoDownscaleCapEnabled` defaults to **`OFF`**).

4. **Broadcast & Streaming Studio (`Settings -> 03 Streaming Studio`):**
   - **Profiles & Custom Presets:** 5 built-in profiles (*Competitive 1080p60* default baseline, *Cinema 4K60 HDR10*, *Esports 1440p120*, *Crisp Code & CAD 4:4:4*, *Metered Mobile Saver*) plus named custom preset save/apply/delete.
   - **HDR10 / HLG Color Pipeline & Stage Post-Processing:** `SDR 8-bit`, `HDR10 10-bit PQ`, `HLG 10-bit`, and `Auto Display EDR/HDR` (prioritizing 10-bit `profile-id=2` VP9/AV1/HEVC hardware codecs and `dynamic-range-limit: no-limit`), `Rec.709` / `Display-P3` / `Rec.2020`, `YUV 4:2:0` vs `4:4:4`, SDR fallback tone-mapping (`Reinhard`, `ACES Filmic`, `Hable`, `Hard Clip`), and receiver Contrast, Saturation, and zero-blur Crispness sliders.
   - **Bandwidth Limits & Live *"What Your Current Limits Entail"* Ledger:** Fine-grained sliders for Target Mbps, Peak Ceiling Mbps, Minimum Floor Mbps, Hard Session Upload Cap (Mbps), and Hourly Data Budget (GB/hr), `Capped VBR` / `Low-Latency VBR` / `Strict CBR` rate control, congestion sacrifice policy (`Lock 60+ FPS`, `Lock Pixel Sharpness`, `Balanced`), and a live entailment ledger computing exact **GB/hr**, **1.25× recommended ISP upload**, **Bits-Per-Pixel (BPP) quality tier**, **HDR10 banding warnings**, and time-to-cap.
   - **Encoder, Playout Latency & Soundshare Mix:** Custom `W × H` + `15–240 FPS` slider + Uncapped VRR, GOP keyframe interval (`0.5s–10s`), Temporal SVC (`Auto`, `L1T3`, `L1T2`, `Off`), receiver playout jitter buffer (`0–250 ms`), configurable perceptual static-screen saver sliders, independent **`64–510 kbps` stereo Opus soundshare**, incoming stream mix (`0–200%`), and automatic voice-activity ducking (`0–80%`).

---

## Downloads (`v0.5.6`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 5006`):** [`NT98_0.5.6_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.6_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_windows_x64-setup.exe) · [`NT98_0.5.6_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.6_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_macos_aarch64.dmg) · [`NT98_0.5.6_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_macos_x64.dmg) · [`NT98_0.5.6_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.6_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_linux_amd64.AppImage) · [`NT98_0.5.6_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_linux_amd64.deb) · [`NT98_0.5.6_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/NT98_0.5.6_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.6/SHA256SUMS.txt)
