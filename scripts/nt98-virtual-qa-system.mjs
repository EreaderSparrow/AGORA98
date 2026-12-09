#!/usr/bin/env node
// ============================================================================
// AGORA98 / NT98 — Virtual QA & Pixel-Truth Testing System v1 (Node runner)
// ----------------------------------------------------------------------------
// Zero npm dependencies: node:* built-ins + ../server/nt98-blind-relay.mjs.
// (Optional: the repo's own `solid-js` client build is used to execute the real
//  consoleStore in Node, exactly like tests/phase12-*.test.mjs.)
//
//   node scripts/nt98-virtual-qa-system.mjs --fast
//       Static structural invariants (CSS cascade / JSX reactive ordering / Rust
//       platform gating / lazy loader) + live Node protocol probes against a local
//       Blind Relay (2-3 real LiveRelayClient endpoints) + updater SHA-256 tamper
//       & fail-closed probes + identity vault roundtrip/corruption probes.
//
//   node scripts/nt98-virtual-qa-system.mjs            (full mode)
//       --fast + every Node test suite (`node --test tests/*.test.mjs`) + vite build
//       + in-app `window.__NT98_QA__.runFullInAppVirtualQaSuite()` executed inside:
//         * macOS native WKWebView (debug `nt98-console` binary, dist served on :1420)
//         * Android `io.nt98.console` WebView via ADB + raw CDP (if a device is online)
//         * headless Chromium (desktop + `?mobile=1` shell, fake camera device) — unattended
//         * Safari / WebKit (opt-in `--safari`, same engine as WKWebView, visible window)
//
// Flags: --fast  --out <dir>  --no-macos  --no-android  --no-chromium  --safari  --no-node-tests
//        --real-capture (do not force synthetic camera/screen streams in WebViews)
//        --strict (exit 1 on any failing check, not only blockers)
// Writes `<out>/nt98-virtual-qa-report.json` + `.md` (default: $TMPDIR/nt98-virtual-qa).
// Exit code: 1 if any BLOCKER fails (or any failure with --strict), else 0.
// ============================================================================

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==========================================================================
   1. Static structural analyzers (exported for tests/virtual-qa-system.test.mjs)
   ========================================================================== */

function lineOf(src, idx) {
  return src.slice(0, idx).split('\n').length;
}

function parseDecls(body) {
  const out = {};
  let depth = 0;
  let cur = '';
  const parts = [];
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ';' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const p of parts) {
    const i = p.indexOf(':');
    if (i < 0) continue;
    const prop = p.slice(0, i).trim().toLowerCase();
    const value = p.slice(i + 1).trim();
    if (prop && !prop.includes('{')) out[prop] = value;
  }
  return out;
}

/** Minimal deterministic CSS parser: flattens @media/@supports, skips @keyframes/@font-face. */
export function parseCss(text) {
  const src = String(text).replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const walk = (s, media, base) => {
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf('{', i);
      if (open === -1) break;
      const prelude = s.slice(i, open).split(';').pop().trim();
      let depth = 1;
      let j = open + 1;
      while (j < s.length && depth) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') depth--;
        j++;
      }
      const body = s.slice(open + 1, j - 1);
      if (/^@(media|supports|container|layer)\b/.test(prelude)) walk(body, prelude, base + open + 1);
      else if (!prelude.startsWith('@')) {
        rules.push({
          selectors: prelude.split(',').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean),
          decls: parseDecls(body),
          media,
          offset: base + open,
        });
      }
      i = j;
    }
  };
  walk(src, null, 0);
  return rules;
}

/** Cascade-merge (source order, !important wins) of every non-media rule that lists one of `selectors` exactly. */
export function mergedDecls(rules, selectors, { includeMedia = false } = {}) {
  const want = new Set(selectors.map((s) => s.replace(/\s+/g, ' ').trim()));
  const out = {};
  const important = new Set();
  for (const r of rules) {
    if (r.media && !includeMedia) continue;
    if (!r.selectors.some((s) => want.has(s))) continue;
    for (const [k, v] of Object.entries(r.decls)) {
      const imp = /!important\s*$/.test(v);
      if (important.has(k) && !imp) continue;
      out[k] = v.replace(/\s*!important\s*$/, '');
      if (imp) important.add(k);
    }
  }
  return out;
}

/**
 * WebKit / WKWebView percentage-height chain invariant.
 * A child with `height: 100%` inside a flex item sized by `flex: 1 1 0` (no definite
 * height) resolves to `auto` in WebKit, so autofit stage grids/tiles with
 * `min-height: 0` collapse to 0px. The parent must itself be a flex/grid container
 * (so the child is sized by flex/stretch rather than an unresolvable percentage)
 * or have a definite height.
 */
export const STAGE_HEIGHT_CHAINS = [
  {
    id: 'stage-body-has-video',
    parent: ['.nt98-stage-body', '.nt98-stage-body.has-video'],
    child: ['.nt98-stage-scroll', '.nt98-stage-scroll.is-autofit'],
    jsx: { file: 'src/components/LiveVoiceScreenDeck.tsx', parentToken: "'has-video'", childToken: 'nt98-stage-scroll' },
  },
  {
    id: 'stage-body-voice-only',
    parent: ['.nt98-stage-body', '.nt98-stage-body.is-voice-only'],
    child: ['.nt98-stage-scroll', '.nt98-stage-body.is-voice-only .nt98-stage-scroll'],
    jsx: { file: 'src/components/LiveVoiceScreenDeck.tsx', parentToken: "'is-voice-only'", childToken: 'nt98-stage-scroll' },
  },
];

export function checkPercentHeightChains(cssText, readFile = rd) {
  const rules = parseCss(cssText);
  const failures = [];
  const details = [];
  for (const chain of STAGE_HEIGHT_CHAINS) {
    const jsxSrc = readFile(chain.jsx.file);
    const pIdx = jsxSrc.indexOf(chain.jsx.parentToken);
    const cIdx = pIdx >= 0 ? jsxSrc.indexOf(chain.jsx.childToken, pIdx) : -1;
    if (pIdx < 0 || cIdx < 0) {
      details.push(`${chain.id}: JSX nesting not found (skipped)`);
      continue;
    }
    const parent = mergedDecls(rules, chain.parent);
    const child = mergedDecls(rules, chain.child);
    const childPct = /^100%/.test(child.height ?? '');
    const display = (parent.display ?? 'block').trim();
    const isContainer = /^(inline-)?(flex|grid)$/.test(display);
    const definiteH = /^\d+(\.\d+)?(px|vh|svh|dvh|rem|em)$/.test((parent.height ?? '').trim());
    details.push(`${chain.id}: parent{display:${display}, flex:${parent.flex ?? '-'}, height:${parent.height ?? 'auto'}} child{height:${child.height ?? 'auto'}}`);
    if (childPct && !isContainer && !definiteH) {
      failures.push(
        `${chain.parent[chain.parent.length - 1]} is display:${display} (flex:${parent.flex ?? 'n/a'}, no definite height) but child ${chain.child[0]} uses height:${child.height} => percentage resolves to auto in WebKit/WKWebView and the autofit video grid collapses to 0px (needs display:flex; flex-direction:column)`,
      );
    }
  }
  return { failures, details };
}

