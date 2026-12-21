//! Unpadded base64url for binary values in JSON (UYELIK §3.2). Decoding is strict:
//! padding, other alphabets and non-zero trailing bits are rejected, so each value has one spelling.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::{Error, Result};

pub fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode(s: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(s).map_err(|_| Error::Format("base64url"))
}

pub fn decode_fixed<const N: usize>(s: &str) -> Result<[u8; N]> {
    decode(s)?.try_into().map_err(|_| Error::Format("base64url length"))
}

/// `#[serde(with = "alp_protocol::b64::bytes")]` for `Vec<u8>`.
pub mod bytes {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    pub fn serialize<S: Serializer>(v: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&super::encode(v))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let s = String::deserialize(d)?;
        super::decode(&s).map_err(D::Error::custom)
    }
}

/// `#[serde(with = "alp_protocol::b64::array")]` for `[u8; N]`.
pub mod array {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    pub fn serialize<S: Serializer, const N: usize>(v: &[u8; N], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&super::encode(v))
    }

    pub fn deserialize<'de, D: Deserializer<'de>, const N: usize>(d: D) -> Result<[u8; N], D::Error> {
        let s = String::deserialize(d)?;
        super::decode_fixed(&s).map_err(D::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict() {
        assert_eq!(decode("AQID").unwrap(), [1, 2, 3]);
        assert!(decode("AQI=").is_err()); // padding
        assert!(decode("AQJ").is_err()); // non-zero trailing bits (canonical is "AQI")
        assert!(decode("A+/a").is_err()); // standard alphabet
        assert!(decode("A").is_err());
        assert_eq!(encode(&[0xfb, 0xff]), "-_8");
    }
}
