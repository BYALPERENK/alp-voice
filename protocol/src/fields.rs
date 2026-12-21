//! Domain-separated field sequence used by every signature and HMAC (UYELIK §3.2):
//! `"ALPVOICE/1/" || TYPE || 0x00 || for each field: u32 big-endian length || bytes`.
//!
//! TYPE keeps a signature made for one purpose from being valid for another.

use crate::{Error, Result};

pub const DOMAIN: &[u8] = b"ALPVOICE/1/";

/// Signature / HMAC types. Kept in one place so two purposes can never share a name.
pub mod kind {
    pub const CERT: &str = "CERT";
    pub const DELETE: &str = "DELETE";
    pub const AUTH: &str = "AUTH";
    pub const PROFILE: &str = "PROFILE";
    pub const MSG: &str = "MSG";
    pub const BIND: &str = "BIND";
    pub const BACKUP: &str = "BACKUP";
}

fn check_kind(kind: &str) {
    debug_assert!(
        !kind.is_empty() && kind.bytes().all(|b| b.is_ascii_uppercase()),
        "type must be non-empty ASCII uppercase"
    );
}

/// Builds the sequence. Callers bound field sizes by message limits far below 4 GiB,
/// so a field that does not fit in u32 is a programming error.
pub fn encode(kind: &str, fields: &[&[u8]]) -> Vec<u8> {
    check_kind(kind);
    let total: usize = fields.iter().map(|f| 4 + f.len()).sum();
    let mut out = Vec::with_capacity(DOMAIN.len() + kind.len() + 1 + total);
    out.extend_from_slice(DOMAIN);
    out.extend_from_slice(kind.as_bytes());
    out.push(0);
    for f in fields {
        let len = u32::try_from(f.len()).expect("field longer than u32::MAX");
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(f);
    }
    out
}

/// Parses a sequence of exactly `count` fields of the given type. Trailing bytes are an error.
pub fn decode<'a>(kind: &str, data: &'a [u8], count: usize) -> Result<Vec<&'a [u8]>> {
    check_kind(kind);
    let head_len = DOMAIN.len() + kind.len() + 1;
    if data.len() < head_len
        || &data[..DOMAIN.len()] != DOMAIN
        || &data[DOMAIN.len()..head_len - 1] != kind.as_bytes()
        || data[head_len - 1] != 0
    {
        return Err(Error::Format("type header"));
    }
    let mut rest = &data[head_len..];
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if rest.len() < 4 {
            return Err(Error::Format("field length"));
        }
        let len = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
        rest = &rest[4..];
        if rest.len() < len {
            return Err(Error::Format("field body"));
        }
        out.push(&rest[..len]);
        rest = &rest[len..];
    }
    if !rest.is_empty() {
        return Err(Error::Format("trailing bytes"));
    }
    Ok(out)
}

/// Generation and sequence numbers: u32 big-endian, starting at 1.
pub fn counter(n: u32) -> [u8; 4] {
    n.to_be_bytes()
}

/// Reads a counter field; zero is invalid (UYELIK §3.2 "Sayılar").
pub fn parse_counter(f: &[u8], what: &'static str) -> Result<u32> {
    let b: [u8; 4] = f.try_into().map_err(|_| Error::Format(what))?;
    match u32::from_be_bytes(b) {
        0 => Err(Error::Range(what)),
        n => Ok(n),
    }
}

/// Copies a fixed-length field.
pub fn fixed<const N: usize>(f: &[u8], what: &'static str) -> Result<[u8; N]> {
    f.try_into().map_err(|_| Error::Format(what))
}

/// Splits a signed record (`fields || 64-byte signature`).
pub fn split_signed(raw: &[u8]) -> Result<(&[u8], [u8; 64])> {
    if raw.len() < 64 {
        return Err(Error::Format("signed record"));
    }
    let (body, sig) = raw.split_at(raw.len() - 64);
    Ok((body, sig.try_into().expect("64 bytes")))
}
