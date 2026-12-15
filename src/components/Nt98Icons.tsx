/* ==========================================================================
   NT98 / AGORA98 — Crisp Win98 Monochrome Vector Icons & Shared UI Constants
   - Replaces OS-dependent color emojis with theme-aware currentColor SVGs
   - Obeys 0px corner geometry & ui-ux-pro-max icon-context-accessibility:
     * Decorative beside text (default): aria-hidden="true" focusable="false"
     * Standalone meaningful (when `label` provided): role="img" aria-label={label}
   ========================================================================== */

import { type Component, type JSX, Match, Switch } from 'solid-js';

export type Nt98IconName =
  | 'users'
  | 'user'
  | 'user-plus'
  | 'chat'
  | 'server'
  | 'monitor'
  | 'monitor-live'
  | 'phone'
  | 'phone-off'
  | 'video'
  | 'video-off'
  | 'mic'
  | 'mic-off'
  | 'speaker'
  | 'speaker-off'
  | 'folder'
  | 'paperclip'
  | 'settings'
  | 'lock'
  | 'link'
  | 'flip'
  | 'popout'
  | 'pin'
  | 'ghost'
  | 'bell'
  | 'bell-off'
  | 'maximize'
  | 'minimize'
  | 'rotate'
  | 'check'
  | 'x'
  | 'chevron-down'
  | 'chevron-up'
  | 'chevron-left'
  | 'chevron-right'
  | 'plus'
  | 'window'
  | 'dock-return'
  | 'volume-sliders';

export interface Nt98IconProps {
  name: Nt98IconName;
  size?: number | string;
  /** Provide ONLY when the icon stands alone without visible text or button aria-label */
  label?: string;
  class?: string;
  style?: JSX.CSSProperties;
}

export const NT98_AVATAR_SWATCHES: ReadonlyArray<{
  readonly hex: string;
  readonly name: string;
}> = [
  { hex: '#2bd968', name: 'Phosphor Green' },
  { hex: '#58d1eb', name: 'Terminal Cyan' },
  { hex: '#e6b450', name: 'CRT Amber' },
  { hex: '#dedede', name: 'Win98 Silver' },
  { hex: '#c792ea', name: 'Arcade Violet' },
  { hex: '#ff7a7a', name: 'Coral Red' },
  { hex: '#38c6d9', name: 'Slate Teal' },
  { hex: '#8c7ae6', name: 'Indigo' },
] as const;

import type { FixedStreamPresetSpec } from '../types/nt98';

/**
 * Exact 6 fixed, locked NT98 screen-stream presets (zero downscaling, zero FPS drop):
 * 16:9 + 21:9 ultrawide tiers spanning 720p@120Hz, 1080p@60Hz, and 1440p@30fps.
 */
export const NT98_SCREEN_RES_PRESETS: ReadonlyArray<FixedStreamPresetSpec> = [
  {
    id: '720p120',
    label: '720p · 120Hz',
    sub: '1280×720 · 120fps',
    aspect: '16:9',
    w: 1280,
    h: 720,
    fps: 120,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '1680x720p120',
    label: '720p UW · 120Hz',
    sub: '1680×720 · 120fps',
    aspect: '21:9',
    w: 1680,
    h: 720,
    fps: 120,
    targetBitrateKbps: 10000,
    maxBitrateKbps: 16000,
  },
  {
    id: '1080p60',
    label: '1080p · 60Hz',
    sub: '1920×1080 · 60fps',
    aspect: '16:9',
    w: 1920,
    h: 1080,
    fps: 60,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '2560x1080p60',
    label: '1080p UW · 60Hz',
    sub: '2560×1080 · 60fps',
    aspect: '21:9',
    w: 2560,
    h: 1080,
    fps: 60,
    targetBitrateKbps: 10000,
    maxBitrateKbps: 16000,
  },
  {
    id: '1440p30',
    label: '1440p · 30fps',
    sub: '2560×1440 · 30fps',
    aspect: '16:9',
    w: 2560,
    h: 1440,
    fps: 30,
    targetBitrateKbps: 9000,
    maxBitrateKbps: 15000,
  },
  {
    id: '3440x1440p30',
    label: '1440p UW · 30fps',
    sub: '3440×1440 · 30fps',
    aspect: '21:9',
    w: 3440,
    h: 1440,
    fps: 30,
    targetBitrateKbps: 11000,
    maxBitrateKbps: 18000,
  },
] as const;

