import {
  type Component,
  type JSX,
  Show,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { ConsoleViewport, RightDockPanel } from './components/ConsoleViewport';
import { CryptoInspectorModal } from './components/CryptoInspectorModal';
import { GettingStartedModal } from './components/GettingStartedModal';
import { LiveVoiceScreenDeck, mediaStageHasContent } from './components/LiveVoiceScreenDeck';
import { RemoteVoiceAudioSinks } from './components/MediaStreamVideo';
import { MenuBar } from './components/MenuBar';
import { ProfileSetupModal } from './components/ProfileSetupModal';
import { RelaySettingsModal } from './components/RelaySettingsModal';
import { ServerSidebar } from './components/ServerSidebar';
import { SettingsModal } from './components/SettingsModal';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { UncappedScreenShareModal } from './components/UncappedScreenShareModal';
import { Win98Tooltip } from './components/Win98Tooltip';
import {
  crispPixelMode,
  hasAnyServer,
  initConsoleRuntime,
  layoutConfig,
  openGettingStartedModal,
  traySuspended,
  updateLayoutConfig,
  userPrefs,
} from './state/consoleStore';

/* ==========================================================================
   Photoshop-style PointerEvent splitter (col-resize / row-resize)
   ========================================================================== */

interface PanelSplitterProps {
  /** 'x' = vertical bar dragged left/right (col-resize); 'y' = horizontal bar dragged up/down (row-resize) */
  axis: 'x' | 'y';
  value: () => number;
  min: number;
  max: number;
  /** Drag direction growing the panel is negative (panel sits right of / below the bar) */
  invert?: boolean;
  defaultValue: number;
  onChange: (next: number) => void;
  tipTitle: string;
  tip: string;
  order?: number;
}

const PanelSplitter: Component<PanelSplitterProps> = (props) => {
  const [dragging, setDragging] = createSignal(false);

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    e.preventDefault();
    const startPos = props.axis === 'x' ? e.clientX : e.clientY;
    const startValue = props.value();
    let raf = 0;
    let pending = startValue;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* capture unsupported */
    }
    setDragging(true);
    document.body.classList.add(props.axis === 'x' ? 'nt98-resizing-col' : 'nt98-resizing-row');

    const compute = (ev: PointerEvent) => {
      const pos = props.axis === 'x' ? ev.clientX : ev.clientY;
      const delta = (pos - startPos) * (props.invert ? -1 : 1);
      pending = Math.max(props.min, Math.min(props.max, Math.round(startValue + delta)));
    };

    const onMove = (ev: PointerEvent) => {
      compute(ev);
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          props.onChange(pending);
        });
      }
    };

    const onUp = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(ev.pointerId);
      } catch {
        /* already released */
      }
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      compute(ev);
      props.onChange(pending);
      setDragging(false);
      document.body.classList.remove('nt98-resizing-col', 'nt98-resizing-row');
    };

    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  };

  return (
    <div
      class={`nt98-splitter ${props.axis === 'x' ? 'nt98-splitter-v' : 'nt98-splitter-h'} ${
        dragging() ? 'is-dragging' : ''
      }`}
      role="separator"
      aria-orientation={props.axis === 'x' ? 'vertical' : 'horizontal'}
      style={props.order !== undefined ? { order: props.order } : undefined}
      onPointerDown={onPointerDown}
      onDblClick={() => props.onChange(props.defaultValue)}
      data-tip-title={props.tipTitle}
      data-tip={`${props.tip} Double-click to reset.`}
    />
  );
};

/* ==========================================================================
   App Shell
   ========================================================================== */

