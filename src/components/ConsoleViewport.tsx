import {
  type Component,
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import {
  activeChannel,
  activeChannelMessages,
  activeServer,
  combinedLiveStreams,
  commitFlightGhost,
  commitLocalMessage,
  connectedVoiceRoomId,
  ephemeralTransfers,
  handleLocalInputUpdate,
  lastStaleDropBanner,
  liveScreenStats,
  localDraft,
  localHandle,
  memberListOpen,
  notifyMessageViewportIntersected,
  rbacMembers,
  relayStatus,
  seedRealLocalFile,
  setMemberListOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  toggleTraySuspension,
  toggleVoiceRoom,
  traySuspended,
  userProfile,
} from '../state/consoleStore';
import { EphemeralTransferWidget } from './EphemeralTransferWidget';
import { LiveVoiceScreenDeck } from './LiveVoiceScreenDeck';

export const ConsoleViewport: Component = () => {
  let logScrollRef: HTMLDivElement | undefined;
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

  const handleDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      if (!dragHovering()) setDragHovering(true);
    }
  };

  const handleDragLeave = (e: DragEvent) => {
    if (e.currentTarget === e.target) {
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

  const handleVoiceButton = () => {
    const current = connectedVoiceRoomId();
    if (current) {
      void toggleVoiceRoom(current);
      return;
    }
    const firstRoom = activeServer().voiceRooms[0];
    if (firstRoom) {
      void toggleVoiceRoom(firstRoom.id);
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

      {/* Clean Channel Header Bar (#channel + topic + 5 self-explanatory buttons) */}
      <div class="nt98-channel-banner win98-outset-thin">
        <div class="nt98-channel-banner-info">
          <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '13px' }}>
            #{activeChannel().name}
          </strong>
          <span style={{ color: 'var(--nt98-ui-muted)', 'font-size': '11px' }}>
            {activeChannel().topic}
          </span>
        </div>

        <div class="nt98-channel-banner-actions">
          <button
            type="button"
            class="win98-btn win98-btn-primary"
            onClick={() => setRelayModalOpen(true)}
            data-tip-title="Invite Friends"
            data-tip="Copy this server's encrypted invite link so friends can join in 1 click."
          >
            Invite Friends
          </button>

          <button
            type="button"
            class={`win98-btn ${connectedVoiceRoomId() ? 'win98-btn-primary is-active' : ''}`}
            onClick={handleVoiceButton}
            data-tip-title={connectedVoiceRoomId() ? 'Leave Voice' : 'Join Voice'}
            data-tip="Connect to encrypted 48 kHz voice chat in this server's Voice Lounge."
          >
            {connectedVoiceRoomId() ? 'Leave Voice' : 'Join Voice'}
          </button>

          <button
            type="button"
            class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
            onClick={() => setScreenShareModalOpen(true)}
            data-tip-title="Share Screen"
            data-tip="Broadcast your screen at native resolution & up to 240 FPS with end-to-end encryption."
          >
            {liveScreenStats().active ? 'Sharing Screen' : 'Share Screen'}
          </button>

          <button
            type="button"
            class="win98-btn"
            onClick={() => fileInputRef?.click()}
            data-tip-title="Send File"
            data-tip="Send any file directly to people in this channel with zero cloud upload or storage."
          >
            Send File
          </button>

          <button
            type="button"
            class={`win98-btn ${memberListOpen() ? 'is-active' : ''}`}
            onClick={() => setMemberListOpen((v) => !v)}
            data-tip-title="Members"
            data-tip="Show or hide the online members list on the right side."
          >
            Members ({rbacMembers().length})
          </button>
        </div>
      </div>

      {/* ====================================================================
          PART 1: UPPER HISTORIC CONSOLE LOG (13px crisp neutral silver text)
          ==================================================================== */}
      <div
        ref={logScrollRef}
        class="nt98-historic-log win98-inset"
        role="log"
        aria-live="polite"
        aria-label="Encrypted Chat History"
      >
        <div class="nt98-log-motd">
          <strong>#{activeChannel().name}</strong> — End-to-end encrypted chat. Everything you type
          streams live in the preview bar below before you press Enter. Drag and drop any file here
          for direct zero-cache sharing.
        </div>

        <For each={activeChannelMessages()}>
          {(msg) => (
            <div
              ref={(el) => observeMessageRow(el, msg.channelId, msg.id)}
              class={`nt98-msg-row ${msg.justCommittedUpward ? 'is-committing-upward' : ''}`}
            >
              <div class="nt98-msg-main">
                <span class="nt98-msg-ts">[{msg.timestampHms}]</span>
                <span
                  class={`nt98-msg-handle ${msg.isSelf ? 'is-self' : ''}`}
                >
                  &lt;@{msg.senderHandle}&gt;
                </span>
                <span class="nt98-msg-body">{msg.body}</span>
              </div>

              {/* Signature Mechanic #5: Single-Checkmark (`✓ HH:MM:SS`) Read Receipt
                  Renders NOTHING while unread. Shows strictly ONE `✓` + timestamp once
                  decrypted & observed on screen, with hover tooltip! */}
              <div class="nt98-receipt-slot">
                <Show when={msg.firstSeenHms}>
                  {(seenHms) => (
                    <span
                      class="nt98-single-check"
                      tabIndex={0}
                      data-tip-title="Seen Receipt"
                      data-tip="Confirmed decrypted and rendered on recipient's screen."
                    >
                      <span aria-hidden="true">✓</span>
                      <span>{seenHms()}</span>

                      <div class="nt98-receipt-tooltip" role="tooltip">
                        <div class="nt98-receipt-tooltip-title">
                          Seen On Screen (Encrypted)
                        </div>
                        <For each={msg.seenByMembers}>
                          {(entry) => (
                            <div class="nt98-receipt-member-row">
                              <span style={{ color: 'var(--nt98-status-accent)' }}>
                                ✓ @{entry.reader_handle}
                              </span>
                              <span style={{ color: 'var(--nt98-ui-muted)' }}>
                                {entry.formatted_hms}
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    </span>
                  )}
                </Show>
              </div>
            </div>
          )}
        </For>

        {/* Ephemeral Zero-Cache P2P Transfer Widgets (Auto-Vanish at 100% or Abort!) */}
        <For each={ephemeralTransfers()}>
          {(transfer) => <EphemeralTransferWidget transfer={transfer} />}
        </For>
      </div>

      {/* Live Voice + Camera + Screen Share Deck */}
      <LiveVoiceScreenDeck />

      {/* Signature Mechanic #4: Floating GPU Flight Ghost (`translate3d` + `scale`) */}
      <Show when={commitFlightGhost()}>
        {(ghost) => (
          <div class="nt98-commit-flight-ghost" aria-hidden="true">
            {ghost().senderHandle}: {ghost().text}
          </div>
        )}
      </Show>

      {/* ====================================================================
          PART 2: PROMINENT BOTTOM LIVE PREVIEW DECK (19px Bold Crisp Text + Soft Accent Prefix)
          ==================================================================== */}
      <div
        class="nt98-live-deck win98-inset"
        aria-label="Live Typing Preview Deck"
        data-tip-title="Live Typing Preview"
        data-tip="Shows messages character-by-character as you and your friends type — including backspaces — before pressing Enter."
      >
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

        <div class="nt98-live-deck-streams">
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
            <For each={combinedLiveStreams()}>
              {(stream) => (
                <div class={`nt98-live-stream-line ${stream.isSelf ? 'is-self-stream' : ''}`}>
                  <span class="nt98-live-stream-user">@{stream.senderHandle}:</span>
                  <span>{stream.liveText}</span>
                  {/* Signature Mechanic #3: 3 Animated Retro Dots */}
                  <span class="nt98-retro-dots" aria-label="typing live">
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
          </Show>
        </div>
      </div>

      {/* Clean Console Message Input Bar */}
      <form
        class="nt98-input-bar win98-outset-thin"
        onSubmit={(e) => {
          e.preventDefault();
          void commitLocalMessage();
          inputRef?.focus();
        }}
      >
        <div class="nt98-input-field-wrap win98-inset">
          <span class="nt98-prompt-prefix">#{activeChannel().name} &gt;</span>
          <input
            ref={inputRef}
            type="text"
            class="nt98-console-input"
            value={localDraft()}
            onInput={(e) => {
              const target = e.currentTarget;
              void handleLocalInputUpdate(
                target.value,
                target.selectionStart ?? target.value.length,
              );
            }}
            placeholder={`Message #${activeChannel().name} as @${localHandle()} (Enter to send)...`}
            aria-label="Encrypted Chat Input"
            autocomplete="off"
            spellcheck={false}
          />
        </div>

        <button
          type="submit"
          class="win98-btn win98-btn-primary"
          style={{ height: '30px', padding: '0 14px', 'font-weight': '700' }}
          data-tip-title="Send Message"
          data-tip="Slide your live message upward into the encrypted chat history (Enter)."
        >
          Send ↵
        </button>
      </form>
    </section>
  );
};

export const MemberListDrawer: Component = () => {
  return (
    <aside class="nt98-member-drawer win98-outset-thin" aria-label="Channel Members">
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          padding: '2px 4px',
        }}
      >
        <span class="nt98-sidebar-section-label">
          Members — {rbacMembers().length}
        </span>
        <button
          type="button"
          class="win98-btn"
          style={{ padding: '1px 5px', 'font-size': '10px' }}
          onClick={() => setMemberListOpen(false)}
          data-tip-title="Hide Members"
          data-tip="Close the right-hand member list panel."
        >
          ×
        </button>
      </div>

      <div class="nt98-member-list-scroll win98-inset">
        <For each={rbacMembers()}>
          {(member) => (
            <div
              class="nt98-member-row"
              data-tip-title={member.isSelf ? userProfile().displayName : `@${member.handle}`}
              data-tip={
                member.isSelf
                  ? `Signed in as @${member.handle} (${member.role})`
                  : `${member.online ? 'Online' : 'Offline'} · Role: ${member.role}`
              }
            >
              <div
                style={{
                  display: 'flex',
                  'align-items': 'center',
                  gap: '6px',
                  'min-width': 0,
                  overflow: 'hidden',
                }}
              >
                <span
                  class={`nt98-dot ${member.online ? 'is-online' : ''}`}
                  aria-hidden="true"
                />
                <span
                  style={{
                    color: member.isSelf
                      ? 'var(--nt98-ui-text-bright)'
                      : 'var(--nt98-ui-text)',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'white-space': 'nowrap',
                  }}
                >
                  {member.isSelf ? `${userProfile().displayName} (you)` : `@${member.handle}`}
                </span>
              </div>
              <span class="nt98-role-badge">{member.role}</span>
            </div>
          )}
        </For>
      </div>
    </aside>
  );
};
