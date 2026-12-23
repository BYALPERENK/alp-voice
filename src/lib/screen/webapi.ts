// TypeScript'in DOM tanımlarında olmayan ya da eksik olan Chromium arayüzleri.

export interface TrackProcessorCtor {
  new (o: { track: MediaStreamTrack }): { readonly readable: ReadableStream<VideoFrame> }
}
export interface TrackGeneratorCtor {
  new (o: { kind: 'video' }): MediaStreamTrack & { readonly writable: WritableStream<VideoFrame> }
}

const g = globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorCtor; MediaStreamTrackGenerator?: TrackGeneratorCtor }

export const trackFrames = (track: MediaStreamTrack): ReadableStream<VideoFrame> => new g.MediaStreamTrackProcessor!({ track }).readable
export const newGenerator = (): InstanceType<TrackGeneratorCtor> => new g.MediaStreamTrackGenerator!({ kind: 'video' })

/** Tek kodlama yönteminin gerektirdiği her şey bu WebView2'de var mı. */
export const canShare = (): boolean =>
  typeof g.MediaStreamTrackProcessor === 'function' && typeof g.MediaStreamTrackGenerator === 'function' && typeof RTCRtpScriptTransform === 'function' &&
  typeof VideoEncoder === 'function' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'

/** Zaman aşımlı ve iptal edilebilen söz; süre dolunca ya da iptalde hemen hata. */
export function within<T>(p: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  let abort!: () => void
  const limit = new Promise<never>((_, no) => {
    t = setTimeout(() => no(new Error(`${what} (süre doldu)`)), ms)
    abort = () => no(new Error(`${what} (iptal)`))
    if (signal?.aborted) abort()
    signal?.addEventListener('abort', abort)
  })
  return Promise.race([p, limit]).finally(() => {
    clearTimeout(t)
    signal?.removeEventListener('abort', abort)
  })
}
