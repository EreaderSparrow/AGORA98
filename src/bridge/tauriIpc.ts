/* ==========================================================================
   NT98 — Dual-Mode Tauri v2 IPC Bridge & In-Browser Rust Protocol Simulator
   - When `window.__TAURI_INTERNALS__` is present: invokes native Rust commands
     via `@tauri-apps/api/core`.
   - When running standalone in Vite / browser (`dist/`): seamlessly executes
     a byte-accurate simulator of OpenMLS, SFrame, KeystrokeDatagramV1 (26B AAD
     + stateless 12B nonce + O(1) watermark drop), iroh-blobs 100GB+ zero-cache
     streaming, and UncappedMediaEngine.
   ========================================================================== */

import {
  APP_VERSION,
  type AppUpdateCheckResult,
  type CommittedMessageDto,
  type EphemeralTransferDescriptor,
  KEYSTROKE_DATACHANNEL_INIT,
  KEYSTROKE_WIRE,
  type KeystrokeDeltaEvent,
  type KeystrokeTransportStats,
  type KeystrokeWireDissection,
  type LocalRelaySetupStatus,
  MLS_EXPORTER_LABELS,
  type MediaTelemetrySnapshot,
  type MlsExporterPreviewSet,
  type PlatformMediaCapabilities,
  type RuntimeTelemetryDto,
  type SupportedPlatformTarget,
  type UncappedScreenShareConfig,
  type ViewportRenderReceipt,
} from '../types/nt98';
import { checkAppUpdate, setupLocalPrivateRelay } from './autoUpdater';

type TauriInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
let cachedTauriInvoke: TauriInvokeFn | null = null;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const internals =
    typeof window !== 'undefined'
      ? (window as unknown as { __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn } }).__TAURI_INTERNALS__
      : undefined;
  if (internals && typeof internals.invoke === 'function' && !cachedTauriInvoke) {
    try {
      const core = await import('@tauri-apps/api/core');
      if (typeof core.invoke === 'function') {
        cachedTauriInvoke = core.invoke as TauriInvokeFn;
      }
    } catch {
      return internals.invoke<T>(cmd, args);
    }
  }
  if (!cachedTauriInvoke) {
    try {
      const core = await import('@tauri-apps/api/core');
      if (typeof core.invoke === 'function') {
        cachedTauriInvoke = core.invoke as TauriInvokeFn;
      }
    } catch {
      if (internals && typeof internals.invoke === 'function') {
        return internals.invoke<T>(cmd, args);
      }
      throw new Error('Tauri invoke runtime unavailable');
    }
  }
  const fn = cachedTauriInvoke;
  if (!fn) {
    throw new Error('Tauri invoke runtime unavailable');
  }
  return fn<T>(cmd, args);
}

export const DESKTOP_MIN_WINDOW_WIDTH = 960;
export const DESKTOP_MIN_WINDOW_HEIGHT = 600;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
}

export function isAndroidPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  return ua.includes('android');
}

export function isMobilePlatform(): boolean {
  if (isAndroidPlatform()) return true;
  if (typeof window !== 'undefined') {
    try {
      const mobileParam = new URLSearchParams(window.location.search).get('mobile');
      if (mobileParam === '1' || mobileParam === 'true') return true;
      if (mobileParam === '0' || mobileParam === 'false') return false;
    } catch {
      /* ignore malformed URL */
    }
  }
  // Native Tauri desktop builds (Windows, macOS, Linux) must NEVER switch into the mobile shell!
  if (isTauriRuntime()) return false;
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  return /android|webos|blackberry|iemobile|opera mini|mobile/i.test(ua);
}

export function isMacOsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  const plat = (navigator.platform || '').toLowerCase();
  if (ua.includes('android')) return false;
  return ua.includes('mac') || plat.includes('mac');
}

function detectHostPlatform(): SupportedPlatformTarget {
  if (isAndroidPlatform()) return 'android';
  if (typeof navigator === 'undefined') return 'linux';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (isMacOsPlatform()) return 'macos';
  return 'linux';
}

