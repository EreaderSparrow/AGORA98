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
  availableCameras,
  availableMics,
  availableSpeakers,
  connectedVoiceRoomId,
  deviceState,
  liveVoiceStats,
  localCameraStream,
  localHandle,
  openGettingStartedModal,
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
  userProfile,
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
      {/* Servers List */}
      <div class="nt98-sidebar-section-label">Servers</div>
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

      {/* Prominent Create & Join Server Buttons */}
      <div class="nt98-server-actions-row">
        <button
          type="button"
          class="win98-btn win98-btn-primary"
          onClick={() => openGettingStartedModal('create')}
          data-tip-title="Create Server"
          data-tip="Create a new private encrypted server with #general and Voice Lounge in 1 click."
        >
          + Create Server
        </button>
        <button
          type="button"
          class="win98-btn"
          onClick={() => openGettingStartedModal('join')}
          data-tip-title="Join Server"
          data-tip="Paste a friend's agora98:// invite link to join their server."
        >
          → Join Server
        </button>
      </div>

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
          <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '12px' }}>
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
            'font-size': '10px',
            'margin-top': '2px',
            overflow: 'hidden',
            'text-overflow': 'ellipsis',
            'white-space': 'nowrap',
          }}
        >
          End-to-End Encrypted · {activeServer().textChannels.length} channels
        </div>
      </div>

      {/* Channels & Voice Rooms Tree */}
      <div class="nt98-tree-box win98-inset">
        {/* # TEXT CHANNELS */}
        <div class="nt98-tree-section">
          <div class="nt98-tree-header">
            <span># TEXT CHANNELS</span>
            <span>{activeServer().textChannels.length}</span>
          </div>
          <For each={activeServer().textChannels}>
            {(ch) => (
              <button
                type="button"
                class={`nt98-channel-item ${activeChannel().id === ch.id ? 'is-selected' : ''}`}
                onClick={() => selectChannel(ch.id)}
                data-tip-title={`#${ch.name}`}
                data-tip={ch.topic}
              >
                <span># {ch.name}</span>
              </button>
            )}
          </For>
        </div>

        {/* 🔊 VOICE ROOMS */}
        <Show when={activeServer().voiceRooms.length > 0}>
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span>🔊 VOICE ROOMS</span>
              <span>{activeServer().voiceRooms.length}</span>
            </div>
            <For each={activeServer().voiceRooms}>
              {(room) => {
                const isConnected = () => connectedVoiceRoomId() === room.id;
                return (
                  <div>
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
                      <span>🔊 {room.name}</span>
                      <span
                        style={{
                          'font-size': '10px',
                          color: isConnected()
                            ? 'var(--nt98-status-accent)'
                            : 'var(--nt98-ui-muted)',
                        }}
                      >
                        {isConnected() ? 'LIVE' : 'Join'}
                      </span>
                    </button>

                    <Show when={isConnected() || remoteVoiceList().length > 0}>
                      <div class="nt98-voice-occupants">
                        <Show when={isConnected()}>
                          <div
                            class={`nt98-voice-peer ${
                              liveVoiceStats().gateOpen && !deviceState().micMuted
                                ? 'is-speaking'
                                : ''
                            }`}
                          >
                            <span>
                              <span
                                class={`nt98-dot ${
                                  deviceState().micMuted ? 'is-danger' : 'is-online'
                                }`}
                                style={{ 'margin-right': '5px' }}
                              />
                              {userProfile().displayName}
                            </span>
                            <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                              {deviceState().micMuted
                                ? 'Muted'
                                : deviceState().speakerDeafened
                                  ? 'Deaf'
                                  : liveVoiceStats().gateOpen
                                    ? 'Speaking'
                                    : 'Ready'}
                            </span>
                          </div>
                        </Show>
                        <For each={remoteVoiceList()}>
                          {(peer) => (
                            <div
                              class={`nt98-voice-peer ${peer.rms > 0.02 ? 'is-speaking' : ''}`}
                            >
                              <span>@{peer.handle}</span>
                              <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted)' }}>
                                {peer.rms > 0.02 ? 'Speaking' : 'Listening'}
                              </span>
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
        </Show>
      </div>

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
                style={{ padding: '1px 5px', 'font-size': '10px' }}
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
                    <span
                      style={{
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      {mic.label}
                    </span>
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
                    <span
                      style={{
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      {spk.label}
                    </span>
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
                    <span
                      style={{
                        overflow: 'hidden',
                        'text-overflow': 'ellipsis',
                        'white-space': 'nowrap',
                      }}
                    >
                      {cam.label}
                    </span>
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
                style={{ 'font-size': '10px', padding: '2px 6px' }}
                onClick={() => void refreshHardwareDevices(true)}
              >
                Grant Permission &amp; Refresh
              </button>
              <button
                type="button"
                class="win98-btn"
                style={{ 'font-size': '10px', padding: '2px 6px' }}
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
          {/* Mic Split Button */}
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
              class={`win98-btn nt98-split-btn-caret ${
                openPopover() === 'mic' ? 'is-active' : ''
              }`}
              onClick={() => togglePopover('mic')}
              aria-label="Choose Microphone Device"
              data-tip-title="Choose Microphone"
              data-tip="Quickly switch between your connected microphones."
            >
              ▾
            </button>
          </div>

          {/* Speaker Split Button */}
          <div class="nt98-split-btn">
            <button
              type="button"
              class={`win98-btn nt98-split-btn-main ${
                deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''
              }`}
              onClick={toggleSpeakerDeafen}
              aria-label={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
              data-tip-title={
                deviceState().speakerDeafened ? 'Audio Deafened' : 'Speakers Active'
              }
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

          {/* Camera Split Button */}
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

          {/* Settings Gear Button */}
          <button
            type="button"
            class="win98-btn"
            style={{ padding: '4px 7px' }}
            onClick={() => openSettingsModal('audio-video')}
            aria-label="Open Settings"
            data-tip-title="Settings"
            data-tip="Configure profile, microphone, speakers, camera, screen share, theme, network, and updates."
          >
            ⚙
          </button>
        </div>
      </div>
    </aside>
  );
};
