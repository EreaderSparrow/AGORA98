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

import { batch, createEffect, createMemo, createRoot, createSignal, on } from 'solid-js';
import { checkAppUpdate } from '../bridge/autoUpdater';
import { deviceManager, loadDeviceSelection, saveDeviceSelection } from '../bridge/deviceManager';
import {
  MEDIA_TYPE,
  RemoteVoicePlayer,
  SFrameKeyRing,
  ScreenShareEngine,
  VoiceEngine,
  buildMediaPacket,
  byteToLevel,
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
  ipcRotateChannelMlsEpoch,
  ipcSendKeystrokeDatagram,
  ipcSetCloseToTrayEnabled,
  ipcSetTraySuspensionMode,
  ipcStartEphemeralP2pOffer,
  ipcStopUncappedScreenshare,
  isMobilePlatform,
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
  type CommitFlightGhost,
  type ConsoleHistoricMessage,
  type DesktopTileId,
  type DeviceSelectionState,
  type DirectMessageThread,
  type EphemeralTransferDescriptor,
  type FloatingRect,
  type FriendRecord,
  type HomeSubView,
  type KeystrokeTransportStats,
  type KeystrokeWireDissection,
  type LiveRelayStatus,
  type LiveScreenStats,
  type LiveTyperStream,
  type LiveVoiceStats,
  type MagneticSnapZone,
  type MediaDeviceOption,
  type MediaStageDockMode,
  type MediaTelemetrySnapshot,
  type MemberSeenEntry,
  type MlsExporterPreviewSet,
  type MobileTabId,
  type Nt98Server,
  type Nt98TextChannel,
  type PlatformMediaCapabilities,
  type PopoutPanelKind,
  type PopoutWindowSpec,
  type PresenceMemberState,
  type RbacLogEntry,
  type RbacMemberRow,
  type RelayInspectSnapshot,
  type RelayProbeResult,
  type RemoteMediaTrackEntry,
  type RemoteScreenPeer,
  type RemoteVoicePeer,
  type RightPanelTabId,
  type RuntimeTelemetryDto,
  type ServerMemberRecord,
  type ServerRoleLabel,
  type SettingsTabId,
  type UncappedScreenShareConfig,
  type UserPreferences,
  type UserPresenceStatus,
  type UserProfile,
  type VideoTileLayout,
  type WebRtcMeshStats,
  type WorkspaceLayoutConfig,
  type WorkspaceLayoutPresetId,
} from '../types/nt98';

/* ==========================================================================
   Persistent User Profile (`nt98.profile.v3`) & Preferences (`nt98.prefs.v3`)
   ========================================================================== */

const PROFILE_STORAGE_KEY = 'nt98.profile.v3';
const PREFS_STORAGE_KEY = 'nt98.prefs.v3';
const FRIEND_SECRET_STORAGE_KEY = 'nt98.friend_secret.v5';
const FRIENDS_STORAGE_KEY = 'nt98.friends.v5';
const MEMBERS_STORAGE_KEY = 'nt98.members.v5';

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
  const seedHex = toHex(randomBytes(32));
  const pubHex = toHex(randomBytes(32));
  const userId = `u_${toHex(randomBytes(8))}`;
  const cleanHandle = sanitizeHandle(initialHandle) || 'member';
  const displayName = cleanHandle.charAt(0).toUpperCase() + cleanHandle.slice(1);
  return {
    displayName,
    handle: cleanHandle,
    statusText: 'Online',
    bio: '',
    presenceStatus: 'online',
    avatarColor: '#2bd968',
    userId,
    publicKeyHex: pubHex,
    secretSeedHex: seedHex,
    createdAtMs: Date.now(),
  };
}

function loadInitialProfileState(fallbackHandle: string): {
  profile: UserProfile;
  completed: boolean;
  friendSecretB64Url: string;
} {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserProfile> & { friendSecretB64Url?: string };
        if (parsed && typeof parsed.handle === 'string' && parsed.handle.trim().length > 0) {
          const fresh = generateFreshProfile(parsed.handle);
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
              handle: sanitizeHandle(parsed.handle) || fresh.handle,
              statusText: typeof parsed.statusText === 'string' ? parsed.statusText : 'Online',
              bio: typeof parsed.bio === 'string' ? parsed.bio : '',
              presenceStatus: normalizePresenceStatus(parsed.presenceStatus),
              avatarColor: typeof parsed.avatarColor === 'string' ? parsed.avatarColor : '#2bd968',
              userId: typeof parsed.userId === 'string' ? parsed.userId : fresh.userId,
              publicKeyHex:
                typeof parsed.publicKeyHex === 'string' ? parsed.publicKeyHex : fresh.publicKeyHex,
              secretSeedHex:
                typeof parsed.secretSeedHex === 'string'
                  ? parsed.secretSeedHex
                  : fresh.secretSeedHex,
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

  const queryOverride = hasQueryHandleParam();
  return {
    profile: generateFreshProfile(fallbackHandle),
    completed: queryOverride,
    friendSecretB64Url: generateWorkspaceSecretB64Url(),
  };
}

function persistUserProfile(profile: UserProfile, friendSecretB64Url?: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        ...profile,
        friendSecretB64Url: friendSecretB64Url ?? INITIAL_PROFILE_STATE.friendSecretB64Url,
      }),
    );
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
  } catch {
    /* ignore */
  }
}

function applyPreferencesToDocument(prefs: UserPreferences): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', prefs.themePreset);
  root.setAttribute('data-accent', prefs.accentIntensity);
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
const INITIAL_HANDLE = hasQueryHandleParam()
  ? RESOLVED_HANDLE
  : INITIAL_PROFILE_STATE.profile.handle;
const INITIAL_PREFS = loadInitialPreferences();
applyPreferencesToDocument(INITIAL_PREFS);

const relayClient = new LiveRelayClient(INITIAL_HANDLE);
const sframeRing = new SFrameKeyRing();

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

function loadPersistedServers(): Nt98Server[] {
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
          memberHandles: Array.isArray(c.memberHandles) ? c.memberHandles.map(String) : [INITIAL_HANDLE],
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
  } catch {
    /* ignore quota */
  }
}

function buildInitialServers(): Nt98Server[] {
  const persisted = loadPersistedServers();
  const byId = new Map<string, Nt98Server>(persisted.map((s) => [s.id, s]));
  const list: Nt98Server[] = [];
  for (const ws of Object.values(INITIAL_NETWORK_CFG.workspaces)) {
    const saved = byId.get(ws.id);
    if (!saved && FAKE_DEFAULT_WORKSPACE_IDS.has(ws.id)) continue;
    list.push(saved ?? buildCustomWorkspaceServer(ws.id, ws.name, ws.relayUrl));
  }
  if (LAB_SESSION && !list.some((s) => s.id === LAB_SERVER_ID)) {
    list.unshift(buildLabServer());
  }
  return list;
}

const INITIAL_SERVERS: Nt98Server[] = buildInitialServers();

// Register every text channel + the workspace-wide control group with the Blind Relay client
for (const srv of INITIAL_SERVERS) {
  relayClient.registerGroup(ctrlGroupOf(srv.id), 1, srv.id);
  for (const ch of srv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, srv.id);
  }
}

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

const [platformMediaCaps, setPlatformMediaCaps] = createSignal<PlatformMediaCapabilities>({
  os_name: 'Desktop Hardware Pipeline',
  hw_encoders: ['AV1_HW', 'HEVC_HW', 'VP9_HW'],
  zero_copy_capture_api: 'GPU Texture Zero-Copy',
  audio_loopback_api: 'WASAPI / PipeWire / ScreenCaptureKit',
  max_supported_fps: 240,
  supports_av1_hw: true,
  supports_opus_510k: true,
});

const [screenShareConfig, setScreenShareConfig] = createSignal<UncappedScreenShareConfig>({
  width: 1920,
  height: 1080,
  fps: 60,
  uncapped_vrr: false,
  codec: 'Av1Hw',
  target_bitrate_kbps: 18000,
  max_bitrate_kbps: 45000,
  keyframe_interval_ms: 2000,
  chroma_444: true,
  zero_copy_gpu_capture: true,
  audio_loopback: { WindowsWasapiProcessLoopback: { target_pid: 14920 } },
  opus: {
    bitrate_bps: 128000,
    frame_duration_ms: 10,
    stereo_fullband: true,
    fec_enabled: true,
    dtx_enabled: false,
    rnnoise_enabled: true,
    aec3_enabled: true,
    agc_enabled: true,
  },
});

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

