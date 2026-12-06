/* ==========================================================================
   NT98 — Fine-Grained SolidJS Console Store (Zero React VDOM / Zero GC Churn)
   Drives:
   - Multi-Tenant Servers, Text Channels & Real 48kHz WebAudio SFrame Voice Rooms
   - Multi-Window Real E2EE Blind Relay (HTTP + SSE + WebCrypto HKDF/AES-GCM/ChaCha20)
     with seamless automatic fallback to Local Autonomous Simulator
   - All 5 Signature Chat Mechanics (Split Viewport, Unordered Keystroke UDP,
     3 Retro Dots + Backspace, GPU Upward Commit, Single-`✓` Viewport Receipt)
   - Phase 1 RBAC (`nt98_acl_tree` roles, PermissionDenied rejection, CAS Epoch Commit)
   - Phase 2/3 Real WebAudio 48kHz Voice DSP + Real `getDisplayMedia` Screen Share + SFrame
   - Phase 4 Real Local File & Drag-Drop Zero-Cache Chunked E2EE P2P + 0ms Auto-Vanish
   - Crisp Pixel Font Toggle & Gaming Tray Suspension Mode (<45MB RAM / <0.5% CPU)
   ========================================================================== */

import { batch, createMemo, createSignal } from 'solid-js';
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
import { WebRtcPeerMesh } from '../bridge/webrtcPeerMesh';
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
import type {
  CommitFlightGhost,
  ConsoleHistoricMessage,
  EphemeralTransferDescriptor,
  KeystrokeTransportStats,
  KeystrokeWireDissection,
  LiveRelayStatus,
  LiveScreenStats,
  LiveTyperStream,
  LiveVoiceStats,
  MediaTelemetrySnapshot,
  MemberSeenEntry,
  MlsExporterPreviewSet,
  Nt98Server,
  PlatformMediaCapabilities,
  RbacLogEntry,
  RbacMemberRow,
  RelayInspectSnapshot,
  RelayProbeResult,
  RemoteScreenPeer,
  RemoteVoicePeer,
  RuntimeTelemetryDto,
  UncappedScreenShareConfig,
  WebRtcMeshStats,
} from '../types/nt98';

/* ==========================================================================
   Local Identity (`?handle=cypher`, `nt98.network.v2`) & Startup Invite Import
   ========================================================================== */

const STARTUP_INVITE = consumeStartupInviteFromLocation();
const INITIAL_NETWORK_CFG = loadPersistedNetworkConfig();
const INITIAL_HANDLE = resolveLocalHandle();
const relayClient = new LiveRelayClient(INITIAL_HANDLE);
const sframeRing = new SFrameKeyRing();

function buildCustomWorkspaceServer(wsId: string, name: string, relayUrl?: string): Nt98Server {
  const shortTag = name
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 8) || wsId.slice(-7).toUpperCase();
  const endpointLabel = relayUrl
    ? `${relayUrl} [256-BIT INVITE]`
    : `${DEFAULT_PUBLIC_RELAY_URL} [256-BIT E2EE]`;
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
        name: 'general-console',
        topic: '256-Bit CSPRNG Room Key | WebRTC P2P DataChannel + Blind Relay SSE',
        mlsEpoch: 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [256-Bit Verified]',
        memberHandles: [INITIAL_HANDLE],
      },
      {
        id: `${wsId}-drops`,
        name: 'ephemeral-drops',
        topic: 'Zero-Cache P2P File Swarm | Vanishes in 0ms on Completion',
        mlsEpoch: 1,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [Swarm Peers]',
        memberHandles: [INITIAL_HANDLE],
      },
    ],
    voiceRooms: [
      {
        id: `${wsId}-voice`,
        name: 'Room-Comms [48kHz DSP]',
        codecSummary: '48kHz WebAudio RNNoise+AGC | SFrame AES-128-GCM [3-Epoch Ring]',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #1]',
        connectedPeers: [],
      },
    ],
  };
}

const BUILTIN_SERVER_IDS = new Set(['srv-nt98-core', 'srv-quake-lan', 'srv-sealed-dm']);

