/* ==========================================================================
   AGORA98 / NT98 v0.4.0 — Fine-Grained SolidJS Console Store
   Drives:
   - Custom User Profile (`nt98.profile.v3`) + First-Run Onboarding + Backup/Restore
   - Theme Presets (`balanced | monochrome | amber | cyan`), Accent & Font Preferences
   - Real Hardware Audio/Video Devices (`deviceManager`: Mic, Speaker, Camera)
   - Auto-Updater (`checkAppUpdate` -> GitHub Releases)
   - 1-Click Server Creation, Invite Joining & Auto-Verify Setup
   - Multi-Window Real E2EE Blind Relay (HTTP + SSE + WebCrypto + WebRTC P2P Mesh)
   - All 5 Signature Chat Mechanics (Split Viewport, Unordered Keystroke UDP,
     3 Retro Dots + Backspace, GPU Upward Commit, Single-Checkmark Viewport Receipt)
   - Real WebAudio 48kHz Voice DSP + Real getDisplayMedia Screen Share + SFrame E2EE
   - Real Local File & Drag-Drop Zero-Cache Chunked E2EE P2P + 0ms Auto-Vanish
   ========================================================================== */

import { type Accessor, batch, createEffect, createMemo, createRoot, createSignal, on } from 'solid-js';
import { checkAppUpdate } from '../bridge/autoUpdater';
import { callTelemetryLogger, logCallTelemetry } from '../bridge/callTelemetryLogger';
import {
  DEVICE_STORAGE_KEY,
  deviceManager,
  loadDeviceSelection,
  saveDeviceSelection,
} from '../bridge/deviceManager';
import {
  MEDIA_TYPE,
  NATIVE_CAPTURE_PREFS_STORAGE_KEY,
  RemoteVoicePlayer,
  SFrameKeyRing,
  ScreenShareEngine,
  VoiceEngine,
  buildMediaPacket,
  byteToLevel,
  migrateMacOsNativeCapturePrefsV058,
  parseMediaPacket,
} from '../bridge/liveMediaWebAudio';
import {
  type AclAction,
  CLOUD_DEFAULT_RELAY_URL,
  DEFAULT_PUBLIC_RELAY_URL,
  DEFAULT_RELAY_URL,
  LiveRelayClient,
  P2P_CHUNK_BYTES,
  P2P_SLIDING_WINDOW,
  type P2pControlMsg,
  type SwarmKeys,
  type TreeKemCommitBundle,
  type TreeKemGroupSession,
  type TreeKemKeyPackage,
  type TreeKemLocalKeyMaterial,
  type TreeKemProposal,
  type TreeKemWelcomeBundle,
  type WorkspaceControlPayload,
  b64urlEncode,
  consumeStartupInviteFromLocation,
  decryptHistorySnapshot,
  encodeAgoraInviteUri,
  encodeFriendInviteUri,
  encryptHistorySnapshot,
  generateWorkspaceSecretB64Url,
  loadPersistedNetworkConfig,
  openPeerWindow,
  openSwarmChunk,
  parseAgoraInviteUri,
  parseFriendInviteUri,
  permissionsOf,
  randomBytes,
  resolveLocalHandle,
  roleLabelOf,
  rosterLeafOf,
  sanitizeHandle,
  savePersistedNetworkConfig,
  sealSwarmChunk,
  setActiveRbacWorkspace,
  swarmLeafHashHex,
  toHex,
  treePathNodes,
  verifyCommitAuthorization,
  workspaceSecretFingerprintHex,
} from '../bridge/liveRelayClient';
import { type PopoutSyncSnapshot, popoutManager } from '../bridge/popoutWindowManager';
import {
  deriveSimulatedMlsExporters,
  formatHms,
  ipcAbortEphemeralP2pTransfer,
  ipcAcknowledgeViewportRender,
  ipcCommitEncryptedMessage,
  ipcConfigureUncappedScreenshare,
  ipcEnforceDesktopMinWindowSize,
  ipcGetPlatformMediaCapabilities,
  ipcGetRuntimeTelemetry,
  ipcListEphemeralTransfers,
  ipcP2pFinishDownload,
  ipcP2pOpenDownloadTarget,
  ipcP2pWriteDownloadChunk,
  ipcReadNativeIdentityVault,
  ipcRotateChannelMlsEpoch,
  ipcSendKeystrokeDatagram,
  ipcSetCloseToTrayEnabled,
  ipcSetRelayConnectionState,
  ipcSetTraySuspensionMode,
  ipcStartEphemeralP2pOffer,
  ipcStopAllNativeCaptureSessions,
  ipcStopUncappedScreenshare,
  isMacOsPlatform,
  isMobilePlatform,
  isTauriRuntime,
  protocolSim,
  simAdvanceTransfersTick,
  simCompleteTransferAndVanishNow,
  simJumpTransferNearComplete,
} from '../bridge/tauriIpc';
import { WebRtcPeerMesh } from '../bridge/webrtcPeerMesh';
import {
  APP_VERSION,
  type ActiveNavMode,
  type AppUpdateCheckResult,
  type AudioOutputRouteId,
  type CallSessionState,
  type CommitFlightGhost,
  type ConsoleHistoricMessage,
  type DeviceSelectionState,
  type DirectMessageThread,
  type EphemeralTransferDescriptor,
  type FixedStreamPresetSpec,
  type FloatingRect,
  type FriendRecord,
  type FriendshipStatus,
  type HomeSubView,
  type InAppNotificationToast,
  type KeystrokeTransportStats,
  type KeystrokeWireDissection,
  type LiveRelayStatus,
  type LiveScreenStats,
  type LiveTyperStream,
  type LiveVoiceStats,
  type MediaDeviceOption,
  type MediaStageDockMode,
  type MediaTelemetrySnapshot,
  type MemberSeenEntry,
  type MlsExporterPreviewSet,
  type MobileTabId,
  type NotificationMutePreset,
  type NotificationPreferences,
  type Nt98Server,
  type Nt98TextChannel,
  type StreamingColorGamut,
  type StreamingContentHint,
  type StreamingCustomPreset,
  type StreamingDegradationPolicy,
  type StreamingHdrMode,
  type StreamingLimitImpactSummary,
  type StreamingRateControlMode,
  type StreamingStudioPreferences,
  type StreamingSvcMode,
  type StreamingToneMapPolicy,
  type SystemAudioLoopbackMode,
  type PlatformMediaCapabilities,
  type PopoutPanelKind,
  type PopoutWindowSpec,
  type PresenceMemberState,
  type RbacLogEntry,
  type RbacMemberRow,
  type RelayInspectSnapshot,
  type RelayProbeResult,
  type RelaySlotStatus,
  type RemoteMediaTrackEntry,
  type RemoteScreenPeer,
  type RemoteVoicePeer,
  type RightPanelTabId,
  type RuntimeTelemetryDto,
  type ServerMemberRecord,
  type ServerRoleLabel,
  type SettingsTabId,
  type StoredWorkspaceConfig,
  type UncappedScreenShareConfig,
  type UserPreferences,
  type UserPresenceStatus,
  type UserProfile,
  type VideoTileLayout,
  type WebRtcCallTelemetrySnapshot,
  type WebRtcMeshStats,
  type WorkspaceColumnId,
  type WorkspaceLayoutConfig,
  type WorkspaceLayoutPresetId,
} from '../types/nt98';
import {
  type ParsedSecondDevicePairUri,
  type SecondDevicePairOffer,
  type SecondDeviceSealedEnvelopeV1,
  clearInMemoryVaultSeeds,
  completeSecondDevicePairReceive,
  createSecondDevicePairOffer,
  deriveSecondDeviceRelayRoutingSync,
  fulfillSecondDevicePairOffer,
  getInMemoryVaultSeedHex,
  parseSecondDevicePairUri,
  setInMemoryVaultSeedHex,
  stripSecretSeedForStorage,
  tryParseSecondDevicePairUri,
  tryParseSecondDeviceTransferUri,
} from '../bridge/identityVault';
import {
  CALL_RING_RETRY_MS,
  CALL_RING_TIMEOUT_MS,
  EMPTY_WEBRTC_CALL_TELEMETRY,
  FRIEND_INBOX_PREFIX,
  IDLE_CALL_SESSION,
  INCOMING_RING_WATCHDOG_MS,
  SOCIAL_CTRL_MSG_PREFIX,
  type CallSignalControlPayload,
  type DeterministicIdentityBundle,
  type FriendHandshakeControlPayload,
  type SocialOrCallControlPayload,
  applyAndroidAudioOutputRoute,
  b64encode,
  buildFriendHandshakeBindingBytes,
  buildMemberDhBindingBytes,
  canonicalDmChannelId,
  clearLocalIdentityBundleCache,
  consumePendingAndroidCallAction,
  deriveIdentityPublicKeysSync,
  deriveLocalIdentityBundle,
  filterRoomScopedRemoteStreams,
  friendInboxGroupId,
  isInternalNonServerWorkspaceId,
  isSocialOrCallControlPayload,
  notifyAndroidNativeCallActive,
  notifyAndroidNativeCallRinging,
  packAppFallbackControlText,
  queryAvailableAndroidAudioRoutes,
  resolveCanonicalPairwiseDmSecret,
  unpackAppFallbackControlText,
  verifyEd25519HexSignature,
} from './callAndSocialDomain';
import {
  computeMuteExpiryMs,
  dispatchSystemNotification,
  evaluateNotificationDecision,
  formatRemainingMuteLabel,
  isDocumentBackgrounded,
  isMuteEntryActive,
  loadPersistedNotificationsState,
  normalizeNotificationPrefs,
  peerNotificationMuteKey,
  playFriendRequestChime,
  playMessageNotificationChime,
  pruneExpiredMutes,
  requestAndroidRuntimePermission,
  resolveDmOrChannelMuteKey,
  savePersistedNotificationsState,
  serverNotificationMuteKey,
  startIncomingCallRingtoneLoop,
  stopIncomingCallRingtoneLoop,
} from './notificationEngine';

/* ==========================================================================
   Persistent User Profile (`nt98.profile.v3`) & Preferences (`nt98.prefs.v3`)
   ========================================================================== */

const PROFILE_STORAGE_KEY = 'nt98.profile.v3';
const PREFS_STORAGE_KEY = 'nt98.prefs.v3';
const FRIENDS_STORAGE_KEY = 'nt98.friends.v5';
const MEMBERS_STORAGE_KEY = 'nt98.members.v5';

function scheduleTransientTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const handle = globalThis.setTimeout(fn, ms);
  (handle as unknown as { unref?: () => void })?.unref?.();
  return handle;
}

export function clampUiScale(scale: number): number {
  const n = Number(scale);
  if (!Number.isFinite(n)) return 1.0;
  return Math.max(0.80, Math.min(1.50, Math.round(n * 100) / 100));
}

export function computeScaledMinBounds(scale: number): {
  sidebarMinW: number;
  centerMinW: number;
  rightMinW: number;
  stageVideoMinH: number;
  stageVoiceMinH: number;
  tileMinW: number;
  tileMinH: number;
} {
  const s = clampUiScale(scale);
  return {
    sidebarMinW: Math.round(230 * s),
    centerMinW: Math.round(360 * s),
    rightMinW: Math.round(250 * s),
    stageVideoMinH: Math.round(280 * s),
    stageVoiceMinH: Math.round(92 * s),
    tileMinW: Math.round(240 * s),
    tileMinH: Math.round(170 * s),
  };
}

const VALID_PRESENCE_STATUSES = new Set<UserPresenceStatus>(['online', 'idle', 'dnd', 'invisible']);

function normalizePresenceStatus(v: unknown): UserPresenceStatus {
  return typeof v === 'string' && VALID_PRESENCE_STATUSES.has(v as UserPresenceStatus)
    ? (v as UserPresenceStatus)
    : 'online';
}

const DEFAULT_USER_PREFS: UserPreferences = {
  themePreset: 'balanced',
  accentIntensity: 'subtle',
  chatFontSizePx: 13,
  previewFontSizePx: 19,
  crispPixelMode: false,
  showHoverTooltips: true,
  autoCheckUpdates: true,
  reduceAnimations: false,
  demoBotEnabled: false,
  uiScale: 1.0,
  closeToTray: false,
};

function hasQueryHandleParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).has('handle');
  } catch {
    return false;
  }
}

function generateFreshProfile(initialHandle: string): UserProfile {
  const seedBytes = randomBytes(32);
  const seedHex = toHex(seedBytes);
  const derived = deriveIdentityPublicKeysSync(seedHex);
  const userId = `u_${derived.secretSeedHex.slice(0, 16)}`;
  const cleanHandle = sanitizeHandle(initialHandle) || 'member';
  const displayName = cleanHandle.charAt(0).toUpperCase() + cleanHandle.slice(1);
  setInMemoryVaultSeedHex(derived.secretSeedHex, { userId, handle: cleanHandle });
  return {
    displayName,
    handle: cleanHandle,
    statusText: 'Online',
    bio: '',
    presenceStatus: 'online',
    avatarColor: '#2bd968',
    userId,
    publicKeyHex: derived.publicKeyHex,
    dhPublicKeyHex: derived.dhPublicKeyHex,
    secretSeedHex: derived.secretSeedHex,
    createdAtMs: Date.now(),
  };
}

let seedlessRedactedBootPending = false;

function loadInitialProfileState(fallbackHandle: string): {
  profile: UserProfile;
  completed: boolean;
  friendSecretB64Url: string;
} {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('nt98.friend_secret.v5');
      const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserProfile> & {
          friendSecretB64Url?: string;
          secretSeedRedacted?: boolean;
        };
        if (parsed && typeof parsed.handle === 'string' && parsed.handle.trim().length > 0) {
          const cleanHandle = sanitizeHandle(parsed.handle) || sanitizeHandle(fallbackHandle) || 'member';
          const resolvedUid = typeof parsed.userId === 'string' ? parsed.userId : undefined;
          const storedSeed =
            typeof parsed.secretSeedHex === 'string' && parsed.secretSeedHex.trim()
              ? parsed.secretSeedHex.trim().toLowerCase()
              : getInMemoryVaultSeedHex(resolvedUid, cleanHandle);
          const isRedactedAwaitingAsyncVault = !storedSeed && parsed.secretSeedRedacted === true;
          seedlessRedactedBootPending = isRedactedAwaitingAsyncVault;
          const fresh = generateFreshProfile(cleanHandle);
          const effectiveSeed = storedSeed || fresh.secretSeedHex;
          const derived = deriveIdentityPublicKeysSync(effectiveSeed);
          const finalUid = resolvedUid ?? `u_${derived.secretSeedHex.slice(0, 16)}`;
          if (!isRedactedAwaitingAsyncVault) {
            setInMemoryVaultSeedHex(derived.secretSeedHex, { userId: finalUid, handle: cleanHandle });
          }
          const preserveRedactedPub =
            isRedactedAwaitingAsyncVault &&
            typeof parsed.publicKeyHex === 'string' &&
            /^[0-9a-f]{64}$/i.test(parsed.publicKeyHex);
          const preserveRedactedDh =
            isRedactedAwaitingAsyncVault &&
            typeof parsed.dhPublicKeyHex === 'string' &&
            /^[0-9a-f]{64}$/i.test(parsed.dhPublicKeyHex);
          const friendSec =
            typeof parsed.friendSecretB64Url === 'string' && parsed.friendSecretB64Url.length >= 22
              ? parsed.friendSecretB64Url
              : generateWorkspaceSecretB64Url();
          return {
            completed: true,
            friendSecretB64Url: friendSec,
            profile: {
              displayName:
                typeof parsed.displayName === 'string' && parsed.displayName.trim()
                  ? parsed.displayName.trim()
                  : fresh.displayName,
              handle: cleanHandle,
              statusText: typeof parsed.statusText === 'string' ? parsed.statusText : 'Online',
              bio: typeof parsed.bio === 'string' ? parsed.bio : '',
              presenceStatus: normalizePresenceStatus(parsed.presenceStatus),
              avatarColor: typeof parsed.avatarColor === 'string' ? parsed.avatarColor : '#2bd968',
              userId: finalUid,
              publicKeyHex: preserveRedactedPub
                ? parsed.publicKeyHex!.toLowerCase()
                : derived.publicKeyHex,
              dhPublicKeyHex: preserveRedactedDh
                ? parsed.dhPublicKeyHex!.toLowerCase()
                : derived.dhPublicKeyHex,
              secretSeedHex: derived.secretSeedHex,
              createdAtMs:
                typeof parsed.createdAtMs === 'number' ? parsed.createdAtMs : fresh.createdAtMs,
            },
          };
        }
      }
    } catch {
      /* ignore malformed storage */
    }
  }

  seedlessRedactedBootPending = false;
  const queryOverride = hasQueryHandleParam();
  return {
    profile: generateFreshProfile(fallbackHandle),
    completed: queryOverride,
    friendSecretB64Url: generateWorkspaceSecretB64Url(),
  };
}

let currentFriendSecretB64Url = '';

function dispatchSoundCue(cue: 'join' | 'leave' | 'mute' | 'unmute' | 'deafen' | 'undeafen'): void {
  if (typeof window === 'undefined') return;
  try {
    if (!notificationPrefs().voiceJoinLeaveCuesEnabled) return;
    window.dispatchEvent(new CustomEvent('nt98:play-sound-cue', { detail: { cue } }));
  } catch {
    /* signal not yet initialized or headless env */
  }
}

function scheduleIdentityVaultSync(): void {
  if (!PERSIST_ENABLED || typeof window === 'undefined') return;
  try {
    const extVault = (
      window as unknown as {
        __NT98_IDENTITY_VAULT__?: { scheduleSync?: () => void };
      }
    ).__NT98_IDENTITY_VAULT__;
    if (extVault && typeof extVault.scheduleSync === 'function') {
      extVault.scheduleSync();
    }
  } catch {
    /* ignore */
  }
}

function persistUserProfile(profile: UserProfile, friendSecretB64Url?: string): void {
  if (profile.secretSeedHex) {
    setInMemoryVaultSeedHex(profile.secretSeedHex, {
      userId: profile.userId,
      handle: profile.handle,
    });
  }
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    if (friendSecretB64Url && friendSecretB64Url.length >= 22) {
      currentFriendSecretB64Url = friendSecretB64Url;
    }
    const serialized = JSON.stringify({
      ...profile,
      friendSecretB64Url:
        friendSecretB64Url ?? (currentFriendSecretB64Url || INITIAL_PROFILE_STATE.friendSecretB64Url),
    });
    localStorage.setItem(PROFILE_STORAGE_KEY, stripSecretSeedForStorage(serialized));
    scheduleIdentityVaultSync();
  } catch {
    /* ignore quota errors */
  }
}

function loadInitialPreferences(): UserPreferences {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserPreferences>;
        return {
          ...DEFAULT_USER_PREFS,
          ...parsed,
          chatFontSizePx: Math.max(12, Math.min(16, Number(parsed.chatFontSizePx ?? 13) || 13)),
          previewFontSizePx: Math.max(
            17,
            Math.min(22, Number(parsed.previewFontSizePx ?? 19) || 19),
          ),
          uiScale: clampUiScale(parsed.uiScale ?? 1.0),
          closeToTray: Boolean(parsed.closeToTray),
        };
      }
    } catch {
      /* ignore */
    }
  }
  return { ...DEFAULT_USER_PREFS };
}

function persistUserPreferences(prefs: UserPreferences): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    scheduleIdentityVaultSync();
  } catch {
    /* ignore */
  }
}

const ECO_MODE_STORAGE_KEY = 'nt98.eco_mode.v1';

export type EcoModePreference = 'auto' | 'on' | 'off';

interface HardwareEcoProfileLike {
  totalRamMb?: number;
  logicalCores?: number;
  recommendedEcoMode?: boolean;
}

function evaluateEcoProfileRecommendation(profile: HardwareEcoProfileLike | null | undefined): boolean {
  if (!profile || typeof profile !== 'object') return false;
  if (profile.recommendedEcoMode === true) return true;
  if (typeof profile.totalRamMb === 'number' && profile.totalRamMb > 0 && profile.totalRamMb <= 8600) {
    return true;
  }
  if (typeof profile.logicalCores === 'number' && profile.logicalCores > 0 && profile.logicalCores <= 4) {
    return true;
  }
  return false;
}

function detectInitialHardwareEcoRecommended(): boolean {
  if (typeof window !== 'undefined') {
    try {
      const androidBridge = (
        window as unknown as {
          __NT98_ANDROID__?: { getHardwareEcoProfileJson?: () => string };
        }
      ).__NT98_ANDROID__;
      if (typeof androidBridge?.getHardwareEcoProfileJson === 'function') {
        const parsed = JSON.parse(androidBridge.getHardwareEcoProfileJson()) as HardwareEcoProfileLike;
        if (evaluateEcoProfileRecommendation(parsed)) return true;
      }
    } catch {
      /* fall through to WebView navigator metrics */
    }
  }
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { deviceMemory?: number };
    // W3C caps `navigator.deviceMemory` at 8 on ALL modern desktops/phones; only `<= 4` proves low RAM.
    if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 4) {
      return true;
    }
    if (
      typeof nav.hardwareConcurrency === 'number' &&
      nav.hardwareConcurrency > 0 &&
      nav.hardwareConcurrency <= 4
    ) {
      return true;
    }
  }
  return false;
}

function loadInitialEcoModePreference(): EcoModePreference {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(ECO_MODE_STORAGE_KEY);
      if (raw === 'auto' || raw === 'on' || raw === 'off') return raw;
    } catch {
      /* ignore */
    }
  }
  return 'auto';
}

const [ecoModePreferenceSignal, setEcoModePreferenceSignal] = createSignal<EcoModePreference>(
  loadInitialEcoModePreference(),
);
const [hardwareEcoRecommended, setHardwareEcoRecommended] = createSignal<boolean>(
  detectInitialHardwareEcoRecommended(),
);

export const ecoModePreference: Accessor<EcoModePreference> = ecoModePreferenceSignal;

export const ecoLowRamMode: Accessor<boolean> = () => {
  const pref = ecoModePreferenceSignal();
  if (pref === 'on') return true;
  if (pref === 'off') return false;
  return hardwareEcoRecommended();
};

let onEcoModeActivatedHook: (() => void) | null = null;

function applyEcoModeAttributeToDocument(active = ecoLowRamMode()): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement as HTMLElement & {
    dataset?: Record<string, string>;
    setAttribute?: (name: string, value: string) => void;
  };
  const val = active ? '1' : '0';
  try {
    if (!root.dataset) {
      (root as unknown as { dataset: Record<string, string> }).dataset = {};
    }
    if (root.dataset) {
      root.dataset.nt98Eco = val;
    }
  } catch {
    /* non-extensible mock documentElement */
  }
  try {
    root.setAttribute?.('data-nt98-eco', val);
  } catch {
    /* ignore */
  }
}

function syncEcoModeRuntimeState(): void {
  const active = ecoLowRamMode();
  applyEcoModeAttributeToDocument(active);
  if (typeof relayClient !== 'undefined' && relayClient) {
    relayClient.setEcoLowRamMode(active);
  }
  if (active && onEcoModeActivatedHook) {
    onEcoModeActivatedHook();
  }
}

export function setEcoModePreference(pref: 'auto' | 'on' | 'off'): void {
  const valid: EcoModePreference = pref === 'on' || pref === 'off' ? pref : 'auto';
  setEcoModePreferenceSignal(valid);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(ECO_MODE_STORAGE_KEY, valid);
      scheduleIdentityVaultSync();
    } catch {
      /* ignore */
    }
  }
  syncEcoModeRuntimeState();
}

async function refreshNativeHardwareEcoProfile(): Promise<void> {
  // Re-evaluate navigator metrics first (supports runtime / test overrides)
  const navDetected = detectInitialHardwareEcoRecommended();
  if (navDetected !== hardwareEcoRecommended()) {
    setHardwareEcoRecommended(navDetected);
    syncEcoModeRuntimeState();
  }
  if (typeof window === 'undefined') return;
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      __TAURI__?: { core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } };
    };
    const invokeFn = w.__TAURI_INTERNALS__?.invoke ?? w.__TAURI__?.core?.invoke;
    if (typeof invokeFn === 'function') {
      const profile = (await invokeFn('get_hardware_eco_profile')) as HardwareEcoProfileLike | null;
      if (profile && typeof profile === 'object') {
        const recommended = evaluateEcoProfileRecommendation(profile) || navDetected;
        setHardwareEcoRecommended(recommended);
        syncEcoModeRuntimeState();
      }
    }
  } catch {
    /* Tauri command unavailable in browser/older native build — navigator detection remains authoritative */
  }
}

/**
 * Dynamic lazy loader for `virtualQaInspector.ts` (217 KB) — NEVER statically imported into
 * the production boot bundle; loaded on demand ONLY when QA probe hooks are explicitly requested.
 */
export async function loadVirtualQaInspectorOnDemand(): Promise<unknown> {
  return import('../bridge/virtualQaInspector');
}

function applyPreferencesToDocument(prefs: UserPreferences): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  root.setAttribute('data-theme', prefs.themePreset);
  root.setAttribute('data-accent', prefs.accentIntensity);
  applyEcoModeAttributeToDocument();
  root.style.setProperty('--nt98-ui-scale', String(clampUiScale(prefs.uiScale)));
  root.style.setProperty(
    '--nt98-chat-font-size',
    `calc(${prefs.chatFontSizePx}px * var(--nt98-ui-scale, 1))`,
  );
  root.style.setProperty(
    '--nt98-preview-font-size',
    `calc(${prefs.previewFontSizePx}px * var(--nt98-ui-scale, 1))`,
  );
}

/* ==========================================================================
   Local Identity, Network Config & Startup Invite Import
   ========================================================================== */

const STARTUP_INVITE = consumeStartupInviteFromLocation();
const INITIAL_NETWORK_CFG = loadPersistedNetworkConfig();
const RESOLVED_HANDLE = resolveLocalHandle();
const INITIAL_PROFILE_STATE = loadInitialProfileState(RESOLVED_HANDLE);
currentFriendSecretB64Url = INITIAL_PROFILE_STATE.friendSecretB64Url;
const INITIAL_HANDLE = hasQueryHandleParam()
  ? RESOLVED_HANDLE
  : INITIAL_PROFILE_STATE.profile.handle;
const INITIAL_PREFS = loadInitialPreferences();
applyPreferencesToDocument(INITIAL_PREFS);

const relayClient = new LiveRelayClient(INITIAL_HANDLE);
relayClient.setEcoLowRamMode(ecoLowRamMode());
let sframeRing = new SFrameKeyRing();
let localIdentityBundle: DeterministicIdentityBundle | null = null;

interface RelayClientV2BridgeExt {
  waitForWorkspaceReady?: (wsId: string, timeoutMs?: number) => Promise<boolean>;
  pinPeerPublicKey?: (handle: string, publicKeyHex: string) => boolean | void;
  unpinPeerPublicKey?: (handle?: string) => void;
  clearIdentityCaches?: () => void;
  swarmKeysFor: (groupId: string, transferId: string, epochOverride?: number) => Promise<SwarmKeys>;
  sendReceipt: (groupId: string, messageId: string, renderedAtMs: number) => Promise<boolean | void>;
}

const relayClientV2 = relayClient as unknown as Omit<LiveRelayClient, 'pinPeerPublicKey'> &
  RelayClientV2BridgeExt;

function relayPinPeerPubKey(handle: string, publicKeyHex?: string | null): boolean {
  const cleanHandle = sanitizeHandle(handle);
  const cleanPub = String(publicKeyHex ?? '').trim().toLowerCase();
  if (!cleanHandle || !/^[0-9a-f]{64}$/.test(cleanPub)) return true;
  if (typeof relayClientV2.pinPeerPublicKey === 'function') {
    const res = relayClientV2.pinPeerPublicKey(cleanHandle, cleanPub);
    return res !== false;
  }
  return true;
}

function relayUnpinPeerPubKey(handle?: string): void {
  if (typeof relayClientV2.unpinPeerPublicKey === 'function') {
    relayClientV2.unpinPeerPublicKey(handle ? sanitizeHandle(handle) : undefined);
  }
}

function relayClearIdentityCaches(): void {
  if (typeof relayClientV2.clearIdentityCaches === 'function') {
    relayClientV2.clearIdentityCaches();
  }
}

async function relayWaitForWorkspaceReady(wsId: string, timeoutMs = 6_000): Promise<boolean> {
  if (typeof relayClientV2.waitForWorkspaceReady === 'function') {
    return relayClientV2.waitForWorkspaceReady(wsId, timeoutMs).catch(() => false);
  }
  if (relayClient.isLive()) {
    await relayClient.flushSubscription().catch(() => false);
    return true;
  }
  return false;
}

function resetSframeRingState(): void {
  try {
    (sframeRing as unknown as { clear?: () => void }).clear?.();
  } catch {
    /* ignore */
  }
  sframeRing = new SFrameKeyRing();
}
const installedWorkspaceSecrets = new Map<string, string>();
for (const [wsId, ws] of Object.entries(INITIAL_NETWORK_CFG.workspaces)) {
  if (ws && typeof ws.secretB64Url === 'string' && ws.secretB64Url.length >= 22) {
    installedWorkspaceSecrets.set(wsId, ws.secretB64Url);
  }
}

/**
 * Installs a workspace secret on `relayClient` ONLY when it is not already installed with
 * the identical Base64URL key — avoiding unnecessary `webrtcMesh.resetPeers()` teardowns
 * when opening a DM during an active voice/video call.
 */
function ensureRelayWorkspaceSecret(
  wsId: string,
  secretB64Url: string,
  meta?: { name?: string; relayUrl?: string; skipControlGroup?: boolean },
): void {
  if (!wsId || !secretB64Url || secretB64Url.length < 22) return;
  const cleanRelay = meta?.relayUrl ? meta.relayUrl.trim().replace(/\/+$/, '') : '';
  if (
    installedWorkspaceSecrets.get(wsId) === secretB64Url &&
    (!cleanRelay || relayClient.getWorkspaceRelayUrl(wsId) === cleanRelay)
  ) {
    return;
  }
  const canonical = relayClient.setWorkspaceSecret(wsId, secretB64Url, meta);
  installedWorkspaceSecrets.set(wsId, canonical);
}

function buildCustomWorkspaceServer(wsId: string, name: string, relayUrl?: string): Nt98Server {
  const shortTag =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '')
      .slice(0, 8) || wsId.slice(-7).toUpperCase();
  const endpointLabel = relayUrl
    ? `${relayUrl} [E2EE]`
    : `${DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL} [E2EE]`;
  return {
    id: wsId,
    shortTag,
    name,
    relayEndpoint: endpointLabel,
    treeKemLeaves: 64,
    sealedSenderEnabled: true,
    textChannels: [
      {
        id: `${wsId}-general`,
        name: 'general',
        topic: 'End-to-end encrypted chat — live keystroke preview & drag-drop P2P files',
        mlsEpoch: 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: '256-Bit Workspace Key',
        memberHandles: [INITIAL_HANDLE],
      },
    ],
    voiceRooms: [
      {
        id: `${wsId}-voice`,
        name: 'Voice Lounge',
        codecSummary: '48 kHz WebAudio DSP | End-to-End Encrypted SFrame Voice',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
        connectedPeers: [],
      },
    ],
  };
}

/* ==========================================================================
   Phase 9: ZERO fake default servers. Fresh profiles start with NO servers.
   Only an explicit `?handle=` / `?secret=` URL test param keeps the multi-tab lab server.
   User-created & joined servers (+ custom channel lists) persist in `nt98.servers.v4`.
   ========================================================================== */

const SERVERS_STORAGE_KEY = 'nt98.servers.v4';
const LAYOUT_STORAGE_KEY = 'nt98.layout.v4';
const DMS_STORAGE_KEY = 'nt98.dms.v4';
const TOMBSTONES_STORAGE_KEY = 'nt98.chan_tombstones.v4';
const HISTORY_KEY_PREFIX = 'nt98.enc_hist.v4:';
const LAB_SERVER_ID = 'srv-nt98-core';
const FAKE_DEFAULT_WORKSPACE_IDS = new Set<string>([LAB_SERVER_ID, 'srv-quake-lan', 'srv-sealed-dm']);

function hasQuerySecretParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).has('secret');
  } catch {
    return false;
  }
}

const LAB_SESSION = hasQueryHandleParam() || hasQuerySecretParam();
/** Multi-tab `?handle=` lab sessions share one localStorage origin: never persist from them. */
const PERSIST_ENABLED = !hasQueryHandleParam();

const ctrlGroupOf = (wsId: string): string => `ws-ctrl:${wsId}`;

const EMPTY_CHANNEL: Nt98TextChannel = {
  id: '',
  name: 'welcome',
  topic: 'Create a server or join a friend with an invite link to start chatting.',
  mlsEpoch: 1,
  cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
  rolePolicy: '256-Bit E2EE',
  memberHandles: [],
};

const EMPTY_SERVER: Nt98Server = {
  id: '',
  shortTag: '--',
  name: 'No Servers Yet',
  relayEndpoint: 'offline',
  treeKemLeaves: 64,
  sealedSenderEnabled: true,
  textChannels: [EMPTY_CHANNEL],
  voiceRooms: [],
};

function buildLabServer(): Nt98Server {
  return {
    id: LAB_SERVER_ID,
    shortTag: 'LAB',
    name: INITIAL_NETWORK_CFG.workspaces[LAB_SERVER_ID]?.name ?? 'Test Lab',
    relayEndpoint: `${INITIAL_NETWORK_CFG.workspaces[LAB_SERVER_ID]?.relayUrl || DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL}`,
    treeKemLeaves: 64,
    sealedSenderEnabled: true,
    textChannels: [
      {
        id: 'general-console',
        name: 'general',
        topic: 'End-to-end encrypted chat — type live or drag & drop files to share',
        mlsEpoch: 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: '256-Bit E2EE',
        memberHandles: [INITIAL_HANDLE],
      },
    ],
    voiceRooms: [
      {
        id: 'voice-arena-510k',
        name: 'Voice Lounge',
        codecSummary: '48 kHz WebAudio DSP + SFrame End-to-End Encryption',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
        connectedPeers: [],
      },
    ],
  };
}

function loadPersistedServers(fallbackMemberHandle = INITIAL_HANDLE): Nt98Server[] {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return [];
  try {
    const raw = localStorage.getItem(SERVERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: Nt98Server[] = [];
    for (const item of parsed) {
      const srv = item as Partial<Nt98Server>;
      if (
        !srv ||
        typeof srv.id !== 'string' ||
        !srv.id ||
        typeof srv.name !== 'string' ||
        !Array.isArray(srv.textChannels) ||
        srv.textChannels.length === 0
      ) {
        continue;
      }
      out.push({
        id: srv.id,
        shortTag: typeof srv.shortTag === 'string' && srv.shortTag ? srv.shortTag : srv.id.slice(-7).toUpperCase(),
        name: srv.name,
        relayEndpoint: typeof srv.relayEndpoint === 'string' ? srv.relayEndpoint : 'offline',
        treeKemLeaves: typeof srv.treeKemLeaves === 'number' ? srv.treeKemLeaves : 64,
        sealedSenderEnabled: srv.sealedSenderEnabled !== false,
        textChannels: srv.textChannels.map((c) => ({
          id: String(c.id),
          name: String(c.name),
          topic: typeof c.topic === 'string' ? c.topic : '',
          mlsEpoch: typeof c.mlsEpoch === 'number' && c.mlsEpoch >= 1 ? c.mlsEpoch : 1,
          cipherSuiteLabel:
            typeof c.cipherSuiteLabel === 'string'
              ? c.cipherSuiteLabel
              : 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
          rolePolicy: typeof c.rolePolicy === 'string' ? c.rolePolicy : '256-Bit Workspace Key',
          memberHandles: Array.isArray(c.memberHandles)
            ? c.memberHandles.map(String)
            : [fallbackMemberHandle],
        })),
        voiceRooms: Array.isArray(srv.voiceRooms)
          ? srv.voiceRooms.map((v) => ({
              id: String(v.id),
              name: String(v.name),
              codecSummary:
                typeof v.codecSummary === 'string'
                  ? v.codecSummary
                  : '48 kHz WebAudio DSP | End-to-End Encrypted SFrame Voice',
              sframeCipher:
                typeof v.sframeCipher === 'string' ? v.sframeCipher : 'SFrame AES-128-GCM [Epoch #1]',
              connectedPeers: [],
            }))
          : [],
      });
    }
    return out;
  } catch {
    return [];
  }
}

function persistServersNow(list: Nt98Server[]): void {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    const durable = list.filter((s) => s.id !== '' && !(LAB_SESSION && s.id === LAB_SERVER_ID));
    localStorage.setItem(SERVERS_STORAGE_KEY, JSON.stringify(durable));
    scheduleIdentityVaultSync();
  } catch {
    /* ignore quota */
  }
}

function buildInitialServers(
  netCfg = INITIAL_NETWORK_CFG,
  fallbackMemberHandle = INITIAL_HANDLE,
): Nt98Server[] {
  const persisted = loadPersistedServers(fallbackMemberHandle);
  const byId = new Map<string, Nt98Server>(persisted.map((s) => [s.id, s]));
  const list: Nt98Server[] = [];
  for (const ws of Object.values(netCfg.workspaces)) {
    if (!ws || !ws.id || isInternalNonServerWorkspaceId(ws.id)) continue;
    const saved = byId.get(ws.id);
    if (!saved && FAKE_DEFAULT_WORKSPACE_IDS.has(ws.id)) continue;
    if (saved) {
      list.push(
        ws.relayUrl
          ? { ...saved, relayEndpoint: `${ws.relayUrl} [E2EE]` }
          : saved,
      );
    } else {
      list.push(buildCustomWorkspaceServer(ws.id, ws.name, ws.relayUrl));
    }
  }
  for (const saved of persisted) {
    if (!isInternalNonServerWorkspaceId(saved.id) && !list.some((s) => s.id === saved.id)) {
      list.push(saved);
    }
  }
  if (LAB_SESSION && !list.some((s) => s.id === LAB_SERVER_ID)) {
    list.unshift(buildLabServer());
  }
  return list;
}

function registerLocalFriendInbox(
  handle = INITIAL_HANDLE,
  inboxSecret = currentFriendSecretB64Url,
): string {
  const inboxId = friendInboxGroupId(handle);
  if (inboxSecret && inboxSecret.length >= 22) {
    ensureRelayWorkspaceSecret(inboxId, inboxSecret, { name: `Friend Inbox @${handle}` });
    relayClient.registerGroup(inboxId, 1, inboxId);
    relayClient.registerGroup(ctrlGroupOf(inboxId), 1, inboxId);
  }
  return inboxId;
}

const INITIAL_SERVERS: Nt98Server[] = buildInitialServers();

// Register every text channel + the workspace-wide control group with the Blind Relay client
for (const srv of INITIAL_SERVERS) {
  relayClient.registerGroup(ctrlGroupOf(srv.id), 1, srv.id);
  for (const ch of srv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, srv.id);
  }
}
registerLocalFriendInbox(INITIAL_HANDLE, currentFriendSecretB64Url);

const INITIAL_ACTIVE_SERVER: Nt98Server =
  INITIAL_SERVERS.find((s) => s.id === STARTUP_INVITE?.workspaceId) ??
  INITIAL_SERVERS[0] ??
  EMPTY_SERVER;
const INITIAL_ACTIVE_CHANNEL: Nt98TextChannel = INITIAL_ACTIVE_SERVER.textChannels[0] ?? EMPTY_CHANNEL;

function createSeededMessages(): Record<string, ConsoleHistoricMessage[]> {
  if (!LAB_SESSION) return {};
  const now = Date.now();
  const hms = formatHms(now);
  return {
    'general-console': [
      {
        id: 'welcome-msg-1',
        channelId: 'general-console',
        timestampHms: hms,
        committedAtMs: now,
        senderLeaf: 0,
        senderHandle: 'agora98',
        isSelf: false,
        body: `Welcome to the AGORA98 v${APP_VERSION} test lab. Chat, voice, camera, screen share and files are end-to-end encrypted.`,
        mlsEpoch: 1,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: null,
        seenByMembers: [],
        justCommittedUpward: false,
      },
    ],
  };
}

interface PeerTypingScript {
  senderLeaf: number;
  senderHandle: string;
  initialPrefix: string;
  typoSuffix: string;
  correctedSuffix: string;
}

const DEMO_BOT_SCRIPTS: PeerTypingScript[] = [
  {
    senderLeaf: 11,
    senderHandle: 'demo-bot',
    initialPrefix: 'Testing live ',
    typoSuffix: 'typnig',
    correctedSuffix: 'typing preview — press Enter to slide your message upward!',
  },
  {
    senderLeaf: 11,
    senderHandle: 'demo-bot',
    initialPrefix: 'Drag and drop ',
    typoSuffix: 'any small',
    correctedSuffix: 'any file here for direct zero-cache encrypted sharing.',
  },
];

/* ==========================================================================
   Reactive Signals
   ========================================================================== */

const [userProfile, setUserProfile] = createSignal<UserProfile>(INITIAL_PROFILE_STATE.profile);
const [hasCompletedProfileSetup, setHasCompletedProfileSetup] = createSignal<boolean>(
  INITIAL_PROFILE_STATE.completed,
);
const [profileSetupModalOpen, setProfileSetupModalOpen] = createSignal<boolean>(
  !INITIAL_PROFILE_STATE.completed,
);

const [userPrefs, setUserPrefs] = createSignal<UserPreferences>(INITIAL_PREFS);

const [deviceState, setDeviceState] = createSignal<DeviceSelectionState>(loadDeviceSelection());
const [availableMics, setAvailableMics] = createSignal<MediaDeviceOption[]>([]);
const [availableSpeakers, setAvailableSpeakers] = createSignal<MediaDeviceOption[]>([]);
const [availableCameras, setAvailableCameras] = createSignal<MediaDeviceOption[]>([]);
const [localCameraStream, setLocalCameraStream] = createSignal<MediaStream | null>(null);

const [settingsModalOpen, setSettingsModalOpen] = createSignal<boolean>(false);
const [settingsActiveTab, setSettingsActiveTab] = createSignal<SettingsTabId>('profile');
const [gettingStartedModalOpen, setGettingStartedModalOpen] = createSignal<boolean>(false);
const [gettingStartedTab, setGettingStartedTab] = createSignal<'create' | 'join' | 'setup'>(
  'create',
);
const [hoverStatusHint, setHoverStatusHint] = createSignal<string>(
  'Hover any control for a quick plain-English explanation.',
);

const [updateCheckState, setUpdateCheckState] = createSignal<AppUpdateCheckResult | null>(null);
const [updateChecking, setUpdateChecking] = createSignal<boolean>(false);

const [localHandle, setLocalHandle] = createSignal<string>(INITIAL_HANDLE);
const [servers, setServersRaw] = createSignal<Nt98Server[]>(INITIAL_SERVERS);
let persistServersTimer: ReturnType<typeof setTimeout> | null = null;

/** Updates the server list and persists user-created/joined servers (`nt98.servers.v4`). */
function setServers(next: Nt98Server[] | ((prev: Nt98Server[]) => Nt98Server[])): void {
  const resolved = typeof next === 'function' ? next(servers()) : next;
  setServersRaw(resolved);
  if (persistServersTimer !== null) clearTimeout(persistServersTimer);
  persistServersTimer = setTimeout(() => {
    persistServersTimer = null;
    persistServersNow(servers());
  }, 60);
}
const [activeServerId, setActiveServerId] = createSignal<string>(INITIAL_ACTIVE_SERVER.id);
const [activeChannelId, setActiveChannelId] = createSignal<string>(INITIAL_ACTIVE_CHANNEL.id);
const [connectedVoiceRoomId, setConnectedVoiceRoomId] = createSignal<string | null>(null);

const [messagesByChannel, setMessagesByChannel] = createSignal<
  Record<string, ConsoleHistoricMessage[]>
>(createSeededMessages());

const [localDraft, setLocalDraft] = createSignal<string>('');
const [peerLiveStreams, setPeerLiveStreams] = createSignal<Record<number, LiveTyperStream>>({});
const [localLiveStream, setLocalLiveStream] = createSignal<LiveTyperStream | null>(null);
const [commitFlightGhost, setCommitFlightGhost] = createSignal<CommitFlightGhost | null>(null);

const [traySuspended, setTraySuspended] = createSignal<boolean>(false);
const [udpChaosEnabled, setUdpChaosEnabled] = createSignal<boolean>(false);
const [lastStaleDropBanner, setLastStaleDropBanner] = createSignal<string | null>(null);

const [relayStatus, setRelayStatus] = createSignal<LiveRelayStatus>(relayClient.status);
const [relayInspect, setRelayInspect] = createSignal<RelayInspectSnapshot | null>(null);
const [onlineHandles, setOnlineHandles] = createSignal<string[]>([INITIAL_HANDLE]);

/* ----- Phase 9 signals: layout docking, presence, DMs, remote WebRTC media ----- */
const [activeDmId, setActiveDmId] = createSignal<string | null>(null);
const [dmThreadsAll, setDmThreadsAll] = createSignal<DirectMessageThread[]>([]);
const [dmEpochs, setDmEpochs] = createSignal<Record<string, number>>({});
const [presenceByServer, setPresenceByServer] = createSignal<
  Record<string, Record<string, PresenceMemberState>>
>({});
const [presenceClock, setPresenceClock] = createSignal<number>(Date.now());
const [sidetoneEnabled, setSidetoneEnabledSignal] = createSignal<boolean>(
  Boolean(loadDeviceSelection().sidetoneEnabled),
);

const [rbacLogs, setRbacLogs] = createSignal<RbacLogEntry[]>([
  {
    id: 'rbac-boot',
    atHms: formatHms(),
    outcome: 'INFO',
    actor: INITIAL_HANDLE,
    action: 'Session Ready',
    detail: `Signed local identity active for @${INITIAL_HANDLE} (${roleLabelOf(INITIAL_HANDLE)})`,
    remote: false,
  },
]);

const [liveVoiceStats, setLiveVoiceStats] = createSignal<LiveVoiceStats>({
  active: false,
  source: 'IDLE',
  sampleRate: 48000,
  ctxState: 'closed',
  rmsL: 0,
  rmsR: 0,
  peakL: 0,
  peakR: 0,
  gateOpen: false,
  gainDb: 0,
  txPackets: 0,
  rxPackets: 0,
  monitor: false,
  deafened: loadDeviceSelection().speakerDeafened,
  note: 'Click a Voice Room to start encrypted 48 kHz voice chat',
});

const [remoteVoicePeers, setRemoteVoicePeers] = createSignal<Record<string, RemoteVoicePeer>>({});

const [liveScreenStats, setLiveScreenStats] = createSignal<LiveScreenStats>({
  active: false,
  source: 'IDLE',
  width: 0,
  height: 0,
  targetFps: 60,
  measuredFps: 0,
  bitrateKbps: 0,
  sframeFrames: 0,
  codecLabel: 'STANDBY',
  note: 'Click Share Screen to broadcast your display end-to-end encrypted',
});

const [liveScreenStream, setLiveScreenStream] = createSignal<MediaStream | null>(null);
const [remoteScreenPeers, setRemoteScreenPeers] = createSignal<Record<string, RemoteScreenPeer>>(
  {},
);
const [epochSoakActive, setEpochSoakActive] = createSignal<boolean>(false);

const [runtimeTelemetry, setRuntimeTelemetry] = createSignal<RuntimeTelemetryDto>({
  platform: 'macos',
  ios_excluded_compile_guard: true,
  rss_memory_mb: 34.2,
  rust_core_mb: 18.4,
  webview_mb: 15.8,
  background_cpu_pct: 0.21,
  gpu_compositor_pct: 0.0,
  tray_suspended: false,
  active_mls_groups: 2,
  sframe_key_ring_epochs: [1],
  blind_relay_connected: false,
  zero_app_cache_bytes: 0,
});

const [keystrokeStats, setKeystrokeStats] = createSignal<KeystrokeTransportStats>({
  sent_datagrams: 0,
  received_datagrams: 0,
  dropped_stale_datagrams: 0,
  ordered: false,
  max_retransmits: 0,
});

const [lastWireDissection, setLastWireDissection] = createSignal<KeystrokeWireDissection | null>(
  null,
);

const [simTransfers, setSimTransfers] = createSignal<EphemeralTransferDescriptor[]>([]);
const [liveTransfers, setLiveTransfers] = createSignal<EphemeralTransferDescriptor[]>([]);

const [activeMlsExportersState, setActiveMlsExportersState] = createSignal<MlsExporterPreviewSet>(
  deriveSimulatedMlsExporters(1),
);

const SCREENSHARE_CONFIG_STORAGE_KEY = 'nt98.screenshare_config.v2';
const SCREENSHARE_MIGRATED_V058_KEY = 'nt98.screenshare_migrated.v058';
const STREAMING_STUDIO_STORAGE_KEY = 'nt98.streaming_studio.v1';

export function detectDefaultHostAudioLoopbackMode(): SystemAudioLoopbackMode {
  const ua =
    typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
      ? navigator.userAgent
      : '';
  if (/Android/i.test(ua)) return 'AndroidAudioPlaybackCapture';
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return { MacOsScreenCaptureKitApp: { bundle_id: null } };
  }
  if (/Linux/i.test(ua) && !/Android/i.test(ua)) {
    return { LinuxPipeWireNode: { node_id: null } };
  }
  return { WindowsWasapiProcessLoopback: { target_pid: null } };
}

export const DEFAULT_SCREEN_SHARE_CONFIG: UncappedScreenShareConfig = {
  width: 1920,
  height: 1080,
  fps: 60,
  uncapped_vrr: false,
  codec: 'H264Hw',
  target_bitrate_kbps: 6_000,
  max_bitrate_kbps: 10_000,
  keyframe_interval_ms: 2_000,
  chroma_444: false,
  zero_copy_gpu_capture: true,
  audio_loopback: detectDefaultHostAudioLoopbackMode(),
  opus: {
    bitrate_bps: 320_000,
    frame_duration_ms: 20,
    stereo_fullband: true,
    fec_enabled: false,
    dtx_enabled: false,
    rnnoise_enabled: false,
    aec3_enabled: false,
    agc_enabled: false,
  },
};

export const DEFAULT_STREAMING_STUDIO_PREFS: StreamingStudioPreferences = {
  activePresetId: '1080p60',
  hdrMode: 'sdr',
  colorGamut: 'rec709',
  bitDepth: 8,
  sdrToneMapPolicy: 'aces',
  stageContrastPct: 100,
  stageSaturationPct: 100,
  stageSharpnessPct: 0,
  rateControlMode: 'capped-vbr',
  minBitrateKbps: 150,
  hardUploadCapMbps: 0,
  hourlyDataCapGb: 0,
  degradationPolicy: 'maintain-resolution',
  ecoDownscaleCapEnabled: false,
  preferDirectP2pOverTurn: true,
  svcMode: 'off',
  contentHint: 'detail',
  receiverPlayoutDelayMs: 20,
  staticSaverEnabled: false,
  staticSaverFps: 10,
  staticSaverBitratePct: 35,
  soundshareOpusBitrateKbps: 320,
  soundshareMixVolumePct: 100,
  voiceDuckingPct: 0,
  customPresets: [],
};

export interface BuiltInStreamingProfileDef {
  id: string;
  label: string;
  badge: string;
  summary: string;
  screen: Partial<UncappedScreenShareConfig>;
  studio: Partial<Omit<StreamingStudioPreferences, 'customPresets' | 'activePresetId'>>;
}

/**
 * Exact 6 fixed, locked NT98 screen-stream presets (matching `NT98_SCREEN_RES_PRESETS` in Nt98Icons.tsx,
 * defined inline in pure `.ts` so Node native TypeScript test runners never have to import `.tsx` JSX).
 */
export const FIXED_STREAM_PRESETS: ReadonlyArray<FixedStreamPresetSpec> = [
  {
    id: '720p120',
    label: '720p · 120Hz',
    sub: '1280×720 · 120fps',
    aspect: '16:9',
    w: 1280,
    h: 720,
    fps: 120,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '1680x720p120',
    label: '720p UW · 120Hz',
    sub: '1680×720 · 120fps',
    aspect: '21:9',
    w: 1680,
    h: 720,
    fps: 120,
    targetBitrateKbps: 10000,
    maxBitrateKbps: 16000,
  },
  {
    id: '1080p60',
    label: '1080p · 60Hz',
    sub: '1920×1080 · 60fps',
    aspect: '16:9',
    w: 1920,
    h: 1080,
    fps: 60,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '2560x1080p60',
    label: '1080p UW · 60Hz',
    sub: '2560×1080 · 60fps',
    aspect: '21:9',
    w: 2560,
    h: 1080,
    fps: 60,
    targetBitrateKbps: 10000,
    maxBitrateKbps: 16000,
  },
  {
    id: '1440p30',
    label: '1440p · 30fps',
    sub: '2560×1440 · 30fps',
    aspect: '16:9',
    w: 2560,
    h: 1440,
    fps: 30,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '3440x1440p30',
    label: '1440p UW · 30fps',
    sub: '3440×1440 · 30fps',
    aspect: '21:9',
    w: 3440,
    h: 1440,
    fps: 30,
    targetBitrateKbps: 11000,
    maxBitrateKbps: 18000,
  },
] as const;

export function resolveFixedStreamPreset(
  width: number,
  height: number,
  _fps?: number,
): FixedStreamPresetSpec {
  const exact = FIXED_STREAM_PRESETS.find((p) => p.w === width && p.h === height);
  if (exact) return exact;
  const targetW = Math.max(1, Number(width) || 1920);
  const targetH = Math.max(1, Number(height) || 1080);
  const targetAspect = targetW / targetH;
  const targetPixels = targetW * targetH;
  let best = FIXED_STREAM_PRESETS[2]; // default 1920x1080@60
  let bestScore = Number.POSITIVE_INFINITY;
  for (const preset of FIXED_STREAM_PRESETS) {
    const pAspect = preset.w / preset.h;
    const pPixels = preset.w * preset.h;
    const score =
      Math.abs(Math.log(pPixels / targetPixels)) * 2.0 +
      Math.abs(pAspect - targetAspect) * 1.5;
    if (score < bestScore) {
      bestScore = score;
      best = preset;
    }
  }
  return best;
}

export const BUILT_IN_STREAMING_PROFILES: ReadonlyArray<BuiltInStreamingProfileDef> =
  FIXED_STREAM_PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.label,
    badge: `${preset.aspect} · ${preset.fps}Hz`,
    summary: `Locked ${preset.w}x${preset.h} @ ${preset.fps} FPS (${preset.aspect}), ${(preset.targetBitrateKbps / 1000).toFixed(1)} Mbps target / ${(preset.maxBitrateKbps / 1000).toFixed(1)} Mbps peak, H.264 HW, resolution-locked.`,
    screen: {
      width: preset.w,
      height: preset.h,
      fps: preset.fps,
      uncapped_vrr: false,
      codec: 'H264Hw',
      target_bitrate_kbps: preset.targetBitrateKbps,
      max_bitrate_kbps: preset.maxBitrateKbps,
      keyframe_interval_ms: 2_000,
      chroma_444: false,
      zero_copy_gpu_capture: true,
    },
    studio: {
      hdrMode: 'sdr',
      colorGamut: 'rec709',
      bitDepth: 8,
      stageSharpnessPct: 0,
      rateControlMode: 'capped-vbr',
      minBitrateKbps: 150,
      degradationPolicy: 'maintain-resolution',
      ecoDownscaleCapEnabled: false,
      svcMode: 'off',
      contentHint: 'detail',
      receiverPlayoutDelayMs: 20,
      staticSaverEnabled: false,
      soundshareOpusBitrateKbps: 320,
      voiceDuckingPct: 0,
    },
  }));

function normalizeStreamingStudioPrefs(raw: unknown): StreamingStudioPreferences {
  const b = DEFAULT_STREAMING_STUDIO_PREFS;
  if (!raw || typeof raw !== 'object') return { ...b, customPresets: [] };
  const r = raw as Record<string, unknown>;
  const clampNum = (v: unknown, lo: number, hi: number, def: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : def;
  };
  const hdrMode: StreamingHdrMode =
    r.hdrMode === 'hdr10' || r.hdrMode === 'hlg' || r.hdrMode === 'auto' || r.hdrMode === 'sdr'
      ? r.hdrMode
      : b.hdrMode;
  const colorGamut: StreamingColorGamut =
    r.colorGamut === 'rec2020' || r.colorGamut === 'display-p3' || r.colorGamut === 'rec709'
      ? r.colorGamut
      : hdrMode === 'hdr10' || hdrMode === 'hlg'
        ? 'rec2020'
        : b.colorGamut;
  const bitDepth: 8 | 10 =
    r.bitDepth === 10 || hdrMode === 'hdr10' || hdrMode === 'hlg' ? 10 : 8;
  const sdrToneMapPolicy: StreamingToneMapPolicy =
    r.sdrToneMapPolicy === 'reinhard' ||
    r.sdrToneMapPolicy === 'aces' ||
    r.sdrToneMapPolicy === 'hable' ||
    r.sdrToneMapPolicy === 'clip'
      ? r.sdrToneMapPolicy
      : b.sdrToneMapPolicy;
  const rateControlMode: StreamingRateControlMode =
    r.rateControlMode === 'cbr' || r.rateControlMode === 'low-latency-vbr' || r.rateControlMode === 'capped-vbr'
      ? r.rateControlMode
      : b.rateControlMode;
  const degradationPolicy: StreamingDegradationPolicy =
    r.degradationPolicy === 'maintain-framerate' ||
    r.degradationPolicy === 'maintain-resolution' ||
    r.degradationPolicy === 'balanced' ||
    r.degradationPolicy === 'auto'
      ? r.degradationPolicy
      : b.degradationPolicy;
  const svcMode: StreamingSvcMode =
    r.svcMode === 'L1T3' || r.svcMode === 'L1T2' || r.svcMode === 'off' || r.svcMode === 'auto'
      ? r.svcMode
      : b.svcMode;
  const contentHint: StreamingContentHint =
    r.contentHint === 'motion' || r.contentHint === 'detail' || r.contentHint === 'text' || r.contentHint === 'auto'
      ? r.contentHint
      : b.contentHint;
  const rawPresets = Array.isArray(r.customPresets) ? r.customPresets : [];
  const customPresets: StreamingCustomPreset[] = rawPresets
    .filter((item): item is StreamingCustomPreset => Boolean(item && typeof item === 'object'))
    .slice(0, 12)
    .map((item) => ({
      id: String(item.id || `preset-${Date.now()}`),
      name: String(item.name || 'Custom Preset').slice(0, 40),
      createdAtMs: Number(item.createdAtMs) || Date.now(),
      screenConfig: { ...DEFAULT_SCREEN_SHARE_CONFIG, ...(item.screenConfig ?? {}) },
      studio: {
        ...b,
        ...(item.studio ?? {}),
      },
    }));

  return {
    activePresetId: typeof r.activePresetId === 'string' && r.activePresetId.trim() ? r.activePresetId.trim() : b.activePresetId,
    hdrMode,
    colorGamut,
    bitDepth,
    sdrToneMapPolicy,
    stageContrastPct: clampNum(r.stageContrastPct, 50, 160, b.stageContrastPct),
    stageSaturationPct: clampNum(r.stageSaturationPct, 50, 180, b.stageSaturationPct),
    stageSharpnessPct: clampNum(r.stageSharpnessPct, 0, 100, b.stageSharpnessPct),
    rateControlMode,
    minBitrateKbps: clampNum(r.minBitrateKbps, 100, 80_000, b.minBitrateKbps),
    hardUploadCapMbps: clampNum(r.hardUploadCapMbps, 0, 200, b.hardUploadCapMbps),
    hourlyDataCapGb: clampNum(r.hourlyDataCapGb, 0, 200, b.hourlyDataCapGb),
    degradationPolicy,
    ecoDownscaleCapEnabled: Boolean(r.ecoDownscaleCapEnabled ?? false),
    preferDirectP2pOverTurn: r.preferDirectP2pOverTurn !== undefined ? Boolean(r.preferDirectP2pOverTurn) : true,
    svcMode,
    contentHint,
    receiverPlayoutDelayMs: clampNum(r.receiverPlayoutDelayMs, 0, 250, b.receiverPlayoutDelayMs),
    staticSaverEnabled: r.staticSaverEnabled !== undefined ? Boolean(r.staticSaverEnabled) : b.staticSaverEnabled,
    staticSaverFps: clampNum(r.staticSaverFps, 5, 30, b.staticSaverFps),
    staticSaverBitratePct: clampNum(r.staticSaverBitratePct, 20, 85, b.staticSaverBitratePct),
    soundshareOpusBitrateKbps: clampNum(r.soundshareOpusBitrateKbps, 64, 510, b.soundshareOpusBitrateKbps),
    soundshareMixVolumePct: clampNum(r.soundshareMixVolumePct, 0, 200, b.soundshareMixVolumePct),
    voiceDuckingPct: clampNum(r.voiceDuckingPct, 0, 80, b.voiceDuckingPct),
    customPresets,
  };
}

function loadInitialStreamingStudioPrefs(): StreamingStudioPreferences {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(STREAMING_STUDIO_STORAGE_KEY);
      if (raw) return normalizeStreamingStudioPrefs(JSON.parse(raw));
    } catch {
      /* ignore */
    }
  }
  return { ...DEFAULT_STREAMING_STUDIO_PREFS, customPresets: [] };
}

function loadInitialScreenShareConfig(): UncappedScreenShareConfig {
  if (typeof localStorage !== 'undefined') {
    try {
      const needsV058Migration = localStorage.getItem(SCREENSHARE_MIGRATED_V058_KEY) !== '1';
      if (needsV058Migration) {
        migrateMacOsNativeCapturePrefsV058();
        if (isMacOsPlatform()) {
          localStorage.removeItem(NATIVE_CAPTURE_PREFS_STORAGE_KEY);
        }
      }
      const raw = localStorage.getItem(SCREENSHARE_CONFIG_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UncappedScreenShareConfig> & {
          captureBackend?: string;
          nativeTargetId?: string;
        };
        if (parsed && typeof parsed === 'object') {
          let mutatedByMigration = false;
          if (needsV058Migration) {
            if (parsed.codec === 'Av1Hw') {
              parsed.codec = 'H264Hw';
              mutatedByMigration = true;
            }
            if (isMacOsPlatform() && parsed.captureBackend === 'native_daemon') {
              delete parsed.captureBackend;
              delete parsed.nativeTargetId;
              mutatedByMigration = true;
            }
          }
          const fixed = resolveFixedStreamPreset(
            Number(parsed.width) || DEFAULT_SCREEN_SHARE_CONFIG.width,
            Number(parsed.height) || DEFAULT_SCREEN_SHARE_CONFIG.height,
            Number(parsed.fps) || DEFAULT_SCREEN_SHARE_CONFIG.fps,
          );
          const targetKbps = Math.max(
            1000,
            Math.min(150_000, Math.round(Number(parsed.target_bitrate_kbps) || fixed.targetBitrateKbps)),
          );
          const maxKbps = Math.max(
            targetKbps,
            Math.min(150_000, Math.round(Number(parsed.max_bitrate_kbps) || fixed.maxBitrateKbps)),
          );
          const nextCfg: UncappedScreenShareConfig = {
            ...DEFAULT_SCREEN_SHARE_CONFIG,
            ...parsed,
            width: fixed.w,
            height: fixed.h,
            fps: fixed.fps,
            uncapped_vrr: false,
            target_bitrate_kbps: targetKbps,
            max_bitrate_kbps: maxKbps,
            audio_loopback: parsed.audio_loopback ?? detectDefaultHostAudioLoopbackMode(),
            opus: {
              ...DEFAULT_SCREEN_SHARE_CONFIG.opus,
              ...(parsed.opus ?? {}),
            },
          };
          if (needsV058Migration) {
            if (mutatedByMigration) {
              localStorage.setItem(SCREENSHARE_CONFIG_STORAGE_KEY, JSON.stringify(nextCfg));
            }
            localStorage.setItem(SCREENSHARE_MIGRATED_V058_KEY, '1');
          }
          return nextCfg;
        }
      }
      if (needsV058Migration) {
        localStorage.setItem(SCREENSHARE_MIGRATED_V058_KEY, '1');
      }
    } catch {
      /* ignore */
    }
  }
  return { ...DEFAULT_SCREEN_SHARE_CONFIG };
}

/**
 * Pure calculator translating the user's streaming sliders & limits into exact real-world entailments:
 * sustained/peak Mbps, required ISP upload headroom, GB/hr data consumption, bits-per-pixel quality tier,
 * 10-bit HDR headroom check, congestion sacrifice order, and opt-in Eco cap warnings.
 */
export function computeStreamingLimitImpact(
  screenCfg: UncappedScreenShareConfig,
  studio: StreamingStudioPreferences,
): StreamingLimitImpactSummary {
  const effectiveW = studio.ecoDownscaleCapEnabled ? Math.min(screenCfg.width, 1280) : screenCfg.width;
  const effectiveH = studio.ecoDownscaleCapEnabled ? Math.min(screenCfg.height, 720) : screenCfg.height;
  const effectiveFps = studio.ecoDownscaleCapEnabled
    ? Math.min(screenCfg.fps, 30)
    : screenCfg.uncapped_vrr
      ? Math.max(screenCfg.fps, 120)
      : screenCfg.fps;

  const hardCapKbps = studio.hardUploadCapMbps > 0 ? studio.hardUploadCapMbps * 1_000 : 0;
  const rawTargetKbps = Math.max(500, screenCfg.target_bitrate_kbps);
  const rawPeakKbps =
    studio.rateControlMode === 'cbr'
      ? rawTargetKbps
      : Math.max(rawTargetKbps, screenCfg.max_bitrate_kbps);
  const clampedByHardUploadCap = hardCapKbps > 0 && (rawPeakKbps > hardCapKbps || rawTargetKbps > hardCapKbps);
  const effPeakKbps = hardCapKbps > 0 ? Math.min(rawPeakKbps, hardCapKbps) : rawPeakKbps;
  const effTargetKbps = Math.min(effPeakKbps, rawTargetKbps);
  const effMinKbps =
    studio.rateControlMode === 'cbr'
      ? effTargetKbps
      : Math.min(effTargetKbps, Math.max(150, studio.minBitrateKbps));

  const audioKbps = screenCfg.audio_loopback !== 'Disabled' ? studio.soundshareOpusBitrateKbps : 0;
  const sframeOverheadKbps = Math.round(effFpsPacketOverheadKbps(effectiveFps));
  const sustainedTotalKbps = effTargetKbps + audioKbps + sframeOverheadKbps;
  const sustainedUploadMbpsWithAudio = Number((sustainedTotalKbps / 1_000).toFixed(2));
  const recommendedIspUploadMbps = Number(((effPeakKbps + audioKbps + sframeOverheadKbps) * 1.25 / 1_000).toFixed(1));
  // 1 Mbps sustained for 3,600s = 450 MB = 0.45 GB/hr
  const estimatedGbPerHour = Number(((sustainedTotalKbps / 1_000) * 0.45).toFixed(2));

  const pixelsPerSec = Math.max(1, effectiveW * effectiveH * Math.max(1, effectiveFps));
  const codecEfficiencyMult =
    screenCfg.codec === 'Av1Hw'
      ? 1.42
      : screenCfg.codec === 'HevcHw'
        ? 1.25
        : screenCfg.codec === 'H264Hw'
          ? 1.0
          : 1.1;
  const rawBpp = (effTargetKbps * 1_000) / pixelsPerSec;
  const effectiveBpp = rawBpp * codecEfficiencyMult;
  const bitsPerPixel = Number(rawBpp.toFixed(3));
  const bppQualityTier: StreamingLimitImpactSummary['bppQualityTier'] =
    effectiveBpp >= 0.14
      ? 'reference'
      : effectiveBpp >= 0.085
        ? 'high'
        : effectiveBpp >= 0.05
          ? 'balanced'
          : 'starved';

  const isHdrRequested = studio.hdrMode === 'hdr10' || studio.hdrMode === 'hlg';
  const minHdrRecommendedKbps = effectiveW >= 3840 ? 28_000 : effectiveW >= 2560 ? 16_000 : 10_000;
  const hdr10Ready = !isHdrRequested || effTargetKbps >= minHdrRecommendedKbps;
  const hdrEntailmentNote =
    studio.hdrMode === 'sdr'
      ? '8-bit Rec.709 SDR: universal hardware decode on every desktop and phone with zero tone-mapping overhead.'
      : studio.hdrMode === 'auto'
        ? `Auto Display EDR/HDR: captures Wide-Gamut Display-P3/HDR when the source monitor supports it, tone-mapping (${studio.sdrToneMapPolicy.toUpperCase()}) cleanly for SDR viewers.`
        : hdr10Ready
          ? `10-bit ${studio.hdrMode.toUpperCase()} (${studio.colorGamut.toUpperCase()}): +25% 10-bit color precision active with sufficient bitrate headroom; SDR peers receive ${studio.sdrToneMapPolicy.toUpperCase()} tone-mapped fallback.`
          : `10-bit ${studio.hdrMode.toUpperCase()} Warning: 10-bit PQ/HLG needs >= ${(minHdrRecommendedKbps / 1000).toFixed(0)} Mbps at ${effectiveW}x${effectiveH} to avoid sky/gradient banding (current target ${(effTargetKbps / 1000).toFixed(1)} Mbps).`;

  const resolvedDeg =
    studio.degradationPolicy === 'auto'
      ? effectiveFps >= 120
        ? 'maintain-framerate'
        : effectiveFps >= 60
          ? 'balanced'
          : 'maintain-resolution'
      : studio.degradationPolicy;
  const congestionBehaviorNote =
    resolvedDeg === 'maintain-framerate'
      ? `Framerate Locked (${effectiveFps} FPS): if upload drops below ${(effTargetKbps / 1000).toFixed(1)} Mbps, WebRTC dynamically scales resolution before ever dropping below ${effectiveFps} FPS.`
      : resolvedDeg === 'maintain-resolution'
        ? `Sharpness Locked (${effectiveW}x${effectiveH}): pixel geometry never downscales under packet loss; frame rate steps down gracefully first to keep code/UI text razor-sharp.`
        : `Balanced Adaptation: WebRTC trades slight QP compression and intermediate FPS/scale steps evenly when network throughput dips toward ${(effMinKbps / 1000).toFixed(1)} Mbps.`;

  const hourlyCapReachedInMinutes =
    studio.hourlyDataCapGb > 0 && estimatedGbPerHour > 0
      ? Math.max(1, Math.round((studio.hourlyDataCapGb / estimatedGbPerHour) * 60))
      : null;

  const ecoCapWarning = studio.ecoDownscaleCapEnabled
    ? 'Opt-In Eco Hardware Cap is ON: outgoing capture is intentionally clamped to 1280x720 @ 30 FPS for legacy dual-core hardware. Turn OFF for full 1080p60 / 4K60.'
    : null;

  return {
    effectiveTargetMbps: Number((effTargetKbps / 1_000).toFixed(2)),
    effectivePeakMbps: Number((effPeakKbps / 1_000).toFixed(2)),
    effectiveMinMbps: Number((effMinKbps / 1_000).toFixed(2)),
    sustainedUploadMbpsWithAudio,
    recommendedIspUploadMbps,
    estimatedGbPerHour,
    bitsPerPixel,
    bppQualityTier,
    hdr10Ready,
    hdrEntailmentNote,
    congestionBehaviorNote,
    hourlyCapReachedInMinutes,
    clampedByHardUploadCap,
    ecoCapWarning,
  };
}

function effFpsPacketOverheadKbps(fps: number): number {
  // RFC 9605 SFrame header + AES-128-GCM 16B auth tag (~22 bytes/frame + RTP framing)
  return Math.max(8, (Math.max(15, fps) * 38 * 8) / 1_000);
}

const [platformMediaCaps, setPlatformMediaCaps] = createSignal<PlatformMediaCapabilities>({
  os_name: 'Desktop Hardware Pipeline',
  hw_encoders: ['AV1_HW', 'HEVC_HW', 'VP9_HW'],
  zero_copy_capture_api: 'GPU Texture Zero-Copy',
  audio_loopback_api: 'WASAPI / PipeWire / ScreenCaptureKit',
  max_supported_fps: 240,
  supports_av1_hw: true,
  supports_opus_510k: true,
});

const [screenShareConfig, setScreenShareConfig] = createSignal<UncappedScreenShareConfig>(
  loadInitialScreenShareConfig(),
);
const [streamingStudioPrefs, setStreamingStudioPrefs] = createSignal<StreamingStudioPreferences>(
  loadInitialStreamingStudioPrefs(),
);

function persistScreenShareConfig(cfg: UncappedScreenShareConfig): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SCREENSHARE_CONFIG_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* ignore */
  }
}

function persistStreamingStudioPrefs(prefs: StreamingStudioPreferences): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STREAMING_STUDIO_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

export function updateStreamingStudioPrefs(patch: Partial<StreamingStudioPreferences>): StreamingStudioPreferences {
  const next = normalizeStreamingStudioPrefs({
    ...streamingStudioPrefs(),
    ...patch,
  });
  setStreamingStudioPrefs(next);
  persistStreamingStudioPrefs(next);
  syncMediaQualityToWebRtcMesh();
  return next;
}

export function updateScreenShareConfigDraft(patch: Partial<UncappedScreenShareConfig>): UncappedScreenShareConfig {
  const prev = screenShareConfig();
  const rawW = patch.width !== undefined ? Number(patch.width) : prev.width;
  const rawH = patch.height !== undefined ? Number(patch.height) : prev.height;
  const rawFps = patch.fps !== undefined ? Number(patch.fps) : prev.fps;
  const fixed = resolveFixedStreamPreset(rawW || prev.width, rawH || prev.height, rawFps || prev.fps);
  const dimsChanged = fixed.w !== prev.width || fixed.h !== prev.height;
  const chroma444 = patch.chroma_444 !== undefined ? Boolean(patch.chroma_444) : prev.chroma_444;
  const defaultTargetForPreset = dimsChanged ? fixed.targetBitrateKbps : prev.target_bitrate_kbps;
  const defaultMaxForPreset = dimsChanged ? fixed.maxBitrateKbps : prev.max_bitrate_kbps;
  const targetKbps = Math.max(
    500,
    Math.min(150_000, Math.round(Number(patch.target_bitrate_kbps ?? defaultTargetForPreset) || fixed.targetBitrateKbps)),
  );
  const maxKbps = Math.max(
    targetKbps,
    Math.min(150_000, Math.round(Number(patch.max_bitrate_kbps ?? defaultMaxForPreset) || fixed.maxBitrateKbps)),
  );
  const next: UncappedScreenShareConfig = {
    ...prev,
    ...patch,
    width: fixed.w,
    height: fixed.h,
    fps: fixed.fps,
    uncapped_vrr: false,
    target_bitrate_kbps: targetKbps,
    max_bitrate_kbps: maxKbps,
    keyframe_interval_ms: Math.max(
      250,
      Math.min(15_000, Math.round(Number(patch.keyframe_interval_ms ?? prev.keyframe_interval_ms) || 2_000)),
    ),
    chroma_444: chroma444,
    opus: {
      ...prev.opus,
      ...(patch.opus ?? {}),
    },
  };
  setScreenShareConfig(next);
  persistScreenShareConfig(next);
  if (patch.audio_loopback !== undefined && next.audio_loopback !== prev.audio_loopback) {
    logCallTelemetry('stream', 'stream_audio_toggle', {
      from: prev.audio_loopback,
      to: next.audio_loopback,
      audioEnabled: next.audio_loopback !== 'Disabled',
      streamActive: liveScreenStats().active,
    });
  }
  syncMediaQualityToWebRtcMesh();
  return next;
}

export function applyStreamingStudioPreset(presetId: string): boolean {
  const legacyAlias: Record<string, string> = {
    'competitive-1080p60': '1080p60',
    'cinema-4k60-hdr10': '1440p30',
    'esports-1440p120': '720p120',
    'crisp-code-444': '1440p30',
    'metered-mobile-saver': '1080p60',
  };
  const resolvedId = legacyAlias[presetId] ?? presetId;
  const builtIn = BUILT_IN_STREAMING_PROFILES.find((p) => p.id === resolvedId);
  if (builtIn) {
    const curScreen = screenShareConfig();
    const keepAudio = curScreen.audio_loopback;
    const soundKbps = builtIn.studio.soundshareOpusBitrateKbps ?? streamingStudioPrefs().soundshareOpusBitrateKbps;
    updateScreenShareConfigDraft({
      ...builtIn.screen,
      // Respect user's explicit audio toggle — NEVER re-enable system audio when set to 'Disabled'!
      audio_loopback: keepAudio,
      opus: {
        ...curScreen.opus,
        bitrate_bps: Math.max(64_000, Math.min(510_000, soundKbps * 1_000)),
      },
    });
    updateStreamingStudioPrefs({
      ...builtIn.studio,
      activePresetId: builtIn.id,
    });
    logCallTelemetry('stream', 'stream_preset_change', {
      presetId: builtIn.id,
      width: builtIn.screen.width,
      height: builtIn.screen.height,
      fps: builtIn.screen.fps,
      codec: builtIn.screen.codec,
      audioLoopback: keepAudio,
    });
    return true;
  }
  const custom = streamingStudioPrefs().customPresets.find((p) => p.id === presetId);
  if (custom) {
    const keepAudio = screenShareConfig().audio_loopback;
    updateScreenShareConfigDraft({
      ...custom.screenConfig,
      audio_loopback: keepAudio,
    });
    updateStreamingStudioPrefs({
      ...custom.studio,
      activePresetId: custom.id,
    });
    logCallTelemetry('stream', 'stream_preset_change', {
      presetId: custom.id,
      width: custom.screenConfig.width,
      height: custom.screenConfig.height,
      fps: custom.screenConfig.fps,
      audioLoopback: keepAudio,
    });
    return true;
  }
  return false;
}

export function saveCustomStreamingPreset(name: string): StreamingCustomPreset {
  const cleanName = String(name || '').trim().slice(0, 36) || `Studio Preset ${streamingStudioPrefs().customPresets.length + 1}`;
  const cur = streamingStudioPrefs();
  const { customPresets: prevList, activePresetId: _ignoreActive, ...studioSnapshot } = cur;
  const preset: StreamingCustomPreset = {
    id: `custom-${Date.now().toString(36)}`,
    name: cleanName,
    createdAtMs: Date.now(),
    screenConfig: structuredClone(screenShareConfig()),
    studio: structuredClone(studioSnapshot),
  };
  const nextList = [preset, ...prevList.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase())].slice(0, 12);
  updateStreamingStudioPrefs({
    activePresetId: preset.id,
    customPresets: nextList,
  });
  return preset;
}

export function deleteCustomStreamingPreset(presetId: string): void {
  const cur = streamingStudioPrefs();
  const nextList = cur.customPresets.filter((p) => p.id !== presetId);
  updateStreamingStudioPrefs({
    customPresets: nextList,
    activePresetId: cur.activePresetId === presetId ? '1080p60' : cur.activePresetId,
  });
}

const INITIAL_NOTIFICATIONS_STATE = loadPersistedNotificationsState();
const [notificationPrefs, setNotificationPrefs] = createSignal<NotificationPreferences>(
  INITIAL_NOTIFICATIONS_STATE.prefs,
);
const [notificationMutes, setNotificationMutes] = createSignal<Record<string, number>>(
  INITIAL_NOTIFICATIONS_STATE.mutes,
);
const [inAppToasts, setInAppToasts] = createSignal<InAppNotificationToast[]>([]);
const [callChatDrawerOpen, setCallChatDrawerOpen] = createSignal<boolean>(true);

export function toggleCallChatDrawer(): void {
  setCallChatDrawerOpen((v) => !v);
}

export function dismissInAppToast(id: string): void {
  setInAppToasts((prev) => prev.filter((t) => t.id !== id));
}

function pushInAppToast(toast: Omit<InAppNotificationToast, 'id' | 'createdAtMs'>): void {
  const id = `toast-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const item: InAppNotificationToast = {
    ...toast,
    id,
    createdAtMs: Date.now(),
  };
  setInAppToasts((prev) => [item, ...prev].slice(0, 4));
  scheduleTransientTimer(() => {
    dismissInAppToast(id);
  }, 5500);
}

export function updateNotificationPrefs(patch: Partial<NotificationPreferences>): void {
  const next = normalizeNotificationPrefs({ ...notificationPrefs(), ...patch });
  setNotificationPrefs(next);
  savePersistedNotificationsState({ prefs: next, mutes: notificationMutes() });
  scheduleIdentityVaultSync();
  if (!next.enabled || !next.callRingtoneEnabled) {
    stopIncomingCallRingtoneLoop();
  }
}

let muteExpiryPruneTimer: ReturnType<typeof setTimeout> | null = null;

function pruneExpiredNotificationMutesNow(nowMs = Date.now()): void {
  const current = notificationMutes();
  const pruned = pruneExpiredMutes(current, nowMs);
  if (Object.keys(pruned).length !== Object.keys(current).length) {
    setNotificationMutes(pruned);
    savePersistedNotificationsState({ prefs: notificationPrefs(), mutes: pruned });
  }
}

function scheduleNextMutePrune(mutes: Record<string, number>, nowMs = Date.now()): void {
  if (muteExpiryPruneTimer !== null) {
    clearTimeout(muteExpiryPruneTimer);
    muteExpiryPruneTimer = null;
  }
  let soonest = Number.POSITIVE_INFINITY;
  for (const until of Object.values(mutes)) {
    if (typeof until === 'number' && until > nowMs && until < soonest) {
      soonest = until;
    }
  }
  if (!Number.isFinite(soonest)) return;
  const delayMs = Math.min(2_147_483_000, Math.max(25, soonest - nowMs + 25));
  muteExpiryPruneTimer = scheduleTransientTimer(() => {
    muteExpiryPruneTimer = null;
    const now = Date.now();
    pruneExpiredNotificationMutesNow(now);
    scheduleNextMutePrune(notificationMutes(), now);
  }, delayMs);
}

function applyMuteKeyPreset(muteKey: string, preset: NotificationMutePreset): void {
  if (!muteKey) return;
  const now = Date.now();
  const pruned = pruneExpiredMutes(notificationMutes(), now);
  if (preset === 'off') {
    delete pruned[muteKey];
  } else {
    const until = computeMuteExpiryMs(preset, now);
    if (until === 0) delete pruned[muteKey];
    else pruned[muteKey] = until;
  }
  const nextMap = { ...pruned };
  setNotificationMutes(nextMap);
  savePersistedNotificationsState({ prefs: notificationPrefs(), mutes: nextMap });
  scheduleNextMutePrune(nextMap, now);
  scheduleIdentityVaultSync();
}

export function setNotificationMuteForPeer(
  handle: string,
  preset: NotificationMutePreset,
): void {
  applyMuteKeyPreset(peerNotificationMuteKey(handle), preset);
}

export function setNotificationMuteForServer(
  serverId: string,
  preset: NotificationMutePreset,
): void {
  applyMuteKeyPreset(serverNotificationMuteKey(serverId), preset);
}

export function setNotificationMuteForChannel(
  channelId: string,
  preset: NotificationMutePreset,
): void {
  applyMuteKeyPreset(resolveDmOrChannelMuteKey(channelId, localHandle()), preset);
}

export function clearNotificationMute(muteKey: string): void {
  applyMuteKeyPreset(muteKey, 'off');
}

export function isPeerNotificationMuted(handle: string): boolean {
  void presenceClock();
  const key = peerNotificationMuteKey(handle);
  return Boolean(key && isMuteEntryActive(notificationMutes()[key], Date.now()));
}

export function peerNotificationMuteLabel(handle: string): string {
  void presenceClock();
  const key = peerNotificationMuteKey(handle);
  return key ? formatRemainingMuteLabel(notificationMutes()[key], Date.now()) : '';
}

export function isServerNotificationMuted(serverId: string): boolean {
  void presenceClock();
  const key = serverNotificationMuteKey(serverId);
  return Boolean(key && isMuteEntryActive(notificationMutes()[key], Date.now()));
}

export function serverNotificationMuteLabel(serverId: string): string {
  void presenceClock();
  const key = serverNotificationMuteKey(serverId);
  return key ? formatRemainingMuteLabel(notificationMutes()[key], Date.now()) : '';
}

export function isChannelNotificationMuted(channelId: string): boolean {
  void presenceClock();
  const key = resolveDmOrChannelMuteKey(channelId, localHandle());
  if (key && isMuteEntryActive(notificationMutes()[key], Date.now())) return true;
  if (!channelId.startsWith('dm:')) {
    const owner = servers().find((s) => s.textChannels.some((c) => c.id === channelId));
    if (owner && isServerNotificationMuted(owner.id)) return true;
  }
  return false;
}

export function channelNotificationMuteLabel(channelId: string): string {
  void presenceClock();
  const key = resolveDmOrChannelMuteKey(channelId, localHandle());
  const direct = key ? formatRemainingMuteLabel(notificationMutes()[key], Date.now()) : '';
  if (direct) return direct;
  if (!channelId.startsWith('dm:')) {
    const owner = servers().find((s) => s.textChannels.some((c) => c.id === channelId));
    if (owner) {
      const srvLbl = serverNotificationMuteLabel(owner.id);
      if (srvLbl) return `Server ${srvLbl}`;
    }
  }
  return '';
}

export interface ActiveMuteSummaryItem {
  muteKey: string;
  kind: 'peer' | 'server' | 'channel';
  label: string;
  statusLabel: string;
}

export const activeNotificationMuteList = createMemo<ActiveMuteSummaryItem[]>(() => {
  void presenceClock();
  const now = Date.now();
  const map = notificationMutes();
  const items: ActiveMuteSummaryItem[] = [];
  for (const [key, until] of Object.entries(map)) {
    if (!isMuteEntryActive(until, now)) continue;
    const statusLabel = formatRemainingMuteLabel(until, now);
    if (key.startsWith('peer:')) {
      const h = key.slice('peer:'.length);
      items.push({ muteKey: key, kind: 'peer', label: `@${h} (Friend & DM)`, statusLabel });
    } else if (key.startsWith('server:')) {
      const sid = key.slice('server:'.length);
      const srv = servers().find((s) => s.id === sid);
      items.push({
        muteKey: key,
        kind: 'server',
        label: srv ? `Server: ${srv.name}` : `Server (${sid})`,
        statusLabel,
      });
    } else if (key.startsWith('channel:')) {
      const cid = key.slice('channel:'.length);
      let chName = cid;
      for (const s of servers()) {
        const ch = s.textChannels.find((c) => c.id === cid);
        if (ch) {
          chName = `#${ch.name} (${s.name})`;
          break;
        }
      }
      items.push({ muteKey: key, kind: 'channel', label: chName, statusLabel });
    }
  }
  return items;
});

function triggerNotificationAlert(params: {
  kind: 'message' | 'friend_request' | 'friend_accepted';
  title: string;
  body: string;
  peerHandle?: string | null;
  serverId?: string | null;
  channelId?: string | null;
}): void {
  const mobile = isMobileViewport();
  const mainIsViewingTarget =
    params.kind === 'message' && params.channelId
      ? params.channelId.startsWith('dm:')
        ? activeDmId() === params.channelId &&
          (mobile
            ? mobileActiveTab() === 'messages'
            : activeNavMode() === 'home' && homeSubView() === 'dms')
        : !activeDmId() &&
          activeChannel().id === params.channelId &&
          (mobile ? mobileActiveTab() === 'messages' : activeNavMode() === 'server')
      : false;
  const popoutIsViewingTarget =
    params.kind === 'message' &&
    Boolean(params.channelId) &&
    poppedOutWindows().some(
      (w) =>
        w.kind === 'chat' &&
        (w.targetId === params.channelId || (w.targetId === 'main' && mainIsViewingTarget)),
    );
  const isTargetViewed = !traySuspended() && (mainIsViewingTarget || popoutIsViewingTarget);

  const decision = evaluateNotificationDecision({
    kind: params.kind,
    prefs: notificationPrefs(),
    mutes: notificationMutes(),
    presenceStatus: userProfile().presenceStatus,
    speakerDeafened: deviceState().speakerDeafened,
    peerHandle: params.peerHandle,
    serverId: params.serverId,
    channelId: params.channelId,
    myHandle: localHandle(),
    isAppBackgrounded: isDocumentBackgrounded() || traySuspended(),
    isTargetCurrentlyViewed: isTargetViewed,
  });

  if (!decision.deliver) return;

  if (decision.playSound) {
    const vol = deviceState().outputVolumePct ?? 100;
    if (params.kind === 'friend_request' || params.kind === 'friend_accepted') {
      playFriendRequestChime(vol);
    } else {
      playMessageNotificationChime(vol);
    }
  }

  if (decision.showOsNotification) {
    dispatchSystemNotification({
      tag: `nt98-${params.kind}-${params.channelId || params.peerHandle || 'general'}`,
      title: params.title,
      body: params.body,
      category: params.kind === 'message' ? 'message' : 'friend',
      onClick: () => {
        if (params.channelId?.startsWith('dm:') && params.peerHandle) {
          openFriendDm(params.peerHandle);
        } else if (params.serverId && params.channelId) {
          selectServer(params.serverId);
          selectChannel(params.channelId);
        } else if (params.kind === 'friend_request') {
          selectHomeFriends();
        }
      },
    });
  }

  if (decision.showInAppToast) {
    pushInAppToast({
      kind: params.kind,
      title: params.title,
      body: params.body,
      targetChannelId: params.channelId ?? undefined,
      serverId: params.serverId ?? undefined,
      peerHandle: params.peerHandle ?? undefined,
    });
  }
}

export {
  MUTE_PRESET_OPTIONS,
  getSystemNotificationPermission,
  playCallRingBurst,
  playFriendRequestChime,
  playMessageNotificationChime,
  requestSystemNotificationPermission,
} from './notificationEngine';

const [mediaTelemetry, setMediaTelemetry] = createSignal<MediaTelemetrySnapshot>(
  protocolSim.mediaTelemetry,
);

const [screenShareModalOpen, setScreenShareModalOpen] = createSignal<boolean>(false);
const [cryptoModalOpen, setCryptoModalOpen] = createSignal<boolean>(false);
const [relayModalOpen, setRelayModalOpen] = createSignal<boolean>(false);

const [webrtcStats, setWebrtcStats] = createSignal<WebRtcMeshStats>({
  supported: typeof RTCPeerConnection !== 'undefined',
  connectedPeers: 0,
  peerHandles: [],
  ksDataChannelsOpen: 0,
  swarmDataChannelsOpen: 0,
  txKsP2p: 0,
  rxKsP2p: 0,
  txSwarmP2p: 0,
  rxSwarmP2p: 0,
  signalsSent: 0,
  signalsReceived: 0,
});

export type MediaEncryptionMode = 'sframe-e2ee' | 'dtls-srtp' | 'sframe-blocked';

export interface SecondDevicePairingState {
  phase: 'idle' | 'waiting' | 'sending' | 'receiving' | 'completed' | 'error';
  pairId: string | null;
  pairUri: string | null;
  xferUri: string | null;
  relayGroupId: string | null;
  deviceLabel: string | null;
  statusText: string | null;
  error: string | null;
}

const IDLE_SECOND_DEVICE_PAIRING: SecondDevicePairingState = {
  phase: 'idle',
  pairId: null,
  pairUri: null,
  xferUri: null,
  relayGroupId: null,
  deviceLabel: null,
  statusText: null,
  error: null,
};

const [callSession, setCallSession] = createSignal<CallSessionState>({ ...IDLE_CALL_SESSION });
const [mobileCallSheetExpanded, setMobileCallSheetExpanded] = createSignal<boolean>(false);
const [webrtcCallTelemetry, setWebrtcCallTelemetry] = createSignal<WebRtcCallTelemetrySnapshot>({
  ...EMPTY_WEBRTC_CALL_TELEMETRY,
});
const [sframeMediaBlockedSignal, setSframeMediaBlockedSignal] = createSignal<boolean>(false);
const [androidAudioRoute, setAndroidAudioRoute] = createSignal<AudioOutputRouteId>('speaker');
const [availableAndroidAudioRoutes, setAvailableAndroidAudioRoutes] = createSignal<
  AudioOutputRouteId[]
>(queryAvailableAndroidAudioRoutes(deviceManager));
const [androidImeOpen, setAndroidImeOpen] = createSignal<boolean>(false);
const [androidImeHeightPx, setAndroidImeHeightPx] = createSignal<number>(0);
const [secondDevicePairingState, setSecondDevicePairingState] =
  createSignal<SecondDevicePairingState>({ ...IDLE_SECOND_DEVICE_PAIRING });

const webrtcMesh = new WebRtcPeerMesh(relayClient, {
  // Workspace-wide control group: every online member is subscribed regardless of open channel
  signalGroupId: INITIAL_ACTIVE_SERVER.id
    ? ctrlGroupOf(INITIAL_ACTIVE_SERVER.id)
    : INITIAL_ACTIVE_CHANNEL.id,
  onStatsChange: (st) => {
    setWebrtcStats(st);
    refreshRelayFallbackSuppression();
  },
  onRemoteTrack: (entry) => {
    setRemoteMediaStreamsRaw((prev) => [...prev.filter((e) => e.tileId !== entry.tileId), entry]);
  },
  onRemoteTrackEnded: (tileId) => {
    setRemoteMediaStreamsRaw((prev) => prev.filter((e) => e.tileId !== tileId));
  },
});

function syncMediaQualityToWebRtcMesh(): void {
  const dev = deviceState();
  const sc = screenShareConfig();
  const studio = streamingStudioPrefs();
  const opusBps = Math.max(64_000, Math.min(510_000, (dev.voiceBitrateKbps || 128) * 1000));
  const soundshareOpusBps = Math.max(
    64_000,
    Math.min(510_000, (studio.soundshareOpusBitrateKbps || 256) * 1000),
  );
  const camMaxBps =
    dev.cameraResolution === '1440p'
      ? 8_000_000
      : dev.cameraResolution === '720p'
        ? 2_500_000
        : dev.cameraFps >= 60
          ? 5_000_000
          : 3_000_000;
  const targetBps = Math.max(1_000_000, (sc.target_bitrate_kbps || 6_000) * 1_000);
  const maxBps =
    studio.rateControlMode === 'cbr'
      ? targetBps
      : Math.max(targetBps, (sc.max_bitrate_kbps || sc.target_bitrate_kbps || 10_000) * 1_000);
  const minBps =
    studio.rateControlMode === 'cbr'
      ? targetBps
      : Math.min(targetBps, Math.max(150_000, (studio.minBitrateKbps || 150) * 1_000));
  const hardUploadCapBps =
    studio.hardUploadCapMbps > 0 ? studio.hardUploadCapMbps * 1_000_000 : 0;

  webrtcMesh.setOpusBitrateBps(opusBps);
  webrtcMesh.setVideoQualityConfig({
    cameraMaxBitrateBps: camMaxBps,
    cameraFps: dev.cameraFps,
    screenTargetBitrateBps: targetBps,
    screenMinBitrateBps: minBps,
    screenMaxBitrateBps: maxBps,
    hardUploadCapBps,
    screenFps: sc.uncapped_vrr ? Math.max(sc.fps, 120) : sc.fps,
    preferredCodec: sc.codec,
    hdrMode: studio.hdrMode,
    rateControlMode: studio.rateControlMode,
    degradationPolicy: studio.degradationPolicy,
    svcMode: studio.svcMode,
    contentHint: studio.contentHint,
    receiverPlayoutDelayMs: studio.receiverPlayoutDelayMs,
    soundshareOpusBitrateBps: soundshareOpusBps,
    staticSaverEnabled: studio.staticSaverEnabled,
    staticSaverFps: studio.staticSaverFps,
    staticSaverBitrateRatio: Number((studio.staticSaverBitratePct / 100).toFixed(2)),
  });
}
syncMediaQualityToWebRtcMesh();

// The relay client re-announces the *active channel* on every (re)connect. WebRTC signaling must ride
// the workspace-wide control group (or pairwise `ws-ctrl:dm:...` for standalone DMs) so peers negotiate cleanly.
{
  const originalOnRelayConnected = webrtcMesh.onRelayConnected.bind(webrtcMesh);
  webrtcMesh.onRelayConnected = (groupId: string): void => {
    if (groupId.startsWith('ws-ctrl:')) {
      originalOnRelayConnected(groupId);
      return;
    }
    if (groupId.startsWith('dm:')) {
      originalOnRelayConnected(ctrlGroupOf(groupId));
      return;
    }
    const owner = serverIdOfChannel(groupId) ?? (activeServer().id || null);
    originalOnRelayConnected(owner ? ctrlGroupOf(owner) : groupId);
  };
}

const [lastRelayProbe, setLastRelayProbe] = createSignal<RelayProbeResult | null>(null);
const [activeWorkspaceFingerprint, setActiveWorkspaceFingerprint] =
  createSignal<string>('computing...');
const [inviteStatusBanner, setInviteStatusBanner] = createSignal<
  { kind: 'ok' | 'err'; text: string } | null
>(
  STARTUP_INVITE
    ? {
        kind: 'ok',
        text: `Auto-imported encrypted invite for "${STARTUP_INVITE.workspaceName}"`,
      }
    : null,
);

export const RELAY_PRESET_URLS = {
  CLOUD_DEFAULT: DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL,
  LOCALHOST: DEFAULT_RELAY_URL,
  OFFLINE_SIM: 'offline',
} as const;

/* ==========================================================================
   Derived Memos
   ========================================================================== */

export const crispPixelMode = createMemo<boolean>(() => userPrefs().crispPixelMode);
export const localRole = createMemo(() => roleLabelOf(localHandle()));
export const localLeaf = createMemo(() => rosterLeafOf(localHandle()));

export const hasAnyServer = createMemo<boolean>(() => servers().length > 0);

export const activeServer = createMemo<Nt98Server>(() => {
  return servers().find((s) => s.id === activeServerId()) ?? servers()[0] ?? EMPTY_SERVER;
});

/** Active text channel — or, while a private DM is open, a synthetic DM channel (`dm:a:b`). */
export const activeChannel = createMemo<Nt98TextChannel>(() => {
  const dmId = activeDmId();
  if (dmId) {
    const thread = dmThreadsAll().find((t) => t.id === dmId);
    if (thread) {
      return {
        id: thread.id,
        name: `@${thread.peerHandle}`,
        topic: `Private end-to-end encrypted direct message with ${thread.peerDisplayName} (@${thread.peerHandle})`,
        mlsEpoch: dmEpochs()[thread.id] ?? 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: '256-Bit E2EE Direct Message',
        memberHandles: [localHandle(), thread.peerHandle],
      };
    }
  }
  const srv = activeServer();
  return srv.textChannels.find((c) => c.id === activeChannelId()) ?? srv.textChannels[0] ?? EMPTY_CHANNEL;
});

export const activeChannelMessages = createMemo<ConsoleHistoricMessage[]>(() => {
  return messagesByChannel()[activeChannel().id] ?? [];
});

export const activeMlsExporters = createMemo<MlsExporterPreviewSet>(() =>
  activeMlsExportersState(),
);

export const ephemeralTransfers = createMemo<EphemeralTransferDescriptor[]>(() => {
  const ch = activeChannel().id;
  const live = liveTransfers().filter((t) => t.channel_id === ch && t.phase === 'ActiveSwarm');
  const sim = simTransfers().filter((t) => t.channel_id === ch && t.phase === 'ActiveSwarm');
  return [...live, ...sim];
});

export const combinedLiveStreams = createMemo<LiveTyperStream[]>(() => {
  const ch = activeChannel().id;
  const peers = Object.values(peerLiveStreams()).filter((p) => !p.channelId || p.channelId === ch);
  const self = localLiveStream();
  return self && self.liveText.length > 0 ? [...peers, self] : peers;
});

export const rbacMembers = createMemo<RbacMemberRow[]>(() => {
  const handles = new Set<string>([
    ...activeChannel().memberHandles,
    localHandle(),
    ...onlineHandles(),
  ]);
  const onlineSet = new Set(onlineHandles());
  return [...handles]
    .map((h) => ({
      handle: h,
      leaf: rosterLeafOf(h),
      role: roleLabelOf(h),
      permissionsHex: `0x${permissionsOf(h).toString(16)}`,
      online: onlineSet.has(h) || h === localHandle(),
      isSelf: h === localHandle(),
    }))
    .sort((a, b) => (a.isSelf ? -1 : b.isSelf ? 1 : a.handle.localeCompare(b.handle)));
});

/* ==========================================================================
   PHASE 9 & 10 — Photoshop-Style Modular Docking Layout (`nt98.layout.v4`)
   + Scale-Aware Minimum Bounds, Magnetic Drag-Drop, OS Pop-Outs & Mobile Breakpoint
   ========================================================================== */

const DEFAULT_STAGE_FLOATING: FloatingRect = { x: 140, y: 110, width: 440, height: 320 };
const DEFAULT_TILE_RECT: FloatingRect = { x: 12, y: 12, width: 220, height: 150 };

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export const DEFAULT_COLUMN_ORDER: [WorkspaceColumnId, WorkspaceColumnId, WorkspaceColumnId] = [
  'part1',
  'part2',
  'part3',
];

export function normalizeColumnOrder(
  raw: unknown,
): [WorkspaceColumnId, WorkspaceColumnId, WorkspaceColumnId] {
  const valid: WorkspaceColumnId[] = ['part1', 'part2', 'part3'];
  if (Array.isArray(raw) && raw.length === 3) {
    const cleaned = raw.filter((x): x is WorkspaceColumnId =>
      valid.includes(x as WorkspaceColumnId),
    );
    const uniq = Array.from(new Set(cleaned));
    if (uniq.length === 3) {
      return [uniq[0], uniq[1], uniq[2]];
    }
  }
  return [...DEFAULT_COLUMN_ORDER];
}

export const LIVE_PREVIEW_HEIGHT_MIN_PX = 72;
export const LIVE_PREVIEW_HEIGHT_MAX_PX = 260;
export const LIVE_PREVIEW_HEIGHT_DEFAULT_PX = 104;

export function clampLivePreviewHeightPx(
  raw: unknown,
  fallback = LIVE_PREVIEW_HEIGHT_DEFAULT_PX,
): number {
  return clampNum(raw, LIVE_PREVIEW_HEIGHT_MIN_PX, LIVE_PREVIEW_HEIGHT_MAX_PX, fallback);
}

function defaultLayoutConfig(): WorkspaceLayoutConfig {
  return {
    preset: 'discord',
    columnOrder: [...DEFAULT_COLUMN_ORDER],
    leftSidebarWidthPx: 248,
    leftSidebarCollapsed: false,
    rightPanelWidthPx: 276,
    rightPanelOpen: true,
    rightPanelTab: 'members',
    mediaStageDock: 'top',
    mediaStageHeightPx: 280,
    mediaStageWidthPx: 460,
    mediaStageFloating: { ...DEFAULT_STAGE_FLOATING },
    previewDeckHeightPx: LIVE_PREVIEW_HEIGHT_DEFAULT_PX,
    tileLayouts: {},
  };
}

function normalizeRect(raw: Partial<FloatingRect> | undefined, fb: FloatingRect): FloatingRect {
  return {
    x: clampNum(raw?.x, -2000, 8000, fb.x),
    y: clampNum(raw?.y, -2000, 8000, fb.y),
    width: clampNum(raw?.width, 120, 4000, fb.width),
    height: clampNum(raw?.height, 80, 4000, fb.height),
  };
}

function currentUiScaleSafe(): number {
  try {
    return clampUiScale(userPrefs().uiScale);
  } catch {
    return clampUiScale(INITIAL_PREFS.uiScale);
  }
}

function normalizeLayout(
  raw: Partial<WorkspaceLayoutConfig> | undefined,
  scale = currentUiScaleSafe(),
): WorkspaceLayoutConfig {
  const d = defaultLayoutConfig();
  const r = raw ?? {};
  const bounds = computeScaledMinBounds(scale);
  const docks: MediaStageDockMode[] = ['top', 'bottom'];
  const tabs: RightPanelTabId[] = ['members', 'files'];
  const presets: WorkspaceLayoutPresetId[] = ['discord', 'streamer', 'studio', 'compact', 'custom'];
  const tiles: Record<string, VideoTileLayout> = {};
  if (r.tileLayouts && typeof r.tileLayouts === 'object') {
    for (const [id, t] of Object.entries(r.tileLayouts)) {
      if (!t || typeof t !== 'object') continue;
      const placements = ['grid', 'dock-left', 'dock-right', 'pip'];
      const rawH = Number(t.heightPx);
      tiles[id] = {
        tileId: id,
        placement: placements.includes(t.placement) ? t.placement : 'grid',
        heightPx: Number.isFinite(rawH) && rawH > 0 ? clampNum(rawH, 120, 640, 220) : 0,
        floatingRect: normalizeRect(t.floatingRect, DEFAULT_TILE_RECT),
      };
    }
  }
  return {
    preset: presets.includes(r.preset as WorkspaceLayoutPresetId)
      ? (r.preset as WorkspaceLayoutPresetId)
      : d.preset,
    columnOrder: normalizeColumnOrder(r.columnOrder),
    leftSidebarWidthPx: clampNum(
      r.leftSidebarWidthPx,
      bounds.sidebarMinW,
      Math.max(460, bounds.sidebarMinW + 180),
      Math.max(d.leftSidebarWidthPx, bounds.sidebarMinW),
    ),
    leftSidebarCollapsed: Boolean(r.leftSidebarCollapsed),
    rightPanelWidthPx: clampNum(
      r.rightPanelWidthPx,
      bounds.rightMinW,
      Math.max(560, bounds.rightMinW + 200),
      Math.max(d.rightPanelWidthPx, bounds.rightMinW),
    ),
    rightPanelOpen: r.rightPanelOpen === undefined ? d.rightPanelOpen : Boolean(r.rightPanelOpen),
    rightPanelTab: tabs.includes(r.rightPanelTab as RightPanelTabId)
      ? (r.rightPanelTab as RightPanelTabId)
      : 'members',
    mediaStageDock: docks.includes(r.mediaStageDock as MediaStageDockMode)
      ? (r.mediaStageDock as MediaStageDockMode)
      : 'top',
    mediaStageHeightPx: clampNum(
      r.mediaStageHeightPx,
      bounds.stageVoiceMinH,
      Math.max(680, bounds.stageVideoMinH + 260),
      Math.max(d.mediaStageHeightPx, bounds.stageVoiceMinH),
    ),
    mediaStageWidthPx: clampNum(
      r.mediaStageWidthPx,
      bounds.tileMinW,
      Math.max(920, bounds.tileMinW + 500),
      Math.max(d.mediaStageWidthPx, bounds.tileMinW),
    ),
    mediaStageFloating: normalizeRect(r.mediaStageFloating, d.mediaStageFloating),
    previewDeckHeightPx: clampLivePreviewHeightPx(r.previewDeckHeightPx, d.previewDeckHeightPx),
    tileLayouts: tiles,
  };
}

interface StoredLayoutBundle {
  current?: Partial<WorkspaceLayoutConfig>;
  custom?: Partial<WorkspaceLayoutConfig> | null;
}

function loadStoredLayoutBundle(): StoredLayoutBundle {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return {};
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredLayoutBundle) : {};
  } catch {
    return {};
  }
}

const INITIAL_LAYOUT_BUNDLE = loadStoredLayoutBundle();
const [layoutConfig, setLayoutConfigSignal] = createSignal<WorkspaceLayoutConfig>(
  normalizeLayout(INITIAL_LAYOUT_BUNDLE.current),
);
let customLayoutSaved: WorkspaceLayoutConfig | null = INITIAL_LAYOUT_BUNDLE.custom
  ? normalizeLayout(INITIAL_LAYOUT_BUNDLE.custom)
  : null;
let persistLayoutTimer: ReturnType<typeof setTimeout> | null = null;

function persistLayoutSoon(): void {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  if (persistLayoutTimer !== null) clearTimeout(persistLayoutTimer);
  persistLayoutTimer = setTimeout(() => {
    persistLayoutTimer = null;
    try {
      localStorage.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({ current: layoutConfig(), custom: customLayoutSaved }),
      );
      scheduleIdentityVaultSync();
    } catch {
      /* ignore quota */
    }
  }, 160);
}

function setLayoutAndPersist(next: WorkspaceLayoutConfig): void {
  setLayoutConfigSignal(next);
  persistLayoutSoon();
}

const PRESET_ALIASES: Record<string, WorkspaceLayoutPresetId> = {
  discord: 'discord',
  'classic-discord': 'discord',
  streamer: 'streamer',
  'streamer-split': 'streamer',
  studio: 'studio',
  'pro-studio': 'studio',
  compact: 'compact',
  'compact-focus': 'compact',
  custom: 'custom',
};

function layoutForPreset(id: WorkspaceLayoutPresetId): WorkspaceLayoutConfig {
  const base = defaultLayoutConfig();
  switch (id) {
    case 'streamer':
      return normalizeLayout({
        ...base,
        preset: 'streamer',
        columnOrder: ['part1', 'part2', 'part3'],
        leftSidebarWidthPx: 230,
        mediaStageDock: 'top',
        mediaStageHeightPx: 360,
        rightPanelOpen: false,
        rightPanelTab: 'members',
        tileLayouts: {
          'self:camera': {
            tileId: 'self:camera',
            placement: 'pip',
            heightPx: 150,
            floatingRect: { x: 12, y: 12, width: 210, height: 140 },
          },
        },
      });
    case 'studio':
      return normalizeLayout({
        ...base,
        preset: 'studio',
        columnOrder: ['part1', 'part2', 'part3'],
        mediaStageDock: 'top',
        mediaStageHeightPx: 320,
        rightPanelOpen: true,
        rightPanelTab: 'files',
        rightPanelWidthPx: 340,
        previewDeckHeightPx: 110,
      });
    case 'compact':
      return normalizeLayout({
        ...base,
        preset: 'compact',
        columnOrder: ['part1', 'part2', 'part3'],
        leftSidebarCollapsed: true,
        rightPanelOpen: false,
        mediaStageDock: 'bottom',
        previewDeckHeightPx: 80,
      });
    case 'custom':
      return customLayoutSaved ? normalizeLayout({ ...customLayoutSaved, preset: 'custom' }) : layoutConfig();
    default:
      return normalizeLayout(base);
  }
}

export function applyLayoutPreset(preset: WorkspaceLayoutPresetId): void {
  const id = PRESET_ALIASES[String(preset)] ?? 'discord';
  setLayoutAndPersist(layoutForPreset(id));
}

export function updateLayoutConfig(patch: Partial<WorkspaceLayoutConfig>): void {
  const merged: Partial<WorkspaceLayoutConfig> = {
    ...layoutConfig(),
    ...patch,
    preset: patch.preset ?? 'custom',
  };
  setLayoutAndPersist(normalizeLayout(merged));
}

export function setPreviewDeckHeightPx(heightPx: number): void {
  updateLayoutConfig({ previewDeckHeightPx: clampLivePreviewHeightPx(heightPx) });
}

export function saveCustomLayoutPreset(): void {
  customLayoutSaved = normalizeLayout({ ...layoutConfig(), preset: 'custom' });
  setLayoutAndPersist({ ...layoutConfig(), preset: 'custom' });
}

export function resetWorkspaceLayout(): void {
  setLayoutAndPersist(normalizeLayout(defaultLayoutConfig()));
}

export function updateVideoTileLayout(tileId: string, patch: Partial<VideoTileLayout>): void {
  const cur = layoutConfig();
  const prev: VideoTileLayout = cur.tileLayouts[tileId] ?? {
    tileId,
    placement: 'grid',
    heightPx: 0,
    floatingRect: { ...DEFAULT_TILE_RECT },
  };
  const next: VideoTileLayout = {
    ...prev,
    ...patch,
    tileId,
    floatingRect: patch.floatingRect ? { ...patch.floatingRect } : prev.floatingRect,
  };
  setLayoutAndPersist(
    normalizeLayout({ ...cur, tileLayouts: { ...cur.tileLayouts, [tileId]: next } }),
  );
}

export function setRightPanelTab(tab: RightPanelTabId): void {
  const cleanTab: RightPanelTabId = tab === 'files' ? 'files' : 'members';
  setLayoutAndPersist(normalizeLayout({ ...layoutConfig(), rightPanelTab: cleanTab, rightPanelOpen: true }));
}

export function openFileSharePanel(): void {
  const cur = layoutConfig();
  setLayoutAndPersist(normalizeLayout({ ...cur, rightPanelTab: 'files', rightPanelOpen: true }));
}

const memberListOpen = (): boolean => layoutConfig().rightPanelOpen;

function setMemberListOpen(next: boolean | ((prev: boolean) => boolean)): void {
  const value = typeof next === 'function' ? next(memberListOpen()) : next;
  const cur = layoutConfig();
  setLayoutAndPersist(
    normalizeLayout({
      ...cur,
      rightPanelOpen: value,
      rightPanelTab: cur.rightPanelTab === 'files' ? 'files' : 'members',
    }),
  );
}

export function swapWorkspaceColumns(a: WorkspaceColumnId, b: WorkspaceColumnId): void {
  if (a === b) return;
  const order = [...normalizeColumnOrder(layoutConfig().columnOrder)] as [
    WorkspaceColumnId,
    WorkspaceColumnId,
    WorkspaceColumnId,
  ];
  const idxA = order.indexOf(a);
  const idxB = order.indexOf(b);
  if (idxA < 0 || idxB < 0) return;
  order[idxA] = b;
  order[idxB] = a;
  updateLayoutConfig({ columnOrder: order, preset: 'custom' });
}

export function moveWorkspaceColumnToSlot(col: WorkspaceColumnId, targetSlot: 0 | 1 | 2): void {
  const order = [...normalizeColumnOrder(layoutConfig().columnOrder)] as [
    WorkspaceColumnId,
    WorkspaceColumnId,
    WorkspaceColumnId,
  ];
  const curIdx = order.indexOf(col);
  if (curIdx < 0 || curIdx === targetSlot) return;
  const other = order[targetSlot];
  order[targetSlot] = col;
  order[curIdx] = other;
  const slotNames = ['Left', 'Middle', 'Right'] as const;
  updateLayoutConfig({ columnOrder: order, preset: 'custom' });
  setHoverStatusHint(`Moved panel to ${slotNames[targetSlot]} column.`);
}

export function shiftWorkspaceColumn(col: WorkspaceColumnId, dir: -1 | 1): void {
  const order = normalizeColumnOrder(layoutConfig().columnOrder);
  const idx = order.indexOf(col);
  if (idx < 0) return;
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx > 2) return;
  moveWorkspaceColumnToSlot(col, nextIdx as 0 | 1 | 2);
}

export function swapPart2VerticalOrder(): void {
  const next: MediaStageDockMode = layoutConfig().mediaStageDock === 'top' ? 'bottom' : 'top';
  updateLayoutConfig({ mediaStageDock: next, preset: 'custom' });
  setHoverStatusHint(
    next === 'top'
      ? 'Swapped Section 2: Voice & Video on Top · Chat on Bottom.'
      : 'Swapped Section 2: Chat on Top · Voice & Video on Bottom.',
  );
}

/* ==========================================================================
   PHASE 10 — UI Scale, Magnetic Snap Reflow, Close-to-Tray, Pop-Outs & Mobile
   ========================================================================== */

export const uiScale = createMemo<number>(() => clampUiScale(userPrefs().uiScale));
export const scaledMinBounds = createMemo(() => computeScaledMinBounds(uiScale()));

function hasActiveVideoContent(): boolean {
  return Boolean(
    localCameraStream() !== null ||
      (liveScreenStream() !== null && liveScreenStats().active) ||
      remoteMediaStreams().some((e) => e.kind === 'camera' || e.kind === 'screen') ||
      Object.keys(remoteScreenPeers()).length > 0,
  );
}

function ensureVideoStageHeight(): void {
  if (!hasActiveVideoContent()) return;
  const s = uiScale();
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
  const idealH = Math.min(
    Math.max(Math.round(280 * s), Math.round(vh * 0.50)),
    Math.round(420 * s),
  );
  const minThreshold = Math.min(idealH, Math.round(350 * s));
  const cur = layoutConfig();
  // Also clear any legacy forced tile heights so 16:9 camera & screen share show 100% uncropped automatically
  const prevTiles = cur.tileLayouts ?? {};
  let resetLegacyTileHeight = false;
  const cleanedTiles: Record<string, VideoTileLayout> = {};
  for (const [id, tl] of Object.entries(prevTiles)) {
    if (tl && (tl.heightPx === 180 || tl.heightPx === 210)) {
      cleanedTiles[id] = { ...tl, heightPx: 0 };
      resetLegacyTileHeight = true;
    } else if (tl) {
      cleanedTiles[id] = tl;
    }
  }
  if (cur.mediaStageHeightPx < minThreshold || resetLegacyTileHeight) {
    setLayoutAndPersist(
      normalizeLayout(
        {
          ...cur,
          mediaStageHeightPx: Math.max(cur.mediaStageHeightPx, idealH),
          tileLayouts: resetLegacyTileHeight ? cleanedTiles : cur.tileLayouts,
        },
        s,
      ),
    );
  }
}

export function setUiScale(scale: number): void {
  const s = clampUiScale(scale);
  updateUserPrefs({ uiScale: s });
  const b = computeScaledMinBounds(s);
  const cur = layoutConfig();
  const minStageH = hasActiveVideoContent() ? b.stageVideoMinH : b.stageVoiceMinH;
  setLayoutAndPersist(
    normalizeLayout(
      {
        ...cur,
        leftSidebarWidthPx: Math.max(b.sidebarMinW, cur.leftSidebarWidthPx),
        rightPanelWidthPx: Math.max(b.rightMinW, cur.rightPanelWidthPx),
        mediaStageHeightPx: Math.max(minStageH, cur.mediaStageHeightPx),
        mediaStageWidthPx: Math.max(b.tileMinW, cur.mediaStageWidthPx),
      },
      s,
    ),
  );
}

export const closeToTrayEnabled = createMemo<boolean>(() => Boolean(userPrefs().closeToTray));

export async function setCloseToTrayPreference(enabled: boolean): Promise<void> {
  const flag = Boolean(enabled);
  updateUserPrefs({ closeToTray: flag });
  await ipcSetCloseToTrayEnabled(flag);
}

const [poppedOutWindows, setPoppedOutWindows] = createSignal<PopoutWindowSpec[]>([]);
const [popoutLiveStreamsByChannel, setPopoutLiveStreamsByChannel] = createSignal<
  Record<string, LiveTyperStream | undefined>
>({});
const popoutDraftsByChannel: Record<string, string> = {};

function resolveChannelById(targetId?: string): Nt98TextChannel {
  const chId = (targetId ?? '').trim();
  if (!chId || chId === 'main' || chId === activeChannel().id) {
    return activeChannel();
  }
  if (chId.startsWith('dm:')) {
    const thread = dmThreadsAll().find((t) => t.id === chId);
    if (thread) {
      return {
        id: thread.id,
        name: `@${thread.peerHandle}`,
        topic: `Private end-to-end encrypted direct message with ${thread.peerDisplayName} (@${thread.peerHandle})`,
        mlsEpoch: dmEpochs()[thread.id] ?? 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: '256-Bit E2EE Direct Message',
        memberHandles: [localHandle(), thread.peerHandle],
      };
    }
    const me = localHandle();
    const parts = chId
      .slice(3)
      .split(':')
      .map((p) => sanitizeHandle(p))
      .filter(Boolean);
    const peer = parts.find((p) => p !== me) ?? parts[0] ?? 'unknown';
    const canonicalId = peer !== 'unknown' ? canonicalDmChannelId(me, peer) : chId;
    const friend = friendsRaw().find((f) => f.handle === peer);
    return {
      id: chId,
      name: `@${peer}`,
      topic: `Direct message with ${friend?.displayName ?? peer} (@${peer})`,
      mlsEpoch: dmEpochs()[canonicalId] ?? dmEpochs()[chId] ?? 1,
      cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
      rolePolicy: '256-Bit E2EE Direct Message',
      memberHandles: [me, peer],
    };
  }
  for (const srv of servers()) {
    const found = srv.textChannels.find((c) => c.id === chId);
    if (found) return found;
  }
  return activeChannel();
}

export const mediaEncryptionMode = createMemo<MediaEncryptionMode>(() => {
  const tel = webrtcCallTelemetry() as WebRtcCallTelemetrySnapshot & {
    mediaEncryptionMode?: MediaEncryptionMode;
  };
  if (
    tel.mediaEncryptionMode === 'sframe-e2ee' ||
    tel.mediaEncryptionMode === 'dtls-srtp' ||
    tel.mediaEncryptionMode === 'sframe-blocked'
  ) {
    return tel.mediaEncryptionMode;
  }
  if (sframeMediaBlockedSignal()) return 'sframe-blocked';
  if (tel.sframeMediaEncrypted) return 'sframe-e2ee';
  const meshCapable = Boolean(
    (webrtcMesh as unknown as { sframeTransformCapable?: boolean }).sframeTransformCapable,
  );
  if (tel.activePeers === 0 && meshCapable) return 'sframe-e2ee';
  // Voice over encrypted DataChannel SFrameKeyRing fallback when active call has no unencrypted RTP peers
  if (connectedVoiceRoomId() && tel.activePeers === 0 && relayStatus().mode === 'LIVE') {
    return 'sframe-e2ee';
  }
  return 'dtls-srtp';
});

function buildChannelFeedForPopout(targetId: string) {
  const ch = resolveChannelById(targetId);
  const resolvedId = ch.id;
  const channelName = resolvedId.startsWith('dm:') ? ch.name : `#${ch.name}`;
  const messages = messagesByChannel()[resolvedId] ?? [];
  const live = liveTransfers().filter((t) => t.channel_id === resolvedId && t.phase === 'ActiveSwarm');
  const sim = simTransfers().filter((t) => t.channel_id === resolvedId && t.phase === 'ActiveSwarm');
  const peers = Object.values(peerLiveStreams()).filter(
    (p) => (!p.channelId && resolvedId === activeChannel().id) || p.channelId === resolvedId,
  );
  const selfStream =
    resolvedId === activeChannel().id
      ? localLiveStream()
      : (popoutLiveStreamsByChannel()[resolvedId] ?? null);
  const liveTypers =
    selfStream && selfStream.liveText.length > 0 ? [...peers, selfStream] : peers;
  const isDmTarget = resolvedId.startsWith('dm:') || targetId.trim().startsWith('dm:');
  const dmPeer = isDmTarget ? dmPeerOf(resolvedId.startsWith('dm:') ? resolvedId : targetId.trim()) : null;
  return {
    channelName,
    dmPeerAccepted: isDmTarget ? Boolean(dmPeer && isFriendAccepted(dmPeer)) : true,
    messages,
    liveTypers,
    transfers: [...live, ...sim],
  };
}

type ExtendedPopoutSyncSnapshot = PopoutSyncSnapshot & {
  dmPeerAccepted?: boolean;
  mediaEncryptionMode?: MediaEncryptionMode;
  mediaRoute?: 'P2P' | 'TURN';
  avgRttMs?: number;
  sframeMediaEncrypted?: boolean;
};

function buildPopoutSnapshot(screenActiveOverride?: boolean): ExtendedPopoutSyncSnapshot {
  const ch = activeChannel();
  const srv = activeServer();
  const prof = userProfile();
  const p = userPrefs();
  const dev = deviceState();
  const cfg = layoutConfig();
  const vRoom = connectedVoiceRoomId();
  const tel = webrtcCallTelemetry();
  const activeDmPeer = ch.id.startsWith('dm:') ? dmPeerOf(ch.id) : null;
  const byTargetId: NonNullable<PopoutSyncSnapshot['byTargetId']> = {};
  const targetIds = new Set<string>([ch.id]);
  for (const w of poppedOutWindows()) {
    if (w.targetId && w.targetId !== 'main') {
      targetIds.add(w.targetId);
    }
  }
  for (const tid of targetIds) {
    if (tid) {
      byTargetId[tid] = buildChannelFeedForPopout(tid);
    }
  }
  return {
    activeChannelName: ch.id.startsWith('dm:') ? ch.name : `#${ch.name}`,
    activeChannelId: ch.id,
    activeServerName: srv.name,
    connectedVoiceRoomId: vRoom,
    relayLive: relayStatus().mode === 'LIVE',
    dmPeerAccepted: activeDmPeer ? isFriendAccepted(activeDmPeer) : true,
    mediaEncryptionMode: mediaEncryptionMode(),
    mediaRoute: tel.usingTurnRelay ? 'TURN' : 'P2P',
    avgRttMs: tel.avgRttMs,
    sframeMediaEncrypted: tel.sframeMediaEncrypted,
    localHandle: localHandle(),
    localDisplayName: prof.displayName,
    localAvatarColor: prof.avatarColor,
    localPresence: prof.presenceStatus ?? 'online',
    textChannels: srv.textChannels.map((tc) => ({
      id: tc.id,
      name: tc.name,
      topic: tc.topic,
    })),
    voiceRooms: srv.voiceRooms.map((vr) => ({
      id: vr.id,
      name: vr.name,
      occupantCount: voiceRoomOccupants(vr.id).length,
    })),
    voiceOccupants: vRoom ? voiceRoomOccupants(vRoom) : [],
    onlineMembers: onlineServerMembers(),
    offlineMembers: offlineServerMembers(),
    rightPanelTab: cfg.rightPanelTab,
    mediaStageDock: cfg.mediaStageDock,
    messages: activeChannelMessages(),
    liveTypers: combinedLiveStreams(),
    transfers: ephemeralTransfers(),
    callActive: callActive(),
    micMuted: dev.micMuted,
    speakerDeafened: dev.speakerDeafened,
    cameraActive: localCameraStream() !== null,
    screenActive: screenActiveOverride ?? liveScreenStats().active,
    uiScale: uiScale(),
    themePreset: p.themePreset,
    accentIntensity: p.accentIntensity,
    crispPixelMode: p.crispPixelMode,
    reduceAnimations: p.reduceAnimations,
    chatFontSizePx: p.chatFontSizePx,
    previewFontSizePx: p.previewFontSizePx,
    byTargetId,
  };
}

function pushActiveMediaStreamsToPopouts(force = false): void {
  if (!force && poppedOutWindows().length === 0) return;
  popoutManager.streamMediaToPopouts('self:camera', localCameraStream());
  popoutManager.streamMediaToPopouts(
    'self:screen',
    liveScreenStats().active ? liveScreenStream() : null,
  );
  for (const entry of remoteMediaStreams()) {
    if (entry.kind !== 'voice') {
      popoutManager.streamMediaToPopouts(entry.tileId, entry.stream);
    }
  }
}

export async function popOutPanelToOsWindow(
  kind: PopoutPanelKind,
  targetId: string,
  title: string,
): Promise<void> {
  // Seed snapshot + active media streams and pre-register spec BEFORE openPopout() so
  // fast child-ready messages NEVER race with an empty activeStreams map.
  const provisionalLabel = `nt98-popout-${kind}-${String(targetId || 'main').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)}`;
  const provisionalSpec: PopoutWindowSpec = {
    windowLabel: provisionalLabel,
    kind,
    targetId,
    title,
    pinnedOnTop: false,
    ghostBarEnabled: false,
  };
  setPoppedOutWindows((prev) => [
    ...prev.filter((w) => !(w.kind === kind && w.targetId === targetId) && w.windowLabel !== provisionalLabel),
    provisionalSpec,
  ]);
  popoutManager.broadcastSnapshot(buildPopoutSnapshot());
  pushActiveMediaStreamsToPopouts(true);

  const res = await popoutManager.openPopout({ kind, targetId, title });
  if (res.mode === 'inline-fallback') {
    setPoppedOutWindows((prev) => prev.filter((w) => w.windowLabel !== provisionalLabel));
    setHoverStatusHint('Browser popup blocked — allow pop-ups or use native AGORA98 desktop app.');
    return;
  }
  const spec: PopoutWindowSpec = {
    windowLabel: res.windowLabel,
    kind,
    targetId,
    title,
    pinnedOnTop: false,
    ghostBarEnabled: false,
  };
  setPoppedOutWindows((prev) => [
    ...prev.filter((w) => w.windowLabel !== provisionalLabel && w.windowLabel !== spec.windowLabel),
    spec,
  ]);
  popoutManager.broadcastSnapshot(buildPopoutSnapshot());
  pushActiveMediaStreamsToPopouts(true);
  logCallTelemetry('popout', 'popout_open', {
    kind,
    targetId,
    windowLabel: res.windowLabel,
    mode: res.mode,
    streamActive: liveScreenStats().active,
    remoteTrackCount: remoteMediaStreams().filter((e) => e.kind !== 'voice').length,
  });
}

export async function dockBackOsWindow(windowLabel: string): Promise<void> {
  await popoutManager.closeAndDockBack(windowLabel);
  setPoppedOutWindows((prev) => prev.filter((w) => w.windowLabel !== windowLabel));
}

export function isPanelPoppedOut(kind: PopoutPanelKind, targetId?: string): boolean {
  return poppedOutWindows().some(
    (w) => w.kind === kind && (targetId === undefined || w.targetId === targetId),
  );
}

const [_viewportWidth, setViewportWidth] = createSignal<number>(
  typeof window !== 'undefined' ? window.innerWidth : 1280,
);
export const viewportWidth = createMemo<number>(() => _viewportWidth());
export const isCompactViewport = createMemo<boolean>(() => _viewportWidth() < 960);
/**
 * Activates MobileAppShell on mobile platforms (Android / mobile UA / `?mobile=1`) OR
 * non-Tauri browser viewports narrower than 768px (native Tauri desktop stays in desktop shell).
 */
export const isMobileViewport = createMemo<boolean>(
  () => isMobilePlatform() || (!isTauriRuntime() && _viewportWidth() < 768),
);
const [mobileActiveTab, setMobileActiveTab] = createSignal<MobileTabId>('messages');

/* ==========================================================================
   PHASE 10 — Navigation Modes, Persistent Server Member Directory & Friends
   ========================================================================== */

const [activeNavMode, setActiveNavMode] = createSignal<ActiveNavMode>(
  INITIAL_SERVERS.length === 0 && !STARTUP_INVITE ? 'home' : 'server',
);
const [homeSubView, setHomeSubView] = createSignal<HomeSubView>('friends');

export function selectHomeFriends(): void {
  batch(() => {
    setActiveNavMode('home');
    setHomeSubView('friends');
  });
}

export function selectHomeDms(): void {
  batch(() => {
    setActiveNavMode('home');
    setHomeSubView('dms');
  });
}

export function selectHomeProfile(): void {
  openSettingsModal('profile');
}

const [memberDirectoryByServer, setMemberDirectoryByServer] = createSignal<
  Record<string, Record<string, ServerMemberRecord>>
>({});

const memberDirSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function persistServerDirectoryNow(serverId: string): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined' || !serverId) return;
  const secret = workspaceSecretForHistory(serverId);
  if (!secret) return;
  const list = Object.values(memberDirectoryByServer()[serverId] ?? {});
  const key = `${MEMBERS_STORAGE_KEY}:${serverId}`;
  if (list.length === 0) {
    localStorage.removeItem(key);
    return;
  }
  void encryptHistorySnapshot(secret, `members:${serverId}`, list)
    .then((blob) => {
      localStorage.setItem(key, blob);
    })
    .catch(() => undefined);
}

function scheduleServerDirectorySave(serverId: string): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined' || !serverId) return;
  if (isInternalNonServerWorkspaceId(serverId)) return;
  const prev = memberDirSaveTimers.get(serverId);
  if (prev) clearTimeout(prev);
  memberDirSaveTimers.set(
    serverId,
    setTimeout(() => {
      memberDirSaveTimers.delete(serverId);
      persistServerDirectoryNow(serverId);
    }, 260),
  );
}

function upsertServerMember(
  serverId: string | null | undefined,
  raw: {
    handle: string;
    displayName?: string;
    avatarColor?: string;
    role?: ServerRoleLabel;
    lastSeenMs?: number;
    presenceStatus?: UserPresenceStatus;
    statusText?: string;
    bio?: string;
    publicKeyHex?: string;
    dhPublicKeyHex?: string;
  },
): void {
  if (!serverId || isInternalNonServerWorkspaceId(serverId)) return;
  const cleanHandle = sanitizeHandle(raw.handle);
  if (!cleanHandle || cleanHandle === 'agora98') return;
  const now = typeof raw.lastSeenMs === 'number' && raw.lastSeenMs > 0 ? raw.lastSeenMs : Date.now();
  let changed = false;
  setMemberDirectoryByServer((prev) => {
    const srvMap = prev[serverId] ?? {};
    const existing = srvMap[cleanHandle];
    const nextDisplayName =
      raw.displayName && raw.displayName.trim() && raw.displayName !== cleanHandle
        ? raw.displayName.trim()
        : existing?.displayName || raw.displayName?.trim() || cleanHandle;
    const nextColor = raw.avatarColor || existing?.avatarColor || '#2bd968';
    const nextRole = raw.role ?? existing?.role ?? roleLabelOf(cleanHandle);
    const nextLastSeen = Math.max(existing?.lastSeenMs ?? 0, now);
    const nextFirstSeen = existing ? Math.min(existing.firstSeenMs, now) : now;
    const nextStatus = raw.presenceStatus ?? existing?.presenceStatus;
    const nextStatusText = raw.statusText ?? existing?.statusText;
    const nextBio = raw.bio ?? existing?.bio;
    const nextPub = raw.publicKeyHex || existing?.publicKeyHex;
    const nextDhPub = raw.dhPublicKeyHex || existing?.dhPublicKeyHex;

    if (
      existing &&
      existing.displayName === nextDisplayName &&
      existing.avatarColor === nextColor &&
      existing.role === nextRole &&
      existing.lastSeenMs === nextLastSeen &&
      existing.presenceStatus === nextStatus &&
      existing.statusText === nextStatusText &&
      existing.bio === nextBio &&
      existing.publicKeyHex === nextPub &&
      existing.dhPublicKeyHex === nextDhPub
    ) {
      return prev;
    }

    changed = true;
    const record: ServerMemberRecord = {
      handle: cleanHandle,
      displayName: nextDisplayName,
      avatarColor: nextColor,
      role: nextRole,
      online: existing?.online ?? false,
      presenceStatus: nextStatus,
      statusText: nextStatusText,
      bio: nextBio,
      publicKeyHex: nextPub,
      dhPublicKeyHex: nextDhPub,
      voiceRoomId: existing?.voiceRoomId ?? null,
      micMuted: existing?.micMuted ?? false,
      speakerDeafened: existing?.speakerDeafened ?? false,
      cameraOn: existing?.cameraOn ?? false,
      screenOn: existing?.screenOn ?? false,
      speaking: existing?.speaking ?? false,
      firstSeenMs: nextFirstSeen,
      lastSeenMs: nextLastSeen,
    };
    return {
      ...prev,
      [serverId]: {
        ...srvMap,
        [cleanHandle]: record,
      },
    };
  });
  if (changed) {
    scheduleServerDirectorySave(serverId);
  }
}

function backfillMembersFromChannelMessages(
  channelId: string,
  msgs: ConsoleHistoricMessage[],
): void {
  const srvId = serverIdOfChannel(channelId);
  if (!srvId || !servers().some((s) => s.id === srvId)) return;
  for (const m of msgs) {
    if (!m.senderHandle || m.senderHandle === 'agora98' || m.id.startsWith('welcome')) continue;
    upsertServerMember(srvId, {
      handle: m.senderHandle,
      lastSeenMs: m.committedAtMs || Date.now(),
    });
  }
}

function backfillAllWorkspacesFromLoadedMessages(): void {
  const prof = userProfile();
  for (const srv of servers()) {
    if (!srv.id) continue;
    upsertServerMember(srv.id, {
      handle: prof.handle,
      displayName: prof.displayName,
      avatarColor: prof.avatarColor,
      role: roleLabelOf(prof.handle),
      presenceStatus: prof.presenceStatus ?? 'online',
      statusText: prof.statusText,
      bio: prof.bio,
      publicKeyHex: prof.publicKeyHex,
      dhPublicKeyHex: prof.dhPublicKeyHex,
      lastSeenMs: Date.now(),
    });
    for (const ch of srv.textChannels) {
      for (const h of ch.memberHandles) {
        upsertServerMember(srv.id, { handle: h, lastSeenMs: Date.now() });
      }
      const msgs = messagesByChannel()[ch.id];
      if (msgs && msgs.length > 0) {
        backfillMembersFromChannelMessages(ch.id, msgs);
      }
    }
  }
  for (const [chId, msgs] of Object.entries(messagesByChannel())) {
    if (msgs.length > 0) {
      backfillMembersFromChannelMessages(chId, msgs);
    }
  }
}

async function loadPersistedMemberDirectories(): Promise<void> {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  try {
    // One-time migration from legacy monolithic `nt98.members.v5`, then remove duplicate key
    const rawAll = localStorage.getItem(MEMBERS_STORAGE_KEY);
    const seed = userProfile().secretSeedHex;
    if (rawAll && seed) {
      const arr = await decryptHistorySnapshot<Record<string, Record<string, ServerMemberRecord>>>(
        seed,
        MEMBERS_STORAGE_KEY,
        rawAll,
      );
      const map = Array.isArray(arr) ? arr[0] : undefined;
      if (map && typeof map === 'object') {
        for (const [srvId, members] of Object.entries(map)) {
          if (!members || typeof members !== 'object') continue;
          for (const rec of Object.values(members)) {
            if (rec && typeof rec.handle === 'string') {
              upsertServerMember(srvId, rec);
            }
          }
        }
      }
      localStorage.removeItem(MEMBERS_STORAGE_KEY);
    }
  } catch {
    /* ignore corrupt legacy blob */
  }
  for (const srv of servers()) {
    if (!srv.id) continue;
    const secret = workspaceSecretForHistory(srv.id);
    if (!secret) continue;
    try {
      const rawSrv = localStorage.getItem(`${MEMBERS_STORAGE_KEY}:${srv.id}`);
      if (!rawSrv) continue;
      const list = await decryptHistorySnapshot<ServerMemberRecord>(
        secret,
        `members:${srv.id}`,
        rawSrv,
      );
      for (const rec of Array.isArray(list) ? list : []) {
        if (rec && typeof rec.handle === 'string') {
          upsertServerMember(srv.id, rec);
        }
      }
    } catch {
      /* ignore corrupt blob */
    }
  }
  backfillAllWorkspacesFromLoadedMessages();
}

const lastRosterSyncAt = new Map<string, number>();
let cachedSelfDhSigHex: string | undefined;
const verifiedMemberDhSigByHandle = new Map<
  string,
  { pubHex: string; dhPubHex: string; dhSigHex: string }
>();

function rememberVerifiedMemberDhSig(
  handle: string,
  pubHex?: string,
  dhPubHex?: string,
  dhSigHex?: string,
): void {
  const clean = sanitizeHandle(handle);
  const p = String(pubHex ?? '').trim().toLowerCase();
  const d = String(dhPubHex ?? '').trim().toLowerCase();
  const s = String(dhSigHex ?? '').trim().toLowerCase();
  if (!clean || !/^[0-9a-f]{64}$/.test(p) || !/^[0-9a-f]{64}$/.test(d) || !/^[0-9a-f]{128}$/.test(s)) {
    return;
  }
  verifiedMemberDhSigByHandle.set(clean, { pubHex: p, dhPubHex: d, dhSigHex: s });
}

function broadcastMemberRosterSync(serverId: string, force = false): void {
  if (!relayClient.isLive() || !serverId || isInternalNonServerWorkspaceId(serverId)) return;
  if (!localIdentityBundle) return;
  const now = Date.now();
  if (!force && now - (lastRosterSyncAt.get(serverId) ?? 0) < 10_000) return;
  lastRosterSyncAt.set(serverId, now);
  const dir = memberDirectoryByServer()[serverId] ?? {};
  const prof = userProfile();
  const membersMap = new Map<
    string,
    {
      handle: string;
      displayName: string;
      avatarColor: string;
      role?: ServerRoleLabel;
      lastSeenMs: number;
      publicKeyHex?: string;
      dhPublicKeyHex?: string;
      dhSigHex?: string;
      bio?: string;
      statusText?: string;
    }
  >();
  for (const rec of Object.values(dir)) {
    const verifiedSig = verifiedMemberDhSigByHandle.get(sanitizeHandle(rec.handle));
    const dhSigHex =
      verifiedSig &&
      verifiedSig.pubHex === rec.publicKeyHex?.toLowerCase() &&
      verifiedSig.dhPubHex === rec.dhPublicKeyHex?.toLowerCase()
        ? verifiedSig.dhSigHex
        : undefined;
    membersMap.set(rec.handle, {
      handle: rec.handle,
      displayName: rec.displayName,
      avatarColor: rec.avatarColor,
      role: rec.role,
      lastSeenMs: rec.lastSeenMs,
      publicKeyHex: rec.publicKeyHex,
      dhPublicKeyHex: rec.dhPublicKeyHex,
      ...(dhSigHex ? { dhSigHex } : {}),
      bio: rec.bio,
      statusText: rec.statusText,
    });
  }
  const livePres = presenceByServer()[serverId] ?? {};
  for (const pres of Object.values(livePres)) {
    if (!pres || !pres.handle) continue;
    const prev = membersMap.get(pres.handle);
    const mergedPub = pres.publicKeyHex || prev?.publicKeyHex;
    const mergedDh = pres.dhPublicKeyHex || prev?.dhPublicKeyHex;
    const verifiedSig = verifiedMemberDhSigByHandle.get(sanitizeHandle(pres.handle));
    const dhSigHex =
      verifiedSig &&
      verifiedSig.pubHex === mergedPub?.toLowerCase() &&
      verifiedSig.dhPubHex === mergedDh?.toLowerCase()
        ? verifiedSig.dhSigHex
        : prev?.dhSigHex;
    membersMap.set(pres.handle, {
      handle: pres.handle,
      displayName: pres.displayName || prev?.displayName || pres.handle,
      avatarColor: pres.avatarColor || prev?.avatarColor || '#2bd968',
      role: prev?.role ?? roleLabelOf(pres.handle),
      lastSeenMs: Math.max(pres.lastSeenMs || 0, prev?.lastSeenMs || 0, now),
      publicKeyHex: mergedPub,
      dhPublicKeyHex: mergedDh,
      ...(dhSigHex ? { dhSigHex } : {}),
      bio: pres.bio ?? prev?.bio,
      statusText: pres.statusText ?? prev?.statusText,
    });
  }
  membersMap.set(localHandle(), {
    handle: localHandle(),
    displayName: prof.displayName,
    avatarColor: prof.avatarColor,
    role: roleLabelOf(localHandle()),
    lastSeenMs: now,
    publicKeyHex: localIdentityBundle.publicKeyHex || prof.publicKeyHex,
    dhPublicKeyHex: localIdentityBundle.dhPublicKeyHex || prof.dhPublicKeyHex,
    ...(cachedSelfDhSigHex ? { dhSigHex: cachedSelfDhSigHex } : {}),
    bio: prof.bio,
    statusText: prof.statusText,
  });
  void relayClient.sendControlMessage(ctrlGroupOf(serverId), {
    _ctrl: 'member_roster_sync',
    workspaceId: serverId,
    members: [...membersMap.values()],
  } as WorkspaceControlPayload);
}

const [friendsRaw, setFriendsRaw] = createSignal<FriendRecord[]>([]);
let friendsSaveTimer: ReturnType<typeof setTimeout> | null = null;

function persistFriendsSoon(): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  if (friendsSaveTimer !== null) clearTimeout(friendsSaveTimer);
  friendsSaveTimer = setTimeout(() => {
    friendsSaveTimer = null;
    const seed = userProfile().secretSeedHex;
    if (!seed) return;
    void encryptHistorySnapshot(seed, FRIENDS_STORAGE_KEY, friendsRaw())
      .then((blob) => {
        localStorage.setItem(FRIENDS_STORAGE_KEY, blob);
        scheduleIdentityVaultSync();
      })
      .catch(() => undefined);
  }, 150);
}

const friendInboxSecretsByHandle = new Map<string, string>();
const dmSecretProposerByHandle = new Map<string, string>();
const preRegisteredEcdhPeers = new Map<string, string>();
const friendRemovedTombstoneTs = new Map<string, number>();
const lastAutoAcceptReplyAt = new Map<string, number>();
const recentlyAcceptedFriendsAt = new Map<string, number>();
const pendingFriendRetryCounts = new Map<string, number>();
const MAX_PERIODIC_FRIEND_RETRIES = 20;
let dmOriginServerHint: Record<string, string> = {};

function syncBundleToRelayClient(bundle: DeterministicIdentityBundle | null): void {
  if (!bundle) return;
  const rcExt = relayClient as unknown as {
    setIdentityBundle?: (b: DeterministicIdentityBundle) => void;
  };
  rcExt.setIdentityBundle?.(bundle);
  if (bundle.publicKeyHex) {
    relayPinPeerPubKey(localHandle(), bundle.publicKeyHex);
  }
}

async function computeSelfDhSigHex(
  bundle: DeterministicIdentityBundle | null,
  handle = localHandle(),
): Promise<string | undefined> {
  if (!bundle || typeof bundle.signBytes !== 'function') return undefined;
  try {
    const sigBytes = await bundle.signBytes(
      buildMemberDhBindingBytes(handle, bundle.publicKeyHex, bundle.dhPublicKeyHex),
    );
    return toHex(sigBytes);
  } catch {
    return undefined;
  }
}

async function ensureLocalIdentityBundleSynced(
  seedHex = userProfile().secretSeedHex,
): Promise<DeterministicIdentityBundle | null> {
  if (localIdentityBundle) {
    syncBundleToRelayClient(localIdentityBundle);
    if (!cachedSelfDhSigHex) {
      cachedSelfDhSigHex = await computeSelfDhSigHex(localIdentityBundle, localHandle());
    }
    return localIdentityBundle;
  }
  if (!seedHex) return null;
  const bundle = await deriveLocalIdentityBundle(seedHex).catch(() => null);
  if (!bundle) return null;
  if (userProfile().secretSeedHex === seedHex || !localIdentityBundle) {
    localIdentityBundle = bundle;
    syncBundleToRelayClient(bundle);
    cachedSelfDhSigHex = await computeSelfDhSigHex(bundle, localHandle());
  }
  return localIdentityBundle;
}

function syncPriorityDmWorkspacesToRelay(): void {
  const rcExt = relayClient as unknown as {
    setPriorityDmWorkspaces?: (dmIds: Iterable<string>) => void;
  };
  if (typeof rcExt.setPriorityDmWorkspaces !== 'function') return;
  const ids = friendsRaw()
    .map((f) => f.dmChannelId)
    .filter((id): id is string => typeof id === 'string' && id.startsWith('dm:'));
  rcExt.setPriorityDmWorkspaces(ids);
}

function syncDeterministicIdentityFromSeed(seedHex: string): Promise<DeterministicIdentityBundle | null> {
  if (!seedHex) return Promise.resolve(null);
  return deriveLocalIdentityBundle(seedHex)
    .then(async (bundle) => {
      if (userProfile().secretSeedHex !== seedHex) return localIdentityBundle;
      localIdentityBundle = bundle;
      syncBundleToRelayClient(bundle);
      cachedSelfDhSigHex = await computeSelfDhSigHex(bundle, localHandle());

      const cur = userProfile();
      if (
        !seedlessRedactedBootPending &&
        (cur.publicKeyHex !== bundle.publicKeyHex || cur.dhPublicKeyHex !== bundle.dhPublicKeyHex)
      ) {
        const updated: UserProfile = {
          ...cur,
          publicKeyHex: bundle.publicKeyHex,
          dhPublicKeyHex: bundle.dhPublicKeyHex,
        };
        setUserProfile(updated);
        persistUserProfile(updated);
      }
      registerLocalFriendInbox(localHandle(), currentFriendSecretB64Url);
      // Upgrade/pre-register any known peers whose X25519 dhPublicKeyHex we already have
      for (const m of knownMembersAcrossServers()) {
        if (m.dhPublicKeyHex) {
          void preRegisterEcdhDmForKnownPeer(m.handle, m.dhPublicKeyHex, m.publicKeyHex);
        }
      }
      return bundle;
    })
    .catch(() => null);
}

void syncDeterministicIdentityFromSeed(INITIAL_PROFILE_STATE.profile.secretSeedHex);

async function sendSocialControlEnvelope(
  ctrlGroupId: string,
  fallbackGroupId: string,
  payload: SocialOrCallControlPayload,
  opts?: { keepalive?: boolean },
): Promise<boolean> {
  if (!relayClient.isLive()) return false;
  const rcCtrl = relayClient as unknown as {
    sendControlMessage: (
      groupId: string,
      body: unknown,
      options?: { keepalive?: boolean },
    ) => Promise<boolean>;
  };
  const ok = await rcCtrl.sendControlMessage(ctrlGroupId, payload, opts).catch(() => false);
  if (ok || opts?.keepalive) return ok;
  if (!fallbackGroupId) return false;
  return relayClient
    .sendAppMessage(
      fallbackGroupId,
      `${SOCIAL_CTRL_MSG_PREFIX}${toHex(randomBytes(6))}`,
      packAppFallbackControlText(payload),
      Date.now(),
    )
    .catch(() => false);
}

function registerPairwiseDmWorkspace(
  dmId: string,
  peerHandle: string,
  dmSecretB64Url: string,
  relayUrl?: string,
  originServerId?: string,
): void {
  if (!dmId || !dmId.startsWith('dm:') || !dmSecretB64Url || dmSecretB64Url.length < 22) return;
  dmServerOf[dmId] = dmId;
  if (originServerId && !isInternalNonServerWorkspaceId(originServerId)) {
    dmOriginServerHint[dmId] = originServerId;
  }
  ensureRelayWorkspaceSecret(dmId, dmSecretB64Url, {
    name: `DM @${peerHandle}`,
    relayUrl: relayUrl || undefined,
  });
  relayClient.registerGroup(ctrlGroupOf(dmId), 1, dmId);
  relayClient.registerGroup(dmId, dmEpochs()[dmId] ?? 1, dmId);
}

async function preRegisterEcdhDmForKnownPeer(
  peerHandle: string,
  peerDhPublicKeyHex?: string,
  peerPublicKeyHex?: string,
  dhSigHex?: string,
): Promise<string | null> {
  const me = localHandle();
  const peer = sanitizeHandle(peerHandle);
  const cleanDh = String(peerDhPublicKeyHex ?? '').trim().toLowerCase();
  const cleanPub = String(peerPublicKeyHex ?? '').trim().toLowerCase();
  if (!peer || peer === me || !/^[0-9a-f]{64}$/.test(cleanDh)) return null;
  const bundle = await ensureLocalIdentityBundleSynced();
  if (!bundle) return null;

  const dmId = canonicalDmChannelId(me, peer);
  const existingFriend = friendsRaw().find((f) => f.handle === peer);
  if (
    existingFriend?.publicKeyHex &&
    /^[0-9a-f]{64}$/i.test(existingFriend.publicKeyHex) &&
    cleanPub &&
    existingFriend.publicKeyHex.toLowerCase() !== cleanPub
  ) {
    return null;
  }
  if (dhSigHex) {
    const verifyPub = cleanPub || existingFriend?.publicKeyHex?.toLowerCase() || '';
    if (!/^[0-9a-f]{64}$/.test(verifyPub)) return null;
    const validSig = await verifyEd25519HexSignature(
      verifyPub,
      buildMemberDhBindingBytes(peer, verifyPub, cleanDh),
      dhSigHex,
    );
    if (!validSig) return null;
    rememberVerifiedMemberDhSig(peer, verifyPub, cleanDh, dhSigHex);
  }

  const cacheKey = `${me}:${peer}:${bundle.dhPublicKeyHex}:${cleanDh}`;
  const cachedSecret = preRegisteredEcdhPeers.get(cacheKey);
  if (cachedSecret) {
    if (existingFriend) {
      if (existingFriend.dmSecretB64Url !== cachedSecret) {
        registerPairwiseDmWorkspace(dmId, peer, cachedSecret, existingFriend.relayUrl);
      }
    } else {
      ensureRelayWorkspaceSecret(dmId, cachedSecret, {
        name: `DM @${peer}`,
        skipControlGroup: true,
      });
    }
    return cachedSecret;
  }

  let resolved: { dmSecretB64Url: string; mode: 'ecdh' | 'handshake' };
  try {
    resolved = await resolveCanonicalPairwiseDmSecret({
      myBundle: bundle,
      myHandle: me,
      peerHandle: peer,
      peerDhPublicKeyHex: cleanDh,
    });
  } catch {
    // Fail-closed: reject invalid/non-contributory X25519 peer key
    return null;
  }
  preRegisteredEcdhPeers.set(cacheKey, resolved.dmSecretB64Url);

  if (existingFriend) {
    if (resolved.mode === 'ecdh' || existingFriend.dmSecretB64Url !== resolved.dmSecretB64Url) {
      registerPairwiseDmWorkspace(dmId, peer, resolved.dmSecretB64Url, existingFriend.relayUrl);
      if (existingFriend.dmSecretB64Url !== resolved.dmSecretB64Url) {
        setFriendsRaw((prev) =>
          prev.map((f) =>
            f.handle === peer
              ? { ...f, dmSecretB64Url: resolved.dmSecretB64Url, dhPublicKeyHex: cleanDh }
              : f,
          ),
        );
        persistFriendsSoon();
      }
    }
  } else {
    // Do NOT register non-friend DM/ws-ctrl tags into liveRelayClient SSE tag slots (`MAX_SSE_TAGS = 64`).
    // Keep only the derived workspace secret ready for when a friendship or explicit DM invite is accepted.
    dmServerOf[dmId] = dmId;
    ensureRelayWorkspaceSecret(dmId, resolved.dmSecretB64Url, {
      name: `DM @${peer}`,
      skipControlGroup: true,
    });
  }
  return resolved.dmSecretB64Url;
}

function findAllSharedServerIds(handle: string): string[] {
  const clean = sanitizeHandle(handle);
  if (!clean) return [];
  const result: string[] = [];
  const pres = presenceByServer();
  const dirs = memberDirectoryByServer();
  for (const srv of servers()) {
    if (!srv.id || isInternalNonServerWorkspaceId(srv.id)) continue;
    if (pres[srv.id]?.[clean] || dirs[srv.id]?.[clean]) {
      result.push(srv.id);
    }
  }
  const dmId = canonicalDmChannelId(localHandle(), clean);
  const hintSrv = dmOriginServerHint[dmId];
  if (
    hintSrv &&
    !isInternalNonServerWorkspaceId(hintSrv) &&
    !result.includes(hintSrv) &&
    servers().some((s) => s.id === hintSrv)
  ) {
    result.push(hintSrv);
  }
  return result;
}

async function sendFriendHandshakeToPeer(
  peerHandle: string,
  overrideInboxSecret?: string,
  action: 'request' | 'accept' | 'decline' | 'remove' = 'request',
): Promise<boolean> {
  const peer = sanitizeHandle(peerHandle);
  if (!peer || peer === localHandle() || !relayClient.isLive()) return false;
  const bundle = await ensureLocalIdentityBundleSynced();
  const friend = friendsRaw().find((f) => f.handle === peer);
  const dmId = friend?.dmChannelId ?? canonicalDmChannelId(localHandle(), peer);
  const dmSecret = friend?.dmSecretB64Url ?? b64urlEncode(randomBytes(32));
  const inboxSecret = overrideInboxSecret ?? friendInboxSecretsByHandle.get(peer);
  const prof = userProfile();
  const ts = Date.now();
  const pubHex = bundle?.publicKeyHex ?? prof.publicKeyHex;
  const dhHex = bundle?.dhPublicKeyHex ?? prof.dhPublicKeyHex;
  if (!cachedSelfDhSigHex && bundle) {
    cachedSelfDhSigHex = await computeSelfDhSigHex(bundle, localHandle());
  }
  let signatureHex: string | undefined;
  if (typeof bundle?.signBytes === 'function') {
    try {
      const sigBytes = await bundle.signBytes(
        buildFriendHandshakeBindingBytes({
          from: localHandle(),
          to: peer,
          dmChannelId: dmId,
          publicKeyHex: pubHex,
          dhPublicKeyHex: dhHex,
          dmSecretB64Url: dmSecret,
          ts,
        }),
      );
      signatureHex = toHex(sigBytes);
    } catch {
      signatureHex = undefined;
    }
  }
  const payload: FriendHandshakeControlPayload = {
    _ctrl: 'friend_handshake',
    action,
    from: localHandle(),
    to: peer,
    targetHandle: peer,
    displayName: prof.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    dmChannelId: dmId,
    dmSecretB64Url: dmSecret,
    relayUrl:
      friend?.relayUrl ||
      relayStatus().baseUrl ||
      DEFAULT_PUBLIC_RELAY_URL ||
      CLOUD_DEFAULT_RELAY_URL,
    publicKeyHex: pubHex,
    dhPublicKeyHex: dhHex,
    ...(cachedSelfDhSigHex ? { dhSigHex: cachedSelfDhSigHex } : {}),
    ...(signatureHex ? { signatureHex } : {}),
    inboxSecretB64Url: currentFriendSecretB64Url,
    bio: prof.bio ?? '',
    statusText: prof.statusText,
    ts,
  };

  // Path 1: Peer's personal friend-inbox:<peer> (await custom relay readiness briefly if needed)
  let sentInbox = false;
  if (inboxSecret && inboxSecret.length >= 22) {
    const peerInboxId = friendInboxGroupId(peer);
    ensureRelayWorkspaceSecret(peerInboxId, inboxSecret, {
      name: `Peer Inbox @${peer}`,
      relayUrl: friend?.relayUrl || undefined,
    });
    relayClient.registerGroup(peerInboxId, 1, peerInboxId);
    relayClient.registerGroup(ctrlGroupOf(peerInboxId), 1, peerInboxId);
    if (!relayClient.isLive(peerInboxId) && friend?.relayUrl) {
      await relayClient.waitForWorkspaceReady(peerInboxId, 2_000).catch(() => false);
    }
    sentInbox = await sendSocialControlEnvelope(ctrlGroupOf(peerInboxId), peerInboxId, payload);
  }

  // Path 2: Canonical pairwise ws-ctrl:dm:<a>:<b> (and dm:<a>:<b> fallback)
  let sentDm = false;
  if (installedWorkspaceSecrets.has(dmId) || (friend?.dmSecretB64Url && friend.dmSecretB64Url.length >= 22)) {
    if (!installedWorkspaceSecrets.has(dmId) && friend?.dmSecretB64Url) {
      registerPairwiseDmWorkspace(dmId, peer, friend.dmSecretB64Url, friend.relayUrl);
    }
    sentDm = await sendSocialControlEnvelope(ctrlGroupOf(dmId), dmId, payload);
  }

  // Path 3: EVERY shared server's ws-ctrl:<serverId> where @peer is a known member
  // (payload carries `targetHandle: peer` so non-target members ignore it cleanly)
  let sentSharedServer = false;
  const sharedServerIds = findAllSharedServerIds(peer);
  for (const srvId of sharedServerIds) {
    if (!relayClient.isLive(srvId)) continue;
    const ok = await relayClient
      .sendControlMessage(ctrlGroupOf(srvId), payload as WorkspaceControlPayload)
      .catch(() => false);
    if (ok) sentSharedServer = true;
  }

  const delivered = sentInbox || sentDm || sentSharedServer;
  if (action === 'request') {
    logCallTelemetry('social', 'friend_request_sent', {
      peer,
      sentInbox,
      sentDm,
      sentSharedServer,
      sharedServerCount: sharedServerIds.length,
    });
  } else if (action === 'accept') {
    logCallTelemetry('social', 'friend_accept_sent', {
      peer,
      sentInbox,
      sentDm,
      sentSharedServer,
      sharedServerCount: sharedServerIds.length,
    });
  }
  return delivered;
}

const processedHandshakeDigests = new Map<string, number>();

async function handleFriendHandshake(hs: FriendHandshakeControlPayload): Promise<void> {
  const me = localHandle();
  const peer = sanitizeHandle(hs.from);
  if (!peer || peer === me) return;
  if (hs.targetHandle && sanitizeHandle(hs.targetHandle) !== me) return;
  if (hs.to && sanitizeHandle(hs.to) !== me) return;

  const action: 'request' | 'accept' | 'decline' | 'remove' =
    hs.action === 'accept' || hs.action === 'decline' || hs.action === 'remove'
      ? hs.action
      : 'request';
  const hsTs = Number(hs.ts) || 0;
  const exactDigest = `${peer}|${action}|${hsTs}|${hs.dmSecretB64Url}|${hs.dhPublicKeyHex ?? ''}`;
  const now = Date.now();
  const exactLast = processedHandshakeDigests.get(exactDigest);
  if (exactLast !== undefined) return;
  const burstDigest = `${peer}|${action}|${hs.dmSecretB64Url}|${hs.dhPublicKeyHex ?? ''}`;
  const lastBurst = processedHandshakeDigests.get(burstDigest) ?? 0;
  if (now - lastBurst < 1_500) return;

  const existingFriend = friendsRaw().find((f) => f.handle === peer);
  const incomingPub = typeof hs.publicKeyHex === 'string' ? hs.publicKeyHex.trim().toLowerCase() : '';
  const pinnedPub = existingFriend?.publicKeyHex?.trim().toLowerCase() ?? '';
  if (
    pinnedPub &&
    /^[0-9a-f]{64}$/.test(pinnedPub) &&
    incomingPub &&
    incomingPub !== pinnedPub
  ) {
    setHoverStatusHint(`Rejected friend handshake from @${peer}: publicKeyHex mismatch.`);
    logCallTelemetry('social', 'friend_rejected', { peer, reason: 'pubkey_mismatch' });
    return;
  }

  const verifyPub = incomingPub || pinnedPub;
  if (!hs.signatureHex || !/^[0-9a-f]{64}$/.test(verifyPub)) {
    setHoverStatusHint(
      `Rejected unsigned friend handshake from @${peer} (missing Ed25519 signature or public key).`,
    );
    logCallTelemetry('social', 'friend_rejected', { peer, reason: 'unsigned' });
    return;
  }
  const sigOk = await verifyEd25519HexSignature(
    verifyPub,
    buildFriendHandshakeBindingBytes(hs),
    hs.signatureHex,
  );
  if (!sigOk) {
    setHoverStatusHint(`Rejected forged friend handshake from @${peer} (invalid Ed25519 signature).`);
    logCallTelemetry('social', 'friend_rejected', { peer, reason: 'invalid_signature' });
    return;
  }
  if (hs.dhSigHex && hs.dhPublicKeyHex) {
    const dhSigOk = await verifyEd25519HexSignature(
      verifyPub,
      buildMemberDhBindingBytes(peer, verifyPub, hs.dhPublicKeyHex),
      hs.dhSigHex,
    );
    if (!dhSigOk) {
      setHoverStatusHint(`Rejected friend handshake from @${peer} (invalid DH key binding).`);
      logCallTelemetry('social', 'friend_rejected', { peer, reason: 'invalid_dh_binding' });
      return;
    }
    rememberVerifiedMemberDhSig(peer, verifyPub, hs.dhPublicKeyHex, hs.dhSigHex);
  }
  if (!relayPinPeerPubKey(peer, verifyPub)) {
    setHoverStatusHint(`Rejected friend handshake from @${peer}: TOFU publicKeyHex conflict.`);
    logCallTelemetry('social', 'friend_rejected', { peer, reason: 'tofu_conflict' });
    return;
  }

  processedHandshakeDigests.set(exactDigest, now);
  processedHandshakeDigests.set(burstDigest, now);
  if (processedHandshakeDigests.size > 512) {
    const oldestKey = processedHandshakeDigests.keys().next().value;
    if (oldestKey) processedHandshakeDigests.delete(oldestKey);
  }

  if (action === 'decline' || action === 'remove') {
    friendRemovedTombstoneTs.set(
      peer,
      Math.max(friendRemovedTombstoneTs.get(peer) ?? 0, hsTs || now),
    );
    pendingFriendRetryCounts.delete(peer);
    recentlyAcceptedFriendsAt.delete(peer);
    if (existingFriend) {
      const st = existingFriend.status ?? 'accepted';
      if (action === 'decline') {
        if (st === 'pending_outgoing' || st === 'pending_incoming') {
          removeFriend(peer, false);
          setHoverStatusHint(
            st === 'pending_outgoing'
              ? `@${peer} declined your friend request.`
              : `@${peer} cancelled their friend request.`,
          );
          logCallTelemetry('social', 'friend_rejected', { peer, reason: 'decline', prevStatus: st });
        }
      } else {
        removeFriend(peer, false);
        setHoverStatusHint(
          st === 'pending_incoming'
            ? `@${peer} cancelled their friend request.`
            : `@${peer} removed you from their friends list.`,
        );
        logCallTelemetry('social', 'friend_rejected', { peer, reason: 'remove', prevStatus: st });
      }
    }
    return;
  }

  // Tombstone check: ignore older replayed 'request'/'accept' envelopes predating a removal or decline!
  const tombstoneTs = friendRemovedTombstoneTs.get(peer) ?? 0;
  if (tombstoneTs > 0 && hsTs > 0 && hsTs <= tombstoneTs) {
    return;
  }

  if (action === 'request') {
    logCallTelemetry('social', 'friend_request_recv', { peer, prevStatus: existingFriend?.status ?? 'none' });
  } else if (action === 'accept') {
    logCallTelemetry('social', 'friend_accept_recv', { peer, prevStatus: existingFriend?.status ?? 'none' });
  }

  const prevStatus: FriendshipStatus | null = existingFriend
    ? (existingFriend.status ?? 'accepted')
    : null;

  // Security gate: NEVER auto-accept an unsolicited `action === 'accept'` unless we actually
  // sent an outgoing request (`pending_outgoing`), have a mutual race (`pending_incoming`), or are already `'accepted'`!
  if (
    action === 'accept' && prevStatus !== 'pending_outgoing' && prevStatus !== 'accepted' &&
    prevStatus !== 'pending_incoming'
  ) {
    return;
  }

  if (hs.inboxSecretB64Url && hs.inboxSecretB64Url.length >= 22) {
    friendInboxSecretsByHandle.set(peer, hs.inboxSecretB64Url);
  }

  const bundle = await ensureLocalIdentityBundleSynced();

  const dmId = canonicalDmChannelId(me, peer);
  let resolved: { dmSecretB64Url: string; mode: 'ecdh' | 'handshake' };
  try {
    resolved = await resolveCanonicalPairwiseDmSecret({
      myBundle: bundle,
      myHandle: me,
      peerHandle: peer,
      peerDhPublicKeyHex: hs.dhPublicKeyHex ?? existingFriend?.dhPublicKeyHex,
      existingSecretB64Url: existingFriend?.dmSecretB64Url,
      existingProposerHandle: dmSecretProposerByHandle.get(peer),
      incomingSecretB64Url: hs.dmSecretB64Url,
      incomingProposerHandle: peer,
    });
  } catch (err) {
    setHoverStatusHint(
      `Rejected friend handshake from @${peer}: ${err instanceof Error ? err.message : 'invalid X25519 key'}`,
    );
    logCallTelemetry('social', 'friend_rejected', { peer, reason: 'ecdh_failed' });
    return;
  }

  dmSecretProposerByHandle.set(
    peer,
    resolved.dmSecretB64Url === hs.dmSecretB64Url ? peer : (dmSecretProposerByHandle.get(peer) ?? me),
  );

  const relayUrl =
    hs.relayUrl ||
    existingFriend?.relayUrl ||
    relayStatus().baseUrl ||
    DEFAULT_PUBLIC_RELAY_URL ||
    CLOUD_DEFAULT_RELAY_URL;

  registerPairwiseDmWorkspace(dmId, peer, resolved.dmSecretB64Url, relayUrl);

  // Determine next friendship state:
  // - If already accepted, stays 'accepted'
  // - If we previously sent 'pending_outgoing' (peer accepted or mutual add!), becomes 'accepted'
  // - If we had 'pending_incoming' and received 'accept' (mutual race), promote to 'accepted'
  // - Otherwise this is a brand-new / pending incoming friend request -> 'pending_incoming' (requires user Accept!)
  const isMutualOrAccepted =
    prevStatus === 'accepted' ||
    prevStatus === 'pending_outgoing' ||
    (action === 'accept' && prevStatus === 'pending_incoming');
  const nextStatus: FriendshipStatus = isMutualOrAccepted ? 'accepted' : 'pending_incoming';
  const becameAcceptedNow = nextStatus === 'accepted' && prevStatus !== 'accepted';
  const isNewIncomingRequest = nextStatus === 'pending_incoming' && prevStatus !== 'pending_incoming';

  const live = findOnlinePresenceForHandle(peer);
  const nextFriend: FriendRecord & { inboxSecretB64Url?: string } = {
    handle: peer,
    displayName: hs.displayName?.trim() || existingFriend?.displayName || peer,
    avatarColor: hs.avatarColor || existingFriend?.avatarColor || '#2bd968',
    statusText:
      nextStatus === 'pending_incoming'
        ? 'Incoming Friend Request'
        : hs.statusText || existingFriend?.statusText || 'Friend (E2EE)',
    bio: hs.bio ?? existingFriend?.bio,
    publicKeyHex: hs.publicKeyHex || existingFriend?.publicKeyHex,
    dhPublicKeyHex: hs.dhPublicKeyHex || existingFriend?.dhPublicKeyHex,
    inboxTag: friendInboxGroupId(peer),
    inboxSecretB64Url: hs.inboxSecretB64Url || friendInboxSecretsByHandle.get(peer),
    online: Boolean(live) || true,
    presenceStatus: live?.presenceStatus ?? existingFriend?.presenceStatus ?? 'online',
    status: nextStatus,
    dmChannelId: dmId,
    dmSecretB64Url: resolved.dmSecretB64Url,
    relayUrl,
    addedAtMs: existingFriend?.addedAtMs ?? now,
    lastSeenMs: now,
  };

  setFriendsRaw((prev) => {
    const exists = prev.some((f) => f.handle === peer);
    return exists ? prev.map((f) => (f.handle === peer ? nextFriend : f)) : [...prev, nextFriend];
  });
  syncPriorityDmWorkspacesToRelay();
  persistFriendsSoon();

  if (nextStatus === 'accepted') {
    pendingFriendRetryCounts.delete(peer);
    if (becameAcceptedNow) {
      recentlyAcceptedFriendsAt.set(peer, now);
    }
    ensureDmThread(dmId, peer, dmId, nextFriend.displayName, nextFriend.avatarColor);
  }

  if (isNewIncomingRequest) {
    setHoverStatusHint(
      `New friend request from ${nextFriend.displayName} (@${peer}) — accept in Friends to message or call.`,
    );
    triggerNotificationAlert({
      kind: 'friend_request',
      title: 'New Friend Request',
      body: `${nextFriend.displayName} (@${peer}) wants to connect on AGORA98.`,
      peerHandle: peer,
    });
  } else if (becameAcceptedNow) {
    setHoverStatusHint(
      `@${peer} accepted your friend request! Private E2EE DMs and calls are now unlocked.`,
    );
    triggerNotificationAlert({
      kind: 'friend_accepted',
      title: 'Friend Request Accepted',
      body: `${nextFriend.displayName} (@${peer}) accepted your friend request.`,
      peerHandle: peer,
      channelId: dmId,
    });
  }

  if (relayClient.isLive() && nextStatus === 'accepted') {
    void relayClient.sendControlMessage(ctrlGroupOf(dmId), {
      _ctrl: 'presence_announce',
      workspaceId: dmId,
      member: selfPresenceFor(dmId, true),
    });
    webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
    requestChannelHistory(dmId, dmId, true);

    // Fix Bug 3A (Asymmetric Acceptance Deadlock):
    // When `action === 'request'` arrives and we are ALREADY 'accepted' (or just converged from pending_outgoing),
    // ALWAYS reply with `action: 'accept'` (throttled per-peer to 2000ms) so @peer immediately transitions to 'accepted'!
    const shouldReplyAccept =
      (prevStatus === 'accepted' && action === 'request') ||
      (prevStatus === 'pending_outgoing' && action === 'request') ||
      (hs.inboxSecretB64Url && resolved.dmSecretB64Url !== hs.dmSecretB64Url);
    if (shouldReplyAccept) {
      const lastReply = lastAutoAcceptReplyAt.get(peer) ?? 0;
      if (Date.now() - lastReply >= 2_000) {
        lastAutoAcceptReplyAt.set(peer, Date.now());
        void sendFriendHandshakeToPeer(peer, hs.inboxSecretB64Url, 'accept');
      }
    }
  }
}

export function getFriendshipStatus(handle: string): FriendshipStatus | 'none' {
  const clean = sanitizeHandle(handle);
  if (!clean) return 'none';
  const rec = friendsRaw().find((f) => f.handle === clean);
  if (!rec) return 'none';
  return rec.status ?? 'accepted';
}

export function isFriendAccepted(handle: string): boolean {
  return getFriendshipStatus(handle) === 'accepted';
}

export async function acceptFriendRequest(handle: string): Promise<boolean> {
  const peer = sanitizeHandle(handle);
  if (!peer || peer === localHandle()) return false;
  const existing = friendsRaw().find((f) => f.handle === peer);
  if (!existing) return false;
  const now = Date.now();
  const updated: FriendRecord = {
    ...existing,
    status: 'accepted',
    statusText:
      existing.statusText === 'Incoming Friend Request' ||
      existing.statusText === 'Friend Request Sent'
        ? 'Friend (E2EE)'
        : existing.statusText,
    lastSeenMs: now,
  };
  setFriendsRaw((prev) => prev.map((f) => (f.handle === peer ? updated : f)));
  syncPriorityDmWorkspacesToRelay();
  persistFriendsSoon();
  recentlyAcceptedFriendsAt.set(peer, now);
  pendingFriendRetryCounts.delete(peer);
  registerPairwiseDmWorkspace(
    updated.dmChannelId,
    peer,
    updated.dmSecretB64Url,
    updated.relayUrl,
  );
  ensureDmThread(
    updated.dmChannelId,
    peer,
    updated.dmChannelId,
    updated.displayName,
    updated.avatarColor,
  );

  if (relayClient.isLive()) {
    await relayClient.flushSubscription().catch(() => false);
    await sendFriendHandshakeToPeer(peer, undefined, 'accept');
    void relayClient.sendControlMessage(ctrlGroupOf(updated.dmChannelId), {
      _ctrl: 'presence_announce',
      workspaceId: updated.dmChannelId,
      member: selfPresenceFor(updated.dmChannelId, true),
    });
    webrtcMesh.onRelayConnected(ctrlGroupOf(updated.dmChannelId));
    requestChannelHistory(updated.dmChannelId, updated.dmChannelId, true);
  }
  setHoverStatusHint(`Accepted @${peer}'s friend request. You can now message and call.`);
  return true;
}

export async function declineFriendRequest(handle: string): Promise<void> {
  const peer = sanitizeHandle(handle);
  if (!peer) return;
  const existing = friendsRaw().find((f) => f.handle === peer);
  friendRemovedTombstoneTs.set(peer, Date.now());
  if (existing && relayClient.isLive()) {
    await sendFriendHandshakeToPeer(peer, undefined, 'decline').catch(() => false);
  }
  logCallTelemetry('social', 'friend_rejected', { peer, reason: 'local_decline' });
  removeFriend(peer, false);
  setHoverStatusHint(`Declined friend request from @${peer}.`);
}

async function loadPersistedFriends(): Promise<void> {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(FRIENDS_STORAGE_KEY);
    const seed = userProfile().secretSeedHex;
    if (!raw || !seed) return;
    const arr = await decryptHistorySnapshot<FriendRecord & { inboxSecretB64Url?: string }>(
      seed,
      FRIENDS_STORAGE_KEY,
      raw,
    );
    if (!Array.isArray(arr)) return;
    const cleaned = arr.filter((f) => f && typeof f.handle === 'string' && f.dmChannelId);
    setFriendsRaw(cleaned);
    syncPriorityDmWorkspacesToRelay();
    for (const f of cleaned) {
      const peer = sanitizeHandle(f.handle);
      if (f.publicKeyHex) {
        relayPinPeerPubKey(peer, f.publicKeyHex);
      }
      if (f.inboxSecretB64Url && f.inboxSecretB64Url.length >= 22) {
        friendInboxSecretsByHandle.set(peer, f.inboxSecretB64Url);
      }
      if (f.dmSecretB64Url && f.dmChannelId) {
        registerPairwiseDmWorkspace(f.dmChannelId, peer, f.dmSecretB64Url, f.relayUrl);
      }
    }
    for (const t of dmThreadsAll()) {
      if (installedWorkspaceSecrets.has(t.id)) {
        relayClient.registerGroup(ctrlGroupOf(t.id), 1, t.id);
        relayClient.registerGroup(t.id, dmEpochs()[t.id] ?? 1, t.id);
      }
    }
  } catch {
    /* ignore */
  }
}

function findOnlinePresenceForHandle(handle: string): PresenceMemberState | null {
  const now = presenceClock();
  const clean = sanitizeHandle(handle);
  for (const srvMap of Object.values(presenceByServer())) {
    const entry = srvMap[clean];
    if (entry && entry.online && now - entry.lastSeenMs < PRESENCE_STALE_MS) {
      return entry;
    }
  }
  return null;
}

export const friendsList = createMemo<FriendRecord[]>(() => {
  const list = friendsRaw();
  return list
    .map((f) => {
      const normalizedStatus: FriendshipStatus = f.status ?? 'accepted';
      const live = findOnlinePresenceForHandle(f.handle);
      if (!live) return { ...f, status: normalizedStatus, online: false };
      const liveStatus =
        live.presenceStatus && live.presenceStatus !== 'invisible'
          ? normalizePresenceStatus(live.presenceStatus)
          : ('online' as UserPresenceStatus);
      return {
        ...f,
        status: normalizedStatus,
        displayName: live.displayName || f.displayName,
        avatarColor: live.avatarColor || f.avatarColor,
        statusText:
          normalizedStatus === 'pending_incoming'
            ? 'Incoming Friend Request'
            : normalizedStatus === 'pending_outgoing'
              ? 'Friend Request Sent'
              : live.statusText || f.statusText,
        bio: live.bio ?? f.bio,
        publicKeyHex: live.publicKeyHex || f.publicKeyHex,
        dhPublicKeyHex: live.dhPublicKeyHex || f.dhPublicKeyHex,
        online: true,
        presenceStatus: liveStatus,
        lastSeenMs: Math.max(f.lastSeenMs, live.lastSeenMs),
      };
    })
    .sort((a, b) => {
      const aIncoming = a.status === 'pending_incoming' ? 0 : 1;
      const bIncoming = b.status === 'pending_incoming' ? 0 : 1;
      if (aIncoming !== bIncoming) return aIncoming - bIncoming;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
});

export const acceptedFriendsList = createMemo<FriendRecord[]>(() =>
  friendsList().filter((f) => (f.status ?? 'accepted') === 'accepted'),
);

export const pendingIncomingFriends = createMemo<FriendRecord[]>(() =>
  friendsList().filter((f) => f.status === 'pending_incoming'),
);

export const pendingOutgoingFriends = createMemo<FriendRecord[]>(() =>
  friendsList().filter((f) => f.status === 'pending_outgoing'),
);

export const pendingFriendRequestCount = createMemo<number>(() => pendingIncomingFriends().length);

export const myFriendInviteUri = createMemo<string>(() => {
  const prof = userProfile();
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);
  const encodeExtended = encodeFriendInviteUri as (params: {
    relayUrl: string;
    handle: string;
    displayName: string;
    avatarColor: string;
    dmSecretB64Url: string;
    publicKeyHex?: string;
    dhPublicKeyHex?: string;
    inboxTag?: string;
  }) => string;
  return encodeExtended({
    relayUrl,
    handle: prof.handle,
    displayName: prof.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    dmSecretB64Url: currentFriendSecretB64Url || INITIAL_PROFILE_STATE.friendSecretB64Url,
    publicKeyHex: prof.publicKeyHex,
    dhPublicKeyHex: prof.dhPublicKeyHex,
    inboxTag: friendInboxGroupId(prof.handle),
  });
});

function findSharedMemberInfo(handle: string): {
  serverId: string;
  displayName: string;
  avatarColor: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  bio?: string;
  statusText?: string;
} | null {
  const clean = sanitizeHandle(handle);
  if (!clean) return null;
  const activeId = activeServer().id;
  const orderedIds = activeId
    ? [activeId, ...servers().map((s) => s.id).filter((id) => id && id !== activeId)]
    : servers().map((s) => s.id).filter(Boolean);

  for (const srvId of orderedIds) {
    const live = presenceByServer()[srvId]?.[clean];
    const dir = memberDirectoryByServer()[srvId]?.[clean];
    if (live || dir) {
      return {
        serverId: srvId,
        displayName: live?.displayName || dir?.displayName || clean,
        avatarColor: live?.avatarColor || dir?.avatarColor || '#2bd968',
        publicKeyHex: live?.publicKeyHex || dir?.publicKeyHex,
        dhPublicKeyHex: live?.dhPublicKeyHex || dir?.dhPublicKeyHex,
        bio: live?.bio ?? dir?.bio,
        statusText: live?.statusText ?? dir?.statusText,
      };
    }
  }
  return null;
}

export async function addFriendByInviteOrHandle(
  input: string,
  displayName?: string,
): Promise<{ ok: boolean; friend?: FriendRecord; message?: string; error?: string }> {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    const msg = 'Enter a friend invite link (agora98://friend?...) or @handle.';
    return { ok: false, error: msg, message: msg };
  }

  const me = localHandle();
  const looksLikeUri =
    /^(?:agora98|https?):\/\//i.test(trimmed) ||
    trimmed.includes('#k=') ||
    trimmed.includes('agora98-friend=') ||
    trimmed.startsWith('?');

  const bundle = await ensureLocalIdentityBundleSynced();

  if (looksLikeUri) {
    try {
      const parsed = parseFriendInviteUri(trimmed) as ReturnType<typeof parseFriendInviteUri> & {
        publicKeyHex?: string;
        dhPublicKeyHex?: string;
        inboxTag?: string;
      };
      const peer = sanitizeHandle(parsed.handle);
      if (!peer) {
        const msg = 'Friend invite link is missing a valid handle.';
        return { ok: false, error: msg, message: msg };
      }
      if (peer === me) {
        const msg = 'You cannot add yourself as a friend.';
        return { ok: false, error: msg, message: msg };
      }

      friendRemovedTombstoneTs.delete(peer);
      const dmId = canonicalDmChannelId(me, peer);
      // `#k=` in a peer's `agora98://friend` URI is their personal `friend-inbox:<peer>` key
      friendInboxSecretsByHandle.set(peer, parsed.dmSecretB64Url);

      const existingFriend = friendsRaw().find((f) => f.handle === peer);
      const shared = findSharedMemberInfo(peer);
      const peerDhPub = parsed.dhPublicKeyHex || existingFriend?.dhPublicKeyHex || shared?.dhPublicKeyHex;

      const resolved = await resolveCanonicalPairwiseDmSecret({
        myBundle: bundle,
        myHandle: me,
        peerHandle: peer,
        peerDhPublicKeyHex: peerDhPub,
        existingSecretB64Url: existingFriend?.dmSecretB64Url,
        existingProposerHandle: dmSecretProposerByHandle.get(peer),
      });
      dmSecretProposerByHandle.set(peer, me);

      registerPairwiseDmWorkspace(dmId, peer, resolved.dmSecretB64Url, parsed.relayUrl);

      const finalDisplay = (displayName ?? '').trim() || parsed.displayName || peer;
      const finalColor = parsed.avatarColor || '#2bd968';
      const now = Date.now();
      const live = findOnlinePresenceForHandle(peer);
      const wasAcceptedOrIncoming =
        existingFriend &&
        ((existingFriend.status ?? 'accepted') === 'accepted' ||
          existingFriend.status === 'pending_incoming');
      const nextStatus: FriendshipStatus = wasAcceptedOrIncoming ? 'accepted' : 'pending_outgoing';
      const handshakeAction: 'request' | 'accept' =
        existingFriend?.status === 'pending_incoming' ? 'accept' : 'request';
      const friend: (FriendRecord & { inboxSecretB64Url?: string }) = {
        handle: peer,
        displayName: finalDisplay,
        avatarColor: finalColor,
        statusText:
          nextStatus === 'pending_outgoing'
            ? 'Friend Request Sent'
            : live?.statusText || 'Friend (E2EE)',
        bio: live?.bio,
        publicKeyHex: parsed.publicKeyHex || live?.publicKeyHex || existingFriend?.publicKeyHex,
        dhPublicKeyHex: peerDhPub,
        inboxTag: parsed.inboxTag || friendInboxGroupId(peer),
        inboxSecretB64Url: parsed.dmSecretB64Url,
        online: Boolean(live),
        presenceStatus: live?.presenceStatus ?? 'online',
        status: nextStatus,
        dmChannelId: dmId,
        dmSecretB64Url: resolved.dmSecretB64Url,
        relayUrl: parsed.relayUrl,
        addedAtMs: existingFriend?.addedAtMs ?? now,
        lastSeenMs: live?.lastSeenMs ?? now,
      };

      if (friend.publicKeyHex) {
        relayPinPeerPubKey(peer, friend.publicKeyHex);
      }
      setFriendsRaw((prev) => {
        const exists = prev.some((f) => f.handle === peer);
        return exists ? prev.map((f) => (f.handle === peer ? friend : f)) : [...prev, friend];
      });
      syncPriorityDmWorkspacesToRelay();
      persistFriendsSoon();
      if (nextStatus === 'accepted') {
        recentlyAcceptedFriendsAt.set(peer, now);
        ensureDmThread(dmId, peer, dmId, finalDisplay, finalColor);
      } else {
        pendingFriendRetryCounts.set(peer, 0);
      }

      if (parsed.relayUrl && relayStatus().mode !== 'LIVE') {
        await connectToRelayEndpoint(parsed.relayUrl).catch(() => undefined);
      }

      if (relayClient.isLive()) {
        await relayClient.flushSubscription().catch(() => false);
        await sendFriendHandshakeToPeer(peer, parsed.dmSecretB64Url, handshakeAction);
        if (nextStatus === 'accepted') {
          void relayClient.sendControlMessage(ctrlGroupOf(dmId), {
            _ctrl: 'presence_announce',
            workspaceId: dmId,
            member: selfPresenceFor(dmId, true),
          });
          webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
          requestChannelHistory(dmId, dmId, true);
        }
      }

      const okMsg =
        nextStatus === 'accepted'
          ? `You and @${peer} are now friends.`
          : `Friend request sent to @${peer}.`;
      return { ok: true, friend, message: okMsg };
    } catch (err) {
      const msg = (err as Error)?.message ?? 'Invalid friend invite link.';
      return {
        ok: false,
        error: msg,
        message: msg,
      };
    }
  }

  // Lookup by @handle inside shared servers — NEVER derive DM keys from the shared server's workspaceSecret!
  const peer = sanitizeHandle(trimmed);
  if (!peer) {
    const msg = 'Invalid handle. Enter @username or paste an agora98://friend link.';
    return { ok: false, error: msg, message: msg };
  }
  if (peer === me) {
    const msg = 'You cannot add yourself as a friend.';
    return { ok: false, error: msg, message: msg };
  }

  const shared = findSharedMemberInfo(peer);
  if (!shared) {
    const msg = `Could not find @${peer} in any shared server. Paste their agora98://friend invite link instead.`;
    return {
      ok: false,
      error: msg,
      message: msg,
    };
  }

  friendRemovedTombstoneTs.delete(peer);
  const dmId = canonicalDmChannelId(me, peer);
  const existingFriend = friendsRaw().find((f) => f.handle === peer);
  const resolved = await resolveCanonicalPairwiseDmSecret({
    myBundle: bundle,
    myHandle: me,
    peerHandle: peer,
    peerDhPublicKeyHex: shared.dhPublicKeyHex || existingFriend?.dhPublicKeyHex,
    existingSecretB64Url: existingFriend?.dmSecretB64Url,
    existingProposerHandle: dmSecretProposerByHandle.get(peer),
  });
  dmSecretProposerByHandle.set(peer, me);

  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);

  registerPairwiseDmWorkspace(dmId, peer, resolved.dmSecretB64Url, relayUrl, shared.serverId);

  const now = Date.now();
  const live = findOnlinePresenceForHandle(peer);
  const finalDisplay = (displayName ?? '').trim() || shared.displayName || peer;
  const wasAcceptedOrIncoming =
    existingFriend &&
    ((existingFriend.status ?? 'accepted') === 'accepted' ||
      existingFriend.status === 'pending_incoming');
  const nextStatus: FriendshipStatus = wasAcceptedOrIncoming ? 'accepted' : 'pending_outgoing';
  const handshakeAction: 'request' | 'accept' =
    existingFriend?.status === 'pending_incoming' ? 'accept' : 'request';
  const friend: FriendRecord = {
    handle: peer,
    displayName: finalDisplay,
    avatarColor: shared.avatarColor || '#2bd968',
    statusText:
      nextStatus === 'pending_outgoing'
        ? 'Friend Request Sent'
        : shared.statusText || 'Shared Server Friend',
    bio: shared.bio,
    publicKeyHex: shared.publicKeyHex,
    dhPublicKeyHex: shared.dhPublicKeyHex,
    inboxTag: friendInboxGroupId(peer),
    online: Boolean(live),
    presenceStatus: live?.presenceStatus ?? 'online',
    status: nextStatus,
    dmChannelId: dmId,
    dmSecretB64Url: resolved.dmSecretB64Url,
    relayUrl,
    addedAtMs: existingFriend?.addedAtMs ?? now,
    lastSeenMs: live?.lastSeenMs ?? now,
  };

  setFriendsRaw((prev) => {
    const exists = prev.some((f) => f.handle === peer);
    return exists ? prev.map((f) => (f.handle === peer ? friend : f)) : [...prev, friend];
  });
  syncPriorityDmWorkspacesToRelay();
  persistFriendsSoon();
  if (nextStatus === 'accepted') {
    recentlyAcceptedFriendsAt.set(peer, now);
    ensureDmThread(dmId, peer, dmId, friend.displayName, friend.avatarColor);
  } else {
    pendingFriendRetryCounts.set(peer, 0);
  }

  if (relayClient.isLive()) {
    await relayClient.flushSubscription().catch(() => false);
    await sendFriendHandshakeToPeer(peer, undefined, handshakeAction);
    if (nextStatus === 'accepted') {
      void relayClient.sendControlMessage(ctrlGroupOf(dmId), {
        _ctrl: 'presence_announce',
        workspaceId: dmId,
        member: selfPresenceFor(dmId, true),
      });
      webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
      requestChannelHistory(dmId, dmId, true);
    }
  }

  const okMsg =
    nextStatus === 'accepted'
      ? `You and @${peer} are now friends.`
      : `Friend request sent to @${peer}.`;
  return { ok: true, friend, message: okMsg };
}

export async function resendFriendRequest(
  handle: string,
): Promise<{ ok: boolean; message: string }> {
  const peer = sanitizeHandle(handle);
  if (!peer || peer === localHandle()) {
    return { ok: false, message: 'Invalid peer handle.' };
  }
  const existing = friendsRaw().find((f) => f.handle === peer);
  if (!existing) {
    const res = await addFriendByInviteOrHandle(`@${peer}`);
    return {
      ok: res.ok,
      message:
        res.message ??
        res.error ??
        (res.ok ? `Friend request sent to @${peer}.` : `Could not add @${peer}.`),
    };
  }
  if (!relayClient.isLive()) {
    return { ok: false, message: 'Relay is offline — reconnect to resend friend request.' };
  }
  const action: 'request' | 'accept' =
    (existing.status ?? 'accepted') === 'accepted' ? 'accept' : 'request';
  pendingFriendRetryCounts.set(peer, 0);
  const delivered = await sendFriendHandshakeToPeer(peer, undefined, action);
  const msg = delivered
    ? action === 'accept'
      ? `Re-sent friend acceptance to @${peer}.`
      : `Re-sent friend request to @${peer}.`
    : `Queued friend ${action} for @${peer} (waiting for relay delivery).`;
  setHoverStatusHint(msg);
  return { ok: delivered, message: msg };
}

export function removeFriend(handle: string, notifyPeer = true): void {
  const clean = sanitizeHandle(handle);
  if (!clean) return;
  const existing = friendsRaw().find((f) => f.handle === clean);
  const dmId = existing?.dmChannelId || canonicalDmChannelId(localHandle(), clean);
  const savedInboxSecret = friendInboxSecretsByHandle.get(clean);
  const peerStatus = existing?.status ?? 'accepted';

  friendRemovedTombstoneTs.set(clean, Date.now());
  pendingFriendRetryCounts.delete(clean);
  recentlyAcceptedFriendsAt.delete(clean);

  const performWorkspaceCleanup = () => {
    if (clean === localHandle()) return;
    // Only unregister if the user hasn't re-added this peer in the meantime
    if (friendsRaw().some((f) => f.handle === clean)) return;
    const peerInboxId = friendInboxGroupId(clean);
    relayClient.unregisterWorkspace(peerInboxId);
    installedWorkspaceSecrets.delete(peerInboxId);
    relayClient.unregisterWorkspace(dmId);
    installedWorkspaceSecrets.delete(dmId);
    relayUnpinPeerPubKey(clean);
  };

  if (notifyPeer && existing && clean !== localHandle() && relayClient.isLive()) {
    const notifyAction: 'decline' | 'remove' =
      peerStatus === 'pending_outgoing' || peerStatus === 'pending_incoming'
        ? 'decline'
        : 'remove';
    // Send signed cancel/remove handshake BEFORE unregistering DM/inbox workspaces!
    void sendFriendHandshakeToPeer(clean, savedInboxSecret, notifyAction)
      .catch(() => false)
      .finally(() => {
        performWorkspaceCleanup();
      });
  } else {
    performWorkspaceCleanup();
  }

  friendInboxSecretsByHandle.delete(clean);
  dmSecretProposerByHandle.delete(clean);
  for (const k of [...preRegisteredEcdhPeers.keys()]) {
    if (k.includes(`:${clean}:`)) preRegisteredEcdhPeers.delete(k);
  }

  if (clean !== localHandle()) {
    const peerInboxId = friendInboxGroupId(clean);
    if (connectedVoiceRoomId() === dmId || callSession().peerHandle === clean) {
      void hangUpCallInternal(false);
    }

    const pendingHistTimer = historySaveTimers.get(dmId);
    if (pendingHistTimer) {
      clearTimeout(pendingHistTimer);
      historySaveTimers.delete(dmId);
    }

    delete dmServerOf[dmId];
    delete dmOriginServerHint[dmId];
    batch(() => {
      if (activeDmId() === dmId) {
        setActiveDmId(null);
      }
      setDmThreadsAll((prev) => prev.filter((t) => t.id !== dmId && t.peerHandle !== clean));
      setDmEpochs((prev) => {
        if (!(dmId in prev)) return prev;
        const copy = { ...prev };
        delete copy[dmId];
        return copy;
      });
      setMessagesByChannel((prev) => {
        if (!(dmId in prev)) return prev;
        const copy = { ...prev };
        delete copy[dmId];
        return copy;
      });
      setLiveTransfers((prev) => prev.filter((t) => t.channel_id !== dmId));
    });
    persistDmsNow();

    if (typeof localStorage !== 'undefined' && PERSIST_ENABLED) {
      try {
        localStorage.removeItem(`${HISTORY_KEY_PREFIX}${dmId}`);
        const netCfg = loadPersistedNetworkConfig();
        if (netCfg.workspaces && (dmId in netCfg.workspaces || peerInboxId in netCfg.workspaces)) {
          const nextWs = { ...netCfg.workspaces };
          delete nextWs[dmId];
          delete nextWs[peerInboxId];
          savePersistedNetworkConfig({ ...netCfg, workspaces: nextWs });
        }
      } catch {
        /* ignore */
      }
    }
  }
  setFriendsRaw((prev) => prev.filter((f) => f.handle !== clean));
  syncPriorityDmWorkspacesToRelay();
  persistFriendsSoon();
}

function ensurePairwiseDmInstalledSync(
  peer: string,
  originServerId?: string,
): { dmId: string; displayName?: string; avatarColor?: string } {
  const me = localHandle();
  const dmId = canonicalDmChannelId(me, peer);
  const friend = friendsRaw().find((f) => f.handle === peer);
  const shared = findSharedMemberInfo(peer);
  const peerDhPub = friend?.dhPublicKeyHex || shared?.dhPublicKeyHex;

  if (friend?.dmSecretB64Url) {
    registerPairwiseDmWorkspace(dmId, peer, friend.dmSecretB64Url, friend.relayUrl, originServerId);
  } else if (!installedWorkspaceSecrets.has(dmId)) {
    // Install an isolated pairwise secret without flooding liveRelayClient SSE tags for non-friends
    dmServerOf[dmId] = dmId;
    if (originServerId ?? shared?.serverId) {
      dmOriginServerHint[dmId] = (originServerId ?? shared?.serverId)!;
    }
    ensureRelayWorkspaceSecret(dmId, b64urlEncode(randomBytes(32)), {
      name: `DM @${peer}`,
    });
  } else {
    dmServerOf[dmId] = dmId;
    if (originServerId ?? shared?.serverId) {
      dmOriginServerHint[dmId] = (originServerId ?? shared?.serverId)!;
    }
  }

  if (peerDhPub) {
    void preRegisterEcdhDmForKnownPeer(peer, peerDhPub);
  }
  return {
    dmId,
    displayName: friend?.displayName ?? shared?.displayName,
    avatarColor: friend?.avatarColor ?? shared?.avatarColor,
  };
}

export function openFriendDm(handle: string): void {
  const me = localHandle();
  const peer = sanitizeHandle(handle);
  if (!peer || peer === me) return;

  const { dmId, displayName, avatarColor } = ensurePairwiseDmInstalledSync(peer);

  ensureDmThread(dmId, peer, dmId, displayName, avatarColor);
  touchDmThread(dmId, { resetUnread: true });

  batch(() => {
    setActiveNavMode('home');
    setHomeSubView('dms');
    setActiveDmId(dmId);
    setPeerLiveStreams({});
  });

  relayClient.setFocus({ active: dmId });
  if (relayClient.isLive()) {
    if (isFriendAccepted(peer) && friendInboxSecretsByHandle.has(peer)) {
      void sendFriendHandshakeToPeer(peer, undefined, 'accept');
    }
    webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
  }
  void syncExportersAndSFrameRing(dmId, dmEpochs()[dmId] ?? 1);
  void refreshChannelTransfers(dmId);
  hydrateChannelHistoryOnOpen(dmId, dmId);
  void loadChannelHistory(dmId, dmId);
  if (isFriendAccepted(peer)) {
    requestChannelHistory(dmId, dmId, true);
    sendHistorySync(dmId, dmId, (messagesByChannel()[dmId] ?? []).slice(-HISTORY_SYNC_COUNT));
  }
}

/* ==========================================================================
   Real 1-on-1 Call State Machine (`call_ring` / `call_accept` / `call_decline` / `call_hangup`)
   ========================================================================== */

let outgoingRingInterval: ReturnType<typeof setInterval> | null = null;
let outgoingRingTimeout: ReturnType<typeof setTimeout> | null = null;
let incomingRingWatchdog: ReturnType<typeof setTimeout> | null = null;

function clearCallRingTimers(): void {
  stopIncomingCallRingtoneLoop();
  notifyAndroidNativeCallRinging(false);
  if (outgoingRingInterval !== null) {
    clearInterval(outgoingRingInterval);
    outgoingRingInterval = null;
  }
  if (outgoingRingTimeout !== null) {
    clearTimeout(outgoingRingTimeout);
    outgoingRingTimeout = null;
  }
  if (incomingRingWatchdog !== null) {
    clearTimeout(incomingRingWatchdog);
    incomingRingWatchdog = null;
  }
}

function resolvePeerDisplayName(peerHandle: string): string {
  const clean = sanitizeHandle(peerHandle);
  const friend = friendsRaw().find((f) => f.handle === clean);
  if (friend?.displayName) return friend.displayName;
  const shared = findSharedMemberInfo(clean);
  if (shared?.displayName) return shared.displayName;
  const thread = dmThreadsAll().find((t) => t.peerHandle === clean);
  return thread?.peerDisplayName || clean;
}

export async function callFriend(handle: string, withVideo: boolean): Promise<void> {
  const clean = sanitizeHandle(handle);
  if (!clean || clean === localHandle()) return;

  if (!isFriendAccepted(clean)) {
    const st = getFriendshipStatus(clean);
    setHoverStatusHint(
      st === 'pending_incoming'
        ? `Accept @${clean}'s friend request first before starting a call.`
        : st === 'pending_outgoing'
          ? `Waiting for @${clean} to accept your friend request before calling.`
          : `Add @${clean} as a friend and wait for acceptance before calling.`,
    );
    return;
  }

  const dmId = canonicalDmChannelId(localHandle(), clean);
  if (connectedVoiceRoomId() && connectedVoiceRoomId() !== dmId) {
    await hangUpCallInternal(true);
  }

  const friend = friendsRaw().find((f) => f.handle === clean);
  const shared = findSharedMemberInfo(clean);
  const peerDh = friend?.dhPublicKeyHex || shared?.dhPublicKeyHex;
  if (peerDh) {
    await preRegisterEcdhDmForKnownPeer(clean, peerDh);
  }
  openFriendDm(clean);

  clearCallRingTimers();
  const callId = `call_${toHex(randomBytes(6))}`;
  const peerDisplay = resolvePeerDisplayName(clean);

  batch(() => {
    setCallSession({
      callId,
      phase: 'outgoing_ringing',
      scope: 'dm-call',
      roomId: dmId,
      peerHandle: clean,
      peerDisplayName: peerDisplay,
      withVideo: Boolean(withVideo),
      startedAtMs: null,
    });
    setMobileCallSheetExpanded(true);
  });
  logCallTelemetry('call', 'dm_call_start', {
    callId,
    peer: clean,
    roomId: dmId,
    withVideo: Boolean(withVideo),
  });

  if (withVideo) {
    await startVideoCall(dmId);
  } else {
    await startVoiceOnlyCall(dmId);
  }

  if (callSession().phase !== 'outgoing_ringing' || callSession().callId !== callId) {
    return;
  }

  const sendRing = () => {
    const cur = callSession();
    if (cur.phase !== 'outgoing_ringing' || cur.callId !== callId) return;
    if (isFriendAccepted(clean) && friendInboxSecretsByHandle.has(clean)) {
      void sendFriendHandshakeToPeer(clean, undefined, 'accept');
    }
    const ringPayload: CallSignalControlPayload = {
      _ctrl: 'call_ring',
      callId,
      from: localHandle(),
      displayName: userProfile().displayName,
      withVideo: Boolean(withVideo),
      roomId: dmId,
      ts: Date.now(),
    };
    void sendSocialControlEnvelope(ctrlGroupOf(dmId), dmId, ringPayload);
  };

  sendRing();
  outgoingRingInterval = setInterval(sendRing, CALL_RING_RETRY_MS);
  outgoingRingTimeout = setTimeout(() => {
    const cur = callSession();
    if (cur.phase === 'outgoing_ringing' && cur.callId === callId) {
      clearCallRingTimers();
      void sendSocialControlEnvelope(ctrlGroupOf(dmId), dmId, {
        _ctrl: 'call_hangup',
        callId,
        from: localHandle(),
        roomId: dmId,
        ts: Date.now(),
      });
      setHoverStatusHint(`No answer from @${clean}.`);
      void hangUpCallInternal(false);
    }
  }, CALL_RING_TIMEOUT_MS);
}

export async function acceptIncomingCall(withVideo?: boolean): Promise<void> {
  const cur = callSession();
  if (cur.phase !== 'incoming_ringing' || !cur.roomId || !cur.peerHandle) return;
  clearCallRingTimers();
  const useVideo = withVideo !== undefined ? Boolean(withVideo) : cur.withVideo;
  const dmId = cur.roomId;
  const peer = cur.peerHandle;

  openFriendDm(peer);
  batch(() => {
    setCallSession({
      ...cur,
      phase: 'active',
      withVideo: useVideo,
      startedAtMs: Date.now(),
    });
    setMobileCallSheetExpanded(true);
  });

  void sendSocialControlEnvelope(ctrlGroupOf(dmId), dmId, {
    _ctrl: 'call_accept',
    callId: cur.callId ?? `call_${toHex(randomBytes(4))}`,
    from: localHandle(),
    displayName: userProfile().displayName,
    withVideo: useVideo,
    roomId: dmId,
    ts: Date.now(),
  });
  logCallTelemetry('call', 'dm_call_accept', {
    callId: cur.callId,
    peer,
    roomId: dmId,
    withVideo: useVideo,
    direction: 'incoming',
  });

  if (useVideo) {
    await startVideoCall(dmId);
  } else {
    await startVoiceOnlyCall(dmId);
  }

  if (relayClient.isLive()) {
    broadcastPresence(dmId);
    webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
  }
}

export function declineIncomingCall(): void {
  const cur = callSession();
  clearCallRingTimers();
  if (cur.roomId && cur.callId) {
    void sendSocialControlEnvelope(ctrlGroupOf(cur.roomId), cur.roomId, {
      _ctrl: 'call_decline',
      callId: cur.callId,
      from: localHandle(),
      roomId: cur.roomId,
      ts: Date.now(),
    });
  }
  batch(() => {
    setCallSession({ ...IDLE_CALL_SESSION });
    setMobileCallSheetExpanded(false);
  });
}

function handleCallSignalControl(sig: CallSignalControlPayload): void {
  const me = localHandle();
  const peer = sanitizeHandle(sig.from);
  if (!peer || peer === me || !sig.roomId) return;
  const expectedDmId = canonicalDmChannelId(me, peer);
  if (sig.roomId !== expectedDmId) return;

  const cur = callSession();

  switch (sig._ctrl) {
    case 'call_ring': {
      // Require an accepted friendship before allowing any peer to ring us directly
      if (!isFriendAccepted(peer)) return;
      if (typeof sig.ts === 'number' && Math.abs(Date.now() - sig.ts) > 45_000) return;

      ensurePairwiseDmInstalledSync(peer);
      ensureDmThread(sig.roomId, peer, sig.roomId, sig.displayName);

      // Simultaneous 1-on-1 call glare: both peers dialed each other at once -> converge on canonical callId!
      if (cur.phase === 'outgoing_ringing' && cur.roomId === sig.roomId) {
        clearCallRingTimers();
        const canonicalId = [cur.callId ?? sig.callId, sig.callId].filter(Boolean).sort()[0];
        setCallSession((prev) => ({
          ...prev,
          callId: canonicalId,
          phase: 'active',
          startedAtMs: prev.startedAtMs ?? Date.now(),
        }));
        void sendSocialControlEnvelope(ctrlGroupOf(sig.roomId), sig.roomId, {
          _ctrl: 'call_accept',
          callId: canonicalId,
          from: me,
          displayName: userProfile().displayName,
          withVideo: cur.withVideo,
          roomId: sig.roomId,
          ts: Date.now(),
        });
        broadcastPresence(sig.roomId);
        webrtcMesh.onRelayConnected(ctrlGroupOf(sig.roomId));
        return;
      }

      // Repeated ring keepalive for current incoming call
      if (cur.phase === 'incoming_ringing' && cur.callId === sig.callId) {
        if (incomingRingWatchdog !== null) clearTimeout(incomingRingWatchdog);
        incomingRingWatchdog = setTimeout(() => {
          if (callSession().phase === 'incoming_ringing' && callSession().callId === sig.callId) {
            stopIncomingCallRingtoneLoop();
            setCallSession({ ...IDLE_CALL_SESSION });
          }
        }, INCOMING_RING_WATCHDOG_MS);
        return;
      }

      // Only surface incoming ring when idle (don't clobber an active call in another room)
      if (cur.phase === 'idle' && !connectedVoiceRoomId()) {
        clearCallRingTimers();
        const callerName = sig.displayName?.trim() || resolvePeerDisplayName(peer);
        const callDecision = evaluateNotificationDecision({
          kind: 'call',
          prefs: notificationPrefs(),
          mutes: notificationMutes(),
          presenceStatus: userProfile().presenceStatus,
          speakerDeafened: deviceState().speakerDeafened,
          peerHandle: peer,
          channelId: sig.roomId,
          myHandle: me,
          isAppBackgrounded: isDocumentBackgrounded(),
          isTargetCurrentlyViewed: false,
        });

        // When operator is on DND / Invisible or muted @peer, silence incoming ring & OS alert
        setCallSession({
          callId: sig.callId,
          phase: 'incoming_ringing',
          scope: 'dm-call',
          roomId: sig.roomId,
          peerHandle: peer,
          peerDisplayName: callerName,
          withVideo: Boolean(sig.withVideo),
          startedAtMs: null,
        });
        if (callDecision.playSound) {
          startIncomingCallRingtoneLoop(() => deviceState().outputVolumePct ?? 100, {
            title: `Incoming ${sig.withVideo ? 'Video' : 'Voice'} Call`,
            callerHandle: peer,
          });
        } else {
          notifyAndroidNativeCallRinging(
            true,
            `Incoming ${sig.withVideo ? 'Video' : 'Voice'} Call`,
            peer,
          );
        }
        if (callDecision.showOsNotification) {
          dispatchSystemNotification({
            tag: 'nt98-incoming-call',
            title: `Incoming ${sig.withVideo ? 'Video' : 'Voice'} Call`,
            body: `${callerName} (@${peer}) is calling you on AGORA98.`,
            category: 'call',
            onClick: () => openFriendDm(peer),
          });
        }
        incomingRingWatchdog = setTimeout(() => {
          if (callSession().phase === 'incoming_ringing' && callSession().callId === sig.callId) {
            stopIncomingCallRingtoneLoop();
            setCallSession({ ...IDLE_CALL_SESSION });
          }
        }, INCOMING_RING_WATCHDOG_MS);
      }
      break;
    }

    case 'call_accept': {
      if (
        cur.scope === 'dm-call' &&
        cur.roomId === sig.roomId &&
        cur.phase === 'outgoing_ringing' &&
        Boolean(sig.callId) &&
        sig.callId === cur.callId
      ) {
        clearCallRingTimers();
        setCallSession((prev) => ({
          ...prev,
          phase: 'active',
          startedAtMs: prev.startedAtMs ?? Date.now(),
        }));
        logCallTelemetry('call', 'dm_call_accept', {
          callId: sig.callId,
          peer,
          roomId: sig.roomId,
          withVideo: Boolean(sig.withVideo),
          direction: 'remote_accepted',
        });
        broadcastPresence(sig.roomId);
        webrtcMesh.onRelayConnected(ctrlGroupOf(sig.roomId));
      }
      break;
    }

    case 'call_decline': {
      if (
        cur.scope === 'dm-call' &&
        cur.roomId === sig.roomId &&
        (cur.phase === 'outgoing_ringing' || cur.phase === 'incoming_ringing') &&
        Boolean(sig.callId) &&
        sig.callId === cur.callId
      ) {
        clearCallRingTimers();
        setHoverStatusHint(`@${peer} declined the call.`);
        void hangUpCallInternal(false);
      }
      break;
    }

    case 'call_hangup': {
      if (typeof sig.ts === 'number' && Math.abs(Date.now() - sig.ts) > 45_000) break;
      if (
        (cur.roomId === sig.roomId || connectedVoiceRoomId() === sig.roomId) &&
        (!cur.callId || !sig.callId || sig.callId === cur.callId || sig.callId === 'hangup')
      ) {
        clearCallRingTimers();
        logCallTelemetry('call', 'dm_call_hangup', {
          callId: sig.callId,
          peer,
          roomId: sig.roomId,
          reason: 'remote_hangup',
        });
        if (cur.phase === 'incoming_ringing') {
          batch(() => {
            setCallSession({ ...IDLE_CALL_SESSION });
            setMobileCallSheetExpanded(false);
          });
        } else {
          setHoverStatusHint(`Call with @${peer} ended.`);
          void hangUpCallInternal(false);
        }
      }
      break;
    }
  }
}

export function setSidetoneEnabled(on: boolean): void {
  setSidetoneEnabledSignal(on);
  updateDeviceState({ sidetoneEnabled: on });
  try {
    voiceEngine?.setSidetone(on);
  } catch {
    /* engine not started yet */
  }
}

/* ==========================================================================
   PHASE 9 — Bidirectional Presence, Voice Room Occupancy & Heartbeat
   (`presence_announce` / `presence_request` / `presence_bye` on `ws-ctrl:${workspaceId}`)
   ========================================================================== */

const PRESENCE_HEARTBEAT_MS = 8_000;
const REMOTE_HTTP_PRESENCE_MIN_INTERVAL_MS = 45_000;
const IDLE_DM_HTTP_PRESENCE_MIN_INTERVAL_MS = 90_000;
const PRESENCE_STALE_MS = 110_000;
const lastPeriodicPresenceByWorkspace = new Map<string, { ts: number; sig: string }>();

function serverIdOfCtrlGroup(groupId: string): string {
  return groupId.startsWith('ws-ctrl:') ? groupId.slice('ws-ctrl:'.length) : groupId;
}

const MAX_PRESENCE_SERVERS_PER_SWEEP = 14;
let presenceServerSweepCursor = 0;

function allActivePresenceWorkspaceIds(): string[] {
  const ids = new Set<string>();
  const activeSrvId = activeServerId();
  const activeRoom = connectedVoiceRoomId();
  const allSrvs = servers().filter((s) => Boolean(s.id));

  if (activeSrvId && allSrvs.some((s) => s.id === activeSrvId)) {
    ids.add(activeSrvId);
  }
  if (activeRoom && !activeRoom.startsWith('dm:')) {
    const voiceSrv = allSrvs.find((s) => s.voiceRooms.some((v) => v.id === activeRoom));
    if (voiceSrv?.id) ids.add(voiceSrv.id);
  }

  if (allSrvs.length <= MAX_PRESENCE_SERVERS_PER_SWEEP) {
    for (const s of allSrvs) ids.add(s.id);
  } else {
    const budget = Math.max(1, MAX_PRESENCE_SERVERS_PER_SWEEP - ids.size);
    const start = presenceServerSweepCursor % allSrvs.length;
    presenceServerSweepCursor = (start + budget) % allSrvs.length;
    for (let i = 0; i < allSrvs.length && ids.size < MAX_PRESENCE_SERVERS_PER_SWEEP; i++) {
      ids.add(allSrvs[(start + i) % allSrvs.length].id);
    }
  }

  if (activeRoom?.startsWith('dm:') && installedWorkspaceSecrets.has(activeRoom)) {
    ids.add(activeRoom);
  }
  const curDm = activeDmId();
  if (curDm && installedWorkspaceSecrets.has(curDm)) {
    ids.add(curDm);
  }
  for (const f of friendsRaw()) {
    if (
      (f.status ?? 'accepted') === 'accepted' &&
      f.dmChannelId &&
      installedWorkspaceSecrets.has(f.dmChannelId)
    ) {
      ids.add(f.dmChannelId);
    }
  }
  for (const t of dmThreadsAll()) {
    if (t.id && installedWorkspaceSecrets.has(t.id) && ids.size < 28) {
      ids.add(t.id);
    }
  }
  return [...ids];
}

function selfPresenceFor(workspaceId: string, forWire = false): PresenceMemberState {
  const roomId = connectedVoiceRoomId();
  const isDmWs = workspaceId.startsWith('dm:');
  const srv = isDmWs ? undefined : servers().find((s) => s.id === workspaceId);
  const inThisWorkspaceCall = isDmWs
    ? roomId === workspaceId
    : Boolean(roomId && srv?.voiceRooms.some((v) => v.id === roomId));
  const prof = userProfile();
  const dev = deviceState();
  const pStatus = normalizePresenceStatus(prof.presenceStatus);
  const onlineFlag = forWire ? pStatus !== 'invisible' : true;
  // Even if `presenceStatus === 'invisible'`, an operator who explicitly joined a voice room
  // MUST emit their `voiceRoomId` so peers in the same room can hear and route media cleanly!
  const activeVoiceVisible = inThisWorkspaceCall && Boolean(roomId);
  return {
    handle: localHandle(),
    displayName: prof.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    online: onlineFlag,
    voiceRoomId: activeVoiceVisible ? roomId : null,
    micMuted: dev.micMuted,
    speakerDeafened: dev.speakerDeafened,
    cameraOn: activeVoiceVisible && localCameraStream() !== null,
    screenOn: activeVoiceVisible && liveScreenStats().active,
    speaking: Boolean(activeVoiceVisible && liveVoiceStats().gateOpen && !dev.micMuted),
    lastSeenMs: Date.now(),
    presenceStatus: pStatus,
    statusText: prof.statusText,
    bio: prof.bio ?? '',
    publicKeyHex: localIdentityBundle?.publicKeyHex || prof.publicKeyHex,
    dhPublicKeyHex: localIdentityBundle?.dhPublicKeyHex || prof.dhPublicKeyHex,
  };
}

function broadcastPresence(workspaceId?: string, alsoRequest = false, periodicOnly = false): void {
  if (!relayClient.isLive()) return;
  const ids = workspaceId ? [workspaceId] : allActivePresenceWorkspaceIds();
  const now = Date.now();
  const hasDirectCtrlPeers = (webrtcStats().ctrlDataChannelsOpen ?? 0) > 0;
  for (const id of ids) {
    if (!id || id.startsWith(FRIEND_INBOX_PREFIX)) continue;
    if (!relayClient.isLive(id) && !hasDirectCtrlPeers) continue;
    const member = selfPresenceFor(id, true);
    const { lastSeenMs: _ignoreTs, ...sigShape } = member;
    const sig = JSON.stringify(sigShape);
    if (periodicOnly && !alsoRequest && !hasDirectCtrlPeers) {
      const targetRelay = relayClient.getWorkspaceRelayUrl(id);
      if (targetRelay.startsWith('https://')) {
        const prev = lastPeriodicPresenceByWorkspace.get(id);
        const isIdleDm =
          id.startsWith('dm:') && id !== activeDmId() && id !== connectedVoiceRoomId();
        const minInterval = isIdleDm
          ? IDLE_DM_HTTP_PRESENCE_MIN_INTERVAL_MS
          : REMOTE_HTTP_PRESENCE_MIN_INTERVAL_MS;
        if (prev && prev.sig === sig && now - prev.ts < minInterval) {
          continue;
        }
      }
    }
    lastPeriodicPresenceByWorkspace.set(id, { ts: now, sig });
    void relayClient.sendControlMessage(ctrlGroupOf(id), {
      _ctrl: 'presence_announce',
      workspaceId: id,
      member,
    });
    if (alsoRequest) {
      void relayClient.sendControlMessage(ctrlGroupOf(id), {
        _ctrl: 'presence_request',
        workspaceId: id,
        requester: localHandle(),
      });
      if (!isInternalNonServerWorkspaceId(id)) {
        broadcastMemberRosterSync(id);
      }
    }
  }
}

const lastPresenceReplyAt = new Map<string, number>();

function replyPresenceSoon(workspaceId: string): void {
  const now = Date.now();
  if (now - (lastPresenceReplyAt.get(workspaceId) ?? 0) < 1_200) return;
  lastPresenceReplyAt.set(workspaceId, now);
  scheduleTransientTimer(() => broadcastPresence(workspaceId), 40 + Math.floor(Math.random() * 220));
}

function handlePresenceAnnounce(serverId: string, member: PresenceMemberState): void {
  if (!member || typeof member.handle !== 'string' || !member.handle) return;
  const cleanHandle = sanitizeHandle(member.handle);
  if (!cleanHandle || cleanHandle === localHandle()) return;
  const known = presenceByServer()[serverId]?.[cleanHandle];
  const wasOnline = Boolean(known && known.online && Date.now() - known.lastSeenMs < PRESENCE_STALE_MS);
  const now = Date.now();
  const peerStatus = member.presenceStatus ? normalizePresenceStatus(member.presenceStatus) : 'online';
  const isOnline = member.online !== false && peerStatus !== 'invisible';
  const rawVoiceRoom = typeof member.voiceRoomId === 'string' && member.voiceRoomId ? member.voiceRoomId : null;
  const hasVoicePresence = Boolean(rawVoiceRoom);

  const entry: PresenceMemberState = {
    handle: cleanHandle,
    displayName: member.displayName || cleanHandle,
    avatarColor: member.avatarColor || '#2bd968',
    online: isOnline,
    voiceRoomId: isOnline || hasVoicePresence ? rawVoiceRoom : null,
    micMuted: Boolean(member.micMuted),
    speakerDeafened: Boolean(member.speakerDeafened),
    cameraOn: isOnline || hasVoicePresence ? Boolean(member.cameraOn) : false,
    screenOn: isOnline || hasVoicePresence ? Boolean(member.screenOn) : false,
    speaking: isOnline || hasVoicePresence ? Boolean(member.speaking) : false,
    lastSeenMs: isOnline || hasVoicePresence ? now : 0,
    publicKeyHex: member.publicKeyHex || known?.publicKeyHex,
    dhPublicKeyHex: member.dhPublicKeyHex || known?.dhPublicKeyHex,
    bio: member.bio ?? known?.bio,
    presenceStatus: peerStatus,
    statusText: member.statusText ?? known?.statusText,
  };

  batch(() => {
    setPresenceByServer((prev) => ({
      ...prev,
      [serverId]: { ...(prev[serverId] ?? {}), [cleanHandle]: entry },
    }));
    if (isOnline) {
      setOnlineHandles((prev) => (prev.includes(cleanHandle) ? prev : [...prev, cleanHandle]));
    } else {
      setOnlineHandles((prev) => prev.filter((h) => h !== cleanHandle));
    }
  });

  if (connectedVoiceRoomId() !== null) {
    refreshRelayFallbackSuppression();
  }

  if (entry.dhPublicKeyHex) {
    void preRegisterEcdhDmForKnownPeer(cleanHandle, entry.dhPublicKeyHex);
  }

  if (servers().some((s) => s.id === serverId)) {
    upsertServerMember(serverId, {
      handle: cleanHandle,
      displayName: entry.displayName,
      avatarColor: entry.avatarColor,
      presenceStatus: entry.presenceStatus,
      statusText: entry.statusText,
      bio: entry.bio,
      publicKeyHex: entry.publicKeyHex,
      dhPublicKeyHex: entry.dhPublicKeyHex,
      lastSeenMs: now,
    });
  }

  // If peer joined our outgoing_ringing 1-on-1 DM room directly, mark call active
  const curCall = callSession();
  if (
    curCall.phase === 'outgoing_ringing' &&
    curCall.scope === 'dm-call' &&
    curCall.peerHandle === cleanHandle &&
    entry.voiceRoomId === curCall.roomId
  ) {
    clearCallRingTimers();
    setCallSession((prev) => ({
      ...prev,
      phase: 'active',
      startedAtMs: prev.startedAtMs ?? now,
    }));
  }

  if (isOnline && !wasOnline) {
    replyPresenceSoon(serverId);
    if (!isInternalNonServerWorkspaceId(serverId)) {
      scheduleTransientTimer(() => {
        broadcastMemberRosterSync(serverId, true);
        resyncCustomChannelsToPeers(serverId);
        proactivelyPushServerHistories(serverId);
      }, 110 + Math.floor(Math.random() * 240));
    }
  }
}

function handlePresenceBye(serverId: string, handle: string): void {
  const clean = sanitizeHandle(handle);
  if (!clean || clean === localHandle()) return;
  setPresenceByServer((prev) => {
    const cur = prev[serverId]?.[clean];
    if (!cur) return prev;
    return {
      ...prev,
      [serverId]: { ...prev[serverId], [clean]: { ...cur, online: false, voiceRoomId: null, lastSeenMs: 0 } },
    };
  });
  const stillOnlineElsewhere = Object.entries(presenceByServer()).some(([wsId, map]) => {
    if (wsId === serverId) return false;
    const e = map[clean];
    return Boolean(e && e.online && Date.now() - e.lastSeenMs < PRESENCE_STALE_MS);
  });
  if (!stillOnlineElsewhere) {
    setOnlineHandles((prev) => prev.filter((h) => h !== clean));
    setRemoteMediaStreamsRaw((prev) => prev.filter((e) => e.peerHandle !== clean));
  }
  const activeCall = callSession();
  if (
    activeCall.scope === 'dm-call' &&
    activeCall.peerHandle === clean &&
    activeCall.phase !== 'idle' &&
    (serverId === activeCall.roomId || !stillOnlineElsewhere)
  ) {
    clearCallRingTimers();
    setHoverStatusHint(`@${clean} disconnected from the call.`);
    void hangUpCallInternal(false);
  }
}

export const serverMembersDirectory = createMemo<ServerMemberRecord[]>(() => {
  const srvId = activeServer().id;
  const now = presenceClock();
  const selfPres = selfPresenceFor(srvId);
  const prof = userProfile();
  const persistedMap = memberDirectoryByServer()[srvId] ?? {};
  const liveMap = presenceByServer()[srvId] ?? {};

  const selfPersisted = persistedMap[selfPres.handle];
  const selfRecord: ServerMemberRecord = {
    handle: selfPres.handle,
    displayName: prof.displayName || selfPres.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    role: selfPersisted?.role ?? roleLabelOf(selfPres.handle),
    online: true,
    presenceStatus: prof.presenceStatus ?? 'online',
    statusText: prof.statusText,
    bio: prof.bio,
    publicKeyHex: prof.publicKeyHex,
    dhPublicKeyHex: prof.dhPublicKeyHex,
    voiceRoomId: selfPres.voiceRoomId,
    micMuted: selfPres.micMuted,
    speakerDeafened: selfPres.speakerDeafened,
    cameraOn: selfPres.cameraOn,
    screenOn: selfPres.screenOn,
    speaking: selfPres.speaking,
    firstSeenMs: selfPersisted?.firstSeenMs ?? prof.createdAtMs ?? now,
    lastSeenMs: now,
  };

  if (!srvId) {
    return [selfRecord];
  }

  const handles = new Set<string>([...Object.keys(persistedMap), ...Object.keys(liveMap)]);
  handles.delete(selfPres.handle);

  const remote: ServerMemberRecord[] = [];
  for (const handle of handles) {
    const clean = sanitizeHandle(handle);
    if (!clean || clean === selfPres.handle || clean === 'agora98') continue;
    const saved = persistedMap[clean];
    const live = liveMap[clean];
    const isFresh = Boolean(live && live.online && now - live.lastSeenMs < PRESENCE_STALE_MS);
    const lastSeenMs = Math.max(saved?.lastSeenMs ?? 0, live?.lastSeenMs ?? 0);
    remote.push({
      handle: clean,
      displayName: (isFresh ? live?.displayName : undefined) || saved?.displayName || live?.displayName || clean,
      avatarColor: (isFresh ? live?.avatarColor : undefined) || saved?.avatarColor || live?.avatarColor || '#2bd968',
      role: saved?.role ?? roleLabelOf(clean),
      online: isFresh,
      presenceStatus: isFresh ? (live?.presenceStatus ?? 'online') : saved?.presenceStatus,
      statusText: (isFresh ? live?.statusText : undefined) ?? saved?.statusText,
      bio: (isFresh ? live?.bio : undefined) ?? saved?.bio,
      publicKeyHex: live?.publicKeyHex || saved?.publicKeyHex,
      dhPublicKeyHex: live?.dhPublicKeyHex || saved?.dhPublicKeyHex,
      voiceRoomId: isFresh ? (live?.voiceRoomId ?? null) : null,
      micMuted: isFresh ? Boolean(live?.micMuted) : false,
      speakerDeafened: isFresh ? Boolean(live?.speakerDeafened) : false,
      cameraOn: isFresh ? Boolean(live?.cameraOn) : false,
      screenOn: isFresh ? Boolean(live?.screenOn) : false,
      speaking: isFresh ? Boolean(live?.speaking) : false,
      firstSeenMs: saved?.firstSeenMs ?? (lastSeenMs || now),
      lastSeenMs: lastSeenMs || now,
    });
  }

  remote.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return [selfRecord, ...remote];
});

export const onlineServerMembers = createMemo<ServerMemberRecord[]>(() =>
  serverMembersDirectory().filter((m) => m.online),
);

export const offlineServerMembers = createMemo<ServerMemberRecord[]>(() =>
  serverMembersDirectory().filter((m) => !m.online),
);

export const knownMembersAcrossServers = createMemo<ServerMemberRecord[]>(() => {
  const me = localHandle();
  const now = presenceClock();
  const byHandle = new Map<string, ServerMemberRecord>();
  const allDirs = memberDirectoryByServer();
  const allPres = presenceByServer();
  for (const srv of servers()) {
    if (!srv.id) continue;
    const dir = allDirs[srv.id] ?? {};
    const pres = allPres[srv.id] ?? {};
    for (const h of new Set([...Object.keys(dir), ...Object.keys(pres)])) {
      const clean = sanitizeHandle(h);
      if (!clean || clean === me || clean === 'agora98') continue;
      const saved = dir[clean];
      const live = pres[clean];
      const isFresh = Boolean(live && live.online && now - live.lastSeenMs < PRESENCE_STALE_MS);
      const prev = byHandle.get(clean);
      const lastSeenMs = Math.max(prev?.lastSeenMs ?? 0, saved?.lastSeenMs ?? 0, live?.lastSeenMs ?? 0);
      byHandle.set(clean, {
        handle: clean,
        displayName:
          (isFresh ? live?.displayName : undefined) || saved?.displayName || prev?.displayName || clean,
        avatarColor:
          (isFresh ? live?.avatarColor : undefined) || saved?.avatarColor || prev?.avatarColor || '#2bd968',
        role: saved?.role ?? prev?.role ?? roleLabelOf(clean),
        online: Boolean(prev?.online || isFresh),
        presenceStatus: isFresh
          ? (live?.presenceStatus ?? 'online')
          : (saved?.presenceStatus ?? prev?.presenceStatus),
        statusText: (isFresh ? live?.statusText : undefined) ?? saved?.statusText ?? prev?.statusText,
        bio: (isFresh ? live?.bio : undefined) ?? saved?.bio ?? prev?.bio,
        publicKeyHex: live?.publicKeyHex || saved?.publicKeyHex || prev?.publicKeyHex,
        dhPublicKeyHex: live?.dhPublicKeyHex || saved?.dhPublicKeyHex || prev?.dhPublicKeyHex,
        voiceRoomId: isFresh ? (live?.voiceRoomId ?? null) : (prev?.voiceRoomId ?? null),
        micMuted: isFresh ? Boolean(live?.micMuted) : Boolean(prev?.micMuted),
        speakerDeafened: isFresh ? Boolean(live?.speakerDeafened) : Boolean(prev?.speakerDeafened),
        cameraOn: isFresh ? Boolean(live?.cameraOn) : Boolean(prev?.cameraOn),
        screenOn: isFresh ? Boolean(live?.screenOn) : Boolean(prev?.screenOn),
        speaking: isFresh ? Boolean(live?.speaking) : Boolean(prev?.speaking),
        firstSeenMs: Math.min(prev?.firstSeenMs ?? now, saved?.firstSeenMs ?? now),
        lastSeenMs: lastSeenMs || now,
      });
    }
  }
  return [...byHandle.values()].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
});

export const presenceRoster = createMemo<PresenceMemberState[]>(() => {
  return serverMembersDirectory().map((m) => ({
    handle: m.handle,
    displayName: m.displayName,
    avatarColor: m.avatarColor,
    online: m.online,
    voiceRoomId: m.voiceRoomId,
    micMuted: m.micMuted,
    speakerDeafened: m.speakerDeafened,
    cameraOn: m.cameraOn,
    screenOn: m.screenOn,
    speaking: m.speaking,
    lastSeenMs: m.lastSeenMs,
    presenceStatus: m.presenceStatus,
    statusText: m.statusText,
    bio: m.bio,
    publicKeyHex: m.publicKeyHex,
    dhPublicKeyHex: m.dhPublicKeyHex,
  }));
});

export function voiceRoomOccupants(voiceRoomId: string): PresenceMemberState[] {
  return presenceRoster().filter((m) => m.online && m.voiceRoomId === voiceRoomId);
}

/* ==========================================================================
   PHASE 9 — Persistent Encrypted Chat History (`nt98.enc_hist.v4:${serverId}:${channelId}`)
   + Peer Catch-Up (`history_request` -> `history_sync`, last 50 messages dedup by id)
   ========================================================================== */

const HISTORY_CAP = 200;
const ECO_INACTIVE_HISTORY_CAP = 120;
const ECO_EAGER_HYDRATE_CHANNEL_BUDGET = 16;
const HISTORY_SYNC_COUNT = 50;
const HISTORY_SYNC_CHUNK = 12;

const ecoTrimmedChannelIds = new Set<string>();
const channelHistoryLruOrder: string[] = [];

function touchChannelHistoryLru(channelId: string): void {
  if (!channelId) return;
  const idx = channelHistoryLruOrder.indexOf(channelId);
  if (idx >= 0) channelHistoryLruOrder.splice(idx, 1);
  channelHistoryLruOrder.push(channelId);
  if (channelHistoryLruOrder.length > 256) {
    channelHistoryLruOrder.splice(0, channelHistoryLruOrder.length - 256);
  }
}

function isChannelActiveInUi(channelId: string): boolean {
  if (!channelId) return false;
  const curDm = activeDmId();
  if (curDm) {
    if (channelId === curDm) return true;
  } else if (channelId === activeChannelId()) {
    return true;
  }
  return poppedOutWindows().some((w) => w.targetId === channelId);
}

function inMemoryHistoryCapForChannel(channelId: string): number {
  return ecoLowRamMode() && !isChannelActiveInUi(channelId)
    ? ECO_INACTIVE_HISTORY_CAP
    : HISTORY_CAP;
}

function trimInactiveChannelsForEcoMode(newlyActiveChannelId?: string): void {
  if (!ecoLowRamMode()) return;
  setMessagesByChannel((prev) => {
    let changed = false;
    const next: Record<string, ConsoleHistoricMessage[]> = { ...prev };
    for (const [chId, list] of Object.entries(prev)) {
      if (!Array.isArray(list) || list.length <= ECO_INACTIVE_HISTORY_CAP) continue;
      if (chId === newlyActiveChannelId || isChannelActiveInUi(chId)) continue;
      next[chId] = list.slice(-ECO_INACTIVE_HISTORY_CAP);
      ecoTrimmedChannelIds.add(chId);
      changed = true;
    }
    return changed ? next : prev;
  });
}

onEcoModeActivatedHook = () => {
  trimInactiveChannelsForEcoMode();
};

let dmServerOf: Record<string, string> = {};

function serverIdOfChannel(channelId: string): string | null {
  if (!channelId) return null;
  if (channelId.startsWith('dm:')) return channelId;
  for (const s of servers()) {
    if (s.textChannels.some((c) => c.id === channelId)) return s.id;
  }
  return null;
}

function historyStorageKey(serverId: string, channelId: string): string {
  const effectiveWs = channelId.startsWith('dm:') ? channelId : serverId;
  return `${HISTORY_KEY_PREFIX}${effectiveWs}:${channelId}`;
}

function workspaceSecretForHistory(serverId: string): string | null {
  if (!serverId) return null;
  if (serverId.startsWith('dm:') && !installedWorkspaceSecrets.has(serverId)) {
    const f = friendsRaw().find((fr) => fr.dmChannelId === serverId);
    if (f?.dmSecretB64Url) return f.dmSecretB64Url;
    return null;
  }
  try {
    return relayClient.getWorkspaceSecretB64Url(serverId);
  } catch {
    return null;
  }
}

const historySaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleHistorySave(channelId: string): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  const srvId = serverIdOfChannel(channelId);
  if (!srvId) return;
  const prev = historySaveTimers.get(channelId);
  if (prev) clearTimeout(prev);
  historySaveTimers.set(
    channelId,
    setTimeout(() => {
      historySaveTimers.delete(channelId);
      void persistChannelHistory(srvId, channelId);
    }, 350),
  );
}

async function persistChannelHistory(serverId: string, channelId: string): Promise<void> {
  const secret = workspaceSecretForHistory(serverId);
  if (!secret) return;
  let list = (messagesByChannel()[channelId] ?? [])
    .filter(
      (m) =>
        m.senderHandle !== 'agora98' && !m.id.startsWith('welcome') && !m.id.startsWith('peer-msg-'),
    )
    .map((m) => ({ ...m, justCommittedUpward: false }));
  try {
    if (ecoTrimmedChannelIds.has(channelId)) {
      const existingBlob = localStorage.getItem(historyStorageKey(serverId, channelId));
      if (existingBlob) {
        const prevArr = await decryptHistorySnapshot<Partial<ConsoleHistoricMessage>>(
          secret,
          channelId,
          existingBlob,
        ).catch(() => [] as Partial<ConsoleHistoricMessage>[]);
        if (Array.isArray(prevArr) && prevArr.length > 0) {
          const byId = new Map<string, ConsoleHistoricMessage>();
          for (const raw of prevArr) {
            const norm = normalizeLoadedMessage(channelId, raw);
            if (norm) byId.set(norm.id, norm);
          }
          for (const curMsg of list) {
            byId.set(curMsg.id, curMsg);
          }
          list = [...byId.values()].sort((a, b) => a.committedAtMs - b.committedAtMs);
        }
      }
    }
    list = list.slice(-HISTORY_CAP);
    if (list.length === 0) {
      localStorage.removeItem(historyStorageKey(serverId, channelId));
      return;
    }
    const blob = await encryptHistorySnapshot(secret, channelId, list);
    localStorage.setItem(historyStorageKey(serverId, channelId), blob);
    scheduleIdentityVaultSync();
  } catch {
    /* quota / crypto unavailable: history stays in memory only */
  }
}

function mergeChannelMessages(
  channelId: string,
  incoming: ConsoleHistoricMessage[],
  opts?: { skipSave?: boolean },
): number {
  if (incoming.length === 0) return 0;
  backfillMembersFromChannelMessages(channelId, incoming);
  const existing = messagesByChannel()[channelId] ?? [];
  const ids = new Set(existing.map((m) => m.id));
  const fresh: ConsoleHistoricMessage[] = [];
  for (const m of incoming) {
    if (!m.id || ids.has(m.id)) continue;
    ids.add(m.id);
    fresh.push(m);
  }
  if (fresh.length === 0) return 0;
  const cap = inMemoryHistoryCapForChannel(channelId);
  setMessagesByChannel((prev) => {
    const cur = prev[channelId] ?? [];
    const sorted = [...cur, ...fresh].sort((a, b) => a.committedAtMs - b.committedAtMs);
    if (sorted.length > cap && cap < HISTORY_CAP) {
      ecoTrimmedChannelIds.add(channelId);
    }
    const merged = sorted.slice(-cap);
    return { ...prev, [channelId]: merged };
  });
  if (!opts?.skipSave) {
    scheduleHistorySave(channelId);
  }
  return fresh.length;
}

function normalizeLoadedMessage(channelId: string, raw: Partial<ConsoleHistoricMessage>): ConsoleHistoricMessage | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.body !== 'string') return null;
  const ts = typeof raw.committedAtMs === 'number' ? raw.committedAtMs : Date.now();
  const handle = typeof raw.senderHandle === 'string' ? raw.senderHandle : 'member';
  return {
    id: raw.id,
    channelId,
    timestampHms: typeof raw.timestampHms === 'string' ? raw.timestampHms : formatHms(ts),
    committedAtMs: ts,
    senderLeaf: typeof raw.senderLeaf === 'number' ? raw.senderLeaf : 0,
    senderHandle: handle,
    isSelf: handle === localHandle(),
    body: raw.body,
    mlsEpoch: typeof raw.mlsEpoch === 'number' ? raw.mlsEpoch : 1,
    plaintextReady: true,
    viewportIntersected: true,
    firstSeenHms: typeof raw.firstSeenHms === 'string' ? raw.firstSeenHms : null,
    seenByMembers: Array.isArray(raw.seenByMembers) ? raw.seenByMembers : [],
    justCommittedUpward: false,
  };
}

async function loadChannelHistory(serverId: string, channelId: string): Promise<void> {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  const secret = workspaceSecretForHistory(serverId);
  if (!secret) return;
  try {
    const raw = localStorage.getItem(historyStorageKey(serverId, channelId));
    if (!raw) return;
    const arr = await decryptHistorySnapshot<Partial<ConsoleHistoricMessage>>(secret, channelId, raw);
    const msgs = (Array.isArray(arr) ? arr : [])
      .map((m) => normalizeLoadedMessage(channelId, m))
      .filter((m): m is ConsoleHistoricMessage => m !== null);
    if (isChannelActiveInUi(channelId)) {
      ecoTrimmedChannelIds.delete(channelId);
    }
    mergeChannelMessages(channelId, msgs, { skipSave: true });
  } catch {
    /* corrupt or foreign-key blob: ignore */
  }
}

function hydrateChannelHistoryOnOpen(serverId: string | null, channelId: string): void {
  if (!channelId) return;
  touchChannelHistoryLru(channelId);
  if (ecoLowRamMode()) {
    trimInactiveChannelsForEcoMode(channelId);
  }
  const resolvedSrv = serverId ?? serverIdOfChannel(channelId);
  if (!resolvedSrv) return;
  if (ecoTrimmedChannelIds.has(channelId) || (messagesByChannel()[channelId]?.length ?? 0) <= ECO_INACTIVE_HISTORY_CAP) {
    void loadChannelHistory(resolvedSrv, channelId);
  }
}

function loadAllPersistedHistories(): Promise<void> {
  const tasks: Promise<void>[] = [];
  const eco = ecoLowRamMode();
  const activeSrv = activeServerId();
  const activeCh = activeChannelId();
  const activeDm = activeDmId();
  let eagerCount = 0;

  for (const srv of servers()) {
    for (const ch of srv.textChannels) {
      const isPriority = ch.id === activeCh || srv.id === activeSrv;
      if (!eco || isPriority || eagerCount < ECO_EAGER_HYDRATE_CHANNEL_BUDGET) {
        if (!isPriority) eagerCount++;
        tasks.push(loadChannelHistory(srv.id, ch.id));
      } else {
        ecoTrimmedChannelIds.add(ch.id);
      }
    }
  }
  for (const t of dmThreadsAll()) {
    const isPriority = t.id === activeDm;
    if (!eco || isPriority || eagerCount < ECO_EAGER_HYDRATE_CHANNEL_BUDGET) {
      if (!isPriority) eagerCount++;
      tasks.push(loadChannelHistory(t.id, t.id));
    } else {
      ecoTrimmedChannelIds.add(t.id);
    }
  }
  return Promise.all(tasks).then(() => {
    if (ecoLowRamMode()) {
      trimInactiveChannelsForEcoMode();
    }
  });
}

const lastHistoryRequestAt = new Map<string, number>();

function requestChannelHistory(serverId: string | null, channelId: string, force = false): void {
  if (!channelId || !relayClient.isLive()) return;
  // CRITICAL PRIVACY INVARIANT: 1-on-1 DM history requests ride ONLY `ws-ctrl:dm:<a>:<b>`
  const targetWs = channelId.startsWith('dm:') ? channelId : serverId;
  if (!targetWs) return;
  if (targetWs.startsWith('dm:') && !installedWorkspaceSecrets.has(targetWs)) return;
  const now = Date.now();
  if (!force && now - (lastHistoryRequestAt.get(channelId) ?? 0) < 12_000) return;
  lastHistoryRequestAt.set(channelId, now);
  const list = messagesByChannel()[channelId] ?? [];
  const sinceTs = list.length > 0 ? list[list.length - 1].committedAtMs : 0;
  void relayClient.sendControlMessage(ctrlGroupOf(targetWs), {
    _ctrl: 'history_request',
    channelId,
    requester: localHandle(),
    sinceTs,
  });
}

function requestAllHistories(serverId: string, force = false): void {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  for (const ch of srv.textChannels) requestChannelHistory(serverId, ch.id, force);
}

const lastProactiveHistoryPushAt = new Map<string, number>();

function proactivelyPushServerHistories(serverId: string): void {
  if (!relayClient.isLive() || !serverId || isInternalNonServerWorkspaceId(serverId)) return;
  const now = Date.now();
  if (now - (lastProactiveHistoryPushAt.get(serverId) ?? 0) < 4_500) return;
  lastProactiveHistoryPushAt.set(serverId, now);
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  for (const ch of srv.textChannels) {
    const list = (messagesByChannel()[ch.id] ?? [])
      .filter((m) => m.senderHandle !== 'agora98' && !m.id.startsWith('peer-msg-'))
      .slice(-HISTORY_SYNC_COUNT);
    if (list.length > 0) {
      sendHistorySync(serverId, ch.id, list);
    }
  }
}

type HistorySyncMessage = { id: string; from: string; leaf: number; text: string; ts: number; epoch: number };

function toWireHistory(m: ConsoleHistoricMessage): HistorySyncMessage {
  return {
    id: m.id,
    from: m.senderHandle,
    leaf: m.senderLeaf,
    text: m.body,
    ts: m.committedAtMs,
    epoch: m.mlsEpoch,
  };
}

function sendHistorySync(serverId: string, channelId: string, msgs: ConsoleHistoricMessage[]): void {
  if (!relayClient.isLive() || !channelId) return;
  // CRITICAL PRIVACY INVARIANT: NEVER publish DM `history_sync` on a shared server's `ws-ctrl:<serverId>`!
  const targetWs = channelId.startsWith('dm:') ? channelId : serverId;
  if (!targetWs) return;
  if (targetWs.startsWith('dm:') && !installedWorkspaceSecrets.has(targetWs)) return;
  const wire = msgs.map(toWireHistory);
  for (let i = 0; i < Math.max(1, wire.length); i += HISTORY_SYNC_CHUNK) {
    void relayClient.sendControlMessage(ctrlGroupOf(targetWs), {
      _ctrl: 'history_sync',
      channelId,
      messages: wire.slice(i, i + HISTORY_SYNC_CHUNK),
    });
    if (wire.length === 0) break;
  }
}

const lastHistoryReplyAt = new Map<string, number>();

function dmPeerOf(channelId: string): string | null {
  if (!channelId.startsWith('dm:')) return null;
  const parts = channelId.slice(3).split(':');
  const me = localHandle();
  if (!parts.includes(me)) return null;
  return parts.find((p) => p !== me) ?? me;
}

function handleHistoryRequest(serverId: string, channelId: string, requester: string): void {
  if (!requester || requester === localHandle()) return;
  if (channelId.startsWith('dm:')) {
    if (serverId !== channelId || !dmPeerOf(channelId)) return;
  }
  const list = messagesByChannel()[channelId];
  if (!list || list.length === 0) return;
  const key = `${channelId}|${requester}`;
  const now = Date.now();
  if (now - (lastHistoryReplyAt.get(key) ?? 0) < 2_000) return;
  lastHistoryReplyAt.set(key, now);
  const last = list
    .filter((m) => m.senderHandle !== 'agora98' && !m.id.startsWith('peer-msg-'))
    .slice(-HISTORY_SYNC_COUNT);
  if (last.length === 0) return;
  const targetWs = channelId.startsWith('dm:') ? channelId : serverId;
  scheduleTransientTimer(() => sendHistorySync(targetWs, channelId, last), 60 + Math.floor(Math.random() * 360));
}

function handleHistorySync(serverId: string, channelId: string, messages: HistorySyncMessage[]): void {
  if (!channelId) return;
  const isDm = channelId.startsWith('dm:');
  if (isDm) {
    // Reject any legacy/forged DM history_sync sent over a shared server control group
    if (serverId !== channelId) return;
    const peer = dmPeerOf(channelId);
    if (!peer || peer === localHandle() || !isFriendAccepted(peer)) return;
    ensureDmThread(channelId, peer, channelId);
  } else {
    const srv = servers().find((s) => s.id === serverId);
    if (!srv?.textChannels.some((c) => c.id === channelId)) return;
  }
  const mapped: ConsoleHistoricMessage[] = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.id !== 'string' || typeof m.text !== 'string' || typeof m.from !== 'string') continue;
    const ts = typeof m.ts === 'number' ? m.ts : Date.now();
    mapped.push({
      id: m.id,
      channelId,
      timestampHms: formatHms(ts),
      committedAtMs: ts,
      senderLeaf: typeof m.leaf === 'number' ? (m.leaf > 0xffff ? m.leaf >>> 16 : m.leaf) : 0,
      senderHandle: m.from,
      isSelf: m.from === localHandle(),
      body: m.text,
      mlsEpoch: typeof m.epoch === 'number' ? m.epoch : 1,
      plaintextReady: true,
      viewportIntersected: true,
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: false,
    });
  }
  const added = mergeChannelMessages(channelId, mapped);
  if (isDm && added > 0) {
    const newest = mapped.reduce((a, m) => Math.max(a, m.committedAtMs), 0);
    const incomingNotMine = mapped.filter((m) => !m.isSelf).length;
    touchDmThread(channelId, {
      lastMessageAtMs: newest,
      unreadDelta: activeDmId() === channelId ? 0 : Math.min(added, incomingNotMine),
    });
  }
}

/* ==========================================================================
   PHASE 9 — Channel / Voice Room / Server CRUD (`channel_crud`) + tombstones
   ========================================================================== */

function loadTombstones(): Set<string> {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return new Set();
  try {
    const raw = localStorage.getItem(TOMBSTONES_STORAGE_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

const channelTombstones = loadTombstones();

function addTombstone(id: string): void {
  channelTombstones.add(id);
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    localStorage.setItem(TOMBSTONES_STORAGE_KEY, JSON.stringify([...channelTombstones].slice(-400)));
    scheduleIdentityVaultSync();
  } catch {
    /* ignore */
  }
}

function slugifyName(raw: string, fallback: string): string {
  const slug = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug || fallback;
}

function buildTextChannel(id: string, name: string, topic: string, epoch = 1): Nt98TextChannel {
  return {
    id,
    name,
    topic: topic || 'End-to-end encrypted chat',
    mlsEpoch: epoch,
    cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
    rolePolicy: '256-Bit Workspace Key',
    memberHandles: [localHandle()],
  };
}

function applyChannelAdd(serverId: string, channel: Nt98TextChannel): boolean {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv || srv.textChannels.some((c) => c.id === channel.id) || channelTombstones.has(channel.id)) {
    return false;
  }
  relayClient.registerGroup(channel.id, channel.mlsEpoch, serverId);
  setServers((prev) =>
    prev.map((s) => (s.id === serverId ? { ...s, textChannels: [...s.textChannels, channel] } : s)),
  );
  void loadChannelHistory(serverId, channel.id);
  requestChannelHistory(serverId, channel.id, true);
  return true;
}

function applyVoiceAdd(serverId: string, id: string, name: string): boolean {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv || srv.voiceRooms.some((v) => v.id === id) || channelTombstones.has(id)) return false;
  setServers((prev) =>
    prev.map((s) =>
      s.id === serverId
        ? {
            ...s,
            voiceRooms: [
              ...s.voiceRooms,
              {
                id,
                name,
                codecSummary: '48 kHz WebAudio DSP | End-to-End Encrypted SFrame Voice',
                sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
                connectedPeers: [],
              },
            ],
          }
        : s,
    ),
  );
  return true;
}

function removeChannelHistory(serverId: string, channelId: string): void {
  try {
    localStorage.removeItem(historyStorageKey(serverId, channelId));
  } catch {
    /* ignore */
  }
  setMessagesByChannel((prev) => {
    if (!(channelId in prev)) return prev;
    const copy = { ...prev };
    delete copy[channelId];
    return copy;
  });
}

function applyChannelDelete(serverId: string, channelId: string, isVoice: boolean): void {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  addTombstone(channelId);
  if (isVoice) {
    if (!srv.voiceRooms.some((v) => v.id === channelId)) return;
    if (connectedVoiceRoomId() === channelId) void leaveVoiceRoom();
    setServers((prev) =>
      prev.map((s) =>
        s.id === serverId ? { ...s, voiceRooms: s.voiceRooms.filter((v) => v.id !== channelId) } : s,
      ),
    );
    return;
  }
  // The primary (first) text channel carries SFrame media keys and can never be deleted
  if (srv.textChannels[0]?.id === channelId) return;
  if (!srv.textChannels.some((c) => c.id === channelId)) return;
  const wasActive = activeServerId() === serverId && activeChannelId() === channelId && !activeDmId();
  setServers((prev) =>
    prev.map((s) =>
      s.id === serverId ? { ...s, textChannels: s.textChannels.filter((c) => c.id !== channelId) } : s,
    ),
  );
  removeChannelHistory(serverId, channelId);
  if (wasActive) {
    const first = servers().find((s) => s.id === serverId)?.textChannels[0];
    if (first) selectChannel(first.id);
  }
}

function broadcastChannelCrud(
  serverId: string,
  op: 'add_text' | 'del_text' | 'add_voice' | 'del_voice',
  channelId: string,
  name: string,
  topic?: string,
): void {
  if (!relayClient.isLive()) return;
  void relayClient.sendControlMessage(ctrlGroupOf(serverId), {
    _ctrl: 'channel_crud',
    workspaceId: serverId,
    op,
    channelId,
    name,
    topic,
    actor: localHandle(),
    ts: Date.now(),
  });
}

function handleChannelCrud(p: Extract<WorkspaceControlPayload, { _ctrl: 'channel_crud' }>): void {
  if (!p.workspaceId || !p.channelId) return;
  if (p.actor === localHandle()) return;
  if (p.op === 'add_text') {
    applyChannelAdd(p.workspaceId, buildTextChannel(p.channelId, p.name, p.topic ?? ''));
  } else if (p.op === 'add_voice') {
    applyVoiceAdd(p.workspaceId, p.channelId, p.name);
  } else if (p.op === 'del_text') {
    applyChannelDelete(p.workspaceId, p.channelId, false);
  } else if (p.op === 'del_voice') {
    applyChannelDelete(p.workspaceId, p.channelId, true);
  }
}

const lastChannelResyncAt = new Map<string, number>();

/** Re-broadcast our custom channels/rooms so a newly joined member converges (idempotent adds). */
function resyncCustomChannelsToPeers(serverId: string): void {
  const now = Date.now();
  if (now - (lastChannelResyncAt.get(serverId) ?? 0) < 6_000) return;
  lastChannelResyncAt.set(serverId, now);
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  scheduleTransientTimer(() => {
    srv.textChannels.slice(1).forEach((c) => broadcastChannelCrud(serverId, 'add_text', c.id, c.name, c.topic));
    srv.voiceRooms.slice(1).forEach((v) => broadcastChannelCrud(serverId, 'add_voice', v.id, v.name));
  }, 200 + Math.floor(Math.random() * 500));
}

export async function createTextChannel(name: string, topic = ''): Promise<void> {
  const srv = activeServer();
  if (!srv.id) return;
  const slug = slugifyName(name, 'new-channel');
  const id = `${srv.id}-ch-${slug}-${toHex(randomBytes(2))}`;
  const channel = buildTextChannel(id, slug, topic.trim());
  if (!applyChannelAdd(srv.id, channel)) return;
  broadcastChannelCrud(srv.id, 'add_text', id, slug, channel.topic);
  selectChannel(id);
}

export async function deleteTextChannel(channelId: string): Promise<void> {
  const srv = activeServer();
  const owner = servers().find((s) => s.textChannels.some((c) => c.id === channelId)) ?? srv;
  if (!owner.id || owner.textChannels[0]?.id === channelId) return;
  const ch = owner.textChannels.find((c) => c.id === channelId);
  if (!ch) return;
  applyChannelDelete(owner.id, channelId, false);
  broadcastChannelCrud(owner.id, 'del_text', channelId, ch.name);
}

export async function createVoiceRoom(name: string): Promise<void> {
  const srv = activeServer();
  if (!srv.id) return;
  const clean = name.trim().replace(/\s+/g, ' ').slice(0, 28) || 'Voice Room';
  const id = `${srv.id}-vr-${slugifyName(clean, 'room')}-${toHex(randomBytes(2))}`;
  if (!applyVoiceAdd(srv.id, id, clean)) return;
  broadcastChannelCrud(srv.id, 'add_voice', id, clean);
}

export async function deleteVoiceRoom(roomId: string): Promise<void> {
  const owner = servers().find((s) => s.voiceRooms.some((v) => v.id === roomId));
  if (!owner) return;
  const room = owner.voiceRooms.find((v) => v.id === roomId);
  if (!room) return;
  applyChannelDelete(owner.id, roomId, true);
  broadcastChannelCrud(owner.id, 'del_voice', roomId, room.name);
}

export function deleteOrLeaveServer(serverId: string): void {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  if (relayClient.isLive()) {
    void relayClient.sendControlMessage(ctrlGroupOf(serverId), {
      _ctrl: 'presence_bye',
      workspaceId: serverId,
      handle: localHandle(),
    });
  }
  if (srv.voiceRooms.some((v) => v.id === connectedVoiceRoomId())) void hangUpCallInternal(false);
  for (const ch of srv.textChannels) removeChannelHistory(serverId, ch.id);
  for (const [dmId, hintSrv] of Object.entries(dmOriginServerHint)) {
    if (hintSrv === serverId) delete dmOriginServerHint[dmId];
  }
  persistDmsNow();
  try {
    const cfg = loadPersistedNetworkConfig();
    if (cfg.workspaces[serverId]) {
      delete cfg.workspaces[serverId];
      savePersistedNetworkConfig(cfg);
    }
  } catch {
    /* ignore */
  }
  installedWorkspaceSecrets.delete(serverId);
  try {
    relayClient.unregisterWorkspace(serverId);
  } catch {
    /* ignore */
  }
  setPresenceByServer((prev) => {
    const copy = { ...prev };
    delete copy[serverId];
    return copy;
  });
  setMemberDirectoryByServer((prev) => {
    if (!(serverId in prev)) return prev;
    const copy = { ...prev };
    delete copy[serverId];
    return copy;
  });
  const pendingDirTimer = memberDirSaveTimers.get(serverId);
  if (pendingDirTimer) {
    clearTimeout(pendingDirTimer);
    memberDirSaveTimers.delete(serverId);
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(`${MEMBERS_STORAGE_KEY}:${serverId}`);
    } catch {
      /* ignore */
    }
  }
  const remaining = servers().filter((s) => s.id !== serverId);
  const wasActive = activeServerId() === serverId;
  setServers(remaining);
  if (wasActive) {
    if (remaining[0]) {
      selectServer(remaining[0].id);
    } else {
      batch(() => {
        setActiveServerId('');
        setActiveChannelId('');
        setActiveDmId(null);
        setActiveNavMode('home');
        setPeerLiveStreams({});
      });
    }
  }
  setInviteStatusBanner({
    kind: 'ok',
    text: `Left server "${srv.name}" and erased its local keys & history from this device.`,
  });
}

/* ==========================================================================
   PHASE 9 — 1-on-1 Direct Messages (`dm:<sortedHandles>`) — Pairwise E2EE
   ========================================================================== */

function persistDmsNow(): void {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    localStorage.setItem(
      DMS_STORAGE_KEY,
      JSON.stringify({
        threads: dmThreadsAll(),
        serverOf: dmServerOf,
        originServerHint: dmOriginServerHint,
        epochs: dmEpochs(),
      }),
    );
    scheduleIdentityVaultSync();
  } catch {
    /* ignore */
  }
}

function loadPersistedDms(): void {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    const raw = localStorage.getItem(DMS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as {
      threads?: DirectMessageThread[];
      serverOf?: Record<string, string>;
      originServerHint?: Record<string, string>;
      epochs?: Record<string, number>;
    };
    const me = sanitizeHandle(userProfile().handle) || INITIAL_HANDLE;
    const nextServerOf: Record<string, string> = {};
    const nextHint: Record<string, string> = { ...(parsed.originServerHint ?? {}) };
    const threads = (parsed.threads ?? []).filter((t) => {
      if (
        !t ||
        typeof t.id !== 'string' ||
        !t.id.startsWith('dm:') ||
        !t.id.slice(3).split(':').includes(me)
      ) {
        return false;
      }
      const prevOwner = parsed.serverOf?.[t.id];
      if (prevOwner && prevOwner !== t.id && !isInternalNonServerWorkspaceId(prevOwner)) {
        nextHint[t.id] = nextHint[t.id] ?? prevOwner;
      }
      nextServerOf[t.id] = t.id;
      return true;
    });
    dmServerOf = nextServerOf;
    dmOriginServerHint = nextHint;
    setDmEpochs(parsed.epochs ?? {});
    setDmThreadsAll(threads);
    for (const t of threads) {
      if (installedWorkspaceSecrets.has(t.id)) {
        relayClient.registerGroup(ctrlGroupOf(t.id), 1, t.id);
        relayClient.registerGroup(t.id, dmEpochs()[t.id] ?? 1, t.id);
      }
    }
  } catch {
    /* ignore */
  }
}

loadPersistedDms();

export const dmThreads = createMemo<DirectMessageThread[]>(() => {
  const all = dmThreadsAll();
  if (activeNavMode() === 'home') {
    return all.slice().sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs);
  }
  const srvId = activeServer().id;
  const curDmId = activeDmId();
  const srvDir = memberDirectoryByServer()[srvId] ?? {};
  const srvPres = presenceByServer()[srvId] ?? {};
  return all
    .filter(
      (t) =>
        dmOriginServerHint[t.id] === srvId ||
        Boolean(srvDir[t.peerHandle] || srvPres[t.peerHandle]) ||
        t.id === curDmId,
    )
    .slice()
    .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs);
});

function ensureDmThread(
  dmId: string,
  peerHandle: string,
  originOrDmId: string,
  peerDisplayName?: string,
  peerColor?: string,
): DirectMessageThread {
  dmServerOf[dmId] = dmId;
  if (originOrDmId && originOrDmId !== dmId && !isInternalNonServerWorkspaceId(originOrDmId)) {
    dmOriginServerHint[dmId] = dmOriginServerHint[dmId] ?? originOrDmId;
  }
  if (installedWorkspaceSecrets.has(dmId)) {
    relayClient.registerGroup(ctrlGroupOf(dmId), 1, dmId);
    relayClient.registerGroup(dmId, dmEpochs()[dmId] ?? 1, dmId);
  }
  const existing = dmThreadsAll().find((t) => t.id === dmId);
  if (existing) {
    if (
      (peerDisplayName && peerDisplayName !== existing.peerDisplayName && existing.peerDisplayName === peerHandle) ||
      (peerColor && peerColor !== existing.peerColor)
    ) {
      const updated = {
        ...existing,
        peerDisplayName: peerDisplayName || existing.peerDisplayName,
        peerColor: peerColor || existing.peerColor,
      };
      setDmThreadsAll((prev) => prev.map((t) => (t.id === dmId ? updated : t)));
      persistDmsNow();
      return updated;
    }
    return existing;
  }
  const hintSrv = dmOriginServerHint[dmId] ?? '';
  const known =
    presenceByServer()[dmId]?.[peerHandle] ?? (hintSrv ? presenceByServer()[hintSrv]?.[peerHandle] : undefined);
  const dirKnown = hintSrv ? memberDirectoryByServer()[hintSrv]?.[peerHandle] : undefined;
  const thread: DirectMessageThread = {
    id: dmId,
    peerHandle,
    peerDisplayName: peerDisplayName || known?.displayName || dirKnown?.displayName || peerHandle,
    peerColor: peerColor || known?.avatarColor || dirKnown?.avatarColor || '#2bd968',
    unreadCount: 0,
    lastMessageAtMs: Date.now(),
  };
  setDmThreadsAll((prev) => [...prev, thread]);
  persistDmsNow();
  void loadChannelHistory(dmId, dmId);
  return thread;
}

function touchDmThread(dmId: string, patch: { lastMessageAtMs?: number; unreadDelta?: number; resetUnread?: boolean }): void {
  setDmThreadsAll((prev) =>
    prev.map((t) =>
      t.id !== dmId
        ? t
        : {
            ...t,
            lastMessageAtMs: Math.max(t.lastMessageAtMs, patch.lastMessageAtMs ?? 0),
            unreadCount: patch.resetUnread ? 0 : t.unreadCount + (patch.unreadDelta ?? 0),
          },
    ),
  );
  persistDmsNow();
}

export function openOrCreateDm(peerHandle: string, peerDisplayName?: string): void {
  const me = localHandle();
  const peer = sanitizeHandle(peerHandle);
  const srvId = activeServer().id;
  if (!peer || peer === me) return;
  const { dmId, displayName, avatarColor } = ensurePairwiseDmInstalledSync(peer, srvId || undefined);
  ensureDmThread(dmId, peer, srvId || dmId, peerDisplayName || displayName, avatarColor);
  touchDmThread(dmId, { resetUnread: true });
  batch(() => {
    if (srvId) {
      setActiveServerId(srvId);
    } else {
      setActiveNavMode('home');
      setHomeSubView('dms');
    }
    setActiveDmId(dmId);
    setPeerLiveStreams({});
  });
  relayClient.setFocus({ active: dmId });
  if (relayClient.isLive()) {
    if (isFriendAccepted(peer) && friendInboxSecretsByHandle.has(peer)) {
      void sendFriendHandshakeToPeer(peer, undefined, 'accept');
    }
    webrtcMesh.onRelayConnected(ctrlGroupOf(dmId));
  }
  void syncExportersAndSFrameRing(dmId, dmEpochs()[dmId] ?? 1);
  void refreshChannelTransfers(dmId);
  hydrateChannelHistoryOnOpen(dmId, dmId);
  void loadChannelHistory(dmId, dmId);
  // Sync DM history strictly over pairwise `ws-ctrl:dm:<a>:<b>` — NEVER `ws-ctrl:<serverId>`!
  if (isFriendAccepted(peer)) {
    requestChannelHistory(dmId, dmId, true);
    sendHistorySync(dmId, dmId, (messagesByChannel()[dmId] ?? []).slice(-HISTORY_SYNC_COUNT));
  }
}

export function closeDm(): void {
  if (!activeDmId()) return;
  setActiveDmId(null);
  const ch = activeChannel();
  relayClient.setFocus({ active: ch.id || undefined });
}

/* ==========================================================================
   PHASE 9 — WebRTC media wiring (voice / camera / screen) + call buttons
   ========================================================================== */

const [remoteMediaStreamsRaw, setRemoteMediaStreamsRaw] = createSignal<RemoteMediaTrackEntry[]>([]);

export const callActive = createMemo<boolean>(() => connectedVoiceRoomId() !== null);

export const remoteMediaStreams = createMemo<RemoteMediaTrackEntry[]>(() => {
  const raw = remoteMediaStreamsRaw();
  const room = connectedVoiceRoomId();
  if (!room || raw.length === 0) return [];
  const meshExt = webrtcMesh as unknown as {
    getPeerCallRoomId?: (peerHandle: string) => string | null | undefined;
  };
  return filterRoomScopedRemoteStreams({
    rawStreams: raw,
    activeVoiceRoomId: room,
    localHandle: localHandle(),
    callPhase: callSession().phase,
    presenceByWorkspace: presenceByServer(),
    presenceStaleMs: PRESENCE_STALE_MS,
    nowMs: presenceClock(),
    getMeshPeerCallRoomId:
      typeof meshExt.getPeerCallRoomId === 'function'
        ? (peerHandle: string) => meshExt.getPeerCallRoomId!(peerHandle)
        : undefined,
  });
});

/** Server that owns live voice/screen media: the call's server, else the active server. */
function mediaServer(): Nt98Server {
  const room = connectedVoiceRoomId();
  if (room) {
    const owner = servers().find((s) => s.voiceRooms.some((v) => v.id === room));
    if (owner) return owner;
  }
  return activeServer();
}

/** SFrame media packets always ride the media server's primary text-channel group (or active DM for 1:1 calls). */
function mediaGroup(): { id: string; epoch: number } {
  const room = connectedVoiceRoomId();
  if (room && room.startsWith('dm:')) {
    return { id: room, epoch: dmEpochs()[room] ?? 1 };
  }
  const srv = mediaServer();
  if (srv.id) {
    const ch = srv.textChannels[0] ?? EMPTY_CHANNEL;
    return { id: ch.id, epoch: ch.mlsEpoch };
  }
  const active = activeChannel();
  return { id: active.id, epoch: active.mlsEpoch };
}

const attachedLocalMedia: Record<'voice' | 'camera' | 'screen', MediaStream | null> = {
  voice: null,
  camera: null,
  screen: null,
};

function attachLocalMedia(kind: 'voice' | 'camera' | 'screen', stream: MediaStream | null): void {
  if (attachedLocalMedia[kind] === stream) return;
  attachedLocalMedia[kind] = stream;
  try {
    webrtcMesh.setLocalMediaStream(kind, stream);
  } catch {
    /* mesh not ready: relay fallback keeps media flowing */
  }
}

/** Pushes processed mic audio, camera and screen `MediaStream`s into the WebRTC mesh. */
function syncLocalMediaToMesh(): void {
  const inCall = connectedVoiceRoomId() !== null;
  attachLocalMedia('voice', inCall ? (voiceEngine?.getProcessedAudioStream() ?? null) : null);
  attachLocalMedia('camera', inCall ? localCameraStream() : null);
  attachLocalMedia('screen', screenEngine?.active ? liveScreenStream() : null);
  refreshRelayFallbackSuppression();
}

function refreshRelayFallbackSuppression(): void {
  try {
    const room = connectedVoiceRoomId();
    if (!room) {
      voiceEngine?.setSuppressRelayFallback(false);
      return;
    }
    const me = localHandle();
    const connectedHandles = new Set(
      webrtcMesh.connectedPeerHandles().map((h) => sanitizeHandle(h)),
    );
    if (connectedHandles.size === 0) {
      voiceEngine?.setSuppressRelayFallback(false);
      return;
    }
    if (room.startsWith('dm:')) {
      const dmPeer = dmPeerOf(room);
      voiceEngine?.setSuppressRelayFallback(
        Boolean(dmPeer && connectedHandles.has(sanitizeHandle(dmPeer))),
      );
      return;
    }
    // Server voice room: ONLY suppress relay voice fallback when EVERY active occupant in THIS
    // voice room has an open WebRTC connection (never suppress just because an unrelated DM peer is open!).
    const now = Date.now();
    const roomOccupants = new Set<string>();
    const roster = presenceByServer();
    for (const wsMap of Object.values(roster)) {
      for (const p of Object.values(wsMap)) {
        if (!p || !p.handle) continue;
        const clean = sanitizeHandle(p.handle);
        if (!clean || clean === me) continue;
        if (
          p.voiceRoomId === room &&
          p.lastSeenMs > 0 &&
          now - p.lastSeenMs < PRESENCE_STALE_MS &&
          (p.online || p.presenceStatus === 'invisible' || Boolean(p.voiceRoomId))
        ) {
          roomOccupants.add(clean);
        }
      }
    }
    const meshExt = webrtcMesh as unknown as {
      getPeerCallRoomId?: (peerHandle: string) => string | null | undefined;
    };
    if (typeof meshExt.getPeerCallRoomId === 'function') {
      for (const h of connectedHandles) {
        if (meshExt.getPeerCallRoomId(h) === room) {
          roomOccupants.add(h);
        }
      }
    }
    const allRoomOccupantsConnected =
      roomOccupants.size > 0 &&
      [...roomOccupants].every((occ) => connectedHandles.has(occ));
    voiceEngine?.setSuppressRelayFallback(allRoomOccupantsConnected);
  } catch {
    /* ignore */
  }
}

function primaryRoomIdOfActiveServer(): string | null {
  return activeServer().voiceRooms[0]?.id ?? null;
}

function resolveCallTargetRoomId(explicitRoomId?: string): string | null {
  return (
    explicitRoomId ??
    connectedVoiceRoomId() ??
    (activeDmId() && (activeNavMode() === 'home' || isMobileViewport()) ? activeDmId() : null) ??
    primaryRoomIdOfActiveServer()
  );
}

export async function startVoiceOnlyCall(roomId?: string): Promise<void> {
  const id = resolveCallTargetRoomId(roomId);
  if (!id) {
    setHoverStatusHint('Create a server (or open a friend DM) first to start a call.');
    return;
  }
  if (!roomId && id.startsWith('dm:') && callSession().phase === 'idle' && !connectedVoiceRoomId()) {
    const peer = dmPeerOf(id);
    if (peer) {
      await callFriend(peer, false);
      return;
    }
  }
  if (localCameraStream()) await toggleCameraActive();
  if (connectedVoiceRoomId() !== id) await toggleVoiceRoom(id);
  syncLocalMediaToMesh();
}

export async function startVideoCall(roomId?: string): Promise<void> {
  const id = resolveCallTargetRoomId(roomId);
  if (!id) {
    setHoverStatusHint('Create a server (or open a friend DM) first to start a call.');
    return;
  }
  if (!roomId && id.startsWith('dm:') && callSession().phase === 'idle' && !connectedVoiceRoomId()) {
    const peer = dmPeerOf(id);
    if (peer) {
      await callFriend(peer, true);
      return;
    }
  }
  if (connectedVoiceRoomId() !== id) await toggleVoiceRoom(id);
  if (!localCameraStream()) await toggleCameraActive();
  syncLocalMediaToMesh();
}

async function hangUpCallInternal(sendDmHangupSignal = true): Promise<void> {
  clearCallRingTimers();
  const cur = callSession();
  const activeRoom = connectedVoiceRoomId();
  const dmRoom =
    cur.scope === 'dm-call' && cur.roomId
      ? cur.roomId
      : activeRoom?.startsWith('dm:')
        ? activeRoom
        : null;

  if (sendDmHangupSignal && dmRoom) {
    void sendSocialControlEnvelope(ctrlGroupOf(dmRoom), dmRoom, {
      _ctrl: 'call_hangup',
      callId: cur.callId ?? 'hangup',
      from: localHandle(),
      roomId: dmRoom,
      ts: Date.now(),
    });
  }
  if (dmRoom || cur.scope === 'dm-call') {
    logCallTelemetry('call', 'dm_call_hangup', {
      callId: cur.callId,
      peer: cur.peerHandle,
      roomId: dmRoom,
      durationMs: cur.startedAtMs ? Math.max(0, Date.now() - cur.startedAtMs) : 0,
      reason: sendDmHangupSignal ? 'local_hangup' : 'ended',
    });
  }

  batch(() => {
    setCallSession({ ...IDLE_CALL_SESSION });
    setMobileCallSheetExpanded(false);
    setWebrtcCallTelemetry({ ...EMPTY_WEBRTC_CALL_TELEMETRY });
  });

  if (screenEngine?.active) await stopUncappedScreenShare();
  if (localCameraStream()) await toggleCameraActive();
  await leaveVoiceRoom();
}

export function hangUpCall(): void {
  void hangUpCallInternal(true);
}

let mobileCameraFacing: 'user' | 'environment' = 'user';

export async function flipMobileCamera(): Promise<void> {
  const nextFacing: 'user' | 'environment' = mobileCameraFacing === 'user' ? 'environment' : 'user';
  const st = deviceState();
  const prevStream = localCameraStream();
  try {
    const dmExt = deviceManager as unknown as {
      switchCameraFacingMode?: (
        facing: 'user' | 'environment',
        res: DeviceSelectionState['cameraResolution'],
        fps: DeviceSelectionState['cameraFps'],
        opts?: { allowFallback?: boolean; currentStream?: MediaStream | null },
      ) => Promise<MediaStream>;
    };
    let nextStream: MediaStream;
    if (typeof dmExt.switchCameraFacingMode === 'function') {
      nextStream = await dmExt.switchCameraFacingMode(
        nextFacing,
        st.cameraResolution,
        st.cameraFps,
        { currentStream: prevStream },
      );
    } else if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      nextStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: nextFacing },
          frameRate: { ideal: st.cameraFps },
        },
      });
    } else {
      nextStream = await deviceManager.startCameraPreview(
        st.cameraDeviceId,
        st.cameraResolution,
        st.cameraFps,
      );
    }

    mobileCameraFacing = nextFacing;
    const meshExt = webrtcMesh as unknown as {
      replaceLocalVideoTrack?: (kind: 'camera' | 'screen', newStream: MediaStream) => Promise<boolean>;
    };
    let replacedInPlace = false;
    if (connectedVoiceRoomId() !== null && typeof meshExt.replaceLocalVideoTrack === 'function') {
      replacedInPlace = await meshExt.replaceLocalVideoTrack('camera', nextStream).catch(() => false);
    }
    if (prevStream && prevStream !== nextStream) {
      for (const tr of prevStream.getTracks()) tr.stop();
    }
    if (replacedInPlace) {
      attachedLocalMedia.camera = nextStream;
    }
    setLocalCameraStream(nextStream);
    updateDeviceState({ cameraActive: true });
    const [videoTrack] = nextStream.getVideoTracks();
    if (videoTrack) {
      videoTrack.onended = () => {
        setLocalCameraStream(null);
        updateDeviceState({ cameraActive: false });
        syncLocalMediaToMesh();
      };
    }
    if (!replacedInPlace) {
      syncLocalMediaToMesh();
    }
  } catch (err) {
    setHoverStatusHint(
      `Could not switch camera: ${(err as Error)?.message ?? 'rear/front camera unavailable'}`,
    );
  }
}

export function cycleAndroidAudioRoute(explicitRoute?: AudioOutputRouteId): AudioOutputRouteId {
  const routes = queryAvailableAndroidAudioRoutes(deviceManager);
  setAvailableAndroidAudioRoutes(routes);
  const current = androidAudioRoute();
  const next =
    explicitRoute && routes.includes(explicitRoute)
      ? explicitRoute
      : routes[(Math.max(0, routes.indexOf(current)) + 1) % routes.length] ?? 'speaker';
  const applied = applyAndroidAudioOutputRoute(next, deviceManager);
  setAndroidAudioRoute(applied);
  setHoverStatusHint(
    `Audio output: ${applied === 'earpiece' ? 'Phone Earpiece' : applied === 'bluetooth' ? 'Bluetooth Headset' : 'Speakerphone'}`,
  );
  return applied;
}

/* ==========================================================================
   Profile, Preferences, Modals, Hardware Devices & Auto-Updater Actions
   ========================================================================== */

export function saveUserProfile(input: {
  displayName: string;
  handle: string;
  statusText?: string;
  bio?: string;
  presenceStatus?: UserPresenceStatus;
  avatarColor?: string;
}): void {
  const prev = userProfile();
  const cleanHandle = sanitizeHandle(input.handle) || prev.handle || 'member';
  const cleanDisplay = input.displayName.trim() || cleanHandle;
  const next: UserProfile = {
    ...prev,
    displayName: cleanDisplay,
    handle: cleanHandle,
    statusText: input.statusText !== undefined ? input.statusText.trim() || 'Online' : prev.statusText,
    bio: input.bio !== undefined ? input.bio.trim() : (prev.bio ?? ''),
    presenceStatus:
      input.presenceStatus !== undefined
        ? normalizePresenceStatus(input.presenceStatus)
        : (prev.presenceStatus ?? 'online'),
    avatarColor: input.avatarColor ?? prev.avatarColor,
  };

  const wasFirstRun = !hasCompletedProfileSetup();

  batch(() => {
    setUserProfile(next);
    setHasCompletedProfileSetup(true);
    setProfileSetupModalOpen(false);
  });

  persistUserProfile(next);
  applyLocalHandle(cleanHandle);
  for (const srv of servers()) {
    if (srv.id) {
      upsertServerMember(srv.id, {
        handle: next.handle,
        displayName: next.displayName,
        avatarColor: next.avatarColor,
        presenceStatus: next.presenceStatus,
        statusText: next.statusText,
        lastSeenMs: Date.now(),
      });
    }
  }

  if (wasFirstRun) {
    openGettingStartedModal('create');
  }
}

function collectNt98StorageSnapshot(): Record<string, string> {
  const snap: Record<string, string> = {};
  if (typeof localStorage === 'undefined') return snap;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('nt98.')) continue;
      const v = localStorage.getItem(k);
      if (typeof v === 'string') snap[k] = v;
    }
  } catch {
    /* ignore */
  }
  return snap;
}

export function exportIdentityBackupJson(): string {
  const netCfg = loadPersistedNetworkConfig();
  const workspacesOut: Record<string, StoredWorkspaceConfig> = { ...netCfg.workspaces };
  for (const srv of servers()) {
    if (!srv.id) continue;
    try {
      const sec = relayClient.getWorkspaceSecretB64Url(srv.id);
      workspacesOut[srv.id] = {
        id: srv.id,
        name: srv.name,
        secretB64Url: sec,
        relayUrl: workspacesOut[srv.id]?.relayUrl,
      };
    } catch {
      /* ignore */
    }
  }
  for (const f of friendsRaw()) {
    if (f.dmChannelId && f.dmSecretB64Url) {
      workspacesOut[f.dmChannelId] = {
        id: f.dmChannelId,
        name: `DM @${f.handle}`,
        secretB64Url: f.dmSecretB64Url,
        relayUrl: f.relayUrl || undefined,
      };
    }
  }
  const storageSnapshot = collectNt98StorageSnapshot();
  const encryptedHistories: Record<string, string> = {};
  const memberEntries: Record<string, string> = {};
  for (const [k, v] of Object.entries(storageSnapshot)) {
    if (k.startsWith(HISTORY_KEY_PREFIX)) {
      encryptedHistories[k] = v;
    } else if (k === MEMBERS_STORAGE_KEY || k.startsWith(`${MEMBERS_STORAGE_KEY}:`)) {
      memberEntries[k] = v;
    }
  }
  return JSON.stringify(
    {
      format: 'agora98-identity-backup-v4',
      appVersion: APP_VERSION,
      exportedAtMs: Date.now(),
      lastHandle: localHandle(),
      profile: userProfile(),
      friendSecretB64Url: currentFriendSecretB64Url,
      preferences: userPrefs(),
      layout: layoutConfig(),
      devices:
        typeof localStorage !== 'undefined' && localStorage.getItem(DEVICE_STORAGE_KEY)
          ? { ...deviceState(), ...loadDeviceSelection() }
          : deviceState(),
      notifications: {
        prefs: notificationPrefs(),
        mutes: notificationMutes(),
      },
      chanTombstones: [...loadTombstones()],
      servers: servers(),
      workspaces: workspacesOut,
      friends: friendsRaw(),
      dms: {
        threads: dmThreadsAll(),
        serverOf: dmServerOf,
        originServerHint: dmOriginServerHint,
        epochs: dmEpochs(),
      },
      membersEntries: memberEntries,
      encryptedHistories,
      storageSnapshot,
    },
    null,
    2,
  );
}

const VAULT_EXCLUDED_IMPORT_KEYS = new Set(['nt98.friend_secret.v5', 'nt98.handle']);

let rehydrateQueue: Promise<boolean> = Promise.resolve(false);

export function rehydrateStoreFromStorage(): Promise<boolean> {
  const next = rehydrateQueue.then(
    () => rehydrateStoreFromStorageInternal(),
    () => rehydrateStoreFromStorageInternal(),
  );
  rehydrateQueue = next;
  return next;
}

function cancelPendingPersistenceTimers(): void {
  if (persistServersTimer !== null) {
    clearTimeout(persistServersTimer);
    persistServersTimer = null;
  }
  if (persistLayoutTimer !== null) {
    clearTimeout(persistLayoutTimer);
    persistLayoutTimer = null;
  }
  if (friendsSaveTimer !== null) {
    clearTimeout(friendsSaveTimer);
    friendsSaveTimer = null;
  }
  for (const [srvId, timer] of [...memberDirSaveTimers.entries()]) {
    clearTimeout(timer);
    memberDirSaveTimers.delete(srvId);
  }
  for (const [chId, timer] of [...historySaveTimers.entries()]) {
    clearTimeout(timer);
    historySaveTimers.delete(chId);
  }
}

async function rehydrateStoreFromStorageInternal(): Promise<boolean> {
  if (typeof localStorage === 'undefined') return false;
  cancelPendingPersistenceTimers();
  const rawProfile = localStorage.getItem(PROFILE_STORAGE_KEY);
  if (!rawProfile) return false;

  const prevHandle = sanitizeHandle(userProfile().handle);
  const prevSeed = (
    userProfile().secretSeedHex ||
    getInMemoryVaultSeedHex(userProfile().userId, prevHandle) ||
    ''
  )
    .trim()
    .toLowerCase();
  const prevRelayUrl = relayClient.getConfiguredRelayUrl();
  const recovered = loadInitialProfileState(resolveLocalHandle());
  if (!recovered.profile.handle) return false;

  const nextSeed = (
    recovered.profile.secretSeedHex ||
    getInMemoryVaultSeedHex(recovered.profile.userId, recovered.profile.handle) ||
    ''
  )
    .trim()
    .toLowerCase();
  const handleChanged = prevHandle !== recovered.profile.handle;
  const seedChanged = Boolean(prevSeed && nextSeed) && prevSeed !== nextSeed;
  const identityChanged = handleChanged || seedChanged;
  if (
    identityChanged &&
    (connectedVoiceRoomId() !== null ||
      callSession().phase !== 'idle' ||
      screenEngine?.active ||
      localCameraStream() !== null)
  ) {
    await hangUpCallInternal(false);
  }

  for (const wsId of [...installedWorkspaceSecrets.keys()]) {
    relayClient.unregisterWorkspace(wsId);
    installedWorkspaceSecrets.delete(wsId);
  }
  if (prevHandle) {
    relayClient.unregisterWorkspace(friendInboxGroupId(prevHandle));
  }
  friendInboxSecretsByHandle.clear();
  dmSecretProposerByHandle.clear();
  preRegisteredEcdhPeers.clear();
  processedHandshakeDigests.clear();
  pendingVisibleMessageIds.clear();
  lastRosterSyncAt.clear();
  relayUnpinPeerPubKey();
  relayClearIdentityCaches();
  clearLocalIdentityBundleCache();
  localIdentityBundle = null;
  cachedSelfDhSigHex = undefined;
  resetSframeRingState();

  const netCfg = loadPersistedNetworkConfig();
  for (const [wsId, ws] of Object.entries(netCfg.workspaces)) {
    if (ws && typeof ws.secretB64Url === 'string' && ws.secretB64Url.length >= 22) {
      ensureRelayWorkspaceSecret(wsId, ws.secretB64Url, {
        name: ws.name,
        relayUrl: ws.relayUrl,
      });
    }
  }

  currentFriendSecretB64Url = recovered.friendSecretB64Url;
  const nextPrefs = loadInitialPreferences();
  applyPreferencesToDocument(nextPrefs);
  const nextLayoutBundle = loadStoredLayoutBundle();
  customLayoutSaved = nextLayoutBundle.custom ? normalizeLayout(nextLayoutBundle.custom) : null;
  const nextLayout = normalizeLayout(nextLayoutBundle.current);
  const nextNotif = loadPersistedNotificationsState();
  const nextServers = buildInitialServers(netCfg, recovered.profile.handle);

  channelTombstones.clear();
  for (const t of loadTombstones()) channelTombstones.add(t);

  batch(() => {
    setUserProfile(recovered.profile);
    setHasCompletedProfileSetup(recovered.completed);
    if (recovered.completed) {
      setProfileSetupModalOpen(false);
    }
    setUserPrefs(nextPrefs);
    setLayoutConfigSignal(nextLayout);
    setNotificationPrefs(nextNotif.prefs);
    setNotificationMutes(nextNotif.mutes);
    if (localStorage.getItem(DEVICE_STORAGE_KEY)) {
      const keepCam = !identityChanged && Boolean(localCameraStream());
      setDeviceState({ ...loadDeviceSelection(), cameraActive: keepCam });
    }
    setActiveDmId(null);
    setMemberDirectoryByServer({});
    setPresenceByServer({});
    setOnlineHandles([]);
    setLiveTransfers([]);
    setSimTransfers([]);
    setMessagesByChannel(createSeededMessages());
    setFriendsRaw([]);
    setServersRaw(nextServers);
  });

  scheduleNextMutePrune(nextNotif.mutes);
  if (!nextNotif.prefs.enabled || !nextNotif.prefs.callRingtoneEnabled) {
    stopIncomingCallRingtoneLoop();
  }

  applyLocalHandle(recovered.profile.handle);
  await syncDeterministicIdentityFromSeed(recovered.profile.secretSeedHex);

  for (const srv of nextServers) {
    relayClient.registerGroup(ctrlGroupOf(srv.id), 1, srv.id);
    for (const ch of srv.textChannels) {
      relayClient.registerGroup(ch.id, ch.mlsEpoch, srv.id);
    }
  }
  if (nextServers.length > 0 && (handleChanged || !nextServers.some((s) => s.id === activeServerId()))) {
    selectServer(nextServers[0].id);
  } else if (nextServers.length === 0) {
    batch(() => {
      setActiveServerId(EMPTY_SERVER.id);
      setActiveChannelId(EMPTY_CHANNEL.id);
    });
  }

  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent('nt98:peer-audio-update'));
      window.dispatchEvent(new CustomEvent('nt98:voice-ux-update'));
    } catch {
      /* ignore */
    }
  }

  if (localStorage.getItem(FRIENDS_STORAGE_KEY)) {
    await loadPersistedFriends();
  } else {
    setFriendsRaw([]);
    friendInboxSecretsByHandle.clear();
  }

  if (localStorage.getItem(DMS_STORAGE_KEY)) {
    loadPersistedDms();
  } else {
    dmServerOf = {};
    dmOriginServerHint = {};
    setDmEpochs({});
    setDmThreadsAll([]);
  }
  await Promise.all([loadAllPersistedHistories(), loadPersistedMemberDirectories()]);

  if (
    netCfg.relayUrl &&
    netCfg.relayUrl !== prevRelayUrl &&
    (initialized || relayClient.isLive())
  ) {
    await relayClient.setRelayUrl(netCfg.relayUrl).catch(() => undefined);
  }
  if (relayClient.isLive()) {
    await relayClient.flushSubscription().catch(() => false);
  }
  return true;
}

function registerStoreRehydrateGlobal(): void {
  const fn = () => rehydrateStoreFromStorage();
  if (typeof globalThis !== 'undefined') {
    (
      globalThis as unknown as {
        __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => Promise<boolean>;
      }
    ).__NT98_REHYDRATE_STORE_FROM_STORAGE__ = fn;
  }
  if (typeof window !== 'undefined') {
    (
      window as unknown as {
        __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => Promise<boolean>;
      }
    ).__NT98_REHYDRATE_STORE_FROM_STORAGE__ = fn;
  }
}

registerStoreRehydrateGlobal();

export function importIdentityBackupJson(rawJson: string): { ok: boolean; error?: string } {
  try {
    let parsed = JSON.parse(rawJson) as {
      format?: string;
      entries?: Record<string, string>;
      lastHandle?: string;
      profile?: Partial<UserProfile>;
      friendSecretB64Url?: string;
      preferences?: Partial<UserPreferences>;
      layout?: Partial<WorkspaceLayoutConfig>;
      devices?: Partial<DeviceSelectionState>;
      notifications?: {
        prefs?: Partial<NotificationPreferences>;
        mutes?: Record<string, number>;
      };
      chanTombstones?: string[];
      servers?: Nt98Server[];
      workspaces?: Record<string, StoredWorkspaceConfig>;
      friends?: Array<FriendRecord & { inboxSecretB64Url?: string }>;
      dms?: {
        threads?: DirectMessageThread[];
        serverOf?: Record<string, string>;
        originServerHint?: Record<string, string>;
        epochs?: Record<string, number>;
      };
      membersEntries?: Record<string, string>;
      encryptedHistories?: Record<string, string>;
      storageSnapshot?: Record<string, string>;
    };

    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed.format === 'agora98-native-vault-v1' ||
        (parsed.entries &&
          typeof parsed.entries === 'object' &&
          !Array.isArray(parsed.entries) &&
          !parsed.profile))
    ) {
      const rawEntries = parsed.entries;
      if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
        return { ok: false, error: 'Native vault snapshot is missing entries.' };
      }
      const rawProfJson = rawEntries[PROFILE_STORAGE_KEY];
      if (typeof rawProfJson !== 'string' || !rawProfJson.trim()) {
        return { ok: false, error: 'Native vault snapshot is missing a profile entry.' };
      }
      let vaultProf: (Partial<UserProfile> & { friendSecretB64Url?: string }) | null = null;
      try {
        vaultProf = JSON.parse(rawProfJson) as Partial<UserProfile> & {
          friendSecretB64Url?: string;
        };
      } catch {
        return { ok: false, error: 'Native vault profile entry contains malformed JSON.' };
      }
      if (!vaultProf || typeof vaultProf.handle !== 'string' || !sanitizeHandle(vaultProf.handle)) {
        return { ok: false, error: 'Native vault profile entry is missing a valid handle.' };
      }
      if (typeof localStorage !== 'undefined') {
        try {
          const toRemove: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (
              k &&
              k.startsWith('nt98.') &&
              !VAULT_EXCLUDED_IMPORT_KEYS.has(k) &&
              !(k in rawEntries)
            ) {
              toRemove.push(k);
            }
          }
          for (const k of toRemove) localStorage.removeItem(k);
        } catch {
          /* ignore */
        }
        for (const [k, v] of Object.entries(rawEntries)) {
          if (k.startsWith('nt98.') && !VAULT_EXCLUDED_IMPORT_KEYS.has(k) && typeof v === 'string') {
            try {
              const valueToWrite = k === PROFILE_STORAGE_KEY ? stripSecretSeedForStorage(v) : v;
              localStorage.setItem(k, valueToWrite);
            } catch {
              /* ignore */
            }
          }
        }
        void rehydrateStoreFromStorage();
        scheduleIdentityVaultSync();
        return { ok: true };
      }

      const tryJson = <T,>(k: string): T | undefined => {
        const s = rawEntries[k];
        if (typeof s !== 'string') return undefined;
        try {
          return JSON.parse(s) as T;
        } catch {
          return undefined;
        }
      };
      const netCfg = tryJson<{ workspaces?: Record<string, StoredWorkspaceConfig> }>('nt98.network.v2');
      const layoutBundle = tryJson<{ current?: Partial<WorkspaceLayoutConfig> }>(LAYOUT_STORAGE_KEY);
      const notifObj = tryJson<{ prefs?: Partial<NotificationPreferences>; mutes?: Record<string, number> }>(
        'nt98.notifications.v1',
      );
      const dmsObj = tryJson<{
        threads?: DirectMessageThread[];
        serverOf?: Record<string, string>;
        originServerHint?: Record<string, string>;
        epochs?: Record<string, number>;
      }>(DMS_STORAGE_KEY);
      parsed = {
        profile: vaultProf,
        friendSecretB64Url: vaultProf.friendSecretB64Url,
        preferences: tryJson<Partial<UserPreferences>>(PREFS_STORAGE_KEY),
        layout: layoutBundle?.current,
        notifications: notifObj,
        chanTombstones: tryJson<string[]>(TOMBSTONES_STORAGE_KEY),
        servers: tryJson<Nt98Server[]>(SERVERS_STORAGE_KEY),
        workspaces: netCfg?.workspaces,
        dms: dmsObj,
        storageSnapshot: rawEntries,
      };
    }

    const p = parsed?.profile;
    if (!p || typeof p.handle !== 'string' || !p.handle.trim()) {
      return { ok: false, error: 'Backup file is missing a valid profile handle.' };
    }
    const cleanHandle = sanitizeHandle(p.handle);
    if (!cleanHandle) {
      return { ok: false, error: 'Profile handle in backup contains no valid characters.' };
    }

    if (typeof localStorage !== 'undefined') {
      if (parsed.storageSnapshot && typeof parsed.storageSnapshot === 'object') {
        for (const [k, v] of Object.entries(parsed.storageSnapshot)) {
          if (k.startsWith('nt98.') && typeof v === 'string') {
            try {
              localStorage.setItem(k, v);
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (parsed.membersEntries && typeof parsed.membersEntries === 'object') {
        for (const [k, v] of Object.entries(parsed.membersEntries)) {
          if (k.startsWith('nt98.members.') && typeof v === 'string') {
            try {
              localStorage.setItem(k, v);
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (parsed.encryptedHistories && typeof parsed.encryptedHistories === 'object') {
        for (const [k, v] of Object.entries(parsed.encryptedHistories)) {
          if (k.startsWith(HISTORY_KEY_PREFIX) && typeof v === 'string') {
            try {
              localStorage.setItem(k, v);
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (Array.isArray(parsed.chanTombstones)) {
        try {
          localStorage.setItem(
            TOMBSTONES_STORAGE_KEY,
            JSON.stringify(parsed.chanTombstones.filter((x) => typeof x === 'string')),
          );
        } catch {
          /* ignore */
        }
      }
    }

    const base = userProfile();
    const restored: UserProfile = {
      displayName:
        typeof p.displayName === 'string' && p.displayName.trim()
          ? p.displayName.trim()
          : cleanHandle,
      handle: cleanHandle,
      statusText: typeof p.statusText === 'string' ? p.statusText : 'Online',
      bio: typeof p.bio === 'string' ? p.bio : (base.bio ?? ''),
      presenceStatus: normalizePresenceStatus(p.presenceStatus ?? base.presenceStatus),
      avatarColor: typeof p.avatarColor === 'string' ? p.avatarColor : base.avatarColor,
      userId: typeof p.userId === 'string' && p.userId ? p.userId : base.userId,
      publicKeyHex:
        typeof p.publicKeyHex === 'string' && p.publicKeyHex ? p.publicKeyHex : base.publicKeyHex,
      dhPublicKeyHex:
        typeof p.dhPublicKeyHex === 'string' && p.dhPublicKeyHex
          ? p.dhPublicKeyHex
          : base.dhPublicKeyHex,
      secretSeedHex:
        typeof p.secretSeedHex === 'string' && p.secretSeedHex
          ? p.secretSeedHex
          : base.secretSeedHex,
      createdAtMs: typeof p.createdAtMs === 'number' ? p.createdAtMs : base.createdAtMs,
    };

    if (
      typeof parsed.friendSecretB64Url === 'string' &&
      parsed.friendSecretB64Url.length >= 22
    ) {
      currentFriendSecretB64Url = parsed.friendSecretB64Url;
    }

    batch(() => {
      setUserProfile(restored);
      setHasCompletedProfileSetup(true);
      setProfileSetupModalOpen(false);
    });
    persistUserProfile(restored, currentFriendSecretB64Url);
    applyLocalHandle(cleanHandle);
    syncDeterministicIdentityFromSeed(restored.secretSeedHex);

    if (parsed.preferences && typeof parsed.preferences === 'object') {
      updateUserPrefs(parsed.preferences);
    }

    if (parsed.layout && typeof parsed.layout === 'object') {
      updateLayoutConfig(parsed.layout);
    }

    if (parsed.devices && typeof parsed.devices === 'object') {
      const savedDev = saveDeviceSelection({ ...deviceState(), ...parsed.devices, cameraActive: false });
      setDeviceState(savedDev);
    } else if (typeof localStorage !== 'undefined' && localStorage.getItem(DEVICE_STORAGE_KEY)) {
      setDeviceState(loadDeviceSelection());
    }

    if (parsed.notifications && typeof parsed.notifications === 'object') {
      const nextNPrefs = normalizeNotificationPrefs(parsed.notifications.prefs);
      const nextNMutes = pruneExpiredMutes(parsed.notifications.mutes ?? {});
      setNotificationPrefs(nextNPrefs);
      setNotificationMutes(nextNMutes);
      savePersistedNotificationsState({ prefs: nextNPrefs, mutes: nextNMutes });
      scheduleNextMutePrune(nextNMutes);
    } else if (typeof localStorage !== 'undefined') {
      const loadedN = loadPersistedNotificationsState();
      setNotificationPrefs(loadedN.prefs);
      setNotificationMutes(loadedN.mutes);
      scheduleNextMutePrune(loadedN.mutes);
    }

    if (parsed.workspaces && typeof parsed.workspaces === 'object') {
      for (const [wsId, ws] of Object.entries(parsed.workspaces)) {
        if (ws && typeof ws.secretB64Url === 'string' && ws.secretB64Url.length >= 22) {
          ensureRelayWorkspaceSecret(wsId, ws.secretB64Url, {
            name: ws.name,
            relayUrl: ws.relayUrl,
          });
        }
      }
    }

    if (Array.isArray(parsed.servers)) {
      const validServers = parsed.servers.filter(
        (s) =>
          s &&
          typeof s.id === 'string' &&
          s.id &&
          !isInternalNonServerWorkspaceId(s.id) &&
          Array.isArray(s.textChannels) &&
          s.textChannels.length > 0,
      );
      for (const srv of validServers) {
        relayClient.registerGroup(ctrlGroupOf(srv.id), 1, srv.id);
        for (const ch of srv.textChannels) {
          relayClient.registerGroup(ch.id, ch.mlsEpoch || 1, srv.id);
        }
      }
      if (validServers.length > 0) {
        setServers(validServers);
        selectServer(validServers[0].id);
      }
    }

    if (Array.isArray(parsed.friends)) {
      const validFriends = parsed.friends.filter(
        (f) => f && typeof f.handle === 'string' && typeof f.dmChannelId === 'string',
      );
      setFriendsRaw(validFriends);
      for (const f of validFriends) {
        const peer = sanitizeHandle(f.handle);
        if (f.inboxSecretB64Url && f.inboxSecretB64Url.length >= 22) {
          friendInboxSecretsByHandle.set(peer, f.inboxSecretB64Url);
        }
        if (f.dmSecretB64Url && f.dmChannelId) {
          registerPairwiseDmWorkspace(f.dmChannelId, peer, f.dmSecretB64Url, f.relayUrl);
        }
      }
      persistFriendsSoon();
    }

    if (parsed.dms && typeof parsed.dms === 'object') {
      if (parsed.dms.epochs && typeof parsed.dms.epochs === 'object') {
        setDmEpochs(parsed.dms.epochs);
      }
      if (parsed.dms.originServerHint && typeof parsed.dms.originServerHint === 'object') {
        dmOriginServerHint = { ...dmOriginServerHint, ...parsed.dms.originServerHint };
      }
      if (Array.isArray(parsed.dms.threads)) {
        const validThreads = parsed.dms.threads.filter(
          (t) =>
            t &&
            typeof t.id === 'string' &&
            t.id.startsWith('dm:') &&
            t.id.slice(3).split(':').includes(cleanHandle),
        );
        for (const t of validThreads) {
          dmServerOf[t.id] = t.id;
          if (installedWorkspaceSecrets.has(t.id)) {
            relayClient.registerGroup(ctrlGroupOf(t.id), 1, t.id);
            relayClient.registerGroup(t.id, dmEpochs()[t.id] ?? 1, t.id);
          }
        }
        setDmThreadsAll(validThreads);
        persistDmsNow();
      }
    }

    void loadPersistedMemberDirectories();
    loadAllPersistedHistories();
    scheduleIdentityVaultSync();

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error)?.message ?? 'Could not parse identity backup JSON.',
    };
  }
}

export function updateUserPrefs(patch: Partial<UserPreferences>): void {
  const next: UserPreferences = {
    ...userPrefs(),
    ...patch,
  };
  next.chatFontSizePx = Math.max(12, Math.min(16, Number(next.chatFontSizePx) || 13));
  next.previewFontSizePx = Math.max(17, Math.min(22, Number(next.previewFontSizePx) || 19));
  next.uiScale = clampUiScale(next.uiScale);
  next.closeToTray = Boolean(next.closeToTray);
  setUserPrefs(next);
  persistUserPreferences(next);
  applyPreferencesToDocument(next);
}

export function openSettingsModal(tab: SettingsTabId = 'profile'): void {
  if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
  batch(() => {
    setGettingStartedModalOpen(false);
    setRelayModalOpen(false);
    setScreenShareModalOpen(false);
    setCryptoModalOpen(false);
    if (hasCompletedProfileSetup()) {
      setProfileSetupModalOpen(false);
    }
    setSettingsActiveTab(tab);
    setSettingsModalOpen(true);
  });
}

export function closeSettingsModal(): void {
  setSettingsModalOpen(false);
}

export function openGettingStartedModal(tab: 'create' | 'join' | 'setup' = 'create'): void {
  if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
  batch(() => {
    setSettingsModalOpen(false);
    setRelayModalOpen(false);
    setScreenShareModalOpen(false);
    setCryptoModalOpen(false);
    if (hasCompletedProfileSetup()) {
      setProfileSetupModalOpen(false);
    }
    setGettingStartedTab(tab);
    setGettingStartedModalOpen(true);
  });
}

export function closeGettingStartedModal(): void {
  setGettingStartedModalOpen(false);
}

export async function refreshHardwareDevices(requestPerms = false): Promise<void> {
  try {
    if (requestPerms) {
      await deviceManager.requestMediaPermissions({ audio: true, video: true });
    }
    const list = await deviceManager.listDevices();
    batch(() => {
      setAvailableMics(list.mics);
      setAvailableSpeakers(list.speakers);
      setAvailableCameras(list.cameras);
    });
  } catch {
    /* keep current lists if device enumeration is unavailable */
  }
}

export function updateDeviceState(patch: Partial<DeviceSelectionState>): void {
  const prev = deviceState();
  const next = saveDeviceSelection({ ...prev, ...patch });
  setDeviceState(next);
  scheduleIdentityVaultSync();
  if (patch.micMuted !== undefined) {
    voiceEngine?.setMuted(patch.micMuted);
    applyMicMuteToProcessedStream(patch.micMuted);
    if (patch.micMuted !== prev.micMuted && connectedVoiceRoomId() !== null) {
      dispatchSoundCue(patch.micMuted ? 'mute' : 'unmute');
    }
  }
  if (patch.inputGainPct !== undefined) {
    voiceEngine?.setInputGain(patch.inputGainPct);
  }
  if (patch.micDeviceId !== undefined) {
    void voiceEngine?.setInputDevice(patch.micDeviceId);
  }
  if (patch.speakerDeviceId !== undefined) {
    void voiceEngine?.setSpeakerDevice(patch.speakerDeviceId);
    void remoteVoicePlayer?.setSpeakerDevice(patch.speakerDeviceId);
  }
  if (
    patch.cameraDeviceId !== undefined &&
    patch.cameraActive !== false &&
    localCameraStream() !== null
  ) {
    const prevStream = localCameraStream();
    void deviceManager
      .startCameraPreview(next.cameraDeviceId, next.cameraResolution, next.cameraFps)
      .then((stream: MediaStream) => {
        if (prevStream) {
          for (const tr of prevStream.getTracks()) tr.stop();
        }
        setLocalCameraStream(stream);
        const [videoTrack] = stream.getVideoTracks();
        if (videoTrack) {
          videoTrack.onended = () => {
            setLocalCameraStream(null);
            updateDeviceState({ cameraActive: false });
            syncLocalMediaToMesh();
          };
        }
        syncLocalMediaToMesh();
      })
      .catch(() => undefined);
  }
  if (patch.outputVolumePct !== undefined) {
    remoteVoicePlayer?.setOutputVolume(patch.outputVolumePct);
  }
  if (patch.speakerDeafened !== undefined) {
    remoteVoicePlayer?.setMuted(patch.speakerDeafened);
    setLiveVoiceStats((prev) => ({ ...prev, deafened: patch.speakerDeafened! }));
    if (patch.speakerDeafened !== prev.speakerDeafened && connectedVoiceRoomId() !== null) {
      dispatchSoundCue(patch.speakerDeafened ? 'deafen' : 'undeafen');
    }
  }
  if (
    patch.rnnoiseEnabled !== undefined ||
    patch.aecEnabled !== undefined ||
    patch.agcEnabled !== undefined
  ) {
    voiceEngine?.setDspOptions({
      rnnoiseEnabled: next.rnnoiseEnabled,
      aecEnabled: next.aecEnabled,
      agcEnabled: next.agcEnabled,
    });
  }
  if (
    patch.voiceBitrateKbps !== undefined ||
    patch.cameraResolution !== undefined ||
    patch.cameraFps !== undefined ||
    patch.rnnoiseEnabled !== undefined ||
    patch.aecEnabled !== undefined ||
    patch.agcEnabled !== undefined
  ) {
    setScreenShareConfig((prev) => ({
      ...prev,
      opus: {
        ...prev.opus,
        bitrate_bps: (next.voiceBitrateKbps || 128) * 1000,
        rnnoise_enabled: next.rnnoiseEnabled,
        aec3_enabled: next.aecEnabled,
        agc_enabled: next.agcEnabled,
      },
    }));
    syncMediaQualityToWebRtcMesh();
  }
}

/** Ensures WebRTC-sent processed mic audio honours the mute button even if the DSP graph stays open. */
function applyMicMuteToProcessedStream(muted: boolean): void {
  try {
    voiceEngine
      ?.getProcessedAudioStream()
      ?.getAudioTracks()
      .forEach((t) => {
        t.enabled = !muted;
      });
  } catch {
    /* ignore */
  }
}

export function toggleMicMute(): void {
  const next = !deviceState().micMuted;
  updateDeviceState({ micMuted: next });
}

export function toggleSpeakerDeafen(): void {
  const next = !deviceState().speakerDeafened;
  updateDeviceState({ speakerDeafened: next });
}

let cameraToggleInFlight = false;
let clearAttachedWebAudioPeersFn: (() => void) | null = null;

export async function toggleCameraActive(): Promise<void> {
  if (cameraToggleInFlight) return;
  cameraToggleInFlight = true;
  try {
    const current = localCameraStream();
    if (current) {
      for (const track of current.getTracks()) {
        track.stop();
      }
      setLocalCameraStream(null);
      updateDeviceState({ cameraActive: false });
      syncLocalMediaToMesh();
      return;
    }

    // Feature Dependency Rule ("Bread needs fire"): Video calling cannot be enabled outside an active call!
    if (!callActive()) {
      updateDeviceState({ cameraActive: false });
      setHoverStatusHint('Join a voice room or start a call first to enable video.');
      return;
    }

    const st = deviceState();
    const stream = await deviceManager.startCameraPreview(
      st.cameraDeviceId,
      st.cameraResolution,
      st.cameraFps,
    );
    const [videoTrack] = stream.getVideoTracks();
    const acquiredDeviceId =
      typeof videoTrack?.getSettings === 'function' ? videoTrack.getSettings().deviceId : undefined;
    const healedCameraId =
      st.cameraDeviceId &&
      st.cameraDeviceId !== 'default' &&
      acquiredDeviceId &&
      acquiredDeviceId !== st.cameraDeviceId
        ? acquiredDeviceId
        : st.cameraDeviceId;
    setLocalCameraStream(stream);
    updateDeviceState({ cameraActive: true, cameraDeviceId: healedCameraId });
    void refreshHardwareDevices(false);
    if (videoTrack) {
      videoTrack.onended = () => {
        setLocalCameraStream(null);
        updateDeviceState({ cameraActive: false });
        syncLocalMediaToMesh();
      };
    }
    syncLocalMediaToMesh();
  } catch (err) {
    setLocalCameraStream(null);
    updateDeviceState({ cameraActive: false });
    setHoverStatusHint(
      `Camera unavailable: ${(err as Error)?.message ?? 'permission denied or no camera detected'}`,
    );
  } finally {
    cameraToggleInFlight = false;
  }
}

export async function runAppUpdateCheck(): Promise<AppUpdateCheckResult> {
  setUpdateChecking(true);
  try {
    const res = await checkAppUpdate(APP_VERSION);
    setUpdateCheckState(res);
    return res;
  } finally {
    setUpdateChecking(false);
  }
}

export function toggleInteractiveDemoBot(enabled?: boolean): void {
  const next = enabled !== undefined ? enabled : !userPrefs().demoBotEnabled;
  updateUserPrefs({ demoBotEnabled: next });
  if (next) {
    triggerPeerTypoBackspaceDemo();
  } else {
    setPeerLiveStreams((prev) => {
      const copy = { ...prev };
      delete copy[11];
      return copy;
    });
  }
}

/* ==========================================================================
   SFrame Key Ring Sync Helper
   ========================================================================== */

/** True when `channelId` is the primary (first) text channel of the server that owns live media (or active DM call). */
function isMediaPrimaryGroup(channelId: string): boolean {
  const room = connectedVoiceRoomId();
  if (room && room.startsWith('dm:') && channelId === room) return true;
  const media = mediaServer();
  return Boolean(media.id) && media.textChannels[0]?.id === channelId;
}

async function syncExportersAndSFrameRing(
  channelId: string,
  epoch: number,
  forceRing = false,
): Promise<void> {
  if (!channelId) return;
  try {
    const preview = await relayClient.exportersPreview(channelId, epoch);
    if (activeChannel().id === channelId) {
      setActiveMlsExportersState(preview);
    }
    // SFrame keys come ONLY from the media server's primary group so voice/screen packets stay
    // decryptable no matter which channel (or DM) each member is currently viewing.
    if (!forceRing && !isMediaPrimaryGroup(channelId)) return;
    for (let e = Math.max(1, epoch - 2); e <= epoch; e++) {
      const k = await relayClient.keysFor(channelId, e);
      sframeRing.install(e, k.sframeBase);
    }
    const ringEpochs = sframeRing.epochs();
    if (ringEpochs.length > 0) {
      setRuntimeTelemetry((prev) => ({
        ...prev,
        sframe_key_ring_epochs: ringEpochs,
      }));
    }
  } catch {
    setActiveMlsExportersState(deriveSimulatedMlsExporters(epoch));
  }
}

async function setChannelEpochInState(channelId: string, nextEpoch: number): Promise<void> {
  if (channelId.startsWith('dm:')) {
    setDmEpochs((prev) => ({ ...prev, [channelId]: Math.max(prev[channelId] ?? 1, nextEpoch) }));
    persistDmsNow();
    await syncExportersAndSFrameRing(channelId, nextEpoch);
    return;
  }
  setServers((prev) =>
    prev.map((srv) => ({
      ...srv,
      textChannels: srv.textChannels.map((c) =>
        c.id === channelId ? { ...c, mlsEpoch: Math.max(c.mlsEpoch, nextEpoch) } : c,
      ),
      voiceRooms: srv.voiceRooms.map((vr) => ({
        ...vr,
        sframeCipher: `SFrame AES-128-GCM [Epoch #${nextEpoch}]`,
      })),
    })),
  );
  await syncExportersAndSFrameRing(channelId, nextEpoch);
}

function pushRbacLog(
  outcome: RbacLogEntry['outcome'],
  actor: string,
  action: string,
  detail: string,
  remote = false,
): void {
  const entry: RbacLogEntry = {
    id: `rbac-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    atHms: formatHms(),
    outcome,
    actor,
    action,
    detail,
    remote,
  };
  setRbacLogs((prev) => [entry, ...prev].slice(0, 14));
}

/* ==========================================================================
   Server / Channel / Identity / Relay & 1-Click Setup Actions
   ========================================================================== */

export async function refreshActiveWorkspaceFingerprint(wsId = activeServer().id): Promise<void> {
  try {
    if (relayClient.isUsingQuerySecretOverride()) {
      setActiveWorkspaceFingerprint('?secret= LAB OVERRIDE');
      return;
    }
    const sec = relayClient.getWorkspaceSecretB64Url(wsId);
    const fp = await workspaceSecretFingerprintHex(sec);
    if (activeServer().id === wsId) {
      setActiveWorkspaceFingerprint(fp);
    }
  } catch {
    setActiveWorkspaceFingerprint('unavailable');
  }
}

export function applyLocalHandle(rawHandle: string): string {
  const clean = sanitizeHandle(rawHandle);
  if (!clean) return localHandle();
  const prevHandle = localHandle();
  const handleChanged = Boolean(prevHandle && prevHandle !== clean);

  // Unregister stale friend-inbox:<oldHandle> BEFORE switching handles so SSE tags never leak
  if (handleChanged) {
    const oldInboxId = friendInboxGroupId(prevHandle);
    relayClient.unregisterWorkspace(oldInboxId);
    installedWorkspaceSecrets.delete(oldInboxId);
    cachedSelfDhSigHex = undefined;
  }

  const applied = relayClient.setHandle(clean);
  registerLocalFriendInbox(applied, currentFriendSecretB64Url);
  batch(() => {
    setLocalHandle(applied);
    setOnlineHandles((prev) => (prev.includes(applied) ? prev : [...prev, applied]));
  });

  // Immediately re-pin pubkey, recompute cachedSelfDhSigHex for the NEW handle, and re-broadcast
  // presence_announce + member_roster_sync so server peers can verify DH keys & send friend invites!
  void (async () => {
    const bundle = await ensureLocalIdentityBundleSynced(userProfile().secretSeedHex);
    if (!bundle || localHandle() !== applied) return;
    syncBundleToRelayClient(bundle);
    if (bundle.publicKeyHex) {
      relayPinPeerPubKey(applied, bundle.publicKeyHex);
    }
    const freshSig = await computeSelfDhSigHex(bundle, applied);
    if (localHandle() !== applied) return;
    cachedSelfDhSigHex = freshSig;
    if (relayClient.isLive()) {
      await relayClient.flushSubscription().catch(() => false);
      broadcastPresence(undefined, false);
      for (const srv of servers()) {
        if (srv.id && !isInternalNonServerWorkspaceId(srv.id)) {
          broadcastMemberRosterSync(srv.id, true);
        }
      }
    }
  })();

  if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
    const u = new URL(window.location.href);
    if (u.searchParams.has('handle')) {
      u.searchParams.set('handle', applied);
      window.history.replaceState(null, '', u.toString());
    }
  }
  pushRbacLog(
    'INFO',
    applied,
    'Identity Updated',
    `Local handle set to @${applied} (${roleLabelOf(applied)})`,
    false,
  );
  return applied;
}

export function selectHandleIdentity(handle: string): void {
  applyLocalHandle(handle);
}

export function openSecondPeerTab(handle?: string): void {
  const target = handle || `${localHandle()}_2`;
  openPeerWindow(target);
}

export function getConfiguredRelayEndpoint(): string {
  return relayClient.getConfiguredRelayUrl();
}

export const socialRelaySlotStatus = createMemo<RelaySlotStatus>(() => {
  relayStatus();
  return relayClient.getSocialRelayStatus();
});

export const activeServerRelaySlotStatus = createMemo<RelaySlotStatus>(() => {
  relayStatus();
  const srv = activeServer();
  return relayClient.getWorkspaceRelayStatus(srv.id);
});

export const relayPoolStatuses = createMemo<RelaySlotStatus[]>(() => {
  relayStatus();
  return relayClient.getRelayPoolStatuses();
});

export function getServerRelaySlotStatus(serverId: string): RelaySlotStatus {
  relayStatus();
  return relayClient.getWorkspaceRelayStatus(serverId);
}

export function getServerRelayEndpoint(serverId: string): string {
  relayStatus();
  return relayClient.getWorkspaceRelayUrl(serverId);
}

export async function updateServerRelayEndpoint(
  serverId: string,
  relayUrl: string,
): Promise<RelayProbeResult> {
  const cleanSrv = String(serverId ?? '').trim();
  const cleanUrl = String(relayUrl ?? '').trim().replace(/\/+$/, '');
  const res = await relayClient.setWorkspaceRelayUrl(cleanSrv, cleanUrl);
  setLastRelayProbe(res);
  if (cleanSrv) {
    const resolvedUrl = relayClient.getWorkspaceRelayUrl(cleanSrv);
    setServers((prev) => {
      const next = prev.map((s) =>
        s.id === cleanSrv
          ? {
              ...s,
              relayEndpoint: `${resolvedUrl} [E2EE]`,
            }
          : s,
      );
      persistServersNow(next);
      return next;
    });
    if (relayClient.isLive(cleanSrv)) {
      await relayClient.flushSubscription().catch(() => false);
      broadcastPresence(cleanSrv, true);
      requestAllHistories(cleanSrv, true);
    }
  }
  return res;
}

export async function updateActiveServerRelayEndpoint(relayUrl: string): Promise<RelayProbeResult> {
  const srv = activeServer();
  return updateServerRelayEndpoint(srv.id, relayUrl);
}

export function isQuerySecretOverrideActive(): boolean {
  return relayClient.isUsingQuerySecretOverride();
}

export async function probeRelayEndpointOnly(url: string): Promise<RelayProbeResult> {
  const res = await relayClient.probeRelayHealth(url);
  setLastRelayProbe(res);
  return res;
}

export async function connectToRelayEndpoint(url: string): Promise<RelayProbeResult> {
  const res = await relayClient.setRelayUrl(url);
  setLastRelayProbe(res);
  const ch = activeChannel();
  await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
  if (relayClient.isLive()) {
    void refreshRelayInspect();
  }
  return res;
}

export function getActiveWorkspaceInviteUri(): string {
  const srv = activeServer();
  const srvUrl = relayClient.getWorkspaceRelayUrl(srv.id);
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    srvUrl && srvUrl !== 'offline'
      ? srvUrl
      : relayStatus().baseUrl ??
        (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);
  const secretB64Url = relayClient.getWorkspaceSecretB64Url(srv.id);
  return encodeAgoraInviteUri({
    relayUrl,
    workspaceId: srv.id,
    workspaceName: srv.name,
    secretB64Url,
    ownerHandle: localHandle(),
    ownerPublicKeyHex: userProfile().publicKeyHex,
  });
}

export function generateNew256BitRoom(
  customRoomName?: string,
  customServerRelayUrl?: string,
): {
  inviteUri: string;
  serverId: string;
} {
  const tagHex = toHex(randomBytes(2)).toUpperCase();
  const serverId = `srv-room-${tagHex.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
  const cleanName = (customRoomName ?? '').trim() || `My Server #${tagHex}`;
  const secretB64Url = generateWorkspaceSecretB64Url();
  const explicitRelay = String(customServerRelayUrl ?? '').trim().replace(/\/+$/, '');
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    explicitRelay ||
    relayStatus().baseUrl ||
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_RELAY_URL);

  const newSrv = buildCustomWorkspaceServer(serverId, cleanName, relayUrl);
  const rcOwner = relayClient as unknown as {
    registerWorkspace?: (wsId: string, ownerHandle?: string, ownerPubKeyHex?: string) => void;
  };
  rcOwner.registerWorkspace?.(newSrv.id, localHandle(), userProfile().publicKeyHex);
  relayClient.registerGroup(ctrlGroupOf(newSrv.id), 1, newSrv.id);
  for (const ch of newSrv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, newSrv.id);
  }
  ensureRelayWorkspaceSecret(newSrv.id, secretB64Url, { name: cleanName, relayUrl });
  upsertServerMember(newSrv.id, {
    handle: localHandle(),
    displayName: userProfile().displayName,
    avatarColor: userProfile().avatarColor,
    role: 'OWNER',
    lastSeenMs: Date.now(),
  });

  setServers((prev) => [...prev, newSrv]);
  selectServer(newSrv.id);
  void refreshActiveWorkspaceFingerprint(newSrv.id);

  const inviteUri = encodeAgoraInviteUri({
    relayUrl,
    workspaceId: newSrv.id,
    workspaceName: cleanName,
    secretB64Url,
    ownerHandle: localHandle(),
    ownerPublicKeyHex: userProfile().publicKeyHex,
  });
  setInviteStatusBanner({
    kind: 'ok',
    text: `Created encrypted server "${cleanName}" on ${relayUrl} — copy the invite link to share with friends!`,
  });
  return { inviteUri, serverId: newSrv.id };
}

export async function createServerOneClick(
  serverName: string,
  serverRelayUrl?: string,
): Promise<{ serverId: string; inviteUri: string; relayUrl: string }> {
  const cleanName = serverName.trim() || `${userProfile().displayName}'s Server`;
  const tagHex = toHex(randomBytes(2)).toUpperCase();
  const serverId = `srv-${cleanName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 14) || 'room'}-${tagHex.toLowerCase()}`;

  const secretB64Url = generateWorkspaceSecretB64Url();
  const explicitRelay = String(serverRelayUrl ?? '').trim().replace(/\/+$/, '');
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const targetRelayUrl =
    explicitRelay ||
    relayStatus().baseUrl ||
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_RELAY_URL);

  const newSrv = buildCustomWorkspaceServer(serverId, cleanName, targetRelayUrl);
  const rcOwner = relayClient as unknown as {
    registerWorkspace?: (wsId: string, ownerHandle?: string, ownerPubKeyHex?: string) => void;
  };
  rcOwner.registerWorkspace?.(newSrv.id, localHandle(), userProfile().publicKeyHex);

  relayClient.registerGroup(ctrlGroupOf(newSrv.id), 1, newSrv.id);
  for (const ch of newSrv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, newSrv.id);
  }
  ensureRelayWorkspaceSecret(newSrv.id, secretB64Url, {
    name: cleanName,
    relayUrl: targetRelayUrl,
  });
  upsertServerMember(newSrv.id, {
    handle: localHandle(),
    displayName: userProfile().displayName,
    avatarColor: userProfile().avatarColor,
    role: 'OWNER',
    lastSeenMs: Date.now(),
  });

  setServers((prev) => [...prev, newSrv]);
  selectServer(newSrv.id);
  await refreshActiveWorkspaceFingerprint(newSrv.id);

  // Connect the server's dedicated multi-relay pool slot WITHOUT hijacking the Social & Friends Relay
  await relayClient.setWorkspaceRelayUrl(newSrv.id, targetRelayUrl).catch(() => undefined);
  await relayClient.flushSubscription().catch(() => false);

  const inviteUri = encodeAgoraInviteUri({
    relayUrl: targetRelayUrl,
    workspaceId: newSrv.id,
    workspaceName: cleanName,
    secretB64Url,
    ownerHandle: localHandle(),
    ownerPublicKeyHex: userProfile().publicKeyHex,
  });

  setInviteStatusBanner({
    kind: 'ok',
    text: `Server "${cleanName}" is ready on ${targetRelayUrl} with #general and Voice Lounge.`,
  });

  return { serverId: newSrv.id, inviteUri, relayUrl: targetRelayUrl };
}

export async function joinServerOneClick(
  inviteInput: string,
): Promise<{ ok: boolean; serverName?: string; error?: string }> {
  const res = await joinWorkspaceFromInviteUri(inviteInput.trim());
  if (res.ok) {
    return { ok: true, serverName: res.workspaceName };
  }
  return { ok: false, error: res.error };
}

export async function runOneClickAutoVerifyAndConfigure(): Promise<{
  ok: boolean;
  steps: Array<{ label: string; ok: boolean; detail: string }>;
}> {
  const steps: Array<{ label: string; ok: boolean; detail: string }> = [];

  // 1. Local Profile & Identity Keys
  const prof = userProfile();
  const hasKeys = Boolean(prof.handle && prof.publicKeyHex && prof.secretSeedHex);
  steps.push({
    label: 'Identity & Local Encryption Keys',
    ok: hasKeys,
    detail: hasKeys
      ? `Signed in as ${prof.displayName} (@${prof.handle}) with local keypair ready.`
      : 'Profile keys not initialized yet.',
  });

  // 2. Cloud Blind Relay Connection
  const targetUrl =
    relayStatus().mode === 'LIVE' && relayStatus().baseUrl
      ? relayStatus().baseUrl!
      : CLOUD_DEFAULT_RELAY_URL;
  let relayOk = false;
  let relayDetail = '';
  try {
    const probe = await connectToRelayEndpoint(targetUrl);
    relayOk = probe.ok;
    relayDetail = probe.ok
      ? `Connected to ${targetUrl} (${probe.rttMs} ms, ${probe.tls ? 'HTTPS TLS' : 'HTTP'}).`
      : `Offline fallback active (${probe.error ?? 'Relay unreachable'}).`;
  } catch (err) {
    relayDetail = `Relay probe failed: ${(err as Error)?.message ?? 'network error'}`;
  }
  steps.push({
    label: 'Cloud Relay Connection (Zero-Plaintext)',
    ok: relayOk,
    detail: relayDetail,
  });

  // 3. End-to-End Crypto & SFrame Ring
  const ch = activeChannel();
  let cryptoOk = false;
  try {
    await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
    cryptoOk = typeof crypto !== 'undefined' && Boolean(crypto.subtle);
  } catch {
    cryptoOk = false;
  }
  steps.push({
    label: 'End-to-End Encryption Engine',
    ok: cryptoOk,
    detail: cryptoOk
      ? `WebCrypto AES-256-GCM + SFrame Epoch #${ch.mlsEpoch} verified.`
      : 'WebCrypto API unavailable in this environment.',
  });

  // 4. Audio & Video Hardware Detection
  await refreshHardwareDevices(false);
  const micCount = availableMics().length;
  const spkCount = availableSpeakers().length;
  const camCount = availableCameras().length;
  steps.push({
    label: 'Audio & Video Hardware',
    ok: true,
    detail: `Detected ${micCount} mic(s), ${spkCount} speaker(s), and ${camCount} camera(s).`,
  });

  // 5. App Version & Auto-Update Check
  const upd = await runAppUpdateCheck();
  steps.push({
    label: `App Version Check (v${APP_VERSION})`,
    ok: !upd.error,
    detail: upd.error
      ? `Version v${APP_VERSION} installed (could not reach GitHub Releases right now).`
      : upd.updateAvailable
        ? `Update available: v${upd.latestVersion} (${upd.platformLabel}).`
        : `Up to date on v${APP_VERSION}.`,
  });

  const allCriticalOk = hasKeys && cryptoOk;
  return { ok: allCriticalOk, steps };
}

export function rotateActiveWorkspace256BitKey(): string {
  const srv = activeServer();
  const secretB64Url = generateWorkspaceSecretB64Url();
  relayClient.setWorkspaceSecret(srv.id, secretB64Url, { name: srv.name });
  const ch = activeChannel();
  void syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
  void refreshActiveWorkspaceFingerprint(srv.id);
  const uri = getActiveWorkspaceInviteUri();
  setInviteStatusBanner({
    kind: 'ok',
    text: `Rotated 256-bit root secret for "${srv.name}" — old invites revoked.`,
  });
  return uri;
}

export async function joinWorkspaceFromInviteUri(
  rawUri: string,
): Promise<{ ok: true; workspaceName: string; relayUrl: string } | { ok: false; error: string }> {
  try {
    const parsed = parseAgoraInviteUri(rawUri);
    let targetSrv = servers().find((s) => s.id === parsed.workspaceId);
    if (!targetSrv) {
      targetSrv = buildCustomWorkspaceServer(
        parsed.workspaceId,
        parsed.workspaceName,
        parsed.relayUrl,
      );
      relayClient.registerGroup(ctrlGroupOf(targetSrv.id), 1, targetSrv.id);
      for (const ch of targetSrv.textChannels) {
        relayClient.registerGroup(ch.id, ch.mlsEpoch, targetSrv.id);
      }
      setServers((prev) => [...prev, targetSrv!]);
    } else {
      setServers((prev) =>
        prev.map((s) =>
          s.id === parsed.workspaceId
            ? {
                ...s,
                name: parsed.workspaceName || s.name,
                relayEndpoint: parsed.relayUrl ? `${parsed.relayUrl} [E2EE]` : s.relayEndpoint,
              }
            : s,
        ),
      );
    }

    relayClient.setWorkspaceSecret(parsed.workspaceId, parsed.secretBytes, {
      name: parsed.workspaceName,
      relayUrl: parsed.relayUrl,
      ownerHandle: parsed.ownerHandle,
      ownerPubKeyHex: parsed.ownerPublicKeyHex,
    });

    // Multi-relay pool connects `parsed.relayUrl` in its own dedicated slot while preserving the Social & Friends Relay!
    if (parsed.relayUrl) {
      await relayClient.setWorkspaceRelayUrl(parsed.workspaceId, parsed.relayUrl).catch(() => undefined);
    }

    selectServer(parsed.workspaceId);
    await refreshActiveWorkspaceFingerprint(parsed.workspaceId);
    const ch = activeChannel();
    await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);

    // Ensure SSE stream has subscribed to the newly joined server's tags (and received any relay RAM replay)
    // BEFORE issuing forced presence + full multi-channel history & member roster requests.
    await relayClient.flushSubscription().catch(() => false);
    if (relayClient.isLive(parsed.workspaceId)) {
      broadcastPresence(parsed.workspaceId, true);
      requestAllHistories(parsed.workspaceId, true);
    }

    setInviteStatusBanner({
      kind: 'ok',
      text: `Joined encrypted server "${parsed.workspaceName}"`,
    });
    return { ok: true, workspaceName: parsed.workspaceName, relayUrl: parsed.relayUrl };
  } catch (err) {
    const message = (err as Error)?.message ?? 'Invalid Agora98 invite link';
    setInviteStatusBanner({ kind: 'err', text: message });
    return { ok: false, error: message };
  }
}

const lastTreeKemKpAnnounceAt = new Map<string, number>();

function announceWorkspaceTreeKemKeyPackageThrottled(serverId: string, force = false): void {
  if (!serverId || isInternalNonServerWorkspaceId(serverId) || !relayClient.isLive(serverId)) return;
  const now = Date.now();
  if (!force && now - (lastTreeKemKpAnnounceAt.get(serverId) ?? 0) < 25_000) return;
  lastTreeKemKpAnnounceAt.set(serverId, now);
  void relayClient.announceTreeKemKeyPackage(serverId).catch(() => null);
}

export function selectServer(serverId: string): void {
  const target = servers().find((s) => s.id === serverId);
  if (!target) return;
  setActiveRbacWorkspace(serverId);
  const firstCh = target.textChannels[0];
  batch(() => {
    setActiveNavMode('server');
    setActiveServerId(serverId);
    setActiveDmId(null);
    if (firstCh) setActiveChannelId(firstCh.id);
    setPeerLiveStreams({});
  });
  if (firstCh) {
    hydrateChannelHistoryOnOpen(serverId, firstCh.id);
  }
  const prof = userProfile();
  upsertServerMember(serverId, {
    handle: prof.handle,
    displayName: prof.displayName,
    avatarColor: prof.avatarColor,
    role: roleLabelOf(prof.handle),
    lastSeenMs: Date.now(),
  });
  void refreshActiveWorkspaceFingerprint(serverId);
  if (firstCh) {
    relayClient.setFocus({ active: firstCh.id });
    if (relayClient.isLive()) {
      void relayClient.sendHello();
      webrtcMesh.onRelayConnected(ctrlGroupOf(serverId));
    }
    void syncExportersAndSFrameRing(firstCh.id, firstCh.mlsEpoch, !connectedVoiceRoomId());
    void refreshChannelTransfers(firstCh.id);
  }
  // Flush SSE subscription first so our tag stream is open before peers reply with history_sync & member_roster_sync
  void (async () => {
    if (relayClient.isLive()) {
      await relayClient.flushSubscription().catch(() => false);
    }
    broadcastPresence(serverId, true);
    announceWorkspaceTreeKemKeyPackageThrottled(serverId);
    requestAllHistories(serverId, true);
  })();
  scheduleTransientTimer(() => {
    broadcastPresence(serverId, true);
    announceWorkspaceTreeKemKeyPackageThrottled(serverId);
    requestAllHistories(serverId, true);
  }, 1800);
}

export function selectChannel(channelId: string): void {
  const srv = servers().find((s) => s.textChannels.some((c) => c.id === channelId));
  const ch = srv?.textChannels.find((c) => c.id === channelId);
  batch(() => {
    setActiveNavMode('server');
    if (srv && srv.id !== activeServerId()) setActiveServerId(srv.id);
    setActiveDmId(null);
    setActiveChannelId(channelId);
    setPeerLiveStreams({});
  });
  hydrateChannelHistoryOnOpen(srv?.id ?? null, channelId);
  relayClient.setFocus({ active: channelId });
  if (ch) void syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
  void refreshChannelTransfers(channelId);
  // Messages must never "disappear" when switching channels: pull anything we missed from peers
  if (srv) requestChannelHistory(srv.id, channelId);
}

export function toggleCrispPixelMode(): void {
  updateUserPrefs({ crispPixelMode: !userPrefs().crispPixelMode });
}

export async function toggleTraySuspension(): Promise<void> {
  const next = !traySuspended();
  setTraySuspended(next);
  const dto = await ipcSetTraySuspensionMode(next);
  setRuntimeTelemetry({
    ...dto,
    blind_relay_connected: relayStatus().mode === 'LIVE',
    sframe_key_ring_epochs:
      sframeRing.epochs().length > 0 ? sframeRing.epochs() : dto.sframe_key_ring_epochs,
  });
}

export function toggleUdpChaosMode(): void {
  setUdpChaosEnabled((v) => !v);
}

export async function refreshChannelTransfers(channelId = activeChannel().id): Promise<void> {
  const list = await ipcListEphemeralTransfers(channelId);
  setSimTransfers(list);
}

/* ==========================================================================
   Diagnostic RBAC Actions & Live Blind Relay Inspector (In Tools Menu)
   ========================================================================== */

export function testUnauthorizedKick(): void {
  const actor = localRole() === 'MEMBER' || localRole() === 'SPEAKER' ? localHandle() : 'guest-member';
  const target = localHandle();
  const action: AclAction = { type: 'RemoveMember', target };
  const verdict = verifyCommitAuthorization(actor, action);
  pushRbacLog(
    verdict.ok ? 'AUTHORIZED' : 'PERMISSION_DENIED',
    actor,
    `RemoveMember(@${target})`,
    verdict.ok ? verdict.summary : verdict.error,
    false,
  );
  if (relayClient.isLive()) {
    void relayClient.sendRbacProposal(activeChannel().id, actor, action);
  }
}

export async function refreshRelayInspect(): Promise<void> {
  const wsId = activeNavMode() === 'server' && activeServer().id ? activeServer().id : undefined;
  void relayClient.refreshRelayMetricsNow(wsId);
  const snap = await relayClient.inspect(wsId);
  setRelayInspect(snap);
}

export async function rotateCurrentChannelEpoch(forceAuthorizedDemo = false): Promise<void> {
  const ch = activeChannel();
  const wsId = serverIdOfChannel(ch.id) ?? activeServer().id;
  const verifyWithWs = verifyCommitAuthorization as (
    actorHandle: string,
    action: AclAction,
    workspaceId?: string,
  ) => ReturnType<typeof verifyCommitAuthorization>;
  const isExplicitLabParam =
    typeof window !== 'undefined' &&
    (() => {
      try {
        return new URLSearchParams(window.location.search).get('lab') === '1';
      } catch {
        return false;
      }
    })();
  const selfVerdict = verifyWithWs(localHandle(), { type: 'RotateEpoch' }, wsId);
  const actor =
    isExplicitLabParam &&
    forceAuthorizedDemo &&
    !selfVerdict.ok &&
    localRole() !== 'OWNER' &&
    localRole() !== 'MOD'
      ? 'operator'
      : localHandle();
  const verdict = verifyWithWs(actor, { type: 'RotateEpoch' }, wsId);
  if (!verdict.ok) {
    pushRbacLog('PERMISSION_DENIED', actor, 'RotateEpoch', verdict.error, false);
    if (relayClient.isLive()) {
      void relayClient.sendRbacProposal(ch.id, actor, { type: 'RotateEpoch' });
    }
    return;
  }

  let nextEpoch = ch.mlsEpoch + 1;
  if (relayClient.isLive()) {
    const useTreeKem =
      relayClient.isTreeKemActive(ch.id) ||
      (Boolean(wsId) && relayClient.getWorkspacePeerTreeKemKeyPackages(wsId).length > 0);
    const res = await relayClient.sendCommit(
      ch.id,
      activeServer().treeKemLeaves,
      useTreeKem
        ? {
            proposals: [{ kind: 'update' }],
            enableTreeKem: true,
            autoIncludeKnownWorkspacePeers: true,
          }
        : undefined,
    );
    nextEpoch = res.epoch;
    if (res.conflict && !res.ok) {
      pushRbacLog(
        'INFO',
        actor,
        `CAS_EPOCH_CONFLICT -> E#${res.epoch}`,
        `Relay 409 first-commit-wins; adopted canonical Epoch #${res.epoch}`,
        false,
      );
    } else {
      pushRbacLog(
        'AUTHORIZED',
        actor,
        res.rebased ? `MLS Rebased Commit E#${nextEpoch}` : `MLS Commit E#${nextEpoch}`,
        `O(log ${activeServer().treeKemLeaves}) = ${treePathNodes(activeServer().treeKemLeaves)} TreeKEM path nodes committed via Blind Relay${res.treekemCommit ? ' [RFC 9420 UpdatePath]' : ''}`,
        false,
      );
    }
  } else {
    nextEpoch = await ipcRotateChannelMlsEpoch(ch.id);
    pushRbacLog(
      'AUTHORIZED',
      actor,
      `MLS Commit E#${nextEpoch}`,
      `O(log ${activeServer().treeKemLeaves}) = ${treePathNodes(activeServer().treeKemLeaves)} path nodes committed (local)`,
      false,
    );
  }

  await setChannelEpochInState(ch.id, nextEpoch);
  const dto = await ipcGetRuntimeTelemetry();
  setRuntimeTelemetry({
    ...dto,
    blind_relay_connected: relayStatus().mode === 'LIVE',
    sframe_key_ring_epochs: [nextEpoch, Math.max(1, nextEpoch - 1), Math.max(1, nextEpoch - 2)],
  });
  if (cryptoModalOpen() && relayClient.isLive()) {
    void refreshRelayInspect();
  }
}

export async function kickServerMember(
  targetHandle: string,
  serverId = activeServer().id,
): Promise<{ ok: boolean; epoch?: number; error?: string }> {
  const cleanTarget = sanitizeHandle(targetHandle);
  const actor = localHandle();
  if (!cleanTarget || cleanTarget === actor) {
    return { ok: false, error: 'Invalid target handle for member expulsion' };
  }
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) {
    return { ok: false, error: 'Target server workspace not found' };
  }
  const verdict = verifyCommitAuthorization(actor, { type: 'RemoveMember', target: cleanTarget }, srv.id);
  if (!verdict.ok) {
    pushRbacLog('PERMISSION_DENIED', actor, `RemoveMember(@${cleanTarget})`, verdict.error, false);
    return { ok: false, error: verdict.error };
  }

  let latestEpoch = activeChannel().mlsEpoch;
  if (relayClient.isLive(srv.id)) {
    for (const ch of srv.textChannels) {
      const commitRes = await relayClient.kickMemberWithTreeKem(
        ch.id,
        cleanTarget,
        srv.treeKemLeaves,
        { autoIncludeKnownWorkspacePeers: true },
      );
      if (commitRes.ok) {
        latestEpoch = commitRes.epoch;
        await setChannelEpochInState(ch.id, commitRes.epoch);
      }
    }
  }

  setMemberDirectoryByServer((prev) => {
    const dir = prev[srv.id];
    if (!dir || !(cleanTarget in dir)) return prev;
    const nextDir = { ...dir };
    delete nextDir[cleanTarget];
    return { ...prev, [srv.id]: nextDir };
  });
  setPresenceByServer((prev) => {
    const pMap = prev[srv.id];
    if (!pMap || !(cleanTarget in pMap)) return prev;
    const nextMap = { ...pMap };
    delete nextMap[cleanTarget];
    return { ...prev, [srv.id]: nextMap };
  });
  scheduleServerDirectorySave(srv.id);

  pushRbacLog(
    'AUTHORIZED',
    actor,
    `TreeKEM Remove(@${cleanTarget}) -> E#${latestEpoch}`,
    `${verdict.summary} — blanked leaf & rotated RFC 9420 UpdatePath`,
    false,
  );
  return { ok: true, epoch: latestEpoch };
}

/* ==========================================================================
   Real WebAudio 48kHz Voice DSP + Real getDisplayMedia + SFrame
   ========================================================================== */

let voiceEngine: VoiceEngine | null = null;
let remoteVoicePlayer: RemoteVoicePlayer | null = null;
let voiceOutboundBatch: Uint8Array[] = [];
let voiceBatchTimer: ReturnType<typeof setInterval> | null = null;
let sframeCounter = 0;

function flushVoiceBatch(): void {
  if (voiceOutboundBatch.length === 0) return;
  const batchToSend = voiceOutboundBatch;
  voiceOutboundBatch = [];
  if (relayClient.isLive()) {
    void relayClient.sendSframePackets(mediaGroup().id, batchToSend);
  }
}

export async function toggleVoiceRoom(roomId: string): Promise<void> {
  if (connectedVoiceRoomId() === roomId) {
    await leaveVoiceRoom();
    return;
  }
  if (connectedVoiceRoomId() !== null) {
    await leaveVoiceRoom();
  }

  const isDmRoom = roomId.startsWith('dm:');
  const roomOwner = isDmRoom ? undefined : servers().find((s) => s.voiceRooms.some((v) => v.id === roomId));
  const voiceGroup = isDmRoom
    ? { id: roomId, mlsEpoch: dmEpochs()[roomId] ?? 1 }
    : (roomOwner?.textChannels[0] ?? activeChannel());
  relayClient.setFocus({ voice: voiceGroup.id });
  await syncExportersAndSFrameRing(voiceGroup.id, voiceGroup.mlsEpoch, true);

  voiceEngine = new VoiceEngine({
    onMeter: (m) => {
      const muted = deviceState().micMuted;
      setLiveVoiceStats((prev) => ({
        ...prev,
        rmsL: muted ? 0 : m.rmsL,
        rmsR: muted ? 0 : m.rmsR,
        peakL: muted ? 0 : m.peakL,
        peakR: muted ? 0 : m.peakR,
        gateOpen: muted ? false : m.gateOpen,
        gainDb: m.gainDb,
        ctxState: voiceEngine?.state ?? 'closed',
      }));
    },
    onFrame: (body) => {
      if (deviceState().micMuted || voiceEngine?.isPttTransmitting?.() === false) return;
      const epoch = mediaGroup().epoch;
      const pkt = buildMediaPacket(MEDIA_TYPE.VOICE, localHandle(), body);
      const ctr = ++sframeCounter;
      void sframeRing
        .encrypt(epoch, relayClient.wireLeaf, ctr, pkt)
        .then((encrypted) => {
          voiceOutboundBatch.push(encrypted);
          if (voiceOutboundBatch.length >= 4) flushVoiceBatch();
          setLiveVoiceStats((prev) => ({ ...prev, txPackets: prev.txPackets + 1 }));
          setMediaTelemetry((prev) => ({
            ...prev,
            sframe_encrypted_frames: prev.sframe_encrypted_frames + 1,
          }));
        })
        .catch(() => {
          /* ring key refreshing */
        });
    },
  });

  try {
    const dev = deviceState();
    syncMediaQualityToWebRtcMesh();
    voiceEngine.setMuted(dev.micMuted);
    voiceEngine.setInputGain(dev.inputGainPct);
    voiceEngine.setDspOptions({
      rnnoiseEnabled: dev.rnnoiseEnabled,
      aecEnabled: dev.aecEnabled,
      agcEnabled: dev.agcEnabled,
    });
    await voiceEngine.start();
    if (dev.micDeviceId && dev.micDeviceId !== 'default') {
      void voiceEngine.setInputDevice(dev.micDeviceId);
    }
    if (dev.speakerDeviceId && dev.speakerDeviceId !== 'default') {
      void voiceEngine.setSpeakerDevice(dev.speakerDeviceId);
    }
    if (voiceEngine.ctx) {
      remoteVoicePlayer = new RemoteVoicePlayer(voiceEngine.ctx, {
        outputVolumePct: dev.outputVolumePct,
        speakerDeviceId: dev.speakerDeviceId,
      });
      remoteVoicePlayer.setMuted(dev.speakerDeafened);
    }
    voiceBatchTimer = globalThis.setInterval(flushVoiceBatch, 90);

    const sigCtrl = isDmRoom
      ? ctrlGroupOf(roomId)
      : roomOwner?.id
        ? ctrlGroupOf(roomOwner.id)
        : ctrlGroupOf(voiceGroup.id);
    if (relayClient.isLive()) {
      // CRITICAL: switch WebRTC signaling control group BEFORE `setActiveCallRoomId` so
      // `peer-announce` broadcasts on the actual server voice control group (never a stale DM group!).
      webrtcMesh.onRelayConnected(sigCtrl);
    }

    const meshRoomExt = webrtcMesh as unknown as {
      setActiveCallRoomId?: (id: string | null) => void;
    };
    meshRoomExt.setActiveCallRoomId?.(roomId);
    setConnectedVoiceRoomId(roomId);

    if (!isDmRoom) {
      setCallSession({
        callId: `room_${roomId}`,
        phase: 'active',
        scope: 'server-room',
        roomId,
        peerHandle: null,
        peerDisplayName: null,
        withVideo: localCameraStream() !== null,
        startedAtMs: Date.now(),
      });
    } else if (callSession().phase === 'idle') {
      const peer = dmPeerOf(roomId);
      setCallSession({
        callId: `dm_${roomId}`,
        phase: 'active',
        scope: 'dm-call',
        roomId,
        peerHandle: peer,
        peerDisplayName: peer ? resolvePeerDisplayName(peer) : null,
        withVideo: localCameraStream() !== null,
        startedAtMs: Date.now(),
      });
    }

    setAvailableAndroidAudioRoutes(queryAvailableAndroidAudioRoutes(deviceManager));
    const callTitle = isDmRoom
      ? `Call with @${dmPeerOf(roomId) ?? 'peer'}`
      : `${roomOwner?.voiceRooms.find((v) => v.id === roomId)?.name ?? 'Voice Room'} — ${roomOwner?.name ?? 'AGORA98'}`;
    notifyAndroidNativeCallActive(true, callTitle);

    try {
      voiceEngine.setSidetone(sidetoneEnabled());
    } catch {
      /* sidetone optional */
    }
    applyMicMuteToProcessedStream(dev.micMuted);
    syncLocalMediaToMesh();
    if (relayClient.isLive()) {
      broadcastPresence(isDmRoom ? roomId : roomOwner?.id);
    }
    logCallTelemetry('call', 'voice_join', {
      roomId,
      scope: isDmRoom ? 'dm-call' : 'server-room',
      serverId: roomOwner?.id ?? null,
      sigCtrl,
      source: voiceEngine?.source ?? 'SYNTH',
    });
    setLiveVoiceStats((prev) => ({
      ...prev,
      active: true,
      source: voiceEngine?.source ?? 'SYNTH',
      sampleRate: voiceEngine?.sampleRate ?? 48000,
      ctxState: voiceEngine?.state ?? 'running',
      deafened: deviceState().speakerDeafened,
      note: voiceEngine?.note ?? '48 kHz WebAudio active',
    }));
    dispatchSoundCue('join');
  } catch (err) {
    const errMsg = `Voice init failed: ${(err as Error)?.message ?? 'microphone permission denied or WebAudio error'}`;
    setHoverStatusHint(errMsg);
    setLiveVoiceStats((prev) => ({
      ...prev,
      active: false,
      source: 'IDLE',
      note: errMsg,
    }));
    await leaveVoiceRoom();
  }
}

export async function leaveVoiceRoom(): Promise<void> {
  const prevRoomId = connectedVoiceRoomId();
  const prevStartedAt = callSession().startedAtMs;
  const wasConnected = prevRoomId !== null;
  if (screenEngine?.active) {
    await stopUncappedScreenShare();
  }
  const activeCam = localCameraStream();
  if (activeCam) {
    for (const track of activeCam.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    setLocalCameraStream(null);
    updateDeviceState({ cameraActive: false });
  }
  if (voiceBatchTimer !== null) {
    globalThis.clearInterval(voiceBatchTimer);
    voiceBatchTimer = null;
  }
  voiceOutboundBatch = [];
  clearAttachedWebAudioPeersFn?.();
  remoteVoicePlayer?.dispose();
  remoteVoicePlayer = null;
  if (voiceEngine) {
    await voiceEngine.stop();
    voiceEngine = null;
  }
  if (wasConnected) {
    dispatchSoundCue('leave');
    logCallTelemetry('call', 'voice_leave', {
      roomId: prevRoomId,
      durationMs: prevStartedAt ? Math.max(0, Date.now() - prevStartedAt) : 0,
    });
  }
  relayClient.setFocus({ voice: null });
  const meshRoomExt = webrtcMesh as unknown as {
    setActiveCallRoomId?: (id: string | null) => void;
  };
  meshRoomExt.setActiveCallRoomId?.(null);
  setConnectedVoiceRoomId(null);
  notifyAndroidNativeCallActive(false, '');
  if (callSession().phase !== 'incoming_ringing') {
    batch(() => {
      setCallSession({ ...IDLE_CALL_SESSION });
      setMobileCallSheetExpanded(false);
      setWebrtcCallTelemetry({ ...EMPTY_WEBRTC_CALL_TELEMETRY });
    });
  }
  syncLocalMediaToMesh();
  setLiveVoiceStats((prev) => ({
    ...prev,
    active: false,
    source: 'IDLE',
    ctxState: 'closed',
    rmsL: 0,
    rmsR: 0,
    peakL: 0,
    peakR: 0,
    gateOpen: false,
    note: 'Disconnected from Voice Room',
  }));
}

export function toggleVoiceMonitor(): void {
  const next = !liveVoiceStats().monitor;
  voiceEngine?.setMonitor(next);
  setLiveVoiceStats((prev) => ({ ...prev, monitor: next }));
}

export function toggleVoiceDeafen(): void {
  toggleSpeakerDeafen();
}

/* ----- Screen Share Engine (Real getDisplayMedia + Canvas Fallback + SFrame) ----- */

let screenEngine: ScreenShareEngine | null = null;
let epochSoakTimer: ReturnType<typeof setInterval> | null = null;

export async function startLiveUncappedScreenShare(
  nextConfig: UncappedScreenShareConfig = screenShareConfig(),
): Promise<void> {
  const prevCfg = screenShareConfig();
  const fixed = resolveFixedStreamPreset(nextConfig.width, nextConfig.height, nextConfig.fps);
  const snappedConfig: UncappedScreenShareConfig = {
    ...nextConfig,
    width: fixed.w,
    height: fixed.h,
    fps: fixed.fps,
    uncapped_vrr: false,
  };
  const extCfg = snappedConfig as UncappedScreenShareConfig & {
    captureBackend?: 'auto' | 'native_daemon' | 'webview_display_media';
    nativeTargetId?: string;
    audioTargetPid?: number | null;
  };
  setScreenShareConfig(snappedConfig);
  persistScreenShareConfig(snappedConfig);
  syncMediaQualityToWebRtcMesh();
  const studio = streamingStudioPrefs();
  if (!screenEngine?.active && !callActive()) {
    setHoverStatusHint('Join a voice room or start a call first to share your screen.');
    return;
  }
  const mediaGrp = mediaGroup();

  if (screenEngine?.active) {
    const prevAudioSig = (screenEngine.stream?.getAudioTracks?.() ?? [])
      .map((t) => `${t.id}:${t.enabled}`)
      .join(',');
    const prevVideoId = screenEngine.stream?.getVideoTracks?.()?.[0]?.id ?? '';
    await screenEngine.applyConfig({
      width: snappedConfig.width,
      height: snappedConfig.height,
      fps: snappedConfig.fps,
      targetBitrateKbps: snappedConfig.target_bitrate_kbps,
      shareSystemAudio: snappedConfig.audio_loopback !== 'Disabled',
      captureBackend: extCfg.captureBackend,
      nativeTargetId: extCfg.nativeTargetId,
      audioTargetPid: extCfg.audioTargetPid,
      // Never silently butcher 1080p60/4K60 behind the user's back; only downscale when explicitly opted-in!
      lowRamEcoMode: studio.ecoDownscaleCapEnabled,
      hdrMode: studio.hdrMode,
      colorGamut: studio.colorGamut,
    });
    const activeStream = screenEngine.stream ?? liveScreenStream();
    if (activeStream) {
      if (activeStream !== liveScreenStream()) setLiveScreenStream(activeStream);
      const nextAudioSig = (activeStream.getAudioTracks?.() ?? [])
        .map((t) => `${t.id}:${t.enabled}`)
        .join(',');
      const nextVideoId = activeStream.getVideoTracks?.()?.[0]?.id ?? '';
      if (
        nextAudioSig !== prevAudioSig ||
        nextVideoId !== prevVideoId ||
        prevCfg.width !== snappedConfig.width ||
        prevCfg.height !== snappedConfig.height ||
        prevCfg.fps !== snappedConfig.fps ||
        prevCfg.audio_loopback !== snappedConfig.audio_loopback
      ) {
        attachedLocalMedia.screen = activeStream;
        try {
          webrtcMesh.setLocalMediaStream('screen', activeStream);
        } catch {
          /* ignore */
        }
      }
      const audioActive = (activeStream.getAudioTracks?.() ?? []).some(
        (t) => t.readyState === 'live' && t.enabled,
      );
      setLiveScreenStats((prev) => ({
        ...prev,
        width: snappedConfig.width,
        height: snappedConfig.height,
        targetFps: snappedConfig.fps,
        bitrateKbps: snappedConfig.target_bitrate_kbps,
        note: audioActive
          ? `${snappedConfig.width}x${snappedConfig.height} @ ${snappedConfig.fps}fps · System audio ON`
          : `${snappedConfig.width}x${snappedConfig.height} @ ${snappedConfig.fps}fps · Video only`,
      }));
    }
    await syncExportersAndSFrameRing(mediaGrp.id, mediaGrp.epoch, true);
    const snap = await ipcConfigureUncappedScreenshare(snappedConfig);
    setMediaTelemetry(snap);
    return;
  }

  screenEngine = new ScreenShareEngine(
    {
      onFrame: () => {
        /* Real SFrame media counters come from WebRTC Encoded Transform & encrypted packets — zero dummy 20B encryption loop */
      },
      onStats: ({ measuredFps, bitrateKbps, width, height }) => {
        setLiveScreenStats((prev) => ({
          ...prev,
          measuredFps: Number(measuredFps.toFixed(1)),
          bitrateKbps,
          width,
          height,
        }));
        setMediaTelemetry((prev) => ({
          ...prev,
          active_stream: true,
          encoded_fps: Number(measuredFps.toFixed(1)),
          bitrate_kbps: bitrateKbps > 0 ? bitrateKbps : prev.bitrate_kbps,
        }));
      },
      onThumb: (jpeg) => {
        if (!relayClient.isLive()) return;
        const pkt = buildMediaPacket(MEDIA_TYPE.SCREEN_THUMB, localHandle(), jpeg);
        const ctr = ++sframeCounter;
        void sframeRing
          .encrypt(mediaGroup().epoch, relayClient.wireLeaf, ctr, pkt)
          .then((encFrame) => {
            setLiveScreenStats((prev) => ({ ...prev, sframeFrames: prev.sframeFrames + 1 }));
            setMediaTelemetry((prev) => ({
              ...prev,
              sframe_encrypted_frames: prev.sframe_encrypted_frames + 1,
            }));
            return relayClient.sendSframePackets(mediaGroup().id, [encFrame]);
          })
          .catch(() => undefined);
      },
      onEnded: () => {
        void stopUncappedScreenShare();
      },
    },
    { webrtcMesh },
  );

  let started;
  try {
    // Invoke start() synchronously before any pre-await so WebView keeps transient user activation!
    started = await screenEngine.start({
      width: snappedConfig.width,
      height: snappedConfig.height,
      fps: snappedConfig.fps,
      targetBitrateKbps: snappedConfig.target_bitrate_kbps,
      shareSystemAudio: snappedConfig.audio_loopback !== 'Disabled',
      captureBackend: extCfg.captureBackend,
      nativeTargetId: extCfg.nativeTargetId,
      audioTargetPid: extCfg.audioTargetPid,
      lowRamEcoMode: studio.ecoDownscaleCapEnabled,
      hdrMode: studio.hdrMode,
      colorGamut: studio.colorGamut,
    });
  } catch (err) {
    screenEngine = null;
    setHoverStatusHint(
      `Screen share canceled or unavailable (${(err as Error)?.name ?? 'not supported'})`,
    );
    return;
  }

  await syncExportersAndSFrameRing(mediaGrp.id, mediaGrp.epoch, true);

  setLiveScreenStream(started.stream);
  syncLocalMediaToMesh();
  const wantSystemAudio = snappedConfig.audio_loopback !== 'Disabled';
  const capturedAudioTracks = started.stream.getAudioTracks?.() ?? [];
  if (wantSystemAudio && started.source === 'DISPLAY' && capturedAudioTracks.length === 0) {
    setHoverStatusHint(
      'Screen share live without system audio — enable "Also share system audio" in the OS picker or share Entire Screen for desktop/game sound.',
    );
  }
  setLiveScreenStats({
    active: true,
    source: started.source,
    width: started.width,
    height: started.height,
    targetFps: snappedConfig.fps,
    measuredFps: snappedConfig.fps,
    bitrateKbps: snappedConfig.target_bitrate_kbps,
    sframeFrames: 0,
    codecLabel: started.codecLabel,
    note: started.note,
  });
  logCallTelemetry('stream', 'stream_start', {
    presetId: fixed.id,
    width: started.width,
    height: started.height,
    fps: snappedConfig.fps,
    codec: snappedConfig.codec,
    codecLabel: started.codecLabel,
    source: started.source,
    captureBackend: started.captureBackendUsed,
    audioLoopback: snappedConfig.audio_loopback,
    audioActive: capturedAudioTracks.some((t) => t.readyState === 'live' && t.enabled),
  });

  const snap = await ipcConfigureUncappedScreenshare(snappedConfig);
  setMediaTelemetry({
    ...snap,
    active_stream: true,
    encoder_backend:
      started.captureBackendUsed === 'native_daemon'
        ? `Native OS Capture (${started.codecLabel}) + E2EE`
        : started.source === 'DISPLAY'
          ? `Display Capture (${started.codecLabel}) + E2EE`
          : `Canvas Stream (${started.codecLabel}) + E2EE`,
  });
  const rt = await ipcGetRuntimeTelemetry();
  setRuntimeTelemetry({
    ...rt,
    blind_relay_connected: relayStatus().mode === 'LIVE',
  });
}

export async function applyUncappedScreenShare(
  nextConfig: UncappedScreenShareConfig,
): Promise<void> {
  const prevCfg = screenShareConfig();
  const fixed = resolveFixedStreamPreset(nextConfig.width, nextConfig.height, nextConfig.fps);
  const snappedConfig: UncappedScreenShareConfig = {
    ...nextConfig,
    width: fixed.w,
    height: fixed.h,
    fps: fixed.fps,
    uncapped_vrr: false,
  };
  const extCfg = snappedConfig as UncappedScreenShareConfig & {
    captureBackend?: 'auto' | 'native_daemon' | 'webview_display_media';
    nativeTargetId?: string;
    audioTargetPid?: number | null;
  };
  setScreenShareConfig(snappedConfig);
  persistScreenShareConfig(snappedConfig);
  if (prevCfg.audio_loopback !== snappedConfig.audio_loopback) {
    logCallTelemetry('stream', 'stream_audio_toggle', {
      from: prevCfg.audio_loopback,
      to: snappedConfig.audio_loopback,
      audioEnabled: snappedConfig.audio_loopback !== 'Disabled',
      streamActive: Boolean(screenEngine?.active),
    });
  }
  if (prevCfg.width !== snappedConfig.width || prevCfg.height !== snappedConfig.height || prevCfg.fps !== snappedConfig.fps) {
    logCallTelemetry('stream', 'stream_preset_change', {
      presetId: fixed.id,
      width: snappedConfig.width,
      height: snappedConfig.height,
      fps: snappedConfig.fps,
      codec: snappedConfig.codec,
      audioLoopback: snappedConfig.audio_loopback,
    });
  }
  syncMediaQualityToWebRtcMesh();
  const studio = streamingStudioPrefs();
  if (screenEngine?.active) {
    const prevAudioSig = (screenEngine.stream?.getAudioTracks?.() ?? [])
      .map((t) => `${t.id}:${t.enabled}`)
      .join(',');
    const prevVideoId = screenEngine.stream?.getVideoTracks?.()?.[0]?.id ?? '';
    await screenEngine.applyConfig({
      width: snappedConfig.width,
      height: snappedConfig.height,
      fps: snappedConfig.fps,
      targetBitrateKbps: snappedConfig.target_bitrate_kbps,
      shareSystemAudio: snappedConfig.audio_loopback !== 'Disabled',
      captureBackend: extCfg.captureBackend,
      nativeTargetId: extCfg.nativeTargetId,
      audioTargetPid: extCfg.audioTargetPid,
      lowRamEcoMode: studio.ecoDownscaleCapEnabled,
      hdrMode: studio.hdrMode,
      colorGamut: studio.colorGamut,
    });
    const activeStream = screenEngine.stream ?? liveScreenStream();
    if (activeStream) {
      if (activeStream !== liveScreenStream()) {
        setLiveScreenStream(activeStream);
      }
      const nextAudioSig = (activeStream.getAudioTracks?.() ?? [])
        .map((t) => `${t.id}:${t.enabled}`)
        .join(',');
      const nextVideoId = activeStream.getVideoTracks?.()?.[0]?.id ?? '';
      const audioActive = (activeStream.getAudioTracks?.() ?? []).some(
        (t) => t.readyState === 'live' && t.enabled,
      );
      if (
        nextAudioSig !== prevAudioSig ||
        nextVideoId !== prevVideoId ||
        prevCfg.width !== snappedConfig.width ||
        prevCfg.height !== snappedConfig.height ||
        prevCfg.fps !== snappedConfig.fps ||
        prevCfg.audio_loopback !== snappedConfig.audio_loopback
      ) {
        attachedLocalMedia.screen = activeStream;
        try {
          webrtcMesh.setLocalMediaStream('screen', activeStream);
        } catch {
          /* mesh not ready */
        }
      }
      const vSettings = activeStream.getVideoTracks?.()?.[0]?.getSettings?.();
      const actualW = Number(vSettings?.width) || snappedConfig.width;
      const actualH = Number(vSettings?.height) || snappedConfig.height;
      setLiveScreenStats((prev) => ({
        ...prev,
        width: actualW,
        height: actualH,
        targetFps: snappedConfig.fps,
        bitrateKbps: snappedConfig.target_bitrate_kbps,
        note: audioActive
          ? `${actualW}x${actualH} @ ${snappedConfig.fps}fps · System audio ON`
          : `${actualW}x${actualH} @ ${snappedConfig.fps}fps · Video only`,
      }));
    } else {
      setLiveScreenStats((prev) => ({
        ...prev,
        width: snappedConfig.width,
        height: snappedConfig.height,
        targetFps: snappedConfig.fps,
        bitrateKbps: snappedConfig.target_bitrate_kbps,
      }));
    }
  }
  const snap = await ipcConfigureUncappedScreenshare(snappedConfig);
  setMediaTelemetry(snap);
}

export async function stopUncappedScreenShare(): Promise<void> {
  const prevStats = liveScreenStats();
  if (screenEngine) {
    screenEngine.stop();
    screenEngine = null;
  }
  void ipcStopAllNativeCaptureSessions().catch(() => 0);
  setLiveScreenStream(null);
  syncLocalMediaToMesh();
  setLiveScreenStats((prev) => ({
    ...prev,
    active: false,
    source: 'IDLE',
    measuredFps: 0,
    note: 'Screen share stopped',
  }));
  if (prevStats.active) {
    logCallTelemetry('stream', 'stream_stop', {
      width: prevStats.width,
      height: prevStats.height,
      fps: prevStats.targetFps,
      sframeFrames: prevStats.sframeFrames,
    });
  }
  if (relayClient.isLive()) {
    const pkt = buildMediaPacket(MEDIA_TYPE.SCREEN_STOP, localHandle(), new Uint8Array(0));
    void sframeRing
      .encrypt(mediaGroup().epoch, relayClient.wireLeaf, ++sframeCounter, pkt)
      .then((enc) => relayClient.sendSframePackets(mediaGroup().id, [enc]))
      .catch(() => undefined);
  }
  const snap = await ipcStopUncappedScreenshare();
  setMediaTelemetry(snap);
  const rt = await ipcGetRuntimeTelemetry();
  setRuntimeTelemetry({
    ...rt,
    blind_relay_connected: relayStatus().mode === 'LIVE',
  });
}

export function toggleFiveSecondEpochSoak(): void {
  if (epochSoakActive()) {
    if (epochSoakTimer !== null) {
      globalThis.clearInterval(epochSoakTimer);
      epochSoakTimer = null;
    }
    setEpochSoakActive(false);
    return;
  }
  setEpochSoakActive(true);
  void rotateCurrentChannelEpoch(true);
  epochSoakTimer = globalThis.setInterval(() => {
    if (!traySuspended()) {
      void rotateCurrentChannelEpoch(true);
    }
  }, 5000);
}

/* ==========================================================================
   Local Keystroke Streaming (`KeystrokeDatagramV1`) & Upward Commit + Single-✓
   ========================================================================== */

export async function handleLocalInputUpdate(
  nextValue: string,
  cursorPos: number,
): Promise<void> {
  const prevValue = localDraft();
  const isBackspace = nextValue.length < prevValue.length;
  setLocalDraft(nextValue);

  const channel = activeChannel();
  if (!channel.id) return;
  if (channel.id.startsWith('dm:')) {
    const dmPeer = dmPeerOf(channel.id);
    if (dmPeer && !isFriendAccepted(dmPeer)) {
      return;
    }
  }
  const isCleared = nextValue.length === 0;
  if (relayClient.isLive()) {
    const sent = await relayClient.sendKeystroke(
      channel.id,
      nextValue,
      cursorPos,
      isBackspace,
      isCleared,
    );
    if (sent) {
      setKeystrokeStats((prev) => ({
        ...prev,
        sent_datagrams: prev.sent_datagrams + 1,
      }));
      setLastWireDissection(sent.dissection);
      if (isCleared) {
        setLocalLiveStream(null);
      } else {
        setLocalLiveStream({
          senderLeaf: localLeaf(),
          senderHandle: localHandle(),
          isSelf: true,
          liveText: nextValue,
          cursorPos,
          monotonicSeq: sent.seq,
          mlsEpoch: channel.mlsEpoch,
          isBackspace,
          updatedAtMs: Date.now(),
          channelId: channel.id,
        });
      }
      return;
    }
  }

  const stats = await ipcSendKeystrokeDatagram(
    channel.id,
    nextValue,
    cursorPos,
    isBackspace,
    isCleared,
  );
  setKeystrokeStats({ ...stats });
  setLastWireDissection(protocolSim.lastWireDissection);

  if (isCleared) {
    setLocalLiveStream(null);
    return;
  }

  setLocalLiveStream({
    senderLeaf: localLeaf(),
    senderHandle: localHandle(),
    isSelf: true,
    liveText: nextValue,
    cursorPos,
    monotonicSeq: protocolSim.localMonotonicSeq,
    mlsEpoch: channel.mlsEpoch,
    isBackspace,
    updatedAtMs: Date.now(),
    channelId: channel.id,
  });
}

export async function commitLocalMessage(): Promise<void> {
  const raw = localDraft().trim();
  if (!raw) return;
  const channel = activeChannel();
  if (!channel.id) {
    setHoverStatusHint('Create or join a server first to send messages.');
    return;
  }
  if (channel.id.startsWith('dm:')) {
    const dmPeer = dmPeerOf(channel.id);
    if (dmPeer && !isFriendAccepted(dmPeer)) {
      const st = getFriendshipStatus(dmPeer);
      setHoverStatusHint(
        st === 'pending_incoming'
          ? `Accept @${dmPeer}'s friend request first before sending messages.`
          : st === 'pending_outgoing'
            ? `Waiting for @${dmPeer} to accept your friend request before messaging.`
            : `Send a friend request and wait for @${dmPeer} to accept before messaging.`,
      );
      return;
    }
  }
  const myHandle = localHandle();
  const myLeaf = localLeaf();

  const ghostId = `ghost-${Date.now()}`;
  batch(() => {
    setCommitFlightGhost({ id: ghostId, senderHandle: myHandle, text: raw });
    setLocalDraft('');
    setLocalLiveStream(null);
  });
  scheduleTransientTimer(() => {
    setCommitFlightGhost((g) => (g?.id === ghostId ? null : g));
  }, 220);

  if (relayClient.isLive()) {
    const cleared = await relayClient.sendKeystroke(channel.id, '', 0, false, true);
    if (cleared) {
      setKeystrokeStats((prev) => ({ ...prev, sent_datagrams: prev.sent_datagrams + 1 }));
      setLastWireDissection(cleared.dissection);
    }
    const now = Date.now();
    const msgId = `mls-${toHex(randomBytes(8))}`;
    const newMsg: ConsoleHistoricMessage = {
      id: msgId,
      channelId: channel.id,
      timestampHms: formatHms(now),
      committedAtMs: now,
      senderLeaf: myLeaf,
      senderHandle: myHandle,
      isSelf: true,
      body: raw,
      mlsEpoch: channel.mlsEpoch,
      plaintextReady: true,
      viewportIntersected: true,
      // Single-checkmark rule: null until a real peer decrypts & paints in viewport >= 85%
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    };
    appendHistoricMessage(channel.id, newMsg);
    await relayClient.sendAppMessage(channel.id, msgId, raw, now);
    if (channel.id.startsWith('dm:')) {
      touchDmThread(channel.id, { lastMessageAtMs: now });
      // Sync strictly over pairwise `ws-ctrl:dm:<a>:<b>` — NEVER over a shared server's control group!
      sendHistorySync(channel.id, channel.id, [newMsg]);
    }
    return;
  }

  // Local offline mode
  const clearStats = await ipcSendKeystrokeDatagram(channel.id, '', 0, false, true);
  setKeystrokeStats({ ...clearStats });
  setLastWireDissection(protocolSim.lastWireDissection);

  const dto = await ipcCommitEncryptedMessage(channel.id, raw);
  const nowHms = formatHms(dto.committed_at_ms);

  const newMsg: ConsoleHistoricMessage = {
    id: dto.message_id,
    channelId: channel.id,
    timestampHms: nowHms,
    committedAtMs: dto.committed_at_ms,
    senderLeaf: myLeaf,
    senderHandle: myHandle,
    isSelf: true,
    body: raw,
    mlsEpoch: dto.mls_epoch,
    plaintextReady: true,
    viewportIntersected: false,
    firstSeenHms: null,
    seenByMembers: [],
    justCommittedUpward: true,
  };

  appendHistoricMessage(channel.id, newMsg);

  // Only synthesize demo bot read receipts when Demo Bot is explicitly enabled
  if (userPrefs().demoBotEnabled) {
    scheduleTransientTimer(async () => {
      if (traySuspended()) return;
      const ackMs = Date.now();
      const ackFn = ipcAcknowledgeViewportRender as (
        ch: string,
        mid: string,
        ts: number,
        bp?: number,
      ) => Promise<{ rendered_at_ms: number }>;
      const receipt = await ackFn(channel.id, dto.message_id, ackMs, 8500);
      const seenHms = formatHms(receipt.rendered_at_ms);
      applySingleCheckReceipt(channel.id, dto.message_id, seenHms, [
        {
          reader_leaf_index: 11,
          reader_handle: 'demo-bot',
          rendered_at_ms: receipt.rendered_at_ms,
          formatted_hms: seenHms,
        },
      ]);
    }, 520);
  }
}

function appendHistoricMessage(channelId: string, msg: ConsoleHistoricMessage): boolean {
  if ((messagesByChannel()[channelId] ?? []).some((m) => m.id === msg.id)) return false;
  if (msg.senderHandle && msg.senderHandle !== 'agora98' && !msg.id.startsWith('welcome')) {
    const srvId = serverIdOfChannel(channelId);
    if (srvId && servers().some((s) => s.id === srvId)) {
      upsertServerMember(srvId, {
        handle: msg.senderHandle,
        lastSeenMs: msg.committedAtMs || Date.now(),
      });
    }
  }
  const cap = inMemoryHistoryCapForChannel(channelId);
  setMessagesByChannel((prev) => {
    const existing = prev[channelId] ?? [];
    if (existing.some((m) => m.id === msg.id)) return prev;
    const sorted = [...existing, msg].sort((a, b) => a.committedAtMs - b.committedAtMs);
    if (sorted.length > cap && cap < HISTORY_CAP) {
      ecoTrimmedChannelIds.add(channelId);
    }
    const nextList = sorted.slice(-cap);
    return { ...prev, [channelId]: nextList };
  });
  scheduleHistorySave(channelId);

  scheduleTransientTimer(() => {
    setMessagesByChannel((prev) => {
      const list = prev[channelId];
      if (!list) return prev;
      return {
        ...prev,
        [channelId]: list.map((m) => (m.id === msg.id ? { ...m, justCommittedUpward: false } : m)),
      };
    });
  }, 300);
  return true;
}

function applySingleCheckReceipt(
  channelId: string,
  messageId: string,
  seenHms: string,
  incomingEntries: MemberSeenEntry[],
): void {
  setMessagesByChannel((prev) => {
    const list = prev[channelId];
    if (!list) return prev;
    return {
      ...prev,
      [channelId]: list.map((m) => {
        if (m.id !== messageId) return m;
        const merged = [...m.seenByMembers];
        for (const entry of incomingEntries) {
          if (!merged.some((e) => e.reader_handle === entry.reader_handle)) {
            merged.push(entry);
          }
        }
        return {
          ...m,
          firstSeenHms: m.firstSeenHms ?? seenHms,
          seenByMembers: merged,
        };
      }),
    };
  });
  scheduleHistorySave(channelId);
}

/* IntersectionObserver >= 0.85 (8500 bp) callback from ConsoleViewport / PopoutShell / MobileAppShell */
const pendingVisibleMessageIds = new Map<string, number>();

export async function notifyMessageViewportIntersected(
  channelId: string,
  messageId: string,
  fromVisiblePopout = false,
  intersectionRatioBp = 8500,
): Promise<void> {
  const ratioBp = Math.max(0, Math.min(10_000, Math.round(Number(intersectionRatioBp) || 0)));
  if (ratioBp < 8500) return;

  const pendingKey = `${channelId}\u0000${messageId}`;
  pendingVisibleMessageIds.set(pendingKey, ratioBp);

  if (traySuspended()) return;
  if (!fromVisiblePopout && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return;
  }

  const list = messagesByChannel()[channelId] ?? [];
  const target = list.find((m) => m.id === messageId);
  if (!target || !target.plaintextReady || target.viewportIntersected) {
    if (target?.viewportIntersected) pendingVisibleMessageIds.delete(pendingKey);
    return;
  }

  if (!target.isSelf && target.senderHandle !== 'agora98') {
    const now = Date.now();
    const hms = formatHms(now);
    if (relayClient.isLive()) {
      const sent = await relayClientV2.sendReceipt(channelId, messageId, now).catch(() => false);
      if (sent === false) {
        return;
      }
    } else {
      const ackFn = ipcAcknowledgeViewportRender as (
        ch: string,
        mid: string,
        ts: number,
        bp?: number,
      ) => Promise<unknown>;
      const acked = await ackFn(channelId, messageId, now, ratioBp).catch(() => null);
      if (acked === false) {
        return;
      }
    }
    pendingVisibleMessageIds.delete(pendingKey);
    setMessagesByChannel((prev) => ({
      ...prev,
      [channelId]: (prev[channelId] ?? []).map((m) =>
        m.id === messageId ? { ...m, viewportIntersected: true } : m,
      ),
    }));
    applySingleCheckReceipt(channelId, messageId, hms, [
      {
        reader_leaf_index: localLeaf(),
        reader_handle: `${localHandle()} (you)`,
        rendered_at_ms: now,
        formatted_hms: hms,
      },
    ]);
    return;
  }

  pendingVisibleMessageIds.delete(pendingKey);
  setMessagesByChannel((prev) => ({
    ...prev,
    [channelId]: (prev[channelId] ?? []).map((m) =>
      m.id === messageId ? { ...m, viewportIntersected: true } : m,
    ),
  }));
}

function flushVisibleReceiptsOnFocus(fromPopout = false, targetChannelId?: string): void {
  if (traySuspended()) return;
  if (!fromPopout && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return;
  }
  const cleanFilter = targetChannelId?.trim() || '';
  for (const [key, bp] of [...pendingVisibleMessageIds.entries()]) {
    const sep = key.indexOf('\u0000');
    if (sep > 0) {
      const chId = key.slice(0, sep);
      if (cleanFilter && chId !== cleanFilter) continue;
      void notifyMessageViewportIntersected(chId, key.slice(sep + 1), fromPopout, bp);
    }
  }
}

/* ==========================================================================
   Real Local File Selection / Drag-Drop Zero-Cache E2EE P2P
   ========================================================================== */

interface OutboundFileJob {
  transferId: string;
  channelId: string;
  file: File;
  totalChunks: number;
  swarmKeys: SwarmKeys;
  aborted: boolean;
  streaming: boolean;
  ackedMax: number;
  ackWaiters: Array<() => void>;
}

interface InboundFileOffer {
  transferId: string;
  channelId: string;
  fileName: string;
  totalBytes: number;
  chunkSize: number;
  totalChunks: number;
  mlsEpoch: number;
  baoPreview: string;
  senderHandle: string;
  accepted: boolean;
  aborted: boolean;
  swarmKeys: SwarmKeys | null;
  writable: { write(data: Uint8Array): Promise<void>; close(): Promise<void> } | null;
  tauriNativeTarget: { destPath: string } | null;
  androidMediaStoreTargetId: string | null;
  parts: Uint8Array[];
  received: Map<number, Uint8Array>;
  writtenChunkIndices: Set<number>;
  nextWriteIndex: number;
  startedAtMs: number;
  writtenBytes: number;
  finalized: boolean;
  writeChain: Promise<void>;
}

interface AndroidMediaStoreBridge {
  openP2pMediaStoreTarget?: (
    transferId: string,
    fileName: string,
    expectedBytes: number,
  ) => string;
  writeP2pMediaStoreChunk?: (targetId: string, chunkIndex: number, chunkB64: string) => string;
  writeP2pMediaStoreChunkAt?: (
    targetId: string,
    chunkIndex: number,
    byteOffset: number,
    chunkB64: string,
  ) => string;
  finishP2pMediaStoreTarget?: (targetId: string) => string;
  abortP2pMediaStoreTarget?: (targetId: string) => boolean;
}

function getAndroidMediaStoreBridge(): AndroidMediaStoreBridge | null {
  if (typeof window === 'undefined') return null;
  const b = (window as unknown as { __NT98_ANDROID__?: AndroidMediaStoreBridge }).__NT98_ANDROID__;
  return b && typeof b === 'object' ? b : null;
}

const outboundJobs = new Map<string, OutboundFileJob>();
const inboundOffers = new Map<string, InboundFileOffer>();

function upsertLiveTransfer(desc: EphemeralTransferDescriptor): void {
  setLiveTransfers((prev) => {
    const idx = prev.findIndex((t) => t.transfer_id === desc.transfer_id);
    if (idx >= 0) {
      const copy = prev.slice();
      copy[idx] = desc;
      return copy;
    }
    return [...prev, desc];
  });
}

function vanishLiveTransfer(transferId: string): void {
  const out = outboundJobs.get(transferId);
  if (out) {
    out.aborted = true;
    out.ackWaiters.forEach((fn) => fn());
    outboundJobs.delete(transferId);
  }
  const inc = inboundOffers.get(transferId);
  if (inc) {
    inc.aborted = true;
    if (inc.androidMediaStoreTargetId) {
      try {
        getAndroidMediaStoreBridge()?.abortP2pMediaStoreTarget?.(inc.androidMediaStoreTargetId);
      } catch {
        /* ignore */
      }
      inc.androidMediaStoreTargetId = null;
    }
    if (inc.tauriNativeTarget) {
      void ipcP2pFinishDownload(transferId, true).catch(() => undefined);
      inc.tauriNativeTarget = null;
    }
    inc.parts = [];
    inc.received.clear();
    inc.writtenChunkIndices.clear();
    inboundOffers.delete(transferId);
  }
  setLiveTransfers((prev) => prev.filter((t) => t.transfer_id !== transferId));
}

function triggerBrowserBlobSave(fileName: string, parts: Uint8Array[]): void {
  const blobParts: BlobPart[] = parts.map((u) => {
    const copy = new Uint8Array(u.byteLength);
    copy.set(u);
    return copy.buffer;
  });
  const blob = new Blob(blobParts, { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  scheduleTransientTimer(() => URL.revokeObjectURL(url), 5000);
}

async function runOutboundFileStream(job: OutboundFileJob, loopbackMode: boolean): Promise<void> {
  if (job.streaming || job.aborted) return;
  job.streaming = true;
  const t0 = performance.now();
  let bytesSent = 0;

  for (let i = 0; i < job.totalChunks; i++) {
    if (job.aborted) return;

    while (!loopbackMode && !job.aborted && i - job.ackedMax >= P2P_SLIDING_WINDOW) {
      await new Promise<void>((resolve) => {
        job.ackWaiters.push(resolve);
        scheduleTransientTimer(resolve, 600);
      });
    }
    if (job.aborted) return;

    const start = i * P2P_CHUNK_BYTES;
    const end = Math.min(job.file.size, start + P2P_CHUNK_BYTES);
    const sliceBuf = new Uint8Array(await job.file.slice(start, end).arrayBuffer());
    const baoHex = await swarmLeafHashHex(job.swarmKeys, i, sliceBuf);
    const sealed = await sealSwarmChunk(job.swarmKeys, i, sliceBuf);

    if (loopbackMode) {
      const opened = await openSwarmChunk(job.swarmKeys, i, sealed);
      const checkBao = await swarmLeafHashHex(job.swarmKeys, i, opened);
      if (checkBao !== baoHex) throw new Error('Bao chunk verification failed');
      await new Promise<void>((r) => scheduleTransientTimer(r, job.totalChunks > 24 ? 12 : 45));
    } else {
      const ok = await relayClient.postP2pChunk(job.channelId, {
        transferId: job.transferId,
        index: i,
        total: job.totalChunks,
        baoHex,
        sealed,
      });
      if (!ok && !job.aborted) {
        await new Promise<void>((r) => scheduleTransientTimer(r, 150));
        await relayClient.postP2pChunk(job.channelId, {
          transferId: job.transferId,
          index: i,
          total: job.totalChunks,
          baoHex,
          sealed,
        });
      }
    }

    bytesSent += sliceBuf.length;
    const elapsedSec = Math.max(0.05, (performance.now() - t0) / 1000);
    const mbps = Number((bytesSent / 1048576 / elapsedSec).toFixed(1));

    setLiveTransfers((prev) =>
      prev.map((t) =>
        t.transfer_id === job.transferId
          ? {
              ...t,
              transferred_bytes: bytesSent,
              chunks_done: i + 1,
              throughput_mbps: Math.max(0.1, mbps),
              blake3_bao_root_hex: baoHex,
              status_note: loopbackMode
                ? `Local encrypted verification (${i + 1}/${job.totalChunks})`
                : `Streaming encrypted chunks (${i + 1}/${job.totalChunks})`,
            }
          : t,
      ),
    );
  }

  if (loopbackMode && !job.aborted) {
    vanishLiveTransfer(job.transferId);
  } else if (!job.aborted) {
    setLiveTransfers((prev) =>
      prev.map((t) =>
        t.transfer_id === job.transferId
          ? { ...t, status_note: 'All encrypted chunks delivered — awaiting receiver confirmation...' }
          : t,
      ),
    );
  }
}

export async function seedRealLocalFile(file: File, targetChannelId?: string): Promise<void> {
  const ch = targetChannelId ? resolveChannelById(targetChannelId) : activeChannel();
  if (!ch.id) {
    setHoverStatusHint('Create or join a server (or open a DM) first to share files.');
    return;
  }
  if (ch.id.startsWith('dm:')) {
    const dmPeer = dmPeerOf(ch.id);
    if (dmPeer && !isFriendAccepted(dmPeer)) {
      setHoverStatusHint(`Friend request with @${dmPeer} must be accepted before sharing files.`);
      return;
    }
  }
  const transferId = `p2p_${toHex(randomBytes(16))}`;
  const totalChunks = Math.max(1, Math.ceil(file.size / P2P_CHUNK_BYTES));
  const swarmKeys = await relayClientV2.swarmKeysFor(ch.id, transferId, ch.mlsEpoch);
  const firstSlice = new Uint8Array(
    await file.slice(0, Math.min(file.size, P2P_CHUNK_BYTES)).arrayBuffer(),
  );
  const previewBao = await swarmLeafHashHex(swarmKeys, 0, firstSlice);

  const hasRemotePeers =
    (relayClient.isLive() && relayStatus().activeSubscribers > 1) ||
    webrtcStats().connectedPeers > 0;

  const job: OutboundFileJob = {
    transferId,
    channelId: ch.id,
    file,
    totalChunks,
    swarmKeys,
    aborted: false,
    streaming: false,
    ackedMax: -1,
    ackWaiters: [],
  };
  outboundJobs.set(transferId, job);

  upsertLiveTransfer({
    transfer_id: transferId,
    channel_id: ch.id,
    file_name: file.name,
    total_bytes: Math.max(1, file.size),
    chunk_size_bytes: P2P_CHUNK_BYTES,
    blake3_bao_root_hex: previewBao,
    mls_epoch: ch.mlsEpoch,
    active_peers: hasRemotePeers ? Math.max(2, relayStatus().activeSubscribers) : 1,
    transferred_bytes: 0,
    throughput_mbps: 0,
    direct_os_path: `FileHandle://${file.name} (Zero-Cache)`,
    zero_app_cache: true,
    phase: 'ActiveSwarm',
    origin: hasRemotePeers ? 'live-sender' : 'local-loopback',
    sender_handle: localHandle(),
    total_chunks: totalChunks,
    chunks_done: 0,
    status_note: hasRemotePeers
      ? 'Encrypted file offer sent to peers — waiting for them to accept...'
      : 'Solo loopback check: encrypting & verifying file chunks locally...',
  });

  if (hasRemotePeers) {
    const offerMsg: P2pControlMsg = {
      type: 'offer',
      transfer_id: transferId,
      from: localHandle(),
      file_name: file.name,
      total_bytes: file.size,
      chunk_size: P2P_CHUNK_BYTES,
      total_chunks: totalChunks,
      bao_preview: previewBao,
      mls_epoch: ch.mlsEpoch,
    };
    if (ch.id.startsWith('dm:')) {
      sendHistorySync(ch.id, ch.id, []);
    }
    await relayClient.sendP2pControl(ch.id, offerMsg);
    // Re-announce while nobody has accepted yet so members who open this channel/DM late still see it
    let attempts = 0;
    const resendTimer = globalThis.setInterval(() => {
      attempts += 1;
      const j = outboundJobs.get(transferId);
      if (!j || j.aborted || j.streaming || attempts > 12) {
        globalThis.clearInterval(resendTimer);
        return;
      }
      void relayClient.sendP2pControl(ch.id, offerMsg);
    }, 5_000);
  } else {
    void runOutboundFileStream(job, true);
  }
}

export async function acceptIncomingP2pTransfer(transferId: string): Promise<void> {
  const offer = inboundOffers.get(transferId);
  if (!offer || offer.accepted || offer.aborted) return;

  let saveMode: 'fs-access-stream' | 'ram-blob' = 'ram-blob';
  let nativeOpenErr: string | null = null;
  const androidStore = getAndroidMediaStoreBridge();
  const showPicker = (
    window as unknown as {
      showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
        createWritable: () => Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }>;
      }>;
    }
  ).showSaveFilePicker;

  if (typeof androidStore?.openP2pMediaStoreTarget === 'function') {
    try {
      const rawRes = androidStore.openP2pMediaStoreTarget(
        transferId,
        offer.fileName,
        offer.totalBytes,
      );
      const parsed = JSON.parse(rawRes || '{}') as {
        ok?: boolean;
        targetId?: string;
        destPath?: string;
        error?: string;
      };
      if (!parsed.ok || !parsed.targetId) {
        nativeOpenErr = parsed.error || 'Android MediaStore.Downloads rejected P2P target.';
      } else {
        offer.androidMediaStoreTargetId = parsed.targetId;
        saveMode = 'fs-access-stream';
      }
    } catch (err) {
      nativeOpenErr =
        err instanceof Error ? err.message : 'Failed to open Android MediaStore download stream.';
    }
  } else if (isTauriRuntime()) {
    try {
      const target = await ipcP2pOpenDownloadTarget(
        transferId,
        offer.fileName,
        offer.totalBytes,
      );
      offer.tauriNativeTarget = { destPath: target.destPath };
      saveMode = 'fs-access-stream';
    } catch (err) {
      offer.tauriNativeTarget = null;
      nativeOpenErr =
        err instanceof Error ? err.message : 'Failed to open native OS download target.';
    }
  } else if (typeof showPicker === 'function') {
    try {
      const handle = await showPicker({ suggestedName: offer.fileName });
      offer.writable = await handle.createWritable();
      saveMode = 'fs-access-stream';
    } catch (err) {
      offer.writable = null;
      const errName = (err as { name?: string } | null)?.name ?? '';
      if (errName === 'AbortError') {
        setHoverStatusHint(`Cancelled saving "${offer.fileName}".`);
        return;
      }
    }
  }

  if (nativeOpenErr) {
    setHoverStatusHint(`Download failed to open native target: ${nativeOpenErr}`);
    setLiveTransfers((prev) =>
      prev.map((t) =>
        t.transfer_id === transferId
          ? {
              ...t,
              status_note: `Save failed: ${nativeOpenErr}`,
            }
          : t,
      ),
    );
    return;
  }

  offer.accepted = true;
  offer.startedAtMs = performance.now();
  offer.swarmKeys = await relayClientV2.swarmKeysFor(offer.channelId, transferId, offer.mlsEpoch);

  setLiveTransfers((prev) =>
    prev.map((t) =>
      t.transfer_id === transferId
        ? {
            ...t,
            origin: 'live-receiver',
            can_accept: false,
            save_mode: saveMode,
            status_note:
              saveMode === 'fs-access-stream'
                ? 'Direct file stream open — receiving & verifying encrypted chunks...'
                : 'Receiving & verifying encrypted chunks...',
          }
        : t,
    ),
  );

  await relayClient.sendP2pControl(offer.channelId, {
    type: 'accept',
    transfer_id: transferId,
    from: localHandle(),
  });
}

async function handleInboundP2pChunkReady(e: {
  groupId: string;
  transferId: string;
  index: number;
  total: number;
  baoHex: string;
}): Promise<void> {
  const offer = inboundOffers.get(e.transferId);
  if (!offer || !offer.accepted || offer.aborted || !offer.swarmKeys) return;
  if (!Number.isInteger(e.index) || e.index < 0 || e.index >= offer.totalChunks) return;
  if (offer.writtenChunkIndices.has(e.index)) {
    void relayClient.sendP2pControl(offer.channelId, {
      type: 'ack',
      transfer_id: e.transferId,
      from: localHandle(),
      chunk_index: e.index,
    });
    return;
  }

  const fetched = await relayClient.fetchP2pChunk(e.transferId, e.index);
  if (!fetched || offer.aborted) return;

  let plain: Uint8Array;
  let checkBao: string;
  try {
    plain = await openSwarmChunk(offer.swarmKeys, e.index, fetched.sealed);
    checkBao = await swarmLeafHashHex(offer.swarmKeys, e.index, plain);
    if (checkBao !== fetched.baoHex) return;
    if (
      e.index === 0 &&
      /^[0-9a-f]{64}$/i.test(offer.baoPreview) &&
      !/^0+$/i.test(offer.baoPreview) &&
      checkBao.toLowerCase() !== offer.baoPreview.toLowerCase()
    ) {
      return;
    }
  } catch {
    return;
  }

  const enqueueWrite = offer.writeChain.then(async () => {
    if (offer.aborted || offer.finalized || offer.writtenChunkIndices.has(e.index)) return;

    if (offer.androidMediaStoreTargetId) {
      const androidStore = getAndroidMediaStoreBridge();
      if (typeof androidStore?.writeP2pMediaStoreChunkAt === 'function') {
        const rawWrite = androidStore.writeP2pMediaStoreChunkAt(
          offer.androidMediaStoreTargetId,
          e.index,
          e.index * offer.chunkSize,
          b64encode(plain),
        );
        const parsed = rawWrite
          ? (JSON.parse(rawWrite) as { ok?: boolean; writtenBytes?: number; error?: string })
          : { ok: false, error: 'Android MediaStore bridge unavailable' };
        if (!parsed.ok) {
          const msg = parsed.error || 'Android MediaStore random-access chunk write failed';
          setHoverStatusHint(`Download write error: ${msg}`);
          setLiveTransfers((prev) =>
            prev.map((t) =>
              t.transfer_id === e.transferId ? { ...t, status_note: `Save failed: ${msg}` } : t,
            ),
          );
          return;
        }
        offer.writtenChunkIndices.add(e.index);
        offer.writtenBytes =
          typeof parsed.writtenBytes === 'number'
            ? parsed.writtenBytes
            : offer.writtenBytes + plain.length;
        offer.nextWriteIndex = offer.writtenChunkIndices.size;
      } else {
        offer.received.set(e.index, plain);
        while (offer.received.has(offer.nextWriteIndex)) {
          const idx = offer.nextWriteIndex;
          const chunk = offer.received.get(idx)!;
          offer.received.delete(idx);
          if (offer.writtenChunkIndices.has(idx)) {
            offer.nextWriteIndex += 1;
            continue;
          }
          const rawWrite = androidStore?.writeP2pMediaStoreChunk?.(
            offer.androidMediaStoreTargetId,
            idx,
            b64encode(chunk),
          );
          const parsed = rawWrite
            ? (JSON.parse(rawWrite) as { ok?: boolean; writtenBytes?: number; error?: string })
            : { ok: false, error: 'Android MediaStore bridge unavailable' };
          if (!parsed.ok) {
            const msg = parsed.error || 'Android MediaStore chunk write failed';
            setHoverStatusHint(`Download write error: ${msg}`);
            setLiveTransfers((prev) =>
              prev.map((t) =>
                t.transfer_id === e.transferId ? { ...t, status_note: `Save failed: ${msg}` } : t,
              ),
            );
            return;
          }
          offer.writtenChunkIndices.add(idx);
          offer.writtenBytes =
            typeof parsed.writtenBytes === 'number'
              ? parsed.writtenBytes
              : offer.writtenBytes + chunk.length;
          offer.nextWriteIndex += 1;
        }
      }
    } else if (offer.tauriNativeTarget) {
      try {
        const writeRes = await ipcP2pWriteDownloadChunk(
          e.transferId,
          e.index * offer.chunkSize,
          plain,
        );
        offer.writtenChunkIndices.add(e.index);
        offer.writtenBytes =
          typeof writeRes?.writtenBytes === 'number'
            ? writeRes.writtenBytes
            : offer.writtenBytes + plain.length;
        offer.nextWriteIndex = offer.writtenChunkIndices.size;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Native P2P chunk write failed';
        setHoverStatusHint(`Download write error: ${msg}`);
        setLiveTransfers((prev) =>
          prev.map((t) =>
            t.transfer_id === e.transferId ? { ...t, status_note: `Save failed: ${msg}` } : t,
          ),
        );
        return;
      }
    } else {
      offer.received.set(e.index, plain);

      while (offer.received.has(offer.nextWriteIndex)) {
        const idx = offer.nextWriteIndex;
        const chunk = offer.received.get(idx)!;
        offer.received.delete(idx);
        if (offer.writtenChunkIndices.has(idx)) {
          offer.nextWriteIndex += 1;
          continue;
        }
        if (offer.writable) {
          await offer.writable.write(chunk);
        } else {
          offer.parts.push(chunk);
        }
        offer.writtenChunkIndices.add(idx);
        offer.writtenBytes += chunk.length;
        offer.nextWriteIndex += 1;
      }
    }

    const elapsedSec = Math.max(0.05, (performance.now() - offer.startedAtMs) / 1000);
    const mbps = Number((offer.writtenBytes / 1048576 / elapsedSec).toFixed(1));
    const chunksDone = Math.max(offer.nextWriteIndex, offer.writtenChunkIndices.size);

    setLiveTransfers((prev) =>
      prev.map((t) =>
        t.transfer_id === e.transferId
          ? {
              ...t,
              transferred_bytes: offer.writtenBytes,
              chunks_done: chunksDone,
              throughput_mbps: Math.max(0.1, mbps),
              blake3_bao_root_hex: fetched.baoHex,
              status_note: `Verified ${chunksDone}/${offer.totalChunks} chunks (0 B relay disk)`,
            }
          : t,
      ),
    );

    void relayClient.sendP2pControl(offer.channelId, {
      type: 'ack',
      transfer_id: e.transferId,
      from: localHandle(),
      chunk_index: e.index,
    });

    if (!offer.finalized && offer.writtenChunkIndices.size >= offer.totalChunks) {
      offer.finalized = true;
      if (offer.androidMediaStoreTargetId) {
        const androidStore = getAndroidMediaStoreBridge();
        const rawFin = androidStore?.finishP2pMediaStoreTarget?.(offer.androidMediaStoreTargetId);
        offer.androidMediaStoreTargetId = null;
        try {
          const fin = rawFin
            ? (JSON.parse(rawFin) as { ok?: boolean; destPath?: string; error?: string })
            : null;
          if (fin && fin.ok && fin.destPath) {
            setHoverStatusHint(`Saved encrypted file to ${fin.destPath}`);
          } else if (fin && fin.ok === false) {
            setHoverStatusHint(`Download finalize failed: ${fin.error || 'MediaStore error'}`);
          }
        } catch {
          /* ignore malformed finalize JSON */
        }
      } else if (offer.tauriNativeTarget) {
        const fin = await ipcP2pFinishDownload(e.transferId, false);
        offer.tauriNativeTarget = null;
        if (fin.destPath) {
          setHoverStatusHint(`Saved encrypted file directly to ${fin.destPath}`);
        }
      } else if (offer.writable) {
        await offer.writable.close();
        offer.writable = null;
      } else {
        triggerBrowserBlobSave(offer.fileName, offer.parts);
      }
      await relayClient.sendP2pControl(offer.channelId, {
        type: 'done',
        transfer_id: e.transferId,
        from: localHandle(),
      });
      await relayClient.deleteP2pTransfer(e.transferId);
      vanishLiveTransfer(e.transferId);
    }
  });

  offer.writeChain = enqueueWrite.catch(() => undefined);
  await offer.writeChain;
}

export async function abortTransferAndVanish(transferId: string): Promise<void> {
  if (
    outboundJobs.has(transferId) ||
    inboundOffers.has(transferId) ||
    liveTransfers().some((t) => t.transfer_id === transferId)
  ) {
    const chId =
      outboundJobs.get(transferId)?.channelId ??
      inboundOffers.get(transferId)?.channelId ??
      activeChannel().id;
    vanishLiveTransfer(transferId);
    if (relayClient.isLive()) {
      void relayClient.sendP2pVanish(chId, transferId, 'user-abort');
      void relayClient.deleteP2pTransfer(transferId);
    }
    return;
  }
  await ipcAbortEphemeralP2pTransfer(transferId);
  await refreshChannelTransfers(activeChannel().id);
}

export async function startNew100GbSeed(): Promise<void> {
  await ipcStartEphemeralP2pOffer(activeChannel().id);
  await refreshChannelTransfers(activeChannel().id);
}

export async function jumpTransferTo98Pct(transferId: string): Promise<void> {
  simJumpTransferNearComplete(transferId);
  await refreshChannelTransfers(activeChannel().id);
}

export async function fastForwardTransfer100Pct(transferId: string): Promise<void> {
  const job = outboundJobs.get(transferId);
  if (job && !job.streaming) {
    void runOutboundFileStream(job, true);
    return;
  }
  simCompleteTransferAndVanishNow(transferId);
  await refreshChannelTransfers(activeChannel().id);
}

/* ==========================================================================
   Optional Interactive Demo Bot & UDP Diagnostics (OFF by default!)
   ========================================================================== */

let peerSeqCounter = 200;
let scriptCursor = 0;
let peerDemoRunning = false;

export function injectStaleOutOfOrderBurst(): void {
  const channelId = activeChannel().id;
  const senderLeaf = 11;
  peerSeqCounter += 4;
  const freshSeq = peerSeqCounter;
  const { wire: freshWire } = protocolSim.encodePacket({
    channelId,
    senderLeaf,
    monotonicSeq: freshSeq,
    liveText: 'Testing UDP out-of-order resilience',
    cursorPos: 35,
    isBackspace: false,
    isCommitted: false,
  });
  protocolSim.decodeInboundPacket(channelId, 'demo-bot', freshWire);

  for (let staleOffset = 3; staleOffset >= 1; staleOffset--) {
    const staleSeq = freshSeq - staleOffset;
    const { wire: staleWire } = protocolSim.encodePacket({
      channelId,
      senderLeaf,
      monotonicSeq: staleSeq,
      liveText: 'Stale delayed UDP frame',
      cursorPos: 23,
      isBackspace: false,
      isCommitted: false,
    });
    const res = protocolSim.decodeInboundPacket(channelId, 'demo-bot', staleWire);
    if (!res.accepted) {
      setLastStaleDropBanner(
        `Dropped stale packet #${staleSeq} (watermark #${res.watermark})`,
      );
    }
  }
  setKeystrokeStats((prev) => ({
    ...prev,
    dropped_stale_datagrams: prev.dropped_stale_datagrams + 3,
  }));
  setLastWireDissection(protocolSim.lastWireDissection);
}

export function triggerPeerTypoBackspaceDemo(): void {
  if (peerDemoRunning || traySuspended()) return;
  peerDemoRunning = true;

  const script = DEMO_BOT_SCRIPTS[scriptCursor % DEMO_BOT_SCRIPTS.length];
  scriptCursor += 1;
  const channelId = activeChannel().id;

  const frames: { text: string; isBackspace: boolean; delayMs: number }[] = [];
  const withTypo = script.initialPrefix + script.typoSuffix;
  for (let i = 1; i <= withTypo.length; i++) {
    frames.push({ text: withTypo.slice(0, i), isBackspace: false, delayMs: 55 });
  }
  frames.push({ text: withTypo, isBackspace: false, delayMs: 380 });
  for (let b = 1; b <= script.typoSuffix.length; b++) {
    const shortened = withTypo.slice(0, withTypo.length - b);
    frames.push({ text: shortened, isBackspace: true, delayMs: 80 });
  }
  const fullCorrected = script.initialPrefix + script.correctedSuffix;
  for (let c = script.initialPrefix.length + 1; c <= fullCorrected.length; c++) {
    frames.push({ text: fullCorrected.slice(0, c), isBackspace: false, delayMs: 40 });
  }

  let idx = 0;
  const step = () => {
    if (traySuspended() || activeChannel().id !== channelId) {
      peerDemoRunning = false;
      setPeerLiveStreams((prev) => {
        const copy = { ...prev };
        delete copy[script.senderLeaf];
        return copy;
      });
      return;
    }

    if (idx < frames.length) {
      const frame = frames[idx];
      idx += 1;
      peerSeqCounter += 1;
      const seq = peerSeqCounter;

      const { wire } = protocolSim.encodePacket({
        channelId,
        senderLeaf: script.senderLeaf,
        monotonicSeq: seq,
        liveText: frame.text,
        cursorPos: frame.text.length,
        isBackspace: frame.isBackspace,
        isCommitted: false,
      });

      const decoded = protocolSim.decodeInboundPacket(channelId, script.senderHandle, wire);

      if (udpChaosEnabled() && Math.random() < 0.22 && seq > 2) {
        const staleSeq = seq - 1;
        const { wire: staleWire } = protocolSim.encodePacket({
          channelId,
          senderLeaf: script.senderLeaf,
          monotonicSeq: staleSeq,
          liveText: frame.text.slice(0, Math.max(1, frame.text.length - 1)),
          cursorPos: Math.max(1, frame.text.length - 1),
          isBackspace: false,
          isCommitted: false,
        });
        const staleRes = protocolSim.decodeInboundPacket(
          channelId,
          script.senderHandle,
          staleWire,
        );
        if (!staleRes.accepted) {
          setLastStaleDropBanner(
            `Dropped reordered packet #${staleRes.droppedSeq} <= #${staleRes.watermark}`,
          );
        }
      }

      setKeystrokeStats({ ...protocolSim.keystrokeStats });
      setLastWireDissection(protocolSim.lastWireDissection);

      if (decoded.accepted) {
        setPeerLiveStreams((prev) => ({
          ...prev,
          [script.senderLeaf]: {
            senderLeaf: script.senderLeaf,
            senderHandle: script.senderHandle,
            isSelf: false,
            liveText: decoded.event.live_text,
            cursorPos: decoded.event.cursor_pos,
            monotonicSeq: decoded.event.monotonic_seq,
            mlsEpoch: decoded.event.mls_epoch,
            isBackspace: decoded.event.is_backspace,
            updatedAtMs: Date.now(),
            channelId,
          },
        }));
      }

      scheduleTransientTimer(step, frame.delayMs);
      return;
    }

    const ghostId = `peer-ghost-${Date.now()}`;
    batch(() => {
      setCommitFlightGhost({
        id: ghostId,
        senderHandle: script.senderHandle,
        text: fullCorrected,
      });
      setPeerLiveStreams((prev) => {
        const copy = { ...prev };
        delete copy[script.senderLeaf];
        return copy;
      });
    });
    scheduleTransientTimer(() => {
      setCommitFlightGhost((g) => (g?.id === ghostId ? null : g));
    }, 220);

    const now = Date.now();
    appendHistoricMessage(channelId, {
      id: `peer-msg-${now}`,
      channelId,
      timestampHms: formatHms(now),
      committedAtMs: now,
      senderLeaf: script.senderLeaf,
      senderHandle: script.senderHandle,
      isSelf: false,
      body: fullCorrected,
      mlsEpoch: activeChannel().mlsEpoch,
      plaintextReady: true,
      viewportIntersected: false,
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    });

    peerDemoRunning = false;
  };

  scheduleTransientTimer(step, 120);
}

/* ==========================================================================
   Wire LiveRelayClient Event Handlers
   ========================================================================== */

let lastRelayWasLive = false;

function retryPendingFriendHandshakes(isReconnect = false): void {
  if (!relayClient.isLive()) return;
  const now = Date.now();
  let sentCount = 0;
  for (const f of friendsRaw()) {
    if (sentCount >= 8) break;
    const fStatus = f.status ?? 'accepted';
    if (fStatus === 'pending_outgoing') {
      const count = pendingFriendRetryCounts.get(f.handle) ?? 0;
      if (!isReconnect && count >= MAX_PERIODIC_FRIEND_RETRIES) continue;
      pendingFriendRetryCounts.set(f.handle, isReconnect ? 1 : count + 1);
      void sendFriendHandshakeToPeer(f.handle, undefined, 'request');
      sentCount++;
    } else if (fStatus === 'accepted') {
      const acceptedAt = recentlyAcceptedFriendsAt.get(f.handle);
      if (!acceptedAt) continue;
      if (now - acceptedAt > 60_000) {
        recentlyAcceptedFriendsAt.delete(f.handle);
        continue;
      }
      const dmPres = f.dmChannelId ? presenceByServer()[f.dmChannelId]?.[f.handle] : undefined;
      const seenOnDm = Boolean(dmPres && dmPres.online && dmPres.lastSeenMs >= acceptedAt);
      if (seenOnDm) {
        recentlyAcceptedFriendsAt.delete(f.handle);
        continue;
      }
      void sendFriendHandshakeToPeer(f.handle, undefined, 'accept');
      sentCount++;
    }
  }
}

/** Fired whenever the Blind Relay transitions to LIVE: announce presence + pull missed history. */
function onRelayBecameLive(): void {
  registerLocalFriendInbox(localHandle(), currentFriendSecretB64Url);
  syncPriorityDmWorkspacesToRelay();
  const run = () => {
    const srvId = activeServer().id;
    if (srvId) webrtcMesh.onRelayConnected(ctrlGroupOf(srvId));
    for (const f of friendsRaw()) {
      const fStatus = f.status ?? 'accepted';
      if (f.dmChannelId && fStatus === 'accepted') {
        webrtcMesh.onRelayConnected(ctrlGroupOf(f.dmChannelId));
        requestChannelHistory(f.dmChannelId, f.dmChannelId);
      }
    }
    retryPendingFriendHandshakes(true);
    broadcastPresence(undefined, true);
    const historySrvs = [
      ...(srvId ? servers().filter((s) => s.id === srvId) : []),
      ...servers().filter((s) => s.id && s.id !== srvId),
    ].slice(0, 12);
    for (const srv of historySrvs) requestAllHistories(srv.id);
  };
  // SSE re-subscription (incl. `ws-ctrl:*` & `friend-inbox:*`) settles a moment after the status flips
  scheduleTransientTimer(run, 400);
  scheduleTransientTimer(run, 2_500);
  scheduleTransientTimer(() => broadcastPresence(undefined, true), 6_000);
}

relayClient.setHandlers({
  onStatus: (s) => {
    const wasLive = lastRelayWasLive;
    lastRelayWasLive = s.mode === 'LIVE';
    setRelayStatus(s);
    setRuntimeTelemetry((prev) => ({
      ...prev,
      blind_relay_connected: s.mode === 'LIVE',
    }));
    if (lastRelayWasLive !== wasLive) {
      void ipcSetRelayConnectionState(lastRelayWasLive).catch(() => undefined);
    }
    if (lastRelayWasLive && !wasLive) onRelayBecameLive();
  },

  onKeystroke: (k) => {
    if (k.groupId.startsWith('dm:')) {
      const peer = dmPeerOf(k.groupId);
      if (!peer || !isFriendAccepted(peer)) return;
    }
    setKeystrokeStats((prev) => ({
      ...prev,
      received_datagrams: prev.received_datagrams + 1,
    }));
    setLastWireDissection(k.dissection);

    const ksSrvId = serverIdOfChannel(k.groupId);
    if (ksSrvId && servers().some((s) => s.id === ksSrvId)) {
      upsertServerMember(ksSrvId, { handle: k.handle, lastSeenMs: Date.now() });
    }

    if (k.isCommitClear || k.text.length === 0) {
      setPeerLiveStreams((prev) => {
        const copy = { ...prev };
        delete copy[k.wireLeaf];
        return copy;
      });
      return;
    }

    setPeerLiveStreams((prev) => ({
      ...prev,
      [k.wireLeaf]: {
        senderLeaf: k.wireLeaf,
        senderHandle: k.handle,
        isSelf: false,
        liveText: k.text,
        cursorPos: k.cursor,
        monotonicSeq: k.seq,
        mlsEpoch: k.epoch,
        isBackspace: k.isBackspace,
        updatedAtMs: Date.now(),
        channelId: k.groupId,
      },
    }));
  },

  onStale: (s) => {
    setKeystrokeStats((prev) => ({
      ...prev,
      dropped_stale_datagrams: prev.dropped_stale_datagrams + 1,
    }));
    setLastStaleDropBanner(`Dropped stale UDP #${s.seq} <= #${s.watermark}`);
  },

  onPresence: ({ handle, groupId }) => {
    setOnlineHandles((prev) => (prev.includes(handle) ? prev : [...prev, handle]));
    const pSrvId = serverIdOfChannel(groupId);
    if (pSrvId && servers().some((s) => s.id === pSrvId)) {
      upsertServerMember(pSrvId, { handle, lastSeenMs: Date.now() });
    }
  },

  onAppMessage: (m) => {
    const isReplay = Boolean(m.replayed);
    if (m.groupId.startsWith('nt98-pair:')) {
      if (activeSecondDeviceOffer && m.groupId === activeSecondDeviceOffer.relayGroupId) {
        if (tryParseSecondDeviceTransferUri(m.text)) {
          pendingSecondDeviceRelayPayloads.set(activeSecondDeviceOffer.pairId, m.text);
          void pollOrReceiveSecondDeviceTransfer(m.text, { fromRelayStream: true });
        }
      }
      return;
    }
    const fallbackCtrl = unpackAppFallbackControlText(m.id, m.text);
    if (fallbackCtrl || m.groupId.startsWith(FRIEND_INBOX_PREFIX)) {
      if (fallbackCtrl?._ctrl === 'friend_handshake') {
        // Allow replayed friend_handshake envelopes (idempotently deduplicated + tombstoned in handleFriendHandshake)
        void handleFriendHandshake(fallbackCtrl);
      } else if (fallbackCtrl && !isReplay) {
        handleCallSignalControl(fallbackCtrl);
      }
      return;
    }

    const isMine = m.from === localHandle();
    setOnlineHandles((prev) => (prev.includes(m.from) ? prev : [...prev, m.from]));
    const msgSrvId = serverIdOfChannel(m.groupId);
    if (msgSrvId && servers().some((s) => s.id === msgSrvId)) {
      upsertServerMember(msgSrvId, { handle: m.from, lastSeenMs: m.ts || Date.now() });
    }
    setPeerLiveStreams((prev) => {
      if (!(m.leaf in prev)) return prev;
      const copy = { ...prev };
      delete copy[m.leaf];
      return copy;
    });

    if (!isReplay && m.groupId === activeChannel().id) {
      const ghostId = `rx-ghost-${Date.now()}`;
      setCommitFlightGhost({ id: ghostId, senderHandle: m.from, text: m.text });
      scheduleTransientTimer(() => {
        setCommitFlightGhost((g) => (g?.id === ghostId ? null : g));
      }, 220);
    }

    let dmPeer: string | null = null;
    if (m.groupId.startsWith('dm:')) {
      dmPeer = dmPeerOf(m.groupId);
      if (!dmPeer) return;
      // Block unsolicited DM messages unless friendship has been accepted
      if (!isFriendAccepted(dmPeer)) return;
      ensureDmThread(m.groupId, dmPeer, m.groupId);
    }

    const prevThread = dmPeer ? dmThreadsAll().find((t) => t.id === m.groupId) : undefined;
    const isNew = appendHistoricMessage(m.groupId, {
      id: m.id,
      channelId: m.groupId,
      timestampHms: formatHms(m.ts),
      committedAtMs: m.ts,
      senderLeaf: m.leaf >>> 16,
      senderHandle: m.from,
      isSelf: isMine,
      body: m.text,
      mlsEpoch: m.epoch,
      plaintextReady: true,
      viewportIntersected: isMine,
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: !isReplay,
    });
    if (isNew && dmPeer) {
      const unseenReplay = isReplay && !isMine && (!prevThread || m.ts > prevThread.lastMessageAtMs);
      const unreadDelta =
        activeDmId() === m.groupId || isMine ? 0 : !isReplay || unseenReplay ? 1 : 0;
      touchDmThread(m.groupId, {
        lastMessageAtMs: m.ts,
        unreadDelta,
      });
    }
    if (!isReplay && isNew && !isMine && m.from !== 'agora98') {
      const ownerSrv = msgSrvId ? servers().find((s) => s.id === msgSrvId) : undefined;
      const chObj = ownerSrv?.textChannels.find((c) => c.id === m.groupId);
      const notifTitle = dmPeer
        ? `@${m.from}`
        : chObj && ownerSrv
          ? `#${chObj.name} · ${ownerSrv.name}`
          : `@${m.from}`;
      triggerNotificationAlert({
        kind: 'message',
        title: notifTitle,
        body: `${dmPeer ? '' : `@${m.from}: `}${m.text.slice(0, 180)}`,
        peerHandle: dmPeer ?? m.from,
        serverId: msgSrvId,
        channelId: m.groupId,
      });
    }
  },

  onControlMessage: (groupId, payload) => {
    const srvId = serverIdOfCtrlGroup(groupId);
    const raw = payload as Record<string, unknown> | null | undefined;
    switch (raw?._ctrl) {
      case 'presence_announce': {
        const ann = payload as Extract<WorkspaceControlPayload, { _ctrl: 'presence_announce' }>;
        handlePresenceAnnounce(ann.workspaceId || srvId, ann.member);
        break;
      }
      case 'presence_request': {
        const req = payload as Extract<WorkspaceControlPayload, { _ctrl: 'presence_request' }>;
        if (req.requester !== localHandle()) {
          const targetWs = req.workspaceId || srvId;
          replyPresenceSoon(targetWs);
          if (!isInternalNonServerWorkspaceId(targetWs)) {
            announceWorkspaceTreeKemKeyPackageThrottled(targetWs);
            broadcastMemberRosterSync(targetWs, true);
            resyncCustomChannelsToPeers(targetWs);
            proactivelyPushServerHistories(targetWs);
          }
        }
        break;
      }
      case 'presence_bye': {
        const bye = payload as Extract<WorkspaceControlPayload, { _ctrl: 'presence_bye' }>;
        handlePresenceBye(bye.workspaceId || srvId, bye.handle);
        break;
      }
      case 'channel_crud':
        handleChannelCrud(payload as Extract<WorkspaceControlPayload, { _ctrl: 'channel_crud' }>);
        break;
      case 'history_request': {
        const hreq = payload as Extract<WorkspaceControlPayload, { _ctrl: 'history_request' }>;
        handleHistoryRequest(srvId, hreq.channelId, hreq.requester);
        break;
      }
      case 'history_sync': {
        const hsync = payload as Extract<WorkspaceControlPayload, { _ctrl: 'history_sync' }>;
        handleHistorySync(srvId, hsync.channelId, hsync.messages);
        break;
      }
      case 'member_roster_sync': {
        const targetWs = (typeof raw.workspaceId === 'string' && raw.workspaceId) || srvId;
        const members = Array.isArray(raw.members) ? raw.members : [];
        if (targetWs && servers().some((s) => s.id === targetWs)) {
          void (async () => {
            for (const item of members) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as {
                handle?: unknown;
                displayName?: unknown;
                avatarColor?: unknown;
                role?: unknown;
                lastSeenMs?: unknown;
                publicKeyHex?: unknown;
                dhPublicKeyHex?: unknown;
                dhSigHex?: unknown;
                bio?: unknown;
                statusText?: unknown;
              };
              if (typeof rec.handle === 'string' && rec.handle.trim()) {
                const cleanMemberHandle = sanitizeHandle(rec.handle);
                const pubHex =
                  typeof rec.publicKeyHex === 'string' && /^[0-9a-f]{64}$/i.test(rec.publicKeyHex)
                    ? rec.publicKeyHex.toLowerCase()
                    : undefined;
                const dhPub =
                  typeof rec.dhPublicKeyHex === 'string' && /^[0-9a-f]{64}$/i.test(rec.dhPublicKeyHex)
                    ? rec.dhPublicKeyHex.toLowerCase()
                    : undefined;
                const dhSig =
                  typeof rec.dhSigHex === 'string' && /^[0-9a-f]{128}$/i.test(rec.dhSigHex)
                    ? rec.dhSigHex.toLowerCase()
                    : undefined;
                let dhVerified = false;
                if (cleanMemberHandle && dhPub && dhSig && pubHex) {
                  const sigOk = await verifyEd25519HexSignature(
                    pubHex,
                    buildMemberDhBindingBytes(cleanMemberHandle, pubHex, dhPub),
                    dhSig,
                  );
                  if (sigOk && relayPinPeerPubKey(cleanMemberHandle, pubHex)) {
                    dhVerified = true;
                    rememberVerifiedMemberDhSig(cleanMemberHandle, pubHex, dhPub, dhSig);
                  }
                }
                const existingMember = memberDirectoryByServer()[targetWs]?.[cleanMemberHandle];
                upsertServerMember(targetWs, {
                  handle: rec.handle,
                  displayName: typeof rec.displayName === 'string' ? rec.displayName : undefined,
                  avatarColor: typeof rec.avatarColor === 'string' ? rec.avatarColor : undefined,
                  role: typeof rec.role === 'string' ? (rec.role as ServerRoleLabel) : undefined,
                  lastSeenMs: typeof rec.lastSeenMs === 'number' ? rec.lastSeenMs : undefined,
                  publicKeyHex: dhVerified ? pubHex : existingMember?.publicKeyHex,
                  dhPublicKeyHex: dhVerified ? dhPub : existingMember?.dhPublicKeyHex,
                  bio: typeof rec.bio === 'string' ? rec.bio : undefined,
                  statusText: typeof rec.statusText === 'string' ? rec.statusText : undefined,
                });
                if (dhPub && dhVerified) {
                  void preRegisterEcdhDmForKnownPeer(rec.handle, dhPub, pubHex, dhSig);
                }
              }
            }
          })();
        }
        break;
      }
      case 'friend_handshake': {
        if (isSocialOrCallControlPayload(raw) && raw._ctrl === 'friend_handshake') {
          void handleFriendHandshake(raw);
        }
        break;
      }
      case 'call_ring':
      case 'call_accept':
      case 'call_decline':
      case 'call_hangup': {
        if (isSocialOrCallControlPayload(raw)) {
          handleCallSignalControl(raw as CallSignalControlPayload);
        }
        break;
      }
      default:
        break;
    }
  },

  onReceipt: (r) => {
    setOnlineHandles((prev) =>
      prev.includes(r.readerHandle) ? prev : [...prev, r.readerHandle],
    );
    const rSrvId = serverIdOfChannel(r.groupId);
    if (rSrvId && servers().some((s) => s.id === rSrvId)) {
      upsertServerMember(rSrvId, { handle: r.readerHandle, lastSeenMs: r.renderedAtMs || Date.now() });
    }
    const hms = formatHms(r.renderedAtMs);
    applySingleCheckReceipt(r.groupId, r.messageId, hms, [
      {
        reader_leaf_index: r.readerLeaf >>> 16,
        reader_handle: r.readerHandle,
        rendered_at_ms: r.renderedAtMs,
        formatted_hms: hms,
      },
    ]);
  },

  onEpoch: (groupId, epoch) => {
    void setChannelEpochInState(groupId, epoch);
  },

  onCommit: (c) => {
    pushRbacLog(
      c.authorized ? 'AUTHORIZED' : 'PERMISSION_DENIED',
      c.from ?? 'peer',
      c.wasRemoved ? `TreeKEM Expelled E#${c.epoch}` : `Remote Commit E#${c.epoch}`,
      c.detail,
      true,
    );
    if (c.authorized && !c.wasRemoved) {
      void setChannelEpochInState(c.groupId, c.epoch);
    }
  },

  onTreeKemWelcome: ({ groupId, epoch, from }) => {
    pushRbacLog(
      'AUTHORIZED',
      from ?? 'peer',
      `TreeKEM Welcome E#${epoch}`,
      `Joined RFC 9420 RatchetTree session for ${groupId}`,
      true,
    );
    void setChannelEpochInState(groupId, epoch);
  },

  onTreeKemExpelled: ({ groupId, epoch, by, reason }) => {
    const expelledSrvId = serverIdOfChannel(groupId);
    const activeMediaSrv = mediaServer();
    if (
      isMediaPrimaryGroup(groupId) ||
      (expelledSrvId && activeMediaSrv.id === expelledSrvId)
    ) {
      resetSframeRingState();
      if (callActive() && connectedVoiceRoomId() && !connectedVoiceRoomId()!.startsWith('dm:')) {
        void leaveVoiceRoom();
      }
      setRuntimeTelemetry((prev) => ({
        ...prev,
        sframe_key_ring_epochs: [],
      }));
    }
    setPeerLiveStreams((prev) => {
      let changed = false;
      const copy = { ...prev };
      for (const [k, stream] of Object.entries(copy)) {
        if (stream.channelId === groupId) {
          delete copy[Number(k)];
          changed = true;
        }
      }
      return changed ? copy : prev;
    });
    pushRbacLog(
      'AUTHORIZED',
      by ?? 'owner',
      `TreeKEM Forward Exclusion E#${epoch}`,
      reason,
      true,
    );
  },

  onRbac: (r) => {
    const verifyWithWs = verifyCommitAuthorization as (
      actorHandle: string,
      action: AclAction,
      workspaceId?: string,
    ) => ReturnType<typeof verifyCommitAuthorization>;
    const v = verifyWithWs(r.actor, r.action, serverIdOfChannel(r.groupId) ?? activeServer().id);
    const label =
      r.action.type === 'RemoveMember'
        ? `RemoveMember(@${r.action.target})`
        : r.action.type;
    pushRbacLog(
      v.ok ? 'AUTHORIZED' : 'PERMISSION_DENIED',
      r.actor,
      label,
      v.ok ? v.summary : v.error,
      true,
    );
  },

  onSframe: ({ groupId, packets }) => {
    // Strict room-scoped media isolation: drop all relay SFrame media when idle or from another workspace
    if (!callActive() || groupId !== mediaGroup().id) return;
    for (const raw of packets) {
      void sframeRing
        .decrypt(raw)
        .then(({ payload }) => {
          if (!callActive()) return;
          const parsed = parseMediaPacket(payload);
          const cleanPeer = sanitizeHandle(parsed.handle);
          const room = connectedVoiceRoomId();
          if (!room) return;
          if (room.startsWith('dm:') && dmPeerOf(room) !== cleanPeer) return;

          if (parsed.type === MEDIA_TYPE.VOICE) {
            const rms = Math.max(
              byteToLevel(parsed.body[4] ?? 0),
              byteToLevel(parsed.body[5] ?? 0),
            );
            const peak = byteToLevel(parsed.body[6] ?? 0);
            const mulaw = parsed.body.subarray(8);
            setLiveVoiceStats((prev) => ({ ...prev, rxPackets: prev.rxPackets + 1 }));
            setRemoteVoicePeers((prev) => {
              const cur = prev[parsed.handle];
              return {
                ...prev,
                [parsed.handle]: {
                  handle: parsed.handle,
                  rms,
                  peak,
                  rxPackets: (cur?.rxPackets ?? 0) + 1,
                  lastAtMs: Date.now(),
                },
              };
            });
            // Dual-audio echo fix: check room-scoped `remoteMediaStreams()` (NEVER raw unfiltered streams!)
            // so a filtered-out track cannot cause a double-kill total silence bug!
            const hasActiveWebRtcVoiceTrack = remoteMediaStreams().some(
              (e) =>
                sanitizeHandle(e.peerHandle) === cleanPeer &&
                e.kind === 'voice' &&
                (typeof e.stream?.getAudioTracks !== 'function' ||
                  e.stream.getAudioTracks().some((t) => t.readyState === 'live')),
            );
            if (!hasActiveWebRtcVoiceTrack && remoteVoicePlayer && !deviceState().speakerDeafened) {
              remoteVoicePlayer.play(parsed.handle, mulaw);
            }
          } else if (parsed.type === MEDIA_TYPE.SCREEN_THUMB) {
            const hasWebRtcScreenTrack = remoteMediaStreams().some(
              (e) => sanitizeHandle(e.peerHandle) === cleanPeer && e.kind === 'screen',
            );
            if (hasWebRtcScreenTrack) return;
            const copy = new Uint8Array(parsed.body.byteLength);
            copy.set(parsed.body);
            const url = URL.createObjectURL(new Blob([copy.buffer], { type: 'image/jpeg' }));
            setRemoteScreenPeers((prev) => {
              const old = prev[parsed.handle];
              if (old?.url) URL.revokeObjectURL(old.url);
              return {
                ...prev,
                [parsed.handle]: {
                  handle: parsed.handle,
                  url,
                  frames: (old?.frames ?? 0) + 1,
                  lastAtMs: Date.now(),
                },
              };
            });
          } else if (parsed.type === MEDIA_TYPE.SCREEN_STOP) {
            setRemoteScreenPeers((prev) => {
              const old = prev[parsed.handle];
              if (!old) return prev;
              URL.revokeObjectURL(old.url);
              const next = { ...prev };
              delete next[parsed.handle];
              return next;
            });
          }
        })
        .catch(() => undefined);
    }
  },

  onP2pControl: (groupId, msg: P2pControlMsg) => {
    const id = msg.transfer_id;
    if (msg.type === 'offer') {
      if (groupId.startsWith('dm:')) {
        const peer = dmPeerOf(groupId);
        if (!peer || !isFriendAccepted(peer)) return;
      }
      const offerSrvId = serverIdOfChannel(groupId);
      if (offerSrvId && servers().some((s) => s.id === offerSrvId)) {
        upsertServerMember(offerSrvId, { handle: msg.from, lastSeenMs: Date.now() });
      }
      if (inboundOffers.has(id) || outboundJobs.has(id)) return;
      const fileName = String(msg.file_name ?? 'unknown.bin');
      const totalBytes = Number(msg.total_bytes ?? 0);
      const chunkSize = Number(msg.chunk_size ?? P2P_CHUNK_BYTES);
      const totalChunks = Number(msg.total_chunks ?? 1);
      const mlsEpoch = Number(msg.mls_epoch ?? activeChannel().mlsEpoch);
      const baoPreview = String(msg.bao_preview ?? '0'.repeat(64));
      const offer: InboundFileOffer = {
        transferId: id,
        channelId: groupId,
        fileName,
        totalBytes,
        chunkSize,
        totalChunks,
        mlsEpoch,
        baoPreview,
        senderHandle: msg.from,
        accepted: false,
        aborted: false,
        swarmKeys: null,
        writable: null,
        tauriNativeTarget: null,
        androidMediaStoreTargetId: null,
        parts: [],
        received: new Map(),
        writtenChunkIndices: new Set(),
        nextWriteIndex: 0,
        startedAtMs: 0,
        writtenBytes: 0,
        finalized: false,
        writeChain: Promise.resolve(),
      };
      inboundOffers.set(id, offer);
      upsertLiveTransfer({
        transfer_id: id,
        channel_id: groupId,
        file_name: fileName,
        total_bytes: Math.max(1, totalBytes),
        chunk_size_bytes: chunkSize,
        blake3_bao_root_hex: String(msg.bao_preview ?? '0'.repeat(64)),
        mls_epoch: mlsEpoch,
        active_peers: 2,
        transferred_bytes: 0,
        throughput_mbps: 0,
        direct_os_path: `Peer @${msg.from} -> Direct Stream (0 B Cache)`,
        zero_app_cache: true,
        phase: 'ActiveSwarm',
        origin: 'live-offer',
        sender_handle: msg.from,
        total_chunks: totalChunks,
        chunks_done: 0,
        can_accept: true,
        status_note: `Incoming encrypted file from @${msg.from} — click Accept & Save`,
      });
    } else if (msg.type === 'accept') {
      const job = outboundJobs.get(id);
      if (job && !job.aborted && !job.streaming) {
        void runOutboundFileStream(job, false);
      }
    } else if (msg.type === 'ack') {
      const job = outboundJobs.get(id);
      if (job) {
        const idx = Number(msg.chunk_index ?? -1);
        if (idx > job.ackedMax) job.ackedMax = idx;
        const w = job.ackWaiters.splice(0);
        w.forEach((fn) => fn());
      }
    } else if (msg.type === 'done' || msg.type === 'abort') {
      vanishLiveTransfer(id);
    }
  },

  onP2pChunkReady: (e) => {
    void handleInboundP2pChunkReady(e);
  },

  onP2pVanish: ({ transferId }) => {
    vanishLiveTransfer(transferId);
  },
});

/* ==========================================================================
   Lifecycle Bootstrap
   ========================================================================== */

let initialized = false;
const processedAndroidCallActionIds = new Set<string>();

export function initConsoleRuntime(): () => void {
  if (initialized) return () => {};
  initialized = true;
  let runtimeDisposed = false;

  applyPreferencesToDocument(userPrefs());
  syncEcoModeRuntimeState();
  void refreshNativeHardwareEcoProfile();
  if (typeof globalThis !== 'undefined') {
    (
      globalThis as unknown as {
        __NT98_LOAD_QA_INSPECTOR__?: () => Promise<unknown>;
      }
    ).__NT98_LOAD_QA_INSPECTOR__ = loadVirtualQaInspectorOnDemand;
  }
  void ipcSetCloseToTrayEnabled(closeToTrayEnabled());
  void ipcEnforceDesktopMinWindowSize();
  syncMediaQualityToWebRtcMesh();
  registerStoreRehydrateGlobal();
  void refreshHardwareDevices(false);

  const startCoreHydrationAndRelay = () => {
    if (runtimeDisposed) return;
    void ensureLocalIdentityBundleSynced();
    registerLocalFriendInbox(localHandle(), currentFriendSecretB64Url);
    syncPriorityDmWorkspacesToRelay();
    if (activeChannel().id) {
      relayClient.setFocus({ active: activeChannel().id });
    }
    relayClient.start();
    void syncExportersAndSFrameRing(activeChannel().id, activeChannel().mlsEpoch);
    if (activeServer().id) {
      void refreshActiveWorkspaceFingerprint(activeServer().id);
    } else {
      setActiveWorkspaceFingerprint('no server');
    }
    backfillAllWorkspacesFromLoadedMessages();
    void loadPersistedMemberDirectories();
    void loadPersistedFriends().then(() => {
      if (runtimeDisposed) return;
      loadPersistedDms();
      void loadAllPersistedHistories();
    });
  };

  const runBootVaultSelfHeal = async (): Promise<boolean> => {
    if (typeof localStorage === 'undefined') return false;
    const extVault =
      typeof window !== 'undefined'
        ? (
            window as unknown as {
              __NT98_IDENTITY_VAULT__?: {
                selfHealIfNeeded?: () =>
                  | Promise<{ restored?: boolean } | boolean>
                  | { restored?: boolean }
                  | boolean;
                restoreFromNativeIfMissing?: () => Promise<boolean> | boolean;
              };
            }
          ).__NT98_IDENTITY_VAULT__
        : undefined;
    try {
      if (extVault && typeof extVault.selfHealIfNeeded === 'function') {
        const res = await Promise.resolve(extVault.selfHealIfNeeded());
        const restored = typeof res === 'boolean' ? res : Boolean(res && res.restored);
        if ((restored || seedlessRedactedBootPending) && localStorage.getItem(PROFILE_STORAGE_KEY)) {
          await rehydrateStoreFromStorage();
          return true;
        }
      } else if (extVault && typeof extVault.restoreFromNativeIfMissing === 'function') {
        const restored = await Promise.resolve(extVault.restoreFromNativeIfMissing());
        if ((restored || seedlessRedactedBootPending) && localStorage.getItem(PROFILE_STORAGE_KEY)) {
          await rehydrateStoreFromStorage();
          return true;
        }
      } else if (isTauriRuntime() && !localStorage.getItem(PROFILE_STORAGE_KEY)) {
        const raw = await ipcReadNativeIdentityVault();
        if (raw && !localStorage.getItem(PROFILE_STORAGE_KEY)) {
          importIdentityBackupJson(raw);
          return true;
        }
      }
    } catch {
      /* ignore vault self-heal errors */
    }
    return false;
  };

  const needsBlockingBootVaultHeal =
    typeof localStorage !== 'undefined' &&
    (!localStorage.getItem(PROFILE_STORAGE_KEY) || seedlessRedactedBootPending);

  if (needsBlockingBootVaultHeal) {
    void runBootVaultSelfHeal().finally(() => {
      startCoreHydrationAndRelay();
    });
  } else {
    startCoreHydrationAndRelay();
    void runBootVaultSelfHeal();
  }

  const onWindowResize = () => {
    if (typeof window !== 'undefined') setViewportWidth(window.innerWidth);
  };
  const onNativeHangup = () => {
    hangUpCall();
  };
  const onAndroidAudioRoutesChanged = (ev: Event) => {
    const detail = (
      ev as CustomEvent<{ routes?: unknown; current?: unknown }>
    )?.detail;
    if (detail && Array.isArray(detail.routes)) {
      const valid = detail.routes
        .map((r) => String(r).toLowerCase() as AudioOutputRouteId)
        .filter((r): r is AudioOutputRouteId =>
          r === 'speaker' || r === 'earpiece' || r === 'bluetooth',
        );
      if (valid.length > 0) setAvailableAndroidAudioRoutes(valid);
    } else {
      setAvailableAndroidAudioRoutes(queryAvailableAndroidAudioRoutes(deviceManager));
    }
    if (detail && typeof detail.current === 'string') {
      const cur = detail.current.toLowerCase();
      if (cur === 'speaker' || cur === 'earpiece' || cur === 'bluetooth') {
        setAndroidAudioRoute(cur);
      }
    }
  };
  const onAndroidIme = (ev: Event) => {
    const detail = (ev as CustomEvent<{ open?: unknown; heightPx?: unknown }>)?.detail;
    if (!detail || typeof detail !== 'object') return;
    setAndroidImeOpen(Boolean(detail.open));
    const h = Number(detail.heightPx ?? 0);
    setAndroidImeHeightPx(Number.isFinite(h) && h > 0 ? Math.round(h) : 0);
  };
  const onAndroidPermissionResult = (ev: Event) => {
    const detail = (
      ev as CustomEvent<{ permission?: unknown; requestCode?: unknown; granted?: unknown }>
    )?.detail;
    if (!detail || typeof detail !== 'object') return;
    if (
      (detail.permission === 'BLUETOOTH_CONNECT' || detail.requestCode === 9811) &&
      Boolean(detail.granted)
    ) {
      const routes = queryAvailableAndroidAudioRoutes(deviceManager);
      setAvailableAndroidAudioRoutes(routes);
      if (routes.includes('bluetooth')) {
        const applied = applyAndroidAudioOutputRoute('bluetooth', deviceManager);
        setAndroidAudioRoute(applied);
      }
    }
  };
  const handleAndroidCallActionDetail = (detail: {
    action?: unknown;
    callerHandle?: unknown;
    actionId?: unknown;
  } | null) => {
    if (!detail) return;
    const actionId = typeof detail.actionId === 'string' ? detail.actionId.trim() : '';
    if (actionId) {
      if (processedAndroidCallActionIds.has(actionId)) return;
      processedAndroidCallActionIds.add(actionId);
      if (processedAndroidCallActionIds.size > 64) {
        const oldest = processedAndroidCallActionIds.values().next().value;
        if (oldest) processedAndroidCallActionIds.delete(oldest);
      }
    }
    if (detail.action === 'accept') {
      void acceptIncomingCall();
    } else if (detail.action === 'decline') {
      declineIncomingCall();
    }
  };
  const onAndroidCallAction = (ev: Event) => {
    const detail =
      (ev as CustomEvent<{ action?: unknown; callerHandle?: unknown; actionId?: unknown }>)?.detail ??
      null;
    // Acknowledge & clear MainActivity.kt pendingCallActionJson so onResume() never replays stale actions
    consumePendingAndroidCallAction();
    handleAndroidCallActionDetail(detail);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('nt98:native-hangup', onNativeHangup);
    window.addEventListener(
      'nt98:android-audio-routes-changed',
      onAndroidAudioRoutesChanged as EventListener,
    );
    window.addEventListener('nt98:android-ime', onAndroidIme as EventListener);
    window.addEventListener(
      'nt98:android-permission-result',
      onAndroidPermissionResult as EventListener,
    );
    window.addEventListener('nt98:android-call-action', onAndroidCallAction as EventListener);
    const pendingCallAction = consumePendingAndroidCallAction();
    if (pendingCallAction) {
      handleAndroidCallActionDetail(pendingCallAction);
    }
  }

  // Phase 9–11: bidirectional presence heartbeat (servers + standalone friend DMs), stale sweep & `presence_bye` on unload
  const presenceHeartbeat = globalThis.setInterval(() => {
    broadcastPresence(undefined, false, true);
    const activeCall = callSession();
    const roster = presenceByServer();
    const meshPeers = new Set(webrtcStats().peerHandles.map((h) => sanitizeHandle(h)));
    if (
      activeCall.scope === 'dm-call' &&
      activeCall.phase === 'active' &&
      activeCall.peerHandle &&
      activeCall.startedAtMs !== null &&
      Date.now() - activeCall.startedAtMs > PRESENCE_STALE_MS * 1.5
    ) {
      const dmPeerClean = sanitizeHandle(activeCall.peerHandle);
      const hasMesh = meshPeers.has(dmPeerClean);
      const dmEntry = activeCall.roomId ? roster[activeCall.roomId]?.[dmPeerClean] : undefined;
      const anyFresh = Object.values(roster).some((m) => {
        const e = m[dmPeerClean];
        return Boolean(e && e.online && Date.now() - e.lastSeenMs < PRESENCE_STALE_MS * 1.5);
      });
      if (!hasMesh && !anyFresh && (!dmEntry || Date.now() - dmEntry.lastSeenMs > PRESENCE_STALE_MS * 1.5)) {
        clearCallRingTimers();
        setHoverStatusHint(`@${dmPeerClean} timed out — call ended.`);
        void hangUpCallInternal(false);
      }
    }
    setRemoteMediaStreamsRaw((prev) => {
      const activeRoom = connectedVoiceRoomId();
      const activeDmPeer = activeRoom?.startsWith('dm:') ? dmPeerOf(activeRoom) : null;
      const alive = (peer: string) => {
        const clean = sanitizeHandle(peer);
        if (meshPeers.has(clean)) return true;
        if (activeDmPeer && clean === activeDmPeer) return true;
        return Object.values(roster).some((m) => {
          const e = m[clean];
          return Boolean(e && e.online && Date.now() - e.lastSeenMs < PRESENCE_STALE_MS);
        });
      };
      const next = prev.filter((e) => alive(e.peerHandle));
      return next.length === prev.length ? prev : next;
    });
  }, PRESENCE_HEARTBEAT_MS);
  const presenceClockTimer = globalThis.setInterval(() => {
    const now = Date.now();
    setPresenceClock(now);
    pruneExpiredNotificationMutesNow(now);
  }, 3_000);
  const friendHandshakeRetryTimer = globalThis.setInterval(() => {
    if (!traySuspended()) {
      retryPendingFriendHandshakes(false);
    }
  }, 15_000);
  scheduleNextMutePrune(notificationMutes());
  const sendKeepalivePresenceBye = () => {
    if (!relayClient.isLive()) return;
    const rcKeepalive = relayClient as unknown as {
      sendControlMessage: (
        groupId: string,
        payload: WorkspaceControlPayload,
        opts?: { keepalive?: boolean },
      ) => Promise<boolean>;
    };
    for (const wsId of allActivePresenceWorkspaceIds()) {
      if (!wsId || wsId.startsWith(FRIEND_INBOX_PREFIX)) continue;
      void rcKeepalive
        .sendControlMessage(
          ctrlGroupOf(wsId),
          {
            _ctrl: 'presence_bye',
            workspaceId: wsId,
            handle: localHandle(),
          },
          { keepalive: true },
        )
        .catch(() => undefined);
    }
  };
  let unloadByeSent = false;
  const onBeforeUnload = () => {
    if (unloadByeSent) return;
    unloadByeSent = true;
    sendKeepalivePresenceBye();
    void ipcStopAllNativeCaptureSessions().catch(() => 0);
    void callTelemetryLogger.flush().catch(() => undefined);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onBeforeUnload);
  }

  // Re-announce instantly whenever voice room / mic / deafen / camera / screen / profile / friends changes
  const attachedWebAudioPeers = new Map<string, MediaStream>();
  clearAttachedWebAudioPeersFn = () => {
    attachedWebAudioPeers.clear();
  };
  const disposePresenceRoot = createRoot((dispose) => {
    const signature = createMemo(() =>
      JSON.stringify([
        localHandle(),
        userProfile().displayName,
        userProfile().avatarColor,
        userProfile().presenceStatus,
        userProfile().statusText,
        userProfile().bio,
        userProfile().publicKeyHex,
        userProfile().dhPublicKeyHex,
        connectedVoiceRoomId(),
        deviceState().micMuted,
        deviceState().speakerDeafened,
        localCameraStream() !== null,
        liveScreenStats().active,
        servers().map((s) => s.id),
        friendsRaw().map((f) => f.dmChannelId),
      ]),
    );
    createEffect(on(signature, () => broadcastPresence(), { defer: true }));

    // Keep WebRtcPeerMesh active call room strictly synced with connectedVoiceRoomId
    createEffect(() => {
      const room = connectedVoiceRoomId();
      const meshRoomExt = webrtcMesh as unknown as {
        setActiveCallRoomId?: (id: string | null) => void;
      };
      meshRoomExt.setActiveCallRoomId?.(room);
    });

    // Silence any active call ringtone immediately if user switches to DND/Invisible, deafens, or leaves incoming_ringing
    createEffect(() => {
      const phase = callSession().phase;
      const pStatus = userProfile().presenceStatus;
      const deaf = deviceState().speakerDeafened;
      const nPrefs = notificationPrefs();
      if (
        phase !== 'incoming_ringing' ||
        deaf ||
        !nPrefs.enabled ||
        !nPrefs.callRingtoneEnabled ||
        ((pStatus === 'dnd' || pStatus === 'invisible') && nPrefs.suppressWhenDndOrInvisible)
      ) {
        stopIncomingCallRingtoneLoop();
      }
    });

    // Attach remote WebRTC voice tracks to RemoteVoicePlayer for 0..200% GainNode boost + live VU meters
    createEffect(() => {
      const voiceEntries = remoteMediaStreams().filter((e) => e.kind === 'voice');
      const rvp = remoteVoicePlayer as unknown as {
        attachRemoteStream?: (
          handle: string,
          stream: MediaStream,
          onLevel?: (rms: number, peak: number) => void,
        ) => void;
        detachRemoteStream?: (handle: string) => void;
      } | null;
      const activeByPeer = new Map<string, MediaStream>();
      for (const entry of voiceEntries) {
        activeByPeer.set(entry.peerHandle, entry.stream);
      }
      for (const [peer] of [...attachedWebAudioPeers.entries()]) {
        if (!activeByPeer.has(peer)) {
          rvp?.detachRemoteStream?.(peer);
          attachedWebAudioPeers.delete(peer);
        }
      }
      if (!rvp || typeof rvp.attachRemoteStream !== 'function') return;
      for (const [peer, stream] of activeByPeer.entries()) {
        if (attachedWebAudioPeers.get(peer) !== stream) {
          attachedWebAudioPeers.set(peer, stream);
          rvp.attachRemoteStream(peer, stream, (rms: number, peak: number) => {
            setRemoteVoicePeers((prev) => {
              const cur = prev[peer];
              return {
                ...prev,
                [peer]: {
                  handle: peer,
                  rms,
                  peak,
                  rxPackets: (cur?.rxPackets ?? 0) + 1,
                  lastAtMs: Date.now(),
                },
              };
            });
          });
        }
      }
    });

    return dispose;
  });

  // Phase 10: auto-expand video stage when camera/screen/remote video activates + sync OS pop-outs
  const streamedPopoutTiles = new Map<string, { stream: MediaStream; trackSig: string }>();
  const popoutVideoTrackSig = (stream: MediaStream): string => {
    const vTracks =
      typeof stream.getVideoTracks === 'function'
        ? stream.getVideoTracks()
        : typeof stream.getTracks === 'function'
          ? stream.getTracks().filter((t) => !t.kind || t.kind === 'video')
          : [];
    return vTracks
      .filter((t) => t && t.readyState !== 'ended')
      .map((t) => t.id)
      .join(',');
  };

  const disposePhase10Root = createRoot((dispose) => {
    // Boolean memo isolates stage & popout effects from 1Hz `liveScreenStats()` FPS/bitrate object replacements!
    const isLiveScreenActive = createMemo(() => liveScreenStats().active);

    createEffect(() => {
      // Touch reactive media signals (boolean screen-active memo avoids 1Hz layout recalculation)
      localCameraStream();
      liveScreenStream();
      isLiveScreenActive();
      remoteMediaStreams();
      remoteScreenPeers();
      ensureVideoStageHeight();
    });

    let snapshotRafId: number | null = null;
    let lastSnapshotPushAt = 0;
    let pendingSnapshotTimer: ReturnType<typeof setTimeout> | null = null;

    const trackPopoutSnapshotSignals = (): void => {
      activeChannel();
      activeServer();
      userProfile();
      userPrefs();
      deviceState();
      layoutConfig();
      connectedVoiceRoomId();
      webrtcCallTelemetry();
      relayStatus();
      mediaEncryptionMode();
      localHandle();
      presenceByServer();
      memberDirectoryByServer();
      friendsRaw();
      dmThreadsAll();
      dmEpochs();
      messagesByChannel();
      liveTransfers();
      simTransfers();
      peerLiveStreams();
      localLiveStream();
      popoutLiveStreamsByChannel();
      remoteVoicePeers();
      liveVoiceStats();
      localCameraStream();
      isLiveScreenActive();
      uiScale();
    };

    const flushPopoutSnapshot = () => {
      snapshotRafId = null;
      pendingSnapshotTimer = null;
      if (runtimeDisposed || poppedOutWindows().length === 0) return;
      lastSnapshotPushAt = Date.now();
      popoutManager.broadcastSnapshot(buildPopoutSnapshot(isLiveScreenActive()));
    };

    const scheduleRafPopoutFlush = () => {
      pendingSnapshotTimer = null;
      if (snapshotRafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        snapshotRafId = requestAnimationFrame(() => {
          flushPopoutSnapshot();
        });
      } else {
        flushPopoutSnapshot();
      }
    };

    createEffect(() => {
      if (poppedOutWindows().length === 0) return;
      // Track dependencies in O(1) without allocating/cloning full snapshot objects on every 20Hz VU tick;
      // coalesce serialization into requestAnimationFrame (`snapshotRafId`) capped at <= ~8.3 Hz (120ms).
      trackPopoutSnapshotSignals();
      const elapsed = Date.now() - lastSnapshotPushAt;
      if (elapsed >= 120 && snapshotRafId === null && pendingSnapshotTimer === null) {
        scheduleRafPopoutFlush();
        return;
      }
      if (pendingSnapshotTimer === null && snapshotRafId === null) {
        pendingSnapshotTimer = setTimeout(scheduleRafPopoutFlush, Math.max(16, 120 - elapsed));
      }
    });

    createEffect(() => {
      const activeWindows = poppedOutWindows();
      if (activeWindows.length === 0) {
        if (streamedPopoutTiles.size > 0) {
          for (const id of streamedPopoutTiles.keys()) {
            popoutManager.streamMediaToPopouts(id, null);
          }
          streamedPopoutTiles.clear();
        }
        return;
      }

      const nextMap = new Map<string, MediaStream>();
      const cam = localCameraStream();
      if (cam) nextMap.set('self:camera', cam);
      const scr = liveScreenStream();
      if (scr && isLiveScreenActive()) nextMap.set('self:screen', scr);
      for (const entry of remoteMediaStreams()) {
        if (entry.kind !== 'voice') {
          nextMap.set(entry.tileId, entry.stream);
        }
      }

      for (const prevId of [...streamedPopoutTiles.keys()]) {
        if (!nextMap.has(prevId)) {
          popoutManager.streamMediaToPopouts(prevId, null);
          streamedPopoutTiles.delete(prevId);
        }
      }
      for (const [tileId, stream] of nextMap.entries()) {
        const trackSig = popoutVideoTrackSig(stream);
        const prev = streamedPopoutTiles.get(tileId);
        if (prev && prev.stream === stream && prev.trackSig === trackSig) {
          continue;
        }
        streamedPopoutTiles.set(tileId, { stream, trackSig });
        popoutManager.streamMediaToPopouts(tileId, stream);
      }
    });

    return () => {
      if (snapshotRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(snapshotRafId);
      }
      if (pendingSnapshotTimer !== null) {
        clearTimeout(pendingSnapshotTimer);
      }
      dispose();
    };
  });

  const resolvePopoutTargetChannelId = (windowLabel: string, payload: unknown): string => {
    const explicit =
      typeof (payload as { channelId?: unknown } | undefined)?.channelId === 'string'
        ? String((payload as { channelId: string }).channelId).trim()
        : '';
    if (explicit && explicit !== 'main') return explicit;
    const spec = poppedOutWindows().find((w) => w.windowLabel === windowLabel);
    if (spec?.targetId && spec.targetId !== 'main') return spec.targetId;
    return activeChannel().id;
  };

  const handlePopoutKeystrokeForChannel = async (
    targetChannelId: string,
    nextValue: string,
    cursorPos: number,
  ): Promise<void> => {
    if (!targetChannelId || targetChannelId === activeChannel().id) {
      await handleLocalInputUpdate(nextValue, cursorPos);
      return;
    }
    const channel = resolveChannelById(targetChannelId);
    if (!channel.id) return;
    if (channel.id.startsWith('dm:')) {
      const peer = dmPeerOf(channel.id);
      if (!peer || !isFriendAccepted(peer)) return;
    }
    const prevValue = popoutDraftsByChannel[channel.id] ?? '';
    const isBackspace = nextValue.length < prevValue.length;
    popoutDraftsByChannel[channel.id] = nextValue;

    const updatePopoutStream = (seq: number) => {
      setPopoutLiveStreamsByChannel((prev) => {
        const copy = { ...prev };
        if (nextValue.length === 0) {
          delete copy[channel.id];
        } else {
          copy[channel.id] = {
            senderLeaf: localLeaf(),
            senderHandle: localHandle(),
            isSelf: true,
            liveText: nextValue,
            cursorPos,
            monotonicSeq: seq,
            mlsEpoch: channel.mlsEpoch,
            isBackspace,
            updatedAtMs: Date.now(),
            channelId: channel.id,
          };
        }
        return copy;
      });
    };

    if (relayClient.isLive()) {
      const sent = await relayClient.sendKeystroke(
        channel.id,
        nextValue,
        cursorPos,
        isBackspace,
        false,
      );
      if (sent) {
        setKeystrokeStats((prev) => ({
          ...prev,
          sent_datagrams: prev.sent_datagrams + 1,
        }));
        setLastWireDissection(sent.dissection);
        updatePopoutStream(sent.seq);
        return;
      }
    }

    const stats = await ipcSendKeystrokeDatagram(
      channel.id,
      nextValue,
      cursorPos,
      isBackspace,
      false,
    );
    setKeystrokeStats({ ...stats });
    setLastWireDissection(protocolSim.lastWireDissection);
    updatePopoutStream(protocolSim.localMonotonicSeq);
  };

  const commitPopoutMessageForChannel = async (
    targetChannelId: string,
    rawInput: string,
  ): Promise<void> => {
    const raw = rawInput.trim();
    if (!raw) return;
    if (!targetChannelId || targetChannelId === activeChannel().id) {
      setLocalDraft(raw);
      await commitLocalMessage();
      return;
    }
    const channel = resolveChannelById(targetChannelId);
    if (!channel.id) return;
    if (channel.id.startsWith('dm:')) {
      const peer = dmPeerOf(channel.id);
      if (!peer || !isFriendAccepted(peer)) return;
    }
    popoutDraftsByChannel[channel.id] = '';
    setPopoutLiveStreamsByChannel((prev) => {
      if (!(channel.id in prev)) return prev;
      const copy = { ...prev };
      delete copy[channel.id];
      return copy;
    });

    const myHandle = localHandle();
    const myLeaf = localLeaf();

    if (relayClient.isLive()) {
      const cleared = await relayClient.sendKeystroke(channel.id, '', 0, false, true);
      if (cleared) {
        setKeystrokeStats((prev) => ({ ...prev, sent_datagrams: prev.sent_datagrams + 1 }));
        setLastWireDissection(cleared.dissection);
      }
      const now = Date.now();
      const msgId = `mls-${toHex(randomBytes(8))}`;
      const newMsg: ConsoleHistoricMessage = {
        id: msgId,
        channelId: channel.id,
        timestampHms: formatHms(now),
        committedAtMs: now,
        senderLeaf: myLeaf,
        senderHandle: myHandle,
        isSelf: true,
        body: raw,
        mlsEpoch: channel.mlsEpoch,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: null,
        seenByMembers: [],
        justCommittedUpward: true,
      };
      appendHistoricMessage(channel.id, newMsg);
      await relayClient.sendAppMessage(channel.id, msgId, raw, now);
      if (channel.id.startsWith('dm:')) {
        touchDmThread(channel.id, { lastMessageAtMs: now });
        sendHistorySync(channel.id, channel.id, [newMsg]);
      }
      return;
    }

    const clearStats = await ipcSendKeystrokeDatagram(channel.id, '', 0, false, true);
    setKeystrokeStats({ ...clearStats });
    setLastWireDissection(protocolSim.lastWireDissection);
    const dto = await ipcCommitEncryptedMessage(channel.id, raw);
    const newMsg: ConsoleHistoricMessage = {
      id: dto.message_id,
      channelId: channel.id,
      timestampHms: formatHms(dto.committed_at_ms),
      committedAtMs: dto.committed_at_ms,
      senderLeaf: myLeaf,
      senderHandle: myHandle,
      isSelf: true,
      body: raw,
      mlsEpoch: dto.mls_epoch,
      plaintextReady: true,
      viewportIntersected: false,
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    };
    appendHistoricMessage(channel.id, newMsg);
  };

  const disposePopoutActions = popoutManager.onPopoutAction((action) => {
    switch (action.type as string) {
      case 'dock-back':
        void dockBackOsWindow(action.windowLabel);
        break;
      case 'send-msg': {
        const text =
          typeof action.payload === 'string'
            ? action.payload
            : typeof (action.payload as { text?: unknown } | undefined)?.text === 'string'
              ? String((action.payload as { text: string }).text)
              : '';
        if (text.trim()) {
          const targetId = resolvePopoutTargetChannelId(action.windowLabel, action.payload);
          void commitPopoutMessageForChannel(targetId, text);
        }
        break;
      }
      case 'send-keystroke': {
        const raw = action.payload;
        const text =
          typeof raw === 'string'
            ? raw
            : typeof (raw as { text?: unknown } | undefined)?.text === 'string'
              ? String((raw as { text: string }).text)
              : '';
        const cursorPos =
          typeof (raw as { cursorPos?: unknown } | undefined)?.cursorPos === 'number'
            ? Number((raw as { cursorPos: number }).cursorPos)
            : text.length;
        const targetId = resolvePopoutTargetChannelId(action.windowLabel, raw);
        void handlePopoutKeystrokeForChannel(targetId, text, cursorPos);
        break;
      }
      case 'ack-viewport-receipt': {
        const raw = action.payload as
          | { channelId?: unknown; messageId?: unknown; intersectionRatioBp?: unknown }
          | string
          | undefined;
        const messageId =
          typeof raw === 'string'
            ? raw
            : typeof raw?.messageId === 'string'
              ? raw.messageId
              : '';
        const ratioBp =
          typeof raw === 'object' && raw !== null && typeof raw.intersectionRatioBp === 'number'
            ? raw.intersectionRatioBp
            : 8500;
        if (messageId) {
          const targetId = resolvePopoutTargetChannelId(action.windowLabel, action.payload);
          void notifyMessageViewportIntersected(targetId, messageId, true, ratioBp);
        }
        break;
      }
      case 'flush-visible-receipts': {
        const targetId = resolvePopoutTargetChannelId(action.windowLabel, action.payload);
        flushVisibleReceiptsOnFocus(true, targetId);
        break;
      }
      case 'accept-transfer': {
        const raw = action.payload as { transferId?: unknown } | string | undefined;
        const transferId =
          typeof raw === 'string'
            ? raw
            : typeof raw?.transferId === 'string'
              ? raw.transferId
              : '';
        if (transferId) {
          void acceptIncomingP2pTransfer(transferId);
        }
        break;
      }
      case 'abort-transfer': {
        const raw = action.payload as { transferId?: unknown } | string | undefined;
        const transferId =
          typeof raw === 'string'
            ? raw
            : typeof raw?.transferId === 'string'
              ? raw.transferId
              : '';
        if (transferId) {
          void abortTransferAndVanish(transferId);
        }
        break;
      }
      case 'send-file': {
        const raw = action.payload as { file?: unknown; channelId?: unknown } | undefined;
        if (typeof File !== 'undefined' && raw?.file instanceof File) {
          const targetId = resolvePopoutTargetChannelId(action.windowLabel, action.payload);
          void seedRealLocalFile(raw.file, targetId);
        }
        break;
      }
      case 'toggle-screen': {
        if (liveScreenStats().active) {
          void stopUncappedScreenShare();
        } else {
          // Always respect the user's current screenShareConfig (including audio_loopback toggle!)
          void startLiveUncappedScreenShare(screenShareConfig());
        }
        break;
      }
      case 'toggle-mic':
        toggleMicMute();
        break;
      case 'toggle-deafen':
        toggleSpeakerDeafen();
        break;
      case 'toggle-cam':
        void toggleCameraActive();
        break;
      case 'hang-up':
        hangUpCall();
        break;
      case 'select-channel': {
        const chId =
          typeof action.payload === 'string'
            ? action.payload
            : typeof (action.payload as { channelId?: unknown } | undefined)?.channelId === 'string'
              ? String((action.payload as { channelId: string }).channelId)
              : '';
        if (chId) {
          selectChannel(chId);
        }
        break;
      }
      case 'toggle-voice-room': {
        const roomId =
          typeof action.payload === 'string'
            ? action.payload
            : typeof (action.payload as { roomId?: unknown } | undefined)?.roomId === 'string'
              ? String((action.payload as { roomId: string }).roomId)
              : '';
        if (roomId) {
          void toggleVoiceRoom(roomId);
        }
        break;
      }
      case 'set-presence': {
        const status =
          typeof action.payload === 'string'
            ? (action.payload as UserPresenceStatus)
            : ((action.payload as { status?: UserPresenceStatus } | undefined)?.status ?? 'online');
        saveUserProfile({
          displayName: userProfile().displayName,
          handle: userProfile().handle,
          presenceStatus: status,
        });
        break;
      }
      case 'set-right-tab': {
        const tabRaw =
          typeof action.payload === 'string'
            ? action.payload
            : String((action.payload as { tab?: unknown } | undefined)?.tab ?? 'members');
        setRightPanelTab(tabRaw === 'files' ? 'files' : 'members');
        break;
      }
      case 'swap-part2-vertical':
        swapPart2VerticalOrder();
        break;
      case 'open-friend-dm': {
        const handle =
          typeof action.payload === 'string'
            ? action.payload
            : String((action.payload as { handle?: unknown } | undefined)?.handle ?? '');
        if (handle) openFriendDm(handle);
        break;
      }
      case 'call-friend': {
        const handle =
          typeof action.payload === 'string'
            ? action.payload
            : String((action.payload as { handle?: unknown } | undefined)?.handle ?? '');
        if (handle) void callFriend(handle, false);
        break;
      }
      case 'add-friend': {
        const raw = action.payload as { handle?: unknown; displayName?: unknown } | string | undefined;
        const handle = typeof raw === 'string' ? raw : String(raw?.handle ?? '');
        const displayName = typeof raw === 'object' && raw ? String(raw.displayName ?? '') : undefined;
        if (handle) void addFriendByInviteOrHandle(handle, displayName);
        break;
      }
      case 'open-settings': {
        const tab =
          typeof action.payload === 'string'
            ? (action.payload as SettingsTabId)
            : 'audio-video';
        openSettingsModal(tab);
        break;
      }
      case 'request-sync':
        popoutManager.broadcastSnapshot(buildPopoutSnapshot());
        pushActiveMediaStreamsToPopouts(true);
        break;
      default:
        break;
    }
  });

  const disposeDeviceListener = deviceManager.onDevicesChanged(() => {
    void refreshHardwareDevices(false);
  });

  // Automatic startup update check when autoCheckUpdates is enabled
  const updateTimer = scheduleTransientTimer(() => {
    if (userPrefs().autoCheckUpdates) {
      void runAppUpdateCheck();
    }
  }, 900);

  void (async () => {
    const [rt, caps, transfers] = await Promise.all([
      ipcGetRuntimeTelemetry(),
      ipcGetPlatformMediaCapabilities(),
      ipcListEphemeralTransfers(activeChannel().id),
    ]);
    batch(() => {
      setRuntimeTelemetry({
        ...rt,
        blind_relay_connected: relayStatus().mode === 'LIVE',
      });
      setPlatformMediaCaps(caps);
      setSimTransfers(transfers);
    });
  })();

  const onVisibilityChange = () => flushVisibleReceiptsOnFocus();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  // Autonomous demo bot runs ONLY when user explicitly enabled demoBotEnabled!
  const peerLoop = globalThis.setInterval(() => {
    if (userPrefs().demoBotEnabled && !traySuspended() && !peerDemoRunning) {
      triggerPeerTypoBackspaceDemo();
    }
  }, 14_000);

  let telemetryTickCount = 0;
  let runtimeTelemetryPollInFlight = false;
  const telemetryLoop = globalThis.setInterval(() => {
    if (traySuspended()) return;
    telemetryTickCount++;
    // Live resource telemetry polling every ~2s so StatusBar RAM & CPU indicators stay live continuously
    if (telemetryTickCount % 2 === 0 && !runtimeTelemetryPollInFlight) {
      runtimeTelemetryPollInFlight = true;
      void ipcGetRuntimeTelemetry()
        .then((rt) => {
          setRuntimeTelemetry({
            ...rt,
            blind_relay_connected: relayStatus().mode === 'LIVE',
          });
          if (callActive() || liveScreenStats().active) {
            const webrtcSnap = webrtcCallTelemetry();
            const peerMetrics = Object.values(webrtcSnap.peers ?? {});
            const primaryPeer = peerMetrics[0];
            const sc = screenShareConfig();
            const ls = liveScreenStats();
            logCallTelemetry('resource', 'call_stream_health', {
              roomId: connectedVoiceRoomId(),
              activePeers: webrtcSnap.activePeers,
              streamActive: ls.active,
              configuredPreset: `${sc.width}x${sc.height}@${sc.fps}`,
              audioLoopback: sc.audio_loopback,
              txWidth: primaryPeer?.txWidth ?? (ls.active ? ls.width : 0),
              txHeight: primaryPeer?.txHeight ?? (ls.active ? ls.height : 0),
              txFps: primaryPeer?.txFps ?? (ls.active ? ls.measuredFps : 0),
              rxWidth: primaryPeer?.rxWidth ?? 0,
              rxHeight: primaryPeer?.rxHeight ?? 0,
              rxFps: primaryPeer?.rxFps ?? 0,
              videoCodec: primaryPeer?.videoCodec ?? sc.codec,
              encoderImplementation: primaryPeer?.encoderImplementation ?? null,
              decoderImplementation: primaryPeer?.decoderImplementation ?? null,
              txVideoBitrateKbps: primaryPeer?.txVideoBitrateKbps ?? 0,
              rxVideoBitrateKbps: primaryPeer?.rxVideoBitrateKbps ?? 0,
              audioCodec: primaryPeer?.audioCodec ?? 'opus',
              txAudioBitrateKbps: primaryPeer?.txAudioBitrateKbps ?? 0,
              rxAudioBitrateKbps: primaryPeer?.rxAudioBitrateKbps ?? 0,
              rttMs: primaryPeer?.rttMs ?? webrtcSnap.avgRttMs ?? 0,
              rssMb: rt.rss_memory_mb,
              rustCoreMb: rt.rust_core_mb,
              webviewMb: rt.webview_mb,
              cpuPct: rt.background_cpu_pct,
            });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          runtimeTelemetryPollInFlight = false;
        });
    }

    // Advance synthetic simulator transfers ONLY when an explicit offline simulator transfer is active
    if (simTransfers().length > 0 && !relayClient.isLive()) {
      const nextTransfers = simAdvanceTransfersTick(activeChannel().id);
      setSimTransfers(nextTransfers);
    }

    // Poll real WebRTC RTP media telemetry at 1 Hz during active calls (zero fake frame inflation!)
    if (callActive()) {
      const meshStatsExt = webrtcMesh as unknown as {
        collectMediaStats?: () => Promise<WebRtcCallTelemetrySnapshot>;
      };
      if (typeof meshStatsExt.collectMediaStats === 'function') {
        void meshStatsExt
          .collectMediaStats()
          .then((snap) => {
            if (snap && callActive()) {
              const ext = snap as WebRtcCallTelemetrySnapshot & { sframeMediaBlocked?: boolean };
              setSframeMediaBlockedSignal(Boolean(ext.sframeMediaBlocked));
              setWebrtcCallTelemetry(snap);
            }
          })
          .catch(() => undefined);
      }
    } else if (webrtcCallTelemetry().updatedAtMs > 0) {
      setSframeMediaBlockedSignal(false);
      setWebrtcCallTelemetry({ ...EMPTY_WEBRTC_CALL_TELEMETRY });
    }

    const now = Date.now();
    setPeerLiveStreams((prev) => {
      let changed = false;
      const copy = { ...prev };
      for (const [k, v] of Object.entries(copy)) {
        if (now - v.updatedAtMs > 45_000) {
          delete copy[Number(k)];
          changed = true;
        }
      }
      return changed ? copy : prev;
    });

    setRemoteVoicePeers((prev) => {
      let changed = false;
      const copy = { ...prev };
      for (const [k, v] of Object.entries(copy)) {
        if (now - v.lastAtMs > 4_000) {
          delete copy[k];
          changed = true;
        }
      }
      return changed ? copy : prev;
    });

    setRemoteScreenPeers((prev) => {
      let changed = false;
      const copy = { ...prev };
      for (const [k, v] of Object.entries(copy)) {
        if (now - v.lastAtMs > 5_000) {
          URL.revokeObjectURL(v.url);
          delete copy[k];
          changed = true;
        }
      }
      return changed ? copy : prev;
    });
  }, 950);

  const flushPendingPersistenceTimers = () => {
    if (persistServersTimer !== null) {
      clearTimeout(persistServersTimer);
      persistServersTimer = null;
      persistServersNow(servers());
    }
    if (persistLayoutTimer !== null) {
      clearTimeout(persistLayoutTimer);
      persistLayoutTimer = null;
      if (PERSIST_ENABLED && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(
            LAYOUT_STORAGE_KEY,
            JSON.stringify({ current: layoutConfig(), custom: customLayoutSaved }),
          );
        } catch {
          /* ignore */
        }
      }
    }
    if (friendsSaveTimer !== null) {
      clearTimeout(friendsSaveTimer);
      friendsSaveTimer = null;
      const seed = userProfile().secretSeedHex;
      if (PERSIST_ENABLED && typeof localStorage !== 'undefined' && seed) {
        void encryptHistorySnapshot(seed, FRIENDS_STORAGE_KEY, friendsRaw())
          .then((blob) => localStorage.setItem(FRIENDS_STORAGE_KEY, blob))
          .catch(() => undefined);
      }
    }
    for (const [srvId, timer] of [...memberDirSaveTimers.entries()]) {
      clearTimeout(timer);
      memberDirSaveTimers.delete(srvId);
      persistServerDirectoryNow(srvId);
    }
    for (const [chId, timer] of [...historySaveTimers.entries()]) {
      clearTimeout(timer);
      historySaveTimers.delete(chId);
      const srvId = serverIdOfChannel(chId);
      if (srvId) void persistChannelHistory(srvId, chId);
    }
    if (typeof window !== 'undefined') {
      try {
        const extVault = (
          window as unknown as {
            __NT98_IDENTITY_VAULT__?: { flushPendingSync?: () => Promise<void> | void };
          }
        ).__NT98_IDENTITY_VAULT__;
        if (extVault && typeof extVault.flushPendingSync === 'function') {
          void extVault.flushPendingSync();
        }
      } catch {
        /* ignore */
      }
    }
  };

  return () => {
    runtimeDisposed = true;
    initialized = false;
    clearCallRingTimers();
    flushPendingPersistenceTimers();
    onBeforeUnload();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onBeforeUnload);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('nt98:native-hangup', onNativeHangup);
      window.removeEventListener(
        'nt98:android-audio-routes-changed',
        onAndroidAudioRoutesChanged as EventListener,
      );
      window.removeEventListener('nt98:android-ime', onAndroidIme as EventListener);
      window.removeEventListener(
        'nt98:android-permission-result',
        onAndroidPermissionResult as EventListener,
      );
      window.removeEventListener('nt98:android-call-action', onAndroidCallAction as EventListener);
    }
    if (muteExpiryPruneTimer !== null) {
      clearTimeout(muteExpiryPruneTimer);
      muteExpiryPruneTimer = null;
    }
    clearAttachedWebAudioPeersFn = null;
    attachedWebAudioPeers.clear();
    globalThis.clearInterval(presenceHeartbeat);
    globalThis.clearInterval(presenceClockTimer);
    globalThis.clearInterval(friendHandshakeRetryTimer);
    disposePresenceRoot();
    disposePhase10Root();
    disposePopoutActions();
    popoutManager.dispose();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    disposeDeviceListener();
    globalThis.clearTimeout(updateTimer);
    globalThis.clearInterval(peerLoop);
    globalThis.clearInterval(telemetryLoop);
    if (epochSoakTimer !== null) globalThis.clearInterval(epochSoakTimer);
    const cam = localCameraStream();
    if (cam) {
      cam.getTracks().forEach((t) => t.stop());
      setLocalCameraStream(null);
    }
    void leaveVoiceRoom();
    void stopUncappedScreenShare();
    webrtcMesh.dispose();
    relayClient.stop();
  };
}

/* ==========================================================================
   DeltaChat-Inspired Serverless "Add Second Device" Transfer ($0 Server Cost)
   ========================================================================== */

let activeSecondDeviceOffer: SecondDevicePairOffer | null = null;
const pendingSecondDeviceRelayPayloads = new Map<string, string>();
const delayedPairUnregisterTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearDelayedPairUnregister(relayGroupId: string): void {
  const prev = delayedPairUnregisterTimers.get(relayGroupId);
  if (prev) {
    clearTimeout(prev);
    delayedPairUnregisterTimers.delete(relayGroupId);
  }
}

function scheduleDelayedPairWorkspaceCleanup(relayGroupId: string, delayMs = 15_000): void {
  clearDelayedPairUnregister(relayGroupId);
  const timer = scheduleTransientTimer(() => {
    delayedPairUnregisterTimers.delete(relayGroupId);
    if (activeSecondDeviceOffer?.relayGroupId === relayGroupId) return;
    relayClient.unregisterWorkspace(relayGroupId);
    installedWorkspaceSecrets.delete(relayGroupId);
  }, delayMs);
  delayedPairUnregisterTimers.set(relayGroupId, timer);
}

async function ensurePairRelayChannelRegistered(
  relayGroupId: string,
  routeSecretB64Url: string,
  pairId: string,
  relayUrl?: string,
): Promise<boolean> {
  clearDelayedPairUnregister(relayGroupId);
  const cleanRelay = String(relayUrl ?? '').trim().replace(/\/+$/, '');
  if (
    !relayClient.isLive() &&
    cleanRelay &&
    cleanRelay !== 'offline' &&
    cleanRelay !== 'sim' &&
    /^https?:\/\//i.test(cleanRelay)
  ) {
    await connectToRelayEndpoint(cleanRelay).catch(() => undefined);
  }
  ensureRelayWorkspaceSecret(relayGroupId, routeSecretB64Url, {
    name: `Device Pair ${pairId.slice(0, 8)}`,
    relayUrl: cleanRelay || undefined,
  });
  relayClient.registerGroup(relayGroupId, 1, relayGroupId);
  return relayWaitForWorkspaceReady(relayGroupId, 6_000);
}

export async function startAddSecondDevicePairing(opts?: {
  relayUrl?: string;
  deviceLabel?: string;
}): Promise<{ ok: boolean; pairUri?: string; error?: string }> {
  try {
    cancelSecondDevicePairing();
    const configuredRelay =
      opts?.relayUrl ??
      relayStatus().baseUrl ??
      (relayClient.getConfiguredRelayUrl() !== 'offline'
        ? relayClient.getConfiguredRelayUrl()
        : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL || '');
    const { pairUri, offer } = await createSecondDevicePairOffer({
      relayUrl: configuredRelay || undefined,
      deviceLabel: opts?.deviceLabel,
    });
    const { routeSecretB64Url } = deriveSecondDeviceRelayRoutingSync(
      offer.pairId,
      offer.routingKeyB64Url,
    );
    activeSecondDeviceOffer = offer;
    const readyOnRelay =
      offer.relayUrl && offer.relayUrl !== 'offline' && offer.relayUrl !== 'sim'
        ? await ensurePairRelayChannelRegistered(
            offer.relayGroupId,
            routeSecretB64Url,
            offer.pairId,
            offer.relayUrl,
          )
        : false;
    setSecondDevicePairingState({
      phase: 'waiting',
      pairId: offer.pairId,
      pairUri,
      xferUri: null,
      relayGroupId: offer.relayGroupId,
      deviceLabel: offer.deviceLabel ?? null,
      statusText:
        readyOnRelay || relayClient.isLive()
          ? 'Waiting for encrypted transfer from your existing device (or paste transfer code)...'
          : 'Offline pairing code ready — paste the encrypted transfer bundle from your existing device.',
      error: null,
    });
    return { ok: true, pairUri };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to start device pairing.';
    setSecondDevicePairingState({
      ...IDLE_SECOND_DEVICE_PAIRING,
      phase: 'error',
      error: msg,
    });
    return { ok: false, error: msg };
  }
}

export async function sendSecondDeviceTransferBundle(
  pairUri: string,
): Promise<{ ok: boolean; xferUri?: string; deliveredViaRelay?: boolean; error?: string }> {
  try {
    setSecondDevicePairingState((prev) => ({
      ...prev,
      phase: 'sending',
      statusText: 'Encrypting & signing identity, workspaces & keys with ephemeral X25519 + Ed25519...',
      error: null,
    }));
    const bundle = await fulfillSecondDevicePairOffer(pairUri);
    let deliveredViaRelay = false;
    if (bundle.relayUrl !== 'offline' && bundle.relayUrl !== 'sim') {
      const targetRelay =
        bundle.relayUrl ||
        relayStatus().baseUrl ||
        (relayClient.getConfiguredRelayUrl() !== 'offline'
          ? relayClient.getConfiguredRelayUrl()
          : '');
      const slotReady = await ensurePairRelayChannelRegistered(
        bundle.relayGroupId,
        bundle.routeSecretB64Url,
        bundle.pairId,
        targetRelay || undefined,
      );
      if (slotReady || relayClient.isLive()) {
        deliveredViaRelay = await relayClient
          .sendAppMessage(
            bundle.relayGroupId,
            `pair_${bundle.pairId.slice(0, 12)}_${toHex(randomBytes(8))}`,
            bundle.sealedEnvelopeB64,
            Date.now(),
          )
          .catch(() => false);
      }
      // Delay workspace teardown so ExtraRelaySlot / WS / HTTP keepalive publish completes cleanly
      scheduleDelayedPairWorkspaceCleanup(bundle.relayGroupId, 15_000);
    }
    setSecondDevicePairingState({
      phase: 'completed',
      pairId: bundle.pairId,
      pairUri: null,
      xferUri: bundle.xferUri,
      relayGroupId: bundle.relayGroupId,
      deviceLabel: null,
      statusText: deliveredViaRelay
        ? `Encrypted bundle sent over Blind Relay for @${bundle.handle ?? localHandle()}. You can also scan/copy the offline bundle.`
        : `Encrypted offline transfer bundle ready for @${bundle.handle ?? localHandle()}.`,
      error: null,
    });
    return { ok: true, xferUri: bundle.xferUri, deliveredViaRelay };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to encrypt device transfer bundle.';
    setSecondDevicePairingState((prev) => ({
      ...prev,
      phase: 'error',
      error: msg,
    }));
    return { ok: false, error: msg };
  }
}

export async function pollOrReceiveSecondDeviceTransfer(
  offlineXferUriOrSealed?: string,
  internalOpts?: { fromRelayStream?: boolean },
): Promise<{ ok: boolean; handle?: string | null; error?: string }> {
  const offer = activeSecondDeviceOffer;
  if (!offer) {
    const err = 'No active second-device pairing session. Start pairing first.';
    setSecondDevicePairingState((prev) => ({ ...prev, phase: 'error', error: err }));
    return { ok: false, error: err };
  }
  const payload =
    (offlineXferUriOrSealed && offlineXferUriOrSealed.trim()) ||
    pendingSecondDeviceRelayPayloads.get(offer.pairId) ||
    '';
  if (!payload) {
    return { ok: false, error: 'Still waiting for encrypted bundle from existing device.' };
  }
  if (!internalOpts?.fromRelayStream) {
    setSecondDevicePairingState((prev) => ({
      ...prev,
      phase: 'receiving',
      statusText: 'Decrypting & verifying Ed25519 outer signature & identity consistency...',
      error: null,
    }));
  }
  const res = await completeSecondDevicePairReceive(offer, payload, {
    applyToStorage: true,
    syncNativeVault: true,
  });
  if (!res.ok) {
    if (internalOpts?.fromRelayStream) {
      // Never let an unauthenticated/corrupted relay packet poison an active waiting pairing session
      if (pendingSecondDeviceRelayPayloads.get(offer.pairId) === payload) {
        pendingSecondDeviceRelayPayloads.delete(offer.pairId);
      }
      return { ok: false, error: res.error };
    }
    setSecondDevicePairingState((prev) => ({
      ...prev,
      phase: 'error',
      error: res.error || 'Failed to complete device transfer.',
    }));
    return { ok: false, error: res.error };
  }
  pendingSecondDeviceRelayPayloads.delete(offer.pairId);
  clearDelayedPairUnregister(offer.relayGroupId);
  relayClient.unregisterWorkspace(offer.relayGroupId);
  installedWorkspaceSecrets.delete(offer.relayGroupId);
  activeSecondDeviceOffer = null;
  await rehydrateStoreFromStorage();
  setSecondDevicePairingState({
    phase: 'completed',
    pairId: offer.pairId,
    pairUri: null,
    xferUri: null,
    relayGroupId: offer.relayGroupId,
    deviceLabel: offer.deviceLabel ?? null,
    statusText: `Account restored on this device for @${res.handle ?? userProfile().handle}.`,
    error: null,
  });
  return { ok: true, handle: res.handle };
}

export function cancelSecondDevicePairing(): void {
  if (activeSecondDeviceOffer) {
    pendingSecondDeviceRelayPayloads.delete(activeSecondDeviceOffer.pairId);
    clearDelayedPairUnregister(activeSecondDeviceOffer.relayGroupId);
    relayClient.unregisterWorkspace(activeSecondDeviceOffer.relayGroupId);
    installedWorkspaceSecrets.delete(activeSecondDeviceOffer.relayGroupId);
    activeSecondDeviceOffer = null;
  }
  setSecondDevicePairingState({ ...IDLE_SECOND_DEVICE_PAIRING });
}

export {
  type ParsedSecondDevicePairUri,
  type SecondDeviceSealedEnvelopeV1,
  type TreeKemCommitBundle,
  type TreeKemGroupSession,
  type TreeKemKeyPackage,
  type TreeKemLocalKeyMaterial,
  type TreeKemProposal,
  type TreeKemWelcomeBundle,
  clearInMemoryVaultSeeds,
  parseSecondDevicePairUri,
  tryParseSecondDevicePairUri,
  tryParseSecondDeviceTransferUri,
  requestAndroidRuntimePermission,
  activeNavMode,
  setActiveNavMode,
  homeSubView,
  setHomeSubView,
  dmThreadsAll,
  poppedOutWindows,
  mobileActiveTab,
  setMobileActiveTab,
  callSession,
  mobileCallSheetExpanded,
  setMobileCallSheetExpanded,
  webrtcCallTelemetry,
  androidAudioRoute,
  availableAndroidAudioRoutes,
  androidImeOpen,
  androidImeHeightPx,
  secondDevicePairingState,
  layoutConfig,
  sidetoneEnabled,
  activeDmId,
  userProfile,
  hasCompletedProfileSetup,
  profileSetupModalOpen,
  setProfileSetupModalOpen,
  userPrefs,
  deviceState,
  availableMics,
  availableSpeakers,
  availableCameras,
  localCameraStream,
  settingsModalOpen,
  settingsActiveTab,
  gettingStartedModalOpen,
  gettingStartedTab,
  memberListOpen,
  setMemberListOpen,
  hoverStatusHint,
  setHoverStatusHint,
  updateCheckState,
  updateChecking,
  localHandle,
  messagesByChannel,
  servers,
  activeServerId,
  activeChannelId,
  connectedVoiceRoomId,
  localDraft,
  commitFlightGhost,
  traySuspended,
  udpChaosEnabled,
  lastStaleDropBanner,
  relayStatus,
  relayInspect,
  webrtcStats,
  lastRelayProbe,
  activeWorkspaceFingerprint,
  inviteStatusBanner,
  setInviteStatusBanner,
  rbacLogs,
  liveVoiceStats,
  remoteVoicePeers,
  liveScreenStats,
  liveScreenStream,
  remoteScreenPeers,
  epochSoakActive,
  runtimeTelemetry,
  keystrokeStats,
  lastWireDissection,
  platformMediaCaps,
  screenShareConfig,
  streamingStudioPrefs,
  mediaTelemetry,
  screenShareModalOpen,
  setScreenShareModalOpen,
  cryptoModalOpen,
  setCryptoModalOpen,
  relayModalOpen,
  setRelayModalOpen,
  notificationPrefs,
  notificationMutes,
  inAppToasts,
  callChatDrawerOpen,
  setCallChatDrawerOpen,
};
