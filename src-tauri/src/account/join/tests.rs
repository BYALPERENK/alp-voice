//! Durum makinesi testleri. Kötü sunucunun yapabilecekleri burada doğrudan gövde olarak denenir:
//! imzayı bozamaz (flows denetler), ama gördüğü imzalı gövdeleri yeniden gönderebilir, başka bir
//! denemeye ya da odaya taşıyabilir, sırasını değiştirebilir, düşürebilir. Zaman dışarıdan verilir.

use super::*;

const HOST: Id = [1; 32];
const GUEST: Id = [2; 32];
const OTHER: Id = [3; 32];
const SDP_OFFER: &str = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\na=offer\r\n";
const SDP_ANSWER: &str = "v=0\r\no=- 2 1 IN IP4 0.0.0.0\r\na=answer\r\n";

fn report(rev: u64, instance: Option<u64>, people: u8, held: u8, mode: Mode) -> Report {
    Report { rev, instance, people, held, mode }
}

/// Çıktı listesi alan bir çağrının sonucu ve çıktıları.
fn run<T>(f: impl FnOnce(&mut Vec<Out>) -> T) -> (T, Vec<Out>) {
    let mut out = vec![];
    let r = f(&mut out);
    (r, out)
}

/// Testlerin sunucu oturumu.
const S: u64 = 7;

/// Nesil numarasından ayırt edilebilir sertifika özeti.
fn pin(g: u8) -> Pin {
    [g; 32]
}

fn on(j: &mut Joins, from: Id, g: u8, body: &[u8], now: Instant) -> Vec<Out> {
    run(|o| j.on_message(from, pin(g), S, body, now, o)).1
}

fn rep(j: &mut Joins, r: Report, now: Instant) -> Vec<Out> {
    let (res, out) = run(|o| j.report(r, now, o));
    res.unwrap();
    out
}

fn hosting(mode: Mode, now: Instant) -> (Joins, RoomId) {
    let mut j = Joins::new();
    rep(&mut j, report(1, Some(1), 1, 0, mode), now);
    let room = j.hosting.as_ref().unwrap().room;
    (j, room)
}

fn body(room: RoomId, attempt: AttemptId, kind: Kind) -> Vec<u8> {
    join::encode(&JoinMsg { room, attempt, kind }).unwrap()
}

fn sends(out: &[Out]) -> Vec<(Id, JoinMsg)> {
    out.iter()
        .filter_map(|o| match o {
            Out::Send { to, body, .. } => Some((*to, join::parse(body).unwrap())),
            _ => None,
        })
        .collect()
}

fn events(out: &[Out]) -> Vec<Event> {
    out.iter()
        .filter_map(|o| match o {
            Out::Event(e) => Some(e.clone()),
            _ => None,
        })
        .collect()
}

/// Türüne göre gönderilen gövde (çıktıdaki sırasına bakılmaz).
fn sent(out: &[Out], want: fn(&Kind) -> bool) -> Vec<u8> {
    out.iter()
        .find_map(|o| match o {
            Out::Send { body, .. } if want(&join::parse(body).unwrap().kind) => Some(body.clone()),
            _ => None,
        })
        .expect("a message of that kind")
}

const REQ: fn(&Kind) -> bool = |k| matches!(k, Kind::Request);
const WAIT: fn(&Kind) -> bool = |k| matches!(k, Kind::Wait);
const NO: fn(&Kind) -> bool = |k| matches!(k, Kind::No(_));
const OFFER: fn(&Kind) -> bool = |k| matches!(k, Kind::Offer { .. });
const ANSWER: fn(&Kind) -> bool = |k| matches!(k, Kind::Answer { .. });
const CANCEL: fn(&Kind) -> bool = |k| matches!(k, Kind::Cancel);

fn kinds(out: &[Out]) -> Vec<Kind> {
    sends(out).into_iter().map(|(_, m)| m.kind).collect()
}

fn ask_key(out: &[Out]) -> Key {
    events(out)
        .iter()
        .find_map(|e| match e {
            Event::Ask { key, .. } => Some(*key),
            _ => None,
        })
        .expect("ask event")
}

fn make_offer_key(out: &[Out]) -> Key {
    events(out)
        .iter()
        .find_map(|e| match e {
            Event::MakeOffer { key, .. } => Some(*key),
            _ => None,
        })
        .expect("make-offer event")
}

/// İki taraf: sahibin ve katılanın durum makineleri; mesajlar elle taşınır (sunucu yerine).
struct Pair {
    host: Joins,
    guest: Joins,
    room: RoomId,
    now: Instant,
}

impl Pair {
    fn new(mode: Mode) -> Pair {
        let now = Instant::now();
        let (host, room) = hosting(mode, now);
        Pair { host, guest: Joins::new(), room, now }
    }

    /// Katılan isteği gönderir; sahip işler: (katılan anahtarı, istek gövdesi, sahibin çıktısı).
    fn request(&mut self) -> (Key, Vec<u8>, Vec<Out>) {
        let (gk, out) = run(|o| self.guest.request(HOST, pin(1), S, self.room, self.now, o));
        let req = sent(&out, REQ);
        let hout = on(&mut self.host, GUEST, 1, &req, self.now);
        (gk.unwrap(), req, hout)
    }

    fn offer(&mut self, hk: Key) -> Vec<u8> {
        let (r, out) = run(|o| self.host.offer(hk, SDP_OFFER.into(), self.now, o));
        r.unwrap();
        sent(&out, OFFER)
    }

    /// Açık kipte istekten teklife: (katılan anahtarı, sahip anahtarı, teklif gövdesi).
    fn to_offer(&mut self) -> (Key, Key, Vec<u8>) {
        let (gk, _, hout) = self.request();
        let hk = make_offer_key(&hout);
        let offer = self.offer(hk);
        let gout = on(&mut self.guest, HOST, 1, &offer, self.now);
        assert_eq!(events(&gout), vec![Event::Offer { key: gk, sdp: SDP_OFFER.into() }]);
        (gk, hk, offer)
    }

    /// Teklif ve cevap değişti; sahip bağlanma aşamasında: (katılan anahtarı, sahip anahtarı).
    fn to_connecting(&mut self) -> (Key, Key) {
        let (gk, hk, _) = self.to_offer();
        let (r, out) = run(|o| self.guest.answer(gk, SDP_ANSWER.into(), self.now, o));
        r.unwrap();
        let hout = on(&mut self.host, GUEST, 1, &sent(&out, ANSWER), self.now);
        assert_eq!(events(&hout), vec![Event::Answer { key: hk, sdp: SDP_ANSWER.into() }]);
        (gk, hk)
    }
}

