// Oda senaryoları: her test birkaç bağımsız "kullanıcı" (tarayıcı bağlamı) ile çalışır.
import { expect, test } from '@playwright/test'
import { accept, addToRoom, allConnected, closeAll, createRoom, doesNotHear, hears, join, logs, newUser, snap, until, type User } from './helpers'

let users: User[] = []

test.afterEach(async ({}, info) => {
  // Başarısız testte her kullanıcının günlüğünü rapora ekle (sorun ayıklamak için).
  if (info.status !== info.expectedStatus) {
    for (const u of users) await info.attach(`günlük-${u.nick}`, { body: await logs(u).catch(() => '(okunamadı)'), contentType: 'text/plain' })
  }
  await closeAll(users)
  users = []
})

test('1:1 görüşme: bağlanır, ses iki yönlü akar, üye ayrılınca host görür', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]

  const invite = await createRoom(alp)
  const answer = await join(mert, invite)
  await accept(alp, answer)
  await allConnected([alp, mert], 2)

  await hears(alp, 'Mert')
  await hears(mert, 'Alp')

  const m = await snap(mert)
  expect(m.hostId).toBe(1)
  expect(m.members[0].nick).toBe('Alp')

  // Üye ayrılır → host'ta liste boşalır, host odada kalır.
  await mert.page.getByRole('button', { name: 'Ayrıl' }).click()
  await until(mert, (s) => s.phase === 'idle', 'ayrıldı')
  await until(alp, (s) => s.phase === 'in-room' && s.members.length === 0, 'üye listesi boşaldı', 10_000)
})

test('3 kişilik oda: üyeler arası bağlantı kendiliğinden kurulur, herkes herkesi duyar', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]

  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)
  await allConnected(users, 3)

  // Mert ile Deniz arasında ek kod paylaşılmadı; bağlantı host üzerinden eşleştirildi.
  await hears(mert, 'Deniz')
  await hears(deniz, 'Mert')
  await hears(deniz, 'Alp')
  await hears(alp, 'Deniz')
})

test('susturma: ses gerçekten kesilir, durum diğerlerine iletilir; sağırlaştırma mikrofonu da kapatır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await hears(alp, 'Mert')

  await mert.page.getByRole('button', { name: 'Mikrofon' }).click()
  await until(alp, (s) => s.members[0]?.muted === true, 'Mert susturuldu görünüyor', 10_000)
  await doesNotHear(alp, 'Mert')

  await mert.page.getByRole('button', { name: 'Mikrofon' }).click()
  await until(alp, (s) => s.members[0]?.muted === false, 'Mert sesi açtı görünüyor', 10_000)
  await hears(alp, 'Mert')

  // Sağırlaştırma: hem duymaz hem de mikrofonu kapanır.
  await mert.page.getByRole('button', { name: 'Sağırlaştır' }).click()
  await until(alp, (s) => s.members[0]?.deafened === true, 'Mert sağırlaştırdı görünüyor', 10_000)
  await doesNotHear(alp, 'Mert')
})

test('üye aniden kapanırsa host ve diğerleri onu listeden çıkarır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)

  await deniz.ctx.close()
  users = [alp, mert]
  await until(alp, (s) => s.phase === 'in-room' && s.members.length === 1, 'Deniz host listesinden çıktı', 25_000)
  await until(mert, (s) => s.phase === 'in-room' && s.members.length === 1 && s.members[0].nick === 'Alp', 'Deniz Mert listesinden çıktı', 25_000)
  await hears(mert, 'Alp')
})

test('çıkarma: çıkarılan bilgilendirilir, diğerleri onunla bağlantıyı keser', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)

  const card = alp.page.locator('.member', { hasText: 'Deniz' })
  await card.hover()
  await card.getByRole('button', { name: /odadan çıkar/ }).click()
  await card.getByRole('button', { name: 'Çıkar', exact: true }).click()

  await until(deniz, (s) => s.phase === 'ended' && s.notice.includes('çıkardı'), 'çıkarıldığını gördü', 10_000)
  await until(mert, (s) => s.members.length === 1 && !s.members.some((m) => m.nick === 'Deniz'), 'Deniz listeden çıktı', 10_000)
  await until(alp, (s) => s.members.length === 1, 'host listesi güncellendi', 10_000)
})

