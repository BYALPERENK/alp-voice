// Mikrofon zinciri (docs/MIMARI.md §7.1, §7.4):
//   getUserMedia (AEC/AGC, seçime göre yerleşik NS) → [AudioWorklet: yapay zekâ (GTCRN)] → gönderilen parça
// Yapay zekâ modülü seçili değilse ses doğrudan gönderilir (ek gecikme yok).
// Modül kurulamazsa ya da görüşme sırasında bozulursa yerleşik gürültü bastırmaya dönülür;
// görüşme mikrofonsuz kalmaz.

import gtcrnWasmUrl from '@sapphi-red/web-noise-suppressor/gtcrn.wasm?url'
import { errText, log } from '../log.svelte'
import type { NoiseMode } from '../settings.svelte'
import { PRE_MS, type GateOptions } from './worklet/gate'
import type { DenoiserKind, ProcessorCommand, ProcessorMessage, ProcessorOptions } from './worklet/mic-processor'
import workletUrl from './worklet/mic-processor.ts?worker&url'

/** Ses işleme katmanının kurulması için en uzun bekleme */
const SETUP_TIMEOUT_MS = 5_000
/** Durmuş ses bağlamını yeniden başlatma denemeleri (uyku/uyanma sonrası ses sistemi geç gelebilir) */
const RESUME_RETRIES_MS = [0, 500, 1_000, 2_000]

export interface MicStats {
  /** Zincirde gerçekten çalışan gürültü bastırma */
  mode: NoiseMode
  /** Seçilen mod (yedeğe dönüldüyse farklıdır) */
  wanted: NoiseMode
  /** İşlenen blok sayısı (toplam) */
  blocks: number
  budgetMs: number
  /** En uzun blok (ms; ses iş parçacığında zamanlayıcı ms çözünürlüğünde, kaba değer) */
  maxMs: number
  /** Ses için ayrılan süreyi aşan blok */
  over: number
  /** Çıkışa verilecek işlenmiş ses yetişmedi (sessizlik eklendi) */
  underruns: number
  /** Son dönemin ortalama konuşma olasılığı */
  vad: number
  timer: string
  /** Zincirin eklediği algoritmik gecikme (ms) */
  latencyMs: number
}

export const MODEL_NAMES: Record<DenoiserKind, string> = { gtcrn: 'GTCRN' }
const WASM_URLS: Record<DenoiserKind, string> = { gtcrn: gtcrnWasmUrl }
/** Zincirin eklediği algoritmik gecikme (ms): çerçeve toplama + modelin kendi gecikmesi */
const MODEL_LATENCY_MS: Record<DenoiserKind, number> = { gtcrn: 32 }

/** Yapay zekâ modunda çalışan model (kullanıcıyla dinleme testiyle seçildi, 2026-12-06). */
export const AI_MODEL: DenoiserKind = 'gtcrn'
/** Moda karşılık gelen model; yapay zekâ değilse yok */
const modelOf = (m: NoiseMode): DenoiserKind | null => (m === 'ai' ? AI_MODEL : null)

const modules: Partial<Record<DenoiserKind, Promise<WebAssembly.Module>>> = {}
/** Bu oturumda görüşme sırasında bozulan modeller yeniden denenmez (yedek kullanılır). */
const broken: Partial<Record<DenoiserKind, string>> = {}
/** Modelsiz ses işleme katmanı (yalnızca ses algılama) bozulduysa sebebi */
let workletBroken = ''

/** Kullanıcı modu kendisi yeniden seçti: bozuk sayılan modeller yeniden denenebilir. */
export function resetNoiseFailures(): void {
  for (const k of Object.keys(broken) as DenoiserKind[]) delete broken[k]
  workletBroken = ''
}

