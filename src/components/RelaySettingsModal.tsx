import { type Component, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import {
  activeServer,
  activeServerRelaySlotStatus,
  activeWorkspaceFingerprint,
  getActiveWorkspaceInviteUri,
  hasCompletedProfileSetup,
  inviteStatusBanner,
  isMobileViewport,
  isQuerySecretOverrideActive,
  profileSetupModalOpen,
  relayModalOpen,
  relayStatus,
  rotateActiveWorkspace256BitKey,
  setInviteStatusBanner,
  setRelayModalOpen,
  updateActiveServerRelayEndpoint,
} from '../state/consoleStore';
import { Nt98Icon } from './Nt98Icons';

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

  const [revealSecretKey, setRevealSecretKey] = createSignal<boolean>(false);
  const [copiedNotice, setCopiedNotice] = createSignal<boolean>(false);
  const [confirmRekey, setConfirmRekey] = createSignal<boolean>(false);
  const [editingServerRelay, setEditingServerRelay] = createSignal<boolean>(false);
  const [serverRelayDraft, setServerRelayDraft] = createSignal<string>('');
  const [savingServerRelay, setSavingServerRelay] = createSignal<boolean>(false);

  // Sync state whenever modal opens, manage focus trap & Escape close
  createEffect(() => {
    if (!relayModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    setCopiedNotice(false);
    setConfirmRekey(false);
    setRevealSecretKey(false);
    setEditingServerRelay(false);
    setServerRelayDraft(activeServerRelaySlotStatus().relayUrl || '');

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!relayModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred =
        candidates.find(
          (el) => el.tagName === 'BUTTON' && !el.classList.contains('nt98-caption-btn'),
        ) ?? candidates[0];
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
        text: 'Copied 256-bit agora98:// invite link to clipboard (#k= key stays off HTTP).',
      });
      globalThis.setTimeout(() => setCopiedNotice(false), 2600);
    } else {
      setRevealSecretKey(true);
      setInviteStatusBanner({
        kind: 'err',
        text: 'Clipboard blocked by browser — select and copy the invite link manually below.',
      });
    }
  };

  const mobileActionBtnStyle = (primary = false) =>
    isMobileViewport()
      ? ({
          'min-height': '48px',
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
                    typeof CSS !== 'undefined' &&
                    typeof CSS.supports === 'function' &&
                    CSS.supports('height', '100dvh')
                      ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                      : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(620px * var(--nt98-ui-scale, 1)))',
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
          aria-label="Invite to Server"
        >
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
                IN
              </span>
              <span class="nt98-titlebar-title">
                INVITE TO SERVER // 256-BIT ENCRYPTED LINK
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
              onClick={() => setRelayModalOpen(false)}
              aria-label="Close Invite Modal"
            >
              <Nt98Icon name="x" />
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
                  <Nt98Icon name="link" /> {`Active Server: ${activeServer().name}`}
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
                  color: 'var(--nt98-ui-muted)',
                  'margin-bottom': '8px',
                  'line-height': '1.45',
                }}
              >
                Share this link with friends so they can join{' '}
                <strong style={{ color: 'var(--nt98-ui-text)' }}>{activeServer().name}</strong> in 1
                click. It embeds this server&apos;s{' '}
                <strong style={{ color: 'var(--nt98-ui-text)' }}>Hosted Server Relay</strong> (
                <code>r=</code>) while keeping the 256-bit <code>#k=</code> encryption key strictly in
                the client URI fragment (never sent over HTTP).
              </div>

              {/* Per-Server Hosted Relay Status & Inline Editor */}
              <div
                class="win98-inset"
                style={{
                  padding: '8px 10px',
                  'margin-bottom': '8px',
                  'background-color': 'var(--nt98-ui-bg)',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '6px',
                  'font-size': isMobileViewport() ? '11px' : '0.73rem',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    gap: '6px',
                    'flex-wrap': 'wrap',
                  }}
                >
                  <div style={{ 'word-break': 'break-all' }}>
                    <span style={{ color: 'var(--nt98-ui-muted)' }}>Hosted Server Relay (r=): </span>
                    <code style={{ color: 'var(--nt98-ui-text)' }}>
                      {activeServerRelaySlotStatus().relayUrl || 'unconfigured'}
                    </code>
                  </div>
                  <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <span
                      class={`nt98-badge ${
                        activeServerRelaySlotStatus().mode === 'LIVE'
                          ? 'nt98-badge-green'
                          : 'nt98-badge-amber'
                      }`}
                    >
                      {activeServerRelaySlotStatus().mode === 'LIVE'
                        ? activeServerRelaySlotStatus().role === 'server'
                          ? 'SERVER RELAY LIVE'
                          : 'SHARED RELAY LIVE'
                        : activeServerRelaySlotStatus().connecting
                          ? 'CONNECTING...'
                          : 'HOST OFFLINE · RECONNECTING'}
                    </span>
                    <button
                      type="button"
                      class="win98-btn"
                      style={
                        isMobileViewport()
                          ? { 'min-height': '48px', padding: '6px 10px', 'font-size': '12px' }
                          : { padding: '2px 7px', 'font-size': '0.7rem' }
                      }
                      onClick={() => {
                        setServerRelayDraft(activeServerRelaySlotStatus().relayUrl || '');
                        setEditingServerRelay((v) => !v);
                      }}
                    >
                      {editingServerRelay() ? 'Close' : 'Change Server Relay'}
                    </button>
                  </div>
                </div>

                <Show when={editingServerRelay()}>
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      gap: '6px',
                    }}
                  >
                    <input
                      type="text"
                      spellcheck={false}
                      class="nt98-text-input win98-inset"
                      style={{
                        flex: '1 1 auto',
                        'min-width': '0',
                        'min-height': isMobileViewport() ? '48px' : undefined,
                        'font-size': isMobileViewport() ? '16px' : '0.76rem',
                        padding: isMobileViewport() ? '8px 10px' : '0.32rem 0.5rem',
                        color: 'var(--nt98-ui-text)',
                      }}
                      value={serverRelayDraft()}
                      onInput={(e) => setServerRelayDraft(e.currentTarget.value)}
                      placeholder="http://192.168.1.50:4198 or https://my-relay.workers.dev"
                      aria-label="Hosted Server Relay URL"
                    />
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={mobileActionBtnStyle(true)}
                      disabled={savingServerRelay()}
                      onClick={() => {
                        const url = serverRelayDraft().trim().replace(/\/+$/, '');
                        if (!url || !/^https?:\/\//i.test(url)) {
                          setInviteStatusBanner({
                            kind: 'err',
                            text: 'Enter a valid http:// or https:// Hosted Server Relay URL.',
                          });
                          return;
                        }
                        setSavingServerRelay(true);
                        void updateActiveServerRelayEndpoint(url)
                          .then((probe) => {
                            setEditingServerRelay(false);
                            setInviteStatusBanner({
                              kind: probe.ok ? 'ok' : 'err',
                              text: probe.ok
                                ? `Server relay updated to ${url} (${probe.rttMs} ms) — Social & Friends Relay unchanged.`
                                : `Saved server relay ${url} (currently offline: ${probe.error ?? 'reconnecting'}).`,
                            });
                          })
                          .finally(() => setSavingServerRelay(false));
                      }}
                    >
                      {savingServerRelay() ? 'Applying...' : 'Apply Server Relay'}
                    </button>
                  </div>
                </Show>
              </div>

              {/* Masked / Revealable Invite URI Box */}
              <div class="nt98-invite-uri-box win98-inset">
                <code class="nt98-invite-uri-code">{maskedInviteUri()}</code>
              </div>

              {/* Action Row */}
              <div
                class="nt98-chip-row"
                style={{
                  'margin-top': '8px',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : undefined,
                }}
              >
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  style={mobileActionBtnStyle(true)}
                  onClick={() => void handleCopyInvite()}
                >
                  {copiedNotice() ? (
                    <>
                      <Nt98Icon name="check" /> Invite Link Copied!
                    </>
                  ) : (
                    'Copy Invite Link'
                  )}
                </button>

                <button
                  type="button"
                  class="win98-btn"
                  aria-pressed={revealSecretKey()}
                  style={mobileActionBtnStyle()}
                  onClick={() => setRevealSecretKey((v) => !v)}
                >
                  {revealSecretKey() ? 'Mask #k= Key' : 'Reveal #k= Key'}
                </button>

                <Show
                  when={confirmRekey()}
                  fallback={
                    <button
                      type="button"
                      class="win98-btn win98-btn-amber"
                      style={mobileActionBtnStyle()}
                      onClick={() => setConfirmRekey(true)}
                      data-tip-title="Rekey Server"
                      data-tip="Generate a fresh 256-bit CSPRNG key for this server and revoke old invite links."
                    >
                      Rekey Server
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    style={mobileActionBtnStyle(true)}
                    onClick={() => {
                      rotateActiveWorkspace256BitKey();
                      setConfirmRekey(false);
                      setCopiedNotice(false);
                    }}
                  >
                    Confirm Rekey (Revokes Old Links)
                  </button>
                  <button
                    type="button"
                    class="win98-btn"
                    style={mobileActionBtnStyle()}
                    onClick={() => setConfirmRekey(false)}
                  >
                    Cancel
                  </button>
                </Show>
              </div>

              <Show when={inviteStatusBanner()}>
                {(banner) => (
                  <div
                    class={`nt98-rbac-verdict ${
                      banner().kind === 'err' ? 'is-denied' : 'is-ok'
                    }`}
                    style={{ 'margin-top': '8px' }}
                  >
                    <strong>{banner().kind === 'err' ? 'INVITE ERROR:' : 'INVITE OK:'}</strong>{' '}
                    {banner().text}
                  </div>
                )}
              </Show>
            </div>
          </div>

          {/* Sticky Bottom Footer Bar */}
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
              <Nt98Icon name="lock" /> 256-bit #k= keys stay strictly on your device
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={
                isMobileViewport()
                  ? {
                      'min-height': '48px',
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
