// Oda: 1:1 ve grup (en fazla 8 kişi) görüşmeleri tek modelde (docs/MIMARI.md §6).
//
// - Odayı kuran host'tur. Yeni kişi yalnızca host ile davet/cevap kodu değişir.
// - Ses mesh: herkes herkese doğrudan bağlanır. Üyeler arası eşleştirme host'un
//   kontrol kanalı üzerinden iletilir; kimliği küçük olan teklif (offer) gönderir.
// - Host üye kimliklerini atar; üye listesinin tek doğruluk kaynağı host'tur.
// - Yetki: bir mesajın kabul edilip edilmeyeceği, geldiği BAĞLANTIYA göre belirlenir.
// - Host beklenmedik koparsa oda kapanır (~15 sn toparlanma payı); isteyerek ayrılırken
//   yeni host'u kendisi seçer (yalnızca herkese doğrudan bağlı üyeler aday).
//
// Eşzamanlılık: her akış `gen` yakalar, her await sonrasında `stale()` ile kontrol eder.
//
// Tek tıkla katılma (docs/UYELIK.md §6): teklif ve cevap kod yerine Rust üzerinden, imzalı
// mesajlarla gider. Sahip tarafında arkadaş denemesi bir davet bağlantısıdır (`invitePeers`,
// arayüz listesinde görünmez); odaya alınırken ad, arkadaşın kendi bildirdiği değil listedeki
// imzalı addır. Oda durumu Rust'a sıralı (`rev`) bildirilir; yer ayırmayı Rust yapar, odaya
// alırken son denetim burada yine yapılır.

import { untrack } from 'svelte'
import { account, joinAnswer, joinAvailable, joinCancel, joinDecide, joinFinish, joinOffer, joinRequest, roomReport, setJoinHandler } from '../account/account.svelte'
import { joinEndText } from '../account/text'
import type { Friend, JoinMode, JoinNotice } from '../account/types'
import { devices, micErrorText } from '../audio/devices.svelte'
import { AI_MODEL, MODEL_NAMES, MicChain, resetNoiseFailures } from '../audio/mic'
import { resetVadLevel, setVadLevel } from '../audio/vad.svelte'
import { LevelMeter, RemotePlayer, playRoomTone, playViewerTone } from '../audio/player'
import { ptt, startPtt, stopPtt } from '../audio/ptt.svelte'
import { INVITE_TTL_MS, InviteError, decodeInvite, encodeInvite, newInviteId, type InvitePayload } from '../invite/codec'
import { errText, log } from '../log.svelte'
import { summarizeCandidates, type NatVerdict } from '../rtc/ice'
import { SdpError, checkRemoteSdp, redactConn } from '../rtc/sdp'
import { warmUpCodecs } from '../rtc/warmup'
import { saveSettingsSoon, settings, type NoiseMode } from '../settings.svelte'
import { SCREEN_PROTO, type ScreenMessage } from '../screen/messages'
import { screenRoom } from '../screen/screen.svelte'
import { system } from '../system.svelte'
import { Admissions, type Admission, type Base, type Snap } from './admissions'
import { Peer, type LocalDescription, type PeerEnd } from './peer'
import { MAX_ROOM_SIZE, newAttemptId, type ControlMessage, type MemberInfo } from './protocol'

// ---------- sabitler ----------

const CLOCK_SKEW_MS = 2 * 60 * 1000
const CONNECT_TIMEOUT_MS = 45_000
/** Host bağlantısı bu sürede toparlanmazsa oda kapanır. */
const HOST_GRACE_MS = 15_000
/** Üyeler arası bağlantı bu sürede toparlanmazsa "koptu" sayılır. */
const MESH_GRACE_MS = 20_000
const TRANSFER_TIMEOUT_MS = 5_000
/** Sahibin "katılmak istiyor" sorusunun süresi (Rust'taki süreyle aynı; asıl süreyi Rust tutar). */
const JOIN_ASK_MS = 120_000
/** Katılan: Rust'tan hiç olay gelmezse ekran en geç bu kadar bekler (asıl süreleri Rust tutar). */
const FRIEND_JOIN_GUARD_MS = 3 * 60_000
const REPORT_RETRY_MIN_MS = 5_000
const REPORT_RETRY_MAX_MS = 60_000

// ---------- durum ----------

export type RoomPhase = 'idle' | 'joining' | 'in-room' | 'ended'
/** Kodla: preparing → answer-ready → (bağlantı). Arkadaşla: preparing → requesting → (asking) → connecting. */
export type JoinStep = 'preparing' | 'answer-ready' | 'connecting' | 'requesting' | 'asking'
export type LinkState = 'connecting' | 'connected' | 'reconnecting' | 'failed'

export interface Member {
  id: number
  nick: string
  link: LinkState
  /** Bağlantı en az bir kez kuruldu mu ("kurulamadı" / "koptu" ayrımı) */
  everConnected: boolean
  rttMs: number | null
  lossPct: number | null
  path: string
  speaking: boolean
  muted: boolean
  deafened: boolean
  /** Kişinin gerçekte çalışan gürültü bastırma modu; eski sürümler bildirmez (null) */
  noise: NoiseMode | null
  /** Bildiği ekran paylaşımı protokolü (0: bilmiyor, eski sürüm) */
  screen: number
  volume: number
}

export interface InviteView {
  key: string
  step: 'preparing' | 'ready' | 'connecting' | 'failed'
  code: string
  nat: NatVerdict | null
  gatherComplete: boolean
  expiresAt: number
  error: string
}

export const room = $state({
  phase: 'idle' as RoomPhase,
  joinStep: 'preparing' as JoinStep,
  selfId: 0,
  hostId: 0,
  epoch: 0,
  isHost: false,
  /** Diğer üyeler (kendin hariç) */
  members: [] as Member[],
  /** Host: bekleyen davetler */
  invites: [] as InviteView[],
  /** Katılan: cevap kodu ve davet bilgisi; `via`: kodla mı arkadaş listesinden mi */
  join: { code: '', nat: null as NatVerdict | null, gatherComplete: true, expiresAt: 0, hostNick: '', via: 'code' as 'code' | 'friend' },
  /** Sahip: "bana sor" kipinde katılmak isteyenler (ilki gösterilir) */
  /** Sahip: "bana sor" soruları. `deciding`: kabul edildi, Rust'ın teklif isteği bekleniyor (yer tutulur). */
  joinAsks: [] as { key: number; friend: string; nick: string; until: number; deciding: boolean }[],
  /** Sahip: oda durumu Rust'a iletilemiyor (yeniden deneniyor); katılma kipi sunucuda eski kalmış olabilir. */
  reportIssue: false,
  /** Sahip: süren tek tıkla katılmalar (yer tutar) */
  pendingJoins: 0,
  startedAt: 0,
  error: '',
  notice: '',
  muted: false,
  deafened: false,
  speaking: false,
  micOpen: false,
  micIssue: '' as '' | 'muted' | 'ended',
  /** Mikrofon zincirinde gerçekten çalışan gürültü bastırma ('' = mikrofon kapalı) */
  noiseActive: '' as NoiseMode | '',
  /** Ses algılama modu seçili ama kapı kurulamadı: mikrofon kapalı tutulur */
  vadFailed: false,
  outputFailed: false,
  /** Host ayrılma penceresi açık mı; kapanınca pencere de kapanacak mı */
  leaveDialog: false,
  closeAfterLeave: false,
  leaving: false,
  /** Host: üyelerin bağlantı raporları değiştikçe artar (devir adaylarının yeniden hesaplanması için) */
  reportsRev: 0,
  /** Üye: host bağlantısı koptu; bu ana kadar toparlanmazsa oda kapanır (0 = sorun yok) */
  hostReconnectUntil: 0,
  /** Oda içi kısa bildirimler (katıldı, ayrıldı, bağlantı koptu…); birkaç saniye sonra kaybolur */
  infos: [] as { id: number; text: string }[],
})

/** Odada yer tutan her şey (tek hesap, her yerde aynı): ben, üyeler, kodla bekleyen davetler
 *  (başarısızlar hariç), arkadaş katılmaları (bağlanan ve sorulan; karar bekleyen dahil). Rust da
 *  bunları sayar. `except`: bu arkadaş denemesinin kendi yeri sayılmaz (kendisi için yer var mı). */
export function seatsUsed(except?: number): number {
  const own =
    except === undefined ? 0 : (invitePeers.has(friendKey(except)) ? 1 : 0) + (room.joinAsks.some((a) => a.key === except) ? 1 : 0)
  return 1 + room.members.length + room.invites.filter((i) => i.step !== 'failed').length + room.pendingJoins + room.joinAsks.length - own
}

/** Ayrılırken yeni davet açılmaz. */
export const canInvite = () => room.isHost && room.phase === 'in-room' && !room.leaving && seatsUsed() < MAX_ROOM_SIZE

// ---------- bağlantılar (reaktif olmayan) ----------

interface Link {
  peer: Peer
  player: RemotePlayer | null
  connected: boolean
  channelOpen: boolean
  timer?: ReturnType<typeof setTimeout>
  /** Kimlik atanmadan önce gelen ses parçası; kimlik atanınca çalınır. */
  pendingStream?: MediaStream
  /** Mesh eşleştirme denemesinin kimliği: cevap yalnızca aynı denemeye uygulanır. */
  att?: string
}

/** Mesh: küçük kimlikli tarafın yeniden deneme sayısı ve zamanlayıcısı */
const meshRetries = new Map<number, { count: number; timer?: ReturnType<typeof setTimeout> }>()
/** Her kopuştan sonra yeniden deneme aralıkları; bağlantı kurulunca sayaç sıfırlanır. */
const MESH_RETRY_DELAYS_MS = [4_000, 12_000, 30_000, 60_000]
/** Host: üyeler arası sinyal iletim bütçesi (çift başına, kayan pencere) */
const relayLog = new Map<string, number[]>()
const RELAY_WINDOW_MS = 30_000
const RELAY_MAX_PER_WINDOW = 6

function setReports(id: number, ok: Set<number> | null) {
  if (ok) linkReports.set(id, ok)
  else linkReports.delete(id)
  room.reportsRev++
}

/** Üye kimliği → bağlantı */
const links = new Map<number, Link>()
/** Host: davet anahtarı → bekleyen bağlantı */
/** Bekleyen davet bağlantıları. `friend`: tek tıkla katılma denemesi (Rust'taki numarası ve listedeki adı). */
const invitePeers = new Map<
  string,
  {
    id: string
    exp: number
    link: Link
    timer?: ReturnType<typeof setTimeout>
    friend?: { key: number; nick: string }
    /** Arkadaş: cevap uygulandı (ikinci cevap yok sayılır). */
    answered?: boolean
    admitting?: boolean
    /** Arkadaş: Rust'ın kabulünü bekleyen kabul (bağlantı kapanınca hemen başarısız sayılır). */
    adm?: Admission
  }
>()
/** Katılan: host'a bağlantı, karşılama gelene kadar */
let joinLink: Link | null = null
/** Host: üyelerin bildirdiği doğrudan bağlantılar */
const linkReports = new Map<number, Set<number>>()

let local: MicChain | null = null
let meter: LevelMeter | null = null
let nextId = 2
let gen = 0
let statsTimer: ReturnType<typeof setInterval> | undefined
let levelTimer: ReturnType<typeof setInterval> | undefined
let joinTimer: ReturnType<typeof setTimeout> | undefined
let hostGraceTimer: ReturnType<typeof setTimeout> | undefined
let linksReportTimer: ReturnType<typeof setTimeout> | undefined
/** Host devrinde adayın kabulünü bekleyen söz */
let transferWait: { id: number; epoch: number; resolve: (ok: boolean) => void } | null = null
/** Üye: host devri kabul edildi, host-changed bekleniyor */
let acceptedTransferEpoch = 0

function stale(my: number, ...orphans: (MicChain | null | undefined)[]): boolean {
  if (my === gen) return false
  for (const s of orphans) s?.close()
  return true
}

const member = (id: number) => room.members.find((m) => m.id === id)
const nickOf = (id: number) => member(id)?.nick || 'Biri'

// ---------- mikrofon ----------

class MicError extends Error {
  constructor(cause: unknown) {
    super(micErrorText(cause))
    this.name = 'MicError'
  }
}

