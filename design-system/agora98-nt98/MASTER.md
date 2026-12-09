# AGORA98 / NT98 — Master Design System (`ui-ux-pro-max`)

> **Authority:** Source of truth for all UI styling, tokens, iconography, desktop/mobile layout contracts, and QA gates in `nt98-console`.
> **Supported Platforms:** Windows, macOS, Linux, and Android ONLY (**iOS strictly excluded**).

---

## 1. Philosophy & Non-Negotiable Invariants
- **Visual Identity:** Early-2000s Windows 98 Pitch-Black Engineering Console (IRC / Winamp / NT4 Workstation precision).
- **Hard CSS Bans:**
  - `border-radius: 0px !important` everywhere (zero rounded corners, pills, or circles).
  - ZERO `backdrop-filter`, `filter: blur(...)`, glassmorphism, ambient neon bloom, or multi-stop gradients.
  - ZERO OS color emojis (`🔔`, `🎤`, `⚙️`, `📞`) in structural UI chrome.
- **Performance Budget:** `< 45 MB` resident RAM, `< 0.5%` active background CPU (SolidJS fine-grained signals + Tauri v2 + Rust).
- **Design Dials:** `Variance: 3/10` (structured console) · `Motion: 2/10` (functional/zero-bloat) · `Density: 9/10` (compact desktop, ergonomic Android).

---

## 2. Color Tokens & Verified WCAG 2.2 Contrast Contract (`src/styles/tokens.css`)
Every text token MUST pass **`>= 4.5:1`** normal text (`>= 7:1` primary) against its surface; every interactive control/input/border/bevel MUST pass **`>= 3.0:1`** (WCAG 1.4.11).

### Neutral Pitch-Black Surfaces & Text
| Token | Hex | Role & Verified Contrast |
|---|---|---|
| `--nt98-bg-void` | `#000000` | Root canvas / video letterbox |
| `--nt98-bg-console` | `#060606` | Historic console & live preview well (`#e6e6e6` = `16.4:1`) |
| `--nt98-bg-surface` | `#0c0c0c` | Primary panel & modal body (`#e6e6e6` = `15.7:1`) |
| `--nt98-bg-panel` | `#121212` | Elevated bars, headers, dock chrome |
| `--nt98-bg-hover` | `#161616` | Interactive row hover fill |
| `--nt98-ui-control` | `#1e1e1e` | Win98 button / control face |
| `--nt98-ui-text` | `#e6e6e6` | Primary console text (`>= 13.0:1` on all panels) |
| `--nt98-ui-muted` | `#9c9c9c` | Secondary metadata (`7.13:1` on `#0c0c0c`, `6.07:1` on `#1e1e1e`) |
| `--nt98-ui-dim` | `#868686` | Placeholders/hints/empty states (`5.37:1` on `#0c0c0c`, `4.58:1` on `#1e1e1e`) |
| `--nt98-ui-border-control` | `#6a6a6a` | Input/select/checkbox/fieldset borders (`3.08:1` on `#1e1e1e`, `3.62:1` on `#0c0c0c`) |
| `--nt98-ui-selected-border` | `#6e7670` | Active/selected row border (`3.22:1` on `#202422`, `4.01:1` on `#0c0c0c`) |
| `--nt98-ui-bevel-hi` | `#6a6a6a` | Raised outer bevel top/left (`3.09:1` on `#1e1e1e`, `3.62:1` on `#0c0c0c`) |
| `--nt98-ui-bevel-mid` | `#333333` | Structural inner divider |
| `--nt98-ui-bevel-lo` | `#050505` | Deep sunken bevel bottom/right |
| `--nt98-status-danger` | `#f26666` | Danger text & active alert (`5.45:1` on `#1e1e1e`; `#050505` badge ink = `6.67:1`) |

### Four Themes × Three Accent Intensities (`subtle` | `off` | `classic`)
| Theme (`data-theme`) | `--nt98-status-accent` | `--nt98-status-accent-dim` (`>= 3.5:1`) | `--nt98-status-warn` | `--nt98-status-warn-dim` (`>= 3.4:1`) |
|---|---|---|---|---|
| `balanced` | `#3ec96b` | `#26914c` (`4.29:1`) | `#d4a238` | `#96701e` (`3.95:1`) |
| `amber` | `#e0a630` | `#9a701e` (`4.00:1`) | `#e87d3e` | `#b8521a` (`3.70:1`) |
| `cyan` | `#38c6d9` | `#258494` (`3.97:1`) | `#d4a238` | `#96701e` (`3.95:1`) |
| `monochrome` | `#c8c8c8` | `#767676` (`3.75:1`) | `#a0a0a0` | `#6c6c6c` (`3.45:1`) |
| `[data-accent='off']` | `#b8b8b8` | `#707070` (`3.59:1`) | `#9a9a9a` | `#6c6c6c` (`3.45:1`) |

- Never use `opacity < 0.80` on readable text (use `--nt98-ui-muted` / `--nt98-ui-dim` instead).
- Preserve legacy `--nt98-bevel-hi: #3a3a3a` variable alias for backwards-compatible spec tests while using `--nt98-ui-bevel-hi` & `--nt98-ui-border-control` on live UI controls.

---

## 3. Typography, Scale & Motion
- **Font Stacks:** Monospace primary (`JetBrains Mono`, `IBM Plex Mono`, `Consolas`, `ui-monospace`); UI chrome (`Tahoma`, `MS Sans Serif`, `Segoe UI`, `system-ui`).
- **Dual-Scale Console Hierarchy:** Historic log `13px` vs Live Preview Deck `19px` (`1.46x` ratio), both scaled by `--nt98-ui-scale` (`0.80`–`1.50`).
- **Reduced Motion (Mandatory):** Honor BOTH manual `.nt98-reduce-motion` AND OS `@media (prefers-reduced-motion: reduce)` by disabling commit-flight ghosts, typing dot bounce, call ring pulse, magnetic zone pulses, and VU meter transitions. Never gate semantic state on `animationend`/`transitionend`.

