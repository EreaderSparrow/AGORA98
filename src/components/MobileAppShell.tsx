/* ==========================================================================
   AGORA98 / NT98 — Unified 3-Tab Native-Grade Android Mobile App Shell
   - Unified 3-Tab Bottom Navigation: Messages | Servers | You
   - Contextual Expandable Call Stage Sheet + Persistent 48px Mini-Call Bar
   - 100% native single-column mobile ergonomics (Android runtime)
   - 48px+ thumb targets, 16px inputs (no WebView auto-zoom), safe-area insets
   - Strict sharp 0px Win98 Pitch-Black geometry + dynamic theme presets & UI scale
   - Inline <svg><circle/></svg> for status dots (strict sharp 0px square geometry)
   - Single accent `✓` read receipt WITHOUT duplicate right-hand timestamp
   ========================================================================== */

import {
  type Component,
  For,
  type JSX,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from 'solid-js';
import {
  acceptFriendRequest,
  acceptedFriendsList,
  acceptIncomingCall,
  activeChannel,
  activeChannelMessages,
  activeDmId,
  activeServer,
  activeServerId,
  activeServerRelaySlotStatus,
  addFriendByInviteOrHandle,
  androidAudioRoute,
  availableCameras,
  callActive,
  callFriend,
  callSession,
  closeDm,
  closeGettingStartedModal,
  closeSettingsModal,
  combinedLiveStreams,
  commitFlightGhost,
  commitLocalMessage,
  connectedVoiceRoomId,
  createTextChannel,
  createVoiceRoom,
  cryptoModalOpen,
  cycleAndroidAudioRoute,
  declineFriendRequest,
  declineIncomingCall,
  deleteOrLeaveServer,
  deleteTextChannel,
  deleteVoiceRoom,
  deviceState,
  dmThreadsAll,
  ephemeralTransfers,
  flipMobileCamera,
  friendsList,
  getFriendshipStatus,
  gettingStartedModalOpen,
  handleLocalInputUpdate,
  hangUpCall,
  hasAnyServer,
  hasCompletedProfileSetup,
  hoverStatusHint,
  inviteStatusBanner,
  isFriendAccepted,
  knownMembersAcrossServers,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  localDraft,
  localHandle,
  mediaEncryptionMode,
  mobileActiveTab,
  mobileCallSheetExpanded,
  myFriendInviteUri,
  notifyMessageViewportIntersected,
  offlineServerMembers,
  onlineServerMembers,
  openFriendDm,
  openGettingStartedModal,
  openSettingsModal,
  pendingIncomingFriends,
  pendingOutgoingFriends,
  profileSetupModalOpen,
  relayModalOpen,
  relayStatus,
  remoteMediaStreams,
  remoteScreenPeers,
  remoteVoicePeers,
  removeFriend,
  saveUserProfile,
  screenShareModalOpen,
  seedRealLocalFile,
  selectChannel,
  selectServer,
  serverMembersDirectory,
  servers,
  setCryptoModalOpen,
  setInviteStatusBanner,
  setMobileActiveTab,
  setMobileCallSheetExpanded,
  setProfileSetupModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  setUiScale,
  settingsModalOpen,
  socialRelaySlotStatus,
  startLiveUncappedScreenShare,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleVoiceRoom,
  uiScale,
  updateCheckState,
  updateUserPrefs,
  userPrefs,
  userProfile,
  voiceRoomOccupants,
  webrtcCallTelemetry,
} from '../state/consoleStore';
import {
  APP_VERSION,
  type AccentIntensity,
  type AudioOutputRouteId,
  type ConsoleHistoricMessage,
  type MobileTabId,
  type ThemePresetId,
  type UserPresenceStatus,
  type WebRtcPeerMediaMetrics,
} from '../types/nt98';
import { EphemeralTransferWidget } from './EphemeralTransferWidget';
import { LivePreviewDeck } from './LivePreviewDeck';
import { MediaStreamVideo } from './MediaStreamVideo';
import { NotificationMuteButton } from './NotificationMuteMenu';
import { Nt98Icon, type Nt98IconName } from './Nt98Icons';
import { P2pFileHubPanel } from './P2pFileHubPanel';
import { PeerAudioPopoverHost } from './LiveVoiceScreenDeck';
import {
  closePeerAudioMenu,
  getPeerAudioPref,
  openPeerAudioMenu,
  peerAudioMenu,
} from './stageLayoutHelper';
import { isDocumentHidden, isEcoModeActive } from './ecoModeHelper';
import { createViewportReceiptObserver } from './viewportReceiptHelper';

/** True when the WebView supports dynamic viewport units (Android WebView >= 108); falls back to vh/vw on older engines. */
const SUPPORTS_DVH =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('height', '100dvh')
    : false;

type ApkUpdatePhase =
  | 'starting'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'permission_required'
  | 'done'
  | 'error';

interface ApkUpdateProgressDetail {
  phase: ApkUpdatePhase;
  receivedBytes?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  percent?: number;
  message?: string;
  error?: string | null;
}

const TOUCH_MIN = 'var(--nt98-mobile-touch-min, 48px)';
const TOUCH_GAP = 'var(--nt98-mobile-touch-gap, 8px)';

const TOUCH_TARGET_STYLE: JSX.CSSProperties = {
  'min-width': TOUCH_MIN,
  'min-height': TOUCH_MIN,
};

const SAFE_AREA_ALL_PADDING: JSX.CSSProperties = {
  'padding-top': 'env(safe-area-inset-top, 0px)',
  'padding-right': 'env(safe-area-inset-right, 0px)',
  'padding-bottom': 'env(safe-area-inset-bottom, 0px)',
  'padding-left': 'env(safe-area-inset-left, 0px)',
};

const APK_PROGRESS_SEGMENTS: ReadonlyArray<number> = Array.from({ length: 20 }, (_, i) => i);

interface Nt98AndroidNativeBridge {
  setCallActive?: (active: boolean, title: string) => void;
  listAudioRoutes?: () => string;
  setAudioRoute?: (route: string) => string;
  installPendingApk?: () => boolean;
}

function getAndroidBridge(): Nt98AndroidNativeBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { __NT98_ANDROID__?: Nt98AndroidNativeBridge }).__NT98_ANDROID__;
}

const DEFAULT_DESKTOP_HOVER_HINT = 'Hover any control for a quick plain-English explanation.';

const PRESENCE_OPTIONS: ReadonlyArray<{ id: UserPresenceStatus; label: string; color: string }> = [
  { id: 'online', label: 'Online', color: 'var(--nt98-status-accent, #00ff66)' },
  { id: 'idle', label: 'Idle', color: 'var(--nt98-status-warn, #ffb000)' },
  { id: 'dnd', label: 'DND', color: 'var(--nt98-status-danger, #e05252)' },
  { id: 'invisible', label: 'Invisible', color: 'var(--nt98-ui-dim, #787878)' },
] as const;

const MOBILE_THEME_PRESETS: ReadonlyArray<{ id: ThemePresetId; label: string }> = [
  { id: 'balanced', label: 'Balanced Green' },
  { id: 'amber', label: 'Amber CRT' },
  { id: 'cyan', label: 'Muted Cyan' },
  { id: 'monochrome', label: 'Monochrome' },
] as const;

const MOBILE_ACCENT_OPTIONS: ReadonlyArray<{ id: AccentIntensity; label: string }> = [
  { id: 'subtle', label: 'Subtle' },
  { id: 'classic', label: 'Classic' },
  { id: 'off', label: 'Off' },
] as const;

const SCALE_PRESETS = [0.8, 1.0, 1.25, 1.5] as const;

function scaledPx(px: number): string {
  return `calc(${px}px * var(--nt98-ui-scale, 1))`;
}

/** Clamped chrome scale so fixed multi-column mobile bars never clip at 150% UI scale on 360px phones */
function scaledChromePx(px: number): string {
  return `calc(${px}px * min(var(--nt98-ui-scale, 1), 1.15))`;
}

function isEditableTextControl(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'color'].includes(
      type,
    );
  }
  return Boolean((el as HTMLElement).isContentEditable);
}

function presenceColor(online: boolean, status?: UserPresenceStatus): string {
  if (!online || status === 'invisible') return 'var(--nt98-ui-dim, #787878)';
  if (status === 'idle') return 'var(--nt98-status-warn, #ffb000)';
  if (status === 'dnd') return 'var(--nt98-status-danger, #e05252)';
  return 'var(--nt98-status-accent, #00ff66)';
}

function initialsOf(name: string): string {
  const clean = (name || 'OP').trim().replace(/^@+/, '');
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase() || 'OP';
}

function audioRouteLabel(route: AudioOutputRouteId): string {
  if (route === 'earpiece') return 'Earpiece';
  if (route === 'bluetooth') return 'BT Audio';
  return 'Speaker';
}

function audioRouteCompactLabel(route: AudioOutputRouteId): string {
  if (route === 'earpiece') return 'Earpiece';
  if (route === 'bluetooth') return 'BT';
  return 'Speaker';
}

function canCaptureDisplayMedia(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  );
}

async function copyMobileText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/** Inline SVG circular dot for sharp 0px square geometry */
const PresenceDot: Component<{ color: string; size?: number }> = (props) => {
  const sz = () => props.size ?? 10;
  return (
    <svg
      viewBox="0 0 10 10"
      width={sz()}
      height={sz()}
      style={{ 'flex-shrink': '0', display: 'inline-block', 'vertical-align': 'middle' }}
      aria-hidden="true"
    >
      <circle
        cx="5"
        cy="5"
        r="4.5"
        fill={props.color}
        style={{ fill: props.color }}
        stroke="#000000"
        stroke-width="0.8"
      />
    </svg>
  );
};

/* ==========================================================================
   Shared Mobile Chat Log + Inline P2P Transfers + Live Preview + 16px Composer
   (Used for both Full-Screen Mobile DM Chat and Full-Screen Channel Chat)
   ========================================================================== */
const MOBILE_CHAT_DOM_WINDOW_STEP = 80;

const MobileChatStream: Component<{
  placeholder: string;
  compactKeyboard?: boolean;
  disabled?: boolean;
}> = (props) => {
  let scrollRef: HTMLDivElement | undefined;
  let composerInputRef: HTMLInputElement | undefined;
  let fileInputRef: HTMLInputElement | undefined;
  const [openReceiptId, setOpenReceiptId] = createSignal<string | null>(null);
  const [visibleWindowCount, setVisibleWindowCount] = createSignal<number>(
    MOBILE_CHAT_DOM_WINDOW_STEP,
  );
  let lastOlderExpandMs = 0;

  const hiddenOlderCount = createMemo(() =>
    Math.max(0, activeChannelMessages().length - visibleWindowCount()),
  );
  const visibleChannelMessages = createMemo(() => {
    const all = activeChannelMessages();
    const cap = visibleWindowCount();
    return all.length > cap ? all.slice(all.length - cap) : all;
  });

  const loadOlderMessages = () => {
    if (hiddenOlderCount() <= 0) return;
    const el = scrollRef;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;
    stickToBottom = false;
    setVisibleWindowCount((n) => n + MOBILE_CHAT_DOM_WINDOW_STEP);
    if (el) {
      queueMicrotask(() => {
        const delta = el.scrollHeight - prevScrollHeight;
        if (delta > 0) {
          el.scrollTop = prevScrollTop + delta;
        }
        receiptObserver.reobserveAll();
      });
    }
  };

  const receiptObserver = createViewportReceiptObserver((ch, id, ratioBp) => {
    void notifyMessageViewportIntersected(ch, id, false, ratioBp);
  }, 0.85);

  const observeRow = (el: HTMLDivElement, msg: ConsoleHistoricMessage) => {
    receiptObserver.observeRow(el, msg.channelId, msg.id);
  };

  onMount(() => {
    receiptObserver.attach(scrollRef);
    onCleanup(() => {
      receiptObserver.disconnect();
    });
  });

  let stickToBottom = true;
  let lastMobileChId = '';
  createEffect(() => {
    const chId = activeChannel().id;
    const count = activeChannelMessages().length;
    const txCount = ephemeralTransfers().length;
    const kb = Boolean(props.compactKeyboard);
    if (chId !== lastMobileChId) {
      lastMobileChId = chId;
      stickToBottom = true;
      setVisibleWindowCount(MOBILE_CHAT_DOM_WINDOW_STEP);
    }
    if ((count >= 0 || txCount >= 0 || kb) && scrollRef) {
      const shouldScroll = stickToBottom || kb;
      queueMicrotask(() => {
        if (scrollRef && shouldScroll) scrollRef.scrollTop = scrollRef.scrollHeight;
        receiptObserver.reobserveAll();
      });
    }
  });

  return (
    <div
      style={{
        display: 'flex',
        'flex-direction': 'column',
        flex: '1',
        'min-height': '0',
        'overflow-x': 'hidden',
        position: 'relative',
        'background-color': 'var(--nt98-bg-abyss, #000000)',
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (props.disabled) {
            e.currentTarget.value = '';
            return;
          }
          const f = e.currentTarget.files?.[0];
          if (f) void seedRealLocalFile(f);
          e.currentTarget.value = '';
        }}
      />

      {/* Scrollable Historic Console Log + Inline Ephemeral P2P Transfers */}
      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 72;
          if (el.scrollTop <= 24 && hiddenOlderCount() > 0) {
            const now = Date.now();
            if (now - lastOlderExpandMs >= 160) {
              lastOlderExpandMs = now;
              loadOlderMessages();
            }
          }
        }}
        onClick={() => {
          if (openReceiptId() !== null) setOpenReceiptId(null);
        }}
        style={{
          flex: '1',
          'min-height': '0',
          'overflow-y': 'auto',
          'overflow-x': 'hidden',
          padding: '10px 10px 6px 10px',
          'background-color': 'var(--nt98-bg-abyss, #000000)',
          'font-size': 'var(--nt98-chat-font-size, calc(14px * var(--nt98-ui-scale, 1)))',
          'line-height': '1.45',
          'user-select': 'text',
        }}
      >
        <Show
          when={activeChannelMessages().length > 0}
          fallback={
            <Show when={ephemeralTransfers().length === 0}>
              <div
                style={{
                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                  'font-size': scaledPx(13),
                  padding: '12px 4px',
                }}
              >
                End-to-end encrypted channel ready. Messages and live keystrokes stay strictly
                encrypted on your device.
              </div>
            </Show>
          }
        >
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: TOUCH_GAP }}>
            <Show when={hiddenOlderCount() > 0}>
              <div class="nt98-load-older-bar">
                <button
                  type="button"
                  class="win98-btn nt98-load-older-btn"
                  data-testid="nt98-load-older-messages"
                  style={{ 'min-height': TOUCH_MIN, width: '100%', 'font-size': scaledPx(12) }}
                  onClick={loadOlderMessages}
                >
                  ▲ Load older messages ({hiddenOlderCount()} hidden)
                </button>
              </div>
            </Show>

            <For each={visibleChannelMessages()}>
              {(msg, idx) => (
                <div
                  ref={(el) => observeRow(el, msg)}
                  class={
                    msg.justCommittedUpward
                      ? 'nt98-msg-row nt98-log-entry is-committing-upward'
                      : 'nt98-msg-row nt98-log-entry'
                  }
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: TOUCH_GAP,
                    padding: '4px 4px',
                    'border-bottom': '1px solid var(--nt98-ui-panel, #0d0d0d)',
                    'background-color': msg.justCommittedUpward
                      ? 'var(--nt98-status-accent-bg, #041d0e)'
                      : 'transparent',
                    'word-break': 'break-word',
                  }}
                >
                  <div style={{ flex: '1', 'min-width': '0' }}>
                    <span
                      style={{
                        color: 'var(--nt98-ui-muted, #8a8a8a)',
                        'font-size': scaledPx(12),
                        'margin-right': '5px',
                      }}
                    >
                      [{msg.timestampHms}]
                    </span>
                    <span
                      style={{
                        color: msg.isSelf
                          ? 'var(--nt98-status-accent, #00ff66)'
                          : 'var(--nt98-ui-text, #dedede)',
                        'font-weight': '700',
                        'margin-right': '6px',
                      }}
                    >
                      &lt;@{msg.senderHandle}&gt;
                    </span>
                    <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>{msg.body}</span>
                  </div>

                  {/* Strictly single accent `✓` (48x48px touch target) WITHOUT duplicate right-hand timestamp */}
                  <div style={{ position: 'relative', 'flex-shrink': '0' }}>
                    <Show when={msg.firstSeenHms}>
                      <button
                        type="button"
                        class="nt98-single-check"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--nt98-status-accent, #00ff66)',
                          'font-weight': '700',
                          'font-size': scaledPx(14),
                          padding: '0 6px',
                          margin: '0',
                          display: 'inline-flex',
                          'align-items': 'center',
                          'justify-content': 'center',
                          cursor: 'pointer',
                        }}
                        title={
                          msg.seenByMembers.length > 0
                            ? `Seen by ${msg.seenByMembers.map((m) => `@${m.reader_handle} (${m.formatted_hms})`).join(', ')}`
                            : `Seen at ${msg.firstSeenHms}`
                        }
                        aria-label="Seen receipt"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenReceiptId((prev) => (prev === msg.id ? null : msg.id));
                        }}
                      >
                        <span aria-hidden="true">✓</span>
                      </button>

                      <Show when={openReceiptId() === msg.id}>
                        <div
                          class="nt98-receipt-tooltip"
                          role="tooltip"
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            position: 'absolute',
                            right: '0',
                            ...(idx() < 2
                              ? { top: '100%', bottom: 'auto' }
                              : { bottom: '100%', top: 'auto' }),
                            'z-index': '40',
                            'min-width': '180px',
                            'max-width': 'min(280px, calc(100vw - 28px))',
                            padding: '6px 8px',
                            'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            border: '1px solid var(--nt98-status-accent, #00ff66)',
                            'font-size': scaledPx(11),
                            'word-break': 'break-word',
                            display: 'block',
                          }}
                        >
                          <div
                            style={{
                              color: 'var(--nt98-status-accent, #00ff66)',
                              'font-weight': '700',
                              'margin-bottom': '4px',
                            }}
                          >
                            Seen On Screen (E2EE)
                          </div>
                          <Show
                            when={msg.seenByMembers.length > 0}
                            fallback={
                              <div style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                                Seen at {msg.firstSeenHms}
                              </div>
                            }
                          >
                            <For each={msg.seenByMembers}>
                              {(entry) => (
                                <div
                                  style={{
                                    display: 'flex',
                                    'justify-content': 'space-between',
                                    gap: '8px',
                                    color: 'var(--nt98-ui-text, #dedede)',
                                  }}
                                >
                                  <span style={{ color: 'var(--nt98-status-accent, #00ff66)' }}>
                                    ✓ @{entry.reader_handle}
                                  </span>
                                  <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                                    {entry.formatted_hms}
                                  </span>
                                </div>
                              )}
                            </For>
                          </Show>
                        </div>
                      </Show>
                    </Show>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>

        {/* Inline Live Ephemeral Zero-Cache P2P Transfer Cards (Auto-Vanish at 100% or Abort) */}
        <Show when={ephemeralTransfers().length > 0}>
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: TOUCH_GAP,
              'margin-top': '8px',
              'max-width': '100%',
              'overflow-x': 'hidden',
              'word-break': 'break-word',
            }}
          >
            <For each={ephemeralTransfers()}>
              {(xfer) => <EphemeralTransferWidget transfer={xfer} />}
            </For>
          </div>
        </Show>
      </div>

      {/* Upward Commit Flight Ghost */}
      <Show when={commitFlightGhost()}>
        {(ghost) => (
          <div
            class="nt98-commit-flight-ghost"
            style={{ bottom: props.compactKeyboard ? '94px' : '108px' }}
            aria-hidden="true"
          >
            @{ghost().senderHandle}: {ghost().text}
          </div>
        )}
      </Show>

      {/* Live Keystroke Preview Bar (non-scrolling, dynamic head-truncation & multi-chatter layout) */}
      <div
        aria-label="Live Keystroke Preview"
        style={{
          display: 'flex',
          'flex-direction': 'column',
          height: props.compactKeyboard ? '40px' : '58px',
          'min-height': props.compactKeyboard ? '36px' : '52px',
          'max-height': props.compactKeyboard ? '44px' : '96px',
          overflow: 'hidden',
          'background-color': 'var(--nt98-ui-bg, #050505)',
          'border-top': '1px solid var(--nt98-status-accent-dim, #0b5e2d)',
          'border-bottom': '1px solid var(--nt98-ui-bevel-mid, #222222)',
          'flex-shrink': '0',
        }}
      >
        <LivePreviewDeck streams={combinedLiveStreams()} compact />
      </div>

      {/* Thumb-Friendly 16px Message Composer + [Paperclip] Encrypted File Attach */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (props.disabled) return;
          const keepFocus =
            Boolean(props.compactKeyboard) ||
            (typeof document !== 'undefined' && document.activeElement === composerInputRef);
          void commitLocalMessage();
          if (keepFocus) {
            composerInputRef?.focus({ preventScroll: true });
          }
        }}
        style={{
          display: 'flex',
          'align-items': 'stretch',
          gap: TOUCH_GAP,
          padding: '8px',
          'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
          'flex-shrink': '0',
        }}
      >
        <button
          type="button"
          class="win98-btn"
          disabled={props.disabled}
          aria-label="Send Encrypted File"
          title="Send Encrypted File (Zero-Cache P2P)"
          onClick={() => {
            if (props.disabled) return;
            fileInputRef?.click();
          }}
          style={{
            ...TOUCH_TARGET_STYLE,
            padding: '0 10px',
            'flex-shrink': '0',
          }}
        >
          <Nt98Icon name="paperclip" size={16} />
        </button>

        <input
          ref={composerInputRef}
          type="text"
          class="win98-inset"
          disabled={props.disabled}
          value={localDraft()}
          onInput={(e) => {
            if (props.disabled) return;
            const el = e.currentTarget;
            void handleLocalInputUpdate(el.value, el.selectionStart ?? el.value.length);
          }}
          placeholder={props.placeholder}
          autocomplete="off"
          spellcheck={false}
          aria-label="Encrypted message input"
          style={{
            flex: '1',
            'min-width': TOUCH_MIN,
            'min-height': '48px',
            padding: '8px 10px',
            'font-size': '16px',
            color: 'var(--nt98-ui-text-bright, #f2f2f2)',
            'background-color': 'var(--nt98-ui-bg, #000000)',
            border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
          }}
        />
        <button
          type="submit"
          class="win98-btn win98-btn-green"
          disabled={props.disabled}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          style={{
            'min-height': TOUCH_MIN,
            'min-width': '68px',
            padding: '0 12px',
            'font-size': scaledPx(15),
            'font-weight': '700',
            'flex-shrink': '0',
          }}
        >
          Send
        </button>
      </form>
    </div>
  );
};

interface MobileVideoCard {
  id: string;
  kind: 'camera' | 'screen';
  label: string;
  stream?: MediaStream;
  thumbUrl?: string;
  mirror?: boolean;
}

interface MobileCallParticipant {
  handle: string;
  displayName: string;
  avatarColor: string;
  speaking: boolean;
  micMuted: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  statusNote: string;
}