#[test]
fn open_room_full_flow() {
    let mut p = Pair::new(Mode::Open);
    let (gk, hk) = p.to_connecting();
    // Odaya alındı: yer sayımı aynı işlemde güncellenir; mesaj gitmez.
    let (r, out) = run(|o| p.host.admitted(hk, report(2, Some(1), 2, 0, Mode::Open), p.now, o));
    r.unwrap();
    assert!(out.is_empty());
    assert!(!p.host.is_live(hk));
    assert_eq!(p.host.announcement().map(|a| a.1), Some(2));
    let (r, out) = run(|o| p.guest.joined(gk, p.now, o));
    r.unwrap();
    assert!(out.is_empty());
    assert!(!p.guest.is_live(gk));
}

#[test]
fn success_only_from_the_connecting_state() {
    let mut p = Pair::new(Mode::Open);
    let (gk, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let r1 = report(2, Some(1), 2, 0, Mode::Open);
    assert_eq!(run(|o| p.host.admitted(hk, r1, p.now, o)).0, Err(JoinError::WrongState), "still preparing");
    assert_eq!(run(|o| p.guest.joined(gk, p.now, o)).0, Err(JoinError::WrongState), "no answer sent");
    assert_eq!(run(|o| p.host.admitted(999, r1, p.now, o)).0, Err(JoinError::NoAttempt));
    assert_eq!(run(|o| p.guest.joined(999, p.now, o)).0, Err(JoinError::NoAttempt));
    // Başka sahiplik döneminin sayıları kabul edilmez; deneme ve sayılar değişmez.
    let mut p = Pair::new(Mode::Open);
    let (_, hk) = p.to_connecting();
    assert_eq!(run(|o| p.host.admitted(hk, report(2, Some(9), 2, 0, Mode::Open), p.now, o)).0, Err(JoinError::WrongState));
    assert!(p.host.is_live(hk));
    assert_eq!(p.host.announcement().map(|a| a.1), Some(1));
}

#[test]
fn ask_mode_waits_for_the_host() {
    let mut p = Pair::new(Mode::Ask);
    let (gk, _, hout) = p.request();
    let hk = ask_key(&hout);
    assert!(matches!(events(&hout).as_slice(), [Event::Ask { friend: GUEST, .. }]));
    let gout = on(&mut p.guest, HOST, 1, &sent(&hout, WAIT), p.now);
    assert_eq!(events(&gout), vec![Event::Waiting { key: gk }]);
    // Teklif karar verilmeden hazırlanamaz.
    assert_eq!(run(|o| p.host.offer(hk, SDP_OFFER.into(), p.now, o)).0, Err(JoinError::WrongState));
    // Karar 61 sn sonra (katılanın ilk 60 sn'lik süresi "bekle" ile uzadı; sahibin sorusu 2 dk).
    p.now += Duration::from_secs(61);
    assert!(run(|o| p.guest.expire(p.now, o)).1.is_empty());
    let (r, out) = run(|o| p.host.decide(hk, true, p.now, o));
    r.unwrap();
    assert_eq!(make_offer_key(&out), hk);
    assert_eq!(run(|o| p.host.decide(hk, false, p.now, o)).0, Err(JoinError::WrongState));
    let offer = p.offer(hk);
    let gout = on(&mut p.guest, HOST, 1, &offer, p.now);
    assert!(matches!(events(&gout).as_slice(), [Event::Offer { .. }]));
}

#[test]
fn expired_attempts_cannot_be_advanced_even_without_a_tick() {
    // Sahibin sorusu süresi dolduktan sonra kabul edilemez; zaman aşımı çıktısı kaybolmaz.
    let mut p = Pair::new(Mode::Ask);
    let (_, _, hout) = p.request();
    let hk = ask_key(&hout);
    let late = p.now + HOST_ASK;
    let (r, out) = run(|o| p.host.decide(hk, true, late, o));
    assert_eq!(r, Err(JoinError::NoAttempt));
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Timeout }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);

    // Hazırlık süresi geçmiş teklif gönderilmez.
    let mut p = Pair::new(Mode::Open);
    let (_, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let (r, out) = run(|o| p.host.offer(hk, SDP_OFFER.into(), p.now + HOST_PREPARE, o));
    assert_eq!(r, Err(JoinError::NoAttempt));
    assert!(!kinds(&out).iter().any(|k| matches!(k, Kind::Offer { .. })));

    // Katılan: süresi geçmiş istekten sonra gelen bekle ya da teklif uygulanmaz.
    let mut p = Pair::new(Mode::Open);
    let (gk, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let offer = p.offer(hk);
    let out = on(&mut p.guest, HOST, 1, &offer, p.now + GUEST_REQUEST);
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Timeout }]);

    // Sahip: teklifin süresi geçtikten sonra gelen cevap uygulanmaz.
    let mut p = Pair::new(Mode::Open);
    let (gk, hk, _) = p.to_offer();
    let (_, out) = run(|o| p.guest.answer(gk, SDP_ANSWER.into(), p.now, o));
    let out = on(&mut p.host, GUEST, 1, &sent(&out, ANSWER), p.now + HOST_OFFER);
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Timeout }]);

    // Bağlanma süresi geçtikten sonra başarı kabul edilmez.
    let mut p = Pair::new(Mode::Open);
    let (gk, hk) = p.to_connecting();
    let (r, _) = run(|o| p.host.admitted(hk, report(2, Some(1), 2, 0, Mode::Open), p.now + HOST_CONNECT, o));
    assert_eq!(r, Err(JoinError::NoAttempt));
    assert_eq!(run(|o| p.guest.joined(gk, p.now + GUEST_CONNECTING, o)).0, Err(JoinError::NoAttempt));
}

#[test]
fn late_or_second_wait_does_not_extend_the_wait() {
    let mut p = Pair::new(Mode::Ask);
    let (gk, _, hout) = p.request();
    let wait = sent(&hout, WAIT);
    on(&mut p.guest, HOST, 1, &wait, p.now);
    // Aynı "bekle" 2 dk sonra yeniden gelse de süre uzamaz.
    let later = p.now + Duration::from_secs(140);
    assert!(on(&mut p.guest, HOST, 1, &wait, later).is_empty());
    let out = run(|o| p.guest.expire(p.now + GUEST_WAITING, o)).1;
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Timeout }]);
}

