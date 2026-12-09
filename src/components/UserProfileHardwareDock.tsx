import { type Component, For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import {
  availableCameras,
  availableMics,
  availableSpeakers,
  callActive,
  callSession,
  connectedVoiceRoomId,
  deviceState,
  hangUpCall,
  liveScreenStats,
  localCameraStream,
  localHandle,
  openSettingsModal,
  refreshHardwareDevices,
  saveUserProfile,
  servers,
  setScreenShareModalOpen,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  updateDeviceState,
  userProfile,
} from '../state/consoleStore';
import type { UserPresenceStatus } from '../types/nt98';
import { Nt98Icon } from './Nt98Icons';

type DevicePopoverKind = 'mic' | 'speaker' | 'camera' | null;

const PRESENCE_OPTIONS: Array<{ value: UserPresenceStatus; label: string }> = [
  { value: 'online', label: 'Online' },
  { value: 'idle', label: 'Idle' },
  { value: 'dnd', label: 'Do Not Disturb' },
  { value: 'invisible', label: 'Invisible' },
];

function presenceDotColor(status: UserPresenceStatus | undefined): string {
  if (status === 'invisible') return 'var(--nt98-ui-dim)';
  if (status === 'idle') return 'var(--nt98-status-warn, #d8a234)';
  if (status === 'dnd') return 'var(--nt98-status-danger, #e05252)';
  return 'var(--nt98-status-accent, #2bd968)';
}

function initialsOf(name: string, handle: string): string {
  const src = (name || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
}

export const UserProfileHardwareDock: Component = () => {
  const [openPopover, setOpenPopover] = createSignal<DevicePopoverKind>(null);
  let dockRef: HTMLDivElement | undefined;

  const activeCallTargetLabel = createMemo(() => {
    const sess = callSession();
    const roomId = connectedVoiceRoomId() || sess.roomId;
    if (roomId?.startsWith('dm:')) {
      const myH = localHandle();
      const peer =
        sess.peerHandle ||
        roomId
          .split(':')
          .slice(1)
          .find((h) => h && h !== myH) ||
        'peer';
      return sess.phase === 'outgoing_ringing' ? `Calling @${peer}...` : `Call with @${peer}`;
    }
    if (roomId) {
      for (const srv of servers()) {
        const vr = srv.voiceRooms.find((v) => v.id === roomId);
        if (vr) return `${vr.name} — ${srv.name}`;
      }
      return 'Voice Room';
    }
    if (liveScreenStats().active) return 'Screen Share Live';
    if (localCameraStream()) return 'Camera Active';
    return 'Call Connected';
  });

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

  const currentPresence = (): UserPresenceStatus => userProfile().presenceStatus ?? 'online';

  return (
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
                  : [
                      {
                        deviceId: 'default',
                        kind: 'audioinput' as const,
                        label: 'System Default Microphone',
                      },
                    ]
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
                  : [
                      {
                        deviceId: 'default',
                        kind: 'audiooutput' as const,
                        label: 'System Default Speakers',
                      },
                    ]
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
                  : [
                      {
                        deviceId: 'default',
                        kind: 'videoinput' as const,
                        label: 'System Default Camera',
                      },
                    ]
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
              'flex-wrap': 'wrap',
              gap: '4px',
              'margin-top': '4px',
              'padding-top': '4px',
              'border-top': '1px solid #262626',
              'flex-shrink': 0,
            }}
          >
            <button
              type="button"
              class="win98-btn"
              style={{ 'font-size': '0.66rem', '--nt98-btn-py': '2px', '--nt98-btn-px': '6px' }}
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

      {/* Active Voice / Video Call Status Row — Exact Active Call Target */}
      <Show when={callActive()}>
        <div class="nt98-user-dock-call-bar">
          <span
            class="nt98-ellipsis"
            style={{ color: 'var(--nt98-status-accent)', 'font-weight': '700' }}
            title={activeCallTargetLabel()}
          >
            <Nt98Icon name="speaker" /> {activeCallTargetLabel()}
          </span>
          <button
            type="button"
            class="win98-btn win98-btn-danger"
            style={{
              '--nt98-btn-py': '1px',
              '--nt98-btn-px': '6px',
              'font-size': '0.66rem',
              'flex-shrink': 0,
            }}
            onClick={() => hangUpCall()}
            data-tip-title="Disconnect Call"
            data-tip={`Leave ${activeCallTargetLabel()}.`}
          >
            <Nt98Icon name="phone-off" /> End
          </button>
        </div>
      </Show>

      {/* User Profile + Universal Presence Status Row */}
      <div class="nt98-user-dock-top">
        <div
          class="nt98-avatar-badge"
          role="button"
          tabIndex={0}
          style={{
            'background-color':
              userProfile().avatarColor || 'var(--nt98-status-accent, #2bd968)',
            cursor: 'pointer',
          }}
          onClick={() => openSettingsModal('profile')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openSettingsModal('profile');
            }
          }}
          aria-label="Edit Profile"
          data-tip-title="Your Profile"
          data-tip="Click to edit your display name, @handle, custom status, avatar color, or back up your keys."
        >
          {initialsOf(userProfile().displayName, localHandle())}
        </div>

        <div class="nt98-user-dock-meta">
          <span
            class="nt98-user-dock-name"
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
            data-tip="Click to edit your profile and identity settings."
          >
            {userProfile().displayName}
          </span>

          <div class="nt98-user-dock-status-line">
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" style={{ 'flex-shrink': 0 }}>
              <circle cx="4" cy="4" r="3.5" fill={presenceDotColor(currentPresence())} />
            </svg>
            <span class="nt98-user-dock-at">@{localHandle()}</span>
            <span style={{ color: 'var(--nt98-ui-dim)' }} aria-hidden="true">
              ·
            </span>
            <select
              aria-label="Set Presence Status"
              class="nt98-select nt98-user-dock-presence-select"
              value={currentPresence()}
              onChange={(e) => {
                const next = e.currentTarget.value as UserPresenceStatus;
                saveUserProfile({
                  displayName: userProfile().displayName,
                  handle: userProfile().handle,
                  presenceStatus: next,
                });
              }}
              data-tip-title="Presence Status"
              data-tip="Switch your online status everywhere (Online, Idle, Do Not Disturb, or Invisible)."
            >
              <For each={PRESENCE_OPTIONS}>
                {(opt) => <option value={opt.value}>{opt.label}</option>}
              </For>
            </select>
          </div>
        </div>
      </div>

      {/* Unified Hardware Controls: Mic | Spk | Cam | Screen Share | Settings (Monochrome SVG Icons) */}
      <div class="nt98-user-dock-controls">
        <div class="nt98-split-btn">
          <button
            type="button"
            class={`win98-btn nt98-split-btn-main ${
              deviceState().micMuted ? 'win98-btn-danger is-active' : ''
            }`}
            onClick={toggleMicMute}
            aria-pressed={deviceState().micMuted}
            aria-label={deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
            data-tip-title={deviceState().micMuted ? 'Microphone Muted' : 'Microphone Active'}
            data-tip="Click to mute or unmute your microphone."
          >
            <Nt98Icon name={deviceState().micMuted ? 'mic-off' : 'mic'} />
          </button>
          <button
            type="button"
            class={`win98-btn nt98-split-btn-caret ${openPopover() === 'mic' ? 'is-active' : ''}`}
            onClick={() => togglePopover('mic')}
            aria-expanded={openPopover() === 'mic'}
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
            aria-pressed={deviceState().speakerDeafened}
            aria-label={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
            data-tip-title={deviceState().speakerDeafened ? 'Audio Deafened' : 'Speakers Active'}
            data-tip="Click to silence or restore all incoming voice audio."
          >
            <Nt98Icon name={deviceState().speakerDeafened ? 'speaker-off' : 'speaker'} />
          </button>
          <button
            type="button"
            class={`win98-btn nt98-split-btn-caret ${
              openPopover() === 'speaker' ? 'is-active' : ''
            }`}
            onClick={() => togglePopover('speaker')}
            aria-expanded={openPopover() === 'speaker'}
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
            aria-pressed={Boolean(localCameraStream())}
            aria-label={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
            data-tip-title={localCameraStream() ? 'Camera On' : 'Camera Off'}
            data-tip="Click to turn your webcam on or off."
          >
            <Nt98Icon name={localCameraStream() ? 'video' : 'video-off'} />
          </button>
          <button
            type="button"
            class={`win98-btn nt98-split-btn-caret ${
              openPopover() === 'camera' ? 'is-active' : ''
            }`}
            onClick={() => togglePopover('camera')}
            aria-expanded={openPopover() === 'camera'}
            aria-label="Choose Camera Device"
            data-tip-title="Choose Camera"
            data-tip="Quickly switch between your connected webcams."
          >
            ▾
          </button>
        </div>

        <button
          type="button"
          class={`win98-btn nt98-dock-icon-btn ${
            liveScreenStats().active ? 'win98-btn-amber is-active' : ''
          }`}
          onClick={() => {
            if (liveScreenStats().active) void stopUncappedScreenShare();
            else setScreenShareModalOpen(true);
          }}
          aria-pressed={liveScreenStats().active}
          aria-label={liveScreenStats().active ? 'Stop Screen Share' : 'Share Screen'}
          data-tip-title={liveScreenStats().active ? 'Stop Sharing Screen' : 'Share Screen'}
          data-tip={
            liveScreenStats().active
              ? 'You are sharing your screen. Click to stop sharing.'
              : 'Pick a screen or window to share live up to 240 FPS.'
          }
        >
          <Nt98Icon name={liveScreenStats().active ? 'monitor-live' : 'monitor'} />
        </button>

        <button
          type="button"
          class="win98-btn nt98-dock-icon-btn"
          onClick={() => openSettingsModal('audio-video')}
          aria-label="Open Settings"
          data-tip-title="Settings"
          data-tip="Configure profile, microphone, speakers, camera, screen share, theme, UI scale, network, and updates."
        >
          <Nt98Icon name="settings" />
        </button>
      </div>
    </div>
  );
};
