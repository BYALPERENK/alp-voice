<script lang="ts">
  import { cancelJoin, room } from '../../lib/call/room.svelte'
  import CodeBox from '../CodeBox.svelte'
  import Icon from '../Icon.svelte'
  import { clock } from '../clock.svelte'
  import { mmss } from '../format'
  import NatNotice from './NatNotice.svelte'

  const nick = $derived(room.join.hostNick || 'Oda sahibi')
  const left = $derived(room.join.expiresAt - clock.now)
</script>

<div class="flow">
  <div class="top">
    <button class="btn ghost" onclick={cancelJoin}><Icon name="arrow-left" size={16} />Vazgeç</button>
  </div>

  <h1>{nick} kişisinin odasına katıl</h1>

  {#if room.join.via === 'friend'}
    <div class="wait" role="status">
      <span class="spinner"></span>
      {#if room.joinStep === 'preparing'}Mikrofon açılıyor…
      {:else if room.joinStep === 'requesting'}{nick} kişisinden yanıt bekleniyor…
      {:else if room.joinStep === 'asking'}Katılma isteğin {nick} kişisinin onayını bekliyor.
      {:else}{nick} kişisine bağlanılıyor…{/if}
    </div>
  {:else if room.joinStep === 'preparing'}
    <div class="wait"><span class="spinner"></span>Mikrofon açılıyor ve ağ adreslerin toplanıyor…</div>
  {:else}
    <section class="body">
      <h2>Cevap kodunu gönder</h2>
      <p class="muted small">Bu kodu kopyalayıp {nick} kişisine gönder. O yapıştırınca odaya kendiliğinden katılırsın. Bu ekran açık kalsın; kod geç yapıştırılsa da bağlantı beklenir.</p>
      <NatNotice nat={room.join.nat} gatherComplete={room.join.gatherComplete} />
      <CodeBox code={room.join.code} />
      <div class="wait small">
        <span class="spinner"></span>
        {#if left > 0}
          {nick} bekleniyor · davetin kalan süresi <span class="timer">{mmss(left)}</span>
        {:else}
          Davetin süresi doldu; {nick} cevabı artık kabul etmeyebilir.
        {/if}
      </div>
    </section>
  {/if}
</div>

<style>
  .flow { max-width: 720px; width: 100%; margin: 0 auto; padding: 20px 32px 32px; display: flex; flex-direction: column; gap: 18px; }
  .top { margin-left: -10px; }
  .body { display: flex; flex-direction: column; gap: 9px; }
  .wait { display: flex; align-items: center; gap: 10px; color: var(--ink-2); padding: 10px 0; }
  .timer { font-variant-numeric: tabular-nums; }
</style>
