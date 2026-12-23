// Tek kodlanmış görüntünün izleyenlere dağıtımı (docs/EKRAN.md §4.2, §5.4 "hızlı koruma"). Saf: zamanı
// ve sayaçları işçi (`encode.worker.ts`) verir.
//
// Her izleyenin bir taşıyıcısı vardır: WebRTC'nin kendi kodladığı küçük bir kare geldikçe (`take`)
// verisi sıradaki gerçek kareyle değiştirilir. Kareler birbirine dayandığı için aradan kare atılmaz:
// verilemeyen karenin ardından o izleyene ancak yeni bir tam kareyle devam edilir (`needKey`).

/** Hızlı koruma: gönderilemeyen veri bu kadar sürelik görüntüyü aşarsa yeni kare verilmez. */
const BACKLOG_S = 0.2
/** Yeni verilmiş büyük karenin boyu bu süre boyunca eşiğe eklenir. */
const BIG_FOR_MS = 3_000
/** Erimeyen fark WebRTC'nin attığı veridir: borç sayılmaz, sıfırlanıp tam kareyle yeniden denenir. */
const STUCK_MS = 2_000
const LAG_WINDOW_MS = 10_000
const KEY_GAP_MS = 1_000
/** Bir izleyen 10 sn'de en çok bu kadar kurtarma isteyebilir; fazlası tam kare üretmez. */
const RECOVER_MAX = 3
const RECOVER_WINDOW_MS = 10_000
/** Büyük kare izleyenlere bu arayla verilir; sıra en çok bu kadar gecikir. */
const STAGGER_MS = 200
const STAGGER_MAX_MS = 1_500
/** Taşıyıcı bekleyen kare en çok bu kadar yaşlanır (büyük karenin sırası dahil). */
const QUEUE_AGE_MS = 3_000
/** Taşıyıcı gelmediği için bekleyen kareye araya bir taşıyıcı eklenir. */
const CARRIER_WAIT_MS = 100

interface Queued {
  data: ArrayBuffer
  at: number
}

interface Out {
  on: boolean
  queue: Queued[]
  needKey: boolean
  holdUntil: number
  /** WebRTC'ye verilen bayt; `base`: gönderilen sayacının sıfırı */
  delivered: number
  base: number
  lags: { at: number; v: number }[]
  big: { at: number; bytes: number }
  blocked: { since: number; low: number; lowAt: number } | null
  recovers: number[]
  /** Son durum bildiriminden beri koruma çalıştı mı */
  congested: boolean
}

export class Fanout {
  private readonly outs = new Map<number, Out>()
  private until = 0
  private keyWanted = true
  private keyAt = -Infinity
  private busyUntil = 0
  private turn = 0

  /** `lineBps`: internet testinin ölçtüğü yükleme hızı (büyük karelerin sıralanması için). */
  constructor(
    private bitrate: number,
    private readonly lineBps: number,
  ) {}

  setBitrate(bps: number): void {
    this.bitrate = bps
  }

  add(id: number): void {
    this.outs.set(id, {
      on: false, queue: [], needKey: true, holdUntil: 0, delivered: 0, base: 0, lags: [], big: { at: -Infinity, bytes: 0 }, blocked: null, recovers: [], congested: false,
    })
  }

  remove(id: number): void {
    this.outs.delete(id)
  }

  /** Gönderim izni. Kapanınca bekleyen kareler atılır; açılınca tam kareyle başlar. */
  setOn(id: number, on: boolean): void {
    const o = this.outs.get(id)
    if (!o || o.on === on) return
    o.on = on
    this.cutOff(o)
    if (on) this.keyWanted = true
  }

  /** Yetkinin bittiği an. Süresi dolan yetki kendiliğinden keser: kimsenin haber vermesi gerekmez.
   *  Arada kesildiyse eski dönemin bekleyen kareleri yeni döneme geçmez. */
  lease(until: number, now: number): void {
    if (now >= this.until || now >= until) {
      for (const o of this.outs.values()) this.cutOff(o)
      this.keyWanted = true
    }
    this.until = until
  }

  leased(now: number): boolean {
    return now < this.until
  }

  /** Bu izleyene şu an görüntü ya da ses verilebilir mi. */
  allowed(id: number, now: number): boolean {
    return this.leased(now) && !!this.outs.get(id)?.on
  }

  /** Kodlamaya değer mi: kimse izlemiyorken kodlayıcı çalışmaz. */
  active(now: number): boolean {
    return this.leased(now) && [...this.outs.values()].some((o) => o.on)
  }

  private cutOff(o: Out) {
    o.queue = []
    o.needKey = true
    o.holdUntil = 0
  }

  // ---------- tam kare ----------

  /** İzleyen çözemiyor (taşıyıcısı ondan gelen istekle tam kare üretti). */
  recover(id: number, now: number): void {
    const o = this.outs.get(id)
    if (!o) return
    o.recovers = o.recovers.filter((t) => now - t < RECOVER_WINDOW_MS)
    const last = o.recovers.at(-1)
    if (last !== undefined && now - last < KEY_GAP_MS) return // aynı kaybın yinelenen isteği
    if (o.recovers.length >= RECOVER_MAX) return
    o.recovers.push(now)
    this.cutOff(o) // çözemeyeceği ara kareler hattı boşuna doldurmasın
    this.keyWanted = true
  }

  /** Tam kare isteniyor ve şimdi üretilebilir. */
  keyDue(now: number): boolean {
    return this.keyWanted && now - this.keyAt >= KEY_GAP_MS
  }

