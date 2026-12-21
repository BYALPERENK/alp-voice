//! Saf kuralların testleri; "kötü sunucu"nun değiştirebileceği her alan burada denenir.

use alp_protocol::keys::{Seed, new_device_key};
use ed25519_dalek::SigningKey;

use super::*;
use crate::account::store::{InviteKind, Machines, OwnInvite, SCHEMA, Secret, Store};
use crate::account::testutil::temp_dir;

const ADDR: &str = "ornek.com";

fn addr() -> ServerAddr {
    ServerAddr::parse(ADDR).unwrap()
}

struct Ident {
    seed: Seed,
    device: SigningKey,
    cert: Cert,
}

fn ident(n: u8, generation: u32) -> Ident {
    let seed = Seed::from_bytes([n; 16]);
    let device = new_device_key().unwrap();
    let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), generation).unwrap();
    Ident { seed, device, cert }
}

/// Aynı hesabın aynı neslinde başka bir cihaz anahtarı.
fn same_gen_other_device(i: &Ident) -> Ident {
    let device = new_device_key().unwrap();
    let cert = Cert::issue(&i.seed.master_key(), &device.verifying_key(), i.cert.generation()).unwrap();
    Ident { seed: Seed::from_bytes(*i.seed.as_bytes()), device, cert }
}

fn profile(i: &Ident, seq: u32, nick: &str) -> Profile {
    Profile::sign(&i.device, &i.cert, &addr(), seq, nick).unwrap()
}

/// Davet eden "ben": bilinen tohumla, boş listeyle.
fn me() -> AccountFile {
    let i = ident(200, 1);
    let p = profile(&i, 1, "Ali");
    AccountFile {
        v: SCHEMA,
        server: ADDR.into(),
        account: i.seed.account_id(),
        device_secret: Secret::new(i.device.to_bytes()),
        cert: i.cert.raw().to_vec(),
        backup_key: Secret::new(*i.seed.backup_key()),
        profile: p.raw().to_vec(),
        pending_register: None,
        pending_redeem: None,
        processed_proofs: vec![],
        restore_pending: false,
        machines: Machines { salt: Secret::new([5; 32]), known: vec![] },
        invites: vec![],
        friends: vec![],
        friends_updated: 0,
    }
}

fn with_invite(a: &mut AccountFile, s: [u8; 16]) -> Id {
    let id = InviteSecret::from_bytes(s).invite_id();
    a.invites.push(OwnInvite { id, secret: Secret::new(s), kind: InviteKind::Friend, expires: 99 });
    id
}

/// Kodu kullananın uygulamasının üreteceği kanıt.
fn proof_with(inviter: &Id, s: [u8; 16], key_from: [u8; 16], cert: &Cert, p: &Profile) -> Proof {
    let sec = InviteSecret::from_bytes(s);
    let key = InviteSecret::from_bytes(key_from).bind_key();
    let input = BindInput {
        addr: &addr(),
        invite_id: &sec.invite_id(),
        inviter,
        redeemer: cert.account(),
        redeemer_cert_digest: &cert.digest(),
        redeemer_profile_digest: &p.digest(),
    };
    Proof { invite: sec.invite_id(), cert: cert.raw().to_vec(), profile: p.raw().to_vec(), bind: bind::tag(&key, &input) }
}

fn proof(a: &AccountFile, s: [u8; 16], r: &Ident, p: &Profile) -> Proof {
    proof_with(&a.account, s, s, &r.cert, p)
}

