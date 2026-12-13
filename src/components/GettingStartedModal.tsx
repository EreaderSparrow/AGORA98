import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  batch,
  createEffect,
  createSignal,
  onCleanup,
} from 'solid-js';
import {
  CLOUD_DEFAULT_RELAY_URL,
  DEFAULT_RELAY_URL,
} from '../bridge/liveRelayClient';
import { ipcOneClickSetupLocalRelay } from '../bridge/tauriIpc';
import {
  closeGettingStartedModal,
  createServerOneClick,
  gettingStartedModalOpen,
  gettingStartedTab,
  hasCompletedProfileSetup,
  isMobileViewport,
  joinServerOneClick,
  openGettingStartedModal,
  openSettingsModal,
  profileSetupModalOpen,
  runOneClickAutoVerifyAndConfigure,
  socialRelaySlotStatus,
  toggleInteractiveDemoBot,
  userPrefs,
  userProfile,
} from '../state/consoleStore';
import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
} from '../types/nt98';
import { Nt98Icon } from './Nt98Icons';

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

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

const DESKTOP_ONLY_DOWNLOAD_ITEMS = OS_DOWNLOAD_ITEMS.filter((item) => item.os !== 'Android');

const GETTING_STARTED_TAB_IDS = ['create', 'join', 'setup'] as const;

