// Ekran paylaşımı oturumu (docs/EKRAN.md §3, §6): mesajları yetkisine göre dağıtır, oda sahibi
// tarafını yürütür, paylaşan (`sharing.ts`) ve izleyen (`watching.ts`) tarafı bir arada tutar.
//
// Oda modülü yalnızca aşağıdaki açık işlevleri çağırır; oturum odanın durumunu değiştirmez.
// `tick` saniyede birkaç kez çağrılır, bütün süreler orada işler.

import { Grant } from './grant'
import type { Quality } from './budget'
import type { Renewed, Share, ShareInfo, ScreenMessage, SlowWho, StopReason } from './messages'
import type { Ctx, MediaPort, Notice, ProbeMessage, RoomPort } from './ports'
import { Sharing, type Option, type ShareEnd, type SharePhase } from './sharing'
import { Watching } from './watching'

const STATE_REPEAT_MS = 10_000
const EARLY_PROBE_MS = 5_000
const SLOW_WAIT_MS = 30_000

export interface ScreenView {
  share: {
    phase: SharePhase | 'off'
    /** Yakalama sürüyor ama oda sahibinin onayı taze değil: görüntü gitmiyor */
    held: boolean
    options: Option[]
    software: boolean
    pickFailed: boolean
    quality: Quality | null
    audio: boolean
    cap: number
    viewers: { id: number; watching: boolean }[]
    warn: '' | 'sharer' | 'link'
    /** Bilgisayar seçilen kare hızına yetişemiyorsa ulaştığı hız */
    lowFps: number | null
    /** Son paylaşımın bitiş nedeni */
    ended: ShareEnd | ''
  }
  /** Ekranım görünüyor ya da görünmek üzere (paylaşım penceresinden, yakalama ve seçici tamamen
   *  kapanana kadar): kodlar gizlenir */
  exposed: boolean
  /** Odadaki paylaşım (benimki dahil) */
  remote: { owner: number; live: boolean; info: ShareInfo | null } | null
  watch: {
    phase: 'off' | 'queued' | 'connecting' | 'playing' | 'paused'
    warn: SlowWho
    ended: StopReason | ''
    /** Hat ya da bilgisayar yetişmediği için kapandıysa bu ana kadar yeniden açılamaz (oturum saati) */
    retryAt: number
  }
}

export function newScreenView(): ScreenView {
  return {
    share: { phase: 'off', held: false, options: [], software: false, pickFailed: false, quality: null, audio: false, cap: 0, viewers: [], warn: '', lowFps: null, ended: '' },
    exposed: false,
    remote: null,
    watch: { phase: 'off', warn: 'none', ended: '', retryAt: 0 },
  }
}

/** Yalnızca değişen alanlar yazılır: `tick` arayüzü boşuna yeniden çizdirmesin. */
function put<T extends object>(target: T, next: Partial<T>): void {
  for (const k of Object.keys(next) as (keyof T)[]) {
    if (JSON.stringify(target[k]) !== JSON.stringify(next[k])) target[k] = next[k] as T[keyof T]
  }
}

export type ShareBlock = 'no-room' | 'active' | 'picker' | 'busy' | 'host-old' | 'nobody'
export type WatchBlock = 'nothing' | 'active' | 'own' | 'no-link' | 'wait' | 'full'

type HostRequest = Parameters<Ctx['toHost']>[0]

export class ScreenSession {
  private readonly ctx: Ctx
  private sharing: Sharing | null = null
  private watching: Watching | null = null
  private readonly picker = { open: false }
  private readonly infos = new Map<number, ShareInfo>()
  /** Sahibin bildirdiği son durum */
  private state: { epoch: number; rev: number; share: Share | null } | null = null
  /** Hat yetişmediği için kesildiğim paylaşım */
  private waitSid = ''
  private lastWatch: { owner: number; sid: string; att: string } | null = null

  private grant: Grant | null = null
  private readonly stateSent = new Map<number, { epoch: number; rev: number; at: number }>()

  /** Başkasının internet testi: paylaşım başına tek deneme */
  private probe: { from: number; sid: string; att: string } | null = null
  private probedSid = ''
  private earlyProbe: { from: number; m: ProbeMessage; until: number } | null = null

  constructor(
    private readonly room: RoomPort,
    private readonly media: MediaPort,
    now: () => number,
    readonly view: ScreenView = newScreenView(),
    notify: (n: Notice) => void = () => undefined,
  ) {
    const send = (id: number, m: ScreenMessage) => room.members().includes(id) && room.supports(id) && room.send(id, m)
    this.ctx = { room, media, now, send, notify, changed: () => this.settle(), toHost: (m) => this.toHost(m) }
  }

