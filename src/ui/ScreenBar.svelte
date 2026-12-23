<script lang="ts">
  // Paylaşım şeridi: uygulamanın her görünümünde durur, paylaşım sürerken kapatılamaz (docs/EKRAN.md §7).
  import { room } from '../lib/call/room.svelte'
  import { dismissEnds, screenShare, stopShare } from '../lib/screen/screen.svelte'
  import { AUDIO_NOTE, SHARE_END, SHARE_WARN, lowFpsText } from '../lib/screen/text'
  import Icon from './Icon.svelte'

  const share = $derived(screenShare.view.share)
  const nick = (id: number) => room.members.find((m) => m.id === id)?.nick ?? 'Biri'
  const names = $derived(share.viewers.filter((v) => v.watching).map((v) => nick(v.id)))
</script>

{#if share.phase === 'live'}
  <div class="bar live" role="status" aria-label="Paylaşım durumu">
    <Icon name="screen-share" size={16} />
    <span class="grow">
      <b>{share.held ? 'Paylaşım duraklatıldı, oda sahibiyle bağlantı bekleniyor' : 'Ekranın paylaşılıyor'}</b>
      · {names.length === 0 ? 'Kimse izlemiyor' : `${names.length} kişi izliyor: ${names.join(', ')}`} · {AUDIO_NOTE[screenShare.audioNote]}
      {#if share.warn}<b class="warn">{SHARE_WARN[share.warn]}</b>{:else if share.lowFps !== null && share.quality}<b class="warn">{lowFpsText(share.lowFps, share.quality)}</b>{/if}
    </span>
    <button class="btn danger sm" onclick={stopShare}>Durdur</button>
  </div>
{:else if room.phase === 'in-room' && share.phase === 'off' && SHARE_END[share.ended]}
  <div class="bar" role="status">
    <Icon name="info-circle" size={16} /><span class="grow">{SHARE_END[share.ended]}</span>
    <button class="btn ghost sm" onclick={dismissEnds} aria-label="Bildirimi kapat"><Icon name="x" size={14} /></button>
  </div>
{/if}

<style>
  .bar { flex: none; display: flex; align-items: center; gap: 10px; padding: 6px 14px; background: var(--bg-2); border-bottom: 1px solid var(--line-2); font-size: 12.5px; }
  .live { border-bottom-color: var(--green); }
  .live > :global(svg) { color: var(--green); }
  .grow { flex: 1; min-width: 0; }
  .warn { color: var(--yellow); margin-left: 6px; }
</style>
