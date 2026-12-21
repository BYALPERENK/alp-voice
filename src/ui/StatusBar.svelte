<script lang="ts">
  import { account } from '../lib/account/account.svelte'
  import { statusText, statusTone } from '../lib/account/text'
  import { ptt } from '../lib/audio/ptt.svelte'
  import { room } from '../lib/call/room.svelte'
  import { settings, settingsMeta } from '../lib/settings.svelte'
  import { system } from '../lib/system.svelte'
  import Icon from './Icon.svelte'

  let { version = '' }: { version?: string } = $props()
  const inRoom = $derived(room.phase === 'in-room')
  const failed = $derived(room.members.filter((m) => m.link === 'failed').length)
  const linked = $derived(room.members.some((m) => m.link === 'connected'))
  const acc = $derived(account.view?.state.kind === 'ready' ? account.view : null)
  const accTone = $derived(acc ? statusTone(acc.status) : 'idle')
</script>

<footer class="statusbar">
  {#if inRoom}
    <span class="item ok" title="Ses, kişiler arasında doğrudan ve şifreli (DTLS-SRTP) akıyor; arada sunucu yok">
      <Icon name="lock" size={12} stroke={2} /> Uçtan uca şifreli{linked ? ' · doğrudan bağlantı' : ''}
    </span>
    {#if failed > 0}<span class="item bad">{failed} kişiyle bağlantı yok</span>{/if}
    {#if system.locked}<span class="item">Ekran kilitli · mikrofon kapalı</span>{/if}
  {:else}
    <span class="item">Odada değilsin</span>
  {/if}
  <span class="item">
    {#if settings.mode === 'ptt'}
      Bas-konuş: {settings.ptt.name}{#if ptt.lost}<span class="bad"> · takip kesildi</span>{/if}
    {:else if settings.mode === 'vad'}
      Ses algılama
    {:else}
      Açık mikrofon
    {/if}
  </span>
  {#if acc}
    <span class="item" class:bad={accTone === 'warn' || accTone === 'bad'} title="Buluşma sunucusu: {acc.server}">
      <span class="dot {accTone === 'ok' ? 'green' : accTone === 'idle' ? 'none' : accTone === 'warn' ? 'yellow' : 'red'}"></span>{statusText(acc.status)}
    </span>
  {/if}
  {#if !system.online}<span class="item bad"><Icon name="wifi-off" size={12} stroke={2} /> Ağ bağlantısı yok</span>{/if}
  {#if !settingsMeta.persistent}<span class="item bad">Ayarlar kaydedilemiyor</span>{/if}
  {#if version}<span class="item right">v{version}</span>{/if}
</footer>

<style>
  .statusbar {
    height: 26px;
    flex: none;
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 0 12px;
    font-size: 11px;
    color: var(--ink-4);
    background: var(--bg-0);
    border-top: 1px solid var(--line);
  }
  .statusbar { overflow: hidden; }
  .item { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; min-width: 0; }
  .item.ok { color: var(--ink-3); }
  .bad { color: var(--yellow); }
  .right { margin-left: auto; }
</style>
