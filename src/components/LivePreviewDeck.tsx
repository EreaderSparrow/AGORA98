/* ==========================================================================
   AGORA98 / NT98 — Non-Scrolling Multi-Chatter Live Preview Deck
   --------------------------------------------------------------------------
   1. Active-Chatters-Only + 3-Dot Typing State Indicator (No Default Message):
      - 0 active typers -> 3 centered, static (non-animated) dots (`...`).
      - Active keystrokes (`now - updatedAtMs <= 1200ms`) -> animated 3 dots.
      - Paused mid-sentence (`now - updatedAtMs > 1200ms`) -> text stays visible,
        3 dots switch to static / non-animated.
      - Removed immediately on message send or draft clear (`liveText.length === 0`).
   2. Zero Vertical Scrolling + Dynamic Offscreen Measurement + Head-Truncation:
      - `overflow: hidden` (strictly no scroll-down).
      - Per-slot invisible offscreen mirror measurement container (`ResizeObserver`)
        matching exact pixel width, height, padding, font-family, and scaled font-size.
      - Keeps `@username : ` pinned cleanly on the left and trims characters from the
        START of the message (`@test1 : ge word example farm`) when exceeding capacity.
   3. Dynamic Multi-Chatter Splitting & 5+ Retro NT98 Meme Overlay:
      - 1 active chatter:  Full deck box.
      - 2 active chatters: Horizontal split (Top & Bottom halves) with faint grey line.
      - 3–4 chatters:      Vertical split side-by-side (3 or 4 columns) with faint grey
                           dividers + dynamic font-size scaling & per-slice measurement.
      - 5+ chatters:       Retro NT98 / Win98 CRT `IRQ_09 KEYBOARD_STAMPEDE.EXE` meme
                           animation overlay (`0px` border-radius, zero blur) that clears
                           immediately once active chatters drop below 5.
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import type { LiveTyperStream } from '../types/nt98';
import { isDocumentHidden, isEcoModeActive } from './ecoModeHelper';
import {
  TYPING_PAUSE_THRESHOLD_MS,
  type LivePreviewLayoutMode,
  computeHeadTruncatedText,
  computeScaledPreviewFontPx,
  filterActiveChatters,
  isChatterActivelyTyping,
  resolveLivePreviewLayoutMode,
} from './livePreviewAndStatusBarHelper';

export {
  TYPING_PAUSE_THRESHOLD_MS,
  type LivePreviewLayoutMode,
  computeHeadTruncatedText,
  computeScaledPreviewFontPx,
  filterActiveChatters,
  isChatterActivelyTyping,
  resolveLivePreviewLayoutMode,
};

/* --------------------------------------------------------------------------
   Individual Chatter Slot with Dedicated Invisible Offscreen Measurement Mirror
   -------------------------------------------------------------------------- */

