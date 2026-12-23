// Tek bir karşı tarafla WebRTC bağlantısı: ses parçası + kontrol kanalı.
// Grup (Aşama 2) her üye için bir Peer kullanacak.

import { collectCandidates, family, iceServers, waitForGatheringComplete, type GatherResult, type GatheredCandidate, type StunError } from '../rtc/ice'
import { checkRemoteSdp, refreshCandidate, remoteCandidates, type RemoteCandidate } from '../rtc/sdp'
import { readLinkStats, type LinkStats } from '../rtc/stats'
import { Inbound, encodeControl, type ControlMessage } from './protocol'

export type PeerEnd = 'bye' | 'closed' | 'failed'

/**
 * İlk bağlantı kurulmadan ICE "failed" olursa bağlantı kapatılmaz: kodlar elle iletildiği için
 * karşı taraf denetimlere çok sonra başlayabilir (cevap kodu yapıştırılana kadar). Chromium,
 * cevapsız denetimleri ~15 sn sonra bırakır; karşıdan denetim gelince kendiliğinden toparlanır.
 * Bu arada modemdeki geçidin açık kalması için denetimler bu kadar bekledikten sonra yenilenir.
 * Ne zaman vazgeçileceğine bağlantının sahibi (oda mantığındaki zaman aşımları) karar verir.
 */
const REFRESH_DELAY_MS = 2_000
/** Kurulum sırasında denetim istatistiklerinin örneklenme aralığı (teşhis günlüğü için) */
const PROBE_MS = 3_000

interface CheckCounts {
  sent: number
  responses: number
  received: number
}

export interface PeerHandlers {
  onConnection(state: RTCPeerConnectionState): void
  onTrack(stream: MediaStream): void
  onChannelOpen(): void
  onMessage(m: ControlMessage): void
  onEnd(reason: PeerEnd): void
  onLog(msg: string, level?: 'info' | 'warn' | 'error'): void
}

export interface LocalDescription {
  sdp: string
  gather: GatherResult
}

export class Peer {
  readonly pc: RTCPeerConnection
  readonly channel: RTCDataChannel
  readonly candidates: GatheredCandidate[] = []
  readonly stunErrors: StunError[] = []
  private ended = false
  private channelWasOpen = false
  private everConnected = false
  private readonly t0 = performance.now()
  /** Karşı tarafın adayları (denetimleri yenilemek için) */
  private remote: RemoteCandidate[] = []
  private refreshes = 0
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private probeTimer: ReturnType<typeof setInterval> | undefined
  /** Son denetim turunun aday çifti sayaçları */
  private checks = new Map<string, CheckCounts>()

  constructor(private readonly h: PeerHandlers) {
    const pc = new RTCPeerConnection({ iceServers: iceServers() })
    this.pc = pc
    collectCandidates(pc, this.candidates, this.stunErrors)

    pc.addEventListener('iceconnectionstatechange', () => {
      if (this.ended) return
      const ice = pc.iceConnectionState
      if (ice === 'checking') this.startProbe()
      // Yenilenen kurulum turlarının durum değişimleri yazılmaz (turlar ayrıca, sayaçlarıyla yazılır).
      if (!this.everConnected && this.refreshes > 0 && ice !== 'connected' && ice !== 'completed') return
      this.h.onLog(`ICE: ${ice} (${this.since()})`, ice === 'failed' ? 'error' : 'info')
    })
    pc.addEventListener('connectionstatechange', () => {
      if (this.ended) return
      const st = pc.connectionState
      if (st === 'connected' && !this.everConnected) {
        this.everConnected = true
        this.stopTimers()
        void this.logPath()
      }
      this.h.onConnection(st)
      if (st === 'failed') {
        if (this.everConnected) this.finish('failed')
        else this.setupFailed()
      }
    })
    pc.addEventListener('track', (ev) => {
      if (this.ended) return
      this.h.onTrack(ev.streams[0] ?? new MediaStream([ev.track]))
    })

    // Kontrol kanalı her bağlantıda sabit kimlikle açılır (docs/MIMARI.md §6.1).
    const ch = pc.createDataChannel('control', { negotiated: true, id: 0 })
    this.channel = ch
    ch.addEventListener('open', () => {
      if (this.ended) return
      this.channelWasOpen = true
      this.h.onChannelOpen()
    })
    const inbound = new Inbound()
    ch.addEventListener('message', (ev) => {
      if (this.ended) return
      const m = inbound.receive(ev.data) // geçersizler ve hız sınırını aşanlar düşer
      if (!m) return
      if (m.type === 'bye') this.finish('bye')
      else this.h.onMessage(m)
    })
    // Karşı taraf bağlantıyı kapattıysa kanal hemen kapanır (bye kaçmış olsa bile).
    ch.addEventListener('close', () => {
      if (!this.ended && this.channelWasOpen) this.finish('closed')
    })
  }

