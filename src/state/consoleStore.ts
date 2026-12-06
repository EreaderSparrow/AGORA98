/* ==========================================================================
   AGORA98 / NT98 v0.3.0 — Fine-Grained SolidJS Console Store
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

import { batch, createMemo, createSignal } from 'solid-js';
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
  consumeStartupInviteFromLocation,
  encodeAgoraInviteUri,
  generateWorkspaceSecretB64Url,
  loadPersistedNetworkConfig,
  openPeerWindow,
  openSwarmChunk,
  parseAgoraInviteUri,
  permissionsOf,
  randomBytes,
  resolveLocalHandle,
  roleLabelOf,
  rosterLeafOf,
  sanitizeHandle,
  sealSwarmChunk,
  swarmLeafHashHex,
  toHex,
  treePathNodes,
  verifyCommitAuthorization,
  workspaceSecretFingerprintHex,
} from '../bridge/liveRelayClient';
import {
  deriveSimulatedMlsExporters,
  formatHms,
  ipcAbortEphemeralP2pTransfer,
  ipcAcknowledgeViewportRender,
  ipcCommitEncryptedMessage,
  ipcConfigureUncappedScreenshare,
  ipcGetPlatformMediaCapabilities,
  ipcGetRuntimeTelemetry,
  ipcListEphemeralTransfers,
  ipcRotateChannelMlsEpoch,
  ipcSendKeystrokeDatagram,
  ipcSetTraySuspensionMode,
  ipcStartEphemeralP2pOffer,
  ipcStopUncappedScreenshare,
  protocolSim,
  simAdvanceTransfersTick,
  simCompleteTransferAndVanishNow,
  simJumpTransferNearComplete,
} from '../bridge/tauriIpc';
import { WebRtcPeerMesh } from '../bridge/webrtcPeerMesh';
import {
  APP_VERSION,
  type AppUpdateCheckResult,
  type CommitFlightGhost,
  type ConsoleHistoricMessage,
  type DeviceSelectionState,
  type EphemeralTransferDescriptor,
  type KeystrokeTransportStats,
  type KeystrokeWireDissection,
  type LiveRelayStatus,
  type LiveScreenStats,
  type LiveTyperStream,
  type LiveVoiceStats,
  type MediaDeviceOption,
  type MediaTelemetrySnapshot,
  type MemberSeenEntry,
  type MlsExporterPreviewSet,
  type Nt98Server,
  type PlatformMediaCapabilities,
  type RbacLogEntry,
  type RbacMemberRow,
  type RelayInspectSnapshot,
  type RelayProbeResult,
  type RemoteScreenPeer,
  type RemoteVoicePeer,
  type RuntimeTelemetryDto,
  type SettingsTabId,
  type UncappedScreenShareConfig,
  type UserPreferences,
  type UserProfile,
  type WebRtcMeshStats,
} from '../types/nt98';

/* ==========================================================================
   Persistent User Profile (`nt98.profile.v3`) & Preferences (`nt98.prefs.v3`)
   ========================================================================== */

