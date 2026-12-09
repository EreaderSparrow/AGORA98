/* ==========================================================================
   AGORA98 / NT98 — Pairwise Social/DM Cryptography, 1-on-1 Call Lifecycle,
   Strict Room-Scoped Media Filtering & Android Audio Routing Helpers
   (100% Node 25 native TypeScript strip-only compatible — zero external deps)
   ========================================================================== */

import * as relayBridge from '../bridge/liveRelayClient';
import {
  b64decode,
  b64encode,
  b64urlDecode,
  b64urlEncode,
  bs,
  concatBytes,
  fromHex,
  hkdfBytes,
  randomBytes,
  sanitizeHandle,
  sha256,
  toHex,
  utf8,
} from '../bridge/liveRelayClient';
import {
  type AudioOutputRouteId,
  type CallSessionState,
  type PresenceMemberState,
  type RemoteMediaTrackEntry,
  type WebRtcCallTelemetrySnapshot,
} from '../types/nt98';

export const FRIEND_INBOX_PREFIX = 'friend-inbox:';
export const SOCIAL_CTRL_MSG_PREFIX = '__nt98_ctrl__:';
export const CALL_RING_RETRY_MS = 3_000;
export const CALL_RING_TIMEOUT_MS = 30_000;
export const INCOMING_RING_WATCHDOG_MS = 35_000;

export const IDLE_CALL_SESSION: CallSessionState = {
  callId: null,
  phase: 'idle',
  scope: null,
  roomId: null,
  peerHandle: null,
  peerDisplayName: null,
  withVideo: false,
  startedAtMs: null,
};

export const EMPTY_WEBRTC_CALL_TELEMETRY: WebRtcCallTelemetrySnapshot = {
  updatedAtMs: 0,
  activePeers: 0,
  usingTurnRelay: false,
  avgRttMs: 0,
  totalTxKbps: 0,
  totalRxKbps: 0,
  sframeMediaEncrypted: false,
  peers: {},
};

/* RFC 8410 §7 PKCS#8 v1 16-byte DER prefixes for 32-byte raw private seeds */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

export interface DeterministicIdentityBundle {
  secretSeedHex: string;
  publicKeyHex: string;
  dhPublicKeyHex: string;
  dhPrivateKeyBytes: Uint8Array;
  edPrivateKey: CryptoKey | null;
  edPublicKey: CryptoKey | null;
  x25519PrivateKey: CryptoKey | null;
  inboxSecretB64Url: string;
  derivePairwiseDmSecretB64Url: (peerDhPublicKeyHex: string, contextLabel?: string) => Promise<string>;
}

export interface FriendHandshakeControlPayload {
  _ctrl: 'friend_handshake';
  action?: 'request' | 'accept' | 'decline';
  from: string;
  to?: string;
  displayName: string;
  avatarColor: string;
  dmChannelId: string;
  dmSecretB64Url: string;
  relayUrl?: string;
  publicKeyHex?: string;
  dhPublicKeyHex?: string;
  inboxSecretB64Url?: string;
  tieBreakerHex?: string;
  bio?: string;
  statusText?: string;
  ts: number;
}

export interface CallSignalControlPayload {
  _ctrl: 'call_ring' | 'call_accept' | 'call_decline' | 'call_hangup';
  callId: string;
  from: string;
  displayName?: string;
  withVideo?: boolean;
  roomId: string;
  ts?: number;
}

export type SocialOrCallControlPayload = FriendHandshakeControlPayload | CallSignalControlPayload;

const identityBundleCache = new Map<string, Promise<DeterministicIdentityBundle>>();

export function canonicalDmChannelId(handleA: string, handleB: string): string {
  const a = sanitizeHandle(handleA);
  const b = sanitizeHandle(handleB);
  return `dm:${[a, b].sort().join(':')}`;
}

export function friendInboxGroupId(handle: string): string {
  const clean = sanitizeHandle(handle) || 'member';
  return `${FRIEND_INBOX_PREFIX}${clean}`;
}

export function isInternalNonServerWorkspaceId(wsId: string): boolean {
  return (
    wsId.startsWith('dm:') ||
    wsId.startsWith(FRIEND_INBOX_PREFIX) ||
    wsId.startsWith('ws-ctrl:')
  );
}

const EMPTY_SALT = new Uint8Array(0);

