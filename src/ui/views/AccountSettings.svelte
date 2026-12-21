<script lang="ts">
  // Ayarlar → Hesap: sunucu bağlantısı, durum ve hesap işlemleri (anahtar yenileme, yeniden kayıt,
  // silme). Kurtarma kodu yalnızca kutuya yapıştırılır; işlem bitince kutu temizlenir.
  import {
    account,
    deleteFromServer,
    deleteLocal,
    recover,
    reregister,
    retryConnection,
    setConnect,
    takeover,
    toast,
  } from '../../lib/account/account.svelte'
  import { errorText, shortId, statusText, statusTone } from '../../lib/account/text'
  import { codeKind, wrongBoxText } from '../../lib/codekind'
  import { settings } from '../../lib/settings.svelte'
  import Icon from '../Icon.svelte'
  import { ui } from '../ui.svelte'
  import JoinModePicker from './JoinModePicker.svelte'

  const view = $derived(account.view)
  const status = $derived(view?.status ?? { kind: 'off' as const })
  const stop = $derived(status.kind === 'stopped' ? status.stop : null)
  const tone = $derived(statusTone(status))
  /** Sunucu hesabı tanımıyor ya da kayıt olmadı: yeni üyelik davetiyle yeniden kayıt. */
  const needsReregister = $derived(
    stop?.kind === 'unknown-account' || stop?.kind === 'register-failed' || (stop?.kind === 'replaced' && stop.reason === 'deleted'),
  )
  /** Bu kopyanın anahtarı geçersiz: kurtarma koduyla yenilenir. */
  const needsRenew = $derived(stop?.kind === 'stale-cert' || stop?.kind === 'cert-conflict')

  /** Hesap işlemleri birbirini dışlar: biri sürerken diğerleri başlatılamaz. */
  let busy = $state(false)
  let error = $state('')
  /** İstenen (ayar) ile uygulanan (Rust) bağlantı değeri farklı. */
  const connectMismatch = $derived(view?.state.kind === 'ready' && view.connect !== settings.account.connect)

  // ---------- yeniden kayıt ----------
  let inviteText = $state('')
  async function doReregister() {
    if (busy) return
    error = ''
    const kind = codeKind(inviteText)
    if (kind && kind !== 'membership') {
      error = wrongBoxText(kind, true)
      if (kind === 'recovery') inviteText = ''
      return
    }
    busy = true
    const r = await reregister(inviteText)
    busy = false
    if (r.ok) inviteText = ''
    else error = r.text
  }

  // ---------- kurtarma koduyla işlemler ----------
  type CodeAction = 'renew' | 'delete-server'
  let action = $state<CodeAction | null>(null)
  let recoveryText = $state('')

  function openAction(a: CodeAction) {
    action = action === a ? null : a
    recoveryText = ''
    error = ''
  }

  async function runCodeAction() {
    if (busy) return
    error = ''
    const kind = codeKind(recoveryText)
    if (kind && kind !== 'recovery') {
      error = wrongBoxText(kind, true)
      return
    }
    busy = true
    if (action === 'renew') {
      const r = await recover(recoveryText, '')
      if (r.ok) {
        toast(r.value.kind === 'online' ? 'Anahtarın yenilendi; eski kopyalar artık bağlanamaz.' : 'Yeni anahtar kaydedildi; bağlanınca geçerli olacak.', 'ok')
        action = null
      } else error = r.text
    } else if (action === 'delete-server') {
      const r = await deleteFromServer(recoveryText)
      if (r.ok) {
        toast('Hesabın sunucudan ve bu klasörden silindi.', 'info')
        action = null
        ui.view = 'main'
      } else error = r.text
    }
    recoveryText = ''
    busy = false
  }

  // ---------- yerel silme ----------
  let confirmLocal = $state(false)
  async function doDeleteLocal() {
    if (busy) return
    busy = true
    const r = await deleteLocal()
    busy = false
    confirmLocal = false
    if (r.ok) toast('Hesap bu klasörden silindi. Sunucudaki kaydı duruyor; kurtarma koduyla geri getirebilirsin.', 'info')
    else error = r.text
  }

  async function simple(f: () => Promise<{ ok: boolean; text?: string }>) {
    if (busy) return
    busy = true
    error = ''
    const r = await f()
    busy = false
    if (!r.ok && r.text) error = r.text
  }
</script>

