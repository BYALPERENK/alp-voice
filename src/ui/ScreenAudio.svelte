<script lang="ts">
  // İzlenen paylaşımın sesi. Görüntüden ayrı durur: başka görünüme geçilince görüntü alanı kapanır,
  // ses sürer. "Sağırlaştır" ve çıkış aygıtı sorunları bu sesi de kapsar.
  import { devices } from '../lib/audio/devices.svelte'
  import { room } from '../lib/call/room.svelte'
  import { errText, log } from '../lib/log.svelte'
  import { screenShare } from '../lib/screen/screen.svelte'
  import { settings } from '../lib/settings.svelte'

  let el = $state<HTMLAudioElement>()
  let sinkOk = $state(false)
  const silent = $derived(!sinkOk || screenShare.muted || room.deafened || devices.outputMissing || room.outputFailed)

  $effect(() => {
    const tracks = screenShare.stream?.getAudioTracks() ?? []
    if (el) el.srcObject = tracks.length > 0 ? new MediaStream(tracks) : null
  })
  // Ses, seçili çıkışa uygulanmadan açılmaz. Aygıt değişimleri sıraya girer: geç biten eski bir
  // değişim sesi yanlış aygıta taşıyamaz.
  let changes = Promise.resolve()
  $effect(() => {
    const id = settings.output.id
    const e = el
    if (!e) return
    sinkOk = false
    const current = () => e === el && id === settings.output.id
    changes = changes
      .then(async () => {
        if (!current()) return
        await e.setSinkId(id === 'default' ? '' : id)
        if (current()) sinkOk = true
      })
      .catch((err) => log(`Paylaşılan ses çıkışa verilemedi: ${errText(err)}`, 'warn'))
  })
  $effect(() => {
    if (!el) return
    el.volume = screenShare.volume
    el.muted = silent
  })
</script>

<audio bind:this={el} autoplay muted></audio>
