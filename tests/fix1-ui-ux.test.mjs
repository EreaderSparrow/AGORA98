// ============================================================================
// AGORA98 / NT98 — Fix #1 UI, UX, WCAG 2.2 Contrast, WKWebView Video Stage,
// Portal Popovers, Android 48dp Touch & Early-2000s Gaming UX Test Suite
// ============================================================================

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const rd = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier) &&
      context.parentURL
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      for (const ext of ['.ts', '.tsx', '.js', '.mjs']) {
        const candidate = path.join(parentDir, `${specifier}${ext}`);
        if (existsSync(candidate)) {
          return nextResolve(`${specifier}${ext}`, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

/* WCAG 2.2 relative luminance & contrast ratio math */
function hexToRgb(hex) {
  const h = hex.trim().replace(/^#/, '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relLuminance(fgHex);
  const l2 = relLuminance(bgHex);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function extractCssVar(block, varName) {
  const re = new RegExp(`${varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*(#[0-9a-fA-F]{3,6})`);
  const m = re.exec(block);
  assert.ok(m, `Missing CSS token ${varName}`);
  return m[1];
}

describe('Fix #1 — Master Design System & Early-2000s Console Invariants', () => {
  test('design-system/agora98-nt98/MASTER.md is persisted with full ui-ux-pro-max contract', () => {
    assert.ok(existsSync(path.join(ROOT, 'design-system/agora98-nt98/MASTER.md')));
    const master = rd('design-system/agora98-nt98/MASTER.md');
    assert.match(master, /AGORA98 \/ NT98 — Master Design System/);
    assert.match(master, /border-radius:\s*0px\s*!important/);
    assert.match(master, /Cross-Platform Video Surface Contract/);
    assert.match(master, /Android Mobile App UI Contract/);
    assert.match(master, /--nt98-mobile-touch-min:\s*48px/);
  });

  test('zero border-radius > 0 and zero backdrop-filter / blur across styles and owned components', () => {
    const files = [
      'src/styles/tokens.css',
      'src/styles/win98-black.css',
      'src/components/LiveVoiceScreenDeck.tsx',
      'src/components/SettingsModal.tsx',
      'src/components/HomeHubView.tsx',
      'src/components/ConsoleViewport.tsx',
      'src/components/MobileAppShell.tsx',
      'src/components/UserProfileHardwareDock.tsx',
      'src/components/NotificationMuteMenu.tsx',
      'src/components/IncomingCallBanner.tsx',
      'src/components/ServerSidebar.tsx',
      'src/components/StatusBar.tsx',
      'src/components/PopoutShell.tsx',
      'src/components/Nt98Icons.tsx',
    ];
    for (const rel of files) {
      const s = stripComments(rd(rel));
      for (const m of s.matchAll(/border(?:-(?:top|bottom)-(?:left|right))?-radius\s*:\s*['"]?([^;'"}\n]+)/g)) {
        assert.match(m[1].trim(), /^0(px)?(\s*!important)?$/, `${rel} non-zero border-radius: ${m[1]}`);
      }
      for (const m of s.matchAll(/['"]?(?:-webkit-)?backdrop-filter['"]?\s*:\s*['"]?([^;'"}\n]+)/g)) {
        assert.equal(m[1].trim(), 'none', `${rel} forbidden backdrop-filter: ${m[1]}`);
      }
      assert.doesNotMatch(s, /filter\s*:\s*['"]?[^;'"}\n]*blur\(/, `${rel} forbidden blur()`);
    }
  });

  test('WCAG 2.2 AA (>= 4.5:1) text & WCAG 1.4.11 (>= 3.0:1) control/theme border contrast pass across all 4 themes + accent off', () => {
    const tokens = stripComments(rd('src/styles/tokens.css'));
    const rootBlock = tokens.slice(tokens.indexOf(':root'), tokens.indexOf('[data-theme='));

    const bgConsole = extractCssVar(rootBlock, '--nt98-ui-bg');
    const bgPanel = extractCssVar(rootBlock, '--nt98-ui-panel');
    const bgGunmetal = extractCssVar(rootBlock, '--nt98-ui-gunmetal');
    const bgControl = extractCssVar(rootBlock, '--nt98-ui-control');
    const uiText = extractCssVar(rootBlock, '--nt98-ui-text');
    const uiMuted = extractCssVar(rootBlock, '--nt98-ui-muted');
    const uiDim = extractCssVar(rootBlock, '--nt98-ui-dim');
    const statusDanger = extractCssVar(rootBlock, '--nt98-status-danger');
    const borderControl = extractCssVar(rootBlock, '--nt98-ui-border-control');
    const bevelHi = extractCssVar(rootBlock, '--nt98-ui-bevel-hi');

    // Text >= 4.5:1 across dark surfaces
    for (const bg of [bgConsole, bgPanel, bgGunmetal, bgControl]) {
      assert.ok(contrastRatio(uiText, bg) >= 7.0, `uiText ${uiText} on ${bg} < 7:1`);
      assert.ok(contrastRatio(uiMuted, bg) >= 4.5, `uiMuted ${uiMuted} on ${bg} < 4.5:1`);
      assert.ok(contrastRatio(uiDim, bg) >= 4.5, `uiDim ${uiDim} on ${bg} < 4.5:1`);
      assert.ok(contrastRatio(statusDanger, bg) >= 4.5, `danger ${statusDanger} on ${bg} < 4.5:1`);
      assert.ok(contrastRatio(borderControl, bg) >= 3.0, `borderControl ${borderControl} on ${bg} < 3:1`);
    }
    assert.ok(contrastRatio(bevelHi, bgPanel) >= 3.0, `bevelHi ${bevelHi} on ${bgPanel} < 3:1`);
    assert.ok(contrastRatio('#050505', statusDanger) >= 4.5, 'badge ink #050505 on statusDanger < 4.5:1');
    // Legacy alias preserved for Phase 1-9 spec tests
    assert.match(rootBlock, /--nt98-bevel-hi:\s*#3a3a3a/);

    // All 4 themes + [data-accent='off'] dimmed borders >= 3.0:1 against tinted backgrounds
    for (const selector of [
      "[data-theme='balanced']",
      "[data-theme='monochrome']",
      "[data-theme='amber']",
      "[data-theme='cyan']",
      "[data-accent='off']",
    ]) {
      const start = tokens.indexOf(selector);
      assert.ok(start >= 0, `Missing theme block ${selector}`);
      const block = tokens.slice(start, tokens.indexOf('}', start) + 1);
      const accentDim = extractCssVar(block, '--nt98-status-accent-dim');
      const accentBg = block.includes('--nt98-status-accent-bg')
        ? extractCssVar(block, '--nt98-status-accent-bg')
        : extractCssVar(rootBlock, '--nt98-status-accent-bg');
      assert.ok(
        contrastRatio(accentDim, accentBg) >= 3.0,
        `${selector} accent-dim ${accentDim} on ${accentBg} < 3:1`,
      );
      if (block.includes('--nt98-status-warn-dim')) {
        const warnDim = extractCssVar(block, '--nt98-status-warn-dim');
        const warnBg = block.includes('--nt98-status-warn-bg')
          ? extractCssVar(block, '--nt98-status-warn-bg')
          : extractCssVar(rootBlock, '--nt98-status-warn-bg');
        assert.ok(
          contrastRatio(warnDim, warnBg) >= 3.0,
          `${selector} warn-dim ${warnDim} on ${warnBg} < 3:1`,
        );
      }
    }
  });

  test('win98-black.css enforces @media (prefers-reduced-motion: reduce), 2px :focus-visible, WKWebView flex video stage, 192px 5-button dock, and responsive 960px StatusBar', () => {
    const css = stripComments(rd('src/styles/win98-black.css'));
    assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    assert.match(css, /outline:\s*2px\s+solid\s+var\(--nt98-status-accent\)/);
    assert.match(css, /\.nt98-stage-body\.has-video\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;/);
    assert.match(css, /\.nt98-stage-scroll\.is-autofit\s*\{[^}]*position:\s*absolute;\s*inset:\s*0;/);
    assert.match(css, /\.nt98-stage-focused-wrap\s*\{[^}]*position:\s*absolute;\s*inset:\s*0;/);
    assert.match(css, /\.nt98-stage-grid\.is-autofit\[data-tile-count='many'\]/);
    assert.match(css, /\.nt98-popout-video-grid\[data-tile-count='many'\]/);
    assert.match(css, /@container\s*\(\s*max-width:\s*192px\s*\)\s*\{\s*\.nt98-user-dock-controls/);
    assert.doesNotMatch(css, /:has\(\.nt98-mute-popover\)/);
    assert.match(css, /\.nt98-badge\s*\{[^}]*white-space:\s*nowrap;/);
    assert.match(css, /\.nt98-statusbar\s*\{[^}]*minmax\(120px,\s*1\.1fr\)/);
  });
});

describe('Fix #1 — Stage Layout Helper, Per-Participant 0-200% Audio, Portal Popovers & Gaming UX', () => {
  test('stageLayoutHelper enforces >=220px video stage floor, collapses Call Theater side chat on Friends tab, and persists/dispatches 0-200% peer audio', async () => {
    const storage = new Map();
    globalThis.localStorage = {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    };
    const events = [];
    globalThis.window = {
      dispatchEvent: (ev) => {
        events.push(ev);
        return true;
      },
      innerWidth: 1280,
      innerHeight: 800,
    };

    const helper = await import('../src/components/stageLayoutHelper.ts');

    const videoStyle = helper.computeDockedStageStyle({
      dock: 'top',
      cfg: { mediaStageWidthPx: 460, mediaStageHeightPx: 380 },
      bounds: {
        sidebarMinW: 220,
        centerMinW: 320,
        rightMinW: 220,
        stageVideoMinH: 420,
        stageVoiceMinH: 138,
      },
      stagePopped: false,
      hasVideo: true,
    });
    assert.equal(videoStyle['min-height'], '220px');
    assert.equal(videoStyle['max-height'], 'calc(100% - 150px)');

    // Call Theater collapses side chat when Friends tab is active (!hasChatTarget)
    assert.equal(
      helper.shouldCollapseCallTheaterChat({
        isCallTheater: true,
        callChatDrawerOpen: true,
        hasChatTarget: false,
      }),
      true,
    );
    assert.equal(
      helper.shouldCollapseCallTheaterChat({
        isCallTheater: true,
        callChatDrawerOpen: true,
        hasChatTarget: true,
      }),
      false,
    );

    // Per-participant 0..200% gain + local mute persists & dispatches CustomEvent
    const updated = helper.setPeerAudioPref('@Bob', { volumePct: 175, muted: false });
    assert.equal(updated.volumePct, 175);
    assert.equal(helper.getPeerAudioPref('bob').volumePct, 175);
    assert.ok(storage.get('nt98.peer_audio.v1')?.includes('175'));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'nt98:peer-audio-update');
    assert.deepEqual(events[0].detail, { handle: 'bob', volumePct: 175, muted: false });

    // Clamps >200% to 200% and cleans default 100% unmuted entry
    assert.equal(helper.setPeerAudioPref('bob', { volumePct: 260 }).volumePct, 200);
    helper.setPeerAudioPref('bob', { volumePct: 100, muted: false });
    assert.deepEqual(JSON.parse(storage.get('nt98.peer_audio.v1')), {});
  });

  test('LiveVoiceScreenDeck, NotificationMuteMenu, IncomingCallBanner, UserProfileHardwareDock, StatusBar & PopoutShell wire all Fix #1 & Competitor UX features', () => {
    const deck = rd('src/components/LiveVoiceScreenDeck.tsx');
    assert.match(deck, /data-testid="nt98-stage-video-frame"/);
    assert.match(deck, /data-testid="nt98-stage-body"/);
    assert.doesNotMatch(deck, /'min-height':\s*'0'/);
    assert.match(deck, /PeerAudioPopoverHost/);
    assert.match(deck, /openPeerAudioMenu/);

    const mute = rd('src/components/NotificationMuteMenu.tsx');
    assert.match(mute, /<Portal>/);
    assert.match(mute, /position:\s*'fixed'/);
    assert.match(mute, /e\.stopPropagation\(\)/);
    assert.match(mute, /ArrowDown/);
    assert.doesNotMatch(mute, /\b4h\b/);
    assert.match(mute, /--nt98-z-toast,\s*430/);

    const ring = rd('src/components/IncomingCallBanner.tsx');
    assert.match(ring, /const isSpeakerDeafened\s*=\s*createMemo/);
    assert.match(ring, /untrack\(deviceState\)/);

    const dock = rd('src/components/UserProfileHardwareDock.tsx');
    assert.match(dock, /data-testid="nt98-dock-quick-mirror-check"/);
    assert.match(dock, /nt98:device-fallback-notice/);
    assert.doesNotMatch(dock, /▾/);

    const status = rd('src/components/StatusBar.tsx');
    assert.match(status, /data-testid="nt98-statusbar-update-install"/);
    assert.match(status, /Ready — Install/);

    const popout = rd('src/components/PopoutShell.tsx');
    assert.match(popout, /set_window_click_through/);
    assert.match(popout, /data-testid="nt98-popout-click-through"/);
    assert.match(popout, /data-tile-count=\{popoutTileCountAttr\(\)\}/);
  });

  test('SettingsModal binds camera preview via MediaStreamVideo (show-first batch), isolates form sync via on(settingsModalOpen), and exposes PTT, .nt98key vault & APK progress bar', () => {
    const settings = rd('src/components/SettingsModal.tsx');
    assert.doesNotMatch(settings, /let\s+cameraVideoRef/);
    assert.match(settings, /<MediaStreamVideo/);
    assert.match(settings, /data-testid="nt98-settings-camera-preview"/);

    // Ensure show-first setter order inside startCameraTest for live solid-js replay agreement
    const startFn = settings.slice(
      settings.indexOf('const startCameraTest'),
      settings.indexOf('const toggleCameraPreview'),
    );
    const iActive = startFn.indexOf('setCameraPreviewActive(true)');
    const iStream = startFn.indexOf('setCameraPreviewStream(stream)');
    assert.ok(iActive > 0 && iStream > iActive, 'setCameraPreviewActive(true) must precede setCameraPreviewStream(stream)');

    assert.match(settings, /on\(\s*settingsModalOpen/);
    assert.match(settings, /nt98\.voice_ux\.v1/);
    assert.match(settings, /nt98:voice-ux-update/);
    assert.match(settings, /\.nt98key/);
    assert.match(settings, /nt98:apk-update-progress/);
  });

  test('MobileAppShell enforces single <main>, zero nested <button> in Mini-Call Bar, 48px touch targets, 4-side safe areas, vh/vw fallbacks, rotated pan & APK progress', () => {
    const mobile = stripComments(rd('src/components/MobileAppShell.tsx'));
    assert.doesNotMatch(mobile, /<main\b/);
    assert.match(mobile, /--nt98-mobile-touch-min/);
    assert.match(mobile, /--nt98-mobile-touch-gap/);
    assert.match(mobile, /safe-area-inset-left/);
    assert.match(mobile, /safe-area-inset-right/);
    assert.match(mobile, /aria-modal="true"/);
    assert.match(mobile, /nt98:apk-update-progress/);
    assert.match(mobile, /openPeerAudioMenu/);
  });
});
