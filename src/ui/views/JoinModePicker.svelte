<script lang="ts">
  // Arkadaşların tek tıkla katılma kipi (UYELIK §6.1). Ayar tüm odalar için geçerlidir; odadayken
  // değiştirmek hemen uygulanır (kapalıya geçince süren istekler iptal edilir). Gerçek radyo
  // düğmeleri: tek sekme durağı, yön tuşlarıyla seçim.
  import type { JoinMode } from '../../lib/account/types'
  import { setJoinMode } from '../../lib/call/room.svelte'
  import { settings } from '../../lib/settings.svelte'

  let { compact = false }: { compact?: boolean } = $props()

  // Aynı anda iki seçici olabilir (ayarlar ve oda başlığı): grup adı örneğe özgü.
  const name = `join-mode-${Math.random().toString(36).slice(2)}`

  const modes: { id: JoinMode; label: string; hint: string }[] = [
    { id: 'open', label: 'Doğrudan katılabilir', hint: 'Arkadaşların odanı görür ve tek tıkla katılır.' },
    { id: 'ask', label: 'Bana sor', hint: 'Arkadaşların odanı görür; katılmadan önce sana sorulur.' },
    { id: 'closed', label: 'Kapalı', hint: 'Odan arkadaşlarına görünmez; yalnızca kodla davet. Süren istekler iptal edilir.' },
  ]
</script>

<div class="modes" class:compact role="radiogroup" aria-label="Arkadaşların katılması">
  {#each modes as m (m.id)}
    <label class="mode" class:active={settings.account.joinMode === m.id} title={compact ? m.hint : undefined}>
      <input type="radio" {name} value={m.id} checked={settings.account.joinMode === m.id} onchange={() => setJoinMode(m.id)} />
      <b>{m.label}</b>
      {#if !compact}<span class="muted small">{m.hint}</span>{/if}
    </label>
  {/each}
</div>

<style>
  .modes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .mode { position: relative; display: flex; flex-direction: column; gap: 4px; align-items: flex-start; text-align: left; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); color: var(--ink-2); cursor: pointer; transition: border-color var(--dur), color var(--dur); }
  .mode input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
  .mode:has(input:focus-visible) { outline: 2px solid var(--blue); outline-offset: 2px; }
  .mode:hover { color: var(--ink); }
  .mode.active { border-color: var(--blue); color: var(--ink); }
  .mode b { font-weight: 600; font-size: 12.5px; }
  .compact { display: inline-flex; gap: 0; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .compact .mode { border: 0; border-radius: 0; padding: 5px 10px; background: transparent; }
  .compact .mode + .mode { border-left: 1px solid var(--line); }
  .compact .mode.active { background: var(--bg-3); color: var(--blue-soft); }
  .compact .mode b { font-size: 12px; font-weight: 500; }
  .compact .mode:has(input:focus-visible) { outline-offset: -2px; }
</style>