/** Modelin WASM'ını derler (önbellekli). Dinleme testi de kullanır. */
export function loadModel(kind: DenoiserKind): Promise<WebAssembly.Module> {
  const p = (modules[kind] ??= (async () => {
    if (import.meta.env.DEV && (globalThis as { __ALP_E2E__?: { breakModel?: boolean } }).__ALP_E2E__?.breakModel) {
      throw new Error(`test: ${MODEL_NAMES[kind]} bozuk`)
    }
    const r = await fetch(WASM_URLS[kind])
    if (!r.ok) throw new Error(`${MODEL_NAMES[kind]} dosyası okunamadı (${r.status})`)
    return WebAssembly.compile(await r.arrayBuffer())
  })())
  p.catch(() => delete modules[kind])
  return p
}

/** Ses işleme katmanını (worklet) bir ses bağlamına yükler. */
export function addWorklet(ctx: BaseAudioContext): Promise<void> {
  if (import.meta.env.DEV && (globalThis as { __ALP_E2E__?: { breakWorklet?: boolean } }).__ALP_E2E__?.breakWorklet) {
    return Promise.reject(new Error('test: ses işleme katmanı bozuk'))
  }
  return withTimeout(ctx.audioWorklet.addModule(workletUrl), SETUP_TIMEOUT_MS, 'ses işleme katmanı yüklenemedi (süre doldu)')
}

/**
 * Ses işleme ayarları kesin (exact) istenir. Chromium 158'in ayar seçimi ilk yakalamada düz
 * (ideal) değerleri tutarsız uyguluyor: `noiseSuppression: false` yok sayılıp NS açılıyor;
 * yalnızca NS kesin istenince de yankı engelleme ile otomatik seviye kapanıyor.
 */
function audioConstraints(deviceId: string, mode: NoiseMode, strict = true): MediaTrackConstraints {
  const want = (v: boolean) => (strict ? { exact: v } : v)
  return {
    deviceId: deviceId === 'default' ? undefined : { exact: deviceId },
    echoCancellation: want(true),
    autoGainControl: want(true),
    // Yapay zekâ modülü varken yerleşik NS kapalı: ikisi üst üste konuşmayı bozar.
    noiseSuppression: want(mode === 'webrtc'),
    channelCount: 1,
  }
}

/** Mikrofonu moda uygun ses işleme ayarlarıyla açar; parçalar kapalı (enabled=false) döner. */
export async function capture(deviceId: string, mode: NoiseMode): Promise<MediaStream> {
  let s: MediaStream
  try {
    s = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId, mode) })
  } catch (e) {
    // Cihaz bulunamadıysa (deviceId) hata olduğu gibi gider; ses işleme ayarı karşılanamadıysa gevşet.
    const c = (e as { constraint?: string }).constraint
    if (!(e instanceof Error) || e.name !== 'OverconstrainedError' || c === 'deviceId') throw e
    log(`Mikrofon ses işleme ayarı kesin uygulanamadı (${c ?? '?'}); esnek ayarla açılıyor`, 'warn')
    s = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId, mode, false) })
  }
  s.getTracks().forEach((t) => (t.enabled = false))
  return s
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(t))
}

export class MicChain {
  /** Karşıya gönderilen ses (işlenmiş ya da doğrudan mikrofon) */
  readonly stream: MediaStream
  /**
   * Gürültü bastırma görüşme sırasında bozuldu (katman hatası, ses bağlamı kapandı ya da
   * yeniden başlatılamadı). Çağıran zinciri yenisiyle değiştirmeli; yeni zincir yedeği kullanır.
   */
  onBroken: ((reason: string) => void) | null = null
  /** Ses algılama seviyesi (gürültü bastırma sonrası, dBFS) ve kapı durumu; ~23 kez/sn */
  onLevel: ((db: number, open: boolean) => void) | null = null
  /** Zincirde çalışan model (yoksa null) */
  model: DenoiserKind | null = null
  /** Zincirde çalışan ses algılama kapısı var mı */
  gated = false
  /** Ses algılama istendi mi (kurulamadıysa `gated` false kalır) */
  gateRequested = false
  private totals = { blocks: 0, over: 0, underruns: 0, maxMs: 0 }
  private last = { vad: 0, budgetMs: 0, timer: '' }
  private closed = false
  private broken = false
  private resuming = false