---

## 4. Cross-Platform Video Surface Contract (WKWebView / WebKitGTK / WebView2 / Android WebView)
1. **Always use `<MediaStreamVideo>`** — never bind a raw `<video ref>` inside a SolidJS `<Show>`/`<For>` block.
2. **Definite Flex Chain:** Every video ancestor (`.nt98-stage-body.has-video`, `.nt98-stage-scroll.is-autofit`, `.nt98-stage-focused-wrap`, `.nt98-popout-media-wrap`) MUST establish `display: flex; flex-direction: column; min-height: 0;` or `position: absolute; inset: 0;`.
3. **Non-Zero Frame Floor:** Every video frame container MUST enforce `position: relative; min-height: 140px;` (focused `160px`; never override inline with `min-height: 0`), with `<video>` styled `position: absolute; inset: 0; width: 100%; height: 100%;`.
4. **Multi-Tile Grids:** Provide explicit CSS rules for `data-tile-count="1" | "2" | "4" | "many"` (for `many`: `grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); grid-auto-rows: minmax(150px, 1fr); overflow: auto;`).
5. **Stage Persistence:** Keep active call/media stage accessible across Home, Server, and Empty-Server views without unnecessary unmount/remount cycles.

---

## 5. Desktop Shell Contract (`960x600` Min Window, `100%`–`150%` Scale)
- **Hardware Dock:** Maintain the uniform 5-button grid (Mic | Spk | Cam | Screen | Settings) at default `248px` down to `192px` container width.
- **Popovers & Menus:** Render all dropdown/context/mute popovers via `<Portal>` with `position: fixed`, viewport edge clamping/auto-flip, `ArrowUp`/`ArrowDown` roving focus, `stopPropagation()` on Escape, and focus restoration to the trigger button.
- **Z-Index Ladder:** `--nt98-z-modal: 420` < `--nt98-z-dropdown: 425` < `--nt98-z-toast: 430` < `--nt98-z-tooltip: 500`.
- **Compact Labels & Badges:** `.nt98-badge` MUST use `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;` (use `.nt98-badge-wrap` exclusively for multi-segment fingerprints/URLs).
- **StatusBar & Theater Mode:** StatusBar grid columns must shrink gracefully via `fr`/`minmax` so the rightmost version/update cell never clips at `960px @ 150%`. Theater Mode stage keeps `min-width: min(260px, 55%)`.
- **Focus & Single-Pointer Alternatives:** All focusable elements MUST expose a `2px solid var(--nt98-status-accent)` `:focus-visible` ring (`>= 3:1`). Every drag handle (`.nt98-tile-grip`, `.nt98-float-resize`, splitters) MUST support keyboard `Arrow` resize or a single-pointer reset/cycle button.

---

## 6. Android Mobile App UI Contract (`375px` Portrait + Landscape)
- **Touch Targets & Spacing:** `--nt98-mobile-touch-min: 48px` (`>= 48dp` width & height on EVERY button, tab, icon trigger, close `×`, menu item, range track) and `--nt98-mobile-touch-gap: 8px` (`>= 8dp` between adjacent controls, especially Call Dock destructive End Call).
- **4-Side Safe Areas:** Apply `env(safe-area-inset-top/right/bottom/left, 0px)` to headers, bottom nav, toasts, call sheets, bottom sheets, and fullscreen viewers (portrait + landscape cutouts).
- **Viewport Fallbacks:** Provide `vh`/`vw` fallbacks before `dvh`/`dvw` for Android WebView `< 108`; swap `vw`/`vh` pan bounds when fullscreen video is rotated `90°`/`270°`.
- **Accessibility & Landmarks:** Single `<main>` per document (no nested `<main>`), zero nested `<button>` inside clickable containers, `role="dialog" aria-modal="true"` on call/bottom sheets, hardware Escape closes fullscreen & active sheets, and no full-screen horizontal swipes conflicting with Android system back gesture.

---

## 7. Iconography Discipline (`src/components/Nt98Icons.tsx`)
- All structural UI icons MUST be crisp `16x16` monochrome `currentColor` SVGs (`stroke-width: 1.75` or pixel-aligned `1px` fills).
- **Icons paired with visible text:** `aria-hidden="true"`.
- **Icon-only buttons:** MUST have an explicit `aria-label` (plus `aria-pressed` / `aria-expanded` when stateful).
- **Exception:** Plain `✓` is preserved strictly inside `.nt98-receipt` / `.nt98-single-check` read-receipt indicators.

---

## 8. Pre-Delivery QA Gate
1. `0` `border-radius > 0`, `0` `backdrop-filter`/blur, `0` OS emojis.
2. All 4 themes × 3 accent modes pass `>= 4.5:1` text & `>= 3.0:1` UI border contrast.
3. Settings camera preview & all Stage/Theater/Floating/Pop-Out/Mobile video tiles render non-zero frames (`>= 140px`) on macOS WKWebView & Android WebView.
4. `960x600` desktop (`100%` & `150%`): uniform 5-button hardware dock, unclipped StatusBar, Portal-clamped popovers.
5. `375px` Android (portrait & landscape): `>= 48dp` targets, `>= 8dp` spacing, 4-side safe areas, valid landmarks.
6. `@media (prefers-reduced-motion: reduce)` active, `2px` `:focus-visible`, zero unlabeled icon buttons/inputs, Escape restores focus cleanly.
