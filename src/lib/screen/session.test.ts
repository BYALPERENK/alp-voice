// Paylaşma ve izleme durum makinesi: birkaç sahte üye, gerçek mesaj kodlaması, sahte medya (docs/EKRAN.md
// §3, §5.4, §5.5, §6, §11). Varsayılan: 1 oda sahibi, 2 paylaşan, 3 ve sonrası izleyen.
import { describe, expect, it } from 'vitest'
import type { ScreenMessage } from './messages'
import { newToken } from './messages'
import type { Measurement } from './ports'
import { Net, pair, probeSdp, share, videoSdp, watch, type FakeOut, type Node } from './screen.fixtures'

const HD = { height: 1080, fps: 30 } as const

async function gate() {
  let open!: () => void
  const p = new Promise<void>((r) => (open = r))
  return { p, open }
}
const sentTypes = (net: Net, from: number) => net.sent.filter((p) => p.from === from).map((p) => p.m.type)
const live = (n: Node) => n.cast.outs.filter((o) => !o.closed)
const sidOf = (net: Net) => net.sent.findLast((p) => p.m.type === 'screen-live' || p.m.type === 'screen-info')!.m as { sid: string }

describe('paylaşmaya başlama', () => {
  it('hak → test → seçim → sahibin onayı → görüntü; herkes görür, izleyen izler', async () => {
    const net = new Net(4)
    const s = net.n(2)
    expect(s.session.beginShare()).toBeNull()
    await net.flush()
    expect(s.view.share.phase).toBe('choose')
    expect(s.measured[0].targets).toEqual([1, 3, 4])
    expect(net.n(3).view.remote).toMatchObject({ owner: 2, live: false })
    expect(net.n(3).session.watch()).toBe('nothing')
    expect(s.session.pickSource(HD, true)).toBe(true)
    await net.flush()
    expect(s.view.share).toMatchObject({ phase: 'live', held: false, audio: true, cap: 4 })
    await net.run(250)
    expect(net.n(3).view.remote).toEqual({ owner: 2, live: true, info: { sid: expect.any(String), codec: 'avc1.640034', ...HD, cap: 4, used: 0, audio: true } })
    await watch(net, 2, 3)
    expect(live(s)).toHaveLength(1)
    expect(s.cast.outs[0]).toMatchObject({ sending: true, startKbps: 5000 })
    expect(s.notices).toEqual([{ kind: 'viewer-joined', id: 3 }])
    expect(s.view.share.viewers).toEqual([{ id: 3, watching: true }])
    expect(net.n(4).view.remote?.info?.used).toBe(1)
  })

  it('oda sahibi de aynı kurallarla paylaşır ve izler', async () => {
    const net = new Net(3)
    await share(net, 1)
    await watch(net, 1, 2)
    net.n(1).session.stopShare()
    await net.flush()
    expect(net.n(2).view.watch).toMatchObject({ phase: 'off', ended: 'ended' })
    await share(net, 2)
    await watch(net, 2, 1)
    expect(net.n(1).view.watch.phase).toBe('playing')
  })

  it('aynı anda iki istek: yalnızca biri test yapar', async () => {
    const net = new Net(4)
    net.n(2).session.beginShare()
    net.n(3).session.beginShare()
    await net.flush()
    const phases = [net.n(2).view.share, net.n(3).view.share].map((v) => v.phase).sort()
    expect(phases).toEqual(['choose', 'off'])
    expect(net.n(2).measured.length + net.n(3).measured.length).toBe(1)
    expect([net.n(2).view.share.ended, net.n(3).view.share.ended]).toContain('busy')
    expect(net.n(4).session.beginShare()).toBe('busy')
  })

  it('eski sürüm: sahip bilmiyorsa kapalı; bilmeyen üyeye hiç ekran mesajı gitmez', async () => {
    const old = new Net(3)
    old.n(1).supports = false
    expect(old.n(2).session.beginShare()).toBe('host-old')
    const net = new Net(4)
    net.n(4).supports = false
    await share(net, 2)
    await watch(net, 2, 3)
    expect(net.sent.filter((p) => p.to === 4)).toEqual([])
    expect(net.n(2).measured[0].targets).not.toContain(4)
    const two = new Net(2)
    two.n(2).supports = false
    expect(two.n(1).session.beginShare()).toBe('nobody')
  })

  it.each<[Measurement, string]>([
    [{ kind: 'unmeasured' }, 'unmeasured'],
    [{ kind: 'unsupported' }, 'unsupported'],
    [{ kind: 'ok', mbps: 1.5, usable: [HD], software: false }, 'weak'],
    [{ kind: 'ok', mbps: 28, usable: [], software: false }, 'unsupported'],
  ])('test sonucu %j → %s; hak bırakılır', async (m, why) => {
    const net = new Net(3)
    net.n(2).measurement = m
    net.n(2).session.beginShare()
    await net.flush()
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: why })
    expect(net.n(3).view.remote).toBeNull()
    expect(net.n(3).session.beginShare()).toBeNull()
  })

  it('testi sırasında bırakılırsa test iptal edilir, geç sonuç bir şey yapmaz', async () => {
    const net = new Net(3)
    const g = await gate()
    net.n(2).measurement = g.p.then(() => ({ kind: 'ok', mbps: 28, usable: [HD], software: false }) as const)
    net.n(2).session.beginShare()
    await net.flush()
    const t = net.n(2).measured[0]
    net.n(2).session.stopShare()
    expect(t.signal.aborted).toBe(true)
    expect(t.send(3, { type: 'screen-probe', sid: newToken(), att: newToken(), step: 'end' })).toBe(false)
    g.open()
    await net.flush()
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'stopped' })
  })

  it('bilgisayarın yetişemediği hız paylaşana gösterilir, paylaşım bitince silinir', async () => {
    const net = new Net(3)
    await share(net, 2)
    const s = net.n(2)
    expect(s.view.share.lowFps).toBeNull()
    s.cast.lowFps = 35
    await net.run(1_500)
    expect(s.view.share.lowFps).toBe(35)
    s.session.stopShare()
    await net.flush()
    expect(s.view.share.lowFps).toBeNull()
  })

  it('yalnızca yeten ve bilgisayarın kaldırdığı ayar seçilebilir; çift tıklama ikinci seçici açmaz', async () => {
    const net = new Net(3)
    const s = net.n(2)
    s.measurement = { kind: 'ok', mbps: 10, usable: [HD, { height: 2160, fps: 60 }], software: true }
    s.session.beginShare()
    await net.flush()
    expect(s.view.share.software).toBe(true)
    expect(s.session.pickSource({ height: 720, fps: 30 }, false)).toBe(false)
    expect(s.session.pickSource({ height: 2160, fps: 60 }, false)).toBe(false)
    expect(s.session.pickSource(HD, false)).toBe(true)
    expect(s.session.pickSource(HD, false)).toBe(false)
    await net.flush()
    expect(s.captureCalls).toBe(1)
  })

  it('seçiciden vazgeçilirse yeniden seçilebilir', async () => {
    const net = new Net(3)
    const s = net.n(2)
    s.session.beginShare()
    await net.flush()
    s.picker = Promise.reject(new Error('NotAllowedError'))
    s.session.pickSource(HD, false)
    await net.run(250)
    expect(s.view.share).toMatchObject({ phase: 'choose', pickFailed: true })
    s.picker = null
    expect(s.session.pickSource(HD, false)).toBe(true)
  })

  it.each<[string, (net: Net) => void]>([
    ['bırakıldı', (net) => net.n(2).session.stopShare()],
    ['kilitlendi', (net) => net.n(2).session.onSuspend()],
    ['oda kapandı', (net) => net.leave(2)],
    ['sahip bitirdi', (net) => net.n(1).session.endRemoteShare()],
    ['sahip değişti', (net) => { net.epoch = 2; net.host = 3; for (const n of net.nodes.values()) n.session.onHostChanged() }],
  ])('seçici açıkken %s: sonradan gelen görüntü hemen durdurulur, eski seçici kapanmadan yenisi açılmaz', async (_, stop) => {
    const net = new Net(4)
    const s = net.n(2)
    const g = await gate()
    s.picker = g.p
    expect(s.view.exposed).toBe(false)
    s.session.beginShare()
    expect(s.view.exposed).toBe(true) // kodlar seçiciden önce gizlenir
    await net.flush()
    s.session.pickSource(HD, true)
    await net.flush()
    stop(net)
    await net.flush()
    expect(s.view.share.phase).toBe('off')
    expect(s.view.exposed).toBe(true) // seçici hâlâ açık
    if (net.inRoom.has(2)) expect(s.session.beginShare()).toBe('picker')
    g.open()
    await net.flush()
    expect(s.cast.stopped).toBe(true)
    expect(s.view.exposed).toBe(false)
    expect(net.sent.some((p) => p.m.type === 'screen-live')).toBe(false)
    if (net.inRoom.has(2)) expect(s.session.beginShare()).toBeNull()
  })

  it('kullanılmayan hak 120 sn sonra düşer; cevap vermeyen sahip beklenmez', async () => {
    const net = new Net(3)
    net.n(2).session.beginShare()
    await net.flush()
    await net.run(119_000)
    expect(net.n(2).view.share.phase).toBe('choose')
    await net.run(2_000)
    expect(net.n(2).view.share.phase).toBe('off')
    expect(net.n(3).view.remote).toBeNull()
    net.held.add('1>2')
    net.n(2).session.beginShare()
    await net.run(16_000)
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'no-answer' })
  })
})

