// Ekran oturumunun dış dünyayla sınırı (docs/EKRAN.md §10). Oturum odanın iç durumuna ve tarayıcının
// medya nesnelerine doğrudan dokunmaz; testlerde ikisi de sahtedir. Gerçekleri E2'de bağlanır.

import type { Quality } from './budget'
import type { LinkSample } from './health'
import type { HealthReport, ScreenMessage } from './messages'

export type ProbeMessage = Extract<ScreenMessage, { type: 'screen-probe' }>

/** Oda, mesajı ya da bağlantı olayını iletmeden önce kaynağın o üyenin ŞU ANKİ bağlantı nesnesi olduğunu
 *  doğrular (`createLink` içindeki `alive`): kapanmış bir bağlantının gecikmiş olayı buraya gelmez. */
export interface RoomPort {
  /** Odada değilken 0 */
  selfId(): number
  hostId(): number
  epoch(): number
  /** Güncel üyeler (kendim hariç) */
  members(): readonly number[]
  /** Bu üyeyle ses bağlantısı şu an ayakta mı */
  linkUp(id: number): boolean
  /** Üye ekran protokolünü bildirdi mi (`state.screen`) */
  supports(id: number): boolean
  /** `false`: gönderilemedi */
  send(id: number, m: ScreenMessage): boolean
  /** Ses bağlantılarının güncel gidiş-dönüş süreleri (ms) */
  rtt(): ReadonlyMap<number, number>
}

export type Measurement =
  /** `usable`: bu bilgisayarın kaldırdığı ayarlar; `software`: ekran kartı kullanılamıyor */
  | { kind: 'ok'; mbps: number; usable: readonly Quality[]; software: boolean }
  | { kind: 'unmeasured' }
  | { kind: 'unsupported' }

export interface LinkEvents {
  onConnected(): void
  /** Kurulamadı ya da koptu */
  onFailed(): void
}

/** Bir izleyene giden görüntü bağlantısı. Kurulunca `setSending(true)` denene kadar hiçbir şey gitmez.
 *  Eşzamansız her hata (ör. `replaceTrack`) `onFailed` ile bildirilir; oturum bağlantıyı kapatır. */
export interface Outgoing {
  makeOffer(): Promise<string>
  applyAnswer(sdp: string, startKbps: number): Promise<void>
  /** Görüntü ve bilgisayar sesi birlikte açılır, birlikte kesilir. Açılınca tam kareyle başlar. */
  setSending(on: boolean): void
  sample(): LinkSample | null
  /** Hat kesilip döndü ama WebRTC'nin hız tahmini dipte kaldı: bağlantıyı yenilemek düzeltir (§5.4).
   *  `rtt`: bu izleyenle ses bağlantısının gidiş-dönüşü (ms). */
  wantsRenew(rtt: number | null): boolean
  close(): void
}

/** Yakalama ve tek kodlayıcı. */
export interface Broadcast {
  readonly codec: string
  readonly audio: boolean
  open(ev: LinkEvents): Outgoing
  /** Hata vermez. */
  setRate(factor: 1 | 0.5): void
  /** Son gönderme anı (oturumun saatiyle; 0: hemen dur). İşçi bundan sonra NE GÖRÜNTÜ NE BİLGİSAYAR SESİ
   *  verir ve bunun için ana kısma ihtiyaç duymaz: ana kısım takılsa da yetki biter. İşçinin saati ayrı
   *  bir başlangıçtan işler, çevrilmelidir. Hata vermez. */
  lease(until: number): void
  /** Bilgisayar seçilen kare hızına yetişemiyorsa ulaştığı hız (kare/sn) */
  readonly lowFps: number | null
  /** Ekran şu an hareketli mi */
  moving(): boolean
  /** Yakalama, kodlayıcı ve saklanan son kare. `onEnded` çağrılmaz. */
  stop(): void
}

export interface Incoming {
  makeAnswer(offer: string): Promise<string>
  sample(): HealthReport
  close(): void
}

export interface MediaPort {
  /** İnternet (ve ilk kullanımda donanım) testi. `signal` iptal edilince trafik hemen durur. */
  measure(o: { sid: string; targets: readonly number[]; send(id: number, m: ProbeMessage): boolean; signal: AbortSignal }): Promise<Measurement>
  /** Süren testime gelen cevap ve raporlar */
  probeReply(from: number, m: ProbeMessage): void
  /** Başkasının testi: alan taraf */
  probeReceive(from: number, m: ProbeMessage, send: (m: ProbeMessage) => boolean): void
  probeReceiveEnd(): void
  /** Seçiciyi açar; tıklamanın içinde, hiçbir `await`'ten önce çağrılır. Vazgeçilirse hata. */
  capture(q: Quality, audio: boolean, onEnded: () => void): Promise<Broadcast>
  watch(ev: LinkEvents): Incoming
}

export type Notice =
  | { kind: 'viewer-joined'; id: number }
  | { kind: 'viewer-cut'; id: number; why: 'slow' | 'decode' | 'limit' }

export interface Ctx {
  room: Omit<RoomPort, 'send'>
  media: MediaPort
  /** Ekran mesajının tek çıkışı: yalnızca güncel ve protokolü bilen üyeye gider. `false`: gönderilemedi. */
  send(id: number, m: ScreenMessage): boolean
  /** Tek yönlü ilerleyen saat (ms) */
  now(): number
  notify(n: Notice): void
  /** Beklenen bir işlem (test, seçici, bağlantı) sonuçlandı: sıra, duyuru ve görünüm hemen yenilenir. */
  changed(): void
  /** Oda sahibine istek; sahip bensem aynı kurallarla burada işlenir. Aynı çağrı içinde cevap
   *  gelebilir: çağıran, durumunu bundan ÖNCE güncellemiş olmalı. */
  toHost(m: Extract<ScreenMessage, { type: 'screen-ask' | 'screen-live' | 'screen-release' | 'screen-renew' }>): boolean
}

export const clearTry = (f: () => void): void => {
  try {
    f()
  } catch {
    /* temizlik sırasında hata akışı bozmaz */
  }
}
