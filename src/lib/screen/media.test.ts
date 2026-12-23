// Medya tarafının saf kuralları: dağıtım ve hızlı koruma, internet testi, yenileme, ping, boyut,
// donanım testi, ses güvenliği. Tarayıcı isteyen kısımlar e2e/screen.spec.ts içinde.
import { describe, expect, it, vi } from 'vitest'
import { QUALITIES, type Quality } from './budget'
import { audioSafe, openCapture } from './capture'
import { Fanout } from './fanout'
import { fitSize, fitsScreen } from './frame-size'
import { parseHwResult, runHwTest, testEncoders, type HwResult } from './hw-test'
import { ProbeMeter } from './line-test'
import { PaceWatch } from './pace'
import { Pinger } from './ping'
import { PROBE_BYTES, Ramp } from './ramp'
import { OutageWatch } from './renew'
import { videoSdp } from './screen.fixtures'
import { checkScreenSdp, withStereo } from './sdp'

const BPS = 4_000_000
const frame = (bytes: number) => new ArrayBuffer(bytes)
/** 4 Mbps, 30 fps: olağan kare */
const SMALL = 16_000

describe('dağıtım', () => {
  /** Açık ve yetkili izleyenlerle; ilk tam kare verilmiş. */
  function start(n: number, line = 100e6) {
    const f = new Fanout(BPS, line)
    f.lease(100_000, 0)
    for (let i = 1; i <= n; i++) {
      f.add(i)
      f.setOn(i, true)
    }
    expect(f.takeKey(0)).toBe(true)
    f.push(frame(SMALL), true, 0)
    for (let i = 1; i <= n; i++) expect(f.take(i, 0)).not.toBeNull()
    return f
  }

  it('kareler sırayla ve herkese aynı gider; tam kare görmemiş izleyene ara kare verilmez', () => {
    const f = start(2)
    const [a, b] = [frame(SMALL), frame(SMALL)]
    f.push(a, false, 33)
    f.push(b, false, 66)
    expect([f.take(1, 70), f.take(1, 70), f.take(1, 70)]).toEqual([a, b, null])
    expect(f.take(1, 70)).toBeNull()
    f.add(3)
    f.setOn(3, true)
    f.push(frame(SMALL), false, 100)
    expect(f.take(3, 100)).toBeNull()
    expect(f.takeKey(1_000)).toBe(true) // yeni izleyen tam kare ister
    const key = frame(SMALL)
    f.push(key, true, 1_000)
    expect(f.take(3, 1_000)).toBe(key)
    expect(f.take(2, 1_000)).toBe(key) // bekleyen eskiler gereksizleşti
  })

  it('yetki bitince ve izin kapanınca hiçbir şey verilmez; dönünce tam kareyle başlar', () => {
    const f = start(2)
    f.push(frame(SMALL), false, 99_900)
    f.setOn(1, false)
    expect(f.take(1, 99_900)).toBeNull()
    expect(f.allowed(1, 99_900)).toBe(false)
    expect(f.take(2, 99_999)).not.toBeNull()
    f.push(frame(SMALL), false, 99_999)
    expect(f.take(2, 100_000)).toBeNull() // süre kimse haber vermeden doldu
    expect(f.allowed(2, 100_000)).toBe(false)
    expect(f.active(100_000)).toBe(false)
    f.lease(200_000, 100_100)
    f.push(frame(SMALL), false, 100_100)
    expect(f.take(2, 100_100)).toBeNull()
    expect(f.takeKey(100_100)).toBe(true)
    f.lease(0, 100_200)
    expect(f.allowed(2, 100_200)).toBe(false)
  })

  it('yetki kesilip dönünce eski dönemin bekleyen kareleri gitmez', () => {
    const f = start(1)
    f.push(frame(SMALL), false, 500)
    f.lease(600, 510) // süre doldu, kimse çağırmadı
    f.lease(9_000, 700)
    expect(f.take(1, 700)).toBeNull()
    f.push(frame(SMALL), false, 710)
    expect(f.take(1, 710)).toBeNull()
    expect(f.takeKey(1_000)).toBe(true)
  })

  it('çözemeyen izleyene tam kareye kadar ara kare gitmez', () => {
    const f = start(2)
    f.push(frame(SMALL), false, 100)
    f.recover(1, 110)
    f.push(frame(SMALL), false, 133)
    expect(f.take(1, 140)).toBeNull()
    expect(f.take(2, 140)).not.toBeNull()
  })

  it('tam kare en çok saniyede bir; bir izleyen 10 sn içinde en çok 3 kurtarma ürettirir', () => {
    const f = start(2)
    f.recover(1, 500)
    expect(f.takeKey(500)).toBe(false)
    expect(f.takeKey(1_000)).toBe(true)
    let keys = 0
    for (let t = 1_500; t < 9_000; t += 100) {
      f.recover(1, t)
      if (f.takeKey(t)) keys++
    }
    expect(keys).toBe(2)
    f.recover(2, 9_000) // öteki izleyenin hakkı ayrıdır
    expect(f.takeKey(9_000)).toBe(true)
    f.recover(1, 13_000)
    expect(f.takeKey(13_000)).toBe(true)
  })

  it('büyük kare 200 ms arayla verilir, sıra döner, arkasından gelenler öne geçmez', () => {
    const f = start(3, 20e6)
    const big = frame(600_000)
    const at = (from: number) => {
      f.push(big, false, from)
      const next = frame(SMALL)
      f.push(next, false, from + 33)
      const out: Record<number, number> = {}
      for (let t = from; t < from + 1_000; t += 10) for (const id of [1, 2, 3]) {
        const d = f.take(id, t)
        if (d === big) out[id] = t - from
        else if (d) expect(out[id]).toBeDefined()
      }
      return out
    }
    expect(at(1_000)).toEqual({ 1: 0, 2: 200, 3: 400 })
    expect(at(5_000)).toEqual({ 2: 0, 3: 200, 1: 400 })
  })

  it('hızlı koruma: gönderilemeyen veri 0,2 sn’yi aşınca kare kesilir, eriyince tam kareyle sürer', () => {
    const f = start(1)
    f.sent(1, 5_000, 0)
    let t = 33
    let total = 5_000
    let given = 0
    for (; t < 1_000 && f.allowed(1, t); t += 33) {
      f.push(frame(SMALL), false, t)
      const d = f.take(1, t)
      if (!d) break
      given += d.byteLength
      f.sent(1, total, t) // hat tamamen tıkalı
    }
    expect(given).toBeGreaterThanOrEqual(BPS / 8 * 0.2 - SMALL)
    expect(given).toBeLessThan(BPS / 8 * 0.4)
    expect(f.status()).toEqual([[1, true]])
    expect(f.takeKey(t + 1_000)).toBe(false) // tıkalıyken tam kare de istenmez
    total += given
    f.sent(1, total, t + 1_000)
    expect(f.takeKey(t + 1_000)).toBe(true)
    const key = frame(SMALL)
    f.push(key, true, t + 1_000)
    expect(f.take(1, t + 1_000)).toBe(key)
    expect(f.status()).toEqual([[1, true]]) // arada tıkanmıştı
    expect(f.status()).toEqual([[1, false]])
  })

  it('2 sn erimeyen fark borç sayılmaz: sıfırlanıp yeniden denenir', () => {
    const f = start(1)
    f.sent(1, 0, 0)
    for (let i = 1; i < 12; i++) {
      f.push(frame(SMALL), false, i * 33)
      f.take(1, i * 33)
      f.sent(1, 0, i * 33)
    }
    f.push(frame(SMALL), true, 400)
    expect(f.take(1, 400)).toBeNull()
    f.sent(1, 0, 2_000)
    expect(f.takeKey(2_000)).toBe(false)
    f.sent(1, 0, 2_700)
    expect(f.takeKey(2_700)).toBe(true)
    f.push(frame(SMALL), true, 2_700)
    expect(f.take(1, 2_700)).not.toBeNull()
  })

  it('ilk ölçüm geç gelirse o ana kadar biriken görülür', () => {
    const f = start(1)
    for (let t = 33; t < 1_000; t += 33) {
      f.push(frame(SMALL), false, t)
      f.take(1, t)
    }
    f.sent(1, 40_000, 1_000)
    expect(f.status()).toEqual([[1, true]])
  })

  it('taşıyıcısını bekleyen büyük kare korumayı tetiklemez', () => {
    const f = start(1)
    f.sent(1, SMALL, 0)
    f.push(frame(200_000), true, 1_000)
    f.sent(1, SMALL, 1_010)
    expect(f.status()).toEqual([[1, false]])
    expect(f.take(1, 1_015)?.byteLength).toBe(200_000)
  })

  it('büyük karenin payı kuyruk eriyince biter', () => {
    const f = start(1)
    f.sent(1, SMALL, 0)
    f.push(frame(400_000), true, 1_000)
    f.take(1, 1_000)
    let given = SMALL + 400_000
    f.sent(1, given, 1_500)
    for (let t = 1_533; t < 1_533 + 33 * 12; t += 33) {
      f.push(frame(SMALL), false, t)
      f.take(1, t)
    }
    f.sent(1, given, 1_950)
    expect(f.status()).toEqual([[1, true]])
  })

  it('büyük tam kare kendi boyu yüzünden korumayı tetiklemez; paket başlıkları birikmez', () => {
    const f = start(1)
    f.sent(1, SMALL, 0)
    f.push(frame(400_000), true, 1_000)
    f.take(1, 1_000)
    f.sent(1, SMALL, 1_050)
    expect(f.status()).toEqual([[1, false]])
    // 60 sn boyunca gönderilen, verdiğimizden hep biraz fazla; sonra hat tıkanırsa hemen fark edilir.
    const g = start(1)
    let given = SMALL
    let t = 0
    for (; t < 60_000; t += 33) {
      g.push(frame(SMALL), false, t)
      if (g.take(1, t)) given += SMALL
      g.sent(1, given * 1.01, t)
    }
    expect(g.status()).toEqual([[1, false]])
    const stopped = given * 1.01
    let extra = 0
    while (extra < 40 && !g.status()[0][1]) {
      extra++
      g.push(frame(SMALL), false, (t += 33))
      g.take(1, t)
      g.sent(1, stopped, t)
    }
    expect(extra * SMALL).toBeLessThan(BPS / 8 * 0.5)
  })

  it('taşıyıcı gelmezse istenir; 3 sn’den eski kareler atılır', () => {
    const f = start(1)
    f.push(frame(SMALL), false, 1_000)
    expect(f.needsCarrier(1_050)).toBe(false)
    expect(f.needsCarrier(1_101)).toBe(true)
    expect(f.take(1, 4_100)).toBeNull()
    expect(f.takeKey(4_100)).toBe(true)
  })
})