function enclosingShowSignals(src, pos) {
  const stack = [];
  const re = /<Show\b[^>]*?when=\{\s*!?\s*([A-Za-z_$][\w$]*)\s*\(\s*\)[^>]*>|<\/Show>/g;
  let m;
  while ((m = re.exec(src)) && m.index < pos) {
    if (m[0].startsWith('</')) stack.pop();
    else stack.push({ signal: m[1], idx: m.index, negated: /when=\{\s*!/.test(m[0]) });
  }
  return stack.reverse();
}

function extractCreateEffectBodies(src) {
  const out = [];
  const re = /createEffect\(\s*\(\)\s*=>\s*\{/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let j = re.lastIndex;
    while (j < src.length && depth) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}') depth--;
      j++;
    }
    out.push({ body: src.slice(re.lastIndex, j - 1), idx: m.index });
  }
  return out;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * SolidJS "ref-before-Show" hazard: a `<video ref={plainLet}>` nested inside
 * `<Show when={flag()}>` whose srcObject is bound by a createEffect that does NOT
 * track `flag`, while the code sets the stream signal BEFORE flipping `flag` true.
 * The effect runs while the ref is still undefined and never re-runs, so the
 * mounted <video> keeps `srcObject === null` (black preview).
 */
export function findRefBeforeShowHazards(src, file = '(src)') {
  const hazards = [];
  for (const m of src.matchAll(/let\s+(\w+)\s*:\s*HTMLVideoElement\s*\|\s*undefined/g)) {
    const ref = m[1];
    const refPos = src.indexOf(`ref={${ref}}`);
    if (refPos < 0) continue;
    const shows = enclosingShowSignals(src, refPos).filter((s) => !s.negated && src.includes(`set${cap(s.signal)}(true)`));
    if (shows.length === 0) continue;
    const show = shows[0];
    const effects = extractCreateEffectBodies(src).filter((e) => new RegExp(`\\b${ref}\\.srcObject\\s*=`).test(e.body));
    for (const eff of effects) {
      const reads = new Set([...eff.body.matchAll(/\b([A-Za-z_$][\w$]*)\(\)/g)].map((x) => x[1]));
      if (reads.has(show.signal)) continue;
      for (const sig of reads) {
        const setter = `set${cap(sig)}(`;
        if (!src.includes(setter)) continue;
        let i = -1;
        while ((i = src.indexOf(setter, i + 1)) !== -1) {
          const arg = src.slice(i + setter.length, src.indexOf(')', i)).trim();
          if (!arg || arg === 'null' || arg === 'undefined') continue;
          const window = src.slice(i, i + 400);
          const showSet = window.indexOf(`set${cap(show.signal)}(true)`);
          if (showSet > 0) {
            hazards.push({
              file,
              ref,
              showSignal: show.signal,
              streamSignal: sig,
              effectLine: lineOf(src, eff.idx),
              setterLine: lineOf(src, i),
              order: [`set${cap(sig)}(${arg})`, `set${cap(show.signal)}(true)`],
            });
            break;
          }
        }
      }
    }
  }
  return hazards;
}

/** Rust `Command::new("curl")` reachable on Android (no curl binary in app sandbox). */
export function findAndroidCurlHazards(rustSrc, file = '(rust)') {
  const hazards = [];
  for (const m of rustSrc.matchAll(/Command::new\(\s*"curl"\s*\)/g)) {
    const before = rustSrc.slice(0, m.index);
    const fnMatches = [...before.matchAll(/(?:pub(?:\([^)]*\))?\s+)?fn\s+(\w+)\s*[<(]/g)];
    const fn = fnMatches[fnMatches.length - 1];
    const fnStart = fn ? fn.index : 0;
    const pre = rustSrc.slice(Math.max(0, fnStart - 240), fnStart);
    const inFn = rustSrc.slice(fnStart, m.index);
    const gatedAttr = /#\[cfg\(\s*not\(\s*target_os\s*=\s*"android"\s*\)\s*\)\]\s*$/.test(pre.trimEnd()) || /#\[cfg\(not\(target_os = "android"\)\)\]/.test(pre.slice(-120));
    const gatedInline = /target_os\s*=\s*"android"/.test(inFn);
    if (!gatedAttr && !gatedInline) {
      hazards.push({ file, fn: fn ? fn[1] : '(unknown)', line: lineOf(rustSrc, m.index) });
    }
  }
  return hazards;
}

function listFiles(dir, exts, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) listFiles(p, exts, acc);
    else if (exts.some((e) => name.endsWith(e))) acc.push(p);
  }
  return acc;
}

