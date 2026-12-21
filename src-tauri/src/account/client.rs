//! Buluşma sunucusu bağlantısı (UYELIK §5, §7).
//!
//! Tek bir görev: bağlan → `hello` → `auth` → `ready` → oturum; kopunca artan, rastgele
//! sapmalı bekleme ile yeniden. Bu katman yalnızca taşır ve kimliği kanıtlar; gelen
//! olayların anlamını (arkadaş sabitleme, kanıt doğrulama) üst katman (flows) işler.
//!
//! - Yalnızca `wss://<adres>/ws`; TLS Windows sertifika deposuyla (native-tls → schannel).
//!   Yönlendirme izlenmez (tungstenite 101 dışındaki her cevabı hata sayar). Şifresiz yerel
//!   bağlantı yalnızca test derlemesinde kurulabilir.
//! - Oturum kimliği uygulama açılışında bir kez üretilir ve yeniden bağlanmalarda aynı kalır
//!   (sunucu aynı oturumun dönüşünü sessizce kabul eder). Devralma isteği tek kullanımlıktır:
//!   bir girişte kullanılır ya da düşer; kapalıyken ve bağlıyken gelen istek saklanmaz.
//! - Kalıcı hatalarda (`busy`, `replaced`, sertifika/hesap sorunları) otomatik deneme durur;
//!   kullanıcı kararı (devral, yeniden dene, aç/kapat) bekler.
//! - Bu görev hiçbir zaman üst katmanı beklemez: olay kuyruğu doluysa (üst katman yetişemiyor)
//!   bağlantıyı bırakır ve bekleme süresinden sonra yeniden kurar; sunucu her girişte bütün
//!   durumu (`ready`) yeniden gönderdiği için bir şey kaybolmaz. Kuyruklar sınırlı: gönderilmeyi
//!   bekleyen istekler 64, cevap bekleyen istekler 64, olaylar çağıranın verdiği kapasite.
//! - İstekler yalnızca oturum açıkken ve yalnızca o oturumda gönderilir: istek, sıraya girdiği
//!   andaki oturuma bağlıdır; o oturum bittiyse gönderilmeden `NotConnected` döner. Gönderilip
//!   cevabı alınamayan istek `Unknown`dır (sunucu işlemiş de olabilir, işlememiş de).
//! - Her bağlantının bekleyen istekleri o bağlantıya aittir; bağlantı bitince hepsi `Unknown`
//!   ile kapanır, eski bağlantıdan hiçbir cevap yenisine karışamaz (görev bağlantıları sırayla
//!   işler, eski soket bırakılır; istek kimlikleri de hiç sıfırlanmaz).

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use alp_protocol::addr::ServerAddr;
use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::keys::{self, InviteSecret};
use alp_protocol::sign;
use alp_protocol::wire::{
    self, AuthBody, AuthOp, Client, ErrorCode, PROTOCOL_VERSION, Parsed, Ready, Register, ReplacedReason, Server,
};
use ed25519_dalek::SigningKey;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::store::{Id, Store};

/// Zaman sınırları ve bekleme süreleri (testler kısaltır).
#[derive(Clone, Debug)]
pub struct Timing {
    pub connect: Duration,
    pub hello: Duration,
    pub auth: Duration,
    /// Cevabı bu sürede gelmeyen istek bağlantının takıldığını gösterir: bağlantı yenilenir.
    /// Tek bir çerçevenin gönderimi de en çok bu kadar sürebilir.
    pub request: Duration,
    /// Sunucu 25 sn'de bir ping atar; bu sürede hiçbir çerçeve gelmezse bağlantı ölü sayılır.
    pub idle: Duration,
    pub backoff_min: Duration,
    pub backoff_max: Duration,
    /// En az bu kadar süren bir oturumdan sonra bekleme süresi baştan başlar.
    pub stable: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            connect: Duration::from_secs(15),
            hello: Duration::from_secs(10),
            auth: Duration::from_secs(10),
            request: Duration::from_secs(15),
            idle: Duration::from_secs(60),
            backoff_min: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            stable: Duration::from_secs(30),
        }
    }
}

/// Gönderilmeyi bekleyebilecek istek sayısı (dolunca `request` yer açılana kadar bekler).
const REQUEST_QUEUE: usize = 64;
/// Cevabı beklenen (gönderilmiş) istek sayısı; dolunca yenileri kanalda bekler.
const MAX_IN_FLIGHT: usize = 64;
/// Üst katmana giden olay kuyruğunun önerilen kapasitesi.
pub const EVENT_QUEUE: usize = 256;
/// Giden çerçeve hızı (saniyede, art arda): sunucunun sınırlarının (saniyede 10, art arda 30;
/// 4 KiB'tan büyük çerçevelerde saniyede 1, art arda 10) altında. Aşan bağlantıyı sunucu kapatır.
const PACE: (f64, f64) = (8.0, 24.0);
const PACE_LARGE: (f64, f64) = (0.8, 8.0);

/// Jeton kovası; jeton yoksa borçlanır ve ne kadar beklenmesi gerektiğini söyler.
struct Tokens {
    rate: f64,
    burst: f64,
    have: f64,
    at: Instant,
}

impl Tokens {
    fn new((rate, burst): (f64, f64)) -> Tokens {
        Tokens { rate, burst, have: burst, at: Instant::now() }
    }

    fn take(&mut self, now: Instant) -> Duration {
        self.have = (self.have + now.saturating_duration_since(self.at).as_secs_f64() * self.rate).min(self.burst);
        self.at = now;
        self.have -= 1.0;
        if self.have >= 0.0 { Duration::ZERO } else { Duration::from_secs_f64(-self.have / self.rate) }
    }
}