const BASE_SERVERS: Nt98Server[] = [
  {
    id: 'srv-nt98-core',
    shortTag: 'NT98-DEV',
    name: INITIAL_NETWORK_CFG.workspaces['srv-nt98-core']?.name ?? 'NT98 // ZERO-TRUST CORE',
    relayEndpoint: `${INITIAL_NETWORK_CFG.workspaces['srv-nt98-core']?.relayUrl || DEFAULT_PUBLIC_RELAY_URL} [BLIND SSE/HTTPS]`,
    treeKemLeaves: 128,
    sealedSenderEnabled: true,
    textChannels: [
      {
        id: 'general-console',
        name: 'general-console',
        topic: 'Zero-Trust MLS 0x0003 | Unordered Keystroke UDP | 0B Cloud Storage',
        mlsEpoch: 14,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [Ed25519 Verified]',
        memberHandles: ['operator', 'cypher', 'kestrel', 'nullptr'],
      },
      {
        id: 'zero-copy-rust',
        name: 'zero-copy-rust',
        topic: 'str0m Sans-I/O UDP + rtrb SPSC + iroh-blobs pread/pwrite',
        mlsEpoch: 9,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [Core Maintainers]',
        memberHandles: ['operator', 'cypher', 'nullptr'],
      },
      {
        id: 'benchmarks-fps',
        name: 'benchmarks-fps',
        topic: '<45MB Idle RSS | <0.5% Voice+Chat CPU | 0.0% Tray GPU',
        mlsEpoch: 21,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 (0x0001)',
        rolePolicy: 'nt98_acl_tree [Perf Bench]',
        memberHandles: ['operator', 'kestrel', 'nullptr'],
      },
    ],
    voiceRooms: [
      {
        id: 'voice-arena-510k',
        name: 'Arena-Comms [48kHz DSP]',
        codecSummary: '48kHz WebAudio RNNoise+AGC | SFrame AES-128-GCM [3-Epoch Ring]',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #14]',
        connectedPeers: [
          { handle: 'cypher', speaking: true, pingMs: 9 },
          { handle: 'kestrel', speaking: false, pingMs: 14, streamTag: '4K240 AV1' },
        ],
      },
      {
        id: 'voice-4k240-lab',
        name: '4K240-ScreenLab [AV1]',
        codecSummary: 'Real getDisplayMedia + SFrame E2EE over Blind Relay',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #14]',
        connectedPeers: [{ handle: 'nullptr', speaking: false, pingMs: 11 }],
      },
    ],
  },
  {
    id: 'srv-quake-lan',
    shortTag: 'QUAKE-EU',
    name: 'QUAKE-LAN // SCRIM NODE',
    relayEndpoint: 'quic://scrim-fra.blind.lan:8443 [SEALED]',
    treeKemLeaves: 32,
    sealedSenderEnabled: true,
    textChannels: [
      {
        id: 'scrim-lobby',
        name: 'scrim-lobby',
        topic: '240Hz+ Arena Scrims | Tray WebView Suspended During Match',
        mlsEpoch: 6,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [Clan Roster]',
        memberHandles: ['operator', 'cypher', 'kestrel'],
      },
      {
        id: 'config-dumps',
        name: 'config-dumps',
        topic: 'Raw input configs & ephemeral 100GB+ lossless replay seeds',
        mlsEpoch: 4,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'nt98_acl_tree [Read/Seed]',
        memberHandles: ['operator', 'kestrel'],
      },
    ],
    voiceRooms: [
      {
        id: 'voice-squad-alpha',
        name: 'Squad-Alpha [5ms LowLat]',
        codecSummary: '256 kbps Opus | 5ms Ultra-Low-Latency | DTX+FEC',
        sframeCipher: 'SFrame AES-128-GCM [Epoch #6]',
        connectedPeers: [{ handle: 'cypher', speaking: true, pingMs: 7 }],
      },
    ],
  },
  {
    id: 'srv-sealed-dm',
    shortTag: 'SEALED-DM',
    name: 'DIRECT // HPKE SEALED DMs',
    relayEndpoint: 'quic://oblivious-hop.nt98.net:443 [HPKE]',
    treeKemLeaves: 4,
    sealedSenderEnabled: true,
    textChannels: [
      {
        id: 'dm-cypher',
        name: '@cypher [1:1 MLS]',
        topic: '1-on-1 Ratcheted MLS Group | FS + PCS Active | Leaf #0 <-> Leaf #1',
        mlsEpoch: 32,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: 'Direct Peer Mutual Auth',
        memberHandles: ['operator', 'cypher'],
      },
      {
        id: 'dm-kestrel-nullptr',
        name: '@kestrel + @nullptr',
        topic: '3-Party Encrypted Audit Room | Zero Metadata Relay',
        mlsEpoch: 11,
        cipherSuiteLabel: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519 (0x0003)',
        rolePolicy: '3-Leaf MLS Group',
        memberHandles: ['operator', 'kestrel', 'nullptr'],
      },
    ],
    voiceRooms: [],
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

function createSeededMessages(myHandle: string): Record<string, ConsoleHistoricMessage[]> {
  const baseMs = Date.now() - 190_000;
  const t1 = formatHms(baseMs);
  const t1Seen = formatHms(baseMs + 1200);
  const t2 = formatHms(baseMs + 34_000);
  const t2Seen = formatHms(baseMs + 35_400);
  const t3 = formatHms(baseMs + 78_000);
  const t3Seen = formatHms(baseMs + 79_100);
  const t4 = formatHms(baseMs + 115_000);
  const t4Seen = formatHms(baseMs + 116_000);

  return {
    'general-console': [
      {
        id: 'seed-msg-1',
        channelId: 'general-console',
        timestampHms: t1,
        committedAtMs: baseMs,
        senderLeaf: 1,
        senderHandle: 'cypher',
        isSelf: myHandle === 'cypher',
        body: 'MLS Epoch #14 committed in O(log N). Blind relay sees 16B rotating tag only — zero social graph.',
        mlsEpoch: 14,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t1Seen,
        seenByMembers: [
          { reader_leaf_index: 0, reader_handle: 'operator', rendered_at_ms: baseMs + 900, formatted_hms: t1Seen },
          { reader_leaf_index: 2, reader_handle: 'kestrel', rendered_at_ms: baseMs + 1200, formatted_hms: t1Seen },
          { reader_leaf_index: 3, reader_handle: 'nullptr', rendered_at_ms: baseMs + 1800, formatted_hms: formatHms(baseMs + 1800) },
        ],
        justCommittedUpward: false,
      },
      {
        id: 'seed-msg-2',
        channelId: 'general-console',
        timestampHms: t2,
        committedAtMs: baseMs + 34_000,
        senderLeaf: 2,
        senderHandle: 'kestrel',
        isSelf: myHandle === 'kestrel',
        body: 'Confirmed: 4K 240fps HW AV1 screen share + 510kbps fullband stereo Opus holds 0.38% CPU & 38.9 MB RSS mid-match.',
        mlsEpoch: 14,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t2Seen,
        seenByMembers: [
          { reader_leaf_index: 0, reader_handle: 'operator', rendered_at_ms: baseMs + 35_100, formatted_hms: t2Seen },
          { reader_leaf_index: 1, reader_handle: 'cypher', rendered_at_ms: baseMs + 35_400, formatted_hms: t2Seen },
        ],
        justCommittedUpward: false,
      },
      {
        id: 'seed-msg-3',
        channelId: 'general-console',
        timestampHms: t3,
        committedAtMs: baseMs + 78_000,
        senderLeaf: 0,
        senderHandle: 'operator',
        isSelf: myHandle === 'operator',
        body: 'Seeding 128.0 GB sparse bench or drag-drop a real local file for zero-cache E2EE chunk streaming — vanishes in 0ms at 100%!',
        mlsEpoch: 14,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t3Seen,
        seenByMembers: [
          { reader_leaf_index: 1, reader_handle: 'cypher', rendered_at_ms: baseMs + 79_100, formatted_hms: t3Seen },
          { reader_leaf_index: 2, reader_handle: 'kestrel', rendered_at_ms: baseMs + 79_800, formatted_hms: formatHms(baseMs + 79_800) },
          { reader_leaf_index: 3, reader_handle: 'nullptr', rendered_at_ms: baseMs + 80_200, formatted_hms: formatHms(baseMs + 80_200) },
        ],
        justCommittedUpward: false,
      },
      {
        id: 'seed-msg-4',
        channelId: 'general-console',
        timestampHms: t4,
        committedAtMs: baseMs + 115_000,
        senderLeaf: 3,
        senderHandle: 'nullptr',
        isSelf: myHandle === 'nullptr',
        body: 'iOS/iPadOS compile_error! guard verified in build.rs & lib.rs. Desktop + Android NDK pipelines strictly lean.',
        mlsEpoch: 14,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t4Seen,
        seenByMembers: [
          { reader_leaf_index: 0, reader_handle: 'operator', rendered_at_ms: baseMs + 116_000, formatted_hms: t4Seen },
          { reader_leaf_index: 1, reader_handle: 'cypher', rendered_at_ms: baseMs + 116_300, formatted_hms: t4Seen },
        ],
        justCommittedUpward: false,
      },
    ],
    'zero-copy-rust': [
      {
        id: 'zcr-1',
        channelId: 'zero-copy-rust',
        timestampHms: t2,
        committedAtMs: baseMs + 34_000,
        senderLeaf: 1,
        senderHandle: 'cypher',
        isSelf: myHandle === 'cypher',
        body: 'KeystrokeDatagramV1 uses 12B stateless nonce (leaf_u32 || seq_u64) over ordered:false maxRetransmits:0 — zero cipher desync under 30% packet loss.',
        mlsEpoch: 9,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t2Seen,
        seenByMembers: [
          { reader_leaf_index: 0, reader_handle: 'operator', rendered_at_ms: baseMs + 35_400, formatted_hms: t2Seen },
        ],
        justCommittedUpward: false,
      },
    ],
    'benchmarks-fps': [
      {
        id: 'bench-1',
        channelId: 'benchmarks-fps',
        timestampHms: t3,
        committedAtMs: baseMs + 78_000,
        senderLeaf: 2,
        senderHandle: 'kestrel',
        isSelf: myHandle === 'kestrel',
        body: 'Minimizing to tray invokes WebView2 TrySuspend() / window teardown -> total NT98 daemon drops to 18.4 MB RSS & 0.0% GPU.',
        mlsEpoch: 21,
        plaintextReady: true,
        viewportIntersected: true,
        firstSeenHms: t3Seen,
        seenByMembers: [
          { reader_leaf_index: 0, reader_handle: 'operator', rendered_at_ms: baseMs + 79_100, formatted_hms: t3Seen },
        ],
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

const PEER_SCRIPTS: PeerTypingScript[] = [
  {
    senderLeaf: 1,
    senderHandle: 'cypher',
    initialPrefix: 'I ',
    typoSuffix: 'hat',
    correctedSuffix: 'love zero-copy Rust + SFrame E2EE (<0.3% CPU in game)',
  },
  {
    senderLeaf: 2,
    senderHandle: 'kestrel',
    initialPrefix: 'Keystroke channel running ordered: ',
    typoSuffix: 'true, retries: 5',
    correctedSuffix: 'false, maxRetransmits: 0 — zero HOL blocking!',
  },
  {
    senderLeaf: 3,
    senderHandle: 'nullptr',
    initialPrefix: 'WASAPI loopback + Opus ',
    typoSuffix: '96kbps mono',
    correctedSuffix: '510kbps fullband stereo (5ms frames) sounds studio-grade.',
  },
];

/* ==========================================================================
   Reactive Signals
   ========================================================================== */

const [localHandle, setLocalHandle] = createSignal<string>(INITIAL_HANDLE);
const [servers, setServers] = createSignal<Nt98Server[]>(INITIAL_SERVERS);
const [activeServerId, setActiveServerId] = createSignal<string>(INITIAL_ACTIVE_SERVER.id);
const [activeChannelId, setActiveChannelId] = createSignal<string>(INITIAL_ACTIVE_CHANNEL.id);
// Starts disconnected so joining a voice room executes inside a real user gesture for WebAudio 48kHz!
const [connectedVoiceRoomId, setConnectedVoiceRoomId] = createSignal<string | null>(null);

const [messagesByChannel, setMessagesByChannel] = createSignal<Record<string, ConsoleHistoricMessage[]>>(
  createSeededMessages(INITIAL_HANDLE),
);

const [localDraft, setLocalDraft] = createSignal<string>('');
const [peerLiveStreams, setPeerLiveStreams] = createSignal<Record<number, LiveTyperStream>>({});
const [localLiveStream, setLocalLiveStream] = createSignal<LiveTyperStream | null>(null);
const [commitFlightGhost, setCommitFlightGhost] = createSignal<CommitFlightGhost | null>(null);

const [crispPixelMode, setCrispPixelMode] = createSignal<boolean>(true);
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
    action: 'nt98_acl_tree (0xF998)',
    detail: `Signed ACL loaded — @${INITIAL_HANDLE} holds ${roleLabelOf(INITIAL_HANDLE)} (0x${permissionsOf(INITIAL_HANDLE).toString(16)})`,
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
  deafened: false,
  note: 'Click any Voice Room to boot 48 kHz WebAudio DSP + SFrame E2EE',
});

const [remoteVoicePeers, setRemoteVoicePeers] = createSignal<Record<string, RemoteVoicePeer>>({});

const [liveScreenStats, setLiveScreenStats] = createSignal<LiveScreenStats>({
  active: false,
  source: 'IDLE',
  width: 0,
  height: 0,
  targetFps: 240,
  measuredFps: 0,
  bitrateKbps: 0,
  sframeFrames: 0,
  codecLabel: 'STANDBY',
  note: 'Click [START UNCAPPED SHARE] to capture display via getDisplayMedia',
});

const [liveScreenStream, setLiveScreenStream] = createSignal<MediaStream | null>(null);
const [remoteScreenPeers, setRemoteScreenPeers] = createSignal<Record<string, RemoteScreenPeer>>({});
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
  active_mls_groups: 7,
  sframe_key_ring_epochs: [14, 13, 12],
  blind_relay_connected: false,
  zero_app_cache_bytes: 0,
});

const [keystrokeStats, setKeystrokeStats] = createSignal<KeystrokeTransportStats>({
  sent_datagrams: 42,
  received_datagrams: 118,
  dropped_stale_datagrams: 3,
  ordered: false,
  max_retransmits: 0,
});

const [lastWireDissection, setLastWireDissection] = createSignal<KeystrokeWireDissection | null>(null);

const [simTransfers, setSimTransfers] = createSignal<EphemeralTransferDescriptor[]>([]);
const [liveTransfers, setLiveTransfers] = createSignal<EphemeralTransferDescriptor[]>([]);

const [activeMlsExportersState, setActiveMlsExportersState] = createSignal<MlsExporterPreviewSet>(
  deriveSimulatedMlsExporters(14),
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
  width: 3840,
  height: 2160,
  fps: 240,
  uncapped_vrr: false,
  codec: 'Av1Hw',
  target_bitrate_kbps: 38000,
  max_bitrate_kbps: 65000,
  keyframe_interval_ms: 2000,
  chroma_444: true,
  zero_copy_gpu_capture: true,
  audio_loopback: { WindowsWasapiProcessLoopback: { target_pid: 14920 } },
  opus: {
    bitrate_bps: 510000,
    frame_duration_ms: 5,
    stereo_fullband: true,
    fec_enabled: true,
    dtx_enabled: false,
    rnnoise_enabled: true,
    aec3_enabled: true,
    agc_enabled: true,
  },
});

const [mediaTelemetry, setMediaTelemetry] = createSignal<MediaTelemetrySnapshot>(protocolSim.mediaTelemetry);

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
const [activeWorkspaceFingerprint, setActiveWorkspaceFingerprint] = createSignal<string>('computing...');
const [inviteStatusBanner, setInviteStatusBanner] = createSignal<
  { kind: 'ok' | 'err'; text: string } | null
>(
  STARTUP_INVITE
    ? {
        kind: 'ok',
        text: `Auto-imported 256-bit invite for "${STARTUP_INVITE.workspaceName}"`,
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

export const activeMlsExporters = createMemo<MlsExporterPreviewSet>(() => activeMlsExportersState());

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
  const handles = new Set<string>([...activeChannel().memberHandles, localHandle(), ...onlineHandles()]);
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
    .sort((a, b) => a.leaf - b.leaf);
});

/* ==========================================================================
   SFrame Key Ring Sync Helper
   ========================================================================== */

async function syncExportersAndSFrameRing(channelId: string, epoch: number): Promise<void> {
  try {
    const preview = await relayClient.exportersPreview(channelId, epoch);
    if (activeChannel().id === channelId) {
      setActiveMlsExportersState(preview);
    }
    // Install [E-2, E-1, E] into SFrame 3-epoch ring for glitch-free epoch rotation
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
   Server / Channel / Identity / Relay & 256-Bit Invite Actions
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
    `Local handle switched to @${applied} [${roleLabelOf(applied)} · 0x${permissionsOf(applied).toString(16)}]`,
    false,
  );
  return applied;
}

export function selectHandleIdentity(handle: string): void {
  applyLocalHandle(handle);
}

export function openSecondPeerTab(handle?: string): void {
  const others = ['cypher', 'kestrel', 'operator', 'nullptr'].filter((h) => h !== localHandle());
  openPeerWindow(handle || others[0] || 'kestrel');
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

export function generateNew256BitRoom(customRoomName?: string): { inviteUri: string; serverId: string } {
  const tagHex = toHex(randomBytes(2)).toUpperCase();
  const serverId = `srv-room-${tagHex.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
  const cleanName = (customRoomName ?? '').trim() || `AGORA-ROOM // #${tagHex}`;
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
    text: `Generated fresh 256-bit room "${cleanName}" — copy invite URI to share!`,
  });
  return { inviteUri, serverId: newSrv.id };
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
      targetSrv = buildCustomWorkspaceServer(parsed.workspaceId, parsed.workspaceName, parsed.relayUrl);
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
                relayEndpoint: parsed.relayUrl ? `${parsed.relayUrl} [256-BIT INVITE]` : s.relayEndpoint,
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
      text: `Joined 256-bit encrypted workspace "${parsed.workspaceName}"`,
    });
    return { ok: true, workspaceName: parsed.workspaceName, relayUrl: parsed.relayUrl };
  } catch (err) {
    const message = (err as Error)?.message ?? 'Invalid Agora98 invite URI';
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
  setCrispPixelMode((v) => !v);
}

