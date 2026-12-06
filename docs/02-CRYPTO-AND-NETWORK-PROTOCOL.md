# NT98 (`nt98-console`) — Formal Cryptographic & Network Wire Protocol Specification

| Field | Specification Metadata |
| :--- | :--- |
| **Document ID** | `NT98-SPEC-02` (`NT98-WIRE/1.0`) |
| **Status** | Normative Architecture & Wire Contract |
| **Normative Standards** | IETF RFC 9420 (MLS), RFC 9605 (SFrame), RFC 9180 (HPKE), RFC 9147 (DTLS 1.3), RFC 9221 (QUIC Datagrams), RFC 8831 (WebRTC DataChannels), RFC 8439 (ChaCha20-Poly1305), RFC 5869 (HKDF), BLAKE3 / Bao |
| **Supported Platforms** | `windows`, `macos`, `linux`, `android` (**Strict Non-iOS Policy**: `ios`, `ipados`, `tvos`, `watchos`, `visionos` rejected via compile-time `compile_error!`) |
| **Resource Budget** | `< 45 MB` Idle RSS (`~16–22 MB` tray-suspended Rust daemon), `< 0.5%` Active Voice + Console Chat CPU, `0 B` Ephemeral Transfer Cache |
| **Implementation Mapping** | `src-tauri/src/crypto/{mls_engine.rs, sframe_transform.rs}`, `src-tauri/src/net/{keystroke_datagram.rs, ephemeral_p2p.rs, blind_relay.rs}` |

---

## Conventions & Terminology

The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174) when, and only when, they appear in all capitals, as shown here.

All multi-byte integer fields on the network wire are encoded in **Network Byte Order (Big-Endian)** unless explicitly marked `LE` (Little-Endian, used solely for BLAKE3/Bao chunk counter alignment in Section 7.3). Byte slices use half-open Rust range notation `start..end` where `end - start` equals the field length in octets.

### Platform Target Enforcement (Non-iOS Cryptographic & Socket Guarantee)

NT98 targets **Windows, macOS, Linux, and Android** exclusively and **MUST NOT** be compiled for `ios` or `ipados`. Restricting target platforms eliminates Apple iOS background UDP/QUIC socket suspension, WebKit IPC buffer copies, and JIT/SIMD restrictions, guaranteeing:
1. Uninterrupted background Sans-I/O UDP (`str0m` + `quinn` + `iroh`) while full-screen games hold foreground focus.
2. Direct hardware SIMD execution (`AVX2` / `AVX-512` / `AES-NI` on `x86_64`; `NEON` / ARMv8 Cryptography Extensions on `aarch64` macOS, Linux, and Android) for constant-time AEAD and multi-GB/s BLAKE3 Bao verification.
3. Zero-allocation hot paths (`[u8; 12]` stack nonces, pre-allocated MTU buffers, lock-free `rtrb` SPSC audio queues) sustaining `< 0.5%` CPU utilization during simultaneous `510 kbps` fullband stereo Opus voice + real-time console chat.

---

## Canonical MLS Exporter Registry

Every application-layer symmetric key and pseudonymous routing identifier in NT98 derives deterministically from the active IETF MLS (RFC 9420) group epoch via `MLS-Exporter(Label, Context, Length)` (RFC 9420 Section 8.5). Implementations across `src-tauri/src/crypto/mls_engine.rs`, `src-tauri/src/crypto/sframe_transform.rs`, and `src-tauri/src/net/*` **MUST** use the exact ASCII label strings, context encodings, and output byte lengths defined below:

| Constant Identifier | Exact ASCII `Label` | `Context` Input Bytes | `Length` | Consumer Subsystem |
| :--- | :--- | :--- | :--- | :--- |
| `MLS_EXPORTER_SFRAME_V1` | `"nt98-sframe-v1"` | `group_context_hash` (`32 B` SHA-256) | `32 B` | `SFrameContext` per-frame voice/video/240fps screen share AEAD ring `[E, E-1, E-2]` |
| `MLS_EXPORTER_KEYSTROKE_DG_V1` | `"nt98-keystroke-dg-v1"` | `epoch.to_be_bytes()` (`8 B` BE `u64`) | `32 B` | `KeystrokeDatagramEngine` unreliable/unordered live keystroke `ChaCha20Poly1305` key |
| `MLS_EXPORTER_P2P_SWARM_V1` | `"nt98-p2p-swarm-v1"` | `transfer_id_bytes` (`16 B` UUID/BLAKE3) | `32 B` | `EphemeralP2pManager` 100GB+ zero-cache P2P `iroh-blobs` chunk `ChaCha20Poly1305` master secret |
| `MLS_EXPORTER_BLIND_ROUTING_V1` | `"nt98-blind-route-v1"` | `epoch.to_be_bytes()` (`8 B` BE `u64`) | `16 B` | `BlindRelayRouter` rotating pseudonymous epoch rendezvous tag & capability MAC seed |

---

## 1. Threat Model & Zero-Trust Guarantees

NT98 assumes a hostile **Zero-Trust Infrastructure Model** in which every intermediate server—including community-hosted message relays, federated relay peers, and WebRTC Selective Forwarding Units (SFUs)—is untrusted and potentially controlled by an active adversary.

### 1.1 Adversary Classes

1. **Compromised Community Relay ($\mathcal{A}_{\text{relay}}$)**:
   - Controls one or more self-hosted or federated NT98 blind relay nodes (`nt98-relayd`).
   - Capabilities: Full read/write access to relay RAM, network sockets, TLS termination keys, packet arrival timestamps, and routing tables; arbitrary packet dropping, replay, duplication, reordering, or epoch fork attempts.
   - Security Mandate: $\mathcal{A}_{\text{relay}}$ **MUST** learn zero message plaintext, zero live keystroke characters, zero sender MLS leaf identities (protected by RFC 9420 `encrypted_sender_data` + outer HPKE sealed-sender), and zero persistent cross-epoch channel linkage (protected by rotating `nt98-blind-route-v1` tags). Relays store **zero plaintext metadata** and **zero persistent cloud message history**.
2. **Malicious or Compromised Media SFU ($\mathcal{A}_{\text{sfu}}$ — LiveKit or NT98 Blind Rust SFU)**:
   - Terminates hop-by-hop WebRTC `DTLS 1.3` and `SRTP` sessions in order to inspect cleartext RTP headers (SSRC, sequence number, timestamp, and unencrypted AV1/VP9 scalability descriptors) for low-latency packet switching and congestion control.
   - Capabilities: Full access to `DTLS-SRTP` session keys on every ingress/egress leg; ability to record RTP payloads, splice frames across SSRCs, replay prior audio/video packets, or inject forged Opus/AV1 payloads.
   - Security Mandate: Because all encoded Opus (`5ms`/`10ms` up to `510 kbps`), AV1, HEVC, and VP9 frames are encrypted end-to-end with **SFrame (RFC 9605)** keyed from `MLS-Exporter("nt98-sframe-v1", ...)` *prior* to RTP packetization, $\mathcal{A}_{\text{sfu}}$ **MUST** be computationally incapable of recovering media plaintext (IND-CPA) or forging/splicing valid frames across senders or epochs (INT-CTXT).
3. **Global Passive & Active WAN Adversary ($\mathcal{A}_{\text{wan}}$)**:
   - Classic Dolev-Yao network adversary observing ISP/IXP links or local LAN/Wi-Fi segments.
   - Capabilities: Line-rate packet capture, UDP packet loss/jitter/reordering injection, NAT rebinding, STUN/QUIC spoofing, and replay attacks.
   - Security Mandate: All wire traffic is protected at the transport hop (`QUIC TLS 1.3`, `DTLS 1.3`, `iroh` authenticated QUIC) *and* end-to-end (`MLS`, `SFrame`, `KeystrokeDatagramV1` AEAD, `iroh-blobs` Bao + `ChaCha20Poly1305`). Out-of-order/lossy UDP manipulation **MUST NOT** desynchronize stream ciphers or stall real-time UI rendering.
4. **Transient Endpoint State Compromise ($\mathcal{A}_{\text{state}}$)**:
   - Extracts all cryptographic secrets held in an endpoint's memory or local keystore during epoch $E_c$.
   - Security Mandate:
     - **Forward Secrecy (FS)**: Secrets from epoch $E_c$ **MUST NOT** allow decryption of any MLS message from epochs $E < E_c$, any intra-epoch MLS message from ratchet generations $g < g_c$ (via immediate deletion of `SecretTree` ratchet nodes), any SFrame media frame prior to `E_c - 2`, or any vanished ephemeral P2P transfer.
     - **Post-Compromise Security (PCS)**: Once the compromised endpoint executes a single uncompromised MLS `Update` + `Commit` advancing to epoch $E_{c+1}$ (sampling fresh X25519 `leaf_node` and `UpdatePath` randomness), $\mathcal{A}_{\text{state}}$ is completely evicted from the `epoch_secret`, `exporter_secret`, `SFrame` media keys, `KeystrokeDatagramV1` keys, and `nt98-blind-route-v1` routing tags for all $E \ge E_{c+1}$.
5. **Malicious Unprivileged Group Insider ($\mathcal{A}_{\text{member}}$)**:
   - Legitimate member of a gaming server channel holding leaf $L_m$.
   - Capabilities: Possesses current epoch symmetric keys (`exporter_secret`) for that channel; attempts unauthorized privilege escalation (e.g., committing a kick/ban or role change), spoofing another member's `KeystrokeDatagramV1` or `ViewportRenderReceiptV1` single-`✓` read receipt, or feeding corrupted chunks into a 100GB+ P2P file swarm.
   - Security Mandate: Role mutations and removals are cryptographically gated by `nt98_acl_tree` signed extensions; read receipts and MLS frames are bound to leaf-specific Ed25519 signing keys; P2P chunks are verified against the sender's signed 32-byte `blake3_bao_root` before disk write.

### 1.2 Security Guarantees Comparison Matrix

