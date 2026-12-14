import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...p) => readFileSync(path.join(ROOT, ...p), 'utf8');
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', '.vite', 'release-assets', 'build', '.gradle', '.cxx']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name); const st = statSync(full);
    if (st.isDirectory()) walk(full, out); else out.push(full);
  }
  return out;
}
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const ALL = walk(ROOT);
const ext = (f, ...e) => e.includes(path.extname(f));

const stripBlock = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');
const stripLine = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

describe('non-iOS mandate: compile-time guards', () => {
  const guardFiles = ['src-tauri/build.rs', 'src-tauri/src/lib.rs', 'src-tauri/src/main.rs', 'src-tauri/src/media/uncapped_pipeline.rs'];
  for (const f of guardFiles) {
    test(`${f} has #[cfg(target_os = "ios")] compile_error!`, () => {
      assert.match(rd(f), /#\[cfg\(target_os = "ios"\)\]\s*compile_error!\(/);
    });
  }
  test('build.rs also hard-fails tvOS/watchOS/visionOS and panics on a resolved iOS CARGO_CFG_TARGET_OS', () => {
    const b = rd('src-tauri/build.rs');
    assert.match(b, /target_os = "tvos"[\s\S]*compile_error!/);
    assert.match(b, /CARGO_CFG_TARGET_OS/);
    assert.match(b, /"ios"[^=]*=>\s*\{\s*panic!/);
  });
  test('every Rust mention of target_os = "ios" is a compile_error! guard or a negative (not(...)) gate', () => {
    const rs = ALL.filter((f) => ext(f, '.rs'));
    assert.ok(rs.length > 5);
    for (const f of rs) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!/target_os\s*=\s*"ios"/.test(line) || /^\s*\/\//.test(line)) return;
        const ctx = lines.slice(Math.max(0, i - 6), i + 4).join('\n');
        const guard = /#\[cfg\(target_os = "ios"\)\]\s*compile_error!/.test(ctx);
        const negative = /not\(/.test(ctx) && /#\[cfg\(\s*not\(/.test(ctx);
        assert.ok(guard || negative, `${rel(f)}:${i + 1} positive iOS cfg without compile_error!`);
      });
    }
  });
  test('Cargo.toml: no positive iOS target tables, no ios feature, supported OS tables only', () => {
    for (const f of ALL.filter((x) => path.basename(x) === 'Cargo.toml')) {
      const toml = readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
      for (const m of toml.matchAll(/^\[target\.[^\]]*\]/gm)) {
        if (/target_os\s*=\s*\\?"ios\\?"/.test(m[0])) assert.match(m[0], /not\(target_os/, `${rel(f)}: ${m[0]}`);
      }
      assert.doesNotMatch(toml, /^\s*ios\s*=/m, `${rel(f)} must not define an ios feature`);
      assert.doesNotMatch(toml, /aarch64-apple-ios|x86_64-apple-ios|uikit|objc2-ui-kit/i);
    }
    const t = rd('src-tauri/Cargo.toml');
    assert.match(t, /\[target\.'cfg\(not\(target_os = "ios"\)\)'\.dependencies\]/);
    const rustSrc = ALL.filter((x) => x.startsWith(path.join(ROOT, 'src-tauri', 'src'))).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const osName of ['windows', 'macos', 'linux', 'android']) {
      assert.match(rustSrc, new RegExp(`target_os\\s*=\\s*"${osName}"`), `src-tauri/src missing ${osName} platform gating`);
    }
  });
});