#[test]
fn host_refuses() {
    let mut p = Pair::new(Mode::Ask);
    let (gk, _, hout) = p.request();
    let hk = ask_key(&hout);
    let (r, out) = run(|o| p.host.decide(hk, false, p.now, o));
    r.unwrap();
    let gout = on(&mut p.guest, HOST, 1, &sent(&out, NO), p.now);
    assert_eq!(events(&gout), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Refused(Refusal::Refused) }]);
    assert!(!p.host.is_live(hk));
    assert!(!p.guest.is_live(gk));
}

#[test]
fn closed_mode_is_not_announced_and_refuses() {
    let mut p = Pair::new(Mode::Closed);
    assert_eq!(p.host.announcement(), None);
    let (gk, _, hout) = p.request();
    assert!(events(&hout).is_empty());
    let gout = on(&mut p.guest, HOST, 1, &sent(&hout, NO), p.now);
    assert_eq!(events(&gout), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Refused(Refusal::Closed) }]);
}

#[test]
fn switching_to_closed_ends_running_attempts_but_open_ask_switch_does_not() {
    let mut p = Pair::new(Mode::Ask);
    let (_, _, hout) = p.request();
    let hk = ask_key(&hout);
    // Sor → açık: soruda bekleyen kendiliğinden kabul edilmez.
    assert!(rep(&mut p.host, report(2, Some(1), 1, 0, Mode::Open), p.now).is_empty());
    assert!(p.host.is_live(hk));
    assert_eq!(run(|o| p.host.offer(hk, SDP_OFFER.into(), p.now, o)).0, Err(JoinError::WrongState));
    // Kapalı: deneme biter, katılana iptal gider; oda kimliği aynı kalır.
    let room = p.room;
    let out = rep(&mut p.host, report(3, Some(1), 1, 0, Mode::Closed), p.now);
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Closed }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
    rep(&mut p.host, report(4, Some(1), 1, 0, Mode::Open), p.now);
    assert_eq!(p.host.announcement().map(|a| a.0), Some(room));
}

#[test]
fn capacity_counts_people_code_invites_and_pending_joins() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    // 5 kişi + 2 kodla bekleyen davet: yalnızca bir yer var.
    rep(&mut h, report(2, Some(1), 5, 2, Mode::Open), now);
    let req = |a: u8| body(room, [a; 16], Kind::Request);
    let out = on(&mut h, GUEST, 1, &req(1), now);
    let first = make_offer_key(&out);
    let out = on(&mut h, OTHER, 1, &req(2), now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::Full)]);
    // Eski sıra numaralı bildirim uygulanmaz (yer açılmış gibi görünmez).
    rep(&mut h, report(1, Some(1), 1, 0, Mode::Open), now);
    let out = on(&mut h, OTHER, 1, &req(3), now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::Full)]);
    // Bir kod daveti kullanıldı (6 kişi, 1 davet): yer yine dolu.
    rep(&mut h, report(3, Some(1), 6, 1, Mode::Open), now);
    let out = on(&mut h, OTHER, 1, &req(4), now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::Full)]);
    // Davet iptal edildi: yer açıldı.
    rep(&mut h, report(4, Some(1), 6, 0, Mode::Open), now);
    let out = on(&mut h, OTHER, 1, &req(5), now);
    let second = make_offer_key(&out);
    assert!(h.is_live(first) && h.is_live(second));
}

#[test]
fn report_over_capacity_ends_the_newest_pending_joins() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    rep(&mut h, report(2, Some(1), 5, 0, Mode::Open), now);
    let a = make_offer_key(&on(&mut h, GUEST, 1, &body(room, [1; 16], Kind::Request), now));
    let b = make_offer_key(&on(&mut h, OTHER, 1, &body(room, [2; 16], Kind::Request), now));
    // Aynı anda kodla iki davet açıldı (Rust bilmeden önce): sınır aşıldı.
    let out = rep(&mut h, report(3, Some(1), 5, 2, Mode::Open), now);
    assert_eq!(events(&out), vec![Event::Ended { key: b, role: Role::Host, why: End::Full }]);
    assert_eq!(sends(&out).iter().map(|(to, m)| (*to, m.kind.clone())).collect::<Vec<_>>(), vec![(OTHER, Kind::Cancel)]);
    assert!(h.is_live(a) && !h.is_live(b));
}

#[test]
fn replayed_request_gets_no_answer_and_does_not_use_the_rate() {
    let mut p = Pair::new(Mode::Open);
    let (_, req, hout) = p.request();
    let hk = make_offer_key(&hout);
    // Aynı istek defalarca yeniden: cevap yok, deneme bozulmaz, sınır harcanmaz.
    for _ in 0..(FRIEND_RATE * 2) {
        assert!(on(&mut p.host, GUEST, 1, &req, p.now).is_empty());
    }
    assert!(p.host.is_live(hk));
    // Sınır harcanmadı: aynı kişinin yeni isteği hâlâ işlenir.
    let (_, out) = run(|o| p.host.cancel(hk, p.now, o));
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
    assert!(on(&mut p.host, GUEST, 1, &req, p.now).is_empty(), "ended attempt is not reopened");
    let out = on(&mut p.host, GUEST, 1, &body(p.room, [77; 16], Kind::Request), p.now);
    make_offer_key(&out);
    // Başka bir arkadaştan aynı deneme kimliği ayrı sayılır (kimlik arkadaş başınadır).
    let out = on(&mut p.host, OTHER, 1, &req, p.now);
    assert!(matches!(events(&out).as_slice(), [Event::MakeOffer { friend: OTHER, .. }]));
}

#[test]
fn request_for_another_room_is_refused() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    let mut other = room;
    other[0] ^= 1;
    let out = on(&mut h, GUEST, 1, &body(other, [9; 16], Kind::Request), now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::Closed)]);
    assert!(events(&out).is_empty());
}

