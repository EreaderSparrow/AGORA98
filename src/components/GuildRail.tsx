import { type Component, For, Show, createMemo } from 'solid-js';
import {
  activeNavMode,
  activeServerId,
  connectedVoiceRoomId,
  dmThreadsAll,
  friendsList,
  getServerRelaySlotStatus,
  openGettingStartedModal,
  pendingIncomingFriends,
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
  const totalUnreadDms = createMemo(
    () =>
      dmThreadsAll().reduce((sum, t) => sum + Math.max(0, t.unreadCount || 0), 0) +
      pendingIncomingFriends().length,
  );
  const onlineFriendsCount = createMemo(
    () =>
      friendsList().filter((f) => (f.status ?? 'accepted') === 'accepted' && f.online).length,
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
      data-workspace-part="guild"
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
          aria-label={
            totalUnreadDms() > 0
              ? `Home — Friends and Direct Messages (${totalUnreadDms()} unread)`
              : 'Home — Friends and Direct Messages'
          }
          title="Home — Friends & Direct Messages"
          data-tip-title="Home Hub (Friends & DMs)"
          data-tip={`Switch to Home for your Friends List (${onlineFriendsCount()} online) and private Direct Messages.`}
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
          <Show when={totalUnreadDms() > 0}>
            <span
              aria-label={`${totalUnreadDms()} unread direct messages`}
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
                'background-color': 'var(--nt98-status-danger)',
                color: '#050505',
                border: '1px solid #050505',
              }}
            >
              {totalUnreadDms() > 99 ? '99+' : totalUnreadDms()}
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
            const srvRelay = () => getServerRelaySlotStatus(srv.id);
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
                  title={`${srv.name} (${srvRelay().mode === 'LIVE' ? 'Relay LIVE' : 'Host Offline'} · ${srvRelay().relayUrl})`}
                  aria-label={`Server: ${srv.name}`}
                  aria-current={isActive() ? 'page' : undefined}
                  data-tip-title={srv.name}
                  data-tip={`Switch to encrypted server "${srv.name}" (${srv.textChannels.length} channels · Relay: ${srvRelay().relayUrl} [${srvRelay().mode}]).`}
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
                  <Show when={srvRelay().mode !== 'LIVE'}>
                    <span
                      title="Hosted Server Relay offline (reconnecting)"
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        right: '2px',
                        bottom: '2px',
                        width: '6px',
                        height: '6px',
                        'background-color': 'var(--nt98-status-warn)',
                        border: '1px solid #050505',
                      }}
                    />
                  </Show>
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

      {/* Bottom [+] Create / Join Server */}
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
    </nav>
  );
};
