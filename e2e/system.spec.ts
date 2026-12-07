// Aşama 3 (sağlamlık): ekran kilidi, uyku ve oda içi bildirimler.
// Windows olayları (syswatch.rs) testte geliştirme kancasıyla taklit edilir.
import { expect, test } from '@playwright/test'
import { addToRoom, closeAll, createRoom, doesNotHear, hears, join, logs, newUser, snap, systemEvent, until, type User } from './helpers'

let users: User[] = []

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    for (const u of users) await info.attach(`günlük-${u.nick}`, { body: await logs(u).catch(() => '(okunamadı)'), contentType: 'text/plain' })
  }
  await closeAll(users)
  users = []
})

test('ekran kilitlenince mikrofon kapanır, kilit açılınca geri gelir; susturma korunur', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await hears(alp, 'Mert')

  await systemEvent(mert, 'lock')
  await until(mert, (s) => !s.micOpen, 'kilitte mikrofon kapalı', 5_000)
  await doesNotHear(alp, 'Mert')
  // Kilit karşı tarafa "susturuldu" olarak yansımaz (kullanıcının seçimi değil).
  expect((await snap(alp)).members[0].muted).toBe(false)

  await systemEvent(mert, 'unlock')
  await until(mert, (s) => s.micOpen, 'kilit açılınca mikrofon açık', 5_000)
  await hears(alp, 'Mert')

  // Kullanıcı kendisi susturduysa kilit açılınca da susturulmuş kalır.
  await mert.page.getByRole('button', { name: 'Mikrofon' }).click()
  await systemEvent(mert, 'lock')
  await systemEvent(mert, 'unlock')
  const m = await snap(mert)
  expect(m.muted).toBe(true)
  expect(m.micOpen).toBe(false)
  await doesNotHear(alp, 'Mert')
})

test('üye uykuya geçerse hemen ayrılır; host bunu beklemeden görür', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)

  const t0 = Date.now()
  await systemEvent(mert, 'suspend')
  await until(mert, (s) => s.phase === 'ended' && /uyku/.test(s.notice), 'uyku bildirimi', 5_000)
  // Bağlantı kopma süresi (15–20 sn) beklenmez: bye hemen gider.
  const a = await until(alp, (s) => s.members.length === 0, 'Mert listeden çıktı', 5_000)
  expect(Date.now() - t0).toBeLessThan(5_000)
  expect(a.infos.some((i) => i.text === 'Mert odadan ayrıldı.')).toBe(true)
  await expect(mert.page.getByText('Bilgisayar uyku moduna geçtiği için odadan çıkıldı.')).toBeVisible()
})

test('host uykuya geçerse oda herkes için hemen kapanır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await addToRoom(alp, deniz, 3)

  await systemEvent(alp, 'suspend')
  await until(alp, (s) => s.phase === 'ended' && /uyku/.test(s.notice), 'host uyku bildirimi', 5_000)
  for (const u of [mert, deniz]) {
    await until(u, (s) => s.phase === 'ended' && /kapattı/.test(s.notice), 'oda kapandı', 5_000)
  }
})

test('oda içi bildirimler: katılma ve ayrılma diğerlerine gösterilir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  const deniz = await newUser(browser, 'Deniz')
  users = [alp, mert, deniz]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)
  await until(alp, (s) => s.infos.some((i) => i.text === 'Mert odaya katıldı.'), 'host: Mert katıldı')
  // Katılan kişi, zaten odada olanlar için "katıldı" bildirimi görmez.
  expect((await snap(mert)).infos).toHaveLength(0)

  await addToRoom(alp, deniz, 3)
  await until(mert, (s) => s.infos.some((i) => i.text === 'Deniz odaya katıldı.'), 'Mert: Deniz katıldı')
  await expect(mert.page.getByText('Deniz odaya katıldı.')).toBeVisible()

  await deniz.page.getByRole('button', { name: 'Ayrıl' }).click()
  await until(mert, (s) => s.infos.some((i) => i.text === 'Deniz odadan ayrıldı.'), 'Mert: Deniz ayrıldı', 10_000)
  await until(alp, (s) => s.infos.some((i) => i.text === 'Deniz odadan ayrıldı.'), 'host: Deniz ayrıldı', 10_000)
})

