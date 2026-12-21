//! Hesap akışları (UYELIK §3–§7): hesap açma, davet, kanıt doğrulama, arkadaş kodu, ad
//! değiştirme, arkadaş çıkarma, liste yedeği, kurtarma, silme, oda bildirimi ve tek tıkla katılma. Arayüz (3e) yalnızca bu
//! katmanı çağırır; Tauri türü içermez.
//!
//! Kurallar:
//! - **Önce disk, sonra ağ.** Sunucuya gidecek her şey önce hesap dosyasına yazılır; yazma
//!   başarısızsa gönderilmez. Kabul edilen kanıtın `proof-ack`'i ancak kişi sunucuda arkadaş
//!   olarak listelendikten sonra gider.
//! - **Yerel liste esastır.** Sunucudan gelen hiçbir şey listeye kişi ekleyemez; tek yol, bu
//!   dosyada duran bir davet sırrıyla doğrulanan kanıttır (friends.rs) ya da kullanıcının
//!   yapıştırdığı arkadaş kodunun kesin başarısı.
//! - **Tek eşitleyici.** Sunucudaki arkadaş listesi, kanıt onayları, davet iptalleri, kendi
//!   profilim, yedek okuma ve arkadaş kodu kullanımı tek bir görevden, sırayla ve her adımda
//!   dosyanın O ANKİ hâline bakılarak gönderilir ([`sync_loop`]). Böylece eski bir plan yeni bir
//!   kullanıcı işlemini geri alamaz (ör. çıkarılan kişiyi yeniden ekleyemez).
//! - **Oturuma bağlılık.** Bağlantı katmanı `ready`'yi oturum numarasıyla verir. `ready` işlenirken
//!   eşitleme durumu ve `synced` (işlenmiş oturum) depo kilidi altında birlikte değişir; davet
//!   sırrı yazan ve bekleyen işlem kaydeden kullanıcı işlemleri de aynı kilit altında karar verir.
//!   Böylece işlenmemiş eski bir `ready` yeni bir sırrı silemez, yeni bir işlem kaybolmaz.
//! - **Hesap yaşam döngüsü işlemleri** (açma, yeniden kayıt, kurtarma, geri yükleme, silme,
//!   bilgisayar sorusu) birbirini dışlar.
//! - Olay işleyici ağ cevabı beklemez (bağlantı katmanının olay kuyruğu dolarsa bağlantı düşer).
//! - Kilit sırası: önce depo, sonra `live`, en son `joins`; sonrakiler tutulurken öncekiler kilitlenmez.
//! - **Katılma** (UYELIK §6): durum makinesi [`join`] modülündedir. Her geçiş [`Inner::with_joins`]
//!   ile depo → live → joins kilitleri altında yapılır: süren her denemenin karşı tarafı o an hâlâ
//!   onaylı ve denemenin açıldığı sertifikayla sabitlenmiş arkadaş mı, deneme şu anki sunucu
//!   oturumunda mı açıldı diye yeniden denetlenir (değilse deneme biter), geçiş uygulanır
//!   ve çıktılar kilitler bırakılmadan yayımlanır: olaylar bildirim kanalına, mesajlar sınırlı
//!   gönderim sırasına (ikisi de beklemez; olaylar geçiş sırasıyla görülür).
//!   Gelen mesaj yalnızca sabitlenmiş sertifikayla doğrulanırsa ve doğrulamadan sonra o sertifika
//!   hâlâ geçerliyse işlenir; sunucunun mesajla verdiği sertifika kullanılmaz. Gönderim sırası
//!   mesajı ancak üretildiği oturumda ve hesapla, denemeye bağlıysa deneme hâlâ sürüyorken gönderir;
//!   bu son denetim bağlantı katmanında, hız beklemesinden sonra, çerçeve yazılmadan hemen önce
//!   yapılır (`client::Gate`). Oturum numaraları süreç boyunca tekildir.
//!
//! Kötü sunucu boş klasöre kurtarmada eski (ama geçerli) bir sertifika ya da eski bir liste
//! yedeği verebilir; bunu bağımsız bir kaynak olmadan saptamak mümkün değil (UYELIK §2). Arayüz
//! yedeğin tarihini gösterir ve geri yüklemeyi kullanıcıya bırakır.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::code::{self, CodeKind, InviteCode, Inviter};
use alp_protocol::keys::{self, InviteSecret, Seed};
use alp_protocol::profile::Profile;
use alp_protocol::recovery;
use alp_protocol::sign::{self, Sig};
use alp_protocol::wire::{self, Client, ErrorCode, FriendInfo, InviteStatus, Ready, RoomInfo, Server};
use ed25519_dalek::SigningKey;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

use super::client::{self, ClientHandle, Config, Inbound, ReqError, Status, Stop, Target, Timing};
use super::friends::{self, ProofResult, Restored};
use super::join::{self, End, JoinError, Joins, Key, Out, Report};
use super::machine;
use super::store::{
    AccountFile, Friend, Id, InviteKind, LockReason, MAX_FRIENDS, Machines, OwnInvite, PendingRedeem, PendingRegister, SCHEMA,
    Secret, State, Store, StoreError,
};

pub struct Options {
    /// Bu bilgisayarın MachineGuid'i; okunamadıysa `None` (her açılışta sorulur).
    pub machine_id: Option<String>,
    /// "Sunucuya bağlan" ayarı.
    pub connect: bool,
    /// `None`: hesaptaki adresten `wss://<adres>/ws` (testte yerel sunucu).
    pub target: Option<Target>,
    pub timing: Timing,
    /// Art arda liste değişiklikleri tek yedekte toplansın diye bekleme.
    pub backup_delay: Duration,
    /// Sunucunun geçici hatasından (`rate-limited`, `internal`) sonra yeniden deneme beklemesi.
    pub retry_delay: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            machine_id: None,
            connect: true,
            target: None,
            timing: Timing::default(),
            backup_delay: Duration::from_secs(2),
            retry_delay: Duration::from_secs(2),
        }
    }
}

/// Bir eşitleme adımı geçici hatada en çok bu kadar yeniden denenir; sonra bir sonraki girişe kalır.
const MAX_RETRIES: u32 = 5;
/// Kurtarmada yeni anahtarla girişin sonucu en çok bu kadar beklenir.
const RENEW_WAIT: Duration = Duration::from_secs(20);

