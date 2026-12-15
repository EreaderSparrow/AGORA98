/* ==========================================================================
   NT98 (nt98-console) — Shared TypeScript Protocol & Domain Contracts
   Strictly aligned 1:1 with INTERFACE_CONTRACTS.md & Tauri v2 Rust Backend.
   Supported Targets: windows | macos | linux | android (iOS/iPadOS EXCLUDED)
   ========================================================================== */

export type SupportedPlatformTarget = 'windows' | 'macos' | 'linux' | 'android';

export const SUPPORTED_PLATFORMS: readonly SupportedPlatformTarget[] = [
  'windows',
  'macos',
  'linux',
  'android',
] as const;

export const EXCLUDED_PLATFORMS = ['ios', 'ipados', 'tvos', 'watchos', 'visionos'] as const;

/* Canonical MLS Exporter Labels (RFC 9420 Section 8.5) */
export const MLS_EXPORTER_LABELS = {
  SFRAME_V1: 'nt98-sframe-v1',
  KEYSTROKE_DG_V1: 'nt98-keystroke-dg-v1',
  P2P_SWARM_V1: 'nt98-p2p-swarm-v1',
  BLIND_ROUTE_V1: 'nt98-blind-route-v1',
} as const;

/* KeystrokeDatagramV1 Wire Constants (26B AAD + ChaCha20Poly1305) */
export const KEYSTROKE_WIRE = {
  MAGIC_V1: 0x98,
  HEADER_AAD_BYTES: 26,
  POLY1305_TAG_BYTES: 16,
  NONCE_BYTES: 12,
  MAX_UTF8_BYTES: 512,
  FLAG_ACTIVE_TYPING: 0x01,
  FLAG_BACKSPACE_DELTA: 0x02,
  FLAG_COMMIT_CLEAR: 0x04,
  FLAG_IDLE_EXPIRE: 0x08,
} as const;

/* WebRTC Unreliable/Unordered DataChannel Config */
export const KEYSTROKE_DATACHANNEL_INIT = {
  ordered: false,
  maxRetransmits: 0,
} as const;

/* 1. Runtime & Gaming Suspension Telemetry (`get_runtime_telemetry` / `set_tray_suspension_mode`) */
export interface RuntimeTelemetryDto {
  platform: SupportedPlatformTarget;
  ios_excluded_compile_guard: boolean;
  rss_memory_mb: number;
  rust_core_mb: number;
  webview_mb: number;
  background_cpu_pct: number;
  gpu_compositor_pct: number;
  tray_suspended: boolean;
  active_mls_groups: number;
  sframe_key_ring_epochs: number[];
  blind_relay_connected: boolean;
  zero_app_cache_bytes: number;
}

/* 2. Unreliable Keystroke Datagram Engine (`KeystrokeDatagramV1`) */
export interface KeystrokeDeltaEvent {
  channel_id: string;
  sender_leaf: number;
  sender_handle: string;
  mls_epoch: number;
  monotonic_seq: number;
  live_text: string;
  cursor_pos: number;
  is_backspace: boolean;
  is_committed: boolean;
}

export interface KeystrokeTransportStats {
  sent_datagrams: number;
  received_datagrams: number;
  dropped_stale_datagrams: number;
  ordered: boolean;
  max_retransmits: number;
}

export interface KeystrokeWireDissection {
  total_wire_bytes: number;
  magic_hex: string;
  flags_hex: string;
  flags_decoded: string[];
  mls_epoch: number;
  sender_leaf: number;
  monotonic_seq: number;
  cursor_pos: number;
  utf8_len: number;
  nonce_hex: string;
  aad_header_hex: string;
  ciphertext_preview_hex: string;
  poly1305_tag_hex: string;
}

/* 3. MLS Encrypted Application Message & Single-`✓` Viewport Render Receipt */
export interface MemberSeenEntry {
  reader_leaf_index: number;
  reader_handle: string;
  rendered_at_ms: number;
  formatted_hms: string;
}

export interface ViewportRenderReceipt {
  message_id: string;
  channel_id: string;
  mls_epoch: number;
  reader_leaf_index: number;
  reader_handle: string;
  rendered_at_ms: number;
  signature_hex?: string;
}

export interface CommittedMessageDto {
  message_id: string;
  channel_id: string;
  sender_leaf: number;
  sender_handle: string;
  mls_epoch: number;
  plaintext: string;
  ciphertext_len: number;
  committed_at_ms: number;
}

