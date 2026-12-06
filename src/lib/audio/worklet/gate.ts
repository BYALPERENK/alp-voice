// Ses algılama kapısı (docs/MIMARI.md §7.1): ses iş parçacığında, gürültü bastırmadan SONRA çalışır.
// Seviye eşiği geçince açılır; eşiğin 6 dB altına inip bekleme süresi dolunca kapanır.
// Ön tampon: çıkış PRE_MS geciktirilir; kapı açıldığında açılmadan önceki kısa ses de gider,
// kelime başlarının kesilme olasılığı azalır (eşikten çok sessiz ve uzun başlayan ses yine kesilebilir).
// Açık kapı, seviye kapanma eşiğinin (eşik − 6 dB) üstünde kaldıkça açık kalır; altına inince
// HANG_MS sonra kapanır. Açılış/kapanışta kısa yumuşatma (tık sesi olmasın).
// DOM'a bağımlı değildir; process() içinde bellek ayırmaz.

export interface GateOptions {
  /** Açılma eşiği (dBFS) */
  thresholdDb: number
}

/** Kapanma eşiği açılma eşiğinin bu kadar altında (dalgalanmada aç-kapa olmasın) */
export const HYSTERESIS_DB = 6
/** Konuşma bitince kapının açık kaldığı süre (cümle sonları, kısa duraklamalar) */
export const HANG_MS = 400
/** Ön tampon: kapı açılmadan önceki bu kadar ses de gönderilir (çıkış bu kadar gecikir) */
export const PRE_MS = 20
const ATTACK_MS = 5
const RELEASE_MS = 40
/** Kapanma kararı için seviye yumuşatma süresi */
const SMOOTH_MS = 20

export const SILENCE_DB = -100

export class Gate {
  thresholdDb: number
  /** Yumuşatılmış seviye (dBFS); kapanma kararında kullanılır */
  levelDb = SILENCE_DB
  /** Son okumadan beri en yüksek blok seviyesi (dBFS); arayüzdeki çubuk bunu gösterir, açılma da buna bakar */
  private peakDb = SILENCE_DB
  open = false
  private power = 0
  private hangLeft = 0
  private gain = 0
  private readonly delay: Float32Array
  private readonly pre: number
  private pos = 0
  private readonly up: number
  private readonly down: number
  private readonly rate: number

  constructor(opts: GateOptions, sampleRate: number) {
    this.thresholdDb = opts.thresholdDb
    this.rate = sampleRate
    this.pre = Math.round((PRE_MS / 1000) * sampleRate)
    // Halka uzunluğu = gecikme: okunan örnek, uzunluk kadar önce yazılmış olandır.
    this.delay = new Float32Array(Math.max(1, this.pre))
    this.up = 1 / ((ATTACK_MS / 1000) * sampleRate)
    this.down = 1 / ((RELEASE_MS / 1000) * sampleRate)
  }

  /** Gecikme (ms) */
  get latencyMs(): number {
    return (this.pre / this.rate) * 1000
  }

  /** Mikrofon kapanınca: gecikme halkasındaki ses atılır, kapı kapanır (geri açılınca eski ses gitmez). */
  reset(): void {
    this.delay.fill(0)
    this.pos = 0
    this.gain = 0
    this.open = false
    this.hangLeft = 0
    this.power = 0
  }

  /** Son okumadan beri en yüksek blok seviyesi; okuyunca sıfırlanır. */
  takePeak(): number {
    const p = this.peakDb
    this.peakDb = SILENCE_DB
    return p
  }

  set(opts: GateOptions): void {
    this.thresholdDb = opts.thresholdDb
  }

  /** `inp`'i işleyip geciktirilmiş, kapılı sesi `out`'a yazar (aynı uzunlukta; aynı dizi olabilir). */
  process(inp: Float32Array, out: Float32Array): void {
    const n = inp.length
    let sum = 0
    for (let i = 0; i < n; i++) sum += inp[i] * inp[i]
    const blockPower = sum / n
    const blockMs = (n / this.rate) * 1000
    const a = 1 - Math.exp(-blockMs / SMOOTH_MS)
    this.power += a * (blockPower - this.power)
    this.levelDb = this.power > 1e-10 ? 10 * Math.log10(this.power) : SILENCE_DB
    const blockDb = blockPower > 1e-10 ? 10 * Math.log10(blockPower) : SILENCE_DB
    if (blockDb > this.peakDb) this.peakDb = blockDb

    // Açılış hızlı (tek blok yeter), kapanış yavaş (yumuşatılmış seviye + bekleme).
    if (blockDb > this.thresholdDb) {
      this.open = true
      this.hangLeft = HANG_MS
    } else if (this.open && this.levelDb < this.thresholdDb - HYSTERESIS_DB) {
      this.hangLeft -= blockMs
      if (this.hangLeft <= 0) this.open = false
    } else if (this.open) {
      this.hangLeft = HANG_MS
    }

    const len = this.delay.length
    const target = this.open ? 1 : 0
    for (let i = 0; i < n; i++) {
      // Halka: önce gecikmiş örneği oku, sonra yenisini yaz (yerinde işleme için).
      const x = inp[i]
      const delayed = this.delay[this.pos]
      this.delay[this.pos] = x
      this.pos = this.pos + 1 === len ? 0 : this.pos + 1
      if (this.gain < target) this.gain = Math.min(1, this.gain + this.up)
      else if (this.gain > target) this.gain = Math.max(0, this.gain - this.down)
      out[i] = delayed * this.gain
    }
  }
}
