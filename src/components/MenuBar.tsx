import { type Component, Show, createSignal } from 'solid-js';
import {
  RELAY_PRESET_URLS,
  activeServer,
  connectToRelayEndpoint,
  connectedVoiceRoomId,
  crispPixelMode,
  generateNew256BitRoom,
  injectStaleOutOfOrderBurst,
  liveScreenStats,
  liveVoiceStats,
  mediaTelemetry,
  openSecondPeerTab,
  refreshRelayInspect,
  relayStatus,
  rotateCurrentChannelEpoch,
  seedRealLocalFile,
  setCryptoModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  startNew100GbSeed,
  testUnauthorizedKick,
  toggleCrispPixelMode,
  toggleTraySuspension,
  toggleUdpChaosMode,
  toggleVoiceRoom,
  traySuspended,
  triggerPeerTypoBackspaceDemo,
  udpChaosEnabled,
  webrtcStats,
} from '../state/consoleStore';

type MenuKey = 'file' | 'network' | 'server' | 'crypto' | 'media' | 'transfer' | 'view' | null;

export const MenuBar: Component = () => {
  const [openMenu, setOpenMenu] = createSignal<MenuKey>(null);
  let menuFileInputRef: HTMLInputElement | undefined;

  const toggleMenu = (key: Exclude<MenuKey, null>) => {
    setOpenMenu((prev) => (prev === key ? null : key));
  };

  const closeAndRun = (fn: () => void) => {
    setOpenMenu(null);
    fn();
  };

  const openRealFilePicker = () => {
    menuFileInputRef?.click();
  };

  const joinFirstVoice = () => {
    const firstRoom = activeServer().voiceRooms[0];
    if (firstRoom) void toggleVoiceRoom(firstRoom.id);
  };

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

      <nav class="nt98-menubar" aria-label="NT98 Main Menu">
        <div class="nt98-menu-items">
          {/* File Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'file' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('file')}
            >
              <u>F</u>ile
            </button>
            <Show when={openMenu() === 'file'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(openRealFilePicker)}
                >
                  <span>Seed Real Local File (Zero-Cache P2P)...</span>
                  <span>Ctrl+O</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void startNew100GbSeed())}
                >
                  <span>Seed 128GB Sparse Bench...</span>
                  <span>Bench</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => openSecondPeerTab())}
                >
                  <span>Open 2nd Live Peer Tab (?handle=...)</span>
                  <span>Multi-Tab</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void toggleTraySuspension())}
                >
                  <span>Gaming Tray Suspend (0 MB WebView)</span>
                  <span>Ctrl+M</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => setOpenMenu(null)}
                >
                  <span>Target Policy: Win/Mac/Linux/Android</span>
                  <span>NO-iOS</span>
                </button>
              </div>
            </Show>
          </div>

          {/* Network Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'network' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('network')}
            >
              <u>N</u>etwork
            </button>
            <Show when={openMenu() === 'network'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => setRelayModalOpen(true))}
                >
                  <span>Relay &amp; Invites...</span>
                  <span>F8</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => {
                      generateNew256BitRoom();
                      setRelayModalOpen(true);
                    })
                  }
                >
                  <span>Generate New 256-Bit Encrypted Room...</span>
                  <span>256-Bit</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => void connectToRelayEndpoint(RELAY_PRESET_URLS.CLOUD_DEFAULT))
                  }
                >
                  <span>Connect Cloud Default (HTTPS TLS)</span>
                  <span>Edge</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => void connectToRelayEndpoint(RELAY_PRESET_URLS.LOCALHOST))
                  }
                >
                  <span>Connect Localhost Blind Relay (:4198)</span>
                  <span>LAN</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => void connectToRelayEndpoint(RELAY_PRESET_URLS.OFFLINE_SIM))
                  }
                >
                  <span>Switch to Offline Autonomous Simulator</span>
                  <span>SIM</span>
                </button>
              </div>
            </Show>
          </div>

          {/* Crypto Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'crypto' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('crypto')}
            >
              <u>C</u>rypto
            </button>
            <Show when={openMenu() === 'crypto'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void rotateCurrentChannelEpoch())}
                >
                  <span>Commit MLS Epoch Ratchet (RFC 9420)</span>
                  <span>Ctrl+R</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(testUnauthorizedKick)}
                >
                  <span>Test Unauthorized Kick (RBAC ACL)</span>
                  <span>0xF998</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() =>
                    closeAndRun(() => {
                      setCryptoModalOpen(true);
                      void refreshRelayInspect();
                    })
                  }
                >
                  <span>Inspect MLS, RBAC &amp; Blind Relay...</span>
                  <span>F9</span>
                </button>
                <div class="nt98-menu-sep" />
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(injectStaleOutOfOrderBurst)}
                >
                  <span>Inject Out-of-Order Stale UDP Burst</span>
                  <span>Test</span>
                </button>
              </div>
            </Show>
          </div>

          {/* Media Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'media' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('media')}
            >
              <u>M</u>edia
            </button>
            <Show when={openMenu() === 'media'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(joinFirstVoice)}
                >
                  <span>
                    {connectedVoiceRoomId() ? 'Leave 48kHz Voice Room' : 'Join 48kHz WebAudio Voice + SFrame'}
                  </span>
                  <span>48kHz</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => setScreenShareModalOpen(true))}
                >
                  <span>Uncapped Screen Share (getDisplayMedia)...</span>
                  <span>F10</span>
                </button>
              </div>
            </Show>
          </div>

          {/* Transfer Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'transfer' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('transfer')}
            >
              <u>T</u>ransfer
            </button>
            <Show when={openMenu() === 'transfer'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(openRealFilePicker)}
                >
                  <span>Seed Real Local File (Zero-Cache P2P)</span>
                  <span>file.slice</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(() => void startNew100GbSeed())}
                >
                  <span>Seed 128GB Sparse Bench</span>
                  <span>0B Cache</span>
                </button>
              </div>
            </Show>
          </div>

          {/* View Menu */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              class={`nt98-menu-trigger ${openMenu() === 'view' ? 'is-open' : ''}`}
              onClick={() => toggleMenu('view')}
            >
              <u>V</u>iew
            </button>
            <Show when={openMenu() === 'view'}>
              <div class="nt98-menu-dropdown">
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(toggleCrispPixelMode)}
                >
                  <span>Crisp Pixelated Font Mode</span>
                  <span>{crispPixelMode() ? '[ON]' : '[OFF]'}</span>
                </button>
                <button
                  type="button"
                  class="nt98-menu-option"
                  onClick={() => closeAndRun(triggerPeerTypoBackspaceDemo)}
                >
                  <span>Simulate Peer Live Typing + Backspace</span>
                  <span>Demo</span>
                </button>
              </div>
            </Show>
          </div>
        </div>

        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'font-size': '11px' }}>
          <span style={{ color: 'var(--nt98-text-muted)' }}>
            TARGETS: WIN32 | MACOS | LINUX | ANDROID
          </span>
          <span class="nt98-badge nt98-badge-amber">iOS: EXCLUDED</span>
        </div>
      </nav>

      {/* Beveled Win98 Quick Command Strip */}
      <div class="nt98-toolbar">
        <button
          type="button"
          class="win98-btn win98-btn-green"
          onClick={() => void rotateCurrentChannelEpoch()}
          title="Ratchet MLS TreeKEM Epoch in O(log N) (enforces nt98_acl_tree RBAC)"
        >
          [MLS ROTATE EPOCH]
        </button>

        <button
          type="button"
          class={`win98-btn ${liveVoiceStats().active ? 'win98-btn-green is-active' : ''}`}
          onClick={joinFirstVoice}
          title="Join/Leave 48kHz WebAudio Voice DSP + SFrame E2EE"
        >
          {liveVoiceStats().active
            ? `[VOICE: ${liveVoiceStats().source} 48kHz]`
            : '[JOIN 48kHz VOICE]'}
        </button>

        <button
          type="button"
          class={`win98-btn win98-btn-amber ${liveScreenStats().active || mediaTelemetry().active_stream ? 'is-active' : ''}`}
          onClick={() => setScreenShareModalOpen(true)}
          title="Configure & Start Real getDisplayMedia Uncapped Screen Share + SFrame E2EE"
        >
          {liveScreenStats().active
            ? `[LIVE: ${liveScreenStats().width}x${liveScreenStats().height} @ ${liveScreenStats().measuredFps}FPS]`
            : '[UNCAPPED SCREEN SHARE]'}
        </button>

        <button
          type="button"
          class="win98-btn win98-btn-green"
          onClick={openRealFilePicker}
          title="Select a real local file for zero-cache WebCrypto E2EE chunk streaming (or drag-drop onto console)"
        >
          [+ SEED REAL FILE]
        </button>

        <button
          type="button"
          class="win98-btn"
          onClick={() => void startNew100GbSeed()}
          title="Seed a 128GB sparse P2P benchmark transfer (vanishes at 100%)"
        >
          [SEED 128GB BENCH]
        </button>

        <div class="nt98-toolbar-divider" />

        <button
          type="button"
          class="win98-btn"
          onClick={triggerPeerTypoBackspaceDemo}
          title="Trigger simulated peer typing + typo backspacing in 19px Live Preview Deck"
        >
          [DEMO PEER TYPO]
        </button>

        <button
          type="button"
          class={`win98-btn ${udpChaosEnabled() ? 'win98-btn-amber is-active' : ''}`}
          onClick={toggleUdpChaosMode}
          title="Simulate 15% UDP Packet Reordering/Loss on Unreliable Keystroke Channel"
        >
          {udpChaosEnabled() ? '[UDP JITTER: 15%]' : '[UDP JITTER: OFF]'}
        </button>

        <button
          type="button"
          class="win98-btn"
          onClick={() => {
            setCryptoModalOpen(true);
            void refreshRelayInspect();
          }}
          title="Inspect MLS Exporters, RBAC ACL, 26B Wire AAD & Live Blind Relay /v1/blind/inspect"
        >
          [CRYPTO &amp; RELAY INSPECTOR]
        </button>

        <button
          type="button"
          class={`win98-btn ${relayStatus().mode === 'LIVE' ? 'win98-btn-green' : 'win98-btn-amber'}`}
          onClick={() => setRelayModalOpen(true)}
          title="Configure Public/Custom Blind Relay Endpoint, Encrypted WebRTC P2P Mesh & 256-Bit Invites"
        >
          {webrtcStats().connectedPeers > 0
            ? `[NETWORK / INVITE · ${webrtcStats().connectedPeers} P2P]`
            : '[NETWORK / INVITE]'}
        </button>

        <Show when={traySuspended()}>
          <span class="nt98-badge nt98-badge-amber">TRAY SUSPENDED: 0.0% GPU</span>
        </Show>
      </div>
    </div>
  );
};
