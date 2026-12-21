//! Tek tıkla katılma: süreç içindeki gerçek sunucu üzerinden iki uygulama, ve kötü sunucunun
//! uydurabileceği mesajların doğrudan olay olarak verilmesi (UYELIK §10).

use alp_protocol::join::{self as wire_join, JoinMsg, Kind};
use alp_protocol::wire::JoinMode;

use super::*;
use crate::account::join::{Event, Mode, Report};

const SDP_OFFER: &str = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\na=offer\r\n";
const SDP_ANSWER: &str = "v=0\r\no=- 2 1 IN IP4 0.0.0.0\r\na=answer\r\n";

fn report(rev: u64, instance: Option<u64>, people: u8, mode: Mode) -> Report {
    Report { rev, instance, people, held: 0, mode }
}

fn join_event(n: &Notice) -> Option<&Event> {
    match n {
        Notice::Join { event, .. } => Some(event),
        _ => None,
    }
}

fn join_key(e: &Event) -> u64 {
    match e {
        Event::Ask { key, .. } | Event::MakeOffer { key, .. } | Event::Answer { key, .. } | Event::Waiting { key } | Event::Offer { key, .. } | Event::Ended { key, .. } => *key,
    }
}

/// Gönderim sırası boşalana kadar (kanalda ya da işlenmekte mesaj kalmayana kadar) bekler.
async fn send_queue_idle(n: &Node) {
    eventually("join send queue idle", || n.flows.inner.hooks.join_inflight.load(Ordering::SeqCst) == 0).await;
}

fn joins_in(ns: &[Notice]) -> Vec<Event> {
    ns.iter().filter_map(join_event).cloned().collect()
}

impl Node {
    /// Bu denemenin ilk katılma olayı (önce gelen başka olaylar atlanır, bu denemeninkiler atlanmaz).
    async fn first_join_event(&mut self, key: u64) -> Event {
        let (ev, _) = self.join_notice("first event of the attempt", |e| join_key(e) == key).await;
        ev
    }

    async fn join_notice(&mut self, what: &str, pred: impl Fn(&Event) -> bool) -> (Event, Option<String>) {
        match self.notice(what, |n| join_event(n).is_some_and(&pred)).await {
            Notice::Join { event, nick } => (event, nick),
            _ => unreachable!(),
        }
    }

    /// Arkadaşın bildirdiği oda.
    async fn room_of(&self, friend: &Id) -> wire::RoomInfo {
        let v = self.until("friend's room", |v| has(v, friend, |f| f.presence.room.is_some())).await;
        v.friends.iter().find(|f| &f.account == friend).unwrap().presence.room.clone().unwrap()
    }
}

/// Bir düğümün kendi anahtarıyla imzaladığı katılma mesajı (sunucunun gördüğü ve yeniden
/// gönderebileceği biçim).
fn signed(dir: &Path, to: &Id, body: &[u8]) -> (Vec<u8>, [u8; 64]) {
    let a = file(dir);
    let device = SigningKey::from_bytes(a.device_secret.bytes());
    let cert = Cert::parse(&a.cert).unwrap();
    let sig = sign::sign_msg(&device, &cert, &a.server_addr().unwrap(), to, body).unwrap();
    (a.cert.clone(), sig)
}

