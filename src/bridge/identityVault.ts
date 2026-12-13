/* ==========================================================================
   AGORA98 / NT98 — Atomic Native Identity Vault & Encrypted .nt98key Kit
   --------------------------------------------------------------------------
   Eliminates all user account, cryptographic key, social graph, server, and
   chat-history loss vectors across Android and Desktop (Windows/macOS/Linux):
   1. Captures all persisted `nt98.*` localStorage key families (including
      per-channel `nt98.enc_hist.v4:*` histories & `nt98.members.v5:*` rosters)
      plus monotonic `nt98.vault_saved_at_ms` watermark protecting against
      Chromium's ~5s LevelDB disk flush lag across `SIGKILL` / `am force-stop`.
   2. Mirrors state atomically to native OS app storage:
      - Android: `window.__NT98_ANDROID__.writeIdentityVaultJson` (`filesDir/vault/`)
      - Desktop: Tauri IPC `write_native_identity_vault` (`app_data_dir/vault/`)
   3. Self-heals WebView `localStorage` on startup whenever evicted/cleared or
      older than the fsynced native vault (`restoreFromNativeIfMissing` /
      `selfHealIfNeeded`).
   4. Exports & imports password-encrypted `.nt98key` Recovery Kits using
      WebCrypto `PBKDF2-HMAC-SHA256` (310,000 iterations, 16-byte CSPRNG salt)
      + `AES-256-GCM` (12-byte IV + authenticated header AAD), case/whitespace-
      canonicalized 24-word recovery codes, clean old-key purge on restore, and
      live store signal rehydration (`__NT98_REHYDRATE_STORE_FROM_STORAGE__`).
   ========================================================================== */

import { APP_VERSION } from '../types/nt98';
import {
  b64urlDecode,
  b64urlEncode,
  fromHex,
  toHex,
  x25519ScalarMult,
} from './liveRelayClient';
import {
  deriveIdentityPublicKeysSync,
  sha256BytesSync,
  signIdentityTranscriptHexSync,
  verifyEd25519HexSignature,
} from '../state/callAndSocialDomain';

export const NATIVE_VAULT_FORMAT = 'agora98-native-vault-v1' as const;
export const RECOVERY_KIT_FORMAT = 'agora98-recovery-kit-v1' as const;
export const VAULT_SAVED_AT_STORAGE_KEY = 'nt98.vault_saved_at_ms' as const;
export const DEFAULT_PBKDF2_ITERATIONS = 310_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;

/** All exact-match durable `localStorage` keys constituting a user's complete state. */
export const VAULT_EXACT_STORAGE_KEYS: ReadonlyArray<string> = [
  'nt98.profile.v3',
  'nt98.network.v2',
  'nt98.friends.v5',
  'nt98.servers.v4',
  'nt98.dms.v4',
  'nt98.chan_tombstones.v4',
  'nt98.notifications.v1',
  'nt98.prefs.v3',
  'nt98.devices.v3',
  'nt98.layout.v4',
  'nt98.lastHandle',
  'nt98.peer_audio.v1',
  'nt98.voice_ux.v1',
  'nt98.members.v5',
] as const;

/** All prefix-matched dynamic `localStorage` key families (encrypted histories & server rosters). */
export const VAULT_PREFIX_STORAGE_KEYS: ReadonlyArray<string> = [
  'nt98.enc_hist.v4:',
  'nt98.members.v5:',
] as const;

/** Transient or deprecated keys excluded from vault mirroring. */
export const VAULT_EXCLUDED_STORAGE_KEYS: ReadonlySet<string> = new Set([
  'nt98.friend_secret.v5',
  'nt98.handle',
]);

export interface Nt98IdentityVaultSnapshotV1 {
  format: typeof NATIVE_VAULT_FORMAT;
  version: 1;
  appVersion: string;
  savedAtMs: number;
  handle: string | null;
  userId: string | null;
  entries: Record<string, string>;
}

export interface Nt98EncryptedRecoveryKitV1 {
  format: typeof RECOVERY_KIT_FORMAT;
  v: 1;
  kdf: 'PBKDF2-HMAC-SHA256';
  iterations: number;
  cipher: 'AES-256-GCM';
  appVersion: string;
  createdAtMs: number;
  handleHint?: string;
  saltB64: string;
  ivB64: string;
  aad: string;
  ciphertextB64: string;
}

export interface RecoveryKitImportResult {
  ok: boolean;
  encrypted: boolean;
  requiresPassphrase?: boolean;
  invalidPassphrase?: boolean;
  restoredKeys: number;
  handle: string | null;
  legacyBackupJson: string | null;
  snapshot: Nt98IdentityVaultSnapshotV1 | null;
  error?: string;
}

interface Nt98AndroidVaultBridge {
  readIdentityVaultJson?: () => string;
  writeIdentityVaultJson?: (payloadJson: string) => boolean;
  clearIdentityVault?: () => boolean;
  saveRecoveryKitToDownloads?: (fileName: string, content: string) => string;
  shareRecoveryKit?: (fileName: string, content: string) => boolean;
}

interface TauriInternalsLike {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

// 256 unambiguous 4–7 letter words (1 byte per word => 24 words = 192 bits CSPRNG entropy)
export const RECOVERY_WORDLIST_256: ReadonlyArray<string> = [
  'able', 'acid', 'aged', 'also', 'amid', 'arch', 'army', 'atom',
  'aunt', 'auto', 'away', 'axis', 'baby', 'back', 'bail', 'bake',
  'ball', 'band', 'bank', 'barn', 'base', 'bath', 'beam', 'bean',
  'bear', 'beat', 'beef', 'bell', 'belt', 'bend', 'best', 'bike',
  'bird', 'bite', 'blue', 'boat', 'body', 'bold', 'bolt', 'bond',
  'bone', 'book', 'boom', 'boot', 'born', 'boss', 'both', 'bowl',
  'bulk', 'burn', 'bush', 'busy', 'byte', 'cafe', 'cage', 'cake',
  'calm', 'camp', 'cane', 'cape', 'card', 'care', 'cart', 'case',
  'cash', 'cast', 'cave', 'cell', 'chat', 'chef', 'chip', 'city',
  'clad', 'clam', 'clan', 'clay', 'clip', 'club', 'coal', 'coat',
  'code', 'coil', 'coin', 'cold', 'cone', 'cook', 'cool', 'copy',
  'cord', 'core', 'cork', 'corn', 'cost', 'cozy', 'crew', 'crop',
  'crow', 'cube', 'cure', 'curl', 'cyan', 'data', 'date', 'dawn',
  'deal', 'dean', 'dear', 'debt', 'deck', 'deep', 'deer', 'demo',
  'desk', 'dial', 'dice', 'diet', 'dime', 'dirt', 'disc', 'dish',
  'dock', 'dome', 'door', 'dose', 'down', 'draw', 'drop', 'drum',
  'dual', 'duck', 'duel', 'duke', 'dull', 'dune', 'dusk', 'duty',
  'each', 'earn', 'ease', 'east', 'echo', 'edge', 'edit', 'else',
  'emit', 'epic', 'even', 'ever', 'exam', 'exit', 'expo', 'face',
  'fact', 'fade', 'fair', 'fall', 'fame', 'farm', 'fast', 'fate',
  'fear', 'feat', 'feed', 'feel', 'fern', 'fest', 'file', 'fill',
  'film', 'find', 'fine', 'fire', 'firm', 'fish', 'fist', 'flag',
  'flat', 'flip', 'flow', 'flux', 'foam', 'foil', 'fold', 'folk',
  'fond', 'font', 'food', 'foot', 'ford', 'fork', 'form', 'fort',
  'four', 'free', 'frog', 'fuel', 'full', 'fund', 'fuse', 'gain',
  'gale', 'game', 'gate', 'gear', 'gene', 'gift', 'glad', 'glow',
  'goal', 'goat', 'gold', 'golf', 'good', 'grab', 'gray', 'grid',
  'grin', 'grip', 'grow', 'gulf', 'halo', 'hand', 'hard', 'harm',
  'harp', 'hash', 'hawk', 'haze', 'head', 'heal', 'heap', 'heat',
  'helm', 'help', 'herb', 'herd', 'hero', 'high', 'hill', 'hint',
  'hold', 'hole', 'home', 'hood', 'hook', 'hope', 'horn', 'host',
  'hour', 'hull', 'hunt', 'icon', 'idea', 'idle', 'inch', 'info',
] as const;

const RECOVERY_WORDSET_256: ReadonlySet<string> = new Set(RECOVERY_WORDLIST_256);

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function toBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const cleaned = String(b64 ?? '')
    .trim()
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!cleaned) throw new Error('Empty Base64 input');
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + '='.repeat(padLen);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const X25519_BASEPOINT_9 = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

const inMemoryVaultSeeds = new Map<string, string>();
const ANDROID_SEED_GLOBAL_KEY = '__NT98_ANDROID_VAULT_SEED_JSON__';
let confirmedTauriInternalsRef: unknown = null;
let sawLegacyAndroidSeedGlobal = false;

function getTauriInternalsRef(): unknown {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ ?? null;
}

function deleteAndroidVaultSeedGlobal(): void {
  try {
    if (typeof window !== 'undefined' && ANDROID_SEED_GLOBAL_KEY in (window as unknown as Record<string, unknown>)) {
      delete (window as unknown as Record<string, unknown>)[ANDROID_SEED_GLOBAL_KEY];
    }
    if (ANDROID_SEED_GLOBAL_KEY in (globalThis as unknown as Record<string, unknown>)) {
      delete (globalThis as unknown as Record<string, unknown>)[ANDROID_SEED_GLOBAL_KEY];
    }
  } catch {
    /* ignore non-configurable test stubs */
  }
}

function consumeAndDeleteAndroidVaultSeedGlobal(): string | null {
  let raw: string | null = null;
  try {
    if (typeof window !== 'undefined') {
      const val = (window as unknown as Record<string, unknown>)[ANDROID_SEED_GLOBAL_KEY];
      if (typeof val === 'string' && val.trim().length > 1) {
        raw = val;
        sawLegacyAndroidSeedGlobal = true;
      }
    }
    if (!raw) {
      const gVal = (globalThis as unknown as Record<string, unknown>)[ANDROID_SEED_GLOBAL_KEY];
      if (typeof gVal === 'string' && gVal.trim().length > 1) {
        raw = gVal;
        sawLegacyAndroidSeedGlobal = true;
      }
    }
  } catch {
    /* ignore */
  }
  if (raw) {
    deleteAndroidVaultSeedGlobal();
  }
  return raw;
}

