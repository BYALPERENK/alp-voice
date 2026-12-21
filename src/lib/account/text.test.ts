import { describe, expect, it } from 'vitest'
import { dateText, errorDetail, errorText, friendStatus, leftText, serverErrorText, shortId, statusText, statusTone } from './text'
import type { AccountError, Friend, ServerError, Status } from './types'

const friend = (extra: Partial<Friend> = {}): Friend => ({
  account: 'A'.repeat(43),
  nick: 'Mert',
  verified: true,
  confirmed: true,
  generation: 1,
  mutual: true,
  online: false,
  room: null,
  gone: false,
  conflict: false,
  ...extra,
})

describe('hesap metinleri', () => {
  it('her hata kodunun kendi metni var; ayrıntı kullanıcıya gösterilmez', () => {
    const errors: AccountError[] = [
      { code: 'no-account' },
      { code: 'account-exists' },
      { code: 'locked', lock: { kind: 'temporary-data-dir' } },
      { code: 'locked', lock: { kind: 'unreadable', detail: 'C:\\gizli\\yol' } },
      { code: 'bad-code', reason: 'checksum' },
      { code: 'wrong-kind', kind: 'recovery' },
      { code: 'wrong-server' },
      { code: 'own-code' },
      { code: 'wrong-account' },
      { code: 'nick' },
      { code: 'busy' },
      { code: 'not-found' },
      { code: 'not-connected' },
      { code: 'unknown' },
      { code: 'rejected', error: 'invite-used' },
      { code: 'network', detail: 'tls: certificate expired' },
      { code: 'store', detail: 'disk full' },
      { code: 'internal', detail: 'x' },
      { code: 'bad-input', detail: 'y' },
    ]
    const texts = errors.map((e) => errorText(e))
    for (const t of texts) expect(t.length).toBeGreaterThan(5)
    expect(texts.join(' ')).not.toMatch(/gizli|certificate|disk full/)
    expect(errorDetail({ code: 'network', detail: 'tls' })).toBe('network: tls')
    expect(errorDetail({ code: 'busy' })).toBe('busy')
  })

  it('sunucu hataları', () => {
    const codes: ServerError[] = ['invite-invalid', 'invite-expired', 'invite-used', 'no-rights', 'limit', 'rate-limited', 'internal']
    const texts = codes.map(serverErrorText)
    expect(new Set(texts).size).toBe(texts.length)
  })

  it('durum ve renk', () => {
    const cases: [Status, string][] = [
      [{ kind: 'online' }, 'ok'],
      [{ kind: 'off' }, 'idle'],
      [{ kind: 'connecting' }, 'idle'],
      [{ kind: 'waiting', retryInMs: 1000, reason: 'dns' }, 'warn'],
      [{ kind: 'stopped', stop: { kind: 'busy' } }, 'bad'],
    ]
    for (const [s, tone] of cases) {
      expect(statusTone(s)).toBe(tone)
      expect(statusText(s).length).toBeGreaterThan(3)
    }
    expect(statusText({ kind: 'stopped', stop: { kind: 'register-failed', error: 'invite-expired' } })).toContain('süresi dolmuş')
    expect(statusText({ kind: 'stopped', stop: { kind: 'replaced', reason: 'deleted' } })).toContain('silindi')
  })

  it('arkadaş durumu öncelik sırasıyla', () => {
    expect(friendStatus(friend({ conflict: true, room: { count: 2, mode: 'open' } }))).toBe('anahtar uyuşmuyor')
    expect(friendStatus(friend({ gone: true }))).toBe('hesabı silinmiş')
    expect(friendStatus(friend({ confirmed: false }))).toBe('onayını bekliyor')
    expect(friendStatus(friend({ mutual: false }))).toBe('onun onayı bekleniyor')
    expect(friendStatus(friend({ online: true, room: { count: 3, mode: 'ask' } }))).toBe('odada 3/8')
    expect(friendStatus(friend({ online: true }))).toBe('çevrimiçi')
    expect(friendStatus(friend())).toBe('çevrimdışı')
  })

  it('kısa kimlik, tarih, kalan süre', () => {
    expect(shortId('AbCd1234_-xyz')).toBe('AbCd-1234')
    expect(shortId('Ab')).toBe('Ab')
    expect(dateText(1_700_000_000)).toMatch(/2023/)
    const now = 1_000_000_000_000
    expect(leftText(now / 1000 - 1, now)).toBe('süresi doldu')
    expect(leftText(now / 1000 + 3 * 86400 + 5, now)).toBe('3 gün')
    expect(leftText(now / 1000 + 5 * 3600, now)).toBe('5 saat')
    expect(leftText(now / 1000 + 600, now)).toBe('10 dakika')
    expect(leftText(now / 1000 + 30, now)).toBe('az kaldı')
  })
})