describe('yetki: süreli onay', () => {
  it('görüntü ve ses sahibin onayından önce gitmez', async () => {
    const net = new Net(3)
    const s = net.n(2)
    s.session.beginShare()
    await net.flush()
    net.held.add('1>2')
    s.session.pickSource(HD, true)
    await net.flush()
    expect(s.view.share.phase).toBe('starting')
    // İzleyen, sahibin "canlı" durumunu paylaşandan önce gördü: istek bekletilir, reddedilmez.
    expect(net.n(3).session.watch()).toBeNull()
    await net.run(1_000)
    expect(s.cast.outs).toHaveLength(0)
    net.held.clear()
    await net.run(1_500, () => pair(net, 2, 3, 0))
    expect(net.n(3).view.watch.phase).toBe('playing')
  })

  it('onay kesilince 9 sn içinde gönderim durur, 20 sn içinde paylaşım biter', async () => {
    const net = new Net(3)
    await share(net, 2, true)
    await watch(net, 2, 3)
    const s = net.n(2)
    const out = s.cast.outs[0]
    net.held.add('1>2')
    const t0 = net.now
    let stopped = 0
    await net.run(12_000, () => { if (!out.sending && !stopped) stopped = net.now - t0 })
    expect(stopped).toBeGreaterThan(5_000)
    expect(stopped).toBeLessThanOrEqual(9_250)
    expect(s.view.share).toMatchObject({ phase: 'live', held: true })
    expect(s.cast.until).toBeLessThanOrEqual(t0 + 9_000)
    await net.run(9_000)
    expect(s.view.share).toMatchObject({ phase: 'off', ended: 'host-lost' })
    expect(s.cast.stopped).toBe(true)
  })

  it('kuyrukta bekleyip geç gelen onay süreyi geldiği andan değil, sorulduğu andan uzatır', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    const s = net.n(2)
    net.held.add('1>2')
    const asks = () => net.sent.filter((p) => p.from === 2 && p.m.type === 'screen-renew')
    const n0 = asks().length
    while (asks().length < n0 + 2) await net.run(250) // cevaplar birikiyor
    const asked = asks().at(-1)!.at
    await net.run(2_000) // yeni soru sorulmadan geç
    expect(asks().at(-1)!.at).toBe(asked)
    net.queue = net.queue.filter((p) => p.from !== 1 || p.to !== 2 || p.m.type !== 'screen' || p.m.renewed)
    const replies = net.queue.filter((p) => p.from === 1 && p.to === 2)
    net.queue = net.queue.filter((p) => !replies.includes(p))
    for (const p of replies) s.session.onMessage(1, p.m)
    expect(s.cast.until).toBe(asked + 9_000)
    // Aynı cevabın yinelenmesi de uzatmaz; süre dolunca gönderim durur.
    await net.run(1_000)
    s.session.onMessage(1, replies.at(-1)!.m)
    expect(s.cast.until).toBe(asked + 9_000)
    while (net.now < asked + 8_750) await net.run(250)
    expect(s.cast.outs[0].sending).toBe(true)
    await net.run(250)
    expect(s.cast.outs[0].sending).toBe(false)
  })

  it('10 sn\'lik durum yinelemesi hakkı tazelemez', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    const s = net.n(2)
    const sid = sidOf(net).sid
    net.held.add('1>2')
    await net.run(8_500)
    net.queue = net.queue.filter((p) => !(p.from === 1 && p.to === 2))
    const rev = (net.sent.findLast((p) => p.m.type === 'screen')!.m as { rev: number }).rev
    s.session.onMessage(1, { type: 'screen', epoch: 1, rev, share: { owner: 2, sid, phase: 'live' } })
    s.session.onMessage(1, { type: 'screen', epoch: 1, rev, share: { owner: 2, sid, phase: 'live' }, renewed: { n: newToken(), members: [1, 2, 3] } })
    await net.run(1_000)
    expect(s.cast.outs[0].sending).toBe(false)
  })

  it('sahiple bağlantı sallanınca hemen durur; yalnızca döndükten sonra sorulan onayla sürer', async () => {
    const net = new Net(3)
    await share(net, 2, true)
    await watch(net, 2, 3)
    const s = net.n(2)
    net.held.add('1>2')
    await net.run(3_250) // cevabı kuyrukta bekleyen bir yenileme var
    const old = net.queue.find((p) => p.from === 1 && p.m.type === 'screen' && !!p.m.renewed)!
    net.setLink(1, 2, 'down')
    expect(s.cast.outs[0].sending).toBe(false)
    expect(s.cast.until).toBe(0)
    s.session.onMessage(1, old.m) // kopmadan önce sorulmuş
    expect(s.cast.outs[0].sending).toBe(false)
    net.held.clear()
    net.queue.length = 0
    net.setLink(1, 2, 'up')
    await net.flush()
    await net.run(250)
    expect(s.cast.outs[0].sending).toBe(true)
    expect(net.n(3).view.watch.phase).toBe('playing')
  })

  it('odadan çıkarılan paylaşan ve izleyen hemen kesilir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    const [a, b] = net.n(2).cast.outs
    net.leave(3)
    await net.flush()
    expect([a.closed, b.closed]).toEqual([true, false])
    expect(net.n(3).in.closed).toBe(true)
    net.leave(2)
    await net.flush()
    expect(net.n(2).cast.stopped).toBe(true)
    expect(b.closed).toBe(true)
    expect(net.n(4).view).toMatchObject({ remote: null, watch: { phase: 'off' } })
    expect(net.n(1).session.beginShare()).toBeNull()
  })

  it('üye listesinden silinen izleyenin gönderimi, bağlantısı sürse de kesilir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    net.hidden.add('2:3')
    net.n(2).session.onMembers()
    expect(net.n(2).cast.outs[0].closed).toBe(true)
  })

  it('yetkisiz mesajlar etkisiz: sahte durum, başkası adına bırakma ve canlı', async () => {
    const net = new Net(4)
    await share(net, 2)
    const { sid } = sidOf(net)
    const v = net.n(3)
    v.session.onMessage(4, { type: 'screen', epoch: 1, rev: 99, share: null })
    expect(v.view.remote?.live).toBe(true)
    v.session.onMessage(1, { type: 'screen', epoch: 0, rev: 99, share: null })
    v.session.onMessage(1, { type: 'screen', epoch: 1, rev: 1, share: null })
    expect(v.view.remote?.live).toBe(true)
    net.n(1).session.onMessage(4, { type: 'screen-release', epoch: 1, sid })
    expect(net.n(1).view.remote?.live).toBe(true)
    net.n(3).session.onMessage(4, { type: 'screen-ask', epoch: 1, sid: newToken() }) // sahip değil
    expect(v.view.remote?.owner).toBe(2)
    // Paylaşan olmayan birinin bilgisi görünüme girmez.
    v.session.onMessage(4, { type: 'screen-info', sid, codec: 'avc1.640034', height: 720, fps: 15, cap: 0, used: 0, audio: false })
    expect(v.view.remote?.info?.height).toBe(1080)
    v.session.onMessage(9, { type: 'screen-info', sid, codec: 'avc1.640034', height: 720, fps: 15, cap: 0, used: 0, audio: false })
  })
})