  // ---------- kullanıcı ----------

  shareBlock(): ShareBlock | null {
    const r = this.room
    const self = r.selfId()
    if (!self) return 'no-room'
    if (this.sharing) return 'active'
    if (this.picker.open) return 'picker'
    // Kendi biten paylaşımım sahipte henüz görünüyor olabilir: yeni istek onun yerine geçer.
    const s = this.state?.share
    if (s && s.owner !== self) return 'busy'
    if (r.hostId() !== self && !r.supports(r.hostId())) return 'host-old'
    if (!r.members().some((id) => r.supports(id) && r.linkUp(id))) return 'nobody'
    return null
  }

  /** Paylaşım penceresi açıldı: hak istenir, sonra test yapılır. */
  beginShare(): ShareBlock | null {
    const no = this.shareBlock()
    if (no) return no
    this.view.share.ended = ''
    this.sharing = new Sharing(this.ctx, this.picker, (why) => {
      this.sharing = null
      this.view.share.ended = why
    })
    this.sharing.start()
    this.settle()
    return null
  }

  /** Tıklamanın içinde çağrılmalı. */
  pickSource(q: Quality, audio: boolean): boolean {
    const ok = this.sharing?.pick(q, audio) ?? false
    this.settle()
    return ok
  }

  stopShare(): void {
    this.sharing?.finish('stopped')
    this.settle()
  }

  /** Oda sahibi, başkasının paylaşımını bitirir. */
  endRemoteShare(): void {
    this.hosting()?.forceEnd()
    this.settle()
  }

  watchBlock(): WatchBlock | null {
    const s = this.state?.share
    if (!s || s.phase !== 'live') return 'nothing'
    if (s.owner === this.room.selfId()) return 'own'
    if (this.watching) return 'active'
    if (!this.room.linkUp(s.owner) || !this.room.supports(s.owner)) return 'no-link'
    if (s.sid === this.waitSid && this.ctx.now() < this.view.watch.retryAt) return 'wait'
    const info = this.infoOf(s)
    return info && info.used >= info.cap ? 'full' : null
  }

  watch(): WatchBlock | null {
    const no = this.watchBlock()
    if (no) return no
    const s = this.state!.share!
    this.view.watch.ended = ''
    const w = new Watching(this.ctx, s.owner, s.sid, (why) => {
      this.lastWatch = { owner: w.owner, sid: w.sid, att: w.att }
      this.watching = null
      this.view.watch.ended = why
      if (why !== 'slow' && why !== 'decode') return
      this.view.watch.retryAt = this.ctx.now() + SLOW_WAIT_MS
      this.waitSid = w.sid
    })
    this.watching = w
    w.start()
    this.settle()
    return null
  }

  stopWatching(): void {
    this.watching?.finish('')
    this.settle()
  }

  // ---------- oda olayları ----------

  /** Üyelerden gelen ekran mesajı. `from` bağlantıdan bilinir, mesajdan okunmaz. Protokolü bildirmemiş
   *  üyeden hiçbir şey kabul edilmez (hak ve izleyici yeri de alamaz). */
  onMessage(from: number, m: ScreenMessage): void {
    if (from === this.room.selfId() || !this.room.members().includes(from) || !this.room.supports(from)) return
    switch (m.type) {
      case 'screen-ask':
      case 'screen-live':
      case 'screen-release':
      case 'screen-renew':
        if (this.hosting()) this.hostRequest(from, m)
        break
      case 'screen':
        if (from === this.room.hostId()) this.applyState(m)
        break
      case 'screen-info': {
        const { type: _, ...info } = m
        this.infos.set(from, info)
        break
      }
      case 'screen-probe':
        this.onProbe(from, m)
        break
      case 'screen-watch':
        this.sharing?.onWatch(from, m.sid, m.att)
        break
      case 'screen-sdp':
        if (m.kind === 'answer') void this.sharing?.onAnswer(from, m.sid, m.att, m.sdp)
        else void this.watching?.onOffer(from, m.sid, m.att, m.sdp)
        break
      case 'screen-flow':
        this.watching?.onFlow(from, m.sid, m.att, m.state)
        break
      case 'screen-health':
        this.sharing?.onHealth(from, m.sid, m.att, m)
        break
      case 'screen-slow':
        this.watching?.onSlow(from, m.sid, m.att, m.who)
        break
      case 'screen-stop':
        this.sharing?.onStop(from, m.sid, m.att, m.why)
        if (this.watching) this.watching.onStop(from, m.sid, m.att, m.why)
        else if (this.lastWatch?.owner === from && this.lastWatch.sid === m.sid && this.lastWatch.att === m.att && this.view.watch.ended === 'ended' && m.why !== 'renew') {
          // Sahibin "bitti" durumu, paylaşanın nedeninden önce geldi: asıl neden gösterilir.
          this.view.watch.ended = m.why
        }
        break
    }
    this.settle()
  }

