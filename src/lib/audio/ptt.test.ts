import { describe, expect, it } from 'vitest'
import { keyName } from './ptt.svelte'

describe('bas-konuş tuş adı', () => {
  it('görünmeyen ve özel tuşlar Türkçe adla', () => {
    expect(keyName({ key: ' ', code: 'Space' })).toBe('Boşluk')
    expect(keyName({ key: 'Shift', code: 'ShiftLeft' })).toBe('Sol Shift')
    expect(keyName({ key: 'ArrowUp', code: 'ArrowUp' })).toBe('Yukarı ok')
    expect(keyName({ key: 'AltGraph', code: 'AltRight' })).toBe('Alt Gr')
    expect(keyName({ key: '5', code: 'Numpad5' })).toBe('Numpad 5')
    expect(keyName({ key: 'F9', code: 'F9' })).toBe('F9')
  })

  it('yazılan karakter klavyedeki gibi, Türkçe büyük harfle', () => {
    expect(keyName({ key: 'v', code: 'KeyV' })).toBe('V')
    expect(keyName({ key: 'i', code: 'Quote' })).toBe('İ')
    expect(keyName({ key: 'ö', code: 'Comma' })).toBe('Ö')
    expect(keyName({ key: '"', code: 'Backquote' })).toBe('"')
  })

  it('bilinmeyen tuşta boş ad yok', () => {
    expect(keyName({ key: 'Unidentified', code: 'IntlRo' })).toBe('IntlRo')
    expect(keyName({ key: 'Dead', code: '' })).toBe('Dead')
  })
})
