# Aşama 0 — Deneme Talimatları

Bu testler `docs/MIMARI.md` §14'teki riskleri (R1–R10) gerçek ortamda doğrular. Her testin sonucunu (✅ / ❌ / not) aşağıdaki tablolara yaz ya da Claude'a söyle.

## Hazırlık

- Deneme exe'si: `src-tauri\target\release\alp-voice.exe` (4,3 MB). Exe'yi istediğin klasöre kopyalayabilirsin; ilk açılışta yanında `alp-voice-data\` oluşur.
- Aynı bilgisayarda iki örnek açmak için ikincisini farklı veri klasörüyle başlat (PowerShell):
  ```powershell
  & .\alp-voice.exe --data-dir "C:\alp-test\ikinci"
  ```
- Arayüzün altındaki **Günlük** her şeyi zamanıyla kaydeder. Test bitince **"Günlüğü kopyala"** ile Claude'a yapıştırabilirsin.

## Claude'un kendi doğruladıkları

| # | Sonuç |
|---|---|
| R8 (kısmen) | ✅ WebView2 profili `alp-voice-data\webview\` altında; `%LOCALAPPDATA%` ve `%APPDATA%`'ya uygulama klasörü yazılmadı. İlk açılışta profil ~4,3 MB |
| Exe | ✅ 4,3 MB; `vcruntime140.dll` gerektirmiyor (CRT gömülü); DLL arama bayrağı (0x800) exe'de var |
| Tek örnek / `--data-dir` | ✅ Farklı veri klasörleriyle iki örnek aynı anda açılabiliyor |
| Davet kodu | ✅ 14 birim testi geçti (bozuk, eksik, aşırı büyük, sıkıştırma bombası, görünmez karakterler) |

## Sonuçlar (2026-12-06, ilk tur)

| # | Sonuç |
|---|---|
| R1 | ✅ WebView2 izin penceresi çıkmadı. ⚠️ **Kaspersky** ilk açılışta mikrofon erişimi için kendi iznini sordu; antivirüs davranışı, uygulamadan kapatılamaz → README'de anlatılacak |
| R2 | ✅ Cihazlar doğru listeleniyor, seçilen çıkıştan ses geliyor |
| Tek örnek | ✅ Aynı exe ikinci kez açılınca "zaten çalışıyor" uyarısı |
| R4 (ilk) | ✅ İki farklı bilgisayar arasında bağlantı kuruldu, ses gitti. Ağ kombinasyonu ve gecikmeli yapıştırma testi henüz yapılmadı |
| Mikrofon | ❌ Bilgisayarlardan birinde mikrofon çalışmadı (neden bilinmiyor; günlük bekleniyor) |
| Ayrılma | ❌ "Ayrıl"a basınca karşı tarafta bir şey görünmedi, ~30 sn sonra "ICE başarısız" çıktı → **düzeltildi:** artık `bye` mesajı gidiyor, karşı taraf "X görüşmeden ayrıldı" görüyor; bye kaçsa bile kontrol kanalı kapanınca "bağlantı kapandı" gösteriliyor |

## Otomatik testlerle doğrulananlar (Claude çalıştırır: `npm run e2e`)

Aynı bilgisayarda, her biri ayrı bir "bilgisayar" gibi davranan Edge bağlamlarıyla, sahte mikrofonla. Son çalıştırma: **29/29 geçti** (2026-12-08). Ses testleri sahte mikrofonda bip yerine gürültülü konuşma kaydı (`e2e/fixtures/konusma-gurultu.wav`) çalar.

| Senaryo | Sonuç |
|---|---|
| 1:1: bağlanma, sesin iki yönlü akması, üye ayrılınca host'un görmesi | ✅ |
| 3 kişilik oda: üyeler arası bağlantının kendiliğinden kurulması, herkesin herkesi duyması | ✅ |
| Susturma: sesin gerçekten kesilmesi, durumun iletilmesi; sağırlaştırmanın mikrofonu da kapatması | ✅ (kasıtlı bozulan susturmayı test yakaladı) |
| Üyenin ani kapanması: herkesin listeden çıkarması | ✅ |
| Çıkarma (kick) | ✅ |
| Host devri: odanın yeni host ile sürmesi, yeni host'un davet edebilmesi | ✅ |
| Odayı kapatma | ✅ |
| Host'un ani kapanması: odanın diğerleri için kapanması | ✅ |
| Hatalı kodlar: anlaşılır hata, bozuk kod, yanlış tür | ✅ |
| 8 kişilik dolu oda: tam mesh (28 bağlantı), 9. kişi için davet açılamaması | ✅ |
| Ekran kilidi: sesin kesilmesi, kilit açılınca geri gelmesi, kendi susturmanın korunması | ✅ (kasıtlı bozulan kilit kontrolünü test yakaladı) |
| Üye uykuya geçerse hemen ayrılması (host 5 sn içinde görür) | ✅ |
| Host uykuya geçerse odanın herkes için hemen kapanması | ✅ |
| Uyku bildirimi kaçsa bile uyanınca eski görüşmenin sonlanması | ✅ |
| Oda içi bildirimler (katıldı / odadan çıktı) | ✅ |
| Katılma aşamasında uyku: katılmanın iptali, mikrofon parçasının kapanması | ✅ |
| WebView2 bir özelliği sağlamıyorsa uyumluluk ekranı | ✅ |
| Cevap kodu geç yapıştırılınca bağlantı (katılanın denetimleri ulaşamazken 15 sn sonra vazgeçmemesi) | ✅ |
| Yapay zekâ (GTCRN) ile görüşme: ses iki yönde, susturma işlenmiş sese de uygulanıyor, bütçe aşımı/boşluk yok, yerleşik NS gerçekten kapalı | ✅ |
| Yapay zekâ modeli kurulamazsa yerleşik gürültü bastırmayla devam | ✅ |
| Yapay zekâ görüşme sırasında bozulursa yerleşik gürültü bastırmaya geçiş, sesin sürmesi, eski mikrofonun kapanması | ✅ |
| Görüşme sırasında ayarlardan mod değişimi (yapay zekâ → kapalı → standart): ses sürer, eski mikrofon kapanır; görüşmede dinleme testi yok | ✅ |
| Dinleme testi: tek kayıttan üç seçenek, adlar seçimden önce gizli, seçilen mod etkin olur, mikrofon bırakılır | ✅ |
| Ses algılama: konuşunca iletir, en yüksek eşikte susar, eşik canlı değişir; gürültü bastırma standart iken de çalışır; açık mikrofona geçişte zincir yenilenir | ✅ |
| Ses algılama kurulamazsa mikrofon kapalı tutulur, uyarı çıkar; açık mikrofona geçince düzelir | ✅ (kasıtlı bozulan kuralı test yakaladı) |
| Opus varsayılanları: mono, FEC iki yönde açık, 20 ms paket; konuşmada ~31 kbps, sessizlikte ~14 kbps (DTX kapalı) | ✅ |
| Hakkında: açık kaynak lisansları uygulamanın içinden okunabiliyor | ✅ |
| Herkesin gerçekte çalışan gürültü bastırma modu diğerlerinin kartında görünüyor (host–üye ve üye–üye), görüşme sırasında değişince güncelleniyor | ✅ |
| Arayüz: ayrılma penceresi Esc ile kapanıyor (odak içeride), bas-konuş tuşu yakalama sekme değişince bitiyor, odadayken takma ad kilitli | ✅ |

Gerçek exe'de (WebView2 158, uygulamanın CSP'siyle) yapay zekâ modelinin (RNNoise, sonra GTCRN ve dinleme testi) yüklendiği ve mikrofonun doğru ayarlarla açıldığı test derlemesiyle (`--features cdp`, uzaktan hata ayıklama portu) doğrulandı.

Ayrıca Rust tarafındaki izleyici gerçek uygulamada denendi: uyku/uyanma bildirimleri arayüze ulaşıyor; sahte "kilitlendi" mesajı, Windows'a sorulan gerçek durum "açık" olduğu için yok sayılıyor.

## Gerçek ortamda senin yapacakların (toplu test)

Otomatik testler mantığı doğrular; aşağıdakiler gerçek ağ, gerçek ses donanımı ya da gerçek uygulama penceresi ister. Tanılama günlüğü: **Ayarlar → Tanılama → Günlüğü kopyala**.

| Ne | Neye bakılacak | Sonuç |
|---|---|---|
| İki bilgisayar, **farklı internet bağlantıları** (ev ↔ telefon hotspot'u) | Bağlanıyor mu, ping kaç? | |
| Cevap kodunu **gecikmeli** yapıştırma | 30 sn / 2 dk / 5 dk sonra hâlâ bağlanıyor mu? | |
| **Hoparlörle** konuşma | Karşı taraf kendi yankısını duyuyor mu? (Ayarlar → Ses → Çalma yöntemi: Standart / Web Audio karşılaştır) | |
| Mikrofon sorunu olan bilgisayar | Ayarlar → Ses → "Mikrofonu dene" çubuğu oynuyor mu? Görüşmede uyarı bandı çıkıyor mu? Günlük | |
| **Bas-konuş** (oyun açıkken de) | Ayarlar → Konuşma → Bas-konuş, tuş seç; tuşa basınca "konuşuyorsun", oyun da tuşu görüyor mu | |
| Kulaklık çıkarma | Ses hoparlöre geçmemeli, uyarı bandı çıkmalı | |
| Pencere | Başlık çubuğundan sürükleme, büyütme, küçültme; X ile kapatınca karşı tarafa "ayrıldı"; yeniden açınca boyut hatırlanıyor mu | |
| Host'un **interneti kesilirse** | Diğerlerinde geri sayımlı "yeniden bağlanılıyor" bandı, ~15 sn sonra "oda kapandı". İnternet 5 sn içinde geri gelirse görüşme sürmeli | |
| **Ekran kilidi** (Win+L) görüşme sırasında | Karşı taraf seni duymamalı; kilidi açınca tekrar duymalı. Ayarlar → Tanılama'da "Kilit/uyku izleme: çalışıyor" yazmalı | |
| **Uyku** (Başlat → Uyku) görüşme sırasında | Karşı tarafta birkaç saniye içinde "X odadan ayrıldı"; uyandığında sende "uyku moduna geçtiği için görüşmeden çıkıldı". Dizüstünde kapağı kapatarak da dene (yeni dizüstülerde "Modern Standby" farklı davranabilir) | |
| Görüşmedeyken **Windows'u kapat / oturumu kapat** | Karşı tarafta hemen "X odadan ayrıldı" | |
| Wi-Fi'yi kısa süre kapatıp aç | "Ağ bağlantın yok" bandı; hemen açarsan görüşme sürmeli | |
| **Dinleme testi** (Aşama 4, 0.1.2) | Kör testte hangisi en iyi? | ✅ GTCRN > RNNoise > Standart/Kapalı (2026-12-06) → GTCRN seçildi, varsayılan yapay zekâ |
| Yapay zekâ modu görüşmede (Aşama 4) | Arkadaşın klavyeye vururken konuşsun; karşı taraf ne duyuyor? ~50 ms gecikme hissediliyor mu? Oyun açıkken ses takılıyor mu (görüşme sonunda günlükte "Gürültü bastırma özeti": bütçeyi aşan / boşluk)? | |
| **Ses algılama** (Aşama 4) | Ayarlar → Konuşma → Ses algılama. Eşiği ayarla: konuşunca "konuşuyor", susunca "sessiz" mi? Görüşmede kelime başları/sonları kesiliyor mu, klavye ya da oyun sesi mikrofonu açıyor mu? | |

## Senin yapacakların (Aşama 0)

### 1. Tek bilgisayarda (yaklaşık 15 dk)

| # | Ne yapılacak | Neye bakılacak | Sonuç |
|---|---|---|---|
| R1 | Exe'yi aç | Mikrofon izni için **pencere çıktı mı?** "Mikrofon izni: verildi" yazıyor mu? | |
| R2 | Cihazlar kartında farklı bir çıkış seç (ör. kulaklık ↔ hoparlör), iki "Deneme sesi" düğmesine bas | Ses **seçtiğin cihazdan** mı geliyor? İki düğmede de mi? | |
| — | Aynı exe'yi tekrar aç (parametresiz) | "zaten çalışıyor" uyarısı çıkmalı | |
| R6 | Bas-konuş kartında bir tuş seç (fare yan tuşu önerilir), "Yoklamayı başlat". Sonra bir oyun aç (tam ekran), tuşa bas-bırak | Sayaç artıyor mu? **Oyun da tuşu görüyor mu?** Varsa yönetici olarak çalışan bir oyunda da dene | |
| R9 | Görüşme açıkken pencereyi simge durumuna küçült, 1–2 dk bekle (bu sürede bas-konuş tuşuna birkaç kez bas), geri aç | Uygulama kartında "En büyük gecikme" ve günlükte "olay gecikmesi" değerleri | |
| R3/R7 | İki örneği aç (biri `--data-dir` ile). Birinde "Davet oluştur" → kodu kopyala → diğerinde "Koda katıl" → cevap kodunu ilkine yapıştır → "Bağlan" | Bağlandı mı? Ping görünüyor mu? Kod kaç karakter (günlükte yazar)? | |

### 2. İki bilgisayar / iki ağ (en önemlisi: R3, R4)

Bir arkadaşınla (ya da ikinci bir bilgisayar + telefonun mobil hotspot'u ile):

| # | Ne yapılacak | Neye bakılacak | Sonuç |
|---|---|---|---|
| R4 | Farklı ağlardan bağlan (ev ↔ başka ev, ev ↔ mobil hotspot). Kodları WhatsApp ile gönder | Bağlanıyor mu? Ping kaç? Kart'taki "Yol" satırı (host/srflx) | |
| R4 (gecikme) | Davet sende. Arkadaşın cevap kodunu üretip **30 sn, 2 dk, 5 dk, 10 dk bekledikten sonra** göndersin | Hangi beklemeden sonra hâlâ bağlanıyor? | 30 sn: · 2 dk: · 5 dk: · 10 dk: |
| R4 (ilk arkadaş testi, 0.1.0) | Ev (IPv4) Ethernet ↔ ev | ❌ Bağlanmıyordu: katılan 15 sn sonra vazgeçiyordu. Mobil hotspot ile ✅. 0.1.1 ile Ethernet'te ✅ (2026-12-06) | |
| R4 (NAT) | Davet oluşturunca çıkan ağ uyarısı | "Ağ uygun görünüyor" mu, uyarı mı? | |
| R3 | Biriniz **hoparlörle** (kulaklıksız) konuşsun | Karşı taraf **kendi sesinin yankısını** duyuyor mu? Önce "Çalma yolu: Gizli &lt;audio&gt;", sonra "Web Audio" ile dene. İkiniz aynı anda konuşunca ses kesiliyor mu? | &lt;audio&gt;: · Web Audio: |
| R3 | Görüşme sırasında çıkış cihazını değiştir → "Seçili çıkış cihazını uygula" | Ses yeni cihaza geçti mi, yankı durumu değişti mi? | |
| R10 | Bağlanınca ses kendiliğinden çalıyor mu? | Günlükte "Çalma başlatılamadı" var mı? | |
| — | Kulaklığı görüşme sırasında çıkar | Ses **hoparlöre geçmemeli**, çalma durmalı | |

## Henüz test edilmeyenler

- **R10 (ağ trafiği):** WebView2'nin kendi başına dışarıya bağlantı kurup kurmadığı. Claude ileride ağ yakalamasıyla ölçecek.
- **Temiz Windows:** Exe'nin hiçbir şey kurulu olmayan bir bilgisayarda açılması. Elinde böyle bir bilgisayar/sanal makine varsa dene.
