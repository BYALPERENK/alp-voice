//! Behaviour tests: round trips, tampering and malformed input.

use alp_protocol::addr::ServerAddr;
use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::code::{self, CodeKind, InviteCode, Inviter};
use alp_protocol::keys::{self, InviteSecret, Seed};
use alp_protocol::profile::Profile;
use alp_protocol::{Error, backup, fields, recovery, sign};

fn addr() -> ServerAddr {
    ServerAddr::parse("ornek.com").unwrap()
}

struct User {
    seed: Seed,
    device: ed25519_dalek::SigningKey,
    cert: Cert,
}

fn user(seed_byte: u8, generation: u32) -> User {
    let seed = Seed::from_bytes([seed_byte; 16]);
    let device = ed25519_dalek::SigningKey::from_bytes(&[seed_byte.wrapping_add(100); 32]);
    let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), generation).unwrap();
    User { seed, device, cert }
}

#[test]
fn fields_roundtrip_and_strictness() {
    let enc = fields::encode("AUTH", &[b"a", b"", b"xyz"]);
    assert_eq!(fields::decode("AUTH", &enc, 3).unwrap(), vec![&b"a"[..], b"", b"xyz"]);
    assert!(fields::decode("AUTH", &enc, 2).is_err()); // trailing bytes
    assert!(fields::decode("AUTH", &enc, 4).is_err()); // missing field
    assert!(fields::decode("MSG", &enc, 3).is_err()); // other type
    assert!(fields::decode("AUT", &enc, 3).is_err()); // prefix of the type
    let mut long = enc.clone();
    long.push(0);
    assert!(fields::decode("AUTH", &long, 3).is_err());
    assert!(fields::decode("AUTH", &enc[..enc.len() - 1], 3).is_err());
}

#[test]
fn cert_roundtrip_and_every_bit_flip_rejected() {
    let u = user(1, 1);
    let parsed = Cert::parse(u.cert.raw()).unwrap();
    assert_eq!(parsed, u.cert);
    assert_eq!(parsed.account(), &u.seed.account_id());
    assert_eq!(parsed.generation(), 1);
    for i in 0..u.cert.raw().len() {
        let mut raw = u.cert.raw().to_vec();
        raw[i] ^= 1;
        assert!(Cert::parse(&raw).is_err(), "flip at byte {i} accepted");
    }
    assert!(Cert::parse(&u.cert.raw()[..u.cert.raw().len() - 1]).is_err());
    let master = u.seed.master_key();
    assert_eq!(Cert::issue(&master, &u.device.verifying_key(), 0), Err(Error::Range("generation")));
    // Cert signed by another master key but claiming this account.
    let other = user(2, 1);
    let body = fields::encode("CERT", &[u.seed.account_id().as_slice(), u.device.verifying_key().as_bytes(), &1u32.to_be_bytes()]);
    let mut forged = body.clone();
    forged.extend_from_slice(&ed25519_dalek::Signer::sign(&other.seed.master_key(), &body).to_bytes());
    assert_eq!(Cert::parse(&forged), Err(Error::Signature));
    // Generation zero inside a correctly signed record.
    let body0 = fields::encode("CERT", &[u.seed.account_id().as_slice(), u.device.verifying_key().as_bytes(), &0u32.to_be_bytes()]);
    let mut zero = body0.clone();
    zero.extend_from_slice(&ed25519_dalek::Signer::sign(&master, &body0).to_bytes());
    assert!(Cert::parse(&zero).is_err());
}

#[test]
fn cert_rejects_weak_device_key() {
    let master = Seed::from_bytes([3; 16]).master_key();
    // Identity point (small order) encoded as y = 1.
    let mut weak = [0u8; 32];
    weak[0] = 1;
    let body = fields::encode("CERT", &[master.verifying_key().as_bytes(), &weak, &1u32.to_be_bytes()]);
    let mut raw = body.clone();
    raw.extend_from_slice(&ed25519_dalek::Signer::sign(&master, &body).to_bytes());
    assert_eq!(Cert::parse(&raw), Err(Error::Key));
}

