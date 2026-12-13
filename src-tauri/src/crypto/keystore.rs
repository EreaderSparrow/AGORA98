//! `EncryptedMlsKeystore`: sealed, lazily-hydrated MLS secret storage for NT98.
//!
//! * **Page-level AEAD** – every MLS group (one per channel) lives in its own
//!   `ChaCha20Poly1305` page keyed by `HKDF(master, page_id)` with a fresh random 96-bit
//!   nonce per (re-)seal and `page_id` bound as AAD, so pages cannot be swapped.
//! * **Zeroize-on-drop master** – [`MasterSecret`] and every hydrated [`GroupState`] wipe
//!   their key material when dropped / evicted.
//! * **Single-use `KeyPackage`s** – [`EncryptedMlsKeystore::mint_key_package`] stores the
//!   X25519 init private key in a [`SingleUseSecret`]; consuming it performs the DH and
//!   zeroizes the private bytes *in place* before the slot is discarded.
//! * **Multi-tenant hierarchy** – `Workspace -> Category{Console|Voice|DirectMessage} -> Channel`.
//! * **Lazy hydration** – only [`MAX_HYDRATED_GROUPS`] ratchet trees are decrypted at once
//!   (LRU); all other joined servers stay sealed. [`EncryptedMlsKeystore::resident_bytes_estimate`]
//!   accounts the heap held by the store (sealed pages + hydrated state + metadata) and is
//!   asserted `< 3.4 MB` for 10 joined servers in the tests (an accounting bound, not an OS RSS probe).

use std::collections::{BTreeMap, HashMap, HashSet};

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::{Nt98Error, Nt98Result};

/// Maximum number of simultaneously decrypted (hydrated) ratchet trees.
pub const MAX_HYDRATED_GROUPS: usize = 2;

/// Memory budget for a keystore holding 10 joined servers (`3.4 MiB`).
pub const KEYSTORE_MEMORY_BUDGET_BYTES: usize = (3.4 * 1024.0 * 1024.0) as usize;

const PAGE_AAD_PREFIX: &[u8] = b"NT98-KS-PAGE-V1::";
const META_PAGE_ID: &str = "\u{0}nt98/meta";
const SNAPSHOT_VERSION: u8 = 1;

/// 256-bit keystore master secret, zeroized on drop.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MasterSecret([u8; 32]);

impl MasterSecret {
    pub fn generate() -> Self {
        let mut b = [0u8; 32];
        OsRng.fill_bytes(&mut b);
        Self(b)
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Seals an arbitrary vault payload under a page-scoped HKDF key + fresh 96-bit nonce.
    pub fn seal_vault_blob(&self, page_id: &str, plaintext: &[u8]) -> Nt98Result<SealedPage> {
        seal_page(self, page_id, plaintext)
    }

    /// Authenticates and opens a vault payload sealed with [`MasterSecret::seal_vault_blob`].
    pub fn open_vault_blob(&self, page_id: &str, page: &SealedPage) -> Nt98Result<Zeroizing<Vec<u8>>> {
        open_page(self, page_id, page)
    }

    fn page_key(&self, page_id: &str) -> Zeroizing<[u8; 32]> {
        let hk = Hkdf::<Sha256>::new(Some(b"NT98-KEYSTORE-V1"), &self.0);
        let mut out = Zeroizing::new([0u8; 32]);
        let mut info = Vec::with_capacity(5 + page_id.len());
        info.extend_from_slice(b"page:");
        info.extend_from_slice(page_id.as_bytes());
        hk.expand(&info, &mut *out).expect("32 <= 255*32");
        out
    }
}

impl std::fmt::Debug for MasterSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MasterSecret(<redacted>)")
    }
}

/// An AEAD-sealed keystore page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SealedPage {
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
}

fn seal_page(master: &MasterSecret, page_id: &str, plaintext: &[u8]) -> Nt98Result<SealedPage> {
    let key = master.page_key(page_id);
    let cipher = ChaCha20Poly1305::new_from_slice(&*key)
        .map_err(|e| Nt98Error::Crypto(format!("keystore AEAD key init: {e}")))?;
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut aad = PAGE_AAD_PREFIX.to_vec();
    aad.extend_from_slice(page_id.as_bytes());
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: plaintext, aad: &aad })
        .map_err(|_| Nt98Error::Crypto("keystore page seal failed".into()))?;
    Ok(SealedPage { nonce, ciphertext })
}