export function checkQaLoaderLazy(root = ROOT) {
  const failures = [];
  const app = readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  if (!/import\(\s*['"]\.\/bridge\/virtualQaInspector['"]\s*\)/.test(app)) failures.push('App.tsx lacks lazy import(\'./bridge/virtualQaInspector\')');
  if (!/get\('autotest'\)\s*===\s*'qa'/.test(app)) failures.push("App.tsx lacks ?autotest=qa gate");
  if (!/__NT98_QA_ENABLE__/.test(app)) failures.push('App.tsx lacks window.__NT98_QA_ENABLE__ gate');
  if (!/data-testid="nt98-qa-autotest-banner"/.test(app)) failures.push('App.tsx lacks data-testid="nt98-qa-autotest-banner" strip');
  for (const f of listFiles(path.join(root, 'src'), ['.ts', '.tsx'])) {
    const s = readFileSync(f, 'utf8');
    if (/^\s*import\s[^;]*?from\s+['"][^'"]*virtualQaInspector['"]/m.test(s)) failures.push(`${path.relative(root, f)} statically imports virtualQaInspector (production startup overhead)`);
  }
  const insp = readFileSync(path.join(root, 'src/bridge/virtualQaInspector.ts'), 'utf8');
  if (/^\s*import\s+(?!type\b)[^;]*from\s+['"]/m.test(insp)) failures.push('virtualQaInspector.ts has a runtime static import (must use dynamic import())');
  return failures;
}

export function checkStaticDesignTokens(root = ROOT) {
  const failures = [];
  const files = [
    ...listFiles(path.join(root, 'src/styles'), ['.css']),
    ...listFiles(path.join(root, 'src/components'), ['.tsx']),
    path.join(root, 'src/App.tsx'),
  ];
  for (const f of files) {
    const s = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of s.matchAll(/border(?:-(?:top|bottom)-(?:left|right))?-radius\s*:\s*['"]?([^;'"}\n]+)/g)) {
      if (!/^0(px)?(\s*!important)?\s*$/.test(m[1].trim())) failures.push(`${path.relative(root, f)}:${lineOf(s, m.index)} border-radius:${m[1].trim()}`);
    }
    for (const m of s.matchAll(/['"]?(?:-webkit-)?backdrop-filter['"]?\s*:\s*['"]?([^;'"}\n]+)/g)) {
      if (m[1].trim() !== 'none') failures.push(`${path.relative(root, f)}:${lineOf(s, m.index)} backdrop-filter:${m[1].trim()}`);
    }
    for (const m of s.matchAll(/filter\s*:\s*['"]?[^;'"}\n]*blur\(/g)) failures.push(`${path.relative(root, f)}:${lineOf(s, m.index)} blur()`);
  }
  return failures;
}

/**
 * The bottom-left hardware dock must stay a single row of 5 uniform cells at the DEFAULT
 * sidebar width: any `@container (max-width: N)` rule with N >= default width that changes
 * `.nt98-user-dock-controls` grid-template-columns away from 5 columns wraps it at rest.
 */
export function checkUserDockContainerWrap(cssText, storeSrc) {
  const failures = [];
  const def = Number((storeSrc.match(/leftSidebarWidthPx:\s*(\d+)/) ?? [])[1] ?? 248);
  for (const r of parseCss(cssText)) {
    if (!r.media || !r.selectors.includes('.nt98-user-dock-controls')) continue;
    const mw = /@container\s*(?:[\w-]+\s*)?\(\s*max-width:\s*(\d+)px\s*\)/.exec(r.media);
    const cols = r.decls['grid-template-columns'];
    if (!mw || !cols) continue;
    const n = (/repeat\(\s*(\d+)/.exec(cols) ?? [])[1];
    if (Number(mw[1]) >= def && Number(n ?? 0) !== 5) {
      failures.push(`${r.media} { .nt98-user-dock-controls { grid-template-columns: ${cols} } } matches the DEFAULT ${def}px sidebar (container ${def}px <= ${mw[1]}px) => the 5-button dock wraps into ${n ?? '?'} columns at rest`);
    }
  }
  return failures;
}

/**
 * v2 Seam Analyzer — Xfire / Overlayed Popout Ghost Click-Through HUD Recovery:
 *  1. In Tauri (`commands.rs:set_window_click_through`), calling with `ignore = false` (restoring clicks)
 *     must NOT unconditionally force `win.set_always_on_top(true)`.
 *  2. Once an OS pop-out window sets `set_ignore_cursor_events(true)` and loses focus to a game or the
 *     main console, it CANNOT be clicked to refocus, so `PopoutShell`'s local `window` keydown listener
 *     never receives `Cmd/Ctrl+Shift+G`. Either a global OS shortcut or main-window (`App.tsx` /
 *     `popoutWindowManager.ts` `BroadcastChannel`) relay must forward `Cmd/Ctrl+Shift+G` / restore-clicks
 *     to `'nt98:restore-popout-clicks'`.
 */
export function checkPopoutClickThroughRecovery(root = ROOT) {
  const failures = [];
  const cmdSrc = readFileSync(path.join(root, 'src-tauri/src/ipc/commands.rs'), 'utf8');
  const fnIdx = cmdSrc.indexOf('pub fn set_window_click_through');
  if (fnIdx >= 0) {
    const fnSlice = cmdSrc.slice(fnIdx, fnIdx + 900);
    if (/win\.set_ignore_cursor_events\(ignore\);\s*let\s+_\s*=\s*win\.set_always_on_top\(true\)/.test(fnSlice)) {
      failures.push(
        'src-tauri/src/ipc/commands.rs:set_window_click_through unconditionally calls win.set_always_on_top(true) even when ignore=false (locks popout always-on-top after restoring clicks)',
      );
    }
  } else {
    failures.push('src-tauri/src/ipc/commands.rs missing set_window_click_through');
  }

  const popoutSrc = readFileSync(path.join(root, 'src/components/PopoutShell.tsx'), 'utf8');
  if (!popoutSrc.includes('data-testid="nt98-popout-click-through"')) {
    failures.push('PopoutShell.tsx missing data-testid="nt98-popout-click-through"');
  }
  const appSrc = readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const mgrSrc = readFileSync(path.join(root, 'src/bridge/popoutWindowManager.ts'), 'utf8');
  const stageSrc = readFileSync(path.join(root, 'src/components/LiveVoiceScreenDeck.tsx'), 'utf8');
  const chatSrc = readFileSync(path.join(root, 'src/components/ConsoleViewport.tsx'), 'utf8');
  const otherSources = `${appSrc}\n${mgrSrc}\n${stageSrc}\n${chatSrc}`;
  const hasCrossWindowRestore =
    otherSources.includes('nt98:restore-popout-clicks') ||
    otherSources.includes('restore-click') ||
    otherSources.includes('set_window_click_through');
  if (!hasCrossWindowRestore) {
    failures.push(
      'PopoutShell.tsx listens for Cmd/Ctrl+Shift+G & "nt98:restore-popout-clicks" ONLY on its own window: once OS click-through (set_ignore_cursor_events(true)) is active and the popout loses focus, it cannot be clicked to refocus and neither App.tsx nor popoutWindowManager forwards Cmd/Ctrl+Shift+G or a Restore Clicks signal across BroadcastChannel',
    );
  }
  return failures;
}

/**
 * v2 Seam Analyzer — SettingsModal Tab 1 `.nt98key` <-> `__NT98_IDENTITY_VAULT__`:
 *  1. When `vault.importEncrypted(raw, pass)` returns `{ ok: false }` (wrong passphrase, tampered AAD,
 *     or PBKDF2 iterations < 100k), `SettingsModal` must stop and report `rec.error` instead of falling
 *     through to `decryptRecoveryKitWebCrypto` (which re-runs 310k PBKDF2 a second time and accepts
 *     `iter >= 1000` without canonical AAD verification).
 *  2. When `vaultRestoredDirectly === true` (a pure vault snapshot `.nt98key` without `legacyBackupJson`),
 *     live `consoleStore` signals must be re-hydrated (not left showing stale pre-import `userProfile()`).
 */
export function checkSettingsRecoveryKitSeam(root = ROOT) {
  const failures = [];
  const src = readFileSync(path.join(root, 'src/components/SettingsModal.tsx'), 'utf8');
  const idx = src.indexOf('const handleImportBackup');
  if (idx < 0) return ['SettingsModal.tsx missing handleImportBackup'];
  const block = src.slice(idx, idx + 3800);
  const handlesExplicitFailure = /rec\.ok\s*===\s*false|rec\.invalidPassphrase/.test(block);
  if (!handlesExplicitFailure && block.includes('decryptRecoveryKitWebCrypto(envelope, pass)')) {
    failures.push(
      'SettingsModal.tsx:handleImportBackup ignores { ok: false, invalidPassphrase } from __NT98_IDENTITY_VAULT__.importEncrypted and falls through to decryptRecoveryKitWebCrypto (runs 310k PBKDF2 twice on wrong passphrase and bypasses identityVault 100k PBKDF2 floor & AAD check)',
    );
  }
  if (
    block.includes('vaultRestoredDirectly = true') &&
    !/if\s*\(\s*vaultRestoredDirectly\s*\)/.test(block)
  ) {
    failures.push(
      'SettingsModal.tsx:handleImportBackup sets vaultRestoredDirectly=true when .nt98key has no legacyBackupJson, skipping importIdentityBackupJson without re-hydrating live consoleStore signals (UI displays stale pre-import profile until reload)',
    );
  }
  return failures;
}

/**
 * v2 Seam Analyzer — StatusBar mIRC `[Update vX.Y.Z Ready — Install]` prompt:
 *  Verifies `[data-testid="nt98-statusbar-update-install"]` exists and that clicking it does not
 *  silently discard `installOrDownloadUpdate(info)` failure/SHA-256-mismatch verdicts.
 */
export function checkStatusBarUpdatePrompt(root = ROOT) {
  const failures = [];
  const src = readFileSync(path.join(root, 'src/components/StatusBar.tsx'), 'utf8');
  if (!src.includes('data-testid="nt98-statusbar-update-install"')) {
    failures.push('StatusBar.tsx missing data-testid="nt98-statusbar-update-install"');
  }
  if (/void\s+installOrDownloadUpdate\([^)]*\)\.catch\(/.test(src)) {
    failures.push(
      'StatusBar.tsx:handleInstallReadyUpdate fires `void installOrDownloadUpdate(info)` and discards its `{ ok, verifiedSha256, actionTaken }` return value — opening Settings Tab 7 with zero error/SHA-256 feedback if verification or download fails',
    );
  }
  return failures;
}

export function runStaticProbes(root = ROOT) {
  const read = (rel) => readFileSync(path.join(root, rel), 'utf8');
  const checks = [];
  const add = (id, title, severity, failures, metrics, explicitArea) =>
    checks.push({
      id,
      area:
        explicitArea ??
        (id.startsWith('rust')
          ? 'updater'
          : id.startsWith('seam')
            ? 'seam'
            : id.startsWith('css') || id.startsWith('design')
              ? 'geometry'
              : 'video'),
      title,
      status: failures.length ? 'fail' : 'pass',
      severity: failures.length ? severity : 'info',
      details: failures.length ? failures.join(' | ') : 'ok',
      durationMs: 0,
      metrics,
    });

  const chain = checkPercentHeightChains(read('src/styles/win98-black.css'), read);
  add('css-webkit-percent-height-chain', 'WebKit percentage-height chain: .nt98-stage-body.has-video must be a flex container', 'blocker', chain.failures, { details: chain.details });
  add(
    'css-user-dock-5col-default-width',
    'Uniform 5-button hardware dock stays one row at the default 248px sidebar',
    'major',
    checkUserDockContainerWrap(read('src/styles/win98-black.css'), read('src/state/consoleStore.ts')),
  );

  const hazards = [];
  for (const f of listFiles(path.join(root, 'src/components'), ['.tsx'])) {
    hazards.push(...findRefBeforeShowHazards(readFileSync(f, 'utf8'), path.relative(root, f)));
  }
  add(
    'jsx-ref-before-show-srcobject',
    'SolidJS <video ref> inside <Show>: srcObject effect must re-run after mount',
    'blocker',
    hazards.map((h) => `${h.file}:${h.setterLine} ${h.order.join(' -> ')} while effect (line ${h.effectLine}) binding ${h.ref}.srcObject does not track ${h.showSignal}() => mounted <video> keeps srcObject=null`),
    { hazards },
  );

  const rustFiles = listFiles(path.join(root, 'src-tauri/src'), ['.rs']);
  const curl = [];
  for (const f of rustFiles) curl.push(...findAndroidCurlHazards(readFileSync(f, 'utf8'), path.relative(root, f)));
  const tauriIpc = read('src/bridge/tauriIpc.ts');
  const fallbackOnlyOnThrow = /invoke<AppUpdateCheckResult>\('check_app_update'[\s\S]{0,200}catch\s*\{/.test(tauriIpc);
  add(
    'rust-android-ota-curl',
    'Android OTA: native updater must not shell out to curl (absent in Android app sandbox)',
    'blocker',
    curl.map((h) => `${h.file}:${h.line} fn ${h.fn}() spawns Command::new("curl") with no target_os="android" gating${fallbackOnlyOnThrow && h.fn === 'check_app_update' ? ' — returns Ok({error}) so tauriIpc never falls back to the JS checker => Android update check always fails' : ''}`),
    { hazards: curl },
  );

  add('design-static-0px-no-blur', 'Static sources: 0px border-radius, zero backdrop-filter/blur', 'major', checkStaticDesignTokens(root));
  add('qa-loader-lazy', 'Virtual QA loader is lazy (?autotest=qa / __NT98_QA_ENABLE__) with status strip', 'major', checkQaLoaderLazy(root));
  add('seam-popout-click-through-recovery', 'Popout Ghost Click-Through HUD: cross-window shortcut recovery & always-on-top restore', 'major', checkPopoutClickThroughRecovery(root), undefined, 'seam');
  add('seam-settings-recovery-kit-vault', 'Settings Tab 1 .nt98key <-> __NT98_IDENTITY_VAULT__ error & hydration seam', 'major', checkSettingsRecoveryKitSeam(root), undefined, 'seam');
  add('seam-statusbar-update-feedback', 'StatusBar mIRC [Update Ready — Install] feedback seam with Settings Tab 7', 'minor', checkStatusBarUpdatePrompt(root), undefined, 'seam');
  return checks;
}

/* ==========================================================================
   2. Node runtime environment for executing the real TS modules
   ========================================================================== */

let cachedNodeModulesDir = undefined;
export function resolveNodeModulesDir() {
  if (cachedNodeModulesDir !== undefined) return cachedNodeModulesDir;
  const local = path.join(ROOT, 'node_modules');
  if (existsSync(local)) {
    cachedNodeModulesDir = local;
    return local;
  }
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const shared = path.resolve(ROOT, common, '..', 'node_modules');
    if (existsSync(shared)) {
      cachedNodeModulesDir = shared;
      return shared;
    }
  } catch {}
  cachedNodeModulesDir = null;
  return null;
}

let hooksInstalled = false;
export function installNodeTsRuntime() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const nm = resolveNodeModulesDir();
  const solidClient = nm ? path.join(nm, 'solid-js', 'dist', 'solid.js') : '';
  const sharedParentUrl = nm ? pathToFileURL(path.join(nm, '..', 'package.json')).href : null;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier === 'solid-js' || specifier.endsWith('/node_modules/solid-js/dist/solid.js')) &&
        solidClient &&
        existsSync(solidClient)
      ) {
        return { url: pathToFileURL(solidClient).href, shortCircuit: true };
      }
      if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
        const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (sharedParentUrl && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('node:')) {
          return nextResolve(specifier, { ...context, parentURL: sharedParentUrl });
        }
        throw err;
      }
    },
  });
  if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage?.getItem !== 'function') {
    const map = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        key: (i) => [...map.keys()][i] ?? null,
        removeItem: (k) => map.delete(k),
        setItem: (k, v) => map.set(k, String(v)),
      },
    });
  }
  if (typeof globalThis.EventSource === 'undefined') globalThis.EventSource = NodeEventSource;
}

/** Minimal EventSource backed by node:http(s) so the real LiveRelayClient runs unmodified. */
export class NodeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this._listeners = new Map();
    this.onerror = null;
    this.onopen = null;
    this._closed = false;
    const transport = url.startsWith('https:') ? https : http;
    this._req = transport.get(url, { headers: { accept: 'text/event-stream' } }, (res) => {
      this._res = res;
      if (res.statusCode !== 200) {
        this.readyState = 2;
        this.onerror?.(new Error(`SSE ${res.statusCode}`));
        return;
      }
      this.readyState = 1;
      this.onopen?.({ type: 'open' });
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        if (this._closed) return;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          let lastEventId = '';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
            else if (line.startsWith('id:')) lastEventId = line.slice(3).trim();
          }
          const payload = { type: ev, data: data.join('\n'), lastEventId };
          this._enqueue(payload);
        }
      });
      res.on('error', () => {});
    });
    this._req.on('error', (err) => {
      if (!this._closed) this.onerror?.(err);
    });
  }
  /** HTML spec: every SSE event is dispatched in its OWN task (microtasks drain between events). */
  _enqueue(payload) {
    (this._queue ??= []).push(payload);
    if (this._draining) return;
    this._draining = true;
    const step = () => {
      const next = this._queue.shift();
      if (!next || this._closed) {
        this._draining = false;
        return;
      }
      for (const fn of [...(this._listeners.get(next.type) ?? [])]) fn(next);
      if (next.type === 'message') this.onmessage?.(next);
      setImmediate(step);
    };
    setImmediate(step);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  close() {
    this._closed = true;
    this.readyState = 2;
    try {
      this._res?.destroy();
    } catch {}
    try {
      this._req?.destroy();
    } catch {}
  }
}

