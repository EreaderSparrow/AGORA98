//! IETF Messaging Layer Security (RFC 9420) Group Engine for NT98 (`nt98-console`).
//!
//! Provides `O(log N)` TreeKEM epoch ratcheting, forward-secret per-sender
//! application message framing, cryptographically signed `GroupContextExtensions`
//! role ACL enforcement, Ed25519-signed [`ViewportRenderReceipt`] (`✓ HH:MM:SS`)
//! read receipts, and deterministic RFC 9420 §8.5 `MLS-Exporter` secret derivation.

use std::collections::{HashMap, HashSet};

use aes_gcm::Aes128Gcm;
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::Zeroize;

use crate::error::{Nt98Error, Nt98Result};

use super::rbac::{self, AclEntry, AclExtensionV1, CommitAction, PermissionBits, ServerRole};

/// Canonical MLS-Exporter label for SFrame (RFC 9605) media epoch base secrets (32 bytes).
pub const MLS_EXPORTER_SFRAME_V1: &str = "nt98-sframe-v1";

/// Canonical MLS-Exporter label for unreliable keystroke datagram AEAD keys (32 bytes).
pub const MLS_EXPORTER_KEYSTROKE_DG_V1: &str = "nt98-keystroke-dg-v1";

/// Canonical MLS-Exporter label for ephemeral 100GB+ P2P Bao swarm chunk keys (32 bytes).
pub const MLS_EXPORTER_P2P_SWARM_V1: &str = "nt98-p2p-swarm-v1";

/// Canonical MLS-Exporter label for rotating pseudonymous blind-relay routing tags (16 bytes).
pub const MLS_EXPORTER_BLIND_ROUTING_V1: &str = "nt98-blind-route-v1";

/// Minimum `IntersectionObserver` visibility ratio (in basis points: `8500` = `0.85`)
/// required before a recipient client is permitted to sign a [`ViewportRenderReceipt`].
pub const MIN_VIEWPORT_INTERSECTION_BP: u16 = 8_500;

/// Maximum forward ratchet steps permitted in a single [`decrypt_application_frame_with_epoch_secret`]
/// call to prevent CPU-exhaustion DoS from crafted `generation` fields.
pub const MAX_SKIPPED_GENERATIONS: u32 = 64;

/// Supported RFC 9420 MLS CipherSuites in NT98.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[repr(u16)]
pub enum MlsCipherSuite {
    /// `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (`0x0001`).
    Mls128DhkemX25519Aes128GcmSha256Ed25519 = 0x0001,
    /// `MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519` (`0x0003`, NT98 default).
    Mls128DhkemX25519ChaCha20Poly1305Sha256Ed25519 = 0x0003,
}

impl Default for MlsCipherSuite {
    fn default() -> Self {
        Self::Mls128DhkemX25519ChaCha20Poly1305Sha256Ed25519
    }
}

/// Cryptographically bound channel role inside `GroupContextExtensions`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum ChannelRole {
    Owner,
    Admin,
    Moderator,
    Member,
    SpectatorReadOnly,
}

/// Bitmask of channel capabilities enforced at the MLS cryptographic layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PermissionFlags(pub u32);

impl PermissionFlags {
    pub const SEND_MESSAGE: u32 = 1 << 0;
    pub const SEND_KEYSTROKE: u32 = 1 << 1;
    pub const STREAM_MEDIA: u32 = 1 << 2;
    pub const OFFER_P2P_SWARM: u32 = 1 << 3;
    pub const ROTATE_EPOCH: u32 = 1 << 4;
    pub const MANAGE_ROLES: u32 = 1 << 5;

    #[inline]
    pub const fn for_role(role: ChannelRole) -> Self {
        match role {
            ChannelRole::Owner => Self(
                Self::SEND_MESSAGE
                    | Self::SEND_KEYSTROKE
                    | Self::STREAM_MEDIA
                    | Self::OFFER_P2P_SWARM
                    | Self::ROTATE_EPOCH
                    | Self::MANAGE_ROLES,
            ),
            ChannelRole::Admin => Self(
                Self::SEND_MESSAGE
                    | Self::SEND_KEYSTROKE
                    | Self::STREAM_MEDIA
                    | Self::OFFER_P2P_SWARM
                    | Self::ROTATE_EPOCH
                    | Self::MANAGE_ROLES,
            ),
            ChannelRole::Moderator => Self(
                Self::SEND_MESSAGE
                    | Self::SEND_KEYSTROKE
                    | Self::STREAM_MEDIA
                    | Self::OFFER_P2P_SWARM
                    | Self::ROTATE_EPOCH,
            ),
            ChannelRole::Member => Self(
                Self::SEND_MESSAGE
                    | Self::SEND_KEYSTROKE
                    | Self::STREAM_MEDIA
                    | Self::OFFER_P2P_SWARM,
            ),
            ChannelRole::SpectatorReadOnly => Self(0),
        }
    }

    #[inline]
    pub const fn contains(self, flag: u32) -> bool {
        (self.0 & flag) == flag
    }
}

/// Member leaf entry in the left-balanced binary Ratchet Tree (`TreeKEM`).
#[derive(Debug, Clone)]
pub struct MlsLeafMember {
    pub leaf_index: u32,
    pub handle: String,
    pub role: ChannelRole,
    pub verifying_key_bytes: [u8; 32],
}

/// Signed Role ACL extension anchored in the MLS `GroupContext`.
#[derive(Debug, Clone)]
struct SignedRolePolicyExtension {
    policy_version: u64,
    signer_leaf: u32,
    role_map: Vec<(u32, ChannelRole)>,
    signature_bytes: [u8; 64],
}

/// Per-sender symmetric ratchet inside an epoch's `SecretTree` (RFC 9420 §9).
#[derive(Clone)]
struct SenderSecretRatchet {
    chain_secret: [u8; 32],
    generation: u32,
}

impl Drop for SenderSecretRatchet {
    fn drop(&mut self) {
        self.chain_secret.zeroize();
    }
}

/// Active RFC 9420 §8 epoch secrets for a single channel group.
struct EpochKeySchedule {
    sender_data_secret: [u8; 32],
    encryption_secret: [u8; 32],
    exporter_secret: [u8; 32],
    confirmation_key: [u8; 32],
    init_secret: [u8; 32],
}

impl Drop for EpochKeySchedule {
    fn drop(&mut self) {
        self.sender_data_secret.zeroize();
        self.encryption_secret.zeroize();
        self.exporter_secret.zeroize();
        self.confirmation_key.zeroize();
        self.init_secret.zeroize();
    }
}

/// Auto-zeroizing 32-byte X25519 / TreeKEM private scalar wrapper.
#[derive(Clone)]
struct ZeroizingSecret32([u8; 32]);

impl Drop for ZeroizingSecret32 {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Locally retained private keys for an issued single-use [`TreeKemKeyPackageV1`].
#[derive(Clone)]
struct IssuedKpSecrets {
    init_priv: ZeroizingSecret32,
    leaf_priv: ZeroizingSecret32,
    leaf_pub: [u8; 32],
}

/// Signed RFC 9420 §10 `KeyPackage` (`init_key` + `leaf_node.encryption_key` + Ed25519 signature).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeKemKeyPackageV1 {
    pub version: String,
    pub handle: String,
    pub verifying_key_hex: String,
    pub init_hpke_pub_hex: String,
    pub leaf_hpke_pub_hex: String,
    pub issued_at_ms: u64,
    pub signature_hex: String,
}

/// RFC 9420 §12.1 `Proposal` variants (`Add`, `Remove`, `Update`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum TreeKemProposalV1 {
    Add {
        leaf_index: Option<u32>,
        key_package: TreeKemKeyPackageV1,
        role: ChannelRole,
    },
    Remove {
        removed_leaf_index: Option<u32>,
        removed_handle: String,
    },
    Update,
}

/// HPKE-sealed `path_secret` encrypted to one resolved co-path node (`DHKEM(X25519) + AES-128-GCM`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeKemEncryptedPathSecretV1 {
    pub target_node_index: u32,
    pub hpke_enc_hex: String,
    pub ciphertext_hex: String,
}

/// One direct-path node entry inside an RFC 9420 §7.4 `UpdatePath`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeKemUpdatePathNodeV1 {
    pub parent_node_index: u32,
    pub copath_node_index: u32,
    pub hpke_pub_hex: String,
    pub encrypted_path_secrets: Vec<TreeKemEncryptedPathSecretV1>,
}

/// Left-balanced binary `RatchetTree` slot (RFC 9420 Appendix C).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum TreeKemRatchetNodeV1 {
    Blank,
    Leaf {
        leaf_index: u32,
        handle: String,
        role: ChannelRole,
        verifying_key_hex: String,
        hpke_pub_hex: String,
    },
    Parent {
        node_index: u32,
        hpke_pub_hex: String,
        unmerged_leaves: Vec<u32>,
    },
}

/// Wire-serializable representation of [`SignedRolePolicyExtension`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WireRolePolicyV1 {
    pub policy_version: u64,
    pub signer_leaf: u32,
    pub role_map: Vec<(u32, ChannelRole)>,
    pub signature_hex: String,
}

/// Signed RFC 9420 §12.4 `Commit` wire bundle with `UpdatePath` and `confirmation_tag`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeKemCommitBundleV1 {
    pub version: String,
    pub channel_id: String,
    pub prev_epoch: u64,
    pub epoch: u64,
    pub committer_leaf_index: u32,
    pub committer_handle: String,
    pub committer_verifying_key_hex: String,
    pub proposals: Vec<TreeKemProposalV1>,
    pub new_committer_leaf_hpke_pub_hex: String,
    pub update_path: Vec<TreeKemUpdatePathNodeV1>,
    pub ratchet_leaf_count: u32,
    pub role_policy: WireRolePolicyV1,
    pub acl: AclExtensionV1,
    pub tree_hash_hex: String,
    pub confirmed_transcript_hash_hex: String,
    pub group_context_hash_hex: String,
    pub confirmation_tag_hex: String,
    pub issued_at_ms: u64,
    pub signature_hex: String,
}

/// Signed RFC 9420 §12.4.3.1 `Welcome` wire bundle encrypted to a joiner's `init_key`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TreeKemWelcomeBundleV1 {
    pub version: String,
    pub channel_id: String,
    pub epoch: u64,
    pub cipher_suite: MlsCipherSuite,
    pub recipient_handle: String,
    pub recipient_leaf_index: u32,
    pub recipient_verifying_key_hex: String,
    pub recipient_init_hpke_pub_hex: String,
    pub committer_leaf_index: u32,
    pub committer_handle: String,
    pub committer_verifying_key_hex: String,
    pub hpke_enc_hex: String,
    pub encrypted_group_secrets_hex: String,
    pub ratchet_leaf_count: u32,
    pub ratchet_nodes: Vec<TreeKemRatchetNodeV1>,
    pub role_policy: WireRolePolicyV1,
    pub acl: AclExtensionV1,
    pub tree_hash_hex: String,
    pub confirmed_transcript_hash_hex: String,
    pub group_context_hash_hex: String,
    pub confirmation_tag_hex: String,
    pub issued_at_ms: u64,
    pub signature_hex: String,
}

/// Per-channel MLS group state (`GroupContext` + `TreeKEM` RatchetTree + `SecretTree`).
struct MlsChannelGroup {
    channel_id: String,
    cipher_suite: MlsCipherSuite,
    epoch: u64,
    local_group_leaf_index: u32,
    ratchet_leaf_count: u32,
    ratchet_nodes: Vec<TreeKemRatchetNodeV1>,
    local_node_privs: HashMap<u32, ZeroizingSecret32>,
    tree_hash: [u8; 32],
    confirmed_transcript_hash: [u8; 32],
    group_context_hash: [u8; 32],
    leaves: HashMap<u32, MlsLeafMember>,
    role_policy: SignedRolePolicyExtension,
    /// Signed `nt98_acl_tree` (`0xF998`) `GroupContextExtensions` RBAC tree (Phase 1).
    acl: AclExtensionV1,
    schedule: EpochKeySchedule,
    sender_ratchets: HashMap<u32, SenderSecretRatchet>,
}

/// Wire/IPC representation of an MLS-encrypted application message frame.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MlsApplicationFrame {
    pub message_id: String,
    pub channel_id: String,
    pub mls_epoch: u64,
    pub sender_leaf: u32,
    pub sender_handle: String,
    pub generation: u32,
    pub aad_hex: String,
    pub ciphertext_hex: String,
    pub signature_hex: String,
    pub created_at_ms: u64,
}

/// Summary telemetry of an active MLS channel group for the Crypto Inspector UI.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MlsGroupSummary {
    pub channel_id: String,
    pub cipher_suite: MlsCipherSuite,
    pub epoch: u64,
    pub leaf_count: u32,
    pub treekem_direct_path_len: u32,
    pub group_context_hash_hex: String,
    pub blind_routing_tag_hex: String,
}

/// Single-`✓` authenticated viewport render receipt (`ViewportRenderReceiptV1`).
///
/// Strict NT98 UX & Crypto Invariant:
/// - NEVER emitted on send, relay enqueue, or background socket arrival.
/// - Emitted ONLY when plaintext is authenticated, window is visible (`!suspended`),
///   and `IntersectionObserver` confirms `>= 0.85` viewport visibility.
/// - Formatted strictly as `"✓ HH:MM:SS"` (never double-checkmarks `"✓✓"`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ViewportRenderReceipt {
    pub message_id: String,
    pub channel_id: String,
    pub mls_epoch: u64,
    pub reader_leaf_index: u32,
    pub reader_handle: String,
    pub rendered_at_ms: u64,
    pub display_badge: String,
    pub signature_hex: String,
}

/// Thread-safe inner engine managing local MLS identity and all active channel groups.
pub struct MlsEngine {
    local_leaf_index: u32,
    local_handle: String,
    signing_key: SigningKey,
    verifying_key: VerifyingKey,
    issued_kp_secrets: HashMap<[u8; 32], IssuedKpSecrets>,
    groups: HashMap<String, MlsChannelGroup>,
}

impl MlsEngine {
    /// Initializes a new [`MlsEngine`] with a fresh OS-CSPRNG Ed25519 leaf identity
    /// and pre-provisions the default console channels so IPC calls work out of the box.
    pub fn new(local_leaf_index: u32, local_handle: impl Into<String>) -> Nt98Result<Self> {
        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);
        let signing_key = SigningKey::from_bytes(&seed);
        seed.zeroize();
        let verifying_key = signing_key.verifying_key();

        let mut engine = Self {
            local_leaf_index,
            local_handle: local_handle.into(),
            signing_key,
            verifying_key,
            issued_kp_secrets: HashMap::new(),
            groups: HashMap::new(),
        };

        for default_channel in [
            "general",
            "general-console",
            "zero-copy-rust",
            "benchmarks-fps",
            "scrim-lobby",
            "config-dumps",
            "dm-cypher",
            "dm-kestrel-nullptr",
        ] {
            engine.ensure_channel_group(default_channel)?;
        }