describe('internet testi', () => {
  /** Hattı ve alıcıları taklit eder: ortak yükleme hattı, alıcı başına indirme hattı (Mbps). */
  function run(o: { up: number; down?: Record<number, number>; n?: number; rtt?: number; blind?: number[]; maxSend?: number }) {
    const ids = Array.from({ length: o.n ?? 3 }, (_, i) => i + 2)
    const rtt = o.rtt ?? 20
    const ramp = new Ramp(ids, rtt, 0)
    const busy = { up: 0, down: new Map<number, number>() }
    const air: { at: number; id: number; k: number; sentAt: number }[] = []
    const meters = new Map(ids.map((id) => [id, new ProbeMeter()]))
    let bytes = 0
    let t = 0
    for (; t < 20_000 && !ramp.result; t += 1) {
      if (t % 4 === 0) {
        ramp.tick(t, (id, k) => {
          if (o.maxSend && (bytes * 8) / Math.max(1, t) / 1000 > o.maxSend) return false
          bytes += PROBE_BYTES
          busy.up = Math.max(busy.up, t) + (PROBE_BYTES * 8) / o.up / 1000
          const d = o.down?.[id]
          let at = busy.up
          if (d) {
            at = Math.max(busy.down.get(id) ?? 0, at) + (PROBE_BYTES * 8) / d / 1000
            busy.down.set(id, at)
          }
          air.push({ at: at + rtt / 2, id, k, sentAt: t })
          return true
        })
      }
      for (let i = air.length - 1; i >= 0; i--) {
        if (air[i].at > t) continue
        const [p] = air.splice(i, 1)
        const m = new DataView(new ArrayBuffer(PROBE_BYTES))
        m.setUint32(0, p.k)
        m.setFloat64(4, p.sentAt - 12_345) // saatler farklı
        meters.get(p.id)!.add(m.buffer, p.at)
      }
      if (t % 50 === 0) for (const [id, m] of meters) if (!o.blind?.includes(id)) for (const r of m.take()) ramp.report(id, r.k, r.bytes, r.delay, t)
    }
    return { ...ramp.result!, t, bytes }
  }

  it('hızlı hat tavana ulaşır; veri ve süre sınırlıdır', () => {
    const r = run({ up: 200 })
    expect(r).toMatchObject({ mbps: 28, why: 'top', slow: [] })
    expect(r.t).toBeLessThan(7_000)
    expect(r.bytes).toBeLessThan(8_000_000)
    expect(run({ up: 200, rtt: 200, n: 1 }).mbps).toBe(28)
  })
  it('dar hatta sonuç gerçeği aşmaz ve en az yarısını bulur', () => {
    for (const up of [3, 5, 8, 12, 20]) {
      const r = run({ up })
      expect(r.mbps).toBeLessThanOrEqual(up)
      expect(r.mbps).toBeGreaterThan(up * 0.5)
    }
    expect(run({ up: 1 })).toMatchObject({ mbps: 0 })
  })
  it('tek yavaş alıcı çıkarılır ve bildirilir; ikisi birden yavaşsa sorun ortaktır', () => {
    expect(run({ up: 200, down: { 3: 2 } })).toMatchObject({ mbps: 28, slow: [3] })
    expect(run({ up: 200, down: { 3: 2, 4: 2 } })).toMatchObject({ why: 'delay' })
    expect(run({ up: 200, n: 2, down: { 3: 2 } }).mbps).toBeLessThan(6) // iki kişide ayırt edilemez
  })
  it('rapor gelmezse ya da gönderilemezse durur', () => {
    expect(run({ up: 200, blind: [3] })).toMatchObject({ mbps: 0, why: 'silent' })
    expect(run({ up: 200, maxSend: 4 })).toMatchObject({ why: 'not-sent' })
  })
  it('zamanlayıcı geç kalınca birikmiş veri bir anda gönderilmez', () => {
    const r = new Ramp([2], 0, 0)
    let n = 0
    r.tick(400, () => ++n > 0)
    expect(n).toBeLessThanOrEqual(5) // 1,5 Mbps'de 30 ms
  })
  it('bir dönemin gecikmesi tek ölçüm sayılır, rapor sayısı sınırlıdır', () => {
    const m = new ProbeMeter()
    const put = (k: number, delay: number) => {
      const v = new DataView(new ArrayBuffer(PROBE_BYTES))
      v.setUint32(0, k)
      expect(m.add(v.buffer, delay)).toBe(true)
    }
    put(0, 0)
    m.take()
    put(0, 60)
    put(1, 60)
    const got = m.take()
    expect(got.map((r) => [r.k, r.delay])).toEqual([[1, 60], [0, 60]])
    const r = new Ramp([2], 0, 0)
    r.tick(600, () => true) // ikinci basamak
    for (const x of got) r.report(2, x.k, x.bytes, x.delay, 610)
    r.tick(620, () => true)
    expect(r.result).toBeNull()
    r.report(2, 1, 1, 60, 660)
    r.tick(670, () => true)
    expect(r.result?.why).toBe('delay')
    for (let k = 0; k < 900; k++) put(k, 0)
    expect(m.take()).toHaveLength(4)
  })
  it('alıcının uydurduğu bayt sonucu yükseltmez; bozuk mesaj sayılmaz', () => {
    const r = new Ramp([2], 0, 0)
    for (let t = 0; t < 3_000 && !r.result; t += 4) {
      let n = 0
      r.tick(t, () => t < 600 && n++ < 1)
      if (t % 48 === 0) for (let k = 0; k < 9; k++) r.report(2, k, 1e12, 0, t)
    }
    expect(r.result!.mbps).toBeLessThan(3)
    // Birinin şişirdiği sayı, ötekinin alamadığını örtmez.
    const two = new Ramp([2, 3], 0, 0)
    for (let t = 0; t < 3_000 && !two.result; t += 4) {
      two.tick(t, () => true)
      if (t % 48 === 0) for (let k = 0; k < 9; k++) (two.report(2, k, 1e12, 0, t), two.report(3, k, 0, 0, t))
    }
    expect(two.result).toMatchObject({ mbps: 0, why: 'not-received' })
    const m = new ProbeMeter()
    m.add(new ArrayBuffer(12), 0)
    m.add(new ArrayBuffer(PROBE_BYTES + 1), 0)
    m.add('metin', 0)
    expect(m.take()).toEqual([])
    expect(m.total).toBe(0)
  })
})

