/* ==========================================================================
   Shared Win98 PointerEvent & Keyboard-Accessible Panel Splitter
   (Used across Server Workspace in App.tsx and Home Workspace in HomeHubView.tsx)
   ========================================================================== */

import { type Component, createSignal } from 'solid-js';

export interface PanelSplitterProps {
  /** 'x' = vertical bar dragged left/right (col-resize); 'y' = horizontal bar dragged up/down (row-resize) */
  axis: 'x' | 'y';
  value: () => number;
  min: () => number;
  max: number;
  /** Drag direction growing the panel is negative (panel sits right of / below the bar) */
  invert?: boolean;
  /**
   * Optional CSS selector (queried within the splitter's parent flex container)
   * so CSS `order` reordering (e.g. bottom/right Media Stage dock) always measures
   * the intended target panel instead of a reordered sibling.
   */
  measureSelector?: string;
  defaultValue: number;
  onChange: (next: number) => void;
  tipTitle: string;
  tip: string;
  order?: number;
}

export const PanelSplitter: Component<PanelSplitterProps> = (props) => {
  const [dragging, setDragging] = createSignal(false);

  const resolveActualSize = (el: HTMLElement): number => {
    let target: HTMLElement | null = null;
    if (props.measureSelector) {
      target =
        (el.parentElement?.querySelector(props.measureSelector) as HTMLElement | null) ?? null;
    } else {
      target = (props.invert ? el.nextElementSibling : el.previousElementSibling) as
        | HTMLElement
        | null;
    }
    if (!target) return props.value();
    const rect = target.getBoundingClientRect();
    const measured = props.axis === 'x' ? rect.width : rect.height;
    return measured > 0 ? Math.round(measured) : props.value();
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    e.preventDefault();
    const startPos = props.axis === 'x' ? e.clientX : e.clientY;
    const startValue = resolveActualSize(el);
    let raf = 0;
    let pending = startValue;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* capture unsupported */
    }
    setDragging(true);
    document.body.classList.add(props.axis === 'x' ? 'nt98-resizing-col' : 'nt98-resizing-row');

    const compute = (ev: PointerEvent) => {
      const pos = props.axis === 'x' ? ev.clientX : ev.clientY;
      const delta = (pos - startPos) * (props.invert ? -1 : 1);
      const minVal = props.min();
      pending = Math.max(minVal, Math.min(props.max, Math.round(startValue + delta)));
    };

    const onMove = (ev: PointerEvent) => {
      compute(ev);
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          props.onChange(pending);
        });
      }
    };

    const onUp = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(ev.pointerId);
      } catch {
        /* already released */
      }
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      compute(ev);
      props.onChange(pending);
      setDragging(false);
      document.body.classList.remove('nt98-resizing-col', 'nt98-resizing-row');
    };

    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const decKey = props.axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const incKey = props.axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key === decKey || e.key === incKey) {
      e.preventDefault();
      const dir = (e.key === incKey ? 1 : -1) * (props.invert ? -1 : 1);
      const cur = resolveActualSize(e.currentTarget as HTMLElement);
      const next = Math.max(props.min(), Math.min(props.max, cur + dir * 16));
      props.onChange(next);
    } else if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault();
      props.onChange(Math.max(props.min(), props.defaultValue));
    }
  };

  return (
    <div
      class={`nt98-splitter ${props.axis === 'x' ? 'nt98-splitter-v' : 'nt98-splitter-h'} ${
        dragging() ? 'is-dragging' : ''
      }`}
      role="separator"
      tabIndex={0}
      aria-label={props.tipTitle}
      aria-orientation={props.axis === 'x' ? 'vertical' : 'horizontal'}
      style={props.order !== undefined ? { order: props.order } : undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDblClick={() => props.onChange(Math.max(props.min(), props.defaultValue))}
      data-tip-title={props.tipTitle}
      data-tip={`${props.tip} Double-click or press Enter to reset.`}
    />
  );
};
