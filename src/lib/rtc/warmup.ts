// İlk RTCPeerConnection kurulurken WebView2 ekran kartının kodlayıcılarını sorar ve cevap gelene kadar pencereyi
// kilitler (ölçüldü: her açılışta ~0,8 sn). Aynı soru önceden, kilitlemeden sorulunca bağlantı birkaç ms'de kurulur.

import { log } from '../log.svelte'
import { within } from '../screen/webapi'

/** Cevap gelmezse sohbet yine de başlar (en kötüsü eskisi gibi kısa bir donma). */
export const WARMUP_MAX_MS = 10_000
const SLOW_MS = 2_000

let asked: Promise<void> | null = null

/** Açılışta başlatılır, ilk bağlantıdan önce beklenir. Bir kez sorar, hiçbir zaman hata vermez. */
export const warmUpCodecs = (): Promise<void> => (asked ??= ask())

async function ask(): Promise<void> {
  if (typeof VideoEncoder !== 'function') return
  const t0 = performance.now()
  try {
    await within(
      VideoEncoder.isConfigSupported({ codec: 'avc1.640028', width: 1920, height: 1080, hardwareAcceleration: 'prefer-hardware' }),
      WARMUP_MAX_MS,
      'cevap gelmedi',
    )
    const ms = Math.round(performance.now() - t0)
    if (ms > SLOW_MS) log(`Ekran kartı kodlayıcıları geç cevap verdi: ${ms} ms`, 'warn')
  } catch (e) {
    log(`Ekran kartı kodlayıcıları sorulamadı: ${e instanceof Error ? e.message : e}`, 'warn')
  }
}
