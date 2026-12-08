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
  activeDmId,
  activeServer,
  availableCameras,
  availableMics,
  availableSpeakers,
  connectedVoiceRoomId,
  createTextChannel,
  createVoiceRoom,
  deleteOrLeaveServer,
  deleteTextChannel,
  deleteVoiceRoom,
  deviceState,
  dmThreads,
  hasAnyServer,
  liveVoiceStats,
  localCameraStream,
  localHandle,
  offlineServerMembers,
  onlineServerMembers,
  openGettingStartedModal,
  openOrCreateDm,
  openSettingsModal,
  refreshHardwareDevices,
  relayStatus,
  remoteVoicePeers,
  selectChannel,
  selectServer,
  servers,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleVoiceRoom,
  updateDeviceState,
  updateLayoutConfig,
  userProfile,
  voiceRoomOccupants,
} from '../state/consoleStore';

type DevicePopoverKind = 'mic' | 'speaker' | 'camera' | null;

function initialsOf(displayName: string, handle: string): string {
  const src = (displayName || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
}

export const ServerSidebar: Component = () => {
  const [openPopover, setOpenPopover] = createSignal<DevicePopoverKind>(null);
  let dockRef: HTMLDivElement | undefined;

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));

  // Channel / voice room CRUD + leave-server inline forms (two-step, no modal dialogs)
  const [createKind, setCreateKind] = createSignal<'text' | 'voice' | null>(null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [topicDraft, setTopicDraft] = createSignal('');
  const [confirmDeleteId, setConfirmDeleteId] = createSignal<string | null>(null);
  const [confirmLeave, setConfirmLeave] = createSignal(false);
  const [dmPickerOpen, setDmPickerOpen] = createSignal(false);

  const otherMembers = createMemo(() =>
    [...onlineServerMembers(), ...offlineServerMembers()].filter((m) => m.handle !== localHandle()),
  );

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

  const togglePopover = (kind: Exclude<DevicePopoverKind, null>) => {
    setOpenPopover((prev) => {
      const next = prev === kind ? null : kind;
      if (next !== null) {
        void refreshHardwareDevices(false);
      }
      return next;
    });
  };

  onMount(() => {
    const onDocClick = (e: MouseEvent) => {
      if (!openPopover()) return;
      const target = e.target as Node | null;
      if (dockRef && target && !dockRef.contains(target)) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openPopover()) {
        setOpenPopover(null);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    });
  });

  return (
    <aside class="nt98-sidebar win98-outset-thin" aria-label="Servers and Channels">
      {/* Servers List + Magnetic Drag Grip */}
      <div class="nt98-chan-header-tools" style={{ 'justify-content': 'space-between' }}>
        <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '4px', 'min-width': 0 }}>
          <span
            class="nt98-drag-handle"
            data-magnetic-tile="nav"
            data-magnetic-title="Servers & Channels"
            role="button"
            tabIndex={0}
            aria-label="Drag Servers panel to snap"
            data-tip-title="Magnetic Tile Grip"
            data-tip="Drag (24px+) to snap the Servers sidebar to another magnetic dock zone."
          >
            ⠿
          </span>
          <div class="nt98-sidebar-section-label">Servers</div>
        </div>
        <button
          type="button"
          class="win98-btn nt98-chan-add-btn"
          onClick={() => updateLayoutConfig({ leftSidebarCollapsed: true })}
          data-tip-title="Collapse Sidebar"
          data-tip="Hide this left panel to give chat and video more room. Reopen it from the View menu or the » tab."
        >
          «
        </button>
      </div>
      <div class="nt98-server-list">
        <For each={servers()}>
          {(srv) => (
            <button
              type="button"
              class={`win98-btn nt98-server-tab ${
                activeServer().id === srv.id ? 'is-selected is-active' : ''
              }`}
              onClick={() => selectServer(srv.id)}
              data-tip-title={srv.name}
              data-tip="Switch to this encrypted server's text channels and voice rooms."
            >
              {srv.shortTag}
            </button>
          )}
        </For>
      </div>

      {/* Prominent Create & Join Server Buttons (container-query responsive, never clips mid-word!) */}
      <div class="nt98-server-actions-row nt98-toolbar-row">
        <button
          type="button"
          class="win98-btn win98-btn-primary"
          onClick={() => openGettingStartedModal('create')}
          data-tip-title="Create Server"
          data-tip="Create a new private encrypted server with #general and Voice Lounge in 1 click."
        >
          <span class="nt98-btn-label-full">+ Create Server</span>
          <span class="nt98-btn-label-short">+ Create</span>
        </button>
        <button
          type="button"
          class="win98-btn"
          onClick={() => openGettingStartedModal('join')}
          data-tip-title="Join Server"
          data-tip="Paste a friend's agora98:// invite link to join their server."
        >
          <span class="nt98-btn-label-full">→ Join Server</span>
          <span class="nt98-btn-label-short">→ Join</span>
        </button>
      </div>

      <Show when={hasAnyServer()}>
        {/* Active Server Summary */}
        <div class="nt98-server-header-card win98-inset">
          <div
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              gap: '6px',
            }}
          >
            <strong
              style={{
                color: 'var(--nt98-ui-text-bright)',
                'font-size': '0.78rem',
                overflow: 'hidden',
                'text-overflow': 'ellipsis',
                'white-space': 'nowrap',
              }}
            >
              {activeServer().name}
            </strong>
            <span
              class={`nt98-dot ${relayStatus().mode === 'LIVE' ? 'is-online' : 'is-warn'}`}
              data-tip-title={relayStatus().mode === 'LIVE' ? 'Cloud Relay Connected' : 'Local Mode'}
              data-tip={
                relayStatus().mode === 'LIVE'
                  ? 'Connected to the zero-plaintext relay for live encrypted messaging.'
                  : 'Currently offline. Open Getting Started or Network Settings to reconnect.'
              }
            />
          </div>
          <div
            style={{
              color: 'var(--nt98-ui-muted)',
              'font-size': '0.66rem',
              'margin-top': '2px',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
              'white-space': 'nowrap',
            }}
          >
            E2EE · {activeServer().textChannels.length} ch · {onlineServerMembers().length} online
          </div>
          <div class="nt98-chan-leave-row">
            <Show
              when={confirmLeave()}
              fallback={
                <button
                  type="button"
                  class="win98-btn"
                  style={{ padding: '1px 6px', 'font-size': '0.66rem' }}
                  onClick={() => setConfirmLeave(true)}
                  data-tip-title="Leave or Delete Server"
                  data-tip="Remove this server from this device and erase its local encryption key and chat history. You can rejoin later with an invite link."
                >
                  <span class="nt98-btn-label-full">[Leave Server]</span>
                  <span class="nt98-btn-label-short">[Leave]</span>
                </button>
              }
            >
              <button
                type="button"
                class="win98-btn win98-btn-danger"
                style={{ padding: '1px 6px', 'font-size': '0.66rem' }}
                onClick={() => {
                  setConfirmLeave(false);
                  deleteOrLeaveServer(activeServer().id);
                }}
                data-tip-title="Confirm Leave"
                data-tip="Permanently remove this server's key and history from this device."
              >
                [Confirm Leave]
              </button>
              <button
                type="button"
                class="win98-btn"
                style={{ padding: '1px 6px', 'font-size': '0.66rem' }}
                onClick={() => setConfirmLeave(false)}
                data-tip-title="Cancel"
                data-tip="Keep this server."
              >
                [Cancel]
              </button>
            </Show>
          </div>
        </div>

        {/* Channels, Voice Rooms & Direct Messages Tree */}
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
                  onClick={() => openCreate('text')}
                  data-tip-title="Create Text Channel"
                  data-tip="Add a new #channel to this server. Everyone in the server gets it instantly."
                >
                  [+]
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
                    [Create]
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => setCreateKind(null)}
                    data-tip-title="Cancel"
                    data-tip="Close this form without creating a channel."
                  >
                    [Cancel]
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
                      !activeDmId() && activeChannel().id === ch.id ? 'is-selected' : ''
                    }`}
                    onClick={() => selectChannel(ch.id)}
                    data-tip-title={`#${ch.name}`}
                    data-tip={ch.topic}
                  >
                    <span class="nt98-ellipsis"># {ch.name}</span>
                  </button>
                  <Show when={idx() > 0}>
                    <Show
                      when={confirmDeleteId() === ch.id}
                      fallback={
                        <button
                          type="button"
                          class="win98-btn nt98-chan-del-btn"
                          onClick={() => setConfirmDeleteId(ch.id)}
                          data-tip-title={`Delete #${ch.name}`}
                          data-tip="Delete this channel for everyone in the server (its history is erased)."
                        >
                          ×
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

          {/* 🔊 VOICE ROOMS */}
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span>🔊 VOICE ROOMS</span>
              <span class="nt98-chan-header-tools">
                <span>{activeServer().voiceRooms.length}</span>
                <button
                  type="button"
                  class={`win98-btn nt98-chan-add-btn ${createKind() === 'voice' ? 'is-active' : ''}`}
                  onClick={() => openCreate('voice')}
                  data-tip-title="Create Voice Room"
                  data-tip="Add a new voice room to this server. Everyone in the server gets it instantly."
                >
                  [+]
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
                    [Create]
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => setCreateKind(null)}
                    data-tip-title="Cancel"
                    data-tip="Close this form without creating a room."
                  >
                    [Cancel]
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
                        onClick={() => void toggleVoiceRoom(room.id)}
                        data-tip-title={room.name}
                        data-tip={
                          isConnected()
                            ? 'Click to disconnect from this encrypted voice room.'
                            : 'Click to join encrypted 48 kHz voice chat in this room.'
                        }
                      >
                        <span class="nt98-ellipsis">🔊 {room.name}</span>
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
                      <Show when={idx() > 0}>
                        <Show
                          when={confirmDeleteId() === room.id}
                          fallback={
                            <button
                              type="button"
                              class="win98-btn nt98-chan-del-btn"
                              onClick={() => setConfirmDeleteId(room.id)}
                              data-tip-title={`Delete ${room.name}`}
                              data-tip="Delete this voice room for everyone in the server."
                            >
                              ×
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
                                  {m.cameraOn ? ' 📹' : ''}
                                  {m.screenOn ? ' 🖥' : ''}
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

          {/* ✉ DIRECT MESSAGES */}
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span>✉ DIRECT MESSAGES</span>
              <span class="nt98-chan-header-tools">
                <span>{dmThreads().length}</span>
                <button
                  type="button"
                  class={`win98-btn nt98-chan-add-btn ${dmPickerOpen() ? 'is-active' : ''}`}
                  onClick={() => setDmPickerOpen((v) => !v)}
                  data-tip-title="New Direct Message"
                  data-tip="Start a private end-to-end encrypted 1-on-1 chat (with its own P2P File Share)."
                >
                  <span class="nt98-btn-label-full">[+ New DM]</span>
                  <span class="nt98-btn-label-short">[+ DM]</span>
                </button>
              </span>
            </div>

            <Show when={dmPickerOpen()}>
              <div class="nt98-dm-picker win98-inset">
                <Show
                  when={otherMembers().length > 0}
                  fallback={
                    <div class="nt98-dm-picker-empty">
                      Nobody else is in this server yet. Share an invite, then message them here.
                    </div>
                  }
                >
                  <For each={otherMembers()}>
                    {(m) => (
                      <button
                        type="button"
                        class="nt98-dm-picker-row"
                        onClick={() => {
                          openOrCreateDm(m.handle, m.displayName);
                          setDmPickerOpen(false);
                        }}
                        data-tip-title={`Message @${m.handle}`}
                        data-tip="Open a private end-to-end encrypted direct message."
                      >
                        <span class={`nt98-dot ${m.online ? 'is-online' : ''}`} aria-hidden="true" />
                        <span>@{m.handle}</span>
                        <span class="nt98-dm-picker-sub">{m.online ? 'online' : 'offline'}</span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            </Show>

            <Show
              when={dmThreads().length > 0}
              fallback={
                <div class="nt98-dm-empty">
                  No direct messages yet. Click a member on the right, or [+ New DM].
                </div>
              }
            >
              <For each={dmThreads()}>
                {(th) => (
                  <button
                    type="button"
                    class={`nt98-channel-item nt98-dm-item ${activeDmId() === th.id ? 'is-selected' : ''}`}
                    onClick={() => openOrCreateDm(th.peerHandle, th.peerDisplayName)}
                    data-tip-title={`DM @${th.peerHandle}`}
                    data-tip="Private end-to-end encrypted conversation with its own P2P File Share."
                  >
                    <span class="nt98-ellipsis">
                      <span
                        class="nt98-rightdock-avatar"
                        style={{ 'background-color': th.peerColor, 'margin-right': '6px' }}
                        aria-hidden="true"
                      />
                      @{th.peerHandle}
                    </span>
                    <Show when={th.unreadCount > 0}>
                      <span class="nt98-dm-unread">{th.unreadCount}</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={!hasAnyServer()}>
        <div class="nt98-tree-box win98-inset nt98-sidebar-empty">
          <strong>No servers yet</strong>
          <span>
            Create your own private encrypted server, or join a friend&apos;s with an invite link.
            Nothing is pre-installed — you only ever see servers you created or joined.
          </span>
        </div>
      </Show>

      {/* Discord-Style Bottom User Profile & Quick Hardware Dock */}
      <div ref={dockRef} class="nt98-user-dock win98-inset">
        {/* Anchored Quick Device Popover (Mic / Speaker / Camera) */}
        <Show when={openPopover() !== null}>
          <div class="nt98-device-popover" role="dialog" aria-label="Quick Device Picker">
            <div class="nt98-device-popover-header">
              <span>
                {openPopover() === 'mic'
                  ? 'Select Microphone'
                  : openPopover() === 'speaker'
                    ? 'Select Speaker / Output'
                    : 'Select Camera'}
              </span>
              <button
                type="button"
                class="win98-btn"
                style={{ padding: '1px 5px', 'font-size': '0.66rem' }}
                onClick={() => {
                  setOpenPopover(null);
                  openSettingsModal('audio-video');
                }}
              >
                Test Audio/Video
              </button>
            </div>

            <Show when={openPopover() === 'mic'}>
              <For
                each={
                  availableMics().length > 0
                    ? availableMics()
                    : [{ deviceId: 'default', kind: 'audioinput' as const, label: 'System Default Microphone' }]
                }
              >
                {(mic) => (
                  <button
                    type="button"
                    class={`nt98-device-option ${
                      deviceState().micDeviceId === mic.deviceId ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      updateDeviceState({ micDeviceId: mic.deviceId });
                      setOpenPopover(null);
                    }}
                  >
                    <span class="nt98-ellipsis">{mic.label}</span>
                    <Show when={deviceState().micDeviceId === mic.deviceId}>
                      <span style={{ color: 'var(--nt98-status-accent)' }}>✓</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>

            <Show when={openPopover() === 'speaker'}>
              <For
                each={
                  availableSpeakers().length > 0
                    ? availableSpeakers()
                    : [{ deviceId: 'default', kind: 'audiooutput' as const, label: 'System Default Speakers' }]
                }
              >
                {(spk) => (
                  <button
                    type="button"
                    class={`nt98-device-option ${
                      deviceState().speakerDeviceId === spk.deviceId ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      updateDeviceState({ speakerDeviceId: spk.deviceId });
                      setOpenPopover(null);
                    }}
                  >
                    <span class="nt98-ellipsis">{spk.label}</span>
                    <Show when={deviceState().speakerDeviceId === spk.deviceId}>
                      <span style={{ color: 'var(--nt98-status-accent)' }}>✓</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>

            <Show when={openPopover() === 'camera'}>
              <For
                each={
                  availableCameras().length > 0
                    ? availableCameras()
                    : [{ deviceId: 'default', kind: 'videoinput' as const, label: 'System Default Camera' }]
                }
              >
                {(cam) => (
                  <button
                    type="button"
                    class={`nt98-device-option ${
                      deviceState().cameraDeviceId === cam.deviceId ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      updateDeviceState({ cameraDeviceId: cam.deviceId });
                      setOpenPopover(null);
                    }}
                  >
                    <span class="nt98-ellipsis">{cam.label}</span>
                    <Show when={deviceState().cameraDeviceId === cam.deviceId}>
                      <span style={{ color: 'var(--nt98-status-accent)' }}>✓</span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>

            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'margin-top': '4px',
                'padding-top': '4px',
                'border-top': '1px solid #262626',
              }}
            >
              <button
                type="button"
                class="win98-btn"
                style={{ 'font-size': '0.66rem', padding: '2px 6px' }}
                onClick={() => void refreshHardwareDevices(true)}
              >
                Grant Permission &amp; Refresh
              </button>
              <button
                type="button"
                class="win98-btn"
                style={{ 'font-size': '0.66rem', padding: '2px 6px' }}
                onClick={() => setOpenPopover(null)}
              >
                Close
              </button>
            </div>
          </div>
        </Show>

        {/* User Profile Summary Row */}
        <div
          class="nt98-user-dock-top"
          role="button"
          tabIndex={0}
          style={{ cursor: 'pointer' }}
          onClick={() => openSettingsModal('profile')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openSettingsModal('profile');
            }
          }}
          data-tip-title="Your Profile"
          data-tip="Click to edit your display name, @handle, status, avatar color, or back up your identity."
        >
          <div
            class="nt98-avatar-badge"
            style={{ 'background-color': userProfile().avatarColor || '#2bd968' }}
            aria-hidden="true"
          >
            {initialsOf(userProfile().displayName, localHandle())}
          </div>
          <div class="nt98-user-dock-meta">
            <span class="nt98-user-dock-name">{userProfile().displayName}</span>
            <span class="nt98-user-dock-handle">
              <span class="nt98-dot is-online" aria-hidden="true" />
              <span>
                @{localHandle()} · {userProfile().statusText || 'Online'}
              </span>
            </span>
          </div>
        </div>

        {/* Mic + ▾ | Speaker + ▾ | Camera + ▾ | ⚙ Settings */}
        <div class="nt98-user-dock-controls">
          <div class="nt98-split-btn">
            <button
              type="button"
              class={`win98-btn nt98-split-btn-main ${
                deviceState().micMuted ? 'win98-btn-danger is-active' : ''
              }`}
              onClick={toggleMicMute}
              aria-label={deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
              data-tip-title={deviceState().micMuted ? 'Microphone Muted' : 'Microphone Active'}
              data-tip="Click to mute or unmute your microphone."
            >
              {deviceState().micMuted ? 'Mic✕' : 'Mic'}
            </button>
            <button
              type="button"
              class={`win98-btn nt98-split-btn-caret ${openPopover() === 'mic' ? 'is-active' : ''}`}
              onClick={() => togglePopover('mic')}
              aria-label="Choose Microphone Device"
              data-tip-title="Choose Microphone"
              data-tip="Quickly switch between your connected microphones."
            >
              ▾
            </button>
          </div>

          <div class="nt98-split-btn">
            <button
              type="button"
              class={`win98-btn nt98-split-btn-main ${
                deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''
              }`}
              onClick={toggleSpeakerDeafen}
              aria-label={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
              data-tip-title={deviceState().speakerDeafened ? 'Audio Deafened' : 'Speakers Active'}
              data-tip="Click to silence or restore all incoming voice audio."
            >
              {deviceState().speakerDeafened ? 'Spk✕' : 'Spk'}
            </button>
            <button
              type="button"
              class={`win98-btn nt98-split-btn-caret ${
                openPopover() === 'speaker' ? 'is-active' : ''
              }`}
              onClick={() => togglePopover('speaker')}
              aria-label="Choose Speaker Device"
              data-tip-title="Choose Speaker Output"
              data-tip="Quickly switch between your headphones and speakers."
            >
              ▾
            </button>
          </div>

          <div class="nt98-split-btn">
            <button
              type="button"
              class={`win98-btn nt98-split-btn-main ${
                localCameraStream() ? 'win98-btn-primary is-active' : ''
              }`}
              onClick={() => void toggleCameraActive()}
              aria-label={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
              data-tip-title={localCameraStream() ? 'Camera On' : 'Camera Off'}
              data-tip="Click to turn your webcam preview on or off."
            >
              {localCameraStream() ? 'Cam●' : 'Cam'}
            </button>
            <button
              type="button"
              class={`win98-btn nt98-split-btn-caret ${
                openPopover() === 'camera' ? 'is-active' : ''
              }`}
              onClick={() => togglePopover('camera')}
              aria-label="Choose Camera Device"
              data-tip-title="Choose Camera"
              data-tip="Quickly switch between your connected webcams."
            >
              ▾
            </button>
          </div>

          <button
            type="button"
            class="win98-btn"
            style={{ padding: '4px 7px' }}
            onClick={() => openSettingsModal('audio-video')}
            aria-label="Open Settings"
            data-tip-title="Settings"
            data-tip="Configure profile, microphone, speakers, camera, screen share, theme, UI scale, network, and updates."
          >
            ⚙
          </button>
        </div>
      </div>
    </aside>
  );
};