describe('kesinti sonrası yenileme', () => {
  /** 250 ms'de bir ölçüm */
  class Line {
    t = 0
    sent = 0
    received = 0
    w = new OutageWatch(BPS)
    due = false
    run(ms: number, o: { cut?: boolean; estimate?: number; rtt?: number | null; quiet?: boolean } = {}) {
      for (let i = 0; i < ms / 250; i++) {
        this.t += 250
        this.sent += o.quiet ? 500 : 125_000
        if (!o.cut) this.received += 1_000
        this.w.sample(this.t, { sent: this.sent, received: this.received, estimate: o.estimate ?? 8e6, rtt: o.rtt === undefined ? 30 : o.rtt })
        this.due = this.w.due(this.t)
      }
      return this
    }
  }
  it('hat kesilip dönünce tahmin 3 sn dipte kalırsa ister', () => {
    const l = new Line().run(5_000).run(2_000, { cut: true }).run(2_500, { estimate: 5e5 })
    expect(l.due).toBe(false)
    expect(l.run(1_000, { estimate: 5e5 }).due).toBe(true)
  })
  it('hat ikinci kez susarsa eski ölçümle karar verilmez', () => {
    const l = new Line().run(5_000).run(2_000, { cut: true }).run(1_000, { estimate: 5e5 })
    expect(l.run(5_000, { cut: true }).due).toBe(false)
  })
  it('ölçüm gelmezse eski ölçümle karar verilmez', () => {
    const l = new Line().run(5_000).run(2_000, { cut: true }).run(1_000, { estimate: 5e5 })
    expect(l.w.due(l.t + 3_500)).toBe(false)
    l.t += 4_000
    expect(l.run(1_000, { estimate: 5e5 }).due).toBe(false)
    expect(l.run(3_000, { estimate: 5e5 }).due).toBe(true)
  })
  it('istemez: kesinti yok, tahmin toparladı, ses hattı hâlâ kötü, duran ekran, çok geç', () => {
    expect(new Line().run(5_000).run(10_000, { estimate: 5e5 }).due).toBe(false)
    expect(new Line().run(5_000).run(750, { cut: true }).run(5_000, { estimate: 5e5 }).due).toBe(false)
    expect(new Line().run(5_000).run(2_000, { cut: true }).run(6_000, { estimate: 3e6 }).due).toBe(false)
    expect(new Line().run(5_000).run(2_000, { cut: true }).run(6_000, { estimate: 5e5, rtt: 90 }).due).toBe(false)
    expect(new Line().run(5_000).run(2_000, { cut: true }).run(6_000, { estimate: 5e5, rtt: null }).due).toBe(false)
    expect(new Line().run(5_000, { quiet: true }).run(2_000, { cut: true, quiet: true }).run(6_000, { estimate: 5e5 }).due).toBe(false)
    expect(new Line().run(5_000).run(2_000, { cut: true }).run(31_000, { estimate: 3e6 }).run(6_000, { estimate: 5e5 }).due).toBe(false)
  })
})

