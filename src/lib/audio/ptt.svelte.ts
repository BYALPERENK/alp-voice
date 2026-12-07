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

/** Harf/rakam dışı tuşların Türkçe adları (`KeyboardEvent.code` → ad) */
const KEY_NAMES: Record<string, string> = {
  Space: 'Boşluk',
  ShiftLeft: 'Sol Shift',
  ShiftRight: 'Sağ Shift',
  ControlLeft: 'Sol Ctrl',
  ControlRight: 'Sağ Ctrl',
  AltLeft: 'Sol Alt',
  AltRight: 'Alt Gr',
  MetaLeft: 'Sol Windows',
  MetaRight: 'Sağ Windows',
  ContextMenu: 'Menü',
  CapsLock: 'Caps Lock',
  Tab: 'Tab',
  Enter: 'Enter',
  Backspace: 'Geri silme',
  Insert: 'Insert',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  ArrowUp: 'Yukarı ok',
  ArrowDown: 'Aşağı ok',
  ArrowLeft: 'Sol ok',
  ArrowRight: 'Sağ ok',
  NumLock: 'Num Lock',
  ScrollLock: 'Scroll Lock',
  Pause: 'Pause',
  PrintScreen: 'Print Screen',
  NumpadAdd: 'Numpad +',
  NumpadSubtract: 'Numpad −',
  NumpadMultiply: 'Numpad ×',
  NumpadDivide: 'Numpad /',
  NumpadDecimal: 'Numpad ,',
  NumpadEnter: 'Numpad Enter',
}

/** Bas-konuş tuşunun arayüzde görünen adı. */
export function keyName(e: Pick<KeyboardEvent, 'key' | 'code'>): string {
  if (KEY_NAMES[e.code]) return KEY_NAMES[e.code]
  const num = /^Numpad(\d)$/.exec(e.code)
  if (num) return `Numpad ${num[1]}`
  if (/^F\d{1,2}$/.test(e.code)) return e.code
  // Görünür tek karakter (harf, rakam, ö, ç, noktalama): klavyede yazanla aynı.
  if (e.key.length === 1 && e.key.trim()) return e.key.toLocaleUpperCase('tr-TR')
  return e.code.replace(/^Key|^Digit/, '') || e.key
}

/** Klavye/fare olayından Windows sanal tuş kodu ve görünen ad. */
export function keyFromEvent(e: KeyboardEvent): { vk: number; name: string } | null {
  const vk = e.keyCode // Windows'ta keyCode sanal tuş koduyla aynıdır
  if (vk < 0x03 || vk > 0xfe) return null
  return { vk, name: keyName(e) }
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