/* 4. Ephemeral 100GB+ Zero-Cache P2P Transfer (`iroh-blobs` BLAKE3 Bao) */
export type TransferPhase = 'ActiveSwarm' | 'CompletedVanished' | 'AbortedVanished';

export interface EphemeralTransferDescriptor {
  transfer_id: string;
  channel_id: string;
  file_name: string;
  total_bytes: number;
  chunk_size_bytes: number;
  blake3_bao_root_hex: string;
  mls_epoch: number;
  active_peers: number;
  transferred_bytes: number;
  throughput_mbps: number;
  direct_os_path: string;
  zero_app_cache: boolean;
  phase: TransferPhase;
  /* Live real-file swarm extensions (all optional so Tauri/Rust DTOs stay 1:1) */
  origin?: 'sim' | 'live-sender' | 'live-receiver' | 'live-offer' | 'local-loopback';
  sender_handle?: string;
  total_chunks?: number;
  chunks_done?: number;
  accepted_peers?: string[];
  status_note?: string;
  can_accept?: boolean;
  save_mode?: 'fs-access-stream' | 'ram-blob' | 'none';
}

/* 5. Uncapped Hardware Video/Screen Share & 510kbps Opus DSP Pipeline */
export type VideoCodecHw = 'H264Hw' | 'Av1Hw' | 'HevcHw' | 'Vp9Hw';

export type FixedStreamPresetId =
  | '720p120'
  | '1680x720p120'
  | '1080p60'
  | '2560x1080p60'
  | '1440p30'
  | '3440x1440p30';

export interface FixedStreamPresetSpec {
  readonly id: FixedStreamPresetId;
  readonly label: string;
  readonly sub: string;
  readonly aspect: '16:9' | '21:9';
  readonly w: number;
  readonly h: number;
  readonly fps: 30 | 60 | 120;
  readonly targetBitrateKbps: number;
  readonly maxBitrateKbps: number;
}

export type SystemAudioLoopbackMode =
  | 'Disabled'
  | { WindowsWasapiProcessLoopback: { target_pid: number | null } }
  | { LinuxPipeWireNode: { node_id: number | null } }
  | { MacOsScreenCaptureKitApp: { bundle_id: string | null } }
  | 'AndroidAudioPlaybackCapture';

export interface OpusProConfig {
  bitrate_bps: number;
  frame_duration_ms: 5 | 10 | 20;
  stereo_fullband: boolean;
  fec_enabled: boolean;
  dtx_enabled: boolean;
  rnnoise_enabled: boolean;
  aec3_enabled: boolean;
  agc_enabled: boolean;
}

export interface UncappedScreenShareConfig {
  width: number;
  height: number;
  fps: number;
  uncapped_vrr: boolean;
  codec: VideoCodecHw;
  target_bitrate_kbps: number;
  max_bitrate_kbps: number;
  keyframe_interval_ms: number;
  chroma_444: boolean;
  zero_copy_gpu_capture: boolean;
  audio_loopback: SystemAudioLoopbackMode;
  opus: OpusProConfig;
}

export interface PlatformMediaCapabilities {
  os_name: string;
  hw_encoders: string[];
  zero_copy_capture_api: string;
  audio_loopback_api: string;
  max_supported_fps: number;
  supports_av1_hw: boolean;
  supports_opus_510k: boolean;
}

export interface MediaTelemetrySnapshot {
  active_stream: boolean;
  encoder_backend: string;
  resolution_label: string;
  target_fps: number;
  encoded_fps: number;
  bitrate_kbps: number;
  opus_bitrate_kbps: number;
  sframe_encrypted_frames: number;
  estimated_cpu_pct: number;
  estimated_ram_mb: number;
}

/* 6. Frontend Console Store Domain Models */
export interface ConsoleHistoricMessage {
  id: string;
  channelId: string;
  timestampHms: string;
  committedAtMs: number;
  senderLeaf: number;
  senderHandle: string;
  isSelf: boolean;
  body: string;
  mlsEpoch: number;
  plaintextReady: boolean;
  viewportIntersected: boolean;
  /**
   * Single-Checkmark Receipt Rule:
   * null while sending/unread (renders NOTHING — NEVER double checkmarks or "sending/sent").
   * Populated ONLY once decrypted + observed on recipient viewport (`IntersectionObserver >= 0.85`).
   */
  firstSeenHms: string | null;
  seenByMembers: MemberSeenEntry[];
  justCommittedUpward: boolean;
}

