import { type Component, For, Match, Show, Switch, createEffect, createSignal, onCleanup } from 'solid-js';
import { setupLocalPrivateRelay } from '../bridge/autoUpdater';
import {
  closeGettingStartedModal,
  connectToRelayEndpoint,
  createServerOneClick,
  gettingStartedModalOpen,
  gettingStartedTab,
  joinServerOneClick,
  openGettingStartedModal,
  openSettingsModal,
  runOneClickAutoVerifyAndConfigure,
  toggleInteractiveDemoBot,
  userPrefs,
  userProfile,
} from '../state/consoleStore';
import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
  type LocalRelaySetupStatus,
} from '../types/nt98';

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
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

const OS_DOWNLOAD_ITEMS = [
  {
    os: 'Windows',
    ext: '.exe Installer',
    fileHint: `NT98_${APP_VERSION}_windows_x64-setup.exe`,
    tip: 'Download the native Windows 64-bit installer from GitHub Releases.',
  },
  {
    os: 'macOS (M-Series)',
    ext: '.dmg ARM64',
    fileHint: `NT98_${APP_VERSION}_macos_aarch64.dmg`,
    tip: 'Download the native macOS M1/M2/M3/M4 ARM64 disk image from GitHub Releases.',
  },
  {
    os: 'macOS (Intel)',
    ext: '.dmg x64',
    fileHint: `NT98_${APP_VERSION}_macos_x64.dmg`,
    tip: 'Download the native macOS Intel x64 disk image from GitHub Releases.',
  },
  {
    os: 'Linux',
    ext: '.AppImage / .deb',
    fileHint: `NT98_${APP_VERSION}_linux_amd64.AppImage`,
    tip: 'Download the portable Linux AppImage or Debian/Ubuntu .deb package.',
  },
  {
    os: 'Android',
    ext: '.apk Universal',
    fileHint: `NT98_${APP_VERSION}_android_universal.apk`,
    tip: 'Download the signed Android APK installer from GitHub Releases.',
  },
] as const;

