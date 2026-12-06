//! Unified error domain for the NT98 Tauri v2 core daemon.
//!
//! Serializes cleanly over Tauri v2 IPC (`#[serde(tag = "kind", content = "detail")]`)
//! so the SolidJS console UI can distinguish cryptographic failures, stale
//! unreliable datagram drops, role ACL violations, and hardware pipeline faults.

/// Canonical error variants shared across `crypto`, `net`, `media`, and `ipc`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, thiserror::Error)]
#[serde(tag = "kind", content = "detail")]
pub enum Nt98Error {
    #[error("MLS crypto error: {0}")]
    Crypto(String),

    #[error("MLS epoch mismatch: expected {expected}, got {received}")]
    MlsEpochMismatch { expected: u64, received: u64 },

    #[error("Dropped stale keystroke datagram from leaf {sender_leaf}: seq {seq} <= watermark {high_watermark}")]
    StaleDatagramDropped {
        sender_leaf: u32,
        seq: u64,
        high_watermark: u64,
    },

    #[error("SFrame authentication failed: {0}")]
    SFrameAuthFailed(String),

    #[error("Network transport error: {0}")]
    Network(String),

    #[error("Ephemeral P2P error: {0}")]
    P2pTransfer(String),

    #[error("Media pipeline error: {0}")]
    MediaPipeline(String),

    #[error("OS I/O error: {0}")]
    Io(String),

    #[error("Role permission denied: {0}")]
    PermissionDenied(String),

    #[error("Unsupported platform target: {0}")]
    UnsupportedPlatform(String),
}

/// Canonical result alias used across all NT98 subsystems.
pub type Nt98Result<T> = Result<T, Nt98Error>;

impl From<std::io::Error> for Nt98Error {
    #[inline]
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

impl From<serde_json::Error> for Nt98Error {
    #[inline]
    fn from(err: serde_json::Error) -> Self {
        Self::Crypto(format!("JSON serialization error: {err}"))
    }
}
