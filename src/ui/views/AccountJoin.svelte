<script lang="ts">
  // İsteğe bağlı üyelik (docs/UYELIK.md §3, §9): üyelik davetiyle hesap açma ya da kurtarma koduyla
  // hesabı bu klasöre geri getirme. Hesap açılmadan önce sunucunun adresi ve neleri göreceği
  // gösterilir; kurtarma kodu bir kez gösterilir ve kullanıcı sakladığını onaylamadan hiçbir şey
  // yazılmaz. Kodlar yalnızca bu ekran açıkken bellekte durur; vazgeçince ve çıkınca silinir.
  import { onDestroy } from 'svelte'
  import { account, createAccount, discardDraft, draftAccount, recover, toast } from '../../lib/account/account.svelte'
  import { dateText, shortId } from '../../lib/account/text'
  import type { Draft } from '../../lib/account/types'
  import { codeKind, wrongBoxText } from '../../lib/codekind'
  import { sanitizeNick } from '../../lib/invite/codec'
  import { settings } from '../../lib/settings.svelte'
  import { screenShare } from '../../lib/screen/screen.svelte'
  import Icon from '../Icon.svelte'
  import { ui } from '../ui.svelte'

  type Step = 'start' | 'review' | 'recovery' | 'recover'
  let step = $state<Step>('start')
  let code = $state('')
  let nick = $state(settings.nick)
  let draft = $state<Draft | null>(null)
  let saved = $state(false)
  let copied = $state(false)
  let copyFailed = $state(false)
  let busy = $state(false)
  let error = $state('')
  let alive = true

  onDestroy(() => {
    alive = false
    if (draft) void discardDraft(draft.id)
    draft = null
    code = ''
  })

  function reset() {
    if (draft) void discardDraft(draft.id)
    draft = null
    code = ''
    saved = false
    copied = false
    copyFailed = false
    error = ''
  }

  function back() {
    reset()
    step = 'start'
  }

  function toRecover() {
    // Kutudaki üyelik daveti kurtarma kutusuna taşınmaz.
    if (codeKind(code) !== 'recovery') code = ''
    error = ''
    step = 'recover'
  }

  async function next() {
    error = ''
    const kind = codeKind(code)
    if (kind === 'recovery') {
      step = 'recover'
      return
    }
    if (kind && kind !== 'membership') {
      error = wrongBoxText(kind, false)
      return
    }
    const n = sanitizeNick(nick)
    if (!n) {
      error = 'Önce bir takma ad yaz.'
      return
    }
    nick = n
    busy = true
    const r = await draftAccount(code, n)
    busy = false
    if (!alive) {
      // Ekrandan çıkıldı: geç gelen taslak (ve kurtarma kodu) hemen bırakılır.
      if (r.ok) void discardDraft(r.value.id)
      return
    }
    if (!r.ok) {
      error = r.text
      return
    }
    draft = r.value
    code = ''
    step = 'review'
  }

  async function copyRecovery() {
    if (!draft) return
    copyFailed = false
    try {
      await navigator.clipboard.writeText(draft.recoveryCode)
      copied = true
      setTimeout(() => (copied = false), 1800)
    } catch {
      copyFailed = true
    }
  }

  async function create() {
    if (!draft || !saved) return
    busy = true
    error = ''
    const r = await createAccount(draft.id)
    busy = false
    if (!alive) return
    if (!r.ok) {
      error = r.text
      return
    }
    draft = null
    ui.view = 'main'
  }

  async function doRecover() {
    error = ''
    const kind = codeKind(code)
    if (kind && kind !== 'recovery') {
      error = wrongBoxText(kind, false)
      code = ''
      return
    }
    busy = true
    const r = await recover(code, sanitizeNick(nick))
    busy = false
    code = ''
    if (!alive) return
    if (!r.ok) {
      error = r.text
      return
    }
    toast(r.value.kind === 'online' ? 'Hesabın bu klasöre geri getirildi.' : 'Hesabın kaydedildi; sunucuya bağlanınca giriş yapılacak.', 'ok')
    ui.view = 'main'
  }

  const view = $derived(account.view)
