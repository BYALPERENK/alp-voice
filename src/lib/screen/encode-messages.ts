// Ana kısım ile kodlama işçisi arasındaki mesajlar. İşçinin saati ayrı bir başlangıçtan işler;
// `lease` işçinin saatiyle gönderilir (çeviri `broadcast.ts` içinde).

import type { EncoderChoice } from './budget'
import type { Fps, Height } from './messages'

export interface StartEncode {
  t: 'start'
  readable: ReadableStream<VideoFrame>
  writable: WritableStream<VideoFrame>
  choices: EncoderChoice[]
  height: Height
  fps: Fps
  bitrate: number
  lineBps: number
}

export type ToEncoder =
  | StartEncode
  | { t: 'open' | 'close'; id: number }
  | { t: 'on'; id: number; on: boolean }
  | { t: 'lease'; until: number }
  | { t: 'rate'; bitrate: number }
  | { t: 'sent'; id: number; bytes: number }

export type FromEncoder =
  /** `texture`: yakalanan kare ekran kartında kaldı (hızlı yol) */
  | { t: 'ready'; codec: string; texture: boolean }
  | { t: 'error'; message: string }
  /** `src`, `bytes`: kodlanan toplam kare ve bayt; `low`: seçilen hıza yetişilemiyorsa ulaşılan kare hızı;
   *  `links`: izleyen başına sıkışıklık */
  | { t: 'status'; now: number; src: number; bytes: number; low: number | null; links: [id: number, congested: boolean][] }
