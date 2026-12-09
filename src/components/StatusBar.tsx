import { type Component, Show } from 'solid-js';
import { installOrDownloadUpdate } from '../bridge/autoUpdater';
import {
  hoverStatusHint,
  offlineServerMembers,
  onlineServerMembers,
  openSettingsModal,
  relayStatus,
  runtimeTelemetry,
  setHoverStatusHint,
  uiScale,
  updateCheckState,
  webrtcStats,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

export const StatusBar: Component = () => {
  const relayLabel = () => {
    const st = relayStatus();
    if (st.mode === 'LIVE') {
      const p2p = webrtcStats().connectedPeers;
      return p2p > 0 ? `Cloud Relay Connected · ${p2p} P2P` : 'Cloud Relay Connected';
    }
    return 'Offline / Local Mode';
  };

  const onlineCount = () => onlineServerMembers().length;
  const totalCount = () => onlineServerMembers().length + offlineServerMembers().length;
  const scalePct = () => Math.round(uiScale() * 100);
  const updateCheckResult = updateCheckState;

  const handleInstallReadyUpdate = async (e: MouseEvent) => {
    e.stopPropagation();
    openSettingsModal('updates');
    const info = updateCheckResult();
    if (!info?.updateAvailable) return;
    let feedback: { ok: boolean; verifiedSha256: boolean; actionTaken: string };
    try {
      const res = await installOrDownloadUpdate(info);
      feedback = {
        ok: Boolean(res.ok),
        verifiedSha256: Boolean(res.verifiedSha256),
        actionTaken: res.actionTaken,
      };
    } catch (err) {
      feedback = {
        ok: false,
        verifiedSha256: false,
        actionTaken: err instanceof Error ? err.message : 'Update verification or download failed.',
      };
    }
    if (!feedback.ok) {
      setHoverStatusHint(`Update blocked: ${feedback.actionTaken}`);
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent('nt98:update-install-feedback', { detail: feedback }),
      );
    }
  };

  return (
    <footer class="nt98-statusbar" aria-label="Status Bar">
      {/* 1. Cloud Relay Status */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
        role="button"
        tabIndex={0}
        onClick={() => openSettingsModal('network')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openSettingsModal('network');
          }
        }}
        data-tip-title="Relay Connection Status"
        data-tip={
          relayStatus().mode === 'LIVE'
            ? `Connected to zero-plaintext relay (${relayStatus().baseUrl ?? 'Cloud Relay'}). Click to open Relay & Network settings.`
            : 'Not connected to a relay right now. Click to open Relay & Network settings.'
        }
      >
        <span
          class={`nt98-dot ${relayStatus().mode === 'LIVE' ? 'is-online' : 'is-warn'}`}
          aria-hidden="true"
        />
        <span class="nt98-ellipsis">{relayLabel()}</span>
      </div>

      {/* 2. Live Hover Hint */}
      <div
        class="nt98-status-cell win98-inset-panel"
        style={{ color: 'var(--nt98-ui-muted)' }}
      >
        <span class="nt98-ellipsis">{hoverStatusHint()}</span>
      </div>

      {/* 2b. Live Presence Count */}
      <div
        class="nt98-status-cell win98-inset-panel"
        data-tip-title="Server Members"
        data-tip={`${onlineCount()} online · ${offlineServerMembers().length} offline (${totalCount()} known members in this server's persistent directory).`}
      >
        <span class={`nt98-dot ${onlineCount() > 0 ? 'is-online' : ''}`} aria-hidden="true" />
        <span class="nt98-ellipsis">
          {onlineCount()} online
          {totalCount() > onlineCount() ? ` / ${totalCount()}` : ''}
        </span>
      </div>

      {/* 3. Lightweight RAM / CPU & UI Scale Readout */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
        role="button"
        tabIndex={0}
        onClick={() => openSettingsModal('gaming')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openSettingsModal('gaming');
          }
        }}
        data-tip-title="Performance Footprint"
        data-tip={`AGORA98 stays ultra-lightweight while gaming (UI Scale: ${scalePct()}%). Click to open Gaming & Performance settings.`}
      >
        <span class="nt98-ellipsis">
          RAM {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB · CPU{' '}
          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
          {scalePct() !== 100 ? ` · ${scalePct()}%` : ''}
        </span>
      </div>

      {/* 4. Version Pill / mIRC-style Ready Update Install Prompt */}
      <Show
        when={updateCheckResult()?.updateAvailable}
        fallback={
          <div
            class="nt98-status-cell win98-inset-panel nt98-status-clickable nt98-version-pill"
            role="button"
            tabIndex={0}
            onClick={() => openSettingsModal('updates')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openSettingsModal('updates');
              }
            }}
            data-tip-title={`AGORA98 v${APP_VERSION}`}
            data-tip="Click to check for updates or view release notes."
          >
            <span class="nt98-ellipsis" style={{ color: 'var(--nt98-ui-text)', 'font-weight': '700' }}>
              v{APP_VERSION}
            </span>
          </div>
        }
      >
        <div
          class="nt98-status-cell win98-inset-panel"
          data-tip-title={`AGORA98 v${APP_VERSION}`}
          data-tip={`Update v${updateCheckResult()?.latestVersion} ready! Click to verify SHA-256 and install.`}
        >
          <button
            type="button"
            class="win98-btn win98-btn-green nt98-tile-btn nt98-update-pill"
            data-testid="nt98-statusbar-update-install"
            style={{ 'min-width': 0, 'max-width': '100%' }}
            onClick={(e) => void handleInstallReadyUpdate(e)}
            aria-label={`Update v${updateCheckResult()?.latestVersion ?? APP_VERSION} Ready — Install`}
          >
            <span class="nt98-ellipsis">
              Update v{updateCheckResult()?.latestVersion ?? APP_VERSION} Ready — Install
            </span>
          </button>
        </div>
      </Show>
    </footer>
  );
};
