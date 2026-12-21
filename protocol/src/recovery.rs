//! Recovery code (UYELIK §3.3): `ALPK1.<server address>.<32 chars>`.
//!
//! The last part is Crockford Base32 of `seed (16 bytes) || SHA-256(address || seed)[..4]`
//! (20 bytes = 160 bits = exactly 32 characters), shown in groups of 4 separated by '-'.
//! Split at the first and the last dot. When reading, case and '-' in the last part do not
//! matter, and Crockford's look-alikes are accepted (I/L → 1, O → 0).
//!
//! The code may be copied by hand, so the address part is lowercased before the canonical
//! check; the checksum covers the canonical address, so a wrong address is still detected.

use crate::addr::ServerAddr;
use crate::keys::{SEED_LEN, Seed, sha256};
use crate::{Error, Result};
use zeroize::Zeroizing;

pub const PREFIX: &str = "ALPK1";
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAYLOAD_LEN: usize = SEED_LEN + 4;
const CHARS: usize = 32;
/// Longest accepted input after removing invisible characters.
pub const MAX_INPUT: usize = 512;

fn checksum(addr: &ServerAddr, seed: &[u8; SEED_LEN]) -> [u8; 4] {
    let mut data = Zeroizing::new(Vec::with_capacity(addr.as_bytes().len() + SEED_LEN));
    data.extend_from_slice(addr.as_bytes());
    data.extend_from_slice(seed);
    let h = sha256(&data);
    [h[0], h[1], h[2], h[3]]
}

fn base32_encode(bytes: &[u8; PAYLOAD_LEN]) -> Zeroizing<String> {
    let mut out = Zeroizing::new(String::with_capacity(CHARS));
    let mut acc: u64 = 0;
    let mut bits = 0u32;
    for &b in bytes {
        acc = (acc << 8) | u64::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((acc >> bits) & 31) as usize] as char);
        }
        acc &= (1 << bits) - 1;
    }
    debug_assert_eq!(bits, 0);
    out
}

fn base32_value(c: char) -> Option<u8> {
    let c = c.to_ascii_uppercase();
    let c = match c {
        'I' | 'L' => '1',
        'O' => '0',
        c => c,
    };
    ALPHABET.iter().position(|&a| a as char == c).map(|p| p as u8)
}

fn base32_decode(s: &str) -> Option<Zeroizing<[u8; PAYLOAD_LEN]>> {
    let mut out = Zeroizing::new([0u8; PAYLOAD_LEN]);
    let mut n = 0;
    let mut acc: u64 = 0;
    let mut bits = 0u32;
    let mut count = 0;
    for c in s.chars() {
        let v = base32_value(c)?;
        count += 1;
        if count > CHARS {
            return None;
        }
        acc = (acc << 5) | u64::from(v);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out[n] = (acc >> bits) as u8;
            n += 1;
            acc &= (1 << bits) - 1;
        }
    }
    (count == CHARS && n == PAYLOAD_LEN).then_some(out)
}

/// Display form, e.g. `ALPK1.ornek.com.ABCD-EFGH-...` (8 groups of 4).
pub fn encode(addr: &ServerAddr, seed: &Seed) -> Zeroizing<String> {
    let mut payload = Zeroizing::new([0u8; PAYLOAD_LEN]);
    payload[..SEED_LEN].copy_from_slice(seed.as_bytes());
    payload[SEED_LEN..].copy_from_slice(&checksum(addr, seed.as_bytes()));
    let b32 = base32_encode(&payload);
    let mut out = Zeroizing::new(format!("{PREFIX}.{addr}."));
    for (i, c) in b32.chars().enumerate() {
        if i > 0 && i % 4 == 0 {
            out.push('-');
        }
        out.push(c);
    }
    out
}

/// Reads a typed or pasted code. Whitespace and invisible characters are removed first.
pub fn decode(text: &str) -> Result<(ServerAddr, Seed)> {
    if text.len() > MAX_INPUT * 4 {
        return Err(Error::TooLarge);
    }
    let clean = Zeroizing::new(crate::code::clean_pasted(text));
    if clean.len() > MAX_INPUT {
        return Err(Error::TooLarge);
    }
    let (first, rest) = clean.split_once('.').ok_or(Error::Format("recovery code"))?;
    if !first.eq_ignore_ascii_case(PREFIX) {
        let family = first.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("ALPK"));
        return Err(if family { Error::Version } else { Error::Prefix });
    }
    let (addr_part, secret_part) = rest.rsplit_once('.').ok_or(Error::Format("recovery code"))?;
    let addr = ServerAddr::parse(&addr_part.to_ascii_lowercase())?;
    let compact: Zeroizing<String> = Zeroizing::new(secret_part.chars().filter(|&c| c != '-').collect());
    let payload = base32_decode(&compact).ok_or(Error::Format("recovery code characters"))?;
    let seed: [u8; SEED_LEN] = payload[..SEED_LEN].try_into().expect("16 bytes");
    let seed = Seed::from_bytes(seed);
    let expected = checksum(&addr, seed.as_bytes());
    if !bool::from(subtle::ConstantTimeEq::ct_eq(&expected[..], &payload[SEED_LEN..])) {
        return Err(Error::Checksum);
    }
    Ok((addr, seed))
}
