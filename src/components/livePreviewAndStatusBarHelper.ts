/* ==========================================================================
   AGORA98 / NT98 — Pure Geometry & Layout Math for:
   1. Dynamic 4-Zone Column-Locked `StatusBar` (`GuildRail`, `part1`, `part2`, `part3`)
   2. Non-Scrolling Multi-Chatter `LivePreviewDeck` (`0`, `1`, `2`, `3..4`, `5+` modes,
      `>1.2s` typing pause detection, dynamic font scaling, and `O(log N)` head-truncation)
   ========================================================================== */

import type { LiveTyperStream, WorkspaceColumnId } from '../types/nt98';

/* --------------------------------------------------------------------------
   1. Column-Locked Dynamic StatusBar Geometry Solver
   -------------------------------------------------------------------------- */

export type StatusBarZoneId = 'guild' | WorkspaceColumnId;

export interface StatusBarMeasuredBox {
  left: number;
  width: number;
}

export interface StatusBarLockedSegment {
  zone: StatusBarZoneId;
  left: number;
  width: number;
  compact: boolean;
  veryNarrow: boolean;
}

export interface ColumnLockedStatusBarInput {
  bar: StatusBarMeasuredBox;
  guild?: StatusBarMeasuredBox | null;
  part1?: StatusBarMeasuredBox | null;
  part2?: StatusBarMeasuredBox | null;
  part3?: StatusBarMeasuredBox | null;
  fallbackColumnOrder?: WorkspaceColumnId[];
  gapPx?: number;
}

/**
 * Pure geometry solver for the 4-zone column-locked `StatusBar`:
 *   1. `guild` (`GuildRail`, fixed far-left) -> Version number (`vX.Y.Z`) / Update pill
 *   2. `part1` (Channels & Hardware Dock)    -> Relay / Social Standby status
 *   3. `part2` (Voice/Video & Chat)          -> Hover hint + Online member count
 *   4. `part3` (Members & Files)             -> RAM / CPU telemetry + UI Scale (`115%`)
 */
export function computeColumnLockedStatusBarGeometry(
  input: ColumnLockedStatusBarInput,
): StatusBarLockedSegment[] | null {
  const barW = input.bar.width;
  const barL = input.bar.left;
  const gap = Math.max(2, Math.round(input.gapPx ?? 3));
  if (!Number.isFinite(barW) || barW < 300) return null;

  const toRel = (box: StatusBarMeasuredBox | null | undefined): StatusBarMeasuredBox | null => {
    if (!box || !Number.isFinite(box.width) || box.width <= 0.5) return null;
    const l = Math.max(0, Math.min(barW, box.left - barL));
    const r = Math.max(l, Math.min(barW, box.left + box.width - barL));
    const w = r - l;
    return w > 0.5 ? { left: Math.round(l * 100) / 100, width: Math.round(w * 100) / 100 } : null;
  };

  const gBox = toRel(input.guild);
  let p1Box = toRel(input.part1);
  let p2Box = toRel(input.part2);
  let p3Box = toRel(input.part3);

  if (!gBox || (!p1Box && !p2Box && !p3Box)) {
    return null;
  }

  // Fallback when `part3` is collapsed/absent from the DOM (e.g. Home Friends view, EmptyServersPanel,
  // or collapsed right dock): carve a generous non-overlapping right-hand slice from `part2` so
  // live `RAM xxx MB · CPU x.x%` telemetry is NEVER truncated or hidden on desktop widths.
  if (!p3Box && p2Box && p2Box.width >= 240) {
    const desiredCarvedW = Math.min(310, Math.max(220, Math.round(p2Box.width * 0.34)));
    const maxSafeCarvedW = Math.max(140, p2Box.width - 116 - gap);
    const carvedW = Math.min(desiredCarvedW, maxSafeCarvedW);
    const nextP2W = Math.max(104, Math.round((p2Box.width - carvedW - gap) * 100) / 100);
    const actualCarvedW = Math.max(120, Math.round((p2Box.width - nextP2W - gap) * 100) / 100);
    p3Box = {
      left: Math.round((p2Box.left + nextP2W + gap) * 100) / 100,
      width: actualCarvedW,
    };
    p2Box = {
      left: p2Box.left,
      width: nextP2W,
    };
  }

  // Fallback when `part1` is absent from the DOM (defensive)
  if (!p1Box && p2Box && p2Box.width >= 240) {
    const carvedW = Math.min(200, Math.max(116, Math.round(p2Box.width * 0.26)));
    const nextP2W = Math.max(104, Math.round((p2Box.width - carvedW - gap) * 100) / 100);
    p1Box = { left: p2Box.left, width: carvedW };
    p2Box = {
      left: Math.round((p2Box.left + carvedW + gap) * 100) / 100,
      width: nextP2W,
    };
  }

  // Fallback when `part2` is absent from the DOM (defensive)
  if (!p2Box) {
    const occupiedRight = Math.max(
      gBox.left + gBox.width,
      p1Box ? p1Box.left + p1Box.width : 0,
      p3Box ? p3Box.left + p3Box.width : 0,
    );
    const remW = barW - occupiedRight - gap;
    if (remW >= 80) {
      p2Box = {
        left: Math.round((occupiedRight + gap) * 100) / 100,
        width: Math.round(remW * 100) / 100,
      };
    }
  }

  const rawEntries: Array<{ zone: StatusBarZoneId; box: StatusBarMeasuredBox }> = [
    { zone: 'guild', box: gBox },
  ];
  if (p1Box) rawEntries.push({ zone: 'part1', box: p1Box });
  if (p2Box) rawEntries.push({ zone: 'part2', box: p2Box });
  if (p3Box) rawEntries.push({ zone: 'part3', box: p3Box });

  const orderTieBreak: StatusBarZoneId[] = [
    'guild',
    ...(input.fallbackColumnOrder ?? ['part1', 'part2', 'part3']),
  ];

  // Sort strictly by visual X coordinate (`left`) so dynamic column swaps reorder segments 1:1
  rawEntries.sort((a, b) => {
    if (a.zone === 'guild') return -1;
    if (b.zone === 'guild') return 1;
    const dx = a.box.left - b.box.left;
    if (Math.abs(dx) > 0.5) return dx;
    return orderTieBreak.indexOf(a.zone) - orderTieBreak.indexOf(b.zone);
  });

  return rawEntries.map(({ zone, box }) => ({
    zone,
    left: box.left,
    width: box.width,
    compact: box.width < 76,
    veryNarrow: box.width < 36,
  }));
}