export interface LiveTyperStream {
  senderLeaf: number;
  senderHandle: string;
  isSelf: boolean;
  liveText: string;
  cursorPos: number;
  monotonicSeq: number;
  mlsEpoch: number;
  isBackspace: boolean;
  updatedAtMs: number;
  /** Live relay: text channel this stream belongs to (undefined => active channel / simulator) */
  channelId?: string;
}

export interface CommitFlightGhost {
  id: string;
  senderHandle: string;
  text: string;
}

export interface Nt98TextChannel {
  id: string;
  name: string;
  topic: string;
  mlsEpoch: number;
  cipherSuiteLabel: string;
  rolePolicy: string;
  memberHandles: string[];
}

export interface Nt98VoiceRoom {
  id: string;
  name: string;
  codecSummary: string;
  sframeCipher: string;
  connectedPeers: {
    handle: string;
    speaking: boolean;
    pingMs: number;
    streamTag?: string;
  }[];
}

export interface Nt98Server {
  id: string;
  shortTag: string;
  name: string;
  relayEndpoint: string;
  treeKemLeaves: number;
  sealedSenderEnabled: boolean;
  textChannels: Nt98TextChannel[];
  voiceRooms: Nt98VoiceRoom[];
}

/* 7. Live Blind Relay (HTTP + SSE / WS Multi-Relay Pool) — Phase 1–5 live E2EE client domain models */
export type RelayMode = 'LIVE' | 'SIM';

export interface RelaySlotStatus {
  relayUrl: string;
  mode: RelayMode;
  connecting: boolean;
  lastError: string | null;
  subscribedTagCount: number;
  tls: boolean;
  rttMs: number;
  relayVersion: string | null;
  activeSubscribers: number;
  transport?: 'sse' | 'ws' | 'none';
  role: 'social' | 'server' | 'shared';
}

export interface LiveRelayStatus {
  mode: RelayMode;
  baseUrl: string | null;
  portLabel: string;
  connecting: boolean;
  lastError: string | null;
  activeSubscribers: number;
  routedEnvelopes: number;
  routedDatagrams: number;
  routedSframePackets: number;
  routedP2pChunks: number;
  casConflictsRejected: number;
  relayRssMb: number;
  subscribedTagCount: number;
  tls?: boolean;
  rttMs?: number;
  relayVersion?: string | null;
  webrtcPeers?: number;
  socialMode?: RelayMode;
  socialBaseUrl?: string | null;
  relayPool?: Record<string, RelaySlotStatus>;
}

export type BlindEnvelopeKind =
  | 'keystroke_dg'
  | 'mls_app_msg'
  | 'mls_commit'
  | 'viewport_receipt'
  | 'sframe_media'
  | 'p2p_offer'
  | 'p2p_vanish'
  | 'rbac_proposal'
  | 'webrtc_signal';

export interface BlindWireEnvelope {
  routing_tag_hex: string;
  sender_nonce: string;
  kind: BlindEnvelopeKind | 'p2p_chunk_ready' | 'sealed_welcome';
  epoch: number;
  payload_b64: string;
  seq?: number;
  replayed?: boolean;
  no_replay?: boolean;
  transfer_id?: string;
  chunk_index?: number;
  total_chunks?: number;
  bao_hash_hex?: string;
}

export interface StoredWorkspaceConfig {
  id: string;
  name: string;
  secretB64Url: string;
  relayUrl?: string;
}

export interface PersistedNetworkConfigV2 {
  handle: string;
  relayUrl: string;
  workspaces: Record<string, StoredWorkspaceConfig>;
}

export interface AgoraInviteParsed {
  relayUrl: string;
  workspaceId: string;
  workspaceName: string;
  secretB64Url: string;
  secretBytes: Uint8Array;
  ownerHandle?: string;
  ownerPublicKeyHex?: string;
}

export interface FriendInviteParsed {
  relayUrl: string;
  handle: string;
  displayName: string;
  secretB64Url: string;
  secretBytes: Uint8Array;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  inboxTag?: string;
}

export interface RelayProbeResult {
  ok: boolean;
  rttMs: number;
  tls: boolean;
  version: string | null;
  activeSubscribers: number;
  error: string | null;
}

