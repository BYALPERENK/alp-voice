// Görüntü ayarları, kodlayıcı sırası ve izleyen sınırı (docs/EKRAN.md §4.3, §5.1, §5.5). Saf hesap.

import { HEIGHTS, MAX_VIEWERS, RATES, type Fps, type Height } from './messages'

export interface Quality {
  height: Height
  fps: Fps
}

/** Kodlayıcıya verilen gerçek hız ve izleyen hesabında kullanılan hız (Mbps). Hesap hızı bilgisayar
 *  sesini, paket yükünü ve kodlayıcının ölçülen aşmasını (ortalama en çok %5) içerir. */
const SPEEDS: Record<Height, Record<Fps, readonly [real: number, plan: number]>> = {
  720: { 15: [1.2, 1.5], 30: [2.4, 3], 60: [3.6, 4.5] },
  1080: { 15: [2.4, 3], 30: [4, 5], 60: [6, 7.5] },
  1440: { 15: [4, 5], 30: [7, 9], 60: [10, 12.5] },
  2160: { 15: [8, 10], 30: [14, 17.5], 60: [24, 30] },
}

export const QUALITIES: readonly Quality[] = HEIGHTS.flatMap((height) => RATES.map((fps) => ({ height, fps })))
export const realMbps = (q: Quality): number => SPEEDS[q.height][q.fps][0]
export const planMbps = (q: Quality): number => SPEEDS[q.height][q.fps][1]
export const sameQuality = (a: Quality, b: Quality): boolean => a.height === b.height && a.fps === b.fps

/** İnternet testi bunun üstünü ölçemez (veri kanalı hattan önce doyuyor, §5.2). */
export const TEST_CEILING_MBPS = 28

/** Ölçülenden oyun, sonradan katılanların sesi ve ölçüm hatası için ayrılan pay düşülür. */
export function usableMbps(measured: number): number {
  return Math.max(0, measured - Math.max(measured * 0.2, 1))
}

export interface ViewerLimit {
  /** Hesabın güvenle izin verdiği izleyen sayısı */
  sure: number
  /** Hat ölçüm tavanına ulaştı: `sure`'nin üstü birer birer denenebilir */
  open: boolean
}

export function viewerLimit(measured: number, q: Quality): ViewerLimit {
  if (!Number.isFinite(measured) || measured <= 0) return { sure: 0, open: false }
  const m = Math.min(measured, TEST_CEILING_MBPS)
  const sure = Math.min(MAX_VIEWERS, Math.floor(usableMbps(m) / planMbps(q)))
  return { sure, open: m >= TEST_CEILING_MBPS && sure < MAX_VIEWERS }
}

/** Bu ayarla en az bir kişi izleyebilir ya da denenebilir mi. */
export const watchable = (l: ViewerLimit): boolean => l.sure > 0 || l.open

export interface EncoderChoice {
  codec: string
  hardware: boolean
  /** Kodlayıcıya bildirilen kare hızı; gerçekte verilen `fps`'tir. */
  declaredFps: number
}

/**
 * Denenecek kodlayıcılar, sırayla: ekran kartıyla High, ekran kartıyla Main, işlemciyle Main (en çok
 * 1080p 30; ekran kartı olmayan tarayıcı bağlantıda High'ı hiç sunmuyor, görüntü anlaşılanla aynı olsun). Baseline listede yoktur: WebRTC onunla uyarı vermeden işlemciye düşer. 1440p ve 4K'da
 * 60 fps "desteklenmiyor" diye reddedildiği için 30 bildirilir, 60 kare verilir.
 */
export function encoderChoices(q: Quality): EncoderChoice[] {
  const declaredFps = q.height > 1080 ? Math.min(30, q.fps) : q.fps
  const out: EncoderChoice[] = [
    { codec: 'avc1.640034', hardware: true, declaredFps },
    { codec: 'avc1.4d0034', hardware: true, declaredFps },
  ]
  if (q.height <= 1080 && q.fps <= 30) out.push({ codec: 'avc1.4d0034', hardware: false, declaredFps })
  return out
}

// ---------- hesabın üstünü birer birer deneme ----------

