// Ses hattı: gürültü bastırma zinciri gerçek görüşmede (docs/MIMARI.md §7.4).
// Sahte mikrofon bip yerine gürültülü konuşma kaydı çalar: yapay zekâ bip sesini gürültü sayıp
// bastırdığı için "duyuyor mu" denetimi konuşmayla yapılır.
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { accept, allConnected, breakNoise, closeAll, createRoom, doesNotHear, hears, join, logs, micStats, newUser, snap, until, type User } from './helpers'

const FIXTURE = path.resolve('e2e/fixtures/konusma-gurultu.wav')

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      `--use-file-for-fake-audio-capture=${FIXTURE}`,
    ],
  },
})

let users: User[] = []

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    for (const u of users) await info.attach(`günlük-${u.nick}`, { body: await logs(u).catch(() => '(okunamadı)'), contentType: 'text/plain' })
  }
  await closeAll(users)
  users = []
})

test('yapay zekâ (GTCRN) ile görüşme: ses iki yönde gider, susturma çalışır, işlem bütçesi aşılmaz', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai' })
  const mert = await newUser(browser, 'Mert', { noise: 'ai' })
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await until(mert, (s) => s.phase === 'in-room', 'odaya girdi')
  await allConnected([alp, mert], 2)
  await hears(alp, 'Mert')
  await hears(mert, 'Alp')

  for (const u of users) {
    const st = await micStats(u)
    expect(st?.mode, `${u.nick}: zincirde yapay zekâ çalışmalı`).toBe('ai')
    expect(st!.blocks, `${u.nick}: ses işlenmeli`).toBeGreaterThan(100)
    expect(st!.underruns, `${u.nick}: işlenmiş ses hiç yetişmemezlik etmemeli`).toBe(0)
    // Süre ses iş parçacığında ms çözünürlüğünde ölçülür; aynı makinede iki tarayıcı model çalıştırırken
    // ara sıra aşım sayılabilir. Kesinti için bloğun değil 10 ms'lik ses geri çağrısının yetişmesi gerekir.
    expect(st!.over / st!.blocks, `${u.nick}: bütçeyi aşan blok oranı`).toBeLessThan(0.01)
    const l = await logs(u)
    expect(l).toContain('gürültü bastırma yapay zekâ (GTCRN)')
    expect(l).toContain('yerleşik NS kapalı')
  }

  // Susturma işlenmiş parçaya da uygulanır.
  await mert.page.getByRole('button', { name: 'Mikrofon' }).click()
  await until(alp, (s) => s.members[0]?.muted === true, 'Mert susturuldu görünüyor', 10_000)
  await doesNotHear(alp, 'Mert')
  await mert.page.getByRole('button', { name: 'Mikrofon' }).click()
  await hears(alp, 'Mert')

  // Ayrılınca özet günlüğe yazılır, mikrofon kapanır.
  await mert.page.getByRole('button', { name: 'Ayrıl' }).click()
  await until(mert, (s) => s.phase === 'idle', 'ayrıldı')
  expect(await logs(mert)).toContain('Gürültü bastırma özeti (GTCRN)')
  expect(await mert.page.evaluate(() => (window as unknown as { __alp: { liveTracks: () => number } }).__alp.liveTracks())).toBe(0)
})

test('yapay zekâ kurulamazsa yerleşik gürültü bastırmaya döner, görüşme sürer', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai', breakModel: true })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await allConnected([alp, mert], 2)
  await hears(mert, 'Alp')
  const st = await micStats(alp)
  expect(st?.mode).toBe('webrtc')
  expect(st?.wanted).toBe('ai')
  const l = await logs(alp)
  expect(l).toContain('GTCRN) başlatılamadı')
  expect(l).toContain('yerleşik NS açık')
  expect((await snap(alp)).error).toBe('')
})

