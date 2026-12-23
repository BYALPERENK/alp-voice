<script lang="ts">
  import { devices } from '../../lib/audio/devices.svelte'
  import { ptt } from '../../lib/audio/ptt.svelte'
  import { vadMeter } from '../../lib/audio/vad.svelte'
  import { MAX_ROOM_SIZE } from '../../lib/call/protocol'
  import { canInvite, createInvite, dismissInfo, leave, room, toggleDeafen, toggleMute } from '../../lib/call/room.svelte'
  import { screenShare } from '../../lib/screen/screen.svelte'
  import { SHARE_BLOCK } from '../../lib/screen/text'
  import { system } from '../../lib/system.svelte'
  import { settings } from '../../lib/settings.svelte'
  import Icon from '../Icon.svelte'
  import { clock } from '../clock.svelte'
  import { hhmmss, initials } from '../format'
  import { openSettings } from '../ui.svelte'
  import { account } from '../../lib/account/account.svelte'
  import InvitePanel from './InvitePanel.svelte'
  import JoinModePicker from './JoinModePicker.svelte'
  import LeaveDialog from './LeaveDialog.svelte'
  import MemberCard from './MemberCard.svelte'
  import ScreenStage from './ScreenStage.svelte'
  import ScreenStart from './ScreenStart.svelte'

  // Host'ta davet paneli: bekleyen davet varken ya da kullanıcı açtığında görünür.
  let panelOpen = $state(true)
  let shareOpen = $state(false)
  const showPanel = $derived(room.isHost && panelOpen && (room.invites.length > 0 || canInvite()))
  // İzlerken görüntü alanı kaplar; kişiler altta dar bir şeride iner.
  const watching = $derived(screenShare.view.watch.phase !== 'off')
  const count = $derived(1 + room.members.length)
  // Oda sahibi önce, sonra katılım sırası.
  const sorted = $derived([...room.members].sort((a, b) => (a.id === room.hostId ? -1 : b.id === room.hostId ? 1 : a.id - b.id)))

  async function openInvite() {
    panelOpen = true
    if (room.invites.length === 0) await createInvite()
  }
</script>

