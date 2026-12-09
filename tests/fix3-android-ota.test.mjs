import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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

function extractDocumentStartBootstrapJs(mainKt) {
  const marker = 'private const val DOCUMENT_START_VAULT_BOOTSTRAP_JS = """';
  const start = mainKt.indexOf(marker);
  assert.ok(start !== -1, 'DOCUMENT_START_VAULT_BOOTSTRAP_JS must exist in MainActivity.kt');
  const bodyStart = start + marker.length;
  const end = mainKt.indexOf('"""', bodyStart);
  assert.ok(end !== -1, 'DOCUMENT_START_VAULT_BOOTSTRAP_JS closing triple-quote must exist');
  return mainKt.slice(bodyStart, end);
}

describe('Fix #3 — Single-Invoke nt98:apk-install-request Guard & Production Release Cert Hard-Reject', () => {
  test('nt98:apk-install-request invokes installPendingApk() strictly once across native DOCUMENT_START + autoUpdater ordering', () => {
    const prevWindow = globalThis.window;
    const mainKt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    const bootstrapJs = extractDocumentStartBootstrapJs(mainKt);

    try {
      // Case A: Native DOCUMENT_START runs first, then autoUpdater.ensureApkInstallRequestListenerWired() runs
      let callsA = 0;
      const winA = createMockWindow({
        __NT98_ANDROID__: {
          readIdentityVaultJson: () => '',
          installPendingApk() {
            callsA += 1;
            return true;
          },
        },
      });
      globalThis.window = winA;
      vm.runInNewContext(bootstrapJs, { window: winA });
      assert.equal(winA.__NT98_NATIVE_APK_INSTALL_LISTENER__, true);

      updater.ensureApkInstallRequestListenerWired();
      updater.ensureApkInstallRequestListenerWired();
      winA.dispatchEvent(new CustomEvent('nt98:apk-install-request'));
      assert.equal(callsA, 1, 'DOCUMENT_START -> autoUpdater must invoke installPendingApk strictly once');

      // Case B: autoUpdater wires listener first, then DOCUMENT_START runs (both listeners attached, JS skips)
      let callsB = 0;
      const winB = createMockWindow({
        __NT98_ANDROID__: {
          readIdentityVaultJson: () => '',
          installPendingApk() {
            callsB += 1;
            return true;
          },
        },
      });
      globalThis.window = winB;
      updater.ensureApkInstallRequestListenerWired();
      vm.runInNewContext(bootstrapJs, { window: winB });
      assert.equal(winB.__NT98_NATIVE_APK_INSTALL_LISTENER__, true);

      winB.dispatchEvent(new CustomEvent('nt98:apk-install-request'));
      assert.equal(callsB, 1, 'autoUpdater -> DOCUMENT_START must invoke installPendingApk strictly once');

      // Case C: Pure JS / WebView mock without native DOCUMENT_START injection still invokes installPendingApk once
      let callsC = 0;
      const winC = createMockWindow({
        __NT98_ANDROID__: {
          installPendingApk() {
            callsC += 1;
            return true;
          },
        },
      });
      globalThis.window = winC;
      updater.ensureApkInstallRequestListenerWired();
      winC.dispatchEvent(new CustomEvent('nt98:apk-install-request'));
      assert.equal(callsC, 1, 'JS-only fallback listener must invoke installPendingApk strictly once');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  test('MainActivity.kt enforces 500ms monotonic installPendingApk debounce and release-build official certificate hard-reject', () => {
    const mainKt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');

    // 1. Native DOCUMENT_START marker + 500ms SystemClock.elapsedRealtime() guard in installPendingApkInternal
    assert.match(mainKt, /window\.__NT98_NATIVE_APK_INSTALL_LISTENER__\s*=\s*true/);
    assert.match(mainKt, /PENDING_INSTALL_DEBOUNCE_MS\s*=\s*500L/);
    const installPendingStart = mainKt.indexOf('internal fun installPendingApkInternal()');
    const installPendingEnd = mainKt.indexOf('private fun maybeResumePendingApkInstall()');
    assert.ok(installPendingStart !== -1 && installPendingEnd > installPendingStart);
    const installPendingBody = mainKt.slice(installPendingStart, installPendingEnd);
    assert.match(installPendingBody, /SystemClock\.elapsedRealtime\(\)/);
    assert.match(installPendingBody, /PENDING_INSTALL_DEBOUNCE_MS/);

    // 2. Production release build (!BuildConfig.DEBUG && installedCertDigests.contains(EXPECTED_RELEASE_CERT_SHA256) && !isOfficialReleaseCert)
    //    must fail closed (delete APK + phase = "error" + return@execute) BEFORE certMigrationHold!
    const certSectionStart = mainKt.indexOf('val certInspection = inspectApkSigningCertificates(finalFile)');
    const certHoldIdx = mainKt.indexOf('certMigrationHold = true');
    assert.ok(certSectionStart !== -1 && certHoldIdx > certSectionStart);
    const preHoldCertGate = mainKt.slice(certSectionStart, certHoldIdx);

    assert.match(preHoldCertGate, /!BuildConfig\.DEBUG/);
    assert.match(preHoldCertGate, /installedCertDigests\.contains\(EXPECTED_RELEASE_CERT_SHA256\)/);
    assert.match(preHoldCertGate, /!isOfficialReleaseCert/);
    assert.match(preHoldCertGate, /finalFile\.delete\(\)/);
    assert.match(preHoldCertGate, /phase\s*=\s*"error"/);
    assert.match(preHoldCertGate, /return@execute/);
  });
});