fn msg(from: Id, cert: Vec<u8>, body: Vec<u8>, sig: [u8; 64]) -> Server {
    Server::Msg { from, cert, body, sig }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_click_join_through_the_server() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());

    // Oda yokken katılınamaz.
    assert_eq!(b.flows.join_request(aid), Err(FlowError::Join(JoinFail::NotInRoom)));

    // A odasını açar: B odayı, kişi sayısını ve kipi görür.
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    let r = b.room_of(&aid).await;
    assert_eq!((r.count, r.mode), (1, JoinMode::Open));

    let gk = b.flows.join_request(aid).unwrap();
    let (ev, nick) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, friend } = ev else { unreachable!() };
    assert_eq!(friend, bid);
    assert_eq!(nick.as_deref(), Some("Veli"), "the name comes from the signed profile in the list");
    a.flows.join_offer(hk, SDP_OFFER.into()).unwrap();
    let (ev, _) = b.join_notice("offer", |e| matches!(e, Event::Offer { .. })).await;
    assert_eq!(ev, Event::Offer { key: gk, sdp: SDP_OFFER.into() });
    b.flows.join_answer(gk, SDP_ANSWER.into()).unwrap();
    let (ev, _) = a.join_notice("answer", |e| matches!(e, Event::Answer { .. })).await;
    assert_eq!(ev, Event::Answer { key: hk, sdp: SDP_ANSWER.into() });

    // Odaya alındı: sayı aynı anda güncellenir ve arkadaşlara bildirilir.
    a.flows.join_admitted(hk, report(2, Some(1), 2, Mode::Open)).unwrap();
    b.flows.join_joined(gk).unwrap();
    b.until("count 2", |v| has(v, &aid, |f| f.presence.room.as_ref().is_some_and(|r| r.count == 2))).await;
    assert_eq!(r.room, b.room_of(&aid).await.room, "same room id within one ownership period");

    // Kapalı kip: oda bildirilmez.
    a.flows.room_report(report(3, Some(1), 2, Mode::Closed)).unwrap();
    b.until("room hidden", |v| has(v, &aid, |f| f.presence.room.is_none())).await;
    assert_eq!(b.flows.join_request(aid), Err(FlowError::Join(JoinFail::NotInRoom)));

    // Yeni sahiplik dönemi: yeni oda kimliği.
    a.flows.room_report(report(4, Some(2), 1, Mode::Ask)).unwrap();
    let r2 = b.room_of(&aid).await;
    assert_ne!(r2.room, r.room);
    assert_eq!(r2.mode, JoinMode::Ask);

    // Bana sor: B bekler, A reddeder.
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, nick) = a.join_notice("ask", |e| matches!(e, Event::Ask { .. })).await;
    let Event::Ask { key: hk, .. } = ev else { unreachable!() };
    assert_eq!(nick.as_deref(), Some("Veli"));
    b.join_notice("waiting", |e| *e == Event::Waiting { key: gk }).await;
    a.flows.join_decide(hk, false).unwrap();
    b.join_notice("refused", |e| matches!(e, Event::Ended { key, why: join::End::Refused(wire_join::Refusal::Refused), .. } if *key == gk))
        .await;

    // Oda kapanınca arkadaş görmez.
    a.flows.room_report(report(5, None, 0, Mode::Ask)).unwrap();
    b.until("room gone", |v| has(v, &aid, |f| f.presence.room.is_none())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_is_announced_again_after_reconnect_and_cancel_crosses() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 3, Mode::Ask)).unwrap();
    let r = b.room_of(&aid).await;
    // A koptu: B odayı kaybeder (eski görüntü yeniden bildirim sanılmasın diye önce bu beklenir).
    a.flows.set_connect(false);
    b.until("A offline", |v| has(v, &aid, |f| !f.presence.online && f.presence.room.is_none())).await;
    a.flows.set_connect(true);
    b.until("room back after reconnect", |v| has(v, &aid, |f| f.presence.online && f.presence.room.as_ref() == Some(&r))).await;

    // Katılan vazgeçer: sahibin sorusu kapanır.
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask", |e| matches!(e, Event::Ask { .. })).await;
    let Event::Ask { key: hk, .. } = ev else { unreachable!() };
    b.flows.join_cancel(gk);
    a.join_notice("cancelled", |e| *e == Event::Ended { key: hk, role: join::Role::Host, why: join::End::Cancelled }).await;
    assert_eq!(a.flows.join_decide(hk, true), Err(FlowError::Join(JoinFail::NoAttempt)));

    // Arkadaş çıkarılınca süren deneme biter. "Bekle" ulaşmış ve A'nın gönderimi bitmiş olmalı:
    // yoksa A'nın bekleyen mesajı sunucuda reddedilir ve deneme "ulaşılamadı" ile biter (o da doğru
    // ama burada sınanan arkadaş değişikliği değil).
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask", |e| matches!(e, Event::Ask { .. })).await;
    let Event::Ask { key: hk, .. } = ev else { unreachable!() };
    b.join_notice("waiting", |e| *e == Event::Waiting { key: gk }).await;
    send_queue_idle(&a).await;
    b.flows.remove_friend(aid).unwrap();
    let ended = b.drain();
    assert!(joins_in(&ended).contains(&Event::Ended { key: gk, role: join::Role::Guest, why: join::End::FriendChanged }), "{ended:?}");
    a.join_notice("friend no longer mutual", |e| *e == Event::Ended { key: hk, role: join::Role::Host, why: join::End::FriendChanged }).await;
}

