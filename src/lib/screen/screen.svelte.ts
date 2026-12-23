// Ekran paylaşımının odaya ve arayüze bağlandığı yer (docs/EKRAN.md §10). Oda modülü yalnızca
// `screenRoom` işlevlerini çağırır; burada yükselen hiçbir hata odaya geçmez.

import { errText, log } from '../log.svelte'
import { saveSettingsSoon, settings } from '../settings.svelte'
import type { Quality } from './budget'
import { FrameWatch, type AudioNote } from './capture'
import { createMedia } from './media'
import type { ScreenMessage } from './messages'
import { Pinger } from './ping'
import type { Notice, RoomPort } from './ports'
import { ScreenSession, newScreenView, type ShareBlock, type WatchBlock } from './session'
import { every } from './ticker'

const TICK_MS = 250

export const screenShare = $state({
  view: newScreenView(),
  /** İzlenen görüntü (ve varsa bilgisayar sesi) */
  stream: null as MediaStream | null,
  audioNote: 'off' as AudioNote,
  test: '' as '' | 'hardware' | 'line',
  /** Hızlı yakalama çalışmadı: yeniden açılınca öbür yöntem kullanılacak */
  restart: false,
  shareBlock: 'no-room' as ShareBlock | null,
  watchBlock: 'nothing' as WatchBlock | null,
  /** İzlenen paylaşımın sesi (kullanıcının seçimi) */
  volume: 1,
  muted: false,
})

let session: ScreenSession | null = null
let port: Omit<RoomPort, 'rtt'> | null = null
let stopTick: (() => void) | null = null
const pinger = new Pinger()
const frames = new FrameWatch()
const now = () => performance.now()

function guard<T>(f: () => T, fallback: T): T {
  try {
    return f()
  } catch (e) {
    log(`Ekran paylaşımı hatası: ${errText(e)}`, 'error')
    return fallback
  }
}

/** Oturuma bir olay verir ve düğmelerin durumunu yeniler. */
function run(f: (s: ScreenSession) => void): void {
  const s = session
  if (!s) return
  guard(() => f(s), undefined)
  guard(() => {
    screenShare.shareBlock = s.shareBlock()
    screenShare.watchBlock = s.watchBlock()
  }, undefined)
}

/** Paylaşırken ses bağlantılarının gecikmesi sık ölçülür (her yeni izleyenin etkisi görülsün). */
function ping() {
  if (!port || screenShare.view.share.phase !== 'live') return pinger.clear()
  const t = now()
  const n = pinger.next(t)
  if (n === null) return
  for (const id of port.members()) if (port.supports(id) && port.linkUp(id) && port.send(id, { type: 'screen-ping', n })) pinger.asked(id, n, t)
}

/** Oda modülünün çağırdığı işlevler. */
export const screenRoom = {
  bind(p: Omit<RoomPort, 'rtt'>, notify: (n: Notice) => void): void {
    port = p
    const media = createMedia({
      load: () => settings.screen.hardware,
      save: (r) => {
        settings.screen.hardware = r
        saveSettingsSoon()
      },
      onStream: (s) => (screenShare.stream = s),
      onAudio: (n) => (screenShare.audioNote = n),
      onFrames: (came) => {
        if (!frames.broken(came) || settings.screen.slow) return
        settings.screen.slow = screenShare.restart = true
        saveSettingsSoon()
        log('Hızlı ekran yakalama çalışmadı; uygulama yeniden açılınca öbür yöntem kullanılacak', 'warn')
      },
      onTest: (t) => (screenShare.test = t),
      log,
    })
    session = new ScreenSession({ ...p, rtt: () => pinger.rtt(now()) }, media, now, screenShare.view, notify)
  },
  start(): void {
    stopTick?.()
    dismissEnds()
    stopTick = guard(() => every(TICK_MS, () => {
      guard(ping, undefined)
      run((s) => s.tick())
    }), null)
  },
  end(): void {
    stopTick?.()
    stopTick = null
    pinger.clear()
    run((s) => s.onRoomEnd())
  },
  message(from: number, m: ScreenMessage): void {
    if (m.type === 'screen-ping') guard(() => port?.send(from, { type: 'screen-pong', n: m.n }), undefined)
    else if (m.type === 'screen-pong') pinger.answered(from, m.n, now())
    else run((s) => s.onMessage(from, m))
  },
  link(id: number, state: 'up' | 'down' | 'gone'): void {
    if (state !== 'up') pinger.gone(id)
    run((s) => s.onLink(id, state))
  },
  members: (): void => run((s) => s.onMembers()),
  hostChanged: (): void => run((s) => s.onHostChanged()),
  suspend: (): void => run((s) => s.onSuspend()),
}

// ---------- kullanıcı ----------

export const beginShare = (): void => run((s) => void s.beginShare())
/** Tıklamanın içinde çağrılmalı: Windows'un seçicisi taze bir tıklama ister. */
export const pickSource = (q: Quality, audio: boolean): void => run((s) => void s.pickSource(q, audio))
export const stopShare = (): void => run((s) => s.stopShare())
export const endRemoteShare = (): void => run((s) => s.endRemoteShare())
export const watchShare = (): void => run((s) => void s.watch())
/** Ayarlar → Yeniden ölç. Yakalama yöntemi yalnızca açılışta değişir. */
export function remeasure(): void {
  settings.screen = { hardware: null, slow: false }
  screenShare.restart = false
  saveSettingsSoon()
}
/** Bitiş bildirimlerini kapatır. */
export function dismissEnds(): void {
  screenShare.view.share.ended = ''
  screenShare.view.watch.ended = ''
}
export const stopWatching = (): void => run((s) => s.stopWatching())
