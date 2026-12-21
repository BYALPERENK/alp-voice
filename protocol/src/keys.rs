//! Key material (UYELIK §3.1–3.2).
//!
//! - Recovery seed: 16 random bytes, never written to disk; shown once as the recovery code.
//! - Master key: Ed25519 seeded with HKDF(seed, "ALPVOICE/1/master"). Account id = its public key.
//! - Backup key: HKDF(seed, "ALPVOICE/1/backup"), encrypts the friend list backup.
//! - Device key: random Ed25519, kept in account.json.
//! - Invite secret S (16 bytes): token T = HKDF(S, "invite-token") is shown to the server when
//!   the invite is used; bind key K = HKDF(S, "invite-bind") never leaves the two apps.
//!   Invite id = SHA-256(T) is what the server stores in advance.
//!
//! HKDF-SHA256, no salt, 32-byte output, ASCII info.

use ed25519_dalek::{SigningKey, VerifyingKey};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::{Error, Result};

pub const SEED_LEN: usize = 16;
pub const INVITE_SECRET_LEN: usize = 16;

const INFO_MASTER: &[u8] = b"ALPVOICE/1/master";
const INFO_BACKUP: &[u8] = b"ALPVOICE/1/backup";
const INFO_INVITE_TOKEN: &[u8] = b"ALPVOICE/1/invite-token";
const INFO_INVITE_BIND: &[u8] = b"ALPVOICE/1/invite-bind";

/// Fills a fixed array from the OS random source.
pub fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|_| Error::Random)?;
    Ok(b)
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

fn hkdf32(ikm: &[u8], info: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut okm = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, ikm)
        .expand(info, okm.as_mut())
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    okm
}

/// Recovery seed. Zeroed on drop.
pub struct Seed(Zeroizing<[u8; SEED_LEN]>);

impl Seed {
    pub fn generate() -> Result<Self> {
        Ok(Seed(Zeroizing::new(random()?)))
    }

    pub fn from_bytes(b: [u8; SEED_LEN]) -> Self {
        Seed(Zeroizing::new(b))
    }

    pub fn as_bytes(&self) -> &[u8; SEED_LEN] {
        &self.0
    }

    pub fn master_key(&self) -> SigningKey {
        SigningKey::from_bytes(&hkdf32(self.0.as_ref(), INFO_MASTER))
    }

    /// Account id = master public key.
    pub fn account_id(&self) -> [u8; 32] {
        self.master_key().verifying_key().to_bytes()
    }

    pub fn backup_key(&self) -> Zeroizing<[u8; 32]> {
        hkdf32(self.0.as_ref(), INFO_BACKUP)
    }
}

pub fn new_device_key() -> Result<SigningKey> {
    let b = Zeroizing::new(random::<32>()?);
    Ok(SigningKey::from_bytes(&b))
}

/// Parses a 32-byte public key; rejects invalid encodings and weak (small-order) points.
pub fn public_key(b: &[u8; 32]) -> Result<VerifyingKey> {
    let k = VerifyingKey::from_bytes(b).map_err(|_| Error::Key)?;
    if k.is_weak() {
        return Err(Error::Key);
    }
    Ok(k)
}

/// Invite secret S. Zeroed on drop.
pub struct InviteSecret(Zeroizing<[u8; INVITE_SECRET_LEN]>);

impl InviteSecret {
    pub fn generate() -> Result<Self> {
        Ok(InviteSecret(Zeroizing::new(random()?)))
    }

    pub fn from_bytes(b: [u8; INVITE_SECRET_LEN]) -> Self {
        InviteSecret(Zeroizing::new(b))
    }

    pub fn as_bytes(&self) -> &[u8; INVITE_SECRET_LEN] {
        &self.0
    }

    /// T: sent to the server when the invite is used.
    pub fn token(&self) -> [u8; 32] {
        *hkdf32(self.0.as_ref(), INFO_INVITE_TOKEN)
    }

    /// K: authenticates the redeemer's identity to the inviter; never sent to the server.
    pub fn bind_key(&self) -> Zeroizing<[u8; 32]> {
        hkdf32(self.0.as_ref(), INFO_INVITE_BIND)
    }

    /// Invite id = SHA-256(T).
    pub fn invite_id(&self) -> [u8; 32] {
        invite_id(&self.token())
    }
}

/// Invite id from a token (server side: checks a presented T against the stored id).
pub fn invite_id(token: &[u8; 32]) -> [u8; 32] {
    sha256(token)
}