/// Kötü sunucu: imzalı gövdeleri yeniden gönderir, başkası adına verir, değiştirir; kendi
/// ürettiği sertifikayı ekler. Uygulama yalnızca listede sabitlenmiş sertifikayla doğrulananı işler.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forged_or_replayed_join_messages_are_dropped() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (b, b_recovery) = member(&s, &a, "Veli").await;
    let (c, _) = member(&s, &a, "Cem").await;
    // D, A'nın daveti ile girer, sonra A onu listesinden çıkarır: artık A'nın arkadaşı değil.
    let (d, _) = member(&s, &a, "Deniz").await;
    a.flows.remove_friend(d.id()).unwrap();
    d.until("A no longer mutual", |v| has(v, &a.id(), |f| !f.presence.mutual)).await;
    let (aid, bid, cid, did) = (a.id(), b.id(), c.id(), d.id());
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    let room = b.room_of(&aid).await.room;
    a.drain();
    let inject = |a: &Node, m: Server| a.flows.inner.on_event(m);

    let req = |att: u8| wire_join::encode(&JoinMsg { room, attempt: [att; 16], kind: Kind::Request }).unwrap();

    // Geçerli istek (yol çalışıyor mu).
    let body = req(1);
    let (bcert, sig) = signed(&b.dir, &aid, &body);
    inject(&a, msg(bid, bcert.clone(), body.clone(), sig));
    assert!(matches!(joins_in(&a.drain()).as_slice(), [Event::MakeOffer { friend, .. }] if *friend == bid));

    // Aynı imzalı istek yeniden: hiçbir şey olmaz.
    inject(&a, msg(bid, bcert.clone(), body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "replay");

    // B'nin imzası başka bir hesabın (C) adına: C'nin sertifikasıyla doğrulanmaz.
    let body = req(2);
    let (_, sig) = signed(&b.dir, &aid, &body);
    inject(&a, msg(cid, file(&c.dir).cert, body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "sender swapped");

    // B'nin C'ye imzaladığı mesaj A'ya verildi: alıcı imzanın kapsamında.
    let (_, sig) = signed(&b.dir, &cid, &body);
    inject(&a, msg(bid, bcert.clone(), body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "recipient swapped");

    // Gövde değiştirildi (hâlâ geçerli bir istek: yalnızca imza tutmaz).
    let (_, sig) = signed(&b.dir, &aid, &body);
    let tampered = req(9);
    assert!(wire_join::parse(&tampered).is_ok());
    inject(&a, msg(bid, bcert.clone(), tampered, sig));
    assert!(joins_in(&a.drain()).is_empty(), "tampered body");

    // Listede olmayan hesap (D, sunucuda üye ama A'nın arkadaşı değil).
    let (dcert, sig) = signed(&d.dir, &aid, &body);
    inject(&a, msg(did, dcert, body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "not a friend");

    // Aynı nesilde başka bir cihaz anahtarı (kurtarma kodunu ele geçiren ya da sunucu): A'da
    // sabitlenmiş sertifika başka olduğu için doğrulanmaz; mesajla gelen sertifikaya bakılmaz.
    let (_, seed) = recovery::decode(&b_recovery).unwrap();
    let rogue = keys::new_device_key().unwrap();
    let rogue_cert = Cert::issue(&seed.master_key(), &rogue.verifying_key(), 1).unwrap();
    let addr = file(&b.dir).server_addr().unwrap();
    let sig = sign::sign_msg(&rogue, &rogue_cert, &addr, &aid, &body).unwrap();
    inject(&a, msg(bid, rogue_cert.raw().to_vec(), body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "same generation, other key");
    // Daha yüksek nesil ama A henüz sabitlemedi: işlenmez (sertifika sunucunun arkadaş bilgisiyle gelir).
    let next_cert = Cert::issue(&seed.master_key(), &rogue.verifying_key(), 2).unwrap();
    let sig = sign::sign_msg(&rogue, &next_cert, &addr, &aid, &body).unwrap();
    inject(&a, msg(bid, next_cert.raw().to_vec(), body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "unpinned newer generation");

    // Onaylanmamış (yedekten onaysız gelmiş) arkadaş: işlenmez.
    a.flows
        .inner
        .update(|f| {
            f.friend_mut(&cid).unwrap().confirmed = false;
            Ok(())
        })
        .unwrap();
    let body = req(3);
    let (ccert, sig) = signed(&c.dir, &aid, &body);
    inject(&a, msg(cid, ccert.clone(), body.clone(), sig));
    assert!(joins_in(&a.drain()).is_empty(), "unconfirmed friend");
    a.flows.confirm_friend(cid).unwrap();
    inject(&a, msg(cid, ccert, body, sig));
    assert!(matches!(joins_in(&a.drain()).as_slice(), [Event::MakeOffer { friend, .. }] if *friend == cid));
}

/// Kötü sunucu teklifi değiştirir: katılan değişmiş teklifi imzasız olduğu için hiç görmez;
/// gerçek teklifin cevabını başka bir denemeye taşımak da işe yaramaz.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn altered_offer_never_reaches_the_guest() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    let room = b.room_of(&aid).await.room;
    let gk = b.flows.join_request(aid).unwrap();
    // Sahibin imzasını taşıyan ama SDP'si değiştirilmiş teklif: B, A'nın sabitlenmiş sertifikasıyla doğrulayamaz.
    let att = {
        let j = b.flows.inner.joins();
        j.guest_attempt_for_test().unwrap()
    };
    let real = wire_join::encode(&JoinMsg { room, attempt: att, kind: Kind::Offer { sdp: SDP_OFFER.into() } }).unwrap();
    let (acert, sig) = signed(&a.dir, &b.id(), &real);
    let fake = wire_join::encode(&JoinMsg { room, attempt: att, kind: Kind::Offer { sdp: SDP_ANSWER.into() } }).unwrap();
    b.flows.inner.on_event(msg(aid, acert.clone(), fake, sig));
    assert!(joins_in(&b.drain()).is_empty(), "altered offer");
    // Gerçeği geçer; yinelemesi ikinci kez işlenmez.
    b.flows.inner.on_event(msg(aid, acert.clone(), real.clone(), sig));
    assert_eq!(joins_in(&b.drain()), vec![Event::Offer { key: gk, sdp: SDP_OFFER.into() }]);
    b.flows.inner.on_event(msg(aid, acert, real, sig));
    assert!(joins_in(&b.drain()).is_empty(), "replayed offer");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn offline_host_ends_the_request() {
    let s = server().await;
    let (a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    // A bağlantıyı kesti ama B henüz duymadı: istek ulaşmaz ya da çevrimdışı bilgisi denemeyi bitirir.
    a.flows.set_connect(false);
    a.until("off", |v| v.status == Status::Off).await;
    match b.flows.join_request(aid) {
        Ok(gk) => {
            b.join_notice("ended", |e| matches!(e, Event::Ended { key, .. } if *key == gk)).await;
        }
        Err(e) => assert_eq!(e, FlowError::Join(JoinFail::NotInRoom)),
    }
    b.until("A offline", |v| has(v, &aid, |f| !f.presence.online && f.presence.room.is_none())).await;
}

/// Doğrulama ile geçiş arasında arkadaş çıkarılırsa mesaj işlenmez (yetki kilit altında yeniden denetlenir).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn friend_removed_between_verify_and_apply() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    let room = b.room_of(&aid).await.room;
    a.drain();
    let body = wire_join::encode(&JoinMsg { room, attempt: [1; 16], kind: Kind::Request }).unwrap();
    let (bcert, sig) = signed(&b.dir, &aid, &body);
    let inner = a.flows.inner.clone();
    *a.flows.inner.hooks.after_verify.lock().unwrap() = Some(Box::new(move || {
        inner
            .update(|f| {
                f.friends.retain(|x| x.account != bid);
                Ok(())
            })
            .unwrap();
    }));
    a.flows.inner.on_event(msg(bid, bcert, body, sig));
    assert!(joins_in(&a.drain()).is_empty(), "removed friend");
    let j = a.flows.inner.joins();
    assert!(j.attempts().is_empty());
}

/// Süren denemenin arkadaşı çıkarılınca ya da onayı kalkınca deneme bir sonraki geçişte biter;
/// geç gelen cevap uygulanmaz.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attempt_ends_when_friend_loses_confirmation() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, .. } = ev else { unreachable!() };
    a.flows
        .inner
        .update(|f| {
            f.friend_mut(&bid).unwrap().confirmed = false;
            Ok(())
        })
        .unwrap();
    assert_eq!(a.flows.join_offer(hk, SDP_OFFER.into()), Err(FlowError::Join(JoinFail::NoAttempt)));
    let ended = a.drain();
    assert!(joins_in(&ended).contains(&Event::Ended { key: hk, role: join::Role::Host, why: join::End::FriendChanged }), "{ended:?}");
    let _ = gk;
}

/// Oturum değişince (bağlantı durdurulmadan) süren denemeler biter: `ready` işlendiği anda, her
/// geçişin önceki oturum taramasıyla. Yeni oturumda açılan deneme sürer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn new_session_ends_running_attempts() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Ask)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask", |e| matches!(e, Event::Ask { .. })).await;
    let Event::Ask { key: hk, .. } = ev else { unreachable!() };
    // "Bekle" ulaştı ve A'nın gönderimi bitti (cevabı işlendi): deneme yalnızca oturum değişimiyle bitebilir.
    b.join_notice("waiting", |e| *e == Event::Waiting { key: gk }).await;
    send_queue_idle(&a).await;
    let rejected = a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst);
    // Bağlantı durdurulmadan yeniden kurulur (`stop_client` ve onun `end_all`'ı çalışmaz): deneme
    // yalnızca yeni oturumun `ready`'si işlenince, oturum taramasıyla bitebilir.
    let before = a.synced_session();
    a.flows.inner.handle().unwrap().reconnect();
    a.synced_after(before).await;
    a.join_notice("ended by new session", |e| *e == Event::Ended { key: hk, role: join::Role::Host, why: join::End::Unreachable }).await;
    assert_eq!(a.flows.join_decide(hk, true), Err(FlowError::Join(JoinFail::NoAttempt)));
    assert_eq!(a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst), rejected, "nothing was in flight");
    // Engel: A'nın yeni oturumdaki bildirimi (2 kişi) B'ye, kopmayla ilgili olaylardan sonra ulaşır.
    a.flows.room_report(report(2, Some(1), 2, Mode::Ask)).unwrap();
    b.until("A back with the new count", |v| has(v, &aid, |f| f.presence.online && f.presence.room.as_ref().is_some_and(|r| r.count == 2))).await;
    let gk2 = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask in the new session", |e| matches!(e, Event::Ask { .. })).await;
    let Event::Ask { key: hk2, .. } = ev else { unreachable!() };
    assert_eq!(b.first_join_event(gk2).await, Event::Waiting { key: gk2 });
    a.flows.join_decide(hk2, false).unwrap();
}

/// Kuyrukta bekleyen teklifin denemesi biterse teklif gönderilmez (IP adresleri sızmaz); iptal gider.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_offer_of_an_ended_attempt_is_not_sent() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, .. } = ev else { unreachable!() };
    let dropped = a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst);
    a.flows.inner.hooks.pause_join_send.store(true, Ordering::SeqCst);
    a.flows.join_offer(hk, SDP_OFFER.into()).unwrap();
    a.flows.join_cancel(hk);
    a.flows.inner.hooks.pause_join_send.store(false, Ordering::SeqCst);
    // Kuyruk sıralı: teklif gönderilseydi B'nin bu denemedeki ilk olayı teklif olurdu.
    assert_eq!(b.first_join_event(gk).await, Event::Ended { key: gk, role: join::Role::Guest, why: join::End::Cancelled });
    assert!(a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst) > dropped);
}

