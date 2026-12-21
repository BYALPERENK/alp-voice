import { describe, expect, it } from 'vitest'
import { codeKind, wrongBoxText } from './codekind'
import { InviteError, decodeInvite } from './invite/codec'

describe('kod türü', () => {
  it('önekten tanınır (büyük/küçük harf ve görünmez karakterler önemsiz)', () => {
    expect(codeKind('ALPV1.abc.12345678')).toBe('room')
    expect(codeKind('  alpu1.xyz.00000000')).toBe('membership')
    expect(codeKind('\u200bALPA1.q.w')).toBe('friend')
    expect(codeKind('ALPK1.ses.ornek.com.ABCD-EFGH')).toBe('recovery')
    expect(codeKind('ALPK')).toBe('recovery')
    expect(codeKind('merhaba')).toBeNull()
    expect(codeKind('ALPX1.a.b')).toBeNull()
    expect(codeKind('ALPVOICE')).toBeNull()
  })

  it('yön metni hesap durumuna göre doğru yeri söyler', () => {
    for (const k of ['room', 'membership', 'friend', 'recovery'] as const) {
      expect(wrongBoxText(k, true).length).toBeGreaterThan(10)
      expect(wrongBoxText(k, false).length).toBeGreaterThan(10)
    }
    expect(wrongBoxText('membership', true)).toContain('zaten üyesin')
    expect(wrongBoxText('membership', false)).toContain('Üye ol')
    expect(wrongBoxText('friend', false)).toContain('Önce')
    expect(wrongBoxText('recovery', false)).toContain('Kurtarma kodum var')
  })

  it('oda kutusu üyelik kodlarını doğru yere yönlendirir', async () => {
    const cases: [string, string][] = [
      ['ALPU1.abc.12345678', 'membership-code'],
      ['ALPA1.abc.12345678', 'friend-code'],
      ['ALPK1.ses.ornek.com.AAAA-BBBB', 'recovery-code'],
    ]
    for (const [code, expected] of cases) {
      const e = await decodeInvite(code).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(InviteError)
      expect((e as InviteError).code).toBe(expected)
    }
  })
})