function pseudoHashHex(seed: string, byteLen: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 5) | (c >>> 3)), 0x85ebca6b) >>> 0;
  }
  const out: string[] = [];
  for (let b = 0; b < byteLen; b++) {
    h1 = (Math.imul(h1 ^ b, 0x27d4eb2d) + h2) >>> 0;
    h2 = (Math.imul(h2 ^ h1, 0x165667b1) + 0x9e3779b9) >>> 0;
    out.push(((h1 ^ (h2 >>> 8)) & 0xff).toString(16).padStart(2, '0'));
  }
  return out.join('');
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function formatHms(ms: number = Date.now()): string {
  const d = new Date(ms);
  const hh = d.getHours().toString().padStart(2, '0');
  const mm = d.getMinutes().toString().padStart(2, '0');
  const ss = d.getSeconds().toString().padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function deriveSimulatedMlsExporters(epoch: number): MlsExporterPreviewSet {
  return {
    epoch,
    sframeBaseSecretHex: pseudoHashHex(`${MLS_EXPORTER_LABELS.SFRAME_V1}:${epoch}`, 32),
    keystrokeDgKeyHex: pseudoHashHex(`${MLS_EXPORTER_LABELS.KEYSTROKE_DG_V1}:${epoch}`, 32),
    p2pSwarmSecretHex: pseudoHashHex(`${MLS_EXPORTER_LABELS.P2P_SWARM_V1}:${epoch}`, 32),
    blindRoutingTagHex: pseudoHashHex(`${MLS_EXPORTER_LABELS.BLIND_ROUTE_V1}:${epoch}`, 16),
  };
}

/* ==========================================================================
   Byte-Exact `KeystrokeDatagramV1` Framing & Anti-Jitter Watermark Engine
   Transport: WebRTC SCTP DataChannel `{ ordered: false, maxRetransmits: 0 }`
   Header (26B AAD):
     [0]      u8   magic_ver = 0x98
     [1]      u8   flags
     [2..10]  u64  mls_epoch (BE)
     [10..14] u32  sender_leaf_index (BE)
     [14..22] u64  monotonic_seq (BE)
     [22..24] u16  cursor_pos (BE)
     [24..26] u16  utf8_len (BE)
   Stateless Nonce (12B): sender_leaf_index (4B BE) || monotonic_seq (8B BE)
   ========================================================================== */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class BrowserProtocolSimulator {
  public traySuspended = false;
  public closeToTrayEnabled = false;
  public alwaysOnTop = false;
  public blindRelayConnected = true;
  public localMonotonicSeq = 0;
  public channelEpochs = new Map<string, number>([
    ['general-console', 14],
    ['zero-copy-rust', 9],
    ['benchmarks-fps', 21],
    ['scrim-lobby', 6],
    ['config-dumps', 4],
    ['dm-cypher', 32],
    ['dm-kestrel-nullptr', 11],
  ]);

  public highWatermarks = new Map<string, number>();

  public keystrokeStats: KeystrokeTransportStats = {
    sent_datagrams: 42,
    received_datagrams: 118,
    dropped_stale_datagrams: 3,
    ordered: KEYSTROKE_DATACHANNEL_INIT.ordered,
    max_retransmits: KEYSTROKE_DATACHANNEL_INIT.maxRetransmits,
  };

  public lastWireDissection: KeystrokeWireDissection | null = null;

  public activeTransfers = new Map<string, EphemeralTransferDescriptor>();

  public activeDownloads = new Map<
    string,
    { fileName: string; destPath: string; totalBytes: number; writtenBytes: number }
  >();

  public mediaTelemetry: MediaTelemetrySnapshot = {
    active_stream: false,
    encoder_backend: 'Idle (Zero-Copy GPU Standby)',
    resolution_label: '2560x1440 (1440p)',
    target_fps: 144,
    encoded_fps: 0,
    bitrate_kbps: 0,
    opus_bitrate_kbps: 510,
    sframe_encrypted_frames: 0,
    estimated_cpu_pct: 0.21,
    estimated_ram_mb: 34.2,
  };

  constructor() {
    // Clean startup: zero fake pre-seeded transfers. Simulator transfers are only
    // created when `ipcStartEphemeralP2pOffer` is explicitly invoked.
  }

  public getEpoch(channelId: string): number {
    return this.channelEpochs.get(channelId) ?? 1;
  }

  public encodePacket(params: {
    channelId: string;
    senderLeaf: number;
    monotonicSeq: number;
    liveText: string;
    cursorPos: number;
    isBackspace: boolean;
    isCommitted: boolean;
  }): { wire: Uint8Array; dissection: KeystrokeWireDissection } {
    const mlsEpoch = this.getEpoch(params.channelId);
    const utf8Raw = encoder.encode(params.liveText);
    const utf8 = utf8Raw.slice(0, KEYSTROKE_WIRE.MAX_UTF8_BYTES);

    let flags = KEYSTROKE_WIRE.FLAG_ACTIVE_TYPING;
    const flagsDecoded: string[] = ['FLAG_ACTIVE_TYPING'];
    if (params.isBackspace) {
      flags |= KEYSTROKE_WIRE.FLAG_BACKSPACE_DELTA;
      flagsDecoded.push('FLAG_BACKSPACE_DELTA');
    }
    if (params.isCommitted) {
      flags |= KEYSTROKE_WIRE.FLAG_COMMIT_CLEAR;
      flagsDecoded.push('FLAG_COMMIT_CLEAR');
    }

    const totalLen =
      KEYSTROKE_WIRE.HEADER_AAD_BYTES + utf8.length + KEYSTROKE_WIRE.POLY1305_TAG_BYTES;
    const wire = new Uint8Array(totalLen);
    const view = new DataView(wire.buffer);

    view.setUint8(0, KEYSTROKE_WIRE.MAGIC_V1);
    view.setUint8(1, flags);
    view.setBigUint64(2, BigInt(mlsEpoch), false);
    view.setUint32(10, params.senderLeaf >>> 0, false);
    view.setBigUint64(14, BigInt(params.monotonicSeq), false);
    view.setUint16(22, params.cursorPos & 0xffff, false);
    view.setUint16(24, utf8.length & 0xffff, false);

    // Deterministic 12-byte stateless nonce: sender_leaf (4B BE) || monotonic_seq (8B BE)
    const nonce = new Uint8Array(KEYSTROKE_WIRE.NONCE_BYTES);
    const nonceView = new DataView(nonce.buffer);
    nonceView.setUint32(0, params.senderLeaf >>> 0, false);
    nonceView.setBigUint64(4, BigInt(params.monotonicSeq), false);

    // Keystream simulation keyed by (mlsEpoch, statelessNonce)
    const keySeed = `${mlsEpoch}:${bytesToHex(nonce)}`;
    const streamHex = pseudoHashHex(keySeed, Math.max(utf8.length, 16));
    for (let i = 0; i < utf8.length; i++) {
      const maskByte = parseInt(streamHex.slice((i * 2) % streamHex.length, ((i * 2) % streamHex.length) + 2), 16) || 0x5a;
      wire[KEYSTROKE_WIRE.HEADER_AAD_BYTES + i] = utf8[i] ^ maskByte;
    }

    // 16-byte Poly1305 tag over (26B AAD || ciphertext)
    const tagHex = pseudoHashHex(
      `poly1305:${bytesToHex(wire.subarray(0, KEYSTROKE_WIRE.HEADER_AAD_BYTES + utf8.length))}`,
      KEYSTROKE_WIRE.POLY1305_TAG_BYTES,
    );
    for (let t = 0; t < KEYSTROKE_WIRE.POLY1305_TAG_BYTES; t++) {
      wire[KEYSTROKE_WIRE.HEADER_AAD_BYTES + utf8.length + t] = parseInt(
        tagHex.slice(t * 2, t * 2 + 2),
        16,
      );
    }

    const aadHeaderHex = bytesToHex(wire.subarray(0, KEYSTROKE_WIRE.HEADER_AAD_BYTES));
    const ciphertextPreviewHex = bytesToHex(
      wire.subarray(
        KEYSTROKE_WIRE.HEADER_AAD_BYTES,
        KEYSTROKE_WIRE.HEADER_AAD_BYTES + Math.min(utf8.length, 24),
      ),
    );

    const dissection: KeystrokeWireDissection = {
      total_wire_bytes: totalLen,
      magic_hex: '0x98',
      flags_hex: `0x${flags.toString(16).padStart(2, '0')}`,
      flags_decoded: flagsDecoded,
      mls_epoch: mlsEpoch,
      sender_leaf: params.senderLeaf,
      monotonic_seq: params.monotonicSeq,
      cursor_pos: params.cursorPos,
      utf8_len: utf8.length,
      nonce_hex: bytesToHex(nonce),
      aad_header_hex: aadHeaderHex,
      ciphertext_preview_hex: ciphertextPreviewHex || '(0B commit-clear)',
      poly1305_tag_hex: tagHex,
    };

    this.lastWireDissection = dissection;
    return { wire, dissection };
  }

  public decodeInboundPacket(
    channelId: string,
    senderHandle: string,
    wire: Uint8Array,
  ): { accepted: true; event: KeystrokeDeltaEvent } | { accepted: false; droppedSeq: number; watermark: number } {
    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const magic = view.getUint8(0);
    if (magic !== KEYSTROKE_WIRE.MAGIC_V1) {
      throw new Error(`Invalid KeystrokeDatagramV1 magic: ${magic}`);
    }
    const flags = view.getUint8(1);
    const mlsEpoch = Number(view.getBigUint64(2, false));
    const senderLeaf = view.getUint32(10, false);
    const monotonicSeq = Number(view.getBigUint64(14, false));
    const cursorPos = view.getUint16(22, false);
    const utf8Len = view.getUint16(24, false);

    // O(1) Anti-Jitter Monotonic Watermark Check — ZERO Head-of-Line Blocking!
    const wmKey = `${channelId}:${senderLeaf}`;
    const currentWatermark = this.highWatermarks.get(wmKey) ?? 0;
    if (monotonicSeq <= currentWatermark) {
      this.keystrokeStats = {
        ...this.keystrokeStats,
        dropped_stale_datagrams: this.keystrokeStats.dropped_stale_datagrams + 1,
      };
      return { accepted: false, droppedSeq: monotonicSeq, watermark: currentWatermark };
    }
    this.highWatermarks.set(wmKey, monotonicSeq);

    const nonce = new Uint8Array(KEYSTROKE_WIRE.NONCE_BYTES);
    const nonceView = new DataView(nonce.buffer);
    nonceView.setUint32(0, senderLeaf >>> 0, false);
    nonceView.setBigUint64(4, BigInt(monotonicSeq), false);

    const keySeed = `${mlsEpoch}:${bytesToHex(nonce)}`;
    const streamHex = pseudoHashHex(keySeed, Math.max(utf8Len, 16));
    const plainBytes = new Uint8Array(utf8Len);
    for (let i = 0; i < utf8Len; i++) {
      const maskByte = parseInt(streamHex.slice((i * 2) % streamHex.length, ((i * 2) % streamHex.length) + 2), 16) || 0x5a;
      plainBytes[i] = wire[KEYSTROKE_WIRE.HEADER_AAD_BYTES + i] ^ maskByte;
    }

    this.keystrokeStats = {
      ...this.keystrokeStats,
      received_datagrams: this.keystrokeStats.received_datagrams + 1,
    };

    return {
      accepted: true,
      event: {
        channel_id: channelId,
        sender_leaf: senderLeaf,
        sender_handle: senderHandle,
        mls_epoch: mlsEpoch,
        monotonic_seq: monotonicSeq,
        live_text: decoder.decode(plainBytes),
        cursor_pos: cursorPos,
        is_backspace: (flags & KEYSTROKE_WIRE.FLAG_BACKSPACE_DELTA) !== 0,
        is_committed: (flags & KEYSTROKE_WIRE.FLAG_COMMIT_CLEAR) !== 0,
      },
    };
  }
}

export const protocolSim = new BrowserProtocolSimulator();

/* ==========================================================================
   12 Canonical Tauri v2 IPC Commands (Dual-Mode: Native Rust <-> Simulator)
   ========================================================================== */

export async function ipcGetRuntimeTelemetry(): Promise<RuntimeTelemetryDto> {
  if (isTauriRuntime()) {
    const raw = await invoke<Partial<RuntimeTelemetryDto> & Record<string, unknown>>(
      'get_runtime_telemetry',
    );
    return normalizeTelemetry(raw);
  }
  return buildSimTelemetry();
}

export async function ipcSetTraySuspensionMode(suspended: boolean): Promise<RuntimeTelemetryDto> {
  protocolSim.traySuspended = suspended;
  if (isTauriRuntime()) {
    const raw = await invoke<Partial<RuntimeTelemetryDto> & Record<string, unknown>>(
      'set_tray_suspension_mode',
      { suspended },
    );
    return normalizeTelemetry(raw);
  }
  return buildSimTelemetry();
}

export async function ipcSendKeystrokeDatagram(
  channelId: string,
  liveText: string,
  cursorPos: number,
  isBackspace: boolean,
  isCommitted: boolean,
): Promise<KeystrokeTransportStats> {
  if (isTauriRuntime()) {
    return await invoke<KeystrokeTransportStats>('send_keystroke_datagram', {
      channelId,
      liveText,
      cursorPos,
      isBackspace,
      isCommitted,
    });
  }

  protocolSim.localMonotonicSeq += 1;
  protocolSim.encodePacket({
    channelId,
    senderLeaf: 0,
    monotonicSeq: protocolSim.localMonotonicSeq,
    liveText,
    cursorPos,
    isBackspace,
    isCommitted,
  });
  protocolSim.keystrokeStats = {
    ...protocolSim.keystrokeStats,
    sent_datagrams: protocolSim.keystrokeStats.sent_datagrams + 1,
  };
  return protocolSim.keystrokeStats;
}

export async function ipcCommitEncryptedMessage(
  channelId: string,
  plaintext: string,
): Promise<CommittedMessageDto> {
  if (isTauriRuntime()) {
    return await invoke<CommittedMessageDto>('commit_encrypted_message', {
      channelId,
      plaintext,
    });
  }
  const now = Date.now();
  const epoch = protocolSim.getEpoch(channelId);
  return {
    message_id: `msg-${pseudoHashHex(`${channelId}:${now}:${plaintext}`, 8)}`,
    channel_id: channelId,
    sender_leaf: 0,
    sender_handle: 'operator',
    mls_epoch: epoch,
    plaintext,
    ciphertext_len: encoder.encode(plaintext).length + 28,
    committed_at_ms: now,
  };
}

export async function ipcAcknowledgeViewportRender(
  channelId: string,
  messageId: string,
  renderedAtMs: number,
  intersectionRatioBp: number = 8500,
): Promise<ViewportRenderReceipt> {
  const safeBp = Math.max(0, Math.min(10_000, Math.round(intersectionRatioBp)));
  if (isTauriRuntime()) {
    return await invoke<ViewportRenderReceipt>('acknowledge_viewport_render', {
      channelId,
      messageId,
      renderedAtMs,
      intersectionRatioBp: safeBp,
    });
  }
  if (safeBp < 8500) {
    throw new Error(`Viewport intersection ${safeBp}bp < 8500bp minimum`);
  }
  const epoch = protocolSim.getEpoch(channelId);
  return {
    message_id: messageId,
    channel_id: channelId,
    mls_epoch: epoch,
    reader_leaf_index: 1,
    reader_handle: 'cypher',
    rendered_at_ms: renderedAtMs,
    signature_hex: pseudoHashHex(`ed25519:${messageId}:${renderedAtMs}`, 32),
  };
}

export async function ipcRotateChannelMlsEpoch(channelId: string): Promise<number> {
  if (isTauriRuntime()) {
    const rustEpoch = await invoke<number>('rotate_channel_mls_epoch', {
      channelId,
    });
    protocolSim.channelEpochs.set(channelId, rustEpoch);
    return rustEpoch;
  }
  const nextEpoch = protocolSim.getEpoch(channelId) + 1;
  protocolSim.channelEpochs.set(channelId, nextEpoch);
  return nextEpoch;
}

export async function ipcGetPlatformMediaCapabilities(): Promise<PlatformMediaCapabilities> {
  if (isTauriRuntime()) {
    return await invoke<PlatformMediaCapabilities>('get_platform_media_capabilities');
  }
  const host = detectHostPlatform();
  if (host === 'windows') {
    return {
      os_name: 'Windows (DXGI + MediaFoundation / NVENC / AMF / QSV)',
      hw_encoders: ['AV1_NVENC', 'HEVC_NVENC', 'AV1_AMF', 'VP9_QSV'],
      zero_copy_capture_api: 'DXGI Desktop Duplication (ID3D11Texture2D Zero-Copy)',
      audio_loopback_api: 'WASAPI Process Loopback (AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS)',
      max_supported_fps: 360,
      supports_av1_hw: true,
      supports_opus_510k: true,
    };
  }
  if (host === 'macos') {
    return {
      os_name: 'macOS (ScreenCaptureKit + VideoToolbox Hardware Silicon)',
      hw_encoders: ['VideoToolbox_AV1_HW', 'VideoToolbox_HEVC_HW', 'VideoToolbox_VP9'],
      zero_copy_capture_api: 'ScreenCaptureKit -> IOSurface GPU Zero-Copy',
      audio_loopback_api: 'ScreenCaptureKit Per-App Audio (SCStreamConfiguration)',
      max_supported_fps: 240,
      supports_av1_hw: true,
      supports_opus_510k: true,
    };
  }
  if (host === 'android') {
    return {
      os_name: 'Android NDK (MediaCodec Surface + Oboe Low-Latency)',
      hw_encoders: ['MediaCodec_AV1_HW', 'MediaCodec_HEVC_HW', 'MediaCodec_VP9_HW'],
      zero_copy_capture_api: 'MediaProjection HardwareBuffer Zero-Copy',
      audio_loopback_api: 'AudioPlaybackCapture API (Android 10+)',
      max_supported_fps: 144,
      supports_av1_hw: true,
      supports_opus_510k: true,
    };
  }
  return {
    os_name: 'Linux (PipeWire DMA-BUF + Vulkan Video / VAAPI / NVENC)',
    hw_encoders: ['VulkanVideo_AV1', 'VAAPI_HEVC', 'NVENC_AV1', 'VAAPI_VP9'],
    zero_copy_capture_api: 'PipeWire Screencast -> DMA-BUF Zero-Copy',
    audio_loopback_api: 'PipeWire Per-Application Node Graph Capture',
    max_supported_fps: 360,
    supports_av1_hw: true,
    supports_opus_510k: true,
  };
}

export async function ipcConfigureUncappedScreenshare(
  config: UncappedScreenShareConfig,
): Promise<MediaTelemetrySnapshot> {
  const extCfg = config as UncappedScreenShareConfig & {
    captureBackend?: 'auto' | 'native_daemon' | 'webview_display_media';
    nativeTargetId?: string | null;
    audioTargetPid?: number | null;
  };
  if (
    extCfg &&
    (extCfg.captureBackend !== undefined ||
      extCfg.nativeTargetId !== undefined ||
      extCfg.audioTargetPid !== undefined ||
      typeof extCfg.audio_loopback === 'object')
  ) {
    const g = globalThis as unknown as {
      __NT98_NATIVE_CAPTURE_SELECTION__?: {
        captureBackend: 'auto' | 'native_daemon' | 'webview_display_media';
        nativeTargetId: string | null;
        audioTargetPid?: number | null;
      };
    };
    const prev = g.__NT98_NATIVE_CAPTURE_SELECTION__ ?? {
      captureBackend: 'auto' as const,
      nativeTargetId: null,
      audioTargetPid: null,
    };
    const loopbackPid =
      typeof extCfg.audio_loopback === 'object' &&
      extCfg.audio_loopback !== null &&
      'WindowsWasapiProcessLoopback' in extCfg.audio_loopback
        ? extCfg.audio_loopback.WindowsWasapiProcessLoopback.target_pid
        : undefined;
    const nextSel = {
      captureBackend:
        extCfg.captureBackend === 'native_daemon' ||
        extCfg.captureBackend === 'webview_display_media' ||
        extCfg.captureBackend === 'auto'
          ? extCfg.captureBackend
          : prev.captureBackend,
      nativeTargetId:
        extCfg.captureBackend === 'webview_display_media'
          ? null
          : extCfg.nativeTargetId !== undefined
            ? String(extCfg.nativeTargetId ?? '').trim() || null
            : prev.nativeTargetId,
      audioTargetPid:
        extCfg.audioTargetPid !== undefined
          ? extCfg.audioTargetPid
          : loopbackPid !== undefined
            ? loopbackPid
            : prev.audioTargetPid ?? null,
    };
    g.__NT98_NATIVE_CAPTURE_SELECTION__ = nextSel;
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      try {
        localStorage.setItem('nt98.native_capture.v1', JSON.stringify(nextSel));
      } catch {
        /* ignore storage quota */
      }
    }
  }
  if (isTauriRuntime()) {
    const snap = await invoke<MediaTelemetrySnapshot>('configure_uncapped_screenshare', {
      config,
    });
    protocolSim.mediaTelemetry = snap;
    return snap;
  }
  const codecName =
    config.codec === 'Av1Hw'
      ? 'HW AV1 (Zero-Copy SFrame)'
      : config.codec === 'HevcHw'
        ? 'HW H.265/HEVC (Zero-Copy SFrame)'
        : 'HW VP9 (Zero-Copy SFrame)';
  const effectiveFps = config.uncapped_vrr ? Math.max(config.fps, 240) : config.fps;
  const snap: MediaTelemetrySnapshot = {
    active_stream: true,
    encoder_backend: codecName,
    resolution_label: `${config.width}x${config.height}${config.uncapped_vrr ? ' [VRR UNCAPPED]' : ''}`,
    target_fps: effectiveFps,
    encoded_fps: Number((effectiveFps - 0.3).toFixed(1)),
    bitrate_kbps: config.target_bitrate_kbps,
    opus_bitrate_kbps: Math.round(config.opus.bitrate_bps / 1000),
    sframe_encrypted_frames: protocolSim.mediaTelemetry.sframe_encrypted_frames + effectiveFps,
    estimated_cpu_pct: config.zero_copy_gpu_capture ? 0.42 : 1.35,
    estimated_ram_mb: 39.6,
  };
  protocolSim.mediaTelemetry = snap;
  return snap;
}

