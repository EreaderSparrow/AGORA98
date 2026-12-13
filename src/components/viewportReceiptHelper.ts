/**
 * Shared post-mount IntersectionObserver helper for ConsoleViewport, PopoutShell,
 * and MobileAppShell.
 *
 * SolidJS executes element `ref` callbacks synchronously during initial render
 * BEFORE `onMount()` runs, so an observer created inside `onMount()` misses the
 * first batch of mounted message rows unless those queued refs are attached
 * immediately after creating the observer.
 */

export interface ViewportReceiptRowMeta {
  channelId: string;
  messageId: string;
}

export interface ViewportReceiptObserverController {
  observeRow: (el: HTMLDivElement, channelId: string, messageId: string) => void;
  attach: (rootEl: HTMLElement | undefined) => void;
  reobserveAll: () => void;
  disconnect: () => void;
}

export function createViewportReceiptObserver(
  onIntersect: (channelId: string, messageId: string, intersectionRatioBp: number) => void,
  minRatio = 0.85,
): ViewportReceiptObserverController {
  let observer: IntersectionObserver | null = null;
  const trackedRows = new Map<HTMLElement, ViewportReceiptRowMeta>();

  const attachRow = (el: HTMLElement, meta: ViewportReceiptRowMeta) => {
    el.dataset.channelId = meta.channelId;
    el.dataset.messageId = meta.messageId;
    if (observer && el.isConnected) {
      observer.observe(el);
    }
  };

  const pruneDisconnected = () => {
    for (const el of trackedRows.keys()) {
      if (!el.isConnected) {
        observer?.unobserve(el);
        trackedRows.delete(el);
      }
    }
  };

  const reobserveAll = () => {
    if (!observer) return;
    pruneDisconnected();
    for (const [el, meta] of trackedRows.entries()) {
      if (el.isConnected) {
        attachRow(el, meta);
      }
    }
  };

  const attach = (rootEl: HTMLElement | undefined) => {
    observer?.disconnect();
    observer = null;
    if (typeof IntersectionObserver === 'undefined' || !rootEl) return;

    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= minRatio) {
            const target = entry.target as HTMLElement;
            const channelId = target.dataset.channelId;
            const messageId = target.dataset.messageId;
            if (channelId && messageId) {
              const ratioBp = Math.max(
                0,
                Math.min(10000, Math.round(entry.intersectionRatio * 10000)),
              );
              onIntersect(channelId, messageId, ratioBp);
            }
          }
        }
      },
      {
        root: rootEl,
        threshold: [minRatio],
      },
    );

    reobserveAll();
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(reobserveAll);
    }
  };

  const observeRow = (el: HTMLDivElement, channelId: string, messageId: string) => {
    const meta = { channelId, messageId };
    trackedRows.set(el, meta);
    el.dataset.channelId = channelId;
    el.dataset.messageId = messageId;
    if (observer) {
      if (el.isConnected) {
        observer.observe(el);
      } else if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => {
          if (observer && el.isConnected && trackedRows.has(el)) {
            observer.observe(el);
          }
        });
      }
    }
  };

  const disconnect = () => {
    observer?.disconnect();
    observer = null;
    trackedRows.clear();
  };

  return {
    observeRow,
    attach,
    reobserveAll,
    disconnect,
  };
}
