import {
  type Component,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { installOrDownloadUpdate } from '../bridge/autoUpdater';
import {
  activeChannel,
  activeNavMode,
  hasAnyServer,
  hoverStatusHint,
  layoutConfig,
  offlineServerMembers,
  onlineServerMembers,
  openSettingsModal,
  poppedOutWindows,
  relayStatus,
  runtimeTelemetry,
  setHoverStatusHint,
  uiScale,
  updateCheckState,
  webrtcStats,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';

export const StatusBar: Component = () => {
  let footerRef: HTMLElement | undefined;
  let presenceCellRef: HTMLDivElement | undefined;
  let presenceTextRef: HTMLSpanElement | undefined;
  let versionCellRef: HTMLDivElement | undefined;
  let versionTextRef: HTMLElement | undefined;

  const [gridTemplateCols, setGridTemplateCols] = createSignal<string | null>(null);

  const relayLabel = () => {
    const st = relayStatus();
    if (st.mode === 'LIVE') {
      const p2p = webrtcStats().connectedPeers;
      return p2p > 0 ? `Cloud Relay Connected · ${p2p} P2P` : 'Cloud Relay Connected';
    }
    return 'Offline / Local Mode';
  };

  const onlineCount = () => onlineServerMembers().length;
  const totalCount = () => onlineServerMembers().length + offlineServerMembers().length;
  const scalePct = () => Math.round(uiScale() * 100);
  const updateCheckResult = updateCheckState;

  const measureSymmetricAlignment = () => {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !footerRef) {
      return;
    }
    const barRect = footerRef.getBoundingClientRect();
    if (barRect.width < 480) {
      if (gridTemplateCols() !== null) setGridTemplateCols(null);
      return;
    }

    const cs = window.getComputedStyle(footerRef);
    const gap = Number.parseFloat(cs.columnGap || cs.gap || '3') || 3;

    // Primary alignment anchors: `#general >` input box left edge & `Send ↵` button right edge
    const startCandidates = Array.from(
      document.querySelectorAll<HTMLElement>('.nt98-workspace [data-status-align-start="true"]'),
    );
    const endCandidates = Array.from(
      document.querySelectorAll<HTMLElement>('.nt98-workspace [data-status-align-end="true"]'),
    );

    const startEl = startCandidates.find((el) => el.getBoundingClientRect().width > 30);
    const endEl = endCandidates.find((el) => el.getBoundingClientRect().width > 16);

    let startX: number | null = null;
    let endX: number | null = null;

    if (startEl && endEl) {
      const sr = startEl.getBoundingClientRect();
      const er = endEl.getBoundingClientRect();
      if (er.right > sr.left + 120) {
        startX = sr.left;
        endX = er.right;
      }
    } else {
      // Fallback when Chat is popped out: align to the middle workspace slot
      const midSlot = document.querySelector<HTMLElement>(
        '.nt98-workspace [data-workspace-slot="middle"]',
      );
      if (midSlot) {
        const mr = midSlot.getBoundingClientRect();
        if (mr.width > 140) {
          startX = mr.left;
          endX = mr.right;
        }
      }
    }

    if (startX === null || endX === null) {
      if (gridTemplateCols() !== null) setGridTemplateCols(null);
      return;
    }

    const leftOffset = startX - barRect.left;
    const midSpan = endX - startX;
    const rightRemain = barRect.right - endX;

    // Measure intrinsic content width for Cell 3 ("1 online / 4") & Cell 5 (Version / Update pill)
    const cellPadX = (() => {
      if (!presenceCellRef) return 18;
      const pcs = window.getComputedStyle(presenceCellRef);
      return (
        (Number.parseFloat(pcs.paddingLeft) || 8) +
        (Number.parseFloat(pcs.paddingRight) || 8) +
        4
      );
    })();

    const rawPresenceW = Math.ceil((presenceTextRef?.scrollWidth ?? 72) + 7 + 6 + cellPadX);
    const rawVersionW = Math.ceil((versionTextRef?.scrollWidth ?? 44) + cellPadX + 4);

    // Full 3-zone symmetric lock:
    // - Cell 2 ("Hover any control...") starts at exact `startX` (`#general >`)
    // - Cell 3 ("1 online / 4") finishes at exact `endX` (`Send ↵`)
    // - Cell 4 + Cell 5 fill from `endX + gap` to `barRect.right`
    if (leftOffset >= 104 + gap && rightRemain >= 128 + gap && midSpan >= 156) {
      const col1 = Math.max(96, leftOffset - gap);
      const col3Min = Math.min(84, Math.floor((midSpan - gap) * 0.36));
      const col3Max = Math.max(col3Min, Math.floor((midSpan - gap) * 0.45));
      const col3 = Math.max(col3Min, Math.min(col3Max, rawPresenceW));
      const col2 = Math.max(56, midSpan - gap - col3);

      const rightSpan = Math.max(120, rightRemain - gap);
      const col5Min = 52;
      const col5Max = Math.max(col5Min, Math.floor((rightSpan - gap) * 0.46));
      const col5 = Math.max(col5Min, Math.min(col5Max, rawVersionW));
      const col4 = Math.max(60, rightSpan - gap - col5);

      const tpl = `${col1.toFixed(2)}px ${col2.toFixed(2)}px ${col3.toFixed(2)}px ${col4.toFixed(2)}px ${col5.toFixed(2)}px`;
      if (gridTemplateCols() !== tpl) setGridTemplateCols(tpl);
      return;
    }

    // Left-anchored fallback (e.g. Right column closed or Home DM view where `Send ↵` is at far right):
    // Still align Cell 2 ("Hover any control...") to `#general >` (`startX`) while keeping right cells unclipped.
    if (leftOffset >= 104 + gap && barRect.right - startX >= 320) {
      const col1 = Math.max(96, leftOffset - gap);
      const tpl = `${col1.toFixed(2)}px minmax(60px, 1.25fr) minmax(76px, 0.7fr) minmax(108px, 1fr) minmax(56px, max-content)`;
      if (gridTemplateCols() !== tpl) setGridTemplateCols(tpl);
      return;
    }

    if (gridTemplateCols() !== null) setGridTemplateCols(null);
  };

  onMount(() => {
    let rafId = 0;
    const scheduleMeasure = () => {
      if (typeof window === 'undefined') return;
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measureSymmetricAlignment();
      });
    };

    let ro: ResizeObserver | null = null;
    const refreshObservedTargets = () => {
      if (!ro || typeof document === 'undefined') return;
      ro.disconnect();
      if (footerRef) ro.observe(footerRef);
      const targets = document.querySelectorAll<HTMLElement>(
        '.nt98-workspace, .nt98-dock-left, .nt98-dock-center, .nt98-dock-right, [data-status-align-start="true"], [data-status-align-end="true"]',
      );
      targets.forEach((el) => ro?.observe(el));
    };

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        measureSymmetricAlignment();
      });
      refreshObservedTargets();
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      const workspaceEl = document.querySelector('.nt98-desktop-body') ?? document.body;
      mo = new MutationObserver(() => {
        refreshObservedTargets();
        scheduleMeasure();
      });
      mo.observe(workspaceEl, { childList: true, subtree: true });
    }

    window.addEventListener('resize', scheduleMeasure);
    measureSymmetricAlignment();
    scheduleMeasure();

    onCleanup(() => {
      if (rafId && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleMeasure);
      ro?.disconnect();
      mo?.disconnect();
    });
  });

  createEffect(() => {
    // Re-measure whenever workspace layout, columns, scale, channel, presence count, or pop-outs change
    void layoutConfig();
    void uiScale();
    void activeNavMode();
    void activeChannel();
    void hasAnyServer();
    void poppedOutWindows();
    void onlineCount();
    void totalCount();
    void updateCheckResult();
    if (typeof window !== 'undefined') {
      measureSymmetricAlignment();
      window.requestAnimationFrame(() => measureSymmetricAlignment());
    }
  });

  const handleInstallReadyUpdate = async (e: MouseEvent) => {
    e.stopPropagation();
    openSettingsModal('updates');
    const info = updateCheckResult();
    if (!info?.updateAvailable) return;
    let feedback: { ok: boolean; verifiedSha256: boolean; actionTaken: string };
    try {
      const res = await installOrDownloadUpdate(info);
      feedback = {
        ok: Boolean(res.ok),
        verifiedSha256: Boolean(res.verifiedSha256),
        actionTaken: res.actionTaken,
      };
    } catch (err) {
      feedback = {
        ok: false,
        verifiedSha256: false,
        actionTaken: err instanceof Error ? err.message : 'Update verification or download failed.',
      };
    }
    if (!feedback.ok) {
      setHoverStatusHint(`Update blocked: ${feedback.actionTaken}`);
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent('nt98:update-install-feedback', { detail: feedback }),
      );
    }
  };

  return (
    <footer
      ref={footerRef}
      class={`nt98-statusbar ${gridTemplateCols() ? 'is-chat-aligned' : ''}`}
      style={
        gridTemplateCols()
          ? { 'grid-template-columns': gridTemplateCols() ?? undefined }
          : undefined
      }
      aria-label="Status Bar"
    >
      {/* 1. Cloud Relay Status */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
        data-testid="nt98-statusbar-relay"
        role="button"
        tabIndex={0}
        onClick={() => openSettingsModal('network')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openSettingsModal('network');
          }
        }}
        data-tip-title="Relay Connection Status"
        data-tip={
          relayStatus().mode === 'LIVE'
            ? `Connected to zero-plaintext relay (${relayStatus().baseUrl ?? 'Cloud Relay'}). Click to open Relay & Network settings.`
            : 'Not connected to a relay right now. Click to open Relay & Network settings.'
        }
      >
        <span
          class={`nt98-dot ${relayStatus().mode === 'LIVE' ? 'is-online' : 'is-warn'}`}
          aria-hidden="true"
        />
        <span class="nt98-ellipsis">{relayLabel()}</span>
      </div>

      {/* 2. Live Hover Hint — starts pixel-exact at `#general >` */}
      <div
        class="nt98-status-cell win98-inset-panel"
        data-testid="nt98-statusbar-hint"
        style={{ color: 'var(--nt98-ui-muted)' }}
      >
        <span class="nt98-ellipsis">{hoverStatusHint()}</span>
      </div>

      {/* 2b. Live Presence Count — finishes pixel-exact at `Send ↵` */}
      <div
        ref={presenceCellRef}
        class="nt98-status-cell win98-inset-panel"
        data-testid="nt98-statusbar-presence"
        data-tip-title="Server Members"
        data-tip={`${onlineCount()} online · ${offlineServerMembers().length} offline (${totalCount()} known members in this server's persistent directory).`}
      >
        <span class={`nt98-dot ${onlineCount() > 0 ? 'is-online' : ''}`} aria-hidden="true" />
        <span ref={presenceTextRef} class="nt98-ellipsis">
          {onlineCount()} online
          {totalCount() > onlineCount() ? ` / ${totalCount()}` : ''}
        </span>
      </div>

      {/* 3. Lightweight RAM / CPU & UI Scale Readout */}
      <div
        class="nt98-status-cell win98-inset-panel nt98-status-clickable"
        data-testid="nt98-statusbar-telemetry"
        role="button"
        tabIndex={0}
        onClick={() => openSettingsModal('gaming')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openSettingsModal('gaming');
          }
        }}
        data-tip-title="Performance Footprint"
        data-tip={`AGORA98 stays ultra-lightweight while gaming (UI Scale: ${scalePct()}%). Click to open Gaming & Performance settings.`}
      >
        <span class="nt98-ellipsis">
          RAM {runtimeTelemetry().rss_memory_mb.toFixed(1)} MB · CPU{' '}
          {runtimeTelemetry().background_cpu_pct.toFixed(2)}%
          {scalePct() !== 100 ? ` · ${scalePct()}%` : ''}
        </span>
      </div>

      {/* 4. Version Pill / mIRC-style Ready Update Install Prompt */}
      <Show
        when={updateCheckResult()?.updateAvailable}
        fallback={
          <div
            ref={versionCellRef}
            class="nt98-status-cell win98-inset-panel nt98-status-clickable nt98-version-pill"
            role="button"
            tabIndex={0}
            onClick={() => openSettingsModal('updates')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openSettingsModal('updates');
              }
            }}
            data-tip-title={`AGORA98 v${APP_VERSION}`}
            data-tip="Click to check for updates or view release notes."
          >
            <span
              ref={versionTextRef}
              class="nt98-ellipsis"
              style={{ color: 'var(--nt98-ui-text)', 'font-weight': '700' }}
            >
              v{APP_VERSION}
            </span>
          </div>
        }
      >
        <div
          ref={versionCellRef}
          class="nt98-status-cell win98-inset-panel"
          data-tip-title={`AGORA98 v${APP_VERSION}`}
          data-tip={`Update v${updateCheckResult()?.latestVersion} ready! Click to verify SHA-256 and install.`}
        >
          <button
            type="button"
            class="win98-btn win98-btn-green nt98-tile-btn nt98-update-pill"
            data-testid="nt98-statusbar-update-install"
            style={{ 'min-width': 0, 'max-width': '100%' }}
            onClick={(e) => void handleInstallReadyUpdate(e)}
            aria-label={`Update v${updateCheckResult()?.latestVersion ?? APP_VERSION} Ready — Install`}
          >
            <span ref={versionTextRef} class="nt98-ellipsis">
              Update v{updateCheckResult()?.latestVersion ?? APP_VERSION} Ready — Install
            </span>
          </button>
        </div>
      </Show>
    </footer>
  );
};
