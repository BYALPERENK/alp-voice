// ICE yardımcıları: STUN ayarı, toplamayı bekleme, NAT ön teşhisi (docs/MIMARI.md §5.1, §5.3).

export const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
]

/**
 * Kullanılacak STUN sunucuları. Yalnızca geliştirmede, otomatik testler (aynı bilgisayarda
 * yerel adreslerle) STUN'u kapatabilir: `window.__ALP_E2E__ = { noStun: true }`.
 */
export function iceServers(): RTCIceServer[] {
  if (import.meta.env.DEV && (globalThis as { __ALP_E2E__?: { noStun?: boolean } }).__ALP_E2E__?.noStun) return []
  return STUN_SERVERS
}

export const GATHER_TIMEOUT_MS = 10_000

export interface GatheredCandidate {
  type: string // host | srflx | prflx | relay
  protocol: string
  address: string
  port: number
  relatedAddress: string | null
  relatedPort: number | null
  /** srflx için adayı üreten STUN sunucusu (Chromium bildirir). */
  url: string | null
}

export interface GatherResult {
  complete: boolean
  ms: number
}

export interface StunError {
  url: string
  code: number
  /** Hatanın ait olduğu yerel adresin ailesi; bilinmiyorsa `null` */
  family: 4 | 6 | null
}

/** Toplanan adayları (ve STUN hatalarını) biriktirir. */
export function collectCandidates(pc: RTCPeerConnection, sink: GatheredCandidate[], errors?: StunError[]): void {
  pc.addEventListener('icecandidateerror', (ev: Event) => {
    const e = ev as RTCPeerConnectionIceErrorEvent
    if (!errors || !e.url?.startsWith('stun:')) return
    errors.push({ url: e.url, code: e.errorCode, family: family(e.address) })
  })
  pc.addEventListener('icecandidate', (ev: RTCPeerConnectionIceEvent) => {
    const c = ev.candidate
    if (!c || !c.candidate) return
    sink.push({
      type: c.type ?? '?',
      protocol: c.protocol ?? '?',
      address: c.address ?? '',
      port: c.port ?? 0,
      relatedAddress: c.relatedAddress ?? null,
      relatedPort: c.relatedPort ?? null,
      url: (ev as RTCPeerConnectionIceEvent & { url?: string | null }).url ?? null,
    })
  })
}

export function waitForGatheringComplete(pc: RTCPeerConnection, timeoutMs = GATHER_TIMEOUT_MS): Promise<GatherResult> {
  const start = performance.now()
  if (pc.iceGatheringState === 'complete') return Promise.resolve({ complete: true, ms: 0 })
  return new Promise((resolve) => {
    const done = (complete: boolean) => {
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve({ complete, ms: Math.round(performance.now() - start) })
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done(true)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

export type NatVerdict = 'ok' | 'no-srflx' | 'symmetric' | 'unknown'

export interface CandidateSummary {
  counts: Record<string, number>
  mdns: number
  ipv6: number
  verdict: NatVerdict
  /** Dış adreslerin ailelere göre sayısı, ör. "IPv4 1, IPv6 1" */
  families: string
  /** Toplama sırasında hata veren STUN denemesi sayısı */
  stunErrors: number
  /** Teşhisin dayanağı (insan okunur). */
  detail: string
}

/**
 * Basit NAT ön teşhisi:
 * - Hiç srflx yoksa STUN'a ulaşılamamış ya da UDP engelli.
 * - Aynı yerel taban iki STUN sunucusuna farklı dış portla görünüyorsa simetrik NAT. Taban ve
 *   sunucu adı yalnızca bazı Chromium sürümlerinde bildirilir.
 * - WebView2 158 tabanı gizler (`rport 0`) ve sunucu adını vermez; aynı dış adresi bildiren
 *   sunucuların adaylarını da tek adayda birleştirir. Bu durumda: her adres ailesinde tek dış
 *   adres varsa ve hiçbir STUN sunucusu hata vermediyse sunucular aynı adresi görmüştür ("ok").
 *   Bir ailede birden fazla dış port simetrik NAT'ı da birden fazla ağ bağdaştırıcısını da
 *   gösterebilir; bu yüzden "unknown" denir.
 */
export function summarizeCandidates(cands: GatheredCandidate[], stunErrors: StunError[] = [], servers = STUN_SERVERS.length): CandidateSummary {
  const counts: Record<string, number> = {}
  let mdns = 0
  let ipv6 = 0
  for (const c of cands) {
    counts[c.type] = (counts[c.type] ?? 0) + 1
    if (c.address.endsWith('.local')) mdns++
    if (c.address.includes(':')) ipv6++
  }

  const srflx = cands.filter((c) => c.type === 'srflx' && c.protocol === 'udp')
  const byFamily = new Map<4 | 6, Set<string>>()
  for (const c of srflx) {
    const f = family(c.address) ?? 4
    if (!byFamily.has(f)) byFamily.set(f, new Set())
    byFamily.get(f)!.add(`${c.address}:${c.port}`)
  }
  const families = [...byFamily].map(([f, s]) => `IPv${f} ${s.size}`).join(', ') || 'yok'
  const relevantErrors = stunErrors.filter((e) => e.family === null || byFamily.has(e.family)).length
  const base = { counts, mdns, ipv6, families, stunErrors: stunErrors.length }

  if (srflx.length === 0) {
    return { ...base, verdict: 'no-srflx', detail: 'Dış adres (srflx) bulunamadı' }
  }

  // Taban ve sunucu adı bildirildiyse: hangi sunucu hangi dış portu gördü.
  const byBase = new Map<string, Map<string, string>>()
  for (const c of srflx) {
    if (!c.relatedPort || !c.url) continue
    const key = `${c.relatedAddress}:${c.relatedPort}`
    if (!byBase.has(key)) byBase.set(key, new Map())
    byBase.get(key)!.set(c.url, `${c.address}:${c.port}`)
  }
  for (const [key, seen] of byBase) {
    if (seen.size >= 2) {
      if (new Set(seen.values()).size > 1) {
        return { ...base, verdict: 'symmetric', detail: `${key} → ${[...seen].map(([s, m]) => `${s} ${m}`).join(' | ')}` }
      }
      return { ...base, verdict: 'ok', detail: 'İki STUN sunucusu aynı dış adresi gördü' }
    }
  }

  // Taban gizli: tarayıcı aynı dış adresi tek adayda birleştirir.
  const multi = [...byFamily].find(([, s]) => s.size > 1)
  if (multi) {
    return { ...base, verdict: 'unknown', detail: `IPv${multi[0]} için ${multi[1].size} farklı dış adres: simetrik NAT ya da birden fazla ağ bağdaştırıcısı` }
  }
  if (servers >= 2 && relevantErrors === 0) {
    return { ...base, verdict: 'ok', detail: 'STUN sunucuları aynı dış adresi bildirdi' }
  }
  return { ...base, verdict: 'unknown', detail: 'STUN sunucularından biri cevap vermedi; karşılaştırılamadı' }
}

/** Adresin ailesi; mDNS adı ya da boş adres için `null`. */
export function family(address: string | null | undefined): 4 | 6 | null {
  if (!address || address.endsWith('.local')) return null
  return address.includes(':') ? 6 : 4
}