const LiveChatterSlot: Component<{
  stream: LiveTyperStream;
  chatterCount: number;
  slotIndex: number;
  nowMs: number;
  compact?: boolean;
}> = (props) => {
  let slotRef: HTMLDivElement | undefined;
  let measureRef: HTMLDivElement | undefined;
  let measureBodyRef: HTMLSpanElement | undefined;

  const [slotSize, setSlotSize] = createSignal<{ w: number; h: number; baseFontPx: number }>({
    w: 0,
    h: 0,
    baseFontPx: 18,
  });
  const [visibleText, setVisibleText] = createSignal<string>(props.stream.liveText);

  const readSlotMetrics = () => {
    if (!slotRef || typeof window === 'undefined') return;
    const w = slotRef.clientWidth;
    const h = slotRef.clientHeight;
    let baseFontPx = 18;
    const parentDeck = slotRef.closest<HTMLElement>('.nt98-live-deck-streams') ?? slotRef.parentElement;
    if (parentDeck) {
      const parsed = Number.parseFloat(window.getComputedStyle(parentDeck).fontSize);
      if (Number.isFinite(parsed) && parsed > 8) {
        baseFontPx = parsed;
      }
    }
    const cur = slotSize();
    if (
      Math.abs(cur.w - w) > 0.5 ||
      Math.abs(cur.h - h) > 0.5 ||
      Math.abs(cur.baseFontPx - baseFontPx) > 0.25
    ) {
      setSlotSize({ w, h, baseFontPx });
    }
  };

  onMount(() => {
    readSlotMetrics();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && slotRef) {
      ro = new ResizeObserver(() => {
        readSlotMetrics();
      });
      ro.observe(slotRef);
    }
    onCleanup(() => {
      ro?.disconnect();
    });
  });

  const scaledFontPx = createMemo(() => {
    const m = slotSize();
    return computeScaledPreviewFontPx({
      chatterCount: props.chatterCount,
      slotWidthPx: m.w,
      slotHeightPx: m.h,
      baseFontPx: m.baseFontPx,
      compact: props.compact,
    });
  });

  const activelyTyping = createMemo(() =>
    isChatterActivelyTyping(props.stream.updatedAtMs, props.nowMs),
  );

  // Recompute dynamic head-truncation against this slot's invisible measurement container
  // whenever liveText, handle, backspace badge, chatter count, or slot dimensions change.
  createEffect(() => {
    const full = props.stream.liveText;
    const handle = props.stream.senderHandle;
    const bs = props.stream.isBackspace;
    const count = props.chatterCount;
    const metrics = slotSize();
    const fontPx = scaledFontPx();
    void handle;
    void bs;
    void count;
    void fontPx;

    if (!slotRef || !measureRef || !measureBodyRef || metrics.w <= 4 || metrics.h <= 4) {
      setVisibleText(full);
      return;
    }

    // Apply exact current font size synchronously to invisible mirror before measuring
    measureRef.style.fontSize = `${fontPx}px`;
    const maxW = Math.max(16, slotRef.clientWidth);
    const maxH = Math.max(12, slotRef.clientHeight);

    const truncated = computeHeadTruncatedText(full, (candidate) => {
      if (!measureBodyRef || !measureRef) return true;
      measureBodyRef.textContent = candidate;
      return measureRef.scrollHeight <= maxH + 0.5 && measureRef.scrollWidth <= maxW + 0.5;
    });

    // Keep the invisible mirror synchronized with the winning truncated text
    // so it never retains a longer rejected binary-search probe string.
    measureBodyRef.textContent = truncated;
    setVisibleText(truncated);
  });

  const prefixText = () => `@${props.stream.senderHandle} : `;
  const backspaceLabel = () => (props.chatterCount >= 3 ? 'BS' : 'BACKSPACE');

  return (
    <div
      ref={slotRef}
      class={`nt98-live-chatter-slot ${
        props.chatterCount === 2 ? 'is-half-row' : ''
      } ${props.chatterCount >= 3 ? 'is-vertical-slice' : ''}`}
      data-testid={`nt98-live-slot-${props.slotIndex}`}
      data-sender-handle={props.stream.senderHandle}
      style={{ 'font-size': `${scaledFontPx()}px` }}
    >
      {/* Dynamic Invisible Offscreen Mirror Container (exact width/padding/font match) */}
      <div
        ref={measureRef}
        class="nt98-live-slot-measure nt98-live-stream-line"
        data-testid="nt98-live-slot-measure"
        aria-hidden="true"
      >
        <span class="nt98-live-stream-user">{prefixText()}</span>
        <span ref={measureBodyRef} class="nt98-live-stream-body" />
        <span class="nt98-retro-dots is-static">
          <span class="nt98-retro-dot">.</span>
          <span class="nt98-retro-dot">.</span>
          <span class="nt98-retro-dot">.</span>
        </span>
        <Show when={props.stream.isBackspace}>
          <span class="nt98-live-backspace-tag">{backspaceLabel()}</span>
        </Show>
      </div>

      {/* Visible Pinned `@username : ` + Head-Truncated Stream + Active/Paused 3 Dots */}
      <div
        class={`nt98-live-stream-line is-clamped ${
          props.stream.isSelf ? 'is-self-stream' : ''
        }`}
      >
        <span class="nt98-live-stream-user" data-testid="nt98-live-stream-prefix">
          {prefixText()}
        </span>
        <span class="nt98-live-stream-body" data-testid="nt98-live-stream-text">
          {visibleText()}
        </span>
        <span
          class={`nt98-retro-dots ${activelyTyping() ? 'is-animated' : 'is-static'}`}
          data-testid="nt98-live-typing-dots"
          data-typing-state={activelyTyping() ? 'typing' : 'paused'}
          aria-hidden="true"
        >
          <span class="nt98-retro-dot">.</span>
          <span class="nt98-retro-dot">.</span>
          <span class="nt98-retro-dot">.</span>
        </span>
        <Show when={props.stream.isBackspace}>
          <span class="nt98-live-backspace-tag">{backspaceLabel()}</span>
        </Show>
      </div>
    </div>
  );
};

