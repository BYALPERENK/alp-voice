//! Membership invite (`ALPU1`) and friend code (`ALPA1`), UYELIK §4.1.
//!
//! Same layout as the room code in src/lib/invite/codec.ts:
//! `PREFIX.<base64url(deflate-raw(JSON))>.<CRC32 of the data part, 8 lowercase hex>`.
//! CRC32 only catches copy/paste damage; it is not a security check.
//!
//! JSON content: version, server address, inviter account id and generation (absent in the
//! administrator's first invite), inviter nickname (preview only, never trusted), expiry
//! (Unix seconds) and the 16-byte invite secret S.

use std::io::Write;

use flate2::write::DeflateEncoder;
use flate2::{Compression, Decompress, FlushDecompress, Status};
use serde::{Deserialize, Serialize};

use crate::addr::ServerAddr;
use crate::keys::{INVITE_SECRET_LEN, InviteSecret};
use crate::{Error, Result, b64, nick};

pub const VERSION: u32 = 1;
pub const MAX_CODE_CHARS: usize = 2048;
pub const MAX_PASTE_CHARS: usize = 4 * MAX_CODE_CHARS;
pub const MAX_JSON_BYTES: usize = 2048;

/// Which box a pasted code belongs to; lets every paste field name the right place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeKind {
    /// `ALPV1`: room invite / answer (handled by the TypeScript codec).
    Room,
    /// `ALPU1`: membership invite.
    Membership,
    /// `ALPA1`: friend code between existing members.
    Friend,
    /// `ALPK1`: recovery code.
    Recovery,
}

impl CodeKind {
    pub fn prefix(self) -> &'static str {
        match self {
            CodeKind::Room => "ALPV1",
            CodeKind::Membership => "ALPU1",
            CodeKind::Friend => "ALPA1",
            CodeKind::Recovery => "ALPK1",
        }
    }
}

/// Characters messaging apps may add when copying: whitespace, soft hyphen, zero-width,
/// bidi and other invisible characters. Same set as `INVISIBLE` in codec.ts.
fn invisible(c: char) -> bool {
    c.is_whitespace()
        || matches!(c,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
            | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}'
            | '\u{3164}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{FFA0}')
}

pub fn clean_pasted(text: &str) -> String {
    text.chars().filter(|&c| !invisible(c)).collect()
}

/// Recognizes the code family from its prefix (case-insensitive), without validating the rest.
pub fn detect(text: &str) -> Option<CodeKind> {
    let clean = clean_pasted(text.get(..text.len().min(64)).unwrap_or(text));
    let head = clean.split('.').next()?;
    [CodeKind::Room, CodeKind::Membership, CodeKind::Friend, CodeKind::Recovery]
        .into_iter()
        .find(|k| head.eq_ignore_ascii_case(k.prefix()))
}

#[derive(Serialize, Deserialize)]
struct Json {
    v: u32,
    s: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    a: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    g: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    n: Option<String>,
    e: u64,
    k: String,
}

