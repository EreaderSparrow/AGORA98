/* ==========================================================================
   AGORA98 / NT98 — Cross-Platform Notification, Ringtone & Timed-Mute Engine
   - Desktop (macOS WKWebView, Windows WebView2, Linux WebKitGTK) + Android
     native NotificationManager bridge (`window.__NT98_ANDROID__.postNotification`)
   - Synthesized zero-asset WebAudio chimes (message, friend request, voice cue)
     + Incoming Call dual-tone ringtone loop
   - Granular Timed Mutes (`15m | 1h | 4h | 8h | 24h | forever | off`) across:
       * `peer:<handle>` (shared 1:1 between Friends list AND DM conversation!)
       * `server:<serverId>` (mutes all channels in that server)
       * `channel:<channelId>` (mutes a specific server text channel)
   - Automatic 100% notification & ringtone suppression when operator presence
     status is `'dnd'` (Do Not Disturb) or `'invisible'`
   - 100% Node 25 native TypeScript strip-only compatible (zero external deps)
   ========================================================================== */

import { sanitizeHandle } from '../bridge/liveRelayClient';
import type {
  NotificationMutePreset,
  NotificationPreferences,
  NotificationSoundPolicy,
  UserPresenceStatus,
} from '../types/nt98';

export const NOTIFICATIONS_STORAGE_KEY = 'nt98.notifications.v1';

export const DEFAULT_NOTIFICATION_PREFS: NotificationPreferences = {
  enabled: true,
  osNotifications: true,
  messageSoundPolicy: 'background_or_inactive',
  callRingtoneEnabled: true,
  friendRequestAlertEnabled: true,
  voiceJoinLeaveCuesEnabled: true,
  suppressWhenDndOrInvisible: true,
};

export const MUTE_PRESET_OPTIONS: ReadonlyArray<{
  readonly id: NotificationMutePreset;
  readonly label: string;
  readonly shortLabel: string;
  readonly durationMs: number;
}> = [
  { id: '15m', label: 'For 15 Minutes', shortLabel: '15m', durationMs: 15 * 60_000 },
  { id: '1h', label: 'For 1 Hour', shortLabel: '1h', durationMs: 60 * 60_000 },
  { id: '4h', label: 'For 4 Hours', shortLabel: '4h', durationMs: 4 * 60 * 60_000 },
  { id: '8h', label: 'For 8 Hours', shortLabel: '8h', durationMs: 8 * 60 * 60_000 },
  { id: '24h', label: 'For 24 Hours', shortLabel: '24h', durationMs: 24 * 60 * 60_000 },
  { id: 'forever', label: 'Until I turn it back on', shortLabel: 'Muted', durationMs: -1 },
] as const;

export interface PersistedNotificationsState {
  prefs: NotificationPreferences;
  /** Map of canonical mute key (`peer:<handle>` | `server:<id>` | `channel:<id>`) -> `untilMs` (`-1` = forever) */
  mutes: Record<string, number>;
}

interface AndroidNotificationBridge {
  postNotification?: (tag: string, title: string, body: string, category: string) => void;
  cancelNotification?: (tag: string) => void;
  requestNotificationPermission?: () => boolean;
  requestBluetoothPermission?: () => boolean;
  areNotificationsEnabled?: () => boolean;
  setCallRinging?: (ringing: boolean, title: string, callerHandle: string) => void;
}

function getAndroidNotifBridge(): AndroidNotificationBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __NT98_ANDROID__?: AndroidNotificationBridge };
  return w.__NT98_ANDROID__ && typeof w.__NT98_ANDROID__ === 'object' ? w.__NT98_ANDROID__ : null;
}

export function peerNotificationMuteKey(handle: string): string {
  const clean = sanitizeHandle(handle);
  return clean ? `peer:${clean}` : '';
}

export function serverNotificationMuteKey(serverId: string): string {
  const clean = String(serverId ?? '').trim();
  return clean ? `server:${clean}` : '';
}

export function channelNotificationMuteKey(channelId: string): string {
  const clean = String(channelId ?? '').trim();
  if (!clean) return '';
  if (clean.startsWith('dm:')) {
    return clean;
  }
  return `channel:${clean}`;
}

/**
 * Resolves the canonical mute key for a DM channel (`dm:alice:bob`) -> `peer:<otherHandle>`
 * so muting a Friend in the Friends list and muting inside the DM chat are 100% linked!
 */