  private since(): string {
    return `${((performance.now() - this.t0) / 1000).toFixed(1)} sn`
  }

  private finish(reason: PeerEnd) {
    if (this.ended) return
    this.ended = true
    this.stopTimers()
    this.h.onEnd(reason)
  }

  private stopTimers() {
    clearTimeout(this.refreshTimer)
    clearInterval(this.probeTimer)
    this.probeTimer = undefined
  }

  /** İlk bağlantı kurulamadan denetimler cevapsız kaldı: kapatma, kısa süre sonra yenile. */
  private setupFailed() {
    this.refreshes++
    const n = this.refreshes
    // Günlük dolmasın: ilk üç tur ve sonra her beşinci tur yazılır.
    if (n <= 3 || n % 5 === 0) {
      this.h.onLog(`Bağlantı denemesi cevapsız kaldı (${this.since()}, ${n}. tur; ${this.checkSummary()}); denemeler yenileniyor`, 'warn')
    }
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => this.refreshChecks(), REFRESH_DELAY_MS)
  }

  /** Karşı tarafın adaylarını yeni "foundation" ile yeniden ekler: ölen denetimler yeniden başlar. */
  private refreshChecks() {
    if (this.ended || this.everConnected || !this.pc.remoteDescription || this.pc.connectionState === 'closed') return
    this.checks.clear()
    const seed = new Uint32Array(this.remote.length)
    crypto.getRandomValues(seed)
    this.remote.forEach((c, i) => {
      const candidate = refreshCandidate(c.candidate, seed[i])
      this.pc.addIceCandidate({ candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex }).catch(() => undefined)
    })
    this.startProbe()
  }

  private startProbe() {
    if (this.probeTimer || this.everConnected || this.ended) return
    this.probeTimer = setInterval(() => void this.probe(), PROBE_MS)
  }

  private async probe() {
    if (this.ended || this.everConnected) return this.stopTimers()
    const report = await this.pc.getStats().catch(() => null)
    report?.forEach((s: Record<string, unknown> & { id: string; type: string }) => {
      if (s.type !== 'candidate-pair') return
      this.checks.set(s.id, {
        sent: Number(s.requestsSent ?? 0),
        responses: Number(s.responsesReceived ?? 0),
        received: Number(s.requestsReceived ?? 0),
      })
    })
  }

  /** Son turun denetim sayaçları: gidiyor mu, cevap geliyor mu, karşıdan denetim geliyor mu. */
  private checkSummary(): string {
    let sent = 0
    let responses = 0
    let received = 0
    for (const c of this.checks.values()) {
      sent += c.sent
      responses += c.responses
      received += c.received
    }
    return `${this.checks.size} yol, giden denetim ${sent}, gelen cevap ${responses}, karşıdan gelen denetim ${received}`
  }

  /** Bağlantı kurulunca seçilen yolu yazar (adres yazılmaz; yalnızca türü ve ailesi). */
  private async logPath() {
    try {
      const report = await this.pc.getStats()
      const all = new Map<string, Record<string, unknown>>()
      report.forEach((s: Record<string, unknown> & { id: string }) => all.set(s.id, s))
      let pair: Record<string, unknown> | undefined
      for (const s of all.values()) {
        if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') pair = all.get(s.selectedCandidatePairId)
      }
      if (!pair) return
      const local = all.get(pair.localCandidateId as string) ?? {}
      const remote = all.get(pair.remoteCandidateId as string) ?? {}
      const fam = family(local.address as string) ?? family(remote.address as string)
      const parts = [
        `${local.candidateType ?? '?'} → ${remote.candidateType ?? '?'}`,
        String(local.protocol ?? '?').toUpperCase(),
        fam ? `IPv${fam}` : 'IP ailesi ?',
      ]
      if (typeof local.networkType === 'string') parts.push(local.networkType)
      if (typeof pair.currentRoundTripTime === 'number') parts.push(`RTT ${Math.round(pair.currentRoundTripTime * 1000)} ms`)
      if (this.refreshes) parts.push(`${this.refreshes} yenilemeden sonra`)
      this.h.onLog(`Bağlantı yolu: ${parts.join(' · ')} (${this.since()})`)
    } catch {
      /* yalnızca teşhis */
    }
  }

  get isEnded(): boolean {
    return this.ended
  }

  attach(stream: MediaStream): void {
    for (const t of stream.getAudioTracks()) this.pc.addTrack(t, stream)
  }

  /** Tutulan (henüz gönderilmeyen) ses parçası ve onu alacak gönderici; `held === null`: tutulmuyor.
   *  Tutulurken `replaceTrack` (mikrofon değişimi) göndericiye değil yalnızca buraya yazar. */
  private held: MediaStreamTrack | null = null
  private heldSender: RTCRtpSender | null = null
  private releasing: Promise<void> | null = null

  /** Ses akışı bağlantıya (SDP'ye) eklenir ama gönderici boştur: `releaseSend` çağrılana kadar
   *  karşıya ses gitmez (yeniden görüşme gerekmez). Ses parçası yoksa hata (sessizce geçmez). */
  attachHeld(stream: MediaStream): void {
    const t = stream.getAudioTracks()[0]
    if (!t) throw new Error('Mikrofon parçası yok.')
    const tr = this.pc.addTransceiver('audio', { direction: 'sendrecv', streams: [stream] })
    this.held = t
    this.heldSender = tr.sender
  }

  /** Tutulan parçayı göndermeye başlar (tutulmuyorsa etkisiz; aynı anda ikinci çağrı ilkini bekler).
   *  Bu sırada mikrofon değişirse son parça verilir. Başarısız olursa gönderici boşaltılır (yarım
   *  kalmış bir parça gitmesin), son parça tutulmaya devam eder ve hata yükselir. */
  releaseSend(): Promise<void> {
    this.releasing ??= this.doRelease().finally(() => (this.releasing = null))
    return this.releasing
  }

  private async doRelease(): Promise<void> {
    const sender = this.heldSender
    if (!this.held || !sender) return
    try {
      while (this.held) {
        const t: MediaStreamTrack = this.held
        await sender.replaceTrack(t)
        if (this.held === t) this.held = null
      }
    } catch (e) {
      await sender.replaceTrack(null).catch(() => undefined)
      throw e
    }
    this.heldSender = null
  }

  get sendHeld(): boolean {
    return this.held !== null
  }

  async replaceTrack(track: MediaStreamTrack): Promise<void> {
    if (this.held) {
      this.held = track
      return
    }
    for (const s of this.pc.getSenders()) {
      if (s.track?.kind === 'audio' || s.track === null) await s.replaceTrack(track)
    }
  }

  private async finishDescription(): Promise<LocalDescription> {
    const gather = await waitForGatheringComplete(this.pc)
    return { sdp: this.pc.localDescription?.sdp ?? '', gather }
  }

  /** Davet eden: teklif oluşturur, adayları toplar. Mikrofon önceden `attach` edilmiş olmalı. */
  async makeOffer(): Promise<LocalDescription> {
    await this.pc.setLocalDescription(await this.pc.createOffer())
    return this.finishDescription()
  }

  /** Katılan: gelen teklifi denetleyip uygular, cevap üretir. */
  async makeAnswer(remoteOffer: string, local: MediaStream, hold = false): Promise<LocalDescription> {
    checkRemoteSdp(remoteOffer)
    // Tutulan cevap: parça ilk beklemeden önce tutulur, böylece bu arada mikrofon değişirse
    // `replaceTrack` göndericiye değil tutulan parçaya yazar.
    if (hold) {
      const t = local.getAudioTracks()[0]
      if (!t) throw new Error('Mikrofon parçası yok.')
      this.held = t
    }
    // Yalnızca geliştirme testleri: karşı tarafa ulaşılamayan (ör. NAT'ın düşürdüğü) adayları taklit eder.
    if (import.meta.env.DEV && (globalThis as { __ALP_E2E__?: { breakRemote?: boolean } }).__ALP_E2E__?.breakRemote) {
      remoteOffer = remoteOffer.replace(/^(a=candidate:\S+ \d+ \S+ \d+ \S+ )\d+/gm, (_, p: string) => `${p}40999`)
    }
    await this.pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer })
    this.remote = remoteCandidates(remoteOffer)
    if (hold) this.bindHeldAnswer(local)
    else this.attach(local)
    await this.pc.setLocalDescription(await this.pc.createAnswer())
    return this.finishDescription()
  }

  /** Cevap tarafı, tutulan ses: teklifin ses bölümü gönderen-alan olur, gönderici boş kalır. Ses
   *  bölümü bulunamazsa güvenli tarafta kalınır: hata (normal `attach`'e düşülmez). */
  private bindHeldAnswer(local: MediaStream) {
    const tr = this.pc.getTransceivers().find((x) => x.receiver.track.kind === 'audio' && x.currentDirection !== 'stopped')
    if (!tr) throw new Error('Teklifte ses bölümü yok.')
    tr.direction = 'sendrecv'
    tr.sender.setStreams?.(local)
    this.heldSender = tr.sender
  }

  /** Teklif gönderilmiş ve cevap bekleniyor mu (mesh'te gelen cevabın doğrulanması için). */
  get awaitingAnswer(): boolean {
    return this.pc.signalingState === 'have-local-offer'
  }

  get isConnected(): boolean {
    return this.pc.connectionState === 'connected'
  }

  async applyAnswer(remoteAnswer: string): Promise<void> {
    checkRemoteSdp(remoteAnswer)
    await this.pc.setRemoteDescription({ type: 'answer', sdp: remoteAnswer })
    this.remote = remoteCandidates(remoteAnswer)
  }

  /** `false`: gönderilemedi (kanal açık değil ya da kapanıyor). Oda mesajları buna bakmaz (kopan
   *  bağlantı zaten ayrıca işlenir); ekran paylaşımı bakar. */
  send(m: ControlMessage): boolean {
    if (this.channel.readyState !== 'open') return false
    try {
      this.channel.send(encodeControl(m))
      return true
    } catch {
      return false // kanal kapanıyor
    }
  }

  /** İsteyerek ayrılma: `bye` gönderir ve ağa çıkması için kısa süre bekler. */
  async bye(): Promise<void> {
    if (this.channel.readyState !== 'open') return
    this.send({ type: 'bye' })
    const until = performance.now() + 500
    while (this.channel.bufferedAmount > 0 && performance.now() < until) {
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 100))
  }

  close(): void {
    this.ended = true
    this.stopTimers()
    this.pc.close()
  }

  stats(): Promise<LinkStats> {
    return readLinkStats(this.pc)
  }

  /** Karşıdan gelen sesin anlık seviyesi (0..1); konuşuyor göstergesi için ucuz yol. */
  remoteLevel(): number {
    for (const r of this.pc.getReceivers()) {
      if (r.track.kind !== 'audio') continue
      const src = r.getSynchronizationSources()[0]
      // timestamp, performance.now() ile aynı zaman tabanındadır; bayat değerler sayılmaz.
      if (src && typeof src.audioLevel === 'number' && src.timestamp > performance.now() - 500) {
        return src.audioLevel
      }
    }
    return 0
  }
}
