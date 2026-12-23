// Yetişemeyen izleyen ve yetmeyen yükleme hızı (docs/EKRAN.md §5.4). Saf: zamanı ve ölçümleri oturum
// verir, sonuç eylem listesidir. Sesi koruyan hızlı koruma burada değildir (işçide çalışır); burada
// yalnızca onun "sıkışık" bilgisi kullanılır.
//
// Uzaktan gelen rapor güvenilmezdir: tek başına yalnızca gönderenin kendi görüntüsünü etkiler. Ortak hız
// ancak paylaşanın kendi ölçümü de sıkışıklık gösteriyorsa düşer.

import type { HealthReport } from './messages'

/** Bağlandıktan ya da hız düştükten sonra karar verilmeyen süre */
export const SETTLE_MS = 8_000
export const WARN_MS = 3_000
export const CUT_MS = 10_000
/** Rapor bu kadar gelmezse izleme doğrulanamaz; sonra bağlantı kapatılır. */
export const UNVERIFIED_MS = 6_000
export const LOST_MS = 15_000
const MIN_REPORT_GAP_MS = 400
const CONGESTED_FOR_MS = 5_000
/** Bunun altındaki kaynak hızı duran ekrandır (saniyelik yineleme). */
const STATIC_FPS = 3
const STATIC_STUCK_MS = 3_000
const MAX_BUFFER_MS = 1_000
/** Uyku ya da takılma sonrası tek adımda birikecek en uzun süre */
const MAX_STEP_MS = 1_500

/** Paylaşanın bir izleyen için kendi ölçümü (birikimli). */
export interface LinkSample {
  /** kaynağın ürettiği kare (yineleme dahil) */
  src: number
  /** bu bağlantıdan ağa çıkan bayt */
  sent: number
  /** gönderim birikti ya da hızlı koruma çalışıyor */
  congested: boolean
}

export type HealthAction =
  | { do: 'warn'; id: number; who: 'viewer' | 'decode' }
  | { do: 'clear'; id: number }
  | { do: 'cut'; id: number; why: 'slow' | 'decode' | 'lost' }
  /** Ortak hız yarıya indi; herkese söylenir. `link`: tek izleyen var, sorunun kimde olduğu bilinmiyor. */
  | { do: 'halve'; who: 'sharer' | 'link' }
  /** Yarı hızda ortak sorun yeniden başladı / geçti */
  | { do: 'alarm' }
  | { do: 'calm' }
  | { do: 'end' }

interface Entry {
  settleUntil: number
  paused: boolean
  reportAt: number
  countedAt: number
  base: { at: number; dec: number; rx: number; src: number; sent: number } | null
  cur: LinkSample | null
  congestedAt: number
  /** `unknown`: karşılaştırılacak iki rapor yok (yeni bağlandı ya da duraklamadan döndü) */
  state: 'unknown' | 'good' | 'line' | 'decode'
  badMs: number
  warned: 'viewer' | 'decode' | null
}

export class HealthBoard {
  private readonly entries = new Map<number, Entry>()
  private last: number | null = null
  /** Ortak hız yarıda. Kimse izlemiyorken sıfırlanır: sonraki izleyen tam hızla ve yeni hakla başlar. */
  private halved = false
  private sharedMs = 0
  private alarmed = false

  /** Ortak hız şu an yarıda mı. */
  get reduced(): boolean {
    return this.halved
  }

  /** İzleyenin bağlantısı kuruldu. Aynı izlemenin yeniden kurulan bağlantısında kötü süre ve oturma
   *  süresi kaldığı yerden işler: art arda yeniden bağlanmak kesilmeyi önlemez. */
  add(id: number, now: number): void {
    const old = this.entries.get(id)
    this.entries.set(id, {
      settleUntil: old?.settleUntil ?? now + SETTLE_MS, paused: false, reportAt: now, countedAt: -Infinity, base: null, cur: null, congestedAt: -Infinity, state: 'unknown',
      badMs: old?.badMs ?? 0, warned: null,
    })
  }

  /** Paylaşanın kendi başlattığı yenileme: kötü süre sıfırlanır, bağlantı yeniden oturur. */
  forgive(id: number, now: number): void {
    const e = this.entries.get(id)
    if (e) Object.assign(e, { badMs: 0, settleUntil: now + SETTLE_MS })
  }

  /** İzleme bitti (bağlantısı yenilenen izleyen silinmez, duraklatılır). */
  remove(id: number): void {
    this.entries.delete(id)
    if (this.entries.size > 0) return
    this.halved = this.alarmed = false
    this.sharedMs = 0
  }

  /** Bilerek duraklatma (yetki ya da ses bağlantısı): süreler durur, rapor beklenmez. */
  pause(id: number, on: boolean): void {
    const e = this.entries.get(id)
    if (!e || e.paused === on) return
    e.paused = on
    e.base = null
    e.state = 'unknown'
  }

