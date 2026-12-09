import {
  type Component,
  type JSX,
  Show,
  createEffect,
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
import { IncomingCallBanner } from './components/IncomingCallBanner';
import {
  LiveVoiceScreenDeck,
  mediaStageHasContent,
  mediaStageHasVideo,
} from './components/LiveVoiceScreenDeck';
import { RemoteVoiceAudioSinks } from './components/MediaStreamVideo';
import { MenuBar } from './components/MenuBar';
import { MobileAppShell } from './components/MobileAppShell';
import { InAppNotificationToasts } from './components/NotificationMuteMenu';
import { Nt98Icon } from './components/Nt98Icons';
import { PanelSplitter } from './components/PanelSplitter';
import { PopoutShell } from './components/PopoutShell';
import { ProfileSetupModal } from './components/ProfileSetupModal';
import { RelaySettingsModal } from './components/RelaySettingsModal';
import { ServerSidebar } from './components/ServerSidebar';
import { SettingsModal } from './components/SettingsModal';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { UncappedScreenShareModal } from './components/UncappedScreenShareModal';
import { UserProfileHardwareDock } from './components/UserProfileHardwareDock';
import { Win98Tooltip } from './components/Win98Tooltip';
import {
  computeDockedChatStyle,
  computeDockedStageStyle,
  restoreAllPopoutHudClicks,
} from './components/stageLayoutHelper';
import {
  activeChannel,
  activeMagneticDragTile,
  activeNavMode,
  callActive,
  callChatDrawerOpen,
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
  setHoverStatusHint,
  setHoveredMagneticZone,
  setUiScale,
  traySuspended,
  uiScale,
  updateLayoutConfig,
  userPrefs,
} from './state/consoleStore';
import type {
  DesktopTileId,
  MagneticSnapZone,
  MediaStageDockMode,
  PopoutPanelKind,
  RightPanelTabId,
} from './types/nt98';

/* ==========================================================================
   Magnetic Drop Zone Hit-Testing (24px Drag Threshold)
   ========================================================================== */

const MAGNETIC_DRAG_THRESHOLD_PX = 24;

const STAGE_DOCK_CYCLE: ReadonlyArray<MediaStageDockMode> = [
  'top',
  'bottom',
  'left',
  'right',
  'floating',
];

const RIGHT_TAB_CYCLE: ReadonlyArray<RightPanelTabId> = ['split', 'members', 'files'];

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

export function cycleMagneticTileDockByKeyboard(tile: DesktopTileId): void {
  const cur = layoutConfig();
  if (tile === 'files') {
    const idx = RIGHT_TAB_CYCLE.indexOf(cur.rightPanelTab);
    const nextTab = RIGHT_TAB_CYCLE[(idx + 1) % RIGHT_TAB_CYCLE.length];
    updateLayoutConfig({ rightPanelOpen: true, rightPanelTab: nextTab, preset: 'custom' });
    setHoverStatusHint(`Right panel view switched to ${nextTab}.`);
    return;
  }
  if (tile === 'stage') {
    const idx = STAGE_DOCK_CYCLE.indexOf(cur.mediaStageDock);
    const nextDock = STAGE_DOCK_CYCLE[(idx + 1) % STAGE_DOCK_CYCLE.length];
    updateLayoutConfig({ mediaStageDock: nextDock, preset: 'custom' });
    setHoverStatusHint(`Media Stage docked: ${nextDock}.`);
    return;
  }
  if (tile === 'chat') {
    const nonFloat: ReadonlyArray<MediaStageDockMode> = ['top', 'bottom', 'left', 'right'];
    const idx = nonFloat.indexOf(cur.mediaStageDock);
    const nextDock = nonFloat[(idx + 1) % nonFloat.length];
    updateLayoutConfig({ mediaStageDock: nextDock, preset: 'custom' });
    setHoverStatusHint(`Chat & Stage split rotated (Stage: ${nextDock}).`);
  }
}

/* ==========================================================================
   Main Desktop & Mobile Console Shell
   ========================================================================== */

const MainConsoleApp: Component = () => {
  let workspaceRef: HTMLDivElement | undefined;
  const [draggedTitle, setDraggedTitle] = createSignal('');
  const [autotestBanner, setAutotestBanner] = createSignal<string | null>(null);
  const [qaBanner, setQaBanner] = createSignal<string | null>(null);

  onMount(() => {
    const dispose = initConsoleRuntime();

    // Automated WebView Virtual Call & Media Telemetry Harness (`?autotest=webrtc`)
    if (typeof window !== 'undefined') {
      const searchParams = new URLSearchParams(window.location.search);
      if (searchParams.get('autotest') === 'webrtc') {
        setAutotestBanner('WEBRTC AUTOTEST: Loading virtual call harness...');
        void import('./bridge/webrtcVirtualCallHarness')
          .then((mod) => {
            const autoPromise = mod.maybeAutoRunVirtualCallFromLocation();
            if (autoPromise) {
              setAutotestBanner('WEBRTC AUTOTEST: Running 2-peer virtual call suite...');
              void autoPromise
                .then((report) => {
                  const passedCount = report.runs.filter((r) => r.ok).length;
                  setAutotestBanner(
                    `WEBRTC AUTOTEST: ${report.ok ? 'PASS' : 'PARTIAL'} (${passedCount}/${report.runs.length} runs in ${report.totalDurationMs}ms)`,
                  );
                })
                .catch((err) => {
                  setAutotestBanner(
                    `WEBRTC AUTOTEST ERROR: ${err instanceof Error ? err.message : String(err)}`,
                  );
                });
            } else {
              setAutotestBanner('WEBRTC AUTOTEST: Harness ready (__NT98_RUN_VIRTUAL_CALL_SUITE__)');
            }
          })
          .catch((err) => {
            setAutotestBanner(
              `WEBRTC AUTOTEST LOAD ERROR: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }

      // Virtual QA & Pixel-Truth Inspector v1 (`?autotest=qa` or `window.__NT98_QA_ENABLE__`)
      // Lazily imported: zero bytes parsed and zero work done in production startup.
      const qaFlag = (window as unknown as { __NT98_QA_ENABLE__?: unknown }).__NT98_QA_ENABLE__;
      if (searchParams.get('autotest') === 'qa' || Boolean(qaFlag)) {
        setQaBanner('VIRTUAL QA v1: Loading pixel-truth inspector...');
        void import('./bridge/virtualQaInspector')
          .then((mod) => {
            mod.installVirtualQaInspector();
            const autoPromise = mod.maybeAutoRunVirtualQaFromLocation((msg) =>
              setQaBanner(`VIRTUAL QA v1: ${msg}`),
            );
            if (!autoPromise) {
              setQaBanner('VIRTUAL QA v1: Ready (window.__NT98_QA__.runFullInAppVirtualQaSuite())');
              return;
            }
            void autoPromise
              .then((report) => {
                const s = report.summary;
                setQaBanner(
                  `VIRTUAL QA v1: ${report.ok ? 'PASS' : 'FAIL'} — ${s.pass} pass / ${s.fail} fail / ${s.skip} skip (${s.blockers} blockers) in ${report.durationMs}ms`,
                );
              })
              .catch((err) => {
                setQaBanner(`VIRTUAL QA v1 ERROR: ${err instanceof Error ? err.message : String(err)}`);
              });
          })
          .catch((err) => {
            setQaBanner(`VIRTUAL QA v1 LOAD ERROR: ${err instanceof Error ? err.message : String(err)}`);
          });
      }
    }

    // Global UI Scale Zoom Shortcuts: Ctrl/Cmd + (+/=), (-), (0) + Popout HUD Click-Through Restore (Ctrl/Cmd+Shift+G)
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.shiftKey && e.key.toLowerCase() === 'g') {
        const wins = poppedOutWindows();
        if (wins.length > 0) {
          e.preventDefault();
          void restoreAllPopoutHudClicks(wins.map((w) => w.windowLabel));
          setHoverStatusHint('Restored mouse clicks on popped-out Ghost HUD windows.');
        }
        return;
      }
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

  // Delegated Enter / Space keyboard dock-cycle on any `⠿` `[data-magnetic-tile]` grip
  const handleWorkspaceKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target as HTMLElement | null;
    if (!target || !target.hasAttribute('data-magnetic-tile')) return;
    const tile = target.dataset.magneticTile as DesktopTileId | undefined;
    if (!tile) return;
    e.preventDefault();
    cycleMagneticTileDockByKeyboard(tile);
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
  const isCallTheater = () => callActive() && !stagePopped() && dock() !== 'floating';
  const [theaterRightOpen, setTheaterRightOpen] = createSignal(false);
  createEffect(() => {
    if (!callActive()) setTheaterRightOpen(false);
  });
  const showRightPanel = () => (isCallTheater() ? theaterRightOpen() : cfg().rightPanelOpen);

  const stageStyle = (): JSX.CSSProperties =>
    computeDockedStageStyle({
      dock: dock(),
      cfg: cfg(),
      bounds: bounds(),
      stagePopped: stagePopped(),
      hasVideo: mediaStageHasVideo(),
    });

  const EmptyServersPanel: Component = () => (
    <div style={{ display: 'flex', flex: '1 1 0', 'min-width': 0, 'min-height': 0 }}>
      <div
        class="nt98-dock-left"
        style={{
          width: `${Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}px`,
          'min-width': `${Math.min(184, bounds().sidebarMinW)}px`,
        }}
      >
        <aside
          class="nt98-sidebar win98-outset-thin"
          aria-label="Servers Sidebar"
          style={{ 'justify-content': 'space-between' }}
        >
          <div class="nt98-sidebar-empty win98-inset" style={{ flex: '1 1 0' }}>
            <strong>No servers joined</strong>
            <span>Create a private encrypted server or paste an invite link on the right.</span>
          </div>
          <UserProfileHardwareDock />
        </aside>
      </div>

      <div
        style={{
          display: 'flex',
          'flex-direction': 'column',
          flex: '1 1 0',
          'min-width': 0,
          'min-height': 0,
          gap: '3px',
        }}
      >
        <Show when={mediaStageHasContent() || stagePopped()}>
          <div class="nt98-dock-stage" style={dock() === 'floating' ? undefined : stageStyle()}>
            <Show
              when={!stagePopped()}
              fallback={
                <div class="nt98-popped-out-banner win98-inset">
                  <span>
                    <Nt98Icon name="popout" /> Media Stage is popped out to its own OS window.
                  </span>
                  <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <button
                      type="button"
                      class="win98-btn"
                      data-testid="nt98-restore-clicks"
                      onClick={() => {
                        const w = stagePoppedWin();
                        void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                      }}
                    >
                      <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-primary"
                      onClick={() => {
                        const w = stagePoppedWin();
                        if (w) void dockBackOsWindow(w.windowLabel);
                      }}
                    >
                      <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                    </button>
                  </div>
                </div>
              }
            >
              <LiveVoiceScreenDeck />
            </Show>
          </div>
        </Show>

        <section
          class="nt98-empty-servers win98-inset"
          aria-label="No servers yet"
          style={{ flex: '1 1 0', 'min-height': 0 }}
        >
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
                <Nt98Icon name="plus" size={11} /> <span>Create Server</span>
              </button>
              <button
                type="button"
                class="win98-btn"
                onClick={() => openGettingStartedModal('join')}
                data-tip-title="Join Server"
                data-tip="Paste a friend's agora98:// invite link to join their server."
              >
                <Nt98Icon name="chevron-right" size={11} /> <span>Join Server</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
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
      <Show when={autotestBanner()}>
        {(msg) => (
          <div
            class="win98-outset-thin"
            data-testid="nt98-webrtc-autotest-banner"
            style={{
              padding: '3px 8px',
              'font-size': '11px',
              color: 'var(--nt98-status-accent)',
              'background-color': 'var(--nt98-ui-bg)',
              'border-bottom': '1px solid var(--nt98-status-accent-dim)',
              'flex-shrink': 0,
            }}
          >
            {msg()}
          </div>
        )}
      </Show>
      <Show when={qaBanner()}>
        {(msg) => (
          <div
            class="win98-outset-thin"
            data-testid="nt98-qa-autotest-banner"
            role="status"
            style={{
              padding: '3px 8px',
              'font-size': '11px',
              color: 'var(--nt98-status-accent)',
              'background-color': 'var(--nt98-ui-bg)',
              'border-bottom': '1px solid var(--nt98-status-accent-dim)',
              'flex-shrink': 0,
              'white-space': 'nowrap',
              overflow: 'hidden',
              'text-overflow': 'ellipsis',
            }}
          >
            {msg()}
          </div>
        )}
      </Show>

      {/* Global Incoming & Outgoing 1-on-1 Call Banner + In-App Notification Toasts */}
      <IncomingCallBanner />
      <InAppNotificationToasts />

      <Show
        when={!isMobileViewport()}
        fallback={<MobileAppShell />}
      >
        <TitleBar />
        <MenuBar />

        <div class="nt98-desktop-body">
          {/* Far-Left Guild & Home Rail */}
          <GuildRail />

          {/* Unified 3-Column Workspace Shell (Shared across Home Social Hub & Magnetic Server Mode) */}
          <div
            ref={workspaceRef}
            class="nt98-workspace nt98-dock-workspace"
            data-preset={cfg().preset}
            onPointerDown={handleWorkspacePointerDown}
            onKeyDown={handleWorkspaceKeyDown}
          >
            <Show
              when={activeNavMode() === 'server'}
              fallback={
                <div class="nt98-home-workspace">
                  <HomeHubView />
                </div>
              }
            >
              <Show when={hasAnyServer()} fallback={<EmptyServersPanel />}>
                {/* LEFT: Servers & Channels sidebar (drag-resizable / collapsible / scale-aware min) */}
                <Show
                  when={!cfg().leftSidebarCollapsed}
                  fallback={
                    <button
                      type="button"
                      class="win98-btn nt98-dock-expander is-left"
                      aria-label="Show Servers Sidebar"
                      onClick={() => updateLayoutConfig({ leftSidebarCollapsed: false })}
                      data-tip-title="Show Servers Sidebar"
                      data-tip="Expand the servers, channels and voice rooms sidebar."
                    >
                      <Nt98Icon name="chevron-right" size={11} />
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
                    measureSelector=".nt98-dock-left"
                    value={() => Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}
                    min={() => bounds().sidebarMinW}
                    max={480}
                    defaultValue={248}
                    onChange={(v) => updateLayoutConfig({ leftSidebarWidthPx: v, preset: 'custom' })}
                    tipTitle="Resize Sidebar"
                    tip="Drag left or right to resize the servers and channels sidebar."
                  />
                </Show>

                {/* CENTER: Media Stage dock + Chat console (switches to Call Theater Mode when in call) */}
                <div
                  class={`nt98-dock-center ${isCallTheater() ? 'is-call-theater' : ''} ${
                    isCallTheater() && !callChatDrawerOpen() ? 'is-chat-collapsed' : ''
                  }`}
                  data-dock={dock()}
                  style={{ 'min-width': `${Math.min(280, bounds().centerMinW)}px` }}
                >
                  <Show when={stageDocked()}>
                    <div
                      class="nt98-dock-stage"
                      style={isCallTheater() ? undefined : stageStyle()}
                    >
                      <Show
                        when={!stagePopped()}
                        fallback={
                          <div class="nt98-popped-out-banner win98-inset">
                            <span>
                              <Nt98Icon name="popout" /> Media Stage is popped out to its own OS
                              window.
                            </span>
                            <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                              <button
                                type="button"
                                class="win98-btn"
                                data-testid="nt98-restore-clicks"
                                onClick={() => {
                                  const w = stagePoppedWin();
                                  void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                                }}
                              >
                                <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                              </button>
                              <button
                                type="button"
                                class="win98-btn win98-btn-primary"
                                onClick={() => {
                                  const w = stagePoppedWin();
                                  if (w) void dockBackOsWindow(w.windowLabel);
                                }}
                              >
                                <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                              </button>
                            </div>
                          </div>
                        }
                      >
                        <LiveVoiceScreenDeck />
                      </Show>
                    </div>
                    <Show
                      when={
                        !isCallTheater() &&
                        !stagePopped() &&
                        (stageVertical() || mediaStageHasVideo())
                      }
                    >
                      <PanelSplitter
                        axis={stageVertical() ? 'x' : 'y'}
                        measureSelector=".nt98-dock-stage"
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
                    style={computeDockedChatStyle({
                      isCallTheater: isCallTheater(),
                      stageDocked: stageDocked(),
                      dock: dock(),
                      bounds: bounds(),
                    })}
                  >
                    <Show
                      when={!chatPopped()}
                      fallback={
                        <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
                          <strong>
                            <Nt98Icon name="popout" /> Chat Console is popped out in an OS window
                          </strong>
                          <span>
                            Messages, live typing previews, and read receipts are active in your
                            detached window.
                          </span>
                          <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                            <button
                              type="button"
                              class="win98-btn"
                              data-testid="nt98-restore-clicks"
                              onClick={() => {
                                const w = chatPoppedWin();
                                void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                              }}
                            >
                              <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                            </button>
                            <button
                              type="button"
                              class="win98-btn win98-btn-primary"
                              onClick={() => {
                                const w = chatPoppedWin();
                                if (w) void dockBackOsWindow(w.windowLabel);
                              }}
                            >
                              <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                            </button>
                          </div>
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

                {/* RIGHT: Persistent Members & P2P File Share dock panel (auto-collapsed during Call Theater Mode unless expanded) */}
                <Show
                  when={showRightPanel()}
                  fallback={
                    <button
                      type="button"
                      class="win98-btn nt98-dock-expander is-right"
                      aria-label="Show Right Panel"
                      onClick={() => {
                        if (isCallTheater()) setTheaterRightOpen(true);
                        else updateLayoutConfig({ rightPanelOpen: true });
                      }}
                      data-tip-title="Show Right Panel"
                      data-tip="Open the Members and P2P File Share panel."
                    >
                      <Nt98Icon name="chevron-left" size={11} />
                    </button>
                  }
                >
                  <PanelSplitter
                    axis="x"
                    invert
                    measureSelector=".nt98-dock-right"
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
            </Show>

            {/* Magnetic Drop Zone Overlay (active while dragging a tile grip >= 24px across Server or Home) */}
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
                    <span>
                      <Nt98Icon name="chevron-left" size={12} /> Left Column
                    </span>
                  </div>
                </Show>

                <div
                  class={`nt98-magnetic-zone is-right ${
                    hoveredMagneticZone() === 'right' ? 'is-hovered' : ''
                  }`}
                >
                  <span>
                    <Nt98Icon name="chevron-right" size={12} />{' '}
                    {activeMagneticDragTile() === 'files' ? 'Files Tab' : 'Right Column'}
                  </span>
                </div>

                <Show when={activeMagneticDragTile() !== 'files'}>
                  <div
                    class={`nt98-magnetic-zone is-top ${
                      hoveredMagneticZone() === 'top' ? 'is-hovered' : ''
                    }`}
                  >
                    <span>
                      <Nt98Icon name="chevron-up" size={12} /> Top Stage
                    </span>
                  </div>

                  <div
                    class={`nt98-magnetic-zone is-bottom ${
                      hoveredMagneticZone() === 'bottom' ? 'is-hovered' : ''
                    }`}
                  >
                    <span>
                      <Nt98Icon name="chevron-down" size={12} /> Bottom Deck
                    </span>
                  </div>
                </Show>

                <div
                  class={`nt98-magnetic-zone is-center ${
                    hoveredMagneticZone() === 'center' ? 'is-hovered' : ''
                  }`}
                >
                  <span>
                    <Nt98Icon name="window" size={12} />{' '}
                    {activeMagneticDragTile() === 'files' ? 'Split Members + Files' : 'Center Swap'}
                  </span>
                </div>

                <div
                  class={`nt98-magnetic-zone is-popout ${
                    hoveredMagneticZone() === 'popout' ? 'is-hovered' : ''
                  }`}
                >
                  <span>
                    <Nt98Icon name="popout" size={12} /> Pop Out OS Window
                  </span>
                </div>
              </div>
            </Show>
          </div>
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
