//! One-click join messages (UYELIK §6.2): bodies of signed `MSG`s between a friend who wants to
//! join and the host of the room.
//!
//! A body is one JSON object: `{"v":1,"t":<type>,"room":<16 bytes>,"att":<16 bytes>, ...}`.
//! `room` is the host's random room id, `att` the attempt id the joiner chose. Extra fields by
//! type: `join-no` has `why`; `offer` has `sdp`; `answer` has `of` (SHA-256 of the exact offer
//! body bytes) and `sdp`. Nothing else is allowed: unknown fields, `null`, arrays, repeated keys
//! and fields that do not belong to the type are rejected. A different `v` is reported as
//! [`Error::Version`] so a receiver can drop it quietly.
//!
//! `t` and `why` are plain strings matched exactly (no other JSON form is accepted for them).
//!
//! The signature (`sign::sign_msg`) covers the exact body bytes; they are verified first and
//! parsed after. The SDP is only checked for size, its first line (`v=0`) and control characters
//! here; the app checks its content again before use.

use serde::{Deserialize, Serialize};

use crate::{Error, Result, b64, keys, strict_json, wire};

pub const VERSION: u32 = 1;
/// Largest SDP in an offer or answer, in bytes. Even if JSON escaping doubled every byte the
/// body would still fit the `MSG` limit (a real audio offer is a few KiB).
pub const MAX_SDP: usize = 15 * 1024;

pub type RoomId = [u8; 16];
pub type AttemptId = [u8; 16];

/// Why the host turned a request down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// No free place (members, open invites and pending joins).
    Full,
    /// The host said no.
    Refused,
    /// Not this room any more, joining is closed, or too many attempts in this room.
    Closed,
    /// Too many requests in a short time.
    TooFrequent,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    Request,
    /// The host is being asked.
    Wait,
    No(Refusal),
    Offer { sdp: String },
    Answer { offer: [u8; 32], sdp: String },
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinMsg {
    pub room: RoomId,
    pub attempt: AttemptId,
    pub kind: Kind,
}

impl Refusal {
    fn as_str(self) -> &'static str {
        match self {
            Refusal::Full => "full",
            Refusal::Refused => "refused",
            Refusal::Closed => "closed",
            Refusal::TooFrequent => "too-frequent",
        }
    }

    fn from_str(s: &str) -> Result<Refusal> {
        Ok(match s {
            "full" => Refusal::Full,
            "refused" => Refusal::Refused,
            "closed" => Refusal::Closed,
            "too-frequent" => Refusal::TooFrequent,
            _ => return Err(Error::Format("join refusal")),
        })
    }
}

const T_REQ: &str = "join-req";
const T_WAIT: &str = "join-wait";
const T_NO: &str = "join-no";
const T_OFFER: &str = "offer";
const T_ANSWER: &str = "answer";
const T_CANCEL: &str = "cancel";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Raw {
    v: u32,
    t: String,
    #[serde(with = "b64::array")]
    room: RoomId,
    #[serde(with = "b64::array")]
    att: AttemptId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    sdp: Option<String>,
}

/// A present optional field must hold a value: `null` is an error.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> core::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn check_sdp(s: &str) -> Result<()> {
    if s.len() > MAX_SDP {
        return Err(Error::TooLarge);
    }
    // The first line is exactly `v=0`.
    if !(s == "v=0" || s.starts_with("v=0\r\n") || s.starts_with("v=0\n")) {
        return Err(Error::Format("sdp"));
    }
    // Tab, CR and LF are the only control characters SDP text needs (`is_control` covers DEL).
    if s.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n')) {
        return Err(Error::Format("sdp control character"));
    }
    Ok(())
}

/// Encodes a body. Fails if the SDP breaks the rules above or the body would not fit a `MSG`.
pub fn encode(m: &JoinMsg) -> Result<Vec<u8>> {
    let (t, why, of, sdp) = match &m.kind {
        Kind::Request => (T_REQ, None, None, None),
        Kind::Wait => (T_WAIT, None, None, None),
        Kind::No(r) => (T_NO, Some(r.as_str().to_owned()), None, None),
        Kind::Offer { sdp } => (T_OFFER, None, None, Some(sdp.clone())),
        Kind::Answer { offer, sdp } => (T_ANSWER, None, Some(b64::encode(offer)), Some(sdp.clone())),
        Kind::Cancel => (T_CANCEL, None, None, None),
    };
    if let Some(s) = &sdp {
        check_sdp(s)?;
    }
    let raw = Raw { v: VERSION, t: t.to_owned(), room: m.room, att: m.attempt, why, of, sdp };
    let bytes = serde_json::to_vec(&raw).map_err(|_| Error::Format("join body"))?;
    if bytes.len() > wire::limits::MSG_BODY {
        return Err(Error::TooLarge);
    }
    Ok(bytes)
}

