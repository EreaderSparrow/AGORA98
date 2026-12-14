/* ==========================================================================
   AGORA98 / NT98 v0.6.0 — Bulletproof MediaStream <video> + Remote <audio> Sinks
   - `MediaStreamVideo`:
       * Signal-backed video ref (`createSignal<HTMLVideoElement | undefined>()`)
         so mounting inside `<Show>` or `<Portal>` ALWAYS binds `srcObject`.
       * Splits `srcObject` binding from `deviceState` mute/volume/sink sync so
         gain/mute slider updates never reset playback.
       * Binds a pure video-only `new MediaStream(videoTracks)` whenever muted
         and the source stream also carries audio tracks so Apple `WKWebView`
         never blocks autoplay or suspends decoding due to attached audio tracks.
       * `ResizeObserver` `0x0 -> visible` wake-up, `pause`/`stalled`/track-`unmute`
         auto-recovery, and a `1500ms` first-frame watchdog (`videoWidth === 0`).
   - `RemoteVoiceAudioSinks`:
       * Subscribes reactively to the single-owner WebAudio pump registry
         (`isStreamActivelyPumpedByWebAudio` / `subscribeWebAudioPumpRegistry`)
         and shares ONE `AudioContext` across fallback/screen-audio sinks —
         eliminating double-audio (B1), suspended-ctx silent-audio (B2), and
         per-sink AudioContext leaks (B4).
       * Applies per-peer `0..200%` gain & local mute (`nt98.peer_audio.v1` +
         `'nt98:peer-audio-update'`) for both voice and screen-share audio.
   ========================================================================== */

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { deviceManager } from '../bridge/deviceManager';
import {
  getPeerAudioGainSpec,
  isStreamActivelyPumpedByWebAudio,
  subscribePeerAudioPrefs,
  subscribeWebAudioPumpRegistry,
} from '../bridge/liveMediaWebAudio';
import {
  deviceState,
  remoteMediaStreams,
  remoteVoicePeers,
  streamingStudioPrefs,
} from '../state/consoleStore';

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

/* --------------------------------------------------------------------------
   Shared AudioContext for non-RemoteVoicePlayer sinks (e.g. screen audio or
   fallback boost when RemoteVoicePlayer is inactive) — avoids per-sink ctx leaks
   -------------------------------------------------------------------------- */

let sharedSinkAudioCtx: AudioContext | null = null;
let sharedSinkRefCount = 0;
const sharedSinkStateListeners = new Set<() => void>();

