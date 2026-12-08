/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Native OS Pop-Out Window Shell
   - Renders popped-out `stage`, `tile`, `chat`, or `files` in its own OS window
   - Connects to main window via `popoutManager.connectAsPopoutChild(...)` for
     live state snapshots + 60fps local loopback WebRTC `MediaStream`s
   - Custom top bar with [📌 Pin On Top], [👻 Ghost Bar] (fades to opacity 0.04
     when mouse leaves, restores on hover), [_] Minimize, and [↙ Dock Back]/[×]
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
import type { PopoutPanelKind } from '../types/nt98';
import { MediaStreamVideo } from './MediaStreamVideo';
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

function asciiBar(ratio: number, slots = 24): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * slots);
  return `[${'█'.repeat(filled)}${'░'.repeat(Math.max(0, slots - filled))}] ${(clamped * 100).toFixed(1)}%`;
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
  const [ghostTouched, setGhostTouched] = createSignal(false);
  const [fitMode, setFitMode] = createSignal<'contain' | 'cover'>('contain');
  const [draft, setDraft] = createSignal('');
  let logScrollRef: HTMLDivElement | undefined;
  let liveStreamsScrollRef: HTMLDivElement | undefined;
  let sendChildAction: ((type: string, payload?: unknown) => void) | null = null;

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

  onMount(() => {
    const conn = popoutManager.connectAsPopoutChild(windowLabel, {
      onSnapshot: (s: PopoutSyncSnapshot) => {
        setSnapshot(s);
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
        setStreams((prev) => ({ ...prev, [tileId]: stream }));
      },
      onForceClose: () => {
        closeSelfWindow();
      },
    });
    sendChildAction = conn.sendAction;
    conn.sendAction('request-sync', { kind: props.kind, targetId: props.targetId });

    onCleanup(() => {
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
      .map((s) => `${s.senderHandle}:${s.liveText.length}:${s.cursorPos}`)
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
    setPinned(next);
    // Auto-enable Ghost Bar when pinning on top so the titlebar stays unobtrusive over games
    if (next && !ghostTouched()) {
      setGhostBar(true);
    }
    void ipcSetAlwaysOnTop(next);
  };

  const toggleGhost = () => {
    setGhostTouched(true);
    setGhostBar((g) => !g);
  };

  const visibleVideoStreams = createMemo(() => {
    const entries = Object.entries(streams());
    if (props.kind === 'tile') {
      const exact = entries.filter(([id]) => id === props.targetId);
      return exact.length > 0 ? exact : entries.slice(0, 1);
    }
    return entries;
  });

  const submitChat = (e: Event) => {
    e.preventDefault();
    const text = draft().trim();
    if (!text) return;
    sendChildAction?.('send-msg', { text, channelId: props.targetId });
    setDraft('');
  };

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
            onClick={togglePin}
            data-tip-title="Pin Always On Top"
            data-tip="Keep this popped-out window above games and all other desktop windows."
          >
            <span class="nt98-btn-label-full">📌 {pinned() ? 'Pinned' : 'Pin On Top'}</span>
            <span class="nt98-btn-label-short">📌</span>
          </button>

          <button
            type="button"
            class={`win98-btn nt98-popout-btn ${ghostBar() ? 'win98-btn-amber is-active' : ''}`}
            onClick={toggleGhost}
            data-tip-title="Ghost Bar Mode"
            data-tip="When enabled, this top bar fades to near-invisible (4% opacity) until you hover the window."
          >
            <span class="nt98-btn-label-full">👻 Ghost Bar</span>
            <span class="nt98-btn-label-short">👻</span>
          </button>

          <button
            type="button"
            class="win98-btn nt98-popout-btn"
            onClick={dockBackAndClose}
            data-tip-title="Dock Back to Main Window"
            data-tip="Close this pop-out window and return the panel to the main AGORA98 console."
          >
            <span class="nt98-btn-label-full">↙ Dock Back</span>
            <span class="nt98-btn-label-short">↙</span>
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
              ×
            </button>
          </Show>
        </div>
      </header>

      {/* POPOUT BODY */}
      <div class="nt98-popout-body">
        {/* STAGE / TILE POP-OUT */}
        <Show when={props.kind === 'stage' || props.kind === 'tile'}>
          <div class="nt98-popout-media-wrap">
            <Show
              when={visibleVideoStreams().length > 0}
              fallback={
                <div class="nt98-popout-waiting">
                  <strong>{props.title}</strong>
                  <span>
                    {snapshot().callActive
                      ? 'Waiting for 60fps local loopback video stream from main window...'
                      : 'Voice / Video stage active — start Camera or Screen Share in AGORA98 to stream here.'}
                  </span>
                </div>
              }
            >
              <div
                class={`nt98-popout-video-grid ${
                  visibleVideoStreams().length === 1 ? 'is-single' : ''
                }`}
              >
                <For each={visibleVideoStreams()}>
                  {([tileId, stream]) => (
                    <div class="nt98-popout-video-cell">
                      <MediaStreamVideo
                        stream={stream}
                        fit={fitMode()}
                        muted={
                          tileId.startsWith('self:') ||
                          tileId.endsWith(':camera') ||
                          snapshot().speakerDeafened
                        }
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
                onClick={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
              >
                {fitMode() === 'contain' ? 'Fit' : 'Fill'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().micMuted ? 'win98-btn-danger is-active' : ''}`}
                onClick={() => sendChildAction?.('toggle-mic')}
              >
                {snapshot().micMuted ? '🎤 Unmute' : '🎤 Mute'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
                onClick={() => sendChildAction?.('toggle-deafen')}
              >
                {snapshot().speakerDeafened ? '🔇 Undeafen' : '🔊 Deafen'}
              </button>
              <button
                type="button"
                class={`win98-btn ${snapshot().cameraActive ? 'win98-btn-primary is-active' : ''}`}
                onClick={() => sendChildAction?.('toggle-cam')}
              >
                {snapshot().cameraActive ? '📹 Cam On' : '📹 Camera'}
              </button>
              <Show when={snapshot().callActive}>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  onClick={() => sendChildAction?.('hang-up')}
                >
                  ☎ Hang Up
                </button>
              </Show>
            </div>
          </div>
        </Show>

        {/* CHAT POP-OUT */}
        <Show when={props.kind === 'chat'}>
          <div class="nt98-popout-chat-wrap">
            <div ref={logScrollRef} class="nt98-historic-log win98-inset">
              <For each={chatMessages()}>
                {(msg, idx) => (
                  <div class="nt98-msg-row">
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
              <button type="submit" class="win98-btn win98-btn-primary">
                Send ↵
              </button>
            </form>
          </div>
        </Show>

        {/* FILES POP-OUT */}
        <Show when={props.kind === 'files'}>
          <div class="nt98-popout-files-wrap win98-inset">
            <div class="nt98-sidebar-section-label">
              Zero-Cache P2P BLAKE3 Bao Transfers ({activeTransfers().length} active)
            </div>
            <Show
              when={activeTransfers().length > 0}
              fallback={
                <div class="nt98-popout-waiting">
                  <strong>No active P2P transfers</strong>
                  <span>
                    Drop a file in the main AGORA98 window to monitor real-time zero-cache P2P
                    progress here. Completed transfers vanish automatically.
                  </span>
                </div>
              }
            >
              <For each={activeTransfers()}>
                {(t) => {
                  const ratio = () => (t.total_bytes > 0 ? t.transferred_bytes / t.total_bytes : 0);
                  return (
                    <div class="nt98-p2p-widget">
                      <div class="nt98-p2p-top">
                        <strong>{t.file_name}</strong>
                        <span style={{ color: 'var(--nt98-status-accent)' }}>
                          {formatBytes(t.transferred_bytes)} / {formatBytes(t.total_bytes)}
                        </span>
                      </div>
                      <div class="nt98-p2p-ascii-bar">{asciiBar(ratio())}</div>
                      <div class="nt98-p2p-meta-grid">
                        <span>Rate: {t.throughput_mbps.toFixed(1)} MB/s</span>
                        <span>Peers: {t.active_peers}</span>
                        <span>Cache: 0 B</span>
                        <span>Bao: {t.blake3_bao_root_hex.slice(0, 16)}…</span>
                      </div>
                    </div>
                  );
                }}
              </For>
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
