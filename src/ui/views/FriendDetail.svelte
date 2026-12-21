<script lang="ts">
  import { account, confirmFriend, removeFriend, toast } from '../../lib/account/account.svelte'
  import { friendStatus, shortId } from '../../lib/account/text'
  import { MAX_ROOM_SIZE } from '../../lib/call/protocol'
  import { friendJoinBlock, joinFriend } from '../../lib/call/room.svelte'
  import Icon from '../Icon.svelte'
  import { ui } from '../ui.svelte'

  const friend = $derived(account.view?.friends.find((f) => f.account === ui.friend) ?? null)
  /** Aynı adı taşıyan başka arkadaş varsa kimlik özeti öne çıkar (UYELIK §3.4). */
  const sameNick = $derived(friend ? (account.view?.friends.filter((f) => f.nick === friend.nick).length ?? 0) > 1 : false)

  let confirming = $state(false)
  let busy = $state(false)
  let error = $state('')

  // Başka bir arkadaşa geçilince yarım kalan onay sorusu kapanır.
  $effect(() => {
    void ui.friend
    confirming = false
    error = ''
  })

  /** Cevap geldiğinde hâlâ aynı kişinin ekranında mıyız (arada başka arkadaşa geçilmiş olabilir). */
  const stillOn = (id: string) => ui.view === 'friend' && ui.friend === id

  async function remove() {
    if (!friend) return
    busy = true
    const { account: id, nick } = friend
    const r = await removeFriend(id)
    busy = false
    if (r.ok) {
      toast(`${nick} arkadaş listenden çıkarıldı.`, 'info')
      if (stillOn(id)) ui.view = 'main'
    } else if (stillOn(id)) error = r.text
    else toast(`${nick} çıkarılamadı: ${r.text}`, 'error')
  }

  const block = $derived(friend ? friendJoinBlock(friend) : null)

  async function join() {
    if (!friend || block) return
    const { account: id, nick } = friend
    ui.view = 'main'
    await joinFriend(id, nick)
  }

  async function confirm() {
    if (!friend) return
    busy = true
    const id = friend.account
    const r = await confirmFriend(id)
    busy = false
    if (!r.ok && stillOn(id)) error = r.text
  }
</script>

<div class="page">
  {#if !friend}
    <h1>Bu kişi artık listende değil</h1>
    <button class="btn" onclick={() => (ui.view = 'main')}><Icon name="arrow-left" size={16} />Ana sayfaya dön</button>
  {:else}
    <div class="head">
      <div class="avatar" aria-hidden="true">{Array.from(friend.nick)[0]?.toUpperCase() ?? '?'}</div>
      <div class="who">
        <h1 class="ellipsis">{friend.nick}</h1>
        <p class="muted small">
          <span class="mono selectable" class:strong={sameNick} title="Hesap kimliğinin kısa özeti">{shortId(friend.account)}</span>
          · {friendStatus(friend)}
        </p>
      </div>
    </div>

    {#if friend.conflict}
      <div class="banner error" role="alert">
        <Icon name="alert-triangle" size={16} />
        <span class="grow">Sunucu bu kişi için kayıtlı olandan farklı bir anahtar gönderdi; reddedildi. Anahtarını yenilediyse ondan yeni bir arkadaş kodu iste: önce onu listeden çıkar, sonra kodu kullan.</span>
      </div>
    {/if}
    {#if friend.gone}
      <div class="banner warn"><Icon name="info-circle" size={16} /><span class="grow">Bu hesap sunucudan silinmiş.</span></div>
    {/if}
    {#if !friend.confirmed}
      <div class="banner warn">
        <Icon name="shield-check" size={16} />
        <span class="grow">Bu kişi yedekten onaysız geri yüklendi. Gerçekten tanıdığın biriyse onayla; onaylanana kadar sunucuya arkadaş olarak bildirilmez.</span>
        <button class="btn" onclick={confirm} disabled={busy}>Onayla</button>
      </div>
    {:else if !friend.mutual && !friend.gone}
      <p class="muted small">Sunucu, onun da seni arkadaş olarak eklediğini henüz bildirmedi. Davetini kullandıysa bu birazdan düzelir; çevrimiçi durumu karşılıklı arkadaşlıkta görünür.</p>
    {/if}
    {#if !friend.verified}
      <p class="muted small">Bu ad henüz kendi imzalı profilinden gelmedi; koddaki önizleme gösteriliyor.</p>
    {/if}

    <section class="card status">
      {#if friend.room}
        <Icon name="headphones" size={20} />
        <div class="grow">
          <b>Bir odada</b>
          <p class="muted small">{friend.room.count}/{MAX_ROOM_SIZE} kişi · {friend.room.mode === 'open' ? 'arkadaşlar doğrudan katılabilir' : 'katılmak için oda sahibine sorulur'}</p>
        </div>
        <div class="join">
          <button class="btn primary" onclick={join} disabled={!!block} aria-describedby={block ? 'join-block' : undefined}><Icon name="login-2" size={16} />{friend.room.mode === 'open' ? 'Katıl' : 'Katılmak iste'}</button>
          {#if block}<span id="join-block" class="muted small">{block}</span>{/if}
        </div>
      {:else}
        <span class="dot {friend.online && friend.mutual ? 'green' : 'none'}"></span>
        <div class="grow"><b>{friend.online && friend.mutual ? 'Çevrimiçi' : 'Çevrimdışı'}</b></div>
      {/if}
    </section>

    {#if error}<div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{error}</span></div>{/if}

    <section class="danger-zone">
      {#if confirming}
        <p class="small">{friend.nick} (<span class="mono">{shortId(friend.account)}</span>) listenden çıkarılsın mı? Yeniden eklemek için yeni bir arkadaş kodu gerekir. Süren bir görüşme kesilmez.</p>
        <div class="row">
          <button class="btn ghost" onclick={() => (confirming = false)} disabled={busy}>Vazgeç</button>
          <button class="btn danger" onclick={remove} disabled={busy}>{#if busy}<span class="spinner"></span>{/if}Çıkar</button>
        </div>
      {:else}
        <button class="btn ghost" onclick={() => (confirming = true)}><Icon name="user-minus" size={16} />Arkadaşlıktan çıkar</button>
      {/if}
    </section>
  {/if}
</div>

<style>
  .page { max-width: 640px; width: 100%; margin: 0 auto; padding: 32px; display: flex; flex-direction: column; gap: 14px; }
  .head { display: flex; align-items: center; gap: 14px; }
  .avatar { width: 48px; height: 48px; border-radius: 50%; background: var(--bg-3); color: var(--blue-soft); display: flex; align-items: center; justify-content: center; font-size: 18px; font-weight: 600; flex: none; }
  .who { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .strong { color: var(--yellow); }
  .status { display: flex; align-items: center; gap: 12px; }
  .status > :global(.icon) { color: var(--green); }
  .status b { font-weight: 600; }
  .grow { flex: 1; min-width: 0; }
  .danger-zone { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }
  .row { display: flex; gap: 8px; }
  .join { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 220px; text-align: right; }
</style>
