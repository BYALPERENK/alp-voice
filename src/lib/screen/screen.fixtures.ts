// Ekran oturumu testleri için sahte oda: birkaç üye, sahte saat, sıralı bağlantılar, sahte medya.
// Her yönlü bağlantı kendi içinde sıralıdır (gerçek veri kanalı gibi); bağlantılar arası sıra bozulabilir.
import type { LinkSample } from './health'
import { QUALITIES } from './budget'
import { encodeControl, parseControl } from '../call/protocol'
import type { HealthReport, ScreenMessage } from './messages'
import type { Broadcast, LinkEvents, Measurement, Notice } from './ports'
import { ScreenSession } from './session'

const HEAD = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0']
const SECURITY = ['a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx', 'a=fingerprint:sha-256 AB:CD:EF', 'a=setup:actpass']

export function videoSdp(kind: 'offer' | 'answer', o: { audio?: boolean; profile?: string; extra?: string[] } = {}): string {
  const dir = kind === 'offer' ? 'a=sendonly' : 'a=recvonly'
  const video = [
    'm=video 9 UDP/TLS/RTP/SAVPF 102 103', ...SECURITY, dir, 'a=rtpmap:102 H264/90000',
    `a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${o.profile ?? '640034'}`, 'a=rtpmap:103 rtx/90000', 'a=fmtp:103 apt=102',
  ]
  const audio = o.audio ? ['m=audio 9 UDP/TLS/RTP/SAVPF 111', ...SECURITY, dir, 'a=rtpmap:111 opus/48000/2'] : []
  return [...HEAD, ...video, ...(o.extra ?? []), ...audio, ''].join('\r\n')
}

export const probeSdp = (): string => [...HEAD, 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ...SECURITY, 'a=sctp-port:5000', ''].join('\r\n')

export class FakeOut {
  sending = false
  flips: boolean[] = []
  closed = false
  startKbps = 0
  stats: LinkSample = { src: 0, sent: 0, congested: false }
  /** Bağlantı cevap uygulanınca kendiliğinden kurulur */
  auto = true
  offerGate: Promise<void> = Promise.resolve()
  constructor(readonly ev: LinkEvents, private readonly audio: boolean) {}
  async makeOffer() {
    await this.offerGate
    return videoSdp('offer', { audio: this.audio })
  }
  async applyAnswer(_sdp: string, kbps: number) {
    this.startKbps = kbps
    if (this.auto) queueMicrotask(() => this.ev.onConnected())
  }
  setSending(on: boolean) {
    this.sending = on
    this.flips.push(on)
  }
  sample() {
    return this.stats
  }
  /** Kesinti sonrası yenileme gerekiyor */
  stuck = false
  wantsRenew() {
    return this.stuck
  }
  close() {
    this.closed = true
    this.sending = false
  }
}

export class FakeCast implements Broadcast {
  codec = 'avc1.640034'
  outs: FakeOut[] = []
  rate = 1
  until = 0
  stopped = false
  isMoving = true
  lowFps: number | null = null
  constructor(readonly audio: boolean, readonly onEnded: () => void, private readonly order: string[], private readonly setup: (o: FakeOut) => void) {}
  open(ev: LinkEvents) {
    const o = new FakeOut(ev, this.audio)
    this.setup(o)
    const close = o.close.bind(o)
    o.close = () => {
      this.order.push('bağlantı')
      close()
    }
    this.outs.push(o)
    return o
  }
  setRate(f: 1 | 0.5) {
    this.rate = f
  }
  lease(until: number) {
    this.until = until
  }
  moving() {
    return this.isMoving
  }
  stop() {
    this.order.push('yakalama')
    this.stopped = true
  }
}

export class FakeIn {
  closed = false
  report: HealthReport = { rx: 0, dec: 0, drop: 0, age: 0, buf: 50, vis: true }
  answerGate: Promise<void> = Promise.resolve()
  constructor(readonly ev: LinkEvents, private readonly auto: boolean) {}
  async makeAnswer(offer: string) {
    await this.answerGate
    if (this.auto) queueMicrotask(() => queueMicrotask(() => this.ev.onConnected()))
    return videoSdp('answer', { audio: offer.includes('m=audio') })
  }
  sample() {
    return { ...this.report }
  }
  close() {
    this.closed = true
  }
}

