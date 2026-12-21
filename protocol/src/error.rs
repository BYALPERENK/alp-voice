use core::fmt;

/// Why an input was rejected. The `&'static str` names the field or step (for logs only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// Wrong structure: length, field count, encoding.
    Format(&'static str),
    /// A number is outside its range (zero generation, overflow, expiry).
    Range(&'static str),
    /// Server address is not in canonical form.
    Address,
    /// Nickname is empty, too long or contains forbidden characters.
    Nick,
    /// Signature, HMAC or AEAD tag did not verify.
    Signature,
    /// Public key is not a valid, non-weak Ed25519 point.
    Key,
    /// Code: unknown prefix.
    Prefix,
    /// Code: known family but unsupported version.
    Version,
    /// Code: checksum mismatch (copy/paste damage).
    Checksum,
    /// Code or payload exceeds its size limit.
    TooLarge,
    /// The operating system random source failed.
    Random,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Format(w) => write!(f, "bad format: {w}"),
            Error::Range(w) => write!(f, "out of range: {w}"),
            Error::Address => f.write_str("server address is not canonical"),
            Error::Nick => f.write_str("invalid nickname"),
            Error::Signature => f.write_str("signature check failed"),
            Error::Key => f.write_str("invalid public key"),
            Error::Prefix => f.write_str("unknown code prefix"),
            Error::Version => f.write_str("unsupported code version"),
            Error::Checksum => f.write_str("code checksum mismatch"),
            Error::TooLarge => f.write_str("too large"),
            Error::Random => f.write_str("random source failed"),
        }
    }
}

impl std::error::Error for Error {}
