// Ekran paylaşımı uçtan uca: gerçek kodlama, gerçek bağlantılar, yapay ekran. Ekran kartı kapalıdır:
// testler her makinede aynı yolu (işlemciyle H.264) kullanır; kart ayrıca elle denenir (docs/EKRAN.md §11).
import { expect, test, type Page } from '@playwright/test'
import { addToRoom, closeAll, createRoom, hears, logs, newUser, snap, systemEvent, type User } from './helpers'

test.use({
  launchOptions: {
    args: ['--disable-gpu', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  },
})

interface ScreenState {
  share: { phase: string; ended: string; cap: number; audio: boolean; software: boolean; viewers: { id: number; watching: boolean }[] }
  remote: { owner: number; live: boolean } | null
  watch: { phase: string; ended: string; warn: string }
  audioNote: string
  hasStream: boolean
}

const state = (u: User) => u.page.evaluate(() => (window as unknown as { __alp: { screen(): ScreenState } }).__alp.screen())

async function when(u: User, pred: (s: ScreenState) => boolean, what: string, timeout = 30_000) {
  try {
    await expect.poll(async () => pred(await state(u)), { message: `${u.nick}: ${what}`, timeout, intervals: [200] }).toBe(true)
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${JSON.stringify(await state(u))}\n${(await logs(u)).split('\n').slice(-25).join('\n')}`)
  }
}

/** Seçici yerine yapay ekran: `window.__ekran.hareket` ile oynar ya da durur; ses yalnızca sol kanalda. */
async function fakeScreen(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __ekran: { moving: boolean; color: string; track?: MediaStreamTrack; safe: boolean; opens: number } }
    w.__ekran = { moving: true, color: '#208040', safe: true, opens: 0 }
    navigator.mediaDevices.getDisplayMedia = async (o) => {
      w.__ekran.opens++
      const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
      const g = c.getContext('2d')!
      let n = 0
      const draw = () => {
        g.fillStyle = w.__ekran.color
        g.fillRect(0, 0, 1280, 720)
        g.fillStyle = '#fff'
        g.fillRect((n++ * 16) % 1280, 500, 120, 120)
      }
      draw()
      const stream = c.captureStream(30)
      const timer = setInterval(() => w.__ekran.moving && draw(), 33)
      const [track] = stream.getVideoTracks()
      w.__ekran.track = track
      const stop = track.stop.bind(track)
      track.stop = () => (clearInterval(timer), stop())
      if (o?.audio) {
        const ctx = new AudioContext()
        const tone = ctx.createOscillator()
        const merge = ctx.createChannelMerger(2)
        const out = ctx.createMediaStreamDestination()
        out.channelCount = 2
        tone.connect(merge, 0, 0)
        merge.connect(out)
        tone.start()
        const [a] = out.stream.getAudioTracks()
        const real = a.getSettings.bind(a)
        a.getSettings = () => ({ ...real(), restrictOwnAudio: w.__ekran.safe })
        stream.addTrack(a)
      }
      return stream
    }
  })
}
const ekran = (u: User, set: Record<string, unknown>) => u.page.evaluate((s) => void Object.assign((window as unknown as { __ekran: object }).__ekran, s), set)

/** Paylaşmaya başlar: gerçek donanım ve internet testi, sonra 720p 15. */
async function share(u: User, audio = false) {
  await fakeScreen(u.page)
  await u.page.getByRole('button', { name: 'Ekran paylaş' }).click()
  await when(u, (s) => s.share.phase === 'choose', 'testler bitti', 60_000)
  const box = u.page.getByLabel('Bilgisayar sesini de paylaş')
  if ((await box.isChecked()) !== audio) await box.click()
  await u.page.locator('dialog, [role=dialog]').getByRole('row', { name: '720p' }).getByRole('button').first().click()
  await u.page.getByRole('button', { name: 'Ekran veya pencere seç' }).click()
  await when(u, (s) => s.share.phase === 'live', 'paylaşım canlı')
}

async function watch(u: User) {
  await when(u, (s) => s.remote?.live === true, 'paylaşımı görüyor')
  await u.page.getByRole('button', { name: 'İzle', exact: true }).click()
  await when(u, (s) => s.watch.phase === 'playing', 'görüntü oynuyor')
}

/** İzlenen görüntünün boyutu, ortasının rengi ve çözülen kare sayısı. */
const picture = (u: User) =>
  u.page.evaluate(() => {
    const v = document.querySelector('video')
    if (!v?.videoWidth) return null
    const g = new OffscreenCanvas(1, 1).getContext('2d')!
    g.drawImage(v, v.videoWidth / 2, 100, 1, 1, 0, 0, 1, 1)
    return { w: v.videoWidth, h: v.videoHeight, rgb: [...g.getImageData(0, 0, 1, 1).data].slice(0, 3), frames: v.getVideoPlaybackQuality().totalVideoFrames }
  })

async function sees(u: User, dominant: 0 | 1 | 2) {
  await expect
    .poll(async () => {
      const p = await picture(u)
      return !!p && p.w === 1280 && p.h === 720 && p.rgb.every((x, i) => i === dominant || x + 30 < p.rgb[dominant])
    }, { message: `${u.nick}: doğru görüntü`, timeout: 10_000, intervals: [200] })
    .toBe(true)
}

/** Açık bağlantı sayısı */
const connections = (u: User) => u.page.evaluate(() => (window as unknown as { __alp: { pcs(): unknown[] } }).__alp.pcs().length)

async function group(browser: Parameters<typeof newUser>[0], n: number): Promise<User[]> {
  const users = await Promise.all(['Ada', 'Mert', 'Deniz', 'Can'].slice(0, n).map((x) => newUser(browser, x)))
  await createRoom(users[0])
  for (let i = 1; i < n; i++) await addToRoom(users[0], users[i], i + 1)
  return users
}

test('paylaş, izle, duran ekranda katıl, ayrıl, durdur', async ({ browser }) => {
  const [host, a, b] = await group(browser, 3)
  try {
    await share(a, true) // üye paylaşır, sahip hak verir
    expect((await state(a)).share.software).toBe(true)
    await watch(host)
    await sees(host, 1)
    // Ses bölümü: stereo Opus, yalnızca sol kanalda ton.
    const levels = await host.page.evaluate(async () => {
      const ctx = new AudioContext()
      const split = ctx.createChannelSplitter(2)
      ctx.createMediaStreamSource(document.querySelector('video')!.srcObject as MediaStream).connect(split)
      const meters = [0, 1].map((i) => {
        const m = ctx.createAnalyser()
        split.connect(m, i)
        return m
      })
      await new Promise((r) => setTimeout(r, 1500))
      return meters.map((m) => {
        const d = new Float32Array(m.fftSize)
        m.getFloatTimeDomainData(d)
        return Math.max(...d.map(Math.abs))
      })
    })
    expect(levels[0]).toBeGreaterThan(0.1)
    expect(levels[1]).toBeLessThan(levels[0] / 10)

    // Duran ekran: sonradan katılan boş görüntü görmez; son değişiklik ulaşır.
    await ekran(a, { color: '#a02020' })
    await a.page.waitForTimeout(300)
    await ekran(a, { moving: false })
    await watch(b)
    await sees(b, 0)
    await sees(host, 0)
    await ekran(a, { moving: true, color: '#2030a0' })
    await sees(b, 2)
    await sees(host, 2)

    // İlk izleyen bırakınca öteki sürer.
    const open = await connections(a)
    await host.page.getByRole('button', { name: 'İzlemeyi bırak' }).click()
    await expect.poll(() => connections(a)).toBe(open - 1)
    const before = (await picture(b))!.frames
    await b.page.waitForTimeout(1500)
    expect((await picture(b))!.frames - before).toBeGreaterThan(10)
    await hears(host, 'Mert')

    await a.page.getByRole('button', { name: 'Durdur' }).click()
    await when(b, (s) => s.watch.phase === 'off' && !s.hasStream && s.remote === null, 'izleme bitti')
    await expect.poll(() => connections(a)).toBe(2) // yalnızca ses bağlantıları
    await hears(b, 'Mert')
  } finally {
    await closeAll([host, a, b])
  }
})

test('kilit, kaynağın kapanması, atılma ve güvenli olmayan ses', async ({ browser }) => {
  const [host, a, b] = await group(browser, 3)
  try {
    await share(a)
    await watch(b)
    await systemEvent(a, 'lock')
    await when(b, (s) => s.watch.phase === 'off' && !s.hasStream, 'kilitlenince görüntü kesildi', 5_000)
    expect((await state(a)).share).toMatchObject({ phase: 'off', ended: 'suspended' })
    await systemEvent(a, 'unlock')

    // İkinci paylaşımda donanım testi yinelenmez; uygulama sesi dışarıda bırakılamıyorsa ses hiç gitmez.
    await fakeScreen(a.page)
    await ekran(a, { safe: false })
    await a.page.getByRole('button', { name: 'Ekran paylaş' }).click()
    await when(a, (s) => s.share.phase === 'choose', 'ikinci test', 30_000)
    await a.page.getByLabel('Bilgisayar sesini de paylaş').check()
    await a.page.getByRole('button', { name: 'Ekran veya pencere seç' }).click()
    await when(a, (s) => s.share.phase === 'live', 'ikinci paylaşım')
    expect(await state(a)).toMatchObject({ audioNote: 'unsafe', share: { audio: false } })
    expect((await logs(a)).match(/donanım testi/g)).toHaveLength(1)
    await a.page.evaluate(() => {
      const t = (window as unknown as { __ekran: { track: MediaStreamTrack } }).__ekran.track
      t.stop()
      t.dispatchEvent(new Event('ended')) // pencere kapandı
    })
    await when(a, (s) => s.share.ended === 'source-ended', 'kaynak bitince paylaşım bitti', 5_000)

    // Atılan izleyenin görüntüsü hemen kesilir, ötekiler sürer.
    await share(a)
    await watch(host)
    await watch(b)
    const id = (await snap(host)).members.find((m) => m.nick === 'Deniz')!.id
    await host.page.getByRole('button', { name: 'Deniz kişisini odadan çıkar' }).click()
    await host.page.getByRole('button', { name: 'Çıkar', exact: true }).click()
    await when(b, (s) => !s.hasStream && s.watch.phase === 'off', 'atılınca görüntü gitti', 5_000)
    await when(a, (s) => !s.share.viewers.some((v) => v.id === id), 'yeri boşaldı', 5_000)
    await sees(host, 1)
  } finally {
    await closeAll([host, a, b])
  }
})

test('kodlar gizlenir, şerit her görünümde durur, başka görünümde ses sürer', async ({ browser }) => {
  const [host, a] = await group(browser, 2)
  try {
    const shots = process.env.EKRAN_GORUNTU
    const shot = async (u: User, name: string) => void (shots && (await u.page.screenshot({ path: `${shots}/${name}.png` })))
    const invite = host.page.getByRole('button', { name: /^(Yeni davet|Davet et)$/ }).first()
    if (!(await host.page.getByLabel('Gönderilecek kod').isVisible())) await invite.click()
    const code = host.page.getByLabel('Gönderilecek kod')
    const hidden = () => code.evaluate((e) => getComputedStyle(e).getPropertyValue('-webkit-text-security'))
    await expect(code).toBeVisible()
    expect(await hidden()).toBe('none')
    await fakeScreen(host.page)
    await host.page.getByRole('button', { name: 'Ekran paylaş' }).click()
    expect(await hidden()).toBe('disc')
    await when(host, (s) => s.share.phase === 'choose', 'testler bitti', 60_000)
    await shot(host, '1_pencere')
    await host.page.keyboard.press('Escape')
    await when(host, (s) => s.share.phase === 'off', 'vazgeçildi')
    expect(await hidden()).toBe('none')

    await share(host, true)
    expect(await hidden()).toBe('disc')
    await host.page.evaluate(() => {
      const w = window as unknown as { __ton: number }
      const make = AudioContext.prototype.createOscillator
      w.__ton = 0
      AudioContext.prototype.createOscillator = function () {
        w.__ton++
        return make.call(this)
      }
    })
    await shot(a, '2_kart')
    await watch(a)
    await sees(a, 1)
    await expect.poll(() => host.page.evaluate(() => (window as unknown as { __ton: number }).__ton)).toBe(1)
    await a.page.locator('.stage').hover()
    await shot(a, '3_izleme')
    await shot(host, '4_paylasan')

    // Şerit ayarlarda da durur; izleyen ayarlara geçince ses ve izleme sürer.
    const settings = (u: User) => u.page.getByRole('button', { name: 'Ayarlar' }).click()
    await settings(host)
    await expect(host.page.getByLabel('Paylaşım durumu')).toContainText('1 kişi izliyor: Mert')
    await settings(a)
    await expect(a.page.locator('.stage')).toHaveCount(0)
    const sound = () => a.page.evaluate(() => {
      const e = document.querySelector<HTMLAudioElement>('.app > audio')!
      return { t: e.currentTime, on: !e.muted && !e.paused }
    })
    const before = await sound()
    await a.page.waitForTimeout(12_000)
    const after = await sound()
    expect(after.on).toBe(true)
    expect(after.t - before.t).toBeGreaterThan(8)
    expect((await state(a)).watch.phase).toBe('playing')
    expect((await state(host)).share.viewers).toMatchObject([{ watching: true }])
    await a.page.locator('.nav-item').first().click({ timeout: 5_000 })
    await sees(a, 1)
    await a.page.locator('.stage').hover()
    await a.page.getByRole('button', { name: 'Paylaşılan sesi kapat' }).click()
    expect((await sound()).on).toBe(false)

    await host.page.getByLabel('Paylaşım durumu').getByRole('button', { name: 'Durdur' }).click()
    await when(a, (s) => s.watch.phase === 'off' && !s.hasStream, 'izleme bitti')
    await expect(host.page.getByLabel('Paylaşım durumu')).toHaveCount(0)
  } finally {
    await closeAll([host, a])
  }
})
