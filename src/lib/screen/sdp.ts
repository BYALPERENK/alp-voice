// Ekran paylaşımının SDP denetimi ve düzenlemesi (docs/EKRAN.md §3.4, §4.2). Sesinki (`rtc/sdp.ts`)
// ayrıdır ve görüntüyü reddetmeyi sürdürür. Buradaki denetimler dardır: iki ucu da biz kurduğumuz için
// yalnızca kendi ürettiğimiz biçim kabul edilir.

import { MAX_REMOTE_CANDIDATES, MAX_SDP_LINES, MAX_SDP_LINE_CHARS, SdpError } from '../rtc/sdp'

interface Section {
  media: string
  port: string
  proto: string
  formats: string[]
  lines: string[]
}

/** Ortak denetim: satır biçimi, uzunluklar, aday sayısı ve zorunlu güvenlik alanları. */
function parse(sdp: string): { session: string[]; sections: Section[] } {
  const lines = sdp.split(/\r?\n/).filter((l) => l.length > 0)
  if (lines[0] !== 'v=0') throw new SdpError('başlık')
  if (lines.length > MAX_SDP_LINES) throw new SdpError('çok uzun')
  const session: string[] = []
  const sections: Section[] = []
  for (const line of lines) {
    if (line.length > MAX_SDP_LINE_CHARS) throw new SdpError('satır çok uzun')
    if (!/^[a-z]=/.test(line)) throw new SdpError('satır biçimi')
    if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(line)) throw new SdpError('kontrol karakteri')
    if (line.startsWith('m=')) {
      const [media, port, proto, ...formats] = line.slice(2).split(' ')
      if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new SdpError('port')
      sections.push({ media, port, proto: proto ?? '', formats, lines: [] })
    } else (sections.at(-1)?.lines ?? session).push(line)
  }
  const has = (re: RegExp) => lines.some((l) => re.test(l))
  if (lines.filter((l) => l.startsWith('a=candidate:')).length > MAX_REMOTE_CANDIDATES) throw new SdpError('çok fazla ağ adresi')
  if (!has(/^a=fingerprint:sha-(256|384|512) [0-9A-Fa-f:]+$/)) throw new SdpError('şifreleme parmak izi yok')
  if (!has(/^a=ice-ufrag:/) || !has(/^a=ice-pwd:/)) throw new SdpError('ICE kimlik bilgisi yok')
  if (!has(/^a=setup:(actpass|active|passive)$/)) throw new SdpError('DTLS rolü yok')
  return { session, sections }
}

const DIRECTION = /^a=(sendrecv|sendonly|recvonly|inactive)$/

/** Bölümün her biçimi bilinen bir kodlamaya bağlı mı; kodlama adlarını (küçük harf) verir. */
function codecs(s: Section): Map<string, string> {
  const out = new Map<string, string>()
  for (const l of s.lines) {
    const m = /^a=rtpmap:(\d+) ([^/ ]+)\//.exec(l)
    if (!m) continue
    if (out.has(m[1])) throw new SdpError('yinelenen biçim')
    out.set(m[1], m[2].toLowerCase())
  }
  if (s.formats.length === 0 || out.size !== s.formats.length || new Set(s.formats).size !== out.size || s.formats.some((f) => !out.has(f))) throw new SdpError('tanımsız biçim')
  return out
}

/** Biçimin tek `a=fmtp` satırındaki, tam bir kez geçen parametre. */
function param(s: Section, format: string, name: string): string | null {
  const head = `a=fmtp:${format} `
  const lines = s.lines.filter((l) => l.startsWith(head))
  if (lines.length !== 1) return null
  const found = lines[0].slice(head.length).split(';').map((p) => p.trim().split('=')).filter(([k]) => k.toLowerCase() === name)
  return found.length === 1 && found[0].length === 2 ? found[0][1] : null
}

/** High (`64`) ya da Main (`4d`). Baseline (`42`) hiç kabul edilmez: kodlamayı işlemciye düşürür. */
const PROFILE = /^(64|4d)[0-9a-f]{4}$/i

export interface ScreenSdp {
  audio: boolean
}

/** Görüntü bağlantısının SDP'si: tek video (yalnızca H.264 High/Main), en çok bir ses (yalnızca Opus),
 *  başka bölüm yok, tek yönlü. */
