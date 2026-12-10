// ============================================================================
// AGORA98 / NT98 — Regression & Geometry Suite for:
//   1. macOS Camera Preview Pipeline (Live-Document <Dynamic component="video">,
//      connected-DOM srcObject gate, WKWebView native autoplay policy, stale
//      cameraDeviceId default-ideal/any auto-heal)
//   2. Column-Locked Dynamic 4-Zone StatusBar (`GuildRail`, `part1`, `part2`, `part3`)
//      across all 6 column permutations, splitter drags, collapsed rails & fallbacks
//   3. Non-Scrolling Multi-Chatter LivePreviewDeck (0 static centered dots, >1.2s
//      typing pause state, O(log N) head-truncation after `@username : `, 1/2/3..4
//      dynamic splits, and 5+ retro Win98 keyboard-chaos meme overlay)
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

const helper = await import('../src/components/livePreviewAndStatusBarHelper.ts');

describe('Issue 1 — macOS Camera Preview Pipeline & WKWebView Hardening', () => {
  test('MediaStreamVideo creates <video> directly on live document via Dynamic (never inert <template>), gates srcObject on isConnected, and arms 1500ms/4000ms watchdogs', () => {
    const videoSrc = rd('src/components/MediaStreamVideo.tsx');
    assert.match(videoSrc, /import\s*\{\s*Dynamic\s*\}\s*from\s*'solid-js\/web'/);
    assert.match(videoSrc, /<Dynamic[\s\S]*?component="video"[\s\S]*?ref=\{setVideoEl\}/);

    // Ensure srcObject is NOT bound before the !el.isConnected guard returns
    const effectIdx = videoSrc.indexOf('createEffect(() => {');
    const guardIdx = videoSrc.indexOf('if (typeof el.isConnected === \'boolean\' && !el.isConnected)', effectIdx);
    const assignIdx = videoSrc.indexOf('el.srcObject = target', effectIdx);
    assert.ok(guardIdx > effectIdx, 'must guard !el.isConnected inside srcObject effect');
    assert.ok(assignIdx > guardIdx, 'el.srcObject = target must occur strictly AFTER !el.isConnected early return');

    assert.match(videoSrc, /requestVideoFrameCallback/);
    assert.match(videoSrc, /1500/);
    assert.match(videoSrc, /4000/);
  });

  test('deviceManager auto-heals default-ideal and any cameraDeviceId fallback tiers and consoleStore persists healed deviceId', () => {
    const devSrc = rd('src/bridge/deviceManager.ts');
    assert.match(devSrc, /tier\.label\s*===\s*'default-ideal'\s*\|\|\s*tier\.label\s*===\s*'any'/);
    assert.match(devSrc, /nextDeviceId:\s*healedDeviceId/);

    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(storeSrc, /cameraDeviceId:\s*healedCameraId/);
  });

  test('VoiceEngine.start and deviceManager bound AudioContext.resume() so macOS WKWebView never deadlocks startVideoCall() before toggleCameraActive()', () => {
    const audioSrc = rd('src/bridge/liveMediaWebAudio.ts');
    assert.match(audioSrc, /async function resumeAudioContextNonBlocking\(/);
    assert.doesNotMatch(audioSrc, /await ctx\.resume\(\)\.catch\(\(\) => undefined\);/);

    const devSrc = rd('src/bridge/deviceManager.ts');
    assert.match(devSrc, /async function resumeAudioContextBounded\(/);
    assert.doesNotMatch(devSrc, /await ctx\.resume\(\)\.catch\(\(\) => undefined\);/);
  });
});

describe('Issue 2 — Column-Locked Dynamic 4-Zone StatusBar Geometry', () => {
  const PERMUTATIONS = [
    ['part1', 'part2', 'part3'],
    ['part1', 'part3', 'part2'],
    ['part2', 'part1', 'part3'],
    ['part2', 'part3', 'part1'],
    ['part3', 'part1', 'part2'],
    ['part3', 'part2', 'part1'],
  ];

  test('tracks exact left, width & dynamic column order across all 6 permutations of part1/part2/part3 while keeping GuildRail fixed far-left', () => {
    const bar = { left: 10, width: 1246 };
    const guild = { left: 10, width: 60 }; // 52px * 1.15 scale
    const widths = { part1: 285, part2: 590, part3: 299 };
    const splitter = 5;
    const railGap = 2;

    for (const perm of PERMUTATIONS) {
      let cursor = bar.left + guild.width + railGap;
      const boxes = {};
      for (const colId of perm) {
        boxes[colId] = { left: cursor, width: widths[colId] };
        cursor += widths[colId] + splitter;
      }

      const segs = helper.computeColumnLockedStatusBarGeometry({
        bar,
        guild,
        part1: boxes.part1,
        part2: boxes.part2,
        part3: boxes.part3,
        fallbackColumnOrder: perm,
      });

      assert.ok(segs, `expected locked segments for ${perm.join(',')}`);
      assert.deepEqual(
        segs.map((s) => s.zone),
        ['guild', ...perm],
        `StatusBar zones must dynamically reorder to match ['guild', ${perm.join(', ')}]`,
      );

      // GuildRail fixed far-left
      assert.equal(segs[0].left, 0);
      assert.equal(segs[0].width, 60);

      // Every workspace segment aligns pixel-for-pixel (0.0px delta) with its column borders above
      for (const colId of perm) {
        const seg = segs.find((s) => s.zone === colId);
        assert.ok(seg);
        assert.equal(seg.left, boxes[colId].left - bar.left);
        assert.equal(seg.width, boxes[colId].width);
      }
    }
  });

  test('tracks live splitter drags, flags collapsed 20px expander rails as veryNarrow without neighbor bleed, and carves clean non-overlapping fallback when part3 is absent', () => {
    // 1. Collapsed 20px part1 expander + dragged wider part3 (360px) under ['part3', 'part2', 'part1']
    const collapsedSegs = helper.computeColumnLockedStatusBarGeometry({
      bar: { left: 0, width: 1200 },
      guild: { left: 0, width: 52 },
      part3: { left: 54, width: 360 },
      part2: { left: 419, width: 756 },
      part1: { left: 1180, width: 20 },
      fallbackColumnOrder: ['part3', 'part2', 'part1'],
    });
    assert.ok(collapsedSegs);
    assert.deepEqual(
      collapsedSegs.map((s) => s.zone),
      ['guild', 'part3', 'part2', 'part1'],
    );
    const p1 = collapsedSegs.find((s) => s.zone === 'part1');
    assert.equal(p1.left, 1180);
    assert.equal(p1.width, 20);
    assert.equal(p1.veryNarrow, true);

    // 2. Absent part3 (Home Friends view / EmptyServersPanel): carves non-overlapping right slice
    const homeSegs = helper.computeColumnLockedStatusBarGeometry({
      bar: { left: 0, width: 1100 },
      guild: { left: 0, width: 52 },
      part1: { left: 54, width: 248 },
      part2: { left: 307, width: 793 },
      part3: null,
      gapPx: 3,
    });
    assert.ok(homeSegs);
    assert.deepEqual(
      homeSegs.map((s) => s.zone),
      ['guild', 'part1', 'part2', 'part3'],
    );
    for (let i = 1; i < homeSegs.length; i++) {
      const prevEnd = homeSegs[i - 1].left + homeSegs[i - 1].width;
      assert.ok(
        homeSegs[i].left >= prevEnd,
        `segment ${homeSegs[i].zone} (${homeSegs[i].left}) must never overlap ${homeSegs[i - 1].zone} (ends ${prevEnd})`,
      );
    }

    // 3. StatusBar JSX maps zones strictly per spec
    const statusSrc = rd('src/components/StatusBar.tsx');
    assert.match(statusSrc, /data-statusbar-zone="guild"/);
    assert.match(statusSrc, /data-statusbar-zone="part1"/);
    assert.match(statusSrc, /data-statusbar-zone="part2"/);
    assert.match(statusSrc, /data-statusbar-zone="part3"/);
    assert.match(statusSrc, /data-testid="nt98-statusbar-relay"/);
    assert.match(statusSrc, /data-testid="nt98-statusbar-hint"/);
    assert.match(statusSrc, /data-testid="nt98-statusbar-presence"/);
    assert.match(statusSrc, /data-testid="nt98-statusbar-telemetry"/);
  });
});

describe('Issue 3 — Live Preview Deck Redesign (0..5+ Modes, Pause Dots & Head-Truncation)', () => {
  const mkStream = (handle, liveText, updatedAtMs = 10_000) => ({
    senderLeaf: handle.charCodeAt(0),
    senderHandle: handle,
    isSelf: handle === 'test1',
    liveText,
    cursorPos: liveText.length,
    monotonicSeq: 1,
    mlsEpoch: 1,
    isBackspace: false,
    updatedAtMs,
    channelId: 'general',
  });

  test('removes placeholder message, filters active chatters only, and resolves 0 / 1 / 2 / 3..4 / 5+ modes', () => {
    for (const rel of [
      'src/components/LivePreviewDeck.tsx',
      'src/components/ConsoleViewport.tsx',
      'src/components/PopoutShell.tsx',
      'src/components/MobileAppShell.tsx',
    ]) {
      const src = rd(rel);
      assert.doesNotMatch(src, /Start typing below to see live character-by-character preview/);
      assert.doesNotMatch(src, /Live typing preview active/);
      assert.doesNotMatch(src, /Live preview ready\.\.\./);
    }

    const filtered = helper.filterActiveChatters([
      mkStream('empty1', ''),
      mkStream('alice', 'hello'),
      mkStream('empty2', ''),
    ]);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].senderHandle, 'alice');

    assert.equal(helper.resolveLivePreviewLayoutMode(0), 'idle');
    assert.equal(helper.resolveLivePreviewLayoutMode(1), 'single');
    assert.equal(helper.resolveLivePreviewLayoutMode(2), 'split-horizontal');
    assert.equal(helper.resolveLivePreviewLayoutMode(3), 'split-vertical');
    assert.equal(helper.resolveLivePreviewLayoutMode(4), 'split-vertical');
    assert.equal(helper.resolveLivePreviewLayoutMode(5), 'meme-overload');
    assert.equal(helper.resolveLivePreviewLayoutMode(8), 'meme-overload');
  });

  test('switches 3 dots from animated to static when paused mid-sentence (>1.2s) while keeping text', () => {
    const t0 = 50_000;
    assert.equal(helper.isChatterActivelyTyping(t0, t0 + 150), true);
    assert.equal(helper.isChatterActivelyTyping(t0, t0 + 1200), true);
    assert.equal(helper.isChatterActivelyTyping(t0, t0 + 1201), false);
    assert.equal(helper.isChatterActivelyTyping(t0, t0 + 8500), false);
  });

  test('head-truncates from the start of the message right after `@username : ` and preserves Unicode code points', () => {
    const prefix = '@test1 : ';
    const dots = '...';
    const maxCols = 32; // Simulated slot capacity in characters
    const fits = (candidate) => (prefix + candidate + dots).length <= maxCols;

    // 1. Fits completely -> untouched
    const shortMsg = 'message word example';
    assert.equal(helper.computeHeadTruncatedText(shortMsg, fits), 'message word example');
    assert.equal(`${prefix}${helper.computeHeadTruncatedText(shortMsg, fits)}`, '@test1 : message word example');

    // 2. Exceeds capacity when " farm" is typed -> trims leading characters right after `@test1 : `
    const longMsg = 'message word example farm';
    const trimmed = helper.computeHeadTruncatedText(longMsg, fits);
    assert.equal(`${prefix}${trimmed}`, '@test1 : ge word example farm');
    assert.ok(fits(trimmed), 'trimmed suffix must fit strictly within slot capacity');

    // 3. Grapheme / surrogate-pair / variation-selector emoji safety (never orphans \uFE0F or lone surrogates)
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const graphemeCount = (s) => [...seg.segment(s)].length;
    const emojiMsg = '🚀🔥🎮👾🕹️ retro arcade blast';
    const trimmedEmoji = helper.computeHeadTruncatedText(emojiMsg, (c) => graphemeCount(c) <= 21);
    assert.equal(trimmedEmoji, '👾🕹️ retro arcade blast');
    assert.equal(/^\uFE0F/.test(trimmedEmoji), false);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(trimmedEmoji), false);
  });

  test('dynamically scales font size down for 3 and 4 vertical side-by-side chatters and disables vertical scrolling in CSS', () => {
    const f1 = helper.computeScaledPreviewFontPx({
      chatterCount: 1,
      slotWidthPx: 600,
      slotHeightPx: 68,
      baseFontPx: 20,
    });
    const f3 = helper.computeScaledPreviewFontPx({
      chatterCount: 3,
      slotWidthPx: 200,
      slotHeightPx: 68,
      baseFontPx: 20,
    });
    const f4 = helper.computeScaledPreviewFontPx({
      chatterCount: 4,
      slotWidthPx: 148,
      slotHeightPx: 68,
      baseFontPx: 20,
    });
    assert.ok(f3 < f1, `3-column font (${f3}px) must scale below 1-chatter font (${f1}px)`);
    assert.ok(f4 < f3, `4-column font (${f4}px) must scale below 3-column font (${f3}px)`);
    assert.ok(f4 >= 10.5, `4-column font (${f4}px) stays legible >= 10.5px`);

    const css = rd('src/styles/win98-black.css');
    assert.match(css, /\.nt98-live-deck-streams\s*\{[^}]*overflow:\s*hidden;/);
    assert.match(css, /\.nt98-live-grid\.is-split-horizontal[\s\S]*?border-bottom:\s*1px\s+solid\s+#2b2b2b;/);
    assert.match(css, /\.nt98-live-grid\.is-split-vertical[\s\S]*?border-right:\s*1px\s+solid\s+#2b2b2b;/);
    assert.match(css, /\.nt98-live-meme-overlay\s*\{/);
  });
});