export interface WebRtcMeshStats {
  supported: boolean;
  connectedPeers: number;
  peerHandles: string[];
  ksDataChannelsOpen: number;
  swarmDataChannelsOpen: number;
  ctrlDataChannelsOpen?: number;
  txKsP2p: number;
  rxKsP2p: number;
  txSwarmP2p: number;
  rxSwarmP2p: number;
  txCtrlP2p?: number;
  rxCtrlP2p?: number;
  signalsSent: number;
  signalsReceived: number;
}

export interface RelayInspectEnvelopeRow {
  seq: number;
  routing_tag_hex: string;
  kind: string;
  epoch: number;
  byte_len: number;
  ciphertext_sha256_prefix: string;
  has_plaintext_fields: boolean;
}

export interface RelayInspectSnapshot {
  zero_plaintext_verified: boolean;
  persistent_db_bytes: number;
  disk_bytes_written?: number;
  usernames_stored?: number;
  client_ips_logged?: number;
  plaintext_rejections?: number;
  rate_limited_drops?: number;
  active_routing_tags: string[];
  recent_opaque_envelopes: RelayInspectEnvelopeRow[];
  p2p_transfers_in_ram?: number;
  p2p_chunks_in_ram?: number;
  p2p_bytes_in_ram?: number;
  p2p_purges?: number;
}

export type ServerRoleLabel = 'OWNER' | 'MOD' | 'SPEAKER' | 'MEMBER';

export interface RbacMemberRow {
  handle: string;
  leaf: number;
  role: ServerRoleLabel;
  permissionsHex: string;
  online: boolean;
  isSelf: boolean;
}

export interface RbacLogEntry {
  id: string;
  atHms: string;
  outcome: 'PERMISSION_DENIED' | 'AUTHORIZED' | 'INFO';
  actor: string;
  action: string;
  detail: string;
  remote: boolean;
}

export interface LiveVoiceStats {
  active: boolean;
  source: 'MIC' | 'SYNTH' | 'IDLE';
  sampleRate: number;
  ctxState: string;
  rmsL: number;
  rmsR: number;
  peakL: number;
  peakR: number;
  gateOpen: boolean;
  gainDb: number;
  txPackets: number;
  rxPackets: number;
  monitor: boolean;
  deafened: boolean;
  note: string;
}

export interface RemoteVoicePeer {
  handle: string;
  rms: number;
  peak: number;
  rxPackets: number;
  lastAtMs: number;
}

export interface LiveScreenStats {
  active: boolean;
  source: 'DISPLAY' | 'CANVAS-FALLBACK' | 'IDLE';
  width: number;
  height: number;
  targetFps: number;
  measuredFps: number;
  bitrateKbps: number;
  sframeFrames: number;
  codecLabel: string;
  note: string;
}

export interface RemoteScreenPeer {
  handle: string;
  url: string;
  frames: number;
  lastAtMs: number;
}

export interface MlsExporterPreviewSet {
  epoch: number;
  sframeBaseSecretHex: string;
  keystrokeDgKeyHex: string;
  p2pSwarmSecretHex: string;
  blindRoutingTagHex: string;
}

/* 8. Phase 8–10 (v0.5.0) — Profile, Preferences, Hardware Devices, Auto-Updater & Local Relay */
export const APP_VERSION = '0.5.8';
export const GITHUB_REPO_SLUG = 'EreaderSparrow/AGORA98';
export const GITHUB_LATEST_RELEASE_URL = 'https://github.com/EreaderSparrow/AGORA98/releases/latest';

export type ThemePresetId = 'balanced' | 'monochrome' | 'amber' | 'cyan';
export type AccentIntensity = 'subtle' | 'off' | 'classic';
export type SettingsTabId =
  | 'profile'
  | 'audio-video'
  | 'screenshare'
  | 'appearance'
  | 'notifications'
  | 'network'
  | 'gaming'
  | 'updates';

export type FriendshipStatus = 'pending_outgoing' | 'pending_incoming' | 'accepted';
export type NotificationMutePreset = '15m' | '1h' | '4h' | '8h' | '24h' | 'forever' | 'off';
export type NotificationSoundPolicy = 'background_or_inactive' | 'all' | 'off';

export interface NotificationPreferences {
  enabled: boolean;
  osNotifications: boolean;
  messageSoundPolicy: NotificationSoundPolicy;
  callRingtoneEnabled: boolean;
  friendRequestAlertEnabled: boolean;
  voiceJoinLeaveCuesEnabled: boolean;
  suppressWhenDndOrInvisible: boolean;
}

