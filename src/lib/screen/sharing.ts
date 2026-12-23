// Paylaşan taraf (docs/EKRAN.md §3.2, §3.3, §5.4–§6). Bir nesne bir paylaşım denemesidir (`sid`);
// bitince bir daha kullanılmaz. Zamanlayıcı yoktur: süreler `tick` içinde denetlenir.
//
// Eşzamanlılık: her `await`'ten sonra nesnenin (`over`) ve izleyen kaydının hâlâ geçerli olduğuna
// bakılır; geç gelen yakalama hemen durdurulur, geç gelen SDP hiçbir yere uygulanmaz.

import { QUALITIES, ViewerCap, realMbps, sameQuality, viewerLimit, watchable, type Quality, type ViewerLimit } from './budget'
import { LEASE_MS, RESERVE_MS } from './grant'
import { HealthBoard, type HealthAction } from './health'
import { newToken, type HealthReport, type Renewed, type ScreenMessage, type Share, type SlowWho, type StopReason } from './messages'
import { clearTry, type Broadcast, type Ctx, type Measurement, type Outgoing } from './ports'
import { checkScreenSdp } from './sdp'

/** Sahip, habersiz bitirdiği bir paylaşımın süresi dolana kadar (en çok 9 sn) isteği bekletebilir. */
const ASK_MS = 15_000
const TEST_MS = 60_000
const START_MS = 10_000
const RENEW_EVERY_MS = 3_000
/** Son taze onayın sorulduğu andan itibaren paylaşımın bitme süresi (gönderme süresi: `LEASE_MS`) */
const LEASE_END_MS = 20_000
const WATCH_GAP_MS = 2_000
const COOLDOWN_MS = 30_000
const OFFER_MS = 15_000
const ANSWER_MS = 15_000
const CONNECT_MS = 20_000
const FIRST_FRAME_MS = 10_000
/** Bağlantısı yenilenen ya da yeniden deneyecek izleyenin yeri bu kadar tutulur. */
const HOLD_MS = 5_000
const REPEAT_FLOW_MS = 5_000
const REPEAT_INFO_MS = 10_000
/** Sıradaki izleyen en geç bu kadar bekler. */
const TURN_MS = 10_000
const MAX_PENDING_RENEWS = 4
/** Kesinti sonrası aynı izleyenin bağlantısı en sık bu aralıkla yenilenir. */
const RECONNECT_GAP_MS = 60_000

export type SharePhase = 'asking' | 'testing' | 'choose' | 'picking' | 'starting' | 'live'
export type ShareEnd =
  | 'stopped' | 'busy' | 'no-answer' | 'unmeasured' | 'unsupported' | 'weak' | 'expired' | 'revoked' | 'host-lost' | 'host-changed' | 'source-ended'
  | 'suspended' | 'uplink' | 'room-ended'

type Stage = 'queued' | 'offer' | 'answer' | 'connecting' | 'first' | 'watching' | 'waiting'

interface Viewer {
  id: number
  att: string
  /** İzleme isteğinin kabul edildiği an */
  since: number
  stage: Stage
  deadline: number
  turnUntil: number
  out: Outgoing | null
  sending: boolean
  /** İzleyene en son ne söylendi; duraklama yinelenir (kaçarsa izleyen süresiz beklemesin) */
  told: { on: boolean; at: number } | null
}

export interface Option {
  quality: Quality
  limit: ViewerLimit
}

export class Sharing {
  readonly sid = newToken()
  phase: SharePhase = 'asking'
  options: Option[] = []
  software = false
  quality: Quality | null = null
  /** Paylaşana gösterilen hat uyarısı */
  warn: '' | 'sharer' | 'link' = ''
  /** Kullanıcı seçiciden vazgeçti ya da yakalama açılamadı; yeniden seçebilir. */
  pickFailed = false
  over = false