function ingestSeedFromVaultPayloadJson(rawVaultJson: string): string | null {
  if (!rawVaultJson || rawVaultJson.trim().length < 2) return null;
  try {
    const parsed = JSON.parse(rawVaultJson) as Record<string, unknown>;
    if (typeof parsed.secretSeedHex === 'string' && parsed.secretSeedHex.trim()) {
      const clean = parsed.secretSeedHex.trim().toLowerCase();
      setInMemoryVaultSeedHex(clean, {
        userId: typeof parsed.userId === 'string' ? parsed.userId : null,
        handle: typeof parsed.handle === 'string' ? parsed.handle : null,
      });
      return clean;
    }
    const entries = parsed.entries as Record<string, unknown> | undefined;
    const rawProf =
      typeof entries?.['nt98.profile.v3'] === 'string'
        ? entries['nt98.profile.v3']
        : typeof entries?.['nt98.profile'] === 'string'
          ? entries['nt98.profile']
          : '';
    if (rawProf) {
      const prof = JSON.parse(rawProf) as {
        secretSeedHex?: unknown;
        userId?: unknown;
        handle?: unknown;
      };
      if (typeof prof.secretSeedHex === 'string' && prof.secretSeedHex.trim()) {
        const clean = prof.secretSeedHex.trim().toLowerCase();
        setInMemoryVaultSeedHex(clean, {
          userId: typeof prof.userId === 'string' ? prof.userId : null,
          handle: typeof prof.handle === 'string' ? prof.handle : null,
        });
        return clean;
      }
    }
  } catch {
    /* ignore malformed vault payload */
  }
  return null;
}

export function clearInMemoryVaultSeeds(): void {
  inMemoryVaultSeeds.clear();
  sawLegacyAndroidSeedGlobal = false;
  deleteAndroidVaultSeedGlobal();
}

export function isAndroidInMemorySeedMode(): boolean {
  const bridge = getAndroidBridge();
  if (
    bridge &&
    (typeof bridge.writeIdentityVaultJson === 'function' ||
      typeof bridge.readIdentityVaultJson === 'function')
  ) {
    return true;
  }
  if (isTauriHost()) return false;
  if (sawLegacyAndroidSeedGlobal) return true;
  const legacyRaw = consumeAndDeleteAndroidVaultSeedGlobal();
  if (legacyRaw) {
    ingestSeedFromVaultPayloadJson(legacyRaw);
    return true;
  }
  return false;
}

export function isNativeVaultSeedRedactionActive(): boolean {
  if (isAndroidInMemorySeedMode()) return true;
  if (!isTauriHost()) return false;
  const curRef = getTauriInternalsRef();
  return curRef !== null && confirmedTauriInternalsRef === curRef;
}

export function setInMemoryVaultSeedHex(
  seedHex: string,
  meta?: { userId?: string | null; handle?: string | null },
): void {
  const clean = String(seedHex ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{32,128}$/.test(clean)) return;
  inMemoryVaultSeeds.set('__latest__', clean);
  if (meta?.userId) inMemoryVaultSeeds.set(`uid:${meta.userId}`, clean);
  if (meta?.handle) inMemoryVaultSeeds.set(`h:${meta.handle.trim().toLowerCase()}`, clean);
}

export function getInMemoryVaultSeedHex(
  userId?: string | null,
  handle?: string | null,
): string | null {
  const lookup = (): string | null => {
    if (userId) {
      const byUid = inMemoryVaultSeeds.get(`uid:${userId}`);
      if (byUid) return byUid;
    }
    if (handle) {
      const byHandle = inMemoryVaultSeeds.get(`h:${handle.trim().toLowerCase()}`);
      if (byHandle) return byHandle;
    }
    return inMemoryVaultSeeds.get('__latest__') ?? null;
  };

  const immediate = lookup();
  if (immediate) return immediate;

  const rawGlobal = consumeAndDeleteAndroidVaultSeedGlobal();
  if (rawGlobal) {
    const fromGlobal = ingestSeedFromVaultPayloadJson(rawGlobal);
    const matched = lookup();
    if (matched || fromGlobal) return matched ?? fromGlobal;
  }

  const androidBridge = getAndroidBridge();
  if (typeof androidBridge?.readIdentityVaultJson === 'function') {
    try {
      const rawBridge = androidBridge.readIdentityVaultJson();
      if (rawBridge) {
        const fromBridge = ingestSeedFromVaultPayloadJson(rawBridge);
        const matched = lookup();
        if (matched || fromBridge) return matched ?? fromBridge;
      }
    } catch {
      /* ignore bridge error */
    }
  }
  return null;
}

export function stripSecretSeedForStorage(profileJson: string): string {
  try {
    const parsed = JSON.parse(profileJson) as Record<string, unknown>;
    if (typeof parsed.secretSeedHex === 'string' && parsed.secretSeedHex.trim()) {
      setInMemoryVaultSeedHex(parsed.secretSeedHex, {
        userId: typeof parsed.userId === 'string' ? parsed.userId : null,
        handle: typeof parsed.handle === 'string' ? parsed.handle : null,
      });
    }
    if (!isNativeVaultSeedRedactionActive()) return profileJson;
    if ('secretSeedHex' in parsed) {
      const copy: Record<string, unknown> = { ...parsed, secretSeedRedacted: true };
      delete copy.secretSeedHex;
      return JSON.stringify(copy);
    }
  } catch {
    /* ignore */
  }
  return profileJson;
}

function hydrateProfileJsonWithSeed(profileJson: string): string {
  try {
    const parsed = JSON.parse(profileJson) as Record<string, unknown>;
    if (typeof parsed.secretSeedHex === 'string' && parsed.secretSeedHex.trim()) {
      setInMemoryVaultSeedHex(parsed.secretSeedHex, {
        userId: typeof parsed.userId === 'string' ? parsed.userId : null,
        handle: typeof parsed.handle === 'string' ? parsed.handle : null,
      });
      return profileJson;
    }
    const seed = getInMemoryVaultSeedHex(
      typeof parsed.userId === 'string' ? parsed.userId : null,
      typeof parsed.handle === 'string' ? parsed.handle : null,
    );
    if (seed) {
      const hydrated = { ...parsed, secretSeedHex: seed };
      delete (hydrated as Record<string, unknown>).secretSeedRedacted;
      return JSON.stringify(hydrated);
    }
  } catch {
    /* ignore */
  }
  return profileJson;
}

function getAndroidBridge(): Nt98AndroidVaultBridge | null {
  if (typeof window !== 'undefined') {
    const w = window as unknown as { __NT98_ANDROID__?: Nt98AndroidVaultBridge };
    if (w.__NT98_ANDROID__ && typeof w.__NT98_ANDROID__ === 'object') return w.__NT98_ANDROID__;
  }
  const g = globalThis as unknown as { __NT98_ANDROID__?: Nt98AndroidVaultBridge };
  return g.__NT98_ANDROID__ && typeof g.__NT98_ANDROID__ === 'object' ? g.__NT98_ANDROID__ : null;
}

function isTauriHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

