//! Signed `nt98_acl_tree` (`0xF998`) MLS `GroupContextExtensions` RBAC engine.
//!
//! A multi-tenant NT98 workspace is an MLS group whose `GroupContext` carries a
//! custom extension of type [`NT98_ACL_TREE_EXTENSION_TYPE`] (`0xF998`). The extension
//! is an [`AclExtensionV1`]: a canonical, versioned `leaf_index -> (ServerRole, grants,
//! denies)` table, signed with the Ed25519 leaf key of the member that authored the
//! commit. Every receiving client re-verifies that signature and then re-checks the
//! committer's *effective* [`PermissionBits`] against the [`CommitAction`] it proposes.
//! Unprivileged members therefore cannot kick, escalate, or lock a channel even with a
//! modified client: honest peers deterministically reject the commit with
//! [`Nt98Error::PermissionDenied`].

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};

use crate::error::{Nt98Error, Nt98Result};

/// MLS `ExtensionType` code point of the signed NT98 ACL tree (`nt98_acl_tree`).
pub const NT98_ACL_TREE_EXTENSION_TYPE: u16 = 0xF998;

/// Wire version of [`AclExtensionV1`].
pub const ACL_EXTENSION_VERSION: u8 = 1;

const ACL_SIGN_DOMAIN: &[u8] = b"NT98-ACL-TREE-EXT-V1";

/// Hierarchical server role. Higher [`ServerRole::rank`] strictly dominates lower ranks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[repr(u8)]
pub enum ServerRole {
    Member = 0,
    Speaker = 1,
    ChannelMod = 2,
    Admin = 3,
    ServerOwner = 4,
}

impl ServerRole {
    /// Numeric dominance rank (`Member = 0` .. `ServerOwner = 4`).
    #[inline]
    pub const fn rank(self) -> u8 {
        self as u8
    }

    /// Decodes a wire role byte.
    pub fn from_u8(v: u8) -> Nt98Result<Self> {
        Ok(match v {
            0 => Self::Member,
            1 => Self::Speaker,
            2 => Self::ChannelMod,
            3 => Self::Admin,
            4 => Self::ServerOwner,
            other => {
                return Err(Nt98Error::Crypto(format!("Unknown ServerRole byte {other}")))
            }
        })
    }

    /// Baseline permission set granted by the role before per-leaf grants/denies.
    pub const fn default_permissions(self) -> PermissionBits {
        use PermissionBits as P;
        let member = P::SEND_MESSAGE | P::SEND_KEYSTROKE | P::OFFER_P2P_SWARM;
        let speaker = member | P::SPEAK | P::STREAM_MEDIA;
        let moderator = speaker | P::ADD_MEMBER | P::REMOVE_MEMBER | P::LOCK_CHANNEL | P::ROTATE_EPOCH;
        let admin = moderator | P::MANAGE_ROLES;
        let owner = admin | P::EDIT_ACL;
        PermissionBits(match self {
            Self::Member => member,
            Self::Speaker => speaker,
            Self::ChannelMod => moderator,
            Self::Admin => admin,
            Self::ServerOwner => owner,
        })
    }
}

/// Granular capability bitmask (`u32`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct PermissionBits(pub u32);

impl PermissionBits {
    pub const SEND_MESSAGE: u32 = 1 << 0;
    pub const SEND_KEYSTROKE: u32 = 1 << 1;
    pub const SPEAK: u32 = 1 << 2;
    pub const STREAM_MEDIA: u32 = 1 << 3;
    pub const OFFER_P2P_SWARM: u32 = 1 << 4;
    pub const ADD_MEMBER: u32 = 1 << 5;
    /// MLS `Remove` proposal (kick).
    pub const REMOVE_MEMBER: u32 = 1 << 6;
    pub const LOCK_CHANNEL: u32 = 1 << 7;
    pub const ROTATE_EPOCH: u32 = 1 << 8;
    /// Promote / demote members strictly below the committer's own rank.
    pub const MANAGE_ROLES: u32 = 1 << 9;
    /// Replace the whole ACL tree (workspace owner only).
    pub const EDIT_ACL: u32 = 1 << 10;