export function resolveDmOrChannelMuteKey(channelId: string, myHandle: string): string {
  const cleanId = String(channelId ?? '').trim();
  if (!cleanId) return '';
  if (cleanId.startsWith('dm:')) {
    const me = sanitizeHandle(myHandle);
    const parts = cleanId
      .slice(3)
      .split(':')
      .map((p) => sanitizeHandle(p))
      .filter(Boolean);
    const peer = parts.find((p) => p !== me) ?? parts[0] ?? '';
    return peer ? peerNotificationMuteKey(peer) : '';
  }
  return channelNotificationMuteKey(cleanId);
}

export function computeMuteExpiryMs(preset: NotificationMutePreset, nowMs = Date.now()): number {
  if (preset === 'off') return 0;
  if (preset === 'forever') return -1;
  const match = MUTE_PRESET_OPTIONS.find((o) => o.id === preset);
  if (!match || match.durationMs <= 0) return 0;
  return nowMs + match.durationMs;
}

export function isMuteEntryActive(untilMs: number | undefined, nowMs = Date.now()): boolean {
  if (typeof untilMs !== 'number' || untilMs === 0) return false;
  if (untilMs === -1) return true;
  return untilMs > nowMs;
}

export function formatRemainingMuteLabel(untilMs: number | undefined, nowMs = Date.now()): string {
  if (!isMuteEntryActive(untilMs, nowMs)) return '';
  if (untilMs === -1) return 'Muted';
  const remMs = Math.max(0, (untilMs ?? 0) - nowMs);
  const mins = Math.ceil(remMs / 60_000);
  if (mins < 60) return `Muted (${mins}m)`;
  const hrs = Math.ceil(remMs / (60 * 60_000));
  return `Muted (${hrs}h)`;
}

export function pruneExpiredMutes(
  mutes: Record<string, number>,
  nowMs = Date.now(),
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [key, val] of Object.entries(mutes ?? {})) {
    if (!key) continue;
    if (isMuteEntryActive(val, nowMs)) {
      next[key] = val;
    }
  }
  return next;
}

export function normalizeNotificationPrefs(
  raw: Partial<NotificationPreferences> | null | undefined,
): NotificationPreferences {
  const src = raw ?? {};
  const policies: NotificationSoundPolicy[] = ['background_or_inactive', 'all', 'off'];
  const policy: NotificationSoundPolicy = policies.includes(
    src.messageSoundPolicy as NotificationSoundPolicy,
  )
    ? (src.messageSoundPolicy as NotificationSoundPolicy)
    : DEFAULT_NOTIFICATION_PREFS.messageSoundPolicy;

  return {
    enabled:
      typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_NOTIFICATION_PREFS.enabled,
    osNotifications:
      typeof src.osNotifications === 'boolean'
        ? src.osNotifications
        : DEFAULT_NOTIFICATION_PREFS.osNotifications,
    messageSoundPolicy: policy,
    callRingtoneEnabled:
      typeof src.callRingtoneEnabled === 'boolean'
        ? src.callRingtoneEnabled
        : DEFAULT_NOTIFICATION_PREFS.callRingtoneEnabled,
    friendRequestAlertEnabled:
      typeof src.friendRequestAlertEnabled === 'boolean'
        ? src.friendRequestAlertEnabled
        : DEFAULT_NOTIFICATION_PREFS.friendRequestAlertEnabled,
    voiceJoinLeaveCuesEnabled:
      typeof src.voiceJoinLeaveCuesEnabled === 'boolean'
        ? src.voiceJoinLeaveCuesEnabled
        : DEFAULT_NOTIFICATION_PREFS.voiceJoinLeaveCuesEnabled,
    suppressWhenDndOrInvisible:
      typeof src.suppressWhenDndOrInvisible === 'boolean'
        ? src.suppressWhenDndOrInvisible
        : DEFAULT_NOTIFICATION_PREFS.suppressWhenDndOrInvisible,
  };
}

