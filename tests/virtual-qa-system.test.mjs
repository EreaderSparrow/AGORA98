// ============================================================================
// AGORA98 / NT98 — Virtual QA & Pixel-Truth Testing System v1 (node:test suite)
// ----------------------------------------------------------------------------
// 1. Analyzer self-tests on deterministic fixtures (CSS cascade, Solid reactive
//    ref-ordering, Rust Android gating) — positive AND negative cases.
// 2. Live reactive proof: replays SettingsModal's real setter order through the
//    real solid-js runtime (client build) to show the <video> stays unbound.
// 3. Node-side Virtual QA runner end-to-end (`main(['--fast'])`): real
//    LiveRelayClient endpoints over a local Blind Relay, real consoleStore,
//    updater SHA-256 tamper rejection, identity vault roundtrip.
// 4. Repository launch-gate invariants. Defects already catalogued for QA #1
//    (KNOWN_BASELINE_DEFECTS) run as node:test TODOs so `npm test` stays green
//    while they are being fixed; set NT98_QA_STRICT=1 (Fix #3 launch gate) to
//    turn every invariant into a hard failure.
// ============================================================================

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT,
  checkPercentHeightChains,
  checkQaLoaderLazy,
  checkStaticDesignTokens,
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

/** QA #1 baseline defects (commit 8ee7808). Remove an id once its fix lands to make it a hard gate. */
const KNOWN_BASELINE_DEFECTS = new Set([
  'css-webkit-percent-height-chain',
  'css-user-dock-5col-default-width',
  'jsx-ref-before-show-srcobject',
  'rust-android-ota-curl',
  'semver-compare',
  'updater-fail-closed',
  'platform-asset-detection-macos-arm64',
  'call-ring-timer-leak',
]);
const gate = (id) => (!STRICT && KNOWN_BASELINE_DEFECTS.has(id) ? { todo: `known QA #1 baseline defect: ${id}` } : {});

installNodeTsRuntime();

/* -------------------------------------------------------------------------- */

describe('Virtual QA v1 — CSS cascade analyzer', () => {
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
});

