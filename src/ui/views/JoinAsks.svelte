<script lang="ts">
  // "Bana sor" kipinde gelen katılma istekleri: hangi ekranda olunursa olunsun sağ üstte görünür.
  // Süre dolunca (2 dk) kabul edilemez ve kart kaldırılır. Kabul edilen kart, bağlantı hazırlanana
  // kadar yerinde ve devre dışı kalır (kartlar kayıp yanlış kişi kabul edilmesin; yer de tutulur).
  import { askAcceptable, answerJoinAsk, room } from '../../lib/call/room.svelte'
  import { shortId } from '../../lib/account/text'
  import Icon from '../Icon.svelte'
  import { clock } from '../clock.svelte'
  import { mmss } from '../format'

  const visible = $derived(room.phase === 'in-room' && room.isHost && !room.leaving ? room.joinAsks : [])
  // Ekran okuyucu için yalnızca yeni istek sayısı duyurulur (sayaç canlı bölgede değil).
  const waiting = $derived(visible.filter((a) => !a.deciding).length)
</script>

<div class="sr-only" aria-live="polite">{waiting > 0 ? `${waiting} katılma isteği bekliyor` : ''}</div>
{#if visible.length > 0}
  <div class="asks" role="region" aria-label="Katılma istekleri">
    {#each visible as a (a.key)}
      {@const ok = askAcceptable(a, clock.now)}
      {@const left = Math.max(0, a.until - clock.now)}
      <div class="ask card" role="group" aria-label="{a.nick} ({shortId(a.friend)}) katılmak istiyor">
        <Icon name="login-2" size={18} />
        <div class="grow">
          <span class="who"><b class="ellipsis" title={a.nick}>{a.nick}</b><span class="sid mono">{shortId(a.friend)}</span></span>
          <span class="muted small">
            {#if a.deciding}Bağlantı hazırlanıyor…{:else if left === 0}Süre doldu{:else}odana katılmak istiyor · {mmss(left)}{/if}
          </span>
        </div>
        {#if !a.deciding}
          <button class="btn ghost sm" aria-label="{a.nick} ({shortId(a.friend)}) kişisinin isteğini reddet" onclick={() => answerJoinAsk(a.key, false)}>Reddet</button>
          <button
            class="btn primary sm"
            aria-label="{a.nick} ({shortId(a.friend)}) kişisinin isteğini kabul et"
            onclick={() => answerJoinAsk(a.key, true)}
            disabled={!ok}
            title={ok ? undefined : left === 0 ? 'Süre doldu' : 'Oda dolu'}>Kabul et</button
          >
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .asks { position: fixed; right: 16px; top: 46px; display: flex; flex-direction: column; gap: 8px; z-index: 9; width: 380px; max-width: calc(100% - 32px); max-height: calc(100dvh - 62px); overflow-y: auto; }
  .ask { display: flex; align-items: center; gap: 10px; padding: 10px 12px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4); border-color: var(--blue); flex: none; }
  .ask :global(.icon) { color: var(--blue-soft); flex: none; }
  .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .who { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .sid { flex: none; font-weight: 400; font-size: 11px; color: var(--ink-3); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
