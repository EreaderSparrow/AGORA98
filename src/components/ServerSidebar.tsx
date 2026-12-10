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
  activeChannel,
  activeServer,
  activeServerRelaySlotStatus,
  connectedVoiceRoomId,
  createTextChannel,
  createVoiceRoom,
  deleteOrLeaveServer,
  deleteTextChannel,
  deleteVoiceRoom,
  deviceState,
  dockBackOsWindow,
  hangUpCall,
  hasAnyServer,
  isChannelNotificationMuted,
  isPanelPoppedOut,
  layoutConfig,
  liveVoiceStats,
  localHandle,
  normalizeColumnOrder,
  onlineServerMembers,
  popOutPanelToOsWindow,
  poppedOutWindows,
  remoteVoicePeers,
  selectChannel,
  setHoverStatusHint,
  setRelayModalOpen,
  shiftWorkspaceColumn,
  socialRelaySlotStatus,
  toggleVoiceRoom,
  updateLayoutConfig,
  userProfile,
  voiceRoomOccupants,
} from '../state/consoleStore';
import { NotificationMuteButton } from './NotificationMuteMenu';
import { Nt98Icon } from './Nt98Icons';
import { UserProfileHardwareDock } from './UserProfileHardwareDock';

export const ServerSidebar: Component = () => {
  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));

  // Channel / voice room CRUD + leave-server inline forms (two-step, no modal dialogs)
  const [createKind, setCreateKind] = createSignal<'text' | 'voice' | null>(null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [topicDraft, setTopicDraft] = createSignal('');
  const [confirmDeleteId, setConfirmDeleteId] = createSignal<string | null>(null);
  const [confirmLeave, setConfirmLeave] = createSignal(false);

  const submitCreate = () => {
    const kind = createKind();
    const name = nameDraft().trim();
    if (!kind || !name) return;
    if (kind === 'text') void createTextChannel(name, topicDraft().trim());
    else void createVoiceRoom(name);
    setCreateKind(null);
    setNameDraft('');
    setTopicDraft('');
  };

  const openCreate = (kind: 'text' | 'voice') => {
    setConfirmDeleteId(null);
    setNameDraft('');
    setTopicDraft('');
    setCreateKind((cur) => (cur === kind ? null : kind));
  };

  const focusConnectedStage = (roomName: string) => {
    if (isPanelPoppedOut('stage', 'main')) {
      const w = poppedOutWindows().find((win) => win.kind === 'stage');
      if (w) void dockBackOsWindow(w.windowLabel);
    }
    const stageEl =
      typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.nt98-stage') : null;
    stageEl?.scrollIntoView?.({ block: 'nearest' });
    setHoverStatusHint(`Connected to ${roomName} — Media Stage focused.`);
  };

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (typeof document !== 'undefined' && document.querySelector('.nt98-modal-window')) {
        return;
      }
      if (createKind() !== null) {
        e.preventDefault();
        e.stopPropagation();
        setCreateKind(null);
        return;
      }
      if (confirmDeleteId() !== null) {
        e.preventDefault();
        e.stopPropagation();
        setConfirmDeleteId(null);
        return;
      }
      if (confirmLeave()) {
        e.preventDefault();
        e.stopPropagation();
        setConfirmLeave(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      document.removeEventListener('keydown', onKeyDown);
    });
  });

  return (
    <aside class="nt98-sidebar win98-outset-thin" aria-label="Server Channels and Rooms">
      <Show when={hasAnyServer()}>
        {/* Active Server Header Card (Server list & Create/Join live exclusively in the far-left GuildRail) */}
        <div class="nt98-server-header-card win98-inset">
          <div
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              gap: '5px',
            }}
          >
            <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '5px', 'min-width': 0, flex: '1 1 auto' }}>
              <strong
                style={{
                  color: 'var(--nt98-ui-text-bright)',
                  'font-size': '0.78rem',
                  overflow: 'hidden',
                  'text-overflow': 'ellipsis',
                  'white-space': 'nowrap',
                }}
                title={activeServer().name}
              >
                {activeServer().name}
              </strong>
            </div>

            <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '3px', 'flex-shrink': 0 }}>
              <span
                class={`nt98-dot ${activeServerRelaySlotStatus().mode === 'LIVE' ? 'is-online' : 'is-warn'}`}
                data-tip-title={
                  activeServerRelaySlotStatus().mode === 'LIVE'
                    ? 'Hosted Server Relay Connected'
                    : 'Hosted Server Relay Offline (Reconnecting)'
                }
                data-tip={
                  activeServerRelaySlotStatus().mode === 'LIVE'
                    ? `Server Relay LIVE: ${activeServerRelaySlotStatus().relayUrl} (Social Relay: ${socialRelaySlotStatus().mode}).`
                    : `Server Relay unreachable (${activeServerRelaySlotStatus().relayUrl}) — auto-reconnecting without spilling traffic to Social Relay.`
                }
              />
              <button
                type="button"
                class="win98-btn nt98-chan-add-btn"
                disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part1') <= 0}
                aria-label="Move Channels Column Left"
                onClick={() => shiftWorkspaceColumn('part1', -1)}
                data-tip-title="Move Column Left"
                data-tip="Swap this Channels & Controls column one slot to the left."
              >
                <Nt98Icon name="chevron-left" size={10} />
              </button>
              <button
                type="button"
                class="win98-btn nt98-chan-add-btn"
                disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part1') >= 2}
                aria-label="Move Channels Column Right"
                onClick={() => shiftWorkspaceColumn('part1', 1)}
                data-tip-title="Move Column Right"
                data-tip="Swap this Channels & Controls column one slot to the right."
              >
                <Nt98Icon name="chevron-right" size={10} />
              </button>
              <button
                type="button"
                class="win98-btn nt98-chan-add-btn"
                aria-label="Pop Out Channels and Controls Window"
                onClick={() =>
                  void popOutPanelToOsWindow(
                    'part1',
                    'main',
                    `AGORA98 ${activeServer().name || 'Channels & Controls'}`,
                  )
                }
                data-tip-title="Pop Out Channels & Controls"
                data-tip="Detach this entire Channels, Voice Rooms & Hardware Dock column into its own freely movable OS window with Pin On Top and Ghost Bar."
              >
                <Nt98Icon name="popout" size={11} />
              </button>
              <button
                type="button"
                class="win98-btn nt98-chan-add-btn"
                aria-label="Collapse Server Sidebar"
                onClick={() => updateLayoutConfig({ leftSidebarCollapsed: true })}
                data-tip-title="Collapse Sidebar"
                data-tip="Hide this channels panel to give chat and video more room. Reopen it from the View menu or expander tab."
              >
                <Nt98Icon name="x" size={10} />
              </button>
            </div>
          </div>
          <div
            style={{
              color: 'var(--nt98-ui-muted)',
              'font-size': '0.66rem',
              'margin-top': '3px',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
            title={activeServerRelaySlotStatus().relayUrl}
          >
            {activeServerRelaySlotStatus().mode === 'LIVE'
              ? activeServerRelaySlotStatus().role === 'server'
                ? 'HOST LIVE'
                : 'RELAY LIVE'
              : 'HOST OFFLINE'}{' '}
            · {activeServer().textChannels.length} ch · {onlineServerMembers().length} online
          </div>
          <div class="nt98-chan-leave-row" style={{ 'align-items': 'center' }}>
            <button
              type="button"
              class="win98-btn win98-btn-primary"
              style={{ '--nt98-btn-py': '1px', '--nt98-btn-px': '6px', 'font-size': '0.66rem' }}
              onClick={() => setRelayModalOpen(true)}
              data-tip-title="Invite Friends to This Server"
              data-tip="Copy this server's encrypted agora98:// invite link so friends can join."
            >
              <span class="nt98-btn-label-full">+ Invite</span>
              <span class="nt98-btn-label-short">+ Inv</span>
            </button>

            <NotificationMuteButton
              scope="server"
              targetId={activeServer().id}
              targetLabel={activeServer().name}
              compact
              align="left"
            />

            <Show
              when={confirmLeave()}
              fallback={
                <button
                  type="button"
                  class="win98-btn"
                  style={{ '--nt98-btn-py': '1px', '--nt98-btn-px': '6px', 'font-size': '0.66rem' }}
                  onClick={() => setConfirmLeave(true)}
                  data-tip-title="Leave or Delete Server"
                  data-tip="Remove this server from this device and erase its local encryption key and chat history. You can rejoin later with an invite link."
                >
                  <span class="nt98-btn-label-full">Leave Server</span>
                  <span class="nt98-btn-label-short">Leave</span>
                </button>
              }
            >
              <button
                type="button"
                class="win98-btn win98-btn-danger"
                style={{ '--nt98-btn-py': '1px', '--nt98-btn-px': '6px', 'font-size': '0.66rem' }}
                onClick={() => {
                  setConfirmLeave(false);
                  deleteOrLeaveServer(activeServer().id);
                }}
                data-tip-title="Confirm Leave"
                data-tip="Permanently remove this server's key and history from this device."
              >
                Confirm Leave
              </button>
              <button
                type="button"
                class="win98-btn"
                style={{ '--nt98-btn-py': '1px', '--nt98-btn-px': '6px', 'font-size': '0.66rem' }}
                onClick={() => setConfirmLeave(false)}
                data-tip-title="Cancel"
                data-tip="Keep this server."
              >
                Cancel
              </button>
            </Show>
          </div>
        </div>

        {/* Server Channels & Voice Rooms Tree (Direct Messages live in [98] Home Hub) */}
        <div class="nt98-tree-box win98-inset">
          {/* # TEXT CHANNELS */}
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span># TEXT CHANNELS</span>
              <span class="nt98-chan-header-tools">
                <span>{activeServer().textChannels.length}</span>
                <button
                  type="button"
                  class={`win98-btn nt98-chan-add-btn ${createKind() === 'text' ? 'is-active' : ''}`}
                  aria-label="Create Text Channel"
                  onClick={() => openCreate('text')}
                  data-tip-title="Create Text Channel"
                  data-tip="Add a new #channel to this server. Everyone in the server gets it instantly."
                >
                  <Nt98Icon name="plus" size={11} />
                </button>
              </span>
            </div>

            <Show when={createKind() === 'text'}>
              <div class="nt98-chan-create-form win98-inset">
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  value={nameDraft()}
                  placeholder="channel-name"
                  aria-label="New channel name"
                  onInput={(e) => setNameDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submitCreate();
                    }
                  }}
                />
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  value={topicDraft()}
                  placeholder="topic (optional)"
                  aria-label="New channel topic"
                  onInput={(e) => setTopicDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submitCreate();
                    }
                  }}
                />
                <div class="nt98-chan-create-actions">
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary"
                    onClick={submitCreate}
                    data-tip-title="Create Channel"
                    data-tip="Create this text channel for everyone in the server."
                  >
                    Create
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => setCreateKind(null)}
                    data-tip-title="Cancel"
                    data-tip="Close this form without creating a channel."
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </Show>

            <For each={activeServer().textChannels}>
              {(ch, idx) => (
                <div class="nt98-chan-row">
                  <button
                    type="button"
                    class={`nt98-channel-item ${
                      activeChannel().id === ch.id ? 'is-selected' : ''
                    }`}
                    onClick={() => selectChannel(ch.id)}
                    data-tip-title={`#${ch.name}`}
                    data-tip={ch.topic}
                  >
                    <span class="nt98-ellipsis"># {ch.name}</span>
                    <Show when={isChannelNotificationMuted(ch.id)}>
                      <span
                        style={{ color: 'var(--nt98-status-warn)', 'font-size': '10px' }}
                        title="Channel notifications muted"
                      >
                        <Nt98Icon name="bell-off" />
                      </span>
                    </Show>
                  </button>
                  <NotificationMuteButton
                    scope="channel"
                    targetId={ch.id}
                    targetLabel={`#${ch.name}`}
                    compact
                  />
                  <Show when={idx() > 0}>
                    <Show
                      when={confirmDeleteId() === ch.id}
                      fallback={
                        <button
                          type="button"
                          class="win98-btn nt98-chan-del-btn"
                          aria-label={`Delete #${ch.name}`}
                          onClick={() => setConfirmDeleteId(ch.id)}
                          data-tip-title={`Delete #${ch.name}`}
                          data-tip="Delete this channel for everyone in the server (its history is erased)."
                        >
                          <Nt98Icon name="x" size={10} />
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="win98-btn win98-btn-danger nt98-chan-del-btn"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          void deleteTextChannel(ch.id);
                        }}
                        data-tip-title="Confirm Delete"
                        data-tip="Click again to permanently delete this channel for everyone."
                      >
                        Del?
                      </button>
                    </Show>
                  </Show>
                </div>
              )}
            </For>
          </div>

          {/* VOICE ROOMS */}
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span>
                <Nt98Icon name="speaker" /> VOICE ROOMS
              </span>
              <span class="nt98-chan-header-tools">
                <span>{activeServer().voiceRooms.length}</span>
                <button
                  type="button"
                  class={`win98-btn nt98-chan-add-btn ${createKind() === 'voice' ? 'is-active' : ''}`}
                  aria-label="Create Voice Room"
                  onClick={() => openCreate('voice')}
                  data-tip-title="Create Voice Room"
                  data-tip="Add a new voice room to this server. Everyone in the server gets it instantly."
                >
                  <Nt98Icon name="plus" size={11} />
                </button>
              </span>
            </div>

            <Show when={createKind() === 'voice'}>
              <div class="nt98-chan-create-form win98-inset">
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  value={nameDraft()}
                  placeholder="Room name"
                  aria-label="New voice room name"
                  onInput={(e) => setNameDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submitCreate();
                    }
                  }}
                />
                <div class="nt98-chan-create-actions">
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary"
                    onClick={submitCreate}
                    data-tip-title="Create Voice Room"
                    data-tip="Create this voice room for everyone in the server."
                  >
                    Create
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => setCreateKind(null)}
                    data-tip-title="Cancel"
                    data-tip="Close this form without creating a room."
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </Show>

            <For each={activeServer().voiceRooms}>
              {(room, idx) => {
                const isConnected = () => connectedVoiceRoomId() === room.id;
                const occupants = () => voiceRoomOccupants(room.id);
                return (
                  <div>
                    <div class="nt98-chan-row">
                      <button
                        type="button"
                        class={`nt98-channel-item nt98-voice-item ${
                          isConnected() ? 'is-connected' : ''
                        }`}
                        onClick={() => {
                          if (isConnected()) {
                            focusConnectedStage(room.name);
                          } else {
                            void toggleVoiceRoom(room.id);
                          }
                        }}
                        data-tip-title={room.name}
                        data-tip={
                          isConnected()
                            ? 'Connected — click to focus the Media Stage (use Disconnect to leave).'
                            : 'Click to join encrypted 48 kHz voice chat in this room.'
                        }
                      >
                        <span class="nt98-ellipsis">
                          <Nt98Icon name="speaker" /> {room.name}
                        </span>
                        <span
                          style={{
                            'font-size': '0.66rem',
                            'flex-shrink': 0,
                            color: isConnected()
                              ? 'var(--nt98-status-accent)'
                              : 'var(--nt98-ui-muted)',
                          }}
                        >
                          {isConnected()
                            ? 'LIVE'
                            : occupants().length > 0
                              ? `${occupants().length}`
                              : 'Join'}
                        </span>
                      </button>

                      <Show when={isConnected()}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-danger"
                          style={{
                            '--nt98-btn-py': '0px',
                            '--nt98-btn-px': '5px',
                            'font-size': '0.62rem',
                            'margin-bottom': '2px',
                            'flex-shrink': 0,
                          }}
                          onClick={() => hangUpCall()}
                          aria-label={`Disconnect from ${room.name}`}
                          data-tip-title={`Disconnect from ${room.name}`}
                          data-tip="Leave this encrypted voice room."
                        >
                          <Nt98Icon name="phone-off" />{' '}
                          <span class="nt98-btn-label-full">Disconnect</span>
                        </button>
                      </Show>

                      <Show when={idx() > 0 && !isConnected()}>
                        <Show
                          when={confirmDeleteId() === room.id}
                          fallback={
                            <button
                              type="button"
                              class="win98-btn nt98-chan-del-btn"
                              aria-label={`Delete ${room.name}`}
                              onClick={() => setConfirmDeleteId(room.id)}
                              data-tip-title={`Delete ${room.name}`}
                              data-tip="Delete this voice room for everyone in the server."
                            >
                              <Nt98Icon name="x" size={10} />
                            </button>
                          }
                        >
                          <button
                            type="button"
                            class="win98-btn win98-btn-danger nt98-chan-del-btn"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              void deleteVoiceRoom(room.id);
                            }}
                            data-tip-title="Confirm Delete"
                            data-tip="Click again to permanently delete this voice room for everyone."
                          >
                            Del?
                          </button>
                        </Show>
                      </Show>
                    </div>

                    <Show when={occupants().length > 0 || (isConnected() && remoteVoiceList().length > 0)}>
                      <div class="nt98-voice-occupants">
                        <For each={occupants()}>
                          {(m) => {
                            const isSelf = () => m.handle === localHandle();
                            const speaking = () =>
                              isSelf()
                                ? liveVoiceStats().gateOpen && !deviceState().micMuted
                                : m.speaking ||
                                  remoteVoiceList().some((p) => p.handle === m.handle && p.rms > 0.02);
                            return (
                              <div class={`nt98-voice-peer ${speaking() ? 'is-speaking' : ''}`}>
                                <span class="nt98-ellipsis">
                                  <span
                                    class={`nt98-dot ${m.micMuted ? 'is-danger' : 'is-online'}`}
                                    style={{ 'margin-right': '5px' }}
                                  />
                                  {isSelf() ? userProfile().displayName : `@${m.handle}`}
                                </span>
                                <span style={{ 'font-size': '0.66rem', color: 'var(--nt98-ui-muted)', 'flex-shrink': 0 }}>
                                  {m.micMuted
                                    ? 'Muted'
                                    : m.speakerDeafened
                                      ? 'Deaf'
                                      : speaking()
                                        ? 'Speaking'
                                        : 'Ready'}
                                  <Show when={m.cameraOn}>
                                    {' '}
                                    <Nt98Icon name="video" label="Camera on" />
                                  </Show>
                                  <Show when={m.screenOn}>
                                    {' '}
                                    <Nt98Icon name="monitor" label="Sharing screen" />
                                  </Show>
                                </span>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      {/* Unified User Profile, Presence Status & Quick Hardware Dock */}
      <UserProfileHardwareDock />
    </aside>
  );
};
