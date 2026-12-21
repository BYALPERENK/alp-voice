//! Tek tıkla katılma (UYELIK §6): oda bildirimi ve katılma denemelerinin durum makinesi.
//!
//! Ağ, disk ve saat yok: her çağrı `now` ve bir çıktı listesi alır; gönderilecek mesajları ve
//! arayüz olaylarını geçiş sırasıyla listeye ekler. flows bunu tek bir kilit altında çağırır ve
//! çıktıları aynı kilit altında sıralı kuyruğa verir; böylece `join-req` denetimi ile yer ayırma
//! tek işlemdir ve olaylar geçiş sırasıyla görülür. Gelen mesajın imzası, sabitlenmiş arkadaş
//! sertifikasıyla flows'ta doğrulanır; buraya yalnızca doğrulanmış gövde, o sertifikanın özeti
//! ([`Pin`]) ve mesajın işlendiği sunucu oturumu gelir. Her deneme açıldığı oturumu ve karşı
//! tarafın sertifika özetini saklar; flows her geçişte bunların hâlâ geçerli olduğunu denetler
//! (oturum değiştiyse ya da arkadaşın sabitlenmiş sertifikası artık bu değilse deneme biter).
//!
//! Kurallar:
//! - Her çağrı önce süresi dolan denemeleri bitirir: süresi dolmuş deneme, zamanlayıcı henüz
//!   çalışmamış olsa da ilerletilemez.
//! - Mesaj yalnızca beklenen durumdaki, aynı karşı hesaplı, aynı sertifikalı, aynı odalı ve aynı
//!   deneme kimlikli denemeye uygulanır; gerisi sessizce düşer. Biten deneme yeniden açılamaz:
//!   sahip bu odada gördüğü deneme kimliklerini hatırlar, katılan her istekte yeni kimlik üretir.
//!   Görülmüş bir deneme kimliğine hiçbir cevap üretilmez (tekrar oynatma).
//! - Saatlere dayanılmaz: istek odanın rastgele kimliğine, teklif katılanın deneme kimliğine,
//!   cevap teklifin özetine bağlıdır. Süreler yerel sayaçla ölçülür.
//! - Oda kimliği sahiplik her başladığında (arayüzün `instance` değeri değişince) ve hesap
//!   kimliği değişince yeniden üretilir; o zaman eski odanın bütün denemeleri biter. Kip kapalıya
//!   geçince süren denemeler de biter; açık ↔ sor geçişi süren denemeleri değiştirmez (soruda
//!   bekleyen deneme kendiliğinden kabul edilmez).
//! - Arayüz sayıları (`rev` sıralı, durum değiştiği anda numaralanmış tam görüntü) bildirir:
//!   odadaki kişiler ve kodla açılmış bekleyen davetler. Bekleyen katılmaları burası sayar.
//!   Başarılı odaya alma yeni sayılarla tek çağrıdır. Bildirim sınırı aşarsa en yeni bekleyen
//!   katılmalar biter (kodla davetle aynı anda son yere gelinmişse). Arayüz odaya alırken son
//!   bir kez yine yer denetler.
//! - Aynı kişinin yeni isteği, kabul edilebilir olduğu (kip ve yer denetimi geçtiği) zaman
//!   eskisinin yerini alır. Sunucu iki isteğin sırasını değiştirirse eski istek yenisini
//!   bitirebilir; bu yalnızca hizmeti engeller (sunucu mesajı düşürerek de engelleyebilir).

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use alp_protocol::join::{self, AttemptId, JoinMsg, Kind, Refusal, RoomId};
use alp_protocol::keys;
use alp_protocol::wire::JoinMode;

use super::store::Id;

/// Odadaki en çok kişi (MIMARI: mesh en çok 8).
pub const MAX_ROOM: usize = 8;
/// Arkadaş başına dakikada en çok bu kadar yeni istek işlenir (UYELIK §6.3).
pub const FRIEND_RATE: usize = 5;
/// Bütün arkadaşlardan dakikada en çok bu kadar istek işlenir (cevaplarımız sınırlı kalsın).
pub const GLOBAL_RATE: usize = 30;
pub const RATE_WINDOW: Duration = Duration::from_secs(60);
/// Artık geçerli olmayan bir odaya gelen isteklere dakikada en çok bu kadar "kapalı" cevabı
/// verilir (güncel odanın sınırlarından ayrı; eski oda isteklerinin yinelemesi onları tüketemez).
pub const STALE_RATE: usize = 10;
/// Bu odada arkadaş başına hatırlanan deneme kimliği; dolunca o arkadaşın tek tıkla katılması
/// bu odada kapanır (kod yöntemi sürer).
pub const SEEN_MAX: usize = 200;

