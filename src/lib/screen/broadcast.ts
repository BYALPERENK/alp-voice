// Yakalanan görüntünün yayını: tek kodlayıcı işçisi, ortak taşıyıcı ve izleyen bağlantıları
// (docs/EKRAN.md §4.2). `Sharing` bunu `Broadcast` arayüzüyle kullanır.

import { encoderChoices, realMbps, type Quality } from './budget'
import type { FromEncoder, ToEncoder } from './encode-messages'
import type { Broadcast, LinkEvents, Outgoing } from './ports'
import { OutPeer } from './screen-peer'
import { newGenerator, trackFrames, within } from './webapi'

const READY_MS = 8_000
const MOVING_MS = 1_000

export interface Source {
  video: MediaStreamTrack
  audio: MediaStreamTrack | null
  stop(): void
}

export interface CastOptions {
  source: Source
  quality: Quality
  /** Donanım testi ekran kartını kullanılamaz buldu */
  software: boolean
  /** İnternet testinin sonucu (Mbps) */
  lineMbps: number
  servers?: RTCIceServer[]
  /** Kaynak ya da kodlayıcı kendiliğinden bitti */
  onEnded(why: string): void
}

export class Cast implements Broadcast {
  private readonly worker: Worker
  private readonly carrier: ReturnType<typeof newGenerator>
  private readonly peers = new Map<number, OutPeer>()
  private readonly bitrate: number
  private rate: 1 | 0.5 = 1
  private nextId = 1
  private stopped = false
  codec = ''
  texture = false
  lowFps: number | null = null
  /** Ana saat − işçi saati; mesaj yolda beklediği için gerçeğin hep üstünde (ya da eşit) kalır: yetki
   *  işçide geç değil, en çok birkaç ms erken biter. */
  private clockGap = Infinity
  private until = 0
  private history: { at: number; bytes: number }[] = []
  private ready!: (codec: string) => void
  private failed!: (e: Error) => void

  static async start(o: CastOptions): Promise<Cast> {
    const c = new Cast(o)
    try {
      c.codec = await within(
        new Promise<string>((ok, no) => {
          c.ready = ok
          c.failed = no
          c.begin()
        }),
        READY_MS, 'kodlayıcı başlamadı',
      )
      return c
    } catch (e) {
      c.stop()
      throw e
    }
  }

  private constructor(private readonly o: CastOptions) {
    this.bitrate = realMbps(o.quality) * 1e6
    this.carrier = newGenerator()
    this.worker = new Worker(new URL('./encode.worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (e: MessageEvent<FromEncoder>) => this.onMessage(e.data)
    this.worker.onerror = (e) => this.end(e.message || 'işçi açılamadı')
  }

  private begin() {
    const { source, quality, software, lineMbps } = this.o
    const readable = trackFrames(source.video)
    const { writable } = this.carrier
    const choices = encoderChoices(quality).filter((c) => c.hardware !== software)
    this.post({ t: 'start', readable, writable, choices, height: quality.height, fps: quality.fps, bitrate: this.bitrate, lineBps: Math.max(1, lineMbps) * 1e6 }, [readable, writable])
  }

  private post(m: ToEncoder, transfer: Transferable[] = []) {
    if (!this.stopped) this.worker.postMessage(m, transfer)
  }

  private onMessage(m: FromEncoder) {
    if (this.stopped) return
    if (m.t === 'ready') {
      this.texture = m.texture
      return this.ready(m.codec)
    }
    if (m.t === 'error') return this.end(m.message)
    this.lowFps = m.low
    const now = performance.now()
    const gap = now - m.now
    if (gap < this.clockGap) {
      this.clockGap = gap
      this.sendLease()
    }
    this.history.push({ at: now, bytes: m.bytes })
    while (this.history.length > 2 && now - this.history[1].at >= MOVING_MS) this.history.shift()
    for (const [id, congested] of m.links) this.peers.get(id)?.onStatus(m.src, congested)
    // Her bağlantı ayrı okunur: takılan biri ötekilerin korumasını geciktirmez.
    for (const [id, p] of this.peers) void p.poll().then((fresh) => fresh && this.post({ t: 'sent', id, bytes: p.sentBytes }))
  }

  private end(why: string) {
    if (this.stopped) return
    if (!this.codec) return this.failed(new Error(why))
    this.o.onEnded(why)
  }

  get audio(): boolean {
    return this.o.source.audio !== null
  }

  open(ev: LinkEvents): Outgoing {
    const id = this.nextId++
    this.post({ t: 'open', id })
    const gone = () => {
      this.peers.delete(id)
      this.post({ t: 'close', id })
    }
    try {
      const p = new OutPeer({ id, worker: this.worker, carrier: this.carrier, audio: this.o.source.audio, bitrate: this.bitrate, servers: this.o.servers }, ev, gone)
      this.peers.set(id, p)
      return p
    } catch (e) {
      gone()
      throw e
    }
  }

  setRate(factor: 1 | 0.5): void {
    this.rate = factor
    this.post({ t: 'rate', bitrate: this.bitrate * factor })
  }

  lease(until: number): void {
    this.until = until
    this.sendLease()
  }

  private sendLease() {
    this.post({ t: 'lease', until: Number.isFinite(this.clockGap) ? this.until - this.clockGap : 0 })
  }

  /** Son bir saniyede üretilen veri o anki hedef hızın en az yarısı: hattı gerçekten yükleyen görüntü. */
  moving(): boolean {
    const a = this.history[0]
    const b = this.history.at(-1)
    if (!a || !b || b.at - a.at < MOVING_MS / 2) return false
    return ((b.bytes - a.bytes) * 8000) / (b.at - a.at) >= (this.bitrate * this.rate) / 2
  }

  /** Sıra: yakalama, kodlayıcı (saklanan son kareyle birlikte), taşıyıcı. */
  stop(): void {
    if (this.stopped) return
    this.o.source.stop()
    this.stopped = true
    this.worker.onmessage = this.worker.onerror = null
    this.worker.terminate()
    this.carrier.stop()
  }
}
