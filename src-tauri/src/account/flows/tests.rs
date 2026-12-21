//! Akış testleri: süreç içinde çalışan gerçek sunucuya karşı birden çok "uygulama" (her biri
//! kendi klasörüyle). Çökme noktaları test kancalarıyla ya da uygulamayı yeniden başlatarak
//! denenir. "Olmadı" denetimleri süreye değil sunucu durumuna bakar.

use std::path::{Path, PathBuf};

use super::*;
use crate::account::store::FILE;
use crate::account::testutil::{TestServer, first_invite_text, grant, server, temp_dir};

const MACHINE: &str = "test-machine-guid";
const WAIT: Duration = Duration::from_secs(15);

struct Node {
    flows: Flows,
    notices: mpsc::UnboundedReceiver<Notice>,
    dir: PathBuf,
    port: u16,
}

fn opts(port: u16, machine: &str) -> Options {
    Options {
        machine_id: Some(machine.into()),
        connect: true,
        target: Some(Target::insecure_local(port)),
        timing: Timing::default(),
        backup_delay: Duration::from_millis(100),
        retry_delay: Duration::from_millis(100),
    }
}

fn node_in(dir: PathBuf, port: u16, machine: &str) -> Node {
    let (flows, notices) = Flows::start(Store::open(&dir, false), opts(port, machine));
    Node { flows, notices, dir, port }
}

fn node(port: u16) -> Node {
    node_in(temp_dir("flows"), port, MACHINE)
}

/// Diskteki dosya (yalnızca okur; çalışan uygulamanın yazmasına dokunmaz).
fn file(dir: &Path) -> AccountFile {
    serde_json::from_slice(&std::fs::read(dir.join(FILE)).unwrap()).unwrap()
}

fn has(v: &View, id: &Id, pred: impl Fn(&FriendView) -> bool) -> bool {
    v.friends.iter().any(|f| &f.account == id && pred(f))
}