export async function ipcStopUncappedScreenshare(): Promise<MediaTelemetrySnapshot> {
  if (isTauriRuntime()) {
    const snap = await invoke<MediaTelemetrySnapshot>('stop_uncapped_screenshare');
    protocolSim.mediaTelemetry = snap;
    return snap;
  }
  const snap: MediaTelemetrySnapshot = {
    ...protocolSim.mediaTelemetry,
    active_stream: false,
    encoder_backend: 'Idle (Zero-Copy GPU Standby)',
    encoded_fps: 0,
    bitrate_kbps: 0,
    estimated_cpu_pct: 0.21,
    estimated_ram_mb: 34.2,
  };
  protocolSim.mediaTelemetry = snap;
  return snap;
}

const SAMPLE_LARGE_FILES = [
  {
    name: 'sparse_128gb_bench.bin',
    gb: 128.0,
    path: '/Users/operator/Bench/sparse_128gb_bench.bin',
  },
  {
    name: 'capture_4k240_av1_lossless_raw.mkv',
    gb: 114.8,
    path: '/Users/operator/Captures/capture_4k240_av1_lossless_raw.mkv',
  },
  {
    name: 'quakecon_finals_4k144_master_prores.mov',
    gb: 148.2,
    path: 'D:\\NVMe_Captures\\quakecon_finals_4k144_master_prores.mov',
  },
  {
    name: 'open_weights_70b_fp16_verified_shard.tar',
    gb: 132.4,
    path: '/mnt/nvme0/datasets/open_weights_70b_fp16_verified_shard.tar',
  },
];
let sampleFileCursor = 0;

