<script lang="ts">
  import { deviceLabel, devices } from '../lib/audio/devices.svelte'
  import { room } from '../lib/call/room.svelte'
  import { MAX_ROOM_SIZE } from '../lib/call/protocol'
  import { settings } from '../lib/settings.svelte'
  import Icon from './Icon.svelte'
  import { openSettings, ui } from './ui.svelte'

  const inRoom = $derived(room.phase === 'in-room')
  const hostNick = $derived(room.members.find((m) => m.id === room.hostId)?.nick ?? '')
  const label = $derived(inRoom ? (room.isHost ? 'Odam' : hostNick ? `Sahibi: ${hostNick}` : 'Oda') : room.phase === 'joining' ? 'Katılınıyor' : 'Ana sayfa')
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
  .sidebar { width: 208px; flex: none; display: flex; flex-direction: column; background: var(--bg-0); border-right: 1px solid var(--line); padding: 8px; }
  .group { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
  .label { font-size: 10.5px; letter-spacing: 0.06em; color: var(--ink-4); padding: 8px 10px 4px; font-weight: 600; }
  .spacer { flex: 1; }
  .nav-item { display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border: 0; border-radius: var(--radius); background: transparent; color: var(--ink-2); text-align: left; transition: background var(--dur), color var(--dur); }
  .nav-item:hover { background: #121d30; color: var(--ink); }
  .nav-item.active { background: var(--bg-2); color: var(--ink); }
  .nav-item.active :global(.icon) { color: var(--blue); }
  .nav-item.device { font-size: 12px; height: 30px; color: var(--ink-3); }
  .grow { flex: 1; min-width: 0; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .warn { color: var(--yellow); }
  .count { font-size: 11px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
</style>
