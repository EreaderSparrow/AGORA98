/* ==========================================================================
   AGORA98 (NT98 v0.5.2) — Auto-Updater, SHA-256 Verifier & Local Relay Helper
   - Pure SemVer 2.0.0 parsing & comparison (`normalizeSemver`, `compareSemver`)
     including prerelease precedence (`0.6.0-beta.1 < 0.6.0`) & build metadata
   - OS/arch installer detection (Windows x64, macOS M-Series ARM64 incl. frozen
     WKWebView "MacIntel" UA + WebGL probe, macOS Intel x64, Linux AppImage,
     Android Universal APK) + deterministic monotonic Android `versionCode`
   - Fail-closed SHA256SUMS.txt parsing + CORS-immune Android native checksum
     fetcher (`__NT98_ANDROID__.fetchAllowedReleaseText`) + 0-CORS release body
     checksum fallback + WebCrypto SHA-256 integrity check
   - Native Android in-app streaming OTA bridge (`__NT98_ANDROID__.downloadAndInstallApk`)
     with live `nt98:apk-update-progress` events & pre-update Identity Vault flush
   ========================================================================== */

import {
  APP_VERSION,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_REPO_SLUG,
  type AppUpdateCheckResult,
  type LocalRelaySetupStatus,
} from '../types/nt98';
import './identityVault';

