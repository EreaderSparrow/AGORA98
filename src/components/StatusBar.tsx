import type { Component } from 'solid-js';
import {
  hoverStatusHint,
  openSettingsModal,
  presenceRoster,
  relayStatus,
  runtimeTelemetry,
  setRelayModalOpen,
  updateCheckState,
  webrtcStats,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

export const StatusBar: Component = () => {
  const relayLabel = () => {
    const st = relayStatus();
    if (st.mode === 'LIVE') {
      const p2p = webrtcStats().connectedPeers;
      return p2p > 0
        ? `Cloud Relay Connected · ${p2p} P2P`
        : 'Cloud Relay Connected';
    }
    return 'Offline / Local Mode';
  };

  const onlineCount = () => presenceRoster().filter((m) => m.online).length;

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
        <span>{relayLabel()}</span>
      </div>

      {/* 2. Live Hover Hint */}
      <div
        class="nt98-status-cell win98-inset-panel"
        style={{ color: 'var(--nt98-ui-muted)' }}
      >
        <span>{hoverStatusHint()}</span>
      </div>

      {/* 2b. Live Presence Count */}
      <div
        class="nt98-status-cell win98-inset-panel"
        data-tip-title="Members Online"
        data-tip="How many people in this server are currently online (synced live with everyone else's presence heartbeat)."
      >
        <span class={`nt98-dot ${onlineCount() > 0 ? 'is-online' : ''}`} aria-hidden="true" />
        <span>
          {onlineCount()} online
          {webrtcStats().connectedPeers > 0 ? ` · ${webrtcStats().connectedPeers} P2P` : ''}
        </span>
      </div>

      {/* 3. Lightweight RAM / CPU Readout */}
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
        data-tip="AGORA98 stays ultra-lightweight while gaming. Click to open Gaming & Performance settings."
      >
        <span>
          RAM {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB · CPU{' '}
          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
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
