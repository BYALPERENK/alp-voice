//! Hesap dosyası `alp-voice-data\account.json` (UYELIK §3.1, §7).
//!
//! - Şema sürümü `v` taşır. Biçimdeki HER değişiklik sürümü artırır; böylece eski bir uygulama
//!   yeni bir dosyayı anlamadan yeniden yazıp alan kaybettiremez. Bütün alanlar her zaman yazılır
//!   (yok değer `null`) ve okurken zorunludur: dosya, ayrıştırılıp yeniden yazıldığında birebir
//!   aynı JSON değerini vermiyorsa (eksik/fazla alan, farklı yazım) okunamaz sayılır. Eksik bir
//!   alan böylece sessizce varsayılana (ör. boş arkadaş listesi) dönüşemez.
//! - Aynı veri klasörünü ikinci bir süreç açamaz (datadir.rs `.lock`), bu yüzden dosyayı tek
//!   süreç yazar; süreç içinde de depo tek bir kilit arkasındadır.
//! - Okunamayan, bozuk ya da daha yeni sürümlü dosyanın üzerine asla yazılmaz: depo
//!   [`State::Locked`] olur ve hiçbir değişiklik kabul etmez. Dosya yerinde bırakılır.
//! - Veri klasörü geçiciyse (exe klasörü yazılamıyor) hesap açılamaz.
//! - Her değişiklik önce bir kopyada yapılır, diske yazılır, ancak yazma başarılıysa bellekteki
//!   hâl değişir. Yazma: `.tmp` → içeriği diske boşalt → yerine taşı (Windows'ta write-through).
//!   Böylece "diske yazılamayan durum ağa gönderilmez" kuralı çağıran tarafta uygulanabilir.
//! - Gizli değerler (cihaz anahtarı, yedek anahtarı, davet sırları) bellekte `Zeroizing` içinde
//!   durur; dosya metni de yazıldıktan/okunduktan sonra sıfırlanır.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use alp_protocol::addr::ServerAddr;
use alp_protocol::b64;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use zeroize::Zeroizing;

pub const FILE: &str = "account.json";
const TMP: &str = "account.json.tmp";
pub const SCHEMA: u32 = 1;
/// 100 arkadaş × ~1,5 KB + davetler; bunun çok üstü bozuk ya da yabancı dosyadır. Yazarken de
/// uygulanır: okunamayacak bir dosya hiç yazılmaz.
const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Liste sınırları (sunucu sınırlarının üstünde; aşan bir değişiklik reddedilir).
pub const MAX_FRIENDS: usize = 500;
pub const MAX_INVITES: usize = 200;
pub const MAX_PROCESSED: usize = 1000;
pub const MAX_MACHINES: usize = 32;

pub type Id = [u8; 32];

// ------------------------------------------------------------------ gizli değerler

/// Sabit boyutlu gizli bayt dizisi: JSON'da base64url, bellekte bırakılınca sıfırlanır,
/// `Debug` çıktısında görünmez.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret<const N: usize>(Zeroizing<[u8; N]>);

impl<const N: usize> Secret<N> {
    pub fn new(b: [u8; N]) -> Self {
        Secret(Zeroizing::new(b))
    }
    pub fn bytes(&self) -> &[u8; N] {
        &self.0
    }
}

impl<const N: usize> std::fmt::Debug for Secret<N> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

impl<const N: usize> Serialize for Secret<N> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let text = Zeroizing::new(b64::encode(self.0.as_ref()));
        s.serialize_str(&text)
    }
}

impl<'de, const N: usize> Deserialize<'de> for Secret<N> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = Zeroizing::new(String::deserialize(d)?);
        let v = Zeroizing::new(b64::decode(&text).map_err(serde::de::Error::custom)?);
        let arr: [u8; N] = v.as_slice().try_into().map_err(|_| serde::de::Error::custom("secret length"))?;
        Ok(Secret::new(arr))
    }
}

// ------------------------------------------------------------------ dosya içeriği

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InviteKind {
    Member,
    Friend,
}