| Security Property | Signal (Double Ratchet + Sender Keys) | DeltaChat (Autocrypt / Verified Groups) | NT98 (`openmls` + `SFrame` + `iroh` Bao) |
| :--- | :--- | :--- | :--- |
| **Group Epoch Scaling ($N$ Members)** | $O(N)$ pairwise fanout on Sender Key reset | $O(N)$ MIME header / key distribution | **$O(\log N)$** Left-Balanced Ratchet Tree |
| **Group Forward Secrecy (FS)** | Per-chain symmetric ratchet | Limited by IMAP device key retention | **Per-message `SecretTree` + Epoch zeroization** |
| **Group Post-Compromise Security (PCS)** | Requires $O(N)$ pairwise re-distribution | Manual key rotation | **1-RTT $O(\log N)$ `UpdatePath` heals full group + media** |
| **Voice / 4K 240fps Screen E2EE** | Pairwise / RingRTC SFU SFrame-like | External WebRTC app | **Native RFC 9605 SFrame keyed from MLS Exporter** |
| **Server / Relay Metadata Storage** | Sealed Sender + centralized account directory | Persistent IMAP store-and-forward | **Federated Blind Relays + Rotating Epoch Tags + `0 B` Store** |
| **100GB+ File Sharing Bloat** | Capped cloud attachment upload (`~100 MB`) | Capped by IMAP server attachment quota | **Uncapped 100GB+ P2P QUIC Bao (`0 B` App/Server Cache)** |

---

## 2. Multi-Tenant MLS Architecture (RFC 9420 via `openmls`)

### 2.1 Engine Selection & CipherSuites

NT98 standardizes on **`openmls` (`v0.6`)** paired with `openmls_rust_crypto` and `openmls_basic_credential` in `src-tauri/src/crypto/mls_engine.rs`. Unlike C/OpenSSL-backed stacks, `openmls` compiles cleanly across `windows`, `macos`, `linux`, and `android` with zero C++ FFI surface, deterministic memory footprint (`< 1.8 MB` heap for 2,000-member tree state), and first-class support for custom RFC 9420 `GroupContextExtensions`.

Supported RFC 9420 CipherSuites:
1. **`0x0003` — `MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519` (Default Mandatory-to-Implement)**:
   - **KEM**: `DHKEM(X25519, HKDF-SHA256)` (`Nsecret = 32`, `Nenc = 32`, `Npk = 32`).
   - **AEAD**: `ChaCha20Poly1305` (`Nk = 32`, `Nn = 12`, `Nt = 16`). Selected as default for uniform constant-time software/SIMD safety across desktop CPUs and heterogeneous Android ARMv8 cores, unifying cipher primitives with `KeystrokeDatagramV1` and `EphemeralSwarmOfferV1`.
   - **Hash / KDF**: `SHA-256` / `HKDF-SHA256` (`Nh = 32`).
   - **Signature**: `Ed25519` (`Nsig = 64`, `Npk = 32`).
2. **`0x0001` — `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (Negotiated Hardware-AES Suite)**:
   - Negotiated via `Capabilities` when all channel leaves advertise hardware `AES-NI` (`x86_64`) or `ARMv8 PMULL/AESE` instructions, aligning control-plane AEAD with hardware `AES_128_GCM_SHA256_128` SFrame transforms.

### 2.2 Multi-Tenant Workspace, Channel, & DM Group Topology

Every conversational boundary in NT98 maps to an isolated MLS group with cryptographically independent `GroupID`, Ratchet Tree, and `epoch_secret` lineage:

- **Workspace Control Group (`GroupID = blake3("nt98.workspace.root.v1" || workspace_uuid)`)**: Holds all members of a multi-tenant Server (Workspace). Distributes encrypted workspace directory manifests (categorized console room names, voice/video room descriptors, icon bitmaps) and canonical server role definitions.
- **Categorized Text Console Rooms & Voice/Video Rooms (`GroupID = blake3("nt98.channel.v1" || workspace_uuid || channel_uuid)`)**: Each channel maintains its own independent MLS Ratchet Tree. Compromising or leaving `#public-lobby` grants zero cryptographic visibility into `#scrim-strategy` or active voice rooms. When a user joins a Voice/Video Room, their client joins or syncs that room's MLS epoch and derives `MLS-Exporter("nt98-sframe-v1", group_context_hash, 32)`.
- **1-on-1 & Group Direct Messages (`GroupID = blake3("nt98.dm.v1" || sorted_member_ed25519_fingerprints || random_salt_16B)`)**: Implemented as 2-leaf (1-on-1) or small-$N$ MLS groups using the exact same `MlsEngine` state machine, avoiding bespoke X3DH/Double-Ratchet code duplication while providing per-message symmetric `SecretTree` ratcheting and rapid PCS `Update` commits.

### 2.3 `KeyPackage` Lifecycle & $O(\log N)$ Ratchet Tree Scaling

1. **Identity & Credential Binding**:
   - On first launch, NT98 generates a long-term device `Ed25519` identity keypair $(sk_{\text{id}}, pk_{\text{id}})$ persisted inside the OS hardware-backed keystore (Windows DPAPI/CNG, macOS Keychain, Linux Secret Service / `keyutils`, Android Keystore).
   - User handles (`@cypher#nt98` or decentralized DNS/fingerprint Proofs) bind to $pk_{\text{id}}$ inside an MLS `Credential`.
2. **`KeyPackage` Minting & Rotation**:
   - Each client pre-publishes batches of 32 single-use signed `KeyPackage` objects (`Version = mls10`, `CipherSuite = 0x0003`, fresh X25519 `init_key`, fresh X25519 `encryption_key` inside `LeafNode`, `Lifetime.not_after <= now + 604_800s` [7 days], and `Capabilities` advertising custom extension `0xF998` `nt98_acl_tree`) to a chosen blind relay pickup mailbox indexed by `blake3(pk_id)`.
   - Consumed `init_key` private scalars **MUST** be zeroized immediately upon processing an inbound `Welcome` message.
3. **$O(\log N)$ Left-Balanced Binary Ratchet Tree Efficiency**:
   - For a large gaming community server of $N$ devices, leaf indices $0, 2, 4, \dots, 2(N-1)$ represent member `LeafNode` entries and odd indices represent `ParentNode` entries along paths to the root.
   - A member `Update` or `Remove` commit encrypts fresh path secrets `path_secret[0..d]` along its direct path of depth $d = \lceil \log_2 N \rceil$ using `UpdatePath` copath resolution HPKE:
     - At $N = 1,024$ members ($d = 10$): `UpdatePath` carries at most $10$ X25519 KEM ciphertexts + encrypted path secrets ($\approx 760\text{ B}$ total wire payload) and executes $10$ X25519 scalar multiplications ($\approx 0.38\text{ ms}$ on a single desktop core).
     - At $N = 8,192$ members ($d = 13$): `UpdatePath` remains $\approx 990\text{ B}$ ($\approx 0.50\text{ ms}$), versus $O(N)$ Sender Keys requiring $8,192$ pairwise sessions ($\sim 320\text{ KB}$ burst + seconds of ratchet stall) whenever a single toxic user is banned!
4. **Intra-Epoch Per-Message Forward Secrecy (`SecretTree`)**:
   - Between epoch commits, every committed chat message (`commit_encrypted_message`) and `ViewportRenderReceiptV1` derives a one-time message key and nonce from `SecretTree` leaf ratchets:
     $$\text{ratchet\_secret}_{L, g+1} = \text{DeriveTreeSecret}(\text{ratchet\_secret}_{L, g}, \text{"secret"}, \varepsilon, 32)$$
     $$(\text{msg\_nonce}_{L, g}, \text{msg\_key}_{L, g}) = \text{DeriveKeyAndNonce}(\text{ratchet\_secret}_{L, g}, g)$$
   - Immediately after encrypting or decrypting generation $g$, $\text{ratchet\_secret}_{L, g}$ and $\text{msg\_key}_{L, g}$ **MUST** be overwritten in RAM via `zeroize::Zeroize` (retaining bounded out-of-order skipped keys for at most `MAX_SKIPPED_GENERATIONS = 64` or `300s`).

### 2.4 MLS Key Schedule & Canonical Exporter Derivation Graph

```mermaid
flowchart TD
    InitPrev["init_secret (Epoch E-1)"] --> JoinerKdf["HKDF-Extract + ExpandWithLabel (GroupContext E)"]
    CommitSec["commit_secret (O(log N) Ratchet Tree Root)"] --> JoinerKdf
    JoinerKdf --> JoinerSec["joiner_secret"]
    JoinerSec --> WelcomeKdf["Welcome Secret (HPKE to New Joiners)"]
    JoinerSec --> EpochKdf["HKDF-Extract (PSK / Zero) -> epoch_secret (Epoch E)"]

    EpochKdf --> SenderData["sender_data_secret (Encrypts Leaf Index + Gen)"]
    EpochKdf --> EncSec["encryption_secret -> SecretTree (Per-Leaf Msg FS)"]
    EpochKdf --> ConfirmKey["confirmation_key + membership_key"]
    EpochKdf --> InitNext["init_secret (Epoch E -> Feeds Epoch E+1)"]
    EpochKdf --> ExpSec["exporter_secret (32 Bytes)"]

    ExpSec --> ExpSFrame["MLS-Exporter('nt98-sframe-v1', group_context_hash, 32)"]
    ExpSec --> ExpKeystroke["MLS-Exporter('nt98-keystroke-dg-v1', epoch_be_bytes, 32)"]
    ExpSec --> ExpSwarm["MLS-Exporter('nt98-p2p-swarm-v1', transfer_id_bytes, 32)"]
    ExpSec --> ExpBlind["MLS-Exporter('nt98-blind-route-v1', epoch_be_bytes, 16)"]

    ExpSFrame --> SFrameRing["SFrame Ring [E, E-1, E-2] -> Per-Sender Opus/AV1 AEAD"]
    ExpKeystroke --> KeystrokeEngine["KeystrokeDatagramV1 Stateless ChaCha20-Poly1305"]
    ExpSwarm --> SwarmEngine["100GB+ iroh-blobs Bao Per-Chunk ChaCha20-Poly1305"]
    ExpBlind --> BlindRouter["Pseudonymous 128-bit Relay Tag + Epoch Proof MAC"]
```

