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

import { untrack } from 'svelte'
import { devices, micErrorText } from '../audio/devices.svelte'
import { AI_MODEL, MODEL_NAMES, MicChain, resetNoiseFailures } from '../audio/mic'
import { resetVadLevel, setVadLevel } from '../audio/vad.svelte'
import { LevelMeter, RemotePlayer } from '../audio/player'
import { ptt, startPtt, stopPtt } from '../audio/ptt.svelte'
import { INVITE_TTL_MS, InviteError, decodeInvite, encodeInvite, newInviteId, type InvitePayload } from '../invite/codec'
import { errText, log } from '../log.svelte'
import { summarizeCandidates, type NatVerdict } from '../rtc/ice'
import { SdpError, checkRemoteSdp } from '../rtc/sdp'
import { saveSettingsSoon, settings, type NoiseMode } from '../settings.svelte'
import { system } from '../system.svelte'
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

// ---------- durum ----------

export type RoomPhase = 'idle' | 'joining' | 'in-room' | 'ended'
export type JoinStep = 'preparing' | 'answer-ready' | 'connecting'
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
  /** Katılan: cevap kodu ve davet bilgisi */
  join: { code: '', nat: null as NatVerdict | null, gatherComplete: true, expiresAt: 0, hostNick: '' },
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

/** Başarısız davetler yer tutmaz. Ayrılırken yeni davet açılmaz. */
export const canInvite = () =>
  room.isHost && room.phase === 'in-room' && !room.leaving && 1 + room.members.length + room.invites.filter((i) => i.step !== 'failed').length < MAX_ROOM_SIZE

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
const invitePeers = new Map<string, { id: string; exp: number; link: Link; timer?: ReturnType<typeof setTimeout> }>()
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
    return
  }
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
      failInvite(key, 'Bağlantı kurulamadı. Ağlarınız arasında doğrudan bağlantı mümkün olmayabilir.')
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
    volume: 1,
  }
  room.members.push(m)
  return room.members[room.members.length - 1]
}

// ---------- mesaj işleme (yetki burada) ----------

function onMessage(ref: { id: number }, l: Link, m: ControlMessage) {
  const from = ref.id

  // Her bağlantıdan kabul edilenler.
  if (m.type === 'state') {
    const mem = from ? member(from) : undefined
    if (mem) {
      mem.muted = m.muted
      mem.deafened = m.deafened
      mem.noise = m.noise ?? null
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
}

function failInvite(key: string, msg: string) {
  const inv = invitePeers.get(key)
  if (inv) {
    clearTimeout(inv.timer)
    inv.link.peer.close()
    invitePeers.delete(key)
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

/** Host: davet bağlantısından "hello" geldi → kimlik ata, odaya al. */
function admitInvite(l: Link, nickRaw: string) {
  let key = ''
  for (const [k, inv] of invitePeers) if (inv.link === l) key = k
  if (!key) return
  const inv = invitePeers.get(key)!
  if (1 + room.members.length >= MAX_ROOM_SIZE || room.leaving) {
    l.peer.send({ type: 'room-closed', epoch: room.epoch })
    failInvite(key, room.leaving ? 'Oda kapanıyor.' : 'Oda dolu.')
    return
  }
  clearTimeout(inv.timer)
  invitePeers.delete(key)
  const i = room.invites.findIndex((v) => v.key === key)
  if (i >= 0) room.invites.splice(i, 1)

  const id = nextId++
  const nick = nickRaw || `Üye ${id}`
  // ref'i bu bağlantı için güncelle: Peer olayları artık bu kimliğe yönlenir.
  setLinkId(l, id)
  links.set(id, l)
  const m = addMember({ id, nick })
  m.link = l.peer.isConnected ? 'connected' : 'connecting'
  m.everConnected = l.peer.isConnected
  adoptStream(l, id)
  l.peer.send({ type: 'welcome', you: id, host: room.selfId, epoch: room.epoch, members: memberInfos() })
  // Kanal açıldığında gönderilen durum, kimlik atanmadan geldiği için yok sayılmıştı: yeniden gönder.
  l.peer.send(stateMsg())
  log(`${nick} odaya katıldı`)
  announce(`${nick} odaya katıldı.`)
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
    if (notify) announce(`${m.nick} odadan ayrıldı.`)
    removeMember(m.id)
  }
  for (const info of list) {
    if (info.id === room.selfId) continue
    if (notify && !member(info.id)) announce(`${info.nick} odaya katıldı.`)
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
  if (!oldLink || !oldLink.peer.isConnected) removeMember(old)
  broadcastMembers()
}

/** Host: odayı kapatır, herkese bildirir. */
export async function closeRoom(): Promise<void> {
  if (room.phase !== 'in-room') return
  const my = gen
  room.leaving = true
  applyGate()
  cancelAllInvites()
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
  room.join = { code: '', nat: null, gatherComplete: true, expiresAt: 0, hostNick: '' }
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
  const msg: ControlMessage = { type: 'state', muted: room.muted, deafened: room.deafened }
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
    id, nick, link: 'connected', everConnected: true, rttMs: 30, lossPct: 0, path: 'doğrudan', speaking: false, muted: false, deafened: false, noise: 'ai', volume: 1, ...extra,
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

/** Reaktif bağları kurar (App açılışında bir kez). Dönen işlev bağları ve açık odayı kapatır. */
export function initRoom(): () => void {
  const stop = $effect.root(() => {
    $effect(() => {
      void [room.muted, room.deafened, room.phase, room.micIssue, room.leaving, settings.mode, ptt.open, ptt.running, system.locked, room.noiseActive]
      applyGate()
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
  }
}
