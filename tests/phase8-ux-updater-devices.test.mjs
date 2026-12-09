import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

// Allow Node's native TypeScript strip loader to resolve extensionless relative TS imports inside src/.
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

const types = await import('../src/types/nt98.ts');
const updater = await import('../src/bridge/autoUpdater.ts');
const devices = await import('../src/bridge/deviceManager.ts');

function createMemoryStorage() {
  const map = new Map();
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
  };
}

describe('Phase-8 release version parity (v0.5.3)', () => {
  test('APP_VERSION === "0.5.3" matches package.json, tauri.conf.json, Cargo.toml & Android build.gradle.kts', () => {
    assert.equal(types.APP_VERSION, '0.5.3');

    const pkg = JSON.parse(rd('package.json'));
    assert.equal(pkg.version, '0.5.3');

    const tauriConf = JSON.parse(rd('src-tauri/tauri.conf.json'));
    assert.equal(tauriConf.version, '0.5.3');

    assert.match(rd('src-tauri/Cargo.toml'), /^version\s*=\s*"0\.5\.3"/m);
    assert.match(rd('crates/nt98-relayd/Cargo.toml'), /^version\s*=\s*"0\.5\.3"/m);
    assert.match(rd('crates/nt98-sfud/Cargo.toml'), /^version\s*=\s*"0\.5\.3"/m);

    const gradle = rd('src-tauri/gen/android/app/build.gradle.kts');
    assert.match(gradle, /versionCode\s*=.*"5003"/);
    assert.match(gradle, /versionName\s*=.*"0\.5\.3"/);
  });
});

describe('Phase-8 Auto-Updater (src/bridge/autoUpdater.ts)', () => {
  test('normalizeSemver and compareSemver handle 0.2.0 < 0.3.0, 0.3.0 == 0.3.0, 0.3.1 > 0.3.0', () => {
    assert.deepEqual(updater.normalizeSemver('0.2.0'), [0, 2, 0]);
    assert.deepEqual(updater.normalizeSemver('v0.3.0'), [0, 3, 0]);
    assert.deepEqual(updater.normalizeSemver('V1.2.3-rc.1+build.9'), [1, 2, 3]);
    assert.deepEqual(updater.normalizeSemver(''), [0, 0, 0]);

    assert.equal(updater.compareSemver('0.2.0', '0.3.0'), -1);
    assert.equal(updater.compareSemver('0.3.0', '0.2.0'), 1);
    assert.equal(updater.compareSemver('0.3.0', '0.3.0'), 0);
    assert.equal(updater.compareSemver('v0.3.0', '0.3.0'), 0);
    assert.equal(updater.compareSemver('0.3.1', '0.3.0'), 1);
    assert.equal(updater.compareSemver('0.3.0', '0.3.1'), -1);
  });

  test('detectRecommendedInstaller maps Windows x64, macOS ARM64, macOS Intel, Linux, and Android accurately', () => {
    const win = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Win32',
    );
    assert.ok(win.assetPattern.test('NT98_0.3.0_windows_x64-setup.exe'));
    assert.match(win.fallbackAsset, /_windows_x64-setup\.exe$/);

    const macArm = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Macintosh; ARM64 Mac OS X 14_5) AppleWebKit/605.1.15',
      'MacARM64',
    );
    assert.ok(macArm.assetPattern.test('NT98_0.3.0_macos_aarch64.dmg'));
    assert.match(macArm.fallbackAsset, /_macos_aarch64\.dmg$/);

    const macIntel = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      'MacIntel',
    );
    assert.ok(macIntel.assetPattern.test('NT98_0.3.0_macos_x64.dmg'));
    assert.match(macIntel.fallbackAsset, /_macos_x64\.dmg$/);

    const linux = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      'Linux x86_64',
    );
    assert.ok(linux.assetPattern.test('NT98_0.3.0_linux_amd64.AppImage'));
    assert.match(linux.fallbackAsset, /_linux_amd64\.AppImage$/);

    const android = updater.detectRecommendedInstaller(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36',
      'Linux aarch64',
    );
    assert.ok(android.assetPattern.test('NT98_0.3.0_android_universal.apk'));
    assert.match(android.fallbackAsset, /_android_universal\.apk$/);
  });

  test('parseSha256Sums parses GNU/BSD checksum lines, binary asterisks, paths, and comments', () => {
    const hWin = 'a'.repeat(64);
    const hMac = 'b'.repeat(64);
    const hLin = 'C'.repeat(64);
    const sample = [
      '# AGORA98 v0.3.0 SHA256SUMS',
      '',
      `${hWin}  NT98_0.3.0_windows_x64-setup.exe`,
      `${hMac} *./release-assets/NT98_0.3.0_macos_aarch64.dmg`,
      `${hLin}  NT98_0.3.0_linux_amd64.AppImage`,
      'not-a-valid-line',
    ].join('\n');

    const parsed = updater.parseSha256Sums(sample);
    assert.equal(parsed['NT98_0.3.0_windows_x64-setup.exe'], hWin);
    assert.equal(parsed['NT98_0.3.0_macos_aarch64.dmg'], hMac);
    assert.equal(parsed['release-assets/NT98_0.3.0_macos_aarch64.dmg'], hMac);
    assert.equal(parsed['NT98_0.3.0_linux_amd64.AppImage'], hLin.toLowerCase());
  });

  test('mocked checkAppUpdate("0.2.0", mockFetch) detects v0.3.0 and verifies matching SHA-256 digest', async () => {
    const hashes = {
      'NT98_0.3.0_windows_x64-setup.exe': '1'.repeat(64),
      'NT98_0.3.0_macos_aarch64.dmg': '2'.repeat(64),
      'NT98_0.3.0_macos_x64.dmg': '3'.repeat(64),
      'NT98_0.3.0_linux_amd64.AppImage': '4'.repeat(64),
      'NT98_0.3.0_android_universal.apk': '5'.repeat(64),
    };

    const sumsBody = Object.entries(hashes)
      .map(([name, digest]) => `${digest}  ${name}`)
      .join('\n');

    const releasePayload = {
      tag_name: 'v0.3.0',
      html_url: 'https://github.com/EreaderSparrow/AGORA98/releases/tag/v0.3.0',
      body: 'AGORA98 v0.3.0 — UX overhaul, hardware device testbench & startup auto-updater',
      assets: [
        ...Object.keys(hashes).map((name) => ({
          name,
          browser_download_url: `https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/${name}`,
        })),
        {
          name: 'SHA256SUMS.txt',
          browser_download_url: 'https://github.com/EreaderSparrow/AGORA98/releases/download/v0.3.0/SHA256SUMS.txt',
        },
      ],
    };

    const mockFetch = async (url) => {
      const target = String(url);
      if (target.endsWith('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => releasePayload,
        };
      }
      if (target.endsWith('/SHA256SUMS.txt')) {
        return {
          ok: true,
          status: 200,
          text: async () => sumsBody,
        };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    const updateRes = await updater.checkAppUpdate('0.2.0', mockFetch);
    assert.equal(updateRes.error, null);
    assert.equal(updateRes.currentVersion, '0.2.0');
    assert.equal(updateRes.latestVersion, '0.3.0');
    assert.equal(updateRes.updateAvailable, true);
    assert.equal(updateRes.releaseUrl, releasePayload.html_url);
    assert.ok(updateRes.recommendedAssetName, 'expected a matched OS installer asset');
    assert.equal(updateRes.sha256Expected, hashes[updateRes.recommendedAssetName]);

    const currentRes = await updater.checkAppUpdate('0.3.0', mockFetch);
    assert.equal(currentRes.error, null);
    assert.equal(currentRes.latestVersion, '0.3.0');
    assert.equal(currentRes.updateAvailable, false);
    assert.equal(currentRes.sha256Expected, hashes[currentRes.recommendedAssetName]);
  });
});

