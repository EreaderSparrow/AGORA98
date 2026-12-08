/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Bulletproof MediaStream <video> + remote <audio> sinks
   - `MediaStreamVideo`: reactive srcObject binding that ALWAYS renders on macOS
     WKWebView and Windows WebView2 (createEffect + onloadedmetadata + play()).
   - Defaults to `fit = 'contain'` on pitch-black `#000000` so 16:9 / 4:3 /
     ultrawide camera and screen streams NEVER get clipped vertically.
   - `RemoteVoiceAudioSinks`: hidden managed <audio autoplay playsinline> elements
     for incoming WebRTC `'voice'` RemoteMediaTrackEntry streams.
   ========================================================================== */

import { type Component, For, createEffect, createMemo, onCleanup, onMount } from 'solid-js';
import { deviceManager } from '../bridge/deviceManager';
import { deviceState, remoteMediaStreams } from '../state/consoleStore';

export interface MediaStreamVideoProps {
  stream: MediaStream | null | undefined;
  muted?: boolean;
  mirror?: boolean;
  fit?: 'contain' | 'cover';
  class?: string;
}

export const MediaStreamVideo: Component<MediaStreamVideoProps> = (props) => {
  let videoEl: HTMLVideoElement | undefined;

  const tryPlay = () => {
    const el = videoEl;
    if (!el || !el.srcObject) return;
    void el.play().catch(() => {
      // Autoplay with sound can be blocked by WKWebView / WebView2: fall back to muted playback
      // so the picture ALWAYS renders.
      if (el.muted) return;
      el.muted = true;
      void el.play().catch(() => undefined);
    });
  };

  // Reactive srcObject binding (re-runs whenever the stream accessor changes)
  createEffect(() => {
    const next = props.stream ?? null;
    const el = videoEl;
    if (!el) return;
    if (el.srcObject !== next) {
      el.srcObject = next;
    }
    el.muted = props.muted ?? true;
    el.playsInline = true;
    if (next) {
      tryPlay();
      // Late-arriving tracks (WebRTC renegotiation) must restart playback
      const onTrack = () => tryPlay();
      next.addEventListener?.('addtrack', onTrack);
      onCleanup(() => next.removeEventListener?.('addtrack', onTrack));
    }
  });

  onMount(() => {
    // Autoplay policies can defer play() until the first user gesture
    const onGesture = () => tryPlay();
    document.addEventListener('pointerdown', onGesture, { once: true });
    onCleanup(() => {
      document.removeEventListener('pointerdown', onGesture);
      if (videoEl) videoEl.srcObject = null;
    });
  });

  const fitMode = () => props.fit ?? 'contain';

  return (
    <video
      ref={videoEl}
      class={`nt98-stream-video ${fitMode() === 'cover' ? 'is-cover' : 'is-contain'} ${props.class ?? ''}`}
      style={{
        'object-fit': fitMode(),
        'background-color': '#000000',
        ...(props.mirror ? { transform: 'scaleX(-1)' } : {}),
      }}
      autoplay
      playsinline
      muted
      onLoadedMetadata={tryPlay}
      onCanPlay={tryPlay}
    />
  );
};

/* --------------------------------------------------------------------------
   Remote WebRTC voice sinks (hidden, managed)
   -------------------------------------------------------------------------- */

const RemoteVoiceAudioSink: Component<{ tileId: string }> = (props) => {
  let audioEl: HTMLAudioElement | undefined;

  const entry = createMemo(() =>
    remoteMediaStreams().find((e) => e.tileId === props.tileId && e.kind === 'voice'),
  );

  const tryPlay = () => {
    const el = audioEl;
    if (!el || !el.srcObject) return;
    void el.play().catch(() => undefined);
  };

  createEffect(() => {
    const st = entry()?.stream ?? null;
    const el = audioEl;
    if (!el) return;
    if (el.srcObject !== st) el.srcObject = st;
    if (st) tryPlay();
  });

  createEffect(() => {
    const el = audioEl;
    if (!el) return;
    const dev = deviceState();
    el.volume = Math.max(0, Math.min(1, (dev.outputVolumePct ?? 100) / 100));
    el.muted = Boolean(dev.speakerDeafened);
  });

  createEffect(() => {
    const el = audioEl;
    const sink = deviceState().speakerDeviceId;
    if (!el) return;
    void deviceManager.applyOutputSink(el, sink).catch(() => false);
  });

  onMount(() => {
    audioEl?.setAttribute('playsinline', '');
    const onGesture = () => tryPlay();
    document.addEventListener('pointerdown', onGesture, { once: true });
    onCleanup(() => {
      document.removeEventListener('pointerdown', onGesture);
      if (audioEl) audioEl.srcObject = null;
    });
  });

  return (
    <audio
      ref={audioEl}
      class="nt98-remote-audio-sink"
      autoplay
      data-tile-id={props.tileId}
      aria-hidden="true"
      onLoadedMetadata={tryPlay}
    />
  );
};

export const RemoteVoiceAudioSinks: Component = () => {
  const voiceTileIds = createMemo<string[]>(
    () =>
      remoteMediaStreams()
        .filter((e) => e.kind === 'voice')
        .map((e) => e.tileId),
    [],
    {
      equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    },
  );

  return (
    <div class="nt98-remote-audio-host" aria-hidden="true">
      <For each={voiceTileIds()}>{(tileId) => <RemoteVoiceAudioSink tileId={tileId} />}</For>
    </div>
  );
};
