//! Friend list backup (UYELIK §3.5): one blob, `24-byte random nonce || XChaCha20-Poly1305
//! ciphertext (16-byte tag at the end)`, with associated data `BACKUP(server address, account id)`.
//!
//! The server can only store and return the blob (possibly an old copy); it cannot read or
//! forge it. The associated data stops a blob of another account or server from being accepted.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

use crate::addr::ServerAddr;
use crate::fields::{self, kind};
use crate::keys::random;
use crate::{Error, Result};

pub const NONCE_LEN: usize = 24;
pub const TAG_LEN: usize = 16;
/// Largest blob the server stores (UYELIK §8.1).
pub const MAX_BLOB: usize = 64 * 1024;
pub const MAX_PLAINTEXT: usize = MAX_BLOB - NONCE_LEN - TAG_LEN;

fn aad(addr: &ServerAddr, account: &[u8; 32]) -> Vec<u8> {
    fields::encode(kind::BACKUP, &[addr.as_bytes(), account])
}

pub fn seal(key: &[u8; 32], addr: &ServerAddr, account: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>> {
    seal_with_nonce(key, addr, account, plaintext, random::<NONCE_LEN>()?)
}

/// Only for fixed test vectors: a nonce must never repeat under one key.
#[doc(hidden)]
pub fn seal_with_nonce(key: &[u8; 32], addr: &ServerAddr, account: &[u8; 32], plaintext: &[u8], nonce: [u8; NONCE_LEN]) -> Result<Vec<u8>> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(Error::TooLarge);
    }
    let cipher = XChaCha20Poly1305::new(&(*key).into());
    let ad = aad(addr, account);
    let ct = cipher
        .encrypt(&XNonce::from(nonce), Payload { msg: plaintext, aad: &ad })
        .map_err(|_| Error::TooLarge)?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn open(key: &[u8; 32], addr: &ServerAddr, account: &[u8; 32], blob: &[u8]) -> Result<zeroize::Zeroizing<Vec<u8>>> {
    if blob.len() > MAX_BLOB {
        return Err(Error::TooLarge);
    }
    if blob.len() < NONCE_LEN + TAG_LEN {
        return Err(Error::Format("backup length"));
    }
    let (nonce, ct) = blob.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce.try_into().expect("24 bytes");
    let cipher = XChaCha20Poly1305::new(&(*key).into());
    let ad = aad(addr, account);
    cipher
        .decrypt(&XNonce::from(nonce), Payload { msg: ct, aad: &ad })
        .map(zeroize::Zeroizing::new)
        .map_err(|_| Error::Signature)
}