describe('Phase-8 Hardware Device Manager (src/bridge/deviceManager.ts)', () => {
  test('headless listDevices() returns clean system defaults without DOM/WebAudio', async () => {
    const res = await devices.deviceManager.listDevices();
    assert.equal(res.permissionGranted, false);
    assert.equal(res.mics.length, 1);
    assert.equal(res.mics[0].deviceId, 'default');
    assert.equal(res.mics[0].kind, 'audioinput');
    assert.equal(res.speakers.length, 1);
    assert.equal(res.speakers[0].deviceId, 'default');
    assert.equal(res.speakers[0].kind, 'audiooutput');
    assert.equal(res.cameras.length, 1);
    assert.equal(res.cameras[0].deviceId, 'default');
    assert.equal(res.cameras[0].kind, 'videoinput');
  });

  test('saveDeviceSelection / loadDeviceSelection clamp gains 0..200 and bitrate 64..510, and demoBot defaults off', () => {
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = createMemoryStorage();
    try {
      const initial = devices.loadDeviceSelection();
      assert.deepEqual(initial, devices.DEFAULT_DEVICE_STATE);
      assert.equal(initial.inputGainPct, 100);
      assert.equal(initial.outputVolumePct, 100);
      assert.equal(initial.cameraActive, false);

      const clampedHigh = devices.saveDeviceSelection({
        micDeviceId: 'usb-mic-1',
        speakerDeviceId: 'studio-dac-1',
        cameraDeviceId: 'brio-4k',
        inputGainPct: 999,
        outputVolumePct: 500,
        voiceBitrateKbps: 1024,
        cameraResolution: '1440p',
        cameraFps: 60,
      });
      assert.equal(clampedHigh.inputGainPct, 200);
      assert.equal(clampedHigh.outputVolumePct, 200);
      assert.equal(clampedHigh.voiceBitrateKbps, 510);
      assert.equal(clampedHigh.cameraResolution, '1440p');
      assert.equal(clampedHigh.cameraFps, 60);

      const reloaded = devices.loadDeviceSelection();
      assert.deepEqual(reloaded, clampedHigh);

      const clampedLow = devices.saveDeviceSelection({
        inputGainPct: -45,
        outputVolumePct: -10,
        voiceBitrateKbps: 8,
        micMuted: true,
      });
      assert.equal(clampedLow.inputGainPct, 0);
      assert.equal(clampedLow.outputVolumePct, 0);
      assert.equal(clampedLow.voiceBitrateKbps, 64);
      assert.equal(clampedLow.micMuted, true);
      assert.equal(clampedLow.micDeviceId, 'usb-mic-1');
    } finally {
      if (prevStorage === undefined) {
        delete globalThis.localStorage;
      } else {
        globalThis.localStorage = prevStorage;
      }
    }

    // Verify demoBotEnabled defaults to false in consoleStore.ts
    const storeSrc = rd('src/state/consoleStore.ts');
    assert.match(storeSrc, /demoBotEnabled\s*:\s*false/);
  });
});

