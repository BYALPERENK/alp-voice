// Tek kodlayıcı ve dağıtım (docs/EKRAN.md §4.2). Yakalanan kareleri bir kez kodlar; her izleyenin
// taşıyıcı karesinin verisini gerçek kareyle değiştirir. Bilgisayar sesi de buradan geçer: yetkinin
// süresi dolunca ana kısım takılı olsa bile ikisi birlikte kesilir.
//
// Yetki ve kuyruk kuralları `fanout.ts` içindedir (saf, birim testli); burada yalnızca tarayıcı arayüzleri var.

import { Fanout } from './fanout'
import { fitSize } from './frame-size'
import type { Height } from './messages'
import { PaceWatch } from './pace'
import type { FromEncoder, StartEncode, ToEncoder } from './encode-messages'

/** Taşıyıcı bundan büyük olmamalı: ekran kartının kodlayıcısına giderse birkaç kare sonra durabiliyor. */
const CARRIER_W = 96
const CARRIER_H = 54
const MAX_ENCODE_QUEUE = 4
/** Ekran duruyorsa son kare bu aralıkla yeniden kodlanır (yolda kaybolan son değişiklik fark edilsin). */
const REPEAT_MS = 950
/** Pencere boyutu değişince en sık bu aralıkla yeniden ayarlanır. */
const RESIZE_MS = 1_000
/** Yetki kesilip dönünce saklanan son kare bu kadar bekletilir: arada değişen ekranın yenisi yetişsin. */
const RESUME_MS = 300
/** Kodlayıcı ilk karesini bu sürede vermezse çalışmıyor sayılır. */
const FIRST_OUTPUT_MS = 2_000
/** Yazılmayı bekleyen en çok taşıyıcı; eksik kalanı `needsCarrier` tamamlar. */
const MAX_CARRIERS = 4

interface EncodedFrame {
  data: ArrayBuffer
  type?: 'key' | 'delta' | 'empty'
}
interface Transformer {
  readable: ReadableStream<EncodedFrame>
  writable: WritableStream<EncodedFrame>
  options: { id: number; kind: 'video' | 'audio' }
}
const scope = self as unknown as {
  postMessage(m: FromEncoder): void
  onmessage: ((e: MessageEvent<ToEncoder>) => void) | null
  onrtctransform: ((e: { transformer: Transformer }) => void) | null
}
const now = () => performance.now()

let fan: Fanout | null = null
let start: StartEncode
let pace: PaceWatch
let encoder: VideoEncoder | null = null
let config: VideoEncoderConfig
let carrier: WritableStreamDefaultWriter<VideoFrame>
let last: VideoFrame | null = null
let source = { w: 0, h: 0, at: 0 }
let encodedAt = -Infinity
/** Yakalama saatinin (µs) işçi saatine göre farkı: yinelenen karenin damgası için */
let stampBase = 0
let carrierStamp = -1
let carriers = 0
let resumedAt = -Infinity
let shade = 0
/** Kodlanan görüntünün renk bilgisi. İzleyen, taşıyıcının etiketini gerçek görüntüye de uygular: taşıyıcı
 *  aynı bilgiyi taşımazsa renkler bazı paylaşımlarda koyulaşır. */
let space: VideoColorSpaceInit | undefined
let dead = false
const luma = CARRIER_W * CARRIER_H
const carrierPixels = new Uint8Array(luma * 1.5).fill(128)
const count = { src: 0, bytes: 0 }

function fatal(e: unknown) {
  if (dead) return
  dead = true
  fan?.lease(0, now())
  last?.close()
  last = null
  scope.postMessage({ t: 'error', message: e instanceof Error ? e.message : String(e) })
}

/** Bütün izleyenlerin WebRTC bağlantılarına birer küçük kare verir. */
function sendCarrier(stamp: number) {
  if (carriers >= MAX_CARRIERS) return
  carriers++
  // Artmayan damgalı kareyi WebRTC sessizce atar.
  carrierStamp = Math.max(stamp, carrierStamp + 1000)
  carrierPixels.fill((shade ^= 1) ? 16 : 18, 0, luma)
  const f = new VideoFrame(carrierPixels, { format: 'I420', codedWidth: CARRIER_W, codedHeight: CARRIER_H, timestamp: carrierStamp, colorSpace: space })
  carrier.write(f).then(() => void carriers--, (e) => (f.close(), fatal(e)))
}

