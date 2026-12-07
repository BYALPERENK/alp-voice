<script lang="ts">
  // Ayarlar → Ses → Gürültü bastırma: mod kartları ve kör dinleme testi (docs/MIMARI.md §7.4).
  import { onDestroy } from 'svelte'
  import { micErrorText } from '../../lib/audio/devices.svelte'
  import { MODE_TITLES, SamplePlayer, TEST_SECONDS, TestAborted, prepare, record, type Candidate } from '../../lib/audio/listen-test'
  import { room, setNoise } from '../../lib/call/room.svelte'
  import { errText, log } from '../../lib/log.svelte'
  import { settings, type NoiseMode } from '../../lib/settings.svelte'
  import Icon from '../Icon.svelte'

  /** Görüşmeye eklenen yaklaşık gecikme (GTCRN; Edge 158'de ölçülen, ses bağlamı geçişi dahil) */
  const AI_DELAY = '+50 ms'
  /** Görüşme sırasında test yok: hoparlörden çalınan örnekler görüşme mikrofonuna girip karşıya duyulabilir. */
  const inCall = $derived(room.phase === 'in-room' || room.phase === 'joining')
  const fellBack = $derived(room.phase === 'in-room' && room.noiseActive !== '' && room.noiseActive !== settings.noise)

  function pick(m: NoiseMode) {
    setNoise(m)
  }

  // ---------- dinleme testi ----------
  type Step = 'closed' | 'idle' | 'recording' | 'processing' | 'ready' | 'chosen'
  let step = $state<Step>('closed')
  let progress = $state(0)
  let error = $state('')
  let candidates = $state<Candidate[]>([])
  let skipped = $state<string[]>([])
  let chosen = $state('')
  let playing = $state('')
  const player = new SamplePlayer((l) => (playing = l))
  /** Süren kayıt/hazırlık; panel kapanınca ya da yeni kayıt başlayınca iptal edilir. */
  let run: AbortController | null = null

  async function startRecording() {
    if (inCall) return
    run?.abort()
    const my = (run = new AbortController())
    player.stop()
    error = ''
    chosen = ''
    candidates = []
    skipped = []
    progress = 0
    step = 'recording'
    try {
      const rec = await record(settings.input.id, (p) => my === run && (progress = p), my.signal)
      if (my !== run) return
      step = 'processing'
      const r = await prepare(rec)
      if (my !== run) return
      candidates = r.candidates
      skipped = r.skipped
      for (const s of r.skipped) log(`Dinleme testi: ${s}`, 'warn')
      step = 'ready'
    } catch (e) {
      if (e instanceof TestAborted || my !== run) return
      error = e instanceof DOMException ? micErrorText(e) : errText(e)
      log(`Dinleme testi: ${errText(e)}`, 'error')
      step = 'idle'
    } finally {
      if (my === run) run = null
    }
  }

  // Görüşme başlarsa test kapanır (kayıt ve çalma durur).
  $effect(() => {
    if (inCall && step !== 'closed') closeTest()
  })

  async function toggle(c: Candidate) {
    if (playing === c.label) return player.stop()
    try {
      await player.play(c, settings.output.id)
    } catch (e) {
      error = `Çalınamadı: ${errText(e)}`
    }
  }

  function choose(c: Candidate) {
    player.stop()
    chosen = c.label
    step = 'chosen'
    const order = candidates.map((x) => `${x.label}=${MODE_TITLES[x.mode]}`).join(', ')
    log(`Dinleme testi: seçilen ${c.label} (${MODE_TITLES[c.mode]}); sıra: ${order}`)
    pick(c.mode)
  }

  function closeTest() {
    run?.abort()
    run = null
    player.stop()
    step = 'closed'
  }

  onDestroy(() => {
    run?.abort()
    player.close()
  })
</script>

