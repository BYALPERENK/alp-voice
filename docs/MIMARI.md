# alp-voice — Mimari Doküman

> Sürüm: 0.4 (taslak) · Tarih: 2026-12-18 · Durum: 0.2.2 saha testinden geçti; 1.0'dan önce isteğe bağlı üyelik ve buluşma sunucusu ekleniyor (Aşama 6, [UYELIK.md](UYELIK.md))

Bu doküman, projenin başında kararlaştırılan gereksinimleri, mimariyi ve yol haritasını tek yerde toplar. Kararlar değiştikçe güncellenir; değişiklikler en alttaki **Karar Günlüğü**'ne işlenir.

**Terimler:** Bu dokümanda **"ses aktarma"** (relay), sesin bir üyeden diğerine host üzerinden iletilmesi demektir ve v1'de **yoktur**. **"Host devri"** ise oda sahipliğinin başka bir üyeye verilmesidir (§6.5).

---

## 1. Amaç

Kurulum, üyelik ve merkezi sunucu **gerektirmeyen**, Windows için **portable** bir sesli iletişim uygulaması. Kullanıcı exe'ye çift tıklar, bir bağlantı kodu paylaşır ve konuşur. Teknik bilgi (port açma, ağ ayarı vb.) gerektirmez. İsteyen, bir buluşma sunucusunda hesap açıp arkadaşlarının odasına tek tıkla girebilir.

## 2. Gereksinimler

### 2.1 Fonksiyonel

| # | Gereksinim |
|---|---|
| F1 | Birebir (1:1) sesli görüşme |
| F2 | Grup odası, **en fazla 8 kişi** |
| F3 | Giriş (mikrofon) ve çıkış (hoparlör/kulaklık) cihazı ayrı ayrı seçilebilir |
| F4 | Üyelik **zorunlu değil**; hesapsız kullanıcı yalnızca takma ad girer |
| F5 | Bağlantı, **elle paylaşılan davet/cevap kodlarıyla** kurulur (WhatsApp vb. üzerinden) |
| F6 | Her bağlantı için **ping** gösterilir (1:1 ve grup) |
| F7 | Yankı engelleme (AEC), otomatik ses seviyesi (AGC) |
| F8 | Gürültü bastırma (Discord benzeri, AI tabanlı) — *kütüphane ayrıca seçilecek, bkz. §7.4* |
| F9 | Bas-konuş (push-to-talk) veya ses algılama (voice activity) seçimi |
| F10 | Kişi başı ses seviyesi ayarı |
| F11 | Mikrofonu kapat (mute) ve hoparlörü kapat / sağırlaştır (deafen) |
| F12 | Bağlantı kopunca otomatik yeniden bağlanma (mümkün olan durumlarda, bkz. §9) |
| F13 | Davet kodları **tek kullanımlık** ve **süreli** (hedef 10 dk; R4 gecikme testine göre kısaltılabilir) |
| F14 | **İsteğe bağlı üyelik:** davetle açılan, şifresiz ve e-postasız hesap; arkadaş listesi; arkadaşın odasına tek tıkla katılma ([UYELIK.md](UYELIK.md)) |

### 2.2 Fonksiyonel olmayan

| # | Gereksinim |
|---|---|
| N1 | **Portable:** tek exe, kurulum yok, yönetici yetkisi yok |
| N2 | **Sunucusuz çalışabilir:** temel kullanım (kodla bağlanma) hiçbir proje sunucusu gerektirmez. Buluşma sunucusu isteğe bağlıdır, ses taşımaz ve kapanması uygulamayı durdurmaz; hesabı olmayan uygulama ona bağlanmaz. TURN yok |
| N3 | **Güvenli:** ses her zaman iki kişi arasında doğrudan ve uçtan uca şifreli akar; uygulama ses kaydı, görüşme günlüğü, log veya telemetri tutmaz |
| N4 | **Düşük gecikme:** ses aracısız, doğrudan akar |
| N5 | **Hafif:** exe ~5–15 MB, düşük CPU/RAM |
| N6 | **Sade arayüz:** az buton, hafif/pastel renkler, Türkçe |
| N7 | **Açık kaynak** |

### 2.3 Kapsam dışı (şimdilik)

- Yazılı sohbet
- Windows dışındaki işletim sistemleri
- TURN / aktarma sunucusu (ileride değerlendirilebilir; buluşma sunucusu ses aktarmaz)
- Host üzerinden **ses aktarma** (R4 sonuçlarına göre ileride değerlendirilebilir, bkz. §6.4)
- UPnP / NAT-PMP ile port eşleme (R4 sonuçlarına göre)
- Otomatik güncelleme
- Görüntü / ekran paylaşımı

## 3. Teknoloji Yığını

| Katman | Seçim | Neden |
|---|---|---|
| Uygulama kabuğu | **Tauri 2** (Rust) | Küçük exe, WebView2 kullanır, bellek güvenli, izin (capability) sistemi |
| Arayüz | **Svelte + TypeScript** (Vite) | Hafif, az kod, hızlı |
| Ses/ağ motoru | **WebView2'nin yerleşik WebRTC'si** | Şifreleme, Opus, NAT aşma, AEC/AGC/NS, istatistikler hazır |
| NAT keşfi | Herkese açık **STUN** sunucuları | Yalnızca "dışarıdan hangi IP ve port ile görünüyorum?" sorusunu cevaplar; ses görmez |
| Bas-konuş tuşu | Rust'ta `GetAsyncKeyState` ile yoklama | Tuşu yutmaz (oyun da tuşu görür); klavye hook'u kullanılmaz (antivirüs "keylogger" sanmasın) |
| Veri klasörü | Exe yanında `alp-voice-data\` (ayarlar + WebView2 profili) | Portable; registry/AppData kullanılmaz, bkz. §12.1 |
| Sıkıştırma | Tarayıcının yerleşik `CompressionStream('deflate-raw')` | Ek bağımlılık yok |
| Derleme/CI | GitHub Actions | Sabitlenmiş araç ve Action sürümleri, `npm ci` / `cargo --locked`, SHA-256 özetleri, GitHub derleme kanıtı (attestation) |

**Çalışma ortamı bağımlılığı:** WebView2 Runtime. Windows 11'de ve güncel Windows 10'da hazır gelir. Yoksa arayüz açılamayacağı için uyarı **Rust tarafında, pencere oluşturulmadan önce** yerel bir Windows mesaj kutusuyla (`MessageBox`) gösterilir.

## 4. Genel Mimari

```
┌──────────────────────── alp-voice.exe ────────────────────────┐
│                                                               │
│  Rust (Tauri çekirdeği)               WebView2 (Svelte UI)    │
│  ┌──────────────────────┐   IPC   ┌─────────────────────────┐ │
│  │ • WebView2 kontrolü   │◄──────►│ UI katmanı (ekranlar)    │ │
│  │ • Tek örnek kilidi    │        ├─────────────────────────┤ │
│  │ • Pencere / tepsi     │        │ invite/  davet kodları   │ │
│  │ • Ayarlar dosyası     │        │ room/    oda & protokol  │ │
│  │ • Bas-konuş tuşu (PTT)│        │ rtc/     PeerConnection  │ │
│  │ • Kilit/uyku olayları │        │ audio/   ses hattı       │ │
│  │ • Mikrofon izni       │        │ stats/   ping & kalite   │ │
│  └──────────────────────┘        └─────────────────────────┘ │
└───────────────────────────────────────────────────────────────┘
          │ STUN (yalnızca adres keşfi)     │ DTLS-SRTP (ses), DTLS (kontrol)
          ▼                                  ▼
   stun.l.google.com              Diğer kullanıcılar (doğrudan, P2P)
   stun.cloudflare.com
```

**İlke:** Rust tarafı ince tutulur (yalnızca işletim sistemine erişim gereken işler). Uygulama mantığı TypeScript'tedir. IPC'de yalnızca gerekli birkaç komut açılır. **İstisna:** hesap anahtarları, arkadaş listesi, katılma izni ve buluşma sunucusu bağlantısı Rust'tadır; anahtarlar arayüze hiç geçmez ve arayüzün dış ağa erişimi kapalı kalır (UYELIK §7).

## 5. Bağlantı Kurma: Davet Kodları

### 5.1 Akış (1:1)

```
 A (davet eden)                          B (katılan)
 ──────────────                          ───────────
 1. "Davet oluştur"
    Mikrofon açılır, ICE adayları toplanır
    DAVET KODU üretilir ──(WhatsApp)──►  2. Kodu yapıştırır
                                            Mikrofon açılır, ICE adayları toplanır
 3. Cevap kodunu yapıştırır ◄─(WhatsApp)── CEVAP KODU üretilir
 4. Bağlantı kurulur ◄═══════ DTLS-SRTP ═══════► Bağlantı kurulur