    /// Every "write" capability a read-only spectator must not hold.
    pub const ALL_WRITE: u32 = Self::SEND_MESSAGE
        | Self::SEND_KEYSTROKE
        | Self::SPEAK
        | Self::STREAM_MEDIA
        | Self::OFFER_P2P_SWARM;

    #[inline]
    pub const fn contains(self, flag: u32) -> bool {
        (self.0 & flag) == flag
    }
}

/// One signed ACL row: role plus optional per-leaf grant/deny overrides.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AclEntry {
    pub leaf_index: u32,
    pub role: ServerRole,
    pub extra_grant: u32,
    pub extra_deny: u32,
}

impl AclEntry {
    pub fn new(leaf_index: u32, role: ServerRole) -> Self {
        Self { leaf_index, role, extra_grant: 0, extra_deny: 0 }
    }

    /// Effective permissions = `(role defaults | grants) & !denies`.
    #[inline]
    pub fn effective_permissions(&self) -> PermissionBits {
        PermissionBits((self.role.default_permissions().0 | self.extra_grant) & !self.extra_deny)
    }
}

/// The signed `nt98_acl_tree` (`0xF998`) `GroupContextExtensions` payload.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AclExtensionV1 {
    pub version: u8,
    pub channel_id: String,
    /// Strictly monotonic policy version (replay / rollback protection).
    pub policy_version: u64,
    /// Leaf whose Ed25519 key produced [`Self::signature`].
    pub signer_leaf: u32,
    pub channel_locked: bool,
    /// Sorted by `leaf_index`, unique.
    pub entries: Vec<AclEntry>,
    /// 64-byte Ed25519 signature over [`Self::signing_payload`].
    pub signature: Vec<u8>,
}

/// An MLS proposal/commit action subject to RBAC authorization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitAction {
    AddMember { target_leaf: u32, role: ServerRole },
    /// MLS `Remove` (kick).
    RemoveMember { target_leaf: u32 },
    SetRole { target_leaf: u32, new_role: ServerRole },
    LockChannel { locked: bool },
    RotateEpoch,
    /// Wholesale ACL replacement.
    ReplaceAcl,
}

impl AclExtensionV1 {
    /// Builds, canonicalizes and signs a fresh ACL extension.
    pub fn new_signed(
        channel_id: &str,
        policy_version: u64,
        signer_leaf: u32,
        channel_locked: bool,
        mut entries: Vec<AclEntry>,
        signer: &SigningKey,
    ) -> Self {
        entries.sort_by_key(|e| e.leaf_index);
        entries.dedup_by_key(|e| e.leaf_index);
        let mut ext = Self {
            version: ACL_EXTENSION_VERSION,
            channel_id: channel_id.to_string(),
            policy_version,
            signer_leaf,
            channel_locked,
            entries,
            signature: Vec::new(),
        };
        ext.signature = signer.sign(&ext.signing_payload()).to_bytes().to_vec();
        ext
    }

    /// Canonical byte string covered by the Ed25519 signature.
    pub fn signing_payload(&self) -> Vec<u8> {
        let mut buf = Vec::with_capacity(64 + self.channel_id.len() + self.entries.len() * 13);
        buf.extend_from_slice(ACL_SIGN_DOMAIN);
        buf.extend_from_slice(&NT98_ACL_TREE_EXTENSION_TYPE.to_be_bytes());
        buf.push(self.version);
        buf.extend_from_slice(&(self.channel_id.len() as u16).to_be_bytes());
        buf.extend_from_slice(self.channel_id.as_bytes());
        buf.extend_from_slice(&self.policy_version.to_be_bytes());
        buf.extend_from_slice(&self.signer_leaf.to_be_bytes());
        buf.push(self.channel_locked as u8);
        buf.extend_from_slice(&(self.entries.len() as u32).to_be_bytes());
        for e in &self.entries {
            buf.extend_from_slice(&e.leaf_index.to_be_bytes());
            buf.push(e.role.rank());
            buf.extend_from_slice(&e.extra_grant.to_be_bytes());
            buf.extend_from_slice(&e.extra_deny.to_be_bytes());
        }
        buf
    }