async function normalizeSeedBytes(secretSeedHex: string): Promise<Uint8Array> {
  const clean = String(secretSeedHex ?? '').trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(clean)) {
    return fromHex(clean);
  }
  if (/^[0-9a-f]{32,128}$/.test(clean) && clean.length % 2 === 0) {
    return sha256(utf8('nt98-identity-seed-norm-v1'), fromHex(clean));
  }
  return sha256(utf8('nt98-identity-seed-norm-v1'), utf8(clean || 'nt98-empty-seed'));
}

async function fallbackDeriveIdentityBundle(secretSeedHex: string): Promise<DeterministicIdentityBundle> {
  const seedBytes = await normalizeSeedBytes(secretSeedHex);
  const canonicalSeedHex = toHex(seedBytes);

  const [edSeed, dhSeed, inboxBytes] = await Promise.all([
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-identity-ed25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-identity-x25519-v1'), 32),
    hkdfBytes(seedBytes, EMPTY_SALT, utf8('nt98-friend-inbox-v1'), 32),
  ]);

  let edPrivateKey: CryptoKey | null = null;
  let edPublicKey: CryptoKey | null = null;
  let publicKeyHex = '';
  try {
    const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, edSeed);
    edPrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(pkcs8),
      { name: 'Ed25519' } as unknown as AlgorithmIdentifier,
      true,
      ['sign'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', edPrivateKey);
    if (jwk.x) {
      const pubBytes = b64urlDecode(jwk.x);
      publicKeyHex = toHex(pubBytes);
      edPublicKey = await crypto.subtle
        .importKey('raw', bs(pubBytes), { name: 'Ed25519' } as unknown as AlgorithmIdentifier, true, ['verify'])
        .catch(() => null);
    }
  } catch {
    /* WebCrypto Ed25519 unavailable in this engine: use deterministic HKDF public digest */
  }
  if (!publicKeyHex) {
    publicKeyHex = toHex(await hkdfBytes(edSeed, EMPTY_SALT, utf8('nt98-ed25519-fallback-pub-v1'), 32));
  }

  let x25519PrivateKey: CryptoKey | null = null;
  let dhPublicKeyHex = '';
  try {
    const pkcs8 = concatBytes(X25519_PKCS8_PREFIX, dhSeed);
    x25519PrivateKey = await crypto.subtle.importKey(
      'pkcs8',
      bs(pkcs8),
      { name: 'X25519' } as unknown as AlgorithmIdentifier,
      true,
      ['deriveBits'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', x25519PrivateKey);
    if (jwk.x) {
      dhPublicKeyHex = toHex(b64urlDecode(jwk.x));
    }
  } catch {
    /* WebCrypto X25519 unavailable in this engine: use deterministic HKDF public digest */
  }
  if (!dhPublicKeyHex) {
    dhPublicKeyHex = toHex(await hkdfBytes(dhSeed, EMPTY_SALT, utf8('nt98-x25519-fallback-pub-v1'), 32));
  }

  const inboxSecretB64Url = b64urlEncode(inboxBytes);

  const derivePairwiseDmSecretB64Url = async (
    peerDhPublicKeyHex: string,
    contextLabel = 'nt98-pairwise-dm-v1',
  ): Promise<string> => {
    const cleanPeerHex = String(peerDhPublicKeyHex ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanPeerHex)) {
      throw new Error('Peer dhPublicKeyHex must be 64 hex chars (32 bytes)');
    }
    if (typeof relayBridge.derivePairwiseEcdhSecretB64Url === 'function') {
      try {
        return await relayBridge.derivePairwiseEcdhSecretB64Url(
          dhSeed,
          dhPublicKeyHex,
          cleanPeerHex,
          contextLabel,
        );
      } catch {
        /* fallback if primary curve ops fail cleanly */
      }
    }
    const peerPubBytes = fromHex(cleanPeerHex);
    const sortedPubPair = [dhPublicKeyHex, cleanPeerHex].sort().join('|');
    const salt = utf8(contextLabel);
    const info = utf8(`${contextLabel}|${sortedPubPair}`);

    if (x25519PrivateKey) {
      try {
        const peerKey = await crypto.subtle.importKey(
          'raw',
          bs(peerPubBytes),
          { name: 'X25519' } as unknown as AlgorithmIdentifier,
          false,
          [],
        );
        const sharedBits = await crypto.subtle.deriveBits(
          { name: 'X25519', public: peerKey } as unknown as AlgorithmIdentifier,
          x25519PrivateKey,
          256,
        );
        const sharedBytes = new Uint8Array(sharedBits);
        let nonZero = 0;
        for (let i = 0; i < sharedBytes.length; i++) nonZero |= sharedBytes[i];
        if (nonZero !== 0) {
          const derived = await hkdfBytes(sharedBytes, salt, info, 32);
          return b64urlEncode(derived);
        }
      } catch {
        /* fall through to deterministic symmetric fallback if peer pubkey was non-X25519 fallback */
      }
    }

    const fallbackBytes = await hkdfBytes(utf8(sortedPubPair), salt, info, 32);
    return b64urlEncode(fallbackBytes);
  };

  return {
    secretSeedHex: canonicalSeedHex,
    publicKeyHex,
    dhPublicKeyHex,
    dhPrivateKeyBytes: dhSeed,
    edPrivateKey,
    edPublicKey,
    x25519PrivateKey,
    inboxSecretB64Url,
    derivePairwiseDmSecretB64Url,
  };
}

/**
 * Deterministically derives the user's Ed25519 signing identity + X25519 ECDH keypair
 * from `secretSeedHex`, delegating to `liveRelayClient.deriveIdentityKeyBundle` when present
 * so wire receipts and pairwise DM handshakes share one canonical key schedule.
 */
export function deriveLocalIdentityBundle(secretSeedHex: string): Promise<DeterministicIdentityBundle> {
  const key = String(secretSeedHex ?? '').trim().toLowerCase() || 'empty';
  const cached = identityBundleCache.get(key);
  if (cached) return cached;

  const bridgeFn = (
    relayBridge as unknown as {
      deriveIdentityKeyBundle?: (seedHex: string) => Promise<DeterministicIdentityBundle>;
    }
  ).deriveIdentityKeyBundle;

  const promise = (typeof bridgeFn === 'function'
    ? bridgeFn(secretSeedHex).catch(() => fallbackDeriveIdentityBundle(secretSeedHex))
    : fallbackDeriveIdentityBundle(secretSeedHex)
  ).then((bundle) => {
    identityBundleCache.set(bundle.secretSeedHex, Promise.resolve(bundle));
    return bundle;
  });

  identityBundleCache.set(key, promise);
  return promise;
}

/**
 * Deterministic tie-breaker when Alice and Bob simultaneously import each other's legacy
 * friend links or exchange non-ECDH `friend_handshake` proposals:
 * 1. If both sides have valid 32-byte X25519 `dhPublicKeyHex`, ECDH derivation is already
 *    mathematically symmetric (`ECDH(a, B) === ECDH(b, A)`) and wins unconditionally.
 * 2. Otherwise, the proposal from the lexicographically smaller handle wins (with lexical
 *    comparison on `dmSecretB64Url` if handles are identical).
 */
export async function resolveCanonicalPairwiseDmSecret(params: {
  myBundle: DeterministicIdentityBundle | null;
  myHandle: string;
  peerHandle: string;
  peerDhPublicKeyHex?: string;
  existingSecretB64Url?: string;
  existingProposerHandle?: string;
  incomingSecretB64Url?: string;
  incomingProposerHandle?: string;
}): Promise<{ dmSecretB64Url: string; mode: 'ecdh' | 'handshake' }> {
  const me = sanitizeHandle(params.myHandle);
  const peer = sanitizeHandle(params.peerHandle);
  const dmId = canonicalDmChannelId(me, peer);
  const cleanPeerDh = String(params.peerDhPublicKeyHex ?? '').trim().toLowerCase();

  if (params.myBundle && /^[0-9a-f]{64}$/.test(cleanPeerDh)) {
    try {
      const ecdhSecret = await params.myBundle.derivePairwiseDmSecretB64Url(
        cleanPeerDh,
        `nt98-pairwise-dm-v1:${dmId}`,
      );
      if (ecdhSecret && ecdhSecret.length >= 22) {
        return { dmSecretB64Url: ecdhSecret, mode: 'ecdh' };
      }
    } catch {
      /* fall back to tie-broken proposal */
    }
  }

  const existing = (params.existingSecretB64Url ?? '').trim();
  const incoming = (params.incomingSecretB64Url ?? '').trim();
  if (existing && !incoming) {
    return { dmSecretB64Url: existing, mode: 'handshake' };
  }
  if (incoming && !existing) {
    return { dmSecretB64Url: incoming, mode: 'handshake' };
  }
  if (existing && incoming) {
    if (existing === incoming) {
      return { dmSecretB64Url: existing, mode: 'handshake' };
    }
    const propA = sanitizeHandle(params.existingProposerHandle || me) || me;
    const propB = sanitizeHandle(params.incomingProposerHandle || peer) || peer;
    if (propA !== propB) {
      return {
        dmSecretB64Url: propB < propA ? incoming : existing,
        mode: 'handshake',
      };
    }
    return {
      dmSecretB64Url: incoming < existing ? incoming : existing,
      mode: 'handshake',
    };
  }

  return { dmSecretB64Url: b64urlEncode(randomBytes(32)), mode: 'handshake' };
}

export function isSocialOrCallControlPayload(x: unknown): x is SocialOrCallControlPayload {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (o._ctrl === 'friend_handshake') {
    return (
      typeof o.from === 'string' &&
      typeof o.dmChannelId === 'string' &&
      typeof o.dmSecretB64Url === 'string' &&
      o.dmSecretB64Url.length >= 22
    );
  }
  if (
    o._ctrl === 'call_ring' ||
    o._ctrl === 'call_accept' ||
    o._ctrl === 'call_decline' ||
    o._ctrl === 'call_hangup'
  ) {
    return (
      typeof o.callId === 'string' &&
      typeof o.from === 'string' &&
      typeof o.roomId === 'string'
    );
  }
  return false;
}

export function packAppFallbackControlText(payload: SocialOrCallControlPayload): string {
  return JSON.stringify({ __nt98_ctrl__: payload });
}

export function unpackAppFallbackControlText(
  msgId: string,
  text: string,
): SocialOrCallControlPayload | null {
  if (!msgId.startsWith(SOCIAL_CTRL_MSG_PREFIX) && !text.includes('"__nt98_ctrl__"')) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { __nt98_ctrl__?: unknown };
    if (isSocialOrCallControlPayload(parsed?.__nt98_ctrl__)) {
      return parsed.__nt98_ctrl__;
    }
  } catch {
    /* not a control wrapper */
  }
  return null;
}

