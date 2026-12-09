/* ==========================================================================
   AGORA98 / NT98 — Shared Desktop Stage Layout & Per-Participant Audio State
   --------------------------------------------------------------------------
   1. Shared docked-stage geometry (`computeDockedStageStyle`, `computeDockedChatStyle`,
      `shouldCollapseCallTheaterChat`) — single source of truth shared between
      `HomeHubView.tsx` and `App.tsx` (eliminating duplicate `stageStyle` logic
      and enforcing a >=220px non-theater video stage floor at 960x600 @ 150%).
   2. TS2 / Discord per-participant local audio preferences (`0..200%` gain +
      Local Mute), persisted to `localStorage['nt98.peer_audio.v1']` and
      broadcast via `window` CustomEvent `'nt98:peer-audio-update'` with zero
      cross-branch store coupling.
   ========================================================================== */

import { type JSX, createSignal } from 'solid-js';
import type { MediaStageDockMode, WorkspaceLayoutConfig } from '../types/nt98';

export interface StageMinBoundsLike {
  sidebarMinW: number;
  centerMinW: number;
  rightMinW: number;
  stageVideoMinH: number;
  stageVoiceMinH: number;
}

export interface DockedStageStyleInput {
  dock: MediaStageDockMode;
  cfg: Pick<WorkspaceLayoutConfig, 'mediaStageWidthPx' | 'mediaStageHeightPx'>;
  bounds: StageMinBoundsLike;
  stagePopped: boolean;
  hasVideo: boolean;
}

export function isStageVerticalDock(dock: MediaStageDockMode): boolean {
  return dock === 'left' || dock === 'right';
}

export function isStageFirstOrder(dock: MediaStageDockMode): boolean {
  return dock === 'top' || dock === 'left';
}

/**
 * Computes inline style for `.nt98-dock-stage` when NOT in Call Theater Mode.
 * Enforces >=220px floor and `calc(100% - 150px)` ceiling when video tiles are
 * active so 960x600 @ 150% UI scale never crushes video frames below 140px.
 */
export function computeDockedStageStyle(input: DockedStageStyleInput): JSX.CSSProperties {
  const { dock, cfg, bounds, stagePopped, hasVideo } = input;
  const vertical = isStageVerticalDock(dock);
  const order = isStageFirstOrder(dock) ? 0 : 2;

  if (stagePopped) {
    return vertical
      ? { width: `${Math.max(200, bounds.sidebarMinW)}px`, 'max-width': '48%', order }
      : { height: 'auto', order };
  }

  if (vertical) {
    return {
      width: `${Math.max(bounds.centerMinW, cfg.mediaStageWidthPx)}px`,
      'min-width': 'min(220px, 46%)',
      'max-width': '50%',
      order,
    };
  }

  if (!hasVideo) {
    return {
      height: 'auto',
      'min-height': `${Math.min(180, bounds.stageVoiceMinH)}px`,
      'max-height': 'min(45%, calc(100% - 150px))',
      order,
    };
  }

  return {
    height: `${Math.max(bounds.stageVideoMinH, cfg.mediaStageHeightPx)}px`,
    'min-height': '220px',
    'max-height': 'calc(100% - 150px)',
    order,
  };
}

export function computeDockedChatStyle(opts: {
  isCallTheater: boolean;
  stageDocked: boolean;
  dock: MediaStageDockMode;
  bounds: Pick<StageMinBoundsLike, 'centerMinW'>;
  backgroundColor?: string;
}): JSX.CSSProperties | undefined {
  const base: JSX.CSSProperties = opts.backgroundColor
    ? { 'background-color': opts.backgroundColor }
    : {};
  if (opts.isCallTheater) {
    return opts.backgroundColor ? base : undefined;
  }
  const vertical = isStageVerticalDock(opts.dock);
  const first = isStageFirstOrder(opts.dock);
  return {
    ...base,
    order: opts.stageDocked && !first ? 0 : 3,
    'min-width': vertical ? 'min(200px, 48%)' : `${Math.min(260, opts.bounds.centerMinW)}px`,
  };
}

/**
 * Collapses the 238–352px Call Theater side chat column whenever the user
 * toggled the chat drawer closed OR when there is no active chat conversation
 * target (e.g., Friends Directory tab in `HomeHubView`).
 */
