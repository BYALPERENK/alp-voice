<script lang="ts">
  import { deviceLabel, devices } from '../lib/audio/devices.svelte'
  import { account } from '../lib/account/account.svelte'
  import { friendStatus, shortId, statusText, statusTone } from '../lib/account/text'
  import type { Friend } from '../lib/account/types'
  import { friendJoinBlock, joinFriend, room } from '../lib/call/room.svelte'
  import { MAX_ROOM_SIZE } from '../lib/call/protocol'
  import { settings } from '../lib/settings.svelte'
  import Icon from './Icon.svelte'
  import { openFriend, openSettings, ui } from './ui.svelte'

  const inRoom = $derived(room.phase === 'in-room')
  const hostNick = $derived(room.members.find((m) => m.id === room.hostId)?.nick ?? '')
  const label = $derived(inRoom ? (room.isHost ? 'Odam' : hostNick ? `Sahibi: ${hostNick}` : 'Oda') : room.phase === 'joining' ? 'Katılınıyor' : 'Ana sayfa')

  const view = $derived(account.view)
  const ready = $derived(view?.state.kind === 'ready')
  const tone = $derived(view ? statusTone(view.status) : 'idle')
  // Sıra: odada olanlar, çevrimiçi olanlar, diğerleri; her grupta ada göre.
  const rank = (f: Friend) => (f.conflict || !f.confirmed ? 3 : f.room ? 0 : f.online && f.mutual ? 1 : 2)
  const friends = $derived(
    [...(view?.friends ?? [])].sort((a, b) => rank(a) - rank(b) || a.nick.localeCompare(b.nick, 'tr')),
  )
  function join(f: Friend) {
    ui.view = 'main'
    void joinFriend(f.account, f.nick)
  }
  const dot = (f: Friend) => (f.conflict ? 'red' : !f.confirmed || !f.mutual ? 'yellow' : f.online ? 'green' : 'none')
  /** Aynı adı taşıyan birden çok arkadaş varsa satırda kimlik özeti de gösterilir (UYELIK §3.4). */
  const dupes = $derived.by(() => {
    const seen = new Map<string, number>()
    for (const f of friends) seen.set(f.nick, (seen.get(f.nick) ?? 0) + 1)
    return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k))
  })
</script>