export async function ipcStartEphemeralP2pOffer(
  channelId: string,
  osSourcePath?: string,
): Promise<EphemeralTransferDescriptor> {
  const sample = SAMPLE_LARGE_FILES[sampleFileCursor % SAMPLE_LARGE_FILES.length];
  sampleFileCursor += 1;
  const chosenPath = osSourcePath || sample.path;

  if (isTauriRuntime()) {
    return await invoke<EphemeralTransferDescriptor>('start_ephemeral_p2p_offer', {
      channelId,
      osSourcePath: chosenPath,
    });
  }

  const epoch = protocolSim.getEpoch(channelId);
  const totalBytes = Math.round(sample.gb * 1024 * 1024 * 1024);
  const transferId = `iroh-bao-${pseudoHashHex(`${channelId}:${Date.now()}`, 4)}`;
  const desc: EphemeralTransferDescriptor = {
    transfer_id: transferId,
    channel_id: channelId,
    file_name: chosenPath.split(/[/\\]/).pop() || sample.name,
    total_bytes: totalBytes,
    chunk_size_bytes: 1048576,
    blake3_bao_root_hex: pseudoHashHex(`${chosenPath}:${epoch}:${transferId}`, 32),
    mls_epoch: epoch,
    active_peers: 5,
    transferred_bytes: Math.round(totalBytes * 0.08),
    throughput_mbps: 2120.4,
    direct_os_path: chosenPath,
    zero_app_cache: true,
    phase: 'ActiveSwarm',
  };
  protocolSim.activeTransfers.set(transferId, desc);
  return desc;
}

export async function ipcAbortEphemeralP2pTransfer(transferId: string): Promise<void> {
  // Instant Auto-Vanish Rule: purge immediately from memory store!
  protocolSim.activeTransfers.delete(transferId);
  if (isTauriRuntime()) {
    await invoke<void>('abort_ephemeral_p2p_transfer', {
      transferId,
    });
  }
}

export async function ipcListEphemeralTransfers(
  channelId: string,
): Promise<EphemeralTransferDescriptor[]> {
  if (isTauriRuntime()) {
    const list = await invoke<EphemeralTransferDescriptor[]>('list_ephemeral_transfers', {
      channelId,
    });
    return list.filter((t) => t.phase === 'ActiveSwarm' && t.transferred_bytes < t.total_bytes);
  }
  const result: EphemeralTransferDescriptor[] = [];
  for (const item of protocolSim.activeTransfers.values()) {
    if (item.channel_id === channelId && item.phase === 'ActiveSwarm') {
      result.push({ ...item });
    }
  }
  return result;
}

/* Simulator Helpers for Live Progress & Auto-Vanish */
export function simAdvanceTransfersTick(channelId: string): EphemeralTransferDescriptor[] {
  for (const [id, item] of protocolSim.activeTransfers.entries()) {
    const stepBytes = Math.round(item.total_bytes * 0.012);
    const nextBytes = item.transferred_bytes + stepBytes;
    if (nextBytes >= item.total_bytes) {
      // INSTANT AUTO-VANISH at 100.0%: delete from active map leaving zero trace!
      protocolSim.activeTransfers.delete(id);
    } else {
      protocolSim.activeTransfers.set(id, {
        ...item,
        transferred_bytes: nextBytes,
        throughput_mbps: Number((1780 + ((nextBytes / 1048576) % 420)).toFixed(1)),
      });
    }
  }
  const out: EphemeralTransferDescriptor[] = [];
  for (const item of protocolSim.activeTransfers.values()) {
    if (item.channel_id === channelId && item.phase === 'ActiveSwarm') {
      out.push({ ...item });
    }
  }
  return out;
}

export function simJumpTransferNearComplete(transferId: string): void {
  const existing = protocolSim.activeTransfers.get(transferId);
  if (!existing) return;
  protocolSim.activeTransfers.set(transferId, {
    ...existing,
    transferred_bytes: Math.floor(existing.total_bytes * 0.975),
  });
}

export function simCompleteTransferAndVanishNow(transferId: string): void {
  // Hitting 100.0% immediately transitions to CompletedVanished and purges from store
  protocolSim.activeTransfers.delete(transferId);
}

function buildSimTelemetry(): RuntimeTelemetryDto {
  const suspended = protocolSim.traySuspended;
  const streaming = protocolSim.mediaTelemetry.active_stream;
  const rustCoreMb = 18.4;
  const webviewMb = suspended ? 0.0 : streaming ? 21.2 : 15.8;
  const epoch = protocolSim.getEpoch('general-console');
  return {
    platform: detectHostPlatform(),
    ios_excluded_compile_guard: true,
    rss_memory_mb: Number((rustCoreMb + webviewMb).toFixed(1)),
    rust_core_mb: rustCoreMb,
    webview_mb: webviewMb,
    background_cpu_pct: suspended ? 0.08 : streaming ? 0.42 : 0.21,
    gpu_compositor_pct: suspended ? 0.0 : streaming ? 0.4 : 0.0,
    tray_suspended: suspended,
    active_mls_groups: 7,
    sframe_key_ring_epochs: [epoch, Math.max(1, epoch - 1), Math.max(1, epoch - 2)],
    blind_relay_connected: protocolSim.blindRelayConnected,
    zero_app_cache_bytes: 0,
  };
}

function normalizeTelemetry(
  raw: Partial<RuntimeTelemetryDto> & Record<string, unknown>,
): RuntimeTelemetryDto {
  const fallback = buildSimTelemetry();
  return {
    platform: (raw.platform as SupportedPlatformTarget) ?? fallback.platform,
    ios_excluded_compile_guard:
      typeof raw.ios_excluded_compile_guard === 'boolean'
        ? raw.ios_excluded_compile_guard
        : true,
    rss_memory_mb:
      typeof raw.rss_memory_mb === 'number'
        ? raw.rss_memory_mb
        : typeof raw.rss_mb === 'number'
          ? raw.rss_mb
          : fallback.rss_memory_mb,
    rust_core_mb: typeof raw.rust_core_mb === 'number' ? raw.rust_core_mb : fallback.rust_core_mb,
    webview_mb: typeof raw.webview_mb === 'number' ? raw.webview_mb : fallback.webview_mb,
    background_cpu_pct:
      typeof raw.background_cpu_pct === 'number'
        ? raw.background_cpu_pct
        : typeof raw.cpu_usage_pct === 'number'
          ? raw.cpu_usage_pct
          : fallback.background_cpu_pct,
    gpu_compositor_pct:
      typeof raw.gpu_compositor_pct === 'number'
        ? raw.gpu_compositor_pct
        : fallback.gpu_compositor_pct,
    tray_suspended:
      typeof raw.tray_suspended === 'boolean' ? raw.tray_suspended : fallback.tray_suspended,
    active_mls_groups:
      typeof raw.active_mls_groups === 'number'
        ? raw.active_mls_groups
        : fallback.active_mls_groups,
    sframe_key_ring_epochs: Array.isArray(raw.sframe_key_ring_epochs)
      ? (raw.sframe_key_ring_epochs as number[])
      : fallback.sframe_key_ring_epochs,
    blind_relay_connected:
      typeof raw.blind_relay_connected === 'boolean'
        ? raw.blind_relay_connected
        : fallback.blind_relay_connected,
    zero_app_cache_bytes: 0,
  };
}

/* ==========================================================================
   Phase 8 (v0.3.0) Tauri v2 IPC Commands — Auto-Updater & 1-Click Local Relay
   ========================================================================== */

export async function ipcCheckAppUpdate(
  currentVersion: string = APP_VERSION,
): Promise<AppUpdateCheckResult> {
  if (isTauriRuntime()) {
    const rustRes = await invoke<AppUpdateCheckResult>('check_app_update', {
      currentVersion,
    });
    if (rustRes && (rustRes.error === null || rustRes.error === undefined)) {
      return rustRes;
    }
    if (typeof rustRes?.error === 'string' && rustRes.error.includes('ANDROID_USE_FETCH_UPDATER')) {
      return checkAppUpdate(currentVersion);
    }
    if (rustRes) {
      return rustRes;
    }
  }
  return checkAppUpdate(currentVersion);
}

export async function ipcDownloadAndInstallUpdate(
  assetUrl: string,
  assetName: string,
  expectedSha256: string | null = null,
): Promise<{ ok: boolean; pathOrAction: string }> {
  if (isTauriRuntime()) {
    return await invoke<{ ok: boolean; pathOrAction: string }>('download_and_install_update', {
      assetUrl,
      assetName,
      expectedSha256,
    });
  }
  return {
    ok: false,
    pathOrAction: 'Native update installer requires Tauri runtime with SHA-256 verification',
  };
}

export async function ipcOneClickSetupLocalRelay(): Promise<LocalRelaySetupStatus> {
  if (isTauriRuntime()) {
    return await invoke<LocalRelaySetupStatus>('one_click_setup_local_relay');
  }
  return setupLocalPrivateRelay();
}

/* ==========================================================================
   Phase 10 (v0.5.0) Tauri v2 IPC & Multi-Window Controls
   ========================================================================== */

export async function ipcSetCloseToTrayEnabled(enabled: boolean): Promise<boolean> {
  const next = Boolean(enabled);
  if (isTauriRuntime()) {
    const rustVal = await invoke<boolean>('set_close_to_tray_enabled', { enabled: next });
    protocolSim.closeToTrayEnabled = Boolean(rustVal);
    return protocolSim.closeToTrayEnabled;
  }
  protocolSim.closeToTrayEnabled = next;
  return protocolSim.closeToTrayEnabled;
}

