import { describe, expect, it } from 'vitest'
import {
  CODE_PREFIX,
  InviteError,
  MAX_JSON_BYTES,
  cleanPastedCode,
  decodeInvite,
  encodeInvite,
  newInviteId,
  sanitizeNick,
  type InvitePayload,
} from './codec'
import { crc32Hex } from './crc32'

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n'.repeat(20)

function payload(over: Partial<InvitePayload> = {}): InvitePayload {
  return { v: 1, t: 'offer', id: newInviteId(), exp: Date.now() + 60_000, nick: 'Alp', sdp: SDP, ...over }
}

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toBeInstanceOf(InviteError)
  await expect(p).rejects.toMatchObject({ code })
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Elle kod üretir (bozuk içerikleri denemek için). */
async function rawCode(json: Uint8Array): Promise<string> {
  const stream = new Blob([json as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  const data = b64url(bytes)
  return `${CODE_PREFIX}.${data}.${crc32Hex(new TextEncoder().encode(data))}`
}

describe('crc32', () => {
  it('bilinen değer', () => {
    expect(crc32Hex(new TextEncoder().encode('123456789'))).toBe('cbf43926')
  })
})

describe('davet kodu', () => {
  it('gidiş-dönüş', async () => {
    const p = payload()
    const code = await encodeInvite(p)
    expect(code.startsWith('ALPV1.')).toBe(true)
    expect(code.split('.')).toHaveLength(3)
    expect(await decodeInvite(code)).toEqual(p)
  })

  it('yapıştırmada eklenen boşluk, satır sonu ve görünmez karakterleri tolere eder', async () => {
    const p = payload()
    const code = await encodeInvite(p)
    const messy = '  ' + code.slice(0, 10) + '​\n' + code.slice(10, 40) + '‮ \r\n' + code.slice(40) + '﻿ '
    expect(await decodeInvite(messy)).toEqual(p)
  })

  it('tek karakter değişince kontrol toplamı yakalar', async () => {
    const code = await encodeInvite(payload())
    const i = 20
    const flipped = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1)
    await expectCode(decodeInvite(flipped), 'checksum')
  })

  it('eksik kopyalanan kodu reddeder', async () => {
    const code = await encodeInvite(payload())
    // Ortası eksik kopyalanmış (ör. mesaj bölünmüş): kontrol toplamı tutmaz.
    const [pre, data, sum] = code.split('.')
    await expectCode(decodeInvite(`${pre}.${data.slice(0, data.length - 30)}.${sum}`), 'checksum')
    // Sonu eksik kopyalanmış: kontrol toplamı parçası yok.
    await expectCode(decodeInvite(code.slice(0, code.length - 30)), 'format')
    await expectCode(decodeInvite(code.split('.').slice(0, 2).join('.')), 'format')
  })

  it('boş, yabancı ve farklı sürüm kodlarını ayırt eder', async () => {
    await expectCode(decodeInvite('   \n'), 'empty')
    await expectCode(decodeInvite('merhaba dünya'), 'prefix')
    await expectCode(decodeInvite('ALPV2.abc.00000000'), 'version')
  })

  it('aşırı uzun yapıştırmayı açmadan reddeder', async () => {
    await expectCode(decodeInvite('A'.repeat(200_000)), 'too-large')
  })

  it('sıkıştırma bombasını açarken durdurur', async () => {
    const big = new TextEncoder().encode('{"x":"' + 'a'.repeat(MAX_JSON_BYTES * 4) + '"}')
    const code = await rawCode(big)
    expect(code.length).toBeLessThan(4000)
    await expectCode(decodeInvite(code), 'too-large')
  })

  it('bozuk sıkıştırılmış veriyi reddeder', async () => {
    const data = b64url(new TextEncoder().encode('bu deflate değil ama base64 geçerli'))
    const code = `${CODE_PREFIX}.${data}.${crc32Hex(new TextEncoder().encode(data))}`
    await expectCode(decodeInvite(code), 'corrupt')
  })

  it('geçersiz JSON ve şemayı reddeder', async () => {
    await expectCode(decodeInvite(await rawCode(new TextEncoder().encode('{bozuk'))), 'corrupt')
    const bad = (o: unknown) => rawCode(new TextEncoder().encode(JSON.stringify(o)))
    const ok = payload()
    await expectCode(decodeInvite(await bad([1, 2])), 'schema')
    await expectCode(decodeInvite(await bad({ ...ok, v: 2 })), 'version')
    await expectCode(decodeInvite(await bad({ ...ok, t: 'kick' })), 'schema')
    await expectCode(decodeInvite(await bad({ ...ok, id: 'xyz' })), 'schema')
    await expectCode(decodeInvite(await bad({ ...ok, exp: '1' })), 'schema')
    await expectCode(decodeInvite(await bad({ ...ok, sdp: '<script>' })), 'schema')
    await expectCode(decodeInvite(await bad({ ...ok, nick: 5 })), 'schema')
  })

  it('bilinmeyen alanları ve __proto__ anahtarını taşımaz', async () => {
    const ok = payload()
    const json = JSON.stringify(ok).replace(/^\{/, '{"__proto__":{"polluted":1},"extra":"x",')
    const out = await decodeInvite(await rawCode(new TextEncoder().encode(json)))
    expect(Object.keys(out).sort()).toEqual(['exp', 'id', 'nick', 'sdp', 't', 'v'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('takma ad', () => {
  it('kontrol, bidi ve sıfır genişlikli karakterleri temizler, uzunluğu sınırlar', () => {
    expect(sanitizeNick('  Al‮p​\n  Kaban\u0007 ')).toBe('Alp Kaban')
    expect(Array.from(sanitizeNick('ğ'.repeat(100)))).toHaveLength(32)
    expect(sanitizeNick('😀'.repeat(40))).toBe('😀'.repeat(32))
    // Kesme sonda boşluk bırakmaz (Rust nick::normalize ile aynı).
    expect(sanitizeNick('a'.repeat(31) + ' b')).toBe('a'.repeat(31))
  })

  it('kod içindeki takma ad da temizlenir', async () => {
    const out = await decodeInvite(await encodeInvite(payload({ nick: 'A‮b' })))
    expect(out.nick).toBe('Ab')
  })
})

describe('temizlik', () => {
  it('cleanPastedCode yalnızca görünmezleri atar', () => {
    expect(cleanPastedCode('AB C\tD')).toBe('ABCD')
  })
})
