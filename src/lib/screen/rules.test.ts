// Saf kurallar: mesaj biçimi, SDP denetimi, izleyen hesabı, paylaşım hakkı, kesme kuralları.
import { describe, expect, it } from 'vitest'
import { Inbound, encodeControl, parseControl, type ControlMessage } from '../call/protocol'
import { checkRemoteSdp } from '../rtc/sdp'
import { QUALITIES, ViewerCap, encoderChoices, planMbps, realMbps, viewerLimit, watchable, type Quality } from './budget'
import { Grant, LEASE_MS, LIVE_SILENCE_MS, RESERVE_MS } from './grant'
import { CUT_MS, HealthBoard, LOST_MS, SETTLE_MS, WARN_MS, type HealthAction } from './health'
import { MAX_SCREEN_SDP_CHARS, newToken } from './messages'
import { probeSdp, videoSdp } from './screen.fixtures'
import { checkProbeSdp, checkScreenSdp, withStartBitrate } from './sdp'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const C = 'c'.repeat(32)

describe('ekran mesajları', () => {
  const all: ControlMessage[] = [
    { type: 'state', muted: false, deafened: false, screen: 1 },
    { type: 'screen-ask', epoch: 1, sid: A },
    { type: 'screen-live', epoch: 1, sid: A },
    { type: 'screen-release', epoch: 1, sid: A },
    { type: 'screen-renew', epoch: 1, sid: A, n: B },
    { type: 'screen', epoch: 1, rev: 3, share: null },
    { type: 'screen', epoch: 1, rev: 4, share: { owner: 2, sid: A, phase: 'live' }, renewed: { n: B, members: [1, 2, 3] } },
    { type: 'screen-info', sid: A, codec: 'avc1.640034', height: 1080, fps: 30, cap: 4, used: 1, audio: true },
    { type: 'screen-probe', sid: A, att: B, step: 'sdp', kind: 'offer', sdp: probeSdp() },
    { type: 'screen-probe', sid: A, att: B, step: 'report', k: 3, bytes: 120_000, delay: 4 },
    { type: 'screen-probe', sid: A, att: B, step: 'end' },
    { type: 'screen-watch', sid: A, att: B },
    { type: 'screen-sdp', sid: A, att: B, kind: 'answer', sdp: videoSdp('answer') },
    { type: 'screen-flow', sid: A, att: B, state: 'queued' },
    { type: 'screen-health', sid: A, att: B, rx: 1, dec: 2, drop: 0, age: 33, buf: 50, vis: true },
    { type: 'screen-slow', sid: A, att: B, who: 'sharer' },
    { type: 'screen-stop', sid: A, att: B, why: 'renew' },
  ]

  it('geçerli mesajlar gidiş-dönüş, bilinmeyen alanlar atılır', () => {
    for (const m of all) {
      expect(parseControl(encodeControl(m)), m.type).toEqual(m)
      expect(parseControl(JSON.stringify({ ...m, fazla: 1 })), m.type).toEqual(m)
    }
  })

  it('her alan zorunludur ve biçimi denetlenir', () => {
    for (const m of all.slice(1)) {
      for (const k of Object.keys(m)) {
        if (k === 'type' || (m.type === 'screen' && k === 'renewed' && false)) continue
        for (const bad of m.type === 'screen' && k === 'renewed' ? [null, {}, { n: B }, { n: 'x', members: [1] }, { n: B, members: [0] }, { n: B, members: [1, 2, 3, 4, 5, 6, 7, 8, 9] }] : [undefined, -1, 1.5, 'x', {}, []]) {
          expect(parseControl(JSON.stringify({ ...m, [k]: bad })), `${m.type}.${k}=${JSON.stringify(bad)}`).toBeNull()
        }
      }
    }
    expect(parseControl(JSON.stringify({ type: 'screen', epoch: 1, rev: 1, share: { owner: 0, sid: A, phase: 'live' } }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'screen-info', sid: A, codec: 'avc1.640034', height: 1080, fps: 30, cap: 8, used: 1, audio: true }))).toBeNull()
    // Bozuk `screen` duyurusu durum mesajını geçersiz kılmaz.
    expect(parseControl(JSON.stringify({ type: 'state', muted: true, deafened: false, screen: 'x' }))).toEqual({ type: 'state', muted: true, deafened: false })
  })

  it('4 KB sınırından yalnızca SDP taşıyanlar muaftır, onların da sınırı vardır', () => {
    const big = videoSdp('offer', { extra: Array.from({ length: 60 }, () => 'a=x:' + 'y'.repeat(96)) })
    expect(big.length).toBeGreaterThan(4096)
    expect(parseControl(encodeControl({ type: 'screen-sdp', sid: A, att: B, kind: 'offer', sdp: big }))).not.toBeNull()
    expect(parseControl(JSON.stringify({ type: 'screen-watch', sid: A, att: B, pad: 'x'.repeat(5000) }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'screen-probe', sid: A, att: B, step: 'end', pad: 'x'.repeat(5000) }))).toBeNull()
    expect(parseControl(encodeControl({ type: 'screen-sdp', sid: A, att: B, kind: 'offer', sdp: 'v=0' + 'x'.repeat(MAX_SCREEN_SDP_CHARS) }))).toBeNull()
    expect(parseControl(JSON.stringify({ type: 'screen-sdp', sid: A, att: B, kind: 'offer', sdp: big, pad: 'x'.repeat(40_000) }))).toBeNull()
  })

  it('ekran mesajı seli oda mesajlarının hakkını tüketmez, büyük mesajların sınırı ayrıdır', () => {
    const l = new Inbound()
    const small = encodeControl({ type: 'screen-watch', sid: A, att: B })
    const large = encodeControl({ type: 'screen-sdp', sid: A, att: B, kind: 'offer', sdp: videoSdp('offer') })
    const n = (text: string, k: number) => Array.from({ length: k }, () => l.receive(text)).filter(Boolean).length
    expect(n(large, 100)).toBeLessThanOrEqual(9)
    expect(n(small, 100)).toBeLessThanOrEqual(85)
    expect(n(encodeControl({ type: 'bye' }), 30)).toBe(30)
    // Alan sırası farklı yazılmış bir ekran mesajı da kendi hakkından düşer.
    const odd = JSON.stringify({ sid: A, att: B, type: 'screen-watch' })
    const m = new Inbound()
    for (let i = 0; i < 90; i++) m.receive(odd)
    expect(m.receive(encodeControl({ type: 'bye' }))).toEqual({ type: 'bye' })
  })

  it('işaretler 128 bit ve tekildir', () => {
    expect(newToken()).toMatch(/^[0-9a-f]{32}$/)
    expect(newToken()).not.toBe(newToken())
  })
})