```

- **Trickle yok:** Kod üretilmeden önce ICE adayları toplanır, böylece tek kod yeterli olur. Toplamanın bitmesi `iceGatheringState === "complete"` ile beklenir; yalnızca üst sınır konur (~10 sn; sanal ağ bağdaştırıcıları (VPN, Hyper-V) yüzünden uzayabildiği için 3–5 sn ve aday süzme değerlendirilecek).
- **Kod kaynağı:** Kod, `createOffer()`/`createAnswer()` çıktısından değil, toplama bittikten sonraki `pc.localDescription` değerinden üretilir (adaylar ancak orada bulunur). Üst sınırda kesilen toplama "tam" sayılmaz; o ana kadar toplananlarla kod üretilir.
- **Önce mikrofon:** `getUserMedia` teklif/cevap oluşturulmadan **önce** çağrılır. Chromium, mikrofon izni yokken yerel IP'leri mDNS adlarıyla gizler; bu durumda aynı ağdaki iki kişi bağlanamayabilir (R1'de doğrulanacak).
- **Önce teşhis:** Kod üretilirken NAT durumu kontrol edilir (bkz. §5.3); sorun varsa kullanıcı kodu göndermeden önce uyarılır.

### 5.2 Kod formatı

```
ALPV1.<base64url( deflate-raw( JSON ) )>.<CRC32>
```

- **Ayraç `.`'dır:** base64url alfabesi `-` ve `_` içerdiği için `-` ayraç olarak kullanılamaz.
- **Kontrol toplamı CRC32'dir:** Kopyala-yapıştırda eksik/bozuk kodu yakalayıp anlaşılır hata gösterir. Göndereni doğrulamaz.
- **Yapıştırma temizliği:** Çözmeden önce boşluklar, satır sonları ve sıfır genişlikli/görünmez karakterler temizlenir (mesajlaşma uygulamaları bunları ekleyebilir).

JSON içeriği (taslak):

| Alan | Açıklama |
|---|---|
| `v` | Protokol sürümü |
| `t` | `"offer"` veya `"answer"` |
| `id` | Davetin rastgele kimliği (128 bit) — cevap bu kimliğe bağlanır |
| `exp` | Son geçerlilik zamanı (oluşturan + süre) |
| `nick` | Takma ad |
| `room` | Grup davetiyse oda bilgisi (oda kimliği, oda sahibi) |
| `sdp` | SDP'nin tamamı (deflate ile sıkıştırılır) |

- **İlk sürümde tam SDP:** SDP olduğu gibi sıkıştırılıp gönderilir. Yalnızca gerekli alanları gönderip karşı tarafta SDP'yi yeniden kurmak (küçültme) Opus/DataChannel müzakeresini bozma riski taşıdığı için ileriye, isteğe bağlı bir iyileştirme olarak bırakılır. Kodun uzun olması sorun değildir. (Bu karar yalnızca paylaşılan kodla ilgilidir; DTX gibi ayarlar için kendi tarafımızda SDP düzenlenebilir, bkz. §7.1.)
- **Boyut sınırları:** Yapıştırılan kodun kendi uzunluğu (ör. 32 KB) ve açılmış boyutu (ör. 64 KB) sınırlanır. Açılmış boyut sınırı açma işlemi **sırasında** uygulanır (sıkıştırma bombasına karşı). Sınır aşılırsa "bu kod desteklenmeyecek kadar büyük" hatası gösterilir, sessizce düşürülmez.
- **SDP denetimi (Aşama 1):** Karşı tarafın SDP'si uygulanmadan önce ayrıştırılır: yalnızca bir ses ve bir veri kanalı bölümü kabul edilir (video vb. reddedilir), ICE adayı sayısı sınırlanır.
- **Tür kontrolü:** Yanlış türde kod yapıştırılırsa (ör. davet beklenirken cevap kodu, ya da kendi ürettiği kod) açık bir hata verilir.
- **Tek kullanım ve kabul:** Davet eden taraf her daveti **kendine ait bekleyen bir bağlantıya** bağlar ve bellekte tutar. Bir cevap geldiğinde şu kontroller **tek adımda** yapılır: davet hâlâ bekliyor mu, süresi dolmadı mı, iptal edilmedi mi, oda dolu değil mi (8 kişi sınırına bekleyen davetler de dahildir). Kabul edilince davet silinir; aynı kimlikle gelen ikinci cevap reddedilir. Süresi dolan veya iptal edilen davetin bekleyen bağlantısı kapatılır.
- **Süre:** Davet eden taraf kendi saatine göre süreyi aşan cevapları reddeder (saat farkı sorunu olmaması için kontrol davet edende yapılır). Katılan taraf da `exp` alanına bakıp süresi geçmiş kod için uyarı verir. 10 dakikalık hedef, R4'teki gecikmeli yapıştırma testinde bağlantının hâlâ kurulabildiği süreye göre kısaltılabilir.
- **Ne içerir:** Kodda şifreleme anahtarı yoktur; anahtarlar bağlantı sırasında iki bilgisayar arasında üretilir. Kod; dış ve **yerel ağ** IP adreslerini, DTLS parmak izini ve o oturuma özel geçici ICE kimlik bilgilerini (ufrag/pwd) içerir. Bunlar tek başına konuşmayı dinlemeye yetmez ama kod yine de gizli tutulmalıdır: arayüz "kodu yalnızca konuşacağın kişiyle paylaş" uyarısı gösterir.
- **Paylaşım kanalı:** Kodun paylaşıldığı kanalın (WhatsApp vb.) güvenilir olduğu varsayılır. Tek kullanım ve süre, eski kodun tekrar kullanılmasını önler; ama kodu ilk kullananın gerçekten davet edilen kişi olduğunu kanıtlamaz. Bu güvence paylaşım kanalına aittir. Ek doğrulama ekranı (güvenlik emojileri) bilinçli olarak eklenmemiştir.

### 5.3 NAT ve bağlantı başarısı

- Port açmaya gerek yoktur. STUN ile "UDP hole punching" yapılır; erişilebilirliği ICE bağlantı kontrolleri belirler.
- TURN olmadığı için **bazı ağ kombinasyonlarında doğrudan bağlantı kurulamaz** (ör. iki taraf da simetrik NAT arkasında; UDP'yi tamamen engelleyen kurum/okul ağları). Başarı oranı **henüz ölçülmedi**; R4'te ev, mobil, kurum ağı ve IPv6 kombinasyonlarıyla ölçülecek.
- **Ön teşhis (kod üretilirken):**
  - Hiç dış adres (srflx adayı) bulunamadıysa: "İnternete/STUN'a ulaşılamadı, bu kodla büyük olasılıkla bağlanılamaz" uyarısı.
  - İki STUN sunucusu farklı dış port bildiriyorsa (simetrik NAT): "Ağın doğrudan bağlantıyı zorlaştırıyor, bağlantı kurulamayabilir" uyarısı.
  - WebView2 158 srflx adayının yerel tabanını gizler (`rport 0`) ve STUN sunucusunun adını vermez; aynı dış adresi gören sunucuların adaylarını tek adayda birleştirir. Bu yüzden: her adres ailesinde tek dış adres varsa ve hiçbir STUN sunucusu hata vermediyse "ok"; bir ailede birden fazla dış port varsa (simetrik NAT ya da birden fazla ağ bağdaştırıcısı) "bilinmiyor" denir, uyarı gösterilmez.
  - Uyarı kodu engellemez; kullanıcı yine de deneyebilir.
- **Kodların elle iletilmesindeki gecikme (ilk gerçek testte bulundu):** Katılan taraf cevap kodunu ürettiği anda denetime başlar; oda sahibi ise ancak cevap kodunu yapıştırınca başlar. Arada kodun mesajlaşma uygulamasıyla iletilmesi vardır. Oda sahibinin modemi henüz konuşmadığı adresten gelen denetimleri düşürürse Chromium katılanın denetimlerini ~15 sn sonra bırakır ve bağlantı `failed` olur; uygulama eskiden bu anda odayı kapatıyordu. IPv4 ev ağlarında bu yüzden bağlantı kurulamıyor, iki tarafta da IPv6 olan ağlarda (ör. mobil hotspot) kuruluyordu.
  - **Çözüm:** İlk bağlantı kurulmadan gelen `failed` bağlantıyı kapatmaz (src/lib/call/peer.ts). Karşı tarafın adayları ~2 sn sonra yeni bir "foundation" ile yeniden eklenir; Chromium aynı adayı ikinci kez eklemeyi yok saydığı için bu gereklidir ve ölen denetimleri yeniden başlatır. Böylece katılanın modemindeki geçit de açık kalır. Oda sahibinin denetimleri gelince bağlantı kendiliğinden kurulur. Vazgeçme kararını oda mantığındaki süreler verir: katılan davet süresi boyunca bekler, oda sahibi yapıştırdıktan sonra 45 sn, üyeler arası 45 sn.
  - Edge 158 üzerinde deneyle doğrulandı: `failed` sonrası karşıdan gelen denetimle bağlantı toparlanıyor; aynı adayı yeniden eklemek denetim başlatmıyor, yeni foundation ile eklemek başlatıyor. Otomatik test: e2e/network.spec.ts.
  - Teşhis günlüğü: her cevapsız turda aday çifti sayısı, giden denetim, gelen cevap ve karşıdan gelen denetim sayıları; bağlantı kurulunca seçilen yolun türü (host/srflx/prflx), protokolü, IP ailesi ve ağ türü (ethernet/wifi/vpn). Adresler yazılmaz.
- 1:1'de bağlantı kurulamazsa anlaşılır bir mesaj gösterilir ("Ağlarınız arasında doğrudan bağlantı kurulamadı; farklı bir ağ deneyin").
- Grupta iki üye birbirine bağlanamazsa bkz. §6.4.

## 6. Grup Odası Mimarisi

### 6.1 Model: Oda sahibi + Mesh

- **Kontrol (kim girer, kim çıkar):** Odayı kuran kişi = **oda sahibi (host)**. Üye listesinin tek doğruluk kaynağı host'tur.
- **Ses:** Herkes herkese **doğrudan** bağlanır (full mesh). 8 kişide her kullanıcı 7 bağlantı tutar. Ses hiçbir zaman host üzerinden aktarılmaz.
- **Eşleştirme (signaling):** Yeni gelen kişi yalnızca host ile kod değiş tokuş eder. Diğer üyelerle bağlantı kurulumu, host üzerinden **şifreli kontrol kanalı** (WebRTC DataChannel) ile **otomatik** yapılır.
- **Her bağlantıda kontrol kanalı:** Yalnızca üye↔host değil, **her mesh bağlantısında** baştan bir `control` DataChannel'ı açılır (`negotiated: true`, sabit kanal kimliği). Böylece host devrinde yeni host'un herkesle kanalı hazır olur (§6.5) ve `bye` gibi mesajlar doğrudan gider.

```
 Kurulum (kod değişimi)             Konuşma (ses akışı)
   B ──kod── A(host) ──kod── C        B ◄──────► C
             │                          ▲ ╲    ╱ ▲
            kod                         │  ╲  ╱  │
             D                          ▼   ╲╱   ▼
                                        A ◄──────► D