async function invokeTauriVault<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriHost()) return null;
  try {
    const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
      .__TAURI_INTERNALS__;
    if (typeof internals?.invoke === 'function') {
      return await internals.invoke<T>(cmd, args);
    }
    const core = await import('@tauri-apps/api/core');
    return await core.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

function triggerStoreRehydrateHook(): void {
  if (typeof window === 'undefined') return;
  try {
    (
      window as unknown as {
        __NT98_REHYDRATE_STORE_FROM_STORAGE__?: () => void;
      }
    ).__NT98_REHYDRATE_STORE_FROM_STORAGE__?.();
  } catch {
    /* ignore hook errors */
  }
}

export function getSafeLocalStorage(explicit?: Storage | null): Storage | null {
  if (explicit) return explicit;
  if (typeof window !== 'undefined') {
    try {
      if (window.localStorage && typeof window.localStorage.getItem === 'function') {
        return window.localStorage;
      }
    } catch {
      return null;
    }
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    if (desc && 'value' in desc && desc.value && typeof (desc.value as Storage).getItem === 'function') {
      return desc.value as Storage;
    }
  } catch {
    /* Node 25 lazy getter guard */
  }
  return null;
}

export function isLabOverrideSession(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  try {
    const params = new URLSearchParams(window.location.search || '');
    return params.has('handle') || params.has('secret');
  } catch {
    return false;
  }
}

export function isVaultManagedStorageKey(key: string): boolean {
  if (!key || typeof key !== 'string') return false;
  if (VAULT_EXCLUDED_STORAGE_KEYS.has(key)) return false;
  if (VAULT_EXACT_STORAGE_KEYS.includes(key)) return true;
  for (const prefix of VAULT_PREFIX_STORAGE_KEYS) {
    if (key.startsWith(prefix)) return true;
  }
  return key.startsWith('nt98.');
}

function extractProfileMeta(entries: Record<string, string>): {
  handle: string | null;
  userId: string | null;
} {
  const rawProf = entries['nt98.profile.v3'];
  if (rawProf) {
    try {
      const parsed = JSON.parse(rawProf) as { handle?: unknown; userId?: unknown };
      const handle = typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : null;
      const userId = typeof parsed.userId === 'string' && parsed.userId.trim() ? parsed.userId.trim() : null;
      return { handle, userId };
    } catch {
      /* fall through */
    }
  }
  const rawNet = entries['nt98.network.v2'];
  if (rawNet) {
    try {
      const parsed = JSON.parse(rawNet) as { handle?: unknown };
      const handle = typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : null;
      return { handle, userId: null };
    } catch {
      /* fall through */
    }
  }
  return { handle: entries['nt98.lastHandle']?.trim() || null, userId: null };
}

let lastGeneratedSavedAtMs = 0;

function nextMonotonicSavedAtMs(): number {
  const now = Date.now();
  lastGeneratedSavedAtMs = now > lastGeneratedSavedAtMs ? now : lastGeneratedSavedAtMs + 1;
  return lastGeneratedSavedAtMs;
}

export function collectVaultSnapshot(explicitStorage?: Storage | null): Nt98IdentityVaultSnapshotV1 {
  const storage = getSafeLocalStorage(explicitStorage);
  const entries: Record<string, string> = {};

  if (storage) {
    try {
      const len = storage.length;
      for (let i = 0; i < len; i++) {
        const k = storage.key(i);
        if (!k || !isVaultManagedStorageKey(k)) continue;
        const val = storage.getItem(k);
        if (typeof val === 'string') {
          entries[k] = val;
        }
      }
    } catch {
      for (const k of VAULT_EXACT_STORAGE_KEYS) {
        try {
          const val = storage.getItem(k);
          if (typeof val === 'string') entries[k] = val;
        } catch {
          /* ignore */
        }
      }
    }
  }

  if (entries['nt98.profile.v3']) {
    entries['nt98.profile.v3'] = hydrateProfileJsonWithSeed(entries['nt98.profile.v3']);
  }

  const savedAtMs = nextMonotonicSavedAtMs();
  const hasRealContent = Object.keys(entries).some((k) => k !== VAULT_SAVED_AT_STORAGE_KEY);
  if (hasRealContent) {
    entries[VAULT_SAVED_AT_STORAGE_KEY] = String(savedAtMs);
  }

  const meta = extractProfileMeta(entries);
  return {
    format: NATIVE_VAULT_FORMAT,
    version: 1,
    appVersion: APP_VERSION,
    savedAtMs,
    handle: meta.handle,
    userId: meta.userId,
    entries,
  };
}

function synthesizeSnapshotFromLegacyBackup(
  legacyObj: Record<string, unknown>,
): Nt98IdentityVaultSnapshotV1 | null {
  const entries: Record<string, string> = {};

  const rawEntries = legacyObj.storageEntries ?? legacyObj.vaultEntries ?? legacyObj.entries;
  if (rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries)) {
    for (const [k, v] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (isVaultManagedStorageKey(k) && typeof v === 'string') {
        entries[k] = v;
      }
    }
  }

  const prof = legacyObj.profile as Record<string, unknown> | undefined;
  if (prof && typeof prof === 'object' && typeof prof.handle === 'string' && prof.handle.trim()) {
    const friendSec =
      typeof legacyObj.friendSecretB64Url === 'string' ? legacyObj.friendSecretB64Url : undefined;
    entries['nt98.profile.v3'] = JSON.stringify({
      ...prof,
      ...(friendSec ? { friendSecretB64Url: friendSec } : {}),
    });
    entries['nt98.lastHandle'] = prof.handle.trim();
  }

  if (legacyObj.preferences && typeof legacyObj.preferences === 'object') {
    entries['nt98.prefs.v3'] = JSON.stringify(legacyObj.preferences);
  }
  if (Array.isArray(legacyObj.servers)) {
    entries['nt98.servers.v4'] = JSON.stringify(legacyObj.servers);
  }
  if (legacyObj.workspaces && typeof legacyObj.workspaces === 'object') {
    const handle =
      prof && typeof prof.handle === 'string' && prof.handle.trim()
        ? prof.handle.trim()
        : entries['nt98.lastHandle'] || 'operator';
    const relayUrl = typeof legacyObj.relayUrl === 'string' ? legacyObj.relayUrl : '';
    entries['nt98.network.v2'] = JSON.stringify({
      handle,
      relayUrl,
      workspaces: legacyObj.workspaces,
    });
  }
  if (legacyObj.dms && typeof legacyObj.dms === 'object') {
    entries['nt98.dms.v4'] = JSON.stringify(legacyObj.dms);
  }
  if (Array.isArray(legacyObj.tombstones)) {
    entries['nt98.chan_tombstones.v4'] = JSON.stringify(legacyObj.tombstones);
  }
  if (legacyObj.notifications && typeof legacyObj.notifications === 'object') {
    entries['nt98.notifications.v1'] = JSON.stringify(legacyObj.notifications);
  }
  if (legacyObj.devices && typeof legacyObj.devices === 'object') {
    entries['nt98.devices.v3'] = JSON.stringify(legacyObj.devices);
  }
  if (legacyObj.layout && typeof legacyObj.layout === 'object') {
    entries['nt98.layout.v4'] = JSON.stringify(legacyObj.layout);
  }

  const hasRealContent = Object.keys(entries).some((k) => k !== VAULT_SAVED_AT_STORAGE_KEY);
  if (!hasRealContent) return null;

  const savedAtMs =
    typeof legacyObj.exportedAtMs === 'number' && legacyObj.exportedAtMs > 0
      ? legacyObj.exportedAtMs
      : nextMonotonicSavedAtMs();
  entries[VAULT_SAVED_AT_STORAGE_KEY] = String(savedAtMs);

  const meta = extractProfileMeta(entries);
  return {
    format: NATIVE_VAULT_FORMAT,
    version: 1,
    appVersion: typeof legacyObj.appVersion === 'string' ? legacyObj.appVersion : APP_VERSION,
    savedAtMs,
    handle: meta.handle,
    userId: meta.userId,
    entries,
  };
}

export function validateVaultSnapshot(candidate: unknown): Nt98IdentityVaultSnapshotV1 | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const obj = candidate as Partial<Nt98IdentityVaultSnapshotV1> & Record<string, unknown>;

  if (!obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) {
    // Also accept `agora98-identity-backup-v4` payloads written by legacy callers
    return synthesizeSnapshotFromLegacyBackup(obj);
  }

  const cleanEntries: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj.entries)) {
    if (isVaultManagedStorageKey(k) && typeof v === 'string') {
      cleanEntries[k] = v;
    }
  }
  const savedAtMs =
    typeof obj.savedAtMs === 'number' && obj.savedAtMs > 0
      ? obj.savedAtMs
      : Number(cleanEntries[VAULT_SAVED_AT_STORAGE_KEY] || '0') || Date.now();
  if (Object.keys(cleanEntries).length > 0 && !cleanEntries[VAULT_SAVED_AT_STORAGE_KEY]) {
    cleanEntries[VAULT_SAVED_AT_STORAGE_KEY] = String(savedAtMs);
  }
  const meta = extractProfileMeta(cleanEntries);
  return {
    format: NATIVE_VAULT_FORMAT,
    version: 1,
    appVersion: typeof obj.appVersion === 'string' ? obj.appVersion : APP_VERSION,
    savedAtMs,
    handle: typeof obj.handle === 'string' && obj.handle ? obj.handle : meta.handle,
    userId: typeof obj.userId === 'string' && obj.userId ? obj.userId : meta.userId,
    entries: cleanEntries,
  };
}

export function applyVaultSnapshotToStorage(
  snapshot: Nt98IdentityVaultSnapshotV1,
  opts?: {
    storage?: Storage | null;
    overwriteExisting?: boolean;
    clearRemovedNt98Keys?: boolean;
  },
): { restoredKeys: number; keys: string[]; handle: string | null } {
  const storage = getSafeLocalStorage(opts?.storage);
  const overwrite = opts?.overwriteExisting ?? true;
  if (!storage) {
    return { restoredKeys: 0, keys: [], handle: snapshot.handle };
  }

  if (opts?.clearRemovedNt98Keys) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && isVaultManagedStorageKey(k) && !(k in snapshot.entries)) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) storage.removeItem(k);
    } catch {
      /* ignore */
    }
  }

  if (snapshot.entries['nt98.profile.v3']) {
    hydrateProfileJsonWithSeed(snapshot.entries['nt98.profile.v3']);
  }
  deleteAndroidVaultSeedGlobal();

  const restored: string[] = [];
  for (const [k, v] of Object.entries(snapshot.entries)) {
    if (!isVaultManagedStorageKey(k) || typeof v !== 'string') continue;
    const valueToStore = k === 'nt98.profile.v3' ? stripSecretSeedForStorage(v) : v;
    try {
      if (overwrite || storage.getItem(k) === null) {
        storage.setItem(k, valueToStore);
        restored.push(k);
      }
    } catch {
      /* ignore quota error */
    }
  }

  if (snapshot.savedAtMs > 0) {
    try {
      storage.setItem(VAULT_SAVED_AT_STORAGE_KEY, String(snapshot.savedAtMs));
    } catch {
      /* ignore */
    }
  }

  return {
    restoredKeys: restored.length,
    keys: restored,
    handle: snapshot.handle,
  };
}

/* --------------------------------------------------------------------------
   Native Atomic Vault Mirroring & Boot Self-Heal (with 5s LevelDB Lag Guard)
   -------------------------------------------------------------------------- */

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let lastMirroredEntriesJson = '';
let lastMirroredBridgeRef: unknown = null;

function buildContentFingerprint(entries: Record<string, string>): string {
  const keys = Object.keys(entries)
    .filter((k) => k !== VAULT_SAVED_AT_STORAGE_KEY)
    .sort();
  const ordered: Record<string, string> = {};
  for (const k of keys) ordered[k] = entries[k];
  return JSON.stringify(ordered);
}