export interface InAppNotificationToast {
  id: string;
  kind: 'message' | 'call' | 'friend_request' | 'friend_accepted';
  title: string;
  body: string;
  targetChannelId?: string;
  serverId?: string;
  peerHandle?: string;
  createdAtMs: number;
}

export type ActiveNavMode = 'home' | 'server';
export type HomeSubView = 'friends' | 'dms' | 'profile';
export type UserPresenceStatus = 'online' | 'idle' | 'dnd' | 'invisible';
export type MobileTabId = 'messages' | 'servers' | 'you';
export type AudioOutputRouteId = 'speaker' | 'earpiece' | 'bluetooth';
export type CallPhase = 'idle' | 'outgoing_ringing' | 'incoming_ringing' | 'active';
export type WorkspaceColumnId = 'part1' | 'part2' | 'part3';
export type PopoutPanelKind = 'part1' | 'part2' | 'part3' | 'stage' | 'tile' | 'chat' | 'files';

export interface CallSessionState {
  callId: string | null;
  phase: CallPhase;
  scope: 'server-room' | 'dm-call' | null;
  roomId: string | null;
  peerHandle: string | null;
  peerDisplayName: string | null;
  withVideo: boolean;
  startedAtMs: number | null;
}

export interface WebRtcPeerMediaMetrics {
  peerHandle: string;
  rttMs: number;
  usingTurnRelay: boolean;
  localCandidateType: string;
  remoteCandidateType: string;
  transportProtocol: string;
  txAudioBitrateKbps: number;
  rxAudioBitrateKbps: number;
  audioCodec: string;
  rxAudioJitterMs: number;
  rxAudioJitterBufferDelayMs: number;
  rxAudioPacketLossPct: number;
  concealedSamplesPct: number;
  rxAudioLevel: number;
  txVideoBitrateKbps: number;
  rxVideoBitrateKbps: number;
  videoCodec: string;
  txWidth: number;
  txHeight: number;
  txFps: number;
  rxWidth: number;
  rxHeight: number;
  rxFps: number;
  framesDropped: number;
  avgEncodeMs: number;
  qualityLimitationReason: string;
  sframeMediaEncrypted: boolean;
  encoderImplementation?: string | null;
  decoderImplementation?: string | null;
  audioStereo?: boolean | null;
}

export type CallTelemetryCategory =
  | 'call'
  | 'stream'
  | 'webrtc'
  | 'audio'
  | 'popout'
  | 'social'
  | 'resource'
  | 'error';

export interface CallTelemetryEvent {
  seq: number;
  tsMs: number;
  tsIso: string;
  sessionId: string;
  category: CallTelemetryCategory;
  event: string;
  detail: Record<string, string | number | boolean | null | undefined>;
}

export interface WebRtcCallTelemetrySnapshot {
  updatedAtMs: number;
  activePeers: number;
  usingTurnRelay: boolean;
  avgRttMs: number;
  totalTxKbps: number;
  totalRxKbps: number;
  sframeMediaEncrypted: boolean;
  peers: Record<string, WebRtcPeerMediaMetrics>;
}

export interface UserProfile {
  displayName: string;
  handle: string;
  statusText: string;
  avatarColor: string;
  userId: string;
  publicKeyHex: string;
  dhPublicKeyHex?: string;
  secretSeedHex: string;
  createdAtMs: number;
  bio?: string;
  presenceStatus?: UserPresenceStatus;
}

export interface UserPreferences {
  themePreset: ThemePresetId;
  accentIntensity: AccentIntensity;
  chatFontSizePx: number;       // default 13 (12..16)
  previewFontSizePx: number;    // default 19 (17..22)
  crispPixelMode: boolean;      // default false (smooth crisp monospace by default for easy reading!)
  showHoverTooltips: boolean;   // default true
  autoCheckUpdates: boolean;    // default true
  reduceAnimations: boolean;    // default false
  demoBotEnabled: boolean;      // default false (no fake bot messages unless user enables!)
  uiScale: number;              // default 1.0 (0.80..1.50)
  closeToTray: boolean;         // default false (cleanly exits on main close unless enabled)
}

export interface MediaDeviceOption {
  deviceId: string;
  kind: 'audioinput' | 'audiooutput' | 'videoinput';
  label: string;
}

