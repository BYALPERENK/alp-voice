import { describe, expect, it } from 'vitest'
import { lagOf, normalize, shuffle, speechMask } from './listen-test'

describe('dinleme testi', () => {
  it('karıştırma her sırayı üretir ve öğe kaybetmez', () => {
    const seen = new Map<string, number>()
    for (let i = 0; i < 4800; i++) {
      const s = shuffle(['a', 'b', 'c', 'd'])
      expect([...s].sort()).toEqual(['a', 'b', 'c', 'd'])
      seen.set(s.join(''), (seen.get(s.join('')) ?? 0) + 1)
    }
    expect(seen.size).toBe(24)
    // Her sıra beklenen 200'e yakın (çok kaba sınır: tek tek 100–300)
    for (const n of seen.values()) expect(n).toBeGreaterThan(100)
  })

  it('ses seviyesi eşitleme: konuşma kısmı -20 dBFS, tepe 0,95 üstüne çıkmaz', () => {
    // maske verilmezse tüm kayıt konuşma sayılır
    const a = new Float32Array(48000)
    for (let i = 0; i < 48000; i++) a[i] = Math.sin(i / 7) * 0.03 // kısık konuşma
    const out = normalize(a)
    let peak = 0
    for (const v of out) peak = Math.max(peak, Math.abs(v))
    expect(peak).toBeLessThanOrEqual(0.95)
    let s = 0
    for (let i = 0; i < 14400; i++) s += out[i] * out[i]
    expect(Math.sqrt(s / 14400)).toBeCloseTo(0.1, 2)
    // çok kısık kayıt en fazla 8 kat yükseltilir (gürültü abartılmasın)
    const quiet = normalize(a.map((v) => v / 10))
    expect(Math.max(...quiet)).toBeCloseTo(0.03 * 0.8, 2)
    // tamamen sessiz kayıt olduğu gibi kalır
    expect(normalize(new Float32Array(960)).every((v) => v === 0)).toBe(true)
  })

  it('gecikme bulunur (hizalama)', () => {
    const a = new Float32Array(48000).map((_, i) => Math.sin(i / 3) * Math.sin(i / 2000))
    const b = new Float32Array(48000 + 9600)
    b.set(a, 1440) // 30 ms geride
    expect(Math.abs(lagOf(a, b, 9600) - 1440)).toBeLessThanOrEqual(8)
  })

  it('konuşma maskesi: gürültüde değil konuşmada eşitlenir', () => {
    const ref = new Float32Array(48000)
    for (let i = 24000; i < 48000; i++) ref[i] = Math.sin(i / 5) * 0.2 // ikinci yarı konuşma
    const mask = speechMask(ref)
    expect(mask.slice(0, 50).some(Boolean)).toBe(false)
    expect(mask.slice(50).every(Boolean)).toBe(true)
    // gürültülü kopya: ilk yarı yüksek gürültü, ikinci yarı konuşma + gürültü
    const noisy = ref.map((v, i) => v + (i < 24000 ? 0.15 : 0.15) * Math.sin(i * 1.3))
    const out = normalize(noisy, mask)
    let s = 0
    for (let i = 24000; i < 48000; i++) s += out[i] * out[i]
    expect(Math.sqrt(s / 24000)).toBeCloseTo(0.1, 2)
  })
})