/// Parses a body whose signature was already verified.
pub fn parse(bytes: &[u8]) -> Result<JoinMsg> {
    if bytes.len() > wire::limits::MSG_BODY {
        return Err(Error::TooLarge);
    }
    strict_json::check_no_arrays(bytes)?;
    // The version is read first so that a newer body is told apart from a broken one.
    #[derive(Deserialize)]
    struct Ver {
        v: u32,
    }
    let ver: Ver = serde_json::from_slice(bytes).map_err(|_| Error::Format("join body"))?;
    if ver.v != VERSION {
        return Err(Error::Version);
    }
    let r: Raw = serde_json::from_slice(bytes).map_err(|_| Error::Format("join body"))?;
    let kind = match (r.t.as_str(), r.why, r.of, r.sdp) {
        (T_REQ, None, None, None) => Kind::Request,
        (T_WAIT, None, None, None) => Kind::Wait,
        (T_NO, Some(why), None, None) => Kind::No(Refusal::from_str(&why)?),
        (T_OFFER, None, None, Some(sdp)) => {
            check_sdp(&sdp)?;
            Kind::Offer { sdp }
        }
        (T_ANSWER, None, Some(of), Some(sdp)) => {
            check_sdp(&sdp)?;
            Kind::Answer { offer: b64::decode_fixed(&of)?, sdp }
        }
        (T_CANCEL, None, None, None) => Kind::Cancel,
        _ => return Err(Error::Format("join body fields")),
    };
    Ok(JoinMsg { room: r.room, attempt: r.att, kind })
}

