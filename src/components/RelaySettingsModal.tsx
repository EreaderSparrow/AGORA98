import { type Component, For, Show, createEffect, createSignal } from 'solid-js';
import { KNOWN_HANDLES, sanitizeHandle } from '../bridge/liveRelayClient';
import { DEFAULT_WEBRTC_STUN_SERVERS } from '../bridge/webrtcPeerMesh';
import {
  RELAY_PRESET_URLS,
  activeChannel,
  activeMlsExporters,
  activeServer,
  activeWorkspaceFingerprint,
  applyLocalHandle,
  connectToRelayEndpoint,
  generateNew256BitRoom,
  getActiveWorkspaceInviteUri,
  getConfiguredRelayEndpoint,
  inviteStatusBanner,
  isQuerySecretOverrideActive,
  joinWorkspaceFromInviteUri,
  lastRelayProbe,
  localHandle,
  localLeaf,
  localRole,
  relayModalOpen,
  relayStatus,
  rotateActiveWorkspace256BitKey,
  setInviteStatusBanner,
  setRelayModalOpen,
  webrtcStats,
} from '../state/consoleStore';

function copyTextFallback(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export const RelaySettingsModal: Component = () => {
  const [handleInput, setHandleInput] = createSignal<string>(localHandle());
  const [handleFeedback, setHandleFeedback] = createSignal<string | null>(null);

  const [endpointInput, setEndpointInput] = createSignal<string>(RELAY_PRESET_URLS.CLOUD_DEFAULT);
  const [probing, setProbing] = createSignal<boolean>(false);

  const [newRoomName, setNewRoomName] = createSignal<string>('');
  const [pasteInviteInput, setPasteInviteInput] = createSignal<string>('');
  const [joiningInvite, setJoiningInvite] = createSignal<boolean>(false);
  const [revealSecretKey, setRevealSecretKey] = createSignal<boolean>(false);
  const [copiedNotice, setCopiedNotice] = createSignal<boolean>(false);

  // Sync inputs whenever modal opens
  createEffect(() => {
    if (relayModalOpen()) {
      setHandleInput(localHandle());
      const cfg = getConfiguredRelayEndpoint();
      setEndpointInput(cfg === 'offline' ? RELAY_PRESET_URLS.CLOUD_DEFAULT : cfg);
      setCopiedNotice(false);
    }
  });

  const liveInviteUri = () => {
    // Re-evaluate reactively when activeServer or relayStatus changes
    void activeServer();
    void relayStatus();
    void activeWorkspaceFingerprint();
    try {
      return getActiveWorkspaceInviteUri();
    } catch {
      return '';
    }
  };

  const maskedInviteUri = () => {
    const uri = liveInviteUri();
    if (revealSecretKey()) return uri;
    const idx = uri.indexOf('#k=');
    if (idx === -1) return uri;
    const prefix = uri.slice(0, idx + 3);
    const keyPart = uri.slice(idx + 3);
    return `${prefix}${keyPart.slice(0, 6)}•••••••••••••••••••••••••••••••${keyPart.slice(-4)}`;
  };

  const tlsModeLabel = () => {
    const st = relayStatus();
    if (st.mode !== 'LIVE' || !st.baseUrl) {
      return { badgeClass: 'nt98-badge', text: 'SIM (OFFLINE AUTONOMOUS)' };
    }
    if (st.tls || st.baseUrl.startsWith('https://')) {
      return { badgeClass: 'nt98-badge nt98-badge-green', text: '[TLS] HTTPS TLS' };
    }
    return { badgeClass: 'nt98-badge nt98-badge-amber', text: '[LAN] HTTP (E2EE PAYLOAD)' };
  };

  const handleApplyIdentity = () => {
    const clean = sanitizeHandle(handleInput());
    if (!clean) {
      setHandleFeedback('Handle must contain 1–20 [a-z0-9_-] characters.');
      return;
    }
    const applied = applyLocalHandle(clean);
    setHandleInput(applied);
    setHandleFeedback(`Saved @${applied} to localStorage (nt98.network.v2).`);
  };

  const handleTestAndConnect = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? endpointInput()).trim();
    if (overrideUrl !== undefined && overrideUrl !== 'offline') {
      setEndpointInput(overrideUrl);
    }
    setProbing(true);
    try {
      await connectToRelayEndpoint(target);
    } finally {
      setProbing(false);
    }
  };

  const handleCopyInvite = async () => {
    const uri = liveInviteUri();
    if (!uri) return;
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(uri);
        copied = true;
      } catch {
        copied = copyTextFallback(uri);
      }
    } else {
      copied = copyTextFallback(uri);
    }
    if (copied) {
      setCopiedNotice(true);
      setInviteStatusBanner({
        kind: 'ok',
        text: 'Copied 256-bit agora98:// invite URI to clipboard (#k= fragment stays off HTTP).',
      });
      globalThis.setTimeout(() => setCopiedNotice(false), 2600);
    } else {
      setRevealSecretKey(true);
      setInviteStatusBanner({
        kind: 'err',
        text: 'Clipboard blocked by browser — select and copy the URI manually below.',
      });
    }
  };

  const handleGenerateRoom = () => {
    generateNew256BitRoom(newRoomName());
    setNewRoomName('');
    setCopiedNotice(false);
  };

  const handleJoinInvite = async () => {
    const raw = pasteInviteInput().trim();
    if (!raw) {
      setInviteStatusBanner({
        kind: 'err',
        text: 'Paste a valid agora98://join?r=...&w=...&n=...#k=... invite URI first.',
      });
      return;
    }
    setJoiningInvite(true);
    try {
      const res = await joinWorkspaceFromInviteUri(raw);
      if (res.ok) {
        setPasteInviteInput('');
        if (res.relayUrl) setEndpointInput(res.relayUrl);
      }
    } finally {
      setJoiningInvite(false);
    }
  };

  return (
    <Show when={relayModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) setRelayModalOpen(false);
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          role="dialog"
          aria-modal="true"
          aria-label="NT98 Network, Blind Relay, WebRTC Mesh and 256-Bit Server Invites"
        >
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">NW</span>
              <span class="nt98-titlebar-title">
                NETWORK // BLIND RELAY, WEBRTC P2P MESH &amp; 256-BIT INVITES (AGORA98)
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={() => setRelayModalOpen(false)}
              aria-label="Close Network Modal"
            >
              ×
            </button>
          </div>

          <div class="nt98-modal-body">
            {/* 1. Identity (@handle) */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                1. Operator Identity (@handle — Persisted Locally, Zero Relay Username Storage)
              </div>

              <div class="nt98-net-input-row">
                <span style={{ color: 'var(--nt98-accent-green)', 'font-weight': '700' }}>@</span>
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  maxLength={20}
                  value={handleInput()}
                  onInput={(e) => setHandleInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleApplyIdentity();
                    }
                  }}
                  placeholder="operator"
                  aria-label="Local operator handle"
                />
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={handleApplyIdentity}
                >
                  [APPLY HANDLE]
                </button>
                <span class="nt98-badge nt98-badge-green">
                  ACTIVE: @{localHandle()} [L#{localLeaf()} · {localRole()}]
                </span>
              </div>

              <div
                style={{
                  display: 'flex',
                  gap: '4px',
                  'flex-wrap': 'wrap',
                  'align-items': 'center',
                  'margin-top': '6px',
                  'font-size': '11px',
                }}
              >
                <span style={{ color: 'var(--nt98-text-muted)' }}>Quick Roster Presets:</span>
                <For each={KNOWN_HANDLES}>
                  {(h) => (
                    <button
                      type="button"
                      class={`win98-btn ${localHandle() === h ? 'win98-btn-green is-active' : ''}`}
                      onClick={() => {
                        setHandleInput(h);
                        const applied = applyLocalHandle(h);
                        setHandleFeedback(`Switched to @${applied} (${localRole()}).`);
                      }}
                    >
                      @{h}
                    </button>
                  )}
                </For>
                <Show when={handleFeedback()}>
                  {(msg) => (
                    <span style={{ color: 'var(--nt98-accent-green)', 'margin-left': '4px' }}>
                      {msg()}
                    </span>
                  )}
                </Show>
              </div>
            </div>

            {/* 2. Public / Custom Blind Relay Endpoint & WebRTC P2P Mesh */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '6px',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  2. Public / Custom Blind Relay Endpoint &amp; Encrypted WebRTC P2P Mesh
                </span>
                <span class={tlsModeLabel().badgeClass}>{tlsModeLabel().text}</span>
              </div>

              <div class="nt98-net-input-row">
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  spellcheck={false}
                  value={endpointInput()}
                  onInput={(e) => setEndpointInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleTestAndConnect();
                    }
                  }}
                  placeholder="https://relay.agora98.workers.dev"
                  aria-label="Blind Relay Endpoint URL"
                />
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  disabled={probing()}
                  onClick={() => void handleTestAndConnect()}
                >
                  {probing() ? '[PROBING...]' : '[TEST & CONNECT]'}
                </button>
              </div>

              <div class="nt98-chip-row" style={{ 'margin-top': '6px' }}>
                <button
                  type="button"
                  class={`win98-btn ${
                    relayStatus().baseUrl === RELAY_PRESET_URLS.CLOUD_DEFAULT
                      ? 'win98-btn-green is-active'
                      : 'win98-btn-green'
                  }`}
                  onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.CLOUD_DEFAULT)}
                  title={`Connect to Global Zero-Plaintext Edge Relay (${RELAY_PRESET_URLS.CLOUD_DEFAULT})`}
                >
                  [CLOUD DEFAULT ({RELAY_PRESET_URLS.CLOUD_DEFAULT.replace(/^https?:\/\//, '')})]
                </button>
                <button
                  type="button"
                  class={`win98-btn ${
                    relayStatus().baseUrl === RELAY_PRESET_URLS.LOCALHOST
                      ? 'win98-btn-amber is-active'
                      : ''
                  }`}
                  onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.LOCALHOST)}
                  title="Connect to Localhost nt98-relayd / Node Blind Relay (:4198)"
                >
                  [LOCALHOST :4198]
                </button>
                <button
                  type="button"
                  class={`win98-btn ${
                    getConfiguredRelayEndpoint() === 'offline' ? 'win98-btn-amber is-active' : ''
                  }`}
                  onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.OFFLINE_SIM)}
                  title="Disconnect network and run 100% offline autonomous console simulator"
                >
                  [OFFLINE SIM]
                </button>
              </div>

              {/* Live /health, RTT, WebRTC DataChannels & Rotating 16B Routing Tag Telemetry */}
              <div class="nt98-net-telemetry-box win98-inset">
                <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <span class={tlsModeLabel().badgeClass}>{tlsModeLabel().text}</span>

                  <span
                    class={`nt98-badge ${
                      relayStatus().mode === 'LIVE' ? 'nt98-badge-green' : 'nt98-badge-amber'
                    }`}
                  >
                    /health:{' '}
                    {relayStatus().mode === 'LIVE'
                      ? `OK (v${relayStatus().relayVersion ?? '1.1.0'} · ${relayStatus().activeSubscribers} subs)`
                      : lastRelayProbe()?.error ?? relayStatus().lastError ?? 'STANDBY'}
                  </span>

                  <span class="nt98-badge">
                    RTT:{' '}
                    {relayStatus().mode === 'LIVE'
                      ? `${relayStatus().rttMs ?? lastRelayProbe()?.rttMs ?? 1} ms`
                      : lastRelayProbe()?.rttMs
                        ? `${lastRelayProbe()!.rttMs} ms`
                        : '—'}
                  </span>

                  <span
                    class={`nt98-badge ${
                      webrtcStats().connectedPeers > 0 ? 'nt98-badge-green' : ''
                    }`}
                  >
                    WebRTC P2P Peers: {webrtcStats().connectedPeers} (ks-dc:
                    {webrtcStats().ksDataChannelsOpen} · swarm-dc:
                    {webrtcStats().swarmDataChannelsOpen})
                  </span>
                </div>

                <div style={{ 'font-size': '11px', color: 'var(--nt98-text-silver)' }}>
                  <span style={{ color: 'var(--nt98-accent-amber)' }}>
                    Rotating 16B Tag (nt98-blind-route-v1 @ E#{activeChannel().mlsEpoch}):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-accent-green)' }}>
                    {activeMlsExporters().blindRoutingTagHex}
                  </code>
                </div>

                <div style={{ 'font-size': '10px', color: 'var(--nt98-text-muted)' }}>
                  STUN ICE: {DEFAULT_WEBRTC_STUN_SERVERS.map((s) => s.urls).join(' | ')} — SDP &amp;
                  ICE candidates sealed with AES-256-GCM (AAD nt98-webrtc_signal-v1); automatic
                  zero-drop fallback to Blind Relay SSE.
                </div>
              </div>
            </div>

            {/* 3. 256-Bit Encrypted Server Invites */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '6px',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  3. 256-Bit Encrypted Workspace Invites (agora98://join?...#k=&lt;256-bit&gt;)
                </span>
                <span
                  class={`nt98-badge ${
                    isQuerySecretOverrideActive() ? 'nt98-badge-amber' : 'nt98-badge-green'
                  }`}
                >
                  KEY FP ({activeServer().shortTag}): {activeWorkspaceFingerprint()}
                </span>
              </div>

              <div style={{ 'font-size': '11px', color: 'var(--nt98-text-muted)', 'margin-bottom': '6px' }}>
                Active Workspace: <strong style={{ color: 'var(--nt98-text-bright)' }}>{activeServer().name}</strong>{' '}
                — Root key is 32 bytes (256 bits) from <code>crypto.getRandomValues</code>. The{' '}
                <code>#k=</code> URI fragment is processed strictly client-side and NEVER transmitted
                over HTTP.
              </div>

              {/* Generate New 256-Bit Room or Rotate Current Key */}
              <div class="nt98-net-input-row" style={{ 'margin-bottom': '6px' }}>
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  maxLength={36}
                  value={newRoomName()}
                  onInput={(e) => setNewRoomName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleGenerateRoom();
                    }
                  }}
                  placeholder="Optional room name (e.g. SQUAD // PRIVATE OPS)"
                  aria-label="New 256-bit room name"
                />
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={handleGenerateRoom}
                >
                  [GENERATE NEW 256-BIT ROOM]
                </button>
                <button
                  type="button"
                  class="win98-btn win98-btn-amber"
                  onClick={() => rotateActiveWorkspace256BitKey()}
                  title="Generate a new 256-bit CSPRNG secret for the current workspace (revokes old invite links)"
                >
                  [REKEY ROOM]
                </button>
              </div>

              {/* Copyable Invite URI Box */}
              <div class="nt98-invite-uri-box win98-inset">
                <code class="nt98-invite-uri-code">{maskedInviteUri()}</code>
              </div>

              <div class="nt98-chip-row" style={{ 'margin-top': '6px', 'margin-bottom': '8px' }}>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={() => void handleCopyInvite()}
                >
                  {copiedNotice()
                    ? '[✓ COPIED INVITE URI TO CLIPBOARD]'
                    : '[COPY INVITE URI (agora98://...)]'}
                </button>
                <button
                  type="button"
                  class="win98-btn"
                  onClick={() => setRevealSecretKey((v) => !v)}
                >
                  {revealSecretKey() ? '[MASK #k= SECRET]' : '[REVEAL #k= SECRET]'}
                </button>
              </div>

              {/* Paste Invite URI -> Join Room */}
              <div class="nt98-net-input-row">
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  spellcheck={false}
                  value={pasteInviteInput()}
                  onInput={(e) => setPasteInviteInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleJoinInvite();
                    }
                  }}
                  placeholder="Paste agora98://join?r=...&w=...&n=...#k=<43char-256bit-key>"
                  aria-label="Paste Agora98 Invite URI to join room"
                />
                <button
                  type="button"
                  class="win98-btn win98-btn-amber"
                  disabled={joiningInvite()}
                  onClick={() => void handleJoinInvite()}
                >
                  {joiningInvite() ? '[JOINING...]' : '[PASTE INVITE URI -> JOIN ROOM]'}
                </button>
              </div>

              <Show when={inviteStatusBanner()}>
                {(banner) => (
                  <div
                    class={`nt98-rbac-verdict ${
                      banner().kind === 'err' ? 'is-denied' : 'is-ok'
                    }`}
                    style={{ 'margin-top': '6px' }}
                  >
                    <strong>[{banner().kind === 'err' ? 'INVITE ERROR' : 'INVITE OK'}]</strong>{' '}
                    {banner().text}
                  </div>
                )}
              </Show>
            </div>

            <div style={{ display: 'flex', 'justify-content': 'flex-end', gap: '6px' }}>
              <button
                type="button"
                class="win98-btn win98-btn-green"
                onClick={() => setRelayModalOpen(false)}
              >
                [OK // RETURN TO CONSOLE]
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
};