test('yapay zekâ görüşme sırasında bozulursa yerleşik gürültü bastırmaya geçilir, ses kesilmez', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai' })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await allConnected([alp, mert], 2)
  await hears(mert, 'Alp')
  expect((await micStats(alp))?.mode).toBe('ai')

  await breakNoise(alp)
  await expect.poll(async () => (await micStats(alp))?.mode, { message: 'yedeğe geçildi', timeout: 10_000 }).toBe('webrtc')
  expect(await logs(alp)).toContain('görüşme sırasında bozuldu')
  expect((await snap(alp)).micOpen).toBe(true)
  await hears(mert, 'Alp')
  // Bozuk zincir kapatıldı: yalnızca yeni mikrofon açık.
  expect(await alp.page.evaluate(() => (window as unknown as { __alp: { liveTracks: () => number } }).__alp.liveTracks())).toBe(1)
})

/** Kapının bekleme süresi + ön tampon + yolda olan ses */
const HANG_WAIT = 1_000

const liveTracks = (u: User) => u.page.evaluate(() => (window as unknown as { __alp: { liveTracks: () => number } }).__alp.liveTracks())

test('görüşme sırasında ayarlardan mod değiştirilir: yapay zekâ → kapalı → standart; ses sürer', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai' })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await allConnected([alp, mert], 2)
  await hears(mert, 'Alp')
  await alp.page.waitForTimeout(2_500)
  const st = await micStats(alp)
  expect(st?.mode).toBe('ai')
  expect(st!.blocks).toBeGreaterThan(100)
  expect(st!.underruns).toBe(0)
  expect(st!.over / st!.blocks).toBeLessThan(0.01)

  await alp.page.getByRole('button', { name: /Ayarlar/ }).first().click()
  // Görüşmedeyken dinleme testi yok (örnekler karşı tarafa duyulabilir).
  await expect(alp.page.getByRole('button', { name: 'Dinleme testi' })).toHaveCount(0)
  await expect(alp.page.getByText('görüşme dışında yapılabilir')).toBeVisible()

  await alp.page.getByRole('button', { name: /^Kapalı/ }).click()
  await expect.poll(async () => (await micStats(alp))?.mode, { message: 'kapalı moda geçti', timeout: 10_000 }).toBe('off')
  await hears(mert, 'Alp')
  expect(await liveTracks(alp)).toBe(1)

  await alp.page.getByRole('button', { name: /^Standart/ }).click()
  await expect.poll(async () => (await micStats(alp))?.mode, { message: 'standart moda geçti', timeout: 10_000 }).toBe('webrtc')
  await hears(mert, 'Alp')
  expect(await liveTracks(alp)).toBe(1)
  const l = await logs(alp)
  expect(l).toContain('Gürültü bastırma özeti (GTCRN)')
  expect(l).toContain('Gürültü bastırma seçildi: kapalı')
  expect(l).toContain('Gürültü bastırma seçildi: yerleşik (klasik)')
})

test('dinleme testi: tek kayıttan üç seçenek, kör seçim, seçilen mod kullanılmaya başlar', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp')
  users = [alp]
  const p = alp.page
  await p.getByRole('button', { name: /Ayarlar/ }).first().click()
  await p.getByRole('button', { name: 'Dinleme testi' }).click()
  await p.getByRole('button', { name: /sn kaydet/ }).click()
  await expect(p.getByRole('button', { name: 'Bunu seç' })).toHaveCount(3, { timeout: 20_000 })
  // Seçimden önce adlar görünmez.
  const panel = p.getByTestId('listen-test')
  await expect(panel).not.toContainText('Yapay zekâ')
  await expect(panel).not.toContainText('Standart')
  await p.getByRole('button', { name: 'B dinle' }).click()
  await expect(p.getByRole('button', { name: 'B dinle' })).toContainText('Durdur')
  await p.getByRole('button', { name: 'Bunu seç' }).nth(2).click()
  for (const name of ['Kapalı', 'Standart', 'Yapay zekâ']) await expect(panel).toContainText(name)
  const line = (await logs(alp)).split('\n').find((x) => x.includes('Dinleme testi: seçilen'))
  expect(line, 'seçim günlüğe yazıldı').toBeTruthy()
  expect(line).toMatch(/seçilen C \(/)
  // Seçilen mod etkin kart oldu.
  const chosen = /seçilen C \(([^)]+\)?)\)/.exec(line!)![1]
  const card = chosen.startsWith('Yapay') ? /Yapay zekâ/ : new RegExp(`^${chosen}`)
  await expect(p.getByRole('button', { name: card })).toHaveClass(/active/)
  // Test mikrofonu bıraktı.
  expect(await liveTracks(alp)).toBe(0)
})

