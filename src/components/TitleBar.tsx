import { type Component, Show } from 'solid-js';
import {
  activeChannel,
  activeDmId,
  activeServer,
  dmThreads,
  openGettingStartedModal,
  openSettingsModal,
  toggleTraySuspension,
  traySuspended,
  updateCheckState,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

export const TitleBar: Component = () => {
  const dmPeer = () => {
    const id = activeDmId();
    return id ? dmThreads().find((t) => t.id === id) : undefined;
  };

  const toggleMaximize = () => {
    if (typeof document === 'undefined') return;
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else {
      void document.exitFullscreen?.().catch(() => undefined);
    }
  };

  return (
    <header class="nt98-titlebar" data-tauri-drag-region>
      <div class="nt98-titlebar-left" data-tauri-drag-region>
        <span class="nt98-pixel-icon" aria-hidden="true">
          98
        </span>
        <span class="nt98-titlebar-title" data-tauri-drag-region>
          AGORA98
        </span>
        <span class="nt98-titlebar-channel" data-tauri-drag-region>
          <Show
            when={dmPeer()}
            fallback={
              <>
                — {activeServer().name || 'No server'}
                {activeChannel()?.name ? ` / #${activeChannel().name}` : ''}
              </>
            }
          >
            {(t) => <>— Direct Message @{t().peerHandle}</>}
          </Show>
        </span>
      </div>

      <div class="nt98-titlebar-right">
        <Show when={updateCheckState()?.updateAvailable}>
          <button
            type="button"
            class="nt98-update-pill"
            onClick={() => openSettingsModal('updates')}
            data-tip-title="New Version Available"
            data-tip={`AGORA98 v${updateCheckState()?.latestVersion} is ready. Click to view release notes and install in 1 click.`}
          >
            [Update Available: v{updateCheckState()?.latestVersion}]
          </button>
        </Show>

        <button
          type="button"
          class="nt98-version-pill"
          onClick={() => openSettingsModal('updates')}
          data-tip-title={`AGORA98 v${APP_VERSION}`}
          data-tip="View app version, check for updates on GitHub Releases, or read what is new."
        >
          v{APP_VERSION}
        </button>

        <button
          type="button"
          class="win98-btn"
          onClick={() => openGettingStartedModal('create')}
          data-tip-title="Quick Start Guide"
          data-tip="Create a server, join a friend with an invite code, or run 1-click setup & downloads."
        >
          ? Quick Guide
        </button>

        <button
          type="button"
          class="win98-btn nt98-caption-btn"
          onClick={() => void toggleTraySuspension()}
          aria-label="Minimize to Gaming Tray"
          data-tip-title={traySuspended() ? 'Restore Window' : 'Minimize to Gaming Tray'}
          data-tip="Pauses UI rendering to 0.0% GPU while keeping voice and encrypted messages active."
        >
          _
        </button>

        <button
          type="button"
          class="win98-btn nt98-caption-btn"
          onClick={toggleMaximize}
          aria-label="Maximize Window"
          data-tip-title="Toggle Fullscreen"
          data-tip="Expand AGORA98 to fill your screen or return to windowed mode."
        >
          □
        </button>

        <button
          type="button"
          class="win98-btn nt98-caption-btn win98-btn-danger"
          onClick={() => void toggleTraySuspension()}
          aria-label="Hide to Tray"
          data-tip-title="Hide to System Tray"
          data-tip="Minimizes AGORA98 to background low-memory mode without disconnecting."
        >
          ×
        </button>
      </div>
    </header>
  );
};
