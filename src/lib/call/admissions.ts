// Tek tıkla katılmada oda görüntülerinin kişi sayımı (UYELIK §6.3).
//
// Görüntü, değişikliğin olduğu anda alınır ve sırayla Rust'a gider. Arkadaş listesinden gelen
// kişi, Rust kabul edene kadar "bekleyen kabul"dür: o arada alınan görüntülerde kişi olarak
// sayılır. Görüntü kabulün kendisini (nesne olarak) tutar; kabul başarısız olursa, gönderilmeyi
// bekleyen eski görüntülerden de düşülür (gönderim anında çözülür). Böylece geçersizleşen kabul
// sonraki görüntülerde yer tutmaz ve Rust başka bir bekleyen katılmayı "oda dolu" diye bitirmez.
// Başarılı kabul, kişi listeye eklenince kesinleşmiş sayılır; önceki görüntülerde bekleyen olarak
// sayılmaya devam eder (iki kez sayılmaz, çünkü o görüntüler kişi listesinde onu içermez).
// Oda bitince bekleyen kabuller başarısız sayılır; kuyruktaki eski görüntüler de buna göre çözülür.

import type { JoinMode, RoomReport } from '../account/types'

/** Görüntünün kesinleşmiş kısmı. `people`: odadaki kişiler, ben dahil (bekleyen kabuller hariç). */
export interface Base {
  instance: number | null
  people: number
  held: number
  mode: JoinMode
}

/** Bir kabul. Sonuç, anahtarla değil bu nesneyle bildirilir: eski odanın gecikmiş sonucu aynı
 *  anahtarlı yeni bir kabule dokunamaz. */
export interface Admission {
  readonly key: number
  failed: boolean
}

export interface Snap {
  rev: number
  base: Base
  /** Görüntü alındığında Rust'ın kabulünü bekleyen denemeler. */
  pending: readonly Admission[]
}

export class Admissions {
  private pending = new Map<number, Admission>()

  /** Kabul istendi (kişi `hello` gönderdi). */
  start(key: number): Admission {
    const a: Admission = { key, failed: false }
    this.pending.set(key, a)
    return a
  }

  /** Kabulün sonucu. Başarısızsa bu kişi henüz gönderilmemiş görüntülerden de düşülür. Kabul artık
   *  bekleyen değilse (oda bitti ya da sonuç zaten geldi) etkisizdir. */
  finish(a: Admission, ok: boolean): void {
    if (this.pending.get(a.key) !== a) return
    this.pending.delete(a.key)
    if (!ok) a.failed = true
  }

  /** Kabul hâlâ bekliyor mu (oda bitmedi, sonucu gelmedi). */
  live(a: Admission): boolean {
    return this.pending.get(a.key) === a
  }

  get count(): number {
    return this.pending.size
  }

  /** Oda bitti: bekleyen kabuller başarısızdır. Sonradan gelen sonuçlar yok sayılır. */
  clear(): void {
    for (const a of this.pending.values()) a.failed = true
    this.pending.clear()
  }

  snap(rev: number, base: Base): Snap {
    return { rev, base, pending: base.instance === null ? [] : [...this.pending.values()] }
  }

  /** Gönderim anında: o ana kadar başarısız olmuş kabuller düşülür. */
  resolve(s: Snap): RoomReport {
    const extra = s.pending.filter((a) => !a.failed).length
    const people = s.base.instance === null ? 0 : s.base.people + extra
    return { rev: s.rev, instance: s.base.instance, people, held: s.base.held, mode: s.base.mode }
  }
}