describe('kaçan ve sırasız mesajlar', () => {
  it('kaçan durum 10 sn içinde kendiliğinden düzelir', async () => {
    const net = new Net(3)
    net.held.add('1>3')
    await share(net, 2)
    net.queue = net.queue.filter((p) => p.to !== 3 || p.from !== 1)
    net.held.clear()
    expect(net.n(3).view.remote).toBeNull()
    await net.run(10_500)
    expect(net.n(3).view.remote?.live).toBe(true)
  })
  it('kaybolan bırakma mesajı yinelenir', async () => {
    const net = new Net(3)
    await share(net, 2)
    net.held.add('2>1')
    net.n(2).session.stopShare()
    net.queue = net.queue.filter((p) => p.from !== 2 || p.to !== 1)
    net.held.clear()
    await net.run(10_500)
    expect(net.n(3).view.remote).toBeNull()
  })
  it('eski paylaşımın geç gelen mesajları yenisini etkilemez', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    const stop = { type: 'screen-stop', sid: sidOf(net).sid, att: (net.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }).att, why: 'left' } as ScreenMessage
    const release = { type: 'screen-release', epoch: 1, sid: sidOf(net).sid } as ScreenMessage
    net.n(2).session.stopShare()
    await net.flush()
    await share(net, 2)
    await net.run(2_000)
    await watch(net, 2, 3)
    net.n(1).session.onMessage(2, release)
    net.n(2).session.onMessage(3, stop)
    net.n(3).session.onMessage(2, { ...stop, why: 'ended' } as ScreenMessage)
    await net.run(1_000)
    expect(net.n(3).view.watch.phase).toBe('playing')
  })
  it('sonradan katılan paylaşımı görür ve izler', async () => {
    const net = new Net(4)
    net.inRoom.delete(4)
    await share(net, 2)
    net.inRoom.add(4)
    for (const id of [1, 2, 3]) net.n(id).session.onMembers()
    await net.run(500)
    expect(net.n(4).view.remote).toMatchObject({ owner: 2, live: true })
    await watch(net, 2, 4)
  })
  it('bitiş nedeni sahibin "bitti" durumundan sonra gelse de doğru gösterilir', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    const { sid } = sidOf(net)
    const { att } = net.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    net.held.add('2>3')
    net.n(2).session.stopShare()
    await net.flush()
    expect(net.n(3).view.watch.ended).toBe('ended')
    net.n(3).session.onMessage(2, { type: 'screen-stop', sid, att, why: 'uplink' })
    expect(net.n(3).view.watch.ended).toBe('uplink')
  })
})

