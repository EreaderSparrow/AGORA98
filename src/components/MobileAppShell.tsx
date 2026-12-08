/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Dedicated Native-Grade Android Mobile App Shell
   - 100% native single-column mobile ergonomics (< 820px or Android runtime)
   - Zero desktop multi-column cramming, zero horizontal overflow
   - 48px+ thumb targets, 16px inputs (no WebView auto-zoom), safe-area insets
   - Strict 0px Win98 Pitch-Black geometry (#000000 / #0d0d0d + #00ff66 accents)
   - Inline <svg><circle/></svg> for status dots (ZERO non-zero border-radius!)
   - Single green `✓` read receipt WITHOUT duplicate right-hand timestamp
   ========================================================================== */

import {
  type Component,
  For,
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
  combinedLiveStreams,
  commitLocalMessage,
  connectedVoiceRoomId,
  deviceState,
  dmThreads,
  ephemeralTransfers,
  friendsList,
  handleLocalInputUpdate,
  hangUpCall,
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
  refreshHardwareDevices,
  relayStatus,
  remoteMediaStreams,
  runAppUpdateCheck,
  saveUserProfile,
  selectChannel,
  selectServer,
  serverMembersDirectory,
  servers,
  setMobileActiveTab,
  setRelayModalOpen,
  setUiScale,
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
  type ConsoleHistoricMessage,
  type MobileTabId,
  type ThemePresetId,
  type UserPresenceStatus,
} from '../types/nt98';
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
  { id: 'online', label: 'Online', color: '#00ff66' },
  { id: 'idle', label: 'Idle', color: '#ffb000' },
  { id: 'dnd', label: 'DND', color: '#ff4d4d' },
  { id: 'invisible', label: 'Invisible', color: '#6b6b6b' },
] as const;

const MOBILE_THEME_PRESETS: ReadonlyArray<{ id: ThemePresetId; label: string }> = [
  { id: 'balanced', label: 'Balanced' },
  { id: 'monochrome', label: 'Monochrome' },
  { id: 'amber', label: 'Amber CRT' },
  { id: 'cyan', label: 'Muted Cyan' },
] as const;

const SCALE_PRESETS = [0.8, 1.0, 1.25, 1.5] as const;

function presenceColor(online: boolean, status?: UserPresenceStatus): string {
  if (!online || status === 'invisible') return '#5a5a5a';
  if (status === 'idle') return '#ffb000';
  if (status === 'dnd') return '#ff4d4d';
  return '#00ff66';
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

/** Inline SVG circular dot (strictly obeys zero border-radius invariant!) */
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
      <circle cx="5" cy="5" r="4.5" fill={props.color} stroke="#000000" stroke-width="0.8" />
    </svg>
  );
};

/* ==========================================================================
   Shared Mobile Chat Log + Live 18px Keystroke Preview + 16px Composer
   (Used for both Full-Screen Mobile DM Chat and Full-Screen Channel Chat)
   ========================================================================== */
const MobileChatStream: Component<{ placeholder: string }> = (props) => {
  let scrollRef: HTMLDivElement | undefined;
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
    if ((count >= 0 || txCount >= 0) && scrollRef) {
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
        'background-color': '#000000',
      }}
    >
      {/* Scrollable Historic Console Log */}
      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        style={{
          flex: '1',
          'min-height': '0',
          'overflow-y': 'auto',
          'overflow-x': 'hidden',
          padding: '10px 10px 6px 10px',
          'background-color': '#000000',
          'font-size': '14px',
          'line-height': '1.45',
          'user-select': 'text',
        }}
      >
        <Show
          when={activeChannelMessages().length > 0}
          fallback={
            <div style={{ color: '#8a8a8a', 'font-size': '13px', padding: '12px 4px' }}>
              End-to-end encrypted channel ready. Messages and live keystrokes stay strictly encrypted on your device.
            </div>
          }
        >
          <For each={activeChannelMessages()}>
            {(msg) => (
              <div
                ref={(el) => observeRow(el, msg)}
                style={{
                  display: 'flex',
                  'align-items': 'baseline',
                  'justify-content': 'space-between',
                  gap: '8px',
                  padding: '4px 2px',
                  'border-bottom': '1px solid #0e0e0e',
                  'word-break': 'break-word',
                }}
              >
                <div style={{ flex: '1', 'min-width': '0' }}>
                  <span style={{ color: '#787878', 'font-size': '12px', 'margin-right': '5px' }}>
                    [{msg.timestampHms}]
                  </span>
                  <span
                    style={{
                      color: msg.isSelf ? '#00ff66' : '#dedede',
                      'font-weight': '700',
                      'margin-right': '6px',
                    }}
                  >
                    &lt;@{msg.senderHandle}&gt;
                  </span>
                  <span style={{ color: '#d4d4d4' }}>{msg.body}</span>
                </div>

                {/* ITEM 4: Strictly single green `✓` WITHOUT duplicate right-hand timestamp! */}
                <div style={{ position: 'relative', 'flex-shrink': '0' }}>
                  <Show when={msg.firstSeenHms}>
                    <button
                      type="button"
                      class="nt98-single-check"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: '#00ff66',
                        'font-weight': '700',
                        'font-size': '14px',
                        padding: '4px 6px',
                        'min-width': '28px',
                        'min-height': '28px',
                        cursor: 'pointer',
                      }}
                      title={
                        msg.seenByMembers.length > 0
                          ? `Seen by ${msg.seenByMembers.map((m) => `@${m.reader_handle} (${m.formatted_hms})`).join(', ')}`
                          : 'Seen on screen (encrypted)'
                      }
                      aria-label="Seen receipt"
                      onClick={() =>
                        setOpenReceiptId((prev) => (prev === msg.id ? null : msg.id))
                      }
                    >
                      <span aria-hidden="true">✓</span>
                    </button>

                    <Show when={openReceiptId() === msg.id}>
                      <div
                        class="nt98-receipt-tooltip"
                        role="tooltip"
                        style={{
                          position: 'absolute',
                          right: '0',
                          bottom: '100%',
                          'z-index': '40',
                          'min-width': '180px',
                          padding: '6px 8px',
                          'background-color': '#0d0d0d',
                          border: '1px solid #00ff66',
                          'font-size': '11px',
                          display: 'block',
                        }}
                      >
                        <div style={{ color: '#00ff66', 'font-weight': '700', 'margin-bottom': '4px' }}>
                          Seen On Screen (E2EE)
                        </div>
                        <For each={msg.seenByMembers}>
                          {(entry) => (
                            <div
                              style={{
                                display: 'flex',
                                'justify-content': 'space-between',
                                gap: '8px',
                                color: '#dedede',
                              }}
                            >
                              <span style={{ color: '#00ff66' }}>✓ @{entry.reader_handle}</span>
                              <span style={{ color: '#8a8a8a' }}>{entry.formatted_hms}</span>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </Show>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>

      {/* Live 18px Phosphor Keystroke Preview Bar */}
      <div
        aria-label="Live Keystroke Preview"
        style={{
          padding: '8px 10px',
          'min-height': '48px',
          'max-height': '84px',
          'overflow-y': 'auto',
          'background-color': '#060c08',
          'border-top': '1px solid #1c4a2b',
          'border-bottom': '1px solid #1f1f1f',
          'flex-shrink': '0',
        }}
      >
        <Show
          when={combinedLiveStreams().length > 0}
          fallback={
            <div style={{ 'font-size': '13px', color: '#6d8a76' }}>
              Live preview ready...
            </div>
          }
        >
          <For each={combinedLiveStreams()}>
            {(stream) => (
              <div
                style={{
                  'font-size': '18px',
                  'line-height': '1.3',
                  'font-weight': '700',
                  color: '#00ff66',
                  'word-break': 'break-word',
                }}
              >
                <span style={{ color: '#7dffae', 'margin-right': '6px' }}>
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
          void commitLocalMessage();
        }}
        style={{
          display: 'flex',
          'align-items': 'stretch',
          gap: '6px',
          padding: '8px',
          'background-color': '#0d0d0d',
          'flex-shrink': '0',
        }}
      >
        <input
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
            color: '#f0f0f0',
            'background-color': '#000000',
            border: '1px solid #383838',
          }}
        />
        <button
          type="submit"
          class="win98-btn win98-btn-green"
          style={{
            'min-height': '48px',
            'min-width': '72px',
            padding: '0 14px',
            'font-size': '15px',
            'font-weight': '700',
            color: '#00ff66',
          }}
        >
          Send
        </button>
      </form>
    </div>
  );
};