const NOISE_NAMES = { off: 'kapalı', webrtc: 'yerleşik (klasik)', ai: `yapay zekâ (${MODEL_NAMES[AI_MODEL]})` } as const

/** Mikrofonu seçili gürültü bastırmayla açar. Parçalar kapalı başlar; kapıyı applyGate açar. */
async function openMic(): Promise<MicChain> {
  const my = gen
  await warmUpCodecs() // her ilk bağlantı mikrofondan sonra kurulur; pencere orada donmasın
  if (stale(my)) throw new Error('Vazgeçildi') // beklerken vazgeçildi: mikrofon hiç açılmasın (çağıranlar bunu göstermez)
  let s: MicChain
  try {
    s = await MicChain.open(settings.input.id, settings.noise, settings.mode === 'vad' ? { thresholdDb: settings.vad.thresholdDb } : null)
  } catch (e) {
    log(`getUserMedia: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`, 'error')
    throw new MicError(e)
  }
  for (const t of s.raw.getAudioTracks()) {
    const st = t.getSettings()
    const on = (x: boolean | string | undefined) => (x === undefined ? '?' : x && x !== 'false' ? 'açık' : 'kapalı')
    log(
      `Mikrofon açıldı: "${t.label}"${t.muted ? ' (işletim sistemi sesi kesiyor)' : ''} · gürültü bastırma ${NOISE_NAMES[s.mode]}` +
        ` · yankı engelleme ${on(st.echoCancellation)} · yerleşik NS ${on(st.noiseSuppression)} · otomatik seviye ${on(st.autoGainControl)}` +
        `${st.sampleRate ? ` · ${st.sampleRate} Hz` : ''}${s.gated ? ' · ses algılama' : ''}${s.latencyMs ? ` · +${s.latencyMs} ms` : ''}`,
    )
    const mine = () => local === s
    s.onLevel = (db, open) => {
      if (mine()) setVadLevel(db, open)
    }
    // Gürültü bastırma görüşme sırasında bozulursa zincir yedekle (yerleşik NS) yenilenir.
    s.onBroken = () => {
      if (mine()) void switchInput()
    }
    t.addEventListener('mute', () => {
      log(`Mikrofondan ses gelmiyor: "${t.label}"`, 'warn')
      if (mine()) room.micIssue = 'muted'
    })
    t.addEventListener('unmute', () => {
      if (mine() && room.micIssue === 'muted') room.micIssue = ''
    })
    t.addEventListener('ended', () => {
      log(`Mikrofon kapandı (cihaz çıkarıldı ya da erişim kesildi): "${t.label}"`, 'error')
      if (mine()) {
        room.micIssue = 'ended'
        applyGate()
      }
    })
  }
  return s
}

function gateOpen(): boolean {
  if (room.muted || room.deafened || room.leaving || system.locked) return false
  if (room.phase !== 'in-room' || room.micIssue === 'ended') return false
  // Ses algılamada sesi zincirdeki kapı süzer; kapı kurulamadıysa hiçbir şey gönderilmez
  // (kullanıcı yalnızca konuşurken iletildiğini sanıyor).
  if (settings.mode === 'vad') return !!local?.gated
  return settings.mode === 'open' || (ptt.running && ptt.open)
}

function applyGate() {
  room.vadFailed = settings.mode === 'vad' && !!local && local.gateRequested && !local.gated
  const open = gateOpen()
  room.micOpen = open
  local?.setEnabled(open)
}

let switching: Promise<void> = Promise.resolve()
/** Sırada bekleyen (henüz başlamamış) değişim; art arda istekler tek değişime iner. */
let queuedSwitch: Promise<void> | null = null

/**
 * Görüşme sırasında mikrofon ya da gürültü bastırma değişti: yeni parça kapalı açılır, tüm
 * bağlantılara takılır. Sıralı çalışır; değişim ayarları başladığı anda okuduğu için sırada
 * bekleyen bir değişim varsa yeni istek ona katılır (hızlı seçimlerde gereksiz açılış olmaz).
 */
export function switchInput(): Promise<void> {
  if (queuedSwitch) return queuedSwitch
  const run = () => {
    queuedSwitch = null
    return doSwitchInput()
  }
  queuedSwitch = switching = switching.then(run, run)
  return queuedSwitch
}

async function doSwitchInput(): Promise<void> {
  const my = gen
  if (room.phase !== 'in-room' || !local) return
  let next: MicChain | null = null
  let old: MicChain | null = null
  try {
    next = await openMic()
    if (stale(my)) return
    if (!next.live) throw new Error('Yeni mikrofon açılır açılmaz kapandı (cihaz çıkarılmış olabilir).')
    const track = next.track
    old = local
    // Önce yeni parçayı "yerel" yap: bu arada açılan yeni bağlantılar da onu alsın.
    // Eski parça hemen susturulur: takma sürerken kapı kapanırsa (bas-konuş bırakıldı, ekran
    // kilitlendi) henüz değiştirilmemiş bağlantılara eski mikrofondan ses gitmesin.
    old.setEnabled(false)
    local = next
    room.noiseActive = local.mode
    // Mod değiştiyse (seçim ya da yapay zekâ bozulup yerleşiğe düşme) diğerleri de görsün.
    broadcastState()
    next = null
    meter?.close()
    meter = null
    try {
      meter = new LevelMeter(local.stream)
    } catch (e) {
      log(`Konuşma göstergesi başlatılamadı: ${errText(e)}`, 'warn')
    }
    room.micIssue = ''
    applyGate()
    reconcileMic()
    // Her bağlantıya ayrı ayrı tak; kapanmış bir bağlantı diğerlerini bozmasın.
    // Await sırasında eklenen bağlantılar için liste değişmeyene kadar tekrarla.
    const done = new Set<Peer>()
    for (let pass = 0; pass < 3; pass++) {
      const todo = allLinks().filter((l) => !done.has(l.peer) && !l.peer.isEnded)
      if (todo.length === 0) break
      for (const l of todo) {
        done.add(l.peer)
        try {
          await l.peer.replaceTrack(track)
        } catch (e) {
          if (!l.peer.isEnded) log(`Mikrofon bir bağlantıya takılamadı: ${errText(e)}`, 'warn')
        }
      }
      if (stale(my)) return
    }
  } catch (e) {
    if (stale(my)) return
    log(`Mikrofon değiştirilemedi: ${errText(e)}`, 'error')
    room.error = errText(e)
  } finally {
    next?.close()
    if (old && old !== local) closeMic(old)
  }
}

/**
 * Yeni zincir yerel olunca: açılış sürerken değişen ayarlar uygulanır. Eşik canlı verilir; konuşma
 * modu ya da gürültü bastırma açılıştakinden farklıysa zincir yeniden kurulur (sıradaki değişime katılır).
 */
function reconcileMic() {
  if (!local) return
  local.setGate({ thresholdDb: settings.vad.thresholdDb })
  if (room.phase === 'in-room' && (local.gateRequested !== (settings.mode === 'vad') || local.wanted !== settings.noise)) void switchInput()
}

function closeMic(m: MicChain | null) {
  if (!m) return
  const sum = m.summary()
  if (sum) log(sum)
  m.close()
}

function allLinks(): Link[] {
  const out = [...links.values()]
  for (const inv of invitePeers.values()) out.push(inv.link)
  if (joinLink) out.push(joinLink)
  return out
}

// ---------- çalma ----------

function outputMuted(): boolean {
  return room.deafened || devices.outputMissing || room.outputFailed
}

function applyPlayback() {
  const m = outputMuted()
  for (const l of links.values()) l.player?.setMuted(m)
}

/** Çıkış cihazı değişti: önce sessiz, cihaz başarıyla uygulanınca ses açılır. */
export async function applyOutput(): Promise<void> {
  const players = [...links.values()].map((l) => l.player).filter((p): p is RemotePlayer => !!p)
  players.forEach((p) => p.setMuted(true))
  let ok = true
  for (const p of players) {
    try {
      await p.setSink(settings.output.id)
    } catch (e) {
      ok = false
      log(`Çıkış cihazı uygulanamadı: ${errText(e)}`, 'error')
    }
  }
  room.outputFailed = !ok
  applyPlayback()
}

async function startPlayer(l: Link, id: number, stream: MediaStream) {
  l.player?.stop()
  const pl = new RemotePlayer(stream)
  l.player = pl
  try {
    await pl.start(settings.playback, settings.output.id, member(id)?.volume ?? 1, true)
  } catch (e) {
    if (l.player !== pl) return // bu arada durduruldu (AbortError beklenir), hata değil
    room.outputFailed = true
    log(`Ses çalınamadı (${nickOf(id)}): ${errText(e)}`, 'error')
  }
  if (l.player === pl) pl.setMuted(outputMuted())
}

export function setMemberVolume(id: number, v: number): void {
  const m = member(id)
  if (m) m.volume = v
  links.get(id)?.player?.setVolume(v)
}

// ---------- bağlantı oluşturma ----------

/**
 * `ref.id` bağlantının kime ait olduğunu söyler; davet/katılma aşamasında 0'dır,
 * kimlik atanınca güncellenir. Olaylar yalnızca bağlantı hâlâ geçerliyse işlenir.
 */
function createLink(ref: { id: number }): Link {
  const l: Link = { peer: null as unknown as Peer, player: null, connected: false, channelOpen: false }
  refs.set(l, ref)
  const alive = () => (ref.id ? links.get(ref.id) === l : joinLink === l || [...invitePeers.values()].some((i) => i.link === l))
  l.peer = new Peer({
    onLog: (msg, level) => log(`[${ref.id ? nickOf(ref.id) : 'bekleyen'}] ${msg}`, level),
    onConnection: (state) => {
      if (!alive()) return
      onLinkState(ref.id, l, state)
    },
    onTrack: (stream) => {
      if (!alive()) return
      if (ref.id) void startPlayer(l, ref.id, stream)
      else l.pendingStream = stream
    },
    onChannelOpen: () => {
      if (!alive()) return
      l.channelOpen = true
      if (ref.id) screenRoom.link(ref.id, 'up')
      l.peer.send(stateMsg())
      if (l === joinLink) l.peer.send({ type: 'hello', nick: settings.nick })
    },
    onMessage: (m) => {
      if (!alive()) return
      onMessage(ref, l, m)
    },
    onEnd: (reason) => {
      if (!alive()) return
      onLinkEnd(ref.id, l, reason)
    },
  })
  return l
}

function adoptStream(l: Link, id: number) {
  if (l.pendingStream) {
    void startPlayer(l, id, l.pendingStream)
    l.pendingStream = undefined
  }
}

function onLinkState(id: number, l: Link, state: RTCPeerConnectionState) {
  const m = id ? member(id) : undefined
  if (state === 'connected') {
    l.connected = true
    clearTimeout(l.timer)
    if (id && id === room.hostId) {
      clearTimeout(hostGraceTimer)
      room.hostReconnectUntil = 0
    }
    const r = meshRetries.get(id)
    if (r) {
      clearTimeout(r.timer)
      meshRetries.delete(id)
    }
    if (m) {
      if (m.link === 'reconnecting') log(`${m.nick} ile bağlantı toparlandı`)
      m.link = 'connected'
      m.everConnected = true
    }
    scheduleLinksReport()
    if (id) screenRoom.link(id, 'up')
    return
  }
  if (id && state === 'disconnected') screenRoom.link(id, 'down')
  if (state === 'disconnected' && l.connected) {
    if (m) m.link = 'reconnecting'
    scheduleLinksReport()
    if (id && !room.isHost && id === room.hostId) {
      // Host kopukluğu: kısa toparlanma payı, sonra oda kapanır (istenen davranış).
      clearTimeout(hostGraceTimer)
      room.hostReconnectUntil = Date.now() + HOST_GRACE_MS
      hostGraceTimer = setTimeout(() => {
        if (links.get(id) === l && !l.peer.isConnected) endRoom('Oda sahibiyle bağlantı koptu; oda kapandı.', 'error')
      }, HOST_GRACE_MS)
      return
    }
    clearTimeout(l.timer)
    l.timer = setTimeout(() => {
      if (links.get(id) === l && !l.peer.isConnected) onLinkEnd(id, l, 'failed')
    }, MESH_GRACE_MS)
  }
}

