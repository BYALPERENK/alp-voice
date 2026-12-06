// Gürültü bastırma modüllerinin ortak arayüzü (ses iş parçacığında çalışır, DOM'a bağımlı değil).

export interface Denoiser {
  /** Modülün işlediği çerçeve uzunluğu (48 kHz örnek) */
  readonly frameSize: number
  /** Çerçeveyi yerinde işler; konuşma olasılığını (0..1) ya da bilinmiyorsa -1 döndürür. */
  process(frame: Float32Array): number
  destroy(): void
}

/** Emscripten derlemelerinin bellek büyütme içe aktarımı (istenen toplam boyuta büyütür). */
export function resizeHeap(memory: () => WebAssembly.Memory) {
  return (size: number) => {
    const m = memory()
    const need = (size >>> 0) - m.buffer.byteLength
    if (need <= 0) return 1
    try {
      m.grow(Math.ceil(need / 65536))
      return 1
    } catch {
      return 0
    }
  }
}
