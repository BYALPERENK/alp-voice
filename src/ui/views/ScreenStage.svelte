<script lang="ts">
  // İzleme alanı. Ses burada değil, `ScreenAudio` içinde çalar.
  import { errText, log } from '../../lib/log.svelte'
  import { room } from '../../lib/call/room.svelte'
  import { dismissEnds, screenShare, stopWatching } from '../../lib/screen/screen.svelte'
  import { WATCH_END, WATCH_WARN, qualityText } from '../../lib/screen/text'
  import Icon from '../Icon.svelte'

  const HIDE_MS = 2_500

  const watch = $derived(screenShare.view.watch)
  const remote = $derived(screenShare.view.remote)
  const owner = $derived(room.members.find((m) => m.id === remote?.owner)?.nick ?? '')

  let stage = $state<HTMLDivElement>()
  let video = $state<HTMLVideoElement>()
  let full = $state(false)
  // Tam ekranda fare durunca düğmeler ve imleç gizlenir.
  let idle = $state(false)
  let timer: ReturnType<typeof setTimeout> | undefined

  $effect(() => {
    if (video) video.srcObject = screenShare.stream
  })
  $effect(() => () => clearTimeout(timer))

  function moved() {
    idle = false
    clearTimeout(timer)
    timer = setTimeout(() => (idle = true), HIDE_MS)
  }
  function toggleFull() {
    const p = document.fullscreenElement ? document.exitFullscreen() : stage?.requestFullscreen()
    p?.catch((e) => log(`Tam ekran açılamadı: ${errText(e)}`, 'warn'))
  }
</script>

<svelte:document
  onfullscreenchange={() => ((full = document.fullscreenElement === stage), moved())}
  onkeydown={(e) => full && e.key === 'Escape' && toggleFull()}
/>

{#if watch.phase === 'off' && WATCH_END[watch.ended]}
  <div class="banner info" role="status">
    <Icon name="info-circle" size={16} /><span class="grow">{WATCH_END[watch.ended]}</span>
    <button class="btn ghost sm" onclick={dismissEnds} aria-label="Bildirimi kapat"><Icon name="x" size={14} /></button>
  </div>
{/if}

{#if watch.phase !== 'off'}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="stage" class:hide={full && idle} bind:this={stage} onpointermove={moved} ondblclick={toggleFull}>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} autoplay playsinline muted></video>
    {#if watch.phase !== 'playing'}
      <div class="over"><span class="spinner"></span>{watch.phase === 'queued' ? 'Sırada…' : watch.phase === 'paused' ? 'Duraklatıldı…' : 'Bağlanıyor…'}</div>
    {/if}
    {#if WATCH_WARN[watch.warn]}<div class="note" role="status"><Icon name="alert-triangle" size={14} />{WATCH_WARN[watch.warn]}</div>{/if}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="tools" ondblclick={(e) => e.stopPropagation()}>
      <span class="who">{owner}{#if remote?.info}&nbsp;· {qualityText(remote.info)}{/if}</span>
      {#if remote?.info?.audio}
        <button class="btn ghost sm" onclick={() => (screenShare.muted = !screenShare.muted)} aria-label={screenShare.muted ? 'Paylaşılan sesi aç' : 'Paylaşılan sesi kapat'} aria-pressed={screenShare.muted}><Icon name={screenShare.muted ? 'volume-off' : 'volume'} size={15} /></button>
        <input type="range" min="0" max="1" step="0.05" bind:value={screenShare.volume} aria-label="Paylaşılan sesin düzeyi" />
      {/if}
      <button class="btn ghost sm" onclick={toggleFull} aria-label={full ? 'Tam ekrandan çık' : 'Tam ekran'} title={full ? 'Tam ekrandan çık (Esc)' : 'Tam ekran'}><Icon name={full ? 'minimize' : 'maximize'} size={15} /></button>
      <button class="btn sm" onclick={stopWatching}>İzlemeyi bırak</button>
    </div>
  </div>
{/if}

<style>
  .grow { flex: 1; }
  .stage { position: relative; flex: 1; min-height: 180px; background: #000; border-radius: var(--radius-lg); overflow: hidden; }
  .stage:fullscreen { border-radius: 0; }
  .hide { cursor: none; }
  video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .over { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 10px; color: var(--ink-2); background: rgba(0, 0, 0, 0.45); }
  .note { position: absolute; left: 10px; top: 10px; display: flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: var(--radius); background: rgba(11, 19, 32, 0.8); color: var(--yellow); font-size: 12.5px; }
  .tools { position: absolute; right: 10px; bottom: 10px; max-width: calc(100% - 20px); display: flex; align-items: center; gap: 6px; padding: 5px 6px 5px 10px; border-radius: var(--radius); background: rgba(11, 19, 32, 0.8); color: var(--ink-2); font-size: 12px; opacity: 0; transition: opacity var(--dur); }
  .stage:hover .tools { opacity: 1; }
  .hide .tools { opacity: 0; }
  /* Klavyeyle gezilirken hep görünür */
  .tools:has(:focus-visible) { opacity: 1 !important; }
  .who { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tools input { width: 90px; accent-color: var(--blue); }
</style>