```

### 6.2 Katılım akışı

1. Host, katılacak her kişi için ayrı bir davet kodu üretir (tek kullanımlık). Bekleyen davetler 8 kişi sınırına sayılır.
2. Katılan kişi cevap kodunu host'a gönderir; host kabul kontrollerini yapar (§5.2) ve bağlantı kurulur.
3. Host yeni kişiye **üye kimliğini kendisi atar** (üyenin kendi beyanı kullanılmaz), güncel üye listesini gönderir; diğer üyelere `member-joined` yayınlar.
4. Yeni üye ile her mevcut üye arasında, offer/answer mesajları host aracılığıyla iletilerek doğrudan bağlantı kurulur. **Ek kod paylaşımı yok.**
5. Çakışmayı (iki tarafın aynı anda offer göndermesi) önlemek için kural: **kimliği küçük olan taraf offer gönderir.** Aynı kural ICE restart için de geçerlidir.
6. Üye, host'un listesinde olmayan bir eşle bağlantı tutmaz (kısmi kopmalarda "hayalet üye" kalmasın). Host, bir üyeyle bağlantısı koptuğunda `member-left` yayınlar.

### 6.3 Kontrol protokolü

DataChannel `control` üzerinde JSON mesajlar (`src/lib/call/protocol.ts`; biçim doğrulaması ve birim testleri orada). **Şema doğrulaması tek başına yetmez; her mesajın kimden, hangi durumda kabul edileceği tanımlıdır** (yetki `src/lib/call/room.svelte.ts` içinde, mesajın geldiği bağlantıya göre).

| Mesaj | Kim gönderebilir → kime | Amaç |
|---|---|---|
| `hello` | yeni üye → host (yalnızca davet bağlantısında, ilk mesaj) | Takma ad |
| `welcome` | host → yeni üye (katılma bağlantısında kabul edilen tek mesaj, `room-closed` dışında) | Atanan üye kimliği, host, `epoch`, üye listesi |
| `members` | host → üye | Güncel tam üye listesi (host dahil). Liste host'u değiştiremez (`host` = gönderen olmalı); listede olmayanların bağlantısı kapatılır |
| `signal` | üye → host → hedef üye | Mesh eşleştirmesi (offer/answer). Host `from`'u **bağlantıdan** damgalar; kaynak ve hedef güncel üye olmalı; çift başına 30 sn'de en fazla 6 iletim. `att` (deneme kimliği): cevap yalnızca aynı denemenin teklifine uygulanır |
| `state` | herkes → herkes | Mute/deafen beyanı ve isteğe bağlı `noise` (gerçekte çalışan gürültü bastırma: `off`/`webrtc`/`ai`). "Konuşuyor" her istemcide yerel ölçülür |
| `links` | üye → host | Üyenin doğrudan bağlı olduğu üyeler (devir adaylığı için). Host cevaben güncel listeyi gönderir |
| `kick` | host → herkes | Odadan çıkarma: tüm üyelere gider; host çıkarılanın yetkisini hemen kaldırır, herkes o kişiyle bağlantısını kapatır |
| `host-transfer` / `host-accept` | host → aday, aday → host | Host devrinin iki aşamalı onayı (§6.5) |
| `host-changed` | (eski) host → herkes | Yeni host, `epoch` + 1 ve kimlik sayacı (`next`) |
| `bye` | herkes → herkes | İsteyerek ayrılma; o bağlantı hemen kapanır. Üyeliği yalnızca host'un listesi belirler |
| `room-closed` | host → herkes | Host odayı kapattı (ya da oda dolu) |

- **Mesh sırası:** Yeni gelen her zaman en büyük kimliği alır; bu yüzden mevcut üyeler yeni gelene teklif gönderir. Kopan ya da kurulamayan bir mesh bağlantısını küçük kimlikli taraf 4 sn ve 12 sn sonra iki kez yeniden dener; olmazsa "bağlantı kurulamadı" kalır.

- **`lock` mesajı kaldırıldı:** Odaya zaten yalnızca host'un ürettiği kodla girilir. Yerine host'un yerel **"bekleyen davetleri iptal et"** eylemi vardır; üyelere mesaj gitmez.
- **Yetki kuralları:**
  - Yalnızca host'tan gelmesi gereken mesajlar (`welcome`, `members`, `member-*`, `kick`, `host-changed`, `room-closed`) başka birinden gelirse reddedilir.
  - Host, göndereni mesajdaki alandan değil **hangi bağlantıdan geldiğinden** tanır.
  - Her host değişiminde artan bir **`epoch`** sayacı tutulur; eski `epoch`'a ait mesajlar reddedilir (devirden veya yeniden bağlanmadan kalan bayat mesajlara karşı).
- **Boyut sınırları mesaj türüne göredir:** `signal` tam SDP taşıyabildiği için davet koduyla uyumlu sınırdadır (ör. 64 KB); diğer mesajlar küçüktür (ör. 4 KB). Ayrıca hız sınırı vardır.
- **Hata:** Hatalı mesaj düşürülür; tekrar eden ihlalde bağlantı kapatılır.
- **Ne zaman yazılır:** Bu doğrulamalar Aşama 3'e bırakılmaz; davet kodu ve kontrol mesajı ayrıştırıcıları ilk yazıldıkları aşamada (1 ve 2) doğrulamalarıyla birlikte yazılır.

### 6.4 Doğrudan bağlantı kurulamazsa

- v1'de **ses aktarma yoktur.** İki üye arasında doğrudan bağlantı kurulamazsa o ikisi birbirini duymaz; ikisi de odadaki diğer herkesle konuşmaya devam eder.
- Arayüzde, o üyenin satırında ping yerine kırmızı **"bağlantı kurulamadı"** yazar.
- **Neden çıkarıldı:** Ses aktarma; aktarılan sesin hangi üyeye ait olduğunun eşlenmesini, ek yeniden müzakereyi, mute/kick/kişi başı sesin aktarılan seste doğru çalışmasını gerektiriyordu. En kötü durumda host'a ~49 giden ses akışı yüklüyor ve host devrini bozuyordu (eski host üzerinden konuşan ikililer devirde kopar). Bu karmaşıklık, R4 ölçümünde başarı oranı düşük çıkarsa yeniden değerlendirilir.

### 6.5 Oda sahibi ayrılırsa (host devri)

- **Host'un kim olduğu** üye listesinde her zaman görünür (👑).
- **İsteyerek ayrılma:** Host "Ayrıl"a (veya pencerenin X'ine) bastığında yeni host'u **kendisi seçer**.
  - Seçim listesinde yalnızca **odadaki herkese doğrudan bağlı** üyeler yer alır (yeni host'un herkesle çalışan bir kontrol kanalı olmalı).
  - Böyle bir üye yoksa veya host "odayı kapat"ı seçerse `room-closed` gönderilir ve oda kapanır.
  - Devir iki aşamalıdır: host adaya `host-transfer` gönderir → aday `host-accept` ile onaylar → host herkese `host-changed` (yeni host, `epoch` + 1) yayınlar → eski host'un bekleyen davetleri iptal olur → eski host `bye` gönderip ayrılır.
  - Onay gelmezse devir tamamlanmış sayılmaz; host yine de ayrılırsa oda kapanır.
  - Yeni davetleri artık yeni host üretir; üyelerin host izleyicisi (aşağıdaki 15 sn) yeni host'a geçer.
- **Windows kapanırken** veya seçim yapılamayacak bir kapanışta host `room-closed` gönderir.
- **Beklenmedik kopma** (host'un interneti/bilgisayarı gitti): **oda kapanır — bu istenen davranıştır.** Otomatik host devri yapılmaz (uygulamayı basitleştirmek için bilinçli tercih).
  - Her üye, host ile bağlantısını izler. Bağlantı `disconnected` durumuna düşünce (ya da kontrol kanalı kapanınca) ~15 sn'lik toparlanma süresi başlar; bu sürede WebRTC kendiliğinden toparlanırsa hiçbir şey olmaz.
  - Süre dolarsa üye odadan çıkar, tüm bağlantılarını kapatır ve "Oda sahibiyle bağlantı koptu, oda kapandı" mesajını görür.
  - Host gerçekten düştüyse herkes aynı şeyi yaşar ve oda kapanır. Yalnızca bir üyenin kendi interneti gittiyse o üye düşer, oda diğerleri için devam eder; geri dönmek için host'tan yeni davet alır.
  - Böylece "iki kişi aynı anda host" (split-brain) durumu hiç oluşmaz.

### 6.6 Bant genişliği ve CPU

Opus ~32–40 kbps + RTP/UDP/IP ek yükü ≈ ~50 kbps/akış. 8 kişilik odada kişi başı ~7 × 50 kbps ≈ **0,35–0,4 Mbps** yükleme + aynı kadar indirme; tipik bir ev bağlantısı için düşük bir yük. Ses aktarma olmadığı için host'un yükü diğer üyelerle aynıdır. 7 eşzamanlı Opus kodlayıcı/çözücünün CPU yükü Aşama 0'da, 8 kişilik gerçek oda Aşama 2'de ölçülecek.

## 7. Ses Hattı

### 7.1 Gönderme

```
Mikrofon (seçili deviceId)
  → getUserMedia { echoCancellation, autoGainControl, noiseSuppression }
  → [Gürültü bastırma modülü — AudioWorklet, §7.4]
  → Kapı: Bas-konuş / Ses algılama / Mute
  → Opus kodlayıcı (WebRTC) → her üyeye ayrı RTCRtpSender
