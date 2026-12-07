// Uçtan uca test yardımcıları: her kullanıcı ayrı bir tarayıcı bağlamında (ayrı bilgisayar gibi).
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test'

export interface Snapshot {
  phase: 'idle' | 'joining' | 'in-room' | 'ended'
  selfId: number
  hostId: number
  epoch: number
  isHost: boolean
  members: { id: number; nick: string; link: string; muted: boolean; deafened: boolean; noise: string | null }[]
  invites: { key: string; step: string; error: string }[]
  error: string
  notice: string
  muted: boolean
  micOpen: boolean
  hostReconnectUntil: number
  infos: { id: number; text: string }[]
}

export interface MicStats {
  mode: string
  wanted: string
  blocks: number
  maxMs: number
  over: number
  underruns: number
  vad: number
  latencyMs: number
}

export interface User {
  nick: string
  ctx: BrowserContext
  page: Page
}

type AlpWindow = Window & {
  __alp: {
    snapshot: () => Snapshot
    audio: () => Promise<Record<number, { connected: boolean; energy: number; packets: number }>>
    logs: () => { t: string; msg: string; level: string }[]
    system: (kind: 'lock' | 'unlock' | 'suspend' | 'resume') => void
    mic: () => MicStats | null
    breakNoise: () => void
  }
}

/**
 * Yeni kullanıcı: ayrı bağlam, takma ad girilmiş ana sayfa. STUN kapalı (aynı bilgisayarda gereksiz
 * ve yavaş). `flags` geliştirme kancalarını açar (ör. `breakRemote`: karşının adaylarına ulaşılamaz).
 */
export async function newUser(browser: Browser, nick: string, flags: Record<string, boolean | string | number> = {}): Promise<User> {
  const ctx = await browser.newContext({ permissions: ['microphone'] })
  await ctx.addInitScript((f) => {
    // Varsayılan gürültü bastırma yapay zekâ; sahte mikrofonun bip sesini gürültü sayıp sildiği için
    // bip ile ses denetleyen testler yerleşik bastırmayla koşar (ses testleri kendi modunu verir).
    ;(window as unknown as { __ALP_E2E__: unknown }).__ALP_E2E__ = { noStun: true, noise: 'webrtc', ...f }
  }, flags)
  const page = await ctx.newPage()
  await page.goto('/')
  await page.waitForFunction(() => 'snapshot' in ((window as unknown as AlpWindow).__alp ?? {}))
  const input = page.getByPlaceholder('Diğerlerinin göreceği ad')
  await input.fill(nick)
  await input.blur()
  return { nick, ctx, page }
}

export function snap(u: User): Promise<Snapshot> {
  return u.page.evaluate(() => (window as unknown as AlpWindow).__alp.snapshot())
}

export function micStats(u: User): Promise<MicStats | null> {
  return u.page.evaluate(() => (window as unknown as AlpWindow).__alp.mic())
}

/** Gürültü bastırmanın görüşme sırasında bozulmasını taklit eder (ses bağlamı kapanır). */
export function breakNoise(u: User): Promise<void> {
  return u.page.evaluate(() => (window as unknown as AlpWindow).__alp.breakNoise())
}

export function logs(u: User): Promise<string> {
  return u.page.evaluate(() =>
    (window as unknown as AlpWindow).__alp
      .logs()
      .reverse()
      .map((l) => `${l.t} [${l.level}] ${l.msg}`)
      .join('\n'),
  )
}

/** Bir koşul sağlanana kadar bekle (durum anlık görüntüsü üzerinden). */
export async function until(u: User, pred: (s: Snapshot) => boolean, message: string, timeout = 30_000): Promise<Snapshot> {
  await expect.poll(async () => pred(await snap(u)), { message: `${u.nick}: ${message}`, timeout, intervals: [250] }).toBe(true)
  return snap(u)
}

/** Host: oda kurar; ilk davet hazır olunca kodu döndürür. */
export async function createRoom(host: User): Promise<string> {
  await host.page.getByRole('button', { name: 'Oda kur' }).click()
  await until(host, (s) => s.phase === 'in-room' && s.isHost, 'oda kuruldu')
  return readInviteCode(host)
}

/** Host: panelde hazır olan (tek) davetin kodunu okur. */
export async function readInviteCode(host: User): Promise<string> {
  const box = host.page.locator('aside.panel textarea[readonly]').first()
  await expect(box).toHaveValue(/^ALPV1\./, { timeout: 20_000 })
  return box.inputValue()
}