<div class="room">
  <div class="main">
    <div class="head">
      <div>
        <h1>Oda</h1>
        <p class="muted small">{count}/{MAX_ROOM_SIZE} kişi · {hhmmss(clock.now - room.startedAt)}</p>
      </div>
      {#if room.isHost && account.view?.state.kind === 'ready'}
        <div class="friends-mode" title="Arkadaşların odana katılması">
          <span class="muted small">Arkadaşlar:</span><JoinModePicker compact />
          {#if room.reportIssue}<span class="warn small" role="status">Ayar sunucuya iletilemedi; yeniden deneniyor.</span>{/if}
        </div>
      {/if}
      {#if room.isHost && !showPanel && canInvite()}
        <button class="btn primary" onclick={openInvite}><Icon name="user-plus" size={16} />Davet et</button>
      {/if}
    </div>

    {#if !system.online}
      <div class="banner error"><Icon name="wifi-off" size={16} />Ağ bağlantın yok. Bağlantı kısa sürede geri gelirse oda kaldığı yerden sürer.</div>
    {/if}
    {#if room.hostReconnectUntil > 0}
      <div class="banner warn">
        <span class="spinner"></span>
        <span class="grow">Oda sahibiyle bağlantı koptu, yeniden bağlanılıyor… {Math.min(15, Math.max(0, Math.ceil((room.hostReconnectUntil - clock.now) / 1000)))} sn içinde toparlanmazsa oda kapanır.</span>
      </div>
    {/if}
    {#each room.infos as info (info.id)}
      <div class="banner info" role="status">
        <Icon name="info-circle" size={16} />
        <span class="grow">{info.text}</span>
        <button class="btn ghost sm" onclick={() => dismissInfo(info.id)} aria-label="Bildirimi kapat"><Icon name="x" size={14} /></button>
      </div>
    {/each}
    {#if devices.outputMissing || room.outputFailed}
      <div class="banner warn">
        <Icon name="alert-triangle" size={16} />
        <span class="grow">{devices.outputMissing ? 'Seçili hoparlör/kulaklık çıkarıldı; ses duraklatıldı. Hoparlöre kendiliğinden geçilmez.' : 'Seçili çıkış cihazına ses verilemedi; güvenlik için ses kapalı.'}</span>
        <button class="btn" onclick={() => openSettings('audio')}>Cihaz seç</button>
      </div>
    {/if}
    {#if room.micIssue === 'ended'}
      <div class="banner error">
        <Icon name="microphone-off" size={16} />
        <span class="grow">Mikrofon kullanılamıyor (çıkarıldı ya da erişim kesildi).</span>
        <button class="btn" onclick={() => openSettings('audio')}>Mikrofon seç</button>
      </div>
    {:else if room.micIssue === 'muted'}
      <div class="banner warn"><Icon name="microphone-off" size={16} />Mikrofondan ses gelmiyor. Windows ya da başka bir uygulama mikrofonu kesiyor olabilir.</div>
    {/if}
    {#if ptt.lost}
      <div class="banner warn"><Icon name="alert-triangle" size={16} />Bas-konuş tuşu takip edilemiyor; güvenlik için mikrofon kapatıldı.</div>
    {/if}
    {#if room.vadFailed}
      <div class="banner warn">
        <Icon name="alert-triangle" size={16} />
        <span class="grow">Ses algılama başlatılamadı; mikrofon kapalı tutuluyor. Açık mikrofon ya da bas-konuş seçebilirsin.</span>
        <button class="btn" onclick={() => openSettings('talk')}>Konuşma modu</button>
      </div>
    {/if}

    <ScreenStage />

    <div class="grid" class:strip={watching}>
      <!-- ben -->
      <div class="me" class:speaking={room.speaking}>
        <div class="avatar">{initials(settings.nick)}</div>
        <div class="info">
          <div class="name">
            <span class="nick">{settings.nick}</span>
            {#if room.isHost}<span class="crown" title="Oda sahibi"><Icon name="crown" size={14} /></span>{/if}
            <span class="you">sen</span>
          </div>
          <div class="meta">
            {#if system.locked}
              <Icon name="lock" size={13} /> ekran kilitli · mikrofon kapalı
            {:else if room.deafened}
              <Icon name="headphones-off" size={13} /> sağırlaştırdın
            {:else if room.muted}
              <Icon name="microphone-off" size={13} /> mikrofon kapalı
            {:else if settings.mode === 'ptt'}
              <Icon name="keyboard" size={13} /> {ptt.open ? 'konuşuyorsun' : `konuşmak için ${settings.ptt.name}`}
            {:else if settings.mode === 'vad'}
              <Icon name="wave-sine" size={13} /> {room.vadFailed ? 'ses algılama çalışmıyor' : vadMeter.open ? 'konuşuyorsun' : 'ses algılama · konuşunca açılır'}
            {:else}
              <Icon name="microphone" size={13} /> mikrofon açık
            {/if}
          </div>
        </div>
      </div>

      {#each sorted as m (m.id)}
        <MemberCard {m} compact={watching} />
      {/each}

      {#if room.members.length === 0}
        <div class="empty">
          <Icon name="user-plus" size={22} />
          <p>{room.isHost ? 'Henüz kimse yok. Davet kodunu gönder; davet ettiğin kişi cevap kodunu gönderince odaya katılır.' : 'Oda sahibi bekleniyor…'}</p>
        </div>
      {/if}
    </div>

    <div class="bar">
      <button class="icon-btn" class:off={room.muted} onclick={toggleMute} title={room.muted ? 'Mikrofonu aç (Ctrl+M)' : 'Mikrofonu kapat (Ctrl+M)'} aria-label="Mikrofon" aria-pressed={!room.muted}>
        <Icon name={room.muted ? 'microphone-off' : 'microphone'} size={20} />
      </button>
      <button class="icon-btn" class:off={room.deafened} onclick={toggleDeafen} title={room.deafened ? 'Sesi aç (Ctrl+D)' : 'Sağırlaştır (Ctrl+D)'} aria-label="Sağırlaştır" aria-pressed={room.deafened}>
        <Icon name={room.deafened ? 'headphones-off' : 'headphones'} size={20} />
      </button>
      <button class="icon-btn" onclick={() => (shareOpen = true)} disabled={screenShare.shareBlock !== null} title={screenShare.shareBlock ? SHARE_BLOCK[screenShare.shareBlock] : 'Ekran paylaş'} aria-label="Ekran paylaş">
        <Icon name="screen-share" size={20} />
      </button>
      <button class="icon-btn danger" onclick={() => leave()} disabled={room.leaving} title="Odadan ayrıl" aria-label="Ayrıl">
        <Icon name="phone-off" size={20} />
      </button>
    </div>
  </div>

  {#if showPanel}
    <InvitePanel onclose={() => (panelOpen = false)} />
  {/if}

  {#if shareOpen}
    <ScreenStart onclose={() => (shareOpen = false)} />
  {/if}

  {#if room.leaveDialog}
    <LeaveDialog />
  {/if}
</div>

<style>
  .room { position: relative; height: 100%; display: flex; min-height: 0; }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 22px 26px 18px; gap: 14px; }
  .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; }
  .friends-mode { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; justify-content: flex-end; }
  .friends-mode .warn { color: var(--yellow); }
  .grid { flex: 1; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(250px, 100%), 1fr)); gap: 12px; align-content: start; overflow-y: auto; min-height: 0; }
  .strip { flex: none; display: flex; overflow: auto hidden; padding-bottom: 4px; }
  .strip > :global(*) { flex: 0 0 230px; }
  .me { display: flex; gap: 12px; align-items: flex-start; padding: 14px; border-radius: var(--radius-lg); background: var(--bg-2); border: 1px solid var(--line); transition: border-color var(--dur), box-shadow var(--dur); min-width: 0; }
  .me.speaking { border-color: var(--green); box-shadow: 0 0 0 1px var(--green) inset; }
  .me.speaking .avatar { box-shadow: 0 0 0 2px var(--bg-2), 0 0 0 4px var(--green); }
  .avatar { width: 42px; height: 42px; border-radius: 50%; background: var(--bg-3); color: var(--blue-soft); display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 15px; flex: none; transition: box-shadow var(--dur); }
  /* .me içinde: aynı adlı "banner info" bildirimlerini etkilemesin */
  .me .info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .name { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13.5px; min-width: 0; }
  .nick { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .crown { display: inline-flex; color: var(--peach); }
  .you { font-weight: 400; font-size: 11px; color: var(--ink-4); }
  .meta { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); }
  .empty { display: flex; gap: 12px; align-items: center; padding: 14px; border-radius: var(--radius-lg); border: 1px dashed var(--line-2); color: var(--ink-3); font-size: 12.5px; }
  .bar { display: flex; justify-content: center; gap: 10px; padding-top: 6px; }
  .grow { flex: 1; }
</style>
