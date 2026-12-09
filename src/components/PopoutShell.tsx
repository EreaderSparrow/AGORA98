/* ==========================================================================
   AGORA98 / NT98 v0.5.2 — Native OS Pop-Out Window Shell
   - Renders popped-out `part1`, `part2` (combined 2A + 2B), `part3`, `stage`,
     `tile`, `chat`, or `files` in its own freely movable OS window
   - Custom top bar with free OS drag (`data-tauri-drag-region` + `ipcStartDragging`),
     [Pin On Top] (independent of Ghost Bar), [Ghost Bar] (fades to 0.04 opacity
     when mouse leaves, restores on hover), [Ghost Click-Through], and [Dock Back]
   - Part 2 popout supports vertical 2A/2B swapping (Voice/Video <-> Chat up & down)
   - Part 3 popout enforces strict 2-tab [Members] OR [Files] view (zero Split view)
   - Camera & Screen Share controls strictly require an active voice call first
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
  ipcStartDragging,
  ipcStartResizeDragging,
  ipcToggleMaximizeWindow,
  isMacOsPlatform,
  isTauriRuntime,
} from '../bridge/tauriIpc';
import type {
  EphemeralTransferDescriptor,
  PopoutPanelKind,
  PresenceMemberState,
  RightPanelTabId,
  ServerMemberRecord,
  UserPresenceStatus,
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
  activeChannelId: 'general',
  activeServerName: 'AGORA98 Server',
  connectedVoiceRoomId: null,
  relayLive: false,
  localHandle: 'you',
  localDisplayName: 'Operator',
  localAvatarColor: '#2bd968',
  localPresence: 'online',
  textChannels: [],
  voiceRooms: [],
  voiceOccupants: [],
  onlineMembers: [],
  offlineMembers: [],
  rightPanelTab: 'members',
  mediaStageDock: 'top',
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

  const hasChatFeed = () => props.kind === 'chat' || props.kind === 'part2';
  const followsActiveChannel = () =>
    props.kind === 'part1' || props.kind === 'part2' || props.kind === 'part3';

  const effectiveChannelId = createMemo(() => {
    if (followsActiveChannel()) {
      return snapshot().activeChannelId || props.targetId || 'general';
    }
    return props.targetId || snapshot().activeChannelId || 'general';
  });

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

    // 0.85-threshold IntersectionObserver in detached Chat / Part 2 window for single-✓ read receipts
    if (hasChatFeed() && typeof IntersectionObserver !== 'undefined' && logScrollRef) {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio >= 0.85) {
              const target = entry.target as HTMLElement;
              const chId = target.dataset.channelId || effectiveChannelId();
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

  const targetFeed = createMemo(() => {
    if (followsActiveChannel()) return undefined;
    return snapshot().byTargetId?.[props.targetId];
  });
  const chatChannelName = createMemo(
    () => targetFeed()?.channelName || snapshot().activeChannelName,
  );
  const chatMessages = createMemo(() => targetFeed()?.messages ?? snapshot().messages);
  const chatLiveTypers = createMemo(() => targetFeed()?.liveTypers ?? snapshot().liveTypers);
  const activeTransfers = createMemo(() => targetFeed()?.transfers ?? snapshot().transfers);

  const activeRightTab = createMemo<RightPanelTabId>(() =>
    snapshot().rightPanelTab === 'files' ? 'files' : 'members',
  );
  const isStageFirstInPart2 = createMemo(() => snapshot().mediaStageDock !== 'bottom');

  const stageVoiceParticipants = createMemo<PresenceMemberState[]>(() => {
    const ext = snapshot();
    if (Array.isArray(ext.voiceOccupants) && ext.voiceOccupants.length > 0) {
      return ext.voiceOccupants;
    }
    if (!ext.callActive) return [];
    const selfHandle = ext.localHandle || 'you';
    const selfName = ext.localDisplayName || 'You (Connected)';
    return [
      {
        handle: selfHandle,
        displayName: selfName,
        avatarColor: ext.localAvatarColor || '#2bd968',
        online: true,
        voiceRoomId: ext.connectedVoiceRoomId || 'active',
        micMuted: ext.micMuted,
        speakerDeafened: ext.speakerDeafened,
        cameraOn: ext.cameraActive,
        screenOn: ext.screenActive,
        speaking: !ext.micMuted,
        lastSeenMs: Date.now(),
      },
    ];
  });

  createEffect(() => {
    const msgCount = chatMessages().length;
    if (hasChatFeed() && msgCount >= 0 && logScrollRef) {
      queueMicrotask(() => {
        if (logScrollRef) logScrollRef.scrollTop = logScrollRef.scrollHeight;
      });
    }
  });

  createEffect(() => {
    const streamSig = chatLiveTypers()
      .map((s) => `${s.senderHandle}:${s.liveText.length}:${s.cursorPos}:${s.isBackspace ? 1 : 0}`)
      .join('|');
    if (hasChatFeed() && streamSig.length >= 0 && liveStreamsScrollRef) {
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
      if (
        Array.isArray(vTracks) &&
        vTracks.length > 0 &&
        vTracks.every((t) => t.readyState === 'ended')
      ) {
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
      channelId: followsActiveChannel() ? effectiveChannelId() : props.targetId,
    });
  };

  const submitChat = (e: Event) => {
    e.preventDefault();
    const text = draft().trim();
    if (!text) return;
    if (followsActiveChannel()) {
      sendChildAction?.('send-msg', { text, channelId: effectiveChannelId() });
    } else {
      sendChildAction?.('send-msg', { text, channelId: props.targetId });
    }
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

  const camDisabled = () => !snapshot().callActive && !snapshot().cameraActive;
  const screenDisabled = () => !snapshot().callActive && !snapshot().screenActive;

  /* ------------------------------------------------------------------------
     Shared Sub-Surfaces (reused cleanly across `stage`, `chat`, `files`,
     `part2` [combined 2A + 2B], and `part3` [Members OR Files])
     ------------------------------------------------------------------------ */

  const renderStageSurface = (inPart2 = false) => (
    <div class={`nt98-popout-media-wrap ${inPart2 ? 'is-in-part2' : ''}`}>
      <Show
        when={visibleVideoStreams().length > 0}
        fallback={
          <Show
            when={(props.kind === 'stage' || props.kind === 'part2') && snapshot().callActive}
            fallback={
              <div class="nt98-popout-waiting">
                <strong>
                  {inPart2 ? 'Voice & Video Stage (2A)' : props.title}
                </strong>
                <span>
                  Voice &amp; Video Stage ready — join a voice room first, then turn on Camera or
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
                padding: inPart2 ? '10px 14px' : '16px',
                'max-width': '640px',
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
          class={`nt98-popout-video-grid ${visibleVideoStreams().length === 1 ? 'is-single' : ''}`}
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

      {/* Call Controls Bar — Camera & Screen Share require an active call first */}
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
          disabled={camDisabled()}
          aria-pressed={snapshot().cameraActive}
          onClick={() => {
            if (camDisabled()) return;
            sendChildAction?.('toggle-cam');
          }}
          data-tip-title={
            camDisabled() ? 'Join a Call First to Enable Camera' : 'Toggle Video Camera'
          }
          data-tip={
            camDisabled()
              ? 'Video calling requires an active voice call first.'
              : 'Turn your camera on or off in the current call.'
          }
        >
          <Nt98Icon name="video" /> {snapshot().cameraActive ? 'Cam On' : 'Camera'}
        </button>
        <button
          type="button"
          class={`win98-btn ${snapshot().screenActive ? 'win98-btn-amber is-active' : ''}`}
          disabled={screenDisabled()}
          aria-pressed={snapshot().screenActive}
          onClick={() => {
            if (screenDisabled()) return;
            sendChildAction?.('toggle-screen');
          }}
          data-tip-title={
            screenDisabled() ? 'Join a Call First to Share Screen' : 'Toggle Screen Share'
          }
          data-tip={
            screenDisabled()
              ? 'Screen sharing requires an active voice call first.'
              : 'Start or stop uncapped screen sharing in the current call.'
          }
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
        <Show when={inPart2}>
          <button
            type="button"
            class="win98-btn"
            aria-label="Swap Voice/Video and Chat Up or Down"
            onClick={() => sendChildAction?.('swap-part2-vertical')}
            data-tip-title="Swap 2A / 2B (Up & Down)"
            data-tip="Swap the Voice/Video Stage and Chat Console vertically."
          >
            <Nt98Icon name={isStageFirstInPart2() ? 'chevron-down' : 'chevron-up'} size={10} />{' '}
            Swap 2A/2B
          </button>
        </Show>
      </div>
    </div>
  );

  const renderChatSurface = () => (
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
                observePopoutMessageRow(el, msg.channelId || effectiveChannelId(), msg.id)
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
      <div class="nt98-live-deck win98-inset" style={{ 'min-height': '58px', 'max-height': '116px' }}>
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
                channelId: effectiveChannelId(),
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
  );

  const renderFilesSurface = () => (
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
                          channelId: effectiveChannelId(),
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
                        channelId: effectiveChannelId(),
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
  );

  const renderMemberCard = (m: ServerMemberRecord) => (
    <div
      class={`nt98-member-row nt98-rightdock-member ${m.online ? 'is-online' : 'is-offline'} ${
        m.speaking ? 'is-speaking' : ''
      }`}
    >
      <div class="nt98-rightdock-member-main">
        <span
          class="nt98-member-avatar-monogram"
          style={{ 'background-color': m.avatarColor || '#2bd968' }}
        >
          {monogramOf(m.displayName, m.handle)}
        </span>
        <span class={`nt98-dot nt98-member-presence-dot ${m.online ? 'is-online' : ''}`} />
        <div class="nt98-member-identity">
          <span class="nt98-rightdock-member-name">
            {m.displayName}
            {m.handle === snapshot().localHandle ? ' (you)' : ''}
          </span>
          <span class="nt98-member-handle-sub">@{m.handle}</span>
        </div>
        <Show when={m.handle !== snapshot().localHandle}>
          <div class="nt98-member-quick-actions">
            <button
              type="button"
              class="win98-btn nt98-rightdock-dm-btn"
              aria-label={`Message @${m.handle}`}
              onClick={() => sendChildAction?.('open-friend-dm', m.handle)}
              data-tip-title={`Message @${m.handle}`}
              data-tip="Open a private end-to-end encrypted Direct Message."
            >
              <Nt98Icon name="chat" />
            </button>
            <button
              type="button"
              class="win98-btn nt98-rightdock-dm-btn"
              aria-label={`Call @${m.handle}`}
              onClick={() => sendChildAction?.('call-friend', m.handle)}
              data-tip-title={`Call @${m.handle}`}
              data-tip="Start an end-to-end encrypted voice call."
            >
              <Nt98Icon name="phone" />
            </button>
            <button
              type="button"
              class="win98-btn nt98-rightdock-dm-btn"
              aria-label={`Add Friend @${m.handle}`}
              onClick={() =>
                sendChildAction?.('add-friend', { handle: m.handle, displayName: m.displayName })
              }
              data-tip-title={`Send Friend Request to @${m.handle}`}
              data-tip="Send an encrypted friend request."
            >
              <Nt98Icon name="user-plus" />
            </button>
          </div>
        </Show>
      </div>
    </div>
  );

  return (
    <main
      class={`nt98-popout-shell win98-window-frame ${
        snapshot().crispPixelMode ? 'nt98-crisp-pixel' : 'nt98-smoothed-font'
      } ${snapshot().reduceAnimations ? 'nt98-reduce-motion' : ''}`}
      data-theme={snapshot().themePreset}
      data-accent={snapshot().accentIntensity}
      data-popout-kind={props.kind}
      style={popoutRootStyle()}
    >
      {/* Sleek Custom Pop-Out Top Bar with Free Drag, Pin On Top & Ghost Bar */}
      <header
        class={`nt98-popout-topbar ${ghostBar() ? 'is-ghost' : ''}`}
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button !== 0 || e.detail > 1) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest('button, input, select, textarea, a, [role="button"]')) return;
          void ipcStartDragging();
        }}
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
          <Show when={props.kind === 'part2'}>
            <button
              type="button"
              class="win98-btn nt98-popout-btn"
              onClick={() => sendChildAction?.('swap-part2-vertical')}
              aria-label="Swap Voice/Video and Chat Up or Down"
              data-tip-title="Swap 2A / 2B (Up & Down)"
              data-tip="Swap the Voice/Video Console and Chat Console vertically."
            >
              <span class="nt98-btn-label-full">
                <Nt98Icon name={isStageFirstInPart2() ? 'chevron-down' : 'chevron-up'} size={10} />{' '}
                Swap 2A/2B
              </span>
              <span class="nt98-btn-label-short">
                <Nt98Icon name={isStageFirstInPart2() ? 'chevron-down' : 'chevron-up'} size={10} />
              </span>
            </button>
          </Show>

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
        {/* PART 1 POP-OUT: Channels, Voice Rooms & User Hardware Dock */}
        <Show when={props.kind === 'part1'}>
          <div class="nt98-popout-part1-wrap">
            <div class="nt98-server-header win98-outset-thin">
              <div class="nt98-server-header-top">
                <strong class="nt98-ellipsis">{snapshot().activeServerName || 'AGORA98'}</strong>
                <span
                  class={`nt98-dot ${snapshot().relayLive ? 'is-online' : 'is-warn'}`}
                  aria-hidden="true"
                />
              </div>
            </div>

            <div class="nt98-popout-part1-scroll win98-inset">
              <div class="nt98-sidebar-section-header">
                <span># TEXT CHANNELS</span>
              </div>
              <For each={snapshot().textChannels ?? []}>
                {(ch) => (
                  <button
                    type="button"
                    class={`nt98-channel-item ${
                      snapshot().activeChannelId === ch.id ? 'is-active' : ''
                    }`}
                    onClick={() => sendChildAction?.('select-channel', ch.id)}
                  >
                    <span class="nt98-ellipsis"># {ch.name}</span>
                  </button>
                )}
              </For>

              <div class="nt98-sidebar-section-header" style={{ 'margin-top': '10px' }}>
                <span>VOICE ROOMS</span>
                <Show when={snapshot().connectedVoiceRoomId}>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger nt98-tile-btn"
                    onClick={() => sendChildAction?.('hang-up')}
                  >
                    Disconnect
                  </button>
                </Show>
              </div>
              <For each={snapshot().voiceRooms ?? []}>
                {(vr) => {
                  const isConnected = () => snapshot().connectedVoiceRoomId === vr.id;
                  return (
                    <button
                      type="button"
                      class={`nt98-channel-item ${isConnected() ? 'is-active' : ''}`}
                      onClick={() => sendChildAction?.('toggle-voice-room', vr.id)}
                    >
                      <span
                        class="nt98-ellipsis"
                        style={{ display: 'inline-flex', 'align-items': 'center', gap: '5px' }}
                      >
                        <Nt98Icon name="speaker" /> {vr.name}
                      </span>
                      <span class={`nt98-badge ${isConnected() ? 'nt98-badge-green' : ''}`}>
                        {isConnected() ? 'LIVE' : vr.occupantCount > 0 ? vr.occupantCount : 'Join'}
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>

            {/* Bottom User Profile & Call-Gated Hardware Dock */}
            <div class="nt98-user-dock win98-outset-thin">
              <div class="nt98-user-dock-profile">
                <span
                  class="nt98-avatar-badge"
                  style={{ 'background-color': snapshot().localAvatarColor || '#2bd968' }}
                >
                  {monogramOf(snapshot().localDisplayName || '', snapshot().localHandle || '')}
                </span>
                <div class="nt98-user-dock-meta">
                  <strong class="nt98-ellipsis">{snapshot().localDisplayName || 'Operator'}</strong>
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '4px' }}>
                    <span class="nt98-ellipsis" style={{ 'font-size': '0.66rem', color: 'var(--nt98-ui-muted)' }}>
                      @{snapshot().localHandle || 'you'}
                    </span>
                    <select
                      class="nt98-select"
                      aria-label="Presence Status"
                      style={{ padding: '1px 18px 1px 4px', 'font-size': '0.66rem' }}
                      value={snapshot().localPresence || 'online'}
                      onChange={(e) =>
                        sendChildAction?.(
                          'set-presence',
                          e.currentTarget.value as UserPresenceStatus,
                        )
                      }
                    >
                      <option value="online">Online</option>
                      <option value="idle">Idle</option>
                      <option value="dnd">Do Not Disturb</option>
                      <option value="invisible">Invisible</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="nt98-user-dock-controls">
                <button
                  type="button"
                  class={`win98-btn ${snapshot().micMuted ? 'win98-btn-danger is-active' : ''}`}
                  aria-label={snapshot().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
                  onClick={() => sendChildAction?.('toggle-mic')}
                >
                  <Nt98Icon name={snapshot().micMuted ? 'mic-off' : 'mic'} />
                </button>
                <button
                  type="button"
                  class={`win98-btn ${snapshot().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
                  aria-label={snapshot().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
                  onClick={() => sendChildAction?.('toggle-deafen')}
                >
                  <Nt98Icon name={snapshot().speakerDeafened ? 'speaker-off' : 'speaker'} />
                </button>
                <button
                  type="button"
                  class={`win98-btn ${snapshot().cameraActive ? 'win98-btn-primary is-active' : ''}`}
                  disabled={camDisabled()}
                  aria-label="Toggle Video Camera"
                  onClick={() => {
                    if (camDisabled()) return;
                    sendChildAction?.('toggle-cam');
                  }}
                  data-tip-title={
                    camDisabled() ? 'Join a Call First to Enable Camera' : 'Toggle Video Camera'
                  }
                  data-tip={
                    camDisabled()
                      ? 'Video calling requires an active voice call first.'
                      : 'Turn your camera on or off in the active call.'
                  }
                >
                  <Nt98Icon name={snapshot().cameraActive ? 'video' : 'video-off'} />
                </button>
                <button
                  type="button"
                  class={`win98-btn ${snapshot().screenActive ? 'win98-btn-amber is-active' : ''}`}
                  disabled={screenDisabled()}
                  aria-label="Toggle Screen Share"
                  onClick={() => {
                    if (screenDisabled()) return;
                    sendChildAction?.('toggle-screen');
                  }}
                  data-tip-title={
                    screenDisabled() ? 'Join a Call First to Share Screen' : 'Toggle Screen Share'
                  }
                  data-tip={
                    screenDisabled()
                      ? 'Screen sharing requires an active voice call first.'
                      : 'Start or stop uncapped screen sharing in the active call.'
                  }
                >
                  <Nt98Icon name={snapshot().screenActive ? 'monitor-live' : 'monitor'} />
                </button>
                <button
                  type="button"
                  class="win98-btn"
                  aria-label="Open Settings"
                  onClick={() => sendChildAction?.('open-settings', 'audio-video')}
                >
                  <Nt98Icon name="settings" />
                </button>
              </div>
            </div>
          </div>
        </Show>

        {/* PART 2 POP-OUT: Combined Voice/Video (2A) + Chat (2B) with Vertical Up/Down Swap */}
        <Show when={props.kind === 'part2'}>
          <div
            class="nt98-popout-part2-wrap"
            data-dock={snapshot().mediaStageDock || 'top'}
          >
            <div
              class="nt98-popout-part2-stage"
              style={{ order: isStageFirstInPart2() ? 0 : 2 }}
            >
              {renderStageSurface(true)}
            </div>
            <div
              class="nt98-popout-part2-chat"
              style={{ order: isStageFirstInPart2() ? 1 : 0 }}
            >
              {renderChatSurface()}
            </div>
          </div>
        </Show>

        {/* PART 3 POP-OUT: Strict Two-Tab Members OR Files (Zero Split View) */}
        <Show when={props.kind === 'part3'}>
          <div class="nt98-popout-part3-wrap">
            <div class="nt98-rightdock-tabs win98-outset-thin" style={{ padding: '3px' }}>
              <button
                type="button"
                class={`win98-btn nt98-rightdock-tab ${
                  activeRightTab() === 'members' ? 'win98-btn-primary is-active' : ''
                }`}
                aria-pressed={activeRightTab() === 'members'}
                onClick={() => sendChildAction?.('set-right-tab', 'members')}
              >
                <Nt98Icon name="users" /> Members ({(snapshot().onlineMembers?.length ?? 0) + (snapshot().offlineMembers?.length ?? 0)})
              </button>
              <button
                type="button"
                class={`win98-btn nt98-rightdock-tab ${
                  activeRightTab() === 'files' ? 'win98-btn-primary is-active' : ''
                }`}
                aria-pressed={activeRightTab() === 'files'}
                onClick={() => sendChildAction?.('set-right-tab', 'files')}
              >
                <Nt98Icon name="folder" /> Files ({activeTransfers().length})
              </button>
            </div>

            <Show when={activeRightTab() === 'members'} fallback={renderFilesSurface()}>
              <div class="nt98-member-list-scroll win98-inset" style={{ flex: '1 1 0', 'min-height': 0, padding: '6px' }}>
                <div class="nt98-member-group-header">
                  ONLINE — {snapshot().onlineMembers?.length ?? 0}
                </div>
                <For each={snapshot().onlineMembers ?? []}>
                  {(m) => renderMemberCard(m)}
                </For>

                <Show when={(snapshot().offlineMembers?.length ?? 0) > 0}>
                  <div class="nt98-member-group-header is-offline-group">
                    OFFLINE — {snapshot().offlineMembers?.length ?? 0}
                  </div>
                  <For each={snapshot().offlineMembers ?? []}>
                    {(m) => renderMemberCard(m)}
                  </For>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

        {/* INDIVIDUAL STAGE / TILE POP-OUT */}
        <Show when={props.kind === 'stage' || props.kind === 'tile'}>
          {renderStageSurface(false)}
        </Show>

        {/* INDIVIDUAL CHAT POP-OUT */}
        <Show when={props.kind === 'chat'}>
          {renderChatSurface()}
        </Show>

        {/* INDIVIDUAL FILES POP-OUT */}
        <Show when={props.kind === 'files'}>
          {renderFilesSurface()}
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