/* ==========================================================================
   3. Node protocol / store probes (reuses src/bridge/virtualQaInspector.ts)
   ========================================================================== */

async function probeIdentityRoundtripNode(col) {
  const store = await import('../src/state/consoleStore.ts');
  const social = await import('../src/state/callAndSocialDomain.ts');
  const { randomBytes } = await import('node:crypto');
  const seedA = randomBytes(32).toString('hex');
  const seedB = randomBytes(32).toString('hex');
  const A = await social.deriveLocalIdentityBundle(seedA);
  const B = await social.deriveLocalIdentityBundle(seedB);
  const backup = (profile) =>
    JSON.stringify({ format: 'agora98-identity-backup-v4', appVersion: '0.5.2', exportedAtMs: Date.now(), profile, servers: [], friends: [], workspaces: {} });
  const baseProfile = { handle: 'qavault', displayName: 'QA Vault', statusText: 'Online', avatarColor: '#4a9eff', createdAtMs: 1 };

  await col.run('identity-backup-roundtrip', 'identity', 'Identity backup export -> import -> export roundtrip preserves seed + Ed25519/X25519 keys', 'blocker', async () => {
    const r = store.importIdentityBackupJson(backup({ ...baseProfile, secretSeedHex: seedA, publicKeyHex: A.publicKeyHex, dhPublicKeyHex: A.dhPublicKeyHex }));
    if (!r.ok) return `import rejected a valid backup: ${r.error}`;
    await sleep(30);
    const out = JSON.parse(store.exportIdentityBackupJson()).profile ?? {};
    const failures = [];
    if (out.secretSeedHex !== seedA) failures.push('secretSeedHex changed across roundtrip');
    if (out.publicKeyHex !== A.publicKeyHex) failures.push('publicKeyHex changed across roundtrip');
    if (out.dhPublicKeyHex !== A.dhPublicKeyHex) failures.push('dhPublicKeyHex changed across roundtrip');
    if (out.handle !== 'qavault') failures.push(`handle ${out.handle} !== qavault`);
    const re = await social.deriveLocalIdentityBundle(out.secretSeedHex ?? '');
    if (re.publicKeyHex !== out.publicKeyHex) failures.push('re-derived key from exported seed does not match exported publicKeyHex');
    return failures;
  });

  await col.run('identity-import-keypair-integrity', 'identity', 'Identity import rejects (or re-derives) mismatched / partial keypairs instead of corrupting the identity', 'major', async () => {
    const failures = [];
    // a) seed B + public keys of A (tampered / hand-edited backup)
    const r1 = store.importIdentityBackupJson(backup({ ...baseProfile, secretSeedHex: seedB, publicKeyHex: A.publicKeyHex, dhPublicKeyHex: A.dhPublicKeyHex }));
    await sleep(20);
    let p = JSON.parse(store.exportIdentityBackupJson()).profile ?? {};
    if (r1.ok && p.secretSeedHex === seedB && p.publicKeyHex !== B.publicKeyHex) {
      failures.push('accepted backup whose publicKeyHex does not belong to its secretSeedHex (signing key ≠ advertised key => identity corruption)');
    }
    // b) public keys of B but NO seed => merges local seed with foreign public keys
    store.importIdentityBackupJson(backup({ ...baseProfile, secretSeedHex: seedA, publicKeyHex: A.publicKeyHex, dhPublicKeyHex: A.dhPublicKeyHex }));
    const r2 = store.importIdentityBackupJson(backup({ ...baseProfile, publicKeyHex: B.publicKeyHex, dhPublicKeyHex: B.dhPublicKeyHex }));
    await sleep(20);
    p = JSON.parse(store.exportIdentityBackupJson()).profile ?? {};
    if (r2.ok && p.secretSeedHex === seedA && p.publicKeyHex === B.publicKeyHex) {
      failures.push('partial backup (keys without seed) merged foreign public keys with the local seed (keypair corruption)');
    }
    return failures;
  });
}