/* --------------------------------------------------------------------------
   5+ Simultaneous Chatters — Retro NT98 / Win98 CRT Meme Animation Overlay
   -------------------------------------------------------------------------- */

const RetroKeyboardChaosMemeOverlay: Component<{
  streams: readonly LiveTyperStream[];
  compact?: boolean;
}> = (props) => {
  const handlesText = () =>
    props.streams
      .slice(0, 8)
      .map((s) => `@${s.senderHandle}`)
      .join(' · ');

  return (
    <div
      class={`nt98-live-meme-overlay ${props.compact ? 'is-compact' : ''}`}
      data-testid="nt98-live-meme-overlay"
      role="status"
      aria-label={`${props.streams.length} people typing simultaneously — retro keyboard overload`}
    >
      <div class="nt98-meme-titlebar">
        <span class="nt98-meme-title-left">
          <span class="nt98-meme-warn-box" aria-hidden="true">
            !
          </span>
          <span>IRQ_09 // KEYBOARD_STAMPEDE.EXE — 56K BAUD MELTDOWN</span>
        </span>
        <span class="nt98-meme-count-chip">{props.streams.length} TYPING!</span>
      </div>

      <div class="nt98-meme-stage">
        {/* Crisp Retro Pixel PS/2 Keyboard + CRT Sparks SVG (0px radius, zero blur) */}
        <svg
          class="nt98-meme-pixel-art"
          viewBox="0 0 68 32"
          width="68"
          height="32"
          shape-rendering="crispEdges"
          aria-hidden="true"
        >
          {/* Spark bolts */}
          <rect class="nt98-meme-spark-a" x="10" y="2" width="3" height="3" fill="#ffb000" />
          <rect class="nt98-meme-spark-b" x="31" y="1" width="4" height="3" fill="#00ff66" />
          <rect class="nt98-meme-spark-a" x="52" y="2" width="3" height="3" fill="#ff5555" />
          <rect class="nt98-meme-spark-b" x="20" y="5" width="2" height="2" fill="#00e5ff" />
          <rect class="nt98-meme-spark-a" x="43" y="5" width="2" height="2" fill="#ffb000" />
          {/* PS/2 Cord */}
          <rect x="33" y="6" width="2" height="4" fill="#7a7a7a" />
          {/* Classic Beige/Gunmetal Win98 Mechanical Keyboard Chassis */}
          <rect x="4" y="10" width="60" height="20" fill="#2a2a2a" />
          <rect x="4" y="10" width="60" height="1" fill="#8c8c8c" />
          <rect x="4" y="10" width="1" height="20" fill="#8c8c8c" />
          <rect x="4" y="29" width="60" height="1" fill="#000000" />
          <rect x="63" y="10" width="1" height="20" fill="#000000" />
          {/* Bouncing Keycap Rows */}
          <g class="nt98-meme-keys-row1">
            <rect x="8" y="13" width="5" height="4" fill="#c0c0c0" />
            <rect x="15" y="13" width="5" height="4" fill="#00ff66" />
            <rect x="22" y="13" width="5" height="4" fill="#c0c0c0" />
            <rect x="29" y="13" width="5" height="4" fill="#ffb000" />
            <rect x="36" y="13" width="5" height="4" fill="#c0c0c0" />
            <rect x="43" y="13" width="5" height="4" fill="#00ff66" />
            <rect x="50" y="13" width="10" height="4" fill="#ff5555" />
          </g>
          <g class="nt98-meme-keys-row2">
            <rect x="8" y="19" width="7" height="4" fill="#ffb000" />
            <rect x="17" y="19" width="5" height="4" fill="#c0c0c0" />
            <rect x="24" y="19" width="5" height="4" fill="#00ff66" />
            <rect x="31" y="19" width="5" height="4" fill="#c0c0c0" />
            <rect x="38" y="19" width="5" height="4" fill="#ffb000" />
            <rect x="45" y="19" width="15" height="4" fill="#c0c0c0" />
          </g>
          {/* Spacebar */}
          <rect class="nt98-meme-spacebar" x="18" y="25" width="32" height="3" fill="#00ff66" />
        </svg>

        <div class="nt98-meme-copy">
          <div class="nt98-meme-headline">
            <span class="nt98-meme-clack">[CLACK-THOCK-BEEP-KRRRR!!]</span>{' '}
            <span>TOO MANY FINGERS ON THE PS/2 BUS!</span>
          </div>
          <div class="nt98-meme-meter-row">
            <span class="nt98-meme-meter-label">BAUD:</span>
            <div class="nt98-meme-meter-track" aria-hidden="true">
              <div class="nt98-meme-meter-fill" />
            </div>
            <span class="nt98-meme-handles nt98-ellipsis">{handlesText()}</span>
          </div>
        </div>
      </div>
    </div>
  );
};