/** Bir bağlantı bitti (bye, kanal kapandı ya da ICE başarısız). */
function onLinkEnd(id: number, l: Link, reason: PeerEnd) {
  // Katılma aşamasında host'a bağlantı bitti.
  if (l === joinLink) {
    endRoom(
      reason === 'bye' ? 'Oda sahibi ayrıldı.' : 'Oda sahibine bağlanılamadı. Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir; farklı bir ağ (ör. telefonun hotspot\'u) deneyin.',
      reason === 'bye' ? 'info' : 'error',
    )
    return
  }
  // Host: bekleyen davet bağlantısı bitti.
  for (const [key, inv] of invitePeers) {
    if (inv.link === l) {
      if (inv.friend) {
        log(`${inv.friend.nick} ile bağlantı kurulamadı (tek tıkla katılma)`, 'warn')
        announce(`${inv.friend.nick} ile bağlantı kurulamadı. Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir.`)
        dropFriendJoin(inv.friend.key, true)
      } else failInvite(key, 'Bağlantı kurulamadı. Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir.')
      return
    }
  }
  if (!id) return

  // Üye olmayan taraf: host gitti mi?
  if (!room.isHost && id === room.hostId) {
    endRoom(reason === 'bye' ? 'Oda sahibi ayrıldı; oda kapandı.' : 'Oda sahibiyle bağlantı koptu; oda kapandı.', reason === 'bye' ? 'info' : 'error')
    return
  }

  if (room.isHost) {
    // Host için üye bağlantısı = üyelik. Bağlantı bittiyse üye odadan çıkar.
    const nick = nickOf(id)
    removeMember(id)
    log(`${nick} ${reason === 'bye' ? 'odadan ayrıldı' : 'ile bağlantı koptu; odadan çıkarıldı'}`)
    announce(reason === 'bye' ? `${nick} odadan ayrıldı.` : `${nick} ile bağlantı koptu. Tekrar katılması için yeni bir davet gönder.`)
    notifyTone('leave')
    broadcastMembers()
    return
  }

  // Üyeler arası bağlantı. Üyeliği yalnızca host'un listesi belirler: "bye" ya da kopma
  // yalnızca bu bağlantıyı kapatır; ayrılan kişi host'un bir sonraki listesiyle silinir.
  const m = member(id)
  if (m) m.link = 'failed'
  closeLink(id)
  scheduleLinksReport()
  // Bağlantı koptuysa (ayrılma değilse) küçük kimlikli taraf sınırlı sayıda yeniden dener.
  if (reason !== 'bye') scheduleMeshRetry(id)
}

/** Üye: kopan/kurulamayan mesh bağlantısını, teklif sırası bizdeyse birkaç kez yeniden dener. */
function scheduleMeshRetry(id: number) {
  if (room.isHost || room.selfId >= id || id === room.hostId) return
  const r = meshRetries.get(id) ?? { count: 0 }
  if (r.timer || r.count >= MESH_RETRY_DELAYS_MS.length) return
  const my = gen
  r.timer = setTimeout(() => {
    r.timer = undefined
    r.count++
    if (!stale(my) && member(id) && !links.has(id)) {
      log(`${nickOf(id)} ile yeniden bağlanılıyor (deneme ${r.count + 1})`)
      void startMeshOffer(id)
    }
  }, MESH_RETRY_DELAYS_MS[r.count])
  meshRetries.set(id, r)
}

function closeLink(id: number) {
  const l = links.get(id)
  if (!l) return
  clearTimeout(l.timer)
  l.player?.stop()
  l.player = null
  links.delete(id)
  l.peer.close()
  screenRoom.link(id, 'gone')
}

function removeMember(id: number) {
  closeLink(id)
  setReports(id, null)
  const r = meshRetries.get(id)
  if (r) clearTimeout(r.timer)
  meshRetries.delete(id)
  const i = room.members.findIndex((m) => m.id === id)
  if (i >= 0) room.members.splice(i, 1)
  // Devir bekleniyorken aday giderse beklemeyi hemen bitir.
  if (transferWait?.id === id) transferWait.resolve(false)
  scheduleLinksReport()
}

function addMember(info: MemberInfo): Member {
  const existing = member(info.id)
  if (existing) {
    existing.nick = info.nick
    return existing
  }
  const m: Member = {
    id: info.id,
    nick: info.nick,
    link: 'connecting',
    everConnected: false,
    rttMs: null,
    lossPct: null,
    path: '',
    speaking: false,
    muted: false,
    deafened: false,
    noise: null,
    screen: 0,
    volume: 1,
  }
  room.members.push(m)
  return room.members[room.members.length - 1]
}

// ---------- mesaj işleme (yetki burada) ----------

const isScreen = (m: ControlMessage): m is ScreenMessage => m.type.startsWith('screen')

function onMessage(ref: { id: number }, l: Link, m: ControlMessage) {
  const from = ref.id

  // Her bağlantıdan kabul edilenler.
  if (m.type === 'state') {
    const mem = from ? member(from) : undefined
    if (mem) {
      mem.muted = m.muted
      mem.deafened = m.deafened
      mem.noise = m.noise ?? null
      mem.screen = m.screen ?? 0
    }
    return
  }

  // Katılan: host'tan karşılama.
  if (l === joinLink) {
    if (m.type === 'welcome') onWelcome(l, m)
    else if (m.type === 'room-closed') endRoom('Oda dolu ya da kapandı.', 'info')
    return // karşılamadan önce başka hiçbir şey kabul edilmez
  }

  // Host: bekleyen davet bağlantısından ilk mesaj.
  if (!from) {
    if (room.isHost && m.type === 'hello') admitInvite(l, m.nick)
    return
  }

  // Ekran paylaşımı: yetkiyi kendi oturumu denetler; burada yalnızca güncel üye aranır.
  if (isScreen(m)) {
    if (member(from)) screenRoom.message(from, m)
    return
  }

  if (room.isHost) {
    // Listeden çıkarılmış (ör. çıkarılmayı bekleyen) bağlantılardan hiçbir şey kabul edilmez.
    if (!member(from)) return
    switch (m.type) {
      case 'signal':
        return relaySignal(from, m)
      case 'links':
        setReports(from, new Set(m.ok.filter((x) => x !== from && member(x))))
        // Cevap olarak güncel listeyi gönder: host değişiminden hemen sonra listeyi
        // kaçırmış bir üye böylece toparlanır.
        l.peer.send({ type: 'members', host: room.selfId, epoch: room.epoch, members: memberInfos() })
        return
      case 'host-accept':
        if (transferWait && transferWait.id === from && transferWait.epoch === m.epoch) transferWait.resolve(true)
        return
      default:
        return // diğer mesajlar host'a yalnızca üyelerden gelemez
    }
  }

  // Üye: host'tan gelenler.
  if (from === room.hostId) {
    switch (m.type) {
      case 'members':
        // Host değişikliği yalnızca iki aşamalı devirle olur; liste host'u değiştiremez.
        if (m.epoch >= room.epoch && m.host === from) applyMembers(m.members, m.host, m.epoch)
        return
      case 'signal':
        return void onSignal(m)
      case 'kick':
        if (m.epoch < room.epoch) return
        if (m.id === room.selfId) endRoom('Oda sahibi seni odadan çıkardı.', 'info')
        else if (member(m.id)) {
          announce(`${nickOf(m.id)} odadan çıkarıldı.`)
          notifyTone('leave')
          removeMember(m.id)
        }
        return
      case 'room-closed':
        if (m.epoch >= room.epoch) endRoom('Oda sahibi odayı kapattı.', 'info')
        return
      case 'host-transfer':
        if (m.epoch === room.epoch) {
          acceptedTransferEpoch = m.epoch
          l.peer.send({ type: 'host-accept', epoch: m.epoch })
        }
        return
      case 'host-changed':
        if (m.epoch === room.epoch + 1 && (m.host === room.selfId || member(m.host) !== undefined)) onHostChanged(m.host, m.epoch, m.next)
        return
      default:
        return
    }
  }
  // Üyeler arası bağlantıdan yalnızca state/bye gelir (bye Peer'de işlenir).
}

// ---------- oda kurma (host) ----------

/** Odayı kurar ve ilk daveti hazırlar. */
export async function createRoom(): Promise<void> {
  teardown()
  clearMessages()
  const my = gen
  try {
    const mic = await openMic() // teklif öncesi: izin yokken yerel adresler mDNS ile gizlenir
    if (stale(my, mic)) return
    local = mic
    room.noiseActive = mic.mode
    meter = new LevelMeter(mic.stream)
    room.selfId = 1
    room.hostId = 1
    room.epoch = 1
    hostInstance++
    room.isHost = true
    nextId = 2
    enterRoom()
    log('Oda kuruldu')
    await createInvite()
  } catch (e) {
    if (!stale(my)) fail(e)
  }
}

/** Host: yeni bir davet kodu hazırlar (her kişi için ayrı, tek kullanımlık). */
export async function createInvite(): Promise<void> {
  if (!canInvite() || !local) return
  const my = gen
  const key = newInviteId()
  const view: InviteView = { key, step: 'preparing', code: '', nat: null, gatherComplete: true, expiresAt: 0, error: '' }
  room.invites.push(view)
  const ref = { id: 0 }
  const link = createLink(ref)
  const exp = Date.now() + INVITE_TTL_MS
  invitePeers.set(key, { id: key, exp, link })
  try {
    link.peer.attach(local.stream)
    const d = await link.peer.makeOffer()
    if (stale(my) || !invitePeers.has(key)) return
    const { code, nat } = await describe(link.peer, 'offer', d, key, exp)
    if (stale(my) || !invitePeers.has(key)) return
    const v = invite(key)
    if (!v) return
    Object.assign(v, { step: 'ready', code, nat: nat.verdict, gatherComplete: d.gather.complete, expiresAt: exp })
    const inv = invitePeers.get(key)!
    inv.timer = setTimeout(() => {
      if (invite(key)?.step === 'ready') removeInvite(key)
    }, exp - Date.now())
  } catch (e) {
    if (!stale(my)) failInvite(key, errText(e))
  }
}

const invite = (key: string) => room.invites.find((i) => i.key === key)

export function removeInvite(key: string): void {
  const inv = invitePeers.get(key)
  if (inv) {
    clearTimeout(inv.timer)
    inv.link.player?.stop()
    inv.link.peer.close()
    invitePeers.delete(key)
  }
  const i = room.invites.findIndex((v) => v.key === key)
  if (i >= 0) room.invites.splice(i, 1)
  room.pendingJoins = friendJoinCount()
}

function failInvite(key: string, msg: string) {
  const inv = invitePeers.get(key)
  if (inv) {
    clearTimeout(inv.timer)
    inv.link.peer.close()
    invitePeers.delete(key)
    room.pendingJoins = friendJoinCount()
  }
  const v = invite(key)
  if (v) {
    v.step = 'failed'
    v.error = msg
  }
}

/** Host: bir davete gelen cevap kodunu uygular. */
export async function submitInviteAnswer(key: string, text: string): Promise<boolean> {
  const my = gen
  const v = invite(key)
  if (v) v.error = ''
  let a: InvitePayload
  try {
    a = await decodeInvite(text)
  } catch (e) {
    if (!stale(my) && invite(key)) invite(key)!.error = errText(e)
    log(`Cevap kodu okunamadı: ${errText(e)}${e instanceof InviteError && e.detail ? ` (${e.detail})` : ''}`, 'warn')
    return false
  }
  if (stale(my)) return false
  const inv = invitePeers.get(key)
  const view = invite(key)
  if (!inv || !view || view.step !== 'ready') return false
  const err = (msg: string) => {
    view.error = msg
    return false
  }
  if (a.t !== 'answer') return err('Bu bir davet kodu. Karşı tarafın sana gönderdiği CEVAP kodunu yapıştır.')
  if (a.id !== inv.id) return err('Bu cevap kodu bu davete ait değil.')
  if (Date.now() >= inv.exp) return err('Davetin süresi doldu.')
  if (1 + room.members.length >= MAX_ROOM_SIZE) return err(`Oda dolu (en fazla ${MAX_ROOM_SIZE} kişi).`)
  try {
    checkRemoteSdp(a.sdp)
  } catch (e) {
    return err(errText(e))
  }
  // Tek kullanım: bu noktadan sonra davet tüketildi.
  clearTimeout(inv.timer)
  view.step = 'connecting'
  inv.timer = setTimeout(() => {
    if (invite(key)?.step === 'connecting') failInvite(key, 'Bağlantı kurulamadı (zaman aşımı). Farklı bir ağ deneyin.')
  }, CONNECT_TIMEOUT_MS)
  try {
    await inv.link.peer.applyAnswer(a.sdp)
    log(`Davet cevabı kabul edildi (${a.nick}); bağlanılıyor`)
    return true
  } catch (e) {
    if (!stale(my)) failInvite(key, errText(e))
    return false
  }
}

