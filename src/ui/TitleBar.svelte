<script lang="ts">
  import { onMount } from 'svelte'
  import { appWindow } from '../lib/platform'
  import { room } from '../lib/call/room.svelte'
  import Icon from './Icon.svelte'

  let maximized = $state(false)
  const win = appWindow()

  const subtitle = $derived(
    room.phase !== 'in-room' ? '' : room.members.length === 1 ? room.members[0].nick : `Oda · ${1 + room.members.length} kişi`,
  )

  onMount(() => {
    if (!win) return
    let un: (() => void) | undefined
    const sync = () => win.isMaximized().then((m) => (maximized = m)).catch(() => undefined)
    void sync()
    win.onResized(sync).then((u) => (un = u)).catch(() => undefined)
    return () => un?.()
  })
</script>

<header class="titlebar" data-tauri-drag-region>
  <div class="brand" data-tauri-drag-region>
    <img src="/favicon.svg" alt="" width="16" height="16" data-tauri-drag-region />
    <span class="name" lang="en" data-tauri-drag-region>alp voice</span>
    {#if subtitle}<span class="sep" data-tauri-drag-region>—</span><span class="sub" data-tauri-drag-region>{subtitle}</span>{/if}
  </div>
  <div class="controls">
    <button class="wc" aria-label="Simge durumuna küçült" title="Küçült" onclick={() => win?.minimize()}>
      <Icon name="minus" size={16} stroke={1.5} />
    </button>
    <button class="wc" aria-label={maximized ? 'Önceki boyut' : 'Ekranı kapla'} title={maximized ? 'Önceki boyut' : 'Ekranı kapla'} onclick={() => win?.toggleMaximize()}>
      <Icon name={maximized ? 'squares' : 'square'} size={13} stroke={1.5} />
    </button>
    <button class="wc close" aria-label="Kapat" title="Kapat" onclick={() => win?.close()}>
      <Icon name="x" size={16} stroke={1.5} />
    </button>
  </div>
</header>

<style>
  .titlebar {
    height: 34px;
    display: flex;
    align-items: center;
    background: var(--bg-0);
    border-bottom: 1px solid var(--line);
    flex: none;
  }
  .brand { display: flex; align-items: center; gap: 8px; padding-left: 12px; font-size: 12px; color: var(--ink-2); flex: 1; height: 100%; min-width: 0; }
  .brand img { border-radius: 4px; }
  /* Yalnızca üst barda büyük harf (metin "alp voice" kalır; ekran okuyucu ve kopyalama için) */
  .name { text-transform: uppercase; letter-spacing: 0.08em; font-size: 11.5px; }
  .sep { color: var(--ink-4); }
  .sub { color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .controls { display: flex; height: 100%; }
  .wc {
    width: 46px; height: 100%;
    display: flex; align-items: center; justify-content: center;
    border: 0; background: transparent; color: var(--ink-3);
    transition: background var(--dur), color var(--dur);
  }
  .wc:hover { background: #18243a; color: var(--ink); }
  .wc.close:hover { background: #c42b1c; color: #fff; }
</style>
