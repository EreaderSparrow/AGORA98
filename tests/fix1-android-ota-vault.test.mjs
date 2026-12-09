import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const updater = await import('../src/bridge/autoUpdater.ts');
const vault = await import('../src/bridge/identityVault.ts');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function createMockWindow(extra = {}) {
  const listeners = new Map();
  return {
    location: { search: '', href: 'https://tauri.localhost/' },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return true;
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    ...extra,
  };
}

/* ==========================================================================
   1. SemVer 2.0.0 Prerelease Ordering, Platform Detection & Monotonic VersionCode
   ========================================================================== */

describe('Fix #1 — SemVer 2.0.0 Prerelease Ordering, Apple Silicon WKWebView UA & Android versionCode', () => {
  test('compareSemver orders prereleases below final releases and ignores +build metadata', () => {
    assert.equal(updater.compareSemver('0.5.2', '0.5.2'), 0);
    assert.equal(updater.compareSemver('v0.5.10', '0.5.9'), 1);
    assert.equal(updater.compareSemver('0.6.0', '0.5.99'), 1);
    assert.equal(updater.compareSemver('V1.2.3+build.7', '1.2.3'), 0);
    assert.equal(updater.compareSemver('0.6.0-beta.1', '0.6.0'), -1);
    assert.equal(updater.compareSemver('0.6.0', '0.6.0-rc.2'), 1);
    assert.equal(updater.compareSemver('0.6.0-alpha.2', '0.6.0-alpha.10'), -1);
    assert.equal(updater.compareSemver('0.6.0-alpha.1', '0.6.0-beta.1'), -1);
  });

  test('computeAndroidVersionCode is strictly monotonic across semver bumps with floor >= 8', () => {
    const v001 = updater.computeAndroidVersionCode('0.0.1');
    const v052 = updater.computeAndroidVersionCode('0.5.2');
    const v053 = updater.computeAndroidVersionCode('v0.5.3');
    const v060 = updater.computeAndroidVersionCode('0.6.0-rc.1');
    const v100 = updater.computeAndroidVersionCode('1.0.0');

    assert.equal(v001, 8);
    assert.equal(v052, 5002);
    assert.equal(v053, 5003);
    assert.equal(v060, 6000);
    assert.equal(v100, 1000000);
    assert.ok(v001 < v052 && v052 < v053 && v053 < v060 && v060 < v100);
  });

  test('detectRecommendedInstaller distinguishes Apple Silicon WKWebView ("MacIntel" without Safari/) from Intel Safari', () => {
    const wkArm = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
      'MacIntel',
    );
    assert.match(wkArm.fallbackAsset, /_macos_aarch64\.dmg$/);

    const intelSafari = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'MacIntel',
    );
    assert.match(intelSafari.fallbackAsset, /_macos_x64\.dmg$/);

    const androidWv = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/133.0.0.0 Mobile Safari/537.36',
      'Linux aarch64',
    );
    assert.match(androidWv.fallbackAsset, /_android_universal\.apk$/);
  });
});

/* ==========================================================================
   2. Fail-Closed Updater Verification & In-App Android Native OTA Flow
   ========================================================================== */