type Packet = { from: number; to: number; m: ScreenMessage; at: number }

export class Node {
  casts: FakeCast[] = []
  ins: FakeIn[] = []
  notices: Notice[] = []
  /** Durdurma sırası: yakalama, bağlantı, mesaj */
  order: string[] = []
  measurement: Measurement | Promise<Measurement> = { kind: 'ok', mbps: 28, usable: QUALITIES, software: false }
  measured: { targets: readonly number[]; signal: AbortSignal; send: (id: number, m: any) => boolean }[] = []
  probes: { from: number; m: ScreenMessage; send: (m: any) => boolean }[] = []
  probeReplies: ScreenMessage[] = []
  probeEnds = 0
  /** Verilirse seçici bu sözü bekler */
  picker: Promise<void> | null = null
  captureCalls = 0
  setupOut: (o: FakeOut) => void = () => undefined
  rtt = new Map<number, number>()
  supports = true
  /** İzlerken bağlantısı kurulabiliyor mu */
  connects = true
  session: ScreenSession

  constructor(readonly net: Net, readonly id: number) {
    this.session = new ScreenSession(
      {
        selfId: () => (net.inRoom.has(id) ? id : 0),
        hostId: () => net.host,
        epoch: () => net.epoch,
        members: () => (net.inRoom.has(id) ? [...net.inRoom].filter((x) => x !== id && !net.hidden.has(`${id}:${x}`)) : []),
        linkUp: (o) => net.up(id, o),
        supports: (o) => net.nodes.get(o)?.supports ?? false,
        send: (o, m) => net.send(id, o, m),
        rtt: () => this.rtt,
      },
      {
        measure: async (o) => {
          this.measured.push(o)
          return this.measurement
        },
        probeReply: (_from, m) => void this.probeReplies.push(m),
        probeReceive: (from, m, send) => void this.probes.push({ from, m, send }),
        probeReceiveEnd: () => void this.probeEnds++,
        capture: async (_q, audio, onEnded) => {
          this.captureCalls++
          const c = new FakeCast(audio, onEnded, this.order, (o) => this.setupOut(o))
          this.casts.push(c)
          if (this.picker) await this.picker
          return c
        },
        watch: (ev) => {
          const i = new FakeIn(ev, this.connects)
          this.ins.push(i)
          return i
        },
      },
      () => net.now,
      undefined,
      (n) => this.notices.push(n),
    )
  }
  get view() {
    return this.session.view
  }
  get cast() {
    return this.casts.at(-1)!
  }
  get in() {
    return this.ins.at(-1)!
  }
}

const tickMs = 250
const drain = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

export class Net {
  now = 1_000_000
  host = 1
  epoch = 1
  nodes = new Map<number, Node>()
  inRoom = new Set<number>()
  /** `gören:görülen`: üye listesine henüz işlenmemiş kişi */
  hidden = new Set<string>()
  private down = new Set<string>()
  /** Bekletilen yönlü bağlantılar */
  held = new Set<string>()
  queue: Packet[] = []
  sent: Packet[] = []
  /** Kare üretimi ve çözülmesi (sağlıklı akış) */
  fps = 32