/// Bu hesabın ürettiği, henüz kapanmamış bir davet (UYELIK §4.2). `secret` S'dir: T ve K
/// ondan türetilir. Kanıt yalnızca burada duran davet için kabul edilir; ilk geçerli kanıtla,
/// iptalde ya da sunucu "kullanılmadan kapandı" deyince silinir.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnInvite {
    #[serde(with = "b64::array")]
    pub id: Id,
    pub secret: Secret<16>,
    pub kind: InviteKind,
    /// Unix saniyesi; sunucunun bildirdiği son geçerlilik.
    pub expires: u64,
}

/// Sabitlenmiş arkadaş (UYELIK §3.4). Yerel liste esastır; çevrimiçi/karşılıklılık bilgisi
/// sunucudan gelir ve burada tutulmaz.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Friend {
    #[serde(with = "b64::array")]
    pub account: Id,
    /// Kabul edilen en yüksek nesil. Sertifika henüz görülmediyse koddaki nesil (alt sınır).
    pub generation: u32,
    /// O neslin ham sertifikası; henüz görülmediyse yok.
    #[serde(with = "opt_bytes")]
    pub cert: Option<Vec<u8>>,
    /// Gösterilen ad. `nick_version` yoksa yalnızca koddaki doğrulanmamış önizlemedir.
    pub nick: String,
    /// Kabul edilen son profilin kendi `(nesil, sıra no)` çifti.
    pub nick_version: Option<(u32, u32)>,
    /// Unix saniyesi.
    pub added: u64,
    /// Yedekten "klasörüm başkasının eline geçmiş olabilir" seçilerek geri yüklendiyse false:
    /// kullanıcı tek tek onaylayana kadar etkin değildir (UYELIK §3.5).
    pub confirmed: bool,
}

/// Hesap açılırken, sunucu kaydı onaylanana kadar tutulur: uygulama kayıt cevabını almadan
/// kapanırsa bir sonraki açılışta aynı kayıt yinelenir.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingRegister {
    /// Üyelik davetinin S'si.
    pub secret: Secret<16>,
    /// Davet eden (ilk yönetici davetinde yok).
    #[serde(with = "opt_array")]
    pub inviter: Option<Id>,
}

/// Üyeyken yapıştırılan arkadaş kodu (`ALPA1`), sunucu kesin cevap verene kadar. Arkadaş
/// listesine bu sırada dokunulmaz (yedeğe de girmez); davet eden yalnızca burada durur ve
/// sunucuya arkadaş olarak bildirilir. Kesin başarıda listeye eklenir (ya da onaylanır), kesin
/// rette yalnızca bu kayıt silinir. Cevap alınamazsa aynı kullanım (aynı belirteç, profil ve
/// bağlama değeri) her girişte yinelenir; sunucu tamamlanmış kullanımın yinelemesine de başarı der.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingRedeem {
    pub secret: Secret<16>,
    #[serde(with = "b64::array")]
    pub inviter: Id,
    /// Koddaki nesil (alt sınır) ve doğrulanmamış ad önizlemesi.
    pub generation: u32,
    pub nick: String,
    /// Kullanımda gönderilen profil (yinelemede aynısı gider).
    #[serde(with = "b64::bytes")]
    pub profile: Vec<u8>,
}

/// Bu hesabın kullanıldığı bilgisayarlar: `HMAC(salt, MachineGuid)`. Sunucuya gönderilmez
/// (UYELIK §5). Yalnızca zipleyip paylaşma kazasını yakalar, güvenlik önlemi değildir.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Machines {
    pub salt: Secret<32>,
    #[serde(with = "id_list")]
    pub known: Vec<Id>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountFile {
    pub v: u32,
    /// Kanonik sunucu adresi; klasör başına tek hesap, tek sunucu.
    pub server: String,
    #[serde(with = "b64::array")]
    pub account: Id,
    pub device_secret: Secret<32>,
    #[serde(with = "b64::bytes")]
    pub cert: Vec<u8>,
    pub backup_key: Secret<32>,
    /// Kendi son imzalı profilim (ham kayıt).
    #[serde(with = "b64::bytes")]
    pub profile: Vec<u8>,
    pub pending_register: Option<PendingRegister>,
    pub pending_redeem: Option<PendingRedeem>,
    /// İşlenmiş (kabul ya da kesin ret) ama sunucunun hâlâ listelediği kanıtların davet
    /// kimlikleri: `proof-ack` ulaşmadan kapanılırsa yeniden gelen kanıt tekrar işlenmez,
    /// yalnızca yeniden onaylanır. Sunucu listelemediği an listeden çıkar.
    #[serde(with = "id_list")]
    pub processed_proofs: Vec<Id>,
    /// Klasör kaybından sonra kurtarıldı ve liste yedeği kararı henüz verilmedi: bu sürece
    /// sunucu listesiyle uzlaştırma ve `backup-put` yapılmaz (boş liste her şeyi silmesin).
    pub restore_pending: bool,
    pub machines: Machines,
    pub invites: Vec<OwnInvite>,
    pub friends: Vec<Friend>,
    /// Arkadaş listesinin son değiştiği an (Unix saniyesi); yedekte gösterilir.
    pub friends_updated: u64,
}