describe('Fix #1 — Fail-Closed SHA-256 Updater & Android Native __NT98_ANDROID__ OTA Flow', () => {
  test('installOrDownloadUpdate fails CLOSED when SHA-256 checksum is missing, tampered, or CORS fetch fails', async () => {
    const origFetch = globalThis.fetch;
    const payload = new TextEncoder().encode('authentic-nt98-installer-binary-v0.6.0');
    const validSha = createHash('sha256').update(payload).digest('hex');
    const tampered = new Uint8Array(payload);
    tampered[4] ^= 0xff;

    const baseCheck = {
      checkedAtMs: Date.now(),
      currentVersion: '0.5.2',
      latestVersion: '0.6.0',
      updateAvailable: true,
      releaseUrl: 'https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.6.0',
      releaseNotes: 'v0.6.0',
      recommendedAssetName: 'NT98_0.6.0_linux_amd64.AppImage',
      recommendedAssetUrl:
        'https://github.com/EreaderSparrow/AGORA98/releases/download/v0.6.0/NT98_0.6.0_linux_amd64.AppImage',
      sha256Expected: null,
      platformLabel: 'Linux (x86_64 AppImage)',
      error: null,
    };

    try {
      // 1. Missing SHA-256 -> fail closed
      const missingRes = await updater.installOrDownloadUpdate(baseCheck);
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.verifiedSha256, false);

      // 2. Fetch throws CORS error -> fail closed (must NOT fall back to unverified direct URL open!)
      globalThis.fetch = async () => {
        throw new TypeError('Failed to fetch (CORS)');
      };
      const corsRes = await updater.installOrDownloadUpdate({
        ...baseCheck,
        sha256Expected: validSha,
      });
      assert.equal(corsRes.ok, false);
      assert.equal(corsRes.verifiedSha256, false);

      // 3. Tampered payload -> fail closed
      globalThis.fetch = async () => new Response(tampered, { status: 200 });
      const tamperRes = await updater.installOrDownloadUpdate({
        ...baseCheck,
        sha256Expected: validSha,
      });
      assert.equal(tamperRes.ok, false);
      assert.equal(tamperRes.verifiedSha256, false);

      // 4. Authentic payload -> verified ok
      globalThis.fetch = async () => new Response(payload, { status: 200 });
      const okRes = await updater.installOrDownloadUpdate({
        ...baseCheck,
        sha256Expected: validSha,
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.verifiedSha256, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('Android OTA uses __NT98_ANDROID__.downloadAndInstallApk (never Rust curl or browser redirect), flushes vault, and streams progress', async () => {
    const prevWindow = globalThis.window;
    const storage = createMemoryStorage({
      'nt98.profile.v3': JSON.stringify({
        handle: 'tarik',
        userId: 'u_1122334455667788',
        secretSeedHex: 'a'.repeat(64),
      }),
    });

    let rustCurlCalled = false;
    let savedVaultJson = '';
    const receivedProgressPhases = [];
    const expectedSha = 'f'.repeat(64);
    const apkName = 'NT98_0.5.3_android_universal.apk';
    const apkUrl = `https://github.com/EreaderSparrow/AGORA98/releases/download/v0.5.3/${apkName}`;

    const mockWin = createMockWindow({
      localStorage: storage,
      __TAURI_INTERNALS__: {
        invoke: async (cmd) => {
          if (cmd === 'download_and_install_update') {
            rustCurlCalled = true;
            return { ok: false, pathOrAction: 'Unable to invoke download tool: curl not found' };
          }
          return null;
        },
      },
      __NT98_ANDROID__: {
        writeIdentityVaultJson(json) {
          savedVaultJson = json;
          return true;
        },
        downloadAndInstallApk(url, name, sha) {
          assert.equal(url, apkUrl);
          assert.equal(name, apkName);
          assert.equal(sha, expectedSha);
          setTimeout(() => {
            mockWin.dispatchEvent(
              new CustomEvent('nt98:apk-update-progress', {
                detail: {
                  phase: 'downloading',
                  assetName: name,
                  receivedBytes: 512000,
                  totalBytes: 1024000,
                  percent: 50,
                  verifiedSha256: false,
                  message: 'Downloading (50%)...',
                },
              }),
            );
            mockWin.dispatchEvent(
              new CustomEvent('nt98:apk-update-progress', {
                detail: {
                  phase: 'verifying',
                  assetName: name,
                  receivedBytes: 1024000,
                  totalBytes: 1024000,
                  percent: 100,
                  verifiedSha256: false,
                  message: 'SHA-256 verifying...',
                },
              }),
            );
            mockWin.dispatchEvent(
              new CustomEvent('nt98:apk-update-progress', {
                detail: {
                  phase: 'done',
                  assetName: name,
                  receivedBytes: 1024000,
                  totalBytes: 1024000,
                  percent: 100,
                  verifiedSha256: true,
                  message: `Launched Android Package Installer for ${name} (SHA-256 verified)`,
                },
              }),
            );
          }, 10);
          return JSON.stringify({ ok: true, started: true, assetName: name });
        },
      },
    });

    globalThis.window = mockWin;
    const unsub = updater.onApkUpdateProgress((d) => receivedProgressPhases.push(d.phase));

    try {
      const res = await updater.installOrDownloadUpdate({
        checkedAtMs: Date.now(),
        currentVersion: '0.5.2',
        latestVersion: '0.5.3',
        updateAvailable: true,
        releaseUrl: 'https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.5.3',
        releaseNotes: 'Android OTA fix',
        recommendedAssetName: apkName,
        recommendedAssetUrl: apkUrl,
        sha256Expected: expectedSha,
        platformLabel: 'Android (Universal APK)',
        error: null,
      });

      assert.equal(rustCurlCalled, false, 'Android must NOT invoke Rust curl downloader');
      assert.equal(res.ok, true);
      assert.equal(res.verifiedSha256, true);
      assert.deepEqual(receivedProgressPhases, ['downloading', 'verifying', 'done']);
      assert.ok(savedVaultJson.includes('"nt98.profile.v3"'), 'Identity Vault must flush before APK install');
    } finally {
      unsub();
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });
});

/* ==========================================================================
   3. Complete 15-Key Identity Vault Self-Healing & Encrypted .nt98key Recovery Kit
   ========================================================================== */

describe('Fix #1 — Complete 15-Key Identity Vault & AES-256-GCM Encrypted .nt98key Recovery Kit', () => {
  const FULL_ACCOUNT_FIXTURE = {
    'nt98.profile.v3': JSON.stringify({
      displayName: 'Tarik Operator',
      handle: 'tarik_op',
      statusText: 'Zero-Trust Online',
      bio: 'MLS + SFrame Lead',
      presenceStatus: 'online',
      avatarColor: '#00ff66',
      userId: 'u_9f8e7d6c5b4a3210',
      publicKeyHex: '11'.repeat(32),
      dhPublicKeyHex: '22'.repeat(32),
      secretSeedHex: '33'.repeat(32),
      friendSecretB64Url: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg',
      createdAtMs: 1700000000000,
    }),
    'nt98.network.v2': JSON.stringify({
      handle: 'tarik_op',
      relayUrl: 'https://relay.agora98.workers.dev',
      workspaces: {
        'srv-hq': {
          id: 'srv-hq',
          name: 'AGORA98 HQ',
          secretB64Url: 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210zyxwvut',
        },
        'dm:alice:tarik_op': {
          id: 'dm:alice:tarik_op',
          name: 'DM @alice',
          secretB64Url: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFG',
        },
      },
    }),
    'nt98.friends.v5': 'enc-v1:aes256gcm-friends-ciphertext',
    'nt98.servers.v4': JSON.stringify([{ id: 'srv-hq', shortTag: 'HQ', name: 'AGORA98 HQ' }]),
    'nt98.dms.v4': JSON.stringify({
      threads: [{ id: 'dm:alice:tarik_op', peerHandle: 'alice', unreadCount: 2 }],
      epochs: { 'dm:alice:tarik_op': 3 },
    }),
    'nt98.chan_tombstones.v4': JSON.stringify(['srv-hq-ch-old-1']),
    'nt98.notifications.v1': JSON.stringify({
      prefs: { enabled: true },
      mutes: { 'peer:spammer': 9999999999999 },
    }),
    'nt98.prefs.v3': JSON.stringify({ themePreset: 'amber', uiScale: 1.15 }),
    'nt98.devices.v3': JSON.stringify({ voiceBitrateKbps: 256, rnnoiseEnabled: true }),
    'nt98.layout.v4': JSON.stringify({ current: { preset: 'streamer', mediaStageDock: 'left' } }),
    'nt98.lastHandle': 'tarik_op',
    'nt98.peer_audio.v1': JSON.stringify({ alice: { volumePct: 145, muted: false } }),
    'nt98.voice_ux.v1': JSON.stringify({ inputMode: 'ptt', pttKeyCode: 'KeyV', pttReleaseDelayMs: 200 }),
    'nt98.enc_hist.v4:srv-hq:srv-hq-general': 'enc-v1:server-general-history-ciphertext',
    'nt98.enc_hist.v4:dm:alice:tarik_op:dm:alice:tarik_op': 'enc-v1:alice-dm-history-ciphertext',
    'nt98.members.v5:srv-hq': 'enc-v1:server-hq-members-roster-ciphertext',
    // Deprecated key that MUST be excluded from vault snapshots:
    'nt98.friend_secret.v5': 'deprecated-must-not-be-mirrored',
    // Non-NT98 third-party storage key that MUST be ignored:
    'unrelated.vendor.key': 'ignore-me',
  };

  test('collectVaultSnapshot captures all 16 valid nt98.* keys and excludes transient/foreign keys', () => {
    const storage = createMemoryStorage(FULL_ACCOUNT_FIXTURE);
    const snap = vault.collectVaultSnapshot(storage);

    assert.equal(snap.format, 'agora98-native-vault-v1');
    assert.equal(snap.handle, 'tarik_op');
    assert.equal(snap.userId, 'u_9f8e7d6c5b4a3210');
    assert.equal(Object.keys(snap.entries).length, 16);
    assert.equal(snap.entries['nt98.friend_secret.v5'], undefined);
    assert.equal(snap.entries['unrelated.vendor.key'], undefined);
    assert.equal(
      snap.entries['nt98.enc_hist.v4:dm:alice:tarik_op:dm:alice:tarik_op'],
      'enc-v1:alice-dm-history-ciphertext',
    );
    assert.equal(snap.entries['nt98.members.v5:srv-hq'], 'enc-v1:server-hq-members-roster-ciphertext');
  });

  test('Android & Desktop Tauri native vaults self-heal wiped WebView localStorage with zero account loss', async () => {
    const prevWindow = globalThis.window;
    const storage = createMemoryStorage(FULL_ACCOUNT_FIXTURE);
    let nativeAndroidVaultDisk = '';
    let nativeDesktopVaultDisk = '';

    // 1. Android mirror -> wipe localStorage -> synchronous t=0ms self-heal
    globalThis.window = createMockWindow({
      localStorage: storage,
      __NT98_ANDROID__: {
        writeIdentityVaultJson(json) {
          nativeAndroidVaultDisk = json;
          return true;
        },
        readIdentityVaultJson() {
          return nativeAndroidVaultDisk;
        },
      },
    });

    try {
      const syncRes = await vault.syncToNativeVaultNow({ storage });
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.target, 'android');
      assert.equal(syncRes.keyCount, 16);

      // Simulate Android WebView localStorage eviction!
      storage.clear();
      assert.equal(storage.length, 0);

      // Verify empty storage does NOT overwrite the populated native vault!
      const emptySync = await vault.syncToNativeVaultNow({ storage });
      assert.equal(emptySync.ok, false);
      assert.ok(nativeAndroidVaultDisk.length > 100);

      // Synchronous restore at boot
      const healedSync = vault.restoreFromNativeVaultSync({ storage });
      assert.equal(healedSync.restored, true);
      assert.equal(healedSync.restoredKeys, 16);
      assert.equal(healedSync.handle, 'tarik_op');
      assert.equal(
        storage.getItem('nt98.enc_hist.v4:srv-hq:srv-hq-general'),
        'enc-v1:server-general-history-ciphertext',
      );

      // 2. Desktop Tauri mirror -> wipe localStorage -> async self-heal
      globalThis.window = createMockWindow({
        localStorage: storage,
        __TAURI_INTERNALS__: {
          invoke: async (cmd, args) => {
            if (cmd === 'write_native_identity_vault') {
              nativeDesktopVaultDisk = args.payloadJson;
              return true;
            }
            if (cmd === 'read_native_identity_vault') {
              return nativeDesktopVaultDisk;
            }
            return null;
          },
        },
      });

      const desktopSync = await vault.syncToNativeVaultNow({ storage });
      assert.equal(desktopSync.ok, true);
      assert.equal(desktopSync.target, 'tauri');

      storage.clear();
      assert.equal(storage.length, 0);

      const desktopHeal = await vault.selfHealStorageFromNativeVault({ storage });
      assert.equal(desktopHeal.restored, true);
      assert.equal(desktopHeal.source, 'tauri');
      assert.equal(desktopHeal.restoredKeys, 16);
      assert.equal(desktopHeal.handle, 'tarik_op');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  test('Encrypted .nt98key Recovery Kit (24-word key & passphrase) roundtrips all 16 keys and rejects wrong password or tampered AAD/ciphertext', async () => {
    const sourceStorage = createMemoryStorage(FULL_ACCOUNT_FIXTURE);
    const recoveryPhrase = vault.generateRecoveryCode24Words();
    assert.equal(recoveryPhrase.split('-').length, 24);

    const encryptedNt98Key = await vault.exportRecoveryKit({
      passphrase: recoveryPhrase,
      storage: sourceStorage,
      iterations: 120_000,
      includeHandleHint: false,
    });

    // Zero plaintext leakage check
    assert.doesNotMatch(encryptedNt98Key, /3333333333333333/);
    assert.doesNotMatch(encryptedNt98Key, /ZyXwVuTsRqPoNmLkJiHgFeDcBa/);
    assert.doesNotMatch(encryptedNt98Key, /tarik_op/);

    const parsedEnv = JSON.parse(encryptedNt98Key);
    assert.equal(parsedEnv.format, 'agora98-recovery-kit-v1');
    assert.equal(parsedEnv.kdf, 'PBKDF2-HMAC-SHA256');
    assert.equal(parsedEnv.cipher, 'AES-256-GCM');

    // 1. Missing passphrase -> requiresPassphrase
    const noPass = await vault.importRecoveryKit(encryptedNt98Key, '', { applyToStorage: false });
    assert.equal(noPass.ok, false);
    assert.equal(noPass.requiresPassphrase, true);

    // 2. Wrong passphrase -> invalidPassphrase
    const wrongPass = await vault.importRecoveryKit(encryptedNt98Key, 'wrong-password-123', {
      applyToStorage: false,
    });
    assert.equal(wrongPass.ok, false);
    assert.equal(wrongPass.invalidPassphrase, true);

    // 3. Tampered AAD / iterations -> rejected before/during AES-GCM open
    const tamperedAad = JSON.stringify({ ...parsedEnv, iterations: 120_001 });
    const badAadRes = await vault.importRecoveryKit(tamperedAad, recoveryPhrase, {
      applyToStorage: false,
    });
    assert.equal(badAadRes.ok, false);

    // 4. Tampered ciphertext byte -> AES-GCM authentication tag failure
    const ctBuf = Buffer.from(parsedEnv.ciphertextB64, 'base64');
    ctBuf[0] ^= 0x80;
    const tamperedCt = JSON.stringify({ ...parsedEnv, ciphertextB64: ctBuf.toString('base64') });
    const badCtRes = await vault.importRecoveryKit(tamperedCt, recoveryPhrase, {
      applyToStorage: false,
    });
    assert.equal(badCtRes.ok, false);

    // 5. Authentic 24-word recovery phrase -> restores all 16 keys into fresh device storage!
    const destStorage = createMemoryStorage();
    const restored = await vault.importRecoveryKit(encryptedNt98Key, recoveryPhrase, {
      storage: destStorage,
      syncNativeVault: false,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.encrypted, true);
    assert.equal(restored.restoredKeys, 16);
    assert.equal(restored.handle, 'tarik_op');

    for (const [k, v] of Object.entries(FULL_ACCOUNT_FIXTURE)) {
      if (k === 'nt98.friend_secret.v5' || k === 'unrelated.vendor.key') {
        assert.equal(destStorage.getItem(k), null);
      } else {
        assert.equal(destStorage.getItem(k), v, `key ${k} must roundtrip byte-for-byte`);
      }
    }
  });
});

/* ==========================================================================
   4. Android Native Shell, Manifest, Gradle & CI Signing Invariants
   ========================================================================== */

describe('Fix #1 — Android Native Shell, Manifest, Gradle & Release Signing Security Gates', () => {
  test('AndroidManifest.xml, data_extraction_rules.xml & file_paths.xml enforce OTA install, fragile data retention & zero cloud key leak', () => {
    const manifest = rd('src-tauri/gen/android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
    assert.match(manifest, /android:hasFragileUserData="true"/);
    assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/);

    const extraction = rd('src-tauri/gen/android/app/src/main/res/xml/data_extraction_rules.xml');
    assert.match(extraction, /<exclude\s+domain="file"\s+path="vault\/"\s*\/>/);
    assert.match(extraction, /<exclude\s+domain="root"\s+path="app_webview\/"\s*\/>/);

    const filePaths = rd('src-tauri/gen/android/app/src/main/res/xml/file_paths.xml');
    assert.match(filePaths, /name="nt98_updates"\s+path="updates\/"/);
    assert.match(filePaths, /name="nt98_vault"\s+path="vault\/"/);
    assert.match(filePaths, /name="nt98_exports"/);
  });

  test('build.gradle.kts & release.yml ban random keytool -genkeypair fallback and enforce deterministic signing + monotonic versionCode', () => {
    const gradle = rd('src-tauri/gen/android/app/build.gradle.kts');
    assert.match(gradle, /fun computeMonotonicVersionCode\(/);
    assert.match(gradle, /signingConfigs\s*\{/);
    assert.match(gradle, /nt98-release\.keystore/);

    const releaseYml = rd('.github/workflows/release.yml');
    assert.doesNotMatch(releaseYml, /keytool\s+-genkeypair/);
    assert.match(releaseYml, /ANDROID_KEYSTORE_BASE64/);
    assert.match(releaseYml, /--min-sdk-version\s+29/);
    assert.match(releaseYml, /tauri\.android\.versionCode=/);

    assert.ok(existsSync(path.join(ROOT, 'scripts/setup-android-keystore.sh')));
  });

  test('MainActivity.kt & Nt98VoiceForegroundService.kt implement streaming SHA-256 OTA, unknown-sources onResume, atomic vault, FGS hangup, AudioFocus & Back preservation', () => {
    const mainKt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(mainKt, /fun downloadAndInstallApk\(/);
    assert.match(mainKt, /MessageDigest\.getInstance\("SHA-256"\)/);
    assert.match(mainKt, /canRequestPackageInstalls\(\)/);
    assert.match(mainKt, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
    assert.match(mainKt, /maybeResumePendingApkInstall\(\)/);
    assert.match(mainKt, /application\/vnd\.android\.package-archive/);
    assert.match(mainKt, /fun readIdentityVaultJson\(\)/);
    assert.match(mainKt, /fun writeIdentityVaultJson\(/);
    assert.match(mainKt, /fos\.fd\.sync\(\)/);
    assert.match(mainKt, /addDocumentStartJavaScript\(/);
    assert.match(mainKt, /fun saveRecoveryKitToDownloads\(/);
    assert.match(mainKt, /fun areNotificationsEnabled\(\)/);
    assert.match(mainKt, /AudioFocusRequest\.Builder/);
    assert.match(mainKt, /BLUETOOTH_CONNECT/);
    assert.match(mainKt, /AudioDeviceCallback/);
    assert.match(mainKt, /OnBackPressedCallback/);
    assert.match(mainKt, /moveTaskToBack\(true\)/);
    assert.match(mainKt, /nt98:android-ime/);
    assert.match(mainKt, /nt98:native-hangup/);

    const fgsKt = rd(
      'src-tauri/gen/android/app/src/main/java/dev/nt98/console/Nt98VoiceForegroundService.kt',
    );
    assert.match(fgsKt, /ACTION_USER_DISCONNECT/);
    assert.match(fgsKt, /override fun onTimeout\(startId:\s*Int,\s*fgsType:\s*Int\)/);
  });
});
