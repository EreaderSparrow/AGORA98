/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Dedicated Native-Grade Android Mobile App Shell
   - 100% native single-column mobile ergonomics (Android runtime)
   - Zero desktop multi-column cramming, zero horizontal overflow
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
  onCleanup,
  onMount,
} from 'solid-js';
import {
  activeChannel,
  activeChannelMessages,
  activeDmId,
  activeServer,
  activeServerId,
  addFriendByInviteOrHandle,
  availableCameras,
  availableMics,
  availableSpeakers,
  callActive,
  callFriend,
  closeDm,
  closeGettingStartedModal,
  closeSettingsModal,
  combinedLiveStreams,
  commitLocalMessage,
  connectedVoiceRoomId,
  createTextChannel,
  createVoiceRoom,
  cryptoModalOpen,
  deleteOrLeaveServer,
  deleteTextChannel,
  deleteVoiceRoom,
  deviceState,
  dmThreads,
  ephemeralTransfers,
  friendsList,
  getActiveWorkspaceInviteUri,
  gettingStartedModalOpen,
  handleLocalInputUpdate,
  hangUpCall,
  hasAnyServer,
  hasCompletedProfileSetup,
  liveScreenStats,
  liveScreenStream,
  localCameraStream,
  localDraft,
  localHandle,
  mobileActiveTab,
  myFriendInviteUri,
  notifyMessageViewportIntersected,
  offlineServerMembers,
  onlineServerMembers,
  openFriendDm,
  openGettingStartedModal,
  openOrCreateDm,
  openSettingsModal,
  profileSetupModalOpen,
  refreshHardwareDevices,
  relayModalOpen,
  relayStatus,
  remoteMediaStreams,
  remoteScreenPeers,
  runAppUpdateCheck,
  saveUserProfile,
  screenShareModalOpen,
  selectChannel,
  selectServer,
  serverMembersDirectory,
  servers,
  setCryptoModalOpen,
  setMobileActiveTab,
  setProfileSetupModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  setUiScale,
  settingsModalOpen,
  startLiveUncappedScreenShare,
  startVideoCall,
  startVoiceOnlyCall,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleVoiceRoom,
  uiScale,
  updateCheckState,
  updateChecking,
  updateDeviceState,
  updateUserPrefs,
  userPrefs,
  userProfile,
  voiceRoomOccupants,
  webrtcStats,
} from '../state/consoleStore';
import {
  APP_VERSION,
  type AccentIntensity,
  type ConsoleHistoricMessage,
  type MobileTabId,
  type ThemePresetId,
  type UserPresenceStatus,
} from '../types/nt98';
import { EphemeralTransferWidget } from './EphemeralTransferWidget';
import { MediaStreamVideo } from './MediaStreamVideo';
import { P2pFileHubPanel } from './P2pFileHubPanel';

const PROFILE_SWATCHES = [
  { hex: '#2bd968', name: 'Green' },
  { hex: '#58d1eb', name: 'Cyan' },
  { hex: '#e6b450', name: 'Amber' },
  { hex: '#dedede', name: 'Silver' },
  { hex: '#c792ea', name: 'Violet' },
  { hex: '#ff7a7a', name: 'Coral' },
] as const;