```

- **Ses işleme ayarları kesin istenir (Aşama 4):** `echoCancellation`, `autoGainControl` ve `noiseSuppression` `{ exact: ... }` ile istenir. Chromium 158'in ayar seçimi, tarayıcının ilk mikrofon yakalamasında düz (ideal) değerleri tutarsız uyguluyor: `noiseSuppression: false` yok sayılıp NS açılıyor; yalnızca NS kesin istenince yankı engelleme ve otomatik seviye de kapanıyor (Edge 158'de ölçüldü). Kesin istek karşılanamazsa esnek istekle yeniden denenir ve günlüğe yazılır. Açılan mikrofonun gerçek ayarları (`getSettings()`) günlüğe yazılır.
- **Opus ayarları:** Chromium varsayılanları kullanılır, uygulama değiştirmez. Ölçüldü (Edge 158, `e2e/opus.spec.ts` her çalıştırmada denetler): mono (`stereo=1` yok), bant içi FEC açık (`useinbandfec=1`, iki yönde), 20 ms paket (50 paket/sn), konuşmada ~31 kbps (yalnızca RTP yükü; başlıklarla ~50 kbps). DTX kapalı: sessizlikte de 50 paket/sn, ~14 kbps yük (başlıklarla ~35 kbps). DTX bu bant genişliğini neredeyse sıfıra indirirdi ama ev interneti için fark önemsiz, bedeli (ilk hecenin kırpılması, rahatlatıcı gürültü) gereksiz; açılmadı.
- **Mute:** ses parçası `enabled = false` (sessizlik gönderilir, bağlantı korunur).
- **Mikrofon güvenliği:**
  - Yeni ses parçası (cihaz veya modül değişimi) **kapalı başlar**; önce mute/deafen/bas-konuş durumu uygulanır, sonra göndericilere bağlanır. `replaceTrack` hatası her gönderici için ayrı ele alınır.
  - Bas-konuş takibi kesilirse (Rust yoklaması durursa), ekran kilitlenirse veya bilgisayar uykuya geçerse mikrofon kapanır.
  - **Kilit (Aşama 3):** Rust'ta görünmez bir pencere oturum bildirimlerini alır; kilit durumu olaydan tahmin edilmez, her oturum değişikliğinde Windows'a sorulur (`WTSQuerySessionInformationW`). Oturum kilitli ya da etkin değilse (hızlı kullanıcı değiştirme, RDP bağlantısı kesik) mikrofon kapanır; kilit açılınca kullanıcının kendi seçimi (açık mikrofon / bas-konuş / susturma) geçerli olur. Kilit karşı tarafa "susturuldu" olarak yansımaz. Olaylar ve durum sorgusu sıra numarası taşır; eski sonuç yenisini ezmez. İzleyici çalışmıyorsa Tanılama'da görünür.
  - **Bilinen sınır:** Mikrofonun kapanması arayüz kodunun çalışmasına bağlıdır (parça `enabled=false`). Arayüz donmuşsa kapanma gecikebilir; bu durumda zaten ses de işlenmez.
  - Uygulama tepsideyken mikrofonun açık olup olmadığı tepsi simgesinde görünür.
- **Bas-konuş:**
  - Rust tarafı yalnızca **seçilen tuşun** durumunu, yalnızca **görüşme sırasında**, `GetAsyncKeyState` ile kısa aralıklarla (~10–20 ms) yoklar; basılınca kapı açılır, bırakıldıktan ~150–250 ms sonra kapanır (kelime sonu kesilmesin).
  - Fare yan tuşları da desteklenir.
  - `RegisterHotKey` (tuşu yutar, oyun tuşu görmez) ve düşük seviye klavye hook'u (`WH_KEYBOARD_LL`, imzasız exe'de antivirüs tarafından keylogger sanılabilir) kullanılmaz.
  - **Bilinen sınır:** Ön plandaki oyun yönetici olarak çalışıyorsa Windows (UIPI) tuş durumunu gizleyebilir; R6'da denenip README'ye yazılacak. R6 başarısız olursa yedek aday Raw Input'tur (`RIDEV_INPUTSINK`; tuşu yutmaz).
- **Ses algılama (Aşama 4):** Üçüncü konuşma modu (`settings.mode = 'vad'`). Kapı ses işleme katmanında (`alp-mic` worklet'i), **gürültü bastırmadan sonra** çalışır: klavye/fan sesi yapay zekâ modunda silindiği için mikrofonu açmaz. Gürültü bastırma kapalı/standartken de çalışır (modelsiz katman).
  - Bir blok (128 örnek) eşiği geçince açılır; seviye kapanma eşiğinin (eşik − 6 dB) altına inip 400 ms geçince kapanır (cümle sonları, kısa duraklamalar). Açılış 5 ms, kapanış 40 ms yumuşatılır.
  - **Ön tampon 20 ms:** çıkış 20 ms geciktirilir; kapı açılınca açılmadan önceki kısa ses de gider. Kelime başı kesilme olasılığını azaltır, garanti etmez (eşikten çok sessiz ve uzun başlayan ses kesilebilir).
  - Eşik dBFS, −80…0 (varsayılan −50); ayarlarda seviye çubuğu üstünde sürüklenir (kullanıcı seçimi "A"), görüşmede canlı uygulanır. Çubuk son ~43 ms'nin en yüksek seviyesini gösterir (açılma da buna bakar). Görüşme dışında ayar ekranı ölçüm için mikrofonu açar (hiçbir yere gönderilmez).
  - **Güvenlik:** dış kapı (susturma, kilit, uyku, ayrılma) aynen geçerlidir; ses algılama modunda "izinli" anlamına gelir, süzme worklet kapısındadır. Kapı kurulamazsa mikrofon **kapalı tutulur** ve oda ekranında uyarı çıkar (kullanıcı yalnızca konuşurken iletildiğini sanıyor; sessizce açık mikrofona düşülmez). Mikrofon kapanınca worklet tamponları boşaltılır (kısa kapat-aç'ta önceki ses geç gitmez).
  - Mod değişimi (ses algılamaya geçiş/çıkış) zinciri yeniden kurar; zincir kurulurken değişen ayarlar kurulum bitince uzlaştırılır (GPT-6.2-astra review'u).
- **Kaynak değişimi:** Mikrofon veya gürültü bastırma modülü değiştiğinde yeni ses parçası tüm aktif `RTCRtpSender`'lara `replaceTrack` ile uygulanır (yeniden müzakere gerekmez).

### 7.2 Alma

```
Her üyenin ses parçası → kendi gizli <audio> elementi (volume = kişi başı ses) → setSinkId(seçili çıkış cihazı)
```

- **Neden `<audio>`, neden `GainNode` değil:** Eski Chromium sürümlerinde Web Audio (`AudioContext`) üzerinden çalınan ses yankı engellemeye (AEC) referans olarak verilmiyordu; güncel sürümde düzelmiş olabilir. Şimdilik güvenli seçim olarak `<audio>` kullanılır; bedeli kişi başı sesin en fazla %100 olmasıdır. R3'te iki yol yan yana denenir; `GainNode` yolu yankı üretmiyorsa ona geçilir ve %100 üstü ses mümkün olur.
- **Otomatik oynatma:** Gizli `<audio>` elementlerinin kullanıcı etkileşimi olmadan çalıp çalmadığı R10'da doğrulanır; gerekirse WebView2 argümanıyla politika gevşetilir.
- **Deafen:** Tüm çıkış kapatılır ve mikrofon da susturulur.
- **Konuşuyor göstergesi:** Ek `AudioContext` açmadan, WebRTC'nin kendi ses seviyesi bilgisiyle (`getSynchronizationSources()` / `getStats` `audioLevel`) yerel olarak ölçülür. Kesin yöntem uygulamada seçilir.

### 7.3 Cihaz seçimi

- `enumerateDevices()` ile giriş/çıkış listeleri. Seçim ayar dosyasına kaydedilir.
- `deviceId` WebView2 profiline özel olduğu için profil sıfırlanırsa kayıtlı seçim geçersiz kalır; bu durumda cihaz **adına göre** eşleştirilir.
- **Çıkış cihazı çıkarılırsa** (ör. kulaklık): ses **hoparlöre geçirilmez**, çıkış duraklatılır ve kullanıcı bilgilendirilir (özel bir konuşmanın odaya yayılmasını önlemek için). Kullanıcı yeni cihazı kendisi seçer.
- **Mikrofon çıkarılırsa:** mikrofon kapalı duruma geçer ve kullanıcı bilgilendirilir.
- Windows gizlilik ayarı mikrofonu engelliyorsa `getUserMedia` hatası için özel, anlaşılır bir mesaj gösterilir ("Windows Ayarları → Gizlilik → Mikrofon").
- Bluetooth kulaklıkta mikrofon açılınca ses kalitesinin düşmesi (eller serbest profili) Windows'un davranışıdır; README'de not edilir.

### 7.4 Gürültü bastırma

**Karar (2026-12-06, kullanıcının kör dinleme testi): yapay zekâ modeli GTCRN; varsayılan mod yapay zekâ.** Testte sıralama: GTCRN > RNNoise > Standart/Kapalı. RNNoise kaldırıldı (kodu ve 157 KB'lık dosyası pakette yok). Sentetik ölçümde RNNoise gürültüyü daha çok azaltıyordu; kulakla GTCRN daha doğal bulundu.

Ayar: `settings.noise` = `off` | `webrtc` | `ai` (varsayılan `ai`). Model adı ayara yazılmaz; model değişse de ayar geçerli kalır. 0.1.2 deneme sürümündeki `rnnoise`/`gtcrn` değerleri `ai`'ye çevrilir. Arayüz (Ayarlar → Ses, kullanıcı seçimi "A"): Kapalı / Standart / Yapay zekâ kartları. Görüşmedeyken değişiklik mikrofon zincirini yeniden kurar (cihaz değişimiyle aynı yol; art arda istekler tek değişime iner).

**Adaylar** (GPT-6.2-astra ve Gemini 4 Hydrogen görüşüyle):

| Aday | Durum |
|---|---|
| Kapalı | Seçenek olarak kalır; temiz mikrofonda en doğal ses olabilir |
| WebRTC yerleşik NS ("Standart") | Seçenek ve yedek; ek gecikme ve paket boyutu yok |
| **GTCRN** | **Seçildi.** Xiaobin-Rong/gtcrn (MIT), sapphi-red/gtcrn-wasm derlemesi (MIT, pffft); `@sapphi-red/web-noise-suppressor` paketinden (MIT) yalnızca `gtcrn.wasm` (197 KB) alınır; 48 kHz'i doğrudan destekler. Derleme küçültülmüş export adları kullandığı için paket sürümü sabit (0.4.2); adlar kurulumda denetlenir, birim testi yakalar |
| RNNoise | Denendi, dinleme testinde ikinci; kaldırıldı |
| DeepFilterNet3 | Denenmedi: WASM derlemeleri 15–34 MB ve daha ağır; GTCRN yeterli bulundu |
| Krisp | Elendi: ücretli ve kapalı kaynak, MIT/ücretsiz hedefiyle uyuşmuyor |

**Mimari:**

```
getUserMedia (AEC + AGC, NS kesin kapalı) → AudioContext (48 kHz, sinkId: none)
  → AudioWorklet "alp-mic": 128'lik blokları 768'lik (16 ms) çerçevelere toplar → GTCRN
  → MediaStreamDestination → gönderilen parça (tüm eşlere aynı parça; model bir kez çalışır)