#[test]
fn new_room_on_every_ownership_period() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    let hk = make_offer_key(&on(&mut h, GUEST, 1, &body(room, [5; 16], Kind::Request), now));
    // Sahiplik bitti: deneme biter, katılana iptal gider.
    let out = rep(&mut h, report(2, None, 0, 0, Mode::Open), now);
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Closed }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
    assert_eq!(h.announcement(), None);
    // Yeniden sahip: yeni oda kimliği; eski odanın isteği reddedilir.
    rep(&mut h, report(3, Some(2), 1, 0, Mode::Open), now);
    let new_room = h.announcement().unwrap().0;
    assert_ne!(new_room, room);
    assert_eq!(kinds(&on(&mut h, GUEST, 1, &body(room, [6; 16], Kind::Request), now)), vec![Kind::No(Refusal::Closed)]);
    // Doğrudan başka döneme geçiş de eski denemeleri bitirir.
    let hk = make_offer_key(&on(&mut h, GUEST, 1, &body(new_room, [7; 16], Kind::Request), now));
    let out = rep(&mut h, report(4, Some(3), 1, 0, Mode::Open), now);
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Closed }]);
    assert_ne!(h.announcement().unwrap().0, new_room);
    // Aynı dönemde sayı ve kip değişikliği odayı değiştirmez.
    let r3 = h.announcement().unwrap().0;
    rep(&mut h, report(5, Some(3), 3, 1, Mode::Ask), now);
    assert_eq!(h.announcement(), Some((r3, 3, JoinMode::Ask)));
}

#[test]
fn tampered_offer_or_answer_does_not_match() {
    let mut p = Pair::new(Mode::Open);
    let (gk, hk, _) = p.to_offer();
    let (_, out) = run(|o| p.guest.answer(gk, SDP_ANSWER.into(), p.now, o));
    let real = join::parse(&sent(&out, ANSWER)).unwrap();
    let Kind::Answer { offer, .. } = real.kind else { unreachable!() };
    // Başka bir teklifin özetini taşıyan cevap (sunucu teklifi değiştirip katılanın cevabını
    // getirdi) eşleşmez.
    let mut wrong = offer;
    wrong[0] ^= 1;
    let forged = body(p.room, real.attempt, Kind::Answer { offer: wrong, sdp: SDP_ANSWER.into() });
    assert!(on(&mut p.host, GUEST, 1, &forged, p.now).is_empty());
    // Başka denemenin kimliği, başka oda, başka nesil, başka gönderen: düşer.
    let mut att = real.attempt;
    att[0] ^= 1;
    assert!(on(&mut p.host, GUEST, 1, &body(p.room, att, Kind::Answer { offer, sdp: SDP_ANSWER.into() }), p.now).is_empty());
    let mut room = p.room;
    room[0] ^= 1;
    assert!(on(&mut p.host, GUEST, 1, &body(room, real.attempt, Kind::Answer { offer, sdp: SDP_ANSWER.into() }), p.now).is_empty());
    let good = body(p.room, real.attempt, Kind::Answer { offer, sdp: SDP_ANSWER.into() });
    assert!(on(&mut p.host, GUEST, 2, &good, p.now).is_empty());
    assert!(on(&mut p.host, OTHER, 1, &good, p.now).is_empty());
    // Gerçek cevap geçer; aynı cevabın yinelenmesi ikinci kez uygulanmaz.
    assert_eq!(events(&on(&mut p.host, GUEST, 1, &good, p.now)), vec![Event::Answer { key: hk, sdp: SDP_ANSWER.into() }]);
    assert!(on(&mut p.host, GUEST, 1, &good, p.now).is_empty());
}

#[test]
fn answer_is_bound_to_the_exact_offer_bytes() {
    // Aynı anlamda ama farklı yazılmış (alan sırası, boşluk) teklif: cevap gelen baytların özetini taşır.
    let mut p = Pair::new(Mode::Open);
    let (gk, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let real = join::parse(&p.offer(hk)).unwrap();
    let respelled = format!(
        r#"{{ "att":"{}", "v":1, "room":"{}", "sdp":{}, "t":"offer" }}"#,
        alp_protocol::b64::encode(&real.attempt),
        alp_protocol::b64::encode(&p.room),
        serde_json::to_string(SDP_OFFER).unwrap()
    );
    assert!(join::parse(respelled.as_bytes()).is_ok());
    on(&mut p.guest, HOST, 1, respelled.as_bytes(), p.now);
    let (_, out) = run(|o| p.guest.answer(gk, SDP_ANSWER.into(), p.now, o));
    let Kind::Answer { offer, .. } = join::parse(&sent(&out, ANSWER)).unwrap().kind else { unreachable!() };
    assert_eq!(offer, join::offer_hash(respelled.as_bytes()));
}

#[test]
fn guest_ignores_messages_of_other_attempts_and_wrong_order() {
    let mut p = Pair::new(Mode::Open);
    let (gk, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let offer_body = p.offer(hk);
    let offer = join::parse(&offer_body).unwrap();
    // Başka deneme / oda / sahip / nesil.
    let mut att = offer.attempt;
    att[1] ^= 1;
    assert!(on(&mut p.guest, HOST, 1, &body(p.room, att, offer.kind.clone()), p.now).is_empty());
    let mut room = p.room;
    room[1] ^= 1;
    assert!(on(&mut p.guest, HOST, 1, &body(room, offer.attempt, offer.kind.clone()), p.now).is_empty());
    assert!(on(&mut p.guest, OTHER, 1, &offer_body, p.now).is_empty());
    assert!(on(&mut p.guest, HOST, 2, &offer_body, p.now).is_empty());
    // Bu denemenin kimliğiyle ters yönlü istek: sessizce düşer.
    assert!(on(&mut p.guest, HOST, 1, &body(p.room, offer.attempt, Kind::Request), p.now).is_empty());
    // Teklif geldi; sonra gelen "bekle", "ret" ya da ikinci teklif denemeyi değiştirmez.
    assert!(matches!(events(&on(&mut p.guest, HOST, 1, &offer_body, p.now)).as_slice(), [Event::Offer { .. }]));
    assert!(on(&mut p.guest, HOST, 1, &body(p.room, offer.attempt, Kind::Wait), p.now).is_empty());
    assert!(on(&mut p.guest, HOST, 1, &body(p.room, offer.attempt, Kind::No(Refusal::Full)), p.now).is_empty());
    let other_offer = body(p.room, offer.attempt, Kind::Offer { sdp: SDP_ANSWER.into() });
    assert!(on(&mut p.guest, HOST, 1, &other_offer, p.now).is_empty());
    // Cevap ilk (doğrulanmış) teklife bağlanır.
    let (_, aout) = run(|o| p.guest.answer(gk, SDP_ANSWER.into(), p.now, o));
    let Kind::Answer { offer: h, .. } = join::parse(&sent(&aout, ANSWER)).unwrap().kind else { unreachable!() };
    assert_eq!(h, join::offer_hash(&offer_body));
}

#[test]
fn late_answer_after_cancel_is_dropped() {
    let mut p = Pair::new(Mode::Open);
    let (gk, hk, _) = p.to_offer();
    let (_, out) = run(|o| p.guest.answer(gk, SDP_ANSWER.into(), p.now, o));
    let ans = sent(&out, ANSWER);
    // Sahip iptal etti (ör. kullanıcı odayı kapattı); cevap geç geldi.
    let (_, cout) = run(|o| p.host.cancel(hk, p.now, o));
    let cancel = sent(&cout, CANCEL);
    assert!(on(&mut p.host, GUEST, 1, &ans, p.now).is_empty());
    assert_eq!(events(&on(&mut p.guest, HOST, 1, &cancel, p.now)), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Cancelled }]);
    // Biten denemeye yeniden oynatılan iptal bir şey yapmaz.
    assert!(on(&mut p.guest, HOST, 1, &cancel, p.now).is_empty());
}