/// Eski oturumda kuyruğa giren mesajlar yeni oturumda gönderilmez.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_messages_of_an_old_session_are_not_sent() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, .. } = ev else { unreachable!() };
    a.flows.inner.hooks.pause_join_send.store(true, Ordering::SeqCst);
    a.flows.join_offer(hk, SDP_OFFER.into()).unwrap();
    a.reconnect().await;
    a.join_notice("ended by new session", |e| *e == Event::Ended { key: hk, role: join::Role::Host, why: join::End::Unreachable }).await;
    let dropped = a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst);
    a.flows.inner.hooks.pause_join_send.store(false, Ordering::SeqCst);
    eventually("old offer dropped", || a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst) > dropped).await;
    assert!(!joins_in(&b.drain()).iter().any(|e| matches!(e, Event::Offer { .. })), "old offer was sent");
    assert!(a.flows.inner.joins().attempts().is_empty());
    let _ = gk;
}

/// Gönderim sırası doluysa bağlı mesajın denemesi hemen biter; başka deneme etkilenmez.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn full_send_queue_ends_only_that_attempt() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let (c, _) = member(&s, &a, "Cem").await;
    let (aid, bid, cid) = (a.id(), b.id(), c.id());
    a.flows.room_report(report(1, Some(1), 1, Mode::Ask)).unwrap();
    b.room_of(&aid).await;
    c.room_of(&aid).await;
    a.drain();
    a.flows.inner.hooks.join_queue_limit.store(1, Ordering::SeqCst);
    a.flows.inner.hooks.pause_join_send.store(true, Ordering::SeqCst);
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask from B", |e| matches!(e, Event::Ask { friend, .. } if *friend == bid)).await;
    let Event::Ask { key: kb, .. } = ev else { unreachable!() };
    // B'nin "bekle"si sırada ya da durdurulmuş göndericide: sayaç onu tutar.
    assert_eq!(a.flows.inner.hooks.join_inflight.load(Ordering::SeqCst), 1);
    c.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("ask from C", |e| matches!(e, Event::Ask { friend, .. } if *friend == cid)).await;
    let Event::Ask { key: kc, .. } = ev else { unreachable!() };
    // C'nin "bekle" mesajı sıraya giremedi: aynı geçişte, sorudan hemen sonra biter.
    let (ev, _) = a.join_notice("C ended", |e| matches!(e, Event::Ended { .. })).await;
    assert_eq!(ev, Event::Ended { key: kc, role: join::Role::Host, why: join::End::Unreachable });
    assert_eq!(a.flows.inner.joins().attempts().iter().map(|x| x.0).collect::<Vec<_>>(), vec![kb]);
    a.flows.inner.hooks.join_queue_limit.store(0, Ordering::SeqCst);
    a.flows.inner.hooks.pause_join_send.store(false, Ordering::SeqCst);
    b.join_notice("B waiting", |e| *e == Event::Waiting { key: gk }).await;
}