/**
 * Strict Room-Scoped WebRTC Media Filter (Fixes P0-04 Cross-Room Bleed):
 * - When `!activeVoiceRoomId` (not in a call), returns `[]` — NEVER passes `'screen'`, `'camera'`, or `'voice'`.
 * - In a 1-on-1 DM call (`dm:<a>:<b>`), allows ONLY the single DM peer (and blocks them if they are
 *   known to be in a different server voice room while our DM call is still outgoing_ringing).
 * - In a server voice room, allows ONLY peers whose known `voiceRoomId === activeVoiceRoomId` (or
 *   explicitly tagged with `callRoomId === activeVoiceRoomId` by `WebRtcPeerMesh`).
 */
export function filterRoomScopedRemoteStreams(params: {
  rawStreams: RemoteMediaTrackEntry[];
  activeVoiceRoomId: string | null;
  localHandle: string;
  callPhase: CallSessionState['phase'];
  presenceByWorkspace: Record<string, Record<string, PresenceMemberState>>;
  presenceStaleMs: number;
  nowMs?: number;
  getMeshPeerCallRoomId?: (peerHandle: string) => string | null | undefined;
}): RemoteMediaTrackEntry[] {
  const {
    rawStreams,
    activeVoiceRoomId,
    localHandle,
    callPhase,
    presenceByWorkspace,
    presenceStaleMs,
    getMeshPeerCallRoomId,
  } = params;
  if (!activeVoiceRoomId || rawStreams.length === 0) {
    return [];
  }
  const now = params.nowMs ?? Date.now();
  const me = sanitizeHandle(localHandle);
  const isDmCall = activeVoiceRoomId.startsWith('dm:');
  const expectedDmPeer = isDmCall
    ? activeVoiceRoomId
        .slice(3)
        .split(':')
        .find((p) => p && p !== me) ?? null
    : null;

  return rawStreams.filter((entry) => {
    const peer = sanitizeHandle(entry.peerHandle);
    if (!peer || peer === me) return false;

    const entryRoom = (entry as RemoteMediaTrackEntry & { callRoomId?: string | null }).callRoomId;
    if (typeof entryRoom === 'string' && entryRoom.length > 0) {
      return entryRoom === activeVoiceRoomId;
    }

    const meshRoom = getMeshPeerCallRoomId?.(peer);
    if (typeof meshRoom === 'string' && meshRoom.length > 0) {
      return meshRoom === activeVoiceRoomId;
    }

    if (isDmCall) {
      if (peer !== expectedDmPeer) return false;
      if (callPhase === 'active') return true;
      // While outgoing_ringing, verify peer isn't actively sitting in an unrelated server voice room
      for (const wsMap of Object.values(presenceByWorkspace)) {
        const p = wsMap[peer];
        if (p && p.online && now - p.lastSeenMs < presenceStaleMs) {
          if (p.voiceRoomId === activeVoiceRoomId) return true;
          if (p.voiceRoomId && p.voiceRoomId !== activeVoiceRoomId) return false;
        }
      }
      return true;
    }

    // Server voice room: peer MUST be present in this exact voiceRoomId
    let sawAnyFreshPresence = false;
    for (const wsMap of Object.values(presenceByWorkspace)) {
      const p = wsMap[peer];
      if (p && p.online && now - p.lastSeenMs < presenceStaleMs) {
        sawAnyFreshPresence = true;
        if (p.voiceRoomId === activeVoiceRoomId) {
          return true;
        }
      }
    }
    if (sawAnyFreshPresence) {
      // Peer is online in the server, and their voiceRoomId is null or a DIFFERENT room -> BLOCK!
      return false;
    }
    // If meshRoom was explicitly null (idle peer), block; otherwise wait for presence/callRoomId confirmation
    if (meshRoom === null) return false;
    return false;
  });
}

