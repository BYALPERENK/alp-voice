// Bilgisayar seçilen kare hızına yetişiyor mu (docs/EKRAN.md §5.3). Saf. Yakalama yalnızca ekran değişince
// kare verir; bu yüzden az kare tek başına kanıt değildir: ekranın aralıksız hareketli olduğu süreye bakılır.

const WINDOW_MS = 10_000
/** Bundan uzun boşluk: ekran durdu, ölçüm baştan başlar. Daha kısası yük altında takılma da olabilir. */
const GAP_MS = 500
const LOW = 0.8
const GOOD = 0.9
/** Bir saniyede bundan az kare yakalandıysa ekran hareketli sayılmaz (yazı yazma, imleç): ölçüm baştan başlar. */
const MIN_FPS = 10

export class PaceWatch {
  private outputs: number[] = []
  private since: number | null = null
  private last = -Infinity
  private second = 0
  private captured = 0
  /** Yetişemiyorsa ulaşılan kare hızı. Ekran durunca silinmez; yeniden yetişince ya da izleyen kalmayınca silinir. */
  low: number | null = null

  constructor(private readonly target: number) {}

  /** Yakalanan her karede: ekran hareketli mi */
  frame(now: number): void {
    const still = now - this.second >= 1000 && this.captured < MIN_FPS
    if (this.since === null || now - this.last > GAP_MS || still) {
      this.since = this.second = now
      this.captured = 0
      this.outputs = []
    } else if (now - this.second >= 1000) {
      this.second = now
      this.captured = 0
    }
    this.last = now
    this.captured++
    this.trim(now)
    if (now - this.since < WINDOW_MS) return
    const fps = (this.outputs.length * 1000) / WINDOW_MS
    if (fps >= this.target * GOOD) this.low = null
    else if (this.low !== null || fps < this.target * LOW) this.low = Math.round(fps)
  }

  /** Kodlayıcıdan çıkan her karede; kodlayıcı aldığı kareyi kendisi de atabilir. */
  output(now: number): void {
    this.outputs.push(now)
    this.trim(now)
  }

  /** Gönderim durdu (izleyen ya da yetki yok). */
  pause(): void {
    this.since = null
    this.low = null
  }

  private trim(now: number): void {
    while (now - this.outputs[0] >= WINDOW_MS) this.outputs.shift()
  }
}