#[test]
fn replayed_cancel_or_refusal_of_old_attempt_does_not_end_new_one() {
    let mut p = Pair::new(Mode::Ask);
    let (_, _, hout) = p.request();
    let hk = ask_key(&hout);
    let refusal = sent(&run(|o| p.host.decide(hk, false, p.now, o)).1, NO);
    // Katılan reddi henüz almadan vazgeçip yeniden istedi; eski iptali de sahibe gitti.
    let (gk2, req_out) = run(|o| p.guest.request(HOST, pin(1), S, p.room, p.now, o));
    let gk2 = gk2.unwrap();
    let old_cancel = sent(&req_out, CANCEL);
    let hout2 = on(&mut p.host, GUEST, 1, &sent(&req_out, REQ), p.now);
    let hk2 = ask_key(&hout2);
    // Eski ret ve eski iptal yeni denemeye dokunmaz (iki yönde de).
    assert!(on(&mut p.guest, HOST, 1, &refusal, p.now).is_empty(), "old refusal");
    assert!(on(&mut p.host, GUEST, 1, &old_cancel, p.now).is_empty(), "old cancel");
    assert!(p.guest.is_live(gk2) && p.host.is_live(hk2));
}

#[test]
fn guest_cancel_ends_the_host_attempt() {
    let mut p = Pair::new(Mode::Ask);
    let (gk, _, hout) = p.request();
    let hk = ask_key(&hout);
    let cancel = sent(&run(|o| p.guest.cancel(gk, p.now, o)).1, CANCEL);
    // Başkasının adına iptal: düşer.
    assert!(on(&mut p.host, OTHER, 1, &cancel, p.now).is_empty());
    assert_eq!(events(&on(&mut p.host, GUEST, 1, &cancel, p.now)), vec![Event::Ended { key: hk, role: Role::Host, why: End::Cancelled }]);
    assert_eq!(run(|o| p.host.decide(hk, true, p.now, o)).0, Err(JoinError::NoAttempt));
}

#[test]
fn new_request_replaces_the_old_attempt_only_when_acceptable() {
    let mut p = Pair::new(Mode::Ask);
    let (_, _, hout) = p.request();
    let hk1 = ask_key(&hout);
    // Katılanın iptali kayboldu, yeniden istedi: eskisinin yerini alır (tek deneme).
    let (_, out) = run(|o| p.guest.request(HOST, pin(1), S, p.room, p.now, o));
    assert!(matches!(events(&out).as_slice(), [Event::Ended { why: End::Replaced, .. }]));
    let hout = on(&mut p.host, GUEST, 1, &sent(&out, REQ), p.now);
    let ev = events(&hout);
    assert_eq!(ev[0], Event::Ended { key: hk1, role: Role::Host, why: End::Replaced });
    assert!(matches!(ev[1], Event::Ask { friend: GUEST, .. }));
    assert_eq!(p.host.hosting.as_ref().unwrap().attempts.len(), 1, "one attempt per friend");
    let hk2 = ask_key(&hout);
    // Kip kapalıyken gelen yeni istek reddedilir ve eskisine dokunmaz... kapalıya geçiş zaten
    // bitirir; bu yüzden dolu oda örneği: 7 kişi + bu deneme = 8. Yeni istek yine sığar (eskisinin
    // yerini alır); ama başka bir kişi sığmaz ve onun reddi bu denemeyi bitirmez.
    rep(&mut p.host, report(2, Some(1), 7, 0, Mode::Ask), p.now);
    let out = on(&mut p.host, OTHER, 1, &body(p.room, [42; 16], Kind::Request), p.now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::Full)]);
    assert!(p.host.is_live(hk2));
    let out = on(&mut p.host, GUEST, 1, &body(p.room, [43; 16], Kind::Request), p.now);
    assert!(matches!(events(&out).as_slice(), [Event::Ended { why: End::Replaced, .. }, Event::Ask { .. }]));
}

#[test]
fn rate_limit_per_friend() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Ask, now);
    for i in 0..FRIEND_RATE as u8 {
        let out = on(&mut h, GUEST, 1, &body(room, [i; 16], Kind::Request), now);
        assert!(matches!(events(&out).last(), Some(Event::Ask { .. })), "{i}");
    }
    let live = ask_key(&on(&mut h, OTHER, 1, &body(room, [200; 16], Kind::Request), now));
    let out = on(&mut h, GUEST, 1, &body(room, [100; 16], Kind::Request), now);
    assert_eq!(kinds(&out), vec![Kind::No(Refusal::TooFrequent)]);
    assert!(events(&out).is_empty(), "the running attempt is kept");
    // "Çok sık" cevabı verilen kimliğin yinelemesi de cevapsız kalır; sonrakiler sessizce düşer.
    assert!(on(&mut h, GUEST, 1, &body(room, [100; 16], Kind::Request), now).is_empty());
    assert!(on(&mut h, GUEST, 1, &body(room, [101; 16], Kind::Request), now).is_empty());
    // Başka arkadaş etkilenmez; bir dakika sonra yeniden.
    assert!(h.is_live(live));
    let later = now + RATE_WINDOW;
    let out = on(&mut h, GUEST, 1, &body(room, [102; 16], Kind::Request), later);
    assert!(matches!(events(&out).last(), Some(Event::Ask { .. })));
}

