//! Arayüz köprüsü (UYELIK §7): hesap akışlarını ([`Flows`]) amaca özel Tauri komutları ve tek bir
//! `account` olayı olarak açar.
//!
//! - Komutlar amaca özeldir; arayüze anahtar, imza ya da ham sunucu mesajı geçmez. Kimlikler
//!   base64url metindir.
//! - Sırlar yalnızca **kod** olarak geçer: kullanıcıya gösterilecek kurtarma/davet kodu (dönüş
//!   değeri, [`SecretText`]) ya da kullanıcının yapıştırdığı kod (argüman, [`SecretInput`]). Bu
//!   modülde günlüğe yazılmaz, `Debug` çıktısında görünmez ve bırakılırken sıfırlanır. Garanti
//!   bu kadardır: Tauri'nin ve WebView'in JSON tamponlarındaki kopyalar denetimimizde değildir.
//! - Hata ayrıntıları (`detail`) yalnızca bizim sabit metinlerimiz, dosya/ağ hata iletileri ve
//!   kod hatasının sabit kategorisidir; kullanıcının girdisi ya da sır taşımaz. Arayüz metnini
//!   `code` alanına göre kendisi seçer.
//! - Olay sırası: arayüz önce `account` olayını dinler, sonra `account_view` ile güncel durumu
//!   okur; `changed` ve `status` olaylarında yeniden okur (syswatch ile aynı düzen). Esas olan
//!   görünümdür: olaylar yenileme sinyali ve tek seferlik bildirimdir (arayüz açılmadan önce
//!   gelenler kaybolabilir; kalıcı her şey görünümde de vardır). Görünümün `seq` alanı artar:
//!   arayüz en büyüğünü tutar, geç gelen eski cevabı atar.
//! - "Sunucuya bağlan" ayarı arayüzün ayarlarındadır: akışlar bağlantı kapalı başlar, arayüz
//!   ayarı okuyunca `account_connect` çağırır. Böylece kullanıcı çevrimdışı görünmeyi seçtiyse
//!   açılışta bir an bile bağlanılmaz.
//! - Komutların hepsi `async`: Tauri'de eşzamanlı komutlar ana iş parçacığında çalışır; hesap
//!   dosyası yazımı (diske boşaltma) arayüzü dondurmasın.

use std::path::Path;
use std::time::Duration;

use alp_protocol::b64;
use alp_protocol::code::CodeKind;
use alp_protocol::wire::{ErrorCode, JoinMode, ReplacedReason};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use super::client::{Status, Stop, Target};
use super::flows::{
    AccountState, BackupState, DraftView, FlowError, Flows, FriendView, InviteView, JoinFail, Notice, Options, RecoverOutcome, RestoreChoice,
    View,
};
use super::join::{self, End, Mode, Report, Role};
use super::machine;
use super::store::{Id, InviteKind, LockReason, Store};

/// Uygulama kapanırken bağlantının düzgün kapanması için en çok bu kadar beklenir.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);

/// Arayüzden gelen metinlerin üst sınırları (protokolün kendi sınırları daha dardır; bunlar
/// yalnızca devasa girdinin işlenmeden reddedilmesi için).
const MAX_CODE_LEN: usize = 4096;
const MAX_NICK_LEN: usize = 256;
/// 32 baytlık kimliğin dolgusuz base64url uzunluğu.
const ID_LEN: usize = 43;
/// Arayüzden gelen SDP'nin üst sınırı (protokolün sınırı daha dardır: `join::MAX_SDP`).
const MAX_SDP_LEN: usize = 64 * 1024;

/// Tauri durumu: uygulama boyunca tek akış katmanı.
pub struct AccountIpc {
    flows: Flows,
    /// Görünüm numarası; okuma bu kilit altında yapılır, böylece büyük numara daha yeni okumadır.
    view_seq: Mutex<u64>,
}

// ------------------------------------------------------------------ arayüze giden biçimler

/// Kullanıcıya gösterilecek gizli metin (kurtarma ya da davet kodu).
pub struct SecretText(Zeroizing<String>);

impl Serialize for SecretText {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

impl std::fmt::Debug for SecretText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretText(..)")
    }
}

/// Kullanıcının yapıştırdığı kod: ayrıştırılır ayrıştırılmaz `Zeroizing` içine alınır.
pub struct SecretInput(Zeroizing<String>);

impl<'de> Deserialize<'de> for SecretInput {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d).map(|s| SecretInput(Zeroizing::new(s)))
    }
}

impl std::fmt::Debug for SecretInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretInput(..)")
    }
}

impl SecretInput {
    #[cfg(test)]
    pub fn new(s: &str) -> SecretInput {
        SecretInput(Zeroizing::new(s.to_owned()))
    }

