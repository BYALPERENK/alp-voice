import { describe, expect, it } from 'vitest'
import { GTCRN_FRAME, Gtcrn } from './gtcrn'

// Uygulama tür denetimine Node türlerini sokmamak için fs çalışma anında alınır (testler Node'da koşar).
type Fs = { readFileSync(path: string): Uint8Array<ArrayBuffer> }
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): Fs } }).process.getBuiltinModule('node:fs')
const wasm = new WebAssembly.Module(fs.readFileSync('node_modules/@sapphi-red/web-noise-suppressor/dist/gtcrn.wasm'))

const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length)

describe('Gtcrn', () => {
  it('küçültülmüş adlarla doğrudan kurulur (paket sürümü değişirse bu test bozulur)', () => {
    const g = new Gtcrn(wasm)
    const f = new Float32Array(GTCRN_FRAME)
    for (let i = 0; i < 10; i++) expect(g.process(f)).toBe(-1)
    expect(rms(f)).toBeLessThan(1e-3)
    g.destroy()
  })

  it('sürekli beyaz gürültüyü bastırır', () => {
    const g = new Gtcrn(wasm)
    let seed = 7
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1
    const f = new Float32Array(GTCRN_FRAME)
    let inE = 0
    let outE = 0
    for (let i = 0; i < 200; i++) {
      for (let k = 0; k < GTCRN_FRAME; k++) f[k] = rnd() * 0.05
      const e = rms(f)
      g.process(f)
      if (i >= 60) {
        inE += e
        outE += rms(f)
      }
    }
    expect(20 * Math.log10(outE / inE)).toBeLessThan(-10)
    g.destroy()
  })
})