export async function ipcGetCloseToTrayEnabled(): Promise<boolean> {
  if (isTauriRuntime()) {
    const rustVal = await invoke<boolean>('get_close_to_tray_enabled');
    protocolSim.closeToTrayEnabled = Boolean(rustVal);
    return protocolSim.closeToTrayEnabled;
  }
  return protocolSim.closeToTrayEnabled;
}

export async function ipcQuitApplication(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await invoke<void>('quit_application');
      return;
    } catch {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().close();
        return;
      } catch {
        // Fall through
      }
    }
  }
  if (typeof window !== 'undefined' && typeof window.close === 'function') {
    try {
      window.close();
    } catch {
      // Browser top-level tabs may ignore programmatic window.close()
    }
  }
}

export async function ipcCloseCurrentWindow(): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
      return true;
    } catch {
      // Fall back to caller
    }
  }
  return false;
}

export async function ipcStartDragging(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().startDragging();
    } catch {
      // Ignore if capability or platform window drag unavailable
    }
  }
}

export async function ipcStartResizeDragging(
  direction:
    | 'East'
    | 'North'
    | 'NorthEast'
    | 'NorthWest'
    | 'South'
    | 'SouthEast'
    | 'SouthWest'
    | 'West' = 'SouthEast',
): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().startResizeDragging(direction);
    } catch {
      // Ignore if capability or platform resize drag unavailable
    }
  }
}

export async function ipcMinimizeWindow(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().minimize();
    } catch {
      // Ignore if capability/window unavailable
    }
  }
}

export async function ipcToggleMaximizeWindow(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().toggleMaximize();
      return;
    } catch {
      // Fall through to browser fullscreen fallback
    }
  }
  if (typeof document !== 'undefined') {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen?.();
      } else {
        await document.documentElement?.requestFullscreen?.();
      }
    } catch {
      // Ignore fullscreen gesture restriction
    }
  }
}

export async function ipcSetAlwaysOnTop(pinned: boolean): Promise<boolean> {
  const next = Boolean(pinned);
  protocolSim.alwaysOnTop = next;
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().setAlwaysOnTop(next);
      return next;
    } catch {
      // Fallback to tracked pin state
    }
  }
  return protocolSim.alwaysOnTop;
}

export async function ipcEnforceDesktopMinWindowSize(
  minWidth: number = DESKTOP_MIN_WINDOW_WIDTH,
  minHeight: number = DESKTOP_MIN_WINDOW_HEIGHT,
): Promise<void> {
  if (!isTauriRuntime() || isAndroidPlatform()) return;
  try {
    const { LogicalSize, getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    await win.setMinSize(new LogicalSize(minWidth, minHeight));
    const [phys, factor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    const logW = phys.width / Math.max(0.5, factor);
    const logH = phys.height / Math.max(0.5, factor);
    if (logW < minWidth || logH < minHeight) {
      await win.setSize(new LogicalSize(Math.max(minWidth, Math.round(logW)), Math.max(minHeight, Math.round(logH))));
    }
  } catch {
    // Rust setup hook already enforces LogicalSize min bounds on main window
  }
}

/* ==========================================================================
   Relay State Sync & Zero-Blob Native Positional P2P Download IPC Wrappers
   ========================================================================== */

export interface P2pDownloadTargetDto {
  transferId: string;
  fileName: string;
  destPath: string;
  totalBytes: number;
}

export interface P2pDownloadChunkResultDto {
  transferId: string;
  destPath: string;
  writtenBytes: number;
  offset: number;
  chunkBytes: number;
}

export interface P2pDownloadFinishDto {
  transferId: string;
  destPath: string;
  totalWrittenBytes: number;
  aborted: boolean;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]);
    }
  }
  return btoa(binary);
}

function estimateBase64DecodedLength(b64: string): number {
  const clean = b64.trim();
  if (!clean) return 0;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

export async function ipcSetRelayConnectionState(connected: boolean): Promise<RuntimeTelemetryDto> {
  const flag = Boolean(connected);
  protocolSim.blindRelayConnected = flag;
  if (isTauriRuntime()) {
    const raw = await invoke<Partial<RuntimeTelemetryDto> & Record<string, unknown>>(
      'set_relay_connection_state',
      { connected: flag },
    );
    return normalizeTelemetry(raw);
  }
  return buildSimTelemetry();
}

export async function ipcP2pOpenDownloadTarget(
  transferId: string,
  fileName: string,
  totalBytes: number = 0,
): Promise<P2pDownloadTargetDto> {
  const safeBytes = Math.max(0, Math.floor(totalBytes || 0));
  if (isTauriRuntime()) {
    const res = await invoke<P2pDownloadTargetDto>('p2p_open_download_target', {
      transferId,
      fileName,
      totalBytes: safeBytes,
    });
    protocolSim.activeDownloads.set(transferId, {
      fileName: res.fileName,
      destPath: res.destPath,
      totalBytes: res.totalBytes,
      writtenBytes: 0,
    });
    return res;
  }

  const safeName =
    fileName
      .trim()
      .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
      .replace(/^\.+|\.+$/g, '') || 'agora98-transfer.bin';
  const simDest = `Downloads/AGORA98/${safeName}`;
  protocolSim.activeDownloads.set(transferId, {
    fileName: safeName,
    destPath: simDest,
    totalBytes: safeBytes,
    writtenBytes: 0,
  });
  return {
    transferId,
    fileName: safeName,
    destPath: simDest,
    totalBytes: safeBytes,
  };
}

export async function ipcP2pWriteDownloadChunk(
  transferId: string,
  offset: number,
  chunk: Uint8Array | string,
): Promise<P2pDownloadChunkResultDto> {
  const safeOffset = Math.max(0, Math.floor(offset || 0));
  const chunkB64 = typeof chunk === 'string' ? chunk : uint8ToBase64(chunk);
  const byteLen = typeof chunk === 'string' ? estimateBase64DecodedLength(chunk) : chunk.byteLength;

  if (isTauriRuntime()) {
    const res = await invoke<P2pDownloadChunkResultDto>('p2p_write_download_chunk', {
      transferId,
      offset: safeOffset,
      chunkB64,
    });
    const entry = protocolSim.activeDownloads.get(transferId);
    if (entry) {
      entry.writtenBytes = res.writtenBytes;
    }
    return res;
  }

  const entry = protocolSim.activeDownloads.get(transferId);
  if (!entry) {
    throw new Error(`No open P2P download target for transferId '${transferId}'`);
  }
  entry.writtenBytes += byteLen;
  return {
    transferId,
    destPath: entry.destPath,
    writtenBytes: entry.writtenBytes,
    offset: safeOffset,
    chunkBytes: byteLen,
  };
}

export async function ipcP2pFinishDownload(
  transferId: string,
  abort: boolean = false,
): Promise<P2pDownloadFinishDto> {
  const isAbort = Boolean(abort);
  if (isTauriRuntime()) {
    try {
      return await invoke<P2pDownloadFinishDto>('p2p_finish_download', {
        transferId,
        abort: isAbort,
      });
    } finally {
      protocolSim.activeDownloads.delete(transferId);
    }
  }

  const entry = protocolSim.activeDownloads.get(transferId);
  protocolSim.activeDownloads.delete(transferId);
  return {
    transferId,
    destPath: entry?.destPath ?? '',
    totalWrittenBytes: entry?.writtenBytes ?? 0,
    aborted: isAbort,
  };
}

export async function ipcReadNativeIdentityVault(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const raw = await invoke<string | null>('read_native_identity_vault');
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
}

export async function ipcWriteNativeIdentityVault(payloadJson: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return await invoke<boolean>('write_native_identity_vault', {
    payloadJson,
  });
}

export async function ipcSetWindowClickThrough(
  windowLabel: string,
  ignore: boolean,
  alwaysOnTop?: boolean,
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const label = windowLabel.trim() || 'main';
  return await invoke<boolean>('set_window_click_through', {
    windowLabel: label,
    ignore: Boolean(ignore),
    ...(alwaysOnTop !== undefined ? { alwaysOnTop: Boolean(alwaysOnTop) } : {}),
  });
}

/* ==========================================================================
   Phase 11 (v0.5.5) — Native OS Screen/Window + Isolated Audio Capture Daemon
   & 2010 8GB-RAM Hardware Eco Profiler (Desktop Tauri Rust + Android Kotlin)
   ========================================================================== */

export interface NativeCaptureTargetDescriptor {
  id: string;
  kind: 'display' | 'window' | 'application' | string;
  title: string;
  appName: string;
  pid: number | null;
  width: number;
  height: number;
  supportsIsolatedAudio: boolean;
  supportsAudio?: boolean;
  backend: string;
}

export interface NativeCaptureSessionRequest {
  targetId: string;
  width: number;
  height: number;
  fps: number;
  captureVideo?: boolean;
  captureAudio: boolean;
  excludeSelfAudio?: boolean;
  audioTargetPid?: number | null;
  lowRamEcoMode?: boolean;
}

export interface NativeCaptureSessionInfo {
  sessionId: string;
  actualWidth: number;
  actualHeight: number;
  targetFps: number;
  audioActive: boolean;
  audioSampleRate: number;
  audioChannels: number;
  backend: string;
  note: string;
}

export interface NativeCapturePacket {
  status: 'frame' | 'unchanged' | 'pending' | 'stopped' | 'error' | string;
  frameSeq: number;
  width: number;
  height: number;
  format: 'rgba8' | 'bgra8' | 'jpeg' | 'bmp' | 'png' | string;
  dirtyRatioBp: number;
  frameBase64: string | null;
  audioPcmS16LeBase64: string | null;
  audioFrames: number;
  skippedStaticFrames: number;
  captureCpuUs: number;
}

export interface HardwareEcoProfile {
  totalRamMb: number;
  logicalCores: number;
  recommendedEcoMode: boolean;
  maxRecommendedDecodeFps: number;
  chatDomWindowSize: number;
}

interface Nt98AndroidCaptureBridge {
  listNativeCaptureTargetsJson?: () => string;
  startNativeScreenAudioCapture?: (
    width: number,
    height: number,
    fps: number,
    captureAudio: boolean,
  ) => string;
  pollNativeScreenAudioPacket?: (lastFrameSeq: number) => string;
  pollNativeScreenAudioOnlyPacket?: () => string;
  stopNativeScreenAudioCapture?: () => boolean;
  getHardwareEcoProfileJson?: () => string;
}

function getAndroidCaptureBridge(): Nt98AndroidCaptureBridge | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as {
    __NT98_ANDROID__?: Nt98AndroidCaptureBridge;
    window?: { __NT98_ANDROID__?: Nt98AndroidCaptureBridge };
  };
  const candidate = g.__NT98_ANDROID__ ?? g.window?.__NT98_ANDROID__;
  return candidate && typeof candidate === 'object' ? candidate : null;
}

