// Ekran paylaşımı mesajları (docs/EKRAN.md §3.3). Kontrol kanalından gider; burada yalnızca BİÇİM
// doğrulanır. Kimin neyi gönderebileceğini oturum (`session.ts`) mesajın geldiği üyeye göre denetler.

/** `state` mesajında duyurulan ekran protokolü sürümü. */
export const SCREEN_PROTO = 1
/** Görüntü SDP'si ses SDP'sinden büyüktür (denemede 4,4 KB); 4 KB'lik mesaj sınırına sığmaz. */
export const MAX_SCREEN_SDP_CHARS = 32 * 1024
/** Aynı SDP'nin JSON hâli (satır sonları iki karaktere çıkar) ve zarfı. */
export const MAX_SCREEN_SDP_BYTES = 34 * 1024
/** Paylaşan hariç oda: en çok izleyen. */
export const MAX_VIEWERS = 7

export const HEIGHTS = [720, 1080, 1440, 2160] as const
export type Height = (typeof HEIGHTS)[number]
export const RATES = [15, 30, 60] as const
export type Fps = (typeof RATES)[number]

/** İzlemenin neden bittiği. `renew`: hat düzeldi, bağlantı yeniden kurulacak (izleyen hemen yeniden ister). */
export const STOP_REASONS = ['left', 'full', 'failed', 'slow', 'decode', 'limit', 'uplink', 'ended', 'renew'] as const
export type StopReason = (typeof STOP_REASONS)[number]
/** Sorun kimde: izleyenin hattı, izleyenin bilgisayarı, paylaşanın hattı, ikisinden biri (tek izleyen), yok. */
export const SLOW_WHO = ['viewer', 'decode', 'sharer', 'link', 'none'] as const
export type SlowWho = (typeof SLOW_WHO)[number]
/** `queued`: sırada (bağlantı süreleri işlemez). */
export const FLOW_STATES = ['queued', 'sending', 'paused'] as const
export type FlowState = (typeof FLOW_STATES)[number]

export interface Share {
  owner: number
  sid: string
  phase: 'reserved' | 'live'
}

/** `screen-renew` cevabı: sorunun numarası ve sahibin o anki üye listesi. Görüntü yalnızca bu listedeki
 *  üyelere gider: `members` mesajı kaçmış olsa da çıkarılan kişiye gönderim süresiz sürmez. */
export interface Renewed {
  n: string
  members: number[]
}

export interface ShareInfo {
  sid: string
  codec: string
  height: Height
  fps: Fps
  /** Şu an kaç kişiye yer var (toplam) ve kaçı dolu. */
  cap: number
  used: number
  audio: boolean
}

/** İzleyenin saniyelik raporu; sayaçlar bağlantının başından beri birikir. */
export interface HealthReport {
  /** alınan bayt */
  rx: number
  /** çözülen ve düşen kare */
  dec: number
  drop: number
  /** son çözülen kareden beri geçen süre, son saniyenin ortalama tamponu (ms) */
  age: number
  buf: number
  /** pencere görünür mü */
  vis: boolean
}

export type ScreenMessage =
  | { type: 'screen-ask'; epoch: number; sid: string }
  | { type: 'screen-live'; epoch: number; sid: string }
  | { type: 'screen-release'; epoch: number; sid: string }
  | { type: 'screen-renew'; epoch: number; sid: string; n: string }
  /** Oda sahibi → herkes: her zaman tam durum. */
  | { type: 'screen'; epoch: number; rev: number; share: Share | null; renewed?: Renewed }
  | ({ type: 'screen-info' } & ShareInfo)
  | { type: 'screen-probe'; sid: string; att: string; step: 'sdp'; kind: 'offer' | 'answer'; sdp: string }
  | { type: 'screen-probe'; sid: string; att: string; step: 'report'; k: number; bytes: number; delay: number }
  | { type: 'screen-probe'; sid: string; att: string; step: 'end' }
  /** Paylaşan → üye ve cevabı: ses bağlantısının gidiş-dönüşü (`ping.ts`) */
  | { type: 'screen-ping' | 'screen-pong'; n: number }
  | { type: 'screen-watch'; sid: string; att: string }
  | { type: 'screen-sdp'; sid: string; att: string; kind: 'offer' | 'answer'; sdp: string }
  | { type: 'screen-flow'; sid: string; att: string; state: FlowState }
  | ({ type: 'screen-health'; sid: string; att: string } & HealthReport)
  | { type: 'screen-slow'; sid: string; att: string; who: SlowWho }
  | { type: 'screen-stop'; sid: string; att: string; why: StopReason }

