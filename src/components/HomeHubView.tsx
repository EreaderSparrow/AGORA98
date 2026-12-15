import {
  type Component,
  For,
  type JSX,
  Show,
  createMemo,
  createSignal,
} from 'solid-js';
import {
  acceptFriendRequest,
  acceptedFriendsList,
  activeDmId,
  addFriendByInviteOrHandle,
  callFriend,
  connectedVoiceRoomId,
  declineFriendRequest,
  dmThreadsAll,
  dockBackOsWindow,
  friendsList,
  getFriendshipStatus,
  homeSubView,
  isFriendAccepted,
  isPanelPoppedOut,
  isPeerNotificationMuted,
  knownMembersAcrossServers,
  layoutConfig,
  localHandle,
  myFriendInviteUri,
  normalizeColumnOrder,
  openFriendDm,
  pendingIncomingFriends,
  pendingOutgoingFriends,
  popOutPanelToOsWindow,
  poppedOutWindows,
  removeFriend,
  scaledMinBounds,
  seedRealLocalFile,
  selectHomeFriends,
  swapPart2VerticalOrder,
  updateLayoutConfig,
} from '../state/consoleStore';
import type { FriendRecord, UserPresenceStatus, WorkspaceColumnId } from '../types/nt98';
import { ConsoleViewport, RightDockPanel } from './ConsoleViewport';
import {
  LiveVoiceScreenDeck,
  mediaStageHasContent,
  mediaStageHasVideo,
} from './LiveVoiceScreenDeck';
import { NotificationMuteButton } from './NotificationMuteMenu';
import { Nt98Icon } from './Nt98Icons';
import { PanelSplitter } from './PanelSplitter';
import {
  computeDockedChatStyle,
  computeDockedStageStyle,
  isStageFirstOrder,
  restoreAllPopoutHudClicks,
} from './stageLayoutHelper';
import { UserProfileHardwareDock } from './UserProfileHardwareDock';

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
  if (!online || status === 'invisible') {
    return PRESENCE_OPTIONS.find((o) => o.value === 'invisible')?.color ?? 'var(--nt98-ui-dim)';
  }
  return PRESENCE_OPTIONS.find((o) => o.value === status)?.color ?? 'var(--nt98-status-accent)';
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
  const [friendsTab, setFriendsTab] = createSignal<'online' | 'all' | 'pending' | 'add'>('all');
  const [friendInput, setFriendInput] = createSignal('');
  const [friendBanner, setFriendBanner] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [dmFriendNotice, setDmFriendNotice] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [copiedLinkToast, setCopiedLinkToast] = createSignal(false);

  const cfg = layoutConfig;
  const bounds = scaledMinBounds;
  const dock = () => cfg().mediaStageDock;
  const stagePopped = () => isPanelPoppedOut('stage', 'main');
  const stagePoppedWin = () => poppedOutWindows().find((w) => w.kind === 'stage');
  const stageDocked = () => mediaStageHasContent() || stagePopped();
  const stageFirst = () => isStageFirstOrder(dock());
  const showRightPanel = () => cfg().rightPanelOpen;

  const stageStyle = (): JSX.CSSProperties =>
    computeDockedStageStyle({
      dock: dock(),
      cfg: cfg(),
      bounds: bounds(),
      stagePopped: stagePopped(),
      hasVideo: mediaStageHasVideo(),
    });

  const onlineFriends = createMemo(() => acceptedFriendsList().filter((f) => f.online));
  const pendingFriends = createMemo(() => [
    ...pendingIncomingFriends(),
    ...pendingOutgoingFriends(),
  ]);
  const displayedFriends = createMemo(() => {
    if (friendsTab() === 'online') return onlineFriends();
    if (friendsTab() === 'pending') return pendingFriends();
    return friendsList();
  });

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

  const isDmConversationActive = createMemo(
    () => homeSubView() === 'dms' && Boolean(activeDmThread()),
  );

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
      const st = res.friend.status ?? getFriendshipStatus(res.friend.handle);
      setFriendBanner({
        kind: 'ok',
        text:
          st === 'accepted'
            ? `@${res.friend.handle} is now an accepted friend — messaging and calls unlocked!`
            : `Friend request sent to @${res.friend.handle}. Messaging and calls unlock once they accept.`,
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

  const orderedCols = createMemo<WorkspaceColumnId[]>(() =>
    normalizeColumnOrder(cfg().columnOrder),
  );

  const isHomeColumnVisible = (col: WorkspaceColumnId): boolean => {
    if (col === 'part3') return isDmConversationActive();
    return true;
  };

  const isHomeFixedExpanded = (col: WorkspaceColumnId): boolean => {
    if (col === 'part1') return !cfg().leftSidebarCollapsed;
    if (col === 'part3') return isDmConversationActive() && showRightPanel();
    return false;
  };

  const renderHomeSeamSplitter = (seamIdx: 0 | 1) => {
    const cols = () => orderedCols();
    const leftCol = () => cols()[seamIdx];
    const rightCol = () => cols()[seamIdx + 1];
    return (
      <Show
        when={
          isHomeColumnVisible(leftCol()) &&
          isHomeColumnVisible(rightCol()) &&
          (isHomeFixedExpanded(leftCol()) || isHomeFixedExpanded(rightCol()))
        }
      >
        {(() => {
          const resizeLeft = () => isHomeFixedExpanded(leftCol());
          const targetCol = () => (resizeLeft() ? leftCol() : rightCol());
          const isPart1 = () => targetCol() === 'part1';
          return (
            <PanelSplitter
              axis="x"
              invert={!resizeLeft()}
              measureSelector={isPart1() ? '.nt98-dock-left' : '.nt98-dock-right'}
              value={() =>
                isPart1()
                  ? Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)
                  : Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)
              }
              min={() => (isPart1() ? bounds().sidebarMinW : bounds().rightMinW)}
              max={isPart1() ? 480 : 560}
              defaultValue={isPart1() ? 248 : 268}
              onChange={(v) =>
                updateLayoutConfig(
                  isPart1()
                    ? { leftSidebarWidthPx: v, preset: 'custom' }
                    : { rightPanelWidthPx: v, preset: 'custom' },
                )
              }
              tipTitle={isPart1() ? 'Resize Sidebar' : 'Resize Right Panel'}
              tip="Drag left or right to resize this workspace column."
            />
          );
        })()}
      </Show>
    );
  };

  const renderHomePart1 = () => (
      <Show
        when={!cfg().leftSidebarCollapsed}
        fallback={
          <button
            type="button"
            class="win98-btn nt98-dock-expander is-left"
            data-workspace-part="part1"
            aria-label="Show Home Sidebar"
            onClick={() => updateLayoutConfig({ leftSidebarCollapsed: false })}
            data-tip-title="Show Home Sidebar"
            data-tip="Expand the Friends and Direct Messages sidebar."
          >
            <Nt98Icon name="chevron-right" size={11} />
          </button>
        }
      >
        <div
          class="nt98-dock-left"
          data-workspace-part="part1"
          style={{
            width: `${Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}px`,
            'min-width': `${Math.min(184, bounds().sidebarMinW)}px`,
          }}
        >
          <aside class="nt98-home-sidebar win98-outset-thin" aria-label="Home Navigation">
            <div
              class="nt98-server-header-card win98-inset"
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: '6px',
              }}
            >
              <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '0.78rem' }}>
                AGORA98 Home
              </strong>
              <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '5px' }}>
                <span class="nt98-badge nt98-badge-green">E2EE</span>
                <button
                  type="button"
                  class="win98-btn nt98-chan-add-btn"
                  aria-label="Collapse Home Sidebar"
                  onClick={() => updateLayoutConfig({ leftSidebarCollapsed: true })}
                  data-tip-title="Collapse Sidebar"
                  data-tip="Hide this Friends and Direct Messages panel. Reopen it from the View menu or the left expander tab."
                >
                  <Nt98Icon name="chevron-left" size={11} />
                </button>
              </div>
            </div>

            {/* Primary Home Nav: Friends */}
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
              <button
                type="button"
                class={`win98-btn ${
                  !isDmConversationActive() ? 'win98-btn-primary is-active' : ''
                }`}
                onClick={() => selectHomeFriends()}
                style={{ 'justify-content': 'space-between', width: '100%', padding: '6px 8px' }}
              >
                <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                  <Nt98Icon name="users" />
                  <span>Friends</span>
                </span>
                <span
                  style={{
                    display: 'inline-flex',
                    'align-items': 'center',
                    gap: '4px',
                    'font-size': '10px',
                    color: 'var(--nt98-ui-muted)',
                  }}
                >
                  <Show when={pendingIncomingFriends().length > 0}>
                    <span class="nt98-dm-unread" title="Incoming friend requests">
                      {pendingIncomingFriends().length}
                    </span>
                  </Show>
                  <span>
                    {onlineFriends().length}/{acceptedFriendsList().length}
                  </span>
                </span>
              </button>
            </div>

            {/* Direct Messages Quick List */}
            <div
              class="nt98-tree-box win98-inset"
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '3px',
              }}
            >
              <div
                class="nt98-tree-header"
                style={{ 'margin-bottom': '2px' }}
              >
                <span>Direct Messages</span>
                <button
                  type="button"
                  class="win98-btn nt98-chan-add-btn"
                  onClick={() => {
                    selectHomeFriends();
                    setFriendsTab('add');
                  }}
                  aria-label="Add Friend"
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
                <For
                  each={dmThreadsAll()
                    .slice()
                    .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs)}
                >
                  {(thread) => {
                    const friendRec = () =>
                      friendsList().find((f) => f.handle === thread.peerHandle);
                    const isOnline = () => Boolean(friendRec()?.online);
                    const isSelected = () =>
                      homeSubView() === 'dms' && activeDmId() === thread.id;
                    const inThisDmCall = () => connectedVoiceRoomId() === thread.id;
                    return (
                      <button
                        type="button"
                        class={`nt98-channel-item nt98-dm-item ${
                          isSelected() ? 'is-selected' : ''
                        }`}
                        onClick={() => openFriendDm(thread.peerHandle)}
                        data-tip-title={`@${thread.peerHandle}`}
                        data-tip={
                          friendRec()?.statusText ||
                          friendRec()?.bio ||
                          `Private encrypted DM with @${thread.peerHandle}`
                        }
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
                          <span class="nt98-ellipsis">@{thread.peerHandle}</span>
                        </span>
                        <span
                          style={{
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '4px',
                            'flex-shrink': 0,
                          }}
                        >
                          <Show when={isPeerNotificationMuted(thread.peerHandle)}>
                            <span
                              style={{ color: 'var(--nt98-status-warn)', 'font-size': '10px' }}
                              title="Notifications muted"
                            >
                              <Nt98Icon name="bell-off" />
                            </span>
                          </Show>
                          <Show when={inThisDmCall()}>
                            <span
                              style={{ color: 'var(--nt98-status-accent)', 'font-size': '10px' }}
                              title="Active call"
                            >
                              <Nt98Icon name="speaker" />
                            </span>
                          </Show>
                          <Show when={thread.unreadCount > 0}>
                            <span class="nt98-dm-unread">{thread.unreadCount}</span>
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </div>

            {/* Unified User Profile, Presence Status & Quick Hardware Dock */}
            <UserProfileHardwareDock />
          </aside>
        </div>
      </Show>
  );

  const renderHomePart2 = () => (
      <div
        class="nt98-dock-center"
        data-workspace-part="part2"
        data-dock={dock()}
        style={{ 'min-width': `${Math.min(280, bounds().centerMinW)}px` }}
      >
        <Show when={stageDocked()}>
          <div class="nt98-dock-stage" style={stageStyle()}>
            <Show
              when={!stagePopped()}
              fallback={
                <div class="nt98-popped-out-banner win98-inset">
                  <span>
                    <Nt98Icon name="popout" /> Media Stage is popped out to its own OS window.
                  </span>
                  <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      onClick={() => {
                        const w = stagePoppedWin();
                        void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                      }}
                      data-tip-title="Restore Popout HUD Clicks"
                      data-tip="Re-enable mouse clicks if Ghost Click-Through was turned on in the popped-out stage."
                    >
                      <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-primary"
                      onClick={() => {
                        const w = stagePoppedWin();
                        if (w) void dockBackOsWindow(w.windowLabel);
                      }}
                    >
                      <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                    </button>
                  </div>
                </div>
              }
            >
              <LiveVoiceScreenDeck />
            </Show>
          </div>

          <Show when={!stagePopped()}>
            <PanelSplitter
              axis="y"
              measureSelector=".nt98-dock-stage"
              value={() => cfg().mediaStageHeightPx}
              min={() => (mediaStageHasVideo() ? bounds().stageVideoMinH : bounds().stageVoiceMinH)}
              max={680}
              invert={!stageFirst()}
              defaultValue={340}
              order={1}
              onChange={(v) => updateLayoutConfig({ mediaStageHeightPx: v, preset: 'custom' })}
              tipTitle="Resize Media Stage"
              tip="Drag up or down to resize the voice, camera and screen-share stage."
            />
          </Show>
        </Show>

        <section
          class="nt98-dock-chat nt98-home-main win98-outset-thin"
          aria-label="Home Workspace"
          style={computeDockedChatStyle({
            stageDocked: stageDocked(),
            dock: dock(),
            bounds: bounds(),
            backgroundColor: 'var(--nt98-ui-panel)',
          })}
        >
          <Show
            when={homeSubView() === 'dms' ? activeDmThread() : null}
            fallback={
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
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                    }}
                  >
                    <strong
                      style={{
                        color: 'var(--nt98-ui-text-bright)',
                        'font-size': '13px',
                        display: 'inline-flex',
                        'align-items': 'center',
                        gap: '6px',
                      }}
                    >
                      <Nt98Icon name="users" />
                      <span>Friends</span>
                    </strong>
                    <button
                      type="button"
                      class={`win98-btn ${
                        friendsTab() === 'online' ? 'win98-btn-primary is-active' : ''
                      }`}
                      onClick={() => setFriendsTab('online')}
                    >
                      Online ({onlineFriends().length})
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${
                        friendsTab() === 'all' ? 'win98-btn-primary is-active' : ''
                      }`}
                      onClick={() => setFriendsTab('all')}
                    >
                      All ({friendsList().length})
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${
                        friendsTab() === 'pending'
                          ? 'win98-btn-primary is-active'
                          : pendingIncomingFriends().length > 0
                            ? 'win98-btn-amber'
                            : ''
                      }`}
                      onClick={() => setFriendsTab('pending')}
                    >
                      Pending ({pendingFriends().length})
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${
                        friendsTab() === 'add' ? 'win98-btn-primary is-active' : ''
                      }`}
                      onClick={() => setFriendsTab('add')}
                    >
                      + Add Friend
                    </button>
                  </div>
                </div>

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
                  <Show
                    when={friendsTab() !== 'add'}
                    fallback={
                      <>
                        {/* Add Friend Form (shown ONLY on + Add Friend tab) */}
                        <form
                          class="win98-outset-thin"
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
                            <span
                              style={{
                                'font-size': '11px',
                                color: 'var(--nt98-ui-text-bright)',
                                'font-weight': '700',
                              }}
                            >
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

                        {/* Personal Friend Invite Link Copy Box */}
                        <div
                          style={{
                            padding: '8px',
                            'font-size': '11px',
                            color: 'var(--nt98-ui-muted)',
                            border: '1px solid var(--nt98-ui-bevel-mid)',
                          }}
                        >
                          <div
                            style={{
                              color: 'var(--nt98-ui-text-bright)',
                              'font-weight': '700',
                              'margin-bottom': '4px',
                            }}
                          >
                            Your Personal Friend Invite Link
                          </div>
                          <div
                            style={{
                              display: 'flex',
                              gap: '6px',
                              'align-items': 'center',
                              'flex-wrap': 'wrap',
                            }}
                          >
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
                              {copiedLinkToast() ? (
                                <>
                                  <Nt98Icon name="check" /> <span>Copied</span>
                                </>
                              ) : (
                                'Copy Link'
                              )}
                            </button>
                          </div>
                        </div>
                      </>
                    }
                  >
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
                            ? 'No accepted friends are currently online.'
                            : friendsTab() === 'pending'
                              ? 'No pending incoming or outgoing friend requests.'
                              : 'Your Friends list is empty. Click "+ Add Friend" above or send a request to someone from your servers below!'}
                        </div>
                      }
                    >
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                        <For each={displayedFriends()}>
                          {(friend) => {
                            const fStatus = () =>
                              friend.status ?? getFriendshipStatus(friend.handle);
                            return (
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
                                    flex: '1 1 200px',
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
                                  <div style={{ 'min-width': 0, flex: '1 1 0' }}>
                                    <div
                                      style={{
                                        display: 'flex',
                                        'align-items': 'center',
                                        'flex-wrap': 'wrap',
                                        gap: '6px',
                                        'font-size': '12px',
                                        'font-weight': '700',
                                        color: 'var(--nt98-ui-text-bright)',
                                      }}
                                    >
                                      <StatusDotSvg
                                        color={presenceDotColor(
                                          friend.presenceStatus,
                                          friend.online,
                                        )}
                                        size={9}
                                      />
                                      <span>{friend.displayName}</span>
                                      <span
                                        style={{
                                          color: 'var(--nt98-ui-muted)',
                                          'font-weight': '400',
                                        }}
                                      >
                                        @{friend.handle}
                                      </span>
                                      <Show when={fStatus() === 'pending_incoming'}>
                                        <span class="nt98-badge nt98-badge-amber">
                                          Incoming Request
                                        </span>
                                      </Show>
                                      <Show when={fStatus() === 'pending_outgoing'}>
                                        <span class="nt98-badge">Request Sent</span>
                                      </Show>
                                    </div>
                                    <div
                                      style={{
                                        'font-size': '10px',
                                        color: 'var(--nt98-ui-muted)',
                                      }}
                                    >
                                      {fStatus() === 'pending_incoming'
                                        ? 'Accept friend request to enable messaging, file sharing, and calls'
                                        : fStatus() === 'pending_outgoing'
                                          ? 'Waiting for peer to accept your friend request'
                                          : `${friend.online ? 'Online' : 'Offline'}${
                                              friend.statusText ? ` · ${friend.statusText}` : ''
                                            }`}
                                    </div>
                                    <Show when={friend.bio && friend.bio.trim().length > 0}>
                                      <div
                                        style={{
                                          'font-size': '10px',
                                          color: 'var(--nt98-ui-dim)',
                                          overflow: 'hidden',
                                          'text-overflow': 'ellipsis',
                                          'white-space': 'nowrap',
                                        }}
                                        title={friend.bio}
                                      >
                                        {friend.bio}
                                      </div>
                                    </Show>
                                  </div>
                                </div>

                                <div
                                  style={{
                                    display: 'flex',
                                    'align-items': 'center',
                                    gap: '4px',
                                    'flex-wrap': 'wrap',
                                  }}
                                >
                                  <Show
                                    when={fStatus() === 'accepted'}
                                    fallback={
                                      <Show
                                        when={fStatus() === 'pending_incoming'}
                                        fallback={
                                          <>
                                            <NotificationMuteButton
                                              scope="peer"
                                              targetId={friend.handle}
                                              targetLabel={`@${friend.handle}`}
                                              compact
                                            />
                                            <button
                                              type="button"
                                              class="win98-btn win98-btn-primary"
                                              onClick={() => {
                                                void addFriendByInviteOrHandle(
                                                  friend.handle,
                                                  friend.displayName,
                                                ).then((res) => {
                                                  if (res.ok) {
                                                    const st =
                                                      res.friend?.status ??
                                                      getFriendshipStatus(friend.handle);
                                                    setFriendBanner({
                                                      kind: 'ok',
                                                      text:
                                                        st === 'accepted'
                                                          ? `✓ Added @${friend.handle} — messaging and calls unlocked!`
                                                          : `✓ Request Sent again to @${friend.handle}.`,
                                                    });
                                                  } else {
                                                    setFriendBanner({
                                                      kind: 'err',
                                                      text:
                                                        res.error ??
                                                        `Could not resend friend request to @${friend.handle}.`,
                                                    });
                                                  }
                                                });
                                              }}
                                              title={`Resend friend request to @${friend.handle}`}
                                            >
                                              <Nt98Icon name="rotate" /> <span>Resend</span>
                                            </button>
                                            <button
                                              type="button"
                                              class="win98-btn win98-btn-danger"
                                              onClick={() => {
                                                void declineFriendRequest(friend.handle);
                                                setFriendBanner({
                                                  kind: 'ok',
                                                  text: `Canceled friend request to @${friend.handle}.`,
                                                });
                                              }}
                                              title={`Cancel friend request to @${friend.handle}`}
                                            >
                                              <Nt98Icon name="x" /> <span>Cancel Request</span>
                                            </button>
                                          </>
                                        }
                                      >
                                        <button
                                          type="button"
                                          class="win98-btn win98-btn-primary"
                                          onClick={() => void acceptFriendRequest(friend.handle)}
                                        >
                                          <Nt98Icon name="check" /> <span>Accept</span>
                                        </button>
                                        <button
                                          type="button"
                                          class="win98-btn win98-btn-danger"
                                          onClick={() => void declineFriendRequest(friend.handle)}
                                        >
                                          <Nt98Icon name="x" /> <span>Decline</span>
                                        </button>
                                        <NotificationMuteButton
                                          scope="peer"
                                          targetId={friend.handle}
                                          targetLabel={`@${friend.handle}`}
                                          compact
                                        />
                                      </Show>
                                    }
                                  >
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-primary"
                                      onClick={() => openFriendDm(friend.handle)}
                                    >
                                      <Nt98Icon name="chat" /> <span>Message</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      onClick={() => void callFriend(friend.handle, false)}
                                    >
                                      <Nt98Icon name="phone" /> <span>Voice</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      onClick={() => void callFriend(friend.handle, true)}
                                    >
                                      <Nt98Icon name="video" /> <span>Video</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="win98-btn"
                                      onClick={() => handleSendFileToFriend(friend.handle)}
                                    >
                                      <Nt98Icon name="folder" /> <span>Send File</span>
                                    </button>
                                    <NotificationMuteButton
                                      scope="peer"
                                      targetId={friend.handle}
                                      targetLabel={`@${friend.handle}`}
                                      compact
                                    />
                                    <button
                                      type="button"
                                      class="win98-btn win98-btn-danger"
                                      onClick={() => removeFriend(friend.handle)}
                                      title={`Remove @${friend.handle}`}
                                    >
                                      <Nt98Icon name="x" /> <span>Remove</span>
                                    </button>
                                  </Show>
                                </div>
                              </div>
                            );
                          }}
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
                            <div
                              style={{
                                display: 'flex',
                                'align-items': 'center',
                                gap: '8px',
                                'min-width': 0,
                                flex: '1 1 200px',
                              }}
                            >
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
                                  'flex-shrink': 0,
                                }}
                              >
                                {monogramOf(member.displayName, member.handle)}
                              </div>
                              <div style={{ 'min-width': 0 }}>
                                <div
                                  style={{
                                    'font-size': '12px',
                                    'font-weight': '700',
                                    color: 'var(--nt98-ui-text-bright)',
                                  }}
                                >
                                  {member.displayName}{' '}
                                  <span
                                    style={{ color: 'var(--nt98-ui-muted)', 'font-weight': '400' }}
                                  >
                                    @{member.handle}
                                  </span>
                                </div>
                                <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                                  {member.online
                                    ? 'Online in shared server'
                                    : 'Seen in shared server'}{' '}
                                  · {member.role}
                                  {member.statusText ? ` · ${member.statusText}` : ''}
                                </div>
                                <Show when={member.bio && member.bio.trim().length > 0}>
                                  <div
                                    style={{
                                      'font-size': '10px',
                                      color: 'var(--nt98-ui-dim)',
                                      overflow: 'hidden',
                                      'text-overflow': 'ellipsis',
                                      'white-space': 'nowrap',
                                    }}
                                    title={member.bio}
                                  >
                                    {member.bio}
                                  </div>
                                </Show>
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: '4px' }}>
                              <button
                                type="button"
                                class="win98-btn win98-btn-primary"
                                onClick={() => {
                                  void addFriendByInviteOrHandle(
                                    member.handle,
                                    member.displayName,
                                  ).then((res) => {
                                    if (res.ok) {
                                      const st =
                                        res.friend?.status ?? getFriendshipStatus(member.handle);
                                      setFriendBanner({
                                        kind: 'ok',
                                        text:
                                          st === 'accepted'
                                            ? `✓ Added @${member.handle} — messaging and calls unlocked!`
                                            : `✓ Request Sent to @${member.handle}. Messaging and calls unlock once accepted.`,
                                      });
                                    } else {
                                      setFriendBanner({
                                        kind: 'err',
                                        text:
                                          res.error ??
                                          `Could not send friend request to @${member.handle}.`,
                                      });
                                    }
                                  });
                                }}
                              >
                                <Nt98Icon name="user-plus" /> <span>+ Send Request</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </div>
            }
          >
            {(thread) => {
              const isThisDmInCall = () => connectedVoiceRoomId() === thread().id;
              const peerAccepted = () => isFriendAccepted(thread().peerHandle);
              const peerFriendship = () => getFriendshipStatus(thread().peerHandle);
              return (
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1 1 0',
                    width: '100%',
                    height: '100%',
                    'min-width': 0,
                    'min-height': 0,
                    gap: '2px',
                    overflow: 'hidden',
                  }}
                >
                  {/* DM Workspace Header — Redundant [In Call] [Video] [End] removed while in call (hardware & End live in bottom-left dock) */}
                  <div class="nt98-chan-header win98-outset-thin">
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
                      <Show
                        when={activeDmFriend()?.statusText || activeDmFriend()?.bio}
                      >
                        <span
                          class="nt98-chan-topic"
                          title={
                            [activeDmFriend()?.statusText, activeDmFriend()?.bio]
                              .filter(Boolean)
                              .join(' — ')
                          }
                        >
                          {activeDmFriend()?.statusText}
                          {activeDmFriend()?.statusText && activeDmFriend()?.bio ? ' · ' : ''}
                          {activeDmFriend()?.bio}
                        </span>
                      </Show>
                    </div>

                    <div class="nt98-chan-header-actions nt98-toolbar-row">
                      <NotificationMuteButton
                        scope="peer"
                        targetId={thread().peerHandle}
                        targetLabel={`@${thread().peerHandle}`}
                        compact
                      />

                      <Show when={!isThisDmInCall() && peerAccepted()}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-primary"
                          onClick={() => void callFriend(thread().peerHandle, false)}
                          data-tip-title={`Voice Call @${thread().peerHandle}`}
                          data-tip="Start an end-to-end encrypted 1-on-1 voice call."
                        >
                          <Nt98Icon name="phone" /> <span>Call</span>
                        </button>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() => void callFriend(thread().peerHandle, true)}
                          data-tip-title={`Video Call @${thread().peerHandle}`}
                          data-tip="Start an end-to-end encrypted 1-on-1 video call with webcam active."
                        >
                          <Nt98Icon name="video" /> <span>Video</span>
                        </button>
                      </Show>

                      <button
                        type="button"
                        class="win98-btn nt98-tile-btn"
                        aria-label="Swap DM Chat and Voice/Video Up or Down"
                        onClick={() => swapPart2VerticalOrder()}
                        data-tip-title="Swap Chat & Voice/Video (Up / Down)"
                        data-tip="Swap the vertical order of DM Chat and Voice/Video."
                      >
                        <Nt98Icon name={dock() === 'top' ? 'chevron-down' : 'chevron-up'} size={10} />{' '}
                        <span class="nt98-btn-label-full">Swap 2A/2B</span>
                      </button>

                      <button
                        type="button"
                        class="win98-btn nt98-tile-btn"
                        aria-label="Pop Out DM Window"
                        onClick={() =>
                          void popOutPanelToOsWindow(
                            'chat',
                            thread().id,
                            `AGORA98 @${thread().peerHandle}`,
                          )
                        }
                        data-tip-title="Pop Out DM Chat"
                        data-tip="Detach this private conversation into its own always-on-top OS window."
                      >
                        <Nt98Icon name="popout" /> <span class="nt98-btn-label-full">Chat</span>
                      </button>
                      <button
                        type="button"
                        class="win98-btn nt98-tile-btn"
                        aria-label="Pop Out DM and Call Stage Together"
                        onClick={() =>
                          void popOutPanelToOsWindow(
                            'part2',
                            thread().id,
                            `AGORA98 @${thread().peerHandle} + Call`,
                          )
                        }
                        data-tip-title="Pop Out DM + Voice/Video"
                        data-tip="Detach both DM Chat and Voice/Video together into one OS window."
                      >
                        <Nt98Icon name="popout" /> <span class="nt98-btn-label-full">All</span>
                      </button>
                    </div>
                  </div>

                  {/* Friendship Acceptance Gate Banner when peer is not yet an accepted friend */}
                  <Show when={!peerAccepted()}>
                    <div
                      class="win98-outset-thin"
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        'flex-wrap': 'wrap',
                        gap: '8px',
                        padding: '6px 10px',
                        'background-color': 'var(--nt98-status-warn-bg)',
                        'border-color': 'var(--nt98-status-warn-dim)',
                        'font-size': '11px',
                        color: 'var(--nt98-ui-text-bright)',
                        'flex-shrink': 0,
                      }}
                    >
                      <span>
                        {peerFriendship() === 'pending_incoming'
                          ? `@${thread().peerHandle} sent you a friend request. Accept to enable messaging, file sharing, and calls.`
                          : peerFriendship() === 'pending_outgoing'
                            ? `Friend request sent to @${thread().peerHandle}. Waiting for them to accept before messaging or calling.`
                            : `You must be accepted friends with @${thread().peerHandle} before sending direct messages or calling.`}
                      </span>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <Show when={peerFriendship() === 'pending_incoming'}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-primary"
                            onClick={() => void acceptFriendRequest(thread().peerHandle)}
                          >
                            <Nt98Icon name="check" /> <span>Accept Request</span>
                          </button>
                          <button
                            type="button"
                            class="win98-btn win98-btn-danger"
                            onClick={() => void declineFriendRequest(thread().peerHandle)}
                          >
                            <Nt98Icon name="x" /> <span>Decline</span>
                          </button>
                        </Show>
                        <Show when={peerFriendship() === 'pending_outgoing'}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-primary"
                            onClick={() => {
                              setDmFriendNotice(null);
                              void addFriendByInviteOrHandle(thread().peerHandle).then((res) => {
                                if (res.ok) {
                                  const st =
                                    res.friend?.status ?? getFriendshipStatus(thread().peerHandle);
                                  setDmFriendNotice({
                                    kind: 'ok',
                                    text:
                                      st === 'accepted'
                                        ? `✓ Added @${thread().peerHandle}!`
                                        : `✓ Request Sent again to @${thread().peerHandle}.`,
                                  });
                                } else {
                                  setDmFriendNotice({
                                    kind: 'err',
                                    text:
                                      res.error ??
                                      `Could not resend friend request to @${thread().peerHandle}.`,
                                  });
                                }
                              });
                            }}
                          >
                            <Nt98Icon name="rotate" /> <span>Resend</span>
                          </button>
                          <button
                            type="button"
                            class="win98-btn win98-btn-danger"
                            onClick={() => {
                              setDmFriendNotice(null);
                              void declineFriendRequest(thread().peerHandle);
                            }}
                          >
                            <Nt98Icon name="x" /> <span>Cancel</span>
                          </button>
                        </Show>
                        <Show when={peerFriendship() === 'none'}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-primary"
                            onClick={() => {
                              setDmFriendNotice(null);
                              void addFriendByInviteOrHandle(thread().peerHandle).then((res) => {
                                if (res.ok) {
                                  const st =
                                    res.friend?.status ?? getFriendshipStatus(thread().peerHandle);
                                  setDmFriendNotice({
                                    kind: 'ok',
                                    text:
                                      st === 'accepted'
                                        ? `✓ Added @${thread().peerHandle}!`
                                        : `✓ Request Sent to @${thread().peerHandle}.`,
                                  });
                                } else {
                                  setDmFriendNotice({
                                    kind: 'err',
                                    text:
                                      res.error ??
                                      `Could not send friend request to @${thread().peerHandle}.`,
                                  });
                                }
                              });
                            }}
                          >
                            <Nt98Icon name="user-plus" /> <span>+ Send Friend Request</span>
                          </button>
                        </Show>
                      </div>
                      <Show when={dmFriendNotice()}>
                        {(notice) => (
                          <div
                            role="status"
                            style={{
                              width: '100%',
                              'font-size': '10px',
                              color:
                                notice().kind === 'err'
                                  ? 'var(--nt98-status-danger, #ff7a7a)'
                                  : 'var(--nt98-status-accent, #2bd968)',
                            }}
                          >
                            {notice().text}
                          </div>
                        )}
                      </Show>
                    </div>
                  </Show>

                  {/* Embedded E2EE Chat Console */}
                  <div
                    style={{
                      flex: '1 1 0',
                      width: '100%',
                      'min-width': 0,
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
                          <strong>
                            <Nt98Icon name="popout" /> Private DM is popped out in an OS window
                          </strong>
                          <span>
                            Messages, live typing previews, and read receipts are active in your
                            detached DM window.
                          </span>
                          <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              class="win98-btn"
                              onClick={() => {
                                const w = poppedOutWindows().find(
                                  (win) => win.kind === 'chat' && win.targetId === thread().id,
                                );
                                void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                              }}
                              data-tip-title="Restore Popout HUD Clicks"
                              data-tip="Re-enable mouse clicks if Ghost Click-Through was turned on in the popped-out DM window."
                            >
                              <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                            </button>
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
                              <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                            </button>
                          </div>
                        </div>
                      }
                    >
                      <ConsoleViewport hideHeader />
                    </Show>
                  </div>
                </div>
              );
            }}
          </Show>
        </section>
      </div>
  );

  const renderHomePart3 = () => (
      <Show when={isDmConversationActive() ? activeDmThread() : null}>
        {(thread) => (
          <Show
            when={showRightPanel()}
            fallback={
              <button
                type="button"
                class="win98-btn nt98-dock-expander is-right"
                data-workspace-part="part3"
                aria-label="Show Right Panel"
                onClick={() => updateLayoutConfig({ rightPanelOpen: true })}
                data-tip-title="Show Right Panel"
                data-tip="Open the Participants and P2P File Share panel."
              >
                <Nt98Icon name="chevron-left" size={11} />
              </button>
            }
          >
            <div
              class="nt98-dock-right"
              data-workspace-part="part3"
              style={{
                width: `${Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)}px`,
                'min-width': `${Math.min(184, bounds().rightMinW)}px`,
              }}
            >
              <RightDockPanel mode="dm" dmPeerHandle={thread().peerHandle} />
            </div>
          </Show>
        )}
      </Show>
  );

  const renderHomeColumn = (col: WorkspaceColumnId) => {
    if (col === 'part1') return renderHomePart1();
    if (col === 'part2') return renderHomePart2();
    return renderHomePart3();
  };

  return (
    <div class="nt98-home-hub" data-column-order={orderedCols().join(',')}>
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          const dmThread = activeDmThread();
          const dmAllowed = !isDmConversationActive() || Boolean(dmThread && isFriendAccepted(dmThread.peerHandle));
          if (f && dmAllowed) void seedRealLocalFile(f);
          e.currentTarget.value = '';
        }}
      />
      <For each={orderedCols()}>
        {(part, idx) => (
          <>
            <Show when={idx() === 1}>{renderHomeSeamSplitter(0)}</Show>
            <Show when={idx() === 2}>{renderHomeSeamSplitter(1)}</Show>
            {renderHomeColumn(part)}
          </>
        )}
      </For>
    </div>
  );
};
