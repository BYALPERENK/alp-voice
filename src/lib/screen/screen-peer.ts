// Tek bir görüntü bağlantısı (docs/EKRAN.md §3.1, §4.2): gönderen (`OutPeer`) ve alan (`InPeer`) taraf.
// Ses bağlantısından (`call/peer.ts`) bağımsızdır; buradaki hata yalnızca görüntüyü kapatır.

import { iceServers, waitForGatheringComplete } from '../rtc/ice'
import type { HealthReport } from './messages'
import { clearTry, type Incoming, type LinkEvents, type Outgoing } from './ports'
import type { LinkSample } from './health'
import { OutageWatch } from './renew'
import { withStartBitrate, withStereo } from './sdp'

type Stats = Record<string, unknown> & { id: string; type: string }

async function readStats(pc: RTCPeerConnection): Promise<Stats[]> {
  const out: Stats[] = []
  ;(await pc.getStats()).forEach((s: Stats) => out.push(s))
  return out
}

/** Şu an kullanılan ağ yolu */
function activePair(all: Stats[]): Stats | undefined {
  const id = all.find((s) => s.type === 'transport')?.selectedCandidatePairId
  return all.find((s) => s.id === id)
}
/** Bu kadar süredir dönmeyen sayaç okuması beklenmez, yenisi başlatılır. */
const READ_STUCK_MS = 1_000
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)

/** Bağlantı durumunu tek seferlik olaylara çevirir. `disconnected` hata değildir: toparlanabilir;
 *  toparlanmazsa tarayıcı `failed` der ya da sağlık raporu kesilir. */
function watchState(pc: RTCPeerConnection, ev: LinkEvents, isClosed: () => boolean) {
  let up = false
  pc.addEventListener('connectionstatechange', () => {
    if (isClosed()) return
    if (pc.connectionState === 'connected' && !up) {
      up = true
      ev.onConnected()
    } else if (pc.connectionState === 'failed') ev.onFailed()
  })
}

export interface OutOptions {
  id: number
  worker: Worker
  /** Taşıyıcı görüntü; bütün izleyenlere aynısı bağlanır */
  carrier: MediaStreamTrack
  audio: MediaStreamTrack | null
  bitrate: number
  servers?: RTCIceServer[]
}

export class OutPeer implements Outgoing {
  private readonly pc: RTCPeerConnection
  private readonly audioSender: RTCRtpSender | null = null
  private readonly outage: OutageWatch
  private closed = false
  /** Ağa verilen görüntü baytı (yeniden göndermeler hariç): kuyruk tahmini bununla yapılır */
  sentBytes = 0
  private src = 0
  private congested = false
  private measured = false
  private readingSince = -Infinity
  /** ses bağlantısının son gidiş-dönüşü */
  private rtt: number | null = null

  constructor(
    private readonly o: OutOptions,
    private readonly ev: LinkEvents,
    private readonly onClose: () => void,
  ) {
    this.outage = new OutageWatch(o.bitrate)
    const pc = (this.pc = new RTCPeerConnection({ iceServers: o.servers ?? iceServers() }))
    try {
      const stream = new MediaStream()
      const video = pc.addTransceiver(o.carrier, { direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: o.bitrate * 1.5 }] })
      video.setCodecPreferences(videoCodecs())
      video.sender.transform = new RTCRtpScriptTransform(o.worker, { id: o.id, kind: 'video' })
      if (o.audio) {
        const audio = pc.addTransceiver('audio', { direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: 128_000 }] })
        audio.setCodecPreferences((RTCRtpSender.getCapabilities('audio')?.codecs ?? []).filter((c) => c.mimeType === 'audio/opus'))
        audio.sender.transform = new RTCRtpScriptTransform(o.worker, { id: o.id, kind: 'audio' })
        this.audioSender = audio.sender
      }
    } catch (e) {
      pc.close()
      throw e
    }
    watchState(pc, ev, () => this.closed)
    // Bu bağlantı yalnızca gönderir: karşıdan bir şey açılırsa kapatılır.
    pc.addEventListener('track', () => this.fail())
    pc.addEventListener('datachannel', () => this.fail())
  }

  private fail() {
    if (!this.closed) this.ev.onFailed()
  }

  async makeOffer(): Promise<string> {
    await this.pc.setLocalDescription(await this.pc.createOffer())
    await waitForGatheringComplete(this.pc)
    return this.pc.localDescription?.sdp ?? ''
  }

  async applyAnswer(sdp: string, startKbps: number): Promise<void> {
    await this.pc.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(sdp, startKbps) })
  }

  setSending(on: boolean): void {
    if (this.closed) return
    this.o.worker.postMessage({ t: 'on', id: this.o.id, on })
    // Ses göndericisi de boşaltılır; boşaltılamayan bağlantı kapatılır. İşçi bu arada zaten hiçbir şey vermez.
    this.audioSender?.replaceTrack(on ? this.o.audio : null).catch(() => this.fail())
  }

  /** İşçinin durum bildirimi (100 ms'de bir). */
  onStatus(src: number, congested: boolean): void {
    this.src = src
    this.congested ||= congested
  }

  /** Tarayıcının sayaçlarını okur; yeni ölçüm geldiyse `true`. */
  async poll(): Promise<boolean> {
    const t = performance.now()
    if (this.closed || t - this.readingSince < READ_STUCK_MS) return false
    this.readingSince = t
    const all = await readStats(this.pc).catch(() => [])
    if (this.closed || this.readingSince !== t) return false // yerine yenisi başlatılmış eski okuma sayılmaz
    this.readingSince = -Infinity
    const video = all.find((s) => s.type === 'outbound-rtp' && s.kind === 'video')
    const pair = activePair(all)
    if (!video || !pair) return false
    this.sentBytes = Math.max(this.sentBytes, num(video.bytesSent) - num(video.retransmittedBytesSent))
    this.measured = true
    const estimate = typeof pair.availableOutgoingBitrate === 'number' ? pair.availableOutgoingBitrate : null
    this.outage.sample(performance.now(), { sent: num(pair.bytesSent), received: num(pair.bytesReceived), estimate, rtt: this.rtt })
    return true
  }

  sample(): LinkSample | null {
    if (!this.measured) return null
    const s = { src: this.src, sent: this.sentBytes, congested: this.congested }
    this.congested = false
    return s
  }

  wantsRenew(rtt: number | null): boolean {
    this.rtt = rtt
    return !this.closed && this.outage.due(performance.now())
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.pc.close()
    this.onClose()
  }
}