fn open_page(master: &MasterSecret, page_id: &str, page: &SealedPage) -> Nt98Result<Zeroizing<Vec<u8>>> {
    let key = master.page_key(page_id);
    let cipher = ChaCha20Poly1305::new_from_slice(&*key)
        .map_err(|e| Nt98Error::Crypto(format!("keystore AEAD key init: {e}")))?;
    let mut aad = PAGE_AAD_PREFIX.to_vec();
    aad.extend_from_slice(page_id.as_bytes());
    cipher
        .decrypt(Nonce::from_slice(&page.nonce), Payload { msg: &page.ciphertext, aad: &aad })
        .map(Zeroizing::new)
        .map_err(|_| Nt98Error::Crypto(format!("keystore page `{}` authentication failed", page_id.escape_default())))
}

// ---------------------------------------------------------------------------
// Workspace -> Category -> Channel hierarchy
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum ChannelKind {
    Console,
    Voice,
    DirectMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ChannelRecord {
    pub channel_id: String,
    pub kind: ChannelKind,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct CategoryRecord {
    pub name: String,
    pub kind: ChannelKind,
    pub channels: Vec<ChannelRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WorkspaceRecord {
    pub workspace_id: String,
    pub display_name: String,
    pub categories: Vec<CategoryRecord>,
}

impl WorkspaceRecord {
    fn has_channel(&self, channel_id: &str) -> bool {
        self.categories.iter().any(|c| c.channels.iter().any(|ch| ch.channel_id == channel_id))
    }

    fn approx_bytes(&self) -> usize {
        64 + self.workspace_id.len()
            + self.display_name.len()
            + self
                .categories
                .iter()
                .map(|c| 48 + c.name.len() + c.channels.iter().map(|ch| 40 + ch.channel_id.len()).sum::<usize>())
                .sum::<usize>()
    }
}

// ---------------------------------------------------------------------------
// Group state (ratchet tree + epoch secret)
// ---------------------------------------------------------------------------

/// Persisted ratchet-tree leaf.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeafRecord {
    pub leaf_index: u32,
    pub role: u8,
    pub handle: String,
    pub verifying_key: [u8; 32],
}

/// Decrypted per-channel MLS state. Secret fields are zeroized on drop.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupState {
    pub epoch: u64,
    pub init_secret: [u8; 32],
    pub group_context_hash: [u8; 32],
    pub leaves: Vec<LeafRecord>,
}

impl Drop for GroupState {
    fn drop(&mut self) {
        self.init_secret.zeroize();
        self.group_context_hash.zeroize();
    }
}

impl std::fmt::Debug for GroupState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GroupState")
            .field("epoch", &self.epoch)
            .field("leaves", &self.leaves.len())
            .field("init_secret", &"<redacted>")
            .finish()
    }
}

impl GroupState {
    fn encode(&self) -> Zeroizing<Vec<u8>> {
        let mut b = Zeroizing::new(Vec::with_capacity(80 + self.leaves.len() * 56));
        b.extend_from_slice(&self.epoch.to_be_bytes());
        b.extend_from_slice(&self.init_secret);
        b.extend_from_slice(&self.group_context_hash);
        b.extend_from_slice(&(self.leaves.len() as u32).to_be_bytes());
        for l in &self.leaves {
            b.extend_from_slice(&l.leaf_index.to_be_bytes());
            b.push(l.role);
            b.extend_from_slice(&l.verifying_key);
            b.extend_from_slice(&(l.handle.len() as u16).to_be_bytes());
            b.extend_from_slice(l.handle.as_bytes());
        }
        b
    }