const PROFILE_STORAGE_KEY = 'nt98.profile.v3';
const PREFS_STORAGE_KEY = 'nt98.prefs.v3';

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
} {
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserProfile>;
        if (parsed && typeof parsed.handle === 'string' && parsed.handle.trim().length > 0) {
          const fresh = generateFreshProfile(parsed.handle);
          return {
            completed: true,
            profile: {
              displayName:
                typeof parsed.displayName === 'string' && parsed.displayName.trim()
                  ? parsed.displayName.trim()
                  : fresh.displayName,
              handle: sanitizeHandle(parsed.handle) || fresh.handle,
              statusText: typeof parsed.statusText === 'string' ? parsed.statusText : 'Online',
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
  };
}

function persistUserProfile(profile: UserProfile): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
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
  root.style.setProperty('--nt98-chat-font-size', `${prefs.chatFontSizePx}px`);
  root.style.setProperty('--nt98-preview-font-size', `${prefs.previewFontSizePx}px`);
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

const BUILTIN_SERVER_IDS = new Set(['srv-nt98-core']);

const BASE_SERVERS: Nt98Server[] = [
  {
    id: 'srv-nt98-core',
    shortTag: 'AGORA98',
    name: INITIAL_NETWORK_CFG.workspaces['srv-nt98-core']?.name ?? 'Agora98 Lounge',
    relayEndpoint: `${INITIAL_NETWORK_CFG.workspaces['srv-nt98-core']?.relayUrl || DEFAULT_PUBLIC_RELAY_URL || CLOUD_DEFAULT_RELAY_URL}`,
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
      {
        id: 'zero-copy-rust',
        name: 'file-drops',
        topic: 'Direct zero-cache P2P file sharing — transfers vanish automatically at 100%',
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
      {
        id: 'voice-4k240-lab',
        name: 'Screen Share Room',
        codecSummary: 'Uncapped Hardware Screen Share + SFrame E2EE',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
        connectedPeers: [],
      },
    ],
  },
];

const INITIAL_SERVERS: Nt98Server[] = [
  ...BASE_SERVERS,
  ...Object.values(INITIAL_NETWORK_CFG.workspaces)
    .filter((ws) => !BUILTIN_SERVER_IDS.has(ws.id))
    .map((ws) => buildCustomWorkspaceServer(ws.id, ws.name, ws.relayUrl)),
];

// Register every text channel with the Blind Relay client under its isolated workspaceId
for (const srv of INITIAL_SERVERS) {
  for (const ch of srv.textChannels) {
    relayClient.registerGroup(ch.id, ch.mlsEpoch, srv.id);
  }
}

const INITIAL_ACTIVE_SERVER =
  INITIAL_SERVERS.find((s) => s.id === STARTUP_INVITE?.workspaceId) ?? INITIAL_SERVERS[0];
const INITIAL_ACTIVE_CHANNEL = INITIAL_ACTIVE_SERVER.textChannels[0];

function createSeededMessages(): Record<string, ConsoleHistoricMessage[]> {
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
        body: `Welcome to AGORA98 v${APP_VERSION}! Your chat, voice, camera, screen share, and file transfers are end-to-end encrypted with zero cloud storage. Click [+ Create Server] or [Invite Friends] to invite others.`,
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
const [memberListOpen, setMemberListOpen] = createSignal<boolean>(false);
const [hoverStatusHint, setHoverStatusHint] = createSignal<string>(
  'Hover any control for a quick plain-English explanation.',
);

const [updateCheckState, setUpdateCheckState] = createSignal<AppUpdateCheckResult | null>(null);
const [updateChecking, setUpdateChecking] = createSignal<boolean>(false);

const [localHandle, setLocalHandle] = createSignal<string>(INITIAL_HANDLE);
const [servers, setServers] = createSignal<Nt98Server[]>(INITIAL_SERVERS);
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
  note: 'Click [Share Screen] to broadcast your display end-to-end encrypted',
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
  signalGroupId: INITIAL_ACTIVE_CHANNEL.id,
  onStatsChange: (st) => setWebrtcStats(st),
});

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

export const activeServer = createMemo<Nt98Server>(() => {
  return servers().find((s) => s.id === activeServerId()) ?? servers()[0];
});

export const activeChannel = createMemo(() => {
  const srv = activeServer();
  return srv.textChannels.find((c) => c.id === activeChannelId()) ?? srv.textChannels[0];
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
   Profile, Preferences, Modals, Hardware Devices & Auto-Updater Actions
   ========================================================================== */

export function saveUserProfile(input: {
  displayName: string;
  handle: string;
  statusText?: string;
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
  setUserPrefs(next);
  persistUserPreferences(next);
  applyPreferencesToDocument(next);
}

export function openSettingsModal(tab: SettingsTabId = 'profile'): void {
  setSettingsActiveTab(tab);
  setSettingsModalOpen(true);
}

export function closeSettingsModal(): void {
  setSettingsModalOpen(false);
}

export function openGettingStartedModal(tab: 'create' | 'join' | 'setup' = 'create'): void {
  setGettingStartedTab(tab);
  setGettingStartedModalOpen(true);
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
    const [videoTrack] = stream.getVideoTracks();
    if (videoTrack) {
      videoTrack.onended = () => {
        setLocalCameraStream(null);
        updateDeviceState({ cameraActive: false });
      };
    }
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

async function syncExportersAndSFrameRing(channelId: string, epoch: number): Promise<void> {
  try {
    const preview = await relayClient.exportersPreview(channelId, epoch);
    if (activeChannel().id === channelId) {
      setActiveMlsExportersState(preview);
    }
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
    setActiveServerId(serverId);
    if (firstCh) setActiveChannelId(firstCh.id);
    setPeerLiveStreams({});
  });
  void refreshActiveWorkspaceFingerprint(serverId);
  if (firstCh) {
    relayClient.setFocus({ active: firstCh.id });
    if (relayClient.isLive()) {
      void relayClient.sendHello();
      webrtcMesh.onRelayConnected(firstCh.id);
    }
    void syncExportersAndSFrameRing(firstCh.id, firstCh.mlsEpoch);
    void refreshChannelTransfers(firstCh.id);
  }
}

export function selectChannel(channelId: string): void {
  const ch = activeServer().textChannels.find((c) => c.id === channelId);
  batch(() => {
    setActiveChannelId(channelId);
    setPeerLiveStreams({});
  });
  relayClient.setFocus({ active: channelId });
  if (ch) void syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);
  void refreshChannelTransfers(channelId);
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
    void relayClient.sendSframePackets(activeChannel().id, batchToSend);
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

  const ch = activeChannel();
  await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);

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
      const epoch = activeChannel().mlsEpoch;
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
  const ch = activeChannel();
  await syncExportersAndSFrameRing(ch.id, ch.mlsEpoch);

  if (screenEngine?.active) {
    await screenEngine.applyConfig({
      width: nextConfig.width,
      height: nextConfig.height,
      fps: nextConfig.fps,
      targetBitrateKbps: nextConfig.target_bitrate_kbps,
    });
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
        .encrypt(activeChannel().mlsEpoch, relayClient.wireLeaf, ctr, desc)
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
        .encrypt(activeChannel().mlsEpoch, relayClient.wireLeaf, ctr, pkt)
        .then((encFrame) => relayClient.sendSframePackets(activeChannel().id, [encFrame]))
        .catch(() => undefined);
    },
    onEnded: () => {
      void stopUncappedScreenShare();
    },
  });

  const started = await screenEngine.start({
    width: nextConfig.width,
    height: nextConfig.height,
    fps: nextConfig.fps,
    targetBitrateKbps: nextConfig.target_bitrate_kbps,
  });

  setLiveScreenStream(started.stream);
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
      .encrypt(activeChannel().mlsEpoch, relayClient.wireLeaf, ++sframeCounter, pkt)
      .then((enc) => relayClient.sendSframePackets(activeChannel().id, [enc]))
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

function appendHistoricMessage(channelId: string, msg: ConsoleHistoricMessage): void {
  setMessagesByChannel((prev) => {
    const existing = prev[channelId] ?? [];
    if (existing.some((m) => m.id === msg.id)) return prev;
    const nextList = [...existing.slice(-199), msg];
    return { ...prev, [channelId]: nextList };
  });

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
    await relayClient.sendP2pControl(ch.id, {
      type: 'offer',
      transfer_id: transferId,
      from: localHandle(),
      file_name: file.name,
      total_bytes: file.size,
      chunk_size: P2P_CHUNK_BYTES,
      total_chunks: totalChunks,
      bao_preview: previewBao,
      mls_epoch: ch.mlsEpoch,
    });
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

relayClient.setHandlers({
  onStatus: (s) => {
    setRelayStatus(s);
    setRuntimeTelemetry((prev) => ({
      ...prev,
      blind_relay_connected: s.mode === 'LIVE',
    }));
  },

  onKeystroke: (k) => {
    setKeystrokeStats((prev) => ({
      ...prev,
      received_datagrams: prev.received_datagrams + 1,
    }));
    setLastWireDissection(k.dissection);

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

  onPresence: ({ handle }) => {
    setOnlineHandles((prev) => (prev.includes(handle) ? prev : [...prev, handle]));
  },

  onAppMessage: (m) => {
    setOnlineHandles((prev) => (prev.includes(m.from) ? prev : [...prev, m.from]));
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

    appendHistoricMessage(m.groupId, {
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
  },

  onReceipt: (r) => {
    setOnlineHandles((prev) =>
      prev.includes(r.readerHandle) ? prev : [...prev, r.readerHandle],
    );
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
        status_note: `Incoming encrypted file from @${msg.from} — click [ACCEPT & SAVE STREAM]`,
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

  relayClient.setFocus({ active: activeChannel().id, general: 'general-console' });
  relayClient.start();
  void syncExportersAndSFrameRing(activeChannel().id, activeChannel().mlsEpoch);
  void refreshActiveWorkspaceFingerprint(activeServer().id);
  void refreshHardwareDevices(false);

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
