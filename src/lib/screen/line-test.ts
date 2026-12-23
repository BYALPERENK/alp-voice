// İnternet testi (docs/EKRAN.md §5.2): deneme verisi, odadaki arkadaşlara yalnızca bu test için açılan
// geçici bağlantılardan gider (sırasız, yeniden göndermesiz veri kanalı). Kurallar `ramp.ts` içindedir.

import { iceServers, waitForGatheringComplete } from '../rtc/ice'
import { newToken } from './messages'
import { clearTry, type ProbeMessage } from './ports'
import { PROBE_BYTES, Ramp, type RampResult } from './ramp'
import { checkProbeSdp } from './sdp'
import { every } from './ticker'
import { within } from './webapi'

const CONNECT_MS = 12_000
const SEND_EVERY_MS = 4
const REPORT_EVERY_MS = 50
/** Alıcı bir testte en çok bu kadar kabul eder: test ~6 MB'dir. */
const RECEIVE_MAX_BYTES = 24_000_000
const RECEIVE_MAX_MS = 40_000
/** Bir dönemde en çok bu kadar rapor: raporlar ses bağlantısının kontrol kanalından gider. */
const MAX_REPORTS = 4

const channel = (pc: RTCPeerConnection) => {
  const c = pc.createDataChannel('probe', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 })
  c.binaryType = 'arraybuffer'
  return c
}

const wallClock = () => performance.timeOrigin + performance.now()

interface Line {
  att: string
  pc: RTCPeerConnection
  ch: RTCDataChannel
  answered: boolean
}

export interface LineTestOptions {
  sid: string
  targets: readonly number[]
  send(id: number, m: ProbeMessage): boolean
  signal: AbortSignal
}

/** Gönderen taraf. Bir nesne bir testtir. */
export class LineTest {
  private readonly lines = new Map<number, Line>()
  private ramp: Ramp | null = null

  constructor(private readonly o: LineTestOptions) {}

  /** `null`: hiçbir arkadaşa test bağlantısı kurulamadı ya da test iptal edildi. */
  async run(): Promise<RampResult | null> {
    const { signal } = this.o
    let stop: (() => void) | undefined
    const close = () => {
      stop?.()
      this.close()
    }
    if (signal.aborted) return null
    signal.addEventListener('abort', close)
    try {
      await Promise.all(this.o.targets.map((id) => within(this.connect(id), CONNECT_MS, 'test bağlantısı', signal).catch(() => this.drop(id))))
      if (signal.aborted || this.lines.size === 0) return null
      const rtt = await this.rtt()
      if (signal.aborted) return null
      const ramp = (this.ramp = new Ramp([...this.lines.keys()], rtt, performance.now()))
      const message = new DataView(new ArrayBuffer(PROBE_BYTES))
      return await new Promise((done) => {
        signal.addEventListener('abort', () => done(null))
        stop = every(SEND_EVERY_MS, () => {
          const mbps = ramp.current
          // Kanalın kendi tamponu küçük tutulur: yoksa gecikmeyi hat değil biz yaratırız.
          const full = Math.max(16_384, (mbps * 125 * (mbps > 15 ? 60 : 15)) / this.lines.size)
          ramp.tick(performance.now(), (id, k) => {
            const ch = this.lines.get(id)?.ch
            if (ch?.readyState !== 'open' || ch.bufferedAmount > full) return false
            message.setUint32(0, k)
            message.setFloat64(4, wallClock())
            try {
              ch.send(message)
              return true
            } catch {
              return false
            }
          })
          if (ramp.result) done(ramp.result)
        })
      })
    } finally {
      signal.removeEventListener('abort', close)
      close()
    }
  }

  private async connect(id: number) {
    const pc = new RTCPeerConnection({ iceServers: iceServers() })
    const line: Line = { att: newToken(), pc, ch: channel(pc), answered: false }
    this.lines.set(id, line)
    const open = new Promise<void>((ok, no) => {
      line.ch.addEventListener('open', () => ok())
      line.ch.addEventListener('close', () => no(new Error('kapandı')))
      pc.addEventListener('connectionstatechange', () => pc.connectionState === 'failed' && no(new Error('kurulamadı')))
    })
    open.catch(() => undefined)
    await pc.setLocalDescription(await pc.createOffer())
    await waitForGatheringComplete(pc)
    if (this.lines.get(id) !== line) return
    if (!this.o.send(id, { type: 'screen-probe', sid: this.o.sid, att: line.att, step: 'sdp', kind: 'offer', sdp: pc.localDescription?.sdp ?? '' })) throw new Error('gönderilemedi')
    await open
  }