function onChunk(c: EncodedVideoChunk) {
  if (dead || !fan) return
  const data = new ArrayBuffer(c.byteLength)
  c.copyTo(data)
  count.src++
  pace.output(now())
  count.bytes += data.byteLength
  fan.push(data, c.type === 'key', now())
  sendCarrier(c.timestamp)
}

/** Kodlayıcıyı kaynağın gerçek karesiyle dener; çalışmıyorsa kapatır. `isConfigSupported` buna yetmez. */
async function tryEncoder(c: VideoEncoderConfig, sample: VideoFrame): Promise<VideoEncoder | null> {
  let state: 'trying' | 'works' | 'failed' = 'trying'
  let settle!: () => void
  const settled = new Promise<void>((ok) => (settle = ok))
  const e = new VideoEncoder({
    output: (chunk, meta) => {
      space = meta?.decoderConfig?.colorSpace ?? space
      if (state === 'works') return onChunk(chunk)
      if (state === 'trying') state = 'works' // ilk çıktı kimseye verilmez; yayın yeni bir tam kareyle başlar
      settle()
    },
    error: (err) => {
      if (state === 'works') return fatal(err)
      state = 'failed'
      settle()
    },
  })
  const timer = setTimeout(settle, FIRST_OUTPUT_MS)
  try {
    e.configure(c)
    // Bazı kartlar ilk kareyi sonrakiler gelince verir.
    for (let i = 0; i < 3; i++) {
      const f = new VideoFrame(sample, { timestamp: sample.timestamp - (3 - i) * 1000 })
      e.encode(f, { keyFrame: i === 0 })
      f.close()
    }
    await settled
  } catch {
    /* aşağıda kapatılır */
  }
  clearTimeout(timer)
  if ((state as string) === 'works') return e
  state = 'failed'
  if (e.state !== 'closed') e.close()
  return null
}

/** Sırayla ilk ÇALIŞAN kodlayıcı. */
async function openEncoder(sample: VideoFrame, width: number, height: number): Promise<void> {
  for (const { codec, hardware, declaredFps } of start.choices) {
    const c: VideoEncoderConfig = {
      codec, width, height, framerate: declaredFps, bitrate: start.bitrate, bitrateMode: 'constant', latencyMode: 'realtime',
      hardwareAcceleration: hardware ? 'prefer-hardware' : 'prefer-software', avc: { format: 'annexb' },
    }
    const ok = await VideoEncoder.isConfigSupported(c).then((r) => r.supported, () => false)
    if (!ok) continue
    const e = await tryEncoder(c, sample)
    if (!e) continue
    encoder = e
    config = c
    return
  }
  throw new Error('Bu ayar için kodlayıcı yok')
}

function encode(f: VideoFrame, repeat: boolean) {
  const t = now()
  if (dead || !encoder || !fan || !fan.active(t)) return f.close()
  if (repeat) {
    const g = new VideoFrame(f, { timestamp: Math.round(t * 1000 + stampBase) })
    f.close()
    f = g
  }
  if (f.displayWidth !== source.w || f.displayHeight !== source.h) resize(f, t)
  try {
    encoder.encode(f, { keyFrame: fan.takeKey(t) })
    encodedAt = t
  } catch (e) {
    fatal(e)
  }
  f.close()
}

/** Paylaşılan pencerenin boyutu değişti. Arada kalan kareleri kodlayıcı kendi boyutuna ölçekler. */
function resize(f: VideoFrame, t: number) {
  if (t - source.at < RESIZE_MS) return
  source = { w: f.displayWidth, h: f.displayHeight, at: t }
  const size = fitSize(source.w, source.h, start.height)
  if (size.width === config.width && size.height === config.height) return
  config = { ...config, ...size }
  encoder!.configure(config) // yeni boyut kendiliğinden tam kareyle başlar
}

const copy = new OffscreenCanvas(1, 1)
const copier = copy.getContext('2d', { alpha: false, desynchronized: true })!

