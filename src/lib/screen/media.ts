// Ekran oturumunun medya tarafı (docs/EKRAN.md §4–§5): testler, yakalama, yayın ve izleme parçalarını
// `MediaPort` olarak birleştirir. Kuralları bilmez; kimin ne zaman neyi yapacağına oturum karar verir.

import { Cast } from './broadcast'
import { sameQuality, type Quality } from './budget'
import { NoFrames, openCapture, type AudioNote } from './capture'
import { fitsScreen } from './frame-size'
import { machineId, mergeHw, retryDue, runHwTest, type HwResult } from './hw-test'
import { LineTest, ProbeReceiver } from './line-test'
import { HEIGHTS } from './messages'
import type { Broadcast, MediaPort } from './ports'
import { InPeer } from './screen-peer'
import { selfTest } from './self-test'
import { canShare } from './webapi'

export interface MediaDeps {
  /** Saklanan donanım testi */
  load(): HwResult | null
  save(r: HwResult): void
  /** İzlenen görüntü; kapanınca `null` */
  onStream(s: MediaStream | null): void
  onAudio(n: AudioNote): void
  /** Yakalama denendi: seçilen kaynaktan kare geldi mi */
  onFrames(came: boolean): void
  /** Şu an hangi test sürüyor */
  onTest(t: '' | 'hardware' | 'line'): void
  log(msg: string, level?: 'info' | 'warn' | 'error'): void
}

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function createMedia(d: MediaDeps): MediaPort {
  let line: LineTest | null = null
  /** Ölçümün sırası: iptal edilmiş eski ölçüm yenisinin durumuna dokunmaz. */
  let turn = 0
  let receiver: ProbeReceiver | null = null
  let software = false
  let lineMbps = 0

  /** Saklanan sonuç bu bilgisayar ve sürüm içinse o; değilse yeniden ölçülür. Öz sınama geçmezse `null`. */
  async function hardware(signal: AbortSignal): Promise<HwResult | null> {
    const { machine, version } = await machineId()
    if (signal.aborted) return null
    const saved = d.load()
    const old = saved?.machine === machine ? saved : null
    const again = !old || retryDue(old, Date.now())
    if (old?.tested === version && !again) return old
    d.onTest('hardware')
    let r: HwResult = { ...(old ?? { machine, software: true, usable: [], runs: 0, at: 0 }), tested: version }
    if (again) {
      const m = await runHwTest(signal)
      if (signal.aborted) return null
      r = { ...r, ...(old ? mergeHw(old, m) : m), runs: r.runs + 1, at: Date.now() }
    }
    d.log(`Ekran paylaşımı donanım testi: ${r.software ? 'işlemciyle' : 'ekran kartı istenerek'}, ${r.usable.map((q) => `${q.height}p${q.fps}`).join(' ') || 'uygun ayar yok'}`)
    if (r.usable.length === 0) return r
    if (old?.tested === version && old.software === r.software) {
      d.save(r) // aynı kodlayıcı bu sürümde zaten sınandı
      return r
    }
    try {
      await selfTest(r.usable.find((q) => sameQuality(q, { height: 720, fps: 30 })) ?? r.usable[0], r.software, signal)
    } catch (e) {
      if (signal.aborted) return null
      d.log(`Ekran paylaşımı bu WebView2 sürümünde sınanamadı: ${text(e)}`, 'error')
      if (old?.tested !== version) return null
      r = { ...old, runs: r.runs, at: r.at } // yeni ölçümün kodlayıcısı olmadı; eskisi zaten sınanmıştı
    }
    d.save(r)
    return r
  }

  return {
    async measure(o) {
      if (!canShare()) return { kind: 'unsupported' }
      const mine = ++turn
      try {
        const hw = await hardware(o.signal)
        if (o.signal.aborted || !hw || hw.usable.length === 0) return { kind: 'unsupported' }
        const pixels = screen.width * screen.height * devicePixelRatio ** 2
        const usable = hw.usable.filter((q) => fitsScreen(q.height, HEIGHTS[HEIGHTS.indexOf(q.height) - 1] ?? null, pixels))
        d.onTest('line')
        line = new LineTest(o)
        const r = await line.run()
        if (!r || o.signal.aborted) return { kind: 'unmeasured' }
        d.log(`İnternet testi: ${r.mbps} Mbps (${r.why}${r.slow.length > 0 ? `, yavaş üye ${r.slow.length}` : ''}) · ${r.trace}`)
        if (r.why === 'silent' && r.mbps === 0) return { kind: 'unmeasured' }
        software = hw.software
        lineMbps = r.mbps
        return { kind: 'ok', mbps: r.mbps, usable, software }
      } finally {
        if (mine === turn) {
          line = null
          d.onTest('')
        }
      }
    },
    probeReply: (from, m) => line?.reply(from, m),
    probeReceive(_from, m, send) {
      if (m.step === 'sdp' && m.kind === 'offer' && !receiver) receiver = new ProbeReceiver(m, send)
      else if (m.step === 'end') receiver?.close()
    },
    probeReceiveEnd() {
      receiver?.close()
      receiver = null
    },
    capture(q: Quality, audio, onEnded): Promise<Broadcast> {
      let ended = false
      const end = (why: string) => {
        if (ended) return
        ended = true
        d.log(`Ekran paylaşımının kaynağı bitti: ${why}`)
        onEnded()
      }
      return openCapture(q, audio, () => end('yakalama'), d.onAudio).then(async ({ source, audio: note }) => {
        try {
          const cast = await Cast.start({ source, quality: q, software, lineMbps, onEnded: end })
          // Ses, kodlayıcı açılırken bitmiş olabilir.
          if (source.audio?.readyState === 'ended') {
            source.audio = null
            note = 'ended'
          }
          d.onFrames(true)
          d.onAudio(note)
          d.log(`Ekran paylaşımı: ${q.height}p${q.fps}, ${cast.codec}, ${software ? 'işlemci' : 'ekran kartı istendi'}, yakalama: ${cast.texture ? 'ekran kartında' : 'işlemcide'}, bilgisayar sesi: ${note}`)
          return cast
        } catch (e) {
          const { stats } = source.video as MediaStreamTrack & { stats?: { deliveredFrames: number } }
          source.stop()
          throw stats?.deliveredFrames === 0 ? new NoFrames(`${text(e)}, hiç kare gelmedi`) : e
        }
      }).catch((e) => {
        if (e instanceof NoFrames) d.onFrames(false)
        d.log(`Ekran yakalanamadı: ${text(e)}`, 'warn')
        throw e
      })
    },
    watch: (ev) => new InPeer(ev, d.onStream),
  }
}