/// Bir oturumun giden çerçeveleri için hız (sunucunun kovaları da bağlantı başınadır).
struct Pace {
    all: Tokens,
    large: Tokens,
}

impl Pace {
    fn delay_at(&mut self, len: usize, now: Instant) -> Duration {
        let mut d = self.all.take(now);
        if len > wire::limits::FRAME {
            d = d.max(self.large.take(now));
        }
        d
    }

    fn new() -> Pace {
        Pace { all: Tokens::new(PACE), large: Tokens::new(PACE_LARGE) }
    }

    /// Bu uzunlukta bir çerçeve için beklenecek süre (jeton ayrılmış olur).
    fn delay(&mut self, len: usize) -> Duration {
        self.delay_at(len, Instant::now())
    }
}

pub type Shared = Arc<Mutex<Store>>;
type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Bağlanılacak WebSocket adresi.
#[derive(Clone, Debug)]
pub struct Target {
    url: String,
}

impl Target {
    pub fn for_server(addr: &ServerAddr) -> Target {
        Target { url: format!("wss://{}{}", addr.as_str(), wire::WS_PATH) }
    }

    /// Yalnızca test ve geliştirme derlemesinde: şifresiz yerel sunucu (sürüm exe'sinde yok).
    #[cfg(any(test, debug_assertions, feature = "cdp"))]
    pub fn insecure_local(port: u16) -> Target {
        Target { url: format!("ws://127.0.0.1:{port}{}", wire::WS_PATH) }
    }
}

pub struct Config {
    /// Uygulama açılışında bir kez üretilen oturum kimliği.
    pub session: [u8; 16],
    /// Başlangıçta bağlanılsın mı ("Sunucuya bağlan" ayarı).
    pub enabled: bool,
    /// `None`: hesap dosyasındaki adresten `wss://<adres>/ws`.
    pub target: Option<Target>,
    pub timing: Timing,
}

