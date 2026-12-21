//! Signed profile (UYELIK §3.2, §3.4): the device key signs
//! `PROFILE(server address, account id, generation, sequence, nickname)`.
//! Record = fields || 64-byte signature.
//!
//! Friends accept a new nickname only from a valid profile whose `(generation, sequence)`
//! pair is greater than the last accepted one; sequence restarts at 1 in each generation.

use ed25519_dalek::{Signature, Signer, SigningKey};

use crate::addr::ServerAddr;
use crate::cert::Cert;
use crate::fields::{self, kind};
use crate::keys::sha256;
use crate::nick;
use crate::{Error, Result};

/// Largest possible record: type header (19) + 5 length prefixes (20) + longest address
/// + account (32) + generation and sequence (8) + 32 chars × 4 bytes UTF-8 + signature (64).
pub const MAX_RECORD_LEN: usize = 19 + 20 + crate::addr::MAX_LEN + 32 + 8 + crate::nick::MAX_CHARS * 4 + 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Profile {
    addr: ServerAddr,
    account: [u8; 32],
    generation: u32,
    seq: u32,
    nick: String,
    raw: Vec<u8>,
}

impl Profile {
    pub fn sign(device: &SigningKey, cert: &Cert, addr: &ServerAddr, seq: u32, nick: &str) -> Result<Profile> {
        if device.verifying_key().to_bytes() != *cert.device() {
            return Err(Error::Key);
        }
        if seq == 0 {
            return Err(Error::Range("profile sequence"));
        }
        nick::validate(nick)?;
        let body = fields::encode(
            kind::PROFILE,
            &[addr.as_bytes(), cert.account(), &fields::counter(cert.generation()), &fields::counter(seq), nick.as_bytes()],
        );
        let sig = device.sign(&body).to_bytes();
        let mut raw = body;
        raw.extend_from_slice(&sig);
        Ok(Profile { addr: addr.clone(), account: *cert.account(), generation: cert.generation(), seq, nick: nick.to_owned(), raw })
    }

    /// Parses a record and verifies it against `cert` (same account and generation) and the
    /// expected server address.
    pub fn parse(raw: &[u8], cert: &Cert, expected_addr: &ServerAddr) -> Result<Profile> {
        if raw.len() > MAX_RECORD_LEN {
            return Err(Error::TooLarge);
        }
        let (body, sig) = fields::split_signed(raw)?;
        let f = fields::decode(kind::PROFILE, body, 5)?;
        if f[0] != expected_addr.as_bytes() {
            return Err(Error::Address);
        }
        let account: [u8; 32] = fields::fixed(f[1], "profile account")?;
        let generation = fields::parse_counter(f[2], "profile generation")?;
        let seq = fields::parse_counter(f[3], "profile sequence")?;
        let nick = core::str::from_utf8(f[4]).map_err(|_| Error::Nick)?;
        nick::validate(nick)?;
        if account != *cert.account() || generation != cert.generation() {
            return Err(Error::Signature);
        }
        cert.device_key()
            .verify_strict(body, &Signature::from_bytes(&sig))
            .map_err(|_| Error::Signature)?;
        Ok(Profile { addr: expected_addr.clone(), account, generation, seq, nick: nick.to_owned(), raw: raw.to_vec() })
    }

    pub fn addr(&self) -> &ServerAddr {
        &self.addr
    }
    pub fn account(&self) -> &[u8; 32] {
        &self.account
    }
    pub fn generation(&self) -> u32 {
        self.generation
    }
    pub fn seq(&self) -> u32 {
        self.seq
    }
    pub fn nick(&self) -> &str {
        &self.nick
    }
    pub fn raw(&self) -> &[u8] {
        &self.raw
    }
    pub fn digest(&self) -> [u8; 32] {
        sha256(&self.raw)
    }

    /// Ordering used when deciding whether a profile replaces the accepted one.
    pub fn version(&self) -> (u32, u32) {
        (self.generation, self.seq)
    }
}
