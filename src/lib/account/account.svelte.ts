// Hesap durumu (docs/UYELIK.md): Rust'taki akış katmanının arayüz tarafı. Esas olan Rust'ın
// görünümüdür (`account_view`); `account` olayları yenileme sinyali ve tek seferlik bildirimdir.
//
// - Önce olay dinlenir, sonra görünüm okunur (arada gelen değişiklik kaçmaz). Okumalar tek tek
//   yapılır; okuma sürerken gelen istekler tek bir ek okumada birleşir ve bir okumanın hatası
//   bekleyen okumayı düşürmez. Görünümün `seq`'i yalnızca artar: eski bir cevap yenisini ezmez.
// - Hesap durumu ilk görünüm gelene kadar "bilinmiyor"dur (hesap yok demek değildir).
// - "Sunucuya bağlan" ayarı settings.json'dadır (istenen); Rust'taki değer görünümde (uygulanan).
//   Akışlar Rust'ta kapalı başlar, ayar okununca uygulanır. Ayar komutları tek kuyruktan sırayla
//   gider; başarısızlık kullanıcıya söylenir.
// - Kodlar (kurtarma, davet, arkadaş) yalnızca ekranda gösterilir; günlüğe, ayarlara ya da
//   WebView depolamasına yazılmaz. Hesapla ilgili her günlük satırı `redact`ten geçer.
// - Tek tıkla katılma olayları (`join-*`) görünümü değiştirmez: yenileme yapılmaz, doğrudan oda
//   modülünün işleyicisine gider. SDP taşırlar; günlüğe yazılmazlar.

import { errText, log } from '../log.svelte'
import { call, inTauri, on } from '../platform'
import { redactConn } from '../rtc/sdp'
import { saveSettingsSoon, settings } from '../settings.svelte'
import { errorDetail, errorText, serverErrorText } from './text'
import {
  isAccountError,
  type AccountError,
  type AccountView,
  type Draft,
  type JoinNotice,
  type Notice,
  type RecoverResult,
  type RoomReport,
} from './types'

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'ok' | 'warn' | 'error'
}

export const account = $state({
  /** Tauri içinde ve köprü hazır (tarayıcı önizlemesinde ve testlerde `false`). */
  available: false,
  /** İlk görünüm geldi ya da başlatma bitti (öncesinde hesap durumu bilinmiyor). */
  known: false,
  view: null as AccountView | null,
  toasts: [] as Toast[],
})

export function hasAccount(): boolean {
  return account.view?.state.kind === 'ready'
}

let knownWaiters: (() => void)[] = []

function markKnown(): void {
  account.known = true
  const w = knownWaiters
  knownWaiters = []
  for (const f of w) f()
}

/** Hesap durumu bilinene kadar bekler (köprü yoksa hemen döner). */
export function accountKnown(): Promise<void> {
  if (account.known || !inTauri) return Promise.resolve()
  return new Promise((r) => knownWaiters.push(r))
}

// ---------------------------------------------------------------- günlük