describe('ping', () => {
  it('saniyede dört soru; tek sıçrama sayılmaz, kalıcı artış yarım saniyede görünür; cevapsız hat görünür kalır', () => {
    const p = new Pinger()
    const ask = (t: number, ms: number | null) => {
      const n = p.next(t)!
      p.asked(2, n, t)
      if (ms !== null) p.answered(2, n, t + ms)
    }
    ask(0, 20)
    expect(p.next(200)).toBeNull()
    ask(250, 20)
    ask(500, 90) // tek sıçrama
    expect(p.rtt(600).get(2)).toBe(20)
    ask(750, 80)
    expect(p.rtt(840).get(2)).toBe(80)
    for (let t = 1_000; t <= 2_000; t += 250) ask(t, 80)
    for (let t = 2_250; t <= 5_000; t += 250) ask(t, null)
    expect(p.rtt(5_000).get(2)).toBeGreaterThan(2_000)
    p.answered(2, 999, 5_000)
    p.asked(5, 77, 5_000)
    expect(p.rtt(5_500).has(5)).toBe(false)
    expect(p.rtt(5_800).get(5)).toBe(800)
    p.gone(5)
    // Tek bir kayıp cevap sonrakiler gelirken yüksek gecikme sayılmaz.
    p.asked(6, 1, 0)
    for (let n = 2; n < 6; n++) (p.asked(6, n, n * 250), p.answered(6, n, n * 250 + 30))
    expect(p.rtt(1_400).get(6)).toBe(30)
    p.gone(6)
    p.answered(3, 1, 5_000)
    expect(p.rtt(5_000).has(3)).toBe(false)
    p.gone(2)
    expect(p.rtt(5_000).size).toBe(0)
  })
})

