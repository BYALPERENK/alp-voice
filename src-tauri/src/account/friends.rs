//! Arkadaş kayıtları üzerindeki saf kurallar (UYELIK §3.4, §3.5, §4.2): sunucudan gelen
//! sertifika ve profilin kabulü, davet kanıtının doğrulanması, liste yedeğinin biçimi.
//!
//! Ağ ve disk yok. flows bunları bir depo güncellemesinin içinde çağırır: değişiklik ya bütünüyle
//! yazılır ya hiç yazılmaz. Sunucudan gelen hiçbir şey listeye kendiliğinden kişi ekleyemez;
//! tek yol, bu hesabın dosyasında duran bir davet sırrıyla doğrulanan kanıttır.

use alp_protocol::addr::ServerAddr;
use alp_protocol::bind::{self, BindInput};
use alp_protocol::cert::Cert;
use alp_protocol::keys::InviteSecret;
use alp_protocol::profile::Profile;
use alp_protocol::wire::{FriendInfo, Proof};
use alp_protocol::{b64, backup};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::store::{AccountFile, Friend, Id, MAX_FRIENDS, MAX_PROCESSED, check_friend};

// ------------------------------------------------------------------ sertifika ve profil

/// Sunucudan gelen bilgi bir arkadaş kaydına uygulanınca ne oldu.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Applied {
    /// Kayıt değişti (yazılmalı, yedek güncellenmeli).
    pub changed: bool,
    /// Kaydedilenle aynı nesilde farklı bir cihaz anahtarı geldi ve reddedildi: kullanıcı uyarılır.
    pub conflict: bool,
    /// Nesil yükseldi (eski nesle ait katılma denemeleri biter, 5. adım).
    pub renewed: bool,
}

/// Sertifikayı kayda uygular: imza geçerli, hesap aynı ve nesil eşit ya da yüksekse kabul.
/// Eski nesil yok sayılır (sunucu geride kalmış olabilir); aynı nesilde farklı anahtar reddedilir.
/// Kaydedilmiş sertifika henüz yoksa (yalnızca koddaki nesil biliniyor) o nesil de kabul edilir:
/// sertifikayı yalnızca ana anahtarın, yani hesap kimliğinin sahibi üretebilir.
pub fn accept_cert(f: &mut Friend, raw: &[u8], out: &mut Applied) {
    let Ok(c) = Cert::parse(raw) else { return };
    if c.account() != &f.account {
        return;
    }
    match c.generation().cmp(&f.generation) {
        std::cmp::Ordering::Less => {}
        std::cmp::Ordering::Equal => match &f.cert {
            Some(p) if p.as_slice() == raw => {}
            Some(_) => out.conflict = true,
            None => {
                f.cert = Some(raw.to_vec());
                out.changed = true;
            }
        },
        std::cmp::Ordering::Greater => {
            f.generation = c.generation();
            f.cert = Some(raw.to_vec());
            out.changed = true;
            out.renewed = true;
        }
    }
}

/// Profili kayda uygular: kaydedilmiş güncel sertifikayla ve bu sunucu için imzalı olmalı,
/// `(nesil, sıra no)` çifti kabul edilmiş olandan büyük olmalı. Nesil yükselince eski ad, yeni
/// neslin profili gelene kadar kalır.
pub fn accept_profile(f: &mut Friend, raw: &[u8], addr: &ServerAddr, out: &mut Applied) {
    let Some(cert) = f.cert.as_deref().and_then(|c| Cert::parse(c).ok()) else { return };
    let Ok(p) = Profile::parse(raw, &cert, addr) else { return };
    if f.nick_version.is_some_and(|v| p.version() <= v) {
        return;
    }
    f.nick = p.nick().to_owned();
    f.nick_version = Some(p.version());
    out.changed = true;
}

/// Arkadaş listesindeki bir girişin sunucudaki hâlini uygular. Yerel listede olmayan hesap için
/// `None` (sunucu kişi ekleyemez).
pub fn apply_info(a: &mut AccountFile, info: &FriendInfo) -> Option<Applied> {
    let addr = a.server_addr()?;
    let f = a.friend_mut(&info.account)?;
    let mut out = Applied::default();
    if let Some(c) = &info.cert {
        accept_cert(f, c, &mut out);
    }
    if let Some(p) = &info.profile {
        accept_profile(f, p, &addr, &mut out);
    }
    Some(out)
}

