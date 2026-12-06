// Windows oturum ve güç olayları (src-tauri/src/syswatch.rs) ile ağ durumu.
//
// - Ekran kilitliyken (ya da oturum etkin değilken) mikrofon kapalıdır (room.svelte.ts →
//   gateOpen). Kilit açılınca kullanıcının kendi seçimi (açık mikrofon / bas-konuş / susturma)
//   geçerli olur.
// - Kilit durumu Rust tarafında Windows'a sorularak tutulur; her olay ve `system_state`
//   cevabı bir sıra numarası taşır, eski bir sonuç yenisini ezmez.
// - Uyku başlarken görüşmeden hemen çıkılır. Uyanınca hâlâ görüşmedeysek (uyku olayı
//   işlenemediyse) görüşme yine sonlandırılır: bağlantılar artık geçersizdir.

import { log } from './log.svelte'
import { call, inTauri, on } from './platform'

export type SystemKind = 'lock' | 'unlock' | 'suspend' | 'resume' | 'shutdown'
const KINDS: readonly SystemKind[] = ['lock', 'unlock', 'suspend', 'resume', 'shutdown']

export const system = $state({
  /** Windows oturumu kilitli ya da etkin değil */
  locked: false,
  /** Ağ bağdaştırıcısı bağlı (internet erişimini garanti etmez) */
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  /** Kilit/uyku izleyicisi çalışıyor (Tauri dışında, ör. testlerde, false) */
  watching: false,
})

interface Handlers {
  suspend(): void
  resume(): void
}
let handlers: Handlers | null = null
/** Uygulanan en son durumun sıra numarası */
let lastSeq = -1

function applyLocked(locked: boolean, seq: number) {
  if (seq < lastSeq) return
  lastSeq = seq
  if (locked === system.locked) return
  system.locked = locked
  log(locked ? 'Ekran kilitlendi: mikrofon kapatıldı' : 'Ekran kilidi açıldı')
}

/** Olayı işler. `seq` yoksa (test kancası) her zaman uygulanır. */
export function handleSystemEvent(kind: SystemKind, locked?: boolean, seq?: number): void {
  const s = seq ?? lastSeq + 1
  switch (kind) {
    case 'lock':
    case 'unlock':
      applyLocked(locked ?? kind === 'lock', s)
      break
    case 'suspend':
      log('Bilgisayar uyku moduna geçiyor', 'warn')
      handlers?.suspend()
      break
    case 'shutdown':
      // Windows oturumu kapanıyor: uykudaki gibi hemen çık (diğerleri kopmayı beklemesin).
      log('Windows oturumu kapanıyor', 'warn')
      handlers?.suspend()
      break
    case 'resume':
      log('Bilgisayar uykudan uyandı')
      if (locked !== undefined) applyLocked(locked, s)
      handlers?.resume()
      break
  }
}

interface NativeState {
  locked: boolean
  seq: number
  watching: boolean
}

async function queryNative(): Promise<void> {
  if (!inTauri) return
  try {
    const st = await call<NativeState>('system_state')
    system.watching = st.watching
    applyLocked(st.locked, st.seq)
  } catch (e) {
    log(`Kilit durumu okunamadı: ${e}`, 'warn')
  }
}

/** Olay dinleyicilerini kurar. Dönen işlev kaldırır. */
export async function initSystem(h: Handlers): Promise<() => void> {
  handlers = h
  // Önce dinleyici, sonra güncel durum: arada gelen olay sıra numarasıyla ayıklanır.
  const unlisten = await on<{ kind: string; locked?: boolean; seq?: number }>('system', (p) => {
    const k = p?.kind as SystemKind
    if (KINDS.includes(k)) handleSystemEvent(k, typeof p.locked === 'boolean' ? p.locked : undefined, typeof p.seq === 'number' ? p.seq : undefined)
  })
  await queryNative()
  if (inTauri && !system.watching) log('Kilit/uyku izleyicisi çalışmıyor; ekran kilitlenince mikrofon kendiliğinden kapanmayabilir', 'warn')

  const up = () => {
    system.online = true
    log('Ağ bağlantısı geri geldi')
  }
  const down = () => {
    system.online = false
    log('Ağ bağlantısı yok', 'warn')
  }
  // Güvenlik ağı: kilit açılma olayı kaçtıysa, pencereyle etkileşimde durum Windows'a yeniden
  // sorulur (etkileşim kendi başına kilidin açıldığının kanıtı sayılmaz).
  let asking = false
  const interacted = () => {
    if (!system.locked || asking) return
    asking = true
    void queryNative().finally(() => (asking = false))
  }
  addEventListener('online', up)
  addEventListener('offline', down)
  addEventListener('pointerdown', interacted, true)
  addEventListener('keydown', interacted, true)
  return () => {
    unlisten()
    removeEventListener('online', up)
    removeEventListener('offline', down)
    removeEventListener('pointerdown', interacted, true)
    removeEventListener('keydown', interacted, true)
    handlers = null
  }
}
