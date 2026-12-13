import { type Component, For, Show } from 'solid-js';
import { ipcStartResizeDragging, isTauriRuntime } from '../bridge/tauriIpc';

type ResizeDir =
  | 'North'
  | 'South'
  | 'East'
  | 'West'
  | 'NorthEast'
  | 'NorthWest'
  | 'SouthEast'
  | 'SouthWest';

const EDGE_GRIPS: ReadonlyArray<{ dir: ResizeDir; cls: string; label: string }> = [
  { dir: 'North', cls: 'nt98-resize-edge is-n', label: 'Resize top edge' },
  { dir: 'South', cls: 'nt98-resize-edge is-s', label: 'Resize bottom edge' },
  { dir: 'East', cls: 'nt98-resize-edge is-e', label: 'Resize right edge' },
  { dir: 'West', cls: 'nt98-resize-edge is-w', label: 'Resize left edge' },
  { dir: 'NorthWest', cls: 'nt98-resize-corner is-nw', label: 'Resize top-left corner' },
  { dir: 'NorthEast', cls: 'nt98-resize-corner is-ne', label: 'Resize top-right corner' },
  { dir: 'SouthWest', cls: 'nt98-resize-corner is-sw', label: 'Resize bottom-left corner' },
  { dir: 'SouthEast', cls: 'nt98-resize-corner is-se', label: 'Resize bottom-right corner' },
];

export const WindowResizeGrips: Component<{ enabled?: boolean }> = (props) => {
  const active = () => (props.enabled ?? true) && isTauriRuntime();

  return (
    <Show when={active()}>
      <div class="nt98-resize-grips" aria-hidden="true">
        <For each={EDGE_GRIPS}>
          {(grip) => (
            <div
              class={grip.cls}
              data-resize-dir={grip.dir}
              title={grip.label}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                void ipcStartResizeDragging(grip.dir);
              }}
            />
          )}
        </For>
      </div>
    </Show>
  );
};