function notifySharedSinkStateListeners(): void {
  for (const fn of [...sharedSinkStateListeners]) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

function acquireSharedSinkAudioContext(): AudioContext | null {
  const Ctor = resolveAudioCtxCtor();
  if (!Ctor) return null;
  if (!sharedSinkAudioCtx || sharedSinkAudioCtx.state === 'closed') {
    try {
      sharedSinkAudioCtx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch {
      try {
        sharedSinkAudioCtx = new Ctor();
      } catch {
        sharedSinkAudioCtx = null;
        return null;
      }
    }
    const ctx = sharedSinkAudioCtx;
    const onState = () => notifySharedSinkStateListeners();
    if (typeof ctx.addEventListener === 'function') {
      ctx.addEventListener('statechange', onState);
    } else {
      ctx.onstatechange = onState;
    }
  }
  sharedSinkRefCount++;
  return sharedSinkAudioCtx;
}

function releaseSharedSinkAudioContext(): void {
  sharedSinkRefCount = Math.max(0, sharedSinkRefCount - 1);
  if (sharedSinkRefCount === 0 && sharedSinkAudioCtx) {
    const toClose = sharedSinkAudioCtx;
    sharedSinkAudioCtx = null;
    if (toClose.state !== 'closed') {
      void toClose.close().catch(() => undefined);
    }
  }
}

/**
 * When `muted` is true and `source` carries audio tracks alongside video tracks,
 * wraps ONLY live video tracks in `new MediaStream(videoTracks)` so macOS `WKWebView`
 * never blocks `<video>` autoplay or suspends video decode due to attached audio.
 */
function resolveRenderableVideoStream(
  source: MediaStream | null,
  stripAudioForMutedVideo: boolean,
  prevCached: { raw: MediaStream; videoKey: string; pureVideo: MediaStream } | null,
): { bound: MediaStream | null; cache: { raw: MediaStream; videoKey: string; pureVideo: MediaStream } | null } {
  if (!source) return { bound: null, cache: null };
  const audioCount = source.getAudioTracks?.().length ?? 0;
  if (!stripAudioForMutedVideo || audioCount === 0 || typeof MediaStream === 'undefined') {
    return { bound: source, cache: null };
  }
  const videoTracks = (source.getVideoTracks?.() ?? []).filter((t) => t.readyState !== 'ended');
  if (videoTracks.length === 0) {
    return { bound: source, cache: null };
  }
  const videoKey = videoTracks.map((t) => t.id).join('|');
  if (prevCached && prevCached.raw === source && prevCached.videoKey === videoKey) {
    return { bound: prevCached.pureVideo, cache: prevCached };
  }
  const pureVideo = new MediaStream(videoTracks);
  const nextCache = { raw: source, videoKey, pureVideo };
  return { bound: pureVideo, cache: nextCache };
}

export const MediaStreamVideo: Component<MediaStreamVideoProps> = (props) => {
  const [videoEl, setVideoEl] = createSignal<HTMLVideoElement | undefined>(undefined);
  const [domConnected, setDomConnected] = createSignal(false);
  const [autoplayForcedMute, setAutoplayForcedMute] = createSignal(false);
  const [audioTrackCount, setAudioTrackCount] = createSignal(0);
  let pureVideoCache: { raw: MediaStream; videoKey: string; pureVideo: MediaStream } | null = null;

  const propMuted = createMemo(() => Boolean(props.muted ?? true));

  // Remote video tiles that have 0 audio tracks (or propMuted) stay muted={true} for instant first-frame playback
  const effectiveMuted = () =>
    propMuted() || audioTrackCount() === 0 || Boolean(deviceState().speakerDeafened);

  const effectiveVolume = () =>
    Math.max(0, Math.min(1, (deviceState().outputVolumePct ?? 100) / 100));

  const reportIntrinsicSize = () => {
    const el = videoEl();
    if (!el || !props.onIntrinsicSize) return;
    if (el.videoWidth > 0 && el.videoHeight > 0) {
      props.onIntrinsicSize(el.videoWidth, el.videoHeight);
    }
  };

  const armFirstFrameCallback = (el: HTMLVideoElement) => {
    const rvfc = (
      el as unknown as {
        requestVideoFrameCallback?: (cb: () => void) => number;
      }
    ).requestVideoFrameCallback;
    if (typeof rvfc === 'function') {
      try {
        rvfc.call(el, () => {
          reportIntrinsicSize();
        });
      } catch {
        /* ignore if detached */
      }
    }
  };

  const tryPlay = () => {
    const el = videoEl();
    if (!el || !el.srcObject) return;
    reportIntrinsicSize();
    // SolidJS executes `ref={setVideoEl}` before inserting `<Show>` children into the document;
    // Apple WKWebView drops `play()` calls made while `!el.isConnected`, so defer until connected!
    if (typeof el.isConnected === 'boolean' && !el.isConnected) {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          const cur = videoEl();
          if (cur && cur.isConnected) {
            setDomConnected(true);
            if (cur.srcObject) {
              reportIntrinsicSize();
              if (!(typeof cur.readyState === 'number' && cur.readyState === 0 && cur.autoplay) && cur.paused !== false) {
                void cur.play().catch(() => {
                  cur.defaultMuted = true;
                  cur.muted = true;
                  void cur.play().catch(() => undefined);
                });
              }
            }
          }
        });
      }
      return;
    }
    // On macOS WKWebView, calling `el.play()` while `el.readyState === 0` (`HAVE_NOTHING`)
    // prematurely exits `MediaElementSession`'s `Autoplaying` state before `AVCaptureSession`
    // delivers `HaveMetadata`, causing `setReadyState(HaveEnoughData)` to trigger
    // `Autoplay blocked: PageConsentRequired: !autoplaying` -> `shouldForceControlsDisplay = true`
    // (which renders WebKit's centered circular `||` overlay). Let native `autoplay` complete metadata first!
    if (typeof el.readyState === 'number' && el.readyState === 0 && el.autoplay) {
      return;
    }
    if (el.paused === false) {
      return;
    }
    void el.play().catch(() => {
      // Autoplay with sound can be blocked until a user gesture: fall back to muted playback
      // so the picture ALWAYS renders immediately, and arm reactive gesture unmute recovery.
      if (el.muted) return;
      el.defaultMuted = true;
      el.muted = true;
      if (!effectiveMuted()) {
        setAutoplayForcedMute(true);
      }
      void el.play().catch(() => undefined);
    });
  };

  // 1. Dedicated srcObject binding effect — isolated from `deviceState()` so volume/mic updates never re-bind!
  //    Crucially on macOS WKWebView: `<Dynamic component="video">` creates the node directly on the live
  //    `window.document` (never inside an inert `<template>` `templateDocument` where `document.page() == nullptr`),
  //    and we NEVER assign `el.srcObject` while `!el.isConnected`, waiting until SolidJS connects `el` to the DOM
  //    so `AVFoundation MediaStream Engine` (`MediaPlayerPrivateMediaStreamAVFObjC`) binds to the live WebPage layer tree.
  createEffect(() => {
    const el = videoEl();
    const raw = props.stream ?? null;
    const stripAudio = propMuted();
    const connectedTick = domConnected();
    void connectedTick;
    setAudioTrackCount(raw?.getAudioTracks?.().length ?? 0);
    if (!el) return;

    if (
      typeof document !== 'undefined' &&
      el.ownerDocument &&
      el.ownerDocument !== document &&
      typeof document.adoptNode === 'function'
    ) {
      try {
        document.adoptNode(el);
      } catch {
        /* ignore */
      }
    }

    el.autoplay = true;
    el.playsInline = true;
    el.controls = false;
    el.removeAttribute('controls');
    el.setAttribute('autoplay', '');
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');
    el.setAttribute('disablepictureinpicture', '');
    el.setAttribute('disableremoteplayback', '');
    el.setAttribute('x-webkit-airplay', 'deny');
    if (stripAudio) {
      el.defaultMuted = true;
      el.muted = true;
      el.setAttribute('muted', '');
    }

    if (typeof el.isConnected === 'boolean' && !el.isConnected) {
      let cancelled = false;
      let rafId = 0;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      let attempts = 0;
      const pollConnect = () => {
        if (cancelled) return;
        if (el.isConnected) {
          setDomConnected(true);
          return;
        }
        attempts += 1;
        if (attempts <= 40 && typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(pollConnect);
        } else if (attempts <= 100) {
          timerId = globalThis.setTimeout(pollConnect, 250);
        }
      };
      const onVisibilityCheck = () => {
        if (!cancelled && el.isConnected) {
          setDomConnected(true);
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityCheck);
      }
      queueMicrotask(pollConnect);
      onCleanup(() => {
        cancelled = true;
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        if (timerId !== undefined) globalThis.clearTimeout(timerId);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibilityCheck);
        }
      });
      return;
    }

    const applyBoundStream = () => {
      const resolved = resolveRenderableVideoStream(raw, stripAudio, pureVideoCache);
      pureVideoCache = resolved.cache;
      const target = resolved.bound;
      if (stripAudio) {
        el.defaultMuted = true;
        el.muted = true;
      }
      if (el.srcObject !== target) {
        el.srcObject = target;
        setAutoplayForcedMute(false);
      }
      if (target) {
        armFirstFrameCallback(el);
        tryPlay();
      }
    };

    applyBoundStream();

    if (!raw) return;

    const cleanups: Array<() => void> = [];
    const wiredUnmuteTracks = new WeakSet<MediaStreamTrack>();

    // Track-unmute listeners: WebRTC & macOS AVCaptureSession video tracks fire `unmute` when the first frame arrives
    const wireVideoTrackUnmute = () => {
      for (const vt of raw.getVideoTracks?.() ?? []) {
        if (wiredUnmuteTracks.has(vt)) continue;
        wiredUnmuteTracks.add(vt);
        const onUnmute = () => {
          armFirstFrameCallback(el);
          tryPlay();
          reportIntrinsicSize();
        };
        vt.addEventListener?.('unmute', onUnmute);
        cleanups.push(() => vt.removeEventListener?.('unmute', onUnmute));
      }
    };
    wireVideoTrackUnmute();

    // Late-arriving tracks (WebRTC renegotiation) update audioTrackCount, wire unmute, & refresh pure-video wrapper
    const onTrackChange = () => {
      setAudioTrackCount(raw.getAudioTracks?.().length ?? 0);
      wireVideoTrackUnmute();
      applyBoundStream();
      if (!effectiveMuted()) {
        setAutoplayForcedMute(false);
        el.muted = false;
      }
      tryPlay();
    };
    raw.addEventListener?.('addtrack', onTrackChange);
    raw.addEventListener?.('removetrack', onTrackChange);
    cleanups.push(() => {
      raw.removeEventListener?.('addtrack', onTrackChange);
      raw.removeEventListener?.('removetrack', onTrackChange);
    });

    // Non-destructive play() nudges at 650ms & 1500ms during MacBook FaceTime HD 1.2s–1.5s AVCaptureSession spin-up,
    // plus a 4000ms async two-frame watchdog ONLY if videoWidth is still 0 after hardware warm-up.
    const nudgeTimer1 = globalThis.setTimeout(() => {
      const curEl = videoEl();
      if (curEl && curEl === el && curEl.srcObject && (curEl.paused || curEl.videoWidth === 0)) {
        tryPlay();
      }
    }, 650);
    const nudgeTimer2 = globalThis.setTimeout(() => {
      const curEl = videoEl();
      if (curEl && curEl === el && curEl.srcObject && (curEl.paused || curEl.videoWidth === 0)) {
        tryPlay();
      }
    }, 1500);
    const watchdogTimer = globalThis.setTimeout(() => {
      const curEl = videoEl();
      if (!curEl || curEl !== el || !curEl.srcObject) return;
      const hasLiveVideo = (raw.getVideoTracks?.() ?? []).some((t) => t.readyState === 'live');
      if (hasLiveVideo && curEl.videoWidth === 0) {
        const activeBound = curEl.srcObject;
        curEl.srcObject = null;
        const rebind = () => {
          if (videoEl() === curEl && curEl.isConnected !== false) {
            curEl.srcObject = activeBound;
            armFirstFrameCallback(curEl);
            tryPlay();
          }
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(rebind);
        else globalThis.setTimeout(rebind, 16);
      }
    }, 4000);
    (nudgeTimer1 as unknown as { unref?: () => void })?.unref?.();
    (nudgeTimer2 as unknown as { unref?: () => void })?.unref?.();
    (watchdogTimer as unknown as { unref?: () => void })?.unref?.();
    cleanups.push(() => {
      globalThis.clearTimeout(nudgeTimer1);
      globalThis.clearTimeout(nudgeTimer2);
      globalThis.clearTimeout(watchdogTimer);
    });

    onCleanup(() => {
      for (const fn of cleanups) fn();
    });
  });

  // 2. Separate mute / volume / speaker sink sync effect (never resets srcObject)
  createEffect(() => {
    const el = videoEl();
    if (!el) return;
    const dev = deviceState();
    const shouldMute = effectiveMuted();
    el.volume = effectiveVolume();
    if (shouldMute) {
      el.defaultMuted = true;
      el.muted = true;
      if (autoplayForcedMute()) setAutoplayForcedMute(false);
    } else if (!autoplayForcedMute()) {
      el.defaultMuted = false;
      el.muted = false;
      void deviceManager.applyOutputSink(el, dev.speakerDeviceId).catch(() => false);
    }
  });

  // 3. ResizeObserver (`0x0 -> visible` WKWebView decoder wake-up) + `pause`/`stalled`/visibility recovery
  createEffect(() => {
    const el = videoEl();
    if (!el) return;

    const onVideoResize = () => reportIntrinsicSize();
    const onUnexpectedPause = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const st = el.srcObject as MediaStream | null;
      if (st && (st.getVideoTracks?.() ?? []).some((t) => t.readyState === 'live')) {
        tryPlay();
      }
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        tryPlay();
      }
    };

    el.addEventListener('resize', onVideoResize);
    el.addEventListener('pause', onUnexpectedPause);
    el.addEventListener('stalled', tryPlay);
    el.addEventListener('suspend', reportIntrinsicSize);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let wasZeroBox = el.clientWidth === 0 || el.clientHeight === 0;
      ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        const w = rect ? rect.width : el.clientWidth;
        const h = rect ? rect.height : el.clientHeight;
        if (w > 0 && h > 0) {
          if (wasZeroBox) {
            wasZeroBox = false;
            // Never null out srcObject here — resetting srcObject during macOS AVCaptureSession warm-up aborts first-frame decode!
            tryPlay();
          }
          reportIntrinsicSize();
        } else {
          wasZeroBox = true;
        }
      });
      ro.observe(el);
    }

    onCleanup(() => {
      ro?.disconnect();
      el.removeEventListener('resize', onVideoResize);
      el.removeEventListener('pause', onUnexpectedPause);
      el.removeEventListener('stalled', tryPlay);
      el.removeEventListener('suspend', reportIntrinsicSize);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    });
  });

  // 4. Reactive autoplay-forced-mute recovery whenever an unmuted stream was forced to mute
  createEffect(() => {
    if (!autoplayForcedMute() || effectiveMuted()) return;
    if (typeof window === 'undefined') return;

    const unlockAudio = () => {
      setAutoplayForcedMute(false);
      const el = videoEl();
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
    setDomConnected(true);
    const onGesture = () => {
      const el = videoEl();
      if (el) {
        setAutoplayForcedMute(false);
        el.muted = effectiveMuted();
        el.volume = effectiveVolume();
      }
      tryPlay();
    };
    document.addEventListener('pointerdown', onGesture, { once: true });
    document.addEventListener('keydown', onGesture, { once: true });
    onCleanup(() => {
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
      const el = videoEl();
      if (el) el.srcObject = null;
      pureVideoCache = null;
    });
  });

  const fitMode = () => props.fit ?? 'contain';

  const stageVideoVisualStyle = createMemo(() => {
    const studio = streamingStudioPrefs();
    const contrast = studio.stageContrastPct ?? 100;
    const saturate = studio.stageSaturationPct ?? 100;
    const sharpness = studio.stageSharpnessPct ?? 15;
    const hdrEnabled =
      studio.hdrMode === 'hdr10' || studio.hdrMode === 'hlg' || studio.hdrMode === 'auto';
    // Micro-crispness contrast boost without ANY blur filter (MASTER.md strict 0-blur rule)
    const effectiveContrast = Number((contrast + sharpness * 0.08).toFixed(1));
    const hasFilter = Math.abs(effectiveContrast - 100) > 0.5 || Math.abs(saturate - 100) > 0.5;
    return {
      filter: hasFilter ? `contrast(${effectiveContrast}%) saturate(${saturate}%)` : undefined,
      'dynamic-range-limit': hdrEnabled ? 'no-limit' : 'standard',
      'image-rendering': sharpness >= 70 ? ('crisp-edges' as const) : undefined,
    };
  });

  return (
    <Dynamic
      component="video"
      ref={setVideoEl}
      class={`nt98-stream-video ${fitMode() === 'cover' ? 'is-cover' : 'is-contain'} ${props.class ?? ''}`}
      style={{
        width: '100%',
        height: '100%',
        'max-width': '100%',
        'max-height': '100%',
        'object-fit': fitMode(),
        'background-color': '#000000',
        ...stageVideoVisualStyle(),
        ...(props.mirror ? { transform: 'scaleX(-1)' } : {}),
      }}
      autoplay
      playsinline
      disablepictureinpicture
      disableremoteplayback
      muted={effectiveMuted() || autoplayForcedMute()}
      onLoadedMetadata={tryPlay}
      onLoadedData={reportIntrinsicSize}
      onPlaying={reportIntrinsicSize}
      onCanPlay={tryPlay}
    />
  );
};

