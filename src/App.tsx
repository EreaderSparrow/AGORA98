import { type Component, Show, onCleanup, onMount } from 'solid-js';
import { ConsoleViewport, MemberListDrawer } from './components/ConsoleViewport';
import { CryptoInspectorModal } from './components/CryptoInspectorModal';
import { GettingStartedModal } from './components/GettingStartedModal';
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
  initConsoleRuntime,
  memberListOpen,
  traySuspended,
  userPrefs,
} from './state/consoleStore';

export const App: Component = () => {
  onMount(() => {
    const dispose = initConsoleRuntime();
    onCleanup(dispose);
  });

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

      <div class={`nt98-workspace ${memberListOpen() ? 'has-members' : ''}`}>
        <ServerSidebar />
        <ConsoleViewport />
        <Show when={memberListOpen()}>
          <MemberListDrawer />
        </Show>
      </div>

      <StatusBar />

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
