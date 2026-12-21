// Tek tıkla katılma, gerçek WebRTC ile (UYELIK §6). Rust yerine test: komutları alır, olayları
// karşı sayfaya iletir. Asıl sınanan: Rust'ın kabulü beklenirken iki taraf da karşıya ses
// göndermez; kabulden sonra iki yönde de ses gider.
import { expect, test, type Page } from '@playwright/test'
import { closeAll, newUser, snap, until, type User } from './helpers'

type Cmd = { name: string; args: Record<string, unknown> }
type AlpJoin = {
  __alp: {
    joinNotice: (n: unknown) => void
    createRoom: () => Promise<void>
    joinFriend: (id: string, nick: string) => Promise<boolean>
    audio: () => Promise<Record<number, { connected: boolean; energy: number; packets: number }>>
  }
}

/** Sayfanın katılma komutlarını yakalar; her komut için test bir cevap (ya da bekletme) verir. */
async function bridge(u: User, reply: (c: Cmd) => Promise<unknown>) {
  const seen: Cmd[] = []
  await u.page.exposeFunction('__alpJoinCmd', async (name: string, args: Record<string, unknown>) => {
    const c = { name, args }
    seen.push(c)
    return reply(c)
  })
  return seen
}
const notify = (p: Page, n: unknown) => p.evaluate((x) => (window as unknown as AlpJoin).__alp.joinNotice(x), n)
const audio = (u: User) => u.page.evaluate(() => (window as unknown as AlpJoin).__alp.audio())

test('neither side sends audio until Rust admits the friend', async ({ browser }) => {
  const host = await newUser(browser, 'Ali', { fakeJoin: true, mode: 'open' })
  const guest = await newUser(browser, 'Veli', { fakeJoin: true, mode: 'open' })
  const H = 11 // sahipteki deneme numarası
  const G = 21 // katılandaki
  let admit!: () => void
  const admitted = new Promise<void>((r) => (admit = r))
  let admitAsked = false
  try {
    await bridge(host, async (c) => {
      if (c.name === 'account_join_offer') await notify(guest.page, { kind: 'join-offer', key: G, sdp: c.args.sdp })
      if (c.name === 'account_join_finish' && c.args.key === H && c.args.ok) {
        admitAsked = true
        await admitted // Rust'ın kabulü bekletilir
      }
      return null
    })
    await bridge(guest, async (c) => {
      if (c.name === 'account_join_request') {
        setTimeout(() => void notify(host.page, { kind: 'join-make-offer', key: H, friend: 'accVeli', nick: 'Veli' }), 50)
        return G
      }
      if (c.name === 'account_join_answer') await notify(host.page, { kind: 'join-answer', key: H, sdp: c.args.sdp })
      return null
    })

    await host.page.evaluate(() => (window as unknown as AlpJoin).__alp.createRoom())
    await until(host, (s) => s.phase === 'in-room' && s.isHost, 'oda kuruldu')
    expect(await guest.page.evaluate(() => (window as unknown as AlpJoin).__alp.joinFriend('accAli', 'Ali'))).toBe(true)

    // Bağlantı kurulur, "hello" gelir, sahip Rust'a sorar ve cevap bekler.
    await expect.poll(() => admitAsked, { timeout: 30_000, message: 'host asked Rust to admit' }).toBe(true)
    await expect.poll(async () => (await audio(guest))[-1]?.connected ?? false, { timeout: 20_000 }).toBe(true)
    expect((await snap(host)).members.length, 'not a member before admission').toBe(0)
    // Bu bağlantı baştan beri tutulmalıydı: toplam enerji (sızıntı olup bitmiş olsa da görünür).
    await guest.page.waitForTimeout(2500)
    const g = (await audio(guest))[-1]
    const hh = (await audio(host))[-1000 - H]
    expect(g, 'guest-side pending link stats').toBeDefined()
    expect(g.connected, 'guest link still connected').toBe(true)
    // Çalınmayan uzak ses için tarayıcı enerjiyi hesaplamaz: asıl ölçü gelen ses paketleri.
    expect(g.packets, 'guest received host audio packets before admission').toBe(0)
    expect(g.energy, 'guest received host audio before admission').toBeLessThan(1e-6)
    expect(hh, 'host-side pending link stats').toBeDefined()
    expect(hh.connected, 'host link connected').toBe(true)
    expect(hh.packets, 'host received guest audio packets before admission').toBe(0)
    expect(hh.energy, 'host received guest audio before admission').toBeLessThan(1e-6)
    expect((await snap(host)).members.length, 'still not a member').toBe(0)
    expect((await snap(guest)).phase, 'guest still joining').toBe('joining')

    admit()
    await until(guest, (s) => s.phase === 'in-room', 'katılan odada')
    await until(host, (s) => s.members.some((m) => m.nick === 'Veli'), 'sahip üyeyi gördü')
    const id = (await snap(guest)).hostId
    const c = (await audio(guest))[id]
    await expect
      .poll(
        async () => {
          const d = (await audio(guest))[id]
          return !!d && d.energy > c.energy && d.packets > c.packets
        },
        { timeout: 10_000, message: 'guest hears the host after admission' },
      )
      .toBe(true)
    // Ters yön: sahip de katılanı duyar (sahte mikrofonlar gerçekten ses üretiyor).
    const gid = (await snap(host)).members.find((m) => m.nick === 'Veli')!.id
    const e = (await audio(host))[gid]
    await expect
      .poll(
        async () => {
          const f = (await audio(host))[gid]
          return !!f && f.energy > e.energy && f.packets > e.packets
        },
        { timeout: 10_000, message: 'host hears the guest after admission' },
      )
      .toBe(true)
  } finally {
    admit()
    await closeAll([host, guest])
  }
})