/** Host: davet bağlantısından "hello" geldi → kimlik ata, odaya al. Arkadaş listesinden gelen
 *  kişi önce Rust'ın kabulünü bekler (deneme hâlâ geçerli mi); kabul gelmeden üye sayılmaz,
 *  karşılanmaz, sesi aktarılmaz. */
function admitInvite(l: Link, nickRaw: string) {
  let key = ''
  for (const [k, inv] of invitePeers) if (inv.link === l) key = k
  if (!key) return
  const inv = invitePeers.get(key)!
  const fj = inv.friend
  if (inv.admitting) return
  if (1 + room.members.length + admissions.count >= MAX_ROOM_SIZE || room.leaving) {
    l.peer.send({ type: 'room-closed', epoch: room.epoch })
    if (fj) dropFriendJoin(fj.key, true)
    else failInvite(key, room.leaving ? 'Oda kapanıyor.' : 'Oda dolu.')
    return
  }
  if (fj) {
    inv.admitting = true
    const adm = admissions.start(fj.key)
    inv.adm = adm
    const my = gen
    const snap = snapshot() // kişi bekleyen kabul olarak sayılır
    const valid = () => !stale(my) && admissions.live(adm) && invitePeers.get(key) === inv && hostingOpen()
    enqueueReport(async () => {
      // Sırası gelene kadar geçersizleştiyse (oda bitti, deneme bitti) olumlu kabul gönderilmez.
      const r = valid() ? await joinFinish(fj.key, true, admissions.resolve(snap)).catch(() => null) : null
      const still = valid()
      const ok = !!r?.ok && still
      admissions.finish(adm, ok)
      if (ok) {
        resendAfterFailure = true
        completeAdmit(l, key, nickRaw)
        return
      }
      if (still) {
        log(`${fj.nick} odaya alınamadı: ${r && !r.ok ? r.text : 'deneme bitti'}`, 'warn')
        l.peer.send({ type: 'room-closed', epoch: room.epoch })
      }
      // Sonuç belirsiz olabilir (IPC hatası): deneme Rust'ta da bitirilir (bitmişse etkisizdir).
      // İptal aynı sıra adımında beklenir: sonraki görüntüler ve kabuller ondan sonra gider. İptal
      // de ulaşmazsa son temizlik Rust'taki deneme zaman aşımıdır.
      if (invitePeers.get(key) === inv) dropFriendJoin(fj.key, false)
      await joinFinish(fj.key, false, null).catch(() => null)
      // Rust'taki sayılar bu kişiyi içerebilir: güncel görüntü gider.
      lastQueued = ''
      sendReport(true)
    })
    return
  }
  completeAdmit(l, key, nickRaw)
}

function completeAdmit(l: Link, key: string, nickRaw: string) {
  const inv = invitePeers.get(key)!
  const fj = inv.friend
  clearTimeout(inv.timer)
  invitePeers.delete(key)
  room.pendingJoins = friendJoinCount()
  const i = room.invites.findIndex((v) => v.key === key)
  if (i >= 0) room.invites.splice(i, 1)

  const id = nextId++
  // Arkadaş listesinden gelen: ad, kişinin kendi bildirdiği değil listedeki imzalı addır.
  const nick = fj ? fj.nick : nickRaw || `Üye ${id}`
  // ref'i bu bağlantı için güncelle: Peer olayları artık bu kimliğe yönlenir.
  setLinkId(l, id)
  links.set(id, l)
  // Arkadaş bağlantısında ses kabule kadar tutulmuştu (`attachHeld`): şimdi gönderilir. Olmazsa
  // söylenir (kişi odada görünür ama seni duymaz; yeniden katılması düzeltir).
  if (fj) {
    markEnded(fj.key) // deneme tamamlandı: aynı numaralı geç olaylar yeni bir şey başlatmaz
    const my = gen
    void l.peer.releaseSend().catch((e) => {
      if (stale(my) || links.get(id) !== l) return
      log(`Ses ${nick} bağlantısına verilemedi: ${redactConn(errText(e))}`, 'error')
      announce(`${nick} seni duyamıyor olabilir (ses bağlantıya verilemedi). Odadan çıkıp yeniden katılması düzeltir.`)
    })
  }
  const m = addMember({ id, nick })
  m.link = l.peer.isConnected ? 'connected' : 'connecting'
  m.everConnected = l.peer.isConnected
  adoptStream(l, id)
  l.peer.send({ type: 'welcome', you: id, host: room.selfId, epoch: room.epoch, members: memberInfos() })
  // Kanal açıldığında gönderilen durum, kimlik atanmadan geldiği için yok sayılmıştı: yeniden gönder.
  l.peer.send(stateMsg())
  log(`${nick} odaya katıldı${fj ? ' (arkadaş listesinden)' : ''}`)
  announce(`${nick} odaya katıldı.`)
  notifyTone('join')
  broadcastMembers()
}

/** Bağlantının ref nesnesini (createLink kapanışı) güncellemek için. */
const refs = new WeakMap<Link, { id: number }>()
function setLinkId(l: Link, id: number) {
  const r = refs.get(l)
  if (r) r.id = id
}

function memberInfos(): MemberInfo[] {
  return [{ id: room.selfId, nick: settings.nick }, ...room.members.map((m) => ({ id: m.id, nick: m.nick }))]
}

function broadcastMembers() {
  if (!room.isHost) return
  const msg: ControlMessage = { type: 'members', host: room.selfId, epoch: room.epoch, members: memberInfos() }
  for (const l of links.values()) l.peer.send(msg)
}

/** Host: üyeler arası eşleştirme mesajını hedefe iletir; göndereni bağlantıdan damgalar. */
function relaySignal(from: number, m: Extract<ControlMessage, { type: 'signal' }>) {
  if (m.to === from || m.to === room.selfId) return
  const target = links.get(m.to)
  if (!target || !member(m.to) || !member(from)) return
  // İş yükü bütçesi: bir çift arasında kısa sürede çok fazla eşleştirme iletilmez.
  const pair = `${from}>${m.to}`
  const now = Date.now()
  const recent = (relayLog.get(pair) ?? []).filter((t) => now - t < RELAY_WINDOW_MS)
  if (recent.length >= RELAY_MAX_PER_WINDOW) {
    log(`Eşleştirme iletimi sınırlandı (${nickOf(from)} → ${nickOf(m.to)})`, 'warn')
    return
  }
  recent.push(now)
  relayLog.set(pair, recent)
  target.peer.send({ type: 'signal', to: m.to, from, kind: m.kind, sdp: m.sdp, att: m.att })
}

/** Host: bir üyeyi odadan çıkarır. Mesaj herkese gider; herkes o kişiyle bağlantısını keser. */
export function kick(id: number): void {
  if (!room.isHost || !member(id)) return
  const nick = nickOf(id)
  const msg: ControlMessage = { type: 'kick', id, epoch: room.epoch }
  for (const l of links.values()) l.peer.send(msg)
  // Çıkarılan kişiye mesajın ulaşması için kısa bir süre tanı, sonra bağlantıyı kapat.
  // Bu arada o bağlantıdan gelen hiçbir şey işlenmez (yetki hemen kalkar).
  const l = links.get(id)
  if (l) setLinkId(l, 0)
  const i = room.members.findIndex((x) => x.id === id)
  if (i >= 0) room.members.splice(i, 1)
  setReports(id, null)
  screenRoom.link(id, 'gone') // görüntüsü bağlantının kapanmasını beklemeden kesilir
  setTimeout(() => {
    if (l && links.get(id) === l) closeLink(id)
  }, 400)
  log(`${nick} odadan çıkarıldı`)
  broadcastMembers()
}

// ---------- katılma (üye) ----------

/** Katılan: davet kodu → mikrofon → cevap kodu. */
export async function joinWithCode(text: string): Promise<boolean> {
  const my0 = gen
  clearMessages()
  let offer: InvitePayload
  try {
    offer = await decodeInvite(text)
    if (offer.t !== 'offer') throw new Error('Bu bir cevap kodu. Katılmak için karşı tarafın DAVET kodunu yapıştır.')
    if (Date.now() > offer.exp + CLOCK_SKEW_MS) throw new Error('Bu davetin süresi dolmuş. Karşı taraftan yeni davet iste.')
    checkRemoteSdp(offer.sdp) // mikrofon izni istenmeden önce
  } catch (e) {
    if (!stale(my0)) room.error = errText(e)
    return false
  }
  if (stale(my0)) return false

  teardown()
  room.phase = 'joining'
  room.joinStep = 'preparing'
  room.join.hostNick = offer.nick
  const my = gen
  try {
    const mic = await openMic()
    if (stale(my, mic)) return false
    local = mic
    room.noiseActive = mic.mode
    meter = new LevelMeter(mic.stream)
    const ref = { id: 0 }
    const l = createLink(ref)
    joinLink = l
    const d = await l.peer.makeAnswer(offer.sdp, mic.stream)
    if (stale(my)) return false
    const { code, nat } = await describe(l.peer, 'answer', d, offer.id, offer.exp)
    if (stale(my)) return false
    Object.assign(room.join, { code, nat: nat.verdict, gatherComplete: d.gather.complete, expiresAt: offer.exp })
    room.joinStep = 'answer-ready'
    clearTimeout(joinTimer)
    joinTimer = setTimeout(() => {
      if (!stale(my) && room.phase === 'joining') endRoom(
          "Davetin süresi doldu ve bağlantı kurulmadı. Oda sahibi cevap kodunu yapıştırdıysa ağlarınız arasında doğrudan bağlantı kurulamıyor olabilir; farklı bir ağ (ör. telefonun hotspot'u) deneyin. Yeniden denemek için oda sahibinden yeni bir davet iste.",
          'info',
        )
    }, Math.max(0, offer.exp + CLOCK_SKEW_MS - Date.now()))
    return true
  } catch (e) {
    if (!stale(my)) fail(e)
    return false
  }
}

function onWelcome(l: Link, m: Extract<ControlMessage, { type: 'welcome' }>) {
  if (room.phase !== 'joining') return
  if (guestKey !== null) {
    // Başarılı odayı bozmaz; Rust'ta kalırsa deneme kendi süresiyle biter.
    const k = guestKey
    guestKey = null
    void joinFinish(k, true, null).then((r) => {
      if (!r.ok) log(`Katılma Rust'a bildirilemedi: ${r.text}`, 'warn')
    })
    // Kendi sesim karşılamaya kadar tutulmuştu (`makeAnswer(..., hold)`): şimdi gönderilir.
    const my = gen
    const hostId = m.host
    void l.peer.releaseSend().catch((e) => {
      if (stale(my) || links.get(hostId) !== l) return
      log(`Ses bağlantıya verilemedi: ${redactConn(errText(e))}`, 'error')
      room.error = 'Sesin oda sahibine gönderilemiyor. Odadan çıkıp yeniden katılmayı dene.'
    })
  }
  clearTimeout(joinTimer)
  joinLink = null
  room.selfId = m.you
  room.hostId = m.host
  room.epoch = m.epoch
  room.isHost = false
  clearTimeout(hostGraceTimer)
  room.hostReconnectUntil = 0
  setLinkId(l, m.host)
  links.set(m.host, l)
  enterRoom()
  applyMembers(m.members, m.host, m.epoch, false)
  const h = member(m.host)
  if (h) {
    h.link = l.peer.isConnected ? 'connected' : 'connecting'
    h.everConnected = l.peer.isConnected
  }
  adoptStream(l, m.host)
  // Kanal açılırken gönderilen durum host'ta henüz kimliksizdi; yeniden gönder.
  l.peer.send(stateMsg())
  scheduleLinksReport()
  log(`Odaya katıldın (kimlik ${m.you}, ${m.members.length} kişi)`)
}

