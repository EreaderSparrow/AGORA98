// ============================================================================
// AGORA98 / NT98 v0.5.5 — Behavioral, Chaos & Hardware-Diet Torture Suite
// ----------------------------------------------------------------------------
// Real runtime execution (ZERO grep-only theatre):
//   (a) 8-Peer RFC 9420 Wire TreeKEM Chaos, 409 CAS Rebase & Kick Forward-Exclusion
//   (b) Pure-TS QR Encoder -> Noisy/Scaled/Rotated RGBA -> decodeQrFromRgba Roundtrip
//   (c) Native OS Capture Client + Perceptual Video Optimizer + Popout Loopback Diet
//   (d) 2010 8GB-RAM Bundle (<350 kB entry / 0 >500 kB chunks), 120-msg Eco LRU &
//       evicted EpochKeys zeroization
// ============================================================================

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBlindRelayServer } from '../server/nt98-blind-relay.mjs';
import * as W from '../server/nt98-wire-ref.mjs';
import { installNodeTsRuntime } from '../scripts/nt98-virtual-qa-system.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

installNodeTsRuntime();

// Support importing pure-TS exports from `.tsx` modules (using Node built-in `stripTypeScriptTypes` only — zero npm deps).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL?.startsWith('file:')) {
      const tsxCandidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.tsx`);
      if (existsSync(tsxCandidate)) {
        return { url: pathToFileURL(tsxCandidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.tsx')) {
      const filePath = fileURLToPath(url);
      let src = readFileSync(filePath, 'utf8');
      const marker = src.search(/export const (?:QrMatrixSvg|QrScannerInput)\b/);
      if (marker > 0) {
        src = src.slice(0, marker).replace(/^import\s+\{\s*Nt98Icon\s*\}\s+from\s+['"]\.\/Nt98Icons['"];\s*$/gm, '');
      }
      const js = stripTypeScriptTypes(src, { mode: 'strip' });
      return {
        format: 'module',
        source: js,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const relayMod = await import('../src/bridge/liveRelayClient.ts');
const wireTreeKem = await import('../src/crypto/wireTreeKem.ts');
const mediaMod = await import('../src/bridge/liveMediaWebAudio.ts');
const nativeCaptureMod = await import('../src/bridge/nativeCaptureClient.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const popoutMod = await import('../src/bridge/popoutWindowManager.ts');
const qrDecoderMod = await import('../src/crypto/pureQrDecoder.ts');
const qrSvgMod = await import('../src/components/QrMatrixSvg.tsx');
const qrScannerMod = await import('../src/components/QrScannerInput.tsx');
const storeMod = await import('../src/state/consoleStore.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeoutMs = 5000, msg = 'waitUntil timed out') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleep(10);
  }
  throw new Error(msg);
}

describe('v0.5.5 Behavioral, Chaos & Hardware-Diet Torture Suite', () => {
  /* ========================================================================
     (a) 8-Peer RFC 9420 Wire TreeKEM Chaos & Kick Forward-Exclusion
     ======================================================================== */
  describe('(a) 8-Peer RFC 9420 Wire TreeKEM Chaos, 409 Rebase & Kick Forward-Exclusion', () => {
    let relay;
    let relayUrl;
    const clients = [];

    before(async () => {
      relay = createBlindRelayServer({ rateLimit: { burst: 5000, refillPerSec: 5000 } });
      ({ url: relayUrl } = await relay.start(0, '127.0.0.1'));
    });

    after(async () => {
      for (const c of clients) {
        try {
          c.stop();
        } catch {
          /* ignore */
        }
      }
      await relay?.stop();
    });

    test('8 peers join via signed KeyPackages & Welcome, survive concurrent 409 CAS_EPOCH_CONFLICT rebase, and cryptographically exclude kicked peer across app/SFrame/P2P', async () => {
      const wsId = 'ws-v055-chaos8';
      const chId = 'ch-v055-chaos8';
      const wsSecret = relayMod.generateWorkspaceSecretB64Url();
      const handles = ['owner', 'peer1', 'peer2', 'peer3', 'peer4', 'peer5', 'peer6', 'mallory'];

      const msgsByPeer = new Map(handles.map((h) => [h, []]));
      const commitsByPeer = new Map(handles.map((h) => [h, []]));
      const welcomesByPeer = new Map(handles.map((h) => [h, []]));
      const expelledByPeer = new Map(handles.map((h) => [h, []]));

      // Deterministic distinct seeds for all 8 peers
      const identities = [];
      for (let i = 0; i < handles.length; i++) {
        const seedBytes = new Uint8Array(32).fill(0x10 + i);
        seedBytes[0] = (i + 1) * 17;
        const seedHex = relayMod.toHex(seedBytes);
        const idBundle = await relayMod.deriveIdentityKeyBundle(seedHex);
        identities.push({ handle: handles[i], seedHex, idBundle });
      }

      const ownerPub = identities[0].idBundle.publicKeyHex;
      relayMod.setWorkspaceMemberRole(wsId, 'peer1', relayMod.Role.Admin);

      for (let i = 0; i < handles.length; i++) {
        const { handle, seedHex, idBundle } = identities[i];
        const c = new relayMod.LiveRelayClient(handle);
        c.setIdentityBundle(idBundle);
        c.setIdentitySeed(seedHex);
        c.setWorkspaceSecret(wsId, wsSecret);
        c.setWorkspaceOwner(wsId, 'owner', ownerPub);
        for (const peerId of identities) {
          c.pinPeerPublicKey(peerId.handle, peerId.idBundle.publicKeyHex);
        }
        c.registerGroup(chId, 1, wsId);
        c.setFocus({ active: chId, general: chId });
        c.setHandlers({
          onAppMessage: (m) => msgsByPeer.get(handle).push(m),
          onCommit: (ev) => commitsByPeer.get(handle).push(ev),
          onTreeKemWelcome: (ev) => welcomesByPeer.get(handle).push(ev),
          onTreeKemExpelled: (ev) => expelledByPeer.get(handle).push(ev),
        });
        const probe = await c.setRelayUrl(relayUrl);
        assert.equal(probe.ok, true, `${handle} relay probe failed`);
        c.start();
        clients.push(c);
      }

      await waitUntil(
        () => clients.every((c) => c.isLive(chId)),
        6000,
        'all 8 clients must reach LIVE relay state',
      );
      await sleep(100);

      const owner = clients[0];
      const peer1Admin = clients[1];
      const mallory = clients[7];

      // 1) Owner initializes RFC 9420 TreeKEM group; peers 1..7 announce signed KeyPackages
      const initRes = await owner.initChannelTreeKemGroup(chId);
      assert.ok(initRes && initRes.session.epoch === 1);

      for (let i = 1; i < clients.length; i++) {
        const kp = await clients[i].announceTreeKemKeyPackage(wsId);
        assert.ok(kp && kp.version === 'nt98-treekem-kp-v1');
      }

      await waitUntil(
        () => handles.slice(1).every((h) => owner.getPeerTreeKemKeyPackage(h) !== null),
        6000,
        'owner did not receive all 7 TreeKEM KeyPackages',
      );

      // 2) Owner adds all 7 peers (incremental + batch add) -> Welcome onboarding
      const r1 = await owner.addMemberWithTreeKem(chId, 'peer1', 8);
      assert.equal(r1.ok, true);
      assert.equal(r1.epoch, 2);

      const batchProposals = handles.slice(2).map((h) => ({
        kind: 'add',
        keyPackage: owner.getPeerTreeKemKeyPackage(h),
      }));
      const rBatch = await owner.sendCommit(chId, 8, {
        proposals: batchProposals,
        enableTreeKem: true,
      });
      assert.equal(rBatch.ok, true);
      assert.equal(rBatch.epoch, 3);

      await waitUntil(
        () =>
          clients.every((c) => {
            const s = c.getTreeKemSession(chId);
            return s && s.epoch === 3 && s.leafCount === 8;
          }),
        6000,
        'all 8 peers did not converge via TreeKEM Welcome at epoch 3',
      );

      const ownerTreeHashE3 = owner.getTreeKemSession(chId).treeHashHex;
      for (const c of clients) {
        assert.equal(
          c.getTreeKemSession(chId).treeHashHex,
          ownerTreeHashE3,
          `${c.handle} treeHash mismatch at epoch 3`,
        );
      }

      // Verify all 8 peers exchange encrypted app message at epoch 3
      const msgE3Id = 'tk-e3-hello';
      assert.equal(await owner.sendAppMessage(chId, msgE3Id, 'epoch-3-all-8', Date.now()), true);
      await waitUntil(
        () => handles.slice(1).every((h) => msgsByPeer.get(h).some((m) => m.id === msgE3Id)),
        5000,
        'not all 7 peers decrypted epoch 3 message',
      );

      // 3) Simultaneous 409 CAS_EPOCH_CONFLICT Race + Automatic Rebase (owner vs peer1 ADMIN)
      const [resOwnerRace, resAdminRace] = await Promise.all([
        owner.sendCommit(chId, 8, {
          proposals: [{ kind: 'update' }],
          enableTreeKem: true,
          autoRebase: true,
        }),
        peer1Admin.sendCommit(chId, 8, {
          proposals: [{ kind: 'update' }],
          enableTreeKem: true,
          autoRebase: true,
        }),
      ]);
      assert.equal(resOwnerRace.ok, true, 'owner commit must succeed');
      assert.equal(resAdminRace.ok, true, 'admin commit must succeed via rebase');
      const epochs = [resOwnerRace.epoch, resAdminRace.epoch].sort((a, b) => a - b);
      assert.deepEqual(epochs, [4, 5], 'concurrent commits must land cleanly on epochs 4 and 5');
      assert.ok(
        (resOwnerRace.conflict && resOwnerRace.rebased) ||
          (resAdminRace.conflict && resAdminRace.rebased),
        'loser of 409 race must record conflict=true & rebased=true',
      );

      await waitUntil(
        () =>
          clients.every((c) => {
            const s = c.getTreeKemSession(chId);
            return s && s.epoch === 5;
          }),
        6000,
        'all 8 peers did not converge at epoch 5 after 409 rebase',
      );
      const treeHashE5 = owner.getTreeKemSession(chId).treeHashHex;
      for (const c of clients) {
        assert.equal(c.getTreeKemSession(chId).treeHashHex, treeHashE5);
      }

      // 4) Snapshot ALL of Mallory's pre-kick secrets BEFORE kicking Mallory!
      const malloryPreKickSession = structuredClone(mallory.getTreeKemSession(chId));
      const malloryPreKickTk = await mallory.ensureLocalTreeKemKeyMaterial();
      const malloryPreKickE5Keys = await mallory.keysFor(chId, 5);
      const malloryAllPrivScalars = Object.values(malloryPreKickSession.localNodePrivByIndex);
      assert.ok(malloryAllPrivScalars.length >= 1, 'mallory holds private ratchet tree keys pre-kick');

      // 5) Owner kicks Mallory at epoch 5 -> epoch 6 (Forward Exclusion)
      const kickRes = await owner.kickMemberWithTreeKem(chId, 'mallory', 8);
      assert.equal(kickRes.ok, true, 'owner kick commit must succeed');
      assert.equal(kickRes.epoch, 6);
      assert.ok(kickRes.treekemCommit, 'kick must produce RFC 9420 TreeKemCommitBundle');

      // Verify Mallory is expelled locally and remaining 7 peers advance to epoch 6
      await waitUntil(
        () =>
          expelledByPeer.get('mallory').length >= 1 &&
          clients.slice(0, 7).every((c) => c.getTreeKemSession(chId)?.epoch === 6),
        6000,
        'kick did not expel mallory and advance remaining 7 peers to epoch 6',
      );
      assert.equal(mallory.isGroupExpelled(chId), true);
      await assert.rejects(() => mallory.keysFor(chId, 6));

      // 6) Mathematical Proof: Even holding ALL historical keys + the wire TreeKemCommitBundle,
      // Mallory CANNOT decrypt any UpdatePath node or derive epoch 6 secrets, SFrame keys, or P2P chunks!
      const evilApply = await wireTreeKem.applyTreeKemCommit(
        malloryPreKickSession,
        kickRes.treekemCommit,
        malloryPreKickTk.keyMaterial,
      );
      assert.equal(evilApply.wasRemoved, true);
      assert.equal(evilApply.epochRootSecret.length, 0);
      assert.equal(evilApply.nextSession.removed, true);

      // Direct HPKE attack across EVERY encrypted path secret in the kick commit using EVERY historical private key Mallory ever owned!
      const candidatePrivs = [
        malloryPreKickTk.keyMaterial.initHpkePrivB64Url,
        malloryPreKickTk.keyMaterial.leafHpkePrivB64Url,
        ...malloryAllPrivScalars,
      ];
      for (const upNode of kickRes.treekemCommit.updatePath) {
        for (const encSecret of upNode.encryptedPathSecrets) {
          for (const privB64Url of candidatePrivs) {
            await assert.rejects(
              () =>
                wireTreeKem.hpkeOpenBase(
                  relayMod.b64urlDecode(privB64Url),
                  relayMod.b64urlDecode(encSecret.hpkeEncB64Url),
                  new TextEncoder().encode('nt98-treekem-path-secret-v1'),
                  new Uint8Array(0),
                  relayMod.b64urlDecode(encSecret.ciphertextB64Url),
                ),
              'evicted peer MUST NOT open any UpdatePath HPKE ciphertext',
            );
          }
        }
      }

      // Send confidential app msg, SFrame packet, and P2P chunk at epoch 6 and prove remaining 7 decrypt while Mallory fails!
      const secretE6Text = 'top-secret-post-kick-epoch6-msg';
      const msgE6Id = 'tk-e6-secret';
      assert.equal(await owner.sendAppMessage(chId, msgE6Id, secretE6Text, Date.now()), true);
      await waitUntil(
        () => handles.slice(1, 7).every((h) => msgsByPeer.get(h).some((m) => m.id === msgE6Id)),
        5000,
        'remaining 6 non-owner peers did not decrypt epoch 6 message',
      );
      assert.equal(
        msgsByPeer.get('mallory').some((m) => m.id === msgE6Id),
        false,
        'mallory must never decrypt epoch 6 message',
      );

      // SFrame epoch 6 verification
      const ownerE6Keys = await owner.keysFor(chId, 6);
      const peer6E6Keys = await clients[6].keysFor(chId, 6);
      assert.deepEqual(ownerE6Keys.sframeBase, peer6E6Keys.sframeBase);
      assert.notDeepEqual(ownerE6Keys.sframeBase, malloryPreKickE5Keys.sframeBase);

      const ownerSframe = new W.SframeEpochRing();
      ownerSframe.install(6, Buffer.from(ownerE6Keys.sframeBase));
      const peer6Sframe = new W.SframeEpochRing();
      peer6Sframe.install(6, Buffer.from(peer6E6Keys.sframeBase));
      const mallorySframe = new W.SframeEpochRing();
      mallorySframe.install(5, Buffer.from(malloryPreKickE5Keys.sframeBase));
      mallorySframe.install(6, Buffer.from(malloryPreKickE5Keys.sframeBase)); // naive epoch-reuse guess

      const mediaPlain = Buffer.from('SFRAME-4K60-KEYFRAME-PAYLOAD');
      const sframeCt = ownerSframe.encrypt(6, 0, 1n, mediaPlain);
      assert.deepEqual(peer6Sframe.decrypt(sframeCt), mediaPlain);
      assert.throws(() => mallorySframe.decrypt(sframeCt), 'mallory must fail to decrypt epoch 6 SFrame packet');

      // P2P chunk epoch 6 verification
      const ownerSwarmKeys = await owner.swarmKeysFor(chId, 'xfer-e6');
      const peer6SwarmKeys = await clients[6].swarmKeysFor(chId, 'xfer-e6');
      const p2pPlain = new TextEncoder().encode('P2P-EPOCH-6-CHUNK-CONFIDENTIAL');
      const sealedChunk = await relayMod.sealSwarmChunk(ownerSwarmKeys, 0, p2pPlain);
      const openedChunk = await relayMod.openSwarmChunk(peer6SwarmKeys, 0, sealedChunk);
      assert.deepEqual(openedChunk, p2pPlain);

      const evilSwarmEncKey = await relayMod.exporter(
        malloryPreKickE5Keys.es,
        'nt98-p2p-swarm-v1',
        new TextEncoder().encode('xfer-e6'),
        32,
      );
      await assert.rejects(
        () => relayMod.openSwarmChunk({ encKey: evilSwarmEncKey, baoRootKey: evilSwarmEncKey }, 0, sealedChunk),
        'mallory must fail to decrypt epoch 6 P2P chunk',
      );
    });
  });

  /* ========================================================================
     (b) Pure-TS QR Encoder -> Noisy/Scaled/Rotated RGBA -> decodeQrFromRgba
     ======================================================================== */
  describe('(b) Pure-TS QR Encoder -> Noisy/Scaled/Rotated RGBA -> decodeQrFromRgba Roundtrip', () => {
    function renderMatrixToDistortedRgba(matrix, { modulePx = 5, quiet = 4, angleDeg = 0, noiseRate = 0, lightingWave = false }) {
      const n = matrix.size;
      const totalMod = n + quiet * 2;
      const dim = totalMod * modulePx;
      const rgba = new Uint8ClampedArray(dim * dim * 4);

      const rad = (angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const cx = (dim - 1) / 2;
      const cy = (dim - 1) / 2;

      // Deterministic LCG PRNG for reproducible salt-and-pepper noise
      let rng = 0x98f0055a;
      const nextRand = () => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        return rng / 0x100000000;
      };

      for (let y = 0; y < dim; y++) {
        for (let x = 0; x < dim; x++) {
          const dx = x - cx;
          const dy = y - cy;
          const sx = Math.round(dx * cos + dy * sin + cx);
          const sy = Math.round(-dx * sin + dy * cos + cy);

          let dark = false;
          if (sx >= 0 && sx < dim && sy >= 0 && sy < dim) {
            const mx = Math.floor(sx / modulePx) - quiet;
            const my = Math.floor(sy / modulePx) - quiet;
            if (mx >= 0 && mx < n && my >= 0 && my < n) {
              dark = matrix.modules[my * n + mx] === 1;
            }
          }

          let luma = dark ? 14 : 244;
          if (lightingWave) {
            const shade = 0.72 + 0.28 * Math.sin((x / dim) * Math.PI) * Math.cos(((y / dim) - 0.5) * 1.4);
            luma = Math.round(luma * shade);
          }

          if (noiseRate > 0 && nextRand() < noiseRate) {
            luma = nextRand() < 0.5 ? 5 : 250;
          }

          const idx = (y * dim + x) * 4;
          rgba[idx] = luma;
          rgba[idx + 1] = luma;
          rgba[idx + 2] = luma;
          rgba[idx + 3] = 255;
        }
      }
      return { rgba, width: dim, height: dim };
    }

    test('roundtrips nt98-pair://v1?...#rk=... and nt98-xfer://v1?... across scaling, rotation, uneven lighting, and Reed-Solomon pixel noise', async () => {
      const payloads = [
        'nt98-pair://v1?r=https%3A%2F%2Frelay.agora98.workers.dev&w=srv-nt98-chaos&n=Alpha#rk=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        'nt98-xfer://v1?h=cypher&r=https%3A%2F%2Frelay.agora98.workers.dev&id=tx98#k=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCd',
      ];

      for (const payload of payloads) {
        const mat = qrSvgMod.encodeQrTextToMatrix(payload);
        assert.ok(mat && mat.size >= 21, `encodeQrTextToMatrix failed for ${payload}`);

        const scenarios = [
          { name: 'clean-scaled', modulePx: 4, angleDeg: 0, noiseRate: 0, lightingWave: false },
          { name: 'rotated-9deg-lighting', modulePx: 6, angleDeg: 9, noiseRate: 0, lightingWave: true },
          { name: 'rs-salt-pepper-noise-2.2pct', modulePx: 6, angleDeg: -5, noiseRate: 0.022, lightingWave: true },
        ];

        for (const sc of scenarios) {
          const img = renderMatrixToDistortedRgba(mat, sc);
          const t0 = performance.now();
          const decoded = qrDecoderMod.decodeQrFromRgba(img.rgba, img.width, img.height);
          const dt = performance.now() - t0;
          assert.ok(decoded, `QR decode failed for ${sc.name} on ${payload.slice(0, 16)}`);
          assert.equal(decoded.text, payload, `QR payload mismatch for ${sc.name}`);
          assert.ok(dt < 80, `QR decode exceeded 80ms budget (${dt.toFixed(1)}ms)`);

          // Also exercise QrScannerInput.tsx <-> pureQrDecoder.ts ImageData seam directly without BarcodeDetector
          const viaScanner = await qrScannerMod.decodeQrFromImageSource({
            data: img.rgba,
            width: img.width,
            height: img.height,
          });
          assert.equal(viaScanner, payload, `QrScannerInput seam mismatch for ${sc.name}`);
        }
      }
    });
  });

  /* ========================================================================
     (c) Native OS Capture Client + Perceptual Video Optimizer + Popout Diet
     ======================================================================== */
  describe('(c) Native OS Capture Client, Perceptual Video Optimizer & Popout Loopback Diet', () => {
    test('NativeOsCaptureClient reuses 1 ImageData scratch buffer, emits 0 redundant frames on unchanged, backs off poll, ingests 48kHz stereo PCM, and snaps back on dirty motion', async () => {
      const prevDoc = globalThis.document;
      const prevAndroid = globalThis.__NT98_ANDROID__;
      const prevMediaStream = globalThis.MediaStream;
      const prevImageData = globalThis.ImageData;
      const prevAudioCtx = globalThis.AudioContext;

      const W_PX = 32;
      const H_PX = 18;
      const frameRgba = new Uint8Array(W_PX * H_PX * 4);
      for (let i = 0; i < frameRgba.length; i += 4) {
        frameRgba[i] = 0x10;
        frameRgba[i + 1] = 0xc8;
        frameRgba[i + 2] = 0x55;
        frameRgba[i + 3] = 0xff;
      }
      const frameB64 = Buffer.from(frameRgba).toString('base64');

      // 10 ms stereo 48 kHz s16le PCM (480 frames = 1920 bytes)
      const pcmBuf = Buffer.alloc(480 * 4);
      for (let f = 0; f < 480; f++) {
        const s = Math.round(Math.sin((f / 480) * Math.PI * 2) * 12000);
        pcmBuf.writeInt16LE(s, f * 4);
        pcmBuf.writeInt16LE(-s, f * 4 + 2);
      }
      const pcmB64 = pcmBuf.toString('base64');

      let packetQueue = [
        {
          status: 'frame',
          frameSeq: 1,
          width: W_PX,
          height: H_PX,
          format: 'rgba8',
          dirtyRatioBp: 10_000,
          frameBase64: frameB64,
          audioPcmS16LeBase64: pcmB64,
          audioFrames: 480,
          skippedStaticFrames: 0,
          captureCpuUs: 120,
        },
      ];
      let requestFrameCalls = 0;
      let putImageDataCalls = 0;
      let imageDataAllocCalls = 0;
      let audioProcessInvoked = false;
      const pushedAudioSamples = [];

      class FakeImageData {
        constructor(w, h) {
          imageDataAllocCalls += 1;
          this.width = w;
          this.height = h;
          this.data = new Uint8ClampedArray(w * h * 4);
        }
      }
      class FakeMediaStream {
        constructor(tracks = []) {
          this.id = `ms-fake-${Math.random().toString(36).slice(2, 7)}`;
          this._tracks = [...tracks];
        }
        getTracks() {
          return this._tracks;
        }
        getVideoTracks() {
          return this._tracks.filter((t) => t.kind === 'video');
        }
        getAudioTracks() {
          return this._tracks.filter((t) => t.kind === 'audio');
        }
        addTrack(tr) {
          this._tracks.push(tr);
        }
      }
      class FakeAudioContext {
        constructor() {
          this.sampleRate = 48000;
          this.state = 'running';
        }
        createMediaStreamDestination() {
          return {
            stream: new FakeMediaStream([{ kind: 'audio', enabled: true, readyState: 'live', stop() {} }]),
          };
        }
        createGain() {
          return { gain: { value: 1 }, connect() {}, disconnect() {} };
        }
        createScriptProcessor(bufSize, _inCh, outCh) {
          const node = {
            onaudioprocess: null,
            connect: () => {
              // Trigger one audio callback tick later after PCM push
              setTimeout(() => {
                if (typeof node.onaudioprocess === 'function') {
                  audioProcessInvoked = true;
                  const outL = new Float32Array(bufSize);
                  const outR = new Float32Array(bufSize);
                  node.onaudioprocess({
                    outputBuffer: {
                      numberOfChannels: outCh,
                      getChannelData: (c) => (c === 0 ? outL : outR),
                    },
                  });
                  let peak = 0;
                  for (let i = 0; i < outL.length; i++) peak = Math.max(peak, Math.abs(outL[i]));
                  pushedAudioSamples.push(peak);
                }
              }, 30);
            },
            disconnect() {},
          };
          return node;
        }
        async close() {}
      }

      const fakeVideoTrack = {
        kind: 'video',
        enabled: true,
        readyState: 'live',
        requestFrame() {
          requestFrameCalls += 1;
        },
        stop() {
          this.readyState = 'ended';
        },
      };
      const fakeCanvas = {
        width: W_PX,
        height: H_PX,
        getContext() {
          return {
            putImageData() {
              putImageDataCalls += 1;
            },
          };
        },
        captureStream() {
          return new FakeMediaStream([fakeVideoTrack]);
        },
      };

      globalThis.ImageData = FakeImageData;
      globalThis.MediaStream = FakeMediaStream;
      globalThis.AudioContext = FakeAudioContext;
      globalThis.document = {
        hidden: false,
        createElement(tag) {
          return tag === 'canvas' ? fakeCanvas : {};
        },
        addEventListener() {},
        removeEventListener() {},
      };

      let pollIndex = 0;
      globalThis.__NT98_ANDROID__ = {
        listNativeCaptureTargetsJson: () =>
          JSON.stringify([
            {
              id: 'display:mock-main',
              kind: 'display',
              title: 'Mock Primary Display',
              width: W_PX,
              height: H_PX,
              supportsIsolatedAudio: true,
            },
          ]),
        startNativeScreenAudioCapture: () =>
          JSON.stringify({
            ok: true,
            status: 'active',
            sessionId: 'sess-mock-1',
            actualWidth: W_PX,
            actualHeight: H_PX,
            targetFps: 60,
            audioActive: true,
            audioSampleRate: 48000,
            audioChannels: 2,
            backend: 'MockNativeDaemon',
          }),
        pollNativeScreenAudioPacket: () => {
          const item = packetQueue[Math.min(pollIndex, packetQueue.length - 1)];
          pollIndex += 1;
          return JSON.stringify(item);
        },
        stopNativeScreenAudioCapture: () => true,
      };

      const client = new nativeCaptureMod.NativeOsCaptureClient();
      try {
        const res = await client.start({
          targetId: 'display:mock-main',
          width: W_PX,
          height: H_PX,
          fps: 60,
          captureAudio: true,
        });
        assert.ok(res && res.hasAudioTrack === true);
        assert.equal(requestFrameCalls, 1);
        assert.equal(putImageDataCalls, 1);
        assert.equal(imageDataAllocCalls, 1);
        assert.equal(client.getTelemetry().scratchBufferAllocations, 1);

        // Phase 2: Feed static 'unchanged' packets + audio for >600ms
        packetQueue = [
          {
            status: 'unchanged',
            frameSeq: 1,
            width: W_PX,
            height: H_PX,
            format: 'rgba8',
            dirtyRatioBp: 0,
            frameBase64: null,
            audioPcmS16LeBase64: pcmB64,
            audioFrames: 480,
            skippedStaticFrames: 12,
            captureCpuUs: 20,
          },
        ];
        pollIndex = 0;
        await waitUntil(
          () => client.getTelemetry().currentPollIntervalMs >= nativeCaptureMod.NATIVE_STATIC_POLL_INTERVAL_MS,
          1500,
          'NativeOsCaptureClient did not back off poll interval during static screen',
        );
        // Zero redundant frames rendered while static!
        assert.equal(requestFrameCalls, 1, 'static screen must emit 0 redundant requestFrame() calls');
        assert.equal(putImageDataCalls, 1);
        assert.equal(imageDataAllocCalls, 1);
        assert.ok(audioProcessInvoked && pushedAudioSamples.some((p) => p > 0.05), '48kHz stereo PCM must continue ingesting while video is static');

        // Phase 3: Dirty motion packet arrives -> instant snap-back + still 1 scratch allocation
        packetQueue = [
          {
            status: 'frame',
            frameSeq: 2,
            width: W_PX,
            height: H_PX,
            format: 'rgba8',
            dirtyRatioBp: 2500,
            frameBase64: frameB64,
            audioPcmS16LeBase64: null,
            audioFrames: 0,
            skippedStaticFrames: 12,
            captureCpuUs: 95,
          },
        ];
        pollIndex = 0;
        await waitUntil(() => requestFrameCalls === 2, 1000, 'motion frame did not trigger requestFrame()');
        assert.equal(putImageDataCalls, 2);
        assert.equal(imageDataAllocCalls, 1, 'must reuse single ImageData allocation across motion frames');
        assert.equal(client.getTelemetry().scratchBufferAllocations, 1);
        assert.ok(client.getTelemetry().currentPollIntervalMs <= 20, 'poll interval must snap back on motion');
      } finally {
        await client.stop();
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevAndroid === undefined) delete globalThis.__NT98_ANDROID__;
        else globalThis.__NT98_ANDROID__ = prevAndroid;
        if (prevMediaStream === undefined) delete globalThis.MediaStream;
        else globalThis.MediaStream = prevMediaStream;
        if (prevImageData === undefined) delete globalThis.ImageData;
        else globalThis.ImageData = prevImageData;
        if (prevAudioCtx === undefined) delete globalThis.AudioContext;
        else globalThis.AudioContext = prevAudioCtx;
      }
    });

    test('PerceptualVideoOptimizer drops static 4K bitrate by 65% at scaleResolutionDownBy=1.0, snaps back <5ms on motion, and PopoutLoopbackDiet scales PiP bitrate', async () => {
      let shapingEvents = 0;
      const opt = new meshMod.PerceptualVideoOptimizer({
        onShapingChange: () => {
          shapingEvents += 1;
        },
        hasActiveRemotePeers: () => true,
      });

      const fakeStream = { id: 'screen-4k60', getTracks: () => [], getVideoTracks: () => [], getAudioTracks: () => [] };
      opt.updateConfiguredTargets(60, 35_000_000);
      opt.attachScreenStream(fakeStream);

      const motionStats = opt.getStats();
      assert.equal(motionStats.mode, 'full-motion');
      assert.equal(motionStats.effectiveMaxFps, 60);
      assert.equal(motionStats.effectiveMaxBitrateBps, 35_000_000);
      assert.equal(motionStats.scaleResolutionDownBy, 1.0);

      // Drive motionless activity across >700ms window
      const baseTs = performance.now();
      opt.ingestFrameActivity({ dirtyRatioBp: 0, tsMs: baseTs - 800 });
      opt.ingestFrameActivity({ dirtyRatioBp: 0, tsMs: baseTs });
      await sleep(700);

      const staticStats = opt.getStats();
      assert.equal(staticStats.mode, 'static-saver');
      assert.equal(staticStats.scaleResolutionDownBy, 1.0, 'must preserve 100% native 4K sharpness');
      assert.equal(staticStats.degradationPreference, 'maintain-resolution');
      assert.equal(staticStats.effectiveMaxFps, 10);
      assert.equal(staticStats.effectiveMaxBitrateBps, 12_250_000, '35 Mbps * 0.35 = 12.25 Mbps (-65%)');
      assert.equal(staticStats.estimatedSavingsPct, 65);

      // Motion snap-back latency check (< 5 ms)
      const tSnap0 = performance.now();
      opt.ingestFrameActivity({ dirtyRatioBp: 1800, tsMs: performance.now() });
      const snapDt = performance.now() - tSnap0;
      const restored = opt.getStats();
      assert.equal(restored.mode, 'full-motion');
      assert.equal(restored.effectiveMaxFps, 60);
      assert.equal(restored.effectiveMaxBitrateBps, 35_000_000);
      assert.ok(snapDt < 5.0, `motion snap-back took ${snapDt.toFixed(2)}ms (budget < 5ms)`);
      assert.ok(shapingEvents >= 2);
      opt.dispose();

      // Popout Loopback Diet
      const normalPip = popoutMod.computePopoutLoopbackEncodingBudget({
        windowWidth: 640,
        windowHeight: 420,
        trackWidth: 3840,
        trackHeight: 2160,
        trackFps: 120,
        ecoLowRamMode: false,
        occluded: false,
        devicePixelRatio: 1,
      });
      assert.equal(normalPip.scaleResolutionDownBy, 4);
      assert.equal(normalPip.maxBitrate, 2_600_000);

      const ecoPip = popoutMod.computePopoutLoopbackEncodingBudget({
        windowWidth: 640,
        windowHeight: 420,
        trackWidth: 3840,
        trackHeight: 2160,
        trackFps: 120,
        ecoLowRamMode: true,
        occluded: false,
        devicePixelRatio: 1,
      });
      assert.equal(ecoPip.maxFramerate, 30);
      assert.equal(ecoPip.maxBitrate, 1_800_000);

      const occludedPip = popoutMod.computePopoutLoopbackEncodingBudget({
        windowWidth: 640,
        windowHeight: 420,
        trackWidth: 3840,
        trackHeight: 2160,
        trackFps: 120,
        ecoLowRamMode: false,
        occluded: true,
      });
      assert.equal(occludedPip.maxFramerate, 5);
      assert.equal(occludedPip.maxBitrate, 250_000);
    });
  });

  /* ========================================================================
     (d) 2010 8GB-RAM Bundle & Memory Diet Gate
     ======================================================================== */
  describe('(d) 2010 8GB-RAM Bundle Size Gate, Eco 120-Msg LRU Hydration & Key Zeroization', () => {
    test('built Vite production bundle keeps entry index-*.js < 350 kB and zero chunks > 500 kB', () => {
      const assetsDir = path.join(ROOT, 'dist', 'assets');
      if (!existsSync(assetsDir)) {
        execFileSync('npx', ['vite', 'build'], { cwd: ROOT, stdio: 'pipe' });
      }
      assert.ok(existsSync(assetsDir), 'dist/assets must exist after vite build');
      const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
      const entryFile = jsFiles.find((f) => /^index-.*\.js$/.test(f));
      assert.ok(entryFile, 'dist/assets/index-*.js must exist');

      const entrySize = statSync(path.join(assetsDir, entryFile)).size;
      assert.ok(
        entrySize < 350 * 1024,
        `Entry JS ${entryFile} is ${(entrySize / 1024).toFixed(1)} kB (must be < 350 kB)`,
      );

      for (const f of jsFiles) {
        const sz = statSync(path.join(assetsDir, f)).size;
        assert.ok(
          sz <= 500 * 1024,
          `Chunk ${f} is ${(sz / 1024).toFixed(1)} kB (exceeds 500 kB ceiling)`,
        );
      }
    });

    test('consoleStore Eco Mode caps background channel history at 120 msgs in RAM while hydrating full 180 msgs on demand, and LiveRelayClient zeroizes evicted EpochKeys', async () => {
      // 1) EpochKeys zeroization gate beyond 3-epoch [E-2, E] window
      const client = new relayMod.LiveRelayClient('ecopruner');
      const gId = 'ch-zeroize-gate';
      const secret = relayMod.generateWorkspaceSecretB64Url();
      client.setWorkspaceSecret('ws-zeroize', secret);
      client.registerGroup(gId, 1, 'ws-zeroize');

      const retainedRefs = [];
      for (let e = 1; e <= 8; e++) {
        const k = await client.keysFor(gId, e);
        retainedRefs.push({
          epoch: e,
          es: k.es,
          keystrokeKey: k.keystrokeKey,
          sframeBase: k.sframeBase,
        });
      }
      const evicted = client.pruneAndZeroizeGroupEpochs(gId, 8);
      assert.ok(evicted >= 5, `expected >= 5 evicted epochs, got ${evicted}`);

      // Epochs 1..5 must be strictly zeroized (`fill(0)`)
      for (const item of retainedRefs.slice(0, 5)) {
        assert.equal(item.es.every((b) => b === 0), true, `epoch ${item.epoch} es not zeroized`);
        assert.equal(
          item.keystrokeKey.every((b) => b === 0),
          true,
          `epoch ${item.epoch} keystrokeKey not zeroized`,
        );
        assert.equal(
          item.sframeBase.every((b) => b === 0),
          true,
          `epoch ${item.epoch} sframeBase not zeroized`,
        );
      }
      // Active 3-epoch window [6, 7, 8] remains intact
      for (const item of retainedRefs.slice(5)) {
        assert.equal(item.es.some((b) => b !== 0), true, `active epoch ${item.epoch} must remain non-zero`);
      }

      // 2) consoleStore 120-msg Eco background LRU + on-demand encrypted localStorage hydration
      const prevEcoPref = storeMod.ecoModePreference();
      let createdSrvId = '';
      try {
        storeMod.setEcoModePreference('off');
        await storeMod.createServerOneClick('Eco Diet Gate');
        const srv = storeMod.activeServer();
        createdSrvId = srv.id;
        const chPrimary = storeMod.activeChannelId();
        await storeMod.createTextChannel('eco-bg-history');
        const chBg = storeMod.activeChannelId();
        assert.notEqual(chBg, chPrimary);

        const inv = relayMod.parseAgoraInviteUri(storeMod.getActiveWorkspaceInviteUri());
        const wsSec = inv.secretB64Url;
        const now = Date.now();
        const syntheticHistory = Array.from({ length: 180 }, (_, idx) => ({
          id: `eco-hist-${idx}`,
          channelId: chBg,
          timestampHms: '00:00:00',
          committedAtMs: now - (200 - idx) * 1000,
          senderLeaf: 0,
          senderHandle: 'operator',
          body: `Eco history message #${idx}`,
          mlsEpoch: 1,
        }));
        const encBlob = await relayMod.encryptHistorySnapshot(wsSec, chBg, syntheticHistory);
        localStorage.setItem(`nt98.enc_hist.v4:${srv.id}:${chBg}`, encBlob);

        // Load full 180 messages while chBg is active
        storeMod.selectChannel(chBg);
        await waitUntil(
          () => (storeMod.messagesByChannel()[chBg]?.length ?? 0) === 180,
          3000,
          'chBg did not hydrate 180 messages before Eco trim',
        );

        // Switch away to chPrimary and enable Eco Mode -> background chBg trimmed to 120 in RAM
        storeMod.selectChannel(chPrimary);
        storeMod.setEcoModePreference('on');
        assert.equal(storeMod.ecoLowRamMode(), true);
        assert.equal(
          storeMod.messagesByChannel()[chBg]?.length,
          120,
          'Eco Mode must cap background channel RAM to 120 messages',
        );

        // Switch back to chBg -> on-demand hydration restores all 180 messages from encrypted storage!
        storeMod.selectChannel(chBg);
        await waitUntil(
          () => (storeMod.messagesByChannel()[chBg]?.length ?? 0) === 180,
          3000,
          'switching back to chBg did not hydrate full 180 messages on demand',
        );
      } finally {
        if (createdSrvId) storeMod.deleteOrLeaveServer(createdSrvId);
        storeMod.setEcoModePreference(prevEcoPref);
      }
    });
  });
});
