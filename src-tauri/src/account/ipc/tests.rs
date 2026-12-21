//! Köprü testleri: arayüze giden JSON biçimi, sır gizliliği, argüman denetimi, komut listelerinin
//! tutarlılığı ve gerçek sunucuya karşı köprü üzerinden uçtan uca akış.

use std::time::Duration;

use serde_json::json;

use super::*;
use crate::account::client::{self, Timing};
use crate::account::testutil::{first_invite_text, server, temp_dir};

fn to_json<T: Serialize>(v: &T) -> serde_json::Value {
    serde_json::to_value(v).unwrap()
}

#[test]
fn status_and_errors_have_a_stable_shape() {
    assert_eq!(to_json(&StatusDto::from(&Status::Online)), json!({"kind": "online"}));
    assert_eq!(
        to_json(&StatusDto::from(&Status::Waiting { retry_in: Duration::from_millis(1500), reason: "dns".into() })),
        json!({"kind": "waiting", "retryInMs": 1500, "reason": "dns"})
    );
    // Sunucu sertifikasının baytları arayüze gitmez.
    assert_eq!(
        to_json(&StatusDto::from(&Status::Stopped(Stop::StaleCert { server_cert: Some(vec![1, 2, 3]) }))),
        json!({"kind": "stopped", "stop": {"kind": "stale-cert"}})
    );
    assert_eq!(
        to_json(&StatusDto::from(&Status::Stopped(Stop::Replaced(ReplacedReason::KeyRenewed)))),
        json!({"kind": "stopped", "stop": {"kind": "replaced", "reason": "key-renewed"}})
    );
    assert_eq!(
        to_json(&StatusDto::from(&Status::Stopped(Stop::RegisterFailed(ErrorCode::InviteExpired)))),
        json!({"kind": "stopped", "stop": {"kind": "register-failed", "error": "invite-expired"}})
    );

    assert_eq!(to_json(&ErrorDto::from(FlowError::Busy)), json!({"code": "busy"}));
    assert_eq!(to_json(&ErrorDto::from(FlowError::WrongKind(CodeKind::Recovery))), json!({"code": "wrong-kind", "kind": "recovery"}));
    assert_eq!(to_json(&ErrorDto::from(FlowError::Rejected(ErrorCode::NoRights))), json!({"code": "rejected", "error": "no-rights"}));
    assert_eq!(
        to_json(&ErrorDto::from(FlowError::Locked(LockReason::NewerVersion(3)))),
        json!({"code": "locked", "lock": {"kind": "newer-version", "version": 3}})
    );
    assert_eq!(
        to_json(&ErrorDto::from(FlowError::Code(alp_protocol::Error::Checksum))),
        json!({"code": "bad-code", "reason": "checksum"})
    );

    let id = [7u8; 32];
    assert_eq!(
        to_json(&NoticeDto::from(&Notice::RedeemFailed { inviter: id, code: ErrorCode::InviteUsed })),
        json!({"kind": "redeem-failed", "inviter": b64::encode(&id), "error": "invite-used"})
    );
    assert_eq!(
        to_json(&NoticeDto::from(&Notice::Backup(BackupState::Found { id: 4, updated: 99, friends: 2 }))),
        json!({"kind": "backup", "backup": {"kind": "found", "id": "4", "updated": 99, "friends": 2}})
    );
    assert_eq!(to_json(&NoticeDto::from(&Notice::Changed)), json!({"kind": "changed"}));
}

#[test]
fn secrets_are_hidden_from_debug_output() {
    let code = "ALPK1.localhost.GIZLIKOD";
    let d = DraftDto {
        id: "1".into(),
        server: "localhost".into(),
        inviter: None,
        expires: 0,
        nick: "Ali".into(),
        recovery_code: SecretText(Zeroizing::new(code.into())),
    };
    assert!(!format!("{d:?}").contains("GIZLIKOD"));
    assert_eq!(to_json(&d)["recoveryCode"], json!(code), "but it is sent to the screen");
    let s = SecretText(Zeroizing::new("ALPA1.x.GIZLI".into()));
    assert_eq!(format!("{s:?}"), "SecretText(..)");
    let i: SecretInput = serde_json::from_value(json!("ALPK1.x.GIZLI")).unwrap();
    assert_eq!(format!("{i:?}"), "SecretInput(..)");
    assert_eq!(i.checked().unwrap(), "ALPK1.x.GIZLI");
}

