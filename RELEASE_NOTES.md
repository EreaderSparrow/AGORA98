# AGORA98 (`NT98`) v0.5.1 — Cross-Platform UI Overhaul, Unified Dock, Menu Cleanup & Android Mobile Polish

**Repository:** [https://github.com/EreaderSparrow/AGORA98](https://github.com/EreaderSparrow/AGORA98) · **Release:** [`v0.5.1`](https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.1) · **Live Global Blind Relay + Anycast TURN:** [`https://relay.agora98.workers.dev`](https://relay.agora98.workers.dev/health)

**AGORA98 (`NT98` / `nt98-console`)** is a zero-trust, end-to-end encrypted (E2EE) voice, high-FPS screen-share, and real-time console chat platform engineered in **Tauri v2 (Rust) + SolidJS** with a strict `0px` right-angle **Windows 98 Pitch-Black** aesthetic across **Windows, macOS, Linux, and Android** (iOS/iPadOS excluded).

---

## What's New in `v0.5.1`

1. **Desktop Minimum Window Lock & macOS / Windows Chrome Polish (`960×600` Floor):**
   - Enforces a `960×600` minimum desktop window across **Windows, macOS (`tauri.macos.conf.json` RFC 7396 merge), and Linux** so desktop windows never collapse or morph into mobile phone layouts when narrowed.
   - Reserves clean padding for native macOS overlay traffic lights, keeps desktop titlebar drag & window controls accessible even over modal backdrops, and routes Windows/Linux `Close-to-Tray` cleanly through native window close handling.
2. **Unified User Profile + Hardware Dock & Universal Status Switcher (`UserProfileHardwareDock.tsx`):**
   - Both **Servers** and **Home / Private Messages** share the exact same bottom-left user control dock featuring your avatar, `@handle`, universal **Presence Status selector** (`Online`, `Idle`, `Do Not Disturb`, `Invisible`), quick `Mic ▾`, `Spk ▾`, `Cam ▾` pickers, a direct **`🖥` Screen Share** toggle, and **`⚙` Settings**.
3. **Decluttered Headers, Permanent Collapsible Right Panel & Unified Private DM Layout (`ConsoleViewport.tsx`, `HomeHubView.tsx`):**
   - Removed redundant `Voice`, `Video`, `Screen`, `Files`, and `Members` header buttons inside server channels—click any voice room to join calls, toggle Camera/Screen Share anytime from the bottom-left dock, and use the permanent right-side **`Members / Participants + P2P File Share`** panel (`»` / `«` collapsible to the right edge) across both **Servers** and **Private DMs**.
   - Private DM headers now feature a single dedicated **`📞 Call`** (`☎ End Call`) button in the top-right corner.
4. **Live Preview Deck Auto-Scroll & Uncropped 16:9 / Native Video Stage:**
   - Fixed bottom-line clipping in **Live Preview Deck** so wrapped multi-line keystroke previews stay scrolled cleanly to the active typing line.
   - Docked horizontal Call Controls cleanly below `object-fit: contain` `16:9` / native-ratio camera & screen share streams with `960×600` × `150%` UI Scale protection.
5. **Cohesive Top Menus (`MenuBar.tsx`) & Multi-Window Pop-Out Routing (`PopoutShell.tsx`):**
   - Overhauled **`File`**, **`View`**, **`Servers`**, **`Voice & Video`**, **`Tools`**, and **`Help`** dropdowns into practical desktop actions (hardware & screen-share defaults, RNNoise/AEC3/AGC toggles, identity JSON backup, relay/TURN & MLS key inspector, zoom & panel toggles).
   - Fixed popped-out DM/channel chat routing (`byTargetId` + `channelId`), added a SouthEast resize grip, fixed theme-aware `[data-accent='classic']` / `Amber` / `Monochrome` tokens, and added crisp Win98 `0px` `<select>`, checkbox, and slider styling.
6. **Android Mobile App Fixes (`MainActivity.kt`, `AndroidManifest.xml`, `MobileAppShell.tsx`):**
   - Enforced dark-bar light icons (`SystemBarStyle.dark`), edge-to-edge system bar & landscape `displayCutout` insets (`shortEdges`), single-consumed IME keyboard padding (`WindowInsetsCompat.CONSUMED`), `android.permission.CAMERA`, persistent soft keyboard on chat `Send`, portrait↔landscape height reset, auto-appearing `🔄 Flip` camera control, and hardware Back button handling across modals, sheets, and focused call video tiles.

---

## Downloads (`v0.5.1`)

- **Android 10+ (Universal APK — `arm64-v8a` & `x86_64`, `versionCode 6`):** [`NT98_0.5.1_android_universal.apk`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_android_universal.apk)
- **Windows (`x64`):** [`NT98_0.5.1_windows_x64-setup.exe`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_windows_x64-setup.exe) · [`NT98_0.5.1_windows_x64.msi`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_windows_x64.msi)
- **macOS (`Apple Silicon` & `Intel`):** [`NT98_0.5.1_macos_aarch64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_macos_aarch64.dmg) · [`NT98_0.5.1_macos_x64.dmg`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_macos_x64.dmg) · [`NT98_0.5.1_macos_aarch64.app.tar.gz`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_macos_aarch64.app.tar.gz) *(Run `xattr -cr /Applications/NT98.app` once after dragging to Applications on ad-hoc signed builds.)*
- **Linux (`x86_64`):** [`NT98_0.5.1_linux_amd64.AppImage`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_linux_amd64.AppImage) · [`NT98_0.5.1_linux_amd64.deb`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_linux_amd64.deb) · [`NT98_0.5.1_linux_x86_64.rpm`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/NT98_0.5.1_linux_x86_64.rpm)
- **SHA-256 Checksums:** [`SHA256SUMS.txt`](https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.1/SHA256SUMS.txt)
