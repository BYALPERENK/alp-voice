// Kesintiden sonra görüntü bağlantısını yenileme kararı (docs/EKRAN.md §5.4). Hat bir iki saniye kesilip
// dönünce WebRTC'nin hız tahmini dibe iner ve 10 sn'den uzun orada kalır; yeni bağlantı hemen toparlanır.
// Saf: ölçümleri görüntü bağlantısı verir. İzleyenin gerçekten kötü olduğuna ve yenileme aralığına
// `Sharing` bakar.

const OUTAGE_MS = 1_000
/** Kesinti sayılması için bu arada ağa en az bu kadar verilmiş olmalı: duran ekranda zaten az cevap gelir. */
const OUTAGE_SENT = 20_000
const CLEAN_MS = 2_000
const CLEAN_RTT_MS = 15
const LOW_MS = 3_000
/** Kesintiden bu kadar sonra hâlâ koşullar oluşmadıysa sorun başka yerdedir. */
const FORGET_MS = 30_000
const HISTORY_MS = 5_000

export interface LineSample {
  /** ağa verilen ve ağdan gelen toplam bayt (görüntü bağlantısı) */
  sent: number
  received: number
  /** WebRTC'nin hız tahmini (bit/sn); bilinmiyorsa null */
  estimate: number | null
  /** ses bağlantısının gidiş-dönüşü (ms); bilinmiyorsa null */
  rtt: number | null
}

export class OutageWatch {
  private history: { at: number; estimate: number; rtt: number }[] = []
  private heard: { at: number; received: number; sent: number } | null = null
  private outage: { before: number; rtt: number; back: number | null } | null = null
  private cleanSince: number | null = null
  private lowSince: number | null = null

  /** `target`: kodlayıcının hızı (bit/sn); kesinti öncesi tahmin bunun üstündeyse sayılmaz. */
  constructor(private readonly target: number) {}

  sample(now: number, s: LineSample): void {
    this.heard ??= { at: now, received: s.received, sent: s.sent }
    // Hat yeniden sustu ya da ölçüm gelmedi: eski ölçümler "3 sn'dir böyle" demeye yetmez.
    if (now - this.heard.at >= OUTAGE_MS) this.cleanSince = this.lowSince = null
    if (s.received === this.heard.received) {
      if (!this.outage && now - this.heard.at >= OUTAGE_MS && s.sent - this.heard.sent >= OUTAGE_SENT && this.history.length > 0) {
        const mid = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]
        this.outage = { before: Math.min(this.target, mid(this.history.map((h) => h.estimate))), rtt: mid(this.history.map((h) => h.rtt)), back: null }
      }
      return
    }
    this.heard = { at: now, received: s.received, sent: s.sent }
    const o = this.outage
    if (!o) {
      if (s.estimate !== null && s.rtt !== null) this.history.push({ at: now, estimate: s.estimate, rtt: s.rtt })
      while (this.history.length > 0 && now - this.history[0].at > HISTORY_MS) this.history.shift()
      return
    }
    if (o.back === null) {
      o.back = now
      this.cleanSince = this.lowSince = null
    }
    if (now - o.back > FORGET_MS) return this.reset()
    this.cleanSince = s.rtt !== null && s.rtt <= o.rtt + CLEAN_RTT_MS ? (this.cleanSince ?? now) : null
    this.lowSince = s.estimate !== null && s.estimate < o.before / 2 ? (this.lowSince ?? now) : null
  }

  /** Hat döndü ve temiz, ama hız tahmini dipte kaldı. */
  due(now: number): boolean {
    if (!this.heard || now - this.heard.at >= OUTAGE_MS) return false
    return this.cleanSince !== null && this.lowSince !== null && now - this.cleanSince >= CLEAN_MS && now - this.lowSince >= LOW_MS
  }

  private reset() {
    this.outage = this.cleanSince = this.lowSince = null
    this.history = []
  }
}
