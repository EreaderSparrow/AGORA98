import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { ipcMinimizeWindow, ipcQuitApplication } from '../bridge/tauriIpc';
import {
  activeChannel,
  activeDmId,
  activeNavMode,
  activeServer,
  applyLayoutPreset,
  callActive,
  closeGettingStartedModal,
  closeSettingsModal,
  cryptoModalOpen,
  deleteOrLeaveServer,
  deviceState,
  dmThreadsAll,
  exportIdentityBackupJson,
  gettingStartedModalOpen,
  hangUpCall,
  hasAnyServer,
  hasCompletedProfileSetup,
  layoutConfig,
  moveWorkspaceColumnToSlot,
  normalizeColumnOrder,
  openGettingStartedModal,
  openSettingsModal,
  popOutPanelToOsWindow,
  poppedOutWindows,
  profileSetupModalOpen,
  refreshHardwareDevices,
  refreshRelayInspect,
  relayModalOpen,
  resetWorkspaceLayout,
  rotateCurrentChannelEpoch,
  runAppUpdateCheck,
  saveCustomLayoutPreset,
  screenShareModalOpen,
  seedRealLocalFile,
  setCryptoModalOpen,
  setHoverStatusHint,
  setProfileSetupModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  setSidetoneEnabled,
  setUiScale,
  settingsModalOpen,
  sidetoneEnabled,
  swapPart2VerticalOrder,
  toggleMicMute,
  toggleSpeakerDeafen,
  toggleTraySuspension,
  traySuspended,
  uiScale,
  updateDeviceState,
  updateLayoutConfig,
  userProfile,
} from '../state/consoleStore';
import { APP_VERSION, type MediaStageDockMode, type WorkspaceLayoutPresetId } from '../types/nt98';
import { Nt98Icon } from './Nt98Icons';
import { restoreAllPopoutHudClicks } from './stageLayoutHelper';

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
    sub: 'Sidebar · stage on top · chat · members & files',
    tip: 'Familiar layout: servers sidebar, media stage docked on top, chat in the middle, and Members + P2P File Share on the right.',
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
    sub: 'Sidebar + stage + chat + wide Members & File Share',
    tip: 'Everything visible at once with an expanded right panel for Members and P2P File Share.',
  },
  {
    id: 'compact',
    title: 'Preset: Compact Focus',
    sub: 'Collapsed sidebars · floating mini stage',
    tip: 'Minimal chrome: sidebars collapsed and the media stage floating as a small movable window.',
  },
];

const DOCK_MODES: Array<{ mode: MediaStageDockMode; label: string }> = [
  { mode: 'top', label: 'Section 2: Voice & Video on Top · Chat on Bottom' },
  { mode: 'bottom', label: 'Section 2: Chat on Top · Voice & Video on Bottom' },
];

const UI_SCALE_PRESETS: Array<{ value: number; label: string }> = [
  { value: 0.8, label: 'UI Scale: 80%' },
  { value: 0.9, label: 'UI Scale: 90%' },
  { value: 1.0, label: 'UI Scale: 100% (Default)' },
  { value: 1.15, label: 'UI Scale: 115%' },
  { value: 1.25, label: 'UI Scale: 125%' },
  { value: 1.4, label: 'UI Scale: 140%' },
  { value: 1.5, label: 'UI Scale: 150%' },
];