describe('kare hızına yetişme', () => {
  /** `fps` kare/sn ile `ms` boyunca; `drop`: her kaçıncı kare kodlanamadı */
  const run = (p: PaceWatch, from: number, ms: number, fps: number, drop = 0) => {
    const n = Math.round((ms * fps) / 1000)
    for (let i = 1; i <= n; i++) {
      p.frame(from + (i * 1000) / fps)
      if (!drop || i % drop !== 0) p.output(from + (i * 1000) / fps)
    }
    return from + ms
  }
  it('ekran 10 sn aralıksız hareketliyken hızın %80 altı bildirilir; yetişince silinir', () => {
    const p = new PaceWatch(60)
    let t = run(p, 0, 9_900, 35)
    expect(p.low).toBeNull()
    t = run(p, t, 500, 35)
    expect(p.low).toBe(35)
    t = run(p, t, 20_000, 51) // arada kalan hız uyarıyı yanıp söndürmez
    expect(p.low).toBe(51)
    t = run(p, t, 11_000, 60)
    expect(p.low).toBeNull()
    run(p, t, 20_000, 51)
    expect(p.low).toBeNull()
  })
  it('kodlayıcıdan çıkmayan kareler sayılmaz', () => {
    const p = new PaceWatch(30)
    run(p, 0, 11_000, 30, 3)
    expect(p.low).toBe(20)
  })
  it('duran, ara sıra değişen ya da yazı yazılan ekranda ve kimse izlemezken uyarı yok', () => {
    const p = new PaceWatch(60)
    let t = run(p, 0, 20_000, 1)
    t = run(p, t, 20_000, 8)
    for (let i = 0; i < 10; i++) t = run(p, t, 5_000, 35) + 600
    expect(p.low).toBeNull()
    for (let i = 0; i < 4; i++) {
      t = run(p, t, 6_000, 35)
      expect(p.low).toBeNull()
      p.pause()
    }
  })
  it('izleyen kalmayınca uyarı silinir', () => {
    const p = new PaceWatch(60)
    run(p, 0, 11_000, 35)
    expect(p.low).toBe(35)
    p.pause()
    expect(p.low).toBeNull()
  })
  it('kısa takılmalar ölçümü baştan başlatmaz', () => {
    const p = new PaceWatch(60)
    let t = 0
    for (let i = 0; i < 3; i++) t = run(p, t, 8_000, 30) + 300
    expect(p.low).toBeLessThan(31)
  })
  it('yavaş değişen ekrandan tam hızlı harekete geçiş uyarı vermez', () => {
    const p = new PaceWatch(60)
    let t = run(p, 0, 20_000, 8)
    for (let i = 0; i < 24; i++) {
      t = run(p, t, 500, 60)
      expect(p.low).toBeNull()
    }
  })
  it('kodlayıcı neredeyse hiç yetişmiyorsa da bildirilir', () => {
    const p = new PaceWatch(60)
    for (let i = 1; i <= 660; i++) {
      p.frame((i * 1000) / 60)
      if (i % 12 === 0) p.output((i * 1000) / 60)
    }
    expect(p.low).toBe(5)
  })
  it('ekran durunca uyarı kaybolmaz', () => {
    const p = new PaceWatch(60)
    const t = run(p, 0, 11_000, 30)
    run(p, t + 5_000, 5_000, 60)
    expect(p.low).toBe(30)
  })
})

