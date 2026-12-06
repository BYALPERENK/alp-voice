// Bağlantı istatistikleri: ping (RTT), aday türleri, kayıp, jitter (docs/MIMARI.md §8).

export interface LinkStats {
  /** Seçili aday çiftinin anlık RTT'si (ms). Ölçüm yoksa null — 0 gösterilmez. */
  rttMs: number | null
  localType: string | null
  remoteType: string | null
  protocol: string | null
  /** Gelen seste kayıp yüzdesi (bağlantı başından beri). */
  lossPct: number | null
  jitterMs: number | null
  /** Karşıdan gelen sesin seviyesi (0..1). */
  inLevel: number | null
  /** Bizim gönderdiğimiz sesin seviyesi (0..1). */
  outLevel: number | null
  outKbps: number | null
}

type AnyStats = Record<string, unknown> & { id: string; type: string }

let lastBytes = new WeakMap<RTCPeerConnection, { bytes: number; t: number }>()

export async function readLinkStats(pc: RTCPeerConnection): Promise<LinkStats> {
  const report = await pc.getStats()
  const all = new Map<string, AnyStats>()
  report.forEach((s: AnyStats) => all.set(s.id, s))

  let pair: AnyStats | undefined
  for (const s of all.values()) {
    if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
      pair = all.get(s.selectedCandidatePairId)
      break
    }
  }
  if (!pair) {
    for (const s of all.values()) {
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
        pair = s
        break
      }
    }
  }

  const local = pair ? all.get(pair.localCandidateId as string) : undefined
  const remote = pair ? all.get(pair.remoteCandidateId as string) : undefined
  const rtt = pair && typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null

  let lossPct: number | null = null
  let jitterMs: number | null = null
  let inLevel: number | null = null
  let outLevel: number | null = null
  let outKbps: number | null = null
  for (const s of all.values()) {
    if (s.type === 'inbound-rtp' && s.kind === 'audio') {
      const lost = Number(s.packetsLost ?? 0)
      const recv = Number(s.packetsReceived ?? 0)
      lossPct = recv + lost > 0 ? Math.round((lost / (recv + lost)) * 1000) / 10 : null
      jitterMs = typeof s.jitter === 'number' ? Math.round(s.jitter * 1000) : null
      inLevel = typeof s.audioLevel === 'number' ? s.audioLevel : null
    }
    if (s.type === 'media-source' && s.kind === 'audio') {
      outLevel = typeof s.audioLevel === 'number' ? s.audioLevel : null
    }
    if (s.type === 'outbound-rtp' && s.kind === 'audio') {
      const bytes = Number(s.bytesSent ?? 0)
      const t = Number(s.timestamp ?? performance.now())
      const prev = lastBytes.get(pc)
      if (prev && t > prev.t) outKbps = Math.round(((bytes - prev.bytes) * 8) / (t - prev.t))
      lastBytes.set(pc, { bytes, t })
    }
  }

  return {
    rttMs: rtt,
    localType: (local?.candidateType as string) ?? null,
    remoteType: (remote?.candidateType as string) ?? null,
    protocol: (local?.protocol as string) ?? null,
    lossPct,
    jitterMs,
    inLevel,
    outLevel,
    outKbps,
  }
}

export function pingColor(ms: number | null): 'green' | 'yellow' | 'red' | 'none' {
  if (ms === null) return 'none'
  if (ms < 80) return 'green'
  if (ms <= 150) return 'yellow'
  return 'red'
}

export function resetStats(): void {
  lastBytes = new WeakMap()
}