export async function syncToNativeVaultNow(opts?: {
  storage?: Storage | null;
  allowLabSession?: boolean;
  force?: boolean;
}): Promise<{ ok: boolean; target: 'android' | 'tauri' | 'none'; keyCount: number }> {
  if (!opts?.allowLabSession && isLabOverrideSession()) {
    return { ok: false, target: 'none', keyCount: 0 };
  }

  const storage = getSafeLocalStorage(opts?.storage);
  const snap = collectVaultSnapshot(storage);
  const keyCount = Object.keys(snap.entries).length;
  // Never clobber a populated native vault with an empty uninitialized storage state.
  if (keyCount === 0 || !snap.entries['nt98.profile.v3']) {
    return { ok: false, target: 'none', keyCount };
  }

  const androidBridge = getAndroidBridge();
  const hasAndroidVault = typeof androidBridge?.writeIdentityVaultJson === 'function';
  const currentTarget: 'android' | 'tauri' | 'none' = hasAndroidVault
    ? 'android'
    : isTauriHost()
      ? 'tauri'
      : 'none';
  const activeBridgeRef: unknown = hasAndroidVault
    ? androidBridge
    : currentTarget === 'tauri'
      ? (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
      : null;

  const entriesJson = buildContentFingerprint(snap.entries);
  if (
    !opts?.force &&
    currentTarget !== 'none' &&
    entriesJson === lastMirroredEntriesJson &&
    activeBridgeRef === lastMirroredBridgeRef
  ) {
    return { ok: true, target: currentTarget, keyCount };
  }

  const payloadJson = JSON.stringify(snap);

  if (hasAndroidVault && androidBridge) {
    try {
      const ok = Boolean(androidBridge.writeIdentityVaultJson!(payloadJson));
      if (ok) {
        deleteAndroidVaultSeedGlobal();
        lastMirroredEntriesJson = entriesJson;
        lastMirroredBridgeRef = activeBridgeRef;
        try {
          const curProf = storage?.getItem('nt98.profile.v3');
          if (curProf) {
            const redacted = stripSecretSeedForStorage(curProf);
            if (redacted !== curProf) storage?.setItem('nt98.profile.v3', redacted);
          }
          storage?.setItem(VAULT_SAVED_AT_STORAGE_KEY, String(snap.savedAtMs));
        } catch {
          /* ignore */
        }
      }
      return { ok, target: 'android', keyCount };
    } catch {
      return { ok: false, target: 'android', keyCount };
    }
  }

  if (currentTarget === 'tauri') {
    const res = await invokeTauriVault<boolean | { ok?: boolean }>('write_native_identity_vault', {
      payloadJson,
      payload_json: payloadJson,
    });
    const ok = typeof res === 'boolean' ? res : Boolean(res && res.ok !== false);
    if (ok) {
      confirmedTauriInternalsRef = activeBridgeRef;
      lastMirroredEntriesJson = entriesJson;
      lastMirroredBridgeRef = activeBridgeRef;
      try {
        const curProf = storage?.getItem('nt98.profile.v3');
        if (curProf) {
          const redacted = stripSecretSeedForStorage(curProf);
          if (redacted !== curProf) storage?.setItem('nt98.profile.v3', redacted);
        }
        storage?.setItem(VAULT_SAVED_AT_STORAGE_KEY, String(snap.savedAtMs));
      } catch {
        /* ignore */
      }
    }
    return { ok, target: 'tauri', keyCount };
  }

  return { ok: false, target: 'none', keyCount };
}

export function scheduleVaultSync(delayMs = 240): void {
  if (isLabOverrideSession()) return;
  if (syncTimer !== null) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncToNativeVaultNow();
  }, Math.max(20, delayMs));
  (syncTimer as unknown as { unref?: () => void })?.unref?.();
}

export async function flushPendingVaultSync(): Promise<void> {
  if (syncTimer !== null) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  await syncToNativeVaultNow();
}

function readLocalVaultSavedAtMs(storage: Storage): number {
  try {
    return Number(storage.getItem(VAULT_SAVED_AT_STORAGE_KEY) || '0') || 0;
  } catch {
    return 0;
  }
}

function hasDriftedStorageAtSameWatermark(
  storage: Storage,
  snap: Nt98IdentityVaultSnapshotV1,
  localSavedAt: number,
): boolean {
  if (snap.savedAtMs <= 0 || snap.savedAtMs !== localSavedAt) return false;
  for (const [k, v] of Object.entries(snap.entries)) {
    if (k === VAULT_SAVED_AT_STORAGE_KEY || !isVaultManagedStorageKey(k) || typeof v !== 'string') {
      continue;
    }
    let cur: string | null = null;
    try {
      cur = storage.getItem(k);
    } catch {
      return true;
    }
    if (cur === null) return true;
    const expectedStored = k === 'nt98.profile.v3' ? stripSecretSeedForStorage(v) : v;
    if (cur !== expectedStored) return true;
  }
  return false;
}

export function restoreFromNativeVaultSync(opts?: {
  storage?: Storage | null;
  force?: boolean;
  allowLabSession?: boolean;
}): { restored: boolean; restoredKeys: number; handle: string | null } {
  if (!opts?.allowLabSession && isLabOverrideSession()) {
    return { restored: false, restoredKeys: 0, handle: null };
  }
  const storage = getSafeLocalStorage(opts?.storage);
  if (!storage) {
    return { restored: false, restoredKeys: 0, handle: null };
  }

  const androidBridge = getAndroidBridge();
  const inMemoryAndroidRaw = consumeAndDeleteAndroidVaultSeedGlobal();
  if (!inMemoryAndroidRaw && typeof androidBridge?.readIdentityVaultJson !== 'function') {
    return { restored: false, restoredKeys: 0, handle: null };
  }

  try {
    const raw =
      inMemoryAndroidRaw && inMemoryAndroidRaw.length > 2
        ? inMemoryAndroidRaw
        : androidBridge?.readIdentityVaultJson?.() ?? '';
    if (!raw || raw.length < 2) return { restored: false, restoredKeys: 0, handle: null };
    ingestSeedFromVaultPayloadJson(raw);
    const snap = validateVaultSnapshot(JSON.parse(raw));
    if (!snap || Object.keys(snap.entries).length === 0) {
      return { restored: false, restoredKeys: 0, handle: null };
    }
    if (snap.entries['nt98.profile.v3']) {
      hydrateProfileJsonWithSeed(snap.entries['nt98.profile.v3']);
    }

    const existingProfile = storage.getItem('nt98.profile.v3');
    const localSavedAt = readLocalVaultSavedAtMs(storage);
    const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;
    const driftedAtSameWatermark = hasDriftedStorageAtSameWatermark(storage, snap, localSavedAt);

    if (!opts?.force && existingProfile && !vaultIsNewer && !driftedAtSameWatermark) {
      return { restored: false, restoredKeys: 0, handle: null };
    }

    const applied = applyVaultSnapshotToStorage(snap, {
      storage,
      overwriteExisting: Boolean(opts?.force || !existingProfile || vaultIsNewer || driftedAtSameWatermark),
    });
    return {
      restored: applied.restoredKeys > 0,
      restoredKeys: applied.restoredKeys,
      handle: applied.handle,
    };
  } catch {
    return { restored: false, restoredKeys: 0, handle: null };
  }
}

export async function selfHealStorageFromNativeVault(opts?: {
  storage?: Storage | null;
  force?: boolean;
  allowLabSession?: boolean;
}): Promise<{
  restored: boolean;
  source: 'android' | 'tauri' | 'none';
  restoredKeys: number;
  handle: string | null;
  snapshot: Nt98IdentityVaultSnapshotV1 | null;
}> {
  if (!opts?.allowLabSession && isLabOverrideSession()) {
    return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
  }
  const storage = getSafeLocalStorage(opts?.storage);
  if (!storage) {
    return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
  }

  let existingProfile: string | null = null;
  try {
    existingProfile = storage.getItem('nt98.profile.v3');
  } catch {
    return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
  }
  const localSavedAt = readLocalVaultSavedAtMs(storage);

  // 1. Synchronous Android filesDir/vault mirror
  const androidBridge = getAndroidBridge();
  const inMemoryAndroidRaw = consumeAndDeleteAndroidVaultSeedGlobal();
  if (inMemoryAndroidRaw || typeof androidBridge?.readIdentityVaultJson === 'function') {
    try {
      const raw =
        inMemoryAndroidRaw && inMemoryAndroidRaw.length > 2
          ? inMemoryAndroidRaw
          : androidBridge?.readIdentityVaultJson?.() ?? '';
      if (raw && raw.length > 2) {
        ingestSeedFromVaultPayloadJson(raw);
        const snap = validateVaultSnapshot(JSON.parse(raw));
        if (snap && Object.keys(snap.entries).length > 0) {
          if (snap.entries['nt98.profile.v3']) {
            hydrateProfileJsonWithSeed(snap.entries['nt98.profile.v3']);
          }
          const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;
          const driftedAtSameWatermark = hasDriftedStorageAtSameWatermark(storage, snap, localSavedAt);
          if (!opts?.force && existingProfile && !vaultIsNewer && !driftedAtSameWatermark) {
            return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
          }
          const applied = applyVaultSnapshotToStorage(snap, {
            storage,
            overwriteExisting: Boolean(
              opts?.force || !existingProfile || vaultIsNewer || driftedAtSameWatermark,
            ),
          });
          if (applied.restoredKeys > 0) {
            triggerStoreRehydrateHook();
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('nt98:identity-vault-restored', {
                  detail: { source: 'android', restoredKeys: applied.restoredKeys, handle: applied.handle },
                }),
              );
            }
          }
          return {
            restored: applied.restoredKeys > 0,
            source: 'android',
            restoredKeys: applied.restoredKeys,
            handle: applied.handle,
            snapshot: snap,
          };
        }
      }
    } catch {
      /* fall through */
    }
  }

  // 2. Desktop Tauri app_data_dir/vault mirror
  if (isTauriHost()) {
    const rawTauri = await invokeTauriVault<string | { payloadJson?: string } | null>(
      'read_native_identity_vault',
    );
    const jsonStr =
      typeof rawTauri === 'string'
        ? rawTauri
        : typeof rawTauri?.payloadJson === 'string'
          ? rawTauri.payloadJson
          : '';
    if (jsonStr && jsonStr.length > 2) {
      try {
        const snap = validateVaultSnapshot(JSON.parse(jsonStr));
        if (snap && Object.keys(snap.entries).length > 0) {
          confirmedTauriInternalsRef = getTauriInternalsRef();
          const hydratedSeed = ingestSeedFromVaultPayloadJson(jsonStr);
          if (snap.entries['nt98.profile.v3']) {
            hydrateProfileJsonWithSeed(snap.entries['nt98.profile.v3']);
          }
          let wasLocalRedacted = false;
          if (existingProfile) {
            try {
              const ep = JSON.parse(existingProfile) as Record<string, unknown>;
              wasLocalRedacted = ep.secretSeedRedacted === true && !('secretSeedHex' in ep);
              if ('secretSeedHex' in ep) {
                const scrubbed = stripSecretSeedForStorage(existingProfile);
                if (scrubbed !== existingProfile) {
                  storage.setItem('nt98.profile.v3', scrubbed);
                  existingProfile = scrubbed;
                }
              }
            } catch {
              /* ignore */
            }
          }
          const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;
          const driftedAtSameWatermark = hasDriftedStorageAtSameWatermark(storage, snap, localSavedAt);
          if (!opts?.force && existingProfile && !vaultIsNewer && !driftedAtSameWatermark) {
            if (wasLocalRedacted && hydratedSeed) {
              triggerStoreRehydrateHook();
            }
            return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
          }
          const applied = applyVaultSnapshotToStorage(snap, {
            storage,
            overwriteExisting: Boolean(
              opts?.force || !existingProfile || vaultIsNewer || driftedAtSameWatermark,
            ),
          });
          if (applied.restoredKeys > 0) {
            triggerStoreRehydrateHook();
            if (typeof window !== 'undefined') {
              window.dispatchEvent(
                new CustomEvent('nt98:identity-vault-restored', {
                  detail: { source: 'tauri', restoredKeys: applied.restoredKeys, handle: applied.handle },
                }),
              );
            }
          }
          return {
            restored: applied.restoredKeys > 0,
            source: 'tauri',
            restoredKeys: applied.restoredKeys,
            handle: applied.handle,
            snapshot: snap,
          };
        }
      } catch {
        /* ignore corrupt vault */
      }
    }
  }

  return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
}