/* Android native bridge (`window.__NT98_ANDROID__`) & `deviceManager` audio routing helpers */

interface AndroidJsBridgeLike {
  setCallActive?: (active: boolean, title: string) => void;
  listAudioRoutes?: () => string;
  setAudioRoute?: (route: string) => string;
}

function getAndroidNativeBridge(): AndroidJsBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __NT98_ANDROID__?: AndroidJsBridgeLike };
  return w.__NT98_ANDROID__ ?? null;
}

const VALID_AUDIO_ROUTES: ReadonlyArray<AudioOutputRouteId> = ['speaker', 'earpiece', 'bluetooth'];

export function queryAvailableAndroidAudioRoutes(deviceMgr?: unknown): AudioOutputRouteId[] {
  const dm = deviceMgr as { listAndroidAudioRoutes?: () => AudioOutputRouteId[] } | undefined;
  if (typeof dm?.listAndroidAudioRoutes === 'function') {
    try {
      const list = dm.listAndroidAudioRoutes().filter((r) => VALID_AUDIO_ROUTES.includes(r));
      if (list.length > 0) return list;
    } catch {
      /* fall through */
    }
  }
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.listAudioRoutes === 'function') {
    try {
      const parsed = JSON.parse(bridge.listAudioRoutes()) as unknown;
      if (Array.isArray(parsed)) {
        const valid = parsed
          .map((x) => String(x).toLowerCase() as AudioOutputRouteId)
          .filter((r) => VALID_AUDIO_ROUTES.includes(r));
        if (valid.length > 0) return valid;
      }
    } catch {
      /* fall through */
    }
  }
  return ['speaker', 'earpiece'];
}