/// Koşul sağlanana kadar bekler (sunucu durumu gibi görünüm dışı şeyler için).
async fn eventually(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !cond() {
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

impl Node {
    fn id(&self) -> Id {
        self.flows.view().account.expect("account")
    }

    async fn until(&self, what: &str, pred: impl Fn(&View) -> bool) -> View {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let v = self.flows.view();
            if pred(&v) {
                return v;
            }
            if tokio::time::Instant::now() > deadline {
                panic!("timed out waiting for {what}: {v:#?}");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn notice(&mut self, what: &str, pred: impl Fn(&Notice) -> bool) -> Notice {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            match tokio::time::timeout_at(deadline, self.notices.recv()).await {
                Ok(Some(n)) if pred(&n) => return n,
                Ok(Some(_)) => {}
                Ok(None) => panic!("notices closed while waiting for {what}"),
                Err(_) => panic!("timed out waiting for {what}"),
            }
        }
    }

    /// Şimdiye kadar biriken bildirimler.
    fn drain(&mut self) -> Vec<Notice> {
        let mut out = vec![];
        while let Ok(n) = self.notices.try_recv() {
            out.push(n);
        }
        out
    }

    /// İşlenmiş son `ready`'nin oturumu (bağlı değilse 0).
    fn synced_session(&self) -> u64 {
        let s = self.flows.inner.handle().map(|h| h.session()).unwrap_or(0);
        if s != 0 && self.flows.inner.synced.load(Ordering::SeqCst) == s { s } else { 0 }
    }

    /// Açık oturumun `ready`'si işlendi (dosya uzlaştırılmış, davet oluşturulabilir).
    async fn synced(&self) -> u64 {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let s = self.synced_session();
            if s != 0 {
                return s;
            }
            assert!(tokio::time::Instant::now() < deadline, "session never synced: {:#?}", self.flows.view());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// `after`'dan sonraki bir oturumun `ready`'si işlendi.
    async fn synced_after(&self, after: u64) -> u64 {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let s = self.synced_session();
            if s > after {
                return s;
            }
            assert!(tokio::time::Instant::now() < deadline, "no new session after {after}: {:#?}", self.flows.view());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn reconnect(&self) -> u64 {
        let before = self.synced_session();
        self.flows.set_connect(false);
        self.until("off", |v| v.status == Status::Off).await;
        self.flows.set_connect(true);
        self.synced_after(before).await
    }

    /// Uygulamayı kapatıp aynı klasörle yeniden açar (çökme/yeniden başlatma).
    async fn restart(self) -> Node {
        self.flows.shutdown().await;
        node_in(self.dir, self.port, MACHINE)
    }
}

/// Yönetici: ilk davetle hesap açar. Kurtarma kodunu da döner.
async fn admin(s: &TestServer, nick: &str) -> (Node, String) {
    let n = node(s.port);
    let d = n.flows.draft_account(&first_invite_text(&s.st), nick).unwrap();
    assert!(d.recovery_code.starts_with("ALPK1.localhost."), "{}", d.recovery_code.as_str());
    assert!(d.inviter.is_none());
    assert!(!n.dir.join(FILE).exists(), "nothing is written before the user confirms");
    n.flows.create_account(d.id).unwrap();
    n.until("registered and online", |v| v.registered && v.status == Status::Online).await;
    n.synced().await;
    (n, d.recovery_code.to_string())
}

/// `inviter`ın üyelik davetiyle yeni üye; iki taraf birbirini imzalı adla ve karşılıklı görene
/// kadar bekler.
async fn member(s: &TestServer, inviter: &Node, nick: &str) -> (Node, String) {
    inviter.synced().await;
    let code = inviter.flows.create_invite(InviteKind::Member).await.unwrap();
    let n = node(s.port);
    let d = n.flows.draft_account(&code, nick).unwrap();
    let iid = inviter.id();
    assert_eq!(d.inviter.as_ref().map(|i| i.0), Some(iid));
    n.flows.create_account(d.id).unwrap();
    let nid = n.until("registered", |v| v.registered && v.status == Status::Online).await.account.unwrap();
    n.until("inviter verified and mutual", |v| has(v, &iid, |f| f.presence.mutual && f.verified)).await;
    inviter.until("member verified and mutual", |v| has(v, &nid, |f| f.presence.mutual && f.verified && f.nick == nick)).await;
    n.synced().await;
    (n, d.recovery_code.to_string())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn membership_invite_makes_both_friends() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    assert_eq!(a.flows.view().rights, Some(None), "the administrator has unlimited invites");
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    assert!(a.drain().contains(&Notice::FriendAdded { account: bid, nick: "Veli".into() }));
    assert!(a.flows.view().invites.is_empty() && file(&a.dir).invites.is_empty(), "the secret is gone after the proof");
    assert!(has(&b.flows.view(), &aid, |f| f.nick == "Ali" && f.confirmed));
    // Yeni üyenin davet hakkı yok: sunucu reddeder, sır dosyada kalmaz.
    assert_eq!(b.flows.view().rights, Some(Some(0)));
    assert_eq!(b.flows.create_invite(InviteKind::Member).await, Err(FlowError::Rejected(ErrorCode::NoRights)));
    assert!(file(&b.dir).invites.is_empty());
    // Yeniden başlatınca her şey yerinde; işlenmiş kanıt kaydı sunucu unuttuğu için temizlenir.
    eventually("proof acknowledged", || s.st.db().proofs_of(&aid).unwrap().is_empty()).await;
    let a = a.restart().await;
    a.synced().await;
    a.until("still friends", |v| has(v, &bid, |f| f.presence.mutual && f.verified)).await;
    assert_eq!(a.flows.view().friends.len(), 1);
    assert!(file(&a.dir).processed_proofs.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn friend_code_between_members() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (mut c, _) = member(&s, &a, "Cem").await;
    let (bid, cid) = (b.id(), c.id());
    assert!(!has(&c.flows.view(), &bid, |_| true));

    // Kod yanlış kutuda.
    let member_code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    assert_eq!(c.flows.redeem_friend_code(&member_code), Err(FlowError::WrongKind(CodeKind::Membership)));

    // İptal edilmiş kod: kesin ret; arkadaş listesi hiç değişmez.
    let x = b.flows.create_invite(InviteKind::Friend).await.unwrap();
    assert_eq!(b.flows.redeem_friend_code(&x), Err(FlowError::OwnCode));
    let xid = b.flows.view().invites[0].id;
    b.flows.cancel_invite(xid).unwrap();
    assert!(file(&b.dir).invites.is_empty());
    eventually("cancelled on the server", || s.st.db().open_invites_of(&bid, 0).unwrap().is_empty()).await;
    c.flows.hooks().pause_sync.store(true, Ordering::SeqCst);
    c.flows.redeem_friend_code(&x).unwrap();
    assert_eq!(c.flows.view().redeem_pending.as_ref().map(|p| p.0), Some(bid));
    assert!(!has(&c.flows.view(), &bid, |_| true), "not in the list while pending");
    c.flows.hooks().pause_sync.store(false, Ordering::SeqCst);
    c.flows.inner.sync_kick.notify_one();
    c.notice("redeem failed", |n| *n == Notice::RedeemFailed { inviter: bid, code: ErrorCode::InviteInvalid }).await;
    let v = c.flows.view();
    assert!(!has(&v, &bid, |_| true) && v.redeem_pending.is_none());
    assert!(file(&c.dir).pending_redeem.is_none());
    eventually("C does not list B", || !s.st.db().listed_by(&cid).unwrap().contains(&bid)).await;

    // Geçerli kod.
    let y = b.flows.create_invite(InviteKind::Friend).await.unwrap();
    c.flows.redeem_friend_code(&y).unwrap();
    c.notice("redeem done", |n| *n == Notice::RedeemDone { inviter: bid }).await;
    c.until("B verified and mutual", |v| has(v, &bid, |f| f.presence.mutual && f.verified && f.nick == "Veli")).await;
    b.until("C verified and mutual", |v| has(v, &cid, |f| f.presence.mutual && f.verified && f.nick == "Cem")).await;
    assert!(c.flows.view().redeem_pending.is_none());

    // Başkasının kullandığı kod: zaten arkadaş olan A'nın kaydı silinmez.
    let mut a = a;
    a.flows.redeem_friend_code(&y).unwrap();
    let n = a.notice("redeem failed", |n| matches!(n, Notice::RedeemFailed { .. })).await;
    assert!(matches!(n, Notice::RedeemFailed { code: ErrorCode::InviteUsed | ErrorCode::InviteInvalid, .. }), "{n:?}");
    a.until("still friends with B", |v| has(v, &bid, |f| f.presence.mutual) && v.redeem_pending.is_none()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn offline_changes_reach_the_server_on_next_login() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());

    a.flows.set_connect(false);
    a.until("off", |v| v.status == Status::Off).await;
    a.flows.set_nick("  Ali   Can ").unwrap();
    assert_eq!(a.flows.view().nick.as_deref(), Some("Ali Can"));
    assert_eq!(a.flows.set_nick(""), Err(FlowError::Nick));
    a.flows.set_connect(true);
    b.until("new nick", |v| has(v, &aid, |f| f.nick == "Ali Can")).await;

    a.flows.set_nick("Ali Han").unwrap();
    b.until("nick while online", |v| has(v, &aid, |f| f.nick == "Ali Han")).await;

    a.flows.set_connect(false);
    a.until("off", |v| v.status == Status::Off).await;
    a.flows.remove_friend(bid).unwrap();
    assert!(a.flows.view().friends.is_empty());
    assert!(s.st.db().is_mutual(&aid, &bid).unwrap(), "the server does not know yet");
    a.flows.set_connect(true);
    b.until("no longer mutual", |v| has(v, &aid, |f| !f.presence.mutual)).await;
    a.synced().await;
    assert!(a.flows.view().friends.is_empty(), "the server cannot add the friend back");
    assert!(!s.st.db().listed_by(&aid).unwrap().contains(&bid));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_after_saving_a_proof_only_acks_again() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let aid = a.id();
    let code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    a.flows.hooks().pause_sync.store(true, Ordering::SeqCst);
    let b = node(s.port);
    let d = b.flows.draft_account(&code, "Veli").unwrap();
    b.flows.create_account(d.id).unwrap();
    let bid = b.until("registered", |v| v.registered && v.status == Status::Online).await.account.unwrap();
    a.until("proof saved", |v| has(v, &bid, |f| f.verified)).await;
    assert_eq!(file(&a.dir).processed_proofs.len(), 1);
    assert_eq!(s.st.db().proofs_of(&aid).unwrap().len(), 1, "not acknowledged");
    assert!(!s.st.db().listed_by(&aid).unwrap().contains(&bid), "not announced");

    // Yeniden açılış: kanıt yeniden gelir, işlenmez, yalnızca onaylanır; arkadaşlık bildirilir.
    let mut a = a.restart().await;
    b.until("mutual after restart", |v| has(v, &aid, |f| f.presence.mutual && f.verified)).await;
    eventually("proof acknowledged", || s.st.db().proofs_of(&aid).unwrap().is_empty()).await;
    assert!(!a.drain().iter().any(|n| matches!(n, Notice::FriendAdded { .. })), "processed only once");
    assert_eq!(a.flows.view().friends.len(), 1);
    let a = a.restart().await;
    a.synced().await;
    assert!(file(&a.dir).processed_proofs.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn proof_is_acked_only_after_the_friend_is_announced() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let aid = a.id();
    let code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    // İlk iki arkadaş bildirimi geçici hata alır.
    a.flows.hooks().fail_friend_add.store(2, Ordering::SeqCst);
    let b = node(s.port);
    let d = b.flows.draft_account(&code, "Veli").unwrap();
    b.flows.create_account(d.id).unwrap();
    let bid = b.until("registered", |v| v.registered).await.account.unwrap();
    b.until("mutual", |v| has(v, &aid, |f| f.presence.mutual)).await;
    eventually("proof acknowledged", || s.st.db().proofs_of(&aid).unwrap().is_empty()).await;
    let log = a.flows.hooks().log.lock().unwrap().clone();
    let first_ack = log.iter().position(|e| *e == "ack").expect("ack sent");
    let failed: Vec<usize> = log.iter().enumerate().filter(|(_, e)| **e == "add-failed").map(|(i, _)| i).collect();
    let add = log.iter().position(|e| *e == "add").expect("add sent");
    assert_eq!(failed.len(), 2, "{log:?}");
    let added = log.iter().position(|e| *e == "added").expect("add succeeded");
    assert!(failed.iter().all(|i| *i < add) && add < added && added < first_ack, "the ack waits for a successful add: {log:?}");
    assert!(s.st.db().listed_by(&aid).unwrap().contains(&bid));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn proof_stays_unacked_when_the_friend_cannot_be_announced() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let aid = a.id();
    let code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    // İlk deneme + 5 yeniden deneme geçici hata: bu oturumda bırakılır, hiçbir sonuç uygulanmaz.
    a.flows.hooks().fail_friend_add.store(6, Ordering::SeqCst);
    let b = node(s.port);
    let d = b.flows.draft_account(&code, "Veli").unwrap();
    b.flows.create_account(d.id).unwrap();
    let bid = b.until("registered", |v| v.registered).await.account.unwrap();
    a.until("proof saved", |v| has(v, &bid, |f| f.verified)).await;
    eventually("worker gave up", || a.flows.hooks().gave_up.load(Ordering::SeqCst) == 1).await;
    // Eşitleyici bu oturumda bıraktı: onay gitmedi, kanıt sunucuda kalır.
    let log = a.flows.hooks().log.lock().unwrap().clone();
    assert!(!log.contains(&"ack") && !log.contains(&"added"), "{log:?}");
    assert_eq!(s.st.db().proofs_of(&aid).unwrap().len(), 1);
    assert!(!s.st.db().listed_by(&aid).unwrap().contains(&bid));
    // Bir sonraki uyandırmada (ör. yeni giriş) yeniden denenir.
    a.flows.inner.sync_kick.notify_one();
    // Yeni denemede bildirim başarılı olur, onay ardından gider.
    eventually("proof acknowledged", || s.st.db().proofs_of(&aid).unwrap().is_empty()).await;
    let log = a.flows.hooks().log.lock().unwrap().clone();
    let added = log.iter().position(|e| *e == "added").expect("added");
    let ack = log.iter().position(|e| *e == "ack").expect("ack");
    assert!(added < ack, "{log:?}");
    b.until("mutual", |v| has(v, &aid, |f| f.presence.mutual)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invite_with_lost_reply_is_cancelled_on_next_login() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let aid = a.id();
    let open = || s.st.db().open_invites_of(&aid, 0).unwrap().len();

    a.flows.set_connect(false);
    a.until("off", |v| v.status == Status::Off).await;
    assert_eq!(a.flows.create_invite(InviteKind::Friend).await, Err(FlowError::NotConnected));
    assert!(file(&a.dir).invites.is_empty(), "nothing is kept without a connection");
    a.flows.set_connect(true);
    a.synced().await;

    a.flows.hooks().lose_invite_ok.store(true, Ordering::SeqCst);
    assert_eq!(a.flows.create_invite(InviteKind::Friend).await, Err(FlowError::Unknown));
    a.flows.hooks().lose_invite_ok.store(false, Ordering::SeqCst);
    let f = file(&a.dir);
    assert_eq!(f.invites.len(), 1);
    assert_eq!(f.invites[0].expires, 0, "the code was never shown");
    assert!(a.flows.view().invites.is_empty());
    assert_eq!(open(), 1);

    a.reconnect().await;
    eventually("orphan invite cancelled", || open() == 0 && file(&a.dir).invites.is_empty()).await;

    // Kod gösterilen davet: iptal hem sırrı hem sunucudaki daveti kapatır.
    let code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    let id = a.flows.view().invites[0].id;
    assert_eq!(a.flows.invite_code(&id).unwrap(), code);
    a.flows.cancel_invite(id).unwrap();
    assert_eq!(a.flows.cancel_invite(id), Err(FlowError::NotFound));
    eventually("cancelled on the server", || open() == 0).await;
    let b = node(s.port);
    let d = b.flows.draft_account(&code, "Veli").unwrap();
    b.flows.create_account(d.id).unwrap();
    b.until("register refused", |v| v.status == Status::Stopped(Stop::RegisterFailed(ErrorCode::InviteInvalid))).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_friend_code_is_sent_after_restart() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (c, _) = member(&s, &a, "Cem").await;
    let (bid, cid) = (b.id(), c.id());

    // Çevrimdışı girilen kod, sonra vazgeçilen kişi: sunucuya hiçbir şey gitmez.
    let x = b.flows.create_invite(InviteKind::Friend).await.unwrap();
    c.flows.set_connect(false);
    c.until("off", |v| v.status == Status::Off).await;
    c.flows.redeem_friend_code(&x).unwrap();
    assert_eq!(c.flows.redeem_friend_code(&x), Err(FlowError::Busy));
    c.flows.remove_friend(bid).unwrap();
    assert!(c.flows.view().redeem_pending.is_none());

    // Yeniden girilip uygulama kapatılan kod: açılışta gönderilir.
    c.flows.redeem_friend_code(&x).unwrap();
    assert_eq!(c.flows.view().redeem_pending.as_ref().map(|p| p.0), Some(bid));
    assert!(file(&c.dir).pending_redeem.as_ref().is_some_and(|p| p.inviter == bid));
    assert!(!has(&c.flows.view(), &bid, |_| true), "the list changes only on success");
    let mut c = c.restart().await;
    c.notice("redeem done", |n| *n == Notice::RedeemDone { inviter: bid }).await;
    c.until("B mutual", |v| has(v, &bid, |f| f.presence.mutual && f.verified) && v.redeem_pending.is_none()).await;
    b.until("C mutual", |v| has(v, &cid, |f| f.presence.mutual && f.verified)).await;
    assert!(file(&c.dir).pending_redeem.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lost_friend_code_reply_succeeds_on_retry_after_the_inviter_acked() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (mut c, _) = member(&s, &a, "Cem").await;
    let (bid, cid) = (b.id(), c.id());
    let x = b.flows.create_invite(InviteKind::Friend).await.unwrap();

    let count = |c: &Node, e: &str| c.flows.hooks().log.lock().unwrap().iter().filter(|x| **x == e).count();
    c.flows.hooks().lose_redeem_reply.store(true, Ordering::SeqCst);
    c.flows.redeem_friend_code(&x).unwrap();
    eventually("reply lost", || count(&c, "redeem-lost") == 1).await;
    c.flows.hooks().lose_redeem_reply.store(false, Ordering::SeqCst);
    // Sunucu işledi, B kanıtı doğrulayıp onayladı (davet satırı silindi); C sonucu bilmiyor.
    b.until("B pinned C", |v| has(v, &cid, |f| f.verified)).await;
    eventually("proof acknowledged", || s.st.db().proofs_of(&bid).unwrap().is_empty()).await;
    assert!(c.flows.view().redeem_pending.is_some());
    assert_eq!(count(&c, "redeem"), 1);

    c.reconnect().await;
    c.notice("redeem done", |n| *n == Notice::RedeemDone { inviter: bid }).await;
    assert_eq!(count(&c, "redeem"), 2, "the second session sent the same use again");
    c.until("B mutual", |v| has(v, &bid, |f| f.presence.mutual && f.verified) && v.redeem_pending.is_none()).await;
}

/// Sunucudaki liste yedeğindeki kişiler (yedek, hesabın kendi dosyasındaki anahtarla açılır);
/// yedek yoksa ya da açılamıyorsa `None`.
fn backup_friends(s: &TestServer, owner: &Path) -> Option<Vec<Id>> {
    let f = file(owner);
    let blob = s.st.db().backup(&f.account).unwrap()?;
    friends::open_backup(&f, &blob).ok().map(|r| r.friends.iter().map(|x| x.account).collect())
}

fn backup_has(s: &TestServer, owner: &Path, id: &Id) -> bool {
    backup_friends(s, owner).is_some_and(|l| l.contains(id))
}

async fn backup_found(n: &mut Node) -> u64 {
    match n.notice("backup found", |n| matches!(n, Notice::Backup(BackupState::Found { friends: 1, .. }))).await {
        Notice::Backup(BackupState::Found { id, .. }) => id,
        _ => unreachable!(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_into_an_empty_folder_restores_the_list() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    eventually("backup arrived", || backup_has(&s, &a.dir, &bid)).await;

    // Klasör kayboldu: yeni, boş klasörde kurtarma. Eski kopya oturumunu kaybeder.
    let mut a2 = node(s.port);
    assert_eq!(a2.flows.recover(&code, "Ali").await, Ok(RecoverOutcome::Online));
    a.until("old copy replaced", |v| v.status == Status::Stopped(Stop::Replaced(wire::ReplacedReason::KeyRenewed))).await;
    let v = a2.flows.view();
    assert_eq!((v.account, v.generation, v.restore_pending), (Some(aid), 2, true));
    assert!(v.friends.is_empty());
    let backup = backup_found(&mut a2).await;
    // Karar verilmeden sunucudaki liste değiştirilmez (yedek okuma, liste adımlarından sonra gelir).
    assert!(s.st.db().is_mutual(&aid, &bid).unwrap());
    assert_eq!(a2.flows.finish_restore(RestoreChoice::Restore, Some(backup + 1)), Err(FlowError::NotFound), "only the backup shown");

    let before = a2.synced().await;
    a2.flows.finish_restore(RestoreChoice::Restore, Some(backup)).unwrap();
    a2.synced_after(before).await;
    a2.until("B mutual again", |v| has(v, &bid, |f| f.presence.mutual && f.verified && f.confirmed) && !v.restore_pending).await;
    b.until("A renewed", |v| has(v, &aid, |f| f.generation == 2 && f.presence.mutual && f.nick == "Ali")).await;
    assert_eq!(a2.flows.finish_restore(RestoreChoice::Skip, None), Err(FlowError::NotFound));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unconfirmed_restore_needs_confirmation() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    eventually("backup arrived", || backup_has(&s, &a.dir, &bid)).await;
    a.flows.shutdown().await;
    let mut a2 = node(s.port);
    assert_eq!(a2.flows.recover(&code, "Ali").await, Ok(RecoverOutcome::Online));
    let backup = backup_found(&mut a2).await;
    a2.flows.finish_restore(RestoreChoice::RestoreUnconfirmed, Some(backup)).unwrap();
    a2.until("listed but unconfirmed", |v| has(v, &bid, |f| !f.confirmed) && !v.restore_pending).await;
    // Onaysız kişi sunucuya arkadaş olarak bildirilmez (önceki kayıt da kaldırılır) ve yedeğe girmez.
    b.until("not mutual", |v| has(v, &aid, |f| !f.presence.mutual)).await;
    eventually("backup without the unconfirmed friend", || backup_friends(&s, &a2.dir).is_some_and(|l| !l.contains(&bid))).await;
    a2.flows.confirm_friend(bid).unwrap();
    b.until("mutual after confirming", |v| has(v, &aid, |f| f.presence.mutual)).await;
    eventually("backup with the confirmed friend", || backup_has(&s, &a2.dir, &bid)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renewal_makes_old_copies_stale() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    let copy = temp_dir("copy");
    std::fs::copy(a.dir.join(FILE), copy.join(FILE)).unwrap();

    assert_eq!(a.flows.recover(&code, "yok sayılır").await, Ok(RecoverOutcome::Online));
    let v = a.flows.view();
    assert_eq!((v.generation, v.nick.as_deref()), (2, Some("Ali")));

    let old = node_in(copy, s.port, MACHINE);
    old.until("stale copy", |v| matches!(v.status, Status::Stopped(Stop::StaleCert { .. }))).await;
    // Eski kopya da kurtarma koduyla yenilenebilir; o zaman diğeri düşer.
    assert_eq!(old.flows.recover(&code, "").await, Ok(RecoverOutcome::Online));
    assert_eq!(old.flows.view().generation, 3);
    a.until("replaced", |v| v.status == Status::Stopped(Stop::Replaced(wire::ReplacedReason::KeyRenewed))).await;

    // Başka hesabın kurtarma kodu bu klasörde kullanılamaz.
    let other = recovery::encode(&alp_protocol::addr::ServerAddr::parse("localhost").unwrap(), &Seed::from_bytes([42; 16]));
    assert_eq!(a.flows.recover(&other, "").await, Err(FlowError::WrongAccount));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn renewal_with_the_connection_turned_off_is_applied_later() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    a.flows.set_connect(false);
    a.until("off", |v| v.status == Status::Off).await;
    assert_eq!(a.flows.recover(&code, "").await, Ok(RecoverOutcome::Saved(Status::Off)));
    assert_eq!(a.flows.view().generation, 2);
    a.flows.set_connect(true);
    a.synced().await;
    let id = a.id();
    assert_eq!(s.st.db().account(&id).unwrap().unwrap().generation, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delete_with_the_recovery_code() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    let aid = a.id();
    let target = Target::insecure_local(s.port);
    let other = recovery::encode(&alp_protocol::addr::ServerAddr::parse("localhost").unwrap(), &Seed::from_bytes([42; 16]));
    assert_eq!(a.flows.delete_from_server(&other).await, Err(FlowError::WrongAccount));
    assert!(client::fetch_cert(&target, &aid).await.unwrap().is_some());
    a.flows.delete_from_server(&code).await.unwrap();
    assert_eq!(a.flows.view().state, AccountState::None);
    assert!(!a.dir.join(FILE).exists());
    assert_eq!(client::fetch_cert(&target, &aid).await.unwrap(), None);
    // Hesabı olmayan klasörde kurtarma: sunucu hesabı tanımıyor.
    assert_eq!(a.flows.recover(&code, "Ali").await, Err(FlowError::NotFound));
    assert!(!a.dir.join(FILE).exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_machine_is_asked_first() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let aid = a.id();
    a.flows.shutdown().await;
    let dir = a.dir.clone();
    eventually("old session closed", || !s.st.is_online(&aid)).await;

    let mut b = node_in(dir.clone(), s.port, "another-machine");
    b.notice("question", |n| *n == Notice::MachineQuestion).await;
    let v = b.flows.view();
    assert_eq!((v.state, v.status), (AccountState::MachineQuestion, Status::Off));
    assert!(b.flows.inner.handle().is_none(), "no connection before the answer");
    b.flows.answer_machine(true).await.unwrap();
    b.synced().await;
    b.flows.shutdown().await;

    let mut b = node_in(dir.clone(), s.port, "another-machine");
    b.synced().await;
    assert!(!b.drain().contains(&Notice::MachineQuestion), "remembered");
    assert_eq!(b.flows.answer_machine(true).await, Err(FlowError::NotFound));
    b.flows.shutdown().await;

    let mut c = node_in(dir.clone(), s.port, "third-machine");
    c.notice("question", |n| *n == Notice::MachineQuestion).await;
    c.flows.answer_machine(false).await.unwrap();
    assert_eq!(c.flows.view().state, AccountState::None);
    assert!(!dir.join(FILE).exists());
    assert!(client::fetch_cert(&Target::insecure_local(s.port), &aid).await.unwrap().is_some(), "only the local copy is deleted");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drafts_and_codes_in_the_wrong_box() {
    let s = server().await;
    let (a, code) = admin(&s, "Ali").await;
    let friend_code = a.flows.create_invite(InviteKind::Friend).await.unwrap();
    let n = node(s.port);
    assert!(matches!(n.flows.draft_account(&friend_code, "Veli"), Err(FlowError::WrongKind(CodeKind::Friend))));
    assert!(matches!(n.flows.draft_account(&code, "Veli"), Err(FlowError::WrongKind(CodeKind::Recovery))));
    assert!(matches!(n.flows.draft_account("ALPU1.bozuk.00000000", "Veli"), Err(FlowError::Code(_))));
    let member_code = a.flows.create_invite(InviteKind::Member).await.unwrap();
    assert!(matches!(n.flows.draft_account(&member_code, "  "), Err(FlowError::Nick)));
    assert!(matches!(a.flows.draft_account(&member_code, "Veli"), Err(FlowError::AccountExists)));
    assert_eq!(n.flows.recover(&member_code, "Veli").await, Err(FlowError::WrongKind(CodeKind::Membership)));
    assert!(!n.dir.join(FILE).exists());

    // Yalnızca gösterilen (son) taslak onaylanabilir: eski ekranın onayı başka hesabı yazamaz.
    let first = n.flows.draft_account(&member_code, "Veli").unwrap();
    let second = n.flows.draft_account(&member_code, "Veli").unwrap();
    assert_ne!(first.recovery_code.as_str(), second.recovery_code.as_str());
    assert_eq!(n.flows.create_account(first.id), Err(FlowError::NotFound));
    assert!(!n.dir.join(FILE).exists());
    n.flows.create_account(second.id).unwrap();
    n.until("registered", |v| v.registered && v.status == Status::Online).await;
    let (_, seed) = recovery::decode(&second.recovery_code).unwrap();
    assert_eq!(n.id(), seed.account_id(), "the saved recovery code belongs to the created account");

    // Başka sunucunun arkadaş kodu.
    let elsewhere = code::encode(&InviteCode {
        kind: CodeKind::Friend,
        addr: alp_protocol::addr::ServerAddr::parse("baska.com").unwrap(),
        inviter: Some(Inviter { account: Seed::from_bytes([42; 16]).account_id(), generation: 1, nick: "X".into() }),
        expires: 1,
        secret: InviteSecret::from_bytes([1; 16]),
    })
    .unwrap();
    assert_eq!(a.flows.redeem_friend_code(&elsewhere), Err(FlowError::WrongServer));
    assert!(file(&a.dir).pending_redeem.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn member_with_rights_invites_and_reregisters() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    grant(&s.st, &b.id(), 1);
    // Hak bir sonraki girişte görünür.
    b.reconnect().await;
    b.until("rights", |v| v.rights == Some(Some(1))).await;
    let (c, _) = member(&s, &b, "Cem").await;
    assert!(!has(&c.flows.view(), &a.id(), |_| true));

    // Sunucu hesabı unutursa (yönetici sildi) aynı kimlik yeni davetle yeniden kaydolur.
    let cid = c.id();
    let (ok, text) = alp_voice_server::admin::run_command(&s.st, "delete", &[alp_protocol::b64::encode(&cid)[..12].to_owned()]);
    assert!(ok, "{text}");
    c.until("deleted", |v| v.status == Status::Stopped(Stop::Replaced(wire::ReplacedReason::Deleted))).await;
    let fresh = a.flows.create_invite(InviteKind::Member).await.unwrap();
    c.flows.reregister(&fresh).unwrap();
    c.until("registered again", |v| v.registered && v.status == Status::Online).await;
    a.until("C added by the new invite", |v| has(v, &cid, |f| f.presence.mutual && f.verified)).await;
    assert_eq!(c.flows.view().account, Some(cid));
}

mod join_flow;
