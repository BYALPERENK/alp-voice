import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const lines: string[] = []
vi.mock('../log.svelte', () => ({ log: (t: string) => void lines.push(t) }))

const load = async (isConfigSupported?: () => Promise<unknown>) => {
  vi.resetModules()
  vi.stubGlobal('VideoEncoder', isConfigSupported && Object.assign(function () {}, { isConfigSupported }))
  return import('./warmup')
}
const settled = async (p: Promise<void>) => {
  let done = false
  void p.then(() => (done = true))
  await vi.advanceTimersByTimeAsync(0)
  return done
}

beforeEach(() => {
  lines.length = 0
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('bir kez sorar; bekleyenler cevapla birlikte ilerler', async () => {
  let answer!: (v: unknown) => void
  const ask = vi.fn(() => new Promise((r) => (answer = r)))
  const { warmUpCodecs } = await load(ask)
  const a = warmUpCodecs()
  const b = warmUpCodecs()
  expect(await settled(b)).toBe(false)
  answer({ supported: true })
  await Promise.all([a, b, warmUpCodecs()])
  expect(ask).toHaveBeenCalledTimes(1)
  expect(lines).toEqual([])
})

it('hiç cevap gelmezse süre dolunca sohbeti bekletmez', async () => {
  const { warmUpCodecs, WARMUP_MAX_MS } = await load(() => new Promise(() => undefined))
  const p = warmUpCodecs()
  await vi.advanceTimersByTimeAsync(WARMUP_MAX_MS - 1)
  expect(await settled(p)).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await settled(p)).toBe(true)
  expect(lines).toHaveLength(1)
})

it('soru hata verirse ya da arayüz yoksa engel olmaz', async () => {
  await (await load(() => Promise.reject(new Error('yok')))).warmUpCodecs()
  expect(lines).toHaveLength(1)
  await (await load(() => { throw new Error('hemen') })).warmUpCodecs()
  expect(lines).toHaveLength(2)
  await (await load()).warmUpCodecs()
  expect(lines).toHaveLength(2)
})
