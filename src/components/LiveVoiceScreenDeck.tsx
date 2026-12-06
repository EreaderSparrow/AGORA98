import { type Component, For, Show, createEffect, createMemo } from 'solid-js';
import {
  activeChannel,
  epochSoakActive,
  leaveVoiceRoom,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  remoteScreenPeers,
  remoteVoicePeers,
  rotateCurrentChannelEpoch,
  runtimeTelemetry,
  stopUncappedScreenShare,
  toggleFiveSecondEpochSoak,
  toggleVoiceDeafen,
  toggleVoiceMonitor,
} from '../state/consoleStore';

function levelToPct(linear: number): number {
  if (linear <= 1e-5) return 0;
  const db = 20 * Math.log10(linear);
  return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)));
}

export const LiveVoiceScreenDeck: Component = () => {
  let videoRef: HTMLVideoElement | undefined;

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));
  const remoteScreenList = createMemo(() => Object.values(remoteScreenPeers()));

  const isVisible = createMemo(
    () =>
      liveVoiceStats().active ||
      liveScreenStats().active ||
      remoteVoiceList().length > 0 ||
      remoteScreenList().length > 0,
  );

  createEffect(() => {
    const stream = liveScreenStream();
    if (videoRef) {
      videoRef.srcObject = stream;
      if (stream) {
        void videoRef.play().catch(() => undefined);
      }
    }
  });

  return (
    <Show when={isVisible()}>
      <section class="nt98-media-deck win98-inset" aria-label="Live SFrame Voice and Uncapped Screen Share Deck">
        {/* Header Bar */}
        <div class="nt98-media-deck-header">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
            <strong style={{ color: 'var(--nt98-accent-amber)' }}>
              LIVE SFRAME MEDIA DECK [RFC 9605 AES-128-GCM]
            </strong>
            <span class="nt98-badge nt98-badge-green">
              3-Epoch Ring: [{runtimeTelemetry().sframe_key_ring_epochs.map((e) => `E#${e}`).join(', ')}]
            </span>
            <span class="nt98-badge">Channel #{activeChannel().name}</span>
          </div>

          <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
            <button
              type="button"
              class={`win98-btn ${epochSoakActive() ? 'win98-btn-amber is-active' : 'win98-btn-green'}`}
              onClick={toggleFiveSecondEpochSoak}
              title="Rotate MLS Epoch every 5 seconds while SFrame voice/screen stays glitch-free via [E, E-1, E-2] ring"
            >
              {epochSoakActive() ? '[5s EPOCH SOAK: ON]' : '[5s MLS EPOCH SOAK]'}
            </button>
            <button
              type="button"
              class="win98-btn"
              onClick={() => void rotateCurrentChannelEpoch(true)}
              title="Commit single live MLS Epoch rotation now"
            >
              [ROTATE E#{activeChannel().mlsEpoch + 1}]
            </button>
          </div>
        </div>

        <div class="nt98-media-deck-grid">
          {/* 48kHz WebAudio Voice DSP + Stereo VU Meter */}
          <Show when={liveVoiceStats().active || remoteVoiceList().length > 0}>
            <div class="nt98-media-pane win98-outset-thin">
              <div class="nt98-media-pane-top">
                <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <span class="nt98-badge nt98-badge-green">
                    VOICE {liveVoiceStats().active ? liveVoiceStats().source : 'RX-ONLY'}
                  </span>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-text-silver)' }}>
                    {liveVoiceStats().sampleRate} Hz ({liveVoiceStats().ctxState}) | Gate:{' '}
                    <strong
                      style={{
                        color: liveVoiceStats().gateOpen
                          ? 'var(--nt98-accent-green)'
                          : 'var(--nt98-text-muted)',
                      }}
                    >
                      {liveVoiceStats().gateOpen ? 'OPEN' : 'GATED'}
                    </strong>{' '}
                    | AGC: {liveVoiceStats().gainDb >= 0 ? '+' : ''}
                    {liveVoiceStats().gainDb.toFixed(1)} dB
                  </span>
                </div>

                <Show when={liveVoiceStats().active}>
                  <div style={{ display: 'flex', gap: '4px' }}>
                    <button
                      type="button"
                      class={`win98-btn ${liveVoiceStats().monitor ? 'win98-btn-amber is-active' : ''}`}
                      onClick={toggleVoiceMonitor}
                    >
                      {liveVoiceStats().monitor ? '[MON: ON]' : '[MON: OFF]'}
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${liveVoiceStats().deafened ? 'win98-btn-danger is-active' : ''}`}
                      onClick={toggleVoiceDeafen}
                    >
                      {liveVoiceStats().deafened ? '[DEAFENED]' : '[AUDIO: ON]'}
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-danger"
                      onClick={() => void leaveVoiceRoom()}
                    >
                      [LEAVE]
                    </button>
                  </div>
                </Show>
              </div>

              <Show when={liveVoiceStats().active}>
                <div class="nt98-vu-stack">
                  <div class="nt98-vu-row">
                    <span class="nt98-vu-label">L</span>
                    <div class="nt98-vu-track">
                      <div
                        class="nt98-vu-fill"
                        style={{ width: `${levelToPct(liveVoiceStats().rmsL)}%` }}
                      />
                      <div
                        class="nt98-vu-peak"
                        style={{ left: `${Math.min(98, levelToPct(liveVoiceStats().peakL))}%` }}
                      />
                    </div>
                  </div>
                  <div class="nt98-vu-row">
                    <span class="nt98-vu-label">R</span>
                    <div class="nt98-vu-track">
                      <div
                        class="nt98-vu-fill"
                        style={{ width: `${levelToPct(liveVoiceStats().rmsR)}%` }}
                      />
                      <div
                        class="nt98-vu-peak"
                        style={{ left: `${Math.min(98, levelToPct(liveVoiceStats().peakR))}%` }}
                      />
                    </div>
                  </div>
                </div>
              </Show>

              <div class="nt98-media-meta-line">
                <span>
                  SFrame Voice TX: <strong style={{ color: 'var(--nt98-accent-green)' }}>{liveVoiceStats().txPackets}</strong> | RX:{' '}
                  <strong style={{ color: 'var(--nt98-accent-amber)' }}>{liveVoiceStats().rxPackets}</strong> pkts
                </span>
                <span style={{ color: 'var(--nt98-text-muted)' }}>{liveVoiceStats().note}</span>
              </div>

              <Show when={remoteVoiceList().length > 0}>
                <div class="nt98-remote-voice-list">
                  <For each={remoteVoiceList()}>
                    {(peer) => (
                      <div class="nt98-vu-row">
                        <span style={{ 'min-width': '72px', color: 'var(--nt98-accent-green)', 'font-size': '10px' }}>
                          @{peer.handle}
                        </span>
                        <div class="nt98-vu-track">
                          <div class="nt98-vu-fill is-amber" style={{ width: `${levelToPct(peer.rms)}%` }} />
                        </div>
                        <span style={{ 'font-size': '10px', color: 'var(--nt98-text-muted)', 'min-width': '54px', 'text-align': 'right' }}>
                          {peer.rxPackets} rx
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          {/* Local & Remote Uncapped Screen Share Preview */}
          <Show when={liveScreenStats().active || remoteScreenList().length > 0}>
            <div class="nt98-media-pane win98-outset-thin">
              <Show when={liveScreenStats().active}>
                <div class="nt98-media-pane-top">
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <span class="nt98-badge nt98-badge-amber">
                      {liveScreenStats().source === 'DISPLAY' ? 'LIVE DISPLAY' : '240FPS CANVAS'}
                    </span>
                    <span style={{ 'font-size': '11px', color: 'var(--nt98-text-silver)' }}>
                      {liveScreenStats().width}×{liveScreenStats().height} @{' '}
                      <strong style={{ color: 'var(--nt98-accent-green)' }}>
                        {liveScreenStats().measuredFps.toFixed(1)}
                      </strong>
                      /{liveScreenStats().targetFps} FPS | {liveScreenStats().bitrateKbps} kbps ({liveScreenStats().codecLabel})
                    </span>
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    onClick={() => void stopUncappedScreenShare()}
                  >
                    [STOP SHARE]
                  </button>
                </div>

                <div class="nt98-screen-preview-row">
                  <video
                    ref={videoRef}
                    class="nt98-screen-video"
                    autoplay
                    muted
                    playsinline
                  />
                  <div class="nt98-screen-hud">
                    <div>
                      SFrame Encrypted Frames:{' '}
                      <strong style={{ color: 'var(--nt98-accent-green)' }}>
                        {liveScreenStats().sframeFrames}
                      </strong>
                    </div>
                    <div>
                      MLS Epoch: <strong style={{ color: 'var(--nt98-accent-amber)' }}>E#{activeChannel().mlsEpoch}</strong>
                    </div>
                    <div style={{ color: 'var(--nt98-text-muted)', 'font-size': '10px' }}>
                      {liveScreenStats().note}
                    </div>
                  </div>
                </div>
              </Show>

              <Show when={remoteScreenList().length > 0}>
                <div class="nt98-remote-screens">
                  <For each={remoteScreenList()}>
                    {(peer) => (
                      <div class="nt98-remote-screen-card">
                        <img
                          src={peer.url}
                          alt={`SFrame decrypted screen from @${peer.handle}`}
                          class="nt98-screen-video"
                        />
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-accent-green)' }}>
                          @{peer.handle} [SFrame RX: {peer.frames} frames]
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      </section>
    </Show>
  );
};