/* --------------------------------------------------------------------------
   Main Reusable `<LivePreviewDeck />` Component
   -------------------------------------------------------------------------- */

export interface LivePreviewDeckProps {
  streams: readonly LiveTyperStream[];
  compact?: boolean;
  class?: string;
}

export const LivePreviewDeck: Component<LivePreviewDeckProps> = (props) => {
  const activeStreams = createMemo(() => filterActiveChatters(props.streams));
  const layoutMode = createMemo(() => resolveLivePreviewLayoutMode(activeStreams().length));
  const [nowMs, setNowMs] = createSignal<number>(Date.now());

  // Sync `nowMs` immediately whenever streams arrive, and tick ONLY while visible and
  // 1..4 chatters are active (500ms in Eco Mode, 250ms normal) for 0.0% idle/hidden CPU.
  createEffect(() => {
    const list = activeStreams();
    if (list.length > 0) {
      setNowMs(Date.now());
    }
    if (list.length === 0 || list.length >= 5 || isDocumentHidden()) return;

    const intervalMs = isEcoModeActive() ? 500 : 250;
    const timer = globalThis.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNowMs(Date.now());
    }, intervalMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
    onCleanup(() => {
      globalThis.clearInterval(timer);
    });
  });

  return (
    <div
      class={`nt98-live-deck-streams is-mode-${layoutMode()} ${
        props.compact ? 'is-compact-deck' : ''
      } ${props.class ?? ''}`}
      data-testid="nt98-live-deck-streams"
      data-layout-mode={layoutMode()}
      data-chatter-count={String(activeStreams().length)}
    >
      <Show when={layoutMode() === 'idle'}>
        <div
          class="nt98-live-idle-dots"
          data-testid="nt98-live-idle-dots"
          aria-label="Live preview idle"
        >
          <span class="nt98-retro-dots is-static" aria-hidden="true">
            <span class="nt98-retro-dot">.</span>
            <span class="nt98-retro-dot">.</span>
            <span class="nt98-retro-dot">.</span>
          </span>
        </div>
      </Show>

      <Show
        when={
          layoutMode() === 'single' ||
          layoutMode() === 'split-horizontal' ||
          layoutMode() === 'split-vertical'
        }
      >
        <div
          class={`nt98-live-streams-stack nt98-live-grid is-${layoutMode()}`}
          data-cols={layoutMode() === 'split-vertical' ? String(activeStreams().length) : undefined}
        >
          <For each={activeStreams()}>
            {(stream, idx) => (
              <LiveChatterSlot
                stream={stream}
                chatterCount={activeStreams().length}
                slotIndex={idx()}
                nowMs={nowMs()}
                compact={props.compact}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={layoutMode() === 'meme-overload'}>
        <RetroKeyboardChaosMemeOverlay streams={activeStreams()} compact={props.compact} />
      </Show>
    </div>
  );
};