  /** Son raporu kötü mü (hat yüzünden). */
  struggling(id: number): boolean {
    return this.entries.get(id)?.state === 'line'
  }

  sample(id: number, now: number, s: LinkSample): void {
    const e = this.entries.get(id)
    if (!e) return
    e.cur = s
    if (s.congested) e.congestedAt = now
  }

  private congested(e: Entry, now: number): boolean {
    return now - e.congestedAt <= CONGESTED_FOR_MS
  }

  /** `false`: rapor sayılmadı (çok sık ya da sayaçlar geriye gitti). */
  report(id: number, now: number, r: HealthReport): boolean {
    const e = this.entries.get(id)
    if (!e) return false
    const b = e.base
    if (now - e.countedAt < MIN_REPORT_GAP_MS || (b && (r.dec < b.dec || r.rx < b.rx))) return false
    e.reportAt = e.countedAt = now
    if (!e.cur) return true
    e.base = { at: now, dec: r.dec, rx: r.rx, src: e.cur.src, sent: e.cur.sent }
    if (!b || e.paused) return true

    const src = e.cur.src - b.src
    const sent = e.cur.sent - b.sent
    const rx = r.rx - b.rx
    const still = src / ((now - b.at) / 1000) < STATIC_FPS
    const behind = still ? r.age > STATIC_STUCK_MS : r.dec - b.dec < src / 2
    const arriving = !this.congested(e, now) && rx > 0
    if (!behind && r.buf <= MAX_BUFFER_MS) e.state = 'good'
    // Küçültülmüş pencere çizmeyi bırakabilir; veri geliyorsa sorun yoktur.
    else if (!r.vis && arriving && rx >= sent / 2) e.state = 'good'
    else e.state = behind && arriving && rx >= sent * 0.8 ? 'decode' : 'line'
    return true
  }

  /** Kayıtları silmez: `cut` alan izleyeni oturum çıkarır (`remove`) ya da duraklatır (`pause`). */
  tick(now: number): HealthAction[] {
    const dt = Math.min(MAX_STEP_MS, Math.max(0, now - (this.last ?? now)))
    this.last = now
    const out: HealthAction[] = []

    const counted: Entry[] = []
    let congestedLinks = 0
    for (const [id, e] of [...this.entries]) {
      if (e.paused) {
        e.reportAt = now
        continue
      }
      const silent = now - e.reportAt
      if (silent >= LOST_MS) {
        out.push({ do: 'cut', id, why: 'lost' })
        continue
      }
      // Oturma süresinde, doğrulanamayan ya da ölçülmemiş izlemede süre olduğu yerde kalır; ortak
      // karara da (ne kötü sayısıyla ne sıkışıklığıyla) girmez.
      if (now < e.settleUntil || silent >= UNVERIFIED_MS || e.state === 'unknown') continue
      e.badMs = e.state === 'good' ? 0 : e.badMs + dt
      if (e.state === 'decode') continue
      counted.push(e)
      if (this.congested(e, now)) congestedLinks++
    }

    // Ortak karar her zaman kişisel karardan önce gelir; o sürerken kimse tek başına kesilmez.
    const bad = counted.filter((e) => e.state === 'line').length
    const alone = this.entries.size === 1
    const shared = alone ? !this.halved && bad === 1 && congestedLinks === 1 : bad * 2 > counted.length && congestedLinks >= 2
    this.sharedMs = shared ? this.sharedMs + dt : 0
    if (shared) {
      if (!this.halved && this.sharedMs >= WARN_MS) {
        this.halved = this.alarmed = true
        this.sharedMs = 0
        for (const e of this.entries.values()) Object.assign(e, { settleUntil: now + SETTLE_MS, badMs: 0, warned: null })
        out.push({ do: 'halve', who: alone ? 'link' : 'sharer' })
      } else if (this.halved && this.sharedMs >= CUT_MS) {
        out.push({ do: 'end' })
      } else if (this.halved && !this.alarmed && this.sharedMs >= WARN_MS) {
        this.alarmed = true
        out.push({ do: 'alarm' })
      }
      return out
    }
    if (this.alarmed && [...this.entries.values()].every((e) => now >= e.settleUntil || e.paused)) {
      this.alarmed = false
      out.push({ do: 'calm' })
    }

    for (const [id, e] of [...this.entries]) {
      if (e.paused || now < e.settleUntil || now - e.reportAt >= UNVERIFIED_MS || e.state === 'unknown') continue
      if (e.badMs >= CUT_MS) {
        out.push({ do: 'cut', id, why: e.state === 'decode' ? 'decode' : 'slow' })
        continue
      }
      const who = e.state === 'decode' ? 'decode' : 'viewer'
      if (e.badMs >= WARN_MS && e.warned !== who) {
        e.warned = who
        out.push({ do: 'warn', id, who })
      } else if (e.state === 'good' && e.warned) {
        e.warned = null
        out.push({ do: 'clear', id })
      }
    }
    return out
  }
}