#[test]
fn bad_arguments_are_refused() {
    assert!(matches!(parse_id("kisa"), Err(ErrorDto::BadInput { .. })));
    assert!(matches!(parse_id(&b64::encode(&[1u8; 31])), Err(ErrorDto::BadInput { .. })));
    assert_eq!(parse_id(&b64::encode(&[1u8; 32])).unwrap(), [1u8; 32]);
    assert!(matches!(parse_id(&format!("{}=", b64::encode(&[1u8; 32]))), Err(ErrorDto::BadInput { .. })));
    // Taslak/yedek kimlikleri metin: 2^53'ün üstü de kayıpsız döner.
    assert_eq!(parse_num("18446744073709551615").unwrap(), u64::MAX);
    assert_eq!(parse_num("9007199254740993").unwrap(), 9_007_199_254_740_993);
    for bad in ["", "-1", "1.5", "1e3", " 1", "18446744073709551616", "000000000000000000001"] {
        assert!(matches!(parse_num(bad), Err(ErrorDto::BadInput { .. })), "{bad:?}");
    }
    assert!(matches!(SecretInput::new(&"A".repeat(MAX_CODE_LEN + 1)).checked(), Err(ErrorDto::BadInput { .. })));
    assert_eq!(checked_nick(&"a".repeat(MAX_NICK_LEN + 1)), Err(ErrorDto::Nick));
    assert!(matches!(parse_kind("admin"), Err(ErrorDto::BadInput { .. })));
    assert_eq!(parse_kind("friend").unwrap(), InviteKind::Friend);
    assert!(matches!(parse_choice("everything"), Err(ErrorDto::BadInput { .. })));
    assert_eq!(parse_choice("restore-unconfirmed").unwrap(), RestoreChoice::RestoreUnconfirmed);
}

/// Komut, Tauri'nin üç ayrı listesinde de bulunmalı; yoksa ya derlenmez ya da arayüz çağıramaz.
#[test]
fn command_lists_agree() {
    let build = include_str!("../../../build.rs");
    let capability: serde_json::Value = serde_json::from_str(include_str!("../../../capabilities/default.json")).unwrap();
    let perms: Vec<&str> = capability["permissions"].as_array().unwrap().iter().filter_map(|p| p.as_str()).collect();
    let lib = include_str!("../../lib.rs");
    for c in COMMANDS {
        assert!(build.contains(&format!("\"{c}\"")), "{c} missing in build.rs");
        let perm = format!("allow-{}", c.replace('_', "-"));
        assert!(perms.contains(&perm.as_str()), "{perm} missing in the capability");
        assert!(lib.contains(&format!("account::ipc::{c},")) || lib.contains(&format!("account::ipc::{c}\n")) || lib.contains(&format!("account::ipc::{c}\r\n")), "{c} missing in generate_handler!");
    }
    let in_build = build.matches("\"account_").count();
    let in_caps = perms.iter().filter(|p| p.starts_with("allow-account-")).count();
    let in_lib = lib.matches("account::ipc::account_").count();
    assert_eq!((in_build, in_caps, in_lib), (COMMANDS.len(), COMMANDS.len(), COMMANDS.len()), "no extra account commands anywhere");
}

fn ipc(port: u16, dir: &Path) -> (AccountIpc, mpsc::UnboundedReceiver<Notice>) {
    let opts = Options {
        machine_id: Some("ipc-test-machine".into()),
        connect: true,
        target: Some(Target::insecure_local(port)),
        timing: Timing::default(),
        backup_delay: Duration::from_millis(100),
        retry_delay: Duration::from_millis(100),
    };
    let (flows, notices) = Flows::start(Store::open(dir, false), opts);
    (AccountIpc::new(flows), notices)
}

