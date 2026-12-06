import { type Component, For, Show, createSignal } from 'solid-js';
import {
  abortTransferAndVanish,
  acceptIncomingP2pTransfer,
  activeChannel,
  activeDmId,
  dmThreads,
  ephemeralTransfers,
  seedRealLocalFile,
} from '../state/consoleStore';
import type { EphemeralTransferDescriptor } from '../types/nt98';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function phaseLabel(t: EphemeralTransferDescriptor): string {
  switch (t.origin) {
    case 'live-offer':
      return 'Incoming file offer';
    case 'live-sender':
      return 'Sending directly to peer';
    case 'live-receiver':
      return 'Receiving directly from peer';
    case 'local-loopback':
      return 'Verifying encrypted chunks locally';
    default:
      return 'Direct encrypted transfer';
  }
}

/**
 * Dedicated `📁 P2P File Share` panel — available in every Server channel AND every private DM.
 * Files stream directly peer-to-peer (zero cloud storage) and vanish at 100%: this panel
 * intentionally keeps ZERO file history once a transfer finishes.
 */
export const P2pFileHubPanel: Component<{ compact?: boolean }> = (props) => {
  let fileInputRef: HTMLInputElement | undefined;
  const [hovering, setHovering] = createSignal(false);

  const targetLabel = () => {
    const dm = activeDmId();
    if (dm) {
      const th = dmThreads().find((t) => t.id === dm);
      return `Private DM with @${th?.peerHandle ?? 'peer'}`;
    }
    return `#${activeChannel().name}`;
  };

  const pickFile = (file: File | undefined | null) => {
    if (file) void seedRealLocalFile(file);
  };

  const ratioPct = (t: EphemeralTransferDescriptor) =>
    t.total_bytes > 0 ? Math.max(0, Math.min(100, (t.transferred_bytes / t.total_bytes) * 100)) : 0;

  return (
    <section
      class={`nt98-filehub ${props.compact ? 'is-compact' : ''}`}
      aria-label="P2P File Share"
    >
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: 'none' }}
        onChange={(e) => {
          pickFile(e.currentTarget.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      <div class="nt98-filehub-head">
        <strong>📁 P2P File Share</strong>
        <span class="nt98-filehub-target" title={targetLabel()}>
          → {targetLabel()}
        </span>
      </div>

      <div
        class={`nt98-filehub-drop win98-inset ${hovering() ? 'is-hover' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer?.types.includes('Files')) {
            e.preventDefault();
            e.stopPropagation();
            setHovering(true);
          }
        }}
        onDragLeave={() => setHovering(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setHovering(false);
          pickFile(e.dataTransfer?.files?.[0]);
        }}
        data-tip-title="Drop a File Here"
        data-tip="Drag any file from your computer into this box to send it directly to the people here — end-to-end encrypted, with zero cloud storage."
      >
        <div class="nt98-filehub-drop-title">Drag &amp; drop a file here</div>
        <div class="nt98-filehub-drop-sub">
          Direct peer-to-peer · encrypted · nothing is stored on any server
        </div>
        <button
          type="button"
          class="win98-btn win98-btn-primary"
          onClick={() => fileInputRef?.click()}
          data-tip-title="Select File to Send"
          data-tip="Pick a file on your computer. It streams straight to the other person (Direct P2P) and vanishes from this list the moment it finishes."
        >
          [Select File to Send (Direct P2P)]
        </button>
      </div>

      <div class="nt98-filehub-list" role="list" aria-label="Active file transfers">
        <Show
          when={ephemeralTransfers().length > 0}
          fallback={
            <div class="nt98-filehub-empty">
              No active transfers. Finished transfers vanish instantly — no file history is ever kept.
            </div>
          }
        >
          <For each={ephemeralTransfers()}>
            {(t) => (
              <div class="nt98-filehub-card win98-outset-thin" role="listitem">
                <div class="nt98-filehub-card-top">
                  <strong class="nt98-filehub-file" title={t.file_name}>
                    {t.file_name}
                  </strong>
                  <span class="nt98-filehub-size">
                    {formatBytes(t.transferred_bytes)} / {formatBytes(t.total_bytes)}
                  </span>
                </div>
                <div class="nt98-filehub-phase">
                  {phaseLabel(t)}
                  <Show when={t.sender_handle}> · @{t.sender_handle}</Show>
                </div>
                <div class="nt98-filehub-bar" aria-label="Transfer progress">
                  <div class="nt98-filehub-bar-fill" style={{ width: `${ratioPct(t).toFixed(1)}%` }} />
                  <span class="nt98-filehub-bar-text">{ratioPct(t).toFixed(1)}%</span>
                </div>
                <div class="nt98-filehub-meta">
                  <span>{t.throughput_mbps.toFixed(1)} MB/s</span>
                  <span>
                    {t.chunks_done ?? 0}/{t.total_chunks ?? '?'} chunks
                  </span>
                </div>
                <Show when={t.status_note}>
                  <div class="nt98-filehub-note">{t.status_note}</div>
                </Show>
                <div class="nt98-filehub-actions">
                  <Show when={t.can_accept}>
                    <button
                      type="button"
                      class="win98-btn win98-btn-green"
                      onClick={() => void acceptIncomingP2pTransfer(t.transfer_id)}
                      data-tip-title="Accept & Save"
                      data-tip="Choose where to save the file. It is decrypted and verified chunk by chunk as it arrives."
                    >
                      [Accept &amp; Save]
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="win98-btn win98-btn-danger"
                    onClick={() => void abortTransferAndVanish(t.transfer_id)}
                    data-tip-title="Cancel Transfer"
                    data-tip="Stop this transfer now. It disappears immediately for everyone and leaves nothing behind."
                  >
                    [Cancel]
                  </button>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>
    </section>
  );
};