/* ==========================================================================
   Main Exported MobileAppShell Component
   ========================================================================== */
export const MobileAppShell: Component = () => {
  // Friends tab UI state
  const [friendFilter, setFriendFilter] = createSignal<'online' | 'all' | 'add'>('online');
  const [friendInput, setFriendInput] = createSignal('');
  const [friendFeedback, setFriendFeedback] = createSignal<{ ok: boolean; text: string } | null>(null);
  const [copiedFriendUri, setCopiedFriendUri] = createSignal(false);

  // DMs drill-down state
  const [dmChatOpen, setDmChatOpen] = createSignal(false);
  const [newDmOpen, setNewDmOpen] = createSignal(false);
  const [newDmHandle, setNewDmHandle] = createSignal('');

  // Servers drill-down state
  const [serverChatOpen, setServerChatOpen] = createSignal(false);

  // Slide-up bottom sheets ('members' | 'files' | null)
  const [activeSheet, setActiveSheet] = createSignal<'members' | 'files' | null>(null);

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

  // Alias matching contract
  const voiceConnected = () => callActive();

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

  const callVideoCards = createMemo(() => {
    const cards: Array<{ id: string; label: string; stream: MediaStream; mirror?: boolean }> = [];
    const cam = localCameraStream();
    if (cam) {
      cards.push({ id: 'local:camera', label: `@${localHandle()} (You · Camera)`, stream: cam, mirror: true });
    }
    const scr = liveScreenStream();
    if (scr) {
      cards.push({ id: 'local:screen', label: `@${localHandle()} (You · Screen)`, stream: scr });
    }
    for (const entry of remoteMediaStreams()) {
      if (entry.kind === 'camera' || entry.kind === 'screen') {
        cards.push({
          id: entry.tileId,
          label: `@${entry.peerHandle} · ${entry.kind === 'screen' ? 'Screen' : 'Camera'}`,
          stream: entry.stream,
        });
      }
    }
    return cards;
  });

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

  return (
    <div
      class="nt98-mobile-shell"
      style={{
        width: '100vw',
        height: '100dvh',
        'max-width': '100vw',
        overflow: 'hidden',
        'overflow-x': 'hidden',
        display: 'flex',
        'flex-direction': 'column',
        'background-color': '#000000',
        color: '#dedede',
        'padding-top': 'env(safe-area-inset-top, 0px)',
      }}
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
            'background-color': '#041d0e',
            'border-bottom': '2px solid #00ff66',
            color: '#00ff66',
            cursor: 'pointer',
            'flex-shrink': '0',
          }}
        >
          <div
            style={{
              flex: '1',
              'min-width': '0',
              'font-size': '12px',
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
              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': '12px' }}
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
              style={{ 'min-height': '48px', padding: '0 10px', 'font-size': '12px' }}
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
                  'background-color': '#0d0d0d',
                  'border-bottom': '1px solid #383838',
                  'flex-shrink': '0',
                }}
              >
                <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                  <strong style={{ color: '#00ff66', 'font-size': '15px' }}>AGORA98</strong>
                  <span style={{ color: '#8a8a8a', 'font-size': '12px' }}>Friends</span>
                </div>
                <span style={{ 'font-size': '11px', color: relayStatus().mode === 'LIVE' ? '#00ff66' : '#ffb000' }}>
                  <PresenceDot color={relayStatus().mode === 'LIVE' ? '#00ff66' : '#ffb000'} size={8} />{' '}
                  {relayStatus().mode === 'LIVE' ? 'LIVE' : 'STANDBY'}
                </span>
              </header>

              {/* Filter Pills Row */}
              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': '1fr 1fr 1fr',
                  gap: '6px',
                  padding: '8px',
                  'background-color': '#080808',
                  'border-bottom': '1px solid #222222',
                  'flex-shrink': '0',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'online' ? 'win98-btn-green is-active' : ''}`}
                  style={{ 'min-height': '48px', 'font-size': '13px', 'font-weight': '700' }}
                  onClick={() => setFriendFilter('online')}
                >
                  Online ({onlineFriends().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'all' ? 'win98-btn-green is-active' : ''}`}
                  style={{ 'min-height': '48px', 'font-size': '13px', 'font-weight': '700' }}
                  onClick={() => setFriendFilter('all')}
                >
                  All ({friendsList().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendFilter() === 'add' ? 'win98-btn-green is-active' : ''}`}
                  style={{ 'min-height': '48px', 'font-size': '13px', 'font-weight': '700' }}
                  onClick={() => setFriendFilter('add')}
                >
                  + Add
                </button>
              </div>

              <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                {/* + Add Friend Card (always visible on '+ Add', or collapsible) */}
                <Show when={friendFilter() === 'add'}>
                  <form
                    onSubmit={(e) => void handleAddFriendSubmit(e)}
                    class="win98-outset-thin"
                    style={{
                      padding: '10px',
                      'background-color': '#0d0d0d',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#00ff66' }}>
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
                        'background-color': '#000000',
                        color: '#f0f0f0',
                        border: '1px solid #383838',
                      }}
                    />
                    <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{ flex: '1', 'min-height': '48px', 'font-size': '14px', 'font-weight': '700' }}
                      >
                        [+ Add Friend]
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ flex: '1', 'min-height': '48px', 'font-size': '13px' }}
                        onClick={() => void handleCopyFriendLink()}
                      >
                        {copiedFriendUri() ? '[✓ Link Copied]' : '[Copy My Friend Link]'}
                      </button>
                    </div>
                    <Show when={friendFeedback()}>
                      {(fb) => (
                        <div style={{ 'font-size': '12px', color: fb().ok ? '#00ff66' : '#ff5555' }}>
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
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '13px' }}
                    onClick={() => void handleCopyFriendLink()}
                  >
                    {copiedFriendUri() ? '[✓ Copied My Friend Link]' : '[Copy My Friend Link]'}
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
                        'background-color': '#080808',
                        color: '#8a8a8a',
                        'font-size': '13px',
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
                          'background-color': '#0d0d0d',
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
                              'background-color': f.avatarColor || '#2bd968',
                              color: '#000000',
                              'font-weight': '700',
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
                                'font-size': '14px',
                                color: '#f0f0f0',
                              }}
                            >
                              <PresenceDot color={presenceColor(f.online, f.presenceStatus)} />
                              <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                                {f.displayName || `@${f.handle}`}
                              </span>
                            </div>
                            <div style={{ 'font-size': '11px', color: '#8a8a8a', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                              @{f.handle} · {f.statusText || (f.online ? 'Online' : 'Offline')}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ 'min-height': '48px', 'min-width': '52px', 'font-size': '13px' }}
                            onClick={() => openMobileFriendDm(f.handle)}
                            aria-label={`DM @${f.handle}`}
                          >
                            💬 DM
                          </button>
                          <button
                            type="button"
                            class="win98-btn"
                            style={{ 'min-height': '48px', 'min-width': '52px', 'font-size': '13px' }}
                            onClick={() => void startMobileFriendCall(f.handle, false)}
                            aria-label={`Call @${f.handle}`}
                          >
                            📞 Call
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </Show>

                {/* From Your Servers Suggestions */}
                <Show when={serverMemberSuggestions().length > 0}>
                  <div style={{ 'margin-top': '6px', display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#8a8a8a', 'letter-spacing': '0.5px' }}>
                      FROM YOUR SERVERS ({serverMemberSuggestions().length})
                    </div>
                    <For each={serverMemberSuggestions()}>
                      {(m) => (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px',
                            'background-color': '#080808',
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            gap: '8px',
                          }}
                        >
                          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                            <PresenceDot color={presenceColor(m.online, m.presenceStatus)} />
                            <div style={{ 'min-width': '0', flex: '1' }}>
                              <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#dedede', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                                @{m.handle}
                              </div>
                              <div style={{ 'font-size': '11px', color: '#7a7a7a' }}>
                                {m.online ? 'Online' : 'Offline'} · {m.role}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                              onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                            >
                              + Add
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-green"
                              style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                              onClick={() => openMobileFriendDm(m.handle)}
                            >
                              💬 DM
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                              onClick={() => void startMobileFriendCall(m.handle, false)}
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
                      'background-color': '#0d0d0d',
                      'border-bottom': '1px solid #383838',
                      'flex-shrink': '0',
                    }}
                  >
                    <strong style={{ color: '#00ff66', 'font-size': '15px' }}>Direct Messages</strong>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={{ 'min-height': '48px', padding: '0 12px', 'font-size': '13px' }}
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
                        'background-color': '#080808',
                        'border-bottom': '1px solid #222222',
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
                          'background-color': '#000000',
                          color: '#f0f0f0',
                          border: '1px solid #383838',
                        }}
                      />
                      <button type="submit" class="win98-btn win98-btn-green" style={{ 'min-height': '48px', padding: '0 14px' }}>
                        Open
                      </button>
                    </form>
                  </Show>

                  <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                    <Show
                      when={dmThreads().length > 0}
                      fallback={
                        <div class="win98-inset" style={{ padding: '14px', 'background-color': '#080808', color: '#8a8a8a', 'font-size': '13px' }}>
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
                              'background-color': '#0d0d0d',
                              color: '#dedede',
                              'text-align': 'left',
                              cursor: 'pointer',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'min-width': '0', flex: '1' }}>
                              <div
                                style={{
                                  width: '36px',
                                  height: '36px',
                                  'background-color': th.peerColor || '#2bd968',
                                  color: '#000000',
                                  'font-weight': '700',
                                  display: 'flex',
                                  'align-items': 'center',
                                  'justify-content': 'center',
                                  'flex-shrink': '0',
                                }}
                              >
                                {initialsOf(th.peerDisplayName || th.peerHandle)}
                              </div>
                              <div style={{ 'min-width': '0', flex: '1' }}>
                                <div style={{ 'font-weight': '700', 'font-size': '14px', color: '#f0f0f0', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                                  {th.peerDisplayName || `@${th.peerHandle}`}
                                </div>
                                <div style={{ 'font-size': '12px', color: '#8a8a8a' }}>
                                  @{th.peerHandle} · E2EE Direct Message
                                </div>
                              </div>
                            </div>
                            <Show when={th.unreadCount > 0}>
                              <span
                                style={{
                                  padding: '2px 6px',
                                  'background-color': '#00ff66',
                                  color: '#000000',
                                  'font-weight': '700',
                                  'font-size': '12px',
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
                    'background-color': '#0d0d0d',
                    'border-bottom': '1px solid #383838',
                    'flex-shrink': '0',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', padding: '0 10px', 'font-size': '13px', 'font-weight': '700' }}
                    onClick={() => {
                      setDmChatOpen(false);
                      closeDm();
                    }}
                  >
                    ← Back
                  </button>
                  <div style={{ flex: '1', 'min-width': '0', overflow: 'hidden' }}>
                    <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                      {activeDmThread()?.peerDisplayName || activeChannel().name}
                    </div>
                    <div style={{ 'font-size': '11px', color: '#8a8a8a' }}>
                      E2EE Direct Message
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', 'min-width': '48px', 'font-size': '16px' }}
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
                      style={{ 'min-height': '48px', 'min-width': '48px', 'font-size': '16px' }}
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
                      style={{ 'min-height': '48px', 'min-width': '48px', 'font-size': '16px' }}
                      aria-label="P2P File Share"
                      onClick={() => setActiveSheet('files')}
                    >
                      📁
                    </button>
                  </div>
                </header>

                <MobileChatStream placeholder={`Message ${activeChannel().name}...`} />
              </div>
            </Show>
          </Match>

          {/* ================================================================
              TAB 3: SERVERS (Step A Browser -> Step B Full-Screen Chat + Sheets)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'servers'}>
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
                      'background-color': '#0d0d0d',
                      'border-bottom': '1px solid #383838',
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
                              'font-size': '13px',
                              'font-weight': '700',
                              'flex-shrink': '0',
                              'border-bottom': active() ? '2px solid #00ff66' : undefined,
                            }}
                            onClick={() => {
                              closeDm();
                              selectServer(srv.id);
                            }}
                          >
                            [{srv.shortTag}] {srv.name}
                          </button>
                        );
                      }}
                    </For>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={{ 'min-height': '48px', padding: '0 12px', 'font-size': '13px', 'flex-shrink': '0' }}
                      onClick={() => openGettingStartedModal('create')}
                    >
                      [+ Create / Join Server]
                    </button>
                  </div>

                  {/* Active Server Channels & Voice Rooms */}
                  <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        gap: '8px',
                      }}
                    >
                      <div>
                        <div style={{ 'font-size': '15px', 'font-weight': '700', color: '#f0f0f0' }}>
                          {activeServer().name}
                        </div>
                        <div style={{ 'font-size': '11px', color: '#8a8a8a' }}>
                          {onlineServerMembers().length} online · {serverMembersDirectory().length} total members
                        </div>
                      </div>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ 'min-height': '48px', padding: '0 12px', 'font-size': '12px' }}
                        onClick={() => setActiveSheet('members')}
                      >
                        👥 Members ({serverMembersDirectory().length})
                      </button>
                    </div>

                    {/* Text Channels */}
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                      <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#8a8a8a', 'letter-spacing': '0.5px' }}>
                        TEXT CHANNELS
                      </div>
                      <For each={activeServer().textChannels}>
                        {(ch) => (
                          <button
                            type="button"
                            class="win98-outset-thin"
                            onClick={() => {
                              closeDm();
                              selectChannel(ch.id);
                              setServerChatOpen(true);
                            }}
                            style={{
                              width: '100%',
                              'min-height': '48px',
                              padding: '8px 12px',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              'background-color': '#0d0d0d',
                              color: '#dedede',
                              'font-size': '14px',
                              'font-weight': '700',
                              'text-align': 'left',
                              cursor: 'pointer',
                            }}
                          >
                            <span style={{ color: '#00ff66' }}># {ch.name}</span>
                            <span style={{ 'font-size': '11px', color: '#8a8a8a' }}>E2EE →</span>
                          </button>
                        )}
                      </For>
                    </div>

                    {/* Voice Rooms */}
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                      <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#8a8a8a', 'letter-spacing': '0.5px' }}>
                        VOICE &amp; VIDEO ROOMS (SFRAME E2EE)
                      </div>
                      <For each={activeServer().voiceRooms}>
                        {(room) => {
                          const isHere = () => connectedVoiceRoomId() === room.id;
                          const occupants = () => voiceRoomOccupants(room.id);
                          return (
                            <button
                              type="button"
                              class={`win98-outset-thin ${isHere() ? 'win98-btn-green' : ''}`}
                              onClick={() => {
                                if (!isHere()) void toggleVoiceRoom(room.id);
                                setMobileActiveTab('call');
                              }}
                              style={{
                                width: '100%',
                                'min-height': '52px',
                                padding: '8px 12px',
                                display: 'flex',
                                'align-items': 'center',
                                'justify-content': 'space-between',
                                'background-color': isHere() ? '#041d0e' : '#0d0d0d',
                                color: isHere() ? '#00ff66' : '#dedede',
                                'font-size': '14px',
                                'font-weight': '700',
                                'text-align': 'left',
                                cursor: 'pointer',
                              }}
                            >
                              <span>🔊 {room.name}</span>
                              <span style={{ 'font-size': '11px', color: isHere() ? '#00ff66' : '#8a8a8a' }}>
                                {isHere() ? 'Connected · Open Call' : `${occupants().length} in room`}
                              </span>
                            </button>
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
                    'background-color': '#0d0d0d',
                    'border-bottom': '1px solid #383838',
                    'flex-shrink': '0',
                  }}
                >
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', padding: '0 10px', 'font-size': '13px', 'font-weight': '700' }}
                    onClick={() => setServerChatOpen(false)}
                  >
                    ← Channels
                  </button>
                  <div style={{ flex: '1', 'min-width': '0', overflow: 'hidden' }}>
                    <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                      #{activeChannel().name}
                    </div>
                    <div style={{ 'font-size': '11px', color: '#8a8a8a', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                      {activeServer().name}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', padding: '0 10px', 'font-size': '12px' }}
                      onClick={() => setActiveSheet('members')}
                    >
                      👥 ({serverMembersDirectory().length})
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ 'min-height': '48px', 'min-width': '48px', 'font-size': '15px' }}
                      aria-label="P2P Files"
                      onClick={() => setActiveSheet('files')}
                    >
                      📁
                    </button>
                  </div>
                </header>

                <MobileChatStream placeholder={`Message #${activeChannel().name}...`} />
              </div>
            </Show>
          </Match>

          {/* ================================================================
              TAB 4: CALL (Dedicated Full-Screen Mobile Voice & Video UI)
             ================================================================ */}
          <Match when={mobileActiveTab() === 'call'}>
            <div style={{ display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0', 'background-color': '#000000' }}>
              <header
                style={{
                  'min-height': '48px',
                  padding: '6px 12px',
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'background-color': '#0d0d0d',
                  'border-bottom': '1px solid #383838',
                  'flex-shrink': '0',
                }}
              >
                <div style={{ 'min-width': '0' }}>
                  <div style={{ 'font-size': '14px', 'font-weight': '700', color: voiceConnected() ? '#00ff66' : '#dedede', overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
                    {voiceConnected() ? `🔊 ${activeVoiceRoomName()}` : '📞 E2EE Voice & Video'}
                  </div>
                  <div style={{ 'font-size': '11px', color: '#8a8a8a' }}>
                    SFrame RFC 9605 · TURN/STUN · {webrtcStats().connectedPeers} direct peer(s)
                  </div>
                </div>
                <span
                  style={{
                    padding: '2px 6px',
                    border: '1px solid #00ff66',
                    color: '#00ff66',
                    'font-size': '10px',
                    'font-weight': '700',
                    'flex-shrink': '0',
                  }}
                >
                  E2EE SFRAME
                </span>
              </header>

              {/* Video / Participant Stage */}
              <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '10px', 'background-color': '#000000' }}>
                <Show when={callVideoCards().length > 0}>
                  <For each={callVideoCards()}>
                    {(card) => (
                      <div
                        class="win98-outset-thin"
                        style={{
                          'background-color': '#000000',
                          border: '1px solid #2b2b2b',
                          display: 'flex',
                          'flex-direction': 'column',
                        }}
                      >
                        <div style={{ width: '100%', 'aspect-ratio': '16 / 9', 'background-color': '#000000', position: 'relative' }}>
                          <MediaStreamVideo
                            stream={card.stream}
                            fit="contain"
                            mirror={card.mirror}
                            muted={card.id.startsWith('local:')}
                          />
                        </div>
                        <div style={{ padding: '4px 8px', 'font-size': '12px', color: '#00ff66', 'background-color': '#0b0b0b' }}>
                          {card.label} · Uncropped Contain
                        </div>
                      </div>
                    )}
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
                        'background-color': '#0a0a0a',
                        'text-align': 'center',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '10px',
                      }}
                    >
                      <div style={{ 'font-size': '15px', 'font-weight': '700', color: '#f0f0f0' }}>
                        Not currently in a call
                      </div>
                      <div style={{ 'font-size': '12px', color: '#8a8a8a' }}>
                        Join {activeServer().name}&apos;s encrypted voice room or call a friend directly.
                      </div>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={{ flex: '1', 'min-height': '48px', 'font-size': '14px', 'font-weight': '700' }}
                          onClick={() => void startVoiceOnlyCall()}
                        >
                          🎤 Join Voice
                        </button>
                        <button
                          type="button"
                          class="win98-btn"
                          style={{ flex: '1', 'min-height': '48px', 'font-size': '14px', 'font-weight': '700' }}
                          onClick={() => void startVideoCall()}
                        >
                          📹 Join Video
                        </button>
                      </div>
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
                            'background-color': '#0d0d0d',
                            border: p.speaking ? '2px solid #00ff66' : '1px solid #2b2b2b',
                            display: 'flex',
                            'flex-direction': 'column',
                            'align-items': 'center',
                            gap: '8px',
                          }}
                        >
                          <div
                            style={{
                              width: '48px',
                              height: '48px',
                              'background-color': p.avatarColor || '#2bd968',
                              color: '#000000',
                              'font-weight': '700',
                              'font-size': '16px',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'center',
                            }}
                          >
                            {initialsOf(p.displayName || p.handle)}
                          </div>
                          <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#f0f0f0', overflow: 'hidden', 'text-overflow': 'ellipsis', 'max-width': '100%' }}>
                            @{p.handle}
                          </div>
                          <div style={{ 'font-size': '11px', color: p.speaking ? '#00ff66' : '#8a8a8a' }}>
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
                  'grid-template-columns': 'repeat(5, 1fr)',
                  gap: '4px',
                  padding: '8px',
                  'background-color': '#0d0d0d',
                  'border-top': '1px solid #383838',
                  'flex-shrink': '0',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${deviceState().micMuted ? 'win98-btn-amber is-active' : ''}`}
                  style={{ 'min-height': '56px', 'flex-direction': 'column', 'font-size': '11px', padding: '4px 2px' }}
                  onClick={() => toggleMicMute()}
                >
                  <span>🎙</span>
                  <span>{deviceState().micMuted ? 'Unmute' : 'Mute'}</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-amber is-active' : ''}`}
                  style={{ 'min-height': '56px', 'flex-direction': 'column', 'font-size': '11px', padding: '4px 2px' }}
                  onClick={() => toggleSpeakerDeafen()}
                >
                  <span>🔊</span>
                  <span>{deviceState().speakerDeafened ? 'Undeaf' : 'Deafen'}</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${deviceState().cameraActive ? 'win98-btn-green is-active' : ''}`}
                  style={{ 'min-height': '56px', 'flex-direction': 'column', 'font-size': '11px', padding: '4px 2px' }}
                  onClick={() => void toggleCameraActive()}
                >
                  <span>📷</span>
                  <span>Video</span>
                </button>
                <button
                  type="button"
                  class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
                  style={{ 'min-height': '56px', 'flex-direction': 'column', 'font-size': '11px', padding: '4px 2px' }}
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
                  class={`win98-btn ${voiceConnected() ? 'win98-btn-danger' : 'win98-btn-green'}`}
                  style={{ 'min-height': '56px', 'flex-direction': 'column', 'font-size': '11px', padding: '4px 2px', 'font-weight': '700' }}
                  onClick={() => {
                    if (voiceConnected()) hangUpCall();
                    else void startVoiceOnlyCall();
                  }}
                >
                  <span>☎</span>
                  <span>{voiceConnected() ? 'Hang Up' : 'Join'}</span>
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
                  'background-color': '#0d0d0d',
                  'border-bottom': '1px solid #383838',
                  'flex-shrink': '0',
                }}
              >
                <strong style={{ color: '#00ff66', 'font-size': '15px' }}>Profile &amp; Settings</strong>
                <span style={{ 'font-size': '11px', color: '#8a8a8a' }}>v{APP_VERSION}</span>
              </header>

              <div style={{ flex: '1', 'overflow-y': 'auto', 'overflow-x': 'hidden', padding: '10px', display: 'flex', 'flex-direction': 'column', gap: '12px' }}>
                {/* Card 1: Your Profile */}
                <form
                  onSubmit={handleSaveMobileProfile}
                  class="win98-outset-thin"
                  style={{ padding: '12px', 'background-color': '#0d0d0d', display: 'flex', 'flex-direction': 'column', gap: '10px' }}
                >
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '10px' }}>
                    <div
                      style={{
                        width: '48px',
                        height: '48px',
                        'background-color': profColor(),
                        color: '#000000',
                        'font-weight': '700',
                        'font-size': '18px',
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'center',
                        'flex-shrink': '0',
                      }}
                    >
                      {initialsOf(profName() || profHandle())}
                    </div>
                    <div style={{ 'min-width': '0' }}>
                      <div style={{ 'font-size': '15px', 'font-weight': '700', color: '#f0f0f0' }}>
                        {profName() || 'Operator'}
                      </div>
                      <div style={{ 'font-size': '12px', color: '#8a8a8a' }}>
                        <PresenceDot color={presenceColor(profPresence() !== 'invisible', profPresence())} size={8} />{' '}
                        @{profHandle()}
                      </div>
                    </div>
                  </div>

                  {/* Color Swatches */}
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', gap: '6px' }}>
                    <For each={PROFILE_SWATCHES}>
                      {(sw) => (
                        <button
                          type="button"
                          class={`win98-btn ${profColor().toLowerCase() === sw.hex.toLowerCase() ? 'is-active' : ''}`}
                          style={{
                            'min-height': '48px',
                            border: profColor().toLowerCase() === sw.hex.toLowerCase() ? `2px solid ${sw.hex}` : undefined,
                          }}
                          onClick={() => setProfColor(sw.hex)}
                        >
                          <span style={{ width: '10px', height: '10px', 'background-color': sw.hex, display: 'inline-block' }} />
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
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', padding: '8px 10px', 'background-color': '#000000', color: '#f0f0f0', border: '1px solid #383838' }}
                  />
                  <input
                    type="text"
                    class="win98-inset"
                    value={profHandle()}
                    onInput={(e) => setProfHandle(e.currentTarget.value)}
                    placeholder="@handle"
                    aria-label="Username handle"
                    spellcheck={false}
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', padding: '8px 10px', 'background-color': '#000000', color: '#f0f0f0', border: '1px solid #383838' }}
                  />
                  <input
                    type="text"
                    class="win98-inset"
                    value={profStatus()}
                    onInput={(e) => setProfStatus(e.currentTarget.value)}
                    placeholder="Status message..."
                    aria-label="Status message"
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', padding: '8px 10px', 'background-color': '#000000', color: '#f0f0f0', border: '1px solid #383838' }}
                  />
                  <textarea
                    class="win98-inset"
                    rows={3}
                    maxLength={240}
                    value={profBio()}
                    onInput={(e) => setProfBio(e.currentTarget.value)}
                    placeholder="About Me (Bio)..."
                    aria-label="About Me Bio"
                    style={{ width: '100%', 'font-size': '16px', padding: '8px 10px', 'background-color': '#000000', color: '#f0f0f0', border: '1px solid #383838' }}
                  />

                  {/* Presence Status Selector */}
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', gap: '6px' }}>
                    <For each={PRESENCE_OPTIONS}>
                      {(opt) => (
                        <button
                          type="button"
                          class={`win98-btn ${profPresence() === opt.id ? 'win98-btn-green is-active' : ''}`}
                          style={{ 'min-height': '48px', 'font-size': '13px' }}
                          onClick={() => setProfPresence(opt.id)}
                        >
                          <PresenceDot color={opt.color} size={9} />
                          <span>{opt.label}</span>
                        </button>
                      )}
                    </For>
                  </div>

                  <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                    <button type="submit" class="win98-btn win98-btn-green" style={{ flex: '1', 'min-height': '48px', 'font-size': '14px', 'font-weight': '700' }}>
                      [Save Profile]
                    </button>
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ flex: '1', 'min-height': '48px', 'font-size': '13px' }}
                      onClick={() => void handleCopyFriendLink()}
                    >
                      {copiedFriendUri() ? '[✓ Copied Link]' : '[Copy My Friend Link]'}
                    </button>
                  </div>

                  <Show when={profSavedNote()}>
                    {(note) => <div style={{ 'font-size': '12px', color: '#00ff66' }}>{note()}</div>}
                  </Show>
                </form>

                {/* Card 2: Appearance & Global UI Scale */}
                <div class="win98-outset-thin" style={{ padding: '12px', 'background-color': '#0d0d0d', display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                  <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66' }}>
                    Appearance &amp; UI Scale ({Math.round(uiScale() * 100)}%)
                  </div>
                  <input
                    type="range"
                    min={80}
                    max={150}
                    step={5}
                    value={Math.round(uiScale() * 100)}
                    onInput={(e) => setUiScale(Number(e.currentTarget.value) / 100)}
                    aria-label="Global UI Scale"
                    style={{ width: '100%', 'min-height': '36px' }}
                  />
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(4, 1fr)', gap: '6px' }}>
                    <For each={SCALE_PRESETS}>
                      {(sc) => (
                        <button
                          type="button"
                          class={`win98-btn ${Math.abs(uiScale() - sc) < 0.01 ? 'win98-btn-green is-active' : ''}`}
                          style={{ 'min-height': '48px', 'font-size': '12px' }}
                          onClick={() => setUiScale(sc)}
                        >
                          {Math.round(sc * 100)}%
                        </button>
                      )}
                    </For>
                  </div>
                  <div style={{ display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', gap: '6px' }}>
                    <For each={MOBILE_THEME_PRESETS}>
                      {(th) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().themePreset === th.id ? 'win98-btn-green is-active' : ''}`}
                          style={{ 'min-height': '48px', 'font-size': '13px' }}
                          onClick={() => updateUserPrefs({ themePreset: th.id })}
                        >
                          {th.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                {/* Card 3: Audio / Video Devices */}
                <div class="win98-outset-thin" style={{ padding: '12px', 'background-color': '#0d0d0d', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66' }}>
                    Audio &amp; Video Devices
                  </div>
                  <select
                    class="nt98-select"
                    aria-label="Microphone"
                    value={deviceState().micDeviceId}
                    onChange={(e) => updateDeviceState({ micDeviceId: e.currentTarget.value })}
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', 'background-color': '#000000', color: '#f0f0f0' }}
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
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', 'background-color': '#000000', color: '#f0f0f0' }}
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
                    style={{ width: '100%', 'min-height': '48px', 'font-size': '16px', 'background-color': '#000000', color: '#f0f0f0' }}
                  >
                    <Show when={availableCameras().length > 0} fallback={<option value="default">Default Camera</option>}>
                      <For each={availableCameras()}>{(c) => <option value={c.deviceId}>{c.label}</option>}</For>
                    </Show>
                  </select>
                  <button
                    type="button"
                    class="win98-btn"
                    style={{ 'min-height': '48px', 'font-size': '13px' }}
                    onClick={() => void refreshHardwareDevices(true)}
                  >
                    [Unlock / Refresh Hardware Devices]
                  </button>
                </div>

                {/* Card 4: Cloudflare Relay & TURN Status */}
                <div class="win98-outset-thin" style={{ padding: '12px', 'background-color': '#0d0d0d', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66' }}>
                    Cloudflare Relay &amp; TURN Status
                  </div>
                  <div style={{ 'font-size': '12px', color: '#c0c0c0', 'word-break': 'break-all' }}>
                    Endpoint: {relayStatus().baseUrl || 'Offline Standby'}
                  </div>
                  <div style={{ 'font-size': '12px', color: '#8a8a8a' }}>
                    Mode: {relayStatus().mode} · Direct P2P Peers: {webrtcStats().connectedPeers}
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={{ 'min-height': '48px', 'font-size': '13px' }}
                    onClick={() => setRelayModalOpen(true)}
                  >
                    [Open Cloudflare Relay &amp; Invite Manager]
                  </button>
                </div>

                {/* Card 5: 1-Tap App Update Check */}
                <div class="win98-outset-thin" style={{ padding: '12px', 'background-color': '#0d0d0d', display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                  <div style={{ 'font-size': '14px', 'font-weight': '700', color: '#00ff66' }}>
                    App Updates (AGORA98 v{APP_VERSION})
                  </div>
                  <Show when={updateCheckState()}>
                    {(st) => (
                      <div style={{ 'font-size': '12px', color: st().error ? '#ffb000' : '#00ff66' }}>
                        {st().error
                          ? st().error
                          : st().updateAvailable
                            ? `Update v${st().latestVersion} available!`
                            : `✓ Up to date (v${st().currentVersion})`}
                      </div>
                    )}
                  </Show>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    disabled={updateChecking()}
                    style={{ 'min-height': '48px', 'font-size': '14px', 'font-weight': '700' }}
                    onClick={() => void runAppUpdateCheck()}
                  >
                    {updateChecking() ? '[Checking GitHub Releases...]' : '[1-Tap Check for Updates]'}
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
                'background-color': '#0d0d0d',
                'border-top': '2px solid #00ff66',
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
                  'border-bottom': '1px solid #383838',
                  'flex-shrink': '0',
                }}
              >
                <strong style={{ color: '#00ff66', 'font-size': '14px' }}>
                  {activeSheet() === 'members'
                    ? `👥 Server Members (${serverMembersDirectory().length})`
                    : '📁 Zero-Cache P2P File Share'}
                </strong>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  style={{ 'min-height': '48px', 'min-width': '48px', 'font-size': '15px', 'font-weight': '700' }}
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
                    <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#00ff66', 'letter-spacing': '0.5px' }}>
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
                              'background-color': '#060606',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                              <PresenceDot color={presenceColor(true, m.presenceStatus)} />
                              <div style={{ 'min-width': '0', flex: '1' }}>
                                <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#f0f0f0' }}>
                                  @{m.handle} {isMe() ? '(you)' : ''}
                                </div>
                                <div style={{ 'font-size': '11px', color: '#8a8a8a' }}>
                                  {m.role} {m.voiceRoomId ? '· 🔊 Voice' : ''}
                                </div>
                              </div>
                            </div>
                            <Show when={!isMe()}>
                              <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                                <button
                                  type="button"
                                  class="win98-btn win98-btn-green"
                                  style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                  onClick={() => openMobileFriendDm(m.handle)}
                                >
                                  Message
                                </button>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                  onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                                >
                                  + Friend
                                </button>
                                <button
                                  type="button"
                                  class="win98-btn"
                                  style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                  onClick={() => void startMobileFriendCall(m.handle, false)}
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
                    <div style={{ 'font-size': '11px', 'font-weight': '700', color: '#8a8a8a', 'letter-spacing': '0.5px', 'margin-top': '4px' }}>
                      OFFLINE — {offlineServerMembers().length}
                    </div>
                    <Show
                      when={offlineServerMembers().length > 0}
                      fallback={<div style={{ 'font-size': '12px', color: '#666666' }}>All known server members are online.</div>}
                    >
                      <For each={offlineServerMembers()}>
                        {(m) => (
                          <div
                            class="win98-inset"
                            style={{
                              padding: '8px',
                              'background-color': '#050505',
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              gap: '8px',
                              opacity: '0.82',
                            }}
                          >
                            <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0', flex: '1' }}>
                              <PresenceDot color="#5a5a5a" />
                              <div style={{ 'min-width': '0', flex: '1' }}>
                                <div style={{ 'font-size': '13px', 'font-weight': '700', color: '#b5b5b5' }}>
                                  @{m.handle}
                                </div>
                                <div style={{ 'font-size': '11px', color: '#6e6e6e' }}>
                                  {m.role} · Offline
                                </div>
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '4px', 'flex-shrink': '0' }}>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                onClick={() => openMobileFriendDm(m.handle)}
                              >
                                Message
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                onClick={() => void addFriendByInviteOrHandle(`@${m.handle}`, m.displayName)}
                              >
                                + Friend
                              </button>
                              <button
                                type="button"
                                class="win98-btn"
                                style={{ 'min-height': '48px', padding: '0 8px', 'font-size': '12px' }}
                                onClick={() => void startMobileFriendCall(m.handle, false)}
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
         ==================================================================== */}
      <nav
        aria-label="Mobile Navigation"
        style={{
          display: 'grid',
          'grid-template-columns': 'repeat(5, 1fr)',
          'background-color': '#0d0d0d',
          'border-top': '2px solid #383838',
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
                  setMobileActiveTab(tab.id);
                }}
                style={{
                  'min-height': '56px',
                  padding: '6px 2px',
                  display: 'flex',
                  'flex-direction': 'column',
                  'align-items': 'center',
                  'justify-content': 'center',
                  gap: '2px',
                  'background-color': active() ? '#041a0d' : '#0d0d0d',
                  color: active() ? '#00ff66' : '#9a9a9a',
                  border: 'none',
                  'border-top': active() ? '2px solid #00ff66' : '2px solid transparent',
                  'font-family': 'inherit',
                  'font-size': '11px',
                  'font-weight': active() ? '700' : '400',
                  cursor: 'pointer',
                  position: 'relative',
                }}
              >
                <span style={{ 'font-size': '16px', 'line-height': '1' }}>{tab.icon}</span>
                <span>{tab.label}</span>
                <Show when={tab.id === 'dms' && totalUnreadDms() > 0}>
                  <span
                    style={{
                      position: 'absolute',
                      top: '4px',
                      right: '6px',
                      padding: '0 4px',
                      'background-color': '#00ff66',
                      color: '#000000',
                      'font-size': '10px',
                      'font-weight': '700',
                    }}
                  >
                    {totalUnreadDms()}
                  </span>
                </Show>
                <Show when={tab.id === 'call' && voiceConnected()}>
                  <span style={{ position: 'absolute', top: '6px', right: '10px' }}>
                    <PresenceDot color="#00ff66" size={8} />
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