/**
 * callFriend() after the friendship is accepted, in a runtime where voice/mic init fails
 * (Node has no microphone, like a denied OS mic permission): the call falls back to idle,
 * but every ring interval created afterwards must still be cleared (no background timers).
 */
async function probeCallRingTimerLeak(col) {
  const store = await import('../src/state/consoleStore.ts');
  const relay = await import('../src/bridge/liveRelayClient.ts');
  const social = await import('../src/state/callAndSocialDomain.ts');
  await col.run('call-ring-timer-leak', 'chat', 'Failed call start (mic unavailable) leaves no orphaned ring interval timers', 'minor', async () => {
    const peer = `qaring${Date.now().toString(36)}`;
    const uri = relay.encodeFriendInviteUri({ relayUrl: 'https://relay.agora98.workers.dev', handle: peer, dmSecretB64Url: relay.generateWorkspaceSecretB64Url() });
    await store.addFriendByInviteOrHandle(uri);
    await store.acceptFriendRequest(peer);
    const live = new Set();
    const origSet = globalThis.setInterval;
    const origClear = globalThis.clearInterval;
    globalThis.setInterval = (fn, ms, ...rest) => {
      const t = origSet(fn, ms, ...rest);
      if (ms === social.CALL_RING_RETRY_MS) live.add(t);
      return t;
    };
    globalThis.clearInterval = (t) => {
      live.delete(t);
      return origClear(t);
    };
    let phaseAfter = '';
    let leaked = 0;
    try {
      await store.callFriend(peer, false);
      await sleep(30);
      phaseAfter = store.callSession().phase;
      leaked = live.size;
    } finally {
      store.hangUpCall();
      await sleep(10);
      globalThis.setInterval = origSet;
      globalThis.clearInterval = origClear;
      for (const t of live) origClear(t);
      store.removeFriend(peer);
    }
    if (phaseAfter === 'idle' && leaked > 0) {
      return `voice init failed => call reset to idle, but ${leaked} outgoing ring setInterval(${social.CALL_RING_RETRY_MS}ms) kept running (created after the teardown; the 30s ring timeout only clears it while phase==='outgoing_ringing', so it leaks forever)`;
    }
    return { failures: [], note: `phase after callFriend: ${phaseAfter}; live ring intervals: ${leaked}` };
  });
}

async function runNodeProbes(relayUrl) {
  installNodeTsRuntime();
  const qa = await import('../src/bridge/virtualQaInspector.ts');
  const col = new qa.QaCollector();
  await qa.probeUpdater(col, { runtime: 'node' });
  await qa.probeFix1Seams(col);
  await qa.probeChatMechanics(col, { relayUrl, mutateSocial: true });
  await probeCallRingTimerLeak(col);
  await qa.probeIdentityVault(col);
  await probeIdentityRoundtripNode(col);
  return col.checks;
}

/* ==========================================================================
   4. Full mode: Node test suites + in-WebView suites (macOS WKWebView, Android)
   ========================================================================== */