export function resolveFixedStreamPreset(
  width: number,
  height: number,
  _fps?: number,
): FixedStreamPresetSpec {
  const exact = NT98_SCREEN_RES_PRESETS.find((p) => p.w === width && p.h === height);
  if (exact) return exact;
  // Snap any legacy/custom dimensions to the closest fixed preset by area & aspect ratio
  const targetW = Math.max(1, Number(width) || 1920);
  const targetH = Math.max(1, Number(height) || 1080);
  const targetAspect = targetW / targetH;
  const targetPixels = targetW * targetH;
  let best = NT98_SCREEN_RES_PRESETS[2]; // default 1920x1080@60
  let bestScore = Number.POSITIVE_INFINITY;
  for (const preset of NT98_SCREEN_RES_PRESETS) {
    const pAspect = preset.w / preset.h;
    const pPixels = preset.w * preset.h;
    const score =
      Math.abs(Math.log(pPixels / targetPixels)) * 2.0 +
      Math.abs(pAspect - targetAspect) * 1.5;
    if (score < bestScore) {
      bestScore = score;
      best = preset;
    }
  }
  return best;
}

export const Nt98Icon: Component<Nt98IconProps> = (props) => {
  const sz = () => props.size ?? '1em';

  return (
    <svg
      width={sz()}
      height={sz()}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="square"
      stroke-linejoin="miter"
      class={props.class ? `nt98-svg-icon ${props.class}` : 'nt98-svg-icon'}
      role={props.label ? 'img' : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : 'true'}
      style={{
        display: 'inline-block',
        'vertical-align': '-0.16em',
        'flex-shrink': '0',
        ...props.style,
      }}
    >
      <Switch>
        <Match when={props.name === 'users'}>
          <rect x="2.5" y="3" width="4.5" height="4.5" />
          <path d="M1.5 13.5v-2.2h6.5v2.2" />
          <rect x="9.5" y="3.8" width="3.8" height="3.8" />
          <path d="M9.5 13.5v-1.8h5v1.8" />
        </Match>

        <Match when={props.name === 'user'}>
          <rect x="5.25" y="2.5" width="5.5" height="5.5" />
          <path d="M3 13.5v-2.5h10v2.5" />
        </Match>

        <Match when={props.name === 'user-plus'}>
          <rect x="3.5" y="2.5" width="5" height="5" />
          <path d="M1.5 13.5v-2.5h9v2.5" />
          <path d="M13 5.5v4M11 7.5h4" />
        </Match>

        <Match when={props.name === 'chat'}>
          <path d="M2 3h12v8H6l-3 2.5V11H2V3z" />
          <path d="M5 6.2h6M5 8.5h4" />
        </Match>

        <Match when={props.name === 'server'}>
          <rect x="2" y="2.5" width="12" height="4.5" />
          <rect x="2" y="9" width="12" height="4.5" />
          <rect x="4" y="4.2" width="1.2" height="1.2" fill="currentColor" stroke="none" />
          <rect x="4" y="10.7" width="1.2" height="1.2" fill="currentColor" stroke="none" />
          <path d="M7.5 4.8h4.5M7.5 11.2h4.5" />
        </Match>

        <Match when={props.name === 'monitor'}>
          <rect x="1.8" y="2.5" width="12.4" height="8.5" />
          <path d="M5.5 13.5h5M8 11v2.5" />
        </Match>

        <Match when={props.name === 'monitor-live'}>
          <rect x="1.8" y="2.5" width="12.4" height="8.5" />
          <rect x="6.2" y="5" width="3.6" height="3.6" fill="currentColor" stroke="none" />
          <path d="M5.5 13.5h5M8 11v2.5" />
        </Match>

        <Match when={props.name === 'phone'}>
          <path d="M3 2.5h3l1.2 3-1.8 1.4c.9 1.6 2.1 2.8 3.7 3.7l1.4-1.8 3 1.2v3H11C6.2 13 3 9.8 3 5V2.5z" />
        </Match>

        <Match when={props.name === 'phone-off'}>
          <path d="M2 8.5c2.2-2.2 9.8-2.2 12 0v2.8h-3l-1-2H6l-1 2H2V8.5z" />
          <path d="M3 3l10 10" />
        </Match>

        <Match when={props.name === 'video'}>
          <rect x="1.8" y="4" width="8.7" height="8" />
          <path d="M10.5 6.5l3.7-2v7l-3.7-2v-3z" />
        </Match>

        <Match when={props.name === 'video-off'}>
          <rect x="1.8" y="4" width="8.7" height="8" />
          <path d="M10.5 6.5l3.7-2v7l-3.7-2v-3z" />
          <path d="M2 2l12 12" />
        </Match>

        <Match when={props.name === 'mic'}>
          <rect x="6" y="2" width="4" height="6.8" />
          <path d="M3.8 7.5v1.3h8.4V7.5M8 8.8v4.7M5.5 13.5h5" />
        </Match>

        <Match when={props.name === 'mic-off'}>
          <rect x="6" y="2" width="4" height="6.8" />
          <path d="M3.8 7.5v1.3h8.4V7.5M8 8.8v4.7M5.5 13.5h5" />
          <path d="M2.5 2.5l11 11" />
        </Match>

        <Match when={props.name === 'speaker'}>
          <path d="M2.5 6h2.8L9 3v10L5.3 10H2.5V6z" />
          <path d="M11.5 5.5v5M13.5 4v8" />
        </Match>

        <Match when={props.name === 'speaker-off'}>
          <path d="M2.5 6h2.8L9 3v10L5.3 10H2.5V6z" />
          <path d="M11 6l3 4M14 6l-3 4" />
        </Match>

        <Match when={props.name === 'folder'}>
          <path d="M2 3.5h4.2l1.3 1.5H14v8H2V3.5z" />
        </Match>

        <Match when={props.name === 'paperclip'}>
          <path d="M10.5 4.5v6.5H5.5V3h6.5v9.5H4V5" />
        </Match>

        <Match when={props.name === 'settings'}>
          <rect x="6" y="6" width="4" height="4" />
          <path d="M8 1.8v2.2M8 12v2.2M1.8 8H4M12 8h2.2M3.6 3.6l1.6 1.6M10.8 10.8l1.6 1.6M12.4 3.6l-1.6 1.6M5.2 10.8l-1.6 1.6" />
        </Match>

        <Match when={props.name === 'lock'}>
          <rect x="3.2" y="7" width="9.6" height="6.5" />
          <path d="M5.2 7V4.2h5.6V7" />
          <rect x="7.3" y="9.5" width="1.4" height="2" fill="currentColor" stroke="none" />
        </Match>

        <Match when={props.name === 'link'}>
          <path d="M6.5 9.5l3-3M5.8 11.8H3.2V6.8h3M10.2 4.2h2.6v5h-3" />
        </Match>

        <Match when={props.name === 'flip'}>
          <path d="M3 5.5h9.5l-2-2M13 10.5H3.5l2 2" />
        </Match>

        <Match when={props.name === 'popout'}>
          <path d="M6.5 3H3v10h10V9.5M9.5 3H13v3.5M13 3L7.5 8.5" />
        </Match>

        <Match when={props.name === 'pin'}>
          <path d="M5 2.5h6v3l1.5 2v1H3.5v-1L5 5.5v-3zM8 8.5v5" />
        </Match>

        <Match when={props.name === 'ghost'}>
          <path d="M3.5 13.5V3.5h9v10l-2.2-1.6L8 13.5l-2.3-1.6-2.2 1.6z" />
          <rect x="5.5" y="6" width="1.4" height="1.4" fill="currentColor" stroke="none" />
          <rect x="9.1" y="6" width="1.4" height="1.4" fill="currentColor" stroke="none" />
        </Match>

        <Match when={props.name === 'bell'}>
          <path d="M4.2 6.2V4.5h7.6v1.7l1.4 4.3v1H2.8v-1l1.4-4.3z" />
          <path d="M6.5 13.5h3M8 2v2.5" />
        </Match>

        <Match when={props.name === 'bell-off'}>
          <path d="M4.2 6.2V4.5h7.6v1.7l1.4 4.3v1H2.8v-1l1.4-4.3z" />
          <path d="M6.5 13.5h3M2.5 2.5l11 11" />
        </Match>

        <Match when={props.name === 'maximize'}>
          <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
        </Match>

        <Match when={props.name === 'minimize'}>
          <path d="M6 2.5v3.5H2.5M10 2.5v3.5h3.5M10 13.5V10h3.5M6 13.5V10H2.5" />
        </Match>

        <Match when={props.name === 'rotate'}>
          <path d="M3 8V4h8.5l-2-2M13 8v4H4.5l2 2" />
        </Match>

        <Match when={props.name === 'check'}>
          <path d="M2.8 8.5l3.4 3.4 7-7.2" />
        </Match>

        <Match when={props.name === 'x'}>
          <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
        </Match>

        <Match when={props.name === 'chevron-down'}>
          <path d="M4 6l4 4 4-4" />
        </Match>

        <Match when={props.name === 'chevron-up'}>
          <path d="M4 10l4-4 4 4" />
        </Match>

        <Match when={props.name === 'chevron-left'}>
          <path d="M10 4L6 8l4 4" />
        </Match>

        <Match when={props.name === 'chevron-right'}>
          <path d="M6 4l4 4-4 4" />
        </Match>

        <Match when={props.name === 'plus'}>
          <path d="M8 3v10M3 8h10" />
        </Match>

        <Match when={props.name === 'window'}>
          <rect x="2" y="3" width="12" height="10" />
          <path d="M2 6h12" />
        </Match>

        <Match when={props.name === 'dock-return'}>
          <path d="M12.5 3.5v6h-6M12.5 9.5L4 3.5" />
          <path d="M3 13.5h10" />
        </Match>

        <Match when={props.name === 'volume-sliders'}>
          <path d="M3 3v10M8 3v10M13 3v10" />
          <rect x="1.5" y="9" width="3" height="2" fill="currentColor" stroke="none" />
          <rect x="6.5" y="4.5" width="3" height="2" fill="currentColor" stroke="none" />
          <rect x="11.5" y="7" width="3" height="2" fill="currentColor" stroke="none" />
        </Match>
      </Switch>
    </svg>
  );
};