impl AccountFile {
    pub fn server_addr(&self) -> Option<ServerAddr> {
        ServerAddr::parse(&self.server).ok()
    }

    pub fn friend(&self, id: &Id) -> Option<&Friend> {
        self.friends.iter().find(|f| &f.account == id)
    }

    pub fn friend_mut(&mut self, id: &Id) -> Option<&mut Friend> {
        self.friends.iter_mut().find(|f| &f.account == id)
    }

    pub fn invite(&self, id: &Id) -> Option<&OwnInvite> {
        self.invites.iter().find(|i| &i.id == id)
    }

    /// Kalıcı tutarlılık denetimi; okurken ve her yazmadan önce. Başarısızsa dosya okunamaz
    /// sayılır ya da değişiklik yazılmaz.
    fn validate(&self) -> Result<(), String> {
        use alp_protocol::cert::Cert;
        use alp_protocol::profile::Profile;
        use std::collections::HashSet;
        if self.v != SCHEMA {
            return Err("schema version".into());
        }
        let addr = self.server_addr().ok_or("server address")?;
        let cert = Cert::parse(&self.cert).map_err(|e| format!("certificate: {e}"))?;
        if cert.account() != &self.account {
            return Err("certificate account".into());
        }
        let device = ed25519_dalek::SigningKey::from_bytes(self.device_secret.bytes());
        if device.verifying_key().as_bytes() != cert.device() {
            return Err("device key does not match the certificate".into());
        }
        // Kendi profilim güncel sertifikayla ve bu sunucu için imzalı olmalı.
        Profile::parse(&self.profile, &cert, &addr).map_err(|e| format!("own profile: {e}"))?;
        if self.friends.len() > MAX_FRIENDS
            || self.invites.len() > MAX_INVITES
            || self.processed_proofs.len() > MAX_PROCESSED
            || self.machines.known.len() > MAX_MACHINES
        {
            return Err("list too long".into());
        }
        let mut seen = HashSet::new();
        for f in &self.friends {
            if !seen.insert(f.account) {
                return Err("friend list".into());
            }
            check_friend(f, &self.account)?;
        }
        let mut seen = HashSet::new();
        for i in &self.invites {
            if !seen.insert(i.id) {
                return Err("invite list".into());
            }
            if alp_protocol::keys::InviteSecret::from_bytes(*i.secret.bytes()).invite_id() != i.id {
                return Err("invite id does not match its secret".into());
            }
        }
        if !all_unique(&self.processed_proofs) || !all_unique(&self.machines.known) {
            return Err("duplicate ids".into());
        }
        if let Some(r) = &self.pending_redeem {
            let probe = Friend {
                account: r.inviter,
                generation: r.generation,
                cert: None,
                nick: r.nick.clone(),
                nick_version: None,
                added: 0,
                confirmed: true,
            };
            check_friend(&probe, &self.account).map_err(|e| format!("pending redeem: {e}"))?;
            Profile::parse(&r.profile, &cert, &addr).map_err(|e| format!("pending redeem profile: {e}"))?;
        }
        if self.pending_register.is_some() && self.pending_redeem.is_some() {
            return Err("both register and redeem pending".into());
        }
        Ok(())
    }
}