  private deadline: number
  private reservedUntil: number
  private last: number
  private readonly abort = new AbortController()
  private cast: Broadcast | null = null
  private limits: ViewerCap | null = null
  private readonly board = new HealthBoard()
  private rate: 1 | 0.5 = 1
  private readonly renews = new Map<string, number>()
  private renewAt = 0
  /** Geçerli onayın sorulduğu an; sahiple bağlantı sallanınca hemen geçersizleşir. */
  private confirmed: number | null = null
  private lastConfirmed = 0
  /** Son onayda sahibin bildirdiği üyeler: görüntü yalnızca bunlara gider. */
  private allowed = new Set<number>()
  private readonly viewers = new Map<number, Viewer>()
  /** Art arda istek aralığının dolmasını bekleyen izleme istekleri */
  private readonly requests = new Map<number, { att: string; at: number }>()
  private readonly watchedAt = new Map<number, number>()
  private readonly cooldown = new Map<number, number>()
  private readonly reconnectedAt = new Map<number, number>()
  private readonly infoSent = new Map<number, { key: string; at: number }>()

  constructor(
    private readonly ctx: Ctx,
    /** Seçici açık mı (eskisi sonuçlanmadan yenisi açılmaz; oturum düzeyinde tutulur). */
    private readonly picker: { open: boolean },
    private readonly onOver: (why: ShareEnd) => void,
  ) {
    this.last = ctx.now()
    this.deadline = this.last + ASK_MS
    this.reservedUntil = this.last + RESERVE_MS // sahibin saymaya başlamasından önce: hep erken dolar
  }

  /** Hak ister. Ayrı işlev: sahip bensem cevap bu çağrının içinde gelir. */
  start(): void {
    this.ctx.toHost({ type: 'screen-ask', epoch: this.ctx.room.epoch(), sid: this.sid })
  }

  // ---------- durum bilgisi ----------

  get audio(): boolean {
    return this.cast?.audio ?? false
  }

  get lowFps(): number | null {
    return this.phase === 'live' ? (this.cast?.lowFps ?? null) : null
  }

  /** Yakalama var ama onay taze değil: hiçbir şey gönderilmiyor. */
  get held(): boolean {
    return this.phase === 'live' && !this.fresh(this.ctx.now())
  }

  get cap(): number {
    return this.limits?.cap(this.viewers.size, this.rate !== 1) ?? 0
  }

  viewerList(): { id: number; watching: boolean }[] {
    return [...this.viewers.values()].map((v) => ({ id: v.id, watching: v.stage === 'watching' }))
  }

  private fresh(now: number): boolean {
    return this.confirmed !== null && now - this.confirmed < LEASE_MS
  }

  // ---------- oda sahibi ----------

  /** Sahibin bildirdiği güncel durum. */
  onState(share: Share | null, renewed?: Renewed): void {
    if (this.over || this.expire(this.ctx.now())) return
    const mine = share?.sid === this.sid && share.owner === this.ctx.room.selfId()
    if (!mine) {
      // Sormadan önceki durum gelmiş olabilir: boş durum ret değildir, başkasının paylaşımı öyledir.
      if (this.phase !== 'asking') this.finish('revoked')
      else if (share && share.owner !== this.ctx.room.selfId()) this.finish('busy')
      return
    }
    if (this.phase === 'asking') {
      this.phase = 'testing'
      this.deadline = Math.min(this.ctx.now() + TEST_MS, this.reservedUntil)
      void this.test().finally(() => this.ctx.changed())
      return
    }
    if (share.phase !== 'live' || !renewed || !this.cast) return
    const asked = this.renews.get(renewed.n)
    if (asked === undefined) return
    for (const [k, t] of this.renews) if (t <= asked) this.renews.delete(k)
    // Gönderme süresi çoktan dolmuş bir onay paylaşımın ömrünü de uzatmaz: hep geç gelen cevaplarla
    // hiçbir şey gönderemeyen bir paylaşım süresiz açık kalmasın.
    if (this.ctx.now() - asked >= LEASE_MS) return
    // Süre cevabın geldiği andan değil, sorunun gönderildiği andan işler.
    this.confirmed = this.lastConfirmed = asked
    this.allowed = new Set(renewed.members)
    // Benim üye listem de sahipten gelir: soruyu sorduğumda izleyen olan biri bu cevapta yoksa
    // çıkarılmıştır (`members` mesajı kaçmış). Yeri de boşalır.
    for (const v of [...this.viewers.values()]) if (v.since <= asked && !this.allowed.has(v.id)) this.drop(v, null)
    this.cast.lease(asked + LEASE_MS)
    if (this.phase === 'starting') this.phase = 'live'
  }