    fn decode(buf: &[u8]) -> Nt98Result<Self> {
        let bad = || Nt98Error::Crypto("corrupt keystore group page".into());
        let mut pos = 0usize;
        let mut take = |n: usize| -> Nt98Result<&[u8]> {
            let end = pos.checked_add(n).filter(|e| *e <= buf.len()).ok_or_else(bad)?;
            let s = &buf[pos..end];
            pos = end;
            Ok(s)
        };
        let epoch = u64::from_be_bytes(take(8)?.try_into().map_err(|_| bad())?);
        let init_secret: [u8; 32] = take(32)?.try_into().map_err(|_| bad())?;
        let group_context_hash: [u8; 32] = take(32)?.try_into().map_err(|_| bad())?;
        let n = u32::from_be_bytes(take(4)?.try_into().map_err(|_| bad())?) as usize;
        let mut leaves = Vec::with_capacity(n.min(65_536));
        for _ in 0..n {
            let leaf_index = u32::from_be_bytes(take(4)?.try_into().map_err(|_| bad())?);
            let role = take(1)?[0];
            let verifying_key: [u8; 32] = take(32)?.try_into().map_err(|_| bad())?;
            let hl = u16::from_be_bytes(take(2)?.try_into().map_err(|_| bad())?) as usize;
            let handle = String::from_utf8(take(hl)?.to_vec()).map_err(|_| bad())?;
            leaves.push(LeafRecord { leaf_index, role, handle, verifying_key });
        }
        Ok(Self { epoch, init_secret, group_context_hash, leaves })
    }

    fn approx_bytes(&self) -> usize {
        96 + self.leaves.iter().map(|l| 56 + l.handle.len()).sum::<usize>()
    }
}

// ---------------------------------------------------------------------------
// Single-use KeyPackages
// ---------------------------------------------------------------------------

/// Public, signed `KeyPackage` advertised to inviters.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KeyPackage {
    pub key_package_id: [u8; 16],
    pub identity_verifying_key: [u8; 32],
    /// X25519 HPKE-style init public key.
    pub init_public: [u8; 32],
    /// Ed25519 signature over `("NT98-KEYPACKAGE-V1" || id || init_public)`.
    pub signature: Vec<u8>,
}

impl KeyPackage {
    fn signed_payload(id: &[u8; 16], init_public: &[u8; 32]) -> Vec<u8> {
        let mut p = b"NT98-KEYPACKAGE-V1".to_vec();
        p.extend_from_slice(id);
        p.extend_from_slice(init_public);
        p
    }

    pub fn verify(&self) -> Nt98Result<()> {
        let vk = VerifyingKey::from_bytes(&self.identity_verifying_key)
            .map_err(|e| Nt98Error::Crypto(format!("KeyPackage identity key invalid: {e}")))?;
        let sig: [u8; 64] = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| Nt98Error::Crypto("KeyPackage signature malformed".into()))?;
        vk.verify(&Self::signed_payload(&self.key_package_id, &self.init_public), &Signature::from_bytes(&sig))
            .map_err(|_| Nt98Error::Crypto("KeyPackage signature invalid".into()))
    }
}

/// A private key that can be used exactly once, then is wiped in place.
pub struct SingleUseSecret {
    bytes: [u8; 32],
    consumed: bool,
}

impl SingleUseSecret {
    fn new(bytes: [u8; 32]) -> Self {
        Self { bytes, consumed: false }
    }

    /// X25519 DH against `peer_public`; zeroizes the private bytes before returning.
    fn dh_and_destroy(&mut self, peer_public: &[u8; 32]) -> Nt98Result<Zeroizing<[u8; 32]>> {
        if self.consumed {
            return Err(Nt98Error::Crypto("KeyPackage already consumed".into()));
        }
        let secret = StaticSecret::from(self.bytes);
        let shared = secret.diffie_hellman(&PublicKey::from(*peer_public));
        self.bytes.zeroize();
        self.consumed = true;
        drop(secret);
        let out = Zeroizing::new(*shared.as_bytes());
        Ok(out)
    }

    pub fn is_consumed(&self) -> bool {
        self.consumed
    }
}

impl Drop for SingleUseSecret {
    fn drop(&mut self) {
        self.bytes.zeroize();
    }
}

// ---------------------------------------------------------------------------
// Keystore
// ---------------------------------------------------------------------------

#[derive(serde::Serialize, serde::Deserialize)]
struct Snapshot {
    version: u8,
    meta: SealedPage,
    pages: BTreeMap<String, SealedPage>,
}

/// Encrypted, multi-tenant MLS keystore with lazy ratchet-tree hydration.
pub struct EncryptedMlsKeystore {
    master: MasterSecret,
    workspaces: BTreeMap<String, WorkspaceRecord>,
    pages: HashMap<String, SealedPage>,
    /// LRU of hydrated groups; most recently used is last.
    hydrated: Vec<(String, GroupState)>,
    key_packages: HashMap<[u8; 16], SingleUseSecret>,
    consumed_key_packages: HashSet<[u8; 16]>,
    hydration_count: u64,
}

