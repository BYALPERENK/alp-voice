// Ses cihazları: listeleme, kayıtlı seçimin çözülmesi, takılıp çıkarılma (docs/MIMARI.md §7.3).

import { log } from '../log.svelte'
import { settings, saveSettingsSoon, type DeviceChoice } from '../settings.svelte'

export const devices = $state({
  inputs: [] as MediaDeviceInfo[],
  outputs: [] as MediaDeviceInfo[],
  /** Kayıtlı çıkış cihazı şu an takılı değil: çalma duraklatılır, hoparlöre geçilmez. */
  outputMissing: false,
  /** Kayıtlı mikrofon şu an takılı değil. */
  inputMissing: false,
  permission: 'unknown' as 'unknown' | 'granted' | 'denied',
})

/**
 * Kayıtlı seçimi güncel listeye eşler. `deviceId` profile özel olduğundan profil
 * sıfırlanırsa değişir; bu durumda cihaz adına göre eşleştirilir.
 */
function resolve(choice: DeviceChoice, list: MediaDeviceInfo[]): { id: string; missing: boolean } {
  if (choice.id === 'default' || list.length === 0) return { id: 'default', missing: false }
  if (list.some((d) => d.deviceId === choice.id)) return { id: choice.id, missing: false }
  const byLabel = choice.label ? list.find((d) => d.label === choice.label) : undefined
  if (byLabel) return { id: byLabel.deviceId, missing: false }
  return { id: choice.id, missing: true }
}

export async function refreshDevices(): Promise<void> {
  const list = await navigator.mediaDevices.enumerateDevices()
  devices.inputs = list.filter((d) => d.kind === 'audioinput')
  devices.outputs = list.filter((d) => d.kind === 'audiooutput')

  const inp = resolve(settings.input, devices.inputs)
  const out = resolve(settings.output, devices.outputs)
  if (inp.id !== settings.input.id && !inp.missing) {
    settings.input.id = inp.id
    saveSettingsSoon()
  }
  if (out.id !== settings.output.id && !out.missing) {
    settings.output.id = out.id
    saveSettingsSoon()
  }
  if (out.missing !== devices.outputMissing) {
    devices.outputMissing = out.missing
    log(
      out.missing
        ? `Çıkış cihazı yok (${settings.output.label || settings.output.id}): ses duraklatıldı`
        : 'Çıkış cihazı geri geldi',
      out.missing ? 'warn' : 'info',
    )
  }
  if (inp.missing !== devices.inputMissing) {
    devices.inputMissing = inp.missing
    log(inp.missing ? `Mikrofon yok (${settings.input.label || settings.input.id})` : 'Mikrofon geri geldi', inp.missing ? 'warn' : 'info')
  }
}

/** Mikrofon iznini ister (WebView2'de uygulama kendi kaynağına sorulmadan verir) ve listeyi yeniler. */
export async function initDevices(): Promise<void> {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    s.getTracks().forEach((t) => t.stop())
    devices.permission = 'granted'
  } catch (e) {
    devices.permission = 'denied'
    log(`Mikrofon izni alınamadı: ${e instanceof Error ? e.name : e}`, 'error')
  }
  await refreshDevices()
  navigator.mediaDevices.addEventListener('devicechange', () => {
    log('Ses cihazı listesi değişti')
    void refreshDevices()
  })
}

export function chooseInput(id: string): void {
  const d = devices.inputs.find((x) => x.deviceId === id)
  settings.input = { id, label: d?.label ?? '' }
  devices.inputMissing = false
  saveSettingsSoon()
}

export function chooseOutput(id: string): void {
  const d = devices.outputs.find((x) => x.deviceId === id)
  settings.output = { id, label: d?.label ?? '' }
  devices.outputMissing = false
  saveSettingsSoon()
}

export function deviceLabel(list: MediaDeviceInfo[], id: string): string {
  const d = list.find((x) => x.deviceId === id)
  if (d?.label) return d.label.replace(/^Default - |^Varsayılan - /, '')
  return id === 'default' ? 'Varsayılan' : 'Bilinmeyen cihaz'
}

/** Mikrofon hatalarını kullanıcıya anlaşılır dille açıklar. */
export function micErrorText(e: unknown): string {
  const name = e instanceof Error ? e.name : ''
  switch (name) {
    case 'NotAllowedError':
      return 'Mikrofona erişim engellendi. Windows Ayarları → Gizlilik ve güvenlik → Mikrofon bölümünde masaüstü uygulamalarına izin ver; antivirüs programın da engelliyor olabilir.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Seçili mikrofon bulunamadı. Ayarlar → Ses bölümünden başka bir mikrofon seç.'
    case 'NotReadableError':
      return 'Mikrofon açılamadı; başka bir uygulama kullanıyor olabilir.'
    default:
      return `Mikrofon açılamadı (${name || 'bilinmeyen hata'}).`
  }
}