#[test]
fn global_rate_limit() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Closed, now);
    let mut answered = 0;
    for i in 0..(GLOBAL_RATE + 10) {
        let mut from = [0u8; 32];
        from[..8].copy_from_slice(&(i as u64).to_le_bytes());
        if !on(&mut h, from, 1, &body(room, [1; 16], Kind::Request), now).is_empty() {
            answered += 1;
        }
    }
    assert_eq!(answered, GLOBAL_RATE);
}

#[test]
fn attempt_ids_per_friend_are_bounded() {
    let mut now = Instant::now();
    let (mut h, room) = hosting(Mode::Closed, now);
    for i in 0..SEEN_MAX as u32 {
        if i % 5 == 0 {
            now += RATE_WINDOW;
        }
        let mut att = [0u8; 16];
        att[..4].copy_from_slice(&i.to_le_bytes());
        on(&mut h, GUEST, 1, &body(room, att, Kind::Request), now);
    }
    assert_eq!(h.hosting.as_ref().unwrap().seen[&GUEST].len(), SEEN_MAX);
    now += RATE_WINDOW;
    // Sınır doldu: yeni kimlik sessizce düşer, kaydedilmez, hiçbir sınırdan düşmez.
    assert!(on(&mut h, GUEST, 1, &body(room, [0xff; 16], Kind::Request), now).is_empty());
    assert_eq!(h.hosting.as_ref().unwrap().seen[&GUEST].len(), SEEN_MAX);
    assert!(!h.global.contains(&now));
}

#[test]
fn timeouts_end_attempts_and_tell_the_other_side() {
    // Katılan: istek 60 sn.
    let now = Instant::now();
    let mut g = Joins::new();
    let gk = run(|o| g.request(HOST, pin(1), S, [7; 16], now, o)).0.unwrap();
    assert!(run(|o| g.expire(now + GUEST_REQUEST - Duration::from_millis(1), o)).1.is_empty());
    let out = run(|o| g.expire(now + GUEST_REQUEST, o)).1;
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Timeout }]);
    assert_eq!(sends(&out).iter().map(|(to, m)| (*to, m.kind.clone())).collect::<Vec<_>>(), vec![(HOST, Kind::Cancel)]);
    // Sahip: soru 2 dk, hazırlık 30 sn, teklif 60 sn, bağlanma 60 sn.
    for (mode, limit) in [(Mode::Ask, HOST_ASK), (Mode::Open, HOST_PREPARE)] {
        let (mut h, room) = hosting(mode, now);
        assert!(!events(&on(&mut h, GUEST, 1, &body(room, [1; 16], Kind::Request), now)).is_empty());
        assert!(run(|o| h.expire(now + limit - Duration::from_millis(1), o)).1.is_empty());
        let out = run(|o| h.expire(now + limit, o)).1;
        assert!(matches!(events(&out).as_slice(), [Event::Ended { why: End::Timeout, role: Role::Host, .. }]));
        assert_eq!(kinds(&out), vec![Kind::Cancel]);
    }
    let mut p = Pair::new(Mode::Open);
    let (_, hk, _) = p.to_offer();
    assert!(run(|o| p.host.expire(p.now + HOST_OFFER - Duration::from_millis(1), o)).1.is_empty());
    assert_eq!(events(&run(|o| p.host.expire(p.now + HOST_OFFER, o)).1), vec![Event::Ended { key: hk, role: Role::Host, why: End::Timeout }]);
    let mut p = Pair::new(Mode::Open);
    let (gk, hk) = p.to_connecting();
    assert_eq!(events(&run(|o| p.host.expire(p.now + HOST_CONNECT, o)).1), vec![Event::Ended { key: hk, role: Role::Host, why: End::Timeout }]);
    assert_eq!(events(&run(|o| p.guest.expire(p.now + GUEST_CONNECTING, o)).1), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Timeout }]);
}

#[test]
fn friend_change_ends_attempts_without_messages() {
    let mut p = Pair::new(Mode::Open);
    let (gk, hk, _) = p.to_offer();
    assert_eq!(p.host.attempts(), vec![(hk, GUEST, pin(1), S)]);
    assert_eq!(p.guest.attempts(), vec![(gk, HOST, pin(1), S)]);
    let out = run(|o| p.host.end_friend(&GUEST, End::FriendChanged, o)).1;
    assert_eq!(out, vec![Out::Event(Event::Ended { key: hk, role: Role::Host, why: End::FriendChanged })]);
    let out = run(|o| p.guest.end_friend(&HOST, End::FriendChanged, o)).1;
    assert_eq!(out, vec![Out::Event(Event::Ended { key: gk, role: Role::Guest, why: End::FriendChanged })]);
    assert!(run(|o| p.host.end_friend(&GUEST, End::FriendChanged, o)).1.is_empty());
}

#[test]
fn send_failure_ends_only_the_matching_attempt() {
    let mut p = Pair::new(Mode::Open);
    let (gk, _, _) = p.request();
    assert!(run(|o| p.guest.on_send_failed(gk + 100, p.now, o)).1.is_empty());
    assert_eq!(run(|o| p.guest.on_send_failed(gk, p.now, o)).1, vec![Out::Event(Event::Ended { key: gk, role: Role::Guest, why: End::Unreachable })]);
    assert!(run(|o| p.guest.on_send_failed(gk, p.now, o)).1.is_empty());
}

#[test]
fn cannot_join_while_hosting_and_hosting_ends_joining() {
    let now = Instant::now();
    let (mut h, _) = hosting(Mode::Open, now);
    assert_eq!(run(|o| h.request(OTHER, pin(1), S, [1; 16], now, o)).0, Err(JoinError::Hosting));
    let mut g = Joins::new();
    let gk = run(|o| g.request(HOST, pin(1), S, [1; 16], now, o)).0.unwrap();
    let out = rep(&mut g, report(1, Some(1), 1, 0, Mode::Open), now);
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Closed }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
}

#[test]
fn oversized_sdp_ends_the_attempt() {
    let big = format!("v=0{}", "a".repeat(join::MAX_SDP));
    let mut p = Pair::new(Mode::Open);
    let (_, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    let (r, out) = run(|o| p.host.offer(hk, big.clone(), p.now, o));
    r.unwrap();
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Failed }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
    let mut p = Pair::new(Mode::Open);
    let (gk, _, _) = p.to_offer();
    let (r, out) = run(|o| p.guest.answer(gk, big, p.now, o));
    r.unwrap();
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Failed }]);
    assert!(!p.guest.is_live(gk));
}