/// Asıl son kapı: mesaj ilk denetimden geçip imzalandıktan sonra deneme biterse, bağlantı katmanı
/// çerçeveyi yazmaz. Kanıt: kapı reddi sayılır ve katılanın bu denemedeki ilk olayı iptaldir.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn send_gate_stops_a_signed_offer_of_an_ended_attempt() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let aid = a.id();
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, .. } = ev else { unreachable!() };
    let (rejected, dropped) = (a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst), a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst));
    let inner = a.flows.inner.clone();
    *a.flows.inner.hooks.before_request.lock().unwrap() = Some(Box::new(move || {
        inner.with_joins(|j, _, now, o| j.cancel(hk, now, o));
    }));
    a.flows.join_offer(hk, SDP_OFFER.into()).unwrap();
    assert_eq!(b.first_join_event(gk).await, Event::Ended { key: gk, role: join::Role::Guest, why: join::End::Cancelled });
    assert_eq!(a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst), rejected + 1, "the last gate refused the offer");
    assert_eq!(a.flows.inner.hooks.join_dropped.load(Ordering::SeqCst), dropped, "the first check had passed");
}

/// İmzadan sonra arkadaşın onayı kaldırılırsa (gerçek depo yazımı) son kapı teklifi durdurur: her
/// depo yazımı, kilit bırakılmadan süren denemeleri yeniden denetler.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn friend_revocation_after_signing_stops_offer_at_gate() {
    let s = server().await;
    let (mut a, _) = admin(&s, "Ali").await;
    let (mut b, _) = member(&s, &a, "Veli").await;
    let (aid, bid) = (a.id(), b.id());
    a.flows.room_report(report(1, Some(1), 1, Mode::Open)).unwrap();
    b.room_of(&aid).await;
    let gk = b.flows.join_request(aid).unwrap();
    let (ev, _) = a.join_notice("make offer", |e| matches!(e, Event::MakeOffer { .. })).await;
    let Event::MakeOffer { key: hk, .. } = ev else { unreachable!() };
    let rejected = a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst);
    let inner = a.flows.inner.clone();
    *a.flows.inner.hooks.before_request.lock().unwrap() = Some(Box::new(move || {
        inner
            .update(|f| {
                f.friend_mut(&bid).unwrap().confirmed = false;
                Ok(())
            })
            .unwrap();
    }));
    a.flows.join_offer(hk, SDP_OFFER.into()).unwrap();
    a.join_notice("ended: friend changed", |e| *e == Event::Ended { key: hk, role: join::Role::Host, why: join::End::FriendChanged }).await;
    eventually("gate refused", || a.flows.inner.hooks.gate_rejected.load(Ordering::SeqCst) > rejected).await;
    send_queue_idle(&a).await;
    assert!(!joins_in(&b.drain()).iter().any(|e| matches!(e, Event::Offer { key, .. } if *key == gk)), "offer reached the guest");
}
