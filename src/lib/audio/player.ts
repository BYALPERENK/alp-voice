// Uzaktan gelen sesi çalma. Varsayılan yol gizli <audio> elementidir (yankı engelleme
// referansı için güvenli seçim, docs/MIMARI.md §7.2); Web Audio yolu R3 denemesi için durur.

import type { PlaybackMode } from '../settings.svelte'

type SinkCapable = { setSinkId(id: string): Promise<void> }

const sinkArg = (id: string) => (id === 'default' ? '' : id)

export class RemotePlayer {
  private el: HTMLAudioElement | null = null
  private ctx: AudioContext | null = null
  private gain: GainNode | null = null
  private muted = false
  private volume = 1

  constructor(private readonly stream: MediaStream) {}

  /** stop() sonrasında bekleyen start() adımları iş yapmaz, açtıklarını kapatır. */
  private stopped = false

  async start(mode: PlaybackMode, sinkId: string, volume: number, muted: boolean): Promise<void> {
    this.release()
    this.stopped = false
    this.volume = volume
    this.muted = muted
    const el = new Audio()
    el.srcObject = this.stream
    this.el = el

    if (mode === 'element') {
      el.volume = Math.min(1, volume)
      el.muted = muted
      if (sinkArg(sinkId)) await el.setSinkId(sinkArg(sinkId))
      if (this.stopped) return
      await el.play()
      return
    }

    // Chromium'da uzak WebRTC akışı Web Audio'ya ancak bir medya elementine de bağlıysa akar.
    el.muted = true
    await el.play().catch(() => undefined)
    if (this.stopped) return
    const ctx = new AudioContext({ latencyHint: 'interactive' })
    this.ctx = ctx
    const gain = ctx.createGain()
    gain.gain.value = 0
    this.gain = gain
    ctx.createMediaStreamSource(this.stream).connect(gain).connect(ctx.destination)
    if (sinkArg(sinkId)) await (ctx as unknown as SinkCapable).setSinkId(sinkArg(sinkId))
    if (this.stopped) return
    if (ctx.state === 'suspended') await ctx.resume()
    if (this.stopped) return
    gain.gain.value = this.muted ? 0 : this.volume
  }

  setVolume(v: number): void {
    this.volume = v
    if (this.gain) this.gain.gain.value = this.muted ? 0 : v
    else if (this.el) this.el.volume = Math.min(1, v)
  }

  setMuted(m: boolean): void {
    this.muted = m
    if (this.gain) this.gain.gain.value = m ? 0 : this.volume
    else if (this.el) this.el.muted = m
  }

  async setSink(sinkId: string): Promise<void> {
    if (this.ctx) await (this.ctx as unknown as SinkCapable).setSinkId(sinkArg(sinkId))
    else if (this.el) await this.el.setSinkId(sinkArg(sinkId))
  }

  stop(): void {
    this.stopped = true
    this.release()
  }

  private release(): void {
    if (this.el) {
      this.el.pause()
      this.el.srcObject = null
      this.el = null
    }
    if (this.ctx) {
      void this.ctx.close()
      this.ctx = null
      this.gain = null
    }
  }
}

/** Seçili çıkışa kısa bir deneme sesi çalar. */
export const playTestTone = (sinkId: string): Promise<void> => playTone(sinkId, 660, 0.12, 0.6)
/** Biri ekranını izlemeye başladı: uygulama küçültülmüşken de fark edilsin. `ok`: çıkış hazır olunca
 *  yeniden sorulur (bu arada sağırlaştırılmış ya da aygıt değişmiş olabilir). */
export const playViewerTone = (sinkId: string, ok: () => boolean): Promise<void> => playTone(sinkId, 880, 0.06, 0.25, ok)

async function playTone(sinkId: string, hz: number, level: number, secs: number, ok = () => true): Promise<void> {
  const ctx = new AudioContext()
  try {
    const osc = ctx.createOscillator()
    osc.frequency.value = hz
    const g = ctx.createGain()
    g.gain.setValueAtTime(0, ctx.currentTime)
    g.gain.linearRampToValueAtTime(level, ctx.currentTime + 0.03)
    g.gain.linearRampToValueAtTime(0, ctx.currentTime + secs)
    const dest = ctx.createMediaStreamDestination()
    osc.connect(g).connect(dest)
    const el = new Audio()
    el.srcObject = dest.stream
    if (sinkArg(sinkId)) await el.setSinkId(sinkArg(sinkId))
    if (!ok()) return
    osc.start()
    await el.play()
    await new Promise((r) => setTimeout(r, secs * 1000 + 50))
    osc.stop()
    el.pause()
    el.srcObject = null
  } finally {
    await ctx.close()
  }
}

/** Bir ses parçasının anlık seviyesini (0..1) ölçen hafif ölçer. */
export class LevelMeter {
  private ctx: AudioContext
  private analyser: AnalyserNode
  private buf: Float32Array<ArrayBuffer>

  constructor(stream: MediaStream) {
    this.ctx = new AudioContext()
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = 512
    this.buf = new Float32Array(this.analyser.fftSize)
    this.ctx.createMediaStreamSource(stream).connect(this.analyser)
  }

  level(): number {
    this.analyser.getFloatTimeDomainData(this.buf)
    let sum = 0
    for (const v of this.buf) sum += v * v
    return Math.min(1, Math.sqrt(sum / this.buf.length) * 4)
  }

  close(): void {
    void this.ctx.close()
  }
}
