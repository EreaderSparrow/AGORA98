import { type Component, For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import {
  hasCompletedProfileSetup,
  importIdentityBackupJson,
  openGettingStartedModal,
  profileSetupModalOpen,
  saveUserProfile,
  setProfileSetupModalOpen,
  userProfile,
} from '../state/consoleStore';

const PROFILE_COLOR_SWATCHES = [
  { hex: '#2bd968', name: 'Soft Phosphor Green' },
  { hex: '#58d1eb', name: 'Retro Terminal Cyan' },
  { hex: '#e6b450', name: 'Warm CRT Amber' },
  { hex: '#dedede', name: 'Classic Win98 Silver' },
  { hex: '#c792ea', name: 'Arcade Violet' },
  { hex: '#ff7a7a', name: 'Warm Coral Red' },
] as const;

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
  const [displayName, setDisplayName] = createSignal<string>('');
  const [handleInput, setHandleInput] = createSignal<string>('');
  const [handleManuallyEdited, setHandleManuallyEdited] = createSignal<boolean>(false);
  const [statusText, setStatusText] = createSignal<string>('Ready to squad up');
  const [avatarColor, setAvatarColor] = createSignal<string>(PROFILE_COLOR_SWATCHES[0].hex);
  const [formError, setFormError] = createSignal<string | null>(null);

  const [restoreOpen, setRestoreOpen] = createSignal<boolean>(false);
  const [restoreJson, setRestoreJson] = createSignal<string>('');
  const [restoreStatus, setRestoreStatus] = createSignal<{ kind: 'ok' | 'err'; text: string } | null>(null);

  createEffect(() => {
    if (profileSetupModalOpen()) {
      const current = userProfile();
      const completed = hasCompletedProfileSetup();
      setDisplayName(completed ? current.displayName : '');
      setHandleInput(completed ? current.handle : '');
      setHandleManuallyEdited(completed);
      setStatusText(current.statusText || 'Ready to squad up');
      setAvatarColor(current.avatarColor || PROFILE_COLOR_SWATCHES[0].hex);
      setFormError(null);
      setRestoreStatus(null);
      setRestoreOpen(false);
      setRestoreJson('');
    }
  });

  createEffect(() => {
    if (!profileSetupModalOpen()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && hasCompletedProfileSetup()) {
        setProfileSetupModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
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
  };

  const handleRestoreBackup = () => {
    const raw = restoreJson().trim();
    if (!raw) {
      setRestoreStatus({
        kind: 'err',
        text: 'Paste your Identity Backup JSON or load a .json file first.',
      });
      return;
    }
    const res = importIdentityBackupJson(raw);
    if (!res.ok) {
      setRestoreStatus({
        kind: 'err',
        text: res.error || 'Could not restore backup — please check that the JSON is valid.',
      });
      return;
    }
    const restored = userProfile();
    setDisplayName(restored.displayName);
    setHandleInput(restored.handle);
    setHandleManuallyEdited(true);
    setStatusText(restored.statusText || 'Ready to squad up');
    setAvatarColor(restored.avatarColor || PROFILE_COLOR_SWATCHES[0].hex);
    setRestoreStatus({
      kind: 'ok',
      text: `Identity restored for ${restored.displayName} (@${restored.handle}). Review below or click Continue.`,
    });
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
        onClick={(e) => {
          if (e.target === e.currentTarget && hasCompletedProfileSetup()) {
            setProfileSetupModalOpen(false);
          }
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          style={{ width: 'min(640px, 95vw)' }}
          role="dialog"
          aria-modal="true"
          aria-label="AGORA98 Profile Setup"
        >
          {/* Win98 Title Bar */}
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">ID</span>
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
                onClick={() => setProfileSetupModalOpen(false)}
                aria-label="Close Profile Setup"
                data-tip-title="Close Window"
                data-tip="Close this profile dialog without saving unsaved edits."
              >
                ×
              </button>
            </Show>
          </div>

          <form class="nt98-modal-body" onSubmit={handleSave}>
            {/* Friendly Welcome Intro */}
            <div
              class="win98-inset"
              style={{
                padding: '10px 12px',
                'background-color': 'var(--nt98-ui-bg, #060606)',
                color: 'var(--nt98-ui-text, #dedede)',
                'font-size': '12px',
                'line-height': '1.45',
              }}
            >
              <strong style={{ color: 'var(--nt98-ui-text, #dedede)' }}>
                No email or account registration required.
              </strong>{' '}
              <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                Your profile and encryption keys stay strictly on your device. Choose how friends see
                you in chat and voice rooms.
              </span>
            </div>

            {/* Profile Fields */}
            <div
              class="nt98-fieldset"
              style={{
                'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                display: 'flex',
                'flex-direction': 'column',
                gap: '10px',
              }}
            >
              <div
                class="nt98-fieldset-title"
                style={{ color: 'var(--nt98-ui-text, #dedede)', 'margin-bottom': '2px' }}
              >
                1. Your Name &amp; Handle
              </div>

              {/* Display Name */}
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                <label
                  for="nt98-profile-display-name"
                  style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)', 'font-weight': '700' }}
                >
                  Display Name
                </label>
                <input
                  id="nt98-profile-display-name"
                  type="text"
                  class="nt98-text-input win98-inset"
                  style={{
                    color: 'var(--nt98-ui-text, #dedede)',
                    padding: '6px 8px',
                    'font-size': '13px',
                  }}
                  maxLength={32}
                  value={displayName()}
                  onInput={(e) => handleDisplayNameInput(e.currentTarget.value)}
                  placeholder="Alex"
                  autofocus
                  data-tip-title="Display Name"
                  data-tip="The friendly name shown on your profile card and voice room badge."
                />
                <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                  Shown on your profile card and voice rooms (e.g. &quot;Alex&quot; or &quot;Sam K.&quot;).
                </span>
              </div>

              {/* Username @handle */}
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                <label
                  for="nt98-profile-handle"
                  style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)', 'font-weight': '700' }}
                >
                  Username (@handle)
                </label>
                <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
                  <span
                    style={{
                      color: avatarColor(),
                      'font-weight': '700',
                      'font-size': '14px',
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
                      color: 'var(--nt98-ui-text, #dedede)',
                      padding: '6px 8px',
                      'font-size': '13px',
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
                      'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
                      color: 'var(--nt98-ui-muted, #8a8a8a)',
                    }}
                  >
                    @{cleanHandle()}
                  </span>
                </div>
                <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                  Automatically formatted to lowercase letters, digits, and underscores (a–z, 0–9, _).
                </span>
              </div>

              {/* Status Message */}
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                <label
                  for="nt98-profile-status"
                  style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)', 'font-weight': '700' }}
                >
                  Status Message
                </label>
                <input
                  id="nt98-profile-status"
                  type="text"
                  class="nt98-text-input win98-inset"
                  style={{
                    color: 'var(--nt98-ui-text, #dedede)',
                    padding: '6px 8px',
                    'font-size': '12px',
                  }}
                  maxLength={60}
                  value={statusText()}
                  onInput={(e) => setStatusText(e.currentTarget.value)}
                  placeholder="Ready to squad up"
                  data-tip-title="Status Message"
                  data-tip="Optional short note displayed under your name in the sidebar profile dock."
                />
                <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                  Optional short tagline visible beneath your name (e.g. &quot;Ready to squad up&quot;).
                </span>
              </div>

              {/* Name Color Swatch Picker */}
              <div style={{ display: 'flex', 'flex-direction': 'column', gap: '5px' }}>
                <span
                  style={{ 'font-size': '12px', color: 'var(--nt98-ui-text, #dedede)', 'font-weight': '700' }}
                >
                  Name Color
                </span>
                <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <For each={PROFILE_COLOR_SWATCHES}>
                    {(swatch) => {
                      const selected = () =>
                        avatarColor().toLowerCase() === swatch.hex.toLowerCase();
                      return (
                        <button
                          type="button"
                          class={`win98-btn ${selected() ? 'is-active' : ''}`}
                          style={{
                            padding: '5px 8px',
                            border: selected()
                              ? `1px solid ${swatch.hex}`
                              : '1px solid var(--nt98-ui-bevel-hi, #383838)',
                            color: selected()
                              ? 'var(--nt98-ui-text, #dedede)'
                              : 'var(--nt98-ui-muted, #8a8a8a)',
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
                            }}
                          />
                          <span>{swatch.name.split(' ').slice(-1)[0]}</span>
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
                'background-color': 'var(--nt98-ui-panel, #0c0c0c)',
                'border-color': 'var(--nt98-ui-bevel-hi, #383838)',
              }}
            >
              <div
                class="nt98-fieldset-title"
                style={{ color: 'var(--nt98-ui-text, #dedede)', 'margin-bottom': '8px' }}
              >
                2. Live Preview
              </div>

              <div
                style={{
                  display: 'grid',
                  'grid-template-columns': 'repeat(auto-fit, minmax(230px, 1fr))',
                  gap: '8px',
                }}
              >
                {/* Chat Message Preview */}
                <div
                  class="win98-inset"
                  style={{
                    padding: '10px',
                    'background-color': 'var(--nt98-ui-bg, #060606)',
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                  }}
                >
                  <span style={{ 'font-size': '10px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                    CHAT MESSAGE PREVIEW
                  </span>
                  <div
                    style={{
                      'font-size': '13px',
                      'line-height': '1.45',
                      color: 'var(--nt98-ui-text, #dedede)',
                    }}
                  >
                    <span style={{ color: 'var(--nt98-ui-muted, #8a8a8a)' }}>[14:32:09]</span>{' '}
                    <strong style={{ color: avatarColor() }}>&lt;@{cleanHandle()}&gt;</strong>{' '}
                    <span>Hello world!</span>{' '}
                    <span
                      style={{
                        'font-size': '10px',
                        color: 'var(--nt98-status-accent, #2bd968)',
                      }}
                    >
                      ✓ 14:32:10
                    </span>
                  </div>
                </div>

                {/* Sidebar Profile Card Preview */}
                <div
                  class="win98-outset-thin"
                  style={{
                    padding: '8px 10px',
                    'background-color': 'var(--nt98-ui-gunmetal, #161616)',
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
                      'background-color': 'var(--nt98-ui-bg, #060606)',
                      border: `2px solid ${avatarColor()}`,
                      color: avatarColor(),
                      'font-weight': '700',
                      'font-size': '13px',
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
                        'font-size': '12px',
                        'font-weight': '700',
                        color: 'var(--nt98-ui-text, #dedede)',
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
                          'font-size': '10px',
                          color: 'var(--nt98-status-accent, #2bd968)',
                          'font-weight': '700',
                        }}
                      >
                        ● Online
                      </span>
                    </div>
                    <div style={{ 'font-size': '11px', color: avatarColor() }}>
                      @{cleanHandle()}
                    </div>
                    <div
                      style={{
                        'font-size': '10px',
                        color: 'var(--nt98-ui-muted, #8a8a8a)',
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
                  <strong>[CHECK INPUT]</strong> {err()}
                </div>
              )}
            </Show>

            {/* Collapsible Identity Backup Restore */}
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
                onClick={() => setRestoreOpen((v) => !v)}
                data-tip-title="Restore Identity Backup"
                data-tip="Expand to import an existing AGORA98 identity backup JSON file from another device."
              >
                <span>Already have an Identity Backup JSON? Restore Here</span>
                <span>{restoreOpen() ? '▲ Hide' : '▼ Expand'}</span>
              </button>

              <Show when={restoreOpen()}>
                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '6px',
                    'margin-top': '8px',
                  }}
                >
                  <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                    <label
                      class="win98-btn"
                      data-tip-title="Load Backup File"
                      data-tip="Pick an exported agora98-identity.json file from your computer."
                    >
                      <span>[Load .json File]</span>
                      <input
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={(e) => void handleRestoreFileChange(e.currentTarget.files?.[0])}
                      />
                    </label>
                    <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                      or paste your exported JSON below:
                    </span>
                  </div>

                  <textarea
                    class="nt98-text-input win98-inset"
                    rows={3}
                    spellcheck={false}
                    style={{
                      width: '100%',
                      color: 'var(--nt98-ui-text, #dedede)',
                      resize: 'vertical',
                      'font-size': '11px',
                    }}
                    value={restoreJson()}
                    onInput={(e) => setRestoreJson(e.currentTarget.value)}
                    placeholder='{"displayName":"Alex","handle":"alex","publicKeyHex":"...","secretSeedHex":"..."}'
                    data-tip-title="Identity Backup JSON"
                    data-tip="Paste the full JSON contents exported from Settings -> My Profile."
                  />

                  <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      onClick={handleRestoreBackup}
                      data-tip-title="Apply Identity Backup"
                      data-tip="Verify and restore your profile name, handle, and Ed25519 keys from the JSON above."
                    >
                      [Restore Identity Backup]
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

            {/* Footer Action Buttons */}
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'padding-top': '4px',
                'flex-wrap': 'wrap',
              }}
            >
              <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted, #8a8a8a)' }}>
                You can change your name, handle, or color anytime in Settings.
              </span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <Show when={hasCompletedProfileSetup()}>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => setProfileSetupModalOpen(false)}
                    data-tip-title="Cancel"
                    data-tip="Discard changes and return to the app."
                  >
                    [Cancel]
                  </button>
                </Show>
                <button
                  type="submit"
                  class="win98-btn win98-btn-green"
                  style={{ padding: '6px 14px', 'font-weight': '700' }}
                  data-tip-title="Save Profile"
                  data-tip="Save your display name, @handle, status, and color locally and continue."
                >
                  {hasCompletedProfileSetup()
                    ? '[Save Profile Changes]'
                    : '[Save Profile & Continue ->]'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </Show>
  );
};