/** H.264 High ve Main, paketleme kipi 1, bir de yeniden gönderme. İkisi birlikte sunulur: ekran kartı
 *  H.264 kodlayamayan ya da çözemeyen bilgisayarda tarayıcı High'ı hiç listelemiyor (ölçüldü). Gerçek
 *  görüntünün profilini bizim kodlayıcımız belirler; burada anlaşılan yalnızca taşıyıcınınkidir. */
function videoCodecs(): RTCRtpCodec[] {
  const all = RTCRtpSender.getCapabilities('video')?.codecs ?? []
  const h264 = (profile: RegExp) => all.filter((c) => c.mimeType === 'video/H264' && /packetization-mode=1/.test(c.sdpFmtpLine ?? '') && profile.test(c.sdpFmtpLine ?? ''))
  const main = [...h264(/profile-level-id=64/i), ...h264(/profile-level-id=4d/i)]
  if (main.length === 0) throw new Error('H.264 High ya da Main yok')
  return [...main, ...all.filter((c) => c.mimeType === 'video/rtx')]
}

const REPORT_MS = 500

export class InPeer implements Incoming {
  private readonly pc: RTCPeerConnection
  private closed = false
  private timer: ReturnType<typeof setInterval> | undefined
  private readingSince = -Infinity
  private readonly report: HealthReport = { rx: 0, dec: 0, drop: 0, age: 0, buf: 0, vis: true }
  private decodedAt = performance.now()
  private buffer = { delay: 0, frames: 0 }

  /** `onStream`: görüntü (ve varsa ses) geldi; kapanınca `null`. */
  constructor(
    private readonly ev: LinkEvents,
    private readonly onStream: (s: MediaStream | null) => void,
    servers: RTCIceServer[] = iceServers(),
  ) {
    const pc = (this.pc = new RTCPeerConnection({ iceServers: servers }))
    watchState(pc, ev, () => this.closed)
    pc.addEventListener('datachannel', () => this.closed || ev.onFailed())
  }

  /** `offer` denetlenmiş olmalı (`checkScreenSdp`). */
  async makeAnswer(offer: string): Promise<string> {
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offer })
    const tracks = this.pc.getReceivers().map((r) => r.track)
    const answer = await this.pc.createAnswer()
    await this.pc.setLocalDescription({ type: 'answer', sdp: withStereo(answer.sdp ?? '') })
    await waitForGatheringComplete(this.pc)
    if (this.closed) throw new Error('Bağlantı kapandı')
    this.onStream(new MediaStream(tracks))
    this.timer = setInterval(() => void this.read(), REPORT_MS)
    return this.pc.localDescription?.sdp ?? ''
  }

  private async read() {
    const t = performance.now()
    if (t - this.readingSince < READ_STUCK_MS) return
    this.readingSince = t
    const all = await readStats(this.pc).catch(() => [])
    if (this.closed || this.readingSince !== t) return
    this.readingSince = -Infinity
    const v = all.find((s) => s.type === 'inbound-rtp' && s.kind === 'video')
    if (!v) return
    const r = this.report
    if (num(v.framesDecoded) > r.dec) this.decodedAt = performance.now()
    r.rx = Math.max(r.rx, Math.round(num(v.bytesReceived)))
    r.dec = Math.max(r.dec, Math.round(num(v.framesDecoded)))
    r.drop = Math.round(num(v.framesDropped))
    const delay = num(v.jitterBufferDelay)
    const frames = num(v.jitterBufferEmittedCount)
    if (frames > this.buffer.frames) r.buf = Math.round(Math.max(0, (1000 * (delay - this.buffer.delay)) / (frames - this.buffer.frames)))
    this.buffer = { delay, frames }
  }

  sample(): HealthReport {
    const age = Math.min(3_600_000, Math.round(performance.now() - this.decodedAt))
    return { ...this.report, buf: Math.min(3_600_000, this.report.buf), age, vis: document.visibilityState === 'visible' }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    clearTry(() => this.onStream(null))
    this.pc.close()
  }
}