function runNodeTestSuites() {
  const files = readdirSync(path.join(ROOT, 'tests'))
    .filter((f) => f.endsWith('.test.mjs') && f !== 'virtual-qa-system.test.mjs')
    .map((f) => path.join('tests', f));
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const num = (k) => Number((out.match(new RegExp(`^# ${k} (\\d+)`, 'm')) ?? [])[1] ?? 0);
  const failing = [...out.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
  return { tests: num('tests'), pass: num('pass'), fail: num('fail'), skipped: num('skipped'), failing };
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

function ensureDistBuilt() {
  const nm = resolveNodeModulesDir() ?? path.join(ROOT, 'node_modules');
  const viteBin = path.join(nm, 'vite', 'bin', 'vite.js');
  if (!existsSync(viteBin)) return { ok: false, error: 'vite not installed (npm ci)' };
  const res = spawnSync(process.execPath, [viteBin, 'build', '--logLevel', 'error'], { cwd: ROOT, encoding: 'utf8' });
  return res.status === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout || '').slice(-600) };
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.wasm': 'application/wasm' };

function createDistServer({ query, onReport, onProgress }) {
  const dist = path.join(ROOT, 'dist');
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && u.pathname === '/__nt98_qa_report') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(204, { 'access-control-allow-origin': '*' });
        res.end();
        if (u.searchParams.get('progress') === '1') {
          onProgress?.(body);
          return;
        }
        try {
          onReport(JSON.parse(body));
        } catch {}
      });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' });
      res.end();
      return;
    }
    if (u.pathname === '/' && !u.searchParams.has('autotest')) {
      res.writeHead(302, { location: `/?${query}`, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    let file = path.join(dist, decodeURIComponent(u.pathname));
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(dist, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
}

function locateDebugBinary() {
  const candidates = [
    process.env.NT98_DEBUG_BIN,
    path.join(ROOT, 'target', 'debug', 'nt98-console'),
    path.join(ROOT, 'src-tauri', 'target', 'debug', 'nt98-console'),
  ].filter(Boolean);
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const mainRoot = path.resolve(ROOT, common, '..');
    candidates.push(path.join(mainRoot, 'target', 'debug', 'nt98-console'));
  } catch {}
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function runMacosWkWebViewSuite({ relayUrl, realCapture, log }) {
  if (process.platform !== 'darwin') return { skipped: 'not macOS' };
  const bin = locateDebugBinary();
  if (!bin) return { skipped: 'no target/debug/nt98-console binary (cargo build / npm run tauri build --debug)' };
  if (!(await isPortFree(1420, 'localhost')) || !(await isPortFree(1420, '127.0.0.1'))) {
    return { skipped: 'port 1420 busy (a `tauri dev` server is running) — stop it to let QA serve dist/ to the WKWebView' };
  }
  const built = ensureDistBuilt();
  if (!built.ok) return { error: `vite build failed: ${built.error}` };
  let report = null;
  const q = new URLSearchParams({ autotest: 'qa', autorun: '1', reportUrl: 'http://localhost:1420/__nt98_qa_report', relay: relayUrl });
  if (!realCapture) q.set('synthetic', '1');
  const server = createDistServer({ query: q.toString(), onReport: (r) => (report = r) });
  await new Promise((r) => server.listen(1420, 'localhost', r));
  log(`[macos] launching ${bin} (WKWebView -> http://localhost:1420/?${q})`);
  const child = spawn(bin, [], { stdio: 'ignore', env: { ...process.env, AGORA98_OFFLINE_UPDATE_CHECK: '1' } });
  const t0 = Date.now();
  while (!report && Date.now() - t0 < 150_000 && child.exitCode === null) await sleep(250);
  try {
    child.kill('SIGTERM');
  } catch {}
  await sleep(200);
  try {
    child.kill('SIGKILL');
  } catch {}
  await new Promise((r) => server.close(() => r()));
  if (!report) return { error: child.exitCode !== null ? `nt98-console exited early (code ${child.exitCode})` : 'no report posted within 150s' };
  return { report };
}

function locateChromium() {
  if (process.env.NT98_CHROMIUM_BIN && existsSync(process.env.NT98_CHROMIUM_BIN)) return process.env.NT98_CHROMIUM_BIN;
  const pw = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const linuxPw = path.join(os.homedir(), '.cache', 'ms-playwright');
  for (const base of [pw, linuxPw]) {
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base).filter((n) => n.startsWith('chromium_headless_shell-')).sort().reverse()) {
      for (const sub of readdirSync(path.join(base, d))) {
        const p = path.join(base, d, sub, process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell');
        if (existsSync(p)) return p;
      }
    }
  }
  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ]) if (existsSync(p)) return p;
  return null;
}

/**
 * Serves dist/ on a free port and lets an unattended browser engine run the REAL app with
 * `?autotest=qa&autorun=1` in a throwaway profile; the in-app suite POSTs its report back.
 */
async function runBrowserEngineSuite({ name, relayUrl, extraQuery = {}, launch, log, timeoutMs = 150_000 }) {
  const port = await findFreePort();
  let report = null;
  const q = new URLSearchParams({
    autotest: 'qa',
    autorun: '1',
    qaSeed: '1',
    reportUrl: `http://127.0.0.1:${port}/__nt98_qa_report`,
    relay: relayUrl,
    ...extraQuery,
  });
  let lastProgress = '';
  const server = createDistServer({
    query: q.toString(),
    onReport: (r) => (report = r),
    onProgress: (m) => {
      lastProgress = m;
      if (process.env.NT98_QA_VERBOSE === '1') log(`[${name}] ${m}`);
    },
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const url = `http://127.0.0.1:${port}/?${q}`;
  log(`[${name}] ${url}`);
  const child = launch(url);
  const t0 = Date.now();
  while (!report && Date.now() - t0 < timeoutMs && (child?.exitCode ?? null) === null) await sleep(250);
  try {
    child?.kill('SIGKILL');
  } catch {}
  await new Promise((r) => server.close(() => r()));
  server.closeAllConnections?.();
  if (!report) {
    const where = lastProgress ? ` (last progress: ${lastProgress})` : ' (page never reported progress — app/inspector did not load)';
    return { error: `${child && child.exitCode !== null ? `${name} exited early (code ${child.exitCode})` : `no report within ${timeoutMs}ms`}${where}` };
  }
  return { report };
}

async function runChromiumSuites({ relayUrl, log }) {
  const bin = locateChromium();
  if (!bin) return [{ target: 'chromium', skipped: 'no Chromium / chrome-headless-shell found (set NT98_CHROMIUM_BIN)' }];
  const out = [];
  for (const variant of [
    { target: 'chromium-desktop', size: '1440,900', query: { mobile: '0' } },
    { target: 'chromium-desktop-960x600', size: '960,600', query: { mobile: '0', areas: 'geometry,video' } },
    { target: 'chromium-mobile-375x667', size: '375,667', query: { mobile: '1' } },
    { target: 'chromium-mobile-667x375', size: '667,375', query: { mobile: '1', areas: 'geometry,seam' } },
  ]) {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'nt98-qa-chromium-'));
    const r = await runBrowserEngineSuite({
      name: variant.target,
      relayUrl,
      extraQuery: variant.query,
      log,
      launch: (url) =>
        spawn(
          bin,
          [
            '--headless=new',
            `--user-data-dir=${profile}`,
            `--window-size=${variant.size}`,
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            url,
          ],
          { stdio: 'ignore' },
        ),
    });
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
    out.push({ target: variant.target, ...r });
  }
  return out;
}

