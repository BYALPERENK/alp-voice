// Gürültü bastırma dinleme testi (docs/MIMARI.md §7.4): aynı konuşma tek kayıttan üç biçimde
// dinlenir ve kör seçilir. Uygulamadaki modların kıyasıdır (yalnızca modellerin değil): hepsinde
// yankı engelleme ve otomatik seviye açıktır.
//
// Mikrofon aynı anda iki kez açılır: yerleşik NS kapalı ("ham") ve açık ("standart"). Chromium
// her parçaya kendi ses işleme ayarını uygular (Edge 158'de denendi). Yapay zekâ modeli ham
// kayda sonradan, uygulamanın kendi ses işleme katmanıyla (OfflineAudioContext) uygulanır; yani
// görüşmede duyulacak sesin aynısı. Seçenekler zamanca hizalanır, aynı uzunlukta kesilir,
// ortak konuşma bölümlerine göre ses seviyesi eşitlenir ve karışık sırayla verilir.
//
// Görüşme sırasında test yapılmaz: hoparlörden çalınan örnekler görüşme mikrofonuna girip
// karşıya duyulabilir (yankı engelleme bir gizlilik garantisi değildir).

import type { NoiseMode } from '../settings.svelte'
import { AI_MODEL, addWorklet, capture, loadModel } from './mic'
import type { DenoiserKind, ProcessorMessage, ProcessorOptions, RecorderOptions } from './worklet/mic-processor'

export const TEST_SECONDS = 5
const RATE = 48_000
const LEN = TEST_SECONDS * RATE
/** Model gecikmesi için kayda sondan eklenen sessizlik */
const PAD = RATE / 5

export interface Candidate {
  /** Karışık sıradaki harf (A, B, ...) */
  label: string
  mode: NoiseMode
  data: Float32Array
}

export const MODE_TITLES: Record<NoiseMode, string> = {
  off: 'Kapalı',
  webrtc: 'Standart',
  ai: 'Yapay zekâ',
}

export interface Recording {
  raw: Float32Array
  /** Yerleşik NS'li kayıt; aynı anda ikinci kez açılamadıysa yok */
  std: Float32Array | null
}

export class TestAborted extends Error {
  constructor() {
    super('Test iptal edildi.')
    this.name = 'TestAborted'
  }
}

/**
 * Mikrofondan TEST_SECONDS süre kaydeder. Kayıt hiçbir yere gönderilmez, yalnızca bellekte kalır.
 * `signal` iptal edilirse (panel kapandı) mikrofonlar hemen bırakılır.
 */
export async function record(deviceId: string, onProgress: (p: number) => void, signal: AbortSignal): Promise<Recording> {
  const streams: MediaStream[] = []
  let ctx: AudioContext | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const check = () => {
    if (signal.aborted) throw new TestAborted()
  }
  try {
    check()
    streams.push(await capture(deviceId, 'off'))
    check()
    let haveStd = false
    try {
      streams.push(await capture(deviceId, 'webrtc'))
      haveStd = true
    } catch {
      // Aynı anda ikinci kez açılamadı: "Standart" seçeneği olmadan sürer.
    }
    check()
    streams.forEach((s) => s.getTracks().forEach((t) => (t.enabled = true)))
    try {
      ctx = new AudioContext({ sampleRate: RATE, sinkId: { type: 'none' } } as AudioContextOptions)
    } catch {
      ctx = new AudioContext({ sampleRate: RATE })
    }
    const c = ctx
    await addWorklet(c)
    check()
    const merger = c.createChannelMerger(streams.length)
    streams.forEach((s, i) => c.createMediaStreamSource(s).connect(merger, 0, i))
    const opts: RecorderOptions = { length: LEN, channels: streams.length }
    const rec = new AudioWorkletNode(c, 'alp-rec', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: streams.length,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete',
      processorOptions: opts,
    })
    // Düğümün işlenmesi için hedefe bağlı olması gerekir; çıkışı sessizdir.
    const mute = c.createGain()
    mute.gain.value = 0
    merger.connect(rec).connect(mute).connect(c.destination)
    // Süre sınırı ve iptal, ses bağlamının başlamasını beklerken de geçerli.
    const chans = await new Promise<Float32Array[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Kayıt tamamlanmadı.')), (TEST_SECONDS + 5) * 1000)
      onAbort = () => reject(new TestAborted())
      signal.addEventListener('abort', onAbort)
      rec.port.onmessage = (ev: MessageEvent<number | Float32Array[]>) => {
        if (typeof ev.data === 'number') onProgress(ev.data)
        else resolve(ev.data)
      }
      if (c.state !== 'running') c.resume().catch(reject)
    })
    onProgress(1)
    if (rms(chans[0]) < 1e-6) throw new Error('Mikrofondan ses alınamadı.')
    return { raw: chans[0], std: haveStd ? chans[1] : null }
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()))
    void ctx?.close()
  }
}