async fn until(what: &str, ipc: &AccountIpc, pred: impl Fn(&ViewDto) -> bool) -> ViewDto {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let v = ipc.view();
        if pred(&v) {
            return v;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}: {v:#?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn account_lifecycle_through_the_bridge() {
    let s = server().await;
    let (a, mut notices) = ipc(s.port, &temp_dir("ipc-a"));
    assert_eq!(a.view().state, StateDto::None);
    assert_eq!(a.view().status, StatusDto::Stopped { stop: StopDto::NoAccount });

    let first = first_invite_text(&s.st);
    // Kod türü hesaptan önce denetlenir: yanlış kutu her zaman doğru yeri söyler.
    assert_eq!(a.friend_redeem(&SecretInput::new(&first)).unwrap_err(), ErrorDto::WrongKind { kind: CodeKindDto::Membership });
    // Geç gelen eski bir vazgeçme yeni taslağı silmez; yalnızca son taslak onaylanır.
    let old = a.draft(&SecretInput::new(&first), "Ali").unwrap();
    let d = a.draft(&SecretInput::new(&first), "Ali").unwrap();
    a.discard_draft(&old.id).unwrap();
    assert_eq!(a.create(&old.id).unwrap_err(), ErrorDto::NotFound);
    assert!(d.inviter.is_none() && d.recovery_code.0.starts_with("ALPK1."));
    let recovery = d.recovery_code.0.to_string();
    a.create(&d.id).unwrap();
    // `online` bağlantı katmanının durumudur; hak gibi `ready` bilgileri akış katmanı onu işleyince
    // (bir `changed` bildirimiyle) görünür.
    let v = until("ready processed", &a, |v| v.status == StatusDto::Online && v.registered && v.rights.is_some()).await;
    assert_eq!(v.state, StateDto::Ready);
    assert!(v.connect);
    assert!(a.view().seq > v.seq, "every read gets a larger number");
    // Hesap varken yanlış kutuya yapıştırılan kod türüyle reddedilir.
    assert_eq!(v.rights, Some(RightsDto::Unlimited("unlimited")));
    assert_eq!(to_json(&v)["rights"], json!("unlimited"));
    let aid = v.account.clone().unwrap();
    assert_eq!(parse_id(&aid).unwrap().len(), 32);

    // Bildirimler arayüz biçimine çevrilir (olay kanalı); kayıt bildirimi gelir.
    let mut sent = vec![];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let n = tokio::time::timeout_at(deadline, notices.recv()).await.expect("registered notice").unwrap();
        let j = to_json(&NoticeDto::from(&n));
        let done = j["kind"] == "registered";
        sent.push(j);
        if done {
            break;
        }
    }

    // Davet: kod döner, listede kimlikle görünür, kimlikle yeniden gösterilir ve iptal edilir.
    let code = a.invite_create("member").await.unwrap();
    let member_code = code.0.to_string();
    assert_eq!(
        a.friend_redeem(&SecretInput::new(&member_code)).unwrap_err(),
        ErrorDto::WrongKind { kind: CodeKindDto::Membership }
    );
    let v = a.view();
    assert_eq!(v.invites.len(), 1);
    let inv = v.invites[0].id.clone();
    assert_eq!(a.invite_code(&inv).unwrap().0.as_str(), code.0.as_str());
    assert!(matches!(a.invite_create("owner").await, Err(ErrorDto::BadInput { .. })));

    // İkinci üye köprü üzerinden katılır; ikisi de birbirini karşılıklı görür.
    let bdir = temp_dir("ipc-b");
    let (b, mut bn) = ipc(s.port, &bdir);
    let db = b.draft(&SecretInput::new(&member_code), "Veli").unwrap();
    assert_eq!(db.inviter.as_ref().map(|p| p.account.clone()), Some(aid.clone()));
    b.create(&db.id).unwrap();
    let vb = until("B sees A", &b, |v| v.friends.iter().any(|f| f.account == aid && f.mutual && f.verified)).await;
    let bid = vb.account.unwrap();
    let va = until("A sees B", &a, |v| v.friends.iter().any(|f| f.account == bid && f.mutual && f.nick == "Veli")).await;
    assert!(va.invites.is_empty());
    let f = to_json(&va)["friends"][0].clone();
    assert_eq!(f["account"], json!(bid));
    assert!(f.get("presence").is_none() && f.get("mutual").is_some(), "flat friend shape: {f}");

    // İptal edilmiş daveti yeniden göstermek mümkün değil.
    let x = a.invite_create("friend").await.unwrap();
    let xid = a.view().invites[0].id.clone();
    a.invite_cancel(&xid).unwrap();
    assert_eq!(a.invite_code(&xid).unwrap_err(), ErrorDto::NotFound);
    let friend_code = x.0.to_string();

    // Ad, çıkarma, bozuk kimlik.
    a.set_nick("Ali Can").unwrap();
    assert_eq!(a.set_nick(" ").unwrap_err(), ErrorDto::Nick);
    until("B sees the new nick", &b, |v| v.friends.iter().any(|f| f.account == aid && f.nick == "Ali Can")).await;
    assert!(matches!(a.friend_remove("bozuk"), Err(ErrorDto::BadInput { .. })));
    a.friend_remove(&bid).unwrap();
    until("B no longer mutual", &b, |v| v.friends.iter().any(|f| f.account == aid && !f.mutual)).await;

    // Bağlantı ayarı.
    a.connect(false);
    let v = until("off", &a, |v| v.status == StatusDto::Off).await;
    assert!(!v.connect);
    assert_eq!(a.invite_create("friend").await.unwrap_err(), ErrorDto::NotConnected);
    a.connect(true);
    until("online again", &a, |v| v.status == StatusDto::Online).await;

    // Bu testte iki tarafın ürettiği bütün bildirimlerde ve son görünümlerde kod yok (kodlar
    // yalnızca dönüş değeri olarak çıkar).
    while let Ok(n) = notices.try_recv() {
        sent.push(to_json(&NoticeDto::from(&n)));
    }
    while let Ok(n) = bn.try_recv() {
        sent.push(to_json(&NoticeDto::from(&n)));
    }
    sent.push(to_json(&a.view()));
    sent.push(to_json(&b.view()));
    let all = serde_json::to_string(&sent).unwrap();
    for secret in [&recovery, &member_code, &friend_code] {
        let tail = secret.rsplit('.').next().unwrap();
        assert!(!all.contains(tail), "a code leaked into the view or a notice");
    }

    // Yerel silme: hesap gider, sunucudaki kayıt kalır.
    let aid_bytes = parse_id(&aid).unwrap();
    a.delete_local().await.unwrap();
    assert_eq!(a.view().state, StateDto::None);
    assert!(client::fetch_cert(&Target::insecure_local(s.port), &aid_bytes).await.unwrap().is_some());
    assert!(a.shutdown().await);

    // Kapanıştan sonra hesap dosyasına yazılmaz.
    assert!(b.shutdown().await);
    let before = std::fs::read(bdir.join(crate::account::store::FILE)).unwrap();
    assert!(matches!(b.set_nick("Başka"), Err(ErrorDto::Store { .. })));
    assert_eq!(std::fs::read(bdir.join(crate::account::store::FILE)).unwrap(), before);
}

