//! "Bu hesap bu bilgisayarda kullanılsın mı?" sorusu (UYELIK §5).
//!
//! Hesabın kullanıldığı bilgisayarlar `HMAC-SHA256(yerel tuz, MachineGuid)` olarak hesap
//! dosyasında tutulur ve sunucuya gönderilmez. Bu yalnızca klasörünü zipleyip paylaşan
//! kişinin kazasını yakalar; dosyayı ele geçiren biri listeyi kolayca düzenleyebilir, yani
//! bir güvenlik sınırı DEĞİLDİR.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use super::store::{Id, Machines};

/// Bu bilgisayarın etiketini hesaplar. MachineGuid okunamazsa `None`.
pub fn tag(machines: &Machines, machine_id: Option<&str>) -> Option<Id> {
    let id = machine_id?;
    let mut mac = Hmac::<Sha256>::new_from_slice(machines.salt.bytes()).expect("HMAC accepts any key length");
    mac.update(b"ALPVOICE/1/machine\0");
    mac.update(id.as_bytes());
    Some(mac.finalize().into_bytes().into())
}

/// Bilgisayar listede yoksa `true`: bağlanmadan önce sorulmalı. Kimlik okunamazsa her açılışta
/// sorulur (cevap hatırlanamaz), çünkü amaç kazara taşınmış kopyayı yakalamak.
pub fn needs_question(machines: &Machines, machine_id: Option<&str>) -> bool {
    tag(machines, machine_id).is_none_or(|t| !machines.known.contains(&t))
}

/// "Kullan" cevabından sonra bilgisayarı listeye ekler (kimlik okunamazsa hiçbir şey yapmaz).
/// Liste en çok [`MAX_MACHINES`](super::store::MAX_MACHINES) kayıt tutar; eskiler düşer.
pub fn remember(machines: &mut Machines, machine_id: Option<&str>) {
    if let Some(t) = tag(machines, machine_id) {
        if !machines.known.contains(&t) {
            machines.known.push(t);
            let excess = machines.known.len().saturating_sub(super::store::MAX_MACHINES);
            machines.known.drain(..excess);
        }
    }
}

/// `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` (64 bit görünüm). Okunamazsa `None`.
#[cfg(windows)]
pub fn machine_guid() -> Option<String> {
    use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY, RegGetValueW};
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (key, value) = (wide("SOFTWARE\\Microsoft\\Cryptography"), wide("MachineGuid"));
    let mut buf = [0u16; 128];
    let mut len = (buf.len() * 2) as u32;
    // SAFETY: anahtar/değer adları NUL ile biten UTF-16; `buf` ve `len` çağrı boyunca geçerli,
    // `len` tamponun bayt boyunu taşıyor.
    let rc = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return None;
    }
    let chars = (len as usize / 2).min(buf.len());
    let s = String::from_utf16(&buf[..chars]).ok()?;
    let s = s.trim_end_matches('\0').trim().to_string();
    (!s.is_empty()).then_some(s)
}

#[cfg(not(windows))]
pub fn machine_guid() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::store::Secret;

    #[test]
    fn question_only_on_unknown_machines() {
        let mut m = Machines { salt: Secret::new([1; 32]), known: vec![] };
        assert!(needs_question(&m, Some("guid-a")));
        assert!(needs_question(&m, None));
        remember(&mut m, None);
        assert!(m.known.is_empty());
        remember(&mut m, Some("guid-a"));
        remember(&mut m, Some("guid-a"));
        assert_eq!(m.known.len(), 1);
        assert!(!needs_question(&m, Some("guid-a")));
        assert!(needs_question(&m, Some("guid-b")));
        assert!(needs_question(&m, None));
        // Başka tuzla aynı bilgisayar farklı görünür (listeler hesaplar arasında eşleştirilemez).
        let other = Machines { salt: Secret::new([2; 32]), known: m.known.clone() };
        assert!(needs_question(&other, Some("guid-a")));
        for i in 0..40 {
            remember(&mut m, Some(&format!("g{i}")));
        }
        assert_eq!(m.known.len(), 32);
    }

    #[cfg(windows)]
    #[test]
    fn reads_this_machines_guid() {
        let g = machine_guid().expect("MachineGuid");
        assert_eq!(g.len(), 36, "{g}");
    }
}
