// Tek tıkla katılmanın arayüz tarafı (room.svelte.ts): sahte Rust (katılma komutları) ve sahte
// WebRTC bağlantısıyla olay sırası, yarışlar ve yer sayımı. Her komutun sonucu test tarafından
// ayrı ayrı bekletilebilir/çözülebilir.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const h = vi.hoisted(() => ({
  peers: [] as any[],
  throwNextPeer: false,
  warmUp: async () => undefined as void,
  micOpens: 0,
}))

vi.mock('../platform', () => ({
  inTauri: false,
  call: async () => undefined,
  on: async () => () => undefined,
  appWindow: () => null,
}))

vi.mock('./peer', () => {
  class Peer {
    sent: any[] = []
    closed = false
    held = false
    released = false
    attached = false
    isConnected = false
    isEnded = false
    candidates: unknown[] = []
    stunErrors: unknown[] = []
    offer: Deferred<any>
    answer: Deferred<any>
    applied: Deferred<void>
    pc = { getStats: async () => new Map() }
    constructor(public h: any) {
      if (h_.throwNextPeer) {
        h_.throwNextPeer = false
        throw new Error('pc failed')
      }
      this.offer = mk()
      this.answer = mk()
      this.applied = mk()
      h_.peers.push(this)
    }
    attach() {
      this.attached = true
    }
    attachHeld() {
      this.attached = true
      this.held = true
    }
    releaseFails = false
    async releaseSend() {
      if (this.releaseFails) throw new Error('replaceTrack failed')
      if (this.held) this.released = true
      this.held = false
    }
    get sendHeld() {
      return this.held
    }
    async replaceTrack() {}
    makeOffer() {
      return this.offer.promise
    }
    makeAnswer(_sdp: string, _local: unknown, hold = false) {
      this.held = hold
      return this.answer.promise
    }
    applyAnswer() {
      return this.applied.promise
    }
    send(m: unknown) {
      this.sent.push(m)
    }
    close() {
      this.closed = true
      this.isEnded = true
    }
    async bye() {}
    remoteLevel() {
      return 0
    }
    async stats() {
      return { rttMs: null, lossPct: null, localType: '', remoteType: '' }
    }
    get awaitingAnswer() {
      return false
    }
  }
  const h_ = h
  function mk() {
    let resolve!: (v: any) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<any>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
  return { Peer }
})

vi.mock('../audio/mic', () => {
  class MicChain {
    track = { kind: 'audio', label: 'fake', muted: false, getSettings: () => ({}), addEventListener() {} }
    raw = { getAudioTracks: () => [this.track] }
    stream = { getAudioTracks: () => [this.track] }
    mode = 'webrtc'
    live = true
    gated = false
    latencyMs = 0
    onLevel: unknown = null
    onBroken: unknown = null
    constructor(
      public wanted: string,
      public gateRequested: boolean,
    ) {}
    static async open(_id: string, noise: string, vad: unknown) {
      h.micOpens++
      return new MicChain(noise, vad !== null)
    }
    setEnabled() {}
    setGate() {}
    close() {}
    summary() {
      return ''
    }
  }
  return { MicChain, AI_MODEL: 'x', MODEL_NAMES: { x: 'x' }, resetNoiseFailures() {} }
})

vi.mock('../rtc/warmup', () => ({ warmUpCodecs: () => h.warmUp() }))
vi.mock('../audio/player', () => ({
  playRoomTone: async () => undefined,
  playViewerTone: async () => undefined,
  LevelMeter: class {
    level() {
      return 0
    }
    close() {}
  },
  RemotePlayer: class {
    stop() {}
    setMuted() {}
    async setSink() {}
  },
}))
vi.mock('../audio/devices.svelte', () => ({ devices: { outputMissing: false }, micErrorText: (e: unknown) => String(e) }))
vi.mock('../audio/ptt.svelte', () => ({ ptt: { open: false, running: false }, startPtt: async () => undefined, stopPtt: async () => undefined }))
vi.mock('../audio/vad.svelte', () => ({ resetVadLevel() {}, setVadLevel() {} }))

const { setJoinOverride } = await import('../account/account.svelte')
const { handleNotice } = await import('../account/account.svelte')
const R = await import('./room.svelte')
const { room, setJoinMode, answerJoinAsk, joinFriend, createRoom, removeInvite, canInvite, seatsUsed, cancelJoin, resetJoinStateForTest, joinStateForTest } = R
const { settings } = await import('../settings.svelte')
const { MAX_ROOM_SIZE } = await import('./protocol')
const { checkRemoteSdp } = await import('../rtc/sdp')
const { SDP } = await import('./room.join.fixtures')

// ---------------------------------------------------------------- sahte Rust

type Call = { name: string; args: any }
let calls: Call[] = []
type Hold = Deferred<unknown> & { called: Promise<Call> }
/** Komut adına göre bekletme: varsa sıradaki çağrı bu sözü bekler; `called` çağrı gelince çözülür. */
let holds: Record<string, { d: Deferred<unknown>; c: Deferred<Call> }[]> = {}
const allHolds: Deferred<unknown>[] = []
function hold(name: string): Hold {
  const d = deferred<unknown>()
  const c = deferred<Call>()
  ;(holds[name] ??= []).push({ d, c })
  allHolds.push(d)
  return Object.assign(d, { called: c.promise })
}
let replies: Record<string, (args: any) => unknown> = {}

setJoinOverride(async (name, args) => {
  const call = { name, args }
  calls.push(call)
  const hd = holds[name]?.shift()
  if (hd) {
    hd.c.resolve(call)
    return hd.d.promise
  }
  const f = replies[name]
  return f ? f(args) : undefined
})

const named = (n: string) => calls.filter((c) => c.name === n)
const finishes = (key: number, ok: boolean) => named('account_join_finish').filter((c) => c.args.key === key && c.args.ok === ok)

async function flush(n = 30) {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const desc = { sdp: SDP, gather: { ms: 1, complete: true } }

const notice = (n: any) => handleNotice(n)

// ---------------------------------------------------------------- oda kurma

async function host(people = 1) {
  const p = createRoom()
  await flush()
  h.peers.at(-1).offer.resolve(desc) // ilk kod daveti
  await p
  await flush()
  for (const v of [...room.invites]) removeInvite(v.key)
  // İstenen kişi sayısı: sahte üyeler (bağlantıları yok; yalnızca sayılır).
  for (let i = 1; i < people; i++) room.members.push({ id: 100 + i, nick: `Ü${i}` } as any)
  calls = []
}

/** Sahip: `key` için teklif → cevap → bağlantıdan hello; kabul çağrısına kadar gelir. */
async function toHello(key: number, nick = 'Veli') {
  const before = h.peers.length
  const admitting = joinStateForTest().admitting
  notice({ kind: 'join-make-offer', key, friend: `acc${key}`, nick })
  await flush()
  expect(h.peers.length, `new link for ${key}`).toBe(before + 1)
  const peer = h.peers.at(-1)
  peer.offer.resolve(desc)
  await flush()
  notice({ kind: 'join-answer', key, sdp: SDP })
  await flush()
  peer.applied.resolve()
  await flush()
  peer.h.onMessage({ type: 'hello', nick: 'kendi verdiği ad' })
  // Kabul başladı (sırada ya da gönderildi) ya da hemen tamamlandı.
  expect(joinStateForTest().admitting === admitting + 1 || room.members.some((m) => m.nick === nick), `admission for ${key}`).toBe(true)
  await flush()
  return peer
}

let stopRoom: () => void = () => undefined
beforeEach(() => {
  stopRoom = R.initRoom()
  resetJoinStateForTest()
  h.peers.length = 0
  h.throwNextPeer = false
  calls = []
  holds = {}
  replies = {}
  settings.account.joinMode = 'open'
  settings.nick = 'Ali'
})

afterEach(async () => {
  cancelJoin()
  stopRoom()
  // Bekletilen komutlar bırakılır: modül düzeyindeki sıra sonraki teste kilitli kalmasın.
  for (const d of allHolds.splice(0)) d.resolve(undefined)
  await flush(100)
  vi.useRealTimers()
})

// ---------------------------------------------------------------- sahip

describe('host: admission', () => {
  it('waits for Rust before admitting; audio stays held until then', async () => {
    await host()
    const fin = hold('account_join_finish')
    const peer = await toHello(1)
    expect(peer.held).toBe(true)
    expect(room.members.length).toBe(0)
    expect(peer.sent.some((m: any) => m.type === 'welcome')).toBe(false)
    expect(finishes(1, true)[0].args.report.people).toBe(2)
    fin.resolve(undefined)
    await flush()
    expect(room.members.map((m) => m.nick)).toEqual(['Veli'])
    expect(peer.sent.some((m: any) => m.type === 'welcome')).toBe(true)
    expect(peer.released).toBe(true)
  })

  it('an attempt that ends while the admission is pending is not admitted', async () => {
    await host()
    const fin = hold('account_join_finish')
    const peer = await toHello(1)
    notice({ kind: 'join-ended', key: 1, role: 'host', why: 'friend-changed' })
    await flush()
    fin.resolve(undefined) // Rust "tamam" dese bile
    await flush()
    expect(room.members.length).toBe(0)
    expect(peer.released).toBe(false)
    expect(peer.closed).toBe(true)
    expect(finishes(1, false).length).toBe(1) // belirsizliğe karşı iptal
  })

  it('a refused admission closes the link and cancels in Rust before later steps', async () => {
    await host()
    replies.account_join_finish = (a) => (a.ok ? Promise.reject({ code: 'join', fail: 'no-attempt' }) : undefined)
    const peer = await toHello(1)
    await flush()
    expect(room.members.length).toBe(0)
    expect(peer.sent.some((m: any) => m.type === 'room-closed')).toBe(true)
    expect(peer.closed).toBe(true)
    const order = calls.map((c) => `${c.name}:${c.args?.ok ?? ''}`)
    const cancel = order.indexOf('account_join_finish:false')
    const report = order.lastIndexOf('account_room_report:')
    expect(cancel).toBeGreaterThan(-1)
    expect(report).toBeGreaterThan(cancel)
  })

  it('switching to closed ends pending admissions; opening again does not revive them', async () => {
    await host()
    const fin = hold('account_join_finish')
    const peer = await toHello(1)
    setJoinMode('closed')
    setJoinMode('open')
    fin.resolve(undefined)
    await flush()
    expect(room.members.length).toBe(0)
    expect(peer.closed).toBe(true)
    // Kapalı ve açık görüntüleri ayrı ayrı gitti.
    expect(named('account_room_report').map((c) => c.args.report.mode)).toEqual(expect.arrayContaining(['closed', 'open']))
    const modes = named('account_room_report').map((c) => c.args.report.mode)
    expect(modes.indexOf('closed')).toBeLessThan(modes.lastIndexOf('open'))
    // Geç gelen olaylar denemeyi yeniden açmaz.
    notice({ kind: 'join-ended', key: 1, role: 'host', why: 'cancelled' })
    notice({ kind: 'join-make-offer', key: 1, friend: 'acc1', nick: 'Veli' })
    await flush()
    expect(room.pendingJoins).toBe(0)
  })

  it('in closed mode asks and offer requests are refused locally', async () => {
    await host()
    setJoinMode('closed')
    calls = []
    notice({ kind: 'join-ask', key: 5, friend: 'acc5', nick: 'X' })
    notice({ kind: 'join-make-offer', key: 6, friend: 'acc6', nick: 'Y' })
    await flush()
    expect(room.joinAsks.length).toBe(0)
    expect(room.pendingJoins).toBe(0)
    expect(finishes(5, false).length + finishes(6, false).length).toBe(2)
  })

  it('a failed admission is not counted in the next queued admission', async () => {
    await host(6)
    const finA = hold('account_join_finish')
    const cancelA = hold('account_join_finish') // A'nın iptali de bekletilir: B ondan önce gitmemeli
    await toHello(1, 'A')
    await finA.called
    const b = await toHello(2, 'B')
    // A'nın kabulü sürüyor; B'ninki sırada (henüz gönderilmedi, reddedilmedi).
    expect(b.sent.some((m: any) => m.type === 'room-closed')).toBe(false)
    expect(finishes(2, true).length).toBe(0)
    finA.reject({ code: 'join', fail: 'no-attempt' })
    const c = await cancelA.called
    expect(c.args).toMatchObject({ key: 1, ok: false })
    await flush(60)
    expect(finishes(2, true).length, 'B waits for the cancel to finish').toBe(0)
    cancelA.resolve(undefined)
    await flush(60)
    const fb = finishes(2, true)
    expect(fb.length).toBe(1)
    expect(fb[0].args.report.people).toBe(7) // 6 + B (A düşüldü)
    // A'nın iptali B'nin kabulünden önce gitti.
    const iA = calls.findIndex((c) => c.name === 'account_join_finish' && c.args.key === 1 && !c.args.ok)
    const iB = calls.findIndex((c) => c.name === 'account_join_finish' && c.args.key === 2 && c.args.ok)
    expect(iA).toBeGreaterThanOrEqual(0)
    expect(iB).toBeGreaterThanOrEqual(0)
    expect(iA).toBeLessThan(iB)
    expect(room.members.map((m) => m.nick)).toContain('B')
    expect(room.members.map((m) => m.nick)).not.toContain('A')
  })

  it('a queued admission is not sent positively after the room ends', async () => {
    await host()
    const finA = hold('account_join_finish')
    await toHello(1, 'A')
    await finA.called
    const b = await toHello(2, 'B')
    // B "hello"ya ulaştı ve kabulü sırada (ne reddedildi ne gönderildi).
    expect(b.sent.some((m: any) => m.type === 'room-closed')).toBe(false)
    expect(joinStateForTest().admitting).toBe(2)
    cancelJoin()
    await flush()
    finA.resolve(undefined)
    await flush(60)
    expect(finishes(2, true).length).toBe(0)
  })

  it('an offer that ends while being prepared is never sent', async () => {
    await host()
    notice({ kind: 'join-make-offer', key: 3, friend: 'acc3', nick: 'C' })
    await flush()
    const peer = h.peers.at(-1)
    notice({ kind: 'join-ended', key: 3, role: 'host', why: 'cancelled' })
    peer.offer.resolve(desc)
    await flush()
    expect(named('account_join_offer').length).toBe(0)
    expect(peer.closed).toBe(true)
  })

  it('a failing connection constructor releases the attempt', async () => {
    await host()
    h.throwNextPeer = true
    notice({ kind: 'join-make-offer', key: 4, friend: 'acc4', nick: 'D' })
    await flush()
    expect(finishes(4, false).length).toBe(1)
    expect(room.pendingJoins).toBe(0)
  })

  it('duplicate offer requests and answers are ignored', async () => {
    await host()
    notice({ kind: 'join-make-offer', key: 7, friend: 'acc7', nick: 'E' })
    notice({ kind: 'join-make-offer', key: 7, friend: 'acc7', nick: 'E' })
    await flush()
    expect(h.peers.length).toBe(2) // ilk kod daveti + tek arkadaş bağlantısı
    expect(room.pendingJoins).toBe(1)
    const peer = h.peers.at(-1)
    const applied: string[] = []
    const orig = peer.applyAnswer.bind(peer)
    peer.applyAnswer = (sdp: string) => {
      applied.push(sdp)
      return orig(sdp)
    }
    peer.offer.resolve(desc)
    await flush()
    notice({ kind: 'join-answer', key: 7, sdp: SDP })
    await flush()
    notice({ kind: 'join-answer', key: 7, sdp: SDP }) // ilki sürerken
    await flush()
    peer.applied.resolve()
    await flush()
    notice({ kind: 'join-answer', key: 7, sdp: SDP }) // ilki bittikten sonra
    await flush()
    expect(applied.length).toBe(1)
  })

  it('attempts ended locally ignore late events even without an end event from Rust', async () => {
    settings.account.joinMode = 'ask'
    await host()
    notice({ kind: 'join-ask', key: 42, friend: 'a', nick: 'X' })
    await flush()
    hold('account_join_decide')
    void answerJoinAsk(42, true)
    await flush()
    setJoinMode('closed')
    setJoinMode('ask')
    await flush()
    // Rust'tan bitiş gelmeden gecikmiş olaylar:
    notice({ kind: 'join-make-offer', key: 42, friend: 'a', nick: 'X' })
    notice({ kind: 'join-ask', key: 42, friend: 'a', nick: 'X' })
    await flush()
    expect(room.joinAsks.length).toBe(0)
    expect(room.pendingJoins).toBe(0)
    expect(h.peers.length).toBe(1) // yalnızca ilk kod daveti
  })

  it('a refused ask and a completed admission also mark the attempt ended', async () => {
    settings.account.joinMode = 'ask'
    await host()
    notice({ kind: 'join-ask', key: 43, friend: 'a', nick: 'X' })
    await flush()
    await answerJoinAsk(43, false)
    notice({ kind: 'join-ask', key: 43, friend: 'a', nick: 'X' })
    await flush()
    expect(room.joinAsks.length).toBe(0)
    settings.account.joinMode = 'open'
    await toHello(44, 'Y')
    await flush()
    expect(room.members.map((m) => m.nick)).toEqual(['Y'])
    notice({ kind: 'join-make-offer', key: 44, friend: 'acc44', nick: 'Y' })
    await flush()
    expect(room.pendingJoins).toBe(0)
  })

  it('in ask mode an offer request without my decision is refused', async () => {
    await host()
    setJoinMode('ask') // Rust henüz eski "açık" kipte olabilir
    calls = []
    notice({ kind: 'join-make-offer', key: 45, friend: 'a', nick: 'X' })
    await flush()
    expect(room.pendingJoins).toBe(0)
    expect(finishes(45, false).length).toBe(1)
  })

  it('a locally dropped admission frees its seat for the next one at once', async () => {
    await host(7)
    const finA = hold('account_join_finish')
    await toHello(1, 'A')
    await finA.called
    notice({ kind: 'join-ended', key: 1, role: 'host', why: 'cancelled' })
    await flush()
    const b = await toHello(2, 'B')
    expect(b.sent.some((m: any) => m.type === 'room-closed')).toBe(false)
    finA.resolve(undefined)
    await flush(60)
    expect(finishes(2, true).length).toBe(1)
    expect(room.members.map((m) => m.nick)).toContain('B')
  })

  it('a failed audio release is told to the user', async () => {
    await host()
    notice({ kind: 'join-make-offer', key: 46, friend: 'a', nick: 'Z' })
    await flush()
    const peer = h.peers.at(-1)
    peer.releaseFails = true
    peer.offer.resolve(desc)
    await flush()
    notice({ kind: 'join-answer', key: 46, sdp: SDP })
    await flush()
    peer.applied.resolve()
    await flush()
    peer.h.onMessage({ type: 'hello', nick: 'z' })
    await flush(60)
    expect(room.members.map((m) => m.nick)).toEqual(['Z'])
    expect(room.infos.some((i) => i.text.includes('duyamıyor'))).toBe(true)
  })
})

describe('host: ask mode and seats', () => {
  it('an accepted ask keeps its seat until the offer request moves it', async () => {
    settings.account.joinMode = 'ask'
    await host(7)
    notice({ kind: 'join-ask', key: 9, friend: 'acc9', nick: 'Son' })
    await flush()
    expect(seatsUsed()).toBe(8)
    expect(canInvite()).toBe(false)
    const dec = hold('account_join_decide')
    void answerJoinAsk(9, true)
    await flush()
    expect(room.joinAsks[0].deciding).toBe(true)
    expect(canInvite()).toBe(false)
    // Teklif isteği karar komutunun cevabından önce gelir.
    notice({ kind: 'join-make-offer', key: 9, friend: 'acc9', nick: 'Son' })
    await flush()
    expect(room.joinAsks.length).toBe(0)
    expect(room.pendingJoins).toBe(1)
    expect(seatsUsed()).toBe(8)
    expect(finishes(9, false).length).toBe(0) // kendi yeri yüzünden reddedilmedi
    dec.resolve(undefined)
    await flush()
    expect(seatsUsed()).toBe(8)
  })

  it('duplicate or late asks do not create cards', async () => {
    settings.account.joinMode = 'ask'
    await host()
    notice({ kind: 'join-ask', key: 10, friend: 'a', nick: 'X' })
    notice({ kind: 'join-ask', key: 10, friend: 'a', nick: 'X' })
    notice({ kind: 'join-ended', key: 11, role: 'host', why: 'timeout' })
    notice({ kind: 'join-ask', key: 11, friend: 'b', nick: 'Y' })
    await flush()
    expect(room.joinAsks.map((a) => a.key)).toEqual([10])
  })

  it('an ask whose end event never arrives is cleaned up locally', async () => {
    vi.useFakeTimers()
    settings.account.joinMode = 'ask'
    const p = host()
    await vi.advanceTimersByTimeAsync(0)
    await p
    notice({ kind: 'join-ask', key: 12, friend: 'a', nick: 'X' })
    await vi.advanceTimersByTimeAsync(130_000)
    expect(room.joinAsks.length).toBe(0)
    expect(finishes(12, false).length).toBe(1)
  })

  it('a decision that fails after the room ended is not announced in the next room', async () => {
    settings.account.joinMode = 'ask'
    await host()
    notice({ kind: 'join-ask', key: 13, friend: 'a', nick: 'Eski' })
    await flush()
    const dec = hold('account_join_decide')
    void answerJoinAsk(13, true)
    await flush()
    cancelJoin()
    await host()
    dec.reject({ code: 'join', fail: 'no-attempt' })
    await flush()
    expect(room.infos.some((i) => i.text.includes('Eski'))).toBe(false)
  })

  it('room report failures are retried and shown', async () => {
    vi.useFakeTimers()
    const p = host()
    await vi.advanceTimersByTimeAsync(0)
    await p
    replies.account_room_report = () => Promise.reject(new Error('down'))
    setJoinMode('ask')
    await vi.advanceTimersByTimeAsync(0)
    expect(room.reportIssue).toBe(true)
    const n = named('account_room_report').length
    await vi.advanceTimersByTimeAsync(5_000)
    expect(named('account_room_report').length).toBeGreaterThan(n)
    replies.account_room_report = () => undefined
    await vi.advanceTimersByTimeAsync(10_000)
    expect(room.reportIssue).toBe(false)
  })
})

describe('host: late results', () => {
  it('a failed decision after the offer request arrived is ignored', async () => {
    settings.account.joinMode = 'ask'
    await host()
    notice({ kind: 'join-ask', key: 60, friend: 'a', nick: 'K' })
    await flush()
    const dec = hold('account_join_decide')
    void answerJoinAsk(60, true)
    await dec.called
    notice({ kind: 'join-make-offer', key: 60, friend: 'a', nick: 'K' })
    await flush()
    const peer = h.peers.at(-1)
    dec.reject({ code: 'join', fail: 'no-attempt' })
    await flush()
    expect(peer.closed).toBe(false)
    expect(room.pendingJoins).toBe(1)
    expect(finishes(60, false).length).toBe(0)
    expect(room.infos.some((i) => i.text.includes('K'))).toBe(false)
  })

  it('an audio release that fails after the room ended says nothing in the next room', async () => {
    await host()
    notice({ kind: 'join-make-offer', key: 61, friend: 'a', nick: 'Eski' })
    await flush()
    const peer = h.peers.at(-1)
    let fail!: (e: unknown) => void
    peer.releaseSend = () => new Promise((_, rej) => (fail = rej))
    peer.offer.resolve(desc)
    await flush()
    notice({ kind: 'join-answer', key: 61, sdp: SDP })
    await flush()
    peer.applied.resolve()
    await flush()
    peer.h.onMessage({ type: 'hello', nick: 'x' })
    await flush(60)
    expect(room.members.map((m) => m.nick)).toEqual(['Eski'])
    cancelJoin()
    await host()
    fail(new Error('closed'))
    await flush()
    expect(room.infos.some((i) => i.text.includes('Eski'))).toBe(false)
  })
})

// ---------------------------------------------------------------- katılan

describe('guest', () => {
  it('a late answer result after welcome does not end the room', async () => {
    replies.account_join_request = () => 21
    const ans = hold('account_join_answer')
    const ok = await joinFriend('accH', 'Host')
    expect(ok).toBe(true)
    notice({ kind: 'join-offer', key: 21, sdp: SDP })
    await flush()
    const peer = h.peers.at(-1)
    peer.answer.resolve(desc)
    await flush()
    peer.h.onMessage({ type: 'welcome', you: 2, host: 1, epoch: 1, members: [{ id: 1, nick: 'Host' }, { id: 2, nick: 'Ali' }] })
    await flush()
    expect({ phase: room.phase, error: room.error, notice: room.notice }).toEqual({ phase: 'in-room', error: '', notice: '' })
    expect(peer.held).toBe(false) // kendi sesim karşılamayla bırakıldı
    expect(peer.released).toBe(true)
    ans.reject({ code: 'join', fail: 'no-attempt' })
    await flush()
    expect(room.phase).toBe('in-room')
  })

  it('an end event that arrives before the request result ends the screen', async () => {
    const req = hold('account_join_request')
    const p = joinFriend('accH', 'Host')
    await flush()
    notice({ kind: 'join-ended', key: 22, role: 'guest', why: 'refused' })
    req.resolve(22)
    await p
    await flush()
    expect(room.phase).toBe('ended')
    expect(room.notice + room.error).not.toBe('')
  })

  it('an audio release that fails after leaving does not touch the next screen', async () => {
    replies.account_join_request = () => 25
    await joinFriend('accH', 'Host')
    notice({ kind: 'join-offer', key: 25, sdp: SDP })
    await flush()
    const peer = h.peers.at(-1)
    let fail!: (e: unknown) => void
    peer.releaseSend = () => new Promise((_, rej) => (fail = rej))
    peer.answer.resolve(desc)
    await flush()
    peer.h.onMessage({ type: 'welcome', you: 2, host: 1, epoch: 1, members: [{ id: 1, nick: 'Host' }, { id: 2, nick: 'Ali' }] })
    await flush()
    expect(room.phase).toBe('in-room')
    cancelJoin()
    fail(new Error('closed'))
    await flush()
    expect(room.error).toBe('')
  })

  it('replaced for the current attempt does not leave the screen waiting', async () => {
    replies.account_join_request = () => 23
    await joinFriend('accH', 'Host')
    notice({ kind: 'join-ended', key: 23, role: 'guest', why: 'replaced' })
    await flush()
    expect(room.phase).not.toBe('joining')
  })

  it('a request that never returns still times out', async () => {
    vi.useFakeTimers()
    const req = hold('account_join_request')
    void joinFriend('accH', 'Host')
    await req.called
    expect(room.phase).toBe('joining')
    expect(room.joinStep).toBe('requesting')
    await vi.advanceTimersByTimeAsync(3 * 60_000 - 10)
    expect(room.phase).toBe('joining')
    await vi.advanceTimersByTimeAsync(20)
    expect(room.phase).toBe('ended')
    expect(room.error).toContain('cevap gelmedi')
  })

  it('an offer for an old attempt does not touch the current one', async () => {
    replies.account_join_request = () => 24
    await joinFriend('accH', 'Host')
    const before = h.peers.length
    notice({ kind: 'join-offer', key: 99, sdp: SDP })
    await flush()
    expect(h.peers.length).toBe(before)
    expect(room.joinStep).toBe('requesting')
  })
})

describe('capacity helpers', () => {
  it('the test SDP passes the real checker', () => {
    expect(() => checkRemoteSdp(SDP)).not.toThrow()
  })

  it('seat count covers members, code invites, friend links and asks', async () => {
    settings.account.joinMode = 'ask'
    await host(3) // ben + 2 üye
    room.invites.push({ key: 'ok', step: 'ready' } as any, { key: 'bad', step: 'failed' } as any)
    notice({ kind: 'join-ask', key: 50, friend: 'a', nick: 'S' })
    await flush()
    hold('account_join_decide')
    void answerJoinAsk(50, true)
    await flush()
    notice({ kind: 'join-make-offer', key: 50, friend: 'a', nick: 'S' }) // bağlantıya taşındı
    notice({ kind: 'join-ask', key: 51, friend: 'b', nick: 'T' })
    await flush()
    // 3 + 1 kod daveti (başarısız sayılmaz) + 1 bağlantı + 1 soru
    expect(seatsUsed()).toBe(6)
    expect(seatsUsed(50)).toBe(5)
    expect(seatsUsed(51)).toBe(5)
    expect(seatsUsed()).toBeLessThan(MAX_ROOM_SIZE)
    room.invites.splice(0)
  })
})

describe('ilk bağlantı pencereyi dondurmasın', () => {
  const waiting = () => {
    const d = deferred<void>()
    h.warmUp = () => d.promise
    return d
  }
  afterEach(() => {
    h.warmUp = async () => undefined
  })

  it('oda kurma: ekran kartı cevap verene kadar bağlantı kurulmaz', async () => {
    const d = waiting()
    const before = h.peers.length
    const p = createRoom()
    await flush()
    expect(h.peers.length).toBe(before)
    d.resolve()
    await flush()
    expect(h.peers.length).toBe(before + 1)
    h.peers.at(-1).offer.resolve(desc)
    await p
  })

  it('arkadaşa katılma: beklerken vazgeçilirse mikrofon açılmaz, istek de bağlantı da çıkmaz', async () => {
    const d = waiting()
    const before = h.peers.length
    const opens = h.micOpens
    calls = []
    const p = joinFriend('acc1', 'Veli')
    await flush()
    cancelJoin()
    d.resolve()
    expect(await p).toBe(false)
    expect(h.micOpens).toBe(opens)
    expect(room.error).toBe('')
    expect(h.peers.length).toBe(before)
    expect(named('account_join_request')).toEqual([])
  })
})