export const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/latest`;

export interface ApkUpdateProgressDetail {
  phase:
    | 'idle'
    | 'starting'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'installing'
    | 'permission_required'
    | 'done'
    | 'error';
  assetName?: string;
  receivedBytes?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  percent?: number;
  verifiedSha256?: boolean;
  certMigrationHold?: boolean;
  sha256Actual?: string;
  message?: string;
  error?: string | null;
}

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

interface Nt98AndroidOtaBridge {
  fetchAllowedReleaseText?: (url: string) => string;
  downloadAndInstallApk?: (
    assetUrl: string,
    assetName: string,
    expectedSha256: string,
  ) => string;
  installPendingApk?: () => boolean;
  canInstallPackages?: () => boolean;
  getLastOtaStatusJson?: () => string;
}

interface TauriInternalsLike {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getAndroidOtaBridge(): Nt98AndroidOtaBridge | null {
  if (typeof window !== 'undefined') {
    const w = window as unknown as { __NT98_ANDROID__?: Nt98AndroidOtaBridge };
    if (w.__NT98_ANDROID__ && typeof w.__NT98_ANDROID__ === 'object') return w.__NT98_ANDROID__;
  }
  const g = globalThis as unknown as { __NT98_ANDROID__?: Nt98AndroidOtaBridge };
  return g.__NT98_ANDROID__ && typeof g.__NT98_ANDROID__ === 'object' ? g.__NT98_ANDROID__ : null;
}

function isTauriHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

async function invokeTauriCommand<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!isTauriHost()) return null;
  try {
    const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
      .__TAURI_INTERNALS__;
    if (typeof internals?.invoke === 'function') {
      return await internals.invoke<T>(cmd, args);
    }
    const core = await import('@tauri-apps/api/core');
    return await core.invoke<T>(cmd, args);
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

function extractPrereleaseIdentifiers(v: string): string[] {
  const withoutBuild = String(v ?? '')
    .trim()
    .replace(/^[vV]+/, '')
    .split('+')[0]
    .trim();
  const dashIdx = withoutBuild.indexOf('-');
  if (dashIdx === -1) return [];
  const pre = withoutBuild.slice(dashIdx + 1).trim();
  if (!pre) return [];
  return pre.split('.').filter((part) => part.length > 0);
}

/**
 * Full SemVer 2.0.0 comparison (`major.minor.patch` + prerelease precedence, ignoring `+build`).
 */
export function compareSemver(a: string, b: string): number {
  const va = normalizeSemver(a);
  const vb = normalizeSemver(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return 1;
    if (va[i] < vb[i]) return -1;
  }

  const preA = extractPrereleaseIdentifiers(a);
  const preB = extractPrereleaseIdentifiers(b);
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const maxLen = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxLen; i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const na = Number.parseInt(idA, 10);
      const nb = Number.parseInt(idB, 10);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (numA && !numB) {
      return -1;
    } else if (!numA && numB) {
      return 1;
    } else {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/** Deterministic monotonic Android `versionCode` matching `build.gradle.kts` (`floor >= 8`). */
export function computeAndroidVersionCode(semver: string, floor = 8): number {
  const [major, minor, patch] = normalizeSemver(semver);
  const computed = major * 1_000_000 + minor * 1_000 + patch;
  return Math.max(floor, computed);
}

let cachedMacGpuArchHint: 'arm64' | 'x64' | 'unknown' | null = null;

function detectLiveMacGpuArch(): 'arm64' | 'x64' | 'unknown' {
  if (cachedMacGpuArchHint !== null) return cachedMacGpuArchHint;
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    cachedMacGpuArchHint = 'unknown';
    return 'unknown';
  }
  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) {
      cachedMacGpuArchHint = 'unknown';
      return 'unknown';
    }
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(
      (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? '',
    );
    if (/\bapple\s*(m[1-9]|gpu)\b/i.test(renderer)) {
      cachedMacGpuArchHint = 'arm64';
      return 'arm64';
    }
    if (/\b(intel|amd|radeon|nvidia)\b/i.test(renderer)) {
      cachedMacGpuArchHint = 'x64';
      return 'x64';
    }
  } catch {
    /* ignore WebGL context errors */
  }
  cachedMacGpuArchHint = 'unknown';
  return 'unknown';
}

export function detectRecommendedInstaller(
  userAgent?: string,
  platform?: string,
): { platformLabel: string; assetPattern: RegExp; fallbackAsset: string } {
  const explicitOverride = userAgent !== undefined || platform !== undefined;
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
    const hasExplicitArm =
      /\b(arm64|aarch64|apple\s*m[1-9]|m[1-9])\b/i.test(combined) || /arm/i.test(plat);
    const hasExplicitX64 = /\b(x86_64|x64|amd64)\b/i.test(combined);

    if (hasExplicitArm) {
      return {
        platformLabel: 'macOS (M-Series ARM64)',
        assetPattern: /_macos_aarch64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_aarch64.dmg`,
      };
    }
    if (hasExplicitX64) {
      return {
        platformLabel: 'macOS (Intel x64)',
        assetPattern: /_macos_x64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_x64.dmg`,
      };
    }

    const gpuArch = !explicitOverride ? detectLiveMacGpuArch() : 'unknown';
    if (gpuArch === 'arm64') {
      return {
        platformLabel: 'macOS (M-Series ARM64)',
        assetPattern: /_macos_aarch64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_aarch64.dmg`,
      };
    }
    if (gpuArch === 'x64') {
      return {
        platformLabel: 'macOS (Intel x64)',
        assetPattern: /_macos_x64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_x64.dmg`,
      };
    }

    const isEmbeddedWkWebView =
      /applewebkit\/605\./i.test(ua) &&
      !/\b(safari|chrome|chromium|firefox|edg|opr)\//i.test(ua);
    if (isEmbeddedWkWebView) {
      return {
        platformLabel: 'macOS (M-Series ARM64)',
        assetPattern: /_macos_aarch64\.dmg$/i,
        fallbackAsset: `NT98_${APP_VERSION}_macos_aarch64.dmg`,
      };
    }

    const isFrozenMacIntel = /\b(intel|macintel)\b/i.test(combined);
    if (isFrozenMacIntel) {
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
    const rawName = match[2].trim().replace(/^\.\//, '').replace(/`+$/g, '');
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
  ensureApkInstallRequestListenerWired();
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
      (a) =>
        typeof a.name === 'string' &&
        detected.assetPattern.test(a.name) &&
        typeof a.browser_download_url === 'string',
    );
    const recommendedAssetName = matchedAsset?.name ?? null;
    const recommendedAssetUrl = matchedAsset?.browser_download_url ?? null;

    let sha256Expected: string | null = null;
    const sumsAsset = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        /^sha256sums(\.txt)?$/i.test(a.name) &&
        typeof a.browser_download_url === 'string',
    );

    // 1. Prefer Android native allowlisted HttpURLConnection fetcher when available
    //    (bypasses GitHub 302 -> objects.githubusercontent.com WebView CORS block!)
    if (sumsAsset?.browser_download_url && recommendedAssetName) {
      const androidBridge = getAndroidOtaBridge();
      if (typeof androidBridge?.fetchAllowedReleaseText === 'function') {
        try {
          const nativeSumsText = androidBridge.fetchAllowedReleaseText(
            sumsAsset.browser_download_url,
          );
          if (nativeSumsText && nativeSumsText.trim().length > 0) {
            const parsedNative = parseSha256Sums(nativeSumsText);
            sha256Expected = parsedNative[recommendedAssetName] ?? null;
          }
        } catch {
          /* fall through to fetchFn / releaseNotes fallback */
        }
      }

      // 2. Standard fetch (works in Node, desktop, or mocked unit tests)
      if (!sha256Expected) {
        try {
          const sumsRes = await fetchFn(sumsAsset.browser_download_url);
          if (sumsRes.ok) {
            const sumsText = await sumsRes.text();
            const parsed = parseSha256Sums(sumsText);
            sha256Expected = parsed[recommendedAssetName] ?? null;
          }
        } catch {
          // Browser CORS block on GitHub Releases 302 redirect; fall back to release body below
        }
      }
    }

    // 3. Zero-CORS fallback: extract SHA-256 digest embedded in GitHub Release body notes
    if (!sha256Expected && recommendedAssetName && releaseNotes) {
      const parsedFromNotes = parseSha256Sums(releaseNotes);
      sha256Expected = parsedFromNotes[recommendedAssetName] ?? null;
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

function isValidSha256Hex(hash: string | null | undefined): hash is string {
  return typeof hash === 'string' && /^[a-fA-F0-9]{64}$/.test(hash.trim());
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

export function onApkUpdateProgress(
  listener: (detail: ApkUpdateProgressDetail) => void,
): () => void {
  ensureApkInstallRequestListenerWired();
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const handler = (ev: Event) => {
    const custom = ev as CustomEvent<ApkUpdateProgressDetail>;
    if (custom.detail && typeof custom.detail === 'object') {
      listener(custom.detail);
    }
  };
  window.addEventListener('nt98:apk-update-progress', handler);
  return () => window.removeEventListener('nt98:apk-update-progress', handler);
}

async function flushIdentityVaultBeforeUpgrade(): Promise<void> {
  try {
    const g = globalThis as unknown as {
      __NT98_IDENTITY_VAULT__?: { syncNow?: () => Promise<unknown> };
    };
    await g.__NT98_IDENTITY_VAULT__?.syncNow?.();
  } catch {
    /* non-fatal */
  }
}

async function runAndroidNativeOtaInstall(
  androidBridge: Nt98AndroidOtaBridge,
  assetUrl: string,
  assetName: string,
  expectedSha256: string,
  timeoutMs = 180_000,
): Promise<{ ok: boolean; verifiedSha256: boolean; actionTaken: string }> {
  await flushIdentityVaultBeforeUpgrade();

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: { ok: boolean; verifiedSha256: boolean; actionTaken: string }) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
      resolve(res);
    };

    const unsubscribe = onApkUpdateProgress((detail) => {
      if (detail.assetName && detail.assetName !== assetName) return;
      if (detail.phase === 'error') {
        finish({
          ok: false,
          verifiedSha256: false,
          actionTaken: detail.error || detail.message || `APK update failed for ${assetName}`,
        });
      } else if (
        detail.phase === 'done' ||
        detail.phase === 'permission_required' ||
        (detail.phase === 'ready' && detail.certMigrationHold === true)
      ) {
        finish({
          ok: true,
          verifiedSha256: Boolean(detail.verifiedSha256 ?? true),
          actionTaken:
            detail.message ||
            `Verified SHA-256 and launched Android Package Installer for ${assetName}`,
        });
      }
    });

    timer = setTimeout(() => {
      finish({
        ok: false,
        verifiedSha256: false,
        actionTaken: `Android OTA download timed out after ${Math.round(timeoutMs / 1000)}s for ${assetName}`,
      });
    }, timeoutMs);
    (timer as unknown as { unref?: () => void })?.unref?.();

    try {
      const rawStart = androidBridge.downloadAndInstallApk!(assetUrl, assetName, expectedSha256);
      if (rawStart) {
        try {
          const parsed = JSON.parse(rawStart) as {
            ok?: boolean;
            started?: boolean;
            completed?: boolean;
            verifiedSha256?: boolean;
            message?: string;
            error?: string;
          };
          if (parsed.ok === false) {
            finish({
              ok: false,
              verifiedSha256: false,
              actionTaken: parsed.error || parsed.message || `Rejected APK update for ${assetName}`,
            });
            return;
          }
          if (parsed.completed === true || (parsed.ok === true && parsed.started === false)) {
            finish({
              ok: true,
              verifiedSha256: Boolean(parsed.verifiedSha256 ?? true),
              actionTaken:
                parsed.message ||
                `Verified SHA-256 and launched Android Package Installer for ${assetName}`,
            });
          }
        } catch {
          /* bridge returned plain status text; wait for progress events */
        }
      }
    } catch (err) {
      finish({
        ok: false,
        verifiedSha256: false,
        actionTaken: `Android native OTA error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}

function isSecurityRejectionMessage(msg: string): boolean {
  return /sha-256|mismatch|verification failed|untrusted|rejected|invalid installer filename|tamper/i.test(
    msg,
  );
}

export async function installOrDownloadUpdate(
  checkResult: AppUpdateCheckResult,
  options?: { allowUnverified?: boolean; otaTimeoutMs?: number },
): Promise<{ ok: boolean; verifiedSha256: boolean; actionTaken: string }> {
  ensureApkInstallRequestListenerWired();
  const assetUrl = checkResult.recommendedAssetUrl;
  const assetName = checkResult.recommendedAssetName;
  const allowUnverified = Boolean(options?.allowUnverified);

  if (!assetUrl || !assetName) {
    if (!allowUnverified) {
      return {
        ok: false,
        verifiedSha256: false,
        actionTaken: `No verified installer asset matched for ${checkResult.platformLabel}`,
      };
    }
    const targetUrl = checkResult.releaseUrl || GITHUB_LATEST_RELEASE_URL;
    triggerBrowserUrlOpen(targetUrl);
    return {
      ok: true,
      verifiedSha256: false,
      actionTaken: `Opened releases page (${targetUrl})`,
    };
  }

  // FAIL-CLOSED INTEGRITY GATE: Never download or execute an unverified installer binary
  // when SHA256SUMS.txt is missing or lacks an entry for `assetName`.
  if (!isValidSha256Hex(checkResult.sha256Expected) && !allowUnverified) {
    return {
      ok: false,
      verifiedSha256: false,
      actionTaken: `Aborted unverified download for ${assetName}: missing SHA-256 digest in SHA256SUMS.txt`,
    };
  }

  const expectedSha256 = isValidSha256Hex(checkResult.sha256Expected)
    ? checkResult.sha256Expected.trim().toLowerCase()
    : '';

  // 1. Native Android In-App Streaming OTA + SHA-256 Verifier + FileProvider PackageInstaller
  const androidBridge = getAndroidOtaBridge();
  if (typeof androidBridge?.downloadAndInstallApk === 'function') {
    return runAndroidNativeOtaInstall(
      androidBridge,
      assetUrl,
      assetName,
      expectedSha256,
      options?.otaTimeoutMs,
    );
  }

  // 2. Native Desktop Tauri download + SHA-256 verification + OS installer launch
  if (isTauriHost()) {
    await flushIdentityVaultBeforeUpgrade();
    const nativeRes = await invokeTauriCommand<{ ok: boolean; pathOrAction: string }>(
      'download_and_install_update',
      {
        assetUrl,
        asset_url: assetUrl,
        assetName,
        asset_name: assetName,
        expectedSha256: expectedSha256 || null,
        expected_sha256: expectedSha256 || null,
      },
    );
    if (nativeRes) {
      if (nativeRes.ok) {
        return {
          ok: true,
          verifiedSha256: Boolean(expectedSha256),
          actionTaken: nativeRes.pathOrAction,
        };
      }
      if (isSecurityRejectionMessage(nativeRes.pathOrAction)) {
        return {
          ok: false,
          verifiedSha256: false,
          actionTaken: nativeRes.pathOrAction,
        };
      }
    }
  }

  // 3. Browser / Fallback mode: WebCrypto SHA-256 verified download (fail-closed on fetch/CORS/hash error!)
  if (expectedSha256) {
    if (typeof fetch === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) {
      return {
        ok: false,
        verifiedSha256: false,
        actionTaken: `Aborted download for ${assetName}: WebCrypto SHA-256 verifier unavailable`,
      };
    }

    try {
      const res = await fetch(assetUrl);
      if (!res.ok) {
        return {
          ok: false,
          verifiedSha256: false,
          actionTaken: `Installer download failed for ${assetName} (HTTP ${res.status})`,
        };
      }
      const data = await res.arrayBuffer();
      const digestHex = bufferToHex(await crypto.subtle.digest('SHA-256', data));
      if (digestHex.toLowerCase() !== expectedSha256) {
        return {
          ok: false,
          verifiedSha256: false,
          actionTaken: `SHA-256 mismatch for ${assetName} (aborted download)`,
        };
      }
      if (
        typeof document !== 'undefined' &&
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
      ) {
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
    } catch (err) {
      return {
        ok: false,
        verifiedSha256: false,
        actionTaken: `Aborted unverified download for ${assetName}: ${err instanceof Error ? err.message : 'fetch failed'}`,
      };
    }
  }

  triggerBrowserUrlOpen(assetUrl);
  return {
    ok: true,
    verifiedSha256: false,
    actionTaken: `Started unverified direct browser download for ${assetName}`,
  };
}

export async function setupLocalPrivateRelay(): Promise<LocalRelaySetupStatus> {
  const defaultEndpoint = 'http://127.0.0.1:8798';

  if (isTauriHost()) {
    const nativeStatus = await invokeTauriCommand<LocalRelaySetupStatus>(
      'one_click_setup_local_relay',
    );
    if (nativeStatus) return nativeStatus;
  }

  if (typeof fetch !== 'undefined') {
    for (const candidateEndpoint of ['http://127.0.0.1:4198', defaultEndpoint]) {
      try {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer =
          ctrl && typeof setTimeout !== 'undefined' ? setTimeout(() => ctrl.abort(), 1200) : null;
        try {
          const res = await fetch(`${candidateEndpoint}/health`, {
            signal: ctrl?.signal,
          });
          if (res.ok) {
            return {
              supportedInTauri: false,
              running: true,
              localEndpoint: candidateEndpoint,
              detail: `Detected active local blind relay at ${candidateEndpoint}`,
            };
          }
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      } catch {
        // Try next candidate
      }
    }
  }

  return {
    supportedInTauri: false,
    running: false,
    localEndpoint: defaultEndpoint,
    detail:
      'Run `npm run relay` locally or use the AGORA98 Desktop app for 1-click local relay startup.',
  };
}

// Wire manual UI `'nt98:apk-install-request'` button events to `__NT98_ANDROID__.installPendingApk()`
// (skipping when MainActivity DOCUMENT_START already registered `__NT98_NATIVE_APK_INSTALL_LISTENER__`)
export function ensureApkInstallRequestListenerWired(): void {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const winFlags = window as unknown as {
      __NT98_APK_INSTALL_LISTENER_WIRED__?: boolean;
      __NT98_NATIVE_APK_INSTALL_LISTENER__?: boolean;
    };
    if (winFlags.__NT98_NATIVE_APK_INSTALL_LISTENER__ === true) {
      return;
    }
    if (!winFlags.__NT98_APK_INSTALL_LISTENER_WIRED__) {
      winFlags.__NT98_APK_INSTALL_LISTENER_WIRED__ = true;
      window.addEventListener('nt98:apk-install-request', () => {
        if (
          (window as unknown as { __NT98_NATIVE_APK_INSTALL_LISTENER__?: boolean })
            .__NT98_NATIVE_APK_INSTALL_LISTENER__ === true
        ) {
          return;
        }
        try {
          getAndroidOtaBridge()?.installPendingApk?.();
        } catch {
          /* ignore */
        }
      });
    }
  }
}

ensureApkInstallRequestListenerWired();
