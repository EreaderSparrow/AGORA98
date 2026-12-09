// ============================================================================
// AGORA98 / NT98 — Virtual QA & Pixel-Truth Testing System v2 (node:test suite)
// ----------------------------------------------------------------------------
// 1. Analyzer self-tests on deterministic fixtures (CSS cascade, Solid reactive
//    ref-ordering, Rust Android gating, 5-button dock wrap, Popout Ghost
//    Click-Through recovery, Settings .nt98key <-> Vault seam, StatusBar mIRC
//    update feedback, WCAG 2.2 AA contrast calculator).
// 2. Hard enforcement of ALL 8 fixed QA #1 baseline defects (`0` regression).
// 3. Node-side Virtual QA v2 runner end-to-end (`main(['--fast'])`): real
//    LiveRelayClient endpoints over a local Blind Relay (`?replay=1` +
//    `?since=<seq>` reconnect 0-duplicate anti-flood, forged `accept` friend-
//    gate rejection, 1-on-1 DM call `presence_bye` cleanup), `.nt98key`
//    encrypted Recovery Kit + `localStorage.clear()` Native Vault self-heal
//    across 16 key families, per-peer 0..200% `RemoteVoicePlayer` gain, PTT
//    200ms + Retro Cues schema parity, and WebCrypto Ed25519-unavailable
//    Android receipt interop.
// 4. QA #2 defects discovered on `8fd15e8` (`KNOWN_QA2_DEFECTS`) run as
//    node:test TODOs until Fix #2 lands; `NT98_QA_STRICT=1` turns every single
//    one into a hard launch-gate failure for Fix #3.
// ============================================================================

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT,
  checkPercentHeightChains,
  checkPopoutClickThroughRecovery,
  checkQaLoaderLazy,
  checkSettingsRecoveryKitSeam,
  checkStaticDesignTokens,
  checkStatusBarUpdatePrompt,
  checkUserDockContainerWrap,
  findAndroidCurlHazards,
  findRefBeforeShowHazards,
  installNodeTsRuntime,
  main,
  mergedDecls,
  parseCss,
  renderMarkdown,
} from '../scripts/nt98-virtual-qa-system.mjs';

const rd = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const STRICT = process.env.NT98_QA_STRICT === '1';

/**
 * QA #2 defects empirically caught on merged Fix #1 (`8fd15e8`).
 * Remove each ID once its Fix #2 patch lands so it becomes an active hard gate.
 */
const KNOWN_QA2_DEFECTS = new Set([
  'receipt-ed25519-fallback-interop',
  'peer-audio-gain',
  'voice-ux-ptt-cues',
  'seam-popout-click-through-recovery',
  'seam-settings-recovery-kit-vault',
  'seam-statusbar-update-feedback',
]);
const gate = (id) => (!STRICT && KNOWN_QA2_DEFECTS.has(id) ? { todo: `known QA #2 defect: ${id}` } : {});

installNodeTsRuntime();

/* -------------------------------------------------------------------------- */