export function isNativeCaptureRuntimeAvailable(): boolean {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.startNativeScreenAudioCapture === 'function') {
    return true;
  }
  return isTauriRuntime();
}

function normalizeTargetDescriptor(raw: unknown): NativeCaptureTargetDescriptor | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id ?? '').trim();
  if (!id) return null;
  const kind = String(r.kind ?? 'display').trim() || 'display';
  const title = String(r.title ?? id).trim() || id;
  const appName = String(r.appName ?? r.app_name ?? '').trim();
  const rawPid = r.pid;
  const pid = typeof rawPid === 'number' && Number.isFinite(rawPid) && rawPid > 0 ? Math.trunc(rawPid) : null;
  const width = Math.max(0, Math.trunc(Number(r.width ?? 0) || 0));
  const height = Math.max(0, Math.trunc(Number(r.height ?? 0) || 0));
  const supportsIsolatedAudio = Boolean(
    r.supportsIsolatedAudio ?? r.supports_isolated_audio ?? r.supportsAudio ?? false,
  );
  const backend = String(r.backend ?? 'NativeOS').trim() || 'NativeOS';
  return {
    id,
    kind,
    title,
    appName,
    pid,
    width,
    height,
    supportsIsolatedAudio,
    supportsAudio: supportsIsolatedAudio,
    backend,
  };
}

function normalizeCaptureSessionInfo(
  raw: unknown,
  req: NativeCaptureSessionRequest,
): NativeCaptureSessionInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.ok === false || r.status === 'error' || r.status === 'denied' || r.status === 'cancelled') {
    return null;
  }
  const sessionId = String(r.sessionId ?? r.session_id ?? '').trim();
  if (!sessionId) return null;
  return {
    sessionId,
    actualWidth: Math.max(2, Math.trunc(Number(r.actualWidth ?? r.actual_width ?? r.width ?? req.width) || req.width)),
    actualHeight: Math.max(
      2,
      Math.trunc(Number(r.actualHeight ?? r.actual_height ?? r.height ?? req.height) || req.height),
    ),
    targetFps: Math.max(1, Math.trunc(Number(r.targetFps ?? r.target_fps ?? r.fps ?? req.fps) || req.fps)),
    audioActive: Boolean(r.audioActive ?? r.audio_active ?? req.captureAudio),
    audioSampleRate: Math.max(
      8000,
      Math.trunc(Number(r.audioSampleRate ?? r.audio_sample_rate ?? 48000) || 48000),
    ),
    audioChannels: Math.max(1, Math.min(2, Math.trunc(Number(r.audioChannels ?? r.audio_channels ?? 2) || 2))),
    backend: String(r.backend ?? 'NativeCaptureDaemon').trim() || 'NativeCaptureDaemon',
    note: String(r.note ?? '').trim(),
  };
}

function normalizeCapturePacket(raw: unknown): NativeCapturePacket | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const status = String(r.status ?? 'unchanged').trim() || 'unchanged';
  const frameBase64Raw = r.frameBase64 ?? r.frame_base64;
  const audioBase64Raw =
    r.audioPcmS16LeBase64 ?? r.audio_pcm_s16_le_base64 ?? r.audio_pcm_s16le_base64;
  return {
    status,
    frameSeq: Math.max(0, Math.trunc(Number(r.frameSeq ?? r.frame_seq ?? 0) || 0)),
    width: Math.max(0, Math.trunc(Number(r.width ?? 0) || 0)),
    height: Math.max(0, Math.trunc(Number(r.height ?? 0) || 0)),
    format: String(r.format ?? 'rgba8').trim().toLowerCase() || 'rgba8',
    dirtyRatioBp: Math.max(0, Math.min(10_000, Math.trunc(Number(r.dirtyRatioBp ?? r.dirty_ratio_bp ?? 0) || 0))),
    frameBase64: typeof frameBase64Raw === 'string' && frameBase64Raw.length > 0 ? frameBase64Raw : null,
    audioPcmS16LeBase64: typeof audioBase64Raw === 'string' && audioBase64Raw.length > 0 ? audioBase64Raw : null,
    audioFrames: Math.max(0, Math.trunc(Number(r.audioFrames ?? r.audio_frames ?? 0) || 0)),
    skippedStaticFrames: Math.max(
      0,
      Math.trunc(Number(r.skippedStaticFrames ?? r.skipped_static_frames ?? 0) || 0),
    ),
    captureCpuUs: Math.max(0, Math.trunc(Number(r.captureCpuUs ?? r.capture_cpu_us ?? 0) || 0)),
  };
}

function buildBrowserFallbackEcoProfile(): HardwareEcoProfile {
  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { deviceMemory?: number })
      : undefined;
  const logicalCores = Math.max(1, Math.trunc(Number(nav?.hardwareConcurrency ?? 8) || 8));
  const memGb =
    typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory) && nav.deviceMemory > 0
      ? nav.deviceMemory
      : null;
  // W3C caps `navigator.deviceMemory` at 8 even on 64 GB desktops; treat >= 8 with > 4 cores as 16 GB+ modern hardware.
  const totalRamMb =
    memGb !== null && memGb < 8
      ? Math.round(memGb * 1024)
      : logicalCores <= 4
        ? 8192
        : 16384;
  const recommendedEcoMode = (memGb !== null ? memGb <= 4 : totalRamMb <= 8600) || logicalCores <= 4;
  return {
    totalRamMb,
    logicalCores,
    recommendedEcoMode,
    maxRecommendedDecodeFps: recommendedEcoMode ? 30 : 60,
    chatDomWindowSize: recommendedEcoMode ? 80 : 160,
  };
}

function normalizeHardwareEcoProfile(raw: unknown): HardwareEcoProfile {
  const fallback = buildBrowserFallbackEcoProfile();
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Record<string, unknown>;
  const totalRamMb = Math.max(
    512,
    Math.trunc(Number(r.totalRamMb ?? r.total_ram_mb ?? fallback.totalRamMb) || fallback.totalRamMb),
  );
  const logicalCores = Math.max(
    1,
    Math.trunc(Number(r.logicalCores ?? r.logical_cores ?? fallback.logicalCores) || fallback.logicalCores),
  );
  const recommendedEcoMode =
    typeof (r.recommendedEcoMode ?? r.recommended_eco_mode) === 'boolean'
      ? Boolean(r.recommendedEcoMode ?? r.recommended_eco_mode)
      : totalRamMb <= 8600 || logicalCores <= 4;
  return {
    totalRamMb,
    logicalCores,
    recommendedEcoMode,
    maxRecommendedDecodeFps: Math.max(
      10,
      Math.trunc(
        Number(r.maxRecommendedDecodeFps ?? r.max_recommended_decode_fps ?? (recommendedEcoMode ? 30 : 60)) ||
          (recommendedEcoMode ? 30 : 60),
      ),
    ),
    chatDomWindowSize: Math.max(
      40,
      Math.trunc(
        Number(r.chatDomWindowSize ?? r.chat_dom_window_size ?? (recommendedEcoMode ? 80 : 160)) ||
          (recommendedEcoMode ? 80 : 160),
      ),
    ),
  };
}

export async function ipcListNativeCaptureTargets(): Promise<NativeCaptureTargetDescriptor[]> {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.listNativeCaptureTargetsJson === 'function') {
    try {
      const parsed = JSON.parse(androidBridge.listNativeCaptureTargetsJson()) as unknown;
      if (Array.isArray(parsed)) {
        const list = parsed
          .map(normalizeTargetDescriptor)
          .filter((item): item is NativeCaptureTargetDescriptor => item !== null);
        if (list.length > 0) return list;
      }
    } catch {
      /* fall through to Tauri desktop invoke if available */
    }
  }
  if (isTauriRuntime()) {
    try {
      const rawList = await invoke<unknown[]>('list_native_capture_targets');
      if (Array.isArray(rawList)) {
        return rawList
          .map(normalizeTargetDescriptor)
          .filter((item): item is NativeCaptureTargetDescriptor => item !== null);
      }
    } catch {
      return [];
    }
  }
  return [];
}

