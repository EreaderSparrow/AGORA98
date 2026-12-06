/* ==========================================================================
   AGORA98 (NT98 v0.4.0) — Auto-Updater, SHA-256 Verifier & Local Relay Helper
   - Pure semver parsing & comparison (`normalizeSemver`, `compareSemver`)
   - OS/arch installer detection (Windows x64, macOS M-Series ARM64, macOS
     Intel x64, Linux amd64 AppImage, Android Universal APK)
   - SHA256SUMS.txt parsing + WebCrypto SHA-256 integrity verification
   - GitHub Releases latest API check with graceful offline fallback
   - Dual-mode Tauri native install / browser download & 1-click local relay
   ========================================================================== */

import { invoke } from '@tauri-apps/api/core';
import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_REPO_SLUG,
  type AppUpdateCheckResult,
  type LocalRelaySetupStatus,
} from '../types/nt98';

export const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/latest`;

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleaseResponse {
  tag_name?: string;
  html_url?: string;
  body?: string;
  assets?: GitHubReleaseAsset[];
}

function isTauriHost(): boolean {
  return typeof window !== 'undefined' && Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
}

async function invokeTauriCommand<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriHost()) return null;
  try {
    return await invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

export function normalizeSemver(v: string): [number, number, number] {
  const cleaned = String(v ?? '')
    .trim()
    .replace(/^[vV]+/, '')
    .split(/[-+]/)[0]
    .trim();
  if (!cleaned) return [0, 0, 0];
  const parts = cleaned.split('.');
  const toPart = (s: string | undefined): number => {
    if (!s) return 0;
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  return [toPart(parts[0]), toPart(parts[1]), toPart(parts[2])];
}

export function compareSemver(a: string, b: string): number {
  const va = normalizeSemver(a);
  const vb = normalizeSemver(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return 1;
    if (va[i] < vb[i]) return -1;
  }
  return 0;
}

export function detectRecommendedInstaller(
  userAgent?: string,
  platform?: string,
): { platformLabel: string; assetPattern: RegExp; fallbackAsset: string } {
  const navUa = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const navPlat = typeof navigator !== 'undefined' ? navigator.platform || '' : '';
  const ua = (userAgent ?? navUa).trim();
  const plat = (platform ?? navPlat).trim();
  const combined = `${ua} ${plat}`.toLowerCase();

  if (combined.includes('android')) {
    return {
      platformLabel: 'Android (Universal APK)',
      assetPattern: /_android_universal\.apk$/i,
      fallbackAsset: `NT98_${APP_VERSION}_android_universal.apk`,
    };
  }

  if (/\b(win32|win64|windows|wow64)\b/i.test(combined)) {
    return {
      platformLabel: 'Windows (x64 Installer)',
      assetPattern: /_windows_x64-setup\.exe$/i,
      fallbackAsset: `NT98_${APP_VERSION}_windows_x64-setup.exe`,
    };
  }

  if (combined.includes('mac') || combined.includes('darwin')) {
    const isArm = /\b(arm64|aarch64|m[1-9])\b/i.test(combined);
    const isIntel = /\b(intel|x86_64|x64|amd64|macintel)\b/i.test(combined);
    if (isIntel && !isArm) {
      return {
        platformLabel: 'macOS (Intel x64)',
        assetPattern: /_macos_x64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_x64.dmg`,
      };
    }
    return {
      platformLabel: 'macOS (M-Series ARM64)',
      assetPattern: /_macos_aarch64\.dmg$/i,
      fallbackAsset: `NT98_${APP_VERSION}_macos_aarch64.dmg`,
    };
  }

  return {
    platformLabel: 'Linux (x86_64 AppImage)',
    assetPattern: /_linux_amd64\.AppImage$/i,
    fallbackAsset: `NT98_${APP_VERSION}_linux_amd64.AppImage`,
  };
}