export interface DeviceSelectionState {
  micDeviceId: string;
  speakerDeviceId: string;
  cameraDeviceId: string;
  inputGainPct: number;         // 0..200, default 100
  outputVolumePct: number;      // 0..200, default 100
  cameraResolution: '720p' | '1080p' | '1440p';
  cameraFps: 30 | 60 | 120;
  rnnoiseEnabled: boolean;
  aecEnabled: boolean;
  agcEnabled: boolean;
  voiceBitrateKbps: number;     // 64..510, default 128 (510 studio max)
  micMuted: boolean;
  speakerDeafened: boolean;
  cameraActive: boolean;
  sidetoneEnabled?: boolean;    // "Hear Myself" local monitor, default false (zero self-echo)
}

export interface AppUpdateCheckResult {
  checkedAtMs: number;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
  releaseNotes: string;
  recommendedAssetName: string | null;
  recommendedAssetUrl: string | null;
  sha256Expected: string | null;
  platformLabel: string;
  error: string | null;
}

export interface LocalRelaySetupStatus {
  supportedInTauri: boolean;
  running: boolean;
  localEndpoint: string;
  lanEndpoint?: string | null;
  detail: string;
}

// ─── Phase 9–13: 3-column moveable workspace layout, presence, DMs, remote media ───
export type MediaStageDockMode = 'top' | 'bottom';
export type WorkspaceLayoutPresetId = 'discord' | 'streamer' | 'studio' | 'compact' | 'custom';
export type RightPanelTabId = 'members' | 'files';
export type VideoTilePlacement = 'grid' | 'dock-left' | 'dock-right' | 'pip';

export interface FloatingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VideoTileLayout {
  tileId: string;
  placement: VideoTilePlacement;
  heightPx: number;
  floatingRect: FloatingRect;
}

export interface WorkspaceLayoutConfig {
  preset: WorkspaceLayoutPresetId;
  columnOrder: [WorkspaceColumnId, WorkspaceColumnId, WorkspaceColumnId];
  leftSidebarWidthPx: number;      // 180..420, default 248
  leftSidebarCollapsed: boolean;
  rightPanelWidthPx: number;       // 220..520, default 268
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTabId;  // 'members' | 'files' (strictly one or the other — no split view)
  mediaStageDock: MediaStageDockMode; // 'top' | 'bottom' (Part 2A / 2B vertical order)
  mediaStageHeightPx: number;      // 150..640, default 280
  mediaStageWidthPx: number;       // 280..860, default 460
  mediaStageFloating: FloatingRect;
  previewDeckHeightPx: number;     // 72..240, default 96
  tileLayouts: Record<string, VideoTileLayout>;
}

export interface PresenceMemberState {
  handle: string;
  displayName: string;
  avatarColor: string;
  online: boolean;
  voiceRoomId: string | null;
  micMuted: boolean;
  speakerDeafened: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  speaking: boolean;
  lastSeenMs: number;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  bio?: string;
  presenceStatus?: UserPresenceStatus;
  statusText?: string;
}

export interface DirectMessageThread {
  id: string;          // deterministic e.g. `dm:${sortedHandles.join(':')}`
  peerHandle: string;
  peerDisplayName: string;
  peerColor: string;
  unreadCount: number;
  lastMessageAtMs: number;
}

export interface RemoteMediaTrackEntry {
  tileId: string;      // `${peerHandle}:${kind}`
  peerHandle: string;
  kind: 'voice' | 'camera' | 'screen';
  stream: MediaStream;
  updatedAtMs: number;
  callRoomId?: string | null;
}