/** Yakalama kareyi ekran kartında verdiyse (RGB) kendi kopyamız alınır: Chromium o belleği sonraki karelerde
 *  yeniden kullanır, ayrıca renk bilgisi boş geldiği için kart kodlayıcısı koyu renkleri ezer. */
function own(f: VideoFrame): VideoFrame {
  if (!f.format || !/^(BGR|RGB)/.test(f.format)) return f
  const { displayWidth: w, displayHeight: h, timestamp } = f
  if (copy.width !== w || copy.height !== h) {
    copy.width = w
    copy.height = h
  }
  copier.drawImage(f, 0, 0, w, h)
  f.close()
  return new VideoFrame(copy, { timestamp, alpha: 'discard' })
}

async function run() {
  carrier = start.writable.getWriter()
  const frames = start.readable.getReader()
  for (;;) {
    const { value, done } = await frames.read()
    if (done || dead) {
      value?.close()
      fatal('Görüntü kaynağı bitti') // ana kısım takılı olsa da ses ve son kare burada kesilir
      return
    }
    const texture = value.format !== 'I420'
    const f = own(value)
    if (!encoder) {
      source = { w: f.displayWidth, h: f.displayHeight, at: now() }
      const size = fitSize(source.w, source.h, start.height)
      await openEncoder(f, size.width, size.height)
      scope.postMessage({ t: 'ready', codec: config.codec, texture })
    }
    stampBase = f.timestamp - now() * 1000
    last?.close()
    last = f.clone()
    const full = encoder!.encodeQueueSize > MAX_ENCODE_QUEUE
    if (fan!.active(now())) pace.frame(now())
    if (full) f.close()
    else encode(f, false)
  }
}

setInterval(() => {
  if (!fan || dead) return
  const t = now()
  if (!fan.active(t)) pace.pause()
  // Tam kare isteği yeni kareyi beklemez: ekran duruyorsa son kareyle karşılanır.
  if (last && encoder && encoder.encodeQueueSize === 0 && t - resumedAt > RESUME_MS && (t - encodedAt > REPEAT_MS || (fan.keyDue(t) && t - encodedAt > 60))) encode(last.clone(), true)
  scope.postMessage({ t: 'status', now: t, ...count, low: pace.low, links: fan.status() })
}, 100)
setInterval(() => {
  if (!dead && fan?.needsCarrier(now())) sendCarrier(carrierStamp + 1000)
}, 15)

scope.onmessage = ({ data: m }) => {
  if (m.t === 'start') {
    start = m
    fan = new Fanout(m.bitrate, m.lineBps)
    pace = new PaceWatch(m.fps)
    run().catch(fatal)
    return
  }
  if (!fan) return
  const t = now()
  if (m.t === 'open') fan.add(m.id)
  else if (m.t === 'close') fan.remove(m.id)
  else if (m.t === 'on') fan.setOn(m.id, m.on)
  else if (m.t === 'lease') {
    if (!fan.leased(t)) resumedAt = t
    fan.lease(m.until, t)
  }
  else if (m.t === 'sent') fan.sent(m.id, m.bytes, t)
  else if (m.t === 'rate') {
    fan.setBitrate(m.bitrate)
    start.bitrate = m.bitrate
    if (!encoder || dead) return
    config = { ...config, bitrate: m.bitrate }
    try {
      encoder.configure(config)
    } catch (e) {
      fatal(e)
    }
  }
}

scope.onrtctransform = ({ transformer: { readable, writable, options } }) => {
  const { id, kind } = options
  let first = true
  const swap = new TransformStream<EncodedFrame, EncodedFrame>({
    transform(f, out) {
      const t = now()
      if (dead || !fan) return
      if (kind === 'audio') {
        if (fan.allowed(id, t)) out.enqueue(f)
        return
      }
      // Taşıyıcının ilk tam karesi olağandır; sonrakiler izleyenin "çözemiyorum" isteğidir.
      if (f.type === 'key' && !first) fan.recover(id, t)
      first = false
      const data = fan.take(id, t)
      if (!data) return
      f.data = data.slice(0)
      out.enqueue(f)
    },
  })
  // Bağlantı kapanınca akış hatayla biter; olağandır.
  readable.pipeThrough(swap).pipeTo(writable).catch(() => undefined)
}