export const restoreFromNativeIfMissing = selfHealStorageFromNativeVault;

/* --------------------------------------------------------------------------
   24-Word / Hex High-Entropy Recovery Key Generators & Encrypted .nt98key Kit
   -------------------------------------------------------------------------- */

export function generateRecoveryCode24Words(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const words: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    words.push(RECOVERY_WORDLIST_256[bytes[i]]);
  }
  return words.join('-');
}

export function generateRecoveryHexKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 8) {
    groups.push(hex.slice(i, i + 8));
  }
  return groups.join('-');
}

/**
 * Canonicalizes a 24-word recovery phrase (`split(/[\s-]+/)` -> lowercase hyphenated) when all 24
 * tokens belong to `RECOVERY_WORDLIST_256`, while leaving custom user passphrases verbatim.
 */
export function canonicalizeRecoveryPassphrase(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const tokens = trimmed.split(/[\s-]+/).filter((t) => t.length > 0);
  if (tokens.length === 24) {
    const lowered = tokens.map((t) => t.toLowerCase());
    if (lowered.every((w) => RECOVERY_WORDSET_256.has(w))) {
      return lowered.join('-');
    }
  }
  return trimmed;
}

async function deriveAes256GcmKeyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(utf8Enc.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toBufferSource(salt),
      iterations,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

interface InnerRecoveryKitPayload {
  format: 'agora98-recovery-inner-v1';
  exportedAtMs: number;
  appVersion: string;
  snapshot: Nt98IdentityVaultSnapshotV1;
  legacyBackupJson: string | null;
}

function buildCanonicalAad(iterations: number, saltB64: string, ivB64: string): string {
  return `${RECOVERY_KIT_FORMAT}|PBKDF2-HMAC-SHA256|${iterations}|AES-256-GCM|${saltB64}|${ivB64}`;
}

export async function exportRecoveryKit(options: {
  passphrase: string;
  legacyBackupJson?: string | null;
  storage?: Storage | null;
  iterations?: number;
  includeHandleHint?: boolean;
}): Promise<string> {
  const cleanPass = canonicalizeRecoveryPassphrase(options?.passphrase ?? '');
  if (!cleanPass) {
    throw new Error('A passphrase or 24-word recovery key is required to encrypt a .nt98key Recovery Kit.');
  }
  const iterations = Math.max(
    MIN_PBKDF2_ITERATIONS,
    Math.min(MAX_PBKDF2_ITERATIONS, Math.trunc(options.iterations ?? DEFAULT_PBKDF2_ITERATIONS)),
  );

  const snapshot = collectVaultSnapshot(options.storage);
  const inner: InnerRecoveryKitPayload = {
    format: 'agora98-recovery-inner-v1',
    exportedAtMs: Date.now(),
    appVersion: APP_VERSION,
    snapshot,
    legacyBackupJson: options.legacyBackupJson ?? null,
  };

  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);

  const saltB64 = bytesToBase64(salt);
  const ivB64 = bytesToBase64(iv);
  const aad = buildCanonicalAad(iterations, saltB64, ivB64);

  const aesKey = await deriveAes256GcmKeyFromPassphrase(cleanPass, salt, iterations, ['encrypt']);
  const ciphertextBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toBufferSource(iv),
      additionalData: toBufferSource(utf8Enc.encode(aad)),
    },
    aesKey,
    toBufferSource(utf8Enc.encode(JSON.stringify(inner))),
  );

  const envelope: Nt98EncryptedRecoveryKitV1 = {
    format: RECOVERY_KIT_FORMAT,
    v: 1,
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations,
    cipher: 'AES-256-GCM',
    appVersion: APP_VERSION,
    createdAtMs: inner.exportedAtMs,
    ...(options.includeHandleHint !== false && snapshot.handle ? { handleHint: snapshot.handle } : {}),
    saltB64,
    ivB64,
    aad,
    ciphertextB64: bytesToBase64(new Uint8Array(ciphertextBuf)),
  };

  return JSON.stringify(envelope, null, 2);
}

export async function exportEncrypted(
  passphrase: string,
  legacyBackupJson?: string | null,
): Promise<string> {
  return exportRecoveryKit({ passphrase, legacyBackupJson });
}

export async function importRecoveryKit(
  rawInput: string,
  passphrase?: string,
  options?: {
    applyToStorage?: boolean;
    syncNativeVault?: boolean;
    clearRemovedNt98Keys?: boolean;
    storage?: Storage | null;
  },
): Promise<RecoveryKitImportResult> {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      encrypted: false,
      restoredKeys: 0,
      handle: null,
      legacyBackupJson: null,
      snapshot: null,
      error: 'Recovery Kit input cannot be empty.',
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      encrypted: false,
      restoredKeys: 0,
      handle: null,
      legacyBackupJson: null,
      snapshot: null,
      error: 'Malformed Recovery Kit file (invalid JSON envelope).',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      encrypted: false,
      restoredKeys: 0,
      handle: null,
      legacyBackupJson: null,
      snapshot: null,
      error: 'Invalid Recovery Kit structure.',
    };
  }

  const isCanonicalEncrypted = parsed.format === RECOVERY_KIT_FORMAT;
  const isCompactEncrypted =
    !isCanonicalEncrypted &&
    typeof parsed.kdf === 'string' &&
    /pbkdf2/i.test(parsed.kdf) &&
    typeof (parsed.ciphertextB64 ?? parsed.ct) === 'string';

  if (isCanonicalEncrypted || isCompactEncrypted) {
    const cleanPass = canonicalizeRecoveryPassphrase(passphrase ?? '');
    if (!cleanPass) {
      return {
        ok: false,
        encrypted: true,
        requiresPassphrase: true,
        restoredKeys: 0,
        handle: typeof parsed.handleHint === 'string' ? parsed.handleHint : null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'This .nt98key Recovery Kit is encrypted — enter your passphrase or 24-word recovery key.',
      };
    }

    try {
      const rawIter = Number(parsed.iterations ?? parsed.iter ?? DEFAULT_PBKDF2_ITERATIONS);
      if (!Number.isFinite(rawIter) || rawIter < MIN_PBKDF2_ITERATIONS || rawIter > MAX_PBKDF2_ITERATIONS) {
        return {
          ok: false,
          encrypted: true,
          restoredKeys: 0,
          handle: null,
          legacyBackupJson: null,
          snapshot: null,
          error: 'Rejected Recovery Kit with out-of-range PBKDF2 iteration count.',
        };
      }
      const iterations = Math.trunc(rawIter);
      const saltB64 = String(parsed.saltB64 ?? parsed.salt ?? '');
      const ivB64 = String(parsed.ivB64 ?? parsed.iv ?? '');
      const ctB64 = String(parsed.ciphertextB64 ?? parsed.ct ?? '');
      const salt = base64ToBytes(saltB64);
      const iv = base64ToBytes(ivB64);
      const ciphertext = base64ToBytes(ctB64);

      if (salt.length < 16 || iv.length !== 12 || ciphertext.length < 17) {
        return {
          ok: false,
          encrypted: true,
          restoredKeys: 0,
          handle: null,
          legacyBackupJson: null,
          snapshot: null,
          error: 'Corrupted Recovery Kit cryptographic parameters (salt/IV/ciphertext).',
        };
      }

      if (isCanonicalEncrypted) {
        const expectedAad = buildCanonicalAad(iterations, saltB64, ivB64);
        if (typeof parsed.aad !== 'string' || parsed.aad !== expectedAad) {
          return {
            ok: false,
            encrypted: true,
            invalidPassphrase: false,
            restoredKeys: 0,
            handle: null,
            legacyBackupJson: null,
            snapshot: null,
            error: 'Recovery Kit header authentication failed (tampered AAD metadata).',
          };
        }
      }

      const aesKey = await deriveAes256GcmKeyFromPassphrase(cleanPass, salt, iterations, ['decrypt']);
      const decryptParams: AesGcmParams = isCanonicalEncrypted
        ? {
            name: 'AES-GCM',
            iv: toBufferSource(iv),
            additionalData: toBufferSource(utf8Enc.encode(String(parsed.aad))),
          }
        : {
            name: 'AES-GCM',
            iv: toBufferSource(iv),
          };

      const plainBuf = await crypto.subtle.decrypt(decryptParams, aesKey, toBufferSource(ciphertext));
      const plainText = utf8Dec.decode(new Uint8Array(plainBuf));
      const innerParsed = JSON.parse(plainText) as Record<string, unknown>;

      let snapshot: Nt98IdentityVaultSnapshotV1 | null = null;
      let legacyBackupJson: string | null = null;

      if (innerParsed.format === 'agora98-recovery-inner-v1') {
        snapshot = validateVaultSnapshot(innerParsed.snapshot);
        legacyBackupJson =
          typeof innerParsed.legacyBackupJson === 'string' ? innerParsed.legacyBackupJson : null;
      } else {
        legacyBackupJson = plainText;
        snapshot =
          validateVaultSnapshot(innerParsed) ?? synthesizeSnapshotFromLegacyBackup(innerParsed);
      }

      if (!snapshot) {
        return {
          ok: false,
          encrypted: true,
          restoredKeys: 0,
          handle: null,
          legacyBackupJson: null,
          snapshot: null,
          error: 'Decrypted Recovery Kit did not contain valid AGORA98 identity state.',
        };
      }

      // Stamp a fresh monotonic savedAtMs so the explicitly restored account supersedes any older disk watermark
      const freshSavedAtMs = nextMonotonicSavedAtMs();
      snapshot = {
        ...snapshot,
        savedAtMs: freshSavedAtMs,
        entries: {
          ...snapshot.entries,
          [VAULT_SAVED_AT_STORAGE_KEY]: String(freshSavedAtMs),
        },
      };

      let restoredKeys = Object.keys(snapshot.entries).length;
      if (options?.applyToStorage !== false) {
        const applied = applyVaultSnapshotToStorage(snapshot, {
          storage: options?.storage,
          overwriteExisting: true,
          clearRemovedNt98Keys: options?.clearRemovedNt98Keys ?? true,
        });
        restoredKeys = applied.restoredKeys;
        triggerStoreRehydrateHook();
        if (options?.syncNativeVault !== false) {
          await syncToNativeVaultNow({ storage: options?.storage, force: true });
        }
      }

      return {
        ok: true,
        encrypted: true,
        restoredKeys,
        handle: snapshot.handle,
        legacyBackupJson,
        snapshot,
      };
    } catch {
      return {
        ok: false,
        encrypted: true,
        invalidPassphrase: true,
        restoredKeys: 0,
        handle: typeof parsed.handleHint === 'string' ? parsed.handleHint : null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Decryption failed — incorrect passphrase / recovery key or tampered .nt98key file.',
      };
    }
  }

  let directSnap =
    parsed.format === NATIVE_VAULT_FORMAT
      ? validateVaultSnapshot(parsed)
      : synthesizeSnapshotFromLegacyBackup(parsed);

  if (!directSnap) {
    return {
      ok: false,
      encrypted: false,
      restoredKeys: 0,
      handle: null,
      legacyBackupJson: null,
      snapshot: null,
      error: 'Unrecognized backup JSON format (missing profile or vault entries).',
    };
  }

  const freshSavedAtMs = nextMonotonicSavedAtMs();
  directSnap = {
    ...directSnap,
    savedAtMs: freshSavedAtMs,
    entries: {
      ...directSnap.entries,
      [VAULT_SAVED_AT_STORAGE_KEY]: String(freshSavedAtMs),
    },
  };

  let restoredKeys = Object.keys(directSnap.entries).length;
  if (options?.applyToStorage !== false) {
    const applied = applyVaultSnapshotToStorage(directSnap, {
      storage: options?.storage,
      overwriteExisting: true,
      clearRemovedNt98Keys: options?.clearRemovedNt98Keys ?? true,
    });
    restoredKeys = applied.restoredKeys;
    triggerStoreRehydrateHook();
    if (options?.syncNativeVault !== false) {
      await syncToNativeVaultNow({ storage: options?.storage, force: true });
    }
  }

  return {
    ok: true,
    encrypted: false,
    restoredKeys,
    handle: directSnap.handle,
    legacyBackupJson: parsed.format === 'agora98-identity-backup-v4' ? trimmed : null,
    snapshot: directSnap,
  };
}

