import { describe, expect, it } from 'vitest'
import { Gate, HANG_MS, PRE_MS } from './gate'

const RATE = 48_000
const BLOCK = 128

/** Sinyali 128'lik bloklarla kapıdan geçirir. */
function run(g: Gate, sig: Float32Array): { out: Float32Array; open: boolean[] } {
  const out = new Float32Array(sig.length)
  const open: boolean[] = []
  for (let i = 0; i + BLOCK <= sig.length; i += BLOCK) {
    g.process(sig.subarray(i, i + BLOCK), out.subarray(i, i + BLOCK))
    open.push(g.open)
  }
  return { out, open }
}

const tone = (n: number, amp: number) => new Float32Array(n).map((_, i) => Math.sin(i / 4) * amp)
const db = (amp: number) => 20 * Math.log10(amp / Math.SQRT2)

describe('ses algılama kapısı', () => {
  it('eşiğin altındaki ses hiç geçmez', () => {
    const g = new Gate({ thresholdDb: -40 }, RATE)
    const { out } = run(g, tone(RATE, 0.005)) // ~-49 dBFS
    expect(out.every((v) => v === 0)).toBe(true)
    expect(g.open).toBe(false)
  })

  it('konuşma başlayınca açılır; ön tampon sayesinde ilk ses kesilmez', () => {
    const g = new Gate({ thresholdDb: -40 }, RATE)
    const sig = new Float32Array(RATE)
    const start = 24_000
    sig.set(tone(RATE - start, 0.1), start) // ~-23 dBFS
    const { out } = run(g, sig)
    const pre = Math.round((PRE_MS / 1000) * RATE)
    // Çıkış PRE_MS gecikir; sesin ilk 2 ms'si (açılış yumuşatması sonrasında) duyulur.
    let firstLoud = -1
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i]) > 0.01) {
        firstLoud = i
        break
      }
    }
    expect(firstLoud).toBeGreaterThanOrEqual(start + pre)
    expect(firstLoud - (start + pre)).toBeLessThan(RATE * 0.002)
  })

  it('konuşma bitince bekleme süresi kadar açık kalır, sonra kapanır', () => {
    const g = new Gate({ thresholdDb: -40 }, RATE)
    const sig = new Float32Array(RATE * 2)
    sig.set(tone(RATE / 2, 0.1), 0)
    const { open } = run(g, sig)
    const blockMs = (BLOCK / RATE) * 1000
    const endBlock = Math.floor(RATE / 2 / BLOCK)
    const closedAt = open.findIndex((o, i) => i > endBlock && !o)
    const ms = (closedAt - endBlock) * blockMs
    expect(ms).toBeGreaterThan(HANG_MS)
    expect(ms).toBeLessThan(HANG_MS + 150)
  })

  it('kısa duraklamada kapanmaz; eşik değişikliği hemen geçerli', () => {
    const g = new Gate({ thresholdDb: -40 }, RATE)
    const sig = new Float32Array(RATE)
    sig.set(tone(12_000, 0.1), 0)
    sig.set(tone(12_000, 0.1), 12_000 + 4_800) // 100 ms ara
    const { open } = run(g, sig)
    const from = Math.floor(2_000 / BLOCK)
    const to = Math.floor(28_000 / BLOCK)
    expect(open.slice(from, to).every(Boolean)).toBe(true)
    // Eşik sesin çok üstüne çekilince (kapanma eşiğinin de altında kalır) bekleme sonrası kapanır.
    g.set({ thresholdDb: db(0.1) + 10 })
    run(g, tone(RATE, 0.1))
    expect(g.open).toBe(false)
  })

  it('sıfırlama: gecikme halkasındaki ses atılır, kapı kapanır', () => {
    const g = new Gate({ thresholdDb: -40 }, RATE)
    run(g, tone(RATE / 10, 0.1))
    expect(g.open).toBe(true)
    g.reset()
    expect(g.open).toBe(false)
    // Sıfırlamadan hemen sonra sessizlik: önceki ses çıkmaz.
    const { out } = run(g, new Float32Array(RATE / 10))
    expect(out.every((v) => v === 0)).toBe(true)
  })
})
