// Peer'in tutulan ses göndericisi (tek tıkla katılmada kabule kadar ses gitmez). Gerçek Peer sınıfı;
// yalnızca RTCPeerConnection ve göndericiler taklit edilir.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../rtc/ice', () => ({
  collectCandidates() {},
  family: () => 'v4',
  iceServers: () => [],
  waitForGatheringComplete: async () => ({ ms: 1, complete: true }),
}))

type Track = { id: string; kind: 'audio' }
class FakeSender {
  track: Track | null
  replaced: (Track | null)[] = []
  fail = false
  gate: Promise<void> | null = null
  streams: unknown[] = []
  constructor(t: Track | null) {
    this.track = t
  }
  async replaceTrack(t: Track | null) {
    if (this.gate) await this.gate
    if (this.fail) throw new Error('replace failed')
    this.track = t
    this.replaced.push(t)
  }
  setStreams(...s: unknown[]) {
    this.streams = s
  }
}
class FakeTransceiver {
  direction: string
  currentDirection: string | null = null
  receiver = { track: { kind: 'audio' } }
  constructor(
    public sender: FakeSender,
    direction: string,
  ) {
    this.direction = direction
  }
}
class FakePc {
  static audioInOffer = true
  srdGate: Promise<void> | null = null
  addTrackCalls = 0
  transceivers: FakeTransceiver[] = []
  localDescription: { sdp: string } | null = null
  signalingState = 'stable'
  connectionState = 'new'
  addEventListener() {}
  createDataChannel() {
    return { addEventListener() {}, readyState: 'connecting', close() {} }
  }
  addTransceiver(_kind: string, o: { direction: string }) {
    const t = new FakeTransceiver(new FakeSender(null), o.direction)
    this.transceivers.push(t)
    return t
  }
  addTrack(t: Track) {
    this.addTrackCalls++
    const tr = new FakeTransceiver(new FakeSender(t), 'sendrecv')
    this.transceivers.push(tr)
    return tr.sender
  }
  getTransceivers() {
    return this.transceivers
  }
  getSenders() {
    return this.transceivers.map((t) => t.sender)
  }
  async setRemoteDescription() {
    if (this.srdGate) await this.srdGate
    // Teklif bir ses bölümü içerir: alıcı yönlü bir alıcı-verici oluşur.
    if (FakePc.audioInOffer && this.transceivers.length === 0) this.transceivers.push(new FakeTransceiver(new FakeSender(null), 'recvonly'))
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'v=0' }
  }
  async setLocalDescription(d: { sdp: string }) {
    this.localDescription = d
  }
  close() {}
}
vi.stubGlobal('RTCPeerConnection', FakePc)
afterAll(() => vi.unstubAllGlobals())

const { Peer } = await import('./peer')
const { SDP } = await import('./room.join.fixtures')

const handlers = { onLog() {}, onConnection() {}, onTrack() {}, onChannelOpen() {}, onMessage() {}, onEnd() {} }
const track = (id: string): Track => ({ id, kind: 'audio' })
const stream = (t: Track) => ({ getAudioTracks: () => [t] }) as unknown as MediaStream
let p: InstanceType<typeof Peer>
const pc = () => (p as unknown as { pc: FakePc }).pc

beforeEach(() => {
  FakePc.audioInOffer = true
  p = new Peer(handlers as never)
})

