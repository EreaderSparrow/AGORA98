import {
  type Component,
  For,
  type JSX,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js';
import { installOrDownloadUpdate } from '../bridge/autoUpdater';
import {
  activeChannel,
  activeNavMode,
  activeServerRelaySlotStatus,
  hasAnyServer,
  hoverStatusHint,
  layoutConfig,
  normalizeColumnOrder,
  offlineServerMembers,
  onlineServerMembers,
  openSettingsModal,
  poppedOutWindows,
  relayPoolStatuses,
  runtimeTelemetry,
  setHoverStatusHint,
  socialRelaySlotStatus,
  uiScale,
  updateCheckState,
  webrtcStats,
} from '../state/consoleStore';
import { APP_VERSION } from '../types/nt98';
import {
  type ColumnLockedStatusBarInput,
  type StatusBarLockedSegment,
  type StatusBarMeasuredBox,
  type StatusBarZoneId,
  computeColumnLockedStatusBarGeometry,
} from './livePreviewAndStatusBarHelper';

export {
  type ColumnLockedStatusBarInput,
  type StatusBarLockedSegment,
  type StatusBarMeasuredBox,
  type StatusBarZoneId,
  computeColumnLockedStatusBarGeometry,
};

function queryVisibleZoneElement(zone: StatusBarZoneId): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (zone === 'guild') {
    const guildEl =
      document.querySelector<HTMLElement>('.nt98-desktop-body [data-workspace-part="guild"]') ??
      document.querySelector<HTMLElement>('.nt98-guild-rail');
    return guildEl && guildEl.getBoundingClientRect().width > 0.5 ? guildEl : null;
  }
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(`.nt98-workspace [data-workspace-part="${zone}"]`),
  );
  for (const el of candidates) {
    // Collapsed 20px expander buttons should not collapse StatusBar telemetry into `%`
    if (el.classList.contains('nt98-dock-expander')) continue;
    if (el.getBoundingClientRect().width > 0.5) {
      return el;
    }
  }
  // Secondary anchor fallback inside part2 (`[data-status-align-start="true"]` / `[data-status-align-end="true"]`)
  if (zone === 'part2') {
    const startEl = document.querySelector<HTMLElement>(
      '.nt98-workspace [data-status-align-start="true"]',
    );
    const endEl = document.querySelector<HTMLElement>(
      '.nt98-workspace [data-status-align-end="true"]',
    );
    if (startEl && endEl) {
      return startEl.closest<HTMLElement>('.nt98-dock-center') ?? startEl;
    }
  }
  return null;
}