test('uyku olayı kaçmış olsa bile uyanınca eski görüşme sonlandırılır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)

  await systemEvent(mert, 'resume')
  await until(mert, (s) => s.phase === 'ended' && /uyandı/.test(s.notice), 'uyanınca görüşme bitti', 5_000)
  await until(alp, (s) => s.members.length === 0, 'Mert listeden çıktı', 5_000)
})

test('katılma aşamasında uykuya geçilirse katılma iptal edilir, mikrofon kapanır', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const invite = await createRoom(alp)
  await join(mert, invite) // cevap kodu hazır, host henüz kabul etmedi
  expect((await snap(mert)).phase).toBe('joining')

  await systemEvent(mert, 'suspend')
  await until(mert, (s) => s.phase === 'ended' && /uyku/.test(s.notice), 'katılma iptal', 5_000)
  // Mikrofon parçası durdurulmuş olmalı (canlı ses parçası kalmamalı).
  const live = await mert.page.evaluate(() => (window as unknown as { __alp: { liveTracks: () => number } }).__alp.liveTracks())
  expect(live).toBe(0)
})

test('WebView2 gerekli bir özelliği sağlamıyorsa uyumluluk ekranı gösterilir', async ({ browser }) => {
  const ctx = await browser.newContext({ permissions: ['microphone'] })
  await ctx.addInitScript(() => {
    // Eski bir WebView2'yi taklit et: deflate-raw sıkıştırma yok.
    const Orig = CompressionStream
    ;(window as unknown as { CompressionStream: unknown }).CompressionStream = class extends Orig {
      constructor(f: CompressionFormat) {
        if (f === 'deflate-raw') throw new TypeError('unsupported')
        super(f)
      }
    }
  })
  const page = await ctx.newPage()
  users = [{ nick: 'Eski', ctx, page }]
  await page.goto('/')
  await expect(page.getByText('Bu bilgisayarda alp voice çalışamıyor')).toBeVisible()
  await expect(page.getByText(/CompressionStream deflate-raw/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Oda kur' })).toHaveCount(0)
})

test('Hakkında: açık kaynak lisansları uygulamanın içinden okunabilir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  users = [alp]
  await alp.page.getByRole('button', { name: /Ayarlar/ }).first().click()
  await alp.page.getByRole('tab', { name: 'Hakkında' }).click()
  await expect(alp.page.getByText('MIT lisansı')).toBeVisible()
  await alp.page.getByRole('button', { name: 'Lisansları göster' }).click()
  const notices = alp.page.getByTestId('notices')
  await expect(notices).toContainText('alp voice: third-party notices')
  for (const part of ['GTCRN', 'WebView2LoaderStatic.lib', 'tauri ', 'svelte ', 'Permission is hereby granted']) await expect(notices).toContainText(part)
  await alp.page.getByRole('button', { name: 'Lisansları gizle' }).click()
  await expect(notices).toHaveCount(0)
})

test('arayüz: ayrılma penceresi Esc ile kapanır, tuş yakalama sekme değişince biter, odadayken ad değiştirilemez', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  await createRoom(alp)
  await addToRoom(alp, mert, 2)

  // Ayrılma penceresi: odak içeride, Esc kapatır, oda sürer.
  await alp.page.getByRole('button', { name: 'Ayrıl' }).click()
  const dialog = alp.page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('radio')).toBeFocused()
  await alp.page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect((await snap(alp)).phase).toBe('in-room')

  // Bas-konuş tuşu yakalanırken sekme değişirse yakalama biter; başka sekmede yazılan harf tuş olmaz.
  await mert.page.getByRole('button', { name: /Ayarlar/ }).first().click()
  await mert.page.getByRole('tab', { name: 'Konuşma' }).click()
  await mert.page.getByRole('button', { name: /Bas-konuş/ }).first().click()
  const before = (await mert.page.locator('.key').textContent())?.trim()
  await mert.page.getByRole('button', { name: 'Değiştir' }).click()
  await mert.page.getByRole('tab', { name: 'Profil' }).click()
  await mert.page.keyboard.press('x')
  await mert.page.getByRole('tab', { name: 'Konuşma' }).click()
  await expect(mert.page.locator('.key')).toHaveText(before!)

  // Odadayken takma ad kilitli.
  await mert.page.getByRole('tab', { name: 'Profil' }).click()
  await expect(mert.page.getByLabel('Takma adın')).toBeDisabled()
  await expect(mert.page.getByText('Odadayken değiştirilemez')).toBeVisible()
})