export function loadPersistedNotificationsState(nowMs = Date.now()): PersistedNotificationsState {
  if (typeof localStorage === 'undefined') {
    return { prefs: { ...DEFAULT_NOTIFICATION_PREFS }, mutes: {} };
  }
  try {
    const raw = localStorage.getItem(NOTIFICATIONS_STORAGE_KEY);
    if (!raw) {
      return { prefs: { ...DEFAULT_NOTIFICATION_PREFS }, mutes: {} };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedNotificationsState>;
    return {
      prefs: normalizeNotificationPrefs(parsed?.prefs),
      mutes: pruneExpiredMutes(parsed?.mutes ?? {}, nowMs),
    };
  } catch {
    return { prefs: { ...DEFAULT_NOTIFICATION_PREFS }, mutes: {} };
  }
}

export function savePersistedNotificationsState(state: PersistedNotificationsState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      NOTIFICATIONS_STORAGE_KEY,
      JSON.stringify({
        prefs: normalizeNotificationPrefs(state.prefs),
        mutes: pruneExpiredMutes(state.mutes),
      }),
    );
  } catch {
    /* ignore private-mode / quota errors */
  }
}

export interface NotificationDecisionInput {
  kind: 'message' | 'call' | 'friend_request' | 'friend_accepted';
  prefs: NotificationPreferences;
  mutes: Record<string, number>;
  presenceStatus: UserPresenceStatus | undefined;
  speakerDeafened?: boolean;
  peerHandle?: string | null;
  serverId?: string | null;
  channelId?: string | null;
  myHandle: string;
  isAppBackgrounded: boolean;
  isTargetCurrentlyViewed: boolean;
  nowMs?: number;
}

export interface NotificationDecision {
  deliver: boolean;
  playSound: boolean;
  showOsNotification: boolean;
  showInAppToast: boolean;
  reason:
    | 'ok'
    | 'disabled'
    | 'presence_suppressed'
    | 'peer_muted'
    | 'server_muted'
    | 'channel_muted';
}

export function evaluateNotificationDecision(
  input: NotificationDecisionInput,
): NotificationDecision {
  const now = input.nowMs ?? Date.now();
  const status = input.presenceStatus ?? 'online';

  // DND and Invisible completely silence notifications, sounds, and call rings
  if (
    (status === 'dnd' || status === 'invisible') &&
    input.prefs.suppressWhenDndOrInvisible !== false
  ) {
    return {
      deliver: false,
      playSound: false,
      showOsNotification: false,
      showInAppToast: false,
      reason: 'presence_suppressed',
    };
  }

  if (!input.prefs.enabled) {
    return {
      deliver: false,
      playSound: false,
      showOsNotification: false,
      showInAppToast: false,
      reason: 'disabled',
    };
  }

  // Check linked peer/DM mute
  if (input.peerHandle) {
    const pKey = peerNotificationMuteKey(input.peerHandle);
    if (pKey && isMuteEntryActive(input.mutes[pKey], now)) {
      return {
        deliver: false,
        playSound: false,
        showOsNotification: false,
        showInAppToast: false,
        reason: 'peer_muted',
      };
    }
  }
  if (input.channelId && input.channelId.startsWith('dm:')) {
    const dmPeerKey = resolveDmOrChannelMuteKey(input.channelId, input.myHandle);
    if (dmPeerKey && isMuteEntryActive(input.mutes[dmPeerKey], now)) {
      return {
        deliver: false,
        playSound: false,
        showOsNotification: false,
        showInAppToast: false,
        reason: 'peer_muted',
      };
    }
  }

  // Check server-wide mute
  if (input.serverId) {
    const sKey = serverNotificationMuteKey(input.serverId);
    if (sKey && isMuteEntryActive(input.mutes[sKey], now)) {
      return {
        deliver: false,
        playSound: false,
        showOsNotification: false,
        showInAppToast: false,
        reason: 'server_muted',
      };
    }
  }

  // Check specific channel mute
  if (input.channelId && !input.channelId.startsWith('dm:')) {
    const cKey = channelNotificationMuteKey(input.channelId);
    if (cKey && isMuteEntryActive(input.mutes[cKey], now)) {
      return {
        deliver: false,
        playSound: false,
        showOsNotification: false,
        showInAppToast: false,
        reason: 'channel_muted',
      };
    }
  }

  const deafened = Boolean(input.speakerDeafened);

  if (input.kind === 'call') {
    const ring = input.prefs.callRingtoneEnabled && !deafened;
    return {
      deliver: true,
      playSound: ring,
      showOsNotification: input.prefs.osNotifications && input.isAppBackgrounded,
      showInAppToast: false, // IncomingCallBanner already renders dedicated call UI
      reason: 'ok',
    };
  }

  if (input.kind === 'friend_request' || input.kind === 'friend_accepted') {
    if (!input.prefs.friendRequestAlertEnabled) {
      return {
        deliver: false,
        playSound: false,
        showOsNotification: false,
        showInAppToast: false,
        reason: 'disabled',
      };
    }
    return {
      deliver: true,
      playSound: !deafened,
      showOsNotification: input.prefs.osNotifications && input.isAppBackgrounded,
      showInAppToast: !input.isAppBackgrounded,
      reason: 'ok',
    };
  }

  // Message notification
  const policy = input.prefs.messageSoundPolicy;
  const isAttentionNeeded = input.isAppBackgrounded || !input.isTargetCurrentlyViewed;
  const playMsgSound =
    !deafened &&
    (policy === 'all' || (policy === 'background_or_inactive' && isAttentionNeeded));

  return {
    deliver: isAttentionNeeded || policy === 'all',
    playSound: playMsgSound,
    showOsNotification: input.prefs.osNotifications && input.isAppBackgrounded,
    showInAppToast: !input.isAppBackgrounded && !input.isTargetCurrentlyViewed,
    reason: 'ok',
  };
}