export const StatusBar: Component = () => {
  let footerRef: HTMLElement | undefined;

  const [lockedSegments, setLockedSegments] = createSignal<StatusBarLockedSegment[] | null>(null);

  const activeViewRelayLive = () =>
    activeNavMode() === 'server' && hasAnyServer()
      ? activeServerRelaySlotStatus().mode === 'LIVE'
      : socialRelaySlotStatus().mode === 'LIVE';

  const relayLabel = () => {
    const p2p = webrtcStats().connectedPeers;
    const p2pSuffix = p2p > 0 ? ` · ${p2p} P2P` : '';
    if (activeNavMode() === 'server' && hasAnyServer()) {
      const srvSt = activeServerRelaySlotStatus();
      const socSt = socialRelaySlotStatus();
      if (srvSt.role === 'server') {
        const srvPart = srvSt.mode === 'LIVE' ? 'Host Relay LIVE' : 'Host Offline';
        const socPart = socSt.mode === 'LIVE' ? 'Social LIVE' : 'Social Standby';
        return `${srvPart} · ${socPart}${p2pSuffix}`;
      }
      return srvSt.mode === 'LIVE' ? `Relay LIVE${p2pSuffix}` : `Offline / Local Mode${p2pSuffix}`;
    }
    const soc = socialRelaySlotStatus();
    return soc.mode === 'LIVE' ? `Social Relay LIVE${p2pSuffix}` : `Offline / Local Mode${p2pSuffix}`;
  };

  const relayTooltipText = () => {
    const pool = relayPoolStatuses();
    const summary = pool
      .map((s) => `${s.role === 'social' ? 'Social' : 'Server'} (${s.relayUrl}): ${s.mode}`)
      .join(' | ');
    return summary
      ? `${relayLabel()} — Multi-Relay Pool: ${summary}. Click to open Relay & Network settings.`
      : `${relayLabel()} — Click to open Relay & Network settings.`;
  };

  const onlineCount = () => onlineServerMembers().length;
  const totalCount = () => onlineServerMembers().length + offlineServerMembers().length;
  const scalePct = () => Math.round(uiScale() * 100);
  const updateCheckResult = updateCheckState;

  const telemetryText = () =>
    `RAM ${runtimeTelemetry().rss_memory_mb.toFixed(1)} MB · CPU ${runtimeTelemetry().background_cpu_pct.toFixed(2)}% · ${scalePct()}%`;

  const fallbackZoneOrder = createMemo<StatusBarZoneId[]>(() => [
    'guild',
    ...normalizeColumnOrder(layoutConfig().columnOrder),
  ]);

  const orderedZoneIds = createMemo<StatusBarZoneId[]>(() => {
    const segs = lockedSegments();
    if (!segs || segs.length === 0) return fallbackZoneOrder();
    return segs.map((s) => s.zone);
  });

  const segmentFor = (zone: StatusBarZoneId): StatusBarLockedSegment | undefined =>
    lockedSegments()?.find((s) => s.zone === zone);

  const measureColumnAlignment = () => {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !footerRef) {
      return;
    }
    const barRect = footerRef.getBoundingClientRect();
    const cs = window.getComputedStyle(footerRef);
    const gap = Number.parseFloat(cs.columnGap || cs.gap || '3') || 3;

    const boxOf = (el: HTMLElement | null): StatusBarMeasuredBox | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 ? { left: r.left, width: r.width } : null;
    };

    const next = computeColumnLockedStatusBarGeometry({
      bar: { left: barRect.left, width: barRect.width },
      guild: boxOf(queryVisibleZoneElement('guild')),
      part1: boxOf(queryVisibleZoneElement('part1')),
      part2: boxOf(queryVisibleZoneElement('part2')),
      part3: boxOf(queryVisibleZoneElement('part3')),
      fallbackColumnOrder: normalizeColumnOrder(layoutConfig().columnOrder),
      gapPx: gap,
    });

    const prev = lockedSegments();
    const same =
      prev === null && next === null
        ? true
        : prev !== null &&
          next !== null &&
          prev.length === next.length &&
          prev.every(
            (p, idx) =>
              p.zone === next[idx].zone &&
              Math.abs(p.left - next[idx].left) < 0.25 &&
              Math.abs(p.width - next[idx].width) < 0.25 &&
              p.compact === next[idx].compact &&
              p.veryNarrow === next[idx].veryNarrow,
          );
    if (!same) {
      setLockedSegments(next);
    }
  };

  onMount(() => {
    let rafId = 0;
    const scheduleMeasure = () => {
      if (typeof window === 'undefined') return;
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        measureColumnAlignment();
      });
    };

    let ro: ResizeObserver | null = null;
    const observedTargets = new Set<HTMLElement>();
    const refreshObservedTargets = () => {
      if (!ro || typeof document === 'undefined') return;
      const nextTargets = new Set<HTMLElement>();
      if (footerRef) nextTargets.add(footerRef);
      const queried = document.querySelectorAll<HTMLElement>(
        '.nt98-desktop-body, .nt98-guild-rail, .nt98-workspace, [data-workspace-part], .nt98-dock-left, .nt98-dock-center, .nt98-dock-right',
      );
      queried.forEach((el) => nextTargets.add(el));
      let changed = false;
      for (const el of observedTargets) {
        if (!nextTargets.has(el)) {
          ro.unobserve(el);
          observedTargets.delete(el);
          changed = true;
        }
      }
      for (const el of nextTargets) {
        if (!observedTargets.has(el)) {
          ro.observe(el);
          observedTargets.add(el);
          changed = true;
        }
      }
      if (changed) scheduleMeasure();
    };

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        measureColumnAlignment();
      });
      refreshObservedTargets();
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      const workspaceEl = document.querySelector('.nt98-desktop-body') ?? document.body;
      mo = new MutationObserver((records) => {
        let structuralChange = false;
        for (const rec of records) {
          if (rec.type === 'attributes') {
            structuralChange = true;
            break;
          }
          if (rec.type === 'childList') {
            const target = rec.target as HTMLElement | null;
            if (
              target &&
              (target.classList?.contains('nt98-desktop-body') ||
                target.classList?.contains('nt98-workspace') ||
                target.classList?.contains('nt98-home-hub'))
            ) {
              structuralChange = true;
              break;
            }
          }
        }
        if (structuralChange) {
          refreshObservedTargets();
          scheduleMeasure();
        }
      });
      mo.observe(workspaceEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-column-order', 'data-workspace-part'],
      });
    }

    window.addEventListener('resize', scheduleMeasure);
    measureColumnAlignment();
    scheduleMeasure();

    onCleanup(() => {
      if (rafId && typeof window !== 'undefined') window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleMeasure);
      ro?.disconnect();
      mo?.disconnect();
    });
  });

  createEffect(() => {
    // Re-measure whenever workspace layout, columnOrder, scale, nav mode, channel, presence count, or pop-outs change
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
      measureColumnAlignment();
      window.requestAnimationFrame(() => measureColumnAlignment());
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
      (
        window as unknown as {
          __NT98_LAST_UPDATE_INSTALL_FEEDBACK__?: typeof feedback;
        }
      ).__NT98_LAST_UPDATE_INSTALL_FEEDBACK__ = feedback;
      window.dispatchEvent(
        new CustomEvent('nt98:update-install-feedback', { detail: feedback }),
      );
    }
  };

  const zoneWrapperStyle = (zone: StatusBarZoneId): JSX.CSSProperties | undefined => {
    const seg = segmentFor(zone);
    if (!seg) return undefined;
    return {
      position: 'absolute',
      top: '0px',
      bottom: '0px',
      left: `${seg.left}px`,
      width: `${seg.width}px`,
    };
  };

  const renderZoneContent = (zone: StatusBarZoneId) => {
    const seg = () => segmentFor(zone);

    if (zone === 'guild') {
      return (
        <Show
          when={updateCheckResult()?.updateAvailable}
          fallback={
            <div
              class={`nt98-status-cell win98-inset-panel nt98-status-clickable nt98-version-pill is-guild-zone ${
                seg()?.veryNarrow ? 'is-very-narrow' : ''
              }`}
              data-statusbar-zone="guild"
              data-testid="nt98-statusbar-version"
              style={zoneWrapperStyle('guild')}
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
                class="nt98-ellipsis"
                style={{ color: 'var(--nt98-ui-text)', 'font-weight': '700' }}
              >
                v{APP_VERSION}
              </span>
            </div>
          }
        >
          <div
            class={`nt98-status-cell win98-inset-panel is-guild-zone ${
              seg()?.veryNarrow ? 'is-very-narrow' : ''
            }`}
            data-statusbar-zone="guild"
            data-testid="nt98-statusbar-version"
            style={zoneWrapperStyle('guild')}
            data-tip-title={`AGORA98 v${APP_VERSION}`}
            data-tip={`Update v${updateCheckResult()?.latestVersion} Ready — Install! Click to verify SHA-256 and install.`}
          >
            <button
              type="button"
              class="win98-btn win98-btn-green nt98-tile-btn nt98-update-pill"
              data-testid="nt98-statusbar-update-install"
              aria-label={`Update v${updateCheckResult()?.latestVersion} Ready — Install`}
              style={{
                'min-width': 0,
                'max-width': '100%',
                padding: (seg()?.width ?? 56) >= 132 ? '1px 4px' : '0 2px',
                'font-size': (seg()?.width ?? 56) >= 132 ? undefined : '0.58rem',
              }}
              onClick={(e) => void handleInstallReadyUpdate(e)}
            >
              <span class="nt98-ellipsis">
                {(seg()?.width ?? 56) >= 132
                  ? `[Update v${updateCheckResult()?.latestVersion} Ready — Install]`
                  : `↑v${updateCheckResult()?.latestVersion}`}
              </span>
            </button>
          </div>
        </Show>
      );
    }

    if (zone === 'part1') {
      return (
        <div
          class={`nt98-status-cell win98-inset-panel nt98-status-clickable ${
            seg()?.compact ? 'is-compact-zone' : ''
          } ${seg()?.veryNarrow ? 'is-very-narrow' : ''}`}
          data-statusbar-zone="part1"
          data-testid="nt98-statusbar-relay"
          style={zoneWrapperStyle('part1')}
          role="button"
          tabIndex={0}
          aria-label={relayLabel()}
          onClick={() => openSettingsModal('network')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openSettingsModal('network');
            }
          }}
          data-tip-title="Multi-Relay Pool Status"
          data-tip={relayTooltipText()}
        >
          <span
            class={`nt98-dot ${activeViewRelayLive() ? 'is-online' : 'is-warn'}`}
            aria-hidden="true"
          />
          <Show when={!seg()?.veryNarrow}>
            <span class="nt98-ellipsis">{relayLabel()}</span>
          </Show>
        </div>
      );
    }

    if (zone === 'part2') {
      return (
        <div
          class="nt98-statusbar-part2-group"
          data-statusbar-zone="part2"
          data-testid="nt98-statusbar-part2-group"
          style={zoneWrapperStyle('part2')}
        >
          <div
            class="nt98-status-cell win98-inset-panel nt98-statusbar-hint-cell"
            data-testid="nt98-statusbar-hint"
            style={{ color: 'var(--nt98-ui-muted)' }}
            data-tip-title="Console Status Hint"
            data-tip={hoverStatusHint()}
          >
            <span class="nt98-ellipsis">{hoverStatusHint()}</span>
          </div>

          <div
            class="nt98-status-cell win98-inset-panel nt98-statusbar-presence-cell"
            data-testid="nt98-statusbar-presence"
            data-tip-title="Server Members"
            data-tip={`${onlineCount()} online · ${offlineServerMembers().length} offline (${totalCount()} known members in this server's persistent directory).`}
          >
            <span class={`nt98-dot ${onlineCount() > 0 ? 'is-online' : ''}`} aria-hidden="true" />
            <span class="nt98-ellipsis">
              {onlineCount()} online
              {totalCount() > onlineCount() ? ` / ${totalCount()}` : ''}
            </span>
          </div>
        </div>
      );
    }

    // zone === 'part3': RAM / CPU telemetry + UI Scale (%)
    return (
      <div
        class={`nt98-status-cell win98-inset-panel nt98-status-clickable ${
          seg()?.compact ? 'is-compact-zone' : ''
        } ${seg()?.veryNarrow ? 'is-very-narrow' : ''}`}
        data-statusbar-zone="part3"
        data-testid="nt98-statusbar-telemetry"
        style={zoneWrapperStyle('part3')}
        role="button"
        tabIndex={0}
        aria-label={telemetryText()}
        onClick={() => openSettingsModal('gaming')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openSettingsModal('gaming');
          }
        }}
        data-tip-title="Performance Footprint"
        data-tip={`${telemetryText()} — AGORA98 stays ultra-lightweight while gaming. Click to open Gaming & Performance settings.`}
      >
        <Show
          when={!seg()?.veryNarrow}
          fallback={
            <span
              class="nt98-ellipsis"
              style={{ 'font-size': '0.58rem', color: 'var(--nt98-ui-muted)' }}
            >
              {scalePct()}%
            </span>
          }
        >
          <span class="nt98-ellipsis">{telemetryText()}</span>
        </Show>
      </div>
    );
  };

  return (
    <footer
      ref={footerRef}
      class={`nt98-statusbar ${lockedSegments() ? 'is-column-locked is-chat-aligned' : ''}`}
      data-zone-order={orderedZoneIds().join(',')}
      aria-label="Status Bar"
    >
      <For each={orderedZoneIds()}>{(zone) => renderZoneContent(zone)}</For>
    </footer>
  );
};
