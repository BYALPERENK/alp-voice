// Davet/cevap kodu: ALPV1.<base64url(deflate-raw(JSON))>.<CRC32>
// Bkz. docs/MIMARI.md §5.2.
//
// Bu modül saf TypeScript'tir (DOM'a bağlı değil); birim testleri Node'da çalışır.
// Yapıştırılan her kod güvenilmeyen girdidir: boyut sınırları açma SIRASINDA uygulanır,
// içerik şema doğrulamasından geçmeden kullanılmaz.

import { crc32Hex } from './crc32'

export const CODE_PREFIX = 'ALPV1'
export const PROTOCOL_VERSION = 1
/** Temizlenmiş kodun en fazla uzunluğu (karakter). */
export const MAX_CODE_CHARS = 32 * 1024
/** Yapıştırılan ham metnin (temizlenmeden önce) en fazla uzunluğu. */
export const MAX_PASTE_CHARS = 4 * MAX_CODE_CHARS
/** Açılmış JSON'un en fazla boyutu (bayt). */
export const MAX_JSON_BYTES = 64 * 1024
export const MAX_SDP_CHARS = 60 * 1024
export const MAX_NICK_CHARS = 32
/** Davet süresi (hedef; R4 gecikme testine göre kısaltılabilir). */
export const INVITE_TTL_MS = 10 * 60 * 1000

export type InviteKind = 'offer' | 'answer'

export interface InvitePayload {
  v: typeof PROTOCOL_VERSION
  t: InviteKind
  /** Davetin rastgele kimliği (128 bit, 32 onaltılık karakter). Cevap aynı kimliği taşır. */
  id: string
  /** Son geçerlilik zamanı (Unix ms, daveti oluşturanın saatine göre). */
  exp: number
  nick: string
  sdp: string
}

export type InviteErrorCode =
  | 'empty'
  | 'too-large'
  | 'format'
  | 'prefix'
  | 'membership-code'
  | 'friend-code'
  | 'recovery-code'
  | 'version'
  | 'checksum'
  | 'corrupt'
  | 'schema'

const MESSAGES: Record<InviteErrorCode, string> = {
  empty: 'Kod boş.',
  'too-large': 'Bu kod desteklenmeyecek kadar büyük.',
  format: 'Kod eksik ya da biçimi bozuk. Tamamını kopyaladığından emin ol.',
  prefix: 'Bu bir alp voice kodu değil.',
  // Üyelik kodları (docs/UYELIK.md §4.1): oda kutusuna yapıştırılırsa doğru yer söylenir.
  'membership-code': 'Bu bir üyelik daveti, oda kodu değil. Üyelik kenar çubuğundaki "Arkadaşlar" bölümünden yapılır.',
  'friend-code': 'Bu bir arkadaş kodu, oda kodu değil. Kenar çubuğundaki "Arkadaş ekle" ekranına yapıştır.',
  'recovery-code': 'Bu bir kurtarma kodu, oda kodu değil. Kimseyle paylaşma.',
  version: 'Bu kod uygulamanın farklı bir sürümüyle üretilmiş. İki taraf da aynı sürümü kullanmalı.',
  checksum: 'Kod kopyalanırken bozulmuş. Tamamını yeniden kopyala.',
  corrupt: 'Kod okunamadı (içerik bozuk).',
  schema: 'Kodun içeriği geçersiz.',
}

export class InviteError extends Error {
  readonly code: InviteErrorCode
  /** Teknik ayrıntı (yalnızca günlüğe; kullanıcıya gösterilen metne girmez) */
  readonly detail: string
  constructor(code: InviteErrorCode, detail = '') {
    super(MESSAGES[code])
    this.code = code
    this.detail = detail
    this.name = 'InviteError'
  }
}