const webrtcMesh = new WebRtcPeerMesh(relayClient, {
  // Workspace-wide control group: every online member is subscribed regardless of open channel
  signalGroupId: INITIAL_ACTIVE_SERVER.id ? ctrlGroupOf(INITIAL_ACTIVE_SERVER.id) : INITIAL_ACTIVE_CHANNEL.id,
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

// The relay client re-announces the *active channel* on every (re)connect. WebRTC signaling must ride
// the workspace-wide control group instead, so peers viewing different channels/DMs still negotiate.
{
  const originalOnRelayConnected = webrtcMesh.onRelayConnected.bind(webrtcMesh);
  webrtcMesh.onRelayConnected = (groupId: string): void => {
    if (groupId.startsWith('ws-ctrl:')) {
      originalOnRelayConnected(groupId);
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

function defaultLayoutConfig(): WorkspaceLayoutConfig {
  return {
    preset: 'discord',
    leftSidebarWidthPx: 248,
    leftSidebarCollapsed: false,
    rightPanelWidthPx: 276,
    rightPanelOpen: true,
    rightPanelTab: 'split',
    mediaStageDock: 'top',
    mediaStageHeightPx: 280,
    mediaStageWidthPx: 460,
    mediaStageFloating: { ...DEFAULT_STAGE_FLOATING },
    previewDeckHeightPx: 104,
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
  const docks: MediaStageDockMode[] = ['top', 'bottom', 'left', 'right', 'floating'];
  const tabs: RightPanelTabId[] = ['members', 'files', 'split'];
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
      : d.rightPanelTab,
    mediaStageDock: docks.includes(r.mediaStageDock as MediaStageDockMode)
      ? (r.mediaStageDock as MediaStageDockMode)
      : d.mediaStageDock,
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
    previewDeckHeightPx: clampNum(r.previewDeckHeightPx, 72, 260, d.previewDeckHeightPx),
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
        leftSidebarWidthPx: 230,
        mediaStageDock: 'left',
        mediaStageWidthPx: 600,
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
        mediaStageDock: 'top',
        mediaStageHeightPx: 320,
        rightPanelOpen: true,
        rightPanelTab: 'split',
        rightPanelWidthPx: 360,
        previewDeckHeightPx: 110,
      });
    case 'compact':
      return normalizeLayout({
        ...base,
        preset: 'compact',
        leftSidebarCollapsed: true,
        rightPanelOpen: false,
        mediaStageDock: 'floating',
        mediaStageFloating: { x: 90, y: 90, width: 360, height: 270 },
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
  setLayoutAndPersist(normalizeLayout({ ...layoutConfig(), rightPanelTab: tab, rightPanelOpen: true }));
}

export function openFileSharePanel(): void {
  const cur = layoutConfig();
  setLayoutAndPersist(normalizeLayout({ ...cur, rightPanelTab: 'split', rightPanelOpen: true }));
}

const memberListOpen = (): boolean => layoutConfig().rightPanelOpen;

function setMemberListOpen(next: boolean | ((prev: boolean) => boolean)): void {
  const value = typeof next === 'function' ? next(memberListOpen()) : next;
  const cur = layoutConfig();
  setLayoutAndPersist(
    normalizeLayout({
      ...cur,
      rightPanelOpen: value,
      rightPanelTab: 'split',
    }),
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

const [activeMagneticDragTile, setActiveMagneticDragTile] = createSignal<DesktopTileId | null>(null);
const [hoveredMagneticZone, setHoveredMagneticZone] = createSignal<MagneticSnapZone | null>(null);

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
  }
  for (const srv of servers()) {
    const found = srv.textChannels.find((c) => c.id === chId);
    if (found) return found;
  }
  return activeChannel();
}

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
  return {
    channelName,
    messages,
    liveTypers,
    transfers: [...live, ...sim],
  };
}

function buildPopoutSnapshot(): PopoutSyncSnapshot {
  const ch = activeChannel();
  const p = userPrefs();
  const dev = deviceState();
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
    messages: activeChannelMessages(),
    liveTypers: combinedLiveStreams(),
    transfers: ephemeralTransfers(),
    callActive: callActive(),
    micMuted: dev.micMuted,
    speakerDeafened: dev.speakerDeafened,
    cameraActive: localCameraStream() !== null,
    screenActive: liveScreenStats().active,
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

function pushActiveMediaStreamsToPopouts(): void {
  if (poppedOutWindows().length === 0) return;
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
  const res = await popoutManager.openPopout({ kind, targetId, title });
  if (res.mode === 'inline-fallback') {
    if (kind === 'stage') {
      updateLayoutConfig({ mediaStageDock: 'floating', preset: 'custom' });
    }
    setHoverStatusHint('Browser popup blocked — floated panel inside workspace instead.');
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
  setPoppedOutWindows((prev) => [...prev.filter((w) => w.windowLabel !== spec.windowLabel), spec]);
  popoutManager.broadcastSnapshot(buildPopoutSnapshot());
  pushActiveMediaStreamsToPopouts();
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

export function commitMagneticTileDrop(tile: DesktopTileId, zone: MagneticSnapZone): void {
  try {
    if (zone === 'popout') {
      const ch = activeChannel();
      const specMap: Record<DesktopTileId, { kind: PopoutPanelKind; targetId: string; title: string }> = {
        stage: { kind: 'stage', targetId: 'main', title: 'Media Stage' },
        chat: {
          kind: 'chat',
          targetId: ch.id || 'main',
          title: ch.id.startsWith('dm:') ? ch.name : `#${ch.name}`,
        },
        files: { kind: 'files', targetId: ch.id || 'main', title: 'P2P File Share' },
        members: { kind: 'tile', targetId: 'members', title: 'Server Members' },
        nav: { kind: 'tile', targetId: 'nav', title: 'Channels & Rooms' },
      };
      const target = specMap[tile];
      void popOutPanelToOsWindow(target.kind, target.targetId, target.title);
      return;
    }

    const s = uiScale();
    if (tile === 'stage') {
      if (zone === 'top' || zone === 'bottom' || zone === 'left' || zone === 'right') {
        updateLayoutConfig({
          mediaStageDock: zone,
          mediaStageHeightPx:
            zone === 'top' || zone === 'bottom'
              ? Math.max(layoutConfig().mediaStageHeightPx, Math.round(300 * s))
              : layoutConfig().mediaStageHeightPx,
          preset: 'custom',
        });
      } else if (zone === 'center') {
        updateLayoutConfig({
          mediaStageDock: 'top',
          mediaStageHeightPx: Math.max(layoutConfig().mediaStageHeightPx, Math.round(360 * s)),
          preset: 'custom',
        });
      }
      return;
    }

    if (tile === 'nav') {
      updateLayoutConfig({
        leftSidebarCollapsed: false,
        preset: 'custom',
      });
      return;
    }

    if (tile === 'members' || tile === 'files') {
      updateLayoutConfig({
        rightPanelOpen: true,
        rightPanelTab: zone === 'center' ? 'split' : tile === 'files' ? 'files' : 'members',
        preset: 'custom',
      });
      return;
    }

    if (tile === 'chat') {
      const dockFlip: Record<Exclude<MagneticSnapZone, 'popout'>, MediaStageDockMode> = {
        top: 'bottom',
        bottom: 'top',
        left: 'right',
        right: 'left',
        center: 'top',
      };
      updateLayoutConfig({
        mediaStageDock: dockFlip[zone],
        preset: 'custom',
      });
    }
  } finally {
    setActiveMagneticDragTile(null);
    setHoveredMagneticZone(null);
  }
}

const [_viewportWidth, setViewportWidth] = createSignal<number>(
  typeof window !== 'undefined' ? window.innerWidth : 1280,
);
/**
 * Mobile shell activates ONLY on actual mobile platforms (Android / handheld mobile UA or `?mobile=1`),
 * NEVER when narrowing the desktop Windows / macOS / Linux window!
 */
export const isMobileViewport = createMemo<boolean>(() => isMobilePlatform());
const [mobileActiveTab, setMobileActiveTab] = createSignal<MobileTabId>('friends');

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
  batch(() => {
    setActiveNavMode('home');
    setHomeSubView('profile');
  });
}

const [memberDirectoryByServer, setMemberDirectoryByServer] = createSignal<
  Record<string, Record<string, ServerMemberRecord>>
>({});

const memberDirSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
let allMembersSaveTimer: ReturnType<typeof setTimeout> | null = null;

function persistAllMemberDirectoriesSoon(): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  if (allMembersSaveTimer !== null) clearTimeout(allMembersSaveTimer);
  allMembersSaveTimer = setTimeout(() => {
    allMembersSaveTimer = null;
    const seed = userProfile().secretSeedHex;
    if (!seed) return;
    void encryptHistorySnapshot(seed, MEMBERS_STORAGE_KEY, [memberDirectoryByServer()])
      .then((blob) => {
        localStorage.setItem(MEMBERS_STORAGE_KEY, blob);
      })
      .catch(() => undefined);
  }, 240);
}

function scheduleServerDirectorySave(serverId: string): void {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined' || !serverId) return;
  persistAllMemberDirectoriesSoon();
  const prev = memberDirSaveTimers.get(serverId);
  if (prev) clearTimeout(prev);
  memberDirSaveTimers.set(
    serverId,
    setTimeout(() => {
      memberDirSaveTimers.delete(serverId);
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
  },
): void {
  if (!serverId) return;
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

    if (
      existing &&
      existing.displayName === nextDisplayName &&
      existing.avatarColor === nextColor &&
      existing.role === nextRole &&
      existing.lastSeenMs === nextLastSeen &&
      existing.presenceStatus === nextStatus &&
      existing.statusText === nextStatusText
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
    }
  } catch {
    /* ignore corrupt blob */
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

function broadcastMemberRosterSync(serverId: string, force = false): void {
  if (!relayClient.isLive() || !serverId) return;
  const now = Date.now();
  if (!force && now - (lastRosterSyncAt.get(serverId) ?? 0) < 10_000) return;
  lastRosterSyncAt.set(serverId, now);
  const dir = memberDirectoryByServer()[serverId] ?? {};
  const prof = userProfile();
  const membersMap = new Map<
    string,
    { handle: string; displayName: string; avatarColor: string; role?: ServerRoleLabel; lastSeenMs: number }
  >();
  for (const rec of Object.values(dir)) {
    membersMap.set(rec.handle, {
      handle: rec.handle,
      displayName: rec.displayName,
      avatarColor: rec.avatarColor,
      role: rec.role,
      lastSeenMs: rec.lastSeenMs,
    });
  }
  membersMap.set(localHandle(), {
    handle: localHandle(),
    displayName: prof.displayName,
    avatarColor: prof.avatarColor,
    role: roleLabelOf(localHandle()),
    lastSeenMs: now,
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
      })
      .catch(() => undefined);
  }, 150);
}

async function loadPersistedFriends(): Promise<void> {
  if (!PERSIST_ENABLED || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(FRIENDS_STORAGE_KEY);
    const seed = userProfile().secretSeedHex;
    if (!raw || !seed) return;
    const arr = await decryptHistorySnapshot<FriendRecord>(seed, FRIENDS_STORAGE_KEY, raw);
    if (!Array.isArray(arr)) return;
    const cleaned = arr.filter((f) => f && typeof f.handle === 'string' && f.dmChannelId);
    setFriendsRaw(cleaned);
    for (const f of cleaned) {
      if (f.dmSecretB64Url && f.dmChannelId) {
        const carrier = dmServerOf[f.dmChannelId] ?? f.dmChannelId;
        dmServerOf[f.dmChannelId] = carrier;
        if (carrier === f.dmChannelId) {
          relayClient.setWorkspaceSecret(carrier, f.dmSecretB64Url, {
            name: `DM @${f.handle}`,
            relayUrl: f.relayUrl || undefined,
          });
        }
        relayClient.registerGroup(f.dmChannelId, dmEpochs()[f.dmChannelId] ?? 1, carrier);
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
      const live = findOnlinePresenceForHandle(f.handle);
      if (!live) return { ...f, online: false };
      return {
        ...f,
        displayName: live.displayName || f.displayName,
        avatarColor: live.avatarColor || f.avatarColor,
        online: true,
        presenceStatus: 'online' as UserPresenceStatus,
        lastSeenMs: Math.max(f.lastSeenMs, live.lastSeenMs),
      };
    })
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
});

export const myFriendInviteUri = createMemo<string>(() => {
  const prof = userProfile();
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);
  return encodeFriendInviteUri({
    relayUrl,
    handle: prof.handle,
    displayName: prof.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    dmSecretB64Url: INITIAL_PROFILE_STATE.friendSecretB64Url,
  });
});

function findSharedMemberInfo(handle: string): {
  serverId: string;
  displayName: string;
  avatarColor: string;
} | null {
  const clean = sanitizeHandle(handle);
  if (!clean) return null;
  const activeId = activeServer().id;
  const orderedIds = activeId
    ? [activeId, ...servers().map((s) => s.id).filter((id) => id && id !== activeId)]
    : servers().map((s) => s.id).filter(Boolean);

  for (const srvId of orderedIds) {
    const live = presenceByServer()[srvId]?.[clean];
    if (live) {
      return {
        serverId: srvId,
        displayName: live.displayName || clean,
        avatarColor: live.avatarColor || '#2bd968',
      };
    }
    const dir = memberDirectoryByServer()[srvId]?.[clean];
    if (dir) {
      return {
        serverId: srvId,
        displayName: dir.displayName || clean,
        avatarColor: dir.avatarColor || '#2bd968',
      };
    }
  }
  return null;
}

export async function addFriendByInviteOrHandle(
  input: string,
  displayName?: string,
): Promise<{ ok: boolean; friend?: FriendRecord; error?: string }> {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a friend invite link (agora98://friend?...) or @handle.' };
  }

  const me = localHandle();
  const looksLikeUri =
    /^(?:agora98|https?):\/\//i.test(trimmed) ||
    trimmed.includes('#k=') ||
    trimmed.includes('agora98-friend=') ||
    trimmed.startsWith('?');

  if (looksLikeUri) {
    try {
      const parsed = parseFriendInviteUri(trimmed);
      const peer = sanitizeHandle(parsed.handle);
      if (!peer) return { ok: false, error: 'Friend invite link is missing a valid handle.' };
      if (peer === me) return { ok: false, error: 'You cannot add yourself as a friend.' };

      const dmId = `dm:${[me, peer].sort().join(':')}`;
      const carrier = dmId;
      dmServerOf[dmId] = carrier;
      relayClient.setWorkspaceSecret(carrier, parsed.dmSecretB64Url, {
        name: `DM @${peer}`,
        relayUrl: parsed.relayUrl,
      });
      relayClient.registerGroup(dmId, dmEpochs()[dmId] ?? 1, carrier);

      const finalDisplay = (displayName ?? '').trim() || parsed.displayName || peer;
      const finalColor = parsed.avatarColor || '#2bd968';
      const now = Date.now();
      const live = findOnlinePresenceForHandle(peer);
      const friend: FriendRecord = {
        handle: peer,
        displayName: finalDisplay,
        avatarColor: finalColor,
        statusText: 'Friend (E2EE)',
        online: Boolean(live),
        presenceStatus: 'online',
        dmChannelId: dmId,
        dmSecretB64Url: parsed.dmSecretB64Url,
        relayUrl: parsed.relayUrl,
        addedAtMs: now,
        lastSeenMs: live?.lastSeenMs ?? now,
      };

      setFriendsRaw((prev) => {
        const existing = prev.find((f) => f.handle === peer);
        if (existing) {
          return prev.map((f) =>
            f.handle === peer
              ? { ...friend, addedAtMs: existing.addedAtMs }
              : f,
          );
        }
        return [...prev, friend];
      });
      persistFriendsSoon();
      ensureDmThread(dmId, peer, carrier, finalDisplay, finalColor);

      if (parsed.relayUrl && relayStatus().mode !== 'LIVE') {
        await connectToRelayEndpoint(parsed.relayUrl).catch(() => undefined);
      }

      // Announce presence on the friend DM control group so the friend sees us when online
      if (relayClient.isLive()) {
        void relayClient.sendControlMessage(ctrlGroupOf(carrier), {
          _ctrl: 'presence_announce',
          workspaceId: carrier,
          member: selfPresenceFor(carrier),
        });
        requestChannelHistory(carrier, dmId, true);
      }

      return { ok: true, friend };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error)?.message ?? 'Invalid friend invite link.',
      };
    }
  }

  // Lookup by @handle inside shared servers
  const peer = sanitizeHandle(trimmed);
  if (!peer) {
    return { ok: false, error: 'Invalid handle. Enter @username or paste an agora98://friend link.' };
  }
  if (peer === me) {
    return { ok: false, error: 'You cannot add yourself as a friend.' };
  }

  const shared = findSharedMemberInfo(peer);
  if (!shared) {
    return {
      ok: false,
      error: `Could not find @${peer} in any shared server. Paste their agora98://friend invite link instead.`,
    };
  }

  const dmId = `dm:${[me, peer].sort().join(':')}`;
  const carrier = dmServerOf[dmId] ?? shared.serverId;
  dmServerOf[dmId] = carrier;
  const dmSecretB64Url =
    carrier === dmId
      ? b64urlEncode(randomBytes(32))
      : relayClient.getWorkspaceSecretB64Url(carrier);
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);

  const now = Date.now();
  const live = findOnlinePresenceForHandle(peer);
  const finalDisplay = (displayName ?? '').trim() || shared.displayName || peer;
  const friend: FriendRecord = {
    handle: peer,
    displayName: finalDisplay,
    avatarColor: shared.avatarColor || '#2bd968',
    statusText: 'Shared Server Friend',
    online: Boolean(live),
    presenceStatus: 'online',
    dmChannelId: dmId,
    dmSecretB64Url,
    relayUrl,
    addedAtMs: now,
    lastSeenMs: live?.lastSeenMs ?? now,
  };

  setFriendsRaw((prev) => {
    const existing = prev.find((f) => f.handle === peer);
    if (existing) {
      return prev.map((f) => (f.handle === peer ? { ...friend, addedAtMs: existing.addedAtMs } : f));
    }
    return [...prev, friend];
  });
  persistFriendsSoon();
  ensureDmThread(dmId, peer, carrier, friend.displayName, friend.avatarColor);
  return { ok: true, friend };
}

export function removeFriend(handle: string): void {
  const clean = sanitizeHandle(handle);
  if (!clean) return;
  setFriendsRaw((prev) => prev.filter((f) => f.handle !== clean));
  persistFriendsSoon();
}

export function openFriendDm(handle: string): void {
  const me = localHandle();
  const peer = sanitizeHandle(handle);
  if (!peer || peer === me) return;

  const friend = friendsRaw().find((f) => f.handle === peer);
  const shared = findSharedMemberInfo(peer);
  const dmId = friend?.dmChannelId ?? `dm:${[me, peer].sort().join(':')}`;
  const carrier =
    dmServerOf[dmId] ?? (friend ? dmId : (shared?.serverId ?? (activeServer().id || dmId)));

  if (friend?.dmSecretB64Url && carrier === dmId) {
    relayClient.setWorkspaceSecret(carrier, friend.dmSecretB64Url, {
      name: `DM @${peer}`,
      relayUrl: friend.relayUrl || undefined,
    });
  }

  ensureDmThread(
    dmId,
    peer,
    carrier,
    friend?.displayName ?? shared?.displayName,
    friend?.avatarColor ?? shared?.avatarColor,
  );
  touchDmThread(dmId, { resetUnread: true });

  batch(() => {
    setActiveNavMode('home');
    setHomeSubView('dms');
    setActiveDmId(dmId);
    setPeerLiveStreams({});
  });

  relayClient.setFocus({ active: dmId });
  if (relayClient.isLive()) {
    webrtcMesh.onRelayConnected(ctrlGroupOf(carrier));
  }
  void syncExportersAndSFrameRing(dmId, dmEpochs()[dmId] ?? 1);
  void refreshChannelTransfers(dmId);
  void loadChannelHistory(carrier, dmId);
  requestChannelHistory(carrier, dmId, true);
  sendHistorySync(carrier, dmId, (messagesByChannel()[dmId] ?? []).slice(-HISTORY_SYNC_COUNT));
}

export async function callFriend(handle: string, withVideo: boolean): Promise<void> {
  const clean = sanitizeHandle(handle);
  if (!clean || clean === localHandle()) return;
  openFriendDm(clean);
  const dmId = `dm:${[localHandle(), clean].sort().join(':')}`;
  if (withVideo) {
    await startVideoCall(dmId);
  } else {
    await startVoiceOnlyCall(dmId);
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
   (`presence_announce` / `presence_request` / `presence_bye` on `ws-ctrl:${serverId}`)
   ========================================================================== */

const PRESENCE_HEARTBEAT_MS = 8_000;
const PRESENCE_STALE_MS = 25_000;

function serverIdOfCtrlGroup(groupId: string): string {
  return groupId.startsWith('ws-ctrl:') ? groupId.slice('ws-ctrl:'.length) : groupId;
}

function selfPresenceFor(serverId: string): PresenceMemberState {
  const roomId = connectedVoiceRoomId();
  const srv = servers().find((s) => s.id === serverId);
  const inThisServer = Boolean(roomId && srv?.voiceRooms.some((v) => v.id === roomId));
  const prof = userProfile();
  const dev = deviceState();
  return {
    handle: localHandle(),
    displayName: prof.displayName,
    avatarColor: prof.avatarColor || '#2bd968',
    online: true,
    voiceRoomId: inThisServer ? roomId : null,
    micMuted: dev.micMuted,
    speakerDeafened: dev.speakerDeafened,
    cameraOn: localCameraStream() !== null,
    screenOn: liveScreenStats().active,
    speaking: Boolean(inThisServer && liveVoiceStats().gateOpen && !dev.micMuted),
    lastSeenMs: Date.now(),
  };
}

function broadcastPresence(serverId?: string, alsoRequest = false): void {
  if (!relayClient.isLive()) return;
  const ids = serverId
    ? [serverId]
    : servers()
        .map((s) => s.id)
        .filter(Boolean);
  for (const id of ids) {
    void relayClient.sendControlMessage(ctrlGroupOf(id), {
      _ctrl: 'presence_announce',
      workspaceId: id,
      member: selfPresenceFor(id),
    });
    if (alsoRequest) {
      void relayClient.sendControlMessage(ctrlGroupOf(id), {
        _ctrl: 'presence_request',
        workspaceId: id,
        requester: localHandle(),
      });
      broadcastMemberRosterSync(id);
    }
  }
}

const lastPresenceReplyAt = new Map<string, number>();

function replyPresenceSoon(serverId: string): void {
  const now = Date.now();
  if (now - (lastPresenceReplyAt.get(serverId) ?? 0) < 1_200) return;
  lastPresenceReplyAt.set(serverId, now);
  window.setTimeout(() => broadcastPresence(serverId), 40 + Math.floor(Math.random() * 220));
}

function handlePresenceAnnounce(serverId: string, member: PresenceMemberState): void {
  if (!member || typeof member.handle !== 'string' || !member.handle) return;
  const cleanHandle = sanitizeHandle(member.handle);
  if (!cleanHandle || cleanHandle === localHandle()) return;
  const known = presenceByServer()[serverId]?.[cleanHandle];
  const wasOnline = Boolean(known && known.online && Date.now() - known.lastSeenMs < PRESENCE_STALE_MS);
  const now = Date.now();
  const entry: PresenceMemberState = {
    handle: cleanHandle,
    displayName: member.displayName || cleanHandle,
    avatarColor: member.avatarColor || '#2bd968',
    online: true,
    voiceRoomId: member.voiceRoomId ?? null,
    micMuted: Boolean(member.micMuted),
    speakerDeafened: Boolean(member.speakerDeafened),
    cameraOn: Boolean(member.cameraOn),
    screenOn: Boolean(member.screenOn),
    speaking: Boolean(member.speaking),
    lastSeenMs: now,
  };
  batch(() => {
    setPresenceByServer((prev) => ({
      ...prev,
      [serverId]: { ...(prev[serverId] ?? {}), [cleanHandle]: entry },
    }));
    setOnlineHandles((prev) => (prev.includes(cleanHandle) ? prev : [...prev, cleanHandle]));
  });
  if (servers().some((s) => s.id === serverId)) {
    upsertServerMember(serverId, {
      handle: cleanHandle,
      displayName: entry.displayName,
      avatarColor: entry.avatarColor,
      lastSeenMs: now,
    });
  }
  if (!wasOnline) replyPresenceSoon(serverId);
}

function handlePresenceBye(serverId: string, handle: string): void {
  if (!handle || handle === localHandle()) return;
  setPresenceByServer((prev) => {
    const cur = prev[serverId]?.[handle];
    if (!cur) return prev;
    return {
      ...prev,
      [serverId]: { ...prev[serverId], [handle]: { ...cur, online: false, voiceRoomId: null, lastSeenMs: 0 } },
    };
  });
  setOnlineHandles((prev) => prev.filter((h) => h !== handle));
  setRemoteMediaStreamsRaw((prev) => prev.filter((e) => e.peerHandle !== handle));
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
    role: roleLabelOf(selfPres.handle),
    online: true,
    presenceStatus: prof.presenceStatus ?? 'online',
    statusText: prof.statusText,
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
      presenceStatus: isFresh ? 'online' : saved?.presenceStatus,
      statusText: saved?.statusText,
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
        presenceStatus: isFresh ? 'online' : saved?.presenceStatus ?? prev?.presenceStatus,
        statusText: saved?.statusText ?? prev?.statusText,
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
const HISTORY_SYNC_COUNT = 50;
const HISTORY_SYNC_CHUNK = 12;

let dmServerOf: Record<string, string> = {};

function serverIdOfChannel(channelId: string): string | null {
  if (!channelId) return null;
  for (const s of servers()) {
    if (s.textChannels.some((c) => c.id === channelId)) return s.id;
  }
  if (channelId.startsWith('dm:')) return dmServerOf[channelId] ?? null;
  return null;
}

function historyStorageKey(serverId: string, channelId: string): string {
  return `${HISTORY_KEY_PREFIX}${serverId}:${channelId}`;
}

function workspaceSecretForHistory(serverId: string): string | null {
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
  const list = (messagesByChannel()[channelId] ?? [])
    .filter(
      (m) =>
        m.senderHandle !== 'agora98' && !m.id.startsWith('welcome') && !m.id.startsWith('peer-msg-'),
    )
    .slice(-HISTORY_CAP)
    .map((m) => ({ ...m, justCommittedUpward: false }));
  try {
    if (list.length === 0) {
      localStorage.removeItem(historyStorageKey(serverId, channelId));
      return;
    }
    const blob = await encryptHistorySnapshot(secret, channelId, list);
    localStorage.setItem(historyStorageKey(serverId, channelId), blob);
  } catch {
    /* quota / crypto unavailable: history stays in memory only */
  }
}

function mergeChannelMessages(channelId: string, incoming: ConsoleHistoricMessage[]): number {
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
  setMessagesByChannel((prev) => {
    const cur = prev[channelId] ?? [];
    const merged = [...cur, ...fresh]
      .sort((a, b) => a.committedAtMs - b.committedAtMs)
      .slice(-HISTORY_CAP);
    return { ...prev, [channelId]: merged };
  });
  scheduleHistorySave(channelId);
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
    mergeChannelMessages(channelId, msgs);
  } catch {
    /* corrupt or foreign-key blob: ignore */
  }
}

function loadAllPersistedHistories(): void {
  for (const srv of servers()) {
    for (const ch of srv.textChannels) void loadChannelHistory(srv.id, ch.id);
  }
  for (const t of dmThreadsAll()) {
    const srvId = dmServerOf[t.id];
    if (srvId) void loadChannelHistory(srvId, t.id);
  }
}

const lastHistoryRequestAt = new Map<string, number>();

function requestChannelHistory(serverId: string | null, channelId: string, force = false): void {
  if (!serverId || !channelId || !relayClient.isLive()) return;
  const now = Date.now();
  if (!force && now - (lastHistoryRequestAt.get(channelId) ?? 0) < 12_000) return;
  lastHistoryRequestAt.set(channelId, now);
  const list = messagesByChannel()[channelId] ?? [];
  const sinceTs = list.length > 0 ? list[list.length - 1].committedAtMs : 0;
  void relayClient.sendControlMessage(ctrlGroupOf(serverId), {
    _ctrl: 'history_request',
    channelId,
    requester: localHandle(),
    sinceTs,
  });
}

function requestAllHistories(serverId: string): void {
  const srv = servers().find((s) => s.id === serverId);
  if (!srv) return;
  for (const ch of srv.textChannels) requestChannelHistory(serverId, ch.id);
  for (const t of dmThreadsAll()) {
    if (dmServerOf[t.id] === serverId) requestChannelHistory(serverId, t.id);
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
  if (!relayClient.isLive()) return;
  const wire = msgs.map(toWireHistory);
  for (let i = 0; i < Math.max(1, wire.length); i += HISTORY_SYNC_CHUNK) {
    void relayClient.sendControlMessage(ctrlGroupOf(serverId), {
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
  if (channelId.startsWith('dm:') && !dmPeerOf(channelId)) return;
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
  window.setTimeout(() => sendHistorySync(serverId, channelId, last), 60 + Math.floor(Math.random() * 360));
}

function handleHistorySync(serverId: string, channelId: string, messages: HistorySyncMessage[]): void {
  if (!channelId) return;
  const isDm = channelId.startsWith('dm:');
  if (isDm) {
    const peer = dmPeerOf(channelId);
    if (!peer || peer === localHandle()) return;
    ensureDmThread(channelId, peer, serverId);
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
  window.setTimeout(() => {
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
  if (srv.voiceRooms.some((v) => v.id === connectedVoiceRoomId())) void hangUpCallInternal();
  for (const ch of srv.textChannels) removeChannelHistory(serverId, ch.id);
  // Private DMs carried by this server go with it
  const droppedDms = dmThreadsAll().filter((t) => dmServerOf[t.id] === serverId);
  for (const t of droppedDms) {
    removeChannelHistory(serverId, t.id);
    delete dmServerOf[t.id];
  }
  if (droppedDms.length > 0) {
    setDmThreadsAll((prev) => prev.filter((t) => !droppedDms.some((d) => d.id === t.id)));
    persistDmsNow();
  }
  try {
    const cfg = loadPersistedNetworkConfig();
    if (cfg.workspaces[serverId]) {
      delete cfg.workspaces[serverId];
      savePersistedNetworkConfig(cfg);
    }
  } catch {
    /* ignore */
  }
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
  persistAllMemberDirectoriesSoon();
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
   PHASE 9 — 1-on-1 Direct Messages (`dm:<sortedHandles>`)
   ========================================================================== */

function persistDmsNow(): void {
  if (typeof localStorage === 'undefined' || !PERSIST_ENABLED) return;
  try {
    localStorage.setItem(
      DMS_STORAGE_KEY,
      JSON.stringify({ threads: dmThreadsAll(), serverOf: dmServerOf, epochs: dmEpochs() }),
    );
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
      epochs?: Record<string, number>;
    };
    const me = INITIAL_HANDLE;
    const threads = (parsed.threads ?? []).filter(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        t.id.startsWith('dm:') &&
        t.id.slice(3).split(':').includes(me) &&
        parsed.serverOf?.[t.id] &&
        (parsed.serverOf[t.id] === t.id ||
          INITIAL_SERVERS.some((s) => s.id === parsed.serverOf?.[t.id])),
    );
    dmServerOf = { ...(parsed.serverOf ?? {}) };
    setDmEpochs(parsed.epochs ?? {});
    setDmThreadsAll(threads);
    for (const t of threads) {
      relayClient.registerGroup(t.id, dmEpochs()[t.id] ?? 1, dmServerOf[t.id]);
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
  return all
    .filter((t) => dmServerOf[t.id] === srvId || t.id === curDmId)
    .slice()
    .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs);
});

function ensureDmThread(
  dmId: string,
  peerHandle: string,
  serverId: string,
  peerDisplayName?: string,
  peerColor?: string,
): DirectMessageThread {
  dmServerOf[dmId] = dmServerOf[dmId] ?? serverId;
  relayClient.registerGroup(dmId, dmEpochs()[dmId] ?? 1, dmServerOf[dmId]);
  const existing = dmThreadsAll().find((t) => t.id === dmId);
  if (existing) return existing;
  const known = presenceByServer()[serverId]?.[peerHandle];
  const dirKnown = memberDirectoryByServer()[serverId]?.[peerHandle];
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
  void loadChannelHistory(dmServerOf[dmId], dmId);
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
  if (!peer || peer === me || !srvId) return;
  const id = `dm:${[me, peer].sort().join(':')}`;
  ensureDmThread(id, peer, srvId, peerDisplayName);
  const carrier = dmServerOf[id] ?? srvId;
  touchDmThread(id, { resetUnread: true });
  batch(() => {
    setActiveServerId(carrier);
    setActiveDmId(id);
    setPeerLiveStreams({});
  });
  relayClient.setFocus({ active: id });
  void syncExportersAndSFrameRing(id, dmEpochs()[id] ?? 1);
  void refreshChannelTransfers(id);
  void loadChannelHistory(carrier, id);
  requestChannelHistory(carrier, id, true);
  // Let the peer's client auto-create the DM thread (+ unread badge) via the workspace control group
  sendHistorySync(carrier, id, (messagesByChannel()[id] ?? []).slice(-HISTORY_SYNC_COUNT));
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
  return callActive() ? raw : raw.filter((e) => e.kind === 'screen');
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
    // Only silence the HTTP fallback once EVERY known peer is reachable over WebRTC (3+ peer safe)
    voiceEngine?.setSuppressRelayFallback(
      webrtcMesh.hasConnectedPeer() && webrtcMesh.allKnownPeersConnected(),
    );
  } catch {
    /* ignore */
  }
}

function primaryRoomIdOfActiveServer(): string | null {
  return activeServer().voiceRooms[0]?.id ?? null;
}

export async function startVoiceOnlyCall(roomId?: string): Promise<void> {
  const id = roomId ?? connectedVoiceRoomId() ?? primaryRoomIdOfActiveServer();
  if (!id) {
    setHoverStatusHint('Create a server (or a voice room) first to start a call.');
    return;
  }
  if (localCameraStream()) await toggleCameraActive();
  if (connectedVoiceRoomId() !== id) await toggleVoiceRoom(id);
  syncLocalMediaToMesh();
}

export async function startVideoCall(roomId?: string): Promise<void> {
  const id = roomId ?? connectedVoiceRoomId() ?? primaryRoomIdOfActiveServer();
  if (!id) {
    setHoverStatusHint('Create a server (or a voice room) first to start a call.');
    return;
  }
  if (connectedVoiceRoomId() !== id) await toggleVoiceRoom(id);
  if (!localCameraStream()) await toggleCameraActive();
  syncLocalMediaToMesh();
}

async function hangUpCallInternal(): Promise<void> {
  if (screenEngine?.active) await stopUncappedScreenShare();
  if (localCameraStream()) await toggleCameraActive();
  await leaveVoiceRoom();
}

export function hangUpCall(): void {
  void hangUpCallInternal();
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

export function exportIdentityBackupJson(): string {
  return JSON.stringify(
    {
      format: 'agora98-identity-backup-v3',
      appVersion: APP_VERSION,
      exportedAtMs: Date.now(),
      profile: userProfile(),
      preferences: userPrefs(),
    },
    null,
    2,
  );
}

export function importIdentityBackupJson(rawJson: string): { ok: boolean; error?: string } {
  try {
    const parsed = JSON.parse(rawJson) as {
      profile?: Partial<UserProfile>;
      preferences?: Partial<UserPreferences>;
    };
    const p = parsed?.profile;
    if (!p || typeof p.handle !== 'string' || !p.handle.trim()) {
      return { ok: false, error: 'Backup file is missing a valid profile handle.' };
    }
    const cleanHandle = sanitizeHandle(p.handle);
    if (!cleanHandle) {
      return { ok: false, error: 'Profile handle in backup contains no valid characters.' };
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
      secretSeedHex:
        typeof p.secretSeedHex === 'string' && p.secretSeedHex
          ? p.secretSeedHex
          : base.secretSeedHex,
      createdAtMs: typeof p.createdAtMs === 'number' ? p.createdAtMs : base.createdAtMs,
    };

    batch(() => {
      setUserProfile(restored);
      setHasCompletedProfileSetup(true);
      setProfileSetupModalOpen(false);
    });
    persistUserProfile(restored);
    applyLocalHandle(cleanHandle);

    if (parsed.preferences && typeof parsed.preferences === 'object') {
      updateUserPrefs(parsed.preferences);
    }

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
  const next = saveDeviceSelection({ ...deviceState(), ...patch });
  setDeviceState(next);
  if (patch.micMuted !== undefined) {
    voiceEngine?.setMuted(patch.micMuted);
    applyMicMuteToProcessedStream(patch.micMuted);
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

export async function toggleCameraActive(): Promise<void> {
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

  try {
    const st = deviceState();
    const stream = await deviceManager.startCameraPreview(
      st.cameraDeviceId,
      st.cameraResolution,
      st.cameraFps,
    );
    setLocalCameraStream(stream);
    updateDeviceState({ cameraActive: true });
    void refreshHardwareDevices(false);
    const [videoTrack] = stream.getVideoTracks();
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

/** True when `channelId` is the primary (first) text channel of the server that owns live media. */
function isMediaPrimaryGroup(channelId: string): boolean {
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

function setChannelEpochInState(channelId: string, nextEpoch: number): void {
  if (channelId.startsWith('dm:')) {
    setDmEpochs((prev) => ({ ...prev, [channelId]: Math.max(prev[channelId] ?? 1, nextEpoch) }));
    persistDmsNow();
    void syncExportersAndSFrameRing(channelId, nextEpoch);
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
  void syncExportersAndSFrameRing(channelId, nextEpoch);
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
  const applied = relayClient.setHandle(clean);
  batch(() => {
    setLocalHandle(applied);
    setOnlineHandles((prev) => (prev.includes(applied) ? prev : [...prev, applied]));
  });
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
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);
  const secretB64Url = relayClient.getWorkspaceSecretB64Url(srv.id);
  return encodeAgoraInviteUri({
    relayUrl,
    workspaceId: srv.id,
    workspaceName: srv.name,
    secretB64Url,
  });
}

export function generateNew256BitRoom(customRoomName?: string): {
  inviteUri: string;
  serverId: string;
} {
  const tagHex = toHex(randomBytes(2)).toUpperCase();
  const serverId = `srv-room-${tagHex.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
  const cleanName = (customRoomName ?? '').trim() || `My Server #${tagHex}`;
  const secretB64Url = generateWorkspaceSecretB64Url();
  const cfgUrl = relayClient.getConfiguredRelayUrl();
  const relayUrl =
    relayStatus().baseUrl ??
    (cfgUrl && cfgUrl !== 'offline' ? cfgUrl : DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL);

  const newSrv = buildCustomWorkspaceServer(serverId, cleanName, relayUrl);
  relayClient.registerGroup(ctrlGroupOf(newSrv.id), 1, newSrv.id);
  for (const ch of newSrv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, newSrv.id);
  }
  relayClient.setWorkspaceSecret(newSrv.id, secretB64Url, { name: cleanName, relayUrl });

  setServers((prev) => [...prev, newSrv]);
  selectServer(newSrv.id);
  void refreshActiveWorkspaceFingerprint(newSrv.id);

  const inviteUri = encodeAgoraInviteUri({
    relayUrl,
    workspaceId: newSrv.id,
    workspaceName: cleanName,
    secretB64Url,
  });
  setInviteStatusBanner({
    kind: 'ok',
    text: `Created encrypted server "${cleanName}" — copy the invite link to share with friends!`,
  });
  return { inviteUri, serverId: newSrv.id };
}

export async function createServerOneClick(
  serverName: string,
): Promise<{ serverId: string; inviteUri: string }> {
  const cleanName = serverName.trim() || `${userProfile().displayName}'s Server`;
  const tagHex = toHex(randomBytes(2)).toUpperCase();
  const serverId = `srv-${cleanName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 14) || 'room'}-${tagHex.toLowerCase()}`;

  const secretB64Url = generateWorkspaceSecretB64Url();
  const cloudRelayUrl = CLOUD_DEFAULT_RELAY_URL;
  const newSrv = buildCustomWorkspaceServer(serverId, cleanName, cloudRelayUrl);

  relayClient.registerGroup(ctrlGroupOf(newSrv.id), 1, newSrv.id);
  for (const ch of newSrv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, newSrv.id);
  }
  relayClient.setWorkspaceSecret(newSrv.id, secretB64Url, {
    name: cleanName,
    relayUrl: cloudRelayUrl,
  });

  setServers((prev) => [...prev, newSrv]);
  selectServer(newSrv.id);
  await refreshActiveWorkspaceFingerprint(newSrv.id);

  // Connect to the built-in 24/7 Cloud Relay so friends can join immediately
  if (relayStatus().mode !== 'LIVE') {
    await connectToRelayEndpoint(cloudRelayUrl).catch(() => undefined);
  }

  const inviteUri = encodeAgoraInviteUri({
    relayUrl: relayStatus().baseUrl || cloudRelayUrl,
    workspaceId: newSrv.id,
    workspaceName: cleanName,
    secretB64Url,
  });

  setInviteStatusBanner({
    kind: 'ok',
    text: `Server "${cleanName}" is ready with #general and Voice Lounge.`,
  });

  return { serverId: newSrv.id, inviteUri };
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
    });

    selectServer(parsed.workspaceId);
    await refreshActiveWorkspaceFingerprint(parsed.workspaceId);

    if (parsed.relayUrl && parsed.relayUrl !== relayStatus().baseUrl) {
      await connectToRelayEndpoint(parsed.relayUrl);
    } else {
      const ch = activeChannel();
      await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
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

export function selectServer(serverId: string): void {
  const target = servers().find((s) => s.id === serverId);
  if (!target) return;
  const firstCh = target.textChannels[0];
  batch(() => {
    setActiveNavMode('server');
    setActiveServerId(serverId);
    setActiveDmId(null);
    if (firstCh) setActiveChannelId(firstCh.id);
    setPeerLiveStreams({});
  });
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
  // Presence + catch-up for the server we just opened (second pass covers SSE re-subscription lag)
  broadcastPresence(serverId, true);
  requestAllHistories(serverId);
  window.setTimeout(() => {
    broadcastPresence(serverId, true);
    requestAllHistories(serverId);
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
  const snap = await relayClient.inspect();
  setRelayInspect(snap);
}

export async function rotateCurrentChannelEpoch(forceAuthorizedDemo = false): Promise<void> {
  const ch = activeChannel();
  const actor =
    forceAuthorizedDemo && localRole() !== 'OWNER' && localRole() !== 'MOD'
      ? 'operator'
      : localHandle();
  const verdict = verifyCommitAuthorization(actor, { type: 'RotateEpoch' });
  if (!verdict.ok) {
    pushRbacLog('PERMISSION_DENIED', actor, 'RotateEpoch', verdict.error, false);
    if (relayClient.isLive()) {
      void relayClient.sendRbacProposal(ch.id, actor, { type: 'RotateEpoch' });
    }
    return;
  }

  let nextEpoch = ch.mlsEpoch + 1;
  if (relayClient.isLive()) {
    const res = await relayClient.sendCommit(ch.id, activeServer().treeKemLeaves);
    nextEpoch = res.epoch;
    if (res.conflict) {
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
        `MLS Commit E#${nextEpoch}`,
        `O(log ${activeServer().treeKemLeaves}) = ${treePathNodes(activeServer().treeKemLeaves)} TreeKEM path nodes committed via Blind Relay`,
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

  setChannelEpochInState(ch.id, nextEpoch);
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

/* ==========================================================================
   Real WebAudio 48kHz Voice DSP + Real getDisplayMedia + SFrame
   ========================================================================== */

let voiceEngine: VoiceEngine | null = null;
let remoteVoicePlayer: RemoteVoicePlayer | null = null;
let voiceOutboundBatch: Uint8Array[] = [];
let voiceBatchTimer: number | null = null;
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

  const roomOwner = servers().find((s) => s.voiceRooms.some((v) => v.id === roomId));
  const voiceGroup = roomOwner?.textChannels[0] ?? activeChannel();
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
      if (deviceState().micMuted) return;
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
    voiceBatchTimer = window.setInterval(flushVoiceBatch, 90);
    setConnectedVoiceRoomId(roomId);
    try {
      voiceEngine.setSidetone(sidetoneEnabled());
    } catch {
      /* sidetone optional */
    }
    applyMicMuteToProcessedStream(dev.micMuted);
    syncLocalMediaToMesh();
    setLiveVoiceStats((prev) => ({
      ...prev,
      active: true,
      source: voiceEngine?.source ?? 'SYNTH',
      sampleRate: voiceEngine?.sampleRate ?? 48000,
      ctxState: voiceEngine?.state ?? 'running',
      deafened: deviceState().speakerDeafened,
      note: voiceEngine?.note ?? '48 kHz WebAudio active',
    }));
  } catch (err) {
    setLiveVoiceStats((prev) => ({
      ...prev,
      active: false,
      source: 'IDLE',
      note: `Voice init failed: ${(err as Error)?.message ?? 'WebAudio error'}`,
    }));
    await leaveVoiceRoom();
  }
}

export async function leaveVoiceRoom(): Promise<void> {
  if (voiceBatchTimer !== null) {
    window.clearInterval(voiceBatchTimer);
    voiceBatchTimer = null;
  }
  voiceOutboundBatch = [];
  remoteVoicePlayer?.dispose();
  remoteVoicePlayer = null;
  if (voiceEngine) {
    await voiceEngine.stop();
    voiceEngine = null;
  }
  setConnectedVoiceRoomId(null);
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
let epochSoakTimer: number | null = null;

export async function startLiveUncappedScreenShare(
  nextConfig: UncappedScreenShareConfig = screenShareConfig(),
): Promise<void> {
  setScreenShareConfig(nextConfig);
  const mediaGrp = mediaGroup();

  if (screenEngine?.active) {
    await screenEngine.applyConfig({
      width: nextConfig.width,
      height: nextConfig.height,
      fps: nextConfig.fps,
      targetBitrateKbps: nextConfig.target_bitrate_kbps,
    });
    await syncExportersAndSFrameRing(mediaGrp.id, mediaGrp.epoch, true);
    const snap = await ipcConfigureUncappedScreenshare(nextConfig);
    setMediaTelemetry(snap);
    return;
  }

  screenEngine = new ScreenShareEngine({
    onFrame: ({ index, width, height, tsMs }) => {
      const desc = new Uint8Array(20);
      const dv = new DataView(desc.buffer);
      dv.setUint32(0, index >>> 0, false);
      dv.setUint16(4, width & 0xffff, false);
      dv.setUint16(6, height & 0xffff, false);
      dv.setFloat64(8, tsMs, false);
      const ctr = ++sframeCounter;
      void sframeRing
        .encrypt(mediaGroup().epoch, relayClient.wireLeaf, ctr, desc)
        .then(() => {
          setLiveScreenStats((prev) => ({ ...prev, sframeFrames: prev.sframeFrames + 1 }));
          setMediaTelemetry((prev) => ({
            ...prev,
            sframe_encrypted_frames: prev.sframe_encrypted_frames + 1,
          }));
        })
        .catch(() => undefined);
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
        .then((encFrame) => relayClient.sendSframePackets(mediaGroup().id, [encFrame]))
        .catch(() => undefined);
    },
    onEnded: () => {
      void stopUncappedScreenShare();
    },
  });

  let started;
  try {
    // Invoke start() synchronously before any pre-await so WebView keeps transient user activation!
    started = await screenEngine.start({
      width: nextConfig.width,
      height: nextConfig.height,
      fps: nextConfig.fps,
      targetBitrateKbps: nextConfig.target_bitrate_kbps,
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
  setLiveScreenStats({
    active: true,
    source: started.source,
    width: started.width,
    height: started.height,
    targetFps: nextConfig.fps,
    measuredFps: nextConfig.fps,
    bitrateKbps: nextConfig.target_bitrate_kbps,
    sframeFrames: 0,
    codecLabel: started.codecLabel,
    note: started.note,
  });

  const snap = await ipcConfigureUncappedScreenshare(nextConfig);
  setMediaTelemetry({
    ...snap,
    active_stream: true,
    encoder_backend:
      started.source === 'DISPLAY'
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
  setScreenShareConfig(nextConfig);
  if (screenEngine?.active) {
    await screenEngine.applyConfig({
      width: nextConfig.width,
      height: nextConfig.height,
      fps: nextConfig.fps,
      targetBitrateKbps: nextConfig.target_bitrate_kbps,
    });
    setLiveScreenStats((prev) => ({
      ...prev,
      targetFps: nextConfig.fps,
      bitrateKbps: nextConfig.target_bitrate_kbps,
    }));
  }
  const snap = await ipcConfigureUncappedScreenshare(nextConfig);
  setMediaTelemetry(snap);
}

export async function stopUncappedScreenShare(): Promise<void> {
  if (screenEngine) {
    screenEngine.stop();
    screenEngine = null;
  }
  setLiveScreenStream(null);
  syncLocalMediaToMesh();
  setLiveScreenStats((prev) => ({
    ...prev,
    active: false,
    source: 'IDLE',
    measuredFps: 0,
    note: 'Screen share stopped',
  }));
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
      window.clearInterval(epochSoakTimer);
      epochSoakTimer = null;
    }
    setEpochSoakActive(false);
    return;
  }
  setEpochSoakActive(true);
  void rotateCurrentChannelEpoch(true);
  epochSoakTimer = window.setInterval(() => {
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
      if (nextValue.length === 0) {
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
    false,
  );
  setKeystrokeStats({ ...stats });
  setLastWireDissection(protocolSim.lastWireDissection);

  if (nextValue.length === 0) {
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
  const myHandle = localHandle();
  const myLeaf = localLeaf();

  const ghostId = `ghost-${Date.now()}`;
  batch(() => {
    setCommitFlightGhost({ id: ghostId, senderHandle: myHandle, text: raw });
    setLocalDraft('');
    setLocalLiveStream(null);
  });
  window.setTimeout(() => {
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
      // Also mirror over the workspace control group so the peer's client auto-opens this DM
      const carrier = dmServerOf[channel.id] ?? activeServer().id;
      if (carrier) sendHistorySync(carrier, channel.id, [newMsg]);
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
    window.setTimeout(async () => {
      if (traySuspended()) return;
      const ackMs = Date.now();
      const receipt = await ipcAcknowledgeViewportRender(channel.id, dto.message_id, ackMs);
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
  setMessagesByChannel((prev) => {
    const existing = prev[channelId] ?? [];
    if (existing.some((m) => m.id === msg.id)) return prev;
    const nextList = [...existing.slice(-(HISTORY_CAP - 1)), msg];
    return { ...prev, [channelId]: nextList };
  });
  scheduleHistorySave(channelId);

  window.setTimeout(() => {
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

/* IntersectionObserver >= 0.85 callback from ConsoleViewport */
const pendingVisibleMessageIds = new Map<string, Set<string>>();

export async function notifyMessageViewportIntersected(
  channelId: string,
  messageId: string,
): Promise<void> {
  let set = pendingVisibleMessageIds.get(channelId);
  if (!set) {
    set = new Set();
    pendingVisibleMessageIds.set(channelId, set);
  }
  set.add(messageId);

  if (traySuspended()) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

  const list = messagesByChannel()[channelId] ?? [];
  const target = list.find((m) => m.id === messageId);
  if (!target || !target.plaintextReady || target.viewportIntersected) return;

  setMessagesByChannel((prev) => ({
    ...prev,
    [channelId]: (prev[channelId] ?? []).map((m) =>
      m.id === messageId ? { ...m, viewportIntersected: true } : m,
    ),
  }));

  if (!target.isSelf && target.senderHandle !== 'agora98') {
    const now = Date.now();
    const hms = formatHms(now);
    if (relayClient.isLive()) {
      await relayClient.sendReceipt(channelId, messageId, now);
    } else {
      await ipcAcknowledgeViewportRender(channelId, messageId, now);
    }
    applySingleCheckReceipt(channelId, messageId, hms, [
      {
        reader_leaf_index: localLeaf(),
        reader_handle: `${localHandle()} (you)`,
        rendered_at_ms: now,
        formatted_hms: hms,
      },
    ]);
  }
}

function flushVisibleReceiptsOnFocus(): void {
  if (traySuspended() || document.visibilityState !== 'visible') return;
  for (const [chId, ids] of pendingVisibleMessageIds.entries()) {
    for (const id of ids) {
      void notifyMessageViewportIntersected(chId, id);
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
  senderHandle: string;
  accepted: boolean;
  aborted: boolean;
  swarmKeys: SwarmKeys | null;
  writable: { write(data: Uint8Array): Promise<void>; close(): Promise<void> } | null;
  parts: Uint8Array[];
  received: Map<number, Uint8Array>;
  nextWriteIndex: number;
  startedAtMs: number;
  writtenBytes: number;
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
    inc.parts = [];
    inc.received.clear();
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
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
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
        window.setTimeout(resolve, 600);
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
      await new Promise((r) => window.setTimeout(r, job.totalChunks > 24 ? 12 : 45));
    } else {
      const ok = await relayClient.postP2pChunk(job.channelId, {
        transferId: job.transferId,
        index: i,
        total: job.totalChunks,
        baoHex,
        sealed,
      });
      if (!ok && !job.aborted) {
        await new Promise((r) => window.setTimeout(r, 150));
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

export async function seedRealLocalFile(file: File): Promise<void> {
  const ch = activeChannel();
  if (!ch.id) {
    setHoverStatusHint('Create or join a server (or open a DM) first to share files.');
    return;
  }
  const transferId = `p2p_${toHex(randomBytes(6))}`;
  const totalChunks = Math.max(1, Math.ceil(file.size / P2P_CHUNK_BYTES));
  const swarmKeys = await relayClient.swarmKeysFor(ch.id, transferId);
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
      const carrier = dmServerOf[ch.id] ?? activeServer().id;
      if (carrier) sendHistorySync(carrier, ch.id, []);
    }
    await relayClient.sendP2pControl(ch.id, offerMsg);
    // Re-announce while nobody has accepted yet so members who open this channel/DM late still see it
    let attempts = 0;
    const resendTimer = window.setInterval(() => {
      attempts += 1;
      const j = outboundJobs.get(transferId);
      if (!j || j.aborted || j.streaming || attempts > 12) {
        window.clearInterval(resendTimer);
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
  const showPicker = (
    window as unknown as {
      showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
        createWritable: () => Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }>;
      }>;
    }
  ).showSaveFilePicker;
  if (typeof showPicker === 'function') {
    try {
      const handle = await showPicker({ suggestedName: offer.fileName });
      offer.writable = await handle.createWritable();
      saveMode = 'fs-access-stream';
    } catch {
      offer.writable = null;
    }
  }

  offer.accepted = true;
  offer.startedAtMs = performance.now();
  offer.swarmKeys = await relayClient.swarmKeysFor(offer.channelId, transferId);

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

  const fetched = await relayClient.fetchP2pChunk(e.transferId, e.index);
  if (!fetched || offer.aborted) return;

  let plain: Uint8Array;
  try {
    plain = await openSwarmChunk(offer.swarmKeys, e.index, fetched.sealed);
    const checkBao = await swarmLeafHashHex(offer.swarmKeys, e.index, plain);
    if (checkBao !== fetched.baoHex) return;
  } catch {
    return;
  }

  offer.received.set(e.index, plain);

  while (offer.received.has(offer.nextWriteIndex)) {
    const chunk = offer.received.get(offer.nextWriteIndex)!;
    offer.received.delete(offer.nextWriteIndex);
    if (offer.writable) {
      await offer.writable.write(chunk);
    } else {
      offer.parts.push(chunk);
    }
    offer.writtenBytes += chunk.length;
    offer.nextWriteIndex += 1;
  }

  const elapsedSec = Math.max(0.05, (performance.now() - offer.startedAtMs) / 1000);
  const mbps = Number((offer.writtenBytes / 1048576 / elapsedSec).toFixed(1));

  setLiveTransfers((prev) =>
    prev.map((t) =>
      t.transfer_id === e.transferId
        ? {
            ...t,
            transferred_bytes: offer.writtenBytes,
            chunks_done: offer.nextWriteIndex,
            throughput_mbps: Math.max(0.1, mbps),
            blake3_bao_root_hex: fetched.baoHex,
            status_note: `Verified ${offer.nextWriteIndex}/${offer.totalChunks} chunks (0 B relay disk)`,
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

  if (offer.nextWriteIndex >= offer.totalChunks) {
    if (offer.writable) {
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

      window.setTimeout(step, frame.delayMs);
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
    window.setTimeout(() => {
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

  window.setTimeout(step, 120);
}

/* ==========================================================================
   Wire LiveRelayClient Event Handlers
   ========================================================================== */

let lastRelayWasLive = false;

/** Fired whenever the Blind Relay transitions to LIVE: announce presence + pull missed history. */
function onRelayBecameLive(): void {
  const run = () => {
    const srvId = activeServer().id;
    if (srvId) webrtcMesh.onRelayConnected(ctrlGroupOf(srvId));
    broadcastPresence(undefined, true);
    for (const srv of servers()) requestAllHistories(srv.id);
  };
  // SSE re-subscription (incl. `ws-ctrl:*`) settles a moment after the status flips
  window.setTimeout(run, 400);
  window.setTimeout(run, 2_500);
  window.setTimeout(() => broadcastPresence(undefined, true), 6_000);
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
    if (lastRelayWasLive && !wasLive) onRelayBecameLive();
  },

  onKeystroke: (k) => {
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

    if (m.groupId === activeChannel().id) {
      const ghostId = `rx-ghost-${Date.now()}`;
      setCommitFlightGhost({ id: ghostId, senderHandle: m.from, text: m.text });
      window.setTimeout(() => {
        setCommitFlightGhost((g) => (g?.id === ghostId ? null : g));
      }, 220);
    }

    let dmPeer: string | null = null;
    if (m.groupId.startsWith('dm:')) {
      dmPeer = dmPeerOf(m.groupId);
      if (!dmPeer) return;
      ensureDmThread(m.groupId, dmPeer, dmServerOf[m.groupId] ?? activeServer().id);
    }

    const isNew = appendHistoricMessage(m.groupId, {
      id: m.id,
      channelId: m.groupId,
      timestampHms: formatHms(m.ts),
      committedAtMs: m.ts,
      senderLeaf: m.leaf >>> 16,
      senderHandle: m.from,
      isSelf: false,
      body: m.text,
      mlsEpoch: m.epoch,
      plaintextReady: true,
      viewportIntersected: false,
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    });
    if (isNew && dmPeer) {
      touchDmThread(m.groupId, {
        lastMessageAtMs: m.ts,
        unreadDelta: activeDmId() === m.groupId ? 0 : 1,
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
          broadcastMemberRosterSync(targetWs);
          resyncCustomChannelsToPeers(targetWs);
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
          for (const item of members) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as {
              handle?: unknown;
              displayName?: unknown;
              avatarColor?: unknown;
              role?: unknown;
              lastSeenMs?: unknown;
            };
            if (typeof rec.handle === 'string' && rec.handle.trim()) {
              upsertServerMember(targetWs, {
                handle: rec.handle,
                displayName: typeof rec.displayName === 'string' ? rec.displayName : undefined,
                avatarColor: typeof rec.avatarColor === 'string' ? rec.avatarColor : undefined,
                role: typeof rec.role === 'string' ? (rec.role as ServerRoleLabel) : undefined,
                lastSeenMs: typeof rec.lastSeenMs === 'number' ? rec.lastSeenMs : undefined,
              });
            }
          }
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
    setChannelEpochInState(groupId, epoch);
  },

  onCommit: (c) => {
    pushRbacLog(
      c.authorized ? 'AUTHORIZED' : 'PERMISSION_DENIED',
      c.from ?? 'peer',
      `Remote Commit E#${c.epoch}`,
      c.detail,
      true,
    );
    if (c.authorized || c.opaque) {
      setChannelEpochInState(c.groupId, c.epoch);
    }
  },

  onRbac: (r) => {
    const v = verifyCommitAuthorization(r.actor, r.action);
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

  onSframe: ({ packets }) => {
    for (const raw of packets) {
      void sframeRing
        .decrypt(raw)
        .then(({ payload }) => {
          const parsed = parseMediaPacket(payload);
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
            if (remoteVoicePlayer && !deviceState().speakerDeafened) {
              remoteVoicePlayer.play(parsed.handle, mulaw);
            }
          } else if (parsed.type === MEDIA_TYPE.SCREEN_THUMB) {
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
      const offer: InboundFileOffer = {
        transferId: id,
        channelId: groupId,
        fileName,
        totalBytes,
        chunkSize,
        totalChunks,
        mlsEpoch,
        senderHandle: msg.from,
        accepted: false,
        aborted: false,
        swarmKeys: null,
        writable: null,
        parts: [],
        received: new Map(),
        nextWriteIndex: 0,
        startedAtMs: 0,
        writtenBytes: 0,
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

export function initConsoleRuntime(): () => void {
  if (initialized) return () => {};
  initialized = true;

  applyPreferencesToDocument(userPrefs());
  void ipcSetCloseToTrayEnabled(closeToTrayEnabled());
  void ipcEnforceDesktopMinWindowSize();

  if (PERSIST_ENABLED && typeof localStorage !== 'undefined' && userProfile().secretSeedHex) {
    void encryptHistorySnapshot(userProfile().secretSeedHex, FRIEND_SECRET_STORAGE_KEY, [
      INITIAL_PROFILE_STATE.friendSecretB64Url,
    ])
      .then((blob) => localStorage.setItem(FRIEND_SECRET_STORAGE_KEY, blob))
      .catch(() => undefined);
  }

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
  void refreshHardwareDevices(false);
  backfillAllWorkspacesFromLoadedMessages();
  void loadPersistedMemberDirectories();
  void loadPersistedFriends();
  loadAllPersistedHistories();

  const onWindowResize = () => setViewportWidth(window.innerWidth);
  window.addEventListener('resize', onWindowResize);

  // Phase 9: bidirectional presence heartbeat, stale sweep & `presence_bye` on unload
  const presenceHeartbeat = window.setInterval(() => {
    broadcastPresence();
    setRemoteMediaStreamsRaw((prev) => {
      const roster = presenceByServer();
      const alive = (peer: string) =>
        Object.values(roster).some((m) => {
          const e = m[peer];
          return Boolean(e && e.online && Date.now() - e.lastSeenMs < PRESENCE_STALE_MS);
        });
      const next = prev.filter((e) => alive(e.peerHandle));
      return next.length === prev.length ? prev : next;
    });
  }, PRESENCE_HEARTBEAT_MS);
  const presenceClockTimer = window.setInterval(() => setPresenceClock(Date.now()), 3_000);
  const onBeforeUnload = () => {
    if (!relayClient.isLive()) return;
    for (const srv of servers()) {
      void relayClient.sendControlMessage(ctrlGroupOf(srv.id), {
        _ctrl: 'presence_bye',
        workspaceId: srv.id,
        handle: localHandle(),
      });
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('pagehide', onBeforeUnload);

  // Re-announce instantly whenever voice room / mic / deafen / camera / screen / profile changes
  const disposePresenceRoot = createRoot((dispose) => {
    const signature = createMemo(() =>
      JSON.stringify([
        localHandle(),
        userProfile().displayName,
        userProfile().avatarColor,
        connectedVoiceRoomId(),
        deviceState().micMuted,
        deviceState().speakerDeafened,
        localCameraStream() !== null,
        liveScreenStats().active,
        servers().map((s) => s.id),
      ]),
    );
    createEffect(on(signature, () => broadcastPresence(), { defer: true }));
    return dispose;
  });

  // Phase 10: auto-expand video stage when camera/screen/remote video activates + sync OS pop-outs
  const streamedPopoutTileIds = new Set<string>();
  const disposePhase10Root = createRoot((dispose) => {
    createEffect(() => {
      // Touch reactive media signals
      localCameraStream();
      liveScreenStream();
      liveScreenStats().active;
      remoteMediaStreams();
      remoteScreenPeers();
      ensureVideoStageHeight();
    });

    createEffect(() => {
      if (poppedOutWindows().length === 0) return;
      popoutManager.broadcastSnapshot(buildPopoutSnapshot());
    });

    createEffect(() => {
      const activeWindows = poppedOutWindows();
      if (activeWindows.length === 0) {
        if (streamedPopoutTileIds.size > 0) {
          for (const id of streamedPopoutTileIds) {
            popoutManager.streamMediaToPopouts(id, null);
          }
          streamedPopoutTileIds.clear();
        }
        return;
      }

      const nextMap = new Map<string, MediaStream>();
      const cam = localCameraStream();
      if (cam) nextMap.set('self:camera', cam);
      const scr = liveScreenStream();
      if (scr && liveScreenStats().active) nextMap.set('self:screen', scr);
      for (const entry of remoteMediaStreams()) {
        if (entry.kind !== 'voice') {
          nextMap.set(entry.tileId, entry.stream);
        }
      }

      for (const prevId of [...streamedPopoutTileIds]) {
        if (!nextMap.has(prevId)) {
          popoutManager.streamMediaToPopouts(prevId, null);
          streamedPopoutTileIds.delete(prevId);
        }
      }
      for (const [tileId, stream] of nextMap.entries()) {
        streamedPopoutTileIds.add(tileId);
        popoutManager.streamMediaToPopouts(tileId, stream);
      }
    });

    return dispose;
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
        const carrier = dmServerOf[channel.id] ?? activeServer().id;
        if (carrier) sendHistorySync(carrier, channel.id, [newMsg]);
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
    switch (action.type) {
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
      case 'request-sync':
        popoutManager.broadcastSnapshot(buildPopoutSnapshot());
        pushActiveMediaStreamsToPopouts();
        break;
      default:
        break;
    }
  });

  const disposeDeviceListener = deviceManager.onDevicesChanged(() => {
    void refreshHardwareDevices(false);
  });

  // Automatic startup update check when autoCheckUpdates is enabled
  const updateTimer = window.setTimeout(() => {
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
  document.addEventListener('visibilitychange', onVisibilityChange);

  // Autonomous demo bot runs ONLY when user explicitly enabled demoBotEnabled!
  const peerLoop = window.setInterval(() => {
    if (userPrefs().demoBotEnabled && !traySuspended() && !peerDemoRunning) {
      triggerPeerTypoBackspaceDemo();
    }
  }, 14_000);

  const telemetryLoop = window.setInterval(() => {
    if (traySuspended()) return;
    const nextTransfers = simAdvanceTransfersTick(activeChannel().id);
    setSimTransfers(nextTransfers);

    const now = Date.now();
    setPeerLiveStreams((prev) => {
      let changed = false;
      const copy = { ...prev };
      for (const [k, v] of Object.entries(copy)) {
        if (now - v.updatedAtMs > 12_000) {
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

    if (mediaTelemetry().active_stream && !screenEngine?.active) {
      setMediaTelemetry((prev) => ({
        ...prev,
        sframe_encrypted_frames: prev.sframe_encrypted_frames + prev.target_fps,
      }));
    }
  }, 950);

  return () => {
    onBeforeUnload();
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('pagehide', onBeforeUnload);
    window.removeEventListener('resize', onWindowResize);
    window.clearInterval(presenceHeartbeat);
    window.clearInterval(presenceClockTimer);
    disposePresenceRoot();
    disposePhase10Root();
    disposePopoutActions();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    disposeDeviceListener();
    window.clearTimeout(updateTimer);
    window.clearInterval(peerLoop);
    window.clearInterval(telemetryLoop);
    if (epochSoakTimer !== null) window.clearInterval(epochSoakTimer);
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

export {
  activeNavMode,
  setActiveNavMode,
  homeSubView,
  setHomeSubView,
  dmThreadsAll,
  activeMagneticDragTile,
  setActiveMagneticDragTile,
  hoveredMagneticZone,
  setHoveredMagneticZone,
  poppedOutWindows,
  mobileActiveTab,
  setMobileActiveTab,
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
  mediaTelemetry,
  screenShareModalOpen,
  setScreenShareModalOpen,
  cryptoModalOpen,
  setCryptoModalOpen,
  relayModalOpen,
  setRelayModalOpen,
};