describe('Peer held send', () => {
  it('attachHeld adds an empty sender; release gives it the track', async () => {
    p.attachHeld(stream(track('a')))
    const s = pc().getSenders()[0]
    expect(s.track).toBeNull()
    expect(pc().transceivers[0].direction).toBe('sendrecv')
    expect(p.sendHeld).toBe(true)
    await p.releaseSend()
    expect(s.track?.id).toBe('a')
    expect(p.sendHeld).toBe(false)
  })

  it('a mic switch while held only changes the held track', async () => {
    p.attachHeld(stream(track('a')))
    await p.replaceTrack(track('b') as unknown as MediaStreamTrack)
    const s = pc().getSenders()[0]
    expect(s.replaced).toEqual([])
    await p.releaseSend()
    expect(s.track?.id).toBe('b')
  })

  it('a mic switch during release ends with the newest track', async () => {
    p.attachHeld(stream(track('a')))
    const s = pc().getSenders()[0]
    let open!: () => void
    s.gate = new Promise((r) => (open = r))
    const rel = p.releaseSend()
    await Promise.resolve()
    await p.replaceTrack(track('b') as unknown as MediaStreamTrack) // tutulan parça güncellenir
    s.gate = null
    open()
    await rel
    expect(s.track?.id).toBe('b')
    expect(p.sendHeld).toBe(false)
  })

  it('a failed release keeps the track held and reports the error', async () => {
    p.attachHeld(stream(track('a')))
    const s = pc().getSenders()[0]
    s.fail = true
    await expect(p.releaseSend()).rejects.toThrow('replace failed')
    expect(p.sendHeld).toBe(true)
    s.fail = false
    await p.releaseSend()
    expect(s.track?.id).toBe('a')
  })

  it('a held answer leaves the answering sender empty', async () => {
    await p.makeAnswer(SDP, stream(track('g')), true)
    const tr = pc().transceivers[0]
    expect(tr.direction).toBe('sendrecv')
    expect(tr.sender.track).toBeNull()
    expect(p.sendHeld).toBe(true)
    await p.releaseSend()
    expect(tr.sender.track?.id).toBe('g')
  })

  it('a normal answer sends at once', async () => {
    await p.makeAnswer(SDP, stream(track('g')))
    expect(p.sendHeld).toBe(false)
    expect(pc().getSenders().some((s) => s.track?.id === 'g')).toBe(true)
  })
})

describe('Peer held send: failure paths', () => {
  it('a mic switch while the remote offer is applied ends with the newest track held', async () => {
    let open!: () => void
    pc().srdGate = new Promise((r) => (open = r))
    const ans = p.makeAnswer(SDP, stream(track('a')), true)
    await Promise.resolve()
    await p.replaceTrack(track('b') as unknown as MediaStreamTrack)
    open()
    await ans
    const tr = pc().transceivers[0]
    expect(tr.sender.track).toBeNull()
    expect(tr.sender.replaced).toEqual([])
    await p.releaseSend()
    expect(tr.sender.track?.id).toBe('b')
  })

  it('a held answer without an audio section fails and never attaches the mic', async () => {
    FakePc.audioInOffer = false
    await expect(p.makeAnswer(SDP, stream(track('a')), true)).rejects.toThrow()
    expect(pc().addTrackCalls).toBe(0)
    expect(pc().getSenders().some((s) => s.track !== null)).toBe(false)
  })

  it('held send without a mic track fails', async () => {
    const none = { getAudioTracks: () => [] } as unknown as MediaStream
    expect(() => p.attachHeld(none)).toThrow()
    await expect(p.makeAnswer(SDP, none, true)).rejects.toThrow()
    expect(pc().addTrackCalls).toBe(0)
  })

  it('a failure on the second replace empties the sender and keeps the newest track held', async () => {
    p.attachHeld(stream(track('a')))
    const s = pc().getSenders()[0]
    let open!: () => void
    s.gate = new Promise((r) => (open = r))
    const rel = p.releaseSend()
    await Promise.resolve()
    await p.replaceTrack(track('b') as unknown as MediaStreamTrack)
    const orig = s.replaceTrack.bind(s)
    let n = 0
    // İlk değiştirme (a) zaten başladı ve başarılı olur; sonraki (b) başarısız; boşaltma (null) başarılı.
    s.replaceTrack = async (t: Track | null) => {
      n++
      if (n === 1) throw new Error('second failed')
      return orig(t)
    }
    s.gate = null
    open()
    await expect(rel).rejects.toThrow('second failed')
    expect(s.replaced.map((t) => t?.id ?? null)).toEqual(['a', null])
    expect(s.track).toBeNull()
    expect(p.sendHeld).toBe(true)
  })

  it('concurrent releases run once', async () => {
    p.attachHeld(stream(track('a')))
    const s = pc().getSenders()[0]
    await Promise.all([p.releaseSend(), p.releaseSend()])
    expect(s.replaced.map((t) => t?.id)).toEqual(['a'])
  })
})
