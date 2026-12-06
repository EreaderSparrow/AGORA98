import { type Component, For, Show, createEffect, createMemo } from 'solid-js';
import {
  deviceState,
  leaveVoiceRoom,
  liveScreenStats,
  liveScreenStream,
  liveVoiceStats,
  localCameraStream,
  openSettingsModal,
  remoteScreenPeers,
  remoteVoicePeers,
  stopUncappedScreenShare,
  toggleCameraActive,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleVoiceMonitor,
  userProfile,
} from '../state/consoleStore';

function levelToPct(linear: number): number {
  if (linear <= 1e-5) return 0;
  const db = 20 * Math.log10(linear);
  return Math.max(0, Math.min(100, Math.round(((db + 60) / 60) * 100)));
}

export const LiveVoiceScreenDeck: Component = () => {
  let screenVideoRef: HTMLVideoElement | undefined;
  let cameraVideoRef: HTMLVideoElement | undefined;

  const remoteVoiceList = createMemo(() => Object.values(remoteVoicePeers()));
  const remoteScreenList = createMemo(() => Object.values(remoteScreenPeers()));

  const isVisible = createMemo(
    () =>
      liveVoiceStats().active ||
      liveScreenStats().active ||
      localCameraStream() !== null ||
      remoteVoiceList().length > 0 ||
      remoteScreenList().length > 0,
  );

  createEffect(() => {
    const stream = liveScreenStream();
    if (screenVideoRef) {
      screenVideoRef.srcObject = stream;
      if (stream) {
        void screenVideoRef.play().catch(() => undefined);
      }
    }
  });

  createEffect(() => {
    const camStream = localCameraStream();
    if (cameraVideoRef) {
      cameraVideoRef.srcObject = camStream;
      if (camStream) {
        void cameraVideoRef.play().catch(() => undefined);
      }
    }
  });

  return (
    <Show when={isVisible()}>
      <section class="nt98-media-deck win98-inset" aria-label="Live Voice, Camera, and Screen Share">
        <div class="nt98-media-deck-header">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
            <span class="nt98-dot is-online" aria-hidden="true" />
            <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
              Active Voice &amp; Video
            </strong>
            <span class="nt98-badge">End-to-End Encrypted (SFrame)</span>
          </div>

          <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
            <button
              type="button"
              class="win98-btn"
              onClick={() => openSettingsModal('audio-video')}
              data-tip-title="Audio & Video Settings"
              data-tip="Switch your microphone, speakers, camera, or adjust input gain and noise suppression."
            >
              Devices &amp; Quality
            </button>
          </div>
        </div>

        <div class="nt98-media-deck-grid">
          {/* 1. Live Voice Tile */}
          <Show when={liveVoiceStats().active || remoteVoiceList().length > 0}>
            <div
              class={`nt98-media-pane ${
                liveVoiceStats().gateOpen && !deviceState().micMuted ? 'is-speaking' : ''
              }`}
            >
              <div class="nt98-media-pane-top">
                <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <span
                    class={`nt98-badge ${
                      liveVoiceStats().active && !deviceState().micMuted ? 'nt98-badge-green' : ''
                    }`}
                  >
                    Voice · {deviceState().micMuted ? 'Muted' : liveVoiceStats().source}
                  </span>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                    {liveVoiceStats().sampleRate / 1000} kHz ·{' '}
                    {deviceState().micMuted
                      ? 'Mic Muted'
                      : liveVoiceStats().gateOpen
                        ? 'Speaking'
                        : 'Quiet'}
                  </span>
                </div>

                <Show when={liveVoiceStats().active}>
                  <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
                    <button
                      type="button"
                      class={`win98-btn ${deviceState().micMuted ? 'win98-btn-danger is-active' : ''}`}
                      onClick={toggleMicMute}
                      data-tip-title="Toggle Microphone"
                      data-tip="Mute or unmute your microphone in this voice room."
                    >
                      {deviceState().micMuted ? 'Unmute' : 'Mute'}
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${liveVoiceStats().monitor ? 'win98-btn-amber is-active' : ''}`}
                      onClick={toggleVoiceMonitor}
                      data-tip-title="Mic Self-Monitor"
                      data-tip="Hear your own microphone audio locally to test sound levels."
                    >
                      {liveVoiceStats().monitor ? 'Monitor: On' : 'Monitor'}
                    </button>
                    <button
                      type="button"
                      class={`win98-btn ${deviceState().speakerDeafened ? 'win98-btn-danger is-active' : ''}`}
                      onClick={toggleSpeakerDeafen}
                      data-tip-title="Deafen Speakers"
                      data-tip="Mute incoming voice audio from everyone in the room."
                    >
                      {deviceState().speakerDeafened ? 'Deafened' : 'Audio: On'}
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-danger"
                      onClick={() => void leaveVoiceRoom()}
                      data-tip-title="Leave Voice"
                      data-tip="Disconnect from the current voice room."
                    >
                      Leave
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
                  Encrypted Audio: {liveVoiceStats().txPackets} sent · {liveVoiceStats().rxPackets} received
                </span>
                <span>{deviceState().voiceBitrateKbps} kbps Opus</span>
              </div>

              <Show when={remoteVoiceList().length > 0}>
                <div class="nt98-remote-voice-list">
                  <For each={remoteVoiceList()}>
                    {(peer) => (
                      <div class="nt98-vu-row">
                        <span
                          style={{
                            'min-width': '74px',
                            color:
                              peer.rms > 0.02
                                ? 'var(--nt98-status-accent)'
                                : 'var(--nt98-ui-text)',
                            'font-size': '10px',
                          }}
                        >
                          @{peer.handle}
                        </span>
                        <div class="nt98-vu-track">
                          <div
                            class="nt98-vu-fill is-amber"
                            style={{ width: `${levelToPct(peer.rms)}%` }}
                          />
                        </div>
                        <span
                          style={{
                            'font-size': '10px',
                            color: 'var(--nt98-ui-muted)',
                            'min-width': '48px',
                            'text-align': 'right',
                          }}
                        >
                          {peer.rxPackets} rx
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>

          {/* 2. Live Local Camera Tile */}
          <Show when={localCameraStream() !== null}>
            <div class="nt98-media-pane is-speaking">
              <div class="nt98-media-pane-top">
                <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
                  <span class="nt98-badge nt98-badge-green">Camera Live</span>
                  <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                    {userProfile().displayName} · {deviceState().cameraResolution} @{' '}
                    {deviceState().cameraFps} FPS
                  </span>
                </div>
                <button
                  type="button"
                  class="win98-btn win98-btn-danger"
                  onClick={() => void toggleCameraActive()}
                  data-tip-title="Turn Off Camera"
                  data-tip="Stop your camera stream and release the webcam device."
                >
                  Stop Camera
                </button>
              </div>
              <div class="nt98-screen-preview-row">
                <video
                  ref={cameraVideoRef}
                  class="nt98-camera-video"
                  autoplay
                  muted
                  playsinline
                />
                <div class="nt98-screen-hud">
                  <div style={{ color: 'var(--nt98-ui-text-bright)', 'font-weight': '700' }}>
                    Local Camera Preview
                  </div>
                  <div style={{ color: 'var(--nt98-ui-muted)', 'font-size': '10px' }}>
                    Switch webcams or change resolution/FPS anytime in Settings -&gt; Audio &amp; Video.
                  </div>
                </div>
              </div>
            </div>
          </Show>

          {/* 3. Local & Remote Screen Share Tile */}
          <Show when={liveScreenStats().active || remoteScreenList().length > 0}>
            <div class="nt98-media-pane">
              <Show when={liveScreenStats().active}>
                <div class="nt98-media-pane-top">
                  <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <span class="nt98-badge nt98-badge-amber">
                      {liveScreenStats().source === 'DISPLAY' ? 'Screen Share Live' : 'Preview Stream'}
                    </span>
                    <span style={{ 'font-size': '11px', color: 'var(--nt98-ui-muted)' }}>
                      {liveScreenStats().width}×{liveScreenStats().height} @{' '}
                      <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                        {liveScreenStats().measuredFps.toFixed(0)} FPS
                      </strong>
                    </span>
                  </div>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    onClick={() => void stopUncappedScreenShare()}
                    data-tip-title="Stop Screen Share"
                    data-tip="End your live screen broadcast immediately."
                  >
                    Stop Share
                  </button>
                </div>

                <div class="nt98-screen-preview-row">
                  <video
                    ref={screenVideoRef}
                    class="nt98-screen-video"
                    autoplay
                    muted
                    playsinline
                  />
                  <div class="nt98-screen-hud">
                    <div>
                      Bitrate:{' '}
                      <strong style={{ color: 'var(--nt98-ui-text-bright)' }}>
                        {(liveScreenStats().bitrateKbps / 1000).toFixed(1)} Mbps
                      </strong>
                    </div>
                    <div>
                      Encrypted Frames: {liveScreenStats().sframeFrames}
                    </div>
                    <div style={{ color: 'var(--nt98-ui-muted)', 'font-size': '10px' }}>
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
                          alt={`Screen share from @${peer.handle}`}
                          class="nt98-screen-video"
                        />
                        <div style={{ 'font-size': '10px', color: 'var(--nt98-ui-text)' }}>
                          @{peer.handle} · Live Screen ({peer.frames} frames)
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
