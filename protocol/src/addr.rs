//! Canonical server address (UYELIK §3.2): lowercase ASCII host name, no trailing dot,
//! optional `:port` that is omitted when it is 443. Anything else is rejected, never fixed up,
//! because the address is signed in AUTH/DELETE/PROFILE/MSG/BIND and must match byte for byte.
//!
//! IP literals are rejected (UYELIK §7: the app connects only to `wss://<host>/ws`).
//! `localhost` is accepted here; the app allows it only in test builds.

use crate::{Error, Result};
use core::fmt;

pub const MAX_LEN: usize = 253 + 6;

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct ServerAddr(String);

impl ServerAddr {
    pub fn parse(s: &str) -> Result<Self> {
        if s.is_empty() || s.len() > MAX_LEN {
            return Err(Error::Address);
        }
        let (host, port) = match s.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (s, None),
        };
        if let Some(p) = port {
            // Digits only, no leading zero, 1..=65535, and 443 must be omitted.
            if p.is_empty() || p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) || p.starts_with('0') {
                return Err(Error::Address);
            }
            let n: u32 = p.parse().map_err(|_| Error::Address)?;
            if n == 0 || n > 65535 || n == 443 {
                return Err(Error::Address);
            }
        }
        if !valid_host(host) {
            return Err(Error::Address);
        }
        Ok(ServerAddr(s.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn as_bytes(&self) -> &[u8] {
        self.0.as_bytes()
    }

    /// Host part without the port.
    pub fn host(&self) -> &str {
        self.0.split(':').next().unwrap_or(&self.0)
    }

    pub fn is_localhost(&self) -> bool {
        self.host() == "localhost"
    }
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host == "localhost" {
        return true;
    }
    let labels: Vec<&str> = host.split('.').collect();
    // At least two labels; empty labels (leading, trailing or double dot) are invalid.
    if labels.len() < 2 {
        return false;
    }
    for l in &labels {
        if l.is_empty()
            || l.len() > 63
            || l.starts_with('-')
            || l.ends_with('-')
            || !l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return false;
        }
    }
    // URL parsers (WHATWG "ends in a number") treat a host whose last label is a number as an
    // IPv4 address: all digits, or "0x" followed by hex digits (e.g. "1.0x7f" = 1.0.0.127).
    // Such hosts are rejected so the address can never resolve as an IP literal.
    labels.last().is_some_and(|t| !ends_in_number(t))
}

fn ends_in_number(label: &str) -> bool {
    label.bytes().all(|b| b.is_ascii_digit())
        || label.strip_prefix("0x").is_some_and(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))
}

impl fmt::Display for ServerAddr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl fmt::Debug for ServerAddr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ServerAddr({})", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_canonical() {
        for s in ["ornek.com", "voice.ornek.com", "ornek.com:8443", "a-b.c1.io", "localhost", "localhost:3000", "xn--rnek-0qa.com", "a.0xg", "a.x0ff", "a.ox1"] {
            assert!(ServerAddr::parse(s).is_ok(), "{s}");
        }
    }

    #[test]
    fn rejects_non_canonical() {
        for s in [
            "", "Ornek.com", "ornek.com.", "ornek.com:443", "ornek.com:0", "ornek.com:08443", "ornek.com:65536",
            "ornek.com:", "1.2.3.4", "1.2.3.4:80", "[::1]", "::1", "user@ornek.com", "ornek.com/ws", "wss://ornek.com",
            "ornek", "-a.com", "a-.com", "a..com", ".a.com", "örnek.com", "a_b.com", "ornek.com:80:80", " ornek.com",
            "1.0x7f", "0x7f.0x1", "a.0x", "a.0xff", "127.0.0.01", "a.123",
        ] {
            assert!(ServerAddr::parse(s).is_err(), "{s:?}");
        }
    }
}
