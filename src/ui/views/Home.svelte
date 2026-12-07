<script lang="ts">
  import { MAX_ROOM_SIZE } from '../../lib/call/protocol'
  import { createRoom, dismissEnded, joinWithCode, room } from '../../lib/call/room.svelte'
  import { sanitizeNick } from '../../lib/invite/codec'
  import { saveSettingsSoon, settings } from '../../lib/settings.svelte'
  import Icon from '../Icon.svelte'

  let pasted = $state('')
  let nickDraft = $state(settings.nick)
  let nickError = $state(false)
  let busy = $state(false)

  function commitNick(): boolean {
    const n = sanitizeNick(nickDraft)
    nickDraft = n
    if (!n) {
      nickError = true
      return false
    }
    nickError = false
    if (n !== settings.nick) {
      settings.nick = n
      saveSettingsSoon()
    }
    return true
  }

  async function create() {
    if (!commitNick()) return
    busy = true
    await createRoom()
    busy = false
  }

  async function join() {
    if (!commitNick()) return
    busy = true
    const ok = await joinWithCode(pasted)
    busy = false
    if (ok) pasted = ''
  }
</script>

<div class="home">
  <div class="head">
    <h1>{settings.nick ? `Merhaba, ${settings.nick}` : 'Hoş geldin'}</h1>
    <p class="muted">Bir oda kur ya da sana gönderilen davet koduyla katıl. Odada en fazla {MAX_ROOM_SIZE} kişi olabilir.</p>
  </div>

  {#if room.notice}
    <div class="banner info" role="status"><Icon name="info-circle" size={16} /><span class="grow">{room.notice}</span><button class="btn ghost" onclick={dismissEnded}>Tamam</button></div>
  {/if}
  {#if room.error}
    <div class="banner error" role="alert"><Icon name="alert-triangle" size={16} /><span class="grow">{room.error}</span><button class="btn ghost" onclick={dismissEnded}>Tamam</button></div>
  {/if}

  <label class="field nick">
    <span>Takma adın</span>
    <input class="input" maxlength="32" placeholder="Diğerlerinin göreceği ad" bind:value={nickDraft} onblur={commitNick} class:invalid={nickError} />
    {#if nickError}<span class="err small">Önce bir takma ad yaz.</span>{/if}
  </label>

  <div class="actions">
    <section class="card action">
      <div class="ic"><Icon name="user-plus" size={22} /></div>
      <h2>Oda kur</h2>
      <p class="muted small">Odanın sahibi sen olursun. Konuşacağın her kişi için bir davet kodu oluşturursun; o da sana bir cevap kodu gönderir.</p>
      <div class="grow"></div>
      <button class="btn primary lg" onclick={create} disabled={busy}>{#if busy}<span class="spinner"></span>{/if}Oda kur</button>
    </section>

    <section class="card action">
      <div class="ic"><Icon name="login-2" size={22} /></div>
      <h2>Koda katıl</h2>
      <textarea class="textarea" rows="3" placeholder="Sana gönderilen davet kodunu buraya yapıştır" bind:value={pasted}></textarea>
      <button class="btn lg" onclick={join} disabled={!pasted.trim() || busy}>Katıl</button>
    </section>
  </div>

  <p class="foot muted small">
    <Icon name="lock" size={13} /> Ses kişiler arasında doğrudan ve şifreli akar; arada sunucu yok. Kodu yalnızca konuşacağın kişiyle paylaş — odadakiler IP adresini görebilir.
  </p>
</div>

<style>
  .home { max-width: 760px; width: 100%; margin: 0 auto; padding: 36px 32px; display: flex; flex-direction: column; gap: 18px; }
  .head { display: flex; flex-direction: column; gap: 6px; }
  .head :global(h1) { overflow-wrap: anywhere; }
  /* Küçük pencerede (520 px yükseklik) daha sıkı: alttaki not kaydırmadan görünsün */
  @media (max-height: 600px) {
    .home { padding: 22px 32px; gap: 14px; }
    .action { min-height: 0; }
  }
  .nick { max-width: 320px; }
  .invalid { border-color: var(--red) !important; }
  .err { color: var(--red); }
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .action { display: flex; flex-direction: column; gap: 10px; min-height: 230px; }
  .ic { width: 40px; height: 40px; border-radius: 10px; background: var(--bg-3); color: var(--blue-soft); display: flex; align-items: center; justify-content: center; }
  .grow { flex: 1; }
  .foot { display: flex; gap: 7px; align-items: flex-start; line-height: 1.5; }
  .foot :global(.icon) { margin-top: 2px; }
</style>
