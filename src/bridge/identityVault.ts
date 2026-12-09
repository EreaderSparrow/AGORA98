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

  const restored: string[] = [];
  for (const [k, v] of Object.entries(snapshot.entries)) {
    if (!isVaultManagedStorageKey(k) || typeof v !== 'string') continue;
    try {
      if (overwrite || storage.getItem(k) === null) {
        storage.setItem(k, v);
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
        lastMirroredEntriesJson = entriesJson;
        lastMirroredBridgeRef = activeBridgeRef;
        try {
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
      lastMirroredEntriesJson = entriesJson;
      lastMirroredBridgeRef = activeBridgeRef;
      try {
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
  if (typeof androidBridge?.readIdentityVaultJson !== 'function') {
    return { restored: false, restoredKeys: 0, handle: null };
  }

  try {
    const raw = androidBridge.readIdentityVaultJson();
    if (!raw || raw.length < 2) return { restored: false, restoredKeys: 0, handle: null };
    const snap = validateVaultSnapshot(JSON.parse(raw));
    if (!snap || Object.keys(snap.entries).length === 0) {
      return { restored: false, restoredKeys: 0, handle: null };
    }

    const existingProfile = storage.getItem('nt98.profile.v3');
    const localSavedAt = readLocalVaultSavedAtMs(storage);
    const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;

    if (!opts?.force && existingProfile && !vaultIsNewer) {
      return { restored: false, restoredKeys: 0, handle: null };
    }

    const applied = applyVaultSnapshotToStorage(snap, {
      storage,
      overwriteExisting: Boolean(opts?.force || !existingProfile || vaultIsNewer),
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
  if (typeof androidBridge?.readIdentityVaultJson === 'function') {
    try {
      const raw = androidBridge.readIdentityVaultJson();
      if (raw && raw.length > 2) {
        const snap = validateVaultSnapshot(JSON.parse(raw));
        if (snap && Object.keys(snap.entries).length > 0) {
          const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;
          if (!opts?.force && existingProfile && !vaultIsNewer) {
            return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
          }
          const applied = applyVaultSnapshotToStorage(snap, {
            storage,
            overwriteExisting: Boolean(opts?.force || !existingProfile || vaultIsNewer),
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
          const vaultIsNewer = snap.savedAtMs > 0 && snap.savedAtMs > localSavedAt;
          if (!opts?.force && existingProfile && !vaultIsNewer) {
            return { restored: false, source: 'none', restoredKeys: 0, handle: null, snapshot: null };
          }
          const applied = applyVaultSnapshotToStorage(snap, {
            storage,
            overwriteExisting: Boolean(opts?.force || !existingProfile || vaultIsNewer),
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
