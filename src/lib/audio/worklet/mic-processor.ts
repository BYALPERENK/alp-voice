// Mikrofon işleme katmanı: ses iş parçacığında (AudioWorklet) çalışır (docs/MIMARI.md §7.4).
// Mikrofon sesini modülün çerçevesine (GTCRN: 768 örnek, 16 ms) toplar, gürültü bastırma
// modülünden geçirir ve bir çerçeve gecikmeyle çıkışa verir. Modül yoksa ses olduğu gibi geçer.
// Aynı dosyada dinleme testi için kaydedici ("alp-rec") da vardır.
//
// Ses iş parçacığı kuralları: process() içinde bellek ayrılmaz, beklenmez, günlük yazılmaz.
// Bu dosya ayrı paketlenir (Vite ?worker&url); yalnızca DOM'a bağımlı olmayan modülleri içe aktarır.
// Ana koddan bu dosyaya yalnızca türler için başvurulur (import type).
//
// Süre ölçümü: WebView2'nin ses iş parçacığında performance.now() yok; Date.now() ms
// çözünürlüğündedir. Burada yalnızca kaba sinyaller (en kötü blok, bütçe aşımı) toplanır;
// hassas işlem maliyeti ayrı ölçüm testinde (e2e/audio.spec.ts) ölçülür.

import type { Denoiser } from './denoiser'
import { Gate, type GateOptions } from './gate'
import { Gtcrn } from './gtcrn'

declare const sampleRate: number
declare function registerProcessor(name: string, ctor: unknown): void
declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor(options?: unknown)
}

/** Modeller; yeni model eklenirse buraya ve kurucuya eklenir. */
export type DenoiserKind = 'gtcrn'

export interface ProcessorOptions {
  /** Gürültü bastırma modülü; null = olduğu gibi geçir */
  kind: DenoiserKind | null
  module: WebAssembly.Module | null
  /** Ses algılama kapısı; null = yok (açık mikrofon / bas-konuş) */
  gate: GateOptions | null
}

/** Ana iş parçacığından gelen mesajlar */
export type ProcessorCommand = 'close' | 'flush' | { type: 'gate'; thresholdDb: number }

/** Seviye raporu aralığı (blok): 16 × 128 örnek ≈ 43 ms */
const LEVEL_EVERY = 16

/** Ana iş parçacığına giden mesajlar */
export type ProcessorMessage =
  | { type: 'ready'; module: string; gate: boolean; sampleRate: number; timer: 'performance' | 'date' }
  /** Ses algılama: gürültü bastırma sonrası son ~43 ms'nin en yüksek seviyesi (dBFS) ve kapı durumu */
  | { type: 'level'; db: number; open: boolean }
  | { type: 'error'; message: string }
  | {
      type: 'stats'
      /** Bu dönemdeki işlenen blok sayısı */
      blocks: number
      /** Bloğun ses için ayrılan süresi (ms); bunu aşan blok ses kesintisi riskidir */
      budgetMs: number
      /** En uzun blok (ms; zamanlayıcı ms çözünürlüğündeyse kaba) */
      maxMs: number
      /** Bütçeyi aşan blok sayısı */
      over: number
      underruns: number
      vad: number
    }

const now: () => number =
  typeof globalThis.performance?.now === 'function' ? () => globalThis.performance.now() : () => Date.now()

class MicProcessor extends AudioWorkletProcessor {
  private dn: Denoiser | null = null
  private gate: Gate | null = null
  private levelBlocks = 0
  private closed = false
  private frameSize = 0
  private frame = new Float32Array(0)
  private frameLen = 0
  /** Çıkış halka tamponu: işlenmiş örnekler sırayla çıkışa verilir. */
  private ring = new Float32Array(0)
  private head = 0
  private size = 0
  // istatistik
  private blocks = 0
  private maxMs = 0
  private over = 0
  private underruns = 0
  private vadSum = 0
  private vadN = 0
  private lastReport = 0
  /** Tamponlar boşaltıldı, yeni giriş bekleniyor (aynı sıfırlamayı her blokta tekrarlamamak için) */
  private idle = false

  constructor(options: { processorOptions?: ProcessorOptions }) {
    super(options)
    const o = options.processorOptions
    try {
      if (o?.module && o.kind === 'gtcrn') this.dn = new Gtcrn(o.module)
      if (o?.gate) this.gate = new Gate(o.gate, sampleRate)
      if (this.dn) {
        this.frameSize = this.dn.frameSize
        this.frame = new Float32Array(this.frameSize)
        this.ring = new Float32Array(this.frameSize * 4)
        // Çıkış bir çerçevelik sessizlikle başlar: 128'lik bloklarla çerçeve uzunluğu arasındaki
        // faz farkında çıkış hiç boş kalmaz.
        this.size = this.frameSize
      }
      this.post({
        type: 'ready',
        module: this.dn ? (o!.kind as string) : 'none',
        gate: !!this.gate,
        sampleRate,
        timer: typeof globalThis.performance?.now === 'function' ? 'performance' : 'date',
      })
    } catch (e) {
      this.dn = null
      this.gate = null
      this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    }
    this.port.onmessage = (ev: MessageEvent<ProcessorCommand>) => {
      const m = ev.data
      if (m === 'close') {
        this.closed = true
        this.dn?.destroy()
        this.dn = null
      } else if (m === 'flush') {
        // Mikrofon kapandı: tamponlardaki ses atılır (kısa kapat-aç'ta önceki ses geç gitmesin).
        if (this.dn) {
          this.idle = false
          this.reset()
        }
        this.gate?.reset()
      } else if (m?.type === 'gate' && Number.isFinite(m.thresholdDb)) {
        this.gate?.set({ thresholdDb: m.thresholdDb })
      }
    }
  }