test('host devri: oda yeni host ile sürer, yeni host davet edebilir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)

  // Bağlantı raporlarının host'a ulaşması için kısa süre tanı.
  await alp.page.getByRole('button', { name: 'Ayrıl' }).click()
  const opt = alp.page.locator('label.opt', { hasText: 'Mert' })
  await expect(opt).toBeVisible({ timeout: 10_000 })
  await opt.click()
  await alp.page.getByRole('button', { name: 'Devret ve ayrıl' }).click()

  await until(alp, (s) => s.phase === 'idle' && s.notice.includes('devredildi'), 'devretti', 15_000)
  const m = await until(mert, (s) => s.isHost && s.members.length === 1, 'yeni host oldu', 15_000)
  expect(m.epoch).toBe(2)
  await until(deniz, (s) => s.hostId === m.selfId && s.members.length === 1 && s.members[0].link === 'connected', 'yeni host ile devam', 15_000)
  await hears(deniz, 'Mert')

  // Yeni host yeni birini davet edebilir.
  const can = await newUser(browser, 'Can')
  users.push(can)
  await addToRoom(mert, can, 3)
  await allConnected([mert, deniz, can], 3)
  await hears(can, 'Deniz')
})

test('odayı kapatma: herkes bilgilendirilir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)

  await alp.page.getByRole('button', { name: 'Ayrıl' }).click()
  await alp.page.getByRole('button', { name: 'Odayı kapat' }).click()
  await until(alp, (s) => s.phase === 'idle', 'kapattı', 10_000)
  await until(mert, (s) => s.phase === 'ended' && s.notice.includes('kapattı'), 'oda kapandı bildirimi', 10_000)
})

test('giriş ve çıkış sesi: odadakiler duyar; giren kendi girişini, sağırlaştıran hiçbir şeyi duymaz', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  // Çalınan notaların ilki sesin türünü verir: 523 giriş, 784 çıkış.
  for (const u of users) {
    await u.page.evaluate(() => {
      const w = window as unknown as { __notes: number[] }
      w.__notes = []
      const start = OscillatorNode.prototype.start
      const set = AudioParam.prototype.setValueAtTime
      const first = new WeakMap<AudioParam, number>()
      AudioParam.prototype.setValueAtTime = function (v, t) {
        if (!first.has(this)) first.set(this, v)
        return set.call(this, v, t)
      }
      OscillatorNode.prototype.start = function (t) {
        w.__notes.push(first.get(this.frequency) ?? 0)
        start.call(this, t)
      }
    })
  }
  const heard = (u: (typeof users)[number], notes: number[]) =>
    expect.poll(() => u.page.evaluate(() => (window as unknown as { __notes: number[] }).__notes), { message: u.nick, timeout: 25_000 }).toEqual(notes)

  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await heard(alp, [523])
  await alp.page.waitForTimeout(600) // 500 ms içindeki aynı tür sesler birleşir
  await addToRoom(alp, deniz, 3)
  await heard(alp, [523, 523])
  await heard(mert, [523])
  await heard(deniz, [])

  await mert.page.getByRole('button', { name: 'Sağırlaştır' }).click()
  await deniz.page.getByRole('button', { name: 'Ayrıl' }).click()
  await heard(alp, [523, 523, 784])
  await until(mert, (s) => s.members.length === 1, 'Deniz listeden çıktı', 10_000)
  await heard(mert, [523])

  // Oda kapanınca kalan da duyar.
  await mert.page.getByRole('button', { name: 'Sağırlaştır' }).click()
  await alp.page.getByRole('button', { name: 'Ayrıl' }).click()
  await alp.page.getByRole('button', { name: 'Odayı kapat' }).click()
  await heard(mert, [523, 784])
  await heard(alp, [523, 523, 784])
})

