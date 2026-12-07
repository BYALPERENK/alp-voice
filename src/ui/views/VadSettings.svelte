<script lang="ts">
  // Ayarlar → Konuşma → Ses algılama: seviye çubuğu üstünde eşik (kullanıcı seçimi "A").
  // Görüşme dışında mikrofon önizleme için açılır (hiçbir yere gönderilmez); görüşmedeyse
  // görüşmedeki zincirin seviyesi gösterilir.
  import { onDestroy, untrack } from 'svelte'
  import { micErrorText } from '../../lib/audio/devices.svelte'
  import { MicChain } from '../../lib/audio/mic'
  import { resetVadLevel, setVadLevel, vadMeter } from '../../lib/audio/vad.svelte'
  import { PRE_MS } from '../../lib/audio/worklet/gate'
  import { room } from '../../lib/call/room.svelte'
  import { errText, log } from '../../lib/log.svelte'
  import { VAD_MAX_DB, VAD_MIN_DB, saveSettingsSoon, settings } from '../../lib/settings.svelte'
  import Icon from '../Icon.svelte'

  const pct = (db: number) => Math.max(0, Math.min(100, ((db - VAD_MIN_DB) / (VAD_MAX_DB - VAD_MIN_DB)) * 100))

  const inCall = $derived(room.phase === 'in-room' || room.phase === 'joining')
  let preview: MicChain | null = null
  let previewError = $state('')
  /** Önizleme açılışları sıralı; eski açılış sonradan tamamlanırsa kapatılır. */
  let gen = 0

  async function startPreview(deviceId: string, noise: typeof settings.noise) {
    stopPreview()
    const my = ++gen
    previewError = ''
    try {
      const c = await MicChain.open(deviceId, noise, { thresholdDb: settings.vad.thresholdDb })
      if (my !== gen) return c.close()
      if (!c.gated) {
        c.close()
        previewError = 'Ses algılama başlatılamadı (ayrıntı: Tanılama).'
        return
      }
      preview = c
      // Açılış sürerken eşik değişmiş olabilir.
      c.setGate({ thresholdDb: settings.vad.thresholdDb })
      c.onLevel = (db, open) => my === gen && setVadLevel(db, open)
      // Yalnızca seviye ölçümü için; bu parça hiçbir bağlantıya takılmaz.
      c.setEnabled(true)
    } catch (e) {
      if (my !== gen) return
      previewError = micErrorText(e)
      log(`Ses algılama önizlemesi: ${errText(e)}`, 'error')
    }
  }

  function stopPreview() {
    gen++
    preview?.close()
    preview = null
    if (!inCall) resetVadLevel()
  }

  // Görüşme dışında önizleme; mikrofon ya da gürültü bastırma değişince yeniden açılır.
  $effect(() => {
    const id = settings.input.id
    const noise = settings.noise
    if (inCall) {
      stopPreview()
      return
    }
    // Eşik bağımlılık değil: kaydırıcı her oynadığında önizleme yeniden açılmasın.
    untrack(() => void startPreview(id, noise))
    return () => untrack(stopPreview)
  })

  // Eşik değişikliği önizlemeye de canlı uygulanır.
  $effect(() => {
    const thresholdDb = settings.vad.thresholdDb
    preview?.setGate({ thresholdDb })
  })

  onDestroy(stopPreview)
</script>

<section class="group">
  <h2>Hassasiyet</h2>
  <div class="row between small">
    <span class="muted">Turuncu çizginin sağındaki ses iletilir. Çubuk şu anki sesin; iletilirken yeşil olur.</span>
    <span class="pill" class:on={vadMeter.open}>{vadMeter.open ? 'konuşuyor' : 'sessiz'}</span>
  </div>
  <div class="track" aria-hidden="true">
    <div class="bar"><div class="level" class:on={vadMeter.open} style="width:{pct(vadMeter.db)}%"></div></div>
    <div class="mark" style="left:{pct(settings.vad.thresholdDb)}%"></div>
  </div>
  <input
    type="range"
    min={VAD_MIN_DB}
    max={VAD_MAX_DB}
    step="1"
    bind:value={settings.vad.thresholdDb}
    onchange={saveSettingsSoon}
    aria-label="Ses algılama eşiği"
    aria-valuetext="{settings.vad.thresholdDb} dB"
  />
  {#if previewError}<div class="banner error"><Icon name="alert-triangle" size={16} />{previewError}</div>{/if}
  <p class="muted small">
    {#if settings.noise === 'ai'}
      Yapay zekâ gürültü bastırma açık: klavye ve fan sesi silindiği için mikrofonu açmaz.
    {:else}
      Gürültü bastırma {settings.noise === 'off' ? 'kapalı' : 'standart'}: arka plan sesi de mikrofonu açabilir; gerekirse eşiği yükselt.
    {/if}
    Kelime başlarının kesilme olasılığını azaltmak için ses {PRE_MS} ms geciktirilir; konuşma bitince kısa süre açık kalır.
    Arka plan sesi eşiğe yakınsa mikrofon açık kalabilir; o zaman eşiği yükselt.
  </p>
</section>

<style>
  .group { display: flex; flex-direction: column; gap: 9px; max-width: 560px; }
  .row { display: flex; align-items: center; gap: 12px; }
  .row.between { justify-content: space-between; }
  .pill { font-size: 11px; border-radius: 6px; padding: 1px 8px; background: var(--bg-3); color: var(--ink-3); }
  .pill.on { background: var(--green-bg); color: var(--green); }
  .track { position: relative; padding: 4px 0; }
  .bar { height: 10px; border-radius: 5px; background: var(--bg-0); border: 1px solid var(--line); overflow: hidden; }
  .level { height: 100%; background: var(--ink-4); transition: width 60ms linear; }
  .level.on { background: var(--green); }
  .mark { position: absolute; top: 0; width: 3px; height: 18px; margin-left: -1px; border-radius: 2px; background: var(--peach); }
  input[type='range'] { width: 100%; accent-color: var(--peach); margin: 0; }
</style>