export function parseSha256Sums(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!text) return result;
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const rawName = match[2].trim().replace(/^\.\//, '');
    if (!rawName) continue;
    result[rawName] = digest;
    const baseName = rawName.split(/[/\\]/).pop();
    if (baseName && baseName !== rawName) {
      result[baseName] = digest;
    }
  }
  return result;
}

export async function checkAppUpdate(
  currentVersion: string = APP_VERSION,
  fetchImpl?: typeof fetch,
): Promise<AppUpdateCheckResult> {
  const checkedAtMs = Date.now();
  const detected = detectRecommendedInstaller();
  const fetchFn = fetchImpl ?? (typeof fetch !== 'undefined' ? fetch : undefined);

  if (!fetchFn) {
    return {
      checkedAtMs,
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      releaseUrl: GITHUB_LATEST_RELEASE_URL,
      releaseNotes: '',
      recommendedAssetName: null,
      recommendedAssetUrl: null,
      sha256Expected: null,
      platformLabel: detected.platformLabel,
      error: 'Fetch API unavailable in this runtime',
    };
  }

  try {
    const res = await fetchFn(GITHUB_RELEASES_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
      },
    });
    if (!res.ok) {
      return {
        checkedAtMs,
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        releaseUrl: GITHUB_LATEST_RELEASE_URL,
        releaseNotes: '',
        recommendedAssetName: null,
        recommendedAssetUrl: null,
        sha256Expected: null,
        platformLabel: detected.platformLabel,
        error: `GitHub Releases returned HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as GitHubReleaseResponse;
    const rawTag = (data.tag_name ?? '').trim();
    const latestVersion = rawTag ? rawTag.replace(/^[vV]+/, '') : currentVersion;
    const releaseUrl = data.html_url || GITHUB_LATEST_RELEASE_URL;
    const releaseNotes = typeof data.body === 'string' ? data.body : '';
    const assets = Array.isArray(data.assets) ? data.assets : [];

    const matchedAsset = assets.find(
      (a) => typeof a.name === 'string' && detected.assetPattern.test(a.name) && typeof a.browser_download_url === 'string',
    );
    const recommendedAssetName = matchedAsset?.name ?? null;
    const recommendedAssetUrl = matchedAsset?.browser_download_url ?? null;

    let sha256Expected: string | null = null;
    const sumsAsset = assets.find(
      (a) => typeof a.name === 'string' && /^sha256sums(\.txt)?$/i.test(a.name) && typeof a.browser_download_url === 'string',
    );
    if (sumsAsset?.browser_download_url && recommendedAssetName) {
      try {
        const sumsRes = await fetchFn(sumsAsset.browser_download_url);
        if (sumsRes.ok) {
          const sumsText = await sumsRes.text();
          const parsed = parseSha256Sums(sumsText);
          sha256Expected = parsed[recommendedAssetName] ?? null;
        }
      } catch {
        // Optional checksum file fetch failed — do not fail the update check
      }
    }

    return {
      checkedAtMs,
      currentVersion,
      latestVersion,
      updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
      releaseUrl,
      releaseNotes,
      recommendedAssetName,
      recommendedAssetUrl,
      sha256Expected,
      platformLabel: detected.platformLabel,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error checking GitHub Releases';
    return {
      checkedAtMs,
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      releaseUrl: GITHUB_LATEST_RELEASE_URL,
      releaseNotes: '',
      recommendedAssetName: null,
      recommendedAssetUrl: null,
      sha256Expected: null,
      platformLabel: detected.platformLabel,
      error: msg,
    };
  }
}

function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function triggerBrowserUrlOpen(url: string, downloadFilename?: string): void {
  if (typeof document !== 'undefined') {
    const a = document.createElement('a');
    a.href = url;
    if (downloadFilename) {
      a.download = downloadFilename;
    } else {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function installOrDownloadUpdate(
  checkResult: AppUpdateCheckResult,
): Promise<{ ok: boolean; verifiedSha256: boolean; actionTaken: string }> {
  const assetUrl = checkResult.recommendedAssetUrl;
  const assetName = checkResult.recommendedAssetName;

  if (!assetUrl || !assetName) {
    const targetUrl = checkResult.releaseUrl || GITHUB_LATEST_RELEASE_URL;
    triggerBrowserUrlOpen(targetUrl);
    return {
      ok: true,
      verifiedSha256: false,
      actionTaken: `Opened releases page (${targetUrl})`,
    };
  }

  // Prefer native Tauri download + SHA-256 verification + OS installer launch
  if (isTauriHost()) {
    const nativeRes = await invokeTauriCommand<{ ok: boolean; pathOrAction: string }>('download_and_install_update', {
      assetUrl,
      asset_url: assetUrl,
      assetName,
      asset_name: assetName,
      expectedSha256: checkResult.sha256Expected,
      expected_sha256: checkResult.sha256Expected,
    });
    if (nativeRes) {
      return {
        ok: nativeRes.ok,
        verifiedSha256: Boolean(nativeRes.ok && checkResult.sha256Expected),
        actionTaken: nativeRes.pathOrAction,
      };
    }
  }

  // Browser mode: attempt WebCrypto SHA-256 verified download when expected hash is present
  if (
    checkResult.sha256Expected &&
    typeof fetch !== 'undefined' &&
    typeof crypto !== 'undefined' &&
    crypto.subtle
  ) {
    try {
      const res = await fetch(assetUrl);
      if (res.ok) {
        const data = await res.arrayBuffer();
        const digestHex = bufferToHex(await crypto.subtle.digest('SHA-256', data));
        if (digestHex.toLowerCase() !== checkResult.sha256Expected.toLowerCase()) {
          return {
            ok: false,
            verifiedSha256: false,
            actionTaken: `SHA-256 mismatch for ${assetName} (aborted download)`,
          };
        }
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blobUrl = URL.createObjectURL(new Blob([data]));
          triggerBrowserUrlOpen(blobUrl, assetName);
          if (typeof window !== 'undefined') {
            window.setTimeout(() => URL.revokeObjectURL(blobUrl), 15_000);
          }
        }
        return {
          ok: true,
          verifiedSha256: true,
          actionTaken: `Verified SHA-256 and downloaded ${assetName}`,
        };
      }
    } catch {
      // GitHub Releases asset redirect may block browser CORS; fall back to direct navigation
    }
  }

  triggerBrowserUrlOpen(assetUrl);
  return {
    ok: true,
    verifiedSha256: false,
    actionTaken: `Started direct browser download for ${assetName}`,
  };
}

export async function setupLocalPrivateRelay(): Promise<LocalRelaySetupStatus> {
  const defaultEndpoint = 'http://127.0.0.1:8798';

  if (isTauriHost()) {
    const nativeStatus = await invokeTauriCommand<LocalRelaySetupStatus>('one_click_setup_local_relay');
    if (nativeStatus) return nativeStatus;
  }

  // In browser/standalone mode, check if a local relay is already running on :8798
  if (typeof fetch !== 'undefined') {
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl && typeof setTimeout !== 'undefined' ? setTimeout(() => ctrl.abort(), 1200) : null;
      try {
        const res = await fetch(`${defaultEndpoint}/health`, {
          signal: ctrl?.signal,
        });
        if (res.ok) {
          return {
            supportedInTauri: false,
            running: true,
            localEndpoint: defaultEndpoint,
            detail: 'Detected active local blind relay at http://127.0.0.1:8798',
          };
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } catch {
      // Not running locally yet
    }
  }

  return {
    supportedInTauri: false,
    running: false,
    localEndpoint: defaultEndpoint,
    detail: 'Run `npm run relay` locally or use the AGORA98 Desktop app for 1-click local relay startup.',
  };
}