<section class="group">
  <h2>Gürültü bastırma</h2>
  <div class="cards">
    <button class="card" class:active={settings.noise === 'off'} aria-pressed={settings.noise === 'off'} onclick={() => pick('off')}>
      <b>Kapalı</b>
      <span class="muted small">Ses olduğu gibi gider.</span>
    </button>
    <button class="card" class:active={settings.noise === 'webrtc'} aria-pressed={settings.noise === 'webrtc'} onclick={() => pick('webrtc')}>
      <b>Standart</b>
      <span class="muted small">Hafif, gecikmesiz.</span>
    </button>
    <button class="card" class:active={settings.noise === 'ai'} aria-pressed={settings.noise === 'ai'} onclick={() => pick('ai')}>
      <b><Icon name="sparkles" size={15} />Yapay zekâ <span class="pill">{AI_DELAY}</span></b>
      <span class="muted small">Klavye, fan sesini siler.</span>
    </button>
  </div>
  <p class="muted small note">
    Senin mikrofonuna uygulanır: odadakiler seni temiz duyar. Başkalarının sesindeki gürültü onların kendi ayarına bağlıdır.
  </p>

  {#if fellBack}
    <div class="banner warn"><Icon name="alert-triangle" size={16} />Seçilen gürültü bastırma başlatılamadı; şu an {MODE_TITLES[room.noiseActive as NoiseMode].toLowerCase()} kullanılıyor. Ayrıntı: Tanılama.</div>
  {/if}

  {#if step === 'closed'}
    <div class="row">
      {#if inCall}
        <span class="muted small inline"><Icon name="headphones" size={14} /> Dinleme testi odada değilken yapılabilir (örnekler odadakilere duyulabilir).</span>
      {:else}
        <button class="btn" onclick={() => (step = 'idle')}><Icon name="headphones" size={16} />Dinleme testi</button>
        <span class="muted small">{TEST_SECONDS} sn konuş, seçenekleri karşılaştır.</span>
      {/if}
    </div>
  {:else}
    <div class="test" data-testid="listen-test">
      <div class="row between">
        <span><b>Hangisi daha iyi duyuluyor?</b></span>
        <button class="btn ghost small" onclick={closeTest} aria-label="Testi kapat"><Icon name="x" size={14} /></button>
      </div>

      {#if step === 'idle'}
        <p class="muted small">
          {TEST_SECONDS} saniye konuş; bu sırada klavyeye vur ya da fanı açık bırak. Aynı kayıt her seçenekle, karışık sırayla ve eşit ses seviyesinde çalınır.
          Kayıt yalnızca bu bilgisayarda, bellekte tutulur.
        </p>
        <div class="row"><button class="btn rec" onclick={startRecording}><Icon name="player-record" size={16} />{TEST_SECONDS} sn kaydet</button></div>
      {:else if step === 'recording'}
        <div class="row">
          <span class="rec-dot"></span><span>Kaydediliyor… konuş</span>
          <div class="meter"><div style="width:{Math.round(progress * 100)}%"></div></div>
        </div>
      {:else if step === 'processing'}
        <p class="muted small">Hazırlanıyor…</p>
      {:else}
        <div class="choices">
          {#each candidates as c (c.label)}
            <div class="choice" class:picked={chosen === c.label}>
              <div class="label">{c.label}</div>
              <button class="btn small" onclick={() => toggle(c)} aria-label="{c.label} dinle">
                <Icon name={playing === c.label ? 'player-stop' : 'player-play'} size={14} />{playing === c.label ? 'Durdur' : 'Dinle'}
              </button>
              {#if step === 'chosen'}
                <span class="reveal small" class:me={chosen === c.label}>{MODE_TITLES[c.mode]}</span>
              {:else}
                <button class="btn small pick" onclick={() => choose(c)}>Bunu seç</button>
              {/if}
            </div>
          {/each}
        </div>
        {#if step === 'chosen'}
          <p class="muted small">Seçtiğin kullanılmaya başladı{room.phase === 'in-room' ? ' (odada da)' : ''}. Adlar artık görünüyor.</p>
        {:else}
          <p class="muted small">Hepsini dinle, en iyi duyulanı seç. Adlar seçimden sonra görünür.</p>
        {/if}
        {#each skipped as s (s)}<p class="muted small">Atlandı — {s}</p>{/each}
        <div class="row"><button class="btn small" onclick={startRecording}><Icon name="refresh" size={14} />Yeniden kaydet</button></div>
      {/if}
      {#if error}<div class="banner error"><Icon name="alert-triangle" size={16} />{error}</div>{/if}
    </div>
  {/if}
</section>

<style>
  .group { display: flex; flex-direction: column; gap: 9px; }
  .row { display: flex; align-items: center; gap: 12px; }
  .row.between { justify-content: space-between; }
  .cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; max-width: 620px; }
  .card { display: flex; flex-direction: column; gap: 3px; align-items: flex-start; text-align: left; padding: 12px 14px; border-radius: var(--radius-lg); border: 1px solid var(--line-2); background: var(--bg-2); color: var(--ink-2); transition: border-color var(--dur), background var(--dur); }
  .card:hover { border-color: #33496f; }
  .card.active { border-color: var(--blue); background: #172a47; color: var(--ink); }
  .card b { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; color: var(--ink); }
  .note { max-width: 620px; }
  .pill { font-size: 11px; font-weight: 500; border-radius: 6px; padding: 1px 6px; background: var(--yellow-bg); color: var(--yellow); white-space: nowrap; flex: none; }
  .card b { flex-wrap: wrap; }
  .inline { display: inline-flex; align-items: center; gap: 6px; }
  .test { display: flex; flex-direction: column; gap: 10px; max-width: 620px; padding: 12px 14px; border-radius: var(--radius-lg); border: 1px solid var(--line-2); background: var(--bg-2); }
  .test b { font-weight: 600; }
  .btn.small { height: 28px; padding: 0 10px; font-size: 12px; }
  .btn.pick { border-color: #33496f; color: var(--blue-soft); }
  .btn.rec { border-color: var(--peach); color: var(--peach); }
  .rec-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--peach); animation: blink 1s infinite; }
  @keyframes blink { 50% { opacity: 0.3; } }
  .meter { flex: 1; max-width: 260px; height: 8px; border-radius: 4px; background: var(--bg-0); border: 1px solid var(--line); overflow: hidden; }
  .meter > div { height: 100%; background: var(--peach); transition: width 80ms linear; }
  .choices { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .choice { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 6px; border-radius: var(--radius); border: 1px solid var(--line-2); background: var(--bg-1); }
  .choice.picked { border-color: var(--blue); background: #172a47; }
  .label { font-size: 18px; font-weight: 600; color: var(--ink); }
  .reveal { color: var(--ink-3); text-align: center; }
  .reveal.me { color: var(--blue-soft); }
</style>