describe('boyut', () => {
  it('piksel sayısına sığar, oranı korur, büyütmez, çift sayıdır', () => {
    expect(fitSize(1920, 1080, 1080)).toEqual({ width: 1920, height: 1080 })
    expect(fitSize(3840, 2160, 1080)).toEqual({ width: 1920, height: 1080 })
    expect(fitSize(801, 601, 1080)).toEqual({ width: 800, height: 600 })
    const wide = fitSize(3440, 1440, 1080)
    expect(wide.width * wide.height).toBeLessThanOrEqual(1920 * 1080)
    expect(wide.width * wide.height).toBeGreaterThan(1920 * 1080 * 0.98)
    expect(wide.width / wide.height).toBeCloseTo(3440 / 1440, 1)
    expect(fitSize(7680, 1080, 2160).width).toBeLessThanOrEqual(4096)
    expect(fitSize(1, 5000, 720).width).toBe(160) // kodlayıcının açabildiği en küçük
  })
  it('ekrandan büyük ayar gösterilmez', () => {
    const open = (px: number) => ([720, 1080, 1440, 2160] as const).filter((h, i, a) => fitsScreen(h, a[i - 1] ?? null, px))
    expect(open(1366 * 768)).toEqual([720, 1080])
    expect(open(1920 * 1080)).toEqual([720, 1080])
    expect(open(2560 * 1440)).toEqual([720, 1080, 1440])
    expect(open(3840 * 2160)).toEqual([720, 1080, 1440, 2160])
  })
})

