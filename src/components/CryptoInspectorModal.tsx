import { type Component, For, Show, createEffect, onCleanup } from 'solid-js';
import {
  activeChannel,
  activeMlsExporters,
  cryptoModalOpen,
  hasCompletedProfileSetup,
  injectStaleOutOfOrderBurst,
  isMobileViewport,
  keystrokeStats,
  lastWireDissection,
  profileSetupModalOpen,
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
import { Nt98Icon } from './Nt98Icons';

const FOCUSABLE_SELECTOR =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

const SUPPORTS_DVH =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('height', '100dvh')
    : false;

function redactKeyHex(hex: string): string {
  const clean = (hex ?? '').trim();
  if (clean.length <= 16) return '[REDACTED]';
  return `${clean.slice(0, 8)}…${clean.slice(-4)} [REDACTED]`;
}

function isLabQueryParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('lab') === '1';
  } catch {
    return false;
  }
}

function isTopmostDialog(el: HTMLElement | undefined): boolean {
  if (!el || typeof document === 'undefined') return true;
  const dialogs = document.querySelectorAll('.nt98-modal-window');
  return dialogs.length === 0 || dialogs[dialogs.length - 1] === el;
}

export const CryptoInspectorModal: Component = () => {
  let dialogRef: HTMLDivElement | undefined;

  const showLabMutationControls = () => {
    // Contract #8: Lab mutation controls are strictly DEV or explicit ?lab=1 only (never unlocked by demoBotEnabled in prod).
    if (import.meta.env.DEV) return true;
    return isLabQueryParam();
  };

  createEffect(() => {
    if (!cryptoModalOpen()) return;
    const prevFocus =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (prevFocus && (!dialogRef || !dialogRef.contains(prevFocus))) {
      prevFocus.blur?.();
    }

    const scheduleFocus =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
    scheduleFocus(() => {
      if (!cryptoModalOpen() || !dialogRef) return;
      if (dialogRef.contains(document.activeElement)) return;
      const candidates = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const preferred =
        candidates.find((el) => !el.classList.contains('nt98-caption-btn')) ?? candidates[0];
      if (preferred) {
        preferred.focus();
      } else {
        dialogRef.focus();
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (profileSetupModalOpen() && !hasCompletedProfileSetup()) return;
      if (!isTopmostDialog(dialogRef)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setCryptoModalOpen(false);
        return;
      }

      if (e.key === 'Tab' && dialogRef) {
        const nodes = Array.from(
          dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (nodes.length === 0) {
          e.preventDefault();
          dialogRef.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || !dialogRef.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !dialogRef.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
        queueMicrotask(() => {
          if (!document.querySelector('.nt98-modal-window')) {
            prevFocus.focus();
          }
        });
      }
    });
  });

  const mobileActionBtnStyle = () =>
    isMobileViewport()
      ? ({
          'min-height': '48px',
          width: '100%',
          padding: '8px 12px',
          'font-size': '13px',
          'white-space': 'normal',
        } as const)
      : ({ 'font-size': '0.76rem' } as const);

  return (
    <Show when={cryptoModalOpen()}>
      <div
        class="nt98-modal-backdrop"
        style={
          isMobileViewport()
            ? {
                padding:
                  'calc(env(safe-area-inset-top, 0px) + 6px) calc(env(safe-area-inset-right, 0px) + 6px) calc(env(safe-area-inset-bottom, 0px) + 6px) calc(env(safe-area-inset-left, 0px) + 6px)',
              }
            : undefined
        }
        onClick={(e) => {
          if (e.target === e.currentTarget) setCryptoModalOpen(false);
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          class="nt98-modal-window win98-window-frame"
          style={
            isMobileViewport()
              ? {
                  width:
                    'calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 12px)',
                  'max-width': '100%',
                  'max-height': SUPPORTS_DVH
                    ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)'
                    : 'calc(100vh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)',
                  outline: 'none',
                }
              : {
                  width: 'min(96vw, calc(840px * var(--nt98-ui-scale, 1)))',
                  'max-height': SUPPORTS_DVH
                    ? 'calc(100dvh - max(1.75rem, 28px) - 26px)'
                    : 'calc(100vh - max(1.75rem, 28px) - 26px)',
                  outline: 'none',
                }
          }
          role="dialog"
          aria-modal="true"
          aria-label="NT98 Cryptographic, RBAC ACL and Blind Relay Inspector"
        >
          <div
            class="nt98-titlebar"
            style={
              isMobileViewport()
                ? { 'min-height': '48px', height: 'auto', padding: '4px 6px 4px 10px' }
                : undefined
            }
          >
            <div class="nt98-titlebar-left">
              <span class="nt98-pixel-icon" aria-hidden="true">
                ZK
              </span>
              <span class="nt98-titlebar-title">
                ZERO-TRUST CRYPTO, RBAC ACL &amp; BLIND RELAY INSPECTOR // RFC 9420 + RFC 9605
              </span>
            </div>
            <button
              type="button"
              class="win98-btn nt98-caption-btn win98-btn-danger"
              style={
                isMobileViewport()
                  ? {
                      width: '48px',
                      'min-width': '48px',
                      height: '48px',
                      'min-height': '48px',
                      'font-size': '18px',
                    }
                  : undefined
              }
              aria-label="Close Crypto Inspector"
              onClick={() => setCryptoModalOpen(false)}
            >
              <Nt98Icon name="x" />
            </button>
          </div>

          <div
            class="nt98-modal-body"
            style={{
              padding: isMobileViewport() ? '10px' : '12px',
              'overflow-y': 'auto',
              'overflow-x': 'hidden',
              'min-height': '0',
              flex: '1 1 auto',
            }}
          >
            {/* 1. MLS Epoch & Exporter Derivations */}
            <div class="nt98-fieldset">
              <div
                style={{
                  display: 'flex',
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'justify-content': 'space-between',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  'margin-bottom': '6px',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  1. Canonical MLS Exporter Secrets (WebCrypto HKDF-SHA256 — #{activeChannel().name}{' '}
                  E#{activeChannel().mlsEpoch})
                </span>
                <Show when={showLabMutationControls()}>
                  <button
                    type="button"
                    class="win98-btn win98-btn-green"
                    style={mobileActionBtnStyle()}
                    onClick={() => void rotateCurrentChannelEpoch(isLabQueryParam())}
                  >
                    Commit Mod Epoch Ratchet → E#{activeChannel().mlsEpoch + 1}
                  </button>
                </Show>
              </div>

              <div
                style={{
                  'font-size': isMobileViewport() ? '11px' : '0.74rem',
                  display: 'grid',
                  gap: '4px',
                  'word-break': 'break-word',
                }}
              >
                <div>
                  <span style={{ color: 'var(--nt98-status-warn)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.SFRAME_V1}&quot;, ctx, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-status-accent)', 'word-break': 'break-all' }}>
                    {redactKeyHex(activeMlsExporters().sframeBaseSecretHex)}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-status-warn)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.KEYSTROKE_DG_V1}&quot;, epoch_be, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-status-accent)', 'word-break': 'break-all' }}>
                    {redactKeyHex(activeMlsExporters().keystrokeDgKeyHex)}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-status-warn)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.P2P_SWARM_V1}&quot;, xfer_id, 32):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-status-accent)', 'word-break': 'break-all' }}>
                    {redactKeyHex(activeMlsExporters().p2pSwarmSecretHex)}
                  </code>
                </div>
                <div>
                  <span style={{ color: 'var(--nt98-status-warn)' }}>
                    MLS-Exporter(&quot;{MLS_EXPORTER_LABELS.BLIND_ROUTE_V1}&quot;, epoch_be, 16):
                  </span>{' '}
                  <code style={{ color: 'var(--nt98-text-silver)', 'word-break': 'break-all' }}>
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
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'justify-content': 'space-between',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  'margin-bottom': '6px',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  2. Phase 1 Cryptographic RBAC Enforcement (nt98_acl_tree Extension 0xF998)
                </span>
                <Show when={showLabMutationControls()}>
                  <div
                    style={{
                      display: 'flex',
                      'flex-direction': isMobileViewport() ? 'column' : 'row',
                      gap: isMobileViewport() ? 'var(--nt98-mobile-touch-gap, 8px)' : '6px',
                      'flex-wrap': 'wrap',
                      width: isMobileViewport() ? '100%' : undefined,
                    }}
                  >
                    <button
                      type="button"
                      class="win98-btn win98-btn-danger"
                      style={mobileActionBtnStyle()}
                      onClick={testUnauthorizedKick}
                    >
                      Test Unauthorized Kick
                    </button>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      style={mobileActionBtnStyle()}
                      onClick={() => void rotateCurrentChannelEpoch(isLabQueryParam())}
                    >
                      Authorized Mod Epoch Commit
                    </button>
                  </div>
                </Show>
              </div>

              <div
                style={{
                  display: 'flex',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'margin-bottom': '6px',
                  'font-size': isMobileViewport() ? '11px' : '0.74rem',
                }}
              >
                <For each={rbacMembers()}>
                  {(m) => (
                    <span class="nt98-badge">
                      @{m.handle} · {m.role} · L#{m.leaf} · {m.permissionsHex}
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
                      style={{ 'word-break': 'break-word' }}
                    >
                      <span>[{log.atHms}]</span> <strong>[{log.outcome}]</strong>{' '}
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
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'justify-content': 'space-between',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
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
                  style={mobileActionBtnStyle()}
                  onClick={() => void refreshRelayInspect()}
                >
                  Refresh /v1/blind/inspect
                </button>
              </div>

              <Show
                when={relayStatus().mode === 'LIVE' && relayInspect()}
                fallback={
                  <div
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.74rem',
                      color: 'var(--nt98-text-muted)',
                    }}
                  >
                    {relayStatus().mode === 'LIVE'
                      ? 'Click "Refresh /v1/blind/inspect" to query live blind-relay envelope audit...'
                      : 'Connect to the Cloudflare Zero-Knowledge Relay or configure a relay in Network Settings to audit live zero-plaintext envelopes.'}
                  </div>
                }
              >
                {(snap) => (
                  <div
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.74rem',
                      display: 'grid',
                      gap: '6px',
                      'min-width': '0',
                    }}
                  >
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
                        P2P RAM CHUNKS: {snap().p2p_chunks_in_ram ?? 0} (PURGES:{' '}
                        {snap().p2p_purges ?? 0})
                      </span>
                    </div>

                    <div style={{ color: 'var(--nt98-text-muted)', 'word-break': 'break-all' }}>
                      Active 16B Routing Tags ({snap().active_routing_tags.length}):{' '}
                      <code style={{ color: 'var(--nt98-text-silver)', 'word-break': 'break-all' }}>
                        {snap().active_routing_tags.slice(0, 4).join(', ')}
                      </code>
                    </div>

                    <div
                      class="nt98-inspect-table-wrap win98-inset"
                      style={{ 'max-width': '100%', 'overflow-x': 'auto' }}
                    >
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
                                <td>
                                  <code>{row.routing_tag_hex.slice(0, 14)}…</code>
                                </td>
                                <td>
                                  <code>{row.ciphertext_sha256_prefix}</code>
                                </td>
                                <td style={{ color: 'var(--nt98-status-accent)' }}>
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
                  'flex-direction': isMobileViewport() ? 'column' : 'row',
                  'justify-content': 'space-between',
                  'align-items': isMobileViewport() ? 'stretch' : 'center',
                  gap: '6px',
                  'margin-bottom': '6px',
                }}
              >
                <span class="nt98-fieldset-title" style={{ margin: 0 }}>
                  4. KeystrokeDatagramV1 Live Packet Dissector (26B AAD + Stateless Nonce)
                </span>
                <Show when={showLabMutationControls()}>
                  <button
                    type="button"
                    class="win98-btn"
                    style={mobileActionBtnStyle()}
                    onClick={injectStaleOutOfOrderBurst}
                  >
                    Test O(1) Stale Seq Drop
                  </button>
                </Show>
              </div>

              <Show
                when={lastWireDissection()}
                fallback={
                  <div
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.74rem',
                      color: 'var(--nt98-text-muted)',
                    }}
                  >
                    Type in the console or wait for a peer keystroke to inspect live wire bytes...
                  </div>
                }
              >
                {(pkt) => (
                  <div
                    style={{
                      'font-size': isMobileViewport() ? '11px' : '0.74rem',
                      display: 'grid',
                      gap: '3px',
                      'word-break': 'break-word',
                    }}
                  >
                    <div>
                      Magic: <code>{pkt().magic_hex}</code> | Flags: <code>{pkt().flags_hex}</code>{' '}
                      ({pkt().flags_decoded.join(' | ')}) | Wire Bytes:{' '}
                      <strong>{pkt().total_wire_bytes} B</strong>
                    </div>
                    <div>
                      MLS Epoch: <code>{pkt().mls_epoch}</code> | Sender Leaf:{' '}
                      <code>{pkt().sender_leaf}</code> | Monotonic Seq:{' '}
                      <strong style={{ color: 'var(--nt98-status-accent)' }}>
                        #{pkt().monotonic_seq}
                      </strong>{' '}
                      | Cursor: <code>{pkt().cursor_pos}</code> | UTF-8:{' '}
                      <code>{pkt().utf8_len} B</code>
                    </div>
                    <div>
                      12B Stateless Nonce (leaf_u32 || seq_u64):{' '}
                      <code style={{ color: 'var(--nt98-status-warn)', 'word-break': 'break-all' }}>
                        {pkt().nonce_hex}
                      </code>
                    </div>
                    <div>
                      26B Cleartext AAD Header:{' '}
                      <code style={{ color: 'var(--nt98-text-silver)', 'word-break': 'break-all' }}>
                        {pkt().aad_header_hex}
                      </code>
                    </div>
                    <div>
                      Poly1305 16B Auth Tag:{' '}
                      <code
                        style={{ color: 'var(--nt98-status-accent)', 'word-break': 'break-all' }}
                      >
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
              <div
                style={{
                  display: 'flex',
                  gap: '6px',
                  'flex-wrap': 'wrap',
                  'font-size': isMobileViewport() ? '11px' : '0.74rem',
                }}
              >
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
          </div>

          {/* Sticky Bottom Footer Bar (Outside Scrollable .nt98-modal-body) */}
          <div
            class="win98-outset-thin"
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              gap: '8px',
              padding: isMobileViewport() ? '8px 10px' : '7px 12px',
              'background-color': 'var(--nt98-ui-panel)',
              'border-top': '1px solid var(--nt98-ui-bevel-hi)',
              'flex-shrink': '0',
            }}
          >
            <span
              style={{
                'font-size': isMobileViewport() ? '11px' : '0.74rem',
                color: 'var(--nt98-ui-muted)',
              }}
            >
              RFC 9420 MLS + RFC 9605 SFrame Zero-Plaintext Verification
            </span>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={
                isMobileViewport()
                  ? {
                      'min-height': '48px',
                      'min-width': '88px',
                      padding: '8px 16px',
                      'font-weight': '700',
                      'font-size': '14px',
                      'flex-shrink': '0',
                    }
                  : { padding: '0.35rem 0.9rem', 'font-weight': '700', 'font-size': '0.78rem' }
              }
              onClick={() => setCryptoModalOpen(false)}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
};
