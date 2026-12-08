import { type Component, Show } from 'solid-js';
import {
  ipcCloseCurrentWindow,
  ipcMinimizeWindow,
  ipcQuitApplication,
  ipcToggleMaximizeWindow,
  isMacOsPlatform,
  isTauriRuntime,
} from '../bridge/tauriIpc';
import {
  activeChannel,
  activeDmId,
  activeNavMode,
  activeServer,
  closeToTrayEnabled,
  dmThreads,
  homeSubView,
  openGettingStartedModal,
  openSettingsModal,
  toggleTraySuspension,
  traySuspended,
  updateCheckState,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

export const TitleBar: Component = () => {
  const isMac = isMacOsPlatform();
  const isTauri = isTauriRuntime();
  const isMacNativeTauri = isMac && isTauri;
  const isMacBrowser = isMac && !isTauri;

  const dmPeer = () => {
    const id = activeDmId();
    return id ? dmThreads().find((t) => t.id === id) : undefined;
  };

  const homeLabel = () => {
    const sub = homeSubView();
    if (sub === 'friends') return 'Home / Friends';
    if (sub === 'dms') return 'Home / Direct Messages';
    return 'Home / Profile';
  };

  const handleMinimize = () => {
    void ipcMinimizeWindow();
  };

  const handleMaximize = () => {
    void ipcToggleMaximizeWindow();
  };

  const handleClose = () => {
    if (closeToTrayEnabled()) {
      void (async () => {
        // In native Tauri (Windows, macOS, Linux), trigger WindowEvent::CloseRequested
        // so Rust hides the window cleanly to the System Tray without freezing on the taskbar.
        const handledNatively = await ipcCloseCurrentWindow();
        if (!handledNatively) {
          if (!traySuspended()) {
            await toggleTraySuspension();
          }
          await ipcMinimizeWindow();
        }
      })();
      return;
    }
    void ipcQuitApplication();
  };

  return (
    <header
      class={`nt98-titlebar ${isMacNativeTauri ? 'is-macos-tauri' : ''} ${
        isMacBrowser ? 'is-macos-browser' : ''
      }`}
      data-tauri-drag-region
      onDblClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button')) return;
        handleMaximize();
      }}
    >
      <div class="nt98-titlebar-left" data-tauri-drag-region>
        {/* macOS Browser: crisp inline SVG traffic lights (zero CSS border-radius!) */}
        <Show when={isMacBrowser}>
          <div class="nt98-macos-lights" role="group" aria-label="Window Controls">
            <button
              type="button"
              class="nt98-macos-light-btn"
              onClick={handleClose}
              aria-label={closeToTrayEnabled() ? 'Minimize to Tray' : 'Quit AGORA98'}
              data-tip-title={closeToTrayEnabled() ? 'Hide to Tray' : 'Quit AGORA98'}
              data-tip={
                closeToTrayEnabled()
                  ? 'Minimizes AGORA98 to background Gaming Tray mode (Close-to-Tray enabled).'
                  : 'Exit AGORA98 cleanly and close the application.'
              }
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="5.5" fill="#ff5f57" stroke="#e0443e" stroke-width="0.7" />
              </svg>
            </button>
            <button
              type="button"
              class="nt98-macos-light-btn"
              onClick={handleMinimize}
              aria-label="Minimize Window"
              data-tip-title="Minimize Window"
              data-tip="Minimize the AGORA98 window."
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="5.5" fill="#febc2e" stroke="#d89e24" stroke-width="0.7" />
              </svg>
            </button>
            <button
              type="button"
              class="nt98-macos-light-btn"
              onClick={handleMaximize}
              aria-label="Toggle Fullscreen"
              data-tip-title="Toggle Fullscreen"
              data-tip="Expand AGORA98 to fill your screen or return to windowed mode."
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <circle cx="6" cy="6" r="5.5" fill="#28c840" stroke="#1aab29" stroke-width="0.7" />
              </svg>
            </button>
          </div>
        </Show>

        <span class="nt98-pixel-icon" aria-hidden="true" data-tauri-drag-region>
          98
        </span>
        <span class="nt98-titlebar-title" data-tauri-drag-region>
          AGORA98
        </span>
        <span class="nt98-titlebar-channel" data-tauri-drag-region>
          <Show
            when={activeNavMode() === 'home'}
            fallback={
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
            }
          >
            <>— {homeLabel()}</>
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
            Update Available: v{updateCheckState()?.latestVersion}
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

        {/* Windows / Linux: classic right-side Win98 _ □ × buttons (hidden on macOS) */}
        <Show when={!isMac}>
          <button
            type="button"
            class="win98-btn nt98-caption-btn"
            onClick={handleMinimize}
            aria-label="Minimize Window"
            data-tip-title="Minimize Window"
            data-tip="Minimize the AGORA98 window to your taskbar."
          >
            _
          </button>

          <button
            type="button"
            class="win98-btn nt98-caption-btn"
            onClick={handleMaximize}
            aria-label="Maximize Window"
            data-tip-title="Maximize / Restore Window"
            data-tip="Expand AGORA98 to fill your screen or return to windowed mode."
          >
            □
          </button>

          <button
            type="button"
            class="win98-btn nt98-caption-btn win98-btn-danger"
            onClick={handleClose}
            aria-label={closeToTrayEnabled() ? 'Hide to System Tray' : 'Exit AGORA98'}
            data-tip-title={closeToTrayEnabled() ? 'Hide to System Tray' : 'Exit AGORA98'}
            data-tip={
              closeToTrayEnabled()
                ? 'Minimizes AGORA98 to background Gaming Tray mode without disconnecting (change in Settings -> Gaming).'
                : 'Exit AGORA98 cleanly and quit the application.'
            }
          >
            ×
          </button>
        </Show>
      </div>
    </header>
  );
};
