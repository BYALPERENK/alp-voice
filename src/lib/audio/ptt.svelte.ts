// Bas-konuş denetleyicisi: Rust'taki GetAsyncKeyState yoklamasını (ptt.rs) yönetir.
// Rust 500 ms'de bir nabız gönderir; 1,5 sn hiç olay gelmezse mikrofon kapanır
// (kaçan tek bir "bırakıldı" olayı mikrofonu açık bırakamaz).

import { errText, log } from '../log.svelte'
import { call, on } from '../platform'

const RELEASE_DELAY_MS = 200
const WATCHDOG_MS = 1500

interface PttEvent {
  pressed: boolean
  vk: number
  changed: boolean
  atMs: number
}

export const ptt = $state({
  running: false,
  pressed: false,
  /** Kapı açık mı (bırakma gecikmesi dahil) */
  open: false,
  lost: false,
})

let lastEventAt = 0
let releaseTimer: ReturnType<typeof setTimeout> | undefined
let initialized = false

function setPressed(p: boolean) {
  ptt.pressed = p
  clearTimeout(releaseTimer)
  if (p) ptt.open = true
  else releaseTimer = setTimeout(() => (ptt.open = false), RELEASE_DELAY_MS)
}

export async function initPtt(): Promise<void> {
  if (initialized) return
  initialized = true
  await on<PttEvent>('ptt', (p) => {
    lastEventAt = Date.now()
    if (ptt.lost) {
      ptt.lost = false
      log('Bas-konuş takibi geri geldi')
    }
    if (!ptt.running) return
    // Tuş değiştirilirken eski tuşa ait gecikmiş olay mikrofonu açmasın.
    if (wanted && p.vk !== wanted.vk) return
    if (p.pressed !== ptt.pressed) setPressed(p.pressed)
  })
  setInterval(() => {
    if (!ptt.running || ptt.lost) return
    if (Date.now() - lastEventAt > WATCHDOG_MS) {
      ptt.lost = true
      closeGate()
      log('Bas-konuş takibi yanıt vermiyor: mikrofon kapatıldı', 'error')
    }
  }, 250)
}

/** Başlat/durdur istekleri sırayla işlenir; en son istenen durum geçerli olur. */
let wanted: { vk: number } | null = null
let queue: Promise<void> = Promise.resolve()

function closeGate() {
  clearTimeout(releaseTimer)
  ptt.pressed = false
  ptt.open = false
}

export function startPtt(vk: number): Promise<void> {
  wanted = { vk }
  queue = queue.then(async () => {
    const w = wanted
    if (!w) return // bu arada durdurma istendi
    try {
      const down = await call<boolean>('ptt_start', { vk: w.vk })
      if (wanted !== w) return // bekleme sırasında durdurulduysa sıradaki adım kapatır
      lastEventAt = Date.now()
      ptt.running = true
      ptt.lost = false
      setPressed(down)
    } catch (e) {
      log(`Bas-konuş başlatılamadı: ${errText(e)}`, 'error')
    }
  })
  return queue
}

export function stopPtt(): Promise<void> {
  wanted = null
  // Kapı hemen kapanır; Rust tarafındaki yoklama sırayla durdurulur.
  ptt.running = false
  closeGate()
  queue = queue.then(async () => {
    if (wanted) return
    await call('ptt_stop').catch(() => undefined)
  })
  return queue
}

/** Klavye/fare olayından Windows sanal tuş kodu ve görünen ad. */
export function keyFromEvent(e: KeyboardEvent): { vk: number; name: string } | null {
  const vk = e.keyCode // Windows'ta keyCode sanal tuş koduyla aynıdır
  if (vk < 0x03 || vk > 0xfe) return null
  const name = e.key.length === 1 ? e.key.toUpperCase() : e.code.replace(/^Key|^Digit/, '')
  return { vk, name }
}

export function keyFromMouse(e: MouseEvent): { vk: number; name: string } | null {
  switch (e.button) {
    case 1:
      return { vk: 0x04, name: 'Fare orta tuş' }
    case 3:
      return { vk: 0x05, name: 'Fare yan tuşu 1' }
    case 4:
      return { vk: 0x06, name: 'Fare yan tuşu 2' }
    default:
      return null // sol/sağ tık bas-konuş olamaz
  }
}
