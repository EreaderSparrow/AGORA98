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
import { roleLabelOf, sanitizeHandle } from '../bridge/liveRelayClient';
import {
  activeChannel,
  activeChannelMessages,
  activeDmId,
  callActive,
  combinedLiveStreams,
  commitFlightGhost,
  commitLocalMessage,
  ephemeralTransfers,
  handleLocalInputUpdate,
  hangUpCall,
  lastStaleDropBanner,
  layoutConfig,
  liveScreenStats,
  localCameraStream,
  localDraft,
  localHandle,
  notifyMessageViewportIntersected,
  openFileSharePanel,
  openOrCreateDm,
  presenceRoster,
  relayStatus,
  seedRealLocalFile,
  setMemberListOpen,
  setRelayModalOpen,
  setRightPanelTab,
  setScreenShareModalOpen,
  startVideoCall,
  startVoiceOnlyCall,
  stopUncappedScreenShare,
  toggleTraySuspension,
  traySuspended,
  updateLayoutConfig,
  userProfile,
} from '../state/consoleStore';
import { EphemeralTransferWidget } from './EphemeralTransferWidget';
import { P2pFileHubPanel } from './P2pFileHubPanel';

const localCameraActiveHint = (): boolean => localCameraStream() !== null;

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

  const isDm = () => activeDmId() !== null;
  const onlineCount = createMemo(() => presenceRoster().filter((m) => m.online).length);

  // Row-resize splitter above the Live Preview Deck (PointerEvent drag, rAF throttled)
  const startPreviewResize = (e: PointerEvent) => {
    const handle = e.currentTarget as HTMLElement;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startH = layoutConfig().previewDeckHeightPx;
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

      {/* Channel / DM Header — crystal-clear labeled call buttons (no ambiguous icons) */}
      <div class="nt98-chan-header win98-outset-thin">
        <div class="nt98-chan-header-info">
          <strong class="nt98-chan-title">
            {isDm() ? `✉ ${activeChannel().name}` : `#${activeChannel().name}`}
          </strong>
          <span class="nt98-chan-topic" title={activeChannel().topic}>
            {activeChannel().topic}
          </span>
        </div>

        <div class="nt98-chan-header-actions">
          <button
            type="button"
            class={`win98-btn ${callActive() && !localCameraActiveHint() ? 'win98-btn-primary is-active' : ''}`}
            onClick={() => void startVoiceOnlyCall()}
            data-tip-title="Voice Call"
            data-tip="Join this server's encrypted voice room with your microphone only (camera off). Audio travels directly peer-to-peer when possible."
          >
            [🎤 Voice Call]
          </button>

          <button
            type="button"
            class={`win98-btn ${callActive() && localCameraActiveHint() ? 'win98-btn-primary is-active' : ''}`}
            onClick={() => void startVideoCall()}
            data-tip-title="Video Call"
            data-tip="Join the voice room and turn on your camera so everyone can see and hear you."
          >
            [📹 Video Call]
          </button>

          <button
            type="button"
            class={`win98-btn ${liveScreenStats().active ? 'win98-btn-amber is-active' : ''}`}
            onClick={() => {
              if (liveScreenStats().active) void stopUncappedScreenShare();
              else setScreenShareModalOpen(true);
            }}
            data-tip-title={liveScreenStats().active ? 'Stop Sharing Screen' : 'Share Screen'}
            data-tip={
              liveScreenStats().active
                ? 'You are sharing your screen. Click to stop.'
                : 'Pick a screen or window and broadcast it live, end-to-end encrypted, at up to 240 FPS.'
            }
          >
            {liveScreenStats().active ? '[🖥 Stop Sharing]' : '[🖥 Share Screen]'}
          </button>

          <button
            type="button"
            class="win98-btn"
            onClick={() => openFileSharePanel()}
            data-tip-title="P2P File Share"
            data-tip="Open the 📁 P2P File Share panel to send a file directly to people here with zero cloud storage."
          >
            [📁 File Share]
          </button>

          <Show when={!isDm()}>
            <button
              type="button"
              class="win98-btn"
              onClick={() => setRelayModalOpen(true)}
              data-tip-title="Invite Friends"
              data-tip="Copy this server's encrypted invite link so friends can join in 1 click."
            >
              [+ Invite]
            </button>
          </Show>

          <Show when={callActive()}>
            <button
              type="button"
              class="win98-btn win98-btn-danger"
              onClick={() => hangUpCall()}
              data-tip-title="Hang Up"
              data-tip="End the call: stops your microphone, camera and screen share and leaves the voice room."
            >
              [☎ Hang Up]
            </button>
          </Show>

          <button
            type="button"
            class={`win98-btn ${layoutConfig().rightPanelOpen ? 'is-active' : ''}`}
            onClick={() => setMemberListOpen((v) => !v)}
            data-tip-title="Members Panel"
            data-tip="Show or hide the right-hand panel with online members and the P2P File Share drawer."
          >
            Members ({onlineCount()})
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
          <strong>{isDm() ? activeChannel().name : `#${activeChannel().name}`}</strong> —{' '}
          {isDm()
            ? 'Private end-to-end encrypted direct message. Your history is stored encrypted on this device only.'
            : 'End-to-end encrypted chat. Your history is stored encrypted on this device.'}{' '}
          Everything you type streams live in the preview bar below before you press Enter. Drag and
          drop any file here for direct zero-cache sharing.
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
        class="nt98-preview-splitter"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize Live Preview Deck"
        onPointerDown={startPreviewResize}
        data-tip-title="Resize Live Preview"
        data-tip="Drag up or down to make the live typing preview taller or shorter."
      />
      <div
        class="nt98-live-deck win98-inset"
        style={{
          height: `${layoutConfig().previewDeckHeightPx}px`,
          'min-height': '72px',
          'max-height': 'none',
        }}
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
          <span class="nt98-prompt-prefix">
            {isDm() ? activeChannel().name : `#${activeChannel().name}`} &gt;
          </span>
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
            placeholder={`Message ${isDm() ? activeChannel().name : `#${activeChannel().name}`} as @${localHandle()} (Enter to send)...`}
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


/* ==========================================================================
   Right Dock Panel — Members (live presence) / 📁 P2P File Share / Split view
   ========================================================================== */

const MembersSection: Component = () => {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [dmHandleDraft, setDmHandleDraft] = createSignal('');

  const others = createMemo(() => presenceRoster().filter((m) => m.handle !== localHandle()));

  const submitHandle = () => {
    const clean = sanitizeHandle(dmHandleDraft());
    if (!clean || clean === localHandle()) return;
    openOrCreateDm(clean);
    setDmHandleDraft('');
    setPickerOpen(false);
  };

  return (
    <div class="nt98-rightdock-section nt98-rightdock-members">
      <div class="nt98-rightdock-section-head">
        <span class="nt98-sidebar-section-label">
          Members — {presenceRoster().filter((m) => m.online).length} online
        </span>
        <button
          type="button"
          class={`win98-btn ${pickerOpen() ? 'is-active' : ''}`}
          style={{ padding: '1px 6px', 'font-size': '10px' }}
          onClick={() => setPickerOpen((v) => !v)}
          data-tip-title="New Direct Message"
          data-tip="Start a private end-to-end encrypted 1-on-1 chat (with its own P2P File Share) with anyone in this server."
        >
          [+ New DM]
        </button>
      </div>

      <Show when={pickerOpen()}>
        <div class="nt98-dm-picker win98-inset">
          <div class="nt98-dm-picker-title">Message who?</div>
          <Show
            when={others().length > 0}
            fallback={<div class="nt98-dm-picker-empty">Nobody else is here yet. Type their @handle:</div>}
          >
            <For each={others()}>
              {(m) => (
                <button
                  type="button"
                  class="nt98-dm-picker-row"
                  onClick={() => {
                    openOrCreateDm(m.handle, m.displayName);
                    setPickerOpen(false);
                  }}
                  data-tip-title={`Message @${m.handle}`}
                  data-tip="Open a private encrypted direct message with this person."
                >
                  <span class={`nt98-dot ${m.online ? 'is-online' : ''}`} aria-hidden="true" />
                  <span>@{m.handle}</span>
                  <span class="nt98-dm-picker-sub">{m.online ? 'online' : 'offline'}</span>
                </button>
              )}
            </For>
          </Show>
          <div class="nt98-dm-picker-form">
            <input
              type="text"
              class="nt98-text-input win98-inset"
              value={dmHandleDraft()}
              placeholder="@handle"
              aria-label="Direct message handle"
              onInput={(e) => setDmHandleDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitHandle();
                }
              }}
            />
            <button
              type="button"
              class="win98-btn win98-btn-primary"
              onClick={submitHandle}
              data-tip-title="Open DM"
              data-tip="Open a private direct message with the @handle you typed."
            >
              Open
            </button>
          </div>
        </div>
      </Show>

      <div class="nt98-member-list-scroll win98-inset">
        <For each={presenceRoster()}>
          {(member) => {
            const isSelf = () => member.handle === localHandle();
            return (
              <div
                class={`nt98-member-row nt98-rightdock-member ${member.speaking ? 'is-speaking' : ''} ${
                  member.online ? '' : 'is-offline'
                }`}
                data-tip-title={isSelf() ? userProfile().displayName : `@${member.handle}`}
                data-tip={
                  isSelf()
                    ? `Signed in as @${member.handle} (${roleLabelOf(member.handle)})`
                    : `${member.online ? 'Online' : 'Offline'} · Role: ${roleLabelOf(member.handle)}`
                }
              >
                <div class="nt98-rightdock-member-main">
                  <span class={`nt98-dot ${member.online ? 'is-online' : ''}`} aria-hidden="true" />
                  <span
                    class="nt98-rightdock-avatar"
                    style={{ 'background-color': member.avatarColor }}
                    aria-hidden="true"
                  />
                  <span class="nt98-rightdock-member-name">
                    {isSelf() ? `${member.displayName} (you)` : `@${member.handle}`}
                  </span>
                  <span class="nt98-rightdock-member-state">
                    <Show when={member.voiceRoomId}>
                      <span title="In a voice room">🔊</span>
                    </Show>
                    <Show when={member.voiceRoomId && member.micMuted}>
                      <span title="Microphone muted">🎤✕</span>
                    </Show>
                    <Show when={member.cameraOn}>
                      <span title="Camera on">📹</span>
                    </Show>
                    <Show when={member.screenOn}>
                      <span title="Sharing screen">🖥</span>
                    </Show>
                  </span>
                </div>
                <div class="nt98-rightdock-member-side">
                  <span class="nt98-role-badge">{roleLabelOf(member.handle)}</span>
                  <Show when={!isSelf()}>
                    <button
                      type="button"
                      class="win98-btn nt98-rightdock-dm-btn"
                      onClick={() => openOrCreateDm(member.handle, member.displayName)}
                      data-tip-title={`Message @${member.handle}`}
                      data-tip="Open a private end-to-end encrypted 1-on-1 chat with this person, with its own P2P File Share."
                    >
                      [Message @{member.handle}]
                    </button>
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
};

export const RightDockPanel: Component = () => {
  const tab = () => layoutConfig().rightPanelTab;

  return (
    <aside class="nt98-member-drawer nt98-rightdock win98-outset-thin" aria-label="Members and Files">
      <div class="nt98-rightdock-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'members'}
          class={`win98-btn nt98-rightdock-tab ${tab() === 'members' ? 'is-active' : ''}`}
          onClick={() => setRightPanelTab('members')}
          data-tip-title="Members"
          data-tip="Show who is online, who is in which voice room, and start private DMs."
        >
          Members
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'files'}
          class={`win98-btn nt98-rightdock-tab ${tab() === 'files' ? 'is-active' : ''}`}
          onClick={() => setRightPanelTab('files')}
          data-tip-title="P2P File Share"
          data-tip="Show only the 📁 P2P File Share drawer: drag-and-drop zone and live transfers."
        >
          📁 Files
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === 'split'}
          class={`win98-btn nt98-rightdock-tab ${tab() === 'split' ? 'is-active' : ''}`}
          onClick={() => setRightPanelTab('split')}
          data-tip-title="Split View"
          data-tip="Show Members and 📁 P2P File Share together, one above the other."
        >
          Split
        </button>
        <button
          type="button"
          class="win98-btn nt98-rightdock-close"
          onClick={() => setMemberListOpen(false)}
          data-tip-title="Hide Right Panel"
          data-tip="Close the right-hand panel. Reopen it from the View menu or the Members button."
        >
          ×
        </button>
      </div>

      <div class={`nt98-rightdock-body is-${tab()}`}>
        <Show when={tab() === 'members' || tab() === 'split'}>
          <MembersSection />
        </Show>
        <Show when={tab() === 'files' || tab() === 'split'}>
          <div class="nt98-rightdock-section nt98-rightdock-files">
            <P2pFileHubPanel compact={tab() === 'split'} />
          </div>
        </Show>
      </div>
    </aside>
  );
};

/** Backwards-compatible alias (Phase 1–8 `MemberListDrawer`). */
export const MemberListDrawer = RightDockPanel;
