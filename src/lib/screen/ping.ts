// Ses bağlantılarının gidiş-dönüş süresi, saniyede dört kez (docs/EKRAN.md §5.5). Tarayıcının kendi
// ölçümü ~2,7 sn'de bir yenilenir (ölçüldü): bir izleyenin sesi bozduğunu 1 sn içinde görmeye yetmez.
// Yalnızca paylaşan, paylaşım sürerken sorar.

const EVERY_MS = 250
const KEEP_MS = 1_500
/** Hiç cevap vermemiş üye bundan önce bildirilmez. */
const SILENT_MS = 750
const PENDING_MAX = 40

export class Pinger {
  private n = 0
  private at = -Infinity
  private readonly links = new Map<number, { pending: Map<number, number>; got: { at: number; ms: number }[] }>()

  /** Zamanı geldiyse sorulacak numara. */
  next(now: number): number | null {
    if (now - this.at < EVERY_MS) return null
    this.at = now
    return ++this.n
  }

  asked(id: number, n: number, now: number): void {
    let l = this.links.get(id)
    if (!l) this.links.set(id, (l = { pending: new Map(), got: [] }))
    l.pending.set(n, now)
    if (l.pending.size > PENDING_MAX) l.pending.delete(l.pending.keys().next().value!)
  }

  answered(id: number, n: number, now: number): void {
    const l = this.links.get(id)
    const at = l?.pending.get(n)
    if (!l || at === undefined) return
    // Sonraki sorunun cevabı geldiyse öncekiler hattın değil, gönderilemeyen cevabın sorunudur.
    for (const k of [...l.pending.keys()]) if (k <= n) l.pending.delete(k)
    l.got.push({ at: now, ms: now - at })
  }

  gone(id: number): void {
    this.links.delete(id)
  }

  clear(): void {
    this.links.clear()
    this.at = -Infinity
  }

  /** Üye → ms. Son üç cevabın ortancası: tek sıçrama yükselme sayılmaz, kalıcı artış yarım saniyede
   *  görünür. En eski cevapsız sorunun yaşı bunu aşıyorsa o: tıkanan hat hemen belli olsun. */
  rtt(now: number): Map<number, number> {
    const out = new Map<number, number>()
    for (const [id, l] of this.links) {
      l.got = l.got.filter((g) => now - g.at < KEEP_MS)
      const ms = l.got.slice(-3).map((g) => g.ms).sort((a, b) => a - b)[Math.min(l.got.length, 3) >> 1] ?? 0
      const age = l.pending.size > 0 ? now - Math.min(...l.pending.values()) : 0
      if (l.got.length > 0 || age >= SILENT_MS) out.set(id, Math.max(ms, age))
    }
    return out
  }
}