export function isDocumentBackgrounded(opts?: { treatBlurAsBackground?: boolean }): boolean {
  if (typeof document === 'undefined') return false;
  if (document.visibilityState === 'hidden' || Boolean(document.hidden)) return true;
  if (opts?.treatBlurAsBackground && typeof document.hasFocus === 'function' && !document.hasFocus()) {
    return true;
  }
  return false;
}

/* ==========================================================================
   WebAudio Synthesized Notification Chimes & Call Ringtone Loop
   ========================================================================== */

let sharedNotifAudioCtx: AudioContext | null = null;
let ringtoneInterval: ReturnType<typeof setInterval> | null = null;
let idleAudioSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let lastChimeAtMs = 0;

function scheduleIdleNotifAudioSuspend(delayMs = 4_000): void {
  if (idleAudioSuspendTimer !== null) {
    globalThis.clearTimeout(idleAudioSuspendTimer);
    idleAudioSuspendTimer = null;
  }
  if (ringtoneInterval !== null || !sharedNotifAudioCtx) return;
  idleAudioSuspendTimer = globalThis.setTimeout(() => {
    idleAudioSuspendTimer = null;
    if (ringtoneInterval !== null || !sharedNotifAudioCtx) return;
    if (sharedNotifAudioCtx.state === 'running' && typeof sharedNotifAudioCtx.suspend === 'function') {
      void sharedNotifAudioCtx.suspend().catch(() => undefined);
    }
  }, delayMs);
  (idleAudioSuspendTimer as unknown as { unref?: () => void })?.unref?.();
}

function getNotifAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedNotifAudioCtx && sharedNotifAudioCtx.state !== 'closed') {
    if (sharedNotifAudioCtx.state === 'suspended') {
      void sharedNotifAudioCtx.resume().catch(() => undefined);
    }
    return sharedNotifAudioCtx;
  }
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!Ctor) return null;
  try {
    sharedNotifAudioCtx = new Ctor();
    if (sharedNotifAudioCtx.state === 'suspended') {
      void sharedNotifAudioCtx.resume().catch(() => undefined);
    }
    return sharedNotifAudioCtx;
  } catch {
    return null;
  }
}

function playSynthNotes(
  notes: ReadonlyArray<{ freq: number; offsetSec: number; durationSec: number; wave?: OscillatorType }>,
  volumePct = 100,
): void {
  const ctx = getNotifAudioContext();
  if (!ctx) return;
  const gainScale = Math.max(0.02, Math.min(0.42, (volumePct / 100) * 0.2));
  const base = ctx.currentTime + 0.01;
  let maxEndOffsetSec = 0;

  for (const n of notes) {
    try {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = n.wave ?? 'triangle';
      osc.frequency.setValueAtTime(n.freq, base + n.offsetSec);
      env.gain.setValueAtTime(0.0001, base + n.offsetSec);
      env.gain.linearRampToValueAtTime(gainScale, base + n.offsetSec + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, base + n.offsetSec + n.durationSec);
      osc.connect(env);
      env.connect(ctx.destination);
      osc.onended = () => {
        try {
          osc.disconnect();
          env.disconnect();
        } catch {
          /* ignore */
        }
      };
      osc.start(base + n.offsetSec);
      const stopOffset = n.offsetSec + n.durationSec + 0.02;
      if (stopOffset > maxEndOffsetSec) maxEndOffsetSec = stopOffset;
      osc.stop(base + stopOffset);
    } catch {
      /* ignore suspended audio errors */
    }
  }
  scheduleIdleNotifAudioSuspend(Math.max(2_500, Math.ceil(maxEndOffsetSec * 1000) + 2_500));
}