    pub fn entry(&self, leaf_index: u32) -> Option<&AclEntry> {
        self.entries
            .binary_search_by_key(&leaf_index, |e| e.leaf_index)
            .ok()
            .map(|i| &self.entries[i])
    }

    pub fn role_of(&self, leaf_index: u32) -> Option<ServerRole> {
        self.entry(leaf_index).map(|e| e.role)
    }

    /// Effective permissions of `leaf_index` (`None` when not an ACL member).
    pub fn permissions_of(&self, leaf_index: u32) -> Option<PermissionBits> {
        self.entry(leaf_index).map(AclEntry::effective_permissions)
    }

    /// Verifies the Ed25519 signature, structural canonicity, and that the signer holds at
    /// least `ChannelMod` rank (an unprivileged member can never author an ACL).
    pub fn verify_signature(&self, signer_verifying_key: &[u8; 32]) -> Nt98Result<()> {
        let deny = |m: &str| Nt98Error::PermissionDenied(format!("nt98_acl_tree 0xF998: {m}"));
        if self.version != ACL_EXTENSION_VERSION {
            return Err(deny("unsupported AclExtension version"));
        }
        if self.entries.windows(2).any(|w| w[0].leaf_index >= w[1].leaf_index) {
            return Err(deny("entries are not strictly sorted/unique"));
        }
        let signer_entry = self
            .entry(self.signer_leaf)
            .ok_or_else(|| deny("signer leaf is not in the ACL tree"))?;
        if signer_entry.role.rank() < ServerRole::ChannelMod.rank() {
            return Err(deny("signer lacks privileged rank to author an ACL"));
        }
        let vk = VerifyingKey::from_bytes(signer_verifying_key)
            .map_err(|e| Nt98Error::Crypto(format!("Invalid ACL signer Ed25519 key: {e}")))?;
        let sig_arr: [u8; 64] = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| deny("malformed 64-byte signature"))?;
        vk.verify(&self.signing_payload(), &Signature::from_bytes(&sig_arr))
            .map_err(|_| deny("Ed25519 signature invalid"))
    }

    /// Authorizes `action` by `committer_leaf` and returns the successor ACL (version + 1),
    /// signed by `committer_key`. The current ACL must verify under `current_signer_vk`.
    pub fn apply_authorized_commit(
        &self,
        current_signer_vk: &[u8; 32],
        committer_leaf: u32,
        committer_key: &SigningKey,
        action: CommitAction,
    ) -> Nt98Result<Self> {
        verify_commit_authorization(self, current_signer_vk, committer_leaf, &action)?;
        let mut entries = self.entries.clone();
        let mut locked = self.channel_locked;
        match action {
            CommitAction::AddMember { target_leaf, role } => {
                entries.push(AclEntry::new(target_leaf, role));
            }
            CommitAction::RemoveMember { target_leaf } => {
                entries.retain(|e| e.leaf_index != target_leaf);
            }
            CommitAction::SetRole { target_leaf, new_role } => {
                if let Some(e) = entries.iter_mut().find(|e| e.leaf_index == target_leaf) {
                    e.role = new_role;
                }
            }
            CommitAction::LockChannel { locked: l } => locked = l,
            CommitAction::RotateEpoch | CommitAction::ReplaceAcl => {}
        }
        Ok(Self::new_signed(
            &self.channel_id,
            self.policy_version + 1,
            committer_leaf,
            locked,
            entries,
            committer_key,
        ))
    }
}

