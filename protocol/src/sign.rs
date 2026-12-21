//! Request signatures (UYELIK §3.2):
//!
//! | TYPE     | key    | fields |
//! |----------|--------|--------|
//! | `DELETE` | master | server address, server nonce, account id |
//! | `AUTH`   | device | server address, server nonce, account id, generation, request body |
//! | `MSG`    | device | server address, sender, sender generation, recipient, body |
//!
//! Bodies are signed as the exact bytes that travel and are verified before they are parsed.
//! The server nonce is 32 bytes, fresh per connection and used once.

use ed25519_dalek::{Signature, Signer, SigningKey};

use crate::addr::ServerAddr;
use crate::cert::Cert;
use crate::fields::{self, kind};
use crate::keys::public_key;
use crate::{Error, Result};

pub type Sig = [u8; 64];

fn verify(key: &ed25519_dalek::VerifyingKey, msg: &[u8], sig: &Sig) -> Result<()> {
    key.verify_strict(msg, &Signature::from_bytes(sig)).map_err(|_| Error::Signature)
}

// ---------- AUTH ----------

pub fn auth_message(addr: &ServerAddr, nonce: &[u8; 32], account: &[u8; 32], generation: u32, body: &[u8]) -> Vec<u8> {
    fields::encode(kind::AUTH, &[addr.as_bytes(), nonce, account, &fields::counter(generation), body])
}

/// Signs a login/register/recover request with the device key of `cert`.
pub fn sign_auth(device: &SigningKey, cert: &Cert, addr: &ServerAddr, nonce: &[u8; 32], body: &[u8]) -> Result<Sig> {
    if device.verifying_key().to_bytes() != *cert.device() {
        return Err(Error::Key);
    }
    Ok(device.sign(&auth_message(addr, nonce, cert.account(), cert.generation(), body)).to_bytes())
}

/// Checks that the holder of `cert`'s device key signed `body` for this server and nonce.
/// `cert` must already be parsed (and therefore verified against its account id).
pub fn verify_auth(cert: &Cert, addr: &ServerAddr, nonce: &[u8; 32], body: &[u8], sig: &Sig) -> Result<()> {
    verify(&cert.device_key(), &auth_message(addr, nonce, cert.account(), cert.generation(), body), sig)
}

// ---------- DELETE ----------

pub fn delete_message(addr: &ServerAddr, nonce: &[u8; 32], account: &[u8; 32]) -> Vec<u8> {
    fields::encode(kind::DELETE, &[addr.as_bytes(), nonce, account])
}

/// Account deletion needs the master key (recovery code), not the device key.
pub fn sign_delete(master: &SigningKey, addr: &ServerAddr, nonce: &[u8; 32]) -> Sig {
    let account = master.verifying_key().to_bytes();
    master.sign(&delete_message(addr, nonce, &account)).to_bytes()
}

pub fn verify_delete(account: &[u8; 32], addr: &ServerAddr, nonce: &[u8; 32], sig: &Sig) -> Result<()> {
    verify(&public_key(account)?, &delete_message(addr, nonce, account), sig)
}

// ---------- MSG ----------

pub fn msg_message(addr: &ServerAddr, sender: &[u8; 32], sender_generation: u32, recipient: &[u8; 32], body: &[u8]) -> Vec<u8> {
    fields::encode(kind::MSG, &[addr.as_bytes(), sender, &fields::counter(sender_generation), recipient, body])
}

pub fn sign_msg(device: &SigningKey, cert: &Cert, addr: &ServerAddr, recipient: &[u8; 32], body: &[u8]) -> Result<Sig> {
    if device.verifying_key().to_bytes() != *cert.device() {
        return Err(Error::Key);
    }
    Ok(device.sign(&msg_message(addr, cert.account(), cert.generation(), recipient, body)).to_bytes())
}

/// Recipient side: `sender_cert` is the certificate the recipient decided to accept for the
/// sender (pinned, same or higher generation); `recipient` is the recipient's own account id.
pub fn verify_msg(sender_cert: &Cert, addr: &ServerAddr, recipient: &[u8; 32], body: &[u8], sig: &Sig) -> Result<()> {
    verify(
        &sender_cert.device_key(),
        &msg_message(addr, sender_cert.account(), sender_cert.generation(), recipient, body),
        sig,
    )
}