fn validate_id(kind: &str, id: &str) -> Nt98Result<()> {
    if id.is_empty() || id.len() > 128 || id.contains('/') || id.contains('\0') {
        return Err(Nt98Error::Crypto(format!("invalid {kind} id `{}`", id.escape_default())));
    }
    Ok(())
}

fn page_id(workspace_id: &str, channel_id: &str) -> String {
    format!("{workspace_id}/{channel_id}")
}

impl EncryptedMlsKeystore {
    pub fn new(master: MasterSecret) -> Self {
        Self {
            master,
            workspaces: BTreeMap::new(),
            pages: HashMap::new(),
            hydrated: Vec::new(),
            key_packages: HashMap::new(),
            consumed_key_packages: HashSet::new(),
            hydration_count: 0,
        }
    }

    pub fn generate() -> Self {
        Self::new(MasterSecret::generate())
    }

    pub fn seal_blob(&self, page_id: &str, plaintext: &[u8]) -> Nt98Result<SealedPage> {
        self.master.seal_vault_blob(page_id, plaintext)
    }

    pub fn open_blob(&self, page_id: &str, page: &SealedPage) -> Nt98Result<Zeroizing<Vec<u8>>> {
        self.master.open_vault_blob(page_id, page)
    }

    // ---- hierarchy ----------------------------------------------------------

    /// Creates a workspace with the canonical `Console`, `Voice`, and `Direct Messages` categories.
    pub fn create_workspace(&mut self, workspace_id: &str, display_name: &str) -> Nt98Result<()> {
        validate_id("workspace", workspace_id)?;
        if self.workspaces.contains_key(workspace_id) {
            return Err(Nt98Error::Crypto(format!("workspace `{workspace_id}` already exists")));
        }
        let cat = |name: &str, kind| CategoryRecord { name: name.into(), kind, channels: Vec::new() };
        self.workspaces.insert(
            workspace_id.to_string(),
            WorkspaceRecord {
                workspace_id: workspace_id.to_string(),
                display_name: display_name.to_string(),
                categories: vec![
                    cat("Console Channels", ChannelKind::Console),
                    cat("Voice Channels", ChannelKind::Voice),
                    cat("Direct Messages", ChannelKind::DirectMessage),
                ],
            },
        );
        Ok(())
    }

    pub fn add_category(&mut self, workspace_id: &str, name: &str, kind: ChannelKind) -> Nt98Result<()> {
        let ws = self.workspace_mut(workspace_id)?;
        if ws.categories.iter().any(|c| c.name == name) {
            return Err(Nt98Error::Crypto(format!("category `{name}` already exists")));
        }
        ws.categories.push(CategoryRecord { name: name.into(), kind, channels: Vec::new() });
        Ok(())
    }

    /// Registers a channel under `category`; the channel kind must match the category kind.
    pub fn add_channel(
        &mut self,
        workspace_id: &str,
        category: &str,
        channel_id: &str,
        kind: ChannelKind,
    ) -> Nt98Result<()> {
        validate_id("channel", channel_id)?;
        let ws = self.workspace_mut(workspace_id)?;
        if ws.has_channel(channel_id) {
            return Err(Nt98Error::Crypto(format!("channel `{channel_id}` already exists in `{workspace_id}`")));
        }
        let cat = ws
            .categories
            .iter_mut()
            .find(|c| c.name == category)
            .ok_or_else(|| Nt98Error::Crypto(format!("unknown category `{category}`")))?;
        if cat.kind != kind {
            return Err(Nt98Error::Crypto(format!("category `{category}` only holds {:?} channels", cat.kind)));
        }
        cat.channels.push(ChannelRecord { channel_id: channel_id.into(), kind });
        Ok(())
    }

    /// Registers a direct-message channel in the workspace's `Direct Messages` category.
    pub fn add_direct_message(&mut self, workspace_id: &str, dm_id: &str) -> Nt98Result<()> {
        self.add_channel(workspace_id, "Direct Messages", dm_id, ChannelKind::DirectMessage)
    }

    pub fn workspace(&self, workspace_id: &str) -> Option<&WorkspaceRecord> {
        self.workspaces.get(workspace_id)
    }

    pub fn workspace_count(&self) -> usize {
        self.workspaces.len()
    }