describe('non-iOS mandate: zero iOS files, targets and configs', () => {
  const NAME = /(^|[^a-z0-9])(ios|ipados|tvos|watchos|visionos)([^a-z0-9]|$)/i;
  test('no iOS/Xcode project artifacts anywhere in the repo', () => {
    const offenders = ALL.map(rel).filter((r) => {
      const base = path.basename(r);
      if (base.startsWith('non-ios')) return false; // this audit itself
      if (r === 'src-tauri/Info.plist' || r === 'src-tauri/Entitlements.plist') return false; // macOS desktop app TCC (mic/camera/screen) plist files only
      return NAME.test(base) || /\.(xcodeproj|xcworkspace|pbxproj|xcscheme|storyboard|xib)$/i.test(base) || /^(Podfile|Podfile\.lock|Info\.plist|ExportOptions\.plist)$/.test(base) || /(^|\/)gen\/(apple|ios)(\/|$)/.test(r) || /(^|\/)(ios|apple)\//i.test(r);
    });
    assert.deepEqual(offenders, []);
  });
  test('Android shell exists (gen/android) — the mobile target is Android only', () => {
    assert.ok(existsSync(path.join(ROOT, 'src-tauri/gen/android')));
  });
  test('tauri.conf.json: no iOS bundle/platform entries anywhere (deep key + value scan)', () => {
    const conf = JSON.parse(rd('src-tauri/tauri.conf.json'));
    const bad = [];
    (function scan(v, p) {
      if (Array.isArray(v)) v.forEach((x, i) => scan(x, `${p}[${i}]`));
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (/^(ios|iOS|ipados)$/.test(k)) bad.push(`${p}.${k}`); scan(x, `${p}.${k}`); }
      else if (typeof v === 'string' && /^(ios|iOS|ipados)$/i.test(v)) bad.push(`${p}=${v}`);
    })(conf, '$');
    assert.deepEqual(bad, []);
    assert.ok(!conf.bundle.targets.some((t) => /ios|ipa/i.test(t)));
    assert.equal(conf.app.windows[0].decorations, false);
    assert.equal(conf.app.windows[0].backgroundColor, '#000000');
  });
  test('capabilities never list the iOS platform', () => {
    const dir = path.join(ROOT, 'src-tauri/capabilities');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      const c = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
      if (c.platforms) assert.ok(!c.platforms.some((p) => /ios/i.test(p)), f);
    }
  });
  test('package.json: non-iOS "os" array preserved, nt98 scripts present, no iOS dependency or script', () => {
    const pkg = JSON.parse(rd('package.json'));
    assert.deepEqual(pkg.os, ['win32', 'darwin', 'linux', 'android', '!ios']);
    for (const [name, cmd] of Object.entries({
      relay: 'node server/nt98-blind-relay.mjs', 'test:lab': 'node scripts/start-test-lab.mjs', test: 'node --test tests/*.test.mjs',
      'test:security': 'node --test tests/crypto-and-wire.test.mjs tests/non-ios-and-spec.test.mjs', 'test:e2e': 'node --test tests/live-e2e-relay.test.mjs', bench: 'node benchmarks/nt98-bench.mjs',
    })) assert.equal(pkg.scripts[name], cmd, `script ${name}`);
    for (const k of ['dev', 'typecheck', 'build', 'preview']) assert.ok(pkg.scripts[k], `existing script ${k} preserved`);
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    assert.deepEqual(deps.filter((d) => /ios|uikit|ipados/i.test(d)), []);
    assert.deepEqual(Object.values(pkg.scripts).filter((s) => /tauri ios|apple-ios/i.test(s)), []);
  });
  test('the relay, lab, tests and bench add ZERO npm dependencies (node: built-ins only)', () => {
    const files = ['server/nt98-blind-relay.mjs', 'server/nt98-wire-ref.mjs', 'scripts/start-test-lab.mjs', 'benchmarks/nt98-bench.mjs', ...readdirSync(path.join(ROOT, 'tests')).filter((n) => n.endsWith('.mjs')).map((n) => `tests/${n}`)];
    for (const f of files) for (const m of rd(f).matchAll(/from\s+'([^']+)'|import\('([^']+)'\)/g)) {
      const spec = m[1] ?? m[2]; assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${f} imports non-builtin '${spec}'`);
    }
  });
});

describe('UI spec audit: 0px geometry, zero blur/backdrop-filter, single ✓ only', () => {
  const cssLike = () => ALL.filter((f) => {
    const r = rel(f);
    return (ext(f, '.css') && !r.startsWith('node_modules')) || r === 'prototype/nt98-live-demo.html' || r === 'index.html' || r === 'dist/index.html';
  });
  const uiSources = () => ALL.filter((f) => { const r = rel(f); return (/^(src|dist)\//.test(r) && ext(f, '.css', '.ts', '.tsx', '.js', '.html')) || r === 'prototype/nt98-live-demo.html' || r === 'index.html'; });

  test('canonical stylesheets declare "* { border-radius: 0px !important; }"', () => {
    for (const f of ['src/styles/win98-black.css', 'prototype/nt98-live-demo.html']) assert.match(stripBlock(rd(f)), /border-radius:\s*0px\s*!important/, f);
    const distCss = ALL.filter((f) => /^dist\/assets\/.*\.css$/.test(rel(f)));
    assert.ok(distCss.length >= 1);
    for (const f of distCss) assert.match(readFileSync(f, 'utf8'), /border-radius:\s*0(px)?\s*!important/, rel(f));
    assert.match(stripBlock(rd('src/styles/win98-black.css')), /\*[^{}]*\{[^}]*border-radius:\s*0px\s*!important/);
  });
  test('no non-zero border-radius value anywhere (CSS, inline styles, dist)', () => {
    for (const f of uiSources()) {
      const s = stripBlock(readFileSync(f, 'utf8'));
      for (const m of s.matchAll(/border(?:-(?:top|bottom|start|end)(?:-(?:left|right|start|end))?)?-radius\s*:\s*([^;}\n]+)/g)) {
        assert.match(m[1].trim(), /^0(px)?(\s*!important)?$|^0(px)?\s*!important$/, `${rel(f)}: border-radius: ${m[1]}`);
      }
      assert.doesNotMatch(s, /borderRadius\s*:\s*['"]?(?!0(px)?['"]?[,}\s])/, `${rel(f)} inline borderRadius`);
    }
  });
  test('zero backdrop-filter / blur filters (comments and the .nt98-modal-backdrop class name excluded)', () => {
    const files = uiSources();
    assert.ok(files.length > 10);
    for (const f of files) {
      let s = stripBlock(readFileSync(f, 'utf8')); if (ext(f, '.ts', '.tsx', '.js')) s = stripLine(s);
      assert.doesNotMatch(s, /backdrop-filter|backdropFilter/i, `${rel(f)} uses backdrop-filter`);
      assert.doesNotMatch(s, /(?<![\w-])filter\s*:\s*[^;}]*blur\(/i, `${rel(f)} uses a blur filter`);
      assert.doesNotMatch(s, /(?<![\w-])blur\(\s*\d/i, `${rel(f)} uses blur(<n>)`);
    }
    assert.ok(cssLike().length >= 4);
  });
  test('zero ✓✓ double-checkmarks in any UI source; Rust/JS only mention it inside a rejection guard or comment', () => {
    for (const f of uiSources()) assert.doesNotMatch(readFileSync(f, 'utf8'), /✓✓/, `${rel(f)} renders a double checkmark`);
    for (const f of ALL.filter((x) => ext(x, '.rs', '.mjs')).filter((x) => !rel(x).startsWith('tests/'))) {
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (!line.includes('✓✓')) return;
        const ok = /^\s*(\/\/|\*|\/\*)/.test(line) || /starts_with\("✓✓"\)|startsWith\('✓✓'\)|forbids|never/i.test(line);
        assert.ok(ok, `${rel(f)}:${i + 1} unguarded ✓✓: ${line.trim()}`);
      });
    }
  });
  test('receipt copy: UI sources render strictly single "✓" without duplicate right-hand timestamp and no "sending…" status text', () => {
    const proto = rd('prototype/nt98-live-demo.html');
    const viewport = rd('src/components/ConsoleViewport.tsx');
    const mobile = rd('src/components/MobileAppShell.tsx');

    // 1. Standalone prototype: single ✓ without duplicate right-hand timestamp, preserves left [HH:MM:SS] & hover tooltip
    assert.match(proto, /badge\.textContent\s*=\s*['"](?:\\u2713|✓)['"]/);
    assert.doesNotMatch(proto, /badge\.textContent\s*=\s*['"](?:\\u2713|✓)\s+['"]\s*\+\s*msg\.receipt\.displayTime/);
    assert.match(proto, /tsSpan\.textContent\s*=\s*'\['\s*\+\s*msg\.ts\s*\+\s*'\]'/);
    assert.match(proto, /showReceiptTooltip/);

    // 2. Desktop ConsoleViewport.tsx: single ✓ without right-hand timestamp next to ✓, preserves left timestamp & hover tooltip
    assert.match(viewport, /class="nt98-single-check"/);
    assert.match(viewport, /✓/);
    assert.match(viewport, /\[\{msg\.timestampHms\}\]/);
    assert.match(viewport, /class="nt98-receipt-tooltip"/);
    assert.doesNotMatch(viewport, /<span>\s*\{seenHms\(\)\}\s*<\/span>/);

    // 3. Mobile MobileAppShell.tsx: single ✓ without right-hand timestamp next to ✓, preserves left timestamp & seen-by tooltip
    assert.match(mobile, /class="nt98-single-check"/);
    assert.match(mobile, /✓/);
    assert.match(mobile, /\[\{msg\.timestampHms\}\]/);
    assert.match(mobile, /class="nt98-receipt-tooltip"/);
    assert.doesNotMatch(mobile, /<span>\s*\{seenHms\(\)\}\s*<\/span>/);

    // 4. Zero "Sending..." clutter in any receipt/chat UI source
    for (const [name, src] of [
      ['prototype/nt98-live-demo.html', proto],
      ['src/components/ConsoleViewport.tsx', viewport],
      ['src/components/MobileAppShell.tsx', mobile],
    ]) {
      assert.doesNotMatch(stripBlock(src), /['">]\s*Sending\.{0,3}\s*['"<]/i, `${name} contains Sending... clutter`);
    }
  });
  test('typography + palette tokens from INTERFACE_CONTRACTS §7 are present', () => {
    const tokens = rd('src/styles/tokens.css');
    for (const t of ['--nt98-bg-void: #000000', '--nt98-bg-surface: #0d0d0d', '--nt98-bg-raised: #141414', '--nt98-accent-green: #00ff66', '--nt98-accent-amber: #ffb000', '--nt98-text-silver: #c0c0c0']) assert.ok(tokens.includes(t) || rd('prototype/nt98-live-demo.html').includes(t), t);
  });
});