  private askRenew(now: number) {
    const n = newToken()
    this.renews.set(n, now)
    if (this.renews.size > MAX_PENDING_RENEWS) this.renews.delete(this.renews.keys().next().value as string)
    this.renewAt = now + RENEW_EVERY_MS
    this.ctx.toHost({ type: 'screen-renew', epoch: this.ctx.room.epoch(), sid: this.sid, n })
  }

  /** Üyeyle ses bağlantısı: `gone` bağlantı nesnesi kapandı (sonra yenisi kurulabilir). */
  onLink(id: number, state: 'up' | 'down' | 'gone'): void {
    if (this.over) return
    if (id === this.ctx.room.hostId() && state === 'gone') return this.finish('host-lost')
    if (id === this.ctx.room.hostId() && this.cast) {
      if (state === 'up') this.askRenew(this.ctx.now())
      else {
        // Bekleyen sorular da geçersiz: yalnızca bağlantı döndükten sonra sorulan bir onay sayılır.
        this.renews.clear()
        this.confirmed = null
        this.cast.lease(0)
      }
    }
    if (state !== 'gone') return
    if (this.phase === 'testing' && this.tested.includes(id)) return this.finish('unmeasured')
    this.infoSent.delete(id)
    this.requests.delete(id)
    const v = this.viewers.get(id)
    if (v) this.drop(v, null)
  }

  // ---------- test ve seçim ----------

  /** Süren testin hedefleri; biri çıkarsa test bütünüyle iptal edilir. */
  private tested: number[] = []

  /** Sürmekte olan testimin hedefi mi */
  testing(id: number): boolean {
    return this.phase === 'testing' && this.tested.includes(id)
  }

  private targets(): number[] {
    const r = this.ctx.room
    return r.members().filter((id) => r.supports(id) && r.linkUp(id))
  }

  private async test() {
    let m: Measurement
    this.tested = this.targets()
    try {
      m = await this.ctx.media.measure({ sid: this.sid, targets: this.tested, send: (id, msg) => !this.over && this.ctx.send(id, msg), signal: this.abort.signal })
    } catch {
      m = { kind: 'unmeasured' }
    }
    if (this.over || this.phase !== 'testing' || this.expire(this.ctx.now())) return
    if (m.kind !== 'ok') return this.finish(m.kind)
    const { mbps, usable } = m
    this.options = QUALITIES.filter((q) => usable.some((u) => sameQuality(u, q))).map((quality) => ({ quality, limit: viewerLimit(mbps, quality) }))
    this.software = m.software
    if (this.options.length === 0) return this.finish('unsupported')
    if (!this.options.some((o) => watchable(o.limit))) return this.finish('weak')
    this.phase = 'choose'
    this.deadline = this.reservedUntil
  }

