import { type Component, type JSX, Show } from 'solid-js';
import {
  abortTransferAndVanish,
  acceptIncomingP2pTransfer,
  fastForwardTransfer100Pct,
  isMobileViewport,
  jumpTransferTo98Pct,
  userPrefs,
} from '../state/consoleStore';
import { isTauriRuntime } from '../bridge/tauriIpc';
import type { EphemeralTransferDescriptor } from '../types/nt98';
import { Nt98Icon } from './Nt98Icons';

interface Props {
  transfer: EphemeralTransferDescriptor;
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function phaseLabel(t: EphemeralTransferDescriptor): string {
  switch (t.origin) {
    case 'live-offer':
      return 'Incoming encrypted file offer';
    case 'live-sender':
      return 'Sending directly to peer (P2P)';
    case 'live-receiver':
      return 'Receiving directly from peer (P2P)';
    case 'local-loopback':
      return 'Verifying encrypted chunks locally';
    default:
      return 'Direct zero-cache P2P transfer';
  }
}

function isLabQueryActive(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('lab') === '1';
  } catch {
    return false;
  }
}

export const EphemeralTransferWidget: Component<Props> = (props) => {
  const ratioPct = () =>
    props.transfer.total_bytes > 0
      ? Math.max(0, Math.min(100, (props.transfer.transferred_bytes / props.transfer.total_bytes) * 100))
      : 0;

  const isRealFile = () => Boolean(props.transfer.origin && props.transfer.origin !== 'sim');
  const showLabControls = () => isLabQueryActive() || Boolean(userPrefs().demoBotEnabled);

  const mobileBtnStyle = (): JSX.CSSProperties | undefined =>
    isMobileViewport()
      ? {
          'min-height': 'var(--nt98-mobile-touch-min, 48px)',
          'font-size': '13px',
          flex: '1 1 auto',
          'font-weight': '700',
        }
      : undefined;

  return (
    <div
      class="nt98-p2p-widget nt98-filehub-card win98-outset-thin"
      role="region"
      aria-label={`Direct P2P Transfer ${props.transfer.file_name}`}
      style={{ 'max-width': '100%', 'min-width': '0', overflow: 'hidden' }}
    >
      <div class="nt98-filehub-card-top">
        <div
          style={{
            display: 'inline-flex',
            'align-items': 'center',
            gap: '6px',
            'min-width': '0',
            'flex-wrap': 'wrap',
          }}
        >
          <Nt98Icon name="folder" />
          <strong
            class="nt98-filehub-file"
            title={props.transfer.file_name}
            style={{ 'min-width': '0', 'overflow-wrap': 'anywhere', 'word-break': 'break-word' }}
          >
            {props.transfer.file_name}
          </strong>
          <span class={`nt98-badge ${isRealFile() ? 'nt98-badge-green' : 'nt98-badge-amber'}`}>
            0 B Cloud Cache
          </span>
        </div>

        <span class="nt98-filehub-size">
          {formatByteSize(props.transfer.transferred_bytes)} / {formatByteSize(props.transfer.total_bytes)}
        </span>
      </div>

      <div class="nt98-filehub-phase">
        {phaseLabel(props.transfer)}
        <Show when={props.transfer.sender_handle}> · @{props.transfer.sender_handle}</Show>
      </div>

      <div class="nt98-filehub-bar" aria-label="Transfer progress">
        <div class="nt98-filehub-bar-fill" style={{ width: `${ratioPct().toFixed(1)}%` }} />
        <span class="nt98-filehub-bar-text">{ratioPct().toFixed(1)}%</span>
      </div>

      <div class="nt98-filehub-meta">
        <span>{props.transfer.throughput_mbps.toFixed(1)} MB/s</span>
        <span>
          <Show
            when={props.transfer.total_chunks}
            fallback={`${props.transfer.active_peers} peer(s)`}
          >
            {props.transfer.chunks_done ?? 0}/{props.transfer.total_chunks} chunks
          </Show>
          {(() => {
            const ext = props.transfer as EphemeralTransferDescriptor & { bao_verified?: boolean };
            const isBao =
              Boolean(ext.bao_verified) ||
              (isTauriRuntime() &&
                props.transfer.origin !== 'sim' &&
                Boolean(props.transfer.direct_os_path) &&
                !props.transfer.direct_os_path.startsWith('FileHandle://'));
            return isBao ? ' · BLAKE3 BAO ' : ' · HMAC-SHA256 ';
          })()}
          <code>{props.transfer.blake3_bao_root_hex.slice(0, 12)}…</code>
        </span>
      </div>

      <Show when={props.transfer.status_note}>
        {(note) => <div class="nt98-filehub-note">{note()}</div>}
      </Show>

      <div
        class="nt98-filehub-actions"
        style={
          isMobileViewport()
            ? { display: 'flex', gap: '8px', 'flex-wrap': 'wrap', width: '100%' }
            : undefined
        }
      >
        <Show when={props.transfer.can_accept}>
          <button
            type="button"
            class="win98-btn win98-btn-green"
            style={mobileBtnStyle()}
            onClick={() => void acceptIncomingP2pTransfer(props.transfer.transfer_id)}
            data-tip-title="Accept & Save"
            data-tip="Decrypt and save directly to your device. Finished transfers vanish automatically at 100%."
          >
            Accept &amp; Save
          </button>
        </Show>

        <Show when={showLabControls()}>
          <Show when={props.transfer.origin === 'live-sender' && (props.transfer.chunks_done ?? 0) === 0}>
            <button
              type="button"
              class="win98-btn"
              style={mobileBtnStyle()}
              onClick={() => void fastForwardTransfer100Pct(props.transfer.transfer_id)}
              title="Run immediate local WebCrypto loopback verification & auto-vanish"
            >
              Verify Loopback Now
            </button>
          </Show>

          <Show when={!isRealFile()}>
            <button
              type="button"
              class="win98-btn"
              style={mobileBtnStyle()}
              onClick={() => void jumpTransferTo98Pct(props.transfer.transfer_id)}
              title="Jump to 97.5% in lab benchmark mode"
            >
              Jump 98%
            </button>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              style={mobileBtnStyle()}
              onClick={() => void fastForwardTransfer100Pct(props.transfer.transfer_id)}
              title="Complete 100% now in lab benchmark mode"
            >
              Fast-Forward 100%
            </button>
          </Show>
        </Show>

        <button
          type="button"
          class="win98-btn win98-btn-danger"
          style={mobileBtnStyle()}
          onClick={() => void abortTransferAndVanish(props.transfer.transfer_id)}
          data-tip-title="Cancel Transfer"
          data-tip="Stop this transfer immediately and purge in-flight chunks."
        >
          Cancel
        </button>
      </div>
    </div>
  );
};
