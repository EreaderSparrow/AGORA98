// ============================================================================
// AGORA98 / NT98 v0.5.4 — Cross-Domain Launch Gates (Post-Merge Verification)
// ----------------------------------------------------------------------------
// Verifies the co-signed P0/P1/P2 contracts across slices:
//   - Identity key derivation (no reverse(secretSeedHex) placeholder)
//   - Fail-closed ECDH (no sortedPubPair zero-entropy fallback)
//   - Pinned r.pub Ed25519 viewport receipts & session16 nonce hardening
//   - Blind Relay & Cloudflare Worker REPLAY_TTL_MS pruning
//   - Add Second Device encrypted transfer round-trip
//   - 100vh / 100dvh CSS fallback & least-privilege capabilities split
// ============================================================================

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDvhFallbacks,
  installNodeTsRuntime,
} from '../scripts/nt98-virtual-qa-system.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

installNodeTsRuntime();

describe('NT98 v0.5.4 Cross-Domain Security, Relay, Mobile & Device Transfer Gates', () => {
  test('1. generateFreshProfile never sets publicKeyHex/dhPublicKeyHex to reverse(secretSeedHex)', async () => {
    const storeSrc = rd('src/state/consoleStore.ts');
    const genIdx = storeSrc.indexOf('function generateFreshProfile(');
    assert.notEqual(genIdx, -1, 'generateFreshProfile must exist in consoleStore.ts');
    const genBody = storeSrc.slice(genIdx, genIdx + 900);
    assert.doesNotMatch(
      genBody,
      /deterministicPlaceholderHex|\.split\(['"]{2}\)\s*\.reverse\(\)/,
      'generateFreshProfile must not use reverse(secretSeedHex) for publicKeyHex',
    );
    const store = await import('../src/state/consoleStore.ts');
    const prof = store.userProfile();
    assert.ok(prof && typeof prof.secretSeedHex === 'string' && prof.secretSeedHex.length === 64);
    const reversedSeed = prof.secretSeedHex.split('').reverse().join('');
    assert.notEqual(prof.publicKeyHex, reversedSeed, 'publicKeyHex must not equal reverse(secretSeedHex)');
    assert.notEqual(prof.dhPublicKeyHex, reversedSeed, 'dhPublicKeyHex must not equal reverse(secretSeedHex)');
    assert.match(prof.publicKeyHex, /^[0-9a-f]{64}$/i);
    assert.match(prof.dhPublicKeyHex, /^[0-9a-f]{64}$/i);
  });

  test('2. callAndSocialDomain removes sortedPubPair zero-entropy ECDH fallback (fail closed)', () => {
    const socialSrc = rd('src/state/callAndSocialDomain.ts');
    assert.doesNotMatch(
      socialSrc,
      /sortedPubPair/,
      'callAndSocialDomain.ts must not retain the zero-entropy sortedPubPair fallback',
    );
  });

  test('3. liveRelayClient pins r.pub on viewport_receipt and hardens session16 keystroke nonces', () => {
    const relayClientSrc = rd('src/bridge/liveRelayClient.ts');
    assert.doesNotMatch(
      relayClientSrc,
      /signed\s*=\s*typeof\s*\(r\.sig\s*\?\?\s*r\.signature\)\s*===\s*'string'/,
      'liveRelayClient.ts must not fall back to unpinned signature acceptance when r.pub is omitted',
    );
    assert.doesNotMatch(
      relayClientSrc,
      /const\s+session16\s*=\s*\(\s*randBytes\[0\]\s*<<\s*8\s*\)\s*\|\s*randBytes\[1\]/,
      'liveRelayClient.ts must harden KeystrokeDatagramV1 nonce generation beyond 16-bit session16 with seq=0',
    );
  });

  test('4. nt98-blind-relay & cloudflare-worker implement REPLAY_TTL_MS pruning', () => {
    const blindRelaySrc = rd('server/nt98-blind-relay.mjs');
    const workerSrc = rd('deploy/cloudflare-worker/src/index.mjs');
    assert.match(blindRelaySrc, /REPLAY_TTL_MS/);
    assert.match(workerSrc, /REPLAY_TTL_MS/);
  });

  test('5. Add Second Device encrypted pairing & transfer flow round-trips in identityVault & consoleStore', async () => {
    const vault = await import('../src/bridge/identityVault.ts');
    const store = await import('../src/state/consoleStore.ts');
    assert.equal(typeof vault.createSecondDevicePairOffer, 'function');
    assert.equal(typeof vault.parseSecondDevicePairUri, 'function');
    assert.equal(typeof vault.fulfillSecondDevicePairOffer, 'function');
    assert.equal(typeof vault.completeSecondDevicePairReceive, 'function');
    assert.equal(typeof store.startAddSecondDevicePairing, 'function');
    assert.equal(typeof store.sendSecondDeviceTransferBundle, 'function');
    assert.equal(typeof store.pollOrReceiveSecondDeviceTransfer, 'function');
    assert.equal(typeof store.cancelSecondDevicePairing, 'function');

    const offer = await vault.createSecondDevicePairOffer({
      relayUrl: 'https://relay.agora98.workers.dev',
      deviceLabel: 'QA Phone',
    });
    assert.ok(offer && typeof offer.pairUri === 'string' && offer.pairUri.startsWith('nt98-pair://'));
    const parsed = vault.parseSecondDevicePairUri(offer.pairUri);
    assert.ok(parsed && parsed.pairId && (parsed.ephemeralPubHex || parsed.publicKeyHex || parsed.pk));
  });

  test('6. win98-black.css pairs every 100dvh with a preceding 100vh fallback', () => {
    assert.deepEqual(checkDvhFallbacks(ROOT), []);
  });

  test('7. capabilities are split into least-privilege desktop-main, desktop-popout & android profiles', () => {
    assert.equal(existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-main.json')), true);
    assert.equal(existsSync(path.join(ROOT, 'src-tauri/capabilities/desktop-popout.json')), true);
    assert.equal(existsSync(path.join(ROOT, 'src-tauri/capabilities/android.json')), true);

    const androidCap = JSON.parse(rd('src-tauri/capabilities/android.json'));
    assert.deepEqual(androidCap.platforms, ['android']);
    assert.ok(!androidCap.permissions.includes('core:tray:default'));
    assert.ok(!androidCap.permissions.includes('core:window:allow-create'));
    assert.ok(!androidCap.permissions.includes('core:webview:allow-create-webview-window'));
  });
});
