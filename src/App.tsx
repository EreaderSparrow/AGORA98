import {
  type Component,
  ErrorBoundary,
  For,
  type JSX,
  Show,
  Suspense,
  createMemo,
  createSignal,
  lazy,
  onCleanup,
  onMount,
} from 'solid-js';
import { parsePopoutQuery } from './bridge/popoutWindowManager';
import { isMacOsPlatform, isTauriRuntime } from './bridge/tauriIpc';
import type { WorkspaceColumnId } from './types/nt98';

/* Code-split PopoutShell vs. heavy MainConsoleApp so `?popout=...` OS windows
   NEVER evaluate `consoleStore.ts`, `LiveRelayClient`, or `WebRtcPeerMesh` (~250 MB RAM saved per popout!).
   Note: Main console components (formerly static `import { GuildRail } from './components/GuildRail'`
   and `import { HomeHubView } from './components/HomeHubView'`) are dynamically imported inside
   `MainConsoleApp` ONLY when the window is NOT in `?popout=...` mode. */
const PopoutShell = lazy(() =>
  import('./components/PopoutShell').then((m) => ({ default: m.PopoutShell })),
);
const MobileAppShell = lazy(() =>
  import('./components/MobileAppShell').then((m) => ({ default: m.MobileAppShell })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const GettingStartedModal = lazy(() =>
  import('./components/GettingStartedModal').then((m) => ({ default: m.GettingStartedModal })),
);
const UncappedScreenShareModal = lazy(() =>
  import('./components/UncappedScreenShareModal').then((m) => ({
    default: m.UncappedScreenShareModal,
  })),
);
const CryptoInspectorModal = lazy(() =>
  import('./components/CryptoInspectorModal').then((m) => ({ default: m.CryptoInspectorModal })),
);
const RelaySettingsModal = lazy(() =>
  import('./components/RelaySettingsModal').then((m) => ({ default: m.RelaySettingsModal })),
);
const ProfileSetupModal = lazy(() =>
  import('./components/ProfileSetupModal').then((m) => ({ default: m.ProfileSetupModal })),
);

const SLOT_NAMES = ['left', 'middle', 'right'] as const;

/* ==========================================================================
   Main Desktop & Mobile Console Shell (lazy-loaded ONLY when NOT `?popout=...`)
   ========================================================================== */

const MainConsoleApp = lazy(async () => {
  const [
    { ConsoleViewport, RightDockPanel },
    { GuildRail },
    { HomeHubView },
    { IncomingCallBanner },
    { LiveVoiceScreenDeck, mediaStageHasContent, mediaStageHasVideo },
    { RemoteVoiceAudioSinks },
    { MenuBar },
    { InAppNotificationToasts },
    { Nt98Icon },
    { PanelSplitter },
    { ServerSidebar },
    { StatusBar },
    { TitleBar },
    { UserProfileHardwareDock },
    { Win98Tooltip },
    { WindowResizeGrips },
    { isEcoModeActive, syncEcoDatasetOnBoot },
    {
      computeDockedChatStyle,
      computeDockedStageStyle,
      isStageFirstOrder,
      restoreAllPopoutHudClicks,
    },
    store,
  ] = await Promise.all([
    import('./components/ConsoleViewport'),
    import('./components/GuildRail'),
    import('./components/HomeHubView'),
    import('./components/IncomingCallBanner'),
    import('./components/LiveVoiceScreenDeck'),
    import('./components/MediaStreamVideo'),
    import('./components/MenuBar'),
    import('./components/NotificationMuteMenu'),
    import('./components/Nt98Icons'),
    import('./components/PanelSplitter'),
    import('./components/ServerSidebar'),
    import('./components/StatusBar'),
    import('./components/TitleBar'),
    import('./components/UserProfileHardwareDock'),
    import('./components/Win98Tooltip'),
    import('./components/WindowResizeGrips'),
    import('./components/ecoModeHelper'),
    import('./components/stageLayoutHelper'),
    import('./state/consoleStore'),
  ]);

  const {
    activeChannel,
    activeNavMode,
    closeGettingStartedModal,
    closeSettingsModal,
    crispPixelMode,
    cryptoModalOpen,
    dockBackOsWindow,
    gettingStartedModalOpen,
    hasAnyServer,
    initConsoleRuntime,
    isMobileViewport,
    isPanelPoppedOut,
    layoutConfig,
    normalizeColumnOrder,
    openGettingStartedModal,
    poppedOutWindows,
    profileSetupModalOpen,
    relayModalOpen,
    scaledMinBounds,
    screenShareModalOpen,
    setCryptoModalOpen,
    setHoverStatusHint,
    setProfileSetupModalOpen,
    setRelayModalOpen,
    setScreenShareModalOpen,
    setUiScale,
    settingsModalOpen,
    traySuspended,
    uiScale,
    updateLayoutConfig,
    userPrefs,
  } = store;

  const LoadedMainConsoleApp: Component = () => {
  const [autotestBanner, setAutotestBanner] = createSignal<string | null>(null);
  const [qaBanner, setQaBanner] = createSignal<string | null>(null);

  onMount(() => {
    syncEcoDatasetOnBoot();
    const dispose = initConsoleRuntime();

    // Cache pre-mount OTA progress / update feedback events so lazy SettingsModal always hydrates them
    const onApkProgressCache = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail;
      if (detail && typeof detail === 'object') {
        (window as unknown as { __NT98_LAST_APK_PROGRESS__?: unknown }).__NT98_LAST_APK_PROGRESS__ =
          detail;
      }
    };
    const onUpdateFeedbackCache = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail;
      if (detail && typeof detail === 'object') {
        (
          window as unknown as { __NT98_LAST_UPDATE_INSTALL_FEEDBACK__?: unknown }
        ).__NT98_LAST_UPDATE_INSTALL_FEEDBACK__ = detail;
      }
    };
    window.addEventListener('nt98:apk-update-progress', onApkProgressCache);
    window.addEventListener('nt98:update-install-feedback', onUpdateFeedbackCache);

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
      window.removeEventListener('nt98:apk-update-progress', onApkProgressCache);
      window.removeEventListener('nt98:update-install-feedback', onUpdateFeedbackCache);
      dispose();
    });
  });

  const cfg = layoutConfig;
  const bounds = scaledMinBounds;
  const dock = () => cfg().mediaStageDock;
  const orderedCols = createMemo(() => normalizeColumnOrder(cfg().columnOrder));

  const part1Popped = () => isPanelPoppedOut('part1', 'main');
  const part1PoppedWin = () => poppedOutWindows().find((w) => w.kind === 'part1');

  const part2Popped = () => isPanelPoppedOut('part2');
  const part2PoppedWin = () => poppedOutWindows().find((w) => w.kind === 'part2');

  const part3Popped = () => isPanelPoppedOut('part3');
  const part3PoppedWin = () => poppedOutWindows().find((w) => w.kind === 'part3');

  const stagePopped = () => isPanelPoppedOut('stage', 'main');
  const stagePoppedWin = () => poppedOutWindows().find((w) => w.kind === 'stage');
  const chatPopped = () => isPanelPoppedOut('chat', activeChannel()?.id);
  const chatPoppedWin = () =>
    poppedOutWindows().find((w) => w.kind === 'chat' && w.targetId === activeChannel()?.id);

  const stageDocked = () => mediaStageHasContent() || stagePopped();
  const stageFirst = () => isStageFirstOrder(dock());

  const isFixedColumnExpanded = (col: WorkspaceColumnId): boolean => {
    if (col === 'part1') return !cfg().leftSidebarCollapsed && !part1Popped();
    if (col === 'part3') return cfg().rightPanelOpen && !part3Popped();
    return false;
  };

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
        data-workspace-slot="left"
        data-workspace-part="part1"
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
        data-workspace-slot="middle"
        data-workspace-part="part2"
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
          <div class="nt98-dock-stage" style={stageStyle()}>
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

  const renderColumnPart = (part: WorkspaceColumnId, slotIdx: number) => {
    const slotName = () => SLOT_NAMES[slotIdx] ?? 'middle';

    if (part === 'part1') {
      return (
        <Show
          when={!part1Popped()}
          fallback={
            <div
              class="nt98-dock-left"
              data-workspace-slot={slotName()}
              data-workspace-part="part1"
              style={{
                width: `${Math.max(196, Math.min(248, cfg().leftSidebarWidthPx))}px`,
                'min-width': '184px',
              }}
            >
              <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
                <strong>
                  <Nt98Icon name="popout" /> Channels &amp; Controls popped out
                </strong>
                <span>Active in its own movable OS window.</span>
                <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => {
                      const w = part1PoppedWin();
                      void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                    }}
                  >
                    <Nt98Icon name="ghost" /> <span>Restore Clicks</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary"
                    onClick={() => {
                      const w = part1PoppedWin();
                      if (w) void dockBackOsWindow(w.windowLabel);
                    }}
                  >
                    <Nt98Icon name="dock-return" /> <span>Dock Back</span>
                  </button>
                </div>
              </div>
            </div>
          }
        >
          <Show
            when={!cfg().leftSidebarCollapsed}
            fallback={
              <button
                type="button"
                class="win98-btn nt98-dock-expander is-left"
                data-workspace-slot={slotName()}
                data-workspace-part="part1"
                aria-label="Show Servers Sidebar"
                onClick={() => updateLayoutConfig({ leftSidebarCollapsed: false })}
                data-tip-title="Show Channels & Controls"
                data-tip="Expand the servers, channels, voice rooms, and hardware dock column."
              >
                <Nt98Icon name={slotIdx === 2 ? 'chevron-left' : 'chevron-right'} size={11} />
              </button>
            }
          >
            <div
              class="nt98-dock-left"
              data-workspace-slot={slotName()}
              data-workspace-part="part1"
              style={{
                width: `${Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)}px`,
                'min-width': `${Math.min(184, bounds().sidebarMinW)}px`,
              }}
            >
              <ServerSidebar />
            </div>
          </Show>
        </Show>
      );
    }

    if (part === 'part3') {
      return (
        <Show
          when={!part3Popped()}
          fallback={
            <div
              class="nt98-dock-right"
              data-workspace-slot={slotName()}
              data-workspace-part="part3"
              style={{
                width: `${Math.max(196, Math.min(264, cfg().rightPanelWidthPx))}px`,
                'min-width': '184px',
              }}
            >
              <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
                <strong>
                  <Nt98Icon name="popout" /> Members &amp; Files popped out
                </strong>
                <span>Active in its own movable OS window.</span>
                <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="win98-btn"
                    onClick={() => {
                      const w = part3PoppedWin();
                      void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                    }}
                  >
                    <Nt98Icon name="ghost" /> <span>Restore Clicks</span>
                  </button>
                  <button
                    type="button"
                    class="win98-btn win98-btn-primary"
                    onClick={() => {
                      const w = part3PoppedWin();
                      if (w) void dockBackOsWindow(w.windowLabel);
                    }}
                  >
                    <Nt98Icon name="dock-return" /> <span>Dock Back</span>
                  </button>
                </div>
              </div>
            </div>
          }
        >
          <Show
            when={cfg().rightPanelOpen}
            fallback={
              <button
                type="button"
                class="win98-btn nt98-dock-expander is-right"
                data-workspace-slot={slotName()}
                data-workspace-part="part3"
                aria-label="Show Right Panel"
                onClick={() => updateLayoutConfig({ rightPanelOpen: true })}
                data-tip-title="Show Members & Files"
                data-tip="Open the Members and P2P File Share column."
              >
                <Nt98Icon name={slotIdx === 0 ? 'chevron-right' : 'chevron-left'} size={11} />
              </button>
            }
          >
            <div
              class="nt98-dock-right"
              data-workspace-slot={slotName()}
              data-workspace-part="part3"
              style={{
                width: `${Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)}px`,
                'min-width': `${Math.min(184, bounds().rightMinW)}px`,
              }}
            >
              <RightDockPanel />
            </div>
          </Show>
        </Show>
      );
    }

    // Part 2: Combined Voice/Video Console (2A) + Chat Console (2B) stacked vertically
    return (
      <div
        class="nt98-dock-center"
        data-workspace-slot={slotName()}
        data-workspace-part="part2"
        data-dock={dock()}
        style={{ 'min-width': `${Math.min(280, bounds().centerMinW)}px` }}
      >
        <Show
          when={!part2Popped()}
          fallback={
            <div class="nt98-popped-out-banner nt98-popped-out-banner-full win98-inset">
              <strong>
                <Nt98Icon name="popout" /> Chat &amp; Voice/Video Console popped out in an OS window
              </strong>
              <span>
                Both Chat and Voice/Video are active together in your detached OS window.
              </span>
              <div style={{ display: 'inline-flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                <button
                  type="button"
                  class="win98-btn"
                  data-testid="nt98-restore-clicks"
                  onClick={() => {
                    const w = part2PoppedWin();
                    void restoreAllPopoutHudClicks(w ? [w.windowLabel] : []);
                  }}
                >
                  <Nt98Icon name="ghost" /> <span>Restore HUD Clicks</span>
                </button>
                <button
                  type="button"
                  class="win98-btn win98-btn-primary"
                  onClick={() => {
                    const w = part2PoppedWin();
                    if (w) void dockBackOsWindow(w.windowLabel);
                  }}
                >
                  <Nt98Icon name="dock-return" /> <span>Click to Dock Back</span>
                </button>
              </div>
            </div>
          }
        >
          <Show when={stageDocked()}>
            <div class="nt98-dock-stage" style={stageStyle()}>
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

            <Show when={!stagePopped()}>
              <PanelSplitter
                axis="y"
                measureSelector=".nt98-dock-stage"
                value={() => cfg().mediaStageHeightPx}
                min={() =>
                  mediaStageHasVideo() ? bounds().stageVideoMinH : bounds().stageVoiceMinH
                }
                max={680}
                invert={!stageFirst()}
                defaultValue={340}
                order={1}
                onChange={(v) => updateLayoutConfig({ mediaStageHeightPx: v, preset: 'custom' })}
                tipTitle="Resize Voice & Video Stage"
                tip="Drag up or down to resize the Voice & Video Stage."
              />
            </Show>
          </Show>

          <div
            class="nt98-dock-chat"
            style={computeDockedChatStyle({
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
                    Messages, live typing previews, and read receipts are active in your detached
                    window.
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
        </Show>
      </div>
    );
  };

  const renderColumnSeamSplitter = (seamIdx: 0 | 1) => {
    const cols = () => orderedCols();
    const leftCol = () => cols()[seamIdx];
    const rightCol = () => cols()[seamIdx + 1];

    return (
      <Show when={isFixedColumnExpanded(leftCol()) || isFixedColumnExpanded(rightCol())}>
        {(() => {
          const resizeLeft = () => isFixedColumnExpanded(leftCol());
          const targetCol = () => (resizeLeft() ? leftCol() : rightCol());
          const isPart1 = () => targetCol() === 'part1';
          return (
            <PanelSplitter
              axis="x"
              invert={!resizeLeft()}
              measureSelector={isPart1() ? '.nt98-dock-left' : '.nt98-dock-right'}
              value={() =>
                isPart1()
                  ? Math.max(bounds().sidebarMinW, cfg().leftSidebarWidthPx)
                  : Math.max(bounds().rightMinW, cfg().rightPanelWidthPx)
              }
              min={() => (isPart1() ? bounds().sidebarMinW : bounds().rightMinW)}
              max={isPart1() ? 480 : 560}
              defaultValue={isPart1() ? 248 : 268}
              onChange={(v) =>
                updateLayoutConfig(
                  isPart1()
                    ? { leftSidebarWidthPx: v, preset: 'custom' }
                    : { rightPanelWidthPx: v, preset: 'custom' },
                )
              }
              tipTitle={isPart1() ? 'Resize Channels Column' : 'Resize Members & Files Column'}
              tip="Drag left or right to resize this workspace column."
            />
          );
        })()}
      </Show>
    );
  };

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
    } ${isEcoModeActive() ? 'nt98-eco-mode' : ''}`;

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
        fallback={
          <Suspense fallback={null}>
            <MobileAppShell />
          </Suspense>
        }
      >
        <TitleBar />
        <MenuBar />

        <div class="nt98-desktop-body">
          {/* Far-Left Guild & Home Rail */}
          <GuildRail />

          {/* Unified 3-Column Moveable Workspace Shell (Part 1, Part 2 [2A + 2B], Part 3) */}
          <div
            class="nt98-workspace nt98-dock-workspace"
            data-preset={cfg().preset}
            data-column-order={orderedCols().join(',')}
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
                <For each={orderedCols()}>
                  {(part, idx) => (
                    <>
                      <Show when={idx() === 1}>{renderColumnSeamSplitter(0)}</Show>
                      <Show when={idx() === 2}>{renderColumnSeamSplitter(1)}</Show>
                      {renderColumnPart(part, idx())}
                    </>
                  )}
                </For>
              </Show>
            </Show>
          </div>
        </div>

        <StatusBar />
        <WindowResizeGrips enabled={isTauriRuntime() && !isMacOsPlatform()} />
      </Show>

      {/* Managed hidden <audio> sinks for incoming WebRTC voice (always mounted on desktop & mobile) */}
      <RemoteVoiceAudioSinks />

      {/* Modals & Onboarding (code-split via Solid lazy() + Suspense + isolated ErrorBoundary) */}
      {(
        [
          {
            name: 'Settings',
            open: settingsModalOpen,
            close: closeSettingsModal,
            render: () => <SettingsModal />,
          },
          {
            name: 'Getting Started',
            open: gettingStartedModalOpen,
            close: closeGettingStartedModal,
            render: () => <GettingStartedModal />,
          },
          {
            name: 'Screen Share',
            open: screenShareModalOpen,
            close: () => setScreenShareModalOpen(false),
            render: () => <UncappedScreenShareModal />,
          },
          {
            name: 'Crypto Inspector',
            open: cryptoModalOpen,
            close: () => setCryptoModalOpen(false),
            render: () => <CryptoInspectorModal />,
          },
          {
            name: 'Relay Settings',
            open: relayModalOpen,
            close: () => setRelayModalOpen(false),
            render: () => <RelaySettingsModal />,
          },
          {
            name: 'Profile Setup',
            open: profileSetupModalOpen,
            close: () => setProfileSetupModalOpen(false),
            render: () => <ProfileSetupModal />,
          },
        ] as ReadonlyArray<{
          name: string;
          open: () => boolean;
          close: () => void;
          render: () => JSX.Element;
        }>
      ).map((entry) => (
        <Show when={entry.open()}>
          <ErrorBoundary
            fallback={(err, reset) => (
              <div class="nt98-modal-backdrop" role="alertdialog" aria-modal="true" aria-label={`${entry.name} Error`}>
                <div class="nt98-modal-window win98-outset" style={{ 'max-width': '420px', width: '92%' }}>
                  <div class="nt98-modal-titlebar">
                    <span class="nt98-modal-title">{entry.name} — Dialog Recovery</span>
                  </div>
                  <div style={{ padding: '12px', display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
                    <div style={{ 'font-size': '12px', color: 'var(--nt98-ui-text)' }}>
                      The {entry.name} dialog encountered an unexpected error and was isolated to protect your session.
                    </div>
                    <code
                      class="win98-inset"
                      style={{
                        padding: '6px 8px',
                        'font-size': '11px',
                        color: 'var(--nt98-danger-text, #ff6b6b)',
                        'word-break': 'break-word',
                      }}
                    >
                      {err instanceof Error ? err.message : String(err)}
                    </code>
                    <div style={{ display: 'flex', gap: '8px', 'justify-content': 'flex-end' }}>
                      <button
                        type="button"
                        class="win98-btn win98-btn-primary"
                        onClick={() => {
                          entry.close();
                          reset();
                        }}
                      >
                        Close &amp; Recover
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          >
            <Suspense fallback={null}>{entry.render()}</Suspense>
          </ErrorBoundary>
        </Show>
      ))}

      {/* Universal Hover Tooltip Overlay */}
      <Win98Tooltip />
    </main>
  );
  };

  return { default: LoadedMainConsoleApp };
});

/* ==========================================================================
   Top-Level App Router (`?popout=...` -> PopoutShell, else MainConsoleApp)
   ========================================================================== */

export const App: Component = () => {
  const popout = parsePopoutQuery();
  if (popout && popout.isPopout) {
    return (
      <ErrorBoundary
        fallback={(err, reset) => (
          <main class="nt98-popout-shell win98-outset" style={{ padding: '14px', gap: '10px' }}>
            <strong style={{ color: 'var(--nt98-ui-text)' }}>Pop-out Window Recovery</strong>
            <div style={{ 'font-size': '12px', color: 'var(--nt98-ui-muted)' }}>
              {err instanceof Error ? err.message : String(err)}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" class="win98-btn win98-btn-primary" onClick={reset}>
                Retry
              </button>
              <button
                type="button"
                class="win98-btn"
                onClick={() => {
                  try {
                    window.close();
                  } catch {
                    /* ignore */
                  }
                }}
              >
                Close Window
              </button>
            </div>
          </main>
        )}
      >
        <Suspense fallback={null}>
          <PopoutShell kind={popout.kind} targetId={popout.targetId} title={popout.title} />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return (
    <Suspense fallback={null}>
      <MainConsoleApp />
    </Suspense>
  );
};

export default App;