Specifically, per RFC 9420 Section 8.5, for any canonical NT98 exporter `(Label, Context, Length)`:

$$\text{derived\_secret} = \text{DeriveSecret}(\text{exporter\_secret}_E, \text{Label})$$

$$\text{MLS-Exporter}(\text{Label}, \text{Context}, \text{Length}) = \text{ExpandWithLabel}(\text{derived\_secret}, \text{"exported"}, \text{SHA256}(\text{Context}), \text{Length})$$

### 2.5 Cryptographically Enforced Role-Based Permissions (`nt98_acl_tree`)

Because blind relays cannot inspect or enforce server permissions, **role-based access control (RBAC) in NT98 is enforced cryptographically by every group member inside MLS `GroupContextExtensions`**.

NT98 registers private-use MLS Extension Type **`0xF998`** (`nt98_acl_tree`) marked as required in `RequiredCapabilities`. Every epoch's `GroupContext` hashes `nt98_acl_tree` directly into `group_context_hash` (and therefore into `confirmation_tag` and all exporter keys).

#### `nt98_acl_tree` (`0xF998`) Binary Wire Structure

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      extension_type = 0xF998  |schema_ver=0x01|  role_count   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       acl_revision (u64 BE)                   |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+               workspace_owner_pk_ed25519 (32 Bytes)           +
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|            binding_count (u16)|      reserved = 0x0000        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|   Per-Binding Entries: [member_pk_ed25519 (32B) | perms (u32)]|
|                              ...                              |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+              authorizer_ed25519_signature (64 Bytes)          +
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

#### Permission Bitmask (`perms: u32`)

| Bit / Hex | Constant | Enforced Cryptographic Capability |
| :--- | :--- | :--- |
| `0x0000_0001` | `PERM_TEXT_COMMIT` | Permitted to send committed MLS chat frames (`commit_encrypted_message`) |
| `0x0000_0002` | `PERM_KEYSTROKE_STREAM` | Permitted to stream `KeystrokeDatagramV1` live preview frames |
| `0x0000_0004` | `PERM_VOICE_SPEAK` | Permitted to publish `SFrame` audio frames into room SFU |
| `0x0000_0008` | `PERM_UNCAPPED_SCREEN` | Permitted to publish `SFrame` video/screen frames (`4K` / `240+ FPS` / `510 kbps` Opus) |
| `0x0000_0010` | `PERM_P2P_SWARM_SEED` | Permitted to broadcast `EphemeralSwarmOfferV1` (`100GB+` P2P seed) |
| `0x0000_0020` | `PERM_INVITE_ADD` | Permitted to commit `Proposal::Add` + emit `Welcome` packages |
| `0x0000_0040` | `PERM_KICK_REMOVE` | Permitted to commit `Proposal::Remove` against strictly lower-ranked leaves |
| `0x0000_0080` | `PERM_CHANNEL_ADMIN` | Permitted to update `nt98_acl_tree` bindings below `ROLE_OWNER` & force epoch rotation |
| `0x8000_0000` | `PERM_WORKSPACE_OWNER` | Root sovereign key (`workspace_owner_pk_ed25519`); immutable unless signed owner transfer |

#### Deterministic Commit & Frame Validation Rules (`MlsEngine`)

