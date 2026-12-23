<script lang="ts">
  import { onDestroy } from 'svelte'
  import { chooseInput, chooseOutput, deviceLabel, devices, micErrorText } from '../../lib/audio/devices.svelte'
  import { LevelMeter, playTestTone } from '../../lib/audio/player'
  import { keyFromEvent, keyFromMouse } from '../../lib/audio/ptt.svelte'
  import { applyOutput, room, switchInput } from '../../lib/call/room.svelte'
  import { sanitizeNick } from '../../lib/invite/codec'
  import { errText, log, logText, logs } from '../../lib/log.svelte'
  import type { AppInfo } from '../../lib/platform'
  import { saveSettingsSoon, settings } from '../../lib/settings.svelte'
  import { remeasure } from '../../lib/screen/screen.svelte'
  import { qualityText } from '../../lib/screen/text'
  import { system } from '../../lib/system.svelte'
  import Icon from '../Icon.svelte'
  import { account, saveNick } from '../../lib/account/account.svelte'
  import About from './About.svelte'
  import AccountSettings from './AccountSettings.svelte'
  import NoiseSettings from './NoiseSettings.svelte'
  import VadSettings from './VadSettings.svelte'
  import { ui, type SettingsTab } from '../ui.svelte'

  let { info = null }: { info?: AppInfo | null } = $props()

  const hw = $derived(settings.screen.hardware?.usable.length ? settings.screen.hardware : null)

  const TABS: { id: SettingsTab; label: string }[] = [
    { id: 'audio', label: 'Ses' },
    { id: 'talk', label: 'Konuşma' },
    { id: 'profile', label: 'Profil' },
    { id: 'account', label: 'Hesap' },
    { id: 'diagnostics', label: 'Tanılama' },
    { id: 'about', label: 'Hakkında' },
  ]

  /** Sekmeler arasında ok tuşlarıyla gezinme (WAI-ARIA sekme deseni) */
  function tabKey(e: KeyboardEvent) {
    const i = TABS.findIndex((t) => t.id === ui.settingsTab)
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : null
    if (next === null) return
    e.preventDefault()
    const t = TABS[(next + TABS.length) % TABS.length]
    ui.settingsTab = t.id
    document.getElementById(`tab-${t.id}`)?.focus()
  }

  // ---------- mikrofon testi ----------
  let testing = $state(false)
  let level = $state(0)
  let testError = $state('')
  let testStream: MediaStream | null = null
  let meter: LevelMeter | null = null
  let raf = 0

  async function startTest() {
    stopTest()
    testError = ''
    try {
      const id = settings.input.id
      testStream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: id === 'default' ? undefined : { exact: id }, echoCancellation: true, autoGainControl: true, noiseSuppression: true },
      })
      meter = new LevelMeter(testStream)
      const tick = () => {
        level = meter?.level() ?? 0
        raf = requestAnimationFrame(tick)
      }
      tick()
      testing = true
    } catch (e) {
      testError = micErrorText(e)
      log(`Mikrofon testi: ${errText(e)}`, 'error')
    }
  }

  function stopTest() {
    cancelAnimationFrame(raf)
    meter?.close()
    meter = null
    testStream?.getTracks().forEach((t) => t.stop())
    testStream = null
    testing = false
    level = 0
  }

  $effect(() => {
    if (ui.settingsTab !== 'audio') stopTest()
  })
  // Tuş yakalama yalnızca Konuşma sekmesinde: başka sekmede yazılan harf bas-konuş tuşu olmasın.
  $effect(() => {
    if (ui.settingsTab !== 'talk') capturing = false
  })
  onDestroy(stopTest)

  async function onInput(id: string) {
    chooseInput(id)
    if (testing) await startTest()
    if (room.phase === 'in-room') await switchInput()
  }

  async function onOutput(id: string) {
    chooseOutput(id)
    await applyOutput()
  }

  let toneBusy = $state(false)
  async function tone() {
    toneBusy = true
    try {
      await playTestTone(settings.output.id)
    } catch (e) {
      log(`Deneme sesi çalınamadı: ${errText(e)}`, 'error')
    }
    toneBusy = false
  }

  // ---------- bas-konuş tuşu ----------
  let capturing = $state(false)

  function captureKey(e: KeyboardEvent) {
    if (!capturing) return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') {
      capturing = false
      return
    }
    const k = keyFromEvent(e)
    if (k) setKey(k)
  }

  function captureMouse(e: MouseEvent) {
    if (!capturing) return
    const k = keyFromMouse(e)
    if (k) {
      e.preventDefault()
      setKey(k)
    }
  }

  function setKey(k: { vk: number; name: string }) {
    settings.ptt = k
    capturing = false
    saveSettingsSoon()
  }

  // ---------- profil ----------
  let nickDraft = $state(settings.nick)
  let nickError = $state(false)
  /** Odadayken ad değiştirilemez: diğerleri katılırken bildirilen adı görür, değişiklik onlara yansımaz. */
  const nickLocked = $derived(room.phase === 'in-room' || room.phase === 'joining')
  let nickServerError = $state('')
  let nickEditing = false
  // Ad başka yerden değişirse (hesabın imzalı adı) yazılmakta olmayan kutu güncellenir.
  $effect(() => {
    const n = settings.nick
    if (!nickEditing) nickDraft = n
  })
  async function commitNick() {
    nickEditing = false
    const n = sanitizeNick(nickDraft)
    nickError = !n
    nickServerError = ''
    nickDraft = n || settings.nick
    if (!n) return
    // Hesap varsa önce imzalı profil: reddedilirse yerel ad da değişmez.
    const r = await saveNick(n)
    if (!r.ok) {
      nickServerError = r.text
      nickDraft = settings.nick
    }
  }

  let copied = $state(false)
  async function copyLog() {
    try {
      await navigator.clipboard.writeText(logText())
      copied = true
      setTimeout(() => (copied = false), 1600)
    } catch (e) {
      log(`Günlük kopyalanamadı: ${errText(e)}`, 'error')
    }
  }
