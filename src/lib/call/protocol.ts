// Kontrol kanalı mesajları (docs/MIMARI.md §6.3). Gelen her mesaj güvenilmeyen girdidir:
// burada yalnızca BİÇİM doğrulanır; kimin hangi mesajı gönderebileceği (yetki) oda
// modülünde, mesajın geldiği bağlantıya göre denetlenir.

import { sanitizeNick } from '../invite/codec'
import { MAX_SCREEN_SDP_BYTES, carriesScreenSdp, parseScreen, type ScreenMessage } from '../screen/messages'

/** Sinyal dışındaki mesajlar için üst sınır. */
export const MAX_CONTROL_BYTES = 4096
/** Sinyal (tam SDP taşır) için üst sınır — davet kodundaki SDP sınırıyla uyumlu. */
export const MAX_SIGNAL_BYTES = 72 * 1024
export const MAX_SIGNAL_SDP_CHARS = 60 * 1024
export const MAX_ROOM_SIZE = 8
const MAX_ID = 1_000_000

/** Gürültü bastırma modu (ayarlardaki `NoiseMode` ile aynı değerler) */
export const NOISE_STATES = ['off', 'webrtc', 'ai'] as const
export type NoiseState = (typeof NOISE_STATES)[number]

export interface MemberInfo {
  id: number
  nick: string
}

export type ControlMessage =
  /** yeni üye → host (ilk mesaj) */
  | { type: 'hello'; nick: string }
  /** host → yeni üye: atanan kimlik ve oda durumu */
  | { type: 'welcome'; you: number; host: number; epoch: number; members: MemberInfo[] }
  /** host → herkes: güncel üye listesi (host dahil) */
  | { type: 'members'; host: number; epoch: number; members: MemberInfo[] }
  /**
   * üye → host → hedef: eşleştirme. Üyenin gönderdiğinde `from` 0'dır; host kendisi damgalar.
   * `att`: deneme kimliği — cevap, yalnızca aynı denemenin teklifine uygulanır.
   */
  | { type: 'signal'; to: number; from: number; kind: 'offer' | 'answer'; sdp: string; att: string }
  /**
   * herkes → herkes: mikrofon/hoparlör durumu ve gerçekte çalışan gürültü bastırma modu
   * (seçilen değil: yapay zekâ başlatılamazsa "webrtc"). `noise` 0.2.1'den önceki sürümlerde yok.
   * `screen`: bildiği ekran paylaşımı protokolü (docs/EKRAN.md §3.3); yoksa ekran mesajı gönderilmez.
   */
  | { type: 'state'; muted: boolean; deafened: boolean; noise?: NoiseState; screen?: number }
  /** üye → host: doğrudan bağlı olduğu üyeler (host devri adaylığı için) */
  | { type: 'links'; ok: number[] }
  /** host → herkes: odadan çıkarma */
  | { type: 'kick'; id: number; epoch: number }
  /** herkes → herkes: isteyerek ayrılma */
  | { type: 'bye' }
  /** host → herkes: oda kapandı */
  | { type: 'room-closed'; epoch: number }
  /** host → aday: host olmayı kabul eder misin */
  | { type: 'host-transfer'; epoch: number }
  /** aday → host: kabul */
  | { type: 'host-accept'; epoch: number }
  /** (eski) host → herkes: yeni host, artırılmış epoch ve kimlik sayacı (`next`) */
  | { type: 'host-changed'; host: number; epoch: number; next: number }
  /** ekran paylaşımı (docs/EKRAN.md §3.3) */
  | ScreenMessage

export function encodeControl(m: ControlMessage): string {
  return JSON.stringify(m)
}

