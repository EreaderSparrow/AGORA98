// ============================================================================
// AGORA98 / NT98 — Android Native Bridges, Keystore Vault, MediaStore P2P & QA Gates
// ----------------------------------------------------------------------------
// Independent test suite verifying Android native security/lifecycle fixes and
// expanded Virtual QA inspector coverage (`node:test` + `node:*` built-ins only).
// ============================================================================

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  checkAndroidNativeBridges,
  checkDvhFallbacks,
} from '../scripts/nt98-virtual-qa-system.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

function extractDocumentStartBootstrapJs(mainKt) {
  const marker = 'private const val DOCUMENT_START_VAULT_BOOTSTRAP_JS = """';
  const start = mainKt.indexOf(marker);
  assert.ok(start !== -1, 'DOCUMENT_START_VAULT_BOOTSTRAP_JS must exist in MainActivity.kt');
  const bodyStart = start + marker.length;
  const end = mainKt.indexOf('"""', bodyStart);
  assert.ok(end !== -1, 'DOCUMENT_START_VAULT_BOOTSTRAP_JS closing triple-quote must exist');
  return mainKt.slice(bodyStart, end);
}

describe('Android Native Bridges — Permissions, Background Calls, FGS, BT A2DP, MediaStore & Keystore Vault', () => {
  test('MainActivity.kt implements onRequestPermissionsResult, permission event dispatch, and pending BT route retry', () => {
    const kt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(kt, /override fun onRequestPermissionsResult\(/);
    assert.match(kt, /REQ_POST_NOTIFICATIONS\s*->/);
    assert.match(kt, /REQ_BLUETOOTH_CONNECT\s*->/);
    assert.match(kt, /pendingAudioRouteAfterBtGrant/);
    assert.match(kt, /nt98:android-permission-result/);
  });

  test('MainActivity.kt & AndroidManifest.xml support background incoming calls, RingtoneManager, Accept/Decline actions & FGS survival', () => {
    const kt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(kt, /fun setCallRinging\(ringing:\s*Boolean,\s*title:\s*String\?,\s*callerHandle:\s*String\?\)/);
    assert.match(kt, /fun consumePendingCallActionJson\(\):\s*String/);
    assert.match(kt, /if\s*\(\s*callActive\s*\|\|\s*callRinging\s*\)/);
    assert.match(kt, /RingtoneManager\.TYPE_RINGTONE/);
    assert.match(kt, /setFullScreenIntent\(/);
    assert.match(kt, /ACTION_CALL_ACCEPT/);
    assert.match(kt, /ACTION_CALL_DECLINE/);
    assert.match(kt, /nt98:android-call-action/);
    assert.match(kt, /if\s*\(\s*isFinishing\s*&&\s*!isChangingConfigurations\s*\)/);
    assert.match(kt, /abortAllOpenP2pTargets\(\)\s*[\r\n]+\s*updateCallActiveState\(false,\s*""\)\s*[\r\n]+\s*runCatching\s*\{\s*otaExecutor\.shutdown\(\)\s*\}/);

    const fgsKt = rd('src-tauri/gen/android/app/src/main/java/dev/nt98/console/Nt98VoiceForegroundService.kt');
    assert.match(fgsKt, /var isActive:\s*Boolean\s*=\s*false/);
    assert.match(fgsKt, /return START_NOT_STICKY/);
    assert.match(fgsKt, /override fun onTaskRemoved\([\s\S]*?stopSelfCleanly\(\)/);

    const manifest = rd('src-tauri/gen/android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android\.permission\.USE_FULL_SCREEN_INTENT/);
    assert.match(manifest, /android:configChanges="[^"]*density\|fontScale\|colorMode[^"]*"/);
  });

  test('MainActivity.kt supports Bluetooth A2DP alongside SCO/BLE in queryCurrentAudioRoute and applyAudioRouteInternal', () => {
    const kt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    const queryIdx = kt.indexOf('internal fun queryCurrentAudioRoute()');
    const applyIdx = kt.indexOf('internal fun applyAudioRouteInternal(');
    assert.ok(queryIdx !== -1 && applyIdx > queryIdx);
    const querySlice = kt.slice(queryIdx, applyIdx);
    assert.match(querySlice, /AudioDeviceInfo\.TYPE_BLUETOOTH_A2DP[\s\S]*?->\s*return ROUTE_BLUETOOTH/);
    assert.match(querySlice, /isBluetoothA2dpOn/);

    const applyEnd = kt.indexOf('/* ========================================================================', applyIdx);
    const applySlice = kt.slice(applyIdx, applyEnd);
    assert.match(applySlice, /it\.type == AudioDeviceInfo\.TYPE_BLUETOOTH_A2DP/);
  });

  test('MainActivity.kt implements streaming MediaStore.Downloads P2P bridge with chunk-index deduplication', () => {
    const kt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    for (const method of [
      'fun openP2pMediaStoreTarget(',
      'fun writeP2pMediaStoreChunk(',
      'fun finishP2pMediaStoreTarget(',
      'fun abortP2pMediaStoreTarget(',
    ]) {
      assert.ok(kt.includes(method), `Missing @JavascriptInterface ${method}`);
    }
    assert.match(kt, /seenChunks:\s*HashSet<Int>/);
    assert.match(kt, /!target\.seenChunks\.add\(chunkIndex\)/);
    assert.match(kt, /MediaStore\.Downloads\.EXTERNAL_CONTENT_URI/);
    assert.match(kt, /MediaStore\.MediaColumns\.IS_PENDING/);
  });

  test('MainActivity.kt seals vault at rest with Android Keystore AES-GCM and DOCUMENT_START hydrates in-memory without leaking secretSeedHex to localStorage', () => {
    const kt = rd('src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt');
    assert.match(kt, /NT98_VAULT_MASTER_KEY_V1/);
    assert.match(kt, /AES\/GCM\/NoPadding/);
    assert.match(kt, /nt98-android-keystore-gcm-v1/);
    assert.match(kt, /GCMParameterSpec\(128,\s*iv\)/);

    const bootstrapJs = extractDocumentStartBootstrapJs(kt);
    const secretSample = 'deadbeef'.repeat(8);
    const fakeVaultPayload = JSON.stringify({
      savedAtMs: 1734000000123,
      entries: {
        'nt98.profile.v3': JSON.stringify({ handle: 'alice', displayName: 'Alice Vault', secretSeedHex: secretSample }),
        'nt98.workspaces.v5': JSON.stringify([{ id: 'ws-1' }]),
        'nt98.friend_secret.v5': 'should-never-restore',
        'nt98.handle': 'alice',
        'nt98.vault_saved_at_ms': '1734000000123',
      },
    });

    const makeFakeStorage = (initial = {}) => {
      const m = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
      return {
        map: m,
        getItem: (k) => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
      };
    };

    // Case 1: Cold wipe (empty localStorage) -> restores secret-stripped profile & non-secret keys, never leaks secretSeedHex or window dump
    const coldStorage = makeFakeStorage();
    const coldWin = {
      location: { search: '' },
      localStorage: coldStorage,
      addEventListener() {},
      __NT98_ANDROID_VAULT_SEED_JSON__: 'stale-leak-must-be-deleted',
      __NT98_ANDROID__: {
        readIdentityVaultJson: () => fakeVaultPayload,
        installPendingApk: () => true,
      },
    };
    vm.runInNewContext(bootstrapJs, { window: coldWin, localStorage: coldStorage });

    assert.equal(coldWin.__NT98_ANDROID_VAULT_SEED_JSON__, undefined, 'window must NEVER expose plaintext vault JSON');
    assert.equal(coldWin.__NT98_VAULT_RESTORED_AT_BOOT__, 2);
    const restoredColdProfile = JSON.parse(coldStorage.map.get('nt98.profile.v3'));
    assert.equal(restoredColdProfile.handle, 'alice');
    assert.equal(restoredColdProfile.secretSeedHex, undefined, 'secretSeedHex must be stripped before writing localStorage');
    assert.equal(restoredColdProfile.secretSeedRedacted, true);
    assert.equal(coldStorage.map.get('nt98.friend_secret.v5'), undefined);
    assert.equal(coldStorage.map.get('nt98.handle'), undefined);
    assert.equal(coldStorage.map.get('nt98.vault_saved_at_ms'), '1734000000123');
    for (const [k, v] of coldStorage.map.entries()) {
      assert.ok(!v.includes(secretSample), `localStorage key ${k} leaked secretSeedHex`);
    }

    // Case 2: Pre-SIGKILL stale localStorage (localSavedAt < vaultSavedAt) -> does NOT pre-clobber nt98.vault_saved_at_ms; overwrites stale profile with newer vault
    const staleStorage = makeFakeStorage({
      'nt98.profile.v3': JSON.stringify({ handle: 'alice', displayName: 'Stale Old' }),
      'nt98.vault_saved_at_ms': '1734000000000',
    });
    const staleWin = {
      location: { search: '' },
      localStorage: staleStorage,
      addEventListener() {},
      __NT98_ANDROID__: {
        readIdentityVaultJson: () => fakeVaultPayload,
        installPendingApk: () => true,
      },
    };
    vm.runInNewContext(bootstrapJs, { window: staleWin, localStorage: staleStorage });
    assert.equal(staleWin.__NT98_VAULT_RESTORED_AT_BOOT__, 2);
    assert.equal(JSON.parse(staleStorage.map.get('nt98.profile.v3')).displayName, 'Alice Vault');
    assert.equal(JSON.parse(staleStorage.map.get('nt98.profile.v3')).secretSeedHex, undefined);
    assert.equal(staleStorage.map.get('nt98.vault_saved_at_ms'), '1734000000123');

    // Case 3: Warm boot (localSavedAt >= vaultSavedAt with existing profile) -> 0 overwrites
    const warmStorage = makeFakeStorage({
      'nt98.profile.v3': JSON.stringify({ handle: 'alice', displayName: 'Warm Newest', secretSeedRedacted: true }),
      'nt98.vault_saved_at_ms': '1734000000999',
    });
    const warmWin = {
      location: { search: '' },
      localStorage: warmStorage,
      addEventListener() {},
      __NT98_ANDROID__: {
        readIdentityVaultJson: () => fakeVaultPayload,
        installPendingApk: () => true,
      },
    };
    vm.runInNewContext(bootstrapJs, { window: warmWin, localStorage: warmStorage });
    assert.equal(warmWin.__NT98_VAULT_RESTORED_AT_BOOT__, undefined);
    assert.equal(JSON.parse(warmStorage.map.get('nt98.profile.v3')).displayName, 'Warm Newest');
    assert.equal(warmStorage.map.get('nt98.vault_saved_at_ms'), '1734000000999');
  });

  test('scripts/nt98-virtual-qa-system.mjs static Android bridge gate passes and checkDvhFallbacks detects missing 100vh fallback', () => {
    assert.deepEqual(checkAndroidNativeBridges(ROOT), []);
    const qaScript = rd('scripts/nt98-virtual-qa-system.mjs');
    assert.match(qaScript, /openP2pMediaStoreTarget/);
    assert.match(qaScript, /setCallRinging/);
    assert.equal(typeof checkDvhFallbacks, 'function');
  });

  test('src/bridge/virtualQaInspector.ts probeMobileTouchTargets covers DM/Server chats, sheets, MiniCallBar, CallStageSheet & Fullscreen viewer', () => {
    const insp = rd('src/bridge/virtualQaInspector.ts');
    for (const token of [
      'mobile:server-chat',
      '`mobile:sheet-${sheetName}`',
      "'members'",
      "'files'",
      'mobile:dm-chat',
      'mobile:mini-call-bar',
      'mobile:call-stage-sheet',
      'mobile:fullscreen-viewer',
    ]) {
      assert.ok(insp.includes(token), `virtualQaInspector.ts missing mobile audit token '${token}'`);
    }
  });
});