const PRESENCE_OPTIONS: ReadonlyArray<{ id: UserPresenceStatus; label: string; color: string }> = [
  { id: 'online', label: 'Online', color: 'var(--nt98-status-accent, #00ff66)' },
  { id: 'idle', label: 'Idle', color: 'var(--nt98-status-warn, #ffb000)' },
  { id: 'dnd', label: 'DND', color: 'var(--nt98-status-danger, #e05252)' },
  { id: 'invisible', label: 'Invisible', color: 'var(--nt98-ui-dim, #6b6b6b)' },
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

/** Clamped chrome scale so fixed 5-column mobile bars never clip at 150% UI scale on 360px phones */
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
  if (!online || status === 'invisible') return 'var(--nt98-ui-dim, #5a5a5a)';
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

function sanitizeHandleInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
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
const MobileChatStream: Component<{ placeholder: string; compactKeyboard?: boolean }> = (props) => {
  let scrollRef: HTMLDivElement | undefined;
  let composerInputRef: HTMLInputElement | undefined;
  let observer: IntersectionObserver | null = null;
  const [openReceiptId, setOpenReceiptId] = createSignal<string | null>(null);

  const observeRow = (el: HTMLDivElement, msg: ConsoleHistoricMessage) => {
    if (!observer) return;
    el.dataset.channelId = msg.channelId;
    el.dataset.messageId = msg.id;
    observer.observe(el);
  };

  onMount(() => {
    if (typeof IntersectionObserver !== 'undefined' && scrollRef) {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio >= 0.85) {
              const target = entry.target as HTMLElement;
              const ch = target.dataset.channelId;
              const id = target.dataset.messageId;
              if (ch && id) void notifyMessageViewportIntersected(ch, id);
            }
          }
        },
        { root: scrollRef, threshold: [0.85] },
      );
    }
    onCleanup(() => {
      observer?.disconnect();
      observer = null;
    });
  });

  createEffect(() => {
    const count = activeChannelMessages().length;
    const txCount = ephemeralTransfers().length;
    const kb = Boolean(props.compactKeyboard);
    if ((count >= 0 || txCount >= 0 || kb) && scrollRef) {
      queueMicrotask(() => {
        if (scrollRef) scrollRef.scrollTop = scrollRef.scrollHeight;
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
        'background-color': 'var(--nt98-bg-abyss, #000000)',
      }}
    >
      {/* Scrollable Historic Console Log + Inline Ephemeral P2P Transfers */}
      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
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
                End-to-end encrypted channel ready. Messages and live keystrokes stay strictly encrypted on your device.
              </div>
            </Show>
          }
        >
          <For each={activeChannelMessages()}>
            {(msg, idx) => (
              <div
                ref={(el) => observeRow(el, msg)}
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  padding: '4px 2px',
                  'border-bottom': '1px solid var(--nt98-ui-panel, #0d0d0d)',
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

                {/* ITEM 4: Strictly single accent `✓` (44x44px touch target) WITHOUT duplicate right-hand timestamp! */}
                <div style={{ position: 'relative', 'flex-shrink': '0' }}>
                  <Show when={msg.firstSeenHms}>
                    <button
                      type="button"
                      class="nt98-single-check"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--nt98-status-accent, #00ff66)',
                        'font-weight': '700',
                        'font-size': scaledPx(14),
                        padding: '0 6px',
                        margin: '-8px 0',
                        'min-width': '44px',
                        'min-height': '44px',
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
        </Show>

        {/* Inline Live Ephemeral Zero-Cache P2P Transfer Cards (Auto-Vanish at 100% or Abort) */}
        <Show when={ephemeralTransfers().length > 0}>
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '6px',
              'margin-top': '6px',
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

      {/* Live Keystroke Preview Bar (clamped to 44px max-height while soft keyboard is open) */}
      <div
        aria-label="Live Keystroke Preview"
        style={{
          padding: props.compactKeyboard ? '4px 10px' : '8px 10px',
          'min-height': props.compactKeyboard ? '34px' : '48px',
          'max-height': props.compactKeyboard ? '44px' : '96px',
          'overflow-y': 'auto',
          'background-color': 'var(--nt98-ui-bg, #050505)',
          'border-top': '1px solid var(--nt98-status-accent-dim, #0b5e2d)',
          'border-bottom': '1px solid var(--nt98-ui-bevel-mid, #222222)',
          'flex-shrink': '0',
        }}
      >
        <Show
          when={combinedLiveStreams().length > 0}
          fallback={
            <div style={{ 'font-size': scaledPx(13), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
              Live preview ready...
            </div>
          }
        >
          <For each={combinedLiveStreams()}>
            {(stream) => (
              <div
                style={{
                  'font-size': 'var(--nt98-preview-font-size, calc(18px * var(--nt98-ui-scale, 1)))',
                  'line-height': '1.3',
                  'font-weight': '700',
                  color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                  'word-break': 'break-word',
                }}
              >
                <span
                  style={{
                    color: 'var(--nt98-status-accent, #2bd968)',
                    'margin-right': '6px',
                  }}
                >
                  @{stream.senderHandle}:
                </span>
                <span>{stream.liveText}</span>
                <span class="nt98-retro-dots" aria-hidden="true">
                  <span class="nt98-retro-dot">.</span>
                  <span class="nt98-retro-dot">.</span>
                  <span class="nt98-retro-dot">.</span>
                </span>
              </div>
            )}
          </For>
        </Show>
      </div>

      {/* Thumb-Friendly 16px Message Composer */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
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
          gap: '6px',
          padding: '8px',
          'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
          'flex-shrink': '0',
        }}
      >
        <input
          ref={composerInputRef}
          type="text"
          class="win98-inset"
          value={localDraft()}
          onInput={(e) => {
            const el = e.currentTarget;
            void handleLocalInputUpdate(el.value, el.selectionStart ?? el.value.length);
          }}
          placeholder={props.placeholder}
          autocomplete="off"
          spellcheck={false}
          aria-label="Encrypted message input"
          style={{
            flex: '1',
            'min-width': '0',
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
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          style={{
            'min-height': '48px',
            'min-width': '72px',
            padding: '0 14px',
            'font-size': scaledPx(15),
            'font-weight': '700',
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

/* ==========================================================================
   Main Exported MobileAppShell Component
   ========================================================================== */
export const MobileAppShell: Component = () => {
  let shellRef: HTMLDivElement | undefined;

  // Soft-keyboard detection (input focus + visualViewport shrink > 130px)
  const [inputFocused, setInputFocused] = createSignal(false);
  const [viewportKeyboardOpen, setViewportKeyboardOpen] = createSignal(false);
  const keyboardOpen = createMemo(() => inputFocused() || viewportKeyboardOpen());

  // Friends tab UI state
  const [friendFilter, setFriendFilter] = createSignal<'online' | 'all' | 'add'>('online');
  const [friendInput, setFriendInput] = createSignal('');
  const [friendFeedback, setFriendFeedback] = createSignal<{ ok: boolean; text: string } | null>(null);
  const [copiedFriendUri, setCopiedFriendUri] = createSignal(false);

  // DMs drill-down state
  const [dmChatOpen, setDmChatOpen] = createSignal(false);
  const [newDmOpen, setNewDmOpen] = createSignal(false);
  const [newDmHandle, setNewDmHandle] = createSignal('');

  // Servers drill-down & inline CRUD state
  const [serverChatOpen, setServerChatOpen] = createSignal(false);
  const [copiedServerInvite, setCopiedServerInvite] = createSignal(false);
  const [createServerItemKind, setCreateServerItemKind] = createSignal<'text' | 'voice' | null>(null);
  const [createItemName, setCreateItemName] = createSignal('');
  const [createItemTopic, setCreateItemTopic] = createSignal('');
  const [confirmDeleteItemId, setConfirmDeleteItemId] = createSignal<string | null>(null);
  const [confirmLeaveServer, setConfirmLeaveServer] = createSignal(false);

  // Slide-up bottom sheets ('members' | 'files' | null)
  const [activeSheet, setActiveSheet] = createSignal<'members' | 'files' | null>(null);

  // Call tab focused video card
  const [focusedCardId, setFocusedCardId] = createSignal<string | null>(null);

  // Profile tab editable state
  const [profName, setProfName] = createSignal(userProfile().displayName);
  const [profHandle, setProfHandle] = createSignal(userProfile().handle);
  const [profStatus, setProfStatus] = createSignal(userProfile().statusText);
  const [profBio, setProfBio] = createSignal(userProfile().bio ?? '');
  const [profColor, setProfColor] = createSignal(userProfile().avatarColor);
  const [profPresence, setProfPresence] = createSignal<UserPresenceStatus>(
    userProfile().presenceStatus ?? 'online',
  );
  const [profSavedNote, setProfSavedNote] = createSignal<string | null>(null);

  createEffect(() => {
    const p = userProfile();
    setProfName(p.displayName);
    setProfHandle(p.handle);
    setProfStatus(p.statusText);
    setProfBio(p.bio ?? '');
    setProfColor(p.avatarColor);
    setProfPresence(p.presenceStatus ?? 'online');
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

  const inMobileChatView = createMemo<boolean>(
    () =>
      (mobileActiveTab() === 'dms' && Boolean(dmChatOpen() && activeDmId())) ||
      (mobileActiveTab() === 'servers' && hasAnyServer() && serverChatOpen()),
  );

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
    if (cryptoModalOpen()) {
      setCryptoModalOpen(false);
      return true;
    }
    if (screenShareModalOpen()) {
      setScreenShareModalOpen(false);
      return true;
    }
    if (relayModalOpen()) {
      setRelayModalOpen(false);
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
    if (profileSetupModalOpen() && hasCompletedProfileSetup()) {
      setProfileSetupModalOpen(false);
      return true;
    }
    return false;
  };

  // Android System Back Gesture / Hardware Back Button History Synchronization
  const hasMobileBackLayer = createMemo<boolean>(() => {
    if (profileSetupModalOpen()) return true;
    if (hasDismissibleModalOpen()) return true;
    if (activeSheet() !== null) return true;
    if (mobileActiveTab() === 'call' && focusedCardId() !== null) return true;
    if (mobileActiveTab() === 'dms' && Boolean(dmChatOpen() && activeDmId())) return true;
    if (mobileActiveTab() === 'servers' && hasAnyServer() && serverChatOpen()) return true;
    if (mobileActiveTab() !== 'friends') return true;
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

  createEffect(() => {
    hasMobileBackLayer();
    syncMobileHistoryGuard();
  });

  onMount(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      if (suppressPopCount > 0) {
        suppressPopCount -= 1;
        historyGuardArmed = false;
        syncMobileHistoryGuard();
        return;
      }
      historyGuardArmed = false;

      // Mandatory first-run onboarding: consume Back & re-arm without closing modal or exiting app
      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) {
        syncMobileHistoryGuard();
        return;
      }

      if (dismissTopModal()) {
        syncMobileHistoryGuard();
        return;
      }

      if (activeSheet() !== null) {
        setActiveSheet(null);
      } else if (mobileActiveTab() === 'call' && focusedCardId() !== null) {
        setFocusedCardId(null);
      } else if (mobileActiveTab() === 'dms' && dmChatOpen()) {
        setDmChatOpen(false);
        closeDm();
      } else if (mobileActiveTab() === 'servers' && serverChatOpen()) {
        setServerChatOpen(false);
      } else if (mobileActiveTab() !== 'friends') {
        setMobileActiveTab('friends');
      }

      // Re-arm immediately if a parent layer (open sheet/chat/focus or non-root tab) remains underneath
      syncMobileHistoryGuard();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeSheet() !== null && !hasDismissibleModalOpen()) {
        e.preventDefault();
        setActiveSheet(null);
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

    const screenOrientation =
      typeof screen !== 'undefined' ? screen.orientation : undefined;

    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
    vv?.addEventListener('resize', onViewportResize);
    window.addEventListener('orientationchange', onOrientationChange);
    screenOrientation?.addEventListener?.('change', onOrientationChange);
    syncMobileHistoryGuard();

    onCleanup(() => {
      clearOrientationTimers();
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
      vv?.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onOrientationChange);
      screenOrientation?.removeEventListener?.('change', onOrientationChange);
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

  // Alias matching contract
  const voiceConnected = () => callActive();
  const hasLocalStandaloneMedia = () =>
    !voiceConnected() && (Boolean(localCameraStream()) || liveScreenStats().active);

  const activeVoiceRoomName = createMemo(() => {
    const rid = connectedVoiceRoomId();
    if (!rid) return 'Voice Room';
    for (const s of servers()) {
      const r = s.voiceRooms.find((vr) => vr.id === rid);
      if (r) return r.name;
    }
    return rid.startsWith('dm:') ? 'Direct E2EE Call' : `#${rid}`;
  });

  const onlineFriends = createMemo(() => friendsList().filter((f) => f.online));
  const filteredFriends = createMemo(() =>
    friendFilter() === 'online' ? onlineFriends() : friendsList(),
  );

  const serverMemberSuggestions = createMemo(() => {
    const friendSet = new Set(friendsList().map((f) => f.handle.toLowerCase()));
    const me = localHandle().toLowerCase();
    return serverMembersDirectory().filter(
      (m) => m.handle.toLowerCase() !== me && !friendSet.has(m.handle.toLowerCase()),
    );
  });

  const totalUnreadDms = createMemo(() =>
    dmThreads().reduce((acc, t) => acc + (t.unreadCount || 0), 0),
  );

  const activeDmThread = createMemo(() => {
    const id = activeDmId();
    if (!id) return null;
    return dmThreads().find((t) => t.id === id) ?? null;
  });

  const [videoDims, setVideoDims] = createSignal<Record<string, { w: number; h: number }>>({});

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
    if (scr) {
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

  createEffect(() => {
    const fid = focusedCardId();
    if (!fid) return;
    const cards = callVideoCards();
    if (cards.length < 2 || !cards.some((c) => c.id === fid)) {
      setFocusedCardId(null);
    }
  });

  const handleFlipMobileCamera = async () => {
    const cams = availableCameras();
    if (cams.length <= 1) return;
    const currentId =
      localCameraStream()?.getVideoTracks()[0]?.getSettings?.()?.deviceId ||
      deviceState().cameraDeviceId;
    const idx = cams.findIndex((c) => c.deviceId === currentId);
    const nextCam = cams[(idx + 1 + cams.length) % cams.length];
    if (!nextCam) return;
    const wasOpen = localCameraStream() !== null;
    if (wasOpen) {
      await toggleCameraActive();
    }
    updateDeviceState({ cameraDeviceId: nextCam.deviceId });
    if (wasOpen) {
      await toggleCameraActive();
    }
  };

  const callParticipants = createMemo(() => {
    const rid = connectedVoiceRoomId();
    if (!rid) return [];
    return voiceRoomOccupants(rid);
  });

  const handleAddFriendSubmit = async (e?: Event) => {
    e?.preventDefault();
    const raw = friendInput().trim();
    if (!raw) return;
    const res = await addFriendByInviteOrHandle(raw);
    if (res.ok) {
      setFriendInput('');
      setFriendFeedback({
        ok: true,
        text: `Added @${res.friend?.handle ?? 'friend'} to your encrypted Friends list.`,
      });
    } else {
      setFriendFeedback({ ok: false, text: res.error || 'Could not add friend.' });
    }
  };

  const handleCopyFriendLink = async () => {
    const ok = await copyMobileText(myFriendInviteUri());
    if (ok) {
      setCopiedFriendUri(true);
      window.setTimeout(() => setCopiedFriendUri(false), 2200);
    }
  };

  const handleCopyServerInvite = async () => {
    const uri = getActiveWorkspaceInviteUri();
    if (!uri) {
      setRelayModalOpen(true);
      return;
    }
    const ok = await copyMobileText(uri);
    if (ok) {
      setCopiedServerInvite(true);
      window.setTimeout(() => setCopiedServerInvite(false), 2200);
    } else {
      setRelayModalOpen(true);
    }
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

  const openMobileFriendDm = (handle: string) => {
    openFriendDm(handle);
    setDmChatOpen(true);
    setActiveSheet(null);
    setMobileActiveTab('dms');
  };

  const startMobileFriendCall = async (handle: string, withVideo: boolean) => {
    setActiveSheet(null);
    setMobileActiveTab('call');
    await callFriend(handle, withVideo);
  };

  const handleSaveMobileProfile = (e: Event) => {
    e.preventDefault();
    const name = profName().trim();
    const handle = sanitizeHandleInput(profHandle() || name);
    if (!name || !handle) {
      setProfSavedNote('Display Name and @handle are required.');
      return;
    }
    saveUserProfile({
      displayName: name,
      handle,
      statusText: profStatus().trim() || 'Online',
      avatarColor: profColor(),
      bio: profBio().trim(),
      presenceStatus: profPresence(),
    });
    setProfHandle(handle);
    setProfSavedNote(`Saved profile for ${name} (@${handle}).`);
    window.setTimeout(() => setProfSavedNote(null), 2600);
  };

  const NAV_TABS: ReadonlyArray<{ id: MobileTabId; icon: string; label: string }> = [
    { id: 'friends', icon: '🏠', label: 'Friends' },
    { id: 'dms', icon: '💬', label: 'DMs' },
    { id: 'servers', icon: '🖥', label: 'Servers' },
    { id: 'call', icon: '📞', label: 'Call' },
    { id: 'profile', icon: '👤', label: 'Profile' },
  ];

  const shellStyle = (): JSX.CSSProperties => ({
    '--nt98-ui-scale': String(uiScale()),
    '--nt98-chat-font-size': `calc(${userPrefs().chatFontSizePx}px * var(--nt98-ui-scale, 1))`,
    '--nt98-preview-font-size': `calc(${userPrefs().previewFontSizePx}px * var(--nt98-ui-scale, 1))`,
    width: '100vw',
    height: '100dvh',
    'max-width': '100vw',
    overflow: 'hidden',
    'overflow-x': 'hidden',
    display: 'flex',
    'flex-direction': 'column',
    'background-color': 'var(--nt98-bg-abyss, #000000)',
    color: 'var(--nt98-ui-text, #dedede)',
    'padding-top': 'env(safe-area-inset-top, 0px)',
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
      {/* Floating Mini-Call Bar whenever in E2EE call & viewing another tab */}
      <Show when={voiceConnected() && mobileActiveTab() !== 'call'}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setMobileActiveTab('call')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') setMobileActiveTab('call');
          }}
          style={{
            'min-height': '48px',
            padding: '4px 8px',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '6px',
            'background-color': 'var(--nt98-status-accent-bg, #041d0e)',
            'border-bottom': '2px solid var(--nt98-status-accent, #00ff66)',
            color: 'var(--nt98-status-accent, #00ff66)',
            cursor: 'pointer',
            'flex-shrink': '0',
          }}
        >
          <div
            style={{
              flex: '1',
              'min-width': '0',
              'font-size': scaledChromePx(12),
              'font-weight': '700',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
          >
            🔊 In E2EE Call — {activeVoiceRoomName()} • Tap to return
          </div>
          <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
            <button
              type="button"
              class={`win98-btn ${deviceState().micMuted ? 'win98-btn-amber is-active' : ''}`}
              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
              onClick={(e) => {
                e.stopPropagation();
                toggleMicMute();
              }}
            >
              {deviceState().micMuted ? 'Unmute' : 'Mute'}
            </button>
            <button
              type="button"
              class="win98-btn win98-btn-danger"
              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
              onClick={(e) => {
                e.stopPropagation();
                hangUpCall();
              }}
            >
              End
            </button>
          </div>
        </div>
      </Show>

      {/* Secondary Active Media Banner if Camera or Screen Share is active outside a voice room */}
      <Show when={hasLocalStandaloneMedia() && mobileActiveTab() !== 'call'}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setMobileActiveTab('call')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') setMobileActiveTab('call');
          }}
          style={{
            'min-height': '48px',
            padding: '4px 8px',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '6px',
            'background-color': 'var(--nt98-status-accent-bg, #041d0e)',
            'border-bottom': '2px solid var(--nt98-status-accent, #00ff66)',
            color: 'var(--nt98-status-accent, #00ff66)',
            cursor: 'pointer',
            'flex-shrink': '0',
          }}
        >
          <div
            style={{
              flex: '1',
              'min-width': '0',
              'font-size': scaledChromePx(12),
              'font-weight': '700',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
          >
            📹 Active Camera / Screen Stream • Tap to return
          </div>
          <button
            type="button"
            class="win98-btn win98-btn-danger"
            style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
            onClick={(e) => {
              e.stopPropagation();
              hangUpCall();
            }}
          >
            Stop
          </button>
        </div>
      </Show>

      {/* Main Content Area (100% single-column mobile screen) */}
      <main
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
              TAB 1: FRIENDS
             ================================================================ */}
          <Match when={mobileActiveTab() === 'friends'}>
            <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
              <header
                style={{
                  'min-height': '48px',
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                  'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                  'flex-shrink': '0',
                }}
              >
                <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0' }}>
                  <strong style={{ color: 'var(--nt98-status-accent, #00ff66)', 'font-size': scaledChromePx(15) }}>
                    AGORA98
                  </strong>
                  <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)', 'font-size': scaledChromePx(12) }}>
                    Friends
                  </span>
                </div>
                <span
                  style={{
                    'font-size': scaledChromePx(11),
                    'flex-shrink': '0',
                    color:
                      relayStatus().mode === 'LIVE'
                        ? 'var(--nt98-status-accent, #00ff66)'
                        : 'var(--nt98-status-warn, #ffb000)',
                  }}
                >
                  <PresenceDot
                    color={
                      relayStatus().mode === 'LIVE'
                        ? 'var(--nt98-status-accent, #00ff66)'
                        : 'var(--nt98-status-warn, #ffb000)'
                    }
                    size={8}
                  />{' '}
                  {relayStatus().mode === 'LIVE' ? 'LIVE' : 'STANDBY'}
                </span>
              </header>

              {/* Filter Pills Row */}
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
                  gap: '6px',
                  padding: '8px',
                  'background-color': 'var(--nt98-ui-bg, #000000)',
                  'border-bottom': '1px solid var(--nt98-ui-bevel-mid, #222222)',
                  'flex-shrink': '0',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'online' ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    'min-height': '48px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'font-size': scaledChromePx(13),
                    'font-weight': '700',
                  }}
                  onClick={() => setFriendFilter('online')}
                >
                  Online ({onlineFriends().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'all' ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    'min-height': '48px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'font-size': scaledChromePx(13),
                    'font-weight': '700',
                  }}
                  onClick={() => setFriendFilter('all')}
                >
                  All ({friendsList().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'add' ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    'min-height': '48px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'font-size': scaledChromePx(13),
                    'font-weight': '700',
                  }}
                  onClick={() => setFriendFilter('add')}
                >
                  + Add
                </button>
              </div>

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
                {/* + Add Friend Card */}
                <Show when={friendFilter() === 'add'}>
                  <form
                    onSubmit={(e) => void handleAddFriendSubmit(e)}
                    class="win98-outset-thin"
                    style={{
                      padding: '10px',
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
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
                    <input
                      type="text"
                      class="win98-inset"
                      value={friendInput()}
                      onInput={(e) => setFriendInput(e.currentTarget.value)}
                      placeholder="agora98://friend?... or @handle"
                      autocomplete="off"
                      spellcheck={false}
                      style={{
                        width: '100%',
                        'min-height': '48px',
                        padding: '8px 10px',
                        'font-size': '16px',
                        'background-color': 'var(--nt98-ui-bg, #000000)',
                        color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                        border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      }}
                    />
                    <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{
                          flex: '1',
                          'min-height': '48px',
                          'font-size': scaledPx(14),
                          'font-weight': '700',
                        }}
                      >
                        + Add Friend
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ flex: '1', 'min-height': '48px', 'font-size': scaledPx(13) }}
                        onClick={() => void handleCopyFriendLink()}
                      >
                        {copiedFriendUri() ? '✓ Link Copied' : 'Copy My Friend Link'}
                      </button>
                    </div>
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
                </Show>

                {/* Copy My Friend Link shortcut on Online/All tabs */}
                <Show when={friendFilter() !== 'add'}>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ width: '100%', 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => void handleCopyFriendLink()}
                  >
                    {copiedFriendUri() ? '✓ Copied My Friend Link' : 'Copy My Friend Link'}
                  </button>
                </Show>

                {/* Friends List */}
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
                      {friendFilter() === 'online'
                        ? 'No friends currently online. Switch to "All" or "+ Add" to connect.'
                        : 'No friends saved yet. Tap "+ Add" or add people from your servers below.'}
                    </div>
                  }
                >
                  <For each={filteredFriends()}>
                    {(f) => (
                      <div
                        class="win98-outset-thin"
                        style={{
                          padding: '8px',
                          'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          gap: '8px',
                        }}
                      >
                        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                          <div
                            style={{
                              width: '36px',
                              height: '36px',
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
                                gap: '6px',
                                'font-weight': '700',
                                'font-size': scaledPx(14),
                                color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                              }}
                            >
                              <PresenceDot color={presenceColor(f.online, f.presenceStatus)} />
                              <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                                {f.displayName || `@${f.handle}`}
                              </span>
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
                              @{f.handle} · {f.statusText || (f.online ? 'Online' : 'Offline')}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ 'min-height': '48px', 'min-width': '48px', padding: '0 8px', 'font-size': scaledChromePx(13) }}
                            onClick={() => openMobileFriendDm(f.handle)}
                            aria-label={`DM @${f.handle}`}
                          >
                            💬 DM
                          </button>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{ 'min-height': '48px', 'min-width': '48px', padding: '0 8px', 'font-size': scaledChromePx(13) }}
                            onClick={() => void startMobileFriendCall(f.handle, false)}
                            aria-label={`Call @${f.handle}`}
                          >
                            📞
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </Show>

                {/* From Your Servers Suggestions */}
                <Show when={serverMemberSuggestions().length > 0}>
                  <div style={{ 'margin-top': '6px', display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <div
                      style={{
                        'font-size': scaledPx(11),
                        'font-weight': '700',
                        color: 'var(--nt98-ui-muted, #8a8a8a)',
                        'letter-spacing': '0.5px',
                      }}
                    >
                      FROM YOUR SERVERS ({serverMemberSuggestions().length})
                    </div>
                    <For each={serverMemberSuggestions()}>
                      {(m) => (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px',
                            'background-color': 'var(--nt98-ui-bg, #000000)',
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
                          }}
                        >
                          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                            <PresenceDot color={presenceColor(m.online, m.presenceStatus)} />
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
                                @{m.handle}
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
                                {m.online ? 'Online' : 'Offline'} · {m.role}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                              onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                              aria-label={`Add @${m.handle} as friend`}
                            >
                              +
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-green"
                              style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                              onClick={() => openMobileFriendDm(m.handle)}
                              aria-label={`Message @${m.handle}`}
                            >
                              💬
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                              onClick={() => void startMobileFriendCall(m.handle, false)}
                              aria-label={`Call @${m.handle}`}
                            >
                              📞
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>
          </Match>

          {/* ================================================================
              TAB 2: DIRECT MESSAGES (List -> Full-Screen Mobile DM Chat)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'dms'}>
            <Show
              when={dmChatOpen() && activeDmId()}
              fallback={
                <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
                  <header
                    style={{
                      'min-height': '48px',
                      padding: '6px 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <strong style={{ color: 'var(--nt98-status-accent, #00ff66)', 'font-size': scaledChromePx(15) }}>
                      Direct Messages
                    </strong>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={{ 'min-height': '48px', padding: '0 12px', 'font-size': scaledChromePx(13) }}
                      onClick={() => setNewDmOpen((v) => !v)}
                    >
                      {newDmOpen() ? 'Close' : '+ New DM'}
                    </button>
                  </header>

                  <Show when={newDmOpen()}>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const clean = sanitizeHandleInput(newDmHandle());
                        if (!clean || clean === localHandle()) return;
                        openOrCreateDm(clean);
                        setNewDmHandle('');
                        setNewDmOpen(false);
                        setDmChatOpen(true);
                      }}
                      style={{
                        display: 'flex',
                        gap: '6px',
                        padding: '8px',
                        'background-color': 'var(--nt98-ui-bg, #000000)',
                        'border-bottom': '1px solid var(--nt98-ui-bevel-mid, #222222)',
                      }}
                    >
                      <input
                        type="text"
                        class="win98-inset"
                        value={newDmHandle()}
                        onInput={(e) => setNewDmHandle(e.currentTarget.value)}
                        placeholder="@handle to message..."
                        style={{
                          flex: '1',
                          'min-height': '48px',
                          'font-size': '16px',
                          padding: '6px 10px',
                          'background-color': 'var(--nt98-ui-bg, #000000)',
                          color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                          border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                        }}
                      />
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{ 'min-height': '48px', padding: '0 14px', 'font-size': scaledPx(13) }}
                      >
                        Open
                      </button>
                    </form>
                  </Show>

                  <div
                    style={{
                      flex: '1',
                      'overflow-y': 'auto',
                      'overflow-x': 'hidden',
                      padding: '10px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <Show
                      when={dmThreads().length > 0}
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
                          No direct messages yet. Tap "+ New DM" or message someone from the Friends or Servers tab.
                        </div>
                      }
                    >
                      <For each={dmThreads()}>
                        {(th) => (
                          <button
                            type="button"
                            class="win98-outset-thin"
                            onClick={() => {
                              openOrCreateDm(th.peerHandle, th.peerDisplayName);
                              setDmChatOpen(true);
                            }}
                            style={{
                              width: '100%',
                              'min-height': '56px',
                              padding: '8px 10px',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '10px',
                              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                              color: 'var(--nt98-ui-text, #dedede)',
                              'text-align': 'left',
                              cursor: 'pointer',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'min-width': '0', flex: '1' }}>
                              <div
                                style={{
                                  width: '36px',
                                  height: '36px',
                                  'background-color':
                                    th.peerColor || 'var(--nt98-status-accent, #2bd968)',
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
                                    'font-weight': '700',
                                    'font-size': scaledPx(14),
                                    color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                    overflow: 'hidden',
                                    'text-overflow': 'ellipsis',
                                    'white-space': 'nowrap',
                                  }}
                                >
                                  {th.peerDisplayName || `@${th.peerHandle}`}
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
                                  @{th.peerHandle} · E2EE Direct Message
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
                                }}
                              >
                                {th.unreadCount}
                              </span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </Show>
                  </div>
                </div>
              }
            >
              {/* Step B: Full-Screen Mobile DM Chat View */}
              <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
                <header
                  style={{
                    'min-height': '48px',
                    padding: '4px 8px',
                    display: 'flex',
                    'align-items': 'center',
                    'justify-content': 'space-between',
                    gap: '6px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    'flex-shrink': '0',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{
                      'min-height': '48px',
                      padding: '0 10px',
                      'font-size': scaledChromePx(13),
                      'font-weight': '700',
                      'flex-shrink': '0',
                    }}
                    onClick={() => {
                      setDmChatOpen(false);
                      closeDm();
                    }}
                  >
                    ← Back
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
                      {activeDmThread()?.peerDisplayName || activeChannel().name}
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
                      E2EE Direct Message
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', 'min-width': '44px', 'font-size': scaledChromePx(16) }}
                      aria-label="Voice Call"
                      onClick={() => {
                        setMobileActiveTab('call');
                        void startVoiceOnlyCall();
                      }}
                    >
                      📞
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', 'min-width': '44px', 'font-size': scaledChromePx(16) }}
                      aria-label="Video Call"
                      onClick={() => {
                        setMobileActiveTab('call');
                        void startVideoCall();
                      }}
                    >
                      📹
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', 'min-width': '44px', 'font-size': scaledChromePx(16) }}
                      aria-label="P2P File Share"
                      onClick={() => setActiveSheet('files')}
                    >
                      📁
                    </button>
                  </div>
                </header>

                <MobileChatStream
                  placeholder={`Message ${activeChannel().name}...`}
                  compactKeyboard={keyboardOpen()}
                />
              </div>
            </Show>
          </Match>

          {/* ================================================================
              TAB 3: SERVERS (Empty State OR Step A Browser -> Step B Chat)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'servers'}>
            <Show
              when={hasAnyServer()}
              fallback={
                <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
                  <header
                    style={{
                      'min-height': '48px',
                      padding: '6px 12px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <strong style={{ color: 'var(--nt98-status-accent, #00ff66)', 'font-size': scaledChromePx(15) }}>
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
                      <div style={{ 'font-size': scaledPx(13), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Create your own private end-to-end encrypted server in 1 tap, or paste a friend&apos;s
                        agora98:// invite link to join theirs. Nothing is ever stored in the cloud.
                      </div>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={{ 'min-height': '48px', 'font-size': scaledPx(14), 'font-weight': '700' }}
                          onClick={() => openGettingStartedModal('create')}
                        >
                          + Create Server
                        </button>
                        <button
                          type="button"
                          class="win98-btn"
                          style={{ 'min-height': '48px', 'font-size': scaledPx(14), 'font-weight': '700' }}
                          onClick={() => openGettingStartedModal('join')}
                        >
                          → Join Friend&apos;s Server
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
                  /* Step A: Server & Channel Browser */
                  <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
                    {/* Horizontal 48px Server Switcher Strip */}
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: '6px',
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
                                'min-height': '48px',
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
                          'min-height': '48px',
                          padding: '0 12px',
                          'font-size': scaledChromePx(13),
                          'flex-shrink': '0',
                        }}
                        onClick={() => openGettingStartedModal('create')}
                      >
                        + Create / Join Server
                      </button>
                    </div>

                    {/* Active Server Channels & Voice Rooms */}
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
                          gap: '8px',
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
                            <div style={{ 'font-size': scaledPx(11), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                              {onlineServerMembers().length} online · {serverMembersDirectory().length} total members
                            </div>
                          </div>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12), 'flex-shrink': '0' }}
                            onClick={() => setActiveSheet('members')}
                          >
                            👥 Members ({serverMembersDirectory().length})
                          </button>
                        </div>

                        {/* Mobile Server Management Actions: + Invite, Relay/Invite Manager & Two-Tap Leave Server */}
                        <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ flex: '1', 'min-height': '48px', 'font-size': scaledChromePx(12), 'font-weight': '700' }}
                            onClick={() => void handleCopyServerInvite()}
                          >
                            {copiedServerInvite() ? '✓ Invite Copied' : '+ Invite Link'}
                          </button>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
                            onClick={() => setRelayModalOpen(true)}
                          >
                            🔗 Relay / Keys
                          </button>
                          <Show
                            when={confirmLeaveServer()}
                            fallback={
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
                                onClick={() => setConfirmLeaveServer(true)}
                              >
                                Leave Server
                              </button>
                            }
                          >
                            <button
                              type="button"
                              class="win98-btn win98-btn-danger"
                              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12), 'font-weight': '700' }}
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
                              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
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
                            gap: '8px',
                          }}
                        >
                          <div style={{ 'font-size': scaledPx(13), 'font-weight': '700', color: 'var(--nt98-status-accent, #00ff66)' }}>
                            {createServerItemKind() === 'text' ? 'Create Encrypted #Channel' : 'Create Voice & Video Room'}
                          </div>
                          <input
                            type="text"
                            class="win98-inset"
                            value={createItemName()}
                            onInput={(e) => setCreateItemName(e.currentTarget.value)}
                            placeholder={createServerItemKind() === 'text' ? 'channel-name' : 'Voice Room Name'}
                            aria-label="New channel or room name"
                            style={{
                              width: '100%',
                              'min-height': '48px',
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
                                width: '100%',
                                'min-height': '48px',
                                'font-size': '16px',
                                padding: '8px 10px',
                                'background-color': 'var(--nt98-ui-bg, #000000)',
                                color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                                border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                              }}
                            />
                          </Show>
                          <div style={{ display: 'flex', gap: '8px' }}>
                            <button
                              type="submit"
                              class="win98-btn win98-btn-green"
                              style={{ flex: '1', 'min-height': '48px', 'font-size': scaledPx(13), 'font-weight': '700' }}
                            >
                              Create
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ flex: '1', 'min-height': '48px', 'font-size': scaledPx(13) }}
                              onClick={() => setCreateServerItemKind(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      </Show>

                      {/* Text Channels */}
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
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
                            style={{ 'min-height': '44px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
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
                            <div style={{ display: 'flex', gap: '6px', 'align-items': 'stretch' }}>
                              <button
                                type="button"
                                class="win98-outset-thin"
                                onClick={() => {
                                  closeDm();
                                  selectChannel(ch.id);
                                  setServerChatOpen(true);
                                }}
                                style={{
                                  flex: '1',
                                  'min-width': '0',
                                  'min-height': '48px',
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
                                <span style={{ 'font-size': scaledPx(11), color: 'var(--nt98-ui-muted, #8a8a8a)', 'flex-shrink': '0' }}>
                                  E2EE →
                                </span>
                              </button>
                              <Show when={idx() > 0}>
                                <Show
                                  when={confirmDeleteItemId() === ch.id}
                                  fallback={
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      style={{ 'min-height': '48px', 'min-width': '44px', 'font-size': scaledChromePx(14) }}
                                      aria-label={`Delete #${ch.name}`}
                                      onClick={() => setConfirmDeleteItemId(ch.id)}
                                    >
                                      ×
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="win98-btn win98-btn-danger"
                                    style={{ 'min-height': '48px', padding: '0 10px', 'font-size': scaledChromePx(12), 'font-weight': '700' }}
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

                      {/* Voice Rooms */}
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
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
                            VOICE &amp; VIDEO ROOMS (SFRAME E2EE)
                          </div>
                          <button
                            type="button"
                            class={`win98-btn ${createServerItemKind() === 'voice' ? 'win98-btn-green is-active' : ''}`}
                            style={{ 'min-height': '44px', padding: '0 10px', 'font-size': scaledChromePx(12) }}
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
                              <div style={{ display: 'flex', gap: '6px', 'align-items': 'stretch' }}>
                                <button
                                  type="button"
                                  class={`win98-outset-thin ${isHere() ? 'win98-btn-green' : ''}`}
                                  onClick={() => {
                                    if (!isHere()) void toggleVoiceRoom(room.id);
                                    setMobileActiveTab('call');
                                  }}
                                  style={{
                                    flex: '1',
                                    'min-width': '0',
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
                                  <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                                    🔊 {room.name}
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
                                    {isHere() ? 'Connected · Open Call' : `${occupants().length} in room`}
                                  </span>
                                </button>
                                <Show when={idx() > 0}>
                                  <Show
                                    when={confirmDeleteItemId() === room.id}
                                    fallback={
                                      <button
                                        type="button"
                                        class="win98-btn"
                                        style={{ 'min-height': '52px', 'min-width': '44px', 'font-size': scaledChromePx(14) }}
                                        aria-label={`Delete ${room.name}`}
                                        onClick={() => setConfirmDeleteItemId(room.id)}
                                      >
                                        ×
                                      </button>
                                    }
                                  >
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-danger"
                                      style={{ 'min-height': '52px', padding: '0 10px', 'font-size': scaledChromePx(12), 'font-weight': '700' }}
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
                            );
                          }}
                        </For>
                      </div>
                    </div>
                  </div>
                }
              >
                {/* Step B: Full-Screen Mobile Channel Chat */}
                <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
                  <header
                    style={{
                      'min-height': '48px',
                      padding: '4px 8px',
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: '6px',
                      'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'flex-shrink': '0',
                    }}
                  >
                    <button
                      type="button"
                      class="win98-btn"
                      style={{
                        'min-height': '48px',
                        padding: '0 10px',
                        'font-size': scaledChromePx(13),
                        'font-weight': '700',
                        'flex-shrink': '0',
                      }}
                      onClick={() => setServerChatOpen(false)}
                    >
                      ← Channels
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
                      >
                        {activeServer().name}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ 'min-height': '48px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                        onClick={() => setActiveSheet('members')}
                      >
                        👥 ({serverMembersDirectory().length})
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ 'min-height': '48px', 'min-width': '44px', 'font-size': scaledChromePx(15) }}
                        aria-label="P2P Files"
                        onClick={() => setActiveSheet('files')}
                      >
                        📁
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
              TAB 4: CALL (Dedicated Full-Screen Mobile Voice & Video UI)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'call'}>
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                flex: '1',
                'min-height': '0',
                'background-color': 'var(--nt98-bg-abyss, #000000)',
              }}
            >
              <header
                style={{
                  'min-height': '48px',
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                  'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                  'flex-shrink': '0',
                }}
              >
                <div style={{ 'min-width': '0', flex: '1' }}>
                  <div
                    style={{
                      'font-size': scaledChromePx(14),
                      'font-weight': '700',
                      color: voiceConnected()
                        ? 'var(--nt98-status-accent, #00ff66)'
                        : 'var(--nt98-ui-text, #dedede)',
                      overflow: 'hidden',
                      'text-overflow': 'ellipsis',
                      'white-space': 'nowrap',
                    }}
                  >
                    {voiceConnected() ? `🔊 ${activeVoiceRoomName()}` : '📞 E2EE Voice & Video'}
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
                    SFrame RFC 9605 · TURN/STUN · {webrtcStats().connectedPeers} direct peer(s)
                  </div>
                </div>
                <span
                  style={{
                    padding: '2px 6px',
                    border: '1px solid var(--nt98-status-accent, #00ff66)',
                    color: 'var(--nt98-status-accent, #00ff66)',
                    'font-size': scaledChromePx(10),
                    'font-weight': '700',
                    'flex-shrink': '0',
                  }}
                >
                  E2EE SFRAME
                </span>
              </header>

              {/* Video / Participant Stage */}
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
                <Show when={callVideoCards().length > 0}>
                  <For each={callVideoCards()}>
                    {(card) => {
                      const dim = () => videoDims()[card.id];
                      const aspectCss = () => {
                        const d = dim();
                        return d && d.w > 0 && d.h > 0 ? `${d.w} / ${d.h}` : '16 / 9';
                      };
                      const resBadge = () => {
                        const d = dim();
                        return d && d.w > 0 && d.h > 0 ? ` · ${d.w}×${d.h}` : '';
                      };
                      const isMultiUnfocused = () =>
                        callVideoCards().length >= 2 && focusedCardId() !== card.id;

                      return (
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
                            onClick={() =>
                              setFocusedCardId((cur) => (cur === card.id ? null : card.id))
                            }
                            style={{
                              width: '100%',
                              'aspect-ratio': aspectCss(),
                              'max-height': '56dvh',
                              ...(isMultiUnfocused() ? { 'max-height': '34dvh' } : {}),
                              'background-color': 'var(--nt98-bg-abyss, #000000)',
                              position: 'relative',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'center',
                              overflow: 'hidden',
                              cursor: callVideoCards().length >= 2 ? 'pointer' : 'default',
                            }}
                          >
                            <Show
                              when={card.stream}
                              fallback={
                                <Show when={card.thumbUrl}>
                                  {(url) => (
                                    <img
                                      src={url()}
                                      alt={card.label}
                                      style={{
                                        width: '100%',
                                        height: '100%',
                                        'max-width': '100%',
                                        'max-height': '100%',
                                        'object-fit': 'contain',
                                      }}
                                    />
                                  )}
                                </Show>
                              }
                            >
                              {(st) => (
                                <MediaStreamVideo
                                  stream={st()}
                                  fit="contain"
                                  mirror={card.mirror}
                                  muted={card.id.startsWith('local:') || card.kind === 'camera'}
                                  onIntrinsicSize={(w, h) =>
                                    setVideoDims((prev) => ({ ...prev, [card.id]: { w, h } }))
                                  }
                                />
                              )}
                            </Show>
                          </div>
                          <div
                            style={{
                              padding: '4px 8px',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                              'font-size': scaledPx(12),
                              color: 'var(--nt98-status-accent, #00ff66)',
                              'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            }}
                          >
                            <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                              {card.label}
                              {resBadge()} · Uncropped Full Frame
                            </span>
                            <Show when={card.id === 'local:camera' && availableCameras().length > 1}>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  'min-height': '44px',
                                  'min-width': '44px',
                                  padding: '0 8px',
                                  'font-size': scaledChromePx(12),
                                  'flex-shrink': '0',
                                }}
                                onClick={() => void handleFlipMobileCamera()}
                                aria-label="Flip front or rear camera"
                              >
                                🔄 Flip
                              </button>
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </Show>

                {/* Audio-Only Participant Grid or Idle Join Prompt */}
                <Show
                  when={voiceConnected()}
                  fallback={
                    <div
                      class="win98-inset"
                      style={{
                        margin: 'auto 0',
                        padding: '18px 14px',
                        'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                        'text-align': 'center',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '10px',
                      }}
                    >
                      <div
                        style={{
                          'font-size': scaledPx(15),
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                        }}
                      >
                        Not currently in a call
                      </div>
                      <Show
                        when={hasAnyServer() || Boolean(activeDmId())}
                        fallback={
                          <>
                            <div style={{ 'font-size': scaledPx(12), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                              Create or join a server, or call a friend directly from Friends / DMs.
                            </div>
                            <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                              <button
                                type="button"
                                class="win98-btn win98-btn-green"
                                style={{
                                  flex: '1',
                                  'min-height': '48px',
                                  'font-size': scaledPx(13),
                                  'font-weight': '700',
                                }}
                                onClick={() => setMobileActiveTab('friends')}
                              >
                                Go to Friends
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{
                                  flex: '1',
                                  'min-height': '48px',
                                  'font-size': scaledPx(13),
                                  'font-weight': '700',
                                }}
                                onClick={() => openGettingStartedModal('create')}
                              >
                                + Create / Join Server
                              </button>
                            </div>
                          </>
                        }
                      >
                        <div style={{ 'font-size': scaledPx(12), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          {activeDmId()
                            ? `Start an encrypted direct call with ${activeChannel().name}.`
                            : `Join ${activeServer().name}'s encrypted voice room or call a friend directly.`}
                        </div>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{
                              flex: '1',
                              'min-height': '48px',
                              'font-size': scaledPx(14),
                              'font-weight': '700',
                            }}
                            onClick={() => void startVoiceOnlyCall()}
                          >
                            🎤 Join Voice
                          </button>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{
                              flex: '1',
                              'min-height': '48px',
                              'font-size': scaledPx(14),
                              'font-weight': '700',
                            }}
                            onClick={() => void startVideoCall()}
                          >
                            📹 Join Video
                          </button>
                        </div>
                      </Show>
                    </div>
                  }
                >
                  <div
                    style={{
                      display: 'grid',
                      'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
                      gap: '8px',
                    }}
                  >
                    <For each={callParticipants()}>
                      {(p) => (
                        <div
                          class="win98-outset-thin"
                          style={{
                            padding: '14px 10px',
                            'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                            border: p.speaking
                              ? '2px solid var(--nt98-status-accent, #00ff66)'
                              : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            display: 'flex',
                            'flex-direction': 'column',
                            'align-items': 'center',
                            gap: '8px',
                            'min-width': '0',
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
                            }}
                          >
                            {initialsOf(p.displayName || p.handle)}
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
                          <div
                            style={{
                              'font-size': scaledPx(11),
                              color: p.speaking
                                ? 'var(--nt98-status-accent, #00ff66)'
                                : 'var(--nt98-ui-muted, #8a8a8a)',
                            }}
                          >
                            {p.micMuted ? '🔇 Muted' : p.speaking ? '● Speaking' : 'Listening'}
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              {/* Thumb-Friendly 56px Bottom Call Dock */}
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(5, minmax(0, 1fr))',
                  gap: '4px',
                  padding: '8px',
                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                  'border-top': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                  'flex-shrink': '0',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${deviceState().micMuted ? 'win98-btn-amber is-active' : ''}`}
                  style={{
                    'min-height': '56px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'flex-direction': 'column',
                    'font-size': scaledChromePx(11),
                    padding: '4px 2px',
                  }}
                  onClick={() => toggleMicMute()}
                >
                  <span>🎙</span>
                  <span>{deviceState().micMuted ? 'Unmute' : 'Mute'}</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-amber is-active' : ''}`}
                  style={{
                    'min-height': '56px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'flex-direction': 'column',
                    'font-size': scaledChromePx(11),
                    padding: '4px 2px',
                  }}
                  onClick={() => toggleSpeakerDeafen()}
                >
                  <span>🔊</span>
                  <span>{deviceState().speakerDeafened ? 'Undeaf' : 'Deafen'}</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${deviceState().cameraActive ? 'win98-btn-green is-active' : ''}`}
                  style={{
                    'min-height': '56px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'flex-direction': 'column',
                    'font-size': scaledChromePx(11),
                    padding: '4px 2px',
                  }}
                  onClick={() => {
                    if (!voiceConnected()) {
                      if (hasAnyServer() || activeDmId()) void startVideoCall();
                      else openGettingStartedModal('create');
                    } else {
                      void toggleCameraActive();
                    }
                  }}
                >
                  <span>📷</span>
                  <span>Video</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
                  style={{
                    'min-height': '56px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'flex-direction': 'column',
                    'font-size': scaledChromePx(11),
                    padding: '4px 2px',
                  }}
                  onClick={() => {
                    if (liveScreenStats().active) void stopUncappedScreenShare();
                    else void startLiveUncappedScreenShare();
                  }}
                >
                  <span>🖥</span>
                  <span>Screen</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${
                    voiceConnected() || hasLocalStandaloneMedia() ? 'win98-btn-danger' : 'win98-btn-green'
                  }`}
                  style={{
                    'min-height': '56px',
                    'min-width': '0',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'flex-direction': 'column',
                    'font-size': scaledChromePx(11),
                    padding: '4px 2px',
                    'font-weight': '700',
                  }}
                  onClick={() => {
                    if (voiceConnected() || hasLocalStandaloneMedia()) {
                      hangUpCall();
                    } else if (hasAnyServer() || activeDmId()) {
                      void startVoiceOnlyCall();
                    } else {
                      openGettingStartedModal('create');
                    }
                  }}
                >
                  <span>☎</span>
                  <span>{voiceConnected() || hasLocalStandaloneMedia() ? 'Hang Up' : 'Join'}</span>
                </button>
              </div>
            </div>
          </Match>

          {/* ================================================================
              TAB 5: PROFILE & SETTINGS
             ================================================================ */}
          <Match when={mobileActiveTab() === 'profile'}>
            <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}>
              <header
                style={{
                  'min-height': '48px',
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                  'border-bottom': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                  'flex-shrink': '0',
                }}
              >
                <strong style={{ color: 'var(--nt98-status-accent, #00ff66)', 'font-size': scaledChromePx(15) }}>
                  Profile &amp; Settings
                </strong>
                <span style={{ 'font-size': scaledChromePx(11), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                  v{APP_VERSION}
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
                {/* Card 1: Your Profile */}
                <form
                  onSubmit={handleSaveMobileProfile}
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
                        'background-color': profColor(),
                        color: '#000000',
                        'font-weight': '700',
                        'font-size': scaledPx(18),
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'center',
                        'flex-shrink': '0',
                      }}
                    >
                      {initialsOf(profName() || profHandle())}
                    </div>
                    <div style={{ 'min-width': '0' }}>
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
                        {profName() || 'Operator'}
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
                        <PresenceDot color={presenceColor(profPresence() !== 'invisible', profPresence())} size={8} />{' '}
                        @{profHandle()}
                      </div>
                    </div>
                  </div>

                  {/* Color Swatches */}
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
                    <For each={PROFILE_SWATCHES}>
                      {(sw) => (
                        <button
                          type="button"
                          class={`win98-btn ${profColor().toLowerCase() === sw.hex.toLowerCase() ? 'is-active' : ''}`}
                          style={{
                            'min-height': '48px',
                            'min-width': '0',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'font-size': scaledChromePx(12),
                            border:
                              profColor().toLowerCase() === sw.hex.toLowerCase()
                                ? `2px solid ${sw.hex}`
                                : undefined,
                          }}
                          onClick={() => setProfColor(sw.hex)}
                        >
                          <span
                            style={{
                              width: '10px',
                              height: '10px',
                              'background-color': sw.hex,
                              display: 'inline-block',
                              'flex-shrink': '0',
                            }}
                          />
                          <span>{sw.name}</span>
                        </button>
                      )}
                    </For>
                  </div>

                  <input
                    type="text"
                    class="win98-inset"
                    value={profName()}
                    onInput={(e) => setProfName(e.currentTarget.value)}
                    placeholder="Display Name"
                    aria-label="Display Name"
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  />
                  <input
                    type="text"
                    class="win98-inset"
                    value={profHandle()}
                    onInput={(e) => setProfHandle(e.currentTarget.value)}
                    placeholder="@handle"
                    aria-label="Username handle"
                    spellcheck={false}
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  />
                  <input
                    type="text"
                    class="win98-inset"
                    value={profStatus()}
                    onInput={(e) => setProfStatus(e.currentTarget.value)}
                    placeholder="Status message..."
                    aria-label="Status message"
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  />
                  <textarea
                    class="win98-inset"
                    rows={3}
                    maxLength={240}
                    value={profBio()}
                    onInput={(e) => setProfBio(e.currentTarget.value)}
                    placeholder="About Me (Bio)..."
                    aria-label="About Me Bio"
                    style={{
                      width: '100%',
                      'font-size': '16px',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  />

                  {/* Presence Status Selector */}
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(2, minmax(0, 1fr))', gap: '6px' }}>
                    <For each={PRESENCE_OPTIONS}>
                      {(opt) => (
                        <button
                          type="button"
                          class={`win98-btn ${profPresence() === opt.id ? 'win98-btn-green is-active' : ''}`}
                          style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                          onClick={() => setProfPresence(opt.id)}
                        >
                          <PresenceDot color={opt.color} size={9} />
                          <span>{opt.label}</span>
                        </button>
                      )}
                    </For>
                  </div>

                  <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                    <button
                      type="submit"
                      class="win98-btn win98-btn-green"
                      style={{
                        flex: '1',
                        'min-height': '48px',
                        'font-size': scaledPx(14),
                        'font-weight': '700',
                      }}
                    >
                      Save Profile
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ flex: '1', 'min-height': '48px', 'font-size': scaledPx(13) }}
                      onClick={() => void handleCopyFriendLink()}
                    >
                      {copiedFriendUri() ? '✓ Copied Link' : 'Copy My Friend Link'}
                    </button>
                  </div>

                  <Show when={profSavedNote()}>
                    {(note) => (
                      <div style={{ 'font-size': scaledPx(12), color: 'var(--nt98-status-accent, #00ff66)' }}>
                        {note()}
                      </div>
                    )}
                  </Show>
                </form>

                {/* Card 2: Appearance, Theme Presets, Accent Intensity & Global UI Scale */}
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
                    Appearance &amp; UI Scale ({Math.round(uiScale() * 100)}%)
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
                    style={{ width: '100%', 'min-height': '48px' }}
                  />
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(4, minmax(0, 1fr))', gap: '6px' }}>
                    <For each={SCALE_PRESETS}>
                      {(sc) => (
                        <button
                          type="button"
                          class={`win98-btn ${Math.abs(uiScale() - sc) < 0.01 ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            'min-height': '48px',
                            'min-width': '0',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'font-size': scaledChromePx(12),
                          }}
                          onClick={() => setUiScale(sc)}
                        >
                          {Math.round(sc * 100)}%
                        </button>
                      )}
                    </For>
                  </div>

                  <div style={{ 'font-size': scaledPx(11), 'font-weight': '700', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    COLOR THEME PRESET
                  </div>
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(2, minmax(0, 1fr))', gap: '6px' }}>
                    <For each={MOBILE_THEME_PRESETS}>
                      {(th) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().themePreset === th.id ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            'min-height': '48px',
                            'min-width': '0',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'font-size': scaledChromePx(13),
                          }}
                          onClick={() => updateUserPrefs({ themePreset: th.id })}
                        >
                          {th.label}
                        </button>
                      )}
                    </For>
                  </div>

                  <div style={{ 'font-size': scaledPx(11), 'font-weight': '700', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    ACCENT INTENSITY
                  </div>
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(3, minmax(0, 1fr))', gap: '6px' }}>
                    <For each={MOBILE_ACCENT_OPTIONS}>
                      {(acc) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().accentIntensity === acc.id ? 'win98-btn-green is-active' : ''}`}
                          style={{
                            'min-height': '48px',
                            'min-width': '0',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'font-size': scaledChromePx(12),
                          }}
                          onClick={() => updateUserPrefs({ accentIntensity: acc.id })}
                        >
                          {acc.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                {/* Card 3: Audio / Video Devices & Testbench */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    Audio &amp; Video Devices
                  </div>
                  <select
                    class="nt98-select"
                    aria-label="Microphone"
                    value={deviceState().micDeviceId}
                    onChange={(e) => updateDeviceState({ micDeviceId: e.currentTarget.value })}
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                    }}
                  >
                    <Show when={availableMics().length > 0} fallback={<option value="default">Default Microphone</option>}>
                      <For each={availableMics()}>{(m) => <option value={m.deviceId}>{m.label}</option>}</For>
                    </Show>
                  </select>
                  <select
                    class="nt98-select"
                    aria-label="Speaker"
                    value={deviceState().speakerDeviceId}
                    onChange={(e) => updateDeviceState({ speakerDeviceId: e.currentTarget.value })}
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                    }}
                  >
                    <Show when={availableSpeakers().length > 0} fallback={<option value="default">Default Speaker</option>}>
                      <For each={availableSpeakers()}>{(s) => <option value={s.deviceId}>{s.label}</option>}</For>
                    </Show>
                  </select>
                  <select
                    class="nt98-select"
                    aria-label="Camera"
                    value={deviceState().cameraDeviceId}
                    onChange={(e) => updateDeviceState({ cameraDeviceId: e.currentTarget.value })}
                    style={{
                      width: '100%',
                      'min-height': '48px',
                      'font-size': '16px',
                      'background-color': 'var(--nt98-ui-bg, #000000)',
                      color: 'var(--nt98-ui-text-bright, #f2f2f2)',
                    }}
                  >
                    <Show when={availableCameras().length > 0} fallback={<option value="default">Default Camera</option>}>
                      <For each={availableCameras()}>{(c) => <option value={c.deviceId}>{c.label}</option>}</For>
                    </Show>
                  </select>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => void refreshHardwareDevices(true)}
                  >
                    Unlock / Refresh Hardware Devices
                  </button>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13), 'font-weight': '700' }}
                    onClick={() => openSettingsModal('audio-video')}
                  >
                    🎙 Test Audio, Camera &amp; DSP
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => setScreenShareModalOpen(true)}
                  >
                    🖥 Screen Share FPS &amp; Quality
                  </button>
                </div>

                {/* Card 4: Full Settings, Key Backup, Quick Guide & Crypto Inspector */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    Identity Backup, Quick Guide &amp; Security
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13), 'font-weight': '700' }}
                    onClick={() => openSettingsModal('profile')}
                  >
                    ⚙ Full Settings &amp; Key Backup
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => openGettingStartedModal('setup')}
                  >
                    ? Quick Guide / Auto-Setup
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => setCryptoModalOpen(true)}
                  >
                    🔐 Crypto &amp; Wire Inspector
                  </button>
                </div>

                {/* Card 5: Cloudflare Relay & TURN Status */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    Cloudflare Relay &amp; TURN Status
                  </div>
                  <div
                    style={{
                      'font-size': scaledPx(12),
                      color: 'var(--nt98-ui-text, #dedede)',
                      'word-break': 'break-all',
                    }}
                  >
                    Endpoint: {relayStatus().baseUrl || 'Offline Standby'}
                  </div>
                  <div style={{ 'font-size': scaledPx(12), color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    Mode: {relayStatus().mode} · Direct P2P Peers: {webrtcStats().connectedPeers}
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={{ 'min-height': '48px', 'font-size': scaledPx(13) }}
                    onClick={() => setRelayModalOpen(true)}
                  >
                    Open Cloudflare Relay &amp; Invite Manager
                  </button>
                </div>

                {/* Card 6: 1-Tap App Update Check */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '12px',
                    'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      'font-size': scaledPx(14),
                      'font-weight': '700',
                      color: 'var(--nt98-status-accent, #00ff66)',
                    }}
                  >
                    App Updates (AGORA98 v{APP_VERSION})
                  </div>
                  <Show when={updateCheckState()}>
                    {(st) => (
                      <>
                        <div
                          style={{
                            'font-size': scaledPx(12),
                            color: st().error
                              ? 'var(--nt98-status-warn, #ffb000)'
                              : 'var(--nt98-status-accent, #00ff66)',
                          }}
                        >
                          {st().error
                            ? st().error
                            : st().updateAvailable
                              ? `Update v${st().latestVersion} available!`
                              : `✓ Up to date (v${st().currentVersion})`}
                        </div>
                        <Show when={st().updateAvailable}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ 'min-height': '48px', 'font-size': scaledPx(14), 'font-weight': '700' }}
                            onClick={() => openSettingsModal('updates')}
                          >
                            Download Update (v{st().latestVersion})
                          </button>
                        </Show>
                      </>
                    )}
                  </Show>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    disabled={updateChecking()}
                    style={{ 'min-height': '48px', 'font-size': scaledPx(14), 'font-weight': '700' }}
                    onClick={() => void runAppUpdateCheck()}
                  >
                    {updateChecking() ? 'Checking GitHub Releases...' : '1-Tap Check for Updates'}
                  </button>
                </div>
              </div>
            </div>
          </Match>
        </Switch>

        {/* ==================================================================
            SLIDE-UP MOBILE BOTTOM SHEETS (Members & Zero-Cache P2P Files)
           ================================================================== */}
        <Show when={activeSheet() !== null}>
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setActiveSheet(null);
            }}
            style={{
              position: 'absolute',
              inset: '0',
              'z-index': '60',
              'background-color': 'rgba(0, 0, 0, 0.78)',
              display: 'flex',
              'flex-direction': 'column',
              'justify-content': 'flex-end',
            }}
          >
            <div
              class="win98-outset"
              style={{
                'max-height': '78dvh',
                display: 'flex',
                'flex-direction': 'column',
                'background-color': 'var(--nt98-ui-panel, #0d0d0d)',
                'border-top': '2px solid var(--nt98-status-accent, #00ff66)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  'min-height': '48px',
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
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
                  {activeSheet() === 'members'
                    ? `👥 Server Members (${serverMembersDirectory().length})`
                    : '📁 Zero-Cache P2P File Share'}
                </strong>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  style={{
                    'min-height': '48px',
                    'min-width': '48px',
                    'font-size': scaledChromePx(15),
                    'font-weight': '700',
                    'flex-shrink': '0',
                  }}
                  onClick={() => setActiveSheet(null)}
                  aria-label="Close sheet"
                >
                  ×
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
                              gap: '8px',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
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
                                  {m.role} {m.voiceRoomId ? '· 🔊 Voice' : ''}
                                </div>
                              </div>
                            </div>
                            <Show when={!isMe()}>
                              <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                                <button
                                  type="button"
                                  class="win98-btn win98-btn-green"
                                  style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                  onClick={() => openMobileFriendDm(m.handle)}
                                  aria-label={`Message @${m.handle}`}
                                >
                                  💬
                                </button>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                  onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                                  aria-label={`Add @${m.handle} as friend`}
                                >
                                  +
                                </button>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                  onClick={() => void startMobileFriendCall(m.handle, false)}
                                  aria-label={`Call @${m.handle}`}
                                >
                                  📞
                                </button>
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
                        <div style={{ 'font-size': scaledPx(12), color: 'var(--nt98-ui-dim, #5e5e5e)' }}>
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
                              gap: '8px',
                              opacity: '0.82',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                              <PresenceDot color="var(--nt98-ui-dim, #5a5a5a)" />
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
                            <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                onClick={() => openMobileFriendDm(m.handle)}
                                aria-label={`Message @${m.handle}`}
                              >
                                💬
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                                aria-label={`Add @${m.handle} as friend`}
                              >
                                +
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '44px', 'min-width': '44px', padding: '0 8px', 'font-size': scaledChromePx(12) }}
                                onClick={() => void startMobileFriendCall(m.handle, false)}
                                aria-label={`Call @${m.handle}`}
                              >
                                📞
                              </button>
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
      </main>

      {/* ====================================================================
           5-TAB NATIVE MOBILE BOTTOM NAVIGATION BAR (Safe-Area Inset Aware)
           Hidden automatically while soft keyboard is open in a chat view!
         ==================================================================== */}
      <nav
        aria-label="Mobile Navigation"
        style={{
          display: keyboardOpen() && inMobileChatView() ? 'none' : 'grid',
          'grid-template-columns': 'repeat(5, minmax(0, 1fr))',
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
                  } else if (tab.id === 'dms' && mobileActiveTab() === 'dms' && dmChatOpen()) {
                    setDmChatOpen(false);
                    closeDm();
                  }
                  setMobileActiveTab(tab.id);
                }}
                style={{
                  'min-height': '56px',
                  'min-width': '0',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  padding: '6px 2px',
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
                  'font-size': scaledChromePx(11),
                  'font-weight': active() ? '700' : '400',
                  cursor: 'pointer',
                  position: 'relative',
                }}
              >
                <span style={{ 'font-size': scaledChromePx(16), 'line-height': '1' }}>{tab.icon}</span>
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
                <Show when={tab.id === 'dms' && totalUnreadDms() > 0}>
                  <span
                    style={{
                      position: 'absolute',
                      top: '4px',
                      right: '6px',
                      padding: '0 4px',
                      'background-color': 'var(--nt98-status-accent, #00ff66)',
                      color: '#000000',
                      'font-size': scaledChromePx(10),
                      'font-weight': '700',
                    }}
                  >
                    {totalUnreadDms()}
                  </span>
                </Show>
                <Show when={tab.id === 'call' && (voiceConnected() || hasLocalStandaloneMedia())}>
                  <span style={{ position: 'absolute', top: '6px', right: '10px' }}>
                    <PresenceDot color="var(--nt98-status-accent, #00ff66)" size={8} />
                  </span>
                </Show>
              </button>
            );
          }}
        </For>
      </nav>
    </div>
  );
};