/// Tek bir arkadaş kaydının kendi içinde tutarlılığı (dosyada ve liste yedeğinde aynı kural).
pub(crate) fn check_friend(f: &Friend, own: &Id) -> Result<(), String> {
    if &f.account == own || f.generation == 0 || alp_protocol::keys::public_key(&f.account).is_err() {
        return Err("friend record".into());
    }
    if alp_protocol::nick::validate(&f.nick).is_err() {
        return Err("friend nickname".into());
    }
    if let Some(raw) = &f.cert {
        let c = alp_protocol::cert::Cert::parse(raw).map_err(|e| format!("friend certificate: {e}"))?;
        if c.account() != &f.account || c.generation() != f.generation {
            return Err("friend certificate does not match the record".into());
        }
    }
    if f.nick_version.is_some_and(|(g, s)| g == 0 || s == 0 || g > f.generation) {
        return Err("friend profile version".into());
    }
    Ok(())
}

fn all_unique(ids: &[Id]) -> bool {
    let mut seen = std::collections::HashSet::new();
    ids.iter().all(|i| seen.insert(*i))
}

/// JSON değeri içindeki bütün metinleri (gizli anahtarların base64'ü dahil) bırakılırken sıfırlar.
struct WipedValue(serde_json::Value);

impl Drop for WipedValue {
    fn drop(&mut self) {
        fn wipe(v: &mut serde_json::Value) {
            use zeroize::Zeroize;
            match v {
                serde_json::Value::String(s) => s.zeroize(),
                serde_json::Value::Array(a) => a.iter_mut().for_each(wipe),
                serde_json::Value::Object(m) => m.values_mut().for_each(wipe),
                _ => {}
            }
        }
        wipe(&mut self.0);
    }
}

