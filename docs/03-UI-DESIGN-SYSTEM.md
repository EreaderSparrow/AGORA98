# NT98 (`nt98-console`) — UI Design System & Gaming UX Specification

**Document ID:** `NT98-SPEC-03`  
**Aesthetic Codename:** *Windows 98 Pitch-Black Edition + Retro Terminal Console*  
**Frontend Runtime:** Tauri v2 + SolidJS (Zero-VDOM Fine-Grained Signals) + Pure CSS Custom Properties  
**Target Platforms:** **Windows, macOS, Linux, Android** *(iOS / iPadOS / tvOS / visionOS explicitly excluded)*  
**Gaming Resource Envelope:** `< 45 MB` Idle/Tray RAM | `< 0.5%` Active Voice+Chat Background CPU | `0.0%` Minimized GPU  

---

## 1. Design Philosophy & Gaming UX Mandate

**NT98** rejects modern electron/web-chat bloat—translucent frosted glass (`backdrop-filter: blur()`), multi-layer Gaussian drop shadows, rounded pill avatars, React Virtual-DOM garbage-collection spikes, and telemetry-heavy animation loops—in favor of two timeless, high-signal visual paradigms fused into one cohesive engineering system:

1. **Windows 98 Pitch-Black Edition Chrome (`USER32` / `COMCTL32` Tactile Geometry):**
   - Every window frame, toolbar button, split-pane divider, modal dialog, tree node, and scrollbar adheres strictly to classic 1998 Microsoft Windows 2-pixel dual-ring bevel geometry (`outset` raised surfaces and `inset` recessed wells), re-engineered around an OLED/IPS pitch-black surface palette (`#000000`, `#0d0d0d`, `#141414`) with crisp `#3a3a3a` / `#242424` upper-left bevel highlights and `#0a0a0a` / `#000000` lower-right bevel shadows.
   - **Zero Rounded Corners Anywhere (`0px` Invariant):** Every single element in the DOM enforces `border-radius: 0px !important`. Beyond authentic 1998 visual sharpness, axis-aligned `0px` rectangles allow OS/browser GPU compositors (DirectComposition, CoreAnimation, Wayland/WebRender, Skia Vulkan) to batch quads with zero anti-aliased signed-distance-field (SDF) mask passes.
2. **CRT Phosphor Terminal Console (`P31 Green` + `P3 Amber` + `Win98 Silver`):**
   - Inside recessed `#000000` (`--nt98-bg-void`) console wells, human communication is rendered with IRC/Quake-console information density (`[14:32:09] <@user> message`) paired with real-time, character-by-character unreliable UDP/SCTP keystroke streaming (`ordered: false, maxRetransmits: 0`) in a prominent bottom **Live Preview Deck**.

### 1.1 Strict Platform Target Matrix (Non-iOS Mandate)

Per `INTERFACE_CONTRACTS.md` Section 1, the NT98 UI Design System targets **desktop and open mobile gaming OSes exclusively**:

| Platform | Windowing & WebView Host | Chrome & Input Adaptation | Status |
| :--- | :--- | :--- | :--- |
| **Windows 10 / 11** | Tauri v2 + WebView2 (`decorations: false`, `DWMWCP_DONOTROUND`) | Custom `22px` Win98 caption bar, `4px` resize hit-borders, `TrySuspend()` zero-VRAM tray mode, WASAPI Process Loopback selector | **Supported (Tier 1)** |
| **macOS 13+** | Tauri v2 + WKWebView (`decorations: false`, square `NSWindow`) | Native traffic lights hidden in favor of Win98 `[ _ ] [ □ ] [ X ]` caption controls, integer Retina `2x` pixel scaling, ScreenCaptureKit app selector | **Supported (Tier 1)** |
| **Linux (X11 / Wayland)** | Tauri v2 + WebKitGTK (`decorations: false`, zero compositor blur) | Client-side Win98 frame, DMA-BUF zero-copy preview, PipeWire node audio picker | **Supported (Tier 1)** |
| **Android 10+** | Tauri v2 Mobile + Android WebView + NDK Foreground Service | Edge-to-edge `#000000` console, slide-out `0px`-bevel Server Drawer, `36px` coarse-pointer Win98 buttons, `visualViewport` IME docking for Live Preview Deck | **Supported (Tier 1)** |
| **iOS / iPadOS** | *None (`#[cfg(target_os = "ios")] compile_error!`)* | **Explicitly excluded** — zero WebKit-iOS elastic bounce hacks, zero Safe-Area notch padding, zero ReplayKit/UDP background compromises | **EXCLUDED** |

---

## 2. Complete CSS Custom Properties Token Sheet (`tokens.css`)

All CSS custom properties are prefixed with `--nt98-` and match `INTERFACE_CONTRACTS.md` Section 7, `src/styles/tokens.css`, and `prototype/nt98-live-demo.html` 100%.

### 2.1 Production `:root` Token Declaration