#[test]
fn auth_binds_every_field() {
    let u = user(4, 2);
    let a = addr();
    let nonce = [7u8; 32];
    let body = br#"{"op":"login"}"#;
    let sig = sign::sign_auth(&u.device, &u.cert, &a, &nonce, body).unwrap();
    sign::verify_auth(&u.cert, &a, &nonce, body, &sig).unwrap();
    assert!(sign::verify_auth(&u.cert, &a, &[8u8; 32], body, &sig).is_err());
    assert!(sign::verify_auth(&u.cert, &ServerAddr::parse("baska.com").unwrap(), &nonce, body, &sig).is_err());
    assert!(sign::verify_auth(&u.cert, &a, &nonce, br#"{"op":"recover"}"#, &sig).is_err());
    // Same device key, other generation: the signature does not carry over.
    let u3 = Cert::issue(&u.seed.master_key(), &u.device.verifying_key(), 3).unwrap();
    assert!(sign::verify_auth(&u3, &a, &nonce, body, &sig).is_err());
    // Signing with a key that does not match the certificate is refused.
    let other = user(5, 1);
    assert_eq!(sign::sign_auth(&other.device, &u.cert, &a, &nonce, body), Err(Error::Key));
}

#[test]
fn signature_types_do_not_cross() {
    let u = user(6, 1);
    let a = addr();
    let nonce = [9u8; 32];
    let peer = user(7, 1);
    // MSG body chosen so that its bytes equal an AUTH body: still not valid as AUTH.
    let body = b"same bytes";
    let msg_sig = sign::sign_msg(&u.device, &u.cert, &a, peer.cert.account(), body).unwrap();
    assert!(sign::verify_auth(&u.cert, &a, &nonce, body, &msg_sig).is_err());
    sign::verify_msg(&u.cert, &a, peer.cert.account(), body, &msg_sig).unwrap();
    assert!(sign::verify_msg(&u.cert, &a, u.cert.account(), body, &msg_sig).is_err()); // other recipient
    // DELETE requires the master key; a device-key signature fails.
    let del = sign::sign_delete(&u.seed.master_key(), &a, &nonce);
    sign::verify_delete(&u.seed.account_id(), &a, &nonce, &del).unwrap();
    let fake = ed25519_dalek::Signer::sign(&u.device, &sign::delete_message(&a, &nonce, &u.seed.account_id())).to_bytes();
    assert!(sign::verify_delete(&u.seed.account_id(), &a, &nonce, &fake).is_err());
}

#[test]
fn profile_rules() {
    let u = user(10, 2);
    let a = addr();
    let p = Profile::sign(&u.device, &u.cert, &a, 1, "Ali Veli").unwrap();
    let q = Profile::parse(p.raw(), &u.cert, &a).unwrap();
    assert_eq!(q.nick(), "Ali Veli");
    assert_eq!(q.version(), (2, 1));
    assert_eq!(Profile::parse(p.raw(), &u.cert, &ServerAddr::parse("baska.com").unwrap()), Err(Error::Address));
    let newer = Cert::issue(&u.seed.master_key(), &u.device.verifying_key(), 3).unwrap();
    assert!(Profile::parse(p.raw(), &newer, &a).is_err());
    assert!(Profile::parse(p.raw(), &user(11, 2).cert, &a).is_err());
    assert_eq!(Profile::sign(&u.device, &u.cert, &a, 1, " Ali"), Err(Error::Nick));
    assert_eq!(Profile::sign(&u.device, &u.cert, &a, 0, "Ali"), Err(Error::Range("profile sequence")));
    for i in 0..p.raw().len() {
        let mut raw = p.raw().to_vec();
        raw[i] ^= 1;
        assert!(Profile::parse(&raw, &u.cert, &a).is_err(), "flip at byte {i} accepted");
    }
}

#[test]
fn bind_covers_every_field() {
    let s = InviteSecret::from_bytes([1; 16]);
    let k = s.bind_key();
    let a = addr();
    let b = ServerAddr::parse("baska.com").unwrap();
    let id = s.invite_id();
    let (x, y, c, p, z) = ([2u8; 32], [3u8; 32], [4u8; 32], [5u8; 32], [6u8; 32]);
    let base = BindInput { addr: &a, invite_id: &id, inviter: &x, redeemer: &y, redeemer_cert_digest: &c, redeemer_profile_digest: &p };
    let t = bind::tag(&k, &base);
    bind::verify(&k, &base, &t).unwrap();
    let variants = [
        BindInput { addr: &b, ..base },
        BindInput { invite_id: &z, ..base },
        BindInput { inviter: &z, ..base },
        BindInput { redeemer: &z, ..base },
        BindInput { redeemer_cert_digest: &z, ..base },
        BindInput { redeemer_profile_digest: &z, ..base },
    ];
    for v in &variants {
        assert_eq!(bind::verify(&k, v, &t), Err(Error::Signature));
    }
    assert_eq!(bind::verify(&k, &base, &t[..31]), Err(Error::Format("bind tag")));
    assert!(bind::verify(&InviteSecret::from_bytes([2; 16]).bind_key(), &base, &t).is_err());
}

#[test]
fn invite_secret_derivations_are_distinct() {
    let s = InviteSecret::from_bytes([1; 16]);
    assert_ne!(s.token(), *s.bind_key());
    assert_eq!(s.invite_id(), keys::invite_id(&s.token()));
    let seed = Seed::from_bytes([1; 16]);
    assert_ne!(*seed.backup_key(), seed.master_key().to_bytes());
}

#[test]
fn recovery_code_roundtrip_and_tolerance() {
    let a = ServerAddr::parse("voice.ornek.com:8443").unwrap();
    let seed = Seed::from_bytes(*b"0123456789abcdef");
    let text = recovery::encode(&a, &seed);
    let s = text.as_str();
    assert!(s.starts_with("ALPK1.voice.ornek.com:8443."));
    let last = s.rsplit('.').next().unwrap();
    assert_eq!(last.len(), 32 + 7);
    let (a2, s2) = recovery::decode(s).unwrap();
    assert_eq!(a2, a);
    assert_eq!(s2.as_bytes(), seed.as_bytes());
    // Lowercase, no dashes, spaces, uppercase address.
    let loose = format!(" alpk1.VOICE.ornek.com:8443.{} ", last.replace('-', "").to_lowercase());
    assert_eq!(recovery::decode(&loose).unwrap().1.as_bytes(), seed.as_bytes());
    // Look-alikes: O→0, I/L→1.
    let alike = s.replace('0', "O").replace('1', "l");
    let alike = alike.replacen("ALPK1", "ALPK1", 1).replacen("ALPKl", "ALPK1", 1);
    assert_eq!(recovery::decode(&alike).unwrap().1.as_bytes(), seed.as_bytes());
    // One changed character is caught by the checksum or the length.
    let mut chars: Vec<char> = s.chars().collect();
    let pos = s.len() - 1;
    chars[pos] = if chars[pos] == 'A' { 'B' } else { 'A' };
    assert!(recovery::decode(&chars.into_iter().collect::<String>()).is_err());
    // Same secret, other server: checksum fails.
    let moved = format!("ALPK1.baska.com.{last}");
    assert_eq!(recovery::decode(&moved).err(), Some(Error::Checksum));
    assert_eq!(recovery::decode("ALPK2.ornek.com.AAAA").err(), Some(Error::Version));
    assert_eq!(recovery::decode("XYZ.ornek.com.AAAA").err(), Some(Error::Prefix));
    assert!(recovery::decode("ALPK1.ornek.com").is_err());
    assert!(recovery::decode(&format!("ALPK1.ornek.com.{}", "A".repeat(33))).is_err());
    assert!(recovery::decode(&format!("ALPK1.ornek.com.{}U", "A".repeat(31))).is_err()); // U not in alphabet
    assert!(recovery::decode("ALPKş.x").is_err()); // multi-byte prefix does not panic
}

fn sample_code(kind: CodeKind, inviter: Option<Inviter>) -> InviteCode {
    InviteCode { kind, addr: addr(), inviter, expires: 1_900_000_000, secret: InviteSecret::from_bytes([9; 16]) }
}

fn inviter() -> Inviter {
    let u = user(12, 3);
    Inviter { account: *u.cert.account(), generation: 3, nick: "Ali".into() }
}

#[test]
fn invite_code_roundtrip() {
    for kind in [CodeKind::Membership, CodeKind::Friend] {
        let text = code::encode(&sample_code(kind, Some(inviter()))).unwrap();
        assert!(text.starts_with(kind.prefix()));
        assert_eq!(code::detect(&text), Some(kind));
        let d = code::decode(&format!("\u{200B} {text}\n")).unwrap();
        assert_eq!(d.kind, kind);
        assert_eq!(d.addr, addr());
        assert_eq!(d.inviter, Some(inviter()));
        assert_eq!(d.expires, 1_900_000_000);
        assert_eq!(d.secret.as_bytes(), &[9; 16]);
    }
    // Administrator's first invite: membership without inviter.
    let first = code::encode(&sample_code(CodeKind::Membership, None)).unwrap();
    assert!(code::decode(&first).unwrap().inviter.is_none());
    assert!(code::encode(&sample_code(CodeKind::Friend, None)).is_err());
    assert!(code::encode(&sample_code(CodeKind::Room, Some(inviter()))).is_err());
}

#[test]
fn invite_code_rejects_damage() {
    let text = code::encode(&sample_code(CodeKind::Friend, Some(inviter()))).unwrap();
    let parts: Vec<&str> = text.split('.').collect();
    // Changed data character → checksum.
    let mut data: Vec<char> = parts[1].chars().collect();
    data[3] = if data[3] == 'A' { 'B' } else { 'A' };
    let bad = format!("{}.{}.{}", parts[0], data.into_iter().collect::<String>(), parts[2]);
    assert_eq!(code::decode(&bad).err(), Some(Error::Checksum));
    assert_eq!(code::decode(&format!("{}.{}", parts[0], parts[1])).err(), Some(Error::Format("part count")));
    assert_eq!(code::decode(&text.replacen("ALPA1", "ALPA2", 1)).err(), Some(Error::Version));
    assert_eq!(code::decode(&text.replacen("ALPA1", "ALPV1", 1)).err(), Some(Error::Prefix));
    assert_eq!(code::decode(&text.replacen("ALPA1", "HELLO", 1)).err(), Some(Error::Prefix));
    assert_eq!(code::detect("alpv1.abc.def"), Some(CodeKind::Room));
    assert_eq!(code::detect("ALPK1.ornek.com.X"), Some(CodeKind::Recovery));
    assert_eq!(code::detect("nothing"), None);
    assert!(code::decode("").is_err());
    assert_eq!(code::decode(&"A".repeat(code::MAX_CODE_CHARS + 1)).err(), Some(Error::TooLarge));
}

#[test]
fn invite_code_limits_inflated_size() {
    use std::io::Write;
    // Valid JSON far larger than the limit once inflated, but small compressed.
    let json = format!(r#"{{"v":1,"s":"ornek.com","e":1,"k":"AAAAAAAAAAAAAAAAAAAAAA","x":"{}"}}"#, "a".repeat(100_000));
    let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
    enc.write_all(json.as_bytes()).unwrap();
    let data = alp_protocol::b64::encode(&enc.finish().unwrap());
    assert!(data.len() < code::MAX_CODE_CHARS);
    let text = format!("ALPU1.{data}.{:08x}", crc32fast::hash(data.as_bytes()));
    assert_eq!(code::decode(&text).err(), Some(Error::TooLarge));
}

#[test]
fn invite_code_rejects_bad_content() {
    use std::io::Write;
    let make = |json: &str| {
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
        enc.write_all(json.as_bytes()).unwrap();
        let data = alp_protocol::b64::encode(&enc.finish().unwrap());
        format!("ALPA1.{data}.{:08x}", crc32fast::hash(data.as_bytes()))
    };
    let acct = alp_protocol::b64::encode(inviter().account.as_slice());
    let ok = format!(r#"{{"v":1,"s":"ornek.com","a":"{acct}","g":1,"n":"Ali","e":1,"k":"AAAAAAAAAAAAAAAAAAAAAA"}}"#);
    assert!(code::decode(&make(&ok)).is_ok());
    // Duplicate key, wrong version, partial inviter, bad address, bad nick, zero generation, short secret.
    for bad in [
        ok.replacen(r#""v":1"#, r#""v":1,"v":1"#, 1),
        ok.replacen(r#""v":1"#, r#""v":2"#, 1),
        ok.replacen(r#","g":1"#, "", 1),
        ok.replacen("ornek.com", "Ornek.com", 1),
        ok.replacen(r#""n":"Ali""#, r#""n":" Ali""#, 1),
        ok.replacen(r#""g":1"#, r#""g":0"#, 1),
        ok.replacen("AAAAAAAAAAAAAAAAAAAAAA", "AAAA", 1),
        ok.replacen(&acct, &alp_protocol::b64::encode(&[0u8; 32]), 1),
    ] {
        assert!(code::decode(&make(&bad)).is_err(), "{bad}");
    }
}

#[test]
fn backup_seal_open() {
    let seed = Seed::from_bytes([20; 16]);
    let key = seed.backup_key();
    let a = addr();
    let acct = seed.account_id();
    let blob = backup::seal(&key, &a, &acct, b"friend list").unwrap();
    assert_eq!(blob.len(), 24 + 11 + 16);
    assert_eq!(backup::open(&key, &a, &acct, &blob).unwrap().as_slice(), b"friend list");
    assert!(backup::open(&key, &ServerAddr::parse("baska.com").unwrap(), &acct, &blob).is_err());
    assert!(backup::open(&key, &a, &[1u8; 32], &blob).is_err());
    assert!(backup::open(&Seed::from_bytes([21; 16]).backup_key(), &a, &acct, &blob).is_err());
    for i in 0..blob.len() {
        let mut b = blob.clone();
        b[i] ^= 1;
        assert!(backup::open(&key, &a, &acct, &b).is_err(), "flip at byte {i} accepted");
    }
    assert!(backup::open(&key, &a, &acct, &blob[..39]).is_err());
    assert_eq!(backup::seal(&key, &a, &acct, &vec![0; backup::MAX_PLAINTEXT + 1]).err(), Some(Error::TooLarge));
    assert!(backup::seal(&key, &a, &acct, &vec![0; backup::MAX_PLAINTEXT]).unwrap().len() == backup::MAX_BLOB);
    // Two seals of the same plaintext differ (random nonce).
    assert_ne!(backup::seal(&key, &a, &acct, b"x").unwrap(), backup::seal(&key, &a, &acct, b"x").unwrap());
}

#[test]
fn invite_code_rejects_duplicate_unknown_keys_array_and_trailing_deflate() {
    use std::io::Write;
    let make_data = |json: &str| {
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
        enc.write_all(json.as_bytes()).unwrap();
        enc.finish().unwrap()
    };
    let wrap = |raw: &[u8]| {
        let data = alp_protocol::b64::encode(raw);
        format!("ALPU1.{data}.{:08x}", crc32fast::hash(data.as_bytes()))
    };
    let ok = r#"{"v":1,"s":"ornek.com","e":1,"k":"AAAAAAAAAAAAAAAAAAAAAA"}"#;
    assert!(code::decode(&wrap(&make_data(ok))).is_ok());
    let dup = r#"{"v":1,"s":"ornek.com","e":1,"k":"AAAAAAAAAAAAAAAAAAAAAA","x":1,"x":2}"#;
    assert_eq!(code::decode(&wrap(&make_data(dup))).err(), Some(Error::Format("json")));
    let arr = r#"[1,"ornek.com",null,null,null,1,"AAAAAAAAAAAAAAAAAAAAAA"]"#;
    assert_eq!(code::decode(&wrap(&make_data(arr))).err(), Some(Error::Format("json"))); // arrays rejected
    let mut tail = make_data(ok);
    tail.extend_from_slice(b"junk");
    assert_eq!(code::decode(&wrap(&tail)).err(), Some(Error::Format("bytes after deflate stream")));
    let full = make_data(ok);
    assert!(code::decode(&wrap(&full[..full.len() - 2])).is_err()); // truncated stream
}

#[test]
fn base64_fields_accept_json_escapes() {
    use alp_protocol::wire::{Client, Parsed, parse_client};
    let id = alp_protocol::b64::encode(&[7u8; 32]);
    let escaped = format!("\\u00{:02x}{}", id.as_bytes()[0], &id[1..]);
    let text = format!(r#"{{"t":"invite-cancel","id":"{escaped}"}}"#);
    assert_eq!(parse_client(&text, true).unwrap(), Parsed::Msg { rid: None, msg: Client::InviteCancel { id: [7u8; 32] } });
}

#[test]
fn wire_parsing_rules() {
    use alp_protocol::wire::{AuthBody, AuthOp, Client, Parsed, Server, limits, parse_auth_body, parse_client, parse_server};
    // Unknown type dropped, known type with bad content rejected.
    assert_eq!(parse_client(r#"{"t":"future-thing","x":1}"#, true).unwrap(), Parsed::Unknown);
    assert!(parse_client(r#"{"t":"friend-add","account":"AAAA"}"#, true).is_err());
    assert!(parse_client(r#"{"t":"room-clear","t":"room-clear"}"#, true).is_err());
    assert!(parse_client(r#"["room-clear"]"#, true).is_err());
    assert_eq!(parse_client(r#"{"t":"room-clear","rid":5,"extra":true}"#, true).unwrap(), Parsed::Msg { rid: Some(5), msg: Client::RoomClear });
    // Size limits: a backup frame is fine after auth but not before.
    let blob = alp_protocol::b64::encode(&vec![0u8; 10_000]);
    let put = format!(r#"{{"t":"backup-put","blob":"{blob}"}}"#);
    assert!(parse_client(&put, true).is_ok());
    assert_eq!(parse_client(&put, false).err(), Some(Error::TooLarge));
    let big = format!(r#"{{"t":"friend-add","pad":"{}"}}"#, "a".repeat(limits::FRAME));
    assert_eq!(parse_client(&big, true).err(), Some(Error::TooLarge));
    // Round trip of a server message.
    let hello = Server::Hello { versions: vec![1], nonce: [3; 32] };
    assert_eq!(parse_server(&hello.to_json()).unwrap(), Parsed::Msg { rid: None, msg: hello });
    // Auth body.
    let body = AuthBody { v: 1, op: AuthOp::Login, session: [1; 16], takeover: false, register: None };
    let bytes = serde_json::to_vec(&body).unwrap();
    assert_eq!(parse_auth_body(&bytes).unwrap(), body);
    assert!(parse_auth_body(br#"{"v":1,"op":"login","op":"register","session":"AQEBAQEBAQEBAQEBAQEBAQ"}"#).is_err());
}

#[test]
fn wire_review_round2_rules() {
    use alp_protocol::wire::{limits, parse_auth_body, parse_client};
    // Pre-auth limit holds for unknown types as well.
    let pad = format!(r#"{{"t":"unknown","pad":"{}"}}"#, "a".repeat(limits::PRE_AUTH_FRAME));
    assert_eq!(parse_client(&pad, false).err(), Some(Error::TooLarge));
    let pad = format!(r#"{{"t":"unknown","pad":"{}"}}"#, "a".repeat(limits::FRAME));
    assert_eq!(parse_client(&pad, true).err(), Some(Error::TooLarge));
    // Decoded MSG body over 32 KiB fits the frame but is rejected.
    let body = alp_protocol::b64::encode(&vec![0u8; limits::MSG_BODY + 1]);
    let z = alp_protocol::b64::encode(&[0u8; 32]);
    let s = alp_protocol::b64::encode(&[0u8; 64]);
    let msg = format!(r#"{{"t":"msg","to":"{z}","body":"{body}","sig":"{s}"}}"#);
    assert!(msg.len() <= limits::MSG_FRAME);
    assert_eq!(parse_client(&msg, true).err(), Some(Error::TooLarge));
    // Arrays are not allowed in client messages.
    assert!(parse_client(r#"{"t":"room-clear","x":[1]}"#, true).is_err());
    // register field must match op.
    let sess = alp_protocol::b64::encode(&[1u8; 16]);
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"register","session":"{sess}"}}"#).as_bytes()).is_err());
    let reg = format!(r#"{{"token":"{z}","profile":"AA"}}"#);
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"login","session":"{sess}","register":{reg}}}"#).as_bytes()).is_err());
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"register","session":"{sess}","register":{reg}}}"#).as_bytes()).is_ok());
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"register","session":"{sess}","register":["{z}","AA"]}}"#).as_bytes()).is_err());
}

#[test]
fn wire_explicit_null_rejected() {
    use alp_protocol::wire::parse_auth_body;
    let sess = alp_protocol::b64::encode(&[1u8; 16]);
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"login","session":"{sess}","register":null}}"#).as_bytes()).is_err());
    let z = alp_protocol::b64::encode(&[0u8; 32]);
    let reg = format!(r#"{{"token":"{z}","profile":"AA","bind":null}}"#);
    assert!(parse_auth_body(format!(r#"{{"v":1,"op":"register","session":"{sess}","register":{reg}}}"#).as_bytes()).is_err());
}
