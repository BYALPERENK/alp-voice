import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, VAD_DEFAULT_DB, VAD_MAX_DB, VAD_MIN_DB, validateSettings } from './settings.svelte'

describe('ayarlar: gürültü bastırma', () => {
  it('varsayılan yapay zekâ', () => {
    expect(DEFAULT_SETTINGS.noise).toBe('ai')
    expect(validateSettings({}).noise).toBe('ai')
  })

  it('0.1.2 deneme sürümündeki model adları yapay zekâ moduna çevrilir', () => {
    expect(validateSettings({ noise: 'rnnoise' }).noise).toBe('ai')
    expect(validateSettings({ noise: 'gtcrn' }).noise).toBe('ai')
  })

  it('geçerli değerler korunur, geçersiz değer varsayılana döner', () => {
    expect(validateSettings({ noise: 'off' }).noise).toBe('off')
    expect(validateSettings({ noise: 'webrtc' }).noise).toBe('webrtc')
    expect(validateSettings({ noise: 'krisp' }).noise).toBe('ai')
    expect(validateSettings({ noise: 5 }).noise).toBe('ai')
  })
})

describe('ayarlar: ses algılama', () => {
  it('konuşma modu ve eşik doğrulanır', () => {
    expect(validateSettings({ mode: 'vad' }).mode).toBe('vad')
    expect(validateSettings({ mode: 'bas' }).mode).toBe('open')
    expect(validateSettings({}).vad.thresholdDb).toBe(VAD_DEFAULT_DB)
    expect(validateSettings({ vad: { thresholdDb: -33.4 } }).vad.thresholdDb).toBe(-33)
    expect(validateSettings({ vad: { thresholdDb: -500 } }).vad.thresholdDb).toBe(VAD_MIN_DB)
    expect(validateSettings({ vad: { thresholdDb: 20 } }).vad.thresholdDb).toBe(VAD_MAX_DB)
    expect(validateSettings({ vad: { thresholdDb: 'x' } }).vad.thresholdDb).toBe(VAD_DEFAULT_DB)
    expect(validateSettings({ vad: null }).vad.thresholdDb).toBe(VAD_DEFAULT_DB)
  })

  it('yavaş ekran yakalama yalnızca açıkça yazılmışsa açık', () => {
    expect(validateSettings({}).screen.slow).toBe(false)
    expect(validateSettings({ screen: { slow: 'true' } }).screen.slow).toBe(false)
    expect(validateSettings({ screen: { slow: true } }).screen).toEqual({ hardware: null, slow: true })
  })
})