```css
/* ============================================================================
 * NT98 DESIGN TOKENS — Windows 98 Pitch-Black Edition + Terminal Console
 * Canonical Source of Truth (docs/03-UI-DESIGN-SYSTEM.md <-> src/styles/tokens.css)
 * ============================================================================ */

:root {
  /* --- 1. Pitch-Black Surface Hierarchy --- */
  --nt98-bg-void: #000000;          /* Console scrollport, Live Preview Deck, recessed input wells */
  --nt98-bg-surface: #0d0d0d;       /* Main window ThreeDFace, sidebars, dialogs, menu & status bars */
  --nt98-bg-raised: #141414;        /* Raised button faces, active tabs, table/modal headers */
  --nt98-bg-hover: #1c1c1c;         /* Crisp integer step hover background for menu/tree items */
  --nt98-bg-selected: #002b12;      /* Selected channel/tree row fill (deep P31 phosphor green) */
  --nt98-bg-selected-amber: #2b1d00;/* Selected warning / active P2P / encoder card tint */
  --nt98-bg-dither-a: #0d0d0d;      /* Scrollbar track checkerboard pixel A */
  --nt98-bg-dither-b: #1a1a1a;      /* Scrollbar track checkerboard pixel B */

  /* --- 2. Authentic 1px/2px Win98 Bevel Highlights & Shadows --- */
  --nt98-bevel-light: #3a3a3a;      /* Top/Left outer 1px highlight (ThreeDHighlight) */
  --nt98-bevel-mid: #242424;        /* Top/Left inner 1px highlight (ThreeDLightShadow) */
  --nt98-bevel-dark: #0a0a0a;       /* Bottom/Right inner 1px shadow (ThreeDShadow) */
  --nt98-bevel-deep: #000000;       /* Bottom/Right outer 1px hard black edge (ThreeDDarkShadow) */

  /* Pre-composed Zero-Blur Pixel Bevel Box-Shadows */
  --nt98-shadow-outset:
    inset 1px 1px 0px var(--nt98-bevel-light),
    inset -1px -1px 0px var(--nt98-bevel-deep),
    inset 2px 2px 0px var(--nt98-bevel-mid),
    inset -2px -2px 0px var(--nt98-bevel-dark);

  --nt98-shadow-outset-thin:
    inset 1px 1px 0px var(--nt98-bevel-light),
    inset -1px -1px 0px var(--nt98-bevel-dark);

  --nt98-shadow-inset:
    inset 1px 1px 0px var(--nt98-bevel-dark),
    inset -1px -1px 0px var(--nt98-bevel-light),
    inset 2px 2px 0px var(--nt98-bevel-deep),
    inset -2px -2px 0px var(--nt98-bevel-mid);

  --nt98-shadow-inset-thin:
    inset 1px 1px 0px var(--nt98-bevel-dark),
    inset -1px -1px 0px var(--nt98-bevel-light);

  --nt98-shadow-window:
    inset 1px 1px 0px var(--nt98-bevel-mid),
    inset -1px -1px 0px var(--nt98-bevel-deep),
    inset 2px 2px 0px var(--nt98-bevel-light),
    inset -2px -2px 0px var(--nt98-bevel-dark),
    4px 4px 0px #000000;            /* Hard 0px-blur pixel drop shadow for floating modals */

  /* --- 3. Terminal Phosphor Accents & Classic Win98 Silver --- */
  --nt98-accent-green: #00ff66;     /* Primary P31 phosphor: Live Preview Deck, Single ✓, E2EE lock */
  --nt98-accent-green-dim: #00993d; /* Muted phosphor borders, verified badges, dim meters */
  --nt98-accent-green-glow: rgba(0, 255, 102, 0.45); /* Scoped strictly to Live Preview Deck text */
  --nt98-accent-amber: #ffb000;     /* P3 amber: MLS epoch warnings, HW encoder stats, active P2P/voice */
  --nt98-accent-amber-dim: #996900; /* Dim amber border / inactive warning accent */
  --nt98-text-silver: #c0c0c0;      /* Classic Win98 silver historic message text & control labels */
  --nt98-text-bright: #e6e6e6;      /* Active input text, dialog titles, highlighted values */
  --nt98-text-historic-alt: #9e9e9e;/* Secondary historic console system text */
  --nt98-text-muted: #7a7a7a;       /* Historic [HH:MM:SS] timestamps, <@user> delimiters, byte labels */
  --nt98-text-disabled: #4a4a4a;    /* Disabled Win98 embossed button/menu label */

  /* --- 4. Semantic Status & Cryptographic State Colors --- */
  --nt98-status-online: #00ff66;    /* Authenticated MLS peer active */
  --nt98-status-voice: #00ff66;     /* SFrame voice speaker VAD gate open */
  --nt98-status-warning: #ffb000;   /* Packet reorder spike / key rotation in progress */
  --nt98-status-danger: #ff3333;    /* SFrameAuthFailed, MlsEpochMismatch, [ABORT SEED], Mic Muted */
  --nt98-status-danger-bg: #290000; /* Danger button / alert banner background */
  --nt98-status-cyan: #00e5ff;      /* Direct iroh QUIC P2P hole-punch & BLAKE3 Bao hash indicator */

  /* --- 5. Classic Win98 Titlebar Gradients --- */
  --nt98-titlebar-active: linear-gradient(90deg, #002b12 0%, #000000 100%);
  --nt98-titlebar-active-modal: linear-gradient(90deg, #003818 0%, #001207 65%, #000000 100%);
  --nt98-titlebar-inactive: linear-gradient(90deg, #1f1f1f 0%, #0d0d0d 100%);

  /* --- 6. Typography & Mandatory Font Hierarchy --- */
  --nt98-font-mono: 'Fixedsys Excelsior 3.01', 'Terminus', 'PxPlus IBM VGA8', 'JetBrains Mono', 'Consolas', monospace;
  --nt98-font-ui: 'Fixedsys Excelsior 3.01', 'Terminus', 'MS Sans Serif', 'Tahoma', 'JetBrains Mono', monospace;

  --nt98-font-chrome-size: 12px;    /* Titlebar, MenuBar, StatusBar, Buttons, Tooltips */
  --nt98-font-historic-size: 13px;  /* Upper Historic Console Log (13px–14px spec range) */
  --nt98-font-historic-lh: 1.4;     /* ~18px crisp row stride */
  --nt98-font-live-size: 19px;      /* Lower Prominent Live Preview Deck (18px–20px spec range) */
  --nt98-font-live-lh: 1.35;        /* ~26px live deck row stride */
  --nt98-live-glow-shadow: 0 0 6px var(--nt98-accent-green-glow);

  /* --- 7. Chrome Metrics & Strict Geometry --- */
  --nt98-radius: 0px;               /* Universal 90-degree corner invariant */
  --nt98-titlebar-h: 22px;
  --nt98-menubar-h: 20px;
  --nt98-statusbar-h: 22px;
  --nt98-scrollbar-size: 16px;
  --nt98-icon-size: 16px;
  --nt98-sidebar-w: 224px;
  --nt98-touch-target-min: 36px;    /* Applied automatically under @media (pointer: coarse) */

  /* --- 8. Signature Motion Curves --- */
  --nt98-ease-commit: cubic-bezier(0.16, 1, 0.3, 1);
  --nt98-dur-commit: 220ms;
  --nt98-dur-vanish: 0ms;           /* Instant 0ms auto-vanish for 100GB+ ephemeral transfers */

  /* --- 9. Z-Index Compositor Layer Scale --- */
  --nt98-z-base: 1;
  --nt98-z-sidebar: 10;
  --nt98-z-live-deck: 20;
  --nt98-z-commit-ghost: 30;
  --nt98-z-dropdown: 100;
  --nt98-z-modal-scrim: 200;
  --nt98-z-modal-window: 210;
  --nt98-z-receipt-tooltip: 300;
  --nt98-z-titlebar: 400;
}
```

### 2.2 Master Token Reference & Win32 System Color Mapping

| Token Name | Value | Win32 `COLOR_*` Equivalent | Role in NT98 |
| :--- | :--- | :--- | :--- |
| `--nt98-bg-void` | `#000000` | `COLOR_WINDOW` | Historic Console Log scrollport, Live Preview Deck, text inputs |
| `--nt98-bg-surface` | `#0d0d0d` | `COLOR_3DFACE` | Window background, ServerSidebar, MenuBar, StatusBar, Modals |
| `--nt98-bg-raised` | `#141414` | `COLOR_BTNFACE` | Raised buttons, scrollbar thumbs, active tabs, caption buttons |
| `--nt98-bevel-light` | `#3a3a3a` | `COLOR_3DHILIGHT` | Outer top/left 1px bevel highlight on raised controls |
| `--nt98-bevel-mid` | `#242424` | `COLOR_3DLIGHT` | Inner top/left 1px bevel step on raised controls |
| `--nt98-bevel-dark` | `#0a0a0a` | `COLOR_3DSHADOW` | Inner bottom/right 1px shadow on raised controls; outer top/left on wells |
| `--nt98-bevel-deep` | `#000000` | `COLOR_3DDKSHADOW` | Outer bottom/right 1px hard black edge on raised controls & windows |
| `--nt98-accent-green` | `#00ff66` | *Terminal P31 Phosphor* | `19px` Live Preview Deck text, single `✓` receipt, SFrame E2EE badge |
| `--nt98-accent-green-dim` | `#00993d` | *Terminal P31 Half-Tone* | Ephemeral P2P border, verified key fingerprint border |
| `--nt98-accent-amber` | `#ffb000` | *Terminal P3 Amber* | MLS epoch rotation notices, AV1/HEVC/VP9 telemetry, 510kbps Opus badge |
| `--nt98-text-silver` | `#c0c0c0` | `COLOR_BTNTEXT` | `13px` Historic Console message text, menu labels, button captions |
| `--nt98-text-muted` | `#7a7a7a` | `COLOR_GRAYTEXT` | `[14:32:09]` historic timestamps, `<@handle>` brackets, sequence counters |
| `--nt98-status-danger` | `#ff3333` | *Alert Red* | `[ABORT SEED]`, `SFrameAuthFailed`, mic/deafen slash, disconnect alert |
| `--nt98-status-cyan` | `#00e5ff` | *QUIC Direct Link* | `iroh-blobs` BLAKE3 Bao root hash & zero-cache direct OS I/O badge |
| `--nt98-titlebar-active` | `linear-gradient(90deg, #002b12 0%, #000000 100%)` | `COLOR_ACTIVECAPTION` + `GRADIENTACTIVECAPTION` | Active window & modal dialog `22px` title bar |

