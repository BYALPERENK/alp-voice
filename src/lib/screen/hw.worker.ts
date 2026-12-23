// Donanım testinin ölçümü (docs/EKRAN.md §5.3): tek kodlayıcıyı kısa süre en yüksek hızda çalıştırır.
import type { EncoderChoice } from './budget'

export interface HwJob {
  width: number
  height: number
  bitrate: number
  choice: EncoderChoice
}

const FRAMES = 60
/** Kodlayıcının açılması ve ısınması sayılmaz. */
const WARM = 8
const MAX_MS = 1_500
const PATTERNS = 4

/** Hareketli görüntü: her karede yer değiştiren bloklar ve ince doku. Kodlayıcı tekrar bulamasın. */
function patterns(w: number, h: number): Uint8Array<ArrayBuffer>[] {
  return Array.from({ length: PATTERNS }, (_, n) => {
    const p = new Uint8Array((w * h * 3) / 2).fill(128)
    for (let y = 0; y < h; y++) {
      const row = y * w
      for (let x = 0; x < w; x++) p[row + x] = 32 + ((((x + n * 13) >> 4) * 37 + ((y + n * 7) >> 4) * 91) % 160) + ((x * 7 + y * 3 + n * 5) & 15)
    }
    return p
  })
}

/** Saniyede kodlanan kare; bu ayar çalışmıyorsa 0. */
async function measure({ width, height, bitrate, choice }: HwJob): Promise<number> {
  const config: VideoEncoderConfig = {
    codec: choice.codec, width, height, framerate: choice.declaredFps, bitrate, bitrateMode: 'constant', latencyMode: 'realtime',
    hardwareAcceleration: choice.hardware ? 'prefer-hardware' : 'prefer-software', avc: { format: 'annexb' },
  }
  if (!(await VideoEncoder.isConfigSupported(config)).supported) return 0
  const pixels = patterns(width, height)
  let out = 0
  let warmAt = 0
  let lastAt = 0
  let broken = false
  const enc = new VideoEncoder({
    output: () => {
      lastAt = performance.now()
      if (++out === WARM) warmAt = lastAt
    },
    error: () => (broken = true),
  })
  enc.configure(config)
  const t0 = performance.now()
  for (let i = 0; i < FRAMES && !broken && performance.now() - t0 < MAX_MS; i++) {
    const f = new VideoFrame(pixels[i % PATTERNS], { format: 'I420', codedWidth: width, codedHeight: height, timestamp: i * 16_667 })
    enc.encode(f, { keyFrame: i === 0 })
    f.close()
    while (enc.encodeQueueSize > 3 && !broken && performance.now() - t0 < MAX_MS) await new Promise((r) => setTimeout(r, 1))
  }
  await enc.flush().catch(() => (broken = true))
  if (enc.state !== 'closed') enc.close()
  return broken || out < WARM + 5 ? 0 : ((out - WARM) * 1000) / (lastAt - warmAt)
}

addEventListener('message', (e: MessageEvent<HwJob>) => {
  measure(e.data).then(postMessage, () => postMessage(0))
})
