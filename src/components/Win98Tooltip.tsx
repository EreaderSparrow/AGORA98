import { type Component, Show, createSignal, onCleanup, onMount } from 'solid-js';
import { isMobileViewport, setHoverStatusHint, uiScale, userPrefs } from '../state/consoleStore';

interface TooltipState {
  title: string;
  body: string;
  x: number;
  y: number;
}

const DEFAULT_STATUS_HINT = 'Hover any control for a quick plain-English explanation.';

export const Win98Tooltip: Component = () => {
  const [tip, setTip] = createSignal<TooltipState | null>(null);
  let activeEl: HTMLElement | null = null;
  let showTimer: number | null = null;
  let lastPointerTouch = false;

  const isCoarseTouchEnvironment = (): boolean => {
    if (isMobileViewport() || lastPointerTouch) return true;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
      } catch {
        return false;
      }
    }
    return false;
  };

  const clearTimer = () => {
    if (showTimer !== null) {
      window.clearTimeout(showTimer);
      showTimer = null;
    }
  };

  const clampPosition = (rawX: number, rawY: number): { x: number; y: number } => {
    const pad = 10;
    const scale = uiScale();
    const estWidth = Math.round(296 * scale);
    const estHeight = Math.round(88 * scale);
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

    let x = rawX + 12;
    let y = rawY + 16;

    if (x + estWidth > vw - pad) {
      x = Math.max(pad, rawX - estWidth - 10);
    }
    if (y + estHeight > vh - pad) {
      y = Math.max(pad, rawY - estHeight - 10);
    }
    return { x: Math.max(pad, x), y: Math.max(pad, y) };
  };

  const showForElement = (el: HTMLElement, clientX?: number, clientY?: number, immediate = false) => {
    const body = el.getAttribute('data-tip')?.trim();
    if (!body) return;
    const title = el.getAttribute('data-tip-title')?.trim() ?? '';

    activeEl = el;
    setHoverStatusHint(title ? `${title}: ${body}` : body);

    if (!userPrefs().showHoverTooltips || isCoarseTouchEnvironment()) {
      setTip(null);
      return;
    }

    // Never cover open MenuBar dropdown items beneath the cursor — StatusBar already shows the full hint!
    if (el.closest('.nt98-menu-dropdown')) {
      clearTimer();
      setTip(null);
      return;
    }

    const rect = el.getBoundingClientRect();
    const anchorX = clientX !== undefined ? clientX : rect.left + Math.min(rect.width / 2, 120);
    const anchorY = clientY !== undefined ? clientY : rect.bottom;
    const pos = clampPosition(anchorX, anchorY);

    clearTimer();
    if (immediate) {
      setTip({ title, body, x: pos.x, y: pos.y });
    } else {
      showTimer = window.setTimeout(() => {
        if (activeEl === el && userPrefs().showHoverTooltips) {
          setTip({ title, body, x: pos.x, y: pos.y });
        }
      }, 130);
    }
  };

  const hideTooltip = () => {
    clearTimer();
    activeEl = null;
    setTip(null);
    setHoverStatusHint(DEFAULT_STATUS_HINT);
  };

  onMount(() => {
    const onMouseOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const tipEl = target?.closest?.('[data-tip]') as HTMLElement | null;
      if (!tipEl) {
        if (activeEl) hideTooltip();
        return;
      }
      if (tipEl !== activeEl) {
        showForElement(tipEl, e.clientX, e.clientY, false);
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!activeEl || !tip()) return;
      const pos = clampPosition(e.clientX, e.clientY);
      setTip((prev) => (prev ? { ...prev, x: pos.x, y: pos.y } : null));
    };

    const onMouseOut = (e: MouseEvent) => {
      if (!activeEl) return;
      const related = e.relatedTarget as HTMLElement | null;
      const nextTipEl = related?.closest?.('[data-tip]') as HTMLElement | null;
      if (nextTipEl !== activeEl) {
        hideTooltip();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      const tipEl = target?.closest?.('[data-tip]') as HTMLElement | null;
      if (tipEl) {
        showForElement(tipEl, undefined, undefined, true);
      }
    };

    const onFocusOut = () => {
      hideTooltip();
    };

    const onPointerDown = (e: PointerEvent) => {
      lastPointerTouch = e.pointerType === 'touch';
      hideTooltip();
    };

    const onMouseDown = () => {
      hideTooltip();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        hideTooltip();
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);

    onCleanup(() => {
      clearTimer();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    });
  });

  return (
    <Show when={userPrefs().showHoverTooltips && tip()}>
      {(current) => (
        <div
          class="nt98-tooltip"
          role="tooltip"
          style={{
            left: `${current().x}px`,
            top: `${current().y}px`,
          }}
        >
          <Show when={current().title}>
            <div class="nt98-tooltip-title">{current().title}</div>
          </Show>
          <div class="nt98-tooltip-body">{current().body}</div>
        </div>
      )}
    </Show>
  );
};
