import { type Component, For, Show, createMemo } from 'solid-js';
import {
  activeNavMode,
  activeServerId,
  connectedVoiceRoomId,
  dmThreadsAll,
  friendsList,
  openGettingStartedModal,
  openSettingsModal,
  selectServer,
  servers,
  setActiveNavMode,
  voiceRoomOccupants,
} from '../state/consoleStore';
import type { Nt98Server } from '../types/nt98';

function serverMonogram(srv: Nt98Server): string {
  const words = srv.name
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase();
  }
  const clean = (srv.shortTag || srv.name || '98').replace(/[^A-Za-z0-9]/g, '');
  return (clean.slice(0, 2) || '98').toUpperCase();
}

export const GuildRail: Component = () => {
  const totalUnreadDms = createMemo(() =>
    dmThreadsAll().reduce((sum, t) => sum + Math.max(0, t.unreadCount || 0), 0),
  );
  const onlineFriendsCount = createMemo(
    () => friendsList().filter((f) => f.online).length,
  );
  const homeBadgeCount = createMemo(() =>
    totalUnreadDms() > 0 ? totalUnreadDms() : onlineFriendsCount(),
  );

  const serverHasVoice = (srv: Nt98Server): boolean => {
    const myRoom = connectedVoiceRoomId();
    return srv.voiceRooms.some(
      (v) => v.id === myRoom || voiceRoomOccupants(v.id).length > 0,
    );
  };

  return (
    <nav
      class="nt98-guild-rail win98-outset-thin"
      aria-label="Home and Server Navigation Rail"
      style={{
        width: 'calc(52px * var(--nt98-ui-scale, 1))',
        'min-width': 'calc(52px * var(--nt98-ui-scale, 1))',
        display: 'flex',
        'flex-direction': 'column',
        'align-items': 'center',
        padding: '6px 0',
        gap: '6px',
        'background-color': '#070707',
        'border-right': '1px solid var(--nt98-ui-bevel-lo)',
        'flex-shrink': 0,
        'user-select': 'none',
      }}
    >
      {/* Top [98] Home Button */}
      <div
        style={{
          position: 'relative',
          width: '100%',
          display: 'flex',
          'justify-content': 'center',
        }}
      >
        <Show when={activeNavMode() === 'home'}>
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: '0px',
              top: '4px',
              bottom: '4px',
              width: '3px',
              'background-color': 'var(--nt98-status-accent)',
            }}
          />
        </Show>

        <button
          type="button"
          class={`win98-btn nt98-guild-home-btn ${
            activeNavMode() === 'home' ? 'win98-btn-primary is-active' : ''
          }`}
          onClick={() => setActiveNavMode('home')}
          title="Home — Friends, Direct Messages & Profile"
          data-tip-title="Home Hub (Friends & DMs)"
          data-tip="Switch to Home for your Friends List, private Direct Messages, and Profile Card."
          style={{
            position: 'relative',
            width: 'calc(38px * var(--nt98-ui-scale, 1))',
            height: 'calc(38px * var(--nt98-ui-scale, 1))',
            padding: '0',
            'font-weight': '800',
            'font-size': 'calc(13px * var(--nt98-ui-scale, 1))',
            'letter-spacing': '-0.5px',
          }}
        >
          <span>98</span>
          <Show when={homeBadgeCount() > 0}>
            <span
              aria-label={
                totalUnreadDms() > 0
                  ? `${totalUnreadDms()} unread direct messages`
                  : `${onlineFriendsCount()} friends online`
              }
              style={{
                position: 'absolute',
                right: '-3px',
                bottom: '-3px',
                'min-width': '15px',
                height: '15px',
                padding: '0 3px',
                display: 'inline-flex',
                'align-items': 'center',
                'justify-content': 'center',
                'font-size': '9px',
                'font-weight': '800',
                'line-height': '1',
                'background-color':
                  totalUnreadDms() > 0
                    ? 'var(--nt98-status-danger)'
                    : 'var(--nt98-status-accent-bg)',
                color:
                  totalUnreadDms() > 0 ? '#ffffff' : 'var(--nt98-status-accent)',
                border: '1px solid #050505',
              }}
            >
              {homeBadgeCount() > 99 ? '99+' : homeBadgeCount()}
            </span>
          </Show>
        </button>
      </div>

      {/* Crisp Win98 Horizontal Divider */}
      <div
        class="nt98-guild-divider"
        aria-hidden="true"
        style={{
          width: '72%',
          height: '2px',
          'border-top': '1px solid var(--nt98-bevel-deep)',
          'border-bottom': '1px solid var(--nt98-ui-bevel-hi)',
          'flex-shrink': 0,
        }}
      />

      {/* Scrollable Vertical List of Joined Server Monogram Icons */}
      <div
        class="nt98-guild-list"
        role="list"
        aria-label="Joined Servers"
        style={{
          flex: '1 1 auto',
          width: '100%',
          'overflow-y': 'auto',
          'overflow-x': 'hidden',
          display: 'flex',
          'flex-direction': 'column',
          'align-items': 'center',
          gap: '6px',
          padding: '2px 0',
        }}
      >
        <For each={servers()}>
          {(srv) => {
            const isActive = () =>
              activeNavMode() === 'server' && activeServerId() === srv.id;
            const voiceLive = () => serverHasVoice(srv);
            return (
              <div
                role="listitem"
                style={{
                  position: 'relative',
                  width: '100%',
                  display: 'flex',
                  'justify-content': 'center',
                }}
              >
                <Show when={isActive()}>
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: '0px',
                      top: '5px',
                      bottom: '5px',
                      width: '3px',
                      'background-color': 'var(--nt98-status-accent)',
                    }}
                  />
                </Show>

                <button
                  type="button"
                  class={`win98-btn nt98-guild-item ${
                    isActive() ? 'win98-btn-primary is-active' : ''
                  }`}
                  onClick={() => {
                    setActiveNavMode('server');
                    selectServer(srv.id);
                  }}
                  title={srv.name}
                  aria-label={`Server: ${srv.name}`}
                  aria-current={isActive() ? 'page' : undefined}
                  data-tip-title={srv.name}
                  data-tip={`Switch to encrypted server "${srv.name}" (${srv.textChannels.length} channels).`}
                  style={{
                    position: 'relative',
                    width: 'calc(38px * var(--nt98-ui-scale, 1))',
                    height: 'calc(38px * var(--nt98-ui-scale, 1))',
                    padding: '0',
                    'font-weight': '700',
                    'font-size': 'calc(12px * var(--nt98-ui-scale, 1))',
                    'letter-spacing': '0.4px',
                  }}
                >
                  <span>{serverMonogram(srv)}</span>
                  <Show when={voiceLive()}>
                    <span
                      title="Voice room active"
                      style={{
                        position: 'absolute',
                        right: '2px',
                        top: '2px',
                        display: 'inline-flex',
                      }}
                    >
                      <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                        <circle
                          cx="4"
                          cy="4"
                          r="3.5"
                          style={{ fill: 'var(--nt98-status-accent)' }}
                          stroke="#050505"
                          stroke-width="0.8"
                        />
                      </svg>
                    </span>
                  </Show>
                </button>
              </div>
            );
          }}
        </For>
      </div>

      {/* Bottom Divider */}
      <div
        class="nt98-guild-divider"
        aria-hidden="true"
        style={{
          width: '72%',
          height: '2px',
          'border-top': '1px solid var(--nt98-bevel-deep)',
          'border-bottom': '1px solid var(--nt98-ui-bevel-hi)',
          'flex-shrink': 0,
        }}
      />

      {/* Bottom [+] Create / Join Server & [⚙] Settings */}
      <button
        type="button"
        class="win98-btn nt98-guild-add-btn"
        onClick={() => openGettingStartedModal('create')}
        title="Create or Join Server"
        aria-label="Create or Join Server"
        data-tip-title="Create or Join Server"
        data-tip="Create a new 256-bit encrypted server or paste an agora98:// invite link."
        style={{
          width: 'calc(38px * var(--nt98-ui-scale, 1))',
          height: 'calc(34px * var(--nt98-ui-scale, 1))',
          padding: '0',
          'font-size': 'calc(16px * var(--nt98-ui-scale, 1))',
          'font-weight': '700',
          color: 'var(--nt98-status-accent)',
        }}
      >
        +
      </button>

      <button
        type="button"
        class="win98-btn nt98-guild-settings-btn"
        onClick={() => openSettingsModal('profile')}
        title="Settings"
        aria-label="Open Settings"
        data-tip-title="Settings"
        data-tip="Open User Profile, Audio/Video Devices, Appearance Scale, Network and Gaming settings."
        style={{
          width: 'calc(38px * var(--nt98-ui-scale, 1))',
          height: 'calc(32px * var(--nt98-ui-scale, 1))',
          padding: '0',
          'font-size': 'calc(14px * var(--nt98-ui-scale, 1))',
        }}
      >
        ⚙
      </button>
    </nav>
  );
};
