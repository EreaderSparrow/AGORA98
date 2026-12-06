import { type Component, For, Show } from 'solid-js';
import {
  activeChannel,
  activeMlsExporters,
  cryptoModalOpen,
  injectStaleOutOfOrderBurst,
  keystrokeStats,
  lastWireDissection,
  rbacLogs,
  rbacMembers,
  refreshRelayInspect,
  relayInspect,
  relayStatus,
  rotateCurrentChannelEpoch,
  runtimeTelemetry,
  setCryptoModalOpen,
  testUnauthorizedKick,
} from '../state/consoleStore';
import { EXCLUDED_PLATFORMS, MLS_EXPORTER_LABELS, SUPPORTED_PLATFORMS } from '../types/nt98';

export const CryptoInspectorModal: Component = () => {
  return (
    <Show when={cryptoModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) setCryptoModalOpen(false);
        }}
      >
        <div
          class="nt98-modal-window win98-window-frame"
          role="dialog"
          aria-modal="true"
          aria-label="NT98 Cryptographic, RBAC ACL and Blind Relay Inspector"
        >
          <div class="nt98-titlebar">
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon">ZK</span>
              <span class="nt98-titlebar-title">
                ZERO-TRUST CRYPTO, RBAC ACL &amp; BLIND RELAY INSPECTOR // RFC 9420 + RFC 9605
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              onClick={() => setCryptoModalOpen(false)}
            >
              ×
            </button>
          </div>

          <div class="nt98-modal-body">
            {/* 1. MLS Epoch & Exporter Derivations */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  1. Canonical MLS Exporter Secrets (WebCrypto HKDF-SHA256 — #{activeChannel().name} E#
                  {activeChannel().mlsEpoch})
                </span>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={() => void rotateCurrentChannelEpoch(true)}
                >
                  [COMMIT MOD EPOCH RATCHET -&gt; E#{activeChannel().mlsEpoch + 1}]
                </button>
              </div>

              <div style={{ 'font-size': '11px', display: 'grid', gap: '4px' }}>
                <div>
                  <span style={{ color: 'var(--nt98-accent-amber)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.SFRAME_V1}&quot;, ctx, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-accent-green)' }}>
                    {activeMlsExporters().sframeBaseSecretHex}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-accent-amber)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.KEYSTROKE_DG_V1}&quot;, epoch_be, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-accent-green)' }}>
                    {activeMlsExporters().keystrokeDgKeyHex}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-accent-amber)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.P2P_SWARM_V1}&quot;, xfer_id, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-accent-green)' }}>
                    {activeMlsExporters().p2pSwarmSecretHex}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-accent-amber)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.BLIND_ROUTE_V1}&quot;, epoch_be, 16):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-text-silver)' }}>
                    {activeMlsExporters().blindRoutingTagHex}
                  </code>
                </div>
                <div style={{ color: 'var(--nt98-text-muted)', 'margin-top': '2px' }}>
                  SFrame 3-Epoch Glitch-Free Key Ring: [
                  {runtimeTelemetry().sframe_key_ring_epochs.map((e) => `E#${e}`).join(', ')}] —
                  Blind Relay &amp; SFU see opaque ciphertext only.
                </div>
              </div>
            </div>

            {/* 2. Phase 1 RBAC Enforcement Console (nt98_acl_tree 0xF998) */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  2. Phase 1 Cryptographic RBAC Enforcement (nt98_acl_tree Extension 0xF998)
                </span>
                <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    onClick={testUnauthorizedKick}
                  >
                    [TEST UNAUTHORIZED KICK]
                  </button>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    onClick={() => void rotateCurrentChannelEpoch(true)}
                  >
                    [AUTHORIZED MOD EPOCH COMMIT]
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'margin-bottom': '6px', 'font-size': '11px' }}>
                <For each={rbacMembers()}>
                  {(m) => (
                    <span class="nt98-badge">
                      @{m.handle} [{m.role} · L#{m.leaf} · {m.permissionsHex}]
                    </span>
                  )}
                </For>
              </div>

              <div class="nt98-rbac-log-box win98-inset">
                <For each={rbacLogs()}>
                  {(log) => (
                    <div
                      class={`nt98-rbac-log-line ${
                        log.outcome === 'PERMISSION_DENIED'
                          ? 'is-denied'
                          : log.outcome === 'AUTHORIZED'
                            ? 'is-ok'
                            : ''
                      }`}
                    >
                      <span>[{log.atHms}]</span>{' '}
                      <strong>[{log.outcome}]</strong>{' '}
                      <span>
                        {log.remote ? '(REMOTE) ' : ''}@{log.actor} :: {log.action} — {log.detail}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </div>

            {/* 3. Live Blind Relay /v1/blind/inspect Zero-Plaintext Auditor */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  3. Live Blind Relay Zero-Plaintext Audit (GET /v1/blind/inspect)
                </span>
                <button
                  type="button"
                  class="win98-btn win98-btn-green"
                  onClick={() => void refreshRelayInspect()}
                >
                  [REFRESH /v1/blind/inspect]
                </button>
              </div>

              <Show
                when={relayStatus().mode === 'LIVE' && relayInspect()}
                fallback={
                  <div style={{ 'font-size': '11px', color: 'var(--nt98-text-muted)' }}>
                    {relayStatus().mode === 'LIVE'
                      ? 'Click [REFRESH /v1/blind/inspect] to query live blind-relay envelope audit...'
                      : 'Running in LOCAL SIM MODE (no relay at :4198). Start `npm run test:lab` or `npm run relay` to audit live zero-plaintext envelopes.'}
                  </div>
                }
              >
                {(snap) => (
                  <div style={{ 'font-size': '11px', display: 'grid', gap: '6px' }}>
                    <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                      <span class="nt98-badge nt98-badge-green">
                        ZERO_PLAINTEXT: {String(snap().zero_plaintext_verified).toUpperCase()}
                      </span>
                      <span class="nt98-badge nt98-badge-green">
                        PERSISTENT_DB: {snap().persistent_db_bytes} B
                      </span>
                      <span class="nt98-badge">
                        USERNAMES STORED: {snap().usernames_stored ?? 0}
                      </span>
                      <span class="nt98-badge nt98-badge-green">
                        CLIENT IPs LOGGED: {snap().client_ips_logged ?? 0}
                      </span>
                      <span class="nt98-badge nt98-badge-amber">
                        400 PLAINTEXT REJECTS: {snap().plaintext_rejections ?? 0}
                      </span>
                      <span class="nt98-badge">
                        P2P RAM CHUNKS: {snap().p2p_chunks_in_ram ?? 0} (PURGES: {snap().p2p_purges ?? 0})
                      </span>
                    </div>

                    <div style={{ color: 'var(--nt98-text-muted)' }}>
                      Active 16B Routing Tags ({snap().active_routing_tags.length}):{' '}
                      <code style={{ color: 'var(--nt98-text-silver)' }}>
                        {snap().active_routing_tags.slice(0, 4).join(', ')}
                      </code>
                    </div>

                    <div class="nt98-inspect-table-wrap win98-inset">
                      <table class="nt98-inspect-table">
                        <thead>
                          <tr>
                            <th>SEQ</th>
                            <th>KIND</th>
                            <th>EPOCH</th>
                            <th>BYTES</th>
                            <th>ROUTING TAG (16B)</th>
                            <th>CIPHERTEXT SHA256</th>
                            <th>PLAINTEXT</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={snap().recent_opaque_envelopes.slice(-10).reverse()}>
                            {(row) => (
                              <tr>
                                <td>#{row.seq}</td>
                                <td>{row.kind}</td>
                                <td>E#{row.epoch}</td>
                                <td>{row.byte_len}B</td>
                                <td><code>{row.routing_tag_hex.slice(0, 14)}…</code></td>
                                <td><code>{row.ciphertext_sha256_prefix}</code></td>
                                <td style={{ color: 'var(--nt98-accent-green)' }}>
                                  {String(row.has_plaintext_fields)}
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </Show>
            </div>

            {/* 4. KeystrokeDatagramV1 Byte-Exact Packet Dissector */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  4. KeystrokeDatagramV1 Live Packet Dissector (26B AAD + Stateless Nonce)
                </span>
                <button type="button" class="win98-btn" onClick={injectStaleOutOfOrderBurst}>
                  [TEST O(1) STALE SEQ DROP]
                </button>
              </div>

              <Show
                when={lastWireDissection()}
                fallback={
                  <div style={{ 'font-size': '11px', color: 'var(--nt98-text-muted)' }}>
                    Type in the console or wait for a peer keystroke to inspect live wire bytes...
                  </div>
                }
              >
                {(pkt) => (
                  <div style={{ 'font-size': '11px', display: 'grid', gap: '3px' }}>
                    <div>
                      Magic: <code>{pkt().magic_hex}</code> | Flags:{' '}
                      <code>{pkt().flags_hex}</code> ({pkt().flags_decoded.join(' | ')}) | Wire
                      Bytes: <strong>{pkt().total_wire_bytes} B</strong>
                    </div>
                    <div>
                      MLS Epoch: <code>{pkt().mls_epoch}</code> | Sender Leaf:{' '}
                      <code>{pkt().sender_leaf}</code> | Monotonic Seq:{' '}
                      <strong style={{ color: 'var(--nt98-accent-green)' }}>
                        #{pkt().monotonic_seq}
                      </strong>{' '}
                      | Cursor: <code>{pkt().cursor_pos}</code> | UTF-8:{' '}
                      <code>{pkt().utf8_len} B</code>
                    </div>
                    <div>
                      12B Stateless Nonce (leaf_u32 || seq_u64):{' '}
                      <code style={{ color: 'var(--nt98-accent-amber)' }}>{pkt().nonce_hex}</code>
                    </div>
                    <div>
                      26B Cleartext AAD Header:{' '}
                      <code style={{ color: 'var(--nt98-text-silver)' }}>
                        {pkt().aad_header_hex}
                      </code>
                    </div>
                    <div>
                      Poly1305 16B Auth Tag:{' '}
                      <code style={{ color: 'var(--nt98-accent-green)' }}>
                        {pkt().poly1305_tag_hex}
                      </code>
                    </div>
                    <div style={{ color: 'var(--nt98-text-muted)' }}>
                      Transport: ordered={String(keystrokeStats().ordered)}, maxRetransmits=
                      {keystrokeStats().max_retransmits} | TX={keystrokeStats().sent_datagrams} RX=
                      {keystrokeStats().received_datagrams} DroppedStale=
                      {keystrokeStats().dropped_stale_datagrams}
                    </div>
                  </div>
                )}
              </Show>
            </div>

            {/* 5. Platform Target Matrix */}
            <div class="nt98-fieldset">
              <div class="nt98-fieldset-title">
                5. Strict Non-iOS Compile-Time Platform Matrix
              </div>
              <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'font-size': '11px' }}>
                <For each={SUPPORTED_PLATFORMS}>
                  {(plat) => (
                    <span class="nt98-badge nt98-badge-green">{plat.toUpperCase()}: SUPPORTED</span>
                  )}
                </For>
                <For each={EXCLUDED_PLATFORMS}>
                  {(ex) => (
                    <span class="nt98-badge nt98-badge-amber">
                      {ex.toUpperCase()}: COMPILE_ERROR! EXCLUDED
                    </span>
                  )}
                </For>
              </div>
            </div>

            <div style={{ display: 'flex', 'justify-content': 'flex-end' }}>
              <button
                type="button"
                class="win98-btn win98-btn-green"
                onClick={() => setCryptoModalOpen(false)}
              >
                [OK // RETURN TO CONSOLE]
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
};