        Ok(engine)
    }

    #[inline]
    pub fn local_leaf_index(&self) -> u32 {
        self.local_leaf_index
    }

    #[inline]
    pub fn local_handle(&self) -> &str {
        &self.local_handle
    }

    #[inline]
    pub fn local_verifying_key_bytes(&self) -> [u8; 32] {
        self.verifying_key.to_bytes()
    }

    #[inline]
    pub fn active_group_count(&self) -> u32 {
        self.groups.len() as u32
    }

    /// Computes the `O(log2 N)` `TreeKEM` direct-path update cost for `leaf_count` members.
    #[inline]
    pub fn treekem_direct_path_len(leaf_count: u32) -> u32 {
        if leaf_count <= 1 {
            0
        } else {
            u32::BITS - (leaf_count - 1).leading_zeros()
        }
    }

    /// Ensures an MLS group exists for `channel_id`, creating genesis epoch `1` if absent.
    pub fn ensure_channel_group(&mut self, channel_id: &str) -> Nt98Result<MlsGroupSummary> {
        if !self.groups.contains_key(channel_id) {
            let mut genesis_init = [0u8; 32];
            OsRng.fill_bytes(&mut genesis_init);
            let mut commit_secret = [0u8; 32];
            OsRng.fill_bytes(&mut commit_secret);
            let mut leaf_ikm = [0u8; 32];
            OsRng.fill_bytes(&mut leaf_ikm);
            let (leaf_priv, leaf_pub) = Self::hpke_derive_keypair(&leaf_ikm)?;
            leaf_ikm.zeroize();

            let ratchet_leaf_count = self.local_leaf_index.saturating_add(1);
            let width = Self::tree_node_width(ratchet_leaf_count) as usize;
            let mut ratchet_nodes = vec![TreeKemRatchetNodeV1::Blank; width];
            let my_node_idx = (2 * self.local_leaf_index) as usize;
            ratchet_nodes[my_node_idx] = TreeKemRatchetNodeV1::Leaf {
                leaf_index: self.local_leaf_index,
                handle: self.local_handle.clone(),
                role: ChannelRole::Owner,
                verifying_key_hex: encode_hex(&self.verifying_key.to_bytes()),
                hpke_pub_hex: encode_hex(&leaf_pub),
            };
            let mut local_node_privs = HashMap::new();
            local_node_privs.insert(2 * self.local_leaf_index, ZeroizingSecret32(leaf_priv));

            let mut leaves = HashMap::new();
            leaves.insert(
                self.local_leaf_index,
                MlsLeafMember {
                    leaf_index: self.local_leaf_index,
                    handle: self.local_handle.clone(),
                    role: ChannelRole::Owner,
                    verifying_key_bytes: self.verifying_key.to_bytes(),
                },
            );

            let role_policy = self.sign_role_policy(channel_id, 1, &leaves);
            let acl = self.sign_acl(channel_id, 1, false, &leaves);
            let tree_hash = Self::compute_tree_hash(&leaves);
            let transcript_hash = *blake3::hash(
                format!("NT98-MLS-GENESIS::{channel_id}::epoch=1").as_bytes(),
            )
            .as_bytes();
            let group_context_hash = Self::compute_group_context_hash(
                MlsCipherSuite::default(),
                channel_id,
                1,
                &tree_hash,
                &transcript_hash,
                &role_policy,
                &acl.signature,
            );
            let schedule =
                Self::derive_epoch_schedule(&genesis_init, &commit_secret, &group_context_hash)?;
            genesis_init.zeroize();
            commit_secret.zeroize();

            let mut sender_ratchets = HashMap::new();
            sender_ratchets.insert(
                self.local_leaf_index,
                Self::derive_leaf_secret_ratchet(&schedule.encryption_secret, self.local_leaf_index)?,
            );

            let group = MlsChannelGroup {
                channel_id: channel_id.to_string(),
                cipher_suite: MlsCipherSuite::default(),
                epoch: 1,
                local_group_leaf_index: self.local_leaf_index,
                ratchet_leaf_count,
                ratchet_nodes,
                local_node_privs,
                tree_hash,
                confirmed_transcript_hash: transcript_hash,
                group_context_hash,
                leaves,
                role_policy,
                acl,
                schedule,
                sender_ratchets,
            };
            self.groups.insert(channel_id.to_string(), group);
        }

        self.group_summary(channel_id)
    }

    /// Adds or updates a peer leaf in `channel_id` and ratchets the MLS epoch (`O(log N)` Commit)
    /// so the updated membership receives post-compromise / forward-secret keys.
    pub fn add_or_update_member(
        &mut self,
        channel_id: &str,
        leaf_index: u32,
        handle: impl Into<String>,
        role: ChannelRole,
        verifying_key_bytes: [u8; 32],
    ) -> Nt98Result<u64> {
        self.ensure_channel_group(channel_id)?;
        self.verify_leaf_permission(channel_id, self.local_leaf_index, PermissionFlags::MANAGE_ROLES)?;

        let handle_str = handle.into();
        {
            let group = self
                .groups
                .get_mut(channel_id)
                .ok_or_else(|| Nt98Error::Crypto(format!("Unknown MLS channel `{channel_id}`")))?;
            group.leaves.insert(
                leaf_index,
                MlsLeafMember {
                    leaf_index,
                    handle: handle_str,
                    role,
                    verifying_key_bytes,
                },
            );
        }
        let (next_policy, next_acl) = {
            let group = self.groups.get(channel_id).ok_or_else(|| {
                Nt98Error::Crypto(format!("Unknown MLS channel `{channel_id}`"))
            })?;
            (
                self.sign_role_policy(
                    channel_id,
                    group.role_policy.policy_version + 1,
                    &group.leaves,
                ),
                self.sign_acl(
                    channel_id,
                    group.acl.policy_version + 1,
                    group.acl.channel_locked,
                    &group.leaves,
                ),
            )
        };
        if let Some(group) = self.groups.get_mut(channel_id) {
            group.role_policy = next_policy;
            group.acl = next_acl;
        }

        self.rotate_epoch(channel_id)
    }

    /// Executes an RFC 9420 `Commit` epoch transition (`E -> E + 1`), mixing fresh CSPRNG
    /// `TreeKEM` path entropy into `init_secret_[E]` for Post-Compromise Security (PCS)
    /// and zeroizing `init_secret_[E]` for Forward Secrecy (FS).
    pub fn rotate_epoch(&mut self, channel_id: &str) -> Nt98Result<u64> {
        self.ensure_channel_group(channel_id)?;
        self.verify_leaf_permission(
            channel_id,
            self.local_leaf_index,
            PermissionFlags::ROTATE_EPOCH,
        )?;
        self.rotate_epoch_unchecked(channel_id)
    }

    /// Epoch transition without a local capability check (callers MUST have authorized the
    /// commit via [`Self::authorize_commit_from`] / `rbac::verify_commit_authorization`).
    fn rotate_epoch_unchecked(&mut self, channel_id: &str) -> Nt98Result<u64> {
        let group = self
            .groups
            .get_mut(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("Unknown MLS channel `{channel_id}`")))?;

        let next_epoch = group.epoch.saturating_add(1);
        let mut commit_secret = [0u8; 32];
        OsRng.fill_bytes(&mut commit_secret);

        let tree_hash = Self::compute_tree_hash(&group.leaves);
        let mut transcript_hasher = blake3::Hasher::new();
        transcript_hasher.update(&group.confirmed_transcript_hash);
        transcript_hasher.update(&next_epoch.to_be_bytes());
        transcript_hasher.update(&tree_hash);
        let next_transcript_hash = *transcript_hasher.finalize().as_bytes();

        let next_context_hash = Self::compute_group_context_hash(
            group.cipher_suite,
            &group.channel_id,
            next_epoch,
            &tree_hash,
            &next_transcript_hash,
            &group.role_policy,
            &group.acl.signature,
        );

        let next_schedule = Self::derive_epoch_schedule(
            &group.schedule.init_secret,
            &commit_secret,
            &next_context_hash,
        )?;
        commit_secret.zeroize();

        let mut next_ratchets = HashMap::with_capacity(group.leaves.len());
        for &leaf_idx in group.leaves.keys() {
            next_ratchets.insert(
                leaf_idx,
                Self::derive_leaf_secret_ratchet(&next_schedule.encryption_secret, leaf_idx)?,
            );
        }

        group.epoch = next_epoch;
        group.tree_hash = tree_hash;
        group.confirmed_transcript_hash = next_transcript_hash;
        group.group_context_hash = next_context_hash;
        // Old `group.schedule` and `group.sender_ratchets` zeroize automatically via `Drop`!
        group.schedule = next_schedule;
        group.sender_ratchets = next_ratchets;

        Ok(next_epoch)
    }

    /// Returns the current MLS epoch number for `channel_id`.
    pub fn current_epoch(&self, channel_id: &str) -> Nt98Result<u64> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;
        Ok(group.epoch)
    }

    /// Returns a diagnostic snapshot of `channel_id`'s MLS group state.
    pub fn group_summary(&self, channel_id: &str) -> Nt98Result<MlsGroupSummary> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;
        let (_, routing_tag) = self.export_blind_routing_tag(channel_id)?;
        let leaf_count = group.leaves.len() as u32;

        Ok(MlsGroupSummary {
            channel_id: group.channel_id.clone(),
            cipher_suite: group.cipher_suite,
            epoch: group.epoch,
            leaf_count,
            treekem_direct_path_len: Self::treekem_direct_path_len(leaf_count),
            group_context_hash_hex: encode_hex(&group.group_context_hash),
            blind_routing_tag_hex: encode_hex(&routing_tag),
        })
    }

    /// Verifies both the Ed25519 signature over `GroupContextExtensions` and that
    /// `leaf_index` holds `required_flag` in the signed ACL policy.
    pub fn verify_leaf_permission(
        &self,
        channel_id: &str,
        leaf_index: u32,
        required_flag: u32,
    ) -> Nt98Result<()> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;

        // 1. Cryptographically authenticate the signed Role ACL extension.
        let signer_member = group.leaves.get(&group.role_policy.signer_leaf).ok_or_else(|| {
            Nt98Error::PermissionDenied("Role ACL signer leaf is not in the Ratchet Tree".into())
        })?;
        let signer_vk = VerifyingKey::from_bytes(&signer_member.verifying_key_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid ACL signer Ed25519 key: {e}")))?;
        let policy_transcript = Self::encode_role_policy_transcript(
            &group.channel_id,
            group.role_policy.policy_version,
            &group.role_policy.role_map,
        );
        let sig = Signature::from_bytes(&group.role_policy.signature_bytes);
        signer_vk.verify(&policy_transcript, &sig).map_err(|_| {
            Nt98Error::PermissionDenied("GroupContextExtensions Role ACL signature invalid".into())
        })?;

        // 1b. Authenticate the signed `nt98_acl_tree` (0xF998) extension bound in GroupContext
        //     against `group.acl.signer_leaf` and enforce monotonic policy versioning.
        let acl_signer_member = group.leaves.get(&group.acl.signer_leaf).ok_or_else(|| {
            Nt98Error::PermissionDenied("ACL signer leaf is not in the Ratchet Tree".into())
        })?;
        group.acl.verify_signature(&acl_signer_member.verifying_key_bytes)?;
        if group.acl.policy_version < group.role_policy.policy_version
            || group.acl.policy_version == 0
        {
            return Err(Nt98Error::PermissionDenied(
                "ACL policy_version regressed behind GroupContext role policy".into(),
            ));
        }

        // 2. Check the leaf's capability bitmask and ACL membership binding.
        let member = group.leaves.get(&leaf_index).ok_or_else(|| {
            Nt98Error::PermissionDenied(format!(
                "Leaf {leaf_index} is not an active member of `{channel_id}`"
            ))
        })?;
        if let Some(acl_entry) = group.acl.entry(leaf_index) {
            if acl_entry.role != Self::server_role_of(member.role) {
                return Err(Nt98Error::PermissionDenied(format!(
                    "Leaf {leaf_index} role mismatch between RatchetTree and signed ACL"
                )));
            }
        } else {
            return Err(Nt98Error::PermissionDenied(format!(
                "Leaf {leaf_index} is absent from signed ACL `{channel_id}`"
            )));
        }
        let perms = PermissionFlags::for_role(member.role);
        if !perms.contains(required_flag) {
            return Err(Nt98Error::PermissionDenied(format!(
                "Leaf {leaf_index} ({:?}) lacks capability mask 0x{required_flag:02x} in `{channel_id}`",
                member.role
            )));
        }

        Ok(())
    }

    // -------------------------------------------------------------------------
    // Phase 1: signed `nt98_acl_tree` (0xF998) RBAC commits
    // -------------------------------------------------------------------------

    /// Maps the legacy [`ChannelRole`] onto the hierarchical [`ServerRole`].
    #[inline]
    pub const fn server_role_of(role: ChannelRole) -> ServerRole {
        match role {
            ChannelRole::Owner => ServerRole::ServerOwner,
            ChannelRole::Admin => ServerRole::Admin,
            ChannelRole::Moderator => ServerRole::ChannelMod,
            ChannelRole::Member | ChannelRole::SpectatorReadOnly => ServerRole::Member,
        }
    }

    fn acl_entries_from_leaves(leaves: &HashMap<u32, MlsLeafMember>) -> Vec<AclEntry> {
        leaves
            .values()
            .map(|m| {
                let mut e = AclEntry::new(m.leaf_index, Self::server_role_of(m.role));
                if m.role == ChannelRole::SpectatorReadOnly {
                    e.extra_deny = PermissionBits::ALL_WRITE;
                }
                e
            })
            .collect()
    }

    #[inline]
    pub fn channel_local_leaf(&self, channel_id: &str) -> u32 {
        self.groups
            .get(channel_id)
            .map(|g| g.local_group_leaf_index)
            .unwrap_or(self.local_leaf_index)
    }

    fn sign_acl(
        &self,
        channel_id: &str,
        policy_version: u64,
        channel_locked: bool,
        leaves: &HashMap<u32, MlsLeafMember>,
    ) -> AclExtensionV1 {
        AclExtensionV1::new_signed(
            channel_id,
            policy_version,
            self.channel_local_leaf(channel_id),
            channel_locked,
            Self::acl_entries_from_leaves(leaves),
            &self.signing_key,
        )
    }

    /// Returns a clone of the signed `nt98_acl_tree` (`0xF998`) extension of `channel_id`.
    pub fn acl_extension(&self, channel_id: &str) -> Nt98Result<AclExtensionV1> {
        self.groups
            .get(channel_id)
            .map(|g| g.acl.clone())
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))
    }

    /// `true` when a moderator has locked `channel_id` (only `ChannelMod`+ may then write).
    pub fn is_channel_locked(&self, channel_id: &str) -> Nt98Result<bool> {
        Ok(self.acl_extension(channel_id)?.channel_locked)
    }

    /// Verifies the signed ACL and authorizes `action` as authored by `actor_leaf`.
    /// Returns `Err(Nt98Error::PermissionDenied)` for unprivileged kicks, escalations, locks.
    pub fn authorize_commit_from(
        &self,
        channel_id: &str,
        actor_leaf: u32,
        action: &CommitAction,
    ) -> Nt98Result<()> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;
        let signer = group.leaves.get(&group.acl.signer_leaf).ok_or_else(|| {
            Nt98Error::PermissionDenied("ACL signer leaf is not in the Ratchet Tree".into())
        })?;
        rbac::verify_commit_authorization(
            &group.acl,
            &signer.verifying_key_bytes,
            actor_leaf,
            action,
        )
    }

    fn verify_not_locked_out(&self, channel_id: &str, leaf_index: u32) -> Nt98Result<()> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;
        if group.acl.channel_locked {
            let rank = group.acl.role_of(leaf_index).map(ServerRole::rank).unwrap_or(0);
            if rank < ServerRole::ChannelMod.rank() {
                return Err(Nt98Error::PermissionDenied(format!(
                    "Channel `{channel_id}` is locked: leaf {leaf_index} lacks ChannelMod rank"
                )));
            }
        }
        Ok(())
    }

    /// Applies an RBAC-authorized membership/ACL mutation and commits a fresh epoch.
    fn commit_authorized_acl_change(
        &mut self,
        channel_id: &str,
        mutate: impl FnOnce(&mut HashMap<u32, MlsLeafMember>),
        locked: Option<bool>,
    ) -> Nt98Result<u64> {
        let (mut leaves, role_ver, acl_ver, was_locked) = {
            let g = self.groups.get(channel_id).ok_or_else(|| {
                Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized"))
            })?;
            (g.leaves.clone(), g.role_policy.policy_version, g.acl.policy_version, g.acl.channel_locked)
        };
        mutate(&mut leaves);
        let role_policy = self.sign_role_policy(channel_id, role_ver + 1, &leaves);
        let acl = self.sign_acl(channel_id, acl_ver + 1, locked.unwrap_or(was_locked), &leaves);
        let group = self
            .groups
            .get_mut(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("Unknown MLS channel `{channel_id}`")))?;
        group.leaves = leaves;
        group.role_policy = role_policy;
        group.acl = acl;
        self.rotate_epoch_unchecked(channel_id)
    }

    /// MLS `Remove` (kick) of `target_leaf` as authored by `actor_leaf`; returns the new epoch.
    /// The removed leaf's `SecretTree` ratchet is dropped and the epoch rekeyed (PCS).
    pub fn remove_member_as(
        &mut self,
        channel_id: &str,
        actor_leaf: u32,
        target_leaf: u32,
    ) -> Nt98Result<u64> {
        self.authorize_commit_from(channel_id, actor_leaf, &CommitAction::RemoveMember { target_leaf })?;
        if target_leaf == self.local_leaf_index {
            return Err(Nt98Error::PermissionDenied(
                "Local signer leaf cannot be evicted from its own engine".into(),
            ));
        }
        self.commit_authorized_acl_change(channel_id, |l| { l.remove(&target_leaf); }, None)
    }

    /// Re-roles `target_leaf` to `new_role` as authored by `actor_leaf`; returns the new epoch.
    pub fn set_member_role_as(
        &mut self,
        channel_id: &str,
        actor_leaf: u32,
        target_leaf: u32,
        new_role: ChannelRole,
    ) -> Nt98Result<u64> {
        self.authorize_commit_from(
            channel_id,
            actor_leaf,
            &CommitAction::SetRole { target_leaf, new_role: Self::server_role_of(new_role) },
        )?;
        self.commit_authorized_acl_change(
            channel_id,
            |l| { if let Some(m) = l.get_mut(&target_leaf) { m.role = new_role; } },
            None,
        )
    }

    /// Locks / unlocks `channel_id` as authored by `actor_leaf`; returns the new epoch.
    pub fn set_channel_locked_as(
        &mut self,
        channel_id: &str,
        actor_leaf: u32,
        locked: bool,
    ) -> Nt98Result<u64> {
        self.authorize_commit_from(channel_id, actor_leaf, &CommitAction::LockChannel { locked })?;
        self.commit_authorized_acl_change(channel_id, |_| {}, Some(locked))
    }

    /// Generic RFC 9420 §8.5 `MLS-Exporter(Label, Context, Length)` derivation.
    pub fn mls_exporter(
        &self,
        channel_id: &str,
        label: &str,
        context: &[u8],
        out: &mut [u8],
    ) -> Nt98Result<u64> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;

        let mut derived_secret = [0u8; 32];
        Self::derive_secret(&group.schedule.exporter_secret, label, &mut derived_secret)?;
        let context_hash = Sha256::digest(context);
        let res = Self::expand_with_label(&derived_secret, "exported", &context_hash, out);
        derived_secret.zeroize();
        res?;

        Ok(group.epoch)
    }

    /// Exports `(epoch, sframe_base_secret)` via `MLS-Exporter("nt98-sframe-v1", group_context_hash, 32)`.
    pub fn export_sframe_base_secret(&self, channel_id: &str) -> Nt98Result<(u64, [u8; 32])> {
        let group = self
            .groups
            .get(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;
        let ctx = group.group_context_hash;
        let mut out = [0u8; 32];
        let epoch = self.mls_exporter(channel_id, MLS_EXPORTER_SFRAME_V1, &ctx, &mut out)?;
        Ok((epoch, out))
    }

    /// Exports `(epoch, keystroke_aead_key)` via `MLS-Exporter("nt98-keystroke-dg-v1", epoch_be_bytes, 32)`.
    pub fn export_keystroke_datagram_key(&self, channel_id: &str) -> Nt98Result<(u64, [u8; 32])> {
        let epoch = self.current_epoch(channel_id)?;
        let mut out = [0u8; 32];
        self.mls_exporter(
            channel_id,
            MLS_EXPORTER_KEYSTROKE_DG_V1,
            &epoch.to_be_bytes(),
            &mut out,
        )?;
        Ok((epoch, out))
    }

    /// Exports `(epoch, p2p_swarm_secret)` via `MLS-Exporter("nt98-p2p-swarm-v1", transfer_id_bytes, 32)`.
    pub fn export_p2p_swarm_secret(
        &self,
        channel_id: &str,
        transfer_id: &str,
    ) -> Nt98Result<(u64, [u8; 32])> {
        let mut out = [0u8; 32];
        let epoch = self.mls_exporter(
            channel_id,
            MLS_EXPORTER_P2P_SWARM_V1,
            transfer_id.as_bytes(),
            &mut out,
        )?;
        Ok((epoch, out))
    }

    /// Exports `(epoch, blind_routing_tag)` via `MLS-Exporter("nt98-blind-route-v1", epoch_be_bytes, 16)`.
    pub fn export_blind_routing_tag(&self, channel_id: &str) -> Nt98Result<(u64, [u8; 16])> {
        let epoch = self.current_epoch(channel_id)?;
        let mut out = [0u8; 16];
        self.mls_exporter(
            channel_id,
            MLS_EXPORTER_BLIND_ROUTING_V1,
            &epoch.to_be_bytes(),
            &mut out,
        )?;
        Ok((epoch, out))
    }

    /// Encrypts and Ed25519-signs an outbound committed text message inside an MLS
    /// `PrivateMessage` frame, advancing the local leaf's `SecretTree` ratchet generation.
    pub fn encrypt_application_message(
        &mut self,
        channel_id: &str,
        plaintext: &str,
        created_at_ms: u64,
    ) -> Nt98Result<MlsApplicationFrame> {
        if plaintext.trim().is_empty() {
            return Err(Nt98Error::Crypto(
                "Refusing to commit an empty MLS application message".into(),
            ));
        }
        self.ensure_channel_group(channel_id)?;
        let local_leaf = self.channel_local_leaf(channel_id);
        self.verify_leaf_permission(
            channel_id,
            local_leaf,
            PermissionFlags::SEND_MESSAGE,
        )?;
        self.verify_not_locked_out(channel_id, local_leaf)?;

        let local_handle = self.local_handle.clone();
        let signing_key = self.signing_key.clone();

        let group = self
            .groups
            .get_mut(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized")))?;

        let ratchet = group.sender_ratchets.get_mut(&local_leaf).ok_or_else(|| {
            Nt98Error::Crypto(format!("Missing SecretTree ratchet for leaf {local_leaf}"))
        })?;
        let generation = ratchet.generation;
        let (mut msg_key, msg_nonce, next_chain) =
            Self::step_sender_ratchet(&ratchet.chain_secret, generation)?;
        ratchet.chain_secret.zeroize();
        ratchet.chain_secret = next_chain;
        ratchet.generation = generation.saturating_add(1);

        let aad = Self::build_app_frame_aad(
            channel_id,
            group.epoch,
            local_leaf,
            generation,
            &group.group_context_hash,
        );

        let cipher = ChaCha20Poly1305::new_from_slice(&msg_key)
            .map_err(|e| Nt98Error::Crypto(format!("AEAD key init failed: {e}")))?;
        msg_key.zeroize();

        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&msg_nonce),
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| Nt98Error::Crypto("MLS PrivateMessage AEAD encryption failed".into()))?;

        let mut sig_input = Vec::with_capacity(aad.len() + ciphertext.len());
        sig_input.extend_from_slice(&aad);
        sig_input.extend_from_slice(&ciphertext);
        let signature = signing_key.sign(&sig_input);

        let mut id_hasher = blake3::Hasher::new();
        id_hasher.update(&aad);
        id_hasher.update(&ciphertext);
        id_hasher.update(&created_at_ms.to_be_bytes());
        let id_bytes = id_hasher.finalize();
        let message_id = encode_hex(&id_bytes.as_bytes()[..16]);

        Ok(MlsApplicationFrame {
            message_id,
            channel_id: channel_id.to_string(),
            mls_epoch: group.epoch,
            sender_leaf: local_leaf,
            sender_handle: local_handle,
            generation,
            aad_hex: encode_hex(&aad),
            ciphertext_hex: encode_hex(&ciphertext),
            signature_hex: encode_hex(&signature.to_bytes()),
            created_at_ms,
        })
    }

    /// Decrypts and verifies an [`MlsApplicationFrame`] against an explicit peer engine
    /// sharing the same epoch `encryption_secret` and `group_context_hash`.
    pub fn decrypt_application_frame_with_epoch_secret(
        encryption_secret: &[u8; 32],
        group_context_hash: &[u8; 32],
        sender_verifying_key: &VerifyingKey,
        expected_epoch: u64,
        frame: &MlsApplicationFrame,
    ) -> Nt98Result<String> {
        if frame.mls_epoch != expected_epoch {
            return Err(Nt98Error::MlsEpochMismatch {
                expected: expected_epoch,
                received: frame.mls_epoch,
            });
        }

        let aad = decode_hex(&frame.aad_hex)?;
        let expected_aad = Self::build_app_frame_aad(
            &frame.channel_id,
            frame.mls_epoch,
            frame.sender_leaf,
            frame.generation,
            group_context_hash,
        );
        if aad != expected_aad {
            return Err(Nt98Error::Crypto(
                "MLS application frame AAD binding mismatch".into(),
            ));
        }

        let ciphertext = decode_hex(&frame.ciphertext_hex)?;
        let sig_vec = decode_hex(&frame.signature_hex)?;
        let sig_arr: [u8; 64] = sig_vec
            .try_into()
            .map_err(|_| Nt98Error::Crypto("Malformed 64-byte Ed25519 signature".into()))?;
        let signature = Signature::from_bytes(&sig_arr);

        let mut sig_input = Vec::with_capacity(aad.len() + ciphertext.len());
        sig_input.extend_from_slice(&aad);
        sig_input.extend_from_slice(&ciphertext);
        sender_verifying_key
            .verify(&sig_input, &signature)
            .map_err(|_| Nt98Error::Crypto("MLS sender Ed25519 signature verification failed".into()))?;

        if frame.generation > MAX_SKIPPED_GENERATIONS {
            return Err(Nt98Error::Crypto(format!(
                "MLS application generation {} exceeds MAX_SKIPPED_GENERATIONS ({MAX_SKIPPED_GENERATIONS})",
                frame.generation
            )));
        }

        let mut ratchet = Self::derive_leaf_secret_ratchet(encryption_secret, frame.sender_leaf)?;
        let mut target_key = [0u8; 32];
        let mut target_nonce = [0u8; 12];
        for gen_step in 0..=frame.generation {
            let (k, n, next_chain) = Self::step_sender_ratchet(&ratchet.chain_secret, gen_step)?;
            ratchet.chain_secret.zeroize();
            ratchet.chain_secret = next_chain;
            if gen_step == frame.generation {
                target_key = k;
                target_nonce = n;
            } else {
                let mut discarded = k;
                discarded.zeroize();
            }
        }

        let cipher = ChaCha20Poly1305::new_from_slice(&target_key)
            .map_err(|e| Nt98Error::Crypto(format!("AEAD key init failed: {e}")))?;
        target_key.zeroize();

        let plaintext_bytes = cipher
            .decrypt(
                Nonce::from_slice(&target_nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| Nt98Error::Crypto("MLS PrivateMessage AEAD authentication failed".into()))?;

        String::from_utf8(plaintext_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Decrypted MLS payload is invalid UTF-8: {e}")))
    }

    /// Creates an Ed25519-authenticated [`ViewportRenderReceipt`] (`✓ HH:MM:SS`) ONLY when
    /// all three NT98 read-receipt predicates hold:
    /// 1. `plaintext_ready == true` (MLS ciphertext authenticated & decrypted),
    /// 2. `!webview_suspended` (window is active/visible, not minimized to gaming tray),
    /// 3. `intersection_ratio_bp >= MIN_VIEWPORT_INTERSECTION_BP` (`>= 0.85` visible in console).
    pub fn sign_viewport_render_receipt(
        &self,
        channel_id: &str,
        message_id: &str,
        rendered_at_ms: u64,
        plaintext_ready: bool,
        webview_suspended: bool,
        intersection_ratio_bp: u16,
    ) -> Nt98Result<ViewportRenderReceipt> {
        if !plaintext_ready {
            return Err(Nt98Error::Crypto(
                "Cannot emit ViewportRenderReceipt before MLS plaintext authentication".into(),
            ));
        }
        if webview_suspended {
            return Err(Nt98Error::PermissionDenied(
                "Cannot emit ViewportRenderReceipt while WebView is tray-suspended".into(),
            ));
        }
        if intersection_ratio_bp < MIN_VIEWPORT_INTERSECTION_BP {
            return Err(Nt98Error::PermissionDenied(format!(
                "Viewport intersection {intersection_ratio_bp} bp < required {MIN_VIEWPORT_INTERSECTION_BP} bp (0.85)"
            )));
        }

        let epoch = self.current_epoch(channel_id)?;
        let reader_leaf = self.channel_local_leaf(channel_id);
        let display_badge = format_single_checkmark_timestamp(rendered_at_ms);

        let transcript = Self::encode_receipt_transcript(
            channel_id,
            message_id,
            epoch,
            reader_leaf,
            &self.local_handle,
            rendered_at_ms,
        );
        let sig = self.signing_key.sign(&transcript);

        Ok(ViewportRenderReceipt {
            message_id: message_id.to_string(),
            channel_id: channel_id.to_string(),
            mls_epoch: epoch,
            reader_leaf_index: reader_leaf,
            reader_handle: self.local_handle.clone(),
            rendered_at_ms,
            display_badge,
            signature_hex: encode_hex(&sig.to_bytes()),
        })
    }

    /// Verifies a peer's [`ViewportRenderReceipt`] Ed25519 signature and strict single-`✓` format.
    pub fn verify_viewport_render_receipt(
        receipt: &ViewportRenderReceipt,
        reader_verifying_key_bytes: &[u8; 32],
    ) -> Nt98Result<()> {
        if !receipt.display_badge.starts_with("✓ ") || receipt.display_badge.starts_with("✓✓") {
            return Err(Nt98Error::Crypto(
                "Invalid receipt badge: NT98 enforces single `✓ HH:MM:SS` and forbids `✓✓`".into(),
            ));
        }

        let vk = VerifyingKey::from_bytes(reader_verifying_key_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid reader Ed25519 key: {e}")))?;
        let sig_vec = decode_hex(&receipt.signature_hex)?;
        let sig_arr: [u8; 64] = sig_vec
            .try_into()
            .map_err(|_| Nt98Error::Crypto("Invalid 64-byte receipt signature length".into()))?;
        let sig = Signature::from_bytes(&sig_arr);

        let transcript = Self::encode_receipt_transcript(
            &receipt.channel_id,
            &receipt.message_id,
            receipt.mls_epoch,
            receipt.reader_leaf_index,
            &receipt.reader_handle,
            receipt.rendered_at_ms,
        );
        vk.verify(&transcript, &sig)
            .map_err(|_| Nt98Error::Crypto("ViewportRenderReceipt Ed25519 signature invalid".into()))
    }

    // -------------------------------------------------------------------------
    // Internal RFC 9420 §8 Key Schedule & Transcript Helpers
    // -------------------------------------------------------------------------

    fn derive_epoch_schedule(
        prev_init_secret: &[u8; 32],
        commit_secret: &[u8; 32],
        group_context_hash: &[u8; 32],
    ) -> Nt98Result<EpochKeySchedule> {
        let (joiner_prk, _) = Hkdf::<Sha256>::extract(Some(prev_init_secret), commit_secret);
        let mut joiner_secret = [0u8; 32];
        joiner_secret.copy_from_slice(joiner_prk.as_slice());

        let mut epoch_secret = [0u8; 32];
        let epoch_res =
            Self::expand_with_label(&joiner_secret, "epoch", group_context_hash, &mut epoch_secret);
        joiner_secret.zeroize();
        epoch_res?;

        let mut sender_data_secret = [0u8; 32];
        let mut encryption_secret = [0u8; 32];
        let mut exporter_secret = [0u8; 32];
        let mut confirmation_key = [0u8; 32];
        let mut init_secret = [0u8; 32];

        let derive_all = (|| -> Nt98Result<()> {
            Self::derive_secret(&epoch_secret, "sender data", &mut sender_data_secret)?;
            Self::derive_secret(&epoch_secret, "encryption", &mut encryption_secret)?;
            Self::derive_secret(&epoch_secret, "exporter", &mut exporter_secret)?;
            Self::derive_secret(&epoch_secret, "confirm", &mut confirmation_key)?;
            Self::derive_secret(&epoch_secret, "init", &mut init_secret)?;
            Ok(())
        })();
        epoch_secret.zeroize();
        derive_all?;

        Ok(EpochKeySchedule {
            sender_data_secret,
            encryption_secret,
            exporter_secret,
            confirmation_key,
            init_secret,
        })
    }

    fn derive_leaf_secret_ratchet(
        encryption_secret: &[u8; 32],
        leaf_index: u32,
    ) -> Nt98Result<SenderSecretRatchet> {
        let mut chain_secret = [0u8; 32];
        Self::expand_with_label(
            encryption_secret,
            "tree",
            &leaf_index.to_be_bytes(),
            &mut chain_secret,
        )?;
        Ok(SenderSecretRatchet {
            chain_secret,
            generation: 0,
        })
    }

    fn step_sender_ratchet(
        chain_secret: &[u8; 32],
        generation: u32,
    ) -> Nt98Result<([u8; 32], [u8; 12], [u8; 32])> {
        let gen_bytes = generation.to_be_bytes();
        let mut key = [0u8; 32];
        let mut nonce = [0u8; 12];
        let mut next_chain = [0u8; 32];
        Self::expand_with_label(chain_secret, "key", &gen_bytes, &mut key)?;
        Self::expand_with_label(chain_secret, "nonce", &gen_bytes, &mut nonce)?;
        Self::expand_with_label(chain_secret, "secret", &gen_bytes, &mut next_chain)?;
        Ok((key, nonce, next_chain))
    }

    #[inline]
    fn derive_secret(secret: &[u8; 32], label: &str, out: &mut [u8; 32]) -> Nt98Result<()> {
        Self::expand_with_label(secret, label, &[], out)
    }

    /// RFC 9420 §8 `ExpandWithLabel(Secret, Label, Context, Length)` using `MLS 1.0 ` prefix.
    fn expand_with_label(
        secret: &[u8; 32],
        label: &str,
        context: &[u8],
        out: &mut [u8],
    ) -> Nt98Result<()> {
        let full_label = format!("MLS 1.0 {label}");
        let out_len_u16 = u16::try_from(out.len())
            .map_err(|_| Nt98Error::Crypto("KDF output length exceeds u16::MAX".into()))?;
        let label_len_u8 = u8::try_from(full_label.len())
            .map_err(|_| Nt98Error::Crypto("KDF label length exceeds u8::MAX".into()))?;
        let ctx_len_u16 = u16::try_from(context.len())
            .map_err(|_| Nt98Error::Crypto("KDF context length exceeds u16::MAX".into()))?;

        let mut kdf_label = Vec::with_capacity(2 + 1 + full_label.len() + 2 + context.len());
        kdf_label.extend_from_slice(&out_len_u16.to_be_bytes());
        kdf_label.push(label_len_u8);
        kdf_label.extend_from_slice(full_label.as_bytes());
        kdf_label.extend_from_slice(&ctx_len_u16.to_be_bytes());
        kdf_label.extend_from_slice(context);

        let hk = Hkdf::<Sha256>::from_prk(secret)
            .map_err(|e| Nt98Error::Crypto(format!("HKDF PRK error: {e}")))?;
        hk.expand(&kdf_label, out)
            .map_err(|e| Nt98Error::Crypto(format!("HKDF expand error: {e}")))
    }

    fn compute_tree_hash(leaves: &HashMap<u32, MlsLeafMember>) -> [u8; 32] {
        let mut sorted_indices: Vec<u32> = leaves.keys().copied().collect();
        sorted_indices.sort_unstable();

        let mut hasher = blake3::Hasher::new();
        hasher.update(b"NT98-MLS-RATCHET-TREE-V1");
        for idx in sorted_indices {
            if let Some(leaf) = leaves.get(&idx) {
                hasher.update(&leaf.leaf_index.to_be_bytes());
                hasher.update(&[leaf.role as u8]);
                hasher.update(&(leaf.handle.len() as u16).to_be_bytes());
                hasher.update(leaf.handle.as_bytes());
                hasher.update(&leaf.verifying_key_bytes);
            }
        }
        *hasher.finalize().as_bytes()
    }

    fn compute_group_context_hash(
        suite: MlsCipherSuite,
        channel_id: &str,
        epoch: u64,
        tree_hash: &[u8; 32],
        transcript_hash: &[u8; 32],
        role_policy: &SignedRolePolicyExtension,
        acl_signature: &[u8],
    ) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(b"NT98-MLS-GROUP-CONTEXT-V1");
        hasher.update((suite as u16).to_be_bytes());
        hasher.update((channel_id.len() as u16).to_be_bytes());
        hasher.update(channel_id.as_bytes());
        hasher.update(epoch.to_be_bytes());
        hasher.update(tree_hash);
        hasher.update(transcript_hash);
        hasher.update(role_policy.policy_version.to_be_bytes());
        hasher.update(role_policy.signature_bytes);
        hasher.update(rbac::NT98_ACL_TREE_EXTENSION_TYPE.to_be_bytes());
        hasher.update(acl_signature);
        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        out
    }

    fn sign_role_policy(
        &self,
        channel_id: &str,
        policy_version: u64,
        leaves: &HashMap<u32, MlsLeafMember>,
    ) -> SignedRolePolicyExtension {
        let mut role_map: Vec<(u32, ChannelRole)> = leaves
            .values()
            .map(|m| (m.leaf_index, m.role))
            .collect();
        role_map.sort_by_key(|(idx, _)| *idx);

        let transcript = Self::encode_role_policy_transcript(channel_id, policy_version, &role_map);
        let sig = self.signing_key.sign(&transcript);

        SignedRolePolicyExtension {
            policy_version,
            signer_leaf: self.channel_local_leaf(channel_id),
            role_map,
            signature_bytes: sig.to_bytes(),
        }
    }

    fn encode_role_policy_transcript(
        channel_id: &str,
        policy_version: u64,
        role_map: &[(u32, ChannelRole)],
    ) -> Vec<u8> {
        let mut buf = Vec::with_capacity(64 + role_map.len() * 5);
        buf.extend_from_slice(b"NT98-GROUP-ROLE-ACL-V1::");
        buf.extend_from_slice(channel_id.as_bytes());
        buf.extend_from_slice(&policy_version.to_be_bytes());
        for &(leaf_idx, role) in role_map {
            buf.extend_from_slice(&leaf_idx.to_be_bytes());
            buf.push(role as u8);
        }
        buf
    }

    fn build_app_frame_aad(
        channel_id: &str,
        epoch: u64,
        sender_leaf: u32,
        generation: u32,
        group_context_hash: &[u8; 32],
    ) -> Vec<u8> {
        let mut aad = Vec::with_capacity(32 + channel_id.len() + 32);
        aad.extend_from_slice(b"NT98-MLS-APP-V1");
        aad.extend_from_slice(&(channel_id.len() as u16).to_be_bytes());
        aad.extend_from_slice(channel_id.as_bytes());
        aad.extend_from_slice(&epoch.to_be_bytes());
        aad.extend_from_slice(&sender_leaf.to_be_bytes());
        aad.extend_from_slice(&generation.to_be_bytes());
        aad.extend_from_slice(group_context_hash);
        aad
    }

    fn encode_receipt_transcript(
        channel_id: &str,
        message_id: &str,
        mls_epoch: u64,
        reader_leaf: u32,
        reader_handle: &str,
        rendered_at_ms: u64,
    ) -> Vec<u8> {
        let mut buf = Vec::with_capacity(96);
        buf.extend_from_slice(b"NT98-VIEWPORT-RECEIPT-V1");
        buf.extend_from_slice(&(channel_id.len() as u16).to_be_bytes());
        buf.extend_from_slice(channel_id.as_bytes());
        buf.extend_from_slice(&(message_id.len() as u16).to_be_bytes());
        buf.extend_from_slice(message_id.as_bytes());
        buf.extend_from_slice(&mls_epoch.to_be_bytes());
        buf.extend_from_slice(&reader_leaf.to_be_bytes());
        buf.extend_from_slice(&(reader_handle.len() as u16).to_be_bytes());
        buf.extend_from_slice(reader_handle.as_bytes());
        buf.extend_from_slice(&rendered_at_ms.to_be_bytes());
        buf
    }

    // -------------------------------------------------------------------------
    // RFC 9180 Base-Mode HPKE (DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + AES-128-GCM)
    // & RFC 9420 Left-Balanced RatchetTree / UpdatePath / Remove Forward Exclusion
    // -------------------------------------------------------------------------

    const KEM_SUITE_X25519: &'static [u8] = b"KEM\x00\x20";
    const HPKE_SUITE_X25519_AES128GCM: &'static [u8] = b"HPKE\x00\x20\x00\x01\x00\x01";

    fn hmac_sha256(key: &[u8], msg: &[u8]) -> Nt98Result<[u8; 32]> {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key)
            .map_err(|e| Nt98Error::Crypto(format!("HMAC-SHA256 key init error: {e}")))?;
        mac.update(msg);
        let bytes = mac.finalize().into_bytes();
        let mut out = [0u8; 32];
        out.copy_from_slice(&bytes);
        Ok(out)
    }

    fn hpke_labeled_extract(
        salt: &[u8],
        suite_id: &[u8],
        label: &str,
        ikm: &[u8],
    ) -> Nt98Result<[u8; 32]> {
        let mut labeled_ikm =
            Vec::with_capacity(7 + suite_id.len() + label.len() + ikm.len());
        labeled_ikm.extend_from_slice(b"HPKE-v1");
        labeled_ikm.extend_from_slice(suite_id);
        labeled_ikm.extend_from_slice(label.as_bytes());
        labeled_ikm.extend_from_slice(ikm);
        let actual_salt = if salt.is_empty() { &[0u8; 32][..] } else { salt };
        let res = Self::hmac_sha256(actual_salt, &labeled_ikm);
        labeled_ikm.zeroize();
        res
    }

    fn hpke_labeled_expand(
        prk: &[u8; 32],
        suite_id: &[u8],
        label: &str,
        info: &[u8],
        out: &mut [u8],
    ) -> Nt98Result<()> {
        let len_u16 = u16::try_from(out.len())
            .map_err(|_| Nt98Error::Crypto("HPKE LabeledExpand length exceeds u16::MAX".into()))?;
        let mut labeled_info =
            Vec::with_capacity(2 + 7 + suite_id.len() + label.len() + info.len());
        labeled_info.extend_from_slice(&len_u16.to_be_bytes());
        labeled_info.extend_from_slice(b"HPKE-v1");
        labeled_info.extend_from_slice(suite_id);
        labeled_info.extend_from_slice(label.as_bytes());
        labeled_info.extend_from_slice(info);

        let hk = Hkdf::<Sha256>::from_prk(prk)
            .map_err(|e| Nt98Error::Crypto(format!("HPKE HKDF PRK error: {e}")))?;
        hk.expand(&labeled_info, out)
            .map_err(|e| Nt98Error::Crypto(format!("HPKE HKDF expand error: {e}")))
    }

    /// RFC 9180 §7.1.3 `DeriveKeyPair(ikm)` for `DHKEM(X25519, HKDF-SHA256)`.
    pub fn hpke_derive_keypair(ikm: &[u8]) -> Nt98Result<([u8; 32], [u8; 32])> {
        if ikm.len() < 32 {
            return Err(Nt98Error::Crypto(
                "DHKEM(X25519) DeriveKeyPair requires >= 32 bytes of IKM".into(),
            ));
        }
        let mut dkp_prk =
            Self::hpke_labeled_extract(&[], Self::KEM_SUITE_X25519, "dkp_prk", ikm)?;
        let mut sk_bytes = [0u8; 32];
        let exp_res =
            Self::hpke_labeled_expand(&dkp_prk, Self::KEM_SUITE_X25519, "sk", &[], &mut sk_bytes);
        dkp_prk.zeroize();
        exp_res?;

        let secret = X25519StaticSecret::from(sk_bytes);
        let pub_bytes = X25519PublicKey::from(&secret).to_bytes();
        if pub_bytes.iter().all(|&b| b == 0) {
            sk_bytes.zeroize();
            return Err(Nt98Error::Crypto(
                "Rejected low-order X25519 HPKE public key".into(),
            ));
        }
        Ok((sk_bytes, pub_bytes))
    }

    #[inline]
    pub fn x25519_public_from_private(priv_bytes: &[u8; 32]) -> [u8; 32] {
        let secret = X25519StaticSecret::from(*priv_bytes);
        X25519PublicKey::from(&secret).to_bytes()
    }

    fn hpke_key_schedule_base(
        shared_secret: &[u8; 32],
        info: &[u8],
    ) -> Nt98Result<([u8; 16], [u8; 12])> {
        let psk_id_hash = Self::hpke_labeled_extract(
            &[],
            Self::HPKE_SUITE_X25519_AES128GCM,
            "psk_id_hash",
            &[],
        )?;
        let info_hash = Self::hpke_labeled_extract(
            &[],
            Self::HPKE_SUITE_X25519_AES128GCM,
            "info_hash",
            info,
        )?;
        let mut ks_context = [0u8; 65];
        ks_context[0] = 0x00;
        ks_context[1..33].copy_from_slice(&psk_id_hash);
        ks_context[33..65].copy_from_slice(&info_hash);

        let mut secret = Self::hpke_labeled_extract(
            shared_secret,
            Self::HPKE_SUITE_X25519_AES128GCM,
            "secret",
            &[],
        )?;
        let mut key = [0u8; 16];
        let mut base_nonce = [0u8; 12];
        let res = (|| -> Nt98Result<()> {
            Self::hpke_labeled_expand(
                &secret,
                Self::HPKE_SUITE_X25519_AES128GCM,
                "key",
                &ks_context,
                &mut key,
            )?;
            Self::hpke_labeled_expand(
                &secret,
                Self::HPKE_SUITE_X25519_AES128GCM,
                "base_nonce",
                &ks_context,
                &mut base_nonce,
            )?;
            Ok(())
        })();
        secret.zeroize();
        res?;
        Ok((key, base_nonce))
    }

    /// RFC 9180 Base-mode single-shot `SealBase(pkR, info, aad, pt)` (`0x0020/0x0001/0x0001`).
    pub fn hpke_seal_base(
        recipient_pub: &[u8; 32],
        info: &[u8],
        aad: &[u8],
        plaintext: &[u8],
    ) -> Nt98Result<([u8; 32], Vec<u8>)> {
        if recipient_pub.iter().all(|&b| b == 0) {
            return Err(Nt98Error::Crypto(
                "Invalid all-zero X25519 HPKE recipient public key".into(),
            ));
        }
        let mut eph_ikm = [0u8; 32];
        OsRng.fill_bytes(&mut eph_ikm);
        let (mut sk_e_bytes, enc) = Self::hpke_derive_keypair(&eph_ikm)?;
        eph_ikm.zeroize();

        let sk_e = X25519StaticSecret::from(sk_e_bytes);
        sk_e_bytes.zeroize();
        let pk_r = X25519PublicKey::from(*recipient_pub);
        let mut dh = sk_e.diffie_hellman(&pk_r).to_bytes();
        if dh.iter().all(|&b| b == 0) {
            dh.zeroize();
            return Err(Nt98Error::Crypto(
                "Rejected non-contributory low-order X25519 HPKE public key".into(),
            ));
        }

        let mut kem_context = [0u8; 64];
        kem_context[..32].copy_from_slice(&enc);
        kem_context[32..].copy_from_slice(recipient_pub);
        let mut eae_prk =
            Self::hpke_labeled_extract(&[], Self::KEM_SUITE_X25519, "eae_prk", &dh)?;
        dh.zeroize();
        let mut shared_secret = [0u8; 32];
        let ss_res = Self::hpke_labeled_expand(
            &eae_prk,
            Self::KEM_SUITE_X25519,
            "shared_secret",
            &kem_context,
            &mut shared_secret,
        );
        eae_prk.zeroize();
        ss_res?;

        let (mut key, mut base_nonce) = Self::hpke_key_schedule_base(&shared_secret, info)?;
        shared_secret.zeroize();
        let cipher = <Aes128Gcm as KeyInit>::new_from_slice(&key)
            .map_err(|e| Nt98Error::Crypto(format!("HPKE AES-128-GCM key error: {e}")))?;
        key.zeroize();
        let ct_res = cipher
            .encrypt(
                aes_gcm::Nonce::from_slice(&base_nonce),
                Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| Nt98Error::Crypto("HPKE AES-128-GCM encryption failed".into()));
        base_nonce.zeroize();
        Ok((enc, ct_res?))
    }

    /// RFC 9180 Base-mode single-shot `OpenBase(enc, skR, info, aad, ct)` (`0x0020/0x0001/0x0001`).
    pub fn hpke_open_base(
        enc: &[u8; 32],
        recipient_priv: &[u8; 32],
        info: &[u8],
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Nt98Result<Vec<u8>> {
        if enc.iter().all(|&b| b == 0) {
            return Err(Nt98Error::Crypto(
                "Invalid all-zero X25519 HPKE encapsulated key".into(),
            ));
        }
        let sk_r = X25519StaticSecret::from(*recipient_priv);
        let pk_r_bytes = X25519PublicKey::from(&sk_r).to_bytes();
        let pk_e = X25519PublicKey::from(*enc);
        let mut dh = sk_r.diffie_hellman(&pk_e).to_bytes();
        if dh.iter().all(|&b| b == 0) {
            dh.zeroize();
            return Err(Nt98Error::Crypto(
                "Rejected non-contributory low-order X25519 HPKE encapsulated key".into(),
            ));
        }

        let mut kem_context = [0u8; 64];
        kem_context[..32].copy_from_slice(enc);
        kem_context[32..].copy_from_slice(&pk_r_bytes);
        let mut eae_prk =
            Self::hpke_labeled_extract(&[], Self::KEM_SUITE_X25519, "eae_prk", &dh)?;
        dh.zeroize();
        let mut shared_secret = [0u8; 32];
        let ss_res = Self::hpke_labeled_expand(
            &eae_prk,
            Self::KEM_SUITE_X25519,
            "shared_secret",
            &kem_context,
            &mut shared_secret,
        );
        eae_prk.zeroize();
        ss_res?;

        let (mut key, mut base_nonce) = Self::hpke_key_schedule_base(&shared_secret, info)?;
        shared_secret.zeroize();
        let cipher = <Aes128Gcm as KeyInit>::new_from_slice(&key)
            .map_err(|e| Nt98Error::Crypto(format!("HPKE AES-128-GCM key error: {e}")))?;
        key.zeroize();
        let pt_res = cipher
            .decrypt(
                aes_gcm::Nonce::from_slice(&base_nonce),
                Payload {
                    msg: ciphertext,
                    aad,
                },
            )
            .map_err(|_| Nt98Error::Crypto("HPKE AES-128-GCM authentication failed".into()));
        base_nonce.zeroize();
        pt_res
    }

    // --- RFC 9420 Appendix C Left-Balanced Binary Tree Indexing ---

    #[inline]
    pub const fn tree_node_width(leaf_count: u32) -> u32 {
        if leaf_count == 0 {
            0
        } else {
            2 * (leaf_count - 1) + 1
        }
    }

    #[inline]
    pub const fn tree_level(node_index: u32) -> u32 {
        node_index.trailing_ones()
    }

    #[inline]
    pub const fn tree_root(leaf_count: u32) -> u32 {
        let w = Self::tree_node_width(leaf_count);
        if w <= 1 {
            0
        } else {
            let log2_w = u32::BITS - 1 - w.leading_zeros();
            (1u32 << log2_w) - 1
        }
    }

    #[inline]
    pub fn tree_left(node_index: u32) -> Nt98Result<u32> {
        let k = Self::tree_level(node_index);
        if k == 0 {
            return Err(Nt98Error::Crypto("Leaf node has no left child".into()));
        }
        Ok(node_index ^ (1u32 << (k - 1)))
    }

    #[inline]
    pub fn tree_right(node_index: u32, leaf_count: u32) -> Nt98Result<u32> {
        let k = Self::tree_level(node_index);
        if k == 0 {
            return Err(Nt98Error::Crypto("Leaf node has no right child".into()));
        }
        let mut r = node_index ^ (3u32 << (k - 1));
        let w = Self::tree_node_width(leaf_count);
        while r >= w {
            r = Self::tree_left(r)?;
        }
        Ok(r)
    }

    #[inline]
    fn tree_parent_step(node_index: u32) -> u32 {
        let k = Self::tree_level(node_index);
        let b = (node_index >> (k + 1)) & 1;
        (node_index | (1u32 << k)) ^ (b << (k + 1))
    }

    #[inline]
    pub fn tree_parent(node_index: u32, leaf_count: u32) -> Nt98Result<u32> {
        let root = Self::tree_root(leaf_count);
        if node_index == root {
            return Err(Nt98Error::Crypto("Root node has no parent".into()));
        }
        let w = Self::tree_node_width(leaf_count);
        let mut p = Self::tree_parent_step(node_index);
        while p >= w {
            p = Self::tree_parent_step(p);
        }
        Ok(p)
    }

    #[inline]
    pub fn tree_sibling(node_index: u32, leaf_count: u32) -> Nt98Result<u32> {
        let p = Self::tree_parent(node_index, leaf_count)?;
        if node_index < p {
            Self::tree_right(p, leaf_count)
        } else {
            Self::tree_left(p)
        }
    }

    pub fn tree_direct_path(leaf_index: u32, leaf_count: u32) -> Nt98Result<Vec<u32>> {
        if leaf_count <= 1 {
            return Ok(Vec::new());
        }
        let root = Self::tree_root(leaf_count);
        let mut cur = 2 * leaf_index;
        let mut out = Vec::new();
        while cur != root {
            cur = Self::tree_parent(cur, leaf_count)?;
            out.push(cur);
        }
        Ok(out)
    }

    pub fn tree_copath(leaf_index: u32, leaf_count: u32) -> Nt98Result<Vec<u32>> {
        if leaf_count <= 1 {
            return Ok(Vec::new());
        }
        let root = Self::tree_root(leaf_count);
        let mut cur = 2 * leaf_index;
        let mut out = Vec::new();
        while cur != root {
            out.push(Self::tree_sibling(cur, leaf_count)?);
            cur = Self::tree_parent(cur, leaf_count)?;
        }
        Ok(out)
    }

    /// RFC 9420 §4.1.1 Tree Resolution over [`TreeKemRatchetNodeV1`].
    pub fn resolve_tree_node(
        nodes: &[TreeKemRatchetNodeV1],
        leaf_count: u32,
        node_index: u32,
    ) -> Nt98Result<Vec<u32>> {
        let slot = nodes
            .get(node_index as usize)
            .unwrap_or(&TreeKemRatchetNodeV1::Blank);
        if (node_index & 1) == 0 {
            return Ok(match slot {
                TreeKemRatchetNodeV1::Leaf { .. } => vec![node_index],
                _ => Vec::new(),
            });
        }
        match slot {
            TreeKemRatchetNodeV1::Parent {
                unmerged_leaves, ..
            } => {
                let mut out = Vec::with_capacity(1 + unmerged_leaves.len());
                out.push(node_index);
                for &unmerged in unmerged_leaves {
                    let l_idx = 2 * unmerged;
                    if matches!(
                        nodes.get(l_idx as usize),
                        Some(TreeKemRatchetNodeV1::Leaf { .. })
                    ) {
                        out.push(l_idx);
                    }
                }
                Ok(out)
            }
            _ => {
                let mut left_res =
                    Self::resolve_tree_node(nodes, leaf_count, Self::tree_left(node_index)?)?;
                let right_res = Self::resolve_tree_node(
                    nodes,
                    leaf_count,
                    Self::tree_right(node_index, leaf_count)?,
                )?;
                left_res.extend(right_res);
                Ok(left_res)
            }
        }
    }

    /// RFC 9420 §12.1.3 `Remove` blanking: blanks leaf `2 * removed_leaf`, all direct-path
    /// ancestors of `removed_leaf`, and scrubs `removed_leaf` from all `unmerged_leaves`.
    fn blank_leaf_and_direct_path(
        nodes: &mut [TreeKemRatchetNodeV1],
        leaf_count: u32,
        removed_leaf: u32,
    ) -> Nt98Result<()> {
        let leaf_slot = (2 * removed_leaf) as usize;
        if leaf_slot < nodes.len() {
            nodes[leaf_slot] = TreeKemRatchetNodeV1::Blank;
        }
        for anc in Self::tree_direct_path(removed_leaf, leaf_count)? {
            if (anc as usize) < nodes.len() {
                nodes[anc as usize] = TreeKemRatchetNodeV1::Blank;
            }
        }
        for node in nodes.iter_mut() {
            if let TreeKemRatchetNodeV1::Parent {
                unmerged_leaves, ..
            } = node
            {
                unmerged_leaves.retain(|&l| l != removed_leaf);
            }
        }
        Ok(())
    }

    fn decode_hex_32(hex_str: &str) -> Nt98Result<[u8; 32]> {
        let vec = decode_hex(hex_str)?;
        vec.try_into()
            .map_err(|_| Nt98Error::Crypto("Expected 32-byte hex value".into()))
    }

    fn decode_hex_64(hex_str: &str) -> Nt98Result<[u8; 64]> {
        let vec = decode_hex(hex_str)?;
        vec.try_into()
            .map_err(|_| Nt98Error::Crypto("Expected 64-byte hex signature".into()))
    }

    #[inline]
    fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
        let mut diff = 0u8;
        for i in 0..32 {
            diff |= a[i] ^ b[i];
        }
        diff == 0
    }

    fn encode_kp_transcript(
        handle: &str,
        verifying_key_hex: &str,
        init_hpke_pub_hex: &str,
        leaf_hpke_pub_hex: &str,
        issued_at_ms: u64,
    ) -> Vec<u8> {
        format!(
            "nt98-treekem-kp-v1|{}|{}|{}|{}|{}",
            handle.trim().to_ascii_lowercase(),
            verifying_key_hex.trim().to_ascii_lowercase(),
            init_hpke_pub_hex.trim().to_ascii_lowercase(),
            leaf_hpke_pub_hex.trim().to_ascii_lowercase(),
            issued_at_ms
        )
        .into_bytes()
    }

    /// Issues a signed single-use [`TreeKemKeyPackageV1`] and retains its HPKE private scalars
    /// in memory until consumed by [`Self::join_from_treekem_welcome`].
    pub fn issue_treekem_key_package(&mut self, issued_at_ms: u64) -> Nt98Result<TreeKemKeyPackageV1> {
        let mut init_ikm = [0u8; 32];
        let mut leaf_ikm = [0u8; 32];
        OsRng.fill_bytes(&mut init_ikm);
        OsRng.fill_bytes(&mut leaf_ikm);
        let (init_priv, init_pub) = Self::hpke_derive_keypair(&init_ikm)?;
        let (leaf_priv, leaf_pub) = Self::hpke_derive_keypair(&leaf_ikm)?;
        init_ikm.zeroize();
        leaf_ikm.zeroize();

        if Self::ct_eq_32(&init_pub, &leaf_pub) {
            return Err(Nt98Error::Crypto(
                "RFC 9420 §10.1 violation: init_key and leaf encryption_key collided".into(),
            ));
        }

        let handle = self.local_handle.trim().to_ascii_lowercase();
        let vk_hex = encode_hex(&self.verifying_key.to_bytes());
        let init_pub_hex = encode_hex(&init_pub);
        let leaf_pub_hex = encode_hex(&leaf_pub);
        let transcript = Self::encode_kp_transcript(
            &handle,
            &vk_hex,
            &init_pub_hex,
            &leaf_pub_hex,
            issued_at_ms,
        );
        let sig = self.signing_key.sign(&transcript);

        let kp = TreeKemKeyPackageV1 {
            version: "nt98-treekem-kp-v1".to_string(),
            handle,
            verifying_key_hex: vk_hex,
            init_hpke_pub_hex: init_pub_hex,
            leaf_hpke_pub_hex: leaf_pub_hex,
            issued_at_ms,
            signature_hex: encode_hex(&sig.to_bytes()),
        };
        Self::verify_treekem_key_package(&kp)?;

        self.issued_kp_secrets.insert(
            init_pub,
            IssuedKpSecrets {
                init_priv: ZeroizingSecret32(init_priv),
                leaf_priv: ZeroizingSecret32(leaf_priv),
                leaf_pub,
            },
        );
        Ok(kp)
    }

    /// Cryptographically validates a [`TreeKemKeyPackageV1`] (distinct non-zero X25519 keys + Ed25519 signature).
    pub fn verify_treekem_key_package(kp: &TreeKemKeyPackageV1) -> Nt98Result<()> {
        if kp.version != "nt98-treekem-kp-v1" {
            return Err(Nt98Error::Crypto(format!(
                "Unsupported KeyPackage version `{}`",
                kp.version
            )));
        }
        if kp.handle.trim().is_empty() {
            return Err(Nt98Error::Crypto("KeyPackage handle cannot be empty".into()));
        }
        let vk_bytes = Self::decode_hex_32(&kp.verifying_key_hex)?;
        let init_pub = Self::decode_hex_32(&kp.init_hpke_pub_hex)?;
        let leaf_pub = Self::decode_hex_32(&kp.leaf_hpke_pub_hex)?;
        if init_pub.iter().all(|&b| b == 0) || leaf_pub.iter().all(|&b| b == 0) {
            return Err(Nt98Error::Crypto(
                "KeyPackage contains invalid all-zero X25519 public key".into(),
            ));
        }
        if Self::ct_eq_32(&init_pub, &leaf_pub) {
            return Err(Nt98Error::Crypto(
                "RFC 9420 §10.1 violation: KeyPackage init_key equals leaf encryption_key".into(),
            ));
        }
        let vk = VerifyingKey::from_bytes(&vk_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid KeyPackage Ed25519 key: {e}")))?;
        let sig = Signature::from_bytes(&Self::decode_hex_64(&kp.signature_hex)?);
        let transcript = Self::encode_kp_transcript(
            &kp.handle,
            &kp.verifying_key_hex,
            &kp.init_hpke_pub_hex,
            &kp.leaf_hpke_pub_hex,
            kp.issued_at_ms,
        );
        vk.verify(&transcript, &sig)
            .map_err(|_| Nt98Error::Crypto("KeyPackage Ed25519 signature verification failed".into()))
    }

    fn compute_full_ratchet_tree_hash(
        leaf_count: u32,
        nodes: &[TreeKemRatchetNodeV1],
    ) -> [u8; 32] {
        let mut hasher = blake3::Hasher::new();
        hasher.update(b"NT98-MLS-FULL-RATCHET-TREE-V2");
        hasher.update(&leaf_count.to_be_bytes());
        let width = Self::tree_node_width(leaf_count) as usize;
        for idx in 0..width {
            hasher.update(&(idx as u32).to_be_bytes());
            match nodes.get(idx).unwrap_or(&TreeKemRatchetNodeV1::Blank) {
                TreeKemRatchetNodeV1::Blank => {
                    hasher.update(&[0x00]);
                }
                TreeKemRatchetNodeV1::Leaf {
                    leaf_index,
                    handle,
                    role,
                    verifying_key_hex,
                    hpke_pub_hex,
                } => {
                    hasher.update(&[0x01]);
                    hasher.update(&leaf_index.to_be_bytes());
                    hasher.update(&[*role as u8]);
                    hasher.update(&(handle.len() as u16).to_be_bytes());
                    hasher.update(handle.as_bytes());
                    hasher.update(verifying_key_hex.as_bytes());
                    hasher.update(hpke_pub_hex.as_bytes());
                }
                TreeKemRatchetNodeV1::Parent {
                    node_index,
                    hpke_pub_hex,
                    unmerged_leaves,
                } => {
                    hasher.update(&[0x02]);
                    hasher.update(&node_index.to_be_bytes());
                    hasher.update(hpke_pub_hex.as_bytes());
                    hasher.update(&(unmerged_leaves.len() as u32).to_be_bytes());
                    for &l in unmerged_leaves {
                        hasher.update(&l.to_be_bytes());
                    }
                }
            }
        }
        *hasher.finalize().as_bytes()
    }

    fn build_update_path_hpke_info(channel_id: &str, group_context_hash: &[u8; 32]) -> Vec<u8> {
        let mut info = Vec::with_capacity(32 + channel_id.len() + 32);
        info.extend_from_slice(b"MLS 1.0 UpdatePathNode|");
        info.extend_from_slice(channel_id.as_bytes());
        info.extend_from_slice(group_context_hash);
        info
    }

    fn build_update_path_hpke_aad(
        channel_id: &str,
        epoch: u64,
        parent_node_index: u32,
        target_node_index: u32,
    ) -> Vec<u8> {
        let mut aad = Vec::with_capacity(32 + channel_id.len());
        aad.extend_from_slice(b"nt98-treekem-upn-v1");
        aad.extend_from_slice(&(channel_id.len() as u16).to_be_bytes());
        aad.extend_from_slice(channel_id.as_bytes());
        aad.extend_from_slice(&epoch.to_be_bytes());
        aad.extend_from_slice(&parent_node_index.to_be_bytes());
        aad.extend_from_slice(&target_node_index.to_be_bytes());
        aad
    }

    fn build_welcome_hpke_info(
        channel_id: &str,
        epoch: u64,
        recipient_leaf_index: u32,
    ) -> Vec<u8> {
        let mut info = Vec::with_capacity(32 + channel_id.len());
        info.extend_from_slice(b"MLS 1.0 Welcome|");
        info.extend_from_slice(channel_id.as_bytes());
        info.extend_from_slice(&epoch.to_be_bytes());
        info.extend_from_slice(&recipient_leaf_index.to_be_bytes());
        info
    }

    fn build_welcome_hpke_aad(
        channel_id: &str,
        epoch: u64,
        recipient_leaf_index: u32,
        tree_hash: &[u8; 32],
        group_context_hash: &[u8; 32],
    ) -> Vec<u8> {
        let mut aad = Vec::with_capacity(96 + channel_id.len());
        aad.extend_from_slice(b"nt98-treekem-welcome-aad-v1");
        aad.extend_from_slice(channel_id.as_bytes());
        aad.extend_from_slice(&epoch.to_be_bytes());
        aad.extend_from_slice(&recipient_leaf_index.to_be_bytes());
        aad.extend_from_slice(tree_hash);
        aad.extend_from_slice(group_context_hash);
        aad
    }

    fn encode_commit_signature_transcript(commit: &TreeKemCommitBundleV1) -> Nt98Result<Vec<u8>> {
        let proposals_json = serde_json::to_vec(&commit.proposals)
            .map_err(|e| Nt98Error::Crypto(format!("Serialize proposals failed: {e}")))?;
        let up_json = serde_json::to_vec(&commit.update_path)
            .map_err(|e| Nt98Error::Crypto(format!("Serialize update_path failed: {e}")))?;
        let mut buf = Vec::with_capacity(256 + proposals_json.len() + up_json.len());
        buf.extend_from_slice(b"nt98-treekem-commit-sig-v1|");
        buf.extend_from_slice(commit.channel_id.as_bytes());
        buf.extend_from_slice(&commit.prev_epoch.to_be_bytes());
        buf.extend_from_slice(&commit.epoch.to_be_bytes());
        buf.extend_from_slice(&commit.committer_leaf_index.to_be_bytes());
        buf.extend_from_slice(commit.committer_handle.as_bytes());
        buf.extend_from_slice(commit.committer_verifying_key_hex.as_bytes());
        buf.extend_from_slice(&proposals_json);
        buf.extend_from_slice(commit.new_committer_leaf_hpke_pub_hex.as_bytes());
        buf.extend_from_slice(&up_json);
        buf.extend_from_slice(&commit.ratchet_leaf_count.to_be_bytes());
        buf.extend_from_slice(commit.tree_hash_hex.as_bytes());
        buf.extend_from_slice(commit.confirmed_transcript_hash_hex.as_bytes());
        buf.extend_from_slice(commit.group_context_hash_hex.as_bytes());
        buf.extend_from_slice(commit.confirmation_tag_hex.as_bytes());
        buf.extend_from_slice(&commit.issued_at_ms.to_be_bytes());
        Ok(buf)
    }

    fn encode_welcome_signature_transcript(welcome: &TreeKemWelcomeBundleV1) -> Vec<u8> {
        let mut buf = Vec::with_capacity(320);
        buf.extend_from_slice(b"nt98-treekem-welcome-sig-v1|");
        buf.extend_from_slice(welcome.channel_id.as_bytes());
        buf.extend_from_slice(&welcome.epoch.to_be_bytes());
        buf.extend_from_slice(welcome.recipient_handle.as_bytes());
        buf.extend_from_slice(&welcome.recipient_leaf_index.to_be_bytes());
        buf.extend_from_slice(welcome.recipient_verifying_key_hex.as_bytes());
        buf.extend_from_slice(welcome.recipient_init_hpke_pub_hex.as_bytes());
        buf.extend_from_slice(&welcome.committer_leaf_index.to_be_bytes());
        buf.extend_from_slice(welcome.committer_handle.as_bytes());
        buf.extend_from_slice(welcome.committer_verifying_key_hex.as_bytes());
        buf.extend_from_slice(welcome.hpke_enc_hex.as_bytes());
        buf.extend_from_slice(welcome.encrypted_group_secrets_hex.as_bytes());
        buf.extend_from_slice(&welcome.ratchet_leaf_count.to_be_bytes());
        buf.extend_from_slice(welcome.tree_hash_hex.as_bytes());
        buf.extend_from_slice(welcome.confirmed_transcript_hash_hex.as_bytes());
        buf.extend_from_slice(welcome.group_context_hash_hex.as_bytes());
        buf.extend_from_slice(welcome.confirmation_tag_hex.as_bytes());
        buf.extend_from_slice(&welcome.issued_at_ms.to_be_bytes());
        buf
    }

    fn apply_treekem_proposals_and_authorize(
        channel_id: &str,
        committer_leaf: u32,
        base_acl: &AclExtensionV1,
        acl_signer_vk: &[u8; 32],
        base_leaves: &HashMap<u32, MlsLeafMember>,
        base_nodes: &[TreeKemRatchetNodeV1],
        base_leaf_count: u32,
        proposals: &[TreeKemProposalV1],
    ) -> Nt98Result<(
        HashMap<u32, MlsLeafMember>,
        Vec<TreeKemRatchetNodeV1>,
        u32,
        Vec<TreeKemProposalV1>,
        Vec<(u32, TreeKemKeyPackageV1, ChannelRole)>,
        HashSet<u32>,
    )> {
        if proposals.is_empty() {
            rbac::verify_commit_authorization(
                base_acl,
                acl_signer_vk,
                committer_leaf,
                &CommitAction::RotateEpoch,
            )?;
        }

        let mut leaves = base_leaves.clone();
        let mut nodes = base_nodes.to_vec();
        let mut leaf_count = base_leaf_count.max(1);
        let target_w = Self::tree_node_width(leaf_count) as usize;
        if nodes.len() < target_w {
            nodes.resize(target_w, TreeKemRatchetNodeV1::Blank);
        }

        let mut normalized = Vec::with_capacity(proposals.len());
        let mut added = Vec::new();
        let mut removed = HashSet::new();

        // 1. Update proposals
        for p in proposals {
            if matches!(p, TreeKemProposalV1::Update) {
                normalized.push(TreeKemProposalV1::Update);
            }
        }

        // 2. Remove proposals (RBAC verified + leaf & direct-path blanking!)
        for p in proposals {
            if let TreeKemProposalV1::Remove {
                removed_leaf_index,
                removed_handle,
            } = p
            {
                let clean_handle = removed_handle.trim().to_ascii_lowercase();
                let target_leaf = if let Some(idx) = removed_leaf_index {
                    *idx
                } else {
                    leaves
                        .values()
                        .find(|m| m.handle.trim().to_ascii_lowercase() == clean_handle)
                        .map(|m| m.leaf_index)
                        .ok_or_else(|| {
                            Nt98Error::Crypto(format!(
                                "Remove target `{removed_handle}` not found in `{channel_id}`"
                            ))
                        })?
                };
                if target_leaf == committer_leaf {
                    return Err(Nt98Error::PermissionDenied(
                        "RFC 9420 §12.2: committer cannot Remove their own leaf".into(),
                    ));
                }
                rbac::verify_commit_authorization(
                    base_acl,
                    acl_signer_vk,
                    committer_leaf,
                    &CommitAction::RemoveMember { target_leaf },
                )?;
                let evicted_member = leaves.remove(&target_leaf).ok_or_else(|| {
                    Nt98Error::Crypto(format!(
                        "Remove target leaf {target_leaf} is not active in `{channel_id}`"
                    ))
                })?;
                Self::blank_leaf_and_direct_path(&mut nodes, leaf_count, target_leaf)?;
                removed.insert(target_leaf);
                normalized.push(TreeKemProposalV1::Remove {
                    removed_leaf_index: Some(target_leaf),
                    removed_handle: evicted_member.handle,
                });
            }
        }

        // 3. Add proposals (KeyPackage verification + RBAC authorization + unmerged_leaves)
        for p in proposals {
            if let TreeKemProposalV1::Add {
                leaf_index,
                key_package,
                role,
            } = p
            {
                Self::verify_treekem_key_package(key_package)?;
                let assigned_leaf = if let Some(req_idx) = *leaf_index {
                    if req_idx >= leaf_count {
                        leaf_count = req_idx + 1;
                        nodes.resize(
                            Self::tree_node_width(leaf_count) as usize,
                            TreeKemRatchetNodeV1::Blank,
                        );
                    }
                    if !matches!(
                        nodes.get((2 * req_idx) as usize),
                        Some(TreeKemRatchetNodeV1::Blank)
                    ) {
                        return Err(Nt98Error::Crypto(format!(
                            "Requested Add leaf_index {req_idx} is already occupied"
                        )));
                    }
                    req_idx
                } else {
                    let mut found = None;
                    for l in 0..leaf_count {
                        if matches!(
                            nodes.get((2 * l) as usize),
                            Some(TreeKemRatchetNodeV1::Blank)
                        ) && !leaves.contains_key(&l)
                        {
                            found = Some(l);
                            break;
                        }
                    }
                    if let Some(l) = found {
                        l
                    } else {
                        let l = leaf_count;
                        leaf_count += 1;
                        nodes.resize(
                            Self::tree_node_width(leaf_count) as usize,
                            TreeKemRatchetNodeV1::Blank,
                        );
                        l
                    }
                };

                rbac::verify_commit_authorization(
                    base_acl,
                    acl_signer_vk,
                    committer_leaf,
                    &CommitAction::AddMember {
                        target_leaf: assigned_leaf,
                        role: Self::server_role_of(*role),
                    },
                )?;

                let vk_bytes = Self::decode_hex_32(&key_package.verifying_key_hex)?;
                let clean_handle = key_package.handle.trim().to_ascii_lowercase();
                leaves.insert(
                    assigned_leaf,
                    MlsLeafMember {
                        leaf_index: assigned_leaf,
                        handle: clean_handle.clone(),
                        role: *role,
                        verifying_key_bytes: vk_bytes,
                    },
                );
                nodes[(2 * assigned_leaf) as usize] = TreeKemRatchetNodeV1::Leaf {
                    leaf_index: assigned_leaf,
                    handle: clean_handle,
                    role: *role,
                    verifying_key_hex: key_package.verifying_key_hex.to_ascii_lowercase(),
                    hpke_pub_hex: key_package.leaf_hpke_pub_hex.to_ascii_lowercase(),
                };

                for anc in Self::tree_direct_path(assigned_leaf, leaf_count)? {
                    if let Some(TreeKemRatchetNodeV1::Parent {
                        unmerged_leaves, ..
                    }) = nodes.get_mut(anc as usize)
                    {
                        if !unmerged_leaves.contains(&assigned_leaf) {
                            unmerged_leaves.push(assigned_leaf);
                            unmerged_leaves.sort_unstable();
                        }
                    }
                }

                added.push((assigned_leaf, key_package.clone(), *role));
                normalized.push(TreeKemProposalV1::Add {
                    leaf_index: Some(assigned_leaf),
                    key_package: key_package.clone(),
                    role: *role,
                });
            }
        }

        Ok((leaves, nodes, leaf_count, normalized, added, removed))
    }

    /// Creates a signed RFC 9420 `Commit` (`E -> E + 1`) with real X25519 HPKE `UpdatePath`
    /// co-path encryption and `Remove` forward exclusion, advancing `channel_id` to `E + 1`
    /// and returning `(commit_bundle, welcome_bundles)`.
    pub fn create_treekem_commit(
        &mut self,
        channel_id: &str,
        proposals: Vec<TreeKemProposalV1>,
        issued_at_ms: u64,
    ) -> Nt98Result<(TreeKemCommitBundleV1, Vec<TreeKemWelcomeBundleV1>)> {
        self.ensure_channel_group(channel_id)?;
        let committer_leaf = self.channel_local_leaf(channel_id);

        let (
            prev_epoch,
            cipher_suite,
            prev_transcript_hash,
            prev_init_secret,
            role_ver,
            acl_ver,
            was_locked,
            next_leaves,
            mut post_nodes,
            leaf_count,
            normalized_proposals,
            added_members,
        ) = {
            let g = self.groups.get(channel_id).ok_or_else(|| {
                Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized"))
            })?;
            let acl_signer = g.leaves.get(&g.acl.signer_leaf).ok_or_else(|| {
                Nt98Error::PermissionDenied("ACL signer leaf absent from RatchetTree".into())
            })?;
            let (nl, nn, lc, norm, added, _) = Self::apply_treekem_proposals_and_authorize(
                channel_id,
                committer_leaf,
                &g.acl,
                &acl_signer.verifying_key_bytes,
                &g.leaves,
                &g.ratchet_nodes,
                g.ratchet_leaf_count,
                &proposals,
            )?;
            (
                g.epoch,
                g.cipher_suite,
                g.confirmed_transcript_hash,
                ZeroizingSecret32(g.schedule.init_secret),
                g.role_policy.policy_version,
                g.acl.policy_version,
                g.acl.channel_locked,
                nl,
                nn,
                lc,
                norm,
                added,
            )
        };

        // Rotate committer leaf X25519 HPKE keypair & blank committer direct path.
        let mut leaf_ikm = [0u8; 32];
        OsRng.fill_bytes(&mut leaf_ikm);
        let (new_leaf_priv, new_leaf_pub) = Self::hpke_derive_keypair(&leaf_ikm)?;
        leaf_ikm.zeroize();
        let new_leaf_pub_hex = encode_hex(&new_leaf_pub);

        let committer_member = next_leaves
            .get(&committer_leaf)
            .ok_or_else(|| Nt98Error::Crypto("Committer leaf missing after proposals".into()))?
            .clone();
        post_nodes[(2 * committer_leaf) as usize] = TreeKemRatchetNodeV1::Leaf {
            leaf_index: committer_leaf,
            handle: committer_member.handle.clone(),
            role: committer_member.role,
            verifying_key_hex: encode_hex(&committer_member.verifying_key_bytes),
            hpke_pub_hex: new_leaf_pub_hex.clone(),
        };

        let d_path = Self::tree_direct_path(committer_leaf, leaf_count)?;
        let c_path = Self::tree_copath(committer_leaf, leaf_count)?;
        for &p_idx in &d_path {
            post_nodes[p_idx as usize] = TreeKemRatchetNodeV1::Blank;
        }
        let resolution_tree = post_nodes.clone();

        let mut next_local_privs: HashMap<u32, ZeroizingSecret32> = HashMap::new();
        next_local_privs.insert(2 * committer_leaf, ZeroizingSecret32(new_leaf_priv));

        let mut path_secrets: Vec<ZeroizingSecret32> = Vec::with_capacity(d_path.len());
        let mut d_path_pubs: Vec<String> = Vec::with_capacity(d_path.len());
        let mut commit_secret = [0u8; 32];

        if d_path.is_empty() {
            let mut solo = [0u8; 32];
            OsRng.fill_bytes(&mut solo);
            Self::derive_secret(&solo, "path", &mut commit_secret)?;
            solo.zeroize();
        } else {
            let mut cur_ps = [0u8; 32];
            OsRng.fill_bytes(&mut cur_ps);
            for (i, &p_idx) in d_path.iter().enumerate() {
                if i > 0 {
                    let mut next_ps = [0u8; 32];
                    Self::derive_secret(&cur_ps, "path", &mut next_ps)?;
                    cur_ps.zeroize();
                    cur_ps = next_ps;
                }
                path_secrets.push(ZeroizingSecret32(cur_ps));
                let mut node_secret = [0u8; 32];
                Self::derive_secret(&cur_ps, "node", &mut node_secret)?;
                let (node_priv, node_pub) = Self::hpke_derive_keypair(&node_secret)?;
                node_secret.zeroize();
                let pub_hex = encode_hex(&node_pub);
                post_nodes[p_idx as usize] = TreeKemRatchetNodeV1::Parent {
                    node_index: p_idx,
                    hpke_pub_hex: pub_hex.clone(),
                    unmerged_leaves: Vec::new(),
                };
                next_local_privs.insert(p_idx, ZeroizingSecret32(node_priv));
                d_path_pubs.push(pub_hex);
            }
            cur_ps.zeroize();
            Self::derive_secret(
                &path_secrets[path_secrets.len() - 1].0,
                "path",
                &mut commit_secret,
            )?;
        }

        let next_epoch = prev_epoch.saturating_add(1);
        let next_role_policy = self.sign_role_policy(channel_id, role_ver + 1, &next_leaves);
        let next_acl = self.sign_acl(channel_id, acl_ver + 1, was_locked, &next_leaves);

        let tree_hash = Self::compute_full_ratchet_tree_hash(leaf_count, &post_nodes);
        let proposals_bytes = serde_json::to_vec(&normalized_proposals)
            .map_err(|e| Nt98Error::Crypto(format!("Proposals encode error: {e}")))?;
        let mut th = blake3::Hasher::new();
        th.update(b"NT98-TREEKEM-TRANSCRIPT-V2");
        th.update(&prev_transcript_hash);
        th.update(&next_epoch.to_be_bytes());
        th.update(&committer_leaf.to_be_bytes());
        th.update(&proposals_bytes);
        th.update(&tree_hash);
        let next_transcript_hash = *th.finalize().as_bytes();

        let next_context_hash = Self::compute_group_context_hash(
            cipher_suite,
            channel_id,
            next_epoch,
            &tree_hash,
            &next_transcript_hash,
            &next_role_policy,
            &next_acl.signature,
        );

        let (joiner_prk, _) = Hkdf::<Sha256>::extract(Some(&prev_init_secret.0), &commit_secret);
        let mut joiner_secret = [0u8; 32];
        joiner_secret.copy_from_slice(joiner_prk.as_slice());

        let next_schedule = Self::derive_epoch_schedule(
            &prev_init_secret.0,
            &commit_secret,
            &next_context_hash,
        )?;
        commit_secret.zeroize();
        let confirmation_tag =
            Self::hmac_sha256(&next_schedule.confirmation_key, &next_transcript_hash)?;

        // Encrypt path_secrets ONLY to co-path resolution (excluding newly added Welcome leaves
        // and excluding any blanked/evicted Remove leaves!).
        let added_leaf_nodes: HashSet<u32> =
            added_members.iter().map(|(l, _, _)| 2 * *l).collect();
        let hpke_info = Self::build_update_path_hpke_info(channel_id, &next_context_hash);
        let mut update_path = Vec::with_capacity(d_path.len());

        for i in 0..d_path.len() {
            let p_idx = d_path[i];
            let c_idx = c_path[i];
            let resolved = Self::resolve_tree_node(&resolution_tree, leaf_count, c_idx)?;
            let mut enc_entries = Vec::new();
            for target_idx in resolved {
                if added_leaf_nodes.contains(&target_idx) {
                    continue;
                }
                let target_pub_hex = match &resolution_tree[target_idx as usize] {
                    TreeKemRatchetNodeV1::Leaf { hpke_pub_hex, .. } => hpke_pub_hex,
                    TreeKemRatchetNodeV1::Parent { hpke_pub_hex, .. } => hpke_pub_hex,
                    TreeKemRatchetNodeV1::Blank => continue,
                };
                let target_pub = Self::decode_hex_32(target_pub_hex)?;
                let aad = Self::build_update_path_hpke_aad(
                    channel_id,
                    next_epoch,
                    p_idx,
                    target_idx,
                );
                let (enc, ct) =
                    Self::hpke_seal_base(&target_pub, &hpke_info, &aad, &path_secrets[i].0)?;
                enc_entries.push(TreeKemEncryptedPathSecretV1 {
                    target_node_index: target_idx,
                    hpke_enc_hex: encode_hex(&enc),
                    ciphertext_hex: encode_hex(&ct),
                });
            }
            update_path.push(TreeKemUpdatePathNodeV1 {
                parent_node_index: p_idx,
                copath_node_index: c_idx,
                hpke_pub_hex: d_path_pubs[i].clone(),
                encrypted_path_secrets: enc_entries,
            });
        }

        let wire_role_policy = WireRolePolicyV1 {
            policy_version: next_role_policy.policy_version,
            signer_leaf: next_role_policy.signer_leaf,
            role_map: next_role_policy.role_map.clone(),
            signature_hex: encode_hex(&next_role_policy.signature_bytes),
        };
        let tree_hash_hex = encode_hex(&tree_hash);
        let transcript_hash_hex = encode_hex(&next_transcript_hash);
        let context_hash_hex = encode_hex(&next_context_hash);
        let confirmation_tag_hex = encode_hex(&confirmation_tag);
        let committer_vk_hex = encode_hex(&self.verifying_key.to_bytes());

        let mut commit_bundle = TreeKemCommitBundleV1 {
            version: "nt98-treekem-commit-v1".to_string(),
            channel_id: channel_id.to_string(),
            prev_epoch,
            epoch: next_epoch,
            committer_leaf_index: committer_leaf,
            committer_handle: committer_member.handle.clone(),
            committer_verifying_key_hex: committer_vk_hex.clone(),
            proposals: normalized_proposals,
            new_committer_leaf_hpke_pub_hex: new_leaf_pub_hex,
            update_path,
            ratchet_leaf_count: leaf_count,
            role_policy: wire_role_policy.clone(),
            acl: next_acl.clone(),
            tree_hash_hex: tree_hash_hex.clone(),
            confirmed_transcript_hash_hex: transcript_hash_hex.clone(),
            group_context_hash_hex: context_hash_hex.clone(),
            confirmation_tag_hex: confirmation_tag_hex.clone(),
            issued_at_ms,
            signature_hex: String::new(),
        };
        let commit_sig_payload = Self::encode_commit_signature_transcript(&commit_bundle)?;
        commit_bundle.signature_hex =
            encode_hex(&self.signing_key.sign(&commit_sig_payload).to_bytes());

        // Build Welcome bundles for newly added members.
        let mut welcomes = Vec::with_capacity(added_members.len());
        for (added_leaf, kp, _) in &added_members {
            let added_d_path: HashSet<u32> = Self::tree_direct_path(*added_leaf, leaf_count)?
                .into_iter()
                .collect();
            let lca_pos = d_path.iter().position(|p| added_d_path.contains(p));
            let mut secret_blob = Vec::with_capacity(69);
            secret_blob.extend_from_slice(&joiner_secret);
            if let Some(pos) = lca_pos {
                secret_blob.push(1);
                secret_blob.extend_from_slice(&d_path[pos].to_be_bytes());
                secret_blob.extend_from_slice(&path_secrets[pos].0);
            } else {
                secret_blob.push(0);
            }

            let init_pub = Self::decode_hex_32(&kp.init_hpke_pub_hex)?;
            let w_info = Self::build_welcome_hpke_info(channel_id, next_epoch, *added_leaf);
            let w_aad = Self::build_welcome_hpke_aad(
                channel_id,
                next_epoch,
                *added_leaf,
                &tree_hash,
                &next_context_hash,
            );
            let w_res = Self::hpke_seal_base(&init_pub, &w_info, &w_aad, &secret_blob);
            secret_blob.zeroize();
            let (w_enc, w_ct) = w_res?;

            let mut welcome = TreeKemWelcomeBundleV1 {
                version: "nt98-treekem-welcome-v1".to_string(),
                channel_id: channel_id.to_string(),
                epoch: next_epoch,
                cipher_suite,
                recipient_handle: kp.handle.clone(),
                recipient_leaf_index: *added_leaf,
                recipient_verifying_key_hex: kp.verifying_key_hex.clone(),
                recipient_init_hpke_pub_hex: kp.init_hpke_pub_hex.clone(),
                committer_leaf_index: committer_leaf,
                committer_handle: committer_member.handle.clone(),
                committer_verifying_key_hex: committer_vk_hex.clone(),
                hpke_enc_hex: encode_hex(&w_enc),
                encrypted_group_secrets_hex: encode_hex(&w_ct),
                ratchet_leaf_count: leaf_count,
                ratchet_nodes: post_nodes.clone(),
                role_policy: wire_role_policy.clone(),
                acl: next_acl.clone(),
                tree_hash_hex: tree_hash_hex.clone(),
                confirmed_transcript_hash_hex: transcript_hash_hex.clone(),
                group_context_hash_hex: context_hash_hex.clone(),
                confirmation_tag_hex: confirmation_tag_hex.clone(),
                issued_at_ms,
                signature_hex: String::new(),
            };
            let w_sig_payload = Self::encode_welcome_signature_transcript(&welcome);
            welcome.signature_hex =
                encode_hex(&self.signing_key.sign(&w_sig_payload).to_bytes());
            welcomes.push(welcome);
        }
        joiner_secret.zeroize();

        // Install new epoch state into local MlsChannelGroup.
        let mut next_ratchets = HashMap::with_capacity(next_leaves.len());
        for &leaf_idx in next_leaves.keys() {
            next_ratchets.insert(
                leaf_idx,
                Self::derive_leaf_secret_ratchet(&next_schedule.encryption_secret, leaf_idx)?,
            );
        }
        let group = self
            .groups
            .get_mut(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` missing")))?;
        group.epoch = next_epoch;
        group.ratchet_leaf_count = leaf_count;
        group.ratchet_nodes = post_nodes;
        group.local_node_privs = next_local_privs;
        group.tree_hash = tree_hash;
        group.confirmed_transcript_hash = next_transcript_hash;
        group.group_context_hash = next_context_hash;
        group.leaves = next_leaves;
        group.role_policy = next_role_policy;
        group.acl = next_acl;
        group.schedule = next_schedule;
        group.sender_ratchets = next_ratchets;

        Ok((commit_bundle, welcomes))
    }

    /// Applies and verifies an inbound [`TreeKemCommitBundleV1`].
    ///
    /// Returns `Ok(true)` (`was_removed = true`) and immediately zeroizes/purges the local
    /// channel group state when the local leaf was evicted by an RBAC-authorized `Remove`.
    /// Returns `Ok(false)` after decrypting the co-path HPKE `UpdatePath` node and advancing
    /// the local channel group to `commit.epoch`.
    pub fn apply_treekem_commit(&mut self, commit: &TreeKemCommitBundleV1) -> Nt98Result<bool> {
        if commit.version != "nt98-treekem-commit-v1" {
            return Err(Nt98Error::Crypto(format!(
                "Unsupported Commit version `{}`",
                commit.version
            )));
        }
        let channel_id = commit.channel_id.as_str();
        let local_leaf = self.channel_local_leaf(channel_id);

        let (
            cipher_suite,
            prev_transcript_hash,
            prev_init_secret,
            prev_local_privs,
            next_leaves,
            mut post_nodes,
            leaf_count,
            normalized_proposals,
            removed_set,
        ) = {
            let g = self.groups.get(channel_id).ok_or_else(|| {
                Nt98Error::Crypto(format!("MLS group `{channel_id}` not initialized"))
            })?;
            if commit.prev_epoch != g.epoch || commit.epoch != g.epoch.saturating_add(1) {
                return Err(Nt98Error::MlsEpochMismatch {
                    expected: g.epoch.saturating_add(1),
                    received: commit.epoch,
                });
            }
            let committer_member =
                g.leaves.get(&commit.committer_leaf_index).ok_or_else(|| {
                    Nt98Error::PermissionDenied("Committer leaf not in RatchetTree".into())
                })?;
            if encode_hex(&committer_member.verifying_key_bytes)
                != commit.committer_verifying_key_hex.to_ascii_lowercase()
            {
                return Err(Nt98Error::PermissionDenied(
                    "Committer Ed25519 key mismatch against pinned RatchetTree leaf".into(),
                ));
            }
            let committer_vk = VerifyingKey::from_bytes(&committer_member.verifying_key_bytes)
                .map_err(|e| Nt98Error::Crypto(format!("Invalid committer key: {e}")))?;
            let sig = Signature::from_bytes(&Self::decode_hex_64(&commit.signature_hex)?);
            let sig_payload = Self::encode_commit_signature_transcript(commit)?;
            committer_vk.verify(&sig_payload, &sig).map_err(|_| {
                Nt98Error::Crypto("TreeKEM Commit Ed25519 signature verification failed".into())
            })?;

            let acl_signer = g.leaves.get(&g.acl.signer_leaf).ok_or_else(|| {
                Nt98Error::PermissionDenied("ACL signer leaf absent from RatchetTree".into())
            })?;
            let (nl, nn, lc, norm, _, rem) = Self::apply_treekem_proposals_and_authorize(
                channel_id,
                commit.committer_leaf_index,
                &g.acl,
                &acl_signer.verifying_key_bytes,
                &g.leaves,
                &g.ratchet_nodes,
                g.ratchet_leaf_count,
                &commit.proposals,
            )?;
            (
                g.cipher_suite,
                g.confirmed_transcript_hash,
                ZeroizingSecret32(g.schedule.init_secret),
                g.local_node_privs.clone(),
                nl,
                nn,
                lc,
                norm,
                rem,
            )
        };

        if leaf_count != commit.ratchet_leaf_count {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit ratchet_leaf_count mismatch".into(),
            ));
        }

        let new_committer_pub = Self::decode_hex_32(&commit.new_committer_leaf_hpke_pub_hex)?;
        if new_committer_pub.iter().all(|&b| b == 0) {
            return Err(Nt98Error::Crypto(
                "Invalid all-zero new_committer_leaf_hpke_pub".into(),
            ));
        }
        let committer_after = next_leaves
            .get(&commit.committer_leaf_index)
            .ok_or_else(|| Nt98Error::Crypto("Committer leaf missing after proposals".into()))?;
        post_nodes[(2 * commit.committer_leaf_index) as usize] = TreeKemRatchetNodeV1::Leaf {
            leaf_index: commit.committer_leaf_index,
            handle: committer_after.handle.clone(),
            role: committer_after.role,
            verifying_key_hex: encode_hex(&committer_after.verifying_key_bytes),
            hpke_pub_hex: commit.new_committer_leaf_hpke_pub_hex.to_ascii_lowercase(),
        };

        let d_path = Self::tree_direct_path(commit.committer_leaf_index, leaf_count)?;
        let c_path = Self::tree_copath(commit.committer_leaf_index, leaf_count)?;
        if commit.update_path.len() != d_path.len() {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit update_path length mismatch".into(),
            ));
        }
        for &p_idx in &d_path {
            post_nodes[p_idx as usize] = TreeKemRatchetNodeV1::Blank;
        }
        let resolution_tree = post_nodes.clone();

        for i in 0..d_path.len() {
            let up = &commit.update_path[i];
            if up.parent_node_index != d_path[i] || up.copath_node_index != c_path[i] {
                return Err(Nt98Error::Crypto(
                    "TreeKEM UpdatePath node index mismatch".into(),
                ));
            }
            let pub_bytes = Self::decode_hex_32(&up.hpke_pub_hex)?;
            if pub_bytes.iter().all(|&b| b == 0) {
                return Err(Nt98Error::Crypto(
                    "Invalid all-zero UpdatePath HPKE public key".into(),
                ));
            }
            post_nodes[d_path[i] as usize] = TreeKemRatchetNodeV1::Parent {
                node_index: d_path[i],
                hpke_pub_hex: up.hpke_pub_hex.to_ascii_lowercase(),
                unmerged_leaves: Vec::new(),
            };
        }

        // Verify post-commit TreeHash, signed RolePolicy & ACL extensions, and GroupContextHash.
        let expected_tree_hash = Self::compute_full_ratchet_tree_hash(leaf_count, &post_nodes);
        if encode_hex(&expected_tree_hash) != commit.tree_hash_hex.to_ascii_lowercase() {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit tree_hash verification failed".into(),
            ));
        }

        let role_policy_sig = Self::decode_hex_64(&commit.role_policy.signature_hex)?;
        let next_role_policy = SignedRolePolicyExtension {
            policy_version: commit.role_policy.policy_version,
            signer_leaf: commit.role_policy.signer_leaf,
            role_map: commit.role_policy.role_map.clone(),
            signature_bytes: role_policy_sig,
        };
        if next_role_policy.signer_leaf != commit.committer_leaf_index
            || commit.acl.signer_leaf != commit.committer_leaf_index
        {
            return Err(Nt98Error::PermissionDenied(
                "TreeKEM Commit ACL/RolePolicy signer_leaf must match committer".into(),
            ));
        }
        commit.acl.verify_signature(&committer_after.verifying_key_bytes)?;
        let rp_vk = VerifyingKey::from_bytes(&committer_after.verifying_key_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Committer Ed25519 key error: {e}")))?;
        let rp_transcript = Self::encode_role_policy_transcript(
            channel_id,
            next_role_policy.policy_version,
            &next_role_policy.role_map,
        );
        rp_vk
            .verify(&rp_transcript, &Signature::from_bytes(&role_policy_sig))
            .map_err(|_| Nt98Error::PermissionDenied("Commit RolePolicy signature invalid".into()))?;

        let proposals_bytes = serde_json::to_vec(&normalized_proposals)
            .map_err(|e| Nt98Error::Crypto(format!("Proposals encode error: {e}")))?;
        let mut th = blake3::Hasher::new();
        th.update(b"NT98-TREEKEM-TRANSCRIPT-V2");
        th.update(&prev_transcript_hash);
        th.update(&commit.epoch.to_be_bytes());
        th.update(&commit.committer_leaf_index.to_be_bytes());
        th.update(&proposals_bytes);
        th.update(&expected_tree_hash);
        let expected_transcript_hash = *th.finalize().as_bytes();
        if encode_hex(&expected_transcript_hash)
            != commit.confirmed_transcript_hash_hex.to_ascii_lowercase()
        {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit confirmed_transcript_hash mismatch".into(),
            ));
        }

        let expected_context_hash = Self::compute_group_context_hash(
            cipher_suite,
            channel_id,
            commit.epoch,
            &expected_tree_hash,
            &expected_transcript_hash,
            &next_role_policy,
            &commit.acl.signature,
        );
        if encode_hex(&expected_context_hash) != commit.group_context_hash_hex.to_ascii_lowercase()
        {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit group_context_hash mismatch".into(),
            ));
        }

        // If our leaf was evicted by an authenticated Remove proposal, purge & zeroize channel secrets!
        if removed_set.contains(&local_leaf) {
            self.groups.remove(channel_id);
            return Ok(true);
        }

        // Locate LCA(committer, local_leaf) and decrypt our co-path HPKE path_secret.
        let my_leaf_node = 2 * local_leaf;
        let my_d_path = Self::tree_direct_path(local_leaf, leaf_count)?;
        let mut my_subtree_nodes = HashSet::with_capacity(1 + my_d_path.len());
        my_subtree_nodes.insert(my_leaf_node);
        for &n in &my_d_path {
            my_subtree_nodes.insert(n);
        }

        let lca_step = d_path
            .iter()
            .position(|p| my_subtree_nodes.contains(p))
            .ok_or_else(|| Nt98Error::Crypto("No LCA found in RatchetTree".into()))?;

        let hpke_info = Self::build_update_path_hpke_info(channel_id, &expected_context_hash);
        let lca_up = &commit.update_path[lca_step];
        let mut decrypted_lca_ps: Option<[u8; 32]> = None;

        for entry in &lca_up.encrypted_path_secrets {
            if !my_subtree_nodes.contains(&entry.target_node_index) {
                continue;
            }
            let Some(priv_secret) = prev_local_privs.get(&entry.target_node_index) else {
                continue;
            };
            let expected_pub_hex = match &resolution_tree[entry.target_node_index as usize] {
                TreeKemRatchetNodeV1::Leaf { hpke_pub_hex, .. } => hpke_pub_hex,
                TreeKemRatchetNodeV1::Parent { hpke_pub_hex, .. } => hpke_pub_hex,
                TreeKemRatchetNodeV1::Blank => continue,
            };
            let derived_pub = Self::x25519_public_from_private(&priv_secret.0);
            if encode_hex(&derived_pub) != expected_pub_hex.to_ascii_lowercase() {
                continue;
            }
            let enc = Self::decode_hex_32(&entry.hpke_enc_hex)?;
            let ct = decode_hex(&entry.ciphertext_hex)?;
            let aad = Self::build_update_path_hpke_aad(
                channel_id,
                commit.epoch,
                lca_up.parent_node_index,
                entry.target_node_index,
            );
            let pt = Self::hpke_open_base(&enc, &priv_secret.0, &hpke_info, &aad, &ct)?;
            let mut ps_arr: [u8; 32] = pt
                .try_into()
                .map_err(|_| Nt98Error::Crypto("Decrypted path_secret must be 32 bytes".into()))?;
            decrypted_lca_ps = Some(ps_arr);
            ps_arr.zeroize();
            break;
        }

        let mut cur_ps = decrypted_lca_ps.ok_or_else(|| {
            Nt98Error::Crypto(
                "TreeKEM UpdatePath decryption failed: local leaf excluded from co-path resolution"
                    .into(),
            )
        })?;

        let mut next_local_privs: HashMap<u32, ZeroizingSecret32> = HashMap::new();
        for &node_idx in std::iter::once(&my_leaf_node).chain(my_d_path.iter()) {
            if node_idx == d_path[lca_step] {
                break;
            }
            if let Some(existing_priv) = prev_local_privs.get(&node_idx) {
                let matches = match &post_nodes[node_idx as usize] {
                    TreeKemRatchetNodeV1::Leaf { hpke_pub_hex, .. }
                    | TreeKemRatchetNodeV1::Parent { hpke_pub_hex, .. } => {
                        encode_hex(&Self::x25519_public_from_private(&existing_priv.0))
                            == hpke_pub_hex.to_ascii_lowercase()
                    }
                    TreeKemRatchetNodeV1::Blank => false,
                };
                if matches {
                    next_local_privs.insert(node_idx, existing_priv.clone());
                }
            }
        }

        for i in lca_step..d_path.len() {
            if i > lca_step {
                let mut next_ps = [0u8; 32];
                Self::derive_secret(&cur_ps, "path", &mut next_ps)?;
                cur_ps.zeroize();
                cur_ps = next_ps;
            }
            let mut node_secret = [0u8; 32];
            Self::derive_secret(&cur_ps, "node", &mut node_secret)?;
            let (node_priv, node_pub) = Self::hpke_derive_keypair(&node_secret)?;
            node_secret.zeroize();
            if encode_hex(&node_pub) != commit.update_path[i].hpke_pub_hex.to_ascii_lowercase() {
                cur_ps.zeroize();
                return Err(Nt98Error::Crypto(
                    "TreeKEM UpdatePath ancestor public key mismatch".into(),
                ));
            }
            next_local_privs.insert(d_path[i], ZeroizingSecret32(node_priv));
        }

        let mut commit_secret = [0u8; 32];
        let cs_res = Self::derive_secret(&cur_ps, "path", &mut commit_secret);
        cur_ps.zeroize();
        cs_res?;

        let next_schedule = Self::derive_epoch_schedule(
            &prev_init_secret.0,
            &commit_secret,
            &expected_context_hash,
        )?;
        commit_secret.zeroize();

        let expected_tag =
            Self::hmac_sha256(&next_schedule.confirmation_key, &expected_transcript_hash)?;
        let wire_tag = Self::decode_hex_32(&commit.confirmation_tag_hex)?;
        if !Self::ct_eq_32(&expected_tag, &wire_tag) {
            return Err(Nt98Error::Crypto(
                "TreeKEM Commit confirmation_tag verification failed".into(),
            ));
        }

        let mut next_ratchets = HashMap::with_capacity(next_leaves.len());
        for &leaf_idx in next_leaves.keys() {
            next_ratchets.insert(
                leaf_idx,
                Self::derive_leaf_secret_ratchet(&next_schedule.encryption_secret, leaf_idx)?,
            );
        }

        let group = self
            .groups
            .get_mut(channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{channel_id}` missing")))?;
        group.epoch = commit.epoch;
        group.ratchet_leaf_count = leaf_count;
        group.ratchet_nodes = post_nodes;
        group.local_node_privs = next_local_privs;
        group.tree_hash = expected_tree_hash;
        group.confirmed_transcript_hash = expected_transcript_hash;
        group.group_context_hash = expected_context_hash;
        group.leaves = next_leaves;
        group.role_policy = next_role_policy;
        group.acl = commit.acl.clone();
        group.schedule = next_schedule;
        group.sender_ratchets = next_ratchets;

        Ok(false)
    }

    /// Joins a channel group from a signed HPKE-encrypted [`TreeKemWelcomeBundleV1`],
    /// consuming and zeroizing the single-use `init_key` from [`Self::issue_treekem_key_package`].
    pub fn join_from_treekem_welcome(
        &mut self,
        welcome: &TreeKemWelcomeBundleV1,
    ) -> Nt98Result<MlsGroupSummary> {
        if welcome.version != "nt98-treekem-welcome-v1" {
            return Err(Nt98Error::Crypto(format!(
                "Unsupported Welcome version `{}`",
                welcome.version
            )));
        }
        let init_pub = Self::decode_hex_32(&welcome.recipient_init_hpke_pub_hex)?;
        let kp_secrets = self.issued_kp_secrets.remove(&init_pub).ok_or_else(|| {
            Nt98Error::Crypto("Unknown or already-consumed Welcome init_hpke_pub".into())
        })?;

        let computed_tree_hash = Self::compute_full_ratchet_tree_hash(
            welcome.ratchet_leaf_count,
            &welcome.ratchet_nodes,
        );
        if encode_hex(&computed_tree_hash) != welcome.tree_hash_hex.to_ascii_lowercase() {
            return Err(Nt98Error::Crypto("Welcome tree_hash mismatch".into()));
        }

        // Reconstruct active leaves from `welcome.ratchet_nodes`.
        let mut leaves = HashMap::new();
        for l in 0..welcome.ratchet_leaf_count {
            if let Some(TreeKemRatchetNodeV1::Leaf {
                leaf_index,
                handle,
                role,
                verifying_key_hex,
                ..
            }) = welcome.ratchet_nodes.get((2 * l) as usize)
            {
                leaves.insert(
                    *leaf_index,
                    MlsLeafMember {
                        leaf_index: *leaf_index,
                        handle: handle.clone(),
                        role: *role,
                        verifying_key_bytes: Self::decode_hex_32(verifying_key_hex)?,
                    },
                );
            }
        }

        let committer = leaves.get(&welcome.committer_leaf_index).ok_or_else(|| {
            Nt98Error::Crypto("Welcome committer leaf missing from RatchetTree".into())
        })?;
        if encode_hex(&committer.verifying_key_bytes)
            != welcome.committer_verifying_key_hex.to_ascii_lowercase()
        {
            return Err(Nt98Error::Crypto("Welcome committer key mismatch".into()));
        }
        let committer_vk = VerifyingKey::from_bytes(&committer.verifying_key_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid committer key: {e}")))?;
        let w_sig = Signature::from_bytes(&Self::decode_hex_64(&welcome.signature_hex)?);
        committer_vk
            .verify(&Self::encode_welcome_signature_transcript(welcome), &w_sig)
            .map_err(|_| Nt98Error::Crypto("Welcome Ed25519 signature invalid".into()))?;

        let my_leaf_slot = welcome
            .ratchet_nodes
            .get((2 * welcome.recipient_leaf_index) as usize)
            .ok_or_else(|| Nt98Error::Crypto("Welcome recipient leaf out of bounds".into()))?;
        match my_leaf_slot {
            TreeKemRatchetNodeV1::Leaf {
                verifying_key_hex,
                hpke_pub_hex,
                ..
            } => {
                if verifying_key_hex.to_ascii_lowercase()
                    != encode_hex(&self.verifying_key.to_bytes())
                    || hpke_pub_hex.to_ascii_lowercase() != encode_hex(&kp_secrets.leaf_pub)
                {
                    return Err(Nt98Error::Crypto(
                        "Welcome recipient leaf keys do not match local KeyPackage".into(),
                    ));
                }
            }
            _ => return Err(Nt98Error::Crypto("Welcome recipient leaf is blank".into())),
        }

        welcome.acl.verify_signature(&committer.verifying_key_bytes)?;
        let rp_sig = Self::decode_hex_64(&welcome.role_policy.signature_hex)?;
        let role_policy = SignedRolePolicyExtension {
            policy_version: welcome.role_policy.policy_version,
            signer_leaf: welcome.role_policy.signer_leaf,
            role_map: welcome.role_policy.role_map.clone(),
            signature_bytes: rp_sig,
        };
        let rp_transcript = Self::encode_role_policy_transcript(
            &welcome.channel_id,
            role_policy.policy_version,
            &role_policy.role_map,
        );
        committer_vk
            .verify(&rp_transcript, &Signature::from_bytes(&rp_sig))
            .map_err(|_| Nt98Error::PermissionDenied("Welcome RolePolicy signature invalid".into()))?;

        let transcript_hash = Self::decode_hex_32(&welcome.confirmed_transcript_hash_hex)?;
        let context_hash = Self::compute_group_context_hash(
            welcome.cipher_suite,
            &welcome.channel_id,
            welcome.epoch,
            &computed_tree_hash,
            &transcript_hash,
            &role_policy,
            &welcome.acl.signature,
        );
        if encode_hex(&context_hash) != welcome.group_context_hash_hex.to_ascii_lowercase() {
            return Err(Nt98Error::Crypto("Welcome group_context_hash mismatch".into()));
        }

        let w_enc = Self::decode_hex_32(&welcome.hpke_enc_hex)?;
        let w_ct = decode_hex(&welcome.encrypted_group_secrets_hex)?;
        let w_info = Self::build_welcome_hpke_info(
            &welcome.channel_id,
            welcome.epoch,
            welcome.recipient_leaf_index,
        );
        let w_aad = Self::build_welcome_hpke_aad(
            &welcome.channel_id,
            welcome.epoch,
            welcome.recipient_leaf_index,
            &computed_tree_hash,
            &context_hash,
        );
        let mut secret_blob =
            Self::hpke_open_base(&w_enc, &kp_secrets.init_priv.0, &w_info, &w_aad, &w_ct)?;
        if secret_blob.len() < 33 {
            secret_blob.zeroize();
            return Err(Nt98Error::Crypto("Welcome GroupSecrets truncated".into()));
        }

        let mut joiner_secret = [0u8; 32];
        joiner_secret.copy_from_slice(&secret_blob[..32]);
        let has_lca = secret_blob[32] == 1;

        let mut local_node_privs: HashMap<u32, ZeroizingSecret32> = HashMap::new();
        local_node_privs.insert(2 * welcome.recipient_leaf_index, kp_secrets.leaf_priv.clone());

        if has_lca {
            if secret_blob.len() != 69 {
                secret_blob.zeroize();
                joiner_secret.zeroize();
                return Err(Nt98Error::Crypto("Welcome LCA GroupSecrets malformed".into()));
            }
            let lca_node = u32::from_be_bytes([
                secret_blob[33],
                secret_blob[34],
                secret_blob[35],
                secret_blob[36],
            ]);
            let mut cur_ps = [0u8; 32];
            cur_ps.copy_from_slice(&secret_blob[37..69]);
            secret_blob.zeroize();

            let my_d_path =
                Self::tree_direct_path(welcome.recipient_leaf_index, welcome.ratchet_leaf_count)?;
            let start_idx = my_d_path
                .iter()
                .position(|&p| p == lca_node)
                .ok_or_else(|| Nt98Error::Crypto("Welcome LCA node not on direct path".into()))?;
            for i in start_idx..my_d_path.len() {
                if i > start_idx {
                    let mut next_ps = [0u8; 32];
                    Self::derive_secret(&cur_ps, "path", &mut next_ps)?;
                    cur_ps.zeroize();
                    cur_ps = next_ps;
                }
                let mut node_secret = [0u8; 32];
                Self::derive_secret(&cur_ps, "node", &mut node_secret)?;
                let (node_priv, node_pub) = Self::hpke_derive_keypair(&node_secret)?;
                node_secret.zeroize();
                let anc_idx = my_d_path[i];
                match welcome.ratchet_nodes.get(anc_idx as usize) {
                    Some(TreeKemRatchetNodeV1::Parent { hpke_pub_hex, .. })
                        if hpke_pub_hex.to_ascii_lowercase() == encode_hex(&node_pub) => {}
                    _ => {
                        cur_ps.zeroize();
                        joiner_secret.zeroize();
                        return Err(Nt98Error::Crypto(
                            "Welcome derived ancestor public key mismatch".into(),
                        ));
                    }
                }
                local_node_privs.insert(anc_idx, ZeroizingSecret32(node_priv));
            }
            cur_ps.zeroize();
        } else {
            secret_blob.zeroize();
        }

        // Derive epoch schedule from joiner_secret.
        let mut epoch_secret = [0u8; 32];
        let ep_res =
            Self::expand_with_label(&joiner_secret, "epoch", &context_hash, &mut epoch_secret);
        joiner_secret.zeroize();
        ep_res?;

        let mut sender_data_secret = [0u8; 32];
        let mut encryption_secret = [0u8; 32];
        let mut exporter_secret = [0u8; 32];
        let mut confirmation_key = [0u8; 32];
        let mut init_secret = [0u8; 32];
        let derive_res = (|| -> Nt98Result<()> {
            Self::derive_secret(&epoch_secret, "sender data", &mut sender_data_secret)?;
            Self::derive_secret(&epoch_secret, "encryption", &mut encryption_secret)?;
            Self::derive_secret(&epoch_secret, "exporter", &mut exporter_secret)?;
            Self::derive_secret(&epoch_secret, "confirm", &mut confirmation_key)?;
            Self::derive_secret(&epoch_secret, "init", &mut init_secret)?;
            Ok(())
        })();
        epoch_secret.zeroize();
        derive_res?;

        let schedule = EpochKeySchedule {
            sender_data_secret,
            encryption_secret,
            exporter_secret,
            confirmation_key,
            init_secret,
        };
        let expected_tag = Self::hmac_sha256(&schedule.confirmation_key, &transcript_hash)?;
        let wire_tag = Self::decode_hex_32(&welcome.confirmation_tag_hex)?;
        if !Self::ct_eq_32(&expected_tag, &wire_tag) {
            return Err(Nt98Error::Crypto(
                "Welcome confirmation_tag verification failed".into(),
            ));
        }

        let mut sender_ratchets = HashMap::with_capacity(leaves.len());
        for &leaf_idx in leaves.keys() {
            sender_ratchets.insert(
                leaf_idx,
                Self::derive_leaf_secret_ratchet(&schedule.encryption_secret, leaf_idx)?,
            );
        }

        let group = MlsChannelGroup {
            channel_id: welcome.channel_id.clone(),
            cipher_suite: welcome.cipher_suite,
            epoch: welcome.epoch,
            local_group_leaf_index: welcome.recipient_leaf_index,
            ratchet_leaf_count: welcome.ratchet_leaf_count,
            ratchet_nodes: welcome.ratchet_nodes.clone(),
            local_node_privs,
            tree_hash: computed_tree_hash,
            confirmed_transcript_hash: transcript_hash,
            group_context_hash: context_hash,
            leaves,
            role_policy,
            acl: welcome.acl.clone(),
            schedule,
            sender_ratchets,
        };
        self.groups.insert(welcome.channel_id.clone(), group);
        self.group_summary(&welcome.channel_id)
    }

    /// Decrypts and authenticates an inbound [`MlsApplicationFrame`] using the local
    /// group state's `encryption_secret`, `group_context_hash`, and pinned sender leaf key.
    pub fn decrypt_application_frame(&self, frame: &MlsApplicationFrame) -> Nt98Result<String> {
        let group = self
            .groups
            .get(&frame.channel_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("MLS group `{}` not active", frame.channel_id)))?;
        let sender = group.leaves.get(&frame.sender_leaf).ok_or_else(|| {
            Nt98Error::PermissionDenied(format!(
                "Sender leaf {} is not an active member of `{}`",
                frame.sender_leaf, frame.channel_id
            ))
        })?;
        let sender_vk = VerifyingKey::from_bytes(&sender.verifying_key_bytes)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid sender Ed25519 key: {e}")))?;
        Self::decrypt_application_frame_with_epoch_secret(
            &group.schedule.encryption_secret,
            &group.group_context_hash,
            &sender_vk,
            group.epoch,
            frame,
        )
    }
}

/// Formats a millisecond UNIX timestamp strictly as single-checkmark `"✓ HH:MM:SS"` (UTC).
#[inline]
pub fn format_single_checkmark_timestamp(timestamp_ms: u64) -> String {
    let total_secs = (timestamp_ms / 1_000) % 86_400;
    let hours = total_secs / 3_600;
    let minutes = (total_secs % 3_600) / 60;
    let seconds = total_secs % 60;
    format!("✓ {hours:02}:{minutes:02}:{seconds:02}")
}

/// Zero-dependency lowercase hex encoder.
pub(crate) fn encode_hex(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

/// Zero-dependency hex decoder.
pub(crate) fn decode_hex(hex_str: &str) -> Nt98Result<Vec<u8>> {
    if hex_str.len() % 2 != 0 {
        return Err(Nt98Error::Crypto("Odd-length hex string".into()));
    }
    let bytes = hex_str.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let nibble = |c: u8| -> Nt98Result<u8> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err(Nt98Error::Crypto(format!("Invalid hex character `{}`", c as char))),
        }
    };
    let mut i = 0;
    while i < bytes.len() {
        let hi = nibble(bytes[i])?;
        let lo = nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_treekem_logarithmic_scaling() {
        assert_eq!(MlsEngine::treekem_direct_path_len(1), 0);
        assert_eq!(MlsEngine::treekem_direct_path_len(2), 1);
        assert_eq!(MlsEngine::treekem_direct_path_len(8), 3);
        assert_eq!(MlsEngine::treekem_direct_path_len(1_024), 10);
        assert_eq!(MlsEngine::treekem_direct_path_len(10_000), 14);
    }

    #[test]
    fn test_canonical_mls_exporters_rotate_across_epochs() {
        let mut engine = MlsEngine::new(0, "operator").expect("engine init");
        let (e1, sframe_1) = engine.export_sframe_base_secret("general").unwrap();
        let (_, ks_1) = engine.export_keystroke_datagram_key("general").unwrap();
        let (_, p2p_1) = engine.export_p2p_swarm_secret("general", "xfer-100gb").unwrap();
        let (_, route_1) = engine.export_blind_routing_tag("general").unwrap();
        assert_eq!(e1, 1);
        assert_ne!(sframe_1, ks_1);
        assert_ne!(ks_1, p2p_1);

        let e2 = engine.rotate_epoch("general").unwrap();
        assert_eq!(e2, 2);

        let (_, sframe_2) = engine.export_sframe_base_secret("general").unwrap();
        let (_, ks_2) = engine.export_keystroke_datagram_key("general").unwrap();
        let (_, route_2) = engine.export_blind_routing_tag("general").unwrap();
        assert_ne!(sframe_1, sframe_2);
        assert_ne!(ks_1, ks_2);
        assert_ne!(route_1, route_2);
    }

    #[test]
    fn test_role_acl_blocks_spectator_writes() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        engine
            .add_or_update_member("general", 7, "lurker", ChannelRole::SpectatorReadOnly, [7u8; 32])
            .expect("add spectator");

        let denied = engine.verify_leaf_permission("general", 7, PermissionFlags::SEND_MESSAGE);
        assert!(matches!(denied, Err(Nt98Error::PermissionDenied(_))));
    }

    #[test]
    fn test_application_frame_roundtrip_and_single_check_receipt() {
        let mut engine = MlsEngine::new(0, "cypher").expect("engine init");
        let frame = engine
            .encrypt_application_message("general", "zero-copy hardware encode ready", 1_765_021_929_000)
            .expect("encrypt frame");
        assert_eq!(frame.generation, 0);

        let group = engine.groups.get("general").unwrap();
        let enc_secret = group.schedule.encryption_secret;
        let ctx_hash = group.group_context_hash;
        let vk = engine.verifying_key;

        let recovered = MlsEngine::decrypt_application_frame_with_epoch_secret(
            &enc_secret,
            &ctx_hash,
            &vk,
            frame.mls_epoch,
            &frame,
        )
        .expect("decrypt frame");
        assert_eq!(recovered, "zero-copy hardware encode ready");

        // Suspended WebView MUST NOT emit a read receipt.
        assert!(engine
            .sign_viewport_render_receipt(&frame.channel_id, &frame.message_id, 1_765_021_934_000, true, true, 9_500)
            .is_err());

        // Sub-threshold IntersectionObserver (< 0.85) MUST NOT emit a read receipt.
        assert!(engine
            .sign_viewport_render_receipt(&frame.channel_id, &frame.message_id, 1_765_021_934_000, true, false, 5_000)
            .is_err());

        // Visible + >= 0.85 intersection emits strictly single-checkmark `✓ HH:MM:SS`.
        let receipt = engine
            .sign_viewport_render_receipt(&frame.channel_id, &frame.message_id, 1_765_021_934_000, true, false, 9_200)
            .expect("sign receipt");
        assert!(receipt.display_badge.starts_with("✓ "));
        assert!(!receipt.display_badge.starts_with("✓✓"));
        MlsEngine::verify_viewport_render_receipt(&receipt, &engine.local_verifying_key_bytes())
            .expect("verify receipt");
    }

    #[test]
    fn test_phase1_unprivileged_kick_escalation_lock_denied() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        engine.add_or_update_member("general", 3, "mod", ChannelRole::Moderator, [3u8; 32]).unwrap();
        engine.add_or_update_member("general", 4, "alice", ChannelRole::Member, [4u8; 32]).unwrap();
        engine.add_or_update_member("general", 5, "bob", ChannelRole::Member, [5u8; 32]).unwrap();
        let epoch = engine.current_epoch("general").unwrap();

        // Unprivileged member: kick, escalate, lock => deterministic PermissionDenied, no epoch change.
        assert!(matches!(engine.remove_member_as("general", 4, 5), Err(Nt98Error::PermissionDenied(_))));
        assert!(matches!(
            engine.set_member_role_as("general", 4, 4, ChannelRole::Admin),
            Err(Nt98Error::PermissionDenied(_))
        ));
        assert!(matches!(engine.set_channel_locked_as("general", 4, true), Err(Nt98Error::PermissionDenied(_))));
        assert_eq!(engine.current_epoch("general").unwrap(), epoch);

        // Moderator may lock + kick a Member, but not the Owner.
        engine.set_channel_locked_as("general", 3, true).unwrap();
        assert!(engine.is_channel_locked("general").unwrap());
        assert!(matches!(engine.remove_member_as("general", 3, 0), Err(Nt98Error::PermissionDenied(_))));
        let e2 = engine.remove_member_as("general", 3, 5).unwrap();
        assert!(e2 > epoch);
        assert_eq!(engine.group_summary("general").unwrap().leaf_count, 3);

        // Signed ACL chain stays valid and bound to the GroupContext.
        let acl = engine.acl_extension("general").unwrap();
        assert!(acl.entry(5).is_none());
        acl.verify_signature(&engine.local_verifying_key_bytes()).unwrap();
        engine.verify_leaf_permission("general", 0, PermissionFlags::SEND_MESSAGE).unwrap();
    }

    #[test]
    fn test_phase1_channel_lock_blocks_member_writes_only() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        engine.set_channel_locked_as("general", 0, true).unwrap();
        // Local leaf is Owner => still allowed to write while locked.
        engine.encrypt_application_message("general", "mod-only announcement", 1_000).unwrap();
        engine.set_channel_locked_as("general", 0, false).unwrap();
        assert!(!engine.is_channel_locked("general").unwrap());
    }

    #[test]
    fn test_phase1_kick_rekeys_epoch_secrets() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        engine.add_or_update_member("general", 9, "eve", ChannelRole::Member, [9u8; 32]).unwrap();
        let (_, before) = engine.export_keystroke_datagram_key("general").unwrap();
        engine.remove_member_as("general", 0, 9).unwrap();
        let (_, after) = engine.export_keystroke_datagram_key("general").unwrap();
        assert_ne!(before, after);
        assert!(!engine.groups.get("general").unwrap().sender_ratchets.contains_key(&9));
    }

    #[test]
    fn test_decrypt_rejects_excessive_generation_skip() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        let mut frame = engine
            .encrypt_application_message("general", "hello", 1_000)
            .unwrap();
        let (epoch_secret, group_ctx, vk) = {
            let g = engine.groups.get("general").unwrap();
            (
                g.schedule.encryption_secret,
                g.group_context_hash,
                engine.signing_key.verifying_key(),
            )
        };
        frame.generation = MAX_SKIPPED_GENERATIONS + 1;
        let err = MlsEngine::decrypt_application_frame_with_epoch_secret(
            &epoch_secret,
            &group_ctx,
            &vk,
            frame.mls_epoch,
            &frame,
        )
        .unwrap_err();
        assert!(matches!(err, Nt98Error::Crypto(_)));
    }

    #[test]
    fn test_tree_hash_commits_to_leaf_role_and_acl_version_monotonicity() {
        let mut engine = MlsEngine::new(0, "owner").expect("engine init");
        engine
            .add_or_update_member("general", 4, "alice", ChannelRole::Member, [4u8; 32])
            .unwrap();
        let before = engine.groups.get("general").unwrap().tree_hash;
        engine
            .set_member_role_as("general", 0, 4, ChannelRole::Moderator)
            .unwrap();
        let after = engine.groups.get("general").unwrap().tree_hash;
        assert_ne!(before, after);

        // Regressing ACL policy_version below role_policy.policy_version fails closed.
        engine.groups.get_mut("general").unwrap().acl.policy_version = 0;
        assert!(matches!(
            engine.verify_leaf_permission("general", 0, PermissionFlags::SEND_MESSAGE),
            Err(Nt98Error::PermissionDenied(_))
        ));
    }

    #[test]
    fn test_treekem_ten_member_add_welcome_update_and_kick_forward_exclusion() {
        let ch = "treekem-zero-trust";
        let mut peers: Vec<MlsEngine> = (0..10)
            .map(|i| MlsEngine::new(0, format!("member-{i}")).expect("init peer"))
            .collect();
        peers[0].ensure_channel_group(ch).expect("genesis group");

        // 1. Add members 1..9 via signed KeyPackages + HPKE Welcome bundles, with
        //    moderators at leaves 1 & 2 and members at leaves 3..9.
        for idx in 1..10 {
            let role = if idx <= 2 {
                ChannelRole::Moderator
            } else {
                ChannelRole::Member
            };
            let kp = peers[idx]
                .issue_treekem_key_package(1_765_000_000_000 + idx as u64)
                .expect("issue kp");
            // Alternate committers among Owner (0) and Moderator (1) once 1 has joined.
            let committer_idx = if idx > 2 && (idx % 2 == 1) { 1 } else { 0 };
            let (commit, welcomes) = peers[committer_idx]
                .create_treekem_commit(
                    ch,
                    vec![TreeKemProposalV1::Add {
                        leaf_index: None,
                        key_package: kp,
                        role,
                    }],
                    1_765_000_010_000 + idx as u64,
                )
                .expect("create add commit");
            assert_eq!(welcomes.len(), 1);

            for existing in 0..idx {
                if existing == committer_idx {
                    continue;
                }
                let removed = peers[existing]
                    .apply_treekem_commit(&commit)
                    .expect("apply add commit");
                assert!(!removed);
            }
            peers[idx]
                .join_from_treekem_welcome(&welcomes[0])
                .expect("join from welcome");

            // All active peers 0..=idx must agree on exact MLS-Exporter secrets!
            let (exp_epoch, ref_sframe) = peers[0].export_sframe_base_secret(ch).unwrap();
            let (_, ref_ks) = peers[0].export_keystroke_datagram_key(ch).unwrap();
            let (_, ref_route) = peers[0].export_blind_routing_tag(ch).unwrap();
            for p in 1..=idx {
                assert_eq!(peers[p].export_sframe_base_secret(ch).unwrap(), (exp_epoch, ref_sframe));
                assert_eq!(peers[p].export_keystroke_datagram_key(ch).unwrap(), (exp_epoch, ref_ks));
                assert_eq!(peers[p].export_blind_routing_tag(ch).unwrap(), (exp_epoch, ref_route));
            }
        }

        // 2. Have Moderator-2 commit an Update so interior ancestor X25519 private keys
        //    are actively populated across member-5's direct path up to the root!
        {
            let (upd_commit, upd_welcomes) = peers[2]
                .create_treekem_commit(ch, vec![TreeKemProposalV1::Update], 1_765_000_050_000)
                .expect("mod-2 update commit");
            assert!(upd_welcomes.is_empty());
            for i in 0..10 {
                if i == 2 {
                    continue;
                }
                assert!(!peers[i].apply_treekem_commit(&upd_commit).unwrap());
            }
        }

        // Snapshot EVERY X25519 private key member-5 possesses right before being kicked
        // (its leaf X25519 private key + every cached ancestor X25519 private key!).
        let stolen_member5_privs: Vec<[u8; 32]> = peers[5]
            .groups
            .get(ch)
            .unwrap()
            .local_node_privs
            .values()
            .map(|z| z.0)
            .collect();
        assert!(
            stolen_member5_privs.len() >= 2,
            "member-5 holds leaf + ancestor private keys before kick"
        );
        let pre_kick_sframe = peers[0].export_sframe_base_secret(ch).unwrap().1;
        let pre_kick_enc_secret = peers[5].groups.get(ch).unwrap().schedule.encryption_secret;
        let pre_kick_ctx_hash = peers[5].groups.get(ch).unwrap().group_context_hash;

        // 3. Owner (0) kicks member-5 via TreeKemProposalV1::Remove!
        let (kick_commit, kick_welcomes) = peers[0]
            .create_treekem_commit(
                ch,
                vec![TreeKemProposalV1::Remove {
                    removed_leaf_index: None,
                    removed_handle: "member-5".to_string(),
                }],
                1_765_000_099_000,
            )
            .expect("owner kick member-5");
        assert!(kick_welcomes.is_empty());

        // 4. Honest apply on member-5 returns `was_removed == true` and purges local group secrets.
        let was_removed = peers[5]
            .apply_treekem_commit(&kick_commit)
            .expect("apply kick on member-5");
        assert!(was_removed);
        assert!(peers[5].export_sframe_base_secret(ch).is_err());

        // 5. ADVERSARIAL PROOF: Even if member-5 retained ALL historical X25519 private keys
        //    (`stolen_member5_privs`) and brute-forces `hpke_open_base` against EVERY ciphertext
        //    in `kick_commit.update_path` with the exact valid HPKE `info` and `aad`,
        //    ZERO ciphertexts decrypt!
        let kick_ctx_hash = MlsEngine::decode_hex_32(&kick_commit.group_context_hash_hex).unwrap();
        let hpke_info = MlsEngine::build_update_path_hpke_info(ch, &kick_ctx_hash);

        // Control check: surviving sibling member-4's leaf private key DOES decrypt its co-path node!
        let m4_privs: Vec<[u8; 32]> = peers[4]
            .groups
            .get(ch)
            .unwrap()
            .local_node_privs
            .values()
            .map(|z| z.0)
            .collect();
        let mut m4_decrypted = 0usize;
        for up_node in &kick_commit.update_path {
            for ct_entry in &up_node.encrypted_path_secrets {
                let enc = MlsEngine::decode_hex_32(&ct_entry.hpke_enc_hex).unwrap();
                let ct = decode_hex(&ct_entry.ciphertext_hex).unwrap();
                let aad = MlsEngine::build_update_path_hpke_aad(
                    ch,
                    kick_commit.epoch,
                    up_node.parent_node_index,
                    ct_entry.target_node_index,
                );
                for sk in &m4_privs {
                    if MlsEngine::hpke_open_base(&enc, sk, &hpke_info, &aad, &ct).is_ok() {
                        m4_decrypted += 1;
                    }
                }
            }
        }
        assert_eq!(m4_decrypted, 1, "surviving sibling member-4 decrypts its co-path node");

        // Adversarial brute-force by kicked member-5: MUST be 0!
        let mut evicted_decrypted = 0usize;
        for up_node in &kick_commit.update_path {
            for ct_entry in &up_node.encrypted_path_secrets {
                let enc = MlsEngine::decode_hex_32(&ct_entry.hpke_enc_hex).unwrap();
                let ct = decode_hex(&ct_entry.ciphertext_hex).unwrap();
                let aad = MlsEngine::build_update_path_hpke_aad(
                    ch,
                    kick_commit.epoch,
                    up_node.parent_node_index,
                    ct_entry.target_node_index,
                );
                for sk in &stolen_member5_privs {
                    if MlsEngine::hpke_open_base(&enc, sk, &hpke_info, &aad, &ct).is_ok() {
                        evicted_decrypted += 1;
                    }
                }
            }
        }
        assert_eq!(
            evicted_decrypted, 0,
            "Kicked member-5 MUST NOT decrypt ANY UpdatePath node in epoch + 1"
        );

        // 6. All 8 non-committer survivors apply `kick_commit`, converge on identical epoch + 1
        //    exporters (strictly rotated from pre_kick_sframe), and decrypt epoch + 1 messages,
        //    while member-5's pre-kick secrets fail to decrypt epoch + 1 application frames!
        let (post_epoch, post_sframe) = peers[0].export_sframe_base_secret(ch).unwrap();
        assert_ne!(post_sframe, pre_kick_sframe);
        for survivor in (1..10).filter(|&i| i != 5) {
            let rem = peers[survivor].apply_treekem_commit(&kick_commit).unwrap();
            assert!(!rem);
            assert_eq!(
                peers[survivor].export_sframe_base_secret(ch).unwrap(),
                (post_epoch, post_sframe)
            );
        }

        let post_kick_frame = peers[4]
            .encrypt_application_message(ch, "post-kick forward-excluded payload", 1_765_000_120_000)
            .expect("member-4 encrypt post-kick msg");
        assert_eq!(
            peers[0].decrypt_application_frame(&post_kick_frame).unwrap(),
            "post-kick forward-excluded payload"
        );
        assert_eq!(
            peers[9].decrypt_application_frame(&post_kick_frame).unwrap(),
            "post-kick forward-excluded payload"
        );
        let m4_vk = VerifyingKey::from_bytes(&peers[4].local_verifying_key_bytes()).unwrap();
        assert!(MlsEngine::decrypt_application_frame_with_epoch_secret(
            &pre_kick_enc_secret,
            &pre_kick_ctx_hash,
            &m4_vk,
            post_kick_frame.mls_epoch,
            &post_kick_frame,
        )
        .is_err());
    }

    #[test]
    fn test_treekem_two_member_kick_and_unprivileged_remove_rejected() {
        let ch = "treekem-pair-guard";
        let mut owner = MlsEngine::new(0, "owner").unwrap();
        let mut alice = MlsEngine::new(0, "alice").unwrap();
        let mut bob = MlsEngine::new(0, "bob").unwrap();
        owner.ensure_channel_group(ch).unwrap();

        {
            let kp_alice = alice.issue_treekem_key_package(100).unwrap();
            let (_, w_alice) = owner
                .create_treekem_commit(
                    ch,
                    vec![TreeKemProposalV1::Add {
                        leaf_index: None,
                        key_package: kp_alice,
                        role: ChannelRole::Member,
                    }],
                    110,
                )
                .unwrap();
            alice.join_from_treekem_welcome(&w_alice[0]).unwrap();

            let kp_bob = bob.issue_treekem_key_package(200).unwrap();
            let (c_bob, w_bob) = owner
                .create_treekem_commit(
                    ch,
                    vec![TreeKemProposalV1::Add {
                        leaf_index: None,
                        key_package: kp_bob,
                        role: ChannelRole::Member,
                    }],
                    210,
                )
                .unwrap();
            assert!(!alice.apply_treekem_commit(&c_bob).unwrap());
            bob.join_from_treekem_welcome(&w_bob[0]).unwrap();
        }

        // Unprivileged Member (`alice`) attempting to kick `bob` via TreeKEM Commit is denied!
        let unpriv_kick = alice.create_treekem_commit(
            ch,
            vec![TreeKemProposalV1::Remove {
                removed_leaf_index: None,
                removed_handle: "bob".into(),
            }],
            300,
        );
        assert!(matches!(unpriv_kick, Err(Nt98Error::PermissionDenied(_))));

        // Tampered Commit signature is rejected fail-closed!
        let (mut valid_kick, _) = owner
            .create_treekem_commit(
                ch,
                vec![TreeKemProposalV1::Remove {
                    removed_leaf_index: None,
                    removed_handle: "bob".into(),
                }],
                400,
            )
            .unwrap();
        let orig_sig = valid_kick.signature_hex.clone();
        valid_kick.signature_hex = "00".repeat(64);
        assert!(alice.apply_treekem_commit(&valid_kick).is_err());
        valid_kick.signature_hex = orig_sig;

        assert!(!alice.apply_treekem_commit(&valid_kick).unwrap());
        assert!(bob.apply_treekem_commit(&valid_kick).unwrap());
    }
}