  /** Bir üyeyle ses bağlantısı kuruldu/toparlandı, sallandı ya da bağlantı nesnesi kapandı. */
  onLink(id: number, state: 'up' | 'down' | 'gone'): void {
    if (state === 'gone') {
      this.stateSent.delete(id)
      this.infos.delete(id)
      this.forgetProbe(id)
      if (this.watching?.owner === id) this.watching.finish('failed')
    }
    this.sharing?.onLink(id, state)
    this.settle()
  }

  /** Üye listesi ya da bir üyenin bildirdiği özellikler değişti. */
  onMembers(): void {
    this.settle()
  }

  /** Oda sahibi değişti: paylaşım bitmiştir, yeni sahip boş durumla başlar. */
  onHostChanged(): void {
    this.sharing?.finish('host-changed')
    this.reset('ended')
    this.settle()
  }

  /** Ekran kilitlendi ya da bilgisayar uyuyor: paylaşım durur, kendiliğinden geri başlamaz. */
  onSuspend(): void {
    this.sharing?.finish('suspended')
    this.settle()
  }

  /** Oda bitti (odanın kendi temizliğinden çağrılır). */
  onRoomEnd(): void {
    this.sharing?.finish('room-ended')
    this.reset('ended')
    this.refresh()
  }

  private reset(why: StopReason) {
    this.watching?.finish(why)
    this.endProbe()
    this.earlyProbe = null
    this.probedSid = this.waitSid = ''
    this.lastWatch = null
    this.view.watch.retryAt = 0
    this.infos.clear()
    this.state = null
    this.grant = null
    this.stateSent.clear()
  }

  tick(): void {
    const now = this.ctx.now()
    this.hosting()?.tick(now)
    this.sharing?.tick(now)
    this.watching?.tick(now)
    if (this.earlyProbe && now >= this.earlyProbe.until) this.earlyProbe = null
    this.settle()
  }

  // ---------- oda sahibi tarafı ----------

  /** Oda sahibi bensem bu dönemin hak kaydı. */
  private hosting(): Grant | null {
    const self = this.room.selfId()
    if (!self || self !== this.room.hostId()) return null
    if (this.grant?.epoch !== this.room.epoch()) this.grant = new Grant(this.room.epoch())
    return this.grant
  }

  private toHost(m: HostRequest): boolean {
    if (this.hosting()) {
      this.hostRequest(this.room.selfId(), m)
      return true
    }
    const host = this.room.hostId()
    return this.ctx.send(host, m)
  }

  private hostRequest(from: number, m: HostRequest) {
    const g = this.hosting()!
    const now = this.ctx.now()
    switch (m.type) {
      case 'screen-ask':
        g.ask(from, m.epoch, m.sid, now)
        this.sendState(from)
        break
      case 'screen-live':
        g.live(from, m.epoch, m.sid, now)
        break
      case 'screen-release':
        g.release(from, m.epoch, m.sid, now)
        break
      case 'screen-renew':
        this.sendState(from, g.renew(from, m.epoch, m.sid, now) ? { n: m.n, members: [this.room.selfId(), ...this.room.members()] } : undefined)
        break
    }
    this.syncState()
  }

  private sendState(id: number, renewed?: Renewed) {
    const g = this.hosting()
    if (!g) return
    const m: Extract<ScreenMessage, { type: 'screen' }> = { type: 'screen', epoch: g.epoch, rev: g.rev, share: g.current }
    if (renewed) m.renewed = renewed
    // Gönderildi işareti önce konur: sahip kendisiyse `applyState` yeniden buraya dönebilir.
    const sent = { epoch: g.epoch, rev: g.rev, at: this.ctx.now() }
    if (id === this.room.selfId()) {
      this.stateSent.set(id, sent)
      this.applyState(m)
    } else if (this.ctx.send(id, m)) this.stateSent.set(id, sent)
  }

  /** Durumu bilmeyen herkese gönderir ve 10 sn'de bir yineler; boş durum da yinelenir, yoksa kaçıran üye
   *  odayı hep dolu görürdü. Yineleme hak tazelemez. */
  private syncState() {
    const g = this.hosting()
    if (!g) return
    const now = this.ctx.now()
    for (const id of [this.room.selfId(), ...this.room.members()]) {
      const s = this.stateSent.get(id)
      if (!s && g.rev === 0) continue // hiç paylaşım olmadı
      if (s?.epoch !== g.epoch || s.rev !== g.rev || now - s.at >= STATE_REPEAT_MS) this.sendState(id)
    }
  }