/** Üye: host'un üye listesini uygular; yeni üyelerle bağlantı başlatır, gidenleri kapatır. */
function applyMembers(list: MemberInfo[], host: number, epoch: number, notify = true) {
  room.hostId = host
  room.epoch = epoch
  const ids = new Set(list.map((x) => x.id))
  if (!ids.has(room.selfId)) {
    endRoom('Artık odada değilsin.', 'info')
    return
  }
  for (const m of [...room.members]) {
    if (ids.has(m.id)) continue
    // Nedeni (ayrılma ya da kopma) yalnızca host bilir; liste taşımaz.
    if (notify) {
      announce(`${m.nick} odadan ayrıldı.`)
      notifyTone('leave')
    }
    removeMember(m.id)
  }
  for (const info of list) {
    if (info.id === room.selfId) continue
    if (notify && !member(info.id)) {
      announce(`${info.nick} odaya katıldı.`)
      notifyTone('join')
    }
    addMember(info)
    // Mesh: kimliği küçük olan teklif gönderir. Host ile bağlantı zaten var.
    if (info.id !== host && room.selfId < info.id && !links.has(info.id)) void startMeshOffer(info.id)
  }
}

function hostLink(): Link | undefined {
  return links.get(room.hostId)
}

/** Üye: başka bir üyeye host üzerinden teklif gönderir. */
async function startMeshOffer(id: number) {
  if (!local || links.has(id)) return
  const my = gen
  const ref = { id }
  const l = createLink(ref)
  l.att = newAttemptId()
  links.set(id, l)
  const m = member(id)
  if (m) m.link = 'connecting'
  try {
    l.peer.attach(local.stream)
    const d = await l.peer.makeOffer()
    if (stale(my) || links.get(id) !== l) return
    hostLink()?.peer.send({ type: 'signal', to: id, from: 0, kind: 'offer', sdp: d.sdp, att: l.att })
    l.timer = setTimeout(() => {
      if (links.get(id) === l && !l.connected) onLinkEnd(id, l, 'failed')
    }, CONNECT_TIMEOUT_MS)
  } catch (e) {
    log(`${nickOf(id)} ile bağlantı başlatılamadı: ${errText(e)}`, 'error')
    if (links.get(id) === l) onLinkEnd(id, l, 'failed')
  }
}

/** Üye: host'tan iletilen eşleştirme mesajı. */
async function onSignal(m: Extract<ControlMessage, { type: 'signal' }>) {
  const from = m.from
  if (m.to !== room.selfId || !member(from) || from === room.hostId) return
  const my = gen
  if (m.kind === 'offer') {
    // Yalnızca kimliği küçük olan teklif gönderebilir.
    if (from >= room.selfId || !local) return
    const old = links.get(from)
    if (old?.peer.isConnected) return // gerçekten bağlıysak yeni teklif gereksiz
    if (old) closeLink(from)
    const ref = { id: from }
    const l = createLink(ref)
    l.att = m.att
    links.set(from, l)
    const mem = member(from)
    if (mem) mem.link = 'connecting'
    try {
      const d: LocalDescription = await l.peer.makeAnswer(m.sdp, local.stream)
      if (stale(my) || links.get(from) !== l) return
      hostLink()?.peer.send({ type: 'signal', to: from, from: 0, kind: 'answer', sdp: d.sdp, att: m.att })
      l.timer = setTimeout(() => {
        if (links.get(from) === l && !l.connected) onLinkEnd(from, l, 'failed')
      }, CONNECT_TIMEOUT_MS)
    } catch (e) {
      log(`${nickOf(from)} teklifi uygulanamadı: ${errText(e)}`, 'error')
      if (links.get(from) === l) onLinkEnd(from, l, 'failed')
    }
  } else {
    const l = links.get(from)
    // Cevap yalnızca aynı denemenin (att) bekleyen teklifine uygulanır.
    if (!l || !l.peer.awaitingAnswer || from < room.selfId || l.att !== m.att) return
    try {
      await l.peer.applyAnswer(m.sdp)
    } catch (e) {
      log(`${nickOf(from)} cevabı uygulanamadı: ${errText(e)}`, 'error')
      if (links.get(from) === l) onLinkEnd(from, l, 'failed')
    }
  }
}

/** Üye: doğrudan bağlı olduğu üyeleri host'a bildirir (host devri adaylığı için). */
function scheduleLinksReport() {
  if (room.isHost || room.phase !== 'in-room') return
  clearTimeout(linksReportTimer)
  linksReportTimer = setTimeout(() => {
    const ok = [...links.entries()].filter(([id, l]) => id !== room.hostId && l.connected && l.peer.isConnected).map(([id]) => id)
    hostLink()?.peer.send({ type: 'links', ok })
  }, 300)
}

// ---------- host devri ----------

/**
 * Host: kimler devralabilir — host bağlantısı sağlam ve diğer herkesle KARŞILIKLI doğrudan
 * bağlı üyeler (hem adayın hem diğer üyenin raporu birbirini içermeli).
 * `room.reportsRev` okunur ki rapor geldikçe arayüzdeki aday listesi güncellensin.
 */
export function transferCandidates(): Member[] {
  void room.reportsRev
  if (!room.isHost) return []
  return room.members.filter((m) => {
    if (m.link !== 'connected') return false
    const rep = linkReports.get(m.id)
    return room.members.every((o) => o.id === m.id || (rep?.has(o.id) && linkReports.get(o.id)?.has(m.id)))
  })
}

function cancelAllInvites() {
  for (const key of [...invitePeers.keys()]) removeInvite(key)
  room.invites.splice(0)
}

/**
 * Host: odayı `id`'ye devredip ayrılır. Seçilen kişi artık uygun değilse hiçbir şey
 * yapmadan `false` döner (arayüz yeniden seçtirir). Aday onaylamazsa oda kapanır.
 */
export async function transferAndLeave(id: number): Promise<boolean> {
  if (!room.isHost || !transferCandidates().some((m) => m.id === id)) return false
  const my = gen
  room.leaving = true
  applyGate()
  cancelAllInvites() // devir sırasında kimse eski host'a katılmasın
  const epoch = room.epoch
  const ok = await new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(false), TRANSFER_TIMEOUT_MS)
    transferWait = {
      id,
      epoch,
      resolve: (v) => {
        clearTimeout(t)
        resolve(v)
      },
    }
    links.get(id)?.peer.send({ type: 'host-transfer', epoch })
  })
  transferWait = null
  if (stale(my)) return true
  if (!ok) {
    log('Devir onaylanmadı; oda kapatılıyor', 'warn')
    await closeRoom()
    return true
  }
  const nick = nickOf(id)
  screenRoom.end()
  const msg: ControlMessage = { type: 'host-changed', host: id, epoch: epoch + 1, next: nextId }
  for (const l of links.values()) l.peer.send(msg)
  await sayByeAll()
  if (stale(my)) return true
  teardown()
  room.phase = 'idle'
  room.notice = `Oda ${nick} kişisine devredildi.`
  log(`Oda ${nick} kişisine devredildi`)
  return true
}

/** Üye: host değişti. */
function onHostChanged(newHost: number, epoch: number, next: number) {
  const old = room.hostId
  room.hostId = newHost
  room.epoch = epoch
  clearTimeout(hostGraceTimer)
  room.hostReconnectUntil = 0
  log(`Yeni oda sahibi: ${newHost === room.selfId ? 'sen' : nickOf(newHost)}`)
  announce(newHost === room.selfId ? 'Oda sahipliği sana geçti.' : `Yeni oda sahibi: ${nickOf(newHost)}.`)
  screenRoom.hostChanged()

  if (newHost !== room.selfId) {
    // Yeni host'a doğrudan bağlı değilsek odada kalamayız (eşleştirme ve liste ondan gelir).
    if (!links.get(newHost)?.peer.isConnected) {
      endRoom('Oda sahipliği, doğrudan bağlı olmadığın birine geçti; oda senin için kapandı.', 'info')
      return
    }
    // Bağlantılarımızı yeni host'a bildir; o da cevaben güncel listeyi gönderir.
    scheduleLinksReport()
    return
  }

  if (acceptedTransferEpoch !== epoch - 1) log('Devir beklenmedikti ama kabul edildi', 'warn')
  hostInstance++
  room.isHost = true
  // Eski host'un gerçek sayacı: ayrılmış en büyük kimlik yeniden kullanılmasın.
  nextId = Math.max(next, room.selfId + 1, ...room.members.map((m) => m.id + 1))
  linkReports.clear()
  room.reportsRev++
  meshRetries.forEach((r) => clearTimeout(r.timer))
  meshRetries.clear()
  // Bana doğrudan bağlı olmayan üyeler odada kalamaz (onlar da kendi tarafında çıkar).
  for (const m of [...room.members]) {
    if (m.id !== old && !links.get(m.id)?.peer.isConnected) removeMember(m.id)
  }
  // Eski host'un ayrılması (bye) üye listesinden çıkarılmasıyla sonuçlanır; liste o zaman da yayınlanır.
  const oldLink = links.get(old)
  if (member(old) && !oldLink?.peer.isConnected) {
    announce(`${nickOf(old)} odadan ayrıldı.`)
    notifyTone('leave')
    removeMember(old)
  }
  broadcastMembers()
}

/** Host: odayı kapatır, herkese bildirir. */
export async function closeRoom(): Promise<void> {
  if (room.phase !== 'in-room') return
  const my = gen
  room.leaving = true
  applyGate()
  cancelAllInvites()
  screenRoom.end()
  const msg: ControlMessage = { type: 'room-closed', epoch: room.epoch }
  for (const l of links.values()) l.peer.send(msg)
  await new Promise((r) => setTimeout(r, 200))
  if (stale(my)) return
  teardown()
  room.phase = 'idle'
  log('Oda kapatıldı')
}

async function sayByeAll() {
  await Promise.all([...links.values()].map((l) => l.peer.bye().catch(() => undefined)))
}

// ---------- ayrılma ----------

/**
 * İsteyerek ayrılma. Host ve odada başkaları varsa önce devir penceresi açılır (true döner);
 * çağıran pencereyi kapatacaksa `closeAfter` verir.
 */
export async function leave(closeAfter = false): Promise<boolean> {
  if (room.phase === 'in-room' && room.isHost && room.members.length > 0) {
    room.leaveDialog = true
    room.closeAfterLeave = room.closeAfterLeave || closeAfter
    return true
  }
  room.leaving = true
  applyGate()
  const peers = detachAll()
  teardown()
  room.phase = 'idle'
  log('Odadan ayrıldın')
  await Promise.all(peers.map((p) => (p.isEnded ? undefined : p.bye().catch(() => undefined))))
  peers.forEach((p) => p.close())
  return false
}

/** Bağlantıları oturumdan ayırır: teardown onları kapatmaz, bye/room-closed gidebilir. Ses hemen kesilir. */
function detachAll(): Peer[] {
  screenRoom.end()
  const all = [...links.values(), ...(joinLink ? [joinLink] : [])]
  for (const l of all) {
    clearTimeout(l.timer)
    l.player?.stop()
    l.player = null
  }
  links.clear()
  joinLink = null
  return all.map((l) => l.peer)
}

export function cancelJoin(): void {
  teardown()
  clearMessages()
  room.phase = 'idle'
}

export function dismissEnded(): void {
  clearMessages()
  room.phase = 'idle'
}

/** Bilgisayar uykuya geçiyor: görüşmeden hemen çık (diğerleri bağlantının kopmasını beklemesin). */
export function suspendRoom(): Promise<void> {
  return endForSleep('Bilgisayar uyku moduna geçtiği için odadan çıkıldı.')
}

/** Uykudan uyanıldı ama hâlâ görüşmedeyiz (uyku olayı işlenemedi): bağlantılar geçersiz, sonlandır. */
export function resumeRoom(): Promise<void> {
  return endForSleep('Bilgisayar uykudan uyandı; bağlantılar koptuğu için odadan çıkıldı.')
}

/**
 * Uyku/uyanma: yerel durum HEMEN (ilk await'ten önce) kapanır, ağ bildirimi arkada gider.
 * Host ise herkese `room-closed` (devir için zaman yok), üye ise `bye` gönderilir.
 * Odada değilken de süren akışlar (mikrofon açılırken oda kurma, kod çözme) iptal edilir.
 */