/* --------------------------------------------------------------------------
   2. Live Preview Deck Layout, Pause Detection, Font Scaling & Head-Truncation
   -------------------------------------------------------------------------- */

export const TYPING_PAUSE_THRESHOLD_MS = 1200;

export type LivePreviewLayoutMode =
  | 'idle'
  | 'single'
  | 'split-horizontal'
  | 'split-vertical'
  | 'meme-overload';

/** Returns only streams with non-empty live draft text (`liveText.length > 0`). */
export function filterActiveChatters(streams: readonly LiveTyperStream[]): LiveTyperStream[] {
  return streams.filter((s) => typeof s.liveText === 'string' && s.liveText.length > 0);
}

/** Maps active chatter count (`0`, `1`, `2`, `3..4`, `5+`) to its exact deck layout mode. */
export function resolveLivePreviewLayoutMode(activeChatterCount: number): LivePreviewLayoutMode {
  if (activeChatterCount <= 0) return 'idle';
  if (activeChatterCount === 1) return 'single';
  if (activeChatterCount === 2) return 'split-horizontal';
  if (activeChatterCount <= 4) return 'split-vertical';
  return 'meme-overload';
}

/**
 * True while keystrokes arrived within `pauseThresholdMs` (animated 3 dots);
 * false when paused mid-sentence without sending/clearing (static 3 dots).
 */
export function isChatterActivelyTyping(
  updatedAtMs: number,
  nowMs: number,
  pauseThresholdMs = TYPING_PAUSE_THRESHOLD_MS,
): boolean {
  if (!Number.isFinite(updatedAtMs) || !Number.isFinite(nowMs)) return false;
  return Math.max(0, nowMs - updatedAtMs) <= pauseThresholdMs;
}

/**
 * Computes dynamic font-size (in `px`) per slot based on chatter count and live measured
 * slot dimensions so 2 horizontal halves and 3–4 vertical side-by-side columns always fit cleanly.
 */
export function computeScaledPreviewFontPx(params: {
  chatterCount: number;
  slotWidthPx: number;
  slotHeightPx: number;
  baseFontPx: number;
  compact?: boolean;
}): number {
  const base = Number.isFinite(params.baseFontPx) && params.baseFontPx > 8 ? params.baseFontPx : 18;
  const count = Math.max(1, params.chatterCount);
  const w = params.slotWidthPx > 0 ? params.slotWidthPx : 360;
  const h = params.slotHeightPx > 0 ? params.slotHeightPx : 64;
  const minFloor = params.compact ? 10 : 10.5;

  const heightCap = Math.max(minFloor, Math.floor((h - 4) / 1.26));

  if (count === 1) {
    return Math.round(Math.max(minFloor, Math.min(base, heightCap)) * 10) / 10;
  }

  if (count === 2) {
    const twoTarget = Math.min(base * 0.94, heightCap);
    return Math.round(Math.max(minFloor, twoTarget) * 10) / 10;
  }

  const countFactor = count === 3 ? 0.76 : 0.66;
  const widthBased = Math.max(minFloor, w / (count === 3 ? 13.5 : 12.5));
  const scaled = Math.min(base * countFactor, widthBased, heightCap);
  return Math.round(Math.max(minFloor, scaled) * 10) / 10;
}

const GRAPHEME_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (GRAPHEME_SEGMENTER) {
    const out: string[] = [];
    for (const part of GRAPHEME_SEGMENTER.segment(text)) {
      out.push(part.segment);
    }
    return out;
  }
  return Array.from(text);
}

/**
 * Pure Unicode grapheme-safe head-truncation solver (`O(log N)`):
 * - Fast path: if `fullText` fits inside the slot's invisible measurement container, returns `fullText`.
 * - Overflow path: binary-searches the smallest number of leading characters to trim from the START
 *   of `fullText` so the trailing suffix nearest the cursor fits cleanly right after `@username : `.
 */
export function computeHeadTruncatedText(
  fullText: string,
  fitsCandidate: (candidate: string) => boolean,
): string {
  if (fullText.length === 0) return '';
  if (fitsCandidate(fullText)) return fullText;

  const units = splitGraphemes(fullText);
  let lo = 1;
  let hi = units.length;
  let bestTrim = units.length;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = units.slice(mid).join('');
    if (fitsCandidate(candidate)) {
      bestTrim = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  if (bestTrim >= units.length) {
    return units[units.length - 1] ?? '';
  }
  return units.slice(bestTrim).join('');
}
