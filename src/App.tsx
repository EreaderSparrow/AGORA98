import {
  type Component,
  type JSX,
  Show,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { parsePopoutQuery } from './bridge/popoutWindowManager';
import { ConsoleViewport, RightDockPanel } from './components/ConsoleViewport';
import { CryptoInspectorModal } from './components/CryptoInspectorModal';
import { GettingStartedModal } from './components/GettingStartedModal';
import { GuildRail } from './components/GuildRail';
import { HomeHubView } from './components/HomeHubView';
import {
  LiveVoiceScreenDeck,
  mediaStageHasContent,
  mediaStageHasVideo,
} from './components/LiveVoiceScreenDeck';
import { RemoteVoiceAudioSinks } from './components/MediaStreamVideo';
import { MenuBar } from './components/MenuBar';
import { MobileAppShell } from './components/MobileAppShell';
import { PopoutShell } from './components/PopoutShell';
import { ProfileSetupModal } from './components/ProfileSetupModal';
import { RelaySettingsModal } from './components/RelaySettingsModal';
import { ServerSidebar } from './components/ServerSidebar';
import { SettingsModal } from './components/SettingsModal';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { UncappedScreenShareModal } from './components/UncappedScreenShareModal';
import { Win98Tooltip } from './components/Win98Tooltip';
import {
  activeChannel,
  activeMagneticDragTile,
  activeNavMode,
  commitMagneticTileDrop,
  crispPixelMode,
  dockBackOsWindow,
  hasAnyServer,
  hoveredMagneticZone,
  initConsoleRuntime,
  isMobileViewport,
  isPanelPoppedOut,
  layoutConfig,
  openGettingStartedModal,
  popOutPanelToOsWindow,
  poppedOutWindows,
  scaledMinBounds,
  setActiveMagneticDragTile,
  setHoveredMagneticZone,
  setUiScale,
  traySuspended,
  uiScale,
  updateLayoutConfig,
  userPrefs,
} from './state/consoleStore';
import type { DesktopTileId, MagneticSnapZone, PopoutPanelKind } from './types/nt98';

/* ==========================================================================
   Photoshop-style PointerEvent splitter (col-resize / row-resize)
   ========================================================================== */

interface PanelSplitterProps {
  /** 'x' = vertical bar dragged left/right (col-resize); 'y' = horizontal bar dragged up/down (row-resize) */
  axis: 'x' | 'y';
  value: () => number;
  min: () => number;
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

  const resolveActualSize = (el: HTMLElement): number => {
    const target = (props.invert ? el.nextElementSibling : el.previousElementSibling) as
      | HTMLElement
      | null;
    if (!target) return props.value();
    const rect = target.getBoundingClientRect();
    const measured = props.axis === 'x' ? rect.width : rect.height;
    return measured > 0 ? Math.round(measured) : props.value();
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    e.preventDefault();
    const startPos = props.axis === 'x' ? e.clientX : e.clientY;
    const startValue = resolveActualSize(el);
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
      const minVal = props.min();
      pending = Math.max(minVal, Math.min(props.max, Math.round(startValue + delta)));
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

  const onKeyDown = (e: KeyboardEvent) => {
    const decKey = props.axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const incKey = props.axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key === decKey || e.key === incKey) {
      e.preventDefault();
      const dir = (e.key === incKey ? 1 : -1) * (props.invert ? -1 : 1);
      const cur = resolveActualSize(e.currentTarget as HTMLElement);
      const next = Math.max(props.min(), Math.min(props.max, cur + dir * 16));
      props.onChange(next);
    } else if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault();
      props.onChange(Math.max(props.min(), props.defaultValue));
    }
  };

  return (
    <div
      class={`nt98-splitter ${props.axis === 'x' ? 'nt98-splitter-v' : 'nt98-splitter-h'} ${
        dragging() ? 'is-dragging' : ''
      }`}
      role="separator"
      tabIndex={0}
      aria-label={props.tipTitle}
      aria-orientation={props.axis === 'x' ? 'vertical' : 'horizontal'}
      style={props.order !== undefined ? { order: props.order } : undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDblClick={() => props.onChange(Math.max(props.min(), props.defaultValue))}
      data-tip-title={props.tipTitle}
      data-tip={`${props.tip} Double-click or press Enter to reset.`}
    />
  );
};

/* ==========================================================================
   Magnetic Drop Zone Hit-Testing (24px Drag Threshold)
   ========================================================================== */

const MAGNETIC_DRAG_THRESHOLD_PX = 24;

function resolveZoneForPointer(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  tile?: DesktopTileId | null,
): MagneticSnapZone {
  const relX = (clientX - rect.left) / Math.max(1, rect.width);
  const relY = (clientY - rect.top) / Math.max(1, rect.height);
  const offsetY = clientY - rect.top;

  // Top-right corner `.nt98-magnetic-zone.is-popout` (`top: 10px; height: 54px; width: 25%`) or outside workspace bounds
  if (
    clientX < rect.left - 18 ||
    clientX > rect.right + 18 ||
    clientY < rect.top - 18 ||
    clientY > rect.bottom + 18 ||
    (relX > 0.73 && offsetY <= 68)
  ) {
    return 'popout';
  }
  if (tile === 'files') {
    return relX > 0.68 ? 'right' : 'center';
  }
  if (relX < 0.22) return 'left';
  if (relX > 0.78) return 'right';
  if (relY < 0.26) return 'top';
  if (relY > 0.74) return 'bottom';
  return 'center';
}

function popoutSpecForTile(
  tile: DesktopTileId,
  customTitle?: string,
): { kind: PopoutPanelKind; targetId: string; title: string } {
  if (tile === 'stage') {
    return {
      kind: 'stage',
      targetId: 'main',
      title: customTitle || 'AGORA98 Voice & Video Stage',
    };
  }
  if (tile === 'files') {
    return {
      kind: 'files',
      targetId: activeChannel()?.id || 'files',
      title: customTitle || 'AGORA98 P2P File Share',
    };
  }
  return {
    kind: 'chat',
    targetId: activeChannel()?.id || 'general',
    title: customTitle || `AGORA98 #${activeChannel()?.name || 'chat'}`,
  };
}

/* ==========================================================================
   Main Desktop & Mobile Console Shell
   ========================================================================== */

const MainConsoleApp: Component = () => {
  let workspaceRef: HTMLDivElement | undefined;
  const [draggedTitle, setDraggedTitle] = createSignal('');

  onMount(() => {
    const dispose = initConsoleRuntime();

    // Global UI Scale Zoom Shortcuts: Ctrl/Cmd + (+/=), (-), (0)
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        setUiScale(Math.round((uiScale() + 0.1) * 100) / 100);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        setUiScale(Math.round((uiScale() - 0.1) * 100) / 100);
      } else if (e.key === '0') {
        e.preventDefault();
        setUiScale(1.0);
      }
    };

    window.addEventListener('keydown', onGlobalKeyDown);
    onCleanup(() => {
      window.removeEventListener('keydown', onGlobalKeyDown);
      dispose();
    });
  });

  // Delegated 24px-threshold Magnetic Tile Drag from any `⠿` `[data-magnetic-tile]` grip
  const handleWorkspacePointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const grip = target?.closest('[data-magnetic-tile]') as HTMLElement | null;
    if (!grip) return;
    const tile = grip.dataset.magneticTile as DesktopTileId | undefined;
    if (!tile) return;

    const title = grip.dataset.magneticTitle || tile;
    const startX = e.clientX;
    const startY = e.clientY;
    let activated = false;

    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (!activated) {
        if (dist < MAGNETIC_DRAG_THRESHOLD_PX) return;
        activated = true;
        setDraggedTitle(title);
        setActiveMagneticDragTile(tile);
        document.body.classList.add('nt98-magnetic-dragging');
      }
      const rect = workspaceRef?.getBoundingClientRect();
      if (rect) {
        setHoveredMagneticZone(resolveZoneForPointer(ev.clientX, ev.clientY, rect, tile));
      }
    };

    const cleanupDrag = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEsc);
      document.body.classList.remove('nt98-magnetic-dragging');
      setActiveMagneticDragTile(null);
      setHoveredMagneticZone(null);
    };

    const onUp = () => {
      if (activated) {
        const zone = hoveredMagneticZone();
        if (zone === 'popout') {
          const spec = popoutSpecForTile(tile, title);
          void popOutPanelToOsWindow(spec.kind, spec.targetId, spec.title);
        } else if (zone) {
          commitMagneticTileDrop(tile, zone);
        }
      }
      cleanupDrag();
    };

    const onCancel = () => {
      cleanupDrag();
    };

    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') cleanupDrag();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEsc);
  };

  const cfg = layoutConfig;
  const bounds = scaledMinBounds;
  const dock = () => cfg().mediaStageDock;
  const stagePopped = () => isPanelPoppedOut('stage', 'main');
  const stagePoppedWin = () => poppedOutWindows().find((w) => w.kind === 'stage');
  const chatPopped = () => isPanelPoppedOut('chat', activeChannel()?.id);
  const chatPoppedWin = () =>
    poppedOutWindows().find((w) => w.kind === 'chat' && w.targetId === activeChannel()?.id);
  const stageDocked = () => dock() !== 'floating' && (mediaStageHasContent() || stagePopped());
  const stageVertical = () => dock() === 'left' || dock() === 'right';
  const stageFirst = () => dock() === 'top' || dock() === 'left';

  const stageStyle = (): JSX.CSSProperties => {
    const order = stageFirst() ? 0 : 2;
    if (stagePopped()) {
      return stageVertical()
        ? { width: `${Math.max(200, bounds().sidebarMinW)}px`, 'max-width': '48%', order }
        : { height: 'auto', order };
    }
    if (stageVertical()) {
      return {
        width: `${Math.max(bounds().centerMinW, cfg().mediaStageWidthPx)}px`,
        'min-width': 'min(200px, 46%)',
        'max-width': '50%',
        order,
      };
    }
    // Voice-only (no camera/screen video): hug compact voice bar height automatically.
    // Video/screen active: reserve full uncropped 16:9-capable stage height while keeping chat visible at 960x600 & 150% scale.
    if (!mediaStageHasVideo()) {
      return {
        height: 'auto',
        'min-height': `${Math.min(180, bounds().stageVoiceMinH)}px`,
        'max-height': 'min(42%, calc(100% - 170px))',
        order,
      };
    }
    return {
      height: `${Math.max(bounds().stageVideoMinH, cfg().mediaStageHeightPx)}px`,
      'min-height': '180px',
      'max-height': 'min(56%, calc(100% - 170px))',
      order,
    };
  };

  const EmptyServersPanel: Component = () => (
    <section class="nt98-empty-servers win98-inset" aria-label="No servers yet">
      <div class="nt98-empty-servers-box win98-outset">
        <strong style={{ color: 'var(--nt98-ui-text-bright)', 'font-size': '0.95rem' }}>
          No servers yet
        </strong>
        <span style={{ color: 'var(--nt98-ui-muted)' }}>
          Create your own private end-to-end encrypted server, or paste a friend&apos;s agora98://
          invite link to join theirs. Nothing is stored in the cloud.
        </span>
        <div
          style={{
            display: 'flex',
            gap: '6px',
            'flex-wrap': 'wrap',
            'justify-content': 'center',
          }}
        >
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

  const rootStyle = (): JSX.CSSProperties => ({
    '--nt98-ui-scale': String(uiScale()),
    '--nt98-chat-font-size': `calc(${userPrefs().chatFontSizePx}px * var(--nt98-ui-scale, 1))`,
    '--nt98-preview-font-size': `calc(${userPrefs().previewFontSizePx}px * var(--nt98-ui-scale, 1))`,
  });

  const rootClass = () =>
    `nt98-shell ${isMobileViewport() ? 'is-mobile' : 'is-desktop win98-window-frame'} ${
      crispPixelMode() ? 'nt98-crisp-pixel' : 'nt98-smoothed-font'
    } ${traySuspended() ? 'nt98-tray-suspended' : ''} ${
      userPrefs().reduceAnimations ? 'nt98-reduce-motion' : ''
    }`;

  return (
    <main
      data-theme={userPrefs().themePreset}
      data-accent={userPrefs().accentIntensity}
      style={rootStyle()}
      class={rootClass()}
    >
      <Show
        when={!isMobileViewport()}
        fallback={<MobileAppShell />}
      >
        <TitleBar />
        <MenuBar />

        <div class="nt98-desktop-body">
          {/* Far-Left Guild & Home Rail */}
          <GuildRail />

          {/* Home Social Hub OR Magnetic Server Tiling Workspace */}
          <Show
            when={activeNavMode() === 'server'}
            fallback={
              <div class="nt98-home-workspace">
                <HomeHubView />
              </div>
            }
          >
            <div
              ref={workspaceRef}
              class="nt98-workspace nt98-dock-workspace"
              data-preset={cfg().preset}
              onPointerDown={handleWorkspacePointerDown}
            >
              {/* LEFT: Servers & Channels sidebar (drag-resizable / collapsible / scale-aware min) */}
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
                <div
                  class="nt98-dock-left"
                  style={{
                    width: `${Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}px`,
                    'min-width': `${Math.min(184, bounds().sidebarMinW)}px`,
                  }}
                >
                  <ServerSidebar />
                </div>
                <PanelSplitter
                  axis="x"
                  value={() => Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}
                  min={() => bounds().sidebarMinW}
                  max={480}
                  defaultValue={248}
                  onChange={(v) => updateLayoutConfig({ leftSidebarWidthPx: v, preset: 'custom' })}
                  tipTitle="Resize Sidebar"
                  tip="Drag left or right to resize the servers and channels sidebar."
                />
              </Show>

              {/* CENTER: Media Stage dock + Chat console */}
              <Show when={hasAnyServer()} fallback={<EmptyServersPanel />}>
                <div
                  class="nt98-dock-center"
                  data-dock={dock()}
                  style={{ 'min-width': `${Math.min(280, bounds().centerMinW)}px` }}
                >
                  <Show when={stageDocked()}>
                    <div class="nt98-dock-stage" style={stageStyle()}>
                      <Show
                        when={!stagePopped()}
                        fallback={
                          <div class="nt98-popped-out-banner win98-inset">
                            <span>⧉ Media Stage is popped out to its own OS window.</span>
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              onClick={() => {
                                const w = stagePoppedWin();
                                if (w) void dockBackOsWindow(w.windowLabel);
                              }}
                            >
                              ↙ Click to Dock Back
                            </button>
                          </div>
                        }
                      >
                        <LiveVoiceScreenDeck />
                      </Show>
                    </div>
                    <Show when={!stagePopped() && (stageVertical() || mediaStageHasVideo())}>
                      <PanelSplitter
                        axis={stageVertical() ? 'x' : 'y'}
                        value={() =>
                          stageVertical() ? cfg().mediaStageWidthPx : cfg().mediaStageHeightPx
                        }
                        min={() =>
                          stageVertical() ? bounds().centerMinW : bounds().stageVideoMinH
                        }
                        max={stageVertical() ? 920 : 680}
                        invert={!stageFirst()}
                        defaultValue={stageVertical() ? 460 : 380}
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
                  </Show>

                  <div
                    class="nt98-dock-chat"
                    style={{
                      order: stageDocked() && !stageFirst() ? 0 : 3,
                      'min-width': stageVertical()
                        ? 'min(200px, 48%)'
                        : `${Math.min(260, bounds().centerMinW)}px`,
                    }}
                  >
                    <Show
                      when={!chatPopped()}
                      fallback={
                        <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
                          <strong>⧉ Chat Console is popped out in an OS window</strong>
                          <span>
                            Messages, live typing previews, and read receipts are active in your
                            detached window.
                          </span>
                          <button
                            type="button"
                            class="win98-btn win98-btn-primary"
                            onClick={() => {
                              const w = chatPoppedWin();
                              if (w) void dockBackOsWindow(w.windowLabel);
                            }}
                          >
                            ↙ Click to Dock Back
                          </button>
                        </div>
                      }
                    >
                      <ConsoleViewport />
                    </Show>
                  </div>
                </div>

                {/* Floating media stage window (rendered over the entire app when not OS popped out) */}
                <Show when={dock() === 'floating' && mediaStageHasContent() && !stagePopped()}>
                  <LiveVoiceScreenDeck />
                </Show>

                {/* RIGHT: Persistent Members & P2P File Share dock panel */}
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
                    value={() => Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)}
                    min={() => bounds().rightMinW}
                    max={560}
                    defaultValue={268}
                    onChange={(v) => updateLayoutConfig({ rightPanelWidthPx: v, preset: 'custom' })}
                    tipTitle="Resize Right Panel"
                    tip="Drag left or right to resize the Members and P2P File Share panel."
                  />
                  <div
                    class="nt98-dock-right"
                    style={{
                      width: `${Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)}px`,
                      'min-width': `${Math.min(184, bounds().rightMinW)}px`,
                    }}
                  >
                    <RightDockPanel />
                  </div>
                </Show>
              </Show>

              {/* Magnetic Drop Zone Overlay (active while dragging a tile grip >= 24px) */}
              <Show when={activeMagneticDragTile()}>
                <div class="nt98-magnetic-drop-overlay" aria-live="polite">
                  <div class="nt98-magnetic-banner win98-outset">
                    Dragging <strong>{draggedTitle()}</strong> — drop on a glowing zone to snap or
                    pop out (Esc to cancel)
                  </div>

                  <Show when={activeMagneticDragTile() !== 'files'}>
                    <div
                      class={`nt98-magnetic-zone is-left ${
                        hoveredMagneticZone() === 'left' ? 'is-hovered' : ''
                      }`}
                    >
                      <span>◧ Left Column</span>
                    </div>
                  </Show>

                  <div
                    class={`nt98-magnetic-zone is-right ${
                      hoveredMagneticZone() === 'right' ? 'is-hovered' : ''
                    }`}
                  >
                    <span>
                      {activeMagneticDragTile() === 'files' ? '◨ Files Tab' : '◨ Right Column'}
                    </span>
                  </div>

                  <Show when={activeMagneticDragTile() !== 'files'}>
                    <div
                      class={`nt98-magnetic-zone is-top ${
                        hoveredMagneticZone() === 'top' ? 'is-hovered' : ''
                      }`}
                    >
                      <span>⬒ Top Stage</span>
                    </div>

                    <div
                      class={`nt98-magnetic-zone is-bottom ${
                        hoveredMagneticZone() === 'bottom' ? 'is-hovered' : ''
                      }`}
                    >
                      <span>⬓ Bottom Deck</span>
                    </div>
                  </Show>

                  <div
                    class={`nt98-magnetic-zone is-center ${
                      hoveredMagneticZone() === 'center' ? 'is-hovered' : ''
                    }`}
                  >
                    <span>
                      {activeMagneticDragTile() === 'files'
                        ? '⊞ Split Members + Files'
                        : '⊞ Center Swap'}
                    </span>
                  </div>

                  <div
                    class={`nt98-magnetic-zone is-popout ${
                      hoveredMagneticZone() === 'popout' ? 'is-hovered' : ''
                    }`}
                  >
                    <span>⧉ Pop Out OS Window</span>
                  </div>
                </div>
              </Show>
            </div>
          </Show>
        </div>

        <StatusBar />
      </Show>

      {/* Managed hidden <audio> sinks for incoming WebRTC voice (always mounted on desktop & mobile) */}
      <RemoteVoiceAudioSinks />

      {/* Modals & Onboarding (ProfileSetupModal mounted last so mandatory first-run onboarding stays topmost) */}
      <SettingsModal />
      <GettingStartedModal />
      <UncappedScreenShareModal />
      <CryptoInspectorModal />
      <RelaySettingsModal />
      <ProfileSetupModal />

      {/* Universal Hover Tooltip Overlay */}
      <Win98Tooltip />
    </main>
  );
};

/* ==========================================================================
   Top-Level App Router (`?popout=...` -> PopoutShell, else MainConsoleApp)
   ========================================================================== */

export const App: Component = () => {
  const popout = parsePopoutQuery();
  if (popout && popout.isPopout) {
    return (
      <PopoutShell kind={popout.kind} targetId={popout.targetId} title={popout.title} />
    );
  }
  return <MainConsoleApp />;
};

export default App;