#[test]
fn session_end_keeps_the_room_new_identity_changes_it() {
    let mut p = Pair::new(Mode::Open);
    let (gk, hk, _) = p.to_offer();
    let room = p.host.announcement();
    assert_eq!(run(|o| p.host.end_all(o)).1, vec![Out::Event(Event::Ended { key: hk, role: Role::Host, why: End::Unreachable })]);
    assert_eq!(p.host.announcement(), room);
    assert_eq!(run(|o| p.guest.end_all(o)).1, vec![Out::Event(Event::Ended { key: gk, role: Role::Guest, why: End::Unreachable })]);
    // Hesap değişti: aynı oda yeni kimlik alır, görülen kimlikler silinir.
    let (_, req, _) = p.request();
    let (r, _) = run(|o| p.host.new_identity(o));
    r.unwrap();
    let new_room = p.host.announcement().unwrap().0;
    assert_ne!(Some(new_room), room.map(|r| r.0));
    assert!(p.host.hosting.as_ref().unwrap().seen.is_empty());
    assert!(!p.host.active());
    let _ = req;
}

#[test]
fn garbage_bodies_are_ignored() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    assert!(on(&mut h, GUEST, 1, b"{}", now).is_empty());
    assert!(on(&mut h, GUEST, 1, b"not json", now).is_empty());
    let newer = format!(r#"{{"v":2,"t":"join-req","room":"{}","att":"AgICAgICAgICAgICAgICAg"}}"#, alp_protocol::b64::encode(&room));
    assert!(on(&mut h, GUEST, 1, newer.as_bytes(), now).is_empty());
    assert!(h.attempts().is_empty());
}

#[test]
fn admitted_needs_a_newer_report() {
    let mut p = Pair::new(Mode::Open);
    let (_, hk) = p.to_connecting();
    // Sahipliği açan bildirim rev 1'di: aynı ya da eski sıra numarası başarı sayılmaz, yer ayrılı kalır.
    for rev in [0, 1] {
        let (r, out) = run(|o| p.host.admitted(hk, report(rev, Some(1), 2, 0, Mode::Open), p.now, o));
        assert_eq!(r, Err(JoinError::WrongState), "rev {rev}");
        assert!(out.is_empty());
        assert!(p.host.is_live(hk));
        assert_eq!(p.host.announcement().map(|a| a.1), Some(1));
    }
    run(|o| p.host.admitted(hk, report(2, Some(1), 2, 0, Mode::Open), p.now, o)).0.unwrap();
    assert!(!p.host.is_live(hk));
}

#[test]
fn end_key_ends_one_attempt_silently() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Ask, now);
    let a = ask_key(&on(&mut h, GUEST, 1, &body(room, [1; 16], Kind::Request), now));
    let b = ask_key(&on(&mut h, OTHER, 1, &body(room, [2; 16], Kind::Request), now));
    let out = run(|o| h.end_key(a, End::Unreachable, o)).1;
    assert_eq!(out, vec![Out::Event(Event::Ended { key: a, role: Role::Host, why: End::Unreachable })]);
    assert!(!h.is_live(a) && h.is_live(b));
    assert!(run(|o| h.end_key(a, End::Unreachable, o)).1.is_empty());
    let mut g = Joins::new();
    let gk = run(|o| g.request(HOST, pin(1), S, [1; 16], now, o)).0.unwrap();
    assert_eq!(run(|o| g.end_key(gk, End::FriendChanged, o)).1, vec![Out::Event(Event::Ended { key: gk, role: Role::Guest, why: End::FriendChanged })]);
}

#[test]
fn replays_do_not_use_the_global_rate() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Closed, now);
    let req = body(room, [1; 16], Kind::Request);
    assert!(!on(&mut h, GUEST, 1, &req, now).is_empty());
    for _ in 0..(GLOBAL_RATE * 2) {
        assert!(on(&mut h, GUEST, 1, &req, now).is_empty());
    }
    let mut answered = 1;
    for i in 0..GLOBAL_RATE {
        let mut from = [9u8; 32];
        from[..8].copy_from_slice(&(i as u64).to_le_bytes());
        if !on(&mut h, from, 1, &req, now).is_empty() {
            answered += 1;
        }
    }
    assert_eq!(answered, GLOBAL_RATE);
}

#[test]
fn rate_dropped_request_is_consumed_and_its_replays_are_free() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Ask, now);
    for i in 0..FRIEND_RATE as u8 {
        on(&mut h, GUEST, 1, &body(room, [i; 16], Kind::Request), now);
    }
    assert_eq!(kinds(&on(&mut h, GUEST, 1, &body(room, [50; 16], Kind::Request), now)), vec![Kind::No(Refusal::TooFrequent)]);
    let seventh = body(room, [51; 16], Kind::Request);
    assert!(on(&mut h, GUEST, 1, &seventh, now).is_empty(), "silently dropped");
    let used = h.global.len();
    for _ in 0..(GLOBAL_RATE * 2) {
        assert!(on(&mut h, GUEST, 1, &seventh, now).is_empty());
    }
    assert_eq!(h.global.len(), used, "replays of a dropped request use no quota");
    // Pencere geçince aynı isteğin yinelemesi kabul edilmez (kimlik görülmüş).
    assert!(on(&mut h, GUEST, 1, &seventh, now + RATE_WINDOW).is_empty());
}

#[test]
fn too_frequent_at_most_once_per_window() {
    let t0 = Instant::now();
    let (mut h, room) = hosting(Mode::Ask, t0);
    for i in 0..FRIEND_RATE as u64 {
        on(&mut h, GUEST, 1, &body(room, [i as u8; 16], Kind::Request), t0 + Duration::from_secs(i * 10));
    }
    let n = |h: &mut Joins, a: u8, at: u64| kinds(&on(h, GUEST, 1, &body(room, [a; 16], Kind::Request), t0 + Duration::from_secs(at)));
    assert_eq!(n(&mut h, 100, 41), vec![Kind::No(Refusal::TooFrequent)]);
    // 60. saniyede ilk kayıt çıktı: istek işlenir; 61. saniyede yine sınırda ama "çok sık" artık verilmez.
    // Kabul edilen istek, aynı kişinin 40. saniyedeki (hâlâ sorulan) denemesinin yerini alır.
    assert_eq!(n(&mut h, 101, 60), vec![Kind::Cancel, Kind::Wait]);
    assert!(n(&mut h, 102, 61).is_empty());
    // Pencereyi yeniden doldur; 41. saniyedeki cevaptan 60 sn'den fazla geçince yine bir kez söylenir.
    for (a, at) in [(103, 70), (104, 80), (105, 90), (106, 100)] {
        assert_eq!(n(&mut h, a, at), vec![Kind::Cancel, Kind::Wait], "{at}");
    }
    assert_eq!(n(&mut h, 107, 102), vec![Kind::No(Refusal::TooFrequent)]);
}

