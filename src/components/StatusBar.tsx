import type { Component } from 'solid-js';
import { isTauriRuntime } from '../bridge/tauriIpc';
import {
  activeChannel,
  ephemeralTransfers,
  keystrokeStats,
  liveScreenStats,
  liveVoiceStats,
  localHandle,
  localRole,
  mediaTelemetry,
  relayStatus,
  runtimeTelemetry,
  setRelayModalOpen,
  webrtcStats,
} from '../state/consoleStore';

export const StatusBar: Component = () => {
  return (
    <footer class="nt98-statusbar" aria-label="System and Telemetry Status Bar">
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
        title="Click to configure Blind Relay Endpoint, WebRTC P2P Mesh & 256-Bit Server Invites"
      >
        <span
          style={{
            color:
              relayStatus().mode === 'LIVE'
                ? 'var(--nt98-accent-green)'
                : 'var(--nt98-accent-amber)',
            'font-weight': '700',
          }}
        >
          {relayStatus().mode === 'LIVE'
            ? `[${relayStatus().tls ? 'TLS' : 'LIVE'} E2EE RELAY :${relayStatus().portLabel}]`
            : '[LOCAL SIM MODE]'}
        </span>
        <span>
          @{localHandle()} ({localRole()}) | E#{activeChannel().mlsEpoch} | SFrame [
          {runtimeTelemetry().sframe_key_ring_epochs.join(',')}]
        </span>
      </div>

      <div class="nt98-status-cell win98-inset-panel">
        <span style={{ color: 'var(--nt98-accent-green)' }}>UDP</span>
        <span>
          ordered:{String(keystrokeStats().ordered)} maxRetransmits:
          {keystrokeStats().max_retransmits} | TX:{keystrokeStats().sent_datagrams} RX:
          {keystrokeStats().received_datagrams} DROP:{keystrokeStats().dropped_stale_datagrams}
        </span>
      </div>

      <div class="nt98-status-cell win98-inset-panel">
        <span style={{ color: 'var(--nt98-accent-amber)' }}>SFRAME</span>
        <span>
          {liveScreenStats().active
            ? `${liveScreenStats().width}x${liveScreenStats().height}@${liveScreenStats().measuredFps}fps (${liveScreenStats().sframeFrames}f)`
            : liveVoiceStats().active
              ? `48kHz ${liveVoiceStats().source} | TX:${liveVoiceStats().txPackets} RX:${liveVoiceStats().rxPackets}`
              : `${mediaTelemetry().opus_bitrate_kbps}k Opus [5ms] | Ready`}
        </span>
      </div>

      <div class="nt98-status-cell win98-inset-panel">
        <span>
          P2P: {ephemeralTransfers().length} | WebRTC: {webrtcStats().connectedPeers} | Cache:{' '}
          {runtimeTelemetry().zero_app_cache_bytes} B
        </span>
      </div>

      <div class="nt98-status-cell win98-inset-panel">
        <span style={{ color: 'var(--nt98-accent-green)' }}>
          {isTauriRuntime() ? 'TAURI-IPC' : 'WEBCRYPTO'}
        </span>
        <span>
          | {runtimeTelemetry().rss_memory_mb.toFixed(1)}MB (&lt;45MB) |{' '}
          {runtimeTelemetry().background_cpu_pct.toFixed(2)}% CPU
        </span>
      </div>
    </footer>
  );
};