export function shouldCollapseCallTheaterChat(opts: {
  isCallTheater: boolean;
  callChatDrawerOpen: boolean;
  hasChatTarget: boolean;
}): boolean {
  if (!opts.isCallTheater) return false;
  return !opts.callChatDrawerOpen || !opts.hasChatTarget;
}

/* --------------------------------------------------------------------------
   Per-Participant Local Audio Preferences (`nt98.peer_audio.v1`)
   -------------------------------------------------------------------------- */

export const PEER_AUDIO_STORAGE_KEY = 'nt98.peer_audio.v1';
export const PEER_AUDIO_EVENT = 'nt98:peer-audio-update';

export interface PeerAudioPref {
  volumePct: number;
  muted: boolean;
}

export type PeerAudioPrefMap = Record<string, PeerAudioPref>;

export function clampPeerVolumePct(v: number): number {
  if (!Number.isFinite(v)) return 100;
  return Math.max(0, Math.min(200, Math.round(v)));
}

function normalizeHandleKey(handle: string): string {
  return handle.trim().replace(/^@+/, '').toLowerCase();
}

function loadPeerAudioPrefs(): PeerAudioPrefMap {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(PEER_AUDIO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: PeerAudioPrefMap = {};
    for (const [rawHandle, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const key = normalizeHandleKey(rawHandle);
      if (!key) continue;
      const rec = v as Partial<PeerAudioPref>;
      out[key] = {
        volumePct: clampPeerVolumePct(typeof rec.volumePct === 'number' ? rec.volumePct : 100),
        muted: Boolean(rec.muted),
      };
    }
    return out;
  } catch {
    return {};
  }
}

const [peerAudioPrefs, setPeerAudioPrefs] = createSignal<PeerAudioPrefMap>(loadPeerAudioPrefs());

export { peerAudioPrefs };

export function getPeerAudioPref(handle: string): PeerAudioPref {
  const key = normalizeHandleKey(handle);
  return peerAudioPrefs()[key] ?? { volumePct: 100, muted: false };
}

export function setPeerAudioPref(handle: string, patch: Partial<PeerAudioPref>): PeerAudioPref {
  const key = normalizeHandleKey(handle);
  if (!key) return { volumePct: 100, muted: false };
  const cur = peerAudioPrefs()[key] ?? { volumePct: 100, muted: false };
  const next: PeerAudioPref = {
    volumePct: clampPeerVolumePct(patch.volumePct ?? cur.volumePct),
    muted: patch.muted ?? cur.muted,
  };
  const map: PeerAudioPrefMap = { ...peerAudioPrefs(), [key]: next };
  if (next.volumePct === 100 && !next.muted) {
    delete map[key];
  }
  setPeerAudioPrefs(map);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PEER_AUDIO_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Quota / private mode: keep in-memory state
  }
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent(PEER_AUDIO_EVENT, {
          detail: { handle: key, volumePct: next.volumePct, muted: next.muted },
        }),
      );
    }
  } catch {
    // Headless host without CustomEvent
  }
  return next;
}

export interface PeerAudioMenuState {
  handle: string;
  label: string;
  x: number;
  y: number;
  trigger: HTMLElement | null;
}

const [peerAudioMenu, setPeerAudioMenu] = createSignal<PeerAudioMenuState | null>(null);

export { peerAudioMenu };

export function openPeerAudioMenu(
  handle: string,
  label: string,
  at: { x: number; y: number },
  trigger: HTMLElement | null = null,
): void {
  const key = normalizeHandleKey(handle);
  if (!key) return;
  setPeerAudioMenu({ handle: key, label, x: at.x, y: at.y, trigger });
}

export function closePeerAudioMenu(restoreFocus = true): void {
  const cur = peerAudioMenu();
  setPeerAudioMenu(null);
  if (restoreFocus && cur?.trigger && typeof cur.trigger.focus === 'function') {
    queueMicrotask(() => {
      if (
        cur.trigger &&
        typeof document !== 'undefined' &&
        document.contains(cur.trigger)
      ) {
        cur.trigger.focus();
      }
    });
  }
}