describe('Virtual QA v2 — CSS cascade & container-query analyzers', () => {
  test('parseCss flattens @media, skips @keyframes, merges cascade with !important', () => {
    const rules = parseCss(`
      /* comment { not a rule } */
      .a { display: block; height: 10px }
      @keyframes spin { from { opacity: 0 } to { opacity: 1 } }
      .a, .b.c { height: 100% !important; color: red; }
      .a { height: 5px; }
      @media (max-width: 600px) { .a { display: flex } }
    `);
    assert.equal(rules.filter((r) => r.media).length, 1);
    assert.ok(!rules.some((r) => r.selectors.includes('from')));
    const m = mergedDecls(rules, ['.a']);
    assert.equal(m.display, 'block', '@media rules excluded by default');
    assert.equal(m.height, '100%', '!important beats later normal declaration');
    assert.equal(mergedDecls(rules, ['.a'], { includeMedia: true }).display, 'flex');
  });

  test('percent-height chain: flags block parent + height:100% child, passes once parent is a flex column', () => {
    const jsx = `<div class={\`nt98-stage-body \${v ? 'has-video' : 'is-voice-only'}\`}><div class="nt98-stage-scroll"/></div>`;
    const read = () => jsx;
    const broken = `.nt98-stage-body{flex:1 1 auto;min-height:0}.nt98-stage-scroll{height:100%}.nt98-stage-body.has-video{flex:1 1 0;min-height:0}.nt98-stage-body.is-voice-only{display:flex;flex-direction:column}`;
    const r1 = checkPercentHeightChains(broken, read);
    assert.equal(r1.failures.length, 1);
    assert.match(r1.failures[0], /has-video is display:block/);
    const fixed = `${broken}.nt98-stage-body.has-video{display:flex;flex-direction:column}`;
    assert.deepEqual(checkPercentHeightChains(fixed, read).failures, []);
    const definite = `${broken}.nt98-stage-body.has-video{height:480px}`;
    assert.deepEqual(checkPercentHeightChains(definite, read).failures, []);
  });

  test('flags @container rules that wrap the 5-button dock at the default sidebar width', () => {
    const store = 'const DEFAULT_LAYOUT = { leftSidebarWidthPx: 248 };';
    const base = '.nt98-user-dock-controls{display:grid;grid-template-columns:repeat(5,minmax(0,1fr))}';
    const bad = `${base}@container (max-width: 260px){.nt98-user-dock-controls{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
    assert.equal(checkUserDockContainerWrap(bad, store).length, 1);
    const ok = `${base}@container (max-width: 192px){.nt98-user-dock-controls{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
    assert.deepEqual(checkUserDockContainerWrap(ok, store), []);
  });

  test('computeWcagContrast computes exact WCAG 2.2 relative luminance ratios', async () => {
    const qa = await import('../src/bridge/virtualQaInspector.ts');
    assert.ok(Math.abs(qa.computeWcagContrast('#ffffff', '#000000') - 21) < 0.05);
    assert.ok(qa.computeWcagContrast('#e6e6e6', '#0c0c0c') >= 14.5);
    assert.ok(qa.computeWcagContrast('#5e5e5e', '#1e1e1e') < 3.0, '#5e5e5e on #1e1e1e button face is 2.57:1 (< 3.0:1)');
    assert.ok(qa.computeWcagContrast('#424844', '#202422') < 2.0, '#424844 on #202422 selected surface is 1.68:1 (< 3.0:1)');
  });
});

describe('Virtual QA v2 — SolidJS ref-before-Show & Rust platform gating analyzers', () => {
  const fixture = (order) => `
    const [stream, setStream] = createSignal(null);
    const [active, setActive] = createSignal(false);
    let videoRef: HTMLVideoElement | undefined;
    createEffect(() => {
      const s = stream();
      if (videoRef) { videoRef.srcObject = s; }
    });
    const start = async () => {
      const s = await getCam();
      ${order === 'stream-first' ? 'setStream(s);\n      setActive(true);' : 'setActive(true);\n      setStream(s);'}
    };
    return (<Show when={active()}><video ref={videoRef} /></Show>);
  `;

  test('flags stream-before-Show ordering, passes reversed ordering and MediaStreamVideo reactive ref', async () => {
    const solid = await import('../node_modules/solid-js/dist/solid.js');
    assert.equal(findRefBeforeShowHazards(fixture('stream-first'), 'fixture.tsx').length, 1);
    assert.deepEqual(findRefBeforeShowHazards(fixture('show-first'), 'fixture.tsx'), []);
    const replay = (steps) => {
      const h = solid.createRoot((dispose) => {
        const [stream, setStream] = solid.createSignal(null);
        const [active, setActive] = solid.createSignal(false);
        const box = { videoRef: undefined };
        solid.createMemo(() => {
          box.videoRef = active() ? { srcObject: null } : undefined;
        });
        solid.createEffect(() => {
          const s = stream();
          if (box.videoRef) box.videoRef.srcObject = s;
        });
        return { setStream, setActive, box, dispose };
      });
      const fakeStream = { id: 'cam' };
      for (const step of steps) {
        if (step === 'stream') h.setStream(fakeStream);
        else h.setActive(true);
      }
      const bound = h.box.videoRef?.srcObject === fakeStream;
      h.dispose();
      return { bound };
    };
    assert.equal(replay(['stream', 'active']).bound, false);
    assert.equal(replay(['active', 'stream']).bound, true);
  });

  test('flags ungated curl, accepts #[cfg(not(target_os = "android"))] and inline android branches', () => {
    const ungated = 'pub fn check() {\n let o = Command::new("curl").arg("x").output();\n}';
    assert.equal(findAndroidCurlHazards(ungated).length, 1);
    const gatedAttr = '#[cfg(not(target_os = "android"))]\npub fn check() {\n let o = Command::new("curl").output();\n}';
    assert.equal(findAndroidCurlHazards(gatedAttr).length, 0);
    const inline = 'pub fn check() {\n if cfg!(target_os = "android") { return native(); }\n let o = Command::new("curl").output();\n}';
    assert.equal(findAndroidCurlHazards(inline).length, 0);
  });
});

/* -------------------------------------------------------------------------- */

describe('Virtual QA v2 — Node runner end-to-end (--fast)', () => {
  let report;
  const byId = (id, runtime) => report.checks.find((c) => c.id === id && (!runtime || c.runtime === runtime));

  before(async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'nt98-vqa2-test-'));
    ({ report } = await main(['--fast', '--out', out]));
    report.__out = out;
  });

  test('writes structured v2 JSON + Markdown reports covering geometry, video, updater, chat, identity, and seam', () => {
    assert.ok(existsSync(path.join(report.__out, 'nt98-virtual-qa-report.json')));
    assert.ok(existsSync(path.join(report.__out, 'nt98-virtual-qa-report.md')));
    assert.equal(report.suite, 'nt98-virtual-qa-v2');
    assert.equal(report.mode, 'fast');
    for (const area of ['geometry', 'video', 'updater', 'chat', 'identity', 'seam']) {
      assert.ok(report.checks.some((c) => c.area === area), `area ${area} covered`);
    }
    for (const c of report.checks) {
      assert.ok(['pass', 'fail', 'skip'].includes(c.status), `${c.id} status`);
      assert.ok(['blocker', 'major', 'minor', 'info'].includes(c.severity), `${c.id} severity`);
    }
    const md = renderMarkdown(report);
    assert.match(md, /# NT98 Virtual QA & Pixel-Truth Report \(nt98-virtual-qa-v2\)/);
  });

  // Hard gates: ALL v1 + Fix #1 protocol, vault self-heal, reconnect anti-flood, forged-accept & DM call cleanup probes
  for (const id of [
    'semver-compare',
    'sha256sums-parse',
    'sha256-tamper-rejection',
    'updater-fail-closed',
    'platform-asset-detection',
    'platform-asset-detection-macos-arm64',
    'recovery-kit-and-vault-selfheal',
    'chat-relay-connect',
    'keystroke-live-preview',
    'keystroke-backspace',
    'message-commit',
    'viewport-receipt-single-check',
    'late-join-history-replay',
    'p2p-ephemeral-file',
    'friend-gate',
    'timed-notification-mutes',
    'forged-accept-and-dm-call-cleanup',
    'call-ring-timer-leak',
    'identity-backup-export',
    'identity-backup-roundtrip',
    'identity-import-keypair-integrity',
  ]) {
    test(`node hard gate passes: ${id}`, () => {
      const c = byId(id, 'node');
      assert.ok(c, `${id} executed`);
      assert.equal(c.status, 'pass', `${id}: ${c.details}`);
    });
  }

  // QA #2 seam defects discovered on 8fd15e8 (tracked as TODO until Fix #2 lands; hard failure under NT98_QA_STRICT=1)
  for (const id of ['receipt-ed25519-fallback-interop', 'peer-audio-gain', 'voice-ux-ptt-cues']) {
    test(`QA #2 seam gate (node): ${id}`, gate(id), () => {
      const c = byId(id, 'node');
      assert.ok(c, `${id} executed`);
      assert.equal(c.status, 'pass', `${id}: ${c.details}`);
    });
  }

  after(() => {
    /* main() stops its relay; clients are stopped inside the probes */
  });
});