pub const GUEST_REQUEST: Duration = Duration::from_secs(60);
/// `join-wait`ten sonra: sahibin soru süresi (2 dk) ve teklif hazırlığı (30 sn).
pub const GUEST_WAITING: Duration = Duration::from_secs(150);
pub const GUEST_ANSWERING: Duration = Duration::from_secs(30);
pub const GUEST_CONNECTING: Duration = Duration::from_secs(60);
pub const HOST_ASK: Duration = Duration::from_secs(120);
pub const HOST_PREPARE: Duration = Duration::from_secs(30);
pub const HOST_OFFER: Duration = Duration::from_secs(60);
pub const HOST_CONNECT: Duration = Duration::from_secs(60);

/// Arayüzün bir denemeyi andığı yerel numara (deneme kimliği arayüze geçmez).
pub type Key = u64;
/// Karşı tarafın sabitlenmiş sertifikasının özeti (SHA-256): denemenin hangi cihazla sürdüğü.
pub type Pin = [u8; 32];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Open,
    Ask,
    /// Oda bildirilmez, istekler reddedilir (yalnızca kodla).
    Closed,
}

/// Arayüzün bildirdiği oda durumu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Report {
    /// Artan sıra numarası: geç gelen eski bildirim uygulanmaz.
    pub rev: u64,
    /// Sahiplik dönemi; `None`: oda sahibi değilim. Değişince yeni oda kimliği üretilir.
    pub instance: Option<u64>,
    /// Odadaki kişiler, ben dahil.
    pub people: u8,
    /// Kodla açılmış, henüz kullanılmamış davetler.
    pub held: u8,
    pub mode: Mode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Host,
    Guest,
}