/** Host: yeni bir davet açar ve kodunu döndürür (önceki davetler kabul edilmiş olmalı). */
export async function newInvite(host: User): Promise<string> {
  const panelBtn = host.page.getByRole('button', { name: 'Yeni davet' })
  const headerBtn = host.page.getByRole('button', { name: 'Davet et' })
  if (await panelBtn.isVisible()) await panelBtn.click()
  else await headerBtn.click()
  return readInviteCode(host)
}

/** Katılan: davet kodunu yapıştırır, cevap kodunu döndürür. */
export async function join(u: User, inviteCode: string): Promise<string> {
  await u.page.getByPlaceholder('Sana gönderilen davet kodunu buraya yapıştır').fill(inviteCode)
  await u.page.getByRole('button', { name: 'Katıl' }).click()
  const box = u.page.locator('textarea[readonly]').first()
  await expect(box).toHaveValue(/^ALPV1\./, { timeout: 20_000 })
  return box.inputValue()
}

/** Host: panelde bekleyen (tek) davete cevap kodunu yapıştırır. */
export async function accept(host: User, answerCode: string): Promise<void> {
  await host.page.locator('aside.panel textarea[placeholder="Cevap kodu"]').first().fill(answerCode)
  await host.page.locator('aside.panel').getByRole('button', { name: 'Bağlan' }).first().click()
}

/** Tam katılma: davet → cevap → host kabul eder → katılan odaya girer ve herkesle bağlanır. */
export async function addToRoom(host: User, u: User, expectedSize: number): Promise<void> {
  const code = (await snap(host)).invites.some((i) => i.step === 'ready') ? await readInviteCode(host) : await newInvite(host)
  const answer = await join(u, code)
  await accept(host, answer)
  await until(u, (s) => s.phase === 'in-room', 'odaya girdi')
  await allConnected([host, u], expectedSize)
}

/** Odadaki herkes diğer herkese bağlı mı (her kullanıcı N-1 bağlı üye görüyor mu). */
export async function allConnected(users: User[], size: number, timeout = 45_000): Promise<void> {
  for (const u of users) {
    await until(u, (s) => s.phase === 'in-room' && s.members.length === size - 1 && s.members.every((m) => m.link === 'connected'), `${size - 1} üyeyle bağlı`, timeout)
  }
}

/**
 * `listener`, `speakerNick` kişisinden gerçekten ses alıyor mu: alınan ses enerjisi ve paket sayısı
 * zamanla artmalı (sahte mikrofonun bip sesi).
 */
export async function hears(listener: User, speakerNick: string): Promise<void> {
  const id = (await snap(listener)).members.find((m) => m.nick === speakerNick)?.id
  expect(id, `${listener.nick}, ${speakerNick} kişisini üye listesinde görmüyor`).toBeTruthy()
  const read = () => listener.page.evaluate(() => (window as unknown as AlpWindow).__alp.audio())
  const a = (await read())[id!]
  expect(a?.connected, `${listener.nick} → ${speakerNick} bağlantısı yok`).toBe(true)
  await expect
    .poll(
      async () => {
        const b = (await read())[id!]
        return !!b && b.packets > a.packets && b.energy > a.energy
      },
      { message: `${listener.nick}, ${speakerNick} kişisinden ses almıyor`, timeout: 10_000, intervals: [500] },
    )
    .toBe(true)
}

/** `listener`, `speakerNick` kişisinden ses ALMIYOR mu (ör. susturulmuşken): enerji artmamalı. */
export async function doesNotHear(listener: User, speakerNick: string): Promise<void> {
  const id = (await snap(listener)).members.find((m) => m.nick === speakerNick)?.id
  expect(id).toBeTruthy()
  const read = () => listener.page.evaluate(() => (window as unknown as AlpWindow).__alp.audio())
  // Susturma yeni uygulandıysa birkaç yüz ms'lik ses yolda olabilir.
  await listener.page.waitForTimeout(800)
  const a = (await read())[id!]
  await listener.page.waitForTimeout(2500)
  const b = (await read())[id!]
  expect(b.packets, 'bağlantı canlı olmalı (paketler gelmeye devam eder)').toBeGreaterThan(a.packets)
  expect(b.energy - a.energy, `${listener.nick}, susturulmuş ${speakerNick} kişisinden yine de ses alıyor`).toBeLessThan(1e-6)
}

/** Windows kilit/uyku olayını taklit eder (gerçekte Rust tarafındaki syswatch gönderir). */
export function systemEvent(u: User, kind: 'lock' | 'unlock' | 'suspend' | 'resume'): Promise<void> {
  return u.page.evaluate((k) => (window as unknown as AlpWindow).__alp.system(k), kind)
}

export async function closeAll(users: User[]): Promise<void> {
  await Promise.all(users.map((u) => u.ctx.close().catch(() => undefined)))
}
