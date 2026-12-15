import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  batch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from 'solid-js';
import { installOrDownloadUpdate } from '../bridge/autoUpdater';
import { callTelemetryLogger } from '../bridge/callTelemetryLogger';
import { deviceManager } from '../bridge/deviceManager';
import { identityVaultApi } from '../bridge/identityVault';
import { ipcOneClickSetupLocalRelay } from '../bridge/tauriIpc';
import { DEFAULT_WEBRTC_STUN_SERVERS } from '../bridge/webrtcPeerMesh';
import { MediaStreamVideo } from './MediaStreamVideo';
import { QrMatrixSvg } from './QrMatrixSvg';
import { QrScannerInput } from './QrScannerInput';
import {
  type EcoModePreference,
  getEcoModePreference,
  isEcoModeActive,
  setEcoModePref,
} from './ecoModeHelper';
import {
  RELAY_PRESET_URLS,
  activeChannel,
  activeMlsExporters,
  activeNotificationMuteList,
  applyLayoutPreset,
  availableCameras,
  availableMics,
  availableSpeakers,
  callActive,
  cancelSecondDevicePairing,
  clearNotificationMute,
  closeSettingsModal,
  closeToTrayEnabled,
  connectToRelayEndpoint,
  deviceState,
  exportIdentityBackupJson,
  getConfiguredRelayEndpoint,
  hasCompletedProfileSetup,
  importIdentityBackupJson,
  isMobileViewport,
  lastRelayProbe,
  layoutConfig,
  localCameraStream,
  mediaEncryptionMode,
  myFriendInviteUri,
  notificationPrefs,
  openSettingsModal,
  profileSetupModalOpen,
  refreshHardwareDevices,
  rehydrateStoreFromStorage,
  relayPoolStatuses,
  relayStatus,
  resetWorkspaceLayout,
  runAppUpdateCheck,
  runtimeTelemetry,
  saveUserProfile,
  scaledMinBounds,
  secondDevicePairingState,
  sendSecondDeviceTransferBundle,
  setCloseToTrayPreference,
  setCryptoModalOpen,
  setSidetoneEnabled,
  settingsActiveTab,
  settingsModalOpen,
  setUiScale,
  sidetoneEnabled,
  socialRelaySlotStatus,
  toggleInteractiveDemoBot,
  toggleTraySuspension,
  traySuspended,
  tryParseSecondDevicePairUri,
  uiScale,
  updateCheckState,
  updateChecking,
  updateDeviceState,
  updateNotificationPrefs,
  updateUserPrefs,
  userPrefs,
  userProfile,
  webrtcCallTelemetry,
  webrtcStats,
} from '../state/consoleStore';
import {
  getSystemNotificationPermission,
  playCallRingBurst,
  playFriendRequestChime,
  playMessageNotificationChime,
  requestSystemNotificationPermission,
} from '../state/notificationEngine';
import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
  type AccentIntensity,
  type CallTelemetryEvent,
  type LocalRelaySetupStatus,
  type NotificationSoundPolicy,
  type SettingsTabId,
  type ThemePresetId,
  type UserPresenceStatus,
  type WorkspaceLayoutPresetId,
} from '../types/nt98';
import {
  NT98_AVATAR_SWATCHES,
  Nt98Icon,
} from './Nt98Icons';
import { StreamingStudioPanel } from './StreamingStudioPanel';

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
    label: 'Streaming Studio',
    tip: 'Personalize 1080p60–4K240 streaming, HDR10/HLG color, bitrate/data limits & entailments, encoder sliders, latency buffer, and 510 kbps soundshare.',
  },
  {
    id: 'appearance',
    code: '04',
    label: 'Appearance',
    tip: 'Pick your color theme, accent intensity, chat font sizes, font smoothing, and tooltips.',
  },
  {
    id: 'notifications',
    code: '05',
    label: 'Notifications',
    tip: 'Configure message chimes, incoming call ringtones, friend request alerts, OS background notifications, DND/Invisible silence, and active mutes.',
  },
  {
    id: 'network',
    code: '06',
    label: 'Servers & Network',
    tip: 'Check the 24/7 Cloud Relay status, connect a custom relay, or set up a private local relay.',
  },
  {
    id: 'gaming',
    code: '07',
    label: 'Gaming & Performance',
    tip: 'Enable zero-GPU tray suspension, reduce animations, view live RAM/CPU/GPU usage, and open diagnostics.',
  },
  {
    id: 'updates',
    code: '08',
    label: 'Updates & About',
    tip: 'Check for new AGORA98 releases, review release notes, and install updates in 1 click.',
  },
] as const;

const PRESENCE_STATUS_OPTIONS: ReadonlyArray<{
  id: UserPresenceStatus;
  label: string;
  color: string;
  tip: string;
}> = [
  {
    id: 'online',
    label: 'Online',
    color: 'var(--nt98-status-accent)',
    tip: 'Show as active and available for chats and calls.',
  },
  { id: 'idle', label: 'Idle', color: 'var(--nt98-status-warn)', tip: 'Show as away / idle.' },
  {
    id: 'dnd',
    label: 'Do Not Disturb',
    color: 'var(--nt98-status-danger)',
    tip: 'Show Do Not Disturb status to friends and servers.',
  },
  {
    id: 'invisible',
    label: 'Invisible',
    color: 'var(--nt98-ui-dim)',
    tip: 'Appear offline while still reading encrypted channels.',
  },
] as const;

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

const UI_SCALE_PRESETS = [0.8, 0.9, 1.0, 1.15, 1.25, 1.5] as const;

const VOICE_BITRATE_PRESETS = [
  { kbps: 64, label: '64 kbps', sub: 'Low Data' },
  { kbps: 128, label: '128 kbps', sub: 'Crisp Voice' },
  { kbps: 256, label: '256 kbps', sub: 'High Fidelity' },
  { kbps: 510, label: '510 kbps', sub: 'Uncompressed-Grade Studio Stereo' },
] as const;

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
    swatches: ['#0c0a06', '#e0d6c2', '#e0a630'],
  },
  {
    id: 'cyan',
    title: 'Muted Cyan',
    desc: 'Cool slate-cyan accents paired with soft terminal silver.',
    swatches: ['#070b0d', '#d8e3e8', '#38c6d9'],
  },
] as const;

const MOBILE_TOUCH_MIN = 'var(--nt98-mobile-touch-min, 48px)';
const MOBILE_TOUCH_GAP = 'var(--nt98-mobile-touch-gap, 8px)';

const VOICE_UX_STORAGE_KEY = 'nt98.voice_ux.v1';
const PTT_RELEASE_DELAY_OPTIONS = [0, 100, 200, 350, 500] as const;

interface VoiceUxPrefs {
  inputMode: 'vad' | 'ptt';
  pttKeyCode: string;
  pttReleaseDelayMs: number;
  cueJoin: boolean;
  cueLeave: boolean;
  cueMute: boolean;
}

const DEFAULT_VOICE_UX_PREFS: VoiceUxPrefs = {
  inputMode: 'vad',
  pttKeyCode: 'KeyV',
  pttReleaseDelayMs: 200,
  cueJoin: true,
  cueLeave: true,
  cueMute: true,
};

function loadVoiceUxPrefs(): VoiceUxPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_VOICE_UX_PREFS };
  try {
    const raw = window.localStorage.getItem(VOICE_UX_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_VOICE_UX_PREFS };
    const parsed = JSON.parse(raw) as (Partial<VoiceUxPrefs> & {
      pttEnabled?: boolean;
      pttKey?: string;
      retroCuesEnabled?: boolean;
    }) | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_VOICE_UX_PREFS };
    const inputMode: 'vad' | 'ptt' =
      parsed.inputMode === 'ptt' || (parsed.inputMode === undefined && parsed.pttEnabled === true)
        ? 'ptt'
        : 'vad';
    const rawKey =
      typeof parsed.pttKeyCode === 'string' && parsed.pttKeyCode.trim().length > 0
        ? parsed.pttKeyCode.trim()
        : typeof parsed.pttKey === 'string' && parsed.pttKey.trim().length > 0
          ? parsed.pttKey.trim()
          : DEFAULT_VOICE_UX_PREFS.pttKeyCode;
    const delayNum = Number(parsed.pttReleaseDelayMs);
    const pttReleaseDelayMs =
      Number.isFinite(delayNum) && delayNum >= 0 && delayNum <= 5000
        ? Math.round(delayNum)
        : DEFAULT_VOICE_UX_PREFS.pttReleaseDelayMs;
    const fallbackCue = typeof parsed.retroCuesEnabled === 'boolean' ? parsed.retroCuesEnabled : true;
    return {
      inputMode,
      pttKeyCode: rawKey,
      pttReleaseDelayMs,
      cueJoin: typeof parsed.cueJoin === 'boolean' ? parsed.cueJoin : fallbackCue,
      cueLeave: typeof parsed.cueLeave === 'boolean' ? parsed.cueLeave : fallbackCue,
      cueMute: typeof parsed.cueMute === 'boolean' ? parsed.cueMute : fallbackCue,
    };
  } catch {
    return { ...DEFAULT_VOICE_UX_PREFS };
  }
}

function formatKeyCodeFriendly(code: string): string {
  if (!code) return 'V';
  if (code === 'Space') return 'Space';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad(.+)$/.test(code)) return `Numpad ${code.slice(6)}`;
  const special: Record<string, string> = {
    ShiftLeft: 'Left Shift',
    ShiftRight: 'Right Shift',
    ControlLeft: 'Left Ctrl',
    ControlRight: 'Right Ctrl',
    AltLeft: 'Left Alt',
    AltRight: 'Right Alt',
    MetaLeft: 'Left Meta',
    MetaRight: 'Right Meta',
    CapsLock: 'Caps Lock',
    Backquote: 'Backquote (`)',
    Minus: 'Minus (-)',
    Equal: 'Equals (=)',
    BracketLeft: 'Left Bracket ([)',
    BracketRight: 'Right Bracket (])',
    Backslash: 'Backslash (\\)',
    Semicolon: 'Semicolon (;)',
    Quote: "Quote (')",
    Comma: 'Comma (,)',
    Period: 'Period (.)',
    Slash: 'Slash (/)',
  };
  if (special[code]) return special[code];
  return code.replace(/([a-z])([A-Z0-9])/g, '$1 $2');
}

interface AndroidDownloadBridgeLike {
  saveRecoveryKitToDownloads?: (filename: string, base64: string) => unknown;
  shareRecoveryKit?: (filename: string, content: string) => unknown;
  installPendingApk?: () => unknown;
}

type ApkUpdatePhase =
  | 'starting'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'permission_required'
  | 'done'
  | 'error';

interface ApkUpdateProgressDetail {
  phase: ApkUpdatePhase;
  receivedBytes?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  percent?: number;
  message?: string;
  error?: string;
}

const APK_PROGRESS_SEGMENT_INDICES = Array.from({ length: 20 }, (_, idx) => idx);

function computeApkProgressPct(p: ApkUpdateProgressDetail): number {
  if (
    p.phase === 'verifying' ||
    p.phase === 'ready' ||
    p.phase === 'installing' ||
    p.phase === 'permission_required' ||
    p.phase === 'done'
  ) {
    return 100;
  }
  if (p.phase === 'starting') {
    return 0;
  }
  if (p.phase === 'downloading') {
    if (
      typeof p.totalBytes === 'number' &&
      p.totalBytes > 0 &&
      typeof p.receivedBytes === 'number'
    ) {
      return Math.max(0, Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100)));
    }
    if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
      return Math.max(0, Math.min(100, Math.round(p.percent)));
    }
    return 0;
  }
  if (
    typeof p.totalBytes === 'number' &&
    p.totalBytes > 0 &&
    typeof p.receivedBytes === 'number'
  ) {
    return Math.max(0, Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100)));
  }
  if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
    return Math.max(0, Math.min(100, Math.round(p.percent)));
  }
  return 0;
}

function formatApkPhaseText(p: ApkUpdateProgressDetail): string {
  switch (p.phase) {
    case 'starting':
      return p.message || 'Starting verified APK download...';
    case 'downloading': {
      if (p.message) return p.message;
      const pct = computeApkProgressPct(p);
      if (
        typeof p.receivedBytes === 'number' &&
        typeof p.totalBytes === 'number' &&
        p.totalBytes > 0
      ) {
        const rxMb = (p.receivedBytes / (1024 * 1024)).toFixed(1);
        const totMb = (p.totalBytes / (1024 * 1024)).toFixed(1);
        return `Downloading APK... ${pct}% (${rxMb} / ${totMb} MB)`;
      }
      if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
        return `Downloading APK... ${pct}%`;
      }
      return 'Downloading APK...';
    }
    case 'verifying':
      return p.message || 'SHA-256 verifying...';
    case 'ready':
      return p.message || 'Verified APK ready to install (100%)';
    case 'permission_required':
      return (
        p.message ||
        'Allow "Install unknown apps" for AGORA98, then tap Install Verified Update'
      );
    case 'installing':
      return p.message || 'Handing verified APK to Android PackageInstaller...';
    case 'done':
      return p.message || 'Verified APK handed off to Android installer (100%)';
    case 'error':
    default:
      return p.error || p.message || 'Update error — verification or download failed';
  }
}

function getAndroidDownloadBridge(): AndroidDownloadBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __NT98_ANDROID__?: AndroidDownloadBridgeLike };
  return w.__NT98_ANDROID__ && typeof w.__NT98_ANDROID__ === 'object'
    ? w.__NT98_ANDROID__
    : null;
}

function generateRecoveryKey24Words(): string {
  return identityVaultApi.generateRecoveryCode24Words();
}

