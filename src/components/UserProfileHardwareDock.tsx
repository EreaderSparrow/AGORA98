import {
  type Component,
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import { deviceManager } from '../bridge/deviceManager';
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
  setHoverStatusHint,
  setScreenShareModalOpen,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  updateDeviceState,
  userProfile,
} from '../state/consoleStore';
import type { UserPresenceStatus } from '../types/nt98';
import { MediaStreamVideo } from './MediaStreamVideo';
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
  if (status === 'idle') return 'var(--nt98-status-warn, #d4a238)';
  if (status === 'dnd') return 'var(--nt98-status-danger, #f26666)';
  return 'var(--nt98-status-accent, #3ec96b)';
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
  const [quickMirrorActive, setQuickMirrorActive] = createSignal(false);
  const [ownedMirrorStream, setOwnedMirrorStream] = createSignal<MediaStream | null>(null);
  const [quickMirrorError, setQuickMirrorError] = createSignal<string | null>(null);
  const [deviceFallbackNotice, setDeviceFallbackNotice] = createSignal<string | null>(null);

  let dockRef: HTMLDivElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let micCaretRef: HTMLButtonElement | undefined;
  let speakerCaretRef: HTMLButtonElement | undefined;
  let cameraCaretRef: HTMLButtonElement | undefined;
  let fallbackTimer: number | undefined;
  const [popoverCoords, setPopoverCoords] = createSignal<{ left: number; top: number }>({
    left: 8,
    top: 80,
  });

  const triggerElFor = (kind: DevicePopoverKind): HTMLButtonElement | undefined =>
    kind === 'mic'
      ? micCaretRef
      : kind === 'speaker'
        ? speakerCaretRef
        : kind === 'camera'
          ? cameraCaretRef
          : undefined;

  const recomputePopoverCoords = () => {
    if (typeof window === 'undefined') return;
    const kind = openPopover();
    if (!kind) return;
    const anchor = triggerElFor(kind) ?? dockRef;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const popW = Math.min(vw - 12, Math.max(248, popoverRef?.offsetWidth ?? 268));
    const popH = Math.min(vh - 16, Math.max(140, popoverRef?.offsetHeight ?? 240));
    const left = Math.max(6, Math.min(rect.left, vw - popW - 6));
    const aboveTop = rect.top - popH - 6;
    const belowTop = rect.bottom + 6;
    const top =
      aboveTop >= 6 || belowTop + popH > vh - 6
        ? Math.max(6, Math.min(aboveTop, vh - popH - 6))
        : Math.max(6, belowTop);
    setPopoverCoords({ left: Math.round(left), top: Math.round(top) });
  };

  const stopQuickMirror = (clearError = true) => {
    const owned = ownedMirrorStream();
    if (owned) {
      for (const tr of owned.getTracks()) {
        try {
          tr.stop();
        } catch {
          // Ignore track stop errors
        }
      }
    }
    batch(() => {
      setQuickMirrorActive(false);
      setOwnedMirrorStream(null);
      if (clearError) {
        setQuickMirrorError(null);
      }
    });
  };

  const toggleQuickMirrorCheck = async () => {
    if (quickMirrorActive()) {
      stopQuickMirror();
      return;
    }
    setQuickMirrorError(null);
    if (localCameraStream()) {
      setQuickMirrorActive(true);
      return;
    }
    try {
      const ds = deviceState();
      const stream = await deviceManager.startCameraPreview(
        ds.cameraDeviceId,
        ds.cameraResolution,
        ds.cameraFps,
      );
      if (openPopover() !== 'camera') {
        for (const tr of stream.getTracks()) {
          try {
            tr.stop();
          } catch {
            // Ignore track stop errors
          }
        }
        return;
      }
      batch(() => {
        setQuickMirrorActive(true);
        setOwnedMirrorStream(stream);
      });
    } catch (err) {
      setQuickMirrorError(err instanceof Error ? err.message : 'Unable to start camera pre-check.');
      stopQuickMirror(false);
    }
  };

  const quickMirrorStream = createMemo<MediaStream | null>(() => {
    if (!quickMirrorActive()) return null;
    return localCameraStream() ?? ownedMirrorStream();
  });

  // Always release any owned pre-check camera stream when the camera popover closes
  createEffect(() => {
    if (openPopover() !== 'camera') {
      stopQuickMirror();
    }
  });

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

  const focusTriggerFor = (kind: DevicePopoverKind) => {
    const btn = triggerElFor(kind);
    if (btn && typeof btn.focus === 'function') {
      queueMicrotask(() => {
        if (typeof document !== 'undefined' && document.contains(btn)) btn.focus();
      });
    }
  };

  const togglePopover = (kind: Exclude<DevicePopoverKind, null>) => {
    const next = openPopover() === kind ? null : kind;
    setOpenPopover(next);
    if (next !== null) {
      void refreshHardwareDevices(false);
      recomputePopoverCoords();
      queueMicrotask(() => {
        recomputePopoverCoords();
        const firstBtn = popoverRef?.querySelector<HTMLButtonElement>('button');
        firstBtn?.focus();
      });
    }
  };

  const showDeviceFallbackBanner = (msg: string) => {
    const clean = msg.trim();
    if (!clean) return;
    if (fallbackTimer !== undefined && typeof window !== 'undefined') {
      window.clearTimeout(fallbackTimer);
    }
    setDeviceFallbackNotice(clean);
    setHoverStatusHint(clean);
    if (typeof window !== 'undefined') {
      fallbackTimer = window.setTimeout(() => {
        fallbackTimer = undefined;
        setDeviceFallbackNotice(null);
      }, 6500);
    }
  };

  createEffect(() => {
    if (openPopover() === null || typeof window === 'undefined') return;
    recomputePopoverCoords();
    queueMicrotask(recomputePopoverCoords);
    const onViewport = () => recomputePopoverCoords();
    window.addEventListener('resize', onViewport);
    window.addEventListener('scroll', onViewport, true);
    onCleanup(() => {
      window.removeEventListener('resize', onViewport);
      window.removeEventListener('scroll', onViewport, true);
    });
  });

  onMount(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      if (!openPopover()) return;
      const target = e.target as Node | null;
      if (target && (dockRef?.contains(target) || popoverRef?.contains(target))) {
        return;
      }
      setOpenPopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const cur = openPopover();
      if (cur === null) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpenPopover(null);
        focusTriggerFor(cur);
        return;
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        const items = popoverRef
          ? Array.from(popoverRef.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
          : [];
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = items.length - 1;
        } else if (e.key === 'ArrowDown') {
          nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
        } else {
          nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
        }
        items[nextIdx]?.focus();
      }
    };
    const onFallbackEvent = (e: Event) => {
      const detail = (e as CustomEvent<{
        kind?: string;
        label?: string;
        previousLabel?: string;
        nextLabel?: string;
        nextDeviceId?: string;
        message?: string;
      }>).detail;
      if (detail?.kind === 'videoinput' && detail.nextDeviceId) {
        updateDeviceState({ cameraDeviceId: detail.nextDeviceId });
      }
      const kindName =
        detail?.kind === 'videoinput'
          ? 'Camera'
          : detail?.kind === 'audiooutput'
            ? 'Speaker'
            : 'Audio device';
      const text =
        detail?.message ||
        `${kindName}${detail?.previousLabel ? ` (${detail.previousLabel})` : ''} unplugged -> Switched to ${detail?.nextLabel || detail?.label || 'Default'}`;
      showDeviceFallbackBanner(text);
    };

    document.addEventListener('pointerdown', onDocPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    if (typeof window !== 'undefined') {
      window.addEventListener('nt98:device-fallback-notice', onFallbackEvent);
    }
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      if (typeof window !== 'undefined') {
        window.removeEventListener('nt98:device-fallback-notice', onFallbackEvent);
        if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      }
      stopQuickMirror();
    });
  });

  const currentPresence = (): UserPresenceStatus => userProfile().presenceStatus ?? 'online';

  return (
    <div ref={dockRef} class="nt98-user-dock win98-inset">
      {/* Device Hot-Swap Fallback Toast (e.g. Headset unplugged -> Switched to Default) */}
      <Show when={deviceFallbackNotice()}>
        {(msg) => (
          <div
            role="status"
            aria-live="polite"
            data-testid="nt98-device-fallback-toast"
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '6px',
              padding: '3px 6px',
              'font-size': '0.66rem',
              'background-color': 'var(--nt98-status-warn-bg, #1e1608)',
              border: '1px solid var(--nt98-status-warn-dim, #96701e)',
              color: 'var(--nt98-ui-text-bright)',
            }}
          >
            <span class="nt98-ellipsis" title={msg()}>
              {msg()}
            </span>
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              aria-label="Dismiss device notice"
              onClick={() => setDeviceFallbackNotice(null)}
            >
              <Nt98Icon name="x" size={10} />
            </button>
          </div>
        )}
      </Show>

      {/* Anchored Quick Device Popover (Portal-mounted, viewport-clamped) */}
      <Show when={openPopover() !== null}>
        <Portal>
          <div
            ref={popoverRef}
            class="nt98-device-popover"
            role="dialog"
            aria-label="Quick Device Picker"
            style={{
              left: `${popoverCoords().left}px`,
              top: `${popoverCoords().top}px`,
            }}
          >
          <div class="nt98-device-popover-header">
            <span>
              {openPopover() === 'mic'
                ? 'Select Microphone'
                : openPopover() === 'speaker'
                  ? 'Select Speaker / Output'
                  : 'Select Camera'}
            </span>
            <div style={{ display: 'inline-flex', gap: '4px', 'flex-wrap': 'wrap' }}>
              <Show when={openPopover() === 'camera'}>
                <button
                  type="button"
                  class={`win98-btn ${quickMirrorActive() ? 'win98-btn-danger is-active' : 'win98-btn-green'}`}
                  data-testid="nt98-dock-quick-mirror-check"
                  aria-pressed={quickMirrorActive()}
                  style={{ padding: '1px 5px', 'font-size': '0.66rem' }}
                  onClick={() => void toggleQuickMirrorCheck()}
                >
                  {quickMirrorActive() ? 'Stop Mirror' : 'Quick Mirror Check'}
                </button>
              </Show>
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
          </div>

          <Show when={openPopover() === 'camera' && quickMirrorError()}>
            {(err) => (
              <div
                style={{
                  padding: '3px 5px',
                  'margin-bottom': '4px',
                  'font-size': '0.66rem',
                  color: 'var(--nt98-status-danger)',
                  border: '1px solid var(--nt98-status-danger)',
                }}
              >
                {err()}
              </div>
            )}
          </Show>

          <Show when={openPopover() === 'camera' && quickMirrorActive() && quickMirrorStream()}>
            {(st) => (
              <div
                data-testid="nt98-dock-mirror-preview"
                style={{
                  position: 'relative',
                  width: '100%',
                  'aspect-ratio': '16 / 9',
                  'min-height': '124px',
                  'margin-bottom': '6px',
                  'background-color': '#000000',
                  border: '1px solid var(--nt98-ui-border-control, #6a6a6a)',
                  overflow: 'hidden',
                  'flex-shrink': 0,
                }}
              >
                <div style={{ position: 'absolute', inset: 0 }}>
                  <MediaStreamVideo stream={st()} muted={true} mirror={true} fit="contain" />
                </div>
              </div>
            )}
          </Show>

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
                    focusTriggerFor('mic');
                  }}
                >
                  <span class="nt98-ellipsis">{mic.label}</span>
                  <Show when={deviceState().micDeviceId === mic.deviceId}>
                    <span style={{ color: 'var(--nt98-status-accent)' }}>
                      <Nt98Icon name="check" />
                    </span>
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
                    focusTriggerFor('speaker');
                  }}
                >
                  <span class="nt98-ellipsis">{spk.label}</span>
                  <Show when={deviceState().speakerDeviceId === spk.deviceId}>
                    <span style={{ color: 'var(--nt98-status-accent)' }}>
                      <Nt98Icon name="check" />
                    </span>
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
                    if (quickMirrorActive() && !localCameraStream()) {
                      stopQuickMirror();
                    }
                    setOpenPopover(null);
                    focusTriggerFor('camera');
                  }}
                >
                  <span class="nt98-ellipsis">{cam.label}</span>
                  <Show when={deviceState().cameraDeviceId === cam.deviceId}>
                    <span style={{ color: 'var(--nt98-status-accent)' }}>
                      <Nt98Icon name="check" />
                    </span>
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
              'border-top': '1px solid var(--nt98-ui-bevel-mid)',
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
              onClick={() => {
                const cur = openPopover();
                setOpenPopover(null);
                focusTriggerFor(cur);
              }}
            >
              Close
            </button>
          </div>
          </div>
        </Portal>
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
              userProfile().avatarColor || 'var(--nt98-status-accent, #3ec96b)',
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
            ref={micCaretRef}
            type="button"
            class={`win98-btn nt98-split-btn-caret ${openPopover() === 'mic' ? 'is-active' : ''}`}
            onClick={() => togglePopover('mic')}
            aria-expanded={openPopover() === 'mic'}
            aria-label="Choose Microphone Device"
            data-tip-title="Choose Microphone"
            data-tip="Quickly switch between your connected microphones."
          >
            <Nt98Icon name="chevron-down" size={10} />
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
            ref={speakerCaretRef}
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
            <Nt98Icon name="chevron-down" size={10} />
          </button>
        </div>

        <div class="nt98-split-btn">
          <button
            type="button"
            disabled={!callActive() && !localCameraStream()}
            class={`win98-btn nt98-split-btn-main ${
              localCameraStream() ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => {
              if (!callActive() && !localCameraStream()) {
                setHoverStatusHint('Join a voice room or start a call first to enable video.');
                return;
              }
              void toggleCameraActive();
            }}
            aria-pressed={Boolean(localCameraStream())}
            aria-label={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
            data-tip-title={
              localCameraStream()
                ? 'Camera On'
                : callActive()
                  ? 'Camera Off'
                  : 'Camera Requires Active Call'
            }
            data-tip={
              callActive() || localCameraStream()
                ? 'Click to turn your webcam on or off during this call.'
                : 'Join a voice room or start a call first before enabling video.'
            }
          >
            <Nt98Icon name={localCameraStream() ? 'video' : 'video-off'} />
          </button>
          <button
            ref={cameraCaretRef}
            type="button"
            class={`win98-btn nt98-split-btn-caret ${
              openPopover() === 'camera' ? 'is-active' : ''
            }`}
            onClick={() => togglePopover('camera')}
            aria-expanded={openPopover() === 'camera'}
            aria-label="Choose Camera Device"
            data-tip-title="Choose Camera"
            data-tip="Quickly switch between your connected webcams or run a quick mirror check."
          >
            <Nt98Icon name="chevron-down" size={10} />
          </button>
        </div>

        <button
          type="button"
          disabled={!callActive() && !liveScreenStats().active}
          class={`win98-btn nt98-dock-icon-btn ${
            liveScreenStats().active ? 'win98-btn-amber is-active' : ''
          }`}
          onClick={() => {
            if (liveScreenStats().active) {
              void stopUncappedScreenShare();
              return;
            }
            if (!callActive()) {
              setHoverStatusHint('Join a voice room or start a call first to share your screen.');
              return;
            }
            setScreenShareModalOpen(true);
          }}
          aria-pressed={liveScreenStats().active}
          aria-label={liveScreenStats().active ? 'Stop Screen Share' : 'Share Screen'}
          data-tip-title={
            liveScreenStats().active
              ? 'Stop Sharing Screen'
              : callActive()
                ? 'Share Screen'
                : 'Screen Share Requires Active Call'
          }
          data-tip={
            liveScreenStats().active
              ? 'You are sharing your screen. Click to stop sharing.'
              : callActive()
                ? 'Pick a screen or window to share live up to 240 FPS.'
                : 'Join a voice room or start a call first before sharing your screen.'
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