/* ==========================================================================
   Main Exported MobileAppShell Component
   ========================================================================== */
export const MobileAppShell: Component = () => {
  let shellRef: HTMLDivElement | undefined;

  // Viewport width tracking (< 400px compacts Mini-Call Bar audio route to icon-only)
  const [shellWidth, setShellWidth] = createSignal<number>(
    typeof window !== 'undefined' ? window.innerWidth : 412,
  );
  const isNarrowUnder400 = createMemo(() => shellWidth() < 400);

  // Android OTA APK update progress ('nt98:apk-update-progress')
  const [apkUpdateProgress, setApkUpdateProgress] = createSignal<ApkUpdateProgressDetail | null>(
    null,
  );
  const apkProgressPct = createMemo<number>(() => {
    const p = apkUpdateProgress();
    if (!p) return 0;
    if (
      p.phase === 'verifying' ||
      p.phase === 'ready' ||
      p.phase === 'installing' ||
      p.phase === 'permission_required' ||
      p.phase === 'done'
    ) {
      return 100;
    }
    if (p.phase === 'starting') return 0;
    const receivedBytes = p.receivedBytes ?? p.bytesDownloaded;
    const totalBytes = typeof p.totalBytes === 'number' ? p.totalBytes : 0;
    if (totalBytes > 0 && typeof receivedBytes === 'number' && Number.isFinite(receivedBytes)) {
      return Math.max(0, Math.min(100, Math.round((receivedBytes / totalBytes) * 100)));
    }
    if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
      return Math.max(0, Math.min(100, Math.round(p.percent)));
    }
    return 0;
  });
  const apkFilledBlocks = createMemo<number>(() => {
    const p = apkUpdateProgress();
    if (!p) return 0;
    if (
      p.phase === 'verifying' ||
      p.phase === 'ready' ||
      p.phase === 'installing' ||
      p.phase === 'permission_required' ||
      p.phase === 'done'
    ) {
      return 20;
    }
    return Math.max(0, Math.min(20, Math.round((apkProgressPct() / 100) * 20)));
  });
  const apkPhaseText = createMemo<string>(() => {
    const p = apkUpdateProgress();
    if (!p) return '';
    const message = (p.error || p.message || '').trim();
    const pct = apkProgressPct();
    switch (p.phase) {
      case 'starting':
        return message || 'Starting verified APK download...';
      case 'downloading':
        return message || `Downloading APK... ${pct}%`;
      case 'verifying':
        return message || 'SHA-256 verifying...';
      case 'ready':
        return message || 'Verified APK ready to install (100%)';
      case 'permission_required':
        return message || 'Allow "Install unknown apps", then tap Install';
      case 'installing':
        return message || 'Launching Android PackageInstaller...';
      case 'done':
        return message || 'Verified APK handed to Android installer (100%)';
      case 'error':
        return message || 'Update error — verification or download failed';
    }
  });

  // Soft-keyboard detection (input focus + visualViewport shrink > 130px + native nt98:android-ime)
  const [inputFocused, setInputFocused] = createSignal(false);
  const [viewportKeyboardOpen, setViewportKeyboardOpen] = createSignal(false);
  const [androidImeOpen, setAndroidImeOpen] = createSignal(false);
  const [pttHolding, setPttHolding] = createSignal(false);
  let pttMutedBeforeHold = false;
  const keyboardOpen = createMemo(
    () => inputFocused() || viewportKeyboardOpen() || androidImeOpen(),
  );

  // Unified Tab 1 (`Messages`) segmented state: 'chats' (default) | 'friends' | 'add'
  const [messagesSubTab, setMessagesSubTab] = createSignal<'chats' | 'friends' | 'add'>('chats');
  const [dmChatOpen, setDmChatOpen] = createSignal(false);

  // Friends sub-view state: defaults to 'all' so newly added offline friends & requests are immediately visible
  const [friendsFilter, setFriendsFilter] = createSignal<'all' | 'online' | 'pending'>('all');
  const [confirmRemoveFriendHandle, setConfirmRemoveFriendHandle] = createSignal<string | null>(
    null,
  );
  const [friendInput, setFriendInput] = createSignal('');
  const [friendFeedback, setFriendFeedback] = createSignal<{ ok: boolean; text: string } | null>(
    null,
  );
  const [copiedFriendUri, setCopiedFriendUri] = createSignal(false);

  // Tab 2 (`Servers`) drill-down & inline CRUD state
  const [serverChatOpen, setServerChatOpen] = createSignal(false);
  const [createServerItemKind, setCreateServerItemKind] = createSignal<'text' | 'voice' | null>(
    null,
  );
  const [createItemName, setCreateItemName] = createSignal('');
  const [createItemTopic, setCreateItemTopic] = createSignal('');
  const [confirmDeleteItemId, setConfirmDeleteItemId] = createSignal<string | null>(null);
  const [confirmLeaveServer, setConfirmLeaveServer] = createSignal(false);

  // Full-screen bottom sheets ('members' | 'files' | null)
  const [activeSheet, setActiveSheet] = createSignal<'members' | 'files' | null>(null);

  // Call Stage Sheet video controls + Fullscreen Pinch-to-Zoom / Pan / Landscape Rotate viewer
  const [focusedCardId, setFocusedCardId] = createSignal<string | null>(null);
  const [videoFitByCard, setVideoFitByCard] = createSignal<Record<string, 'contain' | 'cover'>>({});
  const [videoDims, setVideoDims] = createSignal<Record<string, { w: number; h: number }>>({});
  const [fullscreenCardId, setFullscreenCardId] = createSignal<string | null>(null);
  const [fsZoom, setFsZoom] = createSignal<number>(1);
  const [fsPan, setFsPan] = createSignal<{ x: number; y: number }>({ x: 0, y: 0 });
  const [fsRotateDeg, setFsRotateDeg] = createSignal<0 | 90 | 270>(0);
  const [fsHudVisible, setFsHudVisible] = createSignal<boolean>(true);

  const openStreamFullscreen = (cardId: string) => {
    setFullscreenCardId(cardId);
    setFsZoom(1);
    setFsPan({ x: 0, y: 0 });
    setFsRotateDeg(0);
    setFsHudVisible(true);
  };

  const closeStreamFullscreen = () => {
    setFullscreenCardId(null);
    setFsZoom(1);
    setFsPan({ x: 0, y: 0 });
    setFsRotateDeg(0);
  };

  let fsPinchStartDist = 0;
  let fsPinchStartZoom = 1;
  let fsPanStartX = 0;
  let fsPanStartY = 0;
  let fsTouchOriginX = 0;
  let fsTouchOriginY = 0;
  let fsTouchMoved = false;
  let fsLastTapAtMs = 0;
  let fsLastTouchAtMs = 0;
  let fsLastPointerType = 'mouse';

  const clampFsZoom = (z: number) => Math.max(1, Math.min(5, Math.round(z * 100) / 100));

  const clampFsPan = (
    x: number,
    y: number,
    zoom: number,
    rotDeg: 0 | 90 | 270 = fsRotateDeg(),
  ): { x: number; y: number } => {
    if (zoom <= 1.02) return { x: 0, y: 0 };
    const rawVw = typeof window !== 'undefined' ? window.innerWidth : 400;
    const rawVh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const rotated = rotDeg === 90 || rotDeg === 270;
    const vw = rotated ? rawVh : rawVw;
    const vh = rotated ? rawVw : rawVh;
    const maxX = Math.max(40, ((zoom - 1) * vw) / 2);
    const maxY = Math.max(40, ((zoom - 1) * vh) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, Math.round(x))),
      y: Math.max(-maxY, Math.min(maxY, Math.round(y))),
    };
  };

  const handleFsTouchStart = (e: TouchEvent) => {
    fsLastTouchAtMs = Date.now();
    fsLastPointerType = 'touch';
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      fsPinchStartDist = Math.max(8, Math.hypot(dx, dy));
      fsPinchStartZoom = fsZoom();
      fsTouchMoved = true;
    } else if (e.touches.length === 1) {
      fsTouchOriginX = e.touches[0].clientX;
      fsTouchOriginY = e.touches[0].clientY;
      fsPanStartX = fsPan().x;
      fsPanStartY = fsPan().y;
      fsTouchMoved = false;
    }
  };

  const handleFsTouchMove = (e: TouchEvent) => {
    fsLastTouchAtMs = Date.now();
    if (e.touches.length === 2 && fsPinchStartDist > 0) {
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.max(8, Math.hypot(dx, dy));
      const nextZoom = clampFsZoom(fsPinchStartZoom * (dist / fsPinchStartDist));
      setFsZoom(nextZoom);
      setFsPan((cur) => clampFsPan(cur.x, cur.y, nextZoom));
      fsTouchMoved = true;
    } else if (e.touches.length === 1 && fsZoom() > 1.02) {
      const dx = e.touches[0].clientX - fsTouchOriginX;
      const dy = e.touches[0].clientY - fsTouchOriginY;
      if (Math.hypot(dx, dy) > 6) {
        fsTouchMoved = true;
      }
      e.preventDefault();
      setFsPan(clampFsPan(fsPanStartX + dx, fsPanStartY + dy, fsZoom()));
    } else if (e.touches.length === 1) {
      const dx = e.touches[0].clientX - fsTouchOriginX;
      const dy = e.touches[0].clientY - fsTouchOriginY;
      if (Math.hypot(dx, dy) > 10) fsTouchMoved = true;
    }
  };

  const handleFsTouchEnd = (e: TouchEvent) => {
    fsLastTouchAtMs = Date.now();
    if (e.touches.length === 0 && e.changedTouches.length === 1 && !fsTouchMoved) {
      const now = Date.now();
      if (now - fsLastTapAtMs < 280) {
        fsLastTapAtMs = 0;
        if (fsZoom() > 1.1) {
          setFsZoom(1);
          setFsPan({ x: 0, y: 0 });
        } else {
          setFsZoom(2.5);
          setFsPan({ x: 0, y: 0 });
        }
      } else {
        fsLastTapAtMs = now;
        setFsHudVisible((v) => !v);
      }
    }
    if (e.touches.length < 2) {
      fsPinchStartDist = 0;
    }
  };

  // Dismissible top mobile status / error toast
  const [mobileToast, setMobileToast] = createSignal<{
    tone: 'err' | 'warn' | 'info';
    text: string;
  } | null>(null);
  let toastDismissTimer: number | undefined;

  const pushMobileToast = (text: string, tone: 'err' | 'warn' | 'info' = 'warn') => {
    const clean = text.trim();
    if (!clean) return;
    if (toastDismissTimer !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(toastDismissTimer);
      toastDismissTimer = undefined;
    }
    setMobileToast({ tone, text: clean });
    if (typeof window !== 'undefined') {
      toastDismissTimer = window.setTimeout(
        () => {
          toastDismissTimer = undefined;
          setMobileToast((cur) => (cur?.text === clean ? null : cur));
        },
        tone === 'err' ? 8000 : 6000,
      );
    }
  };

  const dismissMobileToast = () => {
    if (toastDismissTimer !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(toastDismissTimer);
      toastDismissTimer = undefined;
    }
    setMobileToast(null);
  };

  // Watch hoverStatusHint() updates for permission denials, device errors, or status notices
  let lastSeenHoverHint = hoverStatusHint();
  createEffect(() => {
    const hint = hoverStatusHint();
    if (!hint || hint === lastSeenHoverHint) return;
    lastSeenHoverHint = hint;
    if (hint === DEFAULT_DESKTOP_HOVER_HINT) return;
    const isErr =
      /unavailable|denied|permission|failed|error|cannot|invalid|blocked|missing|rejected|not supported/i.test(
        hint,
      );
    const isWarn = /create a server|create or join|requires|offline|timeout|declined|busy/i.test(
      hint,
    );
    if (isErr || isWarn) {
      pushMobileToast(hint, isErr ? 'err' : 'warn');
    }
  });

  // Surface invite / server status errors in the mobile toast so invite errors never fail silently
  createEffect(() => {
    const banner = inviteStatusBanner();
    if (!banner) return;
    if (banner.kind === 'err') {
      pushMobileToast(banner.text, 'err');
      setInviteStatusBanner(null);
    }
  });

  // Normalize any stale tab id to the unified 3-tab contract ('messages' | 'servers' | 'you')
  createEffect(() => {
    const tab = mobileActiveTab();
    if (tab !== 'messages' && tab !== 'servers' && tab !== 'you') {
      setMobileActiveTab('messages');
    }
  });

  // Keep dmChatOpen cleanly reset if activeDmId is cleared externally
  createEffect(() => {
    if (!activeDmId() && dmChatOpen()) {
      setDmChatOpen(false);
    }
  });

  // Clear stale activeDmId whenever viewing the Servers tab so activeChannel() never leaks a DM
  createEffect(() => {
    if (mobileActiveTab() === 'servers' && activeDmId()) {
      closeDm();
    }
  });

  // Reset server drill-down & server CRUD confirmations when server changes or all servers are left
  createEffect(() => {
    activeServerId();
    setConfirmLeaveServer(false);
    setConfirmDeleteItemId(null);
    setCreateServerItemKind(null);
    if (!hasAnyServer() && serverChatOpen()) {
      setServerChatOpen(false);
    }
  });

  // Call state memos
  const hasLocalStandaloneMedia = createMemo(
    () => !callActive() && (Boolean(localCameraStream()) || liveScreenStats().active),
  );

  const callSheetEligible = createMemo(
    () =>
      callActive() ||
      callSession().phase !== 'idle' ||
      Boolean(localCameraStream()) ||
      liveScreenStats().active,
  );

  const showMiniCallBar = createMemo(() => {
    if (
      mobileCallSheetExpanded() ||
      (keyboardOpen() &&
        (androidImeOpen() ||
          (typeof window !== 'undefined' && window.innerHeight < 520)))
    ) {
      return false;
    }
    return (
      callActive() ||
      callSession().phase === 'outgoing_ringing' ||
      Boolean(localCameraStream()) ||
      liveScreenStats().active
    );
  });

  const showCallStageSheet = createMemo(
    () => mobileCallSheetExpanded() && callSheetEligible(),
  );

  // Close peer audio popover automatically if call stage sheet minimizes or ends
  createEffect(
    on(
      showCallStageSheet,
      (open) => {
        if (!open && peerAudioMenu()) {
          closePeerAudioMenu(false);
        }
      },
      { defer: true },
    ),
  );

  const callTargetLabel = createMemo(() => {
    const sess = callSession();
    if (sess.scope === 'dm-call' && sess.peerHandle) {
      return sess.peerDisplayName
        ? `${sess.peerDisplayName} (@${sess.peerHandle})`
        : `@${sess.peerHandle}`;
    }
    const rid = connectedVoiceRoomId() ?? sess.roomId;
    if (rid && rid.startsWith('dm:')) {
      const peer =
        rid
          .slice(3)
          .split(':')
          .find((p: string) => p && p !== localHandle()) ?? sess.peerHandle;
      if (peer) {
        const friend = friendsList().find((f) => f.handle === peer);
        return friend?.displayName ? `${friend.displayName} (@${peer})` : `@${peer}`;
      }
      return 'Direct Call';
    }
    if (rid) {
      for (const s of servers()) {
        const r = s.voiceRooms.find((vr) => vr.id === rid);
        if (r) return `${r.name} · ${s.shortTag || s.name}`;
      }
      return `#${rid}`;
    }
    if (sess.peerHandle) {
      return `@${sess.peerHandle}`;
    }
    return 'Active Media';
  });

  const miniCallBarLabel = createMemo(() => {
    const sess = callSession();
    if (sess.phase === 'outgoing_ringing' || sess.phase === 'incoming_ringing') {
      const rawPeer = sess.peerHandle?.replace(/^@+/, '').trim();
      return rawPeer ? `Ringing @${rawPeer}…` : `Ringing ${callTargetLabel()}…`;
    }
    if (callActive()) {
      return `In E2EE call — ${callTargetLabel()}`;
    }
    if (liveScreenStats().active && localCameraStream()) {
      return 'Camera live · Sharing screen';
    }
    if (liveScreenStats().active) {
      return 'Sharing screen';
    }
    if (localCameraStream()) {
      return 'Camera live';
    }
    return `In E2EE call — ${callTargetLabel()}`;
  });

  // Keep Android native foreground service & AudioManager communication mode synchronized
  let lastAndroidCallActive: boolean | null = null;
  let lastAndroidCallTitle = '';
  createEffect(() => {
    const active = Boolean(callActive() || callSession().phase === 'outgoing_ringing');
    const title = callTargetLabel();
    if (active === lastAndroidCallActive && (!active || title === lastAndroidCallTitle)) return;
    lastAndroidCallActive = active;
    lastAndroidCallTitle = title;
    try {
      getAndroidBridge()?.setCallActive?.(active, title);
    } catch {
      // Ignore bridge error in browser preview
    }
  });

  // Highest-priority modal check for Android system Back navigation
  const hasDismissibleModalOpen = createMemo<boolean>(() =>
    Boolean(
      cryptoModalOpen() ||
        screenShareModalOpen() ||
        relayModalOpen() ||
        gettingStartedModalOpen() ||
        settingsModalOpen() ||
        (profileSetupModalOpen() && hasCompletedProfileSetup()),
    ),
  );

  const dismissTopModal = (): boolean => {
    if (profileSetupModalOpen() && hasCompletedProfileSetup()) {
      setProfileSetupModalOpen(false);
      return true;
    }
    if (cryptoModalOpen()) {
      setCryptoModalOpen(false);
      return true;
    }
    if (relayModalOpen()) {
      setRelayModalOpen(false);
      return true;
    }
    if (screenShareModalOpen()) {
      setScreenShareModalOpen(false);
      return true;
    }
    if (gettingStartedModalOpen()) {
      closeGettingStartedModal();
      return true;
    }
    if (settingsModalOpen()) {
      closeSettingsModal();
      return true;
    }
    return false;
  };

  // Android System Back Gesture / Hardware Back Button History Synchronization
  const hasMobileBackLayer = createMemo<boolean>(() => {
    if (profileSetupModalOpen()) return true;
    if (peerAudioMenu()) return true;
    if (hasDismissibleModalOpen()) return true;
    if (fullscreenCardId() !== null) return true;
    if (showCallStageSheet()) return true;
    if (activeSheet() !== null) return true;
    if (mobileActiveTab() === 'messages' && dmChatOpen()) return true;
    if (mobileActiveTab() === 'messages' && messagesSubTab() !== 'chats') return true;
    if (mobileActiveTab() === 'servers' && serverChatOpen()) return true;
    if (mobileActiveTab() !== 'messages') return true;
    return false;
  });

  let historyGuardArmed = false;
  let suppressPopCount = 0;

  const syncMobileHistoryGuard = () => {
    if (typeof window === 'undefined' || !window.history) return;
    const shouldArm = hasMobileBackLayer();
    const stateHasLayer = Boolean(
      window.history.state &&
        typeof window.history.state === 'object' &&
        (window.history.state as { nt98MobileLayer?: boolean }).nt98MobileLayer,
    );

    if (shouldArm) {
      if (!historyGuardArmed && !stateHasLayer && suppressPopCount === 0) {
        window.history.pushState({ nt98MobileLayer: true }, '');
        historyGuardArmed = true;
      } else if (stateHasLayer) {
        historyGuardArmed = true;
      }
    } else if (historyGuardArmed || stateHasLayer) {
      historyGuardArmed = false;
      if (stateHasLayer && suppressPopCount === 0) {
        suppressPopCount += 1;
        window.history.back();
      }
    }
  };

  /**
   * Direct Android System Back handler invoked by `MainActivity.kt` (`window.__NT98_HANDLE_ANDROID_BACK__()`).
   * Returns `true` when JS consumed the Back navigation, or `false` at root (`Messages -> Chats` with no modal/sheet/fullscreen)
   * so Android can background active calls or exit cleanly.
   */
  const handleAndroidSystemBack = (): boolean => {
    // 1) Mandatory first-run onboarding cannot be backed out of
    if (profileSetupModalOpen() && !hasCompletedProfileSetup()) {
      syncMobileHistoryGuard();
      return true;
    }
    // 2a) NotificationMuteMenu <Portal> ([data-testid="nt98-mute-popover"]) — close via outside pointerdown without firing window Escape onto underlying modals
    if (
      typeof document !== 'undefined' &&
      document.querySelector('[data-testid="nt98-mute-popover"]')
    ) {
      const outsideTarget = document.body ?? document.documentElement;
      const ev =
        typeof PointerEvent === 'function'
          ? new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
          : new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
      outsideTarget?.dispatchEvent(ev);
      syncMobileHistoryGuard();
      return true;
    }
    // 2b) Per-peer local volume/mute popover (direct signal close without window Escape)
    if (peerAudioMenu()) {
      closePeerAudioMenu(true);
      syncMobileHistoryGuard();
      return true;
    }
    // 3) Top-most dismissible modal
    if (dismissTopModal()) {
      syncMobileHistoryGuard();
      return true;
    }
    // 4) Fullscreen stream viewer
    if (fullscreenCardId() !== null) {
      closeStreamFullscreen();
      syncMobileHistoryGuard();
      return true;
    }
    // 5) Expanded Call Stage Sheet: unfocus video card first, otherwise minimize to Mini-Call Bar (never hangs up!)
    if (showCallStageSheet()) {
      if (focusedCardId() !== null) {
        setFocusedCardId(null);
      } else {
        setMobileCallSheetExpanded(false);
      }
      syncMobileHistoryGuard();
      return true;
    }
    // 6) Full-screen bottom sheet ('members' | 'files')
    if (activeSheet() !== null) {
      setActiveSheet(null);
      syncMobileHistoryGuard();
      return true;
    }
    // 7) Messages tab DM conversation drill-down
    if (mobileActiveTab() === 'messages' && dmChatOpen()) {
      setDmChatOpen(false);
      closeDm();
      syncMobileHistoryGuard();
      return true;
    }
    // 8) Messages tab sub-tab ('friends' | 'add' -> 'chats')
    if (mobileActiveTab() === 'messages' && messagesSubTab() !== 'chats') {
      setMessagesSubTab('chats');
      syncMobileHistoryGuard();
      return true;
    }
    // 9) Servers tab channel chat drill-down
    if (mobileActiveTab() === 'servers' && serverChatOpen()) {
      setServerChatOpen(false);
      syncMobileHistoryGuard();
      return true;
    }
    // 10) Non-root primary tab ('servers' | 'you' -> 'messages')
    if (mobileActiveTab() !== 'messages') {
      setMobileActiveTab('messages');
      syncMobileHistoryGuard();
      return true;
    }
    // 11) At root (Messages -> Chats, no sheet/modal/fullscreen)
    return false;
  };

  createEffect(() => {
    hasMobileBackLayer();
    syncMobileHistoryGuard();
  });

  onMount(() => {
    if (typeof window === 'undefined') return;
    setShellWidth(window.innerWidth);

    const prevAndroidBackHandler = (
      window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }
    ).__NT98_HANDLE_ANDROID_BACK__;
    (
      window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean }
    ).__NT98_HANDLE_ANDROID_BACK__ = handleAndroidSystemBack;

    const onPopState = () => {
      if (suppressPopCount > 0) {
        suppressPopCount -= 1;
        historyGuardArmed = false;
        syncMobileHistoryGuard();
        return;
      }
      historyGuardArmed = false;
      if (!handleAndroidSystemBack()) {
        syncMobileHistoryGuard();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasDismissibleModalOpen() && !peerAudioMenu()) {
        if (fullscreenCardId() !== null) {
          e.preventDefault();
          closeStreamFullscreen();
          syncMobileHistoryGuard();
        } else if (activeSheet() !== null) {
          e.preventDefault();
          setActiveSheet(null);
          syncMobileHistoryGuard();
        } else if (showCallStageSheet()) {
          e.preventDefault();
          if (focusedCardId() !== null) {
            setFocusedCardId(null);
          } else {
            setMobileCallSheetExpanded(false);
          }
          syncMobileHistoryGuard();
        }
      }
    };

    const onApkUpdateProgress = (ev: Event) => {
      const detail = (ev as CustomEvent<ApkUpdateProgressDetail | undefined>).detail;
      if (!detail || typeof detail !== 'object' || !detail.phase) return;
      if (
        detail.phase === 'starting' ||
        detail.phase === 'downloading' ||
        detail.phase === 'verifying' ||
        detail.phase === 'ready' ||
        detail.phase === 'installing' ||
        detail.phase === 'permission_required' ||
        detail.phase === 'done' ||
        detail.phase === 'error'
      ) {
        const receivedBytes = detail.receivedBytes ?? detail.bytesDownloaded;
        const totalBytes = detail.totalBytes;
        const percent = typeof detail.percent === 'number' ? detail.percent : undefined;
        const rawMessage = detail.error || detail.message;
        const message =
          typeof rawMessage === 'string' && rawMessage.trim().length > 0
            ? rawMessage.trim()
            : undefined;
        setApkUpdateProgress({
          phase: detail.phase,
          receivedBytes,
          bytesDownloaded: detail.bytesDownloaded,
          totalBytes,
          percent,
          message,
          error: detail.error,
        });
      }
    };

    // Track visualViewport height drops (> 130px) to detect Android soft keyboard opening/closing,
    // resetting baselineHeight cleanly on portrait <-> landscape rotation.
    const vv = window.visualViewport;
    let lastViewportWidth = window.innerWidth;
    let baselineHeight = Math.max(window.innerHeight || 0, vv?.height ?? 0);
    const orientationTimers: number[] = [];
    const clearOrientationTimers = () => {
      while (orientationTimers.length > 0) {
        const t = orientationTimers.pop();
        if (t !== undefined) window.clearTimeout(t);
      }
    };

    const onViewportResize = () => {
      const curW = window.innerWidth;
      setShellWidth(curW);
      const curH = vv?.height ?? window.innerHeight;
      if (Math.abs(curW - lastViewportWidth) > 40) {
        lastViewportWidth = curW;
        baselineHeight = curH;
        setViewportKeyboardOpen(false);
        return;
      }
      if (!inputFocused() && curH > baselineHeight) {
        baselineHeight = curH;
      }
      setViewportKeyboardOpen(baselineHeight - curH > 130);
    };

    const resetOrientationBaseline = () => {
      lastViewportWidth = window.innerWidth;
      setShellWidth(lastViewportWidth);
      baselineHeight = Math.max(window.innerHeight || 0, vv?.height ?? 0);
      setViewportKeyboardOpen(false);
      onViewportResize();
    };

    const onOrientationChange = () => {
      clearOrientationTimers();
      orientationTimers.push(
        window.setTimeout(resetOrientationBaseline, 150),
        window.setTimeout(resetOrientationBaseline, 350),
      );
    };

    const onAndroidIme = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ open?: boolean; visible?: boolean; heightPx?: number } | undefined>
      ).detail;
      if (!detail || typeof detail !== 'object') return;
      const isOpen =
        typeof detail.open === 'boolean'
          ? detail.open
          : typeof detail.visible === 'boolean'
            ? detail.visible
            : Number(detail.heightPx ?? 0) > 80;
      setAndroidImeOpen(Boolean(isOpen));
    };

    const screenOrientation = typeof screen !== 'undefined' ? screen.orientation : undefined;

    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportResize);
    window.addEventListener('nt98:apk-update-progress', onApkUpdateProgress);
    window.addEventListener('nt98:android-ime', onAndroidIme);
    vv?.addEventListener('resize', onViewportResize);
    window.addEventListener('orientationchange', onOrientationChange);
    screenOrientation?.addEventListener?.('change', onOrientationChange);
    syncMobileHistoryGuard();

    onCleanup(() => {
      const winBack = window as unknown as { __NT98_HANDLE_ANDROID_BACK__?: () => boolean };
      if (winBack.__NT98_HANDLE_ANDROID_BACK__ === handleAndroidSystemBack) {
        if (prevAndroidBackHandler) {
          winBack.__NT98_HANDLE_ANDROID_BACK__ = prevAndroidBackHandler;
        } else {
          delete winBack.__NT98_HANDLE_ANDROID_BACK__;
        }
      }
      clearOrientationTimers();
      if (toastDismissTimer !== undefined) window.clearTimeout(toastDismissTimer);
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('nt98:apk-update-progress', onApkUpdateProgress);
      window.removeEventListener('nt98:android-ime', onAndroidIme);
      vv?.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onOrientationChange);
      screenOrientation?.removeEventListener?.('change', onOrientationChange);
      if (focusOutTimer !== undefined) {
        window.clearTimeout(focusOutTimer);
        focusOutTimer = undefined;
      }
    });
  });

  let focusOutTimer: number | undefined;
  const handleShellFocusIn = (e: FocusEvent) => {
    if (focusOutTimer !== undefined) {
      window.clearTimeout(focusOutTimer);
      focusOutTimer = undefined;
    }
    if (isEditableTextControl(e.target as Element | null)) {
      setInputFocused(true);
    }
  };

  const handleShellFocusOut = () => {
    if (typeof window === 'undefined') return;
    if (focusOutTimer !== undefined) window.clearTimeout(focusOutTimer);
    focusOutTimer = window.setTimeout(() => {
      focusOutTimer = undefined;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const insideShell = Boolean(active && shellRef?.contains(active));
      setInputFocused(insideShell && isEditableTextControl(active));
    }, 50);
  };

  // Social / Messages derived state
  const sortedDmThreads = createMemo(() =>
    dmThreadsAll()
      .slice()
      .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs),
  );

  const totalUnreadDms = createMemo(
    () =>
      dmThreadsAll().reduce((acc, t) => acc + (t.unreadCount || 0), 0) +
      pendingIncomingFriends().length,
  );

  const onlineFriends = createMemo(() => acceptedFriendsList().filter((f) => f.online));
  const pendingFriends = createMemo(() => [
    ...pendingIncomingFriends(),
    ...pendingOutgoingFriends(),
  ]);
  const filteredFriends = createMemo(() => {
    if (friendsFilter() === 'online') return onlineFriends();
    if (friendsFilter() === 'pending') return pendingFriends();
    return friendsList();
  });

  const suggestedServerMembers = createMemo(() => {
    const friendSet = new Set(friendsList().map((f) => f.handle.toLowerCase()));
    const me = localHandle().toLowerCase();
    return knownMembersAcrossServers().filter(
      (m) => m.handle.toLowerCase() !== me && !friendSet.has(m.handle.toLowerCase()),
    );
  });

  const resolvePeerPresence = (handle: string): {
    online: boolean;
    presenceStatus?: UserPresenceStatus;
    displayName?: string;
    avatarColor?: string;
    statusText?: string;
  } => {
    const clean = handle.toLowerCase();
    const friend = friendsList().find((f) => f.handle.toLowerCase() === clean);
    const member = knownMembersAcrossServers().find((m) => m.handle.toLowerCase() === clean);
    const online = Boolean(friend?.online || member?.online);
    return {
      online,
      presenceStatus: friend?.presenceStatus ?? member?.presenceStatus,
      displayName: friend?.displayName || member?.displayName,
      avatarColor: friend?.avatarColor || member?.avatarColor,
      statusText: friend?.statusText || member?.statusText,
    };
  };

  const activeDmThread = createMemo(() => {
    const id = activeDmId();
    if (!id) return null;
    return dmThreadsAll().find((t) => t.id === id) ?? null;
  });

  const activeDmPeerHandle = createMemo(() => {
    const th = activeDmThread();
    if (th?.peerHandle) return th.peerHandle;
    const id = activeDmId();
    if (id && id.startsWith('dm:')) {
      return (
        id
          .slice(3)
          .split(':')
          .find((p) => p && p !== localHandle()) ?? ''
      );
    }
    return '';
  });

  // Video stage cards
  const callVideoCards = createMemo<MobileVideoCard[]>(() => {
    const cards: MobileVideoCard[] = [];
    const liveScreenHandles = new Set<string>();

    const cam = localCameraStream();
    if (cam) {
      const track = cam.getVideoTracks()[0];
      const settings = track?.getSettings?.();
      const activeCamId = settings?.deviceId || deviceState().cameraDeviceId;
      const activeCameraLabel =
        availableCameras().find((c) => c.deviceId === activeCamId)?.label ?? '';
      const combinedLabel = `${track?.label ?? ''} ${activeCameraLabel}`.trim();
      const isRearOrExternal =
        settings?.facingMode === 'environment' ||
        /\b(rear|back|environment|world|capture card|hdmi|obs|virtual)\b/i.test(combinedLabel);
      cards.push({
        id: 'local:camera',
        kind: 'camera',
        label: `@${localHandle()} (You · Camera)`,
        stream: cam,
        mirror: !isRearOrExternal,
      });
    }
    const scr = liveScreenStream();
    if (scr && liveScreenStats().active) {
      cards.push({
        id: 'local:screen',
        kind: 'screen',
        label: `@${localHandle()} (You · Screen)`,
        stream: scr,
      });
    }
    for (const entry of remoteMediaStreams()) {
      if (entry.kind === 'camera' || entry.kind === 'screen') {
        if (entry.kind === 'screen') {
          liveScreenHandles.add(entry.peerHandle.toLowerCase());
        }
        cards.push({
          id: entry.tileId,
          kind: entry.kind,
          label: `@${entry.peerHandle} · ${entry.kind === 'screen' ? 'Screen' : 'Camera'}`,
          stream: entry.stream,
        });
      }
    }
    for (const peer of Object.values(remoteScreenPeers())) {
      if (peer.url && !liveScreenHandles.has(peer.handle.toLowerCase())) {
        cards.push({
          id: `thumb:${peer.handle}`,
          kind: 'screen',
          label: `@${peer.handle} · Screen`,
          thumbUrl: peer.url,
        });
      }
    }
    return cards;
  });

  // Stable string-ID memo so SolidJS <For> NEVER destroys/recreates <video> elements on telemetry ticks!
  const callVideoCardIds = createMemo<string[]>(
    () => callVideoCards().map((c) => c.id),
    [],
    { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
  );

  const fullscreenCard = createMemo<MobileVideoCard | null>(() => {
    const id = fullscreenCardId();
    if (!id) return null;
    return callVideoCards().find((c) => c.id === id) ?? null;
  });

  createEffect(() => {
    const fsId = fullscreenCardId();
    if (fsId && !callVideoCardIds().includes(fsId)) {
      closeStreamFullscreen();
    }
  });

  createEffect(() => {
    const fid = focusedCardId();
    if (!fid) return;
    const cards = callVideoCards();
    if (cards.length < 2 || !cards.some((c) => c.id === fid)) {
      setFocusedCardId(null);
    }
  });

  const mobileLevelToPct = (linear: number): number => {
    if (linear <= 1e-5) return 0;
    const db = 20 * Math.log10(linear);
    return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)));
  };

  const mobileAudioPct = (p: MobileCallParticipant): number => {
    if (p.micMuted || isDocumentHidden()) return 0;
    const quantize = (pct: number) => (isEcoModeActive() ? Math.round(pct / 5) * 5 : pct);
    if (p.handle === localHandle()) {
      if (!liveVoiceStats().active) return 0;
      return quantize(mobileLevelToPct(Math.max(liveVoiceStats().rmsL, liveVoiceStats().rmsR)));
    }
    const raw = Math.max(
      remoteVoicePeers()[p.handle]?.rms ?? 0,
      webrtcCallTelemetry().peers[p.handle]?.rxAudioLevel ?? 0,
    );
    if (raw > 1e-5) return quantize(mobileLevelToPct(raw));
    return p.speaking ? quantize(36) : 0;
  };

  // Real participant grid (including 1-on-1 DM peers AND server voice rooms!)
  const callParticipants = createMemo<MobileCallParticipant[]>(() => {
    const sess = callSession();
    const rid = connectedVoiceRoomId() ?? sess.roomId;
    const prof = userProfile();
    const dev = deviceState();
    const voiceMap = remoteVoicePeers();
    const telemetryPeers = webrtcCallTelemetry().peers;

    const selfEntry: MobileCallParticipant = {
      handle: localHandle(),
      displayName: prof.displayName || localHandle(),
      avatarColor: prof.avatarColor || '#2bd968',
      speaking: Boolean(liveVoiceStats().gateOpen && !dev.micMuted),
      micMuted: dev.micMuted,
      cameraOn: localCameraStream() !== null,
      screenOn: liveScreenStats().active,
      statusNote: dev.micMuted
        ? 'Muted'
        : liveVoiceStats().gateOpen
          ? 'Speaking'
          : 'You · Connected',
    };

    if (sess.scope === 'dm-call' || (rid && rid.startsWith('dm:'))) {
      const peerHandle =
        sess.peerHandle ||
        (rid
          ? rid
              .slice(3)
              .split(':')
              .find((h: string) => h && h !== localHandle()) ?? ''
          : '');
      if (!peerHandle) return [selfEntry];

      const pres = resolvePeerPresence(peerHandle);
      const voicePeer = voiceMap[peerHandle];
      const metrics = telemetryPeers[peerHandle];
      const hasRemoteTracks = remoteMediaStreams().some((m) => m.peerHandle === peerHandle);
      const remoteCam = remoteMediaStreams().some(
        (m) => m.peerHandle === peerHandle && m.kind === 'camera',
      );
      const remoteScr = remoteMediaStreams().some(
        (m) => m.peerHandle === peerHandle && m.kind === 'screen',
      );
      const speaking = Boolean(
        (voicePeer && voicePeer.rms > 0.035) || (metrics && metrics.rxAudioLevel > 0.035),
      );
      const peerConnected =
        sess.phase === 'active' || hasRemoteTracks || Boolean(metrics) || Boolean(voicePeer);

      const peerStatusNote =
        sess.phase === 'outgoing_ringing' && !hasRemoteTracks
          ? 'Ringing...'
          : sess.phase === 'incoming_ringing'
            ? 'Incoming Call...'
            : speaking
              ? 'Speaking'
              : peerConnected
                ? 'Connected'
                : pres.online
                  ? 'Connecting...'
                  : 'Waiting for peer...';

      const peerEntry: MobileCallParticipant = {
        handle: peerHandle,
        displayName: sess.peerDisplayName || pres.displayName || peerHandle,
        avatarColor: pres.avatarColor || '#38c6d9',
        speaking,
        micMuted: false,
        cameraOn: remoteCam,
        screenOn: remoteScr,
        statusNote: peerStatusNote,
      };
      return [selfEntry, peerEntry];
    }

    if (!rid) return callSheetEligible() ? [selfEntry] : [];

    const roomList = voiceRoomOccupants(rid);
    const mapped: MobileCallParticipant[] = roomList.map((p) => {
      const isSelf = p.handle === localHandle();
      const voicePeer = voiceMap[p.handle];
      const metrics = telemetryPeers[p.handle];
      const speaking = isSelf
        ? selfEntry.speaking
        : Boolean(
            p.speaking ||
              (voicePeer && voicePeer.rms > 0.035) ||
              (metrics && metrics.rxAudioLevel > 0.035),
          );
      return {
        handle: p.handle,
        displayName: p.displayName || p.handle,
        avatarColor: p.avatarColor || '#2bd968',
        speaking,
        micMuted: isSelf ? dev.micMuted : p.micMuted,
        cameraOn: isSelf ? selfEntry.cameraOn : p.cameraOn,
        screenOn: isSelf ? selfEntry.screenOn : p.screenOn,
        statusNote: (isSelf ? dev.micMuted : p.micMuted)
          ? 'Muted'
          : speaking
            ? 'Speaking'
            : 'Listening',
      };
    });

    if (!mapped.some((m) => m.handle === selfEntry.handle)) {
      return [selfEntry, ...mapped];
    }
    return mapped;
  });

  // Live WebRTC telemetry pill summary (`rxWidth×rxHeight · rxFps fps · rttMs ms · TURN/P2P`)
  const callTelemetryLabel = createMemo(() => {
    const snap = webrtcCallTelemetry();
    const peerList: WebRtcPeerMediaMetrics[] = Object.values(snap.peers);
    const primary =
      peerList.find((p) => p.rxWidth > 0 && p.rxHeight > 0) ??
      peerList.find((p) => p.txWidth > 0 && p.txHeight > 0) ??
      peerList[0];

    const routeTag = (primary?.usingTurnRelay ?? snap.usingTurnRelay) ? 'TURN' : 'P2P';
    const rtt = Math.round(primary?.rttMs ?? snap.avgRttMs ?? 0);

    const encMode = mediaEncryptionMode();
    const encTag =
      encMode === 'sframe-e2ee'
        ? ' · SFRAME'
        : encMode === 'sframe-blocked'
          ? ' · E2EE BLOCKED'
          : ' · DTLS-SRTP';
    const rxW = primary?.rxWidth || 0;
    const rxH = primary?.rxHeight || 0;
    const rxFps = Math.round(primary?.rxFps || 0);
    if (rxW > 0 && rxH > 0) {
      return `${rxW}×${rxH} · ${rxFps > 0 ? rxFps : 30} fps · ${rtt} ms · ${routeTag}${encTag}`;
    }

    const txW = primary?.txWidth || 0;
    const txH = primary?.txHeight || 0;
    const txFps = Math.round(primary?.txFps || 0);
    if (txW > 0 && txH > 0) {
      return `${txW}×${txH} · ${txFps > 0 ? txFps : deviceState().cameraFps} fps · ${rtt} ms · ${routeTag}${encTag}`;
    }

    return `${rtt} ms · ${routeTag}${encTag}`;
  });

  // Handlers
  const openMobileFriendDm = (handle: string) => {
    openFriendDm(handle);
    setDmChatOpen(true);
    setActiveSheet(null);
    setMobileActiveTab('messages');
  };

  const startMobileFriendCall = async (handle: string, withVideo: boolean) => {
    setActiveSheet(null);
    setMobileCallSheetExpanded(true);
    await callFriend(handle, withVideo);
  };

  const handleAddFriendSubmit = async (e?: Event) => {
    e?.preventDefault();
    const raw = friendInput().trim();
    if (!raw) return;
    const res = await addFriendByInviteOrHandle(raw);
    if (res.ok) {
      setFriendInput('');
      const st = res.friend?.status ?? getFriendshipStatus(res.friend?.handle ?? '');
      setFriendFeedback({
        ok: true,
        text:
          st === 'accepted'
            ? `@${res.friend?.handle ?? 'friend'} accepted — messaging and calls unlocked!`
            : `Friend request sent to @${res.friend?.handle ?? 'friend'}. Messaging and calls unlock once accepted.`,
      });
    } else {
      const errMsg = res.error || 'Could not add friend.';
      setFriendFeedback({ ok: false, text: errMsg });
      pushMobileToast(errMsg, 'err');
    }
  };

  const handleCopyFriendLink = async () => {
    const ok = await copyMobileText(myFriendInviteUri());
    if (ok) {
      setCopiedFriendUri(true);
      window.setTimeout(() => setCopiedFriendUri(false), 2200);
    }
  };

  const handleSelectMyPresence = (status: UserPresenceStatus) => {
    const prof = userProfile();
    saveUserProfile({
      displayName: prof.displayName,
      handle: prof.handle,
      statusText: prof.statusText,
      bio: prof.bio ?? '',
      avatarColor: prof.avatarColor,
      presenceStatus: status,
    });
  };

  const handleSubmitServerItem = (e: Event) => {
    e.preventDefault();
    const kind = createServerItemKind();
    const name = createItemName().trim();
    if (!kind || !name) return;
    if (kind === 'text') {
      void createTextChannel(name, createItemTopic().trim());
    } else {
      void createVoiceRoom(name);
    }
    setCreateItemName('');
    setCreateItemTopic('');
    setCreateServerItemKind(null);
  };

  const handleMobileScreenShareTap = () => {
    if (liveScreenStats().active) {
      void stopUncappedScreenShare();
      return;
    }
    if (!canCaptureDisplayMedia()) {
      pushMobileToast(
        'Outbound screen capture requires desktop OS; incoming screen shares play at full HD',
        'info',
      );
      return;
    }
    void startLiveUncappedScreenShare();
  };

  const NAV_TABS: ReadonlyArray<{ id: MobileTabId; icon: Nt98IconName; label: string }> = [
    { id: 'messages', icon: 'chat', label: 'Messages' },
    { id: 'servers', icon: 'server', label: 'Servers' },
    { id: 'you', icon: 'user', label: 'You' },
  ];

  const shellStyle = (): JSX.CSSProperties => ({
    '--nt98-ui-scale': String(uiScale()),
    '--nt98-chat-font-size': `calc(${userPrefs().chatFontSizePx}px * var(--nt98-ui-scale, 1))`,
    '--nt98-preview-font-size': `calc(${userPrefs().previewFontSizePx}px * var(--nt98-ui-scale, 1))`,
    width: '100%',
    height: '100%',
    'max-width': '100%',
    overflow: 'hidden',
    'overflow-x': 'hidden',
    display: 'flex',
    'flex-direction': 'column',
    'background-color': 'var(--nt98-bg-abyss, #000000)',
    color: 'var(--nt98-ui-text, #dedede)',
    'padding-top': 'env(safe-area-inset-top, 0px)',
    'padding-left': 'env(safe-area-inset-left, 0px)',
    'padding-right': 'env(safe-area-inset-right, 0px)',
  });

  return (
    <div
      ref={shellRef}
      class="nt98-mobile-shell"
      data-theme={userPrefs().themePreset}
      data-accent={userPrefs().accentIntensity}
      onFocusIn={handleShellFocusIn}
      onFocusOut={handleShellFocusOut}
      style={shellStyle()}
    >
      {/* Dismissible Top Mobile Status / Error / Permission Toast */}
      <Show when={mobileToast()}>
        {(toast) => (
          <div
            role="status"
            aria-live="assertive"
            data-testid="nt98-mobile-toast"
            class="win98-outset-thin"
            style={{
              position: 'fixed',
              top: 'env(safe-area-inset-top, 0px)',
              left: '0',
              right: '0',
              'z-index': 'var(--nt98-z-toast, 430)',
              'min-height': TOUCH_MIN,
              'padding-top': '6px',
              'padding-bottom': '6px',
              'padding-left': 'calc(10px + env(safe-area-inset-left, 0px))',
              'padding-right': 'calc(10px + env(safe-area-inset-right, 0px))',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: TOUCH_GAP,
              'background-color':
                toast().tone === 'err'
                  ? 'var(--nt98-status-danger-bg, #220808)'
                  : toast().tone === 'warn'
                    ? 'var(--nt98-status-warn-bg, #221600)'
                    : 'var(--nt98-ui-panel, #0d0d0d)',
              'border-bottom': `2px solid ${
                toast().tone === 'err'
                  ? 'var(--nt98-status-danger, #e05252)'
                  : toast().tone === 'warn'
                    ? 'var(--nt98-status-warn, #ffb000)'
                    : 'var(--nt98-status-accent, #00ff66)'
              }`,
              color:
                toast().tone === 'err'
                  ? '#ff9a9a'
                  : toast().tone === 'warn'
                    ? 'var(--nt98-status-warn, #ffb000)'
                    : 'var(--nt98-ui-text-bright, #f2f2f2)',
            }}
          >
            <span
              style={{
                flex: '1',
                'min-width': '0',
                'font-size': scaledChromePx(12),
                'font-weight': '700',
                'word-break': 'break-word',
              }}
            >
              {toast().text}
            </span>
            <button
              type="button"
              class="win98-btn"
              onClick={dismissMobileToast}
              aria-label="Dismiss notice"
              style={{
                ...TOUCH_TARGET_STYLE,
                padding: '0 10px',
                'font-size': scaledChromePx(14),
                'font-weight': '700',
                'flex-shrink': '0',
              }}
            >
              <Nt98Icon name="x" size={14} />
            </button>
          </div>
        )}
      </Show>

      {/* Main Content Area (100% single-column mobile screen; App.tsx already wraps in <main>) */}
      <div
        class="nt98-mobile-content-host"
        role="presentation"
        data-testid="nt98-mobile-content-host"
        style={{
          flex: '1',
          'min-height': '0',
          display: 'flex',
          'flex-direction': 'column',
          overflow: 'hidden',
          'overflow-x': 'hidden',
          position: 'relative',
        }}
      >
        <Switch>
          {/* ================================================================
              TAB 1: MESSAGES (Unified Chats | Friends | + Add -> Full-Screen DM)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'messages'}>
            <Show
              when={dmChatOpen() && Boolean(activeDmId())}
              fallback={
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1',
                    'min-height': '0',
                  }}
                >
                  {/* Top Header: AGORA98 + Compact Relay Status + [+ Add Friend] Shortcut */}
                  <header
                    style={{
                      'min-height': TOUCH_MIN,
                      padding: '6px 10px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: TOUCH_GAP,
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        'min-width': '0',
                      }}
                    >
                      <strong
                        style={{
                          color: 'var(--nt98-status-accent, #00ff66)',
                          'font-size': scaledChromePx(15),
                        }}
                      >
                        AGORA98
                      </strong>
                      <span
                        style={{
                          display: 'inline-flex',
                          'align-items': 'center',
                          gap: '5px',
                          'font-size': scaledChromePx(11),
                          color:
                            socialRelaySlotStatus().mode === 'LIVE'
                              ? 'var(--nt98-status-accent, #00ff66)'
                              : 'var(--nt98-status-warn, #ffb000)',
                        }}
                      >
                        <PresenceDot
                          color={
                            socialRelaySlotStatus().mode === 'LIVE'
                              ? 'var(--nt98-status-accent, #00ff66)'
                              : 'var(--nt98-status-warn, #ffb000)'
                          }
                          size={8}
                        />
                        <span>
                          {socialRelaySlotStatus().mode === 'LIVE' ? 'SOCIAL LIVE' : 'STANDBY'}
                        </span>
                      </span>
                    </div>

                    <button
                      type="button"
                      class={`win98-btn ${messagesSubTab() === 'add' ? 'win98-btn-green is-active' : 'win98-btn-green'}`}
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        padding: '0 10px',
                        gap: '5px',
                        'font-size': scaledChromePx(12),
                        'font-weight': '700',
                        'flex-shrink': '0',
                      }}
                      onClick={() => setMessagesSubTab('add')}
                    >
                      <Nt98Icon name="user-plus" size={14} />
                      <span>+ Add Friend</span>
                    </button>
                  </header>

                  {/* Segmented Sub-Bar (48px touch targets): Chats | Friends (N) | + Add */}
                  <div
                    role="tablist"
                    aria-label="Messages sections"
                    style={{
                      display: 'grid',
                      'grid-template-columns': `repeat(3, minmax(${TOUCH_MIN}, 1fr))`,
                      gap: TOUCH_GAP,
                      padding: '8px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-mid, #222222)',
                      'flex-shrink': '0',
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={messagesSubTab() === 'chats'}
                      class={`win98-btn ${messagesSubTab() === 'chats' ? 'win98-btn-green is-active' : ''}`}
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'font-size': scaledChromePx(13),
                        'font-weight': '700',
                      }}
                      onClick={() => setMessagesSubTab('chats')}
                    >
                      Chats{totalUnreadDms() > 0 ? ` (${totalUnreadDms()})` : ''}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={messagesSubTab() === 'friends'}
                      class={`win98-btn ${messagesSubTab() === 'friends' ? 'win98-btn-green is-active' : ''}`}
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'font-size': scaledChromePx(13),
                        'font-weight': '700',
                      }}
                      onClick={() => setMessagesSubTab('friends')}
                    >
                      Friends ({friendsList().length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={messagesSubTab() === 'add'}
                      class={`win98-btn ${messagesSubTab() === 'add' ? 'win98-btn-green is-active' : ''}`}
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'font-size': scaledChromePx(13),
                        'font-weight': '700',
                      }}
                      onClick={() => setMessagesSubTab('add')}
                    >
                      + Add
                    </button>
                  </div>

                  {/* Scrollable Sub-View Body */}
                  <div
                    style={{
                      flex: '1',
                      'overflow-y': 'auto',
                      'overflow-x': 'hidden',
                      padding: '10px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <Switch>
                      {/* SUB-VIEW 1: CHATS (bound to dmThreadsAll() sorted by lastMessageAtMs) */}
                      <Match when={messagesSubTab() === 'chats'}>
                        <Show
                          when={sortedDmThreads().length > 0}
                          fallback={
                            <div
                              class="win98-inset"
                              style={{
                                padding: '14px',
                                'background-color': 'var(--nt98-ui-bg, #000000)',
                                color: 'var(--nt98-ui-muted, #8a8a8a)',
                                'font-size': scaledPx(13),
                                display: 'flex',
                                'flex-direction': 'column',
                                gap: '10px',
                              }}
                            >
                              <div>
                                No direct message threads yet. Add a friend via invite link or
                                message any member from your servers — standalone E2EE DMs work even
                                with zero servers joined.
                              </div>
                              <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-wrap': 'wrap' }}>
                                <button
                                  type="button"
                                  class="win98-btn win98-btn-green"
                                  style={{
                                    ...TOUCH_TARGET_STYLE,
                                    flex: '1',
                                    'font-size': scaledPx(13),
                                    'font-weight': '700',
                                  }}
                                  onClick={() => setMessagesSubTab('add')}
                                >
                                  + Add Friend
                                </button>
                                <Show when={friendsList().length > 0}>
                                  <button
                                    type="button"
                                    class="win98-btn"
                                    style={{
                                      ...TOUCH_TARGET_STYLE,
                                      flex: '1',
                                      'font-size': scaledPx(13),
                                      'font-weight': '700',
                                    }}
                                    onClick={() => setMessagesSubTab('friends')}
                                  >
                                    View Friends ({friendsList().length})
                                  </button>
                                </Show>
                              </div>
                            </div>
                          }
                        >
                          <For each={sortedDmThreads()}>
                            {(th) => {
                              const peerPres = () => resolvePeerPresence(th.peerHandle);
                              return (
                                <div
                                  class="win98-outset-thin"
                                  style={{
                                    display: 'flex',
                                    'align-items': 'stretch',
                                    gap: TOUCH_GAP,
                                    padding: '6px',
                                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                                  }}
                                >
                                  <button
                                    type="button"
                                    onClick={() => openMobileFriendDm(th.peerHandle)}
                                    style={{
                                      ...TOUCH_TARGET_STYLE,
                                      flex: '1',
                                      padding: '4px 6px',
                                      display: 'flex',
                                      'align-items': 'center',
                                      'justify-content': 'space-between',
                                      gap: '10px',
                                      background: 'transparent',
                                      border: 'none',
                                      color: 'var(--nt98-ui-text, #dedede)',
                                      'font-family': 'inherit',
                                      'text-align': 'left',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        'align-items': 'center',
                                        gap: '10px',
                                        'min-width': '0',
                                        flex: '1',
                                      }}
                                    >
                                      <div
                                        style={{
                                          width: '38px',
                                          height: '38px',
                                          'background-color':
                                            th.peerColor ||
                                            peerPres().avatarColor ||
                                            'var(--nt98-status-accent, #2bd968)',
                                          color: '#000000',
                                          'font-weight': '700',
                                          'font-size': scaledPx(13),
                                          display: 'flex',
                                          'align-items': 'center',
                                          'justify-content': 'center',
                                          'flex-shrink': '0',
                                        }}
                                      >
                                        {initialsOf(th.peerDisplayName || th.peerHandle)}
                                      </div>
                                      <div style={{ 'min-width': '0', flex: '1' }}>
                                        <div
                                          style={{
                                            display: 'flex',
                                            'align-items': 'center',
                                            gap: '6px',
                                            'font-weight': '700',
                                            'font-size': scaledPx(14),
                                            color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                          }}
                                        >
                                          <PresenceDot
                                            color={presenceColor(
                                              peerPres().online,
                                              peerPres().presenceStatus,
                                            )}
                                          />
                                          <span
                                            style={{
                                              overflow: 'hidden',
                                              'text-overflow': 'ellipsis',
                                              'white-space': 'nowrap',
                                            }}
                                          >
                                            {th.peerDisplayName || `@${th.peerHandle}`}
                                          </span>
                                        </div>
                                        <div
                                          style={{
                                            'font-size': scaledPx(12),
                                            color: 'var(--nt98-ui-muted, #8a8a8a)',
                                            overflow: 'hidden',
                                            'text-overflow': 'ellipsis',
                                            'white-space': 'nowrap',
                                          }}
                                        >
                                          @{th.peerHandle} ·{' '}
                                          {peerPres().statusText ||
                                            (peerPres().online ? 'Online' : 'E2EE Direct Chat')}
                                        </div>
                                      </div>
                                    </div>

                                    <Show when={th.unreadCount > 0}>
                                      <span
                                        style={{
                                          padding: '2px 6px',
                                          'background-color': 'var(--nt98-status-accent, #00ff66)',
                                          color: '#000000',
                                          'font-weight': '700',
                                          'font-size': scaledPx(12),
                                          'flex-shrink': '0',
                                        }}
                                      >
                                        {th.unreadCount}
                                      </span>
                                    </Show>
                                  </button>

                                  <Show when={isFriendAccepted(th.peerHandle)}>
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      aria-label={`Voice call @${th.peerHandle}`}
                                      title={`Voice call @${th.peerHandle}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void startMobileFriendCall(th.peerHandle, false);
                                      }}
                                      style={{
                                        ...TOUCH_TARGET_STYLE,
                                        padding: '0 10px',
                                        'flex-shrink': '0',
                                        'align-self': 'center',
                                      }}
                                    >
                                      <Nt98Icon name="phone" size={16} />
                                    </button>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </Show>
                      </Match>

                      {/* SUB-VIEW 2: FRIENDS ('all' | 'online' | 'pending' + multi-server suggestions) */}
                      <Match when={messagesSubTab() === 'friends'}>
                        <div
                          style={{
                            display: 'grid',
                            'grid-template-columns': `repeat(3, minmax(${TOUCH_MIN}, 1fr))`,
                            gap: TOUCH_GAP,
                          }}
                        >
                          <button
                            type="button"
                            class={`win98-btn ${friendsFilter() === 'all' ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              'font-size': scaledChromePx(11),
                              'font-weight': '700',
                            }}
                            onClick={() => setFriendsFilter('all')}
                          >
                            All ({friendsList().length})
                          </button>
                          <button
                            type="button"
                            class={`win98-btn ${friendsFilter() === 'online' ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              'font-size': scaledChromePx(11),
                              'font-weight': '700',
                            }}
                            onClick={() => setFriendsFilter('online')}
                          >
                            Online ({onlineFriends().length})
                          </button>
                          <button
                            type="button"
                            class={`win98-btn ${
                              friendsFilter() === 'pending'
                                ? 'win98-btn-green is-active'
                                : pendingIncomingFriends().length > 0
                                  ? 'win98-btn-amber'
                                  : ''
                            }`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              'font-size': scaledChromePx(11),
                              'font-weight': '700',
                            }}
                            onClick={() => setFriendsFilter('pending')}
                          >
                            Pending ({pendingFriends().length})
                          </button>
                        </div>

                        <Show
                          when={filteredFriends().length > 0}
                          fallback={
                            <div
                              class="win98-inset"
                              style={{
                                padding: '14px',
                                'background-color': 'var(--nt98-ui-bg, #000000)',
                                color: 'var(--nt98-ui-muted, #8a8a8a)',
                                'font-size': scaledPx(13),
                              }}
                            >
                              {friendsFilter() === 'online'
                                ? 'No accepted friends currently online.'
                                : friendsFilter() === 'pending'
                                  ? 'No pending incoming or outgoing friend requests.'
                                  : 'No friends saved yet. Tap "+ Add" to send a friend request via invite link or @handle.'}
                            </div>
                          }
                        >
                          <For each={filteredFriends()}>
                            {(f) => {
                              const fStatus = () => f.status ?? getFriendshipStatus(f.handle);
                              return (
                                <div
                                  class="win98-outset-thin"
                                  style={{
                                    padding: '10px',
                                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                                    display: 'flex',
                                    'flex-direction': 'column',
                                    gap: TOUCH_GAP,
                                  }}
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      'align-items': 'center',
                                      'justify-content': 'space-between',
                                      gap: TOUCH_GAP,
                                      'min-width': '0',
                                    }}
                                  >
                                    <div
                                      style={{
                                        display: 'flex',
                                        'align-items': 'center',
                                        gap: '10px',
                                        'min-width': '0',
                                        flex: '1',
                                      }}
                                    >
                                      <div
                                        style={{
                                          width: '38px',
                                          height: '38px',
                                          'background-color':
                                            f.avatarColor || 'var(--nt98-status-accent, #2bd968)',
                                          color: '#000000',
                                          'font-weight': '700',
                                          'font-size': scaledPx(13),
                                          display: 'flex',
                                          'align-items': 'center',
                                          'justify-content': 'center',
                                          'flex-shrink': '0',
                                        }}
                                      >
                                        {initialsOf(f.displayName || f.handle)}
                                      </div>
                                      <div style={{ 'min-width': '0', flex: '1' }}>
                                        <div
                                          style={{
                                            display: 'flex',
                                            'align-items': 'center',
                                            'flex-wrap': 'wrap',
                                            gap: '6px',
                                            'font-weight': '700',
                                            'font-size': scaledPx(14),
                                            color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                          }}
                                        >
                                          <PresenceDot
                                            color={presenceColor(f.online, f.presenceStatus)}
                                          />
                                          <span
                                            style={{
                                              overflow: 'hidden',
                                              'text-overflow': 'ellipsis',
                                              'white-space': 'nowrap',
                                            }}
                                          >
                                            {f.displayName || `@${f.handle}`}
                                          </span>
                                          <Show when={fStatus() === 'pending_incoming'}>
                                            <span class="nt98-badge nt98-badge-amber">
                                              Incoming Request
                                            </span>
                                          </Show>
                                          <Show when={fStatus() === 'pending_outgoing'}>
                                            <span class="nt98-badge">Pending</span>
                                          </Show>
                                        </div>
                                        <div
                                          style={{
                                            'font-size': scaledPx(12),
                                            color: 'var(--nt98-ui-muted, #8a8a8a)',
                                            overflow: 'hidden',
                                            'text-overflow': 'ellipsis',
                                            'white-space': 'nowrap',
                                          }}
                                        >
                                          @{f.handle} ·{' '}
                                          {fStatus() === 'pending_incoming'
                                            ? 'Tap Accept to unlock chat & calls'
                                            : fStatus() === 'pending_outgoing'
                                              ? 'Waiting for peer to accept'
                                              : f.statusText || (f.online ? 'Online' : 'Offline')}
                                        </div>
                                      </div>
                                    </div>

                                    <NotificationMuteButton
                                      scope="peer"
                                      targetId={f.handle}
                                      targetLabel={`@${f.handle}`}
                                      compact
                                    />
                                  </div>

                                  <Show
                                    when={fStatus() === 'accepted'}
                                    fallback={
                                      <Show
                                        when={fStatus() === 'pending_incoming'}
                                        fallback={
                                          <button
                                            type="button"
                                            class="win98-btn win98-btn-danger"
                                            style={{
                                              ...TOUCH_TARGET_STYLE,
                                              'font-size': scaledChromePx(12),
                                              'font-weight': '700',
                                            }}
                                            onClick={() => removeFriend(f.handle)}
                                          >
                                            <Nt98Icon name="x" size={13} />
                                            <span>Cancel Friend Request</span>
                                          </button>
                                        }
                                      >
                                        <div
                                          style={{
                                            display: 'grid',
                                            'grid-template-columns': `repeat(2, minmax(${TOUCH_MIN}, 1fr))`,
                                            gap: TOUCH_GAP,
                                          }}
                                        >
                                          <button
                                            type="button"
                                            class="win98-btn win98-btn-green"
                                            style={{
                                              ...TOUCH_TARGET_STYLE,
                                              'font-size': scaledChromePx(12),
                                              'font-weight': '700',
                                            }}
                                            onClick={() => void acceptFriendRequest(f.handle)}
                                          >
                                            <Nt98Icon name="check" size={14} />
                                            <span>Accept</span>
                                          </button>
                                          <button
                                            type="button"
                                            class="win98-btn win98-btn-danger"
                                            style={{
                                              ...TOUCH_TARGET_STYLE,
                                              'font-size': scaledChromePx(12),
                                              'font-weight': '700',
                                            }}
                                            onClick={() => void declineFriendRequest(f.handle)}
                                          >
                                            <Nt98Icon name="x" size={14} />
                                            <span>Decline</span>
                                          </button>
                                        </div>
                                      </Show>
                                    }
                                  >
                                    <div
                                      style={{
                                        display: 'grid',
                                        'grid-template-columns': `repeat(4, minmax(${TOUCH_MIN}, 1fr))`,
                                        gap: TOUCH_GAP,
                                      }}
                                    >
                                      <button
                                        type="button"
                                        class="win98-btn win98-btn-green"
                                        style={{
                                          ...TOUCH_TARGET_STYLE,
                                          padding: '0 4px',
                                          'font-size': scaledChromePx(11),
                                          'font-weight': '700',
                                        }}
                                        onClick={() => openMobileFriendDm(f.handle)}
                                      >
                                        <Nt98Icon name="chat" size={13} />
                                        <span>Message</span>
                                      </button>
                                      <button
                                        type="button"
                                        class="win98-btn"
                                        style={{
                                          ...TOUCH_TARGET_STYLE,
                                          padding: '0 4px',
                                          'font-size': scaledChromePx(11),
                                        }}
                                        onClick={() => void startMobileFriendCall(f.handle, false)}
                                      >
                                        <Nt98Icon name="phone" size={13} />
                                        <span>Voice</span>
                                      </button>
                                      <button
                                        type="button"
                                        class="win98-btn"
                                        style={{
                                          ...TOUCH_TARGET_STYLE,
                                          padding: '0 4px',
                                          'font-size': scaledChromePx(11),
                                        }}
                                        onClick={() => void startMobileFriendCall(f.handle, true)}
                                      >
                                        <Nt98Icon name="video" size={13} />
                                        <span>Video</span>
                                      </button>
                                      <Show
                                        when={confirmRemoveFriendHandle() === f.handle}
                                        fallback={
                                          <button
                                            type="button"
                                            class="win98-btn"
                                            style={{
                                              ...TOUCH_TARGET_STYLE,
                                              padding: '0 4px',
                                              'font-size': scaledChromePx(11),
                                            }}
                                            onClick={() => setConfirmRemoveFriendHandle(f.handle)}
                                          >
                                            <span>Remove</span>
                                          </button>
                                        }
                                      >
                                        <button
                                          type="button"
                                          class="win98-btn win98-btn-danger"
                                          style={{
                                            ...TOUCH_TARGET_STYLE,
                                            padding: '0 4px',
                                            'font-size': scaledChromePx(11),
                                            'font-weight': '700',
                                          }}
                                          onClick={() => {
                                            setConfirmRemoveFriendHandle(null);
                                            removeFriend(f.handle);
                                          }}
                                        >
                                          <span>Confirm</span>
                                        </button>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </Show>

                        {/* Suggested From Your Servers (powered by multi-server knownMembersAcrossServers) */}
                        <Show when={suggestedServerMembers().length > 0}>
                          <div
                            style={{
                              'margin-top': '4px',
                              display: 'flex',
                              'flex-direction': 'column',
                              gap: TOUCH_GAP,
                            }}
                          >
                            <div
                              style={{
                                'font-size': scaledPx(11),
                                'font-weight': '700',
                                color: 'var(--nt98-ui-muted, #8a8a8a)',
                                'letter-spacing': '0.5px',
                              }}
                            >
                              SUGGESTED FROM YOUR SERVERS ({suggestedServerMembers().length})
                            </div>
                            <For each={suggestedServerMembers()}>
                              {(m) => (
                                <div
                                  class="win98-inset"
                                  style={{
                                    padding: '8px',
                                    'background-color': 'var(--nt98-ui-bg, #000000)',
                                    display: 'flex',
                                    'align-items': 'center',
                                    'justify-content': 'space-between',
                                    gap: TOUCH_GAP,
                                  }}
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      'align-items': 'center',
                                      gap: '8px',
                                      'min-width': '0',
                                      flex: '1',
                                    }}
                                  >
                                    <PresenceDot
                                      color={presenceColor(m.online, m.presenceStatus)}
                                    />
                                    <div style={{ 'min-width': '0', flex: '1' }}>
                                      <div
                                        style={{
                                          'font-size': scaledPx(13),
                                          'font-weight': '700',
                                          color: 'var(--nt98-ui-text, #dedede)',
                                          overflow: 'hidden',
                                          'text-overflow': 'ellipsis',
                                          'white-space': 'nowrap',
                                        }}
                                      >
                                        {m.displayName || `@${m.handle}`}
                                      </div>
                                      <div
                                        style={{
                                          'font-size': scaledPx(11),
                                          color: 'var(--nt98-ui-muted, #8a8a8a)',
                                          overflow: 'hidden',
                                          'text-overflow': 'ellipsis',
                                          'white-space': 'nowrap',
                                        }}
                                      >
                                        @{m.handle} · {m.online ? 'Online' : 'Offline'} · {m.role}
                                      </div>
                                    </div>
                                  </div>
                                  <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-green"
                                      style={{
                                        ...TOUCH_TARGET_STYLE,
                                        padding: '0 10px',
                                        gap: '5px',
                                        'font-size': scaledChromePx(12),
                                        'font-weight': '700',
                                      }}
                                      onClick={() =>
                                        void addFriendByInviteOrHandle(
                                          `@${m.handle}`,
                                          m.displayName,
                                        )
                                      }
                                      aria-label={`Send friend request to @${m.handle}`}
                                    >
                                      <Nt98Icon name="user-plus" size={14} />
                                      <span>+ Request</span>
                                    </button>
                                  </div>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </Match>

                      {/* SUB-VIEW 3: + ADD FRIEND (Paste link / @handle + read-only myFriendInviteUri() box) */}
                      <Match when={messagesSubTab() === 'add'}>
                        <form
                          onSubmit={(e) => void handleAddFriendSubmit(e)}
                          class="win98-outset-thin"
                          style={{
                            padding: '12px',
                            'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              'font-size': scaledPx(13),
                              'font-weight': '700',
                              color: 'var(--nt98-status-accent, #00ff66)',
                            }}
                          >
                            Add Friend via Link or @handle
                          </div>
                          <div
                            style={{
                              'font-size': scaledPx(12),
                              color: 'var(--nt98-ui-muted, #8a8a8a)',
                            }}
                          >
                            Paste a friend&apos;s agora98://friend?... invite link for pairwise
                            256-bit E2EE DMs and calls, or enter a shared server @handle.
                          </div>
                          <input
                            type="text"
                            class="win98-inset"
                            value={friendInput()}
                            onInput={(e) => setFriendInput(e.currentTarget.value)}
                            placeholder="agora98://friend?... or @handle"
                            autocomplete="off"
                            spellcheck={false}
                            aria-label="Friend invite link or handle"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              padding: '8px 10px',
                              'font-size': '16px',
                              'background-color': 'var(--nt98-ui-bg, #000000)',
                              color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                              border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            }}
                          />
                          <button
                            type="submit"
                            class="win98-btn win98-btn-green"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              'font-size': scaledPx(14),
                              'font-weight': '700',
                            }}
                          >
                            + Add Friend
                          </button>

                          <Show when={friendFeedback()}>
                            {(fb) => (
                              <div
                                style={{
                                  'font-size': scaledPx(12),
                                  color: fb().ok
                                    ? 'var(--nt98-status-accent, #00ff66)'
                                    : 'var(--nt98-status-danger, #e05252)',
                                }}
                              >
                                {fb().text}
                              </div>
                            )}
                          </Show>
                        </form>

                        <div
                          class="win98-outset-thin"
                          style={{
                            padding: '12px',
                            'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              'font-size': scaledPx(13),
                              'font-weight': '700',
                              color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                            }}
                          >
                            Your Personal Friend Invite Link
                          </div>
                          <input
                            type="text"
                            readOnly
                            class="win98-inset"
                            value={myFriendInviteUri()}
                            aria-label="Your Friend Invite Link"
                            onClick={(e) => e.currentTarget.select()}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              padding: '8px 10px',
                              'font-size': '16px',
                              'background-color': 'var(--nt98-ui-bg, #000000)',
                              color: 'var(--nt98-ui-text, #dedede)',
                              border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            }}
                          />
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              gap: '6px',
                              'font-size': scaledPx(14),
                              'font-weight': '700',
                            }}
                            onClick={() => void handleCopyFriendLink()}
                          >
                            <Nt98Icon name={copiedFriendUri() ? 'check' : 'link'} size={14} />
                            <span>
                              {copiedFriendUri() ? 'Link Copied' : 'Copy My Friend Link'}
                            </span>
                          </button>
                        </div>
                      </Match>
                    </Switch>
                  </div>
                </div>
              }
            >
              {/* Full-Screen Mobile DM Chat (Voice & Video buttons call callFriend(peer, ...) strictly!) */}
              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'column',
                  flex: '1',
                  'min-height': '0',
                }}
              >
                <header
                  style={{
                    'min-height': TOUCH_MIN,
                    padding: '4px 8px',
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: TOUCH_GAP,
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    'flex-shrink': '0',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      gap: '4px',
                      'font-size': scaledChromePx(13),
                      'font-weight': '700',
                      'flex-shrink': '0',
                    }}
                    onClick={() => {
                      setDmChatOpen(false);
                      closeDm();
                    }}
                  >
                    <Nt98Icon name="chevron-left" size={14} />
                    <span>Back</span>
                  </button>

                  <div style={{ flex: '1', 'min-width': '0', overflow: 'hidden' }}>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '6px',
                        'font-size': scaledChromePx(14),
                        'font-weight': '700',
                        color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                      }}
                    >
                      <PresenceDot
                        color={presenceColor(
                          resolvePeerPresence(activeDmPeerHandle()).online,
                          resolvePeerPresence(activeDmPeerHandle()).presenceStatus,
                        )}
                      />
                      <span
                        style={{
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        @{activeDmPeerHandle() || activeChannel().name.replace(/^@+/, '')}
                      </span>
                    </div>
                    <div
                      style={{
                        'font-size': scaledChromePx(11),
                        color: 'var(--nt98-ui-muted, #8a8a8a)',
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      {activeDmThread()?.peerDisplayName || 'Pairwise 256-Bit E2EE'}
                    </div>
                  </div>

                  <div style={{ display: 'flex', 'align-items': 'center', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                    <NotificationMuteButton
                      scope="peer"
                      targetId={activeDmPeerHandle()}
                      targetLabel={`@${activeDmPeerHandle()}`}
                      compact
                    />
                    <Show when={isFriendAccepted(activeDmPeerHandle())}>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          padding: '0 8px',
                          'font-size': scaledChromePx(12),
                        }}
                        aria-label="Voice Call"
                        title="Direct E2EE Voice Call"
                        onClick={() => {
                          const peer = activeDmPeerHandle();
                          if (peer) void startMobileFriendCall(peer, false);
                        }}
                      >
                        <Nt98Icon name="phone" size={16} />
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          padding: '0 8px',
                          'font-size': scaledChromePx(12),
                        }}
                        aria-label="Video Call"
                        title="Direct E2EE Video Call"
                        onClick={() => {
                          const peer = activeDmPeerHandle();
                          if (peer) void startMobileFriendCall(peer, true);
                        }}
                      >
                        <Nt98Icon name="video" size={16} />
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        data-testid="nt98-mobile-dm-files-btn"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          padding: '0 8px',
                          'font-size': scaledChromePx(15),
                        }}
                        aria-label="P2P Files"
                        title="Zero-Cache P2P File Share"
                        onClick={() => setActiveSheet('files')}
                      >
                        <Nt98Icon name="folder" size={16} />
                      </button>
                    </Show>
                  </div>
                </header>

                <Show when={!isFriendAccepted(activeDmPeerHandle())}>
                  <div
                    class="win98-outset-thin"
                    style={{
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-status-warn-bg)',
                      'border-bottom': '1px solid var(--nt98-status-warn-dim)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: TOUCH_GAP,
                      'font-size': scaledPx(12),
                      color: 'var(--nt98-ui-text-bright)',
                      'flex-shrink': '0',
                    }}
                  >
                    <span>
                      {getFriendshipStatus(activeDmPeerHandle()) === 'pending_incoming'
                        ? `@${activeDmPeerHandle()} sent you a friend request. Accept to enable messaging, files, and calls.`
                        : getFriendshipStatus(activeDmPeerHandle()) === 'pending_outgoing'
                          ? `Friend request sent to @${activeDmPeerHandle()}. Waiting for acceptance.`
                          : `Send and accept a friend request with @${activeDmPeerHandle()} before messaging or calling.`}
                    </span>
                    <div style={{ display: 'flex', gap: TOUCH_GAP }}>
                      <Show when={getFriendshipStatus(activeDmPeerHandle()) === 'pending_incoming'}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={{ ...TOUCH_TARGET_STYLE, flex: '1', 'font-weight': '700' }}
                          onClick={() => void acceptFriendRequest(activeDmPeerHandle())}
                        >
                          <Nt98Icon name="check" size={14} />
                          <span>Accept Request</span>
                        </button>
                        <button
                          type="button"
                          class="win98-btn win98-btn-danger"
                          style={{ ...TOUCH_TARGET_STYLE, padding: '0 12px', 'font-weight': '700' }}
                          onClick={() => void declineFriendRequest(activeDmPeerHandle())}
                        >
                          Decline
                        </button>
                      </Show>
                      <Show when={getFriendshipStatus(activeDmPeerHandle()) === 'none'}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={{ ...TOUCH_TARGET_STYLE, flex: '1', 'font-weight': '700' }}
                          onClick={() =>
                            void addFriendByInviteOrHandle(`@${activeDmPeerHandle()}`)
                          }
                        >
                          <Nt98Icon name="user-plus" size={14} />
                          <span>+ Send Friend Request</span>
                        </button>
                      </Show>
                    </div>
                  </div>
                </Show>

                <MobileChatStream
                  placeholder={
                    isFriendAccepted(activeDmPeerHandle())
                      ? `Message @${activeDmPeerHandle() || 'peer'}...`
                      : 'Accept friend request to message...'
                  }
                  compactKeyboard={keyboardOpen()}
                  disabled={!isFriendAccepted(activeDmPeerHandle())}
                />
              </div>
            </Show>
          </Match>

          {/* ================================================================
              TAB 2: SERVERS (Empty State OR Browser -> Full-Screen Channel Chat)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'servers'}>
            <Show
              when={hasAnyServer()}
              fallback={
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1',
                    'min-height': '0',
                  }}
                >
                  <header
                    style={{
                      'min-height': TOUCH_MIN,
                      padding: '6px 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <strong
                      style={{
                        color: 'var(--nt98-status-accent, #00ff66)',
                        'font-size': scaledChromePx(15),
                      }}
                    >
                      Encrypted Servers
                    </strong>
                  </header>

                  <div
                    style={{
                      flex: '1',
                      padding: '14px',
                      display: 'flex',
                      'flex-direction': 'column',
                      'justify-content': 'center',
                    }}
                  >
                    <div
                      class="win98-outset"
                      style={{
                        padding: '18px 14px',
                        'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '12px',
                        'text-align': 'center',
                      }}
                    >
                      <strong
                        style={{
                          'font-size': scaledPx(16),
                          color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                        }}
                      >
                        No servers yet
                      </strong>
                      <div
                        style={{
                          'font-size': scaledPx(13),
                          color: 'var(--nt98-ui-muted, #8a8a8a)',
                        }}
                      >
                        Create your own private end-to-end encrypted server in 1 tap, or paste a
                        friend&apos;s agora98:// invite link to join theirs. Nothing is ever stored
                        in the cloud.
                      </div>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: TOUCH_GAP }}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={{
                            ...TOUCH_TARGET_STYLE,
                            'font-size': scaledPx(14),
                            'font-weight': '700',
                          }}
                          onClick={() => openGettingStartedModal('create')}
                        >
                          + Create Server
                        </button>
                        <button
                          type="button"
                          class="win98-btn"
                          style={{
                            ...TOUCH_TARGET_STYLE,
                            'font-size': scaledPx(14),
                            'font-weight': '700',
                          }}
                          onClick={() => openGettingStartedModal('join')}
                        >
                          Join Friend&apos;s Server
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              }
            >
              <Show
                when={serverChatOpen()}
                fallback={
                  /* Server & Channel Browser */
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      flex: '1',
                      'min-height': '0',
                    }}
                  >
                    {/* Horizontal 48px Server Pill Switcher + Create / Join */}
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: TOUCH_GAP,
                        padding: '8px',
                        'overflow-x': 'auto',
                        'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                        'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                        'flex-shrink': '0',
                      }}
                    >
                      <For each={servers()}>
                        {(srv) => {
                          const active = () => activeServerId() === srv.id;
                          return (
                            <button
                              type="button"
                              class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                              style={{
                                ...TOUCH_TARGET_STYLE,
                                padding: '0 12px',
                                'font-size': scaledChromePx(13),
                                'font-weight': '700',
                                'flex-shrink': '0',
                                'border-bottom': active()
                                  ? '2px solid var(--nt98-status-accent, #00ff66)'
                                  : undefined,
                              }}
                              onClick={() => {
                                closeDm();
                                selectServer(srv.id);
                              }}
                            >
                              {srv.shortTag} · {srv.name}
                            </button>
                          );
                        }}
                      </For>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          padding: '0 12px',
                          'font-size': scaledChromePx(13),
                          'flex-shrink': '0',
                        }}
                        onClick={() => openGettingStartedModal('create')}
                      >
                        + Create / Join
                      </button>
                    </div>

                    {/* Active Server Summary, Channels & Voice Rooms */}
                    <div
                      style={{
                        flex: '1',
                        'overflow-y': 'auto',
                        'overflow-x': 'hidden',
                        padding: '10px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '12px',
                      }}
                    >
                      <div
                        class="win98-outset-thin"
                        style={{
                          padding: '10px',
                          'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: TOUCH_GAP,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div style={{ 'min-width': '0', flex: '1' }}>
                            <div
                              style={{
                                'font-size': scaledPx(15),
                                'font-weight': '700',
                                color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                overflow: 'hidden',
                                'text-overflow': 'ellipsis',
                                'white-space': 'nowrap',
                              }}
                            >
                              {activeServer().name}
                            </div>
                            <div
                              style={{
                                'font-size': scaledPx(11),
                                color: 'var(--nt98-ui-muted, #8a8a8a)',
                              }}
                            >
                              {onlineServerMembers().length} online ·{' '}
                              {serverMembersDirectory().length} total members
                            </div>
                            <div
                              style={{
                                display: 'flex',
                                'align-items': 'center',
                                gap: '6px',
                                'flex-wrap': 'wrap',
                                'margin-top': '4px',
                                'font-size': scaledPx(11),
                              }}
                            >
                              <span
                                class={`nt98-badge ${
                                  activeServerRelaySlotStatus().mode === 'LIVE'
                                    ? 'nt98-badge-green'
                                    : 'nt98-badge-amber'
                                }`}
                              >
                                {activeServerRelaySlotStatus().mode === 'LIVE'
                                  ? activeServerRelaySlotStatus().role === 'server'
                                    ? 'HOST RELAY LIVE'
                                    : 'RELAY LIVE'
                                  : activeServerRelaySlotStatus().connecting
                                    ? 'CONNECTING...'
                                    : 'HOST OFFLINE · RECONNECTING'}
                              </span>
                              <code
                                style={{
                                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                                  'word-break': 'break-all',
                                }}
                              >
                                {activeServerRelaySlotStatus().relayUrl}
                              </code>
                            </div>
                          </div>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              padding: '0 10px',
                              gap: '5px',
                              'font-size': scaledChromePx(12),
                              'flex-shrink': '0',
                            }}
                            onClick={() => setActiveSheet('members')}
                          >
                            <Nt98Icon name="users" size={14} />
                            <span>Members ({serverMembersDirectory().length})</span>
                          </button>
                        </div>

                        {/* Consolidated Server Invite, Mute & Two-Tap Leave Server */}
                        <div style={{ display: 'flex', 'align-items': 'center', gap: TOUCH_GAP, 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              flex: '1',
                              'font-size': scaledChromePx(12),
                              'font-weight': '700',
                            }}
                            onClick={() => setRelayModalOpen(true)}
                          >
                            + Invite
                          </button>
                          <NotificationMuteButton
                            scope="server"
                            targetId={activeServer().id}
                            targetLabel={activeServer().name}
                            align="left"
                          />
                          <Show
                            when={confirmLeaveServer()}
                            fallback={
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  padding: '0 10px',
                                  'font-size': scaledChromePx(12),
                                }}
                                onClick={() => setConfirmLeaveServer(true)}
                              >
                                Leave Server
                              </button>
                            }
                          >
                            <button
                              type="button"
                              class="win98-btn win98-btn-danger"
                              style={{
                                ...TOUCH_TARGET_STYLE,
                                padding: '0 10px',
                                'font-size': scaledChromePx(12),
                                'font-weight': '700',
                              }}
                              onClick={() => {
                                setConfirmLeaveServer(false);
                                deleteOrLeaveServer(activeServer().id);
                              }}
                            >
                              Confirm Leave
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{
                                ...TOUCH_TARGET_STYLE,
                                padding: '0 10px',
                                'font-size': scaledChromePx(12),
                              }}
                              onClick={() => setConfirmLeaveServer(false)}
                            >
                              Cancel
                            </button>
                          </Show>
                        </div>
                      </div>

                      {/* Inline Create Channel / Voice Room Form */}
                      <Show when={createServerItemKind() !== null}>
                        <form
                          onSubmit={handleSubmitServerItem}
                          class="win98-outset-thin"
                          style={{
                            padding: '10px',
                            'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              'font-size': scaledPx(13),
                              'font-weight': '700',
                              color: 'var(--nt98-status-accent, #00ff66)',
                            }}
                          >
                            {createServerItemKind() === 'text'
                              ? 'Create Encrypted #Channel'
                              : 'Create Voice & Video Room'}
                          </div>
                          <input
                            type="text"
                            class="win98-inset"
                            value={createItemName()}
                            onInput={(e) => setCreateItemName(e.currentTarget.value)}
                            placeholder={
                              createServerItemKind() === 'text' ? 'channel-name' : 'Voice Room Name'
                            }
                            aria-label="New channel or room name"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              'font-size': '16px',
                              padding: '8px 10px',
                              'background-color': 'var(--nt98-ui-bg, #000000)',
                              color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                              border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            }}
                          />
                          <Show when={createServerItemKind() === 'text'}>
                            <input
                              type="text"
                              class="win98-inset"
                              value={createItemTopic()}
                              onInput={(e) => setCreateItemTopic(e.currentTarget.value)}
                              placeholder="Topic (optional)"
                              aria-label="Channel topic"
                              style={{
                                ...TOUCH_TARGET_STYLE,
                                width: '100%',
                                'font-size': '16px',
                                padding: '8px 10px',
                                'background-color': 'var(--nt98-ui-bg, #000000)',
                                color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                              }}
                            />
                          </Show>
                          <div style={{ display: 'flex', gap: TOUCH_GAP }}>
                            <button
                              type="submit"
                              class="win98-btn win98-btn-green"
                              style={{
                                ...TOUCH_TARGET_STYLE,
                                flex: '1',
                                'font-size': scaledPx(13),
                                'font-weight': '700',
                              }}
                            >
                              Create
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ ...TOUCH_TARGET_STYLE, flex: '1', 'font-size': scaledPx(13) }}
                              onClick={() => setCreateServerItemKind(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      </Show>

                      {/* TEXT CHANNELS */}
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: TOUCH_GAP }}>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              'font-size': scaledPx(11),
                              'font-weight': '700',
                              color: 'var(--nt98-ui-muted, #8a8a8a)',
                              'letter-spacing': '0.5px',
                            }}
                          >
                            TEXT CHANNELS ({activeServer().textChannels.length})
                          </div>
                          <button
                            type="button"
                            class={`win98-btn ${createServerItemKind() === 'text' ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              padding: '0 10px',
                              'font-size': scaledChromePx(12),
                            }}
                            onClick={() => {
                              setCreateItemName('');
                              setCreateItemTopic('');
                              setCreateServerItemKind((cur) => (cur === 'text' ? null : 'text'));
                            }}
                          >
                            + Channel
                          </button>
                        </div>
                        <For each={activeServer().textChannels}>
                          {(ch, idx) => (
                            <div style={{ display: 'flex', gap: TOUCH_GAP, 'align-items': 'stretch' }}>
                              <button
                                type="button"
                                class="win98-outset-thin"
                                onClick={() => {
                                  closeDm();
                                  selectChannel(ch.id);
                                  setServerChatOpen(true);
                                }}
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  flex: '1',
                                  padding: '8px 12px',
                                  display: 'flex',
                                  'align-items': 'center',
                                  'justify-content': 'space-between',
                                  gap: '8px',
                                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                                  color: 'var(--nt98-ui-text, #dedede)',
                                  'font-size': scaledPx(14),
                                  'font-weight': '700',
                                  'text-align': 'left',
                                  cursor: 'pointer',
                                }}
                              >
                                <span
                                  style={{
                                    color: 'var(--nt98-status-accent, #00ff66)',
                                    overflow: 'hidden',
                                    'text-overflow': 'ellipsis',
                                    'white-space': 'nowrap',
                                  }}
                                >
                                  # {ch.name}
                                </span>
                                <span
                                  style={{
                                    'font-size': scaledPx(11),
                                    color: 'var(--nt98-ui-muted, #8a8a8a)',
                                    'flex-shrink': '0',
                                  }}
                                >
                                  E2EE
                                </span>
                              </button>
                              <Show when={idx() > 0}>
                                <Show
                                  when={confirmDeleteItemId() === ch.id}
                                  fallback={
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      style={{
                                        ...TOUCH_TARGET_STYLE,
                                        'font-size': scaledChromePx(14),
                                      }}
                                      aria-label={`Delete #${ch.name}`}
                                      onClick={() => setConfirmDeleteItemId(ch.id)}
                                    >
                                      <Nt98Icon name="x" size={14} />
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="win98-btn win98-btn-danger"
                                    style={{
                                      ...TOUCH_TARGET_STYLE,
                                      padding: '0 10px',
                                      'font-size': scaledChromePx(12),
                                      'font-weight': '700',
                                    }}
                                    onClick={() => {
                                      setConfirmDeleteItemId(null);
                                      void deleteTextChannel(ch.id);
                                    }}
                                  >
                                    Del?
                                  </button>
                                </Show>
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>

                      {/* VOICE & VIDEO ROOMS (with live connected occupants rendered inline under each room!) */}
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: TOUCH_GAP }}>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              'font-size': scaledPx(11),
                              'font-weight': '700',
                              color: 'var(--nt98-ui-muted, #8a8a8a)',
                              'letter-spacing': '0.5px',
                            }}
                          >
                            VOICE &amp; VIDEO ROOMS (
                            {mediaEncryptionMode() === 'sframe-e2ee'
                              ? 'SFRAME E2EE'
                              : mediaEncryptionMode() === 'sframe-blocked'
                                ? 'E2EE BLOCKED'
                                : 'DTLS-SRTP ONLY'}
                            )
                          </div>
                          <button
                            type="button"
                            class={`win98-btn ${createServerItemKind() === 'voice' ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              padding: '0 10px',
                              'font-size': scaledChromePx(12),
                            }}
                            onClick={() => {
                              setCreateItemName('');
                              setCreateServerItemKind((cur) => (cur === 'voice' ? null : 'voice'));
                            }}
                          >
                            + Voice
                          </button>
                        </div>

                        <For each={activeServer().voiceRooms}>
                          {(room, idx) => {
                            const isHere = () => connectedVoiceRoomId() === room.id;
                            const occupants = () => voiceRoomOccupants(room.id);
                            return (
                              <div
                                style={{
                                  display: 'flex',
                                  'flex-direction': 'column',
                                  gap: TOUCH_GAP,
                                }}
                              >
                                <div
                                  style={{ display: 'flex', gap: TOUCH_GAP, 'align-items': 'stretch' }}
                                >
                                  <button
                                    type="button"
                                    class={`win98-outset-thin ${isHere() ? 'win98-btn-green' : ''}`}
                                    onClick={() => {
                                      if (!isHere()) void toggleVoiceRoom(room.id);
                                      setMobileCallSheetExpanded(true);
                                    }}
                                    style={{
                                      flex: '1',
                                      'min-width': TOUCH_MIN,
                                      'min-height': '52px',
                                      padding: '8px 12px',
                                      display: 'flex',
                                      'align-items': 'center',
                                      'justify-content': 'space-between',
                                      gap: '8px',
                                      'background-color': isHere()
                                        ? 'var(--nt98-status-accent-bg, #041d0e)'
                                        : 'var(--nt98-ui-panel, #0d0d0d)',
                                      color: isHere()
                                        ? 'var(--nt98-status-accent, #00ff66)'
                                        : 'var(--nt98-ui-text, #dedede)',
                                      'font-size': scaledPx(14),
                                      'font-weight': '700',
                                      'text-align': 'left',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    <span
                                      style={{
                                        overflow: 'hidden',
                                        'text-overflow': 'ellipsis',
                                        'white-space': 'nowrap',
                                      }}
                                    >
                                      <Nt98Icon
                                        name="speaker"
                                        size={14}
                                        style={{ 'margin-right': '6px' }}
                                      />
                                      {room.name}
                                    </span>
                                    <span
                                      style={{
                                        'font-size': scaledPx(11),
                                        'flex-shrink': '0',
                                        color: isHere()
                                          ? 'var(--nt98-status-accent, #00ff66)'
                                          : 'var(--nt98-ui-muted, #8a8a8a)',
                                      }}
                                    >
                                      {isHere()
                                        ? 'Connected · Open Stage'
                                        : `${occupants().length} connected`}
                                    </span>
                                  </button>

                                  <Show when={isHere()}>
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-danger"
                                      style={{
                                        'min-width': TOUCH_MIN,
                                        'min-height': '52px',
                                        padding: '0 10px',
                                        'font-size': scaledChromePx(12),
                                        'font-weight': '700',
                                        'flex-shrink': '0',
                                      }}
                                      onClick={() => hangUpCall()}
                                      aria-label={`Leave ${room.name}`}
                                    >
                                      Leave
                                    </button>
                                  </Show>

                                  <Show when={idx() > 0 && !isHere()}>
                                    <Show
                                      when={confirmDeleteItemId() === room.id}
                                      fallback={
                                        <button
                                          type="button"
                                          class="win98-btn"
                                          style={{
                                            'min-width': TOUCH_MIN,
                                            'min-height': '52px',
                                            'font-size': scaledChromePx(14),
                                          }}
                                          aria-label={`Delete ${room.name}`}
                                          onClick={() => setConfirmDeleteItemId(room.id)}
                                        >
                                          <Nt98Icon name="x" size={14} />
                                        </button>
                                      }
                                    >
                                      <button
                                        type="button"
                                        class="win98-btn win98-btn-danger"
                                        style={{
                                          'min-width': TOUCH_MIN,
                                          'min-height': '52px',
                                          padding: '0 10px',
                                          'font-size': scaledChromePx(12),
                                          'font-weight': '700',
                                        }}
                                        onClick={() => {
                                          setConfirmDeleteItemId(null);
                                          void deleteVoiceRoom(room.id);
                                        }}
                                      >
                                        Del?
                                      </button>
                                    </Show>
                                  </Show>
                                </div>

                                {/* Live Connected Occupants Rendered Inline Under Each Room */}
                                <Show when={occupants().length > 0}>
                                  <div
                                    class="win98-inset"
                                    style={{
                                      'margin-left': '12px',
                                      padding: '6px 8px',
                                      'background-color': 'var(--nt98-ui-bg, #000000)',
                                      'border-left': '2px solid var(--nt98-status-accent, #00ff66)',
                                      display: 'flex',
                                      'flex-direction': 'column',
                                      gap: '4px',
                                    }}
                                  >
                                    <For each={occupants()}>
                                      {(occ) => (
                                        <div
                                          style={{
                                            display: 'flex',
                                            'align-items': 'center',
                                            'justify-content': 'space-between',
                                            gap: '8px',
                                            'font-size': scaledPx(12),
                                          }}
                                        >
                                          <div
                                            style={{
                                              display: 'flex',
                                              'align-items': 'center',
                                              gap: '6px',
                                              'min-width': '0',
                                            }}
                                          >
                                            <PresenceDot
                                              color={
                                                occ.speaking
                                                  ? 'var(--nt98-status-accent, #00ff66)'
                                                  : 'var(--nt98-ui-muted, #8a8a8a)'
                                              }
                                              size={8}
                                            />
                                            <span
                                              style={{
                                                color: occ.speaking
                                                  ? 'var(--nt98-status-accent, #00ff66)'
                                                  : 'var(--nt98-ui-text, #dedede)',
                                                'font-weight': occ.speaking ? '700' : '400',
                                                overflow: 'hidden',
                                                'text-overflow': 'ellipsis',
                                                'white-space': 'nowrap',
                                              }}
                                            >
                                              @{occ.handle}
                                            </span>
                                          </div>
                                          <div
                                            style={{
                                              display: 'inline-flex',
                                              'align-items': 'center',
                                              gap: '5px',
                                              color: 'var(--nt98-ui-muted, #8a8a8a)',
                                              'flex-shrink': '0',
                                            }}
                                          >
                                            <Show
                                              when={
                                                occ.handle.toLowerCase() !==
                                                  localHandle().toLowerCase() &&
                                                getPeerAudioPref(occ.handle).muted
                                              }
                                            >
                                              <Nt98Icon name="speaker-off" size={12} />
                                            </Show>
                                            <Show when={occ.micMuted}>
                                              <Nt98Icon name="mic-off" size={12} />
                                            </Show>
                                            <Show when={occ.cameraOn}>
                                              <Nt98Icon name="video" size={12} />
                                            </Show>
                                            <Show when={occ.screenOn}>
                                              <Nt98Icon name="monitor-live" size={12} />
                                            </Show>
                                          </div>
                                        </div>
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  </div>
                }
              >
                {/* Full-Screen Mobile Channel Chat */}
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1',
                    'min-height': '0',
                  }}
                >
                  <header
                    style={{
                      'min-height': TOUCH_MIN,
                      padding: '4px 8px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: TOUCH_GAP,
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <button
                      type="button"
                      class="win98-btn"
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        padding: '0 10px',
                        gap: '4px',
                        'font-size': scaledChromePx(13),
                        'font-weight': '700',
                        'flex-shrink': '0',
                      }}
                      onClick={() => setServerChatOpen(false)}
                    >
                      <Nt98Icon name="chevron-left" size={14} />
                      <span>Channels</span>
                    </button>
                    <div style={{ flex: '1', 'min-width': '0', overflow: 'hidden' }}>
                      <div
                        style={{
                          'font-size': scaledChromePx(14),
                          'font-weight': '700',
                          color: 'var(--nt98-status-accent, #00ff66)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        #{activeChannel().name}
                      </div>
                      <div
                        style={{
                          'font-size': scaledChromePx(11),
                          color: 'var(--nt98-ui-muted, #8a8a8a)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                        title={
                          activeChannel().topic
                            ? `${activeServer().name} — ${activeChannel().topic}`
                            : activeServer().name
                        }
                      >
                        {activeServer().name}
                        {activeChannel().topic ? ` · ${activeChannel().topic}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', 'align-items': 'center', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                      <NotificationMuteButton
                        scope="channel"
                        targetId={activeChannel().id}
                        targetLabel={`#${activeChannel().name}`}
                        compact
                      />
                      <button
                        type="button"
                        class="win98-btn"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          padding: '0 8px',
                          gap: '4px',
                          'font-size': scaledChromePx(12),
                        }}
                        aria-label={`Server Members (${serverMembersDirectory().length})`}
                        onClick={() => setActiveSheet('members')}
                      >
                        <Nt98Icon name="users" size={14} />
                        <span>({serverMembersDirectory().length})</span>
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{
                          ...TOUCH_TARGET_STYLE,
                          'font-size': scaledChromePx(15),
                        }}
                        aria-label="P2P Files"
                        title="Zero-Cache P2P File Share"
                        onClick={() => setActiveSheet('files')}
                      >
                        <Nt98Icon name="folder" size={16} />
                      </button>
                    </div>
                  </header>

                  <MobileChatStream
                    placeholder={`Message #${activeChannel().name}...`}
                    compactKeyboard={keyboardOpen()}
                  />
                </div>
              </Show>
            </Show>
          </Match>

          {/* ================================================================
              TAB 3: YOU (Clean Operator Card, Presence, UI Scale/Theme & Settings)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'you'}>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                flex: '1',
                'min-height': '0',
              }}
            >
              <header
                style={{
                  'min-height': TOUCH_MIN,
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                  'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                  'flex-shrink': '0',
                }}
              >
                <strong
                  style={{
                    color: 'var(--nt98-status-accent, #00ff66)',
                    'font-size': scaledChromePx(15),
                  }}
                >
                  You
                </strong>
                <span
                  style={{
                    'font-size': scaledChromePx(11),
                    color: 'var(--nt98-ui-muted, #8a8a8a)',
                  }}
                >
                  AGORA98 v{APP_VERSION}
                </span>
              </header>

              <div
                style={{
                  flex: '1',
                  'overflow-y': 'auto',
                  'overflow-x': 'hidden',
                  padding: '10px',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '12px',
                }}
              >
                {/* Card 1: Clean Operator Summary Card + Live 4-Way Presence Selector */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
                    <div
                      style={{
                        width: '48px',
                        height: '48px',
                        'background-color': userProfile().avatarColor || '#2bd968',
                        color: '#000000',
                        'font-weight': '700',
                        'font-size': scaledPx(18),
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'center',
                        'flex-shrink': '0',
                      }}
                    >
                      {initialsOf(userProfile().displayName || userProfile().handle)}
                    </div>
                    <div style={{ 'min-width': '0', flex: '1' }}>
                      <div
                        style={{
                          'font-size': scaledPx(15),
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        {userProfile().displayName || 'Operator'}
                      </div>
                      <div
                        style={{
                          'font-size': scaledPx(12),
                          color: 'var(--nt98-ui-muted, #8a8a8a)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        <PresenceDot
                          color={presenceColor(
                            (userProfile().presenceStatus ?? 'online') !== 'invisible',
                            userProfile().presenceStatus ?? 'online',
                          )}
                          size={8}
                        />{' '}
                        @{userProfile().handle} · {userProfile().statusText || 'Online'}
                      </div>
                      <Show when={userProfile().bio}>
                        <div
                          style={{
                            'font-size': scaledPx(12),
                            color: 'var(--nt98-ui-text, #dedede)',
                            'margin-top': '4px',
                            'word-break': 'break-word',
                          }}
                        >
                          {userProfile().bio}
                        </div>
                      </Show>
                    </div>
                  </div>

                  {/* Live 4-Way Presence Status Pill Selector */}
                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': `repeat(4, minmax(${TOUCH_MIN}, 1fr))`,
                      gap: TOUCH_GAP,
                    }}
                  >
                    <For each={PRESENCE_OPTIONS}>
                      {(opt) => {
                        const isSelected = () =>
                          (userProfile().presenceStatus ?? 'online') === opt.id;
                        return (
                          <button
                            type="button"
                            aria-pressed={isSelected()}
                            class={`win98-btn ${isSelected() ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              padding: '0 4px',
                              gap: '4px',
                              'font-size': scaledChromePx(11),
                              'font-weight': isSelected() ? '700' : '400',
                            }}
                            onClick={() => handleSelectMyPresence(opt.id)}
                          >
                            <PresenceDot color={opt.color} size={8} />
                            <span
                              style={{
                                overflow: 'hidden',
                                'text-overflow': 'ellipsis',
                                'white-space': 'nowrap',
                              }}
                            >
                              {opt.label}
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>

                  <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-wrap': 'wrap' }}>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        flex: '1',
                        gap: '6px',
                        'font-size': scaledPx(13),
                        'font-weight': '700',
                      }}
                      onClick={() => void handleCopyFriendLink()}
                    >
                      <Nt98Icon name={copiedFriendUri() ? 'check' : 'link'} size={14} />
                      <span>
                        {copiedFriendUri() ? 'Copied Link' : 'Copy My Friend Link'}
                      </span>
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{
                        ...TOUCH_TARGET_STYLE,
                        flex: '1',
                        gap: '6px',
                        'font-size': scaledPx(13),
                        'font-weight': '700',
                      }}
                      onClick={() => openSettingsModal('profile')}
                    >
                      <Nt98Icon name="user" size={14} />
                      <span>Edit Profile &amp; Backup</span>
                    </button>
                  </div>
                </div>

                {/* Card 2: Quick UI Scale (class="nt98-range") & Theme Selector */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    UI Scale ({Math.round(uiScale() * 100)}%) &amp; Theme
                  </div>
                  <input
                    type="range"
                    class="nt98-range"
                    min={80}
                    max={150}
                    step={5}
                    value={Math.round(uiScale() * 100)}
                    onInput={(e) => setUiScale(Number(e.currentTarget.value) / 100)}
                    aria-label="Global UI Scale"
                    style={{ ...TOUCH_TARGET_STYLE, width: '100%' }}
                  />
                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': `repeat(4, minmax(${TOUCH_MIN}, 1fr))`,
                      gap: TOUCH_GAP,
                    }}
                  >
                    <For each={SCALE_PRESETS}>
                      {(sc) => (
                        <button
                          type="button"
                          class={`win98-btn ${Math.abs(uiScale() - sc) < 0.01 ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            ...TOUCH_TARGET_STYLE,
                            'font-size': scaledChromePx(12),
                          }}
                          onClick={() => setUiScale(sc)}
                        >
                          {Math.round(sc * 100)}%
                        </button>
                      )}
                    </For>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': `repeat(2, minmax(${TOUCH_MIN}, 1fr))`,
                      gap: TOUCH_GAP,
                    }}
                  >
                    <For each={MOBILE_THEME_PRESETS}>
                      {(th) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().themePreset === th.id ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            ...TOUCH_TARGET_STYLE,
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'font-size': scaledChromePx(12),
                          }}
                          onClick={() => updateUserPrefs({ themePreset: th.id })}
                        >
                          {th.label}
                        </button>
                      )}
                    </For>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': `repeat(3, minmax(${TOUCH_MIN}, 1fr))`,
                      gap: TOUCH_GAP,
                    }}
                  >
                    <For each={MOBILE_ACCENT_OPTIONS}>
                      {(acc) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().accentIntensity === acc.id ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            ...TOUCH_TARGET_STYLE,
                            'font-size': scaledChromePx(12),
                          }}
                          onClick={() => updateUserPrefs({ accentIntensity: acc.id })}
                        >
                          Accent: {acc.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                {/* Card 3: Single-Tap Settings, Setup & Diagnostics Launchers */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: TOUCH_GAP,
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    Settings &amp; Diagnostics
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'font-weight': '700',
                      'text-align': 'left',
                    }}
                    onClick={() => openSettingsModal('audio-video')}
                  >
                    <Nt98Icon name="mic" size={15} />
                    <span>Audio, Camera &amp; DSP Settings</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'text-align': 'left',
                    }}
                    onClick={() => openSettingsModal('notifications')}
                  >
                    <Nt98Icon name="bell" size={15} />
                    <span>Notifications &amp; Mute Rules</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'text-align': 'left',
                    }}
                    onClick={() => openSettingsModal('appearance')}
                  >
                    <Nt98Icon name="settings" size={15} />
                    <span>Appearance &amp; Typography</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'text-align': 'left',
                    }}
                    onClick={() => openSettingsModal('network')}
                  >
                    <Nt98Icon name="server" size={15} />
                    <span>Relay &amp; Network ({relayStatus().mode})</span>
                  </button>
                  <button
                    type="button"
                    class={`win98-btn ${updateCheckState()?.updateAvailable ? 'win98-btn-green' : ''}`}
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'font-weight': updateCheckState()?.updateAvailable ? '700' : undefined,
                      'text-align': 'left',
                    }}
                    onClick={() => openSettingsModal('updates')}
                  >
                    <Nt98Icon name="monitor" size={15} />
                    <span>
                      App Updates (v{APP_VERSION}
                      {updateCheckState()?.updateAvailable ? ' · Update Ready' : ''})
                    </span>
                  </button>

                  {/* Android OTA APK Update Segmented Win98 Progress Bar (20 solid blocks, no gradients) */}
                  <Show when={apkUpdateProgress()}>
                    {(prog) => (
                      <div
                        data-testid="nt98-apk-progress"
                        class="win98-inset"
                        style={{
                          padding: '10px',
                          'background-color': 'var(--nt98-ui-bg, #060606)',
                          border: '1px solid var(--nt98-ui-bevel-hi, #5e5e5e)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: TOUCH_GAP,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                            'font-size': scaledPx(12),
                            'font-weight': '700',
                            color:
                              prog().phase === 'error'
                                ? 'var(--nt98-status-danger, #f26666)'
                                : prog().phase === 'permission_required'
                                  ? 'var(--nt98-status-warn, #d4a238)'
                                  : prog().phase === 'ready' || prog().phase === 'done'
                                    ? 'var(--nt98-status-accent, #3ec96b)'
                                    : 'var(--nt98-ui-text-bright, #f2f2f2)',
                          }}
                        >
                          <span style={{ 'word-break': 'break-word' }}>{apkPhaseText()}</span>
                          <span style={{ 'flex-shrink': '0' }}>{apkProgressPct()}%</span>
                        </div>

                        <div
                          role="progressbar"
                          aria-label="APK update progress"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={apkProgressPct()}
                          style={{
                            display: 'grid',
                            'grid-template-columns': 'repeat(20, minmax(0, 1fr))',
                            gap: '2px',
                            padding: '3px',
                            height: '20px',
                            'background-color': 'var(--nt98-bg-abyss, #000000)',
                            border: '1px solid var(--nt98-ui-bevel-mid, #333333)',
                          }}
                        >
                          <For each={APK_PROGRESS_SEGMENTS}>
                            {(segIdx) => (
                              <div
                                aria-hidden="true"
                                style={{
                                  'background-color':
                                    segIdx < apkFilledBlocks()
                                      ? prog().phase === 'error'
                                        ? 'var(--nt98-status-danger, #f26666)'
                                        : 'var(--nt98-status-accent, #3ec96b)'
                                      : 'var(--nt98-ui-gunmetal, #161616)',
                                }}
                              />
                            )}
                          </For>
                        </div>

                        <Show
                          when={
                            prog().phase === 'ready' ||
                            prog().phase === 'permission_required' ||
                            prog().phase === 'done'
                          }
                        >
                          <button
                            type="button"
                            data-testid="nt98-apk-install-btn"
                            class="win98-btn win98-btn-green"
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              width: '100%',
                              padding: '0 12px',
                              gap: '6px',
                              'font-size': scaledPx(13),
                              'font-weight': '700',
                            }}
                            onClick={() => {
                              if (typeof window !== 'undefined') {
                                const androidBridge = (
                                  window as unknown as {
                                    __NT98_ANDROID__?: { installPendingApk?: () => unknown };
                                  }
                                ).__NT98_ANDROID__;
                                if (typeof androidBridge?.installPendingApk === 'function') {
                                  try {
                                    androidBridge.installPendingApk();
                                  } catch {
                                    // Ignore bridge error in browser preview
                                  }
                                } else {
                                  window.dispatchEvent(new CustomEvent('nt98:apk-install-request'));
                                }
                              }
                            }}
                          >
                            <Nt98Icon name="check" size={14} />
                            <span>Install</span>
                          </button>
                        </Show>
                      </div>
                    )}
                  </Show>

                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'text-align': 'left',
                    }}
                    onClick={() => openGettingStartedModal('setup')}
                  >
                    <Nt98Icon name="users" size={15} />
                    <span>Quick Guide &amp; Auto-Setup</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      width: '100%',
                      padding: '0 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'flex-start',
                      gap: '8px',
                      'font-size': scaledPx(13),
                      'text-align': 'left',
                    }}
                    onClick={() => setCryptoModalOpen(true)}
                  >
                    <Nt98Icon name="lock" size={15} />
                    <span>Crypto &amp; Wire Inspector</span>
                  </button>
                </div>
              </div>
            </div>
          </Match>
        </Switch>
      </div>

      {/* ====================================================================
          PERSISTENT 48PX ACTIVE MINI-CALL BAR (Docked Directly Above 3-Tab Nav)
          Valid flat sibling buttons (expand + audio route + mute + separated End)
         ==================================================================== */}
      <Show when={showMiniCallBar()}>
        <div
          class="nt98-mobile-mini-call-bar"
          data-testid="nt98-mobile-mini-call-bar"
          style={{
            'min-height': TOUCH_MIN,
            'padding-top': '4px',
            'padding-bottom': '8px',
            'padding-left': '8px',
            'padding-right': '8px',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: TOUCH_GAP,
            'background-color': 'var(--nt98-status-accent-bg, #041d0e)',
            'border-top': '2px solid var(--nt98-status-accent, #00ff66)',
            color: 'var(--nt98-status-accent, #00ff66)',
            'flex-shrink': '0',
          }}
        >
          <button
            type="button"
            data-testid="nt98-mini-call-expand"
            aria-label={`Expand call stage: ${miniCallBarLabel()}`}
            onClick={() => setMobileCallSheetExpanded(true)}
            style={{
              ...TOUCH_TARGET_STYLE,
              flex: '1',
              padding: '0 6px',
              display: 'flex',
              'align-items': 'center',
              gap: '6px',
              background: 'transparent',
              border: 'none',
              color: 'inherit',
              'font-family': 'inherit',
              'font-size': scaledChromePx(12),
              'font-weight': '700',
              'text-align': 'left',
              overflow: 'hidden',
              cursor: 'pointer',
            }}
          >
            <PresenceDot color="var(--nt98-status-accent, #00ff66)" size={8} />
            <span
              style={{
                flex: '1',
                'min-width': '0',
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'white-space': 'nowrap',
              }}
            >
              {miniCallBarLabel()}
            </span>
          </button>

          <button
            type="button"
            data-testid="nt98-mini-call-route"
            class="win98-btn"
            style={{
              ...TOUCH_TARGET_STYLE,
              padding: isNarrowUnder400() ? '0 8px' : '0 10px',
              gap: '4px',
              'font-size': scaledChromePx(11),
              'flex-shrink': '0',
            }}
            aria-label={`Audio output route: ${audioRouteLabel(androidAudioRoute())}`}
            onClick={() => {
              void cycleAndroidAudioRoute();
            }}
          >
            <Nt98Icon name="speaker" size={14} />
            <Show when={!isNarrowUnder400()}>
              <span>{audioRouteCompactLabel(androidAudioRoute())}</span>
            </Show>
          </button>

          <button
            type="button"
            data-testid="nt98-mini-call-mute"
            aria-pressed={deviceState().micMuted}
            aria-label={deviceState().micMuted ? 'Unmute microphone' : 'Mute microphone'}
            class={`win98-btn ${deviceState().micMuted ? 'win98-btn-amber is-active' : ''}`}
            style={{
              ...TOUCH_TARGET_STYLE,
              padding: '0 8px',
              'font-size': scaledChromePx(11),
              'flex-shrink': '0',
            }}
            onClick={() => {
              toggleMicMute();
            }}
          >
            {deviceState().micMuted ? 'Unmute' : 'Mute'}
          </button>

          <span
            aria-hidden="true"
            style={{
              width: '1px',
              'align-self': 'stretch',
              margin: '6px 0',
              'background-color': 'var(--nt98-ui-bevel-hi, #5e5e5e)',
              'flex-shrink': '0',
            }}
          />

          <button
            type="button"
            data-testid="nt98-mini-call-end"
            aria-label="End call"
            class="win98-btn win98-btn-danger"
            style={{
              ...TOUCH_TARGET_STYLE,
              padding: '0 10px',
              'font-size': scaledChromePx(11),
              'font-weight': '700',
              'flex-shrink': '0',
            }}
            onClick={() => {
              hangUpCall();
            }}
          >
            End
          </button>
        </div>
      </Show>

      {/* ====================================================================
          UNIFIED 3-TAB MOBILE BOTTOM NAVIGATION BAR (Messages | Servers | You)
          Hidden automatically whenever soft keyboard is open on ANY tab!
         ==================================================================== */}
      <nav
        aria-label="Mobile Navigation"
        style={{
          display: keyboardOpen() ? 'none' : 'grid',
          'grid-template-columns': `repeat(3, minmax(${TOUCH_MIN}, 1fr))`,
          gap: TOUCH_GAP,
          'padding-left': '8px',
          'padding-right': '8px',
          'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
          'border-top': '2px solid var(--nt98-ui-bevel-hi, #383838)',
          'padding-bottom': 'env(safe-area-inset-bottom, 0px)',
          'flex-shrink': '0',
        }}
      >
        <For each={NAV_TABS}>
          {(tab) => {
            const active = () => mobileActiveTab() === tab.id;
            return (
              <button
                type="button"
                aria-current={active() ? 'page' : undefined}
                onClick={() => {
                  setActiveSheet(null);
                  if (tab.id === 'servers') {
                    closeDm();
                    if (mobileActiveTab() === 'servers' && serverChatOpen()) {
                      setServerChatOpen(false);
                    }
                  } else if (tab.id === 'messages') {
                    if (mobileActiveTab() === 'messages' && dmChatOpen()) {
                      setDmChatOpen(false);
                      closeDm();
                    }
                  }
                  setMobileActiveTab(tab.id);
                }}
                style={{
                  'min-height': '56px',
                  'min-width': TOUCH_MIN,
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  padding: '6px 4px',
                  display: 'flex',
                  'flex-direction': 'column',
                  'align-items': 'center',
                  'justify-content': 'center',
                  gap: '2px',
                  'background-color': active()
                    ? 'var(--nt98-status-accent-bg, #041d0e)'
                    : 'var(--nt98-ui-panel, #0d0d0d)',
                  color: active()
                    ? 'var(--nt98-status-accent, #00ff66)'
                    : 'var(--nt98-ui-muted, #8a8a8a)',
                  border: 'none',
                  'border-top': active()
                    ? '2px solid var(--nt98-status-accent, #00ff66)'
                    : '2px solid transparent',
                  'font-family': 'inherit',
                  'font-size': scaledChromePx(12),
                  'font-weight': active() ? '700' : '400',
                  cursor: 'pointer',
                  position: 'relative',
                }}
              >
                <Nt98Icon name={tab.icon} size={16} />
                <span
                  style={{
                    'max-width': '100%',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'white-space': 'nowrap',
                  }}
                >
                  {tab.label}
                </span>
                <Show when={tab.id === 'messages' && totalUnreadDms() > 0}>
                  <span
                    style={{
                      position: 'absolute',
                      top: '4px',
                      right: '14px',
                      padding: '0 5px',
                      'background-color': 'var(--nt98-status-accent, #00ff66)',
                      color: '#000000',
                      'font-size': scaledChromePx(10),
                      'font-weight': '700',
                    }}
                  >
                    {totalUnreadDms() > 99 ? '99+' : totalUnreadDms()}
                  </span>
                </Show>
              </button>
            );
          }}
        </For>
      </nav>

      {/* ====================================================================
          FULL-SCREEN CONTEXTUAL CALL STAGE SHEET (z-index: 75)
         ==================================================================== */}
      <Show when={showCallStageSheet()}>
        <section
          role="dialog"
          aria-modal="true"
          aria-label="Encrypted Call Stage"
          data-testid="nt98-mobile-call-sheet"
          style={{
            position: 'fixed',
            inset: '0',
            'z-index': '75',
            ...SAFE_AREA_ALL_PADDING,
            display: 'flex',
            'flex-direction': 'column',
            'background-color': 'var(--nt98-bg-abyss, #000000)',
            color: 'var(--nt98-ui-text, #dedede)',
          }}
        >
          {/* Call Sheet Header: [Minimize] + Room/@Peer Title + Live WebRTC Telemetry Pill */}
          <header
            style={{
              'min-height': TOUCH_MIN,
              padding: '6px 8px',
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: TOUCH_GAP,
              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
              'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
              'flex-shrink': '0',
            }}
          >
            <button
              type="button"
              class="win98-btn"
              aria-label="Minimize call stage"
              onClick={() => setMobileCallSheetExpanded(false)}
              style={{
                ...TOUCH_TARGET_STYLE,
                padding: '0 10px',
                gap: '5px',
                'font-size': scaledChromePx(12),
                'font-weight': '700',
                'flex-shrink': '0',
              }}
            >
              <Nt98Icon name="chevron-down" size={14} />
              <span>Minimize</span>
            </button>

            <div style={{ 'min-width': '0', flex: '1' }}>
              <div
                style={{
                  'font-size': scaledChromePx(13),
                  'font-weight': '700',
                  color: 'var(--nt98-status-accent, #00ff66)',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
              >
                {callTargetLabel()}
              </div>
              <div
                style={{
                  'font-size': scaledChromePx(10),
                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
              >
                {callSession().phase === 'outgoing_ringing'
                  ? 'Ringing peer (E2EE)...'
                  : callSession().phase === 'incoming_ringing'
                    ? 'Incoming E2EE Call'
                    : hasLocalStandaloneMedia()
                      ? liveScreenStats().active
                        ? 'Sharing screen'
                        : 'Camera live'
                      : 'In E2EE Call'}
              </div>
            </div>

            <span
              style={{
                padding: '3px 6px',
                border: '1px solid var(--nt98-status-accent-dim, #0b5e2d)',
                'background-color': 'var(--nt98-ui-bg, #000000)',
                color: 'var(--nt98-status-accent, #00ff66)',
                'font-size': scaledChromePx(10),
                'font-weight': '700',
                'white-space': 'nowrap',
                'flex-shrink': '0',
              }}
            >
              {callTelemetryLabel()}
            </span>
          </header>

          {/* Incoming Ringing Answer / Decline Bar when viewing Call Sheet */}
          <Show when={callSession().phase === 'incoming_ringing'}>
            <div
              style={{
                padding: '8px',
                display: 'flex',
                gap: TOUCH_GAP,
                'background-color': 'var(--nt98-status-accent-bg, #041d0e)',
                'border-bottom': '1px solid var(--nt98-status-accent, #00ff66)',
                'flex-shrink': '0',
              }}
            >
              <button
                type="button"
                class="win98-btn win98-btn-green"
                style={{
                  ...TOUCH_TARGET_STYLE,
                  flex: '1',
                  'font-size': scaledChromePx(13),
                  'font-weight': '700',
                }}
                onClick={() => void acceptIncomingCall(false)}
              >
                <Nt98Icon name="phone" size={14} />
                <span>Accept Voice</span>
              </button>
              <button
                type="button"
                class="win98-btn win98-btn-green"
                style={{
                  ...TOUCH_TARGET_STYLE,
                  flex: '1',
                  'font-size': scaledChromePx(13),
                  'font-weight': '700',
                }}
                onClick={() => void acceptIncomingCall(true)}
              >
                <Nt98Icon name="video" size={14} />
                <span>Accept Video</span>
              </button>
              <button
                type="button"
                class="win98-btn win98-btn-danger"
                style={{
                  ...TOUCH_TARGET_STYLE,
                  padding: '0 12px',
                  'font-size': scaledChromePx(13),
                  'font-weight': '700',
                }}
                onClick={() => declineIncomingCall()}
              >
                Decline
              </button>
            </div>
          </Show>

          {/* Scrollable Stage Body: Uncropped Video Tiles + Participant Grid */}
          <div
            style={{
              flex: '1',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              padding: '10px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '10px',
              'background-color': 'var(--nt98-bg-abyss, #000000)',
            }}
          >
            <Show when={callVideoCardIds().length > 0}>
              <For each={callVideoCardIds()}>
                {(cardId) => {
                  const card = createMemo(() => callVideoCards().find((c) => c.id === cardId));
                  const dim = () => videoDims()[cardId];
                  const fitMode = () => videoFitByCard()[cardId] ?? 'contain';
                  const aspectCss = () => {
                    const d = dim();
                    return d && d.w > 0 && d.h > 0 ? `${d.w} / ${d.h}` : '16 / 9';
                  };
                  const resBadge = () => {
                    const d = dim();
                    return d && d.w > 0 && d.h > 0 ? ` · ${d.w}×${d.h}` : '';
                  };
                  const isMultiUnfocused = () =>
                    callVideoCardIds().length >= 2 && focusedCardId() !== cardId;

                  let clickFocusTimer: number | undefined;
                  const clearClickFocusTimer = () => {
                    if (clickFocusTimer !== undefined && typeof window !== 'undefined') {
                      window.clearTimeout(clickFocusTimer);
                      clickFocusTimer = undefined;
                    }
                  };
                  onCleanup(clearClickFocusTimer);

                  const toggleCardFocus = () => {
                    setFocusedCardId((cur) => (cur === cardId ? null : cardId));
                  };

                  const handleCardSingleClick = () => {
                    clearClickFocusTimer();
                    if (typeof window === 'undefined') {
                      toggleCardFocus();
                      return;
                    }
                    clickFocusTimer = window.setTimeout(() => {
                      clickFocusTimer = undefined;
                      toggleCardFocus();
                    }, 220);
                  };

                  const handleCardDoubleClick = () => {
                    clearClickFocusTimer();
                    openStreamFullscreen(cardId);
                  };

                  const handleCardKeyDown = (e: KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      clearClickFocusTimer();
                      toggleCardFocus();
                    }
                  };

                  return (
                    <Show when={card()}>
                      {(c) => (
                        <div
                          class="win98-outset-thin"
                          style={{
                            'background-color': 'var(--nt98-bg-abyss, #000000)',
                            border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            display: 'flex',
                            'flex-direction': 'column',
                            'flex-shrink': '0',
                          }}
                        >
                          <div
                            role="button"
                            tabIndex={0}
                            aria-pressed={focusedCardId() === cardId}
                            aria-label={`${c().label}${resBadge()} — activate to toggle focus, double-tap for fullscreen`}
                            data-tile-id={cardId}
                            data-testid={`nt98-mobile-video-card-${cardId}`}
                            onClick={handleCardSingleClick}
                            onDblClick={handleCardDoubleClick}
                            onKeyDown={handleCardKeyDown}
                            style={{
                              position: 'relative',
                              width: '100%',
                              'aspect-ratio': aspectCss(),
                              'min-height': 'min(160px, 44vh)',
                              ...(SUPPORTS_DVH
                                ? { 'max-height': '56dvh' }
                                : { 'max-height': '56vh' }),
                              ...(isMultiUnfocused()
                                ? SUPPORTS_DVH
                                  ? { 'max-height': '34dvh' }
                                  : { 'max-height': '34vh' }
                                : {}),
                              'background-color': 'var(--nt98-bg-abyss, #000000)',
                              overflow: 'hidden',
                              cursor: 'pointer',
                            }}
                          >
                            <div
                              style={{
                                position: 'absolute',
                                inset: '0',
                                width: '100%',
                                height: '100%',
                              }}
                            >
                              <Show
                                when={c().stream}
                                fallback={
                                  <Show when={c().thumbUrl}>
                                    {(url) => (
                                      <img
                                        src={url()}
                                        alt={c().label}
                                        style={{
                                          width: '100%',
                                          height: '100%',
                                          'max-width': '100%',
                                          'max-height': '100%',
                                          'object-fit': fitMode(),
                                        }}
                                      />
                                    )}
                                  </Show>
                                }
                              >
                                {(st) => (
                                  <MediaStreamVideo
                                    stream={st()}
                                    fit={fitMode()}
                                    mirror={c().mirror}
                                    muted={true}
                                    onIntrinsicSize={(w, h) =>
                                      setVideoDims((prev) => ({ ...prev, [cardId]: { w, h } }))
                                    }
                                  />
                                )}
                              </Show>
                            </div>
                          </div>

                          <div
                            style={{
                              padding: '8px',
                              'padding-top': '8px',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: TOUCH_GAP,
                              'font-size': scaledPx(12),
                              color: 'var(--nt98-status-accent, #00ff66)',
                              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            }}
                          >
                            <span
                              style={{
                                overflow: 'hidden',
                                'text-overflow': 'ellipsis',
                                'white-space': 'nowrap',
                              }}
                            >
                              {c().label}
                              {resBadge()}
                            </span>

                            <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  padding: '0 8px',
                                  'font-size': scaledChromePx(11),
                                }}
                                onClick={() =>
                                  setVideoFitByCard((prev) => ({
                                    ...prev,
                                    [cardId]: fitMode() === 'contain' ? 'cover' : 'contain',
                                  }))
                                }
                                aria-label="Toggle video fit or fill"
                              >
                                {fitMode() === 'contain' ? 'Fit' : 'Fill'}
                              </button>

                              <button
                                type="button"
                                class="win98-btn win98-btn-green"
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  padding: '0 8px',
                                  gap: '4px',
                                  'font-size': scaledChromePx(11),
                                }}
                                onClick={() => openStreamFullscreen(cardId)}
                                aria-label={`Fullscreen & Zoom ${c().label}`}
                              >
                                <Nt98Icon name="maximize" size={13} />
                                <span>Full</span>
                              </button>

                              <Show when={cardId === 'local:camera'}>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{
                                    ...TOUCH_TARGET_STYLE,
                                    padding: '0 8px',
                                    gap: '4px',
                                    'font-size': scaledChromePx(11),
                                  }}
                                  onClick={() => void flipMobileCamera()}
                                  aria-label="Flip front or rear camera"
                                >
                                  <Nt98Icon name="flip" size={13} />
                                  <span>Flip</span>
                                </button>
                              </Show>
                            </div>
                          </div>
                        </div>
                      )}
                    </Show>
                  );
                }}
              </For>
            </Show>

            {/* Real Participant Grid (with unified live sound meter + per-peer local volume/mute on remote peers!) */}
            <div
              style={{
                display: 'grid',
                'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
                gap: TOUCH_GAP,
              }}
            >
              <For each={callParticipants()}>
                {(p) => {
                  const meterPct = () => mobileAudioPct(p);
                  const speakingNow = () => !p.micMuted && (p.speaking || meterPct() > 8);
                  const isRemote = () => p.handle.toLowerCase() !== localHandle().toLowerCase();
                  const peerPref = () => getPeerAudioPref(p.handle);
                  const hasNonDefaultAudioPref = () =>
                    isRemote() && (peerPref().muted || peerPref().volumePct !== 100);

                  let volumeBtnRef: HTMLButtonElement | undefined;
                  let lpTimer: number | undefined;
                  let lpStartX = 0;
                  let lpStartY = 0;

                  const clearLpTimer = () => {
                    if (lpTimer !== undefined && typeof window !== 'undefined') {
                      window.clearTimeout(lpTimer);
                      lpTimer = undefined;
                    }
                  };
                  onCleanup(clearLpTimer);

                  const openPeerVolumeAt = (
                    x: number,
                    y: number,
                    triggerEl: HTMLElement | null,
                  ) => {
                    if (!isRemote()) return;
                    openPeerAudioMenu(
                      p.handle,
                      `@${p.handle}`,
                      { x: Math.round(x), y: Math.round(y) },
                      triggerEl,
                    );
                  };

                  return (
                    <div
                      class="win98-outset-thin"
                      onPointerDown={(e) => {
                        if (!isRemote()) return;
                        if ((e.target as HTMLElement | null)?.closest('button')) return;
                        clearLpTimer();
                        lpStartX = e.clientX;
                        lpStartY = e.clientY;
                        const cardEl = e.currentTarget;
                        lpTimer = window.setTimeout(() => {
                          lpTimer = undefined;
                          openPeerVolumeAt(lpStartX, lpStartY, volumeBtnRef ?? cardEl);
                        }, 500);
                      }}
                      onPointerMove={(e) => {
                        if (lpTimer === undefined) return;
                        if (Math.hypot(e.clientX - lpStartX, e.clientY - lpStartY) > 10) {
                          clearLpTimer();
                        }
                      }}
                      onPointerUp={clearLpTimer}
                      onPointerCancel={clearLpTimer}
                      onContextMenu={(e) => {
                        if (!isRemote()) return;
                        e.preventDefault();
                        clearLpTimer();
                        openPeerVolumeAt(e.clientX, e.clientY, volumeBtnRef ?? e.currentTarget);
                      }}
                      style={{
                        padding: '10px',
                        'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                        border: speakingNow()
                          ? '2px solid var(--nt98-status-accent, #00ff66)'
                          : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                        display: 'flex',
                        'flex-direction': 'column',
                        'align-items': 'center',
                        gap: TOUCH_GAP,
                        'min-width': '0',
                      }}
                    >
                      <div
                        style={{
                          width: '100%',
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': isRemote() ? 'space-between' : 'center',
                          gap: TOUCH_GAP,
                        }}
                      >
                        <div
                          style={{
                            width: '48px',
                            height: '48px',
                            'background-color':
                              p.avatarColor || 'var(--nt98-status-accent, #2bd968)',
                            color: '#000000',
                            'font-weight': '700',
                            'font-size': scaledPx(16),
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'center',
                            'flex-shrink': '0',
                          }}
                        >
                          {initialsOf(p.displayName || p.handle)}
                        </div>

                        <Show when={isRemote()}>
                          <button
                            ref={volumeBtnRef}
                            type="button"
                            data-testid={`nt98-peer-audio-btn-${p.handle}`}
                            aria-haspopup="dialog"
                            aria-label={`Local volume and mute for @${p.handle}`}
                            class={`win98-btn ${
                              peerPref().muted
                                ? 'win98-btn-amber is-active'
                                : hasNonDefaultAudioPref()
                                  ? 'win98-btn-green'
                                  : ''
                            }`}
                            style={{
                              ...TOUCH_TARGET_STYLE,
                              padding: '0',
                              'flex-shrink': '0',
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              clearLpTimer();
                              const btn = e.currentTarget;
                              const rect = btn.getBoundingClientRect();
                              openPeerVolumeAt(rect.left, rect.bottom, btn);
                            }}
                          >
                            <Nt98Icon
                              name={peerPref().muted ? 'speaker-off' : 'volume-sliders'}
                              size={15}
                            />
                          </button>
                        </Show>
                      </div>

                      <div
                        style={{
                          'font-size': scaledPx(13),
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                          'max-width': '100%',
                        }}
                      >
                        @{p.handle}
                      </div>

                      <Show when={hasNonDefaultAudioPref()}>
                        <div
                          data-testid={`nt98-peer-audio-indicator-${p.handle}`}
                          style={{
                            padding: '2px 6px',
                            border: `1px solid ${
                              peerPref().muted
                                ? 'var(--nt98-status-danger, #f26666)'
                                : 'var(--nt98-status-accent-dim, #26914c)'
                            }`,
                            'background-color': 'var(--nt98-ui-bg, #060606)',
                            color: peerPref().muted
                              ? 'var(--nt98-status-danger, #f26666)'
                              : 'var(--nt98-status-accent, #3ec96b)',
                            'font-size': scaledPx(10),
                            'font-weight': '700',
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '4px',
                            'max-width': '100%',
                          }}
                        >
                          <Nt98Icon
                            name={peerPref().muted ? 'speaker-off' : 'volume-sliders'}
                            size={11}
                          />
                          <span>
                            {peerPref().muted ? 'Local Mute' : `${peerPref().volumePct}%`}
                          </span>
                        </div>
                      </Show>

                      <div
                        style={{
                          'font-size': scaledPx(11),
                          color: speakingNow()
                            ? 'var(--nt98-status-accent, #00ff66)'
                            : 'var(--nt98-ui-muted, #8a8a8a)',
                          display: 'inline-flex',
                          'align-items': 'center',
                          gap: '4px',
                        }}
                      >
                        <Show
                          when={p.micMuted}
                          fallback={<>{speakingNow() ? 'Speaking' : p.statusNote}</>}
                        >
                          <Nt98Icon name="mic-off" size={12} />
                          <span>Muted</span>
                        </Show>
                      </div>
                      <div
                        class="nt98-participant-meter"
                        role="meter"
                        aria-label={`@${p.handle} sound level`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={meterPct()}
                      >
                        <div
                          class={`nt98-participant-meter-fill ${p.micMuted ? 'is-muted' : ''}`}
                          style={{ width: `${meterPct()}%` }}
                        />
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>

          {/* Secondary Stage Action Strip: Hold-to-Talk PTT / Screen Capture / Flip Camera */}
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: TOUCH_GAP,
              padding: '6px 8px',
              'background-color': 'var(--nt98-ui-bg, #000000)',
              'border-top': '1px solid var(--nt98-ui-bevel-mid, #222222)',
              'flex-shrink': '0',
            }}
          >
            <button
              type="button"
              data-testid="nt98-mobile-ptt-hold"
              aria-pressed={pttHolding()}
              class={`win98-btn ${pttHolding() ? 'win98-btn-green is-active' : ''}`}
              style={{
                ...TOUCH_TARGET_STYLE,
                padding: '0 12px',
                gap: '6px',
                'font-size': scaledChromePx(12),
                'font-weight': '700',
                'touch-action': 'none',
                'user-select': 'none',
              }}
              onPointerDown={(e) => {
                e.preventDefault();
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  /* ignore */
                }
                pttMutedBeforeHold = deviceState().micMuted;
                setPttHolding(true);
                if (pttMutedBeforeHold) toggleMicMute();
              }}
              onPointerUp={() => {
                if (!pttHolding()) return;
                setPttHolding(false);
                if (pttMutedBeforeHold && !deviceState().micMuted) toggleMicMute();
              }}
              onPointerCancel={() => {
                if (!pttHolding()) return;
                setPttHolding(false);
                if (pttMutedBeforeHold && !deviceState().micMuted) toggleMicMute();
              }}
              onLostPointerCapture={() => {
                if (!pttHolding()) return;
                setPttHolding(false);
                if (pttMutedBeforeHold && !deviceState().micMuted) toggleMicMute();
              }}
            >
              <Nt98Icon name={pttHolding() ? 'mic' : 'mic-off'} size={14} />
              <span>{pttHolding() ? 'Talking...' : 'Hold PTT'}</span>
            </button>

            <button
              type="button"
              aria-pressed={liveScreenStats().active}
              class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
              style={{
                ...TOUCH_TARGET_STYLE,
                flex: '1',
                gap: '6px',
                'font-size': scaledChromePx(12),
                opacity: canCaptureDisplayMedia() || liveScreenStats().active ? '1' : '0.72',
              }}
              onClick={handleMobileScreenShareTap}
            >
              <Nt98Icon
                name={liveScreenStats().active ? 'monitor-live' : 'monitor'}
                size={14}
              />
              <span>
                {liveScreenStats().active
                  ? 'Stop Screen'
                  : canCaptureDisplayMedia()
                    ? 'Share Screen'
                    : 'Desktop Screen'}
              </span>
            </button>

            <Show when={localCameraStream() !== null}>
              <button
                type="button"
                class="win98-btn"
                style={{
                  ...TOUCH_TARGET_STYLE,
                  padding: '0 12px',
                  gap: '6px',
                  'font-size': scaledChromePx(12),
                  'flex-shrink': '0',
                }}
                onClick={() => void flipMobileCamera()}
              >
                <Nt98Icon name="flip" size={14} />
                <span>Flip Camera</span>
              </button>
            </Show>
          </div>

          {/* Thumb-Friendly 56px Bottom Call Dock: Mute | Route | Deafen | Video | End Call */}
          <div
            style={{
              display: 'grid',
              'grid-template-columns': `repeat(5, minmax(${TOUCH_MIN}, 1fr))`,
              gap: TOUCH_GAP,
              padding: '8px',
              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi, #383838)',
              'flex-shrink': '0',
            }}
          >
            <button
              type="button"
              aria-pressed={deviceState().micMuted}
              class={`win98-btn ${deviceState().micMuted ? 'win98-btn-amber is-active' : ''}`}
              style={{
                'min-height': '56px',
                'min-width': TOUCH_MIN,
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': scaledChromePx(11),
                padding: '4px 2px',
              }}
              onClick={() => toggleMicMute()}
            >
              <Nt98Icon name={deviceState().micMuted ? 'mic-off' : 'mic'} size={16} />
              <span>{deviceState().micMuted ? 'Unmute' : 'Mute'}</span>
            </button>

            <button
              type="button"
              class="win98-btn"
              style={{
                'min-height': '56px',
                'min-width': TOUCH_MIN,
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': scaledChromePx(11),
                padding: '4px 2px',
              }}
              aria-label={`Cycle audio route (${audioRouteLabel(androidAudioRoute())})`}
              onClick={() => void cycleAndroidAudioRoute()}
            >
              <Nt98Icon name="speaker" size={16} />
              <span>{audioRouteCompactLabel(androidAudioRoute())}</span>
            </button>

            <button
              type="button"
              aria-pressed={deviceState().speakerDeafened}
              class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-amber is-active' : ''}`}
              style={{
                'min-height': '56px',
                'min-width': TOUCH_MIN,
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': scaledChromePx(11),
                padding: '4px 2px',
              }}
              onClick={() => toggleSpeakerDeafen()}
            >
              <Nt98Icon
                name={deviceState().speakerDeafened ? 'speaker-off' : 'speaker'}
                size={16}
              />
              <span>{deviceState().speakerDeafened ? 'Undeaf' : 'Deafen'}</span>
            </button>

            <button
              type="button"
              disabled={!callActive() && !deviceState().cameraActive}
              aria-pressed={deviceState().cameraActive}
              class={`win98-btn ${deviceState().cameraActive ? 'win98-btn-green is-active' : ''}`}
              style={{
                'min-height': '56px',
                'min-width': TOUCH_MIN,
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': scaledChromePx(11),
                padding: '4px 2px',
              }}
              onClick={() => void toggleCameraActive()}
            >
              <Nt98Icon name={deviceState().cameraActive ? 'video' : 'video-off'} size={16} />
              <span>Video</span>
            </button>

            <button
              type="button"
              class="win98-btn win98-btn-danger"
              style={{
                'min-height': '56px',
                'min-width': TOUCH_MIN,
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'flex-direction': 'column',
                gap: '4px',
                'font-size': scaledChromePx(11),
                padding: '4px 2px',
                'font-weight': '700',
              }}
              onClick={() => {
                if (
                  callActive() ||
                  hasLocalStandaloneMedia() ||
                  callSession().phase === 'outgoing_ringing'
                ) {
                  hangUpCall();
                } else if (callSession().phase === 'incoming_ringing') {
                  declineIncomingCall();
                } else {
                  setMobileCallSheetExpanded(false);
                }
              }}
            >
              <Nt98Icon name="phone-off" size={16} />
              <span>End Call</span>
            </button>
          </div>
        </section>
      </Show>

      {/* ====================================================================
          FULLSCREEN PINCH-TO-ZOOM, PAN & LANDSCAPE 90°-ROTATE STREAM VIEWER
          (2-finger pinch 1x..5x, 1-finger pan when zoomed, double-tap 1x<->2.5x)
         ==================================================================== */}
      <Show when={fullscreenCard()}>
        {(fsCard) => {
          const fsFit = () => videoFitByCard()[fsCard().id] ?? 'contain';
          const isLandscapeRotated = () => fsRotateDeg() === 90 || fsRotateDeg() === 270;
          const transformCss = () => {
            const p = fsPan();
            const z = fsZoom();
            const rot = fsRotateDeg();
            return `translate3d(${p.x}px, ${p.y}px, 0px) scale(${z}) rotate(${rot}deg)`;
          };

          let fsCanvasEl: HTMLDivElement | undefined;
          const nonPassiveTouchOpts: AddEventListenerOptions = { passive: false };
          const bindFsCanvasRef = (el: HTMLDivElement) => {
            fsCanvasEl = el;
            el.addEventListener('touchstart', handleFsTouchStart, nonPassiveTouchOpts);
            el.addEventListener('touchmove', handleFsTouchMove, nonPassiveTouchOpts);
            el.addEventListener('touchend', handleFsTouchEnd);
            el.addEventListener('touchcancel', handleFsTouchEnd);
          };
          onCleanup(() => {
            if (!fsCanvasEl) return;
            fsCanvasEl.removeEventListener('touchstart', handleFsTouchStart, nonPassiveTouchOpts);
            fsCanvasEl.removeEventListener('touchmove', handleFsTouchMove, nonPassiveTouchOpts);
            fsCanvasEl.removeEventListener('touchend', handleFsTouchEnd);
            fsCanvasEl.removeEventListener('touchcancel', handleFsTouchEnd);
            fsCanvasEl = undefined;
          });

          return (
            <section
              role="dialog"
              aria-modal="true"
              class="nt98-mobile-stream-fullscreen"
              data-testid="nt98-mobile-fullscreen-viewer"
              aria-label={`Fullscreen stream ${fsCard().label}`}
              style={{
                ...SAFE_AREA_ALL_PADDING,
              }}
            >
              <Show when={fsHudVisible()}>
                <header
                  class="win98-outset-thin"
                  style={{
                    position: 'absolute',
                    top: 'env(safe-area-inset-top, 0px)',
                    left: '0',
                    right: '0',
                    'z-index': '5',
                    'min-height': TOUCH_MIN,
                    'padding-top': '6px',
                    'padding-bottom': '6px',
                    'padding-left': 'calc(8px + env(safe-area-inset-left, 0px))',
                    'padding-right': 'calc(8px + env(safe-area-inset-right, 0px))',
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: TOUCH_GAP,
                    'background-color': 'rgba(10, 10, 10, 0.92)',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      gap: '5px',
                      'font-size': scaledChromePx(12),
                      'font-weight': '700',
                    }}
                    onClick={closeStreamFullscreen}
                  >
                    <Nt98Icon name="minimize" size={14} />
                    <span>Exit</span>
                  </button>

                  <span
                    style={{
                      flex: '1',
                      'min-width': '0',
                      'font-size': scaledChromePx(12),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                      overflow: 'hidden',
                      'text-overflow': 'ellipsis',
                      'white-space': 'nowrap',
                      'text-align': 'center',
                    }}
                  >
                    {fsCard().label} · {fsZoom().toFixed(1)}x
                  </span>

                  <button
                    type="button"
                    class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-amber is-active' : ''}`}
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      gap: '4px',
                      'font-size': scaledChromePx(12),
                    }}
                    onClick={() => toggleSpeakerDeafen()}
                  >
                    <Nt98Icon
                      name={deviceState().speakerDeafened ? 'speaker-off' : 'speaker'}
                      size={14}
                    />
                    <span>{deviceState().speakerDeafened ? 'Muted' : 'Audio'}</span>
                  </button>
                </header>
              </Show>

              <div
                ref={bindFsCanvasRef}
                class="nt98-mobile-stream-canvas"
                data-testid="nt98-mobile-fullscreen-canvas"
                onPointerDown={(e) => {
                  fsLastPointerType = e.pointerType || 'mouse';
                }}
                onDblClick={(e) => {
                  const evtPointerType = (e as unknown as { pointerType?: string }).pointerType;
                  if (
                    evtPointerType === 'touch' ||
                    fsLastPointerType === 'touch' ||
                    Date.now() - fsLastTouchAtMs < 600 ||
                    e.detail < 2
                  ) {
                    return;
                  }
                  if (fsZoom() > 1.1) {
                    setFsZoom(1);
                    setFsPan({ x: 0, y: 0 });
                  } else {
                    setFsZoom(2.5);
                    setFsPan({ x: 0, y: 0 });
                  }
                }}
              >
                <div
                  class="nt98-mobile-stream-transform"
                  style={
                    isLandscapeRotated()
                      ? {
                          width: SUPPORTS_DVH
                            ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))'
                            : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))',
                          height: SUPPORTS_DVH
                            ? 'calc(100dvw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))'
                            : 'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))',
                          left: '50%',
                          top: '50%',
                          right: 'auto',
                          bottom: 'auto',
                          transform: `translate(-50%, -50%) ${transformCss()}`,
                        }
                      : {
                          transform: transformCss(),
                        }
                  }
                >
                  <Show
                    when={fsCard().stream}
                    fallback={
                      <Show when={fsCard().thumbUrl}>
                        {(url) => (
                          <img
                            src={url()}
                            alt={fsCard().label}
                            class={`nt98-stream-video ${
                              fsFit() === 'cover' ? 'is-cover' : 'is-contain'
                            }`}
                            style={{ 'object-fit': fsFit() }}
                          />
                        )}
                      </Show>
                    }
                  >
                    {(st) => (
                      <MediaStreamVideo
                        stream={st()}
                        fit={fsFit()}
                        mirror={fsCard().mirror}
                        muted={true}
                      />
                    )}
                  </Show>
                </div>
              </div>

              <Show when={fsHudVisible()}>
                <footer
                  class="win98-outset-thin"
                  style={{
                    position: 'absolute',
                    bottom: 'env(safe-area-inset-bottom, 0px)',
                    left: '0',
                    right: '0',
                    'z-index': '5',
                    'padding-top': '6px',
                    'padding-bottom': '6px',
                    'padding-left': 'calc(8px + env(safe-area-inset-left, 0px))',
                    'padding-right': 'calc(8px + env(safe-area-inset-right, 0px))',
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'center',
                    'flex-wrap': 'wrap',
                    gap: TOUCH_GAP,
                    'background-color': 'rgba(10, 10, 10, 0.92)',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      'font-size': scaledChromePx(12),
                    }}
                    onClick={() =>
                      setVideoFitByCard((prev) => ({
                        ...prev,
                        [fsCard().id]: fsFit() === 'contain' ? 'cover' : 'contain',
                      }))
                    }
                  >
                    {fsFit() === 'contain' ? 'Fit Frame' : 'Fill Screen'}
                  </button>

                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      gap: '5px',
                      'font-size': scaledChromePx(12),
                    }}
                    onClick={() => {
                      const nextRot: 0 | 90 | 270 =
                        fsRotateDeg() === 0 ? 90 : fsRotateDeg() === 90 ? 270 : 0;
                      setFsRotateDeg(nextRot);
                      setFsPan((cur) => clampFsPan(cur.x, cur.y, fsZoom(), nextRot));
                    }}
                  >
                    <Nt98Icon name="rotate" size={14} />
                    <span>Rotate 90°</span>
                  </button>

                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      'font-size': scaledChromePx(14),
                      'font-weight': '700',
                    }}
                    aria-label="Zoom out"
                    onClick={() => {
                      const next = clampFsZoom(fsZoom() - 0.5);
                      setFsZoom(next);
                      setFsPan((cur) => clampFsPan(cur.x, cur.y, next));
                    }}
                  >
                    −
                  </button>

                  <button
                    type="button"
                    class={`win98-btn ${fsZoom() > 1.02 ? 'win98-btn-green' : ''}`}
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      padding: '0 10px',
                      'font-size': scaledChromePx(12),
                    }}
                    onClick={() => {
                      setFsZoom(1);
                      setFsPan({ x: 0, y: 0 });
                    }}
                  >
                    1x Reset
                  </button>

                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      ...TOUCH_TARGET_STYLE,
                      'font-size': scaledChromePx(14),
                      'font-weight': '700',
                    }}
                    aria-label="Zoom in"
                    onClick={() => {
                      const next = clampFsZoom(fsZoom() + 0.5);
                      setFsZoom(next);
                      setFsPan((cur) => clampFsPan(cur.x, cur.y, next));
                    }}
                  >
                    +
                  </button>
                </footer>
              </Show>
            </section>
          );
        }}
      </Show>

      {/* ====================================================================
          FULL-SCREEN SLIDE-UP BOTTOM SHEETS (position: fixed; inset: 0; z-index: 80)
          Covers bottom nav cleanly for Server Members & Zero-Cache P2P Files!
         ==================================================================== */}
      <Show when={activeSheet() !== null}>
        <div
          role="dialog"
          aria-modal="true"
          aria-label={
            activeSheet() === 'members'
              ? `Server Members (${serverMembersDirectory().length})`
              : 'Zero-Cache P2P File Share'
          }
          data-testid="nt98-mobile-bottom-sheet"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveSheet(null);
          }}
          style={{
            position: 'fixed',
            inset: '0',
            'z-index': '80',
            ...SAFE_AREA_ALL_PADDING,
            'background-color': 'rgba(0, 0, 0, 0.84)',
            display: 'flex',
            'flex-direction': 'column',
            'justify-content': 'flex-end',
          }}
        >
          <div
            class="win98-outset"
            style={{
              'max-height': SUPPORTS_DVH ? '86dvh' : '86vh',
              display: 'flex',
              'flex-direction': 'column',
              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
              'border-top': '2px solid var(--nt98-status-accent, #00ff66)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                'min-height': TOUCH_MIN,
                padding: '6px 12px',
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: TOUCH_GAP,
                'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                'flex-shrink': '0',
              }}
            >
              <strong
                style={{
                  color: 'var(--nt98-status-accent, #00ff66)',
                  'font-size': scaledChromePx(14),
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
              >
                <Show
                  when={activeSheet() === 'members'}
                  fallback={
                    <>
                      <Nt98Icon name="folder" size={14} style={{ 'margin-right': '6px' }} />
                      Zero-Cache P2P File Share
                    </>
                  }
                >
                  <Nt98Icon name="users" size={14} style={{ 'margin-right': '6px' }} />
                  Server Members ({serverMembersDirectory().length})
                </Show>
              </strong>
              <button
                type="button"
                class="win98-btn win98-btn-danger"
                style={{
                  ...TOUCH_TARGET_STYLE,
                  'font-size': scaledChromePx(15),
                  'font-weight': '700',
                  'flex-shrink': '0',
                }}
                onClick={() => setActiveSheet(null)}
                aria-label="Close sheet"
              >
                <Nt98Icon name="x" size={15} />
              </button>
            </div>

            <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px' }}>
              <Show when={activeSheet() === 'members'}>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                  {/* ONLINE — N */}
                  <div
                    style={{
                      'font-size': scaledPx(11),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                      'letter-spacing': '0.5px',
                    }}
                  >
                    ONLINE — {onlineServerMembers().length}
                  </div>
                  <For each={onlineServerMembers()}>
                    {(m) => {
                      const isMe = () => m.handle === localHandle();
                      return (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px',
                            'background-color': 'var(--nt98-ui-bg, #000000)',
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              gap: '8px',
                              'min-width': '0',
                              flex: '1',
                            }}
                          >
                            <PresenceDot color={presenceColor(true, m.presenceStatus)} />
                            <div style={{ 'min-width': '0', flex: '1' }}>
                              <div
                                style={{
                                  'font-size': scaledPx(13),
                                  'font-weight': '700',
                                  color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                  'white-space': 'nowrap',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                }}
                              >
                                @{m.handle} {isMe() ? '(you)' : ''}
                              </div>
                              <div
                                style={{
                                  'font-size': scaledPx(11),
                                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                                  'white-space': 'nowrap',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                }}
                              >
                                {m.role}
                                <Show when={m.voiceRoomId}>
                                  {' · '}
                                  <Nt98Icon
                                    name="speaker"
                                    size={11}
                                    style={{ 'margin-right': '3px' }}
                                  />
                                  Voice
                                </Show>
                              </div>
                            </div>
                          </div>
                          <Show when={!isMe()}>
                            <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                              <Show
                                when={isFriendAccepted(m.handle)}
                                fallback={
                                  <Show
                                    when={getFriendshipStatus(m.handle) === 'pending_incoming'}
                                    fallback={
                                      <button
                                        type="button"
                                        class="win98-btn win98-btn-green"
                                        disabled={getFriendshipStatus(m.handle) === 'pending_outgoing'}
                                        style={{
                                          ...TOUCH_TARGET_STYLE,
                                          padding: '0 8px',
                                          gap: '4px',
                                          'font-size': scaledChromePx(11),
                                        }}
                                        onClick={() =>
                                          void addFriendByInviteOrHandle(
                                            `@${m.handle}`,
                                            m.displayName,
                                          )
                                        }
                                        aria-label={`Send friend request to @${m.handle}`}
                                      >
                                        {getFriendshipStatus(m.handle) === 'pending_outgoing' ? (
                                          <span>Pending</span>
                                        ) : (
                                          <>
                                            <Nt98Icon name="user-plus" size={13} />
                                            <span>+ Friend</span>
                                          </>
                                        )}
                                      </button>
                                    }
                                  >
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-green"
                                      style={{
                                        ...TOUCH_TARGET_STYLE,
                                        padding: '0 8px',
                                        gap: '4px',
                                        'font-size': scaledChromePx(11),
                                        'font-weight': '700',
                                      }}
                                      onClick={() => void acceptFriendRequest(m.handle)}
                                    >
                                      <Nt98Icon name="check" size={13} />
                                      <span>Accept</span>
                                    </button>
                                  </Show>
                                }
                              >
                                <button
                                  type="button"
                                  class="win98-btn win98-btn-green"
                                  style={{
                                    ...TOUCH_TARGET_STYLE,
                                    padding: '0 8px',
                                  }}
                                  onClick={() => openMobileFriendDm(m.handle)}
                                  aria-label={`Message @${m.handle}`}
                                >
                                  <Nt98Icon name="chat" size={14} />
                                </button>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{
                                    ...TOUCH_TARGET_STYLE,
                                    padding: '0 8px',
                                  }}
                                  onClick={() => void startMobileFriendCall(m.handle, false)}
                                  aria-label={`Call @${m.handle}`}
                                >
                                  <Nt98Icon name="phone" size={14} />
                                </button>
                              </Show>
                            </div>
                          </Show>
                        </div>
                      );
                    }}
                  </For>

                  {/* OFFLINE — M */}
                  <div
                    style={{
                      'font-size': scaledPx(11),
                      'font-weight': '700',
                      color: 'var(--nt98-ui-muted, #8a8a8a)',
                      'letter-spacing': '0.5px',
                      'margin-top': '4px',
                    }}
                  >
                    OFFLINE — {offlineServerMembers().length}
                  </div>
                  <Show
                    when={offlineServerMembers().length > 0}
                    fallback={
                      <div
                        style={{
                          'font-size': scaledPx(12),
                          color: 'var(--nt98-ui-dim, #787878)',
                        }}
                      >
                        All known server members are online.
                      </div>
                    }
                  >
                    <For each={offlineServerMembers()}>
                      {(m) => (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px',
                            'background-color': 'var(--nt98-ui-bg, #000000)',
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: TOUCH_GAP,
                            opacity: '0.84',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              gap: '8px',
                              'min-width': '0',
                              flex: '1',
                            }}
                          >
                            <PresenceDot color="var(--nt98-ui-dim, #787878)" />
                            <div style={{ 'min-width': '0', flex: '1' }}>
                              <div
                                style={{
                                  'font-size': scaledPx(13),
                                  'font-weight': '700',
                                  color: 'var(--nt98-ui-text, #dedede)',
                                  'white-space': 'nowrap',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                }}
                              >
                                @{m.handle}
                              </div>
                              <div
                                style={{
                                  'font-size': scaledPx(11),
                                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                                  'white-space': 'nowrap',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                }}
                              >
                                {m.role} · Offline
                              </div>
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: TOUCH_GAP, 'flex-shrink': '0' }}>
                            <Show
                              when={isFriendAccepted(m.handle)}
                              fallback={
                                <Show
                                  when={getFriendshipStatus(m.handle) === 'pending_incoming'}
                                  fallback={
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      disabled={getFriendshipStatus(m.handle) === 'pending_outgoing'}
                                      style={{
                                        ...TOUCH_TARGET_STYLE,
                                        padding: '0 8px',
                                        gap: '4px',
                                        'font-size': scaledChromePx(11),
                                      }}
                                      onClick={() =>
                                        void addFriendByInviteOrHandle(
                                          `@${m.handle}`,
                                          m.displayName,
                                        )
                                      }
                                      aria-label={`Send friend request to @${m.handle}`}
                                    >
                                      {getFriendshipStatus(m.handle) === 'pending_outgoing' ? (
                                        <span>Pending</span>
                                      ) : (
                                        <>
                                          <Nt98Icon name="user-plus" size={13} />
                                          <span>+ Friend</span>
                                        </>
                                      )}
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="win98-btn win98-btn-green"
                                    style={{
                                      ...TOUCH_TARGET_STYLE,
                                      padding: '0 8px',
                                      gap: '4px',
                                      'font-size': scaledChromePx(11),
                                      'font-weight': '700',
                                    }}
                                    onClick={() => void acceptFriendRequest(m.handle)}
                                  >
                                    <Nt98Icon name="check" size={13} />
                                    <span>Accept</span>
                                  </button>
                                </Show>
                              }
                            >
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  padding: '0 8px',
                                }}
                                onClick={() => openMobileFriendDm(m.handle)}
                                aria-label={`Message @${m.handle}`}
                              >
                                <Nt98Icon name="chat" size={14} />
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  ...TOUCH_TARGET_STYLE,
                                  padding: '0 8px',
                                }}
                                onClick={() => void startMobileFriendCall(m.handle, false)}
                                aria-label={`Call @${m.handle}`}
                              >
                                <Nt98Icon name="phone" size={14} />
                              </button>
                            </Show>
                          </div>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              </Show>

              <Show when={activeSheet() === 'files'}>
                <P2pFileHubPanel />
              </Show>
            </div>
          </div>
        </div>
      </Show>

      {/* Portal-hosted Per-Participant Volume (0..200%) & Local Mute Popover */}
      <PeerAudioPopoverHost />
    </div>
  );
};
