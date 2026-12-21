<script lang="ts">
  // Modal pencere: başlık çubuğu dışını örter, odak içeride döner, Esc `onclose`u çağırır
  // (verilmediyse Esc bir şey yapmaz: cevap zorunlu sorular ve süren işlemler için).
  // Açılınca odak `data-autofocus` öğesine, yoksa pencerenin kendisine gider (Enter'a refleksle
  // basmak bir seçeneği seçmesin); kapanınca önceki odağa döner.
  import { onDestroy, tick, type Snippet } from 'svelte'

  let { title, width = 440, onclose, children }: { title: string; width?: number; onclose?: () => void; children: Snippet } = $props()

  const id = `dlg-${Math.random().toString(36).slice(2, 8)}`
  let box: HTMLDivElement
  const previous = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null

  const focusables = () => [...box.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)')]

  $effect(() => {
    void tick().then(() => (box?.querySelector<HTMLElement>('[data-autofocus]') ?? box)?.focus())
  })

  onDestroy(() => {
    if (previous?.isConnected) previous.focus()
  })

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      if (onclose) {
        e.preventDefault()
        onclose()
      }
    } else if (e.key === 'Tab') {
      const f = focusables()
      // Her şey devre dışıyken (işlem sürüyor) odak pencerede kalır, arka plana geçmez.
      if (f.length === 0) {
        e.preventDefault()
        box.focus()
        return
      }
      const i = f.indexOf(document.activeElement as HTMLElement)
      if (e.shiftKey && i <= 0) {
        e.preventDefault()
        f[f.length - 1].focus()
      } else if (!e.shiftKey && (i === -1 || i === f.length - 1)) {
        e.preventDefault()
        f[0].focus()
      }
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="scrim" role="presentation">
  <div class="dialog card" role="dialog" aria-modal="true" aria-labelledby={id} tabindex="-1" style="width:{width}px" bind:this={box}>
    <h2 {id}>{title}</h2>
    {@render children()}
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 34px 0 0 0; background: rgba(5, 9, 16, 0.6); display: flex; align-items: center; justify-content: center; z-index: 10; }
  .dialog { max-width: calc(100% - 40px); max-height: calc(100% - 40px); overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 20px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45); outline: none; }
  .dialog :global(.buttons) { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
</style>