  constructor(n: number) {
    for (let i = 1; i <= n; i++) {
      this.inRoom.add(i)
      this.nodes.set(i, new Node(this, i))
    }
  }
  n(id: number): Node {
    return this.nodes.get(id)!
  }
  private key = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`)
  up(a: number, b: number) {
    return this.inRoom.has(a) && this.inRoom.has(b) && !this.down.has(this.key(a, b))
  }
  send(from: number, to: number, m: ScreenMessage): boolean {
    if (!this.up(from, to)) return false
    // Gerçek kodlama ve çözme: biçimi bozuk hiçbir mesaj gönderilmemeli.
    const parsed = parseControl(encodeControl(m))
    if (!parsed) throw new Error(`geçersiz mesaj: ${JSON.stringify(m).slice(0, 200)}`)
    const p = { from, to, m: parsed as ScreenMessage, at: this.now }
    this.sent.push(p)
    this.queue.push(p)
    this.n(from).order.push(`mesaj:${m.type}`)
    return true
  }
  /** Kuyruktaki mesajları teslim eder (bekletilen bağlantılar hariç). */
  async flush() {
    for (let guard = 0; guard < 2000; guard++) {
      await drain()
      const i = this.queue.findIndex((p) => !this.held.has(`${p.from}>${p.to}`))
      if (i < 0) return
      const [p] = this.queue.splice(i, 1)
      if (this.inRoom.has(p.to) && this.inRoom.has(p.from)) this.n(p.to).session.onMessage(p.from, p.m)
    }
    throw new Error('mesajlar durulmuyor')
  }
  /** Zamanı ilerletir; `each` her adımda, sayaçlar işlendikten sonra çağrılır. */
  async run(ms: number, each?: () => void) {
    for (let t = 0; t < ms; t += tickMs) {
      this.now += tickMs
      this.frames()
      each?.()
      for (const id of [...this.inRoom]) this.n(id).session.tick()
      await this.flush()
    }
  }
  /** Gönderen izleyenlere kare gider ve hepsi çözülür; testler `slow` ile bozar. */
  slow = new Map<FakeOut, { factor: number; congested?: boolean; rx?: number }>()
  private frames() {
    for (const node of this.nodes.values()) {
      for (const c of node.casts) {
        c.outs.forEach((o) => {
          const f = (this.fps * tickMs) / 1000
          o.stats = { ...o.stats, src: o.stats.src + f }
          const s = this.slow.get(o)
          o.stats.congested = !!s?.congested
          if (!o.sending) return
          const viewer = this.viewerOf(o)
          o.stats.sent += 10_000
          if (!viewer) return
          viewer.report.rx += Math.round(10_000 * (s?.rx ?? s?.factor ?? 1))
          viewer.report.dec += Math.floor(f * (s?.factor ?? 1))
        })
      }
    }
  }
  pairs = new Map<FakeOut, FakeIn>()
  viewerOf(o: FakeOut) {
    return this.pairs.get(o)
  }
  setLink(a: number, b: number, state: 'up' | 'down' | 'gone') {
    if (state === 'up') this.down.delete(this.key(a, b))
    else this.down.add(this.key(a, b))
    if (state === 'gone') this.queue = this.queue.filter((p) => this.key(p.from, p.to) !== this.key(a, b))
    this.n(a).session.onLink(b, state)
    this.n(b).session.onLink(a, state)
  }
  leave(id: number) {
    this.inRoom.delete(id)
    for (const o of [...this.inRoom]) this.n(o).session.onLink(id, 'gone')
    this.n(id).session.onRoomEnd()
  }
}

/** `owner` 1080p 30 paylaşır (test sonucu düğümün `measurement`'ıdır). */
export async function share(net: Net, owner: number, audio = false, q = { height: 1080, fps: 30 } as const) {
  const n = net.n(owner)
  const no = n.session.beginShare()
  if (no) throw new Error(`paylaşım başlamadı: ${no}`)
  await net.flush()
  if (!n.session.pickSource(q, audio)) throw new Error(`seçilemedi: ${n.view.share.phase} ${n.view.share.ended}`)
  await net.flush()
  await net.run(tickMs)
  if (n.view.share.phase !== 'live') throw new Error(`canlı değil: ${n.view.share.phase} ${n.view.share.ended}`)
}

/** `viewer` izlemeye başlar; ilk kare çözülene kadar ilerler. */
export async function watch(net: Net, owner: number, viewer: number) {
  const before = net.n(owner).cast.outs.length
  const no = net.n(viewer).session.watch()
  if (no) throw new Error(`izlenemedi: ${no}`)
  for (let i = 0; i < 40 && net.n(viewer).view.watch.phase !== 'playing'; i++) {
    await net.run(tickMs, () => pair(net, owner, viewer, before))
  }
  if (net.n(viewer).view.watch.phase !== 'playing') throw new Error(`oynamıyor: ${JSON.stringify(net.n(viewer).view.watch)}`)
  await net.run(1500)
}
export function pair(net: Net, owner: number, viewer: number, before: number) {
  const o = net.n(owner).cast.outs[before]
  const i = net.n(viewer).ins.at(-1)
  if (o && i) net.pairs.set(o, i)
}
