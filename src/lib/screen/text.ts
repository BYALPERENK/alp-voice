// Ekran paylaşımının kullanıcıya görünen metinleri.

import type { Quality } from './budget'
import type { SlowWho, StopReason } from './messages'
import type { ShareBlock, WatchBlock } from './session'
import type { ShareEnd } from './sharing'

export const qualityText = (q: Quality): string => `${q.height === 2160 ? '4K' : `${q.height}p`} ${q.fps} fps`

export const SHARE_BLOCK: Record<ShareBlock, string> = {
  'no-room': 'Odada değilsin',
  active: 'Zaten paylaşıyorsun',
  picker: 'Önceki seçim penceresi hâlâ açık',
  busy: 'Odada başka biri paylaşıyor',
  'host-old': 'Oda sahibinin uygulamayı güncellemesi gerekiyor',
  nobody: 'Odada ekranını izleyebilecek kimse yok (uygulamaları eski olabilir)',
}

export const WATCH_BLOCK: Record<WatchBlock, string> = {
  nothing: 'Henüz başlamadı',
  active: 'İzliyorsun',
  own: 'Kendi ekranın',
  'no-link': 'Bu kişiyle doğrudan bağlantın yok',
  wait: 'Biraz sonra yeniden deneyebilirsin',
  full: 'Dolu',
}

/** Boş metin: söylenecek bir şey yok (kullanıcı kendisi durdurdu). */
export const SHARE_END: Record<ShareEnd | '', string> = {
  '': '',
  stopped: '',
  busy: 'Odada başka biri paylaşıyor.',
  'no-answer': 'Oda sahibinden cevap gelmedi. Yeniden dene.',
  unmeasured: 'İnternetin ölçülemedi. Yeniden dene.',
  unsupported: 'Ekran paylaşımı bu bilgisayarda ya da bu WebView2 sürümünde çalışmıyor.',
  weak: 'Yükleme hızın görüntü paylaşmaya yetmiyor.',
  expired: 'Süre doldu. Yeniden başlatabilirsin.',
  revoked: 'Oda sahibi paylaşımı bitirdi.',
  'host-lost': 'Oda sahibiyle bağlantı kesildiği için paylaşım durdu.',
  'host-changed': 'Oda sahibi değiştiği için paylaşım durdu.',
  'source-ended': 'Paylaştığın ekran ya da pencere kapandı.',
  suspended: 'Ekran kilitlendiği için paylaşım durdu.',
  uplink: 'Yükleme hızın yetmediği için paylaşım durduruldu. Daha düşük bir ayar seçebilirsin.',
  'room-ended': '',
}

export const WATCH_END: Record<StopReason | '', string> = {
  '': '',
  left: '',
  full: 'İzleyen sayısı dolu.',
  failed: 'Görüntü bağlantısı kurulamadı. Yeniden deneyebilirsin.',
  slow: 'Bağlantı yetişmediği için görüntü kapatıldı. Sohbet sürüyor.',
  decode: 'Bilgisayarın bu görüntüyü açmakta zorlandığı için kapatıldı.',
  limit: 'Paylaşanın interneti bir kişiye daha yetmiyor.',
  uplink: 'Paylaşanın interneti yetmediği için yayın bitti.',
  ended: 'Paylaşım bitti.',
  renew: '',
}

export const WATCH_WARN: Record<SlowWho, string> = {
  none: '',
  viewer: 'Bağlantı bu görüntüye yetişemiyor.',
  decode: 'Bilgisayarın bu görüntüyü açmakta zorlanıyor.',
  sharer: 'Paylaşanın interneti yavaşladı.',
  link: 'Bağlantı yavaş, kalite düşürülüyor.',
}

export const SHARE_WARN = { '': '', sharer: 'Yükleme hızın yetmiyor, kalite düşürülüyor.', link: 'Bağlantı yavaş, kalite düşürülüyor.' } as const

/** Yalnızca ekran 10 sn aralıksız hareketliyken az kare gidince söylenir. */
export const lowFpsText = (fps: number, q: Quality): string =>
  `Saniyede yaklaşık ${fps} kare gidiyor (seçtiğin ${q.fps}); bilgisayarın yetişemiyor olabilir. Paylaşımı durdurup ${q.fps === 60 ? '30 fps' : 'daha düşük bir ayar'} seçebilirsin.`

export const AUDIO_NOTE = {
  on: 'Bilgisayar sesi de gidiyor',
  off: 'Ses paylaşılmıyor',
  unsafe: 'Bu WebView2 sürümünde bilgisayar sesi paylaşılamıyor',
  ended: 'Bilgisayar sesi kesildi',
} as const