const TRIAL_MS = 6_000
const TRIAL_IGNORE_MS = 1_000
const TRIAL_RISE_MS = 25
const TRIAL_RISE_FOR_MS = 1_000
/** Takılma sonrası tek ölçümle sayılacak en uzun temiz süre */
const TRIAL_MAX_STEP_MS = 1_000

/**
 * Şu anki izleyen sınırı. Hat ölçüm tavanındaysa hesabın üstündeki her izleyen bir denemedir: 6 sn
 * (hareketli görüntüyle) başka kimse eklenmez; sesin gidiş-dönüşü 1 sn boyunca 25 ms'den çok artarsa
 * son eklenen çıkarılır ve sınır paylaşım sonuna kadar orada kalır. Hızlı korumanın çalışması ölçüt
 * değildir (denemede ses temizken de çalıştı).
 */
export class ViewerCap {
  private fixed: number | null
  private trial: { id: number; at: number; base: Map<number, number>; clean: number; last: number; badSince: number | null } | null = null

  constructor(private readonly limit: ViewerLimit) {
    this.fixed = limit.open ? null : limit.sure
  }

  /** `used`: şu an yer tutan izleyen sayısı (sıradakiler dahil). `reduced`: hız yarıya inmiş; var olanlar
   *  kalır ama hesabın üstünde yeni yer açılmaz (yarı yükle geçen deneme tam hız için kanıt değildir). */
  cap(used: number, reduced = false): number {
    if (this.fixed !== null) return this.fixed
    if (reduced) return Math.max(this.limit.sure, used)
    // Deneme sürerken yeni yer yoktur; bitince bir yer daha açılır.
    return Math.min(MAX_VIEWERS, Math.max(this.limit.sure, this.trial ? used : used + 1))
  }

  get trying(): number | null {
    return this.trial?.id ?? null
  }

  /** İzleyen kabul edildi; `used` onu da sayar. Hesabın içindeyse deneme değildir. */
  added(id: number, used: number): void {
    if (this.fixed === null && !this.trial && used > this.limit.sure) this.trial = { id, at: -1, base: new Map(), clean: 0, last: 0, badSince: null }
  }

  /** İzleyene görüntü gitmeye başladı. `rtt`: o andaki ses gidiş-dönüşleri (üye → ms). */
  started(id: number, now: number, rtt: ReadonlyMap<number, number>): void {
    if (this.trial?.id !== id || this.trial.at >= 0) return
    this.trial.at = this.trial.last = now
    this.trial.base = new Map(rtt)
  }

  /** Biri ayrıldı; `used` kalan sayı. Denenen kişi güvenli sayının içine düştüyse deneme gereksizdir. */
  removed(id: number, used: number): void {
    if (this.trial && (this.trial.id === id || used <= this.limit.sure)) this.trial = null
  }

  /**
   * `loaded`: sınanan yük gerçekten var (ekran hareketli ve yer tutan HERKESE görüntü gidiyor). Yük
   * ya da karşılaştırılabilir ölçüm yokken deneme ne geçer ne kalır. Çıkarılacak izleyeni döndürür.
   */
  tick(now: number, rtt: ReadonlyMap<number, number>, loaded: boolean): number | null {
    const t = this.trial
    if (!t || t.at < 0) return null
    const from = Math.max(t.last, t.at + TRIAL_IGNORE_MS)
    t.last = now
    let rise: number | null = null
    for (const [id, ms] of rtt) {
      const base = t.base.get(id)
      if (base !== undefined) rise = Math.max(rise ?? 0, ms - base)
    }
    if (now <= from || !loaded || rise === null) {
      t.badSince = null
      return null
    }
    if (rise > TRIAL_RISE_MS) {
      t.badSince ??= now
      if (now - t.badSince < TRIAL_RISE_FOR_MS) return null
      this.trial = null
      return t.id
    }
    t.badSince = null
    t.clean += Math.min(now - from, TRIAL_MAX_STEP_MS)
    if (t.clean >= TRIAL_MS - TRIAL_IGNORE_MS) this.trial = null
    return null
  }

  /** Deneme tutmadı: sınır, çıkarılandan sonra kalan izleyen sayısında sabitlenir. */
  freeze(used: number): void {
    this.fixed = Math.max(this.limit.sure, used)
  }
}