export const GettingStartedModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;

  // Tab 1: Create a Server (Host-Your-Own Community Server Relay)
  type ServerHostMode = 'local_relayd' | 'custom_worker_vps' | 'shared_custom';
  const [serverNameInput, setServerNameInput] = createSignal<string>('Friday Night Gaming');
  const [hostMode, setHostMode] = createSignal<ServerHostMode>(
    isMobileViewport() ? 'custom_worker_vps' : 'local_relayd',
  );
  const [serverRelayInput, setServerRelayInput] = createSignal<string>(
    isMobileViewport() ? '' : DEFAULT_RELAY_URL,
  );
  const [startingLocalRelay, setStartingLocalRelay] = createSignal<boolean>(false);
  const [localRelayStatusNote, setLocalRelayStatusNote] = createSignal<string | null>(null);
  const [creatingServer, setCreatingServer] = createSignal<boolean>(false);
  const [createdResult, setCreatedResult] = createSignal<{
    name: string;
    serverId: string;
    inviteUri: string;
    relayUrl: string;
  } | null>(null);
  const [createError, setCreateError] = createSignal<string | null>(null);
  const [inviteCopied, setInviteCopied] = createSignal<boolean>(false);
  const [revealInviteKey, setRevealInviteKey] = createSignal<boolean>(false);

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
  const [desktopDownloadsOpen, setDesktopDownloadsOpen] = createSignal<boolean>(false);

  createEffect(() => {
    if (!gettingStartedModalOpen()) return;
    setRevealInviteKey(false);
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!gettingStartedModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred = isMobileViewport()
        ? (candidates.find((el) => el.getAttribute('role') === 'tab') ??
          candidates.find((el) => !el.classList.contains('nt98-caption-btn')) ??
          candidates[0])
        : (candidates.find((el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ??
          candidates.find((el) => el.getAttribute('role') === 'tab') ??
          candidates[0]);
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
        closeGettingStartedModal();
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

  const handleSpinUpLocalRelay = async () => {
    setStartingLocalRelay(true);
    setCreateError(null);
    try {
      const st = await ipcOneClickSetupLocalRelay();
      const preferredEndpoint = st.lanEndpoint || st.localEndpoint || DEFAULT_RELAY_URL;
      setServerRelayInput(preferredEndpoint);
      setLocalRelayStatusNote(
        st.running
          ? `nt98-relayd active (${preferredEndpoint}${st.lanEndpoint ? `, local ${st.localEndpoint}` : ''})`
          : st.detail,
      );
    } catch (err) {
      setLocalRelayStatusNote(
        err instanceof Error ? err.message : 'Could not auto-start local nt98-relayd.',
      );
    } finally {
      setStartingLocalRelay(false);
    }
  };

  const selectHostMode = (mode: ServerHostMode) => {
    setHostMode(mode);
    setCreateError(null);
    if (mode === 'local_relayd') {
      if (!serverRelayInput().trim() || serverRelayInput().trim() === CLOUD_DEFAULT_RELAY_URL) {
        setServerRelayInput(DEFAULT_RELAY_URL);
      }
    } else if (mode === 'custom_worker_vps') {
      if (
        serverRelayInput().trim() === DEFAULT_RELAY_URL ||
        serverRelayInput().trim() === CLOUD_DEFAULT_RELAY_URL
      ) {
        setServerRelayInput('');
      }
    } else if (mode === 'shared_custom' && !serverRelayInput().trim()) {
      setServerRelayInput(CLOUD_DEFAULT_RELAY_URL);
    }
  };

  const handleCreateServer = async (e?: Event) => {
    e?.preventDefault();
    const trimmed = serverNameInput().trim();
    if (!trimmed) {
      setCreateError('Please enter a name for your server (e.g. "Friday Night Gaming").');
      return;
    }
    const rawRelay = serverRelayInput().trim().replace(/\/+$/, '');
    if (!rawRelay) {
      setCreateError(
        'Enter your Hosted Server Relay URL (e.g. http://192.168.1.50:4198 from nt98-relayd, or https://your-relay.workers.dev).',
      );
      return;
    }
    let parsedRelay: URL;
    try {
      parsedRelay = new URL(rawRelay);
    } catch {
      setCreateError('Hosted Server Relay URL must be a valid http:// or https:// URL.');
      return;
    }
    if (parsedRelay.protocol !== 'http:' && parsedRelay.protocol !== 'https:') {
      setCreateError('Hosted Server Relay URL must start with http:// or https://.');
      return;
    }
    setCreateError(null);
    setCreatingServer(true);
    setInviteCopied(false);
    setRevealInviteKey(false);
    try {
      const res = await createServerOneClick(trimmed, rawRelay);
      setCreatedResult({
        name: trimmed,
        serverId: res.serverId,
        inviteUri: res.inviteUri,
        relayUrl: res.relayUrl,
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
          text: isMobileViewport()
            ? 'Clipboard read permission was blocked — long-press inside the box and tap Paste instead.'
            : 'Clipboard paste permission was blocked — press Ctrl+V / Cmd+V inside the box instead.',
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

  const tabButtonStyle = (active: boolean) => ({
    padding: isMobileViewport() ? '6px 4px' : '0.5rem 0.65rem',
    'min-height': isMobileViewport() ? '48px' : undefined,
    'font-size': isMobileViewport() ? '12px' : '0.78rem',
    'line-height': '1.2',
    'white-space': isMobileViewport() ? ('normal' as const) : undefined,
    'text-align': 'center' as const,
    'font-weight': active ? '700' : '400',
    color: active ? 'var(--nt98-ui-text)' : 'var(--nt98-ui-muted)',
    'border-bottom': active ? '2px solid var(--nt98-status-accent)' : '2px solid transparent',
  });

  const handleTabListKeyDown = (e: KeyboardEvent) => {
    const currentIdx = GETTING_STARTED_TAB_IDS.indexOf(gettingStartedTab());
    const len = GETTING_STARTED_TAB_IDS.length;
    let nextIdx = -1;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = ((currentIdx >= 0 ? currentIdx : 0) - 1 + len) % len;
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = ((currentIdx >= 0 ? currentIdx : 0) + 1) % len;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = len - 1;
    } else {
      return;
    }
    e.preventDefault();
    const nextTab = GETTING_STARTED_TAB_IDS[nextIdx];
    openGettingStartedModal(nextTab);
    const container = e.currentTarget as HTMLElement | null;
    const buttons = container?.querySelectorAll<HTMLElement>('[role="tab"]');
    buttons?.[nextIdx]?.focus();
  };

  return (
    <Show when={gettingStartedModalOpen()}>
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
          if (e.target === e.currentTarget) closeGettingStartedModal();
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
                    typeof CSS !== 'undefined' &&
                    typeof CSS.supports === 'function' &&
                    CSS.supports('height', '100dvh')
                      ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                      : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(740px * var(--nt98-ui-scale, 1)))',
                  'max-height':
                    typeof CSS !== 'undefined' &&
                    typeof CSS.supports === 'function' &&
                    CSS.supports('height', '100dvh')
                      ? 'calc(100dvh - max(1.75rem, 28px) - 26px)'
                      : 'calc(100vh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Getting Started and 1-Click Setup Wizard"
        >
          {/* Win98 Titlebar */}
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? { 'min-height': '48px', height: 'auto', padding: '4px 6px 4px 10px' }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon" aria-hidden="true">
                GO
              </span>
              <span class="nt98-titlebar-title">
                GETTING STARTED // 1-CLICK SERVER SETUP (AGORA98 v{APP_VERSION})
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: '48px',
                      'min-width': '48px',
                      height: '48px',
                      'min-height': '48px',
                      'font-size': '18px',
                    }
                  : undefined
              }
              onClick={closeGettingStartedModal}
              aria-label="Close Getting Started Wizard"
              data-tip-title="Close Quick Guide"
              data-tip="Close the Getting Started wizard and jump straight into your workspace."
            >
              <Nt98Icon name="x" />
            </button>
          </div>

          {/* Fixed Top Welcome Header + 3-Tab Strip */}
          <div
            style={{
              display: 'flex',
              'flex-direction': 'column',
              gap: '8px',
              padding: isMobileViewport() ? '10px 10px 6px 10px' : '10px 12px 6px 12px',
              'flex-shrink': '0',
              'border-bottom': '1px solid var(--nt98-ui-bevel-mid)',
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
              <div
                style={{
                  'font-size': isMobileViewport() ? '12px' : '0.78rem',
                  color: 'var(--nt98-ui-text)',
                }}
              >
                Signed in locally as{' '}
                <strong style={{ color: userProfile().avatarColor || 'var(--nt98-status-accent)' }}>
                  {userProfile().displayName} (@{userProfile().handle})
                </strong>
                . Pick how you want to start:
              </div>
              <span
                class="nt98-badge"
                style={{
                  'border-color': 'var(--nt98-ui-bevel-hi)',
                  color: 'var(--nt98-ui-muted)',
                }}
              >
                Zero-Plaintext E2EE • Free 24/7 Cloud Relay Ready
              </span>
            </div>

            {/* 3-Tab Navigation Strip */}
            <div
              style={{
                display: 'grid',
                'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
                gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : '4px',
              }}
              role="tablist"
              aria-label="Getting Started Steps"
              onKeyDown={handleTabListKeyDown}
            >
              <button
                id="nt98-gs-tab-create"
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'create'}
                aria-controls="nt98-gs-tabpanel"
                class={`win98-btn ${gettingStartedTab() === 'create' ? 'is-active' : ''}`}
                style={tabButtonStyle(gettingStartedTab() === 'create')}
                onClick={() => openGettingStartedModal('create')}
                data-tip-title="Create a Server"
                data-tip="Create your own private end-to-end encrypted server and get an invite link for friends in 1 click."
              >
                {isMobileViewport() ? '1. Create Server' : '1. Create a Server'}
              </button>

              <button
                id="nt98-gs-tab-join"
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'join'}
                aria-controls="nt98-gs-tabpanel"
                class={`win98-btn ${gettingStartedTab() === 'join' ? 'is-active' : ''}`}
                style={tabButtonStyle(gettingStartedTab() === 'join')}
                onClick={() => openGettingStartedModal('join')}
                data-tip-title="Join a Friend's Server"
                data-tip="Paste an agora98:// invite link from a friend to join their encrypted server instantly."
              >
                {isMobileViewport() ? '2. Join Friend' : "2. Join a Friend's Server"}
              </button>

              <button
                id="nt98-gs-tab-setup"
                type="button"
                role="tab"
                aria-selected={gettingStartedTab() === 'setup'}
                aria-controls="nt98-gs-tabpanel"
                class={`win98-btn ${gettingStartedTab() === 'setup' ? 'is-active' : ''}`}
                style={tabButtonStyle(gettingStartedTab() === 'setup')}
                onClick={() => openGettingStartedModal('setup')}
                data-tip-title="Downloads & 1-Click Auto-Setup"
                data-tip="Verify your connection, grab installers for friends, try the solo Demo Bot, or self-host a local relay."
              >
                {isMobileViewport() ? '3. Auto-Setup' : '3. Downloads & 1-Click Auto-Setup'}
              </button>
            </div>
          </div>

          {/* Scrollable Active Tab Body */}
          <div
            id="nt98-gs-tabpanel"
            role="tabpanel"
            aria-labelledby={`nt98-gs-tab-${gettingStartedTab()}`}
            class="nt98-modal-body"
            style={{
              gap: '10px',
              padding: isMobileViewport() ? '10px' : '12px',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              'min-height': '0',
              flex: '1 1 auto',
            }}
          >
            <Switch>
              {/* TAB 1: CREATE A SERVER */}
              <Match when={gettingStartedTab() === 'create'}>
                <form
                  class="nt98-fieldset"
                  style={{
                    'background-color': 'var(--nt98-ui-panel)',
                    'border-color': 'var(--nt98-ui-bevel-hi)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                    padding: isMobileViewport() ? '10px' : '12px',
                  }}
                  onSubmit={(e) => void handleCreateServer(e)}
                >
                    <div
                      class="nt98-fieldset-title"
                      style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                    >
                      Create &amp; Host a Private Encrypted Server
                    </div>
                    <p
                      style={{
                        margin: 0,
                        'font-size': isMobileViewport() ? '12px' : '0.76rem',
                        color: 'var(--nt98-ui-muted)',
                        'line-height': '1.45',
                      }}
                    >
                      AGORA98 splits networking cleanly into two zero-knowledge layers:{' '}
                      <strong style={{ color: 'var(--nt98-ui-text)' }}>Social &amp; Friends Relay</strong>{' '}
                      (<code>relay.agora98.workers.dev</code> —{' '}
                      <span
                        style={{
                          color:
                            socialRelaySlotStatus().mode === 'LIVE'
                              ? 'var(--nt98-status-accent)'
                              : 'var(--nt98-status-warn)',
                        }}
                      >
                        {socialRelaySlotStatus().mode === 'LIVE' ? 'LIVE' : 'STANDBY'}
                      </span>
                      , handles @handle friends, DMs &amp; TURN) and your{' '}
                      <strong style={{ color: 'var(--nt98-ui-text)' }}>Hosted Server Relay</strong>{' '}
                      (embedded as <code>r=</code> in your invite link so joining friends connect directly
                      to your server&apos;s relay).
                    </p>

                    {/* Server Relay Hosting Mode Selector */}
                    <div
                      class="win98-inset"
                      style={{
                        padding: '8px 10px',
                        'background-color': 'var(--nt98-ui-bg)',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          'font-size': isMobileViewport() ? '12px' : '0.76rem',
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text)',
                        }}
                      >
                        Hosted Server Relay (Zero-Knowledge Blind Router)
                      </div>

                      <div
                        style={{
                          display: 'grid',
                          'grid-template-columns': isMobileViewport()
                            ? '1fr'
                            : 'repeat(3, minmax(0, 1fr))',
                          gap: isMobileViewport() ? '8px' : '6px',
                        }}
                      >
                        <Show when={!isMobileViewport()}>
                          <button
                            type="button"
                            class={`win98-btn ${hostMode() === 'local_relayd' ? 'win98-btn-green is-active' : ''}`}
                            style={{
                              padding: '0.4rem 0.5rem',
                              'font-size': '0.74rem',
                              'white-space': 'normal',
                              'text-align': 'left',
                            }}
                            onClick={() => selectHostMode('local_relayd')}
                            data-tip-title="Host on This PC / LAN (nt98-relayd)"
                            data-tip="Run the lightweight zero-disk nt98-relayd binary on this PC (:4198) for LAN or port-forwarded friends."
                          >
                            Host on This PC / LAN (nt98-relayd)
                          </button>
                        </Show>
                        <button
                          type="button"
                          class={`win98-btn ${hostMode() === 'custom_worker_vps' ? 'win98-btn-green is-active' : ''}`}
                          style={
                            isMobileViewport()
                              ? {
                                  'min-height': '48px',
                                  width: '100%',
                                  padding: '8px 10px',
                                  'font-size': '13px',
                                  'white-space': 'normal',
                                  'text-align': 'left',
                                }
                              : {
                                  padding: '0.4rem 0.5rem',
                                  'font-size': '0.74rem',
                                  'white-space': 'normal',
                                  'text-align': 'left',
                                }
                          }
                          onClick={() => selectHostMode('custom_worker_vps')}
                          data-tip-title="My VPS or Own Cloudflare Worker"
                          data-tip="Point this server to your own nt98-relayd VPS/PC or your own free Cloudflare Worker (deploy/cloudflare-worker)."
                        >
                          {isMobileViewport()
                            ? 'My PC LAN / VPS / Own Cloudflare Worker'
                            : 'My VPS / Own Cloudflare Worker'}
                        </button>
                        <button
                          type="button"
                          class={`win98-btn ${hostMode() === 'shared_custom' ? 'win98-btn-amber is-active' : ''}`}
                          style={
                            isMobileViewport()
                              ? {
                                  'min-height': '48px',
                                  width: '100%',
                                  padding: '8px 10px',
                                  'font-size': '13px',
                                  'white-space': 'normal',
                                  'text-align': 'left',
                                }
                              : {
                                  padding: '0.4rem 0.5rem',
                                  'font-size': '0.74rem',
                                  'white-space': 'normal',
                                  'text-align': 'left',
                                }
                          }
                          onClick={() => selectHostMode('shared_custom')}
                          data-tip-title="Custom or Shared Relay Endpoint"
                          data-tip="Explicitly choose a custom community relay or the shared social Worker endpoint."
                        >
                          Custom / Shared Endpoint
                        </button>
                      </div>

                      <Show when={!isMobileViewport() && hostMode() === 'local_relayd'}>
                        <div
                          style={{
                            display: 'flex',
                            'align-items': 'center',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                          }}
                        >
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={{ padding: '0.35rem 0.7rem', 'font-size': '0.75rem', 'font-weight': '700' }}
                            disabled={startingLocalRelay()}
                            onClick={() => void handleSpinUpLocalRelay()}
                            data-tip-title="1-Click Start Local nt98-relayd"
                            data-tip="Launch nt98-relayd on 0.0.0.0:4198 and auto-detect your LAN IPv4 address for friends on your network."
                          >
                            {startingLocalRelay()
                              ? 'Starting nt98-relayd...'
                              : '1-Click Start Local nt98-relayd (:4198)'}
                          </button>
                          <span style={{ 'font-size': '0.72rem', color: 'var(--nt98-ui-muted)' }}>
                            {localRelayStatusNote() ||
                              'Binds 0.0.0.0:4198 (0 B disk storage) and fills your LAN IP automatically.'}
                          </span>
                        </div>
                      </Show>

                      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                        <label
                          for="nt98-new-server-relay"
                          style={{
                            'font-size': isMobileViewport() ? '12px' : '0.74rem',
                            'font-weight': '700',
                            color: 'var(--nt98-ui-text)',
                          }}
                        >
                          Hosted Server Relay URL (embedded as <code>r=</code> in invite link)
                        </label>
                        <input
                          id="nt98-new-server-relay"
                          type="text"
                          spellcheck={false}
                          class="nt98-text-input win98-inset"
                          style={{
                            color: 'var(--nt98-ui-text)',
                            padding: isMobileViewport() ? '10px' : '0.38rem 0.55rem',
                            'font-size': isMobileViewport() ? '16px' : '0.8rem',
                            'min-height': isMobileViewport() ? '48px' : undefined,
                            width: '100%',
                            'min-width': '0',
                          }}
                          value={serverRelayInput()}
                          onInput={(e) => {
                            setServerRelayInput(e.currentTarget.value);
                            setCreateError(null);
                          }}
                          placeholder={
                            hostMode() === 'local_relayd'
                              ? 'http://192.168.1.50:4198'
                              : 'https://my-server-relay.yourname.workers.dev'
                          }
                          data-tip-title="Hosted Server Relay URL"
                          data-tip="Your self-hosted nt98-relayd address (LAN IP or VPS) or your own free Cloudflare Worker URL."
                        />
                        <Show when={serverRelayInput().trim().replace(/\/+$/, '') === CLOUD_DEFAULT_RELAY_URL}>
                          <div style={{ 'font-size': isMobileViewport() ? '11px' : '0.71rem', color: 'var(--nt98-status-warn)' }}>
                            Note: Using the shared Social Relay for a community server shares its free daily request quota. Prefer your own <code>nt98-relayd</code> or free Cloudflare Worker for dedicated server traffic.
                          </div>
                        </Show>
                      </div>
                    </div>

                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                      <label
                        for="nt98-new-server-name"
                        style={{
                          'font-size': isMobileViewport() ? '12px' : '0.78rem',
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text)',
                        }}
                      >
                        Server Name
                      </label>
                      <div
                        class="nt98-net-input-row"
                        style={
                          isMobileViewport()
                            ? { 'flex-direction': 'column', 'align-items': 'stretch', gap: '8px' }
                            : undefined
                        }
                      >
                        <input
                          id="nt98-new-server-name"
                          type="text"
                          class="nt98-text-input win98-inset"
                          style={{
                            color: 'var(--nt98-ui-text)',
                            padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                            'font-size': isMobileViewport() ? '16px' : '0.82rem',
                            'min-height': isMobileViewport() ? '48px' : undefined,
                            width: isMobileViewport() ? '100%' : undefined,
                            'min-width': isMobileViewport() ? '0' : undefined,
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
                          style={
                            isMobileViewport()
                              ? {
                                  padding: '10px 14px',
                                  'min-height': '48px',
                                  width: '100%',
                                  'font-weight': '700',
                                  'font-size': '14px',
                                  'white-space': 'normal',
                                }
                              : {
                                  padding: '0.45rem 0.9rem',
                                  'font-weight': '700',
                                  'font-size': '0.78rem',
                                }
                          }
                          disabled={creatingServer()}
                          data-tip-title="1-Click Create & Host Server"
                          data-tip="Generate a 256-bit room key, bind this server to your Hosted Server Relay, and create an invite link."
                        >
                          {creatingServer()
                            ? 'Setting Up Server...'
                            : '1-Click Create & Setup Server'}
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
                          'background-color': 'var(--nt98-ui-bg)',
                          border: '1px solid var(--nt98-status-accent)',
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
                          <strong
                            style={{
                              color: 'var(--nt98-status-accent)',
                              'font-size': isMobileViewport() ? '13px' : '0.82rem',
                            }}
                          >
                            ✓ Server &quot;{created().name}&quot; is Live &amp; Ready!
                          </strong>
                          <span
                            style={{
                              'font-size': isMobileViewport() ? '11px' : '0.72rem',
                              color: 'var(--nt98-ui-muted)',
                            }}
                          >
                            Hosted Relay: <code>{created().relayUrl}</code>
                          </span>
                        </div>

                        <div
                          style={{
                            'font-size': isMobileViewport() ? '11px' : '0.74rem',
                            color: 'var(--nt98-ui-muted)',
                          }}
                        >
                          Send this encrypted invite code to your friends (embeds{' '}
                          <code>r={created().relayUrl}</code> so their client connects directly to your
                          server&apos;s relay while keeping Social &amp; Friends DMs separate):
                        </div>

                        <div class="nt98-invite-uri-box win98-inset">
                          <code
                            class="nt98-invite-uri-code"
                            style={{ color: 'var(--nt98-ui-text)' }}
                          >
                            {(() => {
                              const uri = created().inviteUri;
                              if (revealInviteKey()) return uri;
                              const idx = uri.indexOf('#k=');
                              if (idx === -1) return uri;
                              const prefix = uri.slice(0, idx + 3);
                              const keyPart = uri.slice(idx + 3);
                              if (keyPart.length <= 10) return `${prefix}••••••••`;
                              return `${prefix}${keyPart.slice(0, 6)}•••••••••••••••••••••••••••••••${keyPart.slice(-4)}`;
                            })()}
                          </code>
                        </div>

                        <div
                          style={{
                            display: 'flex',
                            'flex-direction': isMobileViewport() ? 'column' : 'row',
                            gap: '8px',
                            'flex-wrap': 'wrap',
                          }}
                        >
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={
                              isMobileViewport()
                                ? {
                                    padding: '10px 12px',
                                    'min-height': '48px',
                                    width: '100%',
                                    'font-weight': '700',
                                    'font-size': '14px',
                                  }
                                : {
                                    padding: '0.4rem 0.75rem',
                                    'font-weight': '700',
                                    'font-size': '0.78rem',
                                  }
                            }
                            onClick={() => void handleCopyCreatedInvite()}
                            data-tip-title="Copy Invite Code"
                            data-tip="Copy this agora98:// invite link to your clipboard so friends can join in 1 click."
                          >
                            {inviteCopied()
                              ? '✓ Invite Code Copied!'
                              : 'Copy Invite Code for Friends'}
                          </button>

                          <button
                            type="button"
                            class="win98-btn"
                            aria-pressed={revealInviteKey()}
                            style={
                              isMobileViewport()
                                ? {
                                    padding: '10px 12px',
                                    'min-height': '48px',
                                    width: '100%',
                                    'font-size': '13px',
                                  }
                                : { padding: '0.4rem 0.75rem', 'font-size': '0.78rem' }
                            }
                            onClick={() => setRevealInviteKey((v) => !v)}
                            data-tip-title="Show or Mask Secret Key"
                            data-tip="Reveal or mask the 256-bit #k= encryption key on screen (Copy Invite Code always copies the full link)."
                          >
                            {revealInviteKey() ? 'Hide Key' : 'Show Key'}
                          </button>

                          <button
                            type="button"
                            class="win98-btn"
                            style={
                              isMobileViewport()
                                ? {
                                    padding: '10px 12px',
                                    'min-height': '48px',
                                    width: '100%',
                                    'font-size': '13px',
                                  }
                                : { padding: '0.4rem 0.75rem', 'font-size': '0.78rem' }
                            }
                            onClick={closeGettingStartedModal}
                            data-tip-title="Open Your Server"
                            data-tip="Close this wizard and enter your newly created server right now."
                          >
                            Start Chatting →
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
                    'background-color': 'var(--nt98-ui-panel)',
                    'border-color': 'var(--nt98-ui-bevel-hi)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '10px',
                    padding: isMobileViewport() ? '10px' : '12px',
                  }}
                  onSubmit={(e) => void handleJoinServer(e)}
                >
                  <div
                    class="nt98-fieldset-title"
                    style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                  >
                    Join a Friend&apos;s Encrypted Server
                  </div>
                  <p
                    style={{
                      margin: 0,
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      color: 'var(--nt98-ui-muted)',
                    }}
                  >
                    Paste the <code style={{ color: 'var(--nt98-ui-text)' }}>agora98://join?...</code>{' '}
                    invite code your friend shared with you. AGORA98 imports the 256-bit room key locally
                    and connects you right into their server.
                  </p>

                  <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
                    <label
                      for="nt98-join-invite-input"
                      style={{
                        'font-size': isMobileViewport() ? '12px' : '0.78rem',
                        'font-weight': '700',
                        color: 'var(--nt98-ui-text)',
                      }}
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
                        'min-width': '0',
                        color: 'var(--nt98-ui-text)',
                        padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                        'font-size': isMobileViewport() ? '16px' : '0.78rem',
                        'min-height': isMobileViewport() ? '84px' : undefined,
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

                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <button
                        type="submit"
                        class="win98-btn win98-btn-green"
                        style={
                          isMobileViewport()
                            ? {
                                padding: '10px 14px',
                                'min-height': '48px',
                                width: '100%',
                                'font-weight': '700',
                                'font-size': '14px',
                              }
                            : {
                                padding: '0.45rem 0.9rem',
                                'font-weight': '700',
                                'font-size': '0.78rem',
                              }
                        }
                        disabled={joiningServer()}
                        data-tip-title="1-Click Join Server"
                        data-tip="Verify the invite key and connect to your friend's encrypted server."
                      >
                        {joiningServer() ? 'Joining Server...' : '1-Click Join Server'}
                      </button>

                      <button
                        type="button"
                        class="win98-btn"
                        style={
                          isMobileViewport()
                            ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                            : { padding: '0.4rem 0.75rem', 'font-size': '0.78rem' }
                        }
                        onClick={() => void handlePasteFromClipboard()}
                        data-tip-title="Paste Invite from Clipboard"
                        data-tip="Read an agora98:// invite link directly from your system clipboard."
                      >
                        Paste from Clipboard
                      </button>
                    </div>
                  </div>

                  <Show when={joinResult()}>
                    {(res) => (
                      <div
                        class={`nt98-rbac-verdict ${res().ok ? 'is-ok' : 'is-denied'}`}
                        style={{
                          display: 'flex',
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          'justify-content': 'space-between',
                          'align-items': isMobileViewport() ? 'stretch' : 'center',
                          gap: '8px',
                          'flex-wrap': 'wrap',
                          padding: '8px 10px',
                        }}
                      >
                        <span>
                          <strong>{res().ok ? '✓ CONNECTED: ' : 'INVITE ERROR: '}</strong>
                          {res().text}
                        </span>
                        <Show when={res().ok}>
                          <button
                            type="button"
                            class="win98-btn win98-btn-green"
                            style={
                              isMobileViewport()
                                ? { 'min-height': '48px', width: '100%', 'font-weight': '700' }
                                : { padding: '0.35rem 0.75rem', 'font-weight': '700' }
                            }
                            onClick={closeGettingStartedModal}
                            data-tip-title="Open Joined Server"
                            data-tip="Close this dialog and start chatting in the server you just joined."
                          >
                            Go to Server →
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
                  {/* Plain-English FAQ / Android Native Guidance Callout */}
                  <div
                    class="win98-inset"
                    style={{
                      padding: '10px 12px',
                      'background-color': 'var(--nt98-ui-bg)',
                      border: '1px solid var(--nt98-ui-bevel-hi)',
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      'line-height': '1.45',
                    }}
                  >
                    <Show
                      when={isMobileViewport()}
                      fallback={
                        <>
                          <div
                            style={{
                              'font-weight': '700',
                              color: 'var(--nt98-ui-text)',
                              'margin-bottom': '3px',
                            }}
                          >
                            How do Social Friends vs. Hosted Community Servers work?
                          </div>
                          <div style={{ color: 'var(--nt98-ui-muted)' }}>
                            <strong style={{ color: 'var(--nt98-status-accent)' }}>Social &amp; Friends Relay</strong>{' '}
                            (<code>https://relay.agora98.workers.dev</code>) is built in for @handle friend
                            requests, 1-on-1 DMs, and STUN/TURN signaling.{' '}
                            <strong style={{ color: 'var(--nt98-ui-text)' }}>Community Servers</strong> run on the
                            server owner&apos;s own <code>nt98-relayd</code> or free Cloudflare Worker, embedded
                            in the <code>agora98://join?r=...</code> invite link so joining friends connect in 1 click!
                          </div>
                        </>
                      }
                    >
                      <div
                        style={{
                          'font-weight': '700',
                          color: 'var(--nt98-status-accent)',
                          'margin-bottom': '3px',
                        }}
                      >
                        ✓ AGORA98 v{APP_VERSION} for Android Active — Multi-Relay Pool Ready
                      </div>
                      <div style={{ color: 'var(--nt98-ui-muted)', 'word-break': 'break-word' }}>
                        Your Android device stays connected to the Social &amp; Friends Relay (
                        <code>relay.agora98.workers.dev</code>) for @handle DMs and Cloudflare TURN calls,
                        while simultaneously connecting directly to each joined community server&apos;s own{' '}
                        <code>r=</code> hosted relay.
                      </div>
                    </Show>
                  </div>

                  {/* 1-Click Auto Verify & Configure */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-color': 'var(--nt98-ui-bevel-hi)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'justify-content': 'space-between',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                      >
                        Automatic Health Check &amp; Configuration
                      </span>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={
                          isMobileViewport()
                            ? {
                                padding: '10px 12px',
                                'min-height': '48px',
                                width: '100%',
                                'font-weight': '700',
                                'font-size': '13px',
                                'white-space': 'normal',
                              }
                            : {
                                padding: '0.4rem 0.75rem',
                                'font-weight': '700',
                                'font-size': '0.78rem',
                              }
                        }
                        disabled={verifying()}
                        onClick={() => void handleRunAutoVerify()}
                        data-tip-title="1-Click Verify & Auto-Configure Everything"
                        data-tip="Test the 24/7 Cloud Relay, verify local encryption keys, detect audio/camera devices, and configure optimal defaults."
                      >
                        {verifying()
                          ? 'Checking System & Relay...'
                          : '1-Click Verify & Auto-Configure Everything'}
                      </button>
                    </div>

                    <Show when={verifyReport()}>
                      {(report) => (
                        <div
                          class="win98-inset"
                          style={{
                            padding: '8px 10px',
                            'background-color': 'var(--nt98-ui-bg)',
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
                                  gap: '6px',
                                  'flex-wrap': 'wrap',
                                  'font-size': isMobileViewport() ? '12px' : '0.74rem',
                                  'word-break': 'break-word',
                                }}
                              >
                                <span
                                  style={{
                                    'font-weight': '700',
                                    color: step.ok
                                      ? 'var(--nt98-status-accent)'
                                      : 'var(--nt98-status-warn)',
                                    'flex-shrink': '0',
                                  }}
                                >
                                  {step.ok ? '✓' : '!'}
                                </span>
                                <strong style={{ color: 'var(--nt98-ui-text)' }}>
                                  {step.label}:
                                </strong>
                                <span style={{ color: 'var(--nt98-ui-muted)' }}>
                                  {step.detail}
                                </span>
                              </div>
                            )}
                          </For>
                        </div>
                      )}
                    </Show>
                  </div>

                  {/* Share / OS Downloads — Android-tailored on mobile, full grid on desktop */}
                  <div
                    class="nt98-fieldset"
                    style={{
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-color': 'var(--nt98-ui-bevel-hi)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        'justify-content': 'space-between',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        gap: '8px',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <span
                        class="nt98-fieldset-title"
                        style={{ color: 'var(--nt98-ui-text)', margin: 0 }}
                      >
                        {isMobileViewport()
                          ? `Share AGORA98 v${APP_VERSION} with Friends`
                          : `Share AGORA98 v${APP_VERSION} Installers with Friends`}
                      </span>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={
                          isMobileViewport()
                            ? {
                                'min-height': '48px',
                                width: '100%',
                                'font-weight': '700',
                                'font-size': '13px',
                              }
                            : { padding: '0.35rem 0.75rem', 'font-size': '0.76rem' }
                        }
                        onClick={() => void handleCopyDownloadLink()}
                        data-tip-title="Copy Download Link for Friends"
                        data-tip="Copy the official GitHub Latest Release download page URL to share with friends."
                      >
                        {downloadLinkCopied()
                          ? '✓ Download Link Copied!'
                          : 'Copy Download Link for Friends'}
                      </button>
                    </div>

                    <Show
                      when={isMobileViewport()}
                      fallback={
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
                                  padding: '0.45rem 0.55rem',
                                  'text-decoration': 'none',
                                  gap: '3px',
                                  'white-space': 'normal',
                                  color: 'var(--nt98-ui-text)',
                                }}
                                data-tip-title={`Download for ${item.os}`}
                                data-tip={`${item.tip} (${item.fileHint})`}
                              >
                                <strong style={{ 'font-size': '0.76rem' }}>{item.os}</strong>
                                <span
                                  style={{
                                    'font-size': '0.68rem',
                                    color: 'var(--nt98-ui-muted)',
                                  }}
                                >
                                  {item.ext}
                                </span>
                              </a>
                            )}
                          </For>
                        </div>
                      }
                    >
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': 'column',
                          gap: 'var(--nt98-mobile-touch-gap, 8px)',
                        }}
                      >
                        <a
                          href={GITHUB_LATEST_RELEASE_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="win98-btn"
                          style={{
                            'min-height': '48px',
                            width: '100%',
                            'justify-content': 'space-between',
                            padding: '8px 10px',
                            'text-decoration': 'none',
                            color: 'var(--nt98-ui-text)',
                            'font-size': '13px',
                          }}
                        >
                          <strong>Android (.apk Universal Update)</strong>
                          <span style={{ 'font-size': '11px', color: 'var(--nt98-status-accent)' }}>
                            GitHub Release →
                          </span>
                        </a>

                        <button
                          type="button"
                          class="win98-btn"
                          style={{
                            'min-height': '48px',
                            width: '100%',
                            'justify-content': 'space-between',
                            padding: '8px 10px',
                            'font-size': '12px',
                            'white-space': 'normal',
                            'text-align': 'left',
                          }}
                          onClick={() => setDesktopDownloadsOpen((v) => !v)}
                        >
                          <span>Friends on Desktop (Windows / macOS / Linux)</span>
                          <span>
                            <Nt98Icon name={desktopDownloadsOpen() ? 'chevron-up' : 'chevron-down'} />{' '}
                            {desktopDownloadsOpen() ? 'Hide' : 'Show'}
                          </span>
                        </button>

                        <Show when={desktopDownloadsOpen()}>
                          <div
                            style={{
                              display: 'grid',
                              'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
                              gap: 'var(--nt98-mobile-touch-gap, 8px)',
                            }}
                          >
                            <For each={DESKTOP_ONLY_DOWNLOAD_ITEMS}>
                              {(item) => (
                                <a
                                  href={GITHUB_LATEST_RELEASE_URL}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="win98-btn"
                                  style={{
                                    'flex-direction': 'column',
                                    'align-items': 'flex-start',
                                    'min-height': '48px',
                                    padding: '8px',
                                    'text-decoration': 'none',
                                    gap: '2px',
                                    'white-space': 'normal',
                                    color: 'var(--nt98-ui-text)',
                                  }}
                                >
                                  <strong style={{ 'font-size': '12px' }}>{item.os}</strong>
                                  <span
                                    style={{
                                      'font-size': '10px',
                                      color: 'var(--nt98-ui-muted)',
                                    }}
                                  >
                                    {item.ext}
                                  </span>
                                </a>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  </div>

                  {/* Solo Test Demo Bot */}
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      'justify-content': 'space-between',
                      'align-items': isMobileViewport() ? 'stretch' : 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-panel)',
                      border: '1px solid var(--nt98-ui-bevel-hi)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': isMobileViewport() ? '11px' : '0.74rem',
                        color: 'var(--nt98-ui-muted)',
                      }}
                    >
                      <strong style={{ color: 'var(--nt98-ui-text)' }}>
                        Testing solo right now?
                      </strong>{' '}
                      Turn on the local Demo Bot to see live keystroke preview &amp; receipts in action.
                    </div>
                    <button
                      type="button"
                      class={`win98-btn ${userPrefs().demoBotEnabled ? 'win98-btn-green is-active' : ''}`}
                      style={
                        isMobileViewport()
                          ? {
                              'min-height': '48px',
                              width: '100%',
                              'font-size': '13px',
                              'white-space': 'normal',
                            }
                          : { 'font-size': '0.76rem' }
                      }
                      onClick={() => toggleInteractiveDemoBot()}
                      data-tip-title="Interactive Demo Bot"
                      data-tip="Toggle a local simulated peer that types live previews so you can test AGORA98 solo. Off by default."
                    >
                      {userPrefs().demoBotEnabled
                        ? 'Try Interactive Demo Bot (Solo Test): ON'
                        : 'Try Interactive Demo Bot (Solo Test): OFF'}
                    </button>
                  </div>

                  {/* Custom / Local LAN Relay Redirect to Settings -> Network */}
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      'justify-content': 'space-between',
                      'align-items': isMobileViewport() ? 'stretch' : 'center',
                      gap: '8px',
                      'flex-wrap': 'wrap',
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-panel)',
                      border: '1px solid var(--nt98-ui-bevel-hi)',
                    }}
                  >
                    <div
                      style={{
                        'font-size': isMobileViewport() ? '11px' : '0.74rem',
                        color: 'var(--nt98-ui-muted)',
                      }}
                    >
                      <strong style={{ color: 'var(--nt98-ui-text)' }}>
                        Want a custom or offline LAN relay?
                      </strong>{' '}
                      Manage relay endpoints and 1-click local LAN hosting in Network Settings.
                    </div>
                    <button
                      type="button"
                      class="win98-btn"
                      style={
                        isMobileViewport()
                          ? {
                              'min-height': '48px',
                              width: '100%',
                              'font-size': '13px',
                              'white-space': 'normal',
                            }
                          : { 'font-size': '0.76rem' }
                      }
                      onClick={() => {
                        batch(() => {
                          closeGettingStartedModal();
                          openSettingsModal('network');
                        });
                      }}
                      data-tip-title="Open Network Settings"
                      data-tip="Close this guide and open Settings → Servers & Network to configure a custom or local LAN relay."
                    >
                      Configure Custom or Local LAN Relay in Network Settings →
                    </button>
                  </div>
                </div>
              </Match>
            </Switch>
          </div>

          {/* Sticky Bottom Footer Bar (Outside Scrollable .nt98-modal-body) */}
          <div
            class="win98-outset-thin"
            style={{
              display: 'flex',
              'flex-direction': isMobileViewport() ? 'column' : 'row',
              'justify-content': 'space-between',
              'align-items': isMobileViewport() ? 'stretch' : 'center',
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
              {isMobileViewport()
                ? 'Reopen anytime from Servers or Profile settings.'
                : 'You can reopen this guide anytime from Help → Quick Start Guide (F1).'}
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={
                isMobileViewport()
                  ? { 'min-height': '48px', width: '100%', 'font-weight': '700', 'font-size': '13px' }
                  : { padding: '0.35rem 0.9rem', 'font-weight': '700', 'font-size': '0.78rem' }
              }
              onClick={closeGettingStartedModal}
              data-tip-title="Close Getting Started"
              data-tip="Dismiss this window and return to AGORA98."
            >
              Done / Close
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};