</script>

<svelte:window onkeydown={captureKey} onmousedown={captureMouse} />

<div class="settings">
  <div class="head">
    <h1>Ayarlar</h1>
    <div class="tabs" role="tablist">
      {#each TABS as t (t.id)}
        <button
          role="tab"
          id="tab-{t.id}"
          class="tab"
          class:active={ui.settingsTab === t.id}
          aria-selected={ui.settingsTab === t.id}
          aria-controls="settings-panel"
          tabindex={ui.settingsTab === t.id ? 0 : -1}
          onclick={() => (ui.settingsTab = t.id)}
          onkeydown={tabKey}>{t.label}</button
        >
      {/each}
    </div>
  </div>

  <div class="content" role="tabpanel" id="settings-panel" aria-labelledby="tab-{ui.settingsTab}">
    {#if ui.settingsTab === 'audio'}
      <section class="group">
        <h2>Mikrofon</h2>
        <select class="select" aria-label="Mikrofon" value={settings.input.id} onchange={(e) => onInput(e.currentTarget.value)}>
          {#if devices.inputMissing}<option value={settings.input.id}>{settings.input.label || 'Kayıtlı mikrofon'} (takılı değil)</option>{/if}
          {#if devices.inputs.length === 0}<option value="default">Varsayılan</option>{/if}
          {#each devices.inputs as d (d.deviceId)}<option value={d.deviceId}>{deviceLabel(devices.inputs, d.deviceId)}</option>{/each}
        </select>
        <div class="row">
          <button class="btn" onclick={testing ? stopTest : startTest}>
            <Icon name="microphone" size={16} />{testing ? 'Testi durdur' : 'Mikrofonu dene'}
          </button>
          <div class="meter" aria-label="Mikrofon seviyesi"><div style="width:{Math.round(level * 100)}%"></div></div>
        </div>
        {#if testError}<div class="banner error"><Icon name="alert-triangle" size={16} />{testError}</div>{/if}
        <p class="muted small">Yankı engelleme ve otomatik ses seviyesi her zaman açık.</p>
      </section>

      <NoiseSettings />

      <section class="group">
        <h2>Hoparlör / kulaklık</h2>
        <select class="select" aria-label="Hoparlör / kulaklık" value={settings.output.id} onchange={(e) => onOutput(e.currentTarget.value)}>
          {#if devices.outputMissing}<option value={settings.output.id}>{settings.output.label || 'Kayıtlı cihaz'} (takılı değil)</option>{/if}
          {#if devices.outputs.length === 0}<option value="default">Varsayılan</option>{/if}
          {#each devices.outputs as d (d.deviceId)}<option value={d.deviceId}>{deviceLabel(devices.outputs, d.deviceId)}</option>{/each}
        </select>
        <div class="row">
          <button class="btn" onclick={tone} disabled={toneBusy}><Icon name="volume" size={16} />Deneme sesi çal</button>
        </div>
        <p class="muted small">Seçili cihaz çıkarılırsa ses hoparlöre geçirilmez, duraklatılır.</p>
      </section>

      <section class="group">
        <h2>Gelişmiş</h2>
        <label class="field">
          <span>Çalma yöntemi (deneysel)</span>
          <select class="select" bind:value={settings.playback} onchange={saveSettingsSoon}>
            <option value="element">Standart (önerilen)</option>
            <option value="webaudio">Web Audio — yankı testi için</option>
          </select>
        </label>
        <p class="muted small">Değişiklik bir sonraki odada geçerli olur.</p>
      </section>
    {:else if ui.settingsTab === 'talk'}
      <section class="group">
        <h2>Konuşma modu</h2>
        <div class="modes">
          <button class="mode" class:active={settings.mode === 'open'} aria-pressed={settings.mode === 'open'} onclick={() => { settings.mode = 'open'; saveSettingsSoon() }}>
            <Icon name="microphone" size={20} />
            <span><b>Açık mikrofon</b><br /><span class="muted small">Konuştuğun her şey iletilir.</span></span>
          </button>
          <button class="mode" class:active={settings.mode === 'vad'} aria-pressed={settings.mode === 'vad'} onclick={() => { settings.mode = 'vad'; saveSettingsSoon() }}>
            <Icon name="wave-sine" size={20} />
            <span><b>Ses algılama</b><br /><span class="muted small">Konuşunca açılır.</span></span>
          </button>
          <button class="mode" class:active={settings.mode === 'ptt'} aria-pressed={settings.mode === 'ptt'} onclick={() => { settings.mode = 'ptt'; saveSettingsSoon() }}>
            <Icon name="keyboard" size={20} />
            <span><b>Bas-konuş</b><br /><span class="muted small">Yalnızca tuşa basılıyken iletilir.</span></span>
          </button>
        </div>
      </section>

      {#if settings.mode === 'vad'}
        <VadSettings />
      {/if}

      {#if settings.mode === 'ptt'}
        <section class="group">
          <h2>Bas-konuş tuşu</h2>
          <div class="row">
            <div class="key">{settings.ptt.name}</div>
            <button class="btn" class:capturing onclick={() => (capturing = !capturing)} onblur={() => (capturing = false)} aria-pressed={capturing}>
              {capturing ? 'Bir tuşa ya da fare yan tuşuna bas… (Esc: vazgeç)' : 'Değiştir'}
            </button>
          </div>
          <p class="muted small">Tuş oyunda da çalışmaya devam eder (tuş yutulmaz). Yönetici olarak çalışan bazı oyunlarda Windows tuşu gizleyebilir.</p>
        </section>
      {/if}
    {:else if ui.settingsTab === 'profile'}
      <section class="group">
        <h2><label for="nick">Takma adın</label></h2>
        <input id="nick" class="input narrow" class:invalid={nickError} maxlength="32" bind:value={nickDraft} disabled={nickLocked} onfocus={() => (nickEditing = true)} onblur={() => void commitNick()} oninput={() => (nickError = false)} onkeydown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        {#if nickError}<p class="small err">Takma ad boş olamaz; önceki ad korundu.</p>{/if}
        {#if nickServerError}<p class="small err">{nickServerError}</p>{/if}
        {#if nickLocked}<p class="small warn">Odadayken değiştirilemez; odadan çıkınca değiştirebilirsin.</p>{/if}
        {#if account.view?.state.kind === 'ready'}
          <p class="muted small">Odadaki kişilerin ve arkadaşlarının gördüğü ad. Arkadaşların değişikliği sunucuya bağlandığında görür.</p>
        {:else}
          <p class="muted small">Odadaki diğer kişilerin gördüğü ad. Hesap yok; bu ad yalnızca bu bilgisayarda saklanır.</p>
        {/if}
      </section>
    {:else if ui.settingsTab === 'account'}
      <AccountSettings />
    {:else if ui.settingsTab === 'about'}
      <About {info} />
    {:else}
      <section class="group">
        <h2>Uygulama</h2>
        {#if info}
          <dl>
            <dt>Sürüm</dt><dd>{info.version}{info.debugBuild ? ' (geliştirme)' : ''}</dd>
            {#if info.webviewVersion}<dt>WebView2</dt><dd>{info.webviewVersion}</dd>{/if}
            <dt>Kilit/uyku izleme</dt>
            <dd class:warn={!system.watching}>{system.watching ? 'çalışıyor (ekran kilitlenince mikrofon kapanır)' : 'çalışmıyor'}</dd>
            <dt>Veri klasörü</dt><dd class="mono selectable">{info.dataDir}</dd>
            {#if info.temporary}<dt></dt><dd class="warn">Exe'nin klasörüne yazılamıyor; ayarlar kaydedilmiyor.</dd>{/if}
          </dl>
        {:else}
          <p class="muted small">Uygulama bilgisi alınamadı.</p>
        {/if}
      </section>
      <section class="group">
        <h2>Ekran paylaşımı ölçümü</h2>
        {#if hw}
          <p class="muted small">{hw.software ? 'Ekran kartı kullanılamıyor, işlemci kullanılacak.' : 'Ekran kartı kullanılacak.'} En yüksek ayar: {qualityText(hw.usable.at(-1)!)}. Ekran kartını ya da sürücüsünü değiştirdiysen yeniden ölç.</p>
          <div class="row"><button class="btn" onclick={remeasure}>Yeniden ölç</button></div>
        {:else}
          <p class="muted small">Bilgisayarın, ekranını bir sonraki paylaşmanda ölçülecek.</p>
        {/if}
      </section>
      <section class="group grow">
        <div class="row between">
          <h2>Günlük</h2>
          <button class="btn" onclick={copyLog}><Icon name={copied ? 'check' : 'clipboard-text'} size={16} />{copied ? 'Kopyalandı' : 'Günlüğü kopyala'}</button>
        </div>
        <p class="muted small">Günlük yalnızca bellekte tutulur, diske yazılmaz. Bir sorun bildirirken kopyalayıp paylaşabilirsin.</p>
        <ol class="log mono">
          {#each logs as l, i (i)}
            <li class={l.level}><time>{l.t}</time> {l.msg}</li>
          {/each}
        </ol>
      </section>
    {/if}
  </div>
</div>

<style>
  .settings { height: 100%; display: flex; flex-direction: column; }
  .head { padding: 22px 28px 0; display: flex; flex-direction: column; gap: 14px; border-bottom: 1px solid var(--line); }
  .tabs { display: flex; gap: 2px; }
  .tab { border: 0; background: transparent; color: var(--ink-3); padding: 8px 12px 10px; border-bottom: 2px solid transparent; margin-bottom: -1px; transition: color var(--dur), border-color var(--dur); }
  .tab:hover { color: var(--ink); }
  .tab.active { color: var(--ink); border-bottom-color: var(--blue); }
  .content { flex: 1; overflow-y: auto; padding: 20px 28px 28px; display: flex; flex-direction: column; gap: 22px; }
  /* Ana sayfa ve katılma ekranı gibi ortalanmış sütun (geniş pencerede ekranlar arası zıplama olmasın) */
  .content > :global(*), .head > * { width: 100%; max-width: 696px; margin-inline: auto; }
  .group { display: flex; flex-direction: column; gap: 9px; }
  .group.grow { flex: 1; min-height: 240px; }
  .row { display: flex; align-items: center; gap: 12px; }
  .row.between { justify-content: space-between; }
  .select, .narrow { max-width: 420px; }
  .meter { flex: 1; max-width: 260px; height: 8px; border-radius: 4px; background: var(--bg-0); border: 1px solid var(--line); overflow: hidden; }
  .meter > div { height: 100%; background: var(--green); transition: width 60ms linear; }
  .modes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; max-width: 660px; }
  .mode { display: flex; gap: 12px; align-items: flex-start; text-align: left; padding: 14px; border-radius: var(--radius-lg); border: 1px solid var(--line-2); background: var(--bg-2); color: var(--ink-2); transition: border-color var(--dur), background var(--dur); }
  .mode:hover { border-color: #33496f; }
  .mode.active { border-color: var(--blue); background: #172a47; color: var(--ink); }
  .mode b { font-weight: 600; color: var(--ink); }
  .key { min-width: 140px; height: 32px; display: flex; align-items: center; padding: 0 12px; border-radius: var(--radius); background: var(--bg-0); border: 1px solid var(--line-2); }
  .btn.capturing { border-color: var(--blue); color: var(--blue-soft); }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 0; font-size: 12.5px; }
  dt { color: var(--ink-3); }
  dd { margin: 0; word-break: break-all; }
  .warn { color: var(--yellow); }
  .err { color: var(--red); }
  .invalid { border-color: var(--red) !important; }
  .log { list-style: none; margin: 0; padding: 8px 10px; flex: 1; min-height: 200px; overflow-y: auto; background: var(--bg-0); border: 1px solid var(--line); border-radius: var(--radius); font-size: 11.5px; user-select: text; cursor: text; }
  .log li { padding: 2px 0; color: var(--ink-2); }
  .log li.warn { color: var(--yellow); }
  .log li.error { color: var(--red); }
  .log time { color: var(--ink-4); margin-right: 6px; }
</style>