/// What an answer carries to bind itself to one offer: SHA-256 of the offer body as sent.
pub fn offer_hash(offer_body: &[u8]) -> [u8; 32] {
    keys::sha256(offer_body)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: RoomId = [1; 16];
    const ATT: AttemptId = [2; 16];
    const SDP: &str = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";

    fn msg(kind: Kind) -> JoinMsg {
        JoinMsg { room: ROOM, attempt: ATT, kind }
    }

    #[test]
    fn fixed_encoding() {
        // The layout is part of the protocol: it must not change once released.
        let b = encode(&msg(Kind::No(Refusal::TooFrequent))).unwrap();
        assert_eq!(
            std::str::from_utf8(&b).unwrap(),
            r#"{"v":1,"t":"join-no","room":"AQEBAQEBAQEBAQEBAQEBAQ","att":"AgICAgICAgICAgICAgICAg","why":"too-frequent"}"#
        );
        let b = encode(&msg(Kind::Answer { offer: [3; 32], sdp: SDP.into() })).unwrap();
        assert_eq!(
            std::str::from_utf8(&b).unwrap(),
            r#"{"v":1,"t":"answer","room":"AQEBAQEBAQEBAQEBAQEBAQ","att":"AgICAgICAgICAgICAgICAg","of":"AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM","sdp":"v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n"}"#
        );
    }

    #[test]
    fn roundtrip() {
        for k in [
            Kind::Request,
            Kind::Wait,
            Kind::No(Refusal::Full),
            Kind::No(Refusal::Refused),
            Kind::No(Refusal::Closed),
            Kind::No(Refusal::TooFrequent),
            Kind::Offer { sdp: SDP.into() },
            Kind::Answer { offer: [9; 32], sdp: SDP.into() },
            Kind::Cancel,
        ] {
            let m = msg(k);
            assert_eq!(parse(&encode(&m).unwrap()).unwrap(), m);
        }
    }

    #[test]
    fn strict() {
        let base = r#""room":"AQEBAQEBAQEBAQEBAQEBAQ","att":"AgICAgICAgICAgICAgICAg""#;
        let p = |s: String| parse(s.as_bytes());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base}}}"#)).is_ok());
        // newer version: told apart
        assert_eq!(p(format!(r#"{{"v":2,"t":"join-req",{base}}}"#)), Err(Error::Version));
        // unknown type, unknown field, field of another type, null, duplicate, array
        assert!(p(format!(r#"{{"v":1,"t":"join-maybe",{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base},"x":1}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base},"why":"full"}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base},"sdp":"v=0"}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-no",{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-no",{base},"why":null}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-no",{base},"why":"maybe"}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base},"t":"cancel"}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":["v=0"]}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"offer",{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"answer",{base},"sdp":"v=0"}}"#)).is_err());
        // wrong lengths
        assert!(p(r#"{"v":1,"t":"join-req","room":"AQEB","att":"AgICAgICAgICAgICAgICAg"}"#.into()).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"answer",{base},"of":"AwMD","sdp":"v=0"}}"#)).is_err());
        // sdp rules
        assert!(p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":"x=0"}}"#)).is_err());
        // The first line is exactly `v=0`; SDP values are built with JSON escapes.
        let offer = |sdp: &str| p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":{}}}"#, serde_json::to_string(sdp).unwrap()));
        assert_eq!(offer("v=01\r\n"), Err(Error::Format("sdp")));
        assert_eq!(offer("v=0 \r\n"), Err(Error::Format("sdp")));
        assert_eq!(offer("x=0\r\n"), Err(Error::Format("sdp")));
        assert!(offer("v=0").is_ok());
        assert!(offer("v=0\n").is_ok());
        assert!(offer("v=0\r\no=x").is_ok());
        // control characters after a valid first line
        for c in ["\u{0}", "\u{1b}", "\u{7f}", "\u{85}", "\u{2028}"] {
            let r = offer(&format!("v=0\r\n{c}"));
            if c == "\u{2028}" {
                assert!(r.is_ok(), "U+2028 is not a control character");
            } else {
                assert_eq!(r, Err(Error::Format("sdp control character")), "{c:?}");
            }
        }
        assert!(p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":"v=0\r\n\t"}}"#)).is_ok());
        // size: exactly the limit is fine, one byte more is not
        let full = format!("v=0\r\n{}", "a".repeat(MAX_SDP - 5));
        assert_eq!(full.len(), MAX_SDP);
        let js = |x: &str| serde_json::to_string(x).unwrap();
        assert!(p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":{}}}"#, js(&full))).is_ok());
        let big = format!("{full}a");
        assert_eq!(encode(&msg(Kind::Offer { sdp: big.clone() })), Err(Error::TooLarge));
        assert_eq!(p(format!(r#"{{"v":1,"t":"offer",{base},"sdp":{}}}"#, js(&big))), Err(Error::TooLarge));
        // `t` and `why` only as plain strings (no externally tagged enum forms)
        assert!(p(format!(r#"{{"v":1,"t":{{"join-req":null}},{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":{{"join-req":{{}}}},{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-no",{base},"why":{{"full":null}}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"Join-Req",{base}}}"#)).is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-no",{base},"why":"Full"}}"#)).is_err());
        // non-canonical base64 (non-zero trailing bits, padding)
        assert!(p(r#"{"v":1,"t":"join-req","room":"AQEBAQEBAQEBAQEBAQEBAR","att":"AgICAgICAgICAgICAgICAg"}"#.into()).is_err());
        assert!(p(r#"{"v":1,"t":"join-req","room":"AQEBAQEBAQEBAQEBAQEBAQ==","att":"AgICAgICAgICAgICAgICAg"}"#.into()).is_err());
        // not an object / trailing data
        assert!(parse(b"[1]").is_err());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base}}} "#)).is_ok());
        assert!(p(format!(r#"{{"v":1,"t":"join-req",{base}}}x"#)).is_err());
    }

    #[test]
    fn largest_sdp_fits_a_msg() {
        // Worst case for escaping: every byte a line end (or tab), exactly at the limit.
        let rest = MAX_SDP - 3;
        let sdp = format!("v=0{}{}", "\r\n".repeat(rest / 2), "\t".repeat(rest % 2));
        assert_eq!(sdp.len(), MAX_SDP);
        let b = encode(&msg(Kind::Answer { offer: [0; 32], sdp })).unwrap();
        assert!(b.len() <= wire::limits::MSG_BODY);
    }

    #[test]
    fn offer_hash_is_sha256() {
        // FIPS 180-2 test vector
        let want = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let got: String = offer_hash(b"abc").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(got, want);
    }
}