async function awaitAndroidMediaProjectionConsent(
  androidBridge: Nt98AndroidCaptureBridge,
  pendingSessionId: string,
  req: NativeCaptureSessionRequest,
  timeoutMs = 30_000,
): Promise<NativeCaptureSessionInfo | null> {
  return new Promise<NativeCaptureSessionInfo | null>((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof globalThis.setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

    const cleanup = () => {
      if (pollTimer !== null) {
        globalThis.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        globalThis.clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('nt98:android-screen-capture-state', onCaptureState as EventListener);
      }
    };

    const finishResolve = (val: NativeCaptureSessionInfo | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const makeNotAllowedError = (msg: string): Error => {
      try {
        if (typeof DOMException === 'function') return new DOMException(msg, 'NotAllowedError');
      } catch {
        /* fallback */
      }
      const err = new Error(msg);
      err.name = 'NotAllowedError';
      return err;
    };

    const onCaptureState = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>)?.detail;
      if (!detail || typeof detail !== 'object') return;
      const st = String(detail.status ?? '').trim().toLowerCase();
      if (st === 'denied' || st === 'cancelled' || st === 'canceled' || detail.granted === false) {
        finishReject(makeNotAllowedError('Android MediaProjection screen capture permission denied'));
        return;
      }
      if (st === 'error' || detail.ok === false) {
        finishResolve(null);
        return;
      }
      if (st === 'active' || st === 'started' || st === 'granted' || st === 'ready' || detail.granted === true) {
        const normalized = normalizeCaptureSessionInfo(
          {
            sessionId: detail.sessionId ?? pendingSessionId,
            ...detail,
            backend: detail.backend ?? 'MediaProjection+AudioPlaybackCapture',
          },
          req,
        );
        if (normalized) {
          finishResolve(normalized);
        }
      }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('nt98:android-screen-capture-state', onCaptureState as EventListener);
    }

    if (typeof androidBridge.pollNativeScreenAudioPacket === 'function') {
      pollTimer = globalThis.setInterval(() => {
        try {
          const pktRaw = JSON.parse(androidBridge.pollNativeScreenAudioPacket!(0)) as Record<string, unknown> | null;
          if (!pktRaw || typeof pktRaw !== 'object') return;
          const st = String(pktRaw.status ?? '').trim().toLowerCase();
          if (st === 'denied' || st === 'cancelled') {
            finishReject(makeNotAllowedError('Android MediaProjection screen capture permission denied'));
            return;
          }
          if (st === 'frame' || st === 'unchanged' || st === 'active' || st === 'ready') {
            finishResolve(
              normalizeCaptureSessionInfo(
                {
                  sessionId: pktRaw.sessionId ?? pendingSessionId,
                  actualWidth: pktRaw.width ?? req.width,
                  actualHeight: pktRaw.height ?? req.height,
                  targetFps: req.fps,
                  audioActive: req.captureAudio,
                  audioSampleRate: 48000,
                  audioChannels: 2,
                  backend: 'MediaProjection+AudioPlaybackCapture',
                  note: 'Android MediaProjection + AudioPlaybackCapture active',
                },
                req,
              ),
            );
          }
        } catch {
          /* wait for user prompt response */
        }
      }, 150);
      (pollTimer as unknown as { unref?: () => void })?.unref?.();
    }

    timeoutTimer = globalThis.setTimeout(() => {
      finishResolve(null);
    }, timeoutMs);
    (timeoutTimer as unknown as { unref?: () => void })?.unref?.();
  });
}

export async function ipcStartNativeCaptureSession(
  req: NativeCaptureSessionRequest,
): Promise<NativeCaptureSessionInfo | null> {
  const normalizedReq = {
    targetId: String(req.targetId || 'display:primary').trim() || 'display:primary',
    width: Math.max(64, Math.trunc(Number(req.width) || 1920)),
    height: Math.max(64, Math.trunc(Number(req.height) || 1080)),
    fps: Math.max(1, Math.min(360, Math.trunc(Number(req.fps) || 60))),
    captureVideo: req.captureVideo ?? true,
    captureAudio: Boolean(req.captureAudio),
    excludeSelfAudio: req.excludeSelfAudio ?? true,
    audioTargetPid:
      typeof req.audioTargetPid === 'number' && Number.isFinite(req.audioTargetPid) && req.audioTargetPid > 0
        ? Math.trunc(req.audioTargetPid)
        : null,
    // Never silently clamp capture resolution to 720p30 unless caller explicitly requested `lowRamEcoMode: true`.
    lowRamEcoMode: Boolean(req.lowRamEcoMode ?? false),
  };

  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.startNativeScreenAudioCapture === 'function') {
    const rawStr = androidBridge.startNativeScreenAudioCapture(
      normalizedReq.width,
      normalizedReq.height,
      normalizedReq.fps,
      normalizedReq.captureAudio,
    );
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawStr) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const status = String(parsed.status ?? '').trim().toLowerCase();
    if (status === 'denied' || status === 'cancelled') {
      const err = new Error('Android MediaProjection permission denied');
      err.name = 'NotAllowedError';
      throw err;
    }
    if (status === 'pending_permission' || parsed.pending === true) {
      const pendingId = String(parsed.sessionId ?? 'android-mp-0').trim() || 'android-mp-0';
      return awaitAndroidMediaProjectionConsent(androidBridge, pendingId, normalizedReq);
    }
    return normalizeCaptureSessionInfo(
      {
        sessionId: parsed.sessionId ?? 'android-mp-active',
        ...parsed,
        backend: parsed.backend ?? 'MediaProjection+AudioPlaybackCapture',
      },
      normalizedReq,
    );
  }

  if (isTauriRuntime()) {
    try {
      const raw = await invoke<unknown>('start_native_capture_session', {
        config: normalizedReq,
      });
      return normalizeCaptureSessionInfo(raw, normalizedReq);
    } catch {
      return null;
    }
  }
  return null;
}

export interface NativeBinaryFramePacket {
  status: 'stopped' | 'pending_permission' | 'unchanged' | 'frame' | 'error';
  frameSeq: number;
  width: number;
  height: number;
  dirtyRatioBp: number;
  skippedStaticFrames: number;
  captureCpuUs: number;
  rgbaBytes: Uint8Array | null;
  error?: string;
}

export interface NativeBinaryAudioPacket {
  status: 'stopped' | 'pending_permission' | 'empty' | 'pcm';
  channels: number;
  sampleRate: number;
  audioFrames: number;
  pcmS16LeBytes: Uint8Array | null;
  pcmS16LeBase64: string | null;
}

function toUint8View(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]);
  return null;
}

/**
 * Zero-Base64 binary video frame IPC (`poll_native_capture_frame_bin`).
 * Parses the 32-byte LE `0x4E543938` header + raw RGBA8 slice without JSON or Base64 overhead.
 */
export async function ipcPollNativeCaptureFrameBin(
  sessionId: string,
  lastFrameSeq: number,
): Promise<NativeBinaryFramePacket | null> {
  if (!isTauriRuntime()) return null;
  const cleanId = String(sessionId ?? '').trim();
  if (!cleanId) return null;
  const safeSeq = Math.max(0, Math.trunc(Number(lastFrameSeq) || 0));
  try {
    const raw = await invoke<unknown>('poll_native_capture_frame_bin', {
      sessionId: cleanId,
      lastFrameSeq: safeSeq,
    });
    const bytes = toUint8View(raw);
    if (!bytes || bytes.byteLength < 32) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== 0x4e543938) return null;
    const statusCode = dv.getUint8(4);
    const dirtyRatioBp = dv.getUint16(6, true);
    const seqLo = dv.getUint32(8, true);
    const seqHi = dv.getUint32(12, true);
    const frameSeq = seqLo + seqHi * 4294967296;
    const width = dv.getUint32(16, true);
    const height = dv.getUint32(20, true);
    const skippedStaticFrames = dv.getUint32(24, true);
    const captureCpuUs = dv.getUint32(28, true);
    const status: NativeBinaryFramePacket['status'] =
      statusCode === 0
        ? 'stopped'
        : statusCode === 1
          ? 'pending_permission'
          : statusCode === 3
            ? 'frame'
            : 'unchanged';
    const rgbaBytes = status === 'frame' && bytes.byteLength > 32 ? bytes.subarray(32) : null;
    return {
      status,
      frameSeq,
      width,
      height,
      dirtyRatioBp,
      skippedStaticFrames,
      captureCpuUs,
      rgbaBytes,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (/unknown command|command .* not found|Tauri invoke runtime unavailable/i.test(msg)) {
      return null;
    }
    return {
      status: 'error',
      frameSeq: 0,
      width: 0,
      height: 0,
      dirtyRatioBp: 0,
      skippedStaticFrames: 0,
      captureCpuUs: 0,
      rgbaBytes: null,
      error: msg || 'Native binary capture frame poll failed',
    };
  }
}

/**
 * Lock-free 20ms independent audio-only IPC (`poll_native_audio_packet_bin` on desktop Tauri,
 * `pollNativeScreenAudioOnlyPacket` on Android) so stereo 48kHz audio NEVER stalls on video frames.
 */
