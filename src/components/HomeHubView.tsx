import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
} from 'solid-js';
import {
  activeDmId,
  addFriendByInviteOrHandle,
  callActive,
  callFriend,
  dmThreadsAll,
  dockBackOsWindow,
  exportIdentityBackupJson,
  friendsList,
  hangUpCall,
  homeSubView,
  isPanelPoppedOut,
  knownMembersAcrossServers,
  layoutConfig,
  localHandle,
  myFriendInviteUri,
  openFriendDm,
  popOutPanelToOsWindow,
  poppedOutWindows,
  removeFriend,
  saveUserProfile,
  scaledMinBounds,
  seedRealLocalFile,
  selectHomeDms,
  selectHomeFriends,
  selectHomeProfile,
  updateLayoutConfig,
  userProfile,
} from '../state/consoleStore';
import type { FriendRecord, UserPresenceStatus } from '../types/nt98';
import { ConsoleViewport, RightDockPanel } from './ConsoleViewport';
import {
  LiveVoiceScreenDeck,
  mediaStageHasContent,
  mediaStageHasVideo,
} from './LiveVoiceScreenDeck';
import { UserProfileHardwareDock } from './UserProfileHardwareDock';

const AVATAR_SWATCHES = [
  '#2bd968',
  '#38c6d9',
  '#e0a630',
  '#e05252',
  '#8c7ae6',
  '#e879b9',
  '#c0c0c0',
  '#00ff66',
] as const;

const PRESENCE_OPTIONS: Array<{ value: UserPresenceStatus; label: string; color: string }> = [
  { value: 'online', label: 'Online', color: 'var(--nt98-status-accent)' },
  { value: 'idle', label: 'Idle', color: 'var(--nt98-status-warn)' },
  { value: 'dnd', label: 'Do Not Disturb', color: 'var(--nt98-status-danger)' },
  { value: 'invisible', label: 'Invisible', color: 'var(--nt98-ui-dim)' },
];

