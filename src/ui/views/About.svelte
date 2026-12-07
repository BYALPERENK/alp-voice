<script lang="ts">
  // Ayarlar → Hakkında: sürüm, lisans ve uygulamaya gömülü açık kaynak bileşenlerin lisansları.
  // Lisans metni (THIRD-PARTY-NOTICES.txt, ~150 KB) yalnızca istenince yüklenir.
  import { errText } from '../../lib/log.svelte'
  import type { AppInfo } from '../../lib/platform'
  import Icon from '../Icon.svelte'

  let { info = null }: { info?: AppInfo | null } = $props()

  let notices = $state('')
  let open = $state(false)
  let error = $state('')

  async function toggle() {
    open = !open
    if (!open || notices) return
    try {
      notices = (await import('../../../THIRD-PARTY-NOTICES.txt?raw')).default
    } catch (e) {
      error = `Lisanslar yüklenemedi: ${errText(e)}`
    }
  }
</script>

<section class="group">
  <h2>alp voice{info ? ` ${info.version}` : ''}</h2>
  <p class="muted small">Sunucusuz, eşler arası sesli sohbet. Ses doğrudan kişiler arasında, şifreli gider.</p>
  <p class="small">© 2026 Alperen · MIT lisansı</p>
</section>

<section class="group grow">
  <h2>Açık kaynak lisansları</h2>
  <p class="muted small">alp voice, her biri kendi lisansıyla dağıtılan açık kaynak yazılımlar içerir (arayüz, yapay zekâ gürültü bastırma modeli, Rust kütüphaneleri, WebView2 yükleyicisi).</p>
  <div class="row">
    <button class="btn" onclick={toggle} aria-expanded={open}><Icon name="license" size={16} />{open ? 'Lisansları gizle' : 'Lisansları göster'}</button>
  </div>
  {#if error}<div class="banner error"><Icon name="alert-triangle" size={16} />{error}</div>{/if}
  {#if open && notices}<pre class="notices mono" data-testid="notices">{notices}</pre>{/if}
</section>

<style>
  .group { display: flex; flex-direction: column; gap: 9px; }
  .group.grow { flex: 1; min-height: 240px; }
  .row { display: flex; align-items: center; gap: 12px; }
  .notices { flex: 1; min-height: 260px; max-height: 60vh; margin: 0; padding: 10px 12px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg-0); border: 1px solid var(--line); border-radius: var(--radius); font-size: 11.5px; color: var(--ink-2); user-select: text; cursor: text; }
</style>