// ------------------------------------------------------------------ davet kanıtı

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProofResult {
    /// Daha önce işlendi (`proof-ack` ulaşmamıştı): yalnızca yeniden onaylanır.
    AlreadyProcessed,
    /// Sır bu dosyada yok (iptal edildi, kapandı, kurtarmada silindi ya da hiç burada üretilmedi):
    /// doğrulanamaz. Hiçbir şey değişmez; sunucu unutsun diye onaylanır.
    Unknown,
    /// Doğrulandı: kişi sabitlendi (ya da kaydı güncellendi), sır silindi.
    Accepted { friend: Id, nick: String, new: bool },
    /// Doğrulanamadı (sunucu kimliği, sertifikayı ya da adı değiştirmiş olabilir): sır silindi,
    /// kişi eklenmedi. Bir davetin tek kanıtı olur, bu yüzden davet de biter.
    Rejected(&'static str),
}

/// Kanıtı doğrular ve sonucunu dosyaya işler (UYELIK §4.2 adım 4): kabulde kişiyi sabitler,
/// her iki kesin sonuçta sırrı siler ve daveti işlenmiş olarak kaydeder. Çağıran, bu değişiklik
/// diske yazıldıktan SONRA arkadaşlığı bildirir ve `proof-ack` gönderir.
pub fn process_proof(a: &mut AccountFile, p: &Proof, now: u64) -> ProofResult {
    if a.processed_proofs.contains(&p.invite) {
        return ProofResult::AlreadyProcessed;
    }
    let Some(idx) = a.invites.iter().position(|i| i.id == p.invite) else { return ProofResult::Unknown };
    let secret = InviteSecret::from_bytes(*a.invites[idx].secret.bytes());
    let result = verify(a, &secret, p);
    a.invites.remove(idx);
    a.processed_proofs.push(p.invite);
    let excess = a.processed_proofs.len().saturating_sub(MAX_PROCESSED);
    a.processed_proofs.drain(..excess);
    let (cert, profile) = match result {
        Ok(v) => v,
        Err(why) => return ProofResult::Rejected(why),
    };
    let account = *cert.account();
    if let Some(f) = a.friend(&account) {
        // Listedeki kişinin kanıtı, kaydedilenden eski ya da aynı nesilde başka anahtarlı bir
        // sertifika taşıyamaz (sunucu ya da klasörünü çalan biri olabilir).
        let mut probe = f.clone();
        let mut out = Applied::default();
        accept_cert(&mut probe, cert.raw(), &mut out);
        if out.conflict {
            return ProofResult::Rejected("certificate conflicts with the saved one");
        }
        if cert.generation() < f.generation {
            return ProofResult::Rejected("older certificate than the saved one");
        }
    }
    let new = a.friend(&account).is_none();
    if new {
        // Bekleyen arkadaş kodunun davet edeni için bir yer ayrılmıştır.
        let reserved = a.pending_redeem.as_ref().is_some_and(|p| p.inviter != account && a.friend(&p.inviter).is_none());
        if a.friends.len() + usize::from(reserved) >= MAX_FRIENDS {
            return ProofResult::Rejected("friend list is full");
        }
        a.friends.push(Friend {
            account,
            generation: cert.generation(),
            cert: Some(cert.raw().to_vec()),
            nick: profile.nick().to_owned(),
            nick_version: Some(profile.version()),
            added: now,
            confirmed: true,
        });
    } else {
        // Zaten listede (başka bir kodla da eklenmiş ya da yedekten onaysız gelmiş): kişinin
        // kendisi bu daveti kullandığını kanıtladı.
        let addr = a.server_addr().expect("checked in verify");
        let f = a.friend_mut(&account).expect("present");
        let mut out = Applied::default();
        accept_cert(f, cert.raw(), &mut out);
        accept_profile(f, profile.raw(), &addr, &mut out);
        f.confirmed = true;
    }
    a.friends_updated = now;
    let nick = a.friend(&account).map(|f| f.nick.clone()).unwrap_or_default();
    ProofResult::Accepted { friend: account, nick, new }
}

fn verify(a: &AccountFile, secret: &InviteSecret, p: &Proof) -> Result<(Cert, Profile), &'static str> {
    let addr = a.server_addr().ok_or("server address")?;
    let cert = Cert::parse(&p.cert).map_err(|_| "certificate")?;
    if cert.account() == &a.account {
        return Err("own account");
    }
    let profile = Profile::parse(&p.profile, &cert, &addr).map_err(|_| "profile")?;
    let input = BindInput {
        addr: &addr,
        invite_id: &p.invite,
        inviter: &a.account,
        redeemer: cert.account(),
        redeemer_cert_digest: &cert.digest(),
        redeemer_profile_digest: &profile.digest(),
    };
    bind::verify(&secret.bind_key(), &input, &p.bind).map_err(|_| "binding")?;
    Ok((cert, profile))
}

