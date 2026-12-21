// Hesap durumları ve hatalarının kullanıcıya gösterilen metinleri. Köprü yalnızca kod verir;
// metni arayüz seçer (sunucudan ya da hata ayrıntısından gelen metin kullanıcıya gösterilmez,
// yalnızca günlüğe yazılır).

import { MAX_ROOM_SIZE } from '../call/protocol'
import { wrongBoxText } from '../codekind'
import type { AccountError, Friend, JoinEnd, JoinFail, Lock, ServerError, Status, Stop } from './types'

export function serverErrorText(e: ServerError): string {
  switch (e) {
    case 'invite-invalid':
      return 'Kod geçersiz ya da iptal edilmiş.'
    case 'invite-expired':
      return 'Kodun süresi dolmuş. Yeni bir kod iste.'
    case 'invite-used':
      return 'Bu kod daha önce kullanılmış. Yeni bir kod iste.'
    case 'invite-kind':
      return 'Bu kod bu iş için değil.'
    case 'no-rights':
      return 'Üyelik daveti hakkın yok. Sunucunun yöneticisi hak verebilir.'
    case 'limit':
      return 'Sunucunun bir sınırına ulaşıldı (üye, arkadaş ya da açık davet sayısı).'
    case 'rate-limited':
      return 'Çok sık istek gönderildi. Biraz sonra yeniden dene.'
    case 'account-exists':
      return 'Bu hesap sunucuda zaten kayıtlı.'
    case 'unknown-account':
      return 'Sunucu bu hesabı tanımıyor.'
    case 'not-friend':
      return 'Bu kişi seni arkadaş olarak eklememiş.'
    case 'profile':
      return 'Sunucu takma adını kabul etmedi.'
    case 'version':
      return 'Sunucu bu uygulama sürümüyle uyumlu değil.'
    default:
      return 'Sunucu isteği reddetti.'
  }
}

function lockText(l: Lock): string {
  switch (l.kind) {
    case 'temporary-data-dir':
      return "Uygulama klasörüne yazılamıyor (geçici klasör kullanılıyor); hesap açılamaz. alp voice'u yazılabilir bir klasöre taşı."
    case 'newer-version':
      return 'Hesap dosyası uygulamanın daha yeni bir sürümüyle yazılmış. Uygulamayı güncelle.'
    case 'unreadable':
      return 'Hesap dosyası (account.json) okunamıyor ya da bozuk; dosyaya dokunulmadı. Hesabını geri almak için alp voice\'u boş bir klasöre kopyala, orada "Üye ol" → "Kurtarma kodum var" ile kurtarma kodunu kullan.'
  }
}

/** `member`: bu klasörde hesap var (yanlış kutu metni buna göre seçilir). */
export function errorText(e: AccountError, member = false): string {
  switch (e.code) {
    case 'no-account':
      return 'Bu klasörde hesap yok.'
    case 'account-exists':
      return 'Bu klasörde zaten bir hesap var.'
    case 'locked':
      return lockText(e.lock)
    case 'bad-code':
      return e.reason === 'checksum'
        ? 'Kod kopyalanırken bozulmuş. Tamamını yeniden kopyala.'
        : e.reason === 'version'
          ? 'Bu kod uygulamanın farklı bir sürümüyle üretilmiş.'
          : e.reason === 'prefix'
            ? 'Bu bir alp voice kodu değil.'
            : 'Kod eksik ya da bozuk. Tamamını kopyaladığından emin ol.'
    case 'wrong-kind':
      return wrongBoxText(e.kind, member)
    case 'wrong-server':
      return 'Bu kod başka bir sunucuya ait. Hesabın yalnızca kendi sunucusundaki kodlarla çalışır.'
    case 'own-code':
      return 'Bu kendi ürettiğin kod. Arkadaşına gönder; o yapıştırsın.'
    case 'wrong-account':
      return 'Bu kurtarma kodu bu klasördeki hesaba ait değil.'
    case 'nick':
      return 'Takma ad geçersiz (boş, çok uzun ya da izin verilmeyen karakterler).'
    case 'busy':
      return 'Önceki işlem henüz bitmedi. Biraz bekleyip yeniden dene.'
    case 'not-found':
      return 'Bu kayıt artık yok (ekran eskimiş olabilir).'
    case 'not-connected':
      return 'Sunucuya bağlı değilsin. Bağlantı gelince yeniden dene.'
    case 'unknown':
      return 'İstek gönderildi ama cevap alınamadı. Sonuç bir sonraki bağlantıda düzelir.'
    case 'rejected':
      return serverErrorText(e.error)
    case 'network':
      return 'Sunucuyla iletişim kurulamadı.'
    case 'store':
      return 'Hesap dosyası yazılamadı.'
    case 'internal':
    case 'bad-input':
      return 'Beklenmeyen bir hata oluştu.'
    case 'join':
      return joinFailText(e.reason)
  }
}

export function joinFailText(f: JoinFail): string {
  switch (f) {
    case 'not-in-room':
      return 'Bu arkadaş şu an katılınabilir bir odada değil.'
    case 'hosting':
      return 'Kendi odan açıkken başka bir odaya katılamazsın. Önce odandan ayrıl.'
    case 'no-attempt':
    case 'wrong-state':
      return 'Bu katılma isteği artık geçerli değil.'
  }
}