/* --------------------------------------------------------------------------
   Remote WebRTC voice + screen-audio sinks (hidden, single-owner managed)
   - Subscribes to `subscribeWebAudioPumpRegistry` so `<audio>` is muted ONLY
     while `RemoteVoicePlayer` (or the shared sink `AudioContext`) is actively
     `'running'`, preventing both double-audio (B1) and silent suspended ctx (B2).
   - Applies per-peer `0..200%` gain & local mute (`nt98.peer_audio.v1`).
   -------------------------------------------------------------------------- */

const RemoteVoiceAudioSink: Component<{ tileId: string }> = (props) => {
  const [audioEl, setAudioEl] = createSignal<HTMLAudioElement | undefined>(undefined);
  const [pumpTick, setPumpTick] = createSignal(0);
  const [peerAudioTick, setPeerAudioTick] = createSignal(0);
  const [trackMutationTick, setTrackMutationTick] = createSignal(0);
  const [localGraphRunning, setLocalGraphRunning] = createSignal(false);
  const [needsGestureUnlock, setNeedsGestureUnlock] = createSignal(false);

  let sinkCtxRef: AudioContext | null = null;
  let holdsSharedCtx = false;
  let localSourceNode: MediaStreamAudioSourceNode | null = null;
  let localGainNode: GainNode | null = null;
  let boundGraphStream: MediaStream | null = null;
  let cachedAudioOnlySource: MediaStream | null = null;
  let cachedAudioOnlyTrackSig = '';
  let cachedAudioOnlyStream: MediaStream | null = null;

  const entry = createMemo(() =>
    remoteMediaStreams().find(
      (e) => e.tileId === props.tileId && (e.kind === 'voice' || e.kind === 'screen'),
    ),
  );

  // Extract a pure audio-only MediaStream so composite 4K60 screen-share streams never feed a video
  // track into a hidden <audio> element or starve WebAudio when `screenComposite.addTrack` runs in place.
  const audioPlaybackStream = createMemo<MediaStream | null>(() => {
    void trackMutationTick();
    const st = entry()?.stream ?? null;
    if (!st) {
      cachedAudioOnlySource = null;
      cachedAudioOnlyTrackSig = '';
      cachedAudioOnlyStream = null;
      return null;
    }
    const audioTracks = (st.getAudioTracks?.() ?? []).filter((t) => t && t.readyState !== 'ended');
    if (audioTracks.length === 0) {
      cachedAudioOnlySource = null;
      cachedAudioOnlyTrackSig = '';
      cachedAudioOnlyStream = null;
      return null;
    }
    const videoTracks = st.getVideoTracks?.() ?? [];
    const sig = audioTracks.map((t) => t.id).join(',');
    if (videoTracks.length === 0) {
      cachedAudioOnlySource = st;
      cachedAudioOnlyTrackSig = sig;
      cachedAudioOnlyStream = st;
      return st;
    }
    if (
      cachedAudioOnlySource === st &&
      cachedAudioOnlyTrackSig === sig &&
      cachedAudioOnlyStream !== null
    ) {
      return cachedAudioOnlyStream;
    }
    cachedAudioOnlySource = st;
    cachedAudioOnlyTrackSig = sig;
    cachedAudioOnlyStream = typeof MediaStream !== 'undefined' ? new MediaStream(audioTracks) : st;
    return cachedAudioOnlyStream;
  });

  createEffect(() => {
    const st = entry()?.stream ?? null;
    if (!st || typeof st.addEventListener !== 'function') return;
    const bump = () => setTrackMutationTick((n) => n + 1);
    st.addEventListener('addtrack', bump);
    st.addEventListener('removetrack', bump);
    const audioTracks = st.getAudioTracks?.() ?? [];
    for (const tr of audioTracks) {
      tr.addEventListener?.('unmute', bump);
      tr.addEventListener?.('ended', bump);
    }
    onCleanup(() => {
      st.removeEventListener?.('addtrack', bump);
      st.removeEventListener?.('removetrack', bump);
      for (const tr of audioTracks) {
        tr.removeEventListener?.('unmute', bump);
        tr.removeEventListener?.('ended', bump);
      }
    });
  });

  const externallyPumped = createMemo(() => {
    void pumpTick();
    return isStreamActivelyPumpedByWebAudio(entry()?.stream ?? null);
  });

  const peerGainSpec = createMemo(() => {
    void peerAudioTick();
    const handle = entry()?.peerHandle ?? '';
    return handle ? getPeerAudioGainSpec(handle) : { volumePct: 100, muted: false };
  });

  const detachLocalNodesOnly = () => {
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
    boundGraphStream = null;
    setLocalGraphRunning(false);
  };

  const teardownLocalWebAudio = () => {
    detachLocalNodesOnly();
    sinkCtxRef = null;
    if (holdsSharedCtx) {
      holdsSharedCtx = false;
      releaseSharedSinkAudioContext();
    }
  };

  const computeEffectiveLinearGain = (): { deafOrPeerMuted: boolean; linearGain: number } => {
    const dev = deviceState();
    const peerSpec = peerGainSpec();
    const deafOrPeerMuted = Boolean(dev.speakerDeafened) || peerSpec.muted;
    if (deafOrPeerMuted) return { deafOrPeerMuted: true, linearGain: 0 };
    const globalGain = Math.max(0, Math.min(2, (dev.outputVolumePct ?? 100) / 100));
    const peerGain = Math.max(0, Math.min(2, peerSpec.volumePct / 100));
    let streamMixMult = 1.0;
    if (entry()?.kind === 'screen') {
      const studio = streamingStudioPrefs();
      streamMixMult = Math.max(0, Math.min(2, (studio.soundshareMixVolumePct ?? 100) / 100));
      const duckPct = Math.max(0, Math.min(80, studio.voiceDuckingPct ?? 0));
      if (
        duckPct > 0 &&
        Object.values(remoteVoicePeers()).some((p) =>
          Boolean((p as { speaking?: boolean; rmsPct?: number })?.speaking || ((p as { rmsPct?: number })?.rmsPct ?? 0) > 6),
        )
      ) {
        streamMixMult *= 1 - duckPct / 100;
      }
    }
    return {
      deafOrPeerMuted: false,
      linearGain: Math.max(0, Math.min(4, globalGain * peerGain * streamMixMult)),
    };
  };

  const needsWebAudioBoost = (linearGain: number): boolean => linearGain > 1.001;

  const syncGainAndMute = () => {
    const { deafOrPeerMuted, linearGain } = computeEffectiveLinearGain();
    const extRunning = externallyPumped();
    const wantBoost = !deafOrPeerMuted && !extRunning && needsWebAudioBoost(linearGain);

    // Single-owner guarantee (B1) + native <audio> direct path for <= 100% gain:
    // At <= 100% gain, play directly via native <audio> (avoids Chromium Issue 933677 silent WebAudio on remote RTP tracks!).
    if (!wantBoost && (localSourceNode || localGainNode)) {
      teardownLocalWebAudio();
    } else if (wantBoost && !localGainNode) {
      const st = audioPlaybackStream();
      if (st) {
        ensureLocalSinkBoostGraph(st);
      }
    }

    if (localGainNode && sinkCtxRef) {
      localGainNode.gain.value = linearGain;
      setLocalGraphRunning(sinkCtxRef.state === 'running');
    } else {
      setLocalGraphRunning(false);
    }

    const el = audioEl();
    if (!el) return;
    const pumpedByRunningWebAudio = extRunning || (Boolean(localGainNode) && sinkCtxRef?.state === 'running');
    // Keep <audio> muted ONLY while a running WebAudio boost graph is delivering >100% audio (or user/peer is muted).
    // At 0..100% volume (or if AudioContext is suspended/interrupted), <audio> plays directly so soundshare & voice are never silent!
    el.muted = deafOrPeerMuted || pumpedByRunningWebAudio;
    el.volume = Math.max(0, Math.min(1, linearGain));
  };

  const ensureLocalSinkBoostGraph = (st: MediaStream | null) => {
    const { deafOrPeerMuted, linearGain } = computeEffectiveLinearGain();
    if (
      !st ||
      (st.getAudioTracks?.().length ?? 0) === 0 ||
      externallyPumped() ||
      deafOrPeerMuted ||
      !needsWebAudioBoost(linearGain)
    ) {
      teardownLocalWebAudio();
      return;
    }
    if (boundGraphStream === st && localSourceNode && localGainNode && sinkCtxRef && sinkCtxRef.state !== 'closed') {
      localGainNode.gain.value = linearGain;
      setLocalGraphRunning(sinkCtxRef.state === 'running');
      return;
    }
    detachLocalNodesOnly();
    if (!holdsSharedCtx || !sinkCtxRef || sinkCtxRef.state === 'closed') {
      if (holdsSharedCtx) {
        holdsSharedCtx = false;
        releaseSharedSinkAudioContext();
      }
      sinkCtxRef = acquireSharedSinkAudioContext();
      holdsSharedCtx = Boolean(sinkCtxRef);
    }
    const ctx = sinkCtxRef;
    if (!ctx || typeof ctx.createMediaStreamSource !== 'function') {
      teardownLocalWebAudio();
      return;
    }
    try {
      const src = ctx.createMediaStreamSource(st);
      const gain = ctx.createGain();
      gain.gain.value = linearGain;
      src.connect(gain);
      gain.connect(ctx.destination);
      localSourceNode = src;
      localGainNode = gain;
      boundGraphStream = st;

      const sinkId = deviceState().speakerDeviceId;
      const ctxWithSink = ctx as unknown as { setSinkId?: (id: string) => Promise<void> };
      if (typeof ctxWithSink.setSinkId === 'function') {
        void ctxWithSink.setSinkId(!sinkId || sinkId === 'default' ? '' : sinkId).catch(() => undefined);
      }

      if (ctx.state === 'running') {
        setLocalGraphRunning(true);
      } else {
        setLocalGraphRunning(false);
        void ctx
          .resume()
          .then(() => {
            if (sinkCtxRef === ctx && ctx.state === 'running') {
              setLocalGraphRunning(true);
              syncGainAndMute();
            } else {
              setNeedsGestureUnlock(true);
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
    const el = audioEl();
    if (!el || !el.srcObject) return;
    const { deafOrPeerMuted, linearGain } = computeEffectiveLinearGain();
    if (!externallyPumped() && !deafOrPeerMuted && needsWebAudioBoost(linearGain) && !localGainNode) {
      ensureLocalSinkBoostGraph(el.srcObject as MediaStream);
    }
    if (sinkCtxRef && sinkCtxRef.state !== 'running' && sinkCtxRef.state !== 'closed') {
      void sinkCtxRef
        .resume()
        .then(() => {
          if (sinkCtxRef?.state === 'running') {
            setLocalGraphRunning(true);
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

  // Bind pure audio-only srcObject & reconcile ownership whenever stream or RemoteVoicePlayer pump status changes
  createEffect(() => {
    const el = audioEl();
    const st = audioPlaybackStream();
    const extPumped = externallyPumped();
    if (!el) return;
    if (el.srcObject !== st) {
      el.srcObject = st;
    }
    const { deafOrPeerMuted, linearGain } = computeEffectiveLinearGain();
    if (extPumped || deafOrPeerMuted || !needsWebAudioBoost(linearGain)) {
      teardownLocalWebAudio();
      syncGainAndMute();
    } else {
      ensureLocalSinkBoostGraph(st);
      syncGainAndMute();
    }
    if (st) tryPlay();
  });

  // Reactively sync global output volume, deafen, per-peer 0..200% gain/mute, and WebAudio running state
  createEffect(() => {
    void deviceState().outputVolumePct;
    void deviceState().speakerDeafened;
    void streamingStudioPrefs().soundshareMixVolumePct;
    void streamingStudioPrefs().voiceDuckingPct;
    void remoteVoicePeers();
    void peerGainSpec();
    void externallyPumped();
    void localGraphRunning();
    syncGainAndMute();
  });

  // Apply speaker output sink ID to both <audio> element and shared sink AudioContext
  createEffect(() => {
    const el = audioEl();
    const sink = deviceState().speakerDeviceId;
    if (!el) return;
    void deviceManager.applyOutputSink(el, sink).catch(() => false);
    const ctxWithSink = sinkCtxRef as unknown as { setSinkId?: (id: string) => Promise<void> } | null;
    if (ctxWithSink && typeof ctxWithSink.setSinkId === 'function') {
      void ctxWithSink.setSinkId(!sink || sink === 'default' ? '' : sink).catch(() => undefined);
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
    audioEl()?.setAttribute('playsinline', '');
    const unsubPump = subscribeWebAudioPumpRegistry(() => setPumpTick((n) => n + 1));
    const unsubPeer = subscribePeerAudioPrefs(() => setPeerAudioTick((n) => n + 1));
    const onSharedState = () => {
      setLocalGraphRunning(sinkCtxRef?.state === 'running');
      syncGainAndMute();
    };
    sharedSinkStateListeners.add(onSharedState);

    const onGesture = () => tryPlay();
    document.addEventListener('pointerdown', onGesture, { once: true });
    document.addEventListener('keydown', onGesture, { once: true });
    onCleanup(() => {
      unsubPump();
      unsubPeer();
      sharedSinkStateListeners.delete(onSharedState);
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
      teardownLocalWebAudio();
      const el = audioEl();
      if (el) el.srcObject = null;
    });
  });

  return (
    <>
      <audio
        ref={setAudioEl}
        class="nt98-remote-audio-sink"
        autoplay
        muted={
          Boolean(deviceState().speakerDeafened) ||
          peerGainSpec().muted ||
          externallyPumped() ||
          localGraphRunning()
        }
        data-tile-id={props.tileId}
        aria-hidden="true"
        onLoadedMetadata={tryPlay}
      />
      <Show when={needsGestureUnlock()}>
        <button
          type="button"
          class="win98-btn win98-btn-primary nt98-audio-unlock-cta"
          data-testid={`nt98-audio-unlock-${props.tileId}`}
          role="alert"
          aria-label="Click to unlock remote call audio playback"
          onClick={() => {
            setNeedsGestureUnlock(false);
            tryPlay();
          }}
        >
          Click to Unlock Call Audio
        </button>
      </Show>
    </>
  );
};

export const RemoteVoiceAudioSinks: Component = () => {
  const [streamTracksRev, setStreamTracksRev] = createSignal(0);

  // Subscribe to dynamic addtrack / removetrack on remote streams so late-arriving screen-share audio mounts immediately
  createEffect(() => {
    const entries = remoteMediaStreams();
    const cleanups: Array<() => void> = [];
    for (const entry of entries) {
      const st = entry.stream;
      if (!st || typeof st.addEventListener !== 'function') continue;
      const bump = () => setStreamTracksRev((n) => n + 1);
      st.addEventListener('addtrack', bump);
      st.addEventListener('removetrack', bump);
      cleanups.push(() => {
        st.removeEventListener('addtrack', bump);
        st.removeEventListener('removetrack', bump);
      });
    }
    onCleanup(() => {
      for (const fn of cleanups) fn();
    });
  });

  const voiceTileIds = createMemo<string[]>(
    () => {
      void streamTracksRev();
      return remoteMediaStreams()
        .filter(
          (e) =>
            e.kind === 'voice' ||
            (e.kind === 'screen' && (e.stream?.getAudioTracks?.().length ?? 0) > 0),
        )
        .map((e) => e.tileId);
    },
    [],
    {
      equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    },
  );

  return (
    <div class="nt98-remote-audio-host">
      <For each={voiceTileIds()}>{(tileId) => <RemoteVoiceAudioSink tileId={tileId} />}</For>
    </div>
  );
};