mod opt_bytes {
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(v: &Option<Vec<u8>>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(b) => alp_protocol::b64::bytes::serialize(b, s),
            None => s.serialize_none(),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Vec<u8>>, D::Error> {
        match Option::<String>::deserialize(d)? {
            Some(s) => alp_protocol::b64::decode(&s).map(Some).map_err(serde::de::Error::custom),
            None => Ok(None),
        }
    }
}

mod opt_array {
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(v: &Option<[u8; 32]>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(b) => alp_protocol::b64::array::serialize(b, s),
            None => s.serialize_none(),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<[u8; 32]>, D::Error> {
        match Option::<String>::deserialize(d)? {
            Some(s) => alp_protocol::b64::decode_fixed(&s).map(Some).map_err(serde::de::Error::custom),
            None => Ok(None),
        }
    }
}

mod id_list {
    use serde::{Deserialize, Deserializer, Serializer, ser::SerializeSeq};
    pub fn serialize<S: Serializer>(v: &[[u8; 32]], s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(v.len()))?;
        for id in v {
            seq.serialize_element(&alp_protocol::b64::encode(id))?;
        }
        seq.end()
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<[u8; 32]>, D::Error> {
        Vec::<String>::deserialize(d)?
            .iter()
            .map(|s| alp_protocol::b64::decode_fixed(s).map_err(serde::de::Error::custom))
            .collect()
    }
}

// ------------------------------------------------------------------ depo

#[derive(Debug)]
pub enum State {
    /// Hesap yok; açılabilir.
    Empty,
    Ready(Box<AccountFile>),
    /// Hesap açılamaz ve dosyaya dokunulmaz.
    Locked(LockReason),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockReason {
    /// Veri klasörü geçici: hesap açılamaz (dosya da yoktur).
    TemporaryDataDir,
    /// Dosya var ama okunamıyor ya da bozuk.
    Unreadable(String),
    /// Daha yeni bir uygulama sürümünün dosyası.
    NewerVersion(u32),
}

#[derive(Debug)]
pub enum StoreError {
    /// Hesap yok ya da depo kilitli.
    NoAccount,
    /// Zaten bir hesap var (ya da diskte beklenmedik bir dosya belirdi).
    Exists,
    Locked(LockReason),
    Io(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::NoAccount => f.write_str("no account"),
            StoreError::Exists => f.write_str("an account already exists"),
            StoreError::Locked(r) => write!(f, "account file locked: {r:?}"),
            StoreError::Io(e) => write!(f, "account file: {e}"),
        }
    }
}

pub struct Store {
    dir: PathBuf,
    state: State,
    /// Kapanışta kapatıldı: bundan sonra diske hiçbir şey yazılmaz (veri klasörü kilidi bırakılacak).
    closed: bool,
}

impl Store {
    /// `temporary`: veri klasörü geçici (bkz. datadir.rs). Dosya yoksa `Empty`, varsa okunur.
    pub fn open(dir: &Path, temporary: bool) -> Store {
        let state = if temporary { State::Locked(LockReason::TemporaryDataDir) } else { read_state(&dir.join(FILE)) };
        // Yarıda kalmış bir yazmanın `.tmp`'si gizli anahtar taşıyabilir. Asıl dosya hiçbir an
        // eksik kalmadığından (yerine koyma atomik) `.tmp` hiçbir zaman tek doğru kopya değildir:
        // ya asıl dosyadan eski/yeni bir hâl, ya da hiç tamamlanmamış bir hesap açılışıdır
        // (o durumda sunucuya da gönderilmemiştir). Asıl dosya okunamıyorsa elle kurtarma için
        // dokunulmaz.
        if matches!(state, State::Empty | State::Ready(_)) {
            let _ = fs::remove_file(dir.join(TMP));
        }
        Store { dir: dir.to_path_buf(), state, closed: false }
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    /// Kapanış: bundan sonra `create`/`update`/`delete` yazmadan hata döner. Okuma sürer.
    pub fn close(&mut self) {
        self.closed = true;
    }

    fn writable(&self) -> Result<(), StoreError> {
        if self.closed { Err(StoreError::Io("the account store is closed (the app is exiting)".into())) } else { Ok(()) }
    }

    pub fn account(&self) -> Option<&AccountFile> {
        match &self.state {
            State::Ready(a) => Some(a),
            _ => None,
        }
    }

    /// Yeni hesabı yazar. Yalnızca depo boşken ve diskte dosya yokken.
    pub fn create(&mut self, file: AccountFile) -> Result<(), StoreError> {
        match &self.state {
            State::Empty => {}
            State::Ready(_) => return Err(StoreError::Exists),
            State::Locked(r) => return Err(StoreError::Locked(r.clone())),
        }
        self.writable()?;
        file.validate().map_err(StoreError::Io)?;
        write_atomic(&self.dir, &file, false)?;
        self.state = State::Ready(Box::new(file));
        Ok(())
    }

    /// Değişikliği bir kopyada yapar, kopyayı diske yazar; başarılıysa bellekteki hâli
    /// değiştirir. `f` hata dönerse hiçbir şey yazılmaz.
    pub fn update<R, E>(&mut self, f: impl FnOnce(&mut AccountFile) -> Result<R, E>) -> Result<Result<R, E>, StoreError> {
        let current = match &self.state {
            State::Ready(a) => a,
            State::Locked(r) => return Err(StoreError::Locked(r.clone())),
            State::Empty => return Err(StoreError::NoAccount),
        };
        let mut next = current.clone();
        let r = match f(&mut next) {
            Ok(r) => r,
            Err(e) => return Ok(Err(e)),
        };
        if *next != **current {
            self.writable()?;
            next.validate().map_err(|e| StoreError::Io(format!("refusing to write an invalid account: {e}")))?;
            write_atomic(&self.dir, &next, true)?;
            self.state = State::Ready(next);
        }
        Ok(Ok(r))
    }

    /// Hesap dosyasını siler (sunucudan silindikten ya da "bu kopyadan sil" seçildikten sonra).
    pub fn delete(&mut self) -> Result<(), StoreError> {
        if !matches!(self.state, State::Ready(_)) {
            return Err(StoreError::NoAccount);
        }
        self.writable()?;
        match fs::remove_file(self.dir.join(FILE)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StoreError::Io(e.to_string())),
        }
        let _ = fs::remove_file(self.dir.join(TMP));
        self.state = State::Empty;
        Ok(())
    }
}

fn read_state(path: &Path) -> State {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return State::Empty,
        Err(e) => return State::Locked(LockReason::Unreadable(e.to_string())),
    };
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return State::Locked(LockReason::Unreadable("not a regular file or too large".into()));
    }
    let mut buf = Zeroizing::new(Vec::with_capacity(meta.len() as usize));
    if let Err(e) = File::open(path).and_then(|f| f.take(MAX_BYTES + 1).read_to_end(&mut buf)) {
        return State::Locked(LockReason::Unreadable(e.to_string()));
    }
    if buf.len() as u64 > MAX_BYTES {
        return State::Locked(LockReason::Unreadable("too large".into()));
    }
    match parse(&buf) {
        Ok(a) => State::Ready(Box::new(a)),
        Err(r) => State::Locked(r),
    }
}