  /** Şimdi kodlanacak kare tam kare mi olmalı; istek burada tüketilir. En çok saniyede bir. */
  takeKey(now: number): boolean {
    if (!this.keyDue(now)) return false
    this.keyWanted = false
    this.keyAt = now
    return true
  }

  // ---------- kareler ----------

  private isBig(bytes: number): boolean {
    return bytes > this.bitrate / 80
  }

  push(data: ArrayBuffer, key: boolean, now: number): void {
    const bytes = data.byteLength
    const ids: number[] = []
    for (const [id, o] of this.outs) {
      if (!this.allowed(id, now) || o.blocked) {
        this.cutOff(o)
        continue
      }
      this.dropOld(o, now)
      if (key || !o.needKey) ids.push(id)
    }
    const n = ids.length
    const stagger = this.isBig(bytes) && n > 1 && bytes * n * 8 > this.lineBps * 0.05
    for (let i = 0; i < n; i++) {
      const o = this.outs.get(ids[(i + this.turn) % n])!
      if (key) {
        // Tam kare öncekilere dayanmaz: bekleyen eski kareler artık gereksiz.
        o.queue = []
        o.needKey = false
      }
      if (stagger && o.holdUntil <= now) {
        o.holdUntil = Math.min(Math.max(now, this.busyUntil), now + STAGGER_MAX_MS)
        this.busyUntil = o.holdUntil + Math.min(STAGGER_MS, (bytes * 8000) / this.lineBps)
      }
      o.queue.push({ data, at: now })
    }
    if (stagger) this.turn = (this.turn + 1) % n
  }

  /** Çok beklemiş kareler gönderilmez; tam kareyle sürer. */
  private dropOld(o: Out, now: number) {
    if (o.queue.length === 0 || now - o.queue[0].at <= QUEUE_AGE_MS) return
    this.cutOff(o)
    this.keyWanted = true
  }

  /** Taşıyıcı kare geldi: yerine konacak gerçek kare; yoksa `null` (taşıyıcı atılır). */
  take(id: number, now: number): ArrayBuffer | null {
    const o = this.outs.get(id)
    if (!o) return null
    if (!this.allowed(id, now)) {
      if (o.queue.length > 0) this.cutOff(o)
      return null
    }
    this.dropOld(o, now)
    if (o.holdUntil > now) return null
    const f = o.queue.shift()
    if (!f) return null
    const bytes = f.data.byteLength
    o.delivered += bytes
    if (this.isBig(bytes) && (bytes >= o.big.bytes || now - o.big.at > BIG_FOR_MS)) o.big = { at: now, bytes }
    return f.data
  }

  /** Bekleyen kare var ama taşıyıcı gelmiyor (WebRTC'nin küçük kodlayıcısı kare atlamış). */
  needsCarrier(now: number): boolean {
    return [...this.outs].some(([id, o]) => this.allowed(id, now) && o.holdUntil <= now && o.queue.length > 0 && (o.queue.length > 1 || now - o.queue[0].at > CARRIER_WAIT_MS))
  }

  // ---------- hızlı koruma ----------

  /** `queued`: taşıyıcısını bekleyen kareler; içlerinden en büyüğünün payı verilmeden önce de sayılır. */
  private limit(o: Out, queued: number[], now: number): number {
    const given = now - o.big.at < BIG_FOR_MS ? o.big.bytes : 0
    const big = Math.max(given, ...queued.filter((b) => this.isBig(b)))
    return Math.max((this.bitrate / 8) * BACKLOG_S, big > 0 ? big * 1.3 + this.bitrate / 32 : 0)
  }

  /** WebRTC'nin bu izleyen için ağa verdiği toplam bayt (yeniden göndermeler hariç). Verdiğimizle
   *  arasındaki fark gönderim kuyruğunun tahminidir. */
  sent(id: number, total: number, now: number): void {
    const o = this.outs.get(id)
    if (!o) return
    const raw = o.delivered - (total - o.base)
    o.lags.push({ at: now, v: raw })
    while (now - o.lags[0].at > LAG_WINDOW_MS) o.lags.shift()
    // Paket başlıkları yüzünden "gönderilen" yavaşça öne geçer: son 10 sn'nin en düşüğü sıfır sayılır.
    const zero = Math.min(0, ...o.lags.map((l) => l.v))
    const queued = o.holdUntil > now ? [] : o.queue.map((f) => f.data.byteLength)
    const backlog = Math.max(0, raw - zero) + queued.reduce((a, b) => a + b, 0)
    // Büyük karenin payı, kuyruk bir kez eriyince biter.
    if (backlog < (this.bitrate / 8) * BACKLOG_S * 0.5) o.big.bytes = 0
    const limit = this.limit(o, queued, now)
    if (!o.blocked) {
      if (backlog <= limit) return
      o.blocked = { since: now, low: backlog, lowAt: now }
      o.congested = true
      this.cutOff(o)
      return
    }
    o.congested = true
    if (backlog < o.blocked.low - 200) Object.assign(o.blocked, { low: backlog, lowAt: now })
    const stuck = now - o.blocked.lowAt > STUCK_MS
    if (backlog >= limit * 0.2 && !stuck) return
    if (stuck) {
      o.base = total - o.delivered
      o.lags = []
    }
    o.blocked = null
    if (o.on) this.keyWanted = true
  }

  /** İzleyenlerin sıkışıklığı; okununca sıfırlanır. */
  status(): [id: number, congested: boolean][] {
    return [...this.outs].map(([id, o]) => {
      const c = o.congested
      o.congested = o.blocked !== null
      return [id, c]
    })
  }
}