  private constructor(
    /** getUserMedia'dan gelen mikrofon */
    readonly raw: MediaStream,
    readonly mode: NoiseMode,
    readonly wanted: NoiseMode,
    private ctx: AudioContext | null,
    private node: AudioWorkletNode | null,
    out: MediaStream | null,
  ) {
    this.stream = out ?? raw
  }

  /**
   * Mikrofonu açar. Parçalar kapalı (enabled=false) başlar; kapıyı çağıran açar.
   * `gate` verilirse (ses algılama modu) zincire kapı eklenir; kurulamazsa `gated` false olur ve
   * çağıran mikrofonu kapalı tutmalıdır (ses algılama beklenirken her şey gönderilmesin).
   */
  static async open(deviceId: string, wanted: NoiseMode, gate: GateOptions | null = null): Promise<MicChain> {
    const c = await MicChain.openChain(deviceId, wanted, gate)
    c.gateRequested = !!gate
    return c
  }

  private static async openChain(deviceId: string, wanted: NoiseMode, gate: GateOptions | null): Promise<MicChain> {
    const kind = modelOf(wanted)
    let model: DenoiserKind | null = kind
    if (kind && (broken[kind] || workletBroken)) {
      log(`Gürültü bastırma (${MODEL_NAMES[kind]}) bu oturumda bozuldu (${broken[kind] || workletBroken}); yerleşik gürültü bastırma kullanılıyor`, 'warn')
      model = null
    }
    if (!model && !gate) {
      const m = kind ? 'webrtc' : wanted
      return new MicChain(await capture(deviceId, m), m, wanted, null, null, null)
    }
    let raw = await capture(deviceId, model ? wanted : kind ? 'webrtc' : wanted)
    let mode: NoiseMode = model ? wanted : kind ? 'webrtc' : wanted
    if (model) {
      try {
        return await MicChain.build(raw, model, gate, wanted, wanted)
      } catch (e) {
        log(`Gürültü bastırma (${MODEL_NAMES[model]}) başlatılamadı, yerleşik gürültü bastırma kullanılıyor: ${errText(e)}`, 'warn')
      }
      raw = await MicChain.withBuiltinNs(raw, deviceId)
      mode = 'webrtc'
    }
    if (!gate) return new MicChain(raw, mode, wanted, null, null, null)
    if (!workletBroken) {
      try {
        return await MicChain.build(raw, null, gate, mode, wanted)
      } catch (e) {
        log(`Ses algılama başlatılamadı: ${errText(e)}`, 'error')
      }
    }
    return new MicChain(raw, mode, wanted, null, null, null)
  }

  /**
   * Yedek: açık mikrofonda yerleşik NS'yi açmayı dener (cihazı bırakıp yeniden açmaktan güvenli).
   * Chromium 158 bunu hatasız kabul edip uygulamıyor; sonuç denetlenir, gerekirse mikrofon
   * yeniden açılır.
   */
  private static async withBuiltinNs(raw: MediaStream, deviceId: string): Promise<MediaStream> {
    const t = raw.getAudioTracks()[0]
    try {
      await t.applyConstraints(audioConstraints(deviceId, 'webrtc'))
      if (t.getSettings().noiseSuppression === true) return raw
    } catch (e) {
      log(`Yerleşik gürültü bastırma açık mikrofona uygulanamadı: ${errText(e)}`, 'warn')
    }
    raw.getTracks().forEach((x) => x.stop())
    return capture(deviceId, 'webrtc')
  }

