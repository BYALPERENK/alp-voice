<script lang="ts">
  import { account, cancelInvite, createInvite, inviteCode, redeemFriendCode } from '../../lib/account/account.svelte'
  import { leftText } from '../../lib/account/text'
  import { codeKind, wrongBoxText } from '../../lib/codekind'
  import CodeBox from '../CodeBox.svelte'
  import Icon from '../Icon.svelte'
  import { clock } from '../clock.svelte'

  const view = $derived(account.view)
  const online = $derived(view?.status.kind === 'online')
  const rights = $derived(view?.rights ?? null)
  const canInviteMembers = $derived(rights === 'unlimited' || (typeof rights === 'number' && rights > 0))

  // Gösterilen kod yalnızca bu ekran açıkken bellekte durur.
  let shown = $state<{ kind: 'member' | 'friend'; code: string; id: string | null } | null>(null)
  let creating = $state<'member' | 'friend' | null>(null)
  let createError = $state('')

  // Gösterilen kodun daveti iptal edildiyse, kullanıldıysa ya da süresi dolduysa kod da kalkar.
  $effect(() => {
    if (shown?.id && !view?.invites.some((i) => i.id === shown!.id)) shown = null
  })

  async function create(kind: 'member' | 'friend') {
    creating = kind
    createError = ''
    shown = null
    const before = new Set(view?.invites.map((i) => i.id))
    const r = await createInvite(kind)
    creating = null
    if (!r.ok) {
      createError = r.text
      return
    }
    // Komut dönünce görünüm yenilenmiştir: yeni davet, önceki listede olmayandır. Görünüm
    // okunamadıysa (kimlik bulunamadı) kod gösterilmez; kullanıcı açık davetlerden açabilir.
    const id = account.view?.invites.find((i) => !before.has(i.id) && i.kind === kind)?.id ?? null
    if (id) shown = { kind, code: r.value, id }
    else createError = 'Kod oluşturuldu ama ekran güncellenemedi. "Açık davetlerin" listesinden "Kodu göster" ile açabilirsin.'
  }

  async function show(id: string, kind: 'member' | 'friend') {
    const r = await inviteCode(id)
    if (r.ok) shown = { kind, code: r.value, id }
    else createError = r.text
  }

  async function cancel(id: string) {
    const r = await cancelInvite(id)
    if (!r.ok) createError = r.text
    else if (shown?.id === id) shown = null
  }

  // ---------- arkadaş kodu yapıştırma ----------
  let pasted = $state('')
  let pasteError = $state('')
  let pasteBusy = $state(false)

  async function redeem() {
    pasteError = ''
    const kind = codeKind(pasted)
    if (kind && kind !== 'friend') {
      pasteError = wrongBoxText(kind, true)
      // Kurtarma kodu yanlış kutuda görünür kalmasın.
      if (kind === 'recovery') pasted = ''
      return
    }
    pasteBusy = true
    const r = await redeemFriendCode(pasted)
    pasteBusy = false
    if (r.ok) pasted = ''
    else pasteError = r.text
  }
</script>