  /** Kullanıcı ayarı seçti. Tıklamanın içinde çağrılır; seçici hiçbir beklemeden önce açılır. */
  pick(q: Quality, audio: boolean): boolean {
    const o = this.options.find((x) => sameQuality(x.quality, q))
    if (this.over || this.expire(this.ctx.now()) || this.phase !== 'choose' || this.picker.open || !o || !watchable(o.limit)) return false
    this.phase = 'picking'
    this.pickFailed = false
    this.picker.open = true
    let p: Promise<Broadcast>
    try {
      p = this.ctx.media.capture(q, audio, () => {
        if (this.over) return
        this.finish('source-ended')
        this.ctx.changed()
      })
    } catch (e) {
      p = Promise.reject(e)
    }
    void p.then(
      (cast) => {
        this.picker.open = false
        if (this.over || this.expire(this.ctx.now()) || this.phase !== 'picking') return clearTry(() => cast.stop())
        this.cast = cast
        this.quality = o.quality
        this.limits = new ViewerCap(o.limit)
        this.phase = 'starting'
        const now = this.ctx.now()
        this.deadline = now + START_MS
        this.lastConfirmed = now
        cast.lease(0)
        this.ctx.toHost({ type: 'screen-live', epoch: this.ctx.room.epoch(), sid: this.sid })
        if (!this.over) this.askRenew(now)
      },
      () => {
        this.picker.open = false
        if (this.over || this.phase !== 'picking') return
        this.phase = 'choose'
        this.pickFailed = true
      },
    ).finally(() => this.ctx.changed())
    return true
  }

  // ---------- izleyenler ----------

  private viewer(id: number, sid: string, att: string): Viewer | null {
    const v = this.viewers.get(id)
    return !this.over && sid === this.sid && v?.att === att ? v : null
  }

  onWatch(from: number, sid: string, att: string): void {
    if (this.over || sid !== this.sid || !this.ctx.room.linkUp(from)) return
    if (this.phase !== 'live' && this.phase !== 'starting') return
    if (this.viewers.get(from)?.att === att || this.requests.get(from)?.att === att) return // yineleme
    const now = this.ctx.now()
    // Art arda gelen isteklerin yalnızca sonuncusu, aralık dolunca işlenir.
    this.requests.set(from, { att, at: Math.max(now, (this.watchedAt.get(from) ?? -Infinity) + WATCH_GAP_MS) })
  }

  private admit(now: number) {
    for (const [id, w] of [...this.requests]) {
      if (now < w.at) continue
      this.requests.delete(id)
      this.watchedAt.set(id, now)
      this.accept(id, w.att, now)
    }
  }

  /** Yer burada, hiçbir beklemeden önce ayrılır. Sahibin onayından önce gelen istek de sıraya girer;
   *  bağlantı kurmak ve göndermek için onay ayrıca aranır (`pump`, `maySend`). */
  private accept(id: number, att: string, now: number) {
    const refuse = (why: StopReason) => void this.ctx.send(id, { type: 'screen-stop', sid: this.sid, att, why })
    if ((this.cooldown.get(id) ?? 0) > now) return refuse('slow')
    const old = this.viewers.get(id)
    if (old) {
      // Aynı kişinin yeni denemesi ikinci bir yer kaplamaz.
      this.closeOut(old)
      this.board.pause(id, true)
    } else if (this.viewers.size >= this.cap) return refuse('full')
    this.viewers.set(id, { id, att, since: now, stage: 'queued', deadline: Infinity, turnUntil: 0, out: null, sending: false, told: null })
    if (!old) this.limits?.added(id, this.viewers.size)
    this.ctx.send(id, { type: 'screen-flow', sid: this.sid, att, state: 'queued' })
  }

  private closeOut(v: Viewer) {
    const out = v.out
    v.out = null
    v.sending = false
    if (out) clearTry(() => out.close())
  }

  /** Bağlantıyı kapatır, yerini kısa süre tutar: izleyen yeni bir istekle dönecek. */
  private hold(v: Viewer, why: 'failed' | 'renew' | null) {
    if (this.viewers.get(v.id) !== v || v.stage === 'waiting') return // yinelenen haber süreyi uzatmaz
    this.closeOut(v)
    this.board.pause(v.id, true)
    v.stage = 'waiting'
    v.deadline = this.ctx.now() + HOLD_MS
    if (why) this.ctx.send(v.id, { type: 'screen-stop', sid: this.sid, att: v.att, why })
  }