describe('Phase-8 UI Decluttering, Menus, Tooltips, Onboarding & Settings Audit', () => {
  test('MenuBar.tsx implements interactive dropdowns for File, Servers, Voice & Video, Tools, and Help', () => {
    const src = rd('src/components/MenuBar.tsx');
    assert.match(src, /type MenuKey\s*=\s*'file'\s*\|\s*'view'\s*\|\s*'servers'\s*\|\s*'media'\s*\|\s*'tools'\s*\|\s*'help'\s*\|\s*null/);
    for (const label of ['File Menu', 'View Menu', 'Servers Menu', 'Voice & Video Menu', 'Tools & Diagnostics', 'Help Menu']) {
      assert.ok(src.includes(label), `MenuBar.tsx missing dropdown "${label}"`);
    }
    assert.match(src, /toggleMenu\(/);
    for (const key of ['file', 'view', 'servers', 'media', 'tools', 'help']) {
      assert.ok(
        src.includes(`toggleMenu('${key}')`) || src.includes(`k="${key}"`),
        `MenuBar.tsx missing interactive trigger for "${key}"`,
      );
    }
  });

  test('Win98Tooltip.tsx handles universal [data-tip] hover/focus explanations', () => {
    const src = rd('src/components/Win98Tooltip.tsx');
    assert.match(src, /closest\?\.\(\s*'\[data-tip\]'\s*\)/);
    assert.match(src, /getAttribute\('data-tip'\)/);
    assert.match(src, /getAttribute\('data-tip-title'\)/);
    assert.match(src, /role="tooltip"/);
  });

  test('SettingsModal.tsx implements all 7 tabbed configuration panels', () => {
    const src = rd('src/components/SettingsModal.tsx');
    const expectedTabs = ['profile', 'audio-video', 'screenshare', 'appearance', 'network', 'gaming', 'updates'];
    for (const tabId of expectedTabs) {
      assert.match(src, new RegExp(`id:\\s*'${tabId}'`), `SettingsModal.tsx missing tab "${tabId}"`);
    }
    assert.ok(src.includes('SETTINGS_TABS'));
  });

  test('GettingStartedModal.tsx implements 1-click Create, Join, and Downloads/Auto-Setup tabs', () => {
    const src = rd('src/components/GettingStartedModal.tsx');
    assert.match(src, /gettingStartedTab\(\)\s*===\s*'create'/);
    assert.match(src, /gettingStartedTab\(\)\s*===\s*'join'/);
    assert.match(src, /gettingStartedTab\(\)\s*===\s*'setup'/);
    assert.ok(src.includes('createServerOneClick'));
    assert.ok(src.includes('joinServerOneClick'));
    assert.ok(src.includes('runOneClickAutoVerifyAndConfigure'));
  });

  test('ProfileSetupModal.tsx exists and supports Display Name + @username onboarding', () => {
    const modalPath = path.join(ROOT, 'src/components/ProfileSetupModal.tsx');
    assert.ok(existsSync(modalPath), 'ProfileSetupModal.tsx must exist');
    const src = rd('src/components/ProfileSetupModal.tsx');
    assert.match(src, /export const ProfileSetupModal/);
    assert.match(src, /displayName/);
    assert.match(src, /handleInput/);
  });

  test('TitleBar.tsx is decluttered with no legacy "Quick Roster" preset', () => {
    const src = rd('src/components/TitleBar.tsx');
    assert.doesNotMatch(src, /Quick Roster/i);
    assert.doesNotMatch(src, /DEMO_PROFILE_PRESETS/i);
  });
});