describe('izleyenler', () => {
  it('N yer için N+1 istek: fazla gelen "dolu" cevabı alır; ayrılan yer açar', async () => {
    const net = new Net(5)
    net.n(2).measurement = { kind: 'ok', mbps: 13, usable: [HD], software: false } // 2 kişi
    await share(net, 2)
    for (const id of [1, 3, 4]) expect(net.n(id).session.watch()).toBeNull()
    await net.flush()
    expect(net.n(2).view.share.viewers).toHaveLength(2)
    expect([1, 3, 4].filter((id) => net.n(id).view.watch.ended === 'full')).toHaveLength(1)
    await net.run(250)
    expect(net.n(5).session.watch()).toBe('full')
    const inside = [1, 3, 4].find((id) => net.n(id).view.watch.ended === '')!
    net.n(inside).session.stopWatching()
    await net.run(500)
    expect(net.n(5).session.watch()).toBeNull()
  })

  /** İzleme isteği ulaşır, sonrasında izleyenin mesajları takılır. */
  async function stuck(net: Net, id: number) {
    net.held.add(`${id}>2`)
    net.n(id).session.watch()
    const i = net.queue.findIndex((p) => p.from === id && p.m.type === 'screen-watch')
    net.n(2).session.onMessage(id, net.queue.splice(i, 1)[0].m)
    await net.flush()
  }

  it('sırayla bağlanır; cevap vermeyen biri sırayı 10 sn\'den uzun tutmaz', async () => {
    const net = new Net(5)
    await share(net, 2)
    const s = net.n(2)
    await stuck(net, 3)
    expect(net.queue.some((p) => p.from === 3 && p.m.type === 'screen-sdp')).toBe(true) // cevabı yolda takıldı
    net.n(4).session.watch()
    await net.run(9_500)
    expect(s.cast.outs).toHaveLength(1)
    expect(net.n(4).view.watch.phase).toBe('queued')
    await net.run(1_000, () => pair(net, 2, 4, 1))
    expect(s.cast.outs).toHaveLength(2)
    expect(s.cast.outs[0].closed).toBe(false) // kendi süresi (15 sn) henüz dolmadı
    await net.run(1_000)
    expect(net.n(4).view.watch.phase).toBe('playing')
  })

  it('ses bağlantısı sallanırken kurulum süreleri işlemez: dönünce aynı deneme sürer', async () => {
    const net = new Net(3)
    await share(net, 2)
    await stuck(net, 3)
    net.setLink(2, 3, 'down')
    await net.run(18_000)
    net.setLink(2, 3, 'up')
    net.held.clear()
    await net.run(2_000, () => pair(net, 2, 3, 0))
    expect(net.n(3).view.watch.phase).toBe('playing')
    expect([net.n(2).cast.outs.length, net.n(3).ins.length]).toEqual([1, 1])
  })

  it('ilk izleyen ayrılınca diğerleri sürer, yakalama durmaz', async () => {
    const net = new Net(5)
    await share(net, 2)
    for (const id of [3, 4, 5]) await watch(net, 2, id)
    net.n(3).session.stopWatching()
    await net.run(2_000)
    expect(net.n(2).cast.outs.map((o) => o.closed)).toEqual([true, false, false])
    expect(net.n(2).cast.stopped).toBe(false)
    expect([4, 5].map((id) => net.n(id).view.watch.phase)).toEqual(['playing', 'playing'])
    net.n(4).session.stopWatching()
    net.n(5).session.stopWatching()
    await net.run(2_000)
    expect(net.n(2).view.share).toMatchObject({ phase: 'live', viewers: [] })
    await watch(net, 2, 3)
  })

  it('kopan bağlantı bir kez kendiliğinden yeniden kurulur, ikincisinde vazgeçilir; ikinci yer kaplamaz', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    const s = net.n(2)
    s.cast.outs[0].ev.onFailed()
    await net.run(5_000, () => pair(net, 2, 3, 1))
    expect(net.n(3).view.watch.phase).toBe('playing')
    expect(s.view.share.viewers).toHaveLength(1)
    s.cast.outs[1].ev.onFailed()
    await net.run(5_000)
    expect(net.n(3).view.watch).toMatchObject({ phase: 'off', ended: 'failed' })
    expect(s.view.share.viewers).toHaveLength(0)
    expect(net.n(2).view.share.phase).toBe('live')
  })

  it('kurulamayan bağlantı süreyle biter, iki tarafta da açık bağlantı kalmaz', async () => {
    const net = new Net(3)
    net.n(2).setupOut = (o) => { o.auto = false }
    await share(net, 2)
    net.n(3).session.watch()
    await net.run(60_000)
    expect(net.n(3).view.watch).toMatchObject({ phase: 'off', ended: 'failed' })
    expect(net.n(2).cast.outs).toHaveLength(2)
    expect(net.n(2).cast.outs.every((o) => o.closed)).toBe(true)
    expect(net.n(3).ins.every((i) => i.closed)).toBe(true)
  })

  it('geç hazır olan teklif ve cevap hiçbir yere uygulanmaz', async () => {
    const net = new Net(3)
    const g = await gate()
    net.n(2).setupOut = (o) => { o.offerGate = g.p }
    await share(net, 2)
    net.n(3).session.watch()
    await net.flush()
    net.n(3).session.stopWatching()
    await net.flush()
    expect(net.n(2).cast.outs[0].closed).toBe(true)
    g.open()
    await net.flush()
    expect(sentTypes(net, 2)).not.toContain('screen-sdp')
  })

  it('istenmemiş, yanlış denemeye ait ya da bozuk SDP uygulanmaz', async () => {
    const net = new Net(4)
    await share(net, 2)
    const { sid } = sidOf(net)
    const v = net.n(3)
    v.session.onMessage(2, { type: 'screen-sdp', sid, att: newToken(), kind: 'offer', sdp: videoSdp('offer') })
    expect(v.ins).toHaveLength(0)
    net.held.add('3>2')
    v.session.watch()
    const { att } = net.queue.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    v.session.onMessage(4, { type: 'screen-sdp', sid, att, kind: 'offer', sdp: videoSdp('offer') }) // paylaşan değil
    v.session.onMessage(2, { type: 'screen-sdp', sid, att: newToken(), kind: 'offer', sdp: videoSdp('offer') })
    v.session.onMessage(2, { type: 'screen-sdp', sid, att, kind: 'offer', sdp: videoSdp('offer', { profile: '42e01f' }) })
    await net.flush()
    expect(v.ins).toHaveLength(0)
    expect(v.view.watch.phase).toBe('connecting') // yeniden deneyecek
  })

  it('ses seçilmediyse cevapta ses bölümü kabul edilmez', async () => {
    const net = new Net(3)
    await share(net, 2, false)
    net.held.add('3>2')
    net.n(3).session.watch()
    net.held.delete('3>2')
    await net.flush() // teklif ve cevap akar; ses yok
    expect(net.n(2).cast.outs[0].startKbps).toBe(5000)
    const bad = new Net(3)
    await share(bad, 2, false)
    bad.n(3).session.watch()
    bad.held.add('3>2')
    bad.queue.length = 0
    bad.held.clear()
    const { sid } = sidOf(bad)
    const { att } = bad.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    bad.n(2).session.onMessage(3, { type: 'screen-watch', sid, att })
    bad.held.add('2>3')
    await bad.flush()
    bad.n(2).session.onMessage(3, { type: 'screen-sdp', sid, att, kind: 'answer', sdp: videoSdp('answer', { audio: true }) })
    await bad.flush()
    expect(bad.n(2).cast.outs[0]).toMatchObject({ startKbps: 0, closed: true })
  })

  it('izleme isteği seli tek bağlantı ve sınırlı iş üretir', async () => {
    const net = new Net(3)
    await share(net, 2)
    const { sid } = sidOf(net)
    for (let i = 0; i < 50; i++) net.n(2).session.onMessage(3, { type: 'screen-watch', sid, att: newToken() })
    await net.flush()
    expect(net.n(2).cast.outs.length).toBeLessThanOrEqual(1)
    expect(net.n(2).view.share.viewers).toHaveLength(1)
  })

  it('izleyenle ses bağlantısı sallanınca ona gönderim durur, dönünce sürer, koparsa kapanır', async () => {
    const net = new Net(4)
    await share(net, 2, true)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    const [a, b] = net.n(2).cast.outs
    net.setLink(2, 3, 'down')
    expect([a.sending, b.sending]).toEqual([false, true])
    await net.run(16_000)
    expect(a.closed).toBe(false)
    net.setLink(2, 3, 'up')
    await net.run(1_000)
    expect(a.sending).toBe(true)
    expect(net.n(3).view.watch.phase).toBe('playing')
    net.setLink(2, 3, 'gone')
    await net.flush()
    expect(a.closed).toBe(true)
    expect(net.n(3).in.closed).toBe(true)
    expect(net.n(3).view.watch).toMatchObject({ phase: 'off', ended: 'failed' })
    expect(b.sending).toBe(true)
  })

  it('kesinti sonrası yenileme: yeni bağlantı, aynı yer, deneme hakkı harcanmaz', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    // Yenileme ancak bağlantı bunu isterse ve izleyen gerçekten kötü görüyorsa yapılır.
    const [out] = net.n(2).cast.outs
    out.stuck = true
    await net.run(3_000)
    expect(out.closed).toBe(false)
    net.slow.set(out, { factor: 0, congested: true })
    await net.run(4_000)
    net.slow.clear()
    await net.run(2_000, () => pair(net, 2, 3, 1))
    expect(net.n(2).cast.outs.map((o) => o.closed)).toEqual([true, false])
    expect(net.n(3).view.watch.phase).toBe('playing')
    net.n(2).cast.outs[1].ev.onFailed()
    await net.run(5_000, () => pair(net, 2, 3, 2))
    expect(net.n(3).view.watch.phase).toBe('playing')
  })
})

