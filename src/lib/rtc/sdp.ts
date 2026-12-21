// Karşı taraftan gelen SDP'nin uygulanmadan önce denetlenmesi (docs/MIMARI.md §5.2).
// Davet kodu zaten şema doğrulamasından geçti; burada SDP'nin içeriğine bakılır:
// yalnızca bir ses ve bir veri kanalı bölümü, makul sayıda aday ve zorunlu güvenlik alanları.

export const MAX_SDP_LINES = 400
export const MAX_SDP_LINE_CHARS = 2048
export const MAX_REMOTE_CANDIDATES = 32

export class SdpError extends Error {
  constructor(detail: string) {
    super(`Karşı tarafın bağlantı bilgisi geçersiz (${detail}).`)
    this.name = 'SdpError'
  }
}

export interface SdpSummary {
  candidates: number
  hasDataChannel: boolean
}

export function checkRemoteSdp(sdp: string): SdpSummary {
  const lines = sdp.split(/\r?\n/).filter((l) => l.length > 0)
  if (lines.length === 0 || lines[0] !== 'v=0') throw new SdpError('başlık')
  if (lines.length > MAX_SDP_LINES) throw new SdpError('çok uzun')

  let audio = 0
  let application = 0
  let candidates = 0
  let fingerprint = false
  let ufrag = false
  let pwd = false
  let setup = false

  for (const line of lines) {
    if (line.length > MAX_SDP_LINE_CHARS) throw new SdpError('satır çok uzun')
    if (!/^[a-z]=/.test(line)) throw new SdpError('satır biçimi')
    // Kontrol karakterleri yok (CR/LF zaten bölündü).
    if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(line)) throw new SdpError('kontrol karakteri')

    if (line.startsWith('m=')) {
      const [media, port] = line.slice(2).split(' ')
      if (media === 'audio') {
        if (port === '0') throw new SdpError('ses reddedilmiş')
        audio++
      } else if (media === 'application') {
        if (!line.includes('webrtc-datachannel')) throw new SdpError('veri kanalı türü')
        if (port === '0') throw new SdpError('veri kanalı reddedilmiş')
        application++
      } else {
        throw new SdpError(`desteklenmeyen medya: ${media.slice(0, 16)}`)
      }
    } else if (line.startsWith('a=candidate:')) {
      candidates++
    } else if (/^a=fingerprint:sha-(256|384|512) [0-9A-Fa-f:]+$/.test(line)) {
      fingerprint = true
    } else if (line.startsWith('a=ice-ufrag:')) {
      ufrag = true
    } else if (line.startsWith('a=ice-pwd:')) {
      pwd = true
    } else if (/^a=setup:(actpass|active|passive)$/.test(line)) {
      setup = true
    }
  }

  if (audio !== 1) throw new SdpError('ses bölümü sayısı')
  // Kontrol kanalı zorunlu: "bye", durum ve (grupta) eşleştirme bu kanaldan gider.
  if (application !== 1) throw new SdpError('veri kanalı sayısı')
  if (candidates > MAX_REMOTE_CANDIDATES) throw new SdpError('çok fazla ağ adresi')
  if (!fingerprint) throw new SdpError('şifreleme parmak izi yok')
  if (!ufrag || !pwd) throw new SdpError('ICE kimlik bilgisi yok')
  if (!setup) throw new SdpError('DTLS rolü yok')
  return { candidates, hasDataChannel: application === 1 }
}

export interface RemoteCandidate {
  /** `candidate:...` satırı (başındaki `a=` olmadan) */
  candidate: string
  sdpMid: string | null
  sdpMLineIndex: number
}

/**
 * SDP'nin ilk medya bölümündeki ICE adaylarını çıkarır. Bölümler BUNDLE ile tek taşıyıcıyı
 * paylaştığı için ilk bölümün adayları yeterlidir. Aynı adres/port/protokol bir kez alınır.
 */
export function remoteCandidates(sdp: string): RemoteCandidate[] {
  const out: RemoteCandidate[] = []
  const seen = new Set<string>()
  let index = -1
  let mid: string | null = null
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) {
      index++
      if (index > 0) break
    } else if (index === 0 && line.startsWith('a=mid:')) {
      mid = line.slice(6).trim()
    } else if (index === 0 && line.startsWith('a=candidate:')) {
      const candidate = line.slice(2).trim()
      // candidate:<foundation> <component> <protocol> <priority> <address> <port> ...
      const f = candidate.split(' ')
      const key = `${f[1]} ${f[2]?.toLowerCase()} ${f[4]} ${f[5]}`
      if (f.length < 8 || seen.has(key)) continue
      seen.add(key)
      out.push({ candidate, sdpMid: null, sdpMLineIndex: 0 })
    }
  }
  // a=mid satırı adaylardan sonra da gelebilir.
  for (const c of out) c.sdpMid = mid
  return out
}

/**
 * Adayı yeni bir "foundation" ile döndürür. Tarayıcı aynı adayı ikinci kez eklemeyi yok sayar;
 * yeni foundation ile eklenen aday, ölmüş bağlantı denetimlerini yeniden başlatır.
 */
export function refreshCandidate(candidate: string, foundation: number): string {
  return candidate.replace(/^candidate:\S+/, `candidate:${foundation}`)
}

/** Hata metninden bağlantı bilgisini siler (günlüğe ve ekrana gitmeden önce). Tarayıcının SDP
 *  hataları hatalı satırı içerebilir: SDP satırları, IPv4 ve IPv6 adresleri (sıkıştırılmış, IPv4
 *  gömülü, kapsam kimlikli) ve .local adları gizlenir. Fazla gizleme (ör. saat 12:30:45) kabul. */
export function redactConn(text: string): string {
  return text
    .replace(/(^|[\s"'(])[a-z]=[^\r\n]*/g, '$1[sdp]')
    .replace(/(?<![\w:.])(?:[0-9a-f]{0,4}:){2,8}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{1,4})?(?:%[\w.-]+)?(?![\w:])/gi, '[adres]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[adres]')
    .replace(/\b[\w-]+\.local\b/gi, '[adres]')
}