<div class="page">
  <div class="head">
    <h1>Arkadaş ekle</h1>
    <p class="muted">Arkadaş olduğunuz kişilerin çevrimiçi olduğunu ve hangi odada olduğunu görürsün. Ses yine kişiler arasında doğrudan akar; sunucu yalnızca tanıştırır.</p>
  </div>

  {#if !online}
    <div class="banner warn"><Icon name="cloud-off" size={16} /><span class="grow">Sunucuya bağlı değilsin. Kod oluşturmak için bağlantı gerekir; yapıştırdığın kod bağlantı gelince gönderilir.</span></div>
  {/if}

  <section class="card">
    <h2>Kod oluştur</h2>
    <p class="muted small">Kodu arkadaşına gönder (ör. WhatsApp'tan); o yapıştırınca ikiniz de arkadaş olursunuz. Kod tek kullanımlıktır ve 7 gün geçerlidir. Kodu yalnızca o kişiye gönder: kodu ilk kullanan eklenir.</p>
    <div class="row">
      <button class="btn primary" onclick={() => create('friend')} disabled={!online || creating !== null}>
        {#if creating === 'friend'}<span class="spinner"></span>{:else}<Icon name="link" size={16} />{/if}Arkadaş kodu
      </button>
      {#if canInviteMembers}
        <button class="btn" onclick={() => create('member')} disabled={!online || creating !== null}>
          {#if creating === 'member'}<span class="spinner"></span>{:else}<Icon name="mail" size={16} />{/if}Üyelik daveti
        </button>
      {/if}
    </div>
    <p class="muted small">
      <b>Arkadaş kodu:</b> bu sunucuda zaten üye olan biri için.
      {#if canInviteMembers}<b>Üyelik daveti:</b> henüz üye olmayan biri için; sunucuya kaydolur ve arkadaşın olur ({rights === 'unlimited' ? 'sınırsız hakkın var' : `kalan hakkın: ${rights}`}).
      {:else if rights === 0}Üye olmayan birini davet etmek için üyelik daveti hakkı gerekir; sunucunun yöneticisi verebilir.{/if}
    </p>
    {#if createError}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{createError}</span></div>{/if}
    {#if shown}
      <div class="shown">
        <p class="small"><b>{shown.kind === 'member' ? 'Üyelik daveti' : 'Arkadaş kodu'}</b> hazır. Kopyalayıp gönder:</p>
        <CodeBox code={shown.code} />
      </div>
    {/if}
  </section>

  <section class="card">
    <h2>Arkadaş kodu yapıştır</h2>
    <p class="muted small">Bir arkadaşın sana arkadaş kodu gönderdiyse buraya yapıştır.</p>
    {#if view?.redeemPending}
      <div class="banner info"><span class="spinner"></span><span class="grow">{view.redeemPending.nick} kişisinin kodu gönderiliyor; sonuç birazdan gelir.</span></div>
    {:else}
      <textarea class="textarea" rows="3" spellcheck="false" autocomplete="off" aria-label="Arkadaş kodu" placeholder="ALPA1. ile başlayan kodu yapıştır" bind:value={pasted} oninput={() => (pasteError = '')}></textarea>
      {#if pasteError}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{pasteError}</span></div>{/if}
      <div class="row"><button class="btn" onclick={redeem} disabled={!pasted.trim() || pasteBusy}>{#if pasteBusy}<span class="spinner"></span>{/if}Ekle</button></div>
    {/if}
  </section>

  {#if view && view.invites.length > 0}
    <section class="card">
      <h2>Açık davetlerin</h2>
      <p class="muted small">Henüz kullanılmamış kodlar. İptal edilen kod artık kullanılamaz.</p>
      <ul class="invites">
        {#each view.invites as inv (inv.id)}
          <li>
            <Icon name={inv.kind === 'member' ? 'mail' : 'link'} size={16} />
            <span class="grow">{inv.kind === 'member' ? 'Üyelik daveti' : 'Arkadaş kodu'} <span class="muted small">· {leftText(inv.expires, clock.now)}</span></span>
            <button class="btn ghost" onclick={() => show(inv.id, inv.kind)}>Kodu göster</button>
            <button class="btn ghost" onclick={() => cancel(inv.id)}>İptal et</button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .page { max-width: 700px; width: 100%; margin: 0 auto; padding: 32px; display: flex; flex-direction: column; gap: 14px; }
  .head { display: flex; flex-direction: column; gap: 6px; }
  .card { display: flex; flex-direction: column; gap: 10px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  .grow { flex: 1; min-width: 0; }
  b { font-weight: 600; color: var(--ink-2); }
  .shown { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--line); padding-top: 10px; }
  .invites { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .invites li { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid var(--line); }
  .invites li:first-child { border-top: 0; }
  .invites :global(.icon) { color: var(--ink-3); }
</style>
