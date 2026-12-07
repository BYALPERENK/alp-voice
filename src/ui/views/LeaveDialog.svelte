<script lang="ts">
  import { tick } from 'svelte'
  import { closeRoom, room, transferAndLeave, transferCandidates } from '../../lib/call/room.svelte'
  import { appWindow } from '../../lib/platform'
  import Icon from '../Icon.svelte'

  const candidates = $derived(transferCandidates())
  let chosen = $state<number | null>(null)
  let busy = $state(false)
  let error = $state('')

  // Seçili kişi listeden düşerse (ayrıldı, bağlantısı koptu) ilk uygun kişiye geç.
  $effect(() => {
    if (chosen === null || !candidates.some((c) => c.id === chosen)) chosen = candidates[0]?.id ?? null
  })

  async function finish(action: () => Promise<boolean | void>) {
    busy = true
    error = ''
    const done = await action()
    busy = false
    if (done === false) {
      error = 'Seçilen kişi artık devralamıyor. Başka birini seç ya da odayı kapat.'
      return
    }
    // Bu arada pencere X'ine basılmış olabilir: değeri işlem bittikten sonra oku.
    const closeAfter = room.closeAfterLeave
    room.closeAfterLeave = false
    if (closeAfter) await appWindow()?.destroy()
  }

  function cancel() {
    room.leaveDialog = false
    room.closeAfterLeave = false
  }

  let dialog: HTMLDivElement
  const focusables = () => [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')].filter((el) => !(el instanceof HTMLInputElement && el.type === 'radio' && !el.checked))

  // Açılınca odak pencereye: seçili kişi (devredilebiliyorsa) ya da "Vazgeç".
  // (Seçim bir etkiyle yapıldığı için DOM güncellendikten sonra.)
  $effect(() => {
    void tick().then(() => (dialog?.querySelector<HTMLElement>('input[type="radio"]:checked') ?? dialog?.querySelector<HTMLElement>('button'))?.focus())
  })

  /** Esc kapatır; Tab pencerenin içinde döner (modal). */
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault()
      if (!busy) cancel()
    } else if (e.key === 'Tab') {
      const f = focusables()
      if (f.length === 0) return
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
  <div class="dialog card" role="dialog" aria-modal="true" aria-labelledby="leave-title" aria-describedby="leave-desc" bind:this={dialog}>
    <h2 id="leave-title">Odadan ayrılıyorsun</h2>
    {#if candidates.length > 0}
      <p class="muted small" id="leave-desc">Oda sahibisin. Odanın devam etmesi için yeni oda sahibini seç. Yalnızca odadaki herkese doğrudan bağlı olan kişiler seçilebilir.</p>
      <div class="list" role="radiogroup" aria-label="Yeni oda sahibi">
        {#each candidates as c (c.id)}
          <label class="opt" class:active={chosen === c.id}>
            <input type="radio" name="host" value={c.id} bind:group={chosen} />
            <Icon name="crown" size={15} />
            <span>{c.nick}</span>
          </label>
        {/each}
      </div>
    {:else}
      <p class="muted small" id="leave-desc">Odadaki kimse herkese doğrudan bağlı olmadığı için oda devredilemiyor. Ayrılırsan oda herkes için kapanır.</p>
    {/if}

    {#if error}<div class="banner warn"><Icon name="alert-triangle" size={16} />{error}</div>{/if}

    <div class="buttons">
      <button class="btn ghost" onclick={cancel} disabled={busy}>Vazgeç</button>
      <button class="btn danger" onclick={() => finish(closeRoom)} disabled={busy}>Odayı kapat</button>
      {#if candidates.length > 0}
        <button class="btn primary" onclick={() => chosen !== null && finish(() => transferAndLeave(chosen!))} disabled={busy || chosen === null}>
          {#if busy}<span class="spinner"></span>{/if}Devret ve ayrıl
        </button>
      {/if}
    </div>
  </div>
</div>

<style>
  /* Başlık çubuğu (34 px) dışındaki her şeyi örter: açıkken kenar çubuğundan başka ekrana geçilemez. */
  .scrim { position: fixed; inset: 34px 0 0 0; background: rgba(5, 9, 16, 0.6); display: flex; align-items: center; justify-content: center; z-index: 10; }
  .dialog { width: 420px; max-width: calc(100% - 40px); display: flex; flex-direction: column; gap: 12px; padding: 20px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45); }
  .list { display: flex; flex-direction: column; gap: 6px; }
  .opt { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: var(--radius); border: 1px solid var(--line-2); cursor: pointer; color: var(--ink-2); }
  .opt input { accent-color: var(--blue); }
  .opt :global(.icon) { color: var(--peach); }
  .opt.active { border-color: var(--blue); background: #172a47; color: var(--ink); }
  .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
</style>