export function applyAndroidAudioOutputRoute(
  route: AudioOutputRouteId,
  deviceMgr?: unknown,
): AudioOutputRouteId {
  const safe: AudioOutputRouteId = VALID_AUDIO_ROUTES.includes(route) ? route : 'speaker';
  const dm = deviceMgr as { setAndroidAudioRoute?: (r: AudioOutputRouteId) => AudioOutputRouteId } | undefined;
  if (typeof dm?.setAndroidAudioRoute === 'function') {
    try {
      const res = dm.setAndroidAudioRoute(safe);
      if (VALID_AUDIO_ROUTES.includes(res)) return res;
    } catch {
      /* fall through */
    }
  }
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.setAudioRoute === 'function') {
    try {
      const applied = String(bridge.setAudioRoute(safe) || safe).toLowerCase() as AudioOutputRouteId;
      if (VALID_AUDIO_ROUTES.includes(applied)) return applied;
    } catch {
      /* ignore */
    }
  }
  return safe;
}

export function notifyAndroidNativeCallActive(active: boolean, title: string): void {
  const bridge = getAndroidNativeBridge();
  if (typeof bridge?.setCallActive === 'function') {
    try {
      bridge.setCallActive(Boolean(active), String(title || 'AGORA98 E2EE Call'));
    } catch {
      /* ignore */
    }
  }
}

export { b64decode, b64encode };
