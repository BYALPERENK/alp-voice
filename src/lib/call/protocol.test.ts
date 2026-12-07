import { describe, expect, it } from 'vitest'
import { MAX_CONTROL_BYTES, RateLimiter, encodeControl, parseControl, type ControlMessage } from './protocol'

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n'

describe('kontrol mesajları', () => {
  it('geçerli mesajlar gidiş-dönüş', () => {
    const all: ControlMessage[] = [
      { type: 'hello', nick: 'Alp' },
      { type: 'welcome', you: 3, host: 1, epoch: 1, members: [{ id: 1, nick: 'Alp' }, { id: 3, nick: 'Can' }] },
      { type: 'members', host: 1, epoch: 2, members: [{ id: 1, nick: 'Alp' }] },
      { type: 'signal', to: 3, from: 0, kind: 'offer', sdp: SDP, att: '0a1b2c3d' },
      { type: 'signal', to: 3, from: 2, kind: 'answer', sdp: SDP, att: '0a1b2c3d' },
      { type: 'state', muted: true, deafened: false },
      { type: 'links', ok: [1, 2] },
      { type: 'kick', id: 4, epoch: 1 },
      { type: 'bye' },
      { type: 'room-closed', epoch: 1 },
      { type: 'host-transfer', epoch: 1 },
      { type: 'host-accept', epoch: 1 },
      { type: 'host-changed', host: 2, epoch: 2, next: 5 },
    ]
    for (const m of all) expect(parseControl(encodeControl(m))).toEqual(m)
  })

  it('biçimsiz mesajlar null', () => {
    expect(parseControl('{bozuk')).toBeNull()
    expect(parseControl('[1]')).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'lock' }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'state', muted: 'evet', deafened: false }))).toBeNull()
    // Gürültü modu isteğe bağlı; tanınmayan değer mesajı bozmaz, yalnızca yok sayılır.
    expect(parseControl(JSON.stringify({ type: 'state', muted: false, deafened: false, noise: 'ai' }))).toEqual({ type: 'state', muted: false, deafened: false, noise: 'ai' })
    expect(parseControl(JSON.stringify({ type: 'state', muted: false, deafened: false, noise: 'gelecek' }))).toEqual({ type: 'state', muted: false, deafened: false })
    expect(parseControl(JSON.stringify({ type: 'state', muted: false, deafened: false, noise: 3 }))).toEqual({ type: 'state', muted: false, deafened: false })
    expect(parseControl(JSON.stringify({ type: 'kick', id: 0, epoch: 1 }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'kick', id: 1.5, epoch: 1 }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'signal', to: 2, from: 0, kind: 'offer', sdp: '<x>', att: '0a1b2c3d' }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'signal', to: 2, from: 0, kind: 'pranswer', sdp: SDP, att: '0a1b2c3d' }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'signal', to: 2, from: 0, kind: 'offer', sdp: SDP, att: 'xyz' }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'host-changed', host: 2, epoch: 2 }))).toBeNull()
    expect(parseControl(new ArrayBuffer(4))).toBeNull()
  })

  it('üye listesi: yinelenen kimlik, 8 kişiden fazlası, host/sen listede yoksa reddedilir', () => {
    const m = (ids: number[]) => ids.map((id) => ({ id, nick: `u${id}` }))
    expect(parseControl(JSON.stringify({ type: 'members', host: 1, epoch: 1, members: m([1, 1]) }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'members', host: 1, epoch: 1, members: m([1, 2, 3, 4, 5, 6, 7, 8, 9]) }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'members', host: 9, epoch: 1, members: m([1, 2]) }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'welcome', you: 5, host: 1, epoch: 1, members: m([1, 2]) }))).toBeNull()
  })

  it('boyut sınırları: sinyal dışındaki büyük mesaj reddedilir, sinyal büyük olabilir', () => {
    const bigNick = { type: 'hello', nick: 'x'.repeat(200), pad: 'y'.repeat(MAX_CONTROL_BYTES) }
    expect(parseControl(JSON.stringify(bigNick))).toBeNull()
    const bigSignal = { type: 'signal', to: 2, from: 0, kind: 'offer', sdp: SDP + 'a=x\r\n'.repeat(2000), att: '0a1b2c3d' }
    expect(parseControl(JSON.stringify(bigSignal))).not.toBeNull()
    const hugeSignal = { type: 'signal', to: 2, from: 0, kind: 'offer', sdp: SDP + 'a=x\r\n'.repeat(20000), att: '0a1b2c3d' }
    expect(parseControl(JSON.stringify(hugeSignal))).toBeNull()
  })

  it('takma adlar temizlenir', () => {
    expect(parseControl(JSON.stringify({ type: 'hello', nick: 'A‮b\u0000' }))).toEqual({ type: 'hello', nick: 'Ab' })
    const w = parseControl(JSON.stringify({ type: 'members', host: 1, epoch: 1, members: [{ id: 1, nick: 'X​y' }] }))
    expect(w).toEqual({ type: 'members', host: 1, epoch: 1, members: [{ id: 1, nick: 'Xy' }] })
  })
})

describe('hız sınırı', () => {
  it('ani patlamadan sonra fazlası düşer', () => {
    const r = new RateLimiter(10, 5)
    const results = Array.from({ length: 8 }, () => r.allow())
    expect(results.filter(Boolean).length).toBe(5)
  })
})