---

## 3. Strict Win98 Pitch-Black Bevel Geometry & Chrome Anatomy

### 3.1 Universal `0px` Corner Rule

Every stylesheet in NT98 opens with the non-negotiable reset:

```css
*,
*::before,
*::after {
  box-sizing: border-box;
  border-radius: 0px !important;
}
```

> [!IMPORTANT]
> **Why `border-radius: 0px !important` is both an Aesthetic & Gaming Performance Rule:** In Chromium WebView2, WKWebView, and WebKitGTK, even a `2px` or `4px` rounded border with `overflow: hidden` forces the GPU rasterizer to allocate an anti-aliased alpha clip mask layer for scrollable containers. Keeping every container strictly `0px` guarantees fast-path rectangular hardware scissor clipping with `0 MB` of extra mask textures.

### 3.2 Pixel-Exact 2px Bevel Cross-Sections

Classic Windows 98 achieves depth without alpha-blended blur by stacking two concentric `1px` light/shadow rings inside a `2px` border envelope (`inset` `box-shadow` prevents layout width changes when buttons toggle between raised and pressed):

```text
RAISED OUTSET BUTTON (.nt98-btn)                  RECESSED INSET WELL (.nt98-well-inset)
+----------------------------------------+        +----------------------------------------+
| #3a3a3a (bevel-light, outer top/left)  |        | #0a0a0a (bevel-dark, outer top/left)   |
| +------------------------------------+ |        | +------------------------------------+ |
| | #242424 (bevel-mid, inner top/left)| |        | | #000000 (bevel-deep, inner top/lft)| |
| |   Surface: #141414 (--nt98-raised) | |        | |   Surface: #000000 (--nt98-void)   | |
| |   Label:   #c0c0c0 [ SEED 100GB+ ] | |        | |   Console: [14:32:09] <@user> msg  | |
| |                  #0a0a0a (inner BR)| |        | |                  #242424 (inner BR)| |
| +------------------------------------+ |        | +------------------------------------+ |
|                    #000000 (outer BR)  |        |                    #3a3a3a (outer BR)  |
+----------------------------------------+        +----------------------------------------+
```

### 3.3 Exact CSS Bevel Recipes (`win98-black.css`)

```css
/* 1. Raised Outset Button */
.nt98-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 22px;
  padding: 2px 10px;
  background-color: var(--nt98-bg-raised);
  color: var(--nt98-text-silver);
  font-family: var(--nt98-font-ui);
  font-size: var(--nt98-font-chrome-size);
  line-height: 1;
  border: none;
  box-shadow: var(--nt98-shadow-outset);
  cursor: pointer;
  user-select: none;
}

.nt98-btn:hover:not(:disabled) {
  background-color: var(--nt98-bg-hover);
  color: var(--nt98-text-bright);
}

/* 2. Pressed / Latched Inset Button State (Zero Reflow GPU Label Shift) */
.nt98-btn:active:not(:disabled),
.nt98-btn[aria-pressed="true"],
.nt98-btn.is-pressed {
  background-color: var(--nt98-bg-surface);
  box-shadow: var(--nt98-shadow-inset);
}

.nt98-btn:active:not(:disabled) > .nt98-btn-label,
.nt98-btn[aria-pressed="true"] > .nt98-btn-label {
  transform: translate3d(1px, 1px, 0);
}

/* Classic Win98 1px Dotted Inner Focus Ring */
.nt98-btn:focus-visible {
  outline: 1px dotted var(--nt98-text-silver);
  outline-offset: -4px;
}

/* Disabled Embossed Button */
.nt98-btn:disabled {
  color: var(--nt98-text-disabled);
  text-shadow: 1px 1px 0px var(--nt98-bevel-deep);
  cursor: not-allowed;
}

/* 3. Recessed Console & Input Well */
.nt98-well-inset {
  background-color: var(--nt98-bg-void);
  box-shadow: var(--nt98-shadow-inset);
  padding: 2px;
}

/* 4. Etched Win98 GroupBox (<fieldset class="nt98-groupbox">) */
.nt98-groupbox {
  margin: 8px 0;
  padding: 10px 10px 8px;
  background-color: var(--nt98-bg-surface);
  border: 1px solid var(--nt98-bevel-dark);
  box-shadow:
    inset 1px 1px 0px var(--nt98-bevel-light),
    1px 1px 0px var(--nt98-bevel-light);
}

.nt98-groupbox > legend {
  padding: 0 6px;
  color: var(--nt98-accent-green);
  font-family: var(--nt98-font-mono);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
```

### 3.4 Window Shell Architecture & Chrome Components

```mermaid
flowchart TD
  Window["NT98 Frameless Window (.nt98-window, 2px Outset Frame, #0d0d0d)"]
  TitleBar["TitleBar (22px, data-tauri-drag-region, Active Gradient #002b12 -> #000000)"]
  MenuBar["MenuBar (20px: File | Server | Crypto | Media | View | Help)"]
  BodySplit["Main Workspace Split (Flex Row, Zero Blur)"]
  Sidebar["ServerSidebar (224px Inset TreeView: Servers, #Text Channels, Voice Rooms)"]
  ConsoleCol["Console Column (Flex 1, min-width: 0)"]
  HistoricWell["Upper Historic Console Log (.nt98-historic-log, 13px #c0c0c0 on #000000, contain: strict)"]
  P2PWidget["Transient 100GB+ P2P Swarm Block (Auto-Vanishes in 0ms at 100% or Abort)"]
  LiveDeck["Lower Prominent Live Preview Deck (.nt98-live-preview-deck, 19px Bold #00ff66 Glow)"]
  PromptBar["Command / Message Input Well (> prompt + [SEED 100GB+] + [SHARE 4K/240])"]
  StatusBar["Segmented StatusBar (22px: Relay | MLS+SFrame | UDP DG Stats | Crisp Mode | RAM/CPU)"]

  Window --> TitleBar
  Window --> MenuBar
  Window --> BodySplit
  Window --> StatusBar
  BodySplit --> Sidebar
  BodySplit --> ConsoleCol
  ConsoleCol --> HistoricWell
  HistoricWell --> P2PWidget
  ConsoleCol --> LiveDeck
  ConsoleCol --> PromptBar
```

#### 1. Classic Win98 Caption Bar (`TitleBar.tsx`, `22px` height)
- Uses Tauri v2 `decorations: false` (`tauri.conf.json`) with `data-tauri-drag-region` across the title container so Windows, macOS, and Linux render identical `0px` Win98 window chrome.
- **Left Cluster:** `16x16` pixel-aligned terminal-shield icon + bold `12px` caption string:  
  `NT98 CONSOLE — [BLACK-MESA-LAN] #arena-scrims [MLS EPOCH #14 // SFrame E2EE]`