export async function ipcPollNativeAudioPacketBin(
  sessionId: string,
): Promise<NativeBinaryAudioPacket | null> {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge) {
    if (typeof androidBridge.pollNativeScreenAudioOnlyPacket !== 'function') {
      return null;
    }
    try {
      const parsed = JSON.parse(androidBridge.pollNativeScreenAudioOnlyPacket()) as Record<
        string,
        unknown
      > | null;
      if (!parsed || typeof parsed !== 'object') return null;
      const stRaw = String(parsed.status ?? 'empty').toLowerCase();
      const b64Raw = parsed.audioPcmS16LeBase64;
      const audioFrames = Math.max(0, Math.trunc(Number(parsed.audioFrames ?? 0) || 0));
      const status: NativeBinaryAudioPacket['status'] =
        stRaw === 'stopped'
          ? 'stopped'
          : stRaw === 'pending_permission'
            ? 'pending_permission'
            : audioFrames > 0 && typeof b64Raw === 'string' && b64Raw.length > 0
              ? 'pcm'
              : 'empty';
      return {
        status,
        channels: 2,
        sampleRate: 48000,
        audioFrames,
        pcmS16LeBytes: null,
        pcmS16LeBase64:
          typeof b64Raw === 'string' && b64Raw.length > 0 ? b64Raw : null,
      };
    } catch {
      return null;
    }
  }

  if (!isTauriRuntime()) return null;
  const cleanId = String(sessionId ?? '').trim();
  if (!cleanId) return null;
  try {
    const raw = await invoke<unknown>('poll_native_audio_packet_bin', {
      sessionId: cleanId,
    });
    const bytes = toUint8View(raw);
    if (!bytes || bytes.byteLength < 16) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== 0x4e544155) return null;
    const statusCode = dv.getUint8(4);
    const channels = Math.max(1, Math.min(2, dv.getUint8(5) || 2));
    const sampleRate = dv.getUint32(8, true) || 48000;
    const audioFrames = dv.getUint32(12, true);
    const status: NativeBinaryAudioPacket['status'] =
      statusCode === 0 ? 'stopped' : statusCode === 2 && bytes.byteLength > 16 ? 'pcm' : 'empty';
    return {
      status,
      channels,
      sampleRate,
      audioFrames,
      pcmS16LeBytes: status === 'pcm' ? bytes.subarray(16) : null,
      pcmS16LeBase64: null,
    };
  } catch {
    return null;
  }
}

export async function ipcPollNativeCapturePacket(
  sessionId: string,
  lastFrameSeq: number,
): Promise<NativeCapturePacket | null> {
  const safeSeq = Math.max(0, Math.trunc(Number(lastFrameSeq) || 0));
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.pollNativeScreenAudioPacket === 'function') {
    try {
      const raw = JSON.parse(androidBridge.pollNativeScreenAudioPacket(safeSeq)) as unknown;
      return normalizeCapturePacket(raw);
    } catch {
      return null;
    }
  }
  if (isTauriRuntime()) {
    const cleanId = String(sessionId ?? '').trim();
    if (!cleanId) return null;
    try {
      const raw = await invoke<unknown>('poll_native_capture_packet', {
        sessionId: cleanId,
        lastFrameSeq: safeSeq,
      });
      return normalizeCapturePacket(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (/unknown command|command .* not found|Tauri invoke runtime unavailable/i.test(msg)) {
        return null;
      }
      return {
        status: 'error',
        frameSeq: 0,
        width: 0,
        height: 0,
        format: 'rgba8',
        dirtyRatioBp: 0,
        frameBase64: null,
        audioPcmS16LeBase64: null,
        audioFrames: 0,
        skippedStaticFrames: 0,
        captureCpuUs: 0,
      };
    }
  }
  return null;
}

export async function ipcStopNativeCaptureSession(sessionId: string): Promise<boolean> {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.stopNativeScreenAudioCapture === 'function') {
    try {
      return Boolean(androidBridge.stopNativeScreenAudioCapture());
    } catch {
      return false;
    }
  }
  if (isTauriRuntime()) {
    const cleanId = String(sessionId ?? '').trim();
    if (!cleanId) return false;
    try {
      return Boolean(
        await invoke<boolean>('stop_native_capture_session', {
          sessionId: cleanId,
        }),
      );
    } catch {
      return false;
    }
  }
  return false;
}

export async function ipcStopAllNativeCaptureSessions(): Promise<number> {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.stopNativeScreenAudioCapture === 'function') {
    try {
      return androidBridge.stopNativeScreenAudioCapture() ? 1 : 0;
    } catch {
      return 0;
    }
  }
  if (isTauriRuntime()) {
    try {
      return Number(await invoke<number>('stop_all_native_capture_sessions')) || 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

export interface NativeTargetThumbnailResult {
  targetId: string;
  width: number;
  height: number;
  rgbaBase64?: string;
  dataUrl?: string;
}

/**
 * Captures a lightweight single-frame preview thumbnail for a native display/window target
 * so the built-in NT98 source picker shows live visual cards without invoking Edge WebView2's OS picker.
 */
export async function ipcCaptureNativeTargetThumbnail(
  targetId: string,
  maxWidth = 320,
  maxHeight = 180,
): Promise<NativeTargetThumbnailResult | null> {
  if (!isTauriRuntime()) return null;
  const cleanId = String(targetId ?? '').trim();
  if (!cleanId) return null;
  try {
    const raw = await invoke<unknown>('capture_native_target_thumbnail_bin', {
      targetId: cleanId,
      maxWidth: Math.max(64, Math.min(640, Math.round(maxWidth))),
      maxHeight: Math.max(36, Math.min(360, Math.round(maxHeight))),
    });
    const bytes = toUint8View(raw);
    if (!bytes || bytes.byteLength <= 16) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Magic: "NTTH" = 0x4854544E LE
    if (dv.getUint32(0, true) !== 0x4854544e) return null;
    const width = dv.getUint32(4, true);
    const height = dv.getUint32(8, true);
    const rgba = bytes.subarray(16);
    if (width === 0 || height === 0 || rgba.byteLength < width * height * 4) return null;
    let dataUrl: string | undefined;
    if (typeof document !== 'undefined') {
      const cv = document.createElement('canvas');
      cv.width = width;
      cv.height = height;
      const ctx = cv.getContext('2d');
      if (ctx) {
        const img = ctx.createImageData(width, height);
        img.data.set(rgba.subarray(0, width * height * 4));
        ctx.putImageData(img, 0, 0);
        dataUrl = cv.toDataURL('image/jpeg', 0.72);
      }
      cv.width = 0;
      cv.height = 0;
    }
    return { targetId: cleanId, width, height, dataUrl };
  } catch {
    return null;
  }
}

export interface CallTelemetryDiskResult {
  ok: boolean;
  path: string;
  totalBytes: number;
  lines?: string[];
}

export async function ipcAppendCallTelemetryLog(lines: string[]): Promise<CallTelemetryDiskResult> {
  if (!isTauriRuntime() || !Array.isArray(lines) || lines.length === 0) {
    return { ok: false, path: '', totalBytes: 0 };
  }
  try {
    const res = await invoke<{ ok: boolean; path: string; total_bytes: number }>(
      'append_call_telemetry_log',
      { lines },
    );
    return {
      ok: Boolean(res?.ok),
      path: String(res?.path ?? ''),
      totalBytes: Number(res?.total_bytes ?? 0) || 0,
    };
  } catch {
    return { ok: false, path: '', totalBytes: 0 };
  }
}

export async function ipcReadCallTelemetryLog(
  maxLines = 500,
): Promise<CallTelemetryDiskResult> {
  if (!isTauriRuntime()) {
    return { ok: false, path: '', totalBytes: 0, lines: [] };
  }
  try {
    const res = await invoke<{ path: string; total_bytes: number; lines: string[] }>(
      'read_call_telemetry_log',
      { maxLines: Math.max(1, Math.min(5000, Math.round(maxLines))) },
    );
    return {
      ok: true,
      path: String(res?.path ?? ''),
      totalBytes: Number(res?.total_bytes ?? 0) || 0,
      lines: Array.isArray(res?.lines) ? res.lines : [],
    };
  } catch {
    return { ok: false, path: '', totalBytes: 0, lines: [] };
  }
}

export async function ipcClearCallTelemetryLog(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return Boolean(await invoke<boolean>('clear_call_telemetry_log'));
  } catch {
    return false;
  }
}

export async function ipcGetHardwareEcoProfile(): Promise<HardwareEcoProfile> {
  const androidBridge = getAndroidCaptureBridge();
  if (androidBridge && typeof androidBridge.getHardwareEcoProfileJson === 'function') {
    try {
      const raw = JSON.parse(androidBridge.getHardwareEcoProfileJson()) as unknown;
      return normalizeHardwareEcoProfile(raw);
    } catch {
      /* fall through */
    }
  }
  if (isTauriRuntime()) {
    try {
      const raw = await invoke<unknown>('get_hardware_eco_profile');
      return normalizeHardwareEcoProfile(raw);
    } catch {
      return buildBrowserFallbackEcoProfile();
    }
  }
  return buildBrowserFallbackEcoProfile();
}

if (typeof globalThis !== 'undefined') {
  (
    globalThis as unknown as {
      __NT98_LIST_NATIVE_CAPTURE_TARGETS__?: typeof ipcListNativeCaptureTargets;
      __NT98_GET_HARDWARE_ECO_PROFILE__?: typeof ipcGetHardwareEcoProfile;
    }
  ).__NT98_LIST_NATIVE_CAPTURE_TARGETS__ = ipcListNativeCaptureTargets;
  (
    globalThis as unknown as {
      __NT98_GET_HARDWARE_ECO_PROFILE__?: typeof ipcGetHardwareEcoProfile;
    }
  ).__NT98_GET_HARDWARE_ECO_PROFILE__ = ipcGetHardwareEcoProfile;
}
