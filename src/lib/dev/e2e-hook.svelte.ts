// YALNIZCA GELİŞTİRME: otomatik uçtan uca testlerin (e2e/) uygulamanın durumunu okuyabilmesi
// için küçük bir kanca. main.ts bunu yalnızca `import.meta.env.DEV` iken yükler; sürüm
// derlemesine (exe) girmez.

import { handleNotice, setJoinOverride } from '../account/account.svelte'
import type { JoinNotice } from '../account/types'
import { createRoom, debugAudio, debugBreakNoise, joinFriend, micStats, room } from '../call/room.svelte'
import { logs } from '../log.svelte'
import { NOISE_MODES, settings, type NoiseMode } from '../settings.svelte'
import { screenShare } from '../screen/screen.svelte'
import { handleSystemEvent, system, type SystemKind } from '../system.svelte'

/** Uygulamanın açtığı tüm mikrofon parçaları (kapatılmayan parça kalıyor mu, testler için). */
const tracks: MediaStreamTrack[] = []
/** Uygulamanın açtığı tüm WebRTC bağlantıları */
const pcs: RTCPeerConnection[] = []

export function install(): void {
  // Test başlangıç ayarı: gürültü bastırma modu (tarayıcıda ayar dosyası yok).
  const f = (globalThis as { __ALP_E2E__?: { noise?: string; mode?: string; vadDb?: number; fakeJoin?: boolean } }).__ALP_E2E__
  // Tek tıkla katılma testleri: katılma komutları Rust yerine testin verdiği işleve gider.
  if (f?.fakeJoin) {
    setJoinOverride((name, args) => (window as unknown as { __alpJoinCmd: (n: string, a: unknown) => Promise<unknown> }).__alpJoinCmd(name, args ?? {}))
  }
  if (f?.noise && NOISE_MODES.includes(f.noise as NoiseMode)) settings.noise = f.noise as NoiseMode
  if (f?.mode === 'open' || f?.mode === 'vad' || f?.mode === 'ptt') settings.mode = f.mode
  if (typeof f?.vadDb === 'number') settings.vad.thresholdDb = f.vadDb
  const md = navigator.mediaDevices
  if (md?.getUserMedia) {
    const orig = md.getUserMedia.bind(md)
    md.getUserMedia = async (c?: MediaStreamConstraints) => {
      const s = await orig(c)
      tracks.push(...s.getTracks())
      return s
    }
  }
  // Bağlantılar: testler codec ve bit hızını doğrudan getStats ile ölçebilsin.
  const Pc = window.RTCPeerConnection
  if (Pc) {
    window.RTCPeerConnection = class extends Pc {
      constructor(c?: RTCConfiguration) {
        super(c)
        pcs.push(this)
      }
    }
  }
  ;(window as unknown as { __alp: unknown }).__alp = {
    /** Hâlâ canlı (durdurulmamış) mikrofon parçası sayısı */
    liveTracks: () => tracks.filter((t) => t.readyState === 'live').length,
    /** Açık (kapatılmamış) bağlantılar */
    pcs: () => pcs.filter((p) => p.connectionState !== 'closed'),
    snapshot: () => $state.snapshot(room),
    /** Ekran paylaşımının görünümü */
    screen: () => ({ ...$state.snapshot(screenShare.view), audioNote: screenShare.audioNote, hasStream: screenShare.stream !== null }),
    audio: () => debugAudio(),
    mic: () => micStats(),
    breakNoise: () => debugBreakNoise(),
    logs: () => $state.snapshot(logs),
    /** Windows kilit/uyku olayının taklidi (Rust tarafındaki syswatch yerine) */
    system: (kind: SystemKind) => handleSystemEvent(kind),
    systemState: () => $state.snapshot(system),
    /** Tek tıkla katılma: Rust olayını taklit eder; oda kurar; arkadaşa katılır. */
    joinNotice: (n: JoinNotice) => handleNotice(n),
    createRoom: () => createRoom(),
    joinFriend: (id: string, nick: string) => joinFriend(id, nick),
  }
}
