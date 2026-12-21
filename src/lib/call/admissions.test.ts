import { describe, expect, it } from 'vitest'
import { Admissions, type Base } from './admissions'

const base = (people: number, extra: Partial<Base> = {}): Base => ({ instance: 1, people, held: 0, mode: 'open', ...extra })

describe('Admissions', () => {
  it('a failed admission is dropped from snapshots that were waiting to be sent', () => {
    // 6 kişi; A ve B bekleyen kabul. A'nın kabulü başarısız olur; B'nin görüntüsü gönderilirken
    // A artık sayılmaz (Rust'ta C'ye açılan yer korunur).
    const a = new Admissions()
    const ka = a.start(1)
    const sa = a.snap(10, base(6))
    a.start(2)
    const sb = a.snap(11, base(6))
    a.finish(ka, false)
    expect(a.resolve(sa).people).toBe(6)
    expect(a.resolve(sb).people).toBe(7)
  })

  it('a successful admission is counted once', () => {
    const a = new Admissions()
    const k = a.start(1)
    const before = a.snap(10, base(6)) // kişi bekleyen olarak
    a.finish(k, true)
    const after = a.snap(11, base(7)) // kişi listede
    expect(a.resolve(before).people).toBe(7)
    expect(a.resolve(after).people).toBe(7)
  })

  it('clearing the room does not resurrect failed admissions in queued snapshots', () => {
    const a = new Admissions()
    const k1 = a.start(1)
    a.start(2)
    const s = a.snap(10, base(6))
    a.finish(k1, false)
    expect(a.resolve(s).people).toBe(7)
    a.clear()
    // Oda bitti: B de artık bekleyen değil; kuyruktaki eski görüntü kimseyi fazladan saymaz.
    expect(a.resolve(s).people).toBe(6)
  })

  it('a key reused after failure is a new admission', () => {
    const a = new Admissions()
    const k = a.start(1)
    const old = a.snap(10, base(6))
    a.finish(k, false)
    a.start(1)
    const now = a.snap(11, base(6))
    expect(a.resolve(old).people).toBe(6)
    expect(a.resolve(now).people).toBe(7)
  })

  it('results of an old room do not touch the new one', () => {
    const a = new Admissions()
    const k = a.start(1)
    a.clear()
    const s = a.snap(10, base(1, { instance: 2 }))
    a.finish(k, false)
    a.finish(k, true)
    expect(a.live(k)).toBe(false)
    expect(a.count).toBe(0)
    expect(a.resolve(s).people).toBe(1)
  })

  it('a late result does not finish a reused key in a new room', () => {
    const a = new Admissions()
    const old = a.start(1)
    a.clear()
    const fresh = a.start(1)
    const s = a.snap(10, base(1, { instance: 2 }))
    a.finish(old, false) // eski odanın gecikmiş sonucu
    expect(a.live(fresh)).toBe(true)
    expect(a.count).toBe(1)
    expect(a.resolve(s).people).toBe(2)
  })

  it('not hosting means no people and no pending', () => {
    const a = new Admissions()
    a.start(1)
    const s = a.snap(10, { instance: null, people: 0, held: 0, mode: 'open' })
    expect(s.pending).toEqual([])
    expect(a.resolve(s)).toEqual({ rev: 10, instance: null, people: 0, held: 0, mode: 'open' })
  })

  it('snapshot keeps its own mode and counts', () => {
    const a = new Admissions()
    const closed = a.snap(10, base(3, { mode: 'closed', held: 2 }))
    const open = a.snap(11, base(3, { mode: 'open', held: 2 }))
    expect([a.resolve(closed).mode, a.resolve(open).mode]).toEqual(['closed', 'open'])
    expect(a.resolve(closed).held).toBe(2)
  })
})