fn parse(buf: &[u8]) -> Result<AccountFile, LockReason> {
    // Önce yalnızca sürüm: daha yeni bir biçimi tam ayrıştırmayı denemeden tanı.
    #[derive(Deserialize)]
    struct Head {
        v: u32,
    }
    alp_protocol::strict_json::check(buf).map_err(|e| LockReason::Unreadable(format!("json: {e}")))?;
    let head: Head = serde_json::from_slice(buf).map_err(|e| LockReason::Unreadable(format!("json: {e}")))?;
    if head.v > SCHEMA {
        return Err(LockReason::NewerVersion(head.v));
    }
    if head.v != SCHEMA {
        return Err(LockReason::Unreadable(format!("unknown schema version {}", head.v)));
    }
    let raw = WipedValue(serde_json::from_slice(buf).map_err(|e| LockReason::Unreadable(format!("json: {e}")))?);
    let a: AccountFile = serde_json::from_slice(buf).map_err(|e| LockReason::Unreadable(format!("json: {e}")))?;
    // Eksik alan ya da farklı yazım: yeniden yazınca aynı değer çıkmalı (modül belgesi).
    let again = WipedValue(serde_json::to_value(&a).map_err(|e| LockReason::Unreadable(e.to_string()))?);
    if again.0 != raw.0 {
        return Err(LockReason::Unreadable("missing fields or non-canonical values".into()));
    }
    a.validate().map_err(LockReason::Unreadable)?;
    Ok(a)
}

/// `overwrite == false`: yalnızca ilk oluşturma; diskte dosya varsa (ne olursa olsun) başarısız olur.
fn write_atomic(dir: &Path, file: &AccountFile, overwrite: bool) -> Result<(), StoreError> {
    let io = |e: std::io::Error| {
        if e.kind() == std::io::ErrorKind::AlreadyExists { StoreError::Exists } else { StoreError::Io(e.to_string()) }
    };
    let text = Zeroizing::new(serde_json::to_vec_pretty(file).map_err(|e| StoreError::Io(e.to_string()))?);
    if text.len() as u64 > MAX_BYTES {
        return Err(StoreError::Io("account file would be too large".into()));
    }
    let tmp = dir.join(TMP);
    // Yalnızca kendi oluşturduğumuz geçici dosyaya yazılır (var olan dosya ya da bağlantı
    // izlenmez). Açılışta silinemeyen eski bir `.tmp` varsa bir kez silinip yeniden denenir.
    let created = File::options().write(true).create_new(true).open(&tmp).or_else(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            fs::remove_file(&tmp)?;
            File::options().write(true).create_new(true).open(&tmp)
        } else {
            Err(e)
        }
    });
    let mut f = created.map_err(|e| StoreError::Io(e.to_string()))?;
    let res = (|| {
        f.write_all(&text)?;
        f.sync_all()?;
        drop(f);
        replace(&tmp, &dir.join(FILE), overwrite)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res.map_err(io)
}

/// `tmp`'yi `dest`'in yerine koyar (atomik). Windows'ta yeniden adlandırma da diske boşaltılır.
/// `overwrite == false` iken `dest` varsa `AlreadyExists` hatası.
#[cfg(windows)]
fn replace(tmp: &Path, dest: &Path, overwrite: bool) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (a, b) = (wide(tmp), wide(dest));
    // SAFETY: iki yol da NUL ile biten geçerli UTF-16 dizileri; çağrı boyunca yaşıyorlar.
    let flags = if overwrite { MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH } else { MOVEFILE_WRITE_THROUGH };
    let ok = unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), flags) };
    if ok == 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(not(windows))]