/** Safari == WebKit: the same engine as macOS WKWebView (opt-in, opens a visible window). */
async function runSafariSuite({ relayUrl, log }) {
  if (process.platform !== 'darwin' || !existsSync('/Applications/Safari.app')) return { skipped: 'Safari unavailable' };
  return runBrowserEngineSuite({
    name: 'safari-webkit',
    relayUrl,
    extraQuery: { mobile: '0', synthetic: '1' },
    log,
    timeoutMs: 240_000,
    launch: (url) => {
      spawn('open', ['-g', '-a', 'Safari', url], { stdio: 'ignore' });
      return null;
    },
  });
}

class RawCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP WS error ${e?.message ?? ''}`)), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    });
  }
  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, timeoutMs = 60_000) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
    if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res?.result?.value;
  }
  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

const ADB_BIN = existsSync(path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb'))
  ? path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb')
  : 'adb';

function onlineAndroidSerial() {
  try {
    const out = execFileSync(ADB_BIN, ['devices'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const wanted = process.env.NT98_ANDROID_SERIAL;
    const rows = out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((r) => r[1] === 'device');
    return (wanted ? rows.find((r) => r[0] === wanted) : rows[0])?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Standalone (store-less) inspector bundle for builds that predate Virtual QA v1. */
function buildStandaloneInspectorJs() {
  const ts = readFileSync(path.join(ROOT, 'src/bridge/virtualQaInspector.ts'), 'utf8');
  const js = stripTypeScriptTypes(ts, { mode: 'strip' }).replace(/^export\s+/gm, '');
  return `(async () => { ${js}\n const col = new QaCollector(); await probeGeometry(col);
    for (const v of Array.from(document.querySelectorAll('video'))) { const r = await verifyVideoSurface(v, { label: 'existing-video', timeoutMs: 1500 }); col.push({ id: 'existing-video', area: 'video', title: 'Existing <video> surface', status: r.ok ? 'pass' : 'fail', severity: r.ok ? 'info' : 'major', details: r.ok ? 'ok' : r.failures.join(' | '), durationMs: 0, metrics: r }); }
    return { suite: NT98_VIRTUAL_QA_VERSION + '-standalone', runtime: 'webview', startedAtMs: Date.now(), durationMs: 0, env: { userAgent: navigator.userAgent, viewport: innerWidth + 'x' + innerHeight }, checks: col.checks, summary: col.summary(), ok: col.summary().fail === 0 }; })()`;
}

async function runAndroidWebViewSuite({ relayPort, realCapture, log }) {
  const serial = onlineAndroidSerial();
  if (!serial) return { skipped: 'no online Android device (start `android emulator start medium_phone`)' };
  const adb = (...a) => execFileSync(ADB_BIN, ['-s', serial, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const perm of ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO']) {
    try {
      adb('shell', 'pm', 'grant', 'io.nt98.console', perm);
    } catch {}
  }
  let pid = '';
  try {
    pid = adb('shell', 'pidof', 'io.nt98.console').split(/\s+/)[0] ?? '';
  } catch {}
  if (!pid) {
    try {
      adb('shell', 'am', 'start', '-n', 'io.nt98.console/.MainActivity');
    } catch (e) {
      return { error: `io.nt98.console not installed on ${serial}: ${e.message}` };
    }
    const t0 = Date.now();
    while (!pid && Date.now() - t0 < 10_000) {
      await sleep(300);
      try {
        pid = adb('shell', 'pidof', 'io.nt98.console').split(/\s+/)[0] ?? '';
      } catch {}
    }
  }
  if (!pid) return { error: 'io.nt98.console failed to start' };
  const unix = adb('shell', 'cat /proc/net/unix');
  const sock = unix.includes(`@webview_devtools_remote_${pid}`) ? `webview_devtools_remote_${pid}` : (/@(webview_devtools_remote_\d+)/.exec(unix) ?? [])[1];
  if (!sock) return { error: 'no webview_devtools_remote socket (debug APK required)' };
  const cdpPort = await findFreePort();
  adb('forward', `tcp:${cdpPort}`, `localabstract:${sock}`);
  adb('reverse', `tcp:${relayPort}`, `tcp:${relayPort}`);
  let cdp;
  try {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0];
    cdp = new RawCdpClient(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    let has = await cdp.evaluate('typeof window.__NT98_QA__ === "object"');
    if (!has) {
      log('[android] __NT98_QA__ absent; reloading with ?autotest=qa');
      await cdp.evaluate(`(() => { const u = new URL(location.href); u.search = '?autotest=qa'; location.replace(u.toString()); return true; })()`).catch(() => {});
      await sleep(3500);
      cdp.close();
      const t2 = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const p2 = t2.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? t2[0];
      cdp = new RawCdpClient(p2.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send('Runtime.enable');
      for (let i = 0; i < 20 && !has; i++) {
        has = await cdp.evaluate('typeof window.__NT98_QA__ === "object"').catch(() => false);
        if (!has) await sleep(250);
      }
    }
    if (!has) {
      log('[android] installed APK predates Virtual QA v1 — running standalone DOM/pixel probes');
      const report = await cdp.evaluate(buildStandaloneInspectorJs(), 120_000);
      return { report, note: 'APK predates Virtual QA v1 (rebuild debug APK to run store-driven probes)' };
    }
    const opts = JSON.stringify({ relayUrl: `http://127.0.0.1:${relayPort}`, forceSynthetic: !realCapture });
    const report = await cdp.evaluate(`window.__NT98_QA__.runFullInAppVirtualQaSuite(${opts})`, 240_000);
    // Cleanly restore the live Android window to normal non-autotest URL so the user's test window stays uncluttered
    await cdp.evaluate(`(() => { const u = new URL(location.href); if (u.searchParams.get('autotest') === 'qa') { u.search = ''; location.replace(u.toString()); } return true; })()`).catch(() => {});
    return { report };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    cdp?.close();
    try {
      adb('forward', '--remove', `tcp:${cdpPort}`);
    } catch {}
    try {
      adb('reverse', '--remove', `tcp:${relayPort}`);
    } catch {}
  }
}

/* ==========================================================================
   5. Reporting
   ========================================================================== */

function summarize(checks) {
  const s = { total: 0, pass: 0, fail: 0, skip: 0, blockers: 0, majors: 0 };
  for (const c of checks) {
    s.total++;
    s[c.status]++;
    if (c.status === 'fail' && c.severity === 'blocker') s.blockers++;
    if (c.status === 'fail' && c.severity === 'major') s.majors++;
  }
  return s;
}

export function renderMarkdown(report) {
  const L = [];
  L.push(`# NT98 Virtual QA & Pixel-Truth Report (${report.suite})`, '');
  L.push(`- Mode: **${report.mode}** · Commit: \`${report.commit}\` · Node ${report.node} · ${new Date(report.startedAtMs).toISOString()}`);
  L.push(`- Result: **${report.ok ? 'PASS' : 'FAIL'}** — ${report.summary.pass} pass / ${report.summary.fail} fail / ${report.summary.skip} skip · ${report.summary.blockers} blockers · ${report.summary.majors} majors`, '');
  const failing = report.checks.filter((c) => c.status === 'fail');
  if (failing.length) {
    L.push('## Failing checks', '', '| Severity | Runtime | Check | Details |', '|---|---|---|---|');
    for (const c of failing) L.push(`| ${c.severity} | ${c.runtime} | \`${c.area}/${c.id}\` ${c.title} | ${String(c.details).replace(/\|/g, '\\|').slice(0, 600)} |`);
    L.push('');
  }
  L.push('## All checks', '', '| Status | Runtime | Check | ms |', '|---|---|---|---|');
  for (const c of report.checks) L.push(`| ${c.status === 'pass' ? 'PASS' : c.status === 'fail' ? '**FAIL**' : 'skip'} | ${c.runtime} | \`${c.area}/${c.id}\` ${c.title}${c.status === 'skip' ? ` — ${c.details}` : ''} | ${c.durationMs} |`);
  if (report.nodeTests) {
    L.push('', `## Node test suites: ${report.nodeTests.pass}/${report.nodeTests.tests} pass, ${report.nodeTests.fail} fail`);
    for (const f of report.nodeTests.failing) L.push(`- not ok: ${f}`);
  }
  if (report.targets?.length) {
    L.push('', '## WebView targets');
    for (const t of report.targets) L.push(`- **${t.target}**: ${t.status}${t.note ? ` — ${t.note}` : ''}`);
  }
  return `${L.join('\n')}\n`;
}