export function playMessageNotificationChime(volumePct = 100, force = false): void {
  const now = Date.now();
  if (!force && now - lastChimeAtMs < 650) return;
  lastChimeAtMs = now;
  // Crisp Discord/Win98-inspired two-note message ping (D5 -> A5)
  playSynthNotes(
    [
      { freq: 587.33, offsetSec: 0, durationSec: 0.11, wave: 'triangle' },
      { freq: 880.0, offsetSec: 0.085, durationSec: 0.18, wave: 'sine' },
    ],
    volumePct,
  );
}

export function playFriendRequestChime(volumePct = 100): void {
  // Warm three-note ascending triad (C5 -> E5 -> G5)
  playSynthNotes(
    [
      { freq: 523.25, offsetSec: 0, durationSec: 0.12, wave: 'triangle' },
      { freq: 659.25, offsetSec: 0.09, durationSec: 0.13, wave: 'triangle' },
      { freq: 783.99, offsetSec: 0.18, durationSec: 0.22, wave: 'sine' },
    ],
    volumePct,
  );
}

export function playCallRingBurst(volumePct = 100): void {
  // Recognizable dual-pulse incoming call ring
  playSynthNotes(
    [
      { freq: 659.25, offsetSec: 0, durationSec: 0.18, wave: 'sine' },
      { freq: 830.61, offsetSec: 0.18, durationSec: 0.22, wave: 'sine' },
      { freq: 659.25, offsetSec: 0.48, durationSec: 0.18, wave: 'sine' },
      { freq: 830.61, offsetSec: 0.66, durationSec: 0.26, wave: 'sine' },
    ],
    volumePct,
  );
}

export function startIncomingCallRingtoneLoop(
  getVolumePct: () => number,
  meta?: { title?: string; callerHandle?: string },
): void {
  stopIncomingCallRingtoneLoop();
  const android = getAndroidNotifBridge();
  try {
    android?.setCallRinging?.(
      true,
      meta?.title || 'Incoming AGORA98 Call',
      meta?.callerHandle || '',
    );
  } catch {
    /* ignore */
  }
  playCallRingBurst(getVolumePct());
  ringtoneInterval = globalThis.setInterval(() => {
    playCallRingBurst(getVolumePct());
  }, 2400);
}

export function stopIncomingCallRingtoneLoop(): void {
  if (ringtoneInterval !== null) {
    globalThis.clearInterval(ringtoneInterval);
    ringtoneInterval = null;
  }
  scheduleIdleNotifAudioSuspend(1_500);
  const android = getAndroidNotifBridge();
  try {
    android?.setCallRinging?.(false, '', '');
  } catch {
    /* ignore */
  }
  try {
    android?.cancelNotification?.('nt98-incoming-call');
  } catch {
    /* ignore */
  }
}

/* ==========================================================================
   OS Notification Permission & Delivery (Desktop Web Notification + Android)
   ========================================================================== */