  // ---------- herkes ----------

  private applyState(m: Extract<ScreenMessage, { type: 'screen' }>) {
    if (m.epoch !== this.room.epoch()) return
    if (this.state?.epoch === m.epoch && m.rev < this.state.rev) return
    this.state = { epoch: m.epoch, rev: m.rev, share: m.share }
    const s = m.share
    if (this.sharing) this.sharing.onState(s, m.renewed)
    // Bitirdiğim bir paylaşım hâlâ bende görünüyor: bırakma mesajı kaybolmuş, yinelenir.
    else if (s?.owner === this.room.selfId()) this.toHost({ type: 'screen-release', epoch: m.epoch, sid: s.sid })

    const w = this.watching
    if (w && (s?.owner !== w.owner || s.sid !== w.sid || s.phase !== 'live')) w.finish('ended')
    if (this.probe && (s?.owner !== this.probe.from || s.sid !== this.probe.sid || s.phase !== 'reserved')) this.endProbe()
    const p = this.earlyProbe
    if (p && s?.owner === p.from && s.sid === p.m.sid) {
      this.earlyProbe = null
      if (this.ctx.now() >= p.until) return
      this.onProbe(p.from, p.m)
    }
  }

  private onProbe(from: number, m: ProbeMessage) {
    if (this.sharing?.sid === m.sid) {
      if (this.sharing.testing(from)) this.media.probeReply(from, m)
      return
    }
    const s = this.state?.share
    if (s?.owner !== from || s.sid !== m.sid) {
      // Deneme, sahibin durumundan önce gelebilir (ayrı bağlantılar): kısa süre bekletilir.
      if (m.step === 'sdp' && m.kind === 'offer') this.earlyProbe = { from, m, until: this.ctx.now() + EARLY_PROBE_MS }
      return
    }
    if (s.phase !== 'reserved') return
    if (this.probe?.sid !== m.sid) {
      if (m.step !== 'sdp' || m.kind !== 'offer' || this.probedSid === m.sid) return
      this.endProbe()
      this.probe = { from, sid: m.sid, att: m.att }
      this.probedSid = m.sid // bağlantı yenilense de ikinci test yok
    } else if (this.probe.att !== m.att) return
    this.media.probeReceive(from, m, (r) => this.probe?.att === m.att && this.ctx.send(from, r))
  }

  /** Bu üyeyle ilgili süren ya da bekleyen testi kapatır. */
  private forgetProbe(id: number) {
    if (this.earlyProbe?.from === id) this.earlyProbe = null
    if (this.probe?.from === id) this.endProbe()
  }

  private endProbe() {
    if (!this.probe) return
    this.probe = null
    this.media.probeReceiveEnd()
  }

  private infoOf(s: Share): ShareInfo | null {
    const i = this.infos.get(s.owner)
    return i?.sid === s.sid ? i : null
  }

  /** Her olaydan sonra: çıkan üyeler temizlenir, bekleyen duyurular gider, görünüm yenilenir. */
  private settle() {
    const members = this.room.members()
    for (const id of this.infos.keys()) if (!members.includes(id)) this.infos.delete(id)
    for (const p of [this.probe, this.earlyProbe]) if (p && !members.includes(p.from)) this.forgetProbe(p.from)
    this.hosting()?.retain([this.room.selfId(), ...members])
    this.syncState()
    if (this.watching && !members.includes(this.watching.owner)) this.watching.finish('ended')
    this.sharing?.settle()
    this.refresh()
  }

  private refresh() {
    const s = this.sharing
    put(this.view.share, {
      phase: s?.phase ?? 'off',
      held: s?.held ?? false,
      options: s?.options ?? [],
      software: s?.software ?? false,
      pickFailed: s?.pickFailed ?? false,
      quality: s?.quality ?? null,
      audio: s?.audio ?? false,
      cap: s?.cap ?? 0,
      viewers: s?.viewerList() ?? [],
      warn: s?.warn ?? '',
      lowFps: s?.lowFps ?? null,
    })
    const r = this.state?.share
    put(this.view, { exposed: s !== null || this.picker.open, remote: r ? { owner: r.owner, live: r.phase === 'live', info: this.infoOf(r) } : null })
    const w = this.watching
    this.view.watch.phase = !w ? 'off' : w.queued ? 'queued' : w.stage !== 'playing' ? 'connecting' : w.paused ? 'paused' : 'playing'
    this.view.watch.warn = w?.warn ?? 'none'
  }
}