export const App: Component = () => {
  onMount(() => {
    const dispose = initConsoleRuntime();
    onCleanup(dispose);
  });

  const cfg = layoutConfig;
  const dock = () => cfg().mediaStageDock;
  const stageDocked = () => dock() !== 'floating' && mediaStageHasContent();
  const stageVertical = () => dock() === 'left' || dock() === 'right'; // stage sized by width
  const stageFirst = () => dock() === 'top' || dock() === 'left';

  const stageStyle = (): JSX.CSSProperties => {
    const order = stageFirst() ? 0 : 2;
    return stageVertical()
      ? { width: `${cfg().mediaStageWidthPx}px`, order }
      : { height: `${cfg().mediaStageHeightPx}px`, order };
  };

  const EmptyServersPanel: Component = () => (
    <section class="nt98-empty-servers win98-inset" aria-label="No servers yet">
      <div class="nt98-empty-servers-box win98-outset">
        <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '15px' }}>
          No servers yet
        </strong>
        <span style={{ color: 'var(--nt98-ui-muted)' }}>
          Create your own private end-to-end encrypted server, or paste a friend&apos;s agora98://
          invite link to join theirs. Nothing is stored in the cloud.
        </span>
        <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'justify-content': 'center' }}>
          <button
            type="button"
            class="win98-btn win98-btn-primary"
            onClick={() => openGettingStartedModal('create')}
            data-tip-title="Create Server"
            data-tip="Create a new private encrypted server with #general and a Voice Lounge in 1 click."
          >
            + Create Server
          </button>
          <button
            type="button"
            class="win98-btn"
            onClick={() => openGettingStartedModal('join')}
            data-tip-title="Join Server"
            data-tip="Paste a friend's agora98:// invite link to join their server."
          >
            → Join Server
          </button>
        </div>
      </div>
    </section>
  );

  return (
    <main
      data-theme={userPrefs().themePreset}
      data-accent={userPrefs().accentIntensity}
      style={{
        '--nt98-chat-font-size': `${userPrefs().chatFontSizePx}px`,
        '--nt98-preview-font-size': `${userPrefs().previewFontSizePx}px`,
      }}
      class={`nt98-shell win98-window-frame ${
        crispPixelMode() ? 'nt98-crisp-pixel' : 'nt98-smoothed-font'
      } ${traySuspended() ? 'nt98-tray-suspended' : ''} ${
        userPrefs().reduceAnimations ? 'nt98-reduce-motion' : ''
      }`}
    >
      <TitleBar />
      <MenuBar />

      <div class="nt98-workspace nt98-dock-workspace" data-preset={cfg().preset}>
        {/* LEFT: Servers & Channels sidebar (drag-resizable / collapsible) */}
        <Show
          when={!cfg().leftSidebarCollapsed}
          fallback={
            <button
              type="button"
              class="win98-btn nt98-dock-expander is-left"
              onClick={() => updateLayoutConfig({ leftSidebarCollapsed: false })}
              data-tip-title="Show Servers Sidebar"
              data-tip="Expand the servers, channels and voice rooms sidebar."
            >
              »
            </button>
          }
        >
          <div class="nt98-dock-left" style={{ width: `${cfg().leftSidebarWidthPx}px` }}>
            <ServerSidebar />
          </div>
          <PanelSplitter
            axis="x"
            value={() => cfg().leftSidebarWidthPx}
            min={180}
            max={420}
            defaultValue={248}
            onChange={(v) => updateLayoutConfig({ leftSidebarWidthPx: v, preset: 'custom' })}
            tipTitle="Resize Sidebar"
            tip="Drag left or right to resize the servers and channels sidebar."
          />
        </Show>

        {/* CENTER: Media Stage dock + Chat console */}
        <Show when={hasAnyServer()} fallback={<EmptyServersPanel />}>
          <div class="nt98-dock-center" data-dock={dock()}>
            <Show when={stageDocked()}>
              <div class="nt98-dock-stage" style={stageStyle()}>
                <LiveVoiceScreenDeck />
              </div>
              <PanelSplitter
                axis={stageVertical() ? 'x' : 'y'}
                value={() => (stageVertical() ? cfg().mediaStageWidthPx : cfg().mediaStageHeightPx)}
                min={stageVertical() ? 280 : 150}
                max={stageVertical() ? 860 : 640}
                invert={!stageFirst()}
                defaultValue={stageVertical() ? 460 : 280}
                order={1}
                onChange={(v) =>
                  updateLayoutConfig(
                    stageVertical()
                      ? { mediaStageWidthPx: v, preset: 'custom' }
                      : { mediaStageHeightPx: v, preset: 'custom' },
                  )
                }
                tipTitle="Resize Media Stage"
                tip="Drag to resize the voice, camera and screen-share stage."
              />
            </Show>
            <div class="nt98-dock-chat" style={{ order: stageDocked() && !stageFirst() ? 0 : 3 }}>
              <ConsoleViewport />
            </div>
          </div>

          {/* Floating media stage window (rendered over the entire app) */}
          <Show when={dock() === 'floating' && mediaStageHasContent()}>
            <LiveVoiceScreenDeck />
          </Show>

          {/* RIGHT: Members / P2P File Share dock panel */}
          <Show
            when={cfg().rightPanelOpen}
            fallback={
              <button
                type="button"
                class="win98-btn nt98-dock-expander is-right"
                onClick={() => updateLayoutConfig({ rightPanelOpen: true })}
                data-tip-title="Show Right Panel"
                data-tip="Open the Members and P2P File Share panel."
              >
                «
              </button>
            }
          >
            <PanelSplitter
              axis="x"
              invert
              value={() => cfg().rightPanelWidthPx}
              min={220}
              max={520}
              defaultValue={268}
              onChange={(v) => updateLayoutConfig({ rightPanelWidthPx: v, preset: 'custom' })}
              tipTitle="Resize Right Panel"
              tip="Drag left or right to resize the Members and P2P File Share panel."
            />
            <div class="nt98-dock-right" style={{ width: `${cfg().rightPanelWidthPx}px` }}>
              <RightDockPanel />
            </div>
          </Show>
        </Show>
      </div>

      <StatusBar />

      {/* Managed hidden <audio> sinks for incoming WebRTC voice */}
      <RemoteVoiceAudioSinks />

      {/* Modals & Onboarding */}
      <SettingsModal />
      <ProfileSetupModal />
      <GettingStartedModal />
      <UncappedScreenShareModal />
      <CryptoInspectorModal />
      <RelaySettingsModal />

      {/* Universal Hover Tooltip Overlay */}
      <Win98Tooltip />
    </main>
  );
};

export default App;
