<script lang="ts">
  import { account, dismissToast } from '../lib/account/account.svelte'
  import Icon from './Icon.svelte'
</script>

<div class="toasts" role="status" aria-live="polite">
  {#each account.toasts as t (t.id)}
    <div class="toast {t.tone}">
      <Icon name={t.tone === 'ok' ? 'circle-check' : t.tone === 'info' ? 'info-circle' : 'alert-triangle'} size={16} />
      <span class="grow">{t.text}</span>
      <button class="x" aria-label="Kapat" onclick={() => dismissToast(t.id)}><Icon name="x" size={14} /></button>
    </div>
  {/each}
</div>

<style>
  /* Ana alan kaydığı için sabit: durum çubuğunun (26 px) üstünde, sağ altta. */
  .toasts { position: fixed; right: 16px; bottom: 42px; z-index: 6; display: flex; flex-direction: column; gap: 8px; width: 340px; max-width: calc(100% - 32px); pointer-events: none; }
  .toast { pointer-events: auto; display: flex; gap: 10px; align-items: flex-start; padding: 10px 10px 10px 12px; border-radius: var(--radius); border: 1px solid var(--line-2); background: var(--bg-2); font-size: 12.5px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35); }
  .toast.ok :global(.icon) { color: var(--green); }
  .toast.info :global(.icon) { color: var(--blue-soft); }
  .toast.warn { border-color: #574722; }
  .toast.warn :global(.icon) { color: var(--yellow); }
  .toast.error { border-color: var(--red-line); }
  .toast.error :global(.icon) { color: var(--red); }
  .grow { flex: 1; min-width: 0; }
  .x { border: 0; background: none; padding: 2px; color: var(--ink-3); cursor: pointer; }
  .x:hover { color: var(--ink); }
  .x :global(.icon) { color: inherit !important; }
</style>