async function endForSleep(msg: string): Promise<void> {
  if (room.phase !== 'in-room' && room.phase !== 'joining') {
    if (room.phase === 'idle') teardown() // gen++: bekleyen createRoom/joinWithCode bayatlar
    return
  }
  const closing = room.phase === 'in-room' && room.isHost
  if (closing) {
    const m: ControlMessage = { type: 'room-closed', epoch: room.epoch }
    for (const l of links.values()) l.peer.send(m)
  }
  room.leaving = true
  applyGate()
  const peers = detachAll()
  teardown()
  room.closeAfterLeave = false
  clearMessages()
  room.notice = msg
  room.phase = 'ended'
  log(`Oda bitti: ${msg}`)
  await Promise.all(peers.map((p) => (p.isEnded ? undefined : closing ? new Promise((r) => setTimeout(r, 200)) : p.bye().catch(() => undefined))))
  peers.forEach((p) => p.close())
}

/** Aynı türden art arda gelen bildirimler bu sürede tek ses olur. */
const TONE_GAP_MS = { viewer: 2_000, join: 500, leave: 500 }
type Tone = keyof typeof TONE_GAP_MS
const toneAt = new Map<Tone, number>()
/** Sağırlaştırılmışken ve çıkış aygıtı sorunluyken hiçbir ses çalınmaz. */
function notifyTone(kind: Tone) {
  const t = performance.now()
  const sink = settings.output.id
  const ok = () => !room.deafened && !room.outputFailed && !devices.outputMissing && settings.output.id === sink
  if (!ok() || t - (toneAt.get(kind) ?? -Infinity) < TONE_GAP_MS[kind]) return
  toneAt.set(kind, t)
  ;(kind === 'viewer' ? playViewerTone(sink, ok) : playRoomTone(sink, kind, ok)).catch((e) => log(`Bildirim sesi çalınamadı: ${errText(e)}`, 'warn'))
}

const infoTimers = new Map<number, ReturnType<typeof setTimeout>>()
let infoSeq = 0
const INFO_MS = 8_000

/** Oda içinde kısa bir bildirim gösterir (en fazla 3 tane, birkaç saniye sonra kaybolur). */
function announce(text: string) {
  const id = ++infoSeq
  room.infos.push({ id, text })
  while (room.infos.length > 3) {
    const old = room.infos.shift()
    if (old) {
      clearTimeout(infoTimers.get(old.id))
      infoTimers.delete(old.id)
    }
  }
  infoTimers.set(
    id,
    setTimeout(() => {
      infoTimers.delete(id)
      const i = room.infos.findIndex((x) => x.id === id)
      if (i >= 0) room.infos.splice(i, 1)
    }, INFO_MS),
  )
}

export function dismissInfo(id: number): void {
  clearTimeout(infoTimers.get(id))
  infoTimers.delete(id)
  const i = room.infos.findIndex((x) => x.id === id)
  if (i >= 0) room.infos.splice(i, 1)
}

function endRoom(message: string, kind: 'info' | 'error') {
  if (room.phase === 'in-room') notifyTone('leave') // oda ben istemeden kapandı
  teardown()
  room.phase = 'ended'
  if (kind === 'info') room.notice = message
  else room.error = message
  log(`Oda bitti: ${message}`, kind === 'info' ? 'info' : 'warn')
}

function fail(e: unknown) {
  const known = e instanceof InviteError || e instanceof SdpError || e instanceof MicError
  const msg = known ? errText(e) : `Beklenmeyen hata: ${errText(e)}`
  log(`Hata: ${errText(e)}${e instanceof InviteError && e.detail ? ` (${e.detail})` : ''}`, 'error')
  teardown()
  room.phase = 'idle'
  room.error = msg
}

function clearMessages() {
  room.error = ''
  room.notice = ''
}

// ---------- ortak ----------

async function describe(p: Peer, kind: 'offer' | 'answer', d: LocalDescription, id: string, exp: number) {
  const nat = summarizeCandidates(p.candidates, p.stunErrors)
  const code = await encodeInvite({ v: 1, t: kind, id, exp, nick: settings.nick, sdp: d.sdp })
  log(
    `${kind === 'offer' ? 'Davet' : 'Cevap'} kodu: ${code.length} karakter, toplama ${d.gather.ms} ms${d.gather.complete ? '' : ' (süre doldu)'} · adaylar ${JSON.stringify(nat.counts)} · dış adres ${nat.families}${nat.stunErrors ? ` · STUN hatası ${nat.stunErrors}` : ''} · NAT ${nat.verdict} (${nat.detail})`,
    nat.verdict === 'ok' ? 'info' : 'warn',
  )
  return { code, nat }
}

function enterRoom() {
  room.phase = 'in-room'
  room.startedAt = Date.now()
  applyGate()
  // Katılırken (cevap kodu beklenirken) ayar değişmiş olabilir.
  reconcileMic()
  screenRoom.start()

  clearInterval(statsTimer)
  statsTimer = setInterval(() => {
    for (const [id, l] of links) {
      if (!l.connected) continue
      const p = l.peer
      p.stats()
        .then((s) => {
          const m = member(id)
          if (!m || links.get(id)?.peer !== p) return
          m.rttMs = s.rttMs
          m.lossPct = s.lossPct
          m.path = !s.localType ? '' : s.localType === 'relay' || s.remoteType === 'relay' ? 'aktarmalı' : s.localType === 'host' && s.remoteType === 'host' ? 'yerel ağ' : 'doğrudan'
        })
        .catch(() => undefined)
    }
  }, 2000)

  clearInterval(levelTimer)
  levelTimer = setInterval(() => {
    room.speaking = room.micOpen && (meter?.level() ?? 0) > 0.06
    for (const m of room.members) {
      const l = links.get(m.id)
      m.speaking = !!l && l.connected && l.peer.remoteLevel() > 0.03
    }
  }, 150)
}

function teardown() {
  gen++
  screenRoom.end()
  admissions.clear()
  clearInterval(statsTimer)
  clearInterval(levelTimer)
  clearTimeout(joinTimer)
  clearTimeout(hostGraceTimer)
  clearTimeout(linksReportTimer)
  infoTimers.forEach(clearTimeout)
  infoTimers.clear()
  room.infos.splice(0)
  room.hostReconnectUntil = 0
  transferWait?.resolve(false)
  transferWait = null
  acceptedTransferEpoch = 0
  void stopPtt()
  if (guestKey !== null) {
    void joinCancel(guestKey)
    guestKey = null
  }
  earlyGuest.length = 0
  askTimers.forEach(clearTimeout)
  askTimers.clear()
  // `endedHost` korunur: numaralar süreç boyunca tekildir; eski odanın biten denemesine ait geç bir
  // olay yeni odada bir şey başlatmasın.
  room.joinAsks.splice(0)
  closeMic(local)
  local = null
  room.noiseActive = ''
  room.vadFailed = false
  resetVadLevel()
  meter?.close()
  meter = null
  for (const id of [...links.keys()]) closeLink(id)
  links.clear()
  for (const key of [...invitePeers.keys()]) removeInvite(key)
  if (joinLink) {
    joinLink.peer.close()
    joinLink = null
  }
  linkReports.clear()
  meshRetries.forEach((r) => clearTimeout(r.timer))
  meshRetries.clear()
  relayLog.clear()
  room.reportsRev++
  room.selfId = 0
  room.hostId = 0
  room.epoch = 0
  room.isHost = false
  room.members.splice(0)
  room.invites.splice(0)
  room.join = { code: '', nat: null, gatherComplete: true, expiresAt: 0, hostNick: '', via: 'code' }
  room.pendingJoins = 0
  room.startedAt = 0
  room.speaking = false
  room.micOpen = false
  room.micIssue = ''
  room.outputFailed = false
  room.leaveDialog = false
  // İsteyerek ayrılırken (leaving) closeAfterLeave korunur: ayrılma penceresi işlem bitince
  // pencereyi kapatıp kapatmayacağını okur. Diğer bitişlerde sıfırlanır.
  if (!room.leaving) room.closeAfterLeave = false
  room.leaving = false
}

export function toggleMute(): void {
  room.muted = !room.muted
  broadcastState()
}

export function toggleDeafen(): void {
  room.deafened = !room.deafened
  broadcastState()
}

/** Diğerlerine bildirilen kendi durumumuz: susturma, sağırlaştırma, gerçekte çalışan gürültü bastırma. */
function stateMsg(): ControlMessage {
  const msg: ControlMessage = { type: 'state', muted: room.muted, deafened: room.deafened, screen: SCREEN_PROTO }
  if (room.noiseActive) msg.noise = room.noiseActive
  return msg
}

function broadcastState() {
  const msg = stateMsg()
  for (const l of links.values()) l.peer.send(msg)
}

/**
 * Yalnızca geliştirmede: otomatik testler için her üyeden gelen sesin ölçümü.
 * `energy` (totalAudioEnergy) artıyorsa karşıdan gerçekten ses (sessizlik değil) geliyor demektir.
 */
/** Kullanıcı gürültü bastırma modunu seçti: kaydedilir, görüşmedeyse mikrofon zinciri yenilenir. */
export function setNoise(mode: NoiseMode): void {
  if (settings.noise === mode && (room.phase !== 'in-room' || room.noiseActive === mode)) return
  settings.noise = mode
  resetNoiseFailures()
  saveSettingsSoon()
  log(`Gürültü bastırma seçildi: ${NOISE_NAMES[mode]}`)
  if (room.phase === 'in-room') void switchInput()
}

/** Test ve tanılama için: mikrofon zincirinin durumu */
export function micStats() {
  return local?.stats() ?? null
}

/** YALNIZCA TEST: gürültü bastırmanın görüşme sırasında bozulmasını taklit eder. */
export function debugBreakNoise(): void {
  if (import.meta.env.DEV) local?.debugBreak()
}

export async function debugAudio(): Promise<Record<number, { connected: boolean; energy: number; packets: number }>> {
  if (!import.meta.env.DEV) return {}
  const out: Record<number, { connected: boolean; energy: number; packets: number }> = {}
  for (const [id, l] of links) {
    let energy = 0
    let packets = 0
    try {
      const report = await l.peer.pc.getStats()
      report.forEach((s: { type: string; kind?: string; totalAudioEnergy?: number; packetsReceived?: number }) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          energy = s.totalAudioEnergy ?? 0
          packets = s.packetsReceived ?? 0
        }
      })
    } catch {
      /* kapanmış olabilir */
    }
    out[id] = { connected: l.peer.isConnected, energy, packets }
  }
  // Karşılamadan önceki bağlantılar: katılanda sahibe (-1); sahipte arkadaş denemeleri (-1000 - numara).
  const early: [number, Link][] = []
  if (joinLink) early.push([-1, joinLink])
  for (const inv of invitePeers.values()) if (inv.friend) early.push([-1000 - inv.friend.key, inv.link])
  for (const [id, l] of early) {
    let energy = 0
    let packets = 0
    try {
      const report = await l.peer.pc.getStats()
      report.forEach((s: { type: string; kind?: string; totalAudioEnergy?: number; packetsReceived?: number }) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          energy = s.totalAudioEnergy ?? 0
          packets = s.packetsReceived ?? 0
        }
      })
    } catch {
      /* kapanmış olabilir */
    }
    out[id] = { connected: l.peer.isConnected, energy, packets }
  }
  return out
}

/** Yalnızca geliştirmede (?demo=room): bağlantı olmadan oda ekranını görmek için. */
export function devDemoRoom(): void {
  if (!import.meta.env.DEV) return
  room.selfId = 1
  room.hostId = 1
  room.isHost = true
  room.epoch = 1
  const mk = (id: number, nick: string, extra: Partial<Member>): Member => ({
    id, nick, link: 'connected', everConnected: true, rttMs: 30, lossPct: 0, path: 'doğrudan', speaking: false, muted: false, deafened: false, noise: 'ai', screen: 0, volume: 1, ...extra,
  })
  room.members.push(
    mk(2, 'Mert', { speaking: true, rttMs: 24 }),
    mk(3, 'Deniz', { rttMs: 118, muted: true }),
    mk(4, 'Can', { link: 'failed', everConnected: false, rttMs: null }),
  )
  room.invites.push({ key: 'demo', step: 'ready', code: 'ALPV1.' + 'x'.repeat(1800) + '.0a1b2c3d', nat: 'ok', gatherComplete: true, expiresAt: Date.now() + 540_000, error: '' })
  room.startedAt = Date.now() - 2_533_000
  room.phase = 'in-room'
}