fn replace(tmp: &Path, dest: &Path, overwrite: bool) -> std::io::Result<()> {
    if !overwrite && dest.exists() {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(tmp, dest)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use alp_protocol::cert::Cert;
    use alp_protocol::keys::{Seed, new_device_key};
    use alp_protocol::profile::Profile;

    pub fn temp_dir(name: &str) -> PathBuf {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("alp-voice-store-{name}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    pub fn sample(server: &str) -> AccountFile {
        let seed = Seed::generate().unwrap();
        let device = new_device_key().unwrap();
        let cert = Cert::issue(&seed.master_key(), &device.verifying_key(), 1).unwrap();
        let addr = ServerAddr::parse(server).unwrap();
        let profile = Profile::sign(&device, &cert, &addr, 1, "Ali").unwrap();
        AccountFile {
            v: SCHEMA,
            server: server.into(),
            account: seed.account_id(),
            device_secret: Secret::new(device.to_bytes()),
            cert: cert.raw().to_vec(),
            backup_key: Secret::new(*seed.backup_key()),
            profile: profile.raw().to_vec(),
            pending_register: None,
            pending_redeem: None,
            processed_proofs: vec![],
            restore_pending: false,
            machines: Machines { salt: Secret::new([5; 32]), known: vec![[6; 32]] },
            invites: vec![OwnInvite {
                id: alp_protocol::keys::InviteSecret::from_bytes([8; 16]).invite_id(),
                secret: Secret::new([8; 16]),
                kind: InviteKind::Friend,
                expires: 99,
            }],
            friends: vec![Friend {
                account: Seed::from_bytes([9; 16]).account_id(),
                generation: 2,
                cert: None,
                nick: "Veli".into(),
                nick_version: None,
                added: 5,
                confirmed: true,
            }],
            friends_updated: 5,
        }
    }

    #[test]
    fn create_reopen_update_delete() {
        let d = temp_dir("roundtrip");
        let mut s = Store::open(&d, false);
        assert!(matches!(s.state(), State::Empty));
        let a = sample("ornek.com");
        s.create(a.clone()).unwrap();
        assert!(matches!(s.create(a.clone()), Err(StoreError::Exists)));
        assert_eq!(Store::open(&d, false).account(), Some(&a));
        // Hata dönen değişiklik hiçbir şey yazmaz.
        let r: Result<(), &str> = s
            .update(|f| {
                f.friends.clear();
                Err("vazgeç")
            })
            .unwrap();
        assert!(r.is_err());
        assert_eq!(Store::open(&d, false).account(), Some(&a));
        s.update(|f| {
            f.friends.clear();
            Ok::<_, ()>(())
        })
        .unwrap()
        .unwrap();
        assert!(Store::open(&d, false).account().unwrap().friends.is_empty());
        assert!(!d.join(TMP).exists());
        // Geçersiz bir hâl yazılmaz.
        let r = s.update(|f| {
            f.cert[20] ^= 1;
            Ok::<_, ()>(())
        });
        assert!(matches!(r, Err(StoreError::Io(_))));
        assert!(Store::open(&d, false).account().is_some());
        s.delete().unwrap();
        assert!(matches!(Store::open(&d, false).state(), State::Empty));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn never_touches_bad_or_newer_files() {
        let d = temp_dir("bad");
        for (content, newer) in [
            (b"{not json".to_vec(), false),
            (br#"{"v":1,"v":1}"#.to_vec(), false),
            (br#"{"v":2,"something":"new"}"#.to_vec(), true),
            (br#"{"v":0}"#.to_vec(), false),
        ] {
            fs::write(d.join(FILE), &content).unwrap();
            let mut s = Store::open(&d, false);
            match s.state() {
                State::Locked(LockReason::NewerVersion(2)) => assert!(newer),
                State::Locked(LockReason::Unreadable(_)) => assert!(!newer),
                other => panic!("{other:?}"),
            }
            assert!(s.create(sample("ornek.com")).is_err());
            assert!(s.update(|_| Ok::<_, ()>(())).is_err());
            assert!(s.delete().is_err());
            assert_eq!(fs::read(d.join(FILE)).unwrap(), content);
        }
        // Yapısı doğru ama anahtarı sertifikayla uyuşmayan dosya da okunamaz sayılır.
        let mut a = sample("ornek.com");
        a.device_secret = Secret::new([1; 32]);
        let text = serde_json::to_vec(&a).unwrap();
        fs::write(d.join(FILE), &text).unwrap();
        assert!(matches!(Store::open(&d, false).state(), State::Locked(LockReason::Unreadable(_))));
        assert_eq!(fs::read(d.join(FILE)).unwrap(), text);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn missing_or_extra_fields_lock_the_file() {
        let d = temp_dir("fields");
        let a = sample("ornek.com");
        let full: serde_json::Value = serde_json::to_value(&a).unwrap();
        for key in ["friends", "invites", "restore_pending", "pending_register", "processed_proofs"] {
            let mut v = full.clone();
            v.as_object_mut().unwrap().remove(key);
            fs::write(d.join(FILE), serde_json::to_vec(&v).unwrap()).unwrap();
            assert!(matches!(Store::open(&d, false).state(), State::Locked(LockReason::Unreadable(_))), "{key}");
        }
        let mut v = full.clone();
        v["friends"][0].as_object_mut().unwrap().remove("confirmed");
        fs::write(d.join(FILE), serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(matches!(Store::open(&d, false).state(), State::Locked(_)));
        let mut v = full.clone();
        v["extra"] = serde_json::json!(1);
        fs::write(d.join(FILE), serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(matches!(Store::open(&d, false).state(), State::Locked(_)));
        // Yazdığımız dosya birebir geri okunur.
        fs::write(d.join(FILE), serde_json::to_vec_pretty(&a).unwrap()).unwrap();
        assert_eq!(Store::open(&d, false).account(), Some(&a));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn inconsistent_records_are_refused() {
        let d = temp_dir("consistency");
        let mut s = Store::open(&d, false);
        s.create(sample("ornek.com")).unwrap();
        let other = sample("ornek.com");
        let refuse = |s: &mut Store, f: &dyn Fn(&mut AccountFile)| {
            let before = s.account().cloned();
            assert!(s.update(|a| {
                f(a);
                Ok::<_, ()>(())
            })
            .is_err());
            assert_eq!(s.account().cloned(), before);
            assert_eq!(Store::open(&d, false).account().cloned(), before);
        };
        // Başka hesabın sertifikası arkadaş kaydında.
        refuse(&mut s, &|a| a.friends[0].cert = Some(other.cert.clone()));
        // Kendi profilim başka cihazın imzasıyla.
        refuse(&mut s, &|a| a.profile = other.profile.clone());
        // Başka sunucu için imzalı profil.
        refuse(&mut s, &|a| a.server = "baska.com".into());
        // Davet kimliği sırrına uymuyor.
        refuse(&mut s, &|a| a.invites[0].id = [1; 32]);
        // Sürüm değişmiş.
        refuse(&mut s, &|a| a.v = 2);
        // Kurala uymayan ad.
        refuse(&mut s, &|a| a.friends[0].nick = "x".repeat(33));
        // Liste sınırı.
        refuse(&mut s, &|a| {
            for i in 0..=MAX_FRIENDS {
                let mut f = a.friends[0].clone();
                f.account = Seed::from_bytes([(i % 256) as u8, (i / 256) as u8, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7]).account_id();
                a.friends.push(f);
            }
        });
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn leftover_tmp_is_removed_and_create_never_overwrites() {
        let d = temp_dir("tmpfile");
        fs::write(d.join(TMP), b"secret leftovers").unwrap();
        let mut s = Store::open(&d, false);
        assert!(!d.join(TMP).exists());
        // Kontrolden sonra dışarıdan bir dosya belirirse ilk oluşturma onu ezmez.
        fs::write(d.join(FILE), b"foreign").unwrap();
        assert!(matches!(s.create(sample("ornek.com")), Err(StoreError::Exists)));
        assert_eq!(fs::read(d.join(FILE)).unwrap(), b"foreign");
        assert!(!d.join(TMP).exists());
        // Okunamayan asıl dosya varken `.tmp`'ye dokunulmaz.
        fs::write(d.join(TMP), b"maybe useful").unwrap();
        let _ = Store::open(&d, false);
        assert!(d.join(TMP).exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn temporary_dir_cannot_hold_an_account() {
        let d = temp_dir("tmp");
        let mut s = Store::open(&d, true);
        assert!(matches!(s.create(sample("ornek.com")), Err(StoreError::Locked(LockReason::TemporaryDataDir))));
        assert!(!d.join(FILE).exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn secrets_are_not_in_debug_output() {
        let a = sample("ornek.com");
        let dbg = format!("{a:?}");
        assert!(!dbg.contains(&b64::encode(a.device_secret.bytes())));
        assert!(dbg.contains("Secret(..)"));
    }
}
