import {
  type Component,
  For,
  type JSX,
  Show,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { ipcMinimizeWindow, ipcQuitApplication } from '../bridge/tauriIpc';
import {
  activeChannel,
  applyLayoutPreset,
  connectedVoiceRoomId,
  deviceState,
  hangUpCall,
  injectStaleOutOfOrderBurst,
  layoutConfig,
  liveScreenStats,
  localCameraStream,
  openFileSharePanel,
  openGettingStartedModal,
  openSecondPeerTab,
  openSettingsModal,
  popOutPanelToOsWindow,
  refreshRelayInspect,
  resetWorkspaceLayout,
  rotateCurrentChannelEpoch,
  runAppUpdateCheck,
  saveCustomLayoutPreset,
  seedRealLocalFile,
  setCryptoModalOpen,
  setRelayModalOpen,
  setRightPanelTab,
  setScreenShareModalOpen,
  setSidetoneEnabled,
  setUiScale,
  sidetoneEnabled,
  startNew100GbSeed,
  startVideoCall,
  startVoiceOnlyCall,
  testUnauthorizedKick,
  toggleCameraActive,
  toggleInteractiveDemoBot,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleTraySuspension,
  toggleUdpChaosMode,
  traySuspended,
  udpChaosEnabled,
  uiScale,
  updateLayoutConfig,
  userPrefs,
} from '../state/consoleStore';
import { APP_VERSION, type MediaStageDockMode, type WorkspaceLayoutPresetId } from '../types/nt98';

type MenuKey = 'file' | 'view' | 'servers' | 'media' | 'tools' | 'help' | null;

interface MenuItemProps {
  title: JSX.Element;
  sub?: JSX.Element;
  hint?: JSX.Element;
  tipTitle: string;
  tip: string;
  checked?: boolean;
  onSelect: () => void;
}

const MenuItem: Component<MenuItemProps> = (props) => (
  <button
    type="button"
    class={`nt98-menu-option ${props.checked ? 'is-checked' : ''}`}
    role="menuitem"
    onClick={() => props.onSelect()}
    data-tip-title={props.tipTitle}
    data-tip={props.tip}
  >
    <span class="nt98-menu-option-text">
      <span class="nt98-menu-option-title">
        {props.checked ? '● ' : ''}
        {props.title}
      </span>
      <Show when={props.sub}>
        <span class="nt98-menu-option-sub">{props.sub}</span>
      </Show>
    </span>
    <span class="nt98-menu-option-key">{props.hint}</span>
  </button>
);

const LAYOUT_PRESETS: Array<{
  id: WorkspaceLayoutPresetId;
  title: string;
  sub: string;
  tip: string;
}> = [
  {
    id: 'discord',
    title: 'Preset: Classic Discord',
    sub: 'Sidebar · stage on top · chat · members',
    tip: 'Familiar layout: servers sidebar, media stage docked on top, chat in the middle and the member list on the right.',
  },
  {
    id: 'streamer',
    title: 'Preset: Streamer / Stage Split',
    sub: 'Wide stage on the left · chat on the right · camera PiP',
    tip: 'A wide media stage on the left with chat beside it, and your own camera as a floating picture-in-picture tile.',
  },
  {
    id: 'studio',
    title: 'Preset: Pro Studio All-Panels',
    sub: 'Sidebar + stage + chat + Members & P2P File Share',
    tip: 'Everything visible at once: sidebar, media stage, chat, and a split right panel showing Members and the P2P File Share hub.',
  },
  {
    id: 'compact',
    title: 'Preset: Compact Focus',
    sub: 'Collapsed sidebars · floating mini stage',
    tip: 'Minimal chrome: sidebars collapsed and the media stage floating as a small movable window.',
  },
];

const DOCK_MODES: Array<{ mode: MediaStageDockMode; label: string }> = [
  { mode: 'top', label: 'Dock Media Stage: Top' },
  { mode: 'bottom', label: 'Dock Media Stage: Bottom' },
  { mode: 'left', label: 'Dock Media Stage: Left' },
  { mode: 'right', label: 'Dock Media Stage: Right' },
  { mode: 'floating', label: 'Float Media Stage Window' },
];

const UI_SCALE_PRESETS: Array<{ value: number; label: string }> = [
  { value: 0.8, label: 'UI Scale: 80%' },
  { value: 0.9, label: 'UI Scale: 90%' },
  { value: 1.0, label: 'UI Scale: 100% (Default)' },
  { value: 1.15, label: 'UI Scale: 115%' },
  { value: 1.25, label: 'UI Scale: 125%' },
  { value: 1.4, label: 'UI Scale: 140%' },
];

export const MenuBar: Component = () => {
  const [openMenu, setOpenMenu] = createSignal<MenuKey>(null);
  let menubarRef: HTMLElement | undefined;
  let menuFileInputRef: HTMLInputElement | undefined;

  const toggleMenu = (key: Exclude<MenuKey, null>) => {
    setOpenMenu((prev) => (prev === key ? null : key));
  };

  const hoverMenu = (key: Exclude<MenuKey, null>) => {
    if (openMenu() !== null && openMenu() !== key) {
      setOpenMenu(key);
    }
  };

  const closeAndRun = (fn: () => void) => {
    setOpenMenu(null);
    fn();
  };

  const openRealFilePicker = () => {
    menuFileInputRef?.click();
  };

  const stepUiScale = (delta: number) => {
    const next = Math.round((uiScale() + delta) * 100) / 100;
    setUiScale(next);
  };

  const currentScalePct = () => Math.round(uiScale() * 100);

  onMount(() => {
    const onDocumentMouseDown = (e: MouseEvent) => {
      if (openMenu() === null) return;
      const target = e.target as Node | null;
      if (menubarRef && target && !menubarRef.contains(target)) {
        setOpenMenu(null);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openMenu() !== null) {
        setOpenMenu(null);
      }
    };

    document.addEventListener('mousedown', onDocumentMouseDown);
    document.addEventListener('keydown', onKeyDown);

    onCleanup(() => {
      document.removeEventListener('mousedown', onDocumentMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    });
  });

  const Trigger: Component<{
    k: Exclude<MenuKey, null>;
    label: JSX.Element;
    tipTitle: string;
    tip: string;
  }> = (p) => (
    <button
      type="button"
      class={`nt98-menu-trigger ${openMenu() === p.k ? 'is-open' : ''}`}
      onClick={() => toggleMenu(p.k)}
      onMouseEnter={() => hoverMenu(p.k)}
      data-tip-title={p.tipTitle}
      data-tip={p.tip}
    >
      {p.label}
    </button>
  );

  return (
    <div class="nt98-menubar-wrap">
      <input
        ref={menuFileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) void seedRealLocalFile(f);
          e.currentTarget.value = '';
        }}
      />

      <nav ref={menubarRef} class="nt98-menubar" aria-label="AGORA98 Main Menu">
        <div class="nt98-menu-items">
          {/* FILE */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="file"
              label={
                <>
                  <u>F</u>ile
                </>
              }
              tipTitle="File Menu"
              tip="Send files, open the P2P File Share panel, edit your profile, open Settings, minimize to Gaming Tray, or exit AGORA98."
            />
            <Show when={openMenu() === 'file'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Send Encrypted File..."
                  sub="Direct zero-cache peer-to-peer transfer"
                  hint="Ctrl+O"
                  tipTitle="Send Encrypted File"
                  tip="Pick a file on your computer to stream directly to peers with zero cloud storage."
                  onSelect={() => closeAndRun(openRealFilePicker)}
                />
                <MenuItem
                  title="📁 P2P File Share Panel..."
                  sub="Drag & drop hub with live transfer progress"
                  hint="Files"
                  tipTitle="P2P File Share Panel"
                  tip="Open the dedicated P2P File Share panel for this server or private DM. Files go straight to your peer and never stay in history."
                  onSelect={() => closeAndRun(openFileSharePanel)}
                />
                <MenuItem
                  title="Edit Profile & Identity..."
                  sub="Display name, @handle, and key backup"
                  hint="Profile"
                  tipTitle="Edit Profile & Identity"
                  tip="Change your display name, @handle, status, avatar color, or back up your keys."
                  onSelect={() => closeAndRun(() => openSettingsModal('profile'))}
                />
                <MenuItem
                  title="Settings..."
                  sub="Audio, video, appearance, network & updates"
                  hint="Ctrl+,"
                  tipTitle="Settings"
                  tip="Configure microphone, speakers, camera, theme, fonts, UI scale, network, and updates."
                  onSelect={() => closeAndRun(() => openSettingsModal('audio-video'))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title={
                    traySuspended()
                      ? 'Resume Window from System Tray'
                      : 'Minimize to System Tray (0% GPU Gaming Mode)'
                  }
                  sub="Freeze UI animations & minimize while gaming"
                  hint={traySuspended() ? 'ON' : '0% GPU'}
                  tipTitle="Minimize to System Tray (0% GPU Gaming Mode)"
                  tip="Pauses UI rendering for 0.0% GPU usage and minimizes the window while keeping voice and encrypted messages connected."
                  onSelect={() =>
                    closeAndRun(() => {
                      const enteringTray = !traySuspended();
                      void toggleTraySuspension();
                      if (enteringTray) {
                        void ipcMinimizeWindow();
                      }
                    })
                  }
                />
                <MenuItem
                  title="Exit AGORA98"
                  sub="Quit the application cleanly"
                  hint="Quit"
                  tipTitle="Exit AGORA98"
                  tip="Close AGORA98 completely and release all background resources."
                  onSelect={() => closeAndRun(() => void ipcQuitApplication())}
                />
              </div>
            </Show>
          </div>

          {/* VIEW */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="view"
              label={
                <>
                  <u>V</u>iew
                </>
              }
              tipTitle="View Menu"
              tip="Magnetic tiling workspace, UI Scale zoom controls (80%-150%), dock positions, panel visibility, and OS pop-out windows."
            />
            <Show when={openMenu() === 'view'}>
              <div class="nt98-menu-dropdown nt98-menu-dropdown-wide" role="menu">
                <MenuItem
                  title="Zoom In"
                  sub={`Increase global UI scale (currently ${currentScalePct()}%)`}
                  hint="Ctrl/Cmd +"
                  tipTitle="Zoom In"
                  tip="Scale the entire AGORA98 console up by 10% (up to 150%)."
                  onSelect={() => closeAndRun(() => stepUiScale(0.1))}
                />
                <MenuItem
                  title="Zoom Out"
                  sub={`Decrease global UI scale (currently ${currentScalePct()}%)`}
                  hint="Ctrl/Cmd -"
                  tipTitle="Zoom Out"
                  tip="Scale the entire AGORA98 console down by 10% (down to 80%)."
                  onSelect={() => closeAndRun(() => stepUiScale(-0.1))}
                />
                <MenuItem
                  title="Reset Zoom"
                  sub="Restore global UI scale to 100%"
                  hint="Ctrl/Cmd 0"
                  tipTitle="Reset Zoom"
                  tip="Reset the global UI scale to 100% default."
                  onSelect={() => closeAndRun(() => setUiScale(1.0))}
                />
                <div class="nt98-menu-sep" />
                <For each={UI_SCALE_PRESETS}>
                  {(preset) => (
                    <MenuItem
                      title={preset.label}
                      hint={Math.abs(uiScale() - preset.value) < 0.01 ? 'Active' : ''}
                      checked={Math.abs(uiScale() - preset.value) < 0.01}
                      tipTitle={preset.label}
                      tip={`Set global UI scale to ${Math.round(preset.value * 100)}%.`}
                      onSelect={() => closeAndRun(() => setUiScale(preset.value))}
                    />
                  )}
                </For>
                <div class="nt98-menu-sep" />
                {LAYOUT_PRESETS.map((p) => (
                  <MenuItem
                    title={p.title}
                    sub={p.sub}
                    hint={layoutConfig().preset === p.id ? 'Active' : 'Apply'}
                    checked={layoutConfig().preset === p.id}
                    tipTitle={p.title}
                    tip={p.tip}
                    onSelect={() => closeAndRun(() => applyLayoutPreset(p.id))}
                  />
                ))}
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Save Custom Layout"
                  sub="Remember your current panel sizes & docks"
                  hint="Save"
                  checked={layoutConfig().preset === 'custom'}
                  tipTitle="Save Custom Layout"
                  tip="Store your current panel sizes, dock positions and tile placements as your Custom layout."
                  onSelect={() => closeAndRun(saveCustomLayoutPreset)}
                />
                <MenuItem
                  title="Reset Panel Positions"
                  sub="Return to the Classic Discord layout"
                  hint="Reset"
                  tipTitle="Reset Panel Positions"
                  tip="Restore every panel, splitter, dock and video tile to its default position."
                  onSelect={() => closeAndRun(resetWorkspaceLayout)}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Left Sidebar (Servers & Channels)"
                  hint={layoutConfig().leftSidebarCollapsed ? 'Hidden' : 'Shown'}
                  checked={!layoutConfig().leftSidebarCollapsed}
                  tipTitle="Toggle Left Sidebar"
                  tip="Show or hide the servers, channels and voice rooms sidebar."
                  onSelect={() =>
                    closeAndRun(() =>
                      updateLayoutConfig({
                        leftSidebarCollapsed: !layoutConfig().leftSidebarCollapsed,
                        preset: 'custom',
                      }),
                    )
                  }
                />
                <MenuItem
                  title="Right Panel"
                  hint={layoutConfig().rightPanelOpen ? 'Shown' : 'Hidden'}
                  checked={layoutConfig().rightPanelOpen}
                  tipTitle="Toggle Right Panel"
                  tip="Show or hide the right-hand Members and P2P File Share panel."
                  onSelect={() =>
                    closeAndRun(() =>
                      updateLayoutConfig({
                        rightPanelOpen: !layoutConfig().rightPanelOpen,
                        preset: 'custom',
                      }),
                    )
                  }
                />
                <MenuItem
                  title="Right Panel: Members"
                  hint="Tab"
                  checked={layoutConfig().rightPanelOpen && layoutConfig().rightPanelTab === 'members'}
                  tipTitle="Members Tab"
                  tip="Show the online & offline server members list on the right."
                  onSelect={() =>
                    closeAndRun(() => {
                      updateLayoutConfig({ rightPanelOpen: true, preset: 'custom' });
                      setRightPanelTab('members');
                    })
                  }
                />
                <MenuItem
                  title="Right Panel: 📁 P2P File Share"
                  hint="Tab"
                  checked={layoutConfig().rightPanelOpen && layoutConfig().rightPanelTab === 'files'}
                  tipTitle="P2P File Share Tab"
                  tip="Show the dedicated P2P File Share hub on the right."
                  onSelect={() => closeAndRun(openFileSharePanel)}
                />
                <MenuItem
                  title="Right Panel: Split (Members + Files)"
                  hint="Tab"
                  checked={layoutConfig().rightPanelOpen && layoutConfig().rightPanelTab === 'split'}
                  tipTitle="Split Tab"
                  tip="Show Members and the P2P File Share hub together, stacked on the right."
                  onSelect={() =>
                    closeAndRun(() => {
                      updateLayoutConfig({ rightPanelOpen: true, preset: 'custom' });
                      setRightPanelTab('split');
                    })
                  }
                />
                <div class="nt98-menu-sep" />
                {DOCK_MODES.map((d) => (
                  <MenuItem
                    title={d.label}
                    hint={layoutConfig().mediaStageDock === d.mode ? 'Active' : ''}
                    checked={layoutConfig().mediaStageDock === d.mode}
                    tipTitle={d.label}
                    tip="Choose where the voice, camera and screen-share media stage is docked."
                    onSelect={() =>
                      closeAndRun(() =>
                        updateLayoutConfig({ mediaStageDock: d.mode, preset: 'custom' }),
                      )
                    }
                  />
                ))}
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="⧉ Pop Out Media Stage to OS Window"
                  sub="Separate always-on-top window with Ghost Bar"
                  hint="Pop Out"
                  tipTitle="Pop Out Media Stage"
                  tip="Detach the Voice & Video Stage into its own OS window that can pin above games."
                  onSelect={() =>
                    closeAndRun(
                      () => void popOutPanelToOsWindow('stage', 'main', 'AGORA98 Voice & Video Stage'),
                    )
                  }
                />
                <MenuItem
                  title="⧉ Pop Out Chat Console to OS Window"
                  sub="Separate chat & live keystroke window"
                  hint="Pop Out"
                  tipTitle="Pop Out Chat"
                  tip="Detach the active channel chat into its own OS window."
                  onSelect={() =>
                    closeAndRun(
                      () =>
                        void popOutPanelToOsWindow(
                          'chat',
                          activeChannel()?.id || 'general',
                          `AGORA98 #${activeChannel()?.name || 'chat'}`,
                        ),
                    )
                  }
                />
                <MenuItem
                  title="⧉ Pop Out P2P File Share to OS Window"
                  sub="Separate zero-cache transfer deck"
                  hint="Pop Out"
                  tipTitle="Pop Out File Share"
                  tip="Detach the P2P File Share transfer deck into its own OS window."
                  onSelect={() =>
                    closeAndRun(
                      () =>
                        void popOutPanelToOsWindow(
                          'files',
                          activeChannel()?.id || 'files',
                          'AGORA98 P2P File Share',
                        ),
                    )
                  }
                />
              </div>
            </Show>
          </div>

          {/* SERVERS */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="servers"
              label={
                <>
                  <u>S</u>ervers
                </>
              }
              tipTitle="Servers Menu"
              tip="Create a new encrypted server, join a friend's invite link, or configure your relay."
            />
            <Show when={openMenu() === 'servers'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Create New Server..."
                  sub="1-click private server + shareable invite"
                  hint="+ New"
                  tipTitle="Create New Server"
                  tip="Launch a new private server in 1 click with #general, Voice Lounge, and an invite code."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('create'))}
                />
                <MenuItem
                  title="Join a Friend's Server..."
                  sub="Paste an agora98:// invite link"
                  hint="Join"
                  tipTitle="Join a Friend's Server"
                  tip="Paste an agora98:// invite code from a friend to join their encrypted room."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('join'))}
                />
                <MenuItem
                  title="Invite Friends & Relay..."
                  sub="Copy invite link or change relay server"
                  hint="F8"
                  tipTitle="Invite Friends & Relay Settings"
                  tip="Copy the invite link for this server or switch between Cloud and Self-Hosted relays."
                  onSelect={() => closeAndRun(() => setRelayModalOpen(true))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Show Member List"
                  sub="Toggle right-hand participants panel"
                  hint={
                    layoutConfig().rightPanelOpen && layoutConfig().rightPanelTab !== 'files'
                      ? 'Shown'
                      : 'Hidden'
                  }
                  tipTitle="Toggle Member List"
                  tip="Show or hide the list of online and offline members on the right side of the chat window."
                  onSelect={() =>
                    closeAndRun(() => {
                      const showing =
                        layoutConfig().rightPanelOpen && layoutConfig().rightPanelTab !== 'files';
                      if (showing) {
                        updateLayoutConfig({ rightPanelOpen: false, preset: 'custom' });
                      } else {
                        updateLayoutConfig({ rightPanelOpen: true, preset: 'custom' });
                        setRightPanelTab('members');
                      }
                    })
                  }
                />
              </div>
            </Show>
          </div>

          {/* VOICE & VIDEO */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="media"
              label={
                <>
                  <u>V</u>oice &amp; Video
                </>
              }
              tipTitle="Voice & Video Menu"
              tip="Start a voice or video call, mute your mic, deafen speakers, toggle camera, hear yourself, or start screen sharing."
            />
            <Show when={openMenu() === 'media'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="🎤 Voice Call"
                  sub="Join the voice room with microphone only"
                  hint={connectedVoiceRoomId() ? 'Live' : 'Start'}
                  tipTitle="Voice Call"
                  tip="Join this server's voice room with your microphone only. Camera stays off."
                  onSelect={() => closeAndRun(() => void startVoiceOnlyCall())}
                />
                <MenuItem
                  title="📹 Video Call"
                  sub="Join the voice room with microphone + camera"
                  hint="Start"
                  tipTitle="Video Call"
                  tip="Join this server's voice room with your microphone and webcam."
                  onSelect={() => closeAndRun(() => void startVideoCall())}
                />
                <Show when={connectedVoiceRoomId() !== null}>
                  <MenuItem
                    title="☎ Hang Up"
                    sub="Leave the call and stop mic / camera"
                    hint="End"
                    tipTitle="Hang Up"
                    tip="Leave the current voice or video call."
                    onSelect={() => closeAndRun(() => hangUpCall())}
                  />
                </Show>
                <div class="nt98-menu-sep" />
                <MenuItem
                  title={deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
                  sub="Pause or resume outgoing mic audio"
                  hint={deviceState().micMuted ? 'Muted' : 'Live'}
                  tipTitle="Mute Microphone"
                  tip="Quickly mute or unmute your microphone."
                  onSelect={() => closeAndRun(toggleMicMute)}
                />
                <MenuItem
                  title={deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
                  sub="Silence all incoming voice playback"
                  hint={deviceState().speakerDeafened ? 'Deaf' : 'On'}
                  tipTitle="Deafen Speakers"
                  tip="Silence all incoming voice audio without leaving the voice room."
                  onSelect={() => closeAndRun(toggleSpeakerDeafen)}
                />
                <MenuItem
                  title="🔊 Hear Myself (Sidetone)"
                  sub="Listen to your own processed mic"
                  hint={sidetoneEnabled() ? 'ON' : 'OFF'}
                  checked={sidetoneEnabled()}
                  tipTitle="Hear Myself"
                  tip="Hear your own processed microphone locally to check clarity. Keep OFF during normal calls to avoid echo."
                  onSelect={() => closeAndRun(() => setSidetoneEnabled(!sidetoneEnabled()))}
                />
                <MenuItem
                  title={localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
                  sub="Show your webcam in the media stage"
                  hint={localCameraStream() ? 'Live' : 'Off'}
                  tipTitle="Toggle Camera"
                  tip="Start or stop your local webcam video."
                  onSelect={() => closeAndRun(() => void toggleCameraActive())}
                />
                <MenuItem
                  title="🖥 Share Screen (Uncapped FPS)..."
                  sub="Up to 4K 240 FPS hardware-accelerated share"
                  hint={liveScreenStats().active ? 'Live' : 'F10'}
                  tipTitle="Share Screen"
                  tip="Configure and broadcast your screen at native resolution & uncapped FPS."
                  onSelect={() => closeAndRun(() => setScreenShareModalOpen(true))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Audio & Video Hardware Settings..."
                  sub="Pick mic, speakers, webcam & run tests"
                  hint="Devices"
                  tipTitle="Audio & Video Devices"
                  tip="Choose your microphone, speakers, camera, input volume, and test audio."
                  onSelect={() => closeAndRun(() => openSettingsModal('audio-video'))}
                />
              </div>
            </Show>
          </div>

          {/* TOOLS */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="tools"
              label={
                <>
                  <u>T</u>ools
                </>
              }
              tipTitle="Tools & Diagnostics"
              tip="Advanced crypto inspector, MLS epoch rotation, packet tests, and optional solo Demo Bot."
            />
            <Show when={openMenu() === 'tools'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Crypto & Relay Wire Inspector..."
                  sub="Audit MLS keys, RBAC & zero-plaintext relay"
                  hint="F9"
                  tipTitle="Crypto & Relay Wire Inspector"
                  tip="Verify live zero-plaintext relay envelopes, MLS exporter keys, and wire headers."
                  onSelect={() =>
                    closeAndRun(() => {
                      setCryptoModalOpen(true);
                      void refreshRelayInspect();
                    })
                  }
                />
                <MenuItem
                  title="Rotate MLS Epoch"
                  sub="Ratchet channel forward-secrecy keys now"
                  hint="MLS"
                  tipTitle="Rotate MLS Epoch"
                  tip="Advance forward-secrecy channel encryption keys in O(log N) steps."
                  onSelect={() => closeAndRun(() => void rotateCurrentChannelEpoch())}
                />
                <MenuItem
                  title="RBAC Kick Test"
                  sub="Test signed ACL permission rejection"
                  hint="0xF998"
                  tipTitle="RBAC Kick Test"
                  tip="Run a cryptographic permission check proving unauthorized kicks are rejected."
                  onSelect={() => closeAndRun(testUnauthorizedKick)}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="UDP Jitter Test"
                  sub="Simulate 15% out-of-order keystroke packets"
                  hint={udpChaosEnabled() ? '15%' : 'Off'}
                  tipTitle="UDP Jitter Test"
                  tip="Simulate 15% packet reordering on live typing datagrams to verify smooth recovery."
                  onSelect={() => closeAndRun(toggleUdpChaosMode)}
                />
                <MenuItem
                  title="Stale Packet Test"
                  sub="Inject 3 stale UDP packets to verify O(1) drop"
                  hint="Burst"
                  tipTitle="Stale Packet Test"
                  tip="Inject 3 delayed keystroke packets to verify instant O(1) stale drops."
                  onSelect={() => closeAndRun(injectStaleOutOfOrderBurst)}
                />
                <MenuItem
                  title="128GB Sparse P2P Benchmark"
                  sub="Test ephemeral transfer auto-vanish"
                  hint="Bench"
                  tipTitle="128GB Sparse Transfer Bench"
                  tip="Test the zero-cache P2P transfer bar and instant 0ms auto-vanish at 100%."
                  onSelect={() => closeAndRun(() => void startNew100GbSeed())}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Interactive Demo Bot (Solo Test)"
                  sub="Simulate a peer typing & backspacing"
                  hint={userPrefs().demoBotEnabled ? 'ON' : 'OFF'}
                  tipTitle="Interactive Demo Bot"
                  tip="Optional solo typing simulator for testing live keystroke preview without a friend."
                  onSelect={() => closeAndRun(() => toggleInteractiveDemoBot())}
                />
                <MenuItem
                  title="Open 2nd Peer Tab"
                  sub="Test live encrypted chat between two tabs"
                  hint="Tab 2"
                  tipTitle="Open 2nd Local Peer Tab"
                  tip="Launch a second browser tab with another handle to test real multi-window chat."
                  onSelect={() => closeAndRun(() => openSecondPeerTab())}
                />
              </div>
            </Show>
          </div>

          {/* HELP */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="help"
              label={
                <>
                  <u>H</u>elp
                </>
              }
              tipTitle="Help Menu"
              tip="Open the Quick Start Guide, appearance settings, or check for app updates."
            />
            <Show when={openMenu() === 'help'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Quick Start & 1-Click Auto-Setup..."
                  sub="Verify connection, downloads & FAQ"
                  hint="F1"
                  tipTitle="Quick Start & Auto-Setup"
                  tip="Run 1-click system verification, copy download links, or read how AGORA98 works."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('setup'))}
                />
                <MenuItem
                  title="Appearance & Theme..."
                  sub="Theme presets, accent level, UI scale & workspace layout"
                  hint="Theme"
                  tipTitle="Appearance & Fonts"
                  tip="Switch between Balanced, Monochrome, Amber, or Cyan themes and adjust global UI scale."
                  onSelect={() => closeAndRun(() => openSettingsModal('appearance'))}
                />
                <MenuItem
                  title="Check for Updates..."
                  sub="Verify latest release on GitHub"
                  hint={`v${APP_VERSION}`}
                  tipTitle="Check for Updates"
                  tip="Check GitHub Releases for a newer version of AGORA98 with SHA-256 verification."
                  onSelect={() =>
                    closeAndRun(() => {
                      openSettingsModal('updates');
                      void runAppUpdateCheck();
                    })
                  }
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title={`About AGORA98 v${APP_VERSION}`}
                  sub="Zero-storage E2EE desktop & Android app"
                  hint="Info"
                  tipTitle={`About AGORA98 v${APP_VERSION}`}
                  tip="End-to-end encrypted chat, voice, screen sharing, and P2P files for Windows, macOS, Linux, and Android."
                  onSelect={() => closeAndRun(() => openSettingsModal('updates'))}
                />
              </div>
            </Show>
          </div>
        </div>

        <div class="nt98-menubar-right">
          <Show when={currentScalePct() !== 100}>
            <button
              type="button"
              class="win98-btn"
              style={{ padding: '1px 6px', 'font-size': '0.68rem' }}
              onClick={() => setUiScale(1.0)}
              data-tip-title={`UI Scale: ${currentScalePct()}%`}
              data-tip="Click to reset UI scale to 100% (or use Ctrl/Cmd +/-/0)."
            >
              Scale {currentScalePct()}%
            </button>
          </Show>
          <Show when={userPrefs().demoBotEnabled}>
            <span
              class="nt98-badge nt98-badge-amber"
              data-tip-title="Demo Bot Active"
              data-tip="Simulated peer typing is enabled for solo testing. Turn it off anytime in Tools -> Interactive Demo Bot."
            >
              Demo Bot: ON
            </span>
          </Show>
          <Show when={traySuspended()}>
            <span
              class="nt98-badge nt98-badge-amber"
              data-tip-title="Gaming Tray Mode Active"
              data-tip="UI rendering is paused to save GPU resources while gaming."
            >
              Tray Mode: 0% GPU
            </span>
          </Show>
        </div>
      </nav>
    </div>
  );
};
