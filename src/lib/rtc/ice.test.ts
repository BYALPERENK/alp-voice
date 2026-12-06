import { describe, expect, it } from 'vitest'
import { summarizeCandidates, type GatheredCandidate } from './ice'

const c = (type: string, address: string, port: number, extra: Partial<GatheredCandidate> = {}): GatheredCandidate => ({
  type,
  protocol: 'udp',
  address,
  port,
  relatedAddress: null,
  relatedPort: null,
  url: null,
  ...extra,
})

const host = c('host', 'abc.local', 50000)

describe('summarizeCandidates', () => {
  it('dış adres yoksa no-srflx', () => {
    expect(summarizeCandidates([host]).verdict).toBe('no-srflx')
  })

  it('taban gizli, her ailede tek dış adres ve STUN hatası yok: ok (WebView2 158)', () => {
    const s = summarizeCandidates([host, c('srflx', '203.0.113.5', 40000), c('srflx', '2001:db8::5', 40001)], [], 2)
    expect(s.verdict).toBe('ok')
    expect(s.families).toBe('IPv4 1, IPv6 1')
  })

  it('bir STUN sunucusu hata verdiyse karşılaştırılamaz: unknown', () => {
    const s = summarizeCandidates([host, c('srflx', '203.0.113.5', 40000)], [{ url: 'stun:x:1', code: 701, family: null }], 2)
    expect(s.verdict).toBe('unknown')
  })

  it('başka ailedeki STUN hatası sonucu etkilemez', () => {
    const s = summarizeCandidates([host, c('srflx', '203.0.113.5', 40000)], [{ url: 'stun:x:1', code: 701, family: 6 }], 2)
    expect(s.verdict).toBe('ok')
  })

  it('aynı ailede iki farklı dış port: unknown (simetrik NAT ya da iki bağdaştırıcı)', () => {
    const s = summarizeCandidates([host, c('srflx', '203.0.113.5', 40000), c('srflx', '203.0.113.5', 40002)], [], 2)
    expect(s.verdict).toBe('unknown')
  })

  it('taban ve sunucu bildirildiyse iki sunucuya farklı port: symmetric', () => {
    const base = { relatedAddress: '192.168.1.2', relatedPort: 5000 }
    const s = summarizeCandidates(
      [c('srflx', '203.0.113.5', 40000, { ...base, url: 'stun:a:1' }), c('srflx', '203.0.113.5', 40002, { ...base, url: 'stun:b:1' })],
      [],
      2,
    )
    expect(s.verdict).toBe('symmetric')
  })

  it('tek STUN sunucusu yapılandırılmışsa karşılaştırma yok: unknown', () => {
    expect(summarizeCandidates([host, c('srflx', '203.0.113.5', 40000)], [], 1).verdict).toBe('unknown')
  })
})
