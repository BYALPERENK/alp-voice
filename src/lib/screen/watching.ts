// İzleyen taraf (docs/EKRAN.md §3.3, §6). Bir nesne bir izlemedir; içinde art arda denemeler (`att`)
// olabilir. Teklifi hep paylaşan gönderir ve yalnızca bizim istediğimiz denemeye uygulanır.

import { newToken, type FlowState, type SlowWho, type StopReason } from './messages'
import { clearTry, type Ctx, type Incoming } from './ports'
import { checkScreenSdp } from './sdp'

const OFFER_MS = 15_000
/** Sırada: önümüzde en çok altı kişi, her biri 10 sn, artı teklif süresi */
const QUEUED_MS = 75_000
const ANSWER_MS = 15_000
const CONNECT_MS = 20_000
const FIRST_FRAME_MS = 10_000
/** Paylaşan art arda istekleri 2 sn'den sık kabul etmez. */
const RETRY_MS = 2_500
const HEALTH_MS = 1_000
/** Paylaşan duraklamayı 5 sn'de bir yineler; bu kadar yinelenmezse duraklama geçersizdir. */
const PAUSE_MS = 15_000
/** Oynarken akış bildirimi (5 sn'de bir yinelenir) bu kadar gelmezse paylaşan bizi tanımıyordur. */
const SILENT_MS = 20_000
/** Bu kadar oynadıktan sonra kopan bağlantı yeniden bir deneme hakkı kazanır. */
const RETRY_AGAIN_MS = 30_000

type Stage = 'asking' | 'answering' | 'connecting' | 'first' | 'playing' | 'retrying'

export class Watching {
  att = ''
  stage: Stage = 'asking'
  private pausedUntil = 0
  private aliveUntil = 0
  queued = false
  warn: SlowWho = 'none'
  over = false
  incoming: Incoming | null = null

  private deadline = 0
  private last: number
  private retried = false
  private playingSince = 0
  private healthAt = 0

  get paused(): boolean {
    return this.ctx.now() < this.pausedUntil
  }

  constructor(
    private readonly ctx: Ctx,
    readonly owner: number,
    readonly sid: string,
    private readonly onOver: (why: StopReason | '') => void,
  ) {
    this.last = ctx.now()
  }

  /** Yeni bir deneme başlatır. */
  start(): void {
    this.closeIncoming()
    this.att = newToken()
    this.stage = 'asking'
    this.pausedUntil = 0
    this.queued = false
    this.warn = 'none'
    this.deadline = this.ctx.now() + OFFER_MS
    if (!this.ctx.send(this.owner, { type: 'screen-watch', sid: this.sid, att: this.att })) this.fail(false)
  }

  private closeIncoming() {
    const inc = this.incoming
    this.incoming = null
    if (inc) clearTry(() => inc.close())
  }

  private mine(from: number, sid: string, att: string): boolean {
    return !this.over && this.stage !== 'retrying' && from === this.owner && sid === this.sid && att === this.att
  }

  async onOffer(from: number, sid: string, att: string, sdp: string): Promise<void> {
    if (!this.mine(from, sid, att) || this.stage !== 'asking') return
    this.stage = 'answering'
    this.queued = false
    this.deadline = this.ctx.now() + ANSWER_MS
    let inc: Incoming | null = null
    const live = () => !this.over && this.att === att && this.incoming === inc
    try {
      checkScreenSdp(sdp, 'offer')
      inc = this.ctx.media.watch({
        onConnected: () => {
          if (!live() || this.stage !== 'connecting') return
          this.stage = 'first'
          this.deadline = this.ctx.now() + FIRST_FRAME_MS
        },
        onFailed: () => {
          if (!live()) return
          this.fail(true)
          this.ctx.changed()
        },
      })
      this.incoming = inc
      const answer = await inc.makeAnswer(sdp)
      if (!live() || this.stage !== 'answering') return
      this.stage = 'connecting'
      this.deadline = this.ctx.now() + CONNECT_MS
      if (this.ctx.send(this.owner, { type: 'screen-sdp', sid, att, kind: 'answer', sdp: answer })) return
      this.fail(false)
      this.ctx.changed()
    } catch {
      if (!live()) return
      this.fail(true)
      this.ctx.changed()
    }
  }

  onFlow(from: number, sid: string, att: string, state: FlowState): void {
    if (!this.mine(from, sid, att)) return
    if (state === 'queued') {
      if (this.stage !== 'asking') return
      this.queued = true
      this.deadline = this.ctx.now() + QUEUED_MS
      return
    }
    this.aliveUntil = this.ctx.now() + SILENT_MS
    this.pausedUntil = state === 'paused' ? this.ctx.now() + PAUSE_MS : 0
  }

  onSlow(from: number, sid: string, att: string, who: SlowWho): void {
    if (this.mine(from, sid, att)) this.warn = who
  }

  onStop(from: number, sid: string, att: string, why: StopReason): void {
    if (!this.mine(from, sid, att)) return
    if (why === 'failed') this.fail(false)
    else if (why === 'renew') this.start()
    else this.finish(why)
  }

  /** Deneme başarısız: bir kez kendiliğinden yeniden denenir. `tell`: paylaşan bilsin; yeniden
   *  denenecekse (`failed`) yerimiz kısa süre tutulur, vazgeçildiyse (`left`) boşalır. */
  private fail(tell: boolean) {
    if (this.over) return
    this.closeIncoming()
    const now = this.ctx.now()
    if (this.stage === 'playing' && now - this.playingSince >= RETRY_AGAIN_MS) this.retried = false
    if (tell || this.retried) this.ctx.send(this.owner, { type: 'screen-stop', sid: this.sid, att: this.att, why: this.retried ? 'left' : 'failed' })
    if (this.retried) return this.finish('failed')
    this.retried = true
    this.stage = 'retrying'
    this.pausedUntil = 0
    this.queued = false
    this.warn = 'none'
    this.deadline = now + RETRY_MS
  }

  tick(now: number): void {
    if (this.over) return
    const dt = now - this.last
    this.last = now
    // Duraklamada ve ses bağlantısı sallanırken bağlantı süreleri işlemez (tamamen koparsa oturum kapatır).
    const linkUp = this.ctx.room.linkUp(this.owner)
    if (this.paused || !linkUp) this.deadline += dt
    if (!linkUp) this.aliveUntil += dt
    if (this.stage === 'retrying') {
      if (now >= this.deadline) this.start()
      return
    }
    if (this.incoming && (this.stage === 'first' || this.stage === 'playing')) {
      const r = this.incoming.sample()
      if (this.stage === 'first' && r.dec > 0) {
        this.stage = 'playing'
        this.playingSince = now
        this.deadline = Infinity
        this.aliveUntil = Math.max(this.aliveUntil, now + SILENT_MS)
        this.healthAt = 0
      }
      if (now >= this.healthAt) {
        this.healthAt = now + HEALTH_MS
        this.ctx.send(this.owner, { type: 'screen-health', sid: this.sid, att: this.att, ...r })
      }
    }
    if (now >= this.deadline || (this.stage === 'playing' && now >= this.aliveUntil)) this.fail(true)
  }

  /** `why` boş: kullanıcı kapattı. */
  finish(why: StopReason | ''): void {
    if (this.over) return
    this.over = true
    this.closeIncoming()
    if (why === '') this.ctx.send(this.owner, { type: 'screen-stop', sid: this.sid, att: this.att, why: 'left' })
    this.onOver(why)
  }
}
