//! Device certificate (UYELIK §3.1–3.2): the master key signs
//! `CERT(account id, device public key, generation)`. Record = fields || 64-byte signature.
//!
//! The account id *is* the master public key, so a certificate verifies on its own; whether
//! it belongs to the expected account and generation is the caller's decision.
//! CERT deliberately carries no server address (§3.2).

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};

use crate::fields::{self, kind};
use crate::keys::{public_key, sha256};
use crate::{Error, Result};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cert {
    account: [u8; 32],
    device: [u8; 32],
    generation: u32,
    raw: Vec<u8>,
}

pub const RECORD_LEN: usize = 11 + 4 + 1 + (4 + 32) + (4 + 32) + (4 + 4) + 64;

impl Cert {
    /// Issues a certificate. Generation starts at 1.
    pub fn issue(master: &SigningKey, device: &VerifyingKey, generation: u32) -> Result<Cert> {
        if generation == 0 {
            return Err(Error::Range("generation"));
        }
        let account = master.verifying_key().to_bytes();
        let device = device.to_bytes();
        public_key(&device)?;
        let body = fields::encode(kind::CERT, &[&account, &device, &fields::counter(generation)]);
        let sig = master.sign(&body).to_bytes();
        let mut raw = body;
        raw.extend_from_slice(&sig);
        Ok(Cert { account, device, generation, raw })
    }

    /// Parses and verifies a record received from anywhere (server, friend, own file).
    pub fn parse(raw: &[u8]) -> Result<Cert> {
        if raw.len() != RECORD_LEN {
            return Err(Error::Format("cert length"));
        }
        let (body, sig) = fields::split_signed(raw)?;
        let f = fields::decode(kind::CERT, body, 3)?;
        let account: [u8; 32] = fields::fixed(f[0], "cert account")?;
        let device: [u8; 32] = fields::fixed(f[1], "cert device")?;
        let generation = fields::parse_counter(f[2], "cert generation")?;
        let master = public_key(&account)?;
        public_key(&device)?;
        master
            .verify_strict(body, &Signature::from_bytes(&sig))
            .map_err(|_| Error::Signature)?;
        Ok(Cert { account, device, generation, raw: raw.to_vec() })
    }

    pub fn account(&self) -> &[u8; 32] {
        &self.account
    }

    pub fn device(&self) -> &[u8; 32] {
        &self.device
    }

    pub fn device_key(&self) -> VerifyingKey {
        public_key(&self.device).expect("checked when the certificate was built")
    }

    pub fn generation(&self) -> u32 {
        self.generation
    }

    pub fn raw(&self) -> &[u8] {
        &self.raw
    }

    /// SHA-256 of the record bytes (used in BIND).
    pub fn digest(&self) -> [u8; 32] {
        sha256(&self.raw)
    }
}