function rms(a: Float32Array, from = 0, to = a.length): number {
  let s = 0
  for (let i = from; i < to; i++) s += a[i] * a[i]
  return Math.sqrt(s / Math.max(1, to - from))
}

/**
 * Ham kayda bir modeli görüşmedeki ses işleme katmanıyla uygular. Model gerçekten kurulmadıysa
 * (katman hata bildirdi, ses işlenmeden geçerdi) hata verir; işlenmemiş ses aday sayılmaz.
 */
export async function applyModel(input: Float32Array, kind: DenoiserKind): Promise<Float32Array> {
  const module = await loadModel(kind)
  const ctx = new OfflineAudioContext({ numberOfChannels: 1, length: input.length + PAD, sampleRate: RATE })
  await addWorklet(ctx)
  // Sona sessizlik eklenir: modelin gecikmesi kadar son ses de çıkışa ulaşsın.
  const buf = ctx.createBuffer(1, input.length + PAD, RATE)
  buf.copyToChannel(input as Float32Array<ArrayBuffer>, 0)
  const src = ctx.createBufferSource()
  src.buffer = buf
  const opts: ProcessorOptions = { kind, module, gate: null }
  const node = new AudioWorkletNode(ctx, 'alp-mic', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: opts,
  })
  let failed = ''
  const ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ses işleme katmanı cevap vermedi')), 5_000)
    node.port.onmessage = (ev: MessageEvent<ProcessorMessage>) => {
      const m = ev.data
      if (m.type === 'ready' && m.module === kind) {
        clearTimeout(t)
        resolve()
      } else if (m.type === 'ready' || m.type === 'error') {
        clearTimeout(t)
        reject(new Error(m.type === 'error' ? m.message : 'model kurulamadı'))
      }
    }
  })
  node.onprocessorerror = () => (failed = 'ses işleme katmanında hata')
  await ready
  src.connect(node).connect(ctx.destination)
  src.start()
  const out = await ctx.startRendering()
  if (failed) throw new Error(failed)
  return out.getChannelData(0)
}

/** `b`, `a`'ya göre kaç örnek geride (0..maxLag); kaba ızgarada çapraz ilişkiyle. */
export function lagOf(a: Float32Array, b: Float32Array, maxLag: number): number {
  let best = 0
  let bestS = -Infinity
  const n = Math.min(a.length, b.length - maxLag)
  for (let lag = 0; lag <= maxLag; lag += 8) {
    let s = 0
    for (let i = 0; i < n; i += 4) s += a[i] * b[i + lag]
    if (s > bestS) {
      bestS = s
      best = lag
    }
  }
  return best
}

/** Gecikmeyi kırpar ve ham kayıtla aynı uzunlukta keser. */
function align(raw: Float32Array, processed: Float32Array): Float32Array {
  const lag = lagOf(raw, processed, Math.min(PAD, processed.length - raw.length))
  return processed.slice(lag, lag + raw.length)
}

/**
 * Konuşma bölümleri (10 ms dilimler): en temiz kayıtta en yüksek enerjiye 25 dB'den yakın
 * olan dilimler. Tüm seçenekler aynı bölümlere göre eşitlenir; böylece gürültülü seçenekte
 * kazancı fan sesi belirlemez.
 */
export function speechMask(ref: Float32Array): boolean[] {
  const F = 480
  const e: number[] = []
  for (let i = 0; i + F <= ref.length; i += F) e.push(rms(ref, i, i + F))
  const sorted = [...e].sort((x, y) => y - x)
  const top = sorted[Math.floor(sorted.length * 0.05)] ?? 0
  return e.map((v) => top > 0 && v > top * Math.pow(10, -25 / 20))
}

/**
 * Ses seviyesini eşitler: maskedeki (konuşma) dilimlerin RMS'i -20 dBFS'e getirilir; tepe 0,95'i
 * geçmez, en fazla 8 kat yükseltilir. Daha yüksek ses "daha iyi" gibi duyulmasın.
 */