describe('hat yetişmeyince', () => {
  async function trio() {
    const net = new Net(5)
    await share(net, 2)
    for (const id of [3, 4, 5]) await watch(net, 2, id)
    await net.run(8_000)
    return { net, s: net.n(2), outs: net.n(2).cast.outs as FakeOut[] }
  }

  it('yavaş izleyen uyarılır, kesilir, 30 sn sonra yeniden izleyebilir', async () => {
    const { net, s, outs } = await trio()
    net.slow.set(outs[0], { factor: 0, congested: true })
    await net.run(5_000)
    expect(net.n(3).view.watch.warn).toBe('viewer')
    await net.run(8_000)
    expect(net.n(3).view.watch).toMatchObject({ phase: 'off', ended: 'slow' })
    expect(outs[0].closed).toBe(true)
    expect(s.notices.at(-1)).toEqual({ kind: 'viewer-cut', id: 3, why: 'slow' })
    expect(s.cast.rate).toBe(1)
    expect([4, 5].map((id) => net.n(id).view.watch.phase)).toEqual(['playing', 'playing'])
    expect(net.n(3).session.watch()).toBe('wait')
    // Bekleme süresini yok sayan bir izleyen paylaşandan da geri döner.
    s.session.onMessage(3, { type: 'screen-watch', sid: sidOf(net).sid, att: newToken() })
    expect(net.sent.at(-1)).toMatchObject({ to: 3, m: { type: 'screen-stop', why: 'slow' } })
    await net.run(30_000)
    await watch(net, 2, 3)
  })

  it('ortak hat: hız bir kez yarıya iner, düzelmezse paylaşım herkese nedeniyle biter', async () => {
    const { net, s, outs } = await trio()
    for (const o of outs) net.slow.set(o, { factor: 0, congested: true })
    await net.run(5_000)
    expect(s.cast.rate).toBe(0.5)
    expect(s.view.share.warn).toBe('sharer')
    expect(net.n(4).view.watch.warn).toBe('sharer')
    await net.run(20_000)
    expect(s.view.share).toMatchObject({ phase: 'off', ended: 'uplink' })
    expect([3, 4, 5].map((id) => net.n(id).view.watch.ended)).toEqual(['uplink', 'uplink', 'uplink'])
  })

  it('yarı hız yeterse uyarı iki tarafta da kalkar', async () => {
    const { net, s, outs } = await trio()
    for (const o of outs) net.slow.set(o, { factor: 0, congested: true })
    await net.run(5_000)
    net.slow.clear()
    await net.run(12_000)
    expect(s.view.share).toMatchObject({ phase: 'live', warn: '' })
    expect(net.n(3).view.watch.warn).toBe('none')
    expect(s.cast.rate).toBe(0.5)
  })

  it('tek izleyen: hız iner, kesilince eski değerine döner', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    await net.run(8_000)
    net.slow.set(net.n(2).cast.outs[0], { factor: 0, congested: true })
    await net.run(5_000)
    expect(net.n(2).cast.rate).toBe(0.5)
    expect([net.n(2).view.share.warn, net.n(3).view.watch.warn]).toEqual(['link', 'link'])
    await net.run(20_000)
    expect(net.n(3).view.watch.ended).toBe('slow')
    expect(net.n(2).cast.rate).toBe(1)
    expect(net.n(2).view.share).toMatchObject({ phase: 'live', warn: '' })
  })

  it('sınırın üstü denenir: ses gecikirse son eklenen çıkar ve sınır orada kalır', async () => {
    const net = new Net(7)
    const s = net.n(2)
    for (const id of [1, 3, 4]) s.rtt.set(id, 20)
    await share(net, 2, false, HD) // 28 Mbps: en az 4, üstü denenir
    for (const id of [1, 3, 4, 5]) await watch(net, 2, id)
    expect(s.view.share.cap).toBe(5)
    await watch(net, 2, 6)
    expect(s.view.share.cap).toBe(5) // deneme sürüyor
    expect(net.n(7).session.watch()).toBe('full')
    for (const id of [1, 3, 4]) s.rtt.set(id, 120)
    await net.run(3_000)
    expect(net.n(6).view.watch.ended).toBe('limit')
    expect(s.notices.at(-1)).toEqual({ kind: 'viewer-cut', id: 6, why: 'limit' })
    expect(s.view.share).toMatchObject({ cap: 4 })
    expect(s.view.share.viewers).toHaveLength(4)
    for (const id of [1, 3, 4]) s.rtt.set(id, 20)
    await net.run(10_000)
    expect(s.view.share.cap).toBe(4)
  })

  it('deneme temizse bir yer daha açılır', async () => {
    const net = new Net(7)
    net.n(2).rtt.set(3, 20)
    await share(net, 2, false, HD)
    for (const id of [1, 3, 4, 5, 6]) await watch(net, 2, id)
    await net.run(8_000)
    expect(net.n(2).view.share.cap).toBe(6)
  })
})

describe('bitirme', () => {
  it('sıra: önce yakalama, sonra bağlantılar, en son mesajlar', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    const s = net.n(2)
    s.order.length = 0
    s.session.stopShare()
    expect(s.order).toEqual(['yakalama', 'bağlantı', 'bağlantı', 'mesaj:screen-stop', 'mesaj:screen-stop', 'mesaj:screen-release'])
    await net.flush()
    expect([3, 4].map((id) => [net.n(id).in.closed, net.n(id).view.watch.phase])).toEqual([[true, 'off'], [true, 'off']])
  })

  it('pencere kapanınca, kilitte ve sahip değişince biter; yeniden başlatılabilir', async () => {
    const net = new Net(3)
    await share(net, 2)
    net.n(2).cast.onEnded()
    expect(net.n(2).cast.stopped).toBe(true)
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'source-ended' })
    await share(net, 2)
    net.n(2).session.onSuspend()
    await net.flush()
    expect(net.n(3).view.remote).toBeNull()
    await share(net, 2)
    await watch(net, 2, 3)
    net.host = 3
    net.epoch = 2
    for (const n of net.nodes.values()) n.session.onHostChanged()
    await net.flush()
    expect(net.n(2).cast.stopped).toBe(true)
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'host-changed' })
    expect(net.n(3).in.closed).toBe(true)
    await share(net, 2)
    await net.run(2_000)
    await watch(net, 2, 3)
  })

  it('50 kez başlat, izle, durdur: açık yakalama ya da bağlantı kalmaz', async () => {
    const net = new Net(3)
    for (let i = 0; i < 50; i++) {
      await share(net, 2)
      await net.run(2_000)
      await watch(net, 2, 3)
      if (i % 2) net.n(2).session.stopShare()
      else net.n(3).session.stopWatching()
      await net.flush()
      net.n(2).session.stopShare()
      await net.flush()
    }
    expect(net.n(2).casts).toHaveLength(50)
    expect(net.n(2).casts.every((c) => c.stopped && c.outs.every((o) => o.closed))).toBe(true)
    expect(net.n(3).ins.every((i) => i.closed)).toBe(true)
  })
})