/// "Sunucuya bağlan" kapalıyken açılış: arayüz açana kadar hiç bağlanılmaz.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn starts_offline_until_the_setting_is_applied() {
    let s = server().await;
    let dir = temp_dir("ipc-offline");
    let (a, _n) = ipc(s.port, &dir);
    let d = a.draft(&SecretInput::new(&first_invite_text(&s.st)), "Ali").unwrap();
    a.create(&d.id).unwrap();
    let id = parse_id(&until("online", &a, |v| v.status == StatusDto::Online).await.account.unwrap()).unwrap();
    assert!(a.shutdown().await);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while s.st.is_online(&id) {
        assert!(tokio::time::Instant::now() < deadline, "old session never closed");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let opts = Options { machine_id: Some("ipc-test-machine".into()), connect: false, target: Some(Target::insecure_local(s.port)), ..Options::default() };
    let (flows, _n) = Flows::start(Store::open(&dir, false), opts);
    let a = AccountIpc::new(flows);
    let v = a.view();
    assert_eq!((v.state, v.status, v.connect), (StateDto::Ready, StatusDto::Off, false));
    // Kısa gözlem: kapalı istemci gecikmeli de olsa bağlanmaz.
    for _ in 0..15 {
        assert!(!s.st.is_online(&id), "a disabled client never connects");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(a.view().status, StatusDto::Off);
    a.connect(true);
    until("online", &a, |v| v.status == StatusDto::Online).await;
    assert!(s.st.is_online(&id));
    assert!(a.shutdown().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn temporary_data_dir_is_locked() {
    let s = server().await;
    let opts = Options { machine_id: Some("m".into()), target: Some(Target::insecure_local(s.port)), ..Options::default() };
    let (flows, _n) = Flows::start(Store::open(&temp_dir("ipc-temp"), true), opts);
    let a = AccountIpc::new(flows);
    assert_eq!(a.view().state, StateDto::Locked { lock: LockDto::TemporaryDataDir });
    assert_eq!(to_json(&a.view().state), json!({"kind": "locked", "lock": {"kind": "temporary-data-dir"}}));
    let err = a.draft(&SecretInput::new(&first_invite_text(&s.st)), "Ali").map(|_| ()).unwrap_err();
    assert_eq!(err, ErrorDto::Locked { lock: LockDto::TemporaryDataDir });
}