export function normalize(a: Float32Array, mask?: boolean[]): Float32Array {
  const F = 480
  let s = 0
  let n = 0
  for (let k = 0; k * F + F <= a.length; k++) {
    if (mask && !mask[k]) continue
    for (let i = k * F; i < k * F + F; i++) s += a[i] * a[i]
    n += F
  }
  const level = n ? Math.sqrt(s / n) : 0
  let peak = 0
  for (const v of a) peak = Math.max(peak, Math.abs(v))
  if (level < 1e-5 || peak < 1e-5) return a.slice()
  const gain = Math.min(0.1 / level, 0.95 / peak, 8)
  return a.map((v) => v * gain)
}

/** Fisher–Yates; kriptografik rastgele sayıyla (sıra tahmin edilmesin). */
export function shuffle<T>(xs: T[]): T[] {
  const a = xs.slice()
  const r = new Uint32Array(a.length)
  crypto.getRandomValues(r)
  for (let i = a.length - 1; i > 0; i--) {
    const j = r[i] % (i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export interface Prepared {
  candidates: Candidate[]
  /** Hazırlanamayan seçenekler ve sebepleri */
  skipped: string[]
}

/** Kayıttan seçenekleri hazırlar: işler, hizalar, eşitler, karıştırır, harf verir. */
export async function prepare(rec: Recording): Promise<Prepared> {
  const skipped: string[] = []
  const list: { mode: NoiseMode; data: Float32Array }[] = [{ mode: 'off', data: rec.raw }]
  if (rec.std) list.push({ mode: 'webrtc', data: rec.std })
  else skipped.push('Standart: mikrofon aynı anda ikinci kez açılamadı')
  try {
    list.push({ mode: 'ai', data: align(rec.raw, await applyModel(rec.raw, AI_MODEL)) })
  } catch (e) {
    skipped.push(`${MODE_TITLES.ai}: ${e instanceof Error ? e.message : String(e)}`)
  }
  // Konuşma bölümleri en temiz seçenekten (yapay zekâ > standart > ham) belirlenir.
  const ref = (list.find((c) => c.mode === 'ai') ?? list.find((c) => c.mode === 'webrtc') ?? list[0]).data
  const mask = speechMask(ref)
  const candidates = shuffle(list).map((c, i) => ({ label: String.fromCharCode(65 + i), mode: c.mode, data: normalize(c.data, mask) }))
  return { candidates, skipped }
}

type SinkCapable = { setSinkId(id: string): Promise<void> }

/** Tek seferde tek örnek çalar; yenisi başlayınca öncekini durdurur. Çıkış cihazına uyulmazsa çalmaz. */
export class SamplePlayer {
  private ctx: AudioContext | null = null
  private sink = ''
  private src: AudioBufferSourceNode | null = null
  /** Her play/stop/close artırır; bekleme sonrası eski istek iş yapmaz. */
  private gen = 0
  playing = ''

  constructor(private onChange: (label: string) => void) {}

  async play(c: Candidate, sinkId: string): Promise<void> {
    this.stop()
    const my = ++this.gen
    const want = sinkId === 'default' ? '' : sinkId
    if (!this.ctx || this.sink !== want) {
      void this.ctx?.close()
      this.ctx = new AudioContext({ sampleRate: RATE })
      this.sink = ''
      // Yönlendirme başarısızsa hata verir; varsayılan hoparlörden çalınmaz.
      if (want) await (this.ctx as unknown as SinkCapable).setSinkId(want)
      this.sink = want
    }
    if (my !== this.gen) return
    const ctx = this.ctx
    if (ctx.state !== 'running') await ctx.resume()
    if (my !== this.gen) return
    const buf = ctx.createBuffer(1, c.data.length, RATE)
    buf.copyToChannel(c.data as Float32Array<ArrayBuffer>, 0)
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    src.onended = () => {
      if (this.src === src) {
        this.src = null
        this.playing = ''
        this.onChange('')
      }
    }
    this.src = src
    this.playing = c.label
    this.onChange(c.label)
    src.start()
  }

  stop(): void {
    this.gen++
    if (this.src) {
      const s = this.src
      this.src = null
      s.onended = null
      try {
        s.stop()
      } catch {
        /* zaten durmuş */
      }
    }
    if (this.playing) {
      this.playing = ''
      this.onChange('')
    }
  }

  close(): void {
    this.stop()
    void this.ctx?.close()
    this.ctx = null
  }
}
