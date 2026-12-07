<script lang="ts">
  import { canInvite, createInvite, removeInvite, room, submitInviteAnswer, type InviteView } from '../../lib/call/room.svelte'
  import { MAX_ROOM_SIZE } from '../../lib/call/protocol'
  import { INVITE_TTL_MS } from '../../lib/invite/codec'
  import CodeBox from '../CodeBox.svelte'
  import Icon from '../Icon.svelte'
  import { clock } from '../clock.svelte'
  import { mmss } from '../format'
  import NatNotice from './NatNotice.svelte'

  let { onclose }: { onclose: () => void } = $props()

  const answers = $state<Record<string, string>>({})
  const busy = $state<Record<string, boolean>>({})

  async function connect(inv: InviteView) {
    busy[inv.key] = true
    const ok = await submitInviteAnswer(inv.key, answers[inv.key] ?? '')
    busy[inv.key] = false
    if (ok) answers[inv.key] = ''
  }
</script>

<aside class="panel">
  <div class="head">
    <h2>Davetler</h2>
    <button class="icon-btn sm" onclick={onclose} title="Paneli kapat" aria-label="Davet panelini kapat"><Icon name="x" size={16} /></button>
  </div>
  <p class="muted small">Her kişi için ayrı bir davet kodu oluştur. Kodlar tek kullanımlıktır ve {INVITE_TTL_MS / 60_000} dakika geçerlidir.</p>

  <div class="list">
    {#each room.invites as inv, i (inv.key)}
      <section class="inv card">
        <div class="row between">
          <h3>Davet {i + 1}</h3>
          <button class="btn ghost sm" onclick={() => removeInvite(inv.key)}>{inv.step === 'failed' || inv.expiresAt - clock.now <= 0 ? 'Kaldır' : 'İptal et'}</button>
        </div>
        {#if inv.step === 'preparing'}
          <div class="wait"><span class="spinner"></span>Ağ adresleri toplanıyor…</div>
        {:else if inv.step === 'connecting'}
          <div class="wait"><span class="spinner"></span>Bağlanılıyor…</div>
        {:else if inv.step === 'failed'}
          <div class="banner error"><Icon name="alert-triangle" size={16} />{inv.error}</div>
        {:else if inv.expiresAt - clock.now <= 0}
          <div class="banner warn"><Icon name="alert-triangle" size={16} />Bu davetin süresi doldu.</div>
        {:else}
          <p class="muted small">1. Kodu kopyala ve gönder · kalan <span class="num">{mmss(inv.expiresAt - clock.now)}</span></p>
          <NatNotice nat={inv.nat} gatherComplete={inv.gatherComplete} />
          <CodeBox code={inv.code} />
          <p class="muted small">2. Gelen cevap kodunu yapıştır</p>
          <textarea class="textarea" rows="2" placeholder="Cevap kodu" aria-label="Davet {i + 1} için gelen cevap kodu" bind:value={answers[inv.key]} oninput={() => (inv.error = '')}></textarea>
          {#if inv.error}<div class="banner error"><Icon name="alert-triangle" size={16} />{inv.error}</div>{/if}
          <button class="btn primary" onclick={() => connect(inv)} disabled={!answers[inv.key]?.trim() || busy[inv.key]}>
            {#if busy[inv.key]}<span class="spinner"></span>{/if}Bağlan
          </button>
        {/if}
      </section>
    {/each}
  </div>

  {#if canInvite()}
    <button class="btn" onclick={createInvite}><Icon name="user-plus" size={16} />Yeni davet</button>
  {:else if room.phase === 'in-room'}
    <p class="muted small">Oda dolu ya da bekleyen davetlerle {MAX_ROOM_SIZE} kişiye ulaşıldı.</p>
  {/if}
</aside>

<style>
  .panel { width: 360px; flex: none; display: flex; flex-direction: column; gap: 10px; padding: 18px 16px; border-left: 1px solid var(--line); background: var(--bg-0); overflow-y: auto; }
  /* Dar pencerede yan yana sığmıyor: panel oda alanının üstüne biner (kapatınca oda görünür). */
  @media (max-width: 900px) {
    .panel { position: absolute; top: 0; right: 0; bottom: 0; z-index: 5; width: min(360px, 100%); box-shadow: -16px 0 32px rgb(0 0 0 / 45%); }
  }
  .head { display: flex; align-items: center; justify-content: space-between; }
  .list { display: flex; flex-direction: column; gap: 10px; }
  .inv { display: flex; flex-direction: column; gap: 8px; padding: 12px; }
  .row { display: flex; align-items: center; gap: 8px; }
  .between { justify-content: space-between; }
  .wait { display: flex; align-items: center; gap: 8px; color: var(--ink-2); font-size: 12.5px; padding: 6px 0; }
  .num { font-variant-numeric: tabular-nums; }
  :global(.icon-btn.sm) { width: 30px; height: 30px; }
</style>