  /** İzleyeni çıkarır; `why` verilirse kendisine söylenir. */
  private drop(v: Viewer, why: StopReason | null) {
    if (this.viewers.get(v.id) !== v) return
    this.viewers.delete(v.id)
    this.closeOut(v)
    this.board.remove(v.id)
    this.limits?.removed(v.id, this.viewers.size)
    this.applyRate()
    if (why) this.ctx.send(v.id, { type: 'screen-stop', sid: this.sid, att: v.att, why })
  }

  /** Sıradaki izleyeni bağlamaya başlar: öncekinin ilk karesi çözülünce ya da sırası dolunca. */
  private pump(now: number) {
    const all = [...this.viewers.values()]
    if (all.some((v) => v.stage !== 'queued' && v.stage !== 'watching' && v.stage !== 'waiting' && now < v.turnUntil)) return
    const next = all.find((v) => v.stage === 'queued' && this.maySend(v.id, now))
    if (next) void this.connect(next, now)
  }

  private async connect(v: Viewer, now: number) {
    v.stage = 'offer'
    v.deadline = now + OFFER_MS
    v.turnUntil = now + TURN_MS
    const live = (stage: Stage) => !this.over && this.viewers.get(v.id) === v && v.stage === stage
    try {
      const out = this.cast!.open({
        onConnected: () => {
          if (!live('connecting')) return
          v.stage = 'first'
          v.deadline = this.ctx.now() + FIRST_FRAME_MS
          this.board.add(v.id, this.ctx.now())
          this.board.pause(v.id, true) // gönderim açılınca kalkar
          this.ctx.changed() // gönderim koşulu sağlanıyorsa hemen başlar
        },
        onFailed: () => {
          if (this.over || this.viewers.get(v.id) !== v || v.out !== out) return
          this.hold(v, 'failed')
          this.ctx.changed()
        },
      })
      v.out = out
      const sdp = await out.makeOffer()
      if (!live('offer')) return
      v.stage = 'answer'
      v.deadline = this.ctx.now() + ANSWER_MS
      if (this.ctx.send(v.id, { type: 'screen-sdp', sid: this.sid, att: v.att, kind: 'offer', sdp })) return
      this.hold(v, 'failed')
      this.ctx.changed()
    } catch {
      if (!live('offer')) return
      this.hold(v, 'failed')
      this.ctx.changed()
    }
  }

  async onAnswer(from: number, sid: string, att: string, sdp: string): Promise<void> {
    const v = this.viewer(from, sid, att)
    if (!v?.out || v.stage !== 'answer') return
    v.stage = 'connecting' // ikinci cevap uygulanmaz
    v.deadline = this.ctx.now() + CONNECT_MS
    try {
      if (checkScreenSdp(sdp, 'answer').audio !== this.audio) throw new Error('Ses bölümü uyuşmuyor.')
      await v.out.applyAnswer(sdp, realMbps(this.quality!) * this.rate * 1250)
    } catch {
      this.hold(v, 'failed') // eskimiş kayıtta etkisiz
      this.ctx.changed()
    }
  }

  onHealth(from: number, sid: string, att: string, r: HealthReport): void {
    const v = this.viewer(from, sid, att)
    if (!v || (v.stage !== 'first' && v.stage !== 'watching')) return
    if (!this.board.report(from, this.ctx.now(), r)) return
    if (v.stage === 'first' && r.dec > 0) {
      v.stage = 'watching'
      v.deadline = Infinity
      this.ctx.notify({ kind: 'viewer-joined', id: from })
    }
  }

  onStop(from: number, sid: string, att: string, why: StopReason): void {
    const v = this.viewer(from, sid, att)
    if (v) {
      if (why === 'failed') this.hold(v, null)
      else if (why === 'left') this.drop(v, null) // öbür nedenleri yalnızca paylaşan kullanır
    } else if (!this.over && sid === this.sid && this.requests.get(from)?.att === att) this.requests.delete(from)
  }

