/* ==========================================================================
   AGORA98 / NT98 — Global Incoming & Outgoing 1-on-1 Call Banner
   - Mounted globally in App.tsx (visible on both Desktop and Mobile whenever
     callSession().phase === 'incoming_ringing' || 'outgoing_ringing')
   - Plays a clean retro WebAudio dual-beep ring chime on incoming calls
     (tracks ONLY `isSpeakerDeafened()` memo so mic/volume changes never
     restart the AudioContext or double-chime!)
   - Strictly 0px corner geometry, zero blur shaders, Nt98Icon SVGs only
   ========================================================================== */

import {
  type Component,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from 'solid-js';
import {
  acceptIncomingCall,
  callSession,
  declineIncomingCall,
  deviceState,
  hangUpCall,
  isMobileViewport,
} from '../state/consoleStore';
import { Nt98Icon } from './Nt98Icons';

type AudioCtxCtor = typeof AudioContext;

function resolveAudioContextCtor(): AudioCtxCtor | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as unknown as {
    AudioContext?: AudioCtxCtor;
    webkitAudioContext?: AudioCtxCtor;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

function playDualBeepChime(ctx: AudioContext, gainScale: number): void {
  if (ctx.state === 'closed' || gainScale <= 0.001) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined);
  }
  const now = ctx.currentTime;
  const pulses = [
    { start: now + 0.01, dur: 0.095, f1: 880, f2: 1108.73 },
    { start: now + 0.165, dur: 0.11, f1: 880, f2: 1174.66 },
  ];

  for (const p of pulses) {
    const master = ctx.createGain();
    const peak = Math.min(0.18, 0.075 * gainScale);
    master.gain.setValueAtTime(0.0001, p.start);
    master.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), p.start + 0.012);
    master.gain.exponentialRampToValueAtTime(0.0001, p.start + p.dur);
    master.connect(ctx.destination);

    for (const freq of [p.f1, p.f2]) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, p.start);
      osc.connect(master);
      osc.start(p.start);
      osc.stop(p.start + p.dur + 0.015);
    }
  }
}