/** Katılan için: deneme neden bitti. `null`: ekranda gösterilecek bir şey yok (yeni deneme başladı). */
export function joinEndText(why: JoinEnd, host: string): string | null {
  switch (why) {
    case 'full':
      return `${host} kişisinin odası dolu.`
    case 'refused':
      return `${host} katılma isteğini reddetti.`
    case 'closed':
      return `${host} kişisinin odası artık açık değil (kapandı ya da tek tıkla katılma kapatıldı). Kodla davet hâlâ çalışır.`
    case 'too-frequent':
      return 'Kısa sürede çok fazla istek gönderdin. Bir dakika bekleyip yeniden dene.'
    case 'cancelled':
      return `${host} isteği kabul edemedi (oda kapanmış ya da süre dolmuş olabilir).`
    case 'timeout':
      return `${host} zamanında cevap vermedi. Yeniden deneyebilir ya da kodla davet isteyebilirsin.`
    case 'unreachable':
      return `${host} kişisine ulaşılamadı (çevrimdışı olabilir ya da sunucu bağlantın koptu).`
    case 'friend-changed':
      return 'Arkadaşlık durumu değişti; istek iptal edildi.'
    case 'room-closed':
    case 'room-full':
      return 'İstek iptal edildi.'
    case 'failed':
      return 'Bağlantı bilgisi sunucu üzerinden gönderilemeyecek kadar büyük. Kodla davet kullanın.'
    case 'replaced':
      return null
  }
}

/** Günlüğe yazılacak teknik ayrıntı (kodsuz, sırsız; köprünün sabit metinleri). */
export function errorDetail(e: AccountError): string {
  return 'detail' in e && e.detail ? `${e.code}: ${e.detail}` : e.code
}

function stopText(s: Stop): string {
  switch (s.kind) {
    case 'no-account':
      return 'Hesap yok'
    case 'busy':
      return 'Hesabın başka bir yerde açık'
    case 'replaced':
      return s.reason === 'takeover'
        ? 'Hesabın başka bir yerde açıldı'
        : s.reason === 'key-renewed'
          ? 'Anahtar başka bir kopyada yenilendi'
          : 'Hesap sunucudan silindi'
    case 'stale-cert':
      return 'Bu kopya eski (anahtar başka yerde yenilenmiş)'
    case 'cert-conflict':
      return 'Anahtar çakışması'
    case 'unknown-account':
      return 'Sunucu hesabı tanımıyor'
    case 'unauthorized':
      return 'Sunucu kimliği reddetti'
    case 'version':
      return 'Uygulamayı güncellemen gerekiyor'
    case 'register-failed':
      return `Kayıt olmadı: ${serverErrorText(s.error)}`
    case 'profile':
      return 'Sunucu takma adını reddetti'
    case 'local':
      return 'Hesap dosyası yazılamadı'
  }
}

/** Kısa durum metni (kenar çubuğu, durum çubuğu). */
export function statusText(s: Status): string {
  switch (s.kind) {
    case 'off':
      return 'Çevrimdışı görünüyorsun'
    case 'connecting':
      return 'Sunucuya bağlanılıyor…'
    case 'online':
      return 'Sunucuya bağlı'
    case 'waiting':
      return 'Sunucuya ulaşılamıyor, yeniden denenecek'
    case 'stopped':
      return stopText(s.stop)
  }
}

export type Tone = 'ok' | 'idle' | 'warn' | 'bad'

export function statusTone(s: Status): Tone {
  if (s.kind === 'online') return 'ok'
  if (s.kind === 'off' || s.kind === 'connecting') return 'idle'
  if (s.kind === 'waiting') return 'warn'
  return 'bad'
}

/** Arkadaşın bir satırlık durumu. */
export function friendStatus(f: Friend): string {
  if (f.conflict) return 'anahtar uyuşmuyor'
  if (f.gone) return 'hesabı silinmiş'
  if (!f.confirmed) return 'onayını bekliyor'
  if (!f.mutual) return 'onun onayı bekleniyor'
  if (f.room) return `odada ${f.room.count}/${MAX_ROOM_SIZE}`
  return f.online ? 'çevrimiçi' : 'çevrimdışı'
}

/** Hesap kimliğinin kısa özeti (aynı adlı kişileri ayırt etmek için): `ABCD-EFGH`. */
export function shortId(account: string): string {
  const s = account.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8)
  return s.length > 4 ? `${s.slice(0, 4)}-${s.slice(4)}` : s
}

/** Unix saniyesinden yerel tarih ve saat. */
export function dateText(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString('tr-TR', { dateStyle: 'medium', timeStyle: 'short' })
}

/** Kalan süre ("3 gün", "5 saat", "az kaldı"). */
export function leftText(unixSeconds: number, nowMs = Date.now()): string {
  const s = unixSeconds - nowMs / 1000
  if (s <= 0) return 'süresi doldu'
  if (s >= 86400) return `${Math.floor(s / 86400)} gün`
  if (s >= 3600) return `${Math.floor(s / 3600)} saat`
  if (s >= 120) return `${Math.floor(s / 60)} dakika`
  return 'az kaldı'
}
