import { type Component, Show, createSignal, onCleanup, onMount } from 'solid-js';
import {
  activeServer,
  connectedVoiceRoomId,
  deviceState,
  injectStaleOutOfOrderBurst,
  liveScreenStats,
  localCameraStream,
  memberListOpen,
  openGettingStartedModal,
  openSecondPeerTab,
  openSettingsModal,
  refreshRelayInspect,
  rotateCurrentChannelEpoch,
  runAppUpdateCheck,
  seedRealLocalFile,
  setCryptoModalOpen,
  setMemberListOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  startNew100GbSeed,
  testUnauthorizedKick,
  toggleCameraActive,
  toggleInteractiveDemoBot,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleTraySuspension,
  toggleUdpChaosMode,
  toggleVoiceRoom,
  traySuspended,
  udpChaosEnabled,
  userPrefs,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

type MenuKey = 'file' | 'servers' | 'media' | 'tools' | 'help' | null;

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

  const joinOrLeaveFirstVoice = () => {
    const current = connectedVoiceRoomId();
    if (current) {
      void toggleVoiceRoom(current);
      return;
    }
    const firstRoom = activeServer().voiceRooms[0];
    if (firstRoom) void toggleVoiceRoom(firstRoom.id);
  };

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
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'file' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('file')}
              onMouseEnter={() => hoverMenu('file')}
              data-tip-title="File Menu"
              data-tip="Send files, edit your profile, open Settings, or switch to low-power Gaming Tray mode."
            >
              <u>F</u>ile
            </button>
            <Show when={openMenu() === 'file'}>
              <div class="nt98-menu-dropdown" role="menu">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(openRealFilePicker)}
                  data-tip-title="Send Encrypted File"
                  data-tip="Pick a file on your computer to stream directly to peers with zero cloud storage."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Send Encrypted File...</span>
                    <span class="nt98-menu-option-sub">Direct zero-cache peer-to-peer transfer</span>
                  </span>
                  <span class="nt98-menu-option-key">Ctrl+O</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSettingsModal('profile'))}
                  data-tip-title="Edit Profile & Identity"
                  data-tip="Change your display name, @handle, status, avatar color, or back up your keys."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Edit Profile &amp; Identity...</span>
                    <span class="nt98-menu-option-sub">Display name, @handle, and key backup</span>
                  </span>
                  <span class="nt98-menu-option-key">Profile</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSettingsModal('audio-video'))}
                  data-tip-title="Settings"
                  data-tip="Configure microphone, speakers, camera, theme, fonts, network, and updates."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Settings...</span>
                    <span class="nt98-menu-option-sub">Audio, video, appearance, network &amp; updates</span>
                  </span>
                  <span class="nt98-menu-option-key">Ctrl+,</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void toggleTraySuspension())}
                  data-tip-title="Gaming Tray Mode"
                  data-tip="Pauses UI rendering for 0.0% GPU usage while keeping voice and chat connected."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">
                      {traySuspended() ? 'Resume Window from Tray' : 'Gaming Tray Mode (0% GPU)'}
                    </span>
                    <span class="nt98-menu-option-sub">Freeze UI animations while gaming</span>
                  </span>
                  <span class="nt98-menu-option-key">{traySuspended() ? 'ON' : 'OFF'}</span>
                </button>
              </div>
            </Show>
          </div>

          {/* SERVERS */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'servers' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('servers')}
              onMouseEnter={() => hoverMenu('servers')}
              data-tip-title="Servers Menu"
              data-tip="Create a new encrypted server, join a friend's invite link, or configure your relay."
            >
              <u>S</u>ervers
            </button>
            <Show when={openMenu() === 'servers'}>
              <div class="nt98-menu-dropdown" role="menu">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openGettingStartedModal('create'))}
                  data-tip-title="Create New Server"
                  data-tip="Launch a new private server in 1 click with #general, Voice Lounge, and an invite code."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Create New Server...</span>
                    <span class="nt98-menu-option-sub">1-click private server + shareable invite</span>
                  </span>
                  <span class="nt98-menu-option-key">+ New</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openGettingStartedModal('join'))}
                  data-tip-title="Join a Friend's Server"
                  data-tip="Paste an agora98:// invite code from a friend to join their encrypted room."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Join a Friend&apos;s Server...</span>
                    <span class="nt98-menu-option-sub">Paste an agora98:// invite link</span>
                  </span>
                  <span class="nt98-menu-option-key">Join</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => setRelayModalOpen(true))}
                  data-tip-title="Invite Friends & Relay Settings"
                  data-tip="Copy the invite link for this server or switch between Cloud and Self-Hosted relays."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Invite Friends &amp; Relay...</span>
                    <span class="nt98-menu-option-sub">Copy invite link or change relay server</span>
                  </span>
                  <span class="nt98-menu-option-key">F8</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => setMemberListOpen((v) => !v))}
                  data-tip-title="Toggle Member List"
                  data-tip="Show or hide the list of online members on the right side of the chat window."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Show Member List</span>
                    <span class="nt98-menu-option-sub">Toggle right-hand participants panel</span>
                  </span>
                  <span class="nt98-menu-option-key">{memberListOpen() ? 'Shown' : 'Hidden'}</span>
                </button>
              </div>
            </Show>
          </div>

          {/* VOICE & VIDEO */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'media' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('media')}
              onMouseEnter={() => hoverMenu('media')}
              data-tip-title="Voice & Video Menu"
              data-tip="Join voice, mute your mic, deafen speakers, toggle camera, or start screen sharing."
            >
              <u>V</u>oice &amp; Video
            </button>
            <Show when={openMenu() === 'media'}>
              <div class="nt98-menu-dropdown" role="menu">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(joinOrLeaveFirstVoice)}
                  data-tip-title="Join or Leave Voice"
                  data-tip="Connect to encrypted 48 kHz voice chat in the active server's voice room."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">
                      {connectedVoiceRoomId() ? 'Leave Voice Lounge' : 'Join Voice Lounge'}
                    </span>
                    <span class="nt98-menu-option-sub">48 kHz noise-gated encrypted voice chat</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {connectedVoiceRoomId() ? 'Live' : 'Off'}
                  </span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(toggleMicMute)}
                  data-tip-title="Mute Microphone"
                  data-tip="Quickly mute or unmute your microphone."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">
                      {deviceState().micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
                    </span>
                    <span class="nt98-menu-option-sub">Pause or resume outgoing mic audio</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {deviceState().micMuted ? 'Muted' : 'Live'}
                  </span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(toggleSpeakerDeafen)}
                  data-tip-title="Deafen Speakers"
                  data-tip="Silence all incoming voice audio without leaving the voice room."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">
                      {deviceState().speakerDeafened ? 'Undeafen Audio' : 'Deafen Audio'}
                    </span>
                    <span class="nt98-menu-option-sub">Silence all incoming voice playback</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {deviceState().speakerDeafened ? 'Deaf' : 'On'}
                  </span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void toggleCameraActive())}
                  data-tip-title="Toggle Camera"
                  data-tip="Start or stop your local webcam video preview."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">
                      {localCameraStream() ? 'Turn Off Camera' : 'Turn On Camera'}
                    </span>
                    <span class="nt98-menu-option-sub">Preview webcam in the media deck</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {localCameraStream() ? 'Live' : 'Off'}
                  </span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => setScreenShareModalOpen(true))}
                  data-tip-title="Share Screen"
                  data-tip="Configure and broadcast your screen at native resolution & uncapped FPS."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Share Screen (Uncapped FPS)...</span>
                    <span class="nt98-menu-option-sub">Up to 4K 240 FPS hardware-accelerated share</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {liveScreenStats().active ? 'Live' : 'F10'}
                  </span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSettingsModal('audio-video'))}
                  data-tip-title="Audio & Video Devices"
                  data-tip="Choose your microphone, speakers, camera, input volume, and test audio."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Audio &amp; Video Hardware Settings...</span>
                    <span class="nt98-menu-option-sub">Pick mic, speakers, webcam &amp; run tests</span>
                  </span>
                  <span class="nt98-menu-option-key">Devices</span>
                </button>
              </div>
            </Show>
          </div>

          {/* TOOLS (All Developer & Protocol Diagnostics tucked cleanly here!) */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'tools' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('tools')}
              onMouseEnter={() => hoverMenu('tools')}
              data-tip-title="Tools & Diagnostics"
              data-tip="Advanced crypto inspector, MLS epoch rotation, packet tests, and optional solo Demo Bot."
            >
              <u>T</u>ools
            </button>
            <Show when={openMenu() === 'tools'}>
              <div class="nt98-menu-dropdown" role="menu">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => {
                      setCryptoModalOpen(true);
                      void refreshRelayInspect();
                    })
                  }
                  data-tip-title="Crypto & Relay Wire Inspector"
                  data-tip="Verify live zero-plaintext relay envelopes, MLS exporter keys, and wire headers."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Crypto &amp; Relay Wire Inspector...</span>
                    <span class="nt98-menu-option-sub">Audit MLS keys, RBAC &amp; zero-plaintext relay</span>
                  </span>
                  <span class="nt98-menu-option-key">F9</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void rotateCurrentChannelEpoch())}
                  data-tip-title="Rotate MLS Epoch"
                  data-tip="Advance forward-secrecy channel encryption keys in O(log N) steps."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Rotate MLS Epoch</span>
                    <span class="nt98-menu-option-sub">Ratchet channel forward-secrecy keys now</span>
                  </span>
                  <span class="nt98-menu-option-key">MLS</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(testUnauthorizedKick)}
                  data-tip-title="RBAC Kick Test"
                  data-tip="Run a cryptographic permission check proving unauthorized kicks are rejected."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">RBAC Kick Test</span>
                    <span class="nt98-menu-option-sub">Test signed ACL permission rejection</span>
                  </span>
                  <span class="nt98-menu-option-key">0xF998</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(toggleUdpChaosMode)}
                  data-tip-title="UDP Jitter Test"
                  data-tip="Simulate 15% packet reordering on live typing datagrams to verify smooth recovery."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">UDP Jitter Test</span>
                    <span class="nt98-menu-option-sub">Simulate 15% out-of-order keystroke packets</span>
                  </span>
                  <span class="nt98-menu-option-key">{udpChaosEnabled() ? '15%' : 'Off'}</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(injectStaleOutOfOrderBurst)}
                  data-tip-title="Stale Packet Test"
                  data-tip="Inject 3 delayed keystroke packets to verify instant O(1) stale drops."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Stale Packet Test</span>
                    <span class="nt98-menu-option-sub">Inject 3 stale UDP packets to verify O(1) drop</span>
                  </span>
                  <span class="nt98-menu-option-key">Burst</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void startNew100GbSeed())}
                  data-tip-title="128GB Sparse Transfer Bench"
                  data-tip="Test the zero-cache P2P transfer bar and instant 0ms auto-vanish at 100%."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">128GB Sparse P2P Benchmark</span>
                    <span class="nt98-menu-option-sub">Test ephemeral transfer auto-vanish</span>
                  </span>
                  <span class="nt98-menu-option-key">Bench</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => toggleInteractiveDemoBot())}
                  data-tip-title="Interactive Demo Bot"
                  data-tip="Optional solo typing simulator for testing live keystroke preview without a friend."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Interactive Demo Bot (Solo Test)</span>
                    <span class="nt98-menu-option-sub">Simulate a peer typing &amp; backspacing</span>
                  </span>
                  <span class="nt98-menu-option-key">
                    {userPrefs().demoBotEnabled ? 'ON' : 'OFF'}
                  </span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSecondPeerTab())}
                  data-tip-title="Open 2nd Local Peer Tab"
                  data-tip="Launch a second browser tab with another handle to test real multi-window chat."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Open 2nd Peer Tab</span>
                    <span class="nt98-menu-option-sub">Test live encrypted chat between two tabs</span>
                  </span>
                  <span class="nt98-menu-option-key">Tab 2</span>
                </button>
              </div>
            </Show>
          </div>

          {/* HELP */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'help' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('help')}
              onMouseEnter={() => hoverMenu('help')}
              data-tip-title="Help Menu"
              data-tip="Open the Quick Start Guide, appearance settings, or check for app updates."
            >
              <u>H</u>elp
            </button>
            <Show when={openMenu() === 'help'}>
              <div class="nt98-menu-dropdown" role="menu">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openGettingStartedModal('setup'))}
                  data-tip-title="Quick Start & Auto-Setup"
                  data-tip="Run 1-click system verification, copy download links, or read how AGORA98 works."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Quick Start &amp; 1-Click Auto-Setup...</span>
                    <span class="nt98-menu-option-sub">Verify connection, downloads &amp; FAQ</span>
                  </span>
                  <span class="nt98-menu-option-key">F1</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSettingsModal('appearance'))}
                  data-tip-title="Appearance & Fonts"
                  data-tip="Switch between Balanced, Monochrome, Amber, or Cyan themes and adjust text sizes."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Appearance &amp; Theme...</span>
                    <span class="nt98-menu-option-sub">Theme presets, accent level &amp; font size</span>
                  </span>
                  <span class="nt98-menu-option-key">Theme</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => {
                      openSettingsModal('updates');
                      void runAppUpdateCheck();
                    })
                  }
                  data-tip-title="Check for Updates"
                  data-tip="Check GitHub Releases for a newer version of AGORA98 with SHA-256 verification."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">Check for Updates...</span>
                    <span class="nt98-menu-option-sub">Verify latest release on GitHub</span>
                  </span>
                  <span class="nt98-menu-option-key">v{APP_VERSION}</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSettingsModal('updates'))}
                  data-tip-title={`About AGORA98 v${APP_VERSION}`}
                  data-tip="End-to-end encrypted chat, voice, screen sharing, and P2P files for Windows, macOS, Linux, and Android."
                >
                  <span class="nt98-menu-option-text">
                    <span class="nt98-menu-option-title">About AGORA98 v{APP_VERSION}</span>
                    <span class="nt98-menu-option-sub">Zero-storage E2EE desktop &amp; Android app</span>
                  </span>
                  <span class="nt98-menu-option-key">Info</span>
                </button>
              </div>
            </Show>
          </div>
        </div>

        <div class="nt98-menubar-right">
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
