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
} from 'solid-js';
import { installOrDownloadUpdate, setupLocalPrivateRelay } from '../bridge/autoUpdater';
import { deviceManager } from '../bridge/deviceManager';
import {
  RELAY_PRESET_URLS,
  applyUncappedScreenShare,
  availableCameras,
  availableMics,
  applyLayoutPreset,
  availableSpeakers,
  closeSettingsModal,
  closeToTrayEnabled,
  connectToRelayEndpoint,
  deviceState,
  exportIdentityBackupJson,
  getConfiguredRelayEndpoint,
  importIdentityBackupJson,
  lastRelayProbe,
  layoutConfig,
  myFriendInviteUri,
  resetWorkspaceLayout,
  scaledMinBounds,
  setCloseToTrayPreference,
  setSidetoneEnabled,
  setUiScale,
  sidetoneEnabled,
  openSettingsModal,
  refreshHardwareDevices,
  relayStatus,
  runAppUpdateCheck,
  runtimeTelemetry,
  saveUserProfile,
  screenShareConfig,
  setCryptoModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  settingsActiveTab,
  settingsModalOpen,
  toggleInteractiveDemoBot,
  toggleTraySuspension,
  traySuspended,
  uiScale,
  updateCheckState,
  updateChecking,
  updateDeviceState,
  updateUserPrefs,
  userPrefs,
  userProfile,
  webrtcStats,
} from '../state/consoleStore';
import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
  type AccentIntensity,
  type LocalRelaySetupStatus,
  type SettingsTabId,
  type ThemePresetId,
  type UserPresenceStatus,
  type VideoCodecHw,
  type WorkspaceLayoutPresetId,
} from '../types/nt98';

const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTabId;
  code: string;
  label: string;
  tip: string;
}> = [
  {
    id: 'profile',
    code: '01',
    label: 'My Profile',
    tip: 'Edit your Display Name, @username, status, color, and export/import Identity Backups.',
  },
  {
    id: 'audio-video',
    code: '02',
    label: 'Voice, Audio & Camera',
    tip: 'Select and live-test your microphone, speakers/headphones, webcam, noise removal, and audio bitrate.',
  },
  {
    id: 'screenshare',
    code: '03',
    label: 'Screen Share',
    tip: 'Configure screen share resolution, frame rate up to 240 FPS, hardware video encoder, and system audio.',
  },
  {
    id: 'appearance',
    code: '04',
    label: 'Appearance',
    tip: 'Pick your color theme, green accent intensity, chat font sizes, font smoothing, and tooltips.',
  },
  {
    id: 'network',
    code: '05',
    label: 'Servers & Network',
    tip: 'Check the 24/7 Cloud Relay status, connect a custom relay, or set up a private local relay.',
  },
  {
    id: 'gaming',
    code: '06',
    label: 'Gaming & Performance',
    tip: 'Enable zero-GPU tray suspension, reduce animations, view live RAM/CPU/GPU usage, and open diagnostics.',
  },
  {
    id: 'updates',
    code: '07',
    label: 'Updates & About',
    tip: 'Check for new AGORA98 releases, review release notes, and install updates in 1 click.',
  },
] as const;

const PROFILE_SWATCHES = [
  { hex: '#2bd968', name: 'Soft Green' },
  { hex: '#58d1eb', name: 'Cyan' },
  { hex: '#e6b450', name: 'Amber' },
  { hex: '#dedede', name: 'Silver' },
  { hex: '#c792ea', name: 'Violet' },
  { hex: '#ff7a7a', name: 'Coral' },
] as const;

const PRESENCE_STATUS_OPTIONS: ReadonlyArray<{
  id: UserPresenceStatus;
  label: string;
  color: string;
  tip: string;
}> = [
  { id: 'online', label: 'Online', color: '#00ff66', tip: 'Show as active and available for chats and calls.' },
  { id: 'idle', label: 'Idle', color: '#ffb000', tip: 'Show as away / idle.' },
  { id: 'dnd', label: 'Do Not Disturb', color: '#ff4d4d', tip: 'Show Do Not Disturb status to friends and servers.' },
  { id: 'invisible', label: 'Invisible', color: '#6b6b6b', tip: 'Appear offline while still reading encrypted channels.' },
] as const;

const UI_SCALE_PRESETS = [0.8, 0.9, 1.0, 1.15, 1.25, 1.5] as const;

const VOICE_BITRATE_PRESETS = [
  { kbps: 64, label: '64 kbps', sub: 'Low Data' },
  { kbps: 128, label: '128 kbps', sub: 'Crisp Voice' },
  { kbps: 256, label: '256 kbps', sub: 'High Fidelity' },
  { kbps: 510, label: '510 kbps', sub: 'Uncompressed-Grade Studio Stereo' },
] as const;

const SCREEN_RES_PRESETS = [
  { label: '1080p', sub: '1920×1080', w: 1920, h: 1080 },
  { label: '1440p', sub: '2560×1440', w: 2560, h: 1440 },
  { label: '3440×1440 UWQHD', sub: '21:9 Ultrawide', w: 3440, h: 1440 },
  { label: '4K UHD', sub: '3840×2160', w: 3840, h: 2160 },
] as const;

const SCREEN_FPS_PRESETS = [30, 60, 120, 144, 240] as const;

const THEME_PRESET_CARDS: ReadonlyArray<{
  id: ThemePresetId;
  title: string;
  badge?: string;
  desc: string;
  swatches: [string, string, string];
}> = [
  {
    id: 'balanced',
    title: 'Balanced Silver & Subtle Green',
    badge: 'Default',
    desc: 'Crisp gunmetal charcoal & silver chrome with gentle green status highlights.',
    swatches: ['#0c0c0c', '#dedede', '#2bd968'],
  },
  {
    id: 'monochrome',
    title: 'Pure Win98 Monochrome Silver',
    desc: 'Zero color accents — pure pitch-black and neutral workstation silver.',
    swatches: ['#080808', '#dedede', '#8a8a8a'],
  },
  {
    id: 'amber',
    title: 'Soft Amber CRT',
    desc: 'Warm vintage amber phosphor highlights on deep charcoal.',
    swatches: ['#0c0a06', '#e0d6c2', '#e6b450'],
  },
  {
    id: 'cyan',
    title: 'Muted Cyan',
    desc: 'Cool slate-cyan accents paired with soft terminal silver.',
    swatches: ['#070b0d', '#d8e3e8', '#58d1eb'],
  },
] as const;

async function copyText(text: string): Promise<boolean> {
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

function sanitizeHandle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
}