// ─── Phase 10 (v0.5.0): Social Hub, Persistent Server Members, TURN & OS Pop-Outs ───
export interface ServerMemberRecord {
  handle: string;
  displayName: string;
  avatarColor: string;
  role: ServerRoleLabel;
  online: boolean;
  presenceStatus?: UserPresenceStatus;
  statusText?: string;
  bio?: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  voiceRoomId: string | null;
  micMuted: boolean;
  speakerDeafened: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  speaking: boolean;
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface FriendRecord {
  handle: string;
  displayName: string;
  avatarColor: string;
  statusText: string;
  bio?: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  inboxTag?: string;
  online: boolean;
  presenceStatus: UserPresenceStatus;
  status?: FriendshipStatus;
  dmChannelId: string;
  dmSecretB64Url: string;
  relayUrl: string;
  addedAtMs: number;
  lastSeenMs: number;
}

export interface PopoutWindowSpec {
  windowLabel: string;     // e.g. `popout-stage-main` or `popout-tile-cypher-camera`
  kind: PopoutPanelKind;
  targetId: string;        // e.g. `'main'` or tileId `'cypher:camera'` or channelId
  title: string;
  pinnedOnTop: boolean;
  ghostBarEnabled: boolean;
}

export interface IceServersResponse {
  ok: boolean;
  turn_enabled: boolean;
  ttl: number;
  iceServers: RTCIceServer[];
}

/* 8. Q1 Broadcast & Streaming Studio Personalization Models */
export type StreamingHdrMode = 'sdr' | 'hdr10' | 'hlg' | 'auto';
export type StreamingColorGamut = 'rec709' | 'display-p3' | 'rec2020';
export type StreamingToneMapPolicy = 'reinhard' | 'aces' | 'hable' | 'clip';
export type StreamingRateControlMode = 'capped-vbr' | 'cbr' | 'low-latency-vbr';
export type StreamingDegradationPolicy =
  | 'auto'
  | 'maintain-framerate'
  | 'maintain-resolution'
  | 'balanced';
export type StreamingSvcMode = 'auto' | 'L1T3' | 'L1T2' | 'off';
export type StreamingContentHint = 'auto' | 'motion' | 'detail' | 'text';

export interface StreamingCustomPreset {
  id: string;
  name: string;
  createdAtMs: number;
  screenConfig: UncappedScreenShareConfig;
  studio: Omit<StreamingStudioPreferences, 'customPresets' | 'activePresetId'>;
}

export interface StreamingStudioPreferences {
  activePresetId: string;
  /* HDR, Color Pipeline & Stage Post-Processing */
  hdrMode: StreamingHdrMode;
  colorGamut: StreamingColorGamut;
  bitDepth: 8 | 10;
  sdrToneMapPolicy: StreamingToneMapPolicy;
  stageContrastPct: number;     // 50..160 (default 100)
  stageSaturationPct: number;   // 50..180 (default 100)
  stageSharpnessPct: number;    // 0..100 (default 20 crispness matrix, 0 blur!)
  /* Rate Control, Bandwidth Limits & What-It-Entails Controls */
  rateControlMode: StreamingRateControlMode;
  minBitrateKbps: number;       // 500..50000 (default 4000 for 1080p60)
  hardUploadCapMbps: number;    // 0 = uncapped, or 2..200 Mbps hard session ceiling
  hourlyDataCapGb: number;      // 0 = uncapped, or 1..100 GB/hr advisory/cap
  degradationPolicy: StreamingDegradationPolicy;
  ecoDownscaleCapEnabled: boolean; // Opt-in 720p30 Eco hardware cap (DEFAULT FALSE — never silently butcher!)
  preferDirectP2pOverTurn: boolean;
  /* Encoder Micro-Tuning, Latency & Perceptual Static-Frame Saver */
  svcMode: StreamingSvcMode;
  contentHint: StreamingContentHint;
  receiverPlayoutDelayMs: number; // 0..250 ms jitter buffer target (0 = ultra-low latency)
  staticSaverEnabled: boolean;
  staticSaverFps: number;         // 5..30 fps during motionless reading (default 10)
  staticSaverBitratePct: number;  // 20..85 % of target bitrate when static (default 35)
  /* Game Soundshare & Audio Mix Studio */
  soundshareOpusBitrateKbps: number; // 64..510 kbps independent stereo soundshare bitrate
  soundshareMixVolumePct: number;    // 0..200 % receiver playback mix gain
  voiceDuckingPct: number;           // 0..80 % auto-duck game soundshare when peers speak
  customPresets: StreamingCustomPreset[];
}

export interface StreamingLimitImpactSummary {
  effectiveTargetMbps: number;
  effectivePeakMbps: number;
  effectiveMinMbps: number;
  sustainedUploadMbpsWithAudio: number;
  recommendedIspUploadMbps: number;
  estimatedGbPerHour: number;
  bitsPerPixel: number;
  bppQualityTier: 'reference' | 'high' | 'balanced' | 'starved';
  hdr10Ready: boolean;
  hdrEntailmentNote: string;
  congestionBehaviorNote: string;
  hourlyCapReachedInMinutes: number | null;
  clampedByHardUploadCap: boolean;
  ecoCapWarning: string | null;
}