/// Arayüze giden bildirimler. `Changed` gelince arayüz [`Flows::view`] ile yeniden okur.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    Status(Status),
    Changed,
    /// Hesap bu bilgisayarda bilinmiyor: "Burada kullanılsın mı?" ([`Flows::answer_machine`]).
    MachineQuestion,
    /// Hesap sunucuya kaydedildi.
    Registered,
    /// Biri davetini kullandı; kanıt doğrulandı ve kişi listeye eklendi.
    FriendAdded { account: Id, nick: String },
    /// Davet kanıtı doğrulanamadı: sunucu kimliği, sertifikayı ya da adı değiştirmiş olabilir.
    ProofRejected { reason: String },
    /// Sırrı bu kopyada olmayan bir davetin kanıtı geldi; kimse eklenmedi.
    ProofUnverifiable,
    /// Bir arkadaş için kaydedilenle aynı nesilde başka bir anahtar geldi (reddedildi).
    CertConflict { account: Id },
    /// Arkadaş kodu kesin olarak kabul edildi: davet eden listeye eklendi.
    RedeemDone { inviter: Id },
    /// Arkadaş kodu kesin olarak reddedildi (kullanılmış, iptal edilmiş, süresi dolmuş...).
    RedeemFailed { inviter: Id, code: ErrorCode },
    /// Kurtarmadan sonra sunucudaki liste yedeğinin durumu ([`Flows::finish_restore`]).
    Backup(BackupState),
    /// Tek tıkla katılma olayı. `nick`: sahibin olaylarında (soru, teklif) arkadaşın listedeki adı.
    Join { event: join::Event, nick: Option<String> },
    Error(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupState {
    /// `id`: geri yükleme bu yedek için onaylanır ([`Flows::finish_restore`]).
    Found { id: u64, updated: u64, friends: usize },
    Missing,
    Invalid(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlowError {
    NoAccount,
    AccountExists,
    Locked(LockReason),
    /// Kod okunamadı (bozuk, eksik kopyalanmış, bilinmeyen önek).
    Code(alp_protocol::Error),
    /// Kod bu iş için değil; yapıştırılan kodun türü (arayüz doğru yeri söyler).
    WrongKind(CodeKind),
    WrongServer,
    OwnCode,
    /// Kurtarma kodu bu klasördeki hesaba ait değil.
    WrongAccount,
    Nick,
    /// Önceki işlem bitmedi (bekleyen kayıt ya da arkadaş kodu, süren hesap işlemi).
    Busy,
    NotFound,
    NotConnected,
    /// Gönderildi ama sonucu bilinmiyor.
    Unknown,
    Rejected(ErrorCode),
    Network(String),
    Store(String),
    Internal(String),
    Join(JoinFail),
}

/// Tek tıkla katılma komutlarının hataları.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JoinFail {
    /// Arkadaş şu an katılınabilir bir odada değil (ya da çevrimdışı, karşılıklı değil, onaysız).
    NotInRoom,
    /// Deneme bitti ya da hiç olmadı.
    NoAttempt,
    /// Deneme bu işi beklemiyor.
    WrongState,
    /// Oda sahibiyken başka odaya katılınamaz.
    Hosting,
}

fn join_err(e: JoinError) -> FlowError {
    match e {
        JoinError::NoAttempt => FlowError::Join(JoinFail::NoAttempt),
        JoinError::WrongState => FlowError::Join(JoinFail::WrongState),
        JoinError::Hosting => FlowError::Join(JoinFail::Hosting),
        JoinError::Random => FlowError::Internal("random source failed".into()),
    }
}

fn store_err(e: StoreError) -> FlowError {
    match e {
        StoreError::NoAccount => FlowError::NoAccount,
        StoreError::Exists => FlowError::AccountExists,
        StoreError::Locked(r) => FlowError::Locked(r),
        StoreError::Io(s) => FlowError::Store(s),
    }
}

fn internal(e: alp_protocol::Error) -> FlowError {
    FlowError::Internal(e.to_string())
}

/// Hesap açma önizlemesi: kullanıcı kurtarma kodunu sakladığını onaylayana kadar hiçbir şey
/// yazılmaz. Onay, bu taslağın `id`'siyle verilir.
pub struct DraftView {
    pub id: u64,
    pub server: String,
    /// Davet eden (kimlik, koddaki doğrulanmamış ad); yöneticinin ilk davetinde yok.
    pub inviter: Option<(Id, String)>,
    pub expires: u64,
    pub nick: String,
    pub recovery_code: Zeroizing<String>,
}

impl std::fmt::Debug for DraftView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DraftView").field("id", &self.id).field("server", &self.server).field("nick", &self.nick).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecoverOutcome {
    /// Yeni anahtarla giriş yapıldı.
    Online,
    /// Yeni anahtar kaydedildi; giriş henüz olmadı (bağlantı kapalı, ağ yok ya da başka bir durma).
    Saved(Status),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreChoice {
    /// Yedekteki kişiler onaylı gelir.
    Restore,
    /// "Klasörüm başkasının eline geçmiş olabilir": kişiler tek tek onaylanana kadar etkin değil.
    RestoreUnconfirmed,
    Skip,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccountState {
    None,
    Locked(LockReason),
    MachineQuestion,
    Ready,
}

/// Sunucunun bildirdiği, yalnızca bellekte tutulan durum.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Presence {
    pub mutual: bool,
    pub online: bool,
    pub room: Option<RoomInfo>,
    pub gone: bool,
}

impl From<&FriendInfo> for Presence {
    fn from(f: &FriendInfo) -> Self {
        Presence { mutual: f.mutual, online: f.online, room: f.room.clone(), gone: f.gone }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FriendView {
    pub account: Id,
    pub nick: String,
    /// Ad imzalı bir profilden geldi (yoksa yalnızca koddaki önizleme).
    pub verified: bool,
    pub confirmed: bool,
    pub generation: u32,
    pub presence: Presence,
    pub conflict: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteView {
    pub id: Id,
    pub kind: InviteKind,
    pub expires: u64,
}

#[derive(Debug, Clone)]
pub struct View {
    pub state: AccountState,
    pub status: Status,
    pub server: Option<String>,
    pub account: Option<Id>,
    pub nick: Option<String>,
    pub generation: u32,
    pub registered: bool,
    pub admin: bool,
    /// Bağlanılmadıysa `None`; `Some(None)` sınırsız (yönetici).
    pub rights: Option<Option<u32>>,
    /// "Sunucuya bağlan" ayarının akıştaki değeri.
    pub connect: bool,
    pub restore_pending: bool,
    pub backup: Option<BackupState>,
    /// Sonucu beklenen arkadaş kodu: davet eden ve koddaki (doğrulanmamış) adı.
    pub redeem_pending: Option<(Id, String)>,
    pub friends: Vec<FriendView>,
    pub invites: Vec<InviteView>,
}

/// Bir oturumun eşitleme durumu; `ready` ile baştan kurulur.
#[derive(Default)]
struct Sync {
    session: u64,
    /// Sunucunun benim listemde saydığı hesaplar (girişte bildirilen, sonra kendi isteklerimle güncellenen).
    listed: HashSet<Id>,
    /// Onaylanacak kanıtlar: davet ve (kabul edildiyse) önce sunucuda listelenmesi gereken kişi.
    acks: Vec<(Id, Option<Id>)>,
    cancels: Vec<Id>,
    profile: bool,
    backup_get: bool,
    redeem: bool,
    /// Bu oturumda reddedilen arkadaş bildirimleri (sınır dolu vb.): bir yer açılana kadar
    /// yeniden denenmez; kabul edilmiş kanıtın onayı da beklemede kalır.
    refused: HashSet<Id>,
    /// Sunucuda artık olmayan hesaplar: bildirilemez, kanıt onayı beklemez.
    gone: HashSet<Id>,
}

struct FoundBackup {
    state: BackupState,
    restored: Option<Restored>,
}

#[derive(Default)]
struct Live {
    machine_question: bool,
    rights: Option<Option<u32>>,
    admin: bool,
    /// Yalnızca yerel listedeki kişiler ve bekleyen arkadaş kodunun davet edeni için.
    presence: HashMap<Id, Presence>,
    /// Bekleyen arkadaş kodunun davet edeni için sunucunun son bildirdiği bilgi (başarıda uygulanır).
    pending_info: Option<FriendInfo>,
    conflicts: HashSet<Id>,
    backup: Option<FoundBackup>,
    sync: Sync,
    /// Her yeni arkadaş kodu kullanımında artar: eski bir kullanımın geç gelen cevabı yenisine uygulanmaz.
    redeem_op: u64,
}

struct Running {
    handle: ClientHandle,
    client: JoinHandle<()>,
    pump: JoinHandle<()>,
    sync: JoinHandle<()>,
    backup: JoinHandle<()>,
    room: JoinHandle<()>,
}

/// Gönderim sırasındaki bir katılma mesajı.
struct Outgoing {
    session: u64,
    account: Id,
    to: Id,
    key: Option<Key>,
    body: Vec<u8>,
}

/// Gönderim sırasının sınırı; dolarsa denemeye bağlı mesajın denemesi biter.
const JOIN_SEND_QUEUE: usize = 64;

/// Geçişe verilen, kilitler altındaki bağlam.
struct JoinCtx<'a> {
    file: Option<&'a AccountFile>,
    live: &'a Live,
    session: u64,
}

/// Arkadaşın katılmada kullanılabilecek sabitlenmiş sertifikası: listede, onaylı, sertifikası
/// kayıtlı ve kaydın nesliyle aynı.
fn join_cert(a: &AccountFile, id: &Id) -> Option<Cert> {
    let f = a.friend(id).filter(|f| f.confirmed)?;
    let cert = Cert::parse(f.cert.as_deref()?).ok()?;
    (cert.account() == id && cert.generation() == f.generation).then_some(cert)
}

fn pin_of(c: &Cert) -> join::Pin {
    keys::sha256(c.raw())
}

#[cfg(test)]
#[derive(Default)]
pub struct Hooks {
    /// Eşitleyici hiçbir şey göndermez (kanıt yazıldıktan sonra çökmüş gibi).
    pub pause_sync: AtomicBool,
    /// `invite-ok` kaybolmuş gibi davran.
    pub lose_invite_ok: AtomicBool,
    /// Arkadaş kodu kullanımının cevabı kaybolmuş gibi davran (sunucu işler, uygulama bilmez).
    pub lose_redeem_reply: AtomicBool,
    /// Sıradaki bu kadar `friend-add` gönderilmeden geçici hata almış sayılır.
    pub fail_friend_add: std::sync::atomic::AtomicU32,
    /// Eşitleyicinin gönderdiği isteklerin sırası (ör. "add", "ack").
    pub log: Mutex<Vec<&'static str>>,
    /// Eşitleyicinin geçici hata sınırında bıraktığı oturum sayısı.
    pub gave_up: std::sync::atomic::AtomicU32,
    /// Gelen katılma mesajının imzası doğrulandıktan sonra, geçişten önce bir kez çağrılır (yarış testleri).
    pub after_verify: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Katılma gönderim sırası durur (kuyruktaki mesajlar bekler).
    pub pause_join_send: AtomicBool,
    /// Geçersiz olduğu için gönderilmeyen katılma mesajları (imzadan önceki denetim).
    pub join_dropped: AtomicU64,
    /// Bağlantı katmanındaki son kapının reddettiği katılma mesajları.
    pub gate_rejected: AtomicU64,
    /// Sıraya girmiş ama gönderimi henüz bitmemiş katılma mesajları (kanalda ya da işlenmekte).
    pub join_inflight: std::sync::atomic::AtomicUsize,
    /// İmzadan sonra, bağlantı katmanına verilmeden önce bir kez çağrılır.
    pub before_request: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Sıfır değilse gönderim sırası bu kadar mesajda dolu sayılır.
    pub join_queue_limit: std::sync::atomic::AtomicUsize,
}

struct Inner {
    store: client::Shared,
    opts: Options,
    session_id: [u8; 16],
    notices: mpsc::UnboundedSender<Notice>,
    running: Mutex<Option<Running>>,
    /// `ready`'si işlenmiş son oturumun numarası; yalnızca depo kilidi altında değişir.
    synced: AtomicU64,
    /// İşlenen son `ready`: (oturum, sunucudaki hesap nesli). Kurtarma, yeni neslin kabulünü bununla anlar.
    readies: watch::Sender<(u64, u32)>,
    live: Mutex<Live>,
    draft: Mutex<Option<(u64, Box<AccountFile>)>>,
    draft_seq: AtomicU64,
    backup_seq: AtomicU64,
    connect: AtomicBool,
    lifecycle: tokio::sync::Mutex<()>,
    sync_kick: Notify,
    backup_kick: Notify,
    joins: Mutex<Joins>,
    join_send: mpsc::Sender<Outgoing>,
    room_kick: Notify,
    #[cfg(test)]
    hooks: Hooks,
}

pub struct Flows {
    inner: Arc<Inner>,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn clean_nick(raw: &str) -> Result<String, FlowError> {
    let n = alp_protocol::nick::normalize(raw);
    alp_protocol::nick::validate(&n).map_err(|_| FlowError::Nick)?;
    Ok(n)
}

/// Koddan gelen davet eden: kimlik ve nesil koddan, ad yalnızca önizleme.
fn pinned(account: Id, generation: u32, nick: &str, now: u64) -> Friend {
    Friend { account, generation, cert: None, nick: nick.to_owned(), nick_version: None, added: now, confirmed: true }
}

fn own_nick(a: &AccountFile) -> Result<String, FlowError> {
    let addr = a.server_addr().ok_or(FlowError::Internal("server address".into()))?;
    let cert = Cert::parse(&a.cert).map_err(internal)?;
    Ok(Profile::parse(&a.profile, &cert, &addr).map_err(internal)?.nick().to_owned())
}

fn decode_invite(text: &str) -> Result<InviteCode, FlowError> {
    if let Some(k @ (CodeKind::Room | CodeKind::Recovery)) = code::detect(text) {
        return Err(FlowError::WrongKind(k));
    }
    code::decode(text).map_err(FlowError::Code)
}

fn busy<T>(_: T) -> FlowError {
    FlowError::Busy
}

/// Eşitleyicinin bir adımı.
enum Job {
    Add(Id),
    Remove(Id),
    Ack(Id),
    Cancel(Id),
    Profile(Vec<u8>),
    BackupGet,
    Redeem { msg: Client, secret: [u8; 16], inviter: Id, op: u64 },
}

impl Job {
    fn message(&self) -> Client {
        match self {
            Job::Add(id) => Client::FriendAdd { account: *id },
            Job::Remove(id) => Client::FriendRemove { account: *id },
            Job::Ack(id) => Client::ProofAck { invite: *id },
            Job::Cancel(id) => Client::InviteCancel { id: *id },
            Job::Profile(p) => Client::ProfileSet { profile: p.clone() },
            Job::BackupGet => Client::BackupGet,
            Job::Redeem { msg, .. } => msg.clone(),
        }
    }

    /// Yeniden deneme sayacı için: aynı adım mı?
    fn key(&self) -> (u8, Id) {
        match self {
            Job::Add(id) => (0, *id),
            Job::Remove(id) => (1, *id),
            Job::Ack(id) => (2, *id),
            Job::Cancel(id) => (3, *id),
            Job::Profile(_) => (4, [0; 32]),
            Job::BackupGet => (5, [0; 32]),
            Job::Redeem { inviter, .. } => (6, *inviter),
        }
    }

    #[cfg(test)]
    fn name(&self) -> &'static str {
        match self {
            Job::Add(_) => "add",
            Job::Remove(_) => "remove",
            Job::Ack(_) => "ack",
            Job::Cancel(_) => "cancel",
            Job::Profile(_) => "profile",
            Job::BackupGet => "backup-get",
            Job::Redeem { .. } => "redeem",
        }
    }
}

/// Bir adımdan sonra.
enum Next {
    Continue,
    /// Oturum bitti (ya da durum eskidi): bir sonraki `ready`'yi bekle.
    Stop,
}

impl Inner {
    fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn notify(&self, n: Notice) {
        let _ = self.notices.send(n);
    }

    fn joins(&self) -> MutexGuard<'_, Joins> {
        self.joins.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Bir katılma geçişi (bkz. modül belgesi). Depo, live ve joins kilitleri altında: önce süren
    /// denemelerin karşı tarafları yeniden denetlenir (çıkarılan, onayı kalkan ya da nesli değişen
    /// arkadaşın denemesi biter), sonra `f` uygulanır, çıktılar kilitler bırakılmadan kuyruğa girer.
    /// `f` ağ beklemez, depoya yazmaz.
    fn with_joins<R>(&self, f: impl FnOnce(&mut Joins, &JoinCtx, Instant, &mut Vec<Out>) -> R) -> R {
        let st = self.store();
        self.joins_under(&st, f)
    }

    /// [`Inner::with_joins`]; depo kilidi çağıran tarafından tutuluyor (ör. yazımdan hemen sonra).
    fn joins_under<R>(&self, st: &Store, f: impl FnOnce(&mut Joins, &JoinCtx, Instant, &mut Vec<Out>) -> R) -> R {
        let live = self.live();
        let mut j = self.joins();
        let file: Option<&AccountFile> = match st.state() {
            State::Ready(a) => Some(a),
            _ => None,
        };
        let now = Instant::now();
        let mut out = vec![];
        // `synced` yalnızca depo kilidi altında değişir: oturum geçişle tutarlıdır.
        let session = self.synced.load(Ordering::SeqCst);
        for (key, peer, pin, at) in j.attempts() {
            if !file.and_then(|a| join_cert(a, &peer)).is_some_and(|c| pin_of(&c) == pin) {
                j.end_key(key, End::FriendChanged, &mut out);
            } else if at != session {
                // Deneme başka bir sunucu oturumunda açıldı: mesajları o oturuma aitti.
                j.end_key(key, End::Unreachable, &mut out);
            }
        }
        let ctx = JoinCtx { file, live: &live, session };
        let r = f(&mut j, &ctx, now, &mut out);
        let account = file.map(|a| a.account);
        let mut queue: std::collections::VecDeque<Out> = out.into();
        while let Some(o) = queue.pop_front() {
            match o {
                Out::Event(event) => {
                    let nick = match &event {
                        join::Event::Ask { friend, .. } | join::Event::MakeOffer { friend, .. } => file.and_then(|a| a.friend(friend)).map(|f| f.nick.clone()),
                        _ => None,
                    };
                    self.notify(Notice::Join { event, nick });
                }
                Out::Send { to, key, body } => {
                    #[cfg(test)]
                    let limit = self.hooks.join_queue_limit.load(Ordering::SeqCst);
                    #[cfg(test)]
                    let account = if limit > 0 && self.hooks.join_inflight.load(Ordering::SeqCst) >= limit { None } else { account };
                    let queued = match account {
                        Some(account) if ctx.session != 0 => self.join_send.try_send(Outgoing { session: ctx.session, account, to, key, body }).is_ok(),
                        _ => false,
                    };
                    #[cfg(test)]
                    if queued {
                        self.hooks.join_inflight.fetch_add(1, Ordering::SeqCst);
                    }
                    // Gönderilemeyen bağlı mesajın denemesi biter; bitiş çıktıları da sırayla yayımlanır.
                    if let (false, Some(k)) = (queued, key) {
                        let mut more = vec![];
                        j.on_send_failed(k, now, &mut more);
                        queue.extend(more);
                    }
                }
            }
        }
        r
    }

    /// Bir arkadaşla süren denemeler biter (sunucunun gösterim bilgisine göre: artık karşılıklı ya
    /// da çevrimiçi değil). Yetki için değil, boşuna beklememek için.
    fn end_join_friend(&self, id: &Id) {
        self.with_joins(|j, _, _, out| j.end_friend(id, End::FriendChanged, out));
    }

    /// Gelen `MSG`: sabitlenmiş sertifikayla kilitsiz doğrulanır; geçiş, aynı sertifika hâlâ
    /// sabitliyse uygulanır (arada arkadaş çıkarıldıysa ya da anahtarı yenilendiyse düşer).
    fn on_msg(&self, from: Id, body: &[u8], sig: &Sig) {
        let ctx = self.read(|a| Some((join_cert(a, &from)?, a.server_addr()?, a.account)));
        let Ok(Some((cert, addr, me))) = ctx else { return };
        if sign::verify_msg(&cert, &addr, &me, body, sig).is_err() {
            return;
        }
        #[cfg(test)]
        if let Some(h) = self.hooks.after_verify.lock().unwrap().take() {
            h();
        }
        self.with_joins(|j, c, now, out| {
            let Some(a) = c.file else { return };
            if a.account != me || a.server_addr().is_none_or(|x| x.as_bytes() != addr.as_bytes()) {
                return;
            }
            if c.session == 0 || join_cert(a, &from).is_none_or(|p| p.raw() != cert.raw()) {
                return;
            }
            j.on_message(from, pin_of(&cert), c.session, body, now, out);
        });
    }

    /// Denemeye bağlı mesaj ulaşmadı.
    fn join_send_failed(&self, key: Key) {
        self.with_joins(|j, _, now, out| j.on_send_failed(key, now, out));
    }

    /// Gönderim hâlâ geçerli mi: aynı oturum ve hesap; denemeye bağlıysa deneme (yetki, oturum
    /// ve süre denetiminden sonra) hâlâ sürüyor.
    fn join_send_ok(&self, session: u64, account: Id, key: Option<Key>) -> bool {
        let ok = self.with_joins(|j, c, now, out| {
            j.expire(now, out);
            c.session == session && c.file.is_some_and(|a| a.account == account) && key.is_none_or(|k| j.is_live(k))
        });
        #[cfg(test)]
        if !ok {
            self.hooks.join_dropped.fetch_add(1, Ordering::SeqCst);
        }
        ok
    }

    /// Bağlantı katmanındaki son kapı: aynı oturum ve bağlı deneme sürüyor, süresi dolmamış.
    /// Yalnızca `joins` kilidini kısa süre alır (depo kilidini beklemez; bağlantı görevini
    /// tıkamaz). Yetki değişiklikleri denemeyi zaten bitirir: her depo yazımı, kilit bırakılmadan
    /// süren denemeleri yeniden denetler ([`Inner::update`]). Hesap değişimi oturumu da değiştirir.
    fn join_gate_ok(&self, session: u64, key: Option<Key>) -> bool {
        let ok = self.synced.load(Ordering::SeqCst) == session && key.is_none_or(|k| self.joins().is_live_at(k, Instant::now()));
        #[cfg(test)]
        if !ok {
            self.hooks.gate_rejected.fetch_add(1, Ordering::SeqCst);
        }
        ok
    }

    /// Katılma mesajını gönderir. Geçerlilik imzadan önce ([`Inner::join_send_ok`]) ve bağlantı
    /// katmanında, hız beklemesinden sonra çerçeve yazılmadan hemen önce ([`Inner::join_gate_ok`])
    /// denetlenir; geçersizse gönderilmez. Kapıdan geçmiş mesaj geri alınamaz. Ulaşmazsa bağlı
    /// deneme biter.
    async fn send_join(self: &Arc<Self>, o: Outgoing) {
        if !self.join_send_ok(o.session, o.account, o.key) {
            return;
        }
        let sent = match self.handle() {
            Some(h) => {
                let sig = self.read(|a| {
                    if a.account != o.account {
                        return None;
                    }
                    let device = SigningKey::from_bytes(a.device_secret.bytes());
                    let cert = Cert::parse(&a.cert).ok()?;
                    sign::sign_msg(&device, &cert, &a.server_addr()?, &o.to, &o.body).ok()
                });
                match sig {
                    Ok(Some(sig)) => {
                        #[cfg(test)]
                        if let Some(f) = self.hooks.before_request.lock().unwrap().take() {
                            f();
                        }
                        let weak = Arc::downgrade(self);
                        let (session, key) = (o.session, o.key);
                        let gate: client::Gate = Box::new(move || weak.upgrade().is_some_and(|i| i.join_gate_ok(session, key)));
                        matches!(h.request_gated(o.session, Client::Msg { to: o.to, body: o.body, sig }, Some(gate)).await, Ok(Server::Ok { .. }))
                    }
                    _ => false,
                }
            }
            None => false,
        };
        if !sent {
            if let Some(k) = o.key {
                self.join_send_failed(k);
            }
        }
    }

    /// Hesap dosyasında değişiklik: bütünüyle yazılır ya da hiç yazılmaz.
    /// Yazım başarılıysa, depo kilidi bırakılmadan süren katılma denemeleri yeniden denetlenir
    /// (çıkarılan, onayı kalkan ya da sertifikası değişen arkadaşın denemesi hemen biter).
    fn update<R>(&self, f: impl FnOnce(&mut AccountFile) -> Result<R, FlowError>) -> Result<R, FlowError> {
        let mut st = self.store();
        let r = st.update(f).map_err(store_err)??;
        self.joins_under(&st, |_, _, _, _| {});
        Ok(r)
    }

    /// Değişiklik başarıyla yazılırsa, depo kilidi hâlâ tutulurken `live`'ı da günceller: ikisini
    /// birlikte gören başka bir işlem arada eski bir karışım göremez.
    fn update_live<R>(&self, f: impl FnOnce(&mut AccountFile) -> Result<R, FlowError>, after: impl FnOnce(&mut Live, &R)) -> Result<R, FlowError> {
        let mut st = self.store();
        let r = st.update(f).map_err(store_err)??;
        after(&mut self.live(), &r);
        self.joins_under(&st, |_, _, _, _| {});
        Ok(r)
    }

    fn read<R>(&self, f: impl FnOnce(&AccountFile) -> R) -> Result<R, FlowError> {
        let st = self.store();
        match st.state() {
            State::Ready(a) => Ok(f(a)),
            State::Empty => Err(FlowError::NoAccount),
            State::Locked(r) => Err(FlowError::Locked(r.clone())),
        }
    }

    fn handle(&self) -> Option<ClientHandle> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(|r| r.handle.clone())
    }

    fn start_client(self: &Arc<Self>) {
        let mut running = self.running.lock().unwrap_or_else(PoisonError::into_inner);
        if running.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel(client::EVENT_QUEUE);
        let cfg = Config {
            session: self.session_id,
            enabled: self.connect.load(Ordering::SeqCst),
            target: self.opts.target.clone(),
            timing: self.opts.timing.clone(),
        };
        let (handle, fut) = client::new(self.store.clone(), cfg, tx);
        let client = tokio::spawn(fut);
        let pump = tokio::spawn(pump(self.clone(), rx));
        let sync = tokio::spawn(sync_loop(self.clone(), handle.clone()));
        let backup = tokio::spawn(backup_loop(self.clone(), handle.clone()));
        let room = tokio::spawn(room_loop(self.clone(), handle.clone()));
        *running = Some(Running { handle, client, pump, sync, backup, room });
    }

    async fn stop_client(&self) {
        let r = self.running.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(r) = r {
            r.handle.shutdown();
            let _ = r.client.await;
            r.sync.abort();
            r.backup.abort();
            r.room.abort();
            let _ = r.room.await;
            let _ = r.pump.await;
        }
        {
            let _st = self.store();
            self.synced.store(0, Ordering::SeqCst);
            self.live().sync = Sync::default();
        }
        self.with_joins(|j, _, _, out| j.end_all(out));
    }

    fn reset_live(&self) {
        *self.live() = Live::default();
        // Kurtarma, başka bir hesabın eski `ready`'sini yeni neslin kabulü sanmasın.
        self.readies.send_replace((0, 0));
        // Hesap değişti: süren oda yeni kimlik alır, katılma kayıtları silinir.
        if self.with_joins(|j, _, _, out| j.new_identity(out)).is_err() {
            self.notify(Notice::Error("could not create a new room id; the room is not shown to friends".into()));
        }
        self.room_kick.notify_one();
    }

    fn proof_notice(&self, r: &ProofResult) {
        match r {
            ProofResult::Accepted { friend, nick, .. } => self.notify(Notice::FriendAdded { account: *friend, nick: nick.clone() }),
            ProofResult::Rejected(why) => self.notify(Notice::ProofRejected { reason: (*why).to_owned() }),
            ProofResult::Unknown => self.notify(Notice::ProofUnverifiable),
            ProofResult::AlreadyProcessed => {}
        }
    }

    // -------------------------------------------------------------- olaylar

    fn on_ready(self: &Arc<Self>, ready: Ready, registered: bool, session: u64) {
        if registered {
            self.notify(Notice::Registered);
        }
        let now = now();
        let open: HashSet<Id> = ready.invites.iter().filter(|i| i.status == InviteStatus::Open).map(|i| i.id).collect();
        let proofs: HashSet<Id> = ready.proofs.iter().map(|p| p.invite).collect();
        let listed: HashSet<Id> = ready.friends.iter().map(|f| f.account).collect();
        let result = self.update_live(
            |a| {
                let mut plan = ReadyPlan::default();
                // Sır yalnızca sunucunun açık listelediği ya da kanıtı bekleyen davet için kalır.
                // Açık listelenen ama kodu hiç gösterilmemiş (`expires == 0`, cevabı kaybolmuş)
                // davet iptal edilir; sırrı burada olmayan açık davet de işe yaramaz, iptal edilir.
                a.invites.retain(|i| {
                    if open.contains(&i.id) && i.expires == 0 {
                        plan.cancels.push(i.id);
                        return false;
                    }
                    open.contains(&i.id) || proofs.contains(&i.id)
                });
                for id in &open {
                    if a.invite(id).is_none() && !plan.cancels.contains(id) {
                        plan.cancels.push(*id);
                    }
                }
                a.processed_proofs.retain(|id| proofs.contains(id));
                for p in &ready.proofs {
                    let r = friends::process_proof(a, p, now);
                    // Kabul edilmiş kanıtın kişisi (daha önce işlenmiş olsa da) sunucuda listelenmeden onay gitmez.
                    let friend = match &r {
                        ProofResult::Accepted { friend, .. } => Some(*friend),
                        ProofResult::AlreadyProcessed => {
                            Cert::parse(&p.cert).ok().map(|c| *c.account()).filter(|id| a.friend(id).is_some_and(|f| f.confirmed))
                        }
                        _ => None,
                    };
                    plan.proofs.push(r);
                    plan.acks.push((p.invite, friend));
                }
                let mut changed = false;
                for info in &ready.friends {
                    if let Some(ap) = friends::apply_info(a, info) {
                        changed |= ap.changed;
                        if ap.conflict {
                            plan.conflicts.push(info.account);
                        }
                    }
                }
                if changed {
                    a.friends_updated = now;
                }
                plan.keep = a.friends.iter().map(|f| f.account).collect();
                plan.pending = a.pending_redeem.as_ref().map(|p| p.inviter);
                plan.keep.extend(plan.pending);
                plan.redeem = a.pending_redeem.is_some();
                plan.restore = a.restore_pending;
                Ok(plan)
            },
            |live, plan| {
                live.rights = Some(ready.rights);
                live.admin = ready.admin;
                live.presence = ready.friends.iter().filter(|f| plan.keep.contains(&f.account)).map(|f| (f.account, Presence::from(f))).collect();
                live.pending_info = plan.pending.and_then(|id| ready.friends.iter().find(|f| f.account == id).cloned());
                live.conflicts.extend(plan.conflicts.iter().copied());
                live.sync = Sync {
                    session,
                    listed: listed.clone(),
                    acks: plan.acks.clone(),
                    cancels: plan.cancels.clone(),
                    profile: true,
                    // Kurtarma sonrası liste kararı verilene kadar liste olduğu gibi kalır (aşağıda).
                    backup_get: plan.restore,
                    redeem: plan.redeem,
                    refused: HashSet::new(),
                    gone: HashSet::new(),
                };
                if !plan.restore {
                    live.backup = None;
                }
                self.synced.store(session, Ordering::SeqCst);
            },
        );
        let plan = match result {
            Ok(p) => p,
            Err(e) => {
                // Yazılamadı: hiçbir şey gönderilmez, oturum hazır sayılmaz.
                self.notify(Notice::Error(format!("could not update the account file: {e:?}")));
                return;
            }
        };
        for r in &plan.proofs {
            self.proof_notice(r);
        }
        for c in &plan.conflicts {
            self.notify(Notice::CertConflict { account: *c });
        }
        // Yeni oturum: eski oturumda açılan denemeler, oturum `synced`'a yazıldığı anda geçersizdir
        // (her geçiş önce bunu denetler); bu boş geçiş bitişleri hemen yayımlar. Sunucu odayı
        // bilmez; bildirim yeniden gider.
        self.with_joins(|_, _, _, _| {});
        self.notify(Notice::Changed);
        self.readies.send_replace((session, ready.account_generation));
        self.sync_kick.notify_one();
        self.backup_kick.notify_one();
        self.room_kick.notify_one();
    }

    fn on_event(self: &Arc<Self>, m: Server) {
        match m {
            Server::Friend(info) => {
                let r = self.update_live(
                    |a| {
                        let keep = a.friend(&info.account).is_some();
                        let pending = a.pending_redeem.as_ref().is_some_and(|p| p.inviter == info.account);
                        let ap = friends::apply_info(a, &info);
                        if ap.is_some_and(|ap| ap.changed) {
                            a.friends_updated = now();
                        }
                        Ok((keep, pending, ap))
                    },
                    |live, (keep, pending, ap)| {
                        // Listede olmayan hesapların durumu saklanmaz (sunucu belleği şişiremez).
                        if *keep || *pending {
                            live.presence.insert(info.account, Presence::from(&*info));
                        }
                        if *pending {
                            live.pending_info = Some((*info).clone());
                        }
                        if ap.is_some_and(|ap| ap.conflict) {
                            live.conflicts.insert(info.account);
                        }
                    },
                );
                match r {
                    Ok((_, _, Some(ap))) => {
                        if ap.conflict {
                            self.notify(Notice::CertConflict { account: info.account });
                        }
                        if ap.changed {
                            self.backup_kick.notify_one();
                        }
                    }
                    Ok(_) => {}
                    Err(e) => self.notify(Notice::Error(format!("could not update the account file: {e:?}"))),
                }
                if !info.mutual || !info.online || info.gone {
                    self.end_join_friend(&info.account);
                } else {
                    // Nesli yükseldiyse eski nesle ait denemeler yetki denetiminde biter.
                    self.with_joins(|_, _, _, _| {});
                }
                self.notify(Notice::Changed);
            }
            Server::Invite(info) if info.status == InviteStatus::Closed => {
                // Kullanılmadan kapandı: sunucu unuttu, sır da silinir.
                let _ = self.update(|a| {
                    a.invites.retain(|i| i.id != info.id);
                    Ok(())
                });
                self.notify(Notice::Changed);
            }
            Server::Proof(p) => {
                let r = self.update_live(
                    |a| Ok(friends::process_proof(a, &p, now())),
                    |live, r| {
                        let friend = match r {
                            ProofResult::Accepted { friend, .. } => Some(*friend),
                            _ => None,
                        };
                        if !live.sync.acks.iter().any(|(i, _)| *i == p.invite) {
                            live.sync.acks.push((p.invite, friend));
                        }
                    },
                );
                match r {
                    Ok(r) => {
                        self.proof_notice(&r);
                        if matches!(r, ProofResult::Accepted { .. }) {
                            self.backup_kick.notify_one();
                        }
                        self.notify(Notice::Changed);
                        self.sync_kick.notify_one();
                    }
                    // Yazılamadı: onaylanmaz, sunucu bir sonraki girişte yeniden gönderir.
                    Err(e) => self.notify(Notice::Error(format!("could not save an invite result: {e:?}"))),
                }
            }
            Server::Msg { from, body, sig, .. } => self.on_msg(from, &body, &sig),
            // Diğer olaylar burada anlamsız.
            _ => {}
        }
    }

    // -------------------------------------------------------------- eşitleyici

    /// Dosyanın ve eşitleme durumunun şu anki hâline göre sıradaki adım.
    fn next_job(&self, h: &ClientHandle) -> Option<(u64, Job)> {
        #[cfg(test)]
        if self.hooks.pause_sync.load(Ordering::SeqCst) {
            return None;
        }
        let st = self.store();
        let a = st.account()?;
        let live = self.live();
        let s = &live.sync;
        if s.session == 0 || s.session != h.session() || self.synced.load(Ordering::SeqCst) != s.session {
            return None;
        }
        let session = s.session;
        let mut desired: Vec<Id> = a.friends.iter().filter(|f| f.confirmed).map(|f| f.account).collect();
        if let Some(p) = &a.pending_redeem {
            if !desired.contains(&p.inviter) {
                desired.push(p.inviter);
            }
        }
        // Kurtarma sonrası liste kararı verilene kadar sunucudaki liste olduğu gibi kalır.
        if !a.restore_pending {
            // Önce çıkarma: sunucu listesi doluysa yer açılır.
            if let Some(id) = s.listed.iter().find(|id| !desired.contains(id) && !s.refused.contains(*id)) {
                return Some((session, Job::Remove(*id)));
            }
            if let Some(id) = desired.iter().find(|id| !s.listed.contains(*id) && !s.refused.contains(*id) && !s.gone.contains(*id)) {
                return Some((session, Job::Add(*id)));
            }
        }
        // Kabul edilen kanıtın kişisi sunucuda listelenmeden onay gitmez (karşılıklılık kurulmalı);
        // kişi artık istenmiyorsa ya da hesabı yoksa beklemez.
        let ready_ack = s.acks.iter().find(|(_, f)| f.is_none_or(|f| s.listed.contains(&f) || s.gone.contains(&f) || !desired.contains(&f)));
        if let Some((invite, _)) = ready_ack {
            return Some((session, Job::Ack(*invite)));
        }
        if let Some(id) = s.cancels.first() {
            return Some((session, Job::Cancel(*id)));
        }
        if s.profile {
            return Some((session, Job::Profile(a.profile.clone())));
        }
        if s.backup_get && a.restore_pending {
            return Some((session, Job::BackupGet));
        }
        if s.redeem {
            let p = a.pending_redeem.as_ref()?;
            let addr = a.server_addr()?;
            let cert = Cert::parse(&a.cert).ok()?;
            let sec = InviteSecret::from_bytes(*p.secret.bytes());
            let input = BindInput {
                addr: &addr,
                invite_id: &sec.invite_id(),
                inviter: &p.inviter,
                redeemer: &a.account,
                redeemer_cert_digest: &cert.digest(),
                redeemer_profile_digest: &keys::sha256(&p.profile),
            };
            let bind = bind::tag(&sec.bind_key(), &input);
            let msg = Client::InviteRedeem { token: sec.token(), profile: p.profile.clone(), bind };
            return Some((session, Job::Redeem { msg, secret: *p.secret.bytes(), inviter: p.inviter, op: live.redeem_op }));
        }
        None
    }

    /// Adımın kesin sonucunu işler (geçici hatalar [`sync_loop`]'ta yeniden denenir). Oturum
    /// denetimi ve değişiklik depo kilidi altında, `ready` ile aynı kritik bölümde yapılır.
    fn finish_job(&self, session: u64, job: Job, r: Result<Server, ReqError>) -> Next {
        if matches!(r, Err(ReqError::NotConnected | ReqError::Unknown)) {
            return Next::Stop;
        }
        match job {
            Job::Redeem { secret, inviter, op, .. } => self.finish_redeem(session, secret, inviter, op, r),
            Job::BackupGet => self.finish_backup_get(session, r),
            job => {
                let st = self.store();
                let mut live = self.live();
                let s = &mut live.sync;
                if s.session != session {
                    return Next::Stop;
                }
                match job {
                    Job::Add(id) => match r {
                        Ok(_) => {
                            s.listed.insert(id);
                        }
                        Err(ReqError::Rejected(ErrorCode::UnknownAccount)) => {
                            s.gone.insert(id);
                        }
                        Err(_) => {
                            s.refused.insert(id);
                        }
                    },
                    Job::Remove(id) => match r {
                        Ok(_) => {
                            s.listed.remove(&id);
                            // Yer açıldı: sınır yüzünden reddedilenler yeniden denenebilir.
                            s.refused.clear();
                        }
                        // Kesin ret: sunucu listesi değişmedi; bu oturumda yeniden denenmez.
                        Err(_) => {
                            s.refused.insert(id);
                        }
                    },
                    Job::Ack(invite) => s.acks.retain(|(i, _)| *i != invite),
                    Job::Cancel(id) => s.cancels.retain(|i| *i != id),
                    // Gönderilen hâlâ dosyadaki profilse iş bitti (`profile` hatası: sunucudaki zaten
                    // aynı ya da daha yeni). Arada ad değiştiyse bayrak kalır, yenisi gönderilir.
                    Job::Profile(sent) => {
                        if st.account().is_none_or(|a| a.profile == sent) {
                            s.profile = false;
                        }
                    }
                    Job::BackupGet | Job::Redeem { .. } => unreachable!("handled above"),
                }
                Next::Continue
            }
        }
    }

    fn finish_redeem(&self, session: u64, secret: [u8; 16], inviter: Id, op: u64, r: Result<Server, ReqError>) -> Next {
        let code = match r {
            Ok(Server::Ok { .. }) => None,
            Err(ReqError::Rejected(code)) => Some(code),
            _ => return Next::Stop,
        };
        let now = now();
        // Sonuç: `None` bu kayıt artık bekleyen değil (başka işlem değiştirdi), `Some(None)` başarı,
        // `Some(Some(kod))` ret.
        let result = self.update_live(
            |a| {
                // Depo kilidi altında: `ready` ve arkadaş bildirimleri araya giremez. Eski oturumun ya
                // da eski bir kullanımın cevabı uygulanmaz (bir sonraki girişte yinelenir).
                let info = {
                    let live = self.live();
                    if live.sync.session != session || live.redeem_op != op {
                        return Ok(None);
                    }
                    live.pending_info.clone()
                };
                if a.pending_redeem.as_ref().is_none_or(|p| p.secret.bytes() != &secret) {
                    return Ok(None);
                }
                let p = a.pending_redeem.take().expect("checked");
                if code.is_some() {
                    return Ok(Some((code, a.friend(&p.inviter).is_some())));
                }
                // Kesin başarı: davet eden listeye girer (onaysızsa onaylanır), sonra sunucunun
                // bildirdiği sertifika/profil uygulanır.
                if let Some(f) = a.friend_mut(&p.inviter) {
                    f.confirmed = true;
                    // Koddaki nesil bir alt sınırdır: kayıttaki daha eskiyse onun sertifikası geçersiz.
                    if p.generation > f.generation {
                        f.generation = p.generation;
                        f.cert = None;
                    }
                } else if a.friends.len() < MAX_FRIENDS {
                    a.friends.push(pinned(p.inviter, p.generation, &p.nick, now));
                } else {
                    return Ok(Some((Some(ErrorCode::Limit), false)));
                }
                if let Some(info) = &info {
                    friends::apply_info(a, info);
                }
                a.friends_updated = now;
                Ok(Some((None, true)))
            },
            |live, result| {
                if let Some((_, listed)) = result {
                    live.sync.redeem = false;
                    live.pending_info = None;
                    if !listed {
                        // Ret: davet eden listede değilse durumu da tutulmaz.
                        live.presence.remove(&inviter);
                    }
                }
            },
        );
        match result {
            Ok(Some((outcome, _))) => {
                match outcome {
                    None => self.notify(Notice::RedeemDone { inviter }),
                    Some(code) => self.notify(Notice::RedeemFailed { inviter, code }),
                }
                self.notify(Notice::Changed);
                self.backup_kick.notify_one();
            }
            Ok(None) => {}
            Err(e) => {
                // Yazılamadı: bekleyen kayıt dosyada duruyor; bu oturumda yeniden denenmez.
                let mut live = self.live();
                if live.sync.session == session && live.redeem_op == op {
                    live.sync.redeem = false;
                }
                drop(live);
                self.notify(Notice::Error(format!("could not save the friend code result: {e:?}")));
            }
        }
        Next::Continue
    }

    fn finish_backup_get(&self, session: u64, r: Result<Server, ReqError>) -> Next {
        let st = self.store();
        let Some(a) = st.account() else { return Next::Stop };
        let found = match r {
            Ok(Server::Backup { blob: Some(blob), .. }) => match friends::open_backup(a, &blob) {
                Ok(r) => {
                    let id = self.backup_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    FoundBackup { state: BackupState::Found { id, updated: r.updated, friends: r.friends.len() }, restored: Some(r) }
                }
                Err(e) => FoundBackup { state: BackupState::Invalid(e), restored: None },
            },
            Ok(Server::Backup { blob: None, .. }) => FoundBackup { state: BackupState::Missing, restored: None },
            Err(ReqError::Rejected(_)) => FoundBackup { state: BackupState::Invalid("server refused".into()), restored: None },
            _ => return Next::Stop,
        };
        let restore = a.restore_pending;
        let mut live = self.live();
        if live.sync.session != session {
            return Next::Stop;
        }
        live.sync.backup_get = false;
        if !restore {
            return Next::Continue;
        }
        let state = found.state.clone();
        live.backup = Some(found);
        drop(live);
        drop(st);
        self.notify(Notice::Backup(state));
        self.notify(Notice::Changed);
        Next::Continue
    }
}

#[derive(Default)]
struct ReadyPlan {
    proofs: Vec<ProofResult>,
    acks: Vec<(Id, Option<Id>)>,
    cancels: Vec<Id>,
    conflicts: Vec<Id>,
    keep: HashSet<Id>,
    pending: Option<Id>,
    redeem: bool,
    restore: bool,
}

async fn pump(inner: Arc<Inner>, mut rx: mpsc::Receiver<Inbound>) {
    while let Some(e) = rx.recv().await {
        match e {
            Inbound::Status(s) => inner.notify(Notice::Status(s)),
            Inbound::Ready { ready, registered, session } => inner.on_ready(*ready, registered, session),
            Inbound::Event(m) => inner.on_event(m),
        }
    }
}

/// Tek eşitleyici: her adımı dosyanın o anki hâlinden seçer, sırayla gönderir. Geçici hata
/// (`rate-limited`, `internal`) aynı adımı bekleyip yeniden dener; sınır aşılırsa bu oturumda
/// bırakır (hiçbir sonuç uygulanmaz) ve bir sonraki girişi bekler.
async fn sync_loop(inner: Arc<Inner>, h: ClientHandle) {
    loop {
        inner.sync_kick.notified().await;
        let mut last: Option<((u8, Id), u32)> = None;
        while let Some((session, job)) = inner.next_job(&h) {
            #[allow(unused_mut)]
            let mut r = None;
            #[cfg(test)]
            if matches!(job, Job::Add(_))
                && inner.hooks.fail_friend_add.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok()
            {
                inner.hooks.log.lock().unwrap().push("add-failed");
                r = Some(Err(ReqError::Rejected(ErrorCode::RateLimited)));
            }
            #[allow(unused_mut)]
            let mut r = match r {
                Some(r) => r,
                None => {
                    #[cfg(test)]
                    inner.hooks.log.lock().unwrap().push(job.name());
                    h.request_in(session, job.message()).await
                }
            };
            #[cfg(test)]
            {
                if matches!(job, Job::Add(_)) && r.is_ok() {
                    inner.hooks.log.lock().unwrap().push("added");
                }
                if matches!(job, Job::Redeem { .. }) && inner.hooks.lose_redeem_reply.load(Ordering::SeqCst) {
                    // Cevap kayboldu: bu oturumda yeniden denenmez, bir sonraki girişte yinelenir.
                    inner.hooks.log.lock().unwrap().push("redeem-lost");
                    inner.live().sync.redeem = false;
                    r = Err(ReqError::Unknown);
                }
            }
            if matches!(r, Err(ReqError::Rejected(ErrorCode::RateLimited | ErrorCode::Internal))) {
                let key = job.key();
                let n = match last {
                    Some((k, n)) if k == key => n + 1,
                    _ => 1,
                };
                if n > MAX_RETRIES {
                    #[cfg(test)]
                    inner.hooks.gave_up.fetch_add(1, Ordering::SeqCst);
                    break;
                }
                last = Some((key, n));
                tokio::time::sleep(inner.opts.retry_delay).await;
                continue;
            }
            last = None;
            if let Next::Stop = inner.finish_job(session, job, r) {
                break;
            }
        }
    }
}

/// Liste yedeğini koyar: art arda değişiklikler tek yedekte toplanır, aynı anda tek gönderim
/// olur (sıra karışmaz). Bağlı değilken atlanır; her giriş yeniden tetikler.
async fn backup_loop(inner: Arc<Inner>, h: ClientHandle) {
    loop {
        inner.backup_kick.notified().await;
        tokio::time::sleep(inner.opts.backup_delay).await;
        let session = h.session();
        if session == 0 || inner.synced.load(Ordering::SeqCst) != session {
            continue;
        }
        let blob = match inner.read(|a| (!a.restore_pending).then(|| friends::seal_backup(a))) {
            Ok(Some(Ok(b))) => b,
            Ok(Some(Err(e))) => {
                inner.notify(Notice::Error(format!("friend list backup: {e}")));
                continue;
            }
            _ => continue,
        };
        let _ = h.request_in(session, Client::BackupPut { blob }).await;
    }
}

/// Katılma mesajlarının tek gönderim sırası (sıra korunur; hız bağlantı katmanında sınırlanır).
async fn join_send_loop(weak: Weak<Inner>, mut rx: mpsc::Receiver<Outgoing>) {
    while let Some(o) = rx.recv().await {
        #[cfg(test)]
        while weak.upgrade().is_some_and(|i| i.hooks.pause_join_send.load(Ordering::SeqCst)) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let Some(inner) = weak.upgrade() else { return };
        inner.send_join(o).await;
        #[cfg(test)]
        inner.hooks.join_inflight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Süresi dolan denemeleri bitirir (her geçiş de önce bunu yapar; bu, girdi gelmeyen denemeler için).
async fn join_tick_loop(weak: Weak<Inner>) {
    let mut iv = tokio::time::interval(Duration::from_secs(1));
    iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        iv.tick().await;
        let Some(inner) = weak.upgrade() else { return };
        if inner.joins().active() {
            inner.with_joins(|j, _, now, out| j.expire(now, out));
        }
    }
}

type Announce = (alp_protocol::join::RoomId, u8, wire::JoinMode);

/// Oda bildirimi: istenen durum `ready`'si işlenmiş oturuma gönderilir. Sunucu oturum başında
/// odayı bilmez. Sonucu bilinmeyen istekten sonra sunucunun durumu bilinmiyor sayılır ve yeniden
/// gönderilir; geçici hatalar artan aralıkla yeniden denenir.
async fn room_loop(inner: Arc<Inner>, h: ClientHandle) {
    // (oturum, sunucunun bildiği oda; `None` = bilinmiyor)
    let mut server: (u64, Option<Option<Announce>>) = (0, None);
    loop {
        inner.room_kick.notified().await;
        let mut delay = inner.opts.retry_delay;
        let mut tries = 0;
        loop {
            let session = inner.synced.load(Ordering::SeqCst);
            if session == 0 {
                break;
            }
            if server.0 != session {
                server = (session, Some(None));
            }
            let want = inner.joins().announcement();
            if server.1 == Some(want) {
                break;
            }
            let msg = match want {
                Some((room, count, mode)) => Client::RoomSet { room, count, mode },
                None => Client::RoomClear,
            };
            match h.request_in(session, msg).await {
                Ok(Server::Ok { .. }) => server.1 = Some(want),
                Err(ReqError::NotConnected) => break,
                Err(ReqError::Rejected(code)) if !matches!(code, ErrorCode::RateLimited | ErrorCode::Internal) => {
                    inner.notify(Notice::Error(format!("room announcement rejected: {code:?}")));
                    break;
                }
                _ => {
                    // Sonuç bilinmiyor ya da geçici hata: sunucunun durumu bilinmiyor. Bırakılmaz
                    // (kapalıya geçiş de bir bildirimdir); aralık 30 sn'ye kadar uzar. Yeni bir
                    // değişiklik beklemeyi keser ve aralığı sıfırlar.
                    server.1 = None;
                    tries += 1;
                    if tries == MAX_RETRIES {
                        inner.notify(Notice::Error("room announcement failed; still retrying".into()));
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => delay = (delay * 2).min(Duration::from_secs(30)),
                        _ = inner.room_kick.notified() => delay = inner.opts.retry_delay,
                    }
                }
            }
        }
    }
}

impl Flows {
    /// Hesap varsa ve bu bilgisayar biliniyorsa bağlantıyı başlatır; bilinmiyorsa önce sorar.
    /// Tokio çalışma zamanı içinde çağrılmalıdır.
    pub fn start(store: Store, opts: Options) -> (Flows, mpsc::UnboundedReceiver<Notice>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (send_tx, send_rx) = mpsc::channel(JOIN_SEND_QUEUE);
        let session_id = keys::random::<16>().unwrap_or_else(|_| {
            let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
            let h = keys::sha256(format!("{}:{}", t.as_nanos(), std::process::id()).as_bytes());
            h[..16].try_into().expect("16 bytes")
        });
        let inner = Arc::new(Inner {
            store: Arc::new(Mutex::new(store)),
            connect: AtomicBool::new(opts.connect),
            opts,
            session_id,
            notices: tx,
            running: Mutex::new(None),
            synced: AtomicU64::new(0),
            readies: watch::channel((0, 0)).0,
            live: Mutex::new(Live::default()),
            draft: Mutex::new(None),
            draft_seq: AtomicU64::new(0),
            backup_seq: AtomicU64::new(0),
            lifecycle: tokio::sync::Mutex::new(()),
            sync_kick: Notify::new(),
            backup_kick: Notify::new(),
            joins: Mutex::new(Joins::new()),
            join_send: send_tx,
            room_kick: Notify::new(),
            #[cfg(test)]
            hooks: Hooks::default(),
        });
        tokio::spawn(join_send_loop(Arc::downgrade(&inner), send_rx));
        tokio::spawn(join_tick_loop(Arc::downgrade(&inner)));
        let question = inner.read(|a| machine::needs_question(&a.machines, inner.opts.machine_id.as_deref()));
        match question {
            Ok(true) => {
                inner.live().machine_question = true;
                inner.notify(Notice::MachineQuestion);
            }
            Ok(false) => inner.start_client(),
            Err(_) => {}
        }
        (Flows { inner }, rx)
    }

    #[cfg(test)]
    pub fn hooks(&self) -> &Hooks {
        &self.inner.hooks
    }

    pub async fn shutdown(&self) {
        self.inner.stop_client().await;
    }

    /// Kapanışın son adımı: süren bir yazma bitene kadar bekler (depo kilidi), sonra depoyu
    /// kapatır; bundan sonra hiçbir görev ya da komut hesap dosyasına yazamaz.
    pub fn close_store(&self) {
        self.inner.store().close();
    }

    pub fn view(&self) -> View {
        let handle = self.inner.handle();
        let st = self.inner.store();
        let live = self.inner.live();
        let status = match (&handle, st.state()) {
            (Some(h), _) => h.status().borrow().clone(),
            (None, State::Ready(_)) => Status::Off,
            (None, _) => Status::Stopped(Stop::NoAccount),
        };
        let mut v = View {
            state: match st.state() {
                State::Empty => AccountState::None,
                State::Locked(r) => AccountState::Locked(r.clone()),
                State::Ready(_) if live.machine_question => AccountState::MachineQuestion,
                State::Ready(_) => AccountState::Ready,
            },
            status,
            server: None,
            account: None,
            nick: None,
            generation: 0,
            registered: false,
            admin: live.admin,
            rights: live.rights,
            connect: self.inner.connect.load(Ordering::SeqCst),
            restore_pending: false,
            backup: live.backup.as_ref().map(|b| b.state.clone()),
            redeem_pending: None,
            friends: vec![],
            invites: vec![],
        };
        if let State::Ready(a) = st.state() {
            v.server = Some(a.server.clone());
            v.account = Some(a.account);
            v.nick = own_nick(a).ok();
            v.generation = Cert::parse(&a.cert).map(|c| c.generation()).unwrap_or(0);
            v.registered = a.pending_register.is_none();
            v.restore_pending = a.restore_pending;
            v.redeem_pending = a.pending_redeem.as_ref().map(|p| (p.inviter, p.nick.clone()));
            v.friends = a
                .friends
                .iter()
                .map(|f| FriendView {
                    account: f.account,
                    nick: f.nick.clone(),
                    verified: f.nick_version.is_some(),
                    confirmed: f.confirmed,
                    generation: f.generation,
                    presence: live.presence.get(&f.account).cloned().unwrap_or_default(),
                    conflict: live.conflicts.contains(&f.account),
                })
                .collect();
            v.invites = a
                .invites
                .iter()
                .filter(|i| i.expires != 0)
                .map(|i| InviteView { id: i.id, kind: i.kind, expires: i.expires })
                .collect();
        }
        v
    }

    // -------------------------------------------------------------- hesap açma

    /// Üyelik davetinden yeni hesap taslağı: anahtarlar üretilir, kurtarma kodu gösterilir;
    /// diske hiçbir şey yazılmaz. Kullanıcı onaylayınca [`Flows::create_account`]. Yeni taslak
    /// öncekinin yerini alır; eski taslağın `id`'siyle onay reddedilir.
    pub fn draft_account(&self, code_text: &str, nick: &str) -> Result<DraftView, FlowError> {
        let c = decode_invite(code_text)?;
        if c.kind != CodeKind::Membership {
            return Err(FlowError::WrongKind(c.kind));
        }
        match self.inner.store().state() {
            State::Empty => {}
            State::Ready(_) => return Err(FlowError::AccountExists),
            State::Locked(r) => return Err(FlowError::Locked(r.clone())),
        }
        let nick = clean_nick(nick)?;
        let seed = Seed::generate().map_err(internal)?;
        let device = keys::new_device_key().map_err(internal)?;
        let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), 1).map_err(internal)?;
        let profile = Profile::sign(&device, &cert, &c.addr, 1, &nick).map_err(internal)?;
        let now = now();
        let mut machines = Machines { salt: Secret::new(keys::random().map_err(internal)?), known: vec![] };
        machine::remember(&mut machines, self.inner.opts.machine_id.as_deref());
        let file = AccountFile {
            v: SCHEMA,
            server: c.addr.as_str().to_owned(),
            account: seed.account_id(),
            device_secret: Secret::new(device.to_bytes()),
            cert: cert.raw().to_vec(),
            backup_key: Secret::new(*seed.backup_key()),
            profile: profile.raw().to_vec(),
            pending_register: Some(PendingRegister {
                secret: Secret::new(*c.secret.as_bytes()),
                inviter: c.inviter.as_ref().map(|i| i.account),
            }),
            pending_redeem: None,
            processed_proofs: vec![],
            restore_pending: false,
            machines,
            invites: vec![],
            friends: c.inviter.iter().map(|i| pinned(i.account, i.generation, &i.nick, now)).collect(),
            friends_updated: now,
        };
        let id = self.inner.draft_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let view = DraftView {
            id,
            server: c.addr.as_str().to_owned(),
            inviter: c.inviter.as_ref().map(|i| (i.account, i.nick.clone())),
            expires: c.expires,
            nick,
            recovery_code: recovery::encode(&c.addr, &seed),
        };
        *self.inner.draft.lock().unwrap_or_else(PoisonError::into_inner) = Some((id, Box::new(file)));
        Ok(view)
    }

    /// Gösterilen taslaktan vazgeçer; yalnızca `id` hâlâ son taslaksa (geç gelen eski bir
    /// vazgeçme yeni taslağı silmez).
    pub fn discard_draft(&self, id: u64) {
        let mut d = self.inner.draft.lock().unwrap_or_else(PoisonError::into_inner);
        if d.as_ref().is_some_and(|(cur, _)| *cur == id) {
            *d = None;
        }
    }

    /// Gösterilen taslağı (`id`) yazar ve bağlanır: kayıt bağlantı katmanında yapılır.
    pub fn create_account(&self, id: u64) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        let file = {
            let mut d = self.inner.draft.lock().unwrap_or_else(PoisonError::into_inner);
            match d.take() {
                Some((n, f)) if n == id => f,
                other => {
                    *d = other;
                    return Err(FlowError::NotFound);
                }
            }
        };
        self.inner.store().create(*file).map_err(store_err)?;
        self.inner.reset_live();
        self.inner.start_client();
        self.inner.notify(Notice::Changed);
        Ok(())
    }

    /// Kayıt başarısız olduysa ya da sunucu hesabı tanımıyorsa (yedekten dönmüş, silinmiş) aynı
    /// kimlikle yeni bir üyelik davetiyle yeniden kayıt (§3.3). Hesap zaten kayıtlıysa sunucu
    /// daveti harcamadan girişe geçirir.
    pub fn reregister(&self, code_text: &str) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        let c = decode_invite(code_text)?;
        if c.kind != CodeKind::Membership {
            return Err(FlowError::WrongKind(c.kind));
        }
        let now = now();
        self.inner.update(|a| {
            if a.server_addr().as_ref() != Some(&c.addr) {
                return Err(FlowError::WrongServer);
            }
            if c.inviter.as_ref().is_some_and(|i| i.account == a.account) {
                return Err(FlowError::OwnCode);
            }
            if a.pending_redeem.is_some() {
                return Err(FlowError::Busy);
            }
            a.pending_register = Some(PendingRegister {
                secret: Secret::new(*c.secret.as_bytes()),
                inviter: c.inviter.as_ref().map(|i| i.account),
            });
            if let Some(i) = &c.inviter {
                match a.friend_mut(&i.account) {
                    // Koddaki nesil bir alt sınırdır.
                    Some(f) if i.generation > f.generation => {
                        f.generation = i.generation;
                        f.cert = None;
                        a.friends_updated = now;
                    }
                    Some(_) => {}
                    None => {
                        if a.friends.len() >= MAX_FRIENDS {
                            return Err(FlowError::Rejected(ErrorCode::Limit));
                        }
                        a.friends.push(pinned(i.account, i.generation, &i.nick, now));
                        a.friends_updated = now;
                    }
                }
            }
            Ok(())
        })?;
        if let Some(h) = self.inner.handle() {
            h.reconnect();
        }
        self.inner.notify(Notice::Changed);
        Ok(())
    }

    /// "Bu hesap burada kullanılsın mı?" cevabı: evet → bilgisayar hatırlanır ve bağlanılır;
    /// hayır → hesap yalnızca bu kopyadan silinir.
    pub async fn answer_machine(&self, use_here: bool) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        if !self.inner.live().machine_question {
            return Err(FlowError::NotFound);
        }
        if !use_here {
            return self.delete_local_locked().await;
        }
        let id = self.inner.opts.machine_id.clone();
        self.inner.update(|a| {
            machine::remember(&mut a.machines, id.as_deref());
            Ok(())
        })?;
        self.inner.live().machine_question = false;
        self.inner.start_client();
        self.inner.notify(Notice::Changed);
        Ok(())
    }

    // -------------------------------------------------------------- bağlantı

    pub fn set_connect(&self, on: bool) {
        self.inner.connect.store(on, Ordering::SeqCst);
        if let Some(h) = self.inner.handle() {
            h.set_enabled(on);
        }
    }

    pub fn takeover(&self) {
        if let Some(h) = self.inner.handle() {
            h.takeover();
        }
    }

    pub fn retry(&self) {
        if let Some(h) = self.inner.handle() {
            h.retry_now();
        }
    }

    // -------------------------------------------------------------- davetler

    /// Yeni davet: sır önce dosyaya yazılır, kod ancak sunucu kabul edince gösterilir.
    pub async fn create_invite(&self, kind: InviteKind) -> Result<String, FlowError> {
        let inner = &self.inner;
        let h = inner.handle().ok_or(FlowError::NotConnected)?;
        let session = h.session();
        let secret = InviteSecret::generate().map_err(internal)?;
        let id = secret.invite_id();
        inner.update(|a| {
            // Depo kilidi altında: `ready`'si işlenmiş oturumda değilsek yazılmaz.
            if session == 0 || inner.synced.load(Ordering::SeqCst) != session {
                return Err(FlowError::NotConnected);
            }
            if a.pending_register.is_some() {
                return Err(FlowError::Busy);
            }
            a.invites.push(OwnInvite { id, secret: Secret::new(*secret.as_bytes()), kind, expires: 0 });
            Ok(())
        })?;
        let drop_secret = || {
            let _ = inner.update(|a| {
                a.invites.retain(|i| i.id != id);
                Ok(())
            });
        };
        let wire_kind = match kind {
            InviteKind::Member => wire::InviteKind::Member,
            InviteKind::Friend => wire::InviteKind::Friend,
        };
        #[allow(unused_mut)]
        let mut reply = h.request_in(session, Client::InviteNew { id, kind: wire_kind }).await;
        #[cfg(test)]
        if inner.hooks.lose_invite_ok.load(Ordering::SeqCst) {
            reply = Err(ReqError::Unknown);
        }
        match reply {
            Ok(Server::InviteOk { id: got, expires, .. }) if got == id && expires > 0 => {
                let found = inner.update_live(
                    |a| match a.invites.iter_mut().find(|i| i.id == id) {
                        Some(i) => {
                            i.expires = expires;
                            Ok(true)
                        }
                        None => Ok(false),
                    },
                    |live, found| {
                        if !found && live.sync.session == session {
                            live.sync.cancels.push(id);
                        }
                    },
                )?;
                if !found {
                    // Bu arada silindi (yeniden bağlanınca uzlaştırma): kod gösterilemez, davet iptal.
                    inner.sync_kick.notify_one();
                    return Err(FlowError::Unknown);
                }
                inner.notify(Notice::Changed);
                inner.read(|a| invite_code(a, kind, expires, &secret))?
            }
            Ok(_) => {
                drop_secret();
                Err(FlowError::Network("unexpected answer to invite-new".into()))
            }
            // Sunucu oluşturmuş olabilir: sır kalır, bir sonraki girişte iptal edilir.
            Err(ReqError::Unknown) => Err(FlowError::Unknown),
            Err(ReqError::NotConnected) => {
                drop_secret();
                Err(FlowError::NotConnected)
            }
            Err(ReqError::Rejected(c)) => {
                drop_secret();
                Err(FlowError::Rejected(c))
            }
        }
    }

    /// Açık bir davetin kodunu yeniden üretir (sır dosyada durduğu sürece).
    pub fn invite_code(&self, id: &Id) -> Result<String, FlowError> {
        self.inner.read(|a| {
            let i = a.invite(id).filter(|i| i.expires != 0).ok_or(FlowError::NotFound)?;
            invite_code(a, i.kind, i.expires, &InviteSecret::from_bytes(*i.secret.bytes()))
        })?
    }

    /// İptal: sır hemen silinir (artık kanıt kabul edilmez), sonra sunucuya bildirilir.
    /// Çevrimdışıysa bir sonraki girişte iptal edilir (sırrı olmayan açık davet).
    pub fn cancel_invite(&self, id: Id) -> Result<(), FlowError> {
        self.inner.update_live(
            |a| {
                let n = a.invites.len();
                a.invites.retain(|i| i.id != id);
                if a.invites.len() == n { Err(FlowError::NotFound) } else { Ok(()) }
            },
            |live, _| live.sync.cancels.push(id),
        )?;
        self.inner.notify(Notice::Changed);
        self.inner.sync_kick.notify_one();
        Ok(())
    }

    // -------------------------------------------------------------- arkadaşlar

    /// Üyeyken arkadaş kodu (`ALPA1`): kullanım dosyaya yazılır ve eşitleyiciye bırakılır.
    /// Sonuç [`Notice::RedeemDone`] / [`Notice::RedeemFailed`] ile gelir; bağlantı yoksa bir
    /// sonraki girişte gönderilir. Arkadaş listesi yalnızca kesin başarıda değişir.
    pub fn redeem_friend_code(&self, code_text: &str) -> Result<(), FlowError> {
        let c = decode_invite(code_text)?;
        if c.kind != CodeKind::Friend {
            return Err(FlowError::WrongKind(c.kind));
        }
        let inviter = c.inviter.clone().ok_or(FlowError::Code(alp_protocol::Error::Format("friend code without inviter")))?;
        self.inner.update_live(
            |a| {
                if a.server_addr().as_ref() != Some(&c.addr) {
                    return Err(FlowError::WrongServer);
                }
                if inviter.account == a.account {
                    return Err(FlowError::OwnCode);
                }
                if a.pending_register.is_some() || a.pending_redeem.is_some() {
                    return Err(FlowError::Busy);
                }
                if a.friend(&inviter.account).is_none() && a.friends.len() >= MAX_FRIENDS {
                    return Err(FlowError::Rejected(ErrorCode::Limit));
                }
                a.pending_redeem = Some(PendingRedeem {
                    secret: Secret::new(*c.secret.as_bytes()),
                    inviter: inviter.account,
                    generation: inviter.generation,
                    nick: inviter.nick.clone(),
                    profile: a.profile.clone(),
                });
                Ok(())
            },
            // Depo kilidi altında: `ready` ya önce işlendi (o zaman burada işaretlenir) ya da
            // sonra işlenecek (o zaman bekleyen kaydı kendisi görür). İkisi aynı bayrağı kurar,
            // gönderimi tek eşitleyici yapar.
            |live, _| {
                live.redeem_op += 1;
                live.sync.redeem = true;
                live.pending_info = None;
            },
        )?;
        self.inner.notify(Notice::Changed);
        self.inner.sync_kick.notify_one();
        Ok(())
    }

    // -------------------------------------------------------------- oda ve tek tıkla katılma

    /// Arayüzün oda bildirimi (sahiplik, kişi sayısı, kodla bekleyen davetler, kip).
    pub fn room_report(&self, r: Report) -> Result<(), FlowError> {
        let res = self.inner.with_joins(|j, _, now, out| j.report(r, now, out));
        // Hata da durumu değiştirebilir (oda kimliği üretilemedi: eski oda bırakıldı).
        self.inner.room_kick.notify_one();
        res.map_err(join_err)
    }

    /// Arkadaşın bildirdiği odaya katılma isteği gönderir; denemenin numarasını döner.
    pub fn join_request(&self, friend: Id) -> Result<Key, FlowError> {
        self.inner.with_joins(|j, c, now, out| {
            let a = c.file.ok_or(FlowError::NoAccount)?;
            if c.session == 0 {
                return Err(FlowError::NotConnected);
            }
            let cert = join_cert(a, &friend).ok_or(FlowError::Join(JoinFail::NotInRoom))?;
            let room = c.live.presence.get(&friend).filter(|p| p.mutual && p.online && !p.gone).and_then(|p| p.room.clone());
            let room = room.ok_or(FlowError::Join(JoinFail::NotInRoom))?;
            j.request(friend, pin_of(&cert), c.session, room.room, now, out).map_err(join_err)
        })
    }

    /// Katılan: doğrulanmış teklife arayüzün hazırladığı cevap.
    pub fn join_answer(&self, key: Key, sdp: String) -> Result<(), FlowError> {
        self.inner.with_joins(|j, _, now, out| j.answer(key, sdp, now, out)).map_err(join_err)
    }

    /// Sahip: "bana sor" kararı.
    pub fn join_decide(&self, key: Key, accept: bool) -> Result<(), FlowError> {
        self.inner.with_joins(|j, _, now, out| j.decide(key, accept, now, out)).map_err(join_err)
    }

    /// Sahip: arayüzün bu deneme için hazırladığı teklif.
    pub fn join_offer(&self, key: Key, sdp: String) -> Result<(), FlowError> {
        self.inner.with_joins(|j, _, now, out| j.offer(key, sdp, now, out)).map_err(join_err)
    }

    /// Sahip: kişi odaya alındı; yeni sayılar aynı işlemde uygulanır.
    pub fn join_admitted(&self, key: Key, report: Report) -> Result<(), FlowError> {
        self.inner.with_joins(|j, _, now, out| j.admitted(key, report, now, out)).map_err(join_err)?;
        self.inner.room_kick.notify_one();
        Ok(())
    }

    /// Katılan: sahibin karşılaması geldi.
    pub fn join_joined(&self, key: Key) -> Result<(), FlowError> {
        self.inner.with_joins(|j, _, now, out| j.joined(key, now, out)).map_err(join_err)
    }

    /// Kullanıcı vazgeçti ya da arayüz denemeyi sürdüremiyor (karşı tarafa iptal gider).
    pub fn join_cancel(&self, key: Key) {
        self.inner.with_joins(|j, _, now, out| j.cancel(key, now, out));
    }

    /// Önce yerel kayıt (ve ona bağlı bekleyen kod kullanımı) silinir; sunucuya eşitleyici bildirir.
    pub fn remove_friend(&self, id: Id) -> Result<(), FlowError> {
        self.inner.update_live(
            |a| {
                let n = a.friends.len();
                a.friends.retain(|f| f.account != id);
                let removed = a.friends.len() != n;
                let pending = a.pending_redeem.as_ref().is_some_and(|p| p.inviter == id);
                if pending {
                    a.pending_redeem = None;
                }
                if !removed && !pending {
                    return Err(FlowError::NotFound);
                }
                if removed {
                    a.friends_updated = now();
                }
                Ok(())
            },
            |live, _| {
                live.conflicts.remove(&id);
                live.presence.remove(&id);
            },
        )?;
        // Çıkarılan arkadaşla süren denemeler yetki denetiminde biter.
        self.inner.with_joins(|_, _, _, _| {});
        self.inner.notify(Notice::Changed);
        self.inner.sync_kick.notify_one();
        self.inner.backup_kick.notify_one();
        Ok(())
    }

    /// Yedekten onaysız gelen bir kişiyi onaylar.
    pub fn confirm_friend(&self, id: Id) -> Result<(), FlowError> {
        self.inner.update(|a| {
            let f = a.friend_mut(&id).ok_or(FlowError::NotFound)?;
            if !f.confirmed {
                f.confirmed = true;
                a.friends_updated = now();
            }
            Ok(())
        })?;
        self.inner.notify(Notice::Changed);
        self.inner.sync_kick.notify_one();
        self.inner.backup_kick.notify_one();
        Ok(())
    }

    /// Ad değiştirme: aynı nesilde bir sonraki sıra numarasıyla imzalı profil önce yazılır,
    /// sonra gönderilir (çevrimdışıysa bir sonraki girişte).
    pub fn set_nick(&self, nick: &str) -> Result<(), FlowError> {
        let nick = clean_nick(nick)?;
        self.inner.update_live(
            |a| {
                let addr = a.server_addr().ok_or(FlowError::Internal("server address".into()))?;
                let cert = Cert::parse(&a.cert).map_err(internal)?;
                let old = Profile::parse(&a.profile, &cert, &addr).map_err(internal)?;
                if old.nick() == nick {
                    return Ok(false);
                }
                let seq = old.seq().checked_add(1).ok_or(FlowError::Nick)?;
                let device = SigningKey::from_bytes(a.device_secret.bytes());
                a.profile = Profile::sign(&device, &cert, &addr, seq, &nick).map_err(internal)?.raw().to_vec();
                Ok(true)
            },
            |live, changed| {
                if *changed {
                    live.sync.profile = true;
                }
            },
        )?;
        self.inner.notify(Notice::Changed);
        self.inner.sync_kick.notify_one();
        Ok(())
    }

    // -------------------------------------------------------------- kurtarma ve silme

    /// Kurtarma kodu (§3.3). Klasörde aynı hesap varsa cihaz anahtarını yeniler; klasör boşsa
    /// hesabı geri kurar (liste yedeği kararı sonra, [`Flows::finish_restore`]). `nick` yalnızca
    /// boş klasörde kullanılır.
    pub async fn recover(&self, code_text: &str, nick: &str) -> Result<RecoverOutcome, FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        if let Some(k @ (CodeKind::Room | CodeKind::Membership | CodeKind::Friend)) = code::detect(code_text) {
            return Err(FlowError::WrongKind(k));
        }
        let (addr, seed) = recovery::decode(code_text).map_err(FlowError::Code)?;
        let account = seed.account_id();
        if self.inner.live().machine_question {
            // Önce "burada kullanılsın mı?" cevaplanmalı.
            return Err(FlowError::Busy);
        }
        let fresh = match self.inner.store().state() {
            State::Empty => true,
            State::Ready(a) => {
                if a.account != account || a.server_addr().as_ref() != Some(&addr) {
                    return Err(FlowError::WrongAccount);
                }
                if a.pending_register.is_some() {
                    return Err(FlowError::Busy);
                }
                false
            }
            State::Locked(r) => return Err(FlowError::Locked(r.clone())),
        };
        let new_nick = if fresh { Some(clean_nick(nick)?) } else { None };
        let target = self.inner.opts.target.clone().unwrap_or_else(|| Target::for_server(&addr));
        let master = seed.master_key();
        for _ in 0..3 {
            // Sunucudaki en yeni sertifika; ana anahtarla (hesap kimliği) doğrulanır.
            let raw = client::fetch_cert(&target, &account).await.map_err(FlowError::Network)?.ok_or(FlowError::NotFound)?;
            let server_cert = Cert::parse(&raw).map_err(|_| FlowError::Network("invalid certificate from the server".into()))?;
            if server_cert.account() != &account {
                return Err(FlowError::Network("the server sent another account's certificate".into()));
            }
            let local_gen = self.inner.read(|a| Cert::parse(&a.cert).map(|c| c.generation()).unwrap_or(0)).unwrap_or(0);
            let generation = local_gen
                .max(server_cert.generation())
                .checked_add(1)
                .ok_or(FlowError::Internal("generation overflow".into()))?;
            let device = keys::new_device_key().map_err(internal)?;
            let cert = Cert::issue(&master, &device.verifying_key(), generation).map_err(internal)?;
            // Yazmadan önce: bundan sonra gelen ve bu nesli taşıyan `ready` yeni anahtarındır.
            let mut readies = self.inner.readies.subscribe();
            let has_account = matches!(self.inner.store().state(), State::Ready(_));
            if has_account {
                self.inner.update(|a| {
                    if a.account != account {
                        return Err(FlowError::WrongAccount);
                    }
                    let nick = own_nick(a)?;
                    let profile = Profile::sign(&device, &cert, &addr, 1, &nick).map_err(internal)?;
                    a.device_secret = Secret::new(device.to_bytes());
                    a.cert = cert.raw().to_vec();
                    a.profile = profile.raw().to_vec();
                    // Sunucu açık davetleri iptal eder; kullanılmış ama tamamlanmamış davetlerin
                    // sırrı da düşer (§3.3 adım 4). Bekleyen kod kullanımının profili eski nesle ait.
                    a.invites.clear();
                    a.pending_redeem = None;
                    Ok(())
                })?;
            } else {
                let nick = new_nick.as_deref().ok_or(FlowError::Nick)?;
                let profile = Profile::sign(&device, &cert, &addr, 1, nick).map_err(internal)?;
                let mut machines = Machines { salt: Secret::new(keys::random().map_err(internal)?), known: vec![] };
                machine::remember(&mut machines, self.inner.opts.machine_id.as_deref());
                let file = AccountFile {
                    v: SCHEMA,
                    server: addr.as_str().to_owned(),
                    account,
                    device_secret: Secret::new(device.to_bytes()),
                    cert: cert.raw().to_vec(),
                    backup_key: Secret::new(*seed.backup_key()),
                    profile: profile.raw().to_vec(),
                    pending_register: None,
                    pending_redeem: None,
                    processed_proofs: vec![],
                    restore_pending: true,
                    machines,
                    invites: vec![],
                    friends: vec![],
                    friends_updated: 0,
                };
                self.inner.store().create(file).map_err(store_err)?;
                self.inner.reset_live();
            }
            self.inner.notify(Notice::Changed);
            let h = match self.inner.handle() {
                Some(h) => {
                    h.reconnect();
                    h
                }
                None => {
                    self.inner.start_client();
                    self.inner.handle().ok_or(FlowError::Internal("client did not start".into()))?
                }
            };
            match self.wait_login(&h, generation, &mut readies).await {
                Login::Renewed => return Ok(RecoverOutcome::Online),
                // Araya başka bir yenileme girdi: sunucudaki nesilden bir yükseğiyle yeniden.
                Login::Conflict => continue,
                Login::Pending(s) => return Ok(RecoverOutcome::Saved(s)),
            }
        }
        Err(FlowError::Network("key renewal kept conflicting with the server".into()))
    }

    /// Yeni nesille girişin sonucunu bekler. Başarı yalnızca bu nesli bildiren işlenmiş `ready`
    /// ile: sunucu aynı nesilde başka anahtarı kabul etmediği için bu, yeni anahtarla yapılmış
    /// giriştir. Çakışma yalnızca sunucunun bildirdiği sertifika en az bu nesildeyse (eski
    /// anahtarlı bir denemenin sonucu sayılmaz).
    async fn wait_login(&self, h: &ClientHandle, generation: u32, readies: &mut watch::Receiver<(u64, u32)>) -> Login {
        let mut status = h.status();
        let deadline = tokio::time::Instant::now() + RENEW_WAIT;
        loop {
            // Yalnızca abonelikten (yazmadan) sonra işlenen `ready` sayılır.
            if readies.has_changed().unwrap_or(false) && readies.borrow_and_update().1 == generation {
                return Login::Renewed;
            }
            let s = status.borrow_and_update().clone();
            match &s {
                Status::Stopped(Stop::StaleCert { server_cert } | Stop::CertConflict { server_cert })
                    if server_cert.as_deref().and_then(|c| Cert::parse(c).ok()).is_none_or(|c| c.generation() >= generation) =>
                {
                    return Login::Conflict;
                }
                Status::Off if !self.inner.connect.load(Ordering::SeqCst) => return Login::Pending(s),
                _ => {}
            }
            tokio::select! {
                r = readies.changed() => {
                    if r.is_err() {
                        return Login::Pending(s);
                    }
                    if readies.borrow_and_update().1 == generation {
                        return Login::Renewed;
                    }
                }
                r = status.changed() => if r.is_err() { return Login::Pending(s) },
                _ = tokio::time::sleep_until(deadline) => return Login::Pending(s),
            }
        }
    }

    /// Kurtarmadan sonra liste yedeği kararı. Geri yükleme, kullanıcının gördüğü yedeğin
    /// `id`'siyle onaylanır (arada başka yedek geldiyse reddedilir). Ardından tam uzlaştırma için
    /// yeniden bağlanır.
    pub fn finish_restore(&self, choice: RestoreChoice, backup_id: Option<u64>) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        let found = match &self.inner.live().backup {
            Some(FoundBackup { state: BackupState::Found { id, .. }, restored: Some(r) }) if Some(*id) == backup_id => Some(r.clone()),
            _ => None,
        };
        let now = now();
        self.inner.update_live(
            |a| {
                if !a.restore_pending {
                    return Err(FlowError::NotFound);
                }
                if choice != RestoreChoice::Skip {
                    let r = found.as_ref().ok_or(FlowError::NotFound)?;
                    for f in &r.friends {
                        let reserved = a.pending_redeem.as_ref().is_some_and(|p| p.inviter != f.account && a.friend(&p.inviter).is_none());
                        if a.friend(&f.account).is_none() && a.friends.len() + usize::from(reserved) < MAX_FRIENDS {
                            let mut f = f.clone();
                            f.added = now;
                            f.confirmed = choice == RestoreChoice::Restore;
                            a.friends.push(f);
                        }
                    }
                    a.friends_updated = now;
                }
                a.restore_pending = false;
                Ok(())
            },
            |live, _| {
                live.backup = None;
                live.sync.backup_get = false;
            },
        )?;
        if let Some(h) = self.inner.handle() {
            h.reconnect();
        }
        self.inner.notify(Notice::Changed);
        Ok(())
    }

    /// Hesabı kurtarma koduyla sunucudan siler, sonra yerel dosyayı.
    pub async fn delete_from_server(&self, code_text: &str) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        let (addr, seed) = recovery::decode(code_text).map_err(FlowError::Code)?;
        let (account, server) = self.inner.read(|a| (a.account, a.server_addr()))?;
        if account != seed.account_id() || server.as_ref() != Some(&addr) {
            return Err(FlowError::WrongAccount);
        }
        self.inner.stop_client().await;
        let target = self.inner.opts.target.clone().unwrap_or_else(|| Target::for_server(&addr));
        match client::delete_account(&target, &addr, &seed.master_key()).await {
            Ok(_) => {
                {
                    let mut st = self.inner.store();
                    // Yaşam döngüsü kilidi başka işlemi dışlıyor; yine de yalnızca aynı hesabı sil.
                    if st.account().is_some_and(|a| a.account == account) {
                        st.delete().map_err(store_err)?;
                    }
                }
                self.inner.reset_live();
                self.inner.notify(Notice::Changed);
                Ok(())
            }
            Err(e) => {
                // Bilgisayar sorusu bekliyorsa cevaptan önce bağlanılmaz.
                if !self.inner.live().machine_question {
                    self.inner.start_client();
                }
                Err(FlowError::Network(e))
            }
        }
    }

    /// Hesabı yalnızca bu kopyadan siler (sunucudaki hesap kalır).
    pub async fn delete_local(&self) -> Result<(), FlowError> {
        let _g = self.inner.lifecycle.try_lock().map_err(busy)?;
        self.delete_local_locked().await
    }

    async fn delete_local_locked(&self) -> Result<(), FlowError> {
        self.inner.stop_client().await;
        self.inner.store().delete().map_err(store_err)?;
        self.inner.reset_live();
        self.inner.notify(Notice::Changed);
        Ok(())
    }
}

enum Login {
    Renewed,
    Conflict,
    Pending(Status),
}

fn invite_code(a: &AccountFile, kind: InviteKind, expires: u64, secret: &InviteSecret) -> Result<String, FlowError> {
    let addr = a.server_addr().ok_or(FlowError::Internal("server address".into()))?;
    let cert = Cert::parse(&a.cert).map_err(internal)?;
    let c = InviteCode {
        kind: match kind {
            InviteKind::Member => CodeKind::Membership,
            InviteKind::Friend => CodeKind::Friend,
        },
        addr,
        inviter: Some(Inviter { account: a.account, generation: cert.generation(), nick: own_nick(a)? }),
        expires,
        secret: InviteSecret::from_bytes(*secret.as_bytes()),
    };
    code::encode(&c).map_err(internal)
}

#[cfg(test)]
mod tests;
