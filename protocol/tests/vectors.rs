//! Fixed test vectors (tests/vectors.json, produced by tools/vectors.py from an independent
//! implementation). If this test fails after a code change, the wire format changed.

use alp_protocol::addr::ServerAddr;
use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::code::{self, CodeKind, InviteCode, Inviter};
use alp_protocol::keys::{InviteSecret, Seed};
use alp_protocol::profile::Profile;
use alp_protocol::{backup, recovery, sign};
use ed25519_dalek::SigningKey;
use serde_json::Value;

fn hex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0);
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn arr<const N: usize>(s: &str) -> [u8; N] {
    hex(s).try_into().unwrap()
}

#[test]
fn vectors_match_independent_implementation() {
    let v: Value = serde_json::from_str(include_str!("vectors.json")).unwrap();
    let inp = &v["inputs"];
    let s = |k: &str| v[k].as_str().unwrap().to_owned();
    let i = |k: &str| inp[k].as_str().unwrap().to_owned();
    let n = |k: &str| u32::try_from(inp[k].as_u64().unwrap()).unwrap();

    let addr = ServerAddr::parse(&i("addr")).unwrap();
    let (generation, peer_generation, seq) = (n("generation"), n("peer_generation"), n("seq"));
    assert!(generation != 1 && seq != 1 && generation != seq);
    let seed = Seed::from_bytes(arr(&i("seed")));
    let device = SigningKey::from_bytes(&arr(&i("device_seed")));
    let peer_seed = Seed::from_bytes(arr(&i("peer_seed")));
    let peer_device = SigningKey::from_bytes(&arr(&i("peer_device_seed")));
    let nonce: [u8; 32] = arr(&i("nonce"));

    assert_eq!(seed.account_id().to_vec(), hex(&s("account")));
    assert_eq!(seed.backup_key().to_vec(), hex(&s("backup_key")));
    assert_eq!(device.verifying_key().to_bytes().to_vec(), hex(&s("device_pub")));
    assert_eq!(peer_seed.account_id().to_vec(), hex(&s("peer_account")));

    let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), generation).unwrap();
    assert_eq!(cert.raw(), hex(&s("cert")).as_slice());
    assert_eq!(Cert::parse(&hex(&s("cert"))).unwrap(), cert);
    let peer_cert = Cert::issue(&peer_seed.master_key(), &peer_device.verifying_key(), peer_generation).unwrap();
    assert_eq!(peer_cert.raw(), hex(&s("peer_cert")).as_slice());

    let auth = sign::sign_auth(&device, &cert, &addr, &nonce, i("auth_body").as_bytes()).unwrap();
    assert_eq!(auth.to_vec(), hex(&s("auth_sig")));
    sign::verify_auth(&cert, &addr, &nonce, i("auth_body").as_bytes(), &arr(&s("auth_sig"))).unwrap();

    assert_eq!(sign::sign_delete(&seed.master_key(), &addr, &nonce).to_vec(), hex(&s("delete_sig")));
    sign::verify_delete(&seed.account_id(), &addr, &nonce, &arr(&s("delete_sig"))).unwrap();

    let peer_id = peer_seed.account_id();
    let msg = sign::sign_msg(&device, &cert, &addr, &peer_id, i("msg_body").as_bytes()).unwrap();
    assert_eq!(msg.to_vec(), hex(&s("msg_sig")));
    sign::verify_msg(&cert, &addr, &peer_id, i("msg_body").as_bytes(), &arr(&s("msg_sig"))).unwrap();

    let profile = Profile::sign(&device, &cert, &addr, seq, &i("nick")).unwrap();
    assert_eq!(profile.raw(), hex(&s("profile")).as_slice());
    let parsed = Profile::parse(&hex(&s("profile")), &cert, &addr).unwrap();
    assert_eq!((parsed.nick(), parsed.version()), (i("nick").as_str(), (generation, seq)));
    let peer_profile = Profile::sign(&peer_device, &peer_cert, &addr, 1, "Veli").unwrap();
    assert_eq!(peer_profile.raw(), hex(&s("peer_profile")).as_slice());

    let secret = InviteSecret::from_bytes(arr(&i("invite_secret")));
    assert_eq!(secret.token().to_vec(), hex(&s("invite_token")));
    assert_eq!(secret.bind_key().to_vec(), hex(&s("invite_bind_key")));
    assert_eq!(secret.invite_id().to_vec(), hex(&s("invite_id")));
    let input = BindInput {
        addr: &addr,
        invite_id: &secret.invite_id(),
        inviter: cert.account(),
        redeemer: &peer_id,
        redeemer_cert_digest: &peer_cert.digest(),
        redeemer_profile_digest: &peer_profile.digest(),
    };
    assert_eq!(bind::tag(&secret.bind_key(), &input).to_vec(), hex(&s("bind_tag")));
    bind::verify(&secret.bind_key(), &input, &hex(&s("bind_tag"))).unwrap();

    assert_eq!(recovery::encode(&addr, &seed).as_str(), s("recovery_code"));
    let (a2, s2) = recovery::decode(&s("recovery_code")).unwrap();
    assert_eq!((a2, *s2.as_bytes()), (addr.clone(), *seed.as_bytes()));

    let blob = backup::seal_with_nonce(&seed.backup_key(), &addr, &seed.account_id(), i("backup_plain").as_bytes(), arr(&i("backup_nonce"))).unwrap();
    assert_eq!(blob, hex(&s("backup_blob")));
    assert_eq!(backup::open(&seed.backup_key(), &addr, &seed.account_id(), &blob).unwrap().as_slice(), i("backup_plain").as_bytes());

    // Code made by another DEFLATE encoder (zlib).
    let c = code::decode(&s("invite_code")).unwrap();
    assert_eq!(c.kind, CodeKind::Friend);
    assert_eq!(c.addr, addr);
    let inv = c.inviter.unwrap();
    assert_eq!((inv.account, inv.generation, inv.nick.as_str()), (seed.account_id(), generation, i("nick").as_str()));
    assert_eq!(c.expires, 1_900_000_000);
    assert_eq!(c.secret.as_bytes(), secret.as_bytes());

    // Code made by this crate: raw DEFLATE (no zlib header) of the expected JSON.
    let ours = code::encode(&InviteCode {
        kind: CodeKind::Friend,
        addr: addr.clone(),
        inviter: Some(Inviter { account: seed.account_id(), generation, nick: i("nick") }),
        expires: 1_900_000_000,
        secret: InviteSecret::from_bytes(*secret.as_bytes()),
    })
    .unwrap();
    let parts: Vec<&str> = ours.split('.').collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0], "ALPA1");
    assert_eq!(parts[2], format!("{:08x}", crc32fast::hash(parts[1].as_bytes())));
    let data = alp_protocol::b64::decode(parts[1]).unwrap();
    let mut raw = flate2::Decompress::new(false);
    let mut json = Vec::with_capacity(4096);
    assert_eq!(raw.decompress_vec(&data, &mut json, flate2::FlushDecompress::Finish).unwrap(), flate2::Status::StreamEnd);
    assert_eq!(raw.total_in(), data.len() as u64);
    let mut wrapped = flate2::Decompress::new(true);
    assert!(wrapped.decompress_vec(&data, &mut Vec::with_capacity(4096), flate2::FlushDecompress::Finish).is_err());
    let j: Value = serde_json::from_slice(&json).unwrap();
    let theirs: Value = {
        let d = alp_protocol::b64::decode(s("invite_code").split('.').nth(1).unwrap()).unwrap();
        let mut dd = flate2::Decompress::new(false);
        let mut out = Vec::with_capacity(4096);
        assert_eq!(dd.decompress_vec(&d, &mut out, flate2::FlushDecompress::Finish).unwrap(), flate2::Status::StreamEnd);
        assert_eq!(dd.total_in(), d.len() as u64);
        serde_json::from_slice(&out).unwrap()
    };
    assert_eq!(j, theirs);
}
