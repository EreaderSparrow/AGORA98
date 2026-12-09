/* ==========================================================================
   AGORA98 / NT98 — Granular Timed Notification Mute Menu & In-App Toasts
   - Supports linked Friend <-> DM mute (`scope="peer"` & `dm:*` share `peer:<handle>`),
     Server-wide mute (`scope="server"`), and Per-Channel mute (`scope="channel"`).
   - Timed presets: 15m, 1h, 4h, 8h, 24h, Until I turn it back on, and Unmute.
   - Strict 0px Win98 bevel geometry & monochrome Nt98Icon SVGs.
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import {
  MUTE_PRESET_OPTIONS,
  channelNotificationMuteLabel,
  dismissInAppToast,
  inAppToasts,
  isChannelNotificationMuted,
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

export const NotificationMuteButton: Component<NotificationMuteButtonProps> = (props) => {
  let rootRef: HTMLDivElement | undefined;
  const [open, setOpen] = createSignal(false);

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
    setOpen(false);
  };

  onMount(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      if (!open()) return;
      const t = e.target as Node | null;
      if (rootRef && t && !rootRef.contains(t)) {
        setOpen(false);
      }
    };
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open()) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onDocKeyDown);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onDocKeyDown);
    });
  });

  const tipLabel = () => props.targetLabel || props.targetId;

  return (
    <div
      ref={rootRef}
      class="nt98-mute-menu-wrap"
      style={{ position: 'relative', display: 'inline-flex', 'flex-shrink': 0 }}
    >
      <button
        type="button"
        class={`win98-btn ${props.compact ? 'nt98-tile-btn' : ''} ${
          isMuted() ? 'win98-btn-amber is-active' : ''
        }`}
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
        data-tip-title={isMuted() ? `${tipLabel()} — ${muteStatusText()}` : `Notification Mute`}
        data-tip={
          isMuted()
            ? `Notifications are currently muted (${muteStatusText()}). Click to unmute or change duration.`
            : `Silence message and call notifications for ${tipLabel()} (15m, 1h, 4h, 8h, 24h, or until turned back on).`
        }
      >
        <Nt98Icon name={isMuted() ? 'bell-off' : 'bell'} />
        <Show when={!props.compact}>
          <span>{isMuted() ? muteStatusText() || 'Muted' : 'Alerts'}</span>
        </Show>
      </button>

      <Show when={open()}>
        <div
          role="menu"
          aria-label={`Notification options for ${tipLabel()}`}
          class="nt98-mute-popover win98-window-frame"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            top: 'calc(100% + 3px)',
            ...(props.align === 'left' ? { left: '0' } : { right: '0' }),
            'z-index': 'var(--nt98-z-dropdown, 220)',
            'min-width': '196px',
            padding: '4px',
            display: 'flex',
            'flex-direction': 'column',
            gap: '2px',
          }}
        >
          <div
            style={{
              padding: '3px 6px',
              'font-size': '10px',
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
              style={{ 'justify-content': 'flex-start', width: '100%', 'font-size': '11px' }}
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
                style={{ 'justify-content': 'flex-start', width: '100%', 'font-size': '11px' }}
                onClick={() => applyPreset(opt.id)}
              >
                <Nt98Icon name="bell-off" />
                <span>{opt.label}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

export const InAppNotificationToasts: Component = () => {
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
        role="region"
        aria-label="Notifications"
        style={{
          position: 'fixed',
          top: '36px',
          right: '10px',
          'z-index': '240',
          display: 'flex',
          'flex-direction': 'column',
          gap: '6px',
          'max-width': 'min(340px, calc(100vw - 20px))',
          'pointer-events': 'none',
        }}
      >
        <For each={inAppToasts()}>
          {(toast) => (
            <div
              class="win98-window-frame"
              style={{
                padding: '6px 8px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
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
                  gap: '6px',
                }}
              >
                <strong
                  style={{
                    'font-size': '11px',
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
                  class="win98-btn nt98-tile-btn"
                  aria-label="Dismiss notification"
                  onClick={() => dismissInAppToast(toast.id)}
                >
                  ×
                </button>
              </div>
              <div
                style={{
                  'font-size': '11px',
                  color: 'var(--nt98-ui-text)',
                  'word-break': 'break-word',
                }}
              >
                {toast.body}
              </div>
              <div style={{ display: 'flex', 'justify-content': 'flex-end', gap: '4px' }}>
                <button
                  type="button"
                  class="win98-btn win98-btn-primary nt98-tile-btn"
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