test('host aniden kapanırsa oda diğerleri için kapanır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)

  await alp.ctx.close() // uygulama/pencere aniden kapandı
  users = [mert, deniz]
  for (const u of users) await until(u, (s) => s.phase === 'ended' && s.error.includes('Oda sahibi'), 'oda kapandı', 25_000)
})

test('hatalı kodlar anlaşılır hata verir, mikrofon açılmaz', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]

  const joinBox = mert.page.getByPlaceholder('Sana gönderilen davet kodunu buraya yapıştır')
  await joinBox.fill('merhaba bu bir kod değil')
  await mert.page.getByRole('button', { name: 'Katıl' }).click()
  await until(mert, (s) => s.phase === 'idle' && s.error.length > 0, 'hata gösterildi', 5_000)

  // Davet kodunu bozarak (ortasından bir karakter değiştirerek) yapıştır.
  const invite = await createRoom(alp)
  const broken = invite.slice(0, 40) + (invite[40] === 'A' ? 'B' : 'A') + invite.slice(41)
  await joinBox.fill(broken)
  await mert.page.getByRole('button', { name: 'Katıl' }).click()
  await until(mert, (s) => s.phase === 'idle' && s.error.includes('bozulmuş'), 'kontrol toplamı hatası', 5_000)

  // Davet kodunu host'un kendi "cevap" kutusuna yapıştırmak.
  await accept(alp, invite)
  await until(alp, (s) => s.invites[0]?.error.includes('CEVAP'), 'yanlış tür hatası', 5_000)
})

test('8 kişilik dolu oda: tam mesh, 9. kişi için davet açılamaz', async ({ browser }) => {
  test.setTimeout(300_000)
  const names = ['Alp', 'Mert', 'Deniz', 'Can', 'Ece', 'Ali', 'Su', 'Ela']
  users = []
  for (const n of names) users.push(await newUser(browser, n))
  await createRoom(users[0])
  for (let i = 1; i < users.length; i++) await addToRoom(users[0], users[i], i + 1)
  await allConnected(users, 8, 90_000)
  await hears(users[7], 'Mert')
  await hears(users[1], 'Ela')
  await hears(users[4], 'Su')

  // Oda dolu: davet düğmeleri yok, panelde "dolu" bilgisi.
  const host = users[0].page
  await expect(host.getByRole('button', { name: 'Yeni davet' })).toHaveCount(0)
  await expect(host.getByRole('button', { name: 'Davet et' })).toHaveCount(0)
  expect((await snap(users[0])).invites.length).toBe(0)
})

test('gürültü bastırma modu diğerlerine görünür ve görüşme sırasında değişince güncellenir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp') // standart (test varsayılanı)
  const mert = await newUser(browser, 'Mert', { noise: 'off' })
  const ece = await newUser(browser, 'Ece')
  users = [alp, mert, ece]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, ece, 3)

  const mertCard = alp.page.locator('.member', { hasText: 'Mert' })
  const alpCard = mert.page.locator('.member', { hasText: 'Alp' })
  await expect(mertCard.getByText('Gürültü bastırma: kapalı')).toBeVisible()
  await expect(alpCard.getByText('Gürültü bastırma: standart')).toBeVisible()
  // Host'suz üye–üye bağlantısında da (durum, kanal açılışında doğrudan karşıdan gelir).
  await expect(ece.page.locator('.member', { hasText: 'Mert' }).getByText('Gürültü bastırma: kapalı')).toBeVisible()
  await expect(mert.page.locator('.member', { hasText: 'Ece' }).getByText('Gürültü bastırma: standart')).toBeVisible()

  // Mert görüşmede standarda geçer: Alp'in gördüğü not güncellenir.
  await mert.page.getByRole('button', { name: /Ayarlar/ }).first().click()
  await mert.page.getByRole('button', { name: /^Standart/ }).click()
  await expect(mertCard.getByText('Gürültü bastırma: standart')).toBeVisible({ timeout: 10_000 })
  await expect(ece.page.locator('.member', { hasText: 'Mert' }).getByText('Gürültü bastırma: standart')).toBeVisible({ timeout: 10_000 })
  expect((await snap(alp)).members.find((m) => m.nick === 'Mert')).toMatchObject({ noise: 'webrtc' })
})