describe('donanım testi', () => {
  const names = (q: readonly Quality[]) => q.map((x) => `${x.height}p${x.fps}`)
  it('ölçülen hızın yarısına sığan ayarlar açılır; her çözünürlük ayrı ölçülür', async () => {
    const measure = vi.fn(async (j: { height: number }) => ({ 720: 500, 1080: 121, 1440: 119, 2160: 31 })[j.height] ?? 0)
    const r = await testEncoders(measure)
    expect(r.software).toBe(false)
    expect(names(r.usable)).toEqual(['720p15', '720p30', '720p60', '1080p15', '1080p30', '1080p60', '1440p15', '1440p30', '2160p15'])
    expect(measure).toHaveBeenCalledTimes(4)
  })
  it('High açılamazsa Main denenir; ekran kartı hiç açılamazsa işlemci, en çok 1080p 30', async () => {
    const main = await testEncoders(async ({ choice }) => (choice.hardware && choice.codec.startsWith('avc1.4d') ? 1_000 : 0))
    expect(main).toMatchObject({ software: false, usable: QUALITIES })
    const cpu = await testEncoders(async ({ choice }) => (choice.hardware ? 0 : 70))
    expect(cpu.software).toBe(true)
    expect(names(cpu.usable)).toEqual(['720p15', '720p30', '1080p15', '1080p30'])
    expect((await testEncoders(async () => 0)).usable).toEqual([])
  })
  it('takılan ayar ötekileri düşürmez; iptal hemen döner', async () => {
    vi.useFakeTimers()
    const workers: { dead: boolean }[] = []
    vi.stubGlobal('Worker', class {
      dead = false
      onmessage: ((e: { data: number }) => void) | null = null
      constructor() {
        workers.push(this)
      }
      postMessage(j: { height: number; choice: { hardware: boolean } }) {
        if (j.height === 1080) return // takıldı
        queueMicrotask(() => this.onmessage?.({ data: 1_000 }))
      }
      terminate() {
        this.dead = true
      }
    })
    try {
      const p = runHwTest(new AbortController().signal)
      await vi.advanceTimersByTimeAsync(13_000)
      expect(names((await p).usable)).toEqual(['720p15', '720p30', '720p60', '1440p15', '1440p30', '1440p60', '2160p15', '2160p30', '2160p60'])
      expect(workers.map((w) => w.dead)).toEqual([true, true, true])
      const c = new AbortController()
      const q = runHwTest(c.signal)
      const failed = expect(q).rejects.toThrow('iptal')
      await vi.advanceTimersByTimeAsync(10)
      c.abort()
      await failed
      expect(workers.every((w) => w.dead)).toBe(true)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
  it('saklanan sonuç doğrulanır', () => {
    const ok: HwResult = { machine: 'Kart | 159', tested: '159.0.1.2', software: false, usable: [{ height: 1080, fps: 30 }], runs: 2, at: 5 }
    expect(parseHwResult({ ...ok, runs: undefined, at: undefined })).toEqual({ ...ok, runs: 1, at: 0 })
    expect(parseHwResult(JSON.parse(JSON.stringify(ok)))).toEqual(ok)
    for (const bad of [null, 5, {}, { ...ok, machine: 1 }, { ...ok, software: 'x' }, { ...ok, usable: [{ height: 999, fps: 30 }] }, { ...ok, usable: [null] }, { ...ok, usable: 'x' }, { ...ok, runs: 'x' }, { ...ok, at: null }]) {
      expect(parseHwResult(bad)).toBeNull()
    }
  })
})

describe('yakalama', () => {
  class Track extends EventTarget {
    readyState: 'live' | 'ended' = 'live'
    contentHint = ''
    constructor(readonly kind: string, private readonly settings: Record<string, unknown> = {}) {
      super()
    }
    getSettings = () => this.settings
    applyConstraints = vi.fn(async () => undefined)
    stop() {
      this.readyState = 'ended'
    }
  }
  function screenOf(tracks: Track[]) {
    const ask = vi.fn(async (_: unknown) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === 'video'), getAudioTracks: () => tracks.filter((t) => t.kind === 'audio') }))
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: ask } })
    return ask
  }
  const q: Quality = { height: 1080, fps: 30 }
  const none = () => undefined

  it('uygulama sesinin dışarıda kaldığı doğrulanmadan ses gönderilmez', async () => {
    for (const settings of [{}, { restrictOwnAudio: false }, { restrictOwnAudio: 'true' }]) {
      const sound = new Track('audio', settings)
      expect(audioSafe(sound as never)).toBe(false)
      screenOf([new Track('video'), sound])
      expect(await openCapture(q, true, none, none)).toMatchObject({ audio: 'unsafe', source: { audio: null } })
      expect(sound.readyState).toBe('ended')
    }
    const good = new Track('audio', { restrictOwnAudio: true })
    const ask = screenOf([new Track('video'), good])
    const notes: string[] = []
    const c = await openCapture(q, true, none, (n) => notes.push(n))
    expect(c).toMatchObject({ audio: 'on', source: { audio: good } })
    expect(ask.mock.calls[0][0]).toMatchObject({ audio: { restrictOwnAudio: true, echoCancellation: false }, systemAudio: 'include' })
    good.dispatchEvent(new Event('ended'))
    expect(notes).toEqual(['ended'])
  })
  it('istenmeyen ses durdurulur; görüntü yoksa ya da hemen bittiyse her şey kapanır', async () => {
    const extra = new Track('audio', { restrictOwnAudio: true })
    const ask = screenOf([new Track('video'), extra])
    expect(await openCapture(q, false, none, none)).toMatchObject({ audio: 'off', source: { audio: null } })
    expect(extra.readyState).toBe('ended')
    expect(ask.mock.calls[0][0]).toMatchObject({ audio: false, systemAudio: 'exclude' })
    const alone = new Track('audio', { restrictOwnAudio: true })
    screenOf([alone])
    await expect(openCapture(q, true, none, none)).rejects.toThrow()
    expect(alone.readyState).toBe('ended')
    const dead = new Track('video')
    dead.readyState = 'ended'
    screenOf([dead])
    await expect(openCapture(q, false, none, none)).rejects.toThrow()
  })
  it('büyük ekran, seçilen boyuta indirilerek yakalanır', async () => {
    const v = new Track('video', { width: 3840, height: 2160 })
    screenOf([v])
    await openCapture(q, false, none, none)
    expect(v.applyConstraints).toHaveBeenCalledWith({ width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } })
  })
})

describe('stereo', () => {
  it('yalnızca ses bölümünün Opus satırına eklenir', () => {
    const plain = withStereo(videoSdp('answer', { audio: true }))
    expect(plain).toContain('a=rtpmap:111 opus/48000/2\r\na=fmtp:111 stereo=1;maxaveragebitrate=128000\r\n')
    expect(checkScreenSdp(plain, 'answer').audio).toBe(true)
    const has = withStereo(videoSdp('answer', { audio: true }).replace('opus/48000/2', 'opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1'))
    expect(has).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;maxaveragebitrate=128000\r\n')
    expect(withStereo(videoSdp('answer'))).toBe(videoSdp('answer'))
  })
})
