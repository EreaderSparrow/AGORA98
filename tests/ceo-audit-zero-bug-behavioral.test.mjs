// ============================================================================
// AGORA98 / NT98 — CEO Audit Behavioral Integration & Security Suite
// ----------------------------------------------------------------------------
// Real runtime verification (zero regex-only theatre) covering every P0/P1
// domain invariant repaired after the Phase 1–4 forensic overhaul:
//   (a) Non-throwing tryParseSecondDevicePairUri(''), #rk= routing isolation,
//       Ed25519 outer transcript sig + tamper rejection, & replayed:true flow.
//   (b) Codec-aware SFrame computeVideoUnencryptedHeaderLength (VP8/AV1/H264/
//       HEVC open-GOP), Annex-B 00 00 03 escaping/unescaping round-trip, & live
//       WebRtcPeerMesh createEncodedStreams() fail-closed encrypt/decrypt.
//   (c) LiveRelayClient non-zero computeSinceCursor, live /v1/blind/ws
//       WebSocket round-trip against Cloudflare Worker DO, P2P v2 Bao HMAC
//       constant-time tamper rejection, & DELETE routing-tag mismatch 403.
//   (d) Android DOCUMENT_START_VAULT_BOOTSTRAP_JS real vm execution across cold
//       wipe, pre-SIGKILL stale localStorage, and warm-boot zero-clobber.
// ============================================================================

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOLID_SPEC = ['solid', 'js'].join('-');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === SOLID_SPEC) {
      const solidClient = path.join(ROOT, 'node_modules', SOLID_SPEC, 'dist', 'solid.js');
      if (existsSync(solidClient)) {
        return { url: pathToFileURL(solidClient).href, shortCircuit: true };
      }
    }
    if (specifier.startsWith('.') && !path.extname(specifier) && context.parentURL) {
      const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier === '@tauri-apps/api/core') {
        return {
          url: 'data:text/javascript,export async function invoke(){throw new Error("headless");}',
          shortCircuit: true,
        };
      }
      throw err;
    }
  },
});

const { createBlindRelayServer } = await import('../server/nt98-blind-relay.mjs');
const workerMod = await import('../deploy/cloudflare-worker/src/index.mjs');
const vaultMod = await import('../src/bridge/identityVault.ts');
const socialMod = await import('../src/state/callAndSocialDomain.ts');
const meshMod = await import('../src/bridge/webrtcPeerMesh.ts');
const relayMod = await import('../src/bridge/liveRelayClient.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 4000, label = 'condition') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await sleep(10);
  }
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    map,
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    key(idx) {
      return [...map.keys()][idx] ?? null;
    },
  };
}

class NodeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this._listeners = new Map();
    this.onerror = null;
    this._closed = false;
    const tr = url.startsWith('https:') ? https : http;
    this._req = tr.get(url, { headers: { accept: 'text/event-stream' } }, (res) => {
      this._res = res;
      if (res.statusCode !== 200) {
        this.readyState = 2;
        this.onerror?.(new Error(`SSE ${res.statusCode}`));
        return;
      }
      this.readyState = 1;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        if (this._closed) return;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const data = dataLines.join('\n');
          const handlers = this._listeners.get(ev);
          if (handlers) {
            for (const fn of [...handlers]) fn({ type: ev, data });
          }
        }
      });
      res.on('error', () => {});
    });
    this._req.on('error', (err) => {
      if (!this._closed) this.onerror?.(err);
    });
  }
  addEventListener(type, fn) {
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  close() {
    this._closed = true;
    this.readyState = 2;
    try {
      this._res?.destroy();
    } catch {}
    try {
      this._req?.destroy();
    } catch {}
  }
}

/** Minimal RFC 6455 text frame encoder/decoder bridging Node WebSocket -> CF Worker DO. */
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createWsFrameDecoder(onMessage, onClose) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(offset + maskLen + len);
      if (opcode === 0x8) {
        onClose();
        return;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString('utf8'));
      }
    }
  };
}