export const IncomingCallBanner: Component = () => {
  let bannerRef: HTMLDivElement | undefined;
  const [ringSilenced, setRingSilenced] = createSignal(false);

  const phase = () => callSession().phase;
  const isRinging = () => phase() === 'incoming_ringing' || phase() === 'outgoing_ringing';
  const isIncoming = () => phase() === 'incoming_ringing';
  const isSpeakerDeafened = createMemo(() => Boolean(deviceState().speakerDeafened));

  const peerLabel = () => {
    const s = callSession();
    const handle = s.peerHandle ? `@${s.peerHandle.replace(/^@+/, '')}` : '@peer';
    if (s.peerDisplayName && s.peerDisplayName.trim() && s.peerDisplayName !== s.peerHandle) {
      return `${s.peerDisplayName} (${handle})`;
    }
    return handle;
  };

  // Reset ring-silence flag each time a new callId arrives
  createEffect(() => {
    void callSession().callId;
    setRingSilenced(false);
  });

  // Clean retro WebAudio dual-beep ring chime while incoming call is ringing
  createEffect(() => {
    if (!isIncoming() || ringSilenced() || isSpeakerDeafened()) {
      return;
    }
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return;

    let ctx: AudioContext | null = null;
    try {
      ctx = new Ctor();
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const triggerChime = () => {
      if (!ctx || untrack(isSpeakerDeafened) || untrack(ringSilenced)) return;
      const dev = untrack(deviceState);
      const volScale = Math.max(0, Math.min(2, (dev.outputVolumePct ?? 100) / 100));
      playDualBeepChime(ctx, volScale);
    };

    triggerChime();
    const intervalId = globalThis.setInterval(triggerChime, 2600);

    const onGestureUnlock = () => {
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().then(triggerChime).catch(() => undefined);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', onGestureUnlock, { once: true });
      window.addEventListener('keydown', onGestureUnlock, { once: true });
    }

    onCleanup(() => {
      globalThis.clearInterval(intervalId);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', onGestureUnlock);
        window.removeEventListener('keydown', onGestureUnlock);
      }
      if (ctx && ctx.state !== 'closed') {
        void ctx.close().catch(() => undefined);
      }
    });
  });

  // Accessible alertdialog Escape dismissal (Decline incoming / Cancel outgoing) + polite focus
  createEffect(() => {
    if (!isRinging() || typeof window === 'undefined') return;
    const prevActive = document.activeElement as HTMLElement | null;
    const isTypingInField =
      prevActive &&
      (prevActive.tagName === 'INPUT' ||
        prevActive.tagName === 'TEXTAREA' ||
        prevActive.isContentEditable);
    const hasOpenModal = Boolean(document.querySelector('.nt98-modal-window'));
    if (!isTypingInField && !hasOpenModal) {
      queueMicrotask(() => {
        if (!document.querySelector('.nt98-modal-window')) {
          bannerRef?.querySelector<HTMLButtonElement>('button')?.focus();
        }
      });
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('.nt98-modal-window')) return;
        e.preventDefault();
        e.stopPropagation();
        if (isIncoming()) {
          void declineIncomingCall();
        } else {
          hangUpCall();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown);
    });
  });

  const btnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': 'var(--nt98-mobile-touch-min, 48px)',
          'min-width': 'var(--nt98-mobile-touch-min, 48px)',
          padding: '8px 12px',
          'font-size': '13px',
          'font-weight': '700',
        } as const)
      : ({ padding: '4px 10px', 'font-size': '0.74rem', 'font-weight': '700' } as const);

  return (
    <Show when={isRinging()}>
      <div
        ref={bannerRef}
        class={`nt98-call-ring-banner win98-window-frame ${
          isIncoming() ? 'is-incoming' : 'is-outgoing'
        } ${isMobileViewport() ? 'is-mobile' : 'is-desktop'}`}
        role="alertdialog"
        aria-label={
          isIncoming()
            ? `Incoming encrypted call from ${peerLabel()}`
            : `Calling ${peerLabel()}`
        }
      >
        <div class="nt98-call-ring-info">
          <span class="nt98-call-ring-pulse" aria-hidden="true" />
          <Nt98Icon name={callSession().withVideo ? 'video' : 'phone'} />
          <div class="nt98-call-ring-text" aria-live="assertive">
            <Show
              when={isIncoming()}
              fallback={
                <>
                  <strong class="nt98-call-ring-title">
                    Calling @{callSession().peerHandle?.replace(/^@+/, '') || 'peer'}...
                  </strong>
                  <span class="nt98-call-ring-sub">
                    Waiting for encrypted {callSession().withVideo ? 'video' : 'voice'} call answer
                  </span>
                </>
              }
            >
              <strong class="nt98-call-ring-title">
                Incoming {callSession().withVideo ? 'Video' : 'Voice'} Call — {peerLabel()}
              </strong>
              <span class="nt98-call-ring-sub">
                256-Bit End-to-End Encrypted Direct Call
              </span>
            </Show>
          </div>
          <span class="nt98-badge nt98-badge-green">
            <Nt98Icon name="lock" /> E2EE
          </span>
        </div>

        <div
          class="nt98-call-ring-actions"
          style={
            isMobileViewport() ? { gap: 'var(--nt98-mobile-touch-gap, 8px)' } : undefined
          }
        >
          <Show
            when={isIncoming()}
            fallback={
              <button
                type="button"
                class="win98-btn win98-btn-danger"
                style={btnStyle()}
                onClick={() => hangUpCall()}
                data-tip-title="Cancel Outgoing Call"
                data-tip="Stop ringing and cancel this call."
              >
                <Nt98Icon name="phone-off" /> <span>Cancel</span>
              </button>
            }
          >
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={btnStyle()}
              onClick={() => void acceptIncomingCall(false)}
              data-tip-title="Accept Voice Only"
              data-tip="Answer this encrypted call with microphone audio only."
            >
              <Nt98Icon name="phone" /> <span>Accept Voice</span>
            </button>

            <button
              type="button"
              class="win98-btn win98-btn-primary"
              style={btnStyle()}
              onClick={() => void acceptIncomingCall(true)}
              data-tip-title="Accept with Camera Video"
              data-tip="Answer this encrypted call with both voice and webcam enabled."
            >
              <Nt98Icon name="video" /> <span>Accept Video</span>
            </button>

            <Show when={!ringSilenced()}>
              <button
                type="button"
                class="win98-btn"
                style={
                  isMobileViewport()
                    ? {
                        'min-height': 'var(--nt98-mobile-touch-min, 48px)',
                        'min-width': 'var(--nt98-mobile-touch-min, 48px)',
                        padding: '8px 10px',
                        'font-size': '12px',
                      }
                    : { padding: '4px 8px', 'font-size': '0.7rem' }
                }
                onClick={() => setRingSilenced(true)}
                aria-label="Silence Ringtone"
                data-tip-title="Silence Ringtone"
                data-tip="Mute the ringing chime while deciding."
              >
                <Nt98Icon name="speaker-off" />
              </button>
            </Show>

            <button
              type="button"
              class="win98-btn win98-btn-danger"
              style={btnStyle()}
              onClick={() => void declineIncomingCall()}
              data-tip-title="Decline Call"
              data-tip="Decline this incoming call."
            >
              <Nt98Icon name="phone-off" /> <span>Decline</span>
            </button>
          </Show>
        </div>
      </div>
    </Show>
  );
};
