//! Zero-trust end-to-end cryptographic subsystem for NT98 (`nt98-console`).
//!
//! - [`mls_engine`]: IETF MLS (RFC 9420) `O(log N)` group state machine, role-based
//!   `GroupContext` ACL verification, canonical `MLS-Exporter` secret derivation,
//!   per-generation forward-secret application framing, and Ed25519-authenticated
//!   single-checkmark (`✓`) [`mls_engine::ViewportRenderReceipt`] proofs.
//! - [`rbac`]: signed `nt98_acl_tree` (`0xF998`) `GroupContextExtensions` role/permission
//!   engine (`ServerRole`, `PermissionBits`, `AclExtensionV1`, `verify_commit_authorization`).
//! - [`keystore`]: `ChaCha20Poly1305` page-sealed [`keystore::EncryptedMlsKeystore`] with
//!   single-use `KeyPackage`s, a Workspace -> Console/Voice/DM hierarchy and lazy hydration.
//! - [`sframe_transform`]: IETF SFrame (RFC 9605) per-frame media AEAD transform
//!   with compact variable-length `KID`/`CTR` headers and a 3-epoch `[E, E-1, E-2]`
//!   key ring for glitch-free epoch transitions over untrusted SFUs.

pub mod keystore;
pub mod mls_engine;
pub mod rbac;
pub mod sframe_transform;

pub use mls_engine::{
    ChannelRole, MlsApplicationFrame, MlsCipherSuite, MlsEngine, MlsGroupSummary,
    PermissionFlags, ViewportRenderReceipt, MLS_EXPORTER_BLIND_ROUTING_V1,
    MLS_EXPORTER_KEYSTROKE_DG_V1, MLS_EXPORTER_P2P_SWARM_V1, MLS_EXPORTER_SFRAME_V1,
};
pub use keystore::{EncryptedMlsKeystore, KeyPackage, MasterSecret};
pub use rbac::{AclExtensionV1, CommitAction, PermissionBits, ServerRole, NT98_ACL_TREE_EXTENSION_TYPE};
pub use sframe_transform::{SFrameCipherSuite, SFrameContext, SFrameHeader};