function saveFileAndroidOrBlob(filename: string, content: string, mimeType: string): void {
  if (identityVaultApi.saveRecoveryKitFile(filename, content)) {
    return;
  }
  if (typeof document !== 'undefined') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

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
  let dialogRef: HTMLDivElement | undefined;

  // Tab 1: My Profile state
  const [profName, setProfName] = createSignal<string>('');
  const [profHandle, setProfHandle] = createSignal<string>('');
  const [profStatus, setProfStatus] = createSignal<string>('');
  const [profBio, setProfBio] = createSignal<string>('');
  const [profPresence, setProfPresence] = createSignal<UserPresenceStatus>('online');
  const [profColor, setProfColor] = createSignal<string>('#2bd968');
  const [profileNotice, setProfileNotice] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copiedIdTag, setCopiedIdTag] = createSignal<string | null>(null);
  const [importPanelOpen, setImportPanelOpen] = createSignal<boolean>(true);
  const [importJsonText, setImportJsonText] = createSignal<string>('');
  const [recoveryPassphrase, setRecoveryPassphrase] = createSignal<string>('');
  const [showRecoveryPassphrase, setShowRecoveryPassphrase] = createSignal<boolean>(false);
  const [recoveryBusy, setRecoveryBusy] = createSignal<boolean>(false);
  const [recoveryNotice, setRecoveryNotice] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [pairUriInput, setPairUriInput] = createSignal<string>('');
  const parsedPairUri = createMemo(() => tryParseSecondDevicePairUri(pairUriInput()));
  const [pairBusy, setPairBusy] = createSignal<boolean>(false);
  const [copiedXferUri, setCopiedXferUri] = createSignal<boolean>(false);

  // Tab 2: Voice, Audio & Camera testbench + Voice UX state
  const [refreshingDevices, setRefreshingDevices] = createSignal<boolean>(false);
  const [deviceStatusNote, setDeviceStatusNote] = createSignal<string | null>(null);
  const [micTestActive, setMicTestActive] = createSignal<boolean>(false);
  const [micRmsPct, setMicRmsPct] = createSignal<number>(0);
  const [micPeakPct, setMicPeakPct] = createSignal<number>(0);
  let stopMicTestFn: (() => void) | null = null;

  const [speakerTestBusy, setSpeakerTestBusy] = createSignal<boolean>(false);
  const [speakerTestNote, setSpeakerTestNote] = createSignal<string | null>(null);

  const [cameraPreviewActive, setCameraPreviewActive] = createSignal<boolean>(false);
  const [cameraPreviewStream, setCameraPreviewStream] = createSignal<MediaStream | null>(null);
  const [cameraPreviewError, setCameraPreviewError] = createSignal<string | null>(null);

  const [voiceUxPrefs, setVoiceUxPrefs] = createSignal<VoiceUxPrefs>(loadVoiceUxPrefs());
  const [pttCapturing, setPttCapturing] = createSignal<boolean>(false);

  // Tab 5: Servers & Network state
  const [relayUrlInput, setRelayUrlInput] = createSignal<string>(RELAY_PRESET_URLS.CLOUD_DEFAULT);
  const [relayConnecting, setRelayConnecting] = createSignal<boolean>(false);
  const [relayNotice, setRelayNotice] = createSignal<string | null>(null);
  const [localRelayBusy, setLocalRelayBusy] = createSignal<boolean>(false);
  const [localRelayInfo, setLocalRelayInfo] = createSignal<LocalRelaySetupStatus | null>(null);

  // Tab 6: Gaming & Performance state
  const [diagOpen, setDiagOpen] = createSignal<boolean>(false);
  const [osPermStatus, setOsPermStatus] = createSignal<string>(getSystemNotificationPermission());
  const [telemetryEvents, setTelemetryEvents] = createSignal<readonly CallTelemetryEvent[]>(
    callTelemetryLogger.getEvents(150),
  );
  const [telemetryDiskPath, setTelemetryDiskPath] = createSignal<string>(
    callTelemetryLogger.getDiskPath(),
  );
  const [telemetryDiskBytes, setTelemetryDiskBytes] = createSignal<number>(
    callTelemetryLogger.getDiskBytes(),
  );
  const [telemetryBusy, setTelemetryBusy] = createSignal<boolean>(false);
  const [telemetryFeedback, setTelemetryFeedback] = createSignal<string | null>(null);

  createEffect(() => {
    if (!settingsModalOpen() || settingsActiveTab() !== 'gaming' || !diagOpen()) return;
    const unsub = callTelemetryLogger.subscribe((evts) => {
      setTelemetryEvents(evts);
      const p = callTelemetryLogger.getDiskPath();
      if (p) setTelemetryDiskPath(p);
      setTelemetryDiskBytes(callTelemetryLogger.getDiskBytes());
    });
    onCleanup(() => unsub());
  });

  const handleCopyTelemetryJsonl = async () => {
    const jsonl = callTelemetryLogger.exportJsonl();
    if (!jsonl) {
      setTelemetryFeedback('No telemetry events recorded yet.');
      return;
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(jsonl);
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = jsonl;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      setTelemetryFeedback(`Copied ${callTelemetryLogger.getEventCount()} JSONL events to clipboard.`);
    } catch {
      setTelemetryFeedback('Clipboard write failed — check browser/OS permissions.');
    }
  };

  const handleRefreshTelemetryDisk = async () => {
    setTelemetryBusy(true);
    setTelemetryFeedback(null);
    try {
      const summary = await callTelemetryLogger.loadPersistedSummary(400);
      setTelemetryEvents(summary.events);
      if (summary.path) setTelemetryDiskPath(summary.path);
      setTelemetryDiskBytes(summary.totalBytes);
      setTelemetryFeedback(
        `Loaded ${summary.events.length} events${summary.totalBytes > 0 ? ` (${(summary.totalBytes / 1024).toFixed(1)} KB on disk)` : ''}.`,
      );
    } catch {
      setTelemetryFeedback('Could not load persisted telemetry log.');
    } finally {
      setTelemetryBusy(false);
    }
  };

  const handleClearTelemetryLog = async () => {
    setTelemetryBusy(true);
    try {
      await callTelemetryLogger.clear();
      setTelemetryEvents([]);
      setTelemetryDiskBytes(0);
      setTelemetryFeedback('Cleared in-memory and disk telemetry logs.');
    } finally {
      setTelemetryBusy(false);
    }
  };

  const formatTelemetryEventLine = (ev: CallTelemetryEvent): string => {
    const timePart =
      typeof ev.tsIso === 'string' && ev.tsIso.length >= 23
        ? ev.tsIso.slice(11, 23)
        : new Date(ev.tsMs).toISOString().slice(11, 23);
    const detailPairs = Object.entries(ev.detail ?? {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ');
    return `${timePart} [${ev.category}] ${ev.event}${detailPairs ? ` ${detailPairs}` : ''}`;
  };

  // Tab 7: Updates & About state
  const [installingUpdate, setInstallingUpdate] = createSignal<boolean>(false);
  const [installFeedback, setInstallFeedback] = createSignal<{
    ok: boolean;
    verifiedSha256: boolean;
    actionTaken: string;
  } | null>(null);
  const [apkProgress, setApkProgress] = createSignal<ApkUpdateProgressDetail | null>(null);

  onMount(() => {
    if (typeof window === 'undefined') return;
    const onApkProgress = (ev: Event) => {
      const detail = (
        ev as CustomEvent<
          | (Partial<ApkUpdateProgressDetail> & {
              phase?: ApkUpdatePhase;
              bytesDownloaded?: number;
              percent?: number;
              error?: string;
            })
          | undefined
        >
      ).detail;
      if (!detail || typeof detail !== 'object' || !detail.phase) return;
      const rawReceived = detail.receivedBytes ?? detail.bytesDownloaded;
      const receivedBytes =
        typeof rawReceived === 'number' && Number.isFinite(rawReceived)
          ? Math.max(0, rawReceived)
          : undefined;
      const totalBytes =
        typeof detail.totalBytes === 'number' && Number.isFinite(detail.totalBytes)
          ? Math.max(0, detail.totalBytes)
          : undefined;
      const percent =
        typeof detail.percent === 'number' && Number.isFinite(detail.percent)
          ? detail.percent
          : undefined;
      const rawMessage = detail.error || detail.message;
      const message =
        typeof rawMessage === 'string' && rawMessage.trim().length > 0 ? rawMessage : undefined;
      const error =
        typeof detail.error === 'string' && detail.error.trim().length > 0
          ? detail.error
          : undefined;
      setApkProgress({
        phase: detail.phase,
        receivedBytes,
        totalBytes,
        percent,
        message,
        error,
      });
    };
    const onUpdateInstallFeedback = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          ok: boolean;
          verifiedSha256: boolean;
          actionTaken: string;
        } | null>
      ).detail;
      if (!detail || typeof detail !== 'object') return;
      setInstallFeedback({
        ok: Boolean(detail.ok),
        verifiedSha256: Boolean(detail.verifiedSha256),
        actionTaken:
          typeof detail.actionTaken === 'string' && detail.actionTaken.trim().length > 0
            ? detail.actionTaken
            : detail.ok
              ? 'Verified update installer launched.'
              : 'Update verification or download failed.',
      });
    };
    window.addEventListener('nt98:apk-update-progress', onApkProgress);
    window.addEventListener('nt98:update-install-feedback', onUpdateInstallFeedback);
    // Hydrate any pre-mount feedback dispatched while lazy SettingsModal chunk was loading
    const winCache = window as unknown as {
      __NT98_LAST_UPDATE_INSTALL_FEEDBACK__?: {
        ok: boolean;
        verifiedSha256: boolean;
        actionTaken: string;
      } | null;
      __NT98_LAST_APK_PROGRESS__?: ApkUpdateProgressDetail | null;
    };
    if (winCache.__NT98_LAST_UPDATE_INSTALL_FEEDBACK__) {
      setInstallFeedback(winCache.__NT98_LAST_UPDATE_INSTALL_FEEDBACK__);
    }
    if (winCache.__NT98_LAST_APK_PROGRESS__) {
      setApkProgress(winCache.__NT98_LAST_APK_PROGRESS__);
    }
    onCleanup(() => {
      window.removeEventListener('nt98:apk-update-progress', onApkProgress);
      window.removeEventListener('nt98:update-install-feedback', onUpdateInstallFeedback);
    });
  });

  const updateVoiceUxPrefs = (patch: Partial<VoiceUxPrefs>) => {
    const next: VoiceUxPrefs = {
      ...voiceUxPrefs(),
      ...patch,
    };
    setVoiceUxPrefs(next);
    if (typeof window !== 'undefined') {
      const storedPayload = {
        ...next,
        pttEnabled: next.inputMode === 'ptt',
        pttKey: next.pttKeyCode,
        retroCuesEnabled: Boolean(next.cueJoin || next.cueLeave || next.cueMute),
      };
      try {
        window.localStorage.setItem(VOICE_UX_STORAGE_KEY, JSON.stringify(storedPayload));
      } catch {
        // Ignore localStorage quota / sandbox errors
      }
      window.dispatchEvent(new CustomEvent('nt98:voice-ux-update', { detail: storedPayload }));
    }
  };

  createEffect(() => {
    if (!pttCapturing() || typeof window === 'undefined') return;
    const onCaptureKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.key === 'Escape' || e.code === 'Escape') {
        setPttCapturing(false);
        return;
      }
      const code = (e.code || e.key || '').trim();
      if (!code) return;
      setPttCapturing(false);
      updateVoiceUxPrefs({ pttKeyCode: code });
    };
    window.addEventListener('keydown', onCaptureKey, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onCaptureKey, true);
    });
  });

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
    // Never stop tracks if borrowing the active call's `localCameraStream()`!
    if (stream && stream !== localCameraStream()) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
    }
    batch(() => {
      setCameraPreviewStream(null);
      setCameraPreviewActive(false);
    });
  };

  const stopAllHardwareTests = () => {
    stopMicTest();
    stopCameraTest();
  };

  // Sync form state ONLY when modal opens; clean up media streams whenever closed
  createEffect(
    on(settingsModalOpen, (isOpen) => {
      if (isOpen) {
        const p = untrack(() => userProfile());
        const cfg = untrack(() => getConfiguredRelayEndpoint());
        batch(() => {
          setProfName(p.displayName);
          setProfHandle(p.handle);
          setProfStatus(p.statusText);
          setProfBio(p.bio ?? '');
          setProfPresence(p.presenceStatus ?? 'online');
          setProfColor(p.avatarColor);
          setProfileNotice(null);
          setRecoveryNotice(null);
          setRelayUrlInput(cfg === 'offline' ? RELAY_PRESET_URLS.CLOUD_DEFAULT : cfg);
          setVoiceUxPrefs(loadVoiceUxPrefs());
        });
      } else {
        batch(() => {
          setRecoveryPassphrase('');
          setShowRecoveryPassphrase(false);
          setPttCapturing(false);
        });
        stopAllHardwareTests();
      }
    }),
  );

  createEffect(() => {
    if (settingsActiveTab() !== 'audio-video') {
      setPttCapturing(false);
      stopAllHardwareTests();
    } else if (settingsModalOpen()) {
      void refreshHardwareDevices(false);
    }
  });

  // Focus capture, Tab focus trap & topmost Escape guard
  createEffect(() => {
    if (!settingsModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' &&
      (typeof document === 'undefined' || !document.hidden)
        ? requestAnimationFrame
        : queueMicrotask;
    scheduleFocus(() => {
      if (!settingsModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred =
        candidates.find(
          (el) => el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') === 'true',
        ) ??
        candidates.find((el) => el.getAttribute('role') === 'tab') ??
        candidates.find((el) => !el.classList.contains('nt98-caption-btn')) ??
        candidates[0];
      if (preferred) {
        preferred.focus();
      } else {
        dialogRef.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (pttCapturing()) return;
      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
      if (!isTopmostDialog(dialogRef)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeSettingsModal();
        return;
      }

      if (e.key === 'Tab' && dialogRef) {
        const nodes = Array.from(
          dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (nodes.length === 0) {
          e.preventDefault();
          dialogRef.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !dialogRef.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !dialogRef.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      queueMicrotask(() => {
        if (document.querySelector('.nt98-modal-window')) return;
        if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
          prevFocus.focus();
          return;
        }
        const fallback = document.querySelector<HTMLElement>('.nt98-console-input, .nt98-menubar-btn, button');
        fallback?.focus?.();
      });
    });
  });

  const shouldMirrorCameraPreview = createMemo<boolean>(() => {
    const stream = cameraPreviewStream();
    const track = stream?.getVideoTracks()?.[0];
    const facing = track?.getSettings?.()?.facingMode;
    if (facing === 'environment') return false;
    const label = (
      track?.label ||
      availableCameras().find((c) => c.deviceId === deviceState().cameraDeviceId)?.label ||
      ''
    ).toLowerCase();
    if (/\b(rear|back|environment|world|capture card|hdmi|obs|virtual)\b/.test(label)) {
      return false;
    }
    return true;
  });

  onCleanup(() => {
    stopAllHardwareTests();
  });

  // --- Tab 1 handlers ---
  const commitValidProfileDraftIfChanged = (patch?: {
    presenceStatus?: UserPresenceStatus;
    avatarColor?: string;
  }): boolean => {
    const cur = userProfile();
    const nextPresence = patch?.presenceStatus ?? profPresence();
    const nextColor = patch?.avatarColor ?? profColor();
    const trimmedName = profName().trim();
    const clean = sanitizeHandle(profHandle().trim() || trimmedName);
    if (!trimmedName || !clean) {
      // Even if text draft is empty/incomplete, still honor an explicit presence or color click
      if (patch?.presenceStatus || patch?.avatarColor) {
        saveUserProfile({
          displayName: cur.displayName,
          handle: cur.handle,
          statusText: cur.statusText,
          avatarColor: nextColor,
          bio: cur.bio ?? '',
          presenceStatus: nextPresence,
        });
        return true;
      }
      return false;
    }
    const nextStatus = profStatus().trim() || 'Online';
    const nextBio = profBio().trim();
    const changed =
      trimmedName !== cur.displayName ||
      clean !== cur.handle ||
      nextStatus !== cur.statusText ||
      nextBio !== (cur.bio ?? '') ||
      nextPresence !== (cur.presenceStatus ?? 'online') ||
      nextColor.toLowerCase() !== (cur.avatarColor || '').toLowerCase();
    if (changed) {
      saveUserProfile({
        displayName: trimmedName,
        handle: clean,
        statusText: nextStatus,
        avatarColor: nextColor,
        bio: nextBio,
        presenceStatus: nextPresence,
      });
      setProfHandle(clean);
    }
    return changed;
  };

  const handleDoneCloseSettings = () => {
    commitValidProfileDraftIfChanged();
    closeSettingsModal();
  };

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

  const handleCopyBackupJson = async () => {
    const json = exportIdentityBackupJson();
    const ok = await copyText(json);
    if (ok) {
      setCopiedIdTag('backup-json');
      window.setTimeout(() => setCopiedIdTag(null), 2400);
      setRecoveryNotice({
        kind: 'ok',
        text: 'Copied Identity Backup JSON to clipboard. Save it in a private encrypted note.',
      });
      setProfileNotice({
        kind: 'ok',
        text: 'Copied Identity Backup JSON to clipboard. Save it in a private encrypted note.',
      });
    } else {
      const msg = 'Clipboard access blocked — grant clipboard permission or export to file.';
      setRecoveryNotice({ kind: 'err', text: msg });
      setProfileNotice({ kind: 'err', text: msg });
    }
  };

  const syncDraftFromCurrentProfile = () => {
    const p = userProfile();
    batch(() => {
      setProfName(p.displayName);
      setProfHandle(p.handle);
      setProfStatus(p.statusText);
      setProfBio(p.bio ?? '');
      setProfPresence(p.presenceStatus ?? 'online');
      setProfColor(p.avatarColor);
    });
    return p;
  };

  const encryptCurrentRecoveryKitPayload = async (
    pass: string,
    plainJson: string,
  ): Promise<string> => {
    return identityVaultApi.exportRecoveryKit({
      passphrase: pass,
      legacyBackupJson: plainJson,
    });
  };

  const handleGenerateRecovery24Words = () => {
    try {
      const words = generateRecoveryKey24Words();
      batch(() => {
        setRecoveryPassphrase(words);
        setShowRecoveryPassphrase(true);
        setRecoveryNotice({
          kind: 'ok',
          text: 'Generated 24-word recovery key. Copy and store it offline before exporting your .nt98key.',
        });
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? `Could not generate 24-word recovery key: ${err.message}`
          : 'Could not generate 24-word recovery key.';
      setRecoveryNotice({ kind: 'err', text: msg });
      setProfileNotice({ kind: 'err', text: msg });
    }
  };

  const handleExportBackupFile = async () => {
    setRecoveryNotice(null);
    const pass = recoveryPassphrase().trim();
    const handleSlug = userProfile().handle || 'backup';
    const plainJson = exportIdentityBackupJson();

    if (!pass) {
      const filename = `agora98-identity-${handleSlug}.json`;
      saveFileAndroidOrBlob(filename, plainJson, 'application/json');
      const okMsg = 'Exported Identity Backup (.json). Store it somewhere safe and private.';
      setRecoveryNotice({ kind: 'ok', text: okMsg });
      setProfileNotice({ kind: 'ok', text: okMsg });
      return;
    }

    setRecoveryBusy(true);
    try {
      const encryptedPayload = await encryptCurrentRecoveryKitPayload(pass, plainJson);
      const filename = `agora98-recovery-${handleSlug}.nt98key`;
      saveFileAndroidOrBlob(filename, encryptedPayload, 'application/octet-stream');
      const okMsg = `Exported encrypted Recovery Kit (${filename}) with AES-256-GCM.`;
      setRecoveryNotice({ kind: 'ok', text: okMsg });
      setProfileNotice({ kind: 'ok', text: okMsg });
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? `Could not encrypt recovery kit: ${err.message}`
          : 'Could not encrypt recovery kit.';
      setRecoveryNotice({ kind: 'err', text: errMsg });
      setProfileNotice({ kind: 'err', text: errMsg });
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleShareRecoveryKit = async () => {
    setRecoveryNotice(null);
    const pass = recoveryPassphrase().trim();
    if (!pass) {
      const msg =
        'Enter a passphrase or tap Generate 24-Word Key first to encrypt and share a .nt98key recovery kit.';
      setRecoveryNotice({ kind: 'err', text: msg });
      setProfileNotice({ kind: 'err', text: msg });
      return;
    }
    const androidBridge = getAndroidDownloadBridge();
    if (typeof androidBridge?.shareRecoveryKit !== 'function') {
      const msg = 'Android native share sheet unavailable in this environment.';
      setRecoveryNotice({ kind: 'err', text: msg });
      setProfileNotice({ kind: 'err', text: msg });
      return;
    }

    setRecoveryBusy(true);
    try {
      const handleSlug = userProfile().handle || 'backup';
      const plainJson = exportIdentityBackupJson();
      const encryptedPayload = await encryptCurrentRecoveryKitPayload(pass, plainJson);
      const filename = `agora98-recovery-${handleSlug}.nt98key`;
      const shared = androidBridge.shareRecoveryKit(filename, encryptedPayload);
      if (shared === false) {
        const msg = 'Could not open Android share sheet for .nt98key recovery kit.';
        setRecoveryNotice({ kind: 'err', text: msg });
        setProfileNotice({ kind: 'err', text: msg });
        return;
      }
      const okMsg = `Opened share sheet for encrypted Recovery Kit (${filename}).`;
      setRecoveryNotice({ kind: 'ok', text: okMsg });
      setProfileNotice({ kind: 'ok', text: okMsg });
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? `Could not share recovery kit: ${err.message}`
          : 'Could not share recovery kit.';
      setRecoveryNotice({ kind: 'err', text: errMsg });
      setProfileNotice({ kind: 'err', text: errMsg });
    } finally {
      setRecoveryBusy(false);
    }
  };

  const failRecoveryImport = (text: string) => {
    setRecoveryNotice({ kind: 'err', text });
    setProfileNotice({ kind: 'err', text });
  };

  const handleImportBackup = async () => {
    setRecoveryNotice(null);
    const raw = importJsonText().trim();
    if (!raw) {
      failRecoveryImport('Paste backup JSON or choose a .nt98key / .json file first.');
      return;
    }

    const pass = recoveryPassphrase().trim();
    setRecoveryBusy(true);
    try {
      const rec = await identityVaultApi.importRecoveryKit(raw, pass);
      if (rec.ok === false || rec.invalidPassphrase) {
        failRecoveryImport(
          rec.error || 'Incorrect passphrase or tampered .nt98key recovery kit.',
        );
        return;
      }
      const vaultRestoredDirectly = Boolean(rec.ok && !rec.legacyBackupJson);
      if (vaultRestoredDirectly) {
        const w = window as unknown as {
          __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => Promise<void>;
        };
        if (typeof w.__NT98_REHYDRATE_STORE_FROM_STORAGE__ === 'function') {
          await w.__NT98_REHYDRATE_STORE_FROM_STORAGE__();
        } else {
          await rehydrateStoreFromStorage();
        }
      } else if (rec.legacyBackupJson) {
        const legacyRes = importIdentityBackupJson(rec.legacyBackupJson);
        if (!legacyRes.ok) {
          failRecoveryImport(
            legacyRes.error || 'Decrypted recovery kit did not contain valid identity keys.',
          );
          return;
        }
      } else {
        await rehydrateStoreFromStorage();
      }
      const p = syncDraftFromCurrentProfile();
      setImportJsonText('');
      const okMsg = `Restored ${rec.encrypted ? 'encrypted recovery kit' : 'identity backup'} for ${p.displayName} (@${p.handle}).`;
      setRecoveryNotice({ kind: 'ok', text: okMsg });
      setProfileNotice({ kind: 'ok', text: okMsg });
    } catch (err) {
      failRecoveryImport(
        err instanceof Error ? err.message : 'Incorrect passphrase or corrupted .nt98key recovery kit.',
      );
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleSendToSecondDevice = async () => {
    const uri = pairUriInput().trim();
    if (!uri) return;
    setPairBusy(true);
    try {
      await sendSecondDeviceTransferBundle(uri);
    } finally {
      setPairBusy(false);
    }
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

  const startMicTest = async (sidetoneOverride?: boolean) => {
    stopMicTest();
    // When already in a live call, VoiceEngine handles sidetone so we don't double-monitor here
    const useLoopback = (sidetoneOverride ?? sidetoneEnabled()) && !callActive();
    setDeviceStatusNote(null);
    try {
      const ds = deviceState();
      let lastVuCommitMs = 0;
      let lastRms = -1;
      let lastPeak = -1;
      const stopFn = await deviceManager.startMicTest(
        ds.micDeviceId,
        ds.inputGainPct,
        useLoopback,
        (rmsPct, peakPct) => {
          // Pause VU meter updates while document is hidden to avoid background compositor wakeups
          if (typeof document !== 'undefined' && document.hidden) return;
          const eco = isEcoModeActive();
          const now = Date.now();
          const nextRms = Math.max(0, Math.min(100, Math.round(rmsPct)));
          const nextPeak = Math.max(0, Math.min(100, Math.round(peakPct)));
          // Skip redundant signal writes when silent and already zeroed
          if (nextRms === 0 && nextPeak === 0 && lastRms === 0 && lastPeak === 0) return;
          // Throttle meter repaints to ~10 Hz in 2010 Eco Mode
          if (eco && nextRms > 0 && now - lastVuCommitMs < 100) return;
          lastVuCommitMs = now;
          lastRms = nextRms;
          lastPeak = nextPeak;
          setMicRmsPct(nextRms);
          setMicPeakPct(nextPeak);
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

  const handleToggleSidetone = async (checked: boolean) => {
    setSidetoneEnabled(checked);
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
    const activeCallCam = localCameraStream();
    if (activeCallCam && activeCallCam.getVideoTracks().some((t) => t.readyState === 'live')) {
      batch(() => {
        setCameraPreviewActive(true);
        setCameraPreviewStream(activeCallCam);
      });
      return;
    }
    try {
      const ds = deviceState();
      const stream = await deviceManager.startCameraPreview(
        ds.cameraDeviceId,
        ds.cameraResolution,
        ds.cameraFps,
      );
      batch(() => {
        setCameraPreviewActive(true);
        setCameraPreviewStream(stream);
      });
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
      const status = await ipcOneClickSetupLocalRelay();
      setLocalRelayInfo(status);
      if (status.running && (status.lanEndpoint || status.localEndpoint)) {
        setRelayUrlInput(status.lanEndpoint || status.localEndpoint);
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

  // --- Mobile Responsive Style Helpers (>= 48px touch targets & >= 8px gaps) ---
  const mobileChipRowStyle = () =>
    isMobileViewport() ? ({ gap: MOBILE_TOUCH_GAP } as const) : undefined;

  const mobileTextInputStyle = () =>
    isMobileViewport()
      ? ({
          color: 'var(--nt98-ui-text)',
          padding: '10px',
          'font-size': '16px',
          'min-height': MOBILE_TOUCH_MIN,
          width: '100%',
          'min-width': '0',
        } as const)
      : ({
          color: 'var(--nt98-ui-text)',
          padding: '0.4rem 0.55rem',
          'font-size': '0.8rem',
        } as const);

  const mobileSelectStyle = () =>
    isMobileViewport()
      ? ({
          flex: '1',
          width: '100%',
          'min-width': MOBILE_TOUCH_MIN,
          'min-height': MOBILE_TOUCH_MIN,
          'font-size': '16px',
          color: 'var(--nt98-ui-text)',
        } as const)
      : ({
          flex: '1',
          'min-width': '220px',
          'font-size': '0.78rem',
          color: 'var(--nt98-ui-text)',
        } as const);

  const mobileChipBtnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': MOBILE_TOUCH_MIN,
          'min-width': MOBILE_TOUCH_MIN,
          padding: '8px 10px',
          'font-size': '13px',
          'white-space': 'normal',
          'max-width': '100%',
        } as const)
      : ({ 'font-size': '0.76rem' } as const);

  const mobileActionBtnStyle = (primary = false) =>
    isMobileViewport()
      ? ({
          'min-height': MOBILE_TOUCH_MIN,
          'min-width': MOBILE_TOUCH_MIN,
          width: '100%',
          padding: '8px 12px',
          'font-size': primary ? '14px' : '13px',
          'font-weight': primary ? '700' : undefined,
          'white-space': 'normal',
        } as const)
      : primary
        ? ({ padding: '0.4rem 0.78rem', 'font-weight': '700', 'font-size': '0.78rem' } as const)
        : ({ 'font-size': '0.76rem' } as const);

  const mobileSliderRowStyle = () =>
    isMobileViewport()
      ? ({
          'grid-template-columns': '1fr auto',
          gap: MOBILE_TOUCH_GAP,
        } as const)
      : ({ 'font-size': '0.78rem' } as const);

  const mobileRangeStyle = () =>
    isMobileViewport()
      ? ({
          'grid-column': '1 / -1',
          'min-height': MOBILE_TOUCH_MIN,
          'min-width': MOBILE_TOUCH_MIN,
          height: MOBILE_TOUCH_MIN,
          'font-size': '16px',
        } as const)
      : undefined;

  const mobileCheckboxLabelStyle = (fontSizeDesktop = '12px', fontSizeMobile = '12px') => ({
    display: 'inline-flex',
    'align-items': 'center',
    gap: MOBILE_TOUCH_GAP,
    'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
    'min-width': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
    'font-size': isMobileViewport() ? fontSizeMobile : fontSizeDesktop,
    cursor: 'pointer',
    color: 'var(--nt98-ui-text, #dedede)',
  } as const);

  const handleTabListKeyDown = (e: KeyboardEvent) => {
    const currentIdx = SETTINGS_TABS.findIndex((t) => t.id === settingsActiveTab());
    const len = SETTINGS_TABS.length;
    let nextIdx = -1;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = ((currentIdx >= 0 ? currentIdx : 0) - 1 + len) % len;
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = ((currentIdx >= 0 ? currentIdx : 0) + 1) % len;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = len - 1;
    } else {
      return;
    }
    e.preventDefault();
    const nextTab = SETTINGS_TABS[nextIdx];
    openSettingsModal(nextTab.id);
    const container = e.currentTarget as HTMLElement | null;
    const buttons = container?.querySelectorAll<HTMLElement>('[role="tab"]');
    buttons?.[nextIdx]?.focus();
  };

  return (
    <Show when={settingsModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        style={
          isMobileViewport()
            ? {
                padding:
                  'calc(env(safe-area-inset-top, 0px) + 6px) calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 6px) calc(env(safe-area-inset-left, 0px) + 6px)',
              }
            : {
                padding:
                  'max(12px, env(safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right, 0px)) max(12px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px))',
              }
        }
        onClick={(e) => {
          if (e.target === e.currentTarget) closeSettingsModal();
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          class="nt98-modal-window win98-window-frame"
          style={(() => {
            const hasDvh =
              typeof CSS !== 'undefined' &&
              typeof CSS.supports === 'function' &&
              CSS.supports('height', '100dvh');
            if (isMobileViewport()) {
              const mobileSpan = hasDvh
                ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)';
              return {
                width:
                  'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px)',
                'max-width': '100%',
                height: mobileSpan,
                'max-height': mobileSpan,
                outline: 'none',
              };
            }
            const desktopSpan = hasDvh
              ? 'calc(100dvh - max(1.75rem, 28px) - 26px)'
              : 'calc(100vh - max(1.75rem, 28px) - 26px)';
            return {
              width: 'min(96vw, calc(860px * var(--nt98-ui-scale, 1)))',
              height: `min(${desktopSpan}, calc(680px * var(--nt98-ui-scale, 1)))`,
              'max-height': desktopSpan,
              outline: 'none',
            };
          })()}
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Settings"
        >
          {/* Win98 Titlebar */}
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? {
                    'min-height': MOBILE_TOUCH_MIN,
                    height: 'auto',
                    padding: '4px 6px 4px 10px',
                    gap: MOBILE_TOUCH_GAP,
                  }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon" aria-hidden="true">
                CF
              </span>
              <span class="nt98-titlebar-title">
                SETTINGS // AGORA98 v{APP_VERSION} — PREFERENCES, AUDIO/VIDEO &amp; UPDATES
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: MOBILE_TOUCH_MIN,
                      'min-width': MOBILE_TOUCH_MIN,
                      height: MOBILE_TOUCH_MIN,
                      'min-height': MOBILE_TOUCH_MIN,
                      'font-size': '16px',
                    }
                  : undefined
              }
              onClick={closeSettingsModal}
              aria-label="Close Settings"
              data-tip-title="Close Settings"
              data-tip="Close Settings and stop any active microphone or camera test previews."
            >
              <Nt98Icon name="x" />
            </button>
          </div>

          {/* Desktop Scale-Aware 2-Column Body vs Mobile Top Horizontal Tab Strip + Full-Width Content Pane */}
          <div
            style={
              isMobileViewport()
                ? {
                    display: 'flex',
                    'flex-direction': 'column',
                    flex: '1',
                    'min-height': '0',
                    overflow: 'hidden',
                    'background-color': 'var(--nt98-ui-bg)',
                  }
                : {
                    display: 'grid',
                    'grid-template-columns':
                      'calc(210px * var(--nt98-ui-scale, 1)) minmax(0, 1fr)',
                    'grid-template-rows': 'minmax(0, 1fr)',
                    flex: '1',
                    'min-height': '0',
                    overflow: 'hidden',
                    'background-color': 'var(--nt98-ui-bg)',
                  }
            }
          >
            {/* Navigation Tab Bar (Left Vertical Rail on Desktop, Horizontal Scrollable Strip on Mobile) */}
            <nav
              class="win98-inset-panel"
              style={
                isMobileViewport()
                  ? {
                      padding: '6px',
                      display: 'flex',
                      'flex-direction': 'row',
                      gap: MOBILE_TOUCH_GAP,
                      'flex-shrink': '0',
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-bottom': '1px solid var(--nt98-ui-bevel-hi)',
                      'overflow-x': 'auto',
                      'overflow-y': 'hidden',
                    }
                  : {
                      padding: '0.5rem 0.4rem',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '4px',
                      'min-height': '0',
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-right': '1px solid var(--nt98-ui-bevel-hi)',
                      'overflow-y': 'auto',
                    }
              }
              role="tablist"
              aria-label="Settings Categories"
              onKeyDown={handleTabListKeyDown}
            >
              <For each={SETTINGS_TABS}>
                {(tab) => {
                  const active = () => settingsActiveTab() === tab.id;
                  return (
                    <button
                      id={`nt98-settings-tab-${tab.id}`}
                      type="button"
                      role="tab"
                      aria-selected={active()}
                      aria-controls="nt98-settings-tabpanel"
                      class={`win98-btn ${active() ? 'is-active' : ''}`}
                      style={
                        isMobileViewport()
                          ? {
                              width: 'auto',
                              'flex-shrink': '0',
                              'min-height': MOBILE_TOUCH_MIN,
                              'min-width': MOBILE_TOUCH_MIN,
                              padding: '8px 10px',
                              'font-size': '13px',
                              'font-weight': active() ? '700' : '400',
                              color: active() ? 'var(--nt98-ui-text)' : 'var(--nt98-ui-muted)',
                              'border-bottom': active()
                                ? '3px solid var(--nt98-status-accent)'
                                : '3px solid transparent',
                            }
                          : {
                              width: '100%',
                              'justify-content': 'flex-start',
                              padding: '0.48rem 0.55rem',
                              'font-size': '0.76rem',
                              'font-weight': active() ? '700' : '400',
                              color: active() ? 'var(--nt98-ui-text)' : 'var(--nt98-ui-muted)',
                              'border-left': active()
                                ? '3px solid var(--nt98-status-accent)'
                                : '3px solid transparent',
                            }
                      }
                      onClick={() => {
                        if (settingsActiveTab() === 'profile' && tab.id !== 'profile') {
                          commitValidProfileDraftIfChanged();
                        }
                        openSettingsModal(tab.id);
                      }}
                      data-tip-title={tab.label}
                      data-tip={tab.tip}
                    >
                      <span
                        style={{
                          'font-size': isMobileViewport() ? '10px' : '0.68rem',
                          color: active() ? 'var(--nt98-status-accent)' : 'var(--nt98-ui-muted)',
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

              <Show when={!isMobileViewport()}>
                <div style={{ 'margin-top': 'auto', 'padding-top': '10px', 'border-top': '1px solid #222222' }}>
                  <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)', padding: '2px 4px' }}>
                    AGORA98 v{APP_VERSION}
                  </div>
                  <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)', padding: '2px 4px' }}>
                    Zero-Cache • Local Keys
                  </div>
                </div>
              </Show>
            </nav>

            {/* Tab Panel Scroll Area */}
            <div
              id="nt98-settings-tabpanel"
              role="tabpanel"
              aria-labelledby={`nt98-settings-tab-${settingsActiveTab()}`}
              class="nt98-modal-body"
              style={{
                padding: isMobileViewport() ? '10px' : '12px 14px',
                flex: isMobileViewport() ? '1' : undefined,
                'min-height': '0',
                'overflow-y': 'auto',
                'overflow-x': 'hidden',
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
                        'grid-template-columns': isMobileViewport()
                          ? '1fr'
                          : 'repeat(auto-fit, minmax(220px, 1fr))',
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
                          style={mobileTextInputStyle()}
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
                          style={mobileTextInputStyle()}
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
                        style={mobileTextInputStyle()}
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
                          'min-width': '0',
                          color: 'var(--nt98-ui-text, #dedede)',
                          padding: isMobileViewport() ? '10px' : '6px 8px',
                          'font-family': 'inherit',
                          'font-size': isMobileViewport() ? '16px' : '12px',
                          'min-height': isMobileViewport() ? '84px' : undefined,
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
                      <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                        <For each={PRESENCE_STATUS_OPTIONS}>
                          {(opt) => {
                            const selected = () => profPresence() === opt.id;
                            return (
                              <button
                                type="button"
                                class={`win98-btn ${selected() ? 'win98-btn-green is-active' : ''}`}
                                style={mobileChipBtnStyle()}
                                onClick={() => {
                                  setProfPresence(opt.id);
                                  commitValidProfileDraftIfChanged({ presenceStatus: opt.id });
                                }}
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
                      <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                        <For each={NT98_AVATAR_SWATCHES}>
                          {(sw) => {
                            const selected = () => profColor().toLowerCase() === sw.hex.toLowerCase();
                            return (
                              <button
                                type="button"
                                class={`win98-btn ${selected() ? 'is-active' : ''}`}
                                style={{
                                  'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                                  'min-width': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                                  padding: isMobileViewport() ? '8px 10px' : undefined,
                                  border: selected()
                                    ? `1px solid ${sw.hex}`
                                    : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                                }}
                                onClick={() => {
                                  setProfColor(sw.hex);
                                  commitValidProfileDraftIfChanged({ avatarColor: sw.hex });
                                }}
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: MOBILE_TOUCH_GAP,
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={mobileActionBtnStyle(true)}
                        data-tip-title="Save Profile"
                        data-tip="Apply and save your updated Display Name, @username, status, bio, presence, and color."
                      >
                        Save Profile Changes
                      </button>
                      <button
                        type="button"
                        class="win98-btn"
                        style={
                          isMobileViewport()
                            ? mobileActionBtnStyle()
                            : { padding: '6px 12px' }
                        }
                        onClick={() => void handleCopyIdentityField('friend-uri', myFriendInviteUri())}
                        data-tip-title="Copy My Friend Invite Link"
                        data-tip="Copy your encrypted agora98://friend?... invite link so friends can add you directly."
                      >
                        {copiedIdTag() === 'friend-uri' ? (
                          <>
                            <Nt98Icon name="check" /> Copied Friend Invite Link
                          </>
                        ) : (
                          'Copy My Friend Invite Link'
                        )}
                      </button>
                      <Show when={profileNotice()}>
                        {(n) => (
                          <span
                            style={{
                              'font-size': isMobileViewport() ? '11px' : '0.74rem',
                              color:
                                n().kind === 'err'
                                  ? 'var(--nt98-status-danger)'
                                  : 'var(--nt98-status-accent)',
                            }}
                          >
                            {n().text}
                          </span>
                        )}
                      </Show>
                    </div>
                  </form>

                  {/* Cryptographic Identity & Backup / Encrypted Recovery Kit */}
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
                        gap: '8px',
                        'font-size': '11px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          'justify-content': 'space-between',
                          'align-items': isMobileViewport() ? 'stretch' : 'center',
                          gap: MOBILE_TOUCH_GAP,
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div style={{ 'word-break': 'break-all' }}>
                          <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>User ID: </span>
                          <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                            {userProfile().userId}
                          </code>
                        </div>
                        <button
                          type="button"
                          class="win98-btn"
                          style={mobileActionBtnStyle()}
                          onClick={() => void handleCopyIdentityField('uid', userProfile().userId)}
                          data-tip-title="Copy User ID"
                          data-tip="Copy your unique local User ID to the clipboard."
                        >
                          {copiedIdTag() === 'uid' ? (
                            <>
                              <Nt98Icon name="check" /> Copied
                            </>
                          ) : (
                            'Copy User ID'
                          )}
                        </button>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          'justify-content': 'space-between',
                          'align-items': isMobileViewport() ? 'stretch' : 'center',
                          gap: MOBILE_TOUCH_GAP,
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div style={{ 'word-break': 'break-all', flex: '1', 'min-width': '0' }}>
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
                          style={mobileActionBtnStyle()}
                          onClick={() =>
                            void handleCopyIdentityField('pk', userProfile().publicKeyHex)
                          }
                          data-tip-title="Copy Public Key Fingerprint"
                          data-tip="Copy your Ed25519 public key hex fingerprint to verify identity with friends."
                        >
                          {copiedIdTag() === 'pk' ? (
                            <>
                              <Nt98Icon name="check" /> Copied
                            </>
                          ) : (
                            'Copy Public Key'
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Optional Passphrase for Encrypted .nt98key Recovery Kit */}
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '5px',
                      }}
                    >
                      <label
                        for="nt98-recovery-passphrase-input"
                        style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                      >
                        <Nt98Icon name="lock" /> Optional Recovery Kit Passphrase (encrypts/decrypts{' '}
                        <code>.nt98key</code> with PBKDF2-SHA256 + AES-256-GCM; leave empty for plain{' '}
                        <code>.json</code>)
                      </label>
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': 'row',
                          'flex-wrap': 'wrap',
                          'align-items': 'center',
                          gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '6px',
                        }}
                      >
                        <input
                          id="nt98-recovery-passphrase-input"
                          data-testid="nt98-recovery-passphrase"
                          type={showRecoveryPassphrase() ? 'text' : 'password'}
                          autocomplete="new-password"
                          aria-label="Recovery Kit Encryption Passphrase (Optional)"
                          class="nt98-text-input win98-inset"
                          style={{
                            ...mobileTextInputStyle(),
                            flex: isMobileViewport() ? '1 1 0%' : '1 1 220px',
                            width: 'auto',
                            'min-width': '0',
                          }}
                          value={recoveryPassphrase()}
                          onInput={(e) => {
                            setRecoveryPassphrase(e.currentTarget.value);
                            if (recoveryNotice()?.kind === 'err') setRecoveryNotice(null);
                          }}
                          placeholder="Optional passphrase or 24-word key for .nt98key recovery kit"
                          data-tip-title="Recovery Kit Passphrase (Optional)"
                          data-tip="Enter a passphrase or generate a 24-word key to export or unlock an AES-256-GCM encrypted .nt98key recovery kit, or leave blank for unencrypted .json backup."
                        />
                        <button
                          type="button"
                          data-testid="nt98-recovery-passphrase-toggle"
                          aria-pressed={showRecoveryPassphrase()}
                          aria-label={
                            showRecoveryPassphrase()
                              ? 'Hide Recovery Kit Passphrase'
                              : 'Show Recovery Kit Passphrase'
                          }
                          class={`win98-btn ${showRecoveryPassphrase() ? 'is-active' : ''}`}
                          style={
                            isMobileViewport()
                              ? {
                                  'min-height': MOBILE_TOUCH_MIN,
                                  'min-width': MOBILE_TOUCH_MIN,
                                  padding: '8px 12px',
                                  'font-size': '13px',
                                  'flex-shrink': '0',
                                }
                              : { 'font-size': '0.76rem', 'flex-shrink': '0' }
                          }
                          onClick={() => setShowRecoveryPassphrase((v) => !v)}
                          data-tip-title={showRecoveryPassphrase() ? 'Hide Passphrase' : 'Show Passphrase'}
                          data-tip="Toggle passphrase or 24-word recovery key visibility."
                        >
                          {showRecoveryPassphrase() ? 'Hide' : 'Show'}
                        </button>
                        <button
                          type="button"
                          data-testid="nt98-recovery-generate-24words"
                          class="win98-btn"
                          style={
                            isMobileViewport()
                              ? mobileActionBtnStyle()
                              : { 'font-size': '0.76rem', 'flex-shrink': '0' }
                          }
                          onClick={handleGenerateRecovery24Words}
                          data-tip-title="Generate 24-Word Recovery Key"
                          data-tip="Generate a 192-bit CSPRNG 24-word recovery key and reveal it so you can copy and store it offline."
                        >
                          Generate 24-Word Key
                        </button>
                      </div>
                    </div>

                    <div
                      class="nt98-chip-row"
                      style={{
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        gap: isMobileViewport() ? MOBILE_TOUCH_GAP : undefined,
                      }}
                    >
                      <button
                        type="button"
                        data-testid="nt98-recovery-export"
                        class="win98-btn win98-btn-green"
                        style={mobileActionBtnStyle(true)}
                        disabled={recoveryBusy()}
                        onClick={() => void handleExportBackupFile()}
                        data-tip-title="Export Identity Backup or Encrypted Recovery Kit"
                        data-tip="Download an encrypted .nt98key recovery kit when a passphrase is set, or an unencrypted .json backup when left blank."
                      >
                        {recoveryBusy()
                          ? 'Processing Recovery Kit...'
                          : recoveryPassphrase().trim().length > 0
                            ? 'Export Encrypted Recovery Kit (.nt98key)'
                            : 'Export Identity Backup (.json)'}
                      </button>

                      <Show when={typeof getAndroidDownloadBridge()?.shareRecoveryKit === 'function'}>
                        <button
                          type="button"
                          data-testid="nt98-recovery-share"
                          class="win98-btn"
                          style={mobileActionBtnStyle()}
                          disabled={recoveryBusy()}
                          onClick={() => void handleShareRecoveryKit()}
                          data-tip-title="Share Encrypted .nt98key Recovery Kit"
                          data-tip="Encrypt your identity vault into a .nt98key file and share it via Android Share Sheet."
                        >
                          Share .nt98key
                        </button>
                      </Show>

                      <button
                        type="button"
                        class={`win98-btn ${isMobileViewport() ? 'win98-btn-green' : ''}`}
                        style={mobileActionBtnStyle(isMobileViewport())}
                        onClick={() => void handleCopyBackupJson()}
                        data-tip-title="Copy Identity Backup JSON"
                        data-tip="Copy your Identity Backup JSON directly to the clipboard (recommended on Android)."
                      >
                        {copiedIdTag() === 'backup-json' ? (
                          <>
                            <Nt98Icon name="check" /> Copied Backup JSON
                          </>
                        ) : (
                          'Copy Backup JSON'
                        )}
                      </button>

                      <button
                        type="button"
                        class="win98-btn"
                        style={mobileActionBtnStyle()}
                        onClick={() => setImportPanelOpen((v) => !v)}
                        data-tip-title="Import Identity Backup"
                        data-tip="Restore your profile and keys from a previously exported .nt98key recovery kit or .json backup."
                      >
                        {importPanelOpen() ? 'Hide Import Panel' : 'Import Identity Backup'}
                      </button>
                    </div>

                    <Show when={recoveryNotice()}>
                      {(rn) => (
                        <div
                          role={rn().kind === 'err' ? 'alert' : 'status'}
                          class={`nt98-rbac-verdict ${rn().kind === 'err' ? 'is-denied' : 'is-ok'}`}
                        >
                          {rn().text}
                        </div>
                      )}
                    </Show>

                    <Show when={importPanelOpen()}>
                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: MOBILE_TOUCH_GAP, 'margin-top': '4px' }}>
                        <div
                          style={{
                            'font-size': '11px',
                            color: 'var(--nt98-ui-muted, #8a8a8a)',
                            'line-height': '1.35',
                          }}
                        >
                          <Nt98Icon name="lock" /> Importing an encrypted <code>.nt98key</code>? Enter
                          its passphrase or 24-word key in{' '}
                          <strong style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                            Recovery Kit Passphrase
                          </strong>{' '}
                          above before applying.
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            'flex-direction': isMobileViewport() ? 'column' : 'row',
                            gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '6px',
                            'align-items': isMobileViewport() ? 'stretch' : 'center',
                          }}
                        >
                          <label
                            class="win98-btn"
                            style={mobileActionBtnStyle()}
                            data-tip-title="Choose .nt98key or .json File"
                            data-tip="Select an agora98-recovery.nt98key or agora98-identity.json file from disk."
                          >
                            <span>Choose .nt98key / .json File</span>
                            <input
                              type="file"
                              aria-label="Choose Identity Backup or Encrypted Recovery Kit File"
                              accept=".nt98key,.json,application/json,application/octet-stream"
                              style={{ display: 'none' }}
                              onChange={async (e) => {
                                const f = e.currentTarget.files?.[0];
                                if (f) {
                                  setImportJsonText(await f.text());
                                  if (recoveryNotice()?.kind === 'err') setRecoveryNotice(null);
                                }
                              }}
                            />
                          </label>
                          <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                            or paste <code>.nt98key</code> / backup JSON:
                          </span>
                        </div>
                        <textarea
                          data-testid="nt98-recovery-import-textarea"
                          aria-label="Identity Backup JSON or Encrypted Recovery Kit"
                          class="nt98-text-input win98-inset"
                          rows={3}
                          spellcheck={false}
                          style={{
                            width: '100%',
                            'min-width': '0',
                            color: 'var(--nt98-ui-text, #dedede)',
                            'font-size': isMobileViewport() ? '16px' : '11px',
                            padding: isMobileViewport() ? '10px' : undefined,
                            'min-height': isMobileViewport() ? '84px' : undefined,
                          }}
                          value={importJsonText()}
                          onInput={(e) => {
                            setImportJsonText(e.currentTarget.value);
                            if (recoveryNotice()?.kind === 'err') setRecoveryNotice(null);
                          }}
                          placeholder='{"displayName":"...","handle":"..."} or {"v":1,"kdf":"pbkdf2-sha256",...}'
                          data-tip-title="Paste Identity JSON or .nt98key"
                          data-tip="Paste the contents of your exported .nt98key recovery kit or identity backup JSON file here."
                        />
                        <div>
                          <button
                            type="button"
                            data-testid="nt98-recovery-import"
                            class="win98-btn win98-btn-green"
                            style={mobileActionBtnStyle(true)}
                            disabled={recoveryBusy()}
                            onClick={() => void handleImportBackup()}
                            data-tip-title="Restore Backup Now"
                            data-tip="Decrypt (if .nt98key) and restore the backup to your local AGORA98 profile."
                          >
                            {recoveryBusy() ? 'Restoring...' : 'Apply Imported Backup'}
                          </button>
                        </div>
                      </div>
                    </Show>

                    {/* Add Second Device (DeltaChat-style $0 Serverless E2EE Pairing) */}
                    <div
                      class="nt98-fieldset"
                      data-testid="nt98-settings-add-second-device"
                      style={{
                        'margin-top': '10px',
                        padding: '8px 10px',
                        'background-color': 'var(--nt98-ui-bg)',
                        'border-color': 'var(--nt98-ui-bevel-hi)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: MOBILE_TOUCH_GAP,
                      }}
                    >
                      <div class="nt98-fieldset-title" style={{ margin: 0, color: 'var(--nt98-ui-text)' }}>
                        <Nt98Icon name="lock" /> Add Second Device (QR / Pairing Code)
                      </div>
                      <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)', 'line-height': '1.35' }}>
                        On your new device, open <strong>Profile Setup → Add as Second Device</strong> and scan its QR code or paste its{' '}
                        <code>nt98-pair://v1</code> pairing code here to transfer your profile, friends, and encrypted keys directly via X25519 + AES-256-GCM.
                      </div>
                      <QrScannerInput
                        mobile={isMobileViewport()}
                        testIdPrefix="nt98-settings-pair-qr"
                        expectedFormatLabel="nt98-pair://v1 pairing code"
                        validate={(raw) => Boolean(tryParseSecondDevicePairUri(raw))}
                        onScan={(decoded) => setPairUriInput(decoded)}
                      />
                      <textarea
                        rows={2}
                        spellcheck={false}
                        data-testid="nt98-settings-pair-uri-input"
                        class="nt98-text-input win98-inset"
                        value={pairUriInput()}
                        onInput={(e) => setPairUriInput(e.currentTarget.value)}
                        placeholder="nt98-pair://v1?id=...&pk=...&relay=...#rk=..."
                        style={{
                          width: '100%',
                          color: 'var(--nt98-ui-text)',
                          'font-size': isMobileViewport() ? '16px' : '11px',
                        }}
                      />
                      <Show
                        when={parsedPairUri()}
                        fallback={
                          <Show when={pairUriInput().trim().length > 0}>
                            <div
                              class="nt98-rbac-verdict is-denied"
                              role="status"
                              style={{ 'font-size': '11px' }}
                            >
                              Invalid pairing code. Expected an <code>nt98-pair://v1</code> URI from your new device.
                            </div>
                          </Show>
                        }
                      >
                        {(parsed) => (
                          <div style={{ 'font-size': '11px', color: 'var(--nt98-status-accent)' }}>
                            Verified pairing target: <code>{parsed().pairId.slice(0, 12)}…</code>
                            {parsed().relayUrl ? ` · Relay: ${parsed().relayUrl}` : ' · Offline Bundle Mode'}
                            {parsed().routingKeyB64Url ? ' · Authenticated Relay Key ✓' : ''}
                          </div>
                        )}
                      </Show>
                      <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                        <button
                          type="button"
                          data-testid="nt98-settings-send-second-device"
                          class="win98-btn win98-btn-green"
                          style={mobileActionBtnStyle(true)}
                          disabled={pairBusy() || !parsedPairUri()}
                          onClick={() => void handleSendToSecondDevice()}
                        >
                          {pairBusy() ? 'Encrypting & Sending...' : 'Send Account to Second Device'}
                        </button>
                        <Show when={secondDevicePairingState().phase !== 'idle'}>
                          <button
                            type="button"
                            class="win98-btn"
                            style={mobileActionBtnStyle()}
                            onClick={() => cancelSecondDevicePairing()}
                          >
                            Reset Pairing
                          </button>
                        </Show>
                      </div>
                      <Show when={secondDevicePairingState().statusText || secondDevicePairingState().error}>
                        <div
                          class={`nt98-rbac-verdict ${secondDevicePairingState().error ? 'is-denied' : 'is-ok'}`}
                          role="status"
                        >
                          {secondDevicePairingState().error || secondDevicePairingState().statusText}
                        </div>
                      </Show>
                      <Show when={secondDevicePairingState().xferUri}>
                        {(xfer) => (
                          <div
                            class="win98-inset"
                            style={{
                              padding: '8px',
                              display: 'flex',
                              'flex-direction': isMobileViewport() ? 'column' : 'row',
                              gap: '10px',
                              'align-items': 'center',
                            }}
                          >
                            <QrMatrixSvg
                              value={xfer()}
                              sizePx={136}
                              label="AGORA98 Encrypted Transfer Bundle QR"
                            />
                            <div style={{ flex: '1 1 0', 'min-width': 0, width: '100%', display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                              <strong style={{ 'font-size': '11px', color: 'var(--nt98-ui-text)' }}>
                                Offline Encrypted Transfer Bundle (<code>nt98-xfer://v1</code>)
                              </strong>
                              <input
                                type="text"
                                readOnly
                                class="nt98-text-input win98-inset"
                                value={xfer()}
                                onClick={(e) => e.currentTarget.select()}
                                style={{ width: '100%', 'font-size': '11px', color: 'var(--nt98-status-accent)' }}
                              />
                              <button
                                type="button"
                                class="win98-btn win98-btn-primary"
                                style={mobileActionBtnStyle()}
                                onClick={() => {
                                  void copyText(xfer()).then((ok) => {
                                    if (ok) {
                                      setCopiedXferUri(true);
                                      window.setTimeout(() => setCopiedXferUri(false), 2000);
                                    }
                                  });
                                }}
                              >
                                {copiedXferUri() ? 'Copied Transfer Bundle' : 'Copy Transfer Bundle'}
                              </button>
                            </div>
                          </div>
                        )}
                      </Show>
                    </div>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 2: VOICE, AUDIO & CAMERA
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'audio-video'}>
                  {/* Hardware Unlock / Refresh Header */}
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      'justify-content': 'space-between',
                      'align-items': isMobileViewport() ? 'stretch' : 'center',
                      gap: MOBILE_TOUCH_GAP,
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
                      style={mobileActionBtnStyle(true)}
                      disabled={refreshingDevices()}
                      onClick={() => void handleUnlockAndRefreshDevices()}
                      data-tip-title="Unlock & Refresh Hardware Devices"
                      data-tip="Ask your OS/browser for media permission so real hardware microphone, headset, and webcam names appear in the dropdowns."
                    >
                      {refreshingDevices()
                        ? 'Scanning Devices...'
                        : 'Unlock / Refresh Mic, Speaker & Camera List'}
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: MOBILE_TOUCH_GAP,
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        for="nt98-mic-select"
                        style={{
                          'font-size': '12px',
                          width: isMobileViewport() ? 'auto' : '140px',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                      >
                        Input Source:
                      </label>
                      <select
                        id="nt98-mic-select"
                        class="nt98-select"
                        style={mobileSelectStyle()}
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

                    <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Input Volume:</span>
                      <input
                        type="range"
                        aria-label="Microphone Input Volume"
                        class="nt98-range"
                        style={mobileRangeStyle()}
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: '10px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <button
                        type="button"
                        class={`win98-btn ${micTestActive() ? 'win98-btn-danger is-active' : 'win98-btn-green'}`}
                        style={mobileActionBtnStyle()}
                        onClick={() => void toggleMicTest()}
                        data-tip-title="Test Microphone"
                        data-tip="Start or stop a live microphone check with stereo L/R input level meters."
                      >
                        {micTestActive() ? 'Stop Mic Test' : 'Test Microphone'}
                      </button>

                      <label
                        style={mobileCheckboxLabelStyle('12px', '13px')}
                        data-tip-title="Hear Myself (Sidetone)"
                        data-tip="Monitor your own processed microphone locally to check clarity. Keep OFF during normal calls to prevent self-echo."
                      >
                        <input
                          type="checkbox"
                          checked={sidetoneEnabled()}
                          onChange={(e) => void handleToggleSidetone(e.currentTarget.checked)}
                        />
                        <span>
                          <Nt98Icon name="speaker" /> Hear Myself (Sidetone)
                        </span>
                      </label>

                      <Show when={micTestActive()}>
                        <span
                          style={{
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '5px',
                            'font-size': isMobileViewport() ? '11px' : '0.74rem',
                            color: 'var(--nt98-status-accent)',
                          }}
                        >
                          <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                            <circle cx="4" cy="4" r="3.5" fill="currentColor" />
                          </svg>
                          <span>
                            LIVE MIC LEVEL: {micRmsPct()}% (Peak {micPeakPct()}%)
                          </span>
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: MOBILE_TOUCH_GAP,
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        for="nt98-spk-select"
                        style={{
                          'font-size': '12px',
                          width: isMobileViewport() ? 'auto' : '140px',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                      >
                        Output Source:
                      </label>
                      <select
                        id="nt98-spk-select"
                        class="nt98-select"
                        style={mobileSelectStyle()}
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

                    <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Output Volume:</span>
                      <input
                        type="range"
                        aria-label="Speaker Output Volume"
                        class="nt98-range"
                        style={mobileRangeStyle()}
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: '10px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <button
                        type="button"
                        class="win98-btn"
                        style={mobileActionBtnStyle()}
                        disabled={speakerTestBusy()}
                        onClick={() => void handlePlaySpeakerTest()}
                        data-tip-title="Play Test Sound"
                        data-tip="Play a short stereo two-tone chime through the selected output device at your chosen volume."
                      >
                        {speakerTestBusy() ? 'Playing Chime...' : 'Play Test Sound'}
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: MOBILE_TOUCH_GAP,
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        for="nt98-cam-select"
                        style={{
                          'font-size': '12px',
                          width: isMobileViewport() ? 'auto' : '140px',
                          color: 'var(--nt98-ui-text, #dedede)',
                        }}
                      >
                        Camera Source:
                      </label>
                      <select
                        id="nt98-cam-select"
                        class="nt98-select"
                        style={mobileSelectStyle()}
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

                    <div style={{ display: 'flex', 'align-items': 'center', gap: MOBILE_TOUCH_GAP, 'flex-wrap': 'wrap' }}>
                      <span style={{ 'font-size': '12px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Resolution:
                      </span>
                      <For each={['720p', '1080p', '1440p'] as const}>
                        {(res) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().cameraResolution === res ? 'win98-btn-green is-active' : ''}`}
                            style={mobileChipBtnStyle()}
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
                          'margin-left': isMobileViewport() ? '0' : '6px',
                        }}
                      >
                        Frame Rate:
                      </span>
                      <For each={[30, 60, 120] as const}>
                        {(fps) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().cameraFps === fps ? 'win98-btn-green is-active' : ''}`}
                            style={mobileChipBtnStyle()}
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
                        style={
                          isMobileViewport()
                            ? mobileActionBtnStyle()
                            : { 'margin-left': 'auto' }
                        }
                        onClick={() => void toggleCameraPreview()}
                        data-tip-title="Test Camera Preview"
                        data-tip="Open a local-only live preview of your selected camera right inside Settings."
                      >
                        {cameraPreviewActive() ? 'Stop Camera Preview' : 'Test Camera Preview'}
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
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          'align-items': isMobileViewport() ? 'stretch' : 'center',
                          gap: '10px',
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div
                          data-testid="nt98-settings-camera-preview"
                          style={{
                            width: isMobileViewport() ? '100%' : '288px',
                            'aspect-ratio': '16 / 9',
                            'min-height': '162px',
                            position: 'relative',
                            background: '#000',
                            border: '1px solid var(--nt98-ui-border-control)',
                            overflow: 'hidden',
                            'flex-shrink': '0',
                          }}
                        >
                          <div
                            style={{
                              position: 'absolute',
                              inset: '0',
                              width: '100%',
                              height: '100%',
                            }}
                          >
                            <MediaStreamVideo
                              stream={cameraPreviewStream()}
                              muted={true}
                              mirror={shouldMirrorCameraPreview()}
                              fit="contain"
                            />
                          </div>
                        </div>
                        <div style={{ 'font-size': isMobileViewport() ? '11px' : '0.74rem', color: 'var(--nt98-ui-muted)', flex: '1', 'min-width': '0' }}>
                          <div style={{ color: 'var(--nt98-status-accent)', 'font-weight': '700', 'margin-bottom': '4px' }}>
                            LOCAL PREVIEW ACTIVE{shouldMirrorCameraPreview() ? ' (Mirrored)' : ''}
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

                  {/* Voice Input Mode (VAD vs Push-to-Talk) & Retro Console Audio Cues */}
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
                      Voice Input Mode &amp; Retro Console Audio Cues
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Input Mode
                      </span>
                      <div
                        role="radiogroup"
                        aria-label="Voice Input Mode"
                        class="nt98-chip-row"
                        style={mobileChipRowStyle()}
                        onKeyDown={(e) => {
                          if (
                            e.key === 'ArrowLeft' ||
                            e.key === 'ArrowRight' ||
                            e.key === 'ArrowUp' ||
                            e.key === 'ArrowDown'
                          ) {
                            e.preventDefault();
                            const nextMode = voiceUxPrefs().inputMode === 'vad' ? 'ptt' : 'vad';
                            if (nextMode === 'vad') {
                              setPttCapturing(false);
                            }
                            updateVoiceUxPrefs({ inputMode: nextMode });
                            const group = e.currentTarget as HTMLElement | null;
                            const nextRadio = group?.querySelector<HTMLElement>(
                              nextMode === 'vad'
                                ? '[data-testid="nt98-voice-ux-mode-vad"]'
                                : '[data-testid="nt98-voice-ux-mode-ptt"]',
                            );
                            nextRadio?.focus();
                          }
                        }}
                      >
                        <button
                          type="button"
                          role="radio"
                          data-testid="nt98-voice-ux-mode-vad"
                          tabIndex={voiceUxPrefs().inputMode === 'vad' ? 0 : -1}
                          aria-checked={voiceUxPrefs().inputMode === 'vad'}
                          class={`win98-btn ${voiceUxPrefs().inputMode === 'vad' ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => {
                            setPttCapturing(false);
                            updateVoiceUxPrefs({ inputMode: 'vad' });
                          }}
                          data-tip-title="Input Mode: Voice Activity"
                          data-tip="Transmit your microphone automatically whenever you speak."
                        >
                          <Nt98Icon name="mic" />
                          <span>Voice Activity</span>
                        </button>

                        <button
                          type="button"
                          role="radio"
                          data-testid="nt98-voice-ux-mode-ptt"
                          tabIndex={voiceUxPrefs().inputMode === 'ptt' ? 0 : -1}
                          aria-checked={voiceUxPrefs().inputMode === 'ptt'}
                          class={`win98-btn ${voiceUxPrefs().inputMode === 'ptt' ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => updateVoiceUxPrefs({ inputMode: 'ptt' })}
                          data-tip-title="Input Mode: Push-to-Talk"
                          data-tip="Keep microphone gated until you hold your configured Push-to-Talk key."
                        >
                          <Nt98Icon name="mic-off" />
                          <span>Push-to-Talk</span>
                        </button>
                      </div>
                      <Show when={isMobileViewport()}>
                        <div
                          data-testid="nt98-voice-ux-mobile-ptt-note"
                          style={{
                            'font-size': '11px',
                            color: 'var(--nt98-status-warn)',
                            'line-height': '1.35',
                          }}
                        >
                          Requires hardware keyboard on Android — Voice Activity is recommended on touchscreens.
                        </div>
                      </Show>
                    </div>

                    <Show when={voiceUxPrefs().inputMode === 'ptt'}>
                      <div
                        class="win98-inset"
                        style={{
                          padding: '8px 10px',
                          'background-color': 'var(--nt98-ui-bg, #060606)',
                          display: 'flex',
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          'align-items': isMobileViewport() ? 'stretch' : 'center',
                          gap: MOBILE_TOUCH_GAP,
                          'flex-wrap': 'wrap',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'flex-direction': isMobileViewport() ? 'column' : 'row',
                            'align-items': isMobileViewport() ? 'stretch' : 'center',
                            gap: MOBILE_TOUCH_GAP,
                            flex: '1',
                            'min-width': '0',
                          }}
                        >
                          <span style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)' }}>
                            PTT Keybind:
                          </span>
                          <button
                            type="button"
                            data-testid="nt98-voice-ux-ptt-keybind"
                            aria-label="Capture Push-to-Talk Keybind"
                            class={`win98-btn ${pttCapturing() ? 'win98-btn-amber is-active' : ''}`}
                            style={mobileActionBtnStyle()}
                            onClick={() => setPttCapturing((v) => !v)}
                            data-tip-title="Push-to-Talk Keybind"
                            data-tip="Click, then press any key to bind Push-to-Talk (press Esc to cancel)."
                          >
                            {pttCapturing()
                              ? 'Press a key...'
                              : `${formatKeyCodeFriendly(voiceUxPrefs().pttKeyCode)} (${voiceUxPrefs().pttKeyCode})`}
                          </button>
                        </div>

                        <div
                          style={{
                            display: 'flex',
                            'flex-direction': isMobileViewport() ? 'column' : 'row',
                            'align-items': isMobileViewport() ? 'stretch' : 'center',
                            gap: MOBILE_TOUCH_GAP,
                          }}
                        >
                          <label
                            for="nt98-ptt-release-delay"
                            style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)' }}
                          >
                            Release delay:
                          </label>
                          <select
                            id="nt98-ptt-release-delay"
                            data-testid="nt98-voice-ux-release-delay"
                            aria-label="Push-to-Talk Release Delay"
                            class="nt98-select"
                            style={
                              isMobileViewport()
                                ? mobileSelectStyle()
                                : { 'min-width': '135px', 'font-size': '0.78rem', color: 'var(--nt98-ui-text)' }
                            }
                            value={String(voiceUxPrefs().pttReleaseDelayMs)}
                            onChange={(e) =>
                              updateVoiceUxPrefs({
                                pttReleaseDelayMs: Number(e.currentTarget.value),
                              })
                            }
                            data-tip-title="Push-to-Talk Release Delay"
                            data-tip="Hold mic open briefly after releasing your PTT key so word endings are never clipped."
                          >
                            <For each={PTT_RELEASE_DELAY_OPTIONS}>
                              {(ms) => (
                                <option value={String(ms)}>
                                  {ms} ms{ms === 200 ? ' (Default)' : ''}
                                </option>
                              )}
                            </For>
                          </select>
                        </div>
                      </div>
                    </Show>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Retro console audio cues
                      </span>
                      <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                        <button
                          type="button"
                          data-testid="nt98-voice-ux-cue-join"
                          aria-pressed={voiceUxPrefs().cueJoin}
                          class={`win98-btn ${voiceUxPrefs().cueJoin ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => updateVoiceUxPrefs({ cueJoin: !voiceUxPrefs().cueJoin })}
                          data-tip-title="Voice Join Chime"
                          data-tip="Play crisp early-2000s console chime when joining or when a peer enters voice."
                        >
                          <Nt98Icon name="speaker" />
                          <span>Join Chime: {voiceUxPrefs().cueJoin ? 'ON' : 'OFF'}</span>
                        </button>

                        <button
                          type="button"
                          data-testid="nt98-voice-ux-cue-leave"
                          aria-pressed={voiceUxPrefs().cueLeave}
                          class={`win98-btn ${voiceUxPrefs().cueLeave ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => updateVoiceUxPrefs({ cueLeave: !voiceUxPrefs().cueLeave })}
                          data-tip-title="Voice Leave Chime"
                          data-tip="Play crisp early-2000s console chime when leaving or when a peer exits voice."
                        >
                          <Nt98Icon name="speaker" />
                          <span>Leave Chime: {voiceUxPrefs().cueLeave ? 'ON' : 'OFF'}</span>
                        </button>

                        <button
                          type="button"
                          data-testid="nt98-voice-ux-cue-mute"
                          aria-pressed={voiceUxPrefs().cueMute}
                          class={`win98-btn ${voiceUxPrefs().cueMute ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => updateVoiceUxPrefs({ cueMute: !voiceUxPrefs().cueMute })}
                          data-tip-title="Mute / Unmute Chime"
                          data-tip="Play tactile retro console feedback tone when toggling mute or deafen."
                        >
                          <Nt98Icon name="mic" />
                          <span>Mute-Unmute Chime: {voiceUxPrefs().cueMute ? 'ON' : 'OFF'}</span>
                        </button>
                      </div>
                    </div>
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

                    <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                      <button
                        type="button"
                        class={`win98-btn ${deviceState().rnnoiseEnabled ? 'win98-btn-green is-active' : ''}`}
                        style={mobileChipBtnStyle()}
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
                        style={mobileChipBtnStyle()}
                        onClick={() => updateDeviceState({ aecEnabled: !deviceState().aecEnabled })}
                        data-tip-title="Echo Cancellation (AEC)"
                        data-tip="Prevent sound from your speakers from echoing back into your microphone."
                      >
                        Echo Cancellation (AEC): {deviceState().aecEnabled ? 'ON' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${deviceState().agcEnabled ? 'win98-btn-green is-active' : ''}`}
                        style={mobileChipBtnStyle()}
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

                    <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                      <For each={VOICE_BITRATE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={`win98-btn ${deviceState().voiceBitrateKbps === preset.kbps ? 'win98-btn-green is-active' : ''}`}
                            style={mobileChipBtnStyle()}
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
                    TAB 3: STREAMING & BROADCAST STUDIO
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'screenshare'}>
                  <StreamingStudioPanel />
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

                    <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                      <span style={{ color: 'var(--nt98-ui-text, #dedede)' }}>UI Zoom Scale:</span>
                      <input
                        type="range"
                        aria-label="Global UI Zoom Scale"
                        class="nt98-range"
                        style={mobileRangeStyle()}
                        min={80}
                        max={150}
                        step={5}
                        value={Math.round(uiScale() * 100)}
                        onInput={(e) => setUiScale(Number(e.currentTarget.value) / 100)}
                        data-tip-title="Global UI Scale"
                        data-tip="Proportionally scale all AGORA98 panels, text, controls, and minimum panel bounds between 80% and 150%."
                      />
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-status-accent)' }}>
                        {Math.round(uiScale() * 100)}%
                      </strong>
                    </div>

                    <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                      <For each={UI_SCALE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={`win98-btn ${Math.abs(uiScale() - preset) < 0.01 ? 'win98-btn-green is-active' : ''}`}
                            style={mobileChipBtnStyle()}
                            onClick={() => setUiScale(preset)}
                            data-tip-title={`Set UI Scale to ${Math.round(preset * 100)}%`}
                            data-tip={`Apply ${Math.round(preset * 100)}% global UI scale and recalculate scale-aware panel minimums.`}
                          >
                            {Math.round(preset * 100)}%
                          </button>
                        )}
                      </For>
                    </div>

                    <Show when={!isMobileViewport()}>
                      <div
                        class="win98-inset"
                        style={{
                          padding: '6px 8px',
                          'background-color': 'var(--nt98-ui-bg)',
                          'font-size': '0.74rem',
                          color: 'var(--nt98-ui-muted)',
                          'word-break': 'break-word',
                        }}
                      >
                        Scale-Aware Panel Minimums:{' '}
                        <code style={{ color: 'var(--nt98-ui-text)' }}>
                          Sidebar ≥ {scaledMinBounds().sidebarMinW}px · Center ≥ {scaledMinBounds().centerMinW}px · Right ≥ {scaledMinBounds().rightMinW}px · Video Stage ≥ {scaledMinBounds().stageVideoMinH}px
                        </code>
                      </div>
                    </Show>
                  </div>

                  <Show when={!isMobileViewport()}>
                    <div
                      class="nt98-fieldset"
                      style={{
                        'background-color': 'var(--nt98-ui-panel)',
                        'border-color': 'var(--nt98-ui-bevel-hi)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '8px',
                      }}
                    >
                      <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text)', margin: 0 }}>
                        Workspace Docking Layout Preset
                      </div>
                      <div style={{ 'font-size': '0.74rem', color: 'var(--nt98-ui-muted)' }}>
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
                              style={mobileChipBtnStyle()}
                              onClick={() => applyLayoutPreset(id as WorkspaceLayoutPresetId)}
                            >
                              {label}
                            </button>
                          )}
                        </For>
                        <button
                          type="button"
                          class="win98-btn win98-btn-danger"
                          style={mobileChipBtnStyle()}
                          onClick={() => resetWorkspaceLayout()}
                        >
                          Reset Panel Positions
                        </button>
                      </div>
                    </div>
                  </Show>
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
                        'grid-template-columns': isMobileViewport()
                          ? '1fr'
                          : 'repeat(auto-fit, minmax(240px, 1fr))',
                        gap: MOBILE_TOUCH_GAP,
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
                                padding: isMobileViewport() ? '10px 12px' : '9px 10px',
                                'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                                'min-width': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                                'white-space': 'normal',
                                gap: '5px',
                                border: selected()
                                  ? '1px solid var(--nt98-status-accent)'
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
                                      color: 'var(--nt98-status-accent)',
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

                    <div style={{ display: 'flex', 'align-items': 'center', gap: MOBILE_TOUCH_GAP, 'flex-wrap': 'wrap' }}>
                      <span style={{ 'font-size': isMobileViewport() ? '12px' : '0.78rem', color: 'var(--nt98-ui-text)' }}>
                        Accent Intensity:
                      </span>
                      {(
                        [
                          { id: 'subtle', label: 'Subtle (Recommended)', tip: 'Calm soft accent on status dots and receipts only (~10% of screen).' },
                          { id: 'off', label: 'Off (Neutral Silver)', tip: 'Completely neutral silver/gray UI with zero color accent.' },
                          { id: 'classic', label: 'Classic Terminal', tip: 'Higher-contrast classic retro phosphor highlights.' },
                        ] as ReadonlyArray<{ id: AccentIntensity; label: string; tip: string }>
                      ).map((acc) => (
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().accentIntensity === acc.id ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() => updateUserPrefs({ accentIntensity: acc.id })}
                          data-tip-title={`Accent Intensity: ${acc.label}`}
                          data-tip={acc.tip}
                        >
                          {acc.label}
                        </button>
                      ))}
                    </div>

                    <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                      <span style={{ color: 'var(--nt98-ui-text)' }}>
                        Chat History Font Size:
                      </span>
                      <input
                        type="range"
                        aria-label="Chat History Font Size"
                        class="nt98-range"
                        style={mobileRangeStyle()}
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
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
                        {userPrefs().chatFontSizePx} px
                      </strong>
                    </div>

                    <div class="nt98-slider-row" style={mobileSliderRowStyle()}>
                      <span style={{ color: 'var(--nt98-ui-text)' }}>
                        Live Preview Font Size:
                      </span>
                      <input
                        type="range"
                        aria-label="Live Preview Font Size"
                        class="nt98-range"
                        style={mobileRangeStyle()}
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
                      <strong style={{ 'text-align': 'right', color: 'var(--nt98-ui-text)' }}>
                        {userPrefs().previewFontSizePx} px
                      </strong>
                    </div>

                    <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                      <button
                        type="button"
                        class={`win98-btn ${userPrefs().crispPixelMode ? 'win98-btn-green is-active' : ''}`}
                        style={mobileChipBtnStyle()}
                        onClick={() =>
                          updateUserPrefs({ crispPixelMode: !userPrefs().crispPixelMode })
                        }
                        data-tip-title="Font Rendering Mode"
                        data-tip="Switch between smooth antialiased monospace (easier on modern screens) and retro aliased pixel bitmap rendering."
                      >
                        Font Mode:{' '}
                        {userPrefs().crispPixelMode ? 'Crisp Pixel Bitmap' : 'Smooth Crisp Font'}
                      </button>

                      <Show when={!isMobileViewport()}>
                        <button
                          type="button"
                          class={`win98-btn ${userPrefs().showHoverTooltips ? 'win98-btn-green is-active' : ''}`}
                          style={mobileChipBtnStyle()}
                          onClick={() =>
                            updateUserPrefs({ showHoverTooltips: !userPrefs().showHoverTooltips })
                          }
                          data-tip-title="Show Hover Tooltips"
                          data-tip="Show helpful plain-English descriptions whenever you hover over buttons or controls."
                        >
                          Show Hover Tooltips: {userPrefs().showHoverTooltips ? 'ON' : 'OFF'}
                        </button>
                      </Show>
                    </div>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 5: NOTIFICATIONS & MUTE RULES
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'notifications'}>
                  <Show
                    when={
                      (userProfile().presenceStatus === 'dnd' ||
                        userProfile().presenceStatus === 'invisible') &&
                      notificationPrefs().suppressWhenDndOrInvisible
                    }
                  >
                    <div class="nt98-rbac-verdict is-denied">
                      <strong>
                        <Nt98Icon name="bell-off" />{' '}
                        {userProfile().presenceStatus === 'dnd'
                          ? 'DO NOT DISTURB ACTIVE: '
                          : 'INVISIBLE MODE ACTIVE: '}
                      </strong>
                      All message chimes, incoming call ringtones, and system notifications are
                      currently silenced while your status is{' '}
                      {userProfile().presenceStatus === 'dnd' ? 'Do Not Disturb' : 'Invisible'}.
                    </div>
                  </Show>

                  {/* Master Alerts & System Notifications */}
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
                      Notifications, Sounds &amp; Background Alerts
                    </div>

                    <label style={mobileCheckboxLabelStyle()}>
                      <input
                        type="checkbox"
                        checked={notificationPrefs().enabled}
                        onChange={(e) =>
                          updateNotificationPrefs({ enabled: e.currentTarget.checked })
                        }
                      />
                      <span>Enable notifications for messages, calls, and friend requests</span>
                    </label>

                    <label style={mobileCheckboxLabelStyle()}>
                      <input
                        type="checkbox"
                        checked={notificationPrefs().suppressWhenDndOrInvisible}
                        onChange={(e) =>
                          updateNotificationPrefs({
                            suppressWhenDndOrInvisible: e.currentTarget.checked,
                          })
                        }
                      />
                      <span>
                        Silence 100% of notifications, chimes, and call rings when status is Do Not
                        Disturb or Invisible
                      </span>
                    </label>

                    <label style={mobileCheckboxLabelStyle()}>
                      <input
                        type="checkbox"
                        checked={notificationPrefs().osNotifications}
                        onChange={(e) =>
                          updateNotificationPrefs({
                            osNotifications: e.currentTarget.checked,
                          })
                        }
                      />
                      <span>
                        Show native background OS notifications (macOS, Windows, Linux &amp;
                        Android)
                      </span>
                    </label>

                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        gap: MOBILE_TOUCH_GAP,
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span class="nt98-badge">
                        OS Permission: {osPermStatus().toUpperCase()}
                      </span>
                      <Show when={osPermStatus() !== 'granted'}>
                        <button
                          type="button"
                          class="win98-btn win98-btn-primary"
                          style={mobileChipBtnStyle()}
                          onClick={() => {
                            void requestSystemNotificationPermission().then((next) =>
                              setOsPermStatus(next),
                            );
                          }}
                        >
                          <Nt98Icon name="bell" /> Grant OS Notification Permission
                        </button>
                      </Show>
                    </div>

                    <label style={mobileCheckboxLabelStyle()}>
                      <input
                        type="checkbox"
                        checked={notificationPrefs().voiceJoinLeaveCuesEnabled}
                        onChange={(e) =>
                          updateNotificationPrefs({
                            voiceJoinLeaveCuesEnabled: e.currentTarget.checked,
                          })
                        }
                      />
                      <span>Play subtle audio cues when joining or leaving voice calls</span>
                    </label>
                  </div>

                  {/* Sound & Ringtone Controls */}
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
                      Message Chimes, Call Ringtones &amp; Friend Request Sounds
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '5px',
                      }}
                    >
                      <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        Message Chime Policy
                      </span>
                      <div class="nt98-chip-row" style={mobileChipRowStyle()}>
                        <For
                          each={
                            [
                              [
                                'background_or_inactive',
                                'Background or Inactive Chat (Recommended)',
                              ],
                              ['all', 'Every Unmuted Message'],
                              ['off', 'Silent (No Message Chimes)'],
                            ] as ReadonlyArray<readonly [NotificationSoundPolicy, string]>
                          }
                        >
                          {([policyId, label]) => (
                            <button
                              type="button"
                              class={`win98-btn ${
                                notificationPrefs().messageSoundPolicy === policyId
                                  ? 'win98-btn-green is-active'
                                  : ''
                              }`}
                              style={mobileChipBtnStyle()}
                              onClick={() =>
                                updateNotificationPrefs({ messageSoundPolicy: policyId })
                              }
                            >
                              {label}
                            </button>
                          )}
                        </For>
                        <button
                          type="button"
                          class="win98-btn"
                          style={mobileChipBtnStyle()}
                          onClick={() =>
                            playMessageNotificationChime(deviceState().outputVolumePct)
                          }
                        >
                          <Nt98Icon name="speaker" /> Test Message Sound
                        </button>
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        'flex-wrap': 'wrap',
                        gap: MOBILE_TOUCH_GAP,
                      }}
                    >
                      <label style={mobileCheckboxLabelStyle()}>
                        <input
                          type="checkbox"
                          checked={notificationPrefs().callRingtoneEnabled}
                          onChange={(e) =>
                            updateNotificationPrefs({
                              callRingtoneEnabled: e.currentTarget.checked,
                            })
                          }
                        />
                        <span>Play incoming call ringtone when a friend calls you</span>
                      </label>
                      <button
                        type="button"
                        class="win98-btn"
                        style={mobileChipBtnStyle()}
                        onClick={() => playCallRingBurst(deviceState().outputVolumePct)}
                      >
                        <Nt98Icon name="phone" /> Test Call Ringtone
                      </button>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        'flex-wrap': 'wrap',
                        gap: MOBILE_TOUCH_GAP,
                      }}
                    >
                      <label style={mobileCheckboxLabelStyle()}>
                        <input
                          type="checkbox"
                          checked={notificationPrefs().friendRequestAlertEnabled}
                          onChange={(e) =>
                            updateNotificationPrefs({
                              friendRequestAlertEnabled: e.currentTarget.checked,
                            })
                          }
                        />
                        <span>Notify and chime when someone sends or accepts a friend request</span>
                      </label>
                      <button
                        type="button"
                        class="win98-btn"
                        style={mobileChipBtnStyle()}
                        onClick={() => playFriendRequestChime(deviceState().outputVolumePct)}
                      >
                        <Nt98Icon name="user-plus" /> Test Request Chime
                      </button>
                    </div>
                  </div>

                  {/* Active Muted Friends / DMs / Servers / Channels */}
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
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        'flex-wrap': 'wrap',
                        gap: MOBILE_TOUCH_GAP,
                      }}
                    >
                      <div
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                      >
                        Muted Friends, DMs, Servers &amp; Channels (
                        {activeNotificationMuteList().length})
                      </div>
                      <Show when={activeNotificationMuteList().length > 1}>
                        <button
                          type="button"
                          class="win98-btn"
                          style={mobileChipBtnStyle()}
                          onClick={() => {
                            for (const entry of activeNotificationMuteList()) {
                              clearNotificationMute(entry.muteKey);
                            }
                          }}
                        >
                          Unmute All
                        </button>
                      </Show>
                    </div>

                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      Muting a friend in Friends automatically mutes their Direct Message (and vice
                      versa). You can also mute entire servers or individual #channels from any
                      header bell button.
                    </div>

                    <Show
                      when={activeNotificationMuteList().length > 0}
                      fallback={
                        <div
                          class="win98-inset"
                          style={{
                            padding: '10px',
                            'font-size': '11px',
                            color: 'var(--nt98-ui-muted)',
                          }}
                        >
                          No friends, DMs, servers, or channels are currently muted.
                        </div>
                      }
                    >
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '4px',
                        }}
                      >
                        <For each={activeNotificationMuteList()}>
                          {(entry) => (
                            <div
                              class="win98-inset"
                              style={{
                                display: 'flex',
                                'align-items': 'center',
                                'justify-content': 'space-between',
                                'flex-wrap': 'wrap',
                                gap: '8px',
                                padding: '6px 8px',
                                'font-size': '11px',
                              }}
                            >
                              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                                <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                                  <Nt98Icon name="bell-off" /> {entry.label}
                                </strong>
                                <span style={{ color: 'var(--nt98-status-warn)' }}>
                                  {entry.statusLabel}
                                </span>
                              </div>
                              <button
                                type="button"
                                class="win98-btn win98-btn-primary"
                                style={mobileChipBtnStyle()}
                                onClick={() => clearNotificationMute(entry.muteKey)}
                              >
                                <Nt98Icon name="bell" /> Unmute
                              </button>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Match>

                {/* ======================================================
                    TAB 6: SERVERS & NETWORK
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
                        Social &amp; Friends Relay + Multi-Relay Server Pool
                      </span>
                      <span
                        class={`nt98-badge ${socialRelaySlotStatus().mode === 'LIVE' ? 'nt98-badge-green' : 'nt98-badge-amber'}`}
                        style={{ display: 'inline-flex', 'align-items': 'center', gap: '5px' }}
                      >
                        <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                          <circle
                            cx="4"
                            cy="4"
                            r="3.5"
                            fill={socialRelaySlotStatus().mode === 'LIVE' ? 'currentColor' : 'none'}
                            stroke="currentColor"
                            stroke-width="1"
                          />
                        </svg>
                        <span>
                          {socialRelaySlotStatus().mode === 'LIVE'
                            ? 'SOCIAL RELAY LIVE'
                            : 'STANDBY / OFFLINE'}
                        </span>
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
                        'word-break': 'break-word',
                      }}
                    >
                      <div>
                        <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Social &amp; Friends Relay (@handle DMs &amp; TURN):{' '}
                        </span>
                        <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                          https://relay.agora98.workers.dev
                        </code>
                      </div>
                      <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                        <span class="nt98-badge">
                          Active Social URL: {relayStatus().baseUrl || 'Offline Standby'}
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
                        <span
                          class={`nt98-badge ${
                            webrtcStats().connectedPeers > 0 ? 'nt98-badge-green' : ''
                          }`}
                        >
                          WebRTC P2P Peers: {webrtcStats().connectedPeers} (ks-dc:
                          {webrtcStats().ksDataChannelsOpen} · ctrl-dc:
                          {webrtcStats().ctrlDataChannelsOpen ?? 0} · swarm-dc:
                          {webrtcStats().swarmDataChannelsOpen})
                        </span>
                      </div>

                      {/* Multi-Relay Pool Connections */}
                      <div
                        style={{
                          'margin-top': '4px',
                          'padding-top': '6px',
                          'border-top': '1px solid var(--nt98-ui-bevel-mid)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '4px',
                        }}
                      >
                        <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                          Active Multi-Relay Pool ({relayPoolStatuses().length} connection
                          {relayPoolStatuses().length === 1 ? '' : 's'}):
                        </strong>
                        <For each={relayPoolStatuses()}>
                          {(slot) => (
                            <div
                              style={{
                                display: 'flex',
                                'justify-content': 'space-between',
                                'align-items': 'center',
                                gap: '6px',
                                'flex-wrap': 'wrap',
                              }}
                            >
                              <span>
                                <strong style={{ color: 'var(--nt98-ui-text)' }}>
                                  {slot.role === 'social' ? '[SOCIAL]' : '[HOSTED SERVER]'}
                                </strong>{' '}
                                <code>{slot.relayUrl}</code>
                              </span>
                              <span
                                class={`nt98-badge ${
                                  slot.mode === 'LIVE' ? 'nt98-badge-green' : 'nt98-badge-amber'
                                }`}
                              >
                                {slot.mode === 'LIVE'
                                  ? `LIVE · ${slot.subscribedTagCount} tags${slot.rttMs ? ` · ${slot.rttMs} ms` : ''}`
                                  : slot.connecting
                                    ? 'CONNECTING...'
                                    : 'OFFLINE · RECONNECTING'}
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                      <div style={{ 'word-break': 'break-all' }}>
                        <span style={{ color: 'var(--nt98-status-warn)' }}>
                          Rotating 16B Blind-Routing Tag (nt98-blind-route-v1 @ E#
                          {activeChannel().mlsEpoch}):{' '}
                        </span>
                        <code style={{ color: 'var(--nt98-status-accent)' }}>
                          {activeMlsExporters().blindRoutingTagHex}
                        </code>
                      </div>
                      <div style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                        STUN ICE: {DEFAULT_WEBRTC_STUN_SERVERS.map((s) => s.urls).join(' | ')} — SDP
                        &amp; ICE candidates sealed with AES-256-GCM (AAD nt98-webrtc_signal-v1);
                        automatic zero-drop fallback to Blind Relay SSE.
                      </div>

                      {/* Live WebRTC Media & Transport Telemetry */}
                      <div
                        style={{
                          'margin-top': '4px',
                          'padding-top': '6px',
                          'border-top': '1px solid var(--nt98-ui-bevel-mid)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '4px',
                        }}
                      >
                        <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'align-items': 'center' }}>
                          <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                            Live WebRTC Media Telemetry:
                          </strong>
                          <span
                            class={`nt98-badge ${
                              webrtcCallTelemetry().activePeers > 0
                                ? webrtcCallTelemetry().usingTurnRelay
                                  ? 'nt98-badge-amber'
                                  : 'nt98-badge-green'
                                : ''
                            }`}
                          >
                            {webrtcCallTelemetry().activePeers > 0
                              ? webrtcCallTelemetry().usingTurnRelay
                                ? 'CLOUDFLARE TURN RELAY'
                                : 'DIRECT P2P UDP/ICE'
                              : 'IDLE (NO ACTIVE CALL)'}
                          </span>
                          <Show when={webrtcCallTelemetry().activePeers > 0}>
                            <span
                              class={`nt98-badge ${
                                mediaEncryptionMode() === 'sframe-e2ee'
                                  ? 'nt98-badge-green'
                                  : mediaEncryptionMode() === 'sframe-blocked'
                                    ? 'nt98-badge-danger'
                                    : 'nt98-badge-amber'
                              }`}
                            >
                              <Nt98Icon name="lock" />{' '}
                              {mediaEncryptionMode() === 'sframe-e2ee'
                                ? 'SFRAME E2EE'
                                : mediaEncryptionMode() === 'sframe-blocked'
                                  ? 'E2EE BLOCKED'
                                  : 'DTLS-SRTP ONLY (NO SFRAME)'}
                            </span>
                            <span class="nt98-badge">
                              Avg RTT: {Math.round(webrtcCallTelemetry().avgRttMs)} ms
                            </span>
                            <span class="nt98-badge">
                              TX {Math.round(webrtcCallTelemetry().totalTxKbps)} kbps · RX{' '}
                              {Math.round(webrtcCallTelemetry().totalRxKbps)} kbps
                            </span>
                          </Show>
                        </div>

                        <Show when={Object.values(webrtcCallTelemetry().peers).length > 0}>
                          <For each={Object.values(webrtcCallTelemetry().peers)}>
                            {(peer) => (
                              <div style={{ color: 'var(--nt98-ui-muted)' }}>
                                <strong style={{ color: 'var(--nt98-ui-text)' }}>
                                  @{peer.peerHandle}
                                </strong>{' '}
                                · {peer.localCandidateType || 'ice'}→{peer.remoteCandidateType || 'ice'} ({peer.transportProtocol || 'udp'}) · RTT{' '}
                                {Math.round(peer.rttMs)} ms · Audio{' '}
                                {Math.round(peer.rxAudioBitrateKbps || peer.txAudioBitrateKbps)} kbps{' '}
                                {peer.audioCodec || 'opus'} (jitter {peer.rxAudioJitterMs.toFixed(1)} ms, loss{' '}
                                {peer.rxAudioPacketLossPct.toFixed(2)}%)
                                <Show when={peer.rxWidth > 0 || peer.txWidth > 0}>
                                  {` · Video ${peer.rxWidth || peer.txWidth}×${peer.rxHeight || peer.txHeight} @ ${Math.round(peer.rxFps || peer.txFps)} FPS (${Math.round(peer.rxVideoBitrateKbps || peer.txVideoBitrateKbps)} kbps ${peer.videoCodec || ''})`}
                                </Show>
                                <Show when={peer.encoderImplementation || peer.decoderImplementation}>
                                  {` · Impl ${peer.encoderImplementation ? `Enc=${peer.encoderImplementation}` : ''}${peer.encoderImplementation && peer.decoderImplementation ? ' / ' : ''}${peer.decoderImplementation ? `Dec=${peer.decoderImplementation}` : ''}`}
                                </Show>
                              </div>
                            )}
                          </For>
                        </Show>
                      </div>
                    </div>

                    {/* Custom Relay URL Input */}
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : '5px',
                      }}
                    >
                      <label
                        for="nt98-custom-relay-url"
                        style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}
                      >
                        Custom Relay URL
                      </label>
                      <div
                        class="nt98-net-input-row"
                        style={
                          isMobileViewport()
                            ? {
                                'flex-direction': 'column',
                                'align-items': 'stretch',
                                gap: MOBILE_TOUCH_GAP,
                              }
                            : undefined
                        }
                      >
                        <input
                          id="nt98-custom-relay-url"
                          type="text"
                          class="nt98-text-input win98-inset"
                          spellcheck={false}
                          style={mobileTextInputStyle()}
                          value={relayUrlInput()}
                          onInput={(e) => setRelayUrlInput(e.currentTarget.value)}
                          placeholder="https://relay.agora98.workers.dev"
                          data-tip-title="Custom Relay URL"
                          data-tip="Enter any self-hosted AGORA98 blind relay URL or use the default 24/7 Cloud Relay."
                        />
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={mobileActionBtnStyle(true)}
                          disabled={relayConnecting()}
                          onClick={() => void handleConnectRelay()}
                          data-tip-title="Test & Connect Relay"
                          data-tip="Probe the relay endpoint for health and latency, then switch your active connection to it."
                        >
                          {relayConnecting() ? 'Connecting...' : 'Test & Connect'}
                        </button>
                      </div>

                      <div
                        class="nt98-chip-row"
                        style={{
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          gap: isMobileViewport() ? MOBILE_TOUCH_GAP : undefined,
                        }}
                      >
                        <button
                          type="button"
                          class={`win98-btn ${
                            relayStatus().baseUrl === RELAY_PRESET_URLS.CLOUD_DEFAULT
                              ? 'win98-btn-green is-active'
                              : ''
                          }`}
                          style={mobileActionBtnStyle()}
                          onClick={() => void handleConnectRelay(RELAY_PRESET_URLS.CLOUD_DEFAULT)}
                          data-tip-title="Use 24/7 Cloud Relay"
                          data-tip="Switch back to the built-in free global Cloudflare edge relay."
                        >
                          Use 24/7 Cloud Relay
                        </button>
                        <Show when={!isMobileViewport()}>
                          <button
                            type="button"
                            class={`win98-btn ${
                              relayStatus().baseUrl === RELAY_PRESET_URLS.LOCALHOST
                                ? 'win98-btn-amber is-active'
                                : ''
                            }`}
                            style={mobileActionBtnStyle()}
                            onClick={() => void handleConnectRelay(RELAY_PRESET_URLS.LOCALHOST)}
                            data-tip-title="Localhost :4198"
                            data-tip="Connect to a local blind relay running on http://127.0.0.1:4198."
                          >
                            Localhost :4198
                          </button>
                        </Show>
                        <button
                          type="button"
                          class={`win98-btn ${
                            getConfiguredRelayEndpoint() === 'offline'
                              ? 'win98-btn-amber is-active'
                              : ''
                          }`}
                          style={mobileActionBtnStyle()}
                          onClick={() => void handleConnectRelay(RELAY_PRESET_URLS.OFFLINE_SIM)}
                          data-tip-title="Offline Sim"
                          data-tip="Disconnect network relay and run 100% offline autonomous simulator mode."
                        >
                          Offline Sim
                        </button>
                      </div>

                      <Show when={relayNotice()}>
                        {(msg) => (
                          <div style={{ 'font-size': isMobileViewport() ? '11px' : '0.74rem', color: 'var(--nt98-status-accent)' }}>
                            {msg()}
                          </div>
                        )}
                      </Show>
                    </div>
                  </div>

                  {/* 1-Click Private Local Relay (Desktop Only) */}
                  <Show when={!isMobileViewport()}>
                    <div
                      class="nt98-fieldset"
                      style={{
                        'background-color': 'var(--nt98-ui-panel)',
                        'border-color': 'var(--nt98-ui-bevel-hi)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '8px',
                      }}
                    >
                      <div
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                      >
                        Private Local LAN Relay (Optional)
                      </div>
                      <div style={{ 'font-size': '0.74rem', color: 'var(--nt98-ui-muted)' }}>
                        Want to host a zero-storage relay right on this PC for LAN gaming? Click
                        below to start or check <code>http://127.0.0.1:4198</code>.
                      </div>
                      <div class="nt98-chip-row">
                        <button
                          type="button"
                          class="win98-btn win98-btn-green"
                          style={mobileActionBtnStyle(true)}
                          disabled={localRelayBusy()}
                          onClick={() => void handleOneClickLocalRelay()}
                          data-tip-title="1-Click Setup Private Local Relay"
                          data-tip="Check or launch a private zero-plaintext relay on your local machine (127.0.0.1:4198)."
                        >
                          {localRelayBusy()
                            ? 'Setting Up Local Relay...'
                            : '1-Click Setup Private Local Relay'}
                        </button>

                        <Show when={localRelayInfo()?.running}>
                          <button
                            type="button"
                            class="win98-btn"
                            style={mobileActionBtnStyle()}
                            onClick={() =>
                              void handleConnectRelay(
                                localRelayInfo()?.localEndpoint || RELAY_PRESET_URLS.LOCALHOST,
                              )
                            }
                            data-tip-title="Connect to Local Relay"
                            data-tip="Switch your active relay connection to your newly started local relay."
                          >
                            Connect to {localRelayInfo()?.localEndpoint}
                          </button>
                        </Show>
                      </div>

                      <Show when={localRelayInfo()}>
                        {(st) => (
                          <div class={`nt98-rbac-verdict ${st().running ? 'is-ok' : ''}`}>
                            <strong>
                              {st().running ? (
                                <>
                                  <Nt98Icon name="check" />
                                  {' READY: '}
                                </>
                              ) : (
                                'INFO: '
                              )}
                            </strong>
                            {st().detail}
                            <Show when={st().lanEndpoint}>
                              <div style={{ 'margin-top': '4px' }}>
                                LAN Server Relay URL for Friends: <code>{st().lanEndpoint}</code>
                              </div>
                            </Show>
                          </div>
                        )}
                      </Show>
                    </div>
                  </Show>
                </Match>

                {/* ======================================================
                    TAB 6: GAMING & PERFORMANCE
                   ====================================================== */}
                <Match when={settingsActiveTab() === 'gaming'}>
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-color': 'var(--nt98-ui-bevel-hi)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                    >
                      {isMobileViewport()
                        ? 'Mobile Performance & Live Resource Budget'
                        : 'Zero-Lag Gaming Mode & Live Resource Budget'}
                    </div>

                    {/* Live RAM / CPU / GPU Readout */}
                    <div
                      style={{
                        display: 'grid',
                        'grid-template-columns': isMobileViewport()
                          ? '1fr'
                          : 'repeat(auto-fit, minmax(150px, 1fr))',
                        gap: '8px',
                      }}
                    >
                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg)' }}
                      >
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          MEMORY (RAM)
                        </div>
                        <div style={{ 'font-size': '1rem', 'font-weight': '700', color: 'var(--nt98-ui-text)' }}>
                          {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB
                        </div>
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          Core {runtimeTelemetry().rust_core_mb.toFixed(1)} MB · UI {runtimeTelemetry().webview_mb.toFixed(1)} MB
                        </div>
                      </div>

                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg)' }}
                      >
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          CPU USAGE
                        </div>
                        <div style={{ 'font-size': '1rem', 'font-weight': '700', color: 'var(--nt98-status-accent)' }}>
                          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
                        </div>
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          Target &lt;0.5% background
                        </div>
                      </div>

                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg)' }}
                      >
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          GPU COMPOSITOR
                        </div>
                        <div style={{ 'font-size': '1rem', 'font-weight': '700', color: 'var(--nt98-ui-text)' }}>
                          {runtimeTelemetry().gpu_compositor_pct.toFixed(1)}%
                        </div>
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          {runtimeTelemetry().platform.toUpperCase()} · 0 B Disk Cache
                        </div>
                      </div>

                      <div
                        class="win98-inset"
                        style={{ padding: '8px 10px', 'background-color': 'var(--nt98-ui-bg)' }}
                      >
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          LIVE CALL MEDIA
                        </div>
                        <div style={{ 'font-size': '1rem', 'font-weight': '700', color: 'var(--nt98-status-accent)' }}>
                          {webrtcCallTelemetry().activePeers > 0
                            ? `${Math.round(webrtcCallTelemetry().avgRttMs)} ms RTT`
                            : 'Standby'}
                        </div>
                        <div style={{ 'font-size': '0.68rem', color: 'var(--nt98-ui-muted)' }}>
                          {webrtcCallTelemetry().activePeers > 0
                            ? `${webrtcCallTelemetry().usingTurnRelay ? 'TURN' : 'Direct P2P'} · TX ${Math.round(webrtcCallTelemetry().totalTxKbps)} / RX ${Math.round(webrtcCallTelemetry().totalRxKbps)} kbps`
                            : `${runtimeTelemetry().active_mls_groups} MLS groups active`}
                        </div>
                      </div>
                    </div>

                    {/* Gaming & Motion Toggles */}
                    <div
                      class="nt98-chip-row"
                      style={{
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        gap: isMobileViewport() ? MOBILE_TOUCH_GAP : undefined,
                      }}
                    >
                      <Show when={!isMobileViewport()}>
                        <button
                          type="button"
                          class={`win98-btn ${traySuspended() ? 'win98-btn-amber is-active' : 'win98-btn-green'}`}
                          style={mobileActionBtnStyle()}
                          onClick={() => void toggleTraySuspension()}
                          data-tip-title="Minimize-to-Tray Zero-GPU Suspension"
                          data-tip="Pause all UI rendering and CSS animations for 0.0% GPU overhead while playing fullscreen games (voice stays connected)."
                        >
                          Minimize-to-Tray Zero-GPU Suspension: {traySuspended() ? 'ACTIVE' : 'OFF'}
                        </button>
                      </Show>

                      <button
                        type="button"
                        class={`win98-btn ${userPrefs().reduceAnimations ? 'win98-btn-green is-active' : ''}`}
                        style={mobileActionBtnStyle()}
                        onClick={() =>
                          updateUserPrefs({ reduceAnimations: !userPrefs().reduceAnimations })
                        }
                        data-tip-title="Reduce UI Animations"
                        data-tip="Disable slide and dot transitions for maximum responsiveness and zero visual motion."
                      >
                        Reduce UI Animations: {userPrefs().reduceAnimations ? 'ON' : 'OFF'}
                      </button>

                      <button
                        type="button"
                        class={`win98-btn ${isEcoModeActive() ? 'win98-btn-green is-active' : ''}`}
                        style={mobileActionBtnStyle()}
                        aria-pressed={isEcoModeActive()}
                        data-testid="nt98-eco-mode-toggle"
                        onClick={() => setEcoModePref(isEcoModeActive() ? 'off' : 'on')}
                        data-tip-title="Eco / Low-RAM Mode (2010 Hardware Diet)"
                        data-tip="Disable animated CSS transitions/glows, throttle VU meters when silent/hidden, and cap inactive RAM on 8GB / dual-core machines."
                      >
                        Eco / Low-RAM Mode (2010 Hardware Diet): {isEcoModeActive() ? 'ON' : 'OFF'}
                      </button>
                    </div>

                    {/* 2010 Hardware Diet Policy Selector (Auto / Force ON / Force OFF) */}
                    <div
                      class="win98-inset"
                      style={{
                        padding: '8px 10px',
                        'background-color': 'var(--nt98-ui-bg)',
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
                        <strong style={{ 'font-size': '0.76rem', color: 'var(--nt98-ui-text)' }}>
                          Eco / Low-RAM Mode (2010 Hardware Diet) Policy
                        </strong>
                        <span
                          class={`nt98-badge ${isEcoModeActive() ? 'nt98-badge-green' : ''}`}
                          data-testid="nt98-eco-mode-status"
                        >
                          {isEcoModeActive() ? 'ACTIVE' : 'STANDARD'} · {getEcoModePreference().toUpperCase()}
                        </span>
                      </div>
                      <div style={{ 'font-size': '0.7rem', color: 'var(--nt98-ui-muted)' }}>
                        Auto-enables on ≤8 GB RAM or ≤4-core systems: disables CSS glows/transitions,
                        windows chat DOM to 80 rows with offscreen paint skipping, and throttles idle VU meters.
                      </div>
                      <div class="nt98-chip-row">
                        <For
                          each={
                            [
                              { id: 'auto', label: 'Auto (≤8GB / ≤4-Core)' },
                              { id: 'on', label: 'Always ON' },
                              { id: 'off', label: 'OFF (Full Effects)' },
                            ] as ReadonlyArray<{ id: EcoModePreference; label: string }>
                          }
                        >
                          {(opt) => (
                            <button
                              type="button"
                              class={`win98-btn ${getEcoModePreference() === opt.id ? 'win98-btn-green is-active' : ''}`}
                              style={mobileActionBtnStyle()}
                              aria-pressed={getEcoModePreference() === opt.id}
                              data-testid={`nt98-eco-pref-${opt.id}`}
                              onClick={() => setEcoModePref(opt.id)}
                            >
                              {opt.label}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    {/* Desktop-Only Close-to-Tray vs Android Zero-Overhead Audio Priority Guidance */}
                    <Show
                      when={!isMobileViewport()}
                      fallback={
                        <div
                          class="win98-inset"
                          style={{
                            padding: '10px',
                            'background-color': 'var(--nt98-ui-bg)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '4px',
                          }}
                        >
                          <strong style={{ 'font-size': '12px', color: 'var(--nt98-ui-text)' }}>
                            Zero-Overhead Mobile Audio &amp; Battery Priority
                          </strong>
                          <div
                            style={{
                              'font-size': '11px',
                              color: 'var(--nt98-ui-muted)',
                              'line-height': '1.4',
                            }}
                          >
                            AGORA98 uses 0 B persistent disk cache, zero compositor shaders, and
                            hardware-accelerated Opus voice pipelines to keep battery draw minimal
                            during background encrypted voice calls.
                          </div>
                        </div>
                      }
                    >
                      <div
                        class="win98-inset"
                        style={{
                          padding: '10px',
                          'background-color': 'var(--nt98-ui-bg)',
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
                          <strong style={{ 'font-size': '0.78rem', color: 'var(--nt98-ui-text)' }}>
                            Close [×] Minimizes to System Tray (0% GPU Gaming Mode) — DEFAULT OFF
                          </strong>
                          <button
                            type="button"
                            class={`win98-btn ${closeToTrayEnabled() ? 'win98-btn-green is-active' : ''}`}
                            style={mobileActionBtnStyle()}
                            aria-pressed={closeToTrayEnabled()}
                            onClick={() => void setCloseToTrayPreference(!closeToTrayEnabled())}
                            data-tip-title="Close Button Behavior"
                            data-tip="Toggle whether clicking the window Close [×] or macOS Red button exits AGORA98 immediately (OFF) or hides to the system tray (ON)."
                          >
                            {closeToTrayEnabled() ? 'ON — Minimize to Tray' : 'OFF — Quit App Immediately'}
                          </button>
                        </div>
                        <div style={{ 'font-size': '0.74rem', color: 'var(--nt98-ui-muted)', 'line-height': '1.4' }}>
                          When <strong>OFF (default)</strong>, clicking <code>×</code> or the macOS Red traffic light exits AGORA98 immediately. When <strong>ON</strong>, clicking <code>×</code> suspends the WebView to the system tray (0% GPU) while keeping encrypted voice rooms alive.
                        </div>
                      </div>
                    </Show>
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
                      style={{
                        width: '100%',
                        'justify-content': 'space-between',
                        padding: isMobileViewport() ? '8px 10px' : '5px 8px',
                        'min-height': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                        'min-width': isMobileViewport() ? MOBILE_TOUCH_MIN : undefined,
                      }}
                      onClick={() => setDiagOpen((v) => !v)}
                      data-tip-title="Advanced Diagnostics"
                      data-tip="Show developer inspection tools like the MLS Crypto & Wire Inspector and solo Demo Bot toggle."
                    >
                      <span>Advanced Diagnostics</span>
                      <span>
                        {diagOpen() ? (
                          <>
                            <Nt98Icon name="chevron-up" /> Hide
                          </>
                        ) : (
                          <>
                            <Nt98Icon name="chevron-down" /> Expand
                          </>
                        )}
                      </span>
                    </button>

                    <Show when={diagOpen()}>
                      <div
                        style={{
                          'margin-top': '8px',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '10px',
                        }}
                      >
                        <div
                          class="nt98-chip-row"
                          style={{
                            'flex-direction': isMobileViewport() ? 'column' : 'row',
                            gap: isMobileViewport() ? MOBILE_TOUCH_GAP : undefined,
                          }}
                        >
                          <button
                            type="button"
                            class="win98-btn"
                            style={mobileActionBtnStyle()}
                            onClick={() => {
                              batch(() => {
                                closeSettingsModal();
                                setCryptoModalOpen(true);
                              });
                            }}
                            data-tip-title="Open Crypto & Wire Inspector"
                            data-tip="Inspect live MLS encryption epochs, 16-byte blind routing tags, and zero-plaintext relay proof."
                          >
                            Open Crypto &amp; Wire Inspector
                          </button>

                          <button
                            type="button"
                            class={`win98-btn ${userPrefs().demoBotEnabled ? 'win98-btn-green is-active' : ''}`}
                            style={mobileActionBtnStyle()}
                            onClick={() => toggleInteractiveDemoBot()}
                            data-tip-title="Toggle Interactive Demo Bot"
                            data-tip="Enable or disable local simulated peer typing messages for solo testing."
                          >
                            Toggle Interactive Demo Bot: {userPrefs().demoBotEnabled ? 'ON' : 'OFF'}
                          </button>
                        </div>

                        {/* Live WebRTC Peer Telemetry (including Hardware Encoder / Decoder Implementation) */}
                        <div
                          class="win98-inset-panel"
                          data-testid="nt98-diag-webrtc-peer-card"
                          style={{
                            padding: '8px',
                            'background-color': '#050505',
                            'font-size': '11px',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '5px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              'align-items': 'center',
                              'justify-content': 'space-between',
                              'flex-wrap': 'wrap',
                              gap: '6px',
                            }}
                          >
                            <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                              Live WebRTC Peer Telemetry
                            </strong>
                            <span
                              class={`nt98-badge ${
                                webrtcCallTelemetry().activePeers > 0
                                  ? webrtcCallTelemetry().usingTurnRelay
                                    ? 'nt98-badge-amber'
                                    : 'nt98-badge-green'
                                  : ''
                              }`}
                            >
                              {webrtcCallTelemetry().activePeers > 0
                                ? `${webrtcCallTelemetry().activePeers} Active Peer(s) · ${webrtcCallTelemetry().usingTurnRelay ? 'TURN' : 'Direct P2P'} · ${Math.round(webrtcCallTelemetry().avgRttMs)} ms`
                                : 'No Active Call Peers'}
                            </span>
                          </div>
                          <Show
                            when={Object.values(webrtcCallTelemetry().peers).length > 0}
                            fallback={
                              <div style={{ color: 'var(--nt98-ui-muted)' }}>
                                Join a voice call or start screen share to inspect real-time HW/SW
                                encoder &amp; decoder implementations, FPS, and bitrates.
                              </div>
                            }
                          >
                            <For each={Object.values(webrtcCallTelemetry().peers)}>
                              {(peer) => (
                                <div
                                  style={{
                                    color: 'var(--nt98-ui-muted)',
                                    'font-family': 'var(--nt98-font-mono, monospace)',
                                    'font-size': '10.5px',
                                  }}
                                >
                                  <strong style={{ color: 'var(--nt98-ui-text)' }}>
                                    @{peer.peerHandle}
                                  </strong>{' '}
                                  · {peer.localCandidateType || 'ice'}→
                                  {peer.remoteCandidateType || 'ice'} · RTT {Math.round(peer.rttMs)}
                                  ms · TX {Math.round(peer.txVideoBitrateKbps + peer.txAudioBitrateKbps)}
                                  k / RX {Math.round(peer.rxVideoBitrateKbps + peer.rxAudioBitrateKbps)}
                                  k
                                  <Show when={peer.rxWidth > 0 || peer.txWidth > 0}>
                                    {` · ${peer.rxWidth || peer.txWidth}×${peer.rxHeight || peer.txHeight}@${Math.round(peer.rxFps || peer.txFps)}fps (${peer.videoCodec || 'video'})`}
                                  </Show>
                                  {` · Enc=${peer.encoderImplementation || 'n/a'} · Dec=${peer.decoderImplementation || 'n/a'}`}
                                </div>
                              )}
                            </For>
                          </Show>
                        </div>

                        {/* Call & Stream Telemetry Logger */}
                        <div
                          class="win98-inset-panel"
                          data-testid="nt98-call-telemetry-panel"
                          style={{
                            padding: '8px',
                            'background-color': '#050505',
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
                              'flex-wrap': 'wrap',
                              gap: '6px',
                            }}
                          >
                            <strong
                              style={{
                                'font-size': '11px',
                                color: 'var(--nt98-status-accent)',
                              }}
                            >
                              Call &amp; Stream Telemetry Logger
                            </strong>
                            <span class="nt98-badge" style={{ 'font-size': '10px' }}>
                              Session: {callTelemetryLogger.getSessionId()} ·{' '}
                              {telemetryEvents().length} events
                            </span>
                          </div>

                          <div
                            style={{
                              'font-size': '10.5px',
                              color: 'var(--nt98-ui-muted)',
                              'word-break': 'break-all',
                            }}
                          >
                            Log File:{' '}
                            <code style={{ color: 'var(--nt98-ui-text)' }}>
                              {telemetryDiskPath() ||
                                callTelemetryLogger.getDiskPath() ||
                                'localStorage://nt98.call_telemetry_log.v1'}
                            </code>
                            <Show when={telemetryDiskBytes() > 0}>
                              {` (${(telemetryDiskBytes() / 1024).toFixed(1)} KB)`}
                            </Show>
                          </div>

                          <div
                            class="nt98-chip-row"
                            style={{
                              'flex-direction': isMobileViewport() ? 'column' : 'row',
                              gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '6px',
                            }}
                          >
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              data-testid="nt98-telemetry-copy-jsonl"
                              style={mobileActionBtnStyle()}
                              disabled={telemetryBusy()}
                              onClick={() => void handleCopyTelemetryJsonl()}
                            >
                              Copy JSONL
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              data-testid="nt98-telemetry-refresh-disk"
                              style={mobileActionBtnStyle()}
                              disabled={telemetryBusy()}
                              onClick={() => void handleRefreshTelemetryDisk()}
                            >
                              {telemetryBusy() ? 'Loading...' : 'Refresh / Load Disk Log'}
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-danger"
                              data-testid="nt98-telemetry-clear"
                              style={mobileActionBtnStyle()}
                              disabled={telemetryBusy()}
                              onClick={() => void handleClearTelemetryLog()}
                            >
                              Clear Log
                            </button>
                          </div>

                          <Show when={telemetryFeedback()}>
                            {(msg) => (
                              <div
                                role="status"
                                style={{
                                  'font-size': '10.5px',
                                  color: 'var(--nt98-status-accent)',
                                }}
                              >
                                {msg()}
                              </div>
                            )}
                          </Show>

                          <div
                            class="win98-inset"
                            data-testid="nt98-telemetry-log-tail"
                            style={{
                              'max-height': '220px',
                              'overflow-y': 'auto',
                              'overflow-x': 'auto',
                              padding: '6px 8px',
                              'background-color': '#020202',
                              'font-family': 'var(--nt98-font-mono, monospace)',
                              'font-size': '10.5px',
                              'line-height': '1.42',
                              color: 'var(--nt98-ui-text)',
                              'white-space': 'pre',
                            }}
                          >
                            <Show
                              when={telemetryEvents().length > 0}
                              fallback={
                                <span style={{ color: 'var(--nt98-ui-muted)' }}>
                                  No telemetry events recorded yet. Start a call, screen share,
                                  popout, or friend request to see live zero-plaintext diagnostic
                                  events here.
                                </span>
                              }
                            >
                              <For each={[...telemetryEvents()].reverse().slice(0, 120)}>
                                {(ev) => (
                                  <div
                                    style={{
                                      color:
                                        ev.event.includes('error') ||
                                        ev.event.includes('fail') ||
                                        ev.event.includes('retry')
                                          ? 'var(--nt98-status-warn)'
                                          : 'var(--nt98-ui-text)',
                                    }}
                                  >
                                    {formatTelemetryEventLine(ev)}
                                  </div>
                                )}
                              </For>
                            </Show>
                          </div>
                        </div>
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
                              {st().updateAvailable ? (
                                `Update v${st().latestVersion} Available`
                              ) : (
                                <>
                                  <Nt98Icon name="check" />
                                  {` Up to date (v${st().currentVersion})`}
                                </>
                              )}
                            </span>
                          </Show>
                        )}
                      </Show>
                    </div>

                    {/* Auto-Check Checkbox & Check Now */}
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'justify-content': 'space-between',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: '10px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        style={mobileCheckboxLabelStyle()}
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
                        style={mobileActionBtnStyle()}
                        disabled={updateChecking()}
                        onClick={() => void runAppUpdateCheck()}
                        data-tip-title="Check for Updates Now"
                        data-tip="Contact GitHub Releases to check if a newer AGORA98 installer is available."
                      >
                        {updateChecking() ? 'Checking for Updates...' : 'Check for Updates Now'}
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

                    {/* Segmented Win98 APK OTA Download / SHA-256 Verification Progress Bar */}
                    <Show when={apkProgress()}>
                      {(prog) => {
                        const pct = () => computeApkProgressPct(prog());
                        const filled = () => Math.max(0, Math.min(20, Math.round((pct() / 100) * 20)));
                        const phaseLabel = () => formatApkPhaseText(prog());
                        const blockColor = () =>
                          prog().phase === 'error'
                            ? 'var(--nt98-status-danger)'
                            : prog().phase === 'verifying' || prog().phase === 'permission_required'
                              ? 'var(--nt98-status-warn)'
                              : 'var(--nt98-status-accent)';
                        return (
                          <div
                            data-testid="nt98-apk-progress"
                            class="win98-inset"
                            style={{
                              padding: '8px 10px',
                              'background-color': 'var(--nt98-ui-bg, #060606)',
                              display: 'flex',
                              'flex-direction': 'column',
                              gap: isMobileViewport() ? MOBILE_TOUCH_GAP : '6px',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                'justify-content': 'space-between',
                                'align-items': 'center',
                                gap: '8px',
                                'font-size': '11px',
                              }}
                            >
                              <span
                                style={{
                                  color:
                                    prog().phase === 'error'
                                      ? 'var(--nt98-status-danger)'
                                      : 'var(--nt98-ui-text, #dedede)',
                                }}
                              >
                                {phaseLabel()}
                              </span>
                              <strong style={{ color: blockColor() }}>{pct()}%</strong>
                            </div>
                            <div
                              role="progressbar"
                              aria-label="Update Download and Verification Progress"
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={pct()}
                              aria-valuetext={`${pct()}% — ${phaseLabel()}`}
                              class="win98-inset"
                              style={{
                                display: 'grid',
                                'grid-template-columns': 'repeat(20, minmax(0, 1fr))',
                                gap: '2px',
                                padding: '3px',
                                height: '18px',
                                'background-color': '#000000',
                              }}
                            >
                              <For each={APK_PROGRESS_SEGMENT_INDICES}>
                                {(segIdx) => (
                                  <span
                                    aria-hidden="true"
                                    style={{
                                      display: 'block',
                                      width: '100%',
                                      height: '100%',
                                      'background-color':
                                        segIdx < filled()
                                          ? blockColor()
                                          : 'var(--nt98-ui-panel, #0c0c0c)',
                                    }}
                                  />
                                )}
                              </For>
                            </div>
                            <Show
                              when={
                                prog().phase === 'ready' ||
                                prog().phase === 'permission_required' ||
                                prog().phase === 'done'
                              }
                            >
                              <div>
                                <button
                                  type="button"
                                  class="win98-btn win98-btn-green"
                                  style={mobileActionBtnStyle(true)}
                                  onClick={() => {
                                    if (typeof window !== 'undefined') {
                                      const androidBridge = (
                                        window as unknown as {
                                          __NT98_ANDROID__?: { installPendingApk?: () => unknown };
                                        }
                                      ).__NT98_ANDROID__;
                                      if (typeof androidBridge?.installPendingApk === 'function') {
                                        androidBridge.installPendingApk();
                                      } else {
                                        window.dispatchEvent(
                                          new CustomEvent('nt98:apk-install-request'),
                                        );
                                        void handleInstallOrDownload();
                                      }
                                    }
                                  }}
                                >
                                  Install Verified Update
                                </button>
                              </div>
                            </Show>
                          </div>
                        );
                      }}
                    </Show>

                    {/* 1-Click Download & Install Update + Releases Page Link */}
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        gap: MOBILE_TOUCH_GAP,
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={mobileActionBtnStyle(true)}
                        disabled={installingUpdate() || updateChecking()}
                        onClick={() => void handleInstallOrDownload()}
                        data-tip-title="1-Click Download & Install Update"
                        data-tip="Download the verified installer for your operating system (with SHA-256 checksum verification when available)."
                      >
                        {installingUpdate()
                          ? 'Downloading Update...'
                          : '1-Click Download & Install Update'}
                      </button>

                      <a
                        href={updateCheckState()?.releaseUrl || GITHUB_LATEST_RELEASE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="win98-btn"
                        style={{
                          'text-decoration': 'none',
                          ...(isMobileViewport() ? mobileActionBtnStyle() : {}),
                        }}
                        data-tip-title="Open GitHub Releases Page"
                        data-tip="Open the official AGORA98 GitHub Releases page in your web browser."
                      >
                        View All Releases on GitHub
                      </a>
                    </div>

                    <Show when={installFeedback()}>
                      {(fb) => (
                        <div class={`nt98-rbac-verdict ${fb().ok ? 'is-ok' : 'is-denied'}`}>
                          <strong>
                            {fb().ok ? (
                              <>
                                <Nt98Icon name="check" />
                                {' UPDATE ACTION: '}
                              </>
                            ) : (
                              '[UPDATE ERROR] '
                            )}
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
              gap: MOBILE_TOUCH_GAP,
              padding: isMobileViewport() ? '8px 10px' : '7px 12px',
              'background-color': 'var(--nt98-ui-panel)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi)',
              'flex-shrink': '0',
            }}
          >
            <span style={{ 'font-size': isMobileViewport() ? '11px' : '0.74rem', color: 'var(--nt98-ui-muted)' }}>
              Changes save automatically unless marked with a Save button.
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={
                isMobileViewport()
                  ? {
                      'min-height': MOBILE_TOUCH_MIN,
                      'min-width': 'max(88px, var(--nt98-mobile-touch-min, 48px))',
                      padding: '8px 16px',
                      'font-weight': '700',
                      'font-size': '14px',
                      'flex-shrink': '0',
                    }
                  : { padding: '0.35rem 0.9rem', 'font-weight': '700', 'font-size': '0.78rem' }
              }
              onClick={handleDoneCloseSettings}
              data-tip-title="Save & Close Settings"
              data-tip="Apply any pending valid edits and return to the main AGORA98 window."
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};