// ------------------------------------------------------------------ liste yedeği

const BACKUP_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackupData {
    v: u32,
    /// Listenin son değiştiği an (Unix saniyesi).
    updated: u64,
    friends: Vec<BackupFriend>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackupFriend {
    #[serde(with = "b64::array")]
    account: Id,
    generation: u32,
    #[serde(with = "opt_bytes")]
    cert: Option<Vec<u8>>,
    nick: String,
    nick_version: Option<(u32, u32)>,
}

/// Geri yüklemeye hazır, doğrulanmış yedek.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    pub updated: u64,
    /// `confirmed` ve `added` geri yüklerken belirlenir.
    pub friends: Vec<Friend>,
}

/// Onaylı arkadaşları yedek anahtarıyla şifreler (§3.5). Onaysız kayıtlar yedeğe girmez:
/// kullanıcı onaylamadığı kişiyi bir sonraki kurtarmada da görmemeli.
pub fn seal_backup(a: &AccountFile) -> Result<Vec<u8>, String> {
    let addr = a.server_addr().ok_or("server address")?;
    let data = BackupData {
        v: BACKUP_VERSION,
        updated: a.friends_updated,
        friends: a
            .friends
            .iter()
            .filter(|f| f.confirmed)
            .map(|f| BackupFriend {
                account: f.account,
                generation: f.generation,
                cert: f.cert.clone(),
                nick: f.nick.clone(),
                nick_version: f.nick_version,
            })
            .collect(),
    };
    let plain = Zeroizing::new(serde_json::to_vec(&data).map_err(|e| e.to_string())?);
    backup::seal(a.backup_key.bytes(), &addr, &a.account, &plain).map_err(|e| e.to_string())
}

/// Sunucudan gelen yedeği açar ve her kaydı dosyadaki kurallarla denetler. Başka hesaba ya da
/// sunucuya ait, değiştirilmiş ya da kurala uymayan yedek reddedilir.
pub fn open_backup(a: &AccountFile, blob: &[u8]) -> Result<Restored, String> {
    let addr = a.server_addr().ok_or("server address")?;
    let plain = backup::open(a.backup_key.bytes(), &addr, &a.account, blob).map_err(|e| format!("backup: {e}"))?;
    alp_protocol::strict_json::check(&plain).map_err(|e| format!("backup json: {e}"))?;
    let data: BackupData = serde_json::from_slice(&plain).map_err(|e| format!("backup json: {e}"))?;
    if data.v != BACKUP_VERSION {
        return Err(format!("backup version {}", data.v));
    }
    if data.friends.len() > MAX_FRIENDS {
        return Err("backup: too many friends".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut friends = Vec::with_capacity(data.friends.len());
    for b in data.friends {
        if !seen.insert(b.account) {
            return Err("backup: duplicate friend".into());
        }
        let f = Friend {
            account: b.account,
            generation: b.generation,
            cert: b.cert,
            nick: b.nick,
            nick_version: b.nick_version,
            added: 0,
            confirmed: false,
        };
        check_friend(&f, &a.account).map_err(|e| format!("backup: {e}"))?;
        friends.push(f);
    }
    Ok(Restored { updated: data.updated, friends })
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

#[cfg(test)]
mod tests;