#[test]
fn stale_room_refusals_have_their_own_small_limit() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    let mut old = room;
    old[0] ^= 1;
    let stale = body(old, [1; 16], Kind::Request);
    let answered = (0..STALE_RATE * 3).filter(|_| !on(&mut h, GUEST, 1, &stale, now).is_empty()).count();
    assert_eq!(answered, STALE_RATE);
    assert!(h.global.is_empty(), "stale requests do not use the room's quota");
    assert!(matches!(events(&on(&mut h, GUEST, 1, &body(room, [2; 16], Kind::Request), now)).as_slice(), [Event::MakeOffer { .. }]));
}

#[test]
fn random_failure_drops_the_old_room_and_blocks_that_period() {
    let now = Instant::now();
    let (mut h, room) = hosting(Mode::Open, now);
    let hk = make_offer_key(&on(&mut h, GUEST, 1, &body(room, [1; 16], Kind::Request), now));
    h.fail_random_for_test(true);
    // Doğrudan yeni sahiplik dönemi: eski oda ve denemesi biter, hata döner.
    let (r, out) = run(|o| h.report(report(2, Some(2), 1, 0, Mode::Open), now, o));
    assert_eq!(r, Err(JoinError::Random));
    assert_eq!(events(&out), vec![Event::Ended { key: hk, role: Role::Host, why: End::Closed }]);
    assert_eq!(h.announcement(), None);
    assert_eq!(kinds(&on(&mut h, GUEST, 1, &body(room, [2; 16], Kind::Request), now)), vec![Kind::No(Refusal::Closed)]);
    // Aynı dönem rastgelelik düzelse de yeniden açılmaz; yeni dönem açılır.
    h.fail_random_for_test(false);
    rep(&mut h, report(3, Some(2), 2, 0, Mode::Open), now);
    assert_eq!(h.announcement(), None);
    rep(&mut h, report(4, Some(3), 1, 0, Mode::Open), now);
    assert!(h.announcement().is_some_and(|a| a.0 != room));
    // Hesap değişiminde üretilemezse oda bırakılır, o dönem de yeniden açılmaz.
    h.fail_random_for_test(true);
    assert_eq!(run(|o| h.new_identity(o)).0, Err(JoinError::Random));
    assert_eq!(h.announcement(), None);
    h.fail_random_for_test(false);
    rep(&mut h, report(5, Some(3), 1, 0, Mode::Open), now);
    assert_eq!(h.announcement(), None);
    // İstek de atılamaz (deneme kimliği üretilemez).
    let mut g = Joins::new();
    g.fail_random_for_test(true);
    assert_eq!(run(|o| g.request(HOST, pin(1), S, [1; 16], now, o)).0, Err(JoinError::Random));
}

#[test]
fn liveness_for_the_send_gate_includes_the_deadline() {
    let mut p = Pair::new(Mode::Open);
    let (gk, _, hout) = p.request();
    let hk = make_offer_key(&hout);
    assert!(p.host.is_live_at(hk, p.now));
    assert!(!p.host.is_live_at(hk, p.now + HOST_PREPARE));
    assert!(p.guest.is_live_at(gk, p.now));
    assert!(!p.guest.is_live_at(gk, p.now + GUEST_REQUEST));
    assert!(!p.host.is_live_at(hk + 100, p.now));
}

#[test]
fn too_frequent_survives_expiry_of_all_accepted_requests() {
    let t0 = Instant::now();
    let at = |s: u64| t0 + Duration::from_secs(s);
    let (mut h, room) = hosting(Mode::Closed, t0);
    let n = |h: &mut Joins, a: u8, s: u64| kinds(&on(h, GUEST, 1, &body(room, [a; 16], Kind::Request), at(s)));
    for i in 0..FRIEND_RATE as u8 {
        assert_eq!(n(&mut h, i, 0), vec![Kind::No(Refusal::Closed)]);
    }
    assert_eq!(n(&mut h, 50, 50), vec![Kind::No(Refusal::TooFrequent)]);
    // 60. saniyede kabul kayıtları pencereden çıkar; "çok sık" kaydı kalır (zamanlayıcı da çalışır).
    let _ = run(|o| h.expire(at(60), o));
    assert!(h.active());
    for i in 60..60 + FRIEND_RATE as u8 {
        assert_eq!(n(&mut h, i, 60), vec![Kind::No(Refusal::Closed)]);
    }
    assert!(n(&mut h, 70, 61).is_empty(), "second too-frequent within a minute");
    assert_eq!(n(&mut h, 71, 110), vec![Kind::No(Refusal::TooFrequent)]);
    let _ = run(|o| h.expire(at(500), o));
    assert!(!h.active());
}

#[test]
fn failed_room_creation_ends_guest_and_still_prevents_joining() {
    let now = Instant::now();
    let mut j = Joins::new();
    let gk = run(|o| j.request(HOST, pin(1), S, [1; 16], now, o)).0.unwrap();
    j.fail_random_for_test(true);
    let (r, out) = run(|o| j.report(report(1, Some(1), 1, 0, Mode::Open), now, o));
    assert_eq!(r, Err(JoinError::Random));
    assert_eq!(events(&out), vec![Event::Ended { key: gk, role: Role::Guest, why: End::Closed }]);
    assert_eq!(kinds(&out), vec![Kind::Cancel]);
    j.fail_random_for_test(false);
    assert_eq!(run(|o| j.request(OTHER, pin(1), S, [2; 16], now, o)).0, Err(JoinError::Hosting), "still the owner");
    // Sahiplik bitince yeniden katılınabilir; engel de kalkar.
    rep(&mut j, report(2, None, 0, 0, Mode::Open), now);
    assert!(run(|o| j.request(OTHER, pin(1), S, [2; 16], now, o)).0.is_ok());
    rep(&mut j, report(3, Some(1), 1, 0, Mode::Open), now);
    assert!(j.announcement().is_some(), "the same instance number can be used again after ownership ended");
}