export const MenuBar: Component = () => {
  const [openMenu, setOpenMenu] = createSignal<MenuKey>(null);
  const [confirmLeaveMenu, setConfirmLeaveMenu] = createSignal(false);
  let menubarRef: HTMLElement | undefined;
  let menuFileInputRef: HTMLInputElement | undefined;

  createEffect(() => {
    openMenu();
    setConfirmLeaveMenu(false);
  });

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

  const downloadIdentityBackup = () => {
    try {
      const json = exportIdentityBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agora98-identity-${userProfile().handle || 'backup'}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setHoverStatusHint('Identity & server backup exported as JSON.');
    } catch {
      openSettingsModal('profile');
    }
  };

  const stepUiScale = (delta: number) => {
    const next = Math.round((uiScale() + delta) * 100) / 100;
    setUiScale(next);
  };

  const currentScalePct = () => Math.round(uiScale() * 100);
  const isMacPlatform =
    typeof navigator !== 'undefined' &&
    /mac|darwin/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
  const modPrefix = isMacPlatform ? '⌘' : 'Ctrl+';

  onMount(() => {
    const onDocumentMouseDown = (e: MouseEvent) => {
      if (openMenu() === null) return;
      const target = e.target as Node | null;
      if (menubarRef && target && !menubarRef.contains(target)) {
        setOpenMenu(null);
      }
    };

    const isEditableElement = (el: EventTarget | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };

    const anyModalOpen = () =>
      settingsModalOpen() ||
      gettingStartedModalOpen() ||
      relayModalOpen() ||
      screenShareModalOpen() ||
      cryptoModalOpen() ||
      profileSetupModalOpen();

    const closeAllModals = () => {
      closeSettingsModal();
      closeGettingStartedModal();
      setRelayModalOpen(false);
      setScreenShareModalOpen(false);
      setCryptoModalOpen(false);
      if (hasCompletedProfileSetup()) {
        setProfileSetupModalOpen(false);
      }
    };

    const MENU_ORDER: Array<Exclude<MenuKey, null>> = [
      'file',
      'view',
      'servers',
      'media',
      'tools',
      'help',
    ];

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openMenu() !== null) {
        const closingKey = openMenu();
        e.preventDefault();
        e.stopPropagation();
        setOpenMenu(null);
        if (closingKey) {
          queueMicrotask(() => {
            menubarRef
              ?.querySelector<HTMLButtonElement>(`[data-menu-key="${closingKey}"]`)
              ?.focus();
          });
        }
        return;
      }

      if (openMenu() !== null && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const curIdx = MENU_ORDER.indexOf(openMenu()!);
          const nextIdx =
            (curIdx + (e.key === 'ArrowRight' ? 1 : -1) + MENU_ORDER.length) % MENU_ORDER.length;
          const nextKey = MENU_ORDER[nextIdx];
          setOpenMenu(nextKey);
          queueMicrotask(() => {
            menubarRef
              ?.querySelector<HTMLButtonElement>(`[data-menu-key="${nextKey}"]`)
              ?.focus();
          });
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const items = Array.from(
            menubarRef?.querySelectorAll<HTMLButtonElement>(
              '.nt98-menu-dropdown [role="menuitem"]',
            ) ?? [],
          );
          if (items.length > 0) {
            e.preventDefault();
            const cur = items.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              cur < 0
                ? e.key === 'ArrowDown'
                  ? 0
                  : items.length - 1
                : (cur + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            items[next]?.focus();
            return;
          }
        }
      }

      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) {
        return;
      }

      const mod = isMacPlatform ? e.metaKey : e.ctrlKey;
      if (mod && !e.altKey && !isEditableElement(e.target)) {
        const lower = e.key.toLowerCase();
        if (lower === 'o') {
          e.preventDefault();
          setOpenMenu(null);
          openRealFilePicker();
          return;
        }
        if (e.key === ',') {
          e.preventDefault();
          setOpenMenu(null);
          closeAllModals();
          openSettingsModal('audio-video');
          return;
        }
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && !isEditableElement(e.target)) {
        if (e.key === 'F1') {
          e.preventDefault();
          setOpenMenu(null);
          closeAllModals();
          openGettingStartedModal('setup');
          return;
        }
        if (e.key === 'F8') {
          e.preventDefault();
          setOpenMenu(null);
          closeAllModals();
          openSettingsModal('network');
          return;
        }
        if (e.key === 'F9') {
          e.preventDefault();
          setOpenMenu(null);
          closeAllModals();
          setCryptoModalOpen(true);
          void refreshRelayInspect();
          return;
        }
        if (e.key === 'F10') {
          e.preventDefault();
          setOpenMenu(null);
          closeAllModals();
          if (callActive()) {
            setScreenShareModalOpen(true);
          } else {
            openSettingsModal('screenshare');
          }
          return;
        }
      }

      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !anyModalOpen() &&
        !isEditableElement(e.target)
      ) {
        const codeMap: Record<string, Exclude<MenuKey, null>> = {
          KeyF: 'file',
          KeyV: 'view',
          KeyS: 'servers',
          KeyO: 'media',
          KeyT: 'tools',
          KeyH: 'help',
        };
        const keyMap: Record<string, Exclude<MenuKey, null>> = {
          f: 'file',
          v: 'view',
          s: 'servers',
          o: 'media',
          t: 'tools',
          h: 'help',
        };
        const targetMenu = codeMap[e.code] ?? keyMap[e.key.toLowerCase()];
        if (targetMenu) {
          e.preventDefault();
          toggleMenu(targetMenu);
        }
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
      data-menu-key={p.k}
      class={`nt98-menu-trigger ${openMenu() === p.k ? 'is-open' : ''}`}
      aria-haspopup="menu"
      aria-expanded={openMenu() === p.k}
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
              tip="Send a file directly peer-to-peer, edit your profile & status, export an identity backup, open Settings, or exit AGORA98."
            />
            <Show when={openMenu() === 'file'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Send Encrypted File..."
                  sub="Direct zero-cache peer-to-peer transfer"
                  hint={`${modPrefix}O`}
                  tipTitle="Send Encrypted File"
                  tip="Pick a file on your computer to stream directly to peers in the active conversation with zero cloud storage."
                  onSelect={() => closeAndRun(openRealFilePicker)}
                />
                <MenuItem
                  title="Edit Profile & Status..."
                  sub="Display name, @handle, presence & avatar"
                  hint="Profile"
                  tipTitle="Edit Profile & Status"
                  tip="Change your display name, @handle, online presence status, bio, or avatar color."
                  onSelect={() => closeAndRun(() => openSettingsModal('profile'))}
                />
                <MenuItem
                  title="Export Identity Backup (.json)..."
                  sub="Save your local profile & server keys"
                  hint="Backup"
                  tipTitle="Export Identity Backup"
                  tip="Download a JSON backup of your local identity, friends list, and server encryption keys."
                  onSelect={() => closeAndRun(downloadIdentityBackup)}
                />
                <MenuItem
                  title="Settings..."
                  sub="Audio, video, screen share, appearance & network"
                  hint={`${modPrefix},`}
                  tipTitle="Settings"
                  tip="Open the full AGORA98 Settings dialog."
                  onSelect={() => closeAndRun(() => openSettingsModal('audio-video'))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title={
                    traySuspended()
                      ? 'Resume Window from Gaming Tray'
                      : 'Minimize to System Tray (0% GPU Mode)'
                  }
                  sub="Pause UI animations while gaming"
                  hint={traySuspended() ? 'ON' : '0% GPU'}
                  tipTitle="Gaming Tray Mode"
                  tip="Pauses UI rendering for 0.0% GPU overhead and minimizes the window while keeping calls and encrypted messages active."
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
              tip="UI Scale zoom (80%–150%), sidebar & right-panel visibility, workspace layout presets, stage docking, and pop-out windows."
            />
            <Show when={openMenu() === 'view'}>
              <div class="nt98-menu-dropdown nt98-menu-dropdown-wide" role="menu">
                <MenuItem
                  title="Zoom In"
                  sub={`Increase global UI scale (currently ${currentScalePct()}%)`}
                  hint={`${modPrefix}+`}
                  tipTitle="Zoom In"
                  tip="Scale the entire AGORA98 interface up by 10% (up to 150%)."
                  onSelect={() => closeAndRun(() => stepUiScale(0.1))}
                />
                <MenuItem
                  title="Zoom Out"
                  sub={`Decrease global UI scale (currently ${currentScalePct()}%)`}
                  hint={`${modPrefix}-`}
                  tipTitle="Zoom Out"
                  tip="Scale the entire AGORA98 interface down by 10% (down to 80%)."
                  onSelect={() => closeAndRun(() => stepUiScale(-0.1))}
                />
                <MenuItem
                  title="Reset Zoom"
                  sub="Restore global UI scale to 100%"
                  hint={`${modPrefix}0`}
                  tipTitle="Reset Zoom"
                  tip="Reset global UI scale to 100% default."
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
                <MenuItem
                  title="Themes, Fonts & Appearance..."
                  sub="Color themes, accent intensity, font size & UI scale"
                  hint="Theme"
                  tipTitle="Appearance & Accessibility"
                  tip="Switch between Balanced, Monochrome, Amber, or Cyan themes and adjust chat/preview font sizes."
                  onSelect={() => closeAndRun(() => openSettingsModal('appearance'))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Left Sidebar (Channels & Rooms)"
                  hint={layoutConfig().leftSidebarCollapsed ? 'Collapsed' : 'Shown'}
                  checked={!layoutConfig().leftSidebarCollapsed}
                  tipTitle="Toggle Left Sidebar"
                  tip="Show or collapse the left channels and voice rooms sidebar."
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
                  title="Right Panel (Members & File Share)"
                  hint={layoutConfig().rightPanelOpen ? 'Shown' : 'Collapsed'}
                  checked={layoutConfig().rightPanelOpen}
                  tipTitle="Toggle Right Panel"
                  tip="Show or collapse the permanent right-side Members & P2P File Share panel."
                  onSelect={() =>
                    closeAndRun(() =>
                      updateLayoutConfig({
                        rightPanelOpen: !layoutConfig().rightPanelOpen,
                        preset: 'custom',
                      }),
                    )
                  }
                />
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
                <MenuItem
                  title="Save Custom Layout"
                  sub="Remember current panel widths & stage dock"
                  hint="Save"
                  checked={layoutConfig().preset === 'custom'}
                  tipTitle="Save Custom Layout"
                  tip="Save your current panel widths and stage dock position."
                  onSelect={() => closeAndRun(saveCustomLayoutPreset)}
                />
                <MenuItem
                  title="Reset Panel Positions"
                  sub="Restore default Classic Discord layout"
                  hint="Reset"
                  tipTitle="Reset Panel Positions"
                  tip="Restore every panel, splitter, and stage dock to its default position."
                  onSelect={() => closeAndRun(resetWorkspaceLayout)}
                />
                <div class="nt98-menu-sep" />
                {DOCK_MODES.map((d) => (
                  <MenuItem
                    title={d.label}
                    hint={layoutConfig().mediaStageDock === d.mode ? 'Active' : ''}
                    checked={layoutConfig().mediaStageDock === d.mode}
                    tipTitle={d.label}
                    tip="Swap Section 2A and 2B vertically (Voice/Video vs Chat)."
                    onSelect={() =>
                      closeAndRun(() =>
                        updateLayoutConfig({ mediaStageDock: d.mode, preset: 'custom' }),
                      )
                    }
                  />
                ))}
                <MenuItem
                  title="Swap Section 2A / 2B (Up ↔ Down)"
                  sub="Flip Chat and Voice/Video vertically"
                  hint="⇅"
                  tipTitle="Swap Section 2A / 2B"
                  tip="Swap the vertical position of Chat and Voice/Video in Section 2."
                  onSelect={() => closeAndRun(() => swapPart2VerticalOrder())}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Move Part 1 (Channels & Controls) → Left / Middle / Right"
                  sub={`Currently in ${['Left', 'Middle', 'Right'][normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part1')]} slot`}
                  hint="Cycle"
                  tipTitle="Cycle Part 1 Column"
                  tip="Move Part 1 (Channels, Voice Rooms & Hardware Dock) to the next column slot."
                  onSelect={() =>
                    closeAndRun(() => {
                      const cur = normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part1');
                      moveWorkspaceColumnToSlot('part1', ((cur + 1) % 3) as 0 | 1 | 2);
                    })
                  }
                />
                <MenuItem
                  title="Move Part 2 (Chat & Voice/Video) → Left / Middle / Right"
                  sub={`Currently in ${['Left', 'Middle', 'Right'][normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part2')]} slot`}
                  hint="Cycle"
                  tipTitle="Cycle Part 2 Column"
                  tip="Move Part 2 (Chat & Voice/Video Console) to the next column slot."
                  onSelect={() =>
                    closeAndRun(() => {
                      const cur = normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part2');
                      moveWorkspaceColumnToSlot('part2', ((cur + 1) % 3) as 0 | 1 | 2);
                    })
                  }
                />
                <MenuItem
                  title="Move Part 3 (Members / Files) → Left / Middle / Right"
                  sub={`Currently in ${['Left', 'Middle', 'Right'][normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part3')]} slot`}
                  hint="Cycle"
                  tipTitle="Cycle Part 3 Column"
                  tip="Move Part 3 (Members / Files) to the next column slot."
                  onSelect={() =>
                    closeAndRun(() => {
                      const cur = normalizeColumnOrder(layoutConfig().columnOrder).indexOf('part3');
                      moveWorkspaceColumnToSlot('part3', ((cur + 1) % 3) as 0 | 1 | 2);
                    })
                  }
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title={
                    <>
                      <Nt98Icon name="popout" /> Pop Out Part 1 (Channels &amp; Controls)
                    </>
                  }
                  sub="Freely movable OS window with Pin On Top & Ghost Bar"
                  hint="Pop Out"
                  tipTitle="Pop Out Part 1"
                  tip="Detach Channels, Voice Rooms, and Hardware Controls into an OS window."
                  onSelect={() =>
                    closeAndRun(() =>
                      void popOutPanelToOsWindow(
                        'part1',
                        'main',
                        activeNavMode() === 'home'
                          ? 'AGORA98 Home & Controls'
                          : `AGORA98 ${activeServer().name || 'Channels & Controls'}`,
                      ),
                    )
                  }
                />
                <MenuItem
                  title={
                    <>
                      <Nt98Icon name="popout" /> Pop Out Part 2 Together (Chat + Voice/Video)
                    </>
                  }
                  sub="Combined Chat + Stage OS window with vertical swap"
                  hint="Pop Out"
                  tipTitle="Pop Out Part 2 (All)"
                  tip="Detach both Chat and Voice/Video together in one OS window."
                  onSelect={() =>
                    closeAndRun(() => {
                      if (activeNavMode() === 'home') {
                        const dmId = activeDmId();
                        const dm = dmId ? dmThreadsAll().find((t) => t.id === dmId) : undefined;
                        if (!dm) {
                          setHoverStatusHint('Open a DM or switch to a server before popping out chat.');
                          return;
                        }
                        void popOutPanelToOsWindow(
                          'part2',
                          dm.id,
                          `AGORA98 @${dm.peerHandle} + Voice/Video`,
                        );
                        return;
                      }
                      const ch = activeChannel();
                      const label = ch.id.startsWith('dm:') ? ch.name : `#${ch.name || 'chat'}`;
                      void popOutPanelToOsWindow(
                        'part2',
                        ch.id || 'general',
                        `AGORA98 ${label} + Voice/Video`,
                      );
                    })
                  }
                />
                <MenuItem
                  title={
                    <>
                      <Nt98Icon name="popout" /> Pop Out Active Chat Only (Part 2B)
                    </>
                  }
                  sub="Separate always-on-top OS window with Ghost Bar"
                  hint="Pop Out"
                  tipTitle="Pop Out Chat"
                  tip="Detach just the active channel or private DM chat into its own OS window."
                  onSelect={() =>
                    closeAndRun(() => {
                      if (activeNavMode() === 'home') {
                        const dmId = activeDmId();
                        const dm = dmId ? dmThreadsAll().find((t) => t.id === dmId) : undefined;
                        if (!dm) {
                          setHoverStatusHint('Open a DM or switch to a server before popping out chat.');
                          return;
                        }
                        void popOutPanelToOsWindow('chat', dm.id, `AGORA98 @${dm.peerHandle}`);
                        return;
                      }
                      const ch = activeChannel();
                      const label = ch.id.startsWith('dm:') ? ch.name : `#${ch.name || 'chat'}`;
                      void popOutPanelToOsWindow('chat', ch.id || 'general', `AGORA98 ${label}`);
                    })
                  }
                />
                <MenuItem
                  title={
                    <>
                      <Nt98Icon name="popout" /> Pop Out Voice &amp; Video Stage Only (Part 2A)
                    </>
                  }
                  sub="Pin active call video over games"
                  hint="Pop Out"
                  tipTitle="Pop Out Media Stage"
                  tip="Detach just the Voice & Video Stage into its own OS window."
                  onSelect={() =>
                    closeAndRun(() =>
                      void popOutPanelToOsWindow('stage', 'main', 'AGORA98 Voice & Video Stage'),
                    )
                  }
                />
                <MenuItem
                  title={
                    <>
                      <Nt98Icon name="popout" /> Pop Out Part 3 (Members &amp; Files)
                    </>
                  }
                  sub="Separate Members / P2P File Share OS window"
                  hint="Pop Out"
                  tipTitle="Pop Out Part 3"
                  tip="Detach Members & P2P File Share into its own OS window."
                  onSelect={() =>
                    closeAndRun(() => {
                      if (activeNavMode() === 'home') {
                        const dmId = activeDmId();
                        const dm = dmId ? dmThreadsAll().find((t) => t.id === dmId) : undefined;
                        if (!dm) {
                          setHoverStatusHint('Open a DM or switch to a server before popping out Members & Files.');
                          return;
                        }
                        void popOutPanelToOsWindow(
                          'part3',
                          dm.id,
                          `AGORA98 @${dm.peerHandle} Files`,
                        );
                        return;
                      }
                      void popOutPanelToOsWindow(
                        'part3',
                        activeChannel()?.id || 'files',
                        'AGORA98 Members & P2P Files',
                      );
                    })
                  }
                />
                <Show when={poppedOutWindows().length > 0}>
                  <MenuItem
                    title={
                      <>
                        <Nt98Icon name="ghost" /> Restore Popout HUD Clicks
                      </>
                    }
                    sub="Re-enable mouse clicks on Ghost Click-Through windows"
                    hint={`${modPrefix}Shift+G`}
                    tipTitle="Restore Popout HUD Clicks"
                    tip="Turn off Ghost Click-Through across popped-out OS windows so their top bars can be clicked again."
                    onSelect={() =>
                      closeAndRun(
                        () =>
                          void restoreAllPopoutHudClicks(
                            poppedOutWindows().map((w) => w.windowLabel),
                          ),
                      )
                    }
                  />
                </Show>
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
              tip="Create a new server, join an invite link, or leave the current server."
            />
            <Show when={openMenu() === 'servers'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Create New Server..."
                  sub="1-click private server + encrypted invite link"
                  hint="+ New"
                  tipTitle="Create New Server"
                  tip="Create a new private encrypted server with #general, Voice Lounge, and a shareable invite link."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('create'))}
                />
                <MenuItem
                  title="Join Server via Invite Link..."
                  sub="Paste an agora98:// server invite"
                  hint="Join"
                  tipTitle="Join a Server"
                  tip="Paste an agora98:// invite link from a friend to join their encrypted server."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('join'))}
                />
                <Show when={hasAnyServer() && activeNavMode() === 'server'}>
                  <div class="nt98-menu-sep" />
                  <MenuItem
                    title={
                      confirmLeaveMenu()
                        ? `Confirm Leave "${activeServer().name}"?`
                        : `Leave "${activeServer().name}"`
                    }
                    sub={
                      confirmLeaveMenu()
                        ? 'Click again to erase local server keys & history'
                        : 'Remove this server from your local sidebar'
                    }
                    hint={confirmLeaveMenu() ? 'Confirm' : 'Leave'}
                    tipTitle={confirmLeaveMenu() ? 'Confirm Leave Server' : 'Leave Current Server'}
                    tip={
                      confirmLeaveMenu()
                        ? 'Click again to permanently remove this server from this device.'
                        : 'Leave the currently selected server on this device.'
                    }
                    onSelect={() => {
                      if (!confirmLeaveMenu()) {
                        setConfirmLeaveMenu(true);
                        return;
                      }
                      const srv = activeServer();
                      closeAndRun(() => {
                        setConfirmLeaveMenu(false);
                        if (srv.id) deleteOrLeaveServer(srv.id);
                      });
                    }}
                  />
                </Show>
              </div>
            </Show>
          </div>

          {/* VOICE & VIDEO */}
          <div style={{ position: 'relative' }}>
            <Trigger
              k="media"
              label={
                <>
                  V<u>o</u>ice &amp; Video
                </>
              }
              tipTitle="Voice & Video Menu"
              tip="Configure audio & video hardware devices, screen-share capture defaults, microphone/speaker state, and voice DSP filters."
            />
            <Show when={openMenu() === 'media'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Audio & Video Hardware Settings..."
                  sub="Select microphone, speakers, camera & run tests"
                  hint="Devices"
                  tipTitle="Audio & Video Settings"
                  tip="Choose your input/output devices, adjust mic & speaker gain, and test your hardware."
                  onSelect={() => closeAndRun(() => openSettingsModal('audio-video'))}
                />
                <MenuItem
                  title="Screen Share Quality & Capture Defaults..."
                  sub="Default resolution, FPS cap, codec & system audio"
                  hint="F10"
                  tipTitle="Screen Share Defaults"
                  tip="Configure default resolution (1080p/1440p/4K), frame rate (60–240 FPS), video codec, and OS audio loopback."
                  onSelect={() => closeAndRun(() => openSettingsModal('screenshare'))}
                />
                <MenuItem
                  title="Rescan Audio & Video Devices"
                  sub="Detect newly plugged headsets, mics & webcams"
                  hint="Refresh"
                  tipTitle="Rescan Hardware Devices"
                  tip="Refresh the list of connected microphones, speakers, and cameras."
                  onSelect={() => closeAndRun(() => void refreshHardwareDevices(true))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Mute Microphone"
                  sub="Silence outgoing microphone audio"
                  hint={deviceState().micMuted ? 'Muted' : 'Live'}
                  checked={deviceState().micMuted}
                  tipTitle="Mute Microphone"
                  tip="Toggle microphone mute on or off."
                  onSelect={() => closeAndRun(toggleMicMute)}
                />
                <MenuItem
                  title="Deafen Speaker Output"
                  sub="Silence all incoming call audio"
                  hint={deviceState().speakerDeafened ? 'Deaf' : 'On'}
                  checked={deviceState().speakerDeafened}
                  tipTitle="Deafen Speaker Output"
                  tip="Toggle incoming call audio playback on or off."
                  onSelect={() => closeAndRun(toggleSpeakerDeafen)}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="AI Noise Suppression (RNNoise)"
                  sub="Filter keyboard clicks & background noise"
                  hint={deviceState().rnnoiseEnabled ? 'ON' : 'OFF'}
                  checked={deviceState().rnnoiseEnabled}
                  tipTitle="RNNoise Suppression"
                  tip="Enable or disable neural background noise suppression on your microphone."
                  onSelect={() =>
                    closeAndRun(() =>
                      updateDeviceState({ rnnoiseEnabled: !deviceState().rnnoiseEnabled }),
                    )
                  }
                />
                <MenuItem
                  title="Echo Cancellation (AEC3)"
                  sub="Prevent speaker audio from feeding back into mic"
                  hint={deviceState().aecEnabled ? 'ON' : 'OFF'}
                  checked={deviceState().aecEnabled}
                  tipTitle="Acoustic Echo Cancellation"
                  tip="Enable or disable acoustic echo cancellation."
                  onSelect={() =>
                    closeAndRun(() => updateDeviceState({ aecEnabled: !deviceState().aecEnabled }))
                  }
                />
                <MenuItem
                  title="Automatic Gain Control (AGC)"
                  sub="Normalize quiet and loud voice volume"
                  hint={deviceState().agcEnabled ? 'ON' : 'OFF'}
                  checked={deviceState().agcEnabled}
                  tipTitle="Automatic Gain Control"
                  tip="Enable or disable automatic microphone volume leveling."
                  onSelect={() =>
                    closeAndRun(() => updateDeviceState({ agcEnabled: !deviceState().agcEnabled }))
                  }
                />
                <MenuItem
                  title="Mic Monitor / Sidetone (Local Test)"
                  sub="Hear your own processed mic locally"
                  hint={sidetoneEnabled() ? 'ON' : 'OFF'}
                  checked={sidetoneEnabled()}
                  tipTitle="Mic Monitor (Sidetone)"
                  tip="Listen to your own processed microphone locally to test audio quality. Keep OFF during calls."
                  onSelect={() => closeAndRun(() => setSidetoneEnabled(!sidetoneEnabled()))}
                />
                <Show when={callActive()}>
                  <div class="nt98-menu-sep" />
                  <MenuItem
                    title={
                      <>
                        <Nt98Icon name="phone-off" /> Disconnect Active Call
                      </>
                    }
                    sub="Leave current voice room or private call"
                    hint="End"
                    tipTitle="Disconnect Active Call"
                    tip="Leave the active call and stop transmitting audio, camera, and screen share."
                    onSelect={() => closeAndRun(() => hangUpCall())}
                  />
                </Show>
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
              tip="Encryption & zero-plaintext wire inspector, MLS key rotation, network/TURN diagnostics, and gaming performance settings."
            />
            <Show when={openMenu() === 'tools'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Encryption & Zero-Plaintext Inspector..."
                  sub="Verify MLS epoch keys & zero-knowledge relay"
                  hint="F9"
                  tipTitle="Encryption & Wire Inspector"
                  tip="Audit live MLS forward-secrecy exporter keys, SFrame media status, and blind-relay zero-plaintext metrics."
                  onSelect={() =>
                    closeAndRun(() => {
                      setCryptoModalOpen(true);
                      void refreshRelayInspect();
                    })
                  }
                />
                <MenuItem
                  title="Rotate Channel Encryption Keys"
                  sub="Advance active conversation to a fresh MLS epoch"
                  hint="MLS"
                  tipTitle="Rotate Encryption Keys"
                  tip="Ratchet forward-secrecy encryption keys immediately for the active channel or DM."
                  onSelect={() => closeAndRun(() => void rotateCurrentChannelEpoch())}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Notifications & Mute Rules..."
                  sub="Message chimes, call ringtones, OS alerts & timed mutes"
                  hint="Alerts"
                  tipTitle="Notifications & Mute Rules"
                  tip="Configure message chimes, incoming call ringtones, friend request alerts, Do Not Disturb silence, and active mutes."
                  onSelect={() => closeAndRun(() => openSettingsModal('notifications'))}
                />
                <MenuItem
                  title="Network, Relay & TURN/NAT Settings..."
                  sub="Cloudflare / self-hosted relay & WebRTC NAT traversal"
                  hint="Network"
                  tipTitle="Network & TURN Settings"
                  tip="Configure blind-relay endpoints, STUN/TURN servers, and P2P connectivity options."
                  onSelect={() => closeAndRun(() => openSettingsModal('network'))}
                />
                <MenuItem
                  title="Connection & System Auto-Verify..."
                  sub="Run 1-click relay, crypto & media health check"
                  hint="Verify"
                  tipTitle="Connection Auto-Verify"
                  tip="Run an automated diagnostic verifying relay reachability, WebCrypto, and WebRTC support."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('setup'))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Gaming Performance & System Tray..."
                  sub="Close-to-Tray, 0% GPU mode & reduced motion"
                  hint="Gaming"
                  tipTitle="Gaming & Performance"
                  tip="Configure background Gaming Tray behavior, Close-to-Tray, and compositor optimizations."
                  onSelect={() => closeAndRun(() => openSettingsModal('gaming'))}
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
              tip="Open the Quick Start Guide or check for AGORA98 updates and version info."
            />
            <Show when={openMenu() === 'help'}>
              <div class="nt98-menu-dropdown" role="menu">
                <MenuItem
                  title="Quick Start & Setup Guide..."
                  sub="How AGORA98 works, downloads & FAQ"
                  hint="F1"
                  tipTitle="Quick Start Guide"
                  tip="Read the plain-English overview, verify your setup, or grab desktop & Android installers."
                  onSelect={() => closeAndRun(() => openGettingStartedModal('setup'))}
                />
                <div class="nt98-menu-sep" />
                <MenuItem
                  title="Check for Updates & About..."
                  sub="Verify latest signed release & app details"
                  hint={`v${APP_VERSION}`}
                  tipTitle={`Check for Updates & About AGORA98 v${APP_VERSION}`}
                  tip="Check GitHub Releases for a newer signed version of AGORA98 and view app details."
                  onSelect={() =>
                    closeAndRun(() => {
                      openSettingsModal('updates');
                      void runAppUpdateCheck();
                    })
                  }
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