{#if !account.available || !view}
  <section class="group"><p class="muted small">Hesap özellikleri yalnızca uygulamada çalışır.</p></section>
{:else if view.state.kind === 'none'}
  <section class="group">
    <h2>Hesap</h2>
    <p class="muted small">Bu klasörde hesap yok. Üyelik isteğe bağlıdır: üye olunca arkadaş listen olur ve arkadaşlarının çevrimiçi ve oda durumunu görürsün.</p>
    <div class="row"><button class="btn primary" onclick={() => (ui.view = 'join')}><Icon name="user-plus" size={16} />Üye ol</button></div>
  </section>
{:else if view.state.kind === 'locked'}
  <section class="group">
    <h2>Hesap</h2>
    <div class="banner warn"><Icon name="alert-triangle" size={16} /><span class="grow">{errorText({ code: 'locked', lock: view.state.lock })}</span></div>
  </section>
{:else}
  <section class="group">
    <h2>Hesap</h2>
    <dl>
      <dt>Sunucu</dt><dd class="mono selectable">{view.server}</dd>
      <dt>Kimlik</dt><dd><span class="mono selectable">{view.account ? shortId(view.account) : ''}</span> <span class="muted small">(arkadaşların aynı adlı kişileri bununla ayırt eder)</span></dd>
      <dt>Takma ad</dt><dd>{view.nick} <button class="link" onclick={() => (ui.settingsTab = 'profile')}>değiştir</button></dd>
      <dt>Durum</dt><dd class="status {tone}"><span class="dot {tone === 'ok' ? 'green' : tone === 'idle' ? 'none' : tone === 'warn' ? 'yellow' : 'red'}"></span>{statusText(status)}</dd>
      {#if view.rights !== null}<dt>Üyelik daveti</dt><dd>{view.rights === 'unlimited' ? 'sınırsız (yönetici)' : view.rights === 0 ? 'hakkın yok' : `${view.rights} hak`}</dd>{/if}
    </dl>

    {#if status.kind === 'waiting'}
      <p class="muted small">Sunucuya ulaşılamıyor (ağ bağlantısı yok, sunucu kapalı ya da ağ engelliyor). Kendiliğinden yeniden denenecek; ayrıntı Tanılama günlüğünde. <button class="link" onclick={() => simple(retryConnection)} disabled={busy}>Şimdi dene</button></p>
    {/if}
    {#if stop?.kind === 'busy'}
      <div class="banner warn"><Icon name="device-desktop" size={16} /><span class="grow">Hesabın başka bir yerde açık. Buraya geçersen diğer taraf sunucudan düşer (süren görüşmesi devam eder).</span><button class="btn" onclick={() => simple(takeover)} disabled={busy}>Buraya geç</button></div>
    {:else if stop?.kind === 'replaced' && stop.reason === 'takeover'}
      <div class="banner warn"><Icon name="device-desktop" size={16} /><span class="grow">Hesabın başka bir yerde açıldı. Sen değilsen aşağıdan anahtarını yenile.</span><button class="btn" onclick={() => simple(retryConnection)} disabled={busy}>Yeniden bağlan</button></div>
    {:else if stop?.kind === 'replaced' && stop.reason === 'key-renewed'}
      <div class="banner warn"><Icon name="key" size={16} /><span class="grow">Hesabın anahtarı başka bir kopyada yenilendi; bu kopya artık bağlanamaz. Sen yenilemediysen kurtarma kodunla burada yeniden yenile.</span></div>
    {:else if needsRenew}
      <div class="banner warn"><Icon name="key" size={16} /><span class="grow">Bu kopyanın anahtarı geçersiz (başka bir kopyada yenilenmiş). Bu kopyayı kullanmak için kurtarma kodunla anahtarı yenile.</span></div>
    {:else if stop?.kind === 'version'}
      <div class="banner warn"><Icon name="alert-triangle" size={16} /><span class="grow">Sunucu bu uygulama sürümüyle uyumlu değil. Uygulamayı güncelle.</span></div>
    {:else if stop && !needsReregister}
      <div class="banner warn"><Icon name="alert-triangle" size={16} /><span class="grow">{statusText(status)}.</span><button class="btn" onclick={() => simple(retryConnection)} disabled={busy}>Yeniden dene</button></div>
    {/if}

    {#if needsReregister}
      <div class="card sub">
        <h3>Yeniden kaydol</h3>
        <p class="muted small">Sunucu bu hesabı tanımıyor (silinmiş ya da kayıt olmamış). Aynı kimlikle yeniden kaydolmak için yeni bir üyelik daveti yapıştır; arkadaş listen korunur. İstersen hesabı bu klasörden de silebilirsin.</p>
        <textarea class="textarea" rows="2" spellcheck="false" autocomplete="off" aria-label="Üyelik daveti" placeholder="Üyelik davetini yapıştır" bind:value={inviteText}></textarea>
        <div class="row"><button class="btn primary" onclick={doReregister} disabled={!inviteText.trim() || busy}>Yeniden kaydol</button></div>
      </div>
    {/if}
  </section>

  <section class="group">
    <h2>Sunucuya bağlan</h2>
    <label class="check">
      <input type="checkbox" checked={settings.account.connect} onchange={(e) => setConnect(e.currentTarget.checked)} />
      <span>Bağlı kal</span>
    </label>
    <p class="muted small">Kapalıyken arkadaşların seni çevrimdışı görür ve arkadaş istekleri bekletilir. Kodla oda kurma ve katılma her zaman çalışır.</p>
    {#if connectMismatch}
      <div class="banner warn"><Icon name="alert-triangle" size={16} /><span class="grow">Ayar henüz uygulanmadı{view.connect ? ': uygulama hâlâ sunucuya bağlanıyor' : ''}.</span><button class="btn" onclick={() => setConnect(settings.account.connect)}>Yeniden uygula</button></div>
    {/if}
  </section>

  <section class="group">
    <h2>Arkadaşların odana katılması</h2>
    <JoinModePicker />
    <p class="muted small">Tek tıkla katılmada bağlantı bilgisi (IP adresleriniz dahil) imzalı olarak sunucunun üzerinden geçer: sunucu bu bilgiyi görebilir; değiştirilmiş bilgi doğrulamadan geçmez. Kodla davette bu bilgi sunucuya gitmez.</p>
  </section>

  {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}

  <section class="group">
    <h2>Kurtarma kodu gerektiren işlemler</h2>
    <div class="row">
      <button class="btn" class:on={action === 'renew'} onclick={() => openAction('renew')} disabled={busy}><Icon name="key" size={16} />Anahtarı yenile</button>
      <button class="btn" class:on={action === 'delete-server'} onclick={() => openAction('delete-server')} disabled={busy}><Icon name="trash" size={16} />Hesabı sunucudan sil</button>
    </div>
    {#if action}
      <div class="card sub">
        <p class="small">
          {#if action === 'renew'}Bu kopya yeni bir anahtar alır; başka yerde kalan kopyalar (ör. unutulan USB bellek) artık bağlanamaz. Arkadaşların yeni anahtarı kendiliğinden kabul eder.
          {:else}Hesabın sunucudan ve bu klasörden silinir. Arkadaşların seni artık göremez. Bu geri alınamaz.{/if}
        </p>
        <textarea class="textarea" rows="2" spellcheck="false" autocomplete="off" aria-label="Kurtarma kodu" placeholder="Kurtarma kodunu yapıştır (ALPK1.…)" bind:value={recoveryText}></textarea>
        <div class="row">
          <button class="btn ghost" onclick={() => openAction(action!)} disabled={busy}>Vazgeç</button>
          <button class="btn {action === 'delete-server' ? 'danger' : 'primary'}" onclick={runCodeAction} disabled={!recoveryText.trim() || busy}>
            {#if busy}<span class="spinner"></span>{/if}{action === 'renew' ? 'Anahtarı yenile' : 'Sunucudan sil'}
          </button>
        </div>
      </div>
    {/if}
  </section>

  <section class="group">
    <h2>Bu kopyadan sil</h2>
    {#if confirmLocal}
      <p class="small">Hesap dosyası bu klasörden silinir; sunucudaki kaydın ve arkadaşlıkların durur. Geri getirmek için kurtarma kodun gerekir. Kurtarma kodun yoksa hesabı bir daha kullanamazsın.</p>
      <div class="row">
        <button class="btn ghost" onclick={() => (confirmLocal = false)} disabled={busy}>Vazgeç</button>
        <button class="btn danger" onclick={doDeleteLocal} disabled={busy}>Bu kopyadan sil</button>
      </div>
    {:else}
      <p class="muted small">Klasörü başkasına verecek ya da paylaşacaksan önce hesabı buradan sil.</p>
      <div class="row"><button class="btn ghost" onclick={() => (confirmLocal = true)} disabled={busy}><Icon name="trash" size={16} />Bu kopyadan sil</button></div>
    {/if}
  </section>
{/if}

<style>
  .group { display: flex; flex-direction: column; gap: 9px; }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 0; font-size: 12.5px; }
  dt { color: var(--ink-3); }
  dd { margin: 0; overflow-wrap: anywhere; }
  .status { display: flex; align-items: center; gap: 7px; }
  .status.warn { color: var(--yellow); }
  .status.bad { color: var(--red); }
  .link { border: 0; background: none; padding: 0; color: var(--blue-soft); cursor: pointer; font-size: inherit; }
  .link:hover { text-decoration: underline; }
  .sub { display: flex; flex-direction: column; gap: 8px; padding: 14px; }
  .check { display: flex; gap: 10px; align-items: center; cursor: pointer; }
  .check input { accent-color: var(--blue); width: 16px; height: 16px; }
  .btn.on { border-color: var(--blue); color: var(--blue-soft); }
</style>