  private async rtt(): Promise<number> {
    let ms = 0
    for (const { pc } of this.lines.values()) {
      const stats = await within(pc.getStats(), 1_000, 'gecikme').catch(() => null)
      stats?.forEach((s: { type: string; nominated?: boolean; currentRoundTripTime?: number }) => {
        if (s.type === 'candidate-pair' && s.nominated) ms = Math.max(ms, 1000 * (s.currentRoundTripTime ?? 0))
      })
    }
    return Math.min(ms, 1_000)
  }

  /** Hedeften gelen cevap ya da rapor. */
  reply(from: number, m: ProbeMessage): void {
    const l = this.lines.get(from)
    if (!l || l.att !== m.att) return
    if (m.step === 'report') this.ramp?.report(from, m.k, m.bytes, m.delay, performance.now())
    else if (m.step === 'sdp' && m.kind === 'answer' && !l.answered) {
      l.answered = true
      try {
        checkProbeSdp(m.sdp)
      } catch {
        return this.drop(from)
      }
      l.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => this.drop(from))
    }
  }

  private drop(id: number) {
    const l = this.lines.get(id)
    if (!l) return
    this.lines.delete(id)
    l.pc.close()
  }

  private close() {
    for (const [id, l] of [...this.lines]) {
      this.drop(id)
      this.o.send(id, { type: 'screen-probe', sid: this.o.sid, att: l.att, step: 'end' })
    }
  }
}

/** Alan tarafın sayacı (saf): basamak başına alınan bayt ve gecikmenin en iyisine göre artışı. */
export class ProbeMeter {
  private readonly got = new Map<number, number>()
  private readonly changed = new Set<number>()
  private best = Infinity
  private sum = 0
  private count = 0
  total = 0

  /** `false`: bu bir deneme mesajı değil. */
  add(data: unknown, at: number): boolean {
    if (!(data instanceof ArrayBuffer) || data.byteLength !== PROBE_BYTES) return false
    const v = new DataView(data)
    const k = v.getUint32(0)
    const delay = at - v.getFloat64(4)
    if (k > 1000 || !Number.isFinite(delay)) return false
    this.total += data.byteLength
    this.got.set(k, (this.got.get(k) ?? 0) + data.byteLength)
    this.changed.add(k)
    this.sum += delay
    this.count++
    return true
  }

  /** Son rapordan beri değişen basamaklar. Yeniden eskiye: gecikme gönderende yalnızca en yeniye bir
   *  kez yazılır. Arada olağan olarak en çok iki basamak değişir. */
  take(): { k: number; bytes: number; delay: number }[] {
    if (this.count === 0) return []
    const mean = this.sum / this.count
    this.best = Math.min(this.best, mean)
    const delay = Math.min(3_600_000, Math.round(mean - this.best))
    const out = [...this.changed].sort((a, b) => b - a).slice(0, MAX_REPORTS).map((k) => ({ k, bytes: this.got.get(k)!, delay }))
    this.changed.clear()
    this.sum = this.count = 0
    return out
  }
}

/** Alan taraf: bir deneme bağlantısı. Süresi ve alacağı veri sınırlıdır. */
export class ProbeReceiver {
  private readonly pc = new RTCPeerConnection({ iceServers: iceServers() })
  private readonly meter = new ProbeMeter()
  private readonly timer = setTimeout(() => this.close(), RECEIVE_MAX_MS)
  private readonly stopReports: () => void
  private closed = false

  constructor(offer: Extract<ProbeMessage, { step: 'sdp' }>, send: (m: ProbeMessage) => boolean) {
    const { sid, att } = offer
    const ch = channel(this.pc)
    ch.addEventListener('message', (e: MessageEvent<unknown>) => {
      if (!this.meter.add(e.data, wallClock()) || this.meter.total > RECEIVE_MAX_BYTES) this.close()
    })
    this.pc.addEventListener('datachannel', () => this.close())
    this.stopReports = every(REPORT_EVERY_MS, () => {
      for (const r of this.meter.take()) send({ type: 'screen-probe', sid, att, step: 'report', ...r })
    })
    void this.answer(offer.sdp, (sdp) => send({ type: 'screen-probe', sid, att, step: 'sdp', kind: 'answer', sdp })).catch(() => this.close())
  }

  private async answer(offer: string, send: (sdp: string) => void) {
    checkProbeSdp(offer)
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offer })
    await this.pc.setLocalDescription(await this.pc.createAnswer())
    await waitForGatheringComplete(this.pc)
    if (!this.closed) send(this.pc.localDescription?.sdp ?? '')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.stopReports()
    clearTry(() => this.pc.close())
  }
}