  private post(m: ProcessorMessage) {
    this.port.postMessage(m)
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.closed) return false
    const out = outputs[0]?.[0]
    if (!out) return true
    const inp = inputs[0]?.[0]
    if (!inp) {
      // Giriş yok (parça bitti/bağlantı koptu): eski sesi tutma, geri gelince baştan başla.
      out.fill(0)
      if (this.dn) this.reset()
      return true
    }
    const t0 = now()
    const n = inp.length
    const dn = this.dn
    if (dn) this.denoise(dn, inp, out)
    else out.set(inp)
    const gate = this.gate
    if (gate) {
      // Kapı gürültü bastırmadan sonra: klavye/fan silindiği için mikrofonu açmaz.
      gate.process(out, out)
      if (++this.levelBlocks >= LEVEL_EVERY) {
        this.levelBlocks = 0
        this.post({ type: 'level', db: gate.takePeak(), open: gate.open })
      }
    }
    const ms = now() - t0
    this.blocks++
    if (ms > this.maxMs) this.maxMs = ms
    const budget = (n / sampleRate) * 1000
    if (ms > budget) this.over++
    if (t0 - this.lastReport >= 1000) {
      this.lastReport = t0
      this.report(budget)
    }
    return true
  }

  /** Girişi modelin çerçevelerine toplar, işler; bir çerçeve gecikmeyle `out`'a verir. */
  private denoise(dn: Denoiser, inp: Float32Array, out: Float32Array) {
    this.idle = false
    const n = inp.length
    const cap = this.ring.length
    for (let i = 0; i < n; i++) {
      this.frame[this.frameLen++] = inp[i]
      if (this.frameLen === this.frameSize) {
        this.frameLen = 0
        const vad = dn.process(this.frame)
        if (vad >= 0) {
          this.vadSum += vad
          this.vadN++
        }
        // Tampon taşmaz: dolu kısım en fazla iki çerçeve + blok; yine de koru.
        for (let j = 0; j < this.frameSize && this.size < cap; j++) {
          this.ring[(this.head + this.size) % cap] = this.frame[j]
          this.size++
        }
      }
    }
    let short = false
    for (let i = 0; i < out.length; i++) {
      if (this.size > 0) {
        out[i] = this.ring[this.head]
        this.head = (this.head + 1) % cap
        this.size--
      } else {
        out[i] = 0
        short = true
      }
    }
    if (short) this.underruns++
  }

  /** Tamponları boşaltır; çıkış yine bir çerçevelik sessizlikle başlar. */
  private reset() {
    if (this.idle) return
    this.idle = true
    this.frameLen = 0
    this.ring.fill(0)
    this.head = 0
    this.size = this.frameSize
  }

  private report(budgetMs: number) {
    this.post({
      type: 'stats',
      blocks: this.blocks,
      budgetMs,
      maxMs: this.maxMs,
      over: this.over,
      underruns: this.underruns,
      vad: this.vadN ? this.vadSum / this.vadN : -1,
    })
    this.blocks = 0
    this.maxMs = 0
    this.over = 0
    this.underruns = 0
    this.vadSum = 0
    this.vadN = 0
  }
}

registerProcessor('alp-mic', MicProcessor)

export interface RecorderOptions {
  /** Kaydedilecek örnek sayısı (kanal başına) */
  length: number
  channels: number
}

/** Dinleme testi kaydedicisi: girişteki kanalları önceden ayrılmış tampona yazar, dolunca bir kez gönderir. */
class RecProcessor extends AudioWorkletProcessor {
  private bufs: Float32Array[]
  private pos = 0
  private done = false

  constructor(options: { processorOptions: RecorderOptions }) {
    super(options)
    const o = options.processorOptions
    this.bufs = Array.from({ length: o.channels }, () => new Float32Array(o.length))
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.done) return false
    const inp = inputs[0]
    const n = inp?.[0]?.length ?? 128
    const len = this.bufs[0].length
    const k = Math.min(n, len - this.pos)
    for (let c = 0; c < this.bufs.length; c++) {
      const src = inp?.[c]
      if (src) this.bufs[c].set(src.subarray(0, k), this.pos)
    }
    this.pos += k
    if (this.pos >= len) {
      this.done = true
      this.port.postMessage(this.bufs, this.bufs.map((b) => b.buffer))
      return false
    }
    if ((this.pos / n) % 25 === 0) this.port.postMessage(this.pos / len)
    return true
  }
}

registerProcessor('alp-rec', RecProcessor)