/// Denemenin neden bittiği (arayüz metni buna göre seçilir).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    Refused(Refusal),
    /// Karşı taraf iptal etti.
    Cancelled,
    Timeout,
    /// Mesaj ulaştırılamadı ya da sunucu oturumu değişti.
    Unreachable,
    /// Oda kapandı, sahiplik değişti ya da kip kapalıya geçti.
    Closed,
    /// Oda doldu (kodla davetle aynı anda son yere gelindi).
    Full,
    /// Arkadaş çıkarıldı, onayı kalktı ya da anahtarını yeniledi.
    FriendChanged,
    /// Aynı kişiden yeni bir deneme eskisinin yerini aldı.
    Replaced,
    /// Bağlantı bilgisi gönderilemedi (ör. çok büyük).
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// Sahip: "bana sor" kipinde biri katılmak istiyor.
    Ask { key: Key, friend: Id },
    /// Sahip: bu arkadaş için teklif hazırla ([`Joins::offer`]).
    MakeOffer { key: Key, friend: Id },
    /// Sahip: doğrulanmış cevap; bağlantıya uygula.
    Answer { key: Key, sdp: String },
    /// Katılan: sahibe soruluyor.
    Waiting { key: Key },
    /// Katılan: doğrulanmış teklif; cevap hazırla ([`Joins::answer`]).
    Offer { key: Key, sdp: String },
    Ended { key: Key, role: Role, why: End },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Out {
    /// İmzalanıp `MSG` olarak gönderilecek gövde. `key`: süren denemeye bağlı mesaj (istek,
    /// bekle, teklif, cevap); gönderim anında deneme bitmişse gönderilmez, ulaşmazsa deneme
    /// biter. `None`: bitiş mesajı (iptal, ret), deneme olmadan da gönderilir.
    Send { to: Id, key: Option<Key>, body: Vec<u8> },
    Event(Event),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JoinError {
    /// Deneme yok (bitti ya da hiç olmadı).
    NoAttempt,
    /// Deneme bu işi beklemiyor ya da bildirim uymuyor.
    WrongState,
    /// Oda sahibiyken başka odaya katılınamaz.
    Hosting,
    Random,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostState {
    Asking,
    Preparing,
    OfferSent { hash: [u8; 32] },
    Connecting,
}

struct HostAttempt {
    friend: Id,
    pin: Pin,
    session: u64,
    attempt: AttemptId,
    state: HostState,
    deadline: Instant,
}

struct Hosting {
    instance: u64,
    room: RoomId,
    people: u8,
    held: u8,
    mode: Mode,
    seen: HashMap<Id, HashSet<AttemptId>>,
    attempts: HashMap<Key, HostAttempt>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GuestState {
    Requested,
    Waiting,
    Answering { hash: [u8; 32] },
    Connecting,
}

struct Guest {
    key: Key,
    host: Id,
    pin: Pin,
    session: u64,
    room: RoomId,
    attempt: AttemptId,
    state: GuestState,
    deadline: Instant,
}

#[derive(Default)]
struct Rate {
    times: VecDeque<Instant>,
    /// Son "çok sık" cevabı: pencere başına en çok bir kez verilir, gerisi sessizce düşer.
    told_at: Option<Instant>,
}

#[derive(Default)]
pub struct Joins {
    rev: u64,
    next_key: Key,
    hosting: Option<Hosting>,
    guest: Option<Guest>,
    rates: HashMap<Id, Rate>,
    global: VecDeque<Instant>,
    stale: VecDeque<Instant>,
    /// Arayüzün bildirdiği güncel sahiplik dönemi (oda bildirilebilir olmasa da). Sahipken
    /// katılma isteği atılamaz.
    owner: Option<u64>,
    /// Oda kimliği üretilemediği için bırakılan sahiplik dönemi: aynı dönem yeniden açılmaz
    /// (yalnızca bu dönem sürerken anlamlıdır).
    blocked: Option<u64>,
    #[cfg(test)]
    fail_random: bool,
}

fn send(to: Id, key: Option<Key>, room: RoomId, attempt: AttemptId, kind: Kind) -> Out {
    // Yalnızca SDP'siz türler buradan geçer; onların kodlaması başarısız olamaz.
    let body = join::encode(&JoinMsg { room, attempt, kind }).expect("join body without sdp");
    Out::Send { to, key, body }
}

fn ended(key: Key, role: Role, why: End) -> Out {
    Out::Event(Event::Ended { key, role, why })
}

fn prune(q: &mut VecDeque<Instant>, now: Instant) {
    while q.front().is_some_and(|t| now.saturating_duration_since(*t) >= RATE_WINDOW) {
        q.pop_front();
    }
}

fn sorted_keys<V>(m: &HashMap<Key, V>, pred: impl Fn(&V) -> bool) -> Vec<Key> {
    let mut ks: Vec<Key> = m.iter().filter(|(_, v)| pred(v)).map(|(k, _)| *k).collect();
    ks.sort_unstable();
    ks
}

impl Joins {
    pub fn new() -> Joins {
        Joins::default()
    }

    /// Sunucuya bildirilecek oda: (oda kimliği, kişi sayısı, kip). Kapalı kipte ya da oda sahibi
    /// değilken yok.
    pub fn announcement(&self) -> Option<(RoomId, u8, JoinMode)> {
        let h = self.hosting.as_ref()?;
        let mode = match h.mode {
            Mode::Open => JoinMode::Open,
            Mode::Ask => JoinMode::Ask,
            Mode::Closed => return None,
        };
        Some((h.room, h.people.clamp(1, MAX_ROOM as u8), mode))
    }

    /// Deneme hâlâ sürüyor mu (gönderim sırası, bağlı mesajı göndermeden önce sorar).
    pub fn is_live(&self, key: Key) -> bool {
        self.hosting.as_ref().is_some_and(|h| h.attempts.contains_key(&key)) || self.guest.as_ref().is_some_and(|g| g.key == key)
    }

    /// Süren denemeler: (numara, karşı taraf, sertifika özeti, açıldığı oturum). flows yetkiyi ve
    /// oturumu her geçişte bununla yeniden denetler.
    pub fn attempts(&self) -> Vec<(Key, Id, Pin, u64)> {
        let mut v: Vec<(Key, Id, Pin, u64)> = self.hosting.iter().flat_map(|h| h.attempts.iter().map(|(k, a)| (*k, a.friend, a.pin, a.session))).collect();
        v.extend(self.guest.iter().map(|g| (g.key, g.host, g.pin, g.session)));
        v.sort_unstable_by_key(|x| x.0);
        v
    }

    /// Bir denemeyi mesaj göndermeden bitirir (yetkisi ya da oturumu geçersizleşti).
    pub fn end_key(&mut self, key: Key, why: End, out: &mut Vec<Out>) {
        if let Some(h) = self.hosting.as_mut() {
            if h.attempts.remove(&key).is_some() {
                out.push(ended(key, Role::Host, why));
                return;
            }
        }
        if self.guest.as_ref().is_some_and(|g| g.key == key) {
            self.guest = None;
            out.push(ended(key, Role::Guest, why));
        }
    }

    /// Zamanlayıcının çalışması gerekiyor mu (deneme ya da temizlenecek hız kaydı var).
    pub fn active(&self) -> bool {
        self.guest.is_some() || self.hosting.as_ref().is_some_and(|h| !h.attempts.is_empty()) || !self.rates.is_empty() || !self.global.is_empty() || !self.stale.is_empty()
    }

    fn random16(&self) -> Result<[u8; 16], JoinError> {
        #[cfg(test)]
        if self.fail_random {
            return Err(JoinError::Random);
        }
        keys::random::<16>().map_err(|_| JoinError::Random)
    }

    #[cfg(test)]
    pub fn fail_random_for_test(&mut self, on: bool) {
        self.fail_random = on;
    }

    /// Deneme sürüyor ve süresi dolmamış mı (gönderim kapısı; çıktı üretmez, kısa sürer).
    pub fn is_live_at(&self, key: Key, now: Instant) -> bool {
        self.hosting.as_ref().and_then(|h| h.attempts.get(&key)).is_some_and(|a| a.deadline > now)
            || self.guest.as_ref().is_some_and(|g| g.key == key && g.deadline > now)
    }

    fn key(&mut self) -> Key {
        self.next_key += 1;
        self.next_key
    }

    /// Süresi dolan denemeleri bitirir (karşı tarafa iptal gider) ve eski hız kayıtlarını siler.
    pub fn expire(&mut self, now: Instant, out: &mut Vec<Out>) {
        if let Some(h) = self.hosting.as_mut() {
            for k in sorted_keys(&h.attempts, |a| a.deadline <= now) {
                let a = h.attempts.remove(&k).expect("listed");
                out.push(send(a.friend, None, h.room, a.attempt, Kind::Cancel));
                out.push(ended(k, Role::Host, End::Timeout));
            }
        }
        if self.guest.as_ref().is_some_and(|g| g.deadline <= now) {
            let g = self.guest.take().expect("checked");
            out.push(send(g.host, None, g.room, g.attempt, Kind::Cancel));
            out.push(ended(g.key, Role::Guest, End::Timeout));
        }
        self.rates.retain(|_, r| {
            prune(&mut r.times, now);
            if r.told_at.is_some_and(|t| now.saturating_duration_since(t) >= RATE_WINDOW) {
                r.told_at = None;
            }
            // "Çok sık" kaydı, kabul edilen istekler pencereden çıksa da süresi dolana kadar kalır.
            !r.times.is_empty() || r.told_at.is_some()
        });
        prune(&mut self.global, now);
        prune(&mut self.stale, now);
    }

    // ------------------------------------------------------------------ oda (sahip)

    /// Arayüzün oda bildirimi.
    pub fn report(&mut self, r: Report, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        self.apply_report(r, out)
    }

    fn apply_report(&mut self, r: Report, out: &mut Vec<Out>) -> Result<(), JoinError> {
        if r.rev <= self.rev {
            return Ok(());
        }
        let same = matches!((&self.hosting, r.instance), (Some(h), Some(i)) if h.instance == i);
        // Yeni oda kimliği gerekiyorsa önce üretilir. Üretilemezse eski oda da kullanılmaz: eski
        // dönem biter, yeni dönem bırakılmış sayılır (yeniden açılmaz) ve hata döner.
        let fresh = if !same && r.instance.is_some() && r.instance != self.blocked { Some(self.random16()) } else { None };
        self.rev = r.rev;
        self.owner = r.instance;
        if self.blocked != r.instance {
            self.blocked = None;
        }
        // Sahip olunca katılma denemesi anlamını yitirir (oda kimliği üretilsin ya da üretilmesin).
        if r.instance.is_some() {
            if let Some(g) = self.guest.take() {
                out.push(send(g.host, None, g.room, g.attempt, Kind::Cancel));
                out.push(ended(g.key, Role::Guest, End::Closed));
            }
        }
        if same {
            let h = self.hosting.as_mut().expect("checked");
            h.people = r.people;
            h.held = r.held;
            if r.mode == Mode::Closed && h.mode != Mode::Closed {
                Self::end_attempts(h, End::Closed, true, out);
            }
            h.mode = r.mode;
            self.trim(out);
            return Ok(());
        }
        if let Some(mut h) = self.hosting.take() {
            Self::end_attempts(&mut h, End::Closed, true, out);
        }
        let fresh = match fresh {
            Some(Err(e)) => {
                self.blocked = r.instance;
                return Err(e);
            }
            Some(Ok(room)) => Some(room),
            None => None,
        };
        if let (Some(instance), Some(room)) = (r.instance, fresh) {
            self.hosting =
                Some(Hosting { instance, room, people: r.people, held: r.held, mode: r.mode, seen: HashMap::new(), attempts: HashMap::new() });
        }
        Ok(())
    }

    fn end_attempts(h: &mut Hosting, why: End, tell: bool, out: &mut Vec<Out>) {
        for k in sorted_keys(&h.attempts, |_| true) {
            let a = h.attempts.remove(&k).expect("listed");
            if tell {
                out.push(send(a.friend, None, h.room, a.attempt, Kind::Cancel));
            }
            out.push(ended(k, Role::Host, why));
        }
    }

    /// Sayılar sınırı aşıyorsa en yeni bekleyen katılmalar biter.
    fn trim(&mut self, out: &mut Vec<Out>) {
        let Some(h) = self.hosting.as_mut() else { return };
        while usize::from(h.people) + usize::from(h.held) + h.attempts.len() > MAX_ROOM {
            let Some(k) = h.attempts.keys().max().copied() else { break };
            let a = h.attempts.remove(&k).expect("listed");
            out.push(send(a.friend, None, h.room, a.attempt, Kind::Cancel));
            out.push(ended(k, Role::Host, End::Full));
        }
    }

    /// Genel sınır: aşılınca istek sessizce düşer (cevap da üretilmez).
    fn global_ok(&mut self, now: Instant) -> bool {
        prune(&mut self.global, now);
        if self.global.len() >= GLOBAL_RATE {
            return false;
        }
        self.global.push_back(now);
        true
    }

    /// Arkadaş sınırı: `Some(true)` işle, `Some(false)` "çok sık" de, `None` sessizce düşür.
    /// "Çok sık" cevabı pencere başına en çok bir kez verilir.
    fn friend_ok(&mut self, from: &Id, now: Instant) -> Option<bool> {
        let r = self.rates.entry(*from).or_default();
        prune(&mut r.times, now);
        if r.times.len() >= FRIEND_RATE {
            if r.told_at.is_some_and(|t| now.saturating_duration_since(t) < RATE_WINDOW) {
                return None;
            }
            r.told_at = Some(now);
            return Some(false);
        }
        r.times.push_back(now);
        Some(true)
    }

    /// `join-req`. Güncel odaya gelen istekte sıra: tekrar oynatma (görülmüş kimliğe hiç cevap
    /// yok; hiçbir sınırdan düşmez); görülen kimlik sınırı (dolduysa sessizce düşer); kimlik
    /// **sınırlardan önce** görülmüş sayılır (sınırda düşen isteğin yinelemesi de kota tüketmez
    /// ve sonradan kabul edilmez); genel sınır; arkadaşın sınırı; kip; yer. Geçerse yer ayrılır
    /// ve aynı kişinin eski denemesi biter. Başka odaya gelen istek ayrı, küçük bir sınırla
    /// "kapalı" cevabı alır.
    #[allow(clippy::too_many_arguments)]
    fn on_request(&mut self, from: Id, pin: Pin, session: u64, room: RoomId, attempt: AttemptId, now: Instant, out: &mut Vec<Out>) {
        let Some(h) = self.hosting.as_mut().filter(|h| h.room == room) else {
            prune(&mut self.stale, now);
            if self.stale.len() < STALE_RATE {
                self.stale.push_back(now);
                out.push(send(from, None, room, attempt, Kind::No(Refusal::Closed)));
            }
            return;
        };
        let seen = h.seen.entry(from).or_default();
        if seen.contains(&attempt) || seen.len() >= SEEN_MAX {
            return;
        }
        seen.insert(attempt);
        if !self.global_ok(now) {
            return;
        }
        match self.friend_ok(&from, now) {
            None => return,
            Some(false) => {
                out.push(send(from, None, room, attempt, Kind::No(Refusal::TooFrequent)));
                return;
            }
            Some(true) => {}
        }
        let next = self.next_key + 1;
        let h = self.hosting.as_mut().expect("checked");
        if h.mode == Mode::Closed {
            out.push(send(from, None, room, attempt, Kind::No(Refusal::Closed)));
            return;
        }
        // Yer: kişiler + kodla bekleyen davetler + bekleyen katılmalar, yeni istek dahil; aynı
        // kişinin yerini alacağı eski denemesi sayılmaz.
        let old: Vec<Key> = sorted_keys(&h.attempts, |a| a.friend == from);
        if usize::from(h.people) + usize::from(h.held) + h.attempts.len() - old.len() + 1 > MAX_ROOM {
            out.push(send(from, None, room, attempt, Kind::No(Refusal::Full)));
            return;
        }
        for k in old {
            let a = h.attempts.remove(&k).expect("listed");
            out.push(send(a.friend, None, room, a.attempt, Kind::Cancel));
            out.push(ended(k, Role::Host, End::Replaced));
        }
        let ask = h.mode == Mode::Ask;
        let (state, deadline) = if ask { (HostState::Asking, now + HOST_ASK) } else { (HostState::Preparing, now + HOST_PREPARE) };
        h.attempts.insert(next, HostAttempt { friend: from, pin, session, attempt, state, deadline });
        self.next_key = next;
        if ask {
            out.push(send(from, Some(next), room, attempt, Kind::Wait));
            out.push(Out::Event(Event::Ask { key: next, friend: from }));
        } else {
            out.push(Out::Event(Event::MakeOffer { key: next, friend: from }));
        }
    }

    fn host_attempt(&mut self, key: Key) -> Option<(&mut HostAttempt, RoomId)> {
        let h = self.hosting.as_mut()?;
        let room = h.room;
        h.attempts.get_mut(&key).map(|a| (a, room))
    }

    fn remove_host(&mut self, key: Key) -> Option<(HostAttempt, RoomId)> {
        let h = self.hosting.as_mut()?;
        h.attempts.remove(&key).map(|a| (a, h.room))
    }

    /// "Bana sor" kararı.
    pub fn decide(&mut self, key: Key, accept: bool, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        let (a, room) = self.host_attempt(key).ok_or(JoinError::NoAttempt)?;
        if a.state != HostState::Asking {
            return Err(JoinError::WrongState);
        }
        if accept {
            a.state = HostState::Preparing;
            a.deadline = now + HOST_PREPARE;
            out.push(Out::Event(Event::MakeOffer { key, friend: a.friend }));
            return Ok(());
        }
        let (friend, attempt) = (a.friend, a.attempt);
        self.remove_host(key);
        out.push(send(friend, None, room, attempt, Kind::No(Refusal::Refused)));
        Ok(())
    }

    /// Sahip: arayüzün hazırladığı teklifi gönderir. Teklif mesaja sığmazsa deneme biter
    /// (`End::Failed`) ve katılana iptal gider.
    pub fn offer(&mut self, key: Key, sdp: String, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        let (a, room) = self.host_attempt(key).ok_or(JoinError::NoAttempt)?;
        if a.state != HostState::Preparing {
            return Err(JoinError::WrongState);
        }
        let (friend, attempt) = (a.friend, a.attempt);
        let Ok(body) = join::encode(&JoinMsg { room, attempt, kind: Kind::Offer { sdp } }) else {
            self.remove_host(key);
            out.push(send(friend, None, room, attempt, Kind::Cancel));
            out.push(ended(key, Role::Host, End::Failed));
            return Ok(());
        };
        a.state = HostState::OfferSent { hash: join::offer_hash(&body) };
        a.deadline = now + HOST_OFFER;
        out.push(Out::Send { to: friend, key: Some(key), body });
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn on_answer(&mut self, from: Id, pin: Pin, room: RoomId, attempt: AttemptId, offer: [u8; 32], sdp: String, now: Instant, out: &mut Vec<Out>) {
        let Some(h) = self.hosting.as_mut().filter(|h| h.room == room) else { return };
        let Some((key, a)) = h.attempts.iter_mut().find(|(_, a)| a.friend == from && a.attempt == attempt) else { return };
        if a.pin != pin || a.state != (HostState::OfferSent { hash: offer }) {
            return;
        }
        a.state = HostState::Connecting;
        a.deadline = now + HOST_CONNECT;
        out.push(Out::Event(Event::Answer { key: *key, sdp }));
    }

    /// Sahip: arayüz kişiyi odaya aldı. Yalnızca bağlanma aşamasındaki deneme ve aynı sahiplik
    /// döneminin **daha yeni** sayılarıyla (eski bildirim başarı sayılmaz: yer ayrılmış olarak
    /// kalır); ikisi tek işlemdir. Arayüz bildirimleri ve odaya almaları sırayla, birinin cevabını
    /// bekleyerek gönderir; böylece bu kişiyi içeren ilk bildirim budur (iki kez sayılmaz).
    pub fn admitted(&mut self, key: Key, r: Report, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        let h = self.hosting.as_ref().ok_or(JoinError::NoAttempt)?;
        let a = h.attempts.get(&key).ok_or(JoinError::NoAttempt)?;
        if a.state != HostState::Connecting || r.instance != Some(h.instance) || r.rev <= self.rev {
            return Err(JoinError::WrongState);
        }
        self.remove_host(key);
        self.apply_report(r, out)?;
        self.trim(out);
        Ok(())
    }

    // ------------------------------------------------------------------ katılma (katılan)

    /// Arkadaşın bildirdiği odaya katılma isteği. Süren eski deneme biter.
    pub fn request(&mut self, host: Id, pin: Pin, session: u64, room: RoomId, now: Instant, out: &mut Vec<Out>) -> Result<Key, JoinError> {
        self.expire(now, out);
        if self.owner.is_some() || self.hosting.is_some() {
            return Err(JoinError::Hosting);
        }
        let attempt = self.random16()?;
        if let Some(g) = self.guest.take() {
            out.push(send(g.host, None, g.room, g.attempt, Kind::Cancel));
            out.push(ended(g.key, Role::Guest, End::Replaced));
        }
        let key = self.key();
        self.guest = Some(Guest { key, host, pin, session, room, attempt, state: GuestState::Requested, deadline: now + GUEST_REQUEST });
        out.push(send(host, Some(key), room, attempt, Kind::Request));
        Ok(key)
    }

    /// Katılan: arayüzün hazırladığı cevabı gönderir. Cevap mesaja sığmazsa deneme biter
    /// (`End::Failed`) ve sahibe iptal gider.
    pub fn answer(&mut self, key: Key, sdp: String, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        let g = self.guest.as_mut().filter(|g| g.key == key).ok_or(JoinError::NoAttempt)?;
        let GuestState::Answering { hash } = g.state else { return Err(JoinError::WrongState) };
        let encoded = join::encode(&JoinMsg { room: g.room, attempt: g.attempt, kind: Kind::Answer { offer: hash, sdp } });
        let Ok(body) = encoded else {
            let g = self.guest.take().expect("checked");
            out.push(send(g.host, None, g.room, g.attempt, Kind::Cancel));
            out.push(ended(key, Role::Guest, End::Failed));
            return Ok(());
        };
        g.state = GuestState::Connecting;
        g.deadline = now + GUEST_CONNECTING;
        out.push(Out::Send { to: g.host, key: Some(key), body });
        Ok(())
    }

    /// Katılan: sahibin karşılaması geldi. Yalnızca cevap gönderilmiş denemede.
    pub fn joined(&mut self, key: Key, now: Instant, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.expire(now, out);
        let g = self.guest.as_ref().filter(|g| g.key == key).ok_or(JoinError::NoAttempt)?;
        if g.state != GuestState::Connecting {
            return Err(JoinError::WrongState);
        }
        self.guest = None;
        Ok(())
    }

    fn on_guest(&mut self, from: Id, pin: Pin, m: &JoinMsg, body: &[u8], now: Instant, out: &mut Vec<Out>) -> bool {
        let Some(g) = self.guest.as_mut() else { return false };
        if g.host != from || g.pin != pin || g.room != m.room || g.attempt != m.attempt {
            return false;
        }
        let key = g.key;
        let waiting = matches!(g.state, GuestState::Requested | GuestState::Waiting);
        match &m.kind {
            Kind::Wait if g.state == GuestState::Requested => {
                g.state = GuestState::Waiting;
                g.deadline = now + GUEST_WAITING;
                out.push(Out::Event(Event::Waiting { key }));
            }
            Kind::No(r) if waiting => {
                self.guest = None;
                out.push(ended(key, Role::Guest, End::Refused(*r)));
            }
            Kind::Offer { sdp } if waiting => {
                g.state = GuestState::Answering { hash: join::offer_hash(body) };
                g.deadline = now + GUEST_ANSWERING;
                out.push(Out::Event(Event::Offer { key, sdp: sdp.clone() }));
            }
            Kind::Cancel => {
                self.guest = None;
                out.push(ended(key, Role::Guest, End::Cancelled));
            }
            // Bu denemenin kimliğini taşıyan ama beklenmeyen mesaj (ör. ters yönlü istek): düşer.
            _ => {}
        }
        true
    }

    // ------------------------------------------------------------------ ortak

    /// Doğrulanmış bir `MSG` gövdesi. `pin`: imzayı doğrulayan sabitlenmiş sertifikanın özeti;
    /// `session`: mesajın işlendiği sunucu oturumu (yeni deneme bu oturuma bağlanır).
    pub fn on_message(&mut self, from: Id, pin: Pin, session: u64, body: &[u8], now: Instant, out: &mut Vec<Out>) {
        self.expire(now, out);
        let Ok(m) = join::parse(body) else { return };
        if self.on_guest(from, pin, &m, body, now, out) {
            return;
        }
        match m.kind {
            Kind::Request => self.on_request(from, pin, session, m.room, m.attempt, now, out),
            Kind::Answer { offer, sdp } => self.on_answer(from, pin, m.room, m.attempt, offer, sdp, now, out),
            Kind::Cancel => {
                let Some(h) = self.hosting.as_mut().filter(|h| h.room == m.room) else { return };
                let found = h.attempts.iter().find(|(_, a)| a.friend == from && a.attempt == m.attempt && a.pin == pin).map(|(k, _)| *k);
                if let Some(k) = found {
                    h.attempts.remove(&k);
                    out.push(ended(k, Role::Host, End::Cancelled));
                }
            }
            Kind::Wait | Kind::No(_) | Kind::Offer { .. } => {}
        }
    }

    /// Kullanıcı vazgeçti ya da arayüz denemeyi sürdüremiyor: karşı tarafa iptal gider.
    pub fn cancel(&mut self, key: Key, now: Instant, out: &mut Vec<Out>) {
        self.expire(now, out);
        if let Some((a, room)) = self.remove_host(key) {
            out.push(send(a.friend, None, room, a.attempt, Kind::Cancel));
        } else if self.guest.as_ref().is_some_and(|g| g.key == key) {
            let g = self.guest.take().expect("checked");
            out.push(send(g.host, None, g.room, g.attempt, Kind::Cancel));
        }
    }

    /// Denemeye bağlı mesaj ulaşmadı: deneme hâlâ sürüyorsa biter.
    pub fn on_send_failed(&mut self, key: Key, now: Instant, out: &mut Vec<Out>) {
        self.expire(now, out);
        if self.remove_host(key).is_some() {
            out.push(ended(key, Role::Host, End::Unreachable));
        } else if self.guest.as_ref().is_some_and(|g| g.key == key) {
            self.guest = None;
            out.push(ended(key, Role::Guest, End::Unreachable));
        }
    }

    /// Arkadaş çıkarıldı, onayı kalktı ya da nesli yükseldi: o kişiyle süren denemeler biter (mesaj gitmez).
    pub fn end_friend(&mut self, id: &Id, why: End, out: &mut Vec<Out>) {
        if let Some(h) = self.hosting.as_mut() {
            for k in sorted_keys(&h.attempts, |a| a.friend == *id) {
                h.attempts.remove(&k);
                out.push(ended(k, Role::Host, why));
            }
        }
        if self.guest.as_ref().is_some_and(|g| g.host == *id) {
            let g = self.guest.take().expect("checked");
            out.push(ended(g.key, Role::Guest, why));
        }
    }

    /// Sunucu oturumu değişti ya da bağlantı durdu: süren bütün denemeler biter (mesajları eski
    /// oturuma aitti), mesaj gitmez. Oda kalır; yeni oturumda yine bildirilir.
    pub fn end_all(&mut self, out: &mut Vec<Out>) {
        if let Some(h) = self.hosting.as_mut() {
            Self::end_attempts(h, End::Unreachable, false, out);
        }
        if let Some(g) = self.guest.take() {
            out.push(ended(g.key, Role::Guest, End::Unreachable));
        }
    }

    /// Bu klasördeki hesap değişti (açıldı, kurtarıldı, silindi): denemeler biter, süren oda
    /// yeni bir kimlik alır (iki hesabın odası ilişkilendirilemesin), hız ve görülen kayıtları
    /// silinir. Yeni kimlik üretilemezse eski oda yeni hesapla kullanılmaz: oda bırakılır (yeni
    /// sahiplik dönemine kadar bildirilmez) ve hata döner; durum yine temizlenmiş olur.
    pub fn new_identity(&mut self, out: &mut Vec<Out>) -> Result<(), JoinError> {
        self.end_all(out);
        self.rates.clear();
        self.global.clear();
        self.stale.clear();
        let room = self.random16();
        let Some(h) = self.hosting.as_mut() else { return Ok(()) };
        h.seen.clear();
        match room {
            Ok(room) => {
                h.room = room;
                Ok(())
            }
            Err(e) => {
                self.blocked = Some(h.instance);
                self.hosting = None;
                Err(e)
            }
        }
    }

    #[cfg(test)]
    pub fn guest_attempt_for_test(&self) -> Option<AttemptId> {
        self.guest.as_ref().map(|g| g.attempt)
    }
}

#[cfg(test)]
mod tests;
