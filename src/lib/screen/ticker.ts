/** Pencere küçültülmüşken de `ms`'de bir çalışan zamanlayıcı. Dönen işlev durdurur. */
export function every(ms: number, fn: () => void): () => void {
  let stop: () => void
  // İşçi açılamazsa (birim testlerde hiç yok) sıradan zamanlayıcıyla sürer.
  const plain = () => {
    const t = setInterval(fn, ms)
    stop = () => clearInterval(t)
  }
  try {
    const w = new Worker(new URL('./ticker.worker.ts', import.meta.url), { type: 'module' })
    stop = () => {
      w.onmessage = w.onerror = null
      w.terminate()
    }
    w.onmessage = fn
    w.onerror = () => {
      stop()
      plain()
    }
    w.postMessage(ms)
  } catch {
    plain()
  }
  return () => stop()
}
