// GTCRN modülü (Xiaobin-Rong/gtcrn, MIT; sapphi-red/gtcrn-wasm derlemesi, MIT; pffft, BSD benzeri).
// Paket sürümü sabitlenmiştir (0.4.2): derleme küçültülmüş adlar kullanıyor (ör. "j" =
// gtcrn_process_48k). Sürüm değişirse adlar değişebilir; kurulum adları denetler, birim testi yakalar.

import { resizeHeap, type Denoiser } from './denoiser'

/** GTCRN 48 kHz çerçevesi: 16 ms */
export const GTCRN_FRAME = 768

interface GtcrnExports {
  /** bellek */
  c: WebAssembly.Memory
  /** __wasm_call_ctors */
  d: () => void
  /** gtcrn_create() */
  e: () => number
  /** free */
  f: (ptr: number) => void
  /** gtcrn_destroy(state) */
  g: (state: number) => void
  /** gtcrn_process_48k(state, in, out) */
  j: (state: number, input: number, out: number) => void
  /** malloc */
  k: (size: number) => number
}

export class Gtcrn implements Denoiser {
  readonly frameSize = GTCRN_FRAME
  private x: GtcrnExports
  private state: number
  private inPtr: number
  private outPtr: number
  private inView = new Float32Array(0)
  private outView = new Float32Array(0)

  constructor(module: WebAssembly.Module) {
    let memory: WebAssembly.Memory | null = null
    const a = {
      a: () => {
        throw new Error('gtcrn: assert')
      },
      b: resizeHeap(() => memory!),
    }
    const inst = new WebAssembly.Instance(module, { a })
    const x = inst.exports as unknown as GtcrnExports
    if (!(x.c instanceof WebAssembly.Memory) || ['d', 'e', 'f', 'g', 'j', 'k'].some((n) => typeof x[n as keyof GtcrnExports] !== 'function')) {
      throw new Error('gtcrn: beklenmeyen derleme')
    }
    this.x = x
    memory = x.c
    x.d()
    this.state = x.e()
    this.inPtr = x.k(GTCRN_FRAME * 4)
    this.outPtr = x.k(GTCRN_FRAME * 4)
    if (!this.state || !this.inPtr || !this.outPtr) {
      this.destroy()
      throw new Error('gtcrn: başlatılamadı')
    }
  }

  /** Bellek büyüdüyse eski görünümler geçersizdir; yalnızca o zaman yenilenir. */
  private views() {
    if (this.inView.buffer !== this.x.c.buffer || this.inView.length === 0) {
      this.inView = new Float32Array(this.x.c.buffer, this.inPtr, GTCRN_FRAME)
      this.outView = new Float32Array(this.x.c.buffer, this.outPtr, GTCRN_FRAME)
    }
  }

  process(frame: Float32Array): number {
    this.views()
    this.inView.set(frame)
    this.x.j(this.state, this.inPtr, this.outPtr)
    this.views()
    frame.set(this.outView)
    return -1
  }

  destroy(): void {
    if (this.inPtr) this.x.f(this.inPtr)
    if (this.outPtr) this.x.f(this.outPtr)
    if (this.state) this.x.g(this.state)
    this.inPtr = this.outPtr = this.state = 0
  }
}
