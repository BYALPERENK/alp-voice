//! Invite binding (UYELIK §4.2): `E = HMAC-SHA256(K, BIND(server address, invite id, inviter,
//! redeemer, SHA-256(redeemer cert), SHA-256(redeemer profile)))`.
//!
//! The redeemer computes E from the code it pasted; the inviter recomputes it from its stored S.
//! The server never sees K, so it cannot swap the redeemer's identity, certificate or nickname.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use crate::addr::ServerAddr;
use crate::fields::{self, kind};
use crate::{Error, Result};

pub struct BindInput<'a> {
    pub addr: &'a ServerAddr,
    pub invite_id: &'a [u8; 32],
    pub inviter: &'a [u8; 32],
    pub redeemer: &'a [u8; 32],
    pub redeemer_cert_digest: &'a [u8; 32],
    pub redeemer_profile_digest: &'a [u8; 32],
}

fn mac(key: &[u8; 32], i: &BindInput) -> Hmac<Sha256> {
    let mut m = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("HMAC accepts any key length");
    m.update(&fields::encode(
        kind::BIND,
        &[
            i.addr.as_bytes(),
            i.invite_id,
            i.inviter,
            i.redeemer,
            i.redeemer_cert_digest,
            i.redeemer_profile_digest,
        ],
    ));
    m
}

pub fn tag(key: &[u8; 32], i: &BindInput) -> [u8; 32] {
    mac(key, i).finalize().into_bytes().into()
}

/// Constant-time check of a received tag.
pub fn verify(key: &[u8; 32], i: &BindInput, received: &[u8]) -> Result<()> {
    if received.len() != 32 {
        return Err(Error::Format("bind tag"));
    }
    mac(key, i).verify_slice(received).map_err(|_| Error::Signature)
}
