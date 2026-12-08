import { type Component, For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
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
  hasCompletedProfileSetup,
  inviteStatusBanner,
  isMobileViewport,
  isQuerySecretOverrideActive,
  joinWorkspaceFromInviteUri,
  lastRelayProbe,
  localHandle,
  localLeaf,
  localRole,
  profileSetupModalOpen,
  relayModalOpen,
  relayStatus,
  rotateActiveWorkspace256BitKey,
  saveUserProfile,
  setInviteStatusBanner,
  setRelayModalOpen,
  userProfile,
  webrtcStats,
} from '../state/consoleStore';

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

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
  let dialogRef: HTMLDivElement | undefined;

  const [handleInput, setHandleInput] = createSignal<string>(localHandle());
  const [handleFeedback, setHandleFeedback] = createSignal<string | null>(null);

  const [endpointInput, setEndpointInput] = createSignal<string>(RELAY_PRESET_URLS.CLOUD_DEFAULT);
  const [probing, setProbing] = createSignal<boolean>(false);

  const [newRoomName, setNewRoomName] = createSignal<string>('');
  const [pasteInviteInput, setPasteInviteInput] = createSignal<string>('');
  const [joiningInvite, setJoiningInvite] = createSignal<boolean>(false);
  const [revealSecretKey, setRevealSecretKey] = createSignal<boolean>(false);
  const [copiedNotice, setCopiedNotice] = createSignal<boolean>(false);

  // Sync inputs whenever modal opens, manage focus trap & Escape close
  createEffect(() => {
    if (!relayModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    setHandleInput(localHandle());
    const cfg = getConfiguredRelayEndpoint();
    setEndpointInput(cfg === 'offline' ? RELAY_PRESET_URLS.CLOUD_DEFAULT : cfg);
    setCopiedNotice(false);

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!relayModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred = isMobileViewport()
        ? (candidates.find(
            (el) => el.tagName === 'BUTTON' && !el.classList.contains('nt98-caption-btn'),
          ) ?? candidates[0])
        : (candidates.find((el) => !el.classList.contains('nt98-caption-btn')) ?? candidates[0]);
      if (preferred) {
        preferred.focus();
      } else {
        dialogRef.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
      if (!isTopmostDialog(dialogRef)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setRelayModalOpen(false);
        return;
      }

      if (e.key === 'Tab' && dialogRef) {
        const nodes = Array.from(
          dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (nodes.length === 0) {
          e.preventDefault();
          dialogRef.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !dialogRef.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !dialogRef.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        queueMicrotask(() => {
          if (!document.querySelector('.nt98-modal-window')) {
            prevFocus.focus();
          }
        });
      }
    });
  });

  const liveInviteUri = () => {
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
      return { badgeClass: 'nt98-badge nt98-badge-green', text: 'HTTPS TLS' };
    }
    return { badgeClass: 'nt98-badge nt98-badge-amber', text: 'LAN HTTP (E2EE PAYLOAD)' };
  };

  const handleApplyIdentity = () => {
    const clean = sanitizeHandle(handleInput());
    if (!clean) {
      setHandleFeedback('Handle must contain 1–20 [a-z0-9_-] characters.');
      return;
    }
    const applied = applyLocalHandle(clean);
    saveUserProfile({ ...userProfile(), handle: applied });
    setHandleInput(applied);
    setHandleFeedback(`Saved @${applied} to profile & localStorage.`);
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

  const handlePasteInviteClipboard = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (text) {
          setPasteInviteInput(text);
          setInviteStatusBanner({
            kind: 'ok',
            text: 'Pasted invite URI from clipboard — click Join Room → to connect.',
          });
          return;
        }
        setInviteStatusBanner({
          kind: 'err',
          text: 'Clipboard is empty — copy an agora98://join?... invite URI first.',
        });
        return;
      } catch {
        // Fall through to permission message below
      }
    }
    setInviteStatusBanner({
      kind: 'err',
      text: isMobileViewport()
        ? 'Clipboard read permission blocked — long-press inside the input box and tap Paste.'
        : 'Clipboard read permission blocked — press Ctrl+V / Cmd+V inside the input box.',
    });
  };

  const handleJoinInvite = async () => {
    let raw = pasteInviteInput().trim();
    if (!raw && typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const clip = (await navigator.clipboard.readText()).trim();
        if (clip) {
          raw = clip;
          setPasteInviteInput(clip);
        }
      } catch {
        // Clipboard permission denied; fall through to friendly prompt below
      }
    }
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

  const mobileTextInputStyle = () =>
    isMobileViewport()
      ? ({
          'font-size': '16px',
          'min-height': '44px',
          padding: '8px 10px',
          width: '100%',
          'min-width': '0',
        } as const)
      : ({ 'font-size': '0.78rem', padding: '0.35rem 0.55rem' } as const);

  const mobileActionBtnStyle = (primary = false) =>
    isMobileViewport()
      ? ({
          'min-height': primary ? '48px' : '44px',
          width: '100%',
          padding: '8px 12px',
          'font-size': primary ? '14px' : '13px',
          'font-weight': primary ? '700' : undefined,
          'white-space': 'normal',
        } as const)
      : primary
        ? ({ padding: '0.35rem 0.75rem', 'font-size': '0.76rem', 'font-weight': '700' } as const)
        : ({ 'font-size': '0.76rem' } as const);

  return (
    <Show when={relayModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        style={
          isMobileViewport()
            ? {
                padding:
                  'calc(env(safe-area-inset-top, 0px) + 6px) calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 6px) calc(env(safe-area-inset-left, 0px) + 6px)',
              }
            : undefined
        }
        onClick={(e) => {
          if (e.target === e.currentTarget) setRelayModalOpen(false);
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          class="nt98-modal-window win98-window-frame"
          style={
            isMobileViewport()
              ? {
                  width:
                    'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px)',
                  'max-width': '100%',
                  'max-height':
                    'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(820px * var(--nt98-ui-scale, 1)))',
                  'max-height': 'calc(100dvh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="NT98 Network, Blind Relay, WebRTC Mesh and 256-Bit Server Invites"
        >
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? { 'min-height': '46px', height: 'auto', padding: '4px 6px 4px 10px' }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">NW</span>
              <span class="nt98-titlebar-title">
                NETWORK // BLIND RELAY, WEBRTC P2P MESH &amp; 256-BIT INVITES (AGORA98)
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: '44px',
                      'min-width': '44px',
                      height: '44px',
                      'min-height': '44px',
                      'font-size': '18px',
                    }
                  : undefined
              }
              onClick={() => setRelayModalOpen(false)}
              aria-label="Close Network Modal"
            >
              ×
            </button>
          </div>

          <div
            class="nt98-modal-body"
            style={{
              padding: isMobileViewport() ? '10px' : '12px',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              'min-height': '0',
              flex: '1 1 auto',
            }}
          >
            {/* 1. Identity (@handle) */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                1. Operator Identity (@handle — Persisted Locally, Zero Relay Username Storage)
              </div>

              <div
                class="nt98-net-input-row"
                style={
                  isMobileViewport()
                    ? { 'flex-direction': 'column', 'align-items': 'stretch', gap: '6px' }
                    : undefined
                }
              >
                <div
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '6px',
                    flex: isMobileViewport() ? undefined : '1',
                    width: isMobileViewport() ? '100%' : undefined,
                    'min-width': '0',
                  }}
                >
                  <span style={{ color: 'var(--nt98-status-accent)', 'font-weight': '700' }}>
                    @
                  </span>
                  <input
                    type="text"
                    class="nt98-text-input win98-inset"
                    style={mobileTextInputStyle()}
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
                </div>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  style={mobileActionBtnStyle(true)}
                  onClick={handleApplyIdentity}
                >
                  Apply Handle
                </button>
                <span class="nt98-badge nt98-badge-green">
                  ACTIVE: @{localHandle()} · L#{localLeaf()} · {localRole()}
                </span>
              </div>

              <Show when={!isMobileViewport()}>
                <div
                  style={{
                    display: 'flex',
                    gap: '4px',
                    'flex-wrap': 'wrap',
                    'align-items': 'center',
                    'margin-top': '6px',
                    'font-size': '0.74rem',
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
                          saveUserProfile({ ...userProfile(), handle: applied });
                          setHandleFeedback(`Switched to @${applied} (${localRole()}).`);
                        }}
                      >
                        @{h}
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <Show when={handleFeedback()}>
                {(msg) => (
                  <div
                    style={{
                      color: 'var(--nt98-status-accent)',
                      'margin-top': '6px',
                      'font-size': isMobileViewport() ? '12px' : '0.74rem',
                    }}
                  >
                    {msg()}
                  </div>
                )}
              </Show>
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

              <div
                class="nt98-net-input-row"
                style={
                  isMobileViewport()
                    ? { 'flex-direction': 'column', 'align-items': 'stretch', gap: '6px' }
                    : undefined
                }
              >
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  style={mobileTextInputStyle()}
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
                  style={mobileActionBtnStyle(true)}
                  disabled={probing()}
                  onClick={() => void handleTestAndConnect()}
                >
                  {probing() ? 'Probing...' : 'Test & Connect'}
                </button>
              </div>

              <div
                class="nt98-chip-row"
                style={{
                  'margin-top': '6px',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                }}
              >
                <button
                  type="button"
                  class={`win98-btn ${
                    relayStatus().baseUrl === RELAY_PRESET_URLS.CLOUD_DEFAULT
                      ? 'win98-btn-green is-active'
                      : 'win98-btn-green'
                  }`}
                  style={mobileActionBtnStyle()}
                  onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.CLOUD_DEFAULT)}
                  title={`Connect to Global Zero-Plaintext Edge Relay (${RELAY_PRESET_URLS.CLOUD_DEFAULT})`}
                >
                  Cloud Default ({RELAY_PRESET_URLS.CLOUD_DEFAULT.replace(/^https?:\/\//, '')})
                </button>
                <Show when={!isMobileViewport()}>
                  <button
                    type="button"
                    class={`win98-btn ${
                      relayStatus().baseUrl === RELAY_PRESET_URLS.LOCALHOST
                        ? 'win98-btn-amber is-active'
                        : ''
                    }`}
                    style={mobileActionBtnStyle()}
                    onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.LOCALHOST)}
                    title="Connect to Localhost nt98-relayd / Node Blind Relay (:4198)"
                  >
                    Localhost :4198
                  </button>
                </Show>
                <button
                  type="button"
                  class={`win98-btn ${
                    getConfiguredRelayEndpoint() === 'offline' ? 'win98-btn-amber is-active' : ''
                  }`}
                  style={mobileActionBtnStyle()}
                  onClick={() => void handleTestAndConnect(RELAY_PRESET_URLS.OFFLINE_SIM)}
                  title="Disconnect network and run 100% offline autonomous console simulator"
                >
                  Offline Sim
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

                <div
                  style={{
                    'font-size': isMobileViewport() ? '11px' : '0.74rem',
                    color: 'var(--nt98-text-silver)',
                    'word-break': 'break-all',
                  }}
                >
                  <span style={{ color: 'var(--nt98-status-warn)' }}>
                    Rotating 16B Tag (nt98-blind-route-v1 @ E#{activeChannel().mlsEpoch}):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-status-accent)', 'word-break': 'break-all' }}>
                    {activeMlsExporters().blindRoutingTagHex}
                  </code>
                </div>

                <div
                  style={{
                    'font-size': isMobileViewport() ? '10px' : '0.7rem',
                    color: 'var(--nt98-text-muted)',
                    'word-break': 'break-word',
                  }}
                >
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

              <div
                style={{
                  'font-size': isMobileViewport() ? '11px' : '0.74rem',
                  color: 'var(--nt98-text-muted)',
                  'margin-bottom': '6px',
                }}
              >
                Active Workspace:{' '}
                <strong style={{ color: 'var(--nt98-text-bright)' }}>{activeServer().name}</strong> —
                Root key is 32 bytes (256 bits) from <code>crypto.getRandomValues</code>. The{' '}
                <code>#k=</code> URI fragment is processed strictly client-side and NEVER transmitted
                over HTTP.
              </div>

              {/* Generate New 256-Bit Room or Rotate Current Key */}
              <div
                class="nt98-net-input-row"
                style={
                  isMobileViewport()
                    ? {
                        'flex-direction': 'column',
                        'align-items': 'stretch',
                        gap: '6px',
                        'margin-bottom': '6px',
                      }
                    : { 'margin-bottom': '6px' }
                }
              >
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  style={mobileTextInputStyle()}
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
                  style={mobileActionBtnStyle(true)}
                  onClick={handleGenerateRoom}
                >
                  Generate New 256-Bit Room
                </button>
                <button
                  type="button"
                  class="win98-btn win98-btn-amber"
                  style={mobileActionBtnStyle()}
                  onClick={() => rotateActiveWorkspace256BitKey()}
                  title="Generate a new 256-bit CSPRNG secret for the current workspace (revokes old invite links)"
                >
                  Rekey Room
                </button>
              </div>

              {/* Copyable Invite URI Box */}
              <div class="nt98-invite-uri-box win98-inset">
                <code class="nt98-invite-uri-code">{maskedInviteUri()}</code>
              </div>

              <div
                class="nt98-chip-row"
                style={{
                  'margin-top': '6px',
                  'margin-bottom': '8px',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                }}
              >
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  style={mobileActionBtnStyle(true)}
                  onClick={() => void handleCopyInvite()}
                >
                  {copiedNotice()
                    ? '✓ Copied Invite URI to Clipboard'
                    : 'Copy Invite URI (agora98://...)'}
                </button>
                <button
                  type="button"
                  class="win98-btn"
                  style={mobileActionBtnStyle()}
                  onClick={() => setRevealSecretKey((v) => !v)}
                >
                  {revealSecretKey() ? 'Mask #k= Secret' : 'Reveal #k= Secret'}
                </button>
              </div>

              {/* Dedicated Paste + Join Room → Controls */}
              <div
                class="nt98-net-input-row"
                style={
                  isMobileViewport()
                    ? { 'flex-direction': 'column', 'align-items': 'stretch', gap: '6px' }
                    : undefined
                }
              >
                <input
                  type="text"
                  class="nt98-text-input win98-inset"
                  style={mobileTextInputStyle()}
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
                  class="win98-btn"
                  style={mobileActionBtnStyle()}
                  onClick={() => void handlePasteInviteClipboard()}
                  title="Read an agora98://join?... invite URI from your system clipboard"
                >
                  Paste
                </button>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  style={mobileActionBtnStyle(true)}
                  disabled={joiningInvite()}
                  onClick={() => void handleJoinInvite()}
                >
                  {joiningInvite() ? 'Joining...' : 'Join Room →'}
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
                    <strong>{banner().kind === 'err' ? 'INVITE ERROR:' : 'INVITE OK:'}</strong>{' '}
                    {banner().text}
                  </div>
                )}
              </Show>
            </div>
          </div>

          {/* Sticky Bottom Footer Bar (Outside Scrollable .nt98-modal-body) */}
          <div
            class="win98-outset-thin"
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              gap: '8px',
              padding: isMobileViewport() ? '8px 10px' : '7px 12px',
              'background-color': 'var(--nt98-ui-panel)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi)',
              'flex-shrink': '0',
            }}
          >
            <span
              style={{
                'font-size': isMobileViewport() ? '11px' : '0.74rem',
                color: 'var(--nt98-ui-muted)',
              }}
            >
              Zero-plaintext relay envelopes • 256-bit #k= keys never leave device
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={
                isMobileViewport()
                  ? {
                      'min-height': '44px',
                      'min-width': '88px',
                      padding: '8px 16px',
                      'font-weight': '700',
                      'font-size': '14px',
                      'flex-shrink': '0',
                    }
                  : { padding: '0.35rem 0.9rem', 'font-weight': '700', 'font-size': '0.78rem' }
              }
              onClick={() => setRelayModalOpen(false)}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};
