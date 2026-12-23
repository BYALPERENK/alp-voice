<script lang="ts">
  // Paylaşım penceresi: hak ve testler sürerken bekletir, sonra ayarları gösterir. Seçici, düğmenin
  // tıklamasının içinde açılır. Görüntü başlayınca ya da paylaşım bitince pencere kendiliğinden kapanır.
  import { QUALITIES, sameQuality, watchable, type Quality } from '../../lib/screen/budget'
  import { HEIGHTS, RATES } from '../../lib/screen/messages'
  import { beginShare, pickSource, screenShare, stopShare } from '../../lib/screen/screen.svelte'
  import { SHARE_END } from '../../lib/screen/text'
  import Dialog from '../Dialog.svelte'

  let { onclose }: { onclose: () => void } = $props()

  const share = $derived(screenShare.view.share)
  let audio = $state(true)
  let chosen = $state<Quality | null>(null)

  beginShare()

  const option = (q: Quality) => share.options.find((o) => sameQuality(o.quality, q))
  const open = (q: Quality) => {
    const o = option(q)
    return !!o && watchable(o.limit)
  }
  // Önerilen: 1080p 30; yoksa açık olanların en yükseği.
  const suggested = $derived(open({ height: 1080, fps: 30 }) ? { height: 1080, fps: 30 } as Quality : QUALITIES.findLast(open) ?? null)
  const quality = $derived(chosen && open(chosen) ? chosen : suggested)
  const limit = $derived(quality ? option(quality)?.limit : undefined)

  $effect(() => {
    if (share.phase === 'live') onclose()
  })

  function cancel() {
    stopShare()
    onclose()
  }
  const why = (q: Quality) => (open(q) ? '' : option(q) ? 'Yükleme hızın bu ayara yetmiyor' : 'Bilgisayarın ya da ekranın bu ayarı kaldırmıyor')
</script>

<Dialog title="Ekran paylaş" width={480} onclose={cancel}>
  {#if screenShare.restart}<p class="warn small">Hızlı ekran yakalama bu bilgisayarda çalışmadı. Uygulamayı kapatıp yeniden aç; sonraki paylaşımda öbür yöntem kullanılır.</p>{/if}
  {#if share.phase === 'off'}
    <p>{SHARE_END[share.ended] || 'Paylaşım başlatılamadı.'}</p>
    <div class="buttons">
      <button class="btn" onclick={cancel}>Kapat</button>
      <button class="btn primary" onclick={beginShare}>Yeniden dene</button>
    </div>
  {:else if share.phase === 'choose' || share.phase === 'picking'}
    <table>
      <thead><tr><th></th>{#each RATES as fps (fps)}<th>{fps} fps</th>{/each}</tr></thead>
      <tbody>
        {#each HEIGHTS as height (height)}
          <tr>
            <th>{height === 2160 ? '4K' : `${height}p`}</th>
            {#each RATES as fps (fps)}
              {@const q = { height, fps }}
              {@const o = option(q)}
              <td>
                <button class="cell" class:on={quality !== null && sameQuality(quality, q)} disabled={!open(q)} title={why(q)} aria-pressed={quality !== null && sameQuality(quality, q)} onclick={() => (chosen = q)}>
                  {!o || !watchable(o.limit) ? '—' : o.limit.sure > 0 ? `${o.limit.sure}${o.limit.open ? '+' : ''} kişi` : '1 denenir'}
                </button>
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
    {#if limit}
      <p class="muted small">
        {limit.sure === 0 ? 'Bu ayarla 1 kişi denenebilir.' : limit.open ? `Bu ayarla en az ${limit.sure} kişi izleyebilir, bağlantın yeterse daha fazlası.` : `Bu ayarla en çok ${limit.sure} kişi izleyebilir.`}
      </p>
    {/if}
    <label class="check"><input type="checkbox" bind:checked={audio} />Bilgisayar sesini de paylaş</label>
    {#if audio}
      <p class="muted small">Bilgisayarındaki öbür sesler de gider: müzik, bildirimler, başka görüşmeler. Açılan pencerede "Sistem sesiyle paylaş" anahtarını da aç. Kulaklık önerilir.</p>
    {/if}
    {#if share.software}<p class="warn small">Ekran kartın kullanılamıyor, işlemci kullanılacak; oyunda yavaşlama olabilir.</p>{/if}
    {#if share.pickFailed && !screenShare.restart}<p class="warn small">Ekran seçilmedi ya da açılamadı. Yeniden seçebilirsin.</p>{/if}
    <p class="muted small">Odadakiler ve sonradan katılanlar izleyebilir.</p>
    <div class="buttons">
      <button class="btn" onclick={cancel}>Vazgeç</button>
      <button class="btn primary" disabled={!quality || share.phase === 'picking'} onclick={() => quality && pickSource(quality, audio)}>Ekran veya pencere seç</button>
    </div>
  {:else}
    <p class="wait">
      <span class="spinner"></span>
      {share.phase === 'asking' ? 'Oda sahibine soruluyor…' : share.phase === 'starting' ? 'Paylaşım başlatılıyor…' : screenShare.test === 'hardware' ? 'Bilgisayarın ölçülüyor…' : 'İnternetin ölçülüyor…'}
    </p>
    <div class="buttons"><button class="btn" onclick={cancel}>Vazgeç</button></div>
  {/if}
</Dialog>

<style>
  table { border-collapse: separate; border-spacing: 6px; margin: -6px; }
  th { font-weight: 600; font-size: 12px; color: var(--ink-3); text-align: left; padding: 0 4px; }
  thead th { text-align: center; }
  .cell { width: 100%; height: 32px; border-radius: var(--radius); border: 1px solid var(--line-2); background: var(--bg-2); color: var(--ink); font-size: 12px; }
  .cell:hover:not(:disabled) { border-color: var(--blue); }
  .cell.on { background: var(--blue); border-color: var(--blue); color: var(--blue-ink); font-weight: 600; }
  .cell:disabled { opacity: 0.4; }
  .check { display: flex; align-items: center; gap: 8px; }
  .wait { display: flex; align-items: center; gap: 10px; }
  .warn { color: var(--yellow); }
</style>