/// Decoded content of an `ALPU1` / `ALPA1` code.
pub struct InviteCode {
    pub kind: CodeKind,
    pub addr: ServerAddr,
    /// `None` only in the administrator's first invite (membership only).
    pub inviter: Option<Inviter>,
    /// Unix seconds. The server is the authority on expiry; this is for display.
    pub expires: u64,
    pub secret: InviteSecret,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inviter {
    pub account: [u8; 32],
    pub generation: u32,
    /// Untrusted preview; the redeemer must not treat it as the friend's verified name.
    pub nick: String,
}

/// Inflates raw DEFLATE. The input must be exactly one complete stream (final block seen, no
/// bytes after it) whose output is at most [`MAX_JSON_BYTES`].
fn inflate_exact(input: &[u8]) -> Result<zeroize::Zeroizing<Vec<u8>>> {
    let mut d = Decompress::new(false);
    let mut out = zeroize::Zeroizing::new(Vec::with_capacity(MAX_JSON_BYTES + 1));
    let status = d.decompress_vec(input, &mut out, FlushDecompress::Finish).map_err(|_| Error::Format("inflate"))?;
    if out.len() > MAX_JSON_BYTES {
        return Err(Error::TooLarge);
    }
    if status != Status::StreamEnd {
        return Err(Error::Format("deflate stream not finished"));
    }
    if d.total_in() != input.len() as u64 {
        return Err(Error::Format("bytes after deflate stream"));
    }
    Ok(out)
}

fn crc_hex(data: &[u8]) -> String {
    format!("{:08x}", crc32fast::hash(data))
}

pub fn encode(c: &InviteCode) -> Result<String> {
    if c.kind != CodeKind::Membership && c.kind != CodeKind::Friend {
        return Err(Error::Prefix);
    }
    if c.kind == CodeKind::Friend && c.inviter.is_none() {
        return Err(Error::Format("friend code without inviter"));
    }
    if let Some(i) = &c.inviter {
        if i.generation == 0 {
            return Err(Error::Range("inviter generation"));
        }
        nick::validate(&i.nick)?;
        crate::keys::public_key(&i.account)?;
    }
    let json = Json {
        v: VERSION,
        s: c.addr.as_str().to_owned(),
        a: c.inviter.as_ref().map(|i| b64::encode(&i.account)),
        g: c.inviter.as_ref().map(|i| i.generation),
        n: c.inviter.as_ref().map(|i| i.nick.clone()),
        e: c.expires,
        k: b64::encode(c.secret.as_bytes()),
    };
    let bytes = zeroize::Zeroizing::new(serde_json::to_vec(&json).map_err(|_| Error::Format("json"))?);
    if bytes.len() > MAX_JSON_BYTES {
        return Err(Error::TooLarge);
    }
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::best());
    enc.write_all(&bytes).map_err(|_| Error::Format("deflate"))?;
    let data = b64::encode(&enc.finish().map_err(|_| Error::Format("deflate"))?);
    let code = format!("{}.{}.{}", c.kind.prefix(), data, crc_hex(data.as_bytes()));
    if code.len() > MAX_CODE_CHARS {
        return Err(Error::TooLarge);
    }
    Ok(code)
}

pub fn decode(text: &str) -> Result<InviteCode> {
    if text.len() > MAX_PASTE_CHARS * 4 {
        return Err(Error::TooLarge);
    }
    let code = clean_pasted(text);
    if code.is_empty() {
        return Err(Error::Format("empty"));
    }
    if code.len() > MAX_CODE_CHARS {
        return Err(Error::TooLarge);
    }
    let parts: Vec<&str> = code.split('.').collect();
    let kind = match detect(&code) {
        Some(k @ (CodeKind::Membership | CodeKind::Friend)) => k,
        Some(_) => return Err(Error::Prefix),
        None => {
            let head = parts[0];
            let family = ["ALPU", "ALPA"].iter().any(|f| head.get(..4).is_some_and(|p| p.eq_ignore_ascii_case(f)));
            return Err(if family { Error::Version } else { Error::Prefix });
        }
    };
    if parts.len() != 3 {
        return Err(Error::Format("part count"));
    }
    let (data, sum) = (parts[1], parts[2]);
    if sum.len() != 8 || !sum.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(Error::Format("checksum"));
    }
    if crc_hex(data.as_bytes()) != sum.to_ascii_lowercase() {
        return Err(Error::Checksum);
    }
    let compressed = b64::decode(data)?;
    let json = inflate_exact(&compressed)?;
    crate::strict_json::check_no_arrays(&json)?;
    let j: Json = serde_json::from_slice(&json).map_err(|_| Error::Format("json"))?;
    if j.v != VERSION {
        return Err(Error::Version);
    }
    let addr = ServerAddr::parse(&j.s)?;
    let inviter = match (j.a, j.g, j.n) {
        (Some(a), Some(g), Some(n)) => {
            if g == 0 {
                return Err(Error::Range("inviter generation"));
            }
            nick::validate(&n)?;
            let account = b64::decode_fixed::<32>(&a)?;
            crate::keys::public_key(&account)?;
            Some(Inviter { account, generation: g, nick: n })
        }
        (None, None, None) => None,
        _ => return Err(Error::Format("inviter fields")),
    };
    if kind == CodeKind::Friend && inviter.is_none() {
        return Err(Error::Format("friend code without inviter"));
    }
    let secret = zeroize::Zeroizing::new(b64::decode_fixed::<INVITE_SECRET_LEN>(&j.k)?);
    Ok(InviteCode { kind, addr, inviter, expires: j.e, secret: InviteSecret::from_bytes(*secret) })
}
