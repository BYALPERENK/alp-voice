// Öz sınama (docs/EKRAN.md §4.4): bir WebView2 güncellemesi tek kodlama yöntemini bozduysa bunu
// arkadaşlar değil uygulama fark etsin. Bilinen bir görüntü, gerçek kodla kodlanır, bu bilgisayarın
// içinde kurulan bir bağlantıdan geçer ve çözülür; boyutuna ve rengine bakılır.

import { Cast } from './broadcast'
import type { Quality } from './budget'
import type { Outgoing } from './ports'
import { InPeer } from './screen-peer'
import { newGenerator, trackFrames, within } from './webapi'

const W = 1280
const H = 720
const LIMIT_MS = 12_000
/** Rengin değişmesi ara karelerin de geçtiğini gösterir. */
const COLORS = ['#c02020', '#2040c0'] as const

export async function selfTest(quality: Quality, software: boolean, signal: AbortSignal): Promise<void> {
  const generator = newGenerator()
  const writer = generator.writable.getWriter()
  const canvas = new OffscreenCanvas(W, H)
  const g = canvas.getContext('2d')!
  let color = 0
  const draw = setInterval(() => {
    g.fillStyle = COLORS[color]
    g.fillRect(0, 0, W, H)
    const f = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) })
    writer.write(f).catch(() => f.close())
  }, 40)
  let finished = false
  let cast: Cast | null = null
  let viewer: InPeer | null = null
  let out: Outgoing | null = null
  try {
    const test = async () => {
      cast = await Cast.start({
        source: { video: generator, audio: null, stop: () => generator.stop() }, quality, software, lineMbps: 20, servers: [], onEnded: () => undefined,
      })
      if (finished) return cast.stop() // beklemekten vazgeçilmişti
      cast.lease(performance.now() + LIMIT_MS)
      let failed!: (e: Error) => void
      const broken = new Promise<never>((_, no) => (failed = no))
      broken.catch(() => undefined)
      let stream: MediaStream | null = null
      const o = (out = cast.open({ onConnected: () => o.setSending(true), onFailed: () => failed(new Error('bağlantı kurulamadı')) }))
      viewer = new InPeer({ onConnected: () => undefined, onFailed: () => failed(new Error('bağlantı kurulamadı')) }, (s) => (stream = s), [])
      const view = async (v: InPeer) => {
        await o.applyAnswer(await v.makeAnswer(await o.makeOffer()), 3_000)
        await seeColors(stream!, () => color++)
      }
      await Promise.race([broken, view(viewer)])
    }
    await within(test(), LIMIT_MS, 'öz sınama', signal)
  } finally {
    finished = true
    clearInterval(draw)
    ;(viewer as InPeer | null)?.close()
    ;(out as Outgoing | null)?.close()
    ;(cast as Cast | null)?.stop()
    generator.stop()
  }
}

/** Alınan görüntüde renkler sırayla görülene kadar bekler. */
async function seeColors(stream: MediaStream, next: () => void): Promise<void> {
  const reader = trackFrames(stream.getVideoTracks()[0]).getReader()
  const probe = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
  try {
    for (let want = 0; want < COLORS.length; ) {
      const { value: f, done } = await reader.read()
      if (done) throw new Error('görüntü kesildi')
      const right = f.displayWidth === W && f.displayHeight === H
      probe.drawImage(f, W / 2, H / 2, 1, 1, 0, 0, 1, 1)
      f.close()
      const [r, , b] = probe.getImageData(0, 0, 1, 1).data
      if (right && (want === 0 ? r > b + 60 : b > r + 60) && ++want < COLORS.length) next()
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
}