  /** Kesintiden sonra dipte kalan görüntü bağlantısını (yalnızca onu) yeniden kurar (§5.4). Aynı anda
   *  bir tane; izleyen gerçekten kötü görüyorsa; kişi başına en sık dakikada bir. Kötü süre sıfırlanır. */
  private reconnect(now: number) {
    const all = [...this.viewers.values()]
    const rtt = this.ctx.room.rtt()
    const due = all.filter((v) => v.sending && v.stage === 'watching' && v.out?.wantsRenew(rtt.get(v.id) ?? null))
    if (all.some((v) => v.stage !== 'watching')) return
    const v = due.find((x) => this.board.struggling(x.id) && now - (this.reconnectedAt.get(x.id) ?? -Infinity) >= RECONNECT_GAP_MS)
    if (!v) return
    this.reconnectedAt.set(v.id, now)
    this.hold(v, 'renew')
    this.board.forgive(v.id, now)
  }

  // ---------- gönderme koşulu ----------

  /** Görüntü ve bilgisayar sesi için tek koşul (§3.3). */
  private maySend(id: number, now: number): boolean {
    const r = this.ctx.room
    return !this.over && this.cast !== null && this.phase === 'live' && this.fresh(now) && this.allowed.has(id) && r.members().includes(id) && r.linkUp(id)
  }

  private applyFlow(now: number) {
    for (const v of [...this.viewers.values()]) {
      if (!v.out || (v.stage !== 'first' && v.stage !== 'watching')) continue
      const on = this.maySend(v.id, now)
      if (on !== v.sending) {
        try {
          v.out.setSending(on)
        } catch {
          this.hold(v, 'failed') // kesilemeyen bağlantı kapatılır; ötekiler etkilenmez
          continue
        }
        v.sending = on
        this.board.pause(v.id, !on)
        if (on) this.limits?.started(v.id, now, this.ctx.room.rtt())
      }
      if (v.told?.on === on && now - v.told.at < REPEAT_FLOW_MS) continue
      if (this.ctx.send(v.id, { type: 'screen-flow', sid: this.sid, att: v.att, state: on ? 'sending' : 'paused' })) v.told = { on, at: now }
    }
  }

  private applyRate() {
    const want = this.board.reduced ? 0.5 : 1
    if (want === this.rate) return
    this.rate = want
    if (want === 1) this.warn = ''
    this.cast?.setRate(want)
  }

  private sendInfo() {
    if (this.phase !== 'live' || !this.cast || !this.quality) return
    const { codec, audio } = this.cast
    const m: ScreenMessage = { type: 'screen-info', sid: this.sid, codec, ...this.quality, cap: this.cap, used: this.viewers.size, audio }
    const key = JSON.stringify(m)
    const now = this.ctx.now()
    for (const id of this.targets()) {
      const s = this.infoSent.get(id)
      if ((s?.key !== key || now - s.at >= REPEAT_INFO_MS) && this.ctx.send(id, m)) this.infoSent.set(id, { key, at: now })
    }
  }

  private slow(who: SlowWho, only?: number) {
    for (const v of this.viewers.values()) {
      if (v.out && (only === undefined || only === v.id)) this.ctx.send(v.id, { type: 'screen-slow', sid: this.sid, att: v.att, who })
    }
  }

  private act(a: HealthAction, now: number) {
    switch (a.do) {
      case 'warn':
        return this.slow(a.who, a.id)
      case 'clear':
        return this.slow('none', a.id)
      case 'cut': {
        const v = this.viewers.get(a.id)
        if (!v) return
        if (a.why === 'lost') return this.hold(v, 'failed')
        this.cut(v, a.why, now)
        return
      }
      case 'halve':
        this.applyRate()
        this.warn = a.who
        return this.slow(a.who)
      case 'alarm':
        this.warn = 'sharer'
        return this.slow('sharer')
      case 'calm':
        this.warn = ''
        return this.slow('none')
      case 'end':
        return this.finish('uplink')
    }
  }

