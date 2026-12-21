//! Nickname rule, identical to `sanitizeNick` in src/lib/invite/codec.ts:
//! drop control, format (bidi, zero-width), private-use, unassigned, line and paragraph
//! separator characters; collapse whitespace runs to one space; trim; at most 32 characters;
//! trim again (truncation can leave a trailing space). Both sides change together.
//!
//! Signed profiles must carry an already normalized, non-empty nickname: [`validate`]
//! rejects anything that [`normalize`] would change. `normalize` is idempotent, so every
//! non-empty result of it passes `validate`.

use unicode_general_category::{GeneralCategory as G, get_general_category};

use crate::{Error, Result};

pub const MAX_CHARS: usize = 32;

fn dropped(c: char) -> bool {
    matches!(
        get_general_category(c),
        G::Control | G::Format | G::PrivateUse | G::Unassigned | G::LineSeparator | G::ParagraphSeparator | G::Surrogate
    )
}

/// Same steps and order as the TypeScript version.
pub fn normalize(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut pending_space = false;
    for c in raw.chars().filter(|&c| !dropped(c)) {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    let mut cut: String = out.chars().take(MAX_CHARS).collect();
    cut.truncate(cut.trim_end().len());
    cut
}

pub fn validate(nick: &str) -> Result<()> {
    if nick.is_empty() || nick.chars().count() > MAX_CHARS || normalize(nick) != nick {
        return Err(Error::Nick);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_like_codec_ts() {
        assert_eq!(normalize("  Ali \t\n Veli  "), "Ali Veli");
        assert_eq!(normalize("A\u{202E}li\u{200B}"), "Ali");
        assert_eq!(normalize("a\u{0085}b"), "ab"); // NEL is Cc: removed before whitespace collapsing
        assert_eq!(normalize("a\u{00A0}\u{3000}b"), "a b");
        assert_eq!(normalize(&"ş".repeat(40)).chars().count(), 32);
        // Truncation must not leave a trailing space.
        assert_eq!(normalize(&format!("{} b", "a".repeat(31))), "a".repeat(31));
    }

    #[test]
    fn idempotent_and_valid() {
        for s in ["  x  y ", &format!("{} b", "a".repeat(31)), "\u{200B}\u{202E}ab\u{3000}c", &"ğ ".repeat(40)] {
            let n = normalize(s);
            assert_eq!(normalize(&n), n);
            assert!(n.is_empty() || validate(&n).is_ok(), "{n:?}");
        }
    }

    #[test]
    fn validate_rules() {
        assert!(validate("Ali").is_ok());
        assert!(validate("Ali Veli").is_ok());
        assert!(validate("").is_err());
        assert!(validate(" Ali").is_err());
        assert!(validate("Ali  Veli").is_err());
        assert!(validate("A\u{200B}li").is_err());
        assert!(validate(&"a".repeat(33)).is_err());
        assert!(validate(&format!("{} ", "a".repeat(31))).is_err());
    }
}
