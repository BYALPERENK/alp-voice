// İnternet testinin kuralları (docs/EKRAN.md §5.2): hızı basamak basamak artırır, ilk temiz olmayan
// basamakta durur. Saf: veriyi `line-test.ts` gönderir, alıcıların raporlarını buraya verir.

import { TEST_CEILING_MBPS } from './budget'

/** Her deneme mesajının boyu (bayt): [basamak u32][gönderme anı f64][dolgu] */
export const PROBE_BYTES = 1100
const START_MBPS = 1.5
const STEP_MS = 500
const DELAY_MS = 25
const LATE_MS = 160
const SILENT_MS = 400
const MAX_MS = 12_000
const GOAL = 0.9
/** Çıkarılan alıcı, ötekilerle bunun kadar hızlı bir sonuca varılırsa gerçekten yavaş sayılır. */
const FASTER = 1.2

interface Step {
  mbps: number
  from: number
  to: number | null
  sent: Map<number, number>
  ok: boolean
}

interface Target {
  got: Map<number, number>
  /** Raporu gelen en yeni basamak; art arda gecikmeli rapor sayısı */
  top: number
  late: number
  heardAt: number
  /** Testten çıkarıldığında ulaşılmış en iyi hız */
  outAt: number | null
}

export interface RampResult {
  mbps: number
  why: 'top' | 'delay' | 'not-sent' | 'not-received' | 'silent' | 'time'
  slow: number[]
  trace: string
}

export class Ramp {
  private readonly targets = new Map<number, Target>()
  private readonly steps: (Step | null)[] = []
  private best = 0
  private credit = 0
  private last: number
  private turn = 0
  private readonly trace: string[] = []
  private readonly started: number
  result: RampResult | null = null

  /** `rtt`: hedeflerin en uzun gidiş-dönüşü; basamak, son paketlerin raporu gelsin diye bu kadar bekletilir. */
  constructor(
    ids: readonly number[],
    private readonly rtt: number,
    now: number,
  ) {
    for (const id of ids) this.targets.set(id, { got: new Map(), top: 0, late: 0, heardAt: now, outAt: null })
    this.last = this.started = now
    this.open(START_MBPS, now)
  }

  private open(mbps: number, now: number) {
    this.steps.push({ mbps, from: now, to: null, sent: new Map(), ok: false })
  }

  private get step(): Step {
    return this.steps.at(-1)!
  }

  /** Şu an gönderilen toplam hız (Mbps) */
  get current(): number {
    return this.step.mbps
  }

  private active(): number[] {
    return [...this.targets].filter(([, t]) => t.outAt === null).map(([id]) => id)
  }

  /** Alıcının raporu: `bytes` o basamakta aldığı toplam, `delay` gecikmesinin en iyisine göre artışı. */
  report(id: number, k: number, bytes: number, delay: number, now: number): void {
    const t = this.targets.get(id)
    if (!t) return
    t.got.set(k, Math.max(t.got.get(k) ?? 0, bytes))
    t.heardAt = now
    if (k < t.top) return // basamak geçişinde eskisinin raporu da gelir: aynı ölçüm iki kez sayılmaz
    t.top = k
    t.late = delay > DELAY_MS ? t.late + 1 : 0
  }

  /** Birkaç ms'de bir çağrılır. `send`: bir mesaj gönderir; `false`: gönderim tamponu dolu. */
  tick(now: number, send: (id: number, k: number) => boolean): void {
    if (this.result) return
    const s = this.step
    const ids = this.active()
    const bytesPerMs = s.mbps * 125
    // Zamanlayıcı geç kalırsa birikmiş hak 30 ms'yle sınırlıdır: patlama hattı doldurmasın.
    this.credit = Math.min(this.credit + bytesPerMs * (now - this.last), Math.max(bytesPerMs * 30, PROBE_BYTES))
    this.last = now
    if (s.to === null) {
      for (let full = 0; this.credit >= PROBE_BYTES && full < ids.length; ) {
        const id = ids[this.turn++ % ids.length]
        if (!send(id, this.steps.length - 1)) {
          full++
          continue
        }
        full = 0
        s.sent.set(id, (s.sent.get(id) ?? 0) + PROBE_BYTES)
        this.credit -= PROBE_BYTES
      }
    }

    const late = ids.filter((id) => this.targets.get(id)!.late >= 2)
    if (late.length > 0) {
      // Yalnızca bir alıcı kötüyse sorun onun hattında olabilir: çıkarılır, aynı hız yeniden ölçülür.
      if (late.length === 1 && ids.length > 2 && ids.length === this.targets.size) {
        this.targets.get(late[0])!.outAt = this.best
        this.trace.push('çıkarıldı')
        const { mbps } = s
        this.steps.forEach((x, i) => x && !x.ok && (this.steps[i] = null))
        this.credit = 0
        return this.open(mbps, now)
      }
      return this.end('delay')
    }

    for (const [k, q] of this.steps.entries()) {
      if (!q || q.ok || q.to === null || now < q.to + this.rtt + LATE_MS) continue
      if (ids.some((id) => now - this.targets.get(id)!.heardAt > SILENT_MS + this.rtt)) return this.end('silent')
      const secs = (q.to - q.from) / 1000
      const rate = (f: (id: number) => number) => (ids.reduce((a, id) => a + f(id), 0) * 8) / secs / 1e6
      const out = rate((id) => q.sent.get(id) ?? 0)
      // Alıcının bildirdiği, ona gönderilenle sınırlanır.
      const got = rate((id) => Math.min(this.targets.get(id)!.got.get(k) ?? 0, q.sent.get(id) ?? 0))
      this.trace.push(`${q.mbps.toFixed(1)}:${out.toFixed(1)}/${got.toFixed(1)}`)
      if (out < GOAL * q.mbps) return this.end('not-sent')
      if (got < GOAL * out) return this.end('not-received')
      q.ok = true
      // Tavanda ölçülen %90'ın üstü tavan sayılır; öbür basamaklarda doğrulanan gerçek hız.
      this.best = Math.max(this.best, q.mbps >= TEST_CEILING_MBPS && got >= GOAL * q.mbps ? q.mbps : Math.min(got, q.mbps))
      if (q.mbps >= TEST_CEILING_MBPS) return this.end('top')
    }

    if (now - s.from >= STEP_MS && s.to === null) {
      s.to = now
      if (s.mbps < TEST_CEILING_MBPS) this.open(Math.min(TEST_CEILING_MBPS, s.mbps * (s.mbps < 8 ? 1.35 : 1.5)), now)
    }
    if (now - this.started > MAX_MS + this.rtt) this.end('time')
  }

  private end(why: RampResult['why']) {
    const slow = [...this.targets].filter(([, t]) => t.outAt !== null && this.best > t.outAt * FASTER).map(([id]) => id)
    this.result = { mbps: Math.round(this.best * 10) / 10, why, slow, trace: this.trace.join(' ') }
  }
}