export function getSystemNotificationPermission(): 'granted' | 'denied' | 'default' | 'unsupported' {
  const android = getAndroidNotifBridge();
  if (android && typeof android.postNotification === 'function') {
    if (typeof android.areNotificationsEnabled === 'function') {
      try {
        return android.areNotificationsEnabled() ? 'granted' : 'denied';
      } catch {
        return 'denied';
      }
    }
    return 'granted';
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

export async function requestAndroidRuntimePermission(
  permission: 'POST_NOTIFICATIONS' | 'BLUETOOTH_CONNECT',
  timeoutMs = 15_000,
): Promise<boolean> {
  const android = getAndroidNotifBridge();
  if (!android) return false;

  if (permission === 'POST_NOTIFICATIONS' && typeof android.areNotificationsEnabled === 'function') {
    try {
      if (android.areNotificationsEnabled()) return true;
    } catch {
      /* continue to request */
    }
  }
  if (permission === 'BLUETOOTH_CONNECT' && typeof android.requestBluetoothPermission !== 'function') {
    return false;
  }
  if (permission === 'POST_NOTIFICATIONS' && typeof android.requestNotificationPermission !== 'function') {
    return typeof android.areNotificationsEnabled === 'function'
      ? Boolean(android.areNotificationsEnabled())
      : false;
  }

  const canListen =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof window.removeEventListener === 'function';

  if (!canListen) {
    try {
      const immediate =
        permission === 'POST_NOTIFICATIONS'
          ? android.requestNotificationPermission?.()
          : android.requestBluetoothPermission?.();
      if (permission === 'POST_NOTIFICATIONS' && typeof android.areNotificationsEnabled === 'function') {
        return Boolean(android.areNotificationsEnabled());
      }
      return Boolean(immediate);
    } catch {
      return false;
    }
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (granted: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      window.removeEventListener('nt98:android-permission-result', onPermResult as EventListener);
      resolve(granted);
    };

    const onPermResult = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        permission?: string;
        requestCode?: number;
        granted?: boolean;
      }>)?.detail;
      if (!detail || typeof detail !== 'object') return;
      const expectedCode = permission === 'POST_NOTIFICATIONS' ? 9810 : 9811;
      if (detail.permission === permission || detail.requestCode === expectedCode) {
        finish(Boolean(detail.granted));
      }
    };

    const timer = globalThis.setTimeout(() => {
      if (permission === 'POST_NOTIFICATIONS' && typeof android.areNotificationsEnabled === 'function') {
        try {
          finish(Boolean(android.areNotificationsEnabled()));
          return;
        } catch {
          /* ignore */
        }
      }
      finish(false);
    }, Math.max(250, timeoutMs));

    window.addEventListener('nt98:android-permission-result', onPermResult as EventListener);
    try {
      const reqRes =
        permission === 'POST_NOTIFICATIONS'
          ? android.requestNotificationPermission?.()
          : android.requestBluetoothPermission?.();
      // On Android < 13 / < 12 or already-granted states, the bridge returns true synchronously.
      if (
        permission === 'POST_NOTIFICATIONS' &&
        typeof android.areNotificationsEnabled === 'function' &&
        android.areNotificationsEnabled()
      ) {
        finish(true);
      } else if (reqRes === true && permission === 'BLUETOOTH_CONNECT') {
        finish(true);
      } else if (
        reqRes === true &&
        permission === 'POST_NOTIFICATIONS' &&
        typeof android.areNotificationsEnabled !== 'function'
      ) {
        finish(true);
      }
    } catch {
      finish(false);
    }
  });
}

export async function requestSystemNotificationPermission(
  timeoutMs = 15_000,
): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
  const android = getAndroidNotifBridge();
  if (android) {
    if (typeof android.areNotificationsEnabled === 'function') {
      try {
        if (android.areNotificationsEnabled()) return 'granted';
      } catch {
        /* continue to request */
      }
    }
    if (typeof android.requestNotificationPermission === 'function') {
      const granted = await requestAndroidRuntimePermission('POST_NOTIFICATIONS', timeoutMs);
      return granted ? 'granted' : 'denied';
    }
    return 'granted';
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function dispatchSystemNotification(params: {
  tag: string;
  title: string;
  body: string;
  category: 'message' | 'call' | 'friend';
  onClick?: () => void;
}): void {
  const android = getAndroidNotifBridge();
  if (android && typeof android.postNotification === 'function') {
    try {
      android.postNotification(params.tag, params.title, params.body, params.category);
      return;
    } catch {
      /* fall through to Web Notification API */
    }
  }
  if (typeof Notification === 'undefined') return;
  if (Notification.permission !== 'granted') return;
  try {
    const n = new Notification(params.title, {
      body: params.body,
      tag: params.tag,
    });
    if (params.onClick) {
      n.onclick = () => {
        try {
          if (typeof window !== 'undefined') window.focus?.();
          params.onClick?.();
          n.close();
        } catch {
          /* ignore */
        }
      };
    }
  } catch {
    /* WebView denied notification constructor */
  }
}
