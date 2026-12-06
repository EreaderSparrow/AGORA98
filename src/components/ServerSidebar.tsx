import { type Component, For, Show } from 'solid-js';
import {
  activeChannel,
  activeServer,
  connectedVoiceRoomId,
  liveVoiceStats,
  localHandle,
  localLeaf,
  localRole,
  mediaTelemetry,
  rbacLogs,
  rbacMembers,
  refreshRelayInspect,
  relayStatus,
  rotateCurrentChannelEpoch,
  screenShareConfig,
  selectChannel,
  selectServer,
  servers,
  setCryptoModalOpen,
  setRelayModalOpen,
  setScreenShareModalOpen,
  testUnauthorizedKick,
  toggleVoiceRoom,
} from '../state/consoleStore';
import type { ServerRoleLabel } from '../types/nt98';

function roleBadgeClass(role: ServerRoleLabel): string {
  switch (role) {
    case 'OWNER':
      return 'nt98-role-badge is-owner';
    case 'MOD':
      return 'nt98-role-badge is-mod';
    case 'SPEAKER':
      return 'nt98-role-badge is-speaker';
    default:
      return 'nt98-role-badge is-member';
  }
}

export const ServerSidebar: Component = () => {
  const latestRbac = () => rbacLogs()[0];

  return (
    <aside class="nt98-sidebar win98-outset-thin" aria-label="Servers and Channels">
      {/* Multi-Tenant Server Selector Tabs + 256-Bit Invite/Join Trigger */}
      <div class="nt98-server-tabs">
        <For each={servers()}>
          {(srv) => (
            <button
              type="button"
              class={`win98-btn nt98-server-tab ${
                activeServer().id === srv.id ? 'is-selected win98-btn-green is-active' : ''
              }`}
              onClick={() => selectServer(srv.id)}
              title={`${srv.name} — ${srv.relayEndpoint}`}
            >
              {srv.shortTag}
            </button>
          )}
        </For>
      </div>

      <button
        type="button"
        class="win98-btn win98-btn-green"
        style={{ width: '100%', 'font-weight': '700', 'font-size': '11px' }}
        onClick={() => setRelayModalOpen(true)}
        title="Copy 256-bit agora98:// invite link, join a friend's room, or configure Blind Relay & WebRTC P2P"
      >
        [+ INVITE / JOIN]
      </button>

      {/* Blind Relay & TreeKEM Metadata Header */}
      <div class="nt98-sidebar-card win98-inset">
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            color: 'var(--nt98-accent-green)',
            'font-weight': '700',
          }}
        >
          <span>{activeServer().name}</span>
          <span>O(log N)</span>
        </div>
        <div style={{ color: 'var(--nt98-text-muted)', 'font-size': '10px', 'margin-top': '2px' }}>
          {relayStatus().mode === 'LIVE'
            ? `${relayStatus().baseUrl} [BLIND SSE LIVE]`
            : activeServer().relayEndpoint}
        </div>
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'margin-top': '4px',
            'font-size': '10px',
            color: 'var(--nt98-text-silver)',
          }}
        >
          <span>TreeKEM Leaves: {activeServer().treeKemLeaves}</span>
          <span style={{ color: 'var(--nt98-accent-green)' }}>SEALED-SENDER: ON</span>
        </div>
      </div>

      {/* Channel, Voice Room & Phase 1 RBAC Roster Tree */}
      <div class="nt98-tree-box win98-inset">
        {/* Categorized Text Console Channels */}
        <div class="nt98-tree-section">
          <div class="nt98-tree-header">
            <span>[+] TEXT CONSOLES (MLS)</span>
            <span>E#{activeChannel().mlsEpoch}</span>
          </div>
          <For each={activeServer().textChannels}>
            {(ch) => (
              <button
                type="button"
                class={`nt98-channel-item ${activeChannel().id === ch.id ? 'is-selected' : ''}`}
                onClick={() => selectChannel(ch.id)}
              >
                <span># {ch.name}</span>
                <span style={{ 'font-size': '10px', color: 'var(--nt98-text-muted)' }}>
                  E{ch.mlsEpoch}
                </span>
              </button>
            )}
          </For>
        </div>

        {/* Categorized Voice / Video / Screen Share Rooms */}
        <Show when={activeServer().voiceRooms.length > 0}>
          <div class="nt98-tree-section">
            <div class="nt98-tree-header">
              <span>[+] SFRAME VOICE / 4K240</span>
              <span>48kHz</span>
            </div>
            <For each={activeServer().voiceRooms}>
              {(room) => {
                const isConnected = () => connectedVoiceRoomId() === room.id;
                return (
                  <div>
                    <button
                      type="button"
                      class={`nt98-channel-item nt98-voice-item ${
                        isConnected() ? 'is-connected' : ''
                      }`}
                      onClick={() => void toggleVoiceRoom(room.id)}
                      title={room.codecSummary}
                    >
                      <span>
                        {isConnected() ? '▼' : '►'} {room.name}
                      </span>
                      <span style={{ 'font-size': '10px' }}>
                        {isConnected() ? 'LIVE' : 'JOIN'}
                      </span>
                    </button>

                    <div class="nt98-voice-occupants">
                      <div style={{ 'font-size': '10px', color: 'var(--nt98-accent-green-dim)' }}>
                        {room.sframeCipher}
                      </div>
                      <Show when={isConnected()}>
                        <div class="nt98-voice-peer" style={{ color: 'var(--nt98-accent-green)' }}>
                          <span>
                            ● @{localHandle()} ({liveVoiceStats().source})
                          </span>
                          <span>{liveVoiceStats().txPackets} tx</span>
                        </div>
                      </Show>
                      <For each={room.connectedPeers}>
                        {(peer) => (
                          <div class="nt98-voice-peer">
                            <span
                              style={{
                                color: peer.speaking
                                  ? 'var(--nt98-accent-green)'
                                  : 'var(--nt98-text-silver)',
                              }}
                            >
                              {peer.speaking ? '●' : '○'} @{peer.handle}
                            </span>
                            <span>
                              {peer.streamTag ? (
                                <span style={{ color: 'var(--nt98-accent-amber)' }}>
                                  [{peer.streamTag}]
                                </span>
                              ) : (
                                `${peer.pingMs}ms`
                              )}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        {/* Phase 1 RBAC — Verified Leaf Roster & Cryptographic ACL Enforcement */}
        <div class="nt98-tree-section">
          <div class="nt98-tree-header">
            <span>[+] RBAC ACL ROSTER (0xF998)</span>
            <span>{rbacMembers().length}</span>
          </div>
          <For each={rbacMembers()}>
            {(member) => (
              <div class="nt98-rbac-member-row">
                <span
                  style={{
                    color: member.isSelf
                      ? 'var(--nt98-accent-green)'
                      : 'var(--nt98-text-silver)',
                    overflow: 'hidden',
                    'text-overflow': 'ellipsis',
                    'white-space': 'nowrap',
                  }}
                >
                  {member.online ? '●' : '○'} @{member.handle}
                  {member.isSelf ? ' (you)' : ''}
                </span>
                <span class={roleBadgeClass(member.role)} title={`Leaf #${member.leaf} | Perms ${member.permissionsHex}`}>
                  {member.role}
                </span>
              </div>
            )}
          </For>

          {/* Interactive Phase 1 RBAC Enforcement Controls */}
          <div class="nt98-rbac-actions">
            <button
              type="button"
              class="win98-btn win98-btn-danger"
              style={{ flex: 1, 'font-size': '10px', padding: '2px 4px' }}
              onClick={testUnauthorizedKick}
              title="Test nt98_acl_tree cryptographic PermissionDenied rejection on unauthorized kick"
            >
              [TEST UNAUTH KICK]
            </button>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={{ flex: 1, 'font-size': '10px', padding: '2px 4px' }}
              onClick={() => void rotateCurrentChannelEpoch()}
              title="Commit authorized Moderator/Owner O(log N) MLS Epoch rotation"
            >
              [ROTATE EPOCH]
            </button>
          </div>

          <Show when={latestRbac()}>
            {(entry) => (
              <div
                class={`nt98-rbac-verdict ${
                  entry().outcome === 'PERMISSION_DENIED'
                    ? 'is-denied'
                    : entry().outcome === 'AUTHORIZED'
                      ? 'is-ok'
                      : ''
                }`}
              >
                <strong>[{entry().outcome}]</strong> {entry().detail}
              </div>
            )}
          </Show>
        </div>
      </div>

      {/* Bottom Local Operator Audio / SFrame Quick Deck */}
      <div class="nt98-sidebar-card win98-inset">
        <div
          style={{
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            'margin-bottom': '4px',
          }}
        >
          <span style={{ color: 'var(--nt98-accent-green)', 'font-weight': '700' }}>
            @{localHandle()} [L#{localLeaf()} · {localRole()}]
          </span>
          <span style={{ color: 'var(--nt98-accent-amber)', 'font-size': '10px' }}>
            {liveVoiceStats().active ? `${liveVoiceStats().source} 48kHz` : 'RNNoise+AGC'}
          </span>
        </div>
        <div style={{ 'font-size': '10px', color: 'var(--nt98-text-muted)', 'margin-bottom': '5px' }}>
          Opus {Math.round(screenShareConfig().opus.bitrate_bps / 1000)} kbps Stereo (
          {screenShareConfig().opus.frame_duration_ms}ms) |{' '}
          {mediaTelemetry().active_stream ? mediaTelemetry().encoder_backend : 'SFrame Ready'}
        </div>
        <div style={{ display: 'flex', gap: '4px' }}>
          <button
            type="button"
            class="win98-btn win98-btn-amber"
            style={{ flex: 1 }}
            onClick={() => setScreenShareModalOpen(true)}
          >
            SHARE 4K/240
          </button>
          <button
            type="button"
            class="win98-btn"
            style={{ flex: 1 }}
            onClick={() => {
              setCryptoModalOpen(true);
              void refreshRelayInspect();
            }}
          >
            CRYPTO / ACL
          </button>
        </div>
      </div>
    </aside>
  );
};