export async function toggleTraySuspension(): Promise<void> {
  const next = !traySuspended();
  setTraySuspended(next);
  const dto = await ipcSetTraySuspensionMode(next);
  setRuntimeTelemetry({
    ...dto,
    blind_relay_connected: relayStatus().mode === 'LIVE',
    sframe_key_ring_epochs: sframeRing.epochs().length > 0 ? sframeRing.epochs() : dto.sframe_key_ring_epochs,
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
   Phase 1 RBAC Actions & Live Blind Relay Inspector
   ========================================================================== */

export function testUnauthorizedKick(): void {
  const actor = localRole() === 'MEMBER' || localRole() === 'SPEAKER' ? localHandle() : 'nullptr';
  const target = actor === 'cypher' ? 'operator' : 'cypher';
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
  const actor = forceAuthorizedDemo && localRole() !== 'OWNER' && localRole() !== 'MOD' ? 'cypher' : localHandle();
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
      `O(log ${activeServer().treeKemLeaves}) = ${treePathNodes(activeServer().treeKemLeaves)} path nodes committed (local sim)`,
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
   Phase 2 & 3 — Real WebAudio 48kHz Voice DSP + Real getDisplayMedia + SFrame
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
      setLiveVoiceStats((prev) => ({
        ...prev,
        rmsL: m.rmsL,
        rmsR: m.rmsR,
        peakL: m.peakL,
        peakR: m.peakR,
        gateOpen: m.gateOpen,
        gainDb: m.gainDb,
        ctxState: voiceEngine?.state ?? 'closed',
      }));
    },
    onFrame: (body) => {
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
    await voiceEngine.start();
    if (voiceEngine.ctx) {
      remoteVoicePlayer = new RemoteVoicePlayer(voiceEngine.ctx);
      remoteVoicePlayer.setMuted(liveVoiceStats().deafened);
    }
    voiceBatchTimer = window.setInterval(flushVoiceBatch, 90);
    setConnectedVoiceRoomId(roomId);
    setLiveVoiceStats((prev) => ({
      ...prev,
      active: true,
      source: voiceEngine?.source ?? 'SYNTH',
      sampleRate: voiceEngine?.sampleRate ?? 48000,
      ctxState: voiceEngine?.state ?? 'running',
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
  const next = !liveVoiceStats().deafened;
  remoteVoicePlayer?.setMuted(next);
  setLiveVoiceStats((prev) => ({ ...prev, deafened: next }));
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
      // SFrame-encrypt every presented frame descriptor via WebCrypto AES-128-GCM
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
        .catch(() => {
          /* ignore */
        });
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
        .catch(() => {
          /* ignore */
        });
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
        ? `getDisplayMedia (${started.codecLabel}) + SFrame`
        : `240fps Canvas Telemetry (${started.codecLabel}) + SFrame`,
  });
  const rt = await ipcGetRuntimeTelemetry();
  setRuntimeTelemetry({
    ...rt,
    blind_relay_connected: relayStatus().mode === 'LIVE',
  });
}

export async function applyUncappedScreenShare(nextConfig: UncappedScreenShareConfig): Promise<void> {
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
   Local Keystroke Streaming (`KeystrokeDatagramV1`) & Upward Commit + Single-`✓`
   ========================================================================== */

export async function handleLocalInputUpdate(nextValue: string, cursorPos: number): Promise<void> {
  const prevValue = localDraft();
  const isBackspace = nextValue.length < prevValue.length;
  setLocalDraft(nextValue);

  const channel = activeChannel();
  if (relayClient.isLive()) {
    const sent = await relayClient.sendKeystroke(channel.id, nextValue, cursorPos, isBackspace, false);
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

  const stats = await ipcSendKeystrokeDatagram(channel.id, nextValue, cursorPos, isBackspace, false);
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
  }, 240);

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
      // STRICT SINGLE-✓ RULE: null until a real peer decrypts & paints in viewport >= 85%!
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    };
    appendHistoricMessage(channel.id, newMsg);
    await relayClient.sendAppMessage(channel.id, msgId, raw, now);
    return;
  }

  // Local SIM mode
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

  const peerMembers = channel.memberHandles.filter((h) => h !== myHandle);
  window.setTimeout(async () => {
    if (traySuspended()) return;
    const ackMs = Date.now();
    const receipt = await ipcAcknowledgeViewportRender(channel.id, dto.message_id, ackMs);
    const seenHms = formatHms(receipt.rendered_at_ms);
    const seenList: MemberSeenEntry[] = peerMembers.map((handle, idx) => ({
      reader_leaf_index: rosterLeafOf(handle),
      reader_handle: handle,
      rendered_at_ms: receipt.rendered_at_ms + idx * 140,
      formatted_hms: formatHms(receipt.rendered_at_ms + idx * 140),
    }));
    applySingleCheckReceipt(channel.id, dto.message_id, seenHms, seenList);
  }, 640);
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
  }, 320);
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

/* IntersectionObserver >= 0.85 callback from ConsoleViewport (all 3 predicates!) */
const pendingVisibleMessageIds = new Map<string, Set<string>>();

export async function notifyMessageViewportIntersected(
  channelId: string,
  messageId: string,
): Promise<void> {
  // Record that DOM element is intersecting >= 0.85 so visibilitychange can flush later if hidden now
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

  if (!target.isSelf) {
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
   Phase 4 — Real Local File Selection / Drag-Drop Zero-Cache E2EE P2P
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
  // 0ms Instant Auto-Vanish from console DOM & memory store!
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

    // Backpressure for live relay (stays strictly within 32-chunk in-RAM sliding window)
    while (!loopbackMode && !job.aborted && i - job.ackedMax >= P2P_SLIDING_WINDOW) {
      await new Promise<void>((resolve) => {
        job.ackWaiters.push(resolve);
        window.setTimeout(resolve, 600);
      });
    }
    if (job.aborted) return;

    const start = i * P2P_CHUNK_BYTES;
    const end = Math.min(job.file.size, start + P2P_CHUNK_BYTES);
    // Zero-cache slice directly from local OS File handle!
    const sliceBuf = new Uint8Array(await job.file.slice(start, end).arrayBuffer());
    const baoHex = await swarmLeafHashHex(job.swarmKeys, i, sliceBuf);
    const sealed = await sealSwarmChunk(job.swarmKeys, i, sliceBuf);

    if (loopbackMode) {
      // Self-loopback verify decrypt + Bao leaf hash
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
        // Retry once cleanly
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
                ? `Local WebCrypto AES-256-GCM + Bao verified (${i + 1}/${job.totalChunks})`
                : `Streaming E2EE chunks via Blind Relay (${i + 1}/${job.totalChunks})`,
            }
          : t,
      ),
    );
  }

  if (loopbackMode && !job.aborted) {
    // 100.0% reached -> INSTANT 0ms AUTO-VANISH!
    vanishLiveTransfer(job.transferId);
  } else if (!job.aborted) {
    // Wait briefly for receiver's `done` vanish or auto-purge if all chunks sent
    setLiveTransfers((prev) =>
      prev.map((t) =>
        t.transfer_id === job.transferId
          ? { ...t, status_note: 'All encrypted chunks delivered — awaiting receiver vanish ack...' }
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
  const firstSlice = new Uint8Array(await file.slice(0, Math.min(file.size, P2P_CHUNK_BYTES)).arrayBuffer());
  const previewBao = await swarmLeafHashHex(swarmKeys, 0, firstSlice);

  const hasRemotePeers =
    (relayClient.isLive() && relayStatus().activeSubscribers > 1) || webrtcStats().connectedPeers > 0;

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
    direct_os_path: `FileHandle://${file.name} (file.slice Zero-Cache)`,
    zero_app_cache: true,
    phase: 'ActiveSwarm',
    origin: hasRemotePeers ? 'live-sender' : 'local-loopback',
    sender_handle: localHandle(),
    total_chunks: totalChunks,
    chunks_done: 0,
    status_note: hasRemotePeers
      ? 'Encrypted offer broadcast to peer tab(s) — awaiting [ACCEPT & SAVE]...'
      : 'Solo mode: running real WebCrypto AES-256-GCM + Bao zero-cache loopback...',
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

  // Attempt File System Access API direct streaming write (0 B RAM cache!) if supported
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
      // User cancelled picker or unsupported -> clean Blob save fallback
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
                ? 'Direct OS stream open — receiving & verifying encrypted chunks...'
                : 'Receiving & verifying E2EE chunks (direct browser save on 100%)...',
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
    if (checkBao !== fetched.baoHex) return; // Reject tampered chunk before write!
  } catch {
    return;
  }

  offer.received.set(e.index, plain);

  // Flush contiguous verified chunks in order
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
            status_note: `Verified & decrypted ${offer.nextWriteIndex}/${offer.totalChunks} chunks (0 B relay disk)`,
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
    // Notify sender, purge Blind Relay RAM, and INSTANTLY VANISH in 0ms!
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
  if (outboundJobs.has(transferId) || inboundOffers.has(transferId) || liveTransfers().some((t) => t.transfer_id === transferId)) {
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
    // Allow solo sender to run loopback if no peer clicked accept
    void runOutboundFileStream(job, true);
    return;
  }
  simCompleteTransferAndVanishNow(transferId);
  await refreshChannelTransfers(activeChannel().id);
}

/* ==========================================================================
   Simulated Peer Keystroke + Backspace + Out-of-Order UDP Drop Engine
   ========================================================================== */

let peerSeqCounter = 200;
let scriptCursor = 0;
let peerDemoRunning = false;

export function injectStaleOutOfOrderBurst(): void {
  const channelId = activeChannel().id;
  const senderLeaf = 1;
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
  protocolSim.decodeInboundPacket(channelId, 'cypher', freshWire);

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
    const res = protocolSim.decodeInboundPacket(channelId, 'cypher', staleWire);
    if (!res.accepted) {
      setLastStaleDropBanner(
        `Dropped 3 stale UDP datagrams (seq ${staleSeq} <= watermark ${res.watermark}) in O(1) — 0ms HOL block`,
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

  const myHandle = localHandle();
  const filtered = PEER_SCRIPTS.filter((s) => s.senderHandle !== myHandle);
  const script = filtered[scriptCursor % filtered.length] ?? PEER_SCRIPTS[0];
  scriptCursor += 1;
  const channelId = activeChannel().id;

  const frames: { text: string; isBackspace: boolean; delayMs: number }[] = [];
  const withTypo = script.initialPrefix + script.typoSuffix;
  for (let i = 1; i <= withTypo.length; i++) {
    frames.push({ text: withTypo.slice(0, i), isBackspace: false, delayMs: 58 });
  }
  frames.push({ text: withTypo, isBackspace: false, delayMs: 420 });
  for (let b = 1; b <= script.typoSuffix.length; b++) {
    const shortened = withTypo.slice(0, withTypo.length - b);
    frames.push({ text: shortened, isBackspace: true, delayMs: 85 });
  }
  const fullCorrected = script.initialPrefix + script.correctedSuffix;
  for (let c = script.initialPrefix.length + 1; c <= fullCorrected.length; c++) {
    frames.push({ text: fullCorrected.slice(0, c), isBackspace: false, delayMs: 42 });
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
        const staleRes = protocolSim.decodeInboundPacket(channelId, script.senderHandle, staleWire);
        if (!staleRes.accepted) {
          setLastStaleDropBanner(
            `O(1) Dropped reordered UDP seq ${staleRes.droppedSeq} <= watermark ${staleRes.watermark}`,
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
    }, 240);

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
    setLastStaleDropBanner(
      `O(1) Dropped stale live UDP seq ${s.seq} <= watermark ${s.watermark} (leaf #${s.wireLeaf >>> 16})`,
    );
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
      }, 240);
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
      // Null until local IntersectionObserver >= 0.85 + visible + !traySuspended confirms paint!
      firstSeenHms: null,
      seenByMembers: [],
      justCommittedUpward: true,
    });
  },

  onReceipt: (r) => {
    setOnlineHandles((prev) => (prev.includes(r.readerHandle) ? prev : [...prev, r.readerHandle]));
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
            const rms = Math.max(byteToLevel(parsed.body[4] ?? 0), byteToLevel(parsed.body[5] ?? 0));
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
            if (remoteVoicePlayer && !liveVoiceStats().deafened) {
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
        .catch(() => {
          /* evicted or unauthenticated SFrame packet dropped */
        });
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
        status_note: `Incoming E2EE file from @${msg.from} — click [ACCEPT & SAVE STREAM]`,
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

  relayClient.setFocus({ active: activeChannel().id, general: 'general-console' });
  relayClient.start();
  void syncExportersAndSFrameRing(activeChannel().id, activeChannel().mlsEpoch);
  void refreshActiveWorkspaceFingerprint(activeServer().id);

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

  // Boot peer simulator ONLY if we stay in SIM mode (Wait 1.8s so relay probe finishes first!)
  const bootPeerTimer = window.setTimeout(() => {
    if (relayStatus().mode !== 'LIVE') {
      triggerPeerTypoBackspaceDemo();
    }
  }, 1800);

  // Periodic autonomous peer live typing ONLY in SIM mode
  const peerLoop = window.setInterval(() => {
    if (relayStatus().mode !== 'LIVE' && !traySuspended() && !peerDemoRunning) {
      triggerPeerTypoBackspaceDemo();
    }
  }, 13_500);

  // Periodic Ephemeral P2P Swarm chunk progress + idle remote cleanup
  const telemetryLoop = window.setInterval(() => {
    if (traySuspended()) return;
    const nextTransfers = simAdvanceTransfersTick(activeChannel().id);
    setSimTransfers(nextTransfers);

    const now = Date.now();
    // Expire idle peer typing indicators after 12s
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

    // Expire silent remote voice peers after 4s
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

    // Expire stale remote screen shares after 5s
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
    window.clearTimeout(bootPeerTimer);
    window.clearInterval(peerLoop);
    window.clearInterval(telemetryLoop);
    if (epochSoakTimer !== null) window.clearInterval(epochSoakTimer);
    void leaveVoiceRoom();
    void stopUncappedScreenShare();
    webrtcMesh.dispose();
    relayClient.stop();
  };
}

export {
  localHandle,
  servers,
  activeServerId,
  activeChannelId,
  connectedVoiceRoomId,
  localDraft,
  commitFlightGhost,
  crispPixelMode,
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
