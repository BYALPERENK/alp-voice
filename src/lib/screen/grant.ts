// Paylaşım hakkı, oda sahibi tarafı (docs/EKRAN.md §3.2). Görüntü sahipten geçmez; sahip yalnızca kimin
// paylaştığını belirler. Saf: zaman dışarıdan verilir, gönderimi oturum yapar. Her sahiplik dönemi
// (`epoch`) için yeni bir nesne kurulur; paylaşım dönem değişiminden sağ çıkmaz.

import type { Share } from './messages'

/** Hak alındıktan sonra bu sürede paylaşım başlamazsa düşer. */
export const RESERVE_MS = 120_000
/** Süren paylaşım bu kadar süre yenileme sormazsa sahip hakkı boşa çıkarır. */
export const LIVE_SILENCE_MS = 20_000
const ENDED_MAX = 32
/** Paylaşan, son taze onayının sorulduğu andan itibaren en çok bu kadar gönderir (`sharing.ts`). */
export const LEASE_MS = 9_000

export class Grant {
  private share: Share | null = null
  private until = 0
  private revision = 0
  private renewedAt = 0
  /** Paylaşan bırakmadan biten paylaşım: eski paylaşan bundan habersiz, `until`'e kadar gönderiyor
   *  olabilir. O ana ya da kendi bırakmasına kadar yeni hak verilmez, gelen istek bekletilir. */
  private quiet: { owner: number; sid: string; until: number } | null = null
  private waiting: { from: number; sid: string } | null = null
  /** Biten paylaşımlar: geciken ya da yinelenen bir istek bitmiş paylaşımı geri açmasın. */
  private readonly ended = new Set<string>()

  constructor(readonly epoch: number) {}

  get current(): Share | null {
    return this.share
  }

  /** Her değişimde artar. */
  get rev(): number {
    return this.revision
  }

  private set(share: Share | null, until: number) {
    if (this.share && this.share.sid !== share?.sid) {
      this.ended.add(this.share.sid)
      if (this.ended.size > ENDED_MAX) this.ended.delete(this.ended.values().next().value as string)
    }
    this.share = share
    this.until = until
    this.revision++
  }

  private mine(from: number, epoch: number, sid: string): Share | null {
    const s = this.share
    return s && epoch === this.epoch && s.owner === from && s.sid === sid ? s : null
  }

  /** Boşsa hakkı ayırır. Hak başkasındaysa hiçbir şey değişmez; soran güncel durumu alır. Aynı kişinin
   *  yeni isteği (`sid`) eskisinin yerine geçer: bırakma mesajı kaybolduysa kendi hakkına takılmasın. */
  ask(from: number, epoch: number, sid: string, now: number): void {
    this.tick(now)
    if (epoch !== this.epoch || this.ended.has(sid)) return
    if (this.quiet && this.quiet.owner !== from) {
      this.waiting ??= { from, sid }
      return
    }
    this.quiet = null // aynı kişi yeniden istiyorsa eskisini kendisi bitirmiştir
    if (this.share && (this.share.owner !== from || this.share.sid === sid)) return
    this.set({ owner: from, sid, phase: 'reserved' }, now + RESERVE_MS)
  }

  live(from: number, epoch: number, sid: string, now: number): void {
    this.tick(now)
    if (this.mine(from, epoch, sid)?.phase !== 'reserved') return
    this.renewedAt = now
    this.set({ owner: from, sid, phase: 'live' }, now + LIVE_SILENCE_MS)
  }

  /** `true`: bu paylaşım sürüyor, süresi uzadı; cevapta `n` geri gönderilir. */
  renew(from: number, epoch: number, sid: string, now: number): boolean {
    this.tick(now)
    if (this.mine(from, epoch, sid)?.phase !== 'live') return false
    this.renewedAt = now
    this.until = now + LIVE_SILENCE_MS
    return true
  }

  release(from: number, epoch: number, sid: string, now: number): void {
    if (this.mine(from, epoch, sid)) this.set(null, 0)
    if (this.quiet?.owner === from && this.quiet.sid === sid) this.quiet = null
    if (this.waiting?.from === from && this.waiting.sid === sid) this.waiting = null
    this.tick(now)
  }

  /** Paylaşanın bilgisi dışında bitirir. */
  private revoke() {
    const s = this.share
    if (!s) return
    if (s.phase === 'live') this.quiet = { owner: s.owner, sid: s.sid, until: this.renewedAt + LEASE_MS }
    this.set(null, 0)
  }

  /** Odada olmayanların hakkı ve bekleyen isteği düşer. `present`: ben dahil güncel üyeler. */
  retain(present: readonly number[]): void {
    if (this.share && !present.includes(this.share.owner)) this.revoke()
    if (this.waiting && !present.includes(this.waiting.from)) this.waiting = null
  }

  /** Sahip, süren paylaşımı bitirir. */
  forceEnd(): void {
    this.revoke()
  }

  /** Süresi dolanları bitirir. Zamana bağlı her istek önce bunu çağırır: `tick` gecikse de dolmuş bir
   *  hak geç gelen mesajla canlanmaz. */
  tick(now: number): void {
    if (this.share && now >= this.until) this.revoke()
    if (this.quiet && now >= this.quiet.until) this.quiet = null
    const w = this.waiting
    if (w && !this.quiet) {
      this.waiting = null
      if (!this.share) this.set({ owner: w.from, sid: w.sid, phase: 'reserved' }, now + RESERVE_MS)
    }
  }
}
