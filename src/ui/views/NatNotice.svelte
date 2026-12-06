<script lang="ts">
  import type { NatVerdict } from '../../lib/rtc/ice'
  import Icon from '../Icon.svelte'

  let { nat, gatherComplete = true }: { nat: NatVerdict | null; gatherComplete?: boolean } = $props()
</script>

{#if nat === 'no-srflx'}
  <div class="banner warn">
    <Icon name="alert-triangle" size={16} />
    <span>İnternet üzerinden dış adresin bulunamadı. Bu kodla büyük olasılıkla yalnızca aynı ağdaki biriyle bağlanılabilir. İnternet bağlantını ya da güvenlik duvarını kontrol et.</span>
  </div>
{:else if nat === 'symmetric'}
  <div class="banner warn">
    <Icon name="alert-triangle" size={16} />
    <span>Ağın doğrudan bağlantıyı zorlaştıran türde (simetrik NAT). Bağlantı kurulamayabilir; olmazsa farklı bir ağ (ör. telefonun hotspot'u) dene.</span>
  </div>
{/if}
{#if !gatherComplete}
  <p class="muted small">Ağ adresleri toplanırken süre doldu; kod yine de çalışabilir.</p>
{/if}