describe('iki kuralın birlikte çalışması (Astra incelemesi)', () => {
  it.each(['testing', 'picking', 'live'] as const)('sahiple bağlantı tamamen koparsa paylaşım biter, yeni bağlantıyla kendiliğinden dönmez (%s)', async (phase) => {
    const net = new Net(3)
    const s = net.n(2)
    const g = await gate()
    if (phase === 'live') await share(net, 2)
    else {
      if (phase === 'testing') s.measurement = g.p.then(() => ({ kind: 'unmeasured' }) as const)
      s.picker = g.p
      s.session.beginShare()
      await net.flush()
      if (phase === 'picking') s.session.pickSource(HD, false)
      await net.flush()
    }
    expect(s.view.share.phase).toBe(phase)
    net.setLink(1, 2, 'gone')
    expect(s.view.share).toMatchObject({ phase: 'off', ended: 'host-lost' })
    net.setLink(1, 2, 'up')
    g.open()
    await net.run(1_000)
    expect(s.view.share.phase).toBe('off')
    expect(s.casts.every((c) => c.stopped)).toBe(true)
  })

  it('üyelik mesajı kaçsa da çıkarılan izleyene gönderim ilk taze onayda kesilir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    net.hidden.add('1:3') // sahip çıkardı; paylaşanın listesinde hâlâ duruyor
    await net.run(3_500)
    expect(net.n(2).cast.outs.map((o) => o.sending)).toEqual([false, true])
    expect(net.n(2).view.share.viewers.map((v) => v.id)).toEqual([4]) // yeri de boşalır
    // Bağlantısı sürdüğü için yeniden isteyebilir: yine kalıcı yer alamaz.
    net.n(2).session.onMessage(3, { type: 'screen-watch', sid: sidOf(net).sid, att: newToken() })
    await net.run(4_000)
    expect(net.n(2).view.share.viewers.map((v) => v.id)).toEqual([4])
    expect(net.n(2).cast.outs).toHaveLength(2) // o arada ona bağlantı da açılmaz
  })

  it('odaya yeni katılıp izleyen, daha önce sorulmuş bir onayın cevabıyla düşürülmez', async () => {
    const net = new Net(4)
    net.inRoom.delete(4)
    await share(net, 2)
    net.held.add('1>2')
    while (!net.queue.some((p) => p.to === 2 && p.m.type === 'screen' && p.m.renewed)) await net.run(250)
    net.inRoom.add(4)
    for (const id of [1, 2, 3]) net.n(id).session.onMembers()
    await net.run(250)
    expect(net.n(4).session.watch()).toBeNull()
    await net.run(250)
    net.held.clear() // eski cevap geliyor: listesinde yeni üye yok
    await net.run(5_000, () => pair(net, 2, 4, 0))
    expect(net.n(4).view.watch.phase).toBe('playing')
    expect(net.n(4).ins).toHaveLength(1)
  })

  it('sahip zorla bitirince eski paylaşan habersizken ikinci paylaşım başlamaz', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 4)
    net.held.add('1>2')
    net.n(1).session.endRemoteShare()
    expect(net.n(3).session.beginShare()).toBe('busy') // durum henüz gelmedi
    await net.flush()
    expect(net.n(3).session.beginShare()).toBeNull()
    let both = false
    await net.run(12_000, () => {
      if (net.n(2).cast.outs[0].sending && net.n(3).view.share.phase !== 'asking') both = true
    })
    expect(both).toBe(false)
    expect(net.n(3).view.share.phase).toBe('choose')
  })

  it('önceki izleyenler henüz görüntü almıyorken deneme geçmiş sayılmaz', async () => {
    const net = new Net(8)
    const s = net.n(2)
    s.rtt.set(3, 20)
    s.setupOut = (o) => { o.auto = s.cast.outs.length !== 3 }
    net.n(8).connects = false
    await share(net, 2) // güvenle 4 kişi
    for (const id of [1, 3, 4]) await watch(net, 2, id)
    net.n(8).session.watch() // dördüncü: bağlantısı kurulamıyor
    await net.run(500)
    net.n(5).session.watch() // beşinci: deneme
    await net.run(18_000, () => pair(net, 2, 5, 4))
    expect(net.n(5).view.watch.phase).toBe('playing')
    expect(s.cast.outs[3].closed).toBe(false)
    expect(s.view.share.cap).toBe(5)
  })

  it('"gönderim sürüyor" bildirimi kaçarsa izleyen sonsuza kadar duraklamış kalmaz', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    const { sid } = sidOf(net)
    const { att } = net.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    net.n(3).session.onMessage(2, { type: 'screen-flow', sid, att, state: 'paused' })
    expect(net.n(3).view.watch.phase).toBe('paused')
    await net.run(5_500)
    expect(net.n(3).view.watch.phase).toBe('playing')
  })

  it('paylaşan yok olursa duraklatılmış kurulum da süreyle biter', async () => {
    const net = new Net(3)
    net.n(2).setupOut = (o) => { o.auto = false }
    await share(net, 2)
    net.n(3).session.watch()
    await net.flush()
    const { sid } = sidOf(net)
    const { att } = net.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    net.n(3).session.onMessage(2, { type: 'screen-flow', sid, att, state: 'paused' })
    net.held.add('2>3')
    await net.run(80_000)
    expect(net.n(3).view.watch.phase).toBe('off')
    expect(net.n(3).ins.every((i) => i.closed)).toBe(true)
  })

  it('son boş durum kaçarsa oda kalıcı olarak meşgul görünmez', async () => {
    const net = new Net(3)
    await share(net, 2)
    net.held.add('1>3')
    net.n(2).session.stopShare()
    await net.flush()
    net.queue.length = 0
    net.held.clear()
    expect(net.n(3).session.beginShare()).toBe('busy')
    await net.run(10_500)
    expect(net.n(3).session.beginShare()).toBeNull()
  })

  it('protokolü bildirmemiş üye hak ya da izleyici yeri alamaz', async () => {
    const net = new Net(4)
    net.n(4).supports = false
    net.n(1).session.onMessage(4, { type: 'screen-ask', epoch: 1, sid: newToken() })
    expect(net.n(1).view.remote).toBeNull()
    await share(net, 2)
    net.n(2).session.onMessage(4, { type: 'screen-watch', sid: sidOf(net).sid, att: newToken() })
    await net.run(500)
    expect(net.n(2).view.share.viewers).toHaveLength(0)
  })

  it('oynarken bitiş mesajı kaçarsa izleme süresiz donmuş kalmaz', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    net.held.add('2>3')
    net.n(2).session.onMessage(3, { type: 'screen-stop', sid: sidOf(net).sid, att: (net.sent.find((p) => p.from === 3 && p.m.type === 'screen-watch')!.m as { att: string }).att, why: 'left' })
    await net.run(15_000)
    expect(net.n(3).view.watch.phase).toBe('playing')
    await net.run(30_000)
    expect(net.n(3).view.watch).toMatchObject({ phase: 'off', ended: 'failed' })
    expect(net.n(3).ins.every((i) => i.closed)).toBe(true)
    expect(net.n(4).view.watch.phase).toBe('playing') // yinelemeler geldikçe sürer
  })

  it('yarı hızda hesabın üstünde yer açılmaz; ses gecikirse denenen yine çıkarılır', async () => {
    const start = async () => {
      const net = new Net(5)
      net.n(2).rtt.set(3, 20)
      await share(net, 2, false, { height: 2160, fps: 30 } as never) // 28 Mbps'de güvenle 1 kişi
      await watch(net, 2, 3)
      await net.run(8_000)
      expect(net.n(2).view.share.cap).toBe(2)
      return net
    }
    const net = await start()
    net.slow.set(net.n(2).cast.outs[0], { factor: 0, congested: true })
    await net.run(5_000)
    expect(net.n(2).cast.rate).toBe(0.5)
    expect(net.n(2).view.share.cap).toBe(1)
    expect(net.n(4).session.watch()).toBe('full')

    // Deneme sürerken hız inerse: iki kişi kalır, üçüncüye yer açılmaz.
    const two = await start()
    await watch(two, 2, 4)
    for (const o of two.n(2).cast.outs) two.slow.set(o, { factor: 0, congested: true })
    for (let i = 0; i < 80 && two.n(2).cast.rate === 1; i++) {
      two.n(2).cast.isMoving = false // deneme bitmeden
      await two.run(250)
    }
    two.slow.clear()
    two.n(2).cast.isMoving = true
    expect(two.n(2).cast.rate).toBe(0.5)
    await two.run(15_000)
    expect(two.n(2).view.share).toMatchObject({ cap: 2 })
    expect(two.n(2).view.share.viewers).toHaveLength(2)

    const three = await start()
    await watch(three, 2, 4)
    three.n(2).cast.isMoving = false
    for (const o of three.n(2).cast.outs) three.slow.set(o, { factor: 0, congested: true })
    while (three.n(2).cast.rate === 1) await three.run(250)
    three.slow.clear()
    three.n(2).cast.isMoving = true
    three.n(2).rtt.set(3, 120)
    await three.run(3_000)
    expect(three.n(4).view.watch.ended).toBe('limit')
  })

  it('onaylar hep süresi dolduktan sonra gelirse paylaşım askıda kalmaz, biter', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    net.held.add('1>2')
    const s = net.n(2)
    await net.run(40_000, () => {
      // Sahibin cevapları 10 sn gecikmeyle ulaşıyor.
      for (const p of net.queue.filter((q) => q.from === 1 && q.to === 2 && net.now - q.at >= 10_000)) {
        net.queue.splice(net.queue.indexOf(p), 1)
        s.session.onMessage(1, p.m)
      }
    })
    expect(s.view.share).toMatchObject({ phase: 'off', ended: 'host-lost' })
    expect(s.cast.stopped).toBe(true)
  })

  it('raporu kesilen tek izleyenin yeri tutulurken hız ve geçmiş değişmez', async () => {
    const net = new Net(3)
    await share(net, 2)
    await watch(net, 2, 3)
    await net.run(8_000)
    net.slow.set(net.n(2).cast.outs[0], { factor: 0, congested: true })
    await net.run(5_000)
    net.held.add('3>2')
    await net.run(16_000, () => { if (net.n(2).cast.outs[0].closed) net.held.delete('3>2') })
    expect(net.n(2).cast.outs[0].closed).toBe(true)
    expect(net.n(2).cast.rate).toBe(0.5)
  })

  it('test süresinden sonra gelen sonuç, tick gecikmiş olsa da kabul edilmez', async () => {
    const net = new Net(3)
    const g = await gate()
    net.n(2).measurement = g.p.then(() => ({ kind: 'ok', mbps: 28, usable: [HD], software: false }) as const)
    net.n(2).session.beginShare()
    await net.flush()
    net.now += 61_000
    g.open()
    await net.flush()
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'unmeasured' })
  })

  it('yinelenen "başarısız" haberi yeri uzatmaz; izleyene ait olmayan nedenler etkisizdir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    const { sid } = sidOf(net)
    const { att } = net.sent.find((p) => p.m.type === 'screen-watch')!.m as { att: string }
    const s = net.n(2)
    s.session.onMessage(3, { type: 'screen-stop', sid, att, why: 'renew' })
    s.session.onMessage(3, { type: 'screen-stop', sid, att, why: 'limit' })
    expect(s.cast.outs[0].closed).toBe(false)
    net.held.add('3>2')
    let t = 0
    await net.run(6_000, () => { if ((t += 250) % 1_000 === 0) s.session.onMessage(3, { type: 'screen-stop', sid, att, why: 'failed' }) })
    expect(s.view.share.viewers).toHaveLength(0)
  })

  it('kesme hata verirse o bağlantı kapanır, ötekiler yine kesilir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await watch(net, 2, 4)
    const [a, b] = net.n(2).cast.outs
    a.setSending = () => { throw new Error('işçi') }
    net.setLink(1, 2, 'down')
    expect([a.closed, b.sending]).toEqual([true, false])
  })

  it('yeniden deneyen izleyenin yeri tutulur; bırakanınki hemen boşalır', async () => {
    const net = new Net(5)
    net.n(2).measurement = { kind: 'ok', mbps: 7, usable: [HD], software: false } // 1 kişi
    await share(net, 2)
    await watch(net, 2, 3)
    net.n(2).cast.outs[0].ev.onFailed()
    await net.run(500)
    expect(net.n(4).session.watch()).toBe('full')
    await net.run(5_000, () => pair(net, 2, 3, 1))
    expect(net.n(3).view.watch.phase).toBe('playing')
    net.n(3).session.stopWatching()
    await net.run(250)
    expect(net.n(4).session.watch()).toBeNull()
  })

  it('bağlantıyı izleyen kaybederse de yeri tutulur; dönmezse 5 sn sonra boşalır', async () => {
    const net = new Net(5)
    net.n(2).measurement = { kind: 'ok', mbps: 7, usable: [HD], software: false }
    await share(net, 2)
    await watch(net, 2, 3)
    net.n(3).in.ev.onFailed()
    await net.run(500)
    expect(net.n(4).session.watch()).toBe('full')
    net.held.add('3>2') // yeni isteği ulaşmıyor
    await net.run(6_000)
    expect(net.n(2).view.share.viewers).toHaveLength(0)
    expect(net.n(4).session.watch()).toBeNull()
  })

  it('test hedefiyle bağlantı koparsa test iptal edilir', async () => {
    const net = new Net(4)
    net.n(2).measurement = new Promise(() => undefined)
    net.n(2).session.beginShare()
    await net.flush()
    net.setLink(2, 3, 'gone') // hâlâ üye
    expect(net.n(2).measured[0].signal.aborted).toBe(true)
  })

  it('kapatıp hemen yeniden izlemek uzun beklemeye takılmaz', async () => {
    const net = new Net(3)
    await share(net, 2)
    net.n(3).session.watch()
    await net.run(250)
    net.n(3).session.stopWatching()
    net.n(3).session.watch()
    await net.run(3_000, () => pair(net, 2, 3, net.n(2).cast.outs.length - 1))
    expect(net.n(3).view.watch.phase).toBe('playing')
  })

  it('test sırasında hedeflerden biri çıkarsa test iptal edilir', async () => {
    const net = new Net(4)
    net.n(2).measurement = new Promise(() => undefined)
    net.n(2).session.beginShare()
    await net.flush()
    net.leave(4)
    expect(net.n(2).measured[0].signal.aborted).toBe(true)
    expect(net.n(2).view.share).toMatchObject({ phase: 'off', ended: 'unmeasured' })
  })

  it('hak süresi test bitince yeniden başlamaz; süresi dolmuş hakla seçici açılmaz', async () => {
    const net = new Net(3)
    const g = await gate()
    net.n(2).measurement = g.p.then(() => ({ kind: 'ok', mbps: 28, usable: [HD], software: false }) as const)
    net.n(2).session.beginShare()
    await net.run(50_000)
    g.open()
    await net.flush()
    net.held.add('1>2')
    net.now += 71_000 // tick çalışmadı
    expect(net.n(2).session.pickSource(HD, false)).toBe(false)
    expect(net.n(2).captureCalls).toBe(0)
  })

  it('yavaşlık beklemesi yalnızca o paylaşım içindir', async () => {
    const net = new Net(4)
    await share(net, 2)
    await watch(net, 2, 3)
    await net.run(8_000)
    net.slow.set(net.n(2).cast.outs[0], { factor: 0, rx: 1 })
    await net.run(13_000)
    expect(net.n(3).view.watch.ended).toBe('decode')
    expect(net.n(3).session.watch()).toBe('wait')
    net.n(2).session.stopShare()
    await net.flush()
    await share(net, 4)
    expect(net.n(3).session.watchBlock()).toBeNull()
  })
})