// ---------- tek tıkla katılma (UYELIK §6) ----------

/** Sahiplik dönemi: her oda sahibi oluşta artar; Rust her dönem için yeni oda kimliği üretir. Saatten
 *  başlar: arayüz yeniden yüklenirse (yalnızca geliştirmede) Rust'taki eski dönemle karışmasın. */
let hostInstance = Date.now()
/** Bildirimlerin sıra numarası (Rust yalnızca büyüyeni alır). Saatten başlar; bu, yalnızca arayüzün
 *  yeniden yüklenmesine karşıdır (sürümde arayüz uygulama açıkken yeniden yüklenmez). Saat geri
 *  alınıp arayüz yeniden yüklenirse Rust eski görüntüleri yok sayar; uygulamayı yeniden başlatmak düzeltir. */
let reportRev = Date.now()
/** Katılan: süren denemenin Rust'taki numarası. */
let guestKey: number | null = null
type GuestNotice = Extract<JoinNotice, { kind: 'join-waiting' | 'join-offer' | 'join-ended' }>
/** Katılan: istek komutunun cevabından önce gelen olaylar (numara henüz bilinmiyordu). */
const earlyGuest: GuestNotice[] = []

const friendKey = (key: number) => `f${key}`

function friendJoinCount(): number {
  let n = 0
  for (const i of invitePeers.values()) if (i.friend) n++
  return n
}

function hostingOpen(): boolean {
  return room.isHost && room.phase === 'in-room' && !room.leaving && !!local
}

/** Sahip: arkadaşlar şu an katılabilir mi (kip kapalı değil, oda açık). */
function friendsMayJoin(): boolean {
  return hostingOpen() && settings.account.joinMode !== 'closed'
}

/** Sahip: "bana sor" sorularının yerel temizlik zamanlayıcıları (Rust'ın bitiş olayı gelmezse). */
const askTimers = new Map<number, ReturnType<typeof setTimeout>>()
/** Sahip: biten arkadaş denemeleri (geç ya da yinelenen olaylar denemeyi yeniden açmasın). */
const endedHost = new Set<number>()
const ENDED_MAX = 256
/** Rust'taki "sor" süresi (120 sn) ve kabul sonrası teklif hazırlama süresi (30 sn) + pay. */
const ASK_CLEANUP_MS = JOIN_ASK_MS + 5_000
const DECIDED_CLEANUP_MS = 35_000

function markEnded(key: number) {
  endedHost.add(key)
  if (endedHost.size > ENDED_MAX) endedHost.delete(endedHost.values().next().value as number)
}

function removeAsk(key: number) {
  clearTimeout(askTimers.get(key))
  askTimers.delete(key)
  const i = room.joinAsks.findIndex((a) => a.key === key)
  if (i >= 0) room.joinAsks.splice(i, 1)
}

/** Sahip: soruyu bitirir (terminal): yerelde biten sayılır, `tell` ise Rust'ta da biter. Soru
 *  bağlantıya taşınırken bu değil `removeAsk` kullanılır. */
function endAsk(key: number, tell: boolean) {
  markEnded(key)
  removeAsk(key)
  if (tell) void joinFinish(key, false, null) // bitmişse etkisiz
}

function armAsk(key: number, ms: number) {
  clearTimeout(askTimers.get(key))
  askTimers.set(
    key,
    setTimeout(() => {
      askTimers.delete(key)
      if (room.joinAsks.some((a) => a.key === key)) endAsk(key, true)
    }, ms),
  )
}

/** Sahip: bu soru şu an kabul edilebilir mi (arayüz düğmesi için; tepkisel değerlerle). */
export function askAcceptable(a: { key: number; until: number; deciding: boolean }, now: number): boolean {
  return (
    !a.deciding &&
    now < a.until &&
    room.isHost &&
    room.phase === 'in-room' &&
    !room.leaving &&
    settings.account.joinMode !== 'closed' &&
    seatsUsed(a.key) < MAX_ROOM_SIZE
  )
}

/** Görüntünün kesinleşmiş kısmı (bekleyen kabuller hariç). */
function currentBase(): Base {
  const hosting = room.isHost && room.phase === 'in-room' && !room.leaving
  return {
    instance: hosting ? hostInstance : null,
    people: hosting ? 1 + room.members.length : 0,
    held: hosting ? room.invites.filter((i) => i.step !== 'failed').length : 0,
    mode: settings.account.joinMode,
  }
}

/** Tekrarı önlemek için görüntünün kimliği: kesinleşmiş kısım + bekleyen kabul sayısı. */
const reportKey = () => JSON.stringify([currentBase(), admissions.count])

/** Değişmez oda görüntüsü: sayılar ve sıra numarası değişikliğin olduğu anda alınır; bekleyen
 *  kabuller gönderim anında çözülür (bkz. `admissions.ts`). */
function snapshot(): Snap {
  lastQueued = reportKey()
  return admissions.snap(++reportRev, currentBase())
}

/** Oda bildirimleri ve odaya almalar tek sırada, her biri öncekinin cevabını bekleyerek gider
 *  (Rust'taki bu komutlar ağ ya da kilit dışı bir şey beklemez, her zaman sonuçlanır: sıra donmaz);
 *  her biri kendi anındaki görüntüyü taşır. Böylece Rust değişiklikleri olduğu sırayla görür:
 *  odaya alınan kişiyi içeren ilk görüntü odaya almanın kendisidir (iki kez sayılmaz) ve
 *  kapat-aç gibi ardışık değişiklikler birbirini yutmaz. */
let reportQueue: Promise<unknown> = Promise.resolve()
function enqueueReport(step: () => Promise<unknown>) {
  reportQueue = reportQueue.then(step, step)
}

/** Son sıraya konan görüntü (aynısı yeniden gönderilmez). */
let lastQueued = ''
let resendAfterFailure = true
let reportRetry: ReturnType<typeof setTimeout> | undefined
let reportRetryMs = REPORT_RETRY_MIN_MS

/** Rust görüntüyü almadıysa: sonraki değişiklik kesin gönderilsin, bir kez hemen yeniden denensin;
 *  yine olmazsa kullanıcıya söylenir ve artan aralıklarla (en çok dakikada bir) yeniden denenir. */
function reportFailed() {
  lastQueued = ''
  if (resendAfterFailure) {
    resendAfterFailure = false
    sendReport(true)
    return
  }
  room.reportIssue = true
  clearTimeout(reportRetry)
  reportRetry = setTimeout(() => sendReport(true), reportRetryMs)
  reportRetryMs = Math.min(reportRetryMs * 2, REPORT_RETRY_MAX_MS)
}

function reportDone(r: { ok: boolean } | null) {
  if (r?.ok) {
    clearTimeout(reportRetry)
    reportRetry = undefined
    resendAfterFailure = true
    room.reportIssue = false
    reportRetryMs = REPORT_RETRY_MIN_MS
  } else reportFailed()
}

/** Oda durumu değiştiyse Rust'a bildirir (`force`: aynı görünse de). */
function sendReport(force = false) {
  if (!joinAvailable()) return
  if (!force && reportKey() === lastQueued) return
  const snap = snapshot()
  enqueueReport(async () => reportDone(await roomReport(admissions.resolve(snap)).catch(() => null)))
}

/** Sahip: Rust'ın kabulünü bekleyen arkadaş katılmaları. */
const admissions = new Admissions()

/** YALNIZCA TEST: süreç boyu tutulan katılma durumunu sıfırlar ve iç sayıları gösterir. */
export function resetJoinStateForTest(): void {
  if (import.meta.env.MODE !== 'test') return
  endedHost.clear()
}
export function joinStateForTest(): { admitting: number } {
  return { admitting: admissions.count }
}

/** Katılma kipi: hemen bildirilir (etkiyi beklemez; kapat-aç gibi ardışık seçimler ayrı görüntülerdir).
 *  Yerel kip, Rust'a ulaşmasını beklemeden yeni adımlar için geçerlidir:
 *  - Kapalıya geçiş süren bütün arkadaş denemelerini (sorular, bağlananlar, kabul bekleyenler)
 *    hemen bitirir; sonradan açmak onları geri getirmez.
 *  - "Sor"dayken yalnızca benim kabul ettiğim sorular için teklif hazırlanır: Rust kipi henüz
 *    almadan (ya da alamadan) eski "açık" kiple doğrudan kabul ettiği istekler reddedilir (arkadaş
 *    yeniden isterse sorulur). Bağlantısı kurulmaya başlamış denemeler sürer.
 *  - "Sor"dan açığa geçiş bekleyen soruları değiştirmez. */
export function setJoinMode(m: JoinMode): void {
  if (settings.account.joinMode === m) return
  settings.account.joinMode = m
  saveSettingsSoon()
  sendReport()
  if (m === 'closed') {
    for (const a of [...room.joinAsks]) endAsk(a.key, true)
    for (const inv of [...invitePeers.values()]) if (inv.friend) dropFriendJoin(inv.friend.key, true)
  }
}

/** Sahip: arkadaş denemesinin bağlantısını kapatır; `tell`: Rust'a da bitir (karşı tarafa iptal gider). */
function dropFriendJoin(key: number, tell: boolean) {
  markEnded(key)
  const inv = invitePeers.get(friendKey(key))
  if (inv) {
    // Bekleyen kabul hemen başarısız sayılır: yer sayımı (`seatsUsed`) ile kesin kabul sayımı
    // (`admissions.count`) ayrışmasın.
    if (inv.adm) admissions.finish(inv.adm, false)
    removeInvite(friendKey(key))
  }
  if (tell) void joinFinish(key, false, null)
}

/** Rust'tan gelen olaylar. Olaylar üretim sırasıyla gelir; yine de yinelenen ya da biten denemeye
 *  ait geç olaylar denemeyi yeniden açmaz (`endedHost`, var olan kayıtlar). */
function onJoinNotice(n: JoinNotice) {
  switch (n.kind) {
    case 'join-ask':
      if (endedHost.has(n.key) || room.joinAsks.some((a) => a.key === n.key) || invitePeers.has(friendKey(n.key))) return
      if (!friendsMayJoin()) {
        endAsk(n.key, true)
        return
      }
      room.joinAsks.push({ key: n.key, friend: n.friend, nick: n.nick || 'Bir arkadaşın', until: Date.now() + JOIN_ASK_MS, deciding: false })
      armAsk(n.key, ASK_CLEANUP_MS)
      return
    case 'join-make-offer':
      if (endedHost.has(n.key) || invitePeers.has(friendKey(n.key))) return
      void makeFriendOffer(n.key, n.nick)
      return
    case 'join-answer':
      void applyFriendAnswer(n.key, n.sdp)
      return
    case 'join-ended':
      if (n.role === 'host') {
        markEnded(n.key)
        removeAsk(n.key)
        dropFriendJoin(n.key, false)
      } else onGuestEvent(n)
      return
    case 'join-waiting':
    case 'join-offer':
      onGuestEvent(n)
      return
  }
}

/** Sahip: "bana sor" sorusunun cevabı. Kabul edilen soru, Rust'ın teklif isteği gelene (yer bağlantıya
 *  taşınır) ya da deneme bitene kadar yer tutar; kart bu sırada karar verilemez durumdadır. */
export async function answerJoinAsk(key: number, accept: boolean): Promise<void> {
  const ask = room.joinAsks.find((a) => a.key === key)
  if (!ask || ask.deciding) return
  if (accept && !(friendsMayJoin() && askAcceptable(ask, Date.now()))) return
  const my = gen
  const nick = ask.nick
  if (accept) {
    ask.deciding = true
    armAsk(key, DECIDED_CLEANUP_MS)
  } else endAsk(key, false) // ret kararı aşağıda gider
  const r = await joinDecide(key, accept)
  if (stale(my) || r.ok) return
  if (accept) {
    // Teklif isteği zaten geldiyse (soru bağlantıya taşındı) karar Rust'ta işlenmiştir: ilerleme
    // olayı geciken komut sonucundan güçlüdür, hata yok sayılır.
    if (!room.joinAsks.some((a) => a.key === key)) return
    announce(`${nick} odaya alınamadı: ${r.text}`)
    endAsk(key, true) // iletim hatasında da Rust'ta bitsin (bitmişse etkisizdir)
  } else void joinFinish(key, false, null)
}

