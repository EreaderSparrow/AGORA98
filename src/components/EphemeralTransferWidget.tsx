import { type Component, Show } from 'solid-js';
import {
  abortTransferAndVanish,
  acceptIncomingP2pTransfer,
  fastForwardTransfer100Pct,
  jumpTransferTo98Pct,
} from '../state/consoleStore';
import type { EphemeralTransferDescriptor } from '../types/nt98';

interface Props {
  transfer: EphemeralTransferDescriptor;
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function renderAsciiBar(ratio: number, slots = 28): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * slots);
  const empty = Math.max(0, slots - filled);
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${(clamped * 100).toFixed(1)}%`;
}

export const EphemeralTransferWidget: Component<Props> = (props) => {
  const ratio = () =>
    props.transfer.total_bytes > 0
      ? props.transfer.transferred_bytes / props.transfer.total_bytes
      : 0;

  const isRealFile = () => Boolean(props.transfer.origin && props.transfer.origin !== 'sim');

  return (
    <div
      class="nt98-p2p-widget"
      role="region"
      aria-label={`Ephemeral P2P Swarm ${props.transfer.file_name}`}
    >
      <div class="nt98-p2p-top">
        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap' }}>
          <span class={`nt98-badge ${isRealFile() ? 'nt98-badge-green' : 'nt98-badge-amber'}`}>
            {props.transfer.origin === 'live-offer'
              ? 'INCOMING E2EE P2P OFFER // 0B CACHE'
              : props.transfer.origin === 'live-sender'
                ? 'LIVE E2EE P2P SEED // AUTO-VANISH @ 100%'
                : props.transfer.origin === 'live-receiver'
                  ? 'RECEIVING E2EE P2P STREAM // 0B CACHE'
                  : props.transfer.origin === 'local-loopback'
                    ? 'REAL FILE WEBCRYPTO LOOPBACK // AUTO-VANISH'
                    : 'EPHEMERAL 128GB BENCH // AUTO-VANISH @ 100%'}
          </span>
          <strong style={{ color: 'var(--nt98-text-bright)', 'font-size': '12px' }}>
            {props.transfer.file_name}
          </strong>
          <span style={{ color: 'var(--nt98-accent-green)', 'font-size': '11px' }}>
            ({formatByteSize(props.transfer.transferred_bytes)} / {formatByteSize(props.transfer.total_bytes)})
          </span>
        </div>

        <div style={{ display: 'flex', gap: '4px', 'flex-wrap': 'wrap' }}>
          <Show when={props.transfer.can_accept}>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              onClick={() => void acceptIncomingP2pTransfer(props.transfer.transfer_id)}
              title="Decrypt & stream directly to disk (or browser save) — vanishes automatically at 100%"
            >
              [ACCEPT &amp; SAVE STREAM]
            </button>
          </Show>

          <Show when={props.transfer.origin === 'live-sender' && (props.transfer.chunks_done ?? 0) === 0}>
            <button
              type="button"
              class="win98-btn"
              onClick={() => void fastForwardTransfer100Pct(props.transfer.transfer_id)}
              title="Run immediate local WebCrypto loopback verification & auto-vanish without waiting for remote accept"
            >
              [VERIFY LOOPBACK NOW]
            </button>
          </Show>

          <Show when={!isRealFile()}>
            <button
              type="button"
              class="win98-btn"
              onClick={() => void jumpTransferTo98Pct(props.transfer.transfer_id)}
              title="Jump to 97.5% to watch automatic vanish as transfer crosses 100%"
            >
              [JUMP 98%]
            </button>
            <button
              type="button"
              class="win98-btn win98-btn-green"
              onClick={() => void fastForwardTransfer100Pct(props.transfer.transfer_id)}
              title="Complete 100% now — widget vanishes immediately with zero leftover link"
            >
              [FAST-FORWARD 100%]
            </button>
          </Show>

          <button
            type="button"
            class="win98-btn win98-btn-danger"
            onClick={() => void abortTransferAndVanish(props.transfer.transfer_id)}
            title="Abort seed & purge relay RAM — widget vanishes in 0ms across all connected tabs"
          >
            [ABORT SEED]
          </button>
        </div>
      </div>

      <div class="nt98-p2p-ascii-bar">{renderAsciiBar(ratio())}</div>

      <Show when={props.transfer.status_note}>
        {(note) => (
          <div style={{ 'font-size': '11px', color: 'var(--nt98-accent-amber)' }}>
            &gt; {note()}
          </div>
        )}
      </Show>

      <div class="nt98-p2p-meta-grid">
        <span>
          IO:{' '}
          <strong style={{ color: 'var(--nt98-accent-green)' }}>
            {isRealFile()
              ? 'file.slice -> AES-256-GCM -> /v1/blind/p2p-chunk'
              : 'pread -> iroh QUIC -> pwrite'}
          </strong>
        </span>
        <span>
          App/DB Cache:{' '}
          <strong style={{ color: 'var(--nt98-accent-green)' }}>
            {props.transfer.zero_app_cache ? '0 B (Zero IndexedDB / Disk Cache)' : 'N/A'}
          </strong>
        </span>
        <span>
          Rate:{' '}
          <strong style={{ color: 'var(--nt98-accent-amber)' }}>
            {props.transfer.throughput_mbps.toFixed(1)} MB/s
          </strong>{' '}
          ({props.transfer.active_peers} peers)
        </span>
        <span>
          Bao/SHA-256 Leaf:{' '}
          <code style={{ color: 'var(--nt98-text-silver)' }}>
            {props.transfer.blake3_bao_root_hex.slice(0, 20)}…
          </code>
        </span>
        <span>
          Key: <code>MLS-Exporter(&quot;nt98-p2p-swarm-v1&quot;) E#{props.transfer.mls_epoch}</code>
        </span>
      </div>

      <div style={{ 'font-size': '10px', color: 'var(--nt98-text-dim)' }}>
        Direct Source/Sink: {props.transfer.direct_os_path} (Chunk:{' '}
        {Math.round(props.transfer.chunk_size_bytes / 1024)} KiB verified slice
        {props.transfer.total_chunks
          ? ` | ${props.transfer.chunks_done ?? 0}/${props.transfer.total_chunks} chunks`
          : ''}
        )
      </div>
    </div>
  );
};
