/* ==========================================================================
   AGORA98 / NT98 v0.5.1 — Bulletproof MediaStream <video> + remote <audio> sinks
   - `MediaStreamVideo`: reactive srcObject binding that ALWAYS renders on macOS
     WKWebView, Windows WebView2, Linux WebKitGTK, and Android WebView.
   - Remote video tiles with 0 audio tracks start `muted={true}` synchronously
     for instant zero-delay first-frame playback across all WebViews.
   - `RemoteVoiceAudioSinks`: keeps `<audio>` muted as the Chromium/WebKit stream
     pump whenever WebAudio (`RemoteVoicePlayer` or local `0..200%` `GainNode`)
     is pumping the remote voice stream so audio is never played twice, with
     `keydown` + `pointerdown` autoplay-unlock retry.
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

type AudioCtxCtor = typeof AudioContext;

function resolveAudioCtxCtor(): AudioCtxCtor | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as {
    AudioContext?: AudioCtxCtor;
    webkitAudioContext?: AudioCtxCtor;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

function isExternallyWebAudioPumped(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  const tagged = stream as unknown as {
    __nt98WebAudioPumped?: boolean;
    __nt98WebAudioAttached?: boolean;
  };
  return Boolean(tagged.__nt98WebAudioPumped || tagged.__nt98WebAudioAttached);
}

export const MediaStreamVideo: Component<MediaStreamVideoProps> = (props) => {
  let videoEl: HTMLVideoElement | undefined;
  const [autoplayForcedMute, setAutoplayForcedMute] = createSignal(false);
  const [audioTrackCount, setAudioTrackCount] = createSignal(0);

  // Remote video tiles that have 0 audio tracks stay muted={true} for instant first-frame playback
  const effectiveMuted = () =>
    (props.muted ?? true) ||
    audioTrackCount() === 0 ||
    Boolean(deviceState().speakerDeafened);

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
    setAudioTrackCount(next?.getAudioTracks?.().length ?? 0);
    const el = videoEl;
    if (!el) return;
    const mustMute = effectiveMuted() || autoplayForcedMute();
    el.defaultMuted = mustMute;
    el.muted = mustMute;
    el.volume = effectiveVolume();
    el.autoplay = true;
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
    if (el.srcObject !== next) {
      el.srcObject = next;
      setAutoplayForcedMute(false);
    }
    if (next) {
      tryPlay();
      // Late-arriving tracks (WebRTC renegotiation) update audioTrackCount & restart playback
      const onTrackChange = () => {
        setAudioTrackCount(next.getAudioTracks?.().length ?? 0);
        if (videoEl && !effectiveMuted()) {
          setAutoplayForcedMute(false);
          videoEl.muted = false;
        }
        tryPlay();
      };
      next.addEventListener?.('addtrack', onTrackChange);
      next.addEventListener?.('removetrack', onTrackChange);
      onCleanup(() => {
        next.removeEventListener?.('addtrack', onTrackChange);
        next.removeEventListener?.('removetrack', onTrackChange);
      });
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
    document.addEventListener('keydown', onGesture, { once: true });
    onCleanup(() => {
      videoEl?.removeEventListener('resize', onVideoResize);
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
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
   - When `RemoteVoicePlayer` WebAudio gain graph (or local 0..200% WebAudio
     GainNode) is pumping the remote voice stream, keeps the `<audio>` element
     `muted={true}` as the Chromium/WebKit RTP stream consumer pump so voice
     is NEVER played twice while enabling full `0..200%` WebAudio boost!
   -------------------------------------------------------------------------- */

