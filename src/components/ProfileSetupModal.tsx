import {
  type Component,
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from 'solid-js';
import { identityVaultApi } from '../bridge/identityVault';
import {
  cancelSecondDevicePairing,
  hasCompletedProfileSetup,
  importIdentityBackupJson,
  isMobileViewport,
  openGettingStartedModal,
  pollOrReceiveSecondDeviceTransfer,
  profileSetupModalOpen,
  rehydrateStoreFromStorage,
  saveUserProfile,
  secondDevicePairingState,
  setProfileSetupModalOpen,
  startAddSecondDevicePairing,
  tryParseSecondDeviceTransferUri,
  userProfile,
} from '../state/consoleStore';
import { NT98_AVATAR_SWATCHES, Nt98Icon } from './Nt98Icons';
import { QrMatrixSvg } from './QrMatrixSvg';
import { QrScannerInput } from './QrScannerInput';

const SUPPORTS_DVH =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('height', '100dvh')
    : false;

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

function sanitizeHandleInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
}

function getInitials(displayName: string, handle: string): string {
  const src = (displayName.trim() || handle.trim() || 'AG').toUpperCase();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`;
  }
  return src.slice(0, 2);
}

export const ProfileSetupModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;

  const [displayName, setDisplayName] = createSignal<string>('');
  const [handleInput, setHandleInput] = createSignal<string>('');
  const [handleManuallyEdited, setHandleManuallyEdited] = createSignal<boolean>(false);
  const [statusText, setStatusText] = createSignal<string>('Ready to squad up');
  const [avatarColor, setAvatarColor] = createSignal<string>(NT98_AVATAR_SWATCHES[0].hex);
  const [formError, setFormError] = createSignal<string | null>(null);

  const [setupMode, setSetupMode] = createSignal<'create' | 'pair-second-device'>('create');
  const [restoreOpen, setRestoreOpen] = createSignal<boolean>(false);
  const [restoreJson, setRestoreJson] = createSignal<string>('');
  const [restorePassphrase, setRestorePassphrase] = createSignal<string>('');
  const [showRestorePassphrase, setShowRestorePassphrase] = createSignal<boolean>(false);
  const [restoreBusy, setRestoreBusy] = createSignal<boolean>(false);
  const [restoreStatus, setRestoreStatus] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [offlineXferInput, setOfflineXferInput] = createSignal<string>('');
  const parsedOfflineXfer = createMemo(() => tryParseSecondDeviceTransferUri(offlineXferInput()));
  const [copiedPairUri, setCopiedPairUri] = createSignal<boolean>(false);

  createEffect(() => {
    if (!profileSetupModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    const current = userProfile();
    const completed = hasCompletedProfileSetup();
    setDisplayName(completed ? current.displayName : '');
    setHandleInput(completed ? current.handle : '');
    setHandleManuallyEdited(completed);
    setStatusText(current.statusText || 'Ready to squad up');
    setAvatarColor(current.avatarColor || NT98_AVATAR_SWATCHES[0].hex);
    setSetupMode('create');
    setFormError(null);
    setRestoreStatus(null);
    setRestoreOpen(false);
    setRestoreJson('');
    setRestorePassphrase('');
    setShowRestorePassphrase(false);
    setOfflineXferInput('');
    setCopiedPairUri(false);

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!profileSetupModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred = isMobileViewport()
        ? (candidates.find(
            (el) => el.tagName === 'BUTTON' && !el.classList.contains('nt98-caption-btn'),
          ) ?? dialogRef)
        : (candidates.find((el) => el.id === 'nt98-profile-display-name') ?? candidates[0]);
      if (preferred) {
        preferred.focus();
      } else {
        dialogRef.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      const mandatoryFirstRun = !hasCompletedProfileSetup();
      if (!mandatoryFirstRun && !isTopmostDialog(dialogRef)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (hasCompletedProfileSetup()) {
          setProfileSetupModalOpen(false);
        }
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

  const cleanHandle = createMemo(() => {
    const raw = handleInput().trim() || displayName().trim();
    return sanitizeHandleInput(raw) || 'alex';
  });

  const previewName = createMemo(() => displayName().trim() || 'Alex');
  const previewStatus = createMemo(() => statusText().trim() || 'Ready to squad up');
  const previewInitials = createMemo(() => getInitials(previewName(), cleanHandle()));

  const handleDisplayNameInput = (val: string) => {
    setDisplayName(val);
    setFormError(null);
    if (!handleManuallyEdited()) {
      setHandleInput(sanitizeHandleInput(val));
    }
  };

  const handleUsernameInput = (val: string) => {
    setHandleManuallyEdited(true);
    setHandleInput(val);
    setFormError(null);
  };

  const handleSave = (e?: Event) => {
    e?.preventDefault();
    const trimmedName = displayName().trim();
    const sanitized = sanitizeHandleInput(handleInput().trim() || trimmedName);
    if (!trimmedName) {
      setFormError('Please enter a Display Name (for example: Alex).');
      return;
    }
    if (!sanitized) {
      setFormError('Username must contain at least one letter or number (a-z, 0-9, _).');
      return;
    }

    const wasFirstLaunch = !hasCompletedProfileSetup();
    batch(() => {
      saveUserProfile({
        displayName: trimmedName,
        handle: sanitized,
        statusText: statusText().trim() || 'Online',
        avatarColor: avatarColor(),
      });
      setProfileSetupModalOpen(false);
      if (wasFirstLaunch) {
        openGettingStartedModal('create');
      }
    });
  };

  const handleRestoreBackup = async () => {
    const raw = restoreJson().trim();
    if (!raw) {
      setRestoreStatus({
        kind: 'err',
        text: 'Paste your .nt98key / Identity Backup JSON or load a file first.',
      });
      return;
    }
    setRestoreBusy(true);
    setRestoreStatus(null);
    try {
      const res = await identityVaultApi.importRecoveryKit(raw, restorePassphrase());
      if (!res.ok) {
        setRestoreStatus({
          kind: 'err',
          text:
            res.error ||
            'Could not restore backup — check your passphrase / 24-word key and file format.',
        });
        return;
      }
      if (res.legacyBackupJson) {
        const legacyRes = importIdentityBackupJson(res.legacyBackupJson);
        if (!legacyRes.ok) {
          setRestoreStatus({
            kind: 'err',
            text: legacyRes.error || 'Restored recovery kit did not contain valid identity state.',
          });
          return;
        }
      } else {
        await rehydrateStoreFromStorage();
      }
      const restored = userProfile();
      setDisplayName(restored.displayName);
      setHandleInput(restored.handle);
      setHandleManuallyEdited(true);
      setStatusText(restored.statusText || 'Ready to squad up');
      setAvatarColor(restored.avatarColor || NT98_AVATAR_SWATCHES[0].hex);
      setRestoreStatus({
        kind: 'ok',
        text: `Identity restored for ${restored.displayName} (@${restored.handle}). Review below or click Save Profile.`,
      });
    } catch (err) {
      setRestoreStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to decrypt or import recovery kit.',
      });
    } finally {
      setRestoreBusy(false);
    }
  };

  const copyPairText = async (text: string) => {
    if (!text) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopiedPairUri(true);
        window.setTimeout(() => setCopiedPairUri(false), 2000);
        return;
      }
    } catch {
      /* fallback below */
    }
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand('copy')) {
          setCopiedPairUri(true);
          window.setTimeout(() => setCopiedPairUri(false), 2000);
        }
      } catch {
        /* ignore */
      }
      ta.remove();
    }
  };

  const handleRestoreFileChange = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setRestoreJson(text);
      setRestoreStatus(null);
    } catch {
      setRestoreStatus({
        kind: 'err',
        text: 'Failed to read the selected backup file.',
      });
    }
  };

  return (
    <Show when={profileSetupModalOpen()}>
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
          if (e.target === e.currentTarget && hasCompletedProfileSetup()) {
            setProfileSetupModalOpen(false);
          }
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
                  'max-height': SUPPORTS_DVH
                    ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                    : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(95vw, calc(640px * var(--nt98-ui-scale, 1)))',
                  'max-height': SUPPORTS_DVH
                    ? 'calc(100dvh - max(1.75rem, 28px) - 26px)'
                    : 'calc(100vh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Profile Setup"
        >
          {/* Win98 Title Bar */}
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
                ID
              </span>
              <span class="nt98-titlebar-title">
                {hasCompletedProfileSetup()
                  ? 'EDIT YOUR AGORA98 PROFILE'
                  : 'WELCOME TO AGORA98 — SET UP YOUR PROFILE'}
              </span>
            </div>
            <Show when={hasCompletedProfileSetup()}>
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
                onClick={() => setProfileSetupModalOpen(false)}
                aria-label="Close Profile Setup"
                data-tip-title="Close Window"
                data-tip="Close this profile dialog without saving unsaved edits."
              >
                <Nt98Icon name="x" />
              </button>
            </Show>
          </div>

          <form
            style={{
              display: 'flex',
              'flex-direction': 'column',
              flex: '1 1 auto',
              'min-height': '0',
              overflow: 'hidden',
            }}
            onSubmit={handleSave}
          >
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
              {/* Mode Switcher: Create Profile vs Add as Second Device */}
              <div
                style={{
                  display: 'flex',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
                role="tablist"
                aria-label="Profile Setup Mode"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode() === 'create'}
                  class={`win98-btn ${setupMode() === 'create' ? 'win98-btn-primary is-active' : ''}`}
                  style={
                    isMobileViewport()
                      ? { flex: '1 1 auto', 'min-height': '48px', 'font-size': '13px', 'font-weight': '700' }
                      : { flex: '1 1 auto', 'font-weight': '700' }
                  }
                  onClick={() => setSetupMode('create')}
                >
                  Create / Restore Profile
                </button>
                <button
                  type="button"
                  role="tab"
                  data-testid="nt98-tab-add-second-device"
                  aria-selected={setupMode() === 'pair-second-device'}
                  class={`win98-btn ${setupMode() === 'pair-second-device' ? 'win98-btn-green is-active' : ''}`}
                  style={
                    isMobileViewport()
                      ? { flex: '1 1 auto', 'min-height': '48px', 'font-size': '13px', 'font-weight': '700' }
                      : { flex: '1 1 auto', 'font-weight': '700' }
                  }
                  onClick={() => {
                    setSetupMode('pair-second-device');
                    if (secondDevicePairingState().phase === 'idle') {
                      void startAddSecondDevicePairing();
                    }
                  }}
                >
                  <Nt98Icon name="lock" /> Add as Second Device
                </button>
              </div>

              <Show
                when={setupMode() === 'create'}
                fallback={
                  <div
                    class="nt98-fieldset"
                    data-testid="nt98-second-device-receive-panel"
                    style={{
                      'background-color': 'var(--nt98-ui-panel)',
                      'border-color': 'var(--nt98-ui-bevel-hi)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '10px',
                    }}
                  >
                    <div class="nt98-fieldset-title" style={{ color: 'var(--nt98-ui-text)', margin: 0 }}>
                      Transfer Account From Your Existing Device ($0 Serverless E2EE)
                    </div>
                    <div
                      style={{
                        'font-size': isMobileViewport() ? '12px' : '0.76rem',
                        color: 'var(--nt98-ui-muted)',
                        'line-height': '1.4',
                      }}
                    >
                      On your existing device, open <strong>Settings → Profile → Add Second Device</strong> and scan this QR code or paste the pairing code. Keys are end-to-end encrypted with an ephemeral X25519 keypair.
                    </div>

                    <Show when={secondDevicePairingState().pairUri}>
                      <div
                        style={{
                          display: 'flex',
                          'flex-direction': isMobileViewport() ? 'column' : 'row',
                          gap: '12px',
                          'align-items': 'center',
                        }}
                      >
                        <QrMatrixSvg
                          value={secondDevicePairingState().pairUri ?? ''}
                          sizePx={isMobileViewport() ? 180 : 156}
                          label="AGORA98 Second Device Pairing QR Code"
                        />
                        <div style={{ flex: '1 1 0', 'min-width': 0, width: '100%', display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                          <label
                            for="nt98-second-device-pair-uri"
                            style={{ 'font-size': '11px', 'font-weight': '700', color: 'var(--nt98-ui-text)' }}
                          >
                            Pairing Code (<code>nt98-pair://v1</code>)
                          </label>
                          <input
                            id="nt98-second-device-pair-uri"
                            data-testid="nt98-second-device-pair-uri"
                            type="text"
                            readOnly
                            class="nt98-text-input win98-inset"
                            value={secondDevicePairingState().pairUri ?? ''}
                            onClick={(e) => e.currentTarget.select()}
                            style={{
                              width: '100%',
                              color: 'var(--nt98-status-accent)',
                              'font-size': isMobileViewport() ? '13px' : '0.72rem',
                              padding: '6px',
                            }}
                          />
                          <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              style={isMobileViewport() ? { 'min-height': '48px', flex: 1 } : undefined}
                              onClick={() => void copyPairText(secondDevicePairingState().pairUri ?? '')}
                            >
                              {copiedPairUri() ? 'Copied Pairing Code' : 'Copy Pairing Code'}
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={isMobileViewport() ? { 'min-height': '48px', flex: 1 } : undefined}
                              onClick={() => void pollOrReceiveSecondDeviceTransfer()}
                            >
                              Check Relay Now
                            </button>
                            <button
                              type="button"
                              class="win98-btn"
                              style={isMobileViewport() ? { 'min-height': '48px' } : undefined}
                              onClick={() => void startAddSecondDevicePairing()}
                            >
                              Regenerate
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-danger"
                              style={isMobileViewport() ? { 'min-height': '48px' } : undefined}
                              onClick={() => {
                                cancelSecondDevicePairing();
                                setSetupMode('create');
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      </div>
                    </Show>

                    <Show when={!secondDevicePairingState().pairUri}>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        style={isMobileViewport() ? { 'min-height': '48px', width: '100%' } : undefined}
                        onClick={() => void startAddSecondDevicePairing()}
                      >
                        Generate Pairing QR &amp; Code
                      </button>
                    </Show>

                    <Show when={secondDevicePairingState().statusText || secondDevicePairingState().error}>
                      <div
                        class={`nt98-rbac-verdict ${secondDevicePairingState().error ? 'is-denied' : 'is-ok'}`}
                        role="status"
                      >
                        {secondDevicePairingState().error || secondDevicePairingState().statusText}
                      </div>
                    </Show>

                    <div
                      class="win98-inset"
                      style={{
                        padding: '8px',
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '6px',
                        'background-color': 'var(--nt98-ui-bg)',
                      }}
                    >
                      <strong style={{ 'font-size': '11px', color: 'var(--nt98-ui-text)' }}>
                        Offline / Air-Gapped Transfer Bundle (<code>nt98-xfer://v1</code>)
                      </strong>
                      <QrScannerInput
                        mobile={isMobileViewport()}
                        testIdPrefix="nt98-second-device-offline-qr"
                        expectedFormatLabel="nt98-xfer://v1 transfer bundle"
                        validate={(raw) => Boolean(tryParseSecondDeviceTransferUri(raw))}
                        onScan={(decoded) => setOfflineXferInput(decoded)}
                      />
                      <textarea
                        class="nt98-text-input win98-inset"
                        rows={2}
                        spellcheck={false}
                        data-testid="nt98-second-device-offline-input"
                        value={offlineXferInput()}
                        onInput={(e) => setOfflineXferInput(e.currentTarget.value)}
                        placeholder="Paste or scan nt98-xfer://v1?... bundle exported from your existing device..."
                        style={{
                          width: '100%',
                          'font-size': isMobileViewport() ? '16px' : '0.72rem',
                          color: 'var(--nt98-ui-text)',
                        }}
                      />
                      <Show when={offlineXferInput().trim().length > 0 && !parsedOfflineXfer()}>
                        <div class="nt98-rbac-verdict is-denied" role="status" style={{ 'font-size': '11px' }}>
                          Invalid transfer bundle. Expected an <code>nt98-xfer://v1</code> URI or sealed JSON bundle.
                        </div>
                      </Show>
                      <button
                        type="button"
                        class="win98-btn win98-btn-green"
                        data-testid="nt98-second-device-import-offline"
                        disabled={!parsedOfflineXfer()}
                        style={isMobileViewport() ? { 'min-height': '48px', width: '100%' } : undefined}
                        onClick={() => void pollOrReceiveSecondDeviceTransfer(offlineXferInput())}
                      >
                        Import Encrypted Transfer Bundle
                      </button>
                    </div>
                  </div>
                }
              >
              {/* Friendly Welcome Intro */}
              <div
                class="win98-inset"
                style={{
                  padding: '10px 12px',
                  'background-color': 'var(--nt98-ui-bg)',
                  color: 'var(--nt98-ui-text)',
                  'font-size': isMobileViewport() ? '12px' : '0.78rem',
                  'line-height': '1.45',
                }}
              >
                <strong style={{ color: 'var(--nt98-ui-text)' }}>
                  No email or account registration required.
                </strong>{' '}
                <span style={{ color: 'var(--nt98-ui-muted)' }}>
                  Your profile and encryption keys stay strictly on your device. Choose how friends see
                  you in chat and voice rooms.
                </span>
              </div>

              {/* Profile Fields */}
              <div
                class="nt98-fieldset"
                style={{
                  'background-color': 'var(--nt98-ui-panel)',
                  'border-color': 'var(--nt98-ui-bevel-hi)',
                  display: 'flex',
                  'flex-direction': 'column',
                  gap: '10px',
                }}
              >
                <div
                  class="nt98-fieldset-title"
                  style={{ color: 'var(--nt98-ui-text)', 'margin-bottom': '2px' }}
                >
                  1. Your Name &amp; Handle
                </div>

                {/* Display Name */}
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                  <label
                    for="nt98-profile-display-name"
                    style={{
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      color: 'var(--nt98-ui-text)',
                      'font-weight': '700',
                    }}
                  >
                    Display Name
                  </label>
                  <input
                    id="nt98-profile-display-name"
                    type="text"
                    class="nt98-text-input win98-inset"
                    style={{
                      color: 'var(--nt98-ui-text)',
                      padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                      'font-size': isMobileViewport() ? '16px' : '0.82rem',
                      'min-height': isMobileViewport() ? '48px' : undefined,
                      width: '100%',
                      'min-width': '0',
                    }}
                    maxLength={32}
                    value={displayName()}
                    onInput={(e) => handleDisplayNameInput(e.currentTarget.value)}
                    placeholder="Alex"
                    data-tip-title="Display Name"
                    data-tip="The friendly name shown on your profile card and voice room badge."
                  />
                  <span
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.72rem',
                      color: 'var(--nt98-ui-muted)',
                    }}
                  >
                    Shown on your profile card and voice rooms (e.g. &quot;Alex&quot; or &quot;Sam K.&quot;).
                  </span>
                </div>

                {/* Username @handle */}
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                  <label
                    for="nt98-profile-handle"
                    style={{
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      color: 'var(--nt98-ui-text)',
                      'font-weight': '700',
                    }}
                  >
                    Username (@handle)
                  </label>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '6px',
                      'flex-wrap': isMobileViewport() ? 'wrap' : 'nowrap',
                    }}
                  >
                    <span
                      style={{
                        color: avatarColor(),
                        'font-weight': '700',
                        'font-size': isMobileViewport() ? '14px' : '0.9rem',
                        'padding-left': '2px',
                      }}
                    >
                      @
                    </span>
                    <input
                      id="nt98-profile-handle"
                      type="text"
                      class="nt98-text-input win98-inset"
                      style={{
                        color: 'var(--nt98-ui-text)',
                        padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                        'font-size': isMobileViewport() ? '16px' : '0.82rem',
                        'min-height': isMobileViewport() ? '48px' : undefined,
                        flex: '1',
                        'min-width': '0',
                      }}
                      maxLength={20}
                      spellcheck={false}
                      value={handleInput()}
                      onInput={(e) => handleUsernameInput(e.currentTarget.value)}
                      placeholder="alex"
                      data-tip-title="Username (@handle)"
                      data-tip="Short handle used in chat lines like <@alex>. Lowercase letters, numbers, and underscores only."
                    />
                    <span
                      class="nt98-badge"
                      style={{
                        'border-color': 'var(--nt98-ui-bevel-hi)',
                        color: 'var(--nt98-ui-muted)',
                      }}
                    >
                      @{cleanHandle()}
                    </span>
                  </div>
                  <span
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.72rem',
                      color: 'var(--nt98-ui-muted)',
                    }}
                  >
                    Automatically formatted to lowercase letters, digits, and underscores (a–z, 0–9, _).
                  </span>
                </div>

                {/* Status Message */}
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                  <label
                    for="nt98-profile-status"
                    style={{
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      color: 'var(--nt98-ui-text)',
                      'font-weight': '700',
                    }}
                  >
                    Status Message
                  </label>
                  <input
                    id="nt98-profile-status"
                    type="text"
                    class="nt98-text-input win98-inset"
                    style={{
                      color: 'var(--nt98-ui-text)',
                      padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                      'font-size': isMobileViewport() ? '16px' : '0.78rem',
                      'min-height': isMobileViewport() ? '48px' : undefined,
                      width: '100%',
                      'min-width': '0',
                    }}
                    maxLength={60}
                    value={statusText()}
                    onInput={(e) => setStatusText(e.currentTarget.value)}
                    placeholder="Ready to squad up"
                    data-tip-title="Status Message"
                    data-tip="Optional short note displayed under your name in the sidebar profile dock."
                  />
                  <span
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.72rem',
                      color: 'var(--nt98-ui-muted)',
                    }}
                  >
                    Optional short tagline visible beneath your name (e.g. &quot;Ready to squad up&quot;).
                  </span>
                </div>

                {/* Name Color Swatch Picker */}
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                  <span
                    style={{
                      'font-size': isMobileViewport() ? '12px' : '0.78rem',
                      color: 'var(--nt98-ui-text)',
                      'font-weight': '700',
                    }}
                  >
                    Name Color
                  </span>
                  <div
                    style={
                      isMobileViewport()
                        ? {
                            display: 'grid',
                            'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
                            gap: 'var(--nt98-mobile-touch-gap, 8px)',
                          }
                        : { display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }
                    }
                  >
                    <For each={NT98_AVATAR_SWATCHES}>
                      {(swatch) => {
                        const selected = () =>
                          avatarColor().toLowerCase() === swatch.hex.toLowerCase();
                        return (
                          <button
                            type="button"
                            class={`win98-btn ${selected() ? 'is-active' : ''}`}
                            aria-pressed={selected()}
                            style={{
                              padding: isMobileViewport() ? '8px 6px' : '0.32rem 0.55rem',
                              'min-height': isMobileViewport() ? '48px' : undefined,
                              'font-size': isMobileViewport() ? '12px' : '0.75rem',
                              border: selected()
                                ? `1px solid ${swatch.hex}`
                                : '1px solid var(--nt98-ui-bevel-hi)',
                              color: selected() ? 'var(--nt98-ui-text)' : 'var(--nt98-ui-muted)',
                            }}
                            onClick={() => setAvatarColor(swatch.hex)}
                            data-tip-title={`Name Color: ${swatch.name}`}
                            data-tip={`Highlight your @handle and avatar badge with ${swatch.name} (${swatch.hex}).`}
                          >
                            <span
                              style={{
                                display: 'inline-block',
                                width: '11px',
                                height: '11px',
                                'background-color': swatch.hex,
                                border: '1px solid #000000',
                                'flex-shrink': '0',
                              }}
                            />
                            <span>{swatch.name}</span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </div>

              {/* Live Preview Panel (Chat Line + Sidebar Profile Card) */}
              <div
                class="nt98-fieldset"
                style={{
                  'background-color': 'var(--nt98-ui-panel)',
                  'border-color': 'var(--nt98-ui-bevel-hi)',
                }}
              >
                <div
                  class="nt98-fieldset-title"
                  style={{ color: 'var(--nt98-ui-text)', 'margin-bottom': '8px' }}
                >
                  2. Live Preview
                </div>

                <div
                  style={{
                    display: 'grid',
                    'grid-template-columns': isMobileViewport()
                      ? '1fr'
                      : 'repeat(auto-fit, minmax(230px, 1fr))',
                    gap: '8px',
                  }}
                >
                  {/* Chat Message Preview (v0.5.0 spec: [14:32:10] on left, strictly single ✓ on right) */}
                  <div
                    class="win98-inset"
                    style={{
                      padding: '10px',
                      'background-color': 'var(--nt98-ui-bg)',
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '6px',
                    }}
                  >
                    <span
                      style={{
                        'font-size': isMobileViewport() ? '10px' : '0.68rem',
                        color: 'var(--nt98-ui-muted)',
                      }}
                    >
                      CHAT MESSAGE PREVIEW
                    </span>
                    <div
                      style={{
                        display: 'flex',
                        'align-items': 'baseline',
                        'justify-content': 'space-between',
                        gap: '8px',
                        'font-size': isMobileViewport() ? '13px' : '0.82rem',
                        'line-height': '1.45',
                        color: 'var(--nt98-ui-text)',
                      }}
                    >
                      <div style={{ 'min-width': '0', 'word-break': 'break-word' }}>
                        <span style={{ color: 'var(--nt98-ui-muted)' }}>[14:32:10]</span>{' '}
                        <strong style={{ color: avatarColor() }}>&lt;@{cleanHandle()}&gt;</strong>{' '}
                        <span>Hello world!</span>
                      </div>
                      <span
                        class="nt98-single-check"
                        style={{
                          color: 'var(--nt98-status-accent)',
                          'font-weight': '700',
                          'flex-shrink': '0',
                        }}
                        aria-label="Seen on screen"
                        data-tip-title="Seen Receipt"
                        data-tip="Seen on screen at 14:32:10"
                      >
                        ✓
                      </span>
                    </div>
                  </div>

                  {/* Sidebar Profile Card Preview */}
                  <div
                    class="win98-outset-thin"
                    style={{
                      padding: '8px 10px',
                      'background-color': 'var(--nt98-ui-gunmetal)',
                      display: 'flex',
                      'align-items': 'center',
                      gap: '10px',
                    }}
                  >
                    <div
                      style={{
                        width: '34px',
                        height: '34px',
                        display: 'flex',
                        'align-items': 'center',
                        'justify-content': 'center',
                        'background-color': 'var(--nt98-ui-bg)',
                        border: `2px solid ${avatarColor()}`,
                        color: avatarColor(),
                        'font-weight': '700',
                        'font-size': '0.82rem',
                        'flex-shrink': '0',
                      }}
                    >
                      {previewInitials()}
                    </div>
                    <div style={{ 'min-width': '0', flex: '1' }}>
                      <div
                        style={{
                          display: 'flex',
                          'align-items': 'center',
                          gap: '6px',
                          'font-size': isMobileViewport() ? '12px' : '0.78rem',
                          'font-weight': '700',
                          color: 'var(--nt98-ui-text)',
                        }}
                      >
                        <span
                          style={{
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          }}
                        >
                          {previewName()}
                        </span>
                        <span
                          style={{
                            display: 'inline-flex',
                            'align-items': 'center',
                            gap: '4px',
                            'font-size': isMobileViewport() ? '10px' : '0.68rem',
                            color: 'var(--nt98-status-accent)',
                            'font-weight': '700',
                            'flex-shrink': '0',
                          }}
                        >
                          <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                            <circle cx="4" cy="4" r="3.5" fill="currentColor" />
                          </svg>
                          <span>Online</span>
                        </span>
                      </div>
                      <div
                        style={{
                          'font-size': isMobileViewport() ? '11px' : '0.74rem',
                          color: avatarColor(),
                        }}
                      >
                        @{cleanHandle()}
                      </div>
                      <div
                        style={{
                          'font-size': isMobileViewport() ? '10px' : '0.68rem',
                          color: 'var(--nt98-ui-muted)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        {previewStatus()}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Validation Error */}
              <Show when={formError()}>
                {(err) => (
                  <div class="nt98-rbac-verdict is-denied" style={{ 'margin-top': '0' }}>
                    <strong>CHECK INPUT:</strong> {err()}
                  </div>
                )}
              </Show>

              {/* Collapsible Identity Backup Restore */}
              <div
                class="nt98-fieldset"
                style={{
                  'background-color': 'var(--nt98-ui-panel)',
                  'border-color': 'var(--nt98-ui-bevel-hi)',
                  padding: '6px 10px',
                }}
              >
                <button
                  type="button"
                  class="win98-btn"
                  style={{
                    width: '100%',
                    'justify-content': 'space-between',
                    padding: isMobileViewport() ? '8px 10px' : '0.35rem 0.55rem',
                    'min-height': isMobileViewport() ? '48px' : undefined,
                    'font-size': isMobileViewport() ? '12px' : '0.76rem',
                    'white-space': 'normal',
                    'text-align': 'left',
                  }}
                  onClick={() => setRestoreOpen((v) => !v)}
                  data-tip-title="Restore Identity Backup"
                  data-tip="Expand to import an existing AGORA98 .nt98key Recovery Kit or .json backup from another device."
                >
                  <span>Already have a .nt98key Recovery Kit or .json Backup? Restore Here</span>
                  <span>
                    <Nt98Icon name={restoreOpen() ? 'chevron-up' : 'chevron-down'} />{' '}
                    {restoreOpen() ? 'Hide' : 'Expand'}
                  </span>
                </button>

                <Show when={restoreOpen()}>
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': 'column',
                      gap: '8px',
                      'margin-top': '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        'flex-direction': isMobileViewport() ? 'column' : 'row',
                        gap: '8px',
                        'align-items': isMobileViewport() ? 'stretch' : 'center',
                        'flex-wrap': 'wrap',
                      }}
                    >
                      <label
                        class="win98-btn"
                        style={
                          isMobileViewport()
                            ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                            : { 'font-size': '0.76rem' }
                        }
                        data-tip-title="Load .nt98key or .json File"
                        data-tip="Pick an exported agora98-recovery.nt98key or agora98-identity.json file from your device."
                      >
                        <span>Load .nt98key / .json File</span>
                        <input
                          type="file"
                          accept=".nt98key,.json,application/json,application/octet-stream"
                          style={{ display: 'none' }}
                          onChange={(e) => void handleRestoreFileChange(e.currentTarget.files?.[0])}
                        />
                      </label>
                      <span
                        style={{
                          'font-size': isMobileViewport() ? '11px' : '0.74rem',
                          color: 'var(--nt98-ui-muted)',
                        }}
                      >
                        or paste your .nt98key / JSON below:
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                      <input
                        type={showRestorePassphrase() ? 'text' : 'password'}
                        class="nt98-text-input win98-inset"
                        aria-label="Recovery Kit Passphrase or 24-Word Key"
                        value={restorePassphrase()}
                        onInput={(e) => setRestorePassphrase(e.currentTarget.value)}
                        placeholder="Passphrase or 24-word key (if importing encrypted .nt98key)"
                        style={{
                          flex: '1 1 220px',
                          color: 'var(--nt98-ui-text)',
                          padding: isMobileViewport() ? '10px' : '0.35rem 0.55rem',
                          'font-size': isMobileViewport() ? '16px' : '0.76rem',
                          'min-height': isMobileViewport() ? '48px' : undefined,
                        }}
                      />
                      <button
                        type="button"
                        class="win98-btn"
                        style={isMobileViewport() ? { 'min-height': '48px' } : { 'font-size': '0.74rem' }}
                        onClick={() => setShowRestorePassphrase((v) => !v)}
                      >
                        {showRestorePassphrase() ? 'Hide Key' : 'Show Key'}
                      </button>
                    </div>

                    <textarea
                      class="nt98-text-input win98-inset"
                      aria-label="Paste backup JSON or .nt98key to restore account"
                      rows={3}
                      spellcheck={false}
                      style={{
                        width: '100%',
                        'min-width': '0',
                        color: 'var(--nt98-ui-text)',
                        resize: 'vertical',
                        'font-size': isMobileViewport() ? '16px' : '0.74rem',
                        padding: isMobileViewport() ? '10px' : '0.4rem 0.55rem',
                        'min-height': isMobileViewport() ? '84px' : undefined,
                      }}
                      value={restoreJson()}
                      onInput={(e) => setRestoreJson(e.currentTarget.value)}
                      placeholder='{"format":"agora98-recovery-kit-v1",...} or {"displayName":"Alex",...}'
                      data-tip-title="Recovery Kit / Identity Backup"
                      data-tip="Paste the contents of an exported .nt98key recovery kit or .json identity backup."
                    />

                    <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                      <button
                        type="button"
                        class="win98-btn"
                        disabled={restoreBusy()}
                        style={
                          isMobileViewport()
                            ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                            : { 'font-size': '0.76rem' }
                        }
                        onClick={() => void handleRestoreBackup()}
                        data-tip-title="Apply Identity Backup"
                        data-tip="Decrypt (if .nt98key) and restore your profile name, handle, and Ed25519 keys."
                      >
                        {restoreBusy() ? 'Decrypting & Restoring...' : 'Restore Recovery Kit / Backup'}
                      </button>
                    </div>

                    <Show when={restoreStatus()}>
                      {(st) => (
                        <div
                          class={`nt98-rbac-verdict ${st().kind === 'err' ? 'is-denied' : 'is-ok'}`}
                        >
                          {st().text}
                        </div>
                      )}
                    </Show>
                  </div>
                </Show>
              </div>
              </Show>
            </div>

            {/* Sticky Bottom Footer CTA Bar (Outside Scrollable .nt98-modal-body) */}
            <Show when={setupMode() === 'create'}>
              <div
                class="win98-outset-thin"
                style={{
                  display: 'flex',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'justify-content': 'space-between',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  gap: '8px',
                  padding: isMobileViewport() ? '8px 10px' : '8px 12px',
                  'background-color': 'var(--nt98-ui-panel)',
                  'border-top': '1px solid var(--nt98-ui-bevel-hi)',
                  'flex-wrap': 'wrap',
                  'flex-shrink': '0',
                }}
              >
                <span
                  style={{
                    'font-size': isMobileViewport() ? '11px' : '0.74rem',
                    color: 'var(--nt98-ui-muted)',
                  }}
                >
                  You can change your name, handle, or color anytime in Settings.
                </span>
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': isMobileViewport() ? 'column-reverse' : 'row',
                    gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : '6px',
                    width: isMobileViewport() ? '100%' : undefined,
                  }}
                >
                  <Show when={hasCompletedProfileSetup()}>
                    <button
                      type="button"
                      class="win98-btn"
                      style={
                        isMobileViewport()
                          ? { 'min-height': '48px', width: '100%', 'font-size': '13px' }
                          : { padding: '0.35rem 0.75rem', 'font-size': '0.78rem' }
                      }
                      onClick={() => setProfileSetupModalOpen(false)}
                      data-tip-title="Cancel"
                      data-tip="Discard changes and return to the app."
                    >
                      Cancel
                    </button>
                  </Show>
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
                            padding: '0.4rem 0.9rem',
                            'font-weight': '700',
                            'font-size': '0.78rem',
                          }
                    }
                    data-tip-title="Save Profile"
                    data-tip="Save your display name, @handle, status, and color locally and continue."
                  >
                    {hasCompletedProfileSetup()
                      ? 'Save Profile Changes'
                      : 'Save Profile & Continue →'}
                  </button>
                </div>
              </div>
            </Show>
          </form>
        </div>
      </div>
    </Show>
  );
};
