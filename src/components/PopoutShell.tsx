/* ==========================================================================
   AGORA98 / NT98 v0.5.1 — Native OS Pop-Out Window Shell
   - Renders popped-out `stage`, `tile`, `chat`, or `files` in its own OS window
   - Custom top bar with [Pin On Top] (independent of Ghost Bar!), [Ghost Bar]
     (fades to opacity 0.04 when mouse leaves, restores on hover), [_], and [↙ Dock Back]/[×]
   - Chat popout: 0.85 IntersectionObserver emitting 'ack-viewport-receipt' for single-`✓`
     read receipts, [Paperclip] file attach, and live BACKSPACE badge
   - Files popout: interactive Accept & Save, Cancel, and file drop/pick controls
   - Stage popout: voice participant cards + speaking indicators during voice-only calls
     and Screen Share toggle ('toggle-screen')
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { shouldMirrorCameraStream } from '../bridge/deviceManager';
import {
  type PopoutSyncSnapshot,
  buildPopoutWindowLabel,
  popoutManager,
} from '../bridge/popoutWindowManager';
import {
  ipcCloseCurrentWindow,
  ipcMinimizeWindow,
  ipcSetAlwaysOnTop,
  ipcStartResizeDragging,
  ipcToggleMaximizeWindow,
  isMacOsPlatform,
  isTauriRuntime,
} from '../bridge/tauriIpc';
import type {
  EphemeralTransferDescriptor,
  PopoutPanelKind,
  PresenceMemberState,
} from '../types/nt98';
import { MediaStreamVideo } from './MediaStreamVideo';
import { Nt98Icon } from './Nt98Icons';
import { POPOUT_BUS_CHANNEL_NAME } from './stageLayoutHelper';
import { Win98Tooltip } from './Win98Tooltip';

export interface PopoutShellProps {
  kind: PopoutPanelKind;
  targetId: string;
  title: string;
}

function resolvePopoutLabel(kind: PopoutPanelKind, targetId: string): string {
  if (typeof window !== 'undefined') {
    const q = new URLSearchParams(window.location.search).get('label');
    if (q && q.trim()) return q.trim();
  }
  return buildPopoutWindowLabel(kind, targetId);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function phaseLabel(t: EphemeralTransferDescriptor): string {
  switch (t.origin) {
    case 'live-offer':
      return 'Incoming file offer';
    case 'live-sender':
      return 'Sending directly to peer';
    case 'live-receiver':
      return 'Receiving directly from peer';
    case 'local-loopback':
      return 'Verifying encrypted chunks locally';
    default:
      return 'Direct encrypted transfer';
  }
}

function monogramOf(displayName: string, handle: string): string {
  const src = (displayName || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return (src.slice(0, 2) || 'A9').toUpperCase();
}

const DEFAULT_SNAPSHOT: PopoutSyncSnapshot = {
  activeChannelName: '#general',
  messages: [],
  liveTypers: [],
  transfers: [],
  callActive: false,
  micMuted: false,
  speakerDeafened: false,
  cameraActive: false,
  screenActive: false,
  uiScale: 1,
  themePreset: 'balanced',
  accentIntensity: 'subtle',
  crispPixelMode: false,
  reduceAnimations: false,
};

function friendlyPopoutTileTag(tileId: string): string {
  if (tileId === 'self:camera') return 'Your Camera';
  if (tileId === 'self:screen') return 'Your Screen';
  if (tileId.endsWith(':camera')) return `@${tileId.slice(0, -':camera'.length)} Camera`;
  if (tileId.endsWith(':screen')) return `@${tileId.slice(0, -':screen'.length)} Screen`;
  return tileId;
}

export const PopoutShell: Component<PopoutShellProps> = (props) => {
  const windowLabel = resolvePopoutLabel(props.kind, props.targetId);
  const [snapshot, setSnapshot] = createSignal<PopoutSyncSnapshot>(DEFAULT_SNAPSHOT);
  const [streams, setStreams] = createSignal<Record<string, MediaStream>>({});
  const [pinned, setPinned] = createSignal(false);
  const [ghostBar, setGhostBar] = createSignal(false);
  const [clickThrough, setClickThrough] = createSignal(false);
  const [fitMode, setFitMode] = createSignal<'contain' | 'cover'>('contain');
  const [draft, setDraft] = createSignal('');
  const [fileDropHover, setFileDropHover] = createSignal(false);

  let logScrollRef: HTMLDivElement | undefined;
  let liveStreamsScrollRef: HTMLDivElement | undefined;
  let chatFileInputRef: HTMLInputElement | undefined;
  let filesPickerRef: HTMLInputElement | undefined;
  let intersectionObserver: IntersectionObserver | null = null;
  const ackedReceiptIds = new Set<string>();
  let sendChildAction: ((type: string, payload?: unknown) => void) | null = null;
  let pinnedBeforeClickThrough = false;

  const observePopoutMessageRow = (el: HTMLDivElement, channelId: string, messageId: string) => {
    if (!intersectionObserver) return;
    el.dataset.channelId = channelId;
    el.dataset.messageId = messageId;
    intersectionObserver.observe(el);
  };

  const closeSelfWindow = () => {
    void ipcCloseCurrentWindow().then((closed) => {
      if (!closed && typeof window !== 'undefined') {
        try {
          window.close();
        } catch {
          /* ignore */
        }
      }
    });
  };

  const dockBackAndClose = () => {
    sendChildAction?.('dock-back', { windowLabel, kind: props.kind, targetId: props.targetId });
    void popoutManager.closeAndDockBack(windowLabel).catch(() => undefined);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        closeSelfWindow();
      }, 40);
    }
  };

  const removeStreamTile = (tileId: string) => {
    setStreams((prev) => {
      if (!(tileId in prev)) return prev;
      const copy = { ...prev };
      delete copy[tileId];
      return copy;
    });
  };

  const applyWindowClickThrough = async (ignore: boolean) => {
    const wasClickThrough = clickThrough();
    if (ignore) {
      if (!wasClickThrough) {
        pinnedBeforeClickThrough = pinned();
      }
      setClickThrough(true);
      if (!pinned()) {
        setPinned(true);
        void ipcSetAlwaysOnTop(true);
      }
    } else {
      setClickThrough(false);
      setPinned(pinnedBeforeClickThrough);
      void ipcSetAlwaysOnTop(pinnedBeforeClickThrough);
    }
    const desiredAlwaysOnTop = ignore ? true : pinnedBeforeClickThrough;
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('set_window_click_through', {
          windowLabel,
          ignore,
          alwaysOnTop: desiredAlwaysOnTop,
        });
        return;
      } catch {
        // Fallback to Tauri v2 Window API if custom IPC command is unavailable
      }
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        await win.setIgnoreCursorEvents(ignore);
        await win.setAlwaysOnTop(desiredAlwaysOnTop);
      } catch {
        // Non-Tauri browser preview
      }
    }
  };

  onMount(() => {
    const trackCleanups = new Map<string, () => void>();

    const watchStreamLifecycle = (tileId: string, stream: MediaStream) => {
      trackCleanups.get(tileId)?.();
      const checkAlive = () => {
        const tracks = stream.getVideoTracks?.() ?? [];
        if (tracks.length > 0 && tracks.every((t) => t.readyState === 'ended')) {
          trackCleanups.get(tileId)?.();
          trackCleanups.delete(tileId);
          removeStreamTile(tileId);
        }
      };
      const videoTracks = stream.getVideoTracks?.() ?? [];
      for (const tr of videoTracks) {
        tr.addEventListener?.('ended', checkAlive);
      }
      stream.addEventListener?.('removetrack', checkAlive);
      trackCleanups.set(tileId, () => {
        for (const tr of videoTracks) {
          tr.removeEventListener?.('ended', checkAlive);
        }
        stream.removeEventListener?.('removetrack', checkAlive);
      });
    };

    const conn = popoutManager.connectAsPopoutChild(windowLabel, {
      onSnapshot: (s: PopoutSyncSnapshot) => {
        setSnapshot(s);
        if (!s.cameraActive) {
          trackCleanups.get('self:camera')?.();
          trackCleanups.delete('self:camera');
          removeStreamTile('self:camera');
        }
        if (!s.screenActive) {
          trackCleanups.get('self:screen')?.();
          trackCleanups.delete('self:screen');
          removeStreamTile('self:screen');
        }
        if (typeof document !== 'undefined' && Number.isFinite(s.uiScale)) {
          const scale = Math.max(0.8, Math.min(1.5, s.uiScale));
          document.documentElement.style.setProperty('--nt98-ui-scale', String(scale));
          if (s.chatFontSizePx) {
            document.documentElement.style.setProperty(
              '--nt98-chat-font-size',
              `${Math.round(s.chatFontSizePx * scale * 10) / 10}px`,
            );
          }
          if (s.previewFontSizePx) {
            document.documentElement.style.setProperty(
              '--nt98-preview-font-size',
              `${Math.round(s.previewFontSizePx * scale * 10) / 10}px`,
            );
          }
        }
      },
      onRemoteStream: (tileId: string, stream: MediaStream) => {
        watchStreamLifecycle(tileId, stream);
        setStreams((prev) => ({ ...prev, [tileId]: stream }));
      },
      onForceClose: () => {
        closeSelfWindow();
      },
    });
    sendChildAction = (type: string, payload?: unknown) => {
      conn.sendAction(type as never, payload);
    };
    sendChildAction('request-sync', { kind: props.kind, targetId: props.targetId });

    // 0.85-threshold IntersectionObserver in detached Chat window for single-✓ read receipts
    if (props.kind === 'chat' && typeof IntersectionObserver !== 'undefined' && logScrollRef) {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio >= 0.85) {
              const target = entry.target as HTMLElement;
              const chId = target.dataset.channelId || props.targetId;
              const msgId = target.dataset.messageId;
              if (chId && msgId) {
                const key = `${chId}::${msgId}`;
                if (!ackedReceiptIds.has(key)) {
                  ackedReceiptIds.add(key);
                  sendChildAction?.('ack-viewport-receipt', {
                    channelId: chId,
                    messageId: msgId,
                  });
                }
              }
            }
          }
        },
        {
          root: logScrollRef,
          threshold: [0.85],
        },
      );
    }

    const onHotKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        void applyWindowClickThrough(!clickThrough());
      }
    };
    const onExternalRestore = () => {
      if (clickThrough()) void applyWindowClickThrough(false);
    };
    let popoutRestoreBus: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        popoutRestoreBus = new BroadcastChannel(POPOUT_BUS_CHANNEL_NAME);
        popoutRestoreBus.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { kind?: string; type?: string; windowLabel?: string } | null;
          if (
            (data?.kind === 'restore-clicks' || data?.type === 'restore-clicks') &&
            (!data.windowLabel || data.windowLabel === windowLabel)
          ) {
            onExternalRestore();
          }
        };
      } catch {
        popoutRestoreBus = null;
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onHotKey);
      window.addEventListener('nt98:restore-popout-clicks', onExternalRestore);
    }

    onCleanup(() => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onHotKey);
        window.removeEventListener('nt98:restore-popout-clicks', onExternalRestore);
      }
      try {
        popoutRestoreBus?.close();
      } catch {
        // Ignore BroadcastChannel close failures
      }
      popoutRestoreBus = null;
      for (const fn of trackCleanups.values()) fn();
      trackCleanups.clear();
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      sendChildAction = null;
      conn.dispose();
    });
  });

  const targetFeed = createMemo(() => snapshot().byTargetId?.[props.targetId]);
  const chatChannelName = createMemo(
    () => targetFeed()?.channelName || snapshot().activeChannelName,
  );
  const chatMessages = createMemo(() => targetFeed()?.messages ?? snapshot().messages);
  const chatLiveTypers = createMemo(() => targetFeed()?.liveTypers ?? snapshot().liveTypers);
  const activeTransfers = createMemo(() => targetFeed()?.transfers ?? snapshot().transfers);

  // Synthesize or read voice participants for voice-only Stage popout
  const stageVoiceParticipants = createMemo<PresenceMemberState[]>(() => {
    const ext = snapshot() as PopoutSyncSnapshot & {
      voiceOccupants?: PresenceMemberState[];
      localDisplayName?: string;
      localHandle?: string;
    };
    if (Array.isArray(ext.voiceOccupants) && ext.voiceOccupants.length > 0) {
      return ext.voiceOccupants;
    }
    if (!snapshot().callActive) return [];
    const selfHandle = ext.localHandle || 'you';
    const selfName = ext.localDisplayName || 'You (Connected)';
    return [
      {
        handle: selfHandle,
        displayName: selfName,
        avatarColor: '#2bd968',
        online: true,
        voiceRoomId: 'active',
        micMuted: snapshot().micMuted,
        speakerDeafened: snapshot().speakerDeafened,
        cameraOn: snapshot().cameraActive,
        screenOn: snapshot().screenActive,
        speaking: !snapshot().micMuted,
        lastSeenMs: Date.now(),
      },
    ];
  });

  createEffect(() => {
    const msgCount = chatMessages().length;
    if (props.kind === 'chat' && msgCount >= 0 && logScrollRef) {
      queueMicrotask(() => {
        if (logScrollRef) logScrollRef.scrollTop = logScrollRef.scrollHeight;
      });
    }
  });

  createEffect(() => {
    const streamSig = chatLiveTypers()
      .map((s) => `${s.senderHandle}:${s.liveText.length}:${s.cursorPos}:${s.isBackspace ? 1 : 0}`)
      .join('|');
    if (props.kind === 'chat' && streamSig.length >= 0 && liveStreamsScrollRef) {
      liveStreamsScrollRef.scrollTop = liveStreamsScrollRef.scrollHeight;
      queueMicrotask(() => {
        if (liveStreamsScrollRef) {
          liveStreamsScrollRef.scrollTop = liveStreamsScrollRef.scrollHeight;
        }
      });
    }
  });

  const togglePin = () => {
    const next = !pinned();
    pinnedBeforeClickThrough = next;
    setPinned(next);
    // Keep Ghost Bar strictly user-controlled (never auto-force ghostBar when pinning!)
    void ipcSetAlwaysOnTop(next);
  };

  const toggleGhost = () => {
    setGhostBar((g) => !g);
  };

  const visibleVideoStreams = createMemo(() => {
    const entries = Object.entries(streams()).filter(([tileId, st]) => {
      if (tileId.endsWith(':voice')) return false;
      const vTracks = st?.getVideoTracks?.();
      if (Array.isArray(vTracks) && vTracks.length > 0 && vTracks.every((t) => t.readyState === 'ended')) {
        return false;
      }
      return true;
    });
    if (props.kind === 'tile') {
      const exact = entries.filter(([id]) => id === props.targetId);
      return exact.length > 0 ? exact : entries.slice(0, 1);
    }
    return entries;
  });

  const popoutTileCountAttr = createMemo(() => {
    const n = visibleVideoStreams().length;
    if (n <= 1) return '1';
    if (n === 2) return '2';
    if (n <= 4) return '4';
    return 'many';
  });

  const forwardFileToMain = (file: File | undefined | null) => {
    if (!file) return;
    sendChildAction?.('send-file', {
      file,
      fileName: file.name,
      channelId: props.targetId,
    });
  };

  const submitChat = (e: Event) => {
    e.preventDefault();
    const text = draft().trim();
    if (!text) return;
    sendChildAction?.('send-msg', { text, channelId: props.targetId });
    setDraft('');
  };

  const ratioPct = (t: EphemeralTransferDescriptor) =>
    t.total_bytes > 0 ? Math.max(0, Math.min(100, (t.transferred_bytes / t.total_bytes) * 100)) : 0;

  const isMac = isMacOsPlatform();
  const isTauri = isTauriRuntime();
  const popoutRootStyle = createMemo(() => {
    const scale = Math.max(0.8, Math.min(1.5, snapshot().uiScale || 1));
    const chatPx = snapshot().chatFontSizePx ?? 13;
    const previewPx = snapshot().previewFontSizePx ?? 19;
    return {
      '--nt98-ui-scale': String(scale),
      '--nt98-chat-font-size': `${Math.round(chatPx * scale * 10) / 10}px`,
      '--nt98-preview-font-size': `${Math.round(previewPx * scale * 10) / 10}px`,
    };
  });

  return (
    <main
      class={`nt98-popout-shell win98-window-frame ${
        snapshot().crispPixelMode ? 'nt98-crisp-pixel' : 'nt98-smoothed-font'
      } ${snapshot().reduceAnimations ? 'nt98-reduce-motion' : ''}`}
      data-theme={snapshot().themePreset}
      data-accent={snapshot().accentIntensity}
      style={popoutRootStyle()}
    >
      {/* Sleek Custom Pop-Out Top Bar with Pin On Top & Ghost Bar */}
      <header
        class={`nt98-popout-topbar ${ghostBar() ? 'is-ghost' : ''}`}
        data-tauri-drag-region
        onDblClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest('button')) return;
          void ipcToggleMaximizeWindow();
        }}
      >
        <div class="nt98-popout-topbar-left" data-tauri-drag-region>
          <Show when={isMac}>
            <div class="nt98-macos-lights" role="group" aria-label="Popout Window Controls">
              <button
                type="button"
                class="nt98-macos-light-btn"
                onClick={dockBackAndClose}
                aria-label="Close and Dock Back"
                data-tip-title="Close & Dock Back"
                data-tip="Close this pop-out window and return the panel to AGORA98."
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <circle cx="6" cy="6" r="5.5" fill="#ff5f57" stroke="#e0443e" stroke-width="0.7" />
                </svg>
              </button>
              <button
                type="button"
                class="nt98-macos-light-btn"
                onClick={() => void ipcMinimizeWindow()}
                aria-label="Minimize Popout Window"
                data-tip-title="Minimize"
                data-tip="Minimize this pop-out window."
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <circle cx="6" cy="6" r="5.5" fill="#febc2e" stroke="#d89e24" stroke-width="0.7" />
                </svg>
              </button>
              <button
                type="button"
                class="nt98-macos-light-btn"
                onClick={() => void ipcToggleMaximizeWindow()}
                aria-label="Maximize Popout Window"
                data-tip-title="Maximize / Restore"
                data-tip="Expand this pop-out window or restore its size."
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <circle cx="6" cy="6" r="5.5" fill="#28c840" stroke="#1aab29" stroke-width="0.7" />
                </svg>
              </button>
            </div>
          </Show>
          <span class="nt98-pixel-icon" aria-hidden="true" data-tauri-drag-region>
            98
          </span>
          <span class="nt98-popout-title" data-tauri-drag-region>
            {props.title || `AGORA98 ${props.kind}`}
          </span>
          <Show when={pinned()}>
            <span class="nt98-badge nt98-badge-green">PINNED</span>
          </Show>
        </div>

        <div class="nt98-popout-topbar-actions">
          <button
            type="button"
            class={`win98-btn nt98-popout-btn ${pinned() ? 'win98-btn-primary is-active' : ''}`}
            aria-pressed={pinned()}
            onClick={togglePin}
            data-tip-title="Pin Always On Top"
            data-tip="Keep this popped-out window above games and all other desktop windows."
          >
            <span class="nt98-btn-label-full">
              <Nt98Icon name="pin" /> {pinned() ? 'Pinned' : 'Pin On Top'}
            </span>
            <span class="nt98-btn-label-short">
              <Nt98Icon name="pin" />
            </span>
          </button>

          <button
            type="button"
            class={`win98-btn nt98-popout-btn ${ghostBar() ? 'win98-btn-amber is-active' : ''}`}
            aria-pressed={ghostBar()}
            onClick={toggleGhost}
            data-tip-title="Ghost Bar Mode"
            data-tip="When enabled, this top bar fades to near-invisible (4% opacity) until you hover the window."
          >
            <span class="nt98-btn-label-full">
              <Nt98Icon name="ghost" /> Ghost Bar
            </span>
            <span class="nt98-btn-label-short">
              <Nt98Icon name="ghost" />
            </span>
          </button>

          <button
            type="button"
            class={`win98-btn nt98-popout-btn ${clickThrough() ? 'win98-btn-green is-active' : ''}`}
            data-testid="nt98-popout-click-through"
            aria-pressed={clickThrough()}
            aria-label="Toggle Ghost Click-Through Gaming HUD"
            onClick={() => void applyWindowClickThrough(!clickThrough())}
            data-tip-title="Ghost Click-Through (Gaming HUD)"
            data-tip={
              isMac
                ? 'Pass mouse clicks directly through this HUD into your fullscreen game. Press Cmd+Shift+G (or Dock Back from main window) to restore clicks.'
                : 'Pass mouse clicks directly through this HUD into your fullscreen game. Press Ctrl+Shift+G (or Dock Back from main window) to restore clicks.'
            }
          >
            <span class="nt98-btn-label-full">
              <Nt98Icon name="ghost" /> {clickThrough() ? 'Click-Through ON' : 'Ghost Click-Through'}
            </span>
            <span class="nt98-btn-label-short">
              <Nt98Icon name="ghost" /> HUD
            </span>
          </button>

          <button
            type="button"
            class="win98-btn nt98-popout-btn"
            onClick={dockBackAndClose}
            aria-label="Dock Back to Main Window"
            data-tip-title="Dock Back to Main Window"
            data-tip="Close this pop-out window and return the panel to the main AGORA98 console."
          >
            <span class="nt98-btn-label-full">
              <Nt98Icon name="dock-return" /> Dock Back
            </span>
            <span class="nt98-btn-label-short">
              <Nt98Icon name="dock-return" />
            </span>
          </button>

          <Show when={!isMac}>
            <button
              type="button"
              class="win98-btn nt98-caption-btn"
              onClick={() => void ipcMinimizeWindow()}
              aria-label="Minimize Popout Window"
              data-tip-title="Minimize"
              data-tip="Minimize this pop-out window."
            >
              _
            </button>

            <button
              type="button"
              class="win98-btn nt98-caption-btn"
              onClick={() => void ipcToggleMaximizeWindow()}
              aria-label="Maximize Popout Window"
              data-tip-title="Maximize / Restore"
              data-tip="Maximize or restore this pop-out window."
            >
              □
            </button>

            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={dockBackAndClose}
              aria-label="Close and Dock Back"
              data-tip-title="Close & Dock Back"
              data-tip="Close this OS window and dock the panel back into AGORA98."
            >
              <Nt98Icon name="x" />
            </button>
          </Show>
        </div>
      </header>

      <Show when={clickThrough()}>
        <div
          role="status"
          aria-live="polite"
          data-testid="nt98-popout-click-through-notice"
          style={{
            padding: '2px 8px',
            'font-size': '0.68rem',
            'background-color': 'var(--nt98-status-accent-bg)',
            'border-bottom': '1px solid var(--nt98-status-accent-dim)',
            color: 'var(--nt98-status-accent)',
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '6px',
            'flex-shrink': 0,
          }}
        >
          <span class="nt98-ellipsis">
            {isTauri
              ? `Click-Through ON — Restore clicks from main AGORA98 window (View menu / Dock placeholder, or press ${isMac ? 'Cmd+Shift+G' : 'Ctrl+Shift+G'})`
              : `Ghost Click-Through ON — Press ${isMac ? 'Cmd+Shift+G' : 'Ctrl+Shift+G'} (or Restore HUD Clicks in main window) to restore clicks`}
          </span>
          <Show when={!isTauri}>
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              onClick={() => void applyWindowClickThrough(false)}
            >
              Restore Clicks
            </button>
          </Show>
        </div>
      </Show>

      {/* POPOUT BODY */}
      <div class="nt98-popout-body">
        {/* STAGE / TILE POP-OUT */}
        <Show when={props.kind === 'stage' || props.kind === 'tile'}>
          <div class="nt98-popout-media-wrap">
            <Show
              when={visibleVideoStreams().length > 0}
              fallback={
                <Show
                  when={props.kind === 'stage' && snapshot().callActive}
                  fallback={
                    <div class="nt98-popout-waiting">
                      <strong>{props.title}</strong>
                      <span>
                        Voice &amp; Video Stage ready — join a voice room or turn on Camera or
                        Screen Share to stream here.
                      </span>
                    </div>
                  }
                >
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      'justify-content': 'center',
                      gap: '10px',
                      flex: '1 1 0',
                      padding: '16px',
                      'max-width': '620px',
                      width: '100%',
                      margin: '0 auto',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'space-between',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '0.85rem' }}>
                        <Nt98Icon name="speaker" /> Encrypted Voice Call Active
                      </strong>
                      <span class="nt98-badge nt98-badge-green">
                        <Nt98Icon name="lock" /> 48 kHz Opus · E2EE
                      </span>
                    </div>

                    <div class="nt98-stage-voice-cards">
                      <For each={stageVoiceParticipants()}>
                        {(m) => (
                          <div class={`nt98-stage-voice-card ${m.speaking ? 'is-speaking' : ''}`}>
                            <span
                              class="nt98-stage-voice-card-avatar"
                              style={{ 'background-color': m.avatarColor || '#2bd968' }}
                            >
                              {monogramOf(m.displayName, m.handle)}
                            </span>
                            <div class="nt98-stage-voice-card-meta">
                              <span
                                class="nt98-ellipsis"
                                style={{
                                  'font-size': '0.78rem',
                                  'font-weight': '700',
                                  color: 'var(--nt98-ui-text-bright)',
                                }}
                              >
                                {m.displayName}
                              </span>
                              <span
                                class="nt98-ellipsis"
                                style={{
                                  'font-size': '0.68rem',
                                  color: m.micMuted
                                    ? 'var(--nt98-status-danger)'
                                    : m.speaking
                                      ? 'var(--nt98-status-accent)'
                                      : 'var(--nt98-ui-muted)',
                                }}
                              >
                                {m.micMuted
                                  ? 'Mic Muted'
                                  : m.speakerDeafened
                                    ? 'Audio Deafened'
                                    : m.speaking
                                      ? 'Live Audio Active'
                                      : 'Connected'}
                              </span>
                            </div>
                            <Nt98Icon name={m.micMuted ? 'mic-off' : 'mic'} />
                          </div>
                        )}
                      </For>
                    </div>

                    <Show when={snapshot().cameraActive || snapshot().screenActive}>
                      <div style={{ 'font-size': '0.72rem', color: 'var(--nt98-ui-muted)' }}>
                        Connecting local video stream...
                      </div>
                    </Show>
                  </div>
                </Show>
              }
            >
              <div
                class={`nt98-popout-video-grid ${
                  visibleVideoStreams().length === 1 ? 'is-single' : ''
                }`}
                data-tile-count={popoutTileCountAttr()}
              >
                <For each={visibleVideoStreams()}>
                  {([tileId, stream]) => (
                    <div class="nt98-popout-video-cell">
                      <MediaStreamVideo
                        stream={stream}
                        fit={fitMode()}
                        muted={true}
                        mirror={tileId === 'self:camera' && shouldMirrorCameraStream(stream)}
                      />
                      <span class="nt98-popout-tile-tag">{friendlyPopoutTileTag(tileId)}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            {/* Hover Call Controls Overlay */}
            <div class="nt98-popout-media-controls win98-outset">
              <button
                type="button"
                class={`win98-btn ${fitMode() === 'cover' ? 'is-active' : ''}`}
                aria-pressed={fitMode() === 'cover'}
                onClick={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
              >
                {fitMode() === 'contain' ? 'Fit' : 'Fill'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().micMuted ? 'win98-btn-danger is-active' : ''}`}
                aria-pressed={snapshot().micMuted}
                onClick={() => sendChildAction?.('toggle-mic')}
              >
                <Nt98Icon name={snapshot().micMuted ? 'mic-off' : 'mic'} />{' '}
                {snapshot().micMuted ? 'Unmute' : 'Mute'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
                aria-pressed={snapshot().speakerDeafened}
                onClick={() => sendChildAction?.('toggle-deafen')}
              >
                <Nt98Icon name={snapshot().speakerDeafened ? 'speaker-off' : 'speaker'} />{' '}
                {snapshot().speakerDeafened ? 'Undeafen' : 'Deafen'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().cameraActive ? 'win98-btn-primary is-active' : ''}`}
                aria-pressed={snapshot().cameraActive}
                onClick={() => sendChildAction?.('toggle-cam')}
              >
                <Nt98Icon name="video" /> {snapshot().cameraActive ? 'Cam On' : 'Camera'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().screenActive ? 'win98-btn-amber is-active' : ''}`}
                aria-pressed={snapshot().screenActive}
                onClick={() => sendChildAction?.('toggle-screen')}
              >
                <Nt98Icon name={snapshot().screenActive ? 'monitor-live' : 'monitor'} />{' '}
                {snapshot().screenActive ? 'Stop Share' : 'Screen Share'}
              </button>
              <Show when={snapshot().callActive}>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  onClick={() => sendChildAction?.('hang-up')}
                >
                  <Nt98Icon name="phone-off" /> Hang Up
                </button>
              </Show>
            </div>
          </div>
        </Show>

        {/* CHAT POP-OUT */}
        <Show when={props.kind === 'chat'}>
          <div
            class="nt98-popout-chat-wrap"
            onDragOver={(e) => {
              if (e.dataTransfer?.types.includes('Files')) {
                e.preventDefault();
                setFileDropHover(true);
              }
            }}
            onDragLeave={(e) => {
              const next = e.relatedTarget as Node | null;
              if (!next || !e.currentTarget.contains(next)) {
                setFileDropHover(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setFileDropHover(false);
              forwardFileToMain(e.dataTransfer?.files?.[0]);
            }}
          >
            <input
              ref={chatFileInputRef}
              type="file"
              style={{ display: 'none' }}
              onChange={(e) => {
                forwardFileToMain(e.currentTarget.files?.[0]);
                e.currentTarget.value = '';
              }}
            />

            <div ref={logScrollRef} class="nt98-historic-log win98-inset">
              <For each={chatMessages()}>
                {(msg, idx) => (
                  <div
                    ref={(el) =>
                      observePopoutMessageRow(el, msg.channelId || props.targetId, msg.id)
                    }
                    class="nt98-msg-row"
                  >
                    <div class="nt98-msg-main">
                      <span class="nt98-msg-ts">[{msg.timestampHms}]</span>
                      <span class={`nt98-msg-handle ${msg.isSelf ? 'is-self' : ''}`}>
                        &lt;@{msg.senderHandle}&gt;
                      </span>
                      <span class="nt98-msg-body">{msg.body}</span>
                    </div>
                    <div class="nt98-receipt-slot">
                      <Show when={msg.firstSeenHms}>
                        <span class="nt98-single-check" tabIndex={0} aria-label="Seen on screen">
                          <span class="nt98-receipt" aria-hidden="true">
                            ✓
                          </span>
                          <div
                            class="nt98-receipt-tooltip"
                            classList={{ 'is-below': idx() < 2 && chatMessages().length > 2 }}
                            role="tooltip"
                          >
                            <div class="nt98-receipt-tooltip-title">Seen On Screen (Encrypted)</div>
                            <Show
                              when={msg.seenByMembers.length > 0}
                              fallback={
                                <div class="nt98-receipt-member-row">
                                  <span style={{ color: 'var(--nt98-status-accent)' }}>
                                    Seen on screen
                                  </span>
                                  <span style={{ color: 'var(--nt98-ui-muted)' }}>
                                    at {msg.firstSeenHms}
                                  </span>
                                </div>
                              }
                            >
                              <For each={msg.seenByMembers}>
                                {(entry) => (
                                  <div class="nt98-receipt-member-row">
                                    <span style={{ color: 'var(--nt98-status-accent)' }}>
                                      Seen by @{entry.reader_handle}
                                    </span>
                                    <span style={{ color: 'var(--nt98-ui-muted)' }}>
                                      at {entry.formatted_hms}
                                    </span>
                                  </div>
                                )}
                              </For>
                            </Show>
                          </div>
                        </span>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </div>

            {/* Live Preview Deck in Pop-Out */}
            <div class="nt98-live-deck win98-inset" style={{ 'min-height': '64px', 'max-height': '120px' }}>
              <div ref={liveStreamsScrollRef} class="nt98-live-deck-streams">
                <Show
                  when={chatLiveTypers().length > 0}
                  fallback={
                    <div class="nt98-live-idle-placeholder">
                      Live typing preview active
                      <span class="nt98-retro-dots" aria-hidden="true">
                        <span class="nt98-retro-dot">.</span>
                        <span class="nt98-retro-dot">.</span>
                        <span class="nt98-retro-dot">.</span>
                      </span>
                    </div>
                  }
                >
                  <div class="nt98-live-streams-stack">
                    <For each={chatLiveTypers()}>
                      {(stream) => (
                        <div class={`nt98-live-stream-line ${stream.isSelf ? 'is-self-stream' : ''}`}>
                          <span class="nt98-live-stream-user">@{stream.senderHandle}:</span>
                          <span>{stream.liveText}</span>
                          <span class="nt98-retro-dots" aria-hidden="true">
                            <span class="nt98-retro-dot">.</span>
                            <span class="nt98-retro-dot">.</span>
                            <span class="nt98-retro-dot">.</span>
                          </span>
                          <Show when={stream.isBackspace}>
                            <span class="nt98-live-backspace-tag">BACKSPACE</span>
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>

            <form class="nt98-input-bar win98-outset-thin" onSubmit={submitChat}>
              <div class="nt98-input-field-wrap win98-inset">
                <span class="nt98-prompt-prefix">{chatChannelName()} &gt;</span>
                <input
                  type="text"
                  class="nt98-console-input"
                  aria-label={`Message ${chatChannelName()}`}
                  value={draft()}
                  onInput={(e) => {
                    const val = e.currentTarget.value;
                    setDraft(val);
                    sendChildAction?.('send-keystroke', {
                      text: val,
                      cursorPos: e.currentTarget.selectionStart ?? val.length,
                      channelId: props.targetId,
                    });
                  }}
                  placeholder={`Message ${chatChannelName()} (Enter to send)...`}
                  autocomplete="off"
                  spellcheck={false}
                />
              </div>

              <button
                type="button"
                class="win98-btn"
                onClick={() => chatFileInputRef?.click()}
                aria-label="Send Encrypted File"
                data-tip-title="Send Encrypted File (Direct P2P)"
                data-tip="Pick any file to stream directly peer-to-peer with zero cloud storage."
              >
                <Nt98Icon name="paperclip" />
              </button>

              <button type="submit" class="win98-btn win98-btn-primary">
                Send ↵
              </button>
            </form>
          </div>
        </Show>

        {/* FILES POP-OUT */}
        <Show when={props.kind === 'files'}>
          <div class="nt98-popout-files-wrap win98-inset">
            <input
              ref={filesPickerRef}
              type="file"
              style={{ display: 'none' }}
              onChange={(e) => {
                forwardFileToMain(e.currentTarget.files?.[0]);
                e.currentTarget.value = '';
              }}
            />

            <div class="nt98-filehub-head">
              <strong>
                <Nt98Icon name="folder" /> P2P File Share ({activeTransfers().length} active)
              </strong>
              <span class="nt98-filehub-target">→ {chatChannelName()}</span>
            </div>

            <div
              class={`nt98-filehub-drop win98-inset ${fileDropHover() ? 'is-hover' : ''}`}
              onDragOver={(e) => {
                if (e.dataTransfer?.types.includes('Files')) {
                  e.preventDefault();
                  e.stopPropagation();
                  setFileDropHover(true);
                }
              }}
              onDragLeave={(e) => {
                const next = e.relatedTarget as Node | null;
                if (!next || !e.currentTarget.contains(next)) {
                  setFileDropHover(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setFileDropHover(false);
                forwardFileToMain(e.dataTransfer?.files?.[0]);
              }}
            >
              <div class="nt98-filehub-drop-title">Drag &amp; drop a file here</div>
              <div class="nt98-filehub-drop-sub">
                Direct peer-to-peer · end-to-end encrypted · zero cloud storage
              </div>
              <button
                type="button"
                class="win98-btn win98-btn-primary"
                onClick={() => filesPickerRef?.click()}
              >
                Select File to Send (Direct P2P)
              </button>
            </div>

            <Show
              when={activeTransfers().length > 0}
              fallback={
                <div class="nt98-filehub-empty">
                  No active P2P transfers. Completed transfers vanish automatically with zero file
                  history left behind.
                </div>
              }
            >
              <div class="nt98-filehub-list" role="list" aria-label="Active file transfers">
                <For each={activeTransfers()}>
                  {(t) => (
                    <div class="nt98-filehub-card win98-outset-thin" role="listitem">
                      <div class="nt98-filehub-card-top">
                        <strong
                          class="nt98-filehub-file"
                          title={t.file_name}
                          style={{
                            'min-width': '0',
                            'overflow-wrap': 'anywhere',
                            'word-break': 'break-word',
                          }}
                        >
                          {t.file_name}
                        </strong>
                        <span class="nt98-filehub-size">
                          {formatBytes(t.transferred_bytes)} / {formatBytes(t.total_bytes)}
                        </span>
                      </div>
                      <div class="nt98-filehub-phase">
                        {phaseLabel(t)}
                        <Show when={t.sender_handle}> · @{t.sender_handle}</Show>
                      </div>
                      <div class="nt98-filehub-bar" aria-label="Transfer progress">
                        <div
                          class="nt98-filehub-bar-fill"
                          style={{ width: `${ratioPct(t).toFixed(1)}%` }}
                        />
                        <span class="nt98-filehub-bar-text">{ratioPct(t).toFixed(1)}%</span>
                      </div>
                      <div class="nt98-filehub-meta">
                        <span>{t.throughput_mbps.toFixed(1)} MB/s</span>
                        <span>
                          {t.chunks_done ?? 0}/{t.total_chunks ?? '?'} chunks · Cache: 0 B
                        </span>
                      </div>
                      <Show when={t.status_note}>
                        <div class="nt98-filehub-note">{t.status_note}</div>
                      </Show>
                      <div class="nt98-filehub-actions">
                        <Show when={t.can_accept}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            onClick={() =>
                              sendChildAction?.('accept-transfer', {
                                transferId: t.transfer_id,
                                channelId: props.targetId,
                              })
                            }
                          >
                            Accept &amp; Save
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="win98-btn win98-btn-danger"
                          onClick={() =>
                            sendChildAction?.('abort-transfer', {
                              transferId: t.transfer_id,
                              channelId: props.targetId,
                            })
                          }
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={isTauri}>
        <div
          class="nt98-popout-resize-grip"
          onPointerDown={(e) => {
            if (e.button === 0) {
              e.preventDefault();
              void ipcStartResizeDragging('SouthEast');
            }
          }}
          data-tip-title="Resize Window"
          data-tip="Drag the bottom-right corner to resize this pop-out window."
        />
      </Show>
      <Win98Tooltip />
    </main>
  );
};
