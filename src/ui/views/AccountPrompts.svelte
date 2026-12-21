<script lang="ts">
  // Hesabın kullanıcı kararı bekleyen durumları (docs/UYELIK.md §3.5, §5):
  // - bilinmeyen bilgisayar: "Burada kullanılsın mı?" (cevap zorunlu, bağlantı cevaptan sonra)
  // - hesap başka yerde açık: "Buraya geçilsin mi?"
  // - kurtarmadan sonra liste yedeği: tarih ve kişi sayısı gösterilir, karar kullanıcınındır.
  import { account, answerMachine, finishRestore, takeover } from '../../lib/account/account.svelte'
  import { dateText } from '../../lib/account/text'
  import { settings } from '../../lib/settings.svelte'
  import Dialog from '../Dialog.svelte'
  import Icon from '../Icon.svelte'
  import { openSettings } from '../ui.svelte'

  const view = $derived(account.view)
  const machine = $derived(view?.state.kind === 'machine-question')
  const busyStop = $derived(view?.status.kind === 'stopped' && view.status.stop.kind === 'busy')
  const restore = $derived(view?.state.kind === 'ready' && view.restorePending && view.backup ? view.backup : null)

  // "Burada kalma" ya da "Tamam" denince aynı durum için yeniden sorulmaz; durum değişince sıfırlanır.
  let busyDismissed = $state(false)
  $effect(() => {
    if (!busyStop) busyDismissed = false
  })

  let working = $state(false)
  let error = $state('')
  let confirmDelete = $state(false)

  async function run(f: () => Promise<{ ok: boolean; text?: string }>) {
    if (working) return
    working = true
    error = ''
    const r = await f()
    working = false
    if (!r.ok && r.text) error = r.text
  }
</script>

{#if machine}
  <Dialog title="Bu hesap burada kullanılsın mı?">
    <p class="small">
      Bu klasördeki hesap (<b>{view?.nick || settings.nick || 'adsız'}</b>) bu bilgisayarda daha önce kullanılmamış. Klasör başka bir bilgisayardan kopyalanmış olabilir.
      Hesap senin değilse bu kopyadan sil; sunucudaki kayıt etkilenmez.
    </p>
    {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
    <div class="buttons">
      {#if confirmDelete}
        <button class="btn ghost" onclick={() => (confirmDelete = false)} disabled={working}>Vazgeç</button>
        <button class="btn danger" onclick={() => run(() => answerMachine(false))} disabled={working}>Evet, bu kopyadan sil</button>
      {:else}
        <button class="btn ghost" onclick={() => (confirmDelete = true)} disabled={working}>Hesabı bu kopyadan sil</button>
        <button class="btn primary" onclick={() => run(() => answerMachine(true))} disabled={working}>{#if working}<span class="spinner"></span>{/if}Kullan</button>
      {/if}
    </div>
  </Dialog>
{:else if busyStop && !busyDismissed}
  <Dialog title="Hesabın başka bir yerde açık" onclose={working ? undefined : () => (busyDismissed = true)}>
    <p class="small">Bu hesap şu an başka bir bilgisayarda ya da başka bir alp voice kopyasında sunucuya bağlı. Buraya geçersen diğer taraf sunucudan düşer; süren görüşmesi devam eder.</p>
    {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
    <div class="buttons">
      <button class="btn ghost" onclick={() => (busyDismissed = true)} disabled={working}>Şimdilik bağlanma</button>
      <button class="btn primary" onclick={() => run(takeover)} disabled={working}>Buraya geç</button>
    </div>
  </Dialog>
{:else if restore}
  <Dialog title="Arkadaş listeni geri yükle" width={600}>
    {#if restore.kind === 'found'}
      <p class="small">Sunucuda şifreli bir liste yedeği bulundu: <b>{restore.friends} kişi</b>, son güncelleme <b>{dateText(restore.updated)}</b>.</p>
      <p class="muted small">Yedeği yalnızca senin anahtarın açabilir. Klasörünün başkasının eline geçtiğini düşünüyorsan <b>tek tek onaylayarak</b> yükle: her kişiyi tanıdığını onaylayana kadar etkin olmaz (klasörü alan kişi kendini listene eklemiş olabilir).</p>
    {:else if restore.kind === 'missing'}
      <p class="small">Sunucuda liste yedeği yok. Arkadaşlarını yeniden eklemen gerekir.</p>
    {:else}
      <p class="small">Sunucudaki liste yedeği açılamadı ya da bozuk. Arkadaşlarını yeniden eklemen gerekir.</p>
    {/if}
    {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
    <div class="buttons wrap">
      {#if restore.kind === 'found'}
        <button class="btn ghost" onclick={() => run(() => finishRestore('skip', null))} disabled={working}>Yedeği atla</button>
        <button class="btn" onclick={() => run(() => finishRestore('restore-unconfirmed', restore.id))} disabled={working}>Tek tek onaylayarak yükle</button>
        <button class="btn primary" onclick={() => run(() => finishRestore('restore', restore.id))} disabled={working}>Tümünü etkinleştirerek yükle</button>
      {:else}
        <button class="btn primary" onclick={() => run(() => finishRestore('skip', null))} disabled={working}>Tamam</button>
      {/if}
    </div>
  </Dialog>
{/if}

{#if view?.status.kind === 'stopped' && view.status.stop.kind === 'replaced' && view.status.stop.reason === 'takeover'}
  <div class="corner banner warn" role="status">
    <Icon name="device-desktop" size={16} />
    <span class="grow">Hesabın başka bir yerde açıldı. Sen değilsen anahtarını yenile.</span>
    <button class="btn" onclick={() => openSettings('account')}>Hesap</button>
  </div>
{/if}

<style>
  b { font-weight: 600; }
  .grow { flex: 1; min-width: 0; }
  .buttons.wrap { flex-wrap: wrap; }
  /* Ana alanın üstünde sabit (başlık çubuğu 34 px, kenar çubuğu 208 px). */
  .corner { position: fixed; left: 224px; right: 16px; top: 46px; z-index: 5; max-width: 640px; margin: 0 auto; }
</style>