- **Right Caption Buttons (`[ _ ]` `[ □ ]` `[ X ]`):**
  - Dimensions: `16px × 14px` each (`gap: 2px`, right-margin `2px` before `[ X ]` per authentic Win98 spacing).
  - `[ _ ]` **Minimize to Gaming Tray:** Calls `set_tray_suspension_mode(true)` via Tauri IPC, applying `.nt98-tray-suspended` and suspending/destroying the WebView surface so background GPU drops to `0.0%` and total RAM drops below `22 MB` (`< 45 MB` target).
  - `[ □ ]` **Maximize / Restore:** Toggles borderless desktop fill (`0px` outer bevel suppressed when maximized so scrollbars sit flush against screen edge for Fitts's Law infinite-edge targeting).
  - `[ X ]` **Close / Exit:** Pixel-crisp `8x7` diagonal cross SVG (`shape-rendering="crispEdges"`).

#### 2. Classic Win98 Menu Bar (`MenuBar.tsx`, `20px` height)
- Top-level items: **`File`** | **`Server`** | **`Crypto`** | **`Media`** | **`View`** | **`Help`**.
- Supports underlined Win32 mnemonic access keys (`<u>F</u>ile`, `<u>S</u>erver`, `<u>C</u>rypto`, `<u>M</u>edia`, `<u>V</u>iew`, `<u>H</u>elp`) activated via `Alt+F`, `Alt+S`, `Alt+C`, `Alt+M`, `Alt+V`, `Alt+H` or `F10`:
  - **`File`**: Connect to Blind Relay, Seed Ephemeral 100GB+ File (`Ctrl+O`), Gaming Tray Suspend (`Ctrl+Shift+Y`), Quit.
  - **`Server`**: Create/Join MLS Workspace, Rotate Channel MLS Epoch (`rotate_channel_mls_epoch`), Role ACL Policy Inspector.
  - **`Crypto`**: Open `CryptoInspectorModal` (MLS `0x0003` Ratchet Tree, `MLS-Exporter` labels, SFrame `[E, E-1, E-2]` key ring, Keystroke Datagram watermark stats).
  - **`Media`**: Open `UncappedScreenShareModal` (`Ctrl+Shift+S`), Quick 510kbps Stereo Opus Toggle, Per-App Loopback Audio Picker.
  - **`View`**: **Crisp Pixelated vs. Subpixel Font Toggle (`F9`)**, Toggle Simulated 15% UDP Packet Reorder/Loss Harness, Compact Sidebar.
  - **`Help`**: Gaming RAM/CPU Benchmark HUD, Protocol Spec Summary.

#### 3. 16x16 Pixel Iconography Rules
- All chrome, channel tree, crypto lock, and media codec icons adhere to a strict **`16×16` integer pixel grid** (`32×32` at `2.0x` HiDPI via nearest-neighbor scaling).
- Inline `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">` ONLY—zero anti-aliased Bézier strokes on fractional `.5` coordinates, zero OS color emojis where pixel glyphs are available, and a disciplined 4-tone icon palette (`#000000`, `#c0c0c0`, `#00ff66`, `#ffb000`, plus `#ff3333` for mute/danger).

#### 4. Segmented Status Bar (`StatusBar.tsx`, `22px` height)
Divided into 5 recessed `--nt98-shadow-inset-thin` (`1px`) telemetry panes (`font-size: 11px`, `font-family: var(--nt98-font-mono)`):
1. **Relay & Transport Well:** `[●] BLIND-RELAY: 0x8A4F..19 (HPKE SEALED)`
2. **MLS & SFrame Well:** `MLS RFC9420 EP#14 | SFRAME RFC9605 ACTIVE`
3. **Keystroke Datagram Well:** `DG: UNORDERED/RETX=0 | SEQ: 1,408 | DROPPED: 3`
4. **Font Render Mode Button:** `[PIXEL: CRISP]` (click or `F9` toggles `[PIXEL: SMOOTH]`)
5. **Gaming Resource Budget Well:** `RAM: 36.2 MB / 45 MB | CPU: 0.22% | GPU: 0.0%` + `12×12` diagonal `1px` raised-dot Win98 window resize grip at the far right.

#### 5. Blocky Win98 16px Scrollbars with Dithered `#0d0d0d` / `#1a1a1a` Tracks
Every scrollable pane (`.nt98-historic-log`, `.nt98-sidebar-tree`, modal bodies) replaces thin translucent OS overlay scrollbars with authentic **`16px` blocky Win98 scrollbars** and a procedural 2×2 pixel checkerboard dither track:

```css
/* Blocky 16px Win98 Pitch-Black Scrollbar */
*::-webkit-scrollbar {
  width: var(--nt98-scrollbar-size);   /* 16px */
  height: var(--nt98-scrollbar-size);  /* 16px */
  background-color: var(--nt98-bg-dither-a);
}

/* Authentic 2x2 Pixel Dithered Track (#0d0d0d / #1a1a1a) — Zero Image Fetch */
*::-webkit-scrollbar-track {
  background-image: repeating-conic-gradient(
    var(--nt98-bg-dither-a) 0% 25%,
    var(--nt98-bg-dither-b) 0% 50%
  );
  background-size: 2px 2px;
}

/* Raised 2px Bevel Scrollbar Thumb */
*::-webkit-scrollbar-thumb {
  min-height: 24px;
  min-width: 24px;
  background-color: var(--nt98-bg-raised);
  box-shadow: var(--nt98-shadow-outset);
}

*::-webkit-scrollbar-thumb:active {
  background-color: var(--nt98-bg-hover);
}

/* 16x16 Single-Button Steppers with Crisp Pixel Arrows */
*::-webkit-scrollbar-button:single-button {
  display: block;
  width: 16px;
  height: 16px;
  background-color: var(--nt98-bg-raised);
  box-shadow: var(--nt98-shadow-outset);
  background-repeat: no-repeat;
  background-position: center;
}

*::-webkit-scrollbar-button:single-button:active {
  box-shadow: var(--nt98-shadow-inset);
}

*::-webkit-scrollbar-button:single-button:vertical:decrement {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' shape-rendering='crispEdges'%3E%3Cpath fill='%23c0c0c0' d='M7 5h2v1H6v1H5v1h6V7h-1V6H8V5z'/%3E%3C/svg%3E");
}

*::-webkit-scrollbar-button:single-button:vertical:increment {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' shape-rendering='crispEdges'%3E%3Cpath fill='%23c0c0c0' d='M5 7h6v1h-1v1H9v1H7V9H6V8H5z'/%3E%3C/svg%3E");
}

*::-webkit-scrollbar-corner {
  background-color: var(--nt98-bg-surface);
}
```

---

## 4. Typography & Live Crisp-Pixel Toggle System

### 4.1 Bitmap & Monospace Font Stack
NT98 prioritizes classic bitmap/CRT terminal typefaces with graceful fallback to high-legibility programming monospace fonts across Windows, macOS, Linux, and Android:

```css
font-family: 'Fixedsys Excelsior 3.01', 'Terminus', 'PxPlus IBM VGA8', 'JetBrains Mono', 'Consolas', monospace;
```

- **Why this cascade works zero-config:** Users who have `Fixedsys Excelsior 3.01`, `Terminus`, or `PxPlus IBM VGA8` installed (or bundled in `public/fonts/` in desktop packaging) get authentic `8×16` bitmap terminal glyphs; clean systems immediately resolve `JetBrains Mono` or `Consolas` / `DejaVu Sans Mono` with identical `ch`-aligned tabular character widths (`font-variant-numeric: tabular-nums`).
- **Synthetic Bold/Oblique Protection:** `font-synthesis: weight;` is permitted only where bitmap bold strikes are absent; italic synthesis is avoided in console timestamps and hex hashes so column alignment never drifts.

### 4.2 Live Crisp-Pixelated vs. Subpixel Crisp Mode Toggle (`F9`)

Different display panels demand different rasterization strategies: a `27" 1440p IPS` monitor looks razor-sharp with non-antialiased bitmap pixels, whereas a `4K QD-OLED` with triangular RGWB subpixels or `125%` fractional Windows scaling can benefit from grayscale antialiased outlines. NT98 exposes an instant runtime toggle on `<html>`:

```css
/* MODE 1: Crisp Pixelated Retro Bitmap Mode (Default: data-nt98-font-mode="pixelated") */
html[data-nt98-font-mode="pixelated"],
.nt98-font-pixelated {
  -webkit-font-smoothing: none;
  -moz-osx-font-smoothing: unset;
  font-smooth: never;
  text-rendering: optimizeSpeed;
  image-rendering: pixelated;
}

/* MODE 2: Subpixel / Grayscale Crisp Mode (High-DPI / OLED Mode: data-nt98-font-mode="smoothed") */
html[data-nt98-font-mode="smoothed"],
.nt98-font-smoothed {
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: geometricPrecision;
  image-rendering: crisp-edges;
}
```

### 4.3 Mandatory Split-Viewport Font Hierarchy (CRITICAL UX INVARIANT)

To visually separate **immutable, archival encrypted chat history** from **ephemeral, real-time keystroke presence**, the Console Viewport enforces a strict `1.46x` size + luminance + weight contrast hierarchy:

| Viewport Zone | CSS Class | Font Size & Weight | Color & Glow | Canonical Format |
| :--- | :--- | :--- | :--- | :--- |
| **Upper Historic Console Log** | `.nt98-historic-log` | **`13px`** (`13px–14px` spec range), `font-weight: 400`, `line-height: 1.4` | Timestamp `#7a7a7a`, Nick `#00993d` / role tint, Body `#c0c0c0` (`text-shadow: none`) | `[14:32:09] <@cypher> zero-copy str0m loop is holding 0.19% CPU  ✓ 14:32:14` |
| **Lower Prominent Live Preview Deck** | `.nt98-live-preview-deck` | **`19px`** (`18px–20px` spec range), `font-weight: 700`, `line-height: 1.35` | `#00ff66` primary phosphor + `text-shadow: 0 0 6px rgba(0, 255, 102, 0.45)` on `#000000` | `cypher: I hat...` *(updates live on every character AND backspace!)* |

```text
+-----------------------------------------------------------------------------------+
| [14:31:52] <@kestrel> SFrame epoch #14 rotated cleanly over blind SFU   ✓ 14:31:53|  <- 13px Muted Crisp
| [14:32:09] <@cypher> testing 510kbps stereo opus frame pacing           ✓ 14:32:14|     (#c0c0c0 / #7a7a7a)
+===================================================================================+  <- 2px Bevel Divider
| LIVE KEYSTROKE STREAM // UNORDERED DATAGRAM (ordered:false, maxRetransmits:0)     |
|                                                                                   |
|   cypher: I hat...                                                                |  <- 19px BOLD GLOWING
|   kestrel: wait let me benchmark pread -> quic...                                 |     (#00ff66 + 3 dots)
+-----------------------------------------------------------------------------------+
| #arena-scrims > _                                     [SEED 100GB+] [SHARE 4K/240]|
+-----------------------------------------------------------------------------------+
```

---

## 5. Signature Motion & Interactive Component Specifications

### 5.1 Real-Time Keystroke Streaming & 3 Animated Retro Dots (`ConsoleViewport.tsx`)

1. **Transport Contract (`KeystrokeDatagramV1`):**
   - Outbound `input` events in the message prompt invoke `send_keystroke_datagram(channel_id, live_text, cursor_pos, is_backspace, is_committed)` over an **unreliable, unordered** WebRTC DataChannel / QUIC RFC 9221 datagram (`ordered: false, maxRetransmits: 0`).
   - Each packet carries a 26-byte AAD header (`magic_ver = 0x98`, `flags`, `mls_epoch`, `sender_leaf_index`, `monotonic_seq`, `cursor_pos`, `utf8_len`) + `ChaCha20Poly1305` ciphertext encrypted with deterministic stateless nonce `sender_leaf_index (4B BE) || monotonic_seq (8B BE)`.
   - **O(1) Anti-Jitter Drop:** Any inbound datagram with `monotonic_seq <= high_watermark[sender_leaf]` is discarded before touching SolidJS signals—preventing stale UDP packets from resurrecting deleted characters or causing Head-of-Line (HOL) stalls.
2. **Live Character & Backspace Rendering (`19px` Live Preview Deck):**
   - Every active typer renders as `<span class="nt98-live-handle">{handle}: </span><span class="nt98-live-buffer">{live_text}</span><span class="nt98-retro-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>`.
   - When `is_backspace == true` (`FLAG_BACKSPACE_DELTA = 0x02`), the character deletion updates immediately in place (`UserA: I hat...` -> `UserA: I ha...` -> `UserA: I ...`) accompanied by a crisp `90ms` inverse phosphor block cursor flash (`data-backspace-pulse="true"`), giving tactile proof of live terminal backspacing.
   - **Zero-Interpolation GPU-Only 3-Dot Retro Animation:** The trailing `...` uses stepped `opacity` keyframes (`steps(1, end)`) on three inline `<span>.</span>` elements so zero layout recalculation (`width` change) ever occurs while dots cycle:

```css
.nt98-live-preview-deck {
  min-height: 68px;
  max-height: 132px;
  padding: 8px 12px;
  background-color: var(--nt98-bg-void);
  border-top: 2px solid var(--nt98-bevel-light);
  box-shadow: inset 0 2px 0 var(--nt98-bevel-deep);
  contain: layout paint;
}

.nt98-live-row {
  font-family: var(--nt98-font-mono);
  font-size: var(--nt98-font-live-size); /* 19px */
  font-weight: 700;
  line-height: var(--nt98-font-live-lh);
  color: var(--nt98-accent-green);
  text-shadow: var(--nt98-live-glow-shadow);
  white-space: pre-wrap;
  word-break: break-word;
}

.nt98-live-row[data-backspace-pulse="true"] .nt98-live-buffer::after {
  content: "█";
  color: var(--nt98-accent-amber);
  margin-left: 1px;
}

.nt98-retro-dots > span {
  display: inline-block;
  color: var(--nt98-accent-green);
  will-change: opacity;
}

.nt98-retro-dots > span:nth-child(1) { animation: nt98-dot-1 960ms steps(1, end) infinite; }
.nt98-retro-dots > span:nth-child(2) { animation: nt98-dot-2 960ms steps(1, end) infinite; }
.nt98-retro-dots > span:nth-child(3) { animation: nt98-dot-3 960ms steps(1, end) infinite; }

@keyframes nt98-dot-1 { 0%, 24% { opacity: 0.18; } 25%, 100% { opacity: 1; } }
@keyframes nt98-dot-2 { 0%, 49% { opacity: 0.18; } 50%, 100% { opacity: 1; } }
@keyframes nt98-dot-3 { 0%, 74% { opacity: 0.18; } 75%, 100% { opacity: 1; } }
```

### 5.2 GPU-Only Upward Fade/Shrink Commit Transition (`220ms cubic-bezier(0.16, 1, 0.3, 1)`)

When a user presses `Enter` (sending `FLAG_COMMIT_CLEAR = 0x04` on the unreliable datagram channel + `commit_encrypted_message` over reliable MLS application framing), the message visually **lifts upward out of the `19px` glowing Live Preview Deck and shrinks/settles into a `13px` muted silver row at the bottom of the Historic Console Log**.

```mermaid
stateDiagram-v2
  [*] --> IdlePrompt
  IdlePrompt --> LiveStreaming: "Keystroke / Backspace (19px #00ff66 + ...)"
  LiveStreaming --> LiveStreaming: "monotonic_seq > watermark (O(1) Signal Update)"
  LiveStreaming --> IdlePrompt: "4000ms Silence / FLAG_IDLE_EXPIRE"
  LiveStreaming --> UpwardCommitAnim: "Enter Pressed (FLAG_COMMIT_CLEAR + MLS Commit)"
  UpwardCommitAnim --> HistoricUnread: "220ms GPU translate3d + scale(1.46 -> 1.0), Zero Checkmarks"
  HistoricUnread --> HistoricVerifiedRead: "Recipient Decrypts + Active Window + IntersectionObserver >= 0.85"
  HistoricVerifiedRead --> [*]: "Renders Single Crisp '✓ HH:MM:SS' (+ Group Hover Tooltip)"
```

#### Compositor-Safe FLIP Scale Math
- **NEVER animate `font-size`, `line-height`, `margin-top`, or `height`!** Animating `font-size` from `19px` to `13px` re-rasterizes glyphs on the CPU main thread on every single display refresh (`4.16ms` budget at `240Hz`).
- Instead, the newly appended `13px` historic message row starts with an inverse GPU transform originating at `left bottom`:
  $$\text{Initial Scale} = \frac{19\text{px}}{13\text{px}} \approx 1.4615, \quad \Delta Y = +28\text{px}$$
  Over `220ms cubic-bezier(0.16, 1, 0.3, 1)`, the GPU compositor interpolates `transform` from `translate3d(0, 28px, 0) scale(1.4615)` to `translate3d(0, 0, 0) scale(1)` while cross-fading a phosphor-green overlay pseudo-element (`opacity: 1 -> 0`) into the resting `#c0c0c0` silver row:

```css
/* Newly Committed Row Settling into 13px Historic Console Log */
.nt98-historic-row.is-committing {
  transform-origin: left bottom;
  will-change: transform, opacity;
  animation: nt98-commit-settle var(--nt98-dur-commit) var(--nt98-ease-commit) forwards;
}

@keyframes nt98-commit-settle {
  0% {
    opacity: 0.45;
    transform: translate3d(0, 28px, 0) scale(1.4615);
    color: var(--nt98-accent-green);
    text-shadow: 0 0 6px var(--nt98-accent-green-glow);
  }
  65% {
    opacity: 1;
    color: var(--nt98-accent-green);
  }
  100% {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
    color: var(--nt98-text-silver);
    text-shadow: none;
  }
}
```
> [!TIP]
> As soon as `onAnimationEnd` fires (`220ms`), SolidJS removes `.is-committing` so `will-change: transform, opacity` is released immediately—preventing hundreds of historic chat lines from holding promoted GPU texture layers in VRAM!

### 5.3 Single-Checkmark (`✓ 14:32:14`) Read Receipt & Group Win98 Hover Tooltip

NT98 enforces a **Zero-Noise Cryptographic Read Receipt Policy** (`ViewportRenderReceiptV1`):

| Message Lifecycle State | UI Indicator Shown | Rationale |
| :--- | :--- | :--- |
| Typing in Live Preview Deck | *None in Historic Log* | Live text is already streaming in the `19px` deck |
| Encrypting / Sending / Queued | **NOTHING** *(Zero icons, zero "Sending..." text)* | Eliminates anxious spinner/clock visual clutter |
| Delivered to Relay / Peer Disk Only | **NOTHING** *(Strict ban on gray single/double checkmarks)* | Network delivery $\neq$ human visual perception |
| Peer Window Minimized (`.nt98-tray-suspended`) or Scrolled Away | **NOTHING** | Recipient is in-game; message has not been painted in viewport |
| **MLS Decrypted + Foreground Window + `IntersectionObserver >= 0.85`** | **`✓ 14:32:14`** *(Strictly ONE crisp `#00ff66` pixel checkmark + exact `HH:MM:SS`)* | Cryptographically signed proof of actual viewport render |

#### Visual Anatomy & Group Channel Multi-Member Tooltip
In multi-member server channels or group DMs, the inline receipt still displays **strictly ONE checkmark** (`✓ 14:32:14`). Hovering or keyboard-focusing (`Tab`) the `.nt98-read-receipt` badge opens a sharp `0px`-corner Win98 beveled tooltip positioned above-right:

```text
[14:32:09] <@you> rotating SFrame key before scrim starts   ✓ 14:32:14
                                                            +---------------------------------------+
                                                            | MLS VIEWPORT RENDER RECEIPTS (EP #14) |
                                                            +---------------------------------------+
                                                            | ✓ @cypher    14:32:14  [LEAF #02]     |
                                                            | ✓ @kestrel   14:32:15  [LEAF #05]     |
                                                            | - @nullptr   UNREAD (IN-GAME / TRAY)  |
                                                            +---------------------------------------+
```

```css
.nt98-read-receipt {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 10px;
  padding: 0 3px;
  font-family: var(--nt98-font-mono);
  font-size: 11px;
  color: var(--nt98-accent-green);
  cursor: default;
  user-select: none;
}

.nt98-read-receipt:hover,
.nt98-read-receipt:focus-visible {
  background-color: var(--nt98-bg-selected);
  box-shadow: var(--nt98-shadow-outset-thin);
  outline: none;
}

.nt98-receipt-tooltip {
  position: absolute;
  right: 0;
  bottom: calc(100% + 4px);
  z-index: var(--nt98-z-receipt-tooltip);
  min-width: 268px;
  padding: 6px 8px;
  background-color: var(--nt98-bg-surface);
  color: var(--nt98-text-silver);
  border: 1px solid var(--nt98-bevel-deep);
  box-shadow: var(--nt98-shadow-window);
  font-size: 11px;
  line-height: 1.45;
  pointer-events: none;
}
```

### 5.4 Ephemeral 100GB+ Zero-Cache P2P Transfer Widget (`EphemeralTransferWidget.tsx`)

Large raw gameplay recordings, 4K texture packs, or VM images (`100 GB+`) are streamed peer-to-peer inside the channel via `iroh` + `iroh-blobs` **BLAKE3 Bao** verified streaming merkle trees encrypted per-chunk with `openmls` `MLS-Exporter("nt98-p2p-swarm-v1", transfer_id_bytes, 32)` (chosen over `librqbit` BitTorrent v2 so `16 KiB` verified Bao chunks advance the progress bar smoothly without waiting for multi-megabyte piece hashes).

```mermaid
stateDiagram-v2
  [*] --> OfferCreated: "start_ephemeral_p2p_offer(os_source_path)"
  OfferCreated --> ActiveSwarm: "ActiveSwarm: OS pread/seek_read -> QUIC -> OS pwrite/seek_write (0 B App Cache)"
  ActiveSwarm --> ActiveSwarm: "BLAKE3 Bao Verified Slice Progress (ASCII Block Bar Updates)"
  ActiveSwarm --> CompletedVanished: "transferred_bytes >= total_bytes (100.0%)"
  ActiveSwarm --> AbortedVanished: "Sender Clicks [ABORT SEED] (abort_ephemeral_p2p_transfer)"
  CompletedVanished --> [*]: "0ms Instant DOM Unmount (Zero Residual Links or History Clutter)"
  AbortedVanished --> [*]: "0ms Instant DOM Unmount + Sparse .part Cleanup"
```

#### Widget Wireframe & `0ms` Auto-Vanish UX Contract

```text
+-[ IROH QUIC SWARM // EPHEMERAL P2P ]--------------------------[ 0 B APP CACHE ]-+
| FILE : scrim_finals_4k240_av1_raw.mkv (128.40 GB)   PEERS: 4 SEEDS @ 912.4 MB/s |
| BAO  : blake3:9a74f10e...4c81d2  KEY: MLS-Exporter("nt98-p2p-swarm-v1") EP#14   |
| I/O  : OS pread() -> QUIC Stream -> OS pwrite() [~/Downloads/scrim_finals...mkv]|
| [████████████████░░░░] 81.2% (104.26 / 128.40 GB)    [FAST-FWD 100%] [ABORT SEED]|
+---------------------------------------------------------------------------------+
```

- **Blocky Win98 Segmented Progress Bar:** Rendered inside a `16px`-tall `.nt98-well-inset` trough using discrete `6px` phosphor green (`#00ff66`) segments separated by `2px` `#000000` gaps (`repeating-linear-gradient(90deg, #00ff66 0 6px, #000000 6px 8px)` clipped to `width: ${pct}%`).
- **Strict `0ms` Auto-Vanish Invariant (`--nt98-dur-vanish: 0ms`):**
  - The exact tick `phase` transitions to `CompletedVanished` (`100.0%`) OR `AbortedVanished` (`[ABORT SEED]`), `list_ephemeral_transfers` / `consoleStore` purges the descriptor and SolidJS unmounts `<EphemeralTransferWidget />` **synchronously in `0ms`**.
  - **Prohibited Anti-Patterns:** NEVER play a fade-out animation, NEVER leave a `"Transfer completed — click to open"` message row, and NEVER retain expired file links in console history.

### 5.5 Uncapped Screen Share & Pro Audio Encoder Modal (`UncappedScreenShareModal.tsx`)

Opened from `Media -> Uncapped Screen Share...` (`Ctrl+Shift+S`) or the prompt toolbar `[SHARE 4K/240]`, this floating `560px` Win98 dialog binds 1-to-1 with `UncappedScreenShareConfig` and `OpusProConfig` (`configure_uncapped_screenshare` IPC):

```text
+================================================================================+
| [■] UNCAPPED HARDWARE SCREEN SHARE & 510K OPUS PIPELINE                  [ X ] |
+================================================================================+
| +- VIDEO CAPTURE & RESOLUTION (ZERO-COPY GPU) -------------------------------+ |
| | Preset : [1080p] [1440p] [UWQHD 3440x1440] [*4K 3840x2160*] [Custom WxH]   | |
| | FPS    : [30] [60] [120] [144] [*240 FPS*]   [x] Uncapped VRR Sync         | |
| | Surface: [x] Zero-Copy GPU Capture (DXGI / IOSurface / PipeWire DMA-BUF)   | |
| | Chroma : [x] YUV 4:4:4 Full Terminal Subpixel Clarity                      | |
| +----------------------------------------------------------------------------+ |
| +- HARDWARE ENCODER & RAW BITRATE (SFrame RFC 9605 E2EE) --------------------+ |
| | Codec  : [*AV1 HW (Av1Hw)*]  [H.265 / HEVC (HevcHw)]  [VP9 HW (Vp9Hw)]     | |
| | Target Bitrate : [==========#=========] 35,000 kbps  (Range: 2M - 80M)     | |
| | Max VBV Peak   : [==============#=====] 60,000 kbps  (Range: 4M - 120M)    | |
| | Keyframe (GOP) : [====#===============]  1,000 ms    (Range: 250 - 5000ms) | |
| +----------------------------------------------------------------------------+ |
| +- PRO AUDIO (510 KBPS FULLBAND STEREO OPUS + PER-APP LOOPBACK) -------------+ |
| | Opus Bitrate : [64k Voice] [128k] [256k] [*510 kbps Master Stereo*]        | |
| | Frame Pacing : [*5 ms Ultra-Low*] [10 ms Gaming]  [x] FEC  [ ] DTX         | |
| | Rust DSP     : [x] RNNoise (nnnoiseless)  [x] AEC3 Echo  [x] AGC Limiter   | |
| | OS Loopback  : [WASAPI Process PID v] / [PipeWire Node] / [ScreenCaptureKit]| |
| +----------------------------------------------------------------------------+ |
| [SFrame E2EE: MLS-Exporter("nt98-sframe-v1") — Blind SFU]  [CANCEL] [GO LIVE]  |
+================================================================================+
```

- **Win98 Stepped Range Sliders (`input[type="range"].nt98-slider`):** Styled with `-webkit-appearance: none`, a `4px` recessed `--nt98-shadow-inset-thin` black groove, `1px` vertical tick marks below the rail, and an `11px × 20px` raised `--nt98-shadow-outset` rectangular thumb (`border-radius: 0px !important`).

---

## 6. Accessibility (WCAG 2.2 AA/AAA) & Keyboard-First Terminal Ergonomics

### 6.1 Measured Luminance & WCAG Contrast Audit

Pitch-black `#000000` (`L = 0.0000`) and `#0d0d0d` (`L = 0.0040`) surfaces paired with terminal phosphor primaries surpass **WCAG 2.2 Level AAA (`>= 7.0:1`)** across every primary reading surface:

| Foreground Token | Hex | Background Surface | Contrast Ratio | WCAG 2.2 Rating | Usage Scope |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--nt98-accent-green` | `#00ff66` | `#000000` (`bg-void`) | **`15.60 : 1`** | **AAA** (`>= 7:1`) | `19px` Live Preview Deck, Single `✓` receipt |
| `--nt98-accent-green` | `#00ff66` | `#0d0d0d` (`bg-surface`) | **`14.42 : 1`** | **AAA** (`>= 7:1`) | GroupBox legends, E2EE status badges |
| `--nt98-text-bright` | `#e6e6e6` | `#000000` (`bg-void`) | **`16.75 : 1`** | **AAA** (`>= 7:1`) | Active prompt text, focused modal inputs |
| `--nt98-text-silver` | `#c0c0c0` | `#000000` (`bg-void`) | **`11.54 : 1`** | **AAA** (`>= 7:1`) | `13px` Historic Console Log messages |
| `--nt98-text-silver` | `#c0c0c0` | `#0d0d0d` (`bg-surface`) | **`10.67 : 1`** | **AAA** (`>= 7:1`) | MenuBar, ServerSidebar, Modal labels |
| `--nt98-text-silver` | `#c0c0c0` | `#141414` (`bg-raised`) | **`10.02 : 1`** | **AAA** (`>= 7:1`) | Standard raised Win98 button captions |
| `--nt98-accent-amber` | `#ffb000` | `#000000` (`bg-void`) | **`10.70 : 1`** | **AAA** (`>= 7:1`) | Hardware encoder & P2P throughput stats |
| `--nt98-status-cyan` | `#00e5ff` | `#000000` (`bg-void`) | **`13.28 : 1`** | **AAA** (`>= 7:1`) | BLAKE3 Bao hash & direct QUIC badge |
| `--nt98-text-muted` | `#7a7a7a` | `#000000` (`bg-void`) | **`4.82 : 1`** | **AA** (`>= 4.5:1`) | Secondary `[14:32:09]` historic timestamps |

### 6.2 Non-Color Redundancy & Screen-Reader Live Region Discipline
- **Colorblind-Safe Glyphs:** Every color state carries a distinct ASCII/pixel shape: verified read receipt `✓`, MLS/SFrame active `[LOCK]`, warning `[!]`, danger/abort `[X]`, active voice speaker `[🔊]`.
- **Anti-Spam Screen-Reader Live Regions:**
  - The Historic Console Log uses `role="log" aria-live="polite" aria-relevant="additions"` so committed messages are read cleanly once.
  - The `19px` Live Preview Deck sets `aria-live="off"` on the raw per-keystroke character buffer (preventing NVDA / VoiceOver / Orca / TalkBack from announcing 8 fragments per second as peers type and backspace!) while exposing a debounced sibling `<div class="sr-only" aria-live="polite">cypher is typing live in #arena-scrims</div>`.

### 6.3 `prefers-reduced-motion: reduce` Support

```css
@media (prefers-reduced-motion: reduce) {
  .nt98-historic-row.is-committing {
    animation: none !important;
    transform: none !important;
    opacity: 1 !important;
  }

  .nt98-retro-dots > span {
    animation: none !important;
    opacity: 1 !important;
  }
}
```

### 6.4 Keyboard-First Console Navigation Matrix

| Shortcut | Action |
| :--- | :--- |
| `Enter` | Commit live buffer to MLS channel (`FLAG_COMMIT_CLEAR` + `220ms` upward settle) |
| `Escape` | Close active modal/tooltip or return cursor immediately to console prompt |
| `F9` | Toggle Crisp Pixelated (`font-smooth: never`) vs. Subpixel Crisp rendering |
| `F10` / `Alt+F/S/C/M/V/H` | Focus classic Win98 MenuBar / open mnemonic dropdown |
| `Ctrl+K` / `Cmd+K` | Quick-jump fuzzy server/channel console palette |
| `Ctrl+Shift+S` | Open `UncappedScreenShareModal` (`4K / 240+ FPS / 510kbps Opus`) |
| `Ctrl+Shift+M` / `Ctrl+Shift+D` | Hardware-level SPSC ring-buffer Mic Mute / Audio Deafen |
| `Ctrl+Shift+Y` | Toggle Gaming Tray Suspension Mode (`set_tray_suspension_mode`) |

---

## 7. Gaming GPU, CPU & RAM Compositor Rules (`<45 MB` / `<0.5%` CPU / `0.0%` GPU)

### 7.1 Strict CSS & WebView Ban List

To guarantee zero frame-time jitter (`1% low FPS` preservation) while running alongside DirectX 12, Vulkan, or Metal games at `240Hz+`, the following browser features are **strictly forbidden** across `src/` and `prototype/`:

1. **BANNED — `backdrop-filter` & `filter: blur(...)` / `drop-shadow(...)`:** Forces multi-pass offscreen render-target downsampling/upsampling on every underlying scroll or keystroke repaint.
2. **BANNED — `border-radius > 0px`:** Eliminates GPU rounded-clip mask buffers.
3. **BANNED — Soft Blurred `box-shadow`s on Containers:** Every Win98 bevel and modal shadow uses `0px` blur radius (`inset 1px 1px 0px ...`, `4px 4px 0px #000000`). Only the single active Live Preview Deck text glyph run uses `text-shadow: 0 0 6px rgba(0, 255, 102, 0.45)`, which browser glyph caches rasterize once per glyph into the glyph atlas!
4. **BANNED — Layout-Thrashing Animations:** Never animate `top`, `left`, `width`, `height`, `padding`, `margin`, or `font-size`. Only `transform: translate3d(...) scale(...)` and `opacity` are permitted.
5. **BANNED — React / Virtual-DOM Frameworks:** NT98 uses **SolidJS** (`solid-js`), compiling JSX templates directly into surgical `textNode.data = nextLiveText` updates (`~2–4 µs` CPU per inbound UDP keystroke delta, zero VDOM tree diffing, zero short-lived JS heap garbage).

### 7.2 Paint & Layout Containment (`contain` & `content-visibility`)

```css
/* Isolate Upper Historic Console Log from Bottom Live Preview Deck Mutations */
.nt98-historic-log {
  contain: strict;
  overflow-y: scroll;
  overflow-anchor: auto;
  overscroll-behavior: none;
}

/* Skip Offscreen Layout & Paint for Scrolled-Up Historic Rows */
.nt98-historic-row {
  contain: content;
  content-visibility: auto;
  contain-intrinsic-size: auto 18px;
}

/* Prevent 19px Keystroke Updates from Invalidating Outer Chrome */
.nt98-live-preview-deck {
  contain: layout paint;
}
```

- **Bounded DOM Ring Window:** `consoleStore.ts` keeps at most `250` mounted `.nt98-historic-row` elements in the live DOM (paging older decrypted MLS segments on scroll-up), holding total WebView DOM node count below `1,200` nodes and active UI heap under `14 MB`.

### 7.3 `.nt98-tray-suspended` Zero-GPU Gaming Mode

When the user minimizes NT98 (`[ _ ]`) or toggles Gaming Tray Suspension (`set_tray_suspension_mode(true)`), two synchronized actions eliminate 100% of UI GPU/VRAM overhead while keeping `str0m` WebRTC voice (`510kbps` Opus + SFrame) running in Rust at `< 0.5%` CPU and `~18–22 MB` RSS:

1. **CSS Compositor Freeze (`.nt98-tray-suspended`):**
   ```css
   html.nt98-tray-suspended,
   html.nt98-tray-suspended *,
   html.nt98-tray-suspended *::before,
   html.nt98-tray-suspended *::after {
     animation-play-state: paused !important;
     transition: none !important;
     will-change: auto !important;
     text-shadow: none !important;
   }

   html.nt98-tray-suspended .nt98-app-shell {
     content-visibility: hidden !important;
   }
   ```
2. **Native Tauri v2 WebView Suspension & Cryptographic Receipt Integrity:**
   - Desktop Rust invokes WebView2 `TrySuspend()` / native window hide (or full WebView teardown in Ultra-Lean Tray Mode), releasing GPU swapchains to `0.0%` GPU and `0 MB` WebView VRAM.
   - **Read Receipt Synergy:** Because `ViewportRenderReceiptV1` requires `!webview_suspended && document.visibilityState === "visible"` AND `IntersectionObserver` ratio `>= 0.85`, incoming messages received while gaming in tray mode **never emit premature `✓` receipts** until the user restores the console window and the decrypted lines actually paint inside the visible scrollport.

---

## 8. Component-to-IPC & CSS Class Alignment Matrix

| SolidJS Component / Demo Region | Primary CSS Selectors | Bound Tauri v2 IPC Commands (`INTERFACE_CONTRACTS.md` §6) |
| :--- | :--- | :--- |
| `TitleBar.tsx` | `.nt98-titlebar`, `.nt98-caption-btn` | `set_tray_suspension_mode(true)` on `[ _ ]` |
| `MenuBar.tsx` | `.nt98-menubar`, `.nt98-menu-popup` | `rotate_channel_mls_epoch`, modal triggers, `F9` crisp toggle |
| `ServerSidebar.tsx` | `.nt98-sidebar`, `.nt98-tree-node`, `.is-selected` | Channel selection, SFrame voice room state |
| `ConsoleViewport.tsx` (Historic) | `.nt98-historic-log`, `.nt98-historic-row`, `.nt98-read-receipt`, `.nt98-receipt-tooltip` | `commit_encrypted_message`, `acknowledge_viewport_render` |
| `ConsoleViewport.tsx` (Live Deck) | `.nt98-live-preview-deck`, `.nt98-live-row`, `.nt98-retro-dots` | `send_keystroke_datagram` (`ordered: false, maxRetransmits: 0`) |
| `EphemeralTransferWidget.tsx` | `.nt98-p2p-widget`, `.nt98-progress-well` | `start_ephemeral_p2p_offer`, `abort_ephemeral_p2p_transfer`, `list_ephemeral_transfers` |
| `UncappedScreenShareModal.tsx` | `.nt98-modal-window`, `.nt98-groupbox`, `.nt98-slider` | `get_platform_media_capabilities`, `configure_uncapped_screenshare`, `stop_uncapped_screenshare` |
| `CryptoInspectorModal.tsx` | `.nt98-modal-window`, `.nt98-crypto-table` | `get_runtime_telemetry`, `rotate_channel_mls_epoch` |
| `StatusBar.tsx` | `.nt98-statusbar`, `.nt98-status-well` | `get_runtime_telemetry`, `set_tray_suspension_mode` |
