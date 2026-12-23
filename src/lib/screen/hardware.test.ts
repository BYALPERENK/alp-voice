// Donanım testinin ne zaman yinelendiği ve sonuçların birleşmesi (docs/EKRAN.md §5.3).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QUALITIES, type Quality } from './budget'
import { FrameWatch } from './capture'
import type { HwResult } from './hw-test'
import { createMedia } from './media'

const h = vi.hoisted(() => ({ measured: [] as unknown[], tests: 0, selfTests: 0, selfFails: false, version: '159.0.1.1' }))
vi.mock('./hw-test', async (real) => ({
  ...(await real<typeof import('./hw-test')>()),
  machineId: async () => ({ machine: 'Kart | 159', version: h.version }),
  runHwTest: async () => (h.tests++, h.measured.shift()),
}))
vi.mock('./self-test', () => ({
  selfTest: async () => {
    h.selfTests++
    if (h.selfFails) throw new Error('olmadı')
  },
}))
vi.mock('./line-test', () => ({
  ProbeReceiver: class {},
  LineTest: class {
    run = async () => ({ mbps: 28, why: 'top', slow: [], trace: '' })
  },
}))
vi.mock('./webapi', async (real) => ({ ...(await real<typeof import('./webapi')>()), canShare: () => true }))

const HOUR = 60 * 60_000
const SD: Quality = { height: 720, fps: 30 }
const HD: Quality = { height: 1080, fps: 60 }
let saved: HwResult | null
const share = async () => {
  const m = createMedia({ load: () => saved, save: (r) => (saved = r), onStream() {}, onAudio() {}, onFrames() {}, onTest() {}, log() {} })
  const r = await m.measure({ sid: 's', targets: [], send: () => true, signal: new AbortController().signal })
  return r.kind === 'ok' ? { software: r.software, usable: r.usable } : r.kind
}

describe('donanım testinin yinelenmesi', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000 * HOUR })
    vi.stubGlobal('screen', { width: 3840, height: 2160 })
    vi.stubGlobal('devicePixelRatio', 1)
    Object.assign(h, { measured: [], tests: 0, selfTests: 0, selfFails: false, version: '159.0.1.1' })
    saved = null
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('oyun açıkken eksik çıkan ölçüm bir saat sonraki paylaşımda düzelir; açık ayar kapanmaz', async () => {
    h.measured = [{ software: false, usable: [SD] }, { software: false, usable: [HD] }]
    expect(await share()).toEqual({ software: false, usable: [SD] })
    vi.advanceTimersByTime(HOUR - 1)
    expect(await share()).toEqual({ software: false, usable: [SD] })
    expect(h.tests).toBe(1)
    vi.advanceTimersByTime(1)
    expect(await share()).toEqual({ software: false, usable: [SD, HD] })
    expect(h).toMatchObject({ tests: 2, selfTests: 1 })
  })
  it('her şey açıksa bir kez, eksikse en çok dört kez ölçülür', async () => {
    h.measured = [{ software: false, usable: QUALITIES }]
    for (let i = 0; i < 3; i++) {
      await share()
      vi.advanceTimersByTime(HOUR)
    }
    expect(h.tests).toBe(1)
    saved = null
    h.measured = Array.from({ length: 9 }, () => ({ software: false, usable: [SD] }))
    for (let i = 0; i < 8; i++) {
      await share()
      vi.advanceTimersByTime(HOUR)
    }
    expect(h.tests).toBe(1 + 4)
  })
  it('ekran kartı sonradan çalışırsa ona geçilir ve sınanır; sonradan çalışmazsa bırakılmaz', async () => {
    h.measured = [{ software: true, usable: [SD] }, { software: false, usable: [HD] }, { software: true, usable: [SD] }]
    expect(await share()).toMatchObject({ software: true })
    vi.advanceTimersByTime(HOUR)
    expect(await share()).toEqual({ software: false, usable: [HD] })
    expect(h.selfTests).toBe(2)
    vi.advanceTimersByTime(HOUR)
    expect(await share()).toEqual({ software: false, usable: [HD] })
    expect(h).toMatchObject({ tests: 3, selfTests: 2 })
  })
  it('sonradan çalışan ekran kartı sınavı geçemezse sınanmış eski sonuç kalır', async () => {
    h.measured = [{ software: true, usable: [SD] }, { software: false, usable: [HD] }]
    await share()
    h.selfFails = true
    vi.advanceTimersByTime(HOUR)
    expect(await share()).toEqual({ software: true, usable: [SD] })
    expect(saved).toMatchObject({ software: true, runs: 2 })
  })
  it('WebView2 yenilenince yalnızca sınama yinelenir; geçmezse paylaşım kapanır', async () => {
    h.measured = [{ software: false, usable: QUALITIES }]
    await share()
    h.version = '159.0.2.2'
    expect(await share()).toMatchObject({ software: false })
    expect(h).toMatchObject({ tests: 1, selfTests: 2 })
    // Yeni sürümle birlikte yeniden ölçüm: kartla alınmış eski sonuç kalır ama yeni sürüme yazılır.
    saved = { ...saved!, usable: [SD] }
    h.version = '159.0.2.9'
    h.measured = [{ software: true, usable: [SD] }]
    vi.advanceTimersByTime(HOUR)
    expect(await share()).toEqual({ software: false, usable: [SD] })
    expect(saved).toMatchObject({ tested: '159.0.2.9', runs: 2 })
    h.version = '159.0.3.3'
    h.selfFails = true
    expect(await share()).toBe('unsupported')
  })
})

it('hızlı yakalama ancak arka arkaya iki boş denemeden sonra bozuk sayılır', () => {
  const w = new FrameWatch()
  expect([false, true, false, false].map((came) => w.broken(came))).toEqual([false, false, false, true])
})
