import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { roleLabelOf } from '../bridge/liveRelayClient';
import {
  acceptFriendRequest,
  activeChannel,
  activeChannelMessages,
  activeDmId,
  addFriendByInviteOrHandle,
  callFriend,
  combinedLiveStreams,
  commitFlightGhost,
  commitLocalMessage,
  dmThreadsAll,
  dockBackOsWindow,
  ephemeralTransfers,
  friendsList,
  getFriendshipStatus,
  handleLocalInputUpdate,
  isFriendAccepted,
  isPanelPoppedOut,
  lastStaleDropBanner,
  layoutConfig,
  localDraft,
  localHandle,
  normalizeColumnOrder,
  notifyMessageViewportIntersected,
  offlineServerMembers,
  onlineServerMembers,
  openFriendDm,
  popOutPanelToOsWindow,
  poppedOutWindows,
  relayStatus,
  seedRealLocalFile,
  setMemberListOpen,
  shiftWorkspaceColumn,
  swapPart2VerticalOrder,
  toggleTraySuspension,
  traySuspended,
  updateLayoutConfig,
  userProfile,
} from '../state/consoleStore';
import type { RightPanelTabId, ServerMemberRecord } from '../types/nt98';
import { EphemeralTransferWidget } from './EphemeralTransferWidget';
import { NotificationMuteButton } from './NotificationMuteMenu';
import { Nt98Icon } from './Nt98Icons';
import { P2pFileHubPanel } from './P2pFileHubPanel';
import { restoreAllPopoutHudClicks } from './stageLayoutHelper';

function memberInitials(displayName: string, handle: string): string {
  const src = (displayName || handle || 'A9').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return src.slice(0, 2).toUpperCase();
}

