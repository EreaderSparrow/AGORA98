/* ==========================================================================
   AGORA98 / NT98 — Granular Timed Notification Mute Menu & In-App Toasts
   - Supports linked Friend <-> DM mute (`scope="peer"` & `dm:*` share `peer:<handle>`),
     Server-wide mute (`scope="server"`), and Per-Channel mute (`scope="channel"`).
   - Timed presets: 15m, 1h, 8h, 24h, Until unmuted, and Unmute.
   - Rendered via `<Portal>` with `position: fixed` viewport edge clamping / auto-flip,
     `ArrowUp`/`ArrowDown` roving focus, `Escape` `stopPropagation()`, and focus return.
   - Strict 0px Win98 bevel geometry & monochrome Nt98Icon SVGs.
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import {
  MUTE_PRESET_OPTIONS,
  channelNotificationMuteLabel,
  dismissInAppToast,
  inAppToasts,
  isChannelNotificationMuted,
  isMobileViewport,
  isPeerNotificationMuted,
  isServerNotificationMuted,
  openFriendDm,
  peerNotificationMuteLabel,
  selectChannel,
  selectHomeFriends,
  selectServer,
  serverNotificationMuteLabel,
  setNotificationMuteForChannel,
  setNotificationMuteForPeer,
  setNotificationMuteForServer,
} from '../state/consoleStore';
import type { InAppNotificationToast, NotificationMutePreset } from '../types/nt98';
import { Nt98Icon } from './Nt98Icons';

export interface NotificationMuteButtonProps {
  scope: 'peer' | 'server' | 'channel';
  targetId: string;
  targetLabel?: string;
  compact?: boolean;
  align?: 'left' | 'right';
}

const MENU_MIN_W = 208;
const MENU_EST_H_DESKTOP = 212;
const MENU_EST_H_MOBILE = 368;
const SUPPORTS_DVH =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('height', '100dvh');

export const NotificationMuteButton: Component<NotificationMuteButtonProps> = (props) => {
  let rootRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;
  const [open, setOpen] = createSignal(false);
  const [coords, setCoords] = createSignal<{ left: number; top: number }>({ left: 8, top: 36 });

  const isMuted = createMemo(() => {
    const id = props.targetId;
    if (!id) return false;
    if (props.scope === 'peer') return isPeerNotificationMuted(id);
    if (props.scope === 'server') return isServerNotificationMuted(id);
    return isChannelNotificationMuted(id);
  });

  const muteStatusText = createMemo(() => {
    const id = props.targetId;
    if (!id) return '';
    if (props.scope === 'peer') return peerNotificationMuteLabel(id);
    if (props.scope === 'server') return serverNotificationMuteLabel(id);
    return channelNotificationMuteLabel(id);
  });

  const recomputeCoords = () => {
    if (typeof window === 'undefined' || !triggerRef) return;
    const rect = triggerRef.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const menuW = Math.min(vw - 12, Math.max(MENU_MIN_W, menuRef?.offsetWidth ?? MENU_MIN_W));
    const estH = isMobileViewport() ? MENU_EST_H_MOBILE : MENU_EST_H_DESKTOP;
    const menuH = menuRef?.offsetHeight && menuRef.offsetHeight > 20 ? menuRef.offsetHeight : estH;

    let desiredLeft = props.align === 'left' ? rect.left : rect.right - menuW;
    desiredLeft = Math.max(6, Math.min(desiredLeft, vw - menuW - 6));

    const belowTop = rect.bottom + 4;
    const aboveTop = rect.top - menuH - 4;
    const top =
      belowTop + menuH <= vh - 6 || aboveTop < 6
        ? Math.max(6, Math.min(belowTop, vh - menuH - 6))
        : Math.max(6, aboveTop);

    setCoords({ left: Math.round(desiredLeft), top: Math.round(top) });
  };

  const closeAndRestoreFocus = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus && triggerRef && typeof triggerRef.focus === 'function') {
      queueMicrotask(() => {
        if (triggerRef && typeof document !== 'undefined' && document.contains(triggerRef)) {
          triggerRef.focus();
        }
      });
    }
  };

  const applyPreset = (preset: NotificationMutePreset) => {
    const id = props.targetId;
    if (!id) return;
    if (props.scope === 'peer') {
      setNotificationMuteForPeer(id, preset);
    } else if (props.scope === 'server') {
      setNotificationMuteForServer(id, preset);
    } else {
      setNotificationMuteForChannel(id, preset);
    }
    closeAndRestoreFocus(true);
  };

  createEffect(() => {
    if (!open()) return;
    recomputeCoords();

    queueMicrotask(() => {
      recomputeCoords();
      const firstItem = menuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      firstItem?.focus();
    });

    const onDocPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (rootRef?.contains(t) || menuRef?.contains(t)) return;
      closeAndRestoreFocus(false);
    };

    const onDocKeyDown = (e: KeyboardEvent) => {
      if (!open()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeAndRestoreFocus(true);
        return;
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        const items = menuRef
          ? Array.from(menuRef.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
          : [];
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = items.length - 1;
        } else if (e.key === 'ArrowDown') {
          nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
        } else {
          nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
        }
        items[nextIdx]?.focus();
      }
    };

    const onViewportChange = () => recomputeCoords();

    document.addEventListener('pointerdown', onDocPointerDown, true);
    window.addEventListener('keydown', onDocKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);

    onCleanup(() => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      window.removeEventListener('keydown', onDocKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    });
  });

  const tipLabel = () => props.targetLabel || props.targetId;
  const mobile = () => isMobileViewport();

  return (
    <div
      ref={rootRef}
      class="nt98-mute-menu-wrap"
      style={{ position: 'relative', display: 'inline-flex', 'flex-shrink': 0 }}
    >
      <button
        ref={triggerRef}
        type="button"
        class={`win98-btn ${props.compact && !mobile() ? 'nt98-tile-btn' : ''} ${
          isMuted() ? 'win98-btn-amber is-active' : ''
        }`}
        style={
          mobile()
            ? {
                'min-width': 'var(--nt98-mobile-touch-min, 48px)',
                'min-height': 'var(--nt98-mobile-touch-min, 48px)',
                padding: '0 10px',
              }
            : undefined
        }
        aria-haspopup="menu"
        aria-expanded={open()}
        aria-label={
          isMuted()
            ? `Unmute or adjust notification mute for ${tipLabel()} (${muteStatusText()})`
            : `Mute notifications for ${tipLabel()}`
        }
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        data-tip-title={isMuted() ? `${tipLabel()} — ${muteStatusText()}` : 'Notification Mute'}
        data-tip={
          isMuted()
            ? `Notifications are currently muted (${muteStatusText()}). Click to unmute or change duration.`
            : `Silence message and call notifications for ${tipLabel()} (15m, 1h, 8h, 24h, or until unmuted).`
        }
      >
        <Nt98Icon name={isMuted() ? 'bell-off' : 'bell'} />
        <Show when={!props.compact}>
          <span>{isMuted() ? muteStatusText() || 'Muted' : 'Alerts'}</span>
        </Show>
      </button>

      <Show when={open()}>
        <Portal>
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Notification options for ${tipLabel()}`}
            class="nt98-mute-popover win98-window-frame"
            data-testid="nt98-mute-popover"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              left: `${coords().left}px`,
              top: `${coords().top}px`,
              'z-index': 'var(--nt98-z-dropdown, 320)',
              'min-width': `${MENU_MIN_W}px`,
              'max-width': 'calc(100vw - 12px)',
              padding: mobile() ? '6px' : '4px',
              display: 'flex',
              'flex-direction': 'column',
              gap: mobile() ? 'var(--nt98-mobile-touch-gap, 8px)' : '2px',
              'max-height': SUPPORTS_DVH
                ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 12px)'
                : 'calc(100vh - 12px)',
              'overflow-y': 'auto',
              'background-color': 'var(--nt98-ui-panel)',
            }}
          >
            <div
              style={{
                padding: '3px 6px',
                'font-size': mobile() ? '12px' : '10px',
                'font-weight': '700',
                color: 'var(--nt98-ui-muted)',
                'border-bottom': '1px solid var(--nt98-ui-bevel-mid)',
                'margin-bottom': '2px',
              }}
            >
              {isMuted() ? `${muteStatusText()} — ${tipLabel()}` : `Mute ${tipLabel()}`}
            </div>

            <Show when={isMuted()}>
              <button
                type="button"
                role="menuitem"
                class="win98-btn win98-btn-primary"
                style={{
                  'justify-content': 'flex-start',
                  width: '100%',
                  'font-size': mobile() ? '14px' : '11px',
                  ...(mobile()
                    ? { 'min-height': 'var(--nt98-mobile-touch-min, 48px)', padding: '0 10px' }
                    : {}),
                }}
                onClick={() => applyPreset('off')}
              >
                <Nt98Icon name="bell" />
                <span>Unmute Notifications</span>
              </button>
            </Show>

            <For each={MUTE_PRESET_OPTIONS}>
              {(opt) => (
                <button
                  type="button"
                  role="menuitem"
                  class="win98-btn"
                  style={{
                    'justify-content': 'flex-start',
                    width: '100%',
                    'font-size': mobile() ? '14px' : '11px',
                    ...(mobile()
                      ? { 'min-height': 'var(--nt98-mobile-touch-min, 48px)', padding: '0 10px' }
                      : {}),
                  }}
                  onClick={() => applyPreset(opt.id)}
                >
                  <Nt98Icon name="bell-off" />
                  <span>{opt.label}</span>
                </button>
              )}
            </For>
          </div>
        </Portal>
      </Show>
    </div>
  );
};

export const InAppNotificationToasts: Component = () => {
  const mobile = () => isMobileViewport();

  const handleOpenToast = (toast: InAppNotificationToast) => {
    dismissInAppToast(toast.id);
    if (toast.kind === 'friend_request') {
      selectHomeFriends();
      return;
    }
    if (toast.targetChannelId?.startsWith('dm:') && toast.peerHandle) {
      openFriendDm(toast.peerHandle);
      return;
    }
    if (toast.serverId && toast.targetChannelId) {
      selectServer(toast.serverId);
      selectChannel(toast.targetChannelId);
    }
  };

  return (
    <Show when={inAppToasts().length > 0}>
      <div
        class="nt98-toast-stack"
        data-testid="nt98-toast-stack"
        role="region"
        aria-label="Notifications"
        style={{
          position: 'fixed',
          top: mobile()
            ? 'calc(env(safe-area-inset-top, 0px) + 54px)'
            : 'calc(var(--nt98-titlebar-h, 28px) + var(--nt98-menubar-h, 24px) + 8px)',
          right: mobile() ? 'calc(env(safe-area-inset-right, 0px) + 10px)' : '10px',
          left: mobile() ? 'calc(env(safe-area-inset-left, 0px) + 10px)' : undefined,
          'z-index': 'var(--nt98-z-toast, 430)',
          display: 'flex',
          'flex-direction': 'column',
          gap: '6px',
          'max-width': mobile()
            ? 'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 20px)'
            : 'min(340px, calc(100vw - 20px))',
          'pointer-events': 'none',
        }}
      >
        <For each={inAppToasts()}>
          {(toast) => (
            <div
              role="status"
              aria-live="polite"
              class="win98-window-frame"
              style={{
                padding: mobile() ? '8px 10px' : '6px 8px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
                'pointer-events': 'auto',
                'border-left': '3px solid var(--nt98-status-accent)',
                'background-color': 'var(--nt98-ui-panel)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                }}
              >
                <strong
                  style={{
                    'font-size': mobile() ? '13px' : '11px',
                    color: 'var(--nt98-ui-text-bright)',
                    display: 'inline-flex',
                    'align-items': 'center',
                    gap: '5px',
                  }}
                >
                  <Nt98Icon
                    name={
                      toast.kind === 'friend_request' || toast.kind === 'friend_accepted'
                        ? 'user-plus'
                        : 'bell'
                    }
                  />
                  <span>{toast.title}</span>
                </strong>
                <button
                  type="button"
                  class={`win98-btn ${mobile() ? '' : 'nt98-tile-btn'}`}
                  style={
                    mobile()
                      ? {
                          'min-width': 'var(--nt98-mobile-touch-min, 48px)',
                          'min-height': 'var(--nt98-mobile-touch-min, 48px)',
                        }
                      : undefined
                  }
                  aria-label="Dismiss notification"
                  onClick={() => dismissInAppToast(toast.id)}
                >
                  <Nt98Icon name="x" />
                </button>
              </div>
              <div
                style={{
                  'font-size': mobile() ? '13px' : '11px',
                  color: 'var(--nt98-ui-text)',
                  'word-break': 'break-word',
                }}
              >
                {toast.body}
              </div>
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'flex-end',
                  gap: mobile() ? 'var(--nt98-mobile-touch-gap, 8px)' : '4px',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn win98-btn-primary ${mobile() ? '' : 'nt98-tile-btn'}`}
                  style={
                    mobile()
                      ? {
                          'min-width': 'var(--nt98-mobile-touch-min, 48px)',
                          'min-height': 'var(--nt98-mobile-touch-min, 48px)',
                          padding: '0 12px',
                        }
                      : undefined
                  }
                  onClick={() => handleOpenToast(toast)}
                >
                  {toast.kind === 'friend_request' ? 'Review Request' : 'Open'}
                </button>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
};
