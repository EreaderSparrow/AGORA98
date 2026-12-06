import { type Component, onCleanup, onMount } from 'solid-js';
import { ConsoleViewport } from './components/ConsoleViewport';
import { CryptoInspectorModal } from './components/CryptoInspectorModal';
import { MenuBar } from './components/MenuBar';
import { RelaySettingsModal } from './components/RelaySettingsModal';
import { ServerSidebar } from './components/ServerSidebar';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { UncappedScreenShareModal } from './components/UncappedScreenShareModal';
import {
  crispPixelMode,
  initConsoleRuntime,
  traySuspended,
} from './state/consoleStore';

export const App: Component = () => {
  onMount(() => {
    const dispose = initConsoleRuntime();
    onCleanup(dispose);
  });

  return (
    <main
      class={`nt98-shell win98-window-frame ${
        crispPixelMode() ? 'nt98-crisp-pixel' : 'nt98-smoothed-font'
      } ${traySuspended() ? 'nt98-tray-suspended' : ''}`}
    >
      <TitleBar />
      <MenuBar />

      <div class="nt98-workspace">
        <ServerSidebar />
        <ConsoleViewport />
      </div>

      <StatusBar />

      {/* Beveled Win98 Modals */}
      <UncappedScreenShareModal />
      <CryptoInspectorModal />
      <RelaySettingsModal />
    </main>
  );
};
export default App;