export async function importEncrypted(
  rawInput: string,
  passphrase?: string,
): Promise<RecoveryKitImportResult> {
  return importRecoveryKit(rawInput, passphrase);
}

export function saveRecoveryKitFile(
  fileName: string,
  content: string,
): {
  ok: boolean;
  method: 'android-downloads' | 'browser-blob' | 'headless';
  pathOrName: string;
} {
  const safeName = String(fileName || 'agora98-recovery.nt98key').trim() || 'agora98-recovery.nt98key';
  const androidBridge = getAndroidBridge();
  if (typeof androidBridge?.saveRecoveryKitToDownloads === 'function') {
    try {
      const savedPath = androidBridge.saveRecoveryKitToDownloads(safeName, content);
      if (savedPath && savedPath.length > 0) {
        return { ok: true, method: 'android-downloads', pathOrName: savedPath };
      }
    } catch {
      /* fall through to browser blob */
    }
  }

  if (
    typeof document !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const mime = safeName.endsWith('.json') ? 'application/json' : 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (typeof window !== 'undefined') {
      window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
    }
    return { ok: true, method: 'browser-blob', pathOrName: safeName };
  }

  return { ok: Boolean(content), method: 'headless', pathOrName: safeName };
}

/* --------------------------------------------------------------------------
   DeltaChat-Inspired Serverless "Add Second Device" Transfer ($0 Server Cost)
   - Device B generates ephemeral X25519 keypair + 16B pairId -> `nt98-pair://v1?...`
   - Device A parses URI, derives X25519 ECDH + HKDF-SHA256 ("nt98-device-pair-v1"),
     seals full vault snapshot with AES-256-GCM + transcript AAD -> `nt98-xfer://v1?...#d=...`
   - Device B decrypts, verifies Ed25519 identity consistency, persists into vault.
   -------------------------------------------------------------------------- */

export const SECOND_DEVICE_PAIR_GROUP_PREFIX = 'nt98-pair:' as const;
export const SECOND_DEVICE_AAD_DOMAIN = 'nt98-device-pair-v1' as const;
export const SECOND_DEVICE_SIG_DOMAIN = 'nt98-device-pair-sig-v1' as const;

export interface SecondDevicePairOffer {
  version: 1;
  pairId: string;
  ephemeralPubHex: string;
  ephemeralPrivB64Url: string;
  routingKeyB64Url: string;
  relayUrl: string;
  relayGroupId: string;
  deviceLabel?: string;
  createdAtMs: number;
}

export interface ParsedSecondDevicePairUri {
  version: 1;
  pairId: string;
  ephemeralPubHex: string;
  routingKeyB64Url?: string;
  relayUrl: string;
  relayGroupId: string;
  deviceLabel?: string;
  createdAtMs: number;
}

export interface SecondDeviceSealedEnvelopeV1 {
  v: 1;
  format: 'nt98-sealed-welcome-v1';
  pairId: string;
  spk: string;
  rpk?: string;
  senderPubHex: string;
  sigHex: string;
  iv: string;
  aad: string;
  ct: string;
}

export interface SecondDeviceTransferBundleResult {
  pairId: string;
  routingKeyB64Url?: string;
  routeSecretB64Url: string;
  relayGroupId: string;
  relayUrl: string;
  sealedEnvelopeB64: string;
  xferUri: string;
  handle: string | null;
}

export function deriveSecondDeviceRelayRoutingSync(
  pairId: string,
  routingKeyB64Url?: string,
): { relayGroupId: string; routeSecretB64Url: string } {
  const cleanId = String(pairId ?? '').trim().toLowerCase();
  const cleanRk = String(routingKeyB64Url ?? '').trim();
  if (cleanRk) {
    const rkBytes = b64urlDecode(cleanRk);
    if (rkBytes.length < 16) {
      throw new Error('Invalid pairing routing key fragment (#rk=) — must decode to >= 16 bytes.');
    }
    const groupDigest = sha256BytesSync(utf8Enc.encode(`nt98-pair-group-v2|${cleanId}|${cleanRk}`));
    const secretDigest = sha256BytesSync(utf8Enc.encode(`nt98-pair-secret-v2|${cleanId}|${cleanRk}`));
    return {
      relayGroupId: `${SECOND_DEVICE_PAIR_GROUP_PREFIX}${toHex(groupDigest.subarray(0, 16))}`,
      routeSecretB64Url: b64urlEncode(secretDigest),
    };
  }
  const legacyDigest = sha256BytesSync(utf8Enc.encode(`nt98-pair-route-v1|${cleanId}`));
  return {
    relayGroupId: `${SECOND_DEVICE_PAIR_GROUP_PREFIX}${cleanId}`,
    routeSecretB64Url: b64urlEncode(legacyDigest),
  };
}

function buildSecondDeviceSigTranscript(
  pairId: string,
  senderPubHex: string,
  receiverPubHex: string,
): Uint8Array {
  return utf8Enc.encode(
    `${SECOND_DEVICE_SIG_DOMAIN}|${pairId.trim().toLowerCase()}|${senderPubHex.trim().toLowerCase()}|${receiverPubHex.trim().toLowerCase()}`,
  );
}

function generateEphemeralX25519Pair(): { privBytes: Uint8Array; pubHex: string } {
  const privBytes = new Uint8Array(32);
  crypto.getRandomValues(privBytes);
  privBytes[0] &= 248;
  privBytes[31] &= 127;
  privBytes[31] |= 64;
  const pubBytes = x25519ScalarMult(privBytes, X25519_BASEPOINT_9);
  return { privBytes, pubHex: toHex(pubBytes) };
}

function assertNonZeroSharedSecret(shared: Uint8Array): void {
  let nonZero = 0;
  for (let i = 0; i < shared.length; i++) nonZero |= shared[i];
  if (nonZero === 0) {
    throw new Error('Rejected non-contributory low-order X25519 key in device pairing');
  }
}