    fn workspace_mut(&mut self, workspace_id: &str) -> Nt98Result<&mut WorkspaceRecord> {
        self.workspaces
            .get_mut(workspace_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("unknown workspace `{workspace_id}`")))
    }

    /// Leaves a workspace: drops metadata, sealed pages, and zeroizes hydrated state.
    pub fn leave_workspace(&mut self, workspace_id: &str) {
        let prefix = format!("{workspace_id}/");
        self.workspaces.remove(workspace_id);
        self.pages.retain(|k, _| !k.starts_with(&prefix));
        self.hydrated.retain(|(k, _)| !k.starts_with(&prefix));
    }

    // ---- sealed group pages -------------------------------------------------

    /// Seals `state` into the channel's page (fresh nonce) and drops any stale hydrated copy.
    pub fn store_group_state(&mut self, workspace_id: &str, channel_id: &str, state: &GroupState) -> Nt98Result<()> {
        let ws = self
            .workspaces
            .get(workspace_id)
            .ok_or_else(|| Nt98Error::Crypto(format!("unknown workspace `{workspace_id}`")))?;
        if !ws.has_channel(channel_id) {
            return Err(Nt98Error::Crypto(format!("channel `{channel_id}` is not registered in `{workspace_id}`")));
        }
        let pid = page_id(workspace_id, channel_id);
        let sealed = seal_page(&self.master, &pid, &state.encode())?;
        self.hydrated.retain(|(k, _)| *k != pid);
        self.pages.insert(pid, sealed);
        Ok(())
    }

    /// Lazily hydrates (decrypts) the channel's ratchet tree and runs `f` on it.
    /// At most [`MAX_HYDRATED_GROUPS`] stay decrypted; the LRU one is zeroized on eviction.
    pub fn with_group<R>(
        &mut self,
        workspace_id: &str,
        channel_id: &str,
        f: impl FnOnce(&GroupState) -> R,
    ) -> Nt98Result<R> {
        let pid = page_id(workspace_id, channel_id);
        if let Some(pos) = self.hydrated.iter().position(|(k, _)| *k == pid) {
            let entry = self.hydrated.remove(pos);
            self.hydrated.push(entry);
        } else {
            let page = self
                .pages
                .get(&pid)
                .ok_or_else(|| Nt98Error::Crypto(format!("no sealed MLS state for `{pid}`")))?;
            let plain = open_page(&self.master, &pid, page)?;
            let state = GroupState::decode(&plain)?;
            self.hydration_count += 1;
            self.hydrated.push((pid, state));
            while self.hydrated.len() > MAX_HYDRATED_GROUPS {
                self.hydrated.remove(0); // Drop => zeroize
            }
        }
        let (_, state) = self.hydrated.last().expect("just inserted");
        Ok(f(state))
    }

    pub fn hydrated_count(&self) -> usize {
        self.hydrated.len()
    }

    pub fn sealed_page_count(&self) -> usize {
        self.pages.len()
    }

    pub fn hydration_count(&self) -> u64 {
        self.hydration_count
    }

    /// Zeroizes every hydrated group (e.g. on tray suspension / screen lock).
    pub fn evict_all_hydrated(&mut self) {
        self.hydrated.clear();
    }

    /// Accounted heap bytes held by the keystore (sealed pages, hydrated trees, metadata,
    /// pending KeyPackage secrets).
    pub fn resident_bytes_estimate(&self) -> usize {
        let pages: usize = self.pages.iter().map(|(k, p)| 64 + k.len() + p.ciphertext.len()).sum();
        let hydrated: usize = self.hydrated.iter().map(|(k, g)| 32 + k.len() + g.approx_bytes()).sum();
        let ws: usize = self.workspaces.values().map(WorkspaceRecord::approx_bytes).sum();
        let kp = self.key_packages.len() * 80 + self.consumed_key_packages.len() * 32;
        512 + pages + hydrated + ws + kp
    }

    // ---- KeyPackages --------------------------------------------------------

    /// Mints a fresh single-use `KeyPackage` signed by `identity`.
    pub fn mint_key_package(&mut self, identity: &SigningKey) -> KeyPackage {
        let mut seed = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *seed);
        let init_public = PublicKey::from(&StaticSecret::from(*seed)).to_bytes();
        let mut id = [0u8; 16];
        OsRng.fill_bytes(&mut id);
        let signature = identity.sign(&KeyPackage::signed_payload(&id, &init_public)).to_bytes().to_vec();
        self.key_packages.insert(id, SingleUseSecret::new(*seed));
        KeyPackage {
            key_package_id: id,
            identity_verifying_key: identity.verifying_key().to_bytes(),
            init_public,
            signature,
        }
    }

    pub fn available_key_packages(&self) -> usize {
        self.key_packages.len()
    }

    /// Consumes a `KeyPackage` when processing a `Welcome`: returns the X25519 shared secret
    /// with the inviter's ephemeral key and **immediately zeroizes** the init private key.
    pub fn consume_key_package(
        &mut self,
        key_package_id: &[u8; 16],
        inviter_ephemeral_public: &[u8; 32],
    ) -> Nt98Result<Zeroizing<[u8; 32]>> {
        let mut slot = match self.key_packages.remove(key_package_id) {
            Some(s) => s,
            None if self.consumed_key_packages.contains(key_package_id) => {
                return Err(Nt98Error::Crypto("KeyPackage already consumed".into()))
            }
            None => return Err(Nt98Error::Crypto("unknown KeyPackage".into())),
        };
        let shared = slot.dh_and_destroy(inviter_ephemeral_public);
        self.consumed_key_packages.insert(*key_package_id);
        drop(slot);
        shared
    }

    // ---- sealed snapshot persistence -----------------------------------------

    /// Serializes the sealed pages + AEAD-sealed hierarchy metadata. Contains no plaintext secrets.
    pub fn export_sealed_snapshot(&self) -> Nt98Result<Vec<u8>> {
        let meta_plain = Zeroizing::new(serde_json::to_vec(&self.workspaces)?);
        let snap = Snapshot {
            version: SNAPSHOT_VERSION,
            meta: seal_page(&self.master, META_PAGE_ID, &meta_plain)?,
            pages: self.pages.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        };
        Ok(serde_json::to_vec(&snap)?)
    }

    /// Re-opens a snapshot with `master`; fails closed on a wrong key or any tampering.
    pub fn import_sealed_snapshot(master: MasterSecret, bytes: &[u8]) -> Nt98Result<Self> {
        let snap: Snapshot = serde_json::from_slice(bytes)?;
        if snap.version != SNAPSHOT_VERSION {
            return Err(Nt98Error::Crypto("unsupported keystore snapshot version".into()));
        }
        let meta_plain = open_page(&master, META_PAGE_ID, &snap.meta)?;
        let workspaces: BTreeMap<String, WorkspaceRecord> = serde_json::from_slice(&meta_plain)?;
        // Authenticate every page eagerly but drop the plaintext immediately (lazy hydration later).
        for (pid, page) in &snap.pages {
            drop(open_page(&master, pid, page)?);
        }
        let mut ks = Self::new(master);
        ks.workspaces = workspaces;
        ks.pages = snap.pages.into_iter().collect();
        Ok(ks)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(i: u32) -> LeafRecord {
        LeafRecord { leaf_index: i, role: (i % 5) as u8, handle: format!("operator-{i:03}"), verifying_key: [i as u8; 32] }
    }

    fn state(epoch: u64, leaves: u32) -> GroupState {
        let mut init = [0u8; 32];
        OsRng.fill_bytes(&mut init);
        GroupState { epoch, init_secret: init, group_context_hash: [7u8; 32], leaves: (0..leaves).map(leaf).collect() }
    }

    #[test]
    fn page_roundtrip_and_aad_binding() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("ws", "WS").unwrap();
        ks.add_channel("ws", "Console Channels", "general", ChannelKind::Console).unwrap();
        ks.add_channel("ws", "Console Channels", "other", ChannelKind::Console).unwrap();
        let s = state(5, 12);
        ks.store_group_state("ws", "general", &s).unwrap();
        ks.store_group_state("ws", "other", &state(1, 2)).unwrap();
        let got = ks.with_group("ws", "general", |g| g.clone()).unwrap();
        assert_eq!(got, s);

        // Ciphertext never contains the plaintext secret, and swapping pages is detected.
        let page = ks.pages.get("ws/general").unwrap().clone();
        assert!(!page.ciphertext.windows(32).any(|w| w == s.init_secret));
        ks.pages.insert("ws/other".into(), page);
        ks.evict_all_hydrated();
        assert!(ks.with_group("ws", "other", |_| ()).is_err());
    }

    #[test]
    fn reseal_uses_fresh_nonce() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("ws", "WS").unwrap();
        ks.add_channel("ws", "Console Channels", "c", ChannelKind::Console).unwrap();
        let s = state(1, 3);
        ks.store_group_state("ws", "c", &s).unwrap();
        let n1 = ks.pages["ws/c"].nonce;
        ks.store_group_state("ws", "c", &s).unwrap();
        assert_ne!(n1, ks.pages["ws/c"].nonce);
    }

    #[test]
    fn tampered_page_fails_closed() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("ws", "WS").unwrap();
        ks.add_channel("ws", "Console Channels", "c", ChannelKind::Console).unwrap();
        ks.store_group_state("ws", "c", &state(1, 3)).unwrap();
        ks.pages.get_mut("ws/c").unwrap().ciphertext[3] ^= 0x01;
        assert!(matches!(ks.with_group("ws", "c", |_| ()), Err(Nt98Error::Crypto(_))));
    }

    #[test]
    fn hierarchy_enforces_categories_and_uniqueness() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("ws", "Gaming Guild").unwrap();
        assert!(ks.create_workspace("ws", "dup").is_err());
        ks.add_channel("ws", "Console Channels", "general", ChannelKind::Console).unwrap();
        ks.add_channel("ws", "Voice Channels", "lobby", ChannelKind::Voice).unwrap();
        ks.add_direct_message("ws", "dm-cypher").unwrap();
        assert!(ks.add_channel("ws", "Voice Channels", "oops", ChannelKind::Console).is_err());
        assert!(ks.add_channel("ws", "Console Channels", "general", ChannelKind::Console).is_err());
        assert!(ks.add_channel("ws", "Console Channels", "a/b", ChannelKind::Console).is_err());
        ks.add_category("ws", "Scrims", ChannelKind::Console).unwrap();
        ks.add_channel("ws", "Scrims", "scrim-1", ChannelKind::Console).unwrap();
        let w = ks.workspace("ws").unwrap();
        assert_eq!(w.categories.len(), 4);
        assert_eq!(w.categories[2].channels[0].channel_id, "dm-cypher");
        // Unregistered channels cannot hold secrets.
        assert!(ks.store_group_state("ws", "ghost", &state(1, 1)).is_err());
    }

    #[test]
    fn lru_hydration_is_bounded_and_lazy() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("ws", "WS").unwrap();
        for i in 0..5 {
            let c = format!("c{i}");
            ks.add_channel("ws", "Console Channels", &c, ChannelKind::Console).unwrap();
            ks.store_group_state("ws", &c, &state(i, 4)).unwrap();
        }
        assert_eq!(ks.hydrated_count(), 0);
        assert_eq!(ks.hydration_count(), 0);
        for i in 0..5 {
            ks.with_group("ws", &format!("c{i}"), |g| assert_eq!(g.epoch, i)).unwrap();
            assert!(ks.hydrated_count() <= MAX_HYDRATED_GROUPS);
        }
        let before = ks.hydration_count();
        ks.with_group("ws", "c4", |_| ()).unwrap(); // cache hit
        assert_eq!(ks.hydration_count(), before);
        ks.evict_all_hydrated();
        assert_eq!(ks.hydrated_count(), 0);
    }

    #[test]
    fn ten_joined_servers_fit_in_3_4_mb() {
        let mut ks = EncryptedMlsKeystore::generate();
        for w in 0..10 {
            let ws = format!("server-{w:02}");
            ks.create_workspace(&ws, &format!("Server {w}")).unwrap();
            for c in 0..4 {
                ks.add_channel(&ws, "Console Channels", &format!("console-{c}"), ChannelKind::Console).unwrap();
            }
            for v in 0..2 {
                ks.add_channel(&ws, "Voice Channels", &format!("voice-{v}"), ChannelKind::Voice).unwrap();
            }
            for d in 0..3 {
                ks.add_direct_message(&ws, &format!("dm-{d}")).unwrap();
            }
            let ids: Vec<String> = ks.workspace(&ws).unwrap().categories.iter().flat_map(|c| c.channels.iter().map(|ch| ch.channel_id.clone())).collect();
            for id in ids {
                ks.store_group_state(&ws, &id, &state(3, 128)).unwrap();
            }
        }
        assert_eq!(ks.workspace_count(), 10);
        assert_eq!(ks.sealed_page_count(), 90);
        // Touch a handful across servers: only MAX_HYDRATED_GROUPS stay decrypted.
        for w in 0..10 {
            ks.with_group(&format!("server-{w:02}"), "console-0", |g| assert_eq!(g.leaves.len(), 128)).unwrap();
        }
        assert_eq!(ks.hydrated_count(), MAX_HYDRATED_GROUPS);
        let bytes = ks.resident_bytes_estimate();
        assert!(bytes < KEYSTORE_MEMORY_BUDGET_BYTES, "{bytes} B >= 3.4 MiB budget");
    }

    #[test]
    fn key_package_is_single_use_and_wipes_private_key() {
        let mut ks = EncryptedMlsKeystore::generate();
        let identity = SigningKey::from_bytes(&[9u8; 32]);
        let kp = ks.mint_key_package(&identity);
        kp.verify().unwrap();
        assert_eq!(ks.available_key_packages(), 1);

        // Inviter side DH must equal invitee-side consumption result.
        let eph = StaticSecret::from([0x42u8; 32]);
        let eph_pub = PublicKey::from(&eph).to_bytes();
        let expected = eph.diffie_hellman(&PublicKey::from(kp.init_public));
        let got = ks.consume_key_package(&kp.key_package_id, &eph_pub).unwrap();
        assert_eq!(*got, *expected.as_bytes());
        assert_eq!(ks.available_key_packages(), 0);

        // Replay => rejected.
        assert!(matches!(ks.consume_key_package(&kp.key_package_id, &eph_pub), Err(Nt98Error::Crypto(m)) if m.contains("already consumed")));
        assert!(ks.consume_key_package(&[0u8; 16], &eph_pub).is_err());

        // Tampered KeyPackage fails verification.
        let mut bad = kp.clone();
        bad.init_public[0] ^= 1;
        assert!(bad.verify().is_err());
    }

    #[test]
    fn single_use_secret_is_zeroized_in_place() {
        let mut s = SingleUseSecret::new([0xAB; 32]);
        let _ = s.dh_and_destroy(&[9u8; 32]).unwrap();
        assert!(s.is_consumed());
        assert_eq!(s.bytes, [0u8; 32]);
        assert!(s.dh_and_destroy(&[9u8; 32]).is_err());
    }

    #[test]
    fn sealed_snapshot_roundtrip_and_wrong_master_rejected() {
        let master_bytes = [0x11u8; 32];
        let mut ks = EncryptedMlsKeystore::new(MasterSecret::from_bytes(master_bytes));
        ks.create_workspace("ws", "Persisted").unwrap();
        ks.add_channel("ws", "Console Channels", "general", ChannelKind::Console).unwrap();
        let s = state(9, 6);
        ks.store_group_state("ws", "general", &s).unwrap();
        let blob = ks.export_sealed_snapshot().unwrap();
        // No plaintext display names or secrets in the blob.
        assert!(!blob.windows(9).any(|w| w == b"Persisted"));

        let mut re = EncryptedMlsKeystore::import_sealed_snapshot(MasterSecret::from_bytes(master_bytes), &blob).unwrap();
        assert_eq!(re.workspace("ws").unwrap().display_name, "Persisted");
        assert_eq!(re.with_group("ws", "general", |g| g.clone()).unwrap(), s);
        assert!(EncryptedMlsKeystore::import_sealed_snapshot(MasterSecret::from_bytes([0x22; 32]), &blob).is_err());
    }

    #[test]
    fn leave_workspace_purges_pages_and_hydrated_state() {
        let mut ks = EncryptedMlsKeystore::generate();
        ks.create_workspace("a", "A").unwrap();
        ks.create_workspace("b", "B").unwrap();
        for w in ["a", "b"] {
            ks.add_channel(w, "Console Channels", "c", ChannelKind::Console).unwrap();
            ks.store_group_state(w, "c", &state(1, 2)).unwrap();
            ks.with_group(w, "c", |_| ()).unwrap();
        }
        ks.leave_workspace("a");
        assert_eq!(ks.sealed_page_count(), 1);
        assert_eq!(ks.hydrated_count(), 1);
        assert!(ks.with_group("a", "c", |_| ()).is_err());
    }
}