    fn checked(&self) -> Result<&str, ErrorDto> {
        if self.0.len() > MAX_CODE_LEN {
            return Err(ErrorDto::BadInput { detail: "code is too long".into() });
        }
        Ok(&self.0)
    }
}

fn id_text(id: &Id) -> String {
    b64::encode(id)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum LockDto {
    TemporaryDataDir,
    Unreadable { detail: String },
    NewerVersion { version: u32 },
}

impl From<&LockReason> for LockDto {
    fn from(r: &LockReason) -> Self {
        match r {
            LockReason::TemporaryDataDir => LockDto::TemporaryDataDir,
            LockReason::Unreadable(d) => LockDto::Unreadable { detail: d.clone() },
            LockReason::NewerVersion(v) => LockDto::NewerVersion { version: *v },
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum StateDto {
    None,
    Locked { lock: LockDto },
    MachineQuestion,
    Ready,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum StopDto {
    NoAccount,
    Busy,
    Replaced { reason: ReplacedReason },
    /// Sunucuda daha yeni nesil var: kurtarma koduyla yenilenebilir.
    StaleCert,
    CertConflict,
    UnknownAccount,
    Unauthorized,
    Version,
    RegisterFailed { error: ErrorCode },
    Profile,
    Local { detail: String },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum StatusDto {
    Off,
    Connecting,
    Online,
    /// `retry_in_ms`: durum oluştuğunda kalan bekleme (görünüm sonradan okunursa daha azı kalmıştır).
    Waiting { retry_in_ms: u64, reason: String },
    Stopped { stop: StopDto },
}

impl From<&Status> for StatusDto {
    fn from(s: &Status) -> Self {
        match s {
            Status::Off => StatusDto::Off,
            Status::Connecting => StatusDto::Connecting,
            Status::Online => StatusDto::Online,
            Status::Waiting { retry_in, reason } => {
                StatusDto::Waiting { retry_in_ms: u64::try_from(retry_in.as_millis()).unwrap_or(u64::MAX), reason: reason.clone() }
            }
            Status::Stopped(stop) => StatusDto::Stopped {
                stop: match stop {
                    Stop::NoAccount => StopDto::NoAccount,
                    Stop::Busy => StopDto::Busy,
                    Stop::Replaced(r) => StopDto::Replaced { reason: *r },
                    // Sunucu sertifikasının baytları arayüze gerekmez.
                    Stop::StaleCert { .. } => StopDto::StaleCert,
                    Stop::CertConflict { .. } => StopDto::CertConflict,
                    Stop::UnknownAccount => StopDto::UnknownAccount,
                    Stop::Unauthorized => StopDto::Unauthorized,
                    Stop::Version => StopDto::Version,
                    Stop::RegisterFailed(e) => StopDto::RegisterFailed { error: *e },
                    Stop::Profile => StopDto::Profile,
                    Stop::Local(d) => StopDto::Local { detail: d.clone() },
                },
            },
        }
    }
}

/// `null`: henüz bilinmiyor (bağlanılmadı); `"unlimited"`: yönetici; sayı: kalan davet hakkı.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum RightsDto {
    Unlimited(&'static str),
    Count(u32),
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum BackupDto {
    /// `id` geri yükleme onayında geri gönderilir (metin: JavaScript sayısı 2^53'ü aşamaz);
    /// `updated` Unix saniyesi (arayüz tarihini gösterir).
    Found { id: String, updated: u64, friends: usize },
    Missing,
    Invalid { detail: String },
}

impl From<&BackupState> for BackupDto {
    fn from(b: &BackupState) -> Self {
        match b {
            BackupState::Found { id, updated, friends } => BackupDto::Found { id: id.to_string(), updated: *updated, friends: *friends },
            BackupState::Missing => BackupDto::Missing,
            BackupState::Invalid(d) => BackupDto::Invalid { detail: d.clone() },
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersonDto {
    pub account: String,
    /// Koddaki doğrulanmamış ad.
    pub nick: String,
}

/// Arkadaşın odası: kimliği arayüze verilmez (katılma, step 5'te arkadaş kimliğiyle istenir).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomDto {
    pub count: u8,
    pub mode: JoinMode,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FriendDto {
    pub account: String,
    pub nick: String,
    pub verified: bool,
    pub confirmed: bool,
    pub generation: u32,
    pub mutual: bool,
    pub online: bool,
    pub room: Option<RoomDto>,
    pub gone: bool,
    pub conflict: bool,
}

impl From<&FriendView> for FriendDto {
    fn from(f: &FriendView) -> Self {
        FriendDto {
            account: id_text(&f.account),
            nick: f.nick.clone(),
            verified: f.verified,
            confirmed: f.confirmed,
            generation: f.generation,
            mutual: f.presence.mutual,
            online: f.presence.online,
            room: f.presence.room.as_ref().map(|r| RoomDto { count: r.count, mode: r.mode }),
            gone: f.presence.gone,
            conflict: f.conflict,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InviteDto {
    pub id: String,
    pub kind: InviteKind,
    pub expires: u64,
}

impl From<&InviteView> for InviteDto {
    fn from(i: &InviteView) -> Self {
        InviteDto { id: id_text(&i.id), kind: i.kind, expires: i.expires }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ViewDto {
    /// Her okumada artar; arayüz en büyüğünü tutar.
    pub seq: u64,
    pub state: StateDto,
    pub status: StatusDto,
    pub server: Option<String>,
    pub account: Option<String>,
    pub nick: Option<String>,
    pub generation: u32,
    pub registered: bool,
    pub admin: bool,
    pub rights: Option<RightsDto>,
    /// "Sunucuya bağlan" ayarının akıştaki değeri (durum `stopped` iken niyeti ayırt etmek için).
    pub connect: bool,
    pub restore_pending: bool,
    pub backup: Option<BackupDto>,
    pub redeem_pending: Option<PersonDto>,
    pub friends: Vec<FriendDto>,
    pub invites: Vec<InviteDto>,
}

impl From<&View> for ViewDto {
    fn from(v: &View) -> Self {
        ViewDto {
            seq: 0,
            state: match &v.state {
                AccountState::None => StateDto::None,
                AccountState::Locked(r) => StateDto::Locked { lock: r.into() },
                AccountState::MachineQuestion => StateDto::MachineQuestion,
                AccountState::Ready => StateDto::Ready,
            },
            status: (&v.status).into(),
            server: v.server.clone(),
            account: v.account.as_ref().map(id_text),
            nick: v.nick.clone(),
            generation: v.generation,
            registered: v.registered,
            admin: v.admin,
            rights: v.rights.map(|r| match r {
                None => RightsDto::Unlimited("unlimited"),
                Some(n) => RightsDto::Count(n),
            }),
            connect: v.connect,
            restore_pending: v.restore_pending,
            backup: v.backup.as_ref().map(Into::into),
            redeem_pending: v.redeem_pending.as_ref().map(|(id, nick)| PersonDto { account: id_text(id), nick: nick.clone() }),
            friends: v.friends.iter().map(Into::into).collect(),
            invites: v.invites.iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftDto {
    /// Metin: JavaScript sayısı 2^53'ü aşamaz.
    pub id: String,
    pub server: String,
    pub inviter: Option<PersonDto>,
    pub expires: u64,
    pub nick: String,
    pub recovery_code: SecretText,
}

impl From<DraftView> for DraftDto {
    fn from(d: DraftView) -> Self {
        DraftDto {
            id: d.id.to_string(),
            server: d.server,
            inviter: d.inviter.map(|(id, nick)| PersonDto { account: id_text(&id), nick }),
            expires: d.expires,
            nick: d.nick,
            recovery_code: SecretText(d.recovery_code),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum RecoverDto {
    /// Yeni anahtarla giriş yapıldı.
    Online,
    /// Kaydedildi, giriş sonra olacak.
    Saved { status: StatusDto },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CodeKindDto {
    Room,
    Membership,
    Friend,
    Recovery,
}

impl From<CodeKind> for CodeKindDto {
    fn from(k: CodeKind) -> Self {
        match k {
            CodeKind::Room => CodeKindDto::Room,
            CodeKind::Membership => CodeKindDto::Membership,
            CodeKind::Friend => CodeKindDto::Friend,
            CodeKind::Recovery => CodeKindDto::Recovery,
        }
    }
}

/// Komut hatası: `code` alanına göre arayüz kendi metnini gösterir.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum ErrorDto {
    NoAccount,
    AccountExists,
    Locked { lock: LockDto },
    /// Kod okunamadı (bozuk ya da eksik kopyalanmış); `reason` sabit bir kategori.
    BadCode { reason: &'static str },
    /// Kod bu kutu için değil: yapıştırılan kodun türü.
    WrongKind { kind: CodeKindDto },
    WrongServer,
    OwnCode,
    WrongAccount,
    Nick,
    Busy,
    NotFound,
    NotConnected,
    /// Gönderildi ama sonucu bilinmiyor.
    Unknown,
    Rejected { error: ErrorCode },
    Network { detail: String },
    Store { detail: String },
    Internal { detail: String },
    /// Arayüzden gelen argüman geçersiz (ör. bozuk kimlik).
    BadInput { detail: String },
    /// Tek tıkla katılma komutu yapılamadı.
    Join { reason: JoinFailDto },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum JoinFailDto {
    NotInRoom,
    NoAttempt,
    WrongState,
    Hosting,
}

impl From<JoinFail> for JoinFailDto {
    fn from(f: JoinFail) -> Self {
        match f {
            JoinFail::NotInRoom => JoinFailDto::NotInRoom,
            JoinFail::NoAttempt => JoinFailDto::NoAttempt,
            JoinFail::WrongState => JoinFailDto::WrongState,
            JoinFail::Hosting => JoinFailDto::Hosting,
        }
    }
}

impl From<FlowError> for ErrorDto {
    fn from(e: FlowError) -> Self {
        match e {
            FlowError::NoAccount => ErrorDto::NoAccount,
            FlowError::AccountExists => ErrorDto::AccountExists,
            FlowError::Locked(r) => ErrorDto::Locked { lock: (&r).into() },
            FlowError::Code(e) => ErrorDto::BadCode { reason: code_reason(&e) },
            FlowError::WrongKind(k) => ErrorDto::WrongKind { kind: k.into() },
            FlowError::WrongServer => ErrorDto::WrongServer,
            FlowError::OwnCode => ErrorDto::OwnCode,
            FlowError::WrongAccount => ErrorDto::WrongAccount,
            FlowError::Nick => ErrorDto::Nick,
            FlowError::Busy => ErrorDto::Busy,
            FlowError::NotFound => ErrorDto::NotFound,
            FlowError::NotConnected => ErrorDto::NotConnected,
            FlowError::Unknown => ErrorDto::Unknown,
            FlowError::Rejected(c) => ErrorDto::Rejected { error: c },
            FlowError::Network(d) => ErrorDto::Network { detail: d },
            FlowError::Store(d) => ErrorDto::Store { detail: d },
            FlowError::Internal(d) => ErrorDto::Internal { detail: d },
            FlowError::Join(f) => ErrorDto::Join { reason: f.into() },
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum NoticeDto {
    Status { status: StatusDto },
    Changed,
    MachineQuestion,
    Registered,
    FriendAdded { account: String, nick: String },
    ProofRejected { reason: String },
    ProofUnverifiable,
    CertConflict { account: String },
    RedeemDone { inviter: String },
    RedeemFailed { inviter: String, error: ErrorCode },
    Backup { backup: BackupDto },
    Error { message: String },
    /// Sahip: "bana sor" kipinde biri katılmak istiyor.
    JoinAsk { key: u64, friend: String, nick: String },
    /// Sahip: bu arkadaş için teklif hazırla (`account_join_offer`). `nick`: listedeki ad.
    JoinMakeOffer { key: u64, friend: String, nick: String },
    /// Sahip: doğrulanmış cevap.
    JoinAnswer { key: u64, sdp: String },
    /// Katılan: sahibe soruluyor.
    JoinWaiting { key: u64 },
    /// Katılan: doğrulanmış teklif; cevap hazırla (`account_join_answer`).
    JoinOffer { key: u64, sdp: String },
    JoinEnded { key: u64, role: JoinRoleDto, why: JoinEndDto },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum JoinRoleDto {
    Host,
    Guest,
}

/// Denemenin bitiş nedeni; `full` / `refused` / `closed` / `too-frequent` sahibin cevabıdır.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum JoinEndDto {
    Full,
    Refused,
    Closed,
    TooFrequent,
    Cancelled,
    Timeout,
    Unreachable,
    RoomClosed,
    RoomFull,
    FriendChanged,
    Replaced,
    Failed,
}

impl From<End> for JoinEndDto {
    fn from(e: End) -> Self {
        use alp_protocol::join::Refusal;
        match e {
            End::Refused(Refusal::Full) => JoinEndDto::Full,
            End::Refused(Refusal::Refused) => JoinEndDto::Refused,
            End::Refused(Refusal::Closed) => JoinEndDto::Closed,
            End::Refused(Refusal::TooFrequent) => JoinEndDto::TooFrequent,
            End::Cancelled => JoinEndDto::Cancelled,
            End::Timeout => JoinEndDto::Timeout,
            End::Unreachable => JoinEndDto::Unreachable,
            End::Closed => JoinEndDto::RoomClosed,
            End::Full => JoinEndDto::RoomFull,
            End::FriendChanged => JoinEndDto::FriendChanged,
            End::Replaced => JoinEndDto::Replaced,
            End::Failed => JoinEndDto::Failed,
        }
    }
}

fn join_notice(event: &join::Event, nick: &Option<String>) -> NoticeDto {
    let nick = || nick.clone().unwrap_or_default();
    match event {
        join::Event::Ask { key, friend } => NoticeDto::JoinAsk { key: *key, friend: id_text(friend), nick: nick() },
        join::Event::MakeOffer { key, friend } => NoticeDto::JoinMakeOffer { key: *key, friend: id_text(friend), nick: nick() },
        join::Event::Answer { key, sdp } => NoticeDto::JoinAnswer { key: *key, sdp: sdp.clone() },
        join::Event::Waiting { key } => NoticeDto::JoinWaiting { key: *key },
        join::Event::Offer { key, sdp } => NoticeDto::JoinOffer { key: *key, sdp: sdp.clone() },
        join::Event::Ended { key, role, why } => NoticeDto::JoinEnded {
            key: *key,
            role: match role {
                Role::Host => JoinRoleDto::Host,
                Role::Guest => JoinRoleDto::Guest,
            },
            why: (*why).into(),
        },
    }
}

impl From<&Notice> for NoticeDto {
    fn from(n: &Notice) -> Self {
        match n {
            Notice::Status(s) => NoticeDto::Status { status: s.into() },
            Notice::Changed => NoticeDto::Changed,
            Notice::MachineQuestion => NoticeDto::MachineQuestion,
            Notice::Registered => NoticeDto::Registered,
            Notice::FriendAdded { account, nick } => NoticeDto::FriendAdded { account: id_text(account), nick: nick.clone() },
            Notice::ProofRejected { reason } => NoticeDto::ProofRejected { reason: reason.clone() },
            Notice::ProofUnverifiable => NoticeDto::ProofUnverifiable,
            Notice::CertConflict { account } => NoticeDto::CertConflict { account: id_text(account) },
            Notice::RedeemDone { inviter } => NoticeDto::RedeemDone { inviter: id_text(inviter) },
            Notice::RedeemFailed { inviter, code } => NoticeDto::RedeemFailed { inviter: id_text(inviter), error: *code },
            Notice::Backup(b) => NoticeDto::Backup { backup: b.into() },
            Notice::Error(m) => NoticeDto::Error { message: m.clone() },
            Notice::Join { event, nick } => join_notice(event, nick),
        }
    }
}

fn code_reason(e: &alp_protocol::Error) -> &'static str {
    use alp_protocol::Error as E;
    match e {
        E::Prefix => "prefix",
        E::Version => "version",
        E::Checksum => "checksum",
        E::TooLarge => "too-large",
        E::Address => "address",
        E::Nick => "nick",
        E::Format(_) | E::Range(_) | E::Signature | E::Key | E::Random => "format",
    }
}

// ------------------------------------------------------------------ arayüzden gelen biçimler

fn parse_id(text: &str) -> Result<Id, ErrorDto> {
    let bad = || ErrorDto::BadInput { detail: "invalid account or invite id".into() };
    if text.len() != ID_LEN {
        return Err(bad());
    }
    b64::decode_fixed::<32>(text).map_err(|_| bad())
}

/// Taslak ve yedek kimlikleri: arayüze metin olarak verilen sayılar.
fn parse_num(text: &str) -> Result<u64, ErrorDto> {
    if text.len() > 20 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ErrorDto::BadInput { detail: "invalid number".into() });
    }
    text.parse().map_err(|_| ErrorDto::BadInput { detail: "invalid number".into() })
}

fn checked_nick(nick: &str) -> Result<&str, ErrorDto> {
    if nick.len() > MAX_NICK_LEN {
        return Err(ErrorDto::Nick);
    }
    Ok(nick)
}


/// Arayüzün oda bildirimi.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportDto {
    pub rev: u64,
    /// Sahiplik dönemi; oda sahibi değilken `null`.
    pub instance: Option<u64>,
    pub people: u8,
    pub held: u8,
    /// `open` / `ask` / `closed`.
    pub mode: String,
}

impl ReportDto {
    fn checked(&self) -> Result<Report, ErrorDto> {
        let bad = |d: &str| ErrorDto::BadInput { detail: d.into() };
        let mode = match self.mode.as_str() {
            "open" => Mode::Open,
            "ask" => Mode::Ask,
            "closed" => Mode::Closed,
            _ => return Err(bad("invalid join mode")),
        };
        let max = join::MAX_ROOM as u8;
        if self.rev == 0 || self.people.saturating_add(self.held) > max || (self.instance.is_some() && self.people == 0) {
            return Err(bad("invalid room report"));
        }
        Ok(Report { rev: self.rev, instance: self.instance, people: self.people, held: self.held, mode })
    }
}

fn parse_kind(text: &str) -> Result<InviteKind, ErrorDto> {
    match text {
        "member" => Ok(InviteKind::Member),
        "friend" => Ok(InviteKind::Friend),
        _ => Err(ErrorDto::BadInput { detail: "invite kind must be member or friend".into() }),
    }
}

fn parse_choice(text: &str) -> Result<RestoreChoice, ErrorDto> {
    match text {
        "restore" => Ok(RestoreChoice::Restore),
        "restore-unconfirmed" => Ok(RestoreChoice::RestoreUnconfirmed),
        "skip" => Ok(RestoreChoice::Skip),
        _ => Err(ErrorDto::BadInput { detail: "unknown restore choice".into() }),
    }
}

// ------------------------------------------------------------------ işlemler (Tauri'siz, test edilir)

type R<T> = Result<T, ErrorDto>;

impl AccountIpc {
    pub fn new(flows: Flows) -> AccountIpc {
        AccountIpc { flows, view_seq: Mutex::new(0) }
    }

    pub fn view(&self) -> ViewDto {
        // Numara ve okuma aynı kritik bölümde: daha büyük numaralı cevap daha yeni bir okumadır.
        let mut seq = self.view_seq.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        *seq += 1;
        ViewDto { seq: *seq, ..(&self.flows.view()).into() }
    }

    pub fn connect(&self, on: bool) {
        self.flows.set_connect(on);
    }

    pub fn takeover(&self) {
        self.flows.takeover();
    }

    pub fn retry(&self) {
        self.flows.retry();
    }

    pub fn draft(&self, code: &SecretInput, nick: &str) -> R<DraftDto> {
        Ok(self.flows.draft_account(code.checked()?, checked_nick(nick)?)?.into())
    }

    pub fn discard_draft(&self, draft: &str) -> R<()> {
        self.flows.discard_draft(parse_num(draft)?);
        Ok(())
    }

    pub fn create(&self, draft: &str) -> R<()> {
        Ok(self.flows.create_account(parse_num(draft)?)?)
    }

    pub fn reregister(&self, code: &SecretInput) -> R<()> {
        Ok(self.flows.reregister(code.checked()?)?)
    }

    pub async fn answer_machine(&self, use_here: bool) -> R<()> {
        Ok(self.flows.answer_machine(use_here).await?)
    }

    pub async fn invite_create(&self, kind: &str) -> R<SecretText> {
        let code = self.flows.create_invite(parse_kind(kind)?).await?;
        Ok(SecretText(Zeroizing::new(code)))
    }

    pub fn invite_code(&self, id: &str) -> R<SecretText> {
        Ok(SecretText(Zeroizing::new(self.flows.invite_code(&parse_id(id)?)?)))
    }

    pub fn invite_cancel(&self, id: &str) -> R<()> {
        Ok(self.flows.cancel_invite(parse_id(id)?)?)
    }

    pub fn friend_redeem(&self, code: &SecretInput) -> R<()> {
        Ok(self.flows.redeem_friend_code(code.checked()?)?)
    }

    pub fn friend_remove(&self, id: &str) -> R<()> {
        Ok(self.flows.remove_friend(parse_id(id)?)?)
    }

    pub fn friend_confirm(&self, id: &str) -> R<()> {
        Ok(self.flows.confirm_friend(parse_id(id)?)?)
    }

    pub fn set_nick(&self, nick: &str) -> R<()> {
        Ok(self.flows.set_nick(checked_nick(nick)?)?)
    }

    pub async fn recover(&self, code: &SecretInput, nick: &str) -> R<RecoverDto> {
        Ok(match self.flows.recover(code.checked()?, checked_nick(nick)?).await? {
            RecoverOutcome::Online => RecoverDto::Online,
            RecoverOutcome::Saved(s) => RecoverDto::Saved { status: (&s).into() },
        })
    }

    pub fn finish_restore(&self, choice: &str, backup: Option<&str>) -> R<()> {
        let backup = backup.map(parse_num).transpose()?;
        Ok(self.flows.finish_restore(parse_choice(choice)?, backup)?)
    }

    pub fn room_report(&self, r: &ReportDto) -> R<()> {
        Ok(self.flows.room_report(r.checked()?)?)
    }

    pub fn join_request(&self, friend: &str) -> R<u64> {
        Ok(self.flows.join_request(parse_id(friend)?)?)
    }

    /// Çok uzun SDP denemeyi de bitirir (arayüz ayrıca iptal etmek zorunda kalmaz).
    fn sdp_or_cancel(&self, key: u64, sdp: String) -> R<String> {
        if sdp.len() > MAX_SDP_LEN {
            self.flows.join_cancel(key);
            return Err(ErrorDto::BadInput { detail: "sdp is too long".into() });
        }
        Ok(sdp)
    }

    pub fn join_answer(&self, key: u64, sdp: String) -> R<()> {
        let sdp = self.sdp_or_cancel(key, sdp)?;
        Ok(self.flows.join_answer(key, sdp)?)
    }

    pub fn join_decide(&self, key: u64, accept: bool) -> R<()> {
        Ok(self.flows.join_decide(key, accept)?)
    }

    pub fn join_offer(&self, key: u64, sdp: String) -> R<()> {
        let sdp = self.sdp_or_cancel(key, sdp)?;
        Ok(self.flows.join_offer(key, sdp)?)
    }

    /// Deneme arayüzde bitti. Başarı: sahipte odaya alındı (yeni sayılarla), katılanda karşılandı
    /// (sayısız). Başarısızlık: karşı tarafa iptal.
    pub fn join_finish(&self, key: u64, ok: bool, report: Option<&ReportDto>) -> R<()> {
        if !ok {
            self.flows.join_cancel(key);
            return Ok(());
        }
        match report {
            Some(r) => Ok(self.flows.join_admitted(key, r.checked()?)?),
            None => Ok(self.flows.join_joined(key)?),
        }
    }

    pub fn join_cancel(&self, key: u64) {
        self.flows.join_cancel(key);
    }

    pub async fn delete_server(&self, code: &SecretInput) -> R<()> {
        Ok(self.flows.delete_from_server(code.checked()?).await?)
    }

    pub async fn delete_local(&self) -> R<()> {
        Ok(self.flows.delete_local().await?)
    }

    /// Bağlantıyı kapatır (en çok [`SHUTDOWN_WAIT`]), sonra depoyu kapatır: süren yazma bitene
    /// kadar beklenir ve ardından hiçbir görev ya da komut hesap dosyasına yazamaz. Böylece veri
    /// klasörü kilidi bırakıldıktan sonra yazma olmaz. Bağlantı zamanında kapandıysa `true`.
    pub async fn shutdown(&self) -> bool {
        let clean = tokio::time::timeout(SHUTDOWN_WAIT, self.flows.shutdown()).await.is_ok();
        self.flows.close_store();
        clean
    }
}

// ------------------------------------------------------------------ kurulum

/// Geliştirme ve test derlemesinde (`debug_assertions` ya da `cdp` özelliği) yerel sunucu:
/// `--dev-account-port <port>` → şifresiz `ws://127.0.0.1:<port>/ws`. Dağıtılan exe (özelliksiz
/// sürüm derlemesi) bu kodu içermez (UYELIK §7).
#[cfg(any(debug_assertions, feature = "cdp"))]
fn dev_target() -> Option<Target> {
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let v = if a == "--dev-account-port" { args.next() } else { a.strip_prefix("--dev-account-port=").map(str::to_owned) };
        if let Some(port) = v.and_then(|p| p.parse::<u16>().ok()).filter(|p| *p != 0) {
            return Some(Target::insecure_local(port));
        }
    }
    None
}

#[cfg(not(any(debug_assertions, feature = "cdp")))]
fn dev_target() -> Option<Target> {
    None
}

/// Akış katmanını başlatır, Tauri durumuna koyar ve bildirimleri `account` olayı olarak ana
/// pencereye iletir. Tauri'nin `setup` kancasından çağrılır.
pub fn init(app: &AppHandle, dir: &Path, temporary: bool) {
    let rt = tauri::async_runtime::handle();
    let _enter = rt.inner().enter();
    let opts = Options { machine_id: machine::machine_guid(), connect: false, target: dev_target(), ..Options::default() };
    let (flows, notices) = Flows::start(Store::open(dir, temporary), opts);
    app.manage(AccountIpc::new(flows));
    tauri::async_runtime::spawn(forward(app.clone(), notices));
}

async fn forward(app: AppHandle, mut notices: mpsc::UnboundedReceiver<Notice>) {
    while let Some(n) = notices.recv().await {
        let _ = app.emit_to("main", "account", NoticeDto::from(&n));
    }
}

/// Kapanışta bağlantıyı düzgün kapatır (en çok [`SHUTDOWN_WAIT`]). Ana iş parçacığından,
/// çalışma zamanı dışında çağrılır.
pub fn shutdown(app: &AppHandle) {
    if let Some(ipc) = app.try_state::<AccountIpc>() {
        if !tauri::async_runtime::block_on(ipc.shutdown()) {
            eprintln!("account: the server connection did not close in time");
        }
    }
}

// ------------------------------------------------------------------ Tauri komutları

type St<'a> = tauri::State<'a, AccountIpc>;

/// Komut adları: build.rs, capability ve `generate_handler!` listeleriyle aynı olduğu testte denetlenir.
#[cfg(test)]
pub const COMMANDS: &[&str] = &[
    "account_view",
    "account_connect",
    "account_takeover",
    "account_retry",
    "account_draft",
    "account_discard_draft",
    "account_create",
    "account_reregister",
    "account_answer_machine",
    "account_invite_create",
    "account_invite_code",
    "account_invite_cancel",
    "account_friend_redeem",
    "account_friend_remove",
    "account_friend_confirm",
    "account_set_nick",
    "account_recover",
    "account_finish_restore",
    "account_delete_server",
    "account_delete_local",
    "account_room_report",
    "account_join_request",
    "account_join_answer",
    "account_join_decide",
    "account_join_offer",
    "account_join_finish",
    "account_join_cancel",
];

#[tauri::command]
pub async fn account_view(st: St<'_>) -> R<ViewDto> {
    Ok(st.view())
}

#[tauri::command]
pub async fn account_connect(st: St<'_>, on: bool) -> R<()> {
    st.connect(on);
    Ok(())
}

#[tauri::command]
pub async fn account_takeover(st: St<'_>) -> R<()> {
    st.takeover();
    Ok(())
}

#[tauri::command]
pub async fn account_retry(st: St<'_>) -> R<()> {
    st.retry();
    Ok(())
}

#[tauri::command]
pub async fn account_draft(st: St<'_>, code: SecretInput, nick: String) -> R<DraftDto> {
    st.draft(&code, &nick)
}

#[tauri::command]
pub async fn account_discard_draft(st: St<'_>, draft: String) -> R<()> {
    st.discard_draft(&draft)
}

#[tauri::command]
pub async fn account_create(st: St<'_>, draft: String) -> R<()> {
    st.create(&draft)
}

#[tauri::command]
pub async fn account_reregister(st: St<'_>, code: SecretInput) -> R<()> {
    st.reregister(&code)
}

#[tauri::command]
pub async fn account_answer_machine(st: St<'_>, use_here: bool) -> R<()> {
    st.answer_machine(use_here).await
}

#[tauri::command]
pub async fn account_invite_create(st: St<'_>, kind: String) -> R<SecretText> {
    st.invite_create(&kind).await
}

#[tauri::command]
pub async fn account_invite_code(st: St<'_>, id: String) -> R<SecretText> {
    st.invite_code(&id)
}

#[tauri::command]
pub async fn account_invite_cancel(st: St<'_>, id: String) -> R<()> {
    st.invite_cancel(&id)
}

#[tauri::command]
pub async fn account_friend_redeem(st: St<'_>, code: SecretInput) -> R<()> {
    st.friend_redeem(&code)
}

#[tauri::command]
pub async fn account_friend_remove(st: St<'_>, id: String) -> R<()> {
    st.friend_remove(&id)
}

#[tauri::command]
pub async fn account_friend_confirm(st: St<'_>, id: String) -> R<()> {
    st.friend_confirm(&id)
}

#[tauri::command]
pub async fn account_set_nick(st: St<'_>, nick: String) -> R<()> {
    st.set_nick(&nick)
}

#[tauri::command]
pub async fn account_recover(st: St<'_>, code: SecretInput, nick: String) -> R<RecoverDto> {
    st.recover(&code, &nick).await
}

#[tauri::command]
pub async fn account_finish_restore(st: St<'_>, choice: String, backup: Option<String>) -> R<()> {
    st.finish_restore(&choice, backup.as_deref())
}

#[tauri::command]
pub async fn account_delete_server(st: St<'_>, code: SecretInput) -> R<()> {
    st.delete_server(&code).await
}

#[tauri::command]
pub async fn account_delete_local(st: St<'_>) -> R<()> {
    st.delete_local().await
}

#[cfg(test)]
mod tests;

#[tauri::command]
pub async fn account_room_report(st: St<'_>, report: ReportDto) -> R<()> {
    st.room_report(&report)
}

#[tauri::command]
pub async fn account_join_request(st: St<'_>, friend: String) -> R<u64> {
    st.join_request(&friend)
}

#[tauri::command]
pub async fn account_join_answer(st: St<'_>, key: u64, sdp: String) -> R<()> {
    st.join_answer(key, sdp)
}

#[tauri::command]
pub async fn account_join_decide(st: St<'_>, key: u64, accept: bool) -> R<()> {
    st.join_decide(key, accept)
}

#[tauri::command]
pub async fn account_join_offer(st: St<'_>, key: u64, sdp: String) -> R<()> {
    st.join_offer(key, sdp)
}

#[tauri::command]
pub async fn account_join_finish(st: St<'_>, key: u64, ok: bool, report: Option<ReportDto>) -> R<()> {
    st.join_finish(key, ok, report.as_ref())
}

#[tauri::command]
pub async fn account_join_cancel(st: St<'_>, key: u64) -> R<()> {
    st.join_cancel(key);
    Ok(())
}