// Boşluklar, satır sonları, yumuşak tire, sıfır genişlikli ve yön (bidi) karakterleri.
// Mesajlaşma uygulamaları kopyalarken bunları ekleyebilir.
const INVISIBLE = /[\s­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g

export function cleanPastedCode(text: string): string {
  return text.replace(INVISIBLE, '')
}

/**
 * Takma adı temizler: kontrol/biçim (bidi, sıfır genişlik) karakterleri atılır, boşluklar sadeleşir, uzunluk sınırlanır.
 * Kesmeden sonra sondaki boşluk da kırpılır. Rust tarafı (protocol/src/nick.rs) aynı kuralı uygular; ikisi birlikte değişir.
 */
export function sanitizeNick(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return Array.from(cleaned).slice(0, MAX_NICK_CHARS).join('').trimEnd()
}

export function newInviteId(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

// ---------- base64url ----------

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(s: string): Uint8Array {
  if (s.length === 0 || !/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) {
    throw new InviteError('format', 'base64')
  }
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  let bin: string
  try {
    bin = atob(b64)
  } catch {
    throw new InviteError('format', 'base64')
  }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// ---------- sıkıştırma ----------

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Açarken boyut sınırını akış sırasında uygular (sıkıştırma bombasına karşı). */
async function inflateRawLimited(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  // Yazma hataları okuyucu tarafında da görünür; burada yutulur ki işlenmemiş ret kalmasın.
  const writing = writer
    .write(data as BufferSource)
    .then(() => writer.close())
    .catch(() => undefined)
  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new InviteError('too-large', 'açılmış boyut')
      }
      chunks.push(value)
    }
  } catch (e) {
    if (e instanceof InviteError) throw e
    throw new InviteError('corrupt', 'sıkıştırma')
  } finally {
    await writing
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

// ---------- şema ----------

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

/** Güvenilmeyen nesneyi doğrular; yalnızca bilinen alanlardan yeni bir nesne döndürür. */
export function validatePayload(x: unknown): InvitePayload {
  if (!isPlainObject(x)) throw new InviteError('schema', 'nesne değil')
  if (x.v !== PROTOCOL_VERSION) throw new InviteError('version')
  if (x.t !== 'offer' && x.t !== 'answer') throw new InviteError('schema', 't')
  if (typeof x.id !== 'string' || !/^[0-9a-f]{32}$/.test(x.id)) throw new InviteError('schema', 'id')
  if (typeof x.exp !== 'number' || !Number.isSafeInteger(x.exp) || x.exp <= 0) {
    throw new InviteError('schema', 'exp')
  }
  if (typeof x.nick !== 'string' || x.nick.length > MAX_NICK_CHARS * 4) {
    throw new InviteError('schema', 'nick')
  }
  if (typeof x.sdp !== 'string' || x.sdp.length > MAX_SDP_CHARS || !x.sdp.startsWith('v=0')) {
    throw new InviteError('schema', 'sdp')
  }
  return { v: PROTOCOL_VERSION, t: x.t, id: x.id, exp: x.exp, nick: sanitizeNick(x.nick), sdp: x.sdp }
}

// ---------- dışa açık ----------

const ascii = (s: string) => new TextEncoder().encode(s)

export async function encodeInvite(p: InvitePayload): Promise<string> {
  const safe = validatePayload(p)
  const json = new TextEncoder().encode(JSON.stringify(safe))
  if (json.byteLength > MAX_JSON_BYTES) throw new InviteError('too-large', 'json')
  const data = bytesToBase64Url(await deflateRaw(json))
  const code = `${CODE_PREFIX}.${data}.${crc32Hex(ascii(data))}`
  if (code.length > MAX_CODE_CHARS) throw new InviteError('too-large', 'kod')
  return code
}

export async function decodeInvite(text: string): Promise<InvitePayload> {
  if (text.length > MAX_PASTE_CHARS) throw new InviteError('too-large', 'yapıştırılan metin')
  const code = cleanPastedCode(text)
  if (code.length === 0) throw new InviteError('empty')
  if (code.length > MAX_CODE_CHARS) throw new InviteError('too-large', 'kod')

  // Önek kurtarma kodundaki gibi nokta içeren adreslerden önce bakılır.
  if (/^ALPU\d*(\.|$)/i.test(code)) throw new InviteError('membership-code')
  if (/^ALPA\d*(\.|$)/i.test(code)) throw new InviteError('friend-code')
  if (/^ALPK\d*(\.|$)/i.test(code)) throw new InviteError('recovery-code')
  const parts = code.split('.')
  if (parts.length !== 3) {
    if (!/^ALPV/i.test(code)) throw new InviteError('prefix')
    throw new InviteError('format', 'parça sayısı')
  }
  const [prefix, data, sum] = parts
  if (prefix.toUpperCase() !== CODE_PREFIX) {
    if (/^ALPV\d+$/i.test(prefix)) throw new InviteError('version')
    throw new InviteError('prefix')
  }
  if (!/^[0-9a-fA-F]{8}$/.test(sum)) throw new InviteError('format', 'kontrol toplamı')
  if (crc32Hex(ascii(data)) !== sum.toLowerCase()) throw new InviteError('checksum')

  const json = await inflateRawLimited(base64UrlToBytes(data), MAX_JSON_BYTES)
  let obj: unknown
  try {
    obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json))
  } catch {
    throw new InviteError('corrupt', 'json')
  }
  return validatePayload(obj)
}

export function isExpired(p: Pick<InvitePayload, 'exp'>, now = Date.now()): boolean {
  return now > p.exp
}
