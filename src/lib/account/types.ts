// Rust köprüsünün (src-tauri/src/account/ipc.rs) arayüze verdiği biçimler. Alan adları ve
// etiketler oradaki serde tanımlarıyla birebir aynıdır; biri değişirse diğeri de değişir.

export type ServerError =
  | 'bad-request'
  | 'version'
  | 'unauthorized'
  | 'unknown-account'
  | 'account-exists'
  | 'cert-conflict'
  | 'stale-cert'
  | 'invite-invalid'
  | 'invite-expired'
  | 'invite-used'
  | 'invite-kind'
  | 'no-rights'
  | 'limit'
  | 'rate-limited'
  | 'profile'
  | 'not-friend'
  | 'internal'

export type Lock = { kind: 'temporary-data-dir' } | { kind: 'unreadable'; detail: string } | { kind: 'newer-version'; version: number }

export type AccountState = { kind: 'none' } | { kind: 'locked'; lock: Lock } | { kind: 'machine-question' } | { kind: 'ready' }

export type ReplacedReason = 'takeover' | 'key-renewed' | 'deleted'

export type Stop =
  | { kind: 'no-account' }
  | { kind: 'busy' }
  | { kind: 'replaced'; reason: ReplacedReason }
  | { kind: 'stale-cert' }
  | { kind: 'cert-conflict' }
  | { kind: 'unknown-account' }
  | { kind: 'unauthorized' }
  | { kind: 'version' }
  | { kind: 'register-failed'; error: ServerError }
  | { kind: 'profile' }
  | { kind: 'local'; detail: string }

export type Status =
  | { kind: 'off' }
  | { kind: 'connecting' }
  | { kind: 'online' }
  | { kind: 'waiting'; retryInMs: number; reason: string }
  | { kind: 'stopped'; stop: Stop }

export type Backup = { kind: 'found'; id: string; updated: number; friends: number } | { kind: 'missing' } | { kind: 'invalid'; detail: string }

export interface Person {
  account: string
  nick: string
}

export interface Friend {
  account: string
  nick: string
  /** Ad imzalı profilden geldi (yoksa koddaki önizleme). */
  verified: boolean
  confirmed: boolean
  generation: number
  mutual: boolean
  online: boolean
  room: { count: number; mode: 'open' | 'ask' } | null
  gone: boolean
  conflict: boolean
}

export interface Invite {
  id: string
  kind: 'member' | 'friend'
  expires: number
}

export interface AccountView {
  seq: number
  state: AccountState
  status: Status
  server: string | null
  account: string | null
  nick: string | null
  generation: number
  registered: boolean
  admin: boolean
  /** `null`: bilinmiyor; `'unlimited'`: yönetici; sayı: kalan üyelik daveti hakkı. */
  rights: number | 'unlimited' | null
  connect: boolean
  restorePending: boolean
  backup: Backup | null
  redeemPending: Person | null
  friends: Friend[]
  invites: Invite[]
}

export interface Draft {
  id: string
  server: string
  inviter: Person | null
  expires: number
  nick: string
  recoveryCode: string
}

export type RecoverResult = { kind: 'online' } | { kind: 'saved'; status: Status }

export type CodeKindName = 'room' | 'membership' | 'friend' | 'recovery'

export type AccountError =
  | { code: 'no-account' }
  | { code: 'account-exists' }
  | { code: 'locked'; lock: Lock }
  | { code: 'bad-code'; reason: string }
  | { code: 'wrong-kind'; kind: CodeKindName }
  | { code: 'wrong-server' }
  | { code: 'own-code' }
  | { code: 'wrong-account' }
  | { code: 'nick' }
  | { code: 'busy' }
  | { code: 'not-found' }
  | { code: 'not-connected' }
  | { code: 'unknown' }
  | { code: 'rejected'; error: ServerError }
  | { code: 'network'; detail: string }
  | { code: 'store'; detail: string }
  | { code: 'internal'; detail: string }
  | { code: 'bad-input'; detail: string }
  | { code: 'join'; reason: JoinFail }

/** Tek tıkla katılma komutlarının hataları. */
export type JoinFail = 'not-in-room' | 'no-attempt' | 'wrong-state' | 'hosting'

/** Katılma kipi (Ayarlar → Hesap). Kapalıda oda arkadaşlara gösterilmez. */
export type JoinMode = 'open' | 'ask' | 'closed'

/** Denemenin bitiş nedeni; ilk dördü oda sahibinin cevabıdır. */
export type JoinEnd =
  | 'full'
  | 'refused'
  | 'closed'
  | 'too-frequent'
  | 'cancelled'
  | 'timeout'
  | 'unreachable'
  | 'room-closed'
  | 'room-full'
  | 'friend-changed'
  | 'replaced'
  | 'failed'

/** Rust'ın katılma olayları (`key`: denemenin yerel numarası). SDP'ler günlüğe yazılmaz. */
export type JoinNotice =
  | { kind: 'join-ask'; key: number; friend: string; nick: string }
  | { kind: 'join-make-offer'; key: number; friend: string; nick: string }
  | { kind: 'join-answer'; key: number; sdp: string }
  | { kind: 'join-waiting'; key: number }
  | { kind: 'join-offer'; key: number; sdp: string }
  | { kind: 'join-ended'; key: number; role: 'host' | 'guest'; why: JoinEnd }

/** Arayüzün oda bildirimi (`account_room_report`). */
export interface RoomReport {
  rev: number
  /** Sahiplik dönemi; oda sahibi değilken `null`. */
  instance: number | null
  /** Odadaki kişiler, ben dahil. */
  people: number
  /** Kodla açılmış, kullanılmamış davetler. */
  held: number
  mode: JoinMode
}

export type Notice =
  | { kind: 'status'; status: Status }
  | { kind: 'changed' }
  | { kind: 'machine-question' }
  | { kind: 'registered' }
  | { kind: 'friend-added'; account: string; nick: string }
  | { kind: 'proof-rejected'; reason: string }
  | { kind: 'proof-unverifiable' }
  | { kind: 'cert-conflict'; account: string }
  | { kind: 'redeem-done'; inviter: string }
  | { kind: 'redeem-failed'; inviter: string; error: ServerError }
  | { kind: 'backup'; backup: Backup }
  | { kind: 'error'; message: string }
  | JoinNotice

const CODES = new Set([
  'no-account', 'account-exists', 'locked', 'bad-code', 'wrong-kind', 'wrong-server', 'own-code', 'wrong-account', 'nick', 'busy',
  'not-found', 'not-connected', 'unknown', 'rejected', 'network', 'store', 'internal', 'bad-input', 'join',
])

/** Komut hatası köprünün `ErrorDto`'su mu (Tauri'nin kendi hataları düz metindir). */
export function isAccountError(e: unknown): e is AccountError {
  return typeof e === 'object' && e !== null && CODES.has((e as { code?: unknown }).code as string)
}