</script>

<div class="page">
  {#if view && view.state.kind !== 'none' && !draft}
    <h1>Bu klasörde zaten bir hesap var</h1>
    <button class="btn" onclick={() => (ui.view = 'main')}><Icon name="arrow-left" size={16} />Ana sayfaya dön</button>
  {:else if step === 'start'}
    <div class="head">
      <h1>Üye ol</h1>
      <p class="muted">Üyelik isteğe bağlıdır; kodla oda kurma ve katılma her zaman çalışır. Üye olunca arkadaş listen olur: kimin çevrimiçi olduğunu ve kimin odada olduğunu görürsün. Ses yine kişiler arasında doğrudan akar; sunucu yalnızca tanıştırır.</p>
    </div>
    <section class="card">
      <h2><label for="join-code">Üyelik davetin var mı?</label></h2>
      <p class="muted small" id="join-code-help">Sunucunun bir üyesinden aldığın <span class="mono">ALPU1.</span> ile başlayan kodu yapıştır.</p>
      <textarea id="join-code" class="textarea" rows="3" spellcheck="false" autocomplete="off" aria-describedby="join-code-help" placeholder="Üyelik davetini yapıştır" bind:value={code} oninput={() => (error = '')}></textarea>
      <label class="field nick">
        <span>Takma adın</span>
        <input class="input" maxlength="32" bind:value={nick} />
      </label>
      {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
      <div class="row">
        <button class="btn primary" onclick={next} disabled={!code.trim() || busy}>{#if busy}<span class="spinner"></span>{/if}Devam</button>
        <button class="btn ghost" onclick={toRecover} disabled={busy}><Icon name="key" size={16} />Kurtarma kodum var</button>
      </div>
    </section>
  {:else if step === 'review' && draft}
    <div class="head">
      <h1>Sunucuyu kontrol et</h1>
      <p class="muted">Hesabın bu sunucuda açılacak. Adresi tanıyorsan devam et.</p>
    </div>
    <section class="card facts">
      <div class="fact"><Icon name="server" size={18} /><div><span class="muted small">Sunucu</span><b class="mono selectable">{draft.server}</b></div></div>
      <div class="fact">
        <Icon name="user" size={18} />
        <div>
          <span class="muted small">Davet eden</span>
          {#if draft.inviter}<b>{draft.inviter.nick} <span class="mono muted small">{shortId(draft.inviter.account)}</span></b>
          {:else}<b>Sunucunun ilk daveti (yönetici hesabı)</b>{/if}
        </div>
      </div>
      <div class="fact"><Icon name="clock" size={18} /><div><span class="muted small">Davet geçerlilik sonu</span><b>{dateText(draft.expires)}</b></div></div>
    </section>
    <div class="banner info">
      <Icon name="info-circle" size={16} />
      <span class="grow">Sesin bu sunucudan geçmez. Sunucu şunları görür: IP adresin, takma adın, arkadaşlıkların, çevrimiçi ve oda durumun; tek tıkla katılmada da bağlantı bilgin (IP adreslerin dahil) sunucudan geçer. Sunucuyu işleten kişi bu bilgileri kaydedebilir. Hesabını kurtarma koduyla sen ya da sunucunun yöneticisi silebilir.</span>
    </div>
    {#if draft.inviter}<p class="muted small">{draft.inviter.nick} hesabın açılınca arkadaş listene eklenir. Adı şimdilik davetteki gibi görünür; doğrulanınca kendi imzalı profilinden gelir.</p>{/if}
    <div class="row">
      <button class="btn ghost" onclick={back}>Vazgeç</button>
      <button class="btn primary" onclick={() => (step = 'recovery')}>Devam</button>
    </div>
  {:else if step === 'recovery' && draft}
    <div class="head">
      <h1>Kurtarma kodunu sakla</h1>
      <p class="muted">Bu kod yalnızca şimdi gösterilir. Klasörün kaybolursa ya da başkasının eline geçerse hesabını bu kodla geri alırsın. Kâğıda yaz ya da bir parola yöneticisine kaydet; kimseyle paylaşma.</p>
    </div>
    {#if screenShare.view.exposed}
      <div class="banner warn"><Icon name="lock" size={16} /><span class="grow">Ekranını paylaşırken kurtarma kodu gösterilmez. Paylaşımı durdurunca burada görünür.</span></div>
    {:else}
      <div class="recovery mono selectable" aria-label="Kurtarma kodu">{draft.recoveryCode}</div>
    {/if}
    <div class="row">
      <button class="btn" onclick={copyRecovery}><Icon name={copied ? 'check' : 'copy'} size={16} />{copied ? 'Kopyalandı' : 'Kopyala'}</button>
      <span class="muted small">Panoya kopyalanan metin Windows pano geçmişinde kalabilir.</span>
    </div>
    {#if copyFailed}<div class="banner warn" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">Kopyalanamadı. Kodu fareyle seçip Ctrl+C ile kopyala ya da elle yaz.</span></div>{/if}
    <label class="check">
      <input type="checkbox" bind:checked={saved} />
      <span>Kurtarma kodumu güvenli bir yere kaydettim</span>
    </label>
    {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
    <div class="row">
      <button class="btn ghost" onclick={back} disabled={busy}>Vazgeç</button>
      <button class="btn primary" onclick={create} disabled={!saved || busy}>{#if busy}<span class="spinner"></span>{/if}Hesabı aç</button>
    </div>
  {:else}
    <div class="head">
      <h1>Hesabını geri getir</h1>
      <p class="muted">Hesap açarken sakladığın <span class="mono">ALPK1.</span> ile başlayan kurtarma kodunu yapıştır. Hesabın bu klasörde yeni bir anahtarla açılır; eski kopyalar (ör. kaybolan USB bellek) artık bağlanamaz.</p>
    </div>
    <section class="card">
      <label class="field">
        <span>Kurtarma kodu</span>
        <textarea class="textarea" rows="2" spellcheck="false" autocomplete="off" placeholder="ALPK1. ile başlayan kodu yapıştır" bind:value={code} oninput={() => (error = '')}></textarea>
      </label>
      <label class="field nick">
        <span>Takma adın (sunucuda kayıtlı ad yoksa kullanılır)</span>
        <input class="input" maxlength="32" bind:value={nick} />
      </label>
      {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}
      <div class="row">
        <button class="btn ghost" onclick={back} disabled={busy}>Vazgeç</button>
        <button class="btn primary" onclick={doRecover} disabled={!code.trim() || busy}>{#if busy}<span class="spinner"></span>{/if}Geri getir</button>
      </div>
    </section>
  {/if}
</div>

<style>
  .page { max-width: 640px; width: 100%; margin: 0 auto; padding: 32px; display: flex; flex-direction: column; gap: 14px; }
  .head { display: flex; flex-direction: column; gap: 6px; }
  .card { display: flex; flex-direction: column; gap: 10px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; }
  .nick { max-width: 320px; }
  .facts { gap: 12px; }
  .fact { display: flex; gap: 12px; align-items: flex-start; }
  .fact :global(.icon) { color: var(--ink-3); margin-top: 2px; }
  .fact > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .fact b { font-weight: 600; overflow-wrap: anywhere; }
  .recovery { padding: 14px 16px; border-radius: var(--radius-lg); border: 1px dashed var(--line-2); background: var(--bg-0); font-size: 15px; letter-spacing: 0.04em; line-height: 1.6; overflow-wrap: anywhere; color: var(--ink); }
  .check { display: flex; gap: 10px; align-items: center; cursor: pointer; }
  .check input { accent-color: var(--blue); width: 16px; height: 16px; }
</style>
