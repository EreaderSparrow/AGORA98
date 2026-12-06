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
  combinedLiveStreams,
  commitFlightGhost,
  commitLocalMessage,
  ephemeralTransfers,
  handleLocalInputUpdate,
  injectStaleOutOfOrderBurst,
  keystrokeStats,
  lastStaleDropBanner,
  localDraft,
  localHandle,
  notifyMessageViewportIntersected,
  relayStatus,
  seedRealLocalFile,
  setScreenShareModalOpen,
  startNew100GbSeed,
  toggleTraySuspension,
  toggleUdpChaosMode,
  traySuspended,
  triggerPeerTypoBackspaceDemo,
  udpChaosEnabled,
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
            <strong>DROP FILE TO SEED ZERO-CACHE E2EE P2P SWARM</strong>
            <span>
              file.slice() -&gt; WebCrypto AES-256-GCM (nt98-p2p-swarm-v1) -&gt; 0 B Cache -&gt; 0ms Auto-Vanish
            </span>
          </div>
        </div>
      </Show>

      {/* Gaming Tray Suspension Notice */}
      <Show when={traySuspended()}>
        <div class="nt98-suspended-banner">
          <span>
            [GAMING TRAY MODE ACTIVE] WebView compositor suspended (0.0% GPU | 18.4 MB Rust Daemon RSS).
            Voice &amp; blind-relay UDP keep running lock-free in Rust.
          </span>
          <button
            type="button"
            class="win98-btn win98-btn-green"
            onClick={() => void toggleTraySuspension()}
          >
            [RESTORE CONSOLE]
          </button>
        </div>
      </Show>

      {/* Channel Cryptographic Header Banner */}
      <div class="nt98-channel-banner win98-outset-thin">
        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
          <strong style={{ color: 'var(--nt98-accent-green)', 'font-size': '13px' }}>
            #{activeChannel().name}
          </strong>
          <span style={{ color: 'var(--nt98-text-muted)', 'font-size': '11px' }}>
            {activeChannel().topic}
          </span>
        </div>

        <div style={{ display: 'flex', 'align-items': 'center', gap: '5px', 'flex-wrap': 'wrap' }}>
          <span class="nt98-badge nt98-badge-green">
            MLS E#{activeChannel().mlsEpoch} [FS+PCS]
          </span>
          <span class="nt98-badge">
            {relayStatus().mode === 'LIVE'
              ? `BLIND TAG ACTIVE (${relayStatus().subscribedTagCount} SSE)`
              : activeChannel().rolePolicy}
          </span>
        </div>
      </div>

      {/* ====================================================================
          PART 1: UPPER HISTORIC CONSOLE LOG (`13px` crisp `[14:32:09] <@user> msg`)
          ==================================================================== */}
      <div
        ref={logScrollRef}
        class="nt98-historic-log win98-inset"
        role="log"
        aria-live="polite"
        aria-label="Historic Encrypted Console Log"
      >
        <div class="nt98-log-motd">
          <div>
            *** NT98 ZERO-TRUST CONSOLE // {activeChannel().cipherSuiteLabel}
          </div>
          <div>
            *** Keystroke Transport: KeystrokeDatagramV1 (26B AAD + ChaCha20-Poly1305, ordered: false,
            maxRetransmits: 0) | Single-Checkmark Receipt: Decrypted + Viewport Observed (&gt;=85%) ONLY
            | Drag-and-drop any local file onto this console for 0 B cache E2EE P2P streaming.
          </div>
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
                  class={`nt98-msg-handle ${
                    msg.isSelf
                      ? 'is-self'
                      : msg.senderHandle === 'kestrel'
                        ? 'is-peer-amber'
                        : ''
                  }`}
                >
                  &lt;@{msg.senderHandle}&gt;
                </span>
                <span class="nt98-msg-body">{msg.body}</span>
              </div>

              {/* Signature Mechanic #5: Single-Checkmark (`✓ HH:MM:SS`) Read Receipt
                  Renders NOTHING while unread/sending. Shows strictly ONE `✓` + timestamp once
                  decrypted & observed on screen, with Win98 multi-member hover tooltip! */}
              <div class="nt98-receipt-slot">
                <Show when={msg.firstSeenHms}>
                  {(seenHms) => (
                    <span class="nt98-single-check" tabIndex={0}>
                      <span aria-hidden="true">✓</span>
                      <span>{seenHms()}</span>

                      <div class="nt98-receipt-tooltip" role="tooltip">
                        <div class="nt98-receipt-tooltip-title">
                          MLS Verified Viewport Render (E#{msg.mlsEpoch})
                        </div>
                        <For each={msg.seenByMembers}>
                          {(entry) => (
                            <div class="nt98-receipt-member-row">
                              <span style={{ color: 'var(--nt98-accent-green)' }}>
                                ✓ @{entry.reader_handle}
                              </span>
                              <span style={{ color: 'var(--nt98-text-silver)' }}>
                                {entry.formatted_hms}
                              </span>
                            </div>
                          )}
                        </For>
                        <div
                          style={{
                            'margin-top': '4px',
                            'padding-top': '3px',
                            'border-top': '1px dotted #2a2a2a',
                            'font-size': '10px',
                            color: 'var(--nt98-text-muted)',
                          }}
                        >
                          IntersectionObserver &gt;= 0.85 + AEAD Verified
                        </div>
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

      {/* Live 48kHz WebAudio Voice DSP + Uncapped getDisplayMedia SFrame Media Deck */}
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
          PART 2: PROMINENT BOTTOM LIVE PREVIEW DECK (`19px` Bold Glowing `#00ff66`)
          Unreliable/Unordered Keystroke Stream + 3 Animated Retro Dots (`...`) + Backspace
          ==================================================================== */}
      <div class="nt98-live-deck win98-inset" aria-label="Live Keystroke Preview Deck">
        <div class="nt98-live-deck-header">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
            <strong>LIVE KEYSTROKE PREVIEW DECK [19px PHOSPHOR]</strong>
            <span style={{ color: 'var(--nt98-text-silver)', 'font-size': '10px' }}>
              KeystrokeDatagramV1 (ordered: false, maxRetransmits: 0) | Stale Dropped:{' '}
              <strong style={{ color: 'var(--nt98-accent-amber)' }}>
                {keystrokeStats().dropped_stale_datagrams}
              </strong>
            </span>
            <Show when={lastStaleDropBanner()}>
              {(banner) => <span class="nt98-badge nt98-badge-amber">{banner()}</span>}
            </Show>
          </div>

          <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              onClick={triggerPeerTypoBackspaceDemo}
            >
              [+ PEER TYPO/BACKSPACE]
            </button>
            <button
              type="button"
              class={`win98-btn ${udpChaosEnabled() ? 'win98-btn-amber is-active' : ''}`}
              onClick={toggleUdpChaosMode}
            >
              {udpChaosEnabled() ? '[UDP JITTER: 15%]' : '[UDP JITTER: OFF]'}
            </button>
            <button
              type="button"
              class="win98-btn"
              onClick={injectStaleOutOfOrderBurst}
              title="Inject 3 out-of-order stale datagrams (seq <= high_watermark) to verify O(1) drop"
            >
              [INJECT STALE SEQ]
            </button>
          </div>
        </div>

        <div class="nt98-live-deck-streams">
          <Show
            when={combinedLiveStreams().length > 0}
            fallback={
              <div class="nt98-live-idle-placeholder">
                {relayStatus().mode === 'LIVE'
                  ? 'live E2EE relay armed — type below or type in a 2nd browser tab (?handle=kestrel) to stream character-by-character'
                  : 'awaiting unreliable keystroke datagrams (type below or click [+ PEER TYPO/BACKSPACE])'}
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
                  <span class="nt98-live-stream-user">{stream.senderHandle}:</span>
                  <span>{stream.liveText}</span>
                  {/* 3 Animated Retro Dots right alongside live character/backspace stream */}
                  <span class="nt98-retro-dots" aria-label="typing live">
                    <span class="nt98-retro-dot">.</span>
                    <span class="nt98-retro-dot">.</span>
                    <span class="nt98-retro-dot">.</span>
                  </span>
                  <Show when={stream.isBackspace}>
                    <span class="nt98-live-backspace-tag">BACKSPACE Δ</span>
                  </Show>
                  <span class="nt98-live-seq-meta">
                    [seq #{stream.monotonicSeq} | E#{stream.mlsEpoch}]
                  </span>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>

      {/* Console Command Prompt Input Bar */}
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
            {localHandle()}@nt98:#{activeChannel().name}$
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
            placeholder="Type live (streams 26B AAD ChaCha20 keystroke datagrams; Enter slides upward to commit)..."
            aria-label="Encrypted Console Message Input"
            autocomplete="off"
            spellcheck={false}
          />
        </div>

        <button type="submit" class="win98-btn win98-btn-green" style={{ height: '28px' }}>
          [COMMIT ↵]
        </button>
        <button
          type="button"
          class="win98-btn win98-btn-green"
          style={{ height: '28px' }}
          onClick={() => fileInputRef?.click()}
          title="Select a real local file for zero-cache WebCrypto E2EE P2P chunk streaming"
        >
          [+ Seed Real File (Zero-Cache P2P)]
        </button>
        <button
          type="button"
          class="win98-btn"
          style={{ height: '28px' }}
          onClick={() => void startNew100GbSeed()}
          title="Seed a 128GB sparse benchmark P2P transfer"
        >
          [Seed 128GB Sparse Bench]
        </button>
        <button
          type="button"
          class="win98-btn win98-btn-amber"
          style={{ height: '28px' }}
          onClick={() => setScreenShareModalOpen(true)}
          title="Open Uncapped 4K/240+ FPS Hardware Screen Share & 510kbps Opus Settings"
        >
          [4K/240 AV1]
        </button>
      </form>
    </section>
  );
};
