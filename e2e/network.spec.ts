// Ağ koşulları: elle iletilen kodlarda gecikme (cevap kodu geç yapıştırılır).
import { expect, test } from '@playwright/test'
import { accept, allConnected, closeAll, createRoom, hears, join, logs, newUser, snap, until, type User } from './helpers'

let users: User[] = []

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    for (const u of users) await info.attach(`günlük-${u.nick}`, { body: await logs(u).catch(() => '(okunamadı)'), contentType: 'text/plain' })
  }
  await closeAll(users)
  users = []
})

test('cevap kodu geç yapıştırılsa da bağlantı kurulur (katılan cevapsız denetimlerde vazgeçmez)', async ({ browser }) => {
  test.setTimeout(120_000)
  const alp = await newUser(browser, 'Alp')
  // Mert'in denetimleri Alp'e ulaşamaz: Alp'in modeminin, henüz konuşmadığı adresten gelen
  // paketleri düşürmesinin taklidi. Alp cevabı yapıştırıp denetime başlayınca yol açılır.
  const mert = await newUser(browser, 'Mert', { breakRemote: true })
  users = [alp, mert]
  const code = await createRoom(alp)
  const answer = await join(mert, code)

  // Chromium cevapsız denetimleri ~15 sn sonra bırakır; eskiden oda burada kapanıyordu.
  await expect.poll(() => logs(mert), { message: 'kurulum turu cevapsız kaldı', timeout: 30_000, intervals: [500] }).toContain('cevapsız kaldı')
  await mert.page.waitForTimeout(4_000)
  expect((await snap(mert)).phase).toBe('joining')

  await accept(alp, answer)
  await until(mert, (s) => s.phase === 'in-room', 'geç yapıştırmadan sonra odaya girdi', 30_000)
  await allConnected([alp, mert], 2)
  await hears(alp, 'Mert')
  await hears(mert, 'Alp')
  expect(await logs(mert)).toContain('Bağlantı yolu:')
  expect(await logs(alp)).toContain('Bağlantı yolu:')
})