test('ses algılama: konuşunca iletir, eşik yükselince susar, modlar arası geçişte zincir yenilenir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai', mode: 'vad' })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await allConnected([alp, mert], 2)
  await hears(mert, 'Alp')
  expect(await logs(alp)).toMatch(/gürültü bastırma yapay zekâ \(GTCRN\).*ses algılama/)
  await expect(alp.page.getByText(/konuşuyorsun|ses algılama · konuşunca açılır/)).toBeVisible()

  // Eşik en yükseğe (0 dBFS): hiçbir ses eşiği geçemez, karşıya sessizlik gider (bağlantı sürer).
  await alp.page.getByRole('button', { name: /Ayarlar/ }).first().click()
  await alp.page.getByRole('tab', { name: 'Konuşma' }).click()
  await alp.page.getByRole('slider', { name: 'Ses algılama eşiği' }).fill('0')
  await alp.page.waitForTimeout(HANG_WAIT)
  await doesNotHear(mert, 'Alp')
  // Eşik geri: yine duyulur.
  await alp.page.getByRole('slider', { name: 'Ses algılama eşiği' }).fill('-50')
  await hears(mert, 'Alp')

  // Gürültü bastırma standart: kapı modelsiz zincirde çalışır.
  await alp.page.getByRole('tab', { name: 'Ses' }).click()
  await alp.page.getByRole('button', { name: /^Standart/ }).click()
  await expect.poll(async () => (await micStats(alp))?.mode, { timeout: 10_000 }).toBe('webrtc')
  await hears(mert, 'Alp')
  expect((await logs(alp)).split('\n').filter((l) => /Mikrofon açıldı.*yerleşik NS açık.*ses algılama/.test(l))).toHaveLength(1)

  // Açık mikrofona geçiş: zincir kapısız yenilenir, eski mikrofon kapanır.
  await alp.page.getByRole('tab', { name: 'Konuşma' }).click()
  await alp.page.getByRole('button', { name: /Açık mikrofon/ }).click()
  await expect.poll(async () => (await logs(alp)).split('\n').filter((l) => l.includes('Mikrofon açıldı')).length, { timeout: 10_000 }).toBe(3)
  await hears(mert, 'Alp')
  expect(await liveTracks(alp)).toBe(1)
})

test('ses algılama kurulamazsa mikrofon kapalı tutulur ve uyarı gösterilir', async ({ browser }) => {
  const alp = await newUser(browser, 'Alp', { noise: 'ai', mode: 'vad', breakWorklet: true })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await allConnected([alp, mert], 2)
  await expect(alp.page.getByText('Ses algılama başlatılamadı; mikrofon kapalı tutuluyor')).toBeVisible()
  expect((await snap(alp)).micOpen).toBe(false)
  await doesNotHear(mert, 'Alp')
  // Kullanıcı açık mikrofona geçince sorun kalkar.
  await alp.page.getByRole('button', { name: 'Konuşma modu' }).click()
  await alp.page.getByRole('button', { name: /Açık mikrofon/ }).click()
  await until(alp, (s) => s.micOpen, 'açık mikrofonda mikrofon açıldı', 10_000)
  await hears(mert, 'Alp')
})