function monogramOf(displayName: string, handle: string): string {
  const src = (displayName || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return (src.slice(0, 2) || 'A9').toUpperCase();
}

function presenceDotColor(status: UserPresenceStatus | undefined, online: boolean): string {
  if (!online || status === 'invisible') return 'var(--nt98-ui-dim)';
  if (status === 'idle') return 'var(--nt98-status-warn)';
  if (status === 'dnd') return 'var(--nt98-status-danger)';
  return 'var(--nt98-status-accent)';
}

const StatusDotSvg: Component<{ color: string; size?: number }> = (props) => {
  const sz = () => props.size ?? 10;
  return (
    <svg
      width={sz()}
      height={sz()}
      viewBox="0 0 10 10"
      aria-hidden="true"
      style={{ 'flex-shrink': 0, display: 'inline-block' }}
    >
      <circle
        cx="5"
        cy="5"
        r="4"
        fill={props.color}
        stroke="#050505"
        stroke-width="0.9"
      />
    </svg>
  );
};

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export const HomeHubView: Component = () => {
  let fileInputRef: HTMLInputElement | undefined;
  const [friendsTab, setFriendsTab] = createSignal<'online' | 'all' | 'add'>('all');
  const [friendInput, setFriendInput] = createSignal('');
  const [friendBanner, setFriendBanner] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [copiedLinkToast, setCopiedLinkToast] = createSignal(false);

  // Profile editor drafts
  const [profDisplayName, setProfDisplayName] = createSignal(userProfile().displayName);
  const [profHandle, setProfHandle] = createSignal(userProfile().handle);
  const [profStatusText, setProfStatusText] = createSignal(userProfile().statusText);
  const [profBio, setProfBio] = createSignal(userProfile().bio ?? '');
  const [profColor, setProfColor] = createSignal(userProfile().avatarColor || '#2bd968');
  const [profPresence, setProfPresence] = createSignal<UserPresenceStatus>(
    userProfile().presenceStatus ?? 'online',
  );
  const [profileSavedToast, setProfileSavedToast] = createSignal(false);

  createEffect(() => {
    const p = userProfile();
    setProfDisplayName(p.displayName);
    setProfHandle(p.handle);
    setProfStatusText(p.statusText);
    setProfBio(p.bio ?? '');
    setProfColor(p.avatarColor || '#2bd968');
    setProfPresence(p.presenceStatus ?? 'online');
  });

  const onlineFriends = createMemo(() => friendsList().filter((f) => f.online));
  const displayedFriends = createMemo(() =>
    friendsTab() === 'online' ? onlineFriends() : friendsList(),
  );

  const friendHandleSet = createMemo(() => new Set(friendsList().map((f) => f.handle)));
  const suggestedServerMembers = createMemo(() =>
    knownMembersAcrossServers().filter(
      (m) => m.handle !== localHandle() && !friendHandleSet().has(m.handle),
    ),
  );

  const activeDmThread = createMemo(() => {
    const id = activeDmId();
    return id ? dmThreadsAll().find((t) => t.id === id) ?? null : null;
  });

  const activeDmFriend = createMemo<FriendRecord | null>(() => {
    const th = activeDmThread();
    if (!th) return null;
    return friendsList().find((f) => f.handle === th.peerHandle) ?? null;
  });

  const handleCopyFriendLink = async () => {
    const ok = await copyTextToClipboard(myFriendInviteUri());
    if (ok) {
      setCopiedLinkToast(true);
      window.setTimeout(() => setCopiedLinkToast(false), 2400);
    }
  };

  const handleAddFriendSubmit = async (e?: Event) => {
    e?.preventDefault();
    const raw = friendInput().trim();
    if (!raw) return;
    const res = await addFriendByInviteOrHandle(raw);
    if (res.ok && res.friend) {
      setFriendInput('');
      setFriendBanner({
        kind: 'ok',
        text: `Added @${res.friend.handle} to your encrypted Friends list.`,
      });
    } else {
      setFriendBanner({
        kind: 'err',
        text: res.error ?? 'Could not add friend.',
      });
    }
  };

  const handleSendFileToFriend = (handle: string) => {
    openFriendDm(handle);
    window.setTimeout(() => fileInputRef?.click(), 30);
  };

  const handleSaveProfile = (e: Event) => {
    e.preventDefault();
    saveUserProfile({
      displayName: profDisplayName(),
      handle: profHandle(),
      statusText: profStatusText(),
      bio: profBio(),
      presenceStatus: profPresence(),
      avatarColor: profColor(),
    });
    setProfileSavedToast(true);
    window.setTimeout(() => setProfileSavedToast(false), 2400);
  };

  const handleExportBackup = () => {
    const json = exportIdentityBackupJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agora98-identity-${userProfile().handle}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  return (
    <div
      class="nt98-home-hub"
      style={{
        display: 'flex',
        flex: '1 1 auto',
        'min-width': 0,
        'min-height': 0,
        gap: '2px',
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) void seedRealLocalFile(f);
          e.currentTarget.value = '';
        }}
      />

      {/* LEFT: Home Navigation Sidebar */}
      <aside
        class="nt98-home-sidebar win98-outset-thin"
        aria-label="Home Navigation"
        style={{
          width: `${Math.max(layoutConfig().leftSidebarWidthPx, 230)}px`,
          'min-width': 'calc(230px * var(--nt98-ui-scale, 1))',
          display: 'flex',
          'flex-direction': 'column',
          'background-color': 'var(--nt98-ui-panel)',
          padding: '5px',
          gap: '6px',
          'flex-shrink': 0,
          'min-height': 0,
        }}
      >
        <div
          class="win98-inset"
          style={{
            padding: '6px 8px',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
          }}
        >
          <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '12px' }}>
            AGORA98 Home
          </strong>
          <span class="nt98-badge nt98-badge-green">E2EE</span>
        </div>

        {/* Primary Home Nav Tabs */}
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
          <button
            type="button"
            class={`win98-btn ${
              homeSubView() === 'friends' ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => selectHomeFriends()}
            style={{ 'justify-content': 'space-between', width: '100%', padding: '6px 8px' }}
          >
            <span>👥 Friends</span>
            <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
              {onlineFriends().length}/{friendsList().length}
            </span>
          </button>

          <button
            type="button"
            class={`win98-btn ${
              homeSubView() === 'dms' ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => selectHomeDms()}
            style={{ 'justify-content': 'space-between', width: '100%', padding: '6px 8px' }}
          >
            <span>💬 Direct Messages</span>
            <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
              {dmThreadsAll().length}
            </span>
          </button>

          <button
            type="button"
            class={`win98-btn ${
              homeSubView() === 'profile' ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => selectHomeProfile()}
            style={{ 'justify-content': 'space-between', width: '100%', padding: '6px 8px' }}
          >
            <span>👤 My Profile</span>
            <span style={{ 'font-size': '10px', color: 'var(--nt98-status-accent)' }}>
              @{userProfile().handle}
            </span>
          </button>
        </div>

        {/* Direct Messages Quick List */}
        <div
          class="win98-inset"
          style={{
            flex: '1 1 auto',
            'min-height': 0,
            display: 'flex',
            'flex-direction': 'column',
            padding: '5px',
            gap: '4px',
            'overflow-y': 'auto',
          }}
        >
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              padding: '2px 3px',
            }}
          >
            <span class="nt98-sidebar-section-label">Direct Messages</span>
            <button
              type="button"
              class="win98-btn"
              style={{ padding: '1px 5px', 'font-size': '10px' }}
              onClick={() => {
                selectHomeFriends();
                setFriendsTab('add');
              }}
              data-tip-title="Add Friend"
              data-tip="Add a friend by link or @handle to start an encrypted DM."
            >
              +
            </button>
          </div>

          <Show
            when={dmThreadsAll().length > 0}
            fallback={
              <div
                style={{
                  padding: '8px 6px',
                  'font-size': '11px',
                  color: 'var(--nt98-ui-dim)',
                }}
              >
                No direct messages yet. Add a friend or click Message on any server member.
              </div>
            }
          >
            <For each={dmThreadsAll().slice().sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs)}>
              {(thread) => {
                const friendRec = () =>
                  friendsList().find((f) => f.handle === thread.peerHandle);
                const isOnline = () => Boolean(friendRec()?.online);
                const isSelected = () =>
                  homeSubView() === 'dms' && activeDmId() === thread.id;
                return (
                  <button
                    type="button"
                    class={`nt98-channel-item nt98-dm-item ${
                      isSelected() ? 'is-selected' : ''
                    }`}
                    onClick={() => openFriendDm(thread.peerHandle)}
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      'justify-content': 'space-between',
                      gap: '6px',
                      width: '100%',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        'align-items': 'center',
                        gap: '6px',
                        'min-width': 0,
                        overflow: 'hidden',
                      }}
                    >
                      <StatusDotSvg
                        color={presenceDotColor(friendRec()?.presenceStatus, isOnline())}
                        size={8}
                      />
                      <span
                        style={{
                          width: '10px',
                          height: '10px',
                          'background-color': thread.peerColor || '#2bd968',
                          border: '1px solid var(--nt98-ui-bevel-hi)',
                          'flex-shrink': 0,
                        }}
                        aria-hidden="true"
                      />
                      <span
                        style={{
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        @{thread.peerHandle}
                      </span>
                    </span>
                    <Show when={thread.unreadCount > 0}>
                      <span class="nt98-dm-unread">{thread.unreadCount}</span>
                    </Show>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>

        {/* Unified User Profile, Presence Status & Quick Hardware Dock */}
        <UserProfileHardwareDock />
      </aside>

      {/* MAIN PANE: Friends / Direct Messages / My Profile */}
      <section
        class="nt98-home-main win98-outset-thin"
        aria-label="Home Workspace"
        style={{
          flex: '1 1 auto',
          'min-width': 0,
          'min-height': 0,
          padding: '0',
          gap: '0',
          display: 'flex',
          'flex-direction': 'column',
          'background-color': 'var(--nt98-ui-panel)',
          overflow: 'hidden',
        }}
      >
        {/* 1. FRIENDS VIEW */}
        <Show when={homeSubView() === 'friends'}>
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              height: '100%',
              'min-height': 0,
              padding: '8px',
              gap: '8px',
            }}
          >
            {/* Header & Filter Tabs */}
            <div
              class="win98-outset-thin"
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                'flex-wrap': 'wrap',
                gap: '8px',
                padding: '6px 10px',
              }}
            >
              <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '13px' }}>
                  👥 Friends
                </strong>
                <button
                  type="button"
                  class={`win98-btn ${friendsTab() === 'online' ? 'win98-btn-primary is-active' : ''}`}
                  onClick={() => setFriendsTab('online')}
                >
                  Online ({onlineFriends().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendsTab() === 'all' ? 'win98-btn-primary is-active' : ''}`}
                  onClick={() => setFriendsTab('all')}
                >
                  All Friends ({friendsList().length})
                </button>
                <button
                  type="button"
                  class={`win98-btn ${friendsTab() === 'add' ? 'win98-btn-primary is-active' : ''}`}
                  onClick={() => setFriendsTab('add')}
                >
                  + Add Friend
                </button>
              </div>

              <button
                type="button"
                class="win98-btn win98-btn-green"
                onClick={() => void handleCopyFriendLink()}
                data-tip-title="Copy My Friend Link"
                data-tip="Copy your personal agora98://friend invite link (includes your 256-bit E2EE DM key)."
              >
                {copiedLinkToast() ? '✓ Copied Friend Link' : 'Copy My Friend Link'}
              </button>
            </div>

            {/* Instant + Add Friend Bar */}
            <form
              class="win98-inset"
              onSubmit={(e) => void handleAddFriendSubmit(e)}
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
                padding: '8px 10px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  'justify-content': 'space-between',
                  gap: '8px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-text-bright)', 'font-weight': '700' }}>
                  Add Friend via agora98://friend?... Link or Shared Server @handle
                </span>
                <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                  Creates a private 256-bit encrypted DM channel
                </span>
              </div>

              <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  value={friendInput()}
                  onInput={(e) => setFriendInput(e.currentTarget.value)}
                  placeholder="Paste agora98://friend?... link or enter @handle (e.g. @eridanivii)"
                  aria-label="Friend invite link or handle"
                  style={{ flex: '1 1 260px', padding: '5px 8px', 'font-size': '12px' }}
                />
                <button type="submit" class="win98-btn win98-btn-primary">
                  + Add Friend
                </button>
              </div>

              <Show when={friendBanner()}>
                {(b) => (
                  <div
                    style={{
                      'font-size': '11px',
                      padding: '4px 6px',
                      color:
                        b().kind === 'ok'
                          ? 'var(--nt98-status-accent)'
                          : 'var(--nt98-status-danger)',
                      'background-color':
                        b().kind === 'ok'
                          ? 'var(--nt98-status-accent-bg)'
                          : 'var(--nt98-status-danger-bg)',
                      border: '1px solid var(--nt98-ui-bevel-mid)',
                    }}
                  >
                    {b().text}
                  </div>
                )}
              </Show>
            </form>

            {/* Friends & Suggested Scroll Container */}
            <div
              class="win98-inset"
              style={{
                flex: '1 1 auto',
                'min-height': 0,
                'overflow-y': 'auto',
                padding: '8px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              {/* Friend Rows */}
              <Show
                when={friendsTab() !== 'add'}
                fallback={
                  <div
                    style={{
                      padding: '8px',
                      'font-size': '11px',
                      color: 'var(--nt98-ui-muted)',
                      border: '1px solid var(--nt98-ui-bevel-mid)',
                    }}
                  >
                    <div style={{ color: 'var(--nt98-ui-text-bright)', 'font-weight': '700', 'margin-bottom': '4px' }}>
                      Your Personal Friend Invite Link
                    </div>
                    <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                      <input
                        type="text"
                        readOnly
                        class="nt98-text-input win98-inset"
                        value={myFriendInviteUri()}
                        aria-label="Your Friend Invite Link"
                        style={{ flex: '1 1 260px', padding: '4px 6px', 'font-size': '11px' }}
                        onClick={(e) => e.currentTarget.select()}
                      />
                      <button
                        type="button"
                        class="win98-btn win98-btn-primary"
                        onClick={() => void handleCopyFriendLink()}
                      >
                        {copiedLinkToast() ? '✓ Copied' : 'Copy Link'}
                      </button>
                    </div>
                  </div>
                }
              >
                <Show
                  when={displayedFriends().length > 0}
                  fallback={
                    <div
                      style={{
                        padding: '16px 12px',
                        'text-align': 'center',
                        color: 'var(--nt98-ui-muted)',
                        'font-size': '12px',
                      }}
                    >
                      {friendsTab() === 'online'
                        ? 'No friends are currently online.'
                        : 'Your Friends list is empty. Paste a friend link above or add someone from your servers below!'}
                    </div>
                  }
                >
                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                    <For each={displayedFriends()}>
                      {(friend) => (
                        <div
                          class="win98-outset-thin"
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            'justify-content': 'space-between',
                            'flex-wrap': 'wrap',
                            gap: '8px',
                            padding: '6px 8px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              gap: '8px',
                              'min-width': 0,
                            }}
                          >
                            <div
                              style={{
                                width: '28px',
                                height: '28px',
                                'background-color': friend.avatarColor || '#2bd968',
                                color: '#050505',
                                display: 'grid',
                                'place-items': 'center',
                                'font-weight': '800',
                                'font-size': '11px',
                                border: '1px solid var(--nt98-ui-bevel-hi)',
                                'flex-shrink': 0,
                              }}
                            >
                              {monogramOf(friend.displayName, friend.handle)}
                            </div>
                            <div style={{ 'min-width': 0 }}>
                              <div
                                style={{
                                  display: 'flex',
                                  'align-items': 'center',
                                  gap: '6px',
                                  'font-size': '12px',
                                  'font-weight': '700',
                                  color: 'var(--nt98-ui-text-bright)',
                                }}
                              >
                                <StatusDotSvg
                                  color={presenceDotColor(friend.presenceStatus, friend.online)}
                                  size={9}
                                />
                                <span>{friend.displayName}</span>
                                <span style={{ color: 'var(--nt98-ui-muted)', 'font-weight': '400' }}>
                                  @{friend.handle}
                                </span>
                              </div>
                              <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                                {friend.online ? 'Online' : 'Offline'} · {friend.statusText}
                              </div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              onClick={() => openFriendDm(friend.handle)}
                            >
                              💬 Message
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              onClick={() => void callFriend(friend.handle, false)}
                            >
                              📞 Voice
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              onClick={() => void callFriend(friend.handle, true)}
                            >
                              📹 Video
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              onClick={() => handleSendFileToFriend(friend.handle)}
                            >
                              📁 Send File
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-danger"
                              onClick={() => removeFriend(friend.handle)}
                              title={`Remove @${friend.handle}`}
                            >
                              × Remove
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>

              {/* Suggested From Your Servers */}
              <Show when={suggestedServerMembers().length > 0}>
                <div
                  style={{
                    'margin-top': '6px',
                    'padding-top': '8px',
                    'border-top': '1px solid var(--nt98-ui-bevel-mid)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                  }}
                >
                  <div class="nt98-sidebar-section-label">
                    Suggested From Your Servers ({suggestedServerMembers().length})
                  </div>
                  <For each={suggestedServerMembers()}>
                    {(member) => (
                      <div
                        class="win98-outset-thin"
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          'justify-content': 'space-between',
                          'flex-wrap': 'wrap',
                          gap: '8px',
                          padding: '5px 8px',
                        }}
                      >
                        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
                          <StatusDotSvg
                            color={presenceDotColor(member.presenceStatus, member.online)}
                            size={9}
                          />
                          <div
                            style={{
                              width: '22px',
                              height: '22px',
                              'background-color': member.avatarColor || '#2bd968',
                              color: '#050505',
                              display: 'grid',
                              'place-items': 'center',
                              'font-weight': '800',
                              'font-size': '10px',
                              border: '1px solid var(--nt98-ui-bevel-hi)',
                            }}
                          >
                            {monogramOf(member.displayName, member.handle)}
                          </div>
                          <div>
                            <div style={{ 'font-size': '12px', 'font-weight': '700', color: 'var(--nt98-ui-text-bright)' }}>
                              {member.displayName}{' '}
                              <span style={{ color: 'var(--nt98-ui-muted)', 'font-weight': '400' }}>
                                @{member.handle}
                              </span>
                            </div>
                            <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                              {member.online ? 'Online in shared server' : 'Seen in shared server'} · {member.role}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-primary"
                            onClick={() => {
                              void addFriendByInviteOrHandle(member.handle, member.displayName).then(
                                (res) => {
                                  if (res.ok) {
                                    setFriendBanner({
                                      kind: 'ok',
                                      text: `Added @${member.handle} from shared server.`,
                                    });
                                  }
                                },
                              );
                            }}
                          >
                            + Add Friend
                          </button>
                          <button
                            type="button"
                            class="win98-btn"
                            onClick={() => openFriendDm(member.handle)}
                          >
                            💬 Message
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>
        </Show>

        {/* 2. DIRECT MESSAGES VIEW */}
        <Show when={homeSubView() === 'dms'}>
          <Show
            when={activeDmThread()}
            fallback={
              <div
                style={{
                  flex: '1 1 auto',
                  display: 'flex',
                  'flex-direction': 'column',
                  'align-items': 'center',
                  'justify-content': 'center',
                  gap: '10px',
                  padding: '20px',
                  'text-align': 'center',
                }}
              >
                <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '14px' }}>
                  💬 Direct Messages (End-to-End Encrypted)
                </strong>
                <span style={{ color: 'var(--nt98-ui-muted)', 'font-size': '12px', 'max-width': '440px' }}>
                  Pick a conversation from the left sidebar, or choose a friend below to start
                  live keystroke streaming, voice/video calls, and zero-cache P2P file sharing.
                </span>
                <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'justify-content': 'center' }}>
                  <For each={friendsList().slice(0, 6)}>
                    {(f) => (
                      <button
                        type="button"
                        class="win98-btn win98-btn-primary"
                        onClick={() => openFriendDm(f.handle)}
                      >
                        <StatusDotSvg color={presenceDotColor(f.presenceStatus, f.online)} size={8} />
                        <span>@{f.handle}</span>
                      </button>
                    )}
                  </For>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => selectHomeFriends()}
                  >
                    View All Friends
                  </button>
                </div>
              </div>
            }
          >
            {(thread) => (
              <div
                style={{
                  display: 'flex',
                  'flex-direction': 'row',
                  flex: '1 1 0',
                  width: '100%',
                  height: '100%',
                  'min-width': 0,
                  'min-height': 0,
                  gap: '0',
                  overflow: 'hidden',
                }}
              >
                {/* Center DM Column: Clean DM Header (Dedicated Call Button) + Media Stage + Chat Console */}
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1 1 0',
                    width: '100%',
                    height: '100%',
                    'min-width': 'min(260px, 52%)',
                    'min-height': 0,
                    gap: '2px',
                    overflow: 'hidden',
                  }}
                >
                  {/* DM Workspace Header — Dedicated Top-Right Call Button */}
                  <div
                    class="nt98-chan-header win98-outset-thin"
                  >
                    <div class="nt98-chan-header-info">
                      <StatusDotSvg
                        color={presenceDotColor(
                          activeDmFriend()?.presenceStatus,
                          Boolean(activeDmFriend()?.online),
                        )}
                        size={10}
                      />
                      <strong class="nt98-chan-title">@{thread().peerHandle}</strong>
                      <span class="nt98-badge nt98-badge-green">E2EE 256-Bit DM</span>
                    </div>

                    <div class="nt98-chan-header-actions nt98-toolbar-row">
                      <Show
                        when={!callActive()}
                        fallback={
                          <button
                            type="button"
                            class="win98-btn win98-btn-danger"
                            onClick={() => hangUpCall()}
                            data-tip-title="End Call"
                            data-tip="Disconnect the active voice or video call."
                          >
                            ☎ End Call
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class="win98-btn win98-btn-primary"
                          onClick={() => void callFriend(thread().peerHandle, false)}
                          data-tip-title={`Call @${thread().peerHandle}`}
                          data-tip="Start an end-to-end encrypted 1-on-1 call (turn on Camera or Screen Share anytime from the bottom-left dock or stage)."
                        >
                          📞 Call
                        </button>
                      </Show>

                      <button
                        type="button"
                        class="win98-btn"
                        onClick={() =>
                          void popOutPanelToOsWindow(
                            'chat',
                            thread().id,
                            `AGORA98 @${thread().peerHandle}`,
                          )
                        }
                        data-tip-title="Pop Out DM Window"
                        data-tip="Detach this private conversation into its own always-on-top OS window."
                      >
                        ⧉
                      </button>
                    </div>
                  </div>

                  {/* DM Stage + Chat Stack */}
                  <div
                    style={{
                      flex: '1 1 0',
                      width: '100%',
                      'min-width': 0,
                      'min-height': 0,
                      display: 'flex',
                      'flex-direction':
                        layoutConfig().mediaStageDock === 'left' ||
                        layoutConfig().mediaStageDock === 'right'
                          ? 'row'
                          : 'column',
                      gap: '2px',
                      overflow: 'hidden',
                    }}
                  >
                    {/* Docked Live Media Stage when in Call / Sharing (Top / Bottom / Left / Right) */}
                    <Show
                      when={
                        (mediaStageHasContent() || isPanelPoppedOut('stage', 'main')) &&
                        layoutConfig().mediaStageDock !== 'floating'
                      }
                    >
                      <div
                        style={
                          layoutConfig().mediaStageDock === 'left' ||
                          layoutConfig().mediaStageDock === 'right'
                            ? {
                                width: '46%',
                                'min-width': 'min(200px, 44%)',
                                'max-width': '50%',
                                order: layoutConfig().mediaStageDock === 'left' ? 0 : 2,
                                display: 'flex',
                                'flex-direction': 'column',
                                'min-height': 0,
                                overflow: 'hidden',
                              }
                            : {
                                height:
                                  mediaStageHasVideo() && !isPanelPoppedOut('stage', 'main')
                                    ? `${Math.max(240, layoutConfig().mediaStageHeightPx)}px`
                                    : 'auto',
                                'max-height': mediaStageHasVideo()
                                  ? 'min(56%, calc(100% - 170px))'
                                  : 'min(42%, calc(100% - 170px))',
                                width: '100%',
                                order: layoutConfig().mediaStageDock === 'bottom' ? 2 : 0,
                                'flex-shrink': 0,
                                display: 'flex',
                                'flex-direction': 'column',
                                'min-width': 0,
                                'min-height': 0,
                                overflow: 'hidden',
                              }
                        }
                      >
                        <Show
                          when={!isPanelPoppedOut('stage', 'main')}
                          fallback={
                            <div class="nt98-popped-out-banner win98-inset">
                              <span>⧉ Media Stage is popped out to its own OS window.</span>
                              <button
                                type="button"
                                class="win98-btn win98-btn-primary"
                                onClick={() => {
                                  const w = poppedOutWindows().find((win) => win.kind === 'stage');
                                  if (w) void dockBackOsWindow(w.windowLabel);
                                }}
                              >
                                ↙ Click to Dock Back
                              </button>
                            </div>
                          }
                        >
                          <LiveVoiceScreenDeck hideMagneticGrip />
                        </Show>
                      </div>
                    </Show>

                    {/* Floating Live Media Stage */}
                    <Show
                      when={
                        mediaStageHasContent() &&
                        !isPanelPoppedOut('stage', 'main') &&
                        layoutConfig().mediaStageDock === 'floating'
                      }
                    >
                      <LiveVoiceScreenDeck hideMagneticGrip />
                    </Show>

                    {/* Embedded E2EE Chat Console */}
                    <div
                      style={{
                        flex: '1 1 0',
                        width: '100%',
                        order: 1,
                        'min-width': 'min(200px, 48%)',
                        'min-height': 0,
                        display: 'flex',
                        'flex-direction': 'column',
                        overflow: 'hidden',
                      }}
                    >
                      <Show
                        when={!isPanelPoppedOut('chat', thread().id)}
                        fallback={
                          <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
                            <strong>⧉ Private DM is popped out in an OS window</strong>
                            <span>
                              Messages, live typing previews, and read receipts are active in your
                              detached DM window.
                            </span>
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              onClick={() => {
                                const w = poppedOutWindows().find(
                                  (win) => win.kind === 'chat' && win.targetId === thread().id,
                                );
                                if (w) void dockBackOsWindow(w.windowLabel);
                              }}
                            >
                              ↙ Click to Dock Back
                            </button>
                          </div>
                        }
                      >
                        <ConsoleViewport hideHeader />
                      </Show>
                    </div>
                  </div>
                </div>

                {/* Unified Right-Side Panel (Participants + P2P File Share) — Collapsible to Right (`»` / `«`) */}
                <Show
                  when={layoutConfig().rightPanelOpen}
                  fallback={
                    <button
                      type="button"
                      class="win98-btn nt98-dock-expander is-right"
                      onClick={() => updateLayoutConfig({ rightPanelOpen: true })}
                      data-tip-title="Show Right Panel"
                      data-tip="Open the Participants and P2P File Share panel."
                    >
                      «
                    </button>
                  }
                >
                  <div
                    class="nt98-splitter nt98-splitter-v"
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label="Resize Right Panel"
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      const el = e.currentTarget;
                      e.preventDefault();
                      const startX = e.clientX;
                      const rightPane = el.nextElementSibling as HTMLElement | null;
                      const startW =
                        rightPane?.getBoundingClientRect().width ||
                        Math.max(scaledMinBounds().rightMinW, layoutConfig().rightPanelWidthPx);
                      el.setPointerCapture(e.pointerId);
                      document.body.classList.add('nt98-resizing-col');
                      const onMove = (ev: PointerEvent) => {
                        const nextW = Math.max(
                          scaledMinBounds().rightMinW,
                          Math.min(520, Math.round(startW + (startX - ev.clientX))),
                        );
                        updateLayoutConfig({ rightPanelWidthPx: nextW, preset: 'custom' });
                      };
                      const onUp = (ev: PointerEvent) => {
                        document.body.classList.remove('nt98-resizing-col');
                        el.releasePointerCapture?.(ev.pointerId);
                        el.removeEventListener('pointermove', onMove);
                        el.removeEventListener('pointerup', onUp);
                        el.removeEventListener('pointercancel', onUp);
                      };
                      el.addEventListener('pointermove', onMove);
                      el.addEventListener('pointerup', onUp);
                      el.addEventListener('pointercancel', onUp);
                    }}
                    onDblClick={() =>
                      updateLayoutConfig({ rightPanelWidthPx: 276, preset: 'custom' })
                    }
                    data-tip-title="Resize Right Panel"
                    data-tip="Drag left or right to resize Participants and P2P File Share (double-click to reset)."
                  />
                  <div
                    class="nt98-dock-right"
                    style={{
                      width: `${Math.max(scaledMinBounds().rightMinW, layoutConfig().rightPanelWidthPx)}px`,
                      'min-width': `${Math.min(184, scaledMinBounds().rightMinW)}px`,
                    }}
                  >
                    <RightDockPanel mode="dm" dmPeerHandle={thread().peerHandle} />
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </Show>

        {/* 3. MY PROFILE VIEW */}
        <Show when={homeSubView() === 'profile'}>
          <div
            style={{
              flex: '1 1 auto',
              'min-height': 0,
              'overflow-y': 'auto',
              padding: '12px',
              display: 'flex',
              'flex-direction': 'column',
              gap: '10px',
            }}
          >
            <div
              class="win98-outset-thin"
              style={{
                padding: '8px 10px',
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                'flex-wrap': 'wrap',
                gap: '8px',
              }}
            >
              <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '0.82rem' }}>
                👤 My Profile &amp; Identity Card
              </strong>
              <span class="nt98-badge nt98-badge-green">Stored Encrypted Locally</span>
            </div>

            <form
              class="win98-inset"
              onSubmit={handleSaveProfile}
              style={{
                padding: '12px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
                'max-width': '680px',
              }}
            >
              {/* Live Monogram Preview Banner */}
              <div
                class="win98-outset-thin"
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '12px',
                  padding: '10px',
                }}
              >
                <div
                  style={{
                    width: '52px',
                    height: '52px',
                    'background-color': profColor(),
                    color: '#050505',
                    display: 'grid',
                    'place-items': 'center',
                    'font-weight': '800',
                    'font-size': '18px',
                    border: '2px solid var(--nt98-ui-bevel-hi)',
                    'flex-shrink': 0,
                  }}
                >
                  {monogramOf(profDisplayName(), profHandle())}
                </div>
                <div style={{ 'min-width': 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '6px',
                      'font-size': '14px',
                      'font-weight': '700',
                      color: 'var(--nt98-ui-text-bright)',
                    }}
                  >
                    <StatusDotSvg color={presenceDotColor(profPresence(), true)} size={10} />
                    <span>{profDisplayName() || profHandle()}</span>
                    <span style={{ color: 'var(--nt98-ui-muted)', 'font-weight': '400' }}>
                      @{profHandle()}
                    </span>
                  </div>
                  <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'margin-top': '2px' }}>
                    {profStatusText() || 'Online'}
                  </div>
                  <Show when={profBio().trim()}>
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-text)', 'margin-top': '4px' }}>
                      {profBio()}
                    </div>
                  </Show>
                </div>
              </div>

              {/* 8 Color Swatches */}
              <div>
                <div class="nt98-sidebar-section-label" style={{ 'margin-bottom': '4px' }}>
                  Avatar Color
                </div>
                <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <For each={AVATAR_SWATCHES}>
                    {(swatch) => (
                      <button
                        type="button"
                        aria-label={`Select color ${swatch}`}
                        onClick={() => setProfColor(swatch)}
                        style={{
                          width: '24px',
                          height: '24px',
                          'background-color': swatch,
                          border:
                            profColor() === swatch
                              ? '2px solid #ffffff'
                              : '1px solid var(--nt98-ui-bevel-lo)',
                          cursor: 'pointer',
                        }}
                      />
                    )}
                  </For>
                </div>
              </div>

              <div style={{ display: 'grid', 'grid-template-columns': 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' }}>
                <label style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                  <span style={{ color: 'var(--nt98-ui-muted)' }}>Display Name</span>
                  <input
                    type="text"
                    class="nt98-text-input win98-inset"
                    value={profDisplayName()}
                    onInput={(e) => setProfDisplayName(e.currentTarget.value)}
                    style={{ padding: '4px 6px' }}
                  />
                </label>

                <label style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                  <span style={{ color: 'var(--nt98-ui-muted)' }}>@handle</span>
                  <input
                    type="text"
                    class="nt98-text-input win98-inset"
                    value={profHandle()}
                    onInput={(e) => setProfHandle(e.currentTarget.value)}
                    style={{ padding: '4px 6px' }}
                  />
                </label>

                <label style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                  <span style={{ color: 'var(--nt98-ui-muted)' }}>Status Line</span>
                  <input
                    type="text"
                    class="nt98-text-input win98-inset"
                    value={profStatusText()}
                    onInput={(e) => setProfStatusText(e.currentTarget.value)}
                    style={{ padding: '4px 6px' }}
                  />
                </label>

                <label style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                  <span style={{ color: 'var(--nt98-ui-muted)' }}>Presence</span>
                  <select
                    class="nt98-text-input win98-inset"
                    value={profPresence()}
                    onChange={(e) => setProfPresence(e.currentTarget.value as UserPresenceStatus)}
                    style={{ padding: '4px 6px' }}
                  >
                    <For each={PRESENCE_OPTIONS}>
                      {(opt) => <option value={opt.value}>{opt.label}</option>}
                    </For>
                  </select>
                </label>
              </div>

              <label style={{ display: 'flex', 'flex-direction': 'column', gap: '3px', 'font-size': '11px' }}>
                <span style={{ color: 'var(--nt98-ui-muted)' }}>About Me (Bio)</span>
                <textarea
                  rows={3}
                  class="nt98-text-input win98-inset"
                  value={profBio()}
                  onInput={(e) => setProfBio(e.currentTarget.value)}
                  placeholder="Write a short bio..."
                  style={{ padding: '5px 6px', resize: 'vertical' }}
                />
              </label>

              <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                <button type="submit" class="win98-btn win98-btn-primary">
                  Save Profile
                </button>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={() => void handleCopyFriendLink()}
                >
                  {copiedLinkToast()
                    ? '✓ Copied Friend Invite Link'
                    : 'Copy My Friend Invite Link'}
                </button>
                <Show when={profileSavedToast()}>
                  <span style={{ color: 'var(--nt98-status-accent)', 'font-size': '11px' }}>
                    ✓ Profile saved
                  </span>
                </Show>
              </div>
            </form>

            {/* Encrypted Identity Fingerprint & Backup Summary */}
            <div
              class="win98-inset"
              style={{
                padding: '10px 12px',
                'max-width': '680px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '6px',
              }}
            >
              <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '12px' }}>
                Encrypted Identity Fingerprint &amp; Backup
              </strong>
              <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                User ID: <code style={{ color: 'var(--nt98-ui-text)' }}>{userProfile().userId}</code>
              </div>
              <div
                style={{
                  'font-size': '11px',
                  color: 'var(--nt98-ui-muted)',
                  'word-break': 'break-all',
                }}
              >
                Public Key Fingerprint:{' '}
                <code style={{ color: 'var(--nt98-status-accent)' }}>
                  {userProfile().publicKeyHex}
                </code>
              </div>
              <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'margin-top': '2px' }}>
                <button type="button" class="win98-btn" onClick={handleExportBackup}>
                  Export Identity Backup JSON
                </button>
              </div>
            </div>
          </div>
        </Show>
      </section>
    </div>
  );
};