async function deriveSecondDeviceTransferAesKey(
  sharedSecret: Uint8Array,
  aad: string,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(sharedSecret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBufferSource(utf8Enc.encode(SECOND_DEVICE_AAD_DOMAIN)),
      info: toBufferSource(utf8Enc.encode(aad)),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

function buildSecondDeviceAad(pairId: string, senderPubHex: string, receiverPubHex: string): string {
  return `${SECOND_DEVICE_AAD_DOMAIN}|${pairId}|${senderPubHex}|${receiverPubHex}`;
}

export async function createSecondDevicePairOffer(opts?: {
  relayUrl?: string;
  deviceLabel?: string;
}): Promise<{ pairUri: string; offer: SecondDevicePairOffer }> {
  const idBytes = new Uint8Array(16);
  const rkBytes = new Uint8Array(32);
  crypto.getRandomValues(idBytes);
  crypto.getRandomValues(rkBytes);
  const pairId = toHex(idBytes);
  const routingKeyB64Url = b64urlEncode(rkBytes);
  rkBytes.fill(0);
  const { privBytes, pubHex } = generateEphemeralX25519Pair();
  const relayUrl = String(opts?.relayUrl ?? '').trim().replace(/\/+$/, '');
  const deviceLabel = String(opts?.deviceLabel ?? '').trim().slice(0, 48) || undefined;
  const createdAtMs = Date.now();
  const { relayGroupId } = deriveSecondDeviceRelayRoutingSync(pairId, routingKeyB64Url);

  let query = `id=${encodeURIComponent(pairId)}&pk=${encodeURIComponent(pubHex)}`;
  if (relayUrl) query += `&r=${encodeURIComponent(relayUrl)}`;
  if (deviceLabel) query += `&d=${encodeURIComponent(deviceLabel)}`;
  query += `&ts=${createdAtMs}`;

  const pairUri = `nt98-pair://v1?${query}#rk=${routingKeyB64Url}`;
  const offer: SecondDevicePairOffer = {
    version: 1,
    pairId,
    ephemeralPubHex: pubHex,
    ephemeralPrivB64Url: b64urlEncode(privBytes),
    routingKeyB64Url,
    relayUrl,
    relayGroupId,
    ...(deviceLabel ? { deviceLabel } : {}),
    createdAtMs,
  };
  privBytes.fill(0);
  return { pairUri, offer };
}

export function parseSecondDevicePairUri(pairUri: string): ParsedSecondDevicePairUri {
  const raw = String(pairUri ?? '').trim();
  if (!raw) throw new Error('Device pairing URI cannot be empty.');

  let u: URL;
  try {
    u = raw.startsWith('?') ? new URL(`nt98-pair://v1${raw}`) : new URL(raw);
  } catch {
    throw new Error('Malformed nt98-pair://v1 pairing URI.');
  }

  if (u.protocol === 'nt98-pair:') {
    const host = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
    if (host !== 'v1') {
      throw new Error(`Unsupported nt98-pair version "${host}" (expected "v1").`);
    }
  } else if (u.protocol === 'https:' || u.protocol === 'http:') {
    const hash = u.hash.replace(/^#/, '');
    if (hash.startsWith('nt98-pair=')) {
      return parseSecondDevicePairUri(decodeURIComponent(hash.slice('nt98-pair='.length)));
    }
    throw new Error('HTTP(S) pairing link is missing #nt98-pair= fragment.');
  } else {
    throw new Error(`Unsupported pairing URI protocol: ${u.protocol}`);
  }

  const q = u.searchParams;
  const pairId = (q.get('id') ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{16,64}$/.test(pairId)) {
    throw new Error('Invalid or missing pairing id in nt98-pair URI.');
  }
  const ephemeralPubHex = (q.get('pk') ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(ephemeralPubHex)) {
    throw new Error('Invalid or missing ephemeral X25519 public key (pk=) in nt98-pair URI.');
  }
  const fragParams = new URLSearchParams(u.hash.replace(/^#/, ''));
  const rawRk = (fragParams.get('rk') ?? q.get('rk') ?? '').trim();
  const routingKeyB64Url = rawRk.length > 0 ? rawRk : undefined;
  const { relayGroupId } = deriveSecondDeviceRelayRoutingSync(pairId, routingKeyB64Url);

  const relayUrl = (q.get('r') ?? q.get('relay') ?? '').trim().replace(/\/+$/, '');
  if (relayUrl && relayUrl !== 'offline' && relayUrl !== 'sim') {
    let ru: URL;
    try {
      ru = new URL(relayUrl);
    } catch {
      throw new Error('Invalid relay URL in nt98-pair URI.');
    }
    if (ru.protocol !== 'https:' && ru.protocol !== 'http:') {
      throw new Error('Pairing relay URL must use https:// or http://.');
    }
  }
  const deviceLabel = (q.get('d') ?? '').trim().slice(0, 48) || undefined;
  const tsRaw = Number(q.get('ts') ?? '0');
  return {
    version: 1,
    pairId,
    ephemeralPubHex,
    ...(routingKeyB64Url ? { routingKeyB64Url } : {}),
    relayUrl,
    relayGroupId,
    ...(deviceLabel ? { deviceLabel } : {}),
    createdAtMs: Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Date.now(),
  };
}

export function tryParseSecondDevicePairUri(uri: string): ParsedSecondDevicePairUri | null {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  try {
    return parseSecondDevicePairUri(uri);
  } catch {
    return null;
  }
}

export async function fulfillSecondDevicePairOffer(
  pairUri: string,
  opts?: { storage?: Storage | null; appVersion?: string },
): Promise<SecondDeviceTransferBundleResult> {
  const parsed = parseSecondDevicePairUri(pairUri);
  const { relayGroupId, routeSecretB64Url } = deriveSecondDeviceRelayRoutingSync(
    parsed.pairId,
    parsed.routingKeyB64Url,
  );
  const snapshot = collectVaultSnapshot(opts?.storage);
  const rawProf = snapshot.entries['nt98.profile.v3'];
  if (!rawProf) {
    throw new Error('No initialized AGORA98 profile found on this device to transfer.');
  }
  let profObj: { secretSeedHex?: unknown; publicKeyHex?: unknown };
  try {
    profObj = JSON.parse(rawProf) as { secretSeedHex?: unknown; publicKeyHex?: unknown };
  } catch {
    throw new Error('Local profile JSON is corrupted.');
  }
  const seedHex = typeof profObj.secretSeedHex === 'string' ? profObj.secretSeedHex.trim().toLowerCase() : '';
  if (!seedHex) {
    throw new Error('Local profile is missing its cryptographic secret seed.');
  }
  const derivedKeys = deriveIdentityPublicKeysSync(seedHex);

  const { privBytes: senderPriv, pubHex: senderPubHex } = generateEphemeralX25519Pair();
  let shared: Uint8Array;
  try {
    shared = x25519ScalarMult(senderPriv, fromHex(parsed.ephemeralPubHex));
    assertNonZeroSharedSecret(shared);
  } finally {
    senderPriv.fill(0);
  }

  const aad = buildSecondDeviceAad(parsed.pairId, senderPubHex, parsed.ephemeralPubHex);
  const aesKey = await deriveSecondDeviceTransferAesKey(shared, aad, ['encrypt']);
  shared.fill(0);

  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const innerPayload = {
    format: 'agora98-device-transfer-v1',
    exportedAtMs: Date.now(),
    appVersion: opts?.appVersion ?? APP_VERSION,
    expectedPublicKeyHex: derivedKeys.publicKeyHex,
    snapshot,
  };

  const ctBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toBufferSource(iv),
      additionalData: toBufferSource(utf8Enc.encode(aad)),
    },
    aesKey,
    toBufferSource(utf8Enc.encode(JSON.stringify(innerPayload))),
  );

  const sigHex = signIdentityTranscriptHexSync(
    seedHex,
    buildSecondDeviceSigTranscript(parsed.pairId, senderPubHex, parsed.ephemeralPubHex),
  );

  const envelope: SecondDeviceSealedEnvelopeV1 = {
    v: 1,
    format: 'nt98-sealed-welcome-v1',
    pairId: parsed.pairId,
    spk: senderPubHex,
    rpk: parsed.ephemeralPubHex,
    senderPubHex: derivedKeys.publicKeyHex,
    sigHex,
    iv: bytesToBase64(iv),
    aad,
    ct: bytesToBase64(new Uint8Array(ctBuf)),
  };
  const sealedEnvelopeB64 = b64urlEncode(utf8Enc.encode(JSON.stringify(envelope)));
  const xferUri = `nt98-xfer://v1?id=${encodeURIComponent(parsed.pairId)}#d=${sealedEnvelopeB64}`;

  return {
    pairId: parsed.pairId,
    ...(parsed.routingKeyB64Url ? { routingKeyB64Url: parsed.routingKeyB64Url } : {}),
    routeSecretB64Url,
    relayGroupId,
    relayUrl: parsed.relayUrl,
    sealedEnvelopeB64,
    xferUri,
    handle: snapshot.handle,
  };
}

function unwrapSecondDeviceEnvelope(input: string): SecondDeviceSealedEnvelopeV1 {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty device transfer payload.');
  }

  let candidateJson = '';
  if (trimmed.startsWith('nt98-xfer://')) {
    const u = new URL(trimmed);
    const host = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
    if (host && host !== 'v1') {
      throw new Error(`Unsupported nt98-xfer version "${host}" (expected "v1").`);
    }
    const frag = new URLSearchParams(u.hash.replace(/^#/, ''));
    const d = frag.get('d') ?? u.searchParams.get('d') ?? '';
    if (!d) throw new Error('nt98-xfer:// URI is missing encrypted #d= payload.');
    candidateJson = utf8Dec.decode(b64urlDecode(d));
  } else if (trimmed.startsWith('{')) {
    candidateJson = trimmed;
  } else {
    candidateJson = utf8Dec.decode(b64urlDecode(trimmed));
  }

  const parsed = JSON.parse(candidateJson) as Partial<SecondDeviceSealedEnvelopeV1>;
  if (
    !parsed ||
    parsed.v !== 1 ||
    parsed.format !== 'nt98-sealed-welcome-v1' ||
    typeof parsed.pairId !== 'string' ||
    !/^[0-9a-f]{16,64}$/i.test(parsed.pairId.trim()) ||
    typeof parsed.spk !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(parsed.spk.trim()) ||
    typeof parsed.senderPubHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(parsed.senderPubHex.trim()) ||
    typeof parsed.sigHex !== 'string' ||
    !/^[0-9a-f]{128}$/i.test(parsed.sigHex.trim()) ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.aad !== 'string' ||
    typeof parsed.ct !== 'string'
  ) {
    throw new Error('Malformed or unsigned nt98-sealed-welcome-v1 device transfer envelope.');
  }
  return parsed as SecondDeviceSealedEnvelopeV1;
}

export function tryParseSecondDeviceTransferUri(input: string): SecondDeviceSealedEnvelopeV1 | null {
  if (typeof input !== 'string' || !input.trim()) return null;
  try {
    return unwrapSecondDeviceEnvelope(input);
  } catch {
    return null;
  }
}

export async function completeSecondDevicePairReceive(
  offer: SecondDevicePairOffer,
  input: string,
  opts?: {
    applyToStorage?: boolean;
    syncNativeVault?: boolean;
    storage?: Storage | null;
  },
): Promise<RecoveryKitImportResult> {
  try {
    const envelope = unwrapSecondDeviceEnvelope(input);
    if (envelope.pairId !== offer.pairId) {
      return {
        ok: false,
        encrypted: true,
        restoredKeys: 0,
        handle: null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Device transfer pairId mismatch — this bundle belongs to a different pairing session.',
      };
    }
    const cleanSpk = envelope.spk.trim().toLowerCase();
    const cleanSenderPub = envelope.senderPubHex.trim().toLowerCase();
    const cleanSig = envelope.sigHex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanSpk)) {
      return {
        ok: false,
        encrypted: true,
        restoredKeys: 0,
        handle: null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Invalid sender ephemeral X25519 key in device transfer envelope.',
      };
    }
    if (
      typeof envelope.rpk === 'string' &&
      envelope.rpk.trim().toLowerCase() !== offer.ephemeralPubHex.toLowerCase()
    ) {
      return {
        ok: false,
        encrypted: true,
        restoredKeys: 0,
        handle: null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Device transfer receiver public key mismatch.',
      };
    }
    const expectedAad = buildSecondDeviceAad(offer.pairId, cleanSpk, offer.ephemeralPubHex);
    if (envelope.aad !== expectedAad) {
      return {
        ok: false,
        encrypted: true,
        restoredKeys: 0,
        handle: null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Device transfer transcript AAD verification failed.',
      };
    }

    const outerSigOk = await verifyEd25519HexSignature(
      cleanSenderPub,
      buildSecondDeviceSigTranscript(offer.pairId, cleanSpk, offer.ephemeralPubHex),
      cleanSig,
    );
    if (!outerSigOk) {
      return {
        ok: false,
        encrypted: true,
        restoredKeys: 0,
        handle: null,
        legacyBackupJson: null,
        snapshot: null,
        error: 'Rejected forged device transfer envelope (invalid Ed25519 outer transcript signature).',
      };
    }

    const receiverPriv = b64urlDecode(offer.ephemeralPrivB64Url);
    let shared: Uint8Array;
    try {
      shared = x25519ScalarMult(receiverPriv, fromHex(cleanSpk));
      assertNonZeroSharedSecret(shared);
    } finally {
      receiverPriv.fill(0);
    }

    const aesKey = await deriveSecondDeviceTransferAesKey(shared, expectedAad, ['decrypt']);
    shared.fill(0);

    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    if (iv.length !== 12 || ct.length < 17) {
      throw new Error('Corrupt device transfer IV or ciphertext.');
    }

    const plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toBufferSource(iv),
        additionalData: toBufferSource(utf8Enc.encode(expectedAad)),
      },
      aesKey,
      toBufferSource(ct),
    );
    const inner = JSON.parse(utf8Dec.decode(new Uint8Array(plainBuf))) as {
      format?: unknown;
      expectedPublicKeyHex?: unknown;
      snapshot?: unknown;
    };
    if (inner.format !== 'agora98-device-transfer-v1') {
      throw new Error('Unexpected inner device transfer format.');
    }

    let snapshot = validateVaultSnapshot(inner.snapshot);
    if (!snapshot || !snapshot.entries['nt98.profile.v3']) {
      throw new Error('Decrypted device transfer did not contain a valid AGORA98 profile.');
    }

    // Verify Ed25519 identity consistency against secretSeedHex AND outer transcript signer
    const profParsed = JSON.parse(snapshot.entries['nt98.profile.v3']) as {
      secretSeedHex?: unknown;
      publicKeyHex?: unknown;
      dhPublicKeyHex?: unknown;
    };
    const seedHex =
      typeof profParsed.secretSeedHex === 'string' ? profParsed.secretSeedHex.trim().toLowerCase() : '';
    if (!seedHex) {
      throw new Error('Transferred profile is missing secretSeedHex.');
    }
    const verifiedKeys = deriveIdentityPublicKeysSync(seedHex);
    if (verifiedKeys.publicKeyHex !== cleanSenderPub) {
      throw new Error(
        'Ed25519 outer transcript signer does not match transferred secretSeedHex (MITM/substitution rejected).',
      );
    }
    const expectedPub =
      typeof inner.expectedPublicKeyHex === 'string'
        ? inner.expectedPublicKeyHex.trim().toLowerCase()
        : '';
    if (expectedPub && expectedPub !== verifiedKeys.publicKeyHex) {
      throw new Error('Ed25519 identity consistency check failed (expectedPublicKeyHex mismatch).');
    }
    if (
      typeof profParsed.publicKeyHex === 'string' &&
      /^[0-9a-f]{64}$/i.test(profParsed.publicKeyHex) &&
      profParsed.publicKeyHex.toLowerCase() !== verifiedKeys.publicKeyHex
    ) {
      throw new Error('Ed25519 identity consistency check failed (profile publicKeyHex mismatch).');
    }

    const normalizedProfile = {
      ...profParsed,
      secretSeedHex: verifiedKeys.secretSeedHex,
      publicKeyHex: verifiedKeys.publicKeyHex,
      dhPublicKeyHex: verifiedKeys.dhPublicKeyHex,
    };
    const freshSavedAtMs = nextMonotonicSavedAtMs();
    snapshot = {
      ...snapshot,
      savedAtMs: freshSavedAtMs,
      entries: {
        ...snapshot.entries,
        'nt98.profile.v3': JSON.stringify(normalizedProfile),
        [VAULT_SAVED_AT_STORAGE_KEY]: String(freshSavedAtMs),
      },
    };

    let restoredKeys = Object.keys(snapshot.entries).length;
    if (opts?.applyToStorage !== false) {
      const applied = applyVaultSnapshotToStorage(snapshot, {
        storage: opts?.storage,
        overwriteExisting: true,
        clearRemovedNt98Keys: true,
      });
      restoredKeys = applied.restoredKeys;
      triggerStoreRehydrateHook();
      if (opts?.syncNativeVault !== false) {
        await syncToNativeVaultNow({ storage: opts?.storage, force: true });
      }
    }

    return {
      ok: true,
      encrypted: true,
      restoredKeys,
      handle: snapshot.handle,
      legacyBackupJson: null,
      snapshot,
    };
  } catch (err) {
    return {
      ok: false,
      encrypted: true,
      restoredKeys: 0,
      handle: null,
      legacyBackupJson: null,
      snapshot: null,
      error: err instanceof Error ? err.message : 'Failed to decrypt or verify device transfer bundle.',
    };
  }
}