/** Eşleştirme denemesi için kısa rastgele kimlik. */
export function newAttemptId(): string {
  const b = new Uint8Array(4)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

const isId = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= MAX_ID
const isEpoch = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_ID

function memberList(x: unknown): MemberInfo[] | null {
  if (!Array.isArray(x) || x.length < 1 || x.length > MAX_ROOM_SIZE) return null
  const out: MemberInfo[] = []
  const seen = new Set<number>()
  for (const m of x) {
    if (typeof m !== 'object' || m === null) return null
    const o = m as Record<string, unknown>
    if (!isId(o.id) || seen.has(o.id) || typeof o.nick !== 'string' || o.nick.length > 256) return null
    seen.add(o.id)
    out.push({ id: o.id, nick: sanitizeNick(o.nick) })
  }
  return out
}

/** Geçersiz ya da bilinmeyen mesajlar için `null`. */
export function parseControl(data: unknown): ControlMessage | null {
  if (typeof data !== 'string' || data.length > MAX_SIGNAL_BYTES) return null
  let x: unknown
  try {
    x = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null
  const o = x as Record<string, unknown>
  if (data.length > MAX_CONTROL_BYTES && o.type !== 'signal') {
    if (!carriesScreenSdp(o) || data.length > MAX_SCREEN_SDP_BYTES) return null
  }

  switch (o.type) {
    case 'hello':
      return typeof o.nick === 'string' && o.nick.length <= 256 ? { type: 'hello', nick: sanitizeNick(o.nick) } : null
    case 'welcome': {
      const members = memberList(o.members)
      if (!isId(o.you) || !isId(o.host) || !isEpoch(o.epoch) || !members) return null
      if (!members.some((m) => m.id === o.you) || !members.some((m) => m.id === o.host)) return null
      return { type: 'welcome', you: o.you, host: o.host, epoch: o.epoch, members }
    }
    case 'members': {
      const members = memberList(o.members)
      if (!isId(o.host) || !isEpoch(o.epoch) || !members || !members.some((m) => m.id === o.host)) return null
      return { type: 'members', host: o.host, epoch: o.epoch, members }
    }
    case 'signal':
      if (!isId(o.to) || !(o.from === 0 || isId(o.from))) return null
      if (o.kind !== 'offer' && o.kind !== 'answer') return null
      if (typeof o.sdp !== 'string' || o.sdp.length > MAX_SIGNAL_SDP_CHARS || !o.sdp.startsWith('v=0')) return null
      if (typeof o.att !== 'string' || !/^[0-9a-f]{8}$/.test(o.att)) return null
      return { type: 'signal', to: o.to, from: o.from as number, kind: o.kind, sdp: o.sdp, att: o.att }
    case 'state': {
      if (typeof o.muted !== 'boolean' || typeof o.deafened !== 'boolean') return null
      // Tanınmayan gürültü modu (ör. ileriki bir sürümün yeni modu) mesajı geçersiz kılmaz; yok sayılır.
      const noise = NOISE_STATES.find((n) => n === o.noise)
      const out: ControlMessage = { type: 'state', muted: o.muted, deafened: o.deafened }
      if (noise) out.noise = noise
      if (isId(o.screen)) out.screen = o.screen
      return out
    }
    case 'links':
      if (!Array.isArray(o.ok) || o.ok.length > MAX_ROOM_SIZE || !o.ok.every(isId)) return null
      return { type: 'links', ok: [...new Set(o.ok as number[])] }
    case 'kick':
      return isId(o.id) && isEpoch(o.epoch) ? { type: 'kick', id: o.id, epoch: o.epoch } : null
    case 'bye':
      return { type: 'bye' }
    case 'room-closed':
      return isEpoch(o.epoch) ? { type: 'room-closed', epoch: o.epoch } : null
    case 'host-transfer':
      return isEpoch(o.epoch) ? { type: 'host-transfer', epoch: o.epoch } : null
    case 'host-accept':
      return isEpoch(o.epoch) ? { type: 'host-accept', epoch: o.epoch } : null
    case 'host-changed':
      return isId(o.host) && isEpoch(o.epoch) && isId(o.next) ? { type: 'host-changed', host: o.host, epoch: o.epoch, next: o.next } : null
    default:
      return parseScreen(o)
  }
}

/** Basit hız sınırı: kısa sürede çok fazla mesaj gönderen bağlantının fazlası düşürülür. */
export class RateLimiter {
  private tokens: number
  private last = performance.now()

  constructor(
    private readonly perSecond = 20,
    private readonly burst = 40,
  ) {
    this.tokens = burst
  }

  allow(): boolean {
    const now = performance.now()
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

/**
 * Bir bağlantının gelen mesajları: çözer ve sınırlar. Ekran mesajları oda mesajlarının hakkını
 * tüketmez (internet testi raporları `members` ve `state`'i düşürmesin); SDP taşıyan ekran
 * mesajlarının kendi, daha dar sınırı vardır. Sınıf, çözülen mesajın türüdür; çözme işinin
 * kendisini geniş bir genel sınır korur (olağan trafiğin çok üstünde).
 */
export class Inbound {
  private readonly raw = new RateLimiter(120, 240)
  private readonly room = new RateLimiter()
  /** İnternet testinde alıcı 50 ms'de bir rapor verir. */
  private readonly screen = new RateLimiter(40, 80)
  private readonly screenSdp = new RateLimiter(2, 8)

  /** Geçersiz ya da sınırı aşan mesaj için `null`. */
  receive(data: unknown): ControlMessage | null {
    if (!this.raw.allow()) return null
    const m = parseControl(data)
    const limit = !m || !m.type.startsWith('screen') ? this.room : carriesScreenSdp(m) ? this.screenSdp : this.screen
    return limit.allow() ? m : null
  }
}
