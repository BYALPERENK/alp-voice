//! Strict JSON gate (UYELIK §3.2 "Yinelenen alan adı içeren gövde reddedilir").
//!
//! serde rejects duplicate *known* struct fields but silently ignores duplicate unknown ones,
//! and derived structs also accept a JSON array in field order. Every untrusted JSON document
//! goes through [`check`] first: the top level must be an object and no object at any depth may
//! repeat a key. serde_json's recursion limit (128) still applies.
//!
//! [`check_no_arrays`] additionally rejects arrays anywhere. Messages from the app to the
//! server and codes contain no arrays, so this also stops a nested struct from being spelled
//! as an array. Server-to-app messages need arrays; there an array-spelled struct still goes
//! through the same type checks, so it is only an alternative spelling of the same data.

use std::collections::HashSet;

use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::{Error, Result};

pub fn check(bytes: &[u8]) -> Result<()> {
    run(bytes, true)
}

pub fn check_no_arrays(bytes: &[u8]) -> Result<()> {
    run(bytes, false)
}

fn run(bytes: &[u8], arrays: bool) -> Result<()> {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let is_object = Node { arrays }.deserialize(&mut de).map_err(|_| Error::Format("json"))?;
    de.end().map_err(|_| Error::Format("json trailing"))?;
    if !is_object {
        return Err(Error::Format("json not an object"));
    }
    Ok(())
}

/// Walks one value; returns whether it was an object.
#[derive(Clone, Copy)]
struct Node {
    arrays: bool,
}

impl<'de> DeserializeSeed<'de> for Node {
    type Value = bool;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> core::result::Result<bool, D::Error> {
        d.deserialize_any(NodeVisitor { arrays: self.arrays })
    }
}

struct NodeVisitor {
    arrays: bool,
}

impl<'de> Visitor<'de> for NodeVisitor {
    type Value = bool;

    fn expecting(&self, f: &mut core::fmt::Formatter) -> core::fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_str<E: de::Error>(self, _: &str) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_unit<E: de::Error>(self) -> core::result::Result<bool, E> {
        Ok(false)
    }
    fn visit_none<E: de::Error>(self) -> core::result::Result<bool, E> {
        Ok(false)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> core::result::Result<bool, A::Error> {
        if !self.arrays {
            return Err(de::Error::custom("arrays not allowed"));
        }
        while seq.next_element_seed(Node { arrays: true })?.is_some() {}
        Ok(false)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> core::result::Result<bool, A::Error> {
        let mut keys = HashSet::new();
        while let Some(k) = map.next_key::<String>()? {
            if !keys.insert(k) {
                return Err(de::Error::custom("duplicate key"));
            }
            map.next_value_seed(Node { arrays: self.arrays })?;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::{check, check_no_arrays};

    #[test]
    fn rules() {
        assert!(check(br#"{"a":1,"b":{"c":[1,{"d":2}]}}"#).is_ok());
        assert!(check(br#"{"a":1,"a":1}"#).is_err());
        assert!(check(br#"{"x":{"y":1,"y":2}}"#).is_err());
        assert!(check(br#"{"x":[{"y":1,"y":2}]}"#).is_err());
        assert!(check(br#"{"a\u0062":1,"ab":2}"#).is_err()); // same key after unescaping
        assert!(check(br#"[1,2]"#).is_err());
        assert!(check(br#""s""#).is_err());
        assert!(check(br#"{"a":1} x"#).is_err());
        assert!(check(br#"{"a":1}{"b":2}"#).is_err());
        assert!(check(&[b'['; 200]).is_err()); // recursion limit, no stack overflow
        assert!(check(br#"{"a":[1]}"#).is_ok());
        assert!(check_no_arrays(br#"{"a":[1]}"#).is_err());
        assert!(check_no_arrays(br#"{"a":{"b":[]}}"#).is_err());
        assert!(check_no_arrays(br#"{"a":{"b":1}}"#).is_ok());
    }
}