export const SettingsModal: Component = () => {
  // Tab 1: My Profile state
  const [profName, setProfName] = createSignal<string>('');
  const [profHandle, setProfHandle] = createSignal<string>('');
  const [profStatus, setProfStatus] = createSignal<string>('');
  const [profBio, setProfBio] = createSignal<string>('');
  const [profPresence, setProfPresence] = createSignal<UserPresenceStatus>('online');
  const [profColor, setProfColor] = createSignal<string>('#2bd968');
  const [profileNotice, setProfileNotice] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copiedIdTag, setCopiedIdTag] = createSignal<string | null>(null);
  const [importPanelOpen, setImportPanelOpen] = createSignal<boolean>(false);
  const [importJsonText, setImportJsonText] = createSignal<string>('');

  // Tab 2: Voice, Audio & Camera testbench state
  const [refreshingDevices, setRefreshingDevices] = createSignal<boolean>(false);
  const [deviceStatusNote, setDeviceStatusNote] = createSignal<string | null>(null);
  const [micTestActive, setMicTestActive] = createSignal<boolean>(false);
  const [micLoopback, setMicLoopback] = createSignal<boolean>(false);
  const [micRmsPct, setMicRmsPct] = createSignal<number>(0);
  const [micPeakPct, setMicPeakPct] = createSignal<number>(0);
  let stopMicTestFn: (() => void) | null = null;

  const [speakerTestBusy, setSpeakerTestBusy] = createSignal<boolean>(false);
  const [speakerTestNote, setSpeakerTestNote] = createSignal<string | null>(null);

  const [cameraPreviewActive, setCameraPreviewActive] = createSignal<boolean>(false);
  const [cameraPreviewStream, setCameraPreviewStream] = createSignal<MediaStream | null>(null);
  const [cameraPreviewError, setCameraPreviewError] = createSignal<string | null>(null);
  let cameraVideoRef: HTMLVideoElement | undefined;

  // Tab 5: Servers & Network state
  const [relayUrlInput, setRelayUrlInput] = createSignal<string>(RELAY_PRESET_URLS.CLOUD_DEFAULT);
  const [relayConnecting, setRelayConnecting] = createSignal<boolean>(false);
  const [relayNotice, setRelayNotice] = createSignal<string | null>(null);
  const [localRelayBusy, setLocalRelayBusy] = createSignal<boolean>(false);
  const [localRelayInfo, setLocalRelayInfo] = createSignal<LocalRelaySetupStatus | null>(null);

  // Tab 6: Gaming & Performance state
  const [diagOpen, setDiagOpen] = createSignal<boolean>(false);

  // Tab 7: Updates & About state
  const [installingUpdate, setInstallingUpdate] = createSignal<boolean>(false);
  const [installFeedback, setInstallFeedback] = createSignal<{
    ok: boolean;
    verifiedSha256: boolean;
    actionTaken: string;
  } | null>(null);

  const stopMicTest = () => {
    if (stopMicTestFn) {
      try {
        stopMicTestFn();
      } catch {
        // Ignore cleanup errors
      }
      stopMicTestFn = null;
    }
    setMicTestActive(false);
    setMicRmsPct(0);
    setMicPeakPct(0);
  };

  const stopCameraTest = () => {
    const stream = cameraPreviewStream();
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
    }
    setCameraPreviewStream(null);
    setCameraPreviewActive(false);
    if (cameraVideoRef) {
      cameraVideoRef.srcObject = null;
    }
  };

  const stopAllHardwareTests = () => {
    stopMicTest();
    stopCameraTest();
  };

  // Sync form state whenever modal opens; clean up media streams whenever closed or tab changes away from audio-video
  createEffect(() => {
    if (settingsModalOpen()) {
      const p = userProfile();
      setProfName(p.displayName);
      setProfHandle(p.handle);
      setProfStatus(p.statusText);
      setProfBio(p.bio ?? '');
      setProfPresence(p.presenceStatus ?? 'online');
      setProfColor(p.avatarColor);
      setProfileNotice(null);
      const cfg = getConfiguredRelayEndpoint();
      setRelayUrlInput(cfg === 'offline' ? RELAY_PRESET_URLS.CLOUD_DEFAULT : cfg);
    } else {
      stopAllHardwareTests();
    }
  });

  createEffect(() => {
    if (settingsActiveTab() !== 'audio-video') {
      stopAllHardwareTests();
    } else if (settingsModalOpen()) {
      void refreshHardwareDevices(false);
    }
  });

  // Bind live camera MediaStream to <video> element cleanly
  createEffect(() => {
    const stream = cameraPreviewStream();
    if (cameraVideoRef) {
      cameraVideoRef.muted = true;
      cameraVideoRef.srcObject = stream;
      if (stream) {
        cameraVideoRef.onloadedmetadata = () => {
          void cameraVideoRef?.play().catch(() => {});
        };
        void cameraVideoRef.play().catch(() => {});
      }
    }
  });

  // Escape key closes Settings
  createEffect(() => {
    if (!settingsModalOpen()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeSettingsModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  onCleanup(() => {
    stopAllHardwareTests();
  });

  // --- Tab 1 handlers ---
  const handleSaveProfile = (e?: Event) => {
    e?.preventDefault();
    const trimmedName = profName().trim();
    const clean = sanitizeHandle(profHandle().trim() || trimmedName);
    if (!trimmedName || !clean) {
      setProfileNotice({
        kind: 'err',
        text: 'Display Name and a valid @username (letters, numbers, underscore) are required.',
      });
      return;
    }
    saveUserProfile({
      displayName: trimmedName,
      handle: clean,
      statusText: profStatus().trim() || 'Online',
      avatarColor: profColor(),
      bio: profBio().trim(),
      presenceStatus: profPresence(),
    });
    setProfHandle(clean);
    setProfileNotice({
      kind: 'ok',
      text: `Profile saved for ${trimmedName} (@${clean}).`,
    });
  };

  const handleCopyIdentityField = async (label: string, value: string) => {
    const ok = await copyText(value);
    if (ok) {
      setCopiedIdTag(label);
      window.setTimeout(() => setCopiedIdTag(null), 2200);
    }
  };

  const handleExportBackupFile = () => {
    const json = exportIdentityBackupJson();
    if (typeof document !== 'undefined') {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agora98-identity-${userProfile().handle || 'backup'}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    setProfileNotice({
      kind: 'ok',
      text: 'Exported Identity Backup (.json). Store it somewhere safe and private.',
    });
  };

  const handleImportBackup = () => {
    const raw = importJsonText().trim();
    if (!raw) {
      setProfileNotice({ kind: 'err', text: 'Paste backup JSON or choose a .json file first.' });
      return;
    }
    const res = importIdentityBackupJson(raw);
    if (!res.ok) {
      setProfileNotice({ kind: 'err', text: res.error || 'Invalid Identity Backup JSON.' });
      return;
    }
    const p = userProfile();
    setProfName(p.displayName);
    setProfHandle(p.handle);
    setProfStatus(p.statusText);
    setProfBio(p.bio ?? '');
    setProfPresence(p.presenceStatus ?? 'online');
    setProfColor(p.avatarColor);
    setImportJsonText('');
    setImportPanelOpen(false);
    setProfileNotice({
      kind: 'ok',
      text: `Restored identity backup for ${p.displayName} (@${p.handle}).`,
    });
  };

  // --- Tab 2 handlers ---
  const handleUnlockAndRefreshDevices = async () => {
    setRefreshingDevices(true);
    setDeviceStatusNote(null);
    try {
      await refreshHardwareDevices(true);
      setDeviceStatusNote(
        `Detected ${availableMics().length} mic(s), ${availableSpeakers().length} speaker(s), and ${availableCameras().length} camera(s).`,
      );
    } catch {
      setDeviceStatusNote('Device refresh completed with default fallback entries.');
    } finally {
      setRefreshingDevices(false);
    }
  };

  const startMicTest = async (loopbackOverride?: boolean) => {
    stopMicTest();
    const useLoopback = loopbackOverride ?? micLoopback();
    setDeviceStatusNote(null);
    try {
      const ds = deviceState();
      const stopFn = await deviceManager.startMicTest(
        ds.micDeviceId,
        ds.inputGainPct,
        useLoopback,
        (rmsPct, peakPct) => {
          setMicRmsPct(Math.max(0, Math.min(100, Math.round(rmsPct))));
          setMicPeakPct(Math.max(0, Math.min(100, Math.round(peakPct))));
        },
      );
      stopMicTestFn = stopFn;
      setMicTestActive(true);
    } catch (err) {
      setDeviceStatusNote(
        err instanceof Error
          ? `Mic test unavailable: ${err.message}`
          : 'Could not start microphone test.',
      );
      stopMicTest();
    }
  };

  const toggleMicTest = async () => {
    if (micTestActive()) {
      stopMicTest();
    } else {
      await startMicTest();
    }
  };

  const handleToggleLoopback = async (checked: boolean) => {
    setMicLoopback(checked);
    if (micTestActive()) {
      await startMicTest(checked);
    }
  };

  const handlePlaySpeakerTest = async () => {
    setSpeakerTestBusy(true);
    setSpeakerTestNote(null);
    try {
      const ds = deviceState();
      const res = await deviceManager.playSpeakerTestTone(ds.speakerDeviceId, ds.outputVolumePct);
      setSpeakerTestNote(res.detail);
    } catch (err) {
      setSpeakerTestNote(
        err instanceof Error ? `Test tone failed: ${err.message}` : 'Unable to play test chime.',
      );
    } finally {
      setSpeakerTestBusy(false);
    }
  };

  const startCameraTest = async () => {
    stopCameraTest();
    setCameraPreviewError(null);
    try {
      const ds = deviceState();
      const stream = await deviceManager.startCameraPreview(
        ds.cameraDeviceId,
        ds.cameraResolution,
        ds.cameraFps,
      );
      setCameraPreviewStream(stream);
      setCameraPreviewActive(true);
    } catch (err) {
      setCameraPreviewError(
        err instanceof Error ? err.message : 'Unable to open camera preview.',
      );
      stopCameraTest();
    }
  };

  const toggleCameraPreview = async () => {
    if (cameraPreviewActive()) {
      stopCameraTest();
    } else {
      await startCameraTest();
    }
  };

  // --- Tab 3 Screen Share helpers ---
  const systemAudioEnabled = createMemo(() => screenShareConfig().audio_loopback !== 'Disabled');

  const toggleSystemAudioShare = () => {
    const nextLoopback = systemAudioEnabled()
      ? ('Disabled' as const)
      : ({ WindowsWasapiProcessLoopback: { target_pid: null } } as const);
    void applyUncappedScreenShare({
      ...screenShareConfig(),
      audio_loopback: nextLoopback,
    });
  };

  // --- Tab 5 Network handlers ---
  const handleConnectRelay = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? relayUrlInput()).trim();
    if (!target) return;
    if (overrideUrl && overrideUrl !== 'offline') {
      setRelayUrlInput(overrideUrl);
    }
    setRelayConnecting(true);
    setRelayNotice(null);
    try {
      const probe = await connectToRelayEndpoint(target);
      if (target === 'offline') {
        setRelayNotice('Switched to Offline Standby Mode.');
      } else if (probe.ok) {
        setRelayNotice(
          `Connected to ${target} (${probe.tls ? 'HTTPS TLS' : 'HTTP LAN'}, ${probe.rttMs} ms RTT).`,
        );
      } else {
        setRelayNotice(probe.error || `Could not reach ${target}.`);
      }
    } finally {
      setRelayConnecting(false);
    }
  };

  const handleOneClickLocalRelay = async () => {
    setLocalRelayBusy(true);
    try {
      const status = await setupLocalPrivateRelay();
      setLocalRelayInfo(status);
      if (status.running && status.localEndpoint) {
        setRelayUrlInput(status.localEndpoint);
      }
    } finally {
      setLocalRelayBusy(false);
    }
  };

  // --- Tab 7 Updates handlers ---
  const handleInstallOrDownload = async () => {
    setInstallingUpdate(true);
    setInstallFeedback(null);
    try {
      const info = updateCheckState() ?? (await runAppUpdateCheck());
      const res = await installOrDownloadUpdate(info);
      setInstallFeedback(res);
    } finally {
      setInstallingUpdate(false);
    }
  };

  return (
    <Show when={settingsModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeSettingsModal();
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          style={{ width: 'min(920px, 96vw)', height: 'min(700px, 92vh)' }}
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Settings"
        >
          {/* Win98 Titlebar */}
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">CF</span>
              <span class="nt98-titlebar-title">
                SETTINGS // AGORA98 v{APP_VERSION} — PREFERENCES, AUDIO/VIDEO &amp; UPDATES
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={closeSettingsModal}
              aria-label="Close Settings"
              data-tip-title="Close Settings"
              data-tip="Close Settings and stop any active microphone or camera test previews."
            >
              ×
            </button>
          </div>

          {/* Spacious 2-Column Body: Left 7-Tab Rail + Right Content Area */}
          <div
            style={{
              display: 'grid',
              'grid-template-columns': '210px 1fr',
              flex: '1',
              'min-height': '0',
              'background-color': 'var(--nt98-ui-bg, #060606)',
            }}
          >
            {/* Left Vertical Tab Sidebar */}
            <nav
              class="win98-inset-panel"
              style={{
                padding: '8px 6px',
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
                'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                'border-right': '1px solid var(--nt98-ui-bevel-hi, #383838)',
                'overflow-y': 'auto',
              }}
              role="tablist"
              aria-label="Settings Categories"
            >
              <For each={SETTINGS_TABS}>
                {(tab) => {
                  const active = () => settingsActiveTab() === tab.id;
                  return (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active()}
                      class={`win98-btn ${active() ? 'is-active' : ''}`}
                      style={{
                        width: '100%',
                        'justify-content': 'flex-start',
                        padding: '8px 9px',
                        'font-size': '12px',
                        'font-weight': active() ? '700' : '400',
                        color: active()
                          ? 'var(--nt98-ui-text, #dedede)'
                          : 'var(--nt98-ui-muted, #8a8a8a)',
                        'border-left': active()
                          ? '3px solid var(--nt98-status-accent, #2bd968)'
                          : '3px solid transparent',
                      }}
                      onClick={() => openSettingsModal(tab.id)}
                      data-tip-title={tab.label}
                      data-tip={tab.tip}
                    >
                      <span
                        style={{
                          'font-size': '10px',
                          color: active()
                            ? 'var(--nt98-status-accent, #2bd968)'
                            : 'var(--nt98-ui-muted, #8a8a8a)',
                        }}
                      >
                        {tab.code}
                      </span>
                      <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis' }}>
                        {tab.label}
                      </span>
                    </button>
                  );
                }}
              </For>

              <div style={{ 'margin-top': 'auto', 'padding-top': '10px', 'border-top': '1px solid #222222' }}>
                <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)', padding: '2px 4px' }}>
                  AGORA98 v{APP_VERSION}
                </div>
                <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)', padding: '2px 4px' }}>
                  Zero-Cache • Local Keys
                </div>
              </div>
            </nav>

            {/* Right Tab Panel Scroll Area */}
            <div
              class="nt98-modal-body"
              style={{
                padding: '12px 14px',
                'overflow-y': 'auto',
                gap: '12px',
                'background-color': 'var(--nt98-ui-bg, #060606)',
              }}
            >
              <Switch>
                {/* ======================================================
                    TAB 1: MY PROFILE
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'profile'}>
                  <form
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                    onSubmit={handleSaveProfile}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Profile Identity
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        'grid-template-columns': 'repeat(auto-fit, minmax(220px, 1fr))',
                        gap: '10px',
                      }}
                    >
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                        <label
                          for="nt98-set-display-name"
                          style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                        >
                          Display Name
                        </label>
                        <input
                          id="nt98-set-display-name"
                          type="text"
                          class="nt98-text-input win98-inset"
                          style={{ color: 'var(--nt98-ui-text, #dedede)', padding: '6px 8px' }}
                          maxLength={32}
                          value={profName()}
                          onInput={(e) => setProfName(e.currentTarget.value)}
                          data-tip-title="Display Name"
                          data-tip="Your visible display name shown in voice rooms and profile cards."
                        />
                      </div>

                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                        <label
                          for="nt98-set-handle"
                          style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                        >
                          Username (@handle)
                        </label>
                        <input
                          id="nt98-set-handle"
                          type="text"
                          class="nt98-text-input win98-inset"
                          style={{ color: 'var(--nt98-ui-text, #dedede)', padding: '6px 8px' }}
                          maxLength={20}
                          spellcheck={false}
                          value={profHandle()}
                          onInput={(e) => setProfHandle(e.currentTarget.value)}
                          data-tip-title="Username (@handle)"
                          data-tip="Your @handle in chat logs (lowercase letters, digits, underscore)."
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                      <label
                        for="nt98-set-status"
                        style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                      >
                        Status Message
                      </label>
                      <input
                        id="nt98-set-status"
                        type="text"
                        class="nt98-text-input win98-inset"
                        style={{ color: 'var(--nt98-ui-text, #dedede)', padding: '6px 8px' }}
                        maxLength={60}
                        value={profStatus()}
                        onInput={(e) => setProfStatus(e.currentTarget.value)}
                        placeholder="Ready to squad up"
                        data-tip-title="Status Message"
                        data-tip="Short note displayed beneath your name in the sidebar profile dock."
                      />
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                      <label
                        for="nt98-set-bio"
                        style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                      >
                        About Me (Bio)
                      </label>
                      <textarea
                        id="nt98-set-bio"
                        class="nt98-text-input win98-inset"
                        rows={3}
                        maxLength={240}
                        style={{
                          width: '100%',
                          color: 'var(--nt98-ui-text, #dedede)',
                          padding: '6px 8px',
                          'font-family': 'inherit',
                          'font-size': '12px',
                        }}
                        value={profBio()}
                        onInput={(e) => setProfBio(e.currentTarget.value)}
                        placeholder="Tell friends about yourself (stored encrypted locally)..."
                        data-tip-title="About Me (Bio)"
                        data-tip="Personal bio displayed on your Home Profile card and shared with friends."
                      />
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Presence Status
                      </span>
                      <div class="nt98-chip-row">
                        <For each={PRESENCE_STATUS_OPTIONS}>
                          {(opt) => {
                            const selected = () => profPresence() === opt.id;
                            return (
                              <button
                                type="button"
                                class={`win98-btn ${selected() ? 'win98-btn-green is-active' : ''}`}
                                onClick={() => setProfPresence(opt.id)}
                                data-tip-title={`Presence: ${opt.label}`}
                                data-tip={opt.tip}
                              >
                                <svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
                                  <circle cx="5" cy="5" r="4.5" fill={opt.color} stroke="#000000" stroke-width="0.8" />
                                </svg>
                                <span>{opt.label}</span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Name Color Swatch
                      </span>
                      <div class="nt98-chip-row">
                        <For each={PROFILE_SWATCHES}>
                          {(sw) => {
                            const selected = () => profColor().toLowerCase() === sw.hex.toLowerCase();
                            return (
                              <button
                                type="button"
                                class={`win98-btn ${selected() ? 'is-active' : ''}`}
                                style={{
                                  border: selected()
                                    ? `1px solid ${sw.hex}`
                                    : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                                }}
                                onClick={() => setProfColor(sw.hex)}
                                data-tip-title={`Color: ${sw.name}`}
                                data-tip={`Use ${sw.name} (${sw.hex}) for your chat handle and profile badge.`}
                              >
                                <span
                                  style={{
                                    width: '10px',
                                    height: '10px',
                                    'background-color': sw.hex,
                                    border: '1px solid #000',
                                    display: 'inline-block',
                                  }}
                                />
                                <span>{sw.name}</span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '6px 12px', 'font-weight': '700' }}
                        data-tip-title="Save Profile"
                        data-tip="Apply and save your updated Display Name, @username, status, bio, presence, and color."
                      >
                        [Save Profile Changes]
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={{ padding: '6px 12px' }}
                        onClick={() => void handleCopyIdentityField('friend-uri', myFriendInviteUri())}
                        data-tip-title="Copy My Friend Invite Link"
                        data-tip="Copy your encrypted agora98://friend?... invite link so friends can add you directly."
                      >
                        {copiedIdTag() === 'friend-uri'
                          ? '[✓ Copied Friend Invite Link]'
                          : '[Copy My Friend Invite Link]'}
                      </button>
                      <Show when={profileNotice()}>
                        {(n) => (
                          <span
                            style={{
                              'font-size': '11px',
                              color:
                                n().kind === 'err'
                                  ? 'var(--nt98-accent-danger, #ff3b3b)'
                                  : 'var(--nt98-status-accent, #2bd968)',
                            }}
                          >
                            {n().text}
                          </span>
                        )}
                      </Show>
                    </div>
                  </form>

                  {/* Cryptographic Identity & Backup */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Device Identity &amp; Backup Keys
                    </div>

                    <div
                      class="win98-inset"
                      style={{
                        padding: '8px 10px',
                        'background-color': 'var(--nt98-ui-bg, #060606)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                        'font-size': '11px',
                      }}
                    >
                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                        <div>
                          <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>User ID: </span>
                          <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                            {userProfile().userId}
                          </code>
                        </div>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() => void handleCopyIdentityField('uid', userProfile().userId)}
                          data-tip-title="Copy User ID"
                          data-tip="Copy your unique local User ID to the clipboard."
                        >
                          {copiedIdTag() === 'uid' ? '[✓ Copied]' : '[Copy User ID]'}
                        </button>
                      </div>

                      <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                        <div style={{ 'word-break': 'break-all', flex: '1', 'min-width': '180px' }}>
                          <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                            Ed25519 Public Key Fingerprint:{' '}
                          </span>
                          <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                            {userProfile().publicKeyHex}
                          </code>
                        </div>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() =>
                            void handleCopyIdentityField('pk', userProfile().publicKeyHex)
                          }
                          data-tip-title="Copy Public Key Fingerprint"
                          data-tip="Copy your Ed25519 public key hex fingerprint to verify identity with friends."
                        >
                          {copiedIdTag() === 'pk' ? '[✓ Copied]' : '[Copy Public Key]'}
                        </button>
                      </div>
                    </div>

                    <div class="nt98-chip-row">
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        onClick={handleExportBackupFile}
                        data-tip-title="Export Identity Backup"
                        data-tip="Download a local .json backup of your profile and Ed25519 keys so you can move to another PC."
                      >
                        [Export Identity Backup (.json)]
                      </button>

                      <button
                        type="button"
                        class="win98-btn"
                        onClick={() => setImportPanelOpen((v) => !v)}
                        data-tip-title="Import Identity Backup"
                        data-tip="Restore your profile and keys from a previously exported Identity Backup JSON file."
                      >
                        {importPanelOpen() ? '[Hide Import Panel]' : '[Import Identity Backup]'}
                      </button>
                    </div>

                    <Show when={importPanelOpen()}>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-top': '4px' }}>
                        <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                          <label
                            class="win98-btn"
                            data-tip-title="Choose JSON File"
                            data-tip="Select an agora98-identity.json file from disk."
                          >
                            <span>[Choose .json File]</span>
                            <input
                              type="file"
                              accept=".json,application/json"
                              style={{ display: 'none' }}
                              onChange={async (e) => {
                                const f = e.currentTarget.files?.[0];
                                if (f) setImportJsonText(await f.text());
                              }}
                            />
                          </label>
                          <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                            or paste backup JSON:
                          </span>
                        </div>
                        <textarea
                          class="nt98-text-input win98-inset"
                          rows={3}
                          spellcheck={false}
                          style={{ width: '100%', color: 'var(--nt98-ui-text, #dedede)', 'font-size': '11px' }}
                          value={importJsonText()}
                          onInput={(e) => setImportJsonText(e.currentTarget.value)}
                          placeholder='{"displayName":"...","handle":"..."}'
                          data-tip-title="Paste Identity JSON"
                          data-tip="Paste the contents of your exported identity backup file here."
                        />
                        <div>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            onClick={handleImportBackup}
                            data-tip-title="Restore Backup Now"
                            data-tip="Validate and apply the backup JSON to your local AGORA98 profile."
                          >
                            [Apply Imported Backup]
                          </button>
                        </div>
                      </div>
                    </Show>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 2: VOICE, AUDIO & CAMERA
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'audio-video'}>
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      border: '2px solid var(--nt98-status-accent, #2bd968)',
                      padding: '8px 10px',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                    }}
                  >
                    <button
                      type="button"
                      class={`win98-btn ${sidetoneEnabled() ? 'win98-btn-green is-active' : ''}`}
                      aria-pressed={sidetoneEnabled()}
                      onClick={() => setSidetoneEnabled(!sidetoneEnabled())}
                    >
                      [🔊 Hear Myself (Live Mic Sidetone)] — {sidetoneEnabled() ? 'ON' : 'OFF'}
                    </button>
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      Hear your own processed microphone locally to check clarity. Keep OFF during normal calls to avoid echo.
                    </div>
                  </div>
                  {/* Hardware Unlock / Refresh Header */}
                  <div
                    style={{
                      display: 'flex',
                      'justify-content': 'space-between',
                      'align-items': 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  >
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      {deviceStatusNote() ||
                        `Found ${availableMics().length} mic(s), ${availableSpeakers().length} speaker(s), ${availableCameras().length} camera(s).`}
                    </div>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      disabled={refreshingDevices()}
                      onClick={() => void handleUnlockAndRefreshDevices()}
                      data-tip-title="Unlock & Refresh Hardware Devices"
                      data-tip="Ask your OS/browser for media permission so real hardware microphone, headset, and webcam names appear in the dropdowns."
                    >
                      {refreshingDevices()
                        ? '[Scanning Devices...]'
                        : '[Unlock / Refresh Mic, Speaker & Camera List]'}
                    </button>
                  </div>

                  {/* Microphone Input & Live Level Test */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Microphone Input
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <label
                        for="nt98-mic-select"
                        style={{ 'font-size': '12px', width: '140px', color: 'var(--nt98-ui-text, #dedede)' }}
                      >
                        Input Source:
                      </label>
                      <select
                        id="nt98-mic-select"
                        class="nt98-select"
                        style={{ flex: '1', 'min-width': '220px', color: 'var(--nt98-ui-text, #dedede)' }}
                        value={deviceState().micDeviceId}
                        onChange={(e) => {
                          const nextId = e.currentTarget.value;
                          updateDeviceState({ micDeviceId: nextId });
                          if (micTestActive()) void startMicTest();
                        }}
                        data-tip-title="Microphone Input Source"
                        data-tip="Pick which physical or virtual microphone AGORA98 uses for voice rooms."
                      >
                        <Show
                          when={availableMics().length > 0}
                          fallback={<option value="default">System Default Microphone</option>}
                        >
                          <For each={availableMics()}>
                            {(mic) => <option value={mic.deviceId}>{mic.label}</option>}
                          </For>
                        </Show>
                      </select>
                    </div>

                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Input Volume:</span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={0}
                        max={200}
                        step={5}
                        value={deviceState().inputGainPct}
                        onInput={(e) => {
                          const pct = Number(e.currentTarget.value);
                          updateDeviceState({ inputGainPct: pct });
                        }}
                        onChange={() => {
                          if (micTestActive()) void startMicTest();
                        }}
                        data-tip-title="Microphone Input Volume"
                        data-tip="Adjust your microphone gain from 0% (silent) to 200% (boosted)."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text, #dedede)' }}>
                        {deviceState().inputGainPct}%
                      </strong>
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="button"
                        class={`win98-btn ${micTestActive() ? 'win98-btn-danger is-active' : 'win98-btn-green'}`}
                        onClick={() => void toggleMicTest()}
                        data-tip-title="Test Microphone"
                        data-tip="Start or stop a live microphone check with stereo L/R input level meters."
                      >
                        {micTestActive() ? '[Stop Mic Test]' : '[Test Microphone]'}
                      </button>

                      <label
                        style={{
                          display: 'inline-flex',
                          'align-items': 'center',
                          gap: '6px',
                          'font-size': '12px',
                          cursor: 'pointer',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                        data-tip-title="Hear Myself (Loopback)"
                        data-tip="Play your own microphone audio back through your speakers while testing so you can check clarity."
                      >
                        <input
                          type="checkbox"
                          checked={micLoopback()}
                          onChange={(e) => void handleToggleLoopback(e.currentTarget.checked)}
                        />
                        <span>Hear Myself (Loopback)</span>
                      </label>

                      <Show when={micTestActive()}>
                        <span style={{ 'font-size': '11px', color: 'var(--nt98-status-accent, #2bd968)' }}>
                          ● LIVE MIC LEVEL: {micRmsPct()}% (Peak {micPeakPct()}%)
                        </span>
                      </Show>
                    </div>

                    {/* Live L/R Level Meter */}
                    <div class="nt98-vu-stack">
                      <div class="nt98-vu-row">
                        <span class="nt98-vu-label" style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          L
                        </span>
                        <div class="nt98-vu-track">
                          <div class="nt98-vu-fill" style={{ width: `${micRmsPct()}%` }} />
                          <div
                            class="nt98-vu-peak"
                            style={{ left: `${Math.min(98, micPeakPct())}%` }}
                          />
                        </div>
                      </div>
                      <div class="nt98-vu-row">
                        <span class="nt98-vu-label" style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          R
                        </span>
                        <div class="nt98-vu-track">
                          <div
                            class="nt98-vu-fill"
                            style={{ width: `${Math.max(0, micRmsPct() - 2)}%` }}
                          />
                          <div
                            class="nt98-vu-peak"
                            style={{ left: `${Math.min(98, micPeakPct())}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Speaker / Headphones Output */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Speaker / Headphones Output
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <label
                        for="nt98-spk-select"
                        style={{ 'font-size': '12px', width: '140px', color: 'var(--nt98-ui-text, #dedede)' }}
                      >
                        Output Source:
                      </label>
                      <select
                        id="nt98-spk-select"
                        class="nt98-select"
                        style={{ flex: '1', 'min-width': '220px', color: 'var(--nt98-ui-text, #dedede)' }}
                        value={deviceState().speakerDeviceId}
                        onChange={(e) =>
                          updateDeviceState({ speakerDeviceId: e.currentTarget.value })
                        }
                        data-tip-title="Speaker / Headphones Output"
                        data-tip="Choose which headphones, DAC, or speakers play voice chat and notifications."
                      >
                        <Show
                          when={availableSpeakers().length > 0}
                          fallback={<option value="default">System Default Speakers / Headphones</option>}
                        >
                          <For each={availableSpeakers()}>
                            {(spk) => <option value={spk.deviceId}>{spk.label}</option>}
                          </For>
                        </Show>
                      </select>
                    </div>

                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Output Volume:</span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={0}
                        max={200}
                        step={5}
                        value={deviceState().outputVolumePct}
                        onInput={(e) =>
                          updateDeviceState({ outputVolumePct: Number(e.currentTarget.value) })
                        }
                        data-tip-title="Speaker Output Volume"
                        data-tip="Control incoming voice room volume from 0% to 200%."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text, #dedede)' }}>
                        {deviceState().outputVolumePct}%
                      </strong>
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="button"
                        class="win98-btn"
                        disabled={speakerTestBusy()}
                        onClick={() => void handlePlaySpeakerTest()}
                        data-tip-title="Play Test Sound"
                        data-tip="Play a short stereo two-tone chime through the selected output device at your chosen volume."
                      >
                        {speakerTestBusy() ? '[Playing Chime...]' : '[Play Test Sound]'}
                      </button>
                      <Show when={speakerTestNote()}>
                        {(note) => (
                          <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                            {note()}
                          </span>
                        )}
                      </Show>
                    </div>
                  </div>

                  {/* Camera Source & Live Video Preview */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Camera &amp; Video Preview
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <label
                        for="nt98-cam-select"
                        style={{ 'font-size': '12px', width: '140px', color: 'var(--nt98-ui-text, #dedede)' }}
                      >
                        Camera Source:
                      </label>
                      <select
                        id="nt98-cam-select"
                        class="nt98-select"
                        style={{ flex: '1', 'min-width': '220px', color: 'var(--nt98-ui-text, #dedede)' }}
                        value={deviceState().cameraDeviceId}
                        onChange={(e) => {
                          updateDeviceState({ cameraDeviceId: e.currentTarget.value });
                          if (cameraPreviewActive()) void startCameraTest();
                        }}
                        data-tip-title="Camera Source"
                        data-tip="Select which webcam or capture card to use for video calls."
                      >
                        <Show
                          when={availableCameras().length > 0}
                          fallback={<option value="default">System Default Camera</option>}
                        >
                          <For each={availableCameras()}>
                            {(cam) => <option value={cam.deviceId}>{cam.label}</option>}
                          </For>
                        </Show>
                      </select>
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <span style={{ 'font-size': '12px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Resolution:
                      </span>
                      <For each={['720p', '1080p', '1440p'] as const}>
                        {(res) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().cameraResolution === res ? 'win98-btn-green is-active' : ''}`}
                            onClick={() => {
                              updateDeviceState({ cameraResolution: res });
                              if (cameraPreviewActive()) void startCameraTest();
                            }}
                            data-tip-title={`Camera Resolution: ${res}`}
                            data-tip={`Capture camera video at ${res} resolution.`}
                          >
                            {res}
                          </button>
                        )}
                      </For>

                      <span
                        style={{
                          'font-size': '12px',
                          color: 'var(--nt98-ui-muted, #8a8a8a)',
                          'margin-left': '6px',
                        }}
                      >
                        Frame Rate:
                      </span>
                      <For each={[30, 60] as const}>
                        {(fps) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().cameraFps === fps ? 'win98-btn-green is-active' : ''}`}
                            onClick={() => {
                              updateDeviceState({ cameraFps: fps });
                              if (cameraPreviewActive()) void startCameraTest();
                            }}
                            data-tip-title={`Camera Frame Rate: ${fps} FPS`}
                            data-tip={`Run your webcam capture at ${fps} frames per second.`}
                          >
                            {fps} FPS
                          </button>
                        )}
                      </For>

                      <button
                        type="button"
                        class={`win98-btn ${cameraPreviewActive() ? 'win98-btn-danger is-active' : 'win98-btn-green'}`}
                        style={{ 'margin-left': 'auto' }}
                        onClick={() => void toggleCameraPreview()}
                        data-tip-title="Test Camera Preview"
                        data-tip="Open a local-only live preview of your selected camera right inside Settings."
                      >
                        {cameraPreviewActive() ? '[Stop Camera Preview]' : '[Test Camera Preview]'}
                      </button>
                    </div>

                    <Show when={cameraPreviewError()}>
                      {(err) => (
                        <div class="nt98-rbac-verdict is-denied">{err()}</div>
                      )}
                    </Show>

                    <Show when={cameraPreviewActive()}>
                      <div
                        class="win98-inset"
                        style={{
                          padding: '6px',
                          'background-color': '#000000',
                          display: 'flex',
                          'align-items': 'center',
                          gap: '10px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <video
                          ref={cameraVideoRef}
                          autoplay
                          playsinline
                          muted
                          style={{
                            width: '280px',
                            height: '158px',
                            'background-color': '#000000',
                            border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            'object-fit': 'contain',
                            display: 'block',
                          }}
                        />
                        <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', flex: '1', 'min-width': '160px' }}>
                          <div style={{ color: 'var(--nt98-status-accent, #2bd968)', 'font-weight': '700', 'margin-bottom': '4px' }}>
                            ● LOCAL PREVIEW ACTIVE
                          </div>
                          <div>
                            Mode: {deviceState().cameraResolution} @ {deviceState().cameraFps} FPS
                          </div>
                          <div style={{ 'margin-top': '4px' }}>
                            This preview stays strictly local and stops automatically when you close
                            Settings.
                          </div>
                        </div>
                      </div>
                    </Show>
                  </div>

                  {/* Voice Processing & Bitrate */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Voice Processing &amp; Audio Quality
                    </div>

                    <div class="nt98-chip-row">
                      <button
                        type="button"
                        class={`win98-btn ${deviceState().rnnoiseEnabled ? 'win98-btn-green is-active' : ''}`}
                        onClick={() =>
                          updateDeviceState({ rnnoiseEnabled: !deviceState().rnnoiseEnabled })
                        }
                        data-tip-title="Background Noise Removal (RNNoise)"
                        data-tip="Filter out keyboard clicks, PC fans, and background room hum using lightweight RNNoise DSP."
                      >
                        Background Noise Removal (RNNoise):{' '}
                        {deviceState().rnnoiseEnabled ? 'ON' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${deviceState().aecEnabled ? 'win98-btn-green is-active' : ''}`}
                        onClick={() => updateDeviceState({ aecEnabled: !deviceState().aecEnabled })}
                        data-tip-title="Echo Cancellation (AEC)"
                        data-tip="Prevent sound from your speakers from echoing back into your microphone."
                      >
                        Echo Cancellation (AEC): {deviceState().aecEnabled ? 'ON' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${deviceState().agcEnabled ? 'win98-btn-green is-active' : ''}`}
                        onClick={() => updateDeviceState({ agcEnabled: !deviceState().agcEnabled })}
                        data-tip-title="Auto Volume Leveling (AGC)"
                        data-tip="Automatically keep your voice at a steady, comfortable volume without clipping."
                      >
                        Auto Volume Leveling (AGC): {deviceState().agcEnabled ? 'ON' : 'OFF'}
                      </button>
                    </div>

                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'margin-top': '2px' }}>
                      Audio Quality Bitrate (Current: <strong style={{ color: 'var(--nt98-ui-text, #dedede)' }}>{deviceState().voiceBitrateKbps} kbps</strong>):
                    </div>

                    <div class="nt98-chip-row">
                      <For each={VOICE_BITRATE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().voiceBitrateKbps === preset.kbps ? 'win98-btn-green is-active' : ''}`}
                            onClick={() => updateDeviceState({ voiceBitrateKbps: preset.kbps })}
                            data-tip-title={`Audio Quality: ${preset.label}`}
                            data-tip={`${preset.sub} — sets Opus voice encoding target to ${preset.kbps} kbps.`}
                          >
                            {preset.label} ({preset.sub})
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 3: SCREEN SHARE
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'screenshare'}>
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Uncapped Screen Share Quality (No Paywalls)
                    </div>

                    {/* Resolution */}
                    <div>
                      <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'margin-bottom': '5px' }}>
                        Capture Resolution
                      </div>
                      <div class="nt98-chip-row">
                        <For each={SCREEN_RES_PRESETS}>
                          {(preset) => {
                            const active = () =>
                              screenShareConfig().width === preset.w &&
                              screenShareConfig().height === preset.h;
                            return (
                              <button
                                type="button"
                                class={`win98-btn ${active() ? 'win98-btn-green is-active' : ''}`}
                                onClick={() =>
                                  void applyUncappedScreenShare({
                                    ...screenShareConfig(),
                                    width: preset.w,
                                    height: preset.h,
                                  })
                                }
                                data-tip-title={`Resolution: ${preset.label}`}
                                data-tip={`Stream your screen at ${preset.w}×${preset.h} (${preset.sub}).`}
                              >
                                {preset.label} ({preset.sub})
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </div>

                    {/* Frame Rate */}
                    <div>
                      <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'margin-bottom': '5px' }}>
                        Frame Rate
                      </div>
                      <div class="nt98-chip-row">
                        <For each={SCREEN_FPS_PRESETS}>
                          {(fps) => (
                            <button
                              type="button"
                              class={`win98-btn ${screenShareConfig().fps === fps ? 'win98-btn-green is-active' : ''}`}
                              onClick={() =>
                                void applyUncappedScreenShare({
                                  ...screenShareConfig(),
                                  fps,
                                  uncapped_vrr: false,
                                })
                              }
                              data-tip-title={`Frame Rate: ${fps} FPS`}
                              data-tip={`Capture and transmit screen share video at ${fps} frames per second.`}
                            >
                              {fps} FPS
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    {/* Hardware Encoder */}
                    <div>
                      <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'margin-bottom': '5px' }}>
                        Hardware Video Encoder
                      </div>
                      <div class="nt98-chip-row">
                        {(
                          [
                            { id: 'Av1Hw', label: 'AV1 (Hardware)', tip: 'Best quality per megabit on RTX 40/50, RX 7000+, Intel Arc, and M3+.' },
                            { id: 'HevcHw', label: 'HEVC / H.265 (Hardware)', tip: 'Broad hardware support with crisp 10-bit color and low GPU load.' },
                            { id: 'Vp9Hw', label: 'VP9 (Hardware)', tip: 'Wide cross-platform compatibility across Linux VAAPI, macOS, and Android.' },
                          ] as ReadonlyArray<{ id: VideoCodecHw; label: string; tip: string }>
                        ).map((enc) => (
                          <button
                            type="button"
                            class={`win98-btn ${screenShareConfig().codec === enc.id ? 'win98-btn-green is-active' : ''}`}
                            onClick={() =>
                              void applyUncappedScreenShare({
                                ...screenShareConfig(),
                                codec: enc.id,
                              })
                            }
                            data-tip-title={`Encoder: ${enc.label}`}
                            data-tip={enc.tip}
                          >
                            {enc.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Bitrate Slider */}
                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Video Bitrate:</span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={2000}
                        max={80000}
                        step={1000}
                        value={screenShareConfig().target_bitrate_kbps}
                        onInput={(e) =>
                          void applyUncappedScreenShare({
                            ...screenShareConfig(),
                            target_bitrate_kbps: Number(e.currentTarget.value),
                          })
                        }
                        data-tip-title="Screen Share Bitrate"
                        data-tip="Set target video bandwidth (higher Mbps preserves razor-sharp game detail and fine text)."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text, #dedede)' }}>
                        {(screenShareConfig().target_bitrate_kbps / 1000).toFixed(1)} Mbps
                      </strong>
                    </div>

                    {/* System / Game Audio Toggle + Full Launcher */}
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                        'padding-top': '4px',
                      }}
                    >
                      <button
                        type="button"
                        class={`win98-btn ${systemAudioEnabled() ? 'win98-btn-green is-active' : ''}`}
                        onClick={toggleSystemAudioShare}
                        data-tip-title="Share System / Game Audio"
                        data-tip="Include desktop or per-app game sound alongside your screen share video."
                      >
                        Share System/Game Audio: {systemAudioEnabled() ? 'ON' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '6px 12px', 'font-weight': '700' }}
                        onClick={() => {
                          closeSettingsModal();
                          setScreenShareModalOpen(true);
                        }}
                        data-tip-title="Open Full Screen Share Launcher"
                        data-tip="Open the full Uncapped Screen Share modal to start streaming or tweak advanced VRR/4:4:4 options."
                      >
                        [Open Full Screen Share Launcher]
                      </button>
                    </div>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 4: APPEARANCE
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'appearance'}>
                  {/* Global UI Scale (80% – 150%) + Scale-Aware Panel Minimums */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Global UI Scale (80% – 150%)
                    </div>

                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>UI Zoom Scale:</span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={80}
                        max={150}
                        step={5}
                        value={Math.round(uiScale() * 100)}
                        onInput={(e) => setUiScale(Number(e.currentTarget.value) / 100)}
                        data-tip-title="Global UI Scale"
                        data-tip="Proportionally scale all AGORA98 panels, text, controls, and minimum panel bounds between 80% and 150%."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent, #2bd968)' }}>
                        {Math.round(uiScale() * 100)}%
                      </strong>
                    </div>

                    <div class="nt98-chip-row">
                      <For each={UI_SCALE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={`win98-btn ${Math.abs(uiScale() - preset) < 0.01 ? 'win98-btn-green is-active' : ''}`}
                            onClick={() => setUiScale(preset)}
                            data-tip-title={`Set UI Scale to ${Math.round(preset * 100)}%`}
                            data-tip={`Apply ${Math.round(preset * 100)}% global UI scale and recalculate scale-aware panel minimums.`}
                          >
                            {Math.round(preset * 100)}%
                          </button>
                        )}
                      </For>
                    </div>

                    <div
                      class="win98-inset"
                      style={{
                        padding: '6px 8px',
                        'background-color': 'var(--nt98-ui-bg, #060606)',
                        'font-size': '11px',
                        color: 'var(--nt98-ui-muted, #8a8a8a)',
                      }}
                    >
                      Scale-Aware Panel Minimums:{' '}
                      <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                        Sidebar ≥ {scaledMinBounds().sidebarMinW}px · Center ≥ {scaledMinBounds().centerMinW}px · Right ≥ {scaledMinBounds().rightMinW}px · Video Stage ≥ {scaledMinBounds().stageVideoMinH}px
                      </code>
                    </div>
                  </div>

                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}>
                      Workspace Docking Layout Preset
                    </div>
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      Current preset: {String(layoutConfig().preset)}
                    </div>
                    <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                      <For
                        each={[
                          ['discord', 'Classic Discord'],
                          ['streamer', 'Streamer / Stage Split'],
                          ['studio', 'Pro Studio All-Panels'],
                          ['compact', 'Compact Focus'],
                        ] as ReadonlyArray<readonly [string, string]>}
                      >
                        {([id, label]) => (
                          <button
                            type="button"
                            class={`win98-btn ${String(layoutConfig().preset) === id ? 'is-active' : ''}`}
                            onClick={() => applyLayoutPreset(id as WorkspaceLayoutPresetId)}
                          >
                            {label}
                          </button>
                        )}
                      </For>
                      <button type="button" class="win98-btn win98-btn-danger" onClick={() => resetWorkspaceLayout()}>
                        Reset Panel Positions
                      </button>
                    </div>
                  </div>
                  {/* Theme Preset Cards */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Color Theme Presets
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        'grid-template-columns': 'repeat(auto-fit, minmax(240px, 1fr))',
                        gap: '8px',
                      }}
                    >
                      <For each={THEME_PRESET_CARDS}>
                        {(card) => {
                          const selected = () => userPrefs().themePreset === card.id;
                          return (
                            <button
                              type="button"
                              class={`win98-btn ${selected() ? 'is-active' : ''}`}
                              style={{
                                'flex-direction': 'column',
                                'align-items': 'flex-start',
                                'text-align': 'left',
                                padding: '9px 10px',
                                'white-space': 'normal',
                                gap: '5px',
                                border: selected()
                                  ? '1px solid var(--nt98-status-accent, #2bd968)'
                                  : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                              }}
                              onClick={() => updateUserPrefs({ themePreset: card.id })}
                              data-tip-title={`Theme: ${card.title}`}
                              data-tip={card.desc}
                            >
                              <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', width: '100%' }}>
                                <strong style={{ color: 'var(--nt98-ui-text, #dedede)', 'font-size': '12px' }}>
                                  {card.title}
                                </strong>
                                <Show when={card.badge}>
                                  <span
                                    class="nt98-badge"
                                    style={{
                                      'margin-left': 'auto',
                                      color: 'var(--nt98-status-accent, #2bd968)',
                                    }}
                                  >
                                    {card.badge}
                                  </span>
                                </Show>
                              </div>
                              <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'line-height': '1.35' }}>
                                {card.desc}
                              </span>
                              <div style={{ display: 'flex', gap: '4px', 'margin-top': '2px' }}>
                                <For each={card.swatches}>
                                  {(hex) => (
                                    <span
                                      style={{
                                        width: '18px',
                                        height: '8px',
                                        'background-color': hex,
                                        border: '1px solid #383838',
                                        display: 'inline-block',
                                      }}
                                    />
                                  )}
                                </For>
                              </div>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </div>

                  {/* Accent Intensity + Font Sliders + Toggles */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Accent Intensity, Readability &amp; Tooltips
                    </div>

                    <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <span style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)' }}>
                        Green Accent Intensity:
                      </span>
                      {(
                        [
                          { id: 'subtle', label: 'Subtle (Recommended)', tip: 'Calm soft green on status dots and receipts only (~10% of screen).' },
                          { id: 'off', label: 'Off (Neutral Silver)', tip: 'Completely neutral silver/gray UI with zero green accent.' },
                          { id: 'classic', label: 'Classic Terminal', tip: 'Higher-contrast classic retro phosphor green highlights.' },
                        ] as ReadonlyArray<{ id: AccentIntensity; label: string; tip: string }>
                      ).map((acc) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().accentIntensity === acc.id ? 'win98-btn-green is-active' : ''}`}
                          onClick={() => updateUserPrefs({ accentIntensity: acc.id })}
                          data-tip-title={`Accent Intensity: ${acc.label}`}
                          data-tip={acc.tip}
                        >
                          {acc.label}
                        </button>
                      ))}
                    </div>

                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                        Chat History Font Size:
                      </span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={12}
                        max={16}
                        step={1}
                        value={userPrefs().chatFontSizePx}
                        onInput={(e) =>
                          updateUserPrefs({ chatFontSizePx: Number(e.currentTarget.value) })
                        }
                        data-tip-title="Chat History Font Size"
                        data-tip="Scale committed chat message text between 12px and 16px for comfortable reading."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text, #dedede)' }}>
                        {userPrefs().chatFontSizePx} px
                      </strong>
                    </div>

                    <div class="nt98-slider-row">
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                        Live Preview Font Size:
                      </span>
                      <input
                        type="range"
                        class="nt98-range"
                        min={17}
                        max={22}
                        step={1}
                        value={userPrefs().previewFontSizePx}
                        onInput={(e) =>
                          updateUserPrefs({ previewFontSizePx: Number(e.currentTarget.value) })
                        }
                        data-tip-title="Live Preview Font Size"
                        data-tip="Scale the real-time keystroke preview strip between 17px and 22px."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text, #dedede)' }}>
                        {userPrefs().previewFontSizePx} px
                      </strong>
                    </div>

                    <div class="nt98-chip-row">
                      <button
                        type="button"
                        class={`win98-btn ${userPrefs().crispPixelMode ? 'win98-btn-green is-active' : ''}`}
                        onClick={() =>
                          updateUserPrefs({ crispPixelMode: !userPrefs().crispPixelMode })
                        }
                        data-tip-title="Font Rendering Mode"
                        data-tip="Switch between smooth antialiased monospace (easier on modern screens) and retro aliased pixel bitmap rendering."
                      >
                        Font Mode:{' '}
                        {userPrefs().crispPixelMode ? 'Crisp Pixel Bitmap' : 'Smooth Crisp Font'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${userPrefs().showHoverTooltips ? 'win98-btn-green is-active' : ''}`}
                        onClick={() =>
                          updateUserPrefs({ showHoverTooltips: !userPrefs().showHoverTooltips })
                        }
                        data-tip-title="Show Hover Tooltips"
                        data-tip="Show helpful plain-English descriptions whenever you hover over buttons or controls."
                      >
                        Show Hover Tooltips: {userPrefs().showHoverTooltips ? 'ON' : 'OFF'}
                      </button>
                    </div>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 5: SERVERS & NETWORK
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'network'}>
                  {/* Active 24/7 Cloud Relay Card */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                      >
                        Active 24/7 Cloud Relay
                      </span>
                      <span
                        class={`nt98-badge ${relayStatus().mode === 'LIVE' ? 'nt98-badge-green' : 'nt98-badge-amber'}`}
                      >
                        {relayStatus().mode === 'LIVE' ? '● CONNECTED (LIVE)' : '○ STANDBY / OFFLINE'}
                      </span>
                    </div>

                    <div
                      class="win98-inset"
                      style={{
                        padding: '8px 10px',
                        'background-color': 'var(--nt98-ui-bg, #060606)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '5px',
                        'font-size': '11px',
                      }}
                    >
                      <div>
                        <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>Default Cloud Relay: </span>
                        <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                          https://relay.agora98.workers.dev
                        </code>
                      </div>
                      <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                        <span class="nt98-badge">
                          Active URL: {relayStatus().baseUrl || 'Offline Standby'}
                        </span>
                        <span class="nt98-badge">
                          TLS:{' '}
                          {relayStatus().tls || relayStatus().baseUrl?.startsWith('https://')
                            ? 'HTTPS TLS Verified'
                            : 'Local HTTP (E2EE Payload)'}
                        </span>
                        <span class="nt98-badge">
                          RTT:{' '}
                          {relayStatus().rttMs ?? lastRelayProbe()?.rttMs
                            ? `${relayStatus().rttMs ?? lastRelayProbe()?.rttMs} ms`
                            : '—'}
                        </span>
                        <span class="nt98-badge">
                          Direct P2P Peers: {webrtcStats().connectedPeers}
                        </span>
                      </div>
                    </div>

                    {/* Custom Relay URL Input */}
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                      <label
                        for="nt98-custom-relay-url"
                        style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                      >
                        Custom Relay URL
                      </label>
                      <div class="nt98-net-input-row">
                        <input
                          id="nt98-custom-relay-url"
                          type="text"
                          class="nt98-text-input win98-inset"
                          spellcheck={false}
                          style={{ color: 'var(--nt98-ui-text, #dedede)', padding: '6px 8px' }}
                          value={relayUrlInput()}
                          onInput={(e) => setRelayUrlInput(e.currentTarget.value)}
                          placeholder="https://relay.agora98.workers.dev"
                          data-tip-title="Custom Relay URL"
                          data-tip="Enter any self-hosted AGORA98 blind relay URL or use the default 24/7 Cloud Relay."
                        />
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          disabled={relayConnecting()}
                          onClick={() => void handleConnectRelay()}
                          data-tip-title="Test & Connect Relay"
                          data-tip="Probe the relay endpoint for health and latency, then switch your active connection to it."
                        >
                          {relayConnecting() ? '[Connecting...]' : '[Test & Connect]'}
                        </button>
                      </div>

                      <div class="nt98-chip-row">
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() => void handleConnectRelay(RELAY_PRESET_URLS.CLOUD_DEFAULT)}
                          data-tip-title="Use 24/7 Cloud Relay"
                          data-tip="Switch back to the built-in free global Cloudflare edge relay."
                        >
                          [Use 24/7 Cloud Relay]
                        </button>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() => {
                            closeSettingsModal();
                            setRelayModalOpen(true);
                          }}
                          data-tip-title="Open Advanced Invite & Relay Manager"
                          data-tip="Open the full Network modal to manage 256-bit workspace keys, STUN/WebRTC telemetry, and raw invite URIs."
                        >
                          [Open Advanced Invite &amp; Relay Manager]
                        </button>
                      </div>

                      <Show when={relayNotice()}>
                        {(msg) => (
                          <div style={{ 'font-size': '11px', color: 'var(--nt98-status-accent, #2bd968)' }}>
                            {msg()}
                          </div>
                        )}
                      </Show>
                    </div>
                  </div>

                  {/* 1-Click Private Local Relay */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Private Local LAN Relay (Optional)
                    </div>
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      Want to host a zero-storage relay right on this PC for LAN gaming? Click below
                      to start or check <code>http://127.0.0.1:4198</code>.
                    </div>
                    <div class="nt98-chip-row">
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        disabled={localRelayBusy()}
                        onClick={() => void handleOneClickLocalRelay()}
                        data-tip-title="1-Click Setup Private Local Relay"
                        data-tip="Check or launch a private zero-plaintext relay on your local machine (127.0.0.1:4198)."
                      >
                        {localRelayBusy()
                          ? '[Setting Up Local Relay...]'
                          : '[1-Click Setup Private Local Relay]'}
                      </button>

                      <Show when={localRelayInfo()?.running}>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() =>
                            void handleConnectRelay(
                              localRelayInfo()?.localEndpoint || RELAY_PRESET_URLS.LOCALHOST,
                            )
                          }
                          data-tip-title="Connect to Local Relay"
                          data-tip="Switch your active relay connection to your newly started local relay."
                        >
                          [Connect to {localRelayInfo()?.localEndpoint}]
                        </button>
                      </Show>
                    </div>

                    <Show when={localRelayInfo()}>
                      {(st) => (
                        <div class={`nt98-rbac-verdict ${st().running ? 'is-ok' : ''}`}>
                          <strong>{st().running ? '✓ READY: ' : 'INFO: '}</strong>
                          {st().detail}
                        </div>
                      )}
                    </Show>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 6: GAMING & PERFORMANCE
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'gaming'}>
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                    >
                      Zero-Lag Gaming Mode &amp; Live Resource Budget
                    </div>

                    {/* Live RAM / CPU / GPU Readout */}
                    <div
                      style={{
                        display: 'grid',
                        'grid-template-columns': 'repeat(auto-fit, minmax(150px, 1fr))',
                        gap: '8px',
                      }}
                    >
                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg, #060606)' }}
                      >
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          MEMORY (RAM)
                        </div>
                        <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--nt98-ui-text, #dedede)' }}>
                          {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB
                        </div>
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Core {runtimeTelemetry().rust_core_mb.toFixed(1)} MB · UI {runtimeTelemetry().webview_mb.toFixed(1)} MB
                        </div>
                      </div>

                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg, #060606)' }}
                      >
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          CPU USAGE
                        </div>
                        <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--nt98-status-accent, #2bd968)' }}>
                          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
                        </div>
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Target &lt;0.5% in game
                        </div>
                      </div>

                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg, #060606)' }}
                      >
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          GPU COMPOSITOR
                        </div>
                        <div style={{ 'font-size': '16px', 'font-weight': '700', color: 'var(--nt98-ui-text, #dedede)' }}>
                          {runtimeTelemetry().gpu_compositor_pct.toFixed(1)}%
                        </div>
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          0 B Disk Cache
                        </div>
                      </div>
                    </div>

                    {/* Gaming Toggles */}
                    <div class="nt98-chip-row">
                      <button
                        type="button"
                        class={`win98-btn ${traySuspended() ? 'win98-btn-amber is-active' : 'win98-btn-green'}`}
                        onClick={() => void toggleTraySuspension()}
                        data-tip-title="Minimize-to-Tray Zero-GPU Suspension"
                        data-tip="Pause all UI rendering and CSS animations for 0.0% GPU overhead while playing fullscreen games (voice stays connected)."
                      >
                        Minimize-to-Tray Zero-GPU Suspension: {traySuspended() ? 'ACTIVE' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${userPrefs().reduceAnimations ? 'win98-btn-green is-active' : ''}`}
                        onClick={() =>
                          updateUserPrefs({ reduceAnimations: !userPrefs().reduceAnimations })
                        }
                        data-tip-title="Reduce Animations"
                        data-tip="Disable slide and dot transitions for maximum responsiveness and zero visual motion."
                      >
                        Reduce Animations: {userPrefs().reduceAnimations ? 'ON' : 'OFF'}
                      </button>
                    </div>

                    {/* Close Button Behavior Toggle — DEFAULT OFF */}
                    <div
                      class="win98-inset"
                      style={{
                        padding: '10px',
                        'background-color': 'var(--nt98-ui-bg, #060606)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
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
                        <strong style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)' }}>
                          Close [×] Minimizes to System Tray (0% GPU Gaming Mode) — DEFAULT OFF
                        </strong>
                        <button
                          type="button"
                          class={`win98-btn ${closeToTrayEnabled() ? 'win98-btn-green is-active' : ''}`}
                          aria-pressed={closeToTrayEnabled()}
                          onClick={() => void setCloseToTrayPreference(!closeToTrayEnabled())}
                          data-tip-title="Close Button Behavior"
                          data-tip="Toggle whether clicking the window Close [×] or macOS Red button exits AGORA98 immediately (OFF) or hides to the system tray (ON)."
                        >
                          {closeToTrayEnabled() ? '[ON — Minimize to Tray]' : '[OFF — Quit App Immediately]'}
                        </button>
                      </div>
                      <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)', 'line-height': '1.4' }}>
                        When <strong>OFF (default)</strong>, clicking <code>×</code> or the macOS Red traffic light exits AGORA98 immediately. When <strong>ON</strong>, clicking <code>×</code> suspends the WebView to the system tray (0% GPU) while keeping encrypted voice rooms alive.
                      </div>
                    </div>
                  </div>

                  {/* Collapsible Advanced Diagnostics */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      padding: '6px 10px',
                    }}
                  >
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ width: '100%', 'justify-content': 'space-between', padding: '5px 8px' }}
                      onClick={() => setDiagOpen((v) => !v)}
                      data-tip-title="Advanced Diagnostics"
                      data-tip="Show developer inspection tools like the MLS Crypto & Wire Inspector and solo Demo Bot toggle."
                    >
                      <span>Advanced Diagnostics</span>
                      <span>{diagOpen() ? '▲ Hide' : '▼ Expand'}</span>
                    </button>

                    <Show when={diagOpen()}>
                      <div class="nt98-chip-row" style={{ 'margin-top': '8px' }}>
                        <button
                          type="button"
                          class="win98-btn"
                          onClick={() => {
                            closeSettingsModal();
                            setCryptoModalOpen(true);
                          }}
                          data-tip-title="Open Crypto & Wire Inspector"
                          data-tip="Inspect live MLS encryption epochs, 16-byte blind routing tags, and zero-plaintext relay proof."
                        >
                          [Open Crypto &amp; Wire Inspector]
                        </button>

                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().demoBotEnabled ? 'win98-btn-green is-active' : ''}`}
                          onClick={() => toggleInteractiveDemoBot()}
                          data-tip-title="Toggle Interactive Demo Bot"
                          data-tip="Enable or disable local simulated peer typing messages for solo testing."
                        >
                          [Toggle Interactive Demo Bot: {userPrefs().demoBotEnabled ? 'ON' : 'OFF'}]
                        </button>
                      </div>
                    </Show>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 7: UPDATES & ABOUT
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'updates'}>
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    {/* Prominent AGORA98 version Header */}
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '10px',
                        'flex-wrap': 'wrap',
                        padding: '10px 12px',
                        'background-color': 'var(--nt98-ui-bg, #060606)',
                        border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      }}
                    >
                      <div>
                        <div
                          style={{
                            'font-size': '18px',
                            'font-weight': '700',
                            color: 'var(--nt98-ui-text, #dedede)',
                            'letter-spacing': '0.5px',
                          }}
                        >
                          AGORA98 v{APP_VERSION}
                        </div>
                        <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Zero-Trust Retro Console • End-to-End Encrypted Chat, Voice &amp; Uncapped Screen Share
                        </div>
                      </div>

                      <Show
                        when={updateCheckState()}
                        fallback={
                          <span class="nt98-badge">Not Checked Yet</span>
                        }
                      >
                        {(st) => (
                          <Show
                            when={!st().error}
                            fallback={
                              <span class="nt98-badge nt98-badge-amber">Check Offline / Retry</span>
                            }
                          >
                            <span
                              class={`nt98-badge ${st().updateAvailable ? 'nt98-badge-amber' : 'nt98-badge-green'}`}
                            >
                              {st().updateAvailable
                                ? `Update v${st().latestVersion} Available`
                                : `✓ Up to date (v${st().currentVersion})`}
                            </span>
                          </Show>
                        )}
                      </Show>
                    </div>

                    {/* Auto-Check Checkbox & Check Now */}
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '10px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        style={{
                          display: 'inline-flex',
                          'align-items': 'center',
                          gap: '6px',
                          'font-size': '12px',
                          cursor: 'pointer',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                        data-tip-title="Auto-Check Updates"
                        data-tip="Automatically check GitHub Releases for new AGORA98 versions when the app starts."
                      >
                        <input
                          type="checkbox"
                          checked={userPrefs().autoCheckUpdates}
                          onChange={(e) =>
                            updateUserPrefs({ autoCheckUpdates: e.currentTarget.checked })
                          }
                        />
                        <span>Automatically check for updates on startup</span>
                      </label>

                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        disabled={updateChecking()}
                        onClick={() => void runAppUpdateCheck()}
                        data-tip-title="Check for Updates Now"
                        data-tip="Contact GitHub Releases to check if a newer AGORA98 installer is available."
                      >
                        {updateChecking() ? '[Checking for Updates...]' : '[Check for Updates Now]'}
                      </button>
                    </div>

                    {/* Update Error Notice */}
                    <Show when={updateCheckState()?.error}>
                      {(err) => (
                        <div class="nt98-rbac-verdict is-denied">
                          <strong>[UPDATE CHECK]</strong> {err()}
                        </div>
                      )}
                    </Show>

                    {/* Release Notes Box */}
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Release Notes{' '}
                        {updateCheckState()?.latestVersion
                          ? `(v${updateCheckState()!.latestVersion} · ${updateCheckState()!.platformLabel})`
                          : `(v${APP_VERSION})`}
                      </span>
                      <div
                        class="win98-inset"
                        style={{
                          padding: '8px 10px',
                          'max-height': '145px',
                          'overflow-y': 'auto',
                          'background-color': 'var(--nt98-ui-bg, #060606)',
                          'font-size': '11px',
                          'line-height': '1.45',
                          'white-space': 'pre-wrap',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                      >
                        {updateCheckState()?.releaseNotes ||
                          `AGORA98 v${APP_VERSION}\n• Refined Win98 Silver & Gunmetal Charcoal theme\n• Hardware Microphone, Speaker & Camera testbench in Settings\n• 1-Click Server Creation, Joining & Auto-Verify Wizard\n• Built-in GitHub Releases Auto-Updater with SHA-256 verification`}
                      </div>
                    </div>

                    {/* 1-Click Download & Install Update + Releases Page Link */}
                    <div style={{ display: 'flex', gap: '8px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '6px 12px', 'font-weight': '700' }}
                        disabled={installingUpdate() || updateChecking()}
                        onClick={() => void handleInstallOrDownload()}
                        data-tip-title="1-Click Download & Install Update"
                        data-tip="Download the verified installer for your operating system (with SHA-256 checksum verification when available)."
                      >
                        {installingUpdate()
                          ? '[Downloading Update...]'
                          : '[1-Click Download & Install Update]'}
                      </button>

                      <a
                        href={updateCheckState()?.releaseUrl || GITHUB_LATEST_RELEASE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="win98-btn"
                        style={{ 'text-decoration': 'none' }}
                        data-tip-title="Open GitHub Releases Page"
                        data-tip="Open the official AGORA98 GitHub Releases page in your web browser."
                      >
                        [View All Releases on GitHub]
                      </a>
                    </div>

                    <Show when={installFeedback()}>
                      {(fb) => (
                        <div class={`nt98-rbac-verdict ${fb().ok ? 'is-ok' : 'is-denied'}`}>
                          <strong>
                            {fb().ok ? '✓ UPDATE ACTION: ' : '[UPDATE ERROR] '}
                          </strong>
                          {fb().actionTaken}
                          {fb().verifiedSha256 ? ' (SHA-256 verified)' : ''}
                        </div>
                      )}
                    </Show>
                  </div>
                </Match>
              </Switch>
            </div>
          </div>

          {/* Bottom Bar */}
          <div
            class="win98-outset-thin"
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              padding: '6px 10px',
              'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi, #383838)',
            }}
          >
            <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
              Changes save automatically unless marked with a Save button.
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={{ padding: '5px 14px', 'font-weight': '700' }}
              onClick={closeSettingsModal}
              data-tip-title="Close Settings"
              data-tip="Return to the main AGORA98 window."
            >
              [Done]
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};