export const ConsoleViewport: Component<{ hideHeader?: boolean }> = (props) => {
  let logScrollRef: HTMLDivElement | undefined;
  let liveStreamsScrollRef: HTMLDivElement | undefined;
  let inputRef: HTMLInputElement | undefined;
  let fileInputRef: HTMLInputElement | undefined;
  let intersectionObserver: IntersectionObserver | null = null;
  const [dragHovering, setDragHovering] = createSignal(false);

  const observeMessageRow = (el: HTMLDivElement, channelId: string, messageId: string) => {
    if (!intersectionObserver) return;
    el.dataset.channelId = channelId;
    el.dataset.messageId = messageId;
    intersectionObserver.observe(el);
  };

  onMount(() => {
    const clearStaleDrag = () => setDragHovering(false);
    window.addEventListener('dragend', clearStaleDrag);
    window.addEventListener('drop', clearStaleDrag);
    onCleanup(() => {
      window.removeEventListener('dragend', clearStaleDrag);
      window.removeEventListener('drop', clearStaleDrag);
    });

    if (typeof IntersectionObserver !== 'undefined' && logScrollRef) {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio >= 0.85) {
              const target = entry.target as HTMLElement;
              const channelId = target.dataset.channelId;
              const messageId = target.dataset.messageId;
              if (channelId && messageId) {
                void notifyMessageViewportIntersected(channelId, messageId);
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

    onCleanup(() => {
      intersectionObserver?.disconnect();
      intersectionObserver = null;
    });
  });

  // Auto-scroll Historic Console Log when messages or ephemeral transfers update
  createEffect(() => {
    const count = activeChannelMessages().length;
    const transferCount = ephemeralTransfers().length;
    if ((count >= 0 || transferCount >= 0) && logScrollRef) {
      queueMicrotask(() => {
        if (logScrollRef) {
          logScrollRef.scrollTop = logScrollRef.scrollHeight;
        }
      });
    }
  });

  // Auto-scroll Live Preview Deck to the bottom line as characters stream in
  createEffect(() => {
    const streamSig = combinedLiveStreams()
      .map((s) => `${s.senderHandle}:${s.liveText.length}:${s.cursorPos}:${s.isBackspace ? 1 : 0}`)
      .join('|');
    const deckH = layoutConfig().previewDeckHeightPx;
    if ((streamSig.length >= 0 || deckH > 0) && liveStreamsScrollRef) {
      liveStreamsScrollRef.scrollTop = liveStreamsScrollRef.scrollHeight;
      queueMicrotask(() => {
        if (liveStreamsScrollRef) {
          liveStreamsScrollRef.scrollTop = liveStreamsScrollRef.scrollHeight;
        }
      });
      requestAnimationFrame(() => {
        if (liveStreamsScrollRef) {
          liveStreamsScrollRef.scrollTop = liveStreamsScrollRef.scrollHeight;
        }
      });
    }
  });

  const handleDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      if (!dragHovering()) setDragHovering(true);
    }
  };

  const handleDragLeave = (e: DragEvent) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !(e.currentTarget as HTMLElement).contains(next)) {
      setDragHovering(false);
    }
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragHovering(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      void seedRealLocalFile(file);
    }
  };

  const isDm = () => activeDmId() !== null;
  const dmPeerAccepted = createMemo(() => {
    const dmId = activeDmId();
    if (!dmId) return true;
    const thread = dmThreadsAll().find((t) => t.id === dmId);
    if (!thread) return false;
    return isFriendAccepted(thread.peerHandle);
  });

  // Row-resize splitter above the Live Preview Deck (PointerEvent drag, rAF throttled)
  const startPreviewResize = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('nt98-resizing-row');
    const startY = e.clientY;
    const deckEl = handle.nextElementSibling as HTMLElement | null;
    const startH = deckEl?.clientHeight || layoutConfig().previewDeckHeightPx;
    let raf = 0;
    let lastY = startY;
    const apply = () => {
      raf = 0;
      updateLayoutConfig({ previewDeckHeightPx: startH + (startY - lastY) });
    };
    const onMove = (ev: PointerEvent) => {
      lastY = ev.clientY;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onUp = (ev: PointerEvent) => {
      document.body.classList.remove('nt98-resizing-row');
      handle.releasePointerCapture?.(ev.pointerId);
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      if (raf) cancelAnimationFrame(raf);
      apply();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  const onPreviewSplitterKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const handle = e.currentTarget as HTMLElement;
      const cur =
        (handle.nextElementSibling as HTMLElement | null)?.clientHeight ||
        layoutConfig().previewDeckHeightPx;
      const next = Math.max(64, Math.min(340, cur + (e.key === 'ArrowUp' ? 16 : -16)));
      updateLayoutConfig({ previewDeckHeightPx: next });
    } else if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault();
      updateLayoutConfig({ previewDeckHeightPx: 96 });
    }
  };

  return (
    <section
      class={`nt98-console-column ${dragHovering() ? 'is-drag-hover' : ''}`}
      aria-label="Console Chat Viewport"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) void seedRealLocalFile(f);
          e.currentTarget.value = '';
        }}
      />

      <Show when={dragHovering()}>
        <div class="nt98-drop-overlay" aria-hidden="true">
          <div class="nt98-drop-box win98-outset">
            <strong>Drop File to Send Directly (End-to-End Encrypted)</strong>
            <span>
              Streams directly from your computer with zero cloud storage and vanishes automatically when done.
            </span>
          </div>
        </div>
      </Show>

      {/* Gaming Tray Suspension Notice */}
      <Show when={traySuspended()}>
        <div class="nt98-suspended-banner">
          <span>
            Gaming Tray Mode Active — UI animations paused (0.0% GPU) while voice and messages stay live.
          </span>
          <button
            type="button"
            class="win98-btn win98-btn-primary"
            onClick={() => void toggleTraySuspension()}
            data-tip-title="Restore Window"
            data-tip="Resume full UI rendering and animations."
          >
            Restore Window
          </button>
        </div>
      </Show>

      {/* Channel Header — column swap, vertical 2A/2B swap & individual/combined pop-out */}
      <Show when={!props.hideHeader}>
        <div class="nt98-chan-header win98-outset-thin">
          <div class="nt98-chan-header-info">
            <strong class="nt98-chan-title">#{activeChannel().name}</strong>
            <span class="nt98-chan-topic" title={activeChannel().topic}>
              {activeChannel().topic}
            </span>
          </div>

          <div class="nt98-chan-header-actions nt98-toolbar-row">
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part2') <= 0}
              aria-label="Move Center Column Left"
              onClick={() => shiftWorkspaceColumn('part2', -1)}
              data-tip-title="Move Column Left"
              data-tip="Swap Section 2 (Chat & Voice/Video) one column to the left."
            >
              <Nt98Icon name="chevron-left" size={10} />
            </button>
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part2') >= 2}
              aria-label="Move Center Column Right"
              onClick={() => shiftWorkspaceColumn('part2', 1)}
              data-tip-title="Move Column Right"
              data-tip="Swap Section 2 (Chat & Voice/Video) one column to the right."
            >
              <Nt98Icon name="chevron-right" size={10} />
            </button>
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              aria-label="Swap Chat and Voice/Video Up or Down"
              onClick={() => swapPart2VerticalOrder()}
              data-tip-title="Swap Chat & Voice/Video (Up / Down)"
              data-tip={
                layoutConfig().mediaStageDock === 'top'
                  ? 'Voice & Video is on Top, Chat is on Bottom. Click to swap Chat to Top.'
                  : 'Chat is on Top, Voice & Video is on Bottom. Click to swap Voice & Video to Top.'
              }
            >
              <Nt98Icon name={layoutConfig().mediaStageDock === 'top' ? 'chevron-up' : 'chevron-down'} size={10} />{' '}
              <span class="nt98-btn-label-full">Swap 2A/2B</span>
            </button>
            <NotificationMuteButton
              scope="channel"
              targetId={activeChannel().id}
              targetLabel={`#${activeChannel().name}`}
              compact
            />
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              aria-label="Pop Out Chat Window"
              onClick={() =>
                void popOutPanelToOsWindow(
                  'chat',
                  activeChannel().id,
                  `AGORA98 #${activeChannel().name}`,
                )
              }
              data-tip-title="Pop Out Chat Only"
              data-tip="Detach just the Chat console into its own OS window with Pin On Top and Ghost Bar."
            >
              <Nt98Icon name="popout" /> <span class="nt98-btn-label-full">Chat</span>
            </button>
            <button
              type="button"
              class="win98-btn nt98-tile-btn"
              aria-label="Pop Out Chat and Voice/Video Together"
              onClick={() =>
                void popOutPanelToOsWindow(
                  'part2',
                  activeChannel().id,
                  `AGORA98 #${activeChannel().name} + Voice/Video`,
                )
              }
              data-tip-title="Pop Out All of Section 2 (Chat + Voice/Video)"
              data-tip="Detach both Chat and Voice/Video together as one combined OS window with vertical up/down swap, Pin On Top, and Ghost Bar."
            >
              <Nt98Icon name="popout" /> <span class="nt98-btn-label-full">All</span>
            </button>
          </div>
        </div>
      </Show>

      {/* ====================================================================
          PART 1: UPPER HISTORIC CONSOLE LOG (scale-aware 0.85rem crisp silver)
          ==================================================================== */}
      <div
        ref={logScrollRef}
        class="nt98-historic-log win98-inset"
        role="log"
        aria-live="polite"
        aria-label="Encrypted Chat History"
      >
        <div class="nt98-log-motd">
          <strong>{isDm() ? activeChannel().name : `#${activeChannel().name}`}</strong> —{' '}
          {isDm()
            ? 'Private end-to-end encrypted direct message. Your history is stored encrypted on this device only.'
            : 'End-to-end encrypted chat. Your history is stored encrypted on this device.'}{' '}
          Everything you type streams live in the preview bar below before you press Enter. Drag and
          drop any file here for direct zero-cache sharing.
        </div>

        <For each={activeChannelMessages()}>
          {(msg, idx) => (
            <div
              ref={(el) => observeMessageRow(el, msg.channelId, msg.id)}
              class={`nt98-msg-row ${msg.justCommittedUpward ? 'is-committing-upward' : ''}`}
            >
              <div class="nt98-msg-main">
                <span class="nt98-msg-ts">[{msg.timestampHms}]</span>
                <span class={`nt98-msg-handle ${msg.isSelf ? 'is-self' : ''}`}>
                  &lt;@{msg.senderHandle}&gt;
                </span>
                <span class="nt98-msg-body">{msg.body}</span>
              </div>

              {/* Signature Mechanic #5 (Phase 10 Cleanup):
                  STRICTLY single phosphor green `✓` on the right WITHOUT any duplicate timestamp!
                  Dedicated `.nt98-receipt-tooltip` shows `Seen by @handle at HH:MM:SS`. */}
              <div class="nt98-receipt-slot">
                <Show when={msg.firstSeenHms}>
                  <span
                    class="nt98-single-check"
                    tabIndex={0}
                    aria-label="Seen on screen"
                  >
                    <span class="nt98-receipt" aria-hidden="true">
                      ✓
                    </span>

                    <div
                      class="nt98-receipt-tooltip"
                      classList={{ 'is-below': idx() < 2 && activeChannelMessages().length > 2 }}
                      role="tooltip"
                    >
                      <div class="nt98-receipt-tooltip-title">Seen On Screen (Encrypted)</div>
                      <Show
                        when={msg.seenByMembers.length > 0}
                        fallback={
                          <div class="nt98-receipt-member-row">
                            <span style={{ color: 'var(--nt98-status-accent)' }}>Seen on screen</span>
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

        {/* Ephemeral Zero-Cache P2P Transfer Widgets (shown inline whenever right dock Files pane is hidden or popped out!) */}
        <Show
          when={
            !layoutConfig().rightPanelOpen ||
            isPanelPoppedOut('files', activeChannel().id) ||
            layoutConfig().rightPanelTab === 'members'
          }
        >
          <For each={ephemeralTransfers()}>
            {(transfer) => <EphemeralTransferWidget transfer={transfer} />}
          </For>
        </Show>
      </div>

      {/* Signature Mechanic #4: Floating GPU Flight Ghost (`translate3d` + `scale`) */}
      <Show when={commitFlightGhost()}>
        {(ghost) => (
          <div
            class="nt98-commit-flight-ghost"
            style={{ bottom: `${Math.max(72, layoutConfig().previewDeckHeightPx) + 46}px` }}
            aria-hidden="true"
          >
            {ghost().senderHandle}: {ghost().text}
          </div>
        )}
      </Show>

      {/* ====================================================================
          PART 2: PROMINENT BOTTOM LIVE PREVIEW DECK (1.15rem scale-aware)
          ==================================================================== */}
      <div
        class="nt98-preview-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="Resize Live Preview Deck"
        onPointerDown={startPreviewResize}
        onKeyDown={onPreviewSplitterKeyDown}
        onDblClick={() => updateLayoutConfig({ previewDeckHeightPx: 96 })}
        data-tip-title="Resize Live Preview"
        data-tip="Drag up or down to make the live typing preview taller or shorter (double-click to reset)."
      />
      <div
        class="nt98-live-deck win98-inset"
        style={{
          height: `${layoutConfig().previewDeckHeightPx}px`,
          'min-height': '64px',
          'max-height': '34%',
        }}
        aria-live="off"
        aria-label="Live Typing Preview Deck"
        data-tip-title="Live Typing Preview"
        data-tip="Shows messages character-by-character as you and your friends type — including backspaces — before pressing Enter."
      >
        <span class="sr-only" aria-live="polite">
          {combinedLiveStreams().length > 0
            ? `${combinedLiveStreams()
                .map((s) => `@${s.senderHandle}`)
                .join(', ')} typing live`
            : ''}
        </span>
        <div class="nt98-live-deck-header">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
            <strong style={{ color: 'var(--nt98-ui-text)' }}>Live Preview Deck</strong>
            <span>
              {relayStatus().mode === 'LIVE'
                ? 'Encrypted live keystrokes active'
                : 'Local preview active'}
            </span>
            <Show when={lastStaleDropBanner()}>
              {(banner) => <span class="nt98-badge nt98-badge-amber">{banner()}</span>}
            </Show>
          </div>

          <span style={{ color: 'var(--nt98-ui-dim)' }}>Press Enter to send</span>
        </div>

        <div ref={liveStreamsScrollRef} class="nt98-live-deck-streams">
          <Show
            when={combinedLiveStreams().length > 0}
            fallback={
              <div class="nt98-live-idle-placeholder">
                Start typing below to see live character-by-character preview
                <span class="nt98-retro-dots" aria-hidden="true">
                  <span class="nt98-retro-dot">.</span>
                  <span class="nt98-retro-dot">.</span>
                  <span class="nt98-retro-dot">.</span>
                </span>
              </div>
            }
          >
            <div class="nt98-live-streams-stack">
              <For each={combinedLiveStreams()}>
                {(stream) => (
                  <div class={`nt98-live-stream-line ${stream.isSelf ? 'is-self-stream' : ''}`}>
                    <span class="nt98-live-stream-user">@{stream.senderHandle}:</span>
                    <span>{stream.liveText}</span>
                    {/* Signature Mechanic #3: 3 Animated Retro Dots */}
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

      {/* Clean Console Message Input Bar */}
      <form
        class="nt98-input-bar win98-outset-thin"
        onSubmit={(e) => {
          e.preventDefault();
          if (!dmPeerAccepted()) return;
          void commitLocalMessage();
          inputRef?.focus();
        }}
      >
        <div class="nt98-input-field-wrap win98-inset" data-status-align-start="true">
          <span class="nt98-prompt-prefix">
            {isDm() ? activeChannel().name : `#${activeChannel().name}`} &gt;
          </span>
          <input
            ref={inputRef}
            type="text"
            class="nt98-console-input"
            disabled={!dmPeerAccepted()}
            value={localDraft()}
            onInput={(e) => {
              if (!dmPeerAccepted()) return;
              const target = e.currentTarget;
              void handleLocalInputUpdate(
                target.value,
                target.selectionStart ?? target.value.length,
              );
            }}
            placeholder={
              !dmPeerAccepted()
                ? 'Accept friend request before sending direct messages...'
                : `Message ${isDm() ? activeChannel().name : `#${activeChannel().name}`} as @${localHandle()} (Enter to send)...`
            }
            aria-label="Encrypted Chat Input"
            autocomplete="off"
            spellcheck={false}
          />
        </div>

        <button
          type="button"
          class="win98-btn"
          disabled={!dmPeerAccepted()}
          style={{ height: '1.95rem', padding: '0 0.55rem' }}
          onClick={() => {
            if (!dmPeerAccepted()) return;
            fileInputRef?.click();
          }}
          aria-label="Send Encrypted File"
          data-tip-title="Send Encrypted File (Direct P2P)"
          data-tip="Pick any file to stream directly peer-to-peer with zero cloud storage."
        >
          <Nt98Icon name="paperclip" />
        </button>

        <button
          type="submit"
          class="win98-btn win98-btn-primary"
          data-testid="nt98-chat-send-btn"
          data-status-align-end="true"
          disabled={!dmPeerAccepted()}
          style={{ height: '1.95rem', padding: '0 0.85rem', 'font-weight': '700' }}
          data-tip-title="Send Message"
          data-tip="Slide your live message upward into the encrypted chat history (Enter)."
        >
          Send ↵
        </button>
      </form>
    </section>
  );
};

/* ==========================================================================
   Right Dock Panel — Tabbed [Split] [Members] [Files] Drawer
   ========================================================================== */

const MemberRowView: Component<{
  member: ServerMemberRecord;
  addedFriendHandle: () => string | null;
  onAddFriend: (m: ServerMemberRecord) => void;
}> = (props) => {
  const m = () => props.member;
  const isSelf = () => m().handle === localHandle();
  const roleLabel = () => m().role || roleLabelOf(m().handle);
  const roleClass = () => {
    const r = roleLabel();
    if (r === 'OWNER') return 'is-owner';
    if (r === 'MOD') return 'is-mod';
    if (r === 'SPEAKER') return 'is-speaker';
    return '';
  };

  const dotFill = () => {
    if (!m().online) return 'var(--nt98-ui-dim)';
    const st = m().presenceStatus;
    if (st === 'dnd') return 'var(--nt98-status-danger)';
    if (st === 'idle') return 'var(--nt98-status-warn)';
    return 'var(--nt98-status-accent)';
  };

  return (
    <div
      class={`nt98-member-row nt98-rightdock-member ${m().speaking ? 'is-speaking' : ''} ${
        m().online ? '' : 'is-offline'
      }`}
      data-tip-title={isSelf() ? userProfile().displayName : `${m().displayName} (@${m().handle})`}
      data-tip={
        isSelf()
          ? `Signed in as @${m().handle} (${roleLabel()})`
          : `${m().online ? 'Online' : 'Offline'} · Role: ${roleLabel()}${
              m().statusText ? ` · ${m().statusText}` : ''
            }${m().bio ? ` — ${m().bio}` : ''}`
      }
    >
      <div class="nt98-rightdock-member-main">
        <span
          class="nt98-member-avatar-monogram"
          style={{ 'background-color': m().avatarColor || '#2bd968' }}
          aria-hidden="true"
        >
          {memberInitials(m().displayName, m().handle)}
        </span>
        <svg
          class="nt98-member-presence-dot"
          width="8"
          height="8"
          viewBox="0 0 8 8"
          aria-hidden="true"
        >
          <circle cx="4" cy="4" r="3.5" fill={dotFill()} />
        </svg>
        <div class="nt98-member-identity">
          <span class="nt98-rightdock-member-name">
            {isSelf() ? `${m().displayName} (you)` : m().displayName || `@${m().handle}`}
          </span>
          <span class="nt98-member-handle-sub">
            @{m().handle}
            {m().statusText ? ` · ${m().statusText}` : ''}
          </span>
        </div>
        <span class="nt98-rightdock-member-state">
          <Show when={m().voiceRoomId}>
            <span title="In a voice room">
              <Nt98Icon name="speaker" label="In a voice room" />
            </span>
          </Show>
          <Show when={m().voiceRoomId && m().micMuted}>
            <span title="Microphone muted">
              <Nt98Icon name="mic-off" label="Microphone muted" />
            </span>
          </Show>
          <Show when={m().cameraOn}>
            <span title="Camera on">
              <Nt98Icon name="video" label="Camera on" />
            </span>
          </Show>
          <Show when={m().screenOn}>
            <span title="Sharing screen">
              <Nt98Icon name="monitor" label="Sharing screen" />
            </span>
          </Show>
        </span>
      </div>

      <div class="nt98-rightdock-member-side">
        <span class={`nt98-role-badge ${roleClass()}`}>{roleLabel()}</span>
        <Show when={!isSelf()}>
          <div class="nt98-member-quick-actions">
            <Show
              when={isFriendAccepted(m().handle)}
              fallback={
                <Show
                  when={getFriendshipStatus(m().handle) === 'pending_incoming'}
                  fallback={
                    <button
                      type="button"
                      class={`win98-btn nt98-rightdock-dm-btn ${
                        props.addedFriendHandle() === m().handle ||
                        getFriendshipStatus(m().handle) === 'pending_outgoing'
                          ? 'win98-btn-primary is-active'
                          : ''
                      }`}
                      disabled={getFriendshipStatus(m().handle) === 'pending_outgoing'}
                      onClick={() => props.onAddFriend(m())}
                      aria-label={`Send Friend Request to @${m().handle}`}
                      data-tip-title={
                        getFriendshipStatus(m().handle) === 'pending_outgoing'
                          ? `Friend Request Pending (@${m().handle})`
                          : `Send Friend Request to @${m().handle}`
                      }
                      data-tip={
                        getFriendshipStatus(m().handle) === 'pending_outgoing'
                          ? 'Waiting for peer to accept your friend request before messaging or calling.'
                          : 'Send an encrypted friend request. Once accepted, private messaging and 1-on-1 calls unlock.'
                      }
                    >
                      {getFriendshipStatus(m().handle) === 'pending_outgoing' ||
                      props.addedFriendHandle() === m().handle ? (
                        'Pending'
                      ) : (
                        <Nt98Icon name="user-plus" />
                      )}
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary nt98-rightdock-dm-btn"
                    onClick={() => void acceptFriendRequest(m().handle)}
                    aria-label={`Accept Friend Request from @${m().handle}`}
                    data-tip-title={`Accept @${m().handle}`}
                    data-tip="Accept this incoming friend request to enable private messaging and calls."
                  >
                    <Nt98Icon name="check" />
                  </button>
                </Show>
              }
            >
              <button
                type="button"
                class="win98-btn nt98-rightdock-dm-btn"
                onClick={() => openFriendDm(m().handle)}
                aria-label={`Direct Message @${m().handle}`}
                data-tip-title={`Message @${m().handle}`}
                data-tip="Open a private end-to-end encrypted Direct Message in Home."
              >
                <Nt98Icon name="chat" />
              </button>
              <button
                type="button"
                class="win98-btn nt98-rightdock-dm-btn"
                onClick={() => void callFriend(m().handle, false)}
                aria-label={`Call @${m().handle}`}
                data-tip-title={`Call @${m().handle}`}
                data-tip="Start a direct end-to-end encrypted voice call with this friend."
              >
                <Nt98Icon name="phone" />
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
};

const MembersSection: Component = () => {
  const [addedFriendHandle, setAddedFriendHandle] = createSignal<string | null>(null);

  const onlineList = onlineServerMembers;
  const offlineList = offlineServerMembers;

  const handleAddFriend = (m: ServerMemberRecord) => {
    void addFriendByInviteOrHandle(m.handle, m.displayName).then((res) => {
      if (res.ok) {
        setAddedFriendHandle(m.handle);
        window.setTimeout(() => {
          setAddedFriendHandle((cur) => (cur === m.handle ? null : cur));
        }, 1800);
      }
    });
  };

  return (
    <div class="nt98-rightdock-section nt98-rightdock-members">
      <div class="nt98-rightdock-section-head">
        <span class="nt98-sidebar-section-label">
          Members ({onlineList().length + offlineList().length})
        </span>
      </div>

      <div class="nt98-member-list-scroll win98-inset">
        {/* ONLINE SECTION */}
        <div class="nt98-member-group-header">ONLINE — {onlineList().length}</div>
        <For each={onlineList()}>
          {(member) => (
            <MemberRowView
              member={member}
              addedFriendHandle={addedFriendHandle}
              onAddFriend={handleAddFriend}
            />
          )}
        </For>

        {/* OFFLINE SECTION */}
        <Show when={offlineList().length > 0}>
          <div class="nt98-member-group-header is-offline-group">
            OFFLINE — {offlineList().length}
          </div>
          <For each={offlineList()}>
            {(member) => (
              <MemberRowView
                member={member}
                addedFriendHandle={addedFriendHandle}
                onAddFriend={handleAddFriend}
              />
            )}
          </For>
        </Show>
      </div>
    </div>
  );
};

const DmParticipantsSection: Component<{ peerHandle?: string }> = (props) => {
  const [justAdded, setJustAdded] = createSignal(false);
  const peer = createMemo(() => {
    const h = props.peerHandle ?? '';
    return friendsList().find((f) => f.handle === h);
  });

  const selfDotColor = () => {
    const st = userProfile().presenceStatus;
    if (st === 'invisible') return 'var(--nt98-ui-dim)';
    if (st === 'dnd') return 'var(--nt98-status-danger)';
    if (st === 'idle') return 'var(--nt98-status-warn)';
    return 'var(--nt98-status-accent)';
  };

  const peerDotColor = () => {
    const p = peer();
    if (!p || !p.online) return 'var(--nt98-ui-dim)';
    if (p.presenceStatus === 'dnd') return 'var(--nt98-status-danger)';
    if (p.presenceStatus === 'idle') return 'var(--nt98-status-warn)';
    return 'var(--nt98-status-accent)';
  };

  const peerName = () => peer()?.displayName || (props.peerHandle ? `@${props.peerHandle}` : 'Peer');

  return (
    <div class="nt98-rightdock-section nt98-rightdock-members">
      <div class="nt98-rightdock-section-head">
        <div class="nt98-sidebar-section-label">Participants (2)</div>
        <Show when={props.peerHandle && !peer()}>
          <button
            type="button"
            class={`win98-btn nt98-chan-add-btn ${justAdded() ? 'win98-btn-primary is-active' : ''}`}
            onClick={() => {
              if (!props.peerHandle) return;
              void addFriendByInviteOrHandle(props.peerHandle);
              setJustAdded(true);
              window.setTimeout(() => setJustAdded(false), 1400);
            }}
            data-tip-title="Add Friend"
            data-tip="Save this conversation partner to your Friends list."
          >
            {justAdded() ? '✓ Added' : '+ Friend'}
          </button>
        </Show>
      </div>

      <div class="nt98-member-list-scroll win98-inset">
        <div class="nt98-member-group-header">IN THIS CONVERSATION</div>

        {/* Local User */}
        <div class="nt98-member-row nt98-rightdock-member">
          <div class="nt98-rightdock-member-main">
            <span
              class="nt98-member-avatar-monogram"
              style={{
                'background-color':
                  userProfile().avatarColor || 'var(--nt98-status-accent, #2bd968)',
              }}
              aria-hidden="true"
            >
              {memberInitials(userProfile().displayName, localHandle())}
            </span>
            <svg
              class="nt98-member-presence-dot"
              width="8"
              height="8"
              viewBox="0 0 8 8"
              aria-hidden="true"
            >
              <circle cx="4" cy="4" r="3.5" fill={selfDotColor()} />
            </svg>
            <div class="nt98-member-identity">
              <span class="nt98-rightdock-member-name">
                {userProfile().displayName} (you)
              </span>
              <span class="nt98-member-handle-sub">@{localHandle()}</span>
            </div>
          </div>
        </div>

        {/* Remote Peer */}
        <Show when={props.peerHandle}>
          {(handle) => (
            <div class={`nt98-member-row nt98-rightdock-member ${peer()?.online ? '' : 'is-offline'}`}>
              <div class="nt98-rightdock-member-main">
                <span
                  class="nt98-member-avatar-monogram"
                  style={{
                    'background-color':
                      peer()?.avatarColor || 'var(--nt98-status-accent, #2bd968)',
                  }}
                  aria-hidden="true"
                >
                  {memberInitials(peerName(), handle())}
                </span>
                <svg
                  class="nt98-member-presence-dot"
                  width="8"
                  height="8"
                  viewBox="0 0 8 8"
                  aria-hidden="true"
                >
                  <circle cx="4" cy="4" r="3.5" fill={peerDotColor()} />
                </svg>
                <div class="nt98-member-identity">
                  <span class="nt98-rightdock-member-name">{peerName()}</span>
                  <span class="nt98-member-handle-sub">
                    @{handle()}
                    {peer()?.statusText ? ` · ${peer()!.statusText}` : ''}
                  </span>
                </div>
              </div>
              <Show when={peer()?.bio && peer()!.bio!.trim().length > 0}>
                <div
                  style={{
                    'font-size': '0.64rem',
                    color: 'var(--nt98-ui-dim)',
                    'padding-left': '2px',
                    'word-break': 'break-word',
                  }}
                >
                  {peer()!.bio}
                </div>
              </Show>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
};

export interface RightDockPanelProps {
  mode?: 'server' | 'dm';
  dmPeerHandle?: string;
}

export const RightDockPanel: Component<RightDockPanelProps> = (props) => {
  const isDmMode = () => props.mode === 'dm';
  const rightTab = (): RightPanelTabId =>
    layoutConfig().rightPanelTab === 'files' ? 'files' : 'members';
  const filesPopped = () => isPanelPoppedOut('files', activeChannel().id);
  const filesPopoutWindow = () =>
    poppedOutWindows().find((w) => w.kind === 'files' && w.targetId === activeChannel().id);

  const renderMembersPane = () => (
    <Show when={!isDmMode()} fallback={<DmParticipantsSection peerHandle={props.dmPeerHandle} />}>
      <MembersSection />
    </Show>
  );

  const renderFilesPane = () => (
    <div class="nt98-rightdock-section nt98-rightdock-files">
      <Show
        when={!filesPopped()}
        fallback={
          <div class="nt98-popped-out-banner win98-inset">
            <span>
              <Nt98Icon name="popout" /> P2P File Share is popped out in an OS window.
            </span>
            <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
              <button
                type="button"
                class="win98-btn"
                onClick={() => {
                  const w = filesPopoutWindow();
                  void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                }}
                data-tip-title="Restore Popout HUD Clicks"
                data-tip="Re-enable mouse clicks if Ghost Click-Through was turned on in the popped-out file window."
              >
                <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
              </button>
              <button
                type="button"
                class="win98-btn win98-btn-primary"
                onClick={() => {
                  const w = filesPopoutWindow();
                  if (w) void dockBackOsWindow(w.windowLabel);
                }}
              >
                <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
              </button>
            </div>
          </div>
        }
      >
        <P2pFileHubPanel compact={false} />
      </Show>
    </div>
  );

  return (
    <aside
      class="nt98-member-drawer nt98-rightdock nt98-right-dock win98-outset-thin"
      aria-label="Members and P2P File Share"
    >
      <div
        class="nt98-rightdock-tabs nt98-toolbar-row"
        style={{ 'justify-content': 'space-between', padding: '1px 2px' }}
      >
        <div
          role="tablist"
          aria-label="Right Panel View"
          style={{
            display: 'inline-flex',
            'align-items': 'center',
            gap: '2px',
            flex: '1 1 auto',
            'min-width': 0,
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={rightTab() === 'members'}
            class={`win98-btn nt98-rightdock-tab ${
              rightTab() === 'members' ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => updateLayoutConfig({ rightPanelTab: 'members', preset: 'custom' })}
            data-tip-title={isDmMode() ? 'Participants' : 'Members'}
            data-tip="View server members and online status."
          >
            Members
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab() === 'files'}
            class={`win98-btn nt98-rightdock-tab ${
              rightTab() === 'files' ? 'win98-btn-primary is-active' : ''
            }`}
            onClick={() => updateLayoutConfig({ rightPanelTab: 'files', preset: 'custom' })}
            data-tip-title="Direct P2P File Share"
            data-tip="Switch to Direct P2P File Share."
          >
            Files
            <Show when={ephemeralTransfers().length > 0}>
              {` (${ephemeralTransfers().length})`}
            </Show>
          </button>
        </div>

        <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '2px', 'flex-shrink': 0 }}>
          <button
            type="button"
            class="win98-btn nt98-rightdock-close"
            disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part3') <= 0}
            aria-label="Move Members and Files Column Left"
            onClick={() => shiftWorkspaceColumn('part3', -1)}
            data-tip-title="Move Column Left"
            data-tip="Swap this Members & Files column one slot to the left."
          >
            <Nt98Icon name="chevron-left" size={10} />
          </button>
          <button
            type="button"
            class="win98-btn nt98-rightdock-close"
            disabled={normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part3') >= 2}
            aria-label="Move Members and Files Column Right"
            onClick={() => shiftWorkspaceColumn('part3', 1)}
            data-tip-title="Move Column Right"
            data-tip="Swap this Members & Files column one slot to the right."
          >
            <Nt98Icon name="chevron-right" size={10} />
          </button>
          <button
            type="button"
            class="win98-btn nt98-rightdock-close"
            aria-label="Pop Out Members and Files Panel"
            onClick={() =>
              void popOutPanelToOsWindow(
                'part3',
                activeChannel().id,
                'AGORA98 Members & P2P Files',
              )
            }
            data-tip-title="Pop Out Members & Files"
            data-tip="Detach this Members & P2P File Share column into its own freely movable OS window with Pin On Top and Ghost Bar."
          >
            <Nt98Icon name="popout" />
          </button>
          <button
            type="button"
            class="win98-btn nt98-rightdock-close"
            onClick={() => setMemberListOpen(false)}
            aria-label="Collapse Right Panel"
            data-tip-title="Collapse Panel"
            data-tip="Collapse Members and P2P File Share."
          >
            <Nt98Icon name="x" size={10} />
          </button>
        </div>
      </div>

      <Switch fallback={<div class="nt98-rightdock-body is-members">{renderMembersPane()}</div>}>
        <Match when={rightTab() === 'members'}>
          <div class="nt98-rightdock-body is-members">{renderMembersPane()}</div>
        </Match>
        <Match when={rightTab() === 'files'}>
          <div class="nt98-rightdock-body is-files">{renderFilesPane()}</div>
        </Match>
      </Switch>
    </aside>
  );
};

/** Backwards-compatible alias (Phase 1–8 `MemberListDrawer`). */
export const MemberListDrawer = RightDockPanel;