/// Sonuç dosyası depo kurallarına uymalı (yazılabilir olmalı).
fn assert_storable(a: &AccountFile) {
    let d = temp_dir("friends");
    Store::open(&d, false).create(a.clone()).expect("result must be a valid account file");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn valid_proof_pins_the_redeemer_once() {
    let mut a = me();
    let id = with_invite(&mut a, [1; 16]);
    let r = ident(1, 1);
    let p = profile(&r, 1, "Veli");
    let pr = proof(&a, [1; 16], &r, &p);
    assert_eq!(
        process_proof(&mut a, &pr, 50),
        ProofResult::Accepted { friend: *r.cert.account(), nick: "Veli".into(), new: true }
    );
    assert!(a.invites.is_empty(), "the secret is deleted with the first valid proof");
    assert_eq!(a.processed_proofs, vec![id]);
    let f = a.friend(r.cert.account()).unwrap();
    assert_eq!((f.generation, f.nick_version, f.confirmed, f.added), (1, Some((1, 1)), true, 50));
    assert_eq!(f.cert.as_deref(), Some(r.cert.raw()));
    assert_eq!(a.friends_updated, 50);
    assert_storable(&a);
    // Onay ulaşmadan yeniden gelen kanıt yeniden işlenmez.
    let before = a.clone();
    assert_eq!(process_proof(&mut a, &pr, 60), ProofResult::AlreadyProcessed);
    assert_eq!(a, before);
}

#[test]
fn tampered_proofs_are_rejected_and_end_the_invite() {
    let base = me();
    let r = ident(1, 1);
    let p = profile(&r, 1, "Veli");
    let other = ident(2, 1);
    let other_p = profile(&other, 1, "Mallory");
    let own = ident(200, 1);
    let own_p = profile(&own, 1, "Ali");
    let s = [3; 16];
    let honest = proof(&base, s, &r, &p);
    let cases: Vec<(&str, Proof, &str)> = vec![
        // Sunucu adı değiştirir (kullananın kendi imzasıyla geçerli bir profil, ama bağlama başka profile).
        ("nick swapped", Proof { profile: profile(&r, 2, "Mallory").raw().to_vec(), ..honest.clone() }, "binding"),
        // Sunucu kimliği değiştirir: başka hesabın sertifikası ve profili, eski bağlama değeri.
        (
            "identity swapped",
            Proof { cert: other.cert.raw().to_vec(), profile: other_p.raw().to_vec(), ..honest.clone() },
            "binding",
        ),
        // Aynı hesap, aynı nesil, başka cihaz anahtarı (sertifika değiştirilmiş).
        ("certificate swapped", {
            let o = same_gen_other_device(&r);
            Proof { cert: o.cert.raw().to_vec(), profile: profile(&o, 1, "Veli").raw().to_vec(), ..honest.clone() }
        }, "binding"),
        // K'yı bilmeyen sunucu kendi bağlama değerini üretir.
        ("bind forged", proof_with(&base.account, s, [9; 16], &other.cert, &other_p), "binding"),
        // Bağlama başka davet eden için hesaplanmış.
        ("other inviter", proof_with(other.cert.account(), s, s, &r.cert, &p), "binding"),
        // Başka sunucu için imzalı profil.
        (
            "other server",
            Proof {
                profile: Profile::sign(&r.device, &r.cert, &ServerAddr::parse("baska.com").unwrap(), 1, "Veli").unwrap().raw().to_vec(),
                ..honest.clone()
            },
            "profile",
        ),
        // Sertifikayla uyuşmayan profil.
        ("profile of another account", Proof { profile: other_p.raw().to_vec(), ..honest.clone() }, "profile"),
        ("broken certificate", Proof { cert: vec![0; 10], ..honest.clone() }, "certificate"),
        ("own account", proof(&base, s, &own, &own_p), "own account"),
    ];
    for (what, pr, why) in cases {
        let mut a = base.clone();
        let id = with_invite(&mut a, s);
        assert_eq!(process_proof(&mut a, &pr, 50), ProofResult::Rejected(why), "{what}");
        assert!(a.friends.is_empty(), "{what}");
        assert!(a.invites.is_empty(), "{what}: a rejected proof ends the invite");
        assert_eq!(a.processed_proofs, vec![id], "{what}");
        // Ardından gelen dürüst kanıt da artık kabul edilmez (davetin tek kanıtı olur).
        assert_eq!(process_proof(&mut a, &honest, 60), ProofResult::AlreadyProcessed, "{what}");
        assert!(a.friends.is_empty(), "{what}");
    }
}

#[test]
fn proof_without_a_secret_changes_nothing() {
    let mut a = me();
    with_invite(&mut a, [4; 16]);
    let r = ident(1, 1);
    let pr = proof(&a, [5; 16], &r, &profile(&r, 1, "Veli"));
    let before = a.clone();
    assert_eq!(process_proof(&mut a, &pr, 50), ProofResult::Unknown);
    assert_eq!(a, before);
}

#[test]
fn proof_from_a_listed_person_confirms_and_updates() {
    let mut a = me();
    let r = ident(1, 2);
    a.friends.push(Friend {
        account: *r.cert.account(),
        generation: 1,
        cert: None,
        nick: "eski".into(),
        nick_version: None,
        added: 1,
        confirmed: false,
    });
    with_invite(&mut a, [6; 16]);
    let pr = proof(&a, [6; 16], &r, &profile(&r, 3, "Veli"));
    assert_eq!(
        process_proof(&mut a, &pr, 70),
        ProofResult::Accepted { friend: *r.cert.account(), nick: "Veli".into(), new: false }
    );
    let f = a.friend(r.cert.account()).unwrap();
    assert_eq!((f.generation, f.nick_version, f.confirmed, f.added), (2, Some((2, 3)), true, 1));
    assert_eq!(a.friends.len(), 1);
    assert_storable(&a);
}

#[test]
fn proof_from_a_listed_person_must_match_the_saved_key() {
    let g2 = ident(1, 2);
    let saved = Friend {
        account: *g2.cert.account(),
        generation: 2,
        cert: Some(g2.cert.raw().to_vec()),
        nick: "Veli".into(),
        nick_version: Some((2, 1)),
        added: 1,
        confirmed: false,
    };
    let rogue = same_gen_other_device(&g2);
    let old = ident(1, 1);
    for (what, r, why) in [
        ("same generation, other key", &rogue, "certificate conflicts with the saved one"),
        ("older generation", &old, "older certificate than the saved one"),
    ] {
        let mut a = me();
        a.friends.push(saved.clone());
        let id = with_invite(&mut a, [7; 16]);
        let pr = proof(&a, [7; 16], r, &profile(r, 5, "Sahte"));
        assert_eq!(process_proof(&mut a, &pr, 70), ProofResult::Rejected(why), "{what}");
        assert_eq!(a.friends, vec![saved.clone()], "{what}: the record is untouched and stays unconfirmed");
        assert!(a.invites.is_empty() && a.processed_proofs == vec![id], "{what}");
    }
}

#[test]
fn certificate_and_profile_rules() {
    let mut a = me();
    let g2 = ident(1, 2);
    let account = *g2.cert.account();
    a.friends.push(Friend { account, generation: 2, cert: None, nick: "koddaki".into(), nick_version: None, added: 1, confirmed: true });
    let info = |cert: Option<&Cert>, p: Option<&Profile>| FriendInfo {
        account,
        mutual: true,
        online: true,
        cert: cert.map(|c| c.raw().to_vec()),
        profile: p.map(|p| p.raw().to_vec()),
        room: None,
        gone: false,
    };
    let none = Applied::default();
    let changed = Applied { changed: true, ..none };
    // Aynı tohum: aynı hesap, farklı nesiller.
    let g1 = ident(1, 1);

    // Koddaki nesilden eski sertifika yok sayılır.
    assert_eq!(apply_info(&mut a, &info(Some(&g1.cert), None)), Some(none));
    // Koddaki nesil: ilk görülen sertifika kabul edilir.
    assert_eq!(apply_info(&mut a, &info(Some(&g2.cert), None)), Some(changed));
    // Aynı nesilde başka anahtar: reddedilir, uyarı.
    let rogue = same_gen_other_device(&g2);
    let before = a.clone();
    assert_eq!(apply_info(&mut a, &info(Some(&rogue.cert), Some(&profile(&rogue, 9, "Sahte")))), Some(Applied { conflict: true, ..none }));
    assert_eq!(a, before, "neither the rogue key nor its profile is accepted");
    // Profil: sıra no büyükse kabul, değilse yok sayılır; başka sunucunun profili yok sayılır.
    assert_eq!(apply_info(&mut a, &info(None, Some(&profile(&g2, 1, "Veli")))), Some(changed));
    assert_eq!(apply_info(&mut a, &info(None, Some(&profile(&g2, 1, "Mallory")))), Some(none));
    let elsewhere = Profile::sign(&g2.device, &g2.cert, &ServerAddr::parse("baska.com").unwrap(), 5, "Baska").unwrap();
    assert_eq!(apply_info(&mut a, &info(None, Some(&elsewhere))), Some(none));
    assert_eq!(apply_info(&mut a, &info(None, Some(&profile(&g2, 2, "Veli Can")))), Some(changed));
    assert_eq!(a.friend(&account).unwrap().nick, "Veli Can");
    // Nesil yükselir: ad, yeni neslin profili gelene kadar kalır; eski neslin profili artık geçmez.
    let g3 = ident(1, 3);
    assert_eq!(apply_info(&mut a, &info(Some(&g3.cert), Some(&profile(&g2, 9, "Eski")))), Some(Applied { changed: true, renewed: true, ..none }));
    let f = a.friend(&account).unwrap();
    assert_eq!((f.generation, f.nick.as_str(), f.nick_version), (3, "Veli Can", Some((2, 2))));
    assert_eq!(apply_info(&mut a, &info(None, Some(&profile(&g3, 1, "Veli")))), Some(changed));
    assert_eq!(a.friend(&account).unwrap().nick_version, Some((3, 1)));
    // Eski nesle geri dönülmez.
    assert_eq!(apply_info(&mut a, &info(Some(&g2.cert), None)), Some(none));
    assert_storable(&a);
    // Listede olmayan hesap için hiçbir şey yapılmaz.
    let stranger = ident(7, 1);
    let before = a.clone();
    assert_eq!(apply_info(&mut a, &FriendInfo { account: *stranger.cert.account(), ..info(Some(&stranger.cert), None) }), None);
    assert_eq!(a, before);
}

#[test]
fn backup_roundtrip_and_tampering() {
    let mut a = me();
    let r1 = ident(1, 1);
    let r2 = ident(2, 4);
    a.friends.push(Friend {
        account: *r1.cert.account(),
        generation: 1,
        cert: Some(r1.cert.raw().to_vec()),
        nick: "Veli".into(),
        nick_version: Some((1, 3)),
        added: 5,
        confirmed: true,
    });
    a.friends.push(Friend {
        account: *r2.cert.account(),
        generation: 4,
        cert: None,
        nick: "Onaysız".into(),
        nick_version: None,
        added: 6,
        confirmed: false,
    });
    a.friends_updated = 77;
    let blob = seal_backup(&a).unwrap();
    let r = open_backup(&a, &blob).unwrap();
    assert_eq!(r.updated, 77);
    assert_eq!(r.friends.len(), 1, "unconfirmed entries are not backed up");
    let f = &r.friends[0];
    assert_eq!((f.account, f.generation, f.nick.as_str(), f.nick_version, f.confirmed), (*r1.cert.account(), 1, "Veli", Some((1, 3)), false));

    // Başka hesabın yedeği (başka anahtar) ya da aynı anahtarla başka hesap/sunucu adına: açılmaz.
    let other = AccountFile { backup_key: Secret::new([1; 32]), ..a.clone() };
    assert!(open_backup(&other, &blob).is_err());
    let moved = AccountFile { account: *r2.cert.account(), ..a.clone() };
    assert!(open_backup(&moved, &blob).is_err());
    let elsewhere = AccountFile { server: "baska.com".into(), ..a.clone() };
    assert!(open_backup(&elsewhere, &blob).is_err());
    let mut flipped = blob.clone();
    let last = flipped.len() - 1;
    flipped[last] ^= 1;
    assert!(open_backup(&a, &flipped).is_err());

    // Doğru anahtarla şifrelenmiş ama kurala uymayan içerik de reddedilir.
    let entry = |acc: &Id, nick: &str| {
        serde_json::json!({"account": b64::encode(acc), "generation": 1, "cert": null, "nick": nick, "nick_version": null})
    };
    let forged = |v: serde_json::Value| backup::seal(a.backup_key.bytes(), &addr(), &a.account, v.to_string().as_bytes()).unwrap();
    let acc1 = *r1.cert.account();
    let bad = [
        ("duplicate", serde_json::json!({"v": 1, "updated": 1, "friends": [entry(&acc1, "A"), entry(&acc1, "B")]})),
        ("self", serde_json::json!({"v": 1, "updated": 1, "friends": [entry(&a.account, "A")]})),
        ("nick", serde_json::json!({"v": 1, "updated": 1, "friends": [entry(&acc1, " A")]})),
        ("version", serde_json::json!({"v": 2, "updated": 1, "friends": []})),
        ("extra field", serde_json::json!({"v": 1, "updated": 1, "friends": [], "x": 1})),
        ("cert of another account", serde_json::json!({"v": 1, "updated": 1, "friends": [{
            "account": b64::encode(&acc1), "generation": 4, "cert": b64::encode(r2.cert.raw()), "nick": "A", "nick_version": null
        }]})),
    ];
    for (what, v) in bad {
        assert!(open_backup(&a, &forged(v)).is_err(), "{what}");
    }
    let dup_key = br#"{"v":1,"v":1,"updated":1,"friends":[]}"#;
    assert!(open_backup(&a, &backup::seal(a.backup_key.bytes(), &addr(), &a.account, dup_key).unwrap()).is_err());
}
