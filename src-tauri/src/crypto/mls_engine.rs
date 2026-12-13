//! IETF Messaging Layer Security (RFC 9420) Group Engine for NT98 (`nt98-console`).
//!
//! Provides `O(log N)` TreeKEM epoch ratcheting, forward-secret per-sender
//! application message framing, cryptographically signed `GroupContextExtensions`
//! role ACL enforcement, Ed25519-signed [`ViewportRenderReceipt`] (`✓ HH:MM:SS`)
//! read receipts, and deterministic RFC 9420 §8.5 `MLS-Exporter` secret derivation.

use std::collections::HashMap;

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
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

/// Per-channel MLS group state (`GroupContext` + `TreeKEM` leaves + `SecretTree`).
struct MlsChannelGroup {
    channel_id: String,
    cipher_suite: MlsCipherSuite,
    epoch: u64,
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
            self.local_leaf_index,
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
        self.verify_leaf_permission(
            channel_id,
            self.local_leaf_index,
            PermissionFlags::SEND_MESSAGE,
        )?;
        self.verify_not_locked_out(channel_id, self.local_leaf_index)?;

        let local_leaf = self.local_leaf_index;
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
        let display_badge = format_single_checkmark_timestamp(rendered_at_ms);

        let transcript = Self::encode_receipt_transcript(
            channel_id,
            message_id,
            epoch,
            self.local_leaf_index,
            &self.local_handle,
            rendered_at_ms,
        );
        let sig = self.signing_key.sign(&transcript);

        Ok(ViewportRenderReceipt {
            message_id: message_id.to_string(),
            channel_id: channel_id.to_string(),
            mls_epoch: epoch,
            reader_leaf_index: self.local_leaf_index,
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
            signer_leaf: self.local_leaf_index,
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
}