export const GettingStartedModal: Component = () => {
  // Tab 1: Create a Server
  const [serverNameInput, setServerNameInput] = createSignal<string>('Friday Night Gaming');
  const [creatingServer, setCreatingServer] = createSignal<boolean>(false);
  const [createdResult, setCreatedResult] = createSignal<{
    name: string;
    serverId: string;
    inviteUri: string;
  } | null>(null);
  const [createError, setCreateError] = createSignal<string | null>(null);
  const [inviteCopied, setInviteCopied] = createSignal<boolean>(false);

  // Tab 2: Join a Friend's Server
  const [joinInviteInput, setJoinInviteInput] = createSignal<string>('');
  const [joiningServer, setJoiningServer] = createSignal<boolean>(false);
  const [joinResult, setJoinResult] = createSignal<{ ok: boolean; text: string } | null>(null);

  // Tab 3: Downloads & 1-Click Auto-Setup
  const [verifying, setVerifying] = createSignal<boolean>(false);
  const [verifyReport, setVerifyReport] = createSignal<{
    ok: boolean;
    steps: Array<{ label: string; ok: boolean; detail: string }>;
  } | null>(null);
  const [downloadLinkCopied, setDownloadLinkCopied] = createSignal<boolean>(false);
  const [selfHostOpen, setSelfHostOpen] = createSignal<boolean>(false);
  const [localRelayBusy, setLocalRelayBusy] = createSignal<boolean>(false);
  const [localRelayStatus, setLocalRelayStatus] = createSignal<LocalRelaySetupStatus | null>(null);

  createEffect(() => {
    if (!gettingStartedModalOpen()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeGettingStartedModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  const handleCreateServer = async (e?: Event) => {
    e?.preventDefault();
    const trimmed = serverNameInput().trim();
    if (!trimmed) {
      setCreateError('Please enter a name for your server (e.g. "Friday Night Gaming").');
      return;
    }
    setCreateError(null);
    setCreatingServer(true);
    setInviteCopied(false);
    try {
      const res = await createServerOneClick(trimmed);
      setCreatedResult({
        name: trimmed,
        serverId: res.serverId,
        inviteUri: res.inviteUri,
      });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create server.');
    } finally {
      setCreatingServer(false);
    }
  };

  const handleCopyCreatedInvite = async () => {
    const uri = createdResult()?.inviteUri;
    if (!uri) return;
    const ok = await copyToClipboard(uri);
    if (ok) {
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 2600);
    }
  };

  const handleJoinServer = async (e?: Event) => {
    e?.preventDefault();
    const raw = joinInviteInput().trim();
    if (!raw) {
      setJoinResult({
        ok: false,
        text: 'Paste a valid agora98://join?... invite code from your friend first.',
      });
      return;
    }
    setJoiningServer(true);
    setJoinResult(null);
    try {
      const res = await joinServerOneClick(raw);
      if (res.ok) {
        setJoinInviteInput('');
        setJoinResult({
          ok: true,
          text: `Joined "${res.serverName || 'Friend Server'}"! You are now connected and ready to chat.`,
        });
      } else {
        setJoinResult({
          ok: false,
          text: res.error || 'Invite code could not be parsed. Make sure you copied the entire link.',
        });
      }
    } catch (err) {
      setJoinResult({
        ok: false,
        text: err instanceof Error ? err.message : 'Unable to join server.',
      });
    } finally {
      setJoiningServer(false);
    }
  };

  const handlePasteFromClipboard = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          setJoinInviteInput(text.trim());
          setJoinResult(null);
        }
      } catch {
        setJoinResult({
          ok: false,
          text: 'Clipboard paste permission was blocked — press Ctrl+V / Cmd+V inside the box instead.',
        });
      }
    }
  };

  const handleRunAutoVerify = async () => {
    setVerifying(true);
    try {
      const result = await runOneClickAutoVerifyAndConfigure();
      setVerifyReport(result);
    } finally {
      setVerifying(false);
    }
  };

  const handleCopyDownloadLink = async () => {
    const ok = await copyToClipboard(GITHUB_LATEST_RELEASE_URL);
    if (ok) {
      setDownloadLinkCopied(true);
      window.setTimeout(() => setDownloadLinkCopied(false), 2600);
    }
  };

  const handleSetupLocalRelay = async () => {
    setLocalRelayBusy(true);
    try {
      const st = await setupLocalPrivateRelay();
      setLocalRelayStatus(st);
      if (st.running && st.localEndpoint) {
        await connectToRelayEndpoint(st.localEndpoint);
      }
    } finally {
      setLocalRelayBusy(false);
    }
  };

  return (
    <Show when={gettingStartedModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeGettingStartedModal();
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          style={{ width: 'min(740px, 96vw)' }}
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Getting Started and 1-Click Setup Wizard"
        >
          {/* Win98 Titlebar */}
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">GO</span>
              <span class="nt98-titlebar-title">
                GETTING STARTED // 1-CLICK SERVER SETUP &amp; DOWNLOADS (AGORA98 v{APP_VERSION})
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={closeGettingStartedModal}
              aria-label="Close Getting Started Wizard"
              data-tip-title="Close Quick Guide"
              data-tip="Close the Getting Started wizard and jump straight into your workspace."
            >
              ×
            </button>
          </div>

          <div class="nt98-modal-body" style={{ gap: '10px' }}>
            {/* Welcome Header */}
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <div style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)' }}>
                Signed in locally as{' '}
                <strong style={{ color: userProfile().avatarColor || 'var(--nt98-status-accent, #2bd968)' }}>
                  {userProfile().displayName} (@{userProfile().handle})
                </strong>
                . Pick how you want to start:
              </div>
              <span
                class="nt98-badge"
                style={{
                  'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                  color: 'var(--nt98-ui-muted, #8a8a8a)',
                }}
              >
                Zero-Plaintext E2EE • Free 24/7 Cloud Relay Ready
              </span>
            </div>

            {/* 3-Tab Navigation Strip */}
            <div
              style={{
                display: 'grid',
                'grid-template-columns': 'repeat(3, 1fr)',
                gap: '4px',
              }}
              role="tablist"
              aria-label="Getting Started Steps"
            >
              <button
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'create'}
                class={`win98-btn ${gettingStartedTab() === 'create' ? 'is-active' : ''}`}
                style={{
                  padding: '8px 10px',
                  'font-size': '12px',
                  'font-weight': gettingStartedTab() === 'create' ? '700' : '400',
                  color:
                    gettingStartedTab() === 'create'
                      ? 'var(--nt98-ui-text, #dedede)'
                      : 'var(--nt98-ui-muted, #8a8a8a)',
                  'border-bottom':
                    gettingStartedTab() === 'create'
                      ? '2px solid var(--nt98-status-accent, #2bd968)'
                      : '2px solid transparent',
                }}
                onClick={() => openGettingStartedModal('create')}
                data-tip-title="Create a Server"
                data-tip="Create your own private end-to-end encrypted server and get an invite link for friends in 1 click."
              >
                1. Create a Server
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'join'}
                class={`win98-btn ${gettingStartedTab() === 'join' ? 'is-active' : ''}`}
                style={{
                  padding: '8px 10px',
                  'font-size': '12px',
                  'font-weight': gettingStartedTab() === 'join' ? '700' : '400',
                  color:
                    gettingStartedTab() === 'join'
                      ? 'var(--nt98-ui-text, #dedede)'
                      : 'var(--nt98-ui-muted, #8a8a8a)',
                  'border-bottom':
                    gettingStartedTab() === 'join'
                      ? '2px solid var(--nt98-status-accent, #2bd968)'
                      : '2px solid transparent',
                }}
                onClick={() => openGettingStartedModal('join')}
                data-tip-title="Join a Friend's Server"
                data-tip="Paste an agora98:// invite link from a friend to join their encrypted server instantly."
              >
                2. Join a Friend&apos;s Server
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'setup'}
                class={`win98-btn ${gettingStartedTab() === 'setup' ? 'is-active' : ''}`}
                style={{
                  padding: '8px 10px',
                  'font-size': '12px',
                  'font-weight': gettingStartedTab() === 'setup' ? '700' : '400',
                  color:
                    gettingStartedTab() === 'setup'
                      ? 'var(--nt98-ui-text, #dedede)'
                      : 'var(--nt98-ui-muted, #8a8a8a)',
                  'border-bottom':
                    gettingStartedTab() === 'setup'
                      ? '2px solid var(--nt98-status-accent, #2bd968)'
                      : '2px solid transparent',
                }}
                onClick={() => openGettingStartedModal('setup')}
                data-tip-title="Downloads & 1-Click Auto-Setup"
                data-tip="Verify your connection, grab installers for friends, try the solo Demo Bot, or self-host a local relay."
              >
                3. Downloads &amp; 1-Click Auto-Setup
              </button>
            </div>

            {/* Active Tab Body */}
            <Switch>
              {/* TAB 1: CREATE A SERVER */}
              <Match when={gettingStartedTab() === 'create'}>
                <form
                  class="nt98-fieldset"
                  style={{
                    'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                    'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                    padding: '12px',
                  }}
                  onSubmit={(e) => void handleCreateServer(e)}
                >
                  <div
                    class="nt98-fieldset-title"
                    style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                  >
                    Create a Private Encrypted Server in 1 Click
                  </div>
                  <p style={{ margin: 0, 'font-size': '12px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    AGORA98 generates a fresh 256-bit encryption key on your device, creates a{' '}
                    <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>#general</code> text channel
                    and a <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>Voice Lounge</code>, and
                    connects automatically through the free 24/7 Cloud Relay.
                  </p>

                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                    <label
                      for="nt98-new-server-name"
                      style={{ 'font-size': '12px', 'font-weight': '700', color: 'var(--nt98-ui-text, #dedede)' }}
                    >
                      Server Name
                    </label>
                    <div class="nt98-net-input-row">
                      <input
                        id="nt98-new-server-name"
                        type="text"
                        class="nt98-text-input win98-inset"
                        style={{
                          color: 'var(--nt98-ui-text, #dedede)',
                          padding: '6px 8px',
                          'font-size': '13px',
                        }}
                        maxLength={36}
                        value={serverNameInput()}
                        onInput={(e) => {
                          setServerNameInput(e.currentTarget.value);
                          setCreateError(null);
                        }}
                        placeholder="Friday Night Gaming"
                        data-tip-title="Server Name"
                        data-tip="Enter a memorable name for your server (for example: Friday Night Gaming)."
                      />
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '7px 14px', 'font-weight': '700' }}
                        disabled={creatingServer()}
                        data-tip-title="1-Click Create & Setup Server"
                        data-tip="Generate a 256-bit room key, connect to the Cloud Relay, and create an invite link for friends."
                      >
                        {creatingServer()
                          ? '[Setting Up Server...]'
                          : '[1-Click Create & Setup Server]'}
                      </button>
                    </div>
                  </div>

                  <Show when={createError()}>
                    {(err) => (
                      <div class="nt98-rbac-verdict is-denied">
                        <strong>[ERROR]</strong> {err()}
                      </div>
                    )}
                  </Show>

                  <Show when={createdResult()}>
                    {(created) => (
                      <div
                        class="win98-inset"
                        style={{
                          padding: '10px 12px',
                          'background-color': 'var(--nt98-ui-bg, #060606)',
                          border: '1px solid var(--nt98-status-accent, #2bd968)',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            'flex-wrap': 'wrap',
                            gap: '6px',
                          }}
                        >
                          <strong style={{ color: 'var(--nt98-status-accent, #2bd968)', 'font-size': '13px' }}>
                            ✓ Server &quot;{created().name}&quot; is Live &amp; Ready!
                          </strong>
                          <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                            #general + Voice Lounge created
                          </span>
                        </div>

                        <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Send this encrypted invite code to your friends (the secret key stays strictly on
                          your devices):
                        </div>

                        <div class="nt98-invite-uri-box win98-inset">
                          <code
                            class="nt98-invite-uri-code"
                            style={{ color: 'var(--nt98-ui-text, #dedede)' }}
                          >
                            {created().inviteUri}
                          </code>
                        </div>

                        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ padding: '6px 12px', 'font-weight': '700' }}
                            onClick={() => void handleCopyCreatedInvite()}
                            data-tip-title="Copy Invite Code"
                            data-tip="Copy this agora98:// invite link to your clipboard so friends can join in 1 click."
                          >
                            {inviteCopied()
                              ? '[✓ Invite Code Copied!]'
                              : '[Copy Invite Code for Friends]'}
                          </button>

                          <button
                            type="button"
                            class="win98-btn"
                            style={{ padding: '6px 12px' }}
                            onClick={closeGettingStartedModal}
                            data-tip-title="Open Your Server"
                            data-tip="Close this wizard and enter your newly created server right now."
                          >
                            [Start Chatting -&gt;]
                          </button>
                        </div>
                      </div>
                    )}
                  </Show>
                </form>
              </Match>

              {/* TAB 2: JOIN A FRIEND'S SERVER */}
              <Match when={gettingStartedTab() === 'join'}>
                <form
                  class="nt98-fieldset"
                  style={{
                    'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                    'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                    padding: '12px',
                  }}
                  onSubmit={(e) => void handleJoinServer(e)}
                >
                  <div
                    class="nt98-fieldset-title"
                    style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                  >
                    Join a Friend&apos;s Encrypted Server
                  </div>
                  <p style={{ margin: 0, 'font-size': '12px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    Paste the <code style={{ color: 'var(--nt98-ui-text, #dedede)' }}>agora98://join?...</code>{' '}
                    invite code your friend shared with you. AGORA98 imports the 256-bit room key locally
                    and connects you right into their server.
                  </p>

                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                    <label
                      for="nt98-join-invite-input"
                      style={{ 'font-size': '12px', 'font-weight': '700', color: 'var(--nt98-ui-text, #dedede)' }}
                    >
                      Invite Code
                    </label>
                    <textarea
                      id="nt98-join-invite-input"
                      class="nt98-text-input win98-inset"
                      rows={3}
                      spellcheck={false}
                      style={{
                        width: '100%',
                        color: 'var(--nt98-ui-text, #dedede)',
                        padding: '6px 8px',
                        'font-size': '12px',
                        resize: 'vertical',
                      }}
                      value={joinInviteInput()}
                      onInput={(e) => {
                        setJoinInviteInput(e.currentTarget.value);
                        setJoinResult(null);
                      }}
                      placeholder="agora98://join?r=https%3A%2F%2Frelay.agora98.workers.dev&w=...&n=Friday+Night+Gaming#k=..."
                      data-tip-title="Friend Invite Code"
                      data-tip="Paste the full agora98://join?...#k=... link from your friend."
                    />

                    <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '7px 14px', 'font-weight': '700' }}
                        disabled={joiningServer()}
                        data-tip-title="1-Click Join Server"
                        data-tip="Verify the invite key and connect to your friend's encrypted server."
                      >
                        {joiningServer() ? '[Joining Server...]' : '[1-Click Join Server]'}
                      </button>

                      <button
                        type="button"
                        class="win98-btn"
                        onClick={() => void handlePasteFromClipboard()}
                        data-tip-title="Paste Invite from Clipboard"
                        data-tip="Read an agora98:// invite link directly from your system clipboard."
                      >
                        [Paste from Clipboard]
                      </button>
                    </div>
                  </div>

                  <Show when={joinResult()}>
                    {(res) => (
                      <div
                        class={`nt98-rbac-verdict ${res().ok ? 'is-ok' : 'is-denied'}`}
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'align-items': 'center',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                          padding: '8px 10px',
                        }}
                      >
                        <span>
                          <strong>{res().ok ? '✓ CONNECTED: ' : '[INVITE ERROR] '}</strong>
                          {res().text}
                        </span>
                        <Show when={res().ok}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            onClick={closeGettingStartedModal}
                            data-tip-title="Open Joined Server"
                            data-tip="Close this dialog and start chatting in the server you just joined."
                          >
                            [Go to Server -&gt;]
                          </button>
                        </Show>
                      </div>
                    )}
                  </Show>
                </form>
              </Match>

              {/* TAB 3: DOWNLOADS & 1-CLICK AUTO-SETUP */}
              <Match when={gettingStartedTab() === 'setup'}>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                  {/* Plain-English FAQ Callout */}
                  <div
                    class="win98-inset"
                    style={{
                      padding: '10px 12px',
                      'background-color': 'var(--nt98-ui-bg, #060606)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                      'font-size': '12px',
                      'line-height': '1.45',
                    }}
                  >
                    <div style={{ 'font-weight': '700', color: 'var(--nt98-ui-text, #dedede)', 'margin-bottom': '3px' }}>
                      Do my friends need to install a server?
                    </div>
                    <div style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      <strong style={{ color: 'var(--nt98-status-accent, #2bd968)' }}>NO</strong> — our free
                      24/7 Cloud Relay (<code>https://relay.agora98.workers.dev</code>) is already built in!
                      It only forwards encrypted ciphertext and stores zero messages. Your friends just
                      download AGORA98 and paste your invite link.
                    </div>
                  </div>

                  {/* 1-Click Auto Verify & Configure */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                      >
                        Automatic Health Check &amp; Configuration
                      </span>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={{ padding: '6px 12px', 'font-weight': '700' }}
                        disabled={verifying()}
                        onClick={() => void handleRunAutoVerify()}
                        data-tip-title="1-Click Verify & Auto-Configure Everything"
                        data-tip="Test the 24/7 Cloud Relay, verify local encryption keys, detect audio/camera devices, and configure optimal defaults."
                      >
                        {verifying()
                          ? '[Checking System & Relay...]'
                          : '[1-Click Verify & Auto-Configure Everything]'}
                      </button>
                    </div>

                    <Show when={verifyReport()}>
                      {(report) => (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px 10px',
                            'background-color': 'var(--nt98-ui-bg, #060606)',
                            display: 'flex',
                            'flex-direction': 'column',
                            gap: '5px',
                          }}
                        >
                          <For each={report().steps}>
                            {(step) => (
                              <div
                                style={{
                                  display: 'flex',
                                  'align-items': 'baseline',
                                  gap: '8px',
                                  'font-size': '11px',
                                }}
                              >
                                <span
                                  style={{
                                    'font-weight': '700',
                                    color: step.ok
                                      ? 'var(--nt98-status-accent, #2bd968)'
                                      : 'var(--nt98-accent-amber, #ffb000)',
                                    'flex-shrink': '0',
                                  }}
                                >
                                  {step.ok ? '✓' : '!'}
                                </span>
                                <strong style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                                  {step.label}:
                                </strong>
                                <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                                  {step.detail}
                                </span>
                              </div>
                            )}
                          </For>
                        </div>
                      )}
                    </Show>
                  </div>

                  {/* Direct OS Downloads + Share Link */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text, #dedede)', margin: 0 }}
                      >
                        Share AGORA98 v{APP_VERSION} Installers with Friends
                      </span>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        onClick={() => void handleCopyDownloadLink()}
                        data-tip-title="Copy Download Link for Friends"
                        data-tip="Copy the official GitHub Latest Release download page URL to share with friends."
                      >
                        {downloadLinkCopied()
                          ? '[✓ Download Link Copied!]'
                          : '[Copy Download Link for Friends]'}
                      </button>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        'grid-template-columns': 'repeat(auto-fit, minmax(128px, 1fr))',
                        gap: '6px',
                      }}
                    >
                      <For each={OS_DOWNLOAD_ITEMS}>
                        {(item) => (
                          <a
                            href={GITHUB_LATEST_RELEASE_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="win98-btn"
                            style={{
                              'flex-direction': 'column',
                              'align-items': 'flex-start',
                              padding: '7px 8px',
                              'text-decoration': 'none',
                              gap: '3px',
                              color: 'var(--nt98-ui-text, #dedede)',
                            }}
                            data-tip-title={`Download for ${item.os}`}
                            data-tip={`${item.tip} (${item.fileHint})`}
                          >
                            <strong>{item.os}</strong>
                            <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                              {item.ext}
                            </span>
                          </a>
                        )}
                      </For>
                    </div>
                  </div>

                  {/* Solo Test Demo Bot + Collapsible Advanced Local Relay */}
                  <div
                    style={{
                      display: 'flex',
                      'justify-content': 'space-between',
                      'align-items': 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      border: '1px solid var(--nt98-ui-bevel-hi, #383838)',
                    }}
                  >
                    <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      <strong style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                        Testing solo right now?
                      </strong>{' '}
                      Turn on the local Demo Bot to see live keystroke preview &amp; receipts in action.
                    </div>
                    <button
                      type="button"
                      class={`win98-btn ${userPrefs().demoBotEnabled ? 'win98-btn-green is-active' : ''}`}
                      onClick={() => toggleInteractiveDemoBot()}
                      data-tip-title="Interactive Demo Bot"
                      data-tip="Toggle a local simulated peer that types live previews so you can test AGORA98 solo. Off by default."
                    >
                      {userPrefs().demoBotEnabled
                        ? '[Try Interactive Demo Bot (Solo Test): ON]'
                        : '[Try Interactive Demo Bot (Solo Test): OFF]'}
                    </button>
                  </div>

                  {/* Collapsible Advanced: Self-Host Private Relay */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      padding: '6px 10px',
                    }}
                  >
                    <button
                      type="button"
                      class="win98-btn"
                      style={{ width: '100%', 'justify-content': 'space-between', padding: '5px 8px' }}
                      onClick={() => setSelfHostOpen((v) => !v)}
                      data-tip-title="Advanced: Self-Host a Private Relay"
                      data-tip="Optional for power users or LAN parties who want to run their own local blind relay instead of the free Cloud Relay."
                    >
                      <span>Advanced: Self-Host a Private Relay in 1 Click</span>
                      <span>{selfHostOpen() ? '▲ Hide' : '▼ Expand'}</span>
                    </button>

                    <Show when={selfHostOpen()}>
                      <div
                        style={{
                          'margin-top': '8px',
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: '8px',
                        }}
                      >
                        <div style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                          Most users should stay on the built-in 24/7 Cloud Relay. If you want an offline
                          LAN-only relay on this machine (<code>127.0.0.1:4198</code>), click below:
                        </div>

                        <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                          <button
                            type="button"
                            class="win98-btn"
                            disabled={localRelayBusy()}
                            onClick={() => void handleSetupLocalRelay()}
                            data-tip-title="1-Click Setup Private Local Relay"
                            data-tip="Launch or probe a local blind relay on http://127.0.0.1:4198 and connect to it."
                          >
                            {localRelayBusy()
                              ? '[Starting Local Relay...]'
                              : '[1-Click Setup Private Local Relay]'}
                          </button>

                          <button
                            type="button"
                            class="win98-btn"
                            onClick={() => {
                              closeGettingStartedModal();
                              openSettingsModal('network');
                            }}
                            data-tip-title="Open Network Settings"
                            data-tip="Configure custom relay URLs and WebRTC peer settings in Settings -> Servers & Network."
                          >
                            [Open Servers &amp; Network Settings]
                          </button>
                        </div>

                        <Show when={localRelayStatus()}>
                          {(st) => (
                            <div
                              class={`nt98-rbac-verdict ${st().running ? 'is-ok' : ''}`}
                              style={{ 'font-size': '11px' }}
                            >
                              <strong>
                                {st().running
                                  ? `✓ LOCAL RELAY RUNNING (${st().localEndpoint})`
                                  : `LOCAL RELAY (${st().localEndpoint})`}
                              </strong>{' '}
                              — {st().detail}
                            </div>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </div>
                </div>
              </Match>
            </Switch>

            {/* Footer */}
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'padding-top': '2px',
              }}
            >
              <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                You can reopen this guide anytime from <strong>[? Quick Guide]</strong> in the title bar.
              </span>
              <button
                type="button"
                class="win98-btn"
                onClick={closeGettingStartedModal}
                data-tip-title="Close Getting Started"
                data-tip="Dismiss this window and return to AGORA98."
              >
                [Done / Close]
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
};