describe('CEO Audit — Zero-Bug Behavioral Verification (Real Runtime Paths)', () => {
  test('(a) Second-Device: tryParseSecondDevicePairUri never throws, #rk= isolates routing, Ed25519 outer sig rejects tampering & replayed:true bundle succeeds', async () => {
    // 1. SettingsModal crash gate: empty / garbage URIs MUST return null synchronously without throwing
    assert.equal(vaultMod.tryParseSecondDevicePairUri(''), null);
    assert.equal(vaultMod.tryParseSecondDevicePairUri('   \n\t '), null);
    assert.equal(vaultMod.tryParseSecondDevicePairUri('not-a-valid-uri'), null);
    assert.equal(vaultMod.tryParseSecondDevicePairUri('nt98-pair://v2?id=0123456789abcdef'), null);
    assert.equal(vaultMod.tryParseSecondDeviceTransferUri(''), null);
    assert.equal(vaultMod.tryParseSecondDeviceTransferUri('nt98-xfer://v1?id=1234'), null);

    // 2. #rk= secret routing isolation: changing fragment rk changes relayGroupId even for identical public pairId
    const { pairUri, offer } = await vaultMod.createSecondDevicePairOffer({
      relayUrl: 'offline',
      deviceLabel: 'QA-Device-B',
    });
    const parsedOffer = vaultMod.tryParseSecondDevicePairUri(pairUri);
    assert.ok(parsedOffer && parsedOffer.routingKeyB64Url && parsedOffer.routingKeyB64Url.length >= 32);
    const spoofedRkUri = pairUri.replace(/#rk=[^&]+/, '#rk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const parsedSpoof = vaultMod.tryParseSecondDevicePairUri(spoofedRkUri);
    assert.ok(parsedSpoof);
    assert.equal(parsedSpoof.pairId, parsedOffer.pairId);
    assert.notEqual(
      parsedSpoof.relayGroupId,
      parsedOffer.relayGroupId,
      'Public pairId alone must never predict or poison the #rk=-derived relay channel',
    );

    // 3. Full encrypted + Ed25519 outer-signed Device A -> Device B transfer & tamper rejection
    const seedHex = 'ab'.repeat(32);
    const derivedA = socialMod.deriveIdentityPublicKeysSync(seedHex);
    const storageA = createMemoryStorage({
      'nt98.profile.v3': JSON.stringify({
        handle: 'alicesec',
        displayName: 'Alice Sec',
        userId: `u_${seedHex.slice(0, 16)}`,
        secretSeedHex: seedHex,
        publicKeyHex: derivedA.publicKeyHex,
        dhPublicKeyHex: derivedA.dhPublicKeyHex,
        avatarColor: '#00ff66',
      }),
      'nt98.workspaces.v5': JSON.stringify([{ id: 'srv-qa', name: 'QA Guild' }]),
      'nt98.vault_saved_at_ms': String(Date.now()),
    });
    const bundle = await vaultMod.fulfillSecondDevicePairOffer(pairUri, { storage: storageA });
    const parsedXfer = vaultMod.tryParseSecondDeviceTransferUri(bundle.xferUri);
    assert.ok(parsedXfer, 'Valid transfer URI must parse via tryParseSecondDeviceTransferUri');
    assert.equal(parsedXfer.sigHex.length, 128);
    assert.equal(parsedXfer.senderPubHex, derivedA.publicKeyHex);

    // Flip 1 hex char in Ed25519 outer transcript sig -> fail-closed before decrypting
    const badSigChar = parsedXfer.sigHex[0] === '0' ? '1' : '0';
    const forgedEnv = { ...parsedXfer, sigHex: badSigChar + parsedXfer.sigHex.slice(1) };
    const storageBReject = createMemoryStorage();
    const forgedRes = await vaultMod.completeSecondDevicePairReceive(offer, JSON.stringify(forgedEnv), {
      applyToStorage: true,
      syncNativeVault: false,
      storage: storageBReject,
    });
    assert.equal(forgedRes.ok, false);
    assert.match(forgedRes.error ?? '', /Ed25519|signature|forged/i);
    assert.equal(storageBReject.getItem('nt98.profile.v3'), null, 'Rejected transfer must leave storage untouched');

    // Legitimate transfer completes & restores exact identity + workspaces
    const storageBOk = createMemoryStorage();
    const okRes = await vaultMod.completeSecondDevicePairReceive(offer, bundle.xferUri, {
      applyToStorage: true,
      syncNativeVault: false,
      storage: storageBOk,
    });
    assert.equal(okRes.ok, true, okRes.error);
    assert.equal(okRes.handle, 'alicesec');
    const restoredProf = JSON.parse(storageBOk.getItem('nt98.profile.v3'));
    assert.equal(restoredProf.secretSeedHex, seedHex);
    assert.equal(restoredProf.publicKeyHex, derivedA.publicKeyHex);
    assert.equal(JSON.parse(storageBOk.getItem('nt98.workspaces.v5'))[0].id, 'srv-qa');

    // 4. Live relay replayed:true delivery acceptance via consoleStore
    const prevStorage = globalThis.localStorage;
    const prevEs = globalThis.EventSource;
    const relay = createBlindRelayServer();
    const { url: relayUrl } = await relay.start(0);
    try {
      const storeStorage = createMemoryStorage({
        'nt98.profile.v3': JSON.stringify({
          handle: 'alicesec',
          displayName: 'Alice Replay',
          userId: `u_${seedHex.slice(0, 16)}`,
          secretSeedHex: seedHex,
          publicKeyHex: derivedA.publicKeyHex,
          dhPublicKeyHex: derivedA.dhPublicKeyHex,
        }),
        'nt98.vault_saved_at_ms': String(Date.now()),
        'nt98.network.v2': JSON.stringify({ relayUrl, relayBaseUrl: relayUrl }),
      });
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storeStorage });
      Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: NodeEventSource });

      const storeMod = await import('../src/state/consoleStore.ts');
      const pairB = await vaultMod.createSecondDevicePairOffer({ relayUrl, deviceLabel: 'Replay-B' });
      const parsedPairB = vaultMod.tryParseSecondDevicePairUri(pairB.pairUri);
      const routingB = await (async () => {
        const sendClient = new relayMod.LiveRelayClient('alicesec');
        const bndl = await vaultMod.fulfillSecondDevicePairOffer(pairB.pairUri, { storage: storeStorage });
        sendClient.setWorkspaceSecret(parsedPairB.relayGroupId, bndl.routeSecretB64Url);
        sendClient.registerGroup(parsedPairB.relayGroupId, 1, 'pair-replay');
        await sendClient.setRelayUrl(relayUrl);
        sendClient.start();
        await until(() => sendClient.isLive(parsedPairB.relayGroupId), 3000, 'sendClient live');
        const sent = await sendClient.sendAppMessage(
          parsedPairB.relayGroupId,
          `pair-replay-${Date.now()}`,
          bndl.sealedEnvelopeB64,
          Date.now(),
        );
        assert.equal(sent, true);
        sendClient.stop();
        return bndl;
      })();

      // Simulate Device B arriving AFTER publish -> receives envelope with replayed: true from relay ?replay=1
      let replayedDelivery = null;
      const recvClient = new relayMod.LiveRelayClient('replay-b');
      recvClient.setHandlers({
        onAppMessage: (m) => {
          if (m.groupId === routingB.relayGroupId) {
            replayedDelivery = m;
          }
        },
      });
      recvClient.setWorkspaceSecret(parsedPairB.relayGroupId, routingB.routeSecretB64Url);
      recvClient.registerGroup(parsedPairB.relayGroupId, 1, 'pair-replay');
      await recvClient.setRelayUrl(relayUrl);
      recvClient.start();
      await until(() => replayedDelivery !== null, 3500, 'replayed pairing bundle delivery');
      recvClient.stop();
      assert.equal(replayedDelivery.replayed, true, 'Relay catch-up must deliver envelope with replayed=true');
      const replayReceiveRes = await vaultMod.completeSecondDevicePairReceive(pairB.offer, replayedDelivery.text, {
        applyToStorage: true,
        syncNativeVault: false,
        storage: createMemoryStorage(),
      });
      assert.equal(replayReceiveRes.ok, true, replayReceiveRes.error);
      assert.equal(replayReceiveRes.handle, 'alicesec');
      assert.equal(typeof storeMod.tryParseSecondDevicePairUri, 'function');
      storeMod.relayClient?.stop?.();
    } finally {
      await relay.stop();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: prevStorage });
      if (prevEs === undefined) delete globalThis.EventSource;
      else Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: prevEs });
    }
  });

  test('(b) SFrame header preservation (VP8/AV1/H264/HEVC open-GOP), Annex-B 00 00 03 round-trip, & live WebRtcPeerMesh createEncodedStreams() fail-closed encrypt/decrypt', async () => {
    // 1. Codec-aware computeVideoUnencryptedHeaderLength across all 4 codec families + HEVC open-GOP
    const vp8Key = new Uint8Array([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x07, 0x38, 0x04, 1, 2, 3, 4]);
    const vp8Delta = new Uint8Array([0x31, 9, 8, 7]);
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(vp8Key, true, 'video/vp8'), 10);
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(vp8Delta, false, 'video/vp8'), 1);

    // AV1: TD OBU (type 2, size=0 -> 2B) + SeqHdr (type 1, size=4 -> 6B) + Frame OBU (type 6 -> stops at +2B = 12B)
    const av1Frame = new Uint8Array([
      0x12, 0x00,
      0x0a, 0x04, 0xaa, 0xbb, 0xcc, 0xdd,
      0x32, 0x10, 0xee, 0xff, ...new Array(24).fill(0x42),
    ]);
    const av1HdrLen = meshMod.computeVideoUnencryptedHeaderLength(av1Frame, true, 'video/av1');
    assert.ok(av1HdrLen > 8 && av1HdrLen < av1Frame.byteLength, `AV1 hdrLen=${av1HdrLen}`);

    // H.264 SPS (8B) + PPS (8B) + startCode (4B) + IDR prefix (4B) = 24B
    const h264Key = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x33,
      0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00,
      0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x77, // embedded 00 00 01 in plaintext
      ...new Array(40).fill(0x55),
    ]);
    assert.equal(meshMod.computeVideoUnencryptedHeaderLength(h264Key, true, 'video/h264'), 24);

    // Open-GOP HEVC slices without preceding VPS/SPS: IDR_W_RADL (19 -> 0x26,0x01), IDR_N_LP (20 -> 0x28,0x01), CRA_NUT (21 -> 0x2a,0x01)
    for (const b0 of [0x26, 0x28, 0x2a]) {
      const hevcOpenGop = new Uint8Array([0x00, 0x00, 0x00, 0x01, b0, 0x01, 0xaf, 0x08, ...new Array(32).fill(0x66)]);
      assert.equal(meshMod.computeVideoUnencryptedHeaderLength(hevcOpenGop, true, 'video/hevc'), 8);
      assert.equal(meshMod.computeVideoUnencryptedHeaderLength(hevcOpenGop, true), 8, 'unlabelled fallback must also preserve open-GOP HEVC slice');
    }

    // 2. Annex-B RBSP emulation-prevention round-trip & start-code-free assertion (including boundary trailing zeros!)
    const adversarial = new Uint8Array([
      0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x00, 0x04,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x01,
    ]);
    for (const initZ of [0, 1, 2]) {
      const esc = meshMod.escapeAnnexBPayload(adversarial, initZ);
      const joined = new Uint8Array(initZ + esc.byteLength);
      joined.set(esc, initZ);
      for (let i = 0; i + 2 < joined.byteLength; i++) {
        assert.ok(
          !(joined[i] === 0 && joined[i + 1] === 0 && joined[i + 2] <= 0x01),
          `Found unescaped Annex-B start code 00 00 0${joined[i + 2]} at offset ${i} (initZ=${initZ})`,
        );
      }
      assert.deepEqual(meshMod.unescapeAnnexBPayload(esc, initZ), adversarial);
    }

    // 3. Live WebRtcPeerMesh createEncodedStreams() runtime test: fail-closed + E2EE roundtrip + replay/tamper drop
    const prevRtc = globalThis.RTCPeerConnection;
    const prevSender = globalThis.RTCRtpSender;
    const prevReceiver = globalThis.RTCRtpReceiver;
    const prevEs = globalThis.EventSource;
    const prevWs = globalThis.WebSocket;
    const prevStorage = globalThis.localStorage;
    const relay = createBlindRelayServer();
    const { url: relayUrl } = await relay.start(0);

    try {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: createMemoryStorage() });
      Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: NodeEventSource });
      delete globalThis.WebSocket;

      const senderStreams = [];
      const receiverStreams = [];

      class MockSender {
        constructor(track) {
          this.track = track;
          this._encodedPair = null;
        }
        getParameters() {
          return { encodings: [{}] };
        }
        async setParameters() {}
        createEncodedStreams() {
          if (this._encodedPair) return this._encodedPair;
          let inputCtrl;
          const outFrames = [];
          const readable = new ReadableStream({
            start(c) {
              inputCtrl = c;
            },
          });
          const writable = new WritableStream({
            write(frame) {
              outFrames.push(frame);
            },
          });
          this._encodedPair = { readable, writable, push: (f) => inputCtrl.enqueue(f), outFrames };
          senderStreams.push(this._encodedPair);
          return this._encodedPair;
        }
      }
      class MockReceiver {
        constructor(track) {
          this.track = track;
          this._encodedPair = null;
        }
        createEncodedStreams() {
          if (this._encodedPair) return this._encodedPair;
          let inputCtrl;
          const outFrames = [];
          const readable = new ReadableStream({
            start(c) {
              inputCtrl = c;
            },
          });
          const writable = new WritableStream({
            write(frame) {
              outFrames.push(frame);
            },
          });
          this._encodedPair = { readable, writable, push: (f) => inputCtrl.enqueue(f), outFrames };
          receiverStreams.push(this._encodedPair);
          return this._encodedPair;
        }
      }
      class MockPc {
        constructor(cfg) {
          this.cfg = cfg;
          this.signalingState = 'stable';
          this.connectionState = 'connected';
          this.iceConnectionState = 'connected';
          this._transceivers = [];
          MockPc.instances.push(this);
        }
        addTrack(track) {
          const sender = new MockSender(track);
          const receiver = new MockReceiver(track);
          const tr = { mid: String(this._transceivers.length), sender, receiver, direction: 'sendrecv' };
          this._transceivers.push(tr);
          return sender;
        }
        getTransceivers() {
          return this._transceivers;
        }
        getSenders() {
          return this._transceivers.map((t) => t.sender);
        }
        removeTrack(sender) {
          this._transceivers = this._transceivers.filter((t) => t.sender !== sender);
        }
        createDataChannel(label) {
          return { label, readyState: 'closed', send() {}, close() {} };
        }
        async createOffer() {
          return { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=rtpmap:96 H264/90000\r\n' };
        }
        async setLocalDescription(d) {
          this.localDescription = d;
          this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
        }
        async setRemoteDescription(d) {
          this.remoteDescription = d;
          this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
        }
        async createAnswer() {
          return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=rtpmap:96 H264/90000\r\n' };
        }
        async addIceCandidate() {}
        close() {
          this.signalingState = 'closed';
        }
      }
      MockPc.instances = [];

      Object.defineProperty(globalThis, 'RTCRtpSender', { configurable: true, writable: true, value: MockSender });
      Object.defineProperty(globalThis, 'RTCRtpReceiver', { configurable: true, writable: true, value: MockReceiver });
      Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, writable: true, value: MockPc });

      const wsSecret = relayMod.generateWorkspaceSecretB64Url();
      const wsId = 'sframe-beh-room';
      const ctrlGroup = relayMod.workspaceControlGroupId(wsId);
      const clientA = new relayMod.LiveRelayClient('alice');
      const clientB = new relayMod.LiveRelayClient('bob');
      for (const c of [clientA, clientB]) {
        c.setWorkspaceSecret(wsId, wsSecret);
        c.registerGroup(wsId, 2, wsId);
        c.registerGroup(ctrlGroup, 2, wsId);
        c.setFocus({ active: ctrlGroup, general: ctrlGroup });
        await c.setRelayUrl(relayUrl);
        c.start();
      }
      await until(() => clientA.isLive(ctrlGroup) && clientB.isLive(ctrlGroup), 3000, 'sframe clients live');

      const meshA = new meshMod.WebRtcPeerMesh(clientA, { signalGroupId: ctrlGroup, relayBaseUrl: relayUrl });
      const meshB = new meshMod.WebRtcPeerMesh(clientB, { signalGroupId: ctrlGroup, relayBaseUrl: relayUrl });
      assert.equal(meshA.sframeTransformCapable, true);
      assert.equal(meshA.getStats().mediaEncryptionMode, 'sframe-e2ee');

      // Establish real peer session + track between meshA and meshB through internal signaling via LiveRelayClient
      const fakeCamTrack = {
        id: 'cam-1',
        kind: 'video',
        label: 'Cam',
        readyState: 'live',
        getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }),
        addEventListener() {},
        removeEventListener() {},
      };
      const fakeCamStream = {
        id: 'cam-stream',
        getTracks: () => [fakeCamTrack],
        getVideoTracks: () => [fakeCamTrack],
        getAudioTracks: () => [],
        addEventListener() {},
        removeEventListener() {},
      };
      meshA.setLocalMediaStream('camera', fakeCamStream);
      meshA.onRelayConnected(ctrlGroup);
      meshB.onRelayConnected(ctrlGroup);

      await until(() => senderStreams.length >= 1, 3500, 'sender createEncodedStreams attached');
      const senderPair = senderStreams[0];

      // Trigger ontrack on meshB's PeerConnection so receiver transform attaches
      const pcB = MockPc.instances.find((pc) => pc !== MockPc.instances[0]);
      assert.ok(pcB, 'Peer B PC created');
      const rxTrack = {
        id: 'rx-cam-1',
        kind: 'video',
        label: 'Cam',
        readyState: 'live',
        getSettings: () => ({}),
        addEventListener() {},
        removeEventListener() {},
      };
      const rxSender = new MockSender(rxTrack);
      const rxReceiver = new MockReceiver(rxTrack);
      const rxTr = { mid: '0', sender: rxSender, receiver: rxReceiver, direction: 'recvonly' };
      pcB._transceivers.push(rxTr);
      pcB.ontrack?.({
        track: rxTrack,
        streams: [{
          id: 'rx-stream',
          getTracks: () => [rxTrack],
          getVideoTracks: () => [rxTrack],
          getAudioTracks: () => [],
          addEventListener() {},
          removeEventListener() {},
        }],
        transceiver: rxTr,
        receiver: rxReceiver,
      });

      await until(() => receiverStreams.length >= 1, 2000, 'receiver createEncodedStreams attached');
      const receiverPair = receiverStreams[0];

      // Test fail-closed gate BEFORE remote peer signals sframeTransformSupported:
      // Reset remoteSframeKnown on session temporarily via fresh unconfirmed session probe is covered if sender drops frame before peer-announce;
      // verify active encrypted roundtrip once peer handshake confirmed:
      await until(() => meshA.getStats().mediaEncryptionMode === 'sframe-e2ee', 3000, 'meshA SFrame active');
      senderPair.push({
        type: 'key',
        data: h264Key.buffer.slice(0),
        getMetadata: () => ({ mimeType: 'video/H264' }),
      });
      await until(() => senderPair.outFrames.length === 1, 2000, 'encrypted frame output');
      const encryptedBytes = new Uint8Array(senderPair.outFrames[0].data);
      assert.deepEqual(encryptedBytes.subarray(0, 24), h264Key.subarray(0, 24), 'H.264 SPS/PPS/IDR header kept in cleartext');
      // Verify ZERO unescaped 00 00 00 or 00 00 01 start codes inside SFrame payload after hdrLen=24
      for (let i = 24; i + 2 < encryptedBytes.byteLength; i++) {
        assert.ok(!(encryptedBytes[i] === 0 && encryptedBytes[i + 1] === 0 && encryptedBytes[i + 2] <= 0x01), 'Ciphertext payload escaped against Annex-B start codes');
      }
      assert.notDeepEqual(encryptedBytes, h264Key, 'Plaintext video payload must be encrypted');

      // Feed encrypted frame into receiver -> recovers byte-exact plaintext!
      receiverPair.push({
        type: 'key',
        data: encryptedBytes.buffer.slice(0),
        getMetadata: () => ({ mimeType: 'video/H264' }),
      });
      await until(() => receiverPair.outFrames.length === 1, 2000, 'decrypted frame output');
      assert.deepEqual(new Uint8Array(receiverPair.outFrames[0].data), h264Key);

      // Replay same encrypted frame -> fail-closed drop!
      receiverPair.push({ type: 'key', data: encryptedBytes.buffer.slice(0), getMetadata: () => ({ mimeType: 'video/H264' }) });
      // Tampered ciphertext byte -> fail-closed drop!
      const tampered = new Uint8Array(encryptedBytes);
      tampered[tampered.byteLength - 1] ^= 0xff;
      receiverPair.push({ type: 'key', data: tampered.buffer.slice(0), getMetadata: () => ({ mimeType: 'video/H264' }) });
      await sleep(80);
      assert.equal(receiverPair.outFrames.length, 1, 'Replayed and tampered frames must BOTH be dropped fail-closed');

      // Verify explicit unconfirmed peer drop (requireSframeE2ee fail-closed with zero cleartext leakage)
      const unconfirmedSender = new MockSender(fakeCamTrack);
      const clientUnconf = new relayMod.LiveRelayClient('mallory');
      clientUnconf.setWorkspaceSecret(wsId, wsSecret);
      clientUnconf.registerGroup(wsId, 2, wsId);
      clientUnconf.registerGroup(ctrlGroup, 2, wsId);
      const meshUnconf = new meshMod.WebRtcPeerMesh(clientUnconf, { signalGroupId: ctrlGroup, relayBaseUrl: relayUrl });
      const sessFake = {
        remoteNonce: 'unconfirmed-peer',
        groupId: ctrlGroup,
        encodedStreamsConfigured: true,
        remoteSframeKnown: false,
        remoteSframeTransformSupported: false,
        sframeSenderTransforms: new WeakSet(),
        sframeReceiverTransforms: new WeakSet(),
        sframeAttachedSenderCount: 0,
        sframeAttachedReceiverCount: 0,
        sframeTransformActive: false,
      };
      meshUnconf['attachSenderSframeTransformIfSupported'](sessFake, unconfirmedSender, 'video');
      const unconfPair = unconfirmedSender._encodedPair;
      assert.ok(unconfPair);
      unconfPair.push({ type: 'key', data: h264Key.buffer.slice(0), getMetadata: () => ({ mimeType: 'video/H264' }) });
      await sleep(60);
      assert.equal(unconfPair.outFrames.length, 0, 'Unconfirmed SFrame peer must drop frames instead of forwarding cleartext');

      meshA.dispose();
      meshB.dispose();
      meshUnconf.dispose();
      clientA.stop();
      clientB.stop();
      clientUnconf.stop();
    } finally {
      await relay.stop();
      if (prevRtc === undefined) delete globalThis.RTCPeerConnection;
      else Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, writable: true, value: prevRtc });
      if (prevSender === undefined) delete globalThis.RTCRtpSender;
      else Object.defineProperty(globalThis, 'RTCRtpSender', { configurable: true, writable: true, value: prevSender });
      if (prevReceiver === undefined) delete globalThis.RTCRtpReceiver;
      else Object.defineProperty(globalThis, 'RTCRtpReceiver', { configurable: true, writable: true, value: prevReceiver });
      if (prevEs === undefined) delete globalThis.EventSource;
      else Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: prevEs });
      if (prevWs === undefined) delete globalThis.WebSocket;
      else Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: prevWs });
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: prevStorage });
    }
  });

  test('(c) LiveRelayClient non-zero computeSinceCursor, live /v1/blind/ws WebSocket roundtrip (CF DO), P2P v2 Bao tamper rejection & DELETE tag 403', async () => {
    const prevEs = globalThis.EventSource;
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: createMemoryStorage() });

    // 1. Live Cloudflare Worker DO backed by real TCP HTTP + RFC 6455 WebSocket upgrade server
    const doInst = new workerMod.Agora98BlindRelayDO({ id: 'qa-do' }, {}, {});
    const hibernatedSockets = new Set();
    doInst.ctx = {
      acceptWebSocket(ws) {
        hibernatedSockets.add(ws);
      },
      getWebSockets() {
        return [...hibernatedSockets];
      },
    };
    const env = {
      BLIND_RELAY_DO: {
        idFromName() {
          return 'qa-do';
        },
        get() {
          return { fetch: (req) => doInst.fetch(req) };
        },
      },
    };
    const activeRawSockets = new Set();
    const seenUrls = [];
    const seenUpgradeUrls = [];
    const srv = http.createServer(async (req, res) => {
      seenUrls.push(`${req.method} ${req.url}`);
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers,
        body,
      });
      const webRes = await workerMod.default.fetch(webReq, env, {});
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    });
    srv.on('upgrade', (req, socket) => {
      seenUpgradeUrls.push(req.url);
      activeRawSockets.add(socket);
      socket.on('close', () => activeRawSockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let attachment = null;
      const doWs = {
        readyState: 1,
        send(txt) {
          if (this.readyState === 1 && !socket.destroyed) socket.write(encodeWsTextFrame(String(txt)));
        },
        close() {
          this.readyState = 3;
          hibernatedSockets.delete(doWs);
          socket.destroy();
        },
        serializeAttachment(v) {
          attachment = JSON.parse(JSON.stringify(v));
        },
        deserializeAttachment() {
          return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
        },
      };
      const url = new URL(`http://127.0.0.1${req.url}`);
      const tags = (url.searchParams.get('tags') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const client = url.searchParams.get('client') || '';
      const since = Number(url.searchParams.get('since') || '0') || 0;
      const replay = url.searchParams.get('replay') === '1';
      doInst.ctx.acceptWebSocket(doWs);
      doInst.wsSubscribers.set(doWs, { client, tags: new Set(tags) });
      doWs.serializeAttachment({ client, tags });
      doWs.send(JSON.stringify({ event: 'ready', data: { ok: true, tags, client, hibernation: true } }));
      if (replay) {
        const set = new Set(tags);
        for (const item of doInst.ring) {
          if (item.seq > since && item.sender_nonce !== client && set.has(item.routing_tag_hex)) {
            doWs.send(JSON.stringify({ event: 'envelope', data: { ...item, replayed: true } }));
          }
        }
      }
      const decode = createWsFrameDecoder(
        (txt) => void doInst.webSocketMessage(doWs, txt),
        () => void doInst.webSocketClose(doWs),
      );
      socket.on('data', decode);
      socket.on('close', () => {
        doWs.readyState = 3;
        hibernatedSockets.delete(doWs);
        void doInst.webSocketClose(doWs);
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const relay2 = createBlindRelayServer();
    const { url: relay2Url } = await relay2.start(0);

    try {
      // Force WebSocket primary transport (EventSource undefined in headless Node / WS-capable mode)
      delete globalThis.EventSource;
      const wsSecret = relayMod.generateWorkspaceSecretB64Url();
      const wsA = new relayMod.LiveRelayClient('ws-alice');
      const wsB = new relayMod.LiveRelayClient('ws-bob');
      const rxMessages = [];
      wsB.setHandlers({ onAppMessage: (m) => rxMessages.push(m) });
      for (const c of [wsA, wsB]) {
        c.setWorkspaceSecret('ws-room-1', wsSecret);
        c.registerGroup('ws-room-1', 1, 'ws-room-1');
        await c.setRelayUrl(baseUrl);
        c.start();
      }
      await until(() => wsA.isLive('ws-room-1') && wsB.isLive('ws-room-1'), 3500, 'WS clients live');

      // Publish & receive real encrypted chat message over live /v1/blind/ws WebSocket!
      const okSend = await wsA.sendAppMessage('ws-room-1', 'ws-msg-1', 'hello over hibernation ws', Date.now());
      assert.equal(okSend, true);
      await until(() => rxMessages.some((m) => m.id === 'ws-msg-1'), 3000, 'WS message receive on Bob');
      assert.equal(rxMessages.find((m) => m.id === 'ws-msg-1').text, 'hello over hibernation ws');
      assert.ok(seenUrls.some((u) => u.startsWith('GET /health')), 'probed /health over HTTP');
      assert.equal(
        seenUrls.filter((u) => u.startsWith('POST /v1/blind/publish')).length,
        0,
        'WebSocket-connected client must publish via WS op:publish instead of HTTP POST',
      );

      // 2. computeSinceCursor non-zero min cursor verification over real live subscription expansion
      await wsA.sendAppMessage('ws-room-1', 'ws-msg-2', 'advance cursor', Date.now());
      await until(() => rxMessages.some((m) => m.id === 'ws-msg-2'), 3000, 'WS seq advance on Bob');
      const upgradesBeforeCold = seenUpgradeUrls.length;
      wsB.setWorkspaceSecret('ws-room-cold', wsSecret);
      wsB.registerGroup('ws-room-cold', 1, 'ws-room-cold');
      await until(() => seenUpgradeUrls.length > upgradesBeforeCold, 3000, 'WS cold-tag upgrade');
      const coldUpgradeUrl = new URL(`http://127.0.0.1${seenUpgradeUrls.at(-1)}`);
      const sinceVal = Number(coldUpgradeUrl.searchParams.get('since') ?? '0');
      assert.ok(sinceVal >= 2, `Adding a cold tag must keep non-zero min since cursor (>=2), got since=${sinceVal}`);

      // 3. P2P v2 Bao HMAC leafHash constant-time tamper rejection
      const sk = await wsA.swarmKeysFor('ws-room-1', 'xfer-bao-01');
      const plain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const sealed = await relayMod.sealSwarmChunk(sk, 0, plain);
      assert.deepEqual(await relayMod.openSwarmChunk(sk, 0, sealed), plain);
      const badLeafHash = new Uint8Array(sealed);
      badLeafHash[0] ^= 0x01;
      await assert.rejects(() => relayMod.openSwarmChunk(sk, 0, badLeafHash));
      await assert.rejects(() => relayMod.openSwarmChunk(sk, 1, sealed), 'wrong chunk index must fail Bao leaf/AAD verification');
      await assert.rejects(() => relayMod.openSwarmChunk(sk, 0, sealed.subarray(32)), /truncated|48B/i);

      // 4. DELETE /v1/blind/p2p-transfer/:id x-nt98-routing-tag mismatch 403 rejection
      const tagA = randomBytes(16).toString('hex');
      const tagB = randomBytes(16).toString('hex');
      const transferId = 'p2p-auth-test-01';
      const up = await fetch(`${relay2Url}/v1/blind/p2p-chunk`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          routing_tag_hex: tagA,
          sender_nonce: 'alice',
          transfer_id: transferId,
          chunk_index: 0,
          total_chunks: 1,
          bao_hash_hex: randomBytes(32).toString('hex'),
          ciphertext_b64: randomBytes(64).toString('base64'),
        }),
      });
      assert.equal(up.status, 200);
      const wrongDel = await fetch(`${relay2Url}/v1/blind/p2p-transfer/${transferId}`, {
        method: 'DELETE',
        headers: { 'x-nt98-routing-tag': tagB },
      });
      assert.equal(wrongDel.status, 403);
      assert.equal((await fetch(`${relay2Url}/v1/blind/p2p-chunk/${transferId}/0`)).status, 200);
      const rightDel = await fetch(`${relay2Url}/v1/blind/p2p-transfer/${transferId}`, {
        method: 'DELETE',
        headers: { 'x-nt98-routing-tag': tagA },
      });
      assert.equal(rightDel.status, 200);
      assert.equal((await wrongDel.json()).error, 'FORBIDDEN');
      assert.equal((await fetch(`${relay2Url}/v1/blind/p2p-chunk/${transferId}/0`)).status, 404);

      wsA.stop();
      wsB.stop();
    } finally {
      for (const s of activeRawSockets) s.destroy();
      await new Promise((r) => srv.close(r));
      await relay2.stop();
      if (prevEs === undefined) delete globalThis.EventSource;
      else Object.defineProperty(globalThis, 'EventSource', { configurable: true, writable: true, value: prevEs });
      if (prevStorage === undefined) delete globalThis.localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: prevStorage });
    }
  });

  test('(d) Android DOCUMENT_START_VAULT_BOOTSTRAP_JS vm execution across cold wipe, stale SIGKILL, and warm boot', () => {
    const kt = readFileSync(
      path.join(ROOT, 'src-tauri/gen/android/app/src/main/java/io/nt98/console/MainActivity.kt'),
      'utf8',
    );
    const marker = 'private const val DOCUMENT_START_VAULT_BOOTSTRAP_JS = """';
    const s = kt.indexOf(marker);
    assert.notEqual(s, -1);
    const bootstrapJs = kt.slice(s + marker.length, kt.indexOf('"""', s + marker.length));

    const secret = 'cafe'.repeat(16);
    const vaultJson = JSON.stringify({
      savedAtMs: 2000,
      entries: {
        'nt98.profile.v3': JSON.stringify({ handle: 'bob', displayName: 'Bob Vault', secretSeedHex: secret }),
        'nt98.workspaces.v5': JSON.stringify([{ id: 'w2' }]),
        'nt98.vault_saved_at_ms': '2000',
      },
    });
    const runBoot = (initLocal = {}) => {
      const st = createMemoryStorage(initLocal);
      const win = {
        location: { search: '' },
        localStorage: st,
        addEventListener() {},
        __NT98_ANDROID__: { readIdentityVaultJson: () => vaultJson, installPendingApk: () => true },
      };
      vm.runInNewContext(bootstrapJs, { window: win, localStorage: st });
      return { st, win };
    };

    // Cold wipe
    const cold = runBoot({});
    assert.equal(cold.win.__NT98_VAULT_RESTORED_AT_BOOT__, 2);
    assert.equal(cold.win.__NT98_ANDROID_VAULT_SEED_JSON__, undefined);
    assert.equal(JSON.parse(cold.st.getItem('nt98.profile.v3')).secretSeedRedacted, true);
    assert.equal(JSON.parse(cold.st.getItem('nt98.profile.v3')).secretSeedHex, undefined);

    // Pre-SIGKILL stale localStorage
    const stale = runBoot({
      'nt98.profile.v3': JSON.stringify({ handle: 'bob', displayName: 'Old' }),
      'nt98.vault_saved_at_ms': '1000',
    });
    assert.equal(stale.win.__NT98_VAULT_RESTORED_AT_BOOT__, 2);
    assert.equal(JSON.parse(stale.st.getItem('nt98.profile.v3')).displayName, 'Bob Vault');
    assert.equal(stale.st.getItem('nt98.vault_saved_at_ms'), '2000');

    // Warm boot zero-clobber
    const warm = runBoot({
      'nt98.profile.v3': JSON.stringify({ handle: 'bob', displayName: 'Current' }),
      'nt98.vault_saved_at_ms': '2000',
    });
    assert.equal(warm.win.__NT98_VAULT_RESTORED_AT_BOOT__, undefined);
    assert.equal(JSON.parse(warm.st.getItem('nt98.profile.v3')).displayName, 'Current');
  });
});