/// Üst katmana giden olaylar; gönderildikleri sırayla işlenmelidir.
#[derive(Debug)]
pub enum Inbound {
    /// Oturum kuruldu; bu bağlantının ilk olayı. `registered`: bu girişle hesap kaydı tamamlandı.
    /// `session`: oturum numarası ([`ClientHandle::request_in`] ile o oturuma istek gönderilir).
    Ready { ready: Box<Ready>, registered: bool, session: u64 },
    /// Oturum sırasında sunucunun kendiliğinden gönderdiği mesaj (friend, invite, proof, msg).
    Event(Server),
    Status(Status),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    /// Kullanıcı bağlantıyı kapattı.
    Off,
    Connecting,
    Online,
    /// Geçici sorun; `retry_in` sonra yeniden denenecek. TLS hataları da buradadır: giriş
    /// sayfalı ağlar (otel, kafe) geçici sertifika hatası üretir; neden arayüzde gösterilir.
    Waiting { retry_in: Duration, reason: String },
    /// Otomatik deneme durdu; kullanıcı kararı gerekiyor.
    Stopped(Stop),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    NoAccount,
    /// Hesap başka bir oturumda açık: "buraya geçilsin mi?" (`takeover`).
    Busy,
    /// Bu oturum başka yerden devralındı, anahtar yenilendi ya da hesap silindi.
    Replaced(ReplacedReason),
    /// Sunucuda daha yeni nesil var (bu kopya eski).
    StaleCert { server_cert: Option<Vec<u8>> },
    /// Aynı nesilde başka bir cihaz anahtarı kayıtlı.
    CertConflict { server_cert: Option<Vec<u8>> },
    /// Sunucu hesabı tanımıyor (silindi ya da sunucu yedekten geri döndü).
    UnknownAccount,
    /// Sunucu imzayı reddetti (yanlış adres ya da bozuk anahtar).
    Unauthorized,
    /// Ortak protokol sürümü yok: uygulamayı güncelle.
    Version,
    /// Hesap kaydı davet nedeniyle başarısız (geçersiz, süresi dolmuş, kullanılmış, sunucu dolu).
    RegisterFailed(ErrorCode),
    /// Sunucu kendi profilimizi reddetti.
    Profile,
    /// Yerel sorun (hesap dosyası yazılamadı vb.).
    Local(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReqError {
    /// Oturum açık değil; istek gönderilmedi.
    NotConnected,
    /// Gönderildi ama cevap alınamadı: sonucu bilinmiyor.
    Unknown,
    /// Sunucu reddetti.
    Rejected(ErrorCode),
}

/// Kullanıcı eylemleri (insan hızında; sınırsız kanal, böylece istek kuyruğu dolu olsa da
/// kapatma ve kapanış hemen işlenir).
enum Control {
    Enable(bool),
    /// Devralma tıklamasının sıra numarası (bkz. [`Shared::takeover_clicks`]).
    Takeover(u64),
    RetryNow,
    /// Açık oturumu ya da süren denemeyi bırakıp hemen yeniden bağlan (hesap dosyası değişti:
    /// yeni anahtar, yeni kayıt kodu). Durmuş bağlantıyı da yeniden dener; kapalıysa bir şey yapmaz.
    Reconnect,
    Shutdown,
}

/// Gönderime başlamadan hemen önce (hız beklemesinden sonra) sorulur; `false` ise istek
/// gönderilmez ve `NotConnected` döner. Kısa olmalı, beklememeli.
pub type Gate = Box<dyn Fn() -> bool + Send + Sync>;

struct Request {
    msg: Client,
    /// İsteğin sıraya girdiği andaki oturum numarası.
    session: u64,
    gate: Option<Gate>,
    reply: oneshot::Sender<Result<Server, ReqError>>,
}

/// Oturum numaraları süreç boyunca tekildir: yeniden oluşturulan bir bağlantı denetleyicisinin
/// oturumu, öncekinin oturumuyla karıştırılamaz.
static SESSION_SEQ: AtomicU64 = AtomicU64::new(0);

/// Tutamaç ile görev arasında paylaşılan sayaçlar.
#[derive(Default)]
struct Counters {
    /// Açık oturumun numarası; oturum yoksa 0.
    online: AtomicU64,
    /// Test: bir sonraki isteği bu kadar milisaniye hız beklemesine sokar (0 = yok).
    #[cfg(test)]
    force_wait_ms: AtomicU64,
    /// Test: hız beklemesinden çıkıp gönderime geçen istek sayısı.
    #[cfg(test)]
    paced: AtomicU64,
    /// Test: hız beklemesine giren istek sayısı.
    #[cfg(test)]
    holding: AtomicU64,
    /// Test: bekleyen isteği bir sonraki zamanlayıcı adımında serbest bırak.
    #[cfg(test)]
    release_held: std::sync::atomic::AtomicBool,
    /// Şimdiye kadarki devralma tıklaması sayısı. Bir giriş denemesi auth cevabını aldığında
    /// o ana kadarki bütün tıklamalar (kanalda bekleyenler dahil) tüketilmiş sayılır.
    takeover_clicks: AtomicU64,
}

enum Cmd {
    Control(Control),
    Request(Request),
}

struct Inbox {
    control: mpsc::UnboundedReceiver<Control>,
    requests: mpsc::Receiver<Request>,
}

impl Inbox {
    /// Sıradaki komut; kullanıcı eylemleri önce. `requests == false` iken yalnızca kullanıcı
    /// eylemleri. Tutamaçların hepsi bırakılınca `None`.
    async fn recv(&mut self, requests: bool) -> Option<Cmd> {
        tokio::select! {
            biased;
            c = self.control.recv() => c.map(Cmd::Control),
            r = self.requests.recv(), if requests => match r {
                Some(r) => Some(Cmd::Request(r)),
                None => self.control.recv().await.map(Cmd::Control),
            },
        }
    }

    /// Kanalda bekleyen bütün istekleri gönderilmeden kapatır.
    fn reject_queued(&mut self) {
        while let Ok(r) = self.requests.try_recv() {
            let _ = r.reply.send(Err(ReqError::NotConnected));
        }
    }
}

#[derive(Clone)]
pub struct ClientHandle {
    control: mpsc::UnboundedSender<Control>,
    requests: mpsc::Sender<Request>,
    counters: Arc<Counters>,
    status: watch::Receiver<Status>,
}

impl ClientHandle {
    /// Son durum. Olay kuyruğundaki durum bildirimleri kuyruk doluyken düşebilir; bu kanal
    /// her zaman en son durumu tutar.
    pub fn status(&self) -> watch::Receiver<Status> {
        self.status.clone()
    }

    /// Açık oturumun numarası; oturum yoksa 0.
    pub fn session(&self) -> u64 {
        self.counters.online.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn force_pace_wait_for_test(&self, ms: u64) {
        self.counters.force_wait_ms.store(ms, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub fn paced_for_test(&self) -> u64 {
        self.counters.paced.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn holding_for_test(&self) -> u64 {
        self.counters.holding.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn release_held_for_test(&self) {
        self.counters.release_held.store(true, Ordering::SeqCst);
    }

    /// İsteği şu anki oturumda gönderir (uygulama kodu oturuma bağlı `request_in` kullanır).
    #[cfg(test)]
    pub async fn request(&self, msg: Client) -> Result<Server, ReqError> {
        self.request_in(self.session(), msg).await
    }

    /// İsteği yalnızca `session` numaralı oturumda gönderir; o oturum bittiyse `NotConnected`.
    /// Üst katman, `ready`'sini işlediği oturuma bağlı kalmak için bunu kullanır.
    pub async fn request_in(&self, session: u64, msg: Client) -> Result<Server, ReqError> {
        self.request_gated(session, msg, None).await
    }

    /// `request_in` gibi; ayrıca gönderime başlamadan hemen önce `gate` sorulur.
    pub async fn request_gated(&self, session: u64, msg: Client, gate: Option<Gate>) -> Result<Server, ReqError> {
        if session == 0 || session != self.session() {
            return Err(ReqError::NotConnected);
        }
        let (reply, rx) = oneshot::channel();
        self.requests.send(Request { msg, session, gate, reply }).await.map_err(|_| ReqError::NotConnected)?;
        rx.await.unwrap_or(Err(ReqError::Unknown))
    }

    /// Açılınca durmuş bağlantı da sıfırdan denenir. Kapatma bekleyen devralma isteğini siler.
    pub fn set_enabled(&self, on: bool) {
        let _ = self.control.send(Control::Enable(on));
    }

    /// Kullanıcı "buraya geçilsin" dedi: yalnızca bir sonraki girişte geçerli.
    pub fn takeover(&self) {
        let n = self.counters.takeover_clicks.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.control.send(Control::Takeover(n));
    }

    pub fn retry_now(&self) {
        let _ = self.control.send(Control::RetryNow);
    }

    pub fn reconnect(&self) {
        let _ = self.control.send(Control::Reconnect);
    }

    pub fn shutdown(&self) {
        let _ = self.control.send(Control::Shutdown);
    }
}

/// Bağlantı görevini hazırlar. Dönen gelecek (future) çağıranın çalışma zamanında
/// çalıştırılmalıdır (Tauri'de `tauri::async_runtime::spawn`). `events` için önerilen
/// kapasite [`EVENT_QUEUE`]; üst katman olayları hızlı tüketmelidir (bkz. modül belgesi).
pub fn new(store: Shared, cfg: Config, events: mpsc::Sender<Inbound>) -> (ClientHandle, impl Future<Output = ()>) {
    let (control_tx, control) = mpsc::unbounded_channel();
    let (requests_tx, requests) = mpsc::channel(REQUEST_QUEUE);
    let counters = Arc::new(Counters::default());
    // Bağlantı kapalı başlıyorsa ilk durum da kapalı: arayüz bir an bile "bağlanıyor" görmesin.
    let (status_tx, status) = watch::channel(if cfg.enabled { Status::Connecting } else { Status::Off });
    let backoff = Backoff::new(cfg.timing.backoff_min, cfg.timing.backoff_max);
    let ctl = Ctl {
        store,
        status: status_tx,
        enabled: cfg.enabled,
        cfg,
        events,
        counters: counters.clone(),
        stop: None,
        takeover_wanted: 0,
        takeover_used: 0,
        backoff,
        next_rid: 0,
        sessions: 0,
        pace: Pace::new(),
    };
    (ClientHandle { control: control_tx, requests: requests_tx, counters, status }, ctl.run(Inbox { control, requests }))
}

enum Outcome {
    Shutdown,
    Stop(Stop),
    /// Hemen yeniden değerlendir (kapatıldı, kayıttan girişe geçildi).
    Again,
    /// Geçici kopma. `session`: kurulmuş oturumun süresi.
    Lost { reason: String, session: Option<Duration> },
}

fn lost(reason: impl Into<String>) -> Outcome {
    Outcome::Lost { reason: reason.into(), session: None }
}

struct Plan {
    target: Target,
    addr: ServerAddr,
    account: Id,
    cert: Cert,
    device: SigningKey,
    register: Option<Register>,
}

type Pending = HashMap<u32, (oneshot::Sender<Result<Server, ReqError>>, Instant)>;

struct Ctl {
    store: Shared,
    cfg: Config,
    events: mpsc::Sender<Inbound>,
    status: watch::Sender<Status>,
    counters: Arc<Counters>,
    enabled: bool,
    stop: Option<Stop>,
    /// En son alınan devralma tıklaması ve tüketilmiş sayılan son tıklama; ilki büyükse bir
    /// sonraki giriş devralma ister.
    takeover_wanted: u64,
    takeover_used: u64,
    backoff: Backoff,
    next_rid: u32,
    /// Son kurulan oturumun numarası (süreç boyunca tekil).
    sessions: u64,
    pace: Pace,
}

impl Ctl {
    /// Olayı kuyruğa koyar; asla beklemez. Kuyruk doluysa `false` (üst katman yetişemiyor).
    fn emit(&self, e: Inbound) -> bool {
        self.events.try_send(e).is_ok()
    }

    /// Durum: `watch` kanalında her zaman güncellenir; olay kuyruğu doluysa oradaki bildirim düşer.
    fn status(&self, s: Status) {
        self.status.send_replace(s.clone());
        let _ = self.emit(Inbound::Status(s));
    }

    fn takeover_pending(&self) -> bool {
        self.takeover_wanted > self.takeover_used
    }

    /// Şimdiye kadarki bütün tıklamaları (kanalda bekleyenler dahil) tüketilmiş say.
    fn drop_takeover(&mut self) {
        self.takeover_used = self.counters.takeover_clicks.load(Ordering::SeqCst).max(self.takeover_wanted);
    }

    fn disable(&mut self) {
        self.enabled = false;
        self.drop_takeover();
    }

    async fn run(mut self, mut inbox: Inbox) {
        loop {
            if !self.enabled {
                self.status(Status::Off);
                if !self.idle(&mut inbox, None).await {
                    return;
                }
                continue;
            }
            if let Some(stop) = self.stop.clone() {
                self.status(Status::Stopped(stop));
                if !self.idle(&mut inbox, None).await {
                    return;
                }
                continue;
            }
            self.status(Status::Connecting);
            match self.attempt(&mut inbox).await {
                Outcome::Shutdown => return,
                Outcome::Stop(s) => self.stop = Some(s),
                Outcome::Again => {}
                Outcome::Lost { reason, session } => {
                    if session.is_some_and(|d| d >= self.cfg.timing.stable) {
                        self.backoff.reset();
                    }
                    let wait = self.backoff.next();
                    self.status(Status::Waiting { retry_in: wait, reason });
                    if !self.idle(&mut inbox, Some(wait)).await {
                        return;
                    }
                }
            }
        }
    }

    /// Bağlı değilken komutları işler. `wait` dolunca ya da durumu değiştiren bir komut
    /// gelince `true`; kapanışta `false`.
    async fn idle(&mut self, inbox: &mut Inbox, wait: Option<Duration>) -> bool {
        let deadline = wait.map(|w| tokio::time::Instant::now() + w);
        loop {
            let cmd = match deadline {
                Some(d) => match tokio::time::timeout_at(d, inbox.recv(true)).await {
                    Ok(c) => c,
                    Err(_) => return true,
                },
                None => inbox.recv(true).await,
            };
            match cmd {
                None | Some(Cmd::Control(Control::Shutdown)) => return false,
                Some(Cmd::Request(r)) => {
                    let _ = r.reply.send(Err(ReqError::NotConnected));
                }
                Some(Cmd::Control(Control::Enable(true))) => {
                    self.enabled = true;
                    self.stop = None;
                    self.backoff.reset();
                    return true;
                }
                Some(Cmd::Control(Control::Enable(false))) => {
                    self.disable();
                    return true;
                }
                // Kapalıyken devralma anlamsız: saklanmaz.
                Some(Cmd::Control(Control::Takeover(n))) if !self.enabled => self.takeover_used = self.takeover_used.max(n),
                Some(Cmd::Control(Control::Takeover(n))) => {
                    if n > self.takeover_used {
                        self.takeover_wanted = self.takeover_wanted.max(n);
                        self.stop = None;
                        return true;
                    }
                }
                Some(Cmd::Control(Control::RetryNow)) => {
                    self.stop = None;
                    return true;
                }
                Some(Cmd::Control(Control::Reconnect)) => {
                    if self.enabled {
                        self.stop = None;
                        self.backoff.reset();
                        return true;
                    }
                }
            }
        }
    }

    /// Bağlantı kurulurken gelen komutlar: istekler hemen `NotConnected`, kapatma ve
    /// kapanış denemeyi keser, devralma bir sonraki girişe saklanır.
    async fn guard<F: Future>(&mut self, inbox: &mut Inbox, fut: F) -> Result<F::Output, Outcome> {
        tokio::pin!(fut);
        loop {
            tokio::select! {
                out = &mut fut => return Ok(out),
                c = inbox.recv(true) => match c {
                    None | Some(Cmd::Control(Control::Shutdown)) => return Err(Outcome::Shutdown),
                    Some(Cmd::Control(Control::Enable(false))) => {
                        self.disable();
                        return Err(Outcome::Again);
                    }
                    Some(Cmd::Control(Control::Reconnect)) => return Err(Outcome::Again),
                    Some(Cmd::Control(Control::Enable(true) | Control::RetryNow)) => {}
                    Some(Cmd::Control(Control::Takeover(n))) => self.takeover_wanted = self.takeover_wanted.max(n),
                    Some(Cmd::Request(r)) => {
                        let _ = r.reply.send(Err(ReqError::NotConnected));
                    }
                },
            }
        }
    }

    fn plan(&self) -> Result<Plan, Stop> {
        let st = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let a = st.account().ok_or(Stop::NoAccount)?;
        let addr = a.server_addr().ok_or_else(|| Stop::Local("server address".into()))?;
        let cert = Cert::parse(&a.cert).map_err(|e| Stop::Local(format!("certificate: {e}")))?;
        let device = SigningKey::from_bytes(a.device_secret.bytes());
        let register = a.pending_register.as_ref().map(|p| {
            let s = InviteSecret::from_bytes(*p.secret.bytes());
            let bind = p.inviter.map(|inviter| {
                bind::tag(
                    &s.bind_key(),
                    &BindInput {
                        addr: &addr,
                        invite_id: &s.invite_id(),
                        inviter: &inviter,
                        redeemer: &a.account,
                        redeemer_cert_digest: &cert.digest(),
                        redeemer_profile_digest: &keys::sha256(&a.profile),
                    },
                )
            });
            Register { token: s.token(), profile: a.profile.clone(), bind }
        });
        let target = self.cfg.target.clone().unwrap_or_else(|| Target::for_server(&addr));
        Ok(Plan { target, addr, account: a.account, cert, device, register })
    }

    async fn attempt(&mut self, inbox: &mut Inbox) -> Outcome {
        let t = self.cfg.timing.clone();
        let plan = match self.plan() {
            Ok(p) => p,
            Err(s) => return Outcome::Stop(s),
        };
        let mut ws = match self.guard(inbox, tokio::time::timeout(t.connect, connect(&plan.target))).await {
            Err(o) => return o,
            Ok(Err(_)) => return lost("connect timed out"),
            Ok(Ok(Err(e))) => return lost(e),
            Ok(Ok(Ok(ws))) => ws,
        };
        let hello = match self.guard(inbox, read_server(&mut ws, t.hello)).await {
            Err(o) => return o,
            Ok(Err(e)) => return lost(e),
            Ok(Ok(m)) => m,
        };
        let Server::Hello { versions, nonce } = hello else { return lost("expected hello") };
        if !versions.contains(&PROTOCOL_VERSION) {
            return Outcome::Stop(Stop::Version);
        }
        let registering = plan.register.is_some();
        let body = AuthBody {
            v: PROTOCOL_VERSION,
            op: if registering { AuthOp::Register } else { AuthOp::Login },
            session: self.cfg.session,
            takeover: self.takeover_pending(),
            register: plan.register.clone(),
        };
        let body = match serde_json::to_vec(&body) {
            Ok(b) => b,
            Err(e) => return Outcome::Stop(Stop::Local(e.to_string())),
        };
        let sig = match sign::sign_auth(&plan.device, &plan.cert, &plan.addr, &nonce, &body) {
            Ok(s) => s,
            Err(e) => return Outcome::Stop(Stop::Local(e.to_string())),
        };
        let auth = Client::Auth { cert: plan.cert.raw().to_vec(), body, sig };
        let reply = match self.guard(inbox, send(&mut ws, &auth, None, t.request)).await {
            Err(o) => Err(o),
            Ok(Err(e)) => Err(lost(e)),
            Ok(Ok(())) => match self.guard(inbox, read_server(&mut ws, t.auth)).await {
                Err(o) => Err(o),
                Ok(Err(e)) => Err(lost(e)),
                Ok(Ok(m)) => Ok(m),
            },
        };
        // Auth gönderildiyse bu ana kadarki bütün devralma tıklamaları (çift tıklama, kanalda
        // hâlâ bekleyenler dahil) tüketilmiştir: istek bu girişte kullanıldı ya da düştü.
        self.drop_takeover();
        let reply = match reply {
            Ok(m) => m,
            Err(o) => return o,
        };
        match reply {
            Server::Ready(ready) => {
                if registering && !self.finish_register(&plan.account) {
                    // Kayıt sunucuda oldu ama dosyaya yazılamadı; bir sonraki denemede yinelenen
                    // kayıt `account-exists` alır ve girişe geçer.
                    return Outcome::Stop(Stop::Local("could not save the account file".into()));
                }
                // Oturum `ready` üst katmana ulaşmadan açılır: `ready`'yi alan katman hemen istek
                // gönderebilmeli. Önceki bağlantı sırasında sıraya girip gönderilmemiş istekler bu
                // oturuma ait değil.
                self.sessions = SESSION_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
                inbox.reject_queued();
                self.counters.online.store(self.sessions, Ordering::SeqCst);
                if !self.emit(Inbound::Ready { ready, registered: registering, session: self.sessions }) {
                    self.counters.online.store(0, Ordering::SeqCst);
                    inbox.reject_queued();
                    return lost("event queue full");
                }
                self.status(Status::Online);
                self.session(ws, inbox).await
            }
            Server::Busy => Outcome::Stop(Stop::Busy),
            Server::Error { code, cert, .. } => self.auth_error(code, cert, registering, &plan.account),
            _ => lost("unexpected answer to auth"),
        }
    }

    /// Kayıt onaylandı: bekleyen kaydı dosyadan siler. Yazılamazsa `false`.
    fn finish_register(&self, account: &Id) -> bool {
        let mut st = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        if st.account().is_none_or(|a| &a.account != account) {
            return false;
        }
        st.update(|a| {
            a.pending_register = None;
            Ok::<_, ()>(())
        })
        .is_ok()
    }

    fn auth_error(&self, code: ErrorCode, cert: Option<Vec<u8>>, registering: bool, account: &Id) -> Outcome {
        use ErrorCode::*;
        match code {
            // Hesap kimliğine ait sertifikayı yalnızca ana anahtarın sahibi üretebilir: hesap
            // bizimdir. Bekleyen kayıt, hesap açılırken yeni üretilen tohuma aittir; aynı
            // tohumla iki ayrı davet olamaz (klasör kayıt bitmeden kopyalandıysa iki kopyada da
            // aynı davet durur). Yani önceki kayıt cevabı kaybolmuştur: girişe geç.
            AccountExists if registering => {
                if self.finish_register(account) {
                    Outcome::Again
                } else {
                    Outcome::Stop(Stop::Local("could not save the account file".into()))
                }
            }
            InviteInvalid | InviteExpired | InviteUsed | InviteKind | Limit | NoRights if registering => {
                Outcome::Stop(Stop::RegisterFailed(code))
            }
            UnknownAccount => Outcome::Stop(Stop::UnknownAccount),
            StaleCert => Outcome::Stop(Stop::StaleCert { server_cert: cert }),
            CertConflict => Outcome::Stop(Stop::CertConflict { server_cert: cert }),
            Unauthorized => Outcome::Stop(Stop::Unauthorized),
            Version => Outcome::Stop(Stop::Version),
            Profile => Outcome::Stop(Stop::Profile),
            BadRequest => Outcome::Stop(Stop::Local("server rejected the request format".into())),
            _ => lost(format!("server error: {code:?}")),
        }
    }

    async fn session(&mut self, mut ws: Ws, inbox: &mut Inbox) -> Outcome {
        let t = self.cfg.timing.clone();
        let started = Instant::now();
        let session = self.sessions;
        self.pace = Pace::new();
        let mut pending: Pending = HashMap::new();
        // Hız sınırı yüzünden bekleyen tek istek: (istek, çerçeve, rid, gönderim anı). Beklerken
        // gelen çerçeveler, zamanlayıcı ve kullanıcı eylemleri işlenir; yeni istek alınmaz.
        let mut held: Option<(Request, String, u32, tokio::time::Instant)> = None;
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        let mut last_frame = Instant::now();
        let outcome = loop {
            let held_at = held.as_ref().map(|h| h.3);
            tokio::select! {
                frame = ws.next() => {
                    last_frame = Instant::now();
                    match frame {
                        Some(Ok(Message::Text(text))) => match wire::parse_server(text.as_str()) {
                            Ok(Parsed::Msg { msg, .. }) => {
                                if let Some(o) = self.on_message(msg, &mut pending) {
                                    break o;
                                }
                            }
                            Ok(Parsed::Unknown) => {}
                            Err(e) => break lost(format!("bad frame from server: {e}")),
                        },
                        Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                        Some(Ok(Message::Binary(_))) => break lost("binary frame from server"),
                        Some(Ok(Message::Close(_))) | None => break lost("connection closed"),
                        Some(Err(e)) => break lost(e.to_string()),
                    }
                }
                _ = sleep_until_opt(held_at), if held_at.is_some() => {
                    let (req, text, rid, _) = held.take().expect("checked");
                    #[cfg(test)]
                    self.counters.paced.fetch_add(1, Ordering::SeqCst);
                    if let Err(o) = self.dispatch(&mut ws, inbox, req, text, rid, &mut pending, t.request).await {
                        break o;
                    }
                }
                c = inbox.recv(pending.len() < MAX_IN_FLIGHT && held.is_none()) => match c {
                    None | Some(Cmd::Control(Control::Shutdown)) => break Outcome::Shutdown,
                    Some(Cmd::Control(Control::Enable(false))) => {
                        self.disable();
                        break Outcome::Again;
                    }
                    // Zaten bağlı: devralma tıklaması tüketilir (saklanmaz).
                    Some(Cmd::Control(Control::Takeover(n))) => self.takeover_used = self.takeover_used.max(n),
                    Some(Cmd::Control(Control::Reconnect)) => break Outcome::Again,
                    Some(Cmd::Control(Control::Enable(true) | Control::RetryNow)) => {}
                    Some(Cmd::Request(Request { reply, session: s, .. })) if s != session => {
                        let _ = reply.send(Err(ReqError::NotConnected));
                    }
                    Some(Cmd::Request(req)) => {
                        self.next_rid = self.next_rid.wrapping_add(1).max(1);
                        let rid = self.next_rid;
                        let text = match frame(&req.msg, Some(rid)) {
                            Ok(t) => t,
                            Err(e) => {
                                let _ = req.reply.send(Err(ReqError::NotConnected));
                                break lost(e);
                            }
                        };
                        #[allow(unused_mut)]
                        let mut wait = self.pace.delay(text.len());
                        #[cfg(test)]
                        {
                            let forced = self.counters.force_wait_ms.swap(0, Ordering::SeqCst);
                            wait = wait.max(Duration::from_millis(forced));
                        }
                        if !wait.is_zero() {
                            #[cfg(test)]
                            self.counters.holding.fetch_add(1, Ordering::SeqCst);
                            held = Some((req, text, rid, tokio::time::Instant::now() + wait));
                        } else if let Err(o) = self.dispatch(&mut ws, inbox, req, text, rid, &mut pending, t.request).await {
                            break o;
                        }
                    }
                },
                _ = tick.tick() => {
                    #[cfg(test)]
                    if self.counters.release_held.swap(false, Ordering::SeqCst) {
                        if let Some(h) = held.as_mut() {
                            h.3 = tokio::time::Instant::now();
                        }
                    }
                    if last_frame.elapsed() >= t.idle {
                        break lost("no frames from server");
                    }
                    if pending.values().any(|(_, at)| at.elapsed() >= t.request) {
                        break lost("request timed out");
                    }
                }
            }
        };
        self.counters.online.store(0, Ordering::SeqCst);
        // Oturum sırasında verilip henüz okunmamış devralma tıklamaları da bir sonraki girişe taşınmaz.
        self.drop_takeover();
        for (_, (reply, _)) in pending.drain() {
            let _ = reply.send(Err(ReqError::Unknown));
        }
        if let Some((req, ..)) = held.take() {
            let _ = req.reply.send(Err(ReqError::NotConnected));
        }
        inbox.reject_queued();
        let _ = tokio::time::timeout(Duration::from_secs(1), ws.close(None)).await;
        match outcome {
            Outcome::Lost { reason, .. } => Outcome::Lost { reason, session: Some(started.elapsed()) },
            o => o,
        }
    }

    /// Hız beklemesi bitmiş isteği gönderir: önce kapı sorulur (hayırsa gönderilmez), sonra
    /// çerçeve yazılır ve istek cevap bekleyenlere eklenir.
    #[allow(clippy::too_many_arguments)]
    async fn dispatch(&mut self, ws: &mut Ws, inbox: &mut Inbox, req: Request, text: String, rid: u32, pending: &mut Pending, limit: Duration) -> Result<(), Outcome> {
        if req.gate.as_ref().is_some_and(|g| !g()) {
            let _ = req.reply.send(Err(ReqError::NotConnected));
            return Ok(());
        }
        match self.send_watching_control(ws, inbox, text, limit).await {
            Ok(()) => {
                pending.insert(rid, (req.reply, Instant::now()));
                Ok(())
            }
            Err(o) => {
                let _ = req.reply.send(Err(ReqError::Unknown));
                Err(o)
            }
        }
    }

    /// Hazır bir çerçeveyi gönderir. Gönderim sürerken (sunucu okumayı bırakmışsa en çok
    /// `limit`) kullanıcı eylemleri işlenir; yeni istekler kanalda bekler.
    async fn send_watching_control(&mut self, ws: &mut Ws, inbox: &mut Inbox, text: String, limit: Duration) -> Result<(), Outcome> {
        let fut = send_text(ws, text, limit);
        tokio::pin!(fut);
        loop {
            tokio::select! {
                r = &mut fut => return r.map_err(lost),
                c = inbox.control.recv() => match c {
                    None | Some(Control::Shutdown) => return Err(Outcome::Shutdown),
                    Some(Control::Enable(false)) => {
                        self.disable();
                        return Err(Outcome::Again);
                    }
                    Some(Control::Takeover(n)) => self.takeover_used = self.takeover_used.max(n),
                    Some(Control::Reconnect) => return Err(Outcome::Again),
                    Some(Control::Enable(true) | Control::RetryNow) => {}
                },
            }
        }
    }

    /// Oturumda gelen bir mesaj. Bağlantıyı bitirmesi gerekiyorsa sonucu döner.
    fn on_message(&mut self, msg: Server, pending: &mut Pending) -> Option<Outcome> {
        match msg {
            Server::Replaced { reason } => Some(Outcome::Stop(Stop::Replaced(reason))),
            Server::Hello { .. } | Server::Ready(_) | Server::Busy => Some(lost("unexpected message in session")),
            m => {
                if let Some(rid) = reply_rid(&m) {
                    // Bilinmeyen kimlikli cevap (eski ya da uydurma) yok sayılır.
                    if let Some((reply, _)) = pending.remove(&rid) {
                        let r = match m {
                            Server::Error { code, .. } => Err(ReqError::Rejected(code)),
                            other => Ok(other),
                        };
                        let _ = reply.send(r);
                    }
                    return None;
                }
                match m {
                    // İsteğe bağlı olmayan hata: sunucu ardından bağlantıyı kapatır.
                    Server::Error { .. } => None,
                    // Kimliksiz cevap türleri oturumda beklenmez.
                    Server::Ok { .. }
                    | Server::Cert { .. }
                    | Server::Deleted { .. }
                    | Server::InviteOk { .. }
                    | Server::MsgFail { .. }
                    | Server::Backup { .. } => None,
                    event => {
                        if self.emit(Inbound::Event(event)) { None } else { Some(lost("event queue full")) }
                    }
                }
            }
        }
    }
}

fn reply_rid(m: &Server) -> Option<u32> {
    match m {
        Server::Error { rid, .. }
        | Server::Ok { rid }
        | Server::Cert { rid, .. }
        | Server::Deleted { rid }
        | Server::InviteOk { rid, .. }
        | Server::MsgFail { rid, .. }
        | Server::Backup { rid, .. } => *rid,
        _ => None,
    }
}

async fn connect(t: &Target) -> Result<Ws, String> {
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(wire::limits::SERVER_FRAME))
        .max_frame_size(Some(wire::limits::SERVER_FRAME));
    let (ws, _) = tokio_tungstenite::connect_async_with_config(t.url.as_str(), Some(cfg), true).await.map_err(|e| e.to_string())?;
    Ok(ws)
}

async fn sleep_until_opt(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

fn frame(msg: &Client, rid: Option<u32>) -> Result<String, String> {
    let mut v = serde_json::to_value(msg).map_err(|e| e.to_string())?;
    if let Some(rid) = rid {
        v["rid"] = rid.into();
    }
    Ok(v.to_string())
}

async fn send(ws: &mut Ws, msg: &Client, rid: Option<u32>, limit: Duration) -> Result<(), String> {
    send_text(ws, frame(msg, rid)?, limit).await
}

async fn send_text(ws: &mut Ws, text: String, limit: Duration) -> Result<(), String> {
    match tokio::time::timeout(limit, ws.send(Message::Text(text.into()))).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err("send timed out".into()),
    }
}

/// Bilinen türde bir sonraki mesajı okur (ping/pong ve bilinmeyen türler atlanır).
async fn read_server(ws: &mut Ws, limit: Duration) -> Result<Server, String> {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let frame = tokio::time::timeout_at(deadline, ws.next()).await.map_err(|_| "server did not answer in time".to_string())?;
        match frame {
            Some(Ok(Message::Text(t))) => match wire::parse_server(t.as_str()).map_err(|e| format!("bad frame from server: {e}"))? {
                Parsed::Msg { msg, .. } => return Ok(msg),
                Parsed::Unknown => {}
            },
            Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
            Some(Ok(Message::Binary(_))) => return Err("binary frame from server".into()),
            Some(Ok(Message::Close(_))) | None => return Err("connection closed".into()),
            Some(Err(e)) => return Err(e.to_string()),
        }
    }
}

// ------------------------------------------------------------------ girişten önceki tek işler

#[derive(Debug, PartialEq, Eq)]
pub enum DeleteResult {
    Deleted,
    UnknownAccount,
}

/// Bağlanır, `hello`'yu okur, tek bir istek gönderir ve cevabını döner.
async fn one_shot(target: &Target, make: impl FnOnce([u8; 32]) -> Client) -> Result<Server, String> {
    let t = Timing::default();
    let mut ws = tokio::time::timeout(t.connect, connect(target)).await.map_err(|_| "connect timed out".to_string())??;
    let Server::Hello { nonce, .. } = read_server(&mut ws, t.hello).await? else { return Err("expected hello".into()) };
    send(&mut ws, &make(nonce), Some(1), t.request).await?;
    let r = read_server(&mut ws, t.auth).await;
    let _ = tokio::time::timeout(Duration::from_secs(1), ws.close(None)).await;
    r
}

/// Kurtarmanın ilk adımı: sunucunun hesap için tuttuğu en yeni sertifika (doğrulanmamış;
/// çağıran ana anahtarla doğrular).
pub async fn fetch_cert(target: &Target, account: &Id) -> Result<Option<Vec<u8>>, String> {
    match one_shot(target, |_| Client::CertGet { account: *account }).await? {
        Server::Cert { account: a, cert, .. } if &a == account => Ok(cert),
        Server::Error { code, .. } => Err(format!("server error: {code:?}")),
        _ => Err("unexpected answer".into()),
    }
}

/// Hesabı sunucudan siler (ana anahtar imzasıyla).
pub async fn delete_account(target: &Target, addr: &ServerAddr, master: &SigningKey) -> Result<DeleteResult, String> {
    let account = master.verifying_key().to_bytes();
    match one_shot(target, |nonce| Client::Delete { account, sig: sign::sign_delete(master, addr, &nonce) }).await? {
        Server::Deleted { .. } => Ok(DeleteResult::Deleted),
        Server::Error { code: ErrorCode::UnknownAccount, .. } => Ok(DeleteResult::UnknownAccount),
        Server::Error { code, .. } => Err(format!("server error: {code:?}")),
        _ => Err("unexpected answer".into()),
    }
}

// ------------------------------------------------------------------ bekleme süresi

/// En kısadan (1 sn) en uzuna (60 sn) ikiye katlanan, ±%20 rastgele sapmalı (üst sınırı aşmayan) bekleme.
struct Backoff {
    min: Duration,
    max: Duration,
    next: Duration,
}

impl Backoff {
    fn new(min: Duration, max: Duration) -> Self {
        Backoff { min, max, next: min }
    }

    fn reset(&mut self) {
        self.next = self.min;
    }

    fn next(&mut self) -> Duration {
        let base = self.next;
        self.next = (self.next * 2).min(self.max);
        let r = keys::random::<2>().map(u16::from_le_bytes).unwrap_or(32768);
        // 0,8 .. 1,2 katı
        let factor = 0.8 + 0.4 * (r as f64 / u16::MAX as f64);
        base.mul_f64(factor).min(self.max)
    }
}

#[cfg(test)]
mod tests;
