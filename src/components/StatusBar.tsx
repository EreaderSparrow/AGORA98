import type { Component } from 'solid-js';
import {
  hoverStatusHint,
  offlineServerMembers,
  onlineServerMembers,
  openSettingsModal,
  relayStatus,
  runtimeTelemetry,
  setRelayModalOpen,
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

  return (
    <footer class="nt98-statusbar" aria-label="Status Bar">
      {/* 1. Cloud Relay Status */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
        role="button"
        tabIndex={0}
        onClick={() => setRelayModalOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setRelayModalOpen(true);
          }
        }}
        data-tip-title="Relay Connection Status"
        data-tip={
          relayStatus().mode === 'LIVE'
            ? `Connected to zero-plaintext relay (${relayStatus().baseUrl ?? 'Cloud Relay'}). Click to copy invites or change relay.`
            : 'Not connected to a relay right now. Click to reconnect to the built-in Cloud Relay or self-host.'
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
          {webrtcStats().connectedPeers > 0 ? ` · ${webrtcStats().connectedPeers} P2P` : ''}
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

      {/* 4. Clickable Version Pill */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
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
        data-tip={
          updateCheckState()?.updateAvailable
            ? `Update v${updateCheckState()?.latestVersion} available! Click to download and install.`
            : 'Click to check for updates or view release notes.'
        }
      >
        <span
          style={{
            color: updateCheckState()?.updateAvailable
              ? 'var(--nt98-status-accent)'
              : 'var(--nt98-ui-text)',
            'font-weight': '700',
          }}
        >
          v{APP_VERSION}
          {updateCheckState()?.updateAvailable ? ' • Update' : ''}
        </span>
      </div>
    </footer>
  );
};