describe('görüntü SDP denetimi', () => {
  it('kendi biçimimiz kabul edilir', () => {
    expect(checkScreenSdp(videoSdp('offer'), 'offer')).toEqual({ audio: false })
    expect(checkScreenSdp(videoSdp('answer', { audio: true }), 'answer')).toEqual({ audio: true })
    expect(checkScreenSdp(videoSdp('offer', { profile: '4d0034' }), 'offer')).toEqual({ audio: false })
    expect(() => checkProbeSdp(probeSdp())).not.toThrow()
  })

  it('ses bağlantısının denetimi görüntüyü reddetmeyi sürdürür', () => {
    expect(() => checkRemoteSdp(videoSdp('offer', { audio: true }))).toThrow(/desteklenmeyen medya/)
  })

  it('Baseline profili ve başka biçimler reddedilir', () => {
    expect(() => checkScreenSdp(videoSdp('offer', { profile: '42e034' }), 'offer')).toThrow(/profil/)
    expect(() => checkScreenSdp(videoSdp('offer').replace(/;profile-level-id=\w+/, ''), 'offer')).toThrow(/profil/)
    expect(() => checkScreenSdp(videoSdp('offer').replace('H264/90000', 'VP8/90000'), 'offer')).toThrow(/görüntü biçimi/)
    expect(() => checkScreenSdp(videoSdp('offer').replace('102 103', '102 103 96'), 'offer')).toThrow(/tanımsız/)
    expect(() => checkScreenSdp(videoSdp('offer', { audio: true }).replace('opus', 'PCMU'), 'offer')).toThrow(/ses biçimi/)
  })

  it('yön, bölüm sayısı ve çoklu kodlama', () => {
    expect(() => checkScreenSdp(videoSdp('offer'), 'answer')).toThrow(/yön/)
    expect(() => checkScreenSdp(videoSdp('offer').replace('a=sendonly', 'a=sendrecv'), 'offer')).toThrow(/yön/)
    expect(() => checkScreenSdp(videoSdp('offer').replace('a=sendonly\r\n', ''), 'offer')).toThrow(/yön/)
    expect(() => checkScreenSdp(videoSdp('offer').replace('m=video 9', 'm=video 0'), 'offer')).toThrow(/reddedilmiş/)
    expect(() => checkScreenSdp(videoSdp('offer', { extra: ['a=simulcast:send 1;2'] }), 'offer')).toThrow(/çoklu/)
    expect(() => checkScreenSdp(videoSdp('offer', { extra: ['a=rid:1 send'] }), 'offer')).toThrow(/çoklu/)
    const video = videoSdp('offer').split('\r\n').slice(4, -1)
    expect(() => checkScreenSdp(videoSdp('offer', { extra: video }), 'offer')).toThrow(/bölümü sayısı/)
    const audio = videoSdp('offer', { audio: true })
    expect(() => checkScreenSdp(audio + audio.slice(audio.indexOf('m=audio')), 'offer')).toThrow(/ses bölümü/)
    expect(() => checkScreenSdp(videoSdp('offer') + 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n', 'offer')).toThrow(/medya/)
  })

  it('taşıma, port, yinelenen profil, yeniden gönderme eşi ve kullanılmayan biçim', () => {
    const bad = (a: string, b: string) => {
      const s = videoSdp('offer').replace(a, b)
      expect(s).not.toBe(videoSdp('offer'))
      expect(() => checkScreenSdp(s, 'offer'), b).toThrow()
    }
    bad('UDP/TLS/RTP/SAVPF', 'RTP/AVP')
    bad('m=video 9', 'm=video x')
    bad('m=video 9', 'm=video 70000')
    bad('m=video 9', 'm=video 00')
    bad('102 103', '102 102 103')
    bad('profile-level-id=640034', 'profile-level-id=640034=42e01f')
    bad('profile-level-id=640034', 'profile-level-id=640034;profile-level-id=42e01f')
    bad('apt=102', 'apt=99')
    bad('a=rtpmap:103', 'a=rtpmap:104 VP8/90000\r\na=rtpmap:103')
    bad('a=rtpmap:103', 'a=ssrc-group:SIM 1 2\r\na=rtpmap:103')
    expect(() => checkProbeSdp(probeSdp().replace('UDP/DTLS/SCTP', 'TCP/DTLS/SCTP'))).toThrow()
    expect(() => checkProbeSdp(probeSdp().replace('webrtc-datachannel', 'webrtc-datachannel 5'))).toThrow()
  })

  it('internet testi yalnızca veri kanalı taşır; güvenlik alanları zorunlu', () => {
    expect(() => checkProbeSdp(videoSdp('offer'))).toThrow()
    expect(() => checkProbeSdp(probeSdp() + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n')).toThrow()
    for (const f of ['a=fingerprint', 'a=ice-pwd', 'a=setup']) {
      const without = (s: string) => s.split('\r\n').filter((l) => !l.startsWith(f)).join('\r\n')
      expect(() => checkProbeSdp(without(probeSdp()))).toThrow()
      expect(() => checkScreenSdp(without(videoSdp('offer')), 'offer')).toThrow()
    }
  })

  it('başlangıç hızı yalnızca H.264 satırına yazılır, en düşük hız hiç yazılmaz', () => {
    const s = withStartBitrate(videoSdp('answer').replace('packetization-mode=1', 'packetization-mode=1;x-google-min-bitrate=9000'), 5000)
    expect(s).toMatch(/a=fmtp:102 [^\r\n]*profile-level-id=640034;x-google-start-bitrate=5000\r\n/)
    expect(s).toContain('a=fmtp:103 apt=102\r\n')
    expect(s).not.toContain('min-bitrate')
    expect(() => checkScreenSdp(s, 'answer')).not.toThrow()
    expect(() => withStartBitrate(videoSdp('answer'), NaN)).toThrow()
    // Ses bölümü aynı numarayı kullansa da yalnızca görüntü düzenlenir.
    const both = videoSdp('answer', { audio: true }).replace('SAVPF 111', 'SAVPF 102').replace('rtpmap:111 opus/48000/2', 'rtpmap:102 opus/48000/2\r\na=fmtp:102 minptime=10')
    const out = withStartBitrate(both, 5000)
    expect(out).toContain('profile-level-id=640034;x-google-start-bitrate=5000')
    expect(out).toContain('a=fmtp:102 minptime=10\r\n')
    const swapped = both.split('m=audio')
    const audioFirst = swapped[0].replace(/m=video[^]*/, '') + 'm=audio' + swapped[1] + swapped[0].slice(swapped[0].indexOf('m=video'))
    expect(withStartBitrate(audioFirst, 5000).match(/x-google-start-bitrate/g)).toHaveLength(1)
  })
})

describe('izleyen hesabı', () => {
  const q = (height: Quality['height'], fps: Quality['fps']): Quality => ({ height, fps })

  it('plandaki tablo (EKRAN §5.1)', () => {
    // [ayar, 20 Mbps, 28 Mbps]
    const table: [Quality, number, number][] = [
      [q(720, 15), 7, 7], [q(720, 30), 5, 7], [q(720, 60), 3, 4],
      [q(1080, 15), 5, 7], [q(1080, 30), 3, 4], [q(1080, 60), 2, 2],
      [q(1440, 15), 3, 4], [q(1440, 30), 1, 2], [q(1440, 60), 1, 1],
      [q(2160, 15), 1, 2], [q(2160, 30), 0, 1], [q(2160, 60), 0, 0],
    ]
    expect(table).toHaveLength(QUALITIES.length)
    for (const [k, at20, at28] of table) {
      expect(viewerLimit(20, k), JSON.stringify(k)).toEqual({ sure: at20, open: false })
      expect(viewerLimit(28, k), JSON.stringify(k)).toEqual({ sure: at28, open: at28 < 7 })
    }
  })

  it('sınır ölçülen hızın payı düşülmüş hâlini hiç aşmaz; hesap hızı gerçeğin üstündedir', () => {
    for (const k of QUALITIES) {
      expect(planMbps(k)).toBeGreaterThanOrEqual(realMbps(k) * 1.24)
      for (let m = 0; m <= 60; m += 0.7) {
        const { sure } = viewerLimit(m, k)
        expect(sure * planMbps(k)).toBeLessThanOrEqual(Math.max(0, m - 1))
        expect(sure).toBeLessThanOrEqual(7)
      }
    }
    expect(viewerLimit(NaN, q(720, 15))).toEqual({ sure: 0, open: false })
    expect(watchable(viewerLimit(27.9, q(2160, 60)))).toBe(false)
    expect(watchable(viewerLimit(100, q(2160, 60)))).toBe(true)
  })

  it('kodlayıcı sırası: ekran kartı High, Main, sonra işlemci; Baseline hiç yok', () => {
    for (const k of QUALITIES) {
      const c = encoderChoices(k)
      expect(c.every((x) => !/^avc1\.42/i.test(x.codec))).toBe(true)
      expect(c.slice(0, 2).map((x) => [x.codec, x.hardware])).toEqual([['avc1.640034', true], ['avc1.4d0034', true]])
      expect(c.some((x) => !x.hardware)).toBe(k.height <= 1080 && k.fps <= 30)
    }
    expect(encoderChoices(q(1440, 60))[0].declaredFps).toBe(30)
    expect(encoderChoices(q(1080, 60))[0].declaredFps).toBe(60)
  })

  describe('hesabın üstünü birer birer deneme', () => {
    const rtt = (ms: number) => new Map([[2, ms], [3, 20]])
    const run = (c: ViewerCap, from: number, ms: number, r: number, moving = true) => {
      for (let t = from; t <= from + ms; t += 250) {
        const out = c.tick(t, rtt(r), moving)
        if (out !== null) return { out, at: t - from }
      }
      return null
    }
    const start = (sure = 2) => {
      const c = new ViewerCap({ sure, open: true })
      for (let i = 1; i <= sure + 1; i++) c.added(10 + i, i)
      c.started(10 + sure + 1, 0, rtt(20))
      return c
    }

    it('kapalı sınır değişmez', () => {
      const c = new ViewerCap({ sure: 3, open: false })
      expect([c.cap(0), c.cap(3)]).toEqual([3, 3])
      c.added(9, 4)
      expect(c.trying).toBeNull()
    })
    it('deneme sürerken yer yok, 6 sn temizse bir yer daha açılır', () => {
      const c = start()
      expect(c.trying).toBe(13)
      expect(c.cap(3)).toBe(3)
      expect(run(c, 0, 5_500, 40)).toBeNull()
      expect(c.cap(3)).toBe(3)
      expect(run(c, 5_750, 1_000, 40)).toBeNull()
      expect(c.cap(3)).toBe(4)
    })
    it('ses gecikmesi 1 sn boyunca artarsa son eklenen çıkarılır ve sınır sabitlenir', () => {
      const c = start()
      const r = run(c, 0, 6_000, 50)
      expect(r?.out).toBe(13)
      expect(r!.at).toBeGreaterThanOrEqual(2_000) // ilk 1 sn sayılmaz + 1 sn sürmeli
      c.freeze(2)
      expect([c.cap(1), c.cap(2)]).toEqual([2, 2])
    })
    it('uzun takılmadan sonraki tek temiz ölçüm denemeyi geçirmez', () => {
      const c = start()
      c.tick(1_000, rtt(20), true)
      c.tick(60_000, rtt(20), true)
      expect(c.trying).toBe(13)
    })
    it('kısa sıçrama saymaz; duran ekranda deneme geçmiş sayılmaz', () => {
      const c = start()
      run(c, 0, 1_500, 20)
      run(c, 1_750, 500, 90)
      expect(run(c, 2_500, 1_000, 20)).toBeNull()
      const d = start()
      expect(run(d, 0, 60_000, 20, false)).toBeNull()
      expect(d.trying).toBe(13)
    })
    it('denenen kişi ayrılırsa deneme biter; sıfır güvenli kişiyle ilk izleyen denemedir', () => {
      const c = start(0)
      expect(c.trying).toBe(11)
      c.removed(11, 0)
      expect(c.trying).toBeNull()
      expect(c.cap(0)).toBe(1)
    })
    it('önceki biri ayrılınca denenen kişi güvenli sayıya düşerse deneme biter', () => {
      const c = start(2)
      c.removed(11, 2)
      expect(c.trying).toBeNull()
    })
    it('ölçüm yoksa deneme geçmez; yük yokken gecikme denenen kişiyi attırmaz', () => {
      const c = new ViewerCap({ sure: 0, open: true })
      c.added(11, 1)
      c.started(11, 0, new Map())
      expect(run(c, 0, 60_000, 20)).toBeNull()
      expect(c.trying).toBe(11)
      const d = start()
      expect(run(d, 0, 20_000, 200, false)).toBeNull()
      expect(d.trying).toBe(13)
    })
  })
})

describe('paylaşım hakkı (oda sahibi)', () => {
  it('aynı anda iki istek: ilki alır, ikincisi hiçbir şeyi değiştirmez', () => {
    const g = new Grant(4)
    g.ask(2, 4, A, 0)
    g.ask(3, 4, B, 0)
    expect(g.current).toEqual({ owner: 2, sid: A, phase: 'reserved' })
    expect(g.rev).toBe(1)
    g.ask(2, 4, A, 0) // yineleme
    expect(g.rev).toBe(1)
  })
  it('yalnızca hak sahibi, aynı dönemde ve aynı paylaşımla değiştirebilir', () => {
    const g = new Grant(4)
    g.ask(2, 3, A, 0) // eski dönem
    expect(g.current).toBeNull()
    g.ask(2, 4, A, 0)
    g.live(3, 4, A, 0)
    g.live(2, 4, B, 0)
    g.live(2, 3, A, 0)
    expect(g.current?.phase).toBe('reserved')
    expect(g.renew(2, 4, A, 0)).toBe(false) // henüz canlı değil
    g.live(2, 4, A, 0)
    expect(g.current?.phase).toBe('live')
    g.release(3, 4, A, 0)
    g.release(2, 4, B, 0)
    expect(g.current).not.toBeNull()
    expect(g.renew(3, 4, A, 0)).toBe(false)
    expect(g.renew(2, 4, A, 0)).toBe(true)
  })
  it('kullanılmayan hak ve susan paylaşım düşer; yenileme uzatır', () => {
    const g = new Grant(1)
    g.ask(2, 1, A, 0)
    g.tick(RESERVE_MS - 1)
    expect(g.current).not.toBeNull()
    g.tick(RESERVE_MS)
    expect(g.current).toBeNull()
    g.ask(2, 1, B, 0)
    g.live(2, 1, B, 0)
    g.renew(2, 1, B, 15_000)
    g.tick(LIVE_SILENCE_MS + 1)
    expect(g.current).not.toBeNull()
    g.tick(15_000 + LIVE_SILENCE_MS)
    expect(g.current).toBeNull()
  })
  it('biten paylaşım geciken istekle geri açılmaz; aynı kişinin yeni isteği eskisinin yerine geçer', () => {
    const g = new Grant(1)
    g.ask(2, 1, A, 0)
    g.release(2, 1, A, 0)
    g.ask(2, 1, A, 0)
    expect(g.current).toBeNull()
    g.ask(2, 1, B, 0)
    g.ask(2, 1, C, 0)
    expect(g.current?.sid).toBe(C)
    g.release(2, 1, B, 0) // eskisinin geç gelen bırakması
    expect(g.current?.sid).toBe(C)
  })
  it('süresi dolmuş hak, tick gecikse de geç gelen mesajla canlanmaz', () => {
    const g = new Grant(1)
    g.ask(2, 1, A, 0)
    g.live(2, 1, A, RESERVE_MS + 1)
    expect(g.current).toBeNull()
    g.ask(2, 1, B, 0)
    g.live(2, 1, B, 0)
    expect(g.renew(2, 1, B, LIVE_SILENCE_MS + 1)).toBe(false)
    expect(g.current).toBeNull()
  })
  it('habersiz bitirilen paylaşan hâlâ gönderebilirken başkasına hak verilmez', () => {
    const start = () => {
      const g = new Grant(1)
      g.ask(2, 1, A, 0)
      g.live(2, 1, A, 0)
      g.renew(2, 1, A, 5_000)
      g.forceEnd()
      g.ask(3, 1, B, 6_000)
      expect(g.current).toBeNull()
      return g
    }
    const g = start()
    g.tick(5_000 + LEASE_MS - 1)
    expect(g.current).toBeNull()
    g.tick(5_000 + LEASE_MS)
    expect(g.current).toMatchObject({ owner: 3, sid: B })
    // Eski paylaşan bıraktığını bildirirse beklenmez.
    const h = start()
    h.release(2, 1, A, 6_100)
    expect(h.current).toMatchObject({ owner: 3, sid: B })
    // Bekleyen vazgeçer ya da çıkarsa hak ona verilmez.
    const k = start()
    k.retain([1, 2])
    k.tick(60_000)
    expect(k.current).toBeNull()
  })
  it('üye çıkınca ya da sahip bitirince boşalır', () => {
    const g = new Grant(1)
    g.ask(2, 1, A, 0)
    g.retain([1, 2])
    expect(g.current).not.toBeNull()
    g.retain([1, 3])
    expect(g.current).toBeNull()
    g.ask(3, 1, B, 0)
    g.forceEnd()
    expect(g.current).toBeNull()
  })
})

describe('kesme kuralları', () => {
  /** Saniyelik benzetim: her izleyen için çözülen kare oranı, sıkışıklık ve ulaşan veri oranı. */
  type Line = { ratio?: number; congested?: boolean; rx?: number; buf?: number; vis?: boolean; silent?: boolean; age?: number }
  class Sim {
    b = new HealthBoard()
    t = 0
    fps = 30
    c = new Map<number, { dec: number; rx: number; src: number; sent: number }>()
    log: [number, HealthAction][] = []
    constructor(ids: number[]) {
      for (const id of ids) this.add(id)
    }
    add(id: number) {
      this.b.add(id, this.t)
      this.c.set(id, { dec: 0, rx: 0, src: 0, sent: 0 })
    }
    run(sec: number, lines: Record<number, Line> = {}) {
      for (let i = 0; i < sec; i++) {
        this.t += 1000
        for (const [id, c] of this.c) {
          const l = lines[id] ?? {}
          c.src += this.fps
          c.sent += 100_000
          c.dec += Math.floor(this.fps * (l.ratio ?? 1))
          c.rx += 100_000 * (l.rx ?? l.ratio ?? 1)
          this.b.sample(id, this.t, { src: c.src, sent: c.sent, congested: !!l.congested })
          if (!l.silent) this.b.report(id, this.t, { rx: c.rx, dec: c.dec, drop: 0, age: l.age ?? 0, buf: l.buf ?? 50, vis: l.vis ?? true })
        }
        for (const a of this.b.tick(this.t)) {
          this.log.push([this.t / 1000, a])
          if (a.do !== 'cut') continue
          this.c.delete(a.id)
          this.b.remove(a.id)
        }
      }
      return this
    }
    get kinds() {
      return this.log.map(([, a]) => ('id' in a ? `${a.do}:${a.id}` : a.do))
    }
    at(kind: string) {
      return this.log.find(([, a]) => a.do === kind)?.[0]
    }
  }

  it('sağlıklı izleyenler: hiçbir eylem', () => {
    expect(new Sim([1, 2, 3]).run(120).kinds).toEqual([])
  })
  it('tek kötü izleyen: 8 sn oturma, 3 sn sonra uyarı, 10 sn sonra kesme; ötekiler etkilenmez', () => {
    const s = new Sim([1, 2, 3]).run(25, { 2: { ratio: 0.3, congested: true } })
    expect(s.kinds).toEqual(['warn:2', 'cut:2'])
    expect(s.log[0][1]).toMatchObject({ who: 'viewer' })
    expect(s.log[1][1]).toMatchObject({ why: 'slow' })
    const settle = SETTLE_MS / 1000
    expect(s.at('warn')).toBeGreaterThanOrEqual(settle + WARN_MS / 1000 - 1)
    expect(s.at('cut')! - s.at('warn')!).toBe((CUT_MS - WARN_MS) / 1000)
    expect(s.b.reduced).toBe(false)
  })
  it('düzelirse uyarı kalkar ve süre baştan başlar', () => {
    const s = new Sim([1, 2]).run(9).run(8, { 2: { ratio: 0.2 } }).run(2).run(8, { 2: { ratio: 0.2 } })
    expect(s.kinds).toEqual(['warn:2', 'clear:2', 'warn:2'])
  })
  it('hızlı koruma yüzünden hiç kare almayan izleyen sonsuza kadar kalmaz', () => {
    const s = new Sim([1, 2]).run(30, { 2: { ratio: 0, rx: 0, congested: true } })
    expect(s.kinds).toContain('cut:2')
  })
  it('tampon bir saniyeyi aşarsa kareler akıyor olsa da kötüdür', () => {
    expect(new Sim([1, 2]).run(25, { 2: { buf: 1500 } }).kinds).toEqual(['warn:2', 'cut:2'])
  })
  it('veri ulaşıyor ama çözülemiyorsa sorun bilgisayardadır; ortak hız düşmez', () => {
    const slow = { ratio: 0.2, rx: 1 }
    const s = new Sim([1, 2]).run(30, { 1: slow, 2: slow })
    expect(s.log.map(([, a]) => ('who' in a ? a.who : 'why' in a ? a.why : a.do))).toEqual(['decode', 'decode', 'decode', 'decode'])
    expect(s.b.reduced).toBe(false)
  })
  it('duran ekran ve küçültülmüş pencere kötü sayılmaz; duran ekranda takılan sayılır', () => {
    const s = new Sim([1, 2])
    s.fps = 1
    expect(s.run(60, { 1: { ratio: 0, age: 900 } }).kinds).toEqual([])
    expect(s.run(12, { 1: { ratio: 0, rx: 0, age: 9000 } }).kinds).toEqual(['warn:1', 'cut:1'])
    expect(new Sim([1, 2]).run(60, { 2: { ratio: 0, rx: 1, vis: false } }).kinds).toEqual([])
    // Görünmüyorum demek, veri de gelmiyorsa kurtarmaz.
    expect(new Sim([1, 2]).run(30, { 2: { ratio: 0, rx: 0, vis: false } }).kinds).toContain('cut:2')
  })
  it('rapor kesilirse karar durur, 15 sn sonra bağlantı kapanır; ortak hıza kanıt değildir', () => {
    const s = new Sim([1, 2]).run(10).run(14, { 1: { silent: true, congested: true }, 2: { silent: true, congested: true } })
    expect(s.kinds).toEqual([])
    s.run(2, { 1: { silent: true }, 2: { silent: true } })
    expect(s.log.map(([, a]) => a)).toEqual([{ do: 'cut', id: 1, why: 'lost' }, { do: 'cut', id: 2, why: 'lost' }])
    expect(s.log[0][0]).toBe(10 + LOST_MS / 1000)
  })
  it('bilerek duraklatma süreleri durdurur', () => {
    const s = new Sim([1, 2]).run(9)
    s.b.pause(2, true)
    s.run(60, { 2: { ratio: 0, rx: 0, silent: true } })
    s.b.pause(2, false)
    expect(s.run(5).kinds).toEqual([])
  })
  it('ortak hat: 3 sn sonra bir kez yarıya iner, 8 sn beklenir, 10 sn daha kötüyse biter', () => {
    const bad = { ratio: 0.3, congested: true }
    const s = new Sim([1, 2, 3]).run(40, { 1: bad, 2: bad })
    expect(s.kinds.slice(0, 2)).toEqual(['halve', 'end'])
    expect(s.log[0][1]).toMatchObject({ who: 'sharer' })
    expect(s.at('end')! - s.at('halve')!).toBeGreaterThanOrEqual((SETTLE_MS + CUT_MS) / 1000 - 1)
    expect(s.kinds.filter((k) => k === 'halve')).toHaveLength(1)
  })
  it('yarı hız yeterse uyarı kalkar; sorun yeniden başlarsa ikinci kez inmez', () => {
    const bad = { ratio: 0.3, congested: true }
    const s = new Sim([1, 2, 3]).run(12, { 1: bad, 2: bad }).run(30)
    expect(s.kinds).toEqual(['halve', 'calm'])
    expect(s.b.reduced).toBe(true)
    s.run(10, { 1: bad, 2: bad })
    expect(s.kinds.slice(2)).toEqual(['alarm', 'end'])
  })
  it('yarı hızda sorun azınlıkta sürerse yalnızca o kesilir', () => {
    const bad = { ratio: 0.3, congested: true }
    const s = new Sim([1, 2, 3]).run(11, { 1: bad, 2: bad }).run(30, { 1: bad })
    expect(s.kinds).toContain('cut:1')
    expect(s.kinds).not.toContain('end')
  })
  it('uydurma raporlar tek başına ortak hızı düşüremez, paylaşımı bitiremez', () => {
    const liar = { ratio: 0, rx: 0 }
    const s = new Sim([1, 2, 3, 4]).run(60, { 1: liar, 2: liar, 3: liar })
    expect(s.kinds.filter((k) => k === 'halve' || k === 'end')).toEqual([])
    // Yalnızca tek bağlantı sıkışıksa da ortak sorun sayılmaz.
    const t = new Sim([1, 2, 3]).run(60, { 1: { ...liar, congested: true }, 2: liar })
    expect(t.kinds.filter((k) => k === 'halve' || k === 'end')).toEqual([])
  })
  it('sıkışıklık 5 sn hatırlanır: hızlı koruma kuyruğu eritse de kanıt silinmez', () => {
    const s = new Sim([1, 2]).run(9)
    for (let i = 0; i < 6; i++) s.run(1, { 1: { ratio: 0.2, congested: i % 3 === 0 }, 2: { ratio: 0.2, congested: i % 3 === 0 } })
    expect(s.kinds).toContain('halve')
  })
  it('tek izleyen: hız iner, düzelmezse o kesilir ve hız geri döner; sonraki izleyen yeni hakla başlar', () => {
    const bad = { ratio: 0.3, congested: true }
    const s = new Sim([1]).run(12, { 1: bad })
    expect(s.log.map(([, a]) => a)).toEqual([{ do: 'halve', who: 'link' }])
    expect(s.b.reduced).toBe(true)
    s.run(20, { 1: bad })
    expect(s.kinds.at(-1)).toBe('cut:1')
    expect(s.b.reduced).toBe(false)
    s.add(2)
    s.add(3)
    s.run(12, { 2: bad, 3: bad })
    expect(s.kinds.at(-1)).toBe('halve') // tam hızdan doğrudan bitmez
  })
  it('ölçüm bilinmezken uyarının nedeni değişmez, kimse kesilmez', () => {
    const s = new Sim([1, 2]).run(8).run(5, { 2: { ratio: 0.2, rx: 1 } })
    expect(s.log.map(([, a]) => a)).toEqual([{ do: 'warn', id: 2, who: 'decode' }])
    s.b.pause(2, true)
    s.run(2)
    s.b.pause(2, false)
    s.run(1, { 2: { ratio: 0.2, rx: 1 } }) // tek rapor: karşılaştırılacak ikincisi yok
    expect(s.kinds).toHaveLength(1)
  })
  it('raporu gelmeyen ya da yeni bağlanan sıkışık bağlantılar ortak karara kanıt olmaz', () => {
    const quiet = { silent: true, congested: true }
    const s = new Sim([1, 2, 3]).run(9).run(13, { 1: quiet, 2: quiet, 3: { ratio: 0.2, congested: true } })
    expect(s.kinds).not.toContain('halve')
    const t = new Sim([3]).run(9)
    t.add(1)
    t.add(2)
    t.run(7, { 1: { congested: true, ratio: 0.2 }, 2: { congested: true, ratio: 0.2 }, 3: { ratio: 0.2, congested: true } })
    expect(t.kinds).not.toContain('halve')
  })
  it('duraklama ve yeniden bağlanma kötü süreyi silmez, yalnızca durdurur', () => {
    const bad = { ratio: 0.2 }
    const s = new Sim([1, 2]).run(8).run(9, { 2: bad })
    expect(s.kinds).toEqual(['warn:2'])
    s.b.pause(2, true)
    s.run(5)
    s.b.pause(2, false)
    s.run(3, { 2: bad })
    expect(s.kinds).toEqual(['warn:2', 'cut:2'])
    const r = new Sim([1, 2]).run(8).run(8, { 2: bad })
    r.add(2)
    r.run(14, { 2: bad })
    expect(r.kinds).toContain('cut:2')
    const f = new Sim([1, 2]).run(8).run(8, { 2: bad })
    f.b.forgive(2, f.t)
    f.add(2) // paylaşanın kendi başlattığı yenileme
    f.run(14, { 2: bad })
    expect(f.kinds).not.toContain('cut:2')
    // 7 sn'de bir yeniden bağlanan kötü izleyen her seferinde yeni oturma süresi kazanamaz.
    const loop = new Sim([1, 2])
    for (let i = 0; i < 6; i++) {
      loop.run(7, { 2: bad })
      if (!loop.kinds.includes('cut:2')) loop.add(2)
    }
    expect(loop.kinds).toContain('cut:2')
  })
  it('tek izleyen yüzünden inen hız, araya başkaları girdiyse o ayrılınca yükselmez', () => {
    const s = new Sim([1]).run(12, { 1: { ratio: 0.3, congested: true } })
    expect(s.b.reduced).toBe(true)
    s.add(2)
    s.b.remove(1)
    expect(s.b.reduced).toBe(true)
  })
  it('sık ya da geriye giden rapor sayılmaz', () => {
    const b = new HealthBoard()
    const r = (dec: number, rx = dec) => ({ rx, dec, drop: 0, age: 0, buf: 0, vis: true })
    b.add(1, 0)
    b.sample(1, 0, { src: 0, sent: 0, congested: false })
    expect(b.report(1, 1000, r(30))).toBe(true)
    expect(b.report(1, 1100, r(33))).toBe(false)
    expect(b.report(1, 2000, r(10))).toBe(false)
    expect(b.report(1, 2000, r(60))).toBe(true)
    expect(b.report(9, 2000, r(60))).toBe(false)
  })
})
