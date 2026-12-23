// Görüntünün boyutu (docs/EKRAN.md §4.1). Saf hesap.

import type { Height } from './messages'

/** H.264 5.2 ve ekran kartı kodlayıcılarının kenar sınırı */
const MAX_SIDE = 4096

/** Ekran kartı kodlayıcıları daha küçüğünü açmıyor; çok ince pencere bu boyuta gerilir. */
const MIN_W = 160
const MIN_H = 128

const even = (x: number, min: number) => Math.max(min, Math.floor(x / 2) * 2)

/** Kaynağı seçilen çözünürlüğün 16:9 PİKSEL SAYISINA sığdırır; oran korunur, en küçük boyutun altındakiler dışında büyütülmez. */
export function fitSize(width: number, height: number, quality: Height): { width: number; height: number } {
  const budget = ((quality * 16) / 9) * quality
  const scale = Math.min(1, Math.sqrt(budget / (width * height)), MAX_SIDE / Math.max(width, height))
  // Tam sığan boyut yuvarlama yüzünden bir adım küçülmesin.
  return { width: even(width * scale + 0.01, MIN_W), height: even(height * scale + 0.01, MIN_H) }
}

/** Ekrandan büyük seçenek gösterilmez: ekranı kapsayan en küçük ayar ve altı kalır. */
export function fitsScreen(quality: Height, smaller: Height | null, screenPixels: number): boolean {
  return smaller === null || ((smaller * 16) / 9) * smaller < screenPixels * 0.99
}