/** Günlük satırından olası kodları siler (önek ve devamı). */
export function redact(text: string): string {
  return text.replace(/ALP[VUAK]\d*[.:][^\s"'`)]*/gi, '[kod]')
}

function accountLog(msg: string, level: 'info' | 'warn' | 'error' = 'warn'): void {
  log(redact(msg), level)
}

// ---------------------------------------------------------------- bildirimler

let toastSeq = 0
const TOAST_MS = 7000

export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = ++toastSeq
  account.toasts.push({ id, text, tone })
  if (account.toasts.length > 4) account.toasts.shift()
  setTimeout(() => dismissToast(id), tone === 'error' || tone === 'warn' ? TOAST_MS * 2 : TOAST_MS)
}

export function dismissToast(id: number): void {
  const i = account.toasts.findIndex((t) => t.id === id)
  if (i >= 0) account.toasts.splice(i, 1)
}

function nickOf(id: string): string {
  const v = account.view
  return v?.friends.find((f) => f.account === id)?.nick ?? (v?.redeemPending?.account === id ? v.redeemPending.nick : '')
}

let joinHandler: ((n: JoinNotice) => void) | null = null

/** Oda modülü katılma olaylarını alır (tek işleyici). */
export function setJoinHandler(h: ((n: JoinNotice) => void) | null): void {
  joinHandler = h
}

const isJoin = (n: Notice): n is JoinNotice => n.kind.startsWith('join-')

/** Olay işleyici (dışa açık: testler doğrudan çağırır). */
export function handleNotice(n: Notice): void {
  if (isJoin(n)) {
    joinHandler?.(n)
    return
  }
  switch (n.kind) {
    case 'status':
    case 'changed':
    case 'machine-question':
    case 'backup':
      break
    case 'registered':
      toast('Hesabın sunucuya kaydedildi.', 'ok')
      break
    case 'friend-added':
      toast(`${n.nick} davetini kullandı ve arkadaş listene eklendi.`, 'ok')
      break
    case 'redeem-done': {
      const nick = nickOf(n.inviter)
      toast(nick ? `${nick} arkadaş listene eklendi.` : 'Arkadaş kodu kabul edildi.', 'ok')
      break
    }
    case 'redeem-failed':
      toast(`Arkadaş kodu kullanılamadı: ${serverErrorText(n.error)}`, 'error')
      break
    case 'proof-rejected':
      accountLog(`Davet kanıtı reddedildi: ${n.reason}`)
      toast('Bir davet kullanıldı ama doğrulanamadı (sunucu bilgileri değiştirmiş olabilir). Kimse eklenmedi.', 'warn')
      break
    case 'proof-unverifiable':
      toast('Bu kopyada sırrı olmayan bir davet kullanıldı; kimse eklenmedi.', 'warn')
      break
    case 'cert-conflict': {
      const nick = nickOf(n.account)
      toast(`${nick || 'Bir arkadaşın'} için kayıtlı olandan farklı bir anahtar geldi ve reddedildi.`, 'warn')
      break
    }
    case 'error':
      accountLog(`Hesap: ${n.message}`)
      break
  }
  void refresh()
}

// ---------------------------------------------------------------- görünüm

let current: Promise<boolean> | null = null
let again = false
let lastSeq = 0

/**
 * Görünümü yeniden okur. Okuma sürüyorsa bir ek okuma planlar ve süren okuma döngüsünün
 * (ek okuma dahil) bitişini döner. Söz `true` ile çözülürse görünüm çağrı anından yenidir;
 * `false`: son okuma başarısız oldu (görünüm eski olabilir).
 */
export function refresh(): Promise<boolean> {
  if (!account.available) return Promise.resolve(false)
  if (current) {
    again = true
    return current
  }
  current = (async () => {
    let ok = false
    try {
      do {
        again = false
        try {
          const v = await call<AccountView>('account_view')
          if (v.seq > lastSeq) {
            lastSeq = v.seq
            applyView(v)
          }
          ok = true
        } catch (e) {
          // Hata bekleyen okumayı düşürmez: `again` ise döngü bir kez daha dener.
          ok = false
          accountLog(`Hesap durumu okunamadı: ${errText(e)}`)
        }
      } while (again)
    } finally {
      current = null
    }
    return ok
  })()
  return current
}

function applyView(v: AccountView): void {
  account.view = v
  // İlk görünümle hesap durumu bilinir hâle gelir.
  if (!account.known) markKnown()
  // Hesabın imzalı adı esastır: odalarda da o kullanılır.
  if (v.state.kind === 'ready' && v.nick && v.nick !== settings.nick) {
    settings.nick = v.nick
    saveSettingsSoon()
  }
}

// ---------------------------------------------------------------- bağlantı ayarı

let connectChain: Promise<void> = Promise.resolve()

/** Komutları sırayla gönderir; görünüm yenilemesi kuyruğu bekletmez. */
function sendConnect(on: boolean): void {
  if (!account.available) return
  connectChain = connectChain.then(async () => {
    try {
      await call<void>('account_connect', { on })
    } catch (e) {
      accountLog(`Sunucu bağlantı ayarı uygulanamadı: ${errText(e)}`)
      toast('Sunucu bağlantı ayarı uygulanamadı. Ayarlar → Hesap bölümünden yeniden dene.', 'error')
    }
    void refresh()
  })
}

/** "Sunucuya bağlan" ayarını değiştirir ve uygular. */
export function setConnect(on: boolean): void {
  settings.account.connect = on
  saveSettingsSoon()
  sendConnect(on)
}

/**
 * Olayları dinlemeye başlar, görünümü okur. Ayarlar yüklendikten sonra çağrılır: kayıtlı
 * "Sunucuya bağlan" ayarı hemen uygulanır.
 */
export async function initAccount(): Promise<() => void> {
  if (!inTauri) {
    markKnown()
    return () => undefined
  }
  try {
    const unlisten = await on<Notice>('account', handleNotice)
    account.available = true
    await refresh()
    sendConnect(settings.account.connect)
    return unlisten
  } finally {
    markKnown()
  }
}

// ---------------------------------------------------------------- komutlar

export type Result<T> = { ok: true; value: T } | { ok: false; error: AccountError | null; text: string }

/**
 * Komutu çağırır; argümanlar (kodlar) günlüğe yazılmaz. Dönmeden önce görünüm yenilenir: sonuç
 * geldiğinde ekran da günceldir (ör. kapanan bir soru penceresi yeniden tıklanamaz).
 */
async function cmd<T>(name: string, args?: Record<string, unknown>): Promise<Result<T>> {
  if (!account.available) return { ok: false, error: null, text: 'Hesap özellikleri yalnızca uygulamada çalışır.' }
  let r: Result<T>
  try {
    r = { ok: true, value: await call<T>(name, args) }
  } catch (e) {
    if (isAccountError(e)) {
      accountLog(`Hesap (${name}): ${errorDetail(e)}`)
      r = { ok: false, error: e, text: errorText(e, hasAccount()) }
    } else {
      accountLog(`Hesap (${name}): ${errText(e)}`, 'error')
      r = { ok: false, error: null, text: 'Beklenmeyen bir hata oluştu.' }
    }
  }
  // Okuma başarısızsa bir kez daha denenir: ekranlar komuttan sonra güncel görünüme güvenir.
  if (!(await refresh())) await refresh()
  return r
}

export const draftAccount = (code: string, nick: string) => cmd<Draft>('account_draft', { code, nick })
export const discardDraft = (draft: string) => cmd<void>('account_discard_draft', { draft })
export const createAccount = (draft: string) => cmd<void>('account_create', { draft })
export const reregister = (code: string) => cmd<void>('account_reregister', { code })
export const answerMachine = (useHere: boolean) => cmd<void>('account_answer_machine', { useHere })
export const takeover = () => cmd<void>('account_takeover')
export const retryConnection = () => cmd<void>('account_retry')
export const createInvite = (kind: 'member' | 'friend') => cmd<string>('account_invite_create', { kind })
export const inviteCode = (id: string) => cmd<string>('account_invite_code', { id })
export const cancelInvite = (id: string) => cmd<void>('account_invite_cancel', { id })
export const redeemFriendCode = (code: string) => cmd<void>('account_friend_redeem', { code })
export const removeFriend = (id: string) => cmd<void>('account_friend_remove', { id })
export const confirmFriend = (id: string) => cmd<void>('account_friend_confirm', { id })
export const recover = (code: string, nick: string) => cmd<RecoverResult>('account_recover', { code, nick })
export const finishRestore = (choice: 'restore' | 'restore-unconfirmed' | 'skip', backup: string | null) =>
  cmd<void>('account_finish_restore', { choice, backup })
export const deleteFromServer = (code: string) => cmd<void>('account_delete_server', { code })
export const deleteLocal = () => cmd<void>('account_delete_local')

/**
 * Katılma komutları: sık çağrılır, görünümü değiştirmez; yenileme ve toast yok. Hata metni
 * çağırana döner (oda ekranı gösterir). Argümanlar (SDP) günlüğe yazılmaz.
 */
/** YALNIZCA GELİŞTİRME VE TEST: katılma komutlarını Rust yerine bu işleve yönlendirir (uçtan uca ve
 *  birim testlerinde sahte Rust). Sürüm derlemesinde hiçbir zaman ayarlanmaz. */
let joinOverride: ((name: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null
export function setJoinOverride(f: typeof joinOverride): void {
  if (import.meta.env.DEV || import.meta.env.MODE === 'test') joinOverride = f
}

/** Katılma komutları çalışır mı (uygulamada köprü hazır, ya da testte sahte Rust). */
export function joinAvailable(): boolean {
  return account.available || joinOverride !== null
}

async function joinCmd<T>(name: string, args?: Record<string, unknown>): Promise<Result<T>> {
  if (!joinAvailable()) return { ok: false, error: null, text: 'Hesap özellikleri yalnızca uygulamada çalışır.' }
  try {
    return { ok: true, value: (joinOverride ? await joinOverride(name, args) : await call<T>(name, args)) as T }
  } catch (e) {
    if (isAccountError(e)) {
      accountLog(`Hesap (${name}): ${errorDetail(e)}`)
      return { ok: false, error: e, text: errorText(e, hasAccount()) }
    }
    accountLog(`Hesap (${name}): ${redactConn(errText(e))}`, 'error')
    return { ok: false, error: null, text: 'Beklenmeyen bir hata oluştu.' }
  }
}

export const roomReport = (report: RoomReport) => joinCmd<void>('account_room_report', { report })
export const joinRequest = (friend: string) => joinCmd<number>('account_join_request', { friend })
export const joinAnswer = (key: number, sdp: string) => joinCmd<void>('account_join_answer', { key, sdp })
export const joinDecide = (key: number, accept: boolean) => joinCmd<void>('account_join_decide', { key, accept })
export const joinOffer = (key: number, sdp: string) => joinCmd<void>('account_join_offer', { key, sdp })
export const joinFinish = (key: number, ok: boolean, report: RoomReport | null) => joinCmd<void>('account_join_finish', { key, ok, report })
export const joinCancel = (key: number) => joinCmd<void>('account_join_cancel', { key })

/**
 * Takma adı kaydeder. Hesap varsa önce imzalı profil: reddedilirse yerel ad da değişmez
 * (odada imzalı profilden farklı ad kullanılmaz). Hesap durumu bilinmiyorsa önce beklenir.
 */
export async function saveNick(nick: string): Promise<Result<void>> {
  await accountKnown()
  if (hasAccount() && nick !== account.view?.nick) {
    const r = await cmd<void>('account_set_nick', { nick })
    if (!r.ok) return r
  }
  if (nick !== settings.nick) {
    settings.nick = nick
    saveSettingsSoon()
  }
  return { ok: true, value: undefined }
}

/** Test kancası: modül durumunu sıfırlar. */
export function resetAccountForTest(): void {
  account.available = false
  account.known = false
  account.view = null
  account.toasts.length = 0
  current = null
  again = false
  lastSeq = 0
  connectChain = Promise.resolve()
  knownWaiters = []
  joinHandler = null
  joinOverride = null
}

/** Test kancası: köprü varmış gibi davranır (`call` sahte olarak verilir). Hesap durumu ilk
 * görünüm okununca bilinir. */
export function markAvailableForTest(): void {
  account.available = true
}