describe('internet testinin alan tarafı', () => {
  const offer = (sid: string, att: string): ScreenMessage => ({ type: 'screen-probe', sid, att, step: 'sdp', kind: 'offer', sdp: probeSdp() })
  async function testing() {
    const net = new Net(4)
    const g = await gate()
    net.n(2).measurement = g.p.then(() => ({ kind: 'unmeasured' }) as const)
    net.n(2).session.beginShare()
    await net.flush()
    return { net, g, sid: (net.sent.find((p) => p.m.type === 'screen-ask')!.m as { sid: string }).sid }
  }

  it('yalnızca hak sahibinden, paylaşım başına tek deneme; hak bitince kapanır', async () => {
    const { net, g, sid } = await testing()
    const v = net.n(3)
    const att = newToken()
    v.session.onMessage(4, offer(sid, att))
    expect(v.probes).toHaveLength(0)
    v.session.onMessage(2, offer(sid, att))
    v.session.onMessage(2, offer(sid, newToken()))
    expect(v.probes).toHaveLength(1)
    expect(v.probes[0].send({ type: 'screen-probe', sid, att, step: 'end' })).toBe(true)
    await net.flush()
    expect(net.n(2).probeReplies).toHaveLength(1)
    g.open()
    await net.flush()
    expect(v.probeEnds).toBe(1)
    expect(v.probes[0].send({ type: 'screen-probe', sid, att, step: 'end' })).toBe(false)
  })

  it('kendi isteği sonuçlanmamış üye, kazananın erken gelen testini kaçırmaz', async () => {
    const net = new Net(4)
    net.held.add('1>3')
    net.n(2).measurement = new Promise(() => undefined)
    net.n(2).session.beginShare()
    await net.flush()
    net.n(3).session.beginShare()
    const { sid } = net.sent.find((p) => p.m.type === 'screen-ask')!.m as { sid: string }
    net.n(3).session.onMessage(2, offer(sid, newToken()))
    net.held.clear()
    await net.flush()
    expect(net.n(3).view.share.ended).toBe('busy')
    expect(net.n(3).probes).toHaveLength(1)
  })

  it('test raporu yalnızca hedeflerden kabul edilir', async () => {
    const { net, sid } = await testing()
    net.inRoom.add(5)
    net.nodes.set(5, net.n(4))
    net.n(2).session.onMessage(5, { type: 'screen-probe', sid, att: newToken(), step: 'end' })
    expect(net.n(2).probeReplies).toHaveLength(0)
    net.n(2).session.onMessage(3, { type: 'screen-probe', sid, att: newToken(), step: 'end' })
    expect(net.n(2).probeReplies).toHaveLength(1)
  })

  it('bekletilen ya da süren deneme, gönderen çıkınca kapanır ve geç durumla canlanmaz', async () => {
    const { net, sid } = await testing()
    const v = net.n(3)
    v.session.onMessage(2, offer(sid, newToken()))
    net.setLink(2, 3, 'gone')
    expect(v.probeEnds).toBe(1)
    net.setLink(2, 3, 'up')
    v.session.onMessage(2, offer(sid, newToken()))
    expect(v.probes).toHaveLength(1) // paylaşım başına tek test

    const late = new Net(4)
    late.held.add('1>3')
    late.n(2).measurement = new Promise(() => undefined)
    late.n(2).session.beginShare()
    await late.flush()
    const ask = late.sent.find((p) => p.m.type === 'screen-ask')!.m as { sid: string }
    late.n(3).session.onMessage(2, offer(ask.sid, newToken()))
    late.hidden.add('3:2')
    late.n(3).session.onMembers()
    late.held.clear()
    await late.flush()
    expect(late.n(3).probes).toHaveLength(0)
  })

  it('sahibin durumundan önce gelen deneme kısa süre bekletilir', async () => {
    const net = new Net(4)
    net.held.add('1>3')
    const g = await gate()
    net.n(2).measurement = g.p.then(() => ({ kind: 'unmeasured' }) as const)
    net.n(2).session.beginShare()
    await net.flush()
    const { sid } = net.sent.find((p) => p.m.type === 'screen-ask')!.m as { sid: string }
    net.n(3).session.onMessage(2, offer(sid, newToken()))
    expect(net.n(3).probes).toHaveLength(0)
    net.held.clear()
    await net.flush()
    expect(net.n(3).probes).toHaveLength(1)
  })
})