Before transitioning local state from epoch $E$ to $E+1$ on an incoming `MLSMessage::Commit` from `committer_leaf`, `MlsEngine` **MUST** verify:
1. Self-updates (`Commit` containing only the committer's own `UpdatePath` or `Proposal::Update` for PCS healing) are **ALWAYS** permitted for any valid member leaf (`0` privilege escalation surface).
2. Any `Proposal::Add` requires `perms(committer_leaf) & PERM_INVITE_ADD != 0`.
3. Any `Proposal::Remove(target_leaf)` (unless self-leave via `Remove` proposal signed by `target_leaf`) requires `perms(committer_leaf) & PERM_KICK_REMOVE != 0` **AND** `rank(committer_leaf) > rank(target_leaf)`.
4. Any `Proposal::GroupContextExtensions` mutating `0xF998` requires `acl_revision_new == acl_revision_old + 1`, `perms(committer_leaf) & (PERM_CHANNEL_ADMIN | PERM_WORKSPACE_OWNER) != 0`, and a valid `authorizer_ed25519_signature` over `"NT98-ACL-TREE-V1" || group_id || acl_revision_be8 || bindings_bytes`.

If any rule fails, the client **MUST** abort commit application and return `Nt98Error::PermissionDenied`, keeping all honest clients converged on the prior authorized tree even if $\mathcal{A}_{\text{relay}}$ selectively delivers malicious commits.

---

## 3. Sealed-Sender & Blind Federated Relays

### 3.1 Zero-Metadata Routing Architecture (`src/net/blind_relay.rs`)

NT98 supports self-hostable community relays (`nt98-relayd`) and federated relay meshes over **QUIC (`quinn` TLS 1.3)**. Relays operate as **oblivious RAM-only packet switches**:
- Zero user accounts, phone numbers, email addresses, or workspace lists exist on the relay.
- Zero message payloads are written to disk (optional short-lived RAM ring buffer of at most `N = 128` opaque envelopes per active routing tag with strict TTL `<= 300s` for momentary mobile reconnects; `0 bytes` for P2P files or live keystrokes).
- Clients pad outbound `MLS PrivateMessage` payloads using RFC 9420 native padding to power-of-two bucket sizes (`256 B`, `512 B`, `1024 B`, `4096 B`) to defeat message-length fingerprinting.

### 3.2 Rotating Pseudonymous Epoch Routing Tags & Anti-Spam Proof

At each MLS epoch $E$, every channel member computes the 128-bit blind routing tag and an epoch capability MAC key:

$$\text{routing\_tag}_E = \text{MLS-Exporter}(\text{"nt98-blind-route-v1"}, \text{u64::to\_be\_bytes}(E), 16)$$

$$\text{relay\_cap\_key}_E = \text{BLAKE3\_derive\_key}(\text{"nt98.relay.cap.v1"}, \text{routing\_tag}_E)$$

Wait-free Relay Capability Verification:
1. To subscribe to inbound channel envelopes on a blind relay, a client sends `SUBSCRIBE(routing_tag_E)` and `SUBSCRIBE(routing_tag_{E-1})`. Because `MLS-Exporter` is a PRF keyed by `exporter_secret_E`, $\text{routing\_tag}_E$ and $\text{routing\_tag}_{E+1}$ are computationally indistinguishable from independent uniform 128-bit strings to $\mathcal{A}_{\text{relay}}$, breaking long-term channel traffic tracking across epoch rotations!
2. To prevent unauthenticated WAN adversaries ($\mathcal{A}_{\text{wan}}$) from flooding a relay slot if they observe a `routing_tag`, the outer envelope carries a `16-byte` keyed BLAKE3 proof over `(envelope_ver || payload_kind || timestamp_coarse_30s || ciphertext_hash)`. Clients share `relay_cap_key_E` with the relay *only* as a scoped per-epoch token `cap_verifier = BLAKE3(relay_cap_key_E)`, or verify peer-to-relay statelessly via a blinded epoch HMAC token, enabling the relay to drop unauthenticated WAN junk in $O(1)$ without learning *which* member leaf transmitted the envelope.

### 3.3 Outer Sealed-Sender HPKE & Blind Relay Wire Envelope (`BlindRelayEnvelopeV1`)

Inside MLS `PrivateMessage` (`payload_kind = 0x01 | 0x02`), RFC 9420 `encrypted_sender_data` already encrypts `sender_leaf_index` and `generation` using `sender_data_secret` + a deterministic sample of the ciphertext. For asynchronous `Welcome` invitations and initial `KeyPackage` handshakes (`payload_kind = 0x03`), NT98 wraps the payload in **IETF HPKE (`RFC 9180` Base Mode: `DHKEM(X25519, HKDF-SHA256)`, `HKDF-SHA256`, `ChaCha20Poly1305`)** encrypted directly to the recipient's `KeyPackage.init_key` so the sender's identity is completely sealed from the relay:

$$\text{(enc, ciphertext)} = \text{HPKE.SealBase}(pkR = \text{init\_key}, \text{info} = \text{"nt98-sealed-welcome-v1"}, \text{aad} = \text{header}[0..34], \text{pt} = \text{WelcomeBytes})$$

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| env_ver=0x01  | payload_kind  |         reserved = 0x0000     |  Bytes 0..4
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+                  blind_routing_tag (16 Bytes)                 +  Bytes 4..20
|        MLS-Exporter("nt98-blind-route-v1", epoch_be8, 16)     |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+                   epoch_proof_mac (16 Bytes)                  +  Bytes 20..36
|          Truncated BLAKE3 Capability / Anti-DoS Tag           |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+                   hpke_enc_or_nonce (32 Bytes)                +  Bytes 36..68
|      X25519 KEM enc (Welcome) or Random Envelope Salt         |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                 inner_ciphertext_len (u32 BE)                 |  Bytes 68..72
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
~      inner_ciphertext (Padded MLS PrivateMessage / HPKE)      ~  Bytes 72..72+N
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

- `payload_kind`: `0x01` = MLS Application `PrivateMessage` (chat / receipt / P2P offer), `0x02` = MLS Handshake `PrivateMessage` (`Proposal` / `Commit`), `0x03` = Sealed HPKE `Welcome`, `0x04` = Encrypted WebRTC/SFU SDP/ICE Signaling.

### 3.4 End-to-End MLS Join, Role Check, & Blind Relay Sequence

```mermaid
sequenceDiagram
    participant NewPeer as "Joiner (@kestrel)"
    participant Relay as "Federated Blind Relay (Zero-Metadata)"
    participant Admin as "Channel Admin (@cypher, Leaf 0)"
    participant Member as "Existing Member (@nullptr, Leaf 2)"

    NewPeer->>Relay: Publish Signed KeyPackage (0x0003 + Ext 0xF998) to Pickup Tag
    Admin->>Relay: Fetch Single-Use KeyPackage by BLAKE3(pk_id)
    Relay-->>Admin: KeyPackage Bytes (Consumed and Deleted from RAM)
    Admin->>Admin: Verify local nt98_acl_tree (PERM_INVITE_ADD == 1)
    Admin->>Admin: OpenMLS Add + Commit (O(log N) UpdatePath) to Epoch E+1
    Admin->>Admin: Rotate Tag via MLS-Exporter('nt98-blind-route-v1', E+1, 16)
    Admin->>Relay: BlindRelayEnvelopeV1 (Kind 0x02 Commit on Tag E)
    Admin->>Relay: BlindRelayEnvelopeV1 (Kind 0x03 HPKE Sealed Welcome to Joiner)
    Relay-->>Member: Forward Opaque Commit Envelope (Zero Sender Leakage)
    Relay-->>NewPeer: Forward Opaque HPKE Sealed Welcome
    Member->>Member: Verify nt98_acl_tree Signature and Advance to Epoch E+1
    NewPeer->>NewPeer: HPKE.OpenBase and Verify RatchetTree + nt98_acl_tree (Epoch E+1)
```

---

## 4. Voice, Video & Uncapped Screen Share E2EE (`DTLS 1.3` + `SFrame RFC 9605`)

### 4.1 Dual-Layer Media Encryption Architecture

NT98 separates **Hop Transport Security** from **End-to-End Media Frame Confidentiality**:

1. **Outer Hop Layer (`WebRTC DTLS 1.3 [RFC 9147] + SRTP [RFC 3711]`)**:
   - Managed by `str0m` (Sans-I/O Rust WebRTC engine running on a single pinned UDP socket loop).
   - Encrypts RTP/RTCP packets in transit between each client and the SFU (LiveKit or NT98 Blind Rust SFU), protecting SSRCs, sequence numbers, and RTCP congestion feedback (`TWCC`, `NACK`, `PLI`) from $\mathcal{A}_{\text{wan}}$.
2. **Inner End-to-End Frame Layer (`IETF SFrame [RFC 9605]`)**:
   - Implemented in `src-tauri/src/crypto/sframe_transform.rs`.
   - Encrypts **complete encoded media frames** immediately upon output from `audiopus` (`5ms` or `10ms` frames up to `510 kbps` fullband stereo) or hardware video encoders (`AV1` OBUs, `HEVC` NALUs, `VP9` frames at `1080p`/`1440p`/`UWQHD`/`4K` up to `240+ FPS` VRR) **before** RTP packetization!
   - **Gaming CPU Efficiency Advantage**: At `4K @ 240 FPS` (`80 Mbps`), a single video frame spans ~28 RTP packets (`6,720` packets/sec). Per-frame SFrame executes **240 AEAD invocations/sec** and appends **one 16-byte authentication tag per frame** (`3.84 KB/s` tag overhead), cutting cryptographic setup overhead by $28\times$ compared to double-SRTP and keeping media crypto well inside the `< 0.5%` background CPU budget.
   - **Codec-Agnostic SFU Routing**: Unencrypted RTP headers + generic WebRTC Frame Dependency Descriptors (spatial/temporal layer IDs, keyframe bit, frame boundaries) sit outside the SFrame payload (authenticated via RTP header extensions on the hop), allowing the SFU to perform SVC layer switching, NACK retransmission, and speaker forwarding with **zero access to audio/video plaintext**.

### 4.2 Full SFrame Key Derivation Schedule

For an active voice/screen-share room at MLS epoch $E$ with `group_context_hash` ($32\text{ B}$):

1. **MLS Epoch Base Secret (`32 bytes`)**:
   $$\text{sframe\_epoch\_secret}_E = \text{MLS-Exporter}(\text{"nt98-sframe-v1"}, \text{group\_context\_hash}_E, 32)$$
2. **64-Bit SFrame Key Identifier (`KID`) Allocation**:
   To encode both the 3-epoch ring index (`0..7`) and the `sender_leaf_index` (`u32`) compactly into RFC 9605's variable-length `KID` field:
   $$\text{KID} = ((E \bmod 8) \ll 32) \;\mid\; \text{u64}(\text{sender\_leaf\_index})$$
   *(Note: For small groups where `sender_leaf_index == 0` and $E \bmod 8 = 0$, `KID = 0` encodes in **0 extra bytes** inside the 1-byte SFrame config header; for general leaves, `KID` encodes in `1..5` bytes!)*
3. **Per-Sender Base Key (`HKDF-SHA256`, Domain-Separated per Leaf & Epoch)**:
   $$\text{prk}_E = \text{HKDF-Extract}(\text{salt} = \text{"NT98-SFrame-Epoch-v1"} \;\|\; \text{u64::to\_be\_bytes}(E), \text{IKM} = \text{sframe\_epoch\_secret}_E)$$
   $$\text{sender\_base\_key}_{E, L} = \text{HKDF-Expand}(\text{prk}_E, \text{"nt98-sframe-leaf-v1"} \;\|\; \text{u32::to\_be\_bytes}(L) \;\|\; \text{u64::to\_be\_bytes}(\text{KID}), 32)$$
4. **RFC 9605 Per-Sender Subkeys (`AES_128_GCM_SHA256_128` [`0x0002`, $N_k=16$] or `ChaCha20Poly1305` [`0x0004`, $N_k=32$])**:
   $$\text{sframe\_key}_{E, L} = \text{HKDF-Expand}(\text{sender\_base\_key}_{E, L}, \text{"SFrame 1.0 Secret key "} \;\|\; \text{u64::to\_be\_bytes}(\text{KID}) \;\|\; \text{cs\_be2}, N_k)$$
   $$\text{sframe\_salt}_{E, L} = \text{HKDF-Expand}(\text{sender\_base\_key}_{E, L}, \text{"SFrame 1.0 Secret salt "} \;\|\; \text{u64::to\_be\_bytes}(\text{KID}) \;\|\; \text{cs\_be2}, 12)$$
5. **96-Bit Per-Frame Nonce Formation**:
   Each sender maintains an atomic, strictly monotonic 64-bit frame counter `CTR` initialized to `0` whenever `(E, sender_leaf_index)` is derived:
   $$\text{Nonce}_{12\text{B}} = \text{sframe\_salt}_{E, L} \;\oplus\; (\text{0x00000000}_{4\text{B}} \;\|\; \text{u64::to\_be\_bytes}(\text{CTR}))$$

### 4.3 Byte-Exact RFC 9605 SFrame Header & RTP Payload Layout

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|X|  K  |Y|  C  |   KID (0 or K+1 Bytes BE, present iff X==1)   ~
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
~               |   CTR (0 or C+1 Bytes BE, present iff Y==1)   ~
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
~      AEAD Ciphertext (510kbps Opus Frame or AV1/HEVC/VP9)     ~
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+         AEAD Authentication Tag (16 Bytes: GCM/Poly1305)      +
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

**SFrame Config Byte (`Byte 0`) Bit Semantics (RFC 9605 Section 4.2)**:
- **Bit 0 (`X`, MSB `0x80`)**: Extended `KID` flag.
  - If `X == 0`: `KID` value is `0..=7` stored directly in the 3-bit `K` field (`(byte0 >> 4) & 0x07`); **0 additional `KID` bytes follow**.
  - If `X == 1`: `len(KID) = K + 1` (`1..=8` bytes) immediately follow Byte 0 in minimal big-endian encoding.
- **Bits 1..3 (`K`, mask `0x70`)**: Literal `KID` (`X == 0`) or `KID_byte_len - 1` (`X == 1`).
- **Bit 4 (`Y`, mask `0x08`)**: Extended `CTR` flag.
  - If `Y == 0`: `CTR` value is `0..=7` stored directly in the 3-bit `C` field (`byte0 & 0x07`); **0 additional `CTR` bytes follow**.
  - If `Y == 1`: `len(CTR) = C + 1` (`1..=8` bytes) immediately follow the `KID` field in minimal big-endian encoding.
- **Bits 5..7 (`C`, mask `0x07`)**: Literal `CTR` (`Y == 0`) or `CTR_byte_len - 1` (`Y == 1`).
- **Authenticated Additional Data (`AAD`)**: Exact encoded SFrame header bytes `sframe_packet[0..header_len]`.

### 4.4 3-Epoch Ring Buffer `[E, E-1, E-2]` for Glitch-Free 240fps Transitions

During a live `4K @ 240 FPS` screen share ($4.167\text{ ms}$ frame interval) + `5ms` Opus voice call ($200\text{ packets/sec}$), an MLS epoch transition $E-1 \to E$ (triggered when a peer joins, leaves, or rotates keys via `rotate_channel_mls_epoch`) arrives asynchronously across WAN peers with $15\text{–}180\text{ ms}$ RTT skew. Without multi-epoch decryption lookback, ~10–45 video frames and ~8–35 audio frames in flight would fail AEAD verification, causing visible decoder macroblocking/keyframe freezes and audible clicks.

`SFrameContext` eliminates transition glitches via a **bounded 3-Epoch Key Ring `[E, E-1, E-2]`**:
1. **Ring State**: Holds `ring: [Option<EpochKeyRing>; 3]` indexed by `epoch % 3` (verified against full `epoch: u64`).
2. **Outbound Encryption Rule**: The instant the local `MlsEngine` commits or applies epoch $E$, all outbound `encrypt_frame` calls switch atomically to `EpochKeyRing[E]` with `CTR = 0`.
3. **Inbound Decryption Rule**: On receiving an SFrame payload, `decrypt_frame` parses `(KID, CTR)` from the SFrame header, extracts `epoch_mod_8 = (KID >> 32) & 0x07` and `sender_leaf = (KID & 0xFFFF_FFFF) as u32`, resolves the matching active ring slot in `{E, E-1, E-2}`, checks a 128-bit sliding replay bitmap for `(KID, CTR)`, and verifies the 16-byte AEAD tag.
4. **Bounded Forward-Secrecy Eviction**:
   - Advancing to epoch $E$ **immediately overwrites and zeroizes** epoch $E-3$ via `Zeroize`.
   - Furthermore, historical decryption slots `E-1` and `E-2` carry a monotonic wall-clock expiration `installed_at + 2_500ms`, after which they self-zeroize even if no subsequent epoch transition occurs, guaranteeing tight post-transition Forward Secrecy.

### 4.5 Proof Sketch of SFU Media Blindness & Anti-Splicing

**Theorem (SFU Media Blindness & Frame Authenticity)**: Let $\mathcal{A}_{\text{sfu}}$ be a polynomial-time adversary controlling the WebRTC SFU, terminating all client `DTLS 1.3` / `SRTP` sessions, and observing all RTP headers and SFrame payloads, while holding zero leaf credentials in the room's MLS Ratchet Tree. Under the PRF security of `HKDF-SHA256` in RFC 9420 `MLS-Exporter` and the IND-CPA / INT-CTXT security of `AES-128-GCM` / `ChaCha20-Poly1305`:
1. **Key Independence (Confidentiality)**: By RFC 9420 TreeKEM security, `exporter_secret_E` is indistinguishable from uniform random $\{0,1\}^{256}$ to any party outside the MLS Ratchet Tree. Because `DTLS-SRTP` keys derive solely from the pairwise `Client <-> SFU` TLS 1.3 handshake (`EXTRACTOR-dtls_srtp`) and never mix with `exporter_secret_E`, $\mathcal{A}_{\text{sfu}}$'s distinguisher advantage against SFrame ciphertexts is bounded by:
   $$\text{Adv}^{\text{IND-CPA}}_{\text{NT98-SFrame}}(\mathcal{A}_{\text{sfu}}) \le \text{Adv}^{\text{TreeKEM}}_{\text{MLS}}(\mathcal{A}_{\text{sfu}}) + \text{Adv}^{\text{PRF}}_{\text{HKDF}}(\mathcal{A}_{\text{sfu}}) + \sum_{L} \text{Adv}^{\text{IND-CPA}}_{\text{AEAD}}(\mathcal{B}_L) \le \text{negl}(\lambda)$$
2. **Cross-Sender & Cross-Epoch Splicing Resistance (Authenticity)**: Each sender $L$ at epoch $E$ derives an independent $\text{sframe\_key}_{E, L}$ bound via HKDF `info` to both `L` and `KID`, and binds the exact SFrame header (`KID`, `CTR`) inside AEAD `AAD`. If $\mathcal{A}_{\text{sfu}}$ rewrites an RTP SSRC to impersonate speaker $L'$ using speaker $L$'s frame, or replays a prior `CTR` within the sliding window, either the recipient maps `KID` to speaker $L$ (exposing the SSRC mismatch) or AEAD verification fails with probability $\ge 1 - 2^{-128}$, raising `Nt98Error::SFrameAuthFailed` before the frame ever reaches `audiopus` or the GPU video decoder.

```mermaid
sequenceDiagram
    participant Sender as "Streamer (@cypher, 4K 240fps + 510kbps Opus)"
    participant SFU as "Untrusted Blind SFU (LiveKit / Rust SFU)"
    participant Viewer as "Gamer Receiver (@kestrel, <0.5% CPU)"

    Note over Sender,Viewer: Active MLS Epoch E-1 with SFrame Ring [E-1, E-2]
    Sender->>Sender: HW AV1 Encode Frame 4810 then SFrame Encrypt (KID E-1, CTR=4810)
    Sender->>SFU: DTLS 1.3 / SRTP Packetized RTP (Cleartext DD Header + Opaque SFrame)
    SFU->>SFU: Read RTP SSRC and SVC Layer Only (Cannot Decrypt SFrame Payload)
    SFU->>Viewer: Forward SRTP to Viewer SFrame Decrypt via Ring Slot [E-1]

    Note over Sender,Viewer: Live Member Join Commits MLS Epoch E Mid-Stream
    Sender->>Sender: Install Epoch E in Ring [E, E-1, E-2] (Zeroize E-3) and Reset CTR=0
    Sender->>SFU: In-Flight NACK Retransmit (KID E-1, CTR=4811) + New Frame (KID E, CTR=0)
    SFU->>Viewer: Deliver Interleaved E-1 and E RTP Packets
    Viewer->>Viewer: Lookup KID E-1 in Ring[E-1] and KID E in Ring[E] (Zero Dropped Frames)
```

---

## 5. Unreliable, Unordered Keystroke Streaming Protocol (`KeystrokeDatagramV1`)

### 5.1 Transport Configuration & Elimination of Head-of-Line (HOL) Blocking

NT98 streams live character-by-character typing and backspacing directly into the `19px` phosphor-green **Live Preview Deck** (`UserA: I hat...`) over a strictly **unreliable, unordered datagram transport**:

- **WebRTC SCTP DataChannel (`str0m` / RFC 8831 / RFC 3758 PR-SCTP)**:
  ```rust
  ChannelConfig {
      label: "nt98-keystroke-dg-v1".into(),
      ordered: false,
      reliability: Reliability::MaxRetransmits { retransmits: 0 }, // maxRetransmits: 0
      negotiated: Some(0x0098),
      ..Default::default()
  }
  ```
  *(Matches W3C WebRTC `RTCDataChannelInit { ordered: false, maxRetransmits: 0 }`.)*
- **QUIC Unreliable Datagram (`quinn` / WebTransport RFC 9221)**:
  Sent inside QUIC `DATAGRAM` frames (`0x30`/`0x31`), never entering QUIC stream retransmission buffers.

**Why Reliable/Ordered Streams Are Prohibited for Keystroke Streaming**: Over a residential gaming connection experiencing $1.5\%$ UDP packet loss at $60\text{ ms}$ RTT, an ordered stream (`ordered: true`) stalls every subsequent keystroke behind a lost packet for $1\text{–}3\times\text{RTT}$ ($60\text{–}180\text{ ms}$), then dumps all buffered characters in a single unnatural burst. By transmitting cumulative bounded live-buffer snapshots (`<= 512 B` UTF-8) over `ordered: false, maxRetransmits: 0`, any newer packet `#k+1` immediately supersedes lost packet `#k` in $0\text{ ms}$ with **zero Head-of-Line blocking**.

### 5.2 Byte-Exact `KeystrokeDatagramV1` Wire Diagram

The AEAD key for epoch $E$ is derived once per epoch via:

$$\text{keystroke\_aead\_key}_E = \text{MLS-Exporter}(\text{"nt98-keystroke-dg-v1"}, \text{u64::to\_be\_bytes}(E), 32)$$

Every datagram consists of a **26-byte Cleartext Authenticated Header (`AAD`)**, `0..=512` bytes of `ChaCha20-Poly1305` ciphertext, and a **16-byte `Poly1305` Authentication Tag** (`42..=554` total wire bytes — always fitting comfortably inside a single `1200 B` QUIC/WebRTC MTU with zero IP fragmentation):

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|magic_ver=0x98 |     flags     |      mls_epoch (Bytes 0..2)   |  Bytes 0..4
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                     mls_epoch (Bytes 2..6)                    |  Bytes 4..8
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     mls_epoch (Bytes 6..8)    |  sender_leaf_index (Bytes 0..2|  Bytes 8..12
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|sender_leaf_idx (Bytes 2..4)   |    monotonic_seq (Bytes 0..2) |  Bytes 12..16
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                   monotonic_seq (Bytes 2..6)                  |  Bytes 16..20
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|   monotonic_seq (Bytes 6..8)  |       cursor_pos (u16 BE)     |  Bytes 20..24
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|        utf8_len (u16 BE)      |                               |  Bytes 24..26 (End AAD)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+                               +
|                                                               |
~   ChaCha20 Ciphertext: UTF-8 Live Preview Buffer (0..=512 B)  ~  Bytes 26..26+L
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+                Poly1305 Authentication Tag (16 Bytes)         +  Bytes 26+L..42+L
|          Authenticates AAD [0..26] + Ciphertext [26..26+L]    |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

#### Header Field & Flag Bit Specification (`src/net/keystroke_datagram.rs`)

| Byte Offset | Rust Type | Field Name | Normative Value & Semantics |
| :--- | :--- | :--- | :--- |
| `0..1` | `u8` | `magic_ver` | **MUST** equal `0x98` (`KEYSTROKE_MAGIC_V1`). |
| `1..2` | `u8` | `flags` | Bitmask: `0x01` = `FLAG_ACTIVE_TYPING` (render live text + 3 animated retro dots `...`), `0x02` = `FLAG_BACKSPACE_DELTA` (user pressed Backspace/Delete shrinking buffer), `0x04` = `FLAG_COMMIT_CLEAR` (`Enter` pressed; clear Live Preview Deck & trigger GPU upward shrink/fade), `0x08` = `FLAG_IDLE_EXPIRE` (idle timeout; clear slot). Bits `0xF0` **MUST** be `0`. |
| `2..10` | `u64` BE | `mls_epoch` | Active MLS epoch ID $E$. Validated against receiver's current channel epoch. |
| `10..14` | `u32` BE | `sender_leaf_index` | Sender's leaf index in the channel MLS Ratchet Tree (`0..2^32-1`). |
| `14..22` | `u64` BE | `monotonic_seq` | Strictly increasing per-sender atomic counter (`1, 2, 3, ...`) within `mls_epoch`. |
| `22..24` | `u16` BE | `cursor_pos` | Caret byte/character index within `live_text` (`0..=utf8_len`). |
| `24..26` | `u16` BE | `utf8_len` | Byte length $L$ of encrypted UTF-8 payload (`0 <= L <= 512`). Packets with $L > 512$ **MUST** be rejected prior to allocation. |
| `26..26+L` | `[u8; L]` | `ciphertext` | `ChaCha20` encrypted UTF-8 live buffer string. |
| `26+L..42+L` | `[u8; 16]` | `poly1305_tag` | `Poly1305` MAC computed over `AAD = wire[0..26]` and `ciphertext`. |

### 5.3 Deterministic Stateless Nonce & Security Proofs

The 96-bit (`12-byte`) `ChaCha20-Poly1305` (RFC 8439) nonce is constructed deterministically with **zero random IV transmission overhead** by concatenating `wire[10..14]` and `wire[14..22]`:

$$\text{Nonce}_{12\text{B}} = \text{sender\_leaf\_index}_{\text{4B BE}} \;\|\; \text{monotonic\_seq}_{\text{8B BE}}$$

- **Proof of Zero Nonce Reuse Across Group & Time**:
  1. Across epochs $E \neq E'$, `MLS-Exporter("nt98-keystroke-dg-v1", E_be8, 32)` produces independent keys.
  2. Within any fixed epoch $E$, RFC 9420 Ratchet Tree invariants guarantee that no two distinct active members share the same `sender_leaf_index` ($L_i \neq L_j \implies \text{Nonce}[0..4]_i \neq \text{Nonce}[0..4]_j$).
  3. Within a single sender $L_i$ in epoch $E$, `KeystrokeDatagramEngine::encode_outbound` increments an atomic `AtomicU64` (`fetch_add(1, Ordering::Relaxed) + 1`) strictly monotonically before sealing. Exhausting $2^{64} - 1$ keystrokes at $500\text{ Hz}$ continuous typing requires $1.16 \times 10^9$ years; if `monotonic_seq == u64::MAX`, the client **MUST** force an MLS epoch rotation (`rotate_channel_mls_epoch`) before emitting another datagram. Thus $(E, K_E, \text{Nonce})$ is globally unique across all encryptions with probability $1$.
- **Proof of Zero Cipher Desynchronization Under Arbitrary Loss & Reordering**:
  Because $\text{Nonce}_{12\text{B}}$ is extracted directly from `wire[10..22]` (which is cryptographically bound inside `AAD = wire[0..26]`) and `ChaCha20-Poly1305` is a stateless AEAD over a self-contained `<= 512 B` live preview buffer, arbitrary packet loss (e.g., dropping packets `#12..#99`) or arbitrary network reordering (`#104` arriving before `#101`) causes **zero** internal state drift.

### 5.4 $O(1)$ Anti-Jitter Monotonic Watermark Drop Rule & Anti-DoS Ordering

Each receiver maintains `high_watermark: Map<(ChannelId, u64 /* epoch */, u32 /* sender_leaf */), u64>`. On arrival of `wire_packet`:

1. **Constant-Time Structural Bounds Check ($O(1)$)**: Verify `wire_packet.len() >= 42`, `wire_packet[0] == 0x98`, `utf8_len <= 512`, and `wire_packet.len() == 42 + usize::from(utf8_len)`.
2. **Epoch Match Check ($O(1)$)**: Parse `mls_epoch`. If `mls_epoch != expected_epoch`, abort with `Nt98Error::MlsEpochMismatch { expected: expected_epoch, received: mls_epoch }`.
3. **Pre-Crypto Stale Watermark Drop ($O(1)$)**: Read `hwm = high_watermark.get(&(channel_id, mls_epoch, sender_leaf)).copied().unwrap_or(0)`. If `monotonic_seq <= hwm`, **drop the packet immediately in $O(1)$** returning `Nt98Error::StaleDatagramDropped { sender_leaf, seq: monotonic_seq, high_watermark: hwm }` — saving AEAD CPU cycles and never touching SolidJS signals or DOM layout!
4. **AEAD Verification**: Reconstruct `Nonce = wire_packet[10..22]` and verify `ChaCha20Poly1305::decrypt(nonce, Payload { msg: &wire_packet[26..], aad: &wire_packet[0..26] })` + UTF-8 validity.
5. **Post-Auth Watermark Commit (Critical Anti-DoS Invariant)**: The receiver **MUST** update `high_watermark = monotonic_seq` **ONLY AFTER** step 4 (`Poly1305` tag verification) succeeds! Updating `high_watermark` prior to AEAD verification would allow an unauthenticated WAN attacker ($\mathcal{A}_{\text{wan}}$) to inject a single forged packet with `monotonic_seq = u64::MAX`, permanently silencing legitimate keystrokes from `sender_leaf`.

```mermaid
stateDiagram-v2
    [*] --> BoundCheck : Inbound UDP / SCTP Datagram (ordered=false, maxRetransmits=0)
    state "1. Bounds and Magic Check (len >= 42, magic == 0x98, utf8_len <= 512)" as BoundCheck
    state "2. Epoch Check (mls_epoch == expected_epoch)" as EpochCheck
    state "3. O(1) Watermark Filter (monotonic_seq > high_watermark[leaf])" as WatermarkCheck
    state "4. Stateless ChaCha20-Poly1305 Verify (Nonce = leaf_4B || seq_8B, AAD = [0..26])" as AeadVerify
    state "5. Commit high_watermark[leaf] = monotonic_seq and Update 19px Live Preview Deck" as CommitLive
    state "Drop O(1) via StaleDatagramDropped (Zero HOL Blocking, Zero DOM Touch)" as DropStale
    state "Reject Packet (Invalid Magic / Epoch Mismatch / Bad Poly1305 Tag)" as RejectInvalid

    BoundCheck --> EpochCheck : Valid Bounds
    BoundCheck --> RejectInvalid : Malformed
    EpochCheck --> WatermarkCheck : Epoch Matches
    EpochCheck --> RejectInvalid : MlsEpochMismatch
    WatermarkCheck --> DropStale : monotonic_seq <= high_watermark
    WatermarkCheck --> AeadVerify : Strictly Newer Sequence
    AeadVerify --> RejectInvalid : Tag Auth Failed (Watermark Unchanged)
    AeadVerify --> CommitLive : Authenticated UTF-8 Delta
    CommitLive --> [*]
    DropStale --> [*]
    RejectInvalid --> [*]
```

---

## 6. Authenticated Viewport-Render Single-`✓` Read Receipt Protocol (`ViewportRenderReceiptV1`)

### 6.1 Strict UX & Cryptographic Anti-Clutter Mandate

NT98 enforces a **Zero-Noise Delivery State Policy**:
- Implementations **MUST NEVER** emit, transmit, or render `"Sending..."`, `"Sent"`, `"Delivered"`, hollow checkmarks, or double-checkmarks (two checkmarks).
- From the instant a sender hits `Enter` (`commit_encrypted_message`, triggering the `~220ms` GPU upward shrink/fade transition from the `19px` Live Preview Deck into the `13px` Historic Console Log) until a recipient physically renders the decrypted message on screen, the historic console row displays **nothing** beside the message text (`[14:32:09] <@you> rotating mid now`).
- Only when a verified `ViewportRenderReceiptV1` arrives does NT98 render **strictly one** crisp pixel phosphor-green checkmark paired with the `HH:MM:SS` timestamp: **`✓ 14:32:14`**.

### 6.2 Conjunctive 3-Predicate Trigger Specification

A recipient client **MUST** emit `ViewportRenderReceiptV1` (via Tauri IPC `acknowledge_viewport_render(channel_id, message_id, rendered_at_ms)`) **if and only if ALL THREE predicates ($P_1 \land P_2 \land P_3$) simultaneously hold**:

$$T_{\text{emit}}(m) \iff P_1(m) \;\land\; P_2(\text{window}) \;\land\; P_3(\text{dom\_row}_m)$$

1. **$P_1$ — MLS Cryptographic Plaintext Authenticity (`plaintext_ready == true`)**:
   The inbound `MLSMessage::PrivateMessage` carrying `message_id` has passed `SecretTree` AEAD authentication, `membership_tag` verification, and leaf Ed25519 signature verification inside `MlsEngine`.
2. **$P_2$ — Active Foreground Window & Unsuspended Gaming WebView**:
   `!app_state.tray_suspended && document.visibilityState === "visible" && document.hasFocus()`.
   *Gaming Tray Invariant*: When a user minimizes NT98 to the system tray (`set_tray_suspension_mode(true)`) to drop UI RAM to `~0 MB` (`~18 MB` total Rust daemon RSS) while gaming, background MLS messages decrypt silently in Rust RAM without emitting `ViewportRenderReceiptV1` until the user restores the console window!
3. **$P_3$ — Physical Scrollport Paint Intersection (`IntersectionObserver >= 0.85`)**:
   The rendered `13px` console DOM element for `message_id` intersects the visible console scrollport with `entry.isIntersecting === true` and `entry.intersectionRatio >= 0.85` across a committed display frame.

### 6.3 Wire Format & Anti-Forgery Leaf Signature (`ViewportRenderReceiptV1`)

`ViewportRenderReceiptV1` is serialized as an MLS application control payload (`content_type = Application`, frame discriminator `0x99`) encrypted inside an MLS `PrivateMessage` **and** explicitly signed by the reader's MLS `LeafNode` Ed25519 credential signing key:

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|frame_kind=0x99|  version=0x01 |  handle_len   |   reserved=0  |  Bytes 0..4
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+               message_id (16 Bytes: BLAKE3_128)               +  Bytes 4..20
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       mls_epoch (u64 BE)                      |  Bytes 20..28
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                  reader_leaf_index (u32 BE)                   |  Bytes 28..32
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    rendered_at_ms (u64 BE)                    |  Bytes 32..40
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|            reader_handle (UTF-8, handle_len Bytes)            ~  Bytes 40..40+H
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+             reader_leaf_ed25519_sig (64 Bytes)                +  Bytes 40+H..104+H
|    Ed25519.Sign(sk_leaf, "NT98-VIEWPORT-RECEIPT-V1" || ...)   |
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

#### Anti-Forgery Verification & Replay Deduplication

1. **Transcript Binding**: `reader_leaf_ed25519_sig` signs the domain-separated byte string:
   $$\text{sig\_input} = \text{"NT98-VIEWPORT-RECEIPT-V1"} \;\|\; \text{BLAKE3}(\text{channel\_id}) \;\|\; \text{mls\_epoch\_be8} \;\|\; \text{message\_id}_{16\text{B}} \;\|\; \text{reader\_leaf\_be4} \;\|\; \text{rendered\_at\_ms\_be8}$$
2. **Leaf Credential Pinning**: Upon decrypting the enclosing MLS `PrivateMessage`, `MlsEngine` verifies `mls_sender.leaf_index == reader_leaf_index` and verifies `reader_leaf_ed25519_sig` against `RatchetTree[reader_leaf_index].credential.ed25519_public_key`. Consequently, **no malicious group insider ($\mathcal{A}_{\text{member}}$) and no blind relay ($\mathcal{A}_{\text{relay}}$) can forge a read receipt on behalf of another user**.
3. **Clock-Skew Clamping & Idempotency**: If `rendered_at_ms > local_now_ms + 30_000`, the display timestamp is clamped to `local_now_ms`; if `rendered_at_ms < msg_committed_at_ms`, it is clamped to `msg_committed_at_ms`. Duplicate receipts for `(message_id, reader_leaf_index)` are ignored after the first verified receipt.
4. **UI Presentation Contract & Bilateral Privacy Policy**:
   - **Inline Console Row**: Displays `✓ HH:MM:SS` (`#00ff66`, e.g., `✓ 14:32:14`) once $\ge 1$ non-sender leaf verifies.
   - **Group Channel Hover Tooltip**: Hovering `✓ 14:32:14` opens a `0px`-corner beveled Win98 tooltip (`#0d0d0d` background, `#3a3a3a`/`#0a0a0a` outset bevel) listing every verified reader's handle and exact `HH:MM:SS` seen timestamp sorted chronologically.
   - **Privacy Policy**: Channels or users opting into `ReceiptPolicy::Private` omit outbound `ViewportRenderReceiptV1` emission and symmetrically suppress inbound peer receipt tooltips (preventing asymmetric lurker surveillance).

```mermaid
stateDiagram-v2
    [*] --> TypingPreview : KeystrokeDatagramV1 Streaming
    state "19px Live Preview Deck (UserA live typing...)" as TypingPreview
    state "13px Historic Console Row — NO Status Icon (Sending / Sent / Multi-Check Prohibited)" as UnreadRow
    state "Predicate P1 — MLS PrivateMessage AEAD + Ed25519 Verified" as Pred1
    state "Predicate P2 — Active Unsuspended Window (!tray_suspended and visible)" as Pred2
    state "Predicate P3 — Scrollport IntersectionObserver >= 0.85" as Pred3
    state "Emit Signed ViewportRenderReceiptV1 and Render Single Checkmark HH-MM-SS" as SingleCheck

    TypingPreview --> UnreadRow : Press Enter (220ms GPU Upward Slide + Shrink/Fade)
    UnreadRow --> Pred1 : Recipient Decrypts MLS Ciphertext
    Pred1 --> Pred2 : Tray Restored / Window Visible
    Pred2 --> Pred3 : Row Scrolled >= 85% Into Console Viewport
    Pred3 --> SingleCheck : Ed25519 Leaf Signature Verified by Sender
    SingleCheck --> [*]
```

---

## 7. 100GB+ Ephemeral P2P Swarm & Auto-Vanish Protocol (`EphemeralSwarmOfferV1`)

### 7.1 `iroh` QUIC Hole-Punching & `iroh-blobs` BLAKE3 Bao Verified Streaming

NT98 enables members inside any encrypted channel to share **100GB+ raw gameplay captures, VM images, or modpacks** directly peer-to-peer with **zero cloud upload limits** and **zero local application cache bloat**:

1. **NAT Traversal (`iroh` over `quinn` QUIC)**:
   - Peers establish direct end-to-end TLS 1.3 QUIC connections pinned to ephemeral per-transfer `Ed25519` `NodeId` certificates using UDP hole-punching (QAD / STUN address discovery exchanged inside the MLS channel offer). If both peers sit behind strict symmetric corporate NATs, encrypted slices tunnel seamlessly through a blind `iroh` relay with zero plaintext exposure.
2. **BLAKE3 Bao Verified Streaming Merkle Math (`iroh-blobs`)**:
   - Standard BLAKE3 splits an input stream into `1,024 B` chunks arranged in a binary Merkle tree. `iroh-blobs` uses **Bao chunk groups** with `chunk_group_log = 4` ($2^4 = 16$ chunks = **`16 KiB` leaf hashes**), cutting outboard Merkle tree size by $16\times$ (`~0.2%` overhead: only `~204 MB` streaming outboard proof for a `100 GiB` file, streamed incrementally without holding the tree in RAM!).
   - At the swarm scheduling layer (`src/net/ephemeral_p2p.rs`), files are partitioned into **`1 MiB` (`1,048,576 B`) P2P Swarm Slices** (`chunk_size_bytes = 1_048_576`, comprising $64$ contiguous `16 KiB` Bao chunk groups).
   - For a file of size $S$ bytes (`total_bytes`, e.g., $S = 137,868,450,201\text{ B} \approx 128.4\text{ GB}$), the slice count is $M = \lceil S / 1,048,576 \rceil$. When downloading slice $i \in [0, M)$ concurrently from multiple channel peers (leechers immediately re-seed verified slices to other channel peers in a BitTorrent-style mesh), `iroh-blobs` verifies the compact $\lceil \log_2(M \cdot 64) \rceil$-node Bao Merkle inclusion proof against the immutable 32-byte `blake3_bao_root` **before** passing the ciphertext slice to `EphemeralP2pManager`! Any corrupted slice from a faulty or malicious peer is rejected in $< 0.25\text{ ms}$ on AVX2/NEON and banned.

### 7.2 Per-Chunk Symmetric E2EE Derivation Schedule

Even though `iroh` QUIC uses TLS 1.3 and `iroh-blobs` addresses data by ciphertext Bao root, every `1 MiB` slice is independently encrypted with **`ChaCha20-Poly1305`** keyed from the channel's MLS epoch so an untrusted `iroh` relay or external DHT/node knowing a hash can **never** decrypt or confirm plaintext file contents:

1. **MLS Swarm Base Secret (`32 bytes`)**:
   $$\text{p2p\_swarm\_secret} = \text{MLS-Exporter}(\text{"nt98-p2p-swarm-v1"}, \text{transfer\_id\_bytes}_{16\text{B}}, 32)$$
2. **Transfer Chunk AEAD Key (`HKDF-SHA256`)**:
   $$\text{chunk\_aead\_key}_{32\text{B}} = \text{HKDF-Expand}(\text{HKDF-Extract}(\text{salt} = \text{transfer\_id\_bytes}_{16\text{B}}, \text{IKM} = \text{p2p\_swarm\_secret}), \text{"nt98-p2p-chunk-key-v1"}, 32)$$
3. **Deterministic 12-Byte Little-Endian Chunk Nonce**:
   $$\text{chunk\_nonce}_{12\text{B}} = \text{u64::to\_le\_bytes}(\text{chunk\_index}) \;\|\; \text{0x0000\_0000}_{4\text{B}}$$
4. **Slice Sealing (`AAD` Binding Transfer ID, Offset, & Final-Chunk Length)**:
   $$\text{AAD}_{28\text{B}} = \text{transfer\_id\_bytes}_{16\text{B}} \;\|\; \text{u64::to\_le\_bytes}(\text{chunk\_index}) \;\|\; \text{u32::to\_le\_bytes}(\text{plain\_slice\_len})$$
   $$\text{ciphertext\_slice} = \text{ChaCha20Poly1305::Encrypt}(\text{chunk\_aead\_key}, \text{chunk\_nonce}_{12\text{B}}, \text{AAD}_{28\text{B}}, \text{plain\_slice})$$
   - Output slice size is `plain_slice_len + 16` (`1,048,592 B` for full `1 MiB` interior slices).
   - `blake3_bao_root` inside `EphemeralSwarmOfferV1` commits over the encrypted slice stream (enabling zero-knowledge `iroh-blobs` Bao transport verification) while an inner `plaintext_blake3_root` inside the MLS offer verifies end-to-end file integrity!

### 7.3 Wire Messages (`EphemeralSwarmOfferV1` & `EphemeralTransferTombstoneV1`)

Both control frames travel encrypted inside the channel's MLS `PrivateMessage` stream:

```text
+-----------------------------------------------------------------------+
| EphemeralSwarmOfferV1 (MLS Application Control Frame: magic = 0x9A)   |
+------------------+--------------+-------------------------------------+
| Byte Offset      | Type         | Field Description                   |
+------------------+--------------+-------------------------------------+
| 0..1             | u8           | frame_magic = 0x9A                  |
| 1..2             | u8           | version = 0x01                      |
| 2..18            | [u8; 16]     | transfer_id (Random 128-bit ID)     |
| 18..26           | u64 BE       | mls_epoch                           |
| 26..30           | u32 BE       | seeder_leaf_index                   |
| 30..38           | u64 BE       | total_bytes (Supports >100 GiB u64) |
| 38..42           | u32 BE       | chunk_size_bytes (= 1_048_576)      |
| 42..74           | [u8; 32]     | blake3_bao_root (Ciphertext Bao)    |
| 74..106          | [u8; 32]     | plaintext_blake3_root               |
| 106..138         | [u8; 32]     | iroh_ephemeral_node_id (Ed25519 PK) |
| 138..140         | u16 BE       | file_name_len (Sanitized Basename)  |
| 140..140+F       | UTF-8        | file_name (Zero path traversal!)    |
| 140+F..142+F     | u16 BE       | endpoints_len                       |
| 142+F..142+F+E   | Bytes        | Direct SocketAddrs + Relay Hint     |
| 142+F+E..206+F+E | [u8; 64]     | seeder_leaf_ed25519_sig             |
+------------------+--------------+-------------------------------------+

+-----------------------------------------------------------------------+
| EphemeralTransferTombstoneV1 (MLS Control Frame: magic = 0x9B)        |
+------------------+--------------+-------------------------------------+
| 0..1             | u8           | frame_magic = 0x9B                  |
| 1..2             | u8           | reason (0x01=Completed, 0x02=Abort) |
| 2..18            | [u8; 16]     | transfer_id                         |
| 18..26           | u64 BE       | mls_epoch                           |
| 26..30           | u32 BE       | issuer_leaf_index                   |
| 30..94           | [u8; 64]     | issuer_leaf_ed25519_sig             |
+------------------+--------------+-------------------------------------+
```

### 7.4 Zero-Cache OS Positional File I/O (`pread` / `pwrite` Pipeline)

To uphold the **Zero App Storage Bloat (`zero_app_cache == true`)** and **`< 45 MB` RAM** guarantees even when transferring a `150 GB` 4K raw video capture:

1. **Sender Positional Read (`read_encrypted_chunk_positional`)**:
   - Opens `os_source_path` directly in read-only mode (`std::fs::File::open`).
   - Computes exact byte offset `byte_offset = chunk_index * u64::from(chunk_size_bytes)`.
   - Reads only that `<= 1 MiB` window directly from the OS page cache / NVMe controller without moving a shared file cursor (enabling lock-free multi-peer parallel reads):
     - **Unix (`macos`, `linux`, `android`)**: `std::os::unix::fs::FileExt::read_at(&file, &mut plain_buf, byte_offset)` (`pread64`).
     - **Windows (`windows`)**: `std::os::windows::fs::FileExt::seek_read(&file, &mut plain_buf, byte_offset)` (`ReadFile` with `OVERLAPPED` offset).
   - Encrypts in place with `ChaCha20Poly1305` and transmits over the `iroh` QUIC stream. **Zero bytes** are copied into Tauri `AppData`, temp folders, SQLite, or WebView memory!
2. **Receiver Positional Sparse Write (`write_verified_chunk_positional`)**:
   - Sanitizes `file_name` strictly (`Path::file_name()` stripping `/`, `\`, `..`, NUL, and reserved Windows device names) and preallocates a sparse target file `<UserDownloads>/<file_name>.nt98part` (`file.set_len(total_bytes)`).
   - For each arriving out-of-order swarm slice `chunk_index`:
     1. Verifies `iroh-blobs` BLAKE3 Bao branch proof against `blake3_bao_root`.
     2. Verifies & decrypts `ChaCha20Poly1305` using `chunk_nonce` and `AAD` into a pooled `1 MiB` scratch buffer.
     3. Writes directly to `byte_offset = chunk_index * 1_048_576` via Unix `FileExt::write_at` (`pwrite64`) or Windows `FileExt::seek_write`.
     4. Marks bit `chunk_index` in a compact bitset (`12.5 KB` RAM for `102,400` chunks of a `100 GiB` file!) and updates `transferred_bytes`.

### 7.5 Instant Auto-Vanish Semantics (`CompletedVanished` / `AbortedVanished`)

Ephemeral transfers in NT98 are **strictly transient live events**, never permanent archive records:

1. **100.0% Completion Trigger (`TransferPhase::CompletedVanished`)**:
   The exact instant all slice bits verify (`transferred_bytes == total_bytes`):
   - Receiver atomically renames `<file_name>.nt98part` $\to$ `<file_name>` inside the user's OS Downloads folder and flushes directory metadata (`sync_data`).
   - `EphemeralP2pManager` immediately zeroizes `p2p_swarm_secret` and `chunk_aead_key` (`Zeroize`), closes the ephemeral `iroh` endpoint, **purges `transfer_id` from `active_transfers`**, and returns `None` / `TransferPhase::CompletedVanished` to the Tauri IPC layer.
   - SolidJS unmounts `<EphemeralTransferWidget />` in **`0ms`** from the console viewport — leaving **zero clickable links, zero expired cards, and zero chat clutter**.
2. **Sender Abort Seed Trigger (`TransferPhase::AbortedVanished`)**:
   If the sender clicks `[ABORT SEED]` (`abort_ephemeral_p2p_transfer(transfer_id)` -> `abort_transfer_and_vanish`):
   - Sender signs and broadcasts `EphemeralTransferTombstoneV1(reason = 0x02)` over the MLS channel, drops its `File` handle, zeroizes keys, and purges its local descriptor.
   - Every active receiver verifies `issuer_leaf_index == seeder_leaf_index` + Ed25519 signature, immediately aborts QUIC slice streams, **unlinks (`std::fs::remove_file`) the incomplete `.nt98part` sparse file** so zero partial junk remains on disk, zeroizes keys, and unmounts the console widget in `0ms`!

```mermaid
sequenceDiagram
    participant Seeder as "Seeder OS NVMe + Rust Core (@cypher)"
    participant Channel as "MLS Channel / Blind Relay"
    participant Leecher as "Receiver Rust Core + OS Downloads (@kestrel)"

    Seeder->>Seeder: Stream BLAKE3 Bao Root + Derive MLS-Exporter('nt98-p2p-swarm-v1', tid, 32)
    Seeder->>Channel: MLS PrivateMessage EphemeralSwarmOfferV1 (128.4 GB, Bao Root, iroh NodeAddr)
    Channel-->>Leecher: Decrypt Offer and Render Live Win98 ASCII Progress Block in Console
    Leecher->>Leecher: Preallocate Sparse File in OS Downloads (0 B App/WebView Cache)
    Leecher->>Seeder: iroh Direct QUIC Hole-Punch and Request Slices [0..N] Out-of-Order
    Seeder->>Seeder: OS Positional pread64 / seek_read(offset) + ChaCha20-Poly1305 Seal
    Seeder-->>Leecher: Stream 1 MiB Ciphertext Slices + Bao Merkle Branch Proofs
    Leecher->>Leecher: Verify Bao Proof + Decrypt AEAD then OS Positional pwrite64 / seek_write(offset)
    Note over Seeder,Leecher: Instant Auto-Vanish at 100.0% (or Sender [ABORT SEED] Tombstone)
    Leecher->>Leecher: Atomic Rename .nt98part to Final File, Zeroize Keys, Purge Map and Vanish Widget (0ms)
```

```mermaid
stateDiagram-v2
    [*] --> OfferMinted : start_ephemeral_p2p_offer(channel_id, os_source_path)
    state "Offer Minted (BLAKE3 Bao Indexed, 0 B Copied to AppData)" as OfferMinted
    state "ActiveSwarm (Win98 ASCII Progress Visible, pread to QUIC to pwrite)" as ActiveSwarm
    state "CompletedVanished (100.0% Rename File, Zeroize Keys, Unmount Widget in 0ms)" as CompletedVanished
    state "AbortedVanished (Abort Seed Unlink .nt98part, Zeroize Keys, Unmount Widget in 0ms)" as AbortedVanished

    OfferMinted --> ActiveSwarm : EphemeralSwarmOfferV1 Broadcast in MLS Epoch
    ActiveSwarm --> ActiveSwarm : Verified 1 MiB Bao + ChaCha20 Slice Written via pwrite/seek_write
    ActiveSwarm --> CompletedVanished : transferred_bytes == total_bytes (100.0%)
    ActiveSwarm --> AbortedVanished : abort_transfer_and_vanish / Signed TombstoneV1
    CompletedVanished --> [*]
    AbortedVanished --> [*]
```

---

## 8. Normative Error Taxonomy & Rust/IPC Contract Alignment

Every cryptographic failure, epoch boundary condition, and anti-jitter drop rule maps deterministically to `Nt98Error` (`src-tauri/src/error.rs`) and Tauri v2 IPC commands (`src-tauri/src/ipc/commands.rs`):

| Wire Protocol Condition | Rust Error Variant (`Nt98Error`) | Memory / Security Action | UI / Transport Behavior |
| :--- | :--- | :--- | :--- |
| Invalid MLS `PrivateMessage` AEAD tag, corrupt `KeyPackage`, or bad Ed25519 receipt sig | `Nt98Error::Crypto(String)` | Reject frame; preserve MLS `SecretTree` & epoch state unchanged | Drop silently; increment crypto audit counter in `CryptoInspectorModal` |
| Inbound `KeystrokeDatagramV1` or control frame has `mls_epoch != current_epoch` | `Nt98Error::MlsEpochMismatch { expected, received }` | Reject datagram before AEAD decryption | Drop packet; trigger background MLS commit catch-up if `received > expected` |
| Inbound `KeystrokeDatagramV1` has `monotonic_seq <= high_watermark[sender_leaf]` | `Nt98Error::StaleDatagramDropped { sender_leaf, seq, high_watermark }` | Drop in $O(1)$ prior to ChaCha20-Poly1305 & watermark mutation | Increment `dropped_stale_datagrams` in `KeystrokeTransportStats`; zero DOM touch |
| Inbound RTP/SFrame media payload fails GCM/Poly1305 tag across `[E, E-1, E-2]` or replays `CTR` | `Nt98Error::SFrameAuthFailed(String)` | Discard encoded media frame before `audiopus` / GPU decoder | Opus PLC conceals `5ms` audio gap or video awaits next frame (`PLI` if burst) |
| Commit or action violates `nt98_acl_tree` (`0xF998`) role bitmask or rank hierarchy | `Nt98Error::PermissionDenied(String)` | Abort `Commit` transition; retain authorized `GroupContext` | Display amber `--nt98-accent-amber` (`#ffb000`) ACL rejection notice |
| Corrupted `iroh-blobs` Bao branch proof or bad `ChaCha20Poly1305` slice tag | `Nt98Error::P2pTransfer(String)` | Discard `1 MiB` buffer before `write_at`/`seek_write`; penalize peer | Re-request slice `chunk_index` from remaining healthy swarm peers |
| Compile attempt on `ios` / `ipados` (`#[cfg(target_os = "ios")]`) | `compile_error!` / `Nt98Error::UnsupportedPlatform` | Hard build-time halt (`build.rs` + `src/lib.rs`) | Binary artifact never produced for excluded Apple mobile OS targets |
