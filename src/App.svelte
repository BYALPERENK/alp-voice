<script lang="ts">
  import { onMount } from 'svelte'
  import { initAccount } from './lib/account/account.svelte'
  import { initDevices } from './lib/audio/devices.svelte'
  import { initPtt } from './lib/audio/ptt.svelte'
  import { devDemoRoom, initRoom, leave, resumeRoom, room, suspendRoom, toggleDeafen, toggleMute } from './lib/call/room.svelte'
  import { missingFeatures } from './lib/compat'
  import { errText, log } from './lib/log.svelte'
  import { appWindow, call, inTauri, type AppInfo } from './lib/platform'
  import { warmUpCodecs } from './lib/rtc/warmup'
  import { loadSettings, settingsMeta } from './lib/settings.svelte'
  import { initSystem } from './lib/system.svelte'
  import Icon from './ui/Icon.svelte'
  import { screenShare } from './lib/screen/screen.svelte'
  import ScreenAudio from './ui/ScreenAudio.svelte'
  import ScreenBar from './ui/ScreenBar.svelte'
  import Sidebar from './ui/Sidebar.svelte'
  import StatusBar from './ui/StatusBar.svelte'
  import TitleBar from './ui/TitleBar.svelte'
  import Toasts from './ui/Toasts.svelte'
  import { ui } from './ui/ui.svelte'
  import AccountJoin from './ui/views/AccountJoin.svelte'
  import AccountPrompts from './ui/views/AccountPrompts.svelte'
  import FriendDetail from './ui/views/FriendDetail.svelte'
  import Friends from './ui/views/Friends.svelte'
  import Home from './ui/views/Home.svelte'
  import JoinAsks from './ui/views/JoinAsks.svelte'
  import Join from './ui/views/Join.svelte'
  import Room from './ui/views/Room.svelte'
  import Settings from './ui/views/Settings.svelte'

  let info = $state<AppInfo | null>(null)
  // WebView2 gerekli bir özelliği sağlamıyorsa uygulama kullanılamaz; açıkça söylenir.
  const missing = missingFeatures()

  // Odaya girince ya da oda bitince ana görünüme dön; host ayrılma penceresi açılınca da.
  let lastPhase = room.phase
  $effect(() => {
    const p = room.phase
    if ((p === 'in-room' || p === 'ended') && p !== lastPhase) ui.view = 'main'
    lastPhase = p
  })
  $effect(() => {
    if (room.leaveDialog && ui.view !== 'main') ui.view = 'main'
  })

  function onKey(e: KeyboardEvent) {
    const k = e.key.toLowerCase()
    // Tarayıcı kısayolları kapalı: uygulama bir web sayfası gibi davranmasın.
    if (e.key === 'F5' || e.key === 'F7' || (e.ctrlKey && ['r', 'p', 'f', 'g', 'j', 'u', 's', 'o', 'h'].includes(k))) {
      if (!import.meta.env.DEV || k !== 'r') e.preventDefault()
    }
    if (!import.meta.env.DEV && (e.key === 'F12' || (e.ctrlKey && e.shiftKey && ['i', 'j', 'c'].includes(k)))) e.preventDefault()
    if (room.phase === 'in-room' && e.ctrlKey && !e.shiftKey && !e.altKey) {
      if (k === 'm') {
        e.preventDefault()
        toggleMute()
      } else if (k === 'd') {
        e.preventDefault()
        toggleDeafen()
      }
    }
  }

  function onContextMenu(e: MouseEvent) {
    // Metin kutularında (kod yapıştırma) sağ tık menüsü kalır.
    const t = e.target as HTMLElement | null
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return
    if (!import.meta.env.DEV) e.preventDefault()
  }

  function onMouseUp(e: MouseEvent) {
    // Fare yan tuşları WebView'da "geri/ileri" gezinmesi yapmasın.
    if (e.button === 3 || e.button === 4) e.preventDefault()
  }

  onMount(() => {
    if (missing.length > 0) {
      log(`Eksik WebView2 özellikleri: ${missing.join(', ')}`, 'error')
      return
    }
    void warmUpCodecs()
    const stopRoom = initRoom()
    let stopSystem: (() => void) | undefined
    let stopAccount: (() => void) | undefined
    void initSystem({ suspend: () => void suspendRoom(), resume: () => void resumeRoom() }).then((f) => (stopSystem = f))
    void loadSettings().then(() => {
      if (import.meta.env.DEV && location.search.includes('demo=room')) devDemoRoom()
      // Geliştirme demosu yalnızca tarayıcı önizlemesinde ve gerçek köprünün yerine (ikisi birlikte olmaz).
      if (import.meta.env.DEV && !inTauri && location.search.includes('demo=account')) {
        void import('./lib/dev/demo-account').then((m) => m.install(location.search))
      } else {
        // "Sunucuya bağlan" ayarı okunduktan sonra: çevrimdışı görünmeyi seçen bir an bile bağlanmaz.
        void initAccount()
          .then((f) => (stopAccount = f))
          .catch((e) => log(`Hesap başlatılamadı: ${errText(e)}`, 'warn'))
      }
      return initDevices()
    })
    void initPtt()
    call<AppInfo>('app_info')
      .then((i) => {
        info = i
        log(`alp voice ${i.version} · WebView2 ${i.webviewVersion || '?'} · veri klasörü: ${i.dataDir}${i.temporary ? ' (geçici)' : ''}`)
      })
      .catch(() => undefined)

    // Pencere kapatılırken: odadaysak ayrıl (host ise önce devir penceresi).
    let unClose: (() => void) | undefined
    appWindow()
      ?.onCloseRequested(async (e) => {
        if (room.phase !== 'in-room' && room.phase !== 'joining') return
        try {
          const dialogOpened = await leave(true)
          if (dialogOpened) e.preventDefault() // seçim yapılınca pencere kapanacak
        } catch (err) {
          log(`Kapanışta ayrılma: ${errText(err)}`, 'warn')
        }
      })
      .then((u) => (unClose = u))
      .catch(() => undefined)

    return () => {
      stopRoom()
      stopSystem?.()
      stopAccount?.()
      unClose?.()
    }
  })