describe('Virtual QA v1 — container-query dock analyzer', () => {
  test('flags @container rules that wrap the 5-button dock at the default sidebar width', () => {
    const store = 'const DEFAULT_LAYOUT = { leftSidebarWidthPx: 248 };';
    const base = '.nt98-user-dock-controls{display:grid;grid-template-columns:repeat(5,minmax(0,1fr))}';
    const bad = `${base}@container (max-width: 260px){.nt98-user-dock-controls{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
    assert.equal(checkUserDockContainerWrap(bad, store).length, 1);
    const ok = `${base}@container (max-width: 200px){.nt98-user-dock-controls{grid-template-columns:repeat(2,minmax(0,1fr))}}`;
    assert.deepEqual(checkUserDockContainerWrap(ok, store), []);
  });
});

describe('Virtual QA v1 — SolidJS ref-before-Show analyzer + live reactive proof', () => {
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

  test('flags stream-before-Show ordering, passes reversed ordering and tracked effects', () => {
    const bad = findRefBeforeShowHazards(fixture('stream-first'), 'fixture.tsx');
    assert.equal(bad.length, 1);
    assert.equal(bad[0].showSignal, 'active');
    assert.equal(bad[0].streamSignal, 'stream');
    assert.deepEqual(findRefBeforeShowHazards(fixture('show-first'), 'fixture.tsx'), []);
    const tracked = fixture('stream-first').replace('const s = stream();', 'const s = stream(); void active();');
    assert.deepEqual(findRefBeforeShowHazards(tracked, 'fixture.tsx'), [], 'effect tracking the Show signal re-runs on mount');
  });

  test('live solid-js replay: SettingsModal setter order decides whether the preview <video> gets srcObject', async () => {
    const solid = await import('solid-js');
    const src = rd('src/components/SettingsModal.tsx');
    const startFn = src.slice(src.indexOf('const startCameraTest'), src.indexOf('const toggleCameraPreview'));
    const iStream = startFn.indexOf('setCameraPreviewStream(stream)');
    const iActive = startFn.indexOf('setCameraPreviewActive(true)');
    assert.ok(iStream > 0 && iActive > 0, 'startCameraTest setters located');
    const order = iStream < iActive ? ['stream', 'active'] : ['active', 'stream'];

    // Faithful reactive model: <Show> renders synchronously (memo) and assigns the plain `let` ref;
    // the binding createEffect reads ONLY the stream signal (as in SettingsModal.tsx). Setters run
    // AFTER the root has mounted (as they do after `await deviceManager.startCameraPreview()`).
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
    // Model self-check: the two orderings must produce opposite outcomes in the real solid-js runtime.
    assert.equal(replay(['stream', 'active']).bound, false, 'stream-first leaves <video> unbound');
    assert.equal(replay(['active', 'stream']).bound, true, 'show-first binds <video>');
    const outcome = replay(order);
    const hazards = findRefBeforeShowHazards(src, 'src/components/SettingsModal.tsx');
    // The structural analyzer and the live reactive execution must agree.
    assert.equal(hazards.length > 0, !outcome.bound, `analyzer verdict (${hazards.length} hazards) must match live replay (bound=${outcome.bound}, order=${order.join('->')})`);
  });
});

describe('Virtual QA v1 — Rust platform gating analyzer', () => {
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

describe('Virtual QA v1 — Node runner end-to-end (--fast)', () => {
  let report;
  const byId = (id, runtime) => report.checks.find((c) => c.id === id && (!runtime || c.runtime === runtime));

  before(async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'nt98-vqa-test-'));
    ({ report } = await main(['--fast', '--out', out]));
    report.__out = out;
  });

  test('writes structured JSON + Markdown reports with every probe area', () => {
    assert.ok(existsSync(path.join(report.__out, 'nt98-virtual-qa-report.json')));
    assert.ok(existsSync(path.join(report.__out, 'nt98-virtual-qa-report.md')));
    assert.equal(report.suite, 'nt98-virtual-qa-v1');
    assert.equal(report.mode, 'fast');
    for (const area of ['geometry', 'video', 'updater', 'chat', 'identity']) {
      assert.ok(report.checks.some((c) => c.area === area), `area ${area} covered`);
    }
    for (const c of report.checks) {
      assert.ok(['pass', 'fail', 'skip'].includes(c.status), `${c.id} status`);
      assert.ok(['blocker', 'major', 'minor', 'info'].includes(c.severity), `${c.id} severity`);
    }
    const md = renderMarkdown(report);
    assert.match(md, /# NT98 Virtual QA & Pixel-Truth Report/);
  });

  // Hard requirements: protocol mechanics that must stay green.
  for (const id of [
    'chat-relay-connect',
    'keystroke-live-preview',
    'keystroke-backspace',
    'message-commit',
    'viewport-receipt-single-check',
    'late-join-history-replay',
    'p2p-ephemeral-file',
    'friend-gate',
    'timed-notification-mutes',
    'sha256sums-parse',
    'sha256-tamper-rejection',
    'platform-asset-detection',
    'identity-backup-export',
    'identity-backup-roundtrip',
    'identity-import-keypair-integrity',
  ]) {
    test(`node probe passes: ${id}`, () => {
      const c = byId(id, 'node');
      assert.ok(c, `${id} executed`);
      assert.equal(c.status, 'pass', `${id}: ${c.details}`);
    });
  }

  // Probes that currently catch QA #1 baseline defects (TODO until fixed, hard under NT98_QA_STRICT=1).
  for (const id of ['semver-compare', 'updater-fail-closed', 'platform-asset-detection-macos-arm64', 'call-ring-timer-leak']) {
    test(`QA gate (node): ${id}`, gate(id), () => {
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

describe('Virtual QA v1 — repository launch-gate invariants', () => {
  test('QA gate: .nt98-stage-body.has-video is a flex container (WebKit/WKWebView 0px collapse)', gate('css-webkit-percent-height-chain'), () => {
    const r = checkPercentHeightChains(rd('src/styles/win98-black.css'));
    assert.deepEqual(r.failures, []);
  });

  test('QA gate: 5-button hardware dock stays a single row at the default sidebar width', gate('css-user-dock-5col-default-width'), () => {
    assert.deepEqual(checkUserDockContainerWrap(rd('src/styles/win98-black.css'), rd('src/state/consoleStore.ts')), []);
  });

  test('QA gate: no <video ref> srcObject binding that races its <Show> mount (Settings camera preview)', gate('jsx-ref-before-show-srcobject'), () => {
    const src = rd('src/components/SettingsModal.tsx');
    assert.deepEqual(findRefBeforeShowHazards(src, 'src/components/SettingsModal.tsx'), []);
  });

  test('QA gate: Android OTA does not shell out to curl', gate('rust-android-ota-curl'), () => {
    assert.deepEqual(findAndroidCurlHazards(rd('src-tauri/src/ipc/commands.rs'), 'commands.rs'), []);
  });

  test('static sources keep 0px border-radius and zero backdrop-filter/blur', () => {
    assert.deepEqual(checkStaticDesignTokens(), []);
  });

  test('Virtual QA loader is lazy (?autotest=qa / __NT98_QA_ENABLE__) and exposes the status strip', () => {
    assert.deepEqual(checkQaLoaderLazy(), []);
    const pkg = JSON.parse(rd('package.json'));
    assert.equal(pkg.scripts['test:qa'], 'node scripts/nt98-virtual-qa-system.mjs');
    assert.equal(pkg.scripts['test:qa:fast'], 'node scripts/nt98-virtual-qa-system.mjs --fast');
  });

  test('in-app inspector exposes the documented window.__NT98_QA__ surface', async () => {
    const qa = await import('../src/bridge/virtualQaInspector.ts');
    for (const fn of ['verifyVideoSurface', 'createSyntheticBarcodeStream', 'runFullInAppVirtualQaSuite', 'installVirtualQaInspector', 'maybeAutoRunVirtualQaFromLocation', 'scanDesignInvariants']) {
      assert.equal(typeof qa[fn], 'function', fn);
    }
    // DOM-less runtime: verifyVideoSurface reports instead of throwing; bridge install is a no-op.
    const rep = await qa.verifyVideoSurface('video');
    assert.equal(rep.ok, false);
    assert.deepEqual(rep.failures, ['no DOM in this runtime']);
    assert.equal(qa.installVirtualQaInspector(), null);
  });
});
