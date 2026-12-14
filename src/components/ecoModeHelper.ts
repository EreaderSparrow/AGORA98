import { createSignal } from 'solid-js';
import * as consoleStore from '../state/consoleStore';

export type EcoModePreference = 'auto' | 'on' | 'off';

const ECO_PREF_STORAGE_KEY = 'nt98.eco_mode.v1';

interface StoreEcoBridge {
  ecoLowRamMode?: () => boolean;
  ecoModePreference?: () => EcoModePreference;
  setEcoModePreference?: (pref: EcoModePreference) => void;
}

const storeBridge = consoleStore as unknown as StoreEcoBridge;

function detectHardwareEcoDefault(): boolean {
  if (typeof navigator === 'undefined') return false;
  const memGb = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
  const cores = navigator.hardwareConcurrency;
  // W3C Device Memory caps `navigator.deviceMemory` at 8 on ALL modern 16-128 GB systems;
  // only `<= 4` reliably indicates a genuine low-RAM machine from browser JS.
  if (typeof memGb === 'number' && Number.isFinite(memGb) && memGb > 0 && memGb <= 4) return true;
  if (typeof cores === 'number' && Number.isFinite(cores) && cores > 0 && cores <= 4) return true;
  return false;
}

function readStoredEcoPref(): EcoModePreference {
  if (typeof localStorage === 'undefined') return 'auto';
  try {
    const raw = localStorage.getItem(ECO_PREF_STORAGE_KEY);
    if (raw === 'on' || raw === 'off' || raw === 'auto') return raw;
  } catch {
    /* ignore */
  }
  return 'auto';
}

const [fallbackEcoPref, setFallbackEcoPref] = createSignal<EcoModePreference>(readStoredEcoPref());
const [docHidden, setDocHidden] = createSignal<boolean>(
  typeof document !== 'undefined' ? Boolean(document.hidden) : false,
);

let visibilityWired = false;
function ensureVisibilityListener(): void {
  if (visibilityWired || typeof document === 'undefined') return;
  visibilityWired = true;
  document.addEventListener('visibilitychange', () => {
    setDocHidden(Boolean(document.hidden));
  });
}

function mirrorEcoDataset(active: boolean): void {
  if (typeof document === 'undefined') return;
  const next = active ? '1' : '0';
  if (document.documentElement.dataset.nt98Eco !== next) {
    document.documentElement.dataset.nt98Eco = next;
  }
}

export function getEcoModePreference(): EcoModePreference {
  if (typeof storeBridge.ecoModePreference === 'function') {
    return storeBridge.ecoModePreference();
  }
  return fallbackEcoPref();
}

export function isEcoModeActive(): boolean {
  ensureVisibilityListener();
  if (typeof storeBridge.ecoLowRamMode === 'function') {
    return Boolean(storeBridge.ecoLowRamMode());
  }
  const pref = fallbackEcoPref();
  const active =
    pref === 'on'
      ? true
      : pref === 'off'
        ? false
        : (typeof document !== 'undefined' && document.documentElement.dataset.nt98Eco === '1') ||
          detectHardwareEcoDefault();
  mirrorEcoDataset(active);
  return active;
}

export function setEcoModePref(pref: EcoModePreference): void {
  if (typeof storeBridge.setEcoModePreference === 'function') {
    storeBridge.setEcoModePreference(pref);
    return;
  }
  setFallbackEcoPref(pref);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(ECO_PREF_STORAGE_KEY, pref);
    } catch {
      /* ignore */
    }
  }
  const active = pref === 'on' ? true : pref === 'off' ? false : detectHardwareEcoDefault();
  mirrorEcoDataset(active);
}

export function isDocumentHidden(): boolean {
  ensureVisibilityListener();
  return docHidden();
}

export function syncEcoDatasetOnBoot(): void {
  ensureVisibilityListener();
  if (typeof storeBridge.ecoLowRamMode === 'function') {
    mirrorEcoDataset(Boolean(storeBridge.ecoLowRamMode()));
    return;
  }
  const pref = fallbackEcoPref();
  const active = pref === 'on' ? true : pref === 'off' ? false : detectHardwareEcoDefault();
  mirrorEcoDataset(active);
}
