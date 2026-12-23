<script lang="ts">
  import { errText, log } from '../lib/log.svelte'
  import { screenShare } from '../lib/screen/screen.svelte'
  import Icon from './Icon.svelte'

  let { code }: { code: string } = $props()
  let copied = $state(false)
  let timer: ReturnType<typeof setTimeout> | undefined

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      copied = true
      clearTimeout(timer)
      timer = setTimeout(() => (copied = false), 1800)
    } catch (e) {
      log(`Kopyalanamadı: ${errText(e)}`, 'error')
    }
  }
</script>

<div class="codebox">
  <textarea class="textarea" readonly rows="4" value={code} aria-label="Gönderilecek kod" onfocus={(e) => e.currentTarget.select()}></textarea>
  <div class="row">
    <span class="muted small">{screenShare.view.exposed ? 'Ekran paylaşırken gizli' : `${code.length.toLocaleString('tr-TR')} karakter`}</span>
    <button class="btn primary" onclick={copy}>
      <Icon name={copied ? 'check' : 'copy'} size={16} />
      {copied ? 'Kopyalandı' : 'Kodu kopyala'}
    </button>
  </div>
</div>

<style>
  .codebox { display: flex; flex-direction: column; gap: 8px; }
  .row { display: flex; align-items: center; justify-content: space-between; }
  textarea { color: var(--ink-2); }
</style>