```

- Çıkış bir çerçevelik sessizlikle başlar (128'lik bloklarla çerçeve arasındaki faz farkında boşluk olmaz). Katman model arayüzüyle (`Denoiser`) yazıldı; başka model eklenebilir.
- `off` ve `webrtc` modlarında ses işleme katmanı yoktur; mikrofon parçası doğrudan gönderilir.
- Ses bağlamı çıkış cihazına bağlanmaz (`sinkId: { type: 'none' }`): kulaklık çıkarılsa da mikrofon zinciri etkilenmez.
- WASM ana iş parçacığında derlenir (`WebAssembly.compile`) ve worklet'e `WebAssembly.Module` olarak verilir; worklet emscripten yardımcı kodu olmadan 2 içe aktarımla (assert, bellek büyütme) kurar. CSP: `script-src 'self' 'wasm-unsafe-eval'`. Gerçek exe'de doğrulandı.
- Ses iş parçacığında bellek ayrılmaz; giriş kesilirse tamponlar sıfırlanır (eski ses çıkmaz).
- **Mikrofon güvenliği:** kapı hem mikrofon parçasına hem işlenmiş parçaya uygulanır. Cihaz değişiminde eski zincir, yeni zincir yerel yapıldığı anda susturulur (değiştirme sürerken kapı kapanırsa eski parçadan ses gitmesin).
- **Yedek:** model kurulamazsa (dosya, WASM, ses bağlamı başlamadı, 48 kHz değil, 5 sn süre) yerleşik NS ile devam edilir. Görüşme sırasında bozulursa (worklet hatası, ses bağlamı kapandı ya da birkaç denemede yeniden başlatılamadı) zincir yerleşik NS'li yeni mikrofonla değiştirilir; o oturumda model yeniden denenmez (kullanıcı modu yeniden seçerse denenir). Ses bağlamı durursa (uyku/uyanma) önce birkaç kez yeniden başlatılır.
- **Tanılama:** worklet saniyede bir blok sayısı, en uzun blok, bütçe aşımı ve boşluk gönderir; görüşme sonunda özet günlüğe yazılır. WebView2'nin ses iş parçacığında `performance.now()` yok; süreler `Date.now()` ile kaba ölçülür. GTCRN konuşma olasılığı vermez (ses algılama, gürültüsü temizlenmiş sesin seviyesine bakar).

**Ölçümler (Edge 158, bu bilgisayar; konuşma sentezi + fan + klavye karışımı, konuşma/gürültü 10 dB):**

| Mod | Gürültü bölümünde azalma | Konuşma seviyesi | Eklenen gecikme | İşlemci |
|---|---|---|---|---|
| Kapalı | −2 dB | −0,4 dB | 0 | — |
| Standart (WebRTC) | −16 dB | −1,8 dB | 0 | çok düşük |
| GTCRN (seçilen) | −20 dB | −0,9 dB | 45–55 ms | bir çekirdeğin ~%4'ü |
| RNNoise (kaldırıldı) | −30…−35 dB | −0,9 dB | ~30 ms | ~%1 |

- Gecikme: GTCRN 16 ms çerçeve + modelin kendi ~16 ms'si + ses bağlamı geçişi (MediaStream → Web Audio → MediaStream) ~10–20 ms. Gerçek görüşmede bütçe aşımı ve boşluk görülmedi. Oyun yükü altında ölçüm gerçek ortam testine kalır.
- Sentetik ölçüm doğallığı göstermez; karar kulakla verildi.

**Dinleme testi** (Ayarlar → Ses → Dinleme testi; yalnızca görüşme dışında; ürün özelliği olarak kalır):

- Mikrofon aynı anda iki kez açılır: yerleşik NS kesin kapalı ("ham") ve açık ("Standart"); Chromium her parçaya kendi işleme ayarını uygular (Edge 158'de doğrulandı). 5 sn kayıt `alp-rec` worklet'iyle belleğe alınır, hiçbir yere gönderilmez; iptalde/süre dolunca mikrofonlar hemen bırakılır.
- Yapay zekâ modeli ham kayda `OfflineAudioContext` içinde görüşmedeki aynı `alp-mic` katmanıyla uygulanır; model kurulduğu doğrulanmadan sonuç aday sayılmaz.
- Seçenekler (Kapalı, Standart, Yapay zekâ) gecikmesi kırpılarak hizalanır, aynı uzunlukta kesilir; ses seviyesi, en temiz seçenekten bulunan ortak konuşma bölümlerinde -20 dBFS'e eşitlenir (en fazla 8×, tepe ≤ 0,95). Kriptografik Fisher–Yates ile karıştırılıp harflerle sunulur; adlar seçimden sonra görünür. Seçilen mod hemen etkin olur ve günlüğe sırasıyla yazılır.
- Görüşme sırasında test yapılmaz: hoparlörden çalınan örnekler görüşme mikrofonuna girip karşıya duyulabilir (GPT-6.2-astra review'u).
- Bu bir **uygulamadaki modların** kıyasıdır: hepsinde yankı engelleme ve otomatik seviye açıktır.

- **Lisans:** GTCRN (MIT), gtcrn-wasm (MIT), pffft (BSD benzeri) ve web-noise-suppressor (MIT) bildirimleri dağıtımda (README / üçüncü taraf lisansları, Aşama 5) yer almalı.

## 8. Ping ve Bağlantı Kalitesi

- Her bağlantı için `getStats()` → seçili aday çiftinin `currentRoundTripTime` değeri, **2 saniyede bir**.
- Mesh sayesinde her kullanıcı, odadaki **her üyeye olan kendi pingini** görür. Ses aktarma olmadığı için gösterilen değer her zaman gerçek bir ölçümdür.
- Renk: < 80 ms yeşil · 80–150 ms sarı · > 150 ms kırmızı.
- Ölçüm yoksa veya bayatsa `0` değil `—` gösterilir; doğrudan bağlantı kurulamamışsa "bağlantı kurulamadı" (§6.4).
- Ayrıntı (fare ile üzerine gelince): paket kaybı %, jitter.

## 9. Yeniden Bağlanma

| Durum | Davranış |
|---|---|
| Kısa kopma (Wi-Fi titremesi, IP değişmedi) | WebRTC kendiliğinden toparlanır; arayüzde "yeniden bağlanıyor…" |
| Grup: bir üyeyle bağlantı koptu, host ile bağlantı sağlam | ~20 sn toparlanma beklenir; olmazsa kimliği küçük olan taraf host üzerinden **yeni bir bağlantı** kurar (4 / 12 / 30 / 60 sn aralıklarla; bağlantı kurulunca sayaç sıfırlanır). ICE restart kullanılmaz: o da teklif/cevap değişimi ister ve host üzerinden yeni bağlantı aynı işi daha basit yapar; host↔üye bağlantısı koptuğunda ise ikisi için de sinyal yolu yoktur |
| Grup: üye `bye` gönderdi / host `room-closed` gönderdi | Beklemeden bağlantılar kapatılır |
| Grup: host ile bağlantı koptu | ~15 sn toparlanma beklenir (arayüzde geri sayımlı "yeniden bağlanılıyor" bandı); toparlanmazsa üye odadan çıkar (host düştüyse oda herkes için kapanır), bkz. §6.5 |
| Bilgisayar uykuya geçiyor | Uyku bildirimi gelince görüşmeden hemen çıkılır (`bye`; host ise `room-closed`), diğerleri kopmayı beklemez. Windows'un tanıdığı kısa süre içinde en iyi gayrettir; ağ önce kesilirse diğerleri zaman aşımıyla anlar. Uyanınca hâlâ görüşmede görünülüyorsa (uyku bildirimi işlenemediyse) görüşme sonlandırılır |
| Windows kapanıyor / oturum kapanıyor | Uykudaki gibi hemen çıkılır (`WM_ENDSESSION`) |
| Ağ bağdaştırıcısı bağlantısı kesildi | Oda ekranında ve durum çubuğunda "ağ bağlantısı yok" uyarısı; bağlantı kısa sürede gelirse görüşme sürer |
| 1:1: bağlantı tamamen koptu ve IP değişti | Sinyal kanalı kalmadığı için **yeni kod gerekir**; tek tıkla yeni davet oluşturma sunulur |

## 10. Güvenlik Modeli

### 10.1 Güven varsayımları

- **Kodun paylaşıldığı kanal güvenilirdir** (WhatsApp vb. uçtan uca şifreli mesajlaşma). Kodun yolda değiştirilmesine veya çalınıp ilk kullanılmasına karşı koruma bu kanala aittir.
- **Oda sahibi (host) güvenilirdir.** Kişiler odaya host'un kodunu kabul ederek girer. Üyeler arası el sıkışma (SDP ve DTLS parmak izleri) host üzerinden iletildiği için host teknik olarak araya girebilir; bu kabul edilmiştir. Ses ise host üzerinden aktarılmaz.

### 10.2 Tehditler ve önlemler

| Tehdit | Önlem |
|---|---|
| Konuşmanın dinlenmesi (yoldaki üçüncü kişi) | WebRTC'de zorunlu **DTLS-SRTP** şifreleme; ses her zaman doğrudan akar |
| Eski kodun tekrar kullanılması | Tek kullanımlık kimlik + süre; davet başına ayrı bekleyen bağlantı |
| Bozuk/kötü niyetli kod yapıştırılması | CRC32, giriş ve açma sırasında boyut sınırı, şema ve tür doğrulaması |
| Davetsiz kişinin odaya girmesi | Odaya yalnızca host'un ürettiği tek kullanımlık kodla girilir; bekleyen davetleri iptal etme; `kick` |
| Kötü niyetli üyenin sahte/bozuk mesaj göndermesi | Mesaj başına yetki kuralları (§6.3), host göndereni bağlantıdan tanır, `epoch` ile bayat mesaj reddi, tür başına boyut ve hız sınırı |
| Mikrofonun istemeden açık kalması / sesin yanlış cihaza gitmesi | Yeni parça kapalı başlar; kilit, uyku ve bas-konuş takibi kaybında mikrofon kapanır; kulaklık çıkınca hoparlöre geçilmez (§7.1, §7.3) |
| IP adresinin görünmesi | P2P'nin doğası gereği karşı taraf dış ve yerel IP'nizi görür. Kullanıcı arayüzde bilgilendirilir. (TURN ile gizleme ileride değerlendirilebilir.) |
| Arayüz üzerinden saldırı | Katı CSP; uzaktan içerik yüklenmez; takma ada uzunluk sınırı ve kontrol/yön (bidi) karakteri temizliği; Svelte'te `{@html}` yasak; `settings.json` yüklenirken şema doğrulaması; sürüm derlemesinde devtools ve sağ tık menüsü kapalı |
| Uygulamanın kendisinin saldırı yüzeyi | Tauri capability'leri ile en az IPC izni; shell/dosya sistemi eklentisi yok |
| DLL yerleştirme (exe İndirilenler/USB'den çalışır) | `SetDefaultDllDirectories`, `/DEPENDENTLOADFLAG:0x800`; CRT statik bağlanır (`+crt-static`) |
| Tedarik zinciri (bağımlılıklar) | Kilit dosyaları, az bağımlılık, `npm ci` / `cargo --locked`, `cargo audit` + `npm audit` CI'da, Dependabot, Action'lar commit SHA ile sabitlenir |
| Sahte/değiştirilmiş exe dağıtımı | Sürümler yalnızca GitHub Releases'tan. SHA-256 özeti yalnızca indirme bozulmasını yakalar (exe ile özet birlikte değiştirilirse korumaz); bu yüzden exe'yi kaynak commit'ine bağlayan **GitHub derleme kanıtı (attestation)** yayımlanır. İleride SignPath imzası |
| Buluşma sunucusunun ele geçirilmesi (yalnızca hesabı olanlar) | Arkadaş kimlikleri yerelde sabitlenir, bütün mesajlar imzalıdır, odaya giriş iznini oda sahibinin uygulaması verir (UYELIK §2) |
| Veri sızıntısı | Uygulama ses kaydı, görüşme günlüğü, log veya telemetri tutmaz. Ayar dosyasında yalnızca cihaz seçimleri, takma ad, kısayol. Uygulamanın yazdığı dosyalar veri klasöründedir (§12.1). WebView2'nin kendi ağ trafiği R10'da ölçülür; kapatılamayan kısım README'de belirtilir |

### 10.3 Code signing

- Proje açık kaynak olacağı için **SignPath Foundation** (ücretsiz) programına başvurulacak. Onay garanti değildir; imzasız dönem kalıcı olabilir diye planlanır.
- Onay gelene kadar sürümler **imzasız** yayımlanır. Kullanıcılar ilk açılışta SmartScreen uyarısında "Ek bilgi → Yine de çalıştır" der. Bu, README'de anlatılır.

## 11. Arayüz

Koyu tema öncelikli ("Gece"), profesyonel masaüstü uygulaması görünümü. **Her şey tek pencerede** — ayarlar dahil hiçbir ekran ayrı pencere açmaz.

**Pencere iskeleti:** uygulamanın çizdiği başlık çubuğu (ikon, "alp voice — karşı taraf", küçült/büyüt/kapat) · sol kenar çubuğu (Görüşme, cihazlar, Ayarlar) · ana alan · alt durum çubuğu (şifreleme ve bağlantı türü, bas-konuş tuşu, sürüm). Sayfa kaydırması, metin seçimi (kod kutuları hariç), sağ tık menüsü (metin kutuları hariç) ve tarayıcı kısayolları kapalı; pencere boyutu `window.json`'da hatırlanır. Kısayollar: Ctrl+M mikrofon, Ctrl+D sağırlaştır.

Ana alandaki görünümler:

1. **Ana sayfa:** takma ad · [Davet oluştur] kartı · [Koda katıl] kartı (yapıştırma kutusu) · biten görüşmenin nedeni (ör. "X görüşmeden ayrıldı")
2. **Davet:** adım 1 kod kutusu + [Kodu kopyala] + kalan süre + NAT uyarısı · adım 2 cevap kodu + [Bağlan]; süre dolunca mikrofon kapanır
3. **Katılma:** cevap kodu + [Kodu kopyala] + bekleme göstergesi
4. **Görüşme:** üye kartları (baş harf avatarı, 👑, konuşuyor çerçevesi, ping ve kayıp, kişi başı ses) · alt kontrol çubuğu [Mikrofon] [Sağırlaştır] [Ayarlar] [Ayrıl] · çıkış cihazı/mikrofon/bas-konuş sorunları için uyarı bantları
5. **Ayarlar** (sekmeler): Ses (mikrofon + seviye testi, çıkış + deneme sesi, çalma yöntemi) · Konuşma (açık mikrofon / bas-konuş, tuş veya fare yan tuşu seçimi) · Profil (takma ad) · Tanılama (sürüm, veri klasörü, bellekteki günlük + kopyala)
6. *(Aşama 2)* Host ayrılırken yeni host seçimi (yalnızca uygun üyeler) veya [Odayı kapat]

## 12. Paketleme ve Dağıtım

- `tauri build` çıktısındaki `target/release/alp-voice.exe` doğrudan dağıtılır (installer paketleri kullanılmaz). Arayüz dosyaları exe'nin içine gömülüdür.
- **Temiz Windows'ta açılması için:** C çalışma zamanı statik bağlanır (`+crt-static`); WebView2Loader'ın statik bağlandığı doğrulanır.
- **DLL güvenliği:** `SetDefaultDllDirectories` ve `/DEPENDENTLOADFLAG:0x800` (bkz. §10.2).
- **Tek örnek:** Aynı veri klasörüyle ikinci örnek açılmaz (ikisi aynı profili ve `settings.json`'ı paylaşırdı). Tek makinede 8 kişilik test için geliştirici parametresiyle (ör. `--data-dir`) farklı veri klasörü seçilebilir.
- **Sürüm derlemesi:** devtools ve sağ tık menüsü kapalı.
- GitHub Actions ile derleme; sabitlenmiş araç/Action sürümleri, sürüm notları, SHA-256 özetleri ve GitHub derleme kanıtı. "Bit düzeyinde tekrarlanabilir derleme" iddia edilmez; bağımsız iki derlemenin özetleri eşleşmeden bu söylenmez.
  - `ci.yml` (her push/PR, windows-2025): tip denetimi, birim testleri, lisans bildirimi güncelliği, uçtan uca testler (runner'daki Edge), sürüm exe'si artifact olarak. Action'lar tam commit SHA'sına sabit; Dependabot aylık günceller. Rust sürümü `rust-toolchain.toml`, Node `.nvmrc` ile sabit.
  - `release.yml` (`v*` etiketi): iki iş. `build` salt okunur: etiketin üç sürüm dosyasıyla birebir eşleştiği denetlenir, tüm testler, derleme, zip (exe + LICENSE + THIRD-PARTY-NOTICES + OKU-BENI), tek başına exe, MPL kaynak arşivi (Cargo.lock özetiyle doğrulanır), SHA256SUMS, sürüm notları. `publish` depo kodu çalıştırmaz: derleme kanıtı (attestation) ve **taslak** sürüm; taslak elle yayımlanır. SignPath eklenince imza `build` içinde testlerden sonra, paketlemeden önce atılır; özetler ve kanıt imzalı dosyaları anlatır.
- **Lisans bildirimleri:** `THIRD-PARTY-NOTICES.txt`, `scripts/notices.mjs` (`npm run notices`) ile gerçek sürüm derlemesinden üretilir: arayüz paketine giren npm paketleri (vite derlemesinin modül listesi), exe'ye bağlanan Rust crate'leri (`cargo tree`, normal kenarlar, proc-macro hariç), Rust standart kütüphanesi, `gtcrn.wasm`'ın içindekiler (GTCRN, gtcrn-wasm, onnx2c çıktısı, PFFFT, Emscripten çalışma zamanı, musl) ve statik bağlanan WebView2 yükleyicisi (`WebView2LoaderStatic.lib`, Microsoft BSD-3-Clause). Pakette lisans dosyası olmayanların metni `third-party/` altında, kaynaklarıyla. Seçimli lisanslarda MIT seçilir ve listede gösterilir; "AND" lisanslarda tüm metinlerin varlığı denetlenir; MPL-2.0 (option-ext) için değiştirilmemiş kaynağın adresi yazılır. Metin exe'ye gömülüdür (Ayarlar → Hakkında → Lisansları göster) ve sürüm zip'ine `LICENSE` ile birlikte konur. CI `--check` ile güncelliği denetler. Statik bağlanan MSVC C çalışma zamanı Microsoft'un yeniden dağıtım izniyle gelir, bildirim gerektirmez.

### 12.1 Veri klasörü

Uygulama ilk açılışta exe'nin bulunduğu klasörde otomatik olarak `alp-voice-data\` klasörünü oluşturur. Uygulamanın diske yazdığı her şey buradadır:

```
alp-voice.exe
alp-voice-data\
├─ settings.json     # cihaz seçimleri, takma ad, bas-konuş tuşu, ses ayarları
├─ account.json      # yalnızca hesap açıldıysa: cihaz anahtarı, arkadaşlar (gizli; UYELIK §5)
└─ webview\          # WebView2 profili (önbellek, izinler vb. teknik dosyalar)
```

- Klasör exe ile birlikte taşınır (USB vb.); silindiğinde uygulamanın kendi dosyaları da silinmiş olur. Windows'un kendisinin tuttuğu izler (ör. son çalıştırılan programlar, pano geçmişi, çökme dökümleri) uygulamanın kontrolünde değildir.
- Klasörün yeri exe'nin gerçek konumundan bulunur (`current_exe`), çalışma dizininden değil.
- WebView2 profili Tauri'de pencere oluşturulurken `data_directory` ile bu klasöre yönlendirilir (R8'de doğrulanacak).
- **Klasör yazılabilir değilse** (ör. salt okunur ortam, `Program Files`): WebView2 profili `%TEMP%` altında geçici bir klasöre alınır ve kapanışta silinir; ayarlar yalnızca bellekte tutulur ve kullanıcıya "ayarlar kaydedilemeyecek" uyarısı gösterilir. Uygulama zorla kapatılırsa geçici klasör kalabilir; bir sonraki açılışta temizlenir.
- Ağ paylaşımı ve OneDrive klasörlerinde WebView2 profilinin sorun çıkarıp çıkarmadığı R8'de denenir; sorun varsa aynı `%TEMP%` yedeğine düşülür.

## 13. Tahmini Proje Yapısı

```
alp-voice/
├─ docs/                 # Bu doküman ve diğer tasarım notları
├─ src/                  # Svelte + TypeScript
│  ├─ lib/invite/        # Kod üretme/çözme, CRC32, boyut sınırları (saf TS, birim + fuzz testli)
│  ├─ lib/rtc/           # PeerConnection yönetimi, ICE, NAT ön teşhisi, istatistik
│  ├─ lib/room/          # Oda durumu, kontrol protokolü ve yetki kuralları (saf TS, birim + fuzz testli), host mantığı
│  ├─ lib/audio/         # Ses hattı, cihazlar, PTT/VAD, mikrofon güvenliği
│  └─ ui/                # Ekranlar ve bileşenler
├─ src-tauri/            # Rust: pencere, ayarlar, kısayol, izinler, WebView2 kontrolü, tek örnek kilidi, hesap ve buluşma bağlantısı
├─ protocol/             # Uygulama ile sunucunun ortak paketi: kodlar, imzalar, mesaj biçimleri (planlanan)
├─ server/               # İsteğe bağlı buluşma sunucusu ve Docker dosyaları (planlanan)
├─ e2e/                  # Uçtan uca testler (Playwright + kurulu Edge, sahte mikrofon)
└─ .github/workflows/    # CI derleme, testler ve denetimler
```

**Testler:**
- `npm test` — birim testleri (davet kodu, SDP denetimi, kontrol protokolü).
- `npm run e2e` — uçtan uca testler. Her "kullanıcı" ayrı bir tarayıcı bağlamıdır (ayrı bilgisayar gibi); kurulu Microsoft Edge ve Chromium'un sahte ses cihazı kullanılır, STUN kapalıdır (aynı bilgisayarda yerel adresler). Ses gerçekten akıyor mu, gelen sesin enerjisi ve paket sayısıyla ölçülür. Kapsam: 1:1, 3 kişilik mesh, susturma/sağırlaştırma (ses gerçekten kesiliyor mu), üyenin/host'un ani kapanması, çıkarma, host devri, odayı kapatma, hatalı kodlar, 8 kişilik dolu oda; ekran kilidi (ses kesiliyor mu, kilit açılınca geri geliyor mu), üyenin/host'un uykuya geçmesi, kaçmış uyku bildirimi, oda içi bildirimler. Windows kilit/uyku olayları testte geliştirme kancasıyla taklit edilir.
- Uygulama durumunu testlere açan kanca (`src/lib/dev/e2e-hook.svelte.ts`) yalnızca geliştirme modunda yüklenir; sürüm paketinde bulunmaz.
- Otomatik testlerin kapsamadığı ve gerçek ortam isteyenler: farklı ağlar/NAT (R4), hoparlör yankısı (R3), oyun içinde bas-konuş (R6), antivirüs etkileşimi, gerçek mikrofon sorunları.

## 14. Riskler ve Aşama 0 Doğrulamaları

Kod yazımına geçmeden önce küçük denemelerle doğrulanacak riskli noktalar:

| # | Doğrulanacak | Neden riskli |
|---|---|---|
| R1 | Tauri 2 + WebView2'de mikrofon izninin sessizce (yalnızca uygulamanın kendi kaynağına) verilebilmesi; izin verilince yerel adayların mDNS yerine gerçek IP ile gelmesi | WebView2 varsayılan olarak izin penceresi gösterebilir; mDNS aynı ağdaki bağlantıyı bozabilir |
| R2 | WebView2'de `setSinkId` ile çıkış cihazı seçimi | Çıkış cihazı seçimi F3'ün yarısı |
| R3 | Varsayılan olmayan çıkış cihazında yankı engelleme: `<audio>` ile `GainNode` yollarının **yan yana** karşılaştırılması; hoparlör açıkken karşıya kalan yankı, iki tarafın aynı anda konuşması, görüşme sırasında cihaz değişimi | Chromium AEC'nin referans sinyali çalma yöntemine ve cihaz seçimine duyarlı; %100 üstü ses buna bağlı |
| R4 | Farklı ağ kombinasyonları (ev, mobil hotspot, kurum ağı, IPv6) arasında elle kodla bağlantı. **Cevap kodu 30 sn / 2 dk / 5 dk / 10 dk gecikmeyle yapıştırıldığında** bağlantının kurulması. Simetrik NAT ön teşhisinin doğruluğu. Windows Güvenlik Duvarı'nın yönetici onayı isteyen pencere açmaması | TURN olmadan gerçek başarı oranı bilinmiyor; davet süresi (F13) bu ölçüme bağlı |
| R5 | *(kaldırıldı — ses aktarma v1'de yok, §6.4)* | — |
| R6 | `GetAsyncKeyState` yoklamasının oyun açıkken (tam ekran) bas/bırak'ı yakalaması; oyun **yönetici olarak** çalışırken ve anti-cheat'li oyunlarda | Oyun içinde bas-konuş kullanımı; UIPI tuş durumunu gizleyebilir |
| R7 | Tam SDP'nin sıkıştırılmış kod uzunluğu (sanal ağ bağdaştırıcıları varken de) | Kullanılabilirlik |
| R8 | WebView2 profilinin `alp-voice-data\webview\` altına yönlendirilmesi, AppData'ya hiçbir şey yazılmaması, klasör boyutu ve büyümesi (USB'de); zorla kapatmada `%TEMP%` yedeğinin temizlenmesi; ağ paylaşımı/OneDrive klasöründe çalışma | Portable hedefi (bkz. §12.1) |
| R9 | Pencere simge durumundayken / tepsideyken, tam ekran oyun açıkken 30+ dk boyunca zamanlayıcıların (ping, 15 sn izleyici, ses algılama, bas-konuş olayları) kısılmaması | WebView2 arka plandaki sayfayı yavaşlatabilir; gerekirse kritik zamanlayıcılar Rust'a veya AudioWorklet'e taşınır |
| R10 | WebView2'nin kendi başına yaptığı ağ trafiği (ağ yakalamasıyla); gizli `<audio>` elementlerinin otomatik oynatma politikasına takılmaması | "Yalnızca STUN'a çıkılır" iddiası ve sesin çalması buna bağlı |

Ek ölçümler: 7 eşzamanlı Opus kodlayıcı/çözücünün CPU yükü; `+crt-static` ile exe'nin temiz bir Windows'ta açılması.

## 15. Yol Haritası

| Aşama | İçerik | Tahmini süre |
|---|---|---|
| **0 — Deneme** | R1–R10 doğrulamaları, iskelet proje | 2–3 gün |
| **1 — 1:1 MVP** | Davet/cevap kodları (doğrulamalarıyla birlikte), NAT ön teşhisi, 1:1 görüşme, cihaz seçimi, ping, mute/deafen | ~1 hafta |
| **2 — Grup** | Host + mesh, kontrol protokolü ve yetki kuralları, 8 kişi sınırı, kick, bye/room-closed | ~1 hafta |
| **3 — Sağlamlık & Güvenlik** | Yeniden bağlanma, host devri, mikrofon güvenliği, portable sertleştirme (DLL, tek örnek, WebView2 kontrolü) | ~1 hafta |
| **4 — Ses Kalitesi** | Gürültü bastırma araştırması ve seçimi, PTT/VAD (ön tampon), kişi başı ses | ~1 hafta |
| **5 — Cila & Dağıtım** | Arayüz cilası, farklı ağlarda testler, CI (attestation), README, ilk sürüm, SignPath başvurusu | ~1 hafta |
| **6 — Üyelik** (1.0'dan önce) | İsteğe bağlı hesap, arkadaş listesi, tek tıkla katılma, buluşma sunucusu; adımlar UYELIK §11 | — |

## 16. Açık Konular

- Yapay zekâ modunda otomatik seviyenin (AGC) açık kalması: şimdilik açık; sorun bildirilirse dinleme testine "AGC kapalı" seçeneği eklenip denenir
- Davet süresi: 10 dk kalacak mı? (R4 gecikme testine göre)
- Ses aktarma ve UPnP: R4 başarı oranına göre yeniden değerlendirilecek
- Modern Standby (S0) dizüstülerinde uyku bildiriminin gelip gelmediği gerçek cihazda denenecek; gelmiyorsa `RegisterSuspendResumeNotification` / ekran durumu bildirimi eklenir

## Karar Günlüğü

| Tarih | Karar |
|---|---|
| 2026-12-06 | Hedef yalnızca Windows; yazılı sohbet yok |
| 2026-12-06 | Yığın: Tauri 2 + Svelte/TypeScript + WebView2 WebRTC |
| 2026-12-06 | Eşleştirme sunucusu yok; elle davet/cevap kodları (tek kullanımlık, 10 dk) |
| 2026-12-06 | TURN / dış VPS yok (ileride değerlendirilebilir) |
| 2026-12-06 | Grup: oda sahibi + mesh, en fazla 8 kişi |
| 2026-12-06 | Açık kaynak; SignPath Foundation başvurusu, o zamana kadar imzasız |
| 2026-12-06 | Gürültü bastırma ayrı bir adımda birlikte seçilecek |
| 2026-12-06 | GPT-6.2-astra ve Gemini 4 Hydrogen review'u sonrası (v0.2): güvenlik emojileri kaldırıldı; host güvenilir kabul edildi; host ayrılırken yeni host'u kendisi seçer ve host arayüzde görünür; `kick` tüm üyelere gider; ilk sürümde tam SDP sıkıştırılır + kod boyut sınırları; çalma `<audio>` ile (AEC için); bas-konuş `GetAsyncKeyState` yoklamasıyla; başarı oranı ölçülecek |
| 2026-12-06 | Veri klasörü: exe yanında otomatik `alp-voice-data\` (settings.json + WebView2 profili); AppData kullanılmaz |
| 2026-12-06 | Host beklenmedik koparsa (~15 sn toparlanma sonrası) oda kapanır; otomatik host devri yok (sadelik için bilinçli tercih). Host devri yalnızca host isteyerek ayrılırken yapılır |
| 2026-12-06 | GPT-6.2-astra ve Fable 5.2 review'u sonrası (v0.3): **ses aktarma v1'den çıkarıldı** (bağlanamayan ikili "bağlantı kurulamadı" görür); her mesh bağlantısında kontrol kanalı; host devri yalnızca herkese doğrudan bağlı üyeye, iki aşamalı onayla; mesaj yetki kuralları, host'un atadığı üye kimlikleri, `epoch`; `bye`/`room-closed` eklendi, `lock` kaldırıldı; kod formatı `.` ayraç + CRC32 + yapıştırma temizliği, `localDescription`'dan üretim, tür başına boyut sınırları; davet kabulünde tek adımlı kontrol (8 kişiye bekleyen davetler dahil); NAT ön teşhisi ve mikrofonun teklif öncesi açılması; mikrofon güvenliği (kapalı başlayan parça, kilit/uyku, kulaklık çıkınca hoparlöre geçmeme); portable sertleştirme (`+crt-static`, DLL korumaları, WebView2 kontrolü, tek örnek, devtools kapalı); "tekrarlanabilir derleme" ve "iz kalmaz" ifadeleri yumuşatıldı, GitHub attestation eklendi; Aşama 0'a R3/R4/R6 genişletmeleri ve R9/R10 eklendi |
| 2026-12-06 | Lisans: **MIT**. Uygulama adı: **alp voice**. İkon: karlı iki zirve (mavi yuvarlak kare). Tema: **koyu tema öncelikli** ("Gece": zemin #0E1726, yüzey #16233A, ana mavi #5B9BFF, vurgu şeftali #FF9F7A); görünüm web sitesi değil profesyonel masaüstü uygulaması gibi olacak |
| 2026-12-06 | Yerleşim: **Geniş** — sol kenar çubuğu + ana alan + alt kontrol çubuğu + durum çubuğu. **Her şey tek pencerede**; ayarlar dahil hiçbir ekran ayrı pencerede açılmaz |
| 2026-12-06 | İlk arkadaş testi (R4): IPv4 ev ağında katılan bağlanamıyor, mobil hotspot'ta bağlanıyordu. Sebep: cevap kodu yapıştırılana kadar katılanın denetimleri cevapsız kalıyor, Chromium ~15 sn'de `failed` diyor, uygulama da bağlantıyı kapatıyordu. Kurulumdaki `failed` artık bağlantıyı kapatmıyor; denetimler yeni foundation'lı adaylarla yenileniyor; teşhis günlüğü ve WebView2 158 için NAT teşhisi düzeltildi. GPT-6.2-astra'ya danışıldı (kapatmayı durum bildiriminden ayırma ve getStats sayaçlarını günlüğe yazma önerileri uygulandı). Görüşme sırasında ağ değişirse bağlantı kopar ve yeni davet gerekir: sunucusuz mimarinin sınırı |
| 2026-12-06 | Aşama 3 (sağlamlık): ekran kilidi/oturum etkin değilken mikrofon kapanır (durum Windows'a sorulur); uykuda görüşmeden hemen çıkılır, uyanınca eski görüşme sonlandırılır; açılışta WebView2 varlık/sürüm (en az 110) ve özellik denetimi; host bağlantısı için geri sayımlı yeniden bağlanma bandı; ağ yok uyarısı; oda içi katıldı/ayrıldı bildirimleri; mesh yeniden denemeleri 4/12/30/60 sn ve başarıda sıfırlama. **ICE restart kullanılmadı** (host üzerinden yeni bağlantı eşdeğer ve daha basit). GPT-6.2-astra + Fable 5.2 review'u sonrası düzeltmeler |
| 2026-12-06 | Aşama 4, 1. adım: mikrofon ile gönderim arasına AudioWorklet katmanı; ilk modül RNNoise (WASM, 157 KB). Adaylar GPT-6.2-astra ve Gemini 4 Hydrogen'e soruldu: Krisp elendi, DeepFilterNet koşullu, "kapalı" seçeneği eklendi. Ses işleme ayarları kesin (`exact`) isteniyor (Chromium 158 ilk yakalamada düz değerleri tutarsız uyguluyor). Kod review'u (astra + Hydrogen) sonrası: cihaz değişiminde eski zincirin anında susturulması, görüşme sırasında bozulursa yerleşik NS'ye geçiş, ses bağlamının yeniden başlatılması, 48 kHz denetimi, kurulum süre sınırları |
| 2026-12-06 | Aşama 4, 2. adım: gürültü bastırma arayüzü taslak A (kartlar), ses algılama taslak A (seviye çubuğu üstünde eşik) seçildi. GTCRN ikinci yapay zekâ modeli olarak eklendi (deneme). Kör dinleme testi: tek kayıttan dört seçenek, hizalama + konuşma bölümlerine göre seviye eşitleme; görüşme sırasında kapalı. Astra review'u sonrası: test iptal/temizlik yolu, model doğrulanmadan aday yok, çalmada nesil sayacı ve çıkış cihazı denetimi, art arda mod değişimlerinin birleştirilmesi |
| 2026-12-06 | Kullanıcının kör dinleme testi: GTCRN > RNNoise > Standart. Yapay zekâ modeli GTCRN, varsayılan gürültü bastırma yapay zekâ (`ai`); RNNoise kaldırıldı. Ayar değeri model adından ayrıldı (`off`/`webrtc`/`ai`) |
| 2026-12-06 | Aşama 4, 3. adım: ses algılama modu. Kapı worklet'te, gürültü bastırmadan sonra; 20 ms ön tampon, 400 ms bekleme, 6 dB histerezis; eşik −80…0 dBFS (varsayılan −50), ayarlarda seviye çubuğu üstünde (taslak A). Kapı kurulamazsa mikrofon kapalı + uyarı. Astra review'u sonrası: mikrofon kapanınca tampon boşaltma, zincir kurulumu sonrası ayar uzlaştırma, "kelime başı kesilmez" yerine "olasılığını azaltır" |
| 2026-12-07 | Aşama 4, 4. adım: Opus ayarlarına dokunulmadı. Chromium varsayılanları ölçüldü ve yeterli bulundu (mono, FEC açık, ~31 kbps konuşma, 20 ms); DTX kapalı kaldı. Varsayılanlar değişirse yakalamak için otomatik test eklendi. GPT-6.2-astra DTX'i ilk denenecek tasarruf olarak önerdi (8 kişilik odada sessiz biri ~210 kbps yükleme); kullanıcı kararı: DTX kapalı, konu kapandı |
| 2026-12-07 | Aşama 4 kapandı, test paketi 0.2.0 |
| 2026-12-08 | Üye kartında karşının gürültü bastırma modu ("Gürültü bastırma: yapay zekâ / standart / kapalı", ping satırının altında küçük not; kapalıysa sarı). `state` mesajına isteğe bağlı `noise` alanı: gerçekte çalışan mod (yedeğe düşüş dahil); eski sürümler göndermez, tanınmayan değer yok sayılır. GPT-6.2-astra review'u: uyumlu; üye–üye bağlantısı testi eklendi. Ayrıca odadaki alt çubuktan yinelenen ayarlar düğmesi kaldırıldı |
| 2026-12-08 | Ad yeniden değerlendirildi ("alpy voice" ve alternatifler; GPT-6.2-astra, Gemini 4 Hydrogen, Fable 5.2, Grok 4.7 soruldu): **alp voice** kaldı. "alpy" yazımı belirsiz ve GitHub'da Python paketlerini çağrıştırıyor; `alp-voice` adında depo yok |
| 2026-12-07 | CI ve sürüm iş akışları. GPT-6.2-astra review'u sonrası: sürüm iki işe bölündü (yazma yetkili işte depo kodu çalışmaz), MPL kaynak arşivi Cargo.lock özetiyle doğrulanır, etiket denetimi harf duyarlı ve Cargo sürümü `cargo metadata`'dan, yayınlanan dosyalar açık bir klasörden, SignPath sırası not edildi |
| 2026-12-07 | Arayüz cilası (kendi turum + Fable 5.2 alt ajanı, ayrı ayrı): her yerde "oda" terimi; dar pencerede davet paneli odanın üstüne biner; düğmeli bant hizası; ayarlar ortalandı; bas-konuş tuş adları Türkçe ve tuş yakalama sekme değişince biter; ayrılma penceresi gerçek modal (odak, Esc, Tab döngüsü, tüm pencereyi örten perde); odadayken takma ad kilitli; kenar çubuğunda "Sahibi: X"; klavye odak halkası ve ekran okuyucu etiketleri; davet kodu hata ayrıntısı yalnızca günlükte |
| 2026-12-07 | Aşama 5 başladı. Git deposu (`main`, commit kimliği "Alperen" + GitHub noreply), LICENSE sahibi "Alperen". Lisans bildirimleri üreteci ve Ayarlar → Hakkında. GPT-6.2-astra review'u sonrası: wasm'daki Emscripten/musl ve Rust standart kütüphanesi eklendi, MPL kaynak adresi, seçilen lisansın gösterilmesi, AND denetimi, NOTICE/COPYRIGHT dosyalarının korunması |
| 2026-12-06 | Aşama 2 (grup): 1:1 ve grup tek oda modelinde (1:1 = iki kişilik oda). Host her kişi için ayrı davet üretir; davet paneli oda ekranında. GPT-6.2-astra + Fable 5.2 review'u sonrası: mesh denemelerine `att` kimliği, host'un `links`'e listeyle cevap vermesi, `host-changed`'de `next` sayacı, karşılıklı bağlantı şartlı devir adaylığı, devirde davetlerin iptali, yeni host'a bağlı olmayan üyenin odadan çıkması, çift başına sinyal bütçesi, reddedilmiş veri kanalının reddi |
| 2026-12-18 | 0.2.2 saha testinde büyük sorun çıkmadı. 1.0'dan önce **isteğe bağlı üyelik**: şifresiz hesap (cihaz anahtarı portable klasörde), arkadaş listesi, tek tıkla katılma; kullanıcının VPS'inde Docker ile izole, ses taşımayan buluşma sunucusu. Kayıt yalnızca davetle, davet hakkı başta yalnızca yöneticide. Hesapsız kod yöntemi kalır. Ayrıntı [UYELIK.md](UYELIK.md) |
| 2026-12-18 | Üyelik tasarımı GPT-6.3 Astra, Gemini 4 Hydrogen ve Fable 5.2'ye (ilk taslakta GLM-5.3'e de) incelettirildi. Sonuçta: davet kodunda sunucunun görmediği bağlama sırrı (sahte arkadaş eklenemesin; kimlik, sertifika ve adı birlikte bağlar); ana + cihaz anahtarı; arkadaş listesinin imzalı kayıtlar yerine tek şifreli yedeği; katılma denemelerinin durum tablosu; sunucu bağlantısı ve anahtarlar Rust'ta; gönderim kuyruğu baytla sınırlı (ilk taslak 128 MB'ı aşabiliyordu). Elenenler: tek anahtar, bilgisayar özetini sunucuya gönderme, sunucu adresini gömme |