  private static async build(raw: MediaStream, kind: DenoiserKind | null, gate: GateOptions | null, mode: NoiseMode, wanted: NoiseMode): Promise<MicChain> {
    const module = kind ? await withTimeout(loadModel(kind), SETUP_TIMEOUT_MS, `${MODEL_NAMES[kind]} yüklenemedi (süre doldu)`) : null
    // Çıkış cihazına bağlanmayan bağlam: kulaklık çıkarılsa da mikrofon zinciri etkilenmez.
    let ctx: AudioContext
    try {
      ctx = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive', sinkId: { type: 'none' } } as AudioContextOptions)
    } catch {
      ctx = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' })
    }
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    try {
      // Modeller yalnızca 48 kHz'de doğru çalışır.
      if (ctx.sampleRate !== 48_000) throw new Error(`ses bağlamı ${ctx.sampleRate} Hz açıldı`)
      await addWorklet(ctx)
      const opts: ProcessorOptions = { kind, module, gate }
      const node = new AudioWorkletNode(ctx, 'alp-mic', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        processorOptions: opts,
      })
      let timer = ''
      const ready = new Promise<void>((resolve, reject) => {
        readyTimer = setTimeout(() => reject(new Error('ses işleme katmanı cevap vermedi')), SETUP_TIMEOUT_MS)
        node.port.onmessage = (ev: MessageEvent<ProcessorMessage>) => {
          const m = ev.data
          if (m.type === 'ready' && m.module === (kind ?? 'none') && m.gate === !!gate) {
            timer = m.timer
            resolve()
          } else if (m.type === 'error' || m.type === 'ready') {
            reject(new Error(m.type === 'error' ? m.message : 'modül yüklenmedi'))
          }
        }
        node.onprocessorerror = () => reject(new Error('ses işleme katmanında hata'))
      })
      ready.catch(() => undefined) // aşağıda beklenir; erken çıkışta işlenmemiş ret kalmasın
      const dest = ctx.createMediaStreamDestination()
      dest.channelCount = 1
      ctx.createMediaStreamSource(raw).connect(node).connect(dest)
      // resume() izin yoksa hiç sonuçlanmayabilir; süre sınırıyla bekle.
      if (ctx.state !== 'running') await withTimeout(ctx.resume(), SETUP_TIMEOUT_MS, 'ses bağlamı başlamadı').catch(() => undefined)
      await ready
      if (ctx.state !== 'running') throw new Error(`ses bağlamı başlamadı (${ctx.state})`)
      const out = dest.stream
      out.getTracks().forEach((t) => (t.enabled = false))
      const chain = new MicChain(raw, mode, wanted, ctx, node, out)
      chain.last.timer = timer
      chain.model = kind
      chain.gated = !!gate
      node.port.onmessage = (ev: MessageEvent<ProcessorMessage>) => chain.onMessage(ev.data)
      node.onprocessorerror = () => chain.fail('ses işleme katmanında hata')
      ctx.onstatechange = () => chain.onState()
      return chain
    } catch (e) {
      void ctx.close()
      throw e
    } finally {
      clearTimeout(readyTimer)
    }
  }

  /** Görüşme sırasında ses bağlamı durursa (uyku, ses sistemi yeniden başladı) birkaç kez yeniden başlatır. */
  private onState() {
    const ctx = this.ctx
    if (this.closed || !ctx) return
    const state = (): AudioContextState => ctx.state
    if (state() === 'running') return
    if (state() === 'closed') return this.fail('ses bağlamı kapandı')
    if (this.resuming) return
    this.resuming = true
    log(`Gürültü bastırma ses bağlamı durdu (${state()}); yeniden başlatılıyor`, 'warn')
    void (async () => {
      try {
        for (const wait of RESUME_RETRIES_MS) {
          await new Promise((r) => setTimeout(r, wait))
          if (this.closed || this.ctx !== ctx || state() === 'running' || state() === 'closed') return
          await withTimeout(ctx.resume(), 1_000, 'süre doldu').catch(() => undefined)
          if (state() === 'running') return
        }
        if (!this.closed && this.ctx === ctx && state() !== 'running') this.fail(`ses bağlamı yeniden başlatılamadı (${state()})`)
      } finally {
        this.resuming = false
      }
    })()
  }

  private fail(reason: string) {
    if (this.closed || this.broken) return
    this.broken = true
    if (this.model) broken[this.model] = reason
    else workletBroken = reason
    log(
      this.model
        ? `Gürültü bastırma (${this.modelName}) görüşme sırasında bozuldu: ${reason}; yerleşik gürültü bastırmaya geçiliyor`
        : `Ses algılama görüşme sırasında bozuldu: ${reason}`,
      'error',
    )
    this.onBroken?.(reason)
  }

  /** YALNIZCA TEST: görüşme sırasında bozulmayı taklit eder (ses bağlamını kapatır). */
  debugBreak(): void {
    if (import.meta.env.DEV) void this.ctx?.close()
  }

  private enabled = false

  /** Mikrofon kapısı: kapalıyken karşıya sessizlik gider; kapanınca işleme tamponları boşaltılır. */
  setEnabled(open: boolean): void {
    if (this.enabled && !open) this.node?.port.postMessage('flush' satisfies ProcessorCommand)
    this.enabled = open
    this.raw.getAudioTracks().forEach((t) => (t.enabled = open))
    if (this.stream !== this.raw) this.stream.getAudioTracks().forEach((t) => (t.enabled = open))
  }

  get track(): MediaStreamTrack {
    return this.stream.getAudioTracks()[0]
  }

  /** Mikrofon parçası hâlâ canlı mı (cihaz çıkarılmadı) */
  get live(): boolean {
    return this.raw.getAudioTracks().some((t) => t.readyState === 'live')
  }

  /**
   * Zincirin eklediği algoritmik gecikme: çerçeve toplama + modelin kendi gecikmesi
   * (GTCRN: 16 ms çerçeve + ~16 ms). Ses bağlamı geçişi (MediaStream → Web Audio → MediaStream)
   * ayrıca ~10–20 ms ekliyor; Edge 158'de ölçülen toplam 45–55 ms.
   */
  get latencyMs(): number {
    return (this.model ? MODEL_LATENCY_MS[this.model] : 0) + (this.gated ? PRE_MS : 0)
  }

  private get modelName(): string {
    return this.model ? MODEL_NAMES[this.model] : ''
  }

  stats(): MicStats {
    const t = this.totals
    return {
      mode: this.mode,
      wanted: this.wanted,
      blocks: t.blocks,
      budgetMs: this.last.budgetMs,
      maxMs: t.maxMs,
      over: t.over,
      underruns: t.underruns,
      vad: this.last.vad,
      timer: this.last.timer,
      latencyMs: this.latencyMs,
    }
  }

  /** Görüşme sonunda günlüğe yazılacak kısa özet; zincir işlem yapmadıysa boş. */
  summary(): string {
    if (!this.model) return ''
    const s = this.stats()
    return `Gürültü bastırma özeti (${this.modelName}): ${s.blocks} blok · en uzun blok ~${s.maxMs} ms (bütçe ${s.budgetMs.toFixed(2)} ms) · bütçeyi aşan ${s.over} · boşluk ${s.underruns}`
  }

  /** Ses algılama eşiğini canlı değiştirir (zincir yeniden kurulmaz). */
  setGate(opts: GateOptions): void {
    if (this.gated) this.node?.port.postMessage({ type: 'gate', thresholdDb: opts.thresholdDb } satisfies ProcessorCommand)
  }

  private onMessage(m: ProcessorMessage) {
    if (m.type === 'level') return this.onLevel?.(m.db, m.open)
    if (m.type === 'error') return this.fail(m.message)
    if (m.type !== 'stats') return
    const t = this.totals
    t.blocks += m.blocks
    t.over += m.over
    t.underruns += m.underruns
    t.maxMs = Math.max(t.maxMs, m.maxMs)
    this.last.vad = m.vad
    this.last.budgetMs = m.budgetMs
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.onBroken = null
    this.onLevel = null
    this.setEnabled(false)
    this.raw.getTracks().forEach((t) => t.stop())
    if (this.stream !== this.raw) this.stream.getTracks().forEach((t) => t.stop())
    if (this.node) {
      this.node.onprocessorerror = null
      this.node.port.onmessage = null
      this.node.port.postMessage('close')
      this.node.disconnect()
    }
    if (this.ctx) {
      this.ctx.onstatechange = null
      void this.ctx.close()
    }
    this.ctx = null
    this.node = null
  }
}