export interface Nt98IdentityVaultGlobalApi {
  collectVaultSnapshot: typeof collectVaultSnapshot;
  applyVaultSnapshotToStorage: typeof applyVaultSnapshotToStorage;
  syncNow: typeof syncToNativeVaultNow;
  scheduleSync: typeof scheduleVaultSync;
  flushPendingSync: typeof flushPendingVaultSync;
  restoreFromNativeVaultSync: typeof restoreFromNativeVaultSync;
  selfHealIfNeeded: typeof selfHealStorageFromNativeVault;
  restoreFromNativeIfMissing: typeof selfHealStorageFromNativeVault;
  generateRecoveryCode24Words: typeof generateRecoveryCode24Words;
  generateRecoveryHexKey: typeof generateRecoveryHexKey;
  canonicalizeRecoveryPassphrase: typeof canonicalizeRecoveryPassphrase;
  exportRecoveryKit: typeof exportRecoveryKit;
  exportEncrypted: typeof exportEncrypted;
  importRecoveryKit: typeof importRecoveryKit;
  importEncrypted: typeof importEncrypted;
  saveRecoveryKitFile: typeof saveRecoveryKitFile;
  createSecondDevicePairOffer: typeof createSecondDevicePairOffer;
  parseSecondDevicePairUri: typeof parseSecondDevicePairUri;
  tryParseSecondDevicePairUri: typeof tryParseSecondDevicePairUri;
  tryParseSecondDeviceTransferUri: typeof tryParseSecondDeviceTransferUri;
  fulfillSecondDevicePairOffer: typeof fulfillSecondDevicePairOffer;
  completeSecondDevicePairReceive: typeof completeSecondDevicePairReceive;
}

export const identityVaultApi: Nt98IdentityVaultGlobalApi = {
  collectVaultSnapshot,
  applyVaultSnapshotToStorage,
  syncNow: syncToNativeVaultNow,
  scheduleSync: scheduleVaultSync,
  flushPendingSync: flushPendingVaultSync,
  restoreFromNativeVaultSync,
  selfHealIfNeeded: selfHealStorageFromNativeVault,
  restoreFromNativeIfMissing: selfHealStorageFromNativeVault,
  generateRecoveryCode24Words,
  generateRecoveryHexKey,
  canonicalizeRecoveryPassphrase,
  exportRecoveryKit,
  exportEncrypted,
  importRecoveryKit,
  importEncrypted,
  saveRecoveryKitFile,
  createSecondDevicePairOffer,
  parseSecondDevicePairUri,
  tryParseSecondDevicePairUri,
  tryParseSecondDeviceTransferUri,
  fulfillSecondDevicePairOffer,
  completeSecondDevicePairReceive,
};

// Install zero-coupling global bridge (`window.__NT98_IDENTITY_VAULT__`) and lifecycle flush hooks
if (typeof globalThis !== 'undefined') {
  (globalThis as unknown as { __NT98_IDENTITY_VAULT__?: Nt98IdentityVaultGlobalApi }).__NT98_IDENTITY_VAULT__ =
    identityVaultApi;
}

if (typeof window !== 'undefined') {
  (window as unknown as { __NT98_IDENTITY_VAULT__?: Nt98IdentityVaultGlobalApi }).__NT98_IDENTITY_VAULT__ =
    identityVaultApi;

  // Synchronous t=0ms Android self-heal (and stale-LevelDB SIGKILL recovery)
  restoreFromNativeVaultSync();

  const flushOnHide = () => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
      void syncToNativeVaultNow();
    }
  };
  window.addEventListener('pagehide', flushOnHide);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnHide();
    });
  }
}
