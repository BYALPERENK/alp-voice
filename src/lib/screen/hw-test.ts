// Donanım testi: bilgisayar başına bir kez, eksik çıkarsa birkaç kez (docs/EKRAN.md §5.3). Hangi ayarların seçilebileceğini ve
// ekran kartının mı işlemcinin mi kodlayacağını belirler. Sonuç ayar dosyasında saklanır.

import { QUALITIES, encoderChoices, realMbps, sameQuality, type EncoderChoice, type Quality } from './budget'
import type { HwJob } from './hw.worker'
import { HEIGHTS, RATES, type Fps, type Height } from './messages'
import { within } from './webapi'

export interface HwResult {
  /** Ekran kartı adı ve WebView2 ana sürümü: biri değişirse test yinelenir */
  machine: string
  /** Öz sınamanın geçtiği tam WebView2 sürümü */
  tested: string
  software: boolean
  usable: Quality[]
  /** Kaç kez ölçüldü ve en son ne zaman (Date.now) */
  runs: number
  at: number
}

const MAX_RUNS = 4
const RETRY_MS = 60 * 60_000

/** Oyun açıkken yapılan ölçüm düşük çıkar. Kapalı kalan ayar varsa sonraki paylaşımlarda, en az bir saat
 *  arayla birkaç kez daha ölçülür. */
export const retryDue = (r: HwResult, now: number): boolean =>
  r.runs < MAX_RUNS && Math.abs(now - r.at) >= RETRY_MS && r.usable.length < QUALITIES.length

/** Yük ölçümü yalnızca düşürebilir: aynı kodlayıcıda bir kez yeten ayar açık kalır, bir kez çalışan ekran
 *  kartı işlemciye yeğlenir. */
export function mergeHw(a: Measured, b: Measured): Measured {
  if (a.software !== b.software) return { software: false, usable: (a.software ? b : a).usable }
  return { software: a.software, usable: QUALITIES.filter((q) => [...a.usable, ...b.usable].some((u) => sameQuality(u, q))) }
}

/** Bir ayar, ölçülen hızın yarısına sığıyorsa seçilebilir: öbür yarı oyuna ve diğer işlere kalır. */
const SHARE = 0.5
const JOB_MS = 6_000

type Measured = Pick<HwResult, 'software' | 'usable'>
export type Measure = (j: HwJob) => Promise<number>

/** `measure` saniyede kodlanan kareyi verir (çalışmıyorsa 0). Her çözünürlük ayrı ölçülür. */
export async function testEncoders(measure: Measure): Promise<Measured> {
  const run = async (hardware: boolean): Promise<Quality[]> => {
    const usable: Quality[] = []
    for (const height of HEIGHTS) {
      const of = QUALITIES.filter((q) => q.height === height && encoderChoices(q).some((c) => c.hardware === hardware))
      const top = of.at(-1)
      if (!top) continue
      let fps = 0
      for (const choice of encoderChoices(top).filter((c) => c.hardware === hardware)) {
        fps = await measure(job(top, choice))
        if (fps > 0) break
      }
      usable.push(...of.filter((q) => q.fps <= fps * SHARE))
    }
    return usable
  }
  const usable = await run(true)
  return usable.length > 0 ? { software: false, usable } : { software: true, usable: await run(false) }
}

const job = (q: Quality, choice: EncoderChoice): HwJob => ({ width: (q.height * 16) / 9, height: q.height, bitrate: realMbps(q) * 1e6, choice })

/** Gerçek ölçüm, ayrı bir işçide. */
export async function runHwTest(signal: AbortSignal): Promise<Measured> {
  let w: Worker | null = null
  const stop = () => {
    w?.terminate()
    w = null
  }
  try {
    return await testEncoders(async (j) => {
      const p = new Promise<number>((ok, no) => {
        w ??= new Worker(new URL('./hw.worker.ts', import.meta.url), { type: 'module' })
        w.onmessage = (e: MessageEvent<number>) => ok(e.data)
        w.onerror = () => no(new Error('donanım testi açılamadı'))
        w.postMessage(j)
      })
      try {
        return await within(p, JOB_MS, 'donanım testi', signal)
      } catch (e) {
        if (signal.aborted) throw e
        stop() // takılan ayar çalışmıyor sayılır; ötekiler yeni bir işçide ölçülür
        return 0
      }
    })
  } finally {
    stop()
  }
}

/** Ayar dosyasından; bozuksa `null` (test yinelenir). */
export function parseHwResult(x: unknown): HwResult | null {
  if (typeof x !== 'object' || x === null) return null
  const { machine, tested, software, usable, runs = 1, at = 0 } = x as Record<string, unknown>
  if (typeof machine !== 'string' || machine.length > 300 || typeof tested !== 'string' || tested.length > 50) return null
  if (typeof software !== 'boolean' || !Array.isArray(usable) || usable.length > QUALITIES.length) return null
  if (!Number.isSafeInteger(runs) || !Number.isFinite(at)) return null
  const list = usable.map((u: { height?: unknown; fps?: unknown } | null) => ({ height: u?.height as Height, fps: u?.fps as Fps }))
  if (!list.every((q) => HEIGHTS.includes(q.height) && RATES.includes(q.fps))) return null
  return { machine, tested, software, usable: QUALITIES.filter((q) => list.some((u) => sameQuality(u, q))), runs: runs as number, at: at as number }
}

/** Ekran kartı adı ve WebView2 sürümü. */
export async function machineId(): Promise<{ machine: string; version: string }> {
  let gpu = '?'
  try {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl')
    const info = gl?.getExtension('WEBGL_debug_renderer_info')
    if (gl && info) gpu = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    /* ad yoksa yalnızca sürüme bakılır */
  }
  const ua = (navigator as { userAgentData?: { getHighEntropyValues(h: string[]): Promise<{ fullVersionList?: { brand: string; version: string }[] }> } }).userAgentData
  const list = (await ua?.getHighEntropyValues(['fullVersionList']).catch(() => null))?.fullVersionList ?? []
  const version = list.find((b) => b.brand === 'Chromium')?.version ?? /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? '?'
  return { machine: `${gpu.slice(0, 200)} | ${version.split('.')[0]}`, version }
}