/// Verifies the signed ACL and checks that `committer_leaf` may perform `action`.
///
/// Returns `Err(Nt98Error::PermissionDenied(..))` deterministically for any unauthorized
/// kick (`Remove`), role escalation, channel lock, or forged/tampered ACL.
pub fn verify_commit_authorization(
    acl: &AclExtensionV1,
    acl_signer_verifying_key: &[u8; 32],
    committer_leaf: u32,
    action: &CommitAction,
) -> Nt98Result<()> {
    acl.verify_signature(acl_signer_verifying_key)?;

    let committer = acl.entry(committer_leaf).ok_or_else(|| {
        Nt98Error::PermissionDenied(format!("Leaf {committer_leaf} is not a member of the ACL tree"))
    })?;
    let perms = committer.effective_permissions();
    let crank = committer.role.rank();

    let require = |flag: u32, what: &str| -> Nt98Result<()> {
        if perms.contains(flag) {
            Ok(())
        } else {
            Err(Nt98Error::PermissionDenied(format!(
                "Leaf {committer_leaf} ({:?}) lacks {what} (0x{flag:04x})",
                committer.role
            )))
        }
    };
    let dominate = |target_rank: u8, what: &str| -> Nt98Result<()> {
        if crank > target_rank {
            Ok(())
        } else {
            Err(Nt98Error::PermissionDenied(format!(
                "Leaf {committer_leaf} ({:?}) cannot {what} an equal or higher rank",
                committer.role
            )))
        }
    };

    match *action {
        CommitAction::AddMember { target_leaf, role } => {
            require(PermissionBits::ADD_MEMBER, "ADD_MEMBER")?;
            if acl.entry(target_leaf).is_some() {
                return Err(Nt98Error::PermissionDenied(format!(
                    "Leaf {target_leaf} is already in the ACL tree"
                )));
            }
            if role == ServerRole::ServerOwner {
                return Err(Nt98Error::PermissionDenied("ServerOwner cannot be added".into()));
            }
            dominate(role.rank(), "add a member with")
        }
        CommitAction::RemoveMember { target_leaf } => {
            let target = acl.entry(target_leaf).ok_or_else(|| {
                Nt98Error::PermissionDenied(format!("Leaf {target_leaf} is not in the ACL tree"))
            })?;
            if target_leaf == committer_leaf {
                // Self-leave never needs privilege, except the sole ServerOwner.
                return if committer.role == ServerRole::ServerOwner {
                    Err(Nt98Error::PermissionDenied("ServerOwner cannot leave without transfer".into()))
                } else {
                    Ok(())
                };
            }
            require(PermissionBits::REMOVE_MEMBER, "REMOVE_MEMBER (kick)")?;
            dominate(target.role.rank(), "kick")
        }
        CommitAction::SetRole { target_leaf, new_role } => {
            require(PermissionBits::MANAGE_ROLES, "MANAGE_ROLES")?;
            let target = acl.entry(target_leaf).ok_or_else(|| {
                Nt98Error::PermissionDenied(format!("Leaf {target_leaf} is not in the ACL tree"))
            })?;
            if new_role == ServerRole::ServerOwner {
                return Err(Nt98Error::PermissionDenied("Role escalation to ServerOwner denied".into()));
            }
            if target_leaf == committer_leaf {
                // Self-service is demotion only.
                return if new_role.rank() < crank && committer.role != ServerRole::ServerOwner {
                    Ok(())
                } else {
                    Err(Nt98Error::PermissionDenied(format!(
                        "Leaf {committer_leaf} cannot self-escalate or re-role itself to {new_role:?}"
                    )))
                };
            }
            dominate(target.role.rank(), "re-role")?;
            dominate(new_role.rank(), "grant")
        }
        CommitAction::LockChannel { .. } => require(PermissionBits::LOCK_CHANNEL, "LOCK_CHANNEL"),
        CommitAction::RotateEpoch => require(PermissionBits::ROTATE_EPOCH, "ROTATE_EPOCH"),
        CommitAction::ReplaceAcl => require(PermissionBits::EDIT_ACL, "EDIT_ACL"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::OsRng;
    use rand::RngCore;

    fn key() -> SigningKey {
        let mut s = [0u8; 32];
        OsRng.fill_bytes(&mut s);
        SigningKey::from_bytes(&s)
    }

    /// owner=0, admin=1, mod=2, speaker=3, member=4, member=5
    fn fixture() -> (AclExtensionV1, SigningKey, [u8; 32]) {
        let owner = key();
        let vk = owner.verifying_key().to_bytes();
        let entries = vec![
            AclEntry::new(0, ServerRole::ServerOwner),
            AclEntry::new(1, ServerRole::Admin),
            AclEntry::new(2, ServerRole::ChannelMod),
            AclEntry::new(3, ServerRole::Speaker),
            AclEntry::new(4, ServerRole::Member),
            AclEntry::new(5, ServerRole::Member),
        ];
        (AclExtensionV1::new_signed("ws/console/general", 1, 0, false, entries, &owner), owner, vk)
    }

    fn denied<T: std::fmt::Debug>(r: Nt98Result<T>) {
        assert!(matches!(r, Err(Nt98Error::PermissionDenied(_))), "expected PermissionDenied, got {r:?}");
    }

    #[test]
    fn extension_type_is_0xf998() {
        assert_eq!(NT98_ACL_TREE_EXTENSION_TYPE, 0xF998);
    }

    #[test]
    fn member_cannot_kick() {
        let (acl, _, vk) = fixture();
        for committer in [3u32, 4, 5] {
            denied(verify_commit_authorization(&acl, &vk, committer, &CommitAction::RemoveMember { target_leaf: 5 - (committer == 5) as u32 }));
        }
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::RemoveMember { target_leaf: 2 }));
    }

    #[test]
    fn member_cannot_escalate_roles() {
        let (acl, _, vk) = fixture();
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::SetRole { target_leaf: 4, new_role: ServerRole::Admin }));
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::SetRole { target_leaf: 5, new_role: ServerRole::Speaker }));
        // Even a moderator cannot manage roles or self-escalate.
        denied(verify_commit_authorization(&acl, &vk, 2, &CommitAction::SetRole { target_leaf: 2, new_role: ServerRole::Admin }));
        // Admin cannot mint another owner or promote self.
        denied(verify_commit_authorization(&acl, &vk, 1, &CommitAction::SetRole { target_leaf: 4, new_role: ServerRole::ServerOwner }));
        denied(verify_commit_authorization(&acl, &vk, 1, &CommitAction::SetRole { target_leaf: 1, new_role: ServerRole::ServerOwner }));
        // Admin cannot grant Admin (equal rank).
        denied(verify_commit_authorization(&acl, &vk, 1, &CommitAction::SetRole { target_leaf: 4, new_role: ServerRole::Admin }));
    }

    #[test]
    fn member_cannot_lock_channel() {
        let (acl, _, vk) = fixture();
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::LockChannel { locked: true }));
        denied(verify_commit_authorization(&acl, &vk, 3, &CommitAction::LockChannel { locked: true }));
        verify_commit_authorization(&acl, &vk, 2, &CommitAction::LockChannel { locked: true }).unwrap();
    }

    #[test]
    fn privileged_paths_succeed_and_respect_hierarchy() {
        let (acl, _, vk) = fixture();
        // Mod kicks member but not admin/owner/peer-mod.
        verify_commit_authorization(&acl, &vk, 2, &CommitAction::RemoveMember { target_leaf: 4 }).unwrap();
        denied(verify_commit_authorization(&acl, &vk, 2, &CommitAction::RemoveMember { target_leaf: 1 }));
        denied(verify_commit_authorization(&acl, &vk, 1, &CommitAction::RemoveMember { target_leaf: 0 }));
        // Admin promotes member -> mod; owner promotes -> admin.
        verify_commit_authorization(&acl, &vk, 1, &CommitAction::SetRole { target_leaf: 4, new_role: ServerRole::ChannelMod }).unwrap();
        verify_commit_authorization(&acl, &vk, 0, &CommitAction::SetRole { target_leaf: 2, new_role: ServerRole::Admin }).unwrap();
        // Self-leave is always allowed for non-owners.
        verify_commit_authorization(&acl, &vk, 5, &CommitAction::RemoveMember { target_leaf: 5 }).unwrap();
        denied(verify_commit_authorization(&acl, &vk, 0, &CommitAction::RemoveMember { target_leaf: 0 }));
    }

    #[test]
    fn tampered_acl_or_wrong_signer_key_is_rejected() {
        let (mut acl, _, vk) = fixture();
        // Attacker flips leaf 4 to Admin without re-signing.
        acl.entries.iter_mut().find(|e| e.leaf_index == 4).unwrap().role = ServerRole::Admin;
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::RemoveMember { target_leaf: 2 }));

        let (acl2, _, _) = fixture();
        let wrong = key().verifying_key().to_bytes();
        denied(verify_commit_authorization(&acl2, &wrong, 0, &CommitAction::RotateEpoch));
    }

    #[test]
    fn acl_signed_by_unprivileged_member_is_rejected() {
        let rogue = key();
        let entries = vec![AclEntry::new(0, ServerRole::ServerOwner), AclEntry::new(4, ServerRole::Member)];
        let forged = AclExtensionV1::new_signed("c", 9, 4, false, entries, &rogue);
        denied(forged.verify_signature(&rogue.verifying_key().to_bytes()));
    }

    #[test]
    fn per_leaf_grants_and_denies_are_effective() {
        let owner = key();
        let mut spectator = AclEntry::new(7, ServerRole::Member);
        spectator.extra_deny = PermissionBits::ALL_WRITE;
        let mut deputy = AclEntry::new(8, ServerRole::Member);
        deputy.extra_grant = PermissionBits::LOCK_CHANNEL;
        let acl = AclExtensionV1::new_signed(
            "c", 1, 0, false,
            vec![AclEntry::new(0, ServerRole::ServerOwner), spectator, deputy],
            &owner,
        );
        let vk = owner.verifying_key().to_bytes();
        assert!(!acl.permissions_of(7).unwrap().contains(PermissionBits::SEND_MESSAGE));
        verify_commit_authorization(&acl, &vk, 8, &CommitAction::LockChannel { locked: true }).unwrap();
        denied(verify_commit_authorization(&acl, &vk, 7, &CommitAction::LockChannel { locked: true }));
    }

    #[test]
    fn apply_commit_bumps_version_and_chain_verifies() {
        let (acl, owner, vk) = fixture();
        let next = acl
            .apply_authorized_commit(&vk, 0, &owner, CommitAction::RemoveMember { target_leaf: 5 })
            .unwrap();
        assert_eq!(next.policy_version, 2);
        assert!(next.entry(5).is_none());
        next.verify_signature(&vk).unwrap();

        let locked = next
            .apply_authorized_commit(&vk, 0, &owner, CommitAction::LockChannel { locked: true })
            .unwrap();
        assert!(locked.channel_locked);
        assert_eq!(locked.policy_version, 3);

        // Unprivileged apply is refused and never signs anything.
        let attacker = key();
        denied(next.apply_authorized_commit(&vk, 4, &attacker, CommitAction::RemoveMember { target_leaf: 2 }));
    }

    #[test]
    fn add_member_rules() {
        let (acl, _, vk) = fixture();
        verify_commit_authorization(&acl, &vk, 2, &CommitAction::AddMember { target_leaf: 9, role: ServerRole::Member }).unwrap();
        denied(verify_commit_authorization(&acl, &vk, 2, &CommitAction::AddMember { target_leaf: 9, role: ServerRole::Admin }));
        denied(verify_commit_authorization(&acl, &vk, 4, &CommitAction::AddMember { target_leaf: 9, role: ServerRole::Member }));
        denied(verify_commit_authorization(&acl, &vk, 0, &CommitAction::AddMember { target_leaf: 9, role: ServerRole::ServerOwner }));
        denied(verify_commit_authorization(&acl, &vk, 0, &CommitAction::AddMember { target_leaf: 4, role: ServerRole::Member }));
    }

    #[test]
    fn role_byte_roundtrip() {
        for r in [ServerRole::Member, ServerRole::Speaker, ServerRole::ChannelMod, ServerRole::Admin, ServerRole::ServerOwner] {
            assert_eq!(ServerRole::from_u8(r.rank()).unwrap(), r);
        }
        assert!(ServerRole::from_u8(99).is_err());
    }
}