/** 128 bit rastgele değer: paylaşım (`sid`), deneme (`att`) ve yenileme (`n`) işareti. Sır değildir. */
export function newToken(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

const isToken = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x)
const isInt = (x: unknown, max: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= max
const isSdp = (x: unknown): x is string => typeof x === 'string' && x.length <= MAX_SCREEN_SDP_CHARS && x.startsWith('v=0')
const isKind = (x: unknown): x is 'offer' | 'answer' => x === 'offer' || x === 'answer'
const oneOf = <T>(list: readonly T[], x: unknown): x is T => (list as readonly unknown[]).includes(x)

const MAX_EPOCH = 1_000_000
const MAX_REV = 1_000_000_000
const MAX_BYTES = 1e13
const MAX_MS = 3_600_000

function parseShare(x: unknown): Share | null | undefined {
  if (x === null) return null
  if (typeof x !== 'object') return undefined
  const o = x as Record<string, unknown>
  if (!isInt(o.owner, MAX_EPOCH) || o.owner < 1 || !isToken(o.sid)) return undefined
  if (o.phase !== 'reserved' && o.phase !== 'live') return undefined
  return { owner: o.owner, sid: o.sid, phase: o.phase }
}

function parseRenewed(x: unknown): Renewed | null {
  if (typeof x !== 'object' || x === null) return null
  const { n, members } = x as Record<string, unknown>
  if (!isToken(n) || !Array.isArray(members) || members.length > MAX_VIEWERS + 1) return null
  return members.every((id) => isInt(id, MAX_EPOCH) && id > 0) ? { n, members: members as number[] } : null
}

/** Ekran mesajı değilse ya da biçimi bozuksa `null`. */
export function parseScreen(o: Record<string, unknown>): ScreenMessage | null {
  switch (o.type) {
    case 'screen-ask':
    case 'screen-live':
    case 'screen-release':
      return isInt(o.epoch, MAX_EPOCH) && isToken(o.sid) ? { type: o.type, epoch: o.epoch, sid: o.sid } : null
    case 'screen-renew':
      return isInt(o.epoch, MAX_EPOCH) && isToken(o.sid) && isToken(o.n) ? { type: 'screen-renew', epoch: o.epoch, sid: o.sid, n: o.n } : null
    case 'screen': {
      const share = parseShare(o.share)
      if (!isInt(o.epoch, MAX_EPOCH) || !isInt(o.rev, MAX_REV) || share === undefined) return null
      if (o.renewed === undefined) return { type: 'screen', epoch: o.epoch, rev: o.rev, share }
      const renewed = parseRenewed(o.renewed)
      return renewed ? { type: 'screen', epoch: o.epoch, rev: o.rev, share, renewed } : null
    }
    case 'screen-info':
      if (!isToken(o.sid) || typeof o.codec !== 'string' || !/^avc1\.[0-9a-f]{6}$/i.test(o.codec)) return null
      if (!oneOf(HEIGHTS, o.height) || !oneOf(RATES, o.fps) || typeof o.audio !== 'boolean') return null
      if (!isInt(o.cap, MAX_VIEWERS) || !isInt(o.used, MAX_VIEWERS)) return null
      return { type: 'screen-info', sid: o.sid, codec: o.codec, height: o.height, fps: o.fps, cap: o.cap, used: o.used, audio: o.audio }
    case 'screen-ping':
    case 'screen-pong':
      return isInt(o.n, MAX_REV) ? { type: o.type, n: o.n } : null
    default:
  }

  // Kalanların hepsi bir denemeye aittir.
  const { sid, att } = o
  if (!isToken(sid) || !isToken(att)) return null
  switch (o.type) {
    case 'screen-probe':
      if (o.step === 'sdp') return isKind(o.kind) && isSdp(o.sdp) ? { type: 'screen-probe', sid, att, step: 'sdp', kind: o.kind, sdp: o.sdp } : null
      if (o.step === 'report') {
        if (!isInt(o.k, 1000) || !isInt(o.bytes, MAX_BYTES) || !isInt(o.delay, MAX_MS)) return null
        return { type: 'screen-probe', sid, att, step: 'report', k: o.k, bytes: o.bytes, delay: o.delay }
      }
      return o.step === 'end' ? { type: 'screen-probe', sid, att, step: 'end' } : null
    case 'screen-watch':
      return { type: 'screen-watch', sid, att }
    case 'screen-sdp':
      return isKind(o.kind) && isSdp(o.sdp) ? { type: 'screen-sdp', sid, att, kind: o.kind, sdp: o.sdp } : null
    case 'screen-flow':
      return oneOf(FLOW_STATES, o.state) ? { type: 'screen-flow', sid, att, state: o.state } : null
    case 'screen-health':
      if (!isInt(o.rx, MAX_BYTES) || !isInt(o.dec, MAX_REV) || !isInt(o.drop, MAX_REV)) return null
      if (!isInt(o.age, MAX_MS) || !isInt(o.buf, MAX_MS) || typeof o.vis !== 'boolean') return null
      return { type: 'screen-health', sid, att, rx: o.rx, dec: o.dec, drop: o.drop, age: o.age, buf: o.buf, vis: o.vis }
    case 'screen-slow':
      return oneOf(SLOW_WHO, o.who) ? { type: 'screen-slow', sid, att, who: o.who } : null
    case 'screen-stop':
      return oneOf(STOP_REASONS, o.why) ? { type: 'screen-stop', sid, att, why: o.why } : null
    default:
      return null
  }
}

/** Tam SDP taşıyan ekran mesajı mı (4 KB'lik sınırdan muaf, ayrı hız sınırına tabi). */
export const carriesScreenSdp = (o: { type?: unknown; step?: unknown }): boolean =>
  o.type === 'screen-sdp' || (o.type === 'screen-probe' && o.step === 'sdp')