<nav class="sidebar">
  <div class="group">
    <div class="label">ODA</div>
    <button class="nav-item" class:active={ui.view === 'main'} onclick={() => (ui.view = 'main')}>
      <Icon name={inRoom ? 'headphones' : room.phase === 'joining' ? 'login-2' : 'home'} />
      <span class="grow ellipsis" title={label}>{label}</span>
      {#if inRoom}<span class="count">{1 + room.members.length}/{MAX_ROOM_SIZE}</span>{:else if room.phase === 'joining'}<span class="spinner"></span>{/if}
    </button>
  </div>

  {#if account.available && view}
    <div class="group friends">
      <div class="label row">
        <span class="grow">ARKADAŞLAR</span>
        {#if ready}<span class="dot {tone === 'ok' ? 'green' : tone === 'idle' ? 'none' : tone === 'warn' ? 'yellow' : 'red'}" title={statusText(view.status)}></span>{/if}
      </div>
      {#if ready}
        <div class="list">
          {#each friends as f (f.account)}
            <div class="friend-row">
            <button
              class="nav-item friend"
              class:active={ui.view === 'friend' && ui.friend === f.account}
              class:dim={!f.online || !f.mutual}
              title="{f.nick} · {friendStatus(f)}"
              aria-label="{f.nick}{dupes.has(f.nick) ? ` (${shortId(f.account)})` : ''}, {friendStatus(f)}"
              onclick={() => openFriend(f.account)}
            >
              <span class="dot {dot(f)}"></span>
              <span class="grow ellipsis">{f.nick}{#if dupes.has(f.nick)} <span class="sid mono">{shortId(f.account).slice(0, 4)}</span>{/if}</span>
              {#if f.conflict}<Icon name="alert-triangle" size={14} />{:else if f.room}<span class="count">{f.room.count}/{MAX_ROOM_SIZE}</span>{:else if !f.confirmed || !f.mutual}<Icon name="clock" size={14} />{/if}
            </button>
            {#if f.room && !friendJoinBlock(f)}
              <button class="join-btn" title="{f.nick} kişisinin odasına {f.room.mode === 'open' ? 'katıl' : 'katılmak iste'}" aria-label="{f.nick}{dupes.has(f.nick) ? ` (${shortId(f.account)})` : ''} kişisinin odasına {f.room.mode === 'open' ? 'katıl' : 'katılmak iste'}" onclick={() => join(f)}>
                <Icon name="login-2" size={14} />
              </button>
            {/if}
            </div>
          {/each}
          {#if view.redeemPending}
            <div class="nav-item pending" title="Arkadaş kodu gönderiliyor">
              <span class="spinner"></span><span class="grow ellipsis">{view.redeemPending.nick}</span>
            </div>
          {/if}
        </div>
        <button class="nav-item add" class:active={ui.view === 'friends'} onclick={() => (ui.view = 'friends')}>
          <Icon name="user-plus" />
          <span class="grow">Arkadaş ekle</span>
          {#if view.invites.length > 0}<span class="count" title="Açık davetlerin">{view.invites.length}</span>{/if}
        </button>
      {:else if view.state.kind === 'none'}
        <button class="nav-item add" class:active={ui.view === 'join'} onclick={() => (ui.view = 'join')}>
          <Icon name="user-plus" />
          <span class="grow">Üye ol</span>
        </button>
      {:else if view.state.kind === 'machine-question'}
        <div class="note small">Hesap bu bilgisayarda kullanılmayı bekliyor.</div>
      {:else}
        <button class="nav-item add" onclick={() => openSettings('account')}>
          <Icon name="alert-triangle" />
          <span class="grow">Hesap açılamıyor</span>
        </button>
      {/if}
    </div>
  {/if}

  <div class="group">
    <div class="label">CİHAZLAR</div>
    <button class="nav-item device" title="Mikrofon" onclick={() => openSettings('audio')}>
      <Icon name="microphone" />
      <span class="grow ellipsis" class:warn={devices.inputMissing}>{deviceLabel(devices.inputs, settings.input.id)}</span>
    </button>
    <button class="nav-item device" title="Hoparlör / kulaklık" onclick={() => openSettings('audio')}>
      <Icon name="headphones" />
      <span class="grow ellipsis" class:warn={devices.outputMissing}>{deviceLabel(devices.outputs, settings.output.id)}</span>
    </button>
  </div>

  <div class="spacer"></div>

  <div class="group">
    <button class="nav-item" class:active={ui.view === 'settings'} onclick={() => openSettings(ui.settingsTab)}>
      <Icon name="settings" />
      <span class="grow">Ayarlar</span>
    </button>
  </div>
</nav>

<style>
  .sidebar { width: 208px; flex: none; display: flex; flex-direction: column; background: var(--bg-0); border-right: 1px solid var(--line); padding: 8px; min-height: 0; }
  .group { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
  /* Arkadaş listesi uzarsa yalnızca liste kayar; cihazlar ve ayarlar yerinde kalır. */
  .group.friends { min-height: 0; flex: 0 1 auto; }
  .list { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; min-height: 0; }
  .label { font-size: 10.5px; letter-spacing: 0.06em; color: var(--ink-4); padding: 8px 10px 4px; font-weight: 600; }
  .label.row { display: flex; align-items: center; gap: 6px; }
  .spacer { flex: 1; }
  .nav-item { display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border: 0; border-radius: var(--radius); background: transparent; color: var(--ink-2); text-align: left; transition: background var(--dur), color var(--dur); flex: none; }
  .nav-item:hover { background: #121d30; color: var(--ink); }
  .nav-item.active { background: var(--bg-2); color: var(--ink); }
  .nav-item.active :global(.icon) { color: var(--blue); }
  .nav-item.device { font-size: 12px; height: 30px; color: var(--ink-3); }
  .nav-item.friend { height: 30px; gap: 9px; flex: 1; min-width: 0; }
  .friend-row { display: flex; align-items: center; gap: 2px; flex: none; }
  .join-btn { flex: none; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center; border: 0; border-radius: var(--radius); background: transparent; color: var(--green); cursor: pointer; }
  .join-btn:hover, .join-btn:focus-visible { background: var(--bg-2); }
  .nav-item.friend.dim { color: var(--ink-3); }
  .nav-item.friend :global(.icon) { color: var(--ink-4); }
  .nav-item.pending { height: 30px; gap: 9px; color: var(--ink-3); }
  .nav-item.pending .spinner { width: 10px; height: 10px; border-width: 1.5px; }
  .nav-item.add { color: var(--ink-3); height: 30px; }
  .note { padding: 4px 10px; color: var(--ink-3); }
  .grow { flex: 1; min-width: 0; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .warn { color: var(--yellow); }
  .count { font-size: 11px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .sid { font-size: 10.5px; color: var(--yellow); }
</style>
