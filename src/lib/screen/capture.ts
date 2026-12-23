// Ekran seçici ve bilgisayar sesinin güvenlik kuralı (docs/EKRAN.md §4.1, §9).

import type { Quality } from './budget'
import type { Source } from './broadcast'
import { fitSize } from './frame-size'

/** Bilgisayar sesinin durumu: gidiyor; seçilmedi/istenmedi; arkadaş seslerini dışarıda bırakma ayarı
 *  doğrulanamadı (hiç gönderilmez); paylaşım sırasında kesildi. */
export type AudioNote = 'on' | 'off' | 'unsafe' | 'ended'

/** Yakalama açıldı ama hiç kare vermedi: hızlı yakalama bu bilgisayarda çalışmıyor olabilir (§5.3). */
export class NoFrames extends Error {}

/** Tek boş yakalama kanıt değildir (seçilen pencere o anda kapanmış olabilir): arka arkaya iki kez aranır. */
export class FrameWatch {
  private misses = 0

  /** Her yakalama denemesinden sonra; yöntem bu bilgisayarda çalışmıyorsa `true`. */
  broken(frames: boolean): boolean {
    this.misses = frames ? 0 : this.misses + 1
    return this.misses >= 2
  }
}

export interface Captured {
  source: Source
  audio: AudioNote
}

/** Yakalanan ses yalnızca uygulamanın kendi sesini dışarıda bıraktığı DOĞRULANIRSA kullanılır: yoksa
 *  arkadaşlar kendi seslerini yankılı duyar. */
export function audioSafe(track: Pick<MediaStreamTrack, 'getSettings' | 'readyState'>): boolean {
  return track.readyState === 'live' && (track.getSettings() as { restrictOwnAudio?: boolean }).restrictOwnAudio === true
}

/** Tıklamanın içinde, hiçbir `await`'ten önce çağrılmalı: seçici taze bir tıklama ister. */
export function openCapture(q: Quality, audio: boolean, onEnded: () => void, onAudio: (n: AudioNote) => void): Promise<Captured> {
  const options = {
    video: { frameRate: { max: q.fps } },
    audio: audio && { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    systemAudio: audio ? 'include' : 'exclude',
    windowAudio: audio ? 'system' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'exclude',
  }
  return navigator.mediaDevices.getDisplayMedia(options as DisplayMediaStreamOptions).then((s) => accept(s, q, audio, onEnded, onAudio))
}

async function accept(stream: MediaStream, q: Quality, wanted: boolean, onEnded: () => void, onAudio: (n: AudioNote) => void): Promise<Captured> {
  const stop = () => stream.getTracks().forEach((t) => t.stop())
  try {
    const video = stream.getVideoTracks()[0]
    if (!video) throw new Error('Görüntü seçilmedi')
    // İstenmeden gelen ses hemen durdurulur.
    const tracks = stream.getAudioTracks()
    let sound = wanted ? (tracks[0] ?? null) : null
    let note: AudioNote = sound ? 'on' : 'off'
    if (sound && !audioSafe(sound)) {
      sound = null
      note = 'unsafe'
    }
    for (const t of tracks) if (t !== sound) t.stop()
    if (sound) {
      sound.contentHint = 'music'
      sound.addEventListener('ended', () => onAudio('ended'))
    }
    video.addEventListener('ended', onEnded) // kendimiz durdurunca bu olay gelmez
    // Gerekenden büyük yakalanmasın. Başarısızsa kodlayıcı ölçekler.
    const { width, height } = video.getSettings()
    if (width && height) {
      const size = fitSize(width, height, q.height)
      if (size.width < width - 1 || size.height < height - 1) {
        await video.applyConstraints({ width: { max: size.width }, height: { max: size.height }, frameRate: { max: q.fps } }).catch(() => undefined)
      }
    }
    if (video.readyState !== 'live') throw new NoFrames('Yakalama hemen bitti')
    return { source: { video, audio: sound, stop }, audio: note }
  } catch (e) {
    stop()
    throw e
  }
}
