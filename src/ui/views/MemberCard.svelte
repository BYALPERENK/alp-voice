<script lang="ts">
  import { kick, room, setMemberVolume, type Member } from '../../lib/call/room.svelte'
  import { pingColor } from '../../lib/rtc/stats'
  import { endRemoteShare, screenShare, watchShare } from '../../lib/screen/screen.svelte'
  import { WATCH_BLOCK, qualityText } from '../../lib/screen/text'
  import Icon from '../Icon.svelte'
  import { initials } from '../format'

  /** `compact`: izlerken görüntünün altındaki dar şerit */
  let { m, compact = false }: { m: Member; compact?: boolean } = $props()
  let confirmKick = $state(false)
  const remote = $derived(screenShare.view.remote)
  const shared = $derived(remote?.owner === m.id && remote.live ? remote : null)
  const host = $derived(room.hostId === m.id)
  /** Karşının gerçekte çalışan gürültü bastırması (onun mikrofonuna, yani bize gelen sesine uygulanır) */
  const NOISE_LABELS = { ai: 'yapay zekâ', webrtc: 'standart', off: 'kapalı' } as const
</script>

<div class="member" class:speaking={m.speaking && m.link === 'connected'} class:dim={m.link !== 'connected'}>
  <div class="avatar">{initials(m.nick)}</div>
  <div class="info">
    <div class="name">
      <span class="nick" title={m.nick}>{m.nick}</span>
      {#if host}<span class="crown" title="Oda sahibi"><Icon name="crown" size={14} /></span>{/if}
      {#if m.deafened}<span class="st" title="Sağırlaştırdı"><Icon name="headphones-off" size={14} /></span>
      {:else if m.muted}<span class="st" title="Mikrofonu kapalı"><Icon name="microphone-off" size={14} /></span>{/if}
    </div>
    <div class="meta">
      {#if m.link === 'connecting'}
        <span class="spinner"></span> bağlanıyor…
      {:else if m.link === 'reconnecting'}
        <span class="spinner"></span> yeniden bağlanıyor…
      {:else if m.link === 'failed'}
        <span class="bad" title="Bu kişiyle doğrudan bağlantı kurulamadı; birbirinizi duymazsınız. Odadaki diğer kişilerle konuşmaya devam edersin.">
          <Icon name="plug-connected-x" size={13} /> {m.everConnected ? 'bağlantı koptu' : 'bağlantı kurulamadı'}
        </span>
      {:else}
        <span class="dot {pingColor(m.rttMs)}"></span>
        <span class="num">{m.rttMs != null ? `${m.rttMs} ms` : '—'}</span>
        {#if m.lossPct != null && m.lossPct > 1}<span class="loss">· kayıp %{m.lossPct}</span>{/if}
      {/if}
    </div>
    {#if shared}
      <div class="screen">
        <Icon name="screen-share" size={14} />
        <span title={shared.info ? qualityText(shared.info) : ''}>Ekran paylaşıyor</span>
        {#if screenShare.view.watch.phase === 'off'}
          <button class="btn primary sm" disabled={screenShare.watchBlock !== null} title={screenShare.watchBlock ? WATCH_BLOCK[screenShare.watchBlock] : ''} onclick={watchShare}>
            {screenShare.watchBlock === 'full' && shared.info ? `Dolu (${shared.info.used}/${shared.info.cap})` : 'İzle'}
          </button>
        {/if}
        {#if room.isHost}<button class="btn ghost sm" onclick={endRemoteShare} title="Bu kişinin paylaşımını bitir">Bitir</button>{/if}
      </div>
    {/if}
    {#if m.link === 'connected' && m.noise && !compact}
      <div class="note" class:off={m.noise === 'off'} title="Bu kişinin mikrofonuna uygulanan gürültü bastırma; ondan gelen sesteki gürültüyü belirler">
        Gürültü bastırma: {NOISE_LABELS[m.noise]}
      </div>
    {/if}
    {#if m.link === 'connected'}
      <label class="vol" title="Bu kişinin ses seviyesi">
        <Icon name="volume" size={14} />
        <input type="range" min="0" max="1" step="0.05" value={m.volume} oninput={(e) => setMemberVolume(m.id, Number(e.currentTarget.value))} />
        <span class="num">%{Math.round(m.volume * 100)}</span>
      </label>
    {/if}
    {#if room.isHost && confirmKick}
      <!-- Onay kartın altında: adı ve ses kaydırıcısını daraltmaz -->
      <div class="confirm">
        <span>Odadan çıkarılsın mı?</span>
        <button class="btn danger sm" onclick={() => kick(m.id)}>Çıkar</button>
        <button class="btn ghost sm" onclick={() => (confirmKick = false)}>Vazgeç</button>
      </div>
    {/if}
  </div>
  {#if room.isHost}
    <button class="kick" class:on={confirmKick} title="Odadan çıkar" aria-label="{m.nick} kişisini odadan çıkar" aria-expanded={confirmKick} onclick={() => (confirmKick = !confirmKick)}>
      <Icon name="x" size={15} />
    </button>
  {/if}
</div>

<style>
  .member {
    position: relative;
    display: flex; gap: 12px; align-items: flex-start;
    padding: 14px; border-radius: var(--radius-lg);
    background: var(--bg-2); border: 1px solid var(--line);
    transition: border-color var(--dur), box-shadow var(--dur), opacity var(--dur);
    min-width: 0;
  }
  .member.speaking { border-color: var(--green); box-shadow: 0 0 0 1px var(--green) inset; }
  .member.speaking .avatar { box-shadow: 0 0 0 2px var(--bg-2), 0 0 0 4px var(--green); }
  .member.dim .avatar { opacity: 0.6; }
  .avatar { width: 42px; height: 42px; border-radius: 50%; background: var(--bg-3); color: var(--blue-soft); display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 15px; flex: none; transition: box-shadow var(--dur); }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .name { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13.5px; min-width: 0; }
  .nick { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .crown { display: inline-flex; color: var(--peach); }
  .st { display: inline-flex; color: var(--ink-3); }
  .meta { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); }
  .bad { display: inline-flex; align-items: center; gap: 5px; color: var(--red); }
  .num { font-variant-numeric: tabular-nums; }
  .loss { color: var(--yellow); }
  .screen { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 2px; font-size: 12px; color: var(--green); }
  .note { font-size: 11px; color: var(--ink-4); margin-top: -2px; }
  /* Uyarı sarısının bir ton sakini: not gibi dursun, bağırmasın */
  .note.off { color: #d9b25c; }
  .vol { display: flex; align-items: center; gap: 8px; margin-top: 4px; color: var(--ink-3); font-size: 11.5px; }
  .vol input { flex: 1; min-width: 0; accent-color: var(--blue); }
  .confirm { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 12px; color: var(--ink-2); flex-wrap: wrap; }
  .confirm span { margin-right: auto; }
  /* Hep görünür (keşfedilsin), soluk; üzerine gelince ya da onay açıkken belirgin */
  .kick { flex: none; width: 26px; height: 26px; border-radius: 6px; border: 0; background: transparent; color: var(--ink-4); display: flex; align-items: center; justify-content: center; opacity: 0.45; transition: opacity var(--dur), background var(--dur), color var(--dur); }
  .member:hover .kick, .kick:focus-visible, .kick.on { opacity: 1; }
  .kick:hover { background: var(--red-bg); color: var(--red); }
  :global(.btn.sm) { height: 26px; padding: 0 9px; font-size: 12px; }
</style>