/** Sahip: Rust'ın kabul ettiği deneme için teklif hazırlar. Mikrofon bağlantıya tutulmuş olarak
 *  eklenir: kabul (`completeAdmit`) gelene kadar karşıya ses gitmez. */
async function makeFriendOffer(key: number, nick: string) {
  // "Sor" kipindeyken yalnızca kabul ettiğim soru (bkz. `setJoinMode`).
  const decided = room.joinAsks.some((a) => a.key === key && a.deciding)
  if (!friendsMayJoin() || seatsUsed(key) >= MAX_ROOM_SIZE || (settings.account.joinMode === 'ask' && !decided)) {
    endAsk(key, true)
    return
  }
  const my = gen
  const k = friendKey(key)
  const who = nick || 'Arkadaş'
  let link: Link
  try {
    link = createLink({ id: 0 })
  } catch (e) {
    log(`${who} için bağlantı açılamadı: ${redactConn(errText(e))}`, 'warn')
    endAsk(key, true)
    return
  }
  // Karar bekleyen sorunun yeri aynı adımda bağlantıya taşınır (yer sayısı değişmez).
  removeAsk(key)
  const inv: NonNullable<ReturnType<typeof invitePeers.get>> = { id: k, exp: Date.now() + FRIEND_JOIN_GUARD_MS, link, friend: { key, nick: who } }
  // Cevap gelmezse (olay kaybolursa) koruma süresinde biter; cevap gelince bağlantı süresi başlar.
  inv.timer = setTimeout(() => {
    if (invitePeers.get(k) !== inv) return
    log(`${who} için cevap gelmedi (koruma süresi)`, 'warn')
    dropFriendJoin(key, true)
  }, FRIEND_JOIN_GUARD_MS)
  invitePeers.set(k, inv)
  room.pendingJoins = friendJoinCount()
  const alive = () => !stale(my) && hostingOpen() && invitePeers.get(k) === inv
  try {
    link.peer.attachHeld(local!.stream)
    const d = await link.peer.makeOffer()
    if (!alive()) return
    const nat = summarizeCandidates(link.peer.candidates, link.peer.stunErrors)
    log(`${who} için teklif hazır (tek tıkla katılma): toplama ${d.gather.ms} ms · adaylar ${JSON.stringify(nat.counts)} · NAT ${nat.verdict}`, nat.verdict === 'ok' ? 'info' : 'warn')
    const r = await joinOffer(key, d.sdp)
    if (!alive()) return
    if (!r.ok) {
      log(`${who} için teklif gönderilemedi: ${r.text}`, 'warn')
      dropFriendJoin(key, true)
    }
  } catch (e) {
    if (!alive()) return
    log(`${who} için teklif hazırlanamadı: ${redactConn(errText(e))}`, 'warn')
    dropFriendJoin(key, true)
  }
}

/** Sahip: doğrulanmış cevabı bağlantıya uygular; bağlantı süresi burada başlar. */
async function applyFriendAnswer(key: number, sdp: string) {
  const inv = invitePeers.get(friendKey(key))
  if (!inv?.friend || inv.answered || !hostingOpen()) return
  inv.answered = true
  const my = gen
  try {
    checkRemoteSdp(sdp)
  } catch (e) {
    log(`${inv.friend.nick} cevabı reddedildi: ${redactConn(errText(e))}`, 'warn')
    dropFriendJoin(key, true)
    return
  }
  clearTimeout(inv.timer)
  inv.timer = setTimeout(() => {
    if (invitePeers.get(friendKey(key)) !== inv) return
    log(`${inv.friend!.nick} ile bağlantı kurulamadı (zaman aşımı)`, 'warn')
    announce(`${inv.friend!.nick} ile bağlantı kurulamadı. Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir.`)
    dropFriendJoin(key, true)
  }, CONNECT_TIMEOUT_MS)
  try {
    await inv.link.peer.applyAnswer(sdp)
  } catch (e) {
    if (stale(my) || invitePeers.get(friendKey(key)) !== inv) return
    log(`${inv.friend.nick} cevabı uygulanamadı: ${redactConn(errText(e))}`, 'warn')
    dropFriendJoin(key, true)
  }
}

/** Bu arkadaşın odasına şimdi tek tıkla katılınabilir mi; olmazsa nedeni. */
export function friendJoinBlock(f: Friend): string | null {
  if (!f.room) return 'Arkadaşın bir odada değil.'
  if (!f.confirmed || f.conflict || f.gone || !f.mutual || !f.online) return 'Bu arkadaşın odasına şu an katılınamaz.'
  // Sunucunun bildirdiği sayı eski olabilir: bu yalnızca kolaylık; kararı oda sahibi verir.
  if (f.room.count >= MAX_ROOM_SIZE) return 'Oda dolu.'
  if (account.view?.status.kind !== 'online') return 'Sunucuya bağlı değilsin.'
  if (room.phase === 'in-room') return 'Önce bulunduğun odadan ayrıl.'
  if (room.phase === 'joining') return 'Başka bir odaya katılınıyor.'
  return null
}

/** Katılan: arkadaşın odasına tek tıkla katılma isteği. `true`: istek Rust'ta başladı (deneme o
 *  sırada gelen bir olayla bitmiş de olabilir; sonuç ekranda). */
export async function joinFriend(friend: string, nick: string): Promise<boolean> {
  if (room.phase === 'in-room' || room.phase === 'joining') return false
  clearMessages()
  teardown()
  room.phase = 'joining'
  room.joinStep = 'preparing'
  room.join.via = 'friend'
  room.join.hostNick = nick
  const my = gen
  try {
    const mic = await openMic() // istekten önce: izin yokken yerel adresler mDNS ile gizlenir
    if (stale(my, mic)) return false
    local = mic
    room.noiseActive = mic.mode
    meter = new LevelMeter(mic.stream)
    room.joinStep = 'requesting'
    // Koruma süresi istekten önce başlar: komut cevap vermese de ekran süresiz beklemez.
    clearTimeout(joinTimer)
    joinTimer = setTimeout(() => {
      if (!stale(my) && room.phase === 'joining') endRoom(`${nick} kişisinden cevap gelmedi.`, 'error')
    }, FRIEND_JOIN_GUARD_MS)
    const r = await joinRequest(friend)
    if (stale(my)) {
      if (r.ok) void joinCancel(r.value)
      return false
    }
    if (!r.ok) {
      endRoom(r.text, 'error')
      return false
    }
    guestKey = r.value
    for (const n of earlyGuest.splice(0)) if (n.key === guestKey) onGuestEvent(n)
    return true
  } catch (e) {
    if (!stale(my)) fail(e)
    return false
  }
}

function onGuestEvent(n: GuestNotice) {
  if (room.phase !== 'joining' || room.join.via !== 'friend') return
  if (guestKey === null) {
    earlyGuest.push(n)
    if (earlyGuest.length > 8) earlyGuest.shift()
    return
  }
  if (n.key !== guestKey) return
  switch (n.kind) {
    case 'join-waiting':
      if (room.joinStep === 'requesting') room.joinStep = 'asking'
      return
    case 'join-offer':
      void answerFriendOffer(n.key, n.sdp)
      return
    case 'join-ended': {
      // Süren denemenin kendisi bittiyse ekran her durumda kapanır (`replaced` dahil: o zaman
      // görünür bir sebep yok, bu yüzden genel metin).
      const text = joinEndText(n.why, room.join.hostNick || 'Oda sahibi') ?? 'Katılma isteği iptal edildi.'
      guestKey = null
      const info = n.why === 'refused' || n.why === 'full' || n.why === 'closed' || n.why === 'too-frequent'
      endRoom(text, info ? 'info' : 'error')
      return
    }
  }
}

/** Katılan: doğrulanmış teklife cevap üretip gönderir; bağlantı süresi burada başlar. */
async function answerFriendOffer(key: number, sdp: string) {
  if (!local || joinLink) return
  const my = gen
  room.joinStep = 'connecting'
  let l: Link | null = null
  // Aynı oda neslinde olmak aynı katılma işleminin sürdüğü anlamına gelmez: karşılama gelince
  // (`onWelcome`) deneme biter; geciken sonuçlar ondan sonra hiçbir şey yapmaz.
  const active = () => !stale(my) && room.phase === 'joining' && room.join.via === 'friend' && guestKey === key && joinLink === l
  try {
    l = createLink({ id: 0 })
    joinLink = l
    // Kendi sesim karşılamaya (kesin kabul) kadar tutulur. SDP denetimi içeride.
    const d = await l.peer.makeAnswer(sdp, local.stream, true)
    if (!active()) return
    const r = await joinAnswer(key, d.sdp)
    if (!active()) return
    if (!r.ok) {
      endRoom(r.text, 'error')
      return
    }
    clearTimeout(joinTimer)
    joinTimer = setTimeout(() => {
      if (!stale(my) && room.phase === 'joining')
        endRoom(
          "Oda sahibine bağlanılamadı (zaman aşımı). Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir; farklı bir ağ (ör. telefonun hotspot'u) deneyin.",
          'error',
        )
    }, CONNECT_TIMEOUT_MS)
  } catch (e) {
    if (active()) endRoom(`Oda sahibinin bağlantı bilgisi kullanılamadı: ${redactConn(errText(e))}`, 'error')
  }
}

/** Reaktif bağları kurar (App açılışında bir kez). Dönen işlev bağları ve açık odayı kapatır. */
export function initRoom(): () => void {
  setJoinHandler(onJoinNotice)
  screenRoom.bind(
    {
      selfId: () => room.selfId,
      hostId: () => room.hostId,
      epoch: () => room.epoch,
      members: () => room.members.map((m) => m.id),
      linkUp: (id) => {
        const l = links.get(id)
        return !!l && l.channelOpen && l.peer.isConnected
      },
      supports: (id) => (member(id)?.screen ?? 0) >= SCREEN_PROTO,
      send: (id, m) => links.get(id)?.peer.send(m) ?? false,
    },
    (n) => {
      if (n.kind === 'viewer-joined') {
        announce(`${nickOf(n.id)} ekranını izliyor.`)
        notifyTone('viewer')
      } else announce(`${nickOf(n.id)} artık ekranını izlemiyor: ${n.why === 'decode' ? 'bilgisayarı yetişmiyor' : n.why === 'slow' ? 'bağlantısı yetişmiyor' : 'internetin bir kişiye daha yetmiyor'}.`)
    },
  )
  const stop = $effect.root(() => {
    // Oda durumu (sahiplik, kişi sayısı, kodla bekleyen davetler, kip) değişince Rust'a bildirilir.
    $effect(() => {
      void [room.isHost, room.phase, room.leaving, room.members.length, room.invites.map((i) => i.step), settings.account.joinMode, joinAvailable()]
      untrack(sendReport)
    })
    $effect(() => {
      void [room.muted, room.deafened, room.phase, room.micIssue, room.leaving, settings.mode, ptt.open, ptt.running, system.locked, room.noiseActive]
      applyGate()
    })
    // Üye listesi ya da bir üyenin bildirdiği sürüm değişti.
    $effect(() => {
      void [room.phase, room.hostId, room.members.map((m) => [m.id, m.screen])]
      untrack(screenRoom.members)
    })
    // Ekran kilitlenince paylaşım biter; kilit açılınca kendiliğinden başlamaz.
    $effect(() => {
      if (system.locked) untrack(screenRoom.suspend)
    })
    // Ses algılamaya geçiş/çıkış zincire kapı ekler ya da çıkarır: görüşmedeyse zincir yenilenir.
    $effect(() => {
      const vad = settings.mode === 'vad'
      if (room.phase !== 'in-room') return
      untrack(() => {
        if (local && local.gateRequested !== vad) void switchInput()
      })
    })
    // Eşik değişikliği canlı uygulanır.
    $effect(() => {
      const thresholdDb = settings.vad.thresholdDb
      untrack(() => local?.setGate({ thresholdDb }))
    })
    $effect(() => {
      void [room.deafened, devices.outputMissing, room.outputFailed]
      applyPlayback()
    })
    $effect(() => {
      const want = room.phase === 'in-room' && settings.mode === 'ptt'
      const vk = settings.ptt.vk
      untrack(() => {
        if (want) void startPtt(vk)
        else void stopPtt()
      })
    })
  })
  return () => {
    stop()
    teardown()
    clearTimeout(reportRetry)
    reportRetry = undefined
    setJoinHandler(null)
  }
}