</script>

<svelte:window onkeydown={onKey} oncontextmenu={onContextMenu} onmouseup={onMouseUp} />

<div class="app" class:exposed={screenShare.view.exposed}>
  <TitleBar />
  <ScreenBar />
  <ScreenAudio />
  <div class="body">
    <Sidebar />
    <main class="main">
      {#if missing.length > 0}
        <div class="unsupported">
          <Icon name="alert-triangle" size={28} />
          <h1>Bu bilgisayarda alp voice çalışamıyor</h1>
          <p>Windows'un WebView2 bileşeni şu özellikleri sağlamıyor:</p>
          <ul>{#each missing as f (f)}<li>{f}</li>{/each}</ul>
          <p class="muted">WebView2 Runtime'ı güncelleyin (Windows Update ya da Microsoft'un sitesinde "WebView2 Runtime" aratarak), sonra uygulamayı yeniden açın.</p>
        </div>
      {:else if !settingsMeta.loaded}
        <div class="loading"><span class="spinner"></span></div>
      {:else if ui.view === 'settings'}
        <Settings {info} />
      {:else if ui.view === 'friends'}
        <Friends />
      {:else if ui.view === 'friend'}
        <FriendDetail />
      {:else if ui.view === 'join'}
        <AccountJoin />
      {:else if room.phase === 'in-room'}
        <Room />
      {:else if room.phase === 'joining'}
        <Join />
      {:else}
        <Home />
      {/if}
      {#if settingsMeta.loaded && missing.length === 0}
        <AccountPrompts />
        <JoinAsks />
        <Toasts />
      {/if}
    </main>
  </div>
  <StatusBar version={info?.version ?? ''} />
</div>

<style>
  .app { height: 100%; display: flex; flex-direction: column; background: var(--bg-0); }
  .body { flex: 1; display: flex; min-height: 0; }
  .main { flex: 1; min-width: 0; background: var(--bg-1); overflow-y: auto; position: relative; }
  .loading { height: 100%; display: flex; align-items: center; justify-content: center; }
  .unsupported { max-width: 560px; margin: 0 auto; padding: 48px 28px; display: flex; flex-direction: column; gap: 10px; color: var(--ink-2); }
  .unsupported :global(svg) { color: var(--red); }
  .unsupported h1 { font-size: 18px; color: var(--ink); }
  .unsupported ul { margin: 0; padding-left: 20px; }
</style>