const RemoteVoiceAudioSink: Component<{ tileId: string }> = (props) => {
  let audioEl: HTMLAudioElement | undefined;
  let localAudioCtx: AudioContext | null = null;
  let localGainNode: GainNode | null = null;
  let localSourceNode: MediaStreamAudioSourceNode | null = null;
  const [webAudioActive, setWebAudioActive] = createSignal(false);
  const [needsGestureUnlock, setNeedsGestureUnlock] = createSignal(false);

  const entry = createMemo(() =>
    remoteMediaStreams().find(
      (e) => e.tileId === props.tileId && (e.kind === 'voice' || e.kind === 'screen'),
    ),
  );

  const teardownLocalWebAudio = () => {
    try {
      localSourceNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      localGainNode?.disconnect();
    } catch {
      /* ignore */
    }
    localSourceNode = null;
    localGainNode = null;
    if (localAudioCtx && localAudioCtx.state !== 'closed') {
      void localAudioCtx.close().catch(() => undefined);
    }
    localAudioCtx = null;
    setWebAudioActive(false);
  };

  const syncGainAndMute = () => {
    const st = entry()?.stream ?? null;
    const dev = deviceState();
    const deafened = Boolean(dev.speakerDeafened);
    const linearGain = deafened ? 0 : Math.max(0, Math.min(2, (dev.outputVolumePct ?? 100) / 100));

    if (localGainNode && localAudioCtx) {
      localGainNode.gain.value = linearGain;
      if (localAudioCtx.state !== 'running') {
        setWebAudioActive(false);
      } else {
        setWebAudioActive(true);
      }
    }

    const el = audioEl;
    if (!el) return;
    const pumpedByWebAudio = isExternallyWebAudioPumped(st) || webAudioActive();
    // Keep <audio> muted whenever WebAudio is pumping the stream so audio isn't played twice!
    el.muted = deafened || pumpedByWebAudio;
    el.volume = Math.max(0, Math.min(1, linearGain));
  };

  const ensureWebAudioBoostGraph = (st: MediaStream | null) => {
    teardownLocalWebAudio();
    if (!st || (st.getAudioTracks?.().length ?? 0) === 0) return;
    if (isExternallyWebAudioPumped(st)) {
      setWebAudioActive(true);
      return;
    }
    const Ctor = resolveAudioCtxCtor();
    if (!Ctor) return;
    try {
      const ctx = new Ctor();
      if (typeof ctx.createMediaStreamSource !== 'function') {
        void ctx.close().catch(() => undefined);
        return;
      }
      const src = ctx.createMediaStreamSource(st);
      const gain = ctx.createGain();
      const dev = deviceState();
      gain.gain.value = dev.speakerDeafened
        ? 0
        : Math.max(0, Math.min(2, (dev.outputVolumePct ?? 100) / 100));
      src.connect(gain);
      gain.connect(ctx.destination);
      localAudioCtx = ctx;
      localSourceNode = src;
      localGainNode = gain;

      const sinkId = dev.speakerDeviceId;
      const ctxWithSink = ctx as unknown as { setSinkId?: (id: string) => Promise<void> };
      if (sinkId && sinkId !== 'default' && typeof ctxWithSink.setSinkId === 'function') {
        void ctxWithSink.setSinkId(sinkId).catch(() => undefined);
      }

      if (ctx.state === 'running') {
        setWebAudioActive(true);
      } else {
        void ctx
          .resume()
          .then(() => {
            if (localAudioCtx === ctx && ctx.state === 'running') {
              setWebAudioActive(true);
              syncGainAndMute();
            }
          })
          .catch(() => {
            setNeedsGestureUnlock(true);
          });
      }
    } catch {
      teardownLocalWebAudio();
    }
  };

  const tryPlay = () => {
    const el = audioEl;
    if (!el || !el.srcObject) return;
    if (localAudioCtx && localAudioCtx.state === 'suspended') {
      void localAudioCtx
        .resume()
        .then(() => {
          if (localAudioCtx?.state === 'running') {
            setWebAudioActive(true);
            syncGainAndMute();
          }
        })
        .catch(() => setNeedsGestureUnlock(true));
    }
    syncGainAndMute();
    void el.play().catch(() => {
      setNeedsGestureUnlock(true);
    });
  };

  createEffect(() => {
    const st = entry()?.stream ?? null;
    const el = audioEl;
    if (!el) return;
    if (el.srcObject !== st) {
      el.srcObject = st;
      ensureWebAudioBoostGraph(st);
    }
    if (st) tryPlay();
  });

  createEffect(() => {
    void deviceState().outputVolumePct;
    void deviceState().speakerDeafened;
    void webAudioActive();
    syncGainAndMute();
  });

  createEffect(() => {
    const el = audioEl;
    const sink = deviceState().speakerDeviceId;
    if (!el) return;
    void deviceManager.applyOutputSink(el, sink).catch(() => false);
    const ctxWithSink = localAudioCtx as unknown as { setSinkId?: (id: string) => Promise<void> } | null;
    if (ctxWithSink && typeof ctxWithSink.setSinkId === 'function') {
      void ctxWithSink.setSinkId(sink === 'default' ? '' : sink).catch(() => undefined);
    }
  });

  // Reactive pointerdown + keydown autoplay-unlock retry whenever gesture unlock is needed
  createEffect(() => {
    if (!needsGestureUnlock()) return;
    if (typeof window === 'undefined') return;
    const retryUnlock = () => {
      setNeedsGestureUnlock(false);
      tryPlay();
    };
    window.addEventListener('pointerdown', retryUnlock, { once: true });
    window.addEventListener('keydown', retryUnlock, { once: true });
    onCleanup(() => {
      window.removeEventListener('pointerdown', retryUnlock);
      window.removeEventListener('keydown', retryUnlock);
    });
  });

  onMount(() => {
    audioEl?.setAttribute('playsinline', '');
    const onGesture = () => tryPlay();
    document.addEventListener('pointerdown', onGesture, { once: true });
    document.addEventListener('keydown', onGesture, { once: true });
    onCleanup(() => {
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
      teardownLocalWebAudio();
      if (audioEl) audioEl.srcObject = null;
    });
  });

  return (
    <audio
      ref={audioEl}
      class="nt98-remote-audio-sink"
      autoplay
      muted={Boolean(deviceState().speakerDeafened) || webAudioActive()}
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
        .filter(
          (e) =>
            e.kind === 'voice' ||
            (e.kind === 'screen' && (e.stream?.getAudioTracks?.().length ?? 0) > 0),
        )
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
