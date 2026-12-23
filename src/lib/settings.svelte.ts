// Kullanıcı ayarları: veri klasöründeki settings.json (docs/MIMARI.md §12.1).
// Dosyadan gelen içerik güvenilmez kabul edilir; her alan doğrulanır, geçersizse varsayılan kullanılır.

import { sanitizeNick } from './invite/codec'
import { errText, log } from './log.svelte'
import { call } from './platform'
import type { JoinMode } from './account/types'
import { parseHwResult, type HwResult } from './screen/hw-test'

/** Konuşma modu: açık mikrofon, ses algılama (konuşunca açılır) ya da bas-konuş */
export type TalkMode = 'open' | 'vad' | 'ptt'

/** Ses algılama eşiği sınırları ve varsayılanı (dBFS; gürültü bastırma sonrası seviye) */
export const VAD_MIN_DB = -80
export const VAD_MAX_DB = 0
export const VAD_DEFAULT_DB = -50
export type PlaybackMode = 'element' | 'webaudio'
/**
 * Gürültü bastırma: kapalı, WebRTC yerleşik (klasik) ya da yapay zekâ (şu an GTCRN; model adı
 * ayara yazılmaz, model değişse de ayar geçerli kalır). docs/MIMARI.md §7.4
 */
export type NoiseMode = 'off' | 'webrtc' | 'ai'
export const NOISE_MODES: readonly NoiseMode[] = ['off', 'webrtc', 'ai']

function vadDb(x: unknown, d: number): number {
  return typeof x === 'number' && Number.isFinite(x) ? Math.min(VAD_MAX_DB, Math.max(VAD_MIN_DB, Math.round(x))) : d
}

/** Ayar dosyasındaki değer; 0.1.2 deneme sürümündeki model adları yapay zekâ moduna çevrilir. */
function noiseMode(x: unknown, d: NoiseMode): NoiseMode {
  if (x === 'rnnoise' || x === 'gtcrn') return 'ai'
  return NOISE_MODES.includes(x as NoiseMode) ? (x as NoiseMode) : d
}

export interface DeviceChoice {
  id: string
  label: string
}

export interface Settings {
  v: 1
  nick: string
  input: DeviceChoice
  output: DeviceChoice
  mode: TalkMode
  ptt: { vk: number; name: string }
  playback: PlaybackMode
  noise: NoiseMode
  vad: { thresholdDb: number }
  /** İsteğe bağlı üyelik: "Sunucuya bağlan" (kapalıysa çevrimdışı görünür) ve odama tek tıkla
   * katılma kipi (kapalıda oda arkadaşlara gösterilmez). docs/UYELIK.md §6.1, §7 */
  account: { connect: boolean; joinMode: JoinMode }
  /** Ekran paylaşımı: donanım testinin sonucu (bilgisayar başına bir kez, docs/EKRAN.md §5.3) */
  screen: { hardware: HwResult | null; /** Hızlı yakalama çalışmadı; Rust açılışta okur (lib.rs) */ slow: boolean }
}

export const DEFAULT_SETTINGS: Settings = {
  v: 1,
  nick: '',
  input: { id: 'default', label: '' },
  output: { id: 'default', label: '' },
  mode: 'open',
  ptt: { vk: 0x05, name: 'Fare yan tuşu 1' },
  playback: 'element',
  // Dinleme testinde en iyi bulunan (2026-12-06): yapay zekâ (GTCRN)
  noise: 'ai',
  vad: { thresholdDb: VAD_DEFAULT_DB },
  // Kullanıcı kararı (2026-12-21): arkadaşlar doğrudan katılabilir.
  account: { connect: true, joinMode: 'open' },
  screen: { hardware: null, slow: false },
}

const str = (x: unknown, max: number): string | null => (typeof x === 'string' && x.length <= max ? x : null)

function device(x: unknown): DeviceChoice {
  if (typeof x !== 'object' || x === null) return { id: 'default', label: '' }
  const o = x as Record<string, unknown>
  return { id: str(o.id, 256) ?? 'default', label: str(o.label, 256) ?? '' }
}

function accountSettings(x: unknown): Settings['account'] {
  const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {}
  const m = o.joinMode
  return { connect: o.connect !== false, joinMode: m === 'ask' || m === 'closed' ? m : 'open' }
}

function screenSettings(x: unknown): Settings['screen'] {
  const o = typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {}
  return { hardware: parseHwResult(o.hardware), slow: o.slow === true }
}

export function validateSettings(x: unknown): Settings {
  const d = structuredClone(DEFAULT_SETTINGS)
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return d
  const o = x as Record<string, unknown>
  const nick = str(o.nick, 256)
  const ptt = typeof o.ptt === 'object' && o.ptt !== null ? (o.ptt as Record<string, unknown>) : {}
  const vk = typeof ptt.vk === 'number' && Number.isInteger(ptt.vk) && ptt.vk >= 0x03 && ptt.vk <= 0xfe ? ptt.vk : d.ptt.vk
  return {
    v: 1,
    nick: nick !== null ? sanitizeNick(nick) : d.nick,
    input: device(o.input),
    output: device(o.output),
    mode: o.mode === 'ptt' || o.mode === 'vad' ? o.mode : 'open',
    ptt: { vk, name: str(ptt.name, 64) ?? d.ptt.name },
    playback: o.playback === 'webaudio' ? 'webaudio' : 'element',
    noise: noiseMode(o.noise, d.noise),
    vad: { thresholdDb: vadDb((o.vad as Record<string, unknown> | undefined)?.thresholdDb, d.vad.thresholdDb) },
    account: accountSettings(o.account),
    screen: screenSettings(o.screen),
  }
}

export const settings = $state<Settings>(structuredClone(DEFAULT_SETTINGS))
export const settingsMeta = $state({ loaded: false, persistent: true })

export async function loadSettings(): Promise<void> {
  try {
    const raw = await call<unknown>('settings_load')
    Object.assign(settings, validateSettings(raw))
  } catch (e) {
    log(`Ayarlar okunamadı: ${errText(e)}`, 'warn')
  }
  settingsMeta.loaded = true
}

let timer: ReturnType<typeof setTimeout> | undefined

/** Değişiklikleri kısa bir gecikmeyle kaydeder (ardışık değişiklikler tek yazmaya iner). */
export function saveSettingsSoon(): void {
  if (!settingsMeta.loaded) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    call<boolean>('settings_save', { value: $state.snapshot(settings) })
      .then((saved) => (settingsMeta.persistent = saved))
      .catch((e) => log(`Ayarlar kaydedilemedi: ${errText(e)}`, 'warn'))
  }, 400)
}
