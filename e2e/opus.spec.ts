// Opus doğrulaması (docs/MIMARI.md §7.2): Chromium varsayılanları konuşma için yeterli mi?
// Ayar değiştirmiyoruz; bu test varsayılanların beklendiği gibi kaldığını denetler:
// Opus, mono, bant içi FEC, ~32 kbps konuşma, 20 ms paket; DTX kapalı (sessizlikte de 50 paket/sn).
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { accept, allConnected, closeAll, createRoom, doesNotHear, hears, join, logs, newUser, until, type User } from './helpers'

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

interface Sample {
  id: string
  /** getStats zaman damgası (ms) */
  t: number
  bytes: number
  packets: number
  mime: string
  channels: number
  fmtp: string
  localOpus: string
  remoteOpus: string
}

/** Bağlı ilk bağlantının giden ses akışı ve iki taraftaki Opus SDP satırları */
function sample(u: User): Promise<Sample> {
  return u.page.evaluate(async () => {
    const pcs = (window as unknown as { __alp: { pcs: () => RTCPeerConnection[] } }).__alp.pcs()
    const pc = pcs.find((p) => p.connectionState === 'connected')
    if (!pc) throw new Error('bağlı bağlantı yok')
    const report = await pc.getStats()
    const outs: { id: string; timestamp: number; bytesSent: number; packetsSent: number; codecId?: string }[] = []
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'audio') outs.push(s)
    })
    if (outs.length !== 1) throw new Error(`giden ses akışı sayısı ${outs.length}`)
    const out = outs[0]
    const codec = out.codecId ? report.get(out.codecId) : undefined
    const pt = codec?.payloadType
    // Yalnızca ses bölümündeki, kullanılan codec'in satırları.
    const opusLines = (sdp = '') => {
      const audio = sdp.split(/\r?\nm=/).find((m) => m.startsWith('audio')) ?? ''
      return audio.split(/\r?\n/).filter((l) => l.startsWith(`a=fmtp:${pt} `) || l.startsWith('a=ptime') || l.startsWith(`a=rtpmap:${pt} `)).join(' | ')
    }
    return {
      id: out.id,
      t: out.timestamp,
      bytes: out.bytesSent,
      packets: out.packetsSent,
      mime: codec?.mimeType ?? '',
      channels: codec?.channels ?? 0,
      fmtp: codec?.sdpFmtpLine ?? '',
      localOpus: opusLines(pc.localDescription?.sdp),
      remoteOpus: opusLines(pc.remoteDescription?.sdp),
    }
  })
}

/** `ms` boyunca ölçülen giden bit hızı (kbps, yalnızca RTP yükü) ve paket hızı */
async function rate(u: User, ms: number) {
  const a = await sample(u)
  await u.page.waitForTimeout(ms)
  const b = await sample(u)
  expect(b.id, 'iki ölçüm aynı akıştan').toBe(a.id)
  const sec = (b.t - a.t) / 1000
  return { ...b, kbps: ((b.bytes - a.bytes) * 8) / sec / 1000, pps: (b.packets - a.packets) / sec }
}

let users: User[] = []

test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) {
    for (const u of users) await info.attach(`günlük-${u.nick}`, { body: await logs(u).catch(() => '(okunamadı)'), contentType: 'text/plain' })
  }
  await closeAll(users)
  users = []
})

test('Opus varsayılanları: mono, FEC açık, konuşmada ~32 kbps, 20 ms paket, DTX kapalı', async ({ browser }) => {
  // Mert konuşur (açık mikrofon); Alp ses algılamada ve eşik en üstte: kapısı hep kapalı, sessizlik gönderir.
  const alp = await newUser(browser, 'Alp', { mode: 'vad', vadDb: 0 })
  const mert = await newUser(browser, 'Mert')
  users = [alp, mert]
  const code = await createRoom(alp)
  await accept(alp, await join(mert, code))
  await until(mert, (s) => s.phase === 'in-room', 'odaya girdi')
  await allConnected([alp, mert], 2)
  // Ölçülen "sessizlik" gerçekten sessiz mi (kapı kapalı); Mert'in sesi de gidiyor mu.
  await doesNotHear(mert, 'Alp')
  await hears(alp, 'Mert')

  const [speech, silence] = await Promise.all([rate(mert, 6000), rate(alp, 6000)])
  const f = (r: typeof speech) => `${r.kbps.toFixed(1)} kbps, ${r.pps.toFixed(1)} paket/sn`
  console.log(`konuşma (Mert): ${f(speech)}\nsessizlik (Alp): ${f(silence)}`)
  console.log(`codec: ${speech.mime}, kanal ${speech.channels}, fmtp "${speech.fmtp}"`)
  console.log(`Mert yerel SDP: ${speech.localOpus}\nMert uzak SDP:  ${speech.remoteOpus}`)

  for (const r of [speech, silence]) {
    expect(r.mime.toLowerCase()).toBe('audio/opus')
    // FEC iki yönde de anlaşılmış olmalı; stereo istenmemeli (mono).
    for (const line of [r.fmtp, r.localOpus, r.remoteOpus]) {
      expect(line, 'bant içi FEC').toContain('useinbandfec=1')
      expect(line, 'mono').not.toMatch(/(?:^|[;\s])(?:sprop-)?stereo=1/)
    }
    // 20 ms paket = 50 paket/sn. DTX kapalıyken sessizlikte de aynı hız sürer.
    expect(r.pps).toBeGreaterThan(45)
    expect(r.pps).toBeLessThan(55)
  }
  // Konuşma bit hızı Chromium'un mono konuşma varsayılanı civarında (~32 kbps; VBR olduğu için aralık).
  expect(speech.kbps).toBeGreaterThan(16)
  expect(speech.kbps).toBeLessThan(48)
  // Sessizlik bit hızı yalnızca bilgi için yazdırılır (oran, kaydın hangi kesitinin geldiğine bağlı).
})