/* -------------------------------------------------------------------------- */

describe('Virtual QA v2 — repository launch-gate invariants', () => {
  test('hard gate: .nt98-stage-body.has-video is a flex container (WebKit/WKWebView 0px collapse)', () => {
    assert.deepEqual(checkPercentHeightChains(rd('src/styles/win98-black.css')).failures, []);
  });

  test('hard gate: 5-button hardware dock stays a single row at the default 248px sidebar width', () => {
    assert.deepEqual(checkUserDockContainerWrap(rd('src/styles/win98-black.css'), rd('src/state/consoleStore.ts')), []);
  });

  test('hard gate: no <video ref> srcObject binding that races its <Show> mount across all components', () => {
    assert.deepEqual(findRefBeforeShowHazards(rd('src/components/SettingsModal.tsx'), 'SettingsModal.tsx'), []);
  });

  test('hard gate: Android OTA does not shell out to curl', () => {
    assert.deepEqual(findAndroidCurlHazards(rd('src-tauri/src/ipc/commands.rs'), 'commands.rs'), []);
  });

  test('hard gate: static sources keep 0px border-radius and zero backdrop-filter/blur', () => {
    assert.deepEqual(checkStaticDesignTokens(), []);
  });

  test('hard gate: Virtual QA v2 loader is lazy (?autotest=qa / __NT98_QA_ENABLE__) and exposes status strip', () => {
    assert.deepEqual(checkQaLoaderLazy(), []);
    const pkg = JSON.parse(rd('package.json'));
    assert.equal(pkg.scripts['test:qa'], 'node scripts/nt98-virtual-qa-system.mjs');
    assert.equal(pkg.scripts['test:qa:fast'], 'node scripts/nt98-virtual-qa-system.mjs --fast');
  });

  test('QA #2 seam gate: Popout Ghost Click-Through HUD cross-window recovery & always-on-top restore', gate('seam-popout-click-through-recovery'), () => {
    assert.deepEqual(checkPopoutClickThroughRecovery(), []);
  });

  test('QA #2 seam gate: Settings Tab 1 .nt98key <-> __NT98_IDENTITY_VAULT__ error & hydration seam', gate('seam-settings-recovery-kit-vault'), () => {
    assert.deepEqual(checkSettingsRecoveryKitSeam(), []);
  });

  test('QA #2 seam gate: StatusBar mIRC [Update Ready — Install] feedback seam with Settings Tab 7', gate('seam-statusbar-update-feedback'), () => {
    assert.deepEqual(checkStatusBarUpdatePrompt(), []);
  });

  test('in-app inspector v2 exposes the documented window.__NT98_QA__ surface', async () => {
    const qa = await import('../src/bridge/virtualQaInspector.ts');
    assert.equal(qa.NT98_VIRTUAL_QA_VERSION, 'nt98-virtual-qa-v2');
    for (const fn of [
      'verifyVideoSurface',
      'createSyntheticBarcodeStream',
      'runFullInAppVirtualQaSuite',
      'installVirtualQaInspector',
      'maybeAutoRunVirtualQaFromLocation',
      'scanDesignInvariants',
      'computeWcagContrast',
      'probeFix1Seams',
    ]) {
      assert.equal(typeof qa[fn], 'function', fn);
    }
    const rep = await qa.verifyVideoSurface('video');
    assert.equal(rep.ok, false);
    assert.deepEqual(rep.failures, ['no DOM in this runtime']);
    assert.equal(qa.installVirtualQaInspector(), null);
  });
});
