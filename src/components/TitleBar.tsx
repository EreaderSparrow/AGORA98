import { type Component, For } from 'solid-js';
import { KNOWN_HANDLES } from '../bridge/liveRelayClient';
import {
  activeChannel,
  activeServer,
  crispPixelMode,
  localHandle,
  localRole,
  openSecondPeerTab,
  relayStatus,
  runtimeTelemetry,
  selectHandleIdentity,
  setRelayModalOpen,
  toggleCrispPixelMode,
  toggleTraySuspension,
  traySuspended,
  webrtcStats,
} from '../state/consoleStore';

export const TitleBar: Component = () => {
  return (
    <header class="nt98-titlebar" data-tauri-drag-region>
      <div class="nt98-titlebar-left" data-tauri-drag-region>
        <span class="nt98-pixel-icon" aria-hidden="true">
          98
        </span>
        <span class="nt98-titlebar-title" data-tauri-drag-region>
          NT98.EXE — {activeServer().name} // #{activeChannel().name} [@{localHandle()} · {localRole()}]
        </span>
      </div>

      <div class="nt98-titlebar-right">
        <button
          type="button"
          class={`win98-btn ${relayStatus().mode === 'LIVE' ? 'win98-btn-green' : 'win98-btn-amber'}`}
          onClick={() => setRelayModalOpen(true)}
          title={
            relayStatus().mode === 'LIVE'
              ? `Connected to Blind Relay ${relayStatus().baseUrl} (${relayStatus().activeSubscribers} subs · ${webrtcStats().connectedPeers} WebRTC P2P) — click to configure`
              : `${relayStatus().lastError ?? 'Local simulator mode'} — click to configure Blind Relay & 256-bit Invites`
          }
        >
          {relayStatus().mode === 'LIVE'
            ? `${relayStatus().tls ? 'TLS ' : ''}LIVE E2EE :${relayStatus().portLabel} (${relayStatus().activeSubscribers}${webrtcStats().connectedPeers > 0 ? ` · ${webrtcStats().connectedPeers}P2P` : ''})`
            : 'LOCAL SIM MODE'}
        </button>

        <select
          class="nt98-handle-select"
          aria-label="Switch local identity handle"
          value={localHandle()}
          onChange={(e) => selectHandleIdentity(e.currentTarget.value)}
          title="Switch local E2EE identity (?handle=...)"
        >
          <For each={[...new Set([...KNOWN_HANDLES, localHandle()])]}>
            {(h) => <option value={h}>@{h}</option>}
          </For>
        </select>

        <button
          type="button"
          class="win98-btn win98-btn-green"
          onClick={() => openSecondPeerTab()}
          title="Open a 2nd browser tab with a distinct ?handle= identity for live multi-window E2EE testing"
        >
          [+2ND TAB]
        </button>

        <span class="nt98-badge nt98-badge-green" title="Gaming Resource Budget (<45 MB RAM / <0.5% CPU)">
          RSS {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB | CPU{' '}
          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
        </span>

        <button
          type="button"
          class={`win98-btn ${crispPixelMode() ? 'win98-btn-green is-active' : ''}`}
          onClick={toggleCrispPixelMode}
          title="Toggle Crisp Pixel Bitmap Rendering vs Subpixel Smoothed Font"
        >
          {crispPixelMode() ? 'PIXEL: CRISP' : 'PIXEL: SMOOTH'}
        </button>

        <button
          type="button"
          class={`win98-btn ${traySuspended() ? 'win98-btn-amber is-active' : ''}`}
          onClick={() => void toggleTraySuspension()}
          title="Simulate Gaming Minimize-to-Tray WebView Suspension (Drops WebView to 0 MB / 0% GPU)"
        >
          {traySuspended() ? 'RESUME WEBVIEW' : 'TRAY SUSPEND'}
        </button>

        <button
          type="button"
          class="win98-btn nt98-caption-btn"
          onClick={() => void toggleTraySuspension()}
          title="Minimize to System Tray (Suspend WebView)"
          aria-label="Minimize"
        >
          _
        </button>
        <button
          type="button"
          class="win98-btn nt98-caption-btn"
          title="Maximize Window"
          aria-label="Maximize"
        >
          □
        </button>
        <button
          type="button"
          class="win98-btn nt98-caption-btn win98-btn-danger"
          title="Close Window to Blind Daemon Tray"
          aria-label="Close"
        >
          ×
        </button>
      </div>
    </header>
  );
};