  private cut(v: Viewer, why: 'slow' | 'decode' | 'limit', now: number) {
    if (why !== 'limit') this.cooldown.set(v.id, now + COOLDOWN_MS) // `limit`: sınır zaten sabitlendi
    this.drop(v, why)
    this.ctx.notify({ kind: 'viewer-cut', id: v.id, why })
  }

  // ---------- zaman ----------

  /** Süre dolduysa paylaşımı bitirir. Yalnızca `tick`'te değil, zamana bağlı her olayın başında da
   *  bakılır: ana kısım takılıp geç uyanınca dolmuş bir paylaşım geç gelen mesajla sürmesin. */
  private expire(now: number): boolean {
    if (!this.cast) {
      if (now < this.deadline) return false
      this.finish(this.phase === 'asking' ? 'no-answer' : this.phase === 'testing' ? 'unmeasured' : 'expired')
    } else if (this.phase === 'starting' && now >= this.deadline) this.finish('no-answer')
    else if (now - this.lastConfirmed >= LEASE_END_MS) this.finish('host-lost')
    return this.over
  }

  tick(now: number): void {
    if (this.over) return
    const dt = now - this.last
    this.last = now
    if (this.expire(now) || !this.cast) return
    const r = this.ctx.room
    if (now >= this.renewAt && (r.hostId() === r.selfId() || r.linkUp(r.hostId()))) this.askRenew(now)
    if (this.over || this.phase !== 'live') return

    this.applyFlow(now)
    for (const v of [...this.viewers.values()]) {
      if (this.maySend(v.id, now)) {
        if (now >= v.deadline) {
          if (v.stage === 'waiting') this.drop(v, null)
          else this.hold(v, 'failed')
        }
      } else v.deadline += dt // duraklamada bağlantı süreleri işlemez
      const s = v.sending ? v.out?.sample() : null
      if (s) this.board.sample(v.id, now, s)
    }
    this.reconnect(now)
    for (const a of this.board.tick(now)) {
      this.act(a, now)
      if (this.over) return
    }
    const loaded = this.cast.moving() && [...this.viewers.values()].every((v) => v.sending)
    const out = this.limits?.tick(now, r.rtt(), loaded)
    const last = out == null ? undefined : this.viewers.get(out)
    if (last) {
      this.cut(last, 'limit', now)
      this.limits?.freeze(this.viewers.size)
    }
  }

  /** Her olaydan sonra: üyelik, gönderim, sıra ve duyuru güncellenir. */
  settle(): void {
    if (this.over) return
    const now = this.ctx.now()
    const members = this.ctx.room.members()
    if (this.phase === 'testing' && this.tested.some((id) => !members.includes(id))) return this.finish('unmeasured')
    for (const v of [...this.viewers.values()]) if (!members.includes(v.id)) this.drop(v, null)
    for (const id of [...this.requests.keys()]) if (!members.includes(id)) this.requests.delete(id)
    this.admit(now)
    this.applyFlow(now)
    this.pump(now)
    this.sendInfo()
  }

  /** Tek çıkış. Sıra: yakalama ve kodlayıcı, bağlantılar, en son karşıya haber. Ağ beklenmez. */
  finish(why: ShareEnd): void {
    if (this.over) return
    this.over = true
    this.abort.abort()
    const { cast } = this
    if (cast) clearTry(() => cast.stop())
    const viewers = [...this.viewers.values()]
    this.viewers.clear()
    for (const v of viewers) this.closeOut(v)
    for (const v of viewers) this.ctx.send(v.id, { type: 'screen-stop', sid: this.sid, att: v.att, why: why === 'uplink' ? 'uplink' : 'ended' })
    this.onOver(why)
    this.ctx.toHost({ type: 'screen-release', epoch: this.ctx.room.epoch(), sid: this.sid })
  }
}
