/* ==========================================================================
   AGORA98 / NT98 v0.5.0 — Bulletproof MediaStream <video> + remote <audio> sinks
   - `MediaStreamVideo`: reactive srcObject binding that ALWAYS renders on macOS
     WKWebView, Windows WebView2, Linux WebKitGTK, and Android WebView.
   - Defaults to `fit = 'contain'` on pitch-black `#000000` so 16:9 / 4:3 /
     ultrawide camera and screen streams NEVER get clipped vertically.
   - `RemoteVoiceAudioSinks`: hidden managed <audio autoplay playsinline> elements
     for incoming WebRTC `'voice'` RemoteMediaTrackEntry streams.
   ========================================================================== */

import {
  type Component,
  For,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { deviceManager } from '../bridge/deviceManager';
import { deviceState, remoteMediaStreams } from '../state/consoleStore';

export interface MediaStreamVideoProps {
  stream: MediaStream | null | undefined;
  muted?: boolean;
  mirror?: boolean;
  fit?: 'contain' | 'cover';
  class?: string;
  onIntrinsicSize?: (width: number, height: number) => void;
}

export const MediaStreamVideo: Component<MediaStreamVideoProps> = (props) => {
  let videoEl: HTMLVideoElement | undefined;
  const [autoplayForcedMute, setAutoplayForcedMute] = createSignal(false);

  const effectiveMuted = () => (props.muted ?? true) || Boolean(deviceState().speakerDeafened);
  const effectiveVolume = () =>
    Math.max(0, Math.min(1, (deviceState().outputVolumePct ?? 100) / 100));

  const reportIntrinsicSize = () => {
    const el = videoEl;
    if (!el || !props.onIntrinsicSize) return;
    if (el.videoWidth > 0 && el.videoHeight > 0) {
      props.onIntrinsicSize(el.videoWidth, el.videoHeight);
    }
  };

  const tryPlay = () => {
    const el = videoEl;
    if (!el || !el.srcObject) return;
    reportIntrinsicSize();
    void el.play().catch(() => {
      // Autoplay with sound can be blocked until a user gesture: fall back to muted playback
      // so the picture ALWAYS renders immediately, and arm reactive gesture unmute recovery.
      if (el.muted) return;
      el.muted = true;
      if (!effectiveMuted()) {
        setAutoplayForcedMute(true);
      }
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
      setAutoplayForcedMute(false);
    }
    el.muted = effectiveMuted() || autoplayForcedMute();
    el.volume = effectiveVolume();
    el.playsInline = true;
    if (next) {
      tryPlay();
      // Late-arriving tracks (WebRTC renegotiation) must restart playback
      const onTrack = () => {
        if (videoEl && !effectiveMuted()) {
          setAutoplayForcedMute(false);
          videoEl.muted = false;
        }
        tryPlay();
      };
      next.addEventListener?.('addtrack', onTrack);
      onCleanup(() => next.removeEventListener?.('addtrack', onTrack));
    }
  });

  // Keep muted state, output volume, and speaker sink synchronized with deviceState
  createEffect(() => {
    const el = videoEl;
    if (!el) return;
    const dev = deviceState();
    const shouldMute = effectiveMuted();
    el.volume = effectiveVolume();
    if (shouldMute) {
      el.muted = true;
      if (autoplayForcedMute()) setAutoplayForcedMute(false);
    } else if (!autoplayForcedMute()) {
      el.muted = false;
      void deviceManager.applyOutputSink(el, dev.speakerDeviceId).catch(() => false);
    }
  });

  // Reactive autoplay-forced-mute recovery whenever an unmuted stream was forced to mute
  createEffect(() => {
    if (!autoplayForcedMute() || effectiveMuted()) return;
    if (typeof window === 'undefined') return;

    const unlockAudio = () => {
      setAutoplayForcedMute(false);
      const el = videoEl;
      if (!el) return;
      const shouldMute = effectiveMuted();
      el.muted = shouldMute;
      el.volume = effectiveVolume();
      if (!shouldMute) {
        void deviceManager
          .applyOutputSink(el, deviceState().speakerDeviceId)
          .catch(() => false);
      }
      void el.play().catch(() => {
        if (!el.muted) {
          el.muted = true;
          if (!effectiveMuted()) {
            setAutoplayForcedMute(true);
          }
          void el.play().catch(() => undefined);
        }
      });
    };

    window.addEventListener('pointerdown', unlockAudio, { once: true });
    window.addEventListener('keydown', unlockAudio, { once: true });
    onCleanup(() => {
      window.removeEventListener('pointerdown', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
    });
  });

  onMount(() => {
    const onGesture = () => {
      if (videoEl) {
        setAutoplayForcedMute(false);
        videoEl.muted = effectiveMuted();
        videoEl.volume = effectiveVolume();
      }
      tryPlay();
    };
    const onVideoResize = () => reportIntrinsicSize();
    videoEl?.addEventListener('resize', onVideoResize);
    document.addEventListener('pointerdown', onGesture, { once: true });
    onCleanup(() => {
      videoEl?.removeEventListener('resize', onVideoResize);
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
        width: '100%',
        height: '100%',
        'max-width': '100%',
        'max-height': '100%',
        'object-fit': fitMode(),
        'background-color': '#000000',
        ...(props.mirror ? { transform: 'scaleX(-1)' } : {}),
      }}
      autoplay
      playsinline
      muted={effectiveMuted() || autoplayForcedMute()}
      onLoadedMetadata={tryPlay}
      onLoadedData={reportIntrinsicSize}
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
