//! Shared formats for alp voice membership: byte layouts, signatures, key derivation and codes.
//!
//! Design: docs/UYELIK.md §3.2. Once a release uses these formats they must not change;
//! the fixed test vectors in `tests/vectors.rs` guard them.
//!
//! Every input that comes from the network or a pasted code is untrusted: parsers check
//! lengths and ranges before using a value and verify signatures before trusting content.

pub mod addr;
pub mod b64;
pub mod backup;
pub mod bind;
pub mod cert;
pub mod code;
mod error;
pub mod fields;
pub mod join;
pub mod keys;
pub mod nick;
pub mod profile;
pub mod recovery;
pub mod sign;
pub mod strict_json;
pub mod wire;

pub use error::Error;

/// Result type of this crate.
pub type Result<T> = core::result::Result<T, Error>;