function parseArgs(argv) {
  const a = {
    fast: false,
    out: path.join(os.tmpdir(), 'nt98-virtual-qa'),
    macos: true,
    android: true,
    chromium: true,
    safari: false,
    nodeTests: true,
    realCapture: false,
    strict: process.env.NT98_QA_STRICT === '1',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--fast') a.fast = true;
    else if (k === '--out') a.out = path.resolve(argv[++i]);
    else if (k === '--no-macos') a.macos = false;
    else if (k === '--no-android') a.android = false;
    else if (k === '--no-node-tests') a.nodeTests = false;
    else if (k === '--no-chromium') a.chromium = false;
    else if (k === '--safari') a.safari = true;
    else if (k === '--real-capture') a.realCapture = true;
    else if (k === '--strict' || k === '--gate') a.strict = true;
  }
  return a;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const log = (m) => process.stdout.write(`${m}\n`);
  const startedAtMs = Date.now();
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {}
  log(`NT98 Virtual QA v2 — ${args.fast ? 'FAST' : 'FULL'} mode @ ${commit}`);

  const checks = [];
  const tagAll = (list, runtime) => list.map((c) => ({ ...c, runtime }));

  log('▸ static structural invariants');
  checks.push(...tagAll(runStaticProbes(), 'static'));

  const relay = createBlindRelayServer();
  const { url: relayUrl, port: relayPort } = await relay.start(0, '127.0.0.1');
  log(`▸ local blind relay ${relayUrl}`);
  const targets = [];
  let nodeTests = null;
  try {
    log('▸ node protocol / store probes (real LiveRelayClient + consoleStore)');
    try {
      checks.push(...tagAll(await runNodeProbes(relayUrl), 'node'));
    } catch (e) {
      checks.push({ id: 'node-probes', area: 'env', title: 'Node probe runtime', status: 'fail', severity: 'blocker', details: String(e?.stack ?? e), durationMs: 0, runtime: 'node' });
    }

    if (!args.fast) {
      if (args.nodeTests) {
        log('▸ node --test tests/*.test.mjs');
        nodeTests = runNodeTestSuites();
      }
      if (args.macos) {
        log('▸ macOS native WKWebView in-app suite');
        const r = await runMacosWkWebViewSuite({ relayUrl, realCapture: args.realCapture, log });
        targets.push({ target: 'macos-wkwebview', status: r.report ? `ran (${r.report.summary.fail} fail)` : r.skipped ? `skipped: ${r.skipped}` : `error: ${r.error}` });
        if (r.report) checks.push(...tagAll(r.report.checks, 'macos-wkwebview'));
        else if (r.error) checks.push({ id: 'macos-wkwebview', area: 'env', title: 'macOS WKWebView in-app suite', status: 'fail', severity: 'major', details: r.error, durationMs: 0, runtime: 'macos-wkwebview' });
      }
      if (args.chromium || args.safari) {
        const built = ensureDistBuilt();
        if (!built.ok) {
          checks.push({ id: 'vite-build', area: 'env', title: 'vite build for in-app QA targets', status: 'fail', severity: 'blocker', details: built.error, durationMs: 0, runtime: 'build' });
        } else {
          const engineRuns = [];
          if (args.chromium) {
            log('▸ headless Chromium in-app suites (desktop + mobile shell, fake camera device)');
            engineRuns.push(...(await runChromiumSuites({ relayUrl, log })));
          }
          if (args.safari) {
            log('▸ Safari (WebKit) in-app suite');
            engineRuns.push({ target: 'safari-webkit', ...(await runSafariSuite({ relayUrl, log })) });
          }
          for (const r of engineRuns) {
            targets.push({ target: r.target, status: r.report ? `ran (${r.report.summary.fail} fail)` : r.skipped ? `skipped: ${r.skipped}` : `error: ${r.error}` });
            if (r.report) checks.push(...tagAll(r.report.checks, r.target));
            else if (r.error) checks.push({ id: r.target, area: 'env', title: `${r.target} in-app suite`, status: 'fail', severity: 'major', details: r.error, durationMs: 0, runtime: r.target });
          }
        }
      }
      if (args.android) {
        log('▸ Android io.nt98.console WebView in-app suite');
        const r = await runAndroidWebViewSuite({ relayPort, realCapture: args.realCapture, log });
        targets.push({ target: 'android-webview', status: r.report ? `ran (${r.report.summary.fail} fail)` : r.skipped ? `skipped: ${r.skipped}` : `error: ${r.error}`, note: r.note });
        if (r.report) checks.push(...tagAll(r.report.checks, 'android-webview'));
        else if (r.error) checks.push({ id: 'android-webview', area: 'env', title: 'Android WebView in-app suite', status: 'fail', severity: 'major', details: r.error, durationMs: 0, runtime: 'android-webview' });
      }
    }
  } finally {
    await relay.stop();
  }

  const summary = summarize(checks);
  if (nodeTests && nodeTests.fail > 0) summary.nodeTestFailures = nodeTests.fail;
  const report = {
    suite: 'nt98-virtual-qa-v2',
    mode: args.fast ? 'fast' : 'full',
    commit,
    node: process.version,
    startedAtMs,
    durationMs: Date.now() - startedAtMs,
    ok: summary.fail === 0,
    summary,
    checks,
    nodeTests,
    targets,
  };
  mkdirSync(args.out, { recursive: true });
  const jsonPath = path.join(args.out, 'nt98-virtual-qa-report.json');
  const mdPath = path.join(args.out, 'nt98-virtual-qa-report.md');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath, renderMarkdown(report));

  log('');
  for (const c of checks) {
    const tag = c.status === 'pass' ? 'PASS' : c.status === 'skip' ? 'SKIP' : `FAIL[${c.severity}]`;
    log(`${tag.padEnd(14)} ${c.runtime.padEnd(15)} ${c.area}/${c.id}${c.status === 'fail' ? `\n               ↳ ${String(c.details).slice(0, 900)}` : ''}`);
  }
  log(`\n${summary.pass} pass / ${summary.fail} fail / ${summary.skip} skip — ${summary.blockers} blockers, ${summary.majors} majors (${report.durationMs}ms)`);
  log(`report: ${jsonPath}\n        ${mdPath}`);
  return { report, exitCode: args.strict && summary.fail > 0 ? 1 : 0 };
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().then(
    ({ exitCode }) => {
      process.exitCode = exitCode;
      setTimeout(() => process.exit(exitCode), 200).unref();
    },
    (err) => {
      console.error(err);
      process.exit(2);
    },
  );
}
