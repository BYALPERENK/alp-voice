// Açılışta WebView2'nin gerekli özellikleri sağlayıp sağlamadığını denetler. Rust tarafı da
// en düşük sürümü denetler (src-tauri/src/lib.rs → check_webview2); bu ikinci kontrol,
// sürüm numarası yetse bile bir özellik kapalıysa anlaşılır bir mesaj göstermek içindir.

/** Eksik özelliklerin kullanıcıya gösterilecek adları; boşsa her şey yerinde. */
export function missingFeatures(): string[] {
  const miss: string[] = []
  if (typeof RTCPeerConnection !== 'function') miss.push('WebRTC (RTCPeerConnection)')
  else if (typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.prototype.getSynchronizationSources !== 'function') {
    miss.push('WebRTC ses seviyesi (getSynchronizationSources)')
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || !navigator.mediaDevices.enumerateDevices) {
    miss.push('mikrofon erişimi (mediaDevices)')
  }
  try {
    new CompressionStream('deflate-raw')
    new DecompressionStream('deflate-raw')
  } catch {
    miss.push('davet kodu sıkıştırma (CompressionStream deflate-raw)')
  }
  // Çıkış cihazı seçimi iki çalma yolunda da gerekli: <audio> ve Web Audio (player.ts).
  if (typeof HTMLMediaElement === 'undefined' || typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId !== 'function') {
    miss.push('çıkış cihazı seçimi (HTMLMediaElement.setSinkId)')
  }
  if (typeof AudioContext === 'undefined' || typeof (AudioContext.prototype as { setSinkId?: unknown }).setSinkId !== 'function') {
    miss.push('çıkış cihazı seçimi (AudioContext.setSinkId)')
  }
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') miss.push('güvenli rastgele sayı (crypto)')
  return miss
}