export function checkScreenSdp(sdp: string, kind: 'offer' | 'answer'): ScreenSdp {
  const { session, sections } = parse(sdp)
  const count = (m: string) => sections.filter((s) => s.media === m).length
  if (sections.some((s) => s.media !== 'video' && s.media !== 'audio')) throw new SdpError('desteklenmeyen medya')
  if (count('video') !== 1) throw new SdpError('görüntü bölümü sayısı')
  if (count('audio') > 1) throw new SdpError('ses bölümü sayısı')
  if (session.some((l) => DIRECTION.test(l))) throw new SdpError('yön')
  if (sections.some((s) => s.proto !== 'UDP/TLS/RTP/SAVPF')) throw new SdpError('taşıma')
  const want = kind === 'offer' ? 'a=sendonly' : 'a=recvonly'
  for (const s of sections) {
    if (Number(s.port) === 0) throw new SdpError(`${s.media === 'video' ? 'görüntü' : 'ses'} reddedilmiş`)
    const dir = s.lines.filter((l) => DIRECTION.test(l))
    if (dir.length !== 1 || dir[0] !== want) throw new SdpError('yön')
    if (s.lines.some((l) => /^a=(simulcast:|rid:|ssrc-group:SIM)/.test(l))) throw new SdpError('çoklu kodlama')
    const names = codecs(s)
    if (s.media === 'audio') {
      if (s.formats.some((f) => names.get(f) !== 'opus')) throw new SdpError('ses biçimi')
      continue
    }
    const h264 = s.formats.filter((f) => names.get(f) === 'h264')
    if (h264.length === 0 || s.formats.some((f) => names.get(f) !== 'h264' && names.get(f) !== 'rtx')) throw new SdpError('görüntü biçimi')
    for (const f of h264) {
      if (!PROFILE.test(param(s, f, 'profile-level-id') ?? '')) throw new SdpError('görüntü profili')
    }
    if (s.formats.some((f) => names.get(f) === 'rtx' && !h264.includes(param(s, f, 'apt') ?? ''))) throw new SdpError('yeniden gönderme biçimi')
  }
  return { audio: count('audio') === 1 }
}

/** İnternet testinin geçici bağlantısı: yalnızca bir veri kanalı bölümü. */
export function checkProbeSdp(sdp: string): void {
  const { sections } = parse(sdp)
  if (sections.length !== 1 || sections[0].media !== 'application') throw new SdpError('yalnızca veri kanalı olmalı')
  const { port, proto, formats } = sections[0]
  if (Number(port) === 0 || proto !== 'UDP/DTLS/SCTP' || formats.join() !== 'webrtc-datachannel') throw new SdpError('veri kanalı')
}

/** İzleyenin kendi cevabına: bilgisayar sesi stereo ve 128 kbps gelsin (Opus varsayılanı tek kanaldır). */
export function withStereo(answer: string): string {
  return answer.replace(/^m=audio [^]*?(?=^m=|(?![^]))/m, (section) => {
    const pt = /^a=rtpmap:(\d+) opus\//im.exec(section)?.[1]
    if (!pt) return section
    const extra = 'stereo=1;maxaveragebitrate=128000'
    const line = new RegExp(`^(a=fmtp:${pt} [^\\r\\n]*)`, 'm')
    return line.test(section) ? section.replace(line, `$1;${extra}`) : section.replace(new RegExp(`^(a=rtpmap:${pt} [^\\r\\n]*)`, 'm'), `$1\r\na=fmtp:${pt} ${extra}`)
  })
}

/**
 * Cevaba, uygulanmadan önce başlangıç hızını yazar (Chromium'a özgü): yoksa sonradan gelen izleyen
 * 5–10 sn takılır. Denetlenmiş (`checkScreenSdp`) cevap verilmelidir. `x-google-min-bitrate` bilerek yazılmaz: dar hatta sesi bozar; karşıdan gelirse silinir.
 */
export function withStartBitrate(answer: string, kbps: number): string {
  const v = Math.round(kbps)
  if (!Number.isFinite(v) || v < 100 || v > 100_000) throw new Error('Başlangıç hızı aralık dışında.')
  // Yalnızca görüntü bölümü: biçim numarası ses bölümünde başka bir şey olabilir.
  return answer.replace(/^m=video [^]*?(?=^m=|(?![^]))/m, (section) => {
    const h264 = new Set([...section.matchAll(/^a=rtpmap:(\d+) H264\//gim)].map((m) => m[1]))
    return section.replace(/^a=fmtp:(\d+) ([^\r\n]*)/gm, (line, pt: string, params: string) => {
      if (!h264.has(pt)) return line
      const own = params.split(';').filter((p) => !/^\s*x-google-/i.test(p))
      return `a=fmtp:${pt} ${[...own, `x-google-start-bitrate=${v}`].join(';')}`
    })
  })
}
